# DSH OneBot 自编程机器人

一个 DeepSeek Harness（DSH）主机插件，把 OneBot v11 聊天机器人和工作区里的 DSH 会话连接起来：

1. **代码优先**：收到的 QQ 消息先交给工作区 `bot/handlers/*.mjs` 中的处理器，匹配到就由代码直接处理，不调用模型。
2. **DSH 会话兜底**：没有处理器匹配，或处理器的 `match`/`handle` 抛错时，插件把消息、错误和最近聊天记录交给同一工作区里的持久 DSH 会话。
3. **自编程**：经过管理员审批（或管理员本人请求）后，这个 DSH 会话可以在工作区新增/修改处理器代码。插件会在下一条消息前自动热重载处理器，于是新能力沉淀为代码，下次同类消息不再消耗模型调用。
4. **管理员审批**：非管理员触发的 DSH 后备如果要执行会改变工作区或系统状态的操作，必须先得到 `admins` 里的管理员在 QQ 上的确认；纯聊天和只读调查不需要审批。

每个聊天（或整个机器人）对应一个稳定的 DSH 会话；会话出现在 DSH 的会话列表中，并会跨 DSH 重启恢复。

## 架构

```
OneBot v11 客户端（NapCat / LLOneBot / Lagrange / go-cqhttp ...）
        │  WebSocket 事件 / 动作
        ▼
dsh-onebot（DSH Host 插件）
        │  1. 过滤 + 去重
        ├─▶ bot/handlers/*.mjs ── 匹配/执行成功 ──▶ OneBot 回复
        │        │ 没有匹配 / 抛错（带错误上下文）
        │        ▼
        └─▶ 持久 DSH 会话（cwd = 工作区）
                 ├─ 回答用户（最终文本作为 QQ 消息发送）
                 └─ 新增/修改 bot/handlers/*.mjs（下一条消息自动热重载）
```

插件不依赖 DSH 源码 import：会话操作只通过公开的 Cordis 服务（`ctx.sessionController`、`ctx.agents` 等），管理员审批工具通过 `@deepseek-ai/dsh-tools` 的公开 `defineTool` helper 注册；其余是自带的 HandlerEngine、OneBot 传输层和状态存储。

## 安装

这是一个标准的 DSH bundle 包（`package.json` 中声明了 `dsh.bundle.patch`）。

- 在 DSH 的 **Plugins** 页面里用 **Add plugin** 安装 npm 包 `dsh-wishbot`，或选择本地目录；或
- 让 DSH 会话使用 `plugin_manager` 的 `install_bundle`，`target` 填 `dsh-wishbot` 或本目录的绝对路径。

安装后不需要重启：Host 插件会立即激活，浏览器端会自动加载本包的 Settings 页面（如页面没刷新可手动刷新一次）；如果修改了宿主源码，可在 Plugins 页面重新启用该插件以触发重载。

依赖：`ws`、`@deepseek-ai/schemastery` 和 `@deepseek-ai/dsh-tools`。`ws` 在插件依赖不可用时还会尝试从 DSH 安装目录解析；Schemastery 用于导出 DSH 原生 Host `Config` schema，使插件配置可被 DSH 检查与编辑；`dsh-tools` 提供管理员审批工具的公开定义 helper。

## 在设置里配置

安装并启用后，打开 DSH 侧边栏的 **Settings**，在左侧导航中选择 **OneBot 机器人**（英文界面为 **OneBot bot**）。设置页把常用配置分组为：

- **连接**：反向/正向 WebSocket、监听地址、端口、路径、正向地址、access token（环境变量或只写明文）、允许的浏览器 Origin。
- **访问控制**：允许的聊天、管理员 QQ（`ctx.isAdmin` 与危险操作审批）、可触发 DSH 后备的聊天和 QQ。
- **DSH 会话后备**：启用开关、provider/model、推理强度、agent preset、超时、并发、权限/审批策略和兜底文案。
- **消息行为**：会话模式、群聊 @ 要求、引用/@ 回复、分片长度、历史条数、时区。
- **工作区**：工作区路径、处理器目录、状态文件路径。
- **高级**：OneBot 动作超时、WebSocket 心跳间隔。

保存与放弃是批量操作：修改多个字段后点击 **保存** 一次写入。保存后：

- 白名单、回复行为、会话模式、DSH 模型与后备参数等**直接应用到当前运行时**，不会断开 OneBot 连接。
- 修改连接设置（`onebot.*`）或工作区/处理器目录/状态文件会**重建运行时**：反向模式会重新监听端口（OneBot 客户端需要自动重连），正向模式会重新连接。
- 明文 access token 字段只写不读：留空不会改动现有 token；建议改用 `accessTokenEnv`，把 token 放在环境变量中。
- **默认没有设置 token**：在回环地址（`127.0.0.1`）上，WS 默认允许不带 token 的本机连接；这并不等于“强制鉴权”。要强制 token 认证，请在**连接**分组填写 `accessTokenEnv`（推荐）或 `accessToken` 并保存。保存后 OneBot 客户端必须通过 `Authorization: Bearer <token>` 或 `?access_token=<token>` 提供同一个 token，健康检查也需要带 token。把 `host` 改成非回环地址时插件本来就强制要求 token。
- `enabled` 和 `scaffold` 不在设置页里：插件开关仍在 Plugins 页面；`scaffold` 只影响首次初始化，需要时可在 `cordis.patch.yml` 中修改。

设置写入 DSH 的 profile patch；本包自带的 `cordis.patch.yml` 只提供初始默认值。页面需要 Host 提供 `onebot` 设置命名空间（插件已启用时自动提供）。

## 快速开始（反向 WebSocket）

默认配置下，插件在 `ws://127.0.0.1:8765/` 启动反向 WebSocket 服务。在 OneBot v11 实现中把「反向 WebSocket」地址设为：

```
ws://127.0.0.1:8765/
```

反向服务默认只监听回环地址。为避免网页跨站连接注入假事件，带 `Origin` 请求头的升级请求默认会被拒绝（403）；如需允许浏览器 Origin，在 `onebot.allowedOrigins` 里列出明确的 `https://...` / `http://...` 来源或 `*`。普通 OneBot 客户端不发送 `Origin`，无需额外配置。若把 `onebot.host` 设为非回环地址，则必须配置 `accessToken` 或 `accessTokenEnv`，因此请优先通过环境变量提供。如果设置了 token，OneBot 客户端需在 `Authorization: Bearer <token>` 请求头或 `access_token` 查询参数里携带同一个 token。其他本机进程仍可直接连接；不要把端口暴露在不受信任的网络中。

也支持正向 WebSocket：将 `onebot.mode` 设为 `forward`，把 `onebot.url` 指向 OneBot 实现提供的正向 WS 地址（默认 `ws://127.0.0.1:3001`）。正向模式下插件会自动重连。

### 检查运行状态

反向模式下，插件提供本机健康检查（如果配置了 access token，请带上 `Authorization: Bearer <token>` 或 `?access_token=<token>`）：

```
GET http://127.0.0.1:8765/_onebot/health
```

返回当前连接、已加载处理器、加载错误、工作区路径、LLM 后备开关和 Settings 命名空间状态（`settings.served` / `settings.autoGenerate`）。健康检查不包含 access token。

## 配置

默认值位于本包的 `cordis.patch.yml`；运行中推荐直接在 **Settings → OneBot 机器人** 中修改。所有字段都是可选的，下面列出常用项（除 `enabled`、`scaffold` 外都可在设置页编辑）：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关闭后插件不启动传输和会话逻辑。 |
| `workspace` | `~/dsh-onebot-workspace` | 处理器所在工作区，也是后备 DSH 会话的 cwd。建议使用绝对路径。 |
| `handlersDir` | `bot/handlers` | 处理器目录，相对工作区解析；必须位于工作区内（绝对路径或 `..` 越界会被拒绝）。 |
| `dataFile` | `bot/data/state.json` | `ctx.state` 的 JSON 存储位置；必须位于工作区内。 |
| `allowedChats` | `[]` | 允许处理的消息聊天，例如 `private:12345`、`group:67890`；留空或 `*` 表示不限。**强烈建议在群聊中配置。** 群聊被允许时，群内所有成员都能触发代码处理器。 |
| `admins` | `[]` | 管理员 QQ 号列表：处理器里对应 `ctx.isAdmin`；非管理员触发 DSH 后备时，写文件、执行 Shell 等危险操作会向这些 QQ 请求确认。只有这些 QQ 能批准。 |
| `sessionMode` | `chat` | `chat`：每个聊天一个 DSH 会话；`bot`：整个机器人（按 self_id 区分）共用一个会话。 |
| `groupRequireAt` | `false` | 为 `true` 时，群聊消息只有 @ 机器人才会被处理（仍会记入最近消息历史）。 |
| `quoteReply` | `false` | 群聊回复时引用触发消息（OneBot `reply` 消息段）；私聊始终不引用。部分 OneBot 实现会显示“原消息已过期”，故默认关闭。 |
| `mentionInGroup` | `true` | 群聊回复时 @ 发送者。 |
| `maxMessageChars` | `1500` | 字符串回复的分片长度。 |
| `historyLimit` | `12` | 每个聊天保留的最近消息条数，用于后备提示。 |
| `timeZone` | `Asia/Shanghai` | 后备提示中时间显示的 IANA 时区。 |
| `scaffold` | `true` | 首次使用时创建 `bot/BOT.md`、示例处理器和 `AGENTS.md`（仅在缺失时，不覆盖已有文件）。 |
| `onebot.mode` | `reverse` | `reverse` / `forward`。 |
| `onebot.host` / `onebot.port` | `127.0.0.1` / `8765` | 反向 WS 监听地址和端口。 |
| `onebot.path` | `/` | 反向 WS 路径。 |
| `onebot.url` | `ws://127.0.0.1:3001` | 正向 WS 地址。 |
| `onebot.accessToken` | 空 | OneBot access token。设置页里是只写字段（不会回显）；优先使用 `accessTokenEnv`，不要把秘密写进配置文件。 |
| `onebot.accessTokenEnv` | 未设置 | 保存 token 的环境变量名；变量为空或缺失时插件启动失败。 |
| `onebot.allowedOrigins` | `[]` | 允许连接反向 WS 的浏览器 Origin 列表，例如 `https://bot.example.com`；`*` 允许任意 Origin。留空时拒绝所有带 `Origin` 的升级请求（防止网页跨站注入事件）。 |
| `onebot.actionTimeoutMs` | `15000` | OneBot 动作响应超时。 |
| `onebot.heartbeatMs` | `30000` | WebSocket ping 心跳间隔。 |
| `llm.enabled` | `true` | 是否启用 DSH 会话后备。 |
| `llm.allowedChats` | `[]` | 允许触发 DSH 后备的聊天；留空时继承 `allowedChats`。允许群聊后，群内每个成员都能触发后备；非管理员的危险操作会经过管理员审批。 |
| `llm.allowedUsers` | `[]` | 允许触发 DSH 后备的 QQ 号列表；留空或 `*` 表示不限制发送者。非管理员触发时，会改变状态的操作仍需要管理员确认。 |
| `llm.provider` / `llm.model` | 未设置 | 机器人会话使用的 provider/model；两项必须同时设置。配置后会为机器人会话记录该选择；留空时沿用会话已有选择或 DSH 默认模型。 |
| `llm.reasoningEffort` | 未设置 | 推理强度。 |
| `llm.agentPreset` | 未设置 | 机器人会话使用的 agent preset；留空使用 DSH 默认 preset。修改该值会改用新的会话 ID（旧会话保留但不再用于该聊天）。 |
| `llm.timeoutMs` | `300000` | 等待一次 DSH 会话回答的超时（5 分钟）。 |
| `llm.maxConcurrency` | `1` | 同时进行的后备会话请求数。`1` 可避免多个会话同时改代码。 |
| `llm.cancelOnTimeout` | `true` | 等待超时后是否调用 `sessionController.cancel` 取消该会话仍在运行的回合。 |
| `llm.permissionPreset` | `workspace-write` | 为机器人会话确保的沙箱预设（只升不降；可设为 `null` 跳过）。 |
| `llm.approvalPolicy` | `never` | 机器人会话的审批策略。`never` 使其完全无人值守，需要审批的操作会被拒绝。 |
| `llm.fallbackErrorMessage` | `抱歉，处理这条消息时出错了，请稍后再试。` | 后备会话超时/失败时发到聊天的提示。 |
| `llm.emptyReplyMessage` | `我暂时没有可回复的内容。` | 会话最终回答为空时的兜底文本。 |

`accessToken` 等敏感值不要提交到版本库；推荐：

```yaml
onebot:
  accessTokenEnv: ONEBOT_ACCESS_TOKEN
```

并在启动 DSH 的环境中设置 `ONEBOT_ACCESS_TOKEN`。

## 工作区处理器

首次运行会在工作区创建：

```
AGENTS.md                   给 DSH 会话的工作区指令
bot/BOT.md                  处理器和 ctx API 的完整参考
bot/handlers/ping.mjs       示例：回复 pong
bot/handlers/echo.mjs       示例：echo <文本>
bot/handlers/help.mjs       示例：列出已加载处理器
bot/handlers/counter.mjs    示例：使用 ctx.state 持久化计数
```

最小处理器：

```js
// bot/handlers/weather.mjs
export default {
  name: 'weather',
  description: '示例处理器',
  match(ctx) {
    return ctx.text.startsWith('天气 ')
  },
  async handle(ctx) {
    const city = ctx.text.slice(3).trim()
    if (!city) return '用法：天气 <城市>'
    return `你查询的是 ${city}（这里可以替换成真实的查询代码）`
  },
}
```

要点：

- 只加载 `bot/handlers/` 顶层的 `.mjs`；`_` 和 `.` 开头的文件被跳过。
- 处理器文件内容变化后自动热重载；新文件在下一条消息即可生效。
- 返回字符串、`{ text }`、`{ reply }` 或消息段数组会自动发送；返回 `false`/`{ handled: false }` 交给下一个处理器；抛错会由 DSH 会话接管并携带错误信息。
- `ctx.reply`、`ctx.actions`、`ctx.state`、`ctx.logger`、`ctx.isAdmin` 等完整 API 见 `bot/BOT.md`。
- 处理器是运行在 DSH Host 进程里的可信 Node.js 代码，不是沙箱代码。非管理员触发的写/改处理器请求必须经过管理员 QQ 审批；审批不能替代 `allowedChats` / `llm.allowedUsers` 的访问控制，参见下面的安全说明。

## DSH 会话后备与自编程

当一条消息进入后备：

1. 插件根据 `sessionMode`、`selfId`、聊天键和工作区（以及设置时的 `llm.agentPreset`）计算稳定的会话 ID（`onebot-<hash>`），通过 `ctx.sessionController.resolveAgent` 恢复已有会话；没有时用 `ctx.sessionController.create` 在 `workspace` 中创建。
2. 插件为会话应用配置的权限策略：确保沙箱至少为 `llm.permissionPreset` 指定的级别，并把审批策略设为 `llm.approvalPolicy`（默认 `never`），避免在无人值守的 QQ 场景中等待网页审批。
3. 插件只把这条消息的上下文作为 user 消息发给会话：时间、聊天、发送者、发送者权限（管理员/普通用户）、触发原因、最近聊天记录、当前消息（完整渲染，只出现一次），以及有时的加载/执行错误。已加载处理器列表不会附加，当前消息也不会再用纯文本 + 完整渲染 + 消息段 JSON 重复三遍。会话的角色、回复约束、纯文本要求、处理器编写规则等静态指令来自工作区 `AGENTS.md` / `bot/BOT.md`，由 DSH 的工作区指令机制作为系统提示加载并按变化增量更新，**不会在每条消息里重复发送**。
4. 会话用 DSH agent 工具链处理：只读工具可直接用；非管理员请求在调用会改变状态的工具（写文件、Shell、插件管理、子代理等）前必须先调用管理员审批工具，否则会被每 agent 的工具守卫拦截。管理员消息不受此限制。插件监听该会话的持久事件，用触发消息的 `messageId` 和回合号匹配最终的 `assistant/message` 文本，并在 `turn/end` 时取回。
5. 取回的最终回答由插件作为 QQ 消息发送（超长自动分片，默认不引用、群聊中默认 @ 发送者；回答里的 Markdown 围栏/反引号会被去掉）。如果会话向工作区写入/修改了处理器，下一条消息会自动热重载。
6. 会话出错、超时或没有回答时，插件发送 `llm.fallbackErrorMessage` / `llm.emptyReplyMessage`，不会让聊天静默挂起。

会话会保留完整历史，并显示在 DSH 的会话列表里。静态行为约定放在工作区的 `AGENTS.md` 和 `bot/BOT.md` 中；如果设置里关闭了 `scaffold` 且工作区没有这些说明文件，需要自行提供等价的工作区指令。

### 管理员审批

- 后备提示里的 `发送者权限` 由 `admins` 列表计算：管理员本人的请求直接放行，普通用户的消息需要时进入审批流程。
- 非管理员请求如果要写/改/删文件、执行会改变状态的 Shell、安装或移除插件、创建子代理/工作流、修改定时任务等，会话必须先调用 `onebot_admin_approval` 工具。插件会向每个管理员 QQ 私聊发送带编号和操作摘要的确认请求，并等待管理员在任意聊天中回复：

  ```text
  /approve <编号>
  /deny <编号>
  ```

  只有一个待确认请求时，管理员直接回复“同意”或“拒绝”也可以。管理员回复按 QQ 发送者校验，不在 `admins` 里的用户不能批准。
- 审批有效期为 2 分钟；超时、被拒绝或无法联系管理员时，工具返回 `approved: false`，会话不会执行该操作并会告知请求者。
- 每个 bot 会话注册了一个工具守卫：非管理员请求在获得批准前，只读白名单之外的工具（写文件、Shell、插件管理、子代理、工作流、定时任务、结束任务、目标修改等）都会被拒绝；`read`/`glob`/`grep`/`web_search`/`web_fetch`/`skill`/`cordis_inspect` 等只读工具与审批工具本身可以先用。批准后本次请求的剩余工具调用才会放行，下一条消息重新判断。
- 审批只覆盖 DSH 会话里的工具调用；代码处理器仍按自己的逻辑处理消息。需要按管理员身份区分时，处理器用 `ctx.isAdmin`（同 `admins` 列表）。`llm.approvalPolicy` 是 DSH 自己的沙箱审批策略，和这里的 QQ 管理员审批是两套机制。

## 安全与限制

- **这是有代价的能力**：处理器在 DSH Host 进程中以 Node.js 权限运行。被 `allowedChats` 允许的聊天成员都可以触发后备（`llm.allowedUsers` 可按需收紧），但普通用户要改变状态的请求默认会被工具守卫拦下，必须由 `admins` 里的管理员在 QQ 上确认。`admins` 是可信边界，消息里自称管理员不算数；不要把不可信的 QQ 加进 `admins`。共享机器人仍建议用 `allowedChats` / `llm.allowedChats` 限定可用聊天。
- **网络暴露面**：反向 WS 默认仅监听 `127.0.0.1:8765` 且不要求 token；本机其他进程仍可连接。绑定非回环地址时插件会强制要求 token。带 `Origin` 的浏览器 WS 默认被拒绝；不要把健康检查或端口暴露给不受信任的网络。
- 处理器只处理 `message` 事件；`notice`、`request`、`meta_event` 不路由给处理器。
- 后备回答最终以纯文本发送；需要图片、卡片、转发等富媒体时，请写处理器并通过 `ctx.reply([...segments])` 或 `ctx.actions.call` 发送。
- 热重载只覆盖 `bot/handlers/*.mjs`；修改 `dsh-onebot/` 宿主源码后需要重新加载插件。
- `ctx.state` 是单文件 JSON 存储，适合小规模机器人状态；不要存放大对象或高频大数据。
- 同一个聊天内消息按顺序逐个处理；`sessionMode: bot` 下不同聊天共用一个会话，但都会排队进入该会话。“无匹配/报错”的后备请求默认串行执行（`llm.maxConcurrency: 1`）。
- 每个聊天到 DSH 会话的映射是确定的；清空 DSH 会话存储会丢失对应会话历史，但不会影响处理器。

## 故障排查

- `GET /_onebot/health` 返回 `connections: []`：确认 OneBot 实现里的反向 WS 地址、端口、路径和 token 与配置一致，并确认 DSH Host 正在运行。
- 在 **Settings** 左侧看不到 **OneBot 机器人**：先刷新 DSH 网页/桌面窗口，并确认 Plugins 中 `dsh-wishbot` 已启用；健康检查里的 `settings.served` 应为 `true`。
- 反向 WS 升级返回 403：请求带了浏览器 `Origin`，但该来源不在 `onebot.allowedOrigins` 中；OneBot 客户端正常应不带 `Origin`。
- 健康检查返回 401：插件配置了 access token，请求需要携带 `Authorization: Bearer <token>` 或 `?access_token=<token>`。
- 健康检查的 `handlers.errors` 非空：对应 `.mjs` 有语法或导出错误；可以发一条会触发后备的消息让 DSH 会话修复，或手动运行 `node --check <文件>`。
- 后备没有回复：查看 DSH 日志里的 `[onebot] LLM fallback failed ...`；多数是模型/凭据、`agentPreset` 不可用、会话被归档/占用，或超时。可以通过 `llm.timeoutMs` 调整等待时间。
- 非管理员请求一直不执行：确认它在等待管理员确认；管理员应收到带 `/approve <编号>` 的私聊。没有配置 `admins`、机器人无法私聊管理员，或管理员超时未回复（2 分钟）都会让工具返回未获同意。
- 机器人/会话尝试写文件时被工具守卫拒绝：如果消息来自非管理员，这是预期行为——会话必须先调用 `onebot_admin_approval` 并得到 `approved: true`。管理员本人的消息不应被这个守卫拦截；若被拦截，检查 `admins` 配置和开发者日志。
- 机器人会话没有写权限：确认 `llm.permissionPreset` 指向一个至少为 `workspace-write` 的预置，且 `workspace` 是可写目录；在 Windows 上 DSH 自身的工作区写权限策略仍然生效。
- 处理器代码能读到 `ctx` 但写文件失败：处理器运行在 Host 进程，文件权限与 DSH 会话沙箱不同；请检查操作系统权限和路径。

## 开发与验证

```
dsh-onebot/
  index.js                插件入口（配置读取、生命周期、设置热更新调度）
  client.js               浏览器端 Settings 页面（表单、保存/放弃、字段校验）
  lib/
    config.js             配置默认值与校验
    schema.js             Host Config schema（Schemastery）
    runtime.js            单次运行时与配置热更新/结构变更重建
    onebot.js             消息段/CQ 码解析与文本工具
    transport.js          正/反向 WebSocket 传输与 OneBot action 关联
    handlers.js           处理器热重载引擎
    approval.js           管理员审批请求队列与审批命令解析
    state.js              JSON 状态存储
    prompt.js             最近消息上下文与后备提示
    llm.js                持久 DSH 会话解析、权限策略、回合等待
    workspace.js          首次运行脚手架
  templates/              工作区 AGENTS.md、BOT.md 和示例处理器
  locale/en.json, zh.json 插件展示信息
  icon.svg                插件图标
  cordis.patch.yml        Bundle 补丁与默认配置
```

本插件除了 Host 能力、`Config` schema、展示元数据和图标外，还通过 `dsh.client` 贡献一个 Settings 页面和导航图标；不提供其它 Web UI。

## English summary

`dsh-wishbot` is a DSH host bundle that bridges OneBot v11 chats to a self-programming bot workspace. Its configuration is edited from **Settings → OneBot bot**; allowlist/behavior/LLM changes apply to the live runtime, while connection or workspace changes restart the OneBot runtime. Incoming messages are handled by `.mjs` handler modules under `bot/handlers/`; when no handler matches or a handler throws, the message falls back to a persistent DSH session in the same workspace, whose final text is sent back to QQ. All senders in an allowed chat may trigger the fallback (narrow with `llm.allowedUsers` if desired), but state-changing tool calls from non-admin senders are blocked by a per-agent tool guard until a configured admin approves them in QQ via `/approve <code>` or `/deny <code>`; the `onebot_admin_approval` tool sends the approval request to every admin in private chat. Admin senders act directly. The fallback prompt marks whether the triggering sender is an admin. The reverse WebSocket binds to loopback by default, rejects browser `Origin` requests unless `onebot.allowedOrigins` allows them, and requires an access token on non-loopback hosts.
