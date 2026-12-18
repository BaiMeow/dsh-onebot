/**
 * Recent-chat ring buffer and the model-facing fallback prompt builder.
 * Prompt inputs are bounded so a large forwarded message cannot balloon every
 * fallback request.
 */

function clip(text, max) {
  const source = typeof text === 'string' ? text : String(text ?? '')
  return source.length <= max ? source : `${source.slice(0, max - 1)}…`
}

function oneLine(text, max) {
  return clip(String(text ?? '').replace(/\s+/g, ' ').trim(), max)
}

function fence(text) {
  const source = String(text ?? '')
  const runs = source.match(/`+/g) ?? []
  const longest = runs.reduce((length, run) => Math.max(length, run.length), 0)
  const marker = '`'.repeat(Math.max(3, longest + 1))
  return `${marker}\n${source}\n${marker}`
}

function timestamp(ms, timeZone) {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).format(new Date(ms))
  } catch {
    return new Date(ms).toISOString()
  }
}

/** In-memory recent-message context, kept per chat. */
export class RecentHistory {
  /**
   * @param {number} limit maximum retained entries per chat.
   */
  constructor(limit) {
    this.limit = limit
    this.byChat = new Map()
    this.counter = 0
  }

  /**
   * Apply a changed message-context cap to existing chat buffers.
   * @param {number} limit new positive-or-zero entry limit.
   */
  setLimit(limit) {
    this.limit = limit
    for (const [chatKey, list] of this.byChat) {
      if (list.length > limit) list.splice(0, list.length - limit)
      if (list.length === 0) this.byChat.delete(chatKey)
    }
  }

  /**
   * One detached copy of a chat's entries, oldest first.
   * @param {string} chatKey canonical chat key.
   */
  snapshot(chatKey) {
    return (this.byChat.get(chatKey) ?? []).map((entry) => ({ ...entry }))
  }

  /**
   * Summary of all chats currently present in the recent-history cache.
   */
  listChats() {
    return [...this.byChat.entries()].map(([chatKey, list]) => ({
      chatKey,
      messageCount: list.length,
      lastTime: list.length > 0 ? list[list.length - 1].time : undefined,
    }))
  }

  addUser(parsed) {
    if (this.limit <= 0) return undefined
    return this.add(parsed.chatKey, {
      role: 'user',
      time: parsed.time,
      name: parsed.sender.displayName,
      userId: parsed.userId,
      text: this.#userText(parsed),
    })
  }

  addBot(chatKey, text, time = Date.now()) {
    if (this.limit <= 0) return undefined
    return this.add(chatKey, {
      role: 'assistant',
      time,
      name: '机器人',
      text: oneLine(text, 500),
    })
  }

  #userText(parsed) {
    const text = parsed.text !== '' ? parsed.text : parsed.fullText
    return oneLine(text, 500)
  }

  add(chatKey, entry) {
    const list = this.byChat.get(chatKey) ?? []
    const seq = ++this.counter
    list.push({ ...entry, seq })
    while (list.length > this.limit) list.shift()
    this.byChat.set(chatKey, list)
    if (this.byChat.size > 500) {
      const oldest = this.byChat.keys().next().value
      if (oldest !== undefined && oldest !== chatKey) this.byChat.delete(oldest)
    }
    return seq
  }
}

function formatHistory(entries, timeZone) {
  if (entries.length === 0) return '（还没有最近消息记录）'
  return entries
    .map((entry) => {
      const who = entry.role === 'user'
        ? `${entry.name}${entry.userId ? `(${entry.userId})` : ''}`
        : '机器人'
      return `- ${timestamp(entry.time, timeZone)} ${who}: ${oneLine(entry.text, 240)}`
    })
    .join('\n')
}

function reasonText(reason) {
  if (reason.kind === 'no_match') return '没有代码处理器匹配这条消息'
  if (reason.kind === 'handler_error') return `代码处理器 "${reason.handlerName ?? 'unknown'}" 执行时抛出错误`
  if (reason.kind === 'match_error') return `代码处理器 "${reason.handlerName ?? 'unknown'}" 的 match() 抛出错误`
  return `代码处理器没有完成处理（${reason.kind}）`
}

/**
 * Build the per-message user turn delivered to the persistent DSH bot session.
 * Only message-specific data lives here. The static role, behavior constraints,
 * and handler-authoring rules are workspace instructions (AGENTS.md / BOT.md),
 * which DSH loads into the session's system prompt once and updates
 * incrementally rather than resending with every QQ message.
 * @param {object} input prompt inputs.
 * @returns {string}
 */
export function buildFallbackPrompt(input) {
  const {
    parsed,
    history,
    reason,
    loadErrors,
    timeZone,
    senderIsAdmin = false,
    approvalMode = 'standard',
    senderTrustedUntil,
  } = input
  const chatKind = parsed.chat.type === 'group' ? `QQ 群 ${parsed.chat.id}` : `QQ 私聊 ${parsed.chat.id}`
  const content = clip(parsed.fullText, 4000)
  const errors = []
  if (reason.error !== undefined) {
    const stack = reason.error.stack ? `\n${fence(clip(reason.error.stack, 2400))}` : ''
    errors.push(`${reason.error.name}: ${oneLine(reason.error.message, 800)}${stack}`)
  }
  const loadErrorList = loadErrors ?? []
  for (const error of loadErrorList.slice(0, 8)) {
    errors.push(`加载失败：${error.file}: ${oneLine(error.message, 500)}`)
  }
  if (loadErrorList.length > 8) errors.push(`…另有 ${loadErrorList.length - 8} 个加载错误`)
  const errorBlock = errors.length > 0 ? `\n\n[错误]\n${errors.join('\n')}` : ''

  const groupAtLine = parsed.chat.type === 'group'
    ? `\n是否 @ 机器人：${parsed.atMe ? '是' : '否'}`
    : ''

  let permissionLabel = '普通用户'
  if (senderIsAdmin) {
    permissionLabel = '管理员'
  } else if (approvalMode === 'off') {
    permissionLabel = '普通用户（当前已关闭审批限制）'
  } else if (senderTrustedUntil === null) {
    permissionLabel = '普通用户（已获管理员临时授权，本次运行有效）'
  } else if (typeof senderTrustedUntil === 'number') {
    permissionLabel = `普通用户（已获管理员临时授权至 ${timestamp(senderTrustedUntil, timeZone)}）`
  }

  return `[OneBot 消息]
时间：${timestamp(Date.now(), timeZone)}（${timeZone}）
聊天：${chatKind}
聊天键：${parsed.chatKey}${groupAtLine}
发送者：${parsed.sender.displayName} (QQ ${parsed.userId})
发送者权限：${permissionLabel}
触发原因：${reasonText(reason)}
回复方式：你的普通文本输出不会自动发送到 QQ。需要回复时请调用 onebot_send_message（默认发往 ${parsed.chatKey}），表达尽量用口语化短句、避免长难句；如果不需要回复，直接结束本轮即可。

[最近消息]
${formatHistory(history, timeZone)}

[当前消息]
${fence(content === '' ? '（空消息）' : content)}${errorBlock}`
}

/**
 * Build the autonomous prompt delivered to the Agent when a scheduled task fires.
 * @param {any} task schedule task snapshot.
 * @param {string} timeZone IANA time zone.
 * @returns {string}
 */
export function buildSchedulePrompt(task, timeZone) {
  const lines = [
    '[定时任务触发]',
    `时间：${timestamp(Date.now(), timeZone)}（${timeZone}）`,
    `任务：${task.name} (#${task.id})`,
    `类型：${task.kind === 'cron' ? `周期任务 (${task.cron})` : '一次性定时任务'}`,
  ]
  if (task.chatKey) lines.push(`关联聊天键：${task.chatKey}`)
  lines.push(
    '说明：这是由定时任务自主唤醒的回合。你的普通文本输出不会自动发送到 QQ；如需通知 QQ，请调用 onebot_send_message。',
    '',
    '[任务内容]',
    task.prompt,
  )
  return lines.join('\n')
}

/**
 * Build the continuation prompt delivered to the persistent DSH session after
 * an admin approves a pending request.
 * @param {any} entry approved request entry.
 * @param {string} timeZone IANA time zone.
 * @returns {string}
 */
export function buildApprovedPrompt(entry, timeZone) {
  const chatKind = entry.chat?.type === 'group' ? `QQ 群 ${entry.chat.id}` : `QQ 私聊 ${entry.chat?.id ?? '未知'}`
  const chatKey = entry.chat?.key ?? '未知'
  const lines = [
    '[管理员审批已通过]',
    `时间：${timestamp(Date.now(), timeZone)}（${timeZone}）`,
    `审批编号：#${entry.code}`,
    `原聊天：${chatKind}`,
    `原聊天键：${chatKey}`,
    `原请求者：${entry.requester}`,
    '说明：管理员已同意以下操作，本回合已预授权放行受限工具。请直接继续完成该操作，并在完成后调用 onebot_send_message 将结果回复到原聊天。',
    '',
    '[已批准的操作]',
    entry.summary,
  ]
  return lines.join('\n')
}
