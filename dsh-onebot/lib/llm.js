/**
 * Bridge between OneBot fallback requests and persistent DSH sessions.
 *
 * Sessions are ordinary DSH sessions owned by the Session controller: they
 * survive plugin reloads, appear normally in the Workspace UI, and carry the
 * full agent toolchain (including file edits in the bot workspace). This module
 * only resolves/creates the session, ensures the configured write policy, sends
 * one user turn, and correlates its committed assistant answer.
 */

import { createHash, randomUUID } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { textOfContent } from './onebot.js'
import {
  ONEBOT_CALL_ACTION_TOOL,
  ONEBOT_SCHEDULE_CREATE_TOOL,
  ONEBOT_SCHEDULE_DELETE_TOOL,
  ONEBOT_SCHEDULE_TOGGLE_TOOL,
  SAFE_ONEBOT_TOOLS,
  isReadOnlyOneBotAction,
} from './tools.js'

const SANDBOX_RANK = { 'read-only': 0, 'workspace-write': 1, 'danger-full-access': 2 }
export const ADMIN_APPROVAL_TOOL = 'onebot_admin_approval'

// Read-only and UI-only tools that remain available while a non-admin request
// waits for approval. Anything not listed here is considered state-changing and
// is denied by the per-agent guard until approval is granted. Unknown extension
// tools are deliberately denied by default.
const SAFE_TOOL_NAMES = new Set([
  ADMIN_APPROVAL_TOOL,
  ...SAFE_ONEBOT_TOOLS,
  'ask_user_question',
  'cordis_inspect',
  'get_goal',
  'glob',
  'grep',
  'job_list',
  'job_output',
  'list_agents',
  'list_subagent_models',
  'load_workspace_dependencies',
  'plugin_market',
  'present',
  'read',
  'read_image',
  'schedule_list',
  'schedule_view',
  'skill',
  'todo_write',
  'wait_agent',
  'web_fetch',
  'web_search',
])

class Semaphore {
  constructor(max) {
    this.max = max
    this.active = 0
    this.queue = []
  }

  async acquire() {
    if (this.active < this.max) {
      this.active += 1
      return
    }
    await new Promise((resolve) => this.queue.push(resolve))
  }

  release() {
    this.active -= 1
    this.#pump()
  }

  setMax(max) {
    this.max = Math.max(1, max)
    this.#pump()
  }

  #pump() {
    while (this.active < this.max && this.queue.length > 0) {
      this.active += 1
      const next = this.queue.shift()
      next()
    }
  }
}

function messageText(message) {
  return textOfContent(message?.content)
}

export class SessionBrain {
  /**
   * @param {object} options brain options.
   * @param {any} options.ctx Cordis plugin context.
   * @param {any} options.config normalized config.
   * @param {any} options.logger Cordis logger.
   */
  constructor({ ctx, config, logger, extraTools = [], hasGlobalTools = () => false }) {
    this.ctx = ctx
    this.config = config
    this.logger = logger
    this.extraTools = extraTools
    this.hasGlobalTools = hasGlobalTools
    this.waiters = new Map()
    this.ensuring = new Map()
    this.gate = new Semaphore(config.llm.maxConcurrency)
    this.disposed = false
    this.warned = new Set()
    this.listeners = []
    this.requestContexts = new Map()
    this.approvalTools = new Map()

    this.listeners.push(
      ctx.on('session/event', (session, event) => this.#onSessionEvent(session, event)),
      ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => this.#onInboxClaimed(agent, message, turn)),
      ctx.on('agent/inbox/discarded', ({ agent, message }) => this.#onInboxDiscarded(agent, message)),
      ctx.on('agent/disposed', ({ agent }) => this.#onAgentDisposed(agent)),
    )
  }

  /**
   * Apply changed settings without replacing the session bridge. The gate size
   * and every later session lookup/configuration read from the new config.
   * @param {any} nextConfig normalized config.
   */
  setConfig(nextConfig) {
    this.config = nextConfig
    this.gate.setMax(nextConfig.llm.maxConcurrency)
  }

  /**
   * Deterministic DSH session id for a chat (or for the whole bot in bot mode).
   * @param {string} chatKey canonical OneBot chat key.
   * @param {string} selfId bot account id.
   */
  sessionIdFor(chatKey, selfId) {
    const scope = this.config.sessionMode === 'bot' ? 'bot' : chatKey
    const parts = ['dsh-onebot/v1', this.config.workspace, this.config.sessionMode, selfId ?? '', scope]
    if (this.config.llm.agentPreset !== undefined) parts.push(`agentPreset=${this.config.llm.agentPreset}`)
    const hash = createHash('sha256')
      .update(parts.join('\n'))
      .digest('hex')
      .slice(0, 24)
    return `onebot-${hash}`
  }

  #warnOnce(key, message) {
    if (this.warned.has(key)) return
    this.warned.add(key)
    this.logger.warn(message)
  }

  /**
   * Read the active QQ message context for an Agent (if this turn was triggered by a QQ message).
   * @param {any} agent live DSH agent.
   */
  getRequestContext(agent) {
    if (agent !== undefined && agent !== null) return this.requestContexts.get(agent)
    if (this.requestContexts.size === 1) return this.requestContexts.values().next().value
    return undefined
  }

  /**
   * Send one turn to a DSH session and resolve when the turn completes.
   * @param {{ sessionId: string, prompt: string, title?: string, approvalContext?: any, requestContext?: any }} request request to run.
   * @returns {Promise<{ text: string, sessionId: string }>}
   */
  async ask({ sessionId, prompt, title, approvalContext, requestContext }) {
    await this.gate.acquire()
    try {
      if (this.disposed) throw new Error('onebot plugin was disposed')
      const { agent, created } = await this.#ensureAgent(sessionId, title)
      if (created) this.logger.info(`[onebot] created DSH session "${sessionId}" in ${this.config.workspace}`)
      this.#ensureApprovalSupport(agent)
      if (requestContext !== undefined || approvalContext !== undefined) {
        const merged = requestContext ?? {}
        if (approvalContext !== undefined) {
          Object.assign(merged, approvalContext, { approved: approvalContext.approved === true })
        }
        this.requestContexts.set(agent, merged)
      } else {
        this.requestContexts.delete(agent)
      }
      try {
        const text = await this.#runTurn(agent, prompt)
        return { text, sessionId }
      } finally {
        this.requestContexts.delete(agent)
      }
    } finally {
      this.gate.release()
    }
  }

  async #ensureAgent(sessionId, title) {
    const live = this.ctx.agents.get(sessionId)
    if (live !== undefined) {
      await this.#configureAgent(live)
      return { agent: live, created: false }
    }
    let pending = this.ensuring.get(sessionId)
    if (pending === undefined) {
      pending = this.#resolveOrCreate(sessionId, title).finally(() => { this.ensuring.delete(sessionId) })
      this.ensuring.set(sessionId, pending)
    }
    return pending
  }

  async #resolveOrCreate(sessionId, title) {
    const controller = this.ctx.sessionController
    let agent
    let created = false

    let resolved
    try {
      resolved = await controller.resolveAgent(sessionId)
    } catch (error) {
      throw new Error(`无法激活 DSH 会话 "${sessionId}": ${error?.message ?? error}`, { cause: error })
    }
    if (resolved !== null && typeof resolved === 'object' && 'agent' in resolved) {
      agent = resolved.agent
    } else {
      const failure = resolved?.error
      if (failure?.code !== 'session/not-found') {
        throw new Error(`无法激活 DSH 会话 "${sessionId}": ${failure?.message ?? '未知错误'} (${failure?.code ?? 'no-code'})`)
      }
      const request = { sessionId, cwd: this.config.workspace }
      if (this.config.llm.agentPreset !== undefined) request.agentPreset = this.config.llm.agentPreset
      let result
      try {
        // The sessionController service exposes its Remote-style `create`
        // entry point (not the internal ApiSessionAgentController method).
        result = await controller.create(request)
      } catch (error) {
        throw new Error(`无法创建 DSH 会话 "${sessionId}": ${error?.message ?? error}`, { cause: error })
      }
      const createdId = result?.sessionId ?? sessionId
      agent = this.ctx.agents.get(createdId)
      if (agent === undefined) {
        const resolvedAgain = await controller.resolveAgent(createdId)
        if (resolvedAgain !== null && typeof resolvedAgain === 'object' && 'agent' in resolvedAgain) {
          agent = resolvedAgain.agent
        } else {
          throw new Error(`DSH 会话 "${createdId}" 创建后无法激活: ${resolvedAgain?.error?.message ?? '未知错误'}`)
        }
      }
      created = true
    }

    await this.#configureAgent(agent)
    if (created && typeof title === 'string' && title !== '') this.#setTitle(agent, title)
    return { agent, created }
  }

  async #configureAgent(agent) {
    const session = agent.session
    const desiredPreset = this.config.llm.permissionPreset
    const permissionPresets = this.ctx.get('permissionPresets')
    const sandboxPolicy = this.ctx.get('sandboxPolicy')

    if (desiredPreset !== null && permissionPresets !== undefined) {
      try {
        const spec = permissionPresets.resolve?.(desiredPreset)
        const currentMode = sandboxPolicy?.resolve?.({ session })?.mode
        const wanted = spec?.sandbox
        if (wanted !== undefined && currentMode !== undefined) {
          if ((SANDBOX_RANK[currentMode] ?? 0) < (SANDBOX_RANK[wanted] ?? 0)) {
            permissionPresets.set(session, desiredPreset)
          }
        } else if (sandboxPolicy === undefined) {
          this.#warnOnce('sandboxPolicy', '[onebot] sandboxPolicy service is unavailable; cannot verify the bot session sandbox mode')
        }
      } catch (error) {
        this.#warnOnce(
          `permissionPreset:${desiredPreset}`,
          `[onebot] cannot apply permission preset "${desiredPreset}": ${error?.message ?? error}`,
        )
      }
    } else if (desiredPreset !== null && permissionPresets === undefined) {
      this.#warnOnce('permissionPresets', '[onebot] permissionPresets service is unavailable; bot sessions use the deployment default sandbox mode')
    }

    const approval = this.ctx.get('approval')
    if (approval !== undefined) {
      if (approval.overrideOf?.(session) !== this.config.llm.approvalPolicy) {
        try {
          approval.setPolicy(agent, this.config.llm.approvalPolicy)
        } catch (error) {
          this.#warnOnce('approvalPolicy', `[onebot] cannot set the approval policy: ${error?.message ?? error}`)
        }
      }
    }

    const { provider, model, reasoningEffort } = this.config.llm
    try {
      if (provider !== undefined && model !== undefined) {
        agent.model.select({
          provider,
          model,
          ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        })
      } else if (reasoningEffort !== undefined) {
        const current = agent.model.current()
        if (current !== undefined) {
          agent.model.select({
            provider: current.provider,
            model: current.model,
            reasoningEffort,
          })
        }
      }
    } catch (error) {
      this.#warnOnce('modelSelection', `[onebot] cannot apply the configured model selection: ${error?.message ?? error}`)
    }
  }

  #onAgentDisposed(agent) {
    this.requestContexts.delete(agent)
    const cleanup = this.approvalTools.get(agent)
    this.approvalTools.delete(agent)
    if (cleanup !== undefined) {
      try { cleanup() } catch {}
    }
  }

  #ensureApprovalSupport(agent) {
    if (this.approvalTools.has(agent)) return
    const agentCtx = agent.ctx
    const tools = agentCtx?.tools
    if (tools === undefined || typeof tools.register !== 'function' || typeof tools.guard !== 'function') {
      this.#warnOnce('approvalTools', '[onebot] Agent tools service is unavailable; the admin approval tool is not registered for this bot session')
      return
    }
    const brain = this
    const removeTools = []
    let removeGuard
    try {
      const definition = defineTool({
        name: ADMIN_APPROVAL_TOOL,
        description: 'Submit an async approval request to the OneBot bot administrators (configured QQ admins) for a risky operation requested by a non-admin QQ user. If the user is already an admin or has an active temporary trust grant, returns approved=true immediately. Otherwise notifies the admins and returns status="pending" immediately without blocking: do NOT call restricted tools in this turn; end the turn cleanly (the plugin already notified the chat with the approval code), and once an admin approves, the runtime will automatically resume this session with approval pre-granted.',
        parameters: {
          summary: {
            type: 'string',
            required: true,
            description: 'Short description of what the user asked for and what you plan to change or run; this text is sent to the admins for review.',
          },
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              approved: { type: 'boolean' },
              status: { type: 'string', enum: ['approved', 'pending', 'denied', 'timeout', 'unavailable'] },
              code: { type: 'string' },
              detail: { type: 'string' },
            },
            additionalProperties: false,
          },
          render: (_args, result) => [{
            type: 'text',
            text: result.approved
              ? `管理员已同意（approved=true, status=${result.status}）：${result.detail}`
              : result.status === 'pending'
                ? `已提交异步审批（approved=false, status=pending${result.code ? `, code=#${result.code}` : ''}）：${result.detail} 请直接结束本回合，不要继续调用受限工具；管理员同意后会自动唤醒本会话继续执行。`
                : `未获管理员同意（approved=false, status=${result.status}）：${result.detail}`,
          }],
        },
        isConcurrencySafe: () => false,
        async execute(args, exec) {
          if (brain.config?.approval?.mode === 'off') {
            return { approved: true, status: 'approved', detail: '当前已关闭非管理员审批限制。' }
          }
          const context = brain.requestContexts.get(agent)
          if (context === undefined) {
            return { approved: false, status: 'unavailable', detail: '当前没有活动的 QQ 消息上下文，无法请求管理员确认。' }
          }
          if (context.isAdmin === true) {
            return { approved: true, status: 'approved', detail: '消息来自管理员，不需要额外确认。' }
          }
          if (context.approved === true) {
            return { approved: true, status: 'approved', detail: '这次请求已获得管理员授权，可以直接继续执行。' }
          }
          if (typeof context.requestApproval !== 'function') {
            return { approved: false, status: 'unavailable', detail: '当前上下文无法请求管理员确认。' }
          }
          const summary = typeof args?.summary === 'string' ? args.summary.trim() : ''
          if (summary === '') {
            return { approved: false, status: 'unavailable', detail: '请求说明不能为空。' }
          }
          let result
          try {
            result = await context.requestApproval(summary, exec?.signal)
          } catch (error) {
            return { approved: false, status: 'unavailable', detail: `请求管理员确认失败：${error?.message ?? error}` }
          }
          const approved = result?.approved === true
          if (approved) context.approved = true
          const status = ['approved', 'pending', 'denied', 'timeout', 'unavailable'].includes(result?.status)
            ? result.status
            : (approved ? 'approved' : 'unavailable')
          const out = {
            approved,
            status,
            detail: typeof result?.detail === 'string' ? result.detail : '',
          }
          if (typeof result?.code === 'string' && result.code !== '') out.code = result.code
          return out
        },
      })
      removeTools.push(tools.register(definition))
      if (!this.hasGlobalTools() && Array.isArray(this.extraTools) && this.extraTools.length > 0) {
        for (const extra of this.extraTools) {
          removeTools.push(tools.register(extra))
        }
      }
      removeGuard = tools.guard((exec) => {
        if (exec?.agent !== undefined && exec.agent !== agent) return undefined
        const mode = brain.config?.approval?.mode ?? 'standard'
        if (mode === 'off') return undefined
        const context = brain.requestContexts.get(agent)
        if (context === undefined || context.isAdmin === true || context.approved === true) return undefined
        if (SAFE_TOOL_NAMES.has(exec?.name)) return undefined
        if (mode === 'standard') {
          if (exec?.name === ONEBOT_CALL_ACTION_TOOL && isReadOnlyOneBotAction(exec?.args?.action)) {
            return undefined
          }
          if (
            exec?.name === ONEBOT_SCHEDULE_CREATE_TOOL
            || exec?.name === ONEBOT_SCHEDULE_DELETE_TOOL
            || exec?.name === ONEBOT_SCHEDULE_TOGGLE_TOOL
          ) {
            return undefined
          }
        }
        const name = typeof exec?.name === 'string' ? exec.name : 'unknown'
        return {
          reason: `这条消息来自非管理员；使用工具 "${name}" 需要管理员先同意。请先调用 ${ADMIN_APPROVAL_TOOL} 提交异步审批；如果返回 pending，直接结束本回合等待管理员同意后自动继续。`,
          info: { name: 'OneBotApprovalRequired', code: 'ONEBOT_APPROVAL_REQUIRED' },
        }
      })
    } catch (error) {
      try { removeGuard?.() } catch {}
      for (const remove of removeTools) {
        try { remove?.() } catch {}
      }
      this.#warnOnce('approvalTools', `[onebot] cannot register the admin approval tool: ${error?.message ?? error}`)
      return
    }
    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      try { removeGuard?.() } catch {}
      for (const remove of removeTools) {
        try { remove?.() } catch {}
      }
    }
    this.approvalTools.set(agent, cleanup)
    if (typeof agentCtx?.effect === 'function') {
      try {
        agentCtx.effect(() => cleanup, 'dsh-onebot: admin approval tool')
      } catch (error) {
        this.#warnOnce('approvalToolsEffect', `[onebot] cannot attach the approval tool lifecycle: ${error?.message ?? error}`)
      }
    }
  }

  #setTitle(agent, title) {
    const titles = this.ctx.get('sessionTitle')
    if (titles === undefined || typeof titles.rename !== 'function') return
    try {
      titles.rename(agent.session, title)
    } catch (error) {
      this.logger.debug?.(`[onebot] session title was not set: ${error?.message ?? error}`)
    }
  }

  #waitersFor(sessionId) {
    let set = this.waiters.get(sessionId)
    if (set === undefined) {
      set = new Set()
      this.waiters.set(sessionId, set)
    }
    return set
  }

  #onInboxClaimed(agent, message, turn) {
    const set = this.waiters.get(agent.session.id)
    if (set === undefined) return
    for (const waiter of set) {
      if (waiter.messageId === message.id) waiter.claimedTurn = turn
    }
  }

  #onInboxDiscarded(agent, message) {
    const set = this.waiters.get(agent.session.id)
    if (set === undefined) return
    for (const waiter of [...set]) {
      if (waiter.messageId === message.id) this.#reject(waiter, new Error('DSH 会话丢弃了这条待处理消息'))
    }
  }

  #onSessionEvent(session, event) {
    const set = this.waiters.get(session.id)
    if (set === undefined || set.size === 0) return
    for (const waiter of [...set]) {
      if (waiter.done) continue
      if (event.type === 'agent/inbox/spliced') continue
      if (event.type === 'user/message') {
        if (!waiter.started && event.data?.id === waiter.messageId) {
          waiter.started = true
          if (waiter.claimedTurn !== undefined) {
            waiter.turn = waiter.claimedTurn
          } else {
            try {
              waiter.turn = this.ctx.agents.turnBoundaryOf(session).lastTurn
            } catch {
              waiter.turn = undefined
            }
          }
        }
      } else if (event.type === 'assistant/message') {
        if (!waiter.started) continue
        if (waiter.turn !== undefined && event.data?.turn !== waiter.turn) continue
        if (waiter.turn === undefined) waiter.turn = event.data?.turn
        waiter.lastText = messageText(event.data?.message)
      } else if (event.type === 'turn/end') {
        if (waiter.started) {
          if (waiter.turn !== undefined && event.data?.turn !== waiter.turn) continue
        } else if (waiter.claimedTurn === undefined || waiter.claimedTurn !== event.data?.turn) {
          // A turn that ended without ever claiming our message is unrelated.
          continue
        } else {
          this.#reject(waiter, new Error('DSH 会话没有进入模型步骤就结束了这个回合'))
          continue
        }
        this.#resolve(waiter, { text: waiter.lastText, reason: event.data?.reason })
      }
    }
  }

  #cleanup(waiter) {
    if (waiter.timer !== undefined) {
      clearTimeout(waiter.timer)
      waiter.timer = undefined
    }
    const set = this.waiters.get(waiter.sessionId)
    if (set !== undefined) {
      set.delete(waiter)
      if (set.size === 0) this.waiters.delete(waiter.sessionId)
    }
  }

  #resolve(waiter, result) {
    if (waiter.done) return
    waiter.done = true
    this.#cleanup(waiter)
    waiter.resolve(result)
  }

  #reject(waiter, error) {
    if (waiter.done) return
    waiter.done = true
    this.#cleanup(waiter)
    waiter.reject(error)
  }

  #runTurn(agent, prompt) {
    if (this.disposed) return Promise.reject(new Error('onebot plugin was disposed'))
    if (this.ctx.agents.get(agent.id) !== agent) {
      return Promise.reject(new Error('DSH 会话已不在运行中'))
    }
    const sessionId = agent.session.id
    const message = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: prompt }],
      source: { kind: 'user' },
    }
    const timeoutMs = this.config.llm.timeoutMs
    return new Promise((resolve, reject) => {
      const waiter = {
        sessionId,
        messageId: message.id,
        started: false,
        claimedTurn: undefined,
        turn: undefined,
        lastText: '',
        done: false,
        timer: undefined,
        resolve,
        reject,
      }
      waiter.timer = setTimeout(() => {
        this.#reject(waiter, new Error(`等待 DSH 会话回复超时（${Math.round(timeoutMs / 1000)} 秒）`))
        if (this.config.llm.cancelOnTimeout) this.#cancelTurn(sessionId)
      }, timeoutMs)
      this.#waitersFor(sessionId).add(waiter)
      try {
        agent.followup(message)
      } catch (error) {
        this.#reject(waiter, error instanceof Error ? error : new Error(String(error)))
      }
    }).then((result) => {
      const reason = result.reason
      if (reason?.kind === 'error') {
        throw new Error(`DSH 会话回合失败：${reason.error?.message ?? '未知模型错误'}`)
      }
      if ((reason?.kind === 'aborted' || reason?.kind === 'interrupted') && result.text.trim() === '') {
        throw new Error(`DSH 会话回合被中止 (${reason.kind})`)
      }
      return result.text
    })
  }

  #cancelTurn(sessionId) {
    const controller = this.ctx.sessionController
    if (typeof controller?.cancel !== 'function') return
    try {
      const result = controller.cancel({ sessionId })
      if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
        result.catch((error) => {
          this.logger.warn(`[onebot] could not cancel timed-out session "${sessionId}": ${error?.message ?? error}`)
        })
      }
    } catch (error) {
      this.logger.warn(`[onebot] could not cancel timed-out session "${sessionId}": ${error?.message ?? error}`)
    }
  }

  /**
   * Reject pending chat requests on plugin teardown. Running agent turns are
   * left to the Session controller so they can still finish and persist.
   * @param {Error} reason teardown reason.
   */
  dispose(reason = new Error('onebot plugin was disposed')) {
    if (this.disposed) return
    this.disposed = true
    for (const dispose of this.listeners.splice(0)) {
      if (typeof dispose === 'function') dispose()
    }
    for (const set of [...this.waiters.values()]) {
      for (const waiter of [...set]) this.#reject(waiter, reason)
    }
    this.waiters.clear()
    for (const cleanup of [...this.approvalTools.values()]) {
      try { cleanup() } catch {}
    }
    this.approvalTools.clear()
    this.requestContexts.clear()
  }
}
