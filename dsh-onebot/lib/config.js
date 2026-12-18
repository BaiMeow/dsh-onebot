/**
 * Configuration parsing and path derivation for the OneBot v11 plugin.
 * DSH may hand us the raw YAML value, so every default and invariant lives here.
 */

import os from 'node:os'
import path from 'node:path'

const CHAT_KEY = /^(group|private):.+$/

function expandHome(value) {
  if (value === '~') return os.homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(os.homedir(), value.slice(2))
  return value
}

function stringValue(value) {
  if (value === undefined || value === null) return ''
  return typeof value === 'string' ? value : String(value)
}

function trimmed(value) {
  const text = stringValue(value).trim()
  return text === '' ? undefined : text
}

function booleanValue(value, fallback, name) {
  if (value === undefined || value === null) return fallback
  if (typeof value === 'boolean') return value
  throw new Error(`onebot: ${name} must be a boolean`)
}

function integerValue(value, fallback, name, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined || value === null || value === '') return fallback
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`onebot: ${name} must be an integer between ${min} and ${max}`)
  }
  return number
}

function optionalInteger(value, fallback, name, bounds) {
  return value === undefined ? fallback : integerValue(value, fallback, name, bounds)
}

function chatList(value, name) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error(`onebot: ${name} must be an array of chat keys`)
  const result = []
  for (const item of value) {
    const key = stringValue(item).trim()
    if (key === '') continue
    if (key !== '*' && !CHAT_KEY.test(key)) {
      throw new Error(`onebot: ${name} entry "${key}" must be "*" or "<private|group>:<id>"`)
    }
    if (!result.includes(key)) result.push(key)
  }
  return result
}

function idList(value, name, { allowWildcard = false } = {}) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error(`onebot: ${name} must be an array of QQ ids`)
  const result = []
  for (const item of value) {
    const id = stringValue(item).trim()
    if (id === '') continue
    if (id === '*' && allowWildcard) {
      if (!result.includes('*')) result.push('*')
      continue
    }
    if (!result.includes(id)) result.push(id)
  }
  return result
}

function originList(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error('onebot: onebot.allowedOrigins must be an array of origins')
  const result = []
  for (const item of value) {
    const raw = stringValue(item).trim()
    if (raw === '') continue
    if (raw === '*') {
      if (!result.includes('*')) result.push('*')
      continue
    }
    let origin
    try {
      const parsed = new URL(raw)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('unsupported protocol')
      origin = parsed.origin
    } catch {
      throw new Error(`onebot: onebot.allowedOrigins entry "${raw}" must be an http(s) origin or "*"`)
    }
    if (!result.includes(origin)) result.push(origin)
  }
  return result
}

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]' || host === '0:0:0:0:0:0:0:1'
}

function resolveInsideWorkspace(workspace, name, value) {
  const target = path.resolve(workspace, expandHome(value))
  const relative = path.relative(workspace, target)
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`onebot: ${name} must resolve to a path inside the workspace`)
  }
  return target
}

function normalizePath(value) {
  let result = trimmed(value) ?? '/'
  if (!result.startsWith('/')) result = `/${result}`
  result = result.replace(/\/+$/, '')
  return result === '' ? '/' : result
}

/**
 * Resolve the runtime configuration, applying defaults and rejecting malformed values before any I/O starts.
 * @param {Record<string, any>} input raw plugin config.
 * @returns {Record<string, any>} normalized configuration with absolute paths.
 */
export function normalizeConfig(input) {
  const raw = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {}
  if (raw.enabled === false) return { enabled: false }

  const workspaceInput = trimmed(raw.workspace)
  const workspace = path.resolve(expandHome(workspaceInput ?? path.join(os.homedir(), 'dsh-onebot-workspace')))
  const handlersDir = resolveInsideWorkspace(workspace, 'handlersDir', trimmed(raw.handlersDir) ?? 'bot/handlers')
  const dataFile = resolveInsideWorkspace(workspace, 'dataFile', trimmed(raw.dataFile) ?? 'bot/data/state.json')

  const botRoot = path.join(workspace, 'bot')
  const docsFile = path.join(botRoot, 'BOT.md')

  const onebotRaw = raw.onebot !== null && typeof raw.onebot === 'object' && !Array.isArray(raw.onebot) ? raw.onebot : {}
  const onebotMode = trimmed(onebotRaw.mode) ?? 'reverse'
  if (onebotMode !== 'reverse' && onebotMode !== 'forward') {
    throw new Error('onebot: onebot.mode must be "reverse" or "forward"')
  }

  let accessToken = stringValue(onebotRaw.accessToken).trim()
  const accessTokenEnv = trimmed(onebotRaw.accessTokenEnv)
  if (accessTokenEnv !== undefined) {
    const fromEnv = process.env[accessTokenEnv]
    if (fromEnv === undefined || fromEnv === '') {
      throw new Error(`onebot: environment variable "${accessTokenEnv}" named by onebot.accessTokenEnv is not set`)
    }
    accessToken = fromEnv
  }

  let forwardUrl
  if (onebotMode === 'forward') {
    forwardUrl = trimmed(onebotRaw.url) ?? 'ws://127.0.0.1:3001'
    let parsed
    try {
      parsed = new URL(forwardUrl)
    } catch {
      throw new Error(`onebot: onebot.url "${forwardUrl}" is not a valid URL`)
    }
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
      throw new Error('onebot: onebot.url must use ws:// or wss://')
    }
  }

  const reverseHost = trimmed(onebotRaw.host) ?? '127.0.0.1'
  const reversePort = optionalInteger(onebotRaw.port, 8765, 'onebot.port', { min: 1, max: 65535 })
  const reversePath = normalizePath(onebotRaw.path)
  const allowedOrigins = originList(onebotRaw.allowedOrigins)
  if (onebotMode === 'reverse' && !isLoopbackHost(reverseHost) && accessToken === '') {
    throw new Error('onebot: reverse WebSocket on a non-loopback host requires onebot.accessToken or onebot.accessTokenEnv')
  }
  const actionTimeoutMs = optionalInteger(onebotRaw.actionTimeoutMs, 15000, 'onebot.actionTimeoutMs', { min: 100, max: 600000 })
  const heartbeatMs = optionalInteger(onebotRaw.heartbeatMs, 30000, 'onebot.heartbeatMs', { min: 1000, max: 3600000 })

  const llmRaw = raw.llm !== null && typeof raw.llm === 'object' && !Array.isArray(raw.llm) ? raw.llm : {}
  const provider = trimmed(llmRaw.provider)
  const model = trimmed(llmRaw.model)
  if ((provider === undefined) !== (model === undefined)) {
    throw new Error('onebot: llm.provider and llm.model must be configured together')
  }
  const permissionPresetRaw = llmRaw.permissionPreset
  let permissionPreset
  if (permissionPresetRaw === undefined) permissionPreset = 'workspace-write'
  else if (permissionPresetRaw === null || permissionPresetRaw === false || permissionPresetRaw === '') permissionPreset = null
  else if (typeof permissionPresetRaw === 'string') permissionPreset = permissionPresetRaw.trim()
  else throw new Error('onebot: llm.permissionPreset must be a preset name or null')

  const approvalPolicy = trimmed(llmRaw.approvalPolicy) ?? 'never'
  if (approvalPolicy !== 'never' && approvalPolicy !== 'ask') {
    throw new Error('onebot: llm.approvalPolicy must be "never" or "ask"')
  }

  const sessionMode = trimmed(raw.sessionMode) ?? 'chat'
  if (sessionMode !== 'chat' && sessionMode !== 'bot') {
    throw new Error('onebot: sessionMode must be "chat" or "bot"')
  }

  const approvalRaw = raw.approval !== null && typeof raw.approval === 'object' && !Array.isArray(raw.approval) ? raw.approval : {}
  const approvalMode = trimmed(approvalRaw.mode) ?? 'standard'
  if (approvalMode !== 'standard' && approvalMode !== 'strict' && approvalMode !== 'off') {
    throw new Error('onebot: approval.mode must be "standard", "strict", or "off"')
  }
  const approvalTtlMinutes = optionalInteger(approvalRaw.ttlMinutes, 30, 'approval.ttlMinutes', { min: 1, max: 1440 })
  const approvalGrantMinutes = optionalInteger(approvalRaw.grantMinutes, 15, 'approval.grantMinutes', { min: 0, max: 1440 })

  const maxMessageChars = integerValue(raw.maxMessageChars, 1500, 'maxMessageChars', { min: 50, max: 20000 })
  const historyLimit = integerValue(raw.historyLimit, 12, 'historyLimit', { min: 0, max: 100 })
  const timeZone = trimmed(raw.timeZone) ?? 'Asia/Shanghai'
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(0)
  } catch {
    throw new Error(`onebot: timeZone "${timeZone}" is not a valid IANA time zone`)
  }

  return {
    enabled: true,
    workspace,
    handlersDir,
    dataFile,
    docsFile,
    botRoot,
    sessionMode,
    allowedChats: chatList(raw.allowedChats, 'allowedChats'),
    admins: idList(raw.admins, 'admins'),
    approval: {
      mode: approvalMode,
      ttlMinutes: approvalTtlMinutes,
      grantMinutes: approvalGrantMinutes,
    },
    groupRequireAt: booleanValue(raw.groupRequireAt, false, 'groupRequireAt'),
    quoteReply: booleanValue(raw.quoteReply, false, 'quoteReply'),
    mentionInGroup: booleanValue(raw.mentionInGroup, true, 'mentionInGroup'),
    maxMessageChars,
    historyLimit,
    timeZone,
    scaffold: booleanValue(raw.scaffold, true, 'scaffold'),
    onebot: {
      mode: onebotMode,
      host: reverseHost,
      port: reversePort,
      path: reversePath,
      allowedOrigins,
      url: forwardUrl,
      accessToken: accessToken === '' ? undefined : accessToken,
      actionTimeoutMs,
      heartbeatMs,
    },
    llm: {
      enabled: booleanValue(llmRaw.enabled, true, 'llm.enabled'),
      allowedChats: chatList(llmRaw.allowedChats, 'llm.allowedChats'),
      allowedUsers: idList(llmRaw.allowedUsers, 'llm.allowedUsers', { allowWildcard: true }),
      provider,
      model,
      reasoningEffort: trimmed(llmRaw.reasoningEffort),
      agentPreset: trimmed(llmRaw.agentPreset),
      timeoutMs: optionalInteger(llmRaw.timeoutMs, 300000, 'llm.timeoutMs', { min: 1000, max: 3600000 }),
      maxConcurrency: optionalInteger(llmRaw.maxConcurrency, 1, 'llm.maxConcurrency', { min: 1, max: 16 }),
      cancelOnTimeout: booleanValue(llmRaw.cancelOnTimeout, true, 'llm.cancelOnTimeout'),
      permissionPreset,
      approvalPolicy,
      fallbackErrorMessage: trimmed(llmRaw.fallbackErrorMessage) ?? '抱歉，处理这条消息时出错了，请稍后再试。',
      emptyReplyMessage: trimmed(llmRaw.emptyReplyMessage) ?? '我暂时没有可回复的内容。',
    },
  }
}

/**
 * Whether a chat key passes an allowlist. An empty list or "*" allows every chat.
 * @param {readonly string[]} list configured chat keys.
 * @param {string} chatKey canonical chat key.
 */
export function chatAllowed(list, chatKey) {
  return list.length === 0 || list.includes('*') || list.includes(chatKey)
}

/**
 * Whether a sender passes a user allowlist. An empty list or "*" allows every sender.
 * @param {readonly string[]} list configured QQ ids.
 * @param {string} userId sender QQ id.
 */
export function userAllowed(list, userId) {
  return list.length === 0 || list.includes('*') || list.includes(userId)
}

/**
 * Canonical allowlist form accepted by humans: private:123, group:456, *.
 * @param {string} chatKey canonical chat key.
 */
export function isValidChatKey(chatKey) {
  return chatKey === '*' || CHAT_KEY.test(chatKey)
}
