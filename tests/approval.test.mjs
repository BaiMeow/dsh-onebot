import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  ApprovalQueue,
  formatDuration,
  parseApprovalCommand,
  parseDuration,
} from '../dsh-onebot/lib/approval.js'

test('parseDuration and formatDuration handle common forms', () => {
  assert.deepEqual(parseDuration('once'), { ms: 0 })
  assert.deepEqual(parseDuration('1次'), { ms: 0 })
  assert.deepEqual(parseDuration('30m'), { ms: 30 * 60_000 })
  assert.deepEqual(parseDuration('2小时'), { ms: 2 * 3_600_000 })
  assert.deepEqual(parseDuration('1d'), { ms: 86_400_000 })
  assert.deepEqual(parseDuration('永久'), { ms: null })
  assert.equal(parseDuration('abc'), undefined)

  assert.equal(formatDuration(0), '仅本次')
  assert.equal(formatDuration(null), '永久（本次运行有效）')
  assert.equal(formatDuration(15 * 60_000), '15 分钟')
  assert.equal(formatDuration(2 * 3_600_000), '2 小时')
  assert.equal(formatDuration(86_400_000), '1 天')
})

test('parseApprovalCommand accepts short numeric codes, durations, and trust commands', () => {
  assert.deepEqual(parseApprovalCommand('/approve 1'), {
    type: 'decision', approved: true, code: '1', short: false, explicitSlash: true,
  })
  assert.deepEqual(parseApprovalCommand('同意 #2 30m'), {
    type: 'decision', approved: true, code: '2', duration: { ms: 30 * 60_000 }, short: false, explicitSlash: false,
  })
  assert.deepEqual(parseApprovalCommand('同意 1 once'), {
    type: 'decision', approved: true, code: '1', duration: { ms: 0 }, short: false, explicitSlash: false,
  })
  assert.deepEqual(parseApprovalCommand('同意 1h'), {
    type: 'decision', approved: true, duration: { ms: 3_600_000 }, short: false, explicitSlash: false,
  })
  assert.deepEqual(parseApprovalCommand('拒绝 3'), {
    type: 'decision', approved: false, code: '3', short: false, explicitSlash: false,
  })
  assert.deepEqual(parseApprovalCommand('y'), {
    type: 'decision', approved: true, short: true, explicitSlash: false,
  })
  assert.deepEqual(parseApprovalCommand('n'), {
    type: 'decision', approved: false, short: true, explicitSlash: false,
  })
  assert.deepEqual(parseApprovalCommand('/pending'), { type: 'pending', explicitSlash: true })
  assert.deepEqual(parseApprovalCommand('待审批'), { type: 'pending', explicitSlash: false })
  assert.deepEqual(parseApprovalCommand('/trust 20000 2h'), {
    type: 'trust', target: '20000', duration: { ms: 2 * 3_600_000 }, explicitSlash: true,
  })
  assert.deepEqual(parseApprovalCommand('/untrust all'), {
    type: 'untrust', target: 'all', explicitSlash: true,
  })
  assert.deepEqual(parseApprovalCommand('/trusts'), { type: 'trusts', explicitSlash: true })

  // Ordinary chat text must not be parsed as approval commands
  assert.equal(parseApprovalCommand('同意一下'), undefined)
  assert.equal(parseApprovalCommand('同意 明天去吃饭'), undefined)
  assert.equal(parseApprovalCommand('hello'), undefined)
})

test('async submit returns pending immediately, fires onApproved, and grants temporary trust', async () => {
  const privateMessages = []
  const chatMessages = []
  const approvedEvents = []
  let nextMsgId = 1000
  const queue = new ApprovalQueue({
    ttlMs: 60_000,
    grantMs: 15 * 60_000,
    sendPrivate: async (adminId, text) => {
      const id = String(++nextMsgId)
      privateMessages.push({ adminId, text, id })
      return [{ message_id: id }]
    },
    sendChat: async (chat, text) => {
      const id = String(++nextMsgId)
      chatMessages.push({ chat, text, id })
      return [{ message_id: id }]
    },
    onApproved: (entry, meta) => {
      approvedEvents.push({ code: entry.code, summary: entry.summary, meta })
    },
  })

  const groupChat = { type: 'group', id: '30000', key: 'group:30000' }
  const adminPrivate = { type: 'private', id: '10001', key: 'private:10001' }

  const submitted = await queue.submit({
    adminIds: ['10001', '10002'],
    summary: '修改 bot/handlers/example.mjs',
    requester: 'Alice (QQ 20000)',
    requesterId: '20000',
    chat: groupChat,
    connection: {},
    payload: { sessionId: 'onebot-test' },
  })
  assert.equal(submitted.approved, false)
  assert.equal(submitted.status, 'pending')
  assert.equal(submitted.code, '1')
  assert.equal(privateMessages.length, 2)
  assert.match(privateMessages[0].text, /#1/)
  assert.match(privateMessages[0].text, /Alice \(QQ 20000\)/)
  assert.ok(chatMessages.some(({ text }) => /编号 #1/.test(text)))

  // Bare "同意" in group chat without quoting must NOT be consumed (prevents false triggers)
  assert.equal(await queue.handleCommand({
    text: '同意',
    isAdmin: true,
    userId: '10001',
    chat: groupChat,
    connection: {},
  }), false)
  assert.equal(queue.pending.size, 1)

  // Non-admin cannot approve
  assert.equal(await queue.handleCommand({
    text: '同意 1',
    isAdmin: false,
    userId: '20000',
    chat: groupChat,
    connection: {},
  }), false)

  // Admin approves in private chat
  assert.equal(await queue.handleCommand({
    text: '同意',
    isAdmin: true,
    userId: '10001',
    chat: adminPrivate,
    connection: {},
  }), true)
  assert.equal(queue.pending.size, 0)
  assert.equal(approvedEvents.length, 1)
  assert.equal(approvedEvents[0].code, '1')
  assert.equal(approvedEvents[0].meta.grantMs, 15 * 60_000)

  // Subsequent request from the same user in the same chat is auto-approved via temporary trust
  assert.equal(queue.isTrusted({ userId: '20000', chatKey: 'group:30000' }).trusted, true)
  const second = await queue.submit({
    adminIds: ['10001'],
    summary: '再微调一下文案',
    requester: 'Alice (QQ 20000)',
    requesterId: '20000',
    chat: groupChat,
    connection: {},
  })
  assert.equal(second.approved, true)
  assert.equal(second.status, 'approved')

  queue.dispose()
})

test('quote-reply resolves specific pending requests and once skips temporary trust', async () => {
  const chatMessages = []
  const approvedEvents = []
  const deniedEvents = []
  let nextMsgId = 5000
  const queue = new ApprovalQueue({
    ttlMs: 60_000,
    grantMs: 15 * 60_000,
    sendPrivate: async () => [{ message_id: String(++nextMsgId) }],
    sendChat: async (_chat, text) => {
      const id = String(++nextMsgId)
      chatMessages.push({ text, id })
      return [{ message_id: id }]
    },
    onApproved: (entry, meta) => approvedEvents.push({ code: entry.code, meta }),
    onDenied: (entry) => deniedEvents.push(entry.code),
  })

  const groupChat = { type: 'group', id: '30000', key: 'group:30000' }
  const first = await queue.submit({
    adminIds: ['10001'],
    summary: 'first request',
    requester: 'Alice',
    requesterId: '20001',
    chat: groupChat,
    connection: {},
  })
  const firstNoticeId = chatMessages[chatMessages.length - 1].id

  const second = await queue.submit({
    adminIds: ['10001'],
    summary: 'second request',
    requester: 'Bob',
    requesterId: '20002',
    chat: groupChat,
    connection: {},
  })
  const secondNoticeId = chatMessages[chatMessages.length - 1].id
  assert.equal(first.code, '1')
  assert.equal(second.code, '2')

  // Quote-reply to #2 in group chat with "拒绝"
  assert.equal(await queue.handleCommand({
    text: '拒绝',
    isAdmin: true,
    userId: '10001',
    replyTo: secondNoticeId,
    chat: groupChat,
    connection: {},
  }), true)
  assert.deepEqual(deniedEvents, ['2'])

  // Quote-reply to #1 in group chat with "同意 once" -> approves without temporary trust
  assert.equal(await queue.handleCommand({
    text: '同意 once',
    isAdmin: true,
    userId: '10001',
    replyTo: firstNoticeId,
    chat: groupChat,
    connection: {},
  }), true)
  assert.equal(approvedEvents.length, 1)
  assert.equal(approvedEvents[0].code, '1')
  assert.equal(approvedEvents[0].meta.grantMs, 0)
  assert.equal(queue.isTrusted({ userId: '20001', chatKey: 'group:30000' }).trusted, false)

  queue.dispose()
})

test('trust, untrust, trusts, and pending commands work cleanly', async () => {
  const notices = []
  const queue = new ApprovalQueue({
    ttlMs: 30,
    sendPrivate: async () => [{ message_id: '9001' }],
    sendChat: async (_chat, text) => { notices.push(text) },
  })
  const groupChat = { type: 'group', id: '30000', key: 'group:30000' }

  // Grant trust to a user and to a group
  assert.equal(await queue.handleCommand({
    text: '/trust 20000 30m',
    isAdmin: true,
    userId: '10001',
    chat: groupChat,
    connection: {},
  }), true)
  assert.equal(queue.isTrusted({ userId: '20000', chatKey: 'group:99999' }).trusted, true)

  assert.equal(await queue.handleCommand({
    text: '/trust group 1h',
    isAdmin: true,
    userId: '10001',
    chat: groupChat,
    connection: {},
  }), true)
  assert.equal(queue.isTrusted({ userId: '29999', chatKey: 'group:30000' }).trusted, true)

  assert.equal(await queue.handleCommand({
    text: '/trusts',
    isAdmin: true,
    userId: '10001',
    chat: groupChat,
    connection: {},
  }), true)
  assert.ok(notices.some((text) => /QQ 20000/.test(text) && /群 30000/.test(text)))

  assert.equal(await queue.handleCommand({
    text: '/untrust all',
    isAdmin: true,
    userId: '10001',
    chat: groupChat,
    connection: {},
  }), true)
  assert.equal(queue.isTrusted({ userId: '20000', chatKey: 'group:30000' }).trusted, false)

  // Without admins, submit returns unavailable
  const unavailable = await queue.submit({
    adminIds: [],
    summary: 'x',
    requester: 'Alice',
    chat: groupChat,
    connection: {},
  })
  assert.equal(unavailable.status, 'unavailable')

  // TTL expiry cleans up pending requests
  const exp = await queue.submit({
    adminIds: ['10001'],
    summary: 'will expire',
    requester: 'Alice',
    requesterId: '20000',
    chat: groupChat,
    connection: {},
  })
  assert.equal(exp.status, 'pending')
  assert.equal(queue.pending.size, 1)
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(queue.pending.size, 0)

  queue.dispose()
})
