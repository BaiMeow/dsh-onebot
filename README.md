# OneBot 自编程机器人工作区

这个工作区是一个可自我扩展的 OneBot v11 机器人项目：

- `dsh-onebot/`：可安装的 DeepSeek Harness 插件包（Host 插件），负责连接 OneBot、加载代码处理器、在需要时唤起 DSH 会话。详见 [插件 README](dsh-onebot/README.md)。
- `bot/handlers/`：消息处理器，`*.mjs` 按文件名顺序执行，支持热重载。
- `bot/BOT.md`：给 DSH 会话和开发者看的处理器/API 完整参考。
- `AGENTS.md`：DSH 在这个工作区开新会话时自动加载的工作区指令。
- `bot/data/state.json`：`ctx.state` 的持久状态（首次写入时创建）。

## 它怎么工作

1. OneBot v11 客户端（NapCat、LLOneBot、Lagrange、go-cqhttp 等）通过 WebSocket 把 QQ 消息发给 `dsh-onebot` 插件。
2. 插件先在 `bot/handlers/*.mjs` 中找匹配的代码处理器；匹配到就由代码直接处理并回复。
3. 没有任何处理器匹配，或匹配/执行时抛错，插件把时间、聊天、发送者、发送者权限、触发原因、错误、最近聊天记录和当前消息发给一个持久的 DSH 会话。会话的 cwd 就是这个工作区，最终回答会作为 QQ 消息回复。
4. 这个 DSH 会话可以直接回答，也可以在管理员请求或管理员同意后在工作区新增/修改处理器代码来“学会”新能力；下一条消息会自动加载新代码。
5. 非管理员触发 DSH 后备时，如果要执行会改变状态的操作（写文件、Shell、插件管理、子代理等），会话必须先调用管理员审批工具；`admins` 中的管理员在 QQ 里回复 `/approve <编号>` 或 `/deny <编号>` 后才放行。纯聊天和只读工具不需要审批。

## 快速检查

插件配置已经接入 DSH **Settings → OneBot 机器人**（英文界面为 **OneBot bot**），通常不需要手动改 YAML。默认配置使用反向 WebSocket，监听 `ws://127.0.0.1:8765/`。在设置页确认连接配置，并在 OneBot 实现中把反向 WS 地址设为该地址后：

- 发送 `ping`，应收到 `pong`（由 `bot/handlers/ping.mjs` 处理）。
- 发送 `echo 你好`，应收到 `你好`。
- 发送 `帮助`，应收到当前处理器列表。
- 发送一句普通聊天消息（如“你好，请介绍一下你自己”），应进入 DSH 会话后备，直接回答不需要管理员确认；如果会话要新增/修改处理器，非管理员请求会先向管理员 QQ 发确认请求。
- 浏览器访问 `http://127.0.0.1:8765/_onebot/health` 可查看连接、处理器、加载错误和配置摘要。

当前工作区还保留了一个由 DSH 后备会话在验证过程中自行新增的 `flip` 处理器（发送 `flip` 回复“正面”或“反面”），用来演示“LLM 写处理器 → 下一条消息热加载”的闭环。

插件安装和配置说明、完整配置表、Settings 页面说明、安全注意事项见 [dsh-onebot/README.md](dsh-onebot/README.md)；处理器 API 见 [bot/BOT.md](bot/BOT.md)。

## 容器与集群部署

`deploy/` 提供了集群部署所需内容：

- [deploy/Dockerfile](deploy/Dockerfile)：把 `@deepseek-ai/dsh@0.3.0-rc.2` 和本插件打进镜像；
- [deploy/helm/dsh-onebot](deploy/helm/dsh-onebot)：单副本 Deployment、DSH_HOME/workspace PVC、Web 与 OneBot Service；
- [deploy/README.md](deploy/README.md)：DSH 为什么必须使用 `web` profile、回环监听 + TCP relay、Secret、模型路由、OneBot reverse/forward 连接方式、持久化和验证步骤。

容器内的 DSH Web 监听 `127.0.0.1`，由入口脚本把 Pod IP 端口转发到回环地址；默认不暴露 Ingress，Web UI 通过 `kubectl port-forward` 访问。OneBot 实现（NapCat/LLOneBot/Lagrange 等）需要单独运行或另外容器化；DSH 容器只负责 OneBot 客户端连接、处理器和 DSH 会话。

- 代码仓库：<https://github.com/BaiMeow/dsh-wishbot>
- npm 插件包：`dsh-wishbot`
- 镜像仓库：`ghcr.io/baimeow/dsh-wishbot`（由 `.github/workflows/container.yml` 在 `main`、`v*` tag 或手动触发时构建推送）
- 真实的 QQ 号、私有网关地址等本地配置放在被 `.gitignore` 忽略的 `deploy/values.local.yaml`；仓库只提交占位符，API key/OneBot token 通过 Kubernetes Secret 注入，不进入 Git 或镜像。

## 测试

```powershell
node --test tests/unit.test.mjs          # 单元测试：配置、解析、热重载、状态、DSH 会话桥、超时取消
node --test tests/approval.test.mjs      # 单元测试：管理员审批命令与请求队列
node --test tests/runtime-reload.test.mjs # 集成测试：volatile 配置热更新与结构变更时重启运行时
node --test tests/forward-mode.test.mjs  # 集成测试：正向 WS 的 token 传递与回复格式
node tests/mock-onebot.mjs code          # 对运行中的插件跑代码处理器场景（需要 DSH 已启动且插件使用反向 WS）
node tests/mock-onebot.mjs group "ping"  # 发送一条群消息并等待回复
```

`tests/mock-onebot.mjs` 是一个最小的 OneBot v11 反向 WebSocket 测试客户端；它会对插件发出的每个动作返回成功响应。

## 安全提醒

处理器是在 DSH Host 进程中运行的普通 Node.js 代码；DSH 后备会话可以修改工作区并添加这种代码。现在允许所有被 `allowedChats` 允许的聊天成员触发后备（可用 `llm.allowedUsers` 进一步收紧），但非管理员请求在写文件、执行 Shell、管理插件等会改变状态的操作前必须得到 `admins` 中的管理员在 QQ 上的确认；插件通过每 agent 的工具守卫确保未批准前不能修改。管理员名单是可信边界，不要把不可信 QQ 加进去；共享机器人仍建议用 `allowedChats` / `llm.allowedChats` 限定可用聊天。OneBot 的 access token 建议通过环境变量提供（`onebot.accessTokenEnv`）。
