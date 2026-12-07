# ToolPlane 项目介绍

> 统一管理 MCP、Skill 和 Pi 插件，在持久沙箱中运行 Agent，通过 API 与消息渠道集成。

ToolPlane 是一个自托管的 AI 工具与 Agent 平台，以工作区组织工具、技能、模型和运行环境。实例凭据、工作区数据与托管运行时由部署者管理。

[中文开发文档](https://asharca.github.io/toolplane-docs/docs/zh) · [运行与维护](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/RUNTIME_OPERATIONS) · [文档源码](https://github.com/asharca/toolplane-docs)

## 核心能力

- **MCP 管理**：从目录或自定义配置部署服务，支持 npm、PyPI、GitHub 和 Docker 来源。
- **GitHub 插件中心**：从固定 GitHub 提交捕获版本化 Pi 插件，包含 Skill、prompt、extension 或 theme；先添加到工作区，再由 Agent 审阅并应用。支持 v3 多插件索引与单插件仓库，不接受旧 v2 组合包；旧 Toolkit 执行、令牌和外部插件客户端分发已退役。
- **Agent 执行**：使用 Pi SDK（`pi-sdk`），审查并应用不可变修订后，每个智能体复用一个持久沙箱，会话分别保留工作目录、原生历史和插件版本。模型、技能、MCP 与插件直接绑定平台资源，子智能体通过平台 A2A 委派。OMP 等退役运行时仅保留允许范围内的只读历史；Hermes 记录由退役迁移移除，需在升级前另行归档。OMP 配置只转换为需重新授权的 Pi 草稿，不能直接恢复执行。
- **沙箱与设备**：管理 Docker 沙箱，通过 Connector 连接自己的电脑，或通过 ADB 桥接 Android。
- **观测与集成**：查看调用、延迟和错误，通过 MCP、API 或消息渠道接入。

## 工作方式

```mermaid
flowchart TB
  GitHub["GitHub 固定提交"] --> Package["不可变 Pi 插件制品"]
  Package -->|审查并应用| Revision["Agent 修订"]
  MCP["MCP 服务 · 显式工具授权"] --> Revision
  Revision --> Session["Pi 会话 · 固定修订"]
  Session --> Sandbox["会话独立 gVisor 沙箱 · 互不共享"]
```

Agent 会话固定已应用的修订，后续包更新不会自动改变现有会话。能力审查、运行时限制与历史数据边界见[运行时文档](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/AGENT_RUNTIMES)。

A2A 文件发布与接收保留协议中的原始文件名（含中文），仅磁盘存储路径使用安全名称；下载响应通过 UTF-8 `filename*` 保留原名。历史记录中已被改写的文件名不会自动恢复。

智能体与助手的会话列表滚动条位于各自侧栏最右缘，仅在滚动时显示，停止约 800 毫秒后隐藏；隐藏时保留滚动条占位，避免列表宽度跳变。

## 快速开始

获取项目并准备配置；已有 `.env` 时请保留原配置：

```bash
git clone https://github.com/asharca/ToolPlane.git
cd ToolPlane
test -f .env || cp .env.example .env
```

启动前，将 `.env` 中的 `AUTH_SECRET` 替换为随机密钥，可用 `openssl rand -base64 32` 生成。

### Docker 部署

需要 Docker Compose。将 `NEXT_PUBLIC_APP_URL` 设为实际访问地址；本机体验可使用默认的 `http://localhost:10030`。

```bash
docker compose pull app lsp-tools-image
docker compose up -d
```

应用默认端口为 `10030`。公网部署前，请配置 HTTPS、端口访问控制及备份，详见[运行与维护](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/RUNTIME_OPERATIONS)。

Compose 同时准备独立的 LSP 依赖镜像 `ghcr.io/asharca/toolplane-lsp-tools:1`；该准备容器立即退出，语言服务器仅在获授权的 Agent 沙箱中运行。可通过 `TOOLPLANE_LSP_TOOLS_IMAGE` 固定到已发布的应用版本标签或私有镜像；不使用 Compose 时，首个启用 LSP 的修订会在应用连接的 Docker daemon 上拉取该镜像。沙箱内不联网安装依赖，也不因准备镜像而自动启用工具。

容器化应用的原生能力预检还需要专用 `TMPDIR` 与 daemon 宿主同路径挂载；启动 Compose 本身不证明 Agent 已可执行。Pi 运行时镜像（`src/lib/agents/pi-version.ts` 中的 `PI_RUNTIME_IMAGE`，当前为 `ghcr.io/asharca/toolplane:pi-capture-1.5.2-debugpy-1.8.17-r1`）无需手动构建：应用启动和每次使用前都会在其连接的 daemon 上检查，缺失（包括被 `docker image prune -a` 清理）时自动拉取。离线或无法访问 ghcr.io 的部署须提前用 `docker pull` 或 `docker load` 在该 daemon 上载入同名镜像。默认沙箱和 LSP 使用独立镜像，按[工具镜像部署](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/RUNTIME_OPERATIONS#agent-工具镜像部署)及[运行时运维](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/RUNTIME_OPERATIONS)准备后，实际创建／应用修订并执行一次原生工具。

### 本地开发

需要 Node.js **≥26.12.1**、pnpm 和 Docker。在 `.env` 中使用以下本地地址：

```dotenv
DATABASE_URL="postgresql://mcp:mcp@localhost:5433/toolplane?schema=public"
NEXT_PUBLIC_APP_URL="http://localhost:3000"
```

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d postgres
pnpm install --frozen-lockfile
pnpm db:generate
pnpm db:migrate
pnpm dev
```

访问 `http://localhost:3000`。可选执行 `pnpm db:seed` 创建本地演示账户 `smoke@example.com` / `password123`；不要在生产数据库运行演示种子。种子只创建未授权的 Pi 草稿与停止状态模板，不创建插件中心内容、发布版本、凭据、API token 或运行进程；已有账户与草稿不重置。资源从 GitHub 仓库同步后，仍须配置并显式 Prepare／审阅／Apply。

`pnpm install` 自动安装仓库的 Git hooks；已有 checkout 可运行 `pnpm hooks:install`。安装器不覆盖其他 `core.hooksPath` 配置，无 `.git` 的镜像依赖层和发布归档跳过安装。

- **pre-commit**：在临时目录中检查 Git index 的文件快照，并从 index 读取 `package.json`、`biome.json` 和 `.gitignore`，确保 React/Next 规则及忽略设置与待提交内容一致；使用 Biome 校验语法、lint 和格式，不自动修改工作区或暂存内容，支持部分暂存。
- **pre-push**：要求推送当前 `HEAD` 且已跟踪文件无未提交变更，运行 `pnpm check`（`biome ci . --error-on-warnings`、Next 路由类型生成和 TypeScript 检查）。先执行 `pnpm db:generate` 准备 Prisma 类型；不连接数据库或运行迁移。
- 普通 PR 的必需检查只有 `validate`：运行 `pnpm check`，不启动数据库、不应用迁移、不跑测试或构建，不额外设置作业超时。通过减少检查内容及缓存依赖、TypeScript 增量结果缩短实际耗时。完整测试、三平台 connector、Docker 与制品验证通过手动运行 `ci` 并勾选 `full` 触发，SSH 实机通过手动运行 `sandbox-ssh` 触发；正式发布仍构建镜像与运行制品。
- lint 和 formatter 统一使用锁定版本的 Biome，不再运行 ESLint/Prettier。`biome.json` 使用推荐规则，不保留迁移期的 warning 降级；提交、推送和 CI 均阻断 error、warning、语法和格式问题。明确的框架约束或安全处理仅允许带原因的局部例外，不批量添加忽略注释。
- 编辑器安装官方 `biomejs.biome` 扩展并将其设为 JS/TS/JSON/CSS 的默认 formatter，可启用保存时格式化。import 自动整理暂不启用，避免工具迁移改变导入顺序。
- 格式化覆盖 Biome 支持的仓库文件；生成目录和原始测试 fixtures 不参与。Markdown/MDX、YAML、Python、SQL、Prisma 等不由本配置格式化，不额外引入第二套 formatter。

## 使用入口

工作区 owner/admin 在插件中心登记 GitHub 来源。多插件仓库使用 `schemaVersion: 3` 的 `registry.json`，每项提供插件 ID 与目录，版本来自对应 Pi `package.json`；单插件仓库可直接使用根目录 Pi 包。旧 v2 组合包需迁移，不再按包内 MCP／Agent／Assistant 成员分发。官方来源为 [`asharca/toolplane-plugins`](https://github.com/asharca/toolplane-plugins)。同步只捕获固定提交；添加到工作区不授予执行权，Agent 须审阅并应用修订。工作区更新可触发已绑定 Agent 自动跟随，新增权限或代码变化仍须审核，现有会话继续固定原版本。完整协议、私有来源及签名 Webhook 见[插件中心运维](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/RUNTIME_OPERATIONS#user-content-github-插件中心)。

外部 AI 客户端通过 **Agents → Connect AI** 获取[Agent Control MCP](https://asharca.github.io/toolplane-docs/docs/zh/api/docs/AGENT_CONTROL_MCP) 配置，使用账户级个人 API Token；这不是旧插件客户端分发，也不恢复 Toolkit 令牌。公共 Agent Endpoint 当前不支持发布或新执行，不能用公共服务凭据替代账户令牌。

设备连接请使用沙箱页面生成的 Connector 命令；支持范围、系统要求及屏幕访问方式见[沙箱与连接器](https://asharca.github.io/toolplane-docs/docs/zh/guides/docs/SANDBOXES)。连接器以本地用户权限运行，不等同于隔离容器。

工作页的普通聊天可在菜单中确认删除；渠道会话不提供删除入口。侧栏位置调整使用拖动，不再提供 Move up / Move down 等菜单移动操作。

Work 侧栏将频道会话与收到的 A2A 任务分别收进智能体下的「频道」「A2A」可折叠分组。同一工作区的所有已登录成员均可只读查看这些会话、实时输出与任务附件，不要求是任务发起人；Agent 发布新修订不影响保留历史的读取。普通私有聊天、Work 等入口根任务仍仅对原发起人开放，其委派出去的 A2A 子任务可共享查看。查看不授予回复、审批、取消或重试权限，匿名与跨工作区访问仍被拒绝。

A2A 任务结束后，重新打开或刷新会话仍可展开已保存的工具调用过程（包括 MCP 调用参数与结果），不依赖当前页面或短期内存回放。过程展示沿用已有有界记录与脱敏规则；未保存或已清理的历史无法补回。

## 开发命令

| 命令 | 用途 |
|---|---|
| `pnpm dev` | 启动开发服务 |
| `pnpm lint` / `pnpm lint:fix` | Biome lint / 安全自动修复（不启用 unsafe） |
| `pnpm format` / `pnpm format:check` | 全仓格式化 / 只检查格式 |
| `pnpm check:staged` / `pnpm check` | 暂存区检查 / 全量 Biome 与类型检查 |
| `pnpm test` | 串行运行核心功能与安全边界测试 |
| `pnpm test:coverage` | 可选：运行核心测试并生成覆盖率报告，不设全仓百分比门槛 |
| `pnpm build` | 生产构建 |
| `pnpm db:migrate` / `pnpm db:studio` | 开发数据库迁移与查看 |
| `pnpm connector:dev` | 调试设备连接器 |

测试集中保护身份与工作区隔离、Pi/Assistant 执行、不可变修订与凭据授权、会话/Work/A2A 生命周期、MCP 接入以及文件与恢复边界。普通页面、样式、文案、内部函数转发和数据库查询形状不作为永久测试目标；保留的前端测试验证失败恢复、输入保留与错误修订不可应用等核心状态转换。

默认 CI 不运行完整 `pnpm test`，不追求全仓覆盖率数字。完整验证可手动运行 `ci` 并设置 `full=true`，或在本地运行 `pnpm test`；覆盖率报告不能代表外部容器或子进程内部的覆盖率。集成测试需要独立的 pgvector PostgreSQL 测试库，先生成 Prisma Client 并应用迁移，不能使用业务数据库。完整运行时检查还须按[运维指南](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/RUNTIME_OPERATIONS#agent-工具镜像部署)准备 SDK 捕获、LSP、debugpy 和浏览器沙箱镜像；具体触发条件以 [CI 工作流](.github/workflows/ci.yml) 为准。

完整 CI 将测试分为三个独立 runner，每个分片使用自己的 PostgreSQL 和 Docker，分片内仍串行；构建、静态检查与运行制品验证独立并行执行，不减少测试覆盖。发布在镜像构建完成后才打包运行制品，避免生成的校验和污染 Docker context；构建缓存使用 `mode=min` 限制导出范围，代价是冷构建可能需要重新执行中间阶段。

## 文档

文档站是独立的 [GitHub Pages 站点](https://asharca.github.io/toolplane-docs/docs/zh)，中文优先，描述当前开发中的功能，不是稳定生产版本的承诺；部署者应结合实际运行版本阅读。公开文档唯一维护源为 [`asharca/toolplane-docs`](https://github.com/asharca/toolplane-docs) 的 `content/`，通过该仓库的 PR 更新，不在应用仓库维护第二份正文。根目录 `README.md` 仍介绍本项目，`CHANGELOG.md` 仍由本仓库 CI/CD 生成。

应用原 `/docs` 入口跳转至独立站，已有 `/docs/{zh|en}/{guides|developers|api}/{topic}` 路径在 `/toolplane-docs` 基路径下保留。运行中实例的 `/docs-api` 与 `/api/v1/openapi.json` 继续提供该实例的交互式 API 参考与 OpenAPI 定义，与独立站的开发文档区分。

| 主题 | 入口 |
|---|---|
| 架构与运行时 | [Pi 内核与历史边界](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/AGENT_RUNTIMES) |
| 日常 Agent 操作 | [工作台与工具](https://asharca.github.io/toolplane-docs/docs/zh/guides/docs/AGENT_WORKBENCH) · [统一入口与交互](https://asharca.github.io/toolplane-docs/docs/zh/guides/docs/A2A_INGRESS_APPROVALS) |
| 工具与客户端 | [文档索引](https://asharca.github.io/toolplane-docs/docs/zh) · [沙箱与连接器](https://asharca.github.io/toolplane-docs/docs/zh/guides/docs/SANDBOXES) |
| 对外集成 | [Agent Control MCP](https://asharca.github.io/toolplane-docs/docs/zh/api/docs/AGENT_CONTROL_MCP) · [公共 API](https://asharca.github.io/toolplane-docs/docs/zh/api/docs/AGENT_PUBLIC_API) · [消息渠道](https://asharca.github.io/toolplane-docs/docs/zh/guides/docs/AGENT_MESSAGING_PLATFORMS) |
| 部署与维护 | [升级与恢复](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/RUNTIME_OPERATIONS) · [日志与审计](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/OBSERVABILITY) |

完整目录见[文档索引](https://asharca.github.io/toolplane-docs/docs/zh)。ToolPlane 需要单个持续运行的应用进程，不适合 Serverless，也不要让多个实例同时操作同一运行域。
