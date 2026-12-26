# ToolPlane

> 自托管的 Agent 工作台：用自己的模型订阅，在每个会话独立的沙箱里运行 Agent，从聊天软件或任意浏览器派任务；MCP、Skill 和插件固定到 GitHub 提交，审查后才生效。

[English](README.en.md) · [中文文档](https://asharca.github.io/toolplane-docs/docs/zh) · [运行与维护](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/RUNTIME_OPERATIONS) · [官方插件](https://github.com/asharca/toolplane-plugins)

## 特性

- **用已有订阅**：Claude Pro/Max、ChatGPT（Codex）、GitHub Copilot 通过 OAuth 登录；也支持 API Key 与 OpenAI／Anthropic 兼容端点。
- **随处派任务**：浏览器 Work 工作台；Telegram、飞书、QQ、微信、Discord、Slack 消息渠道；外部应用（OpenAI 兼容 API 与可嵌入网页的零后端 `<script>` 悬浮助手）；Claude Code、Codex 等 MCP 客户端通过 [Agent Control MCP](https://asharca.github.io/toolplane-docs/docs/zh/api/docs/AGENT_CONTROL_MCP) 调用 Agent；Agent 之间通过 A2A 委派。
- **会话级隔离**：每个会话独占一个 gVisor 沙箱和工作卷，互不共享可写数据；也可通过 Connector 接入自己的电脑，或经 ADB 桥接 Android。
- **先审查，后执行**：插件只从固定 GitHub 提交捕获，入库前扫描凭据；添加到工作区不授予执行权，Agent 审阅并应用不可变修订后才获得能力。新增 MCP 权限或代码变化须重新审核，进行中的会话继续固定原版本。
- **直接用社区 Skill**：插件来源可以是 `registry.json` 多插件仓库、单个 Pi 包，或只含 `SKILL.md` 目录的 Agent Skills 仓库。
- **可观测**：查看 MCP 调用、延迟、错误与运行日志。

## 工作方式

```mermaid
flowchart LR
  Source["GitHub 固定提交<br/>Pi 包 · Agent Skills"] -->|扫描 · 捕获| Plugin["不可变插件版本"]
  MCP["MCP 服务 · 显式工具授权"] --> Revision
  Plugin -->|审阅并应用| Revision["Agent 修订"]
  Entry["Work · 消息渠道 · MCP 客户端 · A2A"] --> Session
  Revision --> Session["Pi 会话 · 固定修订"]
  Session --> Sandbox["会话独立 gVisor 沙箱"]
```

能力审查、运行时限制与历史数据边界见[运行时文档](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/AGENT_RUNTIMES)。

## 快速开始

需要 Docker Compose。已有 `.env` 时请保留原配置：

```bash
git clone https://github.com/asharca/ToolPlane.git
cd ToolPlane
test -f .env || cp .env.example .env
# 将 .env 中的 AUTH_SECRET 换成 `openssl rand -base64 32` 的输出，
# NEXT_PUBLIC_APP_URL 设为实际访问地址（本机默认 http://localhost:10030）
docker compose pull app lsp-tools-image
docker compose up -d
```

打开 `http://localhost:10030` 注册账户，按工作区首页引导添加模型提供商（订阅 OAuth 或 API Key）并创建 Agent，应用修订后即可对话。

- Pi 运行时镜像在应用启动和每次使用前检查，缺失时自动拉取；离线部署须提前在同一 Docker daemon 上载入。
- Compose 启动成功不代表 Agent 已可执行：首次应用修订后，请实际执行一次工具确认沙箱可用。
- 公网部署前配置 HTTPS、端口访问控制与备份。镜像、沙箱与升级恢复见[运行与维护](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/RUNTIME_OPERATIONS)。
- ToolPlane 需要单个持续运行的应用进程，不适合 Serverless，也不要让多个实例同时操作同一运行域。

## 版本与升级

从 `v0.x` 之后的首个版本起，发布采用 UTC 日历版本 `YYYY.MM.MICRO`。月份不补零，每月从 0 开始，例如 `v2026.12.0` → `v2026.12.1` → `v2027.1.0`。Git 标签和 GitHub Release 带 `v`，固定容器镜像时使用 `ghcr.io/asharca/toolplane:2027.1.0` 这样的完整数字版本。历史标签和制品保留。升级前请阅读[发布说明](https://github.com/asharca/ToolPlane/releases)中的不兼容变更和迁移步骤，不能从版本号判断兼容性。

## 参与开发

需要 Node.js **≥26.12.1**、pnpm 和 Docker。`.env` 中使用本地地址：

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

`pnpm db:seed` 可创建本地演示账户 `smoke@example.com` / `password123`，不要在生产数据库运行。

| 命令 | 用途 |
|---|---|
| `pnpm check` | Biome 与 TypeScript 检查（PR 必需检查 `validate` 运行它） |
| `pnpm lint:fix` / `pnpm format` | 安全自动修复 / 格式化 |
| `pnpm test` | 核心功能与安全边界测试，需独立的 pgvector 测试库 |
| `pnpm build` | 生产构建 |
| `pnpm db:studio` | 查看开发数据库 |
| `pnpm connector:dev` | 调试设备连接器 |

`pnpm install` 会安装 Git hooks：pre-commit 用 Biome 检查暂存内容，pre-push 运行 `pnpm check`。完整测试、Connector 三平台与 Docker 制品检查通过手动运行 `ci` 并设置 `full=true` 触发，见[发布与 CI](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/RELEASES)。贡献前请阅读 [AGENTS.md](AGENTS.md)。

## 文档

| 主题 | 入口 |
|---|---|
| 架构与运行时 | [Pi 内核与历史边界](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/AGENT_RUNTIMES) |
| 日常 Agent 操作 | [工作台与工具](https://asharca.github.io/toolplane-docs/docs/zh/guides/docs/AGENT_WORKBENCH) · [统一入口与交互](https://asharca.github.io/toolplane-docs/docs/zh/guides/docs/A2A_INGRESS_APPROVALS) |
| 插件中心 | [来源格式与审核](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/RUNTIME_OPERATIONS#user-content-github-插件中心) |
| 沙箱与设备 | [沙箱与连接器](https://asharca.github.io/toolplane-docs/docs/zh/guides/docs/SANDBOXES) |
| 对外集成 | [外部应用](https://asharca.github.io/toolplane-docs/docs/zh/api/docs/EXTERNAL_APPS) · [Agent Control MCP](https://asharca.github.io/toolplane-docs/docs/zh/api/docs/AGENT_CONTROL_MCP) · [公共 API](https://asharca.github.io/toolplane-docs/docs/zh/api/docs/AGENT_PUBLIC_API) · [消息渠道](https://asharca.github.io/toolplane-docs/docs/zh/guides/docs/AGENT_MESSAGING_PLATFORMS) |
| 部署与维护 | [升级与恢复](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/RUNTIME_OPERATIONS) · [日志与审计](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/OBSERVABILITY) |

文档站描述当前开发分支，不是稳定版承诺；唯一维护源为 [`asharca/toolplane-docs`](https://github.com/asharca/toolplane-docs)。运行中实例的 `/docs-api` 与 `/api/v1/openapi.json` 提供该实例自身的 API 参考。
