/**
 * Native DSH Config schema (Schemastery) for the plugin row.
 *
 * Fields edited from the Settings page are `.volatile()`: the DSH settings
 * service projects them into a live form, and the Host plugin reconciles its
 * runtime when they change. `enabled` and `scaffold` remain ordinary fields.
 */

import Schema from '@deepseek-ai/schemastery'

export const Config = Schema.object({
  enabled: Schema.boolean().description('Turn the OneBot bridge on or off.'),
  workspace: Schema.string().description('Workspace the bot session may edit. Defaults to ~/dsh-onebot-workspace.').volatile(),
  handlersDir: Schema.string().description('Handler directory inside the workspace, relative to it.').volatile(),
  dataFile: Schema.string().description('JSON state file inside the workspace, relative to it.').volatile(),
  allowedChats: Schema.array(Schema.string()).description('Allowed chat keys such as private:123 or group:456. Empty allows all.').volatile(),
  admins: Schema.array(Schema.union([Schema.string(), Schema.number()])).description('QQ ids treated as admins: handlers see ctx.isAdmin, and non-admin fallback requests need their approval for risky operations.').volatile(),
  approval: Schema.object({
    mode: Schema.union(['standard', 'strict', 'off']).description('Approval strictness for non-admin requests: standard (high-risk ops only), strict (all state-changing tools), or off (disabled).'),
    ttlMinutes: Schema.number().min(1).max(1440).step(1).description('How many minutes a pending approval request stays valid before expiring (default 30).'),
    grantMinutes: Schema.number().min(0).max(1440).step(1).description('Temporary trust window in minutes automatically granted to the requester in the same chat after approval (default 15; 0 for one-shot only).'),
  }).description('Admin approval behavior for non-admin QQ requests.').volatile(),
  sessionMode: Schema.union(['chat', 'bot']).description('One persistent DSH session per chat or one shared session per bot.').volatile(),
  groupRequireAt: Schema.boolean().description('Only process group messages that mention the bot.').volatile(),
  quoteReply: Schema.boolean().description('Quote the triggering message in group replies. Private replies are never quoted. Off by default because some OneBot implementations show the quote as an expired message.').volatile(),
  mentionInGroup: Schema.boolean().description('Mention the sender on group replies.').volatile(),
  maxMessageChars: Schema.number().min(50).max(20000).step(1).description('Maximum characters per outgoing text message.').volatile(),
  historyLimit: Schema.number().min(0).max(100).step(1).description('Recent chat messages kept for fallback context.').volatile(),
  timeZone: Schema.string().description('IANA time zone used in model prompts (for example Asia/Shanghai).').volatile(),
  scaffold: Schema.boolean().description('Initialize missing bot docs and example handlers on first run.'),
  onebot: Schema.object({
    mode: Schema.union(['reverse', 'forward']).description('reverse: OneBot connects to DSH; forward: DSH connects to OneBot.'),
    host: Schema.string().description('Reverse WebSocket listen host.'),
    port: Schema.number().min(1).max(65535).step(1).description('Reverse WebSocket listen port.'),
    path: Schema.string().description('Reverse WebSocket URL path.'),
    url: Schema.string().description('Forward WebSocket URL.'),
    accessToken: Schema.string().role('secret').description('OneBot access token. Prefer accessTokenEnv for secrets.'),
    accessTokenEnv: Schema.string().description('Environment variable holding the OneBot access token.'),
    allowedOrigins: Schema.array(Schema.string()).description('Browser Origins allowed to open the reverse WebSocket. Empty rejects all Origin-bearing upgrades.'),
    actionTimeoutMs: Schema.number().min(100).max(600000).step(1).description('OneBot action response timeout in milliseconds.'),
    heartbeatMs: Schema.number().min(1000).max(3600000).step(1).description('WebSocket ping interval in milliseconds.'),
  }).description('OneBot v11 connection settings.').volatile(),
  llm: Schema.object({
    enabled: Schema.boolean().description('Enable the DSH session fallback.'),
    allowedChats: Schema.array(Schema.string()).description('Chats allowed to trigger the LLM fallback. Empty inherits allowedChats.'),
    allowedUsers: Schema.array(Schema.union([Schema.string(), Schema.number()])).description('QQ ids allowed to trigger the LLM fallback. Empty allows every sender in an allowed chat. Risky operations from non-admin senders require approval from configured admins.'),
    provider: Schema.string().description('Provider route for bot sessions; set together with model or leave both empty.'),
    model: Schema.string().description('Model id for bot sessions; set together with provider.'),
    reasoningEffort: Schema.string().description('Reasoning effort for bot sessions.'),
    agentPreset: Schema.string().description('Agent preset for bot sessions. Changing this selects a new bot session.'),
    timeoutMs: Schema.number().min(1000).max(3600000).step(1).description('Timeout for one fallback answer in milliseconds.'),
    maxConcurrency: Schema.number().min(1).max(16).step(1).description('How many fallback requests may run at once.'),
    cancelOnTimeout: Schema.boolean().description('Cancel the DSH turn when waiting for its reply times out.'),
    permissionPreset: Schema.union([Schema.string(), Schema.const(null)]).description('Permission preset enforced for bot sessions.'),
    approvalPolicy: Schema.union(['never', 'ask']).description('Approval policy applied to bot sessions.'),
    fallbackErrorMessage: Schema.string().description('Text sent when the fallback session fails.'),
    emptyReplyMessage: Schema.string().description('Text sent when the fallback session returns no text.'),
  }).description('DSH fallback session settings.').volatile(),
})
