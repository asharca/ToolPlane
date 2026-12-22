# 运行时、沙箱与发布

使用方式和记录规则见[错题本索引](../LESSONS.md)。

### TP-L001：进程活着、版本正确，不代表运行时可用

**已提升规范**：[AGENTS.md 验证要求](../AGENTS.md#verification)；升级和接管仍遵循[运行时运维](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/RUNTIME_OPERATIONS)。

- **历史证据**：[变更日志](../CHANGELOG.md)中的升级判定与排空修复；2026-10-30 修改 Next 配置后旧 owner dirty 标记使 readiness 返回 503，按原域核验并恢复后返回 200。
- **默认浏览器镜像补充（2026-11-15，真实 Work 首轮失败）**：新 sandbox target 把原 devcontainer 的 root 改为 node；实际已初始化会话卷根为 root:root 0755，宿主尚未物化即 EACCES，外层只见 PI_EXECUTION_FAILED 且工具数为0。只用绑定宿主目录并显式 `--user` 跑驱动测试会掩盖该问题；空卷自动 copy-up 也会继承镜像目录权限，与已预填会话卷不同。恢复原镜像用户语义，保持 cap-drop ALL/no-new-privileges。只读诊断确认失败容器 /workspace 不可写且 .toolplane 不存在；同镜像配 root-owned/no-copy 临时卷重现 UID1000 EACCES，恢复 root 后 bootstrap 成功。新增 `tests/integration/agent-browser-image.live.test.ts` 在不覆盖镜像用户、root-owned 卷、默认资源限额下调用真实 turn preparer 并启动 Chromium；该回归尚待主控执行，新镜像全链路也待复验。
- **同日浏览器资源复验补充**：默认PID128/1CPU/512MiB与PID1=sleep下，Chromium按宿主CPU创建线程、进程组一起SIGKILL导致后代被不回收的PID1收养，真实Work迫使模型修改/usr/bin/chromium才可运行。驱动改为cgroup/affinity限核、单进程参数与Python Linux subreaper，先杀Chromium组及被收养后代、waitpid后再结束supervisor，Node等待完整关闭。获准真实镜像回归在上述生产限额下10轮open/text/screenshot/close通过，采样pids.current最大76、僵尸0；取消与PID降到32后的固定BROWSER_RESOURCE_LIMIT也回收无僵尸。下次必须保留生产PID1模型、重复开关和资源耗尽验收，不用Node作为PID1或加--init掩盖回收缺陷。证据：`scripts/pi-optional-tools/browser.mjs`、`tests/integration/agent-browser-image.live.test.ts`。
- **同日 Chromium157 CI 补充**：强制 single-process/in-process-gpu 在 headless Ozone 触发 `gl_factory_ozone.cc:62 Expected Mock or Stub, actual:0` 原生断言；supervisor 活着不代表页面仍可用，最后只报 BROWSER_TIMEOUT。恢复标准 Chromium 多进程初始化，保留 affinity/cgroup 限核及 subreaper，不放宽超时或跳过 file URL。回归改成真实 file HTML+Canvas；获准本机2文件/5测试通过，默认资源下10轮成功、pids.current采样最大119，关闭/取消/PID32耗尽均无僵尸；修正后远端CI由主控验收。证据：[CI原生堆栈](https://github.com/asharca/ToolPlane/actions/runs/43719906020)、`scripts/pi-optional-tools/browser.mjs`、`tests/integration/agent-browser-image.live.test.ts`。
- **2026-11-01 证据**：源码导出和测试通过，Turbopack instrumentation 模块图仍缺失 A2A 新导出；受控重启后恢复。另一次独立 Node 进程继承失效 `NODE_CHANNEL_FD` / `NODE_CHANNEL_SERIALIZATION_MODE`，完成后 SIGABRT；排除这两个进程私有键后退出 0。
- **2026-11-02 证据**：OMP 真实 Work 首轮以 `Sandbox command failed (2)` 失败，原因是每轮技能目录不匹配 materializer 的安全白名单；随后真实 CLI 启动又发现 `find` 不属于当前可用内置工具。配置/类型测试无法覆盖这两步。Webpack 冷启动还将 early-return 后的 Node 动态导入纳入 Edge bundle；改为正分支保护后 readiness 200。依据：[沙箱执行器](../src/lib/agents/sandbox-runtime.ts)、[运行时工具清单](../src/lib/agents/runtime-kind.ts)、[instrumentation](../src/instrumentation.ts)。
- **同日 UI 验收补充**：开发实例遗漏磁盘上已存在的 Work UI 路由，独立 typegen 和生产构建均能识别；完整构建返回 200 后，真实 ask → 浏览器回复 → todo 完成闭环通过。切换本地生产模式还暴露 `.env` 的公开地址端口与验收监听端口不同；仅为验收进程明确设置 `TOOLPLANE_RUNTIME_ORIGIN` 后回调恢复。下次除 readiness 外，还须核对沙箱实际回调地址及带认证的 UI 路由，并完成一次真实交互，不能用构建通过代替验收。
- **同日原生子任务补充**：固定 OMP 18.14.0 实测暴露 `pi.typebox` 是含 `Type` 的模块、task 的 `tools` 指父 eval 工具而非内置工具白名单、batch `context` 不能为空，以及子代理发现使用私有 HOME 下的 `.omp/agent`。仅测转换函数未覆盖这些 ABI。下次先用固定二进制完成扩展启动与真实子任务，再验收问答回传；同步迁移技能落盘路径和 materializer 白名单。普通子任务的 todo 被上游主动移除，不能以模拟实现冒充原生支持。依据：[原生宿主](../scripts/omp-session.mjs)、[可信策略](../scripts/omp-policy.mjs)、[任务输入边界回归](../tests/unit/omp-capability-runtime.test.ts)。
- **2026-11-03 导入验收补充**：模拟外部边界的导入测试通过后，真实 OMP loader 依次暴露 tmpfs 默认 `noexec` 无法映射原生 addon、离线启动仍需要 `auth: none` 的模型描述、RPC 真实命令为 `get_available_commands` 而非 `get_commands`。固定二进制的无网络、无凭据隔离启动修正后，实际加载两个导入包与一个技能成功。真实 MCP 目录发现也成功，但 Docker `--rm` 与显式删除竞态抛出 `removal ... is already in progress`，使预览失败并遗留临时记录；清理须在同一总截止时间内确认删除完成，不能吞错或仅等待进程退出。下次同时验证真实加载器、工具发现和预览资源回收，而不只看模拟的提交成功。依据：[原生预检](../scripts/omp-preflight.mjs)、[预检隔离环境](../src/lib/agents/omp-preflight.ts)、[容器删除](../src/lib/process/deployment-runtime-container.ts)、[生命周期回归](../tests/unit/deployment-runtime-container.test.ts)。
- **2026-11-03 用户反馈后的过程验收**：最终回复成功没有覆盖三种进行中故障：Work 每五秒刷新使翻译函数身份变化，子智能体 effect 将其当请求依赖，列表在 994px 与 72px 间跳变；运行态活动被 208px 窗口裁剪，展开还会触发自动滚到底；Pi 宿主发扁平 text_delta 而消费方仅识别 message_update，真正增量被丢弃，结束补发掩盖问题。修复后两轮后台刷新无额外子智能体请求、列表高度稳定；真实 Pi Work 在结束前收到多个正文增量；移动端工具结果可滚到尾标记。下次必须验收后台刷新、运行中展开和终态前增量，而非仅截图最终回复；驻留宿主协议更新还须触发安全重载。依据：[配置加载](../src/components/dashboard/agents/SubagentResources.tsx)、[活动容器](../src/components/dashboard/ConversationMessage.tsx)、[会话滚动](../src/components/agents/message-scroller.tsx)、[Pi 宿主](../scripts/pi-sdk-session.mjs)、[真实宿主回归](../tests/integration/pi-sdk-host.test.ts)。
- **产物预览刷新补充（2026-12-07，用户反馈侧栏预览闪烁）**：Work 有渠道或触发器时每 15 秒 `router.refresh()`，`sessionArtifacts` 重建为新对象；`ArtifactsPanelBody` 的 `load` 以整个产物对象为依赖，`PreviewContent` 的加载 effect 随之清空内容、显示“正在加载预览…”并重新请求附件。**约束层（结构）**：`FilePreviewDialogProps` 新增必填的 `sourceKey`，`FilePreviewDialog`／`FilePreviewBody` 以它作为 `PreviewContent` 的 key，加载通过 `useEffectEvent` 读取最新 `load`，调用方传什么回调身份都不会再触发重载。真实浏览器打开侧栏预览后连续三次 RSC 刷新不再重新请求附件，切换产物仍加载新文件。依据：[预览加载](../src/components/dashboard/FilePreviewDialog.tsx)、[工作区面板](../src/components/dashboard/work/WorkspacePanels.tsx)。
- **同日侧栏挤压滚动补充（用户反馈）**：打开右侧面板使对话列从 980px 缩到 460px，内容高度增加约 4000px，旧 `scrollTop` 落在靠前的消息；`MessageScroller` 的 ResizeObserver 把这次重排当作流式输出，用 smooth 动画约 1 秒滚到底。重排（内容宽度或视口高度变化）改为在 ResizeObserver 回调内以 `auto` 贴底，绘制前完成；宽度不变的输出增长仍平滑跟随。绘制后采样确认开关面板均无中间帧。下次改动会改变对话列宽度的布局时，在贴底状态下开关面板并按帧采样 `scrollTop`。依据：[会话滚动](../src/components/agents/message-scroller.tsx)。
- **2026-11-04 本地替换补充**：前一轮直接调用 Next CLI 的实例退出后，受管启动器检测到 dirty 标记并拒绝接管。确认旧 PID 已退出、没有活动 Work／助手 Run 或相关 Docker exec/cp 后，按运维流程使用日志给出的准确 ACK 单次恢复，readiness 返回 200。后续本地生产验收也必须通过 `pnpm start`／`scripts/start-server.cjs`，不能用 Next 的 Ready 日志代替受管停机和运行时就绪。
- **同日导航轨道补充**：用户指出轨道出现后正文被挤压、与输入栏错位。原因是已绝对定位的 PreviewRail 又触发消息视口单侧 `pr-10`，输入栏没有同等占位。移除此应用层动态占位后，真实浏览器中轨道显隐均不改变消息列和输入栏的左右边界；1280px 与 390px 视口、长消息导航跳转均已检查。下次验证轨道出现前后的共同列宽与中心线，而不只看一张有轨道的截图。依据：[消息滚动容器](../src/components/agents/message-scroller.tsx)、[输入栏](../src/components/dashboard/ConversationComposer.tsx)。
- **同日终端刷新补充（用户反馈）**：Work 后台刷新改变翻译函数及输入回调身份，`SandboxConsole` 的 effect 清理直接 DELETE 当前 PTY，再创建新 shell。终端初始化改用 `useEffectEvent`，仅由资源身份、面板和运行状态或显式重连控制生命周期；创建晚返回时按自身 session ID 回收，不覆盖新终端。真实浏览器连续四轮后台刷新后，shell PID、环境变量、当前目录与未提交命令保留；真实延迟创建与手动重连验证旧 PTY 被回收且新 shell 可交互。下次除观察连接状态，还须检查后台刷新期间的 PTY 创建／删除及真实 shell 状态。规范：[沙箱终端生命周期](https://asharca.github.io/toolplane-docs/docs/zh/guides/docs/SANDBOXES#智能体共享沙箱与会话目录)；实现：[SandboxConsole](../src/components/dashboard/sandboxes/SandboxConsole.tsx)。
- **同日发布前迁移验收**：全新数据库连续部署时，相邻 MCP 迁移在同一连接重复 `CREATE FUNCTION pg_temp.mcp_catalog_names`；后一个迁移改为 `CREATE OR REPLACE FUNCTION`。隔离空库的完整 `prisma migrate deploy` 退出 0 后删除验收库。已有开发库上分次迁移成功不能替代发布前同连接的完整迁移链验证。依据：[目录跟随迁移](../prisma/migrations/20261101010000_mcp_bindings_follow_catalog/migration.sql)。
- **同日完整 CI 补充**：迁移解锁后，核心套件发现 14 个失败：资源授权测试向按钮而非选择框原生表单值发送 change，旧 SSH 文件注册表夹具调用已退役入口，OMP 包禁止断言和 MCP 清理调用次数断言仍绑定旧实现。修正真实表单值交互，移除失效契约／调用形状断言，不放宽运行时授权。修正后的四个文件共 106 项测试分别通过（95＋11）；发布仍须等待完整 CI，不能用局部测试或预推送类型检查替代。
- **发布 CI 契约补充（2026-11-12）**：`v0.37.0` 发布前完整 CI [43061829601](https://github.com/asharca/ToolPlane/actions/runs/43061829601) 暴露 83 项测试及一个套件失败：真实宿主 fixture 缺少新 HOME／XDG 和 workspace 配置，日志上下文／传输设置 mock 未跟随当前依赖，历史沙箱 fixture 违反 Agent 共享运行时唯一约束。更新真实宿主启动契约时必须同步所有独立进程和容器 fixture；共享目录由可信配置传入，生产保持 `/workspace/shared`，测试使用隔离临时目录，不能依赖执行者 HOME 或根目录写权限。下次发布前运行完整 CI，并核对启动失败的首个 stderr；不能靠放宽生产校验、延长超时或保留旧授权契约求绿。
- **历史附件回放补充（2026-11-19）**：[完整 CI](https://github.com/asharca/ToolPlane/actions/runs/44547274921) 发现删除附件后允许历史消息降级回放，但旧测试仍要求返回 409。修改附件删除契约时同时验证历史回放与新附件认领；前者不得读取缺失或越权文件，后者仍须拒绝不可用附件。约束层：[`attachment-messages.test.ts`](../tests/unit/attachment-messages.test.ts)。
- **宿主静态依赖补充（2026-11-15）**：全量 CI [43714694704](https://github.com/asharca/ToolPlane/actions/runs/43714694704) 的 `pi-package-capture.test.ts` 隔离容器复制了 `pi-sdk-session.mjs`，却漏掉其新增静态依赖 `pi-sdk-context.mjs`，以 `ERR_MODULE_NOT_FOUND` 无法启动；主执行器已正确物化该文件，直连仓库宿主的检查因此不能覆盖遗漏。新增宿主静态 import 时须同步每个独立容器的复制清单，并运行真实 capture/reconnect 回归，不能只验证主执行器或仓库内的宿主。
- **LSP 扩展上下文补充（2026-11-15）**：主控真实 Work 中同回合 `write a.ts`、`read a.ts` 成功，LSP 相对路径却失败、绝对路径成功；先前 live fixture 直接传正确 `{ cwd }`，未覆盖 SDK wrapper 的执行上下文覆盖。Pi `wrapToolDefinition` 优先使用显式执行 context 而非 runner context，工具不能据此推断可信会话根。LSP 改由宿主传入创建会话的同一 cwd，保留真实路径范围检查；回归通过真实 loader/runner/wrapper 注入与会话不同的进程 cwd，并断言相对路径、原生 write 互通及安全失败 details。该 live 回归 1 用例通过，不替代更新宿主后的真实 Work 复验。依据：`scripts/pi-sdk-session.mjs`、`scripts/pi-optional-tools/lsp.mjs`、`tests/integration/lsp-tools.live.test.ts`。
- **同日合并后重跑补充**：PR 全套通过后，main 的后台聊天测试读出 `succeeded` 在 `tool_calling` 之前；测试查询没有 `orderBy`，而真实订阅按 `sequence` 升序。测试改用同一持久序号排序，不修改运行时事件和状态机。数据库无显式排序不保证插入顺序；不能依赖本机或某次 CI 的行返回顺序。依据：[后台执行测试](../tests/integration/chat-background.test.ts)、[事件订阅](../src/lib/chat/run-control.ts)。
- **同日生产升级演练补充**：旧库多个会话共用一个 AgentRuntime 沙箱，Hermes 退休迁移先回填 Conversation.sandboxId，但其唯一索引直到后续共享沙箱迁移才删除，恢复库实测触发 `Conversation_sandboxId_key` 冲突。把索引解除提前到回填之前，后续删除改为幂等；同一备份重建后，正式镜像加只读修正迁移的完整 27 项升级成功。空库迁移通过不能覆盖真实旧库的数据分布，切换前须从生产备份恢复并验证完整待执行链。
- **同日生产 Pi 迁移补充**：容器内原生预检把私有 `/tmp` 暂存目录交给宿主 Docker daemon bind mount，真实发布报 `PI_CAPABILITY_PREFLIGHT_FAILED` / `bind source path does not exist`；readiness 当时仍为 200。部署增加同绝对路径的专用 `TMPDIR` 挂载并受控重建后，17 个新 Pi 修订均完成真实预检与发布。下次容器化验收须覆盖准备／应用修订，不能只验应用启动。规范：[运行时运维](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/RUNTIME_OPERATIONS)；实现：[原生预检](../src/lib/agents/sandbox-runtime.ts)。
- **SDK 导出补充（2026-11-05，线上保存失败）**：共享 `TMPDIR` 不能让应用私有 `/app/scripts/pi-sdk-install.mjs` 在 daemon 宿主出现。固定 SDK 镜像改由 stdin 接收应用读取的可信源码，保留禁网、只读根和降权。真实生产容器设置保存越过导出并成功发布修订；下次必须用脚本仅存在于应用容器内、无现成 SDK 缓存的部署路径验证，不能以宿主进程成功导出代替。
- **隔离进化评测补充（2026-11-12）**：新的 Pi 评测宿主把 `@earendil-works/pi-ai` 当作镜像根依赖导入；固定捕获镜像实际只直接安装 coding-agent，真实禁网容器返回 `ERR_MODULE_NOT_FOUND`。改为沿用原宿主的 SDK 真实路径加 `findPackageJSON` 解析传递依赖。修复后接入受控模型网关的真实隔离 Pi 调用原生 bash 返回 `EVOLUTION_NATIVE_OK`，经过两次模型请求并记录 60／24 输入输出 tokens，容器已回收；这验证执行链路，不代表模型质量提升。下次新增宿主入口须在固定镜像内验证依赖解析和一次原生工具结果；宿主仓库的提升依赖布局不代表镜像布局。依据：`scripts/pi-evolution-session.mjs`、`src/lib/agents/evolution/isolation.ts`、既有 `scripts/pi-sdk-session.mjs` 的依赖解析。
- **Advisor 宿主依赖补充（2026-11-15，完整 CI [43714711054](https://github.com/asharca/ToolPlane/actions/runs/43714711054)）**：`pi-sdk-session.mjs` 增加静态导入后，生产 `runPiSdk` 已复制并签名 advisor 源码，但包捕获真实容器 fixture 的独立复制清单漏掉 `pi-sdk-advisor.mjs`，即使 advisor 关闭也在宿主启动阶段抛出 `ERR_MODULE_NOT_FOUND`。新增可信宿主静态依赖必须同步所有独立物化清单，不能只验证仓库原路径启动；修复捕获 fixture 的依赖闭包，保留静态导入以免隐藏缺失部署文件。预检使用独立 `pi-sdk-preflight.mjs`，不导入会话宿主，无需额外复制。依据：`tests/integration/pi-package-capture.test.ts`、`src/lib/agents/sandbox-runtime.ts`。
- **Advisor 主线合并约束（2026-11-16）**：审查请求与 fallback／role model 复用修订固定的 provider/model 授权和密钥混淆网关；宿主统一记录扁平 `modelUsage`，按实际模型汇总审查、压缩和主回复用量，不能用“总量减审查量”重建单一主模型明细，否则会覆盖 fallback／role model 计费。预算提醒仍按任务总费用触发，失败回合也保留已消耗用量与审查记录。
- **自进化端到端补充（2026-11-12）**：UI 显示 1 次原生工具调用，不代表经验已持久记录；普通 SDK stdio 事件原先只有实时展示，计数接在扩展 UI 分支，导致 episode 为 0。统一 task/source/toolCallId ledger，并在终态采样前等待写入。评测也不能把“无工具录制”误判为“无原生工具”：按本轮重新授权的原生工具判准入，再验证真实执行结束事件。最终浏览器灰度回合实测 shell 失败一次、模型继续成功，持久结果为 toolCalls=1、toolFailures=1、outcome=succeeded；真实 Docker 回归分别证明 required bash 执行通过、只打印答案拒绝。证据：`src/lib/agents/evolution/tool-activity.ts`、`tests/integration/a2a-local.test.ts`、`tests/integration/agent-evolution-native.test.ts`。验收用宿主地址须从容器实际解析 `host.docker.internal`，不能猜 Docker 网段；本机实际 host gateway 为 `172.16.128.1`，猜 `172.17.0.1` 会让 readiness 正常但原生回合连接失败。
- **Pi 子会话工具继承补充（2026-11-15）**：真实 SDK 子会话回归错误地将 `defaultTools: ["task", "increment"]` 当成父会话最终工具白名单；Pi 的扩展工具是 additive，实际父工具还包括已注册的 fail_tool/todo。伪网关断言只允许 increment，因而拒绝两个正确继承工具的子请求，最终只统计父的 40/10 tokens。回归应从父的实际模型请求或 getActiveToolNames 取得 loadout，再严格断言子工具等于父工具去掉 task，而非放宽成 contains。修正后同一真实宿主单测通过，仍验证双子请求屏障、独立工具状态、120/30 用量及 source 隔离。依据：[宿主回归](../tests/integration/pi-sdk-host.test.ts)。
- **Task-only Work 路由验收补充（2026-11-15）**：真实 dev Work 在首次 tools/list 收到 404，同时既有 Work events/ui 等动态 API 也 404，且无对应 http.request 记录；dev manifest 未发现 tools 路由，源码 handler 不产生 404。应先区分 Next 路由未命中与授权拒绝，不因 MCP unavailable 文案就扩大工具权限。新增真实 PostgreSQL 普通 Work grant → runtime-tools POST route → 真实 SDK 双子任务回归通过（无 MCP grants、A2A 双向关闭），dev 路由恢复仍交实例干净重启复验。依据：[运行时路由回归](../tests/integration/a2a-local.test.ts)。
- **Task 合并主线补充（2026-11-16）**：并发子会话事件须保留 source 隔离，不能消费父会话 steer 队列；子会话用量复用主线按模型统计入口，父会话仍独立记录实际响应模型。合并宿主新增 import 时需去重，否则 TypeScript 检查不会捕获 `.mjs` 的重复声明，真实 SDK 启动才失败。
- **发布等待补充（2026-11-04，用户催查）**：`v0.33.3` 发布作业时间戳显示 15:52:16 UTC 已完成、耗时 9 分 39 秒，但 `gh run watch` 的返回累计约 33 分钟，期间仍沿用等待状态，延误线上切换。不能把监视命令尚未返回等同于远端仍在构建；用户报告等待异常时，用 `gh run view --json status,conclusion,jobs` 与 Release／镜像可用性独立核对，再报告实际阻塞点。最终按固定镜像摘要受控重建，核对容器版本 `0.33.3`、新启动时间及公网 readiness，不以 Release 存在代替部署成功。
- **本地 :3000 复发（2026-11-05，用户报告 `did not complete (4)`）**：受管启动的 `:3000` 实例未设 `TOOLPLANE_RUNTIME_ORIGIN`，回落到 `.env` 的 `NEXT_PUBLIC_APP_URL`（`:3007`），沙箱模型请求被拒；`nativeFailure` 只给出 `PI_EXECUTION_FAILED`，需从宿主配置的 `baseUrl` 与沙箱内实测连通性定位。重启时继承的 shell 环境还指向另一套 smoke 库和已被占用的 Connector 端口，首次重启 readiness 503；移除这些覆盖、仅追加运行时 Origin 后为 200。修复 Origin 后又暴露上游网关对该 provider 密钥全部模型返回 503，属外部故障。下次本地启动后，从沙箱内实测运行时 Origin，并用一次真实 Work 的原生 `bash` 结果验收，不以 readiness 代替。
- **捕获镜像补充（2026-11-05，线上私有插件同步失败）**：应用更新后发送含 `allowHttp` 的捕获配置，daemon 上仍是只接受 `authentication,registry,type` 的旧 `toolplane-pi-package-capture:0.87.1`；来源已解析固定 GitHub 提交，捕获阶段却报 `package_capture_failed`，页面仅显示 `registry_sync_failed`。SDK 版本标签相同不代表可信脚本和宿主协议相同。按 Dockerfile 的 `pi-package-capture` target 重建独立镜像后，禁网、只读根、非 root 的真实提示词包捕获返回完整快照且校验和一致。下次更新捕获协议或可信脚本时同步构建辅助镜像，并在应用实际连接的 Docker daemon 上完成真实包捕获和来源同步，不能仅验应用 readiness；重试前检查来源租约，避免覆盖用户已启动的同步。
- **捕获修复验收**：重建镜像摘要为 `sha256:9e0f2dab851e85dffa2ae5bb9224d7f706786eec27c86f659224247e28b94242`；既有来源同步任务 `cmw3dqkde00f401o3b6kxvhtk` 随后对固定提交 `34dcae67c6ef3ffda05e925d3406503695a6a52b` 返回 `succeeded`，来源状态 `synced`，索引资源 1 个，无错误。受保护的人工入队未匹配正在同步的来源，未新增重复任务。
- **提交详情大小补充（2026-11-05，同一私有来源再次失败）**：`resolveCommit()` 请求完整提交详情，却以 256 KiB 限制响应；真实 GitHub 返回 209 个变更文件、307116 字节，导致尚未解析 SHA 就报 `github_response_too_large`。按用户要求仅取消此请求的响应大小限制，保留其他资源限额和鉴权；17 MiB 提交详情回归及来源边界共 34 项通过。受控替换生产镜像后，任务 `commit-repair-935faee9-e7ed-4d46-bf61-aa6e4d9ac1e3` 对提交 `54403f29c85478a9ab44a311a4be066f8eeca3d2` 同步成功，来源 `synced`，活动资源 3 个。下次同步验收须覆盖包含大量文件变更的提交，而不只验证小响应或首次同步。
- **模型重试接线补充（2026-11-05，线上 `empty_stream` 后新增重试）**：首版把工作区重试次数接在 `sandbox-turn.ts`，宿主回归测试全部通过，但真实 Work 走 A2A `pi-executor` → `task-options` → `runSandboxAgentTurn`，绕过了该入口，伪网关只收到一次请求。改为在 `runNativeSessionExec` 组装每轮 context 时读取工作区设置，真实 Work 观察到一次空流后重试成功，以及重试 2 次后报 `EMPTY_STREAM RETRIED_2`。另外 Pi 的会话初始化会从存储重算 settings，在 `refreshContext` 里应用的覆盖会丢失，须在会话就绪后应用。下次给每轮执行加设置时，接到所有入口共用的宿主调用处，并用一个可控上游跑真实 Work，数实际请求次数。
- **本地重建迁移遗漏（2026-11-05，用户反馈 Work 页面报错）**：替换 `toolplane-3000` 时复制旧容器的 `Entrypoint=[node]` 与启动命令，绕过镜像的 `docker-entrypoint.sh`；首页及 readiness 均为 200，登录后的 `/app/smoke/work` 却因 `Agent.monthlyBudgetMicros` 缺失报 P2022。核实本地目标库并备份、受控停止应用后，恢复镜像默认入口，成功应用唯一待执行的 `20261105030000_agent_triggers_usage`；smoke 账户实际登录后的 Work 页面 HTTP 200，列表和输入区可见。下次保留部署环境和挂载不等于盲目复制入口覆盖；替换前检查 `prisma migrate status`，并验收带认证的实际业务路由。依据：[镜像入口](../docker-entrypoint.sh)、[字段迁移](../prisma/migrations/20261105030000_agent_triggers_usage/migration.sql)。
- **本地 :3000 预检复发（2026-11-06，用户报告创建智能体 `PI_CAPABILITY_PREFLIGHT_FAILED`）**：前一日重建 `toolplane-3000` 时沿用旧容器的环境和挂载，仍缺上文“生产 Pi 迁移补充”要求的同绝对路径 `TMPDIR` 挂载；容器内 `docker create --mount type=bind,source=/tmp/...` 实测返回 `bind source path does not exist`，readiness 仍为 200。确认无活动 Work／助手 Run 后受控停止，保留旧容器为 `toolplane-3000-pre-tmpdir-20261106`，以相同镜像、入口、环境追加 `TMPDIR=/home/ashark/Services/toolplane-3000/runtime-tmp` 及同路径 bind 重建；readiness 200，真实浏览器创建无资源及含 MCP＋技能的 Pi 智能体均发布修订 1，新 Work 原生 bash 返回 `TMPDIR_FIX_OK`。下次替换任何容器化实例，除迁移状态和入口外，还须核对 `TMPDIR` 挂载并完成一次真实创建／发布修订。
- **开发实例运行时模块不随 HMR 更新（2026-11-27）**：把修订里的 `resourceLimits` 改为可选后，`:3000` 上用新代码创建的 Agent 首轮报 `PI_SANDBOX_PREPARATION_FAILED`，之后几轮 Work 报 ZodError：由 instrumentation 启动的 Work 协调器和执行 worker 仍在使用旧版 schema，把缺少该字段的新修订判为非法。重启开发服务器后，同一个 Agent 正常执行。此外，重启前已在运行的沙箱服务进程不随开发服务器退出，会被新进程按 registry 复用，因此 `scripts/sandbox-mcp-server.mjs` 的改动要等该沙箱重新启动后才生效。下次改动执行链路上的 schema，或修改沙箱服务脚本后，先重启开发服务器，并重启受影响的沙箱服务，再做真实验收。
- **辅助镜像被清理（2026-12-07，用户报告 10030 `PI_SDK_IMAGE_COMMAND_FAILED`）**：12-07 00:20（+08）宿主 daemon 上执行了一次 `docker image prune -a`（dockerd 日志有 80 条 `failed to prune`；来源未查明，不是 Coolify 定时清理，它最后一次执行在 10-27）。本地构建的 `toolplane-pi-package-capture:1.5.2` 没有容器引用，被一并删除；0.87.1 和 debugpy 镜像因为还有已退出的预检容器引用而保留。00:43 重建的 10030 容器启动预热就记了 `runtime.artifacts.warmup_failed`（`No such image`），之后所有 Pi 回合和修订保存都失败，readiness 仍是 200。SDK 归档缓存在容器 HOME 里，容器重建后要重新导出，而导出前总会先 inspect 这个镜像，所以已有的 SDK 卷也救不了。当时手工重建镜像恢复。之后改为结构约束：本地 tag 与 debugpy 镜像合并为已发布的 `PI_RUNTIME_IMAGE`，镜像只含依赖，捕获脚本和其他宿主脚本一样经 stdin 由应用传入；所有使用方经 [`runtime-images.ts`](../src/lib/agents/runtime-images.ts) 的 `ensureRuntimeImage` 取镜像 ID，缺失时自动拉取，失败给出 `PI_RUNTIME_IMAGE_UNAVAILABLE`。下次新增辅助镜像时也走这个入口，不要依赖运维手工构建出来、又没有容器引用的本地 tag。
- **约束层（结构＋检查）**：生产沙箱和捕获回归共用 [`pi-host-files.ts`](../src/lib/agents/sandbox-runtime/pi-host-files.ts)；[`pi-host-files.test.ts`](../tests/unit/pi-host-files.test.ts) 检查宿主的传递本地依赖。可达性仍用真实沙箱回合验证：绑定回环地址的开发服务器即使 readiness 为 200，沙箱也不能经 Docker 网关访问它。
- **确认日期**：历史日期未知；初始整理于 2026-10-18；2026-10-30、2026-11-01、2026-11-02、2026-11-03、2026-11-04、2026-11-05、2026-11-06、2026-11-27、2026-12-07 实测确认。

### TP-L002：构建成功，不代表最终镜像里的原生依赖能启动

**规则**：原生依赖的构建环境必须与最终运行环境的系统 ABI 对齐，验证最终产物而非仅验证构建阶段。

- **错误与原因**：Docker 构建阶段与运行阶段的 OpenSSL 不一致，会打包 OpenSSL 1.1 的 Prisma 引擎，而运行环境需要 OpenSSL 3，导致启动时尝试额外下载引擎。
- **下次怎么验证**：保持构建和运行阶段共享 `python-runtime-base`；在禁止外网的隔离备份数据库环境中，用最终镜像执行 `prisma migrate deploy`。不能用构建成功替代这个检查，也不能直接拿生产数据库试验。
- **证据**：[运行维护文档中的 Docker/OpenSSL 修复与验收要求](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/RUNTIME_OPERATIONS#user-content-升级顺序)。
- **变量路径动态导入补充（2026-12-05，线上审计）**：10030 上所有提供商的浏览器登录都报 `Cannot find module …/pi-ai/dist/auth/oauth/openai-chatgpt.js`。`pi-ai` 的 `load.js` 用变量拼出的路径导入各登录流程，Next 输出追踪跟不到，standalone 里只剩 `load.js`；开发模式直接读 `node_modules`，构建也成功，所以都看不出来。`next.config.ts` 现按应用实际解析到的 `pi-ai` 真实路径把整个 `dist` 加入 `outputFileTracingIncludes`。下次给 `serverExternalPackages` 里的依赖加功能或升级版本时，在 `.next/standalone` 里实际导入一次会动态加载的入口（如 `loadOpenAIChatGPTOAuth`），不能用 `pnpm dev` 或构建成功代替。
- **确认日期**：历史日期未知；初始整理于 2026-10-18，未统计复发次数；2026-12-05（线上审计）。

### TP-L060：运行时 uncertain 只能记录真正未落定的外部操作，且置位时必须留下原因

**规则**：`markRuntimeUncertain` 是进程级锁存，直到重启都不会清除，并会让之后的受管停机留下 dirty 标记。只有结果确实无法确认的外部操作才能置位；能被后续步骤确认已完成的瞬时超时，不能置位。置位时必须给出固定原因码并记录日志。在线更新发现已置位时直接拒绝，不能先排空、停掉仍在服务的 owner。

- **错误与原因**：10030 在线更新于 2026-11-17、2026-11-20 01:09、06:11 三次报 `SYSTEM_UPDATE_DRAIN_FAILED`，排空后运行时停止，readiness 一直是 503，直到用 ACK 恢复。三次的 `RUNTIME_DRAIN_INCOMPLETE` 都在排空后几毫秒内出现：没有待处理操作，只是锁存早已置位。11-17 的原因是 Telegram 断开时最后一次 `getUpdates` 失败，被当成运行时不确定。另外两次的原因在 socket-proxy 日志里：任务截止时工具仍在运行，`terminateDockerExec` 发出的 kill exec 一直挂到原 exec 结束（11-19 02:37 用了 28s，11-20 03:36 用了 34s），`runDockerOnce` 10s 超时后置位；后续某次 kill 尝试其实已成功退出，锁存却已无法撤销。因为置位不留日志，只能靠代理日志反推。
- **下次怎么验证**：[`docker-exec-termination.test.ts`](../tests/unit/docker-exec-termination.test.ts) 覆盖两种情况：前两次 kill 超时、第三次完成时不置位；全部超时时以 `SANDBOX_PROCESS_STOP_UNCONFIRMED` 置位并记日志（旧实现下第一例失败）。[`release-update.test.ts`](../tests/unit/release-update.test.ts) 覆盖已置位时更新不调用 shutdown、保留旧文件。若再出现排空失败，先查 `runtime.owner.uncertain` 事件的错误码和栈，以及 `RUNTIME_DRAIN_INCOMPLETE` 里的 `pending`／`reasons`。
- **约束层（结构）**：`markRuntimeUncertain(reason)` 的原因码由 `RuntimeUncertainReason` 类型限定，见 [`ownership-state.ts`](../src/lib/runtime/ownership-state.ts)；kill 重试的落定判断在 [`docker-exec.ts`](../src/lib/agents/sandbox-runtime/docker-exec.ts)；更新预检在 [`release-update.ts`](../src/lib/system/release-update.ts)；频道断开在 [`channel-runtime.ts`](../src/lib/agents/channel-runtime.ts) 只记录 warn。
- **确认日期**：2026-11-17、2026-11-19、2026-11-20。

### TP-L070：换 OCI 运行时要逐项验证网络和命名空间语义，容器能启动不代表可用

**规则**：给沙箱换用 Kata、gVisor（runsc）等非 runc 运行时，除了验证容器启动、`docker exec` 和资源限额，还要实测外网 DNS，以及所有 `--network container:`／`--pid container:` 加入方的行为。不能把 runc 下的命名空间和 Docker 内置 DNS 语义当作默认成立。

- **错误与原因**：首版 VM 隔离只加了 `--runtime kata`，Kata 沙箱能启动，Pi 也能经 `/etc/hosts` 中的 `host.docker.internal` 调用模型；但 Docker 内置 DNS `127.0.0.11` 在 guest 内不可达，`npm i -g` 静默失败，软件清单重装也因此失效。另外，以 `--pid container:<kata 沙箱>` 启动的 runc 容器实测看到宿主机 PID 1（systemd），即“在智能体沙箱中运行”的 MCP 会落入宿主机 PID 命名空间。随后改为后台统一设置资源时又发现，Kata guest 每次启动都忽略 `--pids-limit`，`pids.max` 由启动内存决定（512 MiB 时为 443），在 guest 内启动第 444 个进程即 `can't fork`；只有启动后执行一次 `docker update --pids-limit` 才生效，重启后又回到 443。
- **gVisor 复现（2026-11-27）**：改用 runsc 后，在用户自定义网络 `mcp-sandbox` 上，Docker 内置 DNS 同样无法解析，写入上游解析器后才恢复。加入 runsc 沙箱命名空间的伴随容器，不论用 runc 还是 runsc，都看不到沙箱进程和 localhost。宿主机 pids cgroup 会把 gVisor 自身的线程也算进去：空闲约 81 个，每个 guest 进程再加约 2 个；`--pids-limit 64` 时沙箱无法启动，`512` 时 400 个 guest 进程就让沙箱崩溃，而不是返回 `EAGAIN`。
- **下次怎么验证**：在目标运行时下实际运行 `getent hosts registry.npmjs.org`，并安装一个 npm 包，再重建两次，确认卷文件保留、软件清单重装成功；对每个加入沙箱命名空间的调用方，在加入后运行 `ps` 查看 PID 1，并访问沙箱的 localhost；在宿主机上读取该容器的 `pids.current`，用批量 fork 压测，确认进程数撞到上限时沙箱不会崩溃。
- **约束层（结构）**：`scripts/sandbox-mcp-server.mjs` 在 runsc 下每次启动都同步 DNS，宿主机 pids 上限保持 4096；`src/lib/process/sandbox.ts`（`agentSandboxWorkspaceArgs`）与 `src/lib/process/session-mcp.ts` 禁止伴随容器加入会话沙箱的网络或 PID 命名空间（`--network container:`／`--pid container:`），`installCfg.runInAgentSandbox` 仅在独立隔离容器内挂载当前会话的 `/workspace` 卷并只读遮蔽 `/workspace/.toolplane`。Kata 路径已删除。
- **确认日期**：2026-11-27。

### TP-L071：KVM 电脑要在真实宿主机上验收开机、第二台创建和断连释放，单台成功不代表可用

**规则**：改动 libvirt 资源、SSH 就绪或沙箱访问计数时，在启用 AppArmor 的宿主机上实际创建两台 VM（第二台复用已有池、网络和过滤器），通过网页 Server Action 启动、停止和删除，并在关闭浏览器后确认访问计数归零；只看单测或第一台 VM 成功会漏掉这些问题。

- **错误与原因（2026-11-27）**：本机 Ubuntu 的 `virt-aa-helper` 未为 `type='volume'` 磁盘加入 backing chain，域定义成功，但 `virsh start` 时 QEMU 读取基础镜像被拒。主控在同一个域上改用 `virsh vol-path` 返回的文件路径后开机成功。
- **约束与验证**：域定义只接受专用池中本沙箱的 overlay 和 seed 路径，并使用 `type='file'`。单测覆盖路径边界；运行时验收应在 AppArmor 生效的宿主机上启动真实 overlay，等到 SSH 可用。见 [`libvirt.ts`](../src/lib/sandboxes/vm/libvirt.ts) 和 [`sandbox-vm.test.ts`](../tests/unit/sandbox-vm.test.ts)。
- **同日 SSH 就绪复验**：使用同一条数据库凭据，独立 Node 适配器的 `sandbox_info` 成功，网页 Start 却报 `VM_BOOT_TIMEOUT`。Turbopack 在 Server Action 中把 Python worker 的 `import.meta.url` 资源转换为浏览器 `/_next/static/media/…` URL，`readFileSync` 失败后被当作 guest 未就绪重试。改从应用部署目录加载随包发布的 worker 后，未重启开发服务器，同一沙箱网页 Start 成功，部署转为 `running`，桥上的 `sandbox_info` 返回正确 ID。以后用实际 Server Action 与桥调用验收这个边界。
- **同日第二台 VM 复验**：首台成功没有覆盖共享资源复用。第二台重定义已有 nwfilter 时遗漏 libvirt 分配的 UUID，建域前即失败。共享过滤器应比较现有定义，更新时沿用原 UUID。回归连续 ensure 两次，实际验收需在共享池和网络已有 VM 时再创建一台，并从未分配凭据的错误状态重试。
- **终端断开补充（2026-11-27）**：关闭整个浏览器标签页十秒后，从无终端的列表页删除 VM 仍返回 `active_access`。流代理仅在下游读取完成或取消时释放访问，无法覆盖无人再读取的终端响应。部署和会话代理统一绑定入站 `Request.signal`，中断时释放访问并取消上游 reader。回归在上游读取尚未返回时中止请求，检查访问计数、取消和鉴权定时器清理；在线验收比较连接前、连接中、断开后的计数。
- **cloud-init 就绪补充（2026-11-29）**：首台带数据盘的新电脑在 SSH 已可连、`/home` 已挂载的情况下仍报 `VM_BOOT_TIMEOUT`。原因是开机就绪改为等待 `cloud-init status --wait`，而 user-data 里早已存在的 `ssh_genkeytypes: []` 不符合 cloud-init schema，状态为 `degraded done`、退出码 2；此前只探测 SSH，问题一直被掩盖。现在 `ssh_genkeytypes` 改为 `["ed25519"]`，就绪检查把退出码 2 视为已完成，再单独核对 `/home` 挂载。旧电脑重建时会沿用原 seed，仍为 degraded，但可以正常启动。下次改 cloud-init 后，在真实 guest 里运行 `sudo cloud-init schema --system`，并确认 `cloud-init status` 的退出码，不能只看 SSH 是否可连。见 [`config.ts`](../src/lib/sandboxes/vm/config.ts) 的 `cloudInit` 和 [`lifecycle.ts`](../src/lib/sandboxes/vm/lifecycle.ts) 的 `waitForCloudInit`。

### TP-L073：改会话沙箱或 Docker 进程契约后，合并前跑完整测试，不能只靠普通 PR 的 `validate`

**规则**：收紧会话沙箱归属（`Sandbox.config` 的 `managedBy`／`scope`／`ownerKind`／`ownerId`）或改变 Docker 子进程的结束事件时，合并前在本地跑完整 `pnpm test`，或用 `workflow_dispatch` 的 `full` 跑 CI。普通 PR 的 `validate` 只运行 `pnpm check`，不会执行这些测试。

- **错误与原因（2026-12-01）**：会话独占沙箱的分支经普通 PR 合并后，0.47.0 的发版 PR 在完整测试中失败 41 例。授权与 composer 改为要求沙箱配置写明会话归属，几个测试手写的沙箱没有这份配置，返回 403/404；`runDocker` 改为等待 `close`，测试里的假子进程只发 `exit`，每例都等到 5 秒超时。代码契约是对的，问题在测试夹具。
- **下次怎么验证**：涉及这两类契约的分支，合并前确认完整测试已经通过。手写沙箱的测试夹具要使用 `conversation-sandbox.ts` 实际写入的配置结构；模拟子进程时依次发出 `exit` 和 `close`。
- **约束层（检查）**：发版 PR 的 `full-validation` 会拦下这类失败，见 [`ci.yml`](../.github/workflows/ci.yml)；但它要到发版时才运行，合并前仍需自己跑完整测试。
- **确认日期**：2026-12-01。

### TP-L074：就地升级会话修订必须连带停用关联 `A2AContext` 的会话 MCP，删除沙箱前按实际挂载卷清扫所有会话 MCP 容器

**规则**：1）就地升级（及上下文修订修复）会话修订时，除了停用按 `conversationId` 键控的会话 MCP，还必须在覆盖 `A2AContext.agentRevisionId` 之前停用所有关联本地 `A2AContext`（`a2aContextId`）的旧修订会话 MCP；`stopAgentSandboxSessionMcp` 与 `removeDockerSandboxRuntimeStrict` 必须先清理仍挂载该沙箱卷的所有会话 MCP 容器，再执行 `docker volume rm -f`。2）所有以工作区卷模式运行的会话 MCP 容器必须打上 `toolplane.session-sandbox=<sandboxId>` 标签；`supervisor` 对 `session-mcp-*` 进程在重启失去内存索引后仍能清理其容器与私有配置卷且不写库。

- **错误与原因（2026-12-02，线上删除 `deleting` 会话沙箱报 `volume is in use`）**：Work 会话的局部工具调用走关联本地 `A2AContext` 启动按 `(agentRevisionId, a2aContextId)` 键控的独立隔离 MCP 容器并挂载 `/workspace` 卷。会话从旧修订就地升级到新修订时，`upgradeAgentConversationRevision` 只按 `conversationId` 停了会话 MCP，随即把 `A2AContext.agentRevisionId` 覆盖为新修订；随后删除工作区时 `stopAgentSandboxSessionMcp` 与 `removeDockerSandboxRuntimeStrict` 仅按当前修订与沙箱主/同步容器名清理，漏掉仍运行并持有卷的旧修订 `A2AContext` 容器，导致循环 `maintenance.sandboxes.delete_failed`。此外 `releaseProcessSource` 在进程重启失去内存映射后直接跳过 `session-mcp-*` 清理，`deleteManagedAgent` 与 `deleteSandbox` 删除路径也缺少会话 MCP 停用。
- **下次怎么验证**：跑 `tests/integration/agent-conversation-revisions.test.ts` 验证升级前先按旧修订停用关联 `A2AContext` 会话 MCP，跑 `tests/unit/sandbox-runtime-cleanup.test.ts` 与 `tests/unit/agent-conversation-sandbox.test.ts` 验证带标签与历史命名会话 MCP 容器都在 `docker volume rm -f` 前被清理，并以 `SANDBOX_DOCKER_SMOKE=1` 实测运行中 `runsc` 沙箱与伴随/遗留 MCP 容器同在时的严格删除。
- **约束层（结构）**：[`sandbox.ts`](../src/lib/process/sandbox.ts) 注入 `toolplane.session-sandbox` 标签，[`conversation-revisions.ts`](../src/lib/agents/conversation-revisions.ts) 在推进 `A2AContext` 前按旧修订停用，[`supervisor.ts`](../src/lib/process/supervisor.ts) 对孤儿 `session-mcp-*` 兜底清理容器与配置卷，[`runtime.ts`](../src/lib/sandboxes/runtime.ts) 的 `listDockerSandboxSessionMcpContainers`／`removeDockerSandboxSessionMcpContainers` 与 [`conversation-sandbox.ts`](../src/lib/agents/conversation-sandbox.ts)、[`deletion.ts`](../src/lib/agents/deletion.ts)、[`actions.ts`](../src/lib/sandboxes/actions.ts) 统一在删卷前清扫容器。
- **确认日期**：2026-12-02（线上 `v0.47.1` 现场确认）。

### TP-L077：服务端被杀后遗留的 MCP 子进程会让后续每次启动都绕开它，失败原因要查到底再判“无关”

**规则**：supervisor 注册表里活着的条目会被当成“另一个 worker 正在负责”，新实例不再自己启动。所以条目必须记录启动它的服务端 PID（`ownerPid`），启动恢复时先清理父进程已不是登记服务端的子进程，再按数据库状态重建连接。回合在准备阶段失败时，要把失败复现到具体错误，不能凭“发生在我改的代码之前”判定与改动无关。

- **错误与原因（2026-12-04）**：上一轮验收里 Assistant 回合两次在准备阶段约 65ms 失败，日志只有泛化的 `CHAT_RUN_FAILED`，当时判定与改动无关、没有继续查。用一次性脚本按回合的准备步骤逐个调用，`buildChatToolSet` 抛出 `MCP_CONNECTION_UNAVAILABLE`。原因是 DeepWiki 远程 MCP 有一个 11 月 10 日遗留的 `mcp-http-bridge.mjs`，父进程退出后被 PID 1 收养，注册表里仍是 `running`。`launchProcess` 因此每次都直接返回，本进程没有本地条目，`liveMcpRuntimeSnapshot` 为空。凡是授权了该 MCP 的 Assistant 都无法执行，直到有人手动结束这个进程。
- **下次怎么验证**：`tests/unit/supervisor-readiness.test.ts` 用真实 procfs 父子关系断言：父进程不是登记服务端的子进程会被停止并移除注册表，仍由登记服务端作为父进程的条目会保留。接管或重启服务端后，真实跑一次带远程 MCP 授权的 Assistant 回合。
- **约束层（结构＋检查）**：[`registry.ts`](../src/lib/process/supervisor/registry.ts) 的 `ownerPid` 与 `orphanedRegistries`，[`supervisor.ts`](../src/lib/process/supervisor.ts) 的 `reapOrphanedProcesses`，在 [`instrumentation.node.ts`](../src/instrumentation.node.ts) 的启动恢复中先于 `reconcileDeployments` 执行。
- **确认日期**：2026-12-04。

### TP-L079：专属电脑和会话浏览器是两个功能，开一个不能悄悄关掉另一个

**规则**：一项设置会让另一个用户可见的功能失效时，要先确认用户是否接受；不能在启动路径里静默关掉，界面也不能继续显示一个永远等不到画面的面板。

- **错误与原因（2026-12-06，用户反馈“打开浏览器总是画面将在沙箱重启后出现”“我不是都要吗”）**：#355 在 Agent 开着专属电脑时给会话沙箱加 `SANDBOX_DISABLE_DESKTOP`，容器跳过 Xvnc 和 Chromium，并带上 `toolplane.desktop-disabled` 标签；Work 页的浏览器开关和面板照常显示，画面接口却永远返回空。排查时又先把会话浏览器按钮隐藏，用户随即纠正：两个都要。现在不再按专属电脑关闭会话桌面；旧容器带着这个标签时会在下次启动时重建。
- **下次怎么验证**：开着专属电脑的 Agent，在新会话里分别打开浏览器面板和专属电脑面板，两边都要有画面。
- **约束层（结构）**：[`sandbox-mcp-server.mjs`](../scripts/sandbox-mcp-server.mjs) 只按镜像决定桌面，带旧标签的容器不算配置一致。
- **确认日期**：2026-12-06（用户纠正）。

### TP-L080：电脑里的软件检查要认来源，`command -v` 挡不住被系统更新换掉的包

**规则**：安装脚本的检查要能区分“装了正确的包”和“同名的另一个包”。从第三方源装的包，要连同把系统源同名包的优先级设为 -1，不能只给第三方源设 1000。

- **错误与原因（2026-12-06，用户反馈专属电脑的浏览器打不开）**：电脑镜像从 Mozilla APT 源装了 Firefox 161，并给该源设了 1000 优先级。12 月 6 日 07:05 无人值守更新仍把它换成 Ubuntu 的 `1:1snap1-0ubuntu5`（只会转去装 snap 的过渡包），`/usr/lib/firefox` 消失，`/usr/bin/firefox` 变成 snap 包装脚本。安装脚本的检查只看 `command -v firefox`，所以一直判定为已安装。
- **下次怎么验证**：在真实电脑里执行 `apt-cache policy firefox`，Ubuntu 的版本应为 -1；`/usr/lib/firefox/firefox` 存在；手动运行安装脚本后从面板打开 Firefox。
- **约束层（结构）**：[`setup-templates.ts`](../src/lib/sandboxes/vm/setup-templates.ts) 与 [`build-vm-desktop-image.sh`](../scripts/build-vm-desktop-image.sh) 的固定优先级和检查；迁移 `20261207000000_computer_firefox_pin` 把未改过的桌面安装条目换成新版。
- **确认日期**：2026-12-06（用户反馈）。

### TP-L017：沙箱工具目录不能走部署目录持久化

**规则**：列出沙箱运行时（`source=sandbox`）工具时，使用 `listMcpTools(..., { persistCatalog: false })`；沙箱目录是固定运行时代码，不写入部署配置。工具发现要经真实运行中的沙箱和实际 HTTP 入口验证，不能只看 mock。

- **错误与原因**：`persistDeploymentMcpToolCatalog` 对 `source=sandbox` 直接返回空数组，`listMcpTools` 默认走持久化，导致外挂沙箱运行时入口和 MCP 导出网关列出零个工具，但 `tools/call` 照常可用。mock 单元测试全部通过；真实会话中模型看不到工具，转而用 curl 直接调用运行时入口。
- **下次怎么验证**：启动一个真实 Docker 沙箱，用会话运行时令牌请求 `/api/v1/agent-runtime/sandboxes/{id}/rpc` 的 `tools/list`，核对按访问级别返回的工具名；再跑一轮真实会话，确认日志 `sandbox.tool` 记录了外挂沙箱的 `deploymentId`。
- **证据**：[共享分发](../src/lib/sandboxes/tool-dispatch.ts)、[目录持久化](../src/lib/process/mcp-tool-catalog-store.ts)、[运行时入口](../src/app/api/v1/agent-runtime/sandboxes/[sandboxId]/rpc/route.ts)。2026-11-01 实测修复前 `tools/list` 为空、`tools/call` 成功，修复后完整权限返回 8 个工具、只读返回 4 个且 `shell_exec` 被拒。
- **确认日期**：2026-11-01。

### TP-L026：共享沙箱迁移须覆盖身份约束和真实原生历史格式

**规则**：将物理沙箱从会话级改为 Agent 级时，逐项检查以 sandboxId 为唯一键或查询身份的会话附属表；工作目录、修订、包快照及授权仍按 Conversation／Context 绑定。原生历史迁移使用真实运行时产生的格式，不能仅用手写 session 首行样本证明可恢复。

- **错误与原因**：2026-11-03 真实旧 Pi 会话已切到共享容器，但 `PiSessionPackageSet` 仍绑定旧 sandboxId，执行在模型调用前被拒；旧唯一约束也不允许两个会话保存独立快照。OMP 真实 JSONL 首行是 `title`，第二行才是 `session`，只接受 session 首行的迁移器拒绝父会话和子任务历史。
- **修复与证据**：插件快照改为多对一沙箱关系、按会话查询并在迁移事务内移动映射；补充迁移修复已切换记录。原生路径迁移保留 title 前导字节和消息正文，仅修改路由头。真实 Pi／OMP 旧 Work 均恢复并完成 `bash pwd` 与导入扩展调用；同一 Agent 的新旧会话共用容器而保持不同目录，两个新会话分别返回 42、60。插件版本固定、负向授权及两种 JSONL 格式回归已通过。
- **下次怎么验证**：以含已固定插件及 OMP 原生子任务的真实旧会话迁移；随后为同一 Agent 新建第二会话，检查独立包版本、历史恢复、共享安装复用及文件入口作用域。不能只验新建空会话或成功构建。依据：[迁移事务](../src/lib/agents/conversation-sandbox.ts)、[会话包身份](../src/lib/agents/pi-session-packages.ts)、[原生路径迁移](../scripts/native-session-paths.mjs)。

### TP-L031：配置草稿不能复用阻断执行的维护租约

**规则**：区分只更新草稿的配置写入与会破坏活跃沙箱的维护；草稿写入和维护互斥，但不排斥运行中、排队中或新准入的正常执行。执行容量、同会话串行及实时撤销仍独立生效，草稿租约不能升级为独占维护。

- **证据（2026-11-04，用户反馈）**：设置保存的 action、`updateAgent` 和 `setAgentTools` 使用 `withAgentMaintenanceLease`，该租约看到活跃执行就抛出 `Agent execution capacity is busy. The task has not started.`，把配置写入误判成执行准入。独立数据库回归在活跃执行租约内保存，修复前准确失败于 `updateAgent`，修复后保存成功且原会话仍固定旧修订，删除仍被拒绝。
- **真实页面验收**：修复部署到 `:3000` 后，Pi Work 的原生 `bash sleep 120` 运行中从设置页保存描述成功，默认修订从 1 升到 2，Work 与 Conversation 仍固定原修订；原生工具继续返回 `SAVE_DURING_RUN_OK`。容量和保存回归共 40 项通过。
- **下次怎么验证**：在真实任务运行期间修改并保存设置，核对新默认修订与原会话固定引用；容量回归同时验证草稿可与执行共存、不绕过并发上限、嵌套维护不能放宽互斥。不能只在 Agent 空闲时验收保存。
- **依据**：`src/lib/agents/agent-execution-gate.ts`、`tests/unit/agent-execution-gate.test.ts`、`tests/integration/agents-mutations.test.ts`。
- **固定模型补充（2026-11-05，用户报告 Task not found）**：本地准入、固定配置解析和 runtime grant 把草稿 provider 与 revision 等值比较，未应用 MiniMax 草稿便阻断固定 Qwen 的旧 Work／新入口。执行改查所选修订的 provider，并保留真实资源归属与凭据撤销。独立库先复现四个失败，修复后相关 126 项通过；生产原 v6 会话真实 `bash` 返回 `PINNED_REVISION_OK`，新 v7 MiniMax 会话返回 `NEW_REVISION_OK`。下次同时验证草稿切换／置空不改旧权限，以及固定 provider 删除／空凭据仍拒绝。
- **插件绑定与同步复发（2026-11-11，用户反馈 10030「智同事-小薪」插件长时间待同步、添加插件报 `pi_package_agent_busy`）**：`validateAndWritePiPackages` 在草稿租约内仍查沙箱执行、未结束 A2A 任务和运行中 Work，拒绝只写 `AgentPiPackage` 草稿的绑定；`syncAgentPlugin` 用维护租约并要求 Agent 完全空闲才发布新修订，而设置页应用修订本无此限制。现场：需审核的代码更新批准后转为待同步，直到任务 `b15d0ecc` 结束后的首个 15 秒重试（03:44:32）才发布修订 35。改为草稿租约：绑定与同步随时写入／发布，运行中会话仍固定旧修订；只有并发草稿写入或沙箱维护使同步留在待同步。未被生产调用的 `bindAgentWorkspaceResource` 同步移除此限制。下次凡写草稿或发布默认修订的入口，在执行租约和运行中 Work 存在时各验证一次，并核对旧会话的固定包版本（`tests/integration/plugin-agent-sync.test.ts`、`pi-package-bindings.test.ts`）。

### TP-L039：放开同沙箱并发要用真实冷启动并发验收共享资源

**规则**：把串行执行改为并发前，列出同一沙箱内被串行掩盖的共享资源（运行时安装目录、会话绑定事务、容器 pids／内存），给每项明确串行点或扩容，事务沿用 Workspace→Agent 加锁顺序。

- **证据（2026-11-06，用户要求同一沙箱多会话并发）**：单元测试和集成测试都通过了，但同一智能体同时发 2–3 个新会话的真实 Work 依次暴露出四个问题：新会话初始化遇到正在进行的生命周期操作直接报错；两个安装器并发时，后一个发现运行时已装好便提前退出，宿主写 stdin 报 `EPIPE`；会话绑定事务先锁 Agent 再触碰 Workspace 外键，与 Workspace 优先的任务写入发生 `40P01` 死锁；128 个 pids 和 512MB 内存只够约两个 Pi 会话，`pids.events max` 达到 3，出现 `spawn /bin/bash EAGAIN`，还有一轮卡在准备阶段。修复：会话租约、按沙箱串行的准备与绑定、统一加锁顺序、沙箱配额按单智能体并发数倍增、`--v8-pool-size=1`（每个 node 进程从 11 个线程降到 8 个）。之后连续两批、每批 3 个会话在同一容器内并行完成，`pids.peak` 130/384，内存峰值 620MB，没有 OOM。
- **下次怎么验证**：用伪 OpenAI 上游让 bash 工具 `sleep 15` 并回显时间戳和 `pwd`；在新建的智能体和已有沙箱上各同时发起 N 个会话，比较 START/END 是否重叠，再看 cgroup 的 `pids.peak`、`pids.events`、`memory.events`；调低管理员限额，确认超出的会话排队后成功执行。
- **依据**：[会话租约](../src/lib/agents/sandbox-execution-gate.ts)、[沙箱绑定](../src/lib/agents/conversation-sandbox.ts)、[运行时准备](../src/lib/agents/sandbox-runtime.ts)、[配额倍增](../src/lib/process/supervisor.ts)、[Work 限额](../src/lib/work/coordinator.ts)。
- **确认日期**：2026-11-06。

### TP-L047：实时过程可见不代表结束后的历史可见

**规则**：执行过程验收必须覆盖运行中 → 完成 → 离开重开 → 刷新，并在进程内回放过期后检查账本恢复。不能只验证最终回答和产物，也不能仅凭 SSE 当时展示过调用过程就判定历史正常。

- **证据（2026-11-11，用户反馈）**：A2A 任务已保存 `toolplaneLiveOutput`，但会话只为最新且未结束任务打开实时流；已完成及较早任务没有加载这份过程记录，MCP 等工具调用在重开后不可见。任务详情现通过已有 `readTaskOutput` 恢复所选任务过程，页面复用原工具卡片，不为历史任务新增长期连接。
- **下次怎么验证**：真实发布工具活动并完成根／子任务，使用另一成员读取详情，推进时钟使内存回放过期后仍断言调用名、参数、结果存在；同时保留私有根与跨工作区拒绝断言。依据：[读取链路](../src/lib/a2a/console-tasks.ts)、[展示](../src/components/dashboard/work/A2AContextView.tsx)、[集成回归](../tests/integration/a2a-local.test.ts)。
- **提交者回放（[#294](https://github.com/asharca/ToolPlane/issues/294)）**：会话详情查询已包含 `a2aActor.name`，但 Work 首屏序列化遗漏该字段，刷新后没有提交者。`serializeWorkSession` 现在把详情中的 actor 传给同一份 `WorkTranscript`；验证时直接打开已完成会话，并检查刷新后的提交者，而不只看详情 API。
- **确认日期**：2026-11-11、2026-11-22。

### TP-L048：容器内环境变量要按实际进程核对，不能只看传参

**规则**：`docker exec --env KEY` 从 Docker CLI 自身环境取值。给沙箱进程设置 `HOME` 等变量时，调用方传入值必须覆盖宿主值；宿主 CLI 仍需的配置（如 `DOCKER_CONFIG`）单独保留。验收看沙箱内实际进程的 `/proc/<pid>/environ` 或原生 `bash` 输出，不以代码传参为准。

- **证据（2026-11-12，Agent 共享 HOME 验收）**：`runPiSdk` 已传 `HOME=/workspace/.toolplane/agent-home`，但 `dockerEnv()` 先展开 `extra` 再用宿主 `HOME` 覆盖，真实 Pi 的 `$HOME` 为 `/home/ashark`，`~/.local/bin` 和 `.gitconfig` 落到容器 `/home/ashark`。此前被 `pi-sdk-session.mjs` 重写 HOME 掩盖；移除重写后才暴露。修复后两个会话分别得到共享 HOME，B 能调用 A 安装的工具并读到全局 Git 配置，网页终端一致。
- **下次怎么验证**：同一 Agent 两个真实 Work 会话 + 网页终端，各自 `echo $HOME`、调用另一会话安装的 `~/.local/bin` 工具；文件面板对 `.toolplane` 与越界符号链接返回拒绝。依据：[沙箱执行器](../src/lib/agents/sandbox-runtime.ts)、[沙箱 MCP 服务](../scripts/sandbox-mcp-server.mjs)。
- **确认日期**：2026-11-12。

### TP-L049：长时间运行的 `next dev` 会被 React 开发态异步追踪拖垮

**规则**：本地 Work 出现 Prisma 交互事务超时（`timeout ... 5000 ms`）而数据库查询本身很快时，先检查开发服务器主线程，不要先改事务超时或业务代码。

- **证据（2026-11-12，本地 :3000）**：运行约 2 天的 `next-server` RSS 48 GiB、`--max-old-space-size` 近乎无上限；CPU profile 中约 96% 主线程时间在 React Flight 开发态 `visitAsyncNode`（异步调试链追踪），同时 `psql` 计数查询仅 0.18 秒。Work 准入事务因此连续超时，一条运行卡在“准备中”。受控重启（确认旧 owner 退出、清理其遗留 sandbox-mcp-server，按日志 ACK 单次恢复）后 readiness 200，真实 Work 约 23 秒完成。上游问题：[react#38106](https://github.com/react/react/issues/38106)、[react#36995](https://github.com/react/react/pull/36995)；生产构建不受影响。
- **下次怎么验证**：`/proc/<pid>/status` 看 next-server RSS，`kill -USR1` 后用 inspector 采 10 秒 CPU profile；若 `visitAsyncNode` 主导即重启开发服务器，并按运行时运维流程恢复 owner。
- **确认日期**：2026-11-12。

### TP-L052：镜像能力要按真实 Agent 创建链路和固定资源验收

**规则**：依赖沙箱镜像能力（桌面、浏览器等）的功能，先确认 Agent 实际如何得到这个镜像及其修订固定的资源限额，再用真实创建、真实 Work 回合和浏览器交互闭环验收；接管类交互必须覆盖“交还”后 Agent 立刻继续操作。

- **证据（2026-11-16，桌面接管实现中的真实验收）**：方案假设 Agent 可从镜像列表选桌面镜像，实际 Agent 模板固定为默认镜像，镜像列表只用于独立沙箱；改为创建时开关。默认修订限额 128 个进程，Chromium 空闲约 85 个任务，导航即打满 `pids.max`，CDP 调用超时；桌面镜像改按 2 GiB／2 CPU／512 进程固定。首轮真实接管中用户点“已完成，继续”后控制租约仍有效，Agent 下一次截图得到 `DISPLAY_USER_CONTROLLED`；改为回答前先交还控制、工具在完成时删除租约。
- **下次怎么验证**：查 `AgentRevision.config.environment` 的镜像摘要和 `resourceLimits`，在同样 cgroup 限额的容器里跑一次浏览器导航；在 Work 中完成请求接管 → 打开屏幕控制 → noVNC 实际操作 → 已完成 → Agent 读取新页面，以及取消路径。依据：`src/lib/agents/revisions.ts`、`src/lib/sandboxes/desktop.ts`、`scripts/pi-desktop-tools.mjs`。
- **确认日期**：2026-11-16。

### TP-L059：轮询和订阅依赖稳定值，不依赖文案函数身份

- **错误与原因**：Assistant 请求迁移时，恢复回调和断线订阅都依赖翻译函数。函数身份变化后，恢复结果触发渲染，每次渲染又启动一次恢复，回归卡在第一条对话用例。
- **约束层（结构）**：在渲染时求出 `processFailedText`；恢复和订阅用所需的字符串作为依赖，不捕获翻译函数。
- **下次怎么验证**：用 [`workspace-assistant-chat.test.tsx`](../tests/unit/workspace-assistant-chat.test.tsx) 验收挂载后的恢复、轮询、订阅重连和停止操作；验证失败时区分请求没结束与请求被反复重建。
