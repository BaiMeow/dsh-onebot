# 容器化与集群部署（DSH + OneBot）

本文说明如何把工作区的 `@local/dsh-onebot` 插件和它的 DSH 运行时放进 Kubernetes。
产物包括：

- `deploy/Dockerfile`：Node 24.22.3 + `@deepseek-ai/dsh@0.3.0-rc.2` + `@local/dsh-onebot` 的镜像；
- `deploy/scripts/`：容器入口、DSH Web 入口、TCP relay 和 Kubernetes 探针；
- `deploy/helm/dsh-onebot/`：单副本 Deployment、两个 PVC、Web/OneBot Service 和配置 overlay；
- `deploy/onebot.overlay.patch.yml`：镜像默认的独立运行配置（环境变量驱动）；
- `.github/workflows/container.yml`：测试、Helm lint，以及构建并推送 GHCR 镜像的 CI。

## 先把结论说清楚

1. **DSH 的要跑长期服务，不能用 `headless` profile。**
   安装包里的 `headless` 是“一次任务、打印答案、退出”模式；我们的 OneBot 插件需要长期存在的宿主、会话、WebSocket 和持久会话，所以必须使用长期运行的 `web` profile（`dsh web` / `dsh --profile web`）。
2. **DSH Web 不接受通配符监听地址。**
   `--host 0.0.0.0` 会被拒绝；本镜像让 DSH 监听 `127.0.0.1:3080`，入口脚本用原始 TCP relay 把 Pod IP 的 3080 转到回环地址。relay 不改写 Host、Origin、Cookie、Token 或 WebSocket 升级请求。需要外部访问 Web UI 时，应使用 `kubectl port-forward`，或在 Ingress/代理上使用 `--trusted-host`/`--public-url`。
3. **DSH 状态是单写者、有状态的。**
   `$DSH_HOME` 保存 profile、配置、会话、Workspace 索引等；`/workspace` 保存处理器和 `bot/data/state.json`。使用单副本 Deployment（`Recreate` 升级）和两块 PVC；不要横向扩容。
4. **OneBot 实现（NapCat、LLOneBot、Lagrange 等）不在这个镜像里。**
   DSH 容器需要连接一个 OneBot v11 实现。推荐使用 `reverse` 模式：OneBot 客户端连接本 chart 暴露的 Service `…-onebot:8765`；如果 OneBot 暂时留在集群外，则要单独暴露该 Service，或者改成 `forward` 模式并填可访问的 `onebot.url`。QQ 登录、设备锁、扫码和 OneBot 实现自身的升级需要单独处理。
5. **配置以 Helm values/ConfigMap overlay 为准。**
   本 chart 通过 `--patch` 传入一个 profile overlay，里面包含 `onebot` 插件行、模型路由等。这样可以重复部署、通过 GitOps 管理；在 Web Settings 里对这些字段的修改会被启动 overlay 覆盖，重启后不保留。需要长期使用 Settings 保存配置时，后续可以把配置迁移到 `$DSH_HOME` 的 profile patch（当前版本未实现该模式）。

## 镜像

镜像基线：

- `node:24.22.3-trixie`（DSH `engines.node` 要求 `^24.22.3 || >=26.13.1`）；
- `@deepseek-ai/dsh@0.3.0-rc.2`；
- `pnpm@10.15.1`（供 DSH 的插件管理使用，插件本身不依赖运行时安装）；
- `/opt/dsh-onebot` 中安装好 `@local/dsh-onebot` 及其 `@deepseek-ai/dsh-tools`、`@deepseek-ai/schemastery`、`ws` 依赖；
- 非 root 的 `node` 用户（UID/GID 1000），`/workspace` 和 `$DSH_HOME` 可写，根文件系统可设为只读；
- 入口把插件链接到 `$DSH_HOME/profiles/web/node_modules/@local/dsh-onebot`，这样 profile overlay 中的 `@local/dsh-onebot` 行可以解析。

GHCR 镜像：

```text
ghcr.io/baimeow/dsh-onebot
```

`.github/workflows/container.yml` 会在 `main`、`v*` tag 和手动触发时构建并推送：
- 推送 `vX.Y.Z` tag 时生成 `X.Y.Z`、`X.Y`、`sha-<commit>` 标签（应用独立 SemVer，与底层 `@deepseek-ai/dsh` 版本解耦）；
- 推送 `main` 时生成 `main`、`latest`、`sha-<commit>` 标签；PR 只构建不推送。
工作流使用 `GITHUB_TOKEN`（`packages: write`）登录 GHCR，不依赖任何仓库 Secret。
如果仓库或 GHCR 包是私有的，需要把包设为公开或为集群创建 imagePullSecret。

本地可以直接构建同款镜像：

```sh
docker build \
  --build-arg DSH_VERSION=0.3.0-rc.2 \
  -f deploy/Dockerfile \
  -t dsh-onebot:local .
```

如果需要其他 DSH 版本，同步修改 Dockerfile 的 `DSH_VERSION`、`dsh-onebot/package.json` 中 `@deepseek-ai/dsh-tools` 的版本，以及插件 `engines.dsh`，并重新运行插件测试。不要只改镜像标签。

## Kubernetes 部署

### 1. 准备 values（含 Secret）

Secret 由 chart 自动创建并管理，不需要提前手动 `kubectl create secret`。必须通过 `secret.data` 提供：

- `DEEPSEEK_API_KEY`：模型 provider 的 API key；
- `ONEBOT_ACCESS_TOKEN`：OneBot 连接的 access token（可用 `openssl rand -hex 32` 生成），同时填进 OneBot 实现的 token 配置。

如果 `dsh.model.apiKeyEnv` 或 `onebot.config.onebot.accessTokenEnv` 改成了别的变量名，`secret.data` 中也要有对应 key。**不要把含真实密钥的 values 文件提交到仓库**，可以通过已加入 `.gitignore` 的 `deploy/values.local.yaml` 或 `helm upgrade --set` 传入。

chart 默认 values **不包含个人 QQ 号、密钥或私有网关地址**：

- `secret.data` 中的必填密钥为空时，chart 会在渲染阶段直接报错；
- `onebot.config.allowedChats` 和 `admins` 是 `REPLACE_ME` 占位符；保留占位符时 chart 会拒绝渲染，避免误把机器人开放给所有聊天；
- `dsh.model.baseURL` 留空时使用官方 DeepSeek 端点；使用自定义 Anthropic-compatible 网关时再填写；
- 本地真实配置放在不提交的 `deploy/values.local.yaml`（已加入 `.gitignore`）。

复制并修改一个本地 values 文件，至少检查：

```yaml
image:
  repository: ghcr.io/baimeow/dsh-onebot
  # 留空默认使用 Chart.appVersion（例如 "0.2.0"）
  tag: ""

secret:
  data:
    DEEPSEEK_API_KEY: "replace-with-model-api-key"
    ONEBOT_ACCESS_TOKEN: "replace-with-random-token"

dsh:
  model:
    provider: deepseek-official
    name: deepseek-flash
    reasoningEffort: max
    # baseURL: "https://<your-compatible-gateway>/..."
    apiKeyEnv: DEEPSEEK_API_KEY

onebot:
  config:
    # 所有人只要在允许的聊天里就可以触发 DSH 后备；
    # 危险操作仍需要管理员 QQ 在 QQ 中批准（见插件 README）。
    allowedChats:
      - private:<你的QQ号>
      - group:<你的群号>
    admins:
      - "<管理员QQ号>"
    onebot:
      mode: reverse
      host: 0.0.0.0
      port: 8765
      accessTokenEnv: ONEBOT_ACCESS_TOKEN

persistence:
  dshHome:
    storageClass: <storage-class>   # 留空使用集群默认
    size: 10Gi
  workspace:
    storageClass: <storage-class>
    size: 5Gi
```

说明：

- 现在允许所有发送者触发 DSH 后备（`llm.allowedUsers: []`）；`allowedChats` 仍只允许私聊时，其他人在群里发消息不会触发，所以要把群聊键加入。插件已支持管理员批准危险操作，见 `dsh-onebot/README.md` 的“管理员审批”。
- 如果模型仍走当前网关，保留 `baseURL`；若改用官方 DeepSeek API，把它设为 `https://api.deepseek.com` 或删除（由 provider 默认值决定）。模型 ID 不是 `deepseek-flash` 时同时改 `dsh.model.name`。部署前请确认该 API key 对所选端点和模型有效。
- `onebot.config.onebot.mode: forward` 时，把 `url` 设为 Pod 能访问的 OneBot 正向 WS 地址；此时不会创建 OneBot Service。forward 模式同样需要 access token（放在 Secret 中）。

### 2. 安装

```sh
helm upgrade --install atri deploy/helm/dsh-onebot \
  --namespace dsh-bot \
  --create-namespace \
  -f my-values.yaml

kubectl -n dsh-bot rollout status deployment/atri-dsh-onebot
kubectl -n dsh-bot logs deployment/atri-dsh-onebot -c dsh -f
```

首次启动时：

- `$DSH_HOME/profiles/web` 由 DSH 自动初始化；
- 插件会按 `scaffold: true` 在空的 `/workspace` 创建 `AGENTS.md`、`bot/BOT.md` 和示例处理器；
- 如果使用已有的 workspace PVC，可以保留自己的处理器；建议只迁移 `AGENTS.md` 和 `bot/`（包括 `bot/data/state.json`），不需要把 `dsh-onebot/` 宿主源码放进工作区，宿主插件已经烘进镜像。

### 3. 访问 Web UI

Web 默认只通过 ClusterIP Service 暴露，没有 Ingress。使用 API server 转发即可，不需要也不建议直接暴露公网：

```sh
kubectl -n dsh-bot port-forward svc/atri-dsh-onebot-web 3080:3080
```

在另一个终端查看当前进程的带 token 启动地址：

```sh
kubectl -n dsh-bot logs deployment/atri-dsh-onebot -c dsh | grep 'dsh web:'
```

把日志里的回环地址替换成 `http://localhost:3080` 后访问一次带 `?token=...` 的链接；之后浏览器使用签名 Cookie。启动 URL 是进程凭据，不要把含 token 的日志发给不可信的人。

若确实要从集群外访问 Web UI：

- 配置入口代理（保留 Host，支持 WebSocket 升级，终止 TLS）；
- 在 values 中设置 `dsh.web.publicUrl`（例如 `https://bot.example.com/`）和 `dsh.web.trustedHosts`（例如 `["bot.example.com"]`）；
- 必要时限制来源 IP 或加一层有认证的反向代理。Web API 能触发代码执行，DSH 自带的启动 token/Cookie 只是最低认证层。

### 4. 连接 OneBot

默认 reverse 模式下，OneBot 实现应连接：

```text
ws://atri-dsh-onebot-onebot.dsh-bot.svc.cluster.local:8765/
```

并在 OneBot 实现的 access token 字段填入 Secret 中的 `ONEBOT_ACCESS_TOKEN`，或使用：

```text
ws://atri-dsh-onebot-onebot.dsh-bot.svc.cluster.local:8765/?access_token=<token>
```

如果 OneBot 在另一个 namespace，把 Service 名写完整；如果在集群外，默认 ClusterIP 不可达，需要额外暴露该 Service（例如 NodePort/LoadBalancer 或平台 TCP 入口），并评估 token 在外部链路上的传输安全。`onebot.allowedOrigins` 留空时会拒绝带浏览器 `Origin` 的升级，普通 OneBot 客户端不发送 `Origin`。

反向 WebSocket 的健康检查（有 token 时需带认证）：

```text
GET http://atri-dsh-onebot-onebot.dsh-bot.svc.cluster.local:8765/_onebot/health
```

期望响应包含 `"connections"` 和 `"settings":{"served":true}`。在反向监听地址为 `0.0.0.0` 时，插件要求配置 token；没有 token 会拒绝启动。

## 持久化与升级

- `dsh-home` PVC 保存 DSH 的 profile、设置、凭据文件（本部署不使用账号登录）、会话和 Workspace 索引；
- `workspace` PVC 保存代码处理器、`bot/data/state.json` 和工作区文档；
- chart 创建的 PVC 带 `helm.sh/resource-policy: keep`，`helm uninstall` 不会删除它们；
- DSH 版本升级可能涉及会话日志或 profile 迁移。先在副本/备份上验证，不要用旧镜像读取已升级的 `$DSH_HOME`；
- 升级插件时构建新镜像即可：入口每次启动都会重建 profile `node_modules` 中的插件符号链接，代码来自新镜像。插件配置仍在 values/overlay 中；
- 修改 `secret.data` 并执行 `helm upgrade` 会自动更新 Secret 和 `checksum/secret` 注解，触发 Pod 滚动重建。

## 安全边界

- 容器以 UID/GID 1000 运行、丢弃全部 capability、禁止提权、使用只读根文件系统和独立 `/tmp`；`HOME=/workspace`，避免只读 home 造成工具失败；
- 不自动挂载 Kubernetes ServiceAccount token；
- Web UI 和 OneBot 端口默认都不是公网入口；需要外部访问时自行加 Ingress/TLS/认证和 NetworkPolicy；
- Secret 只通过 `envFrom` 注入；本仓库的 values 和 Dockerfile 不包含 API key、OneBot token；
- 普通用户触发 DSH 后备时，写文件、Shell、插件管理、子代理/工作流、定时任务等工具在管理员批准前会被插件工具守卫拦截；`admins` 必须只包含可信 QQ；
- DSH 的 `permissionPreset: workspace-write` 依赖容器内可用的沙箱设施（Linux 上通常是 Landlock 等，取决于节点内核和运行时）。集群部署后必须实际验证一次 Agent 的文件写入和 Shell 工具调用；代码处理器本身仍在 DSH Host 进程内运行。

## 已验证与未验证

已在当前 Windows + Docker Desktop（linux/amd64）环境完成：

- 插件测试 20/20；`helm lint --strict` 和 `helm template`；渲染后的 ConfigMap overlay 通过 YAML 解析；
- 入口/包装脚本的 shell 语法检查；relay 的 TCP 转发烟测；probe 对 HTTP 401 的烟测；
- `docker build -f deploy/Dockerfile -t dsh-onebot:0.3.0-rc.2 .` 成功；镜像内 `dsh --version` 为 `0.3.0-rc.2`，并包含 `/opt/dsh-onebot` 及其实例化依赖；
- 容器以 `--read-only --tmpfs /tmp --cap-drop ALL`、两个独立数据卷启动：DSH Web 启动；未认证访问返回 401，编辑启动 URL 的 token 可拿到 200；`/_onebot/health`（带 token）返回 `settings.served: true`、4 个示例处理器，未带 token 返回 401；
- 使用 mock OneBot 客户端跑通 group/private ping、echo、帮助和 counter 的完整代码处理器场景（7/7）；工作区由插件 scaffold 创建；profile node_modules 中插件符号链接正确；Web 启动模块列表中包含 `@local/dsh-onebot/client.js`；
- 用 Helm 渲染出的真实 overlay 配置再次启动容器，OneBot health 和 mock `ping` 均通过。

尚未完成：

- **没有部署到任何真实集群。** 当前 kubeconfig 没有 current-context；chart 的 PVC、Service、探针、Pod 安全上下文和存储类尚未在 Kubernetes 上实际运行；
- 没有用真实 API key 验证容器内的模型调用、DSH 后备会话、管理员审批工具守卫和 DSH 沙箱（本地烟测使用 dummy key 和 mock OneBot）；
- 当前镜像按 `linux/amd64` 构建；目标集群如果是 `arm64`，需要 `docker buildx build --platform linux/arm64` 重新构建；
- Settings 页面：已验证客户端模块进入 Web boot 列表，但没有用浏览器可视化确认页面布局。

接入集群后请重点验证：

1. Pod 日志出现 `dsh web:`，用日志 token 经 `port-forward` 能打开 Web UI，Settings 中出现 **OneBot 机器人**；
2. 配置真实 Secret 后，非管理员普通聊天能触发 DSH 后备；要求修改处理器时管理员 QQ 收到确认消息，`/approve <编号>` 后才执行，未批准时工具守卫拒绝写/执行工具；
3. 反向 WS 连接建立后，`/_onebot/health` 中的 connections 非空，`ping` 回复 `pong`；
4. DSH 会话实际执行一次文件修改和 Shell 工具，确认节点内核/运行时的 Landlock 等沙箱设施可用；
5. 在集群内确认 Web UI 的 Host/Origin 策略；默认用 `kubectl port-forward`（Host 为 localhost），不要直接通过未配置 `trustedHosts` 的 Service/Ingress 打开。

## 可调参数速查

`values.yaml` 里比较常用的字段：

| 字段 | 作用 |
| --- | --- |
| `secret.data` | 写入 chart 自动创建的 Secret 的环境变量键值对（默认需含 `DEEPSEEK_API_KEY` 和 `ONEBOT_ACCESS_TOKEN`） |
| `dsh.web.port` / `dsh.web.service.port` | 容器内 Web 端口与 Service 端口；DSH 自己始终监听 `127.0.0.1` |
| `dsh.model.*` | 默认模型 provider、模型 ID、推理强度和 API base URL |
| `dsh.web.trustedHosts` / `dsh.web.publicUrl` | 通过外部 hostname/Ingress 访问 Web 时需要 |
| `onebot.config.allowedChats` / `admins` | 谁可以触发机器人、谁可以审批 |
| `onebot.config.onebot.mode` / `url` | reverse/forward 及正向 WS 地址 |
| `onebot.config.onebot.port` | 反向 WS 端口（同时是 Service 端口） |
| `persistence.*` | 两块 PVC 的存储类、大小或已有 PVC |
| `resources` | Pod 资源 |

## 参考资料

- 本地安装的 `@deepseek-ai/dsh@0.3.0-rc.2` 文档：`docs/user/guide/public-deployments.zh.md`、`docs/user/guide/providers.zh.md`、`@deepseek-ai/dsh-web-app` 与 `@deepseek-ai/dsh-headless` 的 README；
- 社区容器/Kubernetes 打包参考：[runzhliu/deepseek-harness-docker](https://github.com/runzhliu/deepseek-harness-docker)（非官方镜像和 chart；本实现复用了其“回环监听 + TCP relay、DSH_HOME 持久化、非 root”的思路）；
- DSH 上游仓库：[deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)。
