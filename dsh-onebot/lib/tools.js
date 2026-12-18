/**
 * Model-callable OneBot messaging and scheduling tools for DSH Agents.
 *
 * These tools turn the DSH Agent into an independent agent with QQ messaging
 * and scheduling capabilities:
 * - Incoming QQ messages no longer auto-copy the Agent's final text to QQ;
 *   the Agent decides whether and how to reply via `onebot_send_message`.
 * - Autonomous turns (scheduled tasks, Web UI sessions, background work) can
 *   proactively send QQ messages via `onebot_send_message` and manage their
 *   own timers/cron jobs via `onebot_schedule_*`.
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { chatAllowed } from './config.js'
import { plainChatText } from './onebot.js'

export const ONEBOT_SEND_MESSAGE_TOOL = 'onebot_send_message'
export const ONEBOT_LIST_CHATS_TOOL = 'onebot_list_chats'
export const ONEBOT_GET_HISTORY_TOOL = 'onebot_get_history'
export const ONEBOT_CALL_ACTION_TOOL = 'onebot_call_action'
export const ONEBOT_SCHEDULE_CREATE_TOOL = 'onebot_schedule_create'
export const ONEBOT_SCHEDULE_LIST_TOOL = 'onebot_schedule_list'
export const ONEBOT_SCHEDULE_DELETE_TOOL = 'onebot_schedule_delete'
export const ONEBOT_SCHEDULE_TOGGLE_TOOL = 'onebot_schedule_toggle'

export const SAFE_ONEBOT_TOOLS = [
  ONEBOT_SEND_MESSAGE_TOOL,
  ONEBOT_LIST_CHATS_TOOL,
  ONEBOT_GET_HISTORY_TOOL,
  ONEBOT_SCHEDULE_LIST_TOOL,
]

export function parseChatKey(raw) {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  const match = /^(private|group):([A-Za-z0-9_-]+)$/.exec(trimmed)
  if (!match) return undefined
  const type = match[1]
  const id = match[2]
  return {
    type,
    id,
    key: `${type}:${id}`,
    groupId: type === 'group' ? id : undefined,
    userId: type === 'private' ? id : undefined,
  }
}

function formatTime(ms, timeZone) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null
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

const READ_ONLY_ONEBOT_ACTION_PREFIXES = ['get_', 'can_send_', 'check_']

/**
 * Whether a raw OneBot v11 action is a read-only query that does not mutate state.
 * @param {unknown} action OneBot action name.
 */
export function isReadOnlyOneBotAction(action) {
  if (typeof action !== 'string') return false
  const normalized = action.trim().toLowerCase()
  return READ_ONLY_ONEBOT_ACTION_PREFIXES.some((prefix) => normalized.startsWith(prefix))
}

function isNonAdminRestricted(context) {
  return context !== undefined && context.isAdmin !== true && context.approved !== true
}

function isTargetAllowed(config, chatKey) {
  if (chatAllowed(config.allowedChats, chatKey)) return true
  if (chatKey.startsWith('private:')) {
    const userId = chatKey.slice('private:'.length)
    if (Array.isArray(config.admins) && config.admins.includes(userId)) return true
  }
  return false
}

/**
 * Create the OneBot messaging and scheduling tool definitions bound to a live runtime.
 * @param {object} deps runtime collaborators.
 * @param {() => any} deps.getConfig returns current normalized config.
 * @param {() => any} deps.getTransport returns OneBotTransport.
 * @param {() => any} deps.getHistory returns RecentHistory.
 * @param {() => any} deps.getScheduler returns ScheduleManager.
 * @param {(agent: any) => any} deps.getRequestContext returns active QQ message context for an Agent (if any).
 * @param {(chat: any, content: any, connection: any, options?: any) => Promise<any[]>} deps.sendRaw sends a QQ message.
 */
export function createOneBotTools({
  getConfig,
  getTransport,
  getHistory,
  getScheduler,
  getRequestContext,
  sendRaw,
}) {
  const sendMessageTool = defineTool({
    name: ONEBOT_SEND_MESSAGE_TOOL,
    description: 'Send a message to a QQ private chat or group via OneBot v11. Your normal assistant text output is NOT delivered to QQ; call this tool whenever you want to reply to a QQ user or proactively push a message (e.g. from a scheduled task). If an incoming group message does not need a response, simply do not call this tool. QQ does not render Markdown: write concise plain text without code fences or backticks, using short conversational sentences and avoiding long or complex clauses.',
    parameters: {
      chatKey: {
        type: 'string',
        description: 'Target chat key in the form "group:<id>" or "private:<id>". Optional when replying to an incoming QQ message (defaults to that message\'s chat); required for autonomous or scheduled turns.',
      },
      text: {
        type: 'string',
        description: 'Plain text content to send. Use short, natural sentences suitable for QQ chat; avoid long, complex sentences or nested clauses. Provide either text or segments.',
      },
      segments: {
        type: 'array',
        description: 'Optional raw OneBot v11 message segment array (for example image/at/face segments) instead of plain text.',
        items: {
          type: 'object',
          properties: {
            type: { type: 'string', required: true },
            data: { type: 'object', additionalProperties: true },
          },
          additionalProperties: true,
        },
      },
      mentionSender: {
        type: 'boolean',
        description: 'In group replies, whether to @-mention the triggering sender. Defaults to the bot\'s mentionInGroup setting when replying to the triggering group chat.',
      },
      quote: {
        type: 'boolean',
        description: 'In group replies, whether to quote the triggering message. Defaults to the bot\'s quoteReply setting when replying to the triggering group chat.',
      },
      at: {
        type: 'string',
        description: 'Optional explicit QQ user ID to @-mention at the start of a group message (useful for scheduled reminders).',
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean', required: true },
          chatKey: { type: 'string' },
          chunks: { type: 'integer' },
          messageIds: { type: 'array', items: { type: 'string' } },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render: (_args, result) => [{
        type: 'text',
        text: result.ok
          ? `已发送消息到 ${result.chatKey}（共 ${result.chunks ?? 1} 条）。`
          : `发送消息失败：${result.error ?? '未知错误'}`,
      }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const config = getConfig()
      const context = getRequestContext(exec?.agent)
      const requestedKey = typeof args?.chatKey === 'string' && args.chatKey.trim() !== ''
        ? args.chatKey.trim()
        : context?.chatKey

      if (!requestedKey) {
        return { ok: false, error: '缺少目标 chatKey（例如 "group:123456" 或 "private:789012"）。' }
      }
      const targetChat = parseChatKey(requestedKey)
      if (targetChat === undefined) {
        return { ok: false, error: `无效的 chatKey "${requestedKey}"，格式必须为 private:<id> 或 group:<id>。` }
      }
      if (isNonAdminRestricted(context) && targetChat.key !== context.chatKey) {
        return {
          ok: false,
          chatKey: targetChat.key,
          error: '非管理员消息在获得管理员审批前只能回复当前聊天，不能向其他聊天发送消息。请先调用 onebot_admin_approval。',
        }
      }
      if (!isTargetAllowed(config, targetChat.key)) {
        return {
          ok: false,
          chatKey: targetChat.key,
          error: `目标聊天 "${targetChat.key}" 不在允许的聊天列表（allowedChats）中。`,
        }
      }

      const hasSegments = Array.isArray(args?.segments) && args.segments.length > 0
      const cleanedText = typeof args?.text === 'string' ? plainChatText(args.text) : ''
      if (!hasSegments && cleanedText === '') {
        return { ok: false, chatKey: targetChat.key, error: '必须提供非空的 text 或 segments。' }
      }

      const isTriggeringChat = context !== undefined && context.chatKey === targetChat.key
      const explicitAt = typeof args?.at === 'string' && args.at.trim() !== '' ? args.at.trim() : undefined

      let chatForSend = targetChat
      let sendOptions = { record: true }
      if (isTriggeringChat && context.parsed !== undefined) {
        const parsed = context.parsed
        chatForSend = {
          ...parsed.chat,
          userId: explicitAt ?? parsed.userId,
        }
        sendOptions = {
          record: true,
          quote: typeof args?.quote === 'boolean' ? args.quote : config.quoteReply,
          at: explicitAt !== undefined
            ? true
            : (typeof args?.mentionSender === 'boolean' ? args.mentionSender : config.mentionInGroup),
          replyTo: parsed.messageId,
          replySeq: parsed.messageSeq,
        }
      } else if (explicitAt !== undefined && targetChat.type === 'group') {
        chatForSend = { ...targetChat, userId: explicitAt }
        sendOptions = { record: true, at: true, quote: false }
      }

      const content = hasSegments ? args.segments : cleanedText
      try {
        const responses = await sendRaw(chatForSend, content, context?.connection, sendOptions)
        if (context !== undefined && isTriggeringChat) context.replied = true
        const messageIds = (responses ?? [])
          .map((item) => (item?.message_id !== undefined && item?.message_id !== null ? String(item.message_id) : undefined))
          .filter(Boolean)
        return {
          ok: true,
          chatKey: targetChat.key,
          chunks: Array.isArray(responses) ? responses.length : 1,
          messageIds,
        }
      } catch (error) {
        return {
          ok: false,
          chatKey: targetChat.key,
          error: error?.message ?? String(error),
        }
      }
    },
  })

  const listChatsTool = defineTool({
    name: ONEBOT_LIST_CHATS_TOOL,
    description: 'Inspect OneBot connection status, the current triggering QQ chat (if any), allowed chats, and recently active chats.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        properties: {
          connected: { type: 'boolean', required: true },
          currentChat: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
          allowedChats: { type: 'array', items: { type: 'string' }, required: true },
          admins: { type: 'array', items: { type: 'string' }, required: true },
          recentChats: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              properties: {
                chatKey: { type: 'string', required: true },
                messageCount: { type: 'integer', required: true },
                lastMessageAt: { oneOf: [{ type: 'string' }, { type: 'null' }] },
              },
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
      render: (_args, result) => [{
        type: 'text',
        text: JSON.stringify(result, null, 2),
      }],
    },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const config = getConfig()
      const transport = getTransport()
      const history = getHistory()
      const context = getRequestContext(exec?.agent)
      const restricted = isNonAdminRestricted(context)
      const allRecent = history.listChats().map((item) => ({
        chatKey: item.chatKey,
        messageCount: item.messageCount,
        lastMessageAt: formatTime(item.lastTime, config.timeZone),
      }))
      return {
        connected: Boolean(transport?.hasConnection?.()),
        currentChat: context?.chatKey ?? null,
        allowedChats: restricted
          ? (context?.chatKey ? [context.chatKey] : [])
          : [...(config.allowedChats ?? [])],
        admins: restricted ? [] : [...(config.admins ?? [])],
        recentChats: restricted
          ? allRecent.filter((item) => item.chatKey === context?.chatKey)
          : allRecent,
      }
    },
  })

  const getHistoryTool = defineTool({
    name: ONEBOT_GET_HISTORY_TOOL,
    description: 'Read recent cached QQ messages for a chat (private:<id> or group:<id>). Defaults to the current chat when handling an incoming QQ message.',
    parameters: {
      chatKey: {
        type: 'string',
        description: 'Target chat key (private:<id> or group:<id>). Optional inside an incoming QQ message turn.',
      },
      limit: {
        type: 'integer',
        description: 'Maximum number of recent messages to return.',
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean', required: true },
          chatKey: { type: 'string' },
          messages: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                role: { type: 'string', required: true },
                name: { type: 'string', required: true },
                userId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                time: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                text: { type: 'string', required: true },
              },
              additionalProperties: false,
            },
          },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render: (_args, result) => [{
        type: 'text',
        text: result.ok ? JSON.stringify(result, null, 2) : `读取聊天记录失败：${result.error ?? '未知错误'}`,
      }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const config = getConfig()
      const history = getHistory()
      const context = getRequestContext(exec?.agent)
      const requestedKey = typeof args?.chatKey === 'string' && args.chatKey.trim() !== ''
        ? args.chatKey.trim()
        : context?.chatKey
      if (!requestedKey) {
        return { ok: false, error: '请提供 chatKey（例如 "group:123456" 或 "private:789012"）。' }
      }
      const targetChat = parseChatKey(requestedKey)
      if (targetChat === undefined) {
        return { ok: false, error: `无效的 chatKey "${requestedKey}"。` }
      }
      if (isNonAdminRestricted(context) && targetChat.key !== context.chatKey) {
        return { ok: false, chatKey: targetChat.key, error: '非管理员消息不能读取其他聊天的消息记录。' }
      }
      const entries = history.snapshot(targetChat.key)
      const limit = Number.isInteger(args?.limit) && args.limit > 0 ? args.limit : entries.length
      const sliced = entries.slice(-limit).map((entry) => ({
        role: entry.role,
        name: entry.name ?? '',
        userId: entry.userId ?? null,
        time: formatTime(entry.time, config.timeZone),
        text: entry.text ?? '',
      }))
      return { ok: true, chatKey: targetChat.key, messages: sliced }
    },
  })

  const callActionTool = defineTool({
    name: ONEBOT_CALL_ACTION_TOOL,
    description: 'Invoke a raw OneBot v11 API action (such as get_group_list, get_group_member_list, get_stranger_info, delete_msg, send_like). For sending ordinary chat messages, prefer onebot_send_message.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        description: 'OneBot v11 action name.',
      },
      params: {
        type: 'object',
        description: 'Optional JSON parameters object for the action.',
        additionalProperties: true,
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          data: { type: 'json' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render: (_args, result) => [{
        type: 'text',
        text: result.ok
          ? `OneBot action ${result.action} 成功：${JSON.stringify(result.data)}`
          : `OneBot action ${result.action} 失败：${result.error ?? '未知错误'}`,
      }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const action = typeof args?.action === 'string' ? args.action.trim() : ''
      if (action === '') return { ok: false, action: '', error: 'action 不能为空。' }
      const params = args?.params !== null && typeof args?.params === 'object' && !Array.isArray(args.params)
        ? args.params
        : {}
      const transport = getTransport()
      const context = getRequestContext(exec?.agent)
      if (isNonAdminRestricted(context) && !isReadOnlyOneBotAction(action)) {
        return {
          ok: false,
          action,
          error: '非管理员消息在获得管理员审批前只能调用只读 OneBot 查询动作。请先调用 onebot_admin_approval。',
        }
      }
      try {
        const data = await transport.request(action, params, { connection: context?.connection })
        return { ok: true, action, data: data ?? null }
      } catch (error) {
        return { ok: false, action, error: error?.message ?? String(error) }
      }
    },
  })

  const scheduleCreateTool = defineTool({
    name: ONEBOT_SCHEDULE_CREATE_TOOL,
    description: 'Create a persistent scheduled task (one-shot timer or recurring 5-field cron) that wakes this Agent up autonomously. When triggered, the Agent receives the task prompt and can run tools and proactively send QQ messages with onebot_send_message. Specify exactly one of: cron, runAt, or delaySeconds.',
    parameters: {
      name: {
        type: 'string',
        description: 'Short human-readable name for the schedule.',
      },
      prompt: {
        type: 'string',
        required: true,
        description: 'Instruction executed when the schedule fires. Include the target chatKey if the Agent should notify a QQ chat via onebot_send_message.',
      },
      cron: {
        type: 'string',
        description: 'Standard 5-field cron expression (minute hour day month weekday) evaluated in the bot\'s configured time zone, e.g. "30 8 * * *" for daily 08:30.',
      },
      runAt: {
        type: 'string',
        description: 'ISO-8601 timestamp for a one-shot task, e.g. "2026-12-18T09:00:00+08:00".',
      },
      delaySeconds: {
        type: 'number',
        description: 'Delay in seconds from now for a one-shot timer (minimum 1).',
      },
      chatKey: {
        type: 'string',
        description: 'Optional default QQ chatKey (group:<id> or private:<id>) associated with this schedule. Defaults to the current chat when created from a QQ message.',
      },
      maxRuns: {
        type: 'integer',
        description: 'Optional maximum number of times a cron schedule may run before auto-disabling.',
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean', required: true },
          task: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render: (_args, result) => [{
        type: 'text',
        text: result.ok
          ? `已创建定时任务 #${result.task.id}（${result.task.name}），下次触发：${result.task.nextRunAtFormatted ?? '无'}。`
          : `创建定时任务失败：${result.error ?? '未知错误'}`,
      }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const config = getConfig()
      const scheduler = getScheduler()
      const context = getRequestContext(exec?.agent)
      const chatKey = typeof args?.chatKey === 'string' && args.chatKey.trim() !== ''
        ? args.chatKey.trim()
        : context?.chatKey
      if (chatKey !== undefined) {
        const parsedChat = parseChatKey(chatKey)
        if (parsedChat === undefined) {
          return { ok: false, task: null, error: `无效的 chatKey "${chatKey}"。` }
        }
        if (isNonAdminRestricted(context) && parsedChat.key !== context.chatKey) {
          return { ok: false, task: null, error: '非管理员消息在获得管理员审批前只能为当前聊天创建定时任务。请先调用 onebot_admin_approval。' }
        }
        if (!isTargetAllowed(config, parsedChat.key)) {
          return { ok: false, task: null, error: `目标聊天 "${parsedChat.key}" 不在允许的聊天列表中。` }
        }
      } else if (isNonAdminRestricted(context)) {
        return { ok: false, task: null, error: '非管理员消息在获得管理员审批前只能为当前聊天创建定时任务。请先调用 onebot_admin_approval。' }
      }
      try {
        const created = await scheduler.create({
          name: args?.name,
          prompt: args?.prompt,
          cron: args?.cron,
          runAt: args?.runAt,
          delaySeconds: args?.delaySeconds,
          chatKey,
          maxRuns: args?.maxRuns,
          sessionId: exec?.agent?.id,
        })
        return {
          ok: true,
          task: {
            ...created,
            nextRunAtFormatted: formatTime(created.nextRunAt, config.timeZone),
          },
        }
      } catch (error) {
        return { ok: false, task: null, error: error?.message ?? String(error) }
      }
    },
  })

  const scheduleListTool = defineTool({
    name: ONEBOT_SCHEDULE_LIST_TOOL,
    description: 'List all persistent scheduled tasks (timers and cron jobs) managed by the OneBot runtime.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        properties: {
          timeZone: { type: 'string', required: true },
          tasks: {
            type: 'array',
            required: true,
            items: { type: 'object', additionalProperties: true },
          },
        },
        additionalProperties: false,
      },
      render: (_args, result) => [{
        type: 'text',
        text: JSON.stringify(result, null, 2),
      }],
    },
    isConcurrencySafe: () => true,
    async execute() {
      const config = getConfig()
      const scheduler = getScheduler()
      const tasks = scheduler.list().map((task) => ({
        ...task,
        nextRunAtFormatted: formatTime(task.nextRunAt, config.timeZone),
        lastRunAtFormatted: formatTime(task.lastRunAt, config.timeZone),
      }))
      return { timeZone: config.timeZone, tasks }
    },
  })

  const scheduleDeleteTool = defineTool({
    name: ONEBOT_SCHEDULE_DELETE_TOOL,
    description: 'Delete a scheduled task by its ID.',
    parameters: {
      id: {
        type: 'string',
        required: true,
        description: 'Schedule ID returned by onebot_schedule_create or onebot_schedule_list.',
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean', required: true },
          id: { type: 'string', required: true },
          deleted: { type: 'boolean', required: true },
        },
        additionalProperties: false,
      },
      render: (_args, result) => [{
        type: 'text',
        text: result.deleted ? `已删除定时任务 #${result.id}。` : `未找到定时任务 #${result.id}。`,
      }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const id = String(args?.id ?? '').trim()
      const scheduler = getScheduler()
      const context = getRequestContext(exec?.agent)
      if (isNonAdminRestricted(context)) {
        const existing = scheduler.list().find((item) => item.id === id)
        if (existing !== undefined && existing.chatKey !== context.chatKey) {
          return { ok: false, id, deleted: false }
        }
      }
      const deleted = await scheduler.remove(id)
      return { ok: deleted, id, deleted }
    },
  })

  const scheduleToggleTool = defineTool({
    name: ONEBOT_SCHEDULE_TOGGLE_TOOL,
    description: 'Enable or disable an existing scheduled task by its ID.',
    parameters: {
      id: {
        type: 'string',
        required: true,
        description: 'Schedule ID.',
      },
      enabled: {
        type: 'boolean',
        required: true,
        description: 'Whether the schedule should be enabled.',
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean', required: true },
          task: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render: (_args, result) => [{
        type: 'text',
        text: result.ok
          ? `定时任务 #${result.task.id} 已${result.task.enabled ? '启用' : '停用'}。`
          : `更新定时任务失败：${result.error ?? '未知错误'}`,
      }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const config = getConfig()
      const scheduler = getScheduler()
      const context = getRequestContext(exec?.agent)
      const id = String(args?.id ?? '').trim()
      if (isNonAdminRestricted(context)) {
        const existing = scheduler.list().find((item) => item.id === id)
        if (existing !== undefined && existing.chatKey !== context.chatKey) {
          return { ok: false, task: null, error: '非管理员消息在获得管理员审批前只能修改当前聊天的定时任务。请先调用 onebot_admin_approval。' }
        }
      }
      try {
        const updated = await scheduler.setEnabled(id, args?.enabled === true)
        if (updated === undefined) return { ok: false, task: null, error: `未找到定时任务 #${id}。` }
        return {
          ok: true,
          task: {
            ...updated,
            nextRunAtFormatted: formatTime(updated.nextRunAt, config.timeZone),
          },
        }
      } catch (error) {
        return { ok: false, task: null, error: error?.message ?? String(error) }
      }
    },
  })

  return [
    sendMessageTool,
    listChatsTool,
    getHistoryTool,
    callActionTool,
    scheduleCreateTool,
    scheduleListTool,
    scheduleDeleteTool,
    scheduleToggleTool,
  ]
}
