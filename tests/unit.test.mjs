import assert from 'node:assert/strict'
import { access, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { chatAllowed, normalizeConfig, userAllowed } from '../dsh-onebot/lib/config.js'
import { HandlerEngine } from '../dsh-onebot/lib/handlers.js'
import { ADMIN_APPROVAL_TOOL, SessionBrain } from '../dsh-onebot/lib/llm.js'
import { normalizeSegments, parseCQMessage, parseIncomingEvent, plainChatText, splitText } from '../dsh-onebot/lib/onebot.js'
import { RecentHistory, buildFallbackPrompt } from '../dsh-onebot/lib/prompt.js'
import { Config } from '../dsh-onebot/lib/schema.js'
import { JsonState } from '../dsh-onebot/lib/state.js'
import { prepareWorkspace } from '../dsh-onebot/lib/workspace.js'

const quietLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
}

async function tempDir(prefix = 'dsh-onebot-test-') {
  return mkdtemp(path.join(os.tmpdir(), prefix))
}

test('config applies defaults, expands paths, and rejects inconsistent model config', async () => {
  const dir = await tempDir()
  try {
    const config = normalizeConfig({
      workspace: dir,
      allowedChats: ['private:1', 'group:2'],
      admins: [123],
      onebot: { mode: 'reverse', port: 9876 },
    })
    assert.equal(config.workspace, dir)
    assert.equal(config.handlersDir, path.join(dir, 'bot', 'handlers'))
    assert.equal(config.dataFile, path.join(dir, 'bot', 'data', 'state.json'))
    assert.equal(config.onebot.port, 9876)
    assert.equal(config.onebot.path, '/')
    assert.deepEqual(config.allowedChats, ['private:1', 'group:2'])
    assert.deepEqual(config.admins, ['123'])
    assert.equal(config.llm.permissionPreset, 'workspace-write')
    assert.equal(config.llm.approvalPolicy, 'never')
    assert.equal(config.quoteReply, false)
    assert.deepEqual(config.llm.allowedUsers, [])
    assert.equal(config.llm.cancelOnTimeout, true)
    assert.deepEqual(config.onebot.allowedOrigins, [])
    assert.equal(chatAllowed([], 'group:3'), true)
    assert.equal(chatAllowed(['*'], 'group:3'), true)
    assert.equal(chatAllowed(['group:2'], 'group:3'), false)
    assert.equal(userAllowed([], '20000'), true)
    assert.equal(userAllowed(['*'], '20000'), true)
    assert.equal(userAllowed(['30000'], '20000'), false)
    assert.throws(() => normalizeConfig({ llm: { provider: 'p' } }), /must be configured together/)
    assert.throws(() => normalizeConfig({ allowedChats: ['123'] }), /allowedChats/)
    assert.throws(() => normalizeConfig({ timeZone: 'Not/AZone' }), /timeZone/)
    assert.throws(() => normalizeConfig({ workspace: dir, handlersDir: '../outside' }), /inside the workspace/)
    assert.throws(() => normalizeConfig({ workspace: dir, dataFile: path.join(os.tmpdir(), 'outside.json') }), /inside the workspace/)
    assert.throws(() => normalizeConfig({ onebot: { allowedOrigins: ['not a url'] } }), /allowedOrigins/)
    assert.throws(() => normalizeConfig({ onebot: { mode: 'reverse', host: '0.0.0.0' } }), /non-loopback/)
    const secured = normalizeConfig({ onebot: { mode: 'reverse', host: '0.0.0.0', accessToken: 'secret' } })
    assert.equal(secured.onebot.accessToken, 'secret')
    const origins = normalizeConfig({ onebot: { allowedOrigins: ['https://bot.example.com/path'] } })
    assert.deepEqual(origins.onebot.allowedOrigins, ['https://bot.example.com'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('native Config schema accepts the documented shape and rejects invalid enums', () => {
  const parsed = Config({
    workspace: 'C:/x',
    onebot: { mode: 'reverse', port: 8765 },
    llm: { provider: 'p', model: 'm', permissionPreset: null, maxConcurrency: 2 },
  })
  const unwrap = (value) => (value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value)
  const onebot = unwrap(parsed.onebot)
  const llm = unwrap(parsed.llm)
  assert.equal(unwrap(parsed.workspace), 'C:/x')
  assert.equal(onebot.mode, 'reverse')
  assert.equal(onebot.port, 8765)
  assert.equal(llm.permissionPreset, null)
  assert.throws(() => Config({ onebot: { mode: 'sideways' } }))
  assert.throws(() => Config({ maxMessageChars: 5 }))
})

test('workspace preparation creates starter files once and never overwrites later edits', async () => {
  const dir = await tempDir()
  try {
    const config = normalizeConfig({ workspace: dir, scaffold: true })
    await prepareWorkspace(config, quietLogger)
    for (const relative of ['AGENTS.md', 'bot/BOT.md', 'bot/handlers/ping.mjs', 'bot/handlers/_template.mjs']) {
      await access(path.join(dir, relative))
    }
    const botDoc = path.join(dir, 'bot', 'BOT.md')
    await writeFile(botDoc, 'hand-edited instructions', 'utf8')
    await prepareWorkspace(config, quietLogger)
    assert.equal(await readFile(botDoc, 'utf8'), 'hand-edited instructions')
    await rm(path.join(dir, 'bot', 'handlers', 'ping.mjs'))
    await prepareWorkspace(config, quietLogger)
    await assert.rejects(access(path.join(dir, 'bot', 'handlers', 'ping.mjs')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('OneBot message parsing supports arrays, CQ strings, @ detection, and filters', () => {
  const event = {
    post_type: 'message',
    message_type: 'group',
    self_id: 10000,
    user_id: 20000,
    group_id: 30000,
    message_id: 42,
    message_seq: 123,
    time: 1700000000,
    sender: { nickname: 'Alice', card: 'A', role: 'member' },
    message: [
      { type: 'at', data: { qq: '10000' } },
      { type: 'text', data: { text: ' hello ' } },
      { type: 'image', data: { file: 'x.png' } },
      { type: 'reply', data: { id: '7' } },
    ],
  }
  const parsed = parseIncomingEvent(event)
  assert.ok(parsed)
  assert.equal(parsed.chatKey, 'group:30000')
  assert.equal(parsed.chat.type, 'group')
  assert.equal(parsed.text, 'hello')
  assert.equal(parsed.rawText, ' hello ')
  assert.equal(parsed.atMe, true)
  assert.equal(parsed.replyTo, '7')
  assert.equal(parsed.fullText, '@我 hello [图片][回复:7]')
  assert.equal(parsed.messageId, 42)
  assert.equal(parsed.messageSeq, '123')
  assert.equal(parsed.time, 1700000000000)
  assert.equal(parsed.sender.displayName, 'A')
  assert.equal(parsed.sender.role, 'member')

  const cq = normalizeSegments({ message: '[CQ:at,qq=10000] hi&#44; there [CQ:face,id=1]' })
  assert.deepEqual(cq, [
    { type: 'at', data: { qq: '10000' } },
    { type: 'text', data: { text: ' hi, there ' } },
    { type: 'face', data: { id: '1' } },
  ])
  assert.deepEqual(parseCQMessage('a&amp;b&#91;c&#93;'), [{ type: 'text', data: { text: 'a&b[c]' } }])

  assert.equal(parseIncomingEvent({ ...event, user_id: 10000 }), undefined)
  assert.equal(parseIncomingEvent({ ...event, post_type: 'message_sent' }), undefined)
  assert.equal(parseIncomingEvent({ ...event, message_type: 'discuss' }), undefined)
  assert.equal(parseIncomingEvent({ post_type: 'notice' }), undefined)
})

test('splitText never exceeds its budget and preserves visible text', () => {
  const source = `${'a'.repeat(25)}\n${'b'.repeat(40)} ${'c'.repeat(30)}`
  const chunks = splitText(source, 20)
  assert.ok(chunks.length > 1)
  for (const chunk of chunks) assert.ok(chunk.length <= 20, `chunk too long: ${chunk.length}`)
  assert.equal(chunks.join('').replace(/\s/g, ''), source.replace(/\s/g, ''))
  assert.deepEqual(splitText('   ', 20), [])
})

test('plainChatText removes markdown fences and inline backticks for QQ replies', () => {
  assert.equal(plainChatText('可以试试 `help`、`flip` 这些命令。'), '可以试试 help、flip 这些命令。')
  assert.equal(plainChatText('说明：\n```js\nconst x = 1\n```\n完成'), '说明：\nconst x = 1\n完成')
  assert.equal(plainChatText('**加粗**保留，只有反引号会被去掉'), '**加粗**保留，只有反引号会被去掉')
  assert.equal(plainChatText('   '), '')
})

test('handler engine hot-reloads changed files and isolates load errors', async () => {
  const dir = await tempDir()
  try {
    const handlersDir = path.join(dir, 'handlers')
    const engine = new HandlerEngine({ handlersDir, logger: quietLogger })
    // A missing directory is an empty engine, not an exception.
    let snapshot = await engine.load()
    assert.deepEqual(snapshot.handlers, [])

    const { mkdir } = await import('node:fs/promises')
    await mkdir(handlersDir, { recursive: true })
    await writeFile(path.join(handlersDir, 'a.mjs'), `
export default {
  name: 'a',
  description: 'first',
  handle() { return 'one' },
}
export function dispose() { globalThis.__onebotTestDisposed = (globalThis.__onebotTestDisposed ?? 0) + 1 }
`)
    await writeFile(path.join(handlersDir, 'b.mjs'), 'export default { this is not valid javascript ===')
    await writeFile(path.join(handlersDir, '_ignored.mjs'), `export default { handle() {} }`)

    snapshot = await engine.load()
    assert.equal(snapshot.handlers.length, 1)
    assert.equal(snapshot.handlers[0].name, 'a')
    assert.equal(snapshot.handlers[0].description, 'first')
    assert.equal(snapshot.files.length, 2)
    assert.equal(snapshot.errors.length, 1)
    assert.match(snapshot.errors[0].message, /./)

    await writeFile(path.join(handlersDir, 'a.mjs'), `
export default [
  { name: 'a1', handle() { return 'two' } },
  { name: 'a2', handle() { return 'three' } },
]
`)
    snapshot = await engine.load()
    assert.deepEqual(snapshot.handlers.map((handler) => handler.name), ['a1', 'a2'])
    assert.equal(snapshot.handlers[0].description, '')
    assert.equal(globalThis.__onebotTestDisposed, 1)

    await engine.dispose()
    assert.equal(globalThis.__onebotTestDisposed, 1)
  } finally {
    delete globalThis.__onebotTestDisposed
    await rm(dir, { recursive: true, force: true })
  }
})

test('JSON state serializes concurrent updates and survives a new instance', async () => {
  const dir = await tempDir()
  try {
    const file = path.join(dir, 'state.json')
    const state = new JsonState(file, quietLogger)
    assert.equal(await state.get('missing', 5), 5)
    await state.set('name', 'atri')
    await state.set('nested', { a: [1, 2] })
    assert.deepEqual(await state.get('nested'), { a: [1, 2] })
    await Promise.all(Array.from({ length: 20 }, () => state.update('counter', 0, (current) => current + 1)))
    assert.equal(await state.get('counter', 0), 20)
    assert.equal(await state.delete('name'), true)
    assert.equal(await state.delete('name'), false)
    await assert.rejects(() => state.set('bad', undefined), /JSON-serializable/)

    const again = new JsonState(file, quietLogger)
    assert.equal(await again.get('counter'), 20)
    assert.equal(await again.get('name', 'gone'), 'gone')
    const raw = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(raw.counter, 20)

    await writeFile(file, 'not json')
    const fromCorrupt = new JsonState(file, quietLogger)
    assert.equal(await fromCorrupt.get('anything', 'fallback'), 'fallback')
    await fromCorrupt.set('ok', true)
    assert.equal(JSON.parse(await readFile(file, 'utf8')).ok, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('fallback prompt keeps the current message once and omits static instructions and handler status', async () => {
  const history = new RecentHistory(3)
  const first = history.addUser({
    chatKey: 'group:1',
    time: 1700000000000,
    sender: { displayName: 'Alice' },
    userId: '2',
    text: 'older message',
    fullText: 'older message',
  })
  const second = history.addUser({
    chatKey: 'group:1',
    time: 1700000001000,
    sender: { displayName: 'Bob' },
    userId: '3',
    text: 'x',
    fullText: 'x',
  })
  assert.equal(typeof first, 'number')
  assert.ok(second > first)
  history.addBot('group:1', 'older reply', 1700000002000)
  const parsed = parseIncomingEvent({
    post_type: 'message',
    message_type: 'group',
    self_id: '10000',
    user_id: '20000',
    group_id: '1',
    message_id: 99,
    time: 1700000003,
    sender: { nickname: 'Carol' },
    message: [{ type: 'text', data: { text: 'please fix it' } }],
  })
  const prompt = buildFallbackPrompt({
    parsed,
    history: history.snapshot('group:1'),
    reason: {
      kind: 'handler_error',
      handlerName: 'broken',
      error: { name: 'TypeError', message: 'boom', stack: 'TypeError: boom\n    at handler' },
    },
    loadErrors: [{ file: 'C:/ws/bot/handlers/bad.mjs', message: 'syntax error' }],
    timeZone: 'Asia/Shanghai',
    senderIsAdmin: true,
  })
  assert.ok(prompt.startsWith('[OneBot 消息]\n'))
  assert.match(prompt, /please fix it/)
  assert.equal(prompt.split('please fix it').length - 1, 1)
  assert.match(prompt, /TypeError: boom/)
  assert.match(prompt, /broken/)
  assert.match(prompt, /syntax error/)
  assert.match(prompt, /older reply/)
  assert.match(prompt, /发送者权限：管理员/)
  assert.doesNotMatch(prompt, /已加载的处理器/)
  assert.doesNotMatch(prompt, /代码处理器状态/)
  assert.doesNotMatch(prompt, /消息上下文/)
  assert.doesNotMatch(prompt, /消息段 JSON/)
  assert.doesNotMatch(prompt, /ask_user_question/)
  assert.doesNotMatch(prompt, /最小处理器示例/)
  assert.doesNotMatch(prompt, /如何接住这类消息/)
})

test('session brain creates a configured session, waits for the matching assistant message, and applies write policy', async () => {
  const dir = await tempDir()
  try {
    const config = normalizeConfig({
      workspace: dir,
      llm: { provider: 'test-provider', model: 'test-model', timeoutMs: 5000 },
    })
    const listeners = new Map()
    const calls = []
    const on = (name, fn) => {
      const list = listeners.get(name) ?? []
      list.push(fn)
      listeners.set(name, list)
      return () => {}
    }
    const emit = (name, ...args) => {
      for (const fn of [...(listeners.get(name) ?? [])]) fn(...args)
    }
    const services = new Map()
    const liveAgents = new Map()
    const session = { id: 'pending', header: { cwd: dir } }
    const agent = {
      id: 'pending',
      session,
      model: {
        current: () => ({ provider: 'test-provider', model: 'test-model' }),
        select: (selection) => calls.push(['model.select', selection]),
      },
      followup(message) {
        calls.push(['followup', message])
        const turn = 1
        emit('agent/inbox/claimed', { agent, message, turn })
        queueMicrotask(() => {
          emit('session/event', session, { type: 'turn/start', data: { turn }, seq: 1 })
          emit('session/event', session, { type: 'user/message', data: message, seq: 2 })
          emit('session/event', session, {
            type: 'assistant/message',
            data: { turn, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call' }] } },
            seq: 3,
          })
          emit('session/event', session, {
            type: 'assistant/message',
            data: { turn, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'final from session' }] } },
            seq: 4,
          })
          emit('session/event', session, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } }, seq: 5 })
        })
      },
    }
    services.set('permissionPresets', {
      resolve: () => ({ sandbox: 'workspace-write', approval: 'ask' }),
      set: (target, name) => calls.push(['permissionPresets.set', name, target === session]),
    })
    services.set('sandboxPolicy', { resolve: () => ({ mode: 'read-only' }) })
    services.set('approval', {
      overrideOf: () => undefined,
      setPolicy: (target, policy) => calls.push(['approval.setPolicy', policy, target === agent]),
    })
    services.set('sessionTitle', { rename: (_session, title) => calls.push(['title.rename', title]) })
    const ctx = {
      on,
      get: (name) => services.get(name),
      agents: {
        get: (id) => liveAgents.get(id),
        turnBoundaryOf: () => ({ lastTurn: 1 }),
      },
      sessionController: {
        resolveAgent: async (id) => ({ error: { code: 'session/not-found', message: `missing ${id}` } }),
        create: async (request) => {
          calls.push(['create', request])
          session.id = request.sessionId
          agent.id = request.sessionId
          liveAgents.set(request.sessionId, agent)
          return { sessionId: request.sessionId }
        },
      },
    }
    const brain = new SessionBrain({ ctx, config, logger: quietLogger })
    const sessionId = brain.sessionIdFor('group:1', '10000')
    assert.match(sessionId, /^onebot-[a-f0-9]{24}$/)
    const result = await brain.ask({ sessionId, prompt: 'the prompt', title: 'QQ 群 1' })
    assert.equal(result.text, 'final from session')
    assert.equal(result.sessionId, sessionId)
    const createCall = calls.find(([name]) => name === 'create')
    assert.equal(createCall[1].cwd, dir)
    assert.equal(createCall[1].sessionId, sessionId)
    assert.ok(calls.some(([name, policy, ok]) => name === 'approval.setPolicy' && policy === 'never' && ok))
    assert.ok(calls.some(([name, preset, ok]) => name === 'permissionPresets.set' && preset === 'workspace-write' && ok))
    assert.ok(calls.some(([name, title]) => name === 'title.rename' && title === 'QQ 群 1'))
    const selection = calls.find(([name]) => name === 'model.select')
    assert.deepEqual(selection[1], { provider: 'test-provider', model: 'test-model' })
    const followup = calls.find(([name]) => name === 'followup')
    assert.equal(followup[1].content[0].text, 'the prompt')
    brain.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('session brain registers an approval tool and gates state-changing tools for non-admin requests', async () => {
  const dir = await tempDir()
  try {
    const config = normalizeConfig({ workspace: dir, llm: { timeoutMs: 5000 } })
    const listeners = new Map()
    const on = (name, fn) => {
      const list = listeners.get(name) ?? []
      list.push(fn)
      listeners.set(name, list)
      return () => {}
    }
    const emit = (name, ...args) => {
      for (const fn of [...(listeners.get(name) ?? [])]) fn(...args)
    }
    const liveAgents = new Map()
    const removals = []
    const approvalCalls = []
    let registeredDefinition
    let guard
    const session = { id: 'onebot-approval-test', header: { cwd: dir } }
    const agent = {
      id: session.id,
      session,
      model: { current: () => undefined, select: () => {} },
      ctx: {
        tools: {
          register(definition) {
            registeredDefinition = definition
            return () => {
              removals.push('tool')
              if (registeredDefinition === definition) registeredDefinition = undefined
            }
          },
          guard(fn) {
            guard = fn
            return () => {
              removals.push('guard')
              if (guard === fn) guard = undefined
            }
          },
        },
        effect(callback) {
          callback()
          return () => {}
        },
      },
      async followup(message) {
        assert.equal(registeredDefinition?.name, ADMIN_APPROVAL_TOOL)
        approvalCalls.push(['guard-write-before', guard({ name: 'write', agent })?.info?.code])
        approvalCalls.push(['guard-read', guard({ name: 'read', agent })])
        approvalCalls.push(['guard-get-action', guard({ name: 'onebot_call_action', args: { action: 'get_group_list' }, agent })])
        approvalCalls.push(['guard-mutating-action', guard({ name: 'onebot_call_action', args: { action: 'delete_msg' }, agent })?.info?.code])
        approvalCalls.push(['guard-schedule', guard({ name: 'onebot_schedule_create', agent })])
        const result = await registeredDefinition.execute(
          { summary: '修改 bot/handlers/example.mjs' },
          { signal: new AbortController().signal },
        )
        approvalCalls.push(['tool-result', result])
        approvalCalls.push(['guard-write-after', guard({ name: 'write', agent })])
        emit('agent/inbox/claimed', { agent, message, turn: 1 })
        emit('session/event', session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
        emit('session/event', session, { type: 'user/message', data: message, seq: 2 })
        emit('session/event', session, {
          type: 'assistant/message',
          data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'approved final' }] } },
          seq: 3,
        })
        emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, seq: 4 })
      },
    }
    liveAgents.set(agent.id, agent)
    const ctx = {
      on,
      get: () => undefined,
      agents: {
        get: (id) => liveAgents.get(id),
        turnBoundaryOf: () => ({ lastTurn: 1 }),
      },
      sessionController: {},
    }
    const brain = new SessionBrain({ ctx, config, logger: quietLogger })
    const result = await brain.ask({
      sessionId: agent.id,
      prompt: 'do dangerous work',
      approvalContext: {
        isAdmin: false,
        requestApproval: async (summary, signal) => {
          approvalCalls.push(['requestApproval', summary, signal instanceof AbortSignal])
          return { approved: true, status: 'approved', detail: 'ok' }
        },
      },
    })
    assert.equal(result.text, 'approved final')
    assert.equal(approvalCalls.find(([name]) => name === 'guard-write-before')[1], 'ONEBOT_APPROVAL_REQUIRED')
    assert.equal(approvalCalls.find(([name]) => name === 'guard-read')[1], undefined)
    assert.equal(approvalCalls.find(([name]) => name === 'guard-get-action')[1], undefined)
    assert.equal(approvalCalls.find(([name]) => name === 'guard-mutating-action')[1], 'ONEBOT_APPROVAL_REQUIRED')
    assert.equal(approvalCalls.find(([name]) => name === 'guard-schedule')[1], undefined)
    assert.deepEqual(approvalCalls.find(([name]) => name === 'tool-result')[1], {
      approved: true,
      status: 'approved',
      detail: 'ok',
    })
    assert.deepEqual(
      approvalCalls.find(([name]) => name === 'requestApproval').slice(1),
      ['修改 bot/handlers/example.mjs', true],
    )
    assert.equal(approvalCalls.find(([name]) => name === 'guard-write-after')[1], undefined)
    assert.equal(guard({ name: 'write', agent }), undefined)
    brain.dispose()
    assert.ok(removals.includes('tool'))
    assert.ok(removals.includes('guard'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('session brain cancels a timed-out DSH turn when cancelOnTimeout is enabled', async () => {
  const dir = await tempDir()
  try {
    const config = normalizeConfig({
      workspace: dir,
      llm: { timeoutMs: 1000, cancelOnTimeout: true },
    })
    config.llm.timeoutMs = 20
    const calls = []
    const listeners = new Map()
    const sessionId = 'onebot-timeout-test'
    const session = { id: sessionId, header: { cwd: dir } }
    const agent = {
      id: sessionId,
      session,
      model: { current: () => undefined, select: () => {} },
      followup: () => {},
    }
    const ctx = {
      on: (name, fn) => {
        const list = listeners.get(name) ?? []
        list.push(fn)
        listeners.set(name, list)
        return () => {}
      },
      get: () => undefined,
      agents: {
        get: (id) => (id === sessionId ? agent : undefined),
        turnBoundaryOf: () => ({ lastTurn: 0 }),
      },
      sessionController: {
        resolveAgent: async () => ({ error: { code: 'session/not-found', message: 'missing' } }),
        create: async () => ({ sessionId }),
        cancel: (request) => {
          calls.push(request)
          return { accepted: true }
        },
      },
    }
    const brain = new SessionBrain({ ctx, config, logger: quietLogger })
    await assert.rejects(
      () => brain.ask({ sessionId, prompt: 'never answered', title: 'timeout test' }),
      /等待 DSH 会话回复超时/,
    )
    assert.deepEqual(calls, [{ sessionId }])
    brain.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
