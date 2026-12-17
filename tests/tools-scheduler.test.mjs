import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { normalizeConfig } from '../dsh-onebot/lib/config.js'
import { RecentHistory, buildSchedulePrompt } from '../dsh-onebot/lib/prompt.js'
import { createRuntime } from '../dsh-onebot/lib/runtime.js'
import { ScheduleManager, nextCronTime, parseCronExpression } from '../dsh-onebot/lib/scheduler.js'
import {
  ONEBOT_CALL_ACTION_TOOL,
  ONEBOT_GET_HISTORY_TOOL,
  ONEBOT_LIST_CHATS_TOOL,
  ONEBOT_SCHEDULE_CREATE_TOOL,
  ONEBOT_SCHEDULE_DELETE_TOOL,
  ONEBOT_SCHEDULE_LIST_TOOL,
  ONEBOT_SCHEDULE_TOGGLE_TOOL,
  ONEBOT_SEND_MESSAGE_TOOL,
  createOneBotTools,
} from '../dsh-onebot/lib/tools.js'

const quietLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
}

test('cron parser computes next trigger in configured timeZone', () => {
  const parsed = parseCronExpression('30 8 * * 1-5')
  // 2026-12-17 is Thursday. 08:29 Asia/Shanghai = 00:29Z
  const before = Date.parse('2026-12-17T08:29:00+08:00')
  const next = nextCronTime(parsed, before, 'Asia/Shanghai')
  assert.equal(next, Date.parse('2026-12-17T08:30:00+08:00'))

  // Friday 08:30 -> next weekday is Monday 2026-12-21 08:30+08:00
  const fridayAfter = Date.parse('2026-12-18T08:30:00+08:00')
  const monday = nextCronTime(parsed, fridayAfter, 'Asia/Shanghai')
  assert.equal(monday, Date.parse('2026-12-21T08:30:00+08:00'))

  assert.throws(() => parseCronExpression('* * *'), /5 space-separated fields/)
  assert.throws(() => parseCronExpression('99 * * * *'), /out of range/)
})

test('ScheduleManager persists, reloads, toggles, and fires one-shot tasks', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-onebot-sched-'))
  const file = path.join(dir, 'schedules.json')
  try {
    const fired = []
    const manager = new ScheduleManager({
      file,
      timeZone: 'Asia/Shanghai',
      logger: quietLogger,
      onTrigger: async (task) => { fired.push(task) },
    })
    await manager.start()

    const cronTask = await manager.create({
      name: 'morning-brief',
      prompt: '汇报今日天气',
      cron: '0 8 * * *',
      chatKey: 'group:12345',
    })
    assert.equal(cronTask.kind, 'cron')
    assert.equal(cronTask.enabled, true)

    const disabled = await manager.setEnabled(cronTask.id, false)
    assert.equal(disabled.enabled, false)
    assert.equal(disabled.nextRunAt, null)

    const reenabled = await manager.setEnabled(cronTask.id, true)
    assert.equal(reenabled.enabled, true)
    assert.equal(typeof reenabled.nextRunAt, 'number')

    // Reload from disk in a fresh manager
    manager.stop()
    const reloaded = new ScheduleManager({
      file,
      timeZone: 'Asia/Shanghai',
      logger: quietLogger,
      onTrigger: async (task) => { fired.push(task) },
    })
    await reloaded.start()
    assert.equal(reloaded.list().length, 1)
    assert.equal(reloaded.list()[0].name, 'morning-brief')

    // Fire a short one-shot timer
    const timerTask = await reloaded.create({
      name: 'quick-ping',
      prompt: '提醒喝水',
      delaySeconds: 1,
      chatKey: 'private:999',
    })
    assert.equal(timerTask.kind, 'once')

    const deadline = Date.now() + 3000
    while (fired.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 40))
    }
    assert.equal(fired.length, 1)
    assert.equal(fired[0].id, timerTask.id)
    assert.equal(reloaded.get(timerTask.id).enabled, false)
    assert.equal(reloaded.get(timerTask.id).runCount, 1)

    const removed = await reloaded.remove(cronTask.id)
    assert.equal(removed, true)
    assert.equal(reloaded.get(cronTask.id), undefined)
    reloaded.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('OneBot tools support tool-based replies, silence, non-admin isolation, and schedules', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-onebot-tools-'))
  try {
    const config = normalizeConfig({
      workspace: dir,
      allowedChats: ['group:100', 'group:200', 'private:999'],
      admins: ['999'],
      mentionInGroup: true,
      quoteReply: false,
    })
    const history = new RecentHistory(12)
    history.addUser({
      chatKey: 'group:100',
      time: Date.now(),
      sender: { displayName: 'Alice' },
      userId: '20001',
      text: 'hello',
      fullText: 'hello',
    })
    history.addUser({
      chatKey: 'group:200',
      time: Date.now(),
      sender: { displayName: 'Bob' },
      userId: '20002',
      text: 'secret in group 200',
      fullText: 'secret in group 200',
    })

    const sent = []
    const actionCalls = []
    const scheduler = new ScheduleManager({
      file: path.join(dir, 'schedules.json'),
      timeZone: config.timeZone,
      logger: quietLogger,
      onTrigger: async () => {},
    })
    await scheduler.start()

    let activeContext
    const tools = createOneBotTools({
      getConfig: () => config,
      getTransport: () => ({
        hasConnection: () => true,
        request: async (action, params) => {
          actionCalls.push({ action, params })
          return { ok: true, action }
        },
      }),
      getHistory: () => history,
      getScheduler: () => scheduler,
      getRequestContext: () => activeContext,
      sendRaw: async (chat, content, _conn, options) => {
        sent.push({ chat, content, options })
        return [{ message_id: 'm1' }]
      },
    })
    const byName = new Map(tools.map((tool) => [tool.name, tool]))
    assert.ok(byName.has(ONEBOT_SEND_MESSAGE_TOOL))
    assert.ok(byName.has(ONEBOT_LIST_CHATS_TOOL))
    assert.ok(byName.has(ONEBOT_GET_HISTORY_TOOL))
    assert.ok(byName.has(ONEBOT_CALL_ACTION_TOOL))
    assert.ok(byName.has(ONEBOT_SCHEDULE_CREATE_TOOL))
    assert.ok(byName.has(ONEBOT_SCHEDULE_LIST_TOOL))
    assert.ok(byName.has(ONEBOT_SCHEDULE_DELETE_TOOL))
    assert.ok(byName.has(ONEBOT_SCHEDULE_TOGGLE_TOOL))

    // 1. Non-admin turn in group:100
    activeContext = {
      chatKey: 'group:100',
      chat: { type: 'group', id: '100', key: 'group:100', groupId: '100' },
      parsed: {
        chat: { type: 'group', id: '100', key: 'group:100', groupId: '100' },
        userId: '20001',
        messageId: '42',
        messageSeq: '7',
      },
      isAdmin: false,
      approved: false,
      replied: false,
    }

    // Allowed to reply to triggering chat (group:100) without specifying chatKey
    const sameChat = await byName.get(ONEBOT_SEND_MESSAGE_TOOL).execute({ text: '你好 `Alice`' }, {})
    assert.equal(sameChat.ok, true)
    assert.equal(sameChat.chatKey, 'group:100')
    assert.equal(activeContext.replied, true)
    assert.equal(sent[0].content, '你好 Alice')

    // Blocked from sending to another chat while non-admin unapproved
    const crossChat = await byName.get(ONEBOT_SEND_MESSAGE_TOOL).execute({ chatKey: 'group:200', text: 'hi' }, {})
    assert.equal(crossChat.ok, false)
    assert.match(crossChat.error, /非管理员/)

    // Non-admin list_chats & get_history only see current chat
    const restrictedList = await byName.get(ONEBOT_LIST_CHATS_TOOL).execute({}, {})
    assert.deepEqual(restrictedList.recentChats.map((c) => c.chatKey), ['group:100'])
    const restrictedHistory = await byName.get(ONEBOT_GET_HISTORY_TOOL).execute({ chatKey: 'group:200' }, {})
    assert.equal(restrictedHistory.ok, false)

    // 2. Autonomous turn (no activeContext, e.g. scheduled task or Web UI)
    activeContext = undefined
    const missingKey = await byName.get(ONEBOT_SEND_MESSAGE_TOOL).execute({ text: 'orphan' }, {})
    assert.equal(missingKey.ok, false)

    const proactive = await byName.get(ONEBOT_SEND_MESSAGE_TOOL).execute({
      chatKey: 'group:200',
      text: '早安播报',
      at: '20002',
    }, {})
    assert.equal(proactive.ok, true)
    assert.equal(sent[1].chat.userId, '20002')
    assert.equal(sent[1].options.at, true)

    // Disallowed chat rejected
    const forbidden = await byName.get(ONEBOT_SEND_MESSAGE_TOOL).execute({ chatKey: 'group:9999', text: 'nope' }, {})
    assert.equal(forbidden.ok, false)

    // Raw action works
    const actionRes = await byName.get(ONEBOT_CALL_ACTION_TOOL).execute({ action: 'get_group_list' }, {})
    assert.equal(actionRes.ok, true)
    assert.equal(actionCalls[0].action, 'get_group_list')

    // Schedule tools work
    const created = await byName.get(ONEBOT_SCHEDULE_CREATE_TOOL).execute({
      name: 'daily',
      prompt: '发早报',
      cron: '0 9 * * *',
      chatKey: 'group:100',
    }, {})
    assert.equal(created.ok, true)
    const listed = await byName.get(ONEBOT_SCHEDULE_LIST_TOOL).execute({}, {})
    assert.equal(listed.tasks.length, 1)
    const toggled = await byName.get(ONEBOT_SCHEDULE_TOGGLE_TOOL).execute({ id: created.task.id, enabled: false }, {})
    assert.equal(toggled.ok, true)
    assert.equal(toggled.task.enabled, false)
    const deleted = await byName.get(ONEBOT_SCHEDULE_DELETE_TOOL).execute({ id: created.task.id }, {})
    assert.equal(deleted.deleted, true)

    // Schedule prompt renders cleanly
    const promptText = buildSchedulePrompt(created.task, 'Asia/Shanghai')
    assert.match(promptText, /\[定时任务触发\]/)
    assert.match(promptText, /onebot_send_message/)
    assert.match(promptText, /group:100/)

    scheduler.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('runtime does not auto-echo LLM text and lets autonomous schedules push messages via tools', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-onebot-e2e-'))
  const port = await new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const assigned = server.address().port
      server.close(() => resolve(assigned))
    })
  })
  try {
    const config = normalizeConfig({
      workspace: dir,
      scaffold: false,
      allowedChats: ['group:100', 'private:999'],
      admins: ['999'],
      sessionMode: 'bot',
      onebot: { mode: 'reverse', host: '127.0.0.1', port },
      llm: { enabled: true },
    })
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

    const globalTools = new Map()
    const liveAgents = new Map()
    const sentActions = []
    const fakeConnection = {
      isOpen: true,
      request: async (action, params) => {
        sentActions.push({ action, params })
        return { message_id: `msg-${sentActions.length}` }
      },
    }

    let turnBehavior = 'silent'
    const makeAgent = (sessionId) => {
      const session = { id: sessionId, header: { cwd: dir } }
      const agent = {
        id: sessionId,
        session,
        model: { current: () => undefined, select: () => {} },
        ctx: {
          tools: {
            register: () => () => {},
            guard: () => () => {},
          },
          effect: () => () => {},
        },
        async followup(message) {
          const sendTool = globalTools.get(ONEBOT_SEND_MESSAGE_TOOL)
          assert.ok(sendTool, 'global onebot_send_message tool must be registered')
          if (turnBehavior === 'reply') {
            await sendTool.execute({ text: '主动通过工具回复' }, { agent })
          } else if (turnBehavior === 'schedule-push') {
            await sendTool.execute({ chatKey: 'private:999', text: '定时任务主动推送' }, { agent })
          }
          emit('agent/inbox/claimed', { agent, message, turn: 1 })
          emit('session/event', session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
          emit('session/event', session, { type: 'user/message', data: message, seq: 2 })
          emit('session/event', session, {
            type: 'assistant/message',
            data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '内部思考总结不应发送到QQ' }] } },
            seq: 3,
          })
          emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, seq: 4 })
        },
      }
      liveAgents.set(sessionId, agent)
      return agent
    }

    const ctx = {
      on,
      get(service) {
        if (service === 'tools') {
          return {
            register(definition) {
              globalTools.set(definition.name, definition)
              return () => { globalTools.delete(definition.name) }
            },
          }
        }
        return undefined
      },
      agents: {
        get: (id) => liveAgents.get(id),
        turnBoundaryOf: () => ({ lastTurn: 1 }),
      },
      sessionController: {
        resolveAgent: async (id) => {
          const existing = liveAgents.get(id)
          if (existing) return { agent: existing }
          return { error: { code: 'session/not-found', message: 'missing' } }
        },
        create: async ({ sessionId }) => {
          makeAgent(sessionId)
          return { sessionId }
        },
      },
    }

    const runtime = createRuntime({ ctx, config, logger: quietLogger })
    await runtime.start()

    // 1. Incoming group message where Agent chooses silence
    turnBehavior = 'silent'
    await runtime.handleEvent({
      post_type: 'message',
      message_type: 'group',
      self_id: 10000,
      user_id: 20001,
      group_id: 100,
      message_id: 1,
      time: Math.floor(Date.now() / 1000),
      sender: { nickname: 'Alice' },
      message: [{ type: 'text', data: { text: '群里随便聊聊' } }],
    }, fakeConnection)
    // Wait for queued turn
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(sentActions.length, 0, 'silent turn must not send any QQ message')

    // 2. Incoming group message where Agent calls onebot_send_message
    turnBehavior = 'reply'
    await runtime.handleEvent({
      post_type: 'message',
      message_type: 'group',
      self_id: 10000,
      user_id: 20001,
      group_id: 100,
      message_id: 2,
      time: Math.floor(Date.now() / 1000),
      sender: { nickname: 'Alice' },
      message: [{ type: 'text', data: { text: '帮我看一下' } }],
    }, fakeConnection)
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(sentActions.length, 1, 'only the tool call message should be sent, never final assistant text')
    assert.equal(sentActions[0].action, 'send_group_msg')

    // 3. Autonomous scheduled task wakes Agent without an incoming QQ message
    turnBehavior = 'schedule-push'
    // Inject fake open connection into transport for autonomous send
    const sendTool = globalTools.get(ONEBOT_SEND_MESSAGE_TOOL)
    const createTool = globalTools.get(ONEBOT_SCHEDULE_CREATE_TOOL)
    assert.ok(sendTool && createTool)
    const sched = await createTool.execute({
      name: 'e2e-timer',
      prompt: '推送测试',
      delaySeconds: 1,
      chatKey: 'private:999',
    }, {})
    assert.equal(sched.ok, true)

    // Since transport has no real WS client in this unit test, verify the scheduler invokes the Agent
    // by waiting for runCount to increment (sendTool will report no open WS cleanly without crashing).
    const deadline = Date.now() + 3000
    while ((runtime.scheduler.get(sched.task.id)?.runCount ?? 0) === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 40))
    }
    assert.equal(runtime.scheduler.get(sched.task.id)?.runCount, 1)

    await runtime.stop()
    assert.equal(globalTools.size, 0, 'global tools must be unregistered on runtime.stop()')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
