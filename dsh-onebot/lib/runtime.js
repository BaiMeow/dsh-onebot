/**
 * One live runtime for one normalized configuration.
 *
 * The runtime owns the OneBot transport, handler engine, state store, recent
 * history, and fallback-session bridge. Structural configuration changes
 * (workspace paths or OneBot connection settings) replace the runtime; other
 * settings are applied in place with updateConfig().
 */

import path from 'node:path'
import { ApprovalQueue } from './approval.js'
import { chatAllowed, userAllowed } from './config.js'
import { HandlerEngine, serializeError } from './handlers.js'
import { SessionBrain } from './llm.js'
import { oneBotId, parseIncomingEvent, segmentToDisplay, splitText } from './onebot.js'
import { RecentHistory, buildApprovedPrompt, buildFallbackPrompt, buildSchedulePrompt } from './prompt.js'
import { ScheduleManager } from './scheduler.js'
import { JsonState } from './state.js'
import { createOneBotTools } from './tools.js'
import { OneBotTransport } from './transport.js'
import { prepareWorkspace } from './workspace.js'

const DEDUPE_TTL_MS = 120 * 1000
const DEDUPE_MAX = 5000

class RecentMessageSet {
  constructor(ttlMs, max) {
    this.ttlMs = ttlMs
    this.max = max
    this.seen = new Map()
  }

  /** @returns {boolean} true when this event was already observed recently. */
  duplicate(selfId, chatKey, messageId) {
    if (messageId === undefined || messageId === null || messageId === '') return false
    const now = Date.now()
    const key = `${selfId}:${chatKey}:${String(messageId)}`
    const previous = this.seen.get(key)
    if (previous !== undefined && now - previous < this.ttlMs) return true
    this.seen.delete(key)
    this.seen.set(key, now)
    if (this.seen.size > this.max) {
      for (const [candidate, at] of this.seen) {
        if (now - at >= this.ttlMs || this.seen.size > this.max) this.seen.delete(candidate)
        else break
      }
    }
    return false
  }
}

function isSegmentArray(value) {
  return Array.isArray(value) && value.length > 0 && value.every((segment) => (
    segment !== null && typeof segment === 'object' && typeof segment.type === 'string'
  ))
}

function outgoingText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((segment) => segment !== null && typeof segment === 'object' && typeof segment.type === 'string')
    .map((segment) => segmentToDisplay(segment, ''))
    .join('')
}

/**
 * Create one runtime; call start() to prepare the workspace and begin serving.
 * @param {{ ctx: any, config: any, logger: any }} options runtime inputs.
 */
export function createRuntime({ ctx, config: initialConfig, logger }) {
  let config = initialConfig
  let disposed = false
  const history = new RecentHistory(config.historyLimit)
  const engine = new HandlerEngine({ handlersDir: config.handlersDir, logger })
  const stateStore = new JsonState(config.dataFile, logger)
  const schedulesFile = path.join(path.dirname(config.dataFile), 'schedules.json')
  const scheduler = new ScheduleManager({
    file: schedulesFile,
    timeZone: config.timeZone,
    logger,
    onTrigger: (task) => runScheduledTask(task),
  })
  let globalToolsActive = false
  const globalToolDisposers = []
  let lastSelfId = ''
  const onebotTools = createOneBotTools({
    getConfig: () => config,
    getTransport: () => transport,
    getHistory: () => history,
    getScheduler: () => scheduler,
    getRequestContext: (agent) => brain.getRequestContext(agent),
    sendRaw: (chat, content, connection, options) => sendRaw(chat, content, connection, options),
  })
  const brain = new SessionBrain({
    ctx,
    config,
    logger,
    extraTools: onebotTools,
    hasGlobalTools: () => globalToolsActive,
  })
  const dedupe = new RecentMessageSet(DEDUPE_TTL_MS, DEDUPE_MAX)
  const queues = new Map()
  let lastError

  const debug = (message) => {
    if (typeof logger.debug === 'function') logger.debug(message)
  }

  const noteError = (context, error) => {
    lastError = {
      at: Date.now(),
      context,
      ...serializeError(error, { fullStack: true }),
    }
  }

  const transport = new OneBotTransport({
    config,
    logger,
    onEvent: (event, connection) => handleEvent(event, connection),
    statusProvider: () => {
      let settings
      try {
        const service = ctx.get('settings')
        const rows = typeof service?.describe === 'function' ? service.describe() : []
        const own = rows.find((row) => row.ns === 'onebot')
        settings = {
          namespace: 'onebot',
          served: own !== undefined,
          autoGenerate: own?.autoGenerate,
        }
      } catch (error) {
        settings = { namespace: 'onebot', error: String(error?.message ?? error) }
      }
      return {
        workspace: config.workspace,
        handlers: engine.summary(),
        llm: {
          enabled: config.llm.enabled,
          allowedChats: config.llm.allowedChats,
          allowedUsers: config.llm.allowedUsers,
          sessionMode: config.sessionMode,
          concurrency: config.llm.maxConcurrency,
        },
        schedules: scheduler.summary(),
        approval: {
          mode: config.approval.mode,
          ...approvals.summary(),
        },
        settings,
        lastError: lastError === undefined
          ? undefined
          : { at: lastError.at, context: lastError.context, name: lastError.name, message: lastError.message },
      }
    },
  })
  const approvals = new ApprovalQueue({
    logger,
    ttlMs: config.approval.ttlMinutes * 60_000,
    grantMs: config.approval.grantMinutes * 60_000,
    sendPrivate: (adminId, text, connection) => sendRaw(
      { type: 'private', id: adminId, key: `private:${adminId}` },
      text,
      connection,
      { record: false },
    ),
    sendChat: (chat, text, connection) => sendRaw(chat, text, connection, { record: false }),
    onApproved: (entry) => runApprovedContinuation(entry),
    onDenied: (entry) => {
      if (disposed || !entry.chat) return
      void sendRaw(
        entry.chat,
        `管理员未同意编号 #${entry.code} 的操作请求。`,
        entry.connection,
        { record: false },
      ).catch((error) => {
        logger.warn(`[onebot] could not send the denial notice to ${entry.chat.key}: ${error?.message ?? error}`)
      })
    },
  })

  function chatTitleFor(parsed) {
    if (config.sessionMode === 'bot') return `OneBot 机器人 ${parsed.selfId || '未知账号'}`
    return parsed.chat.type === 'group' ? `QQ 群 ${parsed.chat.id}` : `QQ 私聊 ${parsed.chat.id}`
  }

  function historyForFallback(chatKey, currentSeq) {
    // Keep assistant replies (including replies produced while this message was
    // queued), but hide this message and user messages that arrived after it.
    return history.snapshot(chatKey).filter((entry) => entry.role !== 'user' || entry.seq < currentSeq)
  }

  async function sendRaw(chat, content, connection, { quote = false, at = false, replyTo, replySeq, record = false } = {}) {
    if (isSegmentArray(content)) {
      const action = chat.type === 'group' ? 'send_group_msg' : 'send_private_msg'
      const params = chat.type === 'group'
        ? { group_id: oneBotId(chat.groupId ?? chat.id), message: content }
        : { user_id: oneBotId(chat.userId ?? chat.id), message: content }
      const data = await transport.request(action, params, { connection })
      if (record) history.addBot(chat.key, outgoingText(content))
      return [data]
    }
    if (typeof content !== 'string') throw new TypeError('reply content must be a string or a non-empty OneBot segment array')

    const trimmed = content.trim()
    if (trimmed === '') return []
    const chunks = splitText(trimmed, config.maxMessageChars)
    const results = []
    for (let index = 0; index < chunks.length; index += 1) {
      let segments = []
      // Quoting is a group-chat affordance; private replies stay plain text.
      const useQuote = quote && chat.type === 'group' && index === 0 && replyTo !== undefined && replyTo !== null && replyTo !== ''
      const useAt = at && index === 0 && chat.type === 'group'
      if (useQuote) {
        const replyData = { id: String(replyTo) }
        if (replySeq !== undefined && replySeq !== null && replySeq !== '') {
          const sequence = Number(replySeq)
          if (Number.isSafeInteger(sequence)) replyData.seq = sequence
        }
        segments.push({ type: 'reply', data: replyData })
      }
      if (useAt) segments.push({ type: 'at', data: { qq: String(chat.userId) } })
      let text = chunks[index]
      if (segments.length > 0 && !/^\s/.test(text)) text = ` ${text}`
      segments.push({ type: 'text', data: { text } })

      const action = chat.type === 'group' ? 'send_group_msg' : 'send_private_msg'
      const params = chat.type === 'group'
        ? { group_id: oneBotId(chat.groupId ?? chat.id), message: segments }
        : { user_id: oneBotId(chat.userId ?? chat.id), message: segments }

      try {
        results.push(await transport.request(action, params, { connection }))
      } catch (error) {
        if (useQuote && error?.timedOut !== true) {
          // Some OneBot implementations reject reply segments. Retrying without
          // the quote keeps the answer flowing instead of triggering fallback.
          const retry = segments.filter((segment) => segment.type !== 'reply')
          if (retry[0]?.type === 'text') {
            retry[0] = { ...retry[0], data: { text: chunks[index] } }
          }
          results.push(await transport.request(action, { ...params, message: retry }, { connection }))
        } else {
          throw error
        }
      }
    }
    if (record) history.addBot(chat.key, content)
    return results
  }

  function replyOptions(parsed, options = {}) {
    const quote = parsed.chat.type === 'group'
      && (typeof options.quote === 'boolean' ? options.quote : config.quoteReply)
    const at = typeof options.at === 'boolean' ? options.at : (config.mentionInGroup && parsed.chat.type === 'group')
    return { quote, at, replyTo: parsed.messageId, replySeq: parsed.messageSeq, record: true }
  }

  function actionHelpers(connection) {
    const call = (action, params = {}) => {
      if (typeof action !== 'string' || action.trim() === '') {
        throw new TypeError('ctx.actions.call(action, params): action must be a non-empty string')
      }
      if (params === null || typeof params !== 'object' || Array.isArray(params)) {
        throw new TypeError('ctx.actions.call(action, params): params must be an object')
      }
      return transport.request(action.trim(), params, { connection })
    }

    const explicitMessage = (message) => {
      if (isSegmentArray(message)) return message
      if (typeof message === 'string') return [{ type: 'text', data: { text: message } }]
      throw new TypeError('message must be a string or a non-empty OneBot segment array')
    }

    return {
      call,
      sendGroupMsg: (groupId, message) => call('send_group_msg', {
        group_id: oneBotId(groupId),
        message: explicitMessage(message),
      }),
      sendPrivateMsg: (userId, message) => call('send_private_msg', {
        user_id: oneBotId(userId),
        message: explicitMessage(message),
      }),
      deleteMsg: (messageId) => call('delete_msg', { message_id: oneBotId(messageId) }),
      getMsg: (messageId) => call('get_msg', { message_id: oneBotId(messageId) }),
      getGroupMemberInfo: (groupId, userId) => call('get_group_member_info', {
        group_id: oneBotId(groupId),
        user_id: oneBotId(userId),
      }),
      getLoginInfo: () => call('get_login_info', {}),
    }
  }

  function createHandlerContext(parsed, connection, handlersMeta) {
    const actions = actionHelpers(connection)
    const state = {
      get: (key, fallback) => stateStore.get(key, fallback),
      set: (key, value) => stateStore.set(key, value),
      delete: (key) => stateStore.delete(key),
      update: (key, fallback, updater) => stateStore.update(key, fallback, updater),
    }
    const handlerLogger = {
      debug: (message, ...args) => logger.debug?.(`[onebot:handler] ${message}`, ...args),
      info: (message, ...args) => logger.info(`[onebot:handler] ${message}`, ...args),
      warn: (message, ...args) => logger.warn(`[onebot:handler] ${message}`, ...args),
      error: (message, ...args) => logger.error(`[onebot:handler] ${message}`, ...args),
    }
    return {
      event: parsed.event,
      selfId: parsed.selfId,
      text: parsed.text,
      rawText: parsed.rawText,
      fullText: parsed.fullText,
      segments: parsed.segments,
      atMe: parsed.atMe,
      messageId: parsed.messageId,
      messageSeq: parsed.messageSeq,
      replyTo: parsed.replyTo,
      userId: parsed.userId,
      groupId: parsed.groupId,
      chat: { ...parsed.chat },
      sender: { ...parsed.sender },
      isAdmin: config.admins.includes(parsed.userId),
      handlers: handlersMeta.map((handler) => ({
        name: handler.name,
        description: handler.description,
        file: path.basename(handler.file),
      })),
      reply: (content, options = {}) => sendRaw(parsed.chat, content, connection, replyOptions(parsed, options ?? {})),
      actions,
      state,
      logger: handlerLogger,
    }
  }

  async function runHandlers(handlerCtx, snapshot) {
    const loadErrors = snapshot.errors
    for (const handler of snapshot.handlers) {
      let matched
      try {
        matched = handler.match === undefined ? true : await handler.match(handlerCtx)
      } catch (error) {
        return {
          handled: false,
          reason: 'match_error',
          handlerName: handler.name,
          error: serializeError(error, { fullStack: true }),
          loadErrors,
        }
      }
      if (!matched) continue
      try {
        const result = await handler.handle(handlerCtx, matched)
        if (result === false) continue
        if (result !== null && typeof result === 'object' && !Array.isArray(result) && result.handled === false) continue

        if (typeof result === 'string') {
          if (result.trim() !== '') await handlerCtx.reply(result)
        } else if (Array.isArray(result)) {
          if (result.length > 0) await handlerCtx.reply(result)
        } else if (result !== null && typeof result === 'object') {
          if (Array.isArray(result.segments)) {
            if (result.segments.length > 0) await handlerCtx.reply(result.segments)
          } else if (typeof result.text === 'string' && result.text.trim() !== '') {
            await handlerCtx.reply(result.text)
          } else if (typeof result.reply === 'string' && result.reply.trim() !== '') {
            await handlerCtx.reply(result.reply)
          } else if (Array.isArray(result.reply)) {
            if (result.reply.length > 0) await handlerCtx.reply(result.reply)
          }
        }
        return { handled: true, handler, loadErrors }
      } catch (error) {
        return {
          handled: false,
          reason: 'handler_error',
          handlerName: handler.name,
          error: serializeError(error, { fullStack: true }),
          loadErrors,
        }
      }
    }
    return { handled: false, reason: 'no_match', loadErrors }
  }

  async function runFallback(parsed, connection, outcome, currentSeq) {
    const sessionId = brain.sessionIdFor(parsed.chatKey, parsed.selfId)
    const senderIsAdmin = config.admins.includes(parsed.userId)
    const trust = senderIsAdmin
      ? { trusted: true }
      : approvals.isTrusted({ userId: parsed.userId, chatKey: parsed.chatKey })
    const prompt = buildFallbackPrompt({
      parsed,
      history: historyForFallback(parsed.chatKey, currentSeq),
      reason: {
        kind: outcome.reason,
        handlerName: outcome.handlerName,
        error: outcome.error,
      },
      loadErrors: outcome.loadErrors ?? [],
      timeZone: config.timeZone,
      senderIsAdmin,
      approvalMode: config.approval.mode,
      senderTrustedUntil: !senderIsAdmin && trust.trusted ? trust.expiresAt : undefined,
    })

    const approvalContext = {
      isAdmin: senderIsAdmin,
      approved: senderIsAdmin || config.approval.mode === 'off' || trust.trusted,
      requestApproval: (summary) => approvals.submit({
        adminIds: config.admins.filter((adminId) => adminId !== parsed.selfId),
        summary,
        requester: `${parsed.sender.displayName} (QQ ${parsed.userId})`,
        requesterId: parsed.userId,
        chat: parsed.chat,
        connection,
        payload: {
          sessionId,
          parsed,
          title: chatTitleFor(parsed),
        },
      }),
    }

    const requestContext = {
      chat: parsed.chat,
      chatKey: parsed.chatKey,
      connection,
      parsed,
      replied: false,
    }

    try {
      await brain.ask({
        sessionId,
        prompt,
        title: chatTitleFor(parsed),
        approvalContext,
        requestContext,
      })
      debug(`[onebot] LLM turn completed for ${parsed.chatKey} (replied=${requestContext.replied})`)
    } catch (error) {
      noteError('llm-fallback', error)
      logger.error(`[onebot] LLM fallback failed for ${parsed.chatKey}: ${error?.stack ?? error}`)
      const shouldNotifyError = !requestContext.replied && (parsed.chat.type === 'private' || parsed.atMe)
      if (shouldNotifyError) {
        try {
          await sendRaw(parsed.chat, config.llm.fallbackErrorMessage, connection, replyOptions(parsed))
        } catch (sendError) {
          logger.error(`[onebot] could not send the fallback error message: ${sendError?.stack ?? sendError}`)
        }
      }
      return
    }
  }

  async function runApprovedContinuation(entry) {
    if (disposed || !config.llm.enabled) return
    const chatKey = entry.chat?.key
    if (!chatKey) return
    const sessionId = entry.payload?.sessionId || brain.sessionIdFor(chatKey, lastSelfId)
    const title = entry.payload?.title || (entry.chat.type === 'group' ? `QQ 群 ${entry.chat.id}` : `QQ 私聊 ${entry.chat.id}`)
    const prompt = buildApprovedPrompt(entry, config.timeZone)
    await enqueue(chatKey, async () => {
      if (disposed) return
      const requestContext = {
        chat: entry.chat,
        chatKey,
        connection: entry.connection,
        parsed: entry.payload?.parsed,
        replied: false,
      }
      logger.info(`[onebot] resuming approved request #${entry.code} in session ${sessionId}`)
      try {
        await brain.ask({
          sessionId,
          prompt,
          title,
          approvalContext: { isAdmin: false, approved: true },
          requestContext,
        })
      } catch (error) {
        noteError('approval-resume', error)
        logger.error(`[onebot] approved continuation failed for #${entry.code}: ${error?.stack ?? error}`)
        if (!requestContext.replied) {
          try {
            await sendRaw(entry.chat, `管理员已同意 #${entry.code}，但继续执行时出错了，请稍后再试。`, entry.connection, { record: false })
          } catch {}
        }
      }
    })
  }

  async function runScheduledTask(task) {
    if (disposed || !config.llm.enabled) return
    const sessionId = task.sessionId || brain.sessionIdFor(task.chatKey ?? 'schedule', lastSelfId)
    const prompt = buildSchedulePrompt(task, config.timeZone)
    logger.info(`[onebot] running scheduled task "${task.name}" (#${task.id}) in session ${sessionId}`)
    await brain.ask({
      sessionId,
      prompt,
      title: task.chatKey ? `定时任务 ${task.name}` : `OneBot 定时任务`,
    })
  }

  function registerGlobalTools() {
    const attach = (toolsService) => {
      if (disposed || globalToolsActive) return
      if (toolsService === undefined || typeof toolsService.register !== 'function') return
      const added = []
      try {
        for (const definition of onebotTools) {
          added.push(toolsService.register(definition))
        }
        globalToolsActive = true
        globalToolDisposers.push(() => {
          globalToolsActive = false
          for (const dispose of added) {
            try { dispose?.() } catch {}
          }
        })
      } catch (error) {
        for (const dispose of added) {
          try { dispose?.() } catch {}
        }
        logger.warn(`[onebot] could not register global OneBot tools on ctx.tools: ${error?.message ?? error}`)
      }
    }
    const existing = ctx.get?.('tools')
    if (existing !== undefined) {
      attach(existing)
      return
    }
    if (typeof ctx.inject === 'function') {
      try {
        const disposeInject = ctx.inject(['tools'], (child) => {
          attach(child?.tools ?? child?.get?.('tools'))
        })
        if (typeof disposeInject === 'function') globalToolDisposers.push(disposeInject)
      } catch (error) {
        logger.warn(`[onebot] could not inject ctx.tools for global OneBot tools: ${error?.message ?? error}`)
      }
    }
  }

  async function sendHandlerErrorNotice(parsed, connection) {
    try {
      await sendRaw(parsed.chat, config.llm.fallbackErrorMessage, connection, replyOptions(parsed))
    } catch (error) {
      logger.warn(`[onebot] could not send the handler error notice to ${parsed.chatKey}: ${error?.message ?? error}`)
    }
  }

  function enqueue(chatKey, task) {
    const previous = queues.get(chatKey) ?? Promise.resolve()
    const next = previous.then(() => task(), () => task())
    queues.set(chatKey, next)
    next.finally(() => {
      if (queues.get(chatKey) === next) queues.delete(chatKey)
    }).catch(() => {})
    return next
  }

  async function handleEvent(event, connection) {
    if (disposed) return
    if (event === null || typeof event !== 'object') return
    if (event.post_type !== 'message') return
    const parsed = parseIncomingEvent(event)
    if (parsed === undefined) return
    if (parsed.selfId) lastSelfId = parsed.selfId
    if (dedupe.duplicate(parsed.selfId, parsed.chatKey, parsed.messageId)) return
    if (await approvals.handleCommand({
      text: parsed.text,
      isAdmin: config.admins.includes(parsed.userId),
      userId: parsed.userId,
      replyTo: parsed.replyTo,
      chat: parsed.chat,
      connection,
    })) return
    if (!chatAllowed(config.allowedChats, parsed.chatKey)) return

    const currentSeq = history.addUser(parsed)
    if (config.groupRequireAt && parsed.chat.type === 'group' && !parsed.atMe) {
      debug(`[onebot] ignored unaddressed group message in ${parsed.chatKey}`)
      return
    }

    await enqueue(parsed.chatKey, async () => {
      if (disposed) return

      let snapshot
      try {
        snapshot = await engine.load()
      } catch (error) {
        snapshot = {
          handlers: [],
          errors: [{
            file: config.handlersDir,
            message: error?.message ?? String(error),
            stack: error?.stack,
          }],
          files: [],
        }
      }

      const handlerCtx = createHandlerContext(parsed, connection, snapshot.handlers)
      const outcome = await runHandlers(handlerCtx, snapshot)
      if (outcome.handled) {
        logger.info(`[onebot] ${parsed.chatKey} handled by "${outcome.handler.name}"`)
        for (const error of outcome.loadErrors ?? []) {
          debug(`[onebot] handler file still failing to load: ${error.file}: ${error.message}`)
        }
        return
      }

      if (outcome.error !== undefined) {
        const phase = outcome.reason === 'match_error' ? 'match' : 'handle'
        noteError(`${phase}-error`, outcome.error)
        logger.warn(`[onebot] handler "${outcome.handlerName}" ${phase} failed in ${parsed.chatKey}: ${outcome.error.message}`)
      }

      if (!config.llm.enabled) {
        debug(`[onebot] ${parsed.chatKey} not handled and LLM fallback is disabled`)
        if (outcome.error !== undefined) await sendHandlerErrorNotice(parsed, connection)
        return
      }
      if (!chatAllowed(config.llm.allowedChats, parsed.chatKey) || !userAllowed(config.llm.allowedUsers, parsed.userId)) {
        debug(`[onebot] ${parsed.chatKey} not handled; LLM fallback is not allowed for this chat or sender`)
        if (outcome.error !== undefined) await sendHandlerErrorNotice(parsed, connection)
        return
      }
      logger.info(`[onebot] ${parsed.chatKey} falling back to DSH session (${outcome.reason})`)
      await runFallback(parsed, connection, outcome, currentSeq)
    })
  }

  async function start() {
    try {
      await prepareWorkspace(config, logger)
    } catch (error) {
      noteError('workspace', error)
      logger.error(`[onebot] workspace preparation failed: ${error?.stack ?? error}`)
    }
    if (disposed) return
    try {
      const snapshot = await engine.load()
      for (const error of snapshot.errors) {
        logger.warn(`[onebot] handler load error in ${error.file}: ${error.message}`)
      }
      if (snapshot.handlers.length > 0) logger.info(`[onebot] loaded ${snapshot.handlers.length} handler(s) from ${config.handlersDir}`)
    } catch (error) {
      logger.warn(`[onebot] initial handler scan failed: ${error?.message ?? error}`)
    }
    if (disposed) return
    registerGlobalTools()
    try {
      await scheduler.start()
    } catch (error) {
      noteError('scheduler-start', error)
      logger.warn(`[onebot] failed to start schedule manager: ${error?.message ?? error}`)
    }
    if (disposed) return
    try {
      await transport.start()
    } catch (error) {
      noteError('transport-start', error)
      logger.error(`[onebot] failed to start the OneBot transport: ${error?.stack ?? error}`)
    }
  }

  async function stop() {
    if (disposed) return
    disposed = true
    scheduler.stop()
    for (const dispose of globalToolDisposers.splice(0)) {
      try { dispose?.() } catch {}
    }
    globalToolsActive = false
    approvals.dispose()
    brain.dispose()
    queues.clear()
    const tasks = []
    try {
      tasks.push(Promise.resolve(transport.stop()))
    } catch (error) {
      logger.warn(`[onebot] transport stop failed: ${error?.message ?? error}`)
    }
    try {
      tasks.push(engine.dispose())
    } catch (error) {
      logger.warn(`[onebot] handler dispose failed: ${error?.message ?? error}`)
    }
    await Promise.allSettled(tasks)
  }

  function updateConfig(nextConfig) {
    if (disposed) return
    config = nextConfig
    brain.setConfig(nextConfig)
    history.setLimit(nextConfig.historyLimit)
    scheduler.setTimeZone(nextConfig.timeZone)
    approvals.updateOptions({
      ttlMs: nextConfig.approval.ttlMinutes * 60_000,
      grantMs: nextConfig.approval.grantMinutes * 60_000,
    })
  }

  return {
    get config() { return config },
    get lastError() { return lastError },
    get disposed() { return disposed },
    scheduler,
    start,
    stop,
    updateConfig,
    handleEvent,
  }
}
