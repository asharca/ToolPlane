# 开发流程、测试与 CI

使用方式和记录规则见[错题本索引](../LESSONS.md)。

### TP-L003：检查暂存文件，也要使用暂存版本的项目上下文

**规则**：提交检查针对完整的暂存快照运行，不混入工作区尚未暂存的配置或依赖声明，不改写用户的部分暂存内容。

- **错误与原因**：只抽取待提交源码、遗漏 `package.json` 等上下文，会让 Biome 丢失 React/Next 规则或误报有效的局部例外；读取工作区配置又会验证一个并未提交的组合。
- **下次怎么验证**：在隔离临时仓库中检查部分暂存场景，让源码、配置和依赖声明的暂存版与工作区版不同；确认检查结果由索引内容决定，检查前后索引及工作区内容均未被改写。
- **证据**：[Unreleased 修复记录](../CHANGELOG.md#unreleased)中的暂存快照上下文修复；[check-staged.mjs](../scripts/check-staged.mjs)从索引提取源码及 `biome.json`、`.gitignore`、`package.json`，在临时目录执行检查并清理。
- **确认日期**：历史日期未知；初始整理于 2026-10-18，未统计复发次数。

### TP-L004：测试保护核心行为，不锁定实现细节或覆盖率数字

**规则**：永久测试以核心用户行为和安全不变量为边界，优先复用真实集成链路；普通页面、样式、文案、种子名称、内部转发和查询形状不建立长期断言。覆盖率仅作诊断，不设全仓百分比门槛。

- **错误与原因**：用户在 2026-10-26 要求收敛到核心功能。清理前单元与集成测试共 561 个文件、约 5.12 MB，业务源码约 6.41 MB；其中大型 mock 测试和种子名称断言随实现调整频繁返工，已有的全仓四项 80% 门槛不能区分这类断言与真正的行为保护。
- **下次怎么验证**：新增永久测试前指出它保护的核心失败后果，并检查集成测试是否已经覆盖；重构应尽量不需要同步改写内部调用快照。CI 运行保留的核心套件，实际执行受影响路径，不以覆盖率或测试数量替代正确性。
- **证据**：清理前的 [sandbox actions 大型 mock 测试](https://github.com/asharca/ToolPlane/blob/8dab4aa09edbf187832c1d2ae7c48ec9d2a36432/tests/unit/sandbox-actions.test.ts)、[种子数据断言](https://github.com/asharca/ToolPlane/blob/8dab4aa09edbf187832c1d2ae7c48ec9d2a36432/tests/unit/smoke-mcp-catalog.test.ts)；现行边界见 [AGENTS.md 的 Verification](../AGENTS.md#verification) 与 [README 开发命令](../README.md#开发命令)。
- **验证隔离补充（2026-11-01）**：A2A 集成测试与运行中的开发服务共用数据库时，开发 worker 可领取测试任务并创建 Deployment，干扰远端状态与容量断言；Postgres 日志确认 A2AContext 插入与 Deployment 插入形成 Agent／Workspace 锁死锁。串行测试文件不能隔离另一个服务进程；运行任务型集成测试应使用不被开发 worker 连接的独立本地数据库。检查数据库连接目标，并用独立库重跑受影响的 A2A 集成场景。
- **环境传递补充（2026-11-03）**：仅在 Eval 中构造隔离库环境对象、却未传给实际启动测试的 shell，仍会连接开发库；本次中止误启动并按精确 fixture ID 清理残留，随后在独立库通过 102 项集成检查。启动测试的同一进程必须设置并检查实际 `DATABASE_URL` 的主机和库名，不以另一个进程里的变量作为隔离证据。
- **共享开发库复发（2026-11-27，每会话沙箱切换）**：在 `.env` 指向的开发库上运行 A2A 等集成套件时，运行在 :3000 的开发实例仍连着同一个库。中途取消 `a2a-local.test.ts` 后，残留测试工作区里有 109 个 `running` 状态的会话沙箱行；开发实例重启后，运行时所有者为它们启动了 108 个真实的 runsc 容器。随后按这个测试工作区的沙箱 ID 删除了容器和卷，并删除了该工作区。同时运行的组合套件里还出现了 deadlock 和 5 秒超时，单独重跑时消失。下次运行任务型集成测试前，先停止连接同一库的开发实例，或改用独立库；不要中途取消集成测试，取消后立即按 fixture 工作区清理。
- **独立 UI 实例补充（2026-11-05）**：临时 Next 启动器曾被继承的 `DATABASE_URL` 覆盖 `.env`，隔离库仍使用了错误数据库的口令；修正后又与已有 Connector broker 共用端口，导致 readiness 返回 503。验证实例须显式确定实际子进程的连接目标及配置优先级，并隔离 HTTP、Connector 与运行时所有权域；`Ready in` 不替代 `/api/v1/readiness`。本次换用干净独立库及独立 broker 端口后 readiness 为 200，再验证真实管理员保存、刷新、审计与恢复默认；未修改线上配置或清除既有实例的 dirty 标记。
- **独立实例复发（2026-11-11）**：后台服务进程继承了宿主会话的 `CONNECTOR_WS_PORT=19321`、`NEXT_PUBLIC_APP_URL` 等变量，覆盖 `.env` 中为隔离实例设置的 broker 端口，启动恢复以 `EADDRINUSE` 失败、readiness 503；本次新增的 `runtime.deployments.reconcile_failed` 事件直接给出了端口原因。改用 `env -i` 仅传 HOME／PATH／PORT 启动并按日志给出的 ACK 恢复一次后 readiness 200。下次启动独立实例前，读取实际子进程的 `/proc/<pid>/environ` 核对 `CONNECTOR_*`／`DATABASE_URL`／`PORT`，而不只检查当前 shell 的 `env`。
- **预检 fixture 补充（2026-11-02）**：`a2a-local.test.ts` 每次 `beforeEach` 为五个 Agent 完整发布修订，反复执行相同 Docker 原生能力预检，导致 24 项在 hook 的 10 秒上限超时。授权数据库用例沿用 `agents-mutations.test.ts` 的真实配置捕获与事务内不可变修订 fixture，不绕过数据库约束；原生发布预检保留在显式发布与运行时验收路径。未提高 timeout，修正后本地委派与历史资源两文件 71 项在 34.47 秒通过。历史 fixture 同时须原子写入子定义与当前版本，固定修订会话须显式标为已解析，不能靠放宽数据库约束让测试通过。
- **冷启动 fixture 复发（2026-11-15）**：完整 CI [43714665484](https://github.com/asharca/ToolPlane/actions/runs/43714665484) 的频道 follow-up 队列用例超出 5 秒；它为取得会话 ID 调用 `piCommandChannel()` 发布修订（含 `preparePiRuntime()`）并执行首轮，实际断言却只覆盖 durable ingress、sender 授权和消费回执。隔离库诊断中，fixture 为 2407ms、首轮额外 387ms、目标断言仅 38ms，没有等待事件或轮询卡死。改用同文件已有的直接数据库频道/会话 fixture，保留真实去重、授权和回执路径，不提高用例 timeout；该文件 18 项通过。下次先分段测量 fixture 与目标路径，避免让不涉及执行的回归承担原生运行时冷准备。
- **A2A 方向授权复发（2026-11-25）**：在独立 PostgreSQL 上逐次计时，Pi 的 Docker 能力预检每次耗时 1.82–2.02 秒。通信测试在 `beforeEach` 发布六个 Agent 的修订，超出 10 秒；控制台测试三次切换方向并发布修订，超出 5 秒。两个套件通过 [修订夹具](../tests/integration/agent-revision-fixture.ts) 隔离 SDK 准备和能力预检，继续走真实的修订授权、事务写入和实时撤权路径。
- **Node 版本补充（2026-11-05）**：首次 A2A 文件验收命令实际使用继承 PATH 中的 Node 22.12.0，不符合 `package.json` 的 Node ≥26.12.1 要求，集成 fixture 的 10 秒 hook 超时。显式使用已安装的 Node 26.12.1 后，同一隔离库的五文件 148 项检查通过；未提高超时。下次在启动检查及 UI 的实际子进程中核对 `process.version`／`process.execPath`，并让 pnpm 子命令沿用同一 PATH；不能以另一个终端的版本或工具退出码推断运行环境。依据：[运行时要求](../package.json)、[文件存储回归](../tests/integration/a2a-files.test.ts)。
- **Node 版本复发（2026-11-15，Pi 1.5.2 升级）**：继承 PATH 的 `/usr/bin/node` 为 18.19.1，`pnpm install` 先报 `Unsupported engine` 并 `Recreating node_modules`，随后因 frozen lockfile 失败，留下空的 `node_modules`，`tsc` 随之找不到。改为前置 `~/.nvm/versions/node/v26.12.1/bin` 后重新安装和类型检查通过。下次在执行任何 pnpm 安装前先核对 `node -v` ≥ 26.12.1；看到 `Unsupported engine` 立即停止，不继续依赖该 shell 的安装结果。
- **共享开发实例补充（2026-11-07）**：在用户正在使用的 :3000 上验收「我的插件」批量操作后，两个 OMP 插件安装变为已卸载；我先按自己的点击误判并用 SQL 恢复，随后拦截 server action 请求体重放同一点击序列，确认本次只发出 OcrPlane 的更新，才撤回恢复、还原用户的卸载结果。共享实例上出现意外变更时，先用请求载荷、操作时间或日志确认操作来源，再决定是否回滚；能隔离时改用独立实例或独立库，破坏性批量操作只选验收专用数据。
- **分片 CI 验收补充（2026-11-12）**：CI 优化 PR [#224](https://github.com/asharca/ToolPlane/pull/224) 的完整运行 [43152634170](https://github.com/asharca/ToolPlane/actions/runs/43152634170) 在普通 validate 通过后仍发现会话反馈 GET 消耗旧测试的顺序 fetch mock、worker mock 缺少当前查询依赖，以及集成 fixture 超时。分片文件集合完整不代表行为通过；调整执行拓扑后必须跑真实完整 CI，HTTP fixture 按请求身份响应，禁止把只读请求误作越权写入或为求绿跳过失败用例。
- **多 worktree 并行验收补充（2026-11-15）**：同时为多个 worktree 启动独立 dev 实例验收时出现三类假故障：① 在同一 worktree 交替执行 `pnpm typecheck`（`next typegen`）与 `pnpm dev` 后，dev 路由表多次缺失动态 API（`/api/v1/agent-runtime/tasks/{id}/tools`、feedback、A2A console 等返回 404，handler 未被调用，`app-paths-manifest.json` 中没有这些路由），Work 因此报“MCP server 不可用”或“无法确认操作是否成功”，一度被误判为功能回归；删除 `.next` 后重启即恢复（触发机制未完全确认）；② 所有实例都在 `localhost` 不同端口上，浏览器按主机名共享 cookie，累积到 HTTP 431 后页面与 server action 全部异常；③ 端口被其他项目占用时 readiness 返回的是别的服务。下次：类型检查后先删 `.next` 再启动 dev 实例；验收前清理 `localhost` cookie 或为每个实例使用独立浏览器上下文；启动前确认端口归属。判断回归前先看路由是否真的执行（`http.request` 日志）。
- **Turbopack 路由复发（2026-11-17）**：同一 worktree 的 Turbopack dev（Next 16.2.9）在删除 `.next` 后重启仍对 `/api/v1/chat/assistants`、`/api/v1/agents/{id}/revisions`、`/app/{ws}/agents/{id}` 返回 Next 的 HTML 404，路由已编译但 handler 未执行（未登录请求本应返回 401 JSON）；同一代码改用 `next dev --webpack` 后同样请求返回 401。下次删 `.next` 仍复现时，先用未登录请求区分“路由未命中”（HTML 404）与业务拒绝（JSON 401/404），再换 webpack dev 验收，不据此判断功能回归。
- **确认日期**：2026-10-26；2026-11-11（独立实例环境继承复发）；2026-11-15（多实例并行验收）；2026-11-17（Turbopack 路由未命中）。

### TP-L063：整体改写 locale JSON 会静默删掉别人刚加的键

**规则**：合并或改写 `messages/*.json` 时只增改本次需要的键，不用旧副本整体覆盖；代码里静态可知的翻译键必须在中英文目录中都存在。

- **错误与原因**：2026-11-22 `c7399539`（供应商 OAuth）提交时，两份目录用的是 `c7dd933c` 之前的内容，删掉了触发器订阅的 32 个键；中英文界面都直接显示 `console.agentAutomation.githubReason.ci_activity` 等原始路径，`tsc`、Biome 与测试都不检查键是否存在。同一检查还发现 v0.33.0（`439f7610`）删掉的 `console.agents.uploadingAttachments` 仍被两个输入栏引用。
- **下次怎么验证**：`pnpm check` 中的 `scripts/check-invariants.mjs` 解析 `useTranslations`／`getTranslations` 绑定的命名空间，检查字面量键（含条件表达式两支）和模板字面量的分组前缀在 en、zh 中都存在；用 `c7399539` 的目录运行会报出上述全部缺失。翻译函数作为参数传递或键完全动态时不在检查范围，仍需实际页面验收。
- **约束层（检查）**：[`check-invariants.mjs`](../scripts/check-invariants.mjs)。
- **确认日期**：2026-11-22（用户报告）。

### TP-L030：CI 提速要减少默认工作，不只缩短超时

**规则**：用户要求轻量 CI 时，先读取真实步骤耗时，将静态检查与数据库、运行时测试拆成独立作业；不能只缩短超时或把完整测试换成仍需建库的测试子集。超时是失败上限，不是性能目标。

- **证据（2026-11-04，用户再次纠正）**：默认检查虽已缩为 6 个测试文件，仍启动 PostgreSQL、应用迁移，总耗时约 1 分 46 秒；其中静态检查约 49 秒、测试约 14 秒、容器准备约 12 秒。默认 `validate` 进一步只保留静态检查并缓存 TypeScript 增量结果，数据库与完整测试留在手动作业；不再让默认作业声明数据库服务。
- **下次怎么验证**：以不可连接的数据库地址运行默认命令，确认不访问数据库；实际观察 GitHub 新作业及其耗时，再报告提速结果，不能拿本地热缓存时间代替远端结果。
- **意图澄清（同日）**：用户明确不要求额外限制 CI 时间，只要求实际运行更快。默认作业不设置人为超时，不能用降低超时上限冒充性能优化；保留纯静态检查与缓存方案。
