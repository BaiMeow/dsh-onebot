/**
 * OneBot settings page, browser half.
 *
 * Registers a `settings.section` entry while the Host serves the `onebot`
 * settings namespace. The page stages edits over the shared ConfigForm and
 * saves them atomically through `ctx.configForms`; every edited field is
 * volatile, so the Host side applies behavior changes in place and restarts
 * only its connection/workspace runtime when those structural fields change.
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-onebot',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const useEffect = React.useEffect
    const useState = React.useState

    const NS = 'onebot.settings'
    const ENTRY_ID = 'onebot'

    const zh = {
      title: 'OneBot 自编程机器人',
      desc: '连接 OneBot v11，让代码处理器和可修改工作区的 DSH 会话自动处理消息。白名单和行为设置保存后实时生效；连接或工作区变更会重启 OneBot 运行时。',
      nav: 'OneBot 机器人',
      loading: '正在读取配置…',
      unavailable: '当前 DSH 宿主没有提供 OneBot 设置命名空间。请确认插件已启用。',
      readonly: '当前设置文档是只读的，无法保存修改。',
      save: '保存',
      discard: '放弃修改',
      saving: '保存中…',
      saved: '已保存，配置已生效。',
      unsaved: '有未保存的修改',
      saveRejected: 'DSH 拒绝了保存：配置校验未通过，或配置已被并发修改。',
      saveFailed: '保存失败',
      fixErrors: '请先修正标出的错误。',
      optional: '留空使用默认值',
      listPlaceholder: '用逗号或换行分隔',
      secretPlaceholder: '留空保持现有 token 不变',
      invalidNumber: '请输入范围内的整数。',
      invalidTimeZone: '请输入有效的 IANA 时区，例如 Asia/Shanghai。',
      invalidChatKey: '格式应为 private:<QQ>、group:<群号> 或 *。',
      invalidOrigin: '请输入 http(s) 来源，或 *。',
      pairError: 'Provider 和模型 ID 需同时填写，或同时留空。',
      secConnection: '连接',
      secAccess: '访问控制',
      secFallback: 'DSH 会话后备',
      secBehavior: '消息行为',
      secWorkspace: '工作区',
      secAdvanced: '高级',
      mode: '连接方式',
      modeHint: '反向：OneBot 主动连接 DSH；正向：DSH 连接 OneBot 的 WebSocket 服务。',
      modeReverse: '反向 WebSocket（推荐）',
      modeForward: '正向 WebSocket',
      host: '监听地址',
      hostHint: '反向 WS 的监听地址。非回环地址需要配置 access token。',
      port: '监听端口',
      portHint: '1–65535。',
      path: '监听路径',
      pathHint: 'OneBot 反向 WS 的 URL 路径，默认 /。',
      url: 'OneBot 地址',
      urlHint: '正向 WS 地址，例如 ws://127.0.0.1:3001。',
      origins: '允许的浏览器 Origin',
      originsHint: '逗号或换行分隔。留空时拒绝所有带 Origin 的浏览器连接，防止网页跨站注入事件。',
      allowedChats: '允许的聊天',
      allowedChatsHint: 'private:<QQ> 或 group:<群号>，逗号或换行分隔；留空或 * 表示不限制。',
      admins: '管理员 QQ',
      adminsHint: '处理器中可用 ctx.isAdmin 判断；非管理员触发高风险操作时会向这些 QQ 发送异步审批（支持“同意 1”、引用回复“同意”、/pending、/trust 等指令）。',
      approvalMode: '非管理员审批模式',
      approvalModeHint: 'standard：仅拦截写文件、Shell、跨聊天发送等高风险操作，放行只读 OneBot 查询和当前聊天的定时提醒；strict：拦截所有状态变更工具；off：关闭非管理员审批。',
      approvalModeStandard: 'standard（推荐：仅拦截高风险操作）',
      approvalModeStrict: 'strict（严格：拦截全部状态变更）',
      approvalModeOff: 'off（关闭审批）',
      approvalTtlMinutes: '审批有效期（分钟）',
      approvalTtlMinutesHint: '待审批请求保留多久后自动过期（1–1440，默认 30 分钟）。审批期间不会阻塞聊天队列，管理员随时同意后自动继续执行。',
      approvalGrantMinutes: '同意后自动临时授权（分钟）',
      approvalGrantMinutesHint: '管理员同意请求后，自动给予该用户在当前聊天的免审批时长（0–1440，默认 15 分钟；0 表示仅放行本次）。',
      llmChats: '可触发后备的聊天',
      llmChatsHint: '留空时继承上面的“允许的聊天”。',
      llmUsers: '可触发后备的 QQ',
      llmUsersHint: '允许触发 DSH 后备的发送者 QQ。留空或 * 表示允许所有发送者；非管理员触发的危险操作仍会由管理员 QQ 确认。',
      llmEnabled: '启用 DSH 会话后备',
      provider: '模型 Provider',
      providerHint: '与模型 ID 同时填写或同时留空；留空使用 DSH 默认模型。',
      model: '模型 ID',
      reasoningEffort: '推理强度',
      reasoningEffortHint: '留空使用模型默认值。',
      agentPreset: 'Agent 预设',
      agentPresetHint: '留空使用默认 preset；修改后会启用新的机器人会话。',
      timeoutMs: '回复超时（毫秒）',
      maxConcurrency: '最大并发后备请求',
      cancelOnTimeout: '超时后取消回合',
      permissionPreset: '权限预设',
      permissionPresetHint: '机器人会话至少需要该沙箱级别；留空不强制。',
      approvalPolicy: '审批策略',
      approvalNever: 'never（无人值守，自动拒绝需要审批的操作）',
      approvalAsk: 'ask（询问已连接的网页）',
      fallbackErrorMessage: '后备失败提示',
      emptyReplyMessage: '空回答提示',
      sessionMode: '会话模式',
      sessionModeHint: 'chat：每个聊天一个持久 DSH 会话；bot：整个机器人共用一个会话。',
      sessionChat: '每个聊天一个会话',
      sessionBot: '整个机器人共用一个会话',
      groupRequireAt: '群聊需要 @ 机器人',
      quoteReply: '群聊回复时引用原消息',
      quoteReplyHint: '仅群聊生效，私聊始终不引用。部分 OneBot 实现会显示“原消息已过期”，所以默认关闭。群聊回复时 @ 发送者由下一个选项控制。',
      mentionInGroup: '群聊回复时 @ 发送者',
      maxMessageChars: '单条消息最大字符数',
      historyLimit: '保留最近消息数',
      timeZone: '时区',
      timeZoneHint: 'IANA 时区，例如 Asia/Shanghai。',
      workspace: '工作区',
      workspaceHint: '处理器和 DSH 会话的 cwd。修改会重启连接运行时。',
      handlersDir: '处理器目录',
      handlersDirHint: '相对工作区，必须位于工作区内。',
      dataFile: '状态文件',
      dataFileHint: 'ctx.state 的 JSON 文件，位于工作区内。',
      accessTokenEnv: 'Access token 环境变量',
      accessTokenEnvHint: '环境变量名，例如 ONEBOT_ACCESS_TOKEN。优先于明文 token；未设置任何 token 时 WS 默认不校验 token。',
      accessToken: 'Access token（明文，写入专用）',
      accessTokenHint: '留空保持现有 token 不变。明文只写入配置，不会回传浏览器。',
      actionTimeoutMs: 'OneBot 动作超时（毫秒）',
      heartbeatMs: 'WebSocket 心跳间隔（毫秒）',
    }

    const en = {
      title: 'OneBot self-programming bot',
      desc: 'Connect OneBot v11 and route chats through code handlers or a fallback DSH session. Allowlist and behavior changes apply live; connection or workspace changes restart the OneBot runtime.',
      nav: 'OneBot bot',
      loading: 'Loading configuration…',
      unavailable: 'OneBot settings are not currently served by this DSH Host. Make sure the plugin is enabled.',
      readonly: 'This settings document is read-only, so changes cannot be saved.',
      save: 'Save',
      discard: 'Discard',
      saving: 'Saving…',
      saved: 'Saved. Settings are applied.',
      unsaved: 'Unsaved changes',
      saveRejected: 'DSH rejected the save (validation failed or the configuration changed).',
      saveFailed: 'Save failed',
      fixErrors: 'Fix the marked fields before saving.',
      optional: 'Leave empty for default',
      listPlaceholder: 'Comma or newline separated',
      secretPlaceholder: 'Leave empty to keep the current token',
      invalidNumber: 'Enter an integer in the allowed range.',
      invalidTimeZone: 'Enter a valid IANA time zone, for example Asia/Shanghai.',
      invalidChatKey: 'Use private:<QQ>, group:<id>, or *.',
      invalidOrigin: 'Use an http(s) origin or *.',
      pairError: 'Set both provider and model, or leave both empty.',
      secConnection: 'Connection',
      secAccess: 'Access control',
      secFallback: 'DSH session fallback',
      secBehavior: 'Message behavior',
      secWorkspace: 'Workspace',
      secAdvanced: 'Advanced',
      mode: 'Connection mode',
      modeHint: 'Reverse: OneBot connects to DSH. Forward: DSH connects to OneBot WebSocket server.',
      modeReverse: 'Reverse WebSocket (recommended)',
      modeForward: 'Forward WebSocket',
      host: 'Listen host',
      hostHint: 'Reverse WebSocket listen host. A non-loopback host requires an access token.',
      port: 'Listen port',
      portHint: '1–65535.',
      path: 'Listen path',
      pathHint: 'URL path of the reverse WebSocket, default /.',
      url: 'OneBot URL',
      urlHint: 'Forward WebSocket URL, for example ws://127.0.0.1:3001.',
      origins: 'Allowed browser origins',
      originsHint: 'Comma or newline separated. Empty rejects every browser connection that sends an Origin header.',
      allowedChats: 'Allowed chats',
      allowedChatsHint: 'private:<QQ> or group:<id>, comma or newline separated; empty or * allows all.',
      admins: 'Admin QQ ids',
      adminsHint: 'Handlers can check ctx.isAdmin. Non-admin risky operations queue an async approval request to these QQ ids (supports "同意 1", quote-replying, /pending, /trust, etc.).',
      approvalMode: 'Non-admin approval mode',
      approvalModeHint: 'standard: gate file edits, shell, cross-chat sends, and mutating actions while allowing read-only OneBot queries and same-chat schedules; strict: gate all state-changing tools; off: disable approval.',
      approvalModeStandard: 'standard (recommended: high-risk ops only)',
      approvalModeStrict: 'strict (all state-changing tools)',
      approvalModeOff: 'off (disabled)',
      approvalTtlMinutes: 'Approval validity (minutes)',
      approvalTtlMinutesHint: 'How long a pending approval stays valid (1–1440, default 30). Chats are not blocked while waiting, and approved requests resume automatically.',
      approvalGrantMinutes: 'Auto temporary trust after approval (minutes)',
      approvalGrantMinutesHint: 'Minutes to trust the requester in the same chat after an approval (0–1440, default 15; 0 means one-shot only).',
      llmChats: 'Chats allowed to trigger fallback',
      llmChatsHint: 'Empty inherits Allowed chats.',
      llmUsers: 'QQ ids allowed to trigger fallback',
      llmUsersHint: 'Sender QQ ids allowed to trigger the fallback. Empty or * allows every sender; risky operations from non-admins still require approval from the admin QQ ids.',
      llmEnabled: 'Enable DSH session fallback',
      provider: 'Model provider',
      providerHint: 'Set together with Model id or leave both empty to use the DSH default model.',
      model: 'Model id',
      reasoningEffort: 'Reasoning effort',
      reasoningEffortHint: 'Leave empty for the model default.',
      agentPreset: 'Agent preset',
      agentPresetHint: 'Empty uses the default preset. Changing it starts a new bot session.',
      timeoutMs: 'Reply timeout (ms)',
      maxConcurrency: 'Max concurrent fallbacks',
      cancelOnTimeout: 'Cancel turn on timeout',
      permissionPreset: 'Permission preset',
      permissionPresetHint: 'Bot sessions are raised to at least this sandbox preset; empty disables enforcement.',
      approvalPolicy: 'Approval policy',
      approvalNever: 'never (unattended; reject approval-gated actions)',
      approvalAsk: 'ask (prompt the connected web client)',
      fallbackErrorMessage: 'Fallback failure message',
      emptyReplyMessage: 'Empty reply message',
      sessionMode: 'Session mode',
      sessionModeHint: 'chat: one persistent DSH session per chat; bot: one shared session for the whole bot.',
      sessionChat: 'One session per chat',
      sessionBot: 'One session per bot',
      groupRequireAt: 'Require @ in group chats',
      quoteReply: 'Quote the triggering message in groups',
      quoteReplyHint: 'Applies to group chats only; private replies are never quoted. Some OneBot implementations show the quote as an expired message, so this is off by default. The next option controls @ in groups.',
      mentionInGroup: 'Mention the sender in groups',
      maxMessageChars: 'Max characters per message',
      historyLimit: 'Recent messages kept',
      timeZone: 'Time zone',
      timeZoneHint: 'IANA time zone, for example Asia/Shanghai.',
      workspace: 'Workspace',
      workspaceHint: 'Handler root and cwd for the DSH session. Changing it restarts the connection runtime.',
      handlersDir: 'Handler directory',
      handlersDirHint: 'Relative to the workspace and must stay inside it.',
      dataFile: 'State file',
      dataFileHint: 'JSON file for ctx.state, inside the workspace.',
      accessTokenEnv: 'Access token env var',
      accessTokenEnvHint: 'Environment variable name, for example ONEBOT_ACCESS_TOKEN. Preferred over a plaintext token; when no token is set, WS connections are not authenticated.',
      accessToken: 'Access token (plaintext, write-only)',
      accessTokenHint: 'Leave empty to keep the current token. The value is written to configuration and never sent back to the browser.',
      actionTimeoutMs: 'OneBot action timeout (ms)',
      heartbeatMs: 'WebSocket heartbeat interval (ms)',
    }

    const FIELDS = [
      { key: 'onebot.mode', path: ['onebot', 'mode'], type: 'select', label: 'mode', hint: 'modeHint', fallback: 'reverse', options: [['reverse', 'modeReverse'], ['forward', 'modeForward']] },
      { key: 'onebot.host', path: ['onebot', 'host'], type: 'text', label: 'host', hint: 'hostHint', fallback: '127.0.0.1', showWhen: { key: 'onebot.mode', equals: 'reverse' } },
      { key: 'onebot.port', path: ['onebot', 'port'], type: 'number', label: 'port', hint: 'portHint', fallback: 8765, min: 1, max: 65535, showWhen: { key: 'onebot.mode', equals: 'reverse' } },
      { key: 'onebot.path', path: ['onebot', 'path'], type: 'text', label: 'path', hint: 'pathHint', fallback: '/', showWhen: { key: 'onebot.mode', equals: 'reverse' } },
      { key: 'onebot.url', path: ['onebot', 'url'], type: 'text', label: 'url', hint: 'urlHint', fallback: 'ws://127.0.0.1:3001', showWhen: { key: 'onebot.mode', equals: 'forward' } },
      { key: 'onebot.allowedOrigins', path: ['onebot', 'allowedOrigins'], type: 'list', label: 'origins', hint: 'originsHint', fallback: [], validate: 'origins' },
      { key: 'allowedChats', path: ['allowedChats'], type: 'list', label: 'allowedChats', hint: 'allowedChatsHint', fallback: [], validate: 'chats' },
      { key: 'admins', path: ['admins'], type: 'list', label: 'admins', hint: 'adminsHint', fallback: [] },
      { key: 'approval.mode', path: ['approval', 'mode'], type: 'select', label: 'approvalMode', hint: 'approvalModeHint', fallback: 'standard', options: [['standard', 'approvalModeStandard'], ['strict', 'approvalModeStrict'], ['off', 'approvalModeOff']] },
      { key: 'approval.ttlMinutes', path: ['approval', 'ttlMinutes'], type: 'number', label: 'approvalTtlMinutes', hint: 'approvalTtlMinutesHint', fallback: 30, min: 1, max: 1440 },
      { key: 'approval.grantMinutes', path: ['approval', 'grantMinutes'], type: 'number', label: 'approvalGrantMinutes', hint: 'approvalGrantMinutesHint', fallback: 15, min: 0, max: 1440 },
      { key: 'llm.allowedChats', path: ['llm', 'allowedChats'], type: 'list', label: 'llmChats', hint: 'llmChatsHint', fallback: [], validate: 'chats' },
      { key: 'llm.allowedUsers', path: ['llm', 'allowedUsers'], type: 'list', label: 'llmUsers', hint: 'llmUsersHint', fallback: [] },
      { key: 'llm.enabled', path: ['llm', 'enabled'], type: 'boolean', label: 'llmEnabled', fallback: true },
      { key: 'llm.provider', path: ['llm', 'provider'], type: 'text', label: 'provider', hint: 'providerHint', fallback: '' },
      { key: 'llm.model', path: ['llm', 'model'], type: 'text', label: 'model', fallback: '' },
      { key: 'llm.reasoningEffort', path: ['llm', 'reasoningEffort'], type: 'text', label: 'reasoningEffort', hint: 'reasoningEffortHint', fallback: '' },
      { key: 'llm.agentPreset', path: ['llm', 'agentPreset'], type: 'text', label: 'agentPreset', hint: 'agentPresetHint', fallback: '' },
      { key: 'llm.timeoutMs', path: ['llm', 'timeoutMs'], type: 'number', label: 'timeoutMs', fallback: 300000, min: 1000, max: 3600000 },
      { key: 'llm.maxConcurrency', path: ['llm', 'maxConcurrency'], type: 'number', label: 'maxConcurrency', fallback: 1, min: 1, max: 16 },
      { key: 'llm.cancelOnTimeout', path: ['llm', 'cancelOnTimeout'], type: 'boolean', label: 'cancelOnTimeout', fallback: true },
      { key: 'llm.permissionPreset', path: ['llm', 'permissionPreset'], type: 'text', label: 'permissionPreset', hint: 'permissionPresetHint', fallback: 'workspace-write' },
      { key: 'llm.approvalPolicy', path: ['llm', 'approvalPolicy'], type: 'select', label: 'approvalPolicy', fallback: 'never', options: [['never', 'approvalNever'], ['ask', 'approvalAsk']] },
      { key: 'llm.fallbackErrorMessage', path: ['llm', 'fallbackErrorMessage'], type: 'textarea', label: 'fallbackErrorMessage', fallback: '' },
      { key: 'llm.emptyReplyMessage', path: ['llm', 'emptyReplyMessage'], type: 'textarea', label: 'emptyReplyMessage', fallback: '' },
      { key: 'sessionMode', path: ['sessionMode'], type: 'select', label: 'sessionMode', hint: 'sessionModeHint', fallback: 'chat', options: [['chat', 'sessionChat'], ['bot', 'sessionBot']] },
      { key: 'groupRequireAt', path: ['groupRequireAt'], type: 'boolean', label: 'groupRequireAt', fallback: false },
      { key: 'quoteReply', path: ['quoteReply'], type: 'boolean', label: 'quoteReply', hint: 'quoteReplyHint', fallback: false },
      { key: 'mentionInGroup', path: ['mentionInGroup'], type: 'boolean', label: 'mentionInGroup', fallback: true },
      { key: 'maxMessageChars', path: ['maxMessageChars'], type: 'number', label: 'maxMessageChars', fallback: 1500, min: 50, max: 20000 },
      { key: 'historyLimit', path: ['historyLimit'], type: 'number', label: 'historyLimit', fallback: 12, min: 0, max: 100 },
      { key: 'timeZone', path: ['timeZone'], type: 'text', label: 'timeZone', hint: 'timeZoneHint', fallback: 'Asia/Shanghai', validate: 'timezone' },
      { key: 'workspace', path: ['workspace'], type: 'text', label: 'workspace', hint: 'workspaceHint', fallback: '' },
      { key: 'handlersDir', path: ['handlersDir'], type: 'text', label: 'handlersDir', hint: 'handlersDirHint', fallback: 'bot/handlers' },
      { key: 'dataFile', path: ['dataFile'], type: 'text', label: 'dataFile', hint: 'dataFileHint', fallback: 'bot/data/state.json' },
      { key: 'onebot.accessTokenEnv', path: ['onebot', 'accessTokenEnv'], type: 'text', label: 'accessTokenEnv', hint: 'accessTokenEnvHint', fallback: '' },
      { key: 'onebot.accessToken', path: ['onebot', 'accessToken'], type: 'secret', label: 'accessToken', hint: 'accessTokenHint', fallback: '' },
      { key: 'onebot.actionTimeoutMs', path: ['onebot', 'actionTimeoutMs'], type: 'number', label: 'actionTimeoutMs', fallback: 15000, min: 100, max: 600000 },
      { key: 'onebot.heartbeatMs', path: ['onebot', 'heartbeatMs'], type: 'number', label: 'heartbeatMs', fallback: 30000, min: 1000, max: 3600000 },
    ]

    const SECTIONS = [
      { id: 'connection', title: 'secConnection', fields: ['onebot.mode', 'onebot.host', 'onebot.port', 'onebot.path', 'onebot.url', 'onebot.accessTokenEnv', 'onebot.accessToken', 'onebot.allowedOrigins'] },
      { id: 'access', title: 'secAccess', fields: ['allowedChats', 'admins', 'approval.mode', 'approval.ttlMinutes', 'approval.grantMinutes', 'llm.allowedChats', 'llm.allowedUsers'] },
      { id: 'fallback', title: 'secFallback', fields: ['llm.enabled', 'llm.provider', 'llm.model', 'llm.reasoningEffort', 'llm.agentPreset', 'llm.timeoutMs', 'llm.maxConcurrency', 'llm.cancelOnTimeout', 'llm.permissionPreset', 'llm.approvalPolicy', 'llm.fallbackErrorMessage', 'llm.emptyReplyMessage'] },
      { id: 'behavior', title: 'secBehavior', fields: ['sessionMode', 'groupRequireAt', 'quoteReply', 'mentionInGroup', 'maxMessageChars', 'historyLimit', 'timeZone'] },
      { id: 'workspace', title: 'secWorkspace', fields: ['workspace', 'handlersDir', 'dataFile'] },
      { id: 'advanced', title: 'secAdvanced', fields: ['onebot.actionTimeoutMs', 'onebot.heartbeatMs'] },
    ]

    const FIELDS_BY_KEY = {}
    for (const field of FIELDS) FIELDS_BY_KEY[field.key] = field

    function hasOwn(object, key) {
      return Object.prototype.hasOwnProperty.call(object, key)
    }

    function getPath(object, path) {
      let current = object
      for (const key of path) {
        if (current === null || current === undefined || typeof current !== 'object') return undefined
        current = current[key]
      }
      return current
    }

    function parseList(text) {
      const result = []
      for (const item of String(text === null || text === undefined ? '' : text).split(/[\n,]+/)) {
        const value = item.trim()
        if (value !== '' && !result.includes(value)) result.push(value)
      }
      return result
    }

    function effectiveValue(field, snapshot) {
      if (field.type === 'secret') return ''
      const raw = getPath(snapshot.value, field.path)
      return raw === undefined ? field.fallback : raw
    }

    function combinedValue(field, snapshot, drafts) {
      if (!hasOwn(drafts, field.key)) return effectiveValue(field, snapshot)
      const draft = drafts[field.key]
      if (field.type === 'boolean') return Boolean(draft)
      if (field.type === 'list') return parseList(draft)
      if (field.type === 'number') {
        const raw = String(draft).trim()
        return raw === '' ? undefined : Number(raw)
      }
      return String(draft)
    }

    function displayValue(field, snapshot, drafts) {
      if (hasOwn(drafts, field.key)) return drafts[field.key]
      if (field.type === 'secret') return ''
      const value = effectiveValue(field, snapshot)
      if (field.type === 'boolean') return Boolean(value)
      if (field.type === 'list') return Array.isArray(value) ? value.join(', ') : ''
      if (value === undefined || value === null) return ''
      return String(value)
    }

    function fieldVisible(field, snapshot, drafts) {
      if (field.showWhen === undefined) return true
      const other = FIELDS_BY_KEY[field.showWhen.key]
      return combinedValue(other, snapshot, drafts) === field.showWhen.equals
    }

    function validateDrafts(drafts, snapshot, t) {
      const errors = {}
      for (const field of FIELDS) {
        if (!hasOwn(drafts, field.key)) continue
        const draft = drafts[field.key]
        if (field.type === 'number') {
          const raw = String(draft).trim()
          if (raw === '') continue
          const value = Number(raw)
          if (!Number.isInteger(value) || value < field.min || value > field.max) {
            errors[field.key] = t('invalidNumber')
          }
        }
        if (field.type === 'list' && field.validate === 'chats') {
          const list = parseList(draft)
          if (list.some((item) => item !== '*' && !/^(?:group|private):.+$/.test(item))) {
            errors[field.key] = t('invalidChatKey')
          }
        }
        if (field.type === 'list' && field.validate === 'origins') {
          const list = parseList(draft)
          const bad = list.some((item) => {
            if (item === '*') return false
            try {
              const url = new URL(item)
              return url.protocol !== 'http:' && url.protocol !== 'https:'
            } catch {
              return true
            }
          })
          if (bad) errors[field.key] = t('invalidOrigin')
        }
      }
      if (hasOwn(drafts, 'timeZone')) {
        const raw = String(drafts.timeZone).trim()
        if (raw !== '') {
          try {
            new Intl.DateTimeFormat('en-US', { timeZone: raw }).format(0)
          } catch {
            errors.timeZone = t('invalidTimeZone')
          }
        }
      }
      const provider = String(combinedValue(FIELDS_BY_KEY['llm.provider'], snapshot, drafts) ?? '').trim()
      const model = String(combinedValue(FIELDS_BY_KEY['llm.model'], snapshot, drafts) ?? '').trim()
      if ((provider === '') !== (model === '')) errors['llm.provider'] = t('pairError')
      return errors
    }

    function buildOps(drafts, t, snapshot) {
      const errors = validateDrafts(drafts, snapshot, t)
      if (Object.keys(errors).length > 0) return { errors, ops: [] }
      const ops = []
      for (const field of FIELDS) {
        if (!hasOwn(drafts, field.key)) continue
        const draft = drafts[field.key]
        if (field.type === 'secret') {
          const value = String(draft === null || draft === undefined ? '' : draft).trim()
          if (value !== '') ops.push({ op: 'set', path: field.path, value })
          continue
        }
        if (field.type === 'boolean') {
          ops.push({ op: 'set', path: field.path, value: Boolean(draft) })
          continue
        }
        if (field.type === 'list') {
          ops.push({ op: 'set', path: field.path, value: parseList(draft) })
          continue
        }
        const raw = String(draft === null || draft === undefined ? '' : draft)
        if (field.type === 'number') {
          const trimmed = raw.trim()
          if (trimmed === '') ops.push({ op: 'unset', path: field.path })
          else ops.push({ op: 'set', path: field.path, value: Number(trimmed) })
          continue
        }
        if (raw.trim() === '') ops.push({ op: 'unset', path: field.path })
        else ops.push({ op: 'set', path: field.path, value: raw })
      }
      return { errors, ops }
    }

    function useFormSnapshot(form) {
      const [snapshot, setSnapshot] = useState(() => form.getSnapshot())
      useEffect(() => {
        const update = () => setSnapshot(form.getSnapshot())
        update()
        const dispose = form.subscribe(update)
        return typeof dispose === 'function' ? dispose : undefined
      }, [form])
      return snapshot
    }

    function styleForControl(disabled) {
      return {
        width: '100%',
        boxSizing: 'border-box',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: '8px',
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)',
        fontFamily: 'inherit',
        fontSize: '13px',
        lineHeight: '20px',
        padding: '6px 9px',
        opacity: disabled ? 0.6 : 1,
        cursor: disabled ? 'not-allowed' : 'auto',
      }
    }

    function buttonStyle(primary, disabled) {
      return {
        border: primary
          ? '1px solid var(--dsw-alias-brand-primary)'
          : '1px solid var(--dsw-alias-border-l2)',
        borderRadius: '8px',
        background: primary ? 'var(--dsw-alias-bg-layer-2)' : 'var(--dsw-alias-bg-layer-1)',
        color: primary ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-primary)',
        fontFamily: 'inherit',
        fontSize: '13px',
        fontWeight: 500,
        lineHeight: '20px',
        padding: '6px 12px',
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.5 : 1,
      }
    }

    function OneBotIcon(owner) {
      const size = owner && owner.size ? owner.size : 16
      return h('svg', {
        xmlns: 'http://www.w3.org/2000/svg',
        width: size,
        height: size,
        viewBox: '0 0 36 36',
        fill: 'none',
        'aria-hidden': true,
        style: { display: 'block' },
      },
      h('path', { d: 'M18 5.4v3.2', stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round' }),
      h('circle', { cx: 18, cy: 4, r: 1.9, fill: 'currentColor' }),
      h('path', {
        d: 'M9.7 9.4h16.6a4.2 4.2 0 0 1 4.2 4.2v9.2a4.2 4.2 0 0 1-4.2 4.2h-7.7L13 31.3v-4.3H9.7a4.2 4.2 0 0 1-4.2-4.2v-9.2a4.2 4.2 0 0 1 4.2-4.2Z',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinejoin: 'round',
      }),
      h('circle', { cx: 14, cy: 17.6, r: 1.7, fill: 'currentColor' }),
      h('circle', { cx: 22, cy: 17.6, r: 1.7, fill: 'currentColor' }),
      h('path', {
        d: 'M14.4 22.1c1.1.8 2.3 1.2 3.6 1.2s2.5-.4 3.6-1.2',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
      }))
    }

    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-onebot: settings dictionaries')

      const form = ctx.configForms.get(ENTRY_ID)

      function OneBotSettingsPage() {
        const snapshot = useFormSnapshot(form)
        const [drafts, setDrafts] = useState({})
        const [errors, setErrors] = useState({})
        const [status, setStatus] = useState(null)
        const [saving, setSaving] = useState(false)
        const [, setLocaleTick] = useState(0)

        useEffect(() => {
          if (typeof ctx.locale?.subscribe !== 'function') return undefined
          return ctx.locale.subscribe(() => setLocaleTick((tick) => tick + 1))
        }, [])

        const ready = snapshot.status === 'ready' && snapshot.value !== undefined
        const writable = snapshot.writable === true && ready
        const disabled = !writable || saving
        const dirty = Object.keys(drafts).length > 0

        function edit(field, value) {
          setDrafts((previous) => ({ ...previous, [field.key]: value }))
          setErrors({})
          setStatus(null)
        }

        function discard() {
          setDrafts({})
          setErrors({})
          setStatus(null)
        }

        async function save() {
          setStatus(null)
          const { errors: nextErrors, ops } = buildOps(drafts, t, snapshot)
          if (Object.keys(nextErrors).length > 0) {
            setErrors(nextErrors)
            setStatus({ kind: 'error', text: t('fixErrors') })
            return
          }
          if (ops.length === 0) {
            setDrafts({})
            return
          }
          setSaving(true)
          try {
            const accepted = await form.mutate(ops, snapshot.revision)
            if (accepted) {
              setDrafts({})
              setErrors({})
              setStatus({ kind: 'success', text: t('saved') })
            } else {
              setStatus({ kind: 'error', text: t('saveRejected') })
            }
          } catch (error) {
            setStatus({ kind: 'error', text: `${t('saveFailed')}: ${error && error.message ? error.message : String(error)}` })
          } finally {
            setSaving(false)
          }
        }

        function renderField(field) {
          if (!fieldVisible(field, snapshot, drafts)) return null
          const value = displayValue(field, snapshot, drafts)
          const id = `dsh-onebot-${field.key.replace(/[^a-zA-Z0-9_-]/g, '-')}`
          const error = errors[field.key]
          let control
          if (field.type === 'boolean') {
            control = h('input', {
              id,
              type: 'checkbox',
              checked: Boolean(value),
              disabled,
              onChange: (event) => edit(field, event.target.checked),
              style: { width: '16px', height: '16px', margin: 0, accentColor: 'var(--dsw-alias-brand-primary)', cursor: disabled ? 'not-allowed' : 'pointer' },
            })
          } else if (field.type === 'select') {
            control = h('select', {
              id,
              value: value === '' ? field.fallback : value,
              disabled,
              onChange: (event) => edit(field, event.target.value),
              style: styleForControl(disabled),
            }, field.options.map(([optionValue, labelKey]) => h('option', { key: optionValue, value: optionValue }, t(labelKey))))
          } else if (field.type === 'textarea') {
            control = h('textarea', {
              id,
              value,
              disabled,
              rows: 2,
              onChange: (event) => edit(field, event.target.value),
              style: { ...styleForControl(disabled), resize: 'vertical', minHeight: '52px' },
            })
          } else {
            const type = field.type === 'secret' ? 'password' : 'text'
            const inputMode = field.type === 'number' ? 'numeric' : undefined
            const placeholder = field.type === 'secret'
              ? t('secretPlaceholder')
              : field.type === 'list'
                ? t('listPlaceholder')
                : field.type === 'number'
                  ? t('optional')
                  : undefined
            control = h('input', {
              id,
              type,
              inputMode,
              value,
              disabled,
              autoComplete: field.type === 'secret' ? 'new-password' : 'off',
              placeholder,
              onChange: (event) => edit(field, event.target.value),
              style: styleForControl(disabled),
            })
          }
          return h('div', { key: field.key, style: { padding: '10px 0' } },
            h('label', {
              htmlFor: id,
              style: { display: 'block', color: 'var(--dsw-alias-label-primary)', fontSize: '13px', fontWeight: 500, lineHeight: '20px', marginBottom: '2px' },
            }, t(field.label)),
            field.hint ? h('div', {
              style: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: '18px', marginBottom: '6px' },
            }, t(field.hint)) : null,
            control,
            error ? h('div', {
              role: 'alert',
              style: { color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px', lineHeight: '18px', marginTop: '4px' },
            }, error) : null)
        }

        if (snapshot.status === 'loading') {
          return h('div', { style: { padding: '24px 0', color: 'var(--dsw-alias-label-secondary)', fontSize: '13px' } }, t('loading'))
        }
        if (!ready) {
          return h('div', { style: { padding: '24px 0', color: 'var(--dsw-alias-label-secondary)', fontSize: '13px' } }, t('unavailable'))
        }

        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px', paddingBottom: '24px' } },
          h('div', {
            style: {
              display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between',
              gap: '16px', flexWrap: 'wrap',
            },
          },
          h('div', { style: { flex: '1 1 260px', minWidth: '220px' } },
            h('h2', { style: { margin: '0 0 4px', fontSize: '18px', lineHeight: '26px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, t('title')),
            h('p', { style: { margin: 0, fontSize: '13px', lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' } }, t('desc'))),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', paddingTop: '2px' } },
            h('button', {
              type: 'button',
              disabled: disabled || !dirty,
              onClick: save,
              style: buttonStyle(true, disabled || !dirty),
            }, saving ? t('saving') : t('save')),
            h('button', {
              type: 'button',
              disabled: saving || !dirty,
              onClick: discard,
              style: buttonStyle(false, saving || !dirty),
            }, t('discard')))),
          !writable ? h('div', {
            role: 'status',
            style: {
              border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '10px', padding: '10px 12px',
              background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-secondary)', fontSize: '13px', lineHeight: '20px',
            },
          }, t('readonly')) : null,
          status ? h('div', {
            role: 'status',
            style: {
              fontSize: '13px', lineHeight: '20px',
              color: status.kind === 'error' ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-state-success-primary)',
            },
          }, status.text) : (dirty ? h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' } }, t('unsaved')) : null),
          SECTIONS.map((section) => h('section', {
            key: section.id,
            style: {
              border: '1px solid var(--dsw-alias-border-l1)',
              borderRadius: '12px',
              background: 'var(--dsw-alias-bg-layer-1)',
              padding: '14px 16px 6px',
            },
          },
          h('h3', { style: { margin: '0 0 2px', fontSize: '14px', lineHeight: '22px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, t(section.title)),
          section.fields.map((key) => renderField(FIELDS_BY_KEY[key])))))
      }

      ctx.effect(() => ctx.configForms.whileServed([ENTRY_ID], () => {
        const offSection = ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'onebot',
          order: 46,
          label: () => t('nav'),
          locale: NS,
        }, OneBotSettingsPage))
        const offIcon = ctx.slots.inject('settings.section.icon', () => {
          const off = ctx.slots.register({
            name: 'settings.section.icon',
            id: 'onebot',
          }, OneBotIcon)
          return typeof off === 'function' ? off : () => {}
        })
        return () => {
          if (typeof offSection === 'function') offSection()
          if (typeof offIcon === 'function') offIcon()
        }
      }), 'dsh-onebot: settings page')
    }

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply,
    }
  },
})
