import assert from 'node:assert/strict'
import { test } from 'node:test'

import { ApprovalQueue, parseApprovalCommand } from '../dsh-onebot/lib/approval.js'

test('parseApprovalCommand accepts English and Chinese approval forms', () => {
  assert.deepEqual(parseApprovalCommand('/approve a1b2c3d4'), { approved: true, code: 'a1b2c3d4' })
  assert.deepEqual(parseApprovalCommand('/deny A1B2C3D4'), { approved: false, code: 'a1b2c3d4' })
  assert.deepEqual(parseApprovalCommand('同意'), { approved: true })
  assert.deepEqual(parseApprovalCommand('拒绝 a1b2c3d4'), { approved: false, code: 'a1b2c3d4' })
  assert.deepEqual(parseApprovalCommand('/批准 a1b2c3d4'), { approved: true, code: 'a1b2c3d4' })
  assert.deepEqual(parseApprovalCommand('/approve'), { approved: true })
  assert.equal(parseApprovalCommand('同意一下'), undefined)
  assert.equal(parseApprovalCommand('/approve abc'), undefined)
  assert.equal(parseApprovalCommand('hello'), undefined)
})

test('approval requests reach every admin and settle with the first admin command', async () => {
  const privateMessages = []
  const chatMessages = []
  const queue = new ApprovalQueue({
    timeoutMs: 1000,
    sendPrivate: async (adminId, text) => { privateMessages.push({ adminId, text }) },
    sendChat: async (chat, text) => { chatMessages.push({ chat, text }) },
  })
  const chat = { type: 'group', id: '30000', key: 'group:30000' }
  const pending = queue.request({
    adminIds: ['10001', '10002'],
    summary: '修改 bot/handlers/example.mjs',
    requester: 'Alice (QQ 20000)',
    chat,
    connection: {},
  })
  await new Promise((resolve) => setImmediate(resolve))
  const code = [...queue.pending.keys()][0]
  assert.match(code, /^[0-9a-f]{8}$/)
  assert.equal(privateMessages.length, 2)
  assert.match(privateMessages[0].text, /Alice \(QQ 20000\)/)
  assert.match(privateMessages[0].text, /修改 bot\/handlers\/example\.mjs/)
  assert.match(privateMessages[0].text, new RegExp(`/approve ${code}`))
  assert.match(privateMessages[0].text, new RegExp(`/deny ${code}`))

  assert.equal(await queue.handleCommand({ text: '同意', isAdmin: true, chat, connection: {} }), true)
  const result = await pending
  assert.deepEqual(result, {
    approved: true,
    status: 'approved',
    detail: '管理员已同意这次操作。',
  })
  assert.equal(queue.pending.size, 0)
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(chatMessages.some(({ text }) => /需要管理员确认/.test(text)))
  assert.ok(chatMessages.some(({ text }) => text === `已同意 #${code}。`))
  queue.dispose()
})

test('approval commands require an admin and a code when multiple requests are pending', async () => {
  const chatMessages = []
  const queue = new ApprovalQueue({
    timeoutMs: 200,
    sendPrivate: async () => {},
    sendChat: async (_chat, text) => { chatMessages.push(text) },
  })
  const chat = { type: 'private', id: '10001', key: 'private:10001' }
  const first = queue.request({
    adminIds: ['10001'],
    summary: 'first request',
    requester: 'Alice',
    chat,
    connection: {},
  })
  const second = queue.request({
    adminIds: ['10001'],
    summary: 'second request',
    requester: 'Bob',
    chat,
    connection: {},
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(await queue.handleCommand({ text: '同意', isAdmin: false, chat, connection: {} }), false)
  assert.equal(await queue.handleCommand({ text: '同意', isAdmin: true, chat, connection: {} }), true)
  assert.ok(chatMessages.some((text) => /多个待确认请求/.test(text)))

  const codes = [...queue.pending.keys()]
  assert.equal(await queue.handleCommand({ text: `/deny ${codes[0]}`, isAdmin: true, chat, connection: {} }), true)
  const [firstResult, secondResult] = await Promise.all([first, second])
  assert.equal(firstResult.approved, false)
  assert.equal(firstResult.status, 'denied')
  assert.equal(secondResult.status, 'timeout')
  queue.dispose()
})

test('approval requests time out or fail cleanly without admins', async () => {
  const noAdmins = new ApprovalQueue({
    sendPrivate: async () => {},
    sendChat: async () => {},
  })
  const unavailable = await noAdmins.request({
    adminIds: [],
    summary: 'x',
    requester: 'Alice',
    chat: { type: 'private', id: '1', key: 'private:1' },
    connection: {},
  })
  assert.equal(unavailable.status, 'unavailable')

  const queue = new ApprovalQueue({
    timeoutMs: 20,
    sendPrivate: async () => {},
    sendChat: async () => {},
  })
  const timedOut = await queue.request({
    adminIds: ['10001'],
    summary: 'x',
    requester: 'Alice',
    chat: { type: 'private', id: '1', key: 'private:1' },
    connection: {},
  })
  assert.equal(timedOut.approved, false)
  assert.equal(timedOut.status, 'timeout')
  assert.equal(queue.pending.size, 0)
  queue.dispose()
})
