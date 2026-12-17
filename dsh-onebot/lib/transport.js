/**
 * OneBot v11 WebSocket transport with both connection directions:
 * - reverse: this plugin listens and OneBot implementations connect to it;
 * - forward: this plugin connects to an existing OneBot WebSocket endpoint.
 *
 * Every request carries a unique `echo`; responses are correlated per connection
 * so an LLM fallback answer can still be delivered after a client reconnects.
 */

import { randomUUID } from 'node:crypto'
import http from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'

const MAX_PAYLOAD = 16 * 1024 * 1024
const HEALTH_PATH = '/_onebot/health'

function loadWs() {
  const anchors = [import.meta.url]
  if (process.env.DSH_INSTALL_DIR) {
    anchors.push(path.join(process.env.DSH_INSTALL_DIR, 'dsh-onebot-ws.cjs'))
  }
  anchors.push(path.join(process.cwd(), 'dsh-onebot-ws.cjs'))
  const failures = []
  for (const anchor of anchors) {
    try {
      const mod = createRequire(anchor)('ws')
      if (typeof mod === 'function' && typeof mod.WebSocketServer === 'function') return mod
      failures.push('unexpected "ws" module shape')
    } catch (error) {
      failures.push(error?.message ?? String(error))
    }
  }
  throw new Error(`onebot: cannot load the "ws" package. Install the plugin dependencies (npm install ws) or run inside DSH Desktop. (${failures.join('; ')})`)
}

const wsModule = loadWs()
const WebSocket = wsModule.WebSocket ?? wsModule
const WebSocketServer = wsModule.WebSocketServer

/** Action failure surfaced to handlers and the session bridge. */
export class OneBotActionError extends Error {
  constructor(message, { action, retcode, status, data, wording, timedOut = false } = {}) {
    super(message)
    this.name = 'OneBotActionError'
    this.action = action
    this.retcode = retcode
    this.status = status
    this.data = data
    this.wording = wording
    this.timedOut = timedOut
  }
}

function normalizePath(value) {
  let result = typeof value === 'string' && value.trim() !== '' ? value.trim() : '/'
  if (!result.startsWith('/')) result = `/${result}`
  result = result.replace(/\/+$/, '')
  return result === '' ? '/' : result
}

function headerToken(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed.replace(/^(?:Bearer|Token)\s+/i, '')
}

function socketReject(socket, statusCode, reason) {
  try {
    socket.write(`HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  } catch {
    // The peer may already have vanished.
  }
  socket.destroy()
}

class OneBotConnection {
  constructor(ws, label, options) {
    this.ws = ws
    this.label = label
    this.actionTimeoutMs = options.actionTimeoutMs
    this.logger = options.logger
    this.onEvent = options.onEvent
    this.onClose = options.onClose
    this.pending = new Map()
    this.sequence = 0
    this.alive = true
    this.closed = false
    this.selfId = undefined
    this.openedAt = Date.now()
    this.ws.on('message', (data) => this.handleMessage(data))
    this.ws.on('pong', () => { this.alive = true })
    this.ws.on('close', (code, reason) => this.handleClose(code, reason))
    this.ws.on('error', (error) => {
      this.logger.warn(`[onebot] ${this.label} WebSocket error: ${error?.message ?? error}`)
    })
  }

  get isOpen() {
    return !this.closed && this.ws.readyState === WebSocket.OPEN
  }

  heartbeat() {
    if (!this.isOpen) return
    if (!this.alive) {
      this.logger.warn(`[onebot] ${this.label} missed heartbeat; terminating connection`)
      this.terminate()
      return
    }
    this.alive = false
    try {
      this.ws.ping()
    } catch {
      this.terminate()
    }
  }

  handleMessage(raw) {
    this.alive = true
    let text
    try {
      if (typeof raw === 'string') text = raw
      else if (Buffer.isBuffer(raw)) text = raw.toString('utf8')
      else if (Array.isArray(raw)) text = Buffer.concat(raw).toString('utf8')
      else if (ArrayBuffer.isView(raw)) text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8')
      else text = String(raw)
    } catch (error) {
      this.logger.warn(`[onebot] ${this.label} could not decode frame: ${error?.message ?? error}`)
      return
    }

    let message
    try {
      message = JSON.parse(text)
    } catch {
      this.logger.warn(`[onebot] ${this.label} received non-JSON frame (${text.length} chars)`)
      return
    }
    if (message === null || typeof message !== 'object') return

    if (typeof message.echo === 'string' && this.pending.has(message.echo)) {
      const pending = this.pending.get(message.echo)
      this.pending.delete(message.echo)
      clearTimeout(pending.timer)
      if (message.status === 'failed' || (message.retcode !== undefined && message.retcode !== 0)) {
        const detail = message.wording || message.message || `retcode ${message.retcode ?? 'unknown'}`
        pending.reject(new OneBotActionError(`OneBot action "${pending.action}" failed: ${detail}`, {
          action: pending.action,
          retcode: message.retcode,
          status: message.status,
          data: message.data,
          wording: detail,
        }))
      } else {
        pending.resolve(message.data)
      }
      return
    }

    if (typeof message.post_type !== 'string') return
    if (message.self_id !== undefined) this.selfId = String(message.self_id)
    try {
      const result = this.onEvent(message, this)
      if (result !== null && typeof result === 'object' && typeof result.catch === 'function') {
        result.catch((error) => this.logger.error(`[onebot] event handler failed: ${error?.stack ?? error}`))
      }
    } catch (error) {
      this.logger.error(`[onebot] event handler failed: ${error?.stack ?? error}`)
    }
  }

  request(action, params) {
    if (!this.isOpen) {
      return Promise.reject(new OneBotActionError(`OneBot connection "${this.label}" is not open`, { action }))
    }
    const echo = `dsh-onebot-${++this.sequence}-${randomUUID()}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(echo)) return
        reject(new OneBotActionError(`OneBot action "${action}" timed out after ${this.actionTimeoutMs} ms`, {
          action,
          timedOut: true,
        }))
      }, this.actionTimeoutMs)
      this.pending.set(echo, { resolve, reject, timer, action })
      try {
        this.ws.send(JSON.stringify({ action, params: params ?? {}, echo }))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(echo)
        reject(error)
      }
    })
  }

  handleClose(code, reason) {
    if (this.closed) return
    this.closed = true
    const detail = Buffer.isBuffer(reason) ? reason.toString('utf8') : String(reason ?? '')
    this.failPending(`OneBot connection "${this.label}" closed (${code}${detail ? `: ${detail}` : ''})`)
    try {
      this.onClose?.(this, code, detail)
    } catch (error) {
      this.logger.warn(`[onebot] close observer failed: ${error?.message ?? error}`)
    }
  }

  failPending(message) {
    for (const [echo, pending] of this.pending) {
      this.pending.delete(echo)
      clearTimeout(pending.timer)
      pending.reject(new OneBotActionError(message, { action: pending.action }))
    }
  }

  close(code = 1000, reason = 'plugin stopped') {
    if (this.closed) return
    try {
      this.ws.close(code, reason)
    } catch {
      this.terminate()
    }
  }

  terminate() {
    try {
      this.ws.terminate()
    } catch {
      // Already closed.
    }
  }
}

export class OneBotTransport {
  /**
   * @param {object} options transport options.
   * @param {any} options.config normalized plugin config.
   * @param {any} options.logger Cordis logger.
   * @param {(event: any, connection: OneBotConnection) => any} options.onEvent incoming event callback.
   * @param {() => any | Promise<any>} [options.statusProvider] extra health payload.
   */
  constructor({ config, logger, onEvent, statusProvider }) {
    this.config = config
    this.onebot = config.onebot
    this.logger = logger
    this.onEvent = onEvent
    this.statusProvider = statusProvider
    this.connections = new Set()
    this.forwardConnection = undefined
    this.forwardBackoff = 1000
    this.forwardFailures = 0
    this.reconnectTimer = undefined
    this.heartbeatTimer = undefined
    this.server = undefined
    this.wss = undefined
    this.counter = 0
    this.stopped = false
  }

  async start() {
    if (this.stopped) return
    if (this.onebot.mode === 'reverse') {
      await this.startReverse()
    } else {
      this.startForward()
    }
    if (this.heartbeatTimer !== undefined) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = setInterval(() => {
      for (const connection of this.connections) connection.heartbeat()
    }, this.onebot.heartbeatMs)
    this.heartbeatTimer.unref?.()
  }

  stop() {
    if (this.stopped) return this.stopPromise ?? Promise.resolve()
    this.stopped = true
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = undefined
    }
    for (const connection of [...this.connections]) {
      connection.terminate()
      this.connections.delete(connection)
    }
    this.forwardConnection = undefined
    const closing = []
    if (this.wss !== undefined) {
      const wss = this.wss
      this.wss = undefined
      closing.push(new Promise((resolve) => {
        try {
          wss.close(() => resolve())
        } catch {
          resolve()
        }
      }))
    }
    if (this.server !== undefined) {
      const server = this.server
      this.server = undefined
      closing.push(new Promise((resolve) => {
        try {
          server.close(() => resolve())
        } catch {
          resolve()
        }
      }))
    }
    this.stopPromise = Promise.allSettled(closing).then(() => undefined)
    return this.stopPromise
  }

  async startReverse() {
    const { host, port, path: routePath, accessToken } = this.onebot
    const server = http.createServer((request, response) => {
      this.handleHttp(request, response).catch((error) => {
        this.logger.warn(`[onebot] health endpoint failed: ${error?.message ?? error}`)
        if (!response.headersSent) response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('internal error')
      })
    })
    this.server = server
    const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_PAYLOAD })
    this.wss = wss

    wss.on('connection', (ws, request) => {
      if (this.stopped) {
        ws.terminate()
        return
      }
      const label = `reverse#${++this.counter}`
      let connection
      connection = new OneBotConnection(ws, label, {
        actionTimeoutMs: this.onebot.actionTimeoutMs,
        logger: this.logger,
        onEvent: this.onEvent,
        onClose: () => {
          this.connections.delete(connection)
          this.logger.info(`[onebot] ${label} disconnected`)
        },
      })
      const headerSelfId = request.headers['x-self-id']
      if (typeof headerSelfId === 'string' && headerSelfId !== '') connection.selfId = headerSelfId
      this.connections.add(connection)
      this.logger.info(`[onebot] ${label} connected from ${request.socket.remoteAddress ?? 'unknown'}`)
    })
    wss.on('error', (error) => this.logger.warn(`[onebot] reverse WebSocket server error: ${error?.message ?? error}`))

    server.on('upgrade', (request, socket, head) => {
      const url = new URL(request.url ?? '/', 'http://localhost')
      if (normalizePath(url.pathname) !== routePath) {
        socketReject(socket, 404, 'Not Found')
        return
      }
      const origin = request.headers.origin
      if (typeof origin === 'string' && origin !== '') {
        const allowedOrigins = this.onebot.allowedOrigins ?? []
        if (!allowedOrigins.includes('*') && !allowedOrigins.includes(origin)) {
          this.logger.warn(`[onebot] rejected reverse WebSocket from browser origin "${origin}" (add it to onebot.allowedOrigins to allow)`)
          socketReject(socket, 403, 'Forbidden')
          return
        }
      }
      if (accessToken !== undefined) {
        const offered = headerToken(request.headers.authorization)
          || url.searchParams.get('access_token')
          || url.searchParams.get('token')
          || ''
        if (offered !== accessToken) {
          this.logger.warn('[onebot] rejected reverse WebSocket with a bad access token')
          socketReject(socket, 401, 'Unauthorized')
          return
        }
      }
      if (this.stopped) {
        socketReject(socket, 503, 'Service Unavailable')
        return
      }
      wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, request))
    })

    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, host)
    })
    if (this.stopped) {
      try { server.close() } catch { /* already closed */ }
      return
    }
    server.on('error', (error) => this.logger.warn(`[onebot] reverse HTTP server error: ${error?.message ?? error}`))
    this.logger.info(`[onebot] reverse WebSocket listening on ws://${host}:${port}${routePath}`)
  }

  async handleHttp(request, response) {
    const url = new URL(request.url ?? '/', 'http://localhost')
    if (request.method !== 'GET' || url.pathname !== HEALTH_PATH) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('not found')
      return
    }
    if (this.onebot.accessToken !== undefined) {
      const offered = headerToken(request.headers.authorization)
        || url.searchParams.get('access_token')
        || url.searchParams.get('token')
        || ''
      if (offered !== this.onebot.accessToken) {
        response.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'www-authenticate': 'Bearer' })
        response.end('unauthorized')
        return
      }
    }
    let extra = {}
    try {
      extra = (await this.statusProvider?.()) ?? {}
    } catch (error) {
      extra = { statusError: String(error?.message ?? error) }
    }
    const payload = {
      ok: true,
      mode: this.onebot.mode,
      pid: process.pid,
      connections: [...this.connections].map((connection) => ({
        label: connection.label,
        open: connection.isOpen,
        selfId: connection.selfId,
      })),
      ...extra,
    }
    response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    response.end(JSON.stringify(payload))
  }

  startForward() {
    if (this.stopped) return
    this.connectForward()
  }

  connectForward() {
    if (this.stopped) return
    const { url: configuredUrl, accessToken } = this.onebot
    let target
    try {
      const url = new URL(configuredUrl)
      if (accessToken !== undefined) url.searchParams.set('access_token', accessToken)
      target = url.toString()
    } catch (error) {
      this.logger.error(`[onebot] invalid forward WebSocket URL "${configuredUrl}": ${error?.message ?? error}`)
      return
    }

    const options = {
      handshakeTimeout: 10000,
      perMessageDeflate: false,
      maxPayload: MAX_PAYLOAD,
      ...(accessToken === undefined ? {} : { headers: { Authorization: `Bearer ${accessToken}` } }),
    }
    let ws
    try {
      ws = new WebSocket(target, options)
    } catch (error) {
      this.logger.error(`[onebot] cannot create forward WebSocket: ${error?.message ?? error}`)
      this.scheduleForwardReconnect()
      return
    }

    const connection = new OneBotConnection(ws, 'forward', {
      actionTimeoutMs: this.onebot.actionTimeoutMs,
      logger: this.logger,
      onEvent: this.onEvent,
      onClose: () => {
        this.connections.delete(connection)
        if (this.forwardConnection === connection) this.forwardConnection = undefined
        this.scheduleForwardReconnect()
      },
    })
    this.forwardConnection = connection
    this.connections.add(connection)

    ws.on('open', () => {
      this.forwardFailures = 0
      this.forwardBackoff = 1000
      this.logger.info(`[onebot] forward WebSocket connected to ${configuredUrl}`)
    })
    ws.on('error', (error) => {
      this.forwardFailures += 1
      if (this.forwardFailures <= 3) {
        this.logger.warn(`[onebot] forward WebSocket error: ${error?.message ?? error}`)
      }
    })
  }

  scheduleForwardReconnect() {
    if (this.stopped || this.reconnectTimer !== undefined) return
    const delay = this.forwardBackoff
    this.forwardBackoff = Math.min(this.forwardBackoff * 2, 30000)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      this.connectForward()
    }, delay)
  }

  pickConnection(source) {
    if (source !== undefined && source !== null && source.isOpen) return source
    if (this.onebot.mode === 'forward') {
      return this.forwardConnection !== undefined && this.forwardConnection.isOpen ? this.forwardConnection : undefined
    }
    const candidates = [...this.connections].reverse()
    return candidates.find((connection) => connection.isOpen)
  }

  /**
   * Call one OneBot v11 action on the preferred (or any open) connection.
   * @param {string} action OneBot action name.
   * @param {Record<string, any>} params action parameters.
   * @param {{ connection?: OneBotConnection }} [options] preferred source connection.
   */
  request(action, params, options = {}) {
    const connection = this.pickConnection(options.connection)
    if (connection === undefined) {
      throw new OneBotActionError(`no open OneBot connection for action "${action}"`, { action })
    }
    return connection.request(action, params)
  }

  /**
   * Check whether an action exists when there is no connection.
   * @returns {boolean}
   */
  hasConnection() {
    return this.pickConnection(undefined) !== undefined
  }
}
