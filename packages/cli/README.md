# ToolPlane CLI (`@toolplane/cli`)

使用 `tp` CLI、stdio MCP Server 或 REST API，从外部终端、脚本、CI 或 AI 客户端（Claude Code / Cursor / OMP 等）管理 ToolPlane 工作区与 Agent。

---

## 1. 准备个人 API Token

在 ToolPlane 控制台 **Settings → API Tokens** 创建一个**个人账号级 API Token**（不支持 Toolkit Token）。

---

## 2. 登录与配置

配置优先级：命令行参数 > 环境变量 > 本地配置文件 `~/.config/toolplane/config.json`（权限 `0600`）。

```bash
# 方式 A：一次性登录并保存配置
pnpm tp login \
  --url https://your-toolplane.example.com \
  --token <personal-api-token> \
  --workspace <workspace-slug>

# 方式 B：通过环境变量
export TOOLPLANE_URL="https://your-toolplane.example.com"
export TOOLPLANE_TOKEN="<personal-api-token>"
export TOOLPLANE_WORKSPACE="<workspace-slug>"

# 查看 / 修改 / 清空本地配置（Token 会自动脱敏）
pnpm tp config show
pnpm tp config set --workspace <workspace-slug>
pnpm tp config clear
```

> 若将 `packages/cli` 链接到全局 PATH，可直接使用 `tp ...` 替代 `pnpm tp ...`。

---

## 3. CLI 常用工作流

所有命令默认输出结构化 JSON，便于脚本与 AI 解析。

```bash
# 1. 查看可访问的工作区
pnpm tp workspaces

# 2. 自省服务端全部可执行动作及精确 JSON Schema（可按域过滤）
pnpm tp catalog
pnpm tp catalog agents

# 3. 一次性查询当前工作区所有可绑定资源 ID（Providers / MCP / Skills / Toolkits / Sandboxes / Knowledge / Pi Packages）
pnpm tp workspace resources

# 4. 创建 Agent 并直接发布 Revision v1（立即可对话）
pnpm tp agents create \
  --name "Ops Assistant" \
  --provider "<providerId>" \
  --model "<modelId>" \
  --prompt "You help manage workspace deployments." \
  --skills "<skillId1>,<skillId2>" \
  --deployments "<deploymentId>" \
  --optional-tools web_search,web_fetch,memory_retain,memory_recall \
  --publish

# 5. 更新 Agent 配置并立即发布新 Revision
pnpm tp agents update "<agentId>" --max-steps 30 --prompt "Updated prompt" --publish

# 6. 单独预览权限变更、发布或回滚 Revision
pnpm tp agents preview "<agentId>"
pnpm tp agents publish "<agentId>"
pnpm tp agents revisions "<agentId>"
pnpm tp agents rollback "<agentId>" --revision "<revisionId>"

# 7. 直接给已发布 Agent 发消息
pnpm tp agents chat "<agentId>" --message "列出当前异常的 MCP 部署"

# 8. 管理其他工作区资源
pnpm tp providers list
pnpm tp providers create --name "OpenAI" --format openai --base-url "https://api.openai.com/v1" --api-key "$OPENAI_API_KEY" --models "gpt-4.1,gpt-4.1-mini"
pnpm tp mcp list
pnpm tp mcp create --config-file ./mcp.json
pnpm tp mcp restart "<deploymentId>"
pnpm tp plugins catalog
pnpm tp plugins install "<listingId>"
pnpm tp skills create --name "Release Check" --description "Pre-release checks" --content "# Checklist"
pnpm tp sandboxes list
pnpm tp knowledge list
pnpm tp logs runs --agent "<agentId>" --limit 20
```

---

## 4. 万能调用（覆盖服务端所有动作）

`tp catalog` 列出的任意动作均可通过 `tp call` 直接执行：

```bash
pnpm tp call agents.triggers.create --input '{
  "agentId": "<agentId>",
  "kind": "cron",
  "name": "Daily Digest",
  "cron": "0 9 * * *",
  "timezone": "Asia/Shanghai",
  "prompt": "Summarize yesterday runs"
}'

# 也支持从文件或 stdin 读取 JSON
pnpm tp call agents.update --file ./agent-patch.json
cat ./agent-patch.json | pnpm tp call agents.update --file -
```

---

## 5. 作为 stdio MCP Server 接入外部 AI 客户端

在 Claude Code、Cursor、OMP 等支持 stdio MCP 的客户端中添加：

```json
{
  "mcpServers": {
    "toolplane": {
      "command": "node",
      "args": ["packages/cli/bin/tp.mjs", "mcp-server"],
      "env": {
        "TOOLPLANE_URL": "https://your-toolplane.example.com",
        "TOOLPLANE_TOKEN": "<personal-api-token>",
        "TOOLPLANE_WORKSPACE": "<workspace-slug>"
      }
    }
  }
}
```

暴露的 4 个 MCP 工具：
- `tp_workspaces`：列出可访问的工作区
- `tp_catalog`：按域自省所有可用控制面动作与 JSON Schema
- `tp_resources`：一键查询工作区内全部可绑定资源 ID
- `tp_execute`：执行任意控制面动作（`{ action, input, workspace? }`）

---

## 6. 直接调用 REST API

所有接口均要求账号级鉴权（`Authorization: Bearer <personal-api-token>` 或同源 Session Cookie；**拒绝 Toolkit Token**）：

- **工作区列表**：`GET /api/v1/workspaces`
- **统一动作目录与执行**：
  - `GET /api/v1/workspaces/[slug]/control[?domain=agents]`
  - `POST /api/v1/workspaces/[slug]/control`（Body：`{ "action": "agents.create", "input": { ... } }`）
- **标准 RESTful 资源端点**：
  - `GET / POST /api/v1/workspaces/[slug]/agents`
  - `GET / PATCH / DELETE /api/v1/workspaces/[slug]/agents/[agentId]`
  - `POST /api/v1/workspaces/[slug]/agents/[agentId]/clone`
  - `POST /api/v1/workspaces/[slug]/agents/[agentId]/revisions/{preview,publish,rollback}`
  - `GET / POST /api/v1/workspaces/[slug]/providers`、`GET / PATCH / DELETE .../providers/[providerId]`
  - `GET / POST /api/v1/workspaces/[slug]/mcp`、`GET / PATCH / DELETE .../mcp/[deploymentId]`、`POST .../mcp/[deploymentId]/lifecycle`
  - `GET / POST /api/v1/workspaces/[slug]/skills`、`GET / PATCH / DELETE .../skills/[installId]`
  - `GET /api/v1/workspaces/[slug]/sandboxes`、`GET / PATCH / DELETE .../sandboxes/[sandboxId]`

---

## 7. 能力域与权限速查

| 域 (`domain`) | 代表动作 | 所需权限 (`capability`) |
| --- | --- | --- |
| `workspace` | `workspace.get`, `workspace.resources`, `workspace.update`, `workspace.members.*`, `workspace.invitations.revoke` | `read` / `resources`（成员管理需 Owner） |
| `agents` | `agents.list/get/create/update/clone/delete`, `agents.revisions.{list,preview,publish,rollback}`, `instructions`, `optional_builtin_tools`, `stream_rules`, `subagents`, `computer`, `desktop`, `budget`, `memories`, `triggers`, `channels`, `chat.send` | `read` / `agents` |
| `providers` | `providers.list/get/create/update/delete`, `providers.models.{set,add,update,delete}` | `read` / `resources` |
| `mcp` | `mcp.list/get/inspect_tools/create/rename/lifecycle/set_env/set_tool_exposure/set_sandbox_placement/call_tool/delete` | `read` / `resources` |
| `plugins` | `plugins.sources.*`, `plugins.catalog.list`, `plugins.installs.{list,install,update,set_env,remove}` | `read` / `plugins` |
| `skills` | `skills.list/get/create/update/import_github/delete` | `read` / `resources` |
| `sandboxes` | `sandboxes.list/get/rename/lifecycle/delete` | `read` / `resources` |
| `knowledge` | `knowledge.list/get/create/update/delete`, `knowledge.documents.{add_text,delete}`, `knowledge.agents.set`, `knowledge.search` | `read` / `resources` |
| `assistants` | `assistants.list/create/update/delete` | `read` / `agents` |
| `logs` | `logs.agent_runs`, `logs.mcp_calls` | `read` |
