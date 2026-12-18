/**
 * Async admin approval queue and temporary trust grants for non-admin OneBot
 * fallback requests.
 *
 * Key design points:
 * - Non-blocking: submitting a request notifies admins and returns `pending`
 *   immediately, freeing the chat queue and avoiding LLM turn timeouts.
 * - Long-lived: pending requests stay valid for a configurable TTL (default
 *   30 minutes) instead of a fixed 120s wait.
 * - Low friction: short sequential numeric IDs (#1, #2, ...), quote-replying
 *   any approval message, and automatic temporary trust grants after approval
 *   (plus explicit /trust and /untrust commands) to prevent repetitive prompts.
 */

export const DEFAULT_APPROVAL_TTL_MS = 30 * 60 * 1000
export const DEFAULT_GRANT_DURATION_MS = 15 * 60 * 1000
export const DEFAULT_TRUST_COMMAND_MS = 30 * 60 * 1000
const MAX_DURATION_MS = 7 * 24 * 60 * 60 * 1000
const MAX_PENDING_REQUESTS = 50

const APPROVE_FULL = new Set(['approve', '同意', '批准', '通过'])
const APPROVE_SHORT = new Set(['y', 'yes', 'ok', '好', '行', '可以'])
const DENY_FULL = new Set(['deny', '拒绝', '不同意', '驳回'])
const DENY_SHORT = new Set(['n', 'no', '不', '算了'])
const PENDING_WORDS = new Set(['pending', '待审批', '审批列表'])
const TRUST_WORDS = new Set(['trust', '信任', '放行', '授权'])
const UNTRUST_WORDS = new Set(['untrust', '取消信任', '取消授权', '撤销授权'])
const TRUSTS_WORDS = new Set(['trusts', '已授权', '信任列表'])

const CODE_PATTERN = /^#?([0-9]{1,8}|[0-9a-f]{6,16})$/i

function cleanText(value, max) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return ''
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/**
 * Parse a human-friendly duration token (e.g. "once", "30m", "2h", "1d", "永久").
 * @param {unknown} raw token text.
 * @returns {{ ms: number | null } | undefined} `ms === 0` for one-shot, `ms === null` for permanent.
 */
export function parseDuration(raw) {
  if (typeof raw !== 'string') return undefined
  const token = raw.trim().toLowerCase()
  if (token === '') return undefined
  if (token === 'once' || token === '0' || token === '1次' || token === '一次' || token === '单次') {
    return { ms: 0 }
  }
  if (token === 'forever' || token === 'permanent' || token === '永久' || token === '一直') {
    return { ms: null }
  }
  const match = /^(\d+)(m|min|mins|分|分钟|h|hr|hrs|hour|hours|时|小时|d|day|days|天)$/i.exec(token)
  if (!match) return undefined
  const amount = Number(match[1])
  if (!Number.isSafeInteger(amount) || amount <= 0) return undefined
  const unit = match[2].toLowerCase()
  let ms
  if (unit === 'm' || unit === 'min' || unit === 'mins' || unit === '分' || unit === '分钟') {
    ms = amount * 60_000
  } else if (unit === 'h' || unit === 'hr' || unit === 'hrs' || unit === 'hour' || unit === 'hours' || unit === '时' || unit === '小时') {
    ms = amount * 3_600_000
  } else {
    ms = amount * 86_400_000
  }
  return { ms: Math.min(ms, MAX_DURATION_MS) }
}

/**
 * Format a duration in milliseconds for Chinese QQ notifications.
 * @param {number | null} ms duration in ms (`0` = one-shot, `null` = permanent).
 * @returns {string}
 */
export function formatDuration(ms) {
  if (ms === 0) return '仅本次'
  if (ms === null) return '永久（本次运行有效）'
  if (ms >= 86_400_000 && ms % 86_400_000 === 0) return `${ms / 86_400_000} 天`
  if (ms >= 3_600_000 && ms % 3_600_000 === 0) return `${ms / 3_600_000} 小时`
  return `${Math.max(1, Math.round(ms / 60_000))} 分钟`
}

function extractMessageIds(response) {
  const list = Array.isArray(response) ? response : [response]
  const ids = []
  for (const item of list) {
    const id = item?.message_id ?? item?.data?.message_id
    if (id !== undefined && id !== null && String(id) !== '') {
      ids.push(String(id))
    }
  }
  return ids
}

/**
 * Parse an incoming admin command related to approvals or trust grants.
 * @param {unknown} text incoming message text.
 * @returns {object | undefined}
 */
export function parseApprovalCommand(text) {
  if (typeof text !== 'string') return undefined
  const trimmed = text.trim()
  if (trimmed === '') return undefined

  const explicitSlash = trimmed.startsWith('/')
  const body = explicitSlash ? trimmed.slice(1).trim() : trimmed
  if (body === '') return undefined
  const parts = body.split(/\s+/)
  const verb = parts[0].toLowerCase()

  if (PENDING_WORDS.has(verb)) {
    if (parts.length !== 1) return undefined
    if (verb === 'pending' && !explicitSlash) return undefined
    return { type: 'pending', explicitSlash }
  }

  if (TRUSTS_WORDS.has(verb)) {
    if (parts.length !== 1) return undefined
    if (verb === 'trusts' && !explicitSlash) return undefined
    return { type: 'trusts', explicitSlash }
  }

  if (TRUST_WORDS.has(verb)) {
    if (verb === 'trust' && !explicitSlash) return undefined
    if (parts.length < 2 || parts.length > 3) return undefined
    const target = parts[1].trim()
    if (target === '') return undefined
    let duration
    if (parts.length === 3) {
      duration = parseDuration(parts[2])
      if (duration === undefined || duration.ms === 0) return undefined
    }
    return { type: 'trust', target, duration, explicitSlash }
  }

  if (UNTRUST_WORDS.has(verb)) {
    if (verb === 'untrust' && !explicitSlash) return undefined
    if (parts.length !== 2) return undefined
    const target = parts[1].trim()
    if (target === '') return undefined
    return { type: 'untrust', target, explicitSlash }
  }

  let approved
  let short = false
  if (APPROVE_FULL.has(verb)) {
    approved = true
  } else if (APPROVE_SHORT.has(verb)) {
    approved = true
    short = true
  } else if (DENY_FULL.has(verb)) {
    approved = false
  } else if (DENY_SHORT.has(verb)) {
    approved = false
    short = true
  } else {
    return undefined
  }

  if (parts.length > 3) return undefined
  if (parts.length === 1) {
    return { type: 'decision', approved, short, explicitSlash }
  }

  // Two or three tokens: e.g. "同意 1", "同意 30m", "同意 1 30m", "拒绝 1"
  const second = parts[1]
  const third = parts[2]

  if (parts.length === 2) {
    if (approved) {
      const asDuration = parseDuration(second)
      if (asDuration !== undefined) {
        return { type: 'decision', approved: true, duration: asDuration, short, explicitSlash }
      }
    }
    const codeMatch = CODE_PATTERN.exec(second)
    if (!codeMatch) return undefined
    return { type: 'decision', approved, code: codeMatch[1].toLowerCase(), short, explicitSlash }
  }

  // parts.length === 3: must be "<verb> <code> <duration>" for approve only
  if (!approved) return undefined
  const codeMatch = CODE_PATTERN.exec(second)
  if (!codeMatch) return undefined
  const duration = parseDuration(third)
  if (duration === undefined) return undefined
  return {
    type: 'decision',
    approved: true,
    code: codeMatch[1].toLowerCase(),
    duration,
    short,
    explicitSlash,
  }
}

/**
 * Async approval queue and temporary trust store with injected OneBot senders.
 */
export class ApprovalQueue {
  /**
   * @param {object} options queue options.
   * @param {(adminId: string, text: string, connection: any) => Promise<any>} options.sendPrivate
   * @param {(chat: any, text: string, connection: any) => Promise<any>} options.sendChat
   * @param {number} [options.ttlMs] pending request lifetime in ms.
   * @param {number} [options.grantMs] default temporary trust window granted on approval (0 = one-shot).
   * @param {(entry: any, meta: { adminId?: string, grantMs: number | null }) => any} [options.onApproved]
   * @param {(entry: any, meta: { adminId?: string }) => any} [options.onDenied]
   * @param {any} [options.logger] plugin logger.
   */
  constructor({
    sendPrivate,
    sendChat,
    ttlMs = DEFAULT_APPROVAL_TTL_MS,
    grantMs = DEFAULT_GRANT_DURATION_MS,
    onApproved,
    onDenied,
    logger,
  }) {
    this.sendPrivate = sendPrivate
    this.sendChat = sendChat
    this.ttlMs = ttlMs
    this.grantMs = grantMs
    this.onApproved = onApproved
    this.onDenied = onDenied
    this.logger = logger
    this.seq = 0
    this.pending = new Map()
    this.messageIndex = new Map()
    this.grants = new Map()
  }

  /**
   * Update TTL and default grant window in place (e.g. on live config reload).
   * @param {{ ttlMs?: number, grantMs?: number }} options
   */
  updateOptions({ ttlMs, grantMs } = {}) {
    if (typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0) {
      this.ttlMs = ttlMs
    }
    if (typeof grantMs === 'number' && Number.isFinite(grantMs) && grantMs >= 0) {
      this.grantMs = grantMs
    }
  }

  #call(sender, args) {
    try {
      return Promise.resolve(sender(...args))
    } catch (error) {
      return Promise.reject(error)
    }
  }

  async #notify(chat, text, connection) {
    try {
      await this.#call(this.sendChat, [chat, text, connection])
    } catch (error) {
      this.logger?.warn?.(`[onebot] could not send the approval response: ${error?.message ?? error}`)
    }
  }

  #purgeExpiredGrants(now = Date.now()) {
    for (const [key, grant] of this.grants) {
      if (grant.expiresAt !== null && grant.expiresAt <= now) {
        this.grants.delete(key)
      }
    }
  }

  #removeEntry(code) {
    const entry = this.pending.get(code)
    if (entry === undefined) return undefined
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    this.pending.delete(code)
    for (const msgId of entry.messageIds) {
      if (this.messageIndex.get(msgId) === code) {
        this.messageIndex.delete(msgId)
      }
    }
    return entry
  }

  #indexMessages(code, entry, response) {
    for (const msgId of extractMessageIds(response)) {
      entry.messageIds.add(msgId)
      this.messageIndex.set(msgId, code)
    }
  }

  /**
   * Check whether a user/chat currently has an active temporary trust grant.
   * @param {{ userId?: string, chatKey?: string }} target
   * @returns {{ trusted: boolean, expiresAt?: number | null, scope?: string }}
   */
  isTrusted({ userId, chatKey } = {}) {
    const now = Date.now()
    this.#purgeExpiredGrants(now)
    const keys = []
    if (userId) keys.push(`user:${userId}`)
    if (chatKey) keys.push(`chat:${chatKey}`)
    if (userId && chatKey) keys.push(`userChat:${chatKey}:${userId}`)

    let best
    for (const key of keys) {
      const grant = this.grants.get(key)
      if (!grant) continue
      if (grant.expiresAt === null) {
        return { trusted: true, expiresAt: null, scope: grant.scope }
      }
      if (best === undefined || grant.expiresAt > best.expiresAt) {
        best = grant
      }
    }
    if (best !== undefined) {
      return { trusted: true, expiresAt: best.expiresAt, scope: best.scope }
    }
    return { trusted: false }
  }

  /**
   * Add or extend a temporary trust grant.
   * @param {{ scope: string, durationMs: number | null, label?: string, grantedBy?: string }} input
   */
  grant({ scope, durationMs, label, grantedBy }) {
    const now = Date.now()
    const expiresAt = durationMs === null ? null : now + durationMs
    const existing = this.grants.get(scope)
    if (existing !== undefined) {
      if (existing.expiresAt === null) return existing
      if (expiresAt !== null && existing.expiresAt >= expiresAt) return existing
    }
    const record = {
      scope,
      expiresAt,
      label: label ?? scope,
      grantedBy: grantedBy ?? '',
      createdAt: now,
    }
    this.grants.set(scope, record)
    return record
  }

  /**
   * List all currently active trust grants.
   */
  listGrants() {
    this.#purgeExpiredGrants()
    return [...this.grants.values()].map((item) => ({ ...item }))
  }

  /**
   * Summary metrics for status reporting.
   */
  summary() {
    this.#purgeExpiredGrants()
    return {
      pendingCount: this.pending.size,
      activeGrants: this.grants.size,
      ttlMinutes: Math.max(1, Math.round(this.ttlMs / 60_000)),
      grantMinutes: Math.max(0, Math.round(this.grantMs / 60_000)),
    }
  }

  /**
   * Submit an async approval request. Returns immediately with `pending` once
   * delivered to at least one admin (or `approved` if already trusted).
   * @param {object} request
   * @param {readonly string[]} request.adminIds
   * @param {string} request.summary
   * @param {string} request.requester
   * @param {string} [request.requesterId]
   * @param {any} request.chat
   * @param {any} request.connection
   * @param {any} [request.payload]
   * @returns {Promise<{ approved: boolean, status: 'approved'|'pending'|'unavailable', code?: string, detail: string }>}
   */
  async submit({ adminIds, summary, requester, requesterId, chat, connection, payload }) {
    const trust = this.isTrusted({ userId: requesterId, chatKey: chat?.key })
    if (trust.trusted) {
      return {
        approved: true,
        status: 'approved',
        detail: '该用户当前处于管理员临时授权有效期内，无需重复审批。',
      }
    }

    const admins = [...new Set((adminIds ?? []).map(String).filter((id) => id !== ''))]
    if (admins.length === 0) {
      return { approved: false, status: 'unavailable', detail: '没有配置管理员 QQ，无法请求确认。' }
    }

    if (this.pending.size >= MAX_PENDING_REQUESTS) {
      const oldestCode = this.pending.keys().next().value
      if (oldestCode !== undefined) this.#removeEntry(oldestCode)
    }

    const code = String(++this.seq)
    const cleanSummary = cleanText(summary, 900) || '（未提供操作说明）'
    const chatKind = chat?.type === 'group' ? `QQ 群 ${chat.id}` : `QQ 私聊 ${chat?.id ?? '未知'}`
    const ttlText = formatDuration(this.ttlMs)
    const grantHint = this.grantMs > 0
      ? `（默认附带 ${formatDuration(this.grantMs)} 临时授权；仅本次可回复「同意 ${code} once」）`
      : '（仅放行本次；如需临时授权可回复「同意 ' + code + ' 30m」）'

    const adminMessage = `[管理员审批 #${code}]
${requester}（${chatKind}）请求执行：
${cleanSummary}

回复「同意 ${code}」或引用本消息回复「同意」通过${grantHint}
拒绝：回复「拒绝 ${code}」或引用本消息回复「拒绝」
（${ttlText}内有效；发送 /pending 查看全部待审批）`

    const deliveries = admins.map((adminId) => this.#call(this.sendPrivate, [adminId, adminMessage, connection]))
    const results = await Promise.allSettled(deliveries)
    const succeeded = results.filter((result) => result.status === 'fulfilled')
    if (succeeded.length === 0) {
      return { approved: false, status: 'unavailable', detail: '无法向管理员发送确认请求。' }
    }

    const now = Date.now()
    const entry = {
      code,
      summary: cleanSummary,
      requester,
      requesterId: requesterId ? String(requesterId) : undefined,
      chat,
      connection,
      payload,
      createdAt: now,
      expiresAt: now + this.ttlMs,
      messageIds: new Set(),
      timer: undefined,
    }
    for (const item of succeeded) {
      this.#indexMessages(code, entry, item.value)
    }

    entry.timer = setTimeout(() => {
      this.#removeEntry(code)
    }, this.ttlMs)
    entry.timer.unref?.()
    this.pending.set(code, entry)

    const chatNotice = `这件事需要管理员确认（编号 #${code}，${ttlText}内有效），已通知管理员，通过后会自动继续处理。`
    try {
      const sent = await this.#call(this.sendChat, [chat, chatNotice, connection])
      this.#indexMessages(code, entry, sent)
    } catch (error) {
      this.logger?.warn?.(`[onebot] could not send the approval waiting notice: ${error?.message ?? error}`)
    }

    return {
      approved: false,
      status: 'pending',
      code,
      detail: `已提交管理员异步审批（编号 #${code}，${ttlText}内有效）。本回合先结束，管理员同意后会自动继续执行。`,
    }
  }

  /**
   * Handle an incoming admin chat command (approval decisions, /pending, /trust, /untrust, /trusts).
   * Non-admin messages and normal chat text are never consumed.
   * @param {{ text: string, isAdmin: boolean, userId?: string, replyTo?: string, chat: any, connection: any }} input
   * @returns {Promise<boolean>} whether the message was consumed.
   */
  async handleCommand({ text, isAdmin, userId, replyTo, chat, connection }) {
    if (isAdmin !== true) return false
    const command = parseApprovalCommand(text)
    if (command === undefined) return false

    const replyCode = replyTo !== undefined && replyTo !== null && String(replyTo) !== ''
      ? this.messageIndex.get(String(replyTo))
      : undefined
    const hasReplyMatch = replyCode !== undefined
    const isGroup = chat?.type === 'group'

    if (command.type === 'pending') {
      if (this.pending.size === 0) {
        await this.#notify(chat, '当前没有待审批的请求。', connection)
        return true
      }
      const now = Date.now()
      const lines = ['当前待审批请求：']
      for (const entry of this.pending.values()) {
        const remainMin = Math.max(1, Math.ceil((entry.expiresAt - now) / 60_000))
        const brief = cleanText(entry.summary.replace(/\s+/g, ' '), 80)
        lines.push(`#${entry.code} | ${entry.requester} | ${brief}（剩余约 ${remainMin} 分钟）`)
      }
      lines.push('回复「同意 <编号>」或「拒绝 <编号>」即可处理。')
      await this.#notify(chat, lines.join('\n'), connection)
      return true
    }

    if (command.type === 'trusts') {
      const active = this.listGrants()
      if (active.length === 0) {
        await this.#notify(chat, '当前没有生效中的临时授权。', connection)
        return true
      }
      const now = Date.now()
      const lines = ['当前生效中的临时授权：']
      for (const item of active) {
        const remain = item.expiresAt === null
          ? '永久（本次运行有效）'
          : `剩余约 ${Math.max(1, Math.ceil((item.expiresAt - now) / 60_000))} 分钟`
        lines.push(`- ${item.label}（${remain}）`)
      }
      lines.push('使用 /untrust <QQ|group|all> 可随时撤销。')
      await this.#notify(chat, lines.join('\n'), connection)
      return true
    }

    if (command.type === 'trust') {
      const durationMs = command.duration !== undefined ? command.duration.ms : DEFAULT_TRUST_COMMAND_MS
      const rawTarget = command.target
      let scope
      let label
      if (rawTarget === 'group' || rawTarget === '本群') {
        if (!isGroup || !chat?.key) {
          await this.#notify(chat, '请在群聊中使用 /trust group，或指定具体 QQ 号（如 /trust 123456 30m）。', connection)
          return true
        }
        scope = `chat:${chat.key}`
        label = `群 ${chat.id}`
      } else if (/^(group|private):[A-Za-z0-9_-]+$/.test(rawTarget)) {
        scope = `chat:${rawTarget}`
        label = `聊天 ${rawTarget}`
      } else if (/^\d+$/.test(rawTarget)) {
        scope = `user:${rawTarget}`
        label = `QQ ${rawTarget}`
      } else {
        await this.#notify(chat, `无效的授权目标 "${rawTarget}"，请使用 QQ 号或 group。`, connection)
        return true
      }
      this.grant({ scope, durationMs, label, grantedBy: userId })
      await this.#notify(chat, `已授予 ${label} 临时免审批权限（${formatDuration(durationMs)}）。`, connection)
      return true
    }

    if (command.type === 'untrust') {
      const rawTarget = command.target
      if (rawTarget === 'all' || rawTarget === '全部') {
        const count = this.grants.size
        this.grants.clear()
        await this.#notify(chat, count > 0 ? `已撤销全部 ${count} 条临时授权。` : '当前没有生效中的临时授权。', connection)
        return true
      }
      let removed = 0
      if (rawTarget === 'group' || rawTarget === '本群') {
        if (isGroup && chat?.key) {
          if (this.grants.delete(`chat:${chat.key}`)) removed += 1
        }
      } else if (/^(group|private):[A-Za-z0-9_-]+$/.test(rawTarget)) {
        if (this.grants.delete(`chat:${rawTarget}`)) removed += 1
      } else if (/^\d+$/.test(rawTarget)) {
        if (this.grants.delete(`user:${rawTarget}`)) removed += 1
        for (const key of [...this.grants.keys()]) {
          if (key.endsWith(`:${rawTarget}`) && key.startsWith('userChat:')) {
            this.grants.delete(key)
            removed += 1
          }
        }
      }
      await this.#notify(
        chat,
        removed > 0 ? `已撤销 ${rawTarget} 的临时授权。` : `没有找到 ${rawTarget} 的生效中授权。`,
        connection,
      )
      return true
    }

    // Decision command (approve / deny)
    const explicitCode = command.code
    if (explicitCode === undefined && !hasReplyMatch) {
      // Prevent hijacking normal group chat messages like "同意" or "好"
      if (isGroup && !command.explicitSlash) return false
      if (this.pending.size === 0) return false
    }

    let entry
    if (explicitCode !== undefined) {
      entry = this.pending.get(explicitCode)
      if (entry === undefined) {
        await this.#notify(chat, `没有找到待审批请求 #${explicitCode}（可能已过期或已处理）。`, connection)
        return true
      }
    } else if (hasReplyMatch) {
      entry = this.pending.get(replyCode)
      if (entry === undefined) {
        await this.#notify(chat, `该审批请求 #${replyCode} 已过期或已处理。`, connection)
        return true
      }
    } else {
      if (this.pending.size === 0) {
        if (command.explicitSlash) {
          await this.#notify(chat, '当前没有待审批的请求。', connection)
          return true
        }
        return false
      }
      if (this.pending.size > 1) {
        const codes = [...this.pending.keys()].map((c) => `#${c}`).join('、')
        await this.#notify(chat, `当前有多个待审批请求（${codes}），请回复「同意 <编号>」或引用对应的审批消息。`, connection)
        return true
      }
      entry = this.pending.values().next().value
    }

    this.#removeEntry(entry.code)

    if (command.approved) {
      const effectiveGrantMs = command.duration !== undefined ? command.duration.ms : this.grantMs
      let grantNote = ''
      if (effectiveGrantMs !== 0 && entry.requesterId && entry.chat?.key) {
        this.grant({
          scope: `userChat:${entry.chat.key}:${entry.requesterId}`,
          durationMs: effectiveGrantMs,
          label: `${entry.requester} @ ${entry.chat.key}`,
          grantedBy: userId,
        })
        grantNote = `（已授予该用户 ${formatDuration(effectiveGrantMs)} 临时授权）`
      }
      await this.#notify(chat, `已同意 #${entry.code}，正在自动继续执行${grantNote}。`, connection)
      if (typeof this.onApproved === 'function') {
        void Promise.resolve(this.onApproved(entry, { adminId: userId, grantMs: effectiveGrantMs })).catch((error) => {
          this.logger?.error?.(`[onebot] approved continuation failed for #${entry.code}: ${error?.stack ?? error}`)
        })
      }
      return true
    }

    await this.#notify(chat, `已拒绝 #${entry.code}。`, connection)
    if (typeof this.onDenied === 'function') {
      void Promise.resolve(this.onDenied(entry, { adminId: userId })).catch((error) => {
        this.logger?.warn?.(`[onebot] denied notification failed for #${entry.code}: ${error?.message ?? error}`)
      })
    }
    return true
  }

  /**
   * Clear every pending approval and grant on plugin teardown or runtime replacement.
   */
  dispose() {
    for (const code of [...this.pending.keys()]) {
      this.#removeEntry(code)
    }
    this.pending.clear()
    this.messageIndex.clear()
    this.grants.clear()
  }
}
