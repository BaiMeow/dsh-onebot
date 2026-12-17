import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { test } from 'node:test'

import { apply } from '../dsh-onebot/index.js'

const requireFromPlugin = createRequire(new URL('../dsh-onebot/package.json', import.meta.url))
const { WebSocketServer } = requireFromPlugin('ws')
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

function ref(value) {
  let current = value
  return {
    get: () => current,
    [VOLATILE_WRITE]: (next) => { current = next },
    set: (next) => { current = next },
  }
}

async function freePort() {
  const server = net.createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return port
}

function withTimeout(promise, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs)
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
}

function messageEvent(kind, messageId, messageSeq, text = 'ping') {
  const group = kind === 'group'
  return {
    post_type: 'message',
    message_type: kind,
    sub_type: group ? 'normal' : 'friend',
    self_id: 10000,
    user_id: 20000,
    ...(group ? { group_id: 30000 } : {}),
    message_id: messageId,
    message_seq: messageSeq,
    message: [{ type: 'text', data: { text } }],
    raw_message: text,
    sender: { nickname: 'Tester', card: 'Tester', ...(group ? { role: 'member' } : {}) },
    time: Math.floor(Date.now() / 1000),
  }
}

async function createForwardHarness({ quoteReply, admins = [], allowedChats = [] }) {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'dsh-onebot-forward-'))
  const port = await freePort()
  const cleanups = []
  const listeners = new Map()
  const wss = new WebSocketServer({ host: '127.0.0.1', port })
  await new Promise((resolve, reject) => {
    wss.once('listening', resolve)
    wss.once('error', reject)
  })
  const connection = new Promise((resolve) => wss.once('connection', (socket, request) => resolve({ socket, request })))

  async function cleanup() {
    for (const dispose of cleanups.splice(0)) {
      try { await dispose() } catch {}
    }
    await new Promise((resolve) => wss.close(() => resolve()))
    await rm(workspace, { recursive: true, force: true })
  }

  try {
    const rawConfig = {
      enabled: true,
      workspace: ref(workspace),
      handlersDir: ref('bot/handlers'),
      dataFile: ref('bot/data/state.json'),
      allowedChats: ref(allowedChats),
      admins: ref(admins),
      sessionMode: ref('chat'),
      groupRequireAt: ref(false),
      quoteReply: ref(quoteReply),
      mentionInGroup: ref(true),
      maxMessageChars: ref(1500),
      historyLimit: ref(12),
      timeZone: ref('Asia/Shanghai'),
      scaffold: true,
      onebot: ref({
        mode: 'forward', host: '127.0.0.1', port: 8765, path: '/', url: `ws://127.0.0.1:${port}/`,
        accessToken: 'test-token', accessTokenEnv: '', allowedOrigins: [], actionTimeoutMs: 5000, heartbeatMs: 30000,
      }),
      llm: ref({
        enabled: false, allowedChats: [], allowedUsers: [], provider: '', model: '', reasoningEffort: '',
        agentPreset: '', timeoutMs: 300000, maxConcurrency: 1, cancelOnTimeout: true,
        permissionPreset: 'workspace-write', approvalPolicy: 'never', fallbackErrorMessage: 'err', emptyReplyMessage: 'empty',
      }),
    }
    const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    const ctx = {
      logger,
      fiber: {},
      inject: () => {},
      get: () => undefined,
      on(event, listener) {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
        return () => {
          const current = listeners.get(event) ?? []
          const index = current.indexOf(listener)
          if (index >= 0) current.splice(index, 1)
        }
      },
      effect(callback) {
        const dispose = callback()
        if (typeof dispose === 'function') cleanups.push(dispose)
      },
    }

    apply(ctx, rawConfig)
    const { socket, request } = await withTimeout(connection, 5000, 'forward connect')
    const queuedActions = []
    const actionWaiters = []
    socket.on('message', (data) => {
      const message = JSON.parse(data.toString('utf8'))
      if (typeof message.action !== 'string') return
      socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 123 }, echo: message.echo }))
      const waiter = actionWaiters.shift()
      if (waiter !== undefined) waiter(message)
      else queuedActions.push(message)
    })
    return {
      request,
      socket,
      sendEvent(event) {
        socket.send(JSON.stringify(event))
      },
      nextAction(timeoutMs = 5000) {
        if (queuedActions.length > 0) return Promise.resolve(queuedActions.shift())
        return withTimeout(new Promise((resolve) => actionWaiters.push(resolve)), timeoutMs, 'onebot action')
      },
      cleanup,
    }
  } catch (error) {
    await cleanup().catch(() => {})
    throw error
  }
}

test('forward mode sends the access token and omits reply segments when quoteReply is off', async () => {
  const harness = await createForwardHarness({ quoteReply: false })
  try {
    assert.match(harness.request.url ?? '', /access_token=test-token/)
    assert.equal(harness.request.headers.authorization, 'Bearer test-token')
    harness.sendEvent(messageEvent('group', 7001, 88))
    const action = await harness.nextAction()
    assert.equal(action.action, 'send_group_msg')
    assert.equal(action.params.group_id, 30000)
    const segments = action.params.message
    assert.ok(Array.isArray(segments))
    assert.equal(segments.some((segment) => segment.type === 'reply'), false)
    assert.equal(segments.some((segment) => segment.type === 'at' && segment.data?.qq === '20000'), true)
    assert.match(segments.filter((segment) => segment.type === 'text').map((segment) => segment.data?.text ?? '').join(''), /pong/)
  } finally {
    await harness.cleanup()
  }
})

test('private replies never quote, while group replies can quote with message_seq when enabled', async () => {
  const harness = await createForwardHarness({ quoteReply: true })
  try {
    harness.sendEvent(messageEvent('private', 7101, 91))
    const privateAction = await harness.nextAction()
    assert.equal(privateAction.action, 'send_private_msg')
    assert.equal(privateAction.params.user_id, 20000)
    const privateSegments = privateAction.params.message
    assert.equal(privateSegments.some((segment) => segment.type === 'reply'), false)
    assert.equal(privateSegments.some((segment) => segment.type === 'at'), false)
    assert.match(privateSegments.filter((segment) => segment.type === 'text').map((segment) => segment.data?.text ?? '').join(''), /pong/)

    harness.sendEvent(messageEvent('group', 7102, 92))
    const groupAction = await harness.nextAction()
    assert.equal(groupAction.action, 'send_group_msg')
    const replySegment = groupAction.params.message.find((segment) => segment.type === 'reply')
    assert.deepEqual(replySegment?.data, { id: '7102', seq: 92 })
    assert.equal(groupAction.params.message.some((segment) => segment.type === 'at' && segment.data?.qq === '20000'), true)
  } finally {
    await harness.cleanup()
  }
})

test('admin approval commands are consumed before the chat allowlist', async () => {
  const harness = await createForwardHarness({
    quoteReply: false,
    admins: ['20000'],
    allowedChats: ['private:99999'],
  })
  try {
    harness.sendEvent(messageEvent('private', 7201, 101, '/approve abcdef'))
    const action = await harness.nextAction()
    assert.equal(action.action, 'send_private_msg')
    assert.equal(action.params.user_id, 20000)
    const text = action.params.message
      .filter((segment) => segment.type === 'text')
      .map((segment) => segment.data?.text ?? '')
      .join('')
    assert.match(text, /没有找到待确认请求 #abcdef/)
  } finally {
    await harness.cleanup()
  }
})
