# Agent、A2A、模型与 MCP

使用方式和记录规则见[错题本索引](../LESSONS.md)。

### TP-L072：同形状的屏幕工具不能指向不同屏幕，靠提示词区分会选错

**规则**：给模型的工具里，按坐标操作整块屏幕的工具每个目标只能有一个，名字要直接说明目标。截图能否到达模型，要按模型的实际输入能力实测，不能只看界面里有没有显示截图。

- **错误与原因（2026-12-01，用户反馈截到的不是专属电脑屏幕）**：会话沙箱的 `desktop_computer` 与电脑的 MCP `desktop` 参数几乎相同，模型看到的电脑工具名是 `mcp__sN_tM__desktop`，`desktop_computer` 光看名字反倒更像“电脑”。模型拿它去截专属电脑，截到的是会话沙箱的浏览器桌面。补了提示词后用户仍判断不可靠，最终删除 `desktop_computer`，把网页能力补进浏览器工具并改名为 `browser`，电脑工具改名为 `computer`。同一轮排查还发现 Pi 模型配置把所有模型都声明为只接收文本，截图虽然显示在对话里，模型却从未收到。
- **下次怎么验证**：新增屏幕类工具时，列出同一会话里所有能截图或按坐标操作的工具及其目标，确认每个目标只有一个；用支持图片输入的模型跑一轮真实 Work，确认它能描述截图内容，并用只接收文本的模型确认提示词会说明看不到截图。
- **约束层（结构）**：会话沙箱只注册 [`pi-desktop-tools.mjs`](../scripts/pi-desktop-tools.mjs) 的 `browser`／`desktop_request_takeover`；`computer` 只出现在 `vm` 沙箱的 [`sandbox-tool-catalog.mjs`](../scripts/sandbox-tool-catalog.mjs)。模型输入能力由 [`model.ts`](../src/lib/agents/model.ts) 的 `modelImageInputSupported` 决定，并经 `buildPiModelsConfig` 传给 Pi。
- **确认日期**：2026-12-01。

### TP-L075：A2A 文件引用同时携带 `data` 与 `metadata.toolplaneFileId`，渲染产物必须先解析文件句柄再处理结构化 `data`

**规则**：解析 A2A `outputs` 或其他非回复产物时，必须先通过 `a2aWireContentParts` 识别带 `metadata.toolplaneFileId`（或内联 `raw` Base64）的文件引用，再回退到纯文本 `.md` 与结构化 JSON（`part.data`）。单测夹具构造产物 `Part` 时应同时包含协议实际写出的 `data: { toolplaneFileId }` 与 `metadata: { toolplaneFileId }`，避免只写 `metadata` 而掩盖分支遮蔽。

- **错误与原因（2026-12-02，线上 A2A 任务产物列表全显示为 `*.json`）**：[`makeTaskFilePart`](../src/lib/a2a/files.ts) 与 [`task-files.ts`](../src/lib/a2a/task-files.ts) 为兼容客户端读取，`toolplane-outputs` 里的每个文件分片会同时写入 `data: { toolplaneFileId }` 与 `metadata: { toolplaneFileId }`；但 [`a2aDeliverableParts`](../src/lib/conversation/a2a-parts.ts) 在调用 `a2aWireContentParts` 之前先命中了 `if (part.data && typeof part.data === "object")`，导致所有 CSV/Markdown 等真实文件都被提前序列化成只含 `{"toolplaneFileId":"..."}` 的 `*.json`。
- **下次怎么验证**：在 [`conversation-workflow-projection.test.ts`](../tests/unit/conversation-workflow-projection.test.ts) 用同时含 `data: { toolplaneFileId }` 和 `metadata: { toolplaneFileId }` 的分片断言输出真实文件名、原始 MIME 类型与 `/api/v1/a2a/files/.../download` 地址且不含 `textContent`。
- **约束层（结构）**：[`src/lib/conversation/a2a-parts.ts`](../src/lib/conversation/a2a-parts.ts) 中 `a2aDeliverableParts` 先执行 `a2aWireContentParts` 文件解析，再处理文本与 JSON 数据。
- **确认日期**：2026-12-02（线上 `v0.47.1` 现场确认）。

### TP-L081：辅助路由模型漂移不能阻断健康主模型，取消任务不能保留失败文案或写入故障反馈

**规则**：1）`fallbackModels`、`roleModels.compaction`、`roleModels.title` 等辅助模型在修订已固定后若因提供商刷新丢失模型，执行或命名路径只能记告警并跳过／回退主模型，禁止阻断主模型执行；修订发布、运行时代理鉴权与显式用户模型覆盖仍保持强校验。2）`finishTask`／`interruptTask` 落为 `TASK_STATE_CANCELED` 时必须清空非原生失败细节，且 `worker.ts` 仅在真实终态为 `TASK_STATE_FAILED` 时记录反馈与兜底诊断日志；回落到 `PI_EXECUTION_FAILED` 时必须通过 `domain: "agent"` 记录安全的 `errorType`／`errorCode` 遥测，禁止无日志吞错。

- **错误与原因（2026-12-07，线上 10030 连续两次报错 `PI_EXECUTION_FAILED`）**：一次因 `rhzy-model-minimax` 刷新模型列表后丢掉 `MiniMax-M2.7-highspeed`，`pi-exec.ts` 用 `Promise.all` 强校验所有 `fallbackModels` 抛出 `AgentModelOverrideError`，未触达 `qwen4` 主模型即直接失败，且 `worker.ts` 未记安全诊断日志；另一次任务被上游 `CancelTask` 主动取消，`worker.ts` catch 仍传 `PI_EXECUTION_FAILED: ...` 给 `finishTask` 并记入 `Feedback`，`store.ts` 改状态为 `TASK_STATE_CANCELED` 却保留了 `detail`。
- **下次怎么验证**：`tests/integration/work-agent-revisions.test.ts` 验证提供商移除辅助模型后 `resolveTurnRoutingModels`／`resolveOptionalRoutingModel` 跳过缺失项并落盘 `agent.routing_model.unavailable` 告警、同时运行时授权仍拒绝已移除模型；`tests/integration/a2a-local.test.ts` 与 `tests/unit/a2a-worker-boundaries.test.ts` 验证取消任务不保留失败文案与反馈、未映射 `PI_EXECUTION_FAILED` 输出安全诊断日志。
- **主模型目录漂移补充（2026-12-11，线上 10030 设置保存报 `resource_binding_unavailable`）**：`rhzy-model-minimax` 刷新后移除了 `MiniMax-M3`，`AgentSettingsForm` 未提示当前主模型已不可用；用户仅修改其他设置并保存时，`validateNativeModelSelection` 抛出的 `AgentConfigurationError("Unknown or unavailable model: ...")` 无标准 `code`，被 `config-actions.ts` 的 `resourceReviewError` 吞成未翻译的兜底码 `resource_binding_unavailable`。改为在 `AgentConfigurationError` 携带标准 `code: "AGENT_MODEL_UNAVAILABLE"` 并列入 `resourceReviewPublicErrors`（同步补齐 `AGENT_ADVISOR_INVALID` 与 `console.agents` 兜底文案），设置页检测到主模型缺失时即时提示并在保存报错时切回 `general` 区块。回归见 [`agent-config-actions.test.ts`](../tests/unit/agent-config-actions.test.ts) 与 [`agents-mutations.test.ts`](../tests/integration/agents-mutations.test.ts)。
- **约束层（结构）**：[`turn-model.ts`](../src/lib/agents/turn-model.ts) 的 `resolveOptionalRoutingModel`、[`pi-exec.ts`](../src/lib/agents/sandbox-runtime/pi-exec.ts) 的 `resolveTurnRoutingModels`、[`conversation-naming.ts`](../src/lib/agents/conversation-naming.ts)、[`store.ts`](../src/lib/a2a/store.ts) 的 `finishTask`／`interruptTask`、[`worker.ts`](../src/lib/agents/execution/worker.ts) 的 `settleWorkerExecutionFailure`、[`agent-mutation-guards.ts`](../src/lib/agents/agent-mutation-guards.ts) 的 `AgentConfigurationError.code` 与 [`config-actions.ts`](../src/lib/agents/config-actions.ts)。
- **确认日期**：2026-12-07；2026-12-11（10030 现场确认）。

### TP-L082：回合结束自动扫描 `outputs/` 必须按已发布内容摘要去重，提示词不得诱导双发

**规则**：1）`publishTurnOutputs()` 扫描沙箱 `outputs/` 时，必须先从任务最新 `snapshot` 提取已发布 artifact 引用的 `A2ATaskFile`（不能用认领时传入的旧 `row`，也不能把 `input:...` 输入文件算进去），在列表阶段对匹配大小的候选文件校验 SHA-256，跳过内容摘要已发布过的文件，仅发布未发布部分；若已全部发布则跳过 `toolplane-outputs`，避免同一文件被二次落库和双发。2）专属电脑和通用文件提示词必须与 `outputsInstruction()` 一致，不得要求模型把文件拉进 `outputs/` 后再调用 `a2a_publish_artifact`。

- **错误与原因（2026-12-08，线上 10030 任务同一图片被发布两次）**：`task-options.ts` 的专属电脑提示词要求 `pull deliverables into outputs/ before calling a2a_publish_artifact`，同时 `outputsInstruction()` 又说明 `outputs/` 文件会在回合结束自动附带；模型把文件拉到 `outputs/` 后再调用 `a2a_publish_artifact` 生成稳定 `artifactId`，回合结束时 `publishTurnOutputs()` 又无条件将同一文件再发布一次为 `toolplane-outputs`。线上自 2026-12-01 起累计 9 个任务出现同任务内相同 SHA-256 的重复 artifact。
- **下次怎么验证**：[`a2a-sandbox-files.test.ts`](../tests/unit/a2a-sandbox-files.test.ts) 验证 `listWorkspaceFiles` 仅对命中 `hashSizes` 的条目计算 SHA-256，且 `parseSandboxFileList` 拒绝未授权或非法的摘要；[`a2a-local.test.ts`](../tests/integration/a2a-local.test.ts) 的 `scoped native task artifacts` 验证全已发布跳过、混合部分发布、同大小改写后仍发布、同名输入文件不误伤以及 `outputs/` 超出基础上限时的去重余量。
- **约束层（结构）**：[`a2a-sandbox-files.mjs`](../scripts/a2a-sandbox-files.mjs) 的 `listWorkspaceFiles`（`hashSizes`）、[`local-sandbox.ts`](../src/lib/a2a/local-sandbox.ts) 的 `parseSandboxFileList`／`listSandboxFiles`、[`outputs.ts`](../src/lib/agents/execution/outputs.ts) 的 `publishTurnOutputs`、`loadPublishedArtifactFiles`（复用 [`reply-artifacts.ts`](../src/lib/agents/execution/reply-artifacts.ts) 的 `publishedFileIds`）、[`task-options.ts`](../src/lib/agents/execution/task-options.ts)。
- **确认日期**：2026-12-08（线上反馈）。

### TP-L005：人工待处理队列上限不能累计计算执行回执

**规则**：队列容量只统计当前租约下未过期、未消费的人工待处理审批；单次执行回执必须保留，但不能把回执历史数量当成工具调用额度。自动授权仍必须执行实时权限、参数绑定、单次消费、存储和截止时间校验。

- **错误与原因**：2026-10-27 只读调查确认，原生工具审批在判断自动授权之前累计统计任务全部回执，导致第 33 个唯一调用被拒绝；已消费和旧租约回执也占用了所谓审批上限。
- **下次怎么验证**：真实审批链路覆盖超过 32 次自动调用及逐次人工批准；验证当前未过期 pending/approved 人工队列仍有界，消费、拒绝、过期与换租约可释放容量，历史不能遮住待处理审批；继续验证重复消费、参数变化和旧租约拒绝。
- **证据**：审批实现 `src/lib/a2a/tool-approvals.ts`、`tests/integration/a2a-local.test.ts` 中的 native tool approval decisions、[队列与回执语义](https://asharca.github.io/toolplane-docs/docs/zh/guides/docs/A2A_INGRESS_APPROVALS#user-content-执行前审批)。本条记录已确认根因，不代表回归检查已执行或生产已部署。
- **失效说明**：上述实现与回归已在 v0.33.0（`439f7610`）随原生工具审批一起移除，路径仅作历史证据；重新引入任何工具审批时，规则仍适用。
- **确认日期**：2026-10-27。

### TP-L006：插件切换必须保留执行撤销与真实快照路径语义

**规则**：目录撤下与安全撤销必须在已固定版本的执行入口再次校验；索引移除不等同管理员撤下。能力指纹按快照根目录定位 `package.json` 和资源路径，不能用脱离真实目录结构的 fixture 验证版本升级。

- **错误与原因**：2026-10-30 插件中心切换回归中，固定会话绕过目录状态，旧测试仍写入 `disabled`/`rejected`，能力测试把文件放在根目录而不是 `package/`，遮住仅改版本号也触发审核的问题；版本引用触发器还未校验安装记录所属工作区与发布来源。
- **下次怎么验证**：逐文件运行资源路由、版本引用、包绑定与能力指纹测试；覆盖 `withdrawn`/`revoked` 对固定会话拒绝执行、无效安装引用拒绝写入，以及真实 `package/package.json` 仅版本变化无需审核。测试环境需满足 Node 引擎和 disposable 数据库要求，不能把前置条件失败报告为行为通过。
- **Python 缓存污染（2026-11-05）**：线上日报技能导入 `gb_layout` 后，固定快照新增 `__pycache__/gb_layout.cpython-311.pyc`，后续“继续”在准备阶段被完整性校验拒绝。临时副本仅移除该缓存即通过原校验，另两个插件及 SDK 均正常。原生 Pi 宿主须在启动扩展和工具前设置 `PYTHONDONTWRITEBYTECODE=1`，不能忽略快照中的额外文件。验证使用真实 SDK 的 bash 执行 Python import，并重启宿主继续一轮，确认技能目录未新增文件；回归见 `tests/integration/pi-sdk-host.test.ts`。
- **证据**：[执行撤销校验](../src/lib/pi-packages/revocation.ts)、[版本引用触发器](../prisma/migrations/20261030000000_plugin_center/migration.sql)、[资源路由集成测试](../tests/integration/pi-sdk-resource-routing.test.ts)、[版本引用集成测试](../tests/integration/capability-client-registration-schema.test.ts)、[能力指纹测试](../tests/unit/plugin-capabilities.test.ts)。
- **确认日期**：2026-10-30。

### TP-L007：不可变边界的版本校验必须配套入口解析

**规则**：用户提交浮动包名时，在创建、修改或绑定的授权入口解析并保存精确版本；已有部署也要在捕获定义校验和之前完成解析。网络请求必须在数据库事务之外，会话边界仍拒绝浮动引用。

- **错误与原因**：普通 npm/PyPI MCP 部署保留浮动包名，绑定 Agent 后捕获不可变配方时直接抛出 `MCP_EXACT_PACKAGE_VERSION_REQUIRED`，把内部安全约束暴露给用户，而不是自动解析版本。
- **下次怎么验证**：使用真实绑定集成链路和受控 registry 响应，覆盖浮动 npm 部署自动保存精确版本并继续捕获、registry 失败返回可本地化错误，以及会话边界仍拒绝未固定配方；同时覆盖 npx/uvx/uv 参数保持不变。
- **证据**：[配方解析](../src/lib/process/mcp-pinning.ts)、[绑定回归](../tests/integration/agent-resource-binding.test.ts)、[配方边界回归](../tests/unit/mcp-portable-recipe.test.ts)。
- **确认日期**：2026-10-31（用户报告；具体检查结果以本次交付记录为准）。

### TP-L008：会话修订只能经升级入口前移，非执行字段不能发布修订

**规则**：只有进入执行配置的字段才发布修订；会话固定修订只能通过专用升级服务原地前移到同一 owner 的当前修订（数据库触发器只放行非空到非空的同 owner 变更），其他写入不得改动固定引用。

- **错误与原因**：助手置顶/改名也走发布路径，每次生成内容相同的新修订，旧会话因此显示“已过期”；当时的会话升级接口直接改 `ChatThread.assistantRevisionId`，被旧版 `ChatThread_revision_pin` 触发器拒绝，返回 500，单元测试的 mock 数据库发现不了。之后触发器改为允许同 owner 原地升级（`20261101000000_mcp_tool_selection`）。
- **下次怎么验证**：置顶后确认修订号不变（`tests/unit/chat-assistant-lifecycle.test.ts`）；涉及会话固定引用的写操作，在真实 Postgres 上走一次接口（`tests/integration/chat-background.test.ts`、`tests/integration/agent-conversation-revisions.test.ts`），而不是只跑 mock。
- **证据**：[`updateChatAssistant`](../src/lib/chat/service.ts)、[Agent 会话升级](../src/lib/agents/conversation-revisions.ts)、[触发器](../prisma/migrations/20261101000000_mcp_tool_selection/migration.sql)。
- **入口链路补充（2026-11-03）**：真实 `/chat` 在显式升级后约 153ms 即失败、没有沙箱执行；只读数据库确认 Conversation 已固定新修订，而原 `A2AEntryBinding` 指向的 Context 仍固定旧修订，下一次准入从 Context 继承旧 pin，和已升级的沙箱冲突。升级须原子推进自己绑定的普通入口 Context 与目标指纹，保留历史任务/grant/receipt；同版本显式升级可校准旧不一致。验证应在已有会话升级后真正提交下一轮，并覆盖父任务终态但后代仍在停止时拒绝升级（`tests/integration/a2a-local.test.ts`）。
- **文件边界补充（2026-11-03）**：真实 Work 输入无附件却停在 `file-staging-failed`；只读数据库确认文件数为零、任务与 Context 固定修订 2，而 Agent 默认修订为 5。`listTaskFiles` 的授权先于文件枚举，文件读取器未传入任务及祖先 grant 的修订，按新默认指纹比较而拒绝旧任务。文件列表、读取与暂存必须使用相同固定授权，并继续检查实时撤销；回归同时覆盖无附件 Work、新默认发布后的子文件实际内容，以及父子关系/委派开关撤销（`tests/integration/a2a-local.test.ts`）。
- **双身份绑定补充（2026-11-03）**：真实已有原生历史的 Work 在 UI 暂存成功后模型返回 `403 runtime grant is no longer valid`；只读数据库确认 Conversation 已绑定沙箱，而新任务 Context 的 `sandboxId` 仍为空。沙箱复用分支只返回卷，没有补齐 Context 绑定，任务 UI 的映射查询通过却被模型/MCP 的严格双身份校验拒绝。复用分支须在事务内绑定缺失的一侧并拒绝修订或沙箱冲突；集成验证须调用真实 `resolveAgentRuntimeGrant`，不能只验证 token 可解码、UI 成功或用 fixture 回填掩盖缺口（`tests/integration/a2a-local.test.ts`）。
- **事务时限补充（2026-11-11）**：A2A 设置的入站／出站开关在 `mutateA2AConsole` 的默认 5 秒交互事务内发布修订；本地 :3000 上三个 Agent 均在 8–18 秒后返回 500「A2A operation failed」，集成测试的快速数据库没有暴露。改为与 `revisions.ts` 其他发布事务一致的 `timeout: 120_000` 后，同样的真实浏览器请求返回 200。下次在事务内发布修订，须沿用发布事务的显式时限，并在实际开发实例上点一次开关，不能只用测试库。
- **确认日期**：2026-10-31（用户报告）；2026-11-01 改为原地升级（用户要求）；2026-11-11 实测确认事务时限。

### TP-L009：运行失败要带原因，零权限授权不能进入执行

**已提升规范**：[AGENTS.md 代码地图](../AGENTS.md#code-and-documentation-map)。

**规则**：运行时失败不能只留一个通用错误码；能定位到具体资源时，错误要写明哪个资源、因为哪条固定拒绝码失败，控制台翻译成可操作的提示。不授予任何工具的 MCP 授权不进入会话；MCP 绑定默认开放全部工具，避免出现“已绑定却没有工具”的状态。

- **错误与原因**：智能体在设置里绑定 MCP 后没有开放任何工具，修订中的授权为空；会话启动时 Pi MCP 扩展列工具被拒（`MCP_TOOL_FORBIDDEN`，403），整个会话中止，控制台只显示 `PI_SDK_REQUEST_FAILED` 对应的“Pi SDK 执行失败”，要查容器和数据库才能定位。
- **下次怎么验证**：`tests/integration/pi-sdk-resource-routing.test.ts` 覆盖零工具授权不进入会话；`tests/unit/agent-runtime-proxy.test.ts` 覆盖拒绝响应带 `data.reason`；改动 Pi 扩展源码后，用本地 403 服务直接运行 `piMcpExtensionSource()` 生成的扩展，确认先发出 `toolplane_mcp_unavailable` 事件。
- **证据**：[会话 MCP 过滤](../src/lib/agents/pi-session-packages.ts)、[扩展与宿主事件](../src/lib/agents/sandbox-runtime.ts)、[运行时路由](../src/app/api/v1/agent-runtime/mcp/[deploymentId]/rpc/route.ts)、[错误文案](../src/components/dashboard/useRuntimeErrorText.ts)。
- **2026-11-05 复发（用户要求提示更清晰）**：宿主已产生已翻译的 `PI_SDK_MODEL_FAILED`，但 worker 的错误码白名单把它压成 `PI_EXECUTION_FAILED`，`agentEntryResult` 再改写成 `Agent execution did not complete (4)`；`PI_MCP_TOOLS_UNAVAILABLE` 同样被吞。首次修复后真实 Work 仍缺原因：常驻 broker `native-runtime-session.mjs` 会重新序列化宿主响应并丢掉新字段，而直连宿主的测试绕过了它。现由 [`runtime-failure.ts`](../src/lib/agents/runtime-failure.ts) 统一“错误码＋白名单原因”（`HTTP_nnn`／`UNREACHABLE`／`TIMEOUT`），broker 源码纳入常驻会话签名。下次改宿主协议字段，须经真实 broker 回归（[`native-runtime-session.test.ts`](../tests/integration/native-runtime-session.test.ts)，修复前失败）并在真实 Work 页面核对文案，不能只测宿主进程。
- **2026-11-14 复发（上下文分类明细）**：宿主新增 `result.contextBreakdown`，真实 Work 回合完成后仍没有 `data-context-usage`，因为 broker 的结果白名单再次丢弃新字段；沙箱内宿主文件已是新版本，主机侧回调却从未触发。补上转发后真实回合持久化了分类明细。规则不变：宿主响应新增字段时同步修改 `native-runtime-session.mjs` 的结果白名单，并在 `native-runtime-session.test.ts` 断言字段穿过 broker。
- **任务时限补充（2026-11-05，用户反馈线上频繁超时）**：指定任务从提交到过期一直为 `SUBMITTED`，没有执行或沙箱绑定证据，却只显示 `Task deadline exceeded.`；其他执行中到期又可能被通用 `PI_EXECUTION_FAILED` 覆盖。任务总时限包含排队、准备和执行，必须按最后已记录阶段说明，不能把它直接解释为供应商单次请求或工具自身超时。阶段投影与 UI、终态共用任务锁，保留租约校验和显式取消优先级；列表只投影固定错误码，不带正文。修复前两项真实数据库回归分别缺码、返回泛化错误；修复后相关 131 项通过。独立数据库 HTTP 烟测覆盖排队、准备、等待模型、生成、工具五阶段的持久化和日志列表／详情，并验证未授权返回 401；实际组件在中英文、390px 和桌面浏览器核对文案。下次同时验证阶段不会被 UI 更新、过期或旧租约回调覆盖；旧记录无证据时只说明阶段未知，不推断根因。
- **A2A 文件上限补充（2026-11-10，用户报告远端测试）**：外部平台单件 512 MiB 的文件发给 ToolPlane 时，超限输入在 `receiveTransfers` 被统一记成 `FILE_DOWNLOAD_FAILED`，任务停在 `SUBMITTED`／`file-transfer-failed` 等待重试或截止；超限输出在存储层被包装成通用错误，经运行时工具返回 `Agent runtime tool operation failed.`。任务 100 MiB 合计还把发布的输出计入。现由 [`file-limits.ts`](../src/lib/a2a/file-limits.ts) 给出固定原因码与文案（`UnsupportedOperationError` 的 metadata，不派生子类，见 TP-L022），只统计 `input:` 来源的任务合计；输入超限直接失败任务并写入 `toolplaneFileDelivery.reason`。下次改文件链路时，经存储层包装后核对原因仍在（[`a2a-files.test.ts`](../tests/integration/a2a-files.test.ts)），并验证输入超限任务终止（[`a2a-remote.test.ts`](../tests/integration/a2a-remote.test.ts)）。
- **A2A 中文文件名补充（2026-11-11，用户报告并在 :10030 构建复现）**：`safeAttachmentFilename` 的 ASCII 存储路径名同时写入协议元数据，`2026年10月月报.docx` 变为 `2026-10-.docx`，接收方精确匹配无法确认交付。协议名称必须与物理存储名称分离，入站准入、重试身份比较和出站投影均保留原名；下载头使用 ASCII fallback 与 UTF-8 `filename*`，不能直接将中文放入 HTTP 头。下次用中文名验证原生发布、准入暂存、签名下载及同源下载，并拒绝仅安全名相同但原名不同的重试。依据：[文件回归](../tests/integration/a2a-files.test.ts)、[原生发布回归](../tests/integration/a2a-local.test.ts)、[下载边界回归](../tests/unit/a2a-file-http.test.ts)。
- **Advisor 非致命失败补充（2026-11-15，真实 Work）**：MiniMax-M3 审查出现一次约 28.7 秒后的 ResponseAborted、一次约 19.8 秒的 HTTP 200，但两者都只留下 `ADVISOR_REVIEW_FAILED`，无法区分 deadline、供应商失败和非法输出。非致命功能也必须透传白名单原因和耗时，不能把“主回合继续”当作可观测性充分；推理模型输出不能只用整段 JSON.parse。宿主增加有界 deadline/取消、最小推理请求和 text 中 think/围栏/说明文字兼容解析。下次用真实 SDK＋broker 覆盖包裹 JSON、HTTP 错误原因、忽略 AbortSignal 的超时/取消，不记录模型原文；真实上游的原失败分类仍需新原因码确认。依据：`scripts/pi-sdk-advisor.mjs`、`tests/integration/native-runtime-session.test.ts`。
- **频道回复复发（2026-11-17，用户报告 10030 Discord 会话）**：两次失败的 A2A 任务状态已记录 `PI_TASK_GENERATION_TIMEOUT`／`PI_TASK_MODEL_TIMEOUT`（主模型 HTTP 503 四次后由兜底模型执行约 50 次请求，30 分钟总时限到期），`runAgentChannelMessage` 的失败分支却只放行两个错误码，其余一律写成通用“本次执行未能完成”与 `AGENT_EXECUTION_FAILED`，频道和 Work 均看不到原因。旧集成测试直接把通用文案锁成契约。现复用 `describeRuntimeFailure`（与 UI 同一翻译逻辑）输出“错误码＋中文说明”，持久化真实错误码；频道后台不在 RSC 请求域内，`getTranslations` 报 Client Components 错误，须用 `createTranslator`。下次新增入口的失败分支时，用带固定码的失败任务断言用户可见回复含该码，并保留非白名单异常的通用文案。依据：`src/lib/agents/message-service.ts`、`tests/integration/agent-channels.test.ts`。
- **同日按 Agent 配置任务时限**：任务时限不止一处。改大一个值时，还有三处独立上限会提前截断：本地授权的 `timeoutSeconds`/`expiresAt` 来自全局 `A2A_LIMITS.deadlineSeconds`；`store.ts` 又会对它取 `min`；沙箱回合固定 `TURN_TIMEOUT_MS=30min`；运行时令牌 TTL 也只有 55 分钟到 1 小时，所以 2 小时任务会在中途失去模型和 MCP 访问。现在 `taskTimeoutSeconds` 跟随修订固定，上限是 7 天（A2A 上下文保留期）。用户要求参考 OMP，不要卡死时长：长任务主要靠步数上限和模型流超时约束，不靠紧的总时钟。只有绑定任务的令牌放宽到这一上限，因为它在每个运行时路由上都由 `assertLocalRuntimeToken` 随租约撤销；远端 A2A 仍保留全局上限。下次改时限，要同时检查任务的 `deadlineAt`、沙箱回合超时和令牌 `exp` 三者都不早于目标时长；回归见 `agent-channels.test.ts` 的 pinned time limit 用例和 `agent-runtime-access.test.ts` 的 lease-bound 用例。频道失败回合也会保留失败前已生成的文本：Work 会话靠持久化部分（而非已隐藏的实时视图）显示过程。
- **约束层（结构＋检查）**：broker 的成功、失败响应使用同一个允许字段投影，失败码由 `runtime-failure.ts` 按精确集合解析；回归经真实 broker 往返，不以直连宿主代替。
- **失败原因截断、Work 丢失原因与反馈未按子原因忽略（2026-12-02，10030 现场确认）**：10030 触发 `PI_MCP_TOOLS_UNAVAILABLE: MCP_AGENT_SANDBOX_UNSUPPORTED. Agent task execution failed.` 时暴露三处断层：`describeRuntimeFailure` 用 `split(/\s+/, 1)[0]` 未剥离 `worker.ts` 末尾句号，导致把 `MCP_AGENT_SANDBOX_UNSUPPORTED.` 吞成 `MCP_UNREACHABLE`；`coordinator.ts` 与 `workFailures` 只存主码 `PI_MCP_TOOLS_UNAVAILABLE` 而丢掉白名单子原因；`recordSystemFailureFeedback` 只看主码 `PI_MCP_TOOLS_UNAVAILABLE`（`report`），忽略了子原因 `MCP_AGENT_SANDBOX_UNSUPPORTED` 在 `FAILURE_CLASSIFICATION` 中的 `ignore` 策略。现已分别改为正则边界提取、Work 持久化白名单 `CODE: REASON` 并沿用 `describeRuntimeFailure` 翻译，以及 `shouldReportFailure(code, reason)` 同时检查子原因。约束层与守卫：`src/lib/agents/runtime-failure.ts`、`src/lib/work/failures.ts`、`src/lib/work/lifecycle.ts`、`src/lib/feedback/classification.ts`，由 `tests/unit/runtime-failure.test.ts` 与 `tests/unit/feedback.test.ts` 覆盖。
- **助手模型失败补充（2026-12-05，线上审计）**：同一个已下线模型（上游 HTTP 404），Work 显示“模型服务找不到此模型或接口（HTTP 404）”，助手只显示通用的“本轮对话执行失败”。`runNativeAgent` 把供应商原文包成普通 `Error`，turns 路由又把原文送进流，`run-control.ts` 只认 MCP 一种文案，其余都落成 `CHAT_RUN_FAILED`。现由 [`native.ts`](../src/lib/agents/native.ts) 的 `ModelRequestError` 按与宿主 `modelFailureReason` 相同的规则给出 `HTTP_nnn`／`TIMEOUT`／`UNREACHABLE`，[`run-failures.ts`](../src/lib/chat/run-failures.ts) 映射为固定的 `CHAT_RUN_MODEL_*`，原文只进服务端日志；[`chat-background.test.ts`](../tests/integration/chat-background.test.ts) 用返回 404 的供应商断言持久化文案与日志码。下次给一个执行入口补失败原因时，同时核对另一个入口（助手／Work）对同一上游故障的文案。
- **确认日期**：2026-10-31（用户报告）；2026-11-05（用户报告）；2026-11-10（用户报告）；2026-11-14（真实 Work 验收）；2026-11-17（用户报告）；2026-12-02（10030 现场确认）；2026-12-05（线上审计）。

### TP-L010：工具失败是工具结果，不是整轮失败

**已提升规范**：[AGENTS.md 代码地图](../AGENTS.md#code-and-documentation-map)。模型能读到并处理的工具错误（命令非零退出、MCP 工具返回错误）只记录为失败的工具结果，不让整轮失败；整轮失败时也要保存已写入的会话历史，避免下一条消息变成 `PI_SDK_SESSION_MISSING`。

- **错误与原因**：`pi-sdk-session.mjs` 在任一 `tool_execution_end.isError` 时设置 `PI_SDK_TOOL_FAILED`，模型已经正常回答也判整轮失败；失败分支不写状态文件，下一轮因 `historyRequired` 直接报会话丢失。用户看到的是“调用 MCP 老是失败”，实际是 `grep` 没匹配到返回 1 就让任务失败。旧测试把“工具失败即整轮失败”固定成了契约。
- **下次怎么验证**：在 Node 26 下运行 `tests/integration/pi-sdk-host.test.ts`：失败工具后本轮成功且会话已保存；停止后的下一条消息能在同一会话继续。改动失败分支时，先临时去掉修复确认回归测试会失败。
- **证据**：[会话宿主](../scripts/pi-sdk-session.mjs)、[宿主集成测试](../tests/integration/pi-sdk-host.test.ts)。
- **2026-11-04 首次失败补充（用户反馈）**：首次接纳失败后，Work 保存的 assistant 模型标签、`work-runtime: failed` 和耗时元数据被消息条数及“存在 assistant”双重判定误认为原生历史，下一次显式请求因空 OMP session 继续失败。入口和 Pi／OMP 启动统一使用实质历史判定，仅跳过已知的展示元数据；正文、推理、工具活动、完成记录及未知内容仍保守要求恢复。原失败 Work 真实 bash 返回 `NATIVE_HISTORY_RECOVERED_OK`，同智能体新 Work 首轮真实 bash 返回 `FRESH_NATIVE_OK`。回归：[上下文边界测试](../tests/unit/conversation-context.test.ts)；实现：[共享历史判定](../src/lib/agents/conversation-context.ts)、[入口参数](../src/lib/agents/execution/task-options.ts)、[沙箱宿主配置](../src/lib/agents/sandbox-runtime.ts)。
- **2026-11-10 展示层复发（用户反馈线上“处理失败 159 s，实际已完成”）**：Work 状态为 `idle`、无错误，但 13 次 SSH MCP 调用中有几次返回 `SSH_CONNECTION_FAILED`；共享渲染器 `contentProcessStatus` 遇到任一失败工具即把整个过程组标为“处理失败”，失败工具还默认展开。改为只有运行时（`data-work-runtime`）或平台级失败（助手确认回执，`platformFailure`）才使过程组失败；工具行仍显示 Failed。真实 Work 中 `ls` 失败（`isError: true`）后过程组显示“使用了 1 个工具”。依据：[过程状态](../src/lib/conversation/content-blocks.ts)。
- **工具执行后模型兜底不触发**：主模型在已执行工具后返回 HTTP 200 内嵌 `api_error`，旧宿主把「本轮有工具执行」误当成「重试会回放工具」而禁止兜底。切换必须走 Pi 的原生续跑，投影只剔除当前失败的 assistant 响应，保留前面已执行工具的调用和结果；不得重新提交原 prompt。宿主和 broker 回归均检查兜底请求收到原工具结果，并以文件副作用确认只执行一次。
- **确认日期**：2026-10-31、2026-11-04（用户报告）、2026-11-10（用户报告）。

### TP-L014：运行时工具必须穿过真实协议协商与会话审批验收

**规则**：生成的 MCP 客户端用官方 SDK 的真实 StreamableHTTP 服务验证发现及调用；会话审批复用现有 origin 策略，并在当前实际服务地址完成浏览器决策，不能只看 mock 返回或待审批卡片。

- **错误与原因**：客户端仅声明 `Accept: application/json` 时，官方传输在工具发现阶段返回 HTTP 406，普通 Agent 执行还未调用工具就失败；只发送频道接收回执会掩盖这个失败。新增会话审批入口另按配置端口比较 Origin，本地配置为 `:3007`、实际服务为 `:3000` 时，同源浏览器点击也被 403 拒绝，遗漏了已有 `originFromRequest` 的本地端口策略。
- **下次怎么验证**：真实传输先证明旧 JSON-only 请求为 406，再通过生成的客户端完成工具发现及一次调用；请求必须声明 JSON 和 SSE。真实浏览器在实际服务地址完成一次批准或拒绝，核对保存结果；保留非法 Origin、显式 Authorization、其他操作人和错配会话的拒绝用例。频道正常结果、人工审批通知与安全失败回传分别验证，不把接收回执视为完成证明。
- **证据**：[原生 MCP 客户端](../src/lib/agents/sandbox-runtime.ts)、[官方 SDK 宿主回归](../tests/integration/pi-sdk-host.test.ts)、[会话审批入口](../src/lib/agents/execution/conversation-http.ts)、[频道权限与持久化回归](../tests/integration/agent-channels.test.ts)。2026-11-01 独立 smoke 实测旧请求 406，修复后发现成功、算术工具返回 `42` 且只执行一次；浏览器在 `:3000` 的拒绝决策持久化为 `denied`，390px 页面无横向溢出。
- **沙箱管理补充（2026-11-01）**：`sandboxManagementUser` 用配置的公开 Origin（`:3007`）比较 Cookie 请求，实际服务在 `:3000` 时 SSH 创建和 MCP 导出令牌管理对同源浏览器一律返回“工作区不存在”。改为复用 `isSameOriginRequest`；同日确认，不增加计数。验证：在实际服务地址用浏览器会话调用一次变更接口，而不是只用 Bearer 或 mock。证据：[管理入口](../src/lib/sandboxes/mcp-management.ts)、[OAuth 集成回归](../tests/integration/sandbox-mcp-oauth.test.ts)。
- **频道消息 ID 补充（2026-11-05，用户报告 Discord 无法回应）**：线上 Discord 频道每条普通消息都回复“本次执行未能完成”，日志只有 `Channel execution was rejected.`，且该连接从未创建会话。原因是 Discord、Telegram、Slack 适配器发出的入站事件缺少 `messageId`，`runLoadedAgentMessage` 按原生去重要求返回 400；频道集成测试直接构造带 `messageId` 的请求并 mock 了 `channel-runtime`，绕过了适配器。三个适配器改为携带平台消息 ID（Discord 消息/交互 ID、Telegram `message_id`、Slack `ts`／斜杠命令 envelope），拒绝日志附带状态码与固定错误文本。下次新增或修改频道适配器，须从适配器入站处理（[消息 ID 回归](../tests/unit/channel-adapter-message-ids.test.ts)，修复前三项失败）驱动到 `runAgentChannelMessage` 的接纳条件，不能只用手工构造的请求体验收。
- **确认日期**：2026-11-01；2026-11-05（用户报告）。

### TP-L019：JSONB 幂等校验不能依赖对象键顺序

**规则**：比较数据库往返后的结构化请求时，按结构和值比较；数组顺序保留，对象键顺序不能作为请求身份。必须在真实 Postgres 上覆盖重复请求和同 ID 修改内容两种情况。

- **错误与原因**：原生 Pi UI 用 `JSON.stringify` 比较持久请求与重发请求，Postgres JSONB 重排对象键后，相同 dialog 被误判为 ID 复用。`a2a-local.test.ts` 的取消后重发回归实际失败；改为 `isDeepStrictEqual` 后通过，修改标题仍被拒绝。
- **下次怎么验证**：运行 `native Pi UI projections` 集成组，覆盖写库、读取、原请求重发返回取消，以及同 ID 改内容拒绝；不能用保持插入顺序的内存 mock 代替。
- **证据**：[原生 UI 投影](../src/lib/agents/execution/native-ui.ts)、[数据库边界回归](../tests/integration/a2a-local.test.ts)。
- **确认日期**：2026-11-02。

### TP-L020：原生运行时接入不应建立第二套资源配置入口

**规则**：普通创建保持 Pi 优先，接入运行时时复用平台已有 Skill、MCP、插件和平台 Agent 的资源管理、绑定和授权；不把本机配置上传或独立子定义管理作为用户必经入口。用户明确要求可选迁移时，导入只负责转换到这些既有资源及固定修订，不另建一套长期资源库，也不将 OMP 专属语义静默改成 Pi。

- **错误与原因**：OMP 接入增加了“OMP 配置”导入页与创建/发布导入链路，将用户要求的直接对接平台资源错误实现为另一套配置迁移入口；用户明确纠正。
- **同日子智能体纠正**：用户要求恢复勾选平台已有 Agent；此前将子智能体替换为独立定义/版本管理，是同一类错误：把运行时内部机制误当作平台产品模型。随后用户明确选择两种互斥模式：平台 Agent 绑定沿用本地 A2A 与子 Agent 自身授权；OMP 原生模式按任务动态生成会话内角色，不恢复手工定义库。不能将平台 Agent 复制成 OMP 进程内定义。
- **下次怎么验证**：从普通创建和 Agent 设置实际选择平台技能、MCP、插件，确认新会话使用绑定的冻结资源；按最新用户决定验证原生子任务与平台委派可共存且原生无需预注册定义，旧会话不受草稿切换影响。可选导入另验导出、兼容性预览、明确排除、MCP 检查授权及最终确认；必须证明所选资源真正加载并执行，不能只证明配置可解析或 Agent 已创建。
- **证据**：[创建界面](../src/components/dashboard/agents/AgentsBrowser.tsx)、[设置界面](../src/components/dashboard/agents/AgentSettingsForm.tsx)、[运行时资源适配](../src/lib/agents/sandbox-runtime.ts)。此前移除独立配置导入产品入口，保留内部历史快照与追加指令编辑。
- **当时验证**：OMP 创建流程直接显示平台 MCP/技能选择；桌面和移动端高级设置均无独立配置入口，插件勾选可用；当时删除的导入/预览 API 实际返回 404。资源授权与固定历史回归共 48 项通过。这不是禁止后续明确请求的可选迁移入口。
- **2026-11-02 后续（用户决定）**：用户在评审子智能体体验后明确放开互斥，平台 Agent 与 OMP 原生子任务可同时启用；仍不恢复手工定义库，也不把平台 Agent 复制成 OMP 进程内定义。修订字段 `subagentMode: "native"` 现表示启用原生子任务。依据：[子智能体设置](../src/lib/agents/platform-subagents.ts)、[修订约束](../src/lib/agents/revision-types.ts)、[约束迁移](../prisma/migrations/20261102040000_agent_subagent_modes_coexist/migration.sql)。
- **2026-11-03 后续（用户决定）**：用户要求保留 Pi 为主，同时支持导入已有 OMP 配置、技能、MCP 和插件。普通创建无需本机配置；可选导入默认保留 OMP，迁移 Pi 必须显式选择并暴露不兼容项。模型和凭据映射到平台授权资源，原生角色作为私有包内容，不创建另一套平台子定义库。
- **2026-11-05 后续（用户决定）**：用户明确要求退役 OMP；可执行运行时收敛为 Pi，OMP 历史只读，配置导入仅迁往 Pi。保留历史身份与固定快照，不将原生 task、角色模型、hook 或 eval 静默解释为 Pi 能力；不兼容项须明确处理。此前“导入默认保留 OMP”和双原生执行支持不再适用。
- **同日验收补充**：执行 API 已拒绝 OMP，但 Work 侧栏仍用“可展示历史”的运行时集合计算 `supportsWork`，误显示“新建工作”和“尚未配置”。可展示历史不等于可执行；实际页面须同时检查历史消息、侧栏创建入口和设置提示，不能只验证主输入框及 HTTP 410。修正位于 [Work 页面](../src/app/app/[workspace]/work/page.tsx)。
- **同日导出实测补充**：真实本机目录中的 AppleDouble 元数据和 `config.yml.backup-20261003` 被误列为阻塞项；应不读取这些私有非执行状态、报告警告，而不是阻止有效配置迁移。无法打包的原生资源仍保留可明确排除的阻塞条目，不能让 issue 引用的资源在界面上消失。依据：[离线导出器](../scripts/export-omp-config.mjs)、[导出边界回归](../tests/unit/export-omp-config.test.ts)。
- **失效说明（2026-11-17，用户决定）**：用户要求取消「从 OMP 导入」。导入界面、`/api/v1/workspaces/[slug]/agents/import`（含 preview）、`omp-import.ts`、导出脚本及其测试已删除，上文导入相关路径只作历史证据；关于“可选迁移”的规则部分不再适用，复用平台既有资源、不另建配置入口的规则仍然适用。
- **约束层（结构）**：执行、创建、实时能力使用 [`ExecutableAgentRuntimeKind`](../src/lib/agents/runtime-kind.ts)，历史类型只用于读取和展示。
- **确认日期**：2026-11-02、2026-11-03（用户纠正及真实导出）。

### TP-L022：A2A 错误不能用子类携带内部原因

**规则**：需要给 `@a2a-js/sdk` 错误附加仅供内部界面使用的原因时，保留原错误类实例（如用 `WeakMap` 关联原因），不要派生子类。SDK 的 `toJsonRpcError` 按 `error.name` 查表，子类会把 `TASK_NOT_FOUND` 变成内部错误。

- **错误与原因**：为子智能体就绪原因新增 `TaskNotFoundError` 子类后，`a2a-local` 全部通过，但入站关闭时真实 A2A 路由返回 `Internal A2A service error`，而不是 `-32001` 任务不存在；只有走 SDK HTTP 封装的 `pi-agent-communication` 用例发现。
- **下次怎么验证**：改动 A2A 错误类型后，运行经过真实 A2A HTTP 路由的 `tests/integration/pi-agent-communication.test.ts` 外部 SDK 边界组，核对 envelope code，而不只看 `instanceof`。
- **证据**：[就绪原因](../src/lib/a2a/local-policy.ts)、[外部 SDK 边界回归](../tests/integration/pi-agent-communication.test.ts)。
- **确认日期**：2026-11-02。

### TP-L023：委派验收必须检查产物与实际产品入口

**规则**：真实委派验收同时核对父调用、独立子执行、有效产物及用户实际使用的入口；任务终态和替代 API 成功不能代替产品验收。

- **证据**：2026-11-03 Pi 父 Agent 等待约 31 秒收到 OMP 子任务完成，浏览器显示活动，但文本产物为空；Work coordinator 使用独立沙箱路径，未接入 `/chat` 的平台委派任务身份与工具。
- **下次怎么验证**：断言子任务返回预定内容，父任务实际使用该内容；分别从 `/chat` 和 Work 入口验证，不将其视为同一执行链路。原生与平台共存需在同一真实父会话中分别完成有效任务。
- **同日工具发现补充**：修复流编码后，OMP 已完成原生子任务，却按平台说明中的原始标签调用 `tool.pi_a2a_peers`，报 `Unknown tool from js runtime`；实际注册名为 `mcp__s1_t1__pi_a2a_peers`。宿主现将本轮已授权 host MCP 工具的 label→callName 映射和异步 JS 调用方式注入父会话，不向原生子代理注入父级委派映射；这些运行时 ID 是内部适配产物，不要求用户配置。固定 18.14.0＋真实 Qwen 的隔离诊断确认映射到达模型，模型使用 `await tool.mcp__s1_t1__pi_a2a_peers(...)`，真实宿主桥执行本地诊断工具并返回 `HOST_PEERS_OK`。依据：[宿主](../scripts/omp-session.mjs)、[父会话可信策略](../scripts/omp-policy.mjs)；仍需主控完成真实平台子 Agent 回传验收。
- **生产迁移补充（2026-11-04）**：用户要求全部 Agent 迁入 Pi 后正常使用；17 个新记录与修订不能证明这一点。逐个真实执行暴露旧模型返回 404／503、供应商凭据返回 401、业务 MCP 超时，以及 RouterOS MCP 的 `uvx` 向只读 `/root/.local/share/uv/tools` 写入失败。修复须保留原绑定与凭据作用域，使用同工作区已实测的模型，并给 uv 显式配置可写的工具目录；验收从原生 JSONL 核对 `bash` 调用和成功结果，不能只匹配回复中的验收字符串。外部凭据或服务不可用时明确阻塞，不以移除依赖冒充迁移完成。用户明确允许暂不绑定故障 MCP、不恢复指定 Agent 时，按授权范围交付并列明排除项，不把范围收窄包装成原功能恢复。依据：[运行手册](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/RUNTIME_OPERATIONS)、`LogEvent` 的实际 MCP stderr 与迁移会话原生记录。
- **日志详情补充（2026-11-04，用户反馈）**：迁移后原生执行验收通过，但线上「智同事-小薪」最新任务的账本已有输入、产物和 4 条事件，真实详情 API 仍返回 HTTP 200、空消息和空产物。列表与状态已读统一任务账本，详情却只从旧 `LogEvent`／`LogDetail` 提取正文，形成同一执行链路的投影缺口。下次入口或调度切换须用无旧协议日志的真实任务打开用户详情页，核对消息、有效产物、来源和完整内容，并检查工作区隔离、脱敏及正文查看审计；任务完成和原生工具成功不能代替可观测性验收。依据：[A2A 详情聚合](../src/lib/observability/views/a2a-tasks.ts)、[日志集成回归](../tests/integration/a2a-logging.test.ts)。
- **详情验收补充（同日）**：真实账本副本暴露 `ROLE_USER`／`ROLE_AGENT` 未归一化，导致接口已有消息但详情无法按用户／智能体角色展示。已按现有视图契约映射为 `user`／`agent`，回归同时断言角色和完整正文；生产构建的工作区与管理员详情页均显示原输入和产物，API 与原账本逐字一致。隔离大载荷验收确认 91,033 字节输入、117,035 字节结果、251 个产物块和 1,005 条事件到达真实页面；导出检查 6,005 条日志与 1,005 条审计，跨页无重复或遗漏。
- **CI 验收补充（同日）**：相同日志回归在本地隔离库通过，但 CI 从迁移建立的数据库拒绝原生上下文 fixture：缺少 `targetBinding`，且跨工作区样本没有对应的 Agent，违反 `A2AContext_target_shape`。fixture 必须创建归属正确的 Agent 并填写完整目标身份；不能删掉测试、放宽数据库约束或仅凭本地库通过宣称 CI 可用。数据库边界回归须至少在迁移建立的独立库运行一次。

### TP-L024：模型流代理必须自己协商压缩编码

**规则**：代理使用 Node fetch 读取上游响应时，不能照搬沙箱客户端的 `Accept-Encoding`；流式模型请求显式使用 `identity`，下游移除编码头时必须保证输出确为解码后的 SSE 字节。

- **错误与原因**：2026-11-03 固定 OMP 18.14.0 的 Bun 客户端声明 `gzip, deflate, br, zstd`，代理原样转发，上游选择 zstd；Node fetch 仍返回压缩字节，代理却删除 `Content-Encoding`，OMP 把二进制当成 SSE，原生／平台模式均以零用量和空文本完成，历史只剩 user 与 `discarded-entry-branch`。Pi 的客户端协商未触发这个编码差异，不能以同模型 Pi 成功排除代理问题。
- **根因证据**：真实 Qwen 与固定二进制的隔离探针中，旧协商产生 12 个 HTTP 200、每个响应 `Content-Encoding: zstd` 且可解析 SSE 帧为 0，最终文本为空。改为 `identity` 后平台模式和升级后的原生模式均返回 `OMP_PROBE_OK`，分别记录 252/49 与 411/27 输入／输出 tokens；同修订的模式／策略变化仍被拒，换修订后两种升级均能继续原生历史。未记录凭据或私人会话内容。
- **下次怎么验证**：使用会返回 zstd 的真实 HTTP 上游检查压缩协商与完整 SSE 内容，再以固定运行时二进制验证非空文本和用量；不能只断言 HTTP 200、任务终态或 fetch mock 的请求头。依据：[模型代理](../src/app/api/v1/agent-runtime/model/[providerId]/[[...path]]/route.ts)、[真实 HTTP 编码回归](../tests/unit/agent-runtime-proxy.test.ts)。本次未运行测试，由主控统一验收。
- **确认日期**：2026-11-03。

### TP-L025：RPC 宿主工具不能占用原生 MCP 管理器的命名空间

**规则**：跨运行时复用工具工厂时，复用调用与授权逻辑，不复用另一运行时保留的注册名；工具发现、权限来源及文件工具的选择枚举必须使用同一套当前运行时名称。

- **错误与原因**：OMP 18.14.0 的 `SessionTools.#applyMCPToolRefresh` 会删除所有 `mcp__` 工具，再恢复原生管理器及 extension 所属工具，不会恢复 RPC host 所属工具。把 Pi 工厂的 `mcp__sN_tN__…` 直接交给 `set_host_tools`，刷新后连完整注册表中也找不到它，`eval` 因而报 `Unknown tool from js runtime`。原生子代理单独完成不会清空父工具，不能把此问题误修成取消子代理工具隔离或重绑定 API。
- **根因证据**：固定真实 18.14.0 二进制的隔离诊断先完成原生 `CalcProbe`，再显式调用该父会话真实的 `refreshMCPTools([])`：旧名从父级 active/all 工具表同时消失，后续 JS 调用失败，宿主回调未执行。OMP 边界统一改用更短的 `tp__sN_tN__…` 后，同一刷新和调用仍保留父工具，真实 RPC host 桥回调执行并返回 `HOST_PEERS_OK`；子代理仍只有获准的 `wait`／`eval`，未得到父级平台工具。诊断使用受控本地模型响应及无凭据宿主回调，不冒充真实平台子 Agent 的端到端验收。
- **下次怎么验证**：原生子执行后显式触发一次真实 MCP catalog refresh，再以公布的宿主名称从 `eval` 调用平台工具；同时检查 `mcp_result_to_file` 仅公布当前名称、仍走原工具授权及完整文件落盘路径。Pi catalog 保持原名，不能靠每步重注册、兼容别名或放宽权限掩盖所有权冲突。依据：[OMP 宿主适配](../scripts/omp-session.mjs)；真实 `/chat` 与 Work 双模式平台回传仍由主控验收。
- **确认日期**：2026-11-03。

### TP-L027：完成通知以实时轮次结束事件为准

**规则**：REST 状态可先于 SSE 结束事件变为终态，不能因页面刷新得到 idle 就提前销毁实时订阅。通知只认可同一 startedAt 的实时 active → done；连续轮次、历史回放和重连必须分别验证。

- **错误与原因**：2026-11-03 完成通知验收发现终态刷新与 SSE done 的时序竞争；连续轮次还可能读到上一轮缓存快照。已调整订阅释放与事件快照选择，并保留轮次身份判定。
- **证据与验证**：真实 Pi Work 连续执行 bash 后，浏览器主执行环境捕获同一 startedAt 的 active snapshot、done 和原生 Notification 投递；双标签只记录一次投递。自动化探针必须与应用处于同一执行环境，本次普通 evaluate 中的全局覆盖未观测到应用构造器，改用 CDP 主环境后获得真实记录，不能据空探针断言产品故障。
- **下次怎么验证**：在已完成的真实会话中继续一轮，切到后台，核对 SSE 轮次身份和实际通知调用；覆盖多标签、重连及回放不重复。依据：[订阅生命周期](../src/components/dashboard/work/WorkspaceWork.tsx)、[轮次判定](../src/components/dashboard/work/completion-transition.ts)、[通知投递](../src/components/dashboard/work/useWorkCompletionNotification.tsx)、[事件接口](../src/app/api/v1/work-sessions/[workSessionId]/events/route.ts)。

### TP-L034：统一系统安全策略必须覆盖所有消费者

**规则**：私网访问复用系统白名单及其解析、优先级和拒绝策略，不能为单一传输另建部署配置。诊断应先核对现有系统授权，再建议配置变更。

- **证据（2026-11-05，用户纠正）**：10030 的系统白名单已有 `*.gshbzw.com`，MinIO 解析到 `10.0.10.150`，A2A 文件却只读取独立 JSON 来源映射。初次诊断建议增加环境变量，没有识别已存在的系统授权。文件下载已切换到 `resolvePrivateHostsSettings()`；独立数据库和真实私网 HTTP 下载验证已保存名单放行，清空后在发出下一次请求前拒绝。
- **下次怎么验证**：覆盖精确主机、子域通配、IP、名单撤销和混合 DNS 答案；确认回环／元数据永不放行，Card／RPC 不随文件策略扩大。检查部署示例和界面说明没有保留第二套配置。
- **依据**：`src/lib/a2a/remote-network.ts`、`src/lib/admin/settings.ts`、`tests/unit/a2a-remote-network.test.ts`。

### TP-L035：新增执行入口类型须覆盖数据库约束与全部会话绑定白名单；用量费用不能信任沙箱上报

**规则**：新增入口时更新 [`ENTRY_KINDS`](../src/lib/agents/entry-kinds.ts) 和 `A2AEntryBinding_kind_check`。授权、会话绑定和日志复用该模型；用数据库约束与逐入口租约授权的集成测试防止漂移。Agent 用量费用按服务端模型单价计算，不依赖 Pi 上报的 `cost.total`。

- **证据（2026-11-05，触发器验收）**：触发器的集成测试和类型检查都通过了，但真实 webhook 运行先报 `A2AEntryBinding_kind_check` 违反（被统一记成 `TRIGGER_EXECUTION_FAILED`）；补上约束后，沙箱的模型代理又返回 403，原因是 `runtime-grant.ts` 等处只认 `chat/control/channel`，触发器会话因此拿不到 grant。另外 `buildPiModelsConfig` 把模型单价写死为 0，Pi 上报的费用始终为 0，按费用设的预算永远不会触发。修复后，同一 Agent 的定时和 webhook 运行都在真实沙箱中成功；按 ProviderModel 单价算出的费用为 1.2 美元/轮，第二轮越过 80% 告警并达到 100%，之后 REST 返回 402，智能体页面显示预算文案。
- **下次怎么验证**：新增入口时，用伪 OpenAI 上游跑一次真实沙箱回合，确认模型代理返回 200、会话写入 assistant 消息；为模型配置非零单价，核对 `AgentUsage.costMicros` 非零，并实际越过预算阈值。
- **依据**：[迁移](../prisma/migrations/20261105030000_agent_triggers_usage/migration.sql)、[运行时 grant](../src/lib/agents/runtime-grant.ts)、[用量计费](../src/lib/agents/usage.ts)、[Pi 模型配置](../src/lib/agents/sandbox-runtime.ts)。
- **确认日期**：2026-11-05。

### TP-L037：统一任务账本上的日志视图必须按来源分类

**规则**：对话、Work、渠道、控制 MCP、触发器与 Agent 间委派共用 `A2ATask` 账本；任何直接读取账本的日志或统计视图都要用 `src/lib/observability/views/task-origin.ts` 的 `entryRootSql` / `isEntryRootGrant` 区分普通运行与真正的 A2A，不能按表名把账本行都当作 A2A。

- **证据（2026-11-06，用户反馈）**：用户问为什么 Agent 对话出现在 A2A 日志里。事件写入已经把入口根任务记为 `agent.execution.*`，但 A2A 列表的 `ledger_tasks` 直接读取全部账本行；本地开发库 150 个任务中 144 个是普通运行，都显示成“内部 用户 → Agent”的 A2A 任务。现在拆出「智能体运行」视图，A2A 只保留入站、出站和委派（委派以运行的直接子任务为根，并链接来源运行）；`LogEvent.taskId` 把工具与 MCP 调用关联到所属任务。
- **下次怎么验证**：新增或修改读取账本的视图时，在同时有普通运行与委派的真实数据上核对两类行各自出现在哪个视图；回归见 `tests/integration/a2a-logging.test.ts` 的 “Agent runs and genuine A2A separation”。
- **确认日期**：2026-11-06。

### TP-L038：Pi 原生命令的前置条件提示不是运行失败

**规则**：`scripts/pi-sdk-session.mjs` 会把 SDK 抛出的未知错误统一收敛为 `PI_SDK_REQUEST_FAILED`。Pi 在会话未改变、也未调用模型时抛出的前置条件提示（例如 `/compact` 的 “Nothing to compact (session too small)”），应作为命令的完成结果返回，不能记成运行失败。

- **证据（2026-11-06，用户反馈）**：用户反馈“输入总是报错”。:3000 上短会话里的每一次 `/compact`，都在约 1.2 秒内以 `PI_SDK_REQUEST_FAILED` 失败，期间没有任何模型代理请求；原因是 Pi 的 `compact()` 在 `prepareCompaction` 返回空时直接抛错。修复后，在同一 Work 会话的真实沙箱里发送 `/compact`，任务状态为 COMPLETED，界面显示 Pi 的提示。
- **下次怎么验证**：在 `tests/integration/pi-sdk-host.test.ts` 中，对短会话执行原生命令，确认返回成功、没有发出模型请求、会话没有被改写；再在真实 Work 会话中发送一次。
- **确认日期**：2026-11-06。

### TP-L041：Discord 延迟确认必须完成原交互回复

**规则**：Discord 斜杠指令的 deferred ACK 不是最终回复；成功、权限拒绝和失败结果须按 interaction ID 回填原响应，不能另发频道消息替代。交互令牌只驻留内存、有界过期，不进入持久化事件或错误日志。

- **证据（2026-11-07，线上用户反馈）**：`/status` 和 `/upgrade` 已处理并另发普通回复，但 Discord API 仍保留空的原 interaction 响应，界面一直显示 thinking；`/upgrade` 的实际结果是渠道管理员权限不足，不是模型仍在执行。
- **修复与验证**：适配器按交互 ID 更新 webhook 的原响应，确认按钮结果清除旧按钮，线程回复保留交互 ID；拒绝准入只结束已有响应，不额外广播。四项新增回归修复前均失败，修复后相关 17 项通过；真实适配器对本地 HTTP 协议模拟服务的烟测确认两个并发响应完成且无重复频道消息，未冒充线上 Discord 端到端验收。
- **下次怎么验证**：检查原指令的 pending → completed 状态，而非只检查频道里有文字；覆盖同频道并发指令、确认按钮、权限拒绝、ACK/回复 HTTP 失败，以及错误中不泄露交互令牌。建议管理命令前先确认操作人的渠道管理员权限。
- **依据**：[Discord 适配器](../src/lib/agents/channels/adapters/discord/DiscordAdapter.ts)、[交互回归](../tests/unit/discord-interaction-replies.test.ts)。
- **确认日期**：2026-11-07。

### TP-L043：跨请求订阅回调必须保留观察者鉴权上下文

**规则**：进程内事件总线的发布者与 SSE 观察者可能属于不同请求。读取 Cookie 等请求上下文的持续鉴权须绑定订阅建立时的异步上下文，同时继续重查当前权限，不能直接继承发布者身份或缓存一次授权结果。

- **证据（2026-11-07，实时观察验收）**：真实频道执行已完成原生 `bash`，浏览器却在任务事件到来时显示“访问权限已失效”。订阅回调由带频道 Bearer 的入站请求触发，`getCurrentUser()` 读取发布者上下文而失去浏览器会话。共享 SSE 响应改用 `AsyncLocalStorage.bind` 绑定重查；新增回归修复前收到错误的 `revoked`，修复后返回最终快照，随后真正撤权仍关闭订阅。
- **下次怎么验证**：使用两个不同的异步身份建立订阅并发布任务事件，验证不会串用身份；再撤销观察者权限，确认结果清空。真实浏览器须订阅在先、由另一入口触发执行在后，并检查连续回合、暂停恢复和最终历史切换。
- **依据**：[SSE 响应](../src/lib/agents/execution/live-output-stream.ts)、[跨请求回归](../tests/unit/live-task-output.test.ts)、[频道权限回归](../tests/integration/agent-channels.test.ts)。

### TP-L042：可选渲染器关闭时应省略键，而不是传 undefined

**规则**：向 Markdown 等组件传入可选组件映射时，未启用的覆盖应从对象中省略；显式 `img: undefined` 可能覆盖组件库的默认渲染器。

- **证据（2026-11-07，#185 验收）**：资源预览禁用图片时引入条件 `img` 覆盖，普通 README 分支传入 `undefined`，已有相对图片链接回归报 `Element type is invalid`。改为条件展开映射后，资源预览和原 README 两文件共 7 项测试通过。
- **下次怎么验证**：同一轮覆盖新模式的恶意内容／图片隔离及默认模式的真实图片、链接渲染，不能只测新增开关开启的分支。依据：`PluginReadme.tsx`、`tests/unit/plugin-readme.test.tsx`。

### TP-L045：可配置上限必须贯穿数据流的每一跳

**规则**：把固定上限改成管理员设置时，先搜出同一数据流上所有同值常量（包括沙箱内脚本和生成的扩展源码），全部改为由调用方传入当前设置；已接收的数据按其校验过的实际大小继续流转，不因之后调低设置而被卡住。

- **证据（2026-11-10，用户验收）**：约 50 MiB 的 PDF 已按管理员设置的 A2A 文件上限接收入库，但暂存进沙箱时 `scripts/a2a-sandbox-files.mjs` 仍写死 `MAX_FILE_BYTES = 10 MiB`，报 `File exceeds 10 MiB.`，Python 尚未启动；沙箱文件回传与 `mcp_result_to_file` 也各自写死 10 MiB。`20261105010000_a2a_file_size_limit` 只改了下载、存储与数据库约束。
- **修复与验证**：脚本去掉默认值，要求调用方传入 `maxBytes`：回传和 MCP 结果文件使用当前 `a2aFileBytes`，暂存使用已存储文件的大小。在真实沙箱镜像中，通过 `docker exec -i` 暂存 50 MiB 用时 0.4 秒，Python 读取得到相同的 SHA-256；10 MiB 上限的回传被拒绝。
- **下次怎么验证**：`grep` 旧上限的数值和常量名，覆盖 `scripts/` 与生成源码；用大于旧上限的真实文件走完接收 → 沙箱 → 程序读取，不能只验证入口接收成功。依据：[沙箱文件脚本](../scripts/a2a-sandbox-files.mjs)、[暂存与回传](../src/lib/a2a/local-sandbox.ts)、[限值回归](../tests/unit/a2a-sandbox-files.test.ts)。
- **确认日期**：2026-11-10（用户报告）。

### TP-L046：会话历史读取不能复用当前执行授权

**规则**：工作区共享的只读会话按当前成员资格、持久化资源归属及根／父任务链授权，不要求观察者是任务发起人，也不使用 Agent 当前默认修订、可前移的 Context 指纹或当前执行策略验证历史。普通私有入口的根任务不因委派子任务共享而开放，详情、附件和流必须保留该私有边界。回复、审批、取消、重试继续独立检查原有执行权限；列表、详情、实时流与附件必须使用一致的读取边界，流仍持续重查成员资格。

- **证据（2026-11-11，PR #211 线上反馈）**：版本和新增路由均已部署，但 Work 的 A2A 列表按发起人筛选，任务树又以当前默认修订计算指纹；目标 Agent 的旧任务因此在侧栏消失，工作区日志仍可查看。隔离实例用另一名成员打开旧修订任务，实际显示原消息和产物；频道分组的折叠、刷新保留、深层搜索及 390px 布局也已通过真实浏览器检查。
- **下次怎么验证**：同一工作区至少两个账号；先产生真实根／子任务，再发布新默认修订并显式升级原入口 Context，验证另一成员可列出、打开、订阅并下载旧任务内容，但不能操作原任务。加入跨工作区、错配根子任务、成员移除后流撤权的拒绝案例，不能只验证发起人当前修订的单条任务。
- **依据**：[`getConsoleTaskTree` 与独立控制授权](../src/lib/a2a/console-tasks.ts)、[上下文列表](../src/lib/a2a/console-contexts.ts)、[核心集成回归](../tests/integration/a2a-local.test.ts)。
- **确认日期**：2026-11-11。

### TP-L055：输入栏本轮选择要按会话身份保存，不能混入稍后才到达的资源身份

**规则**：输入栏里的模型、思考强度等本轮选择只按 Agent 与会话（Work）身份存放；沙箱等创建后异步出现或变化的身份不能进入键。新会话创建后要把选择迁到同一个键，而不是另拼一个可能与渲染时不同的键。

- **证据（2026-11-17，用户反馈）**：Work 中把模型切到非默认后发出首条消息，回复实际使用所选模型，输入栏却回到默认模型。`WorkspaceWork` 的 `composerScope` 为 `agent:sandbox:session`：创建后把选择迁到 `agent:activeSandboxId:session`，但乐观会话的 `sandbox` 为 null，服务端数据到达后又换成会话自己的沙箱，两次都读不到选择。改为模型与思考强度使用不含沙箱的 `conversationScope`；隔离实例的真实浏览器中，修复前发送后 0.5s 即显示默认模型，修复后 40s 内（沙箱创建、回合执行完成）一直显示所选模型，已有会话的追问也保持选择。
- **下次怎么验证**：改动输入栏状态键时，用非默认选择从新会话发出首条消息，并在沙箱就绪、回合结束和后台刷新后再读一次输入栏显示。依据：`src/components/dashboard/work/WorkspaceWork.tsx`。
- **确认日期**：2026-11-17（用户反馈）。

### TP-L058：安全检查要放进共享鉴权入口，不能靠每个路由自己记得加

**规则**：适用于一类请求的安全检查（如会话 Cookie 写操作的同源校验）放在所有路由都会经过的鉴权入口里，默认生效；路由不再各自重复。确需不同期望来源的入口显式传入，而不是跳过。同源判断接受配置的公开地址或浏览器实际访问的主机，避免通过 IP／端口直连的部署因此无法写入。

- **错误与原因（2026-11-19，代码审计）**：`isSameOriginRequest` 只在 23 个文件中按需调用，`src/proxy.ts` 又不匹配 `/api`。直接用 `resolveRequestUser` 的 52 个写操作路由中有 46 个没有同源校验，包括 Agent 对话、Work 输入、MCP 终端会话与输入、助手 Run 和知识库写入。会话 Cookie 为 `SameSite=Lax`，同站不同源的页面（如兄弟子域）可以带 Cookie 发起简单请求。已改为由 `resolveRequestPrincipal()` 对会话的非 GET/HEAD/OPTIONS 请求统一校验来源，删除 10 处重复检查；沙箱 OAuth 授权页通过 `sessionOrigin` 传入其公开来源。
- **下次怎么验证**：新增或修改写操作路由时，确认它经由 `resolveRequestPrincipal()`／`resolveRequestUser()` 鉴权；测试会话请求在异源、`null`、缺失 Origin 时被拒绝，同源与 Bearer 请求照常通过。路由测试应模拟 `getCurrentUser` 而不是整个 `request-user`，否则测不到这条策略。
- **约束层**：结构，见 `src/lib/auth/request-user.ts`、`tests/unit/toolkit-principal.test.ts`。
- **确认日期**：2026-11-19（代码审计）。

### TP-L061：页面渲染不能等远端网络发现，只为弹窗准备的数据更不能

**规则**：导航进入的服务端页面只读数据库和进程内状态。远端 MCP 的 `tools/list`、目录持久化和授权同步属于显式刷新或执行入口，不放在页面渲染路径上；页面需要的字段（名称、状态）单独提供无网络的查询。

- **错误与原因（2026-11-20，用户反馈“点击助手都会卡一下”）**：`/chat` 页面调用 `listChatDeploymentOptions()`，对每个运行中的远端 MCP 获取连接锁、建立连接并分页拉取 `tools/list`，再写回目录、触发授权同步；而页面只把 `id`／`name`／`status` 传给助手编辑弹窗。本机对公共远端 MCP 单次 `initialize` 或 `tools/list` 实测 1.5–2.2 秒，每次进入助手页都要等这一轮。改为 `listChatDeploymentChoices()`，只查库和 supervisor 状态；带工具列表的实时发现保留在 `/api/v1/chat/assistants/resources`。
- **下次怎么验证**：给页面加数据加载时，沿调用链检查是否有 `mcpRpc`、`startProcess`、外部 `fetch` 或写库副作用；用浏览器从其他页面点击进入，对比 RSC 请求耗时，不只看热缓存下的 curl。MCP 详情页按设计会实时检查单个部署，不适用本条。
- **约束层（结构）**：[`src/lib/chat/resources.ts`](../src/lib/chat/resources.ts) 分开无网络的选项查询与实时发现。
- **确认日期**：2026-11-20。

### TP-L064：模型正常结束不等于有回复，空回复不能记为完成

**规则**：一轮最后一条模型响应既无可见正文也无工具调用时，按空回复处理：先按工作区重试预算和备用模型重试，仍为空则以 `PI_SDK_MODEL_FAILED: EMPTY_RESPONSE` 失败，不能以 `stopReason` 正常就把任务记为完成。

- **错误与原因（2026-11-25，用户反馈 Work 未做完却显示 `Task completed. Results: …`）**：`deepseek-v4.1-flash` 经 OpenAI 兼容网关时，把下一次工具调用以 DSML 标记写进思考内容，网关未转成 `tool_calls`，响应只有思考、正常结束。Pi 宿主只把 `stopReason` 为 `error` 的响应视为失败，任务被记为 `COMPLETED`，`agentEntryResult` 再用占位句补正文。该实例 14 天内同类情况 3 次，均为此模型。现有空流重试只匹配流错误文本，覆盖不到这种情况。
- **下次怎么验证**：用可控网关返回只有 `reasoning_content`、`finish_reason: stop` 的响应，确认有重试预算时重试且失败尝试不回放，无预算时以 `EMPTY_RESPONSE` 失败（原实现下返回成功）。
- **约束层（结构）**：`emptyModelReply` 接入重试判定和回合失败判定，见 [`pi-sdk-session.mjs`](../scripts/pi-sdk-session.mjs)；原因码在 [`runtime-failure.ts`](../src/lib/agents/runtime-failure.ts) 和 [`native-runtime-session.mjs`](../scripts/native-runtime-session.mjs) 登记；回归见 [`pi-sdk-host.test.ts`](../tests/integration/pi-sdk-host.test.ts)。
- **确认日期**：2026-11-25（用户反馈）。

### TP-L083：回复正文要同时覆盖中断和重试，已显示的不能丢，被替换的不能留

**规则**：停止或失败的轮次没有最终回复，已输出的流式正文就是全部内容，必须落库。自动重试会把失败尝试移出模型上下文，它的正文也要同时移出最终回复和所有实时输出。

- **错误与原因（2026-12-23，体验走查）**：`traceParts()` 只在流式正文与最终回复一致时保留正文，停止和失败的轮次因此清空全部正文。宿主只在切换备用模型时移除失败尝试的正文，同模型重试成功后，残段与完整回复拼在一起落库并交给渠道和 A2A 调用方。
- **下次怎么验证**：用可控网关分别模拟“输出一半后停止”“输出一半后断开、重试成功”“每次都断开直到重试耗尽”，检查实时画面和刷新后的正文。
- **约束层（结构）**：宿主发出 `reply_start`／`reply_discarded`，见 [`pi-sdk-session.mjs`](../scripts/pi-sdk-session.mjs)；回归见 [`pi-sdk-host.test.ts`](../tests/integration/pi-sdk-host.test.ts) 和 [`work-agent-revisions.test.ts`](../tests/integration/work-agent-revisions.test.ts)。
- **确认日期**：2026-12-23。
