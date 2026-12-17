/**
 * Admin approval flow for non-admin OneBot fallback requests.
 *
 * The LLM bridge asks for approval through a QQ message delivered to each
 * configured admin. The first admin to reply with `/approve <code>` (or a
 * single-pending bare 同意/拒绝) settles the request. No approval state is
 * persisted: approvals only cover the in-flight tool call.
 */

import { randomBytes } from 'node:crypto'

export const APPROVAL_TIMEOUT_MS = 120_000

const APPROVE_WORDS = new Set(['approve', '同意', '批准'])
const DENY_WORDS = new Set(['deny', '拒绝'])
const COMMAND_PATTERN = /^\/?([^\s]+)(?:\s+([0-9a-f]{6,16}))?$/i

function cleanText(value, max) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return ''
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/**
 * Parse one admin approval command. A code is optional so a single pending
 * request can be approved by simply replying "同意" or "拒绝".
 * @param {unknown} text incoming message text.
 * @returns {{ approved: boolean, code?: string } | undefined}
 */
export function parseApprovalCommand(text) {
  if (typeof text !== 'string') return undefined
  const match = COMMAND_PATTERN.exec(text.trim())
  if (match === null) return undefined
  const verb = match[1].toLowerCase()
  let approved
  if (APPROVE_WORDS.has(verb)) approved = true
  else if (DENY_WORDS.has(verb)) approved = false
  else return undefined
  const code = match[2]?.toLowerCase()
  return code === undefined ? { approved } : { approved, code }
}

/**
 * Queue of in-flight approval requests with injected OneBot send functions.
 */
export class ApprovalQueue {
  /**
   * @param {object} options queue options.
   * @param {(adminId: string, text: string, connection: any) => Promise<any>} options.sendPrivate
   * @param {(chat: any, text: string, connection: any) => Promise<any>} options.sendChat
   * @param {number} [options.timeoutMs] approval lifetime.
   * @param {any} [options.logger] plugin logger.
   */
  constructor({ sendPrivate, sendChat, timeoutMs = APPROVAL_TIMEOUT_MS, logger }) {
    this.sendPrivate = sendPrivate
    this.sendChat = sendChat
    this.timeoutMs = timeoutMs
    this.logger = logger
    this.pending = new Map()
  }

  #newCode() {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const code = randomBytes(4).toString('hex')
      if (!this.pending.has(code)) return code
    }
    throw new Error('could not allocate an approval code')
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

  /**
   * Ask the configured admins to approve one operation.
   * @param {{ adminIds: readonly string[], summary: string, requester: string, chat: any, connection: any, signal?: AbortSignal }} request request details.
   * @returns {Promise<{ approved: boolean, status: 'approved'|'denied'|'timeout'|'unavailable', detail: string }>}
   */
  request({ adminIds, summary, requester, chat, connection, signal }) {
    const admins = [...new Set((adminIds ?? []).map(String).filter((id) => id !== ''))]
    if (admins.length === 0) {
      return Promise.resolve({ approved: false, status: 'unavailable', detail: '没有配置管理员 QQ，无法请求确认。' })
    }
    if (signal?.aborted === true) {
      return Promise.resolve({ approved: false, status: 'unavailable', detail: '请求已取消。' })
    }

    const code = this.#newCode()
    const cleanSummary = cleanText(summary, 900) || '（未提供操作说明）'
    const chatKind = chat?.type === 'group' ? `QQ 群 ${chat.id}` : `QQ 私聊 ${chat?.id ?? '未知'}`
    const timeoutSeconds = Math.max(1, Math.round(this.timeoutMs / 1000))
    const message = `[管理员确认 #${code}]
${requester}（${chatKind}）请求执行：
${cleanSummary}

同意：/approve ${code}
拒绝：/deny ${code}
（${timeoutSeconds} 秒内有效；只有一个待确认请求时也可直接回复“同意”或“拒绝”。）`

    return new Promise((resolve) => {
      let settled = false
      let abortHandler
      const finish = (result) => {
        if (settled) return
        settled = true
        if (entry.timer !== undefined) clearTimeout(entry.timer)
        if (abortHandler !== undefined && signal !== undefined) signal.removeEventListener('abort', abortHandler)
        this.pending.delete(code)
        resolve(result)
      }
      const entry = {
        code,
        finish,
        timer: undefined,
        chat,
        connection,
      }
      this.pending.set(code, entry)
      entry.timer = setTimeout(() => {
        finish({ approved: false, status: 'timeout', detail: '管理员未在限定时间内确认。' })
      }, this.timeoutMs)
      entry.timer.unref?.()

      if (signal !== undefined) {
        abortHandler = () => finish({ approved: false, status: 'unavailable', detail: '请求已取消。' })
        signal.addEventListener('abort', abortHandler, { once: true })
      }

      const deliveries = admins.map((adminId) => this.#call(this.sendPrivate, [adminId, message, connection]))
      Promise.allSettled(deliveries).then((results) => {
        if (settled) return
        if (!results.some((result) => result.status === 'fulfilled')) {
          finish({ approved: false, status: 'unavailable', detail: '无法向管理员发送确认请求。' })
          return
        }
        void this.#call(this.sendChat, [
          chat,
          '这件事需要管理员确认，已向管理员发送请求，请稍候。',
          connection,
        ]).catch((error) => {
          this.logger?.warn?.(`[onebot] could not send the approval waiting notice: ${error?.message ?? error}`)
        })
      })
    })
  }

  /**
   * Handle an incoming admin chat command. Non-admin messages and normal chat
   * text are never consumed.
   * @param {{ text: string, isAdmin: boolean, chat: any, connection: any }} input command input.
   * @returns {Promise<boolean>} whether the message was consumed.
   */
  async handleCommand({ text, isAdmin, chat, connection }) {
    if (isAdmin !== true) return false
    const command = parseApprovalCommand(text)
    if (command === undefined) return false

    let entry
    if (command.code !== undefined) {
      entry = this.pending.get(command.code)
      if (entry === undefined) {
        await this.#notify(chat, `没有找到待确认请求 #${command.code}（可能已过期或已处理）。`, connection)
        return true
      }
    } else {
      if (this.pending.size === 0) return false
      if (this.pending.size > 1) {
        await this.#notify(chat, '当前有多个待确认请求，请使用 /approve <编号> 或 /deny <编号>。', connection)
        return true
      }
      entry = this.pending.values().next().value
    }

    const approved = command.approved
    entry.finish({
      approved,
      status: approved ? 'approved' : 'denied',
      detail: approved ? '管理员已同意这次操作。' : '管理员拒绝了这次操作。',
    })
    await this.#notify(chat, approved ? `已同意 #${entry.code}。` : `已拒绝 #${entry.code}。`, connection)
    return true
  }

  /**
   * Settle every pending approval (plugin teardown or runtime replacement).
   * @param {string} [detail] resolution detail.
   */
  dispose(detail = '机器人运行时已停止，管理员确认已取消。') {
    for (const entry of [...this.pending.values()]) {
      entry.finish({ approved: false, status: 'unavailable', detail })
    }
    this.pending.clear()
  }
}
