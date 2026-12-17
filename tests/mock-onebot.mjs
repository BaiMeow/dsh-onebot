/**
 * Small OneBot v11 reverse-WebSocket test client for the running DSH plugin.
 *
 * Usage:
 *   node tests/mock-onebot.mjs code
 *   node tests/mock-onebot.mjs group "message text"
 *   node tests/mock-onebot.mjs private "message text"
 *   node tests/mock-onebot.mjs raw-group "<onebot send_group_msg action JSON>"
 *
 * It answers every action with a successful OneBot v11 response and prints
 * outbound message actions. Requires the plugin to be listening on
 * ws://127.0.0.1:8765/ (reverse mode).
 */

const URL = process.env.ONEBOT_TEST_URL ?? 'ws://127.0.0.1:8765/'
const SELF_ID = 10000
const USER_ID = 20000
const GROUP_ID = 30000

function now() {
  return new Date().toISOString().slice(11, 23)
}

function segmentsText(segments) {
  if (typeof segments === 'string') return segments
  if (!Array.isArray(segments)) return ''
  return segments
    .filter((segment) => segment && typeof segment === 'object')
    .map((segment) => {
      if (segment.type === 'text') return String(segment.data?.text ?? '')
      if (segment.type === 'at') return `@${segment.data?.qq ?? ''}`
      if (segment.type === 'reply') return `[reply:${segment.data?.id ?? ''}]`
      return `[${segment.type}]`
    })
    .join('')
}

class MockOneBot {
  constructor() {
    this.ws = undefined
    // Fresh per process so the plugin's recent-message dedupe (which is
    // intentionally keyed by self/chat/message_id) never sees a reused id.
    this.nextMessageId = 100_000_000 + (Date.now() % 1_000_000_000)
    this.actionId = 0
    this.replies = []
    this.actionLog = []
    this.waiters = []
  }

  async connect() {
    const ws = new WebSocket(URL)
    this.ws = ws
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`connect timeout to ${URL}`)), 10000)
      ws.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      })
      ws.addEventListener('error', (event) => {
        clearTimeout(timer)
        reject(new Error(`websocket error: ${event.message ?? 'unknown'}`))
      })
    })
    ws.addEventListener('message', (event) => {
      let message
      try { message = JSON.parse(String(event.data)) } catch { return }
      this.onAction(message)
    })
    ws.addEventListener('close', () => {
      for (const waiter of this.waiters.splice(0)) waiter.reject(new Error('connection closed'))
    })
    console.log(`${now()} CONNECTED ${URL}`)
  }

  onAction(message) {
    if (typeof message.action !== 'string') return
    this.actionLog.push(message)
    const text = segmentsText(message.params?.message)
    const isSend = message.action === 'send_group_msg' || message.action === 'send_private_msg'
    if (isSend) {
      console.log(`${now()} REPLY ${JSON.stringify(text)}`)
      const reply = { action: message.action, params: message.params, text, at: Date.now() }
      this.replies.push(reply)
      const waiter = this.waiters.shift()
      if (waiter) waiter.resolve(reply)
    } else {
      console.log(`${now()} ACTION ${message.action}`)
    }
    const data = message.action === 'get_login_info'
      ? { user_id: SELF_ID, nickname: 'MockBot' }
      : isSend
        ? { message_id: 9000 + this.actionId }
        : {}
    this.actionId += 1
    this.ws.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: message.echo }))
  }

  sendEvent(event) {
    console.log(`${now()} SEND ${event.message_type} #${event.message_id} ${JSON.stringify(event.message)}`)
    this.ws.send(JSON.stringify(event))
  }

  makeEvent(kind, text, extra = {}) {
    const messageId = extra.messageId ?? this.nextMessageId++
    const group = kind === 'group'
    const segments = []
    if (extra.at) segments.push({ type: 'at', data: { qq: String(SELF_ID) } })
    segments.push({ type: 'text', data: { text } })
    if (extra.image) segments.push({ type: 'image', data: { file: extra.image } })
    return {
      post_type: 'message',
      message_type: group ? 'group' : 'private',
      sub_type: group ? 'normal' : 'friend',
      self_id: SELF_ID,
      user_id: USER_ID,
      ...(group ? { group_id: GROUP_ID } : {}),
      message_id: messageId,
      message: segments,
      raw_message: text,
      font: 0,
      sender: {
        user_id: USER_ID,
        nickname: 'Test User',
        card: 'Tester',
        role: group ? 'member' : undefined,
      },
      time: Math.floor(Date.now() / 1000),
    }
  }

  waitForReply(timeoutMs = 30000) {
    if (this.replies.length > 0) return Promise.resolve(this.replies.shift())
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: (reply) => {
          clearTimeout(timer)
          const index = this.replies.indexOf(reply)
          if (index >= 0) this.replies.splice(index, 1)
          resolve(reply)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      }
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter)
        if (index >= 0) this.waiters.splice(index, 1)
        reject(new Error(`no reply within ${timeoutMs} ms`))
      }, timeoutMs)
      this.waiters.push(waiter)
    })
  }

  close() {
    try { this.ws?.close() } catch { /* ignore */ }
  }
}

async function codeScenario(client) {
  const cases = [
    { kind: 'group', text: 'ping', expect: /pong/ },
    { kind: 'group', text: 'echo 你好', expect: /你好/ },
    { kind: 'group', text: '帮助', expect: /ping|echo|help/ },
    { kind: 'private', text: 'ping', expect: /pong/ },
    { kind: 'group', text: 'counter +1', expect: /1/ },
    { kind: 'group', text: 'counter +1', expect: /2/ },
    { kind: 'group', text: 'counter', expect: /2/ },
  ]
  for (const test of cases) {
    client.sendEvent(client.makeEvent(test.kind, test.text))
    const reply = await client.waitForReply(15000)
    if (!test.expect.test(reply.text)) throw new Error(`unexpected reply for ${test.text}: ${reply.text}`)
    console.log(`PASS ${test.kind} ${JSON.stringify(test.text)} -> ${JSON.stringify(reply.text)}`)
  }
}

async function singleMessageScenario(client, kind, text) {
  client.sendEvent(client.makeEvent(kind, text))
  const reply = await client.waitForReply(Number(process.env.ONEBOT_REPLY_TIMEOUT_MS ?? 300000))
  console.log(`FINAL ${JSON.stringify(reply.text)}`)
}

const scenario = process.argv[2] ?? 'code'
const arg = process.argv[3] ?? ''
const client = new MockOneBot()
try {
  await client.connect()
  if (scenario === 'code') {
    await codeScenario(client)
  } else if (scenario === 'group') {
    await singleMessageScenario(client, 'group', arg)
  } else if (scenario === 'private') {
    await singleMessageScenario(client, 'private', arg)
  } else if (scenario === 'raw-group') {
    const parsed = JSON.parse(arg)
    client.sendEvent(client.makeEvent('group', parsed.text ?? '', parsed.extra ?? {}))
    const reply = await client.waitForReply(Number(process.env.ONEBOT_REPLY_TIMEOUT_MS ?? 300000))
    console.log(`FINAL ${JSON.stringify(reply.text)}`)
  } else {
    throw new Error(`unknown scenario "${scenario}"`)
  }
  console.log(`${now()} OK ${scenario}`)
} catch (error) {
  console.error(`${now()} FAIL ${error.stack ?? error}`)
  process.exitCode = 1
} finally {
  client.close()
  // Let the close frame flush before the process exits.
  await new Promise((resolve) => setTimeout(resolve, 100))
}
