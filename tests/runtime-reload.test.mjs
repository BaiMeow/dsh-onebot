import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { apply } from '../dsh-onebot/index.js'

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

async function waitFor(check, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value !== undefined && value !== false) return value
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw lastError ?? new Error('condition was not met before timeout')
}

async function health(port) {
  const response = await fetch(`http://127.0.0.1:${port}/_onebot/health`, { signal: AbortSignal.timeout(500) })
  if (!response.ok) return undefined
  return response.json()
}

test('apply() applies volatile config changes live and restarts only for structural changes', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'dsh-onebot-reload-'))
  const portA = await freePort()
  const portB = await freePort()
  const cleanups = []
  const listeners = new Map()
  const logs = []
  const logger = {
    debug: (message) => logs.push(['debug', message]),
    info: (message) => logs.push(['info', message]),
    warn: (message) => logs.push(['warn', message]),
    error: (message) => logs.push(['error', message]),
  }
  const onebot = ref({
    mode: 'reverse',
    host: '127.0.0.1',
    port: portA,
    path: '/',
    url: 'ws://127.0.0.1:3001',
    accessToken: '',
    accessTokenEnv: '',
    allowedOrigins: [],
    actionTimeoutMs: 15000,
    heartbeatMs: 30000,
  })
  const llm = ref({
    enabled: false,
    allowedChats: [],
    allowedUsers: [],
    provider: '',
    model: '',
    reasoningEffort: '',
    agentPreset: '',
    timeoutMs: 300000,
    maxConcurrency: 1,
    cancelOnTimeout: true,
    permissionPreset: 'workspace-write',
    approvalPolicy: 'never',
    fallbackErrorMessage: 'err',
    emptyReplyMessage: 'empty',
  })
  const allowedChats = ref([])
  const rawConfig = {
    enabled: true,
    workspace: ref(workspace),
    handlersDir: ref('bot/handlers'),
    dataFile: ref('bot/data/state.json'),
    allowedChats,
    admins: ref([]),
    sessionMode: ref('chat'),
    groupRequireAt: ref(false),
    quoteReply: ref(true),
    mentionInGroup: ref(true),
    maxMessageChars: ref(1500),
    historyLimit: ref(12),
    timeZone: ref('Asia/Shanghai'),
    scaffold: true,
    onebot,
    llm,
  }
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
      const cleanup = callback()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
  }
  const emit = (event, ...args) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(...args)
  }

  try {
    apply(ctx, rawConfig)
    const initial = await waitFor(async () => health(portA))
    assert.equal(initial.ok, true)
    assert.deepEqual(initial.llm.allowedChats, [])
    assert.deepEqual(initial.llm.allowedUsers, [])

    // Behavior/allowlist changes update the same runtime without moving the port.
    allowedChats.set(['private:1'])
    llm.set({ ...llm.get(), allowedChats: ['private:1'], allowedUsers: ['2'] })
    emit('app-boot/config-reload')
    const updated = await waitFor(async () => {
      const current = await health(portA)
      return current?.llm?.allowedChats?.length === 1 && current.llm.allowedUsers[0] === '2' ? current : undefined
    })
    assert.deepEqual(updated.llm.allowedChats, ['private:1'])
    assert.deepEqual(updated.llm.allowedUsers, ['2'])
    assert.equal(updated.workspace, workspace)

    // Connection settings are structural: the old listener closes and a new one starts.
    onebot.set({ ...onebot.get(), port: portB })
    emit('app-boot/config-reload')
    const moved = await waitFor(async () => health(portB))
    assert.equal(moved.ok, true)
    await waitFor(async () => {
      try {
        await health(portA)
        return false
      } catch {
        return true
      }
    })
  } catch (error) {
    for (const entry of logs) console.error(entry[0].toUpperCase(), entry[1])
    throw error
  } finally {
    for (const cleanup of cleanups.splice(0)) {
      try { cleanup() } catch {}
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
    await rm(workspace, { recursive: true, force: true })
  }
})
