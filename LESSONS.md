# ToolPlane 错题本

记录开发中真实发生的错误、返工和验证缺口，让后续编码 Agent 不再踩同一个坑。
参考 [Magpie 的 LESSONS.md](https://github.com/yetone/magpie/blob/main/LESSONS.md)，
但只收录 ToolPlane 自己有证据的教训，不照搬其他项目的事故或统计。
这是仓库开发记录，不是产品内 Agent 的用户记忆，也不授予部署、发布或修改生产环境的权限。

## 怎么使用

- **改动前**：阅读本文件，找出与本次任务相关的教训，再读对应源码和文档。
- **纠错后**：用户纠正、修复返工、回归或验证遗漏暴露出可复用教训时，在同一改动中补记；正常完成任务不必凑条目。尚未解决的问题仍需明确报告、按项目现有方式跟踪，不能靠写入错题本冒充修复。
- **先改代码，再写条目**：记录前按 [AGENTS.md 的纠错顺序](AGENTS.md#correcting-mistakes)判断能否用类型、共享入口、单一路径或静态检查让错误写不出来；能做到就在同一改动中做掉，条目只记证据和守卫位置。错题本是兜底，不是第一道防线。
- **记录方式**：一条教训写清规则、错误与原因、下次怎么验证、**约束层**（结构／检查／文字，并给出守卫所在的代码或测试），以及可追溯的 issue、提交、测试或文档链接。没有证据的推测不记成事故；不粘贴凭据、私人会话或原始敏感日志。
- **合并与计数**：相同根因合并到已有条目，追加证据和复现日期。日期指实际确认该类错误的日期，同一天多次只计一次；文档整理、重复阅读和补链接不增加次数。不知道历史日期时明确写未知。
- **提升与瘦身**：约束层仍是“文字”的条目，在至少三个不同日期被确认后，先尝试改成结构或检查；确实只能靠判断时，再把规则提升到 [AGENTS.md](AGENTS.md) 或相关子系统文档。本文件仅保留教训标题、证据、日期和规范链接，不复制整套规范。安全要求立即执行，不等待累计三次。过时条目说明失效原因或替代规则。

以下是 2026-10-18 根据仓库现有修复记录整理的初始条目；历史发生日期未逐一核实，
不将整理日期算作复发日期。不配置无人值守扫描或自动修改规范，后续在实际纠错时维护。

## 运行时与发布

### TP-L001：进程活着、版本正确，不代表运行时可用

**已提升规范**：[AGENTS.md 验证要求](AGENTS.md#verification)；升级和接管仍遵循[运行时运维](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/RUNTIME_OPERATIONS)。

- **历史证据**：[变更日志](CHANGELOG.md)中的升级判定与排空修复；2026-10-30 修改 Next 配置后旧 owner dirty 标记使 readiness 返回 503，按原域核验并恢复后返回 200。
- **默认浏览器镜像补充（2026-11-15，真实 Work 首轮失败）**：新 sandbox target 把原 devcontainer 的 root 改为 node；实际已初始化会话卷根为 root:root 0755，宿主尚未物化即 EACCES，外层只见 PI_EXECUTION_FAILED 且工具数为0。只用绑定宿主目录并显式 `--user` 跑驱动测试会掩盖该问题；空卷自动 copy-up 也会继承镜像目录权限，与已预填会话卷不同。恢复原镜像用户语义，保持 cap-drop ALL/no-new-privileges。只读诊断确认失败容器 /workspace 不可写且 .toolplane 不存在；同镜像配 root-owned/no-copy 临时卷重现 UID1000 EACCES，恢复 root 后 bootstrap 成功。新增 `tests/integration/agent-browser-image.live.test.ts` 在不覆盖镜像用户、root-owned 卷、默认资源限额下调用真实 turn preparer 并启动 Chromium；该回归尚待主控执行，新镜像全链路也待复验。
- **同日浏览器资源复验补充**：默认PID128/1CPU/512MiB与PID1=sleep下，Chromium按宿主CPU创建线程、进程组一起SIGKILL导致后代被不回收的PID1收养，真实Work迫使模型修改/usr/bin/chromium才可运行。驱动改为cgroup/affinity限核、单进程参数与Python Linux subreaper，先杀Chromium组及被收养后代、waitpid后再结束supervisor，Node等待完整关闭。获准真实镜像回归在上述生产限额下10轮open/text/screenshot/close通过，采样pids.current最大76、僵尸0；取消与PID降到32后的固定BROWSER_RESOURCE_LIMIT也回收无僵尸。下次必须保留生产PID1模型、重复开关和资源耗尽验收，不用Node作为PID1或加--init掩盖回收缺陷。证据：`scripts/pi-optional-tools/browser.mjs`、`tests/integration/agent-browser-image.live.test.ts`。
- **同日 Chromium157 CI 补充**：强制 single-process/in-process-gpu 在 headless Ozone 触发 `gl_factory_ozone.cc:62 Expected Mock or Stub, actual:0` 原生断言；supervisor 活着不代表页面仍可用，最后只报 BROWSER_TIMEOUT。恢复标准 Chromium 多进程初始化，保留 affinity/cgroup 限核及 subreaper，不放宽超时或跳过 file URL。回归改成真实 file HTML+Canvas；获准本机2文件/5测试通过，默认资源下10轮成功、pids.current采样最大119，关闭/取消/PID32耗尽均无僵尸；修正后远端CI由主控验收。证据：[CI原生堆栈](https://github.com/asharca/ToolPlane/actions/runs/43719906020)、`scripts/pi-optional-tools/browser.mjs`、`tests/integration/agent-browser-image.live.test.ts`。
- **2026-11-01 证据**：源码导出和测试通过，Turbopack instrumentation 模块图仍缺失 A2A 新导出；受控重启后恢复。另一次独立 Node 进程继承失效 `NODE_CHANNEL_FD` / `NODE_CHANNEL_SERIALIZATION_MODE`，完成后 SIGABRT；排除这两个进程私有键后退出 0。
- **2026-11-02 证据**：OMP 真实 Work 首轮以 `Sandbox command failed (2)` 失败，原因是每轮技能目录不匹配 materializer 的安全白名单；随后真实 CLI 启动又发现 `find` 不属于当前可用内置工具。配置/类型测试无法覆盖这两步。Webpack 冷启动还将 early-return 后的 Node 动态导入纳入 Edge bundle；改为正分支保护后 readiness 200。依据：[沙箱执行器](src/lib/agents/sandbox-runtime.ts)、[运行时工具清单](src/lib/agents/runtime-kind.ts)、[instrumentation](src/instrumentation.ts)。
- **同日 UI 验收补充**：开发实例遗漏磁盘上已存在的 Work UI 路由，独立 typegen 和生产构建均能识别；完整构建返回 200 后，真实 ask → 浏览器回复 → todo 完成闭环通过。切换本地生产模式还暴露 `.env` 的公开地址端口与验收监听端口不同；仅为验收进程明确设置 `TOOLPLANE_RUNTIME_ORIGIN` 后回调恢复。下次除 readiness 外，还须核对沙箱实际回调地址及带认证的 UI 路由，并完成一次真实交互，不能用构建通过代替验收。
- **同日原生子任务补充**：固定 OMP 18.14.0 实测暴露 `pi.typebox` 是含 `Type` 的模块、task 的 `tools` 指父 eval 工具而非内置工具白名单、batch `context` 不能为空，以及子代理发现使用私有 HOME 下的 `.omp/agent`。仅测转换函数未覆盖这些 ABI。下次先用固定二进制完成扩展启动与真实子任务，再验收问答回传；同步迁移技能落盘路径和 materializer 白名单。普通子任务的 todo 被上游主动移除，不能以模拟实现冒充原生支持。依据：[原生宿主](scripts/omp-session.mjs)、[可信策略](scripts/omp-policy.mjs)、[任务输入边界回归](tests/unit/omp-capability-runtime.test.ts)。
- **2026-11-03 导入验收补充**：模拟外部边界的导入测试通过后，真实 OMP loader 依次暴露 tmpfs 默认 `noexec` 无法映射原生 addon、离线启动仍需要 `auth: none` 的模型描述、RPC 真实命令为 `get_available_commands` 而非 `get_commands`。固定二进制的无网络、无凭据隔离启动修正后，实际加载两个导入包与一个技能成功。真实 MCP 目录发现也成功，但 Docker `--rm` 与显式删除竞态抛出 `removal ... is already in progress`，使预览失败并遗留临时记录；清理须在同一总截止时间内确认删除完成，不能吞错或仅等待进程退出。下次同时验证真实加载器、工具发现和预览资源回收，而不只看模拟的提交成功。依据：[原生预检](scripts/omp-preflight.mjs)、[预检隔离环境](src/lib/agents/omp-preflight.ts)、[容器删除](src/lib/process/deployment-runtime-container.ts)、[生命周期回归](tests/unit/deployment-runtime-container.test.ts)。
- **2026-11-03 用户反馈后的过程验收**：最终回复成功没有覆盖三种进行中故障：Work 每五秒刷新使翻译函数身份变化，子智能体 effect 将其当请求依赖，列表在 994px 与 72px 间跳变；运行态活动被 208px 窗口裁剪，展开还会触发自动滚到底；Pi 宿主发扁平 text_delta 而消费方仅识别 message_update，真正增量被丢弃，结束补发掩盖问题。修复后两轮后台刷新无额外子智能体请求、列表高度稳定；真实 Pi Work 在结束前收到多个正文增量；移动端工具结果可滚到尾标记。下次必须验收后台刷新、运行中展开和终态前增量，而非仅截图最终回复；驻留宿主协议更新还须触发安全重载。依据：[配置加载](src/components/dashboard/agents/SubagentResources.tsx)、[活动容器](src/components/dashboard/ConversationMessage.tsx)、[会话滚动](src/components/agents/message-scroller.tsx)、[Pi 宿主](scripts/pi-sdk-session.mjs)、[真实宿主回归](tests/integration/pi-sdk-host.test.ts)。
- **产物预览刷新补充（2026-12-07，用户反馈侧栏预览闪烁）**：Work 有渠道或触发器时每 15 秒 `router.refresh()`，`sessionArtifacts` 重建为新对象；`ArtifactsPanelBody` 的 `load` 以整个产物对象为依赖，`PreviewContent` 的加载 effect 随之清空内容、显示“正在加载预览…”并重新请求附件。**约束层（结构）**：`FilePreviewDialogProps` 新增必填的 `sourceKey`，`FilePreviewDialog`／`FilePreviewBody` 以它作为 `PreviewContent` 的 key，加载通过 `useEffectEvent` 读取最新 `load`，调用方传什么回调身份都不会再触发重载。真实浏览器打开侧栏预览后连续三次 RSC 刷新不再重新请求附件，切换产物仍加载新文件。依据：[预览加载](src/components/dashboard/FilePreviewDialog.tsx)、[工作区面板](src/components/dashboard/work/WorkspacePanels.tsx)。
- **同日侧栏挤压滚动补充（用户反馈）**：打开右侧面板使对话列从 980px 缩到 460px，内容高度增加约 4000px，旧 `scrollTop` 落在靠前的消息；`MessageScroller` 的 ResizeObserver 把这次重排当作流式输出，用 smooth 动画约 1 秒滚到底。重排（内容宽度或视口高度变化）改为在 ResizeObserver 回调内以 `auto` 贴底，绘制前完成；宽度不变的输出增长仍平滑跟随。绘制后采样确认开关面板均无中间帧。下次改动会改变对话列宽度的布局时，在贴底状态下开关面板并按帧采样 `scrollTop`。依据：[会话滚动](src/components/agents/message-scroller.tsx)。
- **2026-11-04 本地替换补充**：前一轮直接调用 Next CLI 的实例退出后，受管启动器检测到 dirty 标记并拒绝接管。确认旧 PID 已退出、没有活动 Work／助手 Run 或相关 Docker exec/cp 后，按运维流程使用日志给出的准确 ACK 单次恢复，readiness 返回 200。后续本地生产验收也必须通过 `pnpm start`／`scripts/start-server.cjs`，不能用 Next 的 Ready 日志代替受管停机和运行时就绪。
- **同日导航轨道补充**：用户指出轨道出现后正文被挤压、与输入栏错位。原因是已绝对定位的 PreviewRail 又触发消息视口单侧 `pr-10`，输入栏没有同等占位。移除此应用层动态占位后，真实浏览器中轨道显隐均不改变消息列和输入栏的左右边界；1280px 与 390px 视口、长消息导航跳转均已检查。下次验证轨道出现前后的共同列宽与中心线，而不只看一张有轨道的截图。依据：[消息滚动容器](src/components/agents/message-scroller.tsx)、[输入栏](src/components/dashboard/ConversationComposer.tsx)。
- **同日终端刷新补充（用户反馈）**：Work 后台刷新改变翻译函数及输入回调身份，`SandboxConsole` 的 effect 清理直接 DELETE 当前 PTY，再创建新 shell。终端初始化改用 `useEffectEvent`，仅由资源身份、面板和运行状态或显式重连控制生命周期；创建晚返回时按自身 session ID 回收，不覆盖新终端。真实浏览器连续四轮后台刷新后，shell PID、环境变量、当前目录与未提交命令保留；真实延迟创建与手动重连验证旧 PTY 被回收且新 shell 可交互。下次除观察连接状态，还须检查后台刷新期间的 PTY 创建／删除及真实 shell 状态。规范：[沙箱终端生命周期](https://asharca.github.io/toolplane-docs/docs/zh/guides/docs/SANDBOXES#智能体共享沙箱与会话目录)；实现：[SandboxConsole](src/components/dashboard/sandboxes/SandboxConsole.tsx)。
- **同日发布前迁移验收**：全新数据库连续部署时，相邻 MCP 迁移在同一连接重复 `CREATE FUNCTION pg_temp.mcp_catalog_names`；后一个迁移改为 `CREATE OR REPLACE FUNCTION`。隔离空库的完整 `prisma migrate deploy` 退出 0 后删除验收库。已有开发库上分次迁移成功不能替代发布前同连接的完整迁移链验证。依据：[目录跟随迁移](prisma/migrations/20261101010000_mcp_bindings_follow_catalog/migration.sql)。
- **同日完整 CI 补充**：迁移解锁后，核心套件发现 14 个失败：资源授权测试向按钮而非选择框原生表单值发送 change，旧 SSH 文件注册表夹具调用已退役入口，OMP 包禁止断言和 MCP 清理调用次数断言仍绑定旧实现。修正真实表单值交互，移除失效契约／调用形状断言，不放宽运行时授权。修正后的四个文件共 106 项测试分别通过（95＋11）；发布仍须等待完整 CI，不能用局部测试或预推送类型检查替代。
- **发布 CI 契约补充（2026-11-12）**：`v0.37.0` 发布前完整 CI [43061829601](https://github.com/asharca/ToolPlane/actions/runs/43061829601) 暴露 83 项测试及一个套件失败：真实宿主 fixture 缺少新 HOME／XDG 和 workspace 配置，日志上下文／传输设置 mock 未跟随当前依赖，历史沙箱 fixture 违反 Agent 共享运行时唯一约束。更新真实宿主启动契约时必须同步所有独立进程和容器 fixture；共享目录由可信配置传入，生产保持 `/workspace/shared`，测试使用隔离临时目录，不能依赖执行者 HOME 或根目录写权限。下次发布前运行完整 CI，并核对启动失败的首个 stderr；不能靠放宽生产校验、延长超时或保留旧授权契约求绿。
- **历史附件回放补充（2026-11-19）**：[完整 CI](https://github.com/asharca/ToolPlane/actions/runs/44547274921) 发现删除附件后允许历史消息降级回放，但旧测试仍要求返回 409。修改附件删除契约时同时验证历史回放与新附件认领；前者不得读取缺失或越权文件，后者仍须拒绝不可用附件。约束层：[`attachment-messages.test.ts`](tests/unit/attachment-messages.test.ts)。
- **宿主静态依赖补充（2026-11-15）**：全量 CI [43714694704](https://github.com/asharca/ToolPlane/actions/runs/43714694704) 的 `pi-package-capture.test.ts` 隔离容器复制了 `pi-sdk-session.mjs`，却漏掉其新增静态依赖 `pi-sdk-context.mjs`，以 `ERR_MODULE_NOT_FOUND` 无法启动；主执行器已正确物化该文件，直连仓库宿主的检查因此不能覆盖遗漏。新增宿主静态 import 时须同步每个独立容器的复制清单，并运行真实 capture/reconnect 回归，不能只验证主执行器或仓库内的宿主。
- **LSP 扩展上下文补充（2026-11-15）**：主控真实 Work 中同回合 `write a.ts`、`read a.ts` 成功，LSP 相对路径却失败、绝对路径成功；先前 live fixture 直接传正确 `{ cwd }`，未覆盖 SDK wrapper 的执行上下文覆盖。Pi `wrapToolDefinition` 优先使用显式执行 context 而非 runner context，工具不能据此推断可信会话根。LSP 改由宿主传入创建会话的同一 cwd，保留真实路径范围检查；回归通过真实 loader/runner/wrapper 注入与会话不同的进程 cwd，并断言相对路径、原生 write 互通及安全失败 details。该 live 回归 1 用例通过，不替代更新宿主后的真实 Work 复验。依据：`scripts/pi-sdk-session.mjs`、`scripts/pi-optional-tools/lsp.mjs`、`tests/integration/lsp-tools.live.test.ts`。
- **同日合并后重跑补充**：PR 全套通过后，main 的后台聊天测试读出 `succeeded` 在 `tool_calling` 之前；测试查询没有 `orderBy`，而真实订阅按 `sequence` 升序。测试改用同一持久序号排序，不修改运行时事件和状态机。数据库无显式排序不保证插入顺序；不能依赖本机或某次 CI 的行返回顺序。依据：[后台执行测试](tests/integration/chat-background.test.ts)、[事件订阅](src/lib/chat/run-control.ts)。
- **同日生产升级演练补充**：旧库多个会话共用一个 AgentRuntime 沙箱，Hermes 退休迁移先回填 Conversation.sandboxId，但其唯一索引直到后续共享沙箱迁移才删除，恢复库实测触发 `Conversation_sandboxId_key` 冲突。把索引解除提前到回填之前，后续删除改为幂等；同一备份重建后，正式镜像加只读修正迁移的完整 27 项升级成功。空库迁移通过不能覆盖真实旧库的数据分布，切换前须从生产备份恢复并验证完整待执行链。
- **同日生产 Pi 迁移补充**：容器内原生预检把私有 `/tmp` 暂存目录交给宿主 Docker daemon bind mount，真实发布报 `PI_CAPABILITY_PREFLIGHT_FAILED` / `bind source path does not exist`；readiness 当时仍为 200。部署增加同绝对路径的专用 `TMPDIR` 挂载并受控重建后，17 个新 Pi 修订均完成真实预检与发布。下次容器化验收须覆盖准备／应用修订，不能只验应用启动。规范：[运行时运维](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/RUNTIME_OPERATIONS)；实现：[原生预检](src/lib/agents/sandbox-runtime.ts)。
- **SDK 导出补充（2026-11-05，线上保存失败）**：共享 `TMPDIR` 不能让应用私有 `/app/scripts/pi-sdk-install.mjs` 在 daemon 宿主出现。固定 SDK 镜像改由 stdin 接收应用读取的可信源码，保留禁网、只读根和降权。真实生产容器设置保存越过导出并成功发布修订；下次必须用脚本仅存在于应用容器内、无现成 SDK 缓存的部署路径验证，不能以宿主进程成功导出代替。
- **隔离进化评测补充（2026-11-12）**：新的 Pi 评测宿主把 `@earendil-works/pi-ai` 当作镜像根依赖导入；固定捕获镜像实际只直接安装 coding-agent，真实禁网容器返回 `ERR_MODULE_NOT_FOUND`。改为沿用原宿主的 SDK 真实路径加 `findPackageJSON` 解析传递依赖。修复后接入受控模型网关的真实隔离 Pi 调用原生 bash 返回 `EVOLUTION_NATIVE_OK`，经过两次模型请求并记录 60／24 输入输出 tokens，容器已回收；这验证执行链路，不代表模型质量提升。下次新增宿主入口须在固定镜像内验证依赖解析和一次原生工具结果；宿主仓库的提升依赖布局不代表镜像布局。依据：`scripts/pi-evolution-session.mjs`、`src/lib/agents/evolution/isolation.ts`、既有 `scripts/pi-sdk-session.mjs` 的依赖解析。
- **Advisor 宿主依赖补充（2026-11-15，完整 CI [43714711054](https://github.com/asharca/ToolPlane/actions/runs/43714711054)）**：`pi-sdk-session.mjs` 增加静态导入后，生产 `runPiSdk` 已复制并签名 advisor 源码，但包捕获真实容器 fixture 的独立复制清单漏掉 `pi-sdk-advisor.mjs`，即使 advisor 关闭也在宿主启动阶段抛出 `ERR_MODULE_NOT_FOUND`。新增可信宿主静态依赖必须同步所有独立物化清单，不能只验证仓库原路径启动；修复捕获 fixture 的依赖闭包，保留静态导入以免隐藏缺失部署文件。预检使用独立 `pi-sdk-preflight.mjs`，不导入会话宿主，无需额外复制。依据：`tests/integration/pi-package-capture.test.ts`、`src/lib/agents/sandbox-runtime.ts`。
- **Advisor 主线合并约束（2026-11-16）**：审查请求与 fallback／role model 复用修订固定的 provider/model 授权和密钥混淆网关；宿主统一记录扁平 `modelUsage`，按实际模型汇总审查、压缩和主回复用量，不能用“总量减审查量”重建单一主模型明细，否则会覆盖 fallback／role model 计费。预算提醒仍按任务总费用触发，失败回合也保留已消耗用量与审查记录。
- **自进化端到端补充（2026-11-12）**：UI 显示 1 次原生工具调用，不代表经验已持久记录；普通 SDK stdio 事件原先只有实时展示，计数接在扩展 UI 分支，导致 episode 为 0。统一 task/source/toolCallId ledger，并在终态采样前等待写入。评测也不能把“无工具录制”误判为“无原生工具”：按本轮重新授权的原生工具判准入，再验证真实执行结束事件。最终浏览器灰度回合实测 shell 失败一次、模型继续成功，持久结果为 toolCalls=1、toolFailures=1、outcome=succeeded；真实 Docker 回归分别证明 required bash 执行通过、只打印答案拒绝。证据：`src/lib/agents/evolution/tool-activity.ts`、`tests/integration/a2a-local.test.ts`、`tests/integration/agent-evolution-native.test.ts`。验收用宿主地址须从容器实际解析 `host.docker.internal`，不能猜 Docker 网段；本机实际 host gateway 为 `172.16.128.1`，猜 `172.17.0.1` 会让 readiness 正常但原生回合连接失败。
- **Pi 子会话工具继承补充（2026-11-15）**：真实 SDK 子会话回归错误地将 `defaultTools: ["task", "increment"]` 当成父会话最终工具白名单；Pi 的扩展工具是 additive，实际父工具还包括已注册的 fail_tool/todo。伪网关断言只允许 increment，因而拒绝两个正确继承工具的子请求，最终只统计父的 40/10 tokens。回归应从父的实际模型请求或 getActiveToolNames 取得 loadout，再严格断言子工具等于父工具去掉 task，而非放宽成 contains。修正后同一真实宿主单测通过，仍验证双子请求屏障、独立工具状态、120/30 用量及 source 隔离。依据：[宿主回归](tests/integration/pi-sdk-host.test.ts)。
- **Task-only Work 路由验收补充（2026-11-15）**：真实 dev Work 在首次 tools/list 收到 404，同时既有 Work events/ui 等动态 API 也 404，且无对应 http.request 记录；dev manifest 未发现 tools 路由，源码 handler 不产生 404。应先区分 Next 路由未命中与授权拒绝，不因 MCP unavailable 文案就扩大工具权限。新增真实 PostgreSQL 普通 Work grant → runtime-tools POST route → 真实 SDK 双子任务回归通过（无 MCP grants、A2A 双向关闭），dev 路由恢复仍交实例干净重启复验。依据：[运行时路由回归](tests/integration/a2a-local.test.ts)。
- **Task 合并主线补充（2026-11-16）**：并发子会话事件须保留 source 隔离，不能消费父会话 steer 队列；子会话用量复用主线按模型统计入口，父会话仍独立记录实际响应模型。合并宿主新增 import 时需去重，否则 TypeScript 检查不会捕获 `.mjs` 的重复声明，真实 SDK 启动才失败。
- **发布等待补充（2026-11-04，用户催查）**：`v0.33.3` 发布作业时间戳显示 15:52:16 UTC 已完成、耗时 9 分 39 秒，但 `gh run watch` 的返回累计约 33 分钟，期间仍沿用等待状态，延误线上切换。不能把监视命令尚未返回等同于远端仍在构建；用户报告等待异常时，用 `gh run view --json status,conclusion,jobs` 与 Release／镜像可用性独立核对，再报告实际阻塞点。最终按固定镜像摘要受控重建，核对容器版本 `0.33.3`、新启动时间及公网 readiness，不以 Release 存在代替部署成功。
- **本地 :3000 复发（2026-11-05，用户报告 `did not complete (4)`）**：受管启动的 `:3000` 实例未设 `TOOLPLANE_RUNTIME_ORIGIN`，回落到 `.env` 的 `NEXT_PUBLIC_APP_URL`（`:3007`），沙箱模型请求被拒；`nativeFailure` 只给出 `PI_EXECUTION_FAILED`，需从宿主配置的 `baseUrl` 与沙箱内实测连通性定位。重启时继承的 shell 环境还指向另一套 smoke 库和已被占用的 Connector 端口，首次重启 readiness 503；移除这些覆盖、仅追加运行时 Origin 后为 200。修复 Origin 后又暴露上游网关对该 provider 密钥全部模型返回 503，属外部故障。下次本地启动后，从沙箱内实测运行时 Origin，并用一次真实 Work 的原生 `bash` 结果验收，不以 readiness 代替。
- **捕获镜像补充（2026-11-05，线上私有插件同步失败）**：应用更新后发送含 `allowHttp` 的捕获配置，daemon 上仍是只接受 `authentication,registry,type` 的旧 `toolplane-pi-package-capture:0.87.1`；来源已解析固定 GitHub 提交，捕获阶段却报 `package_capture_failed`，页面仅显示 `registry_sync_failed`。SDK 版本标签相同不代表可信脚本和宿主协议相同。按 Dockerfile 的 `pi-package-capture` target 重建独立镜像后，禁网、只读根、非 root 的真实提示词包捕获返回完整快照且校验和一致。下次更新捕获协议或可信脚本时同步构建辅助镜像，并在应用实际连接的 Docker daemon 上完成真实包捕获和来源同步，不能仅验应用 readiness；重试前检查来源租约，避免覆盖用户已启动的同步。
- **捕获修复验收**：重建镜像摘要为 `sha256:9e0f2dab851e85dffa2ae5bb9224d7f706786eec27c86f659224247e28b94242`；既有来源同步任务 `cmw3dqkde00f401o3b6kxvhtk` 随后对固定提交 `34dcae67c6ef3ffda05e925d3406503695a6a52b` 返回 `succeeded`，来源状态 `synced`，索引资源 1 个，无错误。受保护的人工入队未匹配正在同步的来源，未新增重复任务。
- **提交详情大小补充（2026-11-05，同一私有来源再次失败）**：`resolveCommit()` 请求完整提交详情，却以 256 KiB 限制响应；真实 GitHub 返回 209 个变更文件、307116 字节，导致尚未解析 SHA 就报 `github_response_too_large`。按用户要求仅取消此请求的响应大小限制，保留其他资源限额和鉴权；17 MiB 提交详情回归及来源边界共 34 项通过。受控替换生产镜像后，任务 `commit-repair-935faee9-e7ed-4d46-bf61-aa6e4d9ac1e3` 对提交 `54403f29c85478a9ab44a311a4be066f8eeca3d2` 同步成功，来源 `synced`，活动资源 3 个。下次同步验收须覆盖包含大量文件变更的提交，而不只验证小响应或首次同步。
- **模型重试接线补充（2026-11-05，线上 `empty_stream` 后新增重试）**：首版把工作区重试次数接在 `sandbox-turn.ts`，宿主回归测试全部通过，但真实 Work 走 A2A `pi-executor` → `task-options` → `runSandboxAgentTurn`，绕过了该入口，伪网关只收到一次请求。改为在 `runNativeSessionExec` 组装每轮 context 时读取工作区设置，真实 Work 观察到一次空流后重试成功，以及重试 2 次后报 `EMPTY_STREAM RETRIED_2`。另外 Pi 的会话初始化会从存储重算 settings，在 `refreshContext` 里应用的覆盖会丢失，须在会话就绪后应用。下次给每轮执行加设置时，接到所有入口共用的宿主调用处，并用一个可控上游跑真实 Work，数实际请求次数。
- **本地重建迁移遗漏（2026-11-05，用户反馈 Work 页面报错）**：替换 `toolplane-3000` 时复制旧容器的 `Entrypoint=[node]` 与启动命令，绕过镜像的 `docker-entrypoint.sh`；首页及 readiness 均为 200，登录后的 `/app/smoke/work` 却因 `Agent.monthlyBudgetMicros` 缺失报 P2022。核实本地目标库并备份、受控停止应用后，恢复镜像默认入口，成功应用唯一待执行的 `20261105030000_agent_triggers_usage`；smoke 账户实际登录后的 Work 页面 HTTP 200，列表和输入区可见。下次保留部署环境和挂载不等于盲目复制入口覆盖；替换前检查 `prisma migrate status`，并验收带认证的实际业务路由。依据：[镜像入口](docker-entrypoint.sh)、[字段迁移](prisma/migrations/20261105030000_agent_triggers_usage/migration.sql)。
- **本地 :3000 预检复发（2026-11-06，用户报告创建智能体 `PI_CAPABILITY_PREFLIGHT_FAILED`）**：前一日重建 `toolplane-3000` 时沿用旧容器的环境和挂载，仍缺上文“生产 Pi 迁移补充”要求的同绝对路径 `TMPDIR` 挂载；容器内 `docker create --mount type=bind,source=/tmp/...` 实测返回 `bind source path does not exist`，readiness 仍为 200。确认无活动 Work／助手 Run 后受控停止，保留旧容器为 `toolplane-3000-pre-tmpdir-20261106`，以相同镜像、入口、环境追加 `TMPDIR=/home/ashark/Services/toolplane-3000/runtime-tmp` 及同路径 bind 重建；readiness 200，真实浏览器创建无资源及含 MCP＋技能的 Pi 智能体均发布修订 1，新 Work 原生 bash 返回 `TMPDIR_FIX_OK`。下次替换任何容器化实例，除迁移状态和入口外，还须核对 `TMPDIR` 挂载并完成一次真实创建／发布修订。
- **开发实例运行时模块不随 HMR 更新（2026-11-27）**：把修订里的 `resourceLimits` 改为可选后，`:3000` 上用新代码创建的 Agent 首轮报 `PI_SANDBOX_PREPARATION_FAILED`，之后几轮 Work 报 ZodError：由 instrumentation 启动的 Work 协调器和执行 worker 仍在使用旧版 schema，把缺少该字段的新修订判为非法。重启开发服务器后，同一个 Agent 正常执行。此外，重启前已在运行的沙箱服务进程不随开发服务器退出，会被新进程按 registry 复用，因此 `scripts/sandbox-mcp-server.mjs` 的改动要等该沙箱重新启动后才生效。下次改动执行链路上的 schema，或修改沙箱服务脚本后，先重启开发服务器，并重启受影响的沙箱服务，再做真实验收。
- **辅助镜像被清理（2026-12-07，用户报告 10030 `PI_SDK_IMAGE_COMMAND_FAILED`）**：12-07 00:20（+08）宿主 daemon 上执行了一次 `docker image prune -a`（dockerd 日志有 80 条 `failed to prune`；来源未查明，不是 Coolify 定时清理，它最后一次执行在 10-27）。本地构建的 `toolplane-pi-package-capture:1.5.2` 没有容器引用，被一并删除；0.87.1 和 debugpy 镜像因为还有已退出的预检容器引用而保留。00:43 重建的 10030 容器启动预热就记了 `runtime.artifacts.warmup_failed`（`No such image`），之后所有 Pi 回合和修订保存都失败，readiness 仍是 200。SDK 归档缓存在容器 HOME 里，容器重建后要重新导出，而导出前总会先 inspect 这个镜像，所以已有的 SDK 卷也救不了。当时手工重建镜像恢复。之后改为结构约束：本地 tag 与 debugpy 镜像合并为已发布的 `PI_RUNTIME_IMAGE`，镜像只含依赖，捕获脚本和其他宿主脚本一样经 stdin 由应用传入；所有使用方经 [`runtime-images.ts`](src/lib/agents/runtime-images.ts) 的 `ensureRuntimeImage` 取镜像 ID，缺失时自动拉取，失败给出 `PI_RUNTIME_IMAGE_UNAVAILABLE`。下次新增辅助镜像时也走这个入口，不要依赖运维手工构建出来、又没有容器引用的本地 tag。
- **约束层（结构＋检查）**：生产沙箱和捕获回归共用 [`pi-host-files.ts`](src/lib/agents/sandbox-runtime/pi-host-files.ts)；[`pi-host-files.test.ts`](tests/unit/pi-host-files.test.ts) 检查宿主的传递本地依赖。可达性仍用真实沙箱回合验证：绑定回环地址的开发服务器即使 readiness 为 200，沙箱也不能经 Docker 网关访问它。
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
- **下次怎么验证**：[`docker-exec-termination.test.ts`](tests/unit/docker-exec-termination.test.ts) 覆盖两种情况：前两次 kill 超时、第三次完成时不置位；全部超时时以 `SANDBOX_PROCESS_STOP_UNCONFIRMED` 置位并记日志（旧实现下第一例失败）。[`release-update.test.ts`](tests/unit/release-update.test.ts) 覆盖已置位时更新不调用 shutdown、保留旧文件。若再出现排空失败，先查 `runtime.owner.uncertain` 事件的错误码和栈，以及 `RUNTIME_DRAIN_INCOMPLETE` 里的 `pending`／`reasons`。
- **约束层（结构）**：`markRuntimeUncertain(reason)` 的原因码由 `RuntimeUncertainReason` 类型限定，见 [`ownership-state.ts`](src/lib/runtime/ownership-state.ts)；kill 重试的落定判断在 [`docker-exec.ts`](src/lib/agents/sandbox-runtime/docker-exec.ts)；更新预检在 [`release-update.ts`](src/lib/system/release-update.ts)；频道断开在 [`channel-runtime.ts`](src/lib/agents/channel-runtime.ts) 只记录 warn。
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
- **约束与验证**：域定义只接受专用池中本沙箱的 overlay 和 seed 路径，并使用 `type='file'`。单测覆盖路径边界；运行时验收应在 AppArmor 生效的宿主机上启动真实 overlay，等到 SSH 可用。见 [`libvirt.ts`](src/lib/sandboxes/vm/libvirt.ts) 和 [`sandbox-vm.test.ts`](tests/unit/sandbox-vm.test.ts)。
- **同日 SSH 就绪复验**：使用同一条数据库凭据，独立 Node 适配器的 `sandbox_info` 成功，网页 Start 却报 `VM_BOOT_TIMEOUT`。Turbopack 在 Server Action 中把 Python worker 的 `import.meta.url` 资源转换为浏览器 `/_next/static/media/…` URL，`readFileSync` 失败后被当作 guest 未就绪重试。改从应用部署目录加载随包发布的 worker 后，未重启开发服务器，同一沙箱网页 Start 成功，部署转为 `running`，桥上的 `sandbox_info` 返回正确 ID。以后用实际 Server Action 与桥调用验收这个边界。
- **同日第二台 VM 复验**：首台成功没有覆盖共享资源复用。第二台重定义已有 nwfilter 时遗漏 libvirt 分配的 UUID，建域前即失败。共享过滤器应比较现有定义，更新时沿用原 UUID。回归连续 ensure 两次，实际验收需在共享池和网络已有 VM 时再创建一台，并从未分配凭据的错误状态重试。
- **终端断开补充（2026-11-27）**：关闭整个浏览器标签页十秒后，从无终端的列表页删除 VM 仍返回 `active_access`。流代理仅在下游读取完成或取消时释放访问，无法覆盖无人再读取的终端响应。部署和会话代理统一绑定入站 `Request.signal`，中断时释放访问并取消上游 reader。回归在上游读取尚未返回时中止请求，检查访问计数、取消和鉴权定时器清理；在线验收比较连接前、连接中、断开后的计数。
- **cloud-init 就绪补充（2026-11-29）**：首台带数据盘的新电脑在 SSH 已可连、`/home` 已挂载的情况下仍报 `VM_BOOT_TIMEOUT`。原因是开机就绪改为等待 `cloud-init status --wait`，而 user-data 里早已存在的 `ssh_genkeytypes: []` 不符合 cloud-init schema，状态为 `degraded done`、退出码 2；此前只探测 SSH，问题一直被掩盖。现在 `ssh_genkeytypes` 改为 `["ed25519"]`，就绪检查把退出码 2 视为已完成，再单独核对 `/home` 挂载。旧电脑重建时会沿用原 seed，仍为 degraded，但可以正常启动。下次改 cloud-init 后，在真实 guest 里运行 `sudo cloud-init schema --system`，并确认 `cloud-init status` 的退出码，不能只看 SSH 是否可连。见 [`config.ts`](src/lib/sandboxes/vm/config.ts) 的 `cloudInit` 和 [`lifecycle.ts`](src/lib/sandboxes/vm/lifecycle.ts) 的 `waitForCloudInit`。

### TP-L072：同形状的屏幕工具不能指向不同屏幕，靠提示词区分会选错

**规则**：给模型的工具里，按坐标操作整块屏幕的工具每个目标只能有一个，名字要直接说明目标。截图能否到达模型，要按模型的实际输入能力实测，不能只看界面里有没有显示截图。

- **错误与原因（2026-12-01，用户反馈截到的不是专属电脑屏幕）**：会话沙箱的 `desktop_computer` 与电脑的 MCP `desktop` 参数几乎相同，模型看到的电脑工具名是 `mcp__sN_tM__desktop`，`desktop_computer` 光看名字反倒更像“电脑”。模型拿它去截专属电脑，截到的是会话沙箱的浏览器桌面。补了提示词后用户仍判断不可靠，最终删除 `desktop_computer`，把网页能力补进浏览器工具并改名为 `browser`，电脑工具改名为 `computer`。同一轮排查还发现 Pi 模型配置把所有模型都声明为只接收文本，截图虽然显示在对话里，模型却从未收到。
- **下次怎么验证**：新增屏幕类工具时，列出同一会话里所有能截图或按坐标操作的工具及其目标，确认每个目标只有一个；用支持图片输入的模型跑一轮真实 Work，确认它能描述截图内容，并用只接收文本的模型确认提示词会说明看不到截图。
- **约束层（结构）**：会话沙箱只注册 [`pi-desktop-tools.mjs`](scripts/pi-desktop-tools.mjs) 的 `browser`／`desktop_request_takeover`；`computer` 只出现在 `vm` 沙箱的 [`sandbox-tool-catalog.mjs`](scripts/sandbox-tool-catalog.mjs)。模型输入能力由 [`model.ts`](src/lib/agents/model.ts) 的 `modelImageInputSupported` 决定，并经 `buildPiModelsConfig` 传给 Pi。
- **确认日期**：2026-12-01。

### TP-L073：改会话沙箱或 Docker 进程契约后，合并前跑完整测试，不能只靠普通 PR 的 `validate`

**规则**：收紧会话沙箱归属（`Sandbox.config` 的 `managedBy`／`scope`／`ownerKind`／`ownerId`）或改变 Docker 子进程的结束事件时，合并前在本地跑完整 `pnpm test`，或用 `workflow_dispatch` 的 `full` 跑 CI。普通 PR 的 `validate` 只运行 `pnpm check`，不会执行这些测试。

- **错误与原因（2026-12-01）**：会话独占沙箱的分支经普通 PR 合并后，0.47.0 的发版 PR 在完整测试中失败 41 例。授权与 composer 改为要求沙箱配置写明会话归属，几个测试手写的沙箱没有这份配置，返回 403/404；`runDocker` 改为等待 `close`，测试里的假子进程只发 `exit`，每例都等到 5 秒超时。代码契约是对的，问题在测试夹具。
- **下次怎么验证**：涉及这两类契约的分支，合并前确认完整测试已经通过。手写沙箱的测试夹具要使用 `conversation-sandbox.ts` 实际写入的配置结构；模拟子进程时依次发出 `exit` 和 `close`。
- **约束层（检查）**：发版 PR 的 `full-validation` 会拦下这类失败，见 [`ci.yml`](.github/workflows/ci.yml)；但它要到发版时才运行，合并前仍需自己跑完整测试。
- **确认日期**：2026-12-01。

### TP-L074：就地升级会话修订必须连带停用关联 `A2AContext` 的会话 MCP，删除沙箱前按实际挂载卷清扫所有会话 MCP 容器

**规则**：1）就地升级（及上下文修订修复）会话修订时，除了停用按 `conversationId` 键控的会话 MCP，还必须在覆盖 `A2AContext.agentRevisionId` 之前停用所有关联本地 `A2AContext`（`a2aContextId`）的旧修订会话 MCP；`stopAgentSandboxSessionMcp` 与 `removeDockerSandboxRuntimeStrict` 必须先清理仍挂载该沙箱卷的所有会话 MCP 容器，再执行 `docker volume rm -f`。2）所有以工作区卷模式运行的会话 MCP 容器必须打上 `toolplane.session-sandbox=<sandboxId>` 标签；`supervisor` 对 `session-mcp-*` 进程在重启失去内存索引后仍能清理其容器与私有配置卷且不写库。

- **错误与原因（2026-12-02，线上删除 `deleting` 会话沙箱报 `volume is in use`）**：Work 会话的局部工具调用走关联本地 `A2AContext` 启动按 `(agentRevisionId, a2aContextId)` 键控的独立隔离 MCP 容器并挂载 `/workspace` 卷。会话从旧修订就地升级到新修订时，`upgradeAgentConversationRevision` 只按 `conversationId` 停了会话 MCP，随即把 `A2AContext.agentRevisionId` 覆盖为新修订；随后删除工作区时 `stopAgentSandboxSessionMcp` 与 `removeDockerSandboxRuntimeStrict` 仅按当前修订与沙箱主/同步容器名清理，漏掉仍运行并持有卷的旧修订 `A2AContext` 容器，导致循环 `maintenance.sandboxes.delete_failed`。此外 `releaseProcessSource` 在进程重启失去内存映射后直接跳过 `session-mcp-*` 清理，`deleteManagedAgent` 与 `deleteSandbox` 删除路径也缺少会话 MCP 停用。
- **下次怎么验证**：跑 `tests/integration/agent-conversation-revisions.test.ts` 验证升级前先按旧修订停用关联 `A2AContext` 会话 MCP，跑 `tests/unit/sandbox-runtime-cleanup.test.ts` 与 `tests/unit/agent-conversation-sandbox.test.ts` 验证带标签与历史命名会话 MCP 容器都在 `docker volume rm -f` 前被清理，并以 `SANDBOX_DOCKER_SMOKE=1` 实测运行中 `runsc` 沙箱与伴随/遗留 MCP 容器同在时的严格删除。
- **约束层（结构）**：[`sandbox.ts`](src/lib/process/sandbox.ts) 注入 `toolplane.session-sandbox` 标签，[`conversation-revisions.ts`](src/lib/agents/conversation-revisions.ts) 在推进 `A2AContext` 前按旧修订停用，[`supervisor.ts`](src/lib/process/supervisor.ts) 对孤儿 `session-mcp-*` 兜底清理容器与配置卷，[`runtime.ts`](src/lib/sandboxes/runtime.ts) 的 `listDockerSandboxSessionMcpContainers`／`removeDockerSandboxSessionMcpContainers` 与 [`conversation-sandbox.ts`](src/lib/agents/conversation-sandbox.ts)、[`deletion.ts`](src/lib/agents/deletion.ts)、[`actions.ts`](src/lib/sandboxes/actions.ts) 统一在删卷前清扫容器。
- **确认日期**：2026-12-02（线上 `v0.47.1` 现场确认）。

### TP-L075：A2A 文件引用同时携带 `data` 与 `metadata.toolplaneFileId`，渲染产物必须先解析文件句柄再处理结构化 `data`

**规则**：解析 A2A `outputs` 或其他非回复产物时，必须先通过 `a2aWireContentParts` 识别带 `metadata.toolplaneFileId`（或内联 `raw` Base64）的文件引用，再回退到纯文本 `.md` 与结构化 JSON（`part.data`）。单测夹具构造产物 `Part` 时应同时包含协议实际写出的 `data: { toolplaneFileId }` 与 `metadata: { toolplaneFileId }`，避免只写 `metadata` 而掩盖分支遮蔽。

- **错误与原因（2026-12-02，线上 A2A 任务产物列表全显示为 `*.json`）**：[`makeTaskFilePart`](src/lib/a2a/files.ts) 与 [`task-files.ts`](src/lib/a2a/task-files.ts) 为兼容客户端读取，`toolplane-outputs` 里的每个文件分片会同时写入 `data: { toolplaneFileId }` 与 `metadata: { toolplaneFileId }`；但 [`a2aDeliverableParts`](src/lib/conversation/a2a-parts.ts) 在调用 `a2aWireContentParts` 之前先命中了 `if (part.data && typeof part.data === "object")`，导致所有 CSV/Markdown 等真实文件都被提前序列化成只含 `{"toolplaneFileId":"..."}` 的 `*.json`。
- **下次怎么验证**：在 [`conversation-workflow-projection.test.ts`](tests/unit/conversation-workflow-projection.test.ts) 用同时含 `data: { toolplaneFileId }` 和 `metadata: { toolplaneFileId }` 的分片断言输出真实文件名、原始 MIME 类型与 `/api/v1/a2a/files/.../download` 地址且不含 `textContent`。
- **约束层（结构）**：[`src/lib/conversation/a2a-parts.ts`](src/lib/conversation/a2a-parts.ts) 中 `a2aDeliverableParts` 先执行 `a2aWireContentParts` 文件解析，再处理文本与 JSON 数据。
- **确认日期**：2026-12-02（线上 `v0.47.1` 现场确认）。

### TP-L077：服务端被杀后遗留的 MCP 子进程会让后续每次启动都绕开它，失败原因要查到底再判“无关”

**规则**：supervisor 注册表里活着的条目会被当成“另一个 worker 正在负责”，新实例不再自己启动。所以条目必须记录启动它的服务端 PID（`ownerPid`），启动恢复时先清理父进程已不是登记服务端的子进程，再按数据库状态重建连接。回合在准备阶段失败时，要把失败复现到具体错误，不能凭“发生在我改的代码之前”判定与改动无关。

- **错误与原因（2026-12-04）**：上一轮验收里 Assistant 回合两次在准备阶段约 65ms 失败，日志只有泛化的 `CHAT_RUN_FAILED`，当时判定与改动无关、没有继续查。用一次性脚本按回合的准备步骤逐个调用，`buildChatToolSet` 抛出 `MCP_CONNECTION_UNAVAILABLE`。原因是 DeepWiki 远程 MCP 有一个 11 月 10 日遗留的 `mcp-http-bridge.mjs`，父进程退出后被 PID 1 收养，注册表里仍是 `running`。`launchProcess` 因此每次都直接返回，本进程没有本地条目，`liveMcpRuntimeSnapshot` 为空。凡是授权了该 MCP 的 Assistant 都无法执行，直到有人手动结束这个进程。
- **下次怎么验证**：`tests/unit/supervisor-readiness.test.ts` 用真实 procfs 父子关系断言：父进程不是登记服务端的子进程会被停止并移除注册表，仍由登记服务端作为父进程的条目会保留。接管或重启服务端后，真实跑一次带远程 MCP 授权的 Assistant 回合。
- **约束层（结构＋检查）**：[`registry.ts`](src/lib/process/supervisor/registry.ts) 的 `ownerPid` 与 `orphanedRegistries`，[`supervisor.ts`](src/lib/process/supervisor.ts) 的 `reapOrphanedProcesses`，在 [`instrumentation.node.ts`](src/instrumentation.node.ts) 的启动恢复中先于 `reconcileDeployments` 执行。
- **确认日期**：2026-12-04。

### TP-L079：专属电脑和会话浏览器是两个功能，开一个不能悄悄关掉另一个

**规则**：一项设置会让另一个用户可见的功能失效时，要先确认用户是否接受；不能在启动路径里静默关掉，界面也不能继续显示一个永远等不到画面的面板。

- **错误与原因（2026-12-06，用户反馈“打开浏览器总是画面将在沙箱重启后出现”“我不是都要吗”）**：#355 在 Agent 开着专属电脑时给会话沙箱加 `SANDBOX_DISABLE_DESKTOP`，容器跳过 Xvnc 和 Chromium，并带上 `toolplane.desktop-disabled` 标签；Work 页的浏览器开关和面板照常显示，画面接口却永远返回空。排查时又先把会话浏览器按钮隐藏，用户随即纠正：两个都要。现在不再按专属电脑关闭会话桌面；旧容器带着这个标签时会在下次启动时重建。
- **下次怎么验证**：开着专属电脑的 Agent，在新会话里分别打开浏览器面板和专属电脑面板，两边都要有画面。
- **约束层（结构）**：[`sandbox-mcp-server.mjs`](scripts/sandbox-mcp-server.mjs) 只按镜像决定桌面，带旧标签的容器不算配置一致。
- **确认日期**：2026-12-06（用户纠正）。

### TP-L080：电脑里的软件检查要认来源，`command -v` 挡不住被系统更新换掉的包

**规则**：安装脚本的检查要能区分“装了正确的包”和“同名的另一个包”。从第三方源装的包，要连同把系统源同名包的优先级设为 -1，不能只给第三方源设 1000。

- **错误与原因（2026-12-06，用户反馈专属电脑的浏览器打不开）**：电脑镜像从 Mozilla APT 源装了 Firefox 161，并给该源设了 1000 优先级。12 月 6 日 07:05 无人值守更新仍把它换成 Ubuntu 的 `1:1snap1-0ubuntu5`（只会转去装 snap 的过渡包），`/usr/lib/firefox` 消失，`/usr/bin/firefox` 变成 snap 包装脚本。安装脚本的检查只看 `command -v firefox`，所以一直判定为已安装。
- **下次怎么验证**：在真实电脑里执行 `apt-cache policy firefox`，Ubuntu 的版本应为 -1；`/usr/lib/firefox/firefox` 存在；手动运行安装脚本后从面板打开 Firefox。
- **约束层（结构）**：[`setup-templates.ts`](src/lib/sandboxes/vm/setup-templates.ts) 与 [`build-vm-desktop-image.sh`](scripts/build-vm-desktop-image.sh) 的固定优先级和检查；迁移 `20261207000000_computer_firefox_pin` 把未改过的桌面安装条目换成新版。
- **确认日期**：2026-12-06（用户反馈）。

### TP-L081：辅助路由模型漂移不能阻断健康主模型，取消任务不能保留失败文案或写入故障反馈

**规则**：1）`fallbackModels`、`roleModels.compaction`、`roleModels.title` 等辅助模型在修订已固定后若因提供商刷新丢失模型，执行或命名路径只能记告警并跳过／回退主模型，禁止阻断主模型执行；修订发布、运行时代理鉴权与显式用户模型覆盖仍保持强校验。2）`finishTask`／`interruptTask` 落为 `TASK_STATE_CANCELED` 时必须清空非原生失败细节，且 `worker.ts` 仅在真实终态为 `TASK_STATE_FAILED` 时记录反馈与兜底诊断日志；回落到 `PI_EXECUTION_FAILED` 时必须通过 `domain: "agent"` 记录安全的 `errorType`／`errorCode` 遥测，禁止无日志吞错。

- **错误与原因（2026-12-07，线上 10030 连续两次报错 `PI_EXECUTION_FAILED`）**：一次因 `rhzy-model-minimax` 刷新模型列表后丢掉 `MiniMax-M2.7-highspeed`，`pi-exec.ts` 用 `Promise.all` 强校验所有 `fallbackModels` 抛出 `AgentModelOverrideError`，未触达 `qwen4` 主模型即直接失败，且 `worker.ts` 未记安全诊断日志；另一次任务被上游 `CancelTask` 主动取消，`worker.ts` catch 仍传 `PI_EXECUTION_FAILED: ...` 给 `finishTask` 并记入 `Feedback`，`store.ts` 改状态为 `TASK_STATE_CANCELED` 却保留了 `detail`。
- **下次怎么验证**：`tests/integration/work-agent-revisions.test.ts` 验证提供商移除辅助模型后 `resolveTurnRoutingModels`／`resolveOptionalRoutingModel` 跳过缺失项并落盘 `agent.routing_model.unavailable` 告警、同时运行时授权仍拒绝已移除模型；`tests/integration/a2a-local.test.ts` 与 `tests/unit/a2a-worker-boundaries.test.ts` 验证取消任务不保留失败文案与反馈、未映射 `PI_EXECUTION_FAILED` 输出安全诊断日志。
- **主模型目录漂移补充（2026-12-11，线上 10030 设置保存报 `resource_binding_unavailable`）**：`rhzy-model-minimax` 刷新后移除了 `MiniMax-M3`，`AgentSettingsForm` 未提示当前主模型已不可用；用户仅修改其他设置并保存时，`validateNativeModelSelection` 抛出的 `AgentConfigurationError("Unknown or unavailable model: ...")` 无标准 `code`，被 `config-actions.ts` 的 `resourceReviewError` 吞成未翻译的兜底码 `resource_binding_unavailable`。改为在 `AgentConfigurationError` 携带标准 `code: "AGENT_MODEL_UNAVAILABLE"` 并列入 `resourceReviewPublicErrors`（同步补齐 `AGENT_ADVISOR_INVALID` 与 `console.agents` 兜底文案），设置页检测到主模型缺失时即时提示并在保存报错时切回 `general` 区块。回归见 [`agent-config-actions.test.ts`](tests/unit/agent-config-actions.test.ts) 与 [`agents-mutations.test.ts`](tests/integration/agents-mutations.test.ts)。
- **约束层（结构）**：[`turn-model.ts`](src/lib/agents/turn-model.ts) 的 `resolveOptionalRoutingModel`、[`pi-exec.ts`](src/lib/agents/sandbox-runtime/pi-exec.ts) 的 `resolveTurnRoutingModels`、[`conversation-naming.ts`](src/lib/agents/conversation-naming.ts)、[`store.ts`](src/lib/a2a/store.ts) 的 `finishTask`／`interruptTask`、[`worker.ts`](src/lib/agents/execution/worker.ts) 的 `settleWorkerExecutionFailure`、[`agent-mutation-guards.ts`](src/lib/agents/agent-mutation-guards.ts) 的 `AgentConfigurationError.code` 与 [`config-actions.ts`](src/lib/agents/config-actions.ts)。
- **确认日期**：2026-12-07；2026-12-11（10030 现场确认）。

### TP-L082：回合结束自动扫描 `outputs/` 必须按已发布内容摘要去重，提示词不得诱导双发

**规则**：1）`publishTurnOutputs()` 扫描沙箱 `outputs/` 时，必须先从任务最新 `snapshot` 提取已发布 artifact 引用的 `A2ATaskFile`（不能用认领时传入的旧 `row`，也不能把 `input:...` 输入文件算进去），在列表阶段对匹配大小的候选文件校验 SHA-256，跳过内容摘要已发布过的文件，仅发布未发布部分；若已全部发布则跳过 `toolplane-outputs`，避免同一文件被二次落库和双发。2）专属电脑和通用文件提示词必须与 `outputsInstruction()` 一致，不得要求模型把文件拉进 `outputs/` 后再调用 `a2a_publish_artifact`。

- **错误与原因（2026-12-08，线上 10030 任务同一图片被发布两次）**：`task-options.ts` 的专属电脑提示词要求 `pull deliverables into outputs/ before calling a2a_publish_artifact`，同时 `outputsInstruction()` 又说明 `outputs/` 文件会在回合结束自动附带；模型把文件拉到 `outputs/` 后再调用 `a2a_publish_artifact` 生成稳定 `artifactId`，回合结束时 `publishTurnOutputs()` 又无条件将同一文件再发布一次为 `toolplane-outputs`。线上自 2026-12-01 起累计 9 个任务出现同任务内相同 SHA-256 的重复 artifact。
- **下次怎么验证**：[`a2a-sandbox-files.test.ts`](tests/unit/a2a-sandbox-files.test.ts) 验证 `listWorkspaceFiles` 仅对命中 `hashSizes` 的条目计算 SHA-256，且 `parseSandboxFileList` 拒绝未授权或非法的摘要；[`a2a-local.test.ts`](tests/integration/a2a-local.test.ts) 的 `scoped native task artifacts` 验证全已发布跳过、混合部分发布、同大小改写后仍发布、同名输入文件不误伤以及 `outputs/` 超出基础上限时的去重余量。
- **约束层（结构）**：[`a2a-sandbox-files.mjs`](scripts/a2a-sandbox-files.mjs) 的 `listWorkspaceFiles`（`hashSizes`）、[`local-sandbox.ts`](src/lib/a2a/local-sandbox.ts) 的 `parseSandboxFileList`／`listSandboxFiles`、[`outputs.ts`](src/lib/agents/execution/outputs.ts) 的 `publishTurnOutputs`、`loadPublishedArtifactFiles`（复用 [`reply-artifacts.ts`](src/lib/agents/execution/reply-artifacts.ts) 的 `publishedFileIds`）、[`task-options.ts`](src/lib/agents/execution/task-options.ts)。
- **确认日期**：2026-12-08（线上反馈）。

## 开发工具与验证

### TP-L003：检查暂存文件，也要使用暂存版本的项目上下文

**规则**：提交检查针对完整的暂存快照运行，不混入工作区尚未暂存的配置或依赖声明，不改写用户的部分暂存内容。

- **错误与原因**：只抽取待提交源码、遗漏 `package.json` 等上下文，会让 Biome 丢失 React/Next 规则或误报有效的局部例外；读取工作区配置又会验证一个并未提交的组合。
- **下次怎么验证**：在隔离临时仓库中检查部分暂存场景，让源码、配置和依赖声明的暂存版与工作区版不同；确认检查结果由索引内容决定，检查前后索引及工作区内容均未被改写。
- **证据**：[Unreleased 修复记录](CHANGELOG.md#unreleased)中的暂存快照上下文修复；[check-staged.mjs](scripts/check-staged.mjs)从索引提取源码及 `biome.json`、`.gitignore`、`package.json`，在临时目录执行检查并清理。
- **确认日期**：历史日期未知；初始整理于 2026-10-18，未统计复发次数。

### TP-L004：测试保护核心行为，不锁定实现细节或覆盖率数字

**规则**：永久测试以核心用户行为和安全不变量为边界，优先复用真实集成链路；普通页面、样式、文案、种子名称、内部转发和查询形状不建立长期断言。覆盖率仅作诊断，不设全仓百分比门槛。

- **错误与原因**：用户在 2026-10-26 要求收敛到核心功能。清理前单元与集成测试共 561 个文件、约 5.12 MB，业务源码约 6.41 MB；其中大型 mock 测试和种子名称断言随实现调整频繁返工，已有的全仓四项 80% 门槛不能区分这类断言与真正的行为保护。
- **下次怎么验证**：新增永久测试前指出它保护的核心失败后果，并检查集成测试是否已经覆盖；重构应尽量不需要同步改写内部调用快照。CI 运行保留的核心套件，实际执行受影响路径，不以覆盖率或测试数量替代正确性。
- **证据**：清理前的 [sandbox actions 大型 mock 测试](https://github.com/asharca/ToolPlane/blob/8dab4aa09edbf187832c1d2ae7c48ec9d2a36432/tests/unit/sandbox-actions.test.ts)、[种子数据断言](https://github.com/asharca/ToolPlane/blob/8dab4aa09edbf187832c1d2ae7c48ec9d2a36432/tests/unit/smoke-mcp-catalog.test.ts)；现行边界见 [AGENTS.md 的 Verification](AGENTS.md#verification) 与 [README 开发命令](README.md#开发命令)。
- **验证隔离补充（2026-11-01）**：A2A 集成测试与运行中的开发服务共用数据库时，开发 worker 可领取测试任务并创建 Deployment，干扰远端状态与容量断言；Postgres 日志确认 A2AContext 插入与 Deployment 插入形成 Agent／Workspace 锁死锁。串行测试文件不能隔离另一个服务进程；运行任务型集成测试应使用不被开发 worker 连接的独立本地数据库。检查数据库连接目标，并用独立库重跑受影响的 A2A 集成场景。
- **环境传递补充（2026-11-03）**：仅在 Eval 中构造隔离库环境对象、却未传给实际启动测试的 shell，仍会连接开发库；本次中止误启动并按精确 fixture ID 清理残留，随后在独立库通过 102 项集成检查。启动测试的同一进程必须设置并检查实际 `DATABASE_URL` 的主机和库名，不以另一个进程里的变量作为隔离证据。
- **共享开发库复发（2026-11-27，每会话沙箱切换）**：在 `.env` 指向的开发库上运行 A2A 等集成套件时，运行在 :3000 的开发实例仍连着同一个库。中途取消 `a2a-local.test.ts` 后，残留测试工作区里有 109 个 `running` 状态的会话沙箱行；开发实例重启后，运行时所有者为它们启动了 108 个真实的 runsc 容器。随后按这个测试工作区的沙箱 ID 删除了容器和卷，并删除了该工作区。同时运行的组合套件里还出现了 deadlock 和 5 秒超时，单独重跑时消失。下次运行任务型集成测试前，先停止连接同一库的开发实例，或改用独立库；不要中途取消集成测试，取消后立即按 fixture 工作区清理。
- **独立 UI 实例补充（2026-11-05）**：临时 Next 启动器曾被继承的 `DATABASE_URL` 覆盖 `.env`，隔离库仍使用了错误数据库的口令；修正后又与已有 Connector broker 共用端口，导致 readiness 返回 503。验证实例须显式确定实际子进程的连接目标及配置优先级，并隔离 HTTP、Connector 与运行时所有权域；`Ready in` 不替代 `/api/v1/readiness`。本次换用干净独立库及独立 broker 端口后 readiness 为 200，再验证真实管理员保存、刷新、审计与恢复默认；未修改线上配置或清除既有实例的 dirty 标记。
- **独立实例复发（2026-11-11）**：后台服务进程继承了宿主会话的 `CONNECTOR_WS_PORT=19321`、`NEXT_PUBLIC_APP_URL` 等变量，覆盖 `.env` 中为隔离实例设置的 broker 端口，启动恢复以 `EADDRINUSE` 失败、readiness 503；本次新增的 `runtime.deployments.reconcile_failed` 事件直接给出了端口原因。改用 `env -i` 仅传 HOME／PATH／PORT 启动并按日志给出的 ACK 恢复一次后 readiness 200。下次启动独立实例前，读取实际子进程的 `/proc/<pid>/environ` 核对 `CONNECTOR_*`／`DATABASE_URL`／`PORT`，而不只检查当前 shell 的 `env`。
- **预检 fixture 补充（2026-11-02）**：`a2a-local.test.ts` 每次 `beforeEach` 为五个 Agent 完整发布修订，反复执行相同 Docker 原生能力预检，导致 24 项在 hook 的 10 秒上限超时。授权数据库用例沿用 `agents-mutations.test.ts` 的真实配置捕获与事务内不可变修订 fixture，不绕过数据库约束；原生发布预检保留在显式发布与运行时验收路径。未提高 timeout，修正后本地委派与历史资源两文件 71 项在 34.47 秒通过。历史 fixture 同时须原子写入子定义与当前版本，固定修订会话须显式标为已解析，不能靠放宽数据库约束让测试通过。
- **冷启动 fixture 复发（2026-11-15）**：完整 CI [43714665484](https://github.com/asharca/ToolPlane/actions/runs/43714665484) 的频道 follow-up 队列用例超出 5 秒；它为取得会话 ID 调用 `piCommandChannel()` 发布修订（含 `preparePiRuntime()`）并执行首轮，实际断言却只覆盖 durable ingress、sender 授权和消费回执。隔离库诊断中，fixture 为 2407ms、首轮额外 387ms、目标断言仅 38ms，没有等待事件或轮询卡死。改用同文件已有的直接数据库频道/会话 fixture，保留真实去重、授权和回执路径，不提高用例 timeout；该文件 18 项通过。下次先分段测量 fixture 与目标路径，避免让不涉及执行的回归承担原生运行时冷准备。
- **A2A 方向授权复发（2026-11-25）**：在独立 PostgreSQL 上逐次计时，Pi 的 Docker 能力预检每次耗时 1.82–2.02 秒。通信测试在 `beforeEach` 发布六个 Agent 的修订，超出 10 秒；控制台测试三次切换方向并发布修订，超出 5 秒。两个套件通过 [修订夹具](tests/integration/agent-revision-fixture.ts) 隔离 SDK 准备和能力预检，继续走真实的修订授权、事务写入和实时撤权路径。
- **Node 版本补充（2026-11-05）**：首次 A2A 文件验收命令实际使用继承 PATH 中的 Node 22.12.0，不符合 `package.json` 的 Node ≥26.12.1 要求，集成 fixture 的 10 秒 hook 超时。显式使用已安装的 Node 26.12.1 后，同一隔离库的五文件 148 项检查通过；未提高超时。下次在启动检查及 UI 的实际子进程中核对 `process.version`／`process.execPath`，并让 pnpm 子命令沿用同一 PATH；不能以另一个终端的版本或工具退出码推断运行环境。依据：[运行时要求](package.json)、[文件存储回归](tests/integration/a2a-files.test.ts)。
- **Node 版本复发（2026-11-15，Pi 1.5.2 升级）**：继承 PATH 的 `/usr/bin/node` 为 18.19.1，`pnpm install` 先报 `Unsupported engine` 并 `Recreating node_modules`，随后因 frozen lockfile 失败，留下空的 `node_modules`，`tsc` 随之找不到。改为前置 `~/.nvm/versions/node/v26.12.1/bin` 后重新安装和类型检查通过。下次在执行任何 pnpm 安装前先核对 `node -v` ≥ 26.12.1；看到 `Unsupported engine` 立即停止，不继续依赖该 shell 的安装结果。
- **共享开发实例补充（2026-11-07）**：在用户正在使用的 :3000 上验收「我的插件」批量操作后，两个 OMP 插件安装变为已卸载；我先按自己的点击误判并用 SQL 恢复，随后拦截 server action 请求体重放同一点击序列，确认本次只发出 OcrPlane 的更新，才撤回恢复、还原用户的卸载结果。共享实例上出现意外变更时，先用请求载荷、操作时间或日志确认操作来源，再决定是否回滚；能隔离时改用独立实例或独立库，破坏性批量操作只选验收专用数据。
- **分片 CI 验收补充（2026-11-12）**：CI 优化 PR [#224](https://github.com/asharca/ToolPlane/pull/224) 的完整运行 [43152634170](https://github.com/asharca/ToolPlane/actions/runs/43152634170) 在普通 validate 通过后仍发现会话反馈 GET 消耗旧测试的顺序 fetch mock、worker mock 缺少当前查询依赖，以及集成 fixture 超时。分片文件集合完整不代表行为通过；调整执行拓扑后必须跑真实完整 CI，HTTP fixture 按请求身份响应，禁止把只读请求误作越权写入或为求绿跳过失败用例。
- **多 worktree 并行验收补充（2026-11-15）**：同时为多个 worktree 启动独立 dev 实例验收时出现三类假故障：① 在同一 worktree 交替执行 `pnpm typecheck`（`next typegen`）与 `pnpm dev` 后，dev 路由表多次缺失动态 API（`/api/v1/agent-runtime/tasks/{id}/tools`、feedback、A2A console 等返回 404，handler 未被调用，`app-paths-manifest.json` 中没有这些路由），Work 因此报“MCP server 不可用”或“无法确认操作是否成功”，一度被误判为功能回归；删除 `.next` 后重启即恢复（触发机制未完全确认）；② 所有实例都在 `localhost` 不同端口上，浏览器按主机名共享 cookie，累积到 HTTP 431 后页面与 server action 全部异常；③ 端口被其他项目占用时 readiness 返回的是别的服务。下次：类型检查后先删 `.next` 再启动 dev 实例；验收前清理 `localhost` cookie 或为每个实例使用独立浏览器上下文；启动前确认端口归属。判断回归前先看路由是否真的执行（`http.request` 日志）。
- **Turbopack 路由复发（2026-11-17）**：同一 worktree 的 Turbopack dev（Next 16.2.9）在删除 `.next` 后重启仍对 `/api/v1/chat/assistants`、`/api/v1/agents/{id}/revisions`、`/app/{ws}/agents/{id}` 返回 Next 的 HTML 404，路由已编译但 handler 未执行（未登录请求本应返回 401 JSON）；同一代码改用 `next dev --webpack` 后同样请求返回 401。下次删 `.next` 仍复现时，先用未登录请求区分“路由未命中”（HTML 404）与业务拒绝（JSON 401/404），再换 webpack dev 验收，不据此判断功能回归。
- **确认日期**：2026-10-26；2026-11-11（独立实例环境继承复发）；2026-11-15（多实例并行验收）；2026-11-17（Turbopack 路由未命中）。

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
- **证据**：[执行撤销校验](src/lib/pi-packages/revocation.ts)、[版本引用触发器](prisma/migrations/20261030000000_plugin_center/migration.sql)、[资源路由集成测试](tests/integration/pi-sdk-resource-routing.test.ts)、[版本引用集成测试](tests/integration/capability-client-registration-schema.test.ts)、[能力指纹测试](tests/unit/plugin-capabilities.test.ts)。
- **确认日期**：2026-10-30。

### TP-L007：不可变边界的版本校验必须配套入口解析

**规则**：用户提交浮动包名时，在创建、修改或绑定的授权入口解析并保存精确版本；已有部署也要在捕获定义校验和之前完成解析。网络请求必须在数据库事务之外，会话边界仍拒绝浮动引用。

- **错误与原因**：普通 npm/PyPI MCP 部署保留浮动包名，绑定 Agent 后捕获不可变配方时直接抛出 `MCP_EXACT_PACKAGE_VERSION_REQUIRED`，把内部安全约束暴露给用户，而不是自动解析版本。
- **下次怎么验证**：使用真实绑定集成链路和受控 registry 响应，覆盖浮动 npm 部署自动保存精确版本并继续捕获、registry 失败返回可本地化错误，以及会话边界仍拒绝未固定配方；同时覆盖 npx/uvx/uv 参数保持不变。
- **证据**：[配方解析](src/lib/process/mcp-pinning.ts)、[绑定回归](tests/integration/agent-resource-binding.test.ts)、[配方边界回归](tests/unit/mcp-portable-recipe.test.ts)。
- **确认日期**：2026-10-31（用户报告；具体检查结果以本次交付记录为准）。

### TP-L008：会话修订只能经升级入口前移，非执行字段不能发布修订

**规则**：只有进入执行配置的字段才发布修订；会话固定修订只能通过专用升级服务原地前移到同一 owner 的当前修订（数据库触发器只放行非空到非空的同 owner 变更），其他写入不得改动固定引用。

- **错误与原因**：助手置顶/改名也走发布路径，每次生成内容相同的新修订，旧会话因此显示“已过期”；当时的会话升级接口直接改 `ChatThread.assistantRevisionId`，被旧版 `ChatThread_revision_pin` 触发器拒绝，返回 500，单元测试的 mock 数据库发现不了。之后触发器改为允许同 owner 原地升级（`20261101000000_mcp_tool_selection`）。
- **下次怎么验证**：置顶后确认修订号不变（`tests/unit/chat-assistant-lifecycle.test.ts`）；涉及会话固定引用的写操作，在真实 Postgres 上走一次接口（`tests/integration/chat-background.test.ts`、`tests/integration/agent-conversation-revisions.test.ts`），而不是只跑 mock。
- **证据**：[`updateChatAssistant`](src/lib/chat/service.ts)、[Agent 会话升级](src/lib/agents/conversation-revisions.ts)、[触发器](prisma/migrations/20261101000000_mcp_tool_selection/migration.sql)。
- **入口链路补充（2026-11-03）**：真实 `/chat` 在显式升级后约 153ms 即失败、没有沙箱执行；只读数据库确认 Conversation 已固定新修订，而原 `A2AEntryBinding` 指向的 Context 仍固定旧修订，下一次准入从 Context 继承旧 pin，和已升级的沙箱冲突。升级须原子推进自己绑定的普通入口 Context 与目标指纹，保留历史任务/grant/receipt；同版本显式升级可校准旧不一致。验证应在已有会话升级后真正提交下一轮，并覆盖父任务终态但后代仍在停止时拒绝升级（`tests/integration/a2a-local.test.ts`）。
- **文件边界补充（2026-11-03）**：真实 Work 输入无附件却停在 `file-staging-failed`；只读数据库确认文件数为零、任务与 Context 固定修订 2，而 Agent 默认修订为 5。`listTaskFiles` 的授权先于文件枚举，文件读取器未传入任务及祖先 grant 的修订，按新默认指纹比较而拒绝旧任务。文件列表、读取与暂存必须使用相同固定授权，并继续检查实时撤销；回归同时覆盖无附件 Work、新默认发布后的子文件实际内容，以及父子关系/委派开关撤销（`tests/integration/a2a-local.test.ts`）。
- **双身份绑定补充（2026-11-03）**：真实已有原生历史的 Work 在 UI 暂存成功后模型返回 `403 runtime grant is no longer valid`；只读数据库确认 Conversation 已绑定沙箱，而新任务 Context 的 `sandboxId` 仍为空。沙箱复用分支只返回卷，没有补齐 Context 绑定，任务 UI 的映射查询通过却被模型/MCP 的严格双身份校验拒绝。复用分支须在事务内绑定缺失的一侧并拒绝修订或沙箱冲突；集成验证须调用真实 `resolveAgentRuntimeGrant`，不能只验证 token 可解码、UI 成功或用 fixture 回填掩盖缺口（`tests/integration/a2a-local.test.ts`）。
- **事务时限补充（2026-11-11）**：A2A 设置的入站／出站开关在 `mutateA2AConsole` 的默认 5 秒交互事务内发布修订；本地 :3000 上三个 Agent 均在 8–18 秒后返回 500「A2A operation failed」，集成测试的快速数据库没有暴露。改为与 `revisions.ts` 其他发布事务一致的 `timeout: 120_000` 后，同样的真实浏览器请求返回 200。下次在事务内发布修订，须沿用发布事务的显式时限，并在实际开发实例上点一次开关，不能只用测试库。
- **确认日期**：2026-10-31（用户报告）；2026-11-01 改为原地升级（用户要求）；2026-11-11 实测确认事务时限。

### TP-L009：运行失败要带原因，零权限授权不能进入执行

**已提升规范**：[AGENTS.md 代码地图](AGENTS.md#code-and-documentation-map)。

**规则**：运行时失败不能只留一个通用错误码；能定位到具体资源时，错误要写明哪个资源、因为哪条固定拒绝码失败，控制台翻译成可操作的提示。不授予任何工具的 MCP 授权不进入会话；MCP 绑定默认开放全部工具，避免出现“已绑定却没有工具”的状态。

- **错误与原因**：智能体在设置里绑定 MCP 后没有开放任何工具，修订中的授权为空；会话启动时 Pi MCP 扩展列工具被拒（`MCP_TOOL_FORBIDDEN`，403），整个会话中止，控制台只显示 `PI_SDK_REQUEST_FAILED` 对应的“Pi SDK 执行失败”，要查容器和数据库才能定位。
- **下次怎么验证**：`tests/integration/pi-sdk-resource-routing.test.ts` 覆盖零工具授权不进入会话；`tests/unit/agent-runtime-proxy.test.ts` 覆盖拒绝响应带 `data.reason`；改动 Pi 扩展源码后，用本地 403 服务直接运行 `piMcpExtensionSource()` 生成的扩展，确认先发出 `toolplane_mcp_unavailable` 事件。
- **证据**：[会话 MCP 过滤](src/lib/agents/pi-session-packages.ts)、[扩展与宿主事件](src/lib/agents/sandbox-runtime.ts)、[运行时路由](src/app/api/v1/agent-runtime/mcp/[deploymentId]/rpc/route.ts)、[错误文案](src/components/dashboard/useRuntimeErrorText.ts)。
- **2026-11-05 复发（用户要求提示更清晰）**：宿主已产生已翻译的 `PI_SDK_MODEL_FAILED`，但 worker 的错误码白名单把它压成 `PI_EXECUTION_FAILED`，`agentEntryResult` 再改写成 `Agent execution did not complete (4)`；`PI_MCP_TOOLS_UNAVAILABLE` 同样被吞。首次修复后真实 Work 仍缺原因：常驻 broker `native-runtime-session.mjs` 会重新序列化宿主响应并丢掉新字段，而直连宿主的测试绕过了它。现由 [`runtime-failure.ts`](src/lib/agents/runtime-failure.ts) 统一“错误码＋白名单原因”（`HTTP_nnn`／`UNREACHABLE`／`TIMEOUT`），broker 源码纳入常驻会话签名。下次改宿主协议字段，须经真实 broker 回归（[`native-runtime-session.test.ts`](tests/integration/native-runtime-session.test.ts)，修复前失败）并在真实 Work 页面核对文案，不能只测宿主进程。
- **2026-11-14 复发（上下文分类明细）**：宿主新增 `result.contextBreakdown`，真实 Work 回合完成后仍没有 `data-context-usage`，因为 broker 的结果白名单再次丢弃新字段；沙箱内宿主文件已是新版本，主机侧回调却从未触发。补上转发后真实回合持久化了分类明细。规则不变：宿主响应新增字段时同步修改 `native-runtime-session.mjs` 的结果白名单，并在 `native-runtime-session.test.ts` 断言字段穿过 broker。
- **任务时限补充（2026-11-05，用户反馈线上频繁超时）**：指定任务从提交到过期一直为 `SUBMITTED`，没有执行或沙箱绑定证据，却只显示 `Task deadline exceeded.`；其他执行中到期又可能被通用 `PI_EXECUTION_FAILED` 覆盖。任务总时限包含排队、准备和执行，必须按最后已记录阶段说明，不能把它直接解释为供应商单次请求或工具自身超时。阶段投影与 UI、终态共用任务锁，保留租约校验和显式取消优先级；列表只投影固定错误码，不带正文。修复前两项真实数据库回归分别缺码、返回泛化错误；修复后相关 131 项通过。独立数据库 HTTP 烟测覆盖排队、准备、等待模型、生成、工具五阶段的持久化和日志列表／详情，并验证未授权返回 401；实际组件在中英文、390px 和桌面浏览器核对文案。下次同时验证阶段不会被 UI 更新、过期或旧租约回调覆盖；旧记录无证据时只说明阶段未知，不推断根因。
- **A2A 文件上限补充（2026-11-10，用户报告远端测试）**：外部平台单件 512 MiB 的文件发给 ToolPlane 时，超限输入在 `receiveTransfers` 被统一记成 `FILE_DOWNLOAD_FAILED`，任务停在 `SUBMITTED`／`file-transfer-failed` 等待重试或截止；超限输出在存储层被包装成通用错误，经运行时工具返回 `Agent runtime tool operation failed.`。任务 100 MiB 合计还把发布的输出计入。现由 [`file-limits.ts`](src/lib/a2a/file-limits.ts) 给出固定原因码与文案（`UnsupportedOperationError` 的 metadata，不派生子类，见 TP-L022），只统计 `input:` 来源的任务合计；输入超限直接失败任务并写入 `toolplaneFileDelivery.reason`。下次改文件链路时，经存储层包装后核对原因仍在（[`a2a-files.test.ts`](tests/integration/a2a-files.test.ts)），并验证输入超限任务终止（[`a2a-remote.test.ts`](tests/integration/a2a-remote.test.ts)）。
- **A2A 中文文件名补充（2026-11-11，用户报告并在 :10030 构建复现）**：`safeAttachmentFilename` 的 ASCII 存储路径名同时写入协议元数据，`2026年10月月报.docx` 变为 `2026-10-.docx`，接收方精确匹配无法确认交付。协议名称必须与物理存储名称分离，入站准入、重试身份比较和出站投影均保留原名；下载头使用 ASCII fallback 与 UTF-8 `filename*`，不能直接将中文放入 HTTP 头。下次用中文名验证原生发布、准入暂存、签名下载及同源下载，并拒绝仅安全名相同但原名不同的重试。依据：[文件回归](tests/integration/a2a-files.test.ts)、[原生发布回归](tests/integration/a2a-local.test.ts)、[下载边界回归](tests/unit/a2a-file-http.test.ts)。
- **Advisor 非致命失败补充（2026-11-15，真实 Work）**：MiniMax-M3 审查出现一次约 28.7 秒后的 ResponseAborted、一次约 19.8 秒的 HTTP 200，但两者都只留下 `ADVISOR_REVIEW_FAILED`，无法区分 deadline、供应商失败和非法输出。非致命功能也必须透传白名单原因和耗时，不能把“主回合继续”当作可观测性充分；推理模型输出不能只用整段 JSON.parse。宿主增加有界 deadline/取消、最小推理请求和 text 中 think/围栏/说明文字兼容解析。下次用真实 SDK＋broker 覆盖包裹 JSON、HTTP 错误原因、忽略 AbortSignal 的超时/取消，不记录模型原文；真实上游的原失败分类仍需新原因码确认。依据：`scripts/pi-sdk-advisor.mjs`、`tests/integration/native-runtime-session.test.ts`。
- **频道回复复发（2026-11-17，用户报告 10030 Discord 会话）**：两次失败的 A2A 任务状态已记录 `PI_TASK_GENERATION_TIMEOUT`／`PI_TASK_MODEL_TIMEOUT`（主模型 HTTP 503 四次后由兜底模型执行约 50 次请求，30 分钟总时限到期），`runAgentChannelMessage` 的失败分支却只放行两个错误码，其余一律写成通用“本次执行未能完成”与 `AGENT_EXECUTION_FAILED`，频道和 Work 均看不到原因。旧集成测试直接把通用文案锁成契约。现复用 `describeRuntimeFailure`（与 UI 同一翻译逻辑）输出“错误码＋中文说明”，持久化真实错误码；频道后台不在 RSC 请求域内，`getTranslations` 报 Client Components 错误，须用 `createTranslator`。下次新增入口的失败分支时，用带固定码的失败任务断言用户可见回复含该码，并保留非白名单异常的通用文案。依据：`src/lib/agents/message-service.ts`、`tests/integration/agent-channels.test.ts`。
- **同日按 Agent 配置任务时限**：任务时限不止一处。改大一个值时，还有三处独立上限会提前截断：本地授权的 `timeoutSeconds`/`expiresAt` 来自全局 `A2A_LIMITS.deadlineSeconds`；`store.ts` 又会对它取 `min`；沙箱回合固定 `TURN_TIMEOUT_MS=30min`；运行时令牌 TTL 也只有 55 分钟到 1 小时，所以 2 小时任务会在中途失去模型和 MCP 访问。现在 `taskTimeoutSeconds` 跟随修订固定，上限是 7 天（A2A 上下文保留期）。用户要求参考 OMP，不要卡死时长：长任务主要靠步数上限和模型流超时约束，不靠紧的总时钟。只有绑定任务的令牌放宽到这一上限，因为它在每个运行时路由上都由 `assertLocalRuntimeToken` 随租约撤销；远端 A2A 仍保留全局上限。下次改时限，要同时检查任务的 `deadlineAt`、沙箱回合超时和令牌 `exp` 三者都不早于目标时长；回归见 `agent-channels.test.ts` 的 pinned time limit 用例和 `agent-runtime-access.test.ts` 的 lease-bound 用例。频道失败回合也会保留失败前已生成的文本：Work 会话靠持久化部分（而非已隐藏的实时视图）显示过程。
- **约束层（结构＋检查）**：broker 的成功、失败响应使用同一个允许字段投影，失败码由 `runtime-failure.ts` 按精确集合解析；回归经真实 broker 往返，不以直连宿主代替。
- **失败原因截断、Work 丢失原因与反馈未按子原因忽略（2026-12-02，10030 现场确认）**：10030 触发 `PI_MCP_TOOLS_UNAVAILABLE: MCP_AGENT_SANDBOX_UNSUPPORTED. Agent task execution failed.` 时暴露三处断层：`describeRuntimeFailure` 用 `split(/\s+/, 1)[0]` 未剥离 `worker.ts` 末尾句号，导致把 `MCP_AGENT_SANDBOX_UNSUPPORTED.` 吞成 `MCP_UNREACHABLE`；`coordinator.ts` 与 `workFailures` 只存主码 `PI_MCP_TOOLS_UNAVAILABLE` 而丢掉白名单子原因；`recordSystemFailureFeedback` 只看主码 `PI_MCP_TOOLS_UNAVAILABLE`（`report`），忽略了子原因 `MCP_AGENT_SANDBOX_UNSUPPORTED` 在 `FAILURE_CLASSIFICATION` 中的 `ignore` 策略。现已分别改为正则边界提取、Work 持久化白名单 `CODE: REASON` 并沿用 `describeRuntimeFailure` 翻译，以及 `shouldReportFailure(code, reason)` 同时检查子原因。约束层与守卫：`src/lib/agents/runtime-failure.ts`、`src/lib/work/failures.ts`、`src/lib/work/lifecycle.ts`、`src/lib/feedback/classification.ts`，由 `tests/unit/runtime-failure.test.ts` 与 `tests/unit/feedback.test.ts` 覆盖。
- **助手模型失败补充（2026-12-05，线上审计）**：同一个已下线模型（上游 HTTP 404），Work 显示“模型服务找不到此模型或接口（HTTP 404）”，助手只显示通用的“本轮对话执行失败”。`runNativeAgent` 把供应商原文包成普通 `Error`，turns 路由又把原文送进流，`run-control.ts` 只认 MCP 一种文案，其余都落成 `CHAT_RUN_FAILED`。现由 [`native.ts`](src/lib/agents/native.ts) 的 `ModelRequestError` 按与宿主 `modelFailureReason` 相同的规则给出 `HTTP_nnn`／`TIMEOUT`／`UNREACHABLE`，[`run-failures.ts`](src/lib/chat/run-failures.ts) 映射为固定的 `CHAT_RUN_MODEL_*`，原文只进服务端日志；[`chat-background.test.ts`](tests/integration/chat-background.test.ts) 用返回 404 的供应商断言持久化文案与日志码。下次给一个执行入口补失败原因时，同时核对另一个入口（助手／Work）对同一上游故障的文案。
- **确认日期**：2026-10-31（用户报告）；2026-11-05（用户报告）；2026-11-10（用户报告）；2026-11-14（真实 Work 验收）；2026-11-17（用户报告）；2026-12-02（10030 现场确认）；2026-12-05（线上审计）。

### TP-L010：工具失败是工具结果，不是整轮失败

**已提升规范**：[AGENTS.md 代码地图](AGENTS.md#code-and-documentation-map)。模型能读到并处理的工具错误（命令非零退出、MCP 工具返回错误）只记录为失败的工具结果，不让整轮失败；整轮失败时也要保存已写入的会话历史，避免下一条消息变成 `PI_SDK_SESSION_MISSING`。

- **错误与原因**：`pi-sdk-session.mjs` 在任一 `tool_execution_end.isError` 时设置 `PI_SDK_TOOL_FAILED`，模型已经正常回答也判整轮失败；失败分支不写状态文件，下一轮因 `historyRequired` 直接报会话丢失。用户看到的是“调用 MCP 老是失败”，实际是 `grep` 没匹配到返回 1 就让任务失败。旧测试把“工具失败即整轮失败”固定成了契约。
- **下次怎么验证**：在 Node 26 下运行 `tests/integration/pi-sdk-host.test.ts`：失败工具后本轮成功且会话已保存；停止后的下一条消息能在同一会话继续。改动失败分支时，先临时去掉修复确认回归测试会失败。
- **证据**：[会话宿主](scripts/pi-sdk-session.mjs)、[宿主集成测试](tests/integration/pi-sdk-host.test.ts)。
- **2026-11-04 首次失败补充（用户反馈）**：首次接纳失败后，Work 保存的 assistant 模型标签、`work-runtime: failed` 和耗时元数据被消息条数及“存在 assistant”双重判定误认为原生历史，下一次显式请求因空 OMP session 继续失败。入口和 Pi／OMP 启动统一使用实质历史判定，仅跳过已知的展示元数据；正文、推理、工具活动、完成记录及未知内容仍保守要求恢复。原失败 Work 真实 bash 返回 `NATIVE_HISTORY_RECOVERED_OK`，同智能体新 Work 首轮真实 bash 返回 `FRESH_NATIVE_OK`。回归：[上下文边界测试](tests/unit/conversation-context.test.ts)；实现：[共享历史判定](src/lib/agents/conversation-context.ts)、[入口参数](src/lib/agents/execution/task-options.ts)、[沙箱宿主配置](src/lib/agents/sandbox-runtime.ts)。
- **2026-11-10 展示层复发（用户反馈线上“处理失败 159 s，实际已完成”）**：Work 状态为 `idle`、无错误，但 13 次 SSH MCP 调用中有几次返回 `SSH_CONNECTION_FAILED`；共享渲染器 `contentProcessStatus` 遇到任一失败工具即把整个过程组标为“处理失败”，失败工具还默认展开。改为只有运行时（`data-work-runtime`）或平台级失败（助手确认回执，`platformFailure`）才使过程组失败；工具行仍显示 Failed。真实 Work 中 `ls` 失败（`isError: true`）后过程组显示“使用了 1 个工具”。依据：[过程状态](src/lib/conversation/content-blocks.ts)。
- **工具执行后模型兜底不触发**：主模型在已执行工具后返回 HTTP 200 内嵌 `api_error`，旧宿主把「本轮有工具执行」误当成「重试会回放工具」而禁止兜底。切换必须走 Pi 的原生续跑，投影只剔除当前失败的 assistant 响应，保留前面已执行工具的调用和结果；不得重新提交原 prompt。宿主和 broker 回归均检查兜底请求收到原工具结果，并以文件副作用确认只执行一次。
- **确认日期**：2026-10-31、2026-11-04（用户报告）、2026-11-10（用户报告）。

### TP-L011：设置放在拥有它的对象上，复用已有控件

**规则**：动手前先确认一个设置归哪个对象管（MCP 部署、Agent 还是会话），并找到界面上已有的对应控件；需求说“在某处选择”时先看那里是否已有入口，不要在另一处另起一套平行设置。

- **错误与原因**：用户要求 MCP 工具默认全选、可指定，实现时在 Agent 设置和助手编辑器里各加了“全部工具 / 指定工具”，并新增 `toolSelection` 字段；而 MCP 工具页已有“工具访问权限”控制所有已连接 Agent 可用的工具，用户随即指出选择应在那里进行，导致字段、界面和测试返工删除。
- **下次怎么验证**：方案阶段列出该设置的现有入口（`grep` 相关字段在页面中的使用，如 `mcpToolExposure`），在回复中说明放在哪里、为何不复用已有入口；不确定时先问。
- **证据**：[工具访问权限编辑器](src/components/dashboard/McpToolExposureEditor.tsx)、[绑定跟随目录](src/lib/process/mcp-grant-sync.ts)、[删除字段的迁移](prisma/migrations/20261101010000_mcp_bindings_follow_catalog/migration.sql)。
- **频道接入补充（2026-11-01）**：微信已经添加并完成配置，仍因独立的 A2A“消息渠道执行身份”开关报 `Authorize a native channel operator in Agent A2A settings first.`；用户明确不需要第二次手动启用。频道添加应绑定当前管理账户，扫码完成应自动启动，而不是耦合 A2A 委派开关。验证须覆盖入站/出站均关闭时的真实频道任务接纳、非管理员不能绑定身份，以及真实页面和 API 创建后的身份持久化；不能把工作区所有者当作未绑定记录的默认身份。证据：[频道管理入口](src/app/api/v1/workspaces/[slug]/agent-channels/route.ts)、[原生入口策略](src/lib/a2a/local-policy.ts)、[频道集成回归](tests/integration/agent-channels.test.ts)。
- **确认日期**：2026-11-01（用户纠正）。

### TP-L012：移动侧栏中的 Portal 要在打开时重测位置

**规则**：浮层依赖触发器的视口坐标时，在打开时重新测量；不能把侧栏挂载或动画期间的坐标永久复用。

- **错误与原因**：系统更新面板桌面实测正常，但在 390px 宽移动侧栏内打开后，左边界为 -196px，裁掉了标题、当前版本及大部分日志；定位 hook 只监听尺寸、滚动和窗口变化，没有随浮层打开重测侧栏动画后的坐标。
- **下次怎么验证**：真实打开移动侧栏，再打开弹层，检查完整标题、两列版本和内容滚动；同时检查弹层视口边界，而不是只检查 DOM 文本存在。本次修复后左边界 14px、右边界 388px，390px 视口内完整可读。
- **证据**：[Popover 打开测量](src/components/motion/popover.tsx)、[定位 hook](src/components/motion/popover-position.ts)、[系统更新面板](src/components/dashboard/SystemUpdateButton.tsx)；本次实际浏览器截图与视口边界检查。
- **确认日期**：2026-11-01。

### TP-L013：新增翻译必须同时验证新页面和已打开页面

**规则**：修改 locale JSON 后，不只看磁盘键值和新开页面；同时检查已打开页面在热更新后收到的消息及浏览器错误。不要用硬编码文案或吞掉 `MISSING_MESSAGE` 代替修正消息来源。

- **错误与原因**：系统更新新增版本、Changelog 翻译后，新开浏览器页面实测正常，但用户已打开的页面继续报告这些键缺失；此前交付只验证了新页截图，没有覆盖长驻布局中的旧消息快照。此次检查确认 `src/i18n/request.ts` 使用的两份 JSON 均已有这些键，新的页面响应和实际中英文页面均包含正确翻译，无需重复添加键或改写加载器。
- **下次怎么验证**：保留一个修改前已打开的页面，更新翻译后检查 console 和实际文案；若旧页消息未更新，执行整页刷新后再核验。不能为了修复旧客户端快照而盲目重启 runtime owner。
- **静态检查解构补充（2026-12-11，线上 10030 报 `MISSING_MESSAGE: console.plugins.env.secret (zh)`）**：`plugins/[listingId]/page.tsx` 通过 `const [..., t, ...] = await Promise.all([..., getTranslations("console.plugins"), ...])` 获取翻译器，`scripts/check-invariants.mjs` 此前仅追踪单变量声明而漏检该文件中的 `env.secret`。已补齐中英文键并扩展 [`check-invariants.mjs`](scripts/check-invariants.mjs) 追踪 `Promise.all` 数组解构的翻译器。
- **证据**：[消息加载入口](src/i18n/request.ts)、[长驻工作区布局](src/app/app/[workspace]/layout.tsx)、[系统更新面板](src/components/dashboard/SystemUpdateButton.tsx)、[`scripts/check-invariants.mjs`](scripts/check-invariants.mjs)；2026-11-01 用户报告及 2026-12-11 10030 日志。
- **确认日期**：2026-11-01（用户报告）；2026-12-11（10030 现场确认）。

### TP-L063：整体改写 locale JSON 会静默删掉别人刚加的键

**规则**：合并或改写 `messages/*.json` 时只增改本次需要的键，不用旧副本整体覆盖；代码里静态可知的翻译键必须在中英文目录中都存在。

- **错误与原因**：2026-11-22 `c7399539`（供应商 OAuth）提交时，两份目录用的是 `c7dd933c` 之前的内容，删掉了触发器订阅的 32 个键；中英文界面都直接显示 `console.agentAutomation.githubReason.ci_activity` 等原始路径，`tsc`、Biome 与测试都不检查键是否存在。同一检查还发现 v0.33.0（`439f7610`）删掉的 `console.agents.uploadingAttachments` 仍被两个输入栏引用。
- **下次怎么验证**：`pnpm check` 中的 `scripts/check-invariants.mjs` 解析 `useTranslations`／`getTranslations` 绑定的命名空间，检查字面量键（含条件表达式两支）和模板字面量的分组前缀在 en、zh 中都存在；用 `c7399539` 的目录运行会报出上述全部缺失。翻译函数作为参数传递或键完全动态时不在检查范围，仍需实际页面验收。
- **约束层（检查）**：[`check-invariants.mjs`](scripts/check-invariants.mjs)。
- **确认日期**：2026-11-22（用户报告）。

### TP-L014：运行时工具必须穿过真实协议协商与会话审批验收

**规则**：生成的 MCP 客户端用官方 SDK 的真实 StreamableHTTP 服务验证发现及调用；会话审批复用现有 origin 策略，并在当前实际服务地址完成浏览器决策，不能只看 mock 返回或待审批卡片。

- **错误与原因**：客户端仅声明 `Accept: application/json` 时，官方传输在工具发现阶段返回 HTTP 406，普通 Agent 执行还未调用工具就失败；只发送频道接收回执会掩盖这个失败。新增会话审批入口另按配置端口比较 Origin，本地配置为 `:3007`、实际服务为 `:3000` 时，同源浏览器点击也被 403 拒绝，遗漏了已有 `originFromRequest` 的本地端口策略。
- **下次怎么验证**：真实传输先证明旧 JSON-only 请求为 406，再通过生成的客户端完成工具发现及一次调用；请求必须声明 JSON 和 SSE。真实浏览器在实际服务地址完成一次批准或拒绝，核对保存结果；保留非法 Origin、显式 Authorization、其他操作人和错配会话的拒绝用例。频道正常结果、人工审批通知与安全失败回传分别验证，不把接收回执视为完成证明。
- **证据**：[原生 MCP 客户端](src/lib/agents/sandbox-runtime.ts)、[官方 SDK 宿主回归](tests/integration/pi-sdk-host.test.ts)、[会话审批入口](src/lib/agents/execution/conversation-http.ts)、[频道权限与持久化回归](tests/integration/agent-channels.test.ts)。2026-11-01 独立 smoke 实测旧请求 406，修复后发现成功、算术工具返回 `42` 且只执行一次；浏览器在 `:3000` 的拒绝决策持久化为 `denied`，390px 页面无横向溢出。
- **沙箱管理补充（2026-11-01）**：`sandboxManagementUser` 用配置的公开 Origin（`:3007`）比较 Cookie 请求，实际服务在 `:3000` 时 SSH 创建和 MCP 导出令牌管理对同源浏览器一律返回“工作区不存在”。改为复用 `isSameOriginRequest`；同日确认，不增加计数。验证：在实际服务地址用浏览器会话调用一次变更接口，而不是只用 Bearer 或 mock。证据：[管理入口](src/lib/sandboxes/mcp-management.ts)、[OAuth 集成回归](tests/integration/sandbox-mcp-oauth.test.ts)。
- **频道消息 ID 补充（2026-11-05，用户报告 Discord 无法回应）**：线上 Discord 频道每条普通消息都回复“本次执行未能完成”，日志只有 `Channel execution was rejected.`，且该连接从未创建会话。原因是 Discord、Telegram、Slack 适配器发出的入站事件缺少 `messageId`，`runLoadedAgentMessage` 按原生去重要求返回 400；频道集成测试直接构造带 `messageId` 的请求并 mock 了 `channel-runtime`，绕过了适配器。三个适配器改为携带平台消息 ID（Discord 消息/交互 ID、Telegram `message_id`、Slack `ts`／斜杠命令 envelope），拒绝日志附带状态码与固定错误文本。下次新增或修改频道适配器，须从适配器入站处理（[消息 ID 回归](tests/unit/channel-adapter-message-ids.test.ts)，修复前三项失败）驱动到 `runAgentChannelMessage` 的接纳条件，不能只用手工构造的请求体验收。
- **确认日期**：2026-11-01；2026-11-05（用户报告）。

### TP-L015：嵌套浮层的 Escape 必须止于当前层

**规则**：下拉框通过 Portal 出现在弹窗中时，当前浮层处理 Escape 后必须停止事件冒泡，并恢复触发按钮焦点；不能只调用 `preventDefault()`，也不能只验证浮层从 DOM 消失。

- **错误与原因**：全站下拉重做后的 390px 浏览器验收发现，模型搜索输入按 Escape 会连同智能体创建弹窗一起关闭；旧处理仅阻止默认行为，按键继续到达外层弹窗的全局监听。即时检查还可能把正在退出的弹窗误判为仍然打开。
- **下次怎么验证**：实际打开创建弹窗及模型下拉，按 Escape 后等待焦点返回模型按钮，确认下拉关闭而创建表单仍可操作；同时验证搜索、方向键及 Enter 选择。检查浮层内其他可聚焦控件的 Escape，而不只检查搜索输入。
- **证据**：[模型选择器的根级按键处理](src/components/dashboard/models/ModelPicker.tsx)。本次真实移动浏览器已确认 Escape 后按钮重新获得焦点、创建表单保留，并通过搜索与键盘选择更新未提交的模型字段。
- **侧栏补充（2026-11-05）**：资源菜单通过 Portal 冒泡的 Escape 会到达移动侧栏的关闭处理；菜单关闭后的无条件异步 focus 还可能抢走新确认弹窗焦点并滚回原行。菜单边界消费 Escape，仅在菜单自身持有焦点时同步恢复原行且 `preventScroll`。390px 实测菜单关闭后侧栏和分组仍展开。依据：[资源菜单事件与焦点边界](src/components/agents/ai-sidebar.tsx)。
- **确认日期**：2026-11-01。

### TP-L016：不同日志页签不能复用上一种数据的组件状态

**规则**：同一个客户端组件按页签渲染不同数据结构时，组件身份必须包含日志类型；涉及工作区切换时同时包含工作区身份。不能依赖 `useEffect` 在渲染后清空旧结果，也不能给必需字段加空值兜底掩盖类型混用。

- **错误与原因**：用户报告 A2A 日志页报错。浏览器实测从已有 MCP 记录的页签切到 A2A，`LogExplorer` 仍持有 MCP 列表，`A2ATaskTable` 读取不存在的 `taskId` 并调用 `slice`，触发页面错误边界。直接打开 A2A 页正常；此前逐页直达验证遗漏了真实客户端切换。
- **下次怎么验证**：使用真实非空数据，点击 MCP、智能体工具、内部调用、A2A 页签往返，等待列表加载完成并检查记录类型及浏览器异常；不能只用整页导航验证。管理后台也使用相同查看器，应检查两个入口。
- **证据**：[工作区查看器身份](src/app/app/[workspace]/observability/page.tsx)、[管理后台查看器身份](src/app/admin/logs/page.tsx)、[旧数据读取处](src/components/observability/A2ATaskTable.tsx)。本次浏览器已复现修复前的 `Cannot read properties of undefined (reading 'slice')`，修复后工作区四类页签往返成功，A2A 方向筛选正常提交。
- **确认日期**：2026-11-01（用户报告）。

### TP-L017：沙箱工具目录不能走部署目录持久化

**规则**：列出沙箱运行时（`source=sandbox`）工具时，使用 `listMcpTools(..., { persistCatalog: false })`；沙箱目录是固定运行时代码，不写入部署配置。工具发现要经真实运行中的沙箱和实际 HTTP 入口验证，不能只看 mock。

- **错误与原因**：`persistDeploymentMcpToolCatalog` 对 `source=sandbox` 直接返回空数组，`listMcpTools` 默认走持久化，导致外挂沙箱运行时入口和 MCP 导出网关列出零个工具，但 `tools/call` 照常可用。mock 单元测试全部通过；真实会话中模型看不到工具，转而用 curl 直接调用运行时入口。
- **下次怎么验证**：启动一个真实 Docker 沙箱，用会话运行时令牌请求 `/api/v1/agent-runtime/sandboxes/{id}/rpc` 的 `tools/list`，核对按访问级别返回的工具名；再跑一轮真实会话，确认日志 `sandbox.tool` 记录了外挂沙箱的 `deploymentId`。
- **证据**：[共享分发](src/lib/sandboxes/tool-dispatch.ts)、[目录持久化](src/lib/process/mcp-tool-catalog-store.ts)、[运行时入口](src/app/api/v1/agent-runtime/sandboxes/[sandboxId]/rpc/route.ts)。2026-11-01 实测修复前 `tools/list` 为空、`tools/call` 成功，修复后完整权限返回 8 个工具、只读返回 4 个且 `shell_exec` 被拒。
- **确认日期**：2026-11-01。

### TP-L018：澄清选项要按用户看到的操作描述，推荐项要贴合原话

**规则**：向用户确认需求时，选项写成用户在界面上会做什么（如“在界面填写服务器地址和私钥”），不要只用内部机制名（如“管理员授权目标”）；推荐项应贴合用户原话，而不是改动最小或现有实现。

- **错误与原因**：用户要求“沙箱可以 ssh”，我把“沿用管理员授权的 SSH 目标（`TOOLPLANE_SSH_TARGETS_FILE`）”列为推荐项，用户按推荐选择后才发现本意是“有 SSH 服务器就直接在界面添加”，导致创建入口、凭据存储、运行时和文档返工。
- **下次怎么验证**：发出澄清前，逐项检查选项描述能否被不了解代码的用户读懂，并说明各选项下用户实际怎么操作；推荐理由不能只是“改动小/安全面小”，要与原话逐字对照。
- **证据**：[SSH 服务器入口](src/lib/sandboxes/ssh-management.ts)、[凭据与网络策略](src/lib/sandboxes/ssh-servers.ts)、[网络策略回归](tests/integration/ssh-server-policy.test.ts)。
- **确认日期**：2026-11-01（用户纠正）。

### TP-L019：JSONB 幂等校验不能依赖对象键顺序

**规则**：比较数据库往返后的结构化请求时，按结构和值比较；数组顺序保留，对象键顺序不能作为请求身份。必须在真实 Postgres 上覆盖重复请求和同 ID 修改内容两种情况。

- **错误与原因**：原生 Pi UI 用 `JSON.stringify` 比较持久请求与重发请求，Postgres JSONB 重排对象键后，相同 dialog 被误判为 ID 复用。`a2a-local.test.ts` 的取消后重发回归实际失败；改为 `isDeepStrictEqual` 后通过，修改标题仍被拒绝。
- **下次怎么验证**：运行 `native Pi UI projections` 集成组，覆盖写库、读取、原请求重发返回取消，以及同 ID 改内容拒绝；不能用保持插入顺序的内存 mock 代替。
- **证据**：[原生 UI 投影](src/lib/agents/execution/native-ui.ts)、[数据库边界回归](tests/integration/a2a-local.test.ts)。
- **确认日期**：2026-11-02。

### TP-L020：原生运行时接入不应建立第二套资源配置入口

**规则**：普通创建保持 Pi 优先，接入运行时时复用平台已有 Skill、MCP、插件和平台 Agent 的资源管理、绑定和授权；不把本机配置上传或独立子定义管理作为用户必经入口。用户明确要求可选迁移时，导入只负责转换到这些既有资源及固定修订，不另建一套长期资源库，也不将 OMP 专属语义静默改成 Pi。

- **错误与原因**：OMP 接入增加了“OMP 配置”导入页与创建/发布导入链路，将用户要求的直接对接平台资源错误实现为另一套配置迁移入口；用户明确纠正。
- **同日子智能体纠正**：用户要求恢复勾选平台已有 Agent；此前将子智能体替换为独立定义/版本管理，是同一类错误：把运行时内部机制误当作平台产品模型。随后用户明确选择两种互斥模式：平台 Agent 绑定沿用本地 A2A 与子 Agent 自身授权；OMP 原生模式按任务动态生成会话内角色，不恢复手工定义库。不能将平台 Agent 复制成 OMP 进程内定义。
- **下次怎么验证**：从普通创建和 Agent 设置实际选择平台技能、MCP、插件，确认新会话使用绑定的冻结资源；按最新用户决定验证原生子任务与平台委派可共存且原生无需预注册定义，旧会话不受草稿切换影响。可选导入另验导出、兼容性预览、明确排除、MCP 检查授权及最终确认；必须证明所选资源真正加载并执行，不能只证明配置可解析或 Agent 已创建。
- **证据**：[创建界面](src/components/dashboard/agents/AgentsBrowser.tsx)、[设置界面](src/components/dashboard/agents/AgentSettingsForm.tsx)、[运行时资源适配](src/lib/agents/sandbox-runtime.ts)。此前移除独立配置导入产品入口，保留内部历史快照与追加指令编辑。
- **当时验证**：OMP 创建流程直接显示平台 MCP/技能选择；桌面和移动端高级设置均无独立配置入口，插件勾选可用；当时删除的导入/预览 API 实际返回 404。资源授权与固定历史回归共 48 项通过。这不是禁止后续明确请求的可选迁移入口。
- **2026-11-02 后续（用户决定）**：用户在评审子智能体体验后明确放开互斥，平台 Agent 与 OMP 原生子任务可同时启用；仍不恢复手工定义库，也不把平台 Agent 复制成 OMP 进程内定义。修订字段 `subagentMode: "native"` 现表示启用原生子任务。依据：[子智能体设置](src/lib/agents/platform-subagents.ts)、[修订约束](src/lib/agents/revision-types.ts)、[约束迁移](prisma/migrations/20261102040000_agent_subagent_modes_coexist/migration.sql)。
- **2026-11-03 后续（用户决定）**：用户要求保留 Pi 为主，同时支持导入已有 OMP 配置、技能、MCP 和插件。普通创建无需本机配置；可选导入默认保留 OMP，迁移 Pi 必须显式选择并暴露不兼容项。模型和凭据映射到平台授权资源，原生角色作为私有包内容，不创建另一套平台子定义库。
- **2026-11-05 后续（用户决定）**：用户明确要求退役 OMP；可执行运行时收敛为 Pi，OMP 历史只读，配置导入仅迁往 Pi。保留历史身份与固定快照，不将原生 task、角色模型、hook 或 eval 静默解释为 Pi 能力；不兼容项须明确处理。此前“导入默认保留 OMP”和双原生执行支持不再适用。
- **同日验收补充**：执行 API 已拒绝 OMP，但 Work 侧栏仍用“可展示历史”的运行时集合计算 `supportsWork`，误显示“新建工作”和“尚未配置”。可展示历史不等于可执行；实际页面须同时检查历史消息、侧栏创建入口和设置提示，不能只验证主输入框及 HTTP 410。修正位于 [Work 页面](src/app/app/[workspace]/work/page.tsx)。
- **同日导出实测补充**：真实本机目录中的 AppleDouble 元数据和 `config.yml.backup-20261003` 被误列为阻塞项；应不读取这些私有非执行状态、报告警告，而不是阻止有效配置迁移。无法打包的原生资源仍保留可明确排除的阻塞条目，不能让 issue 引用的资源在界面上消失。依据：[离线导出器](scripts/export-omp-config.mjs)、[导出边界回归](tests/unit/export-omp-config.test.ts)。
- **失效说明（2026-11-17，用户决定）**：用户要求取消「从 OMP 导入」。导入界面、`/api/v1/workspaces/[slug]/agents/import`（含 preview）、`omp-import.ts`、导出脚本及其测试已删除，上文导入相关路径只作历史证据；关于“可选迁移”的规则部分不再适用，复用平台既有资源、不另建配置入口的规则仍然适用。
- **约束层（结构）**：执行、创建、实时能力使用 [`ExecutableAgentRuntimeKind`](src/lib/agents/runtime-kind.ts)，历史类型只用于读取和展示。
- **确认日期**：2026-11-02、2026-11-03（用户纠正及真实导出）。

### TP-L021：多阶段审核表单不能让 React 自动重置选择器

**规则**：保存草稿后还需审核、应用的受控表单，沿用显式 `onSubmit`、`preventDefault()` 与 `new FormData()` 的提交方式，避免 React 19 的函数 `action` 完成后自动重置表单，触发第三方选择器的 reset 回调。

- **错误与原因**：双模式子智能体在实际 `:3000` 页面保存原生并发 2、深度 1 后，PUT 已正确持久化，界面却回退到深度 3、重新标脏且审核区消失。React 自动 reset 触发 Radix Select 的初始值回调；该回调不检查 `defaultPrevented`，仅拦截 `onReset` 不能解决。
- **下次怎么验证**：实际改动非默认下拉值，跨页签返回后保存，等待权限审核出现并确认选择值未回退、未重新标脏；点击应用后重开页面核对已应用修订，再验证取消不落库。不能把 HTTP 200 或数据库草稿正确当成整个设置流程成功。
- **证据**：[Agent 设置表单](src/components/dashboard/agents/AgentSettingsForm.tsx)、[共享 FormSelect](src/components/ui/FormSelect.tsx)；复用既有 AssistantEditor 的显式提交流程，不修改 vendored Radix 源码。
- **快照传输补充（2026-11-05，真实保存验收）**：Office 技能的 XML 附件以 U+FEFF 开头，Prepare 的正确摘要跨 Flight 后对应内容少一个字符，发布抛出 `AGENT_SKILL_CHECKSUM_MISMATCH`；纯 JSON／数据库回归均未触发。审核 action 返回完整 `configJson`，客户端解析后继续现有审核与 CAS 提交，不放宽校验或改写原始内容。真实生产页面保留五个技能完成保存，发布 v7；下次验收须包含带 BOM 的长附件并完成浏览器 Prepare → Apply 往返，不能只验证捕获函数或普通短文本。
- **插件来源补充（2026-11-05，用户报告）**：新增私有来源失败时，React Action 正常返回错误状态仍触发 reset，文本和 PAT 被清空；只在冒泡阶段 `preventDefault()` 后，Radix 原生监听仍把“私有”改回“公开”。`PluginActionForm` 在失败的 reset 捕获阶段同时阻止默认行为和传播，成功仍允许重置。隔离数据库上的真实页面已验证仓库格式拒绝、GitHub 拒绝 PAT 后全部输入保留，以及真实公开来源注册成功后表单清空并可读回记录；原生产失败输入已丢失，不能把格式错误推测为已确认的 PAT 权限问题。下次必须检查实际提交的可见性、失败后 PAT 是否保留，以及成功重置，不只检查错误文案。依据：[插件表单](src/components/dashboard/plugins/PluginForms.tsx)、[来源校验](src/lib/plugins/sources.ts)。
- **确认日期**：2026-11-02（真实浏览器验收）。

### TP-L022：A2A 错误不能用子类携带内部原因

**规则**：需要给 `@a2a-js/sdk` 错误附加仅供内部界面使用的原因时，保留原错误类实例（如用 `WeakMap` 关联原因），不要派生子类。SDK 的 `toJsonRpcError` 按 `error.name` 查表，子类会把 `TASK_NOT_FOUND` 变成内部错误。

- **错误与原因**：为子智能体就绪原因新增 `TaskNotFoundError` 子类后，`a2a-local` 全部通过，但入站关闭时真实 A2A 路由返回 `Internal A2A service error`，而不是 `-32001` 任务不存在；只有走 SDK HTTP 封装的 `pi-agent-communication` 用例发现。
- **下次怎么验证**：改动 A2A 错误类型后，运行经过真实 A2A HTTP 路由的 `tests/integration/pi-agent-communication.test.ts` 外部 SDK 边界组，核对 envelope code，而不只看 `instanceof`。
- **证据**：[就绪原因](src/lib/a2a/local-policy.ts)、[外部 SDK 边界回归](tests/integration/pi-agent-communication.test.ts)。
- **确认日期**：2026-11-02。

### TP-L023：委派验收必须检查产物与实际产品入口

**规则**：真实委派验收同时核对父调用、独立子执行、有效产物及用户实际使用的入口；任务终态和替代 API 成功不能代替产品验收。

- **证据**：2026-11-03 Pi 父 Agent 等待约 31 秒收到 OMP 子任务完成，浏览器显示活动，但文本产物为空；Work coordinator 使用独立沙箱路径，未接入 `/chat` 的平台委派任务身份与工具。
- **下次怎么验证**：断言子任务返回预定内容，父任务实际使用该内容；分别从 `/chat` 和 Work 入口验证，不将其视为同一执行链路。原生与平台共存需在同一真实父会话中分别完成有效任务。
- **同日工具发现补充**：修复流编码后，OMP 已完成原生子任务，却按平台说明中的原始标签调用 `tool.pi_a2a_peers`，报 `Unknown tool from js runtime`；实际注册名为 `mcp__s1_t1__pi_a2a_peers`。宿主现将本轮已授权 host MCP 工具的 label→callName 映射和异步 JS 调用方式注入父会话，不向原生子代理注入父级委派映射；这些运行时 ID 是内部适配产物，不要求用户配置。固定 18.14.0＋真实 Qwen 的隔离诊断确认映射到达模型，模型使用 `await tool.mcp__s1_t1__pi_a2a_peers(...)`，真实宿主桥执行本地诊断工具并返回 `HOST_PEERS_OK`。依据：[宿主](scripts/omp-session.mjs)、[父会话可信策略](scripts/omp-policy.mjs)；仍需主控完成真实平台子 Agent 回传验收。
- **生产迁移补充（2026-11-04）**：用户要求全部 Agent 迁入 Pi 后正常使用；17 个新记录与修订不能证明这一点。逐个真实执行暴露旧模型返回 404／503、供应商凭据返回 401、业务 MCP 超时，以及 RouterOS MCP 的 `uvx` 向只读 `/root/.local/share/uv/tools` 写入失败。修复须保留原绑定与凭据作用域，使用同工作区已实测的模型，并给 uv 显式配置可写的工具目录；验收从原生 JSONL 核对 `bash` 调用和成功结果，不能只匹配回复中的验收字符串。外部凭据或服务不可用时明确阻塞，不以移除依赖冒充迁移完成。用户明确允许暂不绑定故障 MCP、不恢复指定 Agent 时，按授权范围交付并列明排除项，不把范围收窄包装成原功能恢复。依据：[运行手册](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/RUNTIME_OPERATIONS)、`LogEvent` 的实际 MCP stderr 与迁移会话原生记录。
- **日志详情补充（2026-11-04，用户反馈）**：迁移后原生执行验收通过，但线上「智同事-小薪」最新任务的账本已有输入、产物和 4 条事件，真实详情 API 仍返回 HTTP 200、空消息和空产物。列表与状态已读统一任务账本，详情却只从旧 `LogEvent`／`LogDetail` 提取正文，形成同一执行链路的投影缺口。下次入口或调度切换须用无旧协议日志的真实任务打开用户详情页，核对消息、有效产物、来源和完整内容，并检查工作区隔离、脱敏及正文查看审计；任务完成和原生工具成功不能代替可观测性验收。依据：[A2A 详情聚合](src/lib/observability/views/a2a-tasks.ts)、[日志集成回归](tests/integration/a2a-logging.test.ts)。
- **详情验收补充（同日）**：真实账本副本暴露 `ROLE_USER`／`ROLE_AGENT` 未归一化，导致接口已有消息但详情无法按用户／智能体角色展示。已按现有视图契约映射为 `user`／`agent`，回归同时断言角色和完整正文；生产构建的工作区与管理员详情页均显示原输入和产物，API 与原账本逐字一致。隔离大载荷验收确认 91,033 字节输入、117,035 字节结果、251 个产物块和 1,005 条事件到达真实页面；导出检查 6,005 条日志与 1,005 条审计，跨页无重复或遗漏。
- **CI 验收补充（同日）**：相同日志回归在本地隔离库通过，但 CI 从迁移建立的数据库拒绝原生上下文 fixture：缺少 `targetBinding`，且跨工作区样本没有对应的 Agent，违反 `A2AContext_target_shape`。fixture 必须创建归属正确的 Agent 并填写完整目标身份；不能删掉测试、放宽数据库约束或仅凭本地库通过宣称 CI 可用。数据库边界回归须至少在迁移建立的独立库运行一次。

### TP-L024：模型流代理必须自己协商压缩编码

**规则**：代理使用 Node fetch 读取上游响应时，不能照搬沙箱客户端的 `Accept-Encoding`；流式模型请求显式使用 `identity`，下游移除编码头时必须保证输出确为解码后的 SSE 字节。

- **错误与原因**：2026-11-03 固定 OMP 18.14.0 的 Bun 客户端声明 `gzip, deflate, br, zstd`，代理原样转发，上游选择 zstd；Node fetch 仍返回压缩字节，代理却删除 `Content-Encoding`，OMP 把二进制当成 SSE，原生／平台模式均以零用量和空文本完成，历史只剩 user 与 `discarded-entry-branch`。Pi 的客户端协商未触发这个编码差异，不能以同模型 Pi 成功排除代理问题。
- **根因证据**：真实 Qwen 与固定二进制的隔离探针中，旧协商产生 12 个 HTTP 200、每个响应 `Content-Encoding: zstd` 且可解析 SSE 帧为 0，最终文本为空。改为 `identity` 后平台模式和升级后的原生模式均返回 `OMP_PROBE_OK`，分别记录 252/49 与 411/27 输入／输出 tokens；同修订的模式／策略变化仍被拒，换修订后两种升级均能继续原生历史。未记录凭据或私人会话内容。
- **下次怎么验证**：使用会返回 zstd 的真实 HTTP 上游检查压缩协商与完整 SSE 内容，再以固定运行时二进制验证非空文本和用量；不能只断言 HTTP 200、任务终态或 fetch mock 的请求头。依据：[模型代理](src/app/api/v1/agent-runtime/model/[providerId]/[[...path]]/route.ts)、[真实 HTTP 编码回归](tests/unit/agent-runtime-proxy.test.ts)。本次未运行测试，由主控统一验收。
- **确认日期**：2026-11-03。

### TP-L025：RPC 宿主工具不能占用原生 MCP 管理器的命名空间

**规则**：跨运行时复用工具工厂时，复用调用与授权逻辑，不复用另一运行时保留的注册名；工具发现、权限来源及文件工具的选择枚举必须使用同一套当前运行时名称。

- **错误与原因**：OMP 18.14.0 的 `SessionTools.#applyMCPToolRefresh` 会删除所有 `mcp__` 工具，再恢复原生管理器及 extension 所属工具，不会恢复 RPC host 所属工具。把 Pi 工厂的 `mcp__sN_tN__…` 直接交给 `set_host_tools`，刷新后连完整注册表中也找不到它，`eval` 因而报 `Unknown tool from js runtime`。原生子代理单独完成不会清空父工具，不能把此问题误修成取消子代理工具隔离或重绑定 API。
- **根因证据**：固定真实 18.14.0 二进制的隔离诊断先完成原生 `CalcProbe`，再显式调用该父会话真实的 `refreshMCPTools([])`：旧名从父级 active/all 工具表同时消失，后续 JS 调用失败，宿主回调未执行。OMP 边界统一改用更短的 `tp__sN_tN__…` 后，同一刷新和调用仍保留父工具，真实 RPC host 桥回调执行并返回 `HOST_PEERS_OK`；子代理仍只有获准的 `wait`／`eval`，未得到父级平台工具。诊断使用受控本地模型响应及无凭据宿主回调，不冒充真实平台子 Agent 的端到端验收。
- **下次怎么验证**：原生子执行后显式触发一次真实 MCP catalog refresh，再以公布的宿主名称从 `eval` 调用平台工具；同时检查 `mcp_result_to_file` 仅公布当前名称、仍走原工具授权及完整文件落盘路径。Pi catalog 保持原名，不能靠每步重注册、兼容别名或放宽权限掩盖所有权冲突。依据：[OMP 宿主适配](scripts/omp-session.mjs)；真实 `/chat` 与 Work 双模式平台回传仍由主控验收。
- **确认日期**：2026-11-03。

### TP-L026：共享沙箱迁移须覆盖身份约束和真实原生历史格式

**规则**：将物理沙箱从会话级改为 Agent 级时，逐项检查以 sandboxId 为唯一键或查询身份的会话附属表；工作目录、修订、包快照及授权仍按 Conversation／Context 绑定。原生历史迁移使用真实运行时产生的格式，不能仅用手写 session 首行样本证明可恢复。

- **错误与原因**：2026-11-03 真实旧 Pi 会话已切到共享容器，但 `PiSessionPackageSet` 仍绑定旧 sandboxId，执行在模型调用前被拒；旧唯一约束也不允许两个会话保存独立快照。OMP 真实 JSONL 首行是 `title`，第二行才是 `session`，只接受 session 首行的迁移器拒绝父会话和子任务历史。
- **修复与证据**：插件快照改为多对一沙箱关系、按会话查询并在迁移事务内移动映射；补充迁移修复已切换记录。原生路径迁移保留 title 前导字节和消息正文，仅修改路由头。真实 Pi／OMP 旧 Work 均恢复并完成 `bash pwd` 与导入扩展调用；同一 Agent 的新旧会话共用容器而保持不同目录，两个新会话分别返回 42、60。插件版本固定、负向授权及两种 JSONL 格式回归已通过。
- **下次怎么验证**：以含已固定插件及 OMP 原生子任务的真实旧会话迁移；随后为同一 Agent 新建第二会话，检查独立包版本、历史恢复、共享安装复用及文件入口作用域。不能只验新建空会话或成功构建。依据：[迁移事务](src/lib/agents/conversation-sandbox.ts)、[会话包身份](src/lib/agents/pi-session-packages.ts)、[原生路径迁移](scripts/native-session-paths.mjs)。

### TP-L027：完成通知以实时轮次结束事件为准

**规则**：REST 状态可先于 SSE 结束事件变为终态，不能因页面刷新得到 idle 就提前销毁实时订阅。通知只认可同一 startedAt 的实时 active → done；连续轮次、历史回放和重连必须分别验证。

- **错误与原因**：2026-11-03 完成通知验收发现终态刷新与 SSE done 的时序竞争；连续轮次还可能读到上一轮缓存快照。已调整订阅释放与事件快照选择，并保留轮次身份判定。
- **证据与验证**：真实 Pi Work 连续执行 bash 后，浏览器主执行环境捕获同一 startedAt 的 active snapshot、done 和原生 Notification 投递；双标签只记录一次投递。自动化探针必须与应用处于同一执行环境，本次普通 evaluate 中的全局覆盖未观测到应用构造器，改用 CDP 主环境后获得真实记录，不能据空探针断言产品故障。
- **下次怎么验证**：在已完成的真实会话中继续一轮，切到后台，核对 SSE 轮次身份和实际通知调用；覆盖多标签、重连及回放不重复。依据：[订阅生命周期](src/components/dashboard/work/WorkspaceWork.tsx)、[轮次判定](src/components/dashboard/work/completion-transition.ts)、[通知投递](src/components/dashboard/work/useWorkCompletionNotification.tsx)、[事件接口](src/app/api/v1/work-sessions/[workSessionId]/events/route.ts)。

### TP-L028：插件说明必须同时检查制品与展示入口

**规则**：插件详情应展示所选不可变版本中的 README；不能以资源路径清单替代说明，也不能从浮动分支补读后冒充该版本内容。缺少 README 时明确说明，不伪造作者文档。

- **证据**：2026-11-03 用户指出插件详情没有 README。指定的 `omp-import-agents` 版本实际只有 `package.json` 和 `import-calc.md`，页面也没有文档展示区。现已增加介绍／资源／配置分区，并将 README 纳入官方模板校验；官方 OCR 插件补文档同时递增版本，不改写旧发布。
- **下次怎么验证**：分别用含 README 和不含 README 的真实发布检查详情页，切换版本、资源及配置页；在手机宽度检查文档与搜索栏，不能只看构建通过。本次 390px 验收同时发现筛选器挤窄搜索框，已改为手机端搜索独占一行。依据：[插件详情](src/app/app/[workspace]/plugins/[listingId]/page.tsx)、[安全文档渲染](src/components/dashboard/plugins/PluginReadme.tsx)。
- **同次链接验收补充**：官方 README 已正常显示，但 `skills/ocrplane-cli/SKILL.md` 这类不带 `./` 的相对链接在 `rehype-harden` 阶段先变成 blocked，后续 `urlTransform` 无法恢复。为净化器提供固定提交的文档基准 URL，仍保留原 HTML sanitize 和协议限制；回归同时检查链接、图片的提交固定及 script／iframe／活动 URL 被拒绝。依据：[README 回归](tests/unit/plugin-readme.test.tsx)。
- **连续历史补充（2026-11-04，用户纠正）**：初版更新日志只展示所选版本，用户要求向下连续阅读历史。更新日志应按新到旧连续排列，版本导航只负责定位，不应把它当成 README 的单版本预览。下次使用多个长版本说明实际滚到最旧版本并检查移动端；本次以真实页面组件和 12 个版本的受控数据完成桌面、390px 浏览器滚动验收，数据来源为临时 fixture，未冒充线上端到端验证。

### TP-L029：消息组件接入须验证实际复制与生产 CSP

**规则**：消息展示更换为现成 UI 组件后，仍须实际点击正文、代码和工具结果的复制入口，检查剪贴板内容及权限拒绝回退；在生产 CSP 下检查代码高亮，不能只以按钮出现和构建通过判定可用。

- **证据（2026-11-03）**：助手输出验收时，正文已有复制回退，但新接入工具和代码块组件直接调用 Clipboard API，浏览器报 `Write permission denied`；代码高亮默认 WebAssembly 引擎被现有 `script-src` 拦截。工具输入标签还因误用 `console.work` 而显示词典键名。
- **修复与下次检查**：代码块和工具结果复用 [CopyButton](src/components/dashboard/CopyButton.tsx)，[高亮器](src/components/agents/agent-code.tsx) 使用 JavaScript 正则引擎，不放宽 CSP；工具标签复用 `console.agents`。用真实联网工具结果与 Markdown 代码块检查折叠、解包、复制原文、翻译及控制台错误，并分别验证创建和切换分支入口。
- **验收补充**：点击后等待“已复制”，再读取原生 `navigator.clipboard.readText()`；本次浏览器工具的剪贴板 shim 曾返回旧哨兵值，而原生 API 已读到 `const ready = true;`。选择器须限定代码块，不能以 `button.absolute` 误点侧栏折叠把手；翻译命名空间以实际词典路径为准，复制词条位于 `common.copy`。
- **发送生命周期补充（2026-11-04，用户纠正）**：用户指出已发送内容仍留在输入框，执行进度、复制按钮和模型位置没有真正对齐智能体。根因是 `await chat.sendMessage()` 等待整段执行流结束后才清空输入，期间输入的下一条草稿还会被结尾清空。提交时须先冻结本次内容并清空编辑器，结束时不能再覆盖新草稿；等待首个模型事件时也须有执行进度。复用智能体的 `ConversationActivity`、`StreamingResponse`、消息头元数据和 `MessageFooter`，而非只仿造按钮外观。回归在受控未结束的流中检查立即清空，并在完成后检查下一条草稿仍在；现已纳入 `tests/unit/workspace-assistant-chat.test.tsx`。
- **真实刷新补充（同日验收）**：真实模型流结束后，分支的 `activeMessageId` 改变了 `AssistantConversation` 的 React key，父组件刷新导致重挂载，仍清空执行期间写下的草稿。未发送文本须按会话保存在父层；回归须在完成回调触发重挂载后重新查找输入框，不能只断言已脱离 DOM 的旧元素。依据：`WorkspaceAssistantChat.tsx` 的会话 key 与 `tests/unit/workspace-assistant-chat.test.tsx` 的完成后草稿回归。
- **执行阶段补充（2026-11-04）**：会话已接纳、连接已建立或收到流 start 都不能证明模型已生成内容。分别追踪排队、准备、真实 provider 请求、首个内容与工具执行；工具后再次请求模型时回到等待阶段。使用真实 Pi／OMP `bash` 回合及助手会话观察阶段切换，并在 OMP 工具运行中刷新验证快照恢复；助手持久化回归暂停首个模型输出，检查等待阶段、游标重放及历史不受污染。依据：`src/lib/agents/execution-stages.ts`、`src/lib/chat/execution-stage.ts`、`tests/integration/chat-background.test.ts`。
- **准备耗时补充（2026-11-04，用户反馈）**：真实热会话暴露逐文件 tracked Docker exec 的固定开销；宿主脚本批量写入后，Pi／OMP 的准备等待下降，但不能省略每轮可信源码覆盖和完整性校验。性能比较须分开冷启动、热轮次与远程发现耗时；本次助手远程 `tools/list` 从约 0.4 秒波动到 1.4 秒，不能把总准备时间变化全部归因于本地并发修改。验收同时执行真实原生工具，不能只观察阶段标签。
- **创建就绪补充（2026-11-04，用户纠正）**：用户向已创建的 OMP Agent 只发“你好”，首轮沙箱仍在下载 276,244,656 字节二进制，文件写入持续约 539 秒。创建／发布必须在数据库事务外先完成固定运行时制品准备；聊天仅从已校验的服务端缓存本地分发，并在沙箱离线校验，不能把首次网络安装藏在“准备中”。失败回归检查 Agent、沙箱及 Deployment 未残留；验收须使用刚创建 Agent 自己的全新沙箱执行真实原生工具，再检查第二轮二进制未被重写，不能把已有 Agent 热会话或提示词中的哨兵文字当成功结果。依据：`src/lib/agents/omp-runtime.ts`、`scripts/omp-install.mjs`、`tests/integration/agents-mutations.test.ts`。
- **Pi 冷安装补充（同日实测）**：不能用已有 SDK 的热沙箱证明离线安装正常。全新沙箱暴露合法主目录别名被缓存路径检查拒绝，以及 `FileHandle.createWriteStream({ autoClose: false })` 的流结束后 `FileHandle.close()` 未收尾；流改用显式 fd，主目录先取 canonical path。验收从固定镜像真实导出制品，在禁网、只读根容器完成离线安装并执行版本检查，再由新建 Pi Agent 实际完成首次和第二轮 `bash`，从原生 JSONL 核对成功的 toolResult。测量分开记录：本次 Pi 首轮准备 25.51 秒、热轮 1.35 秒，OMP 热轮 3.80 秒；不能把共享缓存就绪称为首轮无等待，或把供应商 503 算成本地安装耗时。依据：`src/lib/agents/pi-runtime.ts`、`scripts/pi-sdk-install.mjs`、真实 Work 与原生会话记录。
- **2026-11-05 冷准备优化（用户再次反馈慢）**：固定 SDK 的 14,106 个文件、约 119 MB 在独立禁网容器中安装需 10.05 秒；逐文件流式复制再逐文件流式校验重复创建大量 stream。专用安装进程改用 256 KiB 复用缓冲区做文件复制与摘要，保留归档摘要、路径／链接验证及安装后完整校验，同一制品安装降到 3.22 秒。全新 Pi Agent 真实首轮准备 11.05 秒，闲置后会话重启 2.60 秒、紧接热轮 0.99 秒，三轮均有成功原生 bash 结果。下次须单独测量离线安装与端到端阶段；不能把安装提速比例当成整个首轮比例，也不能把仍需沙箱启动、资源加载和远程发现的首轮称为零准备。依据：`scripts/pi-sdk-install.mjs`、Work `cmw36flzj004h9mmqlccxj02j`。
- **2026-12-03 首轮宿主冷启动（用户再次反馈 10030 首轮约 10 秒）**：上一轮优化未按阶段拆分首轮耗时。按 `data-work-timing` 阶段时间戳和 Docker events 拆分后，Work 预热已把沙箱接纳压到约 0.3 秒（未预热约 4 秒：卷初始化辅助容器 0.8 秒、gVisor 启动 0.6 秒、环境同步和 DNS 探测 0.9 秒），剩余主耗时在 Pi 宿主冷启动：同一沙箱杀掉驻留宿主后，准备完成到 `model_request` 从 0.66 秒升到 4.19 秒；其中 gVisor 内导入 SDK 1,715 个模块需 2.0–2.9 秒（runc 0.85 秒），5,149 次模块解析占约 1.6 秒，Node 编译缓存无效。改为 Work 预热沙箱就绪后启动 standby broker，预先导入 SDK，首轮 job 再把该进程交接为宿主；真实 gVisor 回放中，冷启动到 `model_request` 为 2.5–3.0 秒，standby 提前 6 秒就绪时为 0.61 秒，只提前 1 秒时为 1.92 秒。约束层：结构（standby 只接受同一 broker 摘要和同 statePath 的首个 job，cwd、node 参数不一致时回退普通启动）＋检查 [`native-runtime-session.test.ts`](tests/integration/native-runtime-session.test.ts) 的 standby 用例。下次性能问题先取阶段时间戳和容器事件，再选优化点；模型首字延迟（本次 2–4 秒）属于供应商，不计入本地准备。依据：`scripts/native-runtime-session.mjs`、`src/lib/agents/sandbox-runtime/pi-exec.ts`、`src/app/api/v1/work-sessions/prewarm/route.ts`。
- **2026-12-05 会话 MCP 发现（用户反馈 10030 Work 开头准备很长）**：按 `runtime.state`／`mcp.rpc` 时间戳拆分，`routeros-mcp` 会话容器启动 2.9–4.7 秒后，每次 `tools/list` 还要 2.24–2.31 秒（72 小时内 6 次）。原因是发现时带了 `callbackContext`，请求走桥接的 `/session`，每次在容器里另起一个 MCP 进程，单是导入 Python `mcp` SDK 就要 1.3–2.3 秒；进程内工具目录缓存又只在服务未启动时使用，部署重启后也会丢失。现在发现改走已初始化的主进程，目录按定义、镜像、运行时文件、凭据和放置位置的 MAC 持久化到 `McpSessionToolCatalog`，服务启动中也直接返回，工具调用前同样复用。Work 的会话 MCP 以 A2A context 区分，而 context 在提交时才创建，所以预热只覆盖沙箱和 Pi 宿主；输入框一打开就预热。约束层：结构（[`session-mcp-tool-catalog.ts`](src/lib/process/session-mcp-tool-catalog.ts) 是唯一的缓存入口，凭据只进 MAC）＋检查 [`session-mcp-lifecycle-catalog.test.ts`](tests/unit/session-mcp-lifecycle-catalog.test.ts) 要求发现走主进程、调用走会话。下次先看 `mcp.rpc` 的 `tools/list` 耗时，不要把 MCP 进程启动算成模型或沙箱耗时。
- **2026-12-06 远端 MCP 与过期预热（用户反馈“准备时间还是很长”）**：上一轮只按一个使用会话容器 MCP 的 Agent 验收，没有统计其他 Agent 用的 MCP 类型。这次的 Work 提交后约 9.8 秒才发出模型请求：沙箱启动 2.7 秒，Pi 宿主冷启动 2.6 秒，远端 MCP `trilium` 的 `tools/list` 2.9 秒。远端 MCP 没有会话目录缓存，每轮发现、每次工具调用前都要现场列一遍（72 小时内 67 次，平均 1.5 秒），而且同一部署的操作排在一个队列里，会互相阻塞。预热没生效是因为输入框 3 小时前打开时已经预热过，回到新建页面时不再续期，直到开始输入才重发，这时离发送只剩 0.47 秒。修复：远端 MCP 也写入 `McpSessionToolCatalog`，键里额外加上地址和传输方式；命中缓存时，在后台按部署每 5 分钟最多刷新一次。输入框打开、窗口重新获得焦点或开始输入时，只要预热已超过续期时间就重新预热。下次先按部署汇总 `mcp.rpc` 的 `tools/list` 次数和耗时，覆盖所有 MCP 类型；预热要用“打开后搁置、再回来”的路径验收，不能只看首次打开。

### TP-L030：CI 提速要减少默认工作，不只缩短超时

**规则**：用户要求轻量 CI 时，先读取真实步骤耗时，将静态检查与数据库、运行时测试拆成独立作业；不能只缩短超时或把完整测试换成仍需建库的测试子集。超时是失败上限，不是性能目标。

- **证据（2026-11-04，用户再次纠正）**：默认检查虽已缩为 6 个测试文件，仍启动 PostgreSQL、应用迁移，总耗时约 1 分 46 秒；其中静态检查约 49 秒、测试约 14 秒、容器准备约 12 秒。默认 `validate` 进一步只保留静态检查并缓存 TypeScript 增量结果，数据库与完整测试留在手动作业；不再让默认作业声明数据库服务。
- **下次怎么验证**：以不可连接的数据库地址运行默认命令，确认不访问数据库；实际观察 GitHub 新作业及其耗时，再报告提速结果，不能拿本地热缓存时间代替远端结果。
- **意图澄清（同日）**：用户明确不要求额外限制 CI 时间，只要求实际运行更快。默认作业不设置人为超时，不能用降低超时上限冒充性能优化；保留纯静态检查与缓存方案。

### TP-L031：配置草稿不能复用阻断执行的维护租约

**规则**：区分只更新草稿的配置写入与会破坏活跃沙箱的维护；草稿写入和维护互斥，但不排斥运行中、排队中或新准入的正常执行。执行容量、同会话串行及实时撤销仍独立生效，草稿租约不能升级为独占维护。

- **证据（2026-11-04，用户反馈）**：设置保存的 action、`updateAgent` 和 `setAgentTools` 使用 `withAgentMaintenanceLease`，该租约看到活跃执行就抛出 `Agent execution capacity is busy. The task has not started.`，把配置写入误判成执行准入。独立数据库回归在活跃执行租约内保存，修复前准确失败于 `updateAgent`，修复后保存成功且原会话仍固定旧修订，删除仍被拒绝。
- **真实页面验收**：修复部署到 `:3000` 后，Pi Work 的原生 `bash sleep 120` 运行中从设置页保存描述成功，默认修订从 1 升到 2，Work 与 Conversation 仍固定原修订；原生工具继续返回 `SAVE_DURING_RUN_OK`。容量和保存回归共 40 项通过。
- **下次怎么验证**：在真实任务运行期间修改并保存设置，核对新默认修订与原会话固定引用；容量回归同时验证草稿可与执行共存、不绕过并发上限、嵌套维护不能放宽互斥。不能只在 Agent 空闲时验收保存。
- **依据**：`src/lib/agents/agent-execution-gate.ts`、`tests/unit/agent-execution-gate.test.ts`、`tests/integration/agents-mutations.test.ts`。
- **固定模型补充（2026-11-05，用户报告 Task not found）**：本地准入、固定配置解析和 runtime grant 把草稿 provider 与 revision 等值比较，未应用 MiniMax 草稿便阻断固定 Qwen 的旧 Work／新入口。执行改查所选修订的 provider，并保留真实资源归属与凭据撤销。独立库先复现四个失败，修复后相关 126 项通过；生产原 v6 会话真实 `bash` 返回 `PINNED_REVISION_OK`，新 v7 MiniMax 会话返回 `NEW_REVISION_OK`。下次同时验证草稿切换／置空不改旧权限，以及固定 provider 删除／空凭据仍拒绝。
- **插件绑定与同步复发（2026-11-11，用户反馈 10030「智同事-小薪」插件长时间待同步、添加插件报 `pi_package_agent_busy`）**：`validateAndWritePiPackages` 在草稿租约内仍查沙箱执行、未结束 A2A 任务和运行中 Work，拒绝只写 `AgentPiPackage` 草稿的绑定；`syncAgentPlugin` 用维护租约并要求 Agent 完全空闲才发布新修订，而设置页应用修订本无此限制。现场：需审核的代码更新批准后转为待同步，直到任务 `b15d0ecc` 结束后的首个 15 秒重试（03:44:32）才发布修订 35。改为草稿租约：绑定与同步随时写入／发布，运行中会话仍固定旧修订；只有并发草稿写入或沙箱维护使同步留在待同步。未被生产调用的 `bindAgentWorkspaceResource` 同步移除此限制。下次凡写草稿或发布默认修订的入口，在执行租约和运行中 Work 存在时各验证一次，并核对旧会话的固定包版本（`tests/integration/plugin-agent-sync.test.ts`、`pi-package-bindings.test.ts`）。

### TP-L032：沙箱分类按用户用途，不暴露内部生命周期记录

**规则**：界面只区分智能体沙箱与外挂沙箱；环境模板和历史迁移副本是内部记录，不作为并列资源分类或计入当前沙箱数量。运行状态必须来自实际执行沙箱，不能用模板的停止状态代表智能体不可用。

- **证据（2026-11-04，用户纠正）**：修复“列表全是停止”时，初版改为执行、模板、外挂、历史四类，用户明确要求只保留智能体和外挂两类。真实工作区只有 6 个当前执行沙箱，但另有 10 个模板和 47 条历史记录，暴露内部分类会放大资源数量并增加理解成本。
- **下次怎么验证**：用同时存在模板、当前执行环境与迁移副本的工作区核对两个分类及计数；在另一 Work 标签执行真实原生工具，返回列表确认对应智能体行自动更新，而非新增一个副本。自动关闭开关另以独立数据库和真实 Docker 验证：模拟该临时记录空闲 16 分钟，关闭时仍运行，重新开启后同一容器停止，不改生产时钟或用户资源。
- **依据**：`src/app/app/[workspace]/sandboxes/page.tsx`、`src/lib/sandboxes/queries.ts`、`src/lib/agents/conversation-sandbox.ts`、`tests/integration/sandbox-queries.test.ts`。

### TP-L033：会话列表改版必须验收资源菜单与失败反馈

**规则**：统一侧栏后逐类核对普通聊天、渠道和 Work 的操作权限；自定义菜单不能遗漏既有删除入口或以默认菜单回退暴露无效操作。失败的表单提交不能闪现成功状态。

- **证据（2026-11-04，用户反馈）**：线上普通聊天菜单只返回移动按钮，后端删除 action 仍存在却未接入。实际执行线上发布包的菜单回调，仅得到 Move up/down；恢复删除后，独立数据库中的真实浏览器完成取消、确认删除、正确 Agent 跳转和保留其他会话。运行时未就绪时错误显示在弹窗，另修正 SubmitButton 未传 error 导致短暂显示 Saved 的误导。
- **Work 删除与长列表补充（2026-11-05，用户反馈）**：原归档后整页跳转会重建侧栏，默认展开状态也随列表重挂载丢失；后端 `take: 100` 另会静默截断历史。改为确认后经既有生命周期真正删除、局部移除和受控展开，仅删除当前项时客户端导航。110 条会话夹具实测尾部可浏览和搜索；删除非当前项保留 URL、文档实例及两个 Agent 展开，滚动只随被删行高度调整；当前项删除切到下一会话，409 保留行与错误弹窗。真实 Docker 回归确认仅清理目标目录／附件，保留共享容器和其他会话。依据：[Work 删除集成回归](tests/integration/work-session-deletion.test.ts)。
- **首次预览纠正（2026-11-05）**：上一轮把“不反复点更多”误解成初始铺开全部，用户再次明确首次只展开前几项。首次预览与完整历史可访问是两个独立要求；改为每 Agent 前 5 条加当前项、列表尾部一次展开全部，搜索仍查全部历史。28 条夹具实测首次 5 条、一次展开 28 条、收回 5 条，搜索第 28 条后恢复 5 条；验收必须覆盖全新初始状态，不能只证明全部记录能访问。
- **顺序跳动补充（2026-11-07，用户反馈）**：Work 列表按 `updatedAt` 排序，旧会话更新标题或状态后跳到最前，切换和后台刷新又采用新顺序。独立数据库回归先复现更新后的移位，再改为 `createdAt desc, id desc`；普通会话补上相同时间的 ID 次序。真实浏览器检查三个 Work 来回切换、旧会话更新后刷新，以及拖动排序后刷新，位置保持预期。下次列表验收须覆盖活跃更新和时间戳相同的记录，不能只看初始顺序。依据：[排序回归](tests/integration/work-session-deletion.test.ts)、[Work 查询](src/lib/work/sessions.ts)。
- **下次怎么验证**：在独立数据库实际删除一次性聊天、取消另一个聊天，检查渠道无删除入口；拖动排序后刷新核对持久顺序，不能只检查菜单文案或后端函数存在。
- **依据**：`src/components/dashboard/work/WorkspaceWork.tsx`、`src/components/agents/ai-sidebar.tsx`、`src/lib/agents/actions.ts`。

### TP-L034：统一系统安全策略必须覆盖所有消费者

**规则**：私网访问复用系统白名单及其解析、优先级和拒绝策略，不能为单一传输另建部署配置。诊断应先核对现有系统授权，再建议配置变更。

- **证据（2026-11-05，用户纠正）**：10030 的系统白名单已有 `*.gshbzw.com`，MinIO 解析到 `10.0.10.150`，A2A 文件却只读取独立 JSON 来源映射。初次诊断建议增加环境变量，没有识别已存在的系统授权。文件下载已切换到 `resolvePrivateHostsSettings()`；独立数据库和真实私网 HTTP 下载验证已保存名单放行，清空后在发出下一次请求前拒绝。
- **下次怎么验证**：覆盖精确主机、子域通配、IP、名单撤销和混合 DNS 答案；确认回环／元数据永不放行，Card／RPC 不随文件策略扩大。检查部署示例和界面说明没有保留第二套配置。
- **依据**：`src/lib/a2a/remote-network.ts`、`src/lib/admin/settings.ts`、`tests/unit/a2a-remote-network.test.ts`。

### TP-L035：新增执行入口类型须覆盖数据库约束与全部会话绑定白名单；用量费用不能信任沙箱上报

**规则**：新增入口时更新 [`ENTRY_KINDS`](src/lib/agents/entry-kinds.ts) 和 `A2AEntryBinding_kind_check`。授权、会话绑定和日志复用该模型；用数据库约束与逐入口租约授权的集成测试防止漂移。Agent 用量费用按服务端模型单价计算，不依赖 Pi 上报的 `cost.total`。

- **证据（2026-11-05，触发器验收）**：触发器的集成测试和类型检查都通过了，但真实 webhook 运行先报 `A2AEntryBinding_kind_check` 违反（被统一记成 `TRIGGER_EXECUTION_FAILED`）；补上约束后，沙箱的模型代理又返回 403，原因是 `runtime-grant.ts` 等处只认 `chat/control/channel`，触发器会话因此拿不到 grant。另外 `buildPiModelsConfig` 把模型单价写死为 0，Pi 上报的费用始终为 0，按费用设的预算永远不会触发。修复后，同一 Agent 的定时和 webhook 运行都在真实沙箱中成功；按 ProviderModel 单价算出的费用为 1.2 美元/轮，第二轮越过 80% 告警并达到 100%，之后 REST 返回 402，智能体页面显示预算文案。
- **下次怎么验证**：新增入口时，用伪 OpenAI 上游跑一次真实沙箱回合，确认模型代理返回 200、会话写入 assistant 消息；为模型配置非零单价，核对 `AgentUsage.costMicros` 非零，并实际越过预算阈值。
- **依据**：[迁移](prisma/migrations/20261105030000_agent_triggers_usage/migration.sql)、[运行时 grant](src/lib/agents/runtime-grant.ts)、[用量计费](src/lib/agents/usage.ts)、[Pi 模型配置](src/lib/agents/sandbox-runtime.ts)。
- **确认日期**：2026-11-05。

### TP-L036：输入框工具菜单只用一个面板，+ 与 / 行为一致，子步骤在原面板内进行

**规则**：输入框的工具入口（+ 按钮、`/`、固定在工具栏的快捷按钮）共用 `src/components/dashboard/composer-menu.tsx`。面板贴在输入框外框上方，不遮挡文本区；MCP 资源、提示词（含参数表单）和服务器状态都在同一面板内逐级进入，不额外弹出全屏或居中弹窗。

- **证据（2026-11-06，用户反馈）**：上一版精简后，+ 弹层锚定在按钮上并盖住了输入框；+ 和 `/` 显示的列表不同；点 MCP 先弹出居中的选择窗，再打开另一个大小不同的选择窗。三个输入框各自维护一套菜单和三个 Mcp*PickerButton 弹窗。现在 + 等同于在光标处输入 `/`，取消时连同插入的 `/` 一起删除；解析结果晚于关闭到达时不再写入输入框。
- **频道入口补充（2026-11-07，用户反馈）**：频道操作继续使用独立居中弹窗，在已有设置弹窗中逐级操作时叠加过深。凭据、访问权限、日志、历史、迁移、删除统一切换为频道面板内视图，返回和取消只退出当前子视图，不复用会关闭外层的 `DialogCancel`。真实浏览器从 Agent 设置逐一进入六类操作，桌面可见弹窗保持一层；390px 下无横向溢出，并通过隔离数据库验证新增、保存、删除。下次验收必须从实际嵌套入口进入，检查可见弹窗数量及取消后外层仍打开，而非只单独挂载子组件。证据：[频道视图](src/components/dashboard/agents/ChannelDetailPanel.tsx)、[频道操作](src/components/dashboard/agents/AgentMessagingPanel.tsx)。
- **同日展示返工**：仅把弹窗替换为面板仍未解决平台标题重复、列表缺少连接辨识度和六个图标挤在一行的问题，用户再次要求优化。改为默认全部连接、平台筛选、单行展开、详情标签和更多操作，次要配置折叠。验收除弹窗层数外，还须用多平台连接检查默认可见性、主操作可识别性、展开时其他连接保留，以及桌面／390px 下的字段与操作布局；不能把“没有嵌套弹窗”等同于展示优化完成。
- **配置与观察职责纠正（同日）**：用户进一步要求设置只保留基础和权限；对话记录与日志迁至频道观测页，通过会话链接查看执行过程。验收须确认原设置中不再残留历史／日志标签，普通频道与 A2A 都在任务完成前显示真实工具和文本，而不是仅轮询已落库回复。
- **下次怎么验证**：在智能体任务、智能体会话、助手三个输入框里，分别用 + 和 `/` 打开菜单并比较选项；用 `getBoundingClientRect` 确认面板底边在输入框外框之上；走一遍 MCP 提示词→参数表单→插入；按 Esc 和点外部关闭后，检查没有残留的 `/`、没有新开 `role=dialog`；390px 宽度下再看一次。
- **依据**：[共享菜单](src/components/dashboard/composer-menu.tsx)、[MCP 视图](src/components/dashboard/composer-mcp-menu.ts)、[Work 输入框回归](tests/unit/work-composer.test.tsx)。
- **确认日期**：2026-11-06；2026-11-07。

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

### TP-L039：放开同沙箱并发要用真实冷启动并发验收共享资源

**规则**：把串行执行改为并发前，列出同一沙箱内被串行掩盖的共享资源（运行时安装目录、会话绑定事务、容器 pids／内存），给每项明确串行点或扩容，事务沿用 Workspace→Agent 加锁顺序。

- **证据（2026-11-06，用户要求同一沙箱多会话并发）**：单元测试和集成测试都通过了，但同一智能体同时发 2–3 个新会话的真实 Work 依次暴露出四个问题：新会话初始化遇到正在进行的生命周期操作直接报错；两个安装器并发时，后一个发现运行时已装好便提前退出，宿主写 stdin 报 `EPIPE`；会话绑定事务先锁 Agent 再触碰 Workspace 外键，与 Workspace 优先的任务写入发生 `40P01` 死锁；128 个 pids 和 512MB 内存只够约两个 Pi 会话，`pids.events max` 达到 3，出现 `spawn /bin/bash EAGAIN`，还有一轮卡在准备阶段。修复：会话租约、按沙箱串行的准备与绑定、统一加锁顺序、沙箱配额按单智能体并发数倍增、`--v8-pool-size=1`（每个 node 进程从 11 个线程降到 8 个）。之后连续两批、每批 3 个会话在同一容器内并行完成，`pids.peak` 130/384，内存峰值 620MB，没有 OOM。
- **下次怎么验证**：用伪 OpenAI 上游让 bash 工具 `sleep 15` 并回显时间戳和 `pwd`；在新建的智能体和已有沙箱上各同时发起 N 个会话，比较 START/END 是否重叠，再看 cgroup 的 `pids.peak`、`pids.events`、`memory.events`；调低管理员限额，确认超出的会话排队后成功执行。
- **依据**：[会话租约](src/lib/agents/sandbox-execution-gate.ts)、[沙箱绑定](src/lib/agents/conversation-sandbox.ts)、[运行时准备](src/lib/agents/sandbox-runtime.ts)、[配额倍增](src/lib/process/supervisor.ts)、[Work 限额](src/lib/work/coordinator.ts)。
- **确认日期**：2026-11-06。
### TP-L040：要在控制台展示的日志属性，不能挂在 Agent 范围的事件上

**规则**：`recordEvent` 遇到带 `agentId`（含继承的日志上下文）的事件，会把 attributes 收窄为数值遥测，防止 Agent 内容进入元数据。需要按属性聚合展示的运维事件（如发送人 ID），要在不带 agentId 的独立上下文中记录；测试 fixture 必须和真实连接一样绑定 Agent。

- **证据（2026-11-06，频道重设计验收）**：`channel.sender_rejected` 的集成测试使用未绑定 Agent 的连接，属性完整，测试通过；在 :3000 上对已绑定 Agent 的真实连接调用准入后，两条拒绝日志的 `attributes.data` 都是 `{}`，控制台“最近被拒绝的发送者”因此始终为空。同一轮验收还发现查询读取的是 `attributes->>'userId'`，实际字段在 `attributes->'data'` 之下。现改为以 `withLogContext({ workspaceId, channelId }, …, true)` 记录、按 `data` 读取，回归 fixture 已绑定 Agent。
- **下次怎么验证**：新增依赖日志属性的控制台视图时，用绑定 Agent 的真实连接写一条事件，直接查 `LogEvent.attributes`，再在页面确认列表有数据；回归见 `tests/integration/agent-channel-access.test.ts` 的 “denies v2 empty allowlists”。依据：[事件脱敏](src/lib/observability/events.ts)、[准入记录](src/lib/agents/channel-sender-access.ts)。
- **确认日期**：2026-11-06。


### TP-L041：Discord 延迟确认必须完成原交互回复

**规则**：Discord 斜杠指令的 deferred ACK 不是最终回复；成功、权限拒绝和失败结果须按 interaction ID 回填原响应，不能另发频道消息替代。交互令牌只驻留内存、有界过期，不进入持久化事件或错误日志。

- **证据（2026-11-07，线上用户反馈）**：`/status` 和 `/upgrade` 已处理并另发普通回复，但 Discord API 仍保留空的原 interaction 响应，界面一直显示 thinking；`/upgrade` 的实际结果是渠道管理员权限不足，不是模型仍在执行。
- **修复与验证**：适配器按交互 ID 更新 webhook 的原响应，确认按钮结果清除旧按钮，线程回复保留交互 ID；拒绝准入只结束已有响应，不额外广播。四项新增回归修复前均失败，修复后相关 17 项通过；真实适配器对本地 HTTP 协议模拟服务的烟测确认两个并发响应完成且无重复频道消息，未冒充线上 Discord 端到端验收。
- **下次怎么验证**：检查原指令的 pending → completed 状态，而非只检查频道里有文字；覆盖同频道并发指令、确认按钮、权限拒绝、ACK/回复 HTTP 失败，以及错误中不泄露交互令牌。建议管理命令前先确认操作人的渠道管理员权限。
- **依据**：[Discord 适配器](src/lib/agents/channels/adapters/discord/DiscordAdapter.ts)、[交互回归](tests/unit/discord-interaction-replies.test.ts)。
- **确认日期**：2026-11-07。

### TP-L043：跨请求订阅回调必须保留观察者鉴权上下文

**规则**：进程内事件总线的发布者与 SSE 观察者可能属于不同请求。读取 Cookie 等请求上下文的持续鉴权须绑定订阅建立时的异步上下文，同时继续重查当前权限，不能直接继承发布者身份或缓存一次授权结果。

- **证据（2026-11-07，实时观察验收）**：真实频道执行已完成原生 `bash`，浏览器却在任务事件到来时显示“访问权限已失效”。订阅回调由带频道 Bearer 的入站请求触发，`getCurrentUser()` 读取发布者上下文而失去浏览器会话。共享 SSE 响应改用 `AsyncLocalStorage.bind` 绑定重查；新增回归修复前收到错误的 `revoked`，修复后返回最终快照，随后真正撤权仍关闭订阅。
- **下次怎么验证**：使用两个不同的异步身份建立订阅并发布任务事件，验证不会串用身份；再撤销观察者权限，确认结果清空。真实浏览器须订阅在先、由另一入口触发执行在后，并检查连续回合、暂停恢复和最终历史切换。
- **依据**：[SSE 响应](src/lib/agents/execution/live-output-stream.ts)、[跨请求回归](tests/unit/live-task-output.test.ts)、[频道权限回归](tests/integration/agent-channels.test.ts)。

### TP-L042：可选渲染器关闭时应省略键，而不是传 undefined

**规则**：向 Markdown 等组件传入可选组件映射时，未启用的覆盖应从对象中省略；显式 `img: undefined` 可能覆盖组件库的默认渲染器。

- **证据（2026-11-07，#185 验收）**：资源预览禁用图片时引入条件 `img` 覆盖，普通 README 分支传入 `undefined`，已有相对图片链接回归报 `Element type is invalid`。改为条件展开映射后，资源预览和原 README 两文件共 7 项测试通过。
- **下次怎么验证**：同一轮覆盖新模式的恶意内容／图片隔离及默认模式的真实图片、链接渲染，不能只测新增开关开启的分支。依据：`PluginReadme.tsx`、`tests/unit/plugin-readme.test.tsx`。

### TP-L044：流式输出中的折叠状态只由读者改变

**规则**：对话输出的过程组、工具步骤等披露不随运行状态自动展开或收起；运行中用一行标题反映当前步骤，内容只在读者点击后挂载。验收看真实流式回合的布局指标，不只看完成后的截图。

- **证据（2026-11-10，用户反馈“工具调用和输出堆在一起、窗口一直跳动”）**：共享渲染器让过程组运行时展开、完成后收起，每轮工具后正文开始又触发一次收起；vendored `ToolResult` 在状态变为 running 时也会自动展开。连续同名工具行只显示“bash Completed”，无法区分。改为默认折叠、仅点击切换（用捕获阶段标记过滤组件自身的状态驱动回调）、工具行显示参数摘要、思考两行预览后，真实 Work 三次 `bash` 回合测得 CLS 0、`aria-expanded` 自动变化 0 次、滚动高度回缩 0 次。另发现展开披露会暂停 `MessageScroller` 跟随，助手和 Work 发送新消息后未恢复；已与智能体对话一样在发送时恢复跟随。
- **下次怎么验证**：真实回合中用 `PerformanceObserver('layout-shift')`、`aria-expanded` 变更计数和滚动容器高度回缩次数取证；先展开一个旧披露再发送，确认新输出仍跟到底部。依据：`ConversationContentBlocks.tsx`、`tests/unit/workspace-work-failures.test.tsx`。
- **点击切换复发（2026-11-10，线上用户反馈“工具调用不能正常折叠展开”）**：上述捕获阶段标记用 `queueMicrotask` 复位。React 的捕获与冒泡处理分属根节点上的两个原生监听器，真实点击在两者之间会清空微任务，`onOpenChange` 到达时标记已复位，工具行永远打不开；单元测试的程序化 `click()` 在同一脚本栈内执行，微任务不会提前运行，所以测试通过。改为 `setTimeout(0)` 复位。本地真实浏览器（CDP 输入）先复现微任务版点击后 `aria-expanded` 仍为 false，修复后打开／收起均生效。下次凡依赖事件阶段之间的时序，必须用真实浏览器输入验收，不能只用 Testing Library。
- **约束层（结构）**：`ConversationContentBlocks.tsx` 以受控 `open` 渲染工具披露，不订阅状态驱动的 `onOpenChange`；只处理自身标题按钮的点击，不再靠微任务或定时器判断事件来源。仍须在真实浏览器验收流式期间的点击和布局。
- **正文顺序补充（同日）**：#201 只修了助手对话；Work 的实时视图把全部正文拼在活动之后，持久化又只存任务最终结果为末尾一段文本，于是工具调用和正文各自堆在一起。实时活动现记录开始时的正文偏移，`interleaveLiveText` 按偏移穿插；协调器按到达顺序记录正文片段，与最终结果去空白后一致时按序持久化，否则仍追加在末尾。已持久化的旧消息无法可靠拆分，保持原样。真实 Work 两次 bash 回合的实时和刷新后结构均为“思考｜正文｜工具｜正文｜工具｜正文”。依据：[协调器](src/lib/work/coordinator.ts)、[输出通道](src/lib/work/run-control.ts)。
- **推理摘要补充（2026-11-16，用户反馈“流式输出很奇怪”）**：OpenAI Responses 的推理摘要是 `**标题**` 加可选正文，常常只有标题；思考步骤按纯文本渲染，星号原样可见，仅有标题的 reasoning 连续占行。工具行摘要从头截 120 字符，而会话目录前缀就占 102 字符，两次 `read` 只剩相同的 `/.toolplane/runtim`。现在标题作为运行中的状态行，紧跟其他推理的裸标题不占行，路径摘要去掉会话与运行时前缀并保留尾部。验收时先用 chat-completions 协议的脚本化模型回放，标题状态行正常；换成 Responses 协议后 reasoning item 立即结束，标题被“生成中”阶段标签盖住，才把标题优先级调到阶段标签之前。下次推理展示须用与线上相同协议的流验收，覆盖仅标题、连续多个 reasoning item、标题加正文，并在运行中采样状态行文本，不能只看结束后展开的结果。本次经助手对话和本地脚本化 Responses 端点走完真实服务端链路，未做 Work 沙箱回合。依据：`splitReasoning`（`src/lib/conversation/content-blocks.ts`）、`ConversationContentBlocks.tsx`。
- **频道补充（2026-11-17，用户反馈“回复挤在一堆”）**：Work 已按工具偏移穿插正文，频道流式进度却仍把整轮 text_delta 拼成一段编辑进同一条消息，跨工具的多段说明首尾相连、无分隔。参照 Hermes 的工具边界分段（[hermes-agent 8dee82e](https://github.com/NousResearch/hermes-agent/commit/8dee82ea1e1783b95b380f074386c7a9c5cf376c)），实时输出另记不随插话重置的顶层正文分段，频道在每次工具调用前定稿当前消息、后续正文另起新消息，最终回复只发送未发出的部分。下次新增任何正文消费方（频道、通知、导出）都要处理工具边界，不能直接消费拼接后的 `text`；回归见 `tests/unit/agent-channel-delivery.test.ts` 的工具调用分段用例。

### TP-L045：可配置上限必须贯穿数据流的每一跳

**规则**：把固定上限改成管理员设置时，先搜出同一数据流上所有同值常量（包括沙箱内脚本和生成的扩展源码），全部改为由调用方传入当前设置；已接收的数据按其校验过的实际大小继续流转，不因之后调低设置而被卡住。

- **证据（2026-11-10，用户验收）**：约 50 MiB 的 PDF 已按管理员设置的 A2A 文件上限接收入库，但暂存进沙箱时 `scripts/a2a-sandbox-files.mjs` 仍写死 `MAX_FILE_BYTES = 10 MiB`，报 `File exceeds 10 MiB.`，Python 尚未启动；沙箱文件回传与 `mcp_result_to_file` 也各自写死 10 MiB。`20261105010000_a2a_file_size_limit` 只改了下载、存储与数据库约束。
- **修复与验证**：脚本去掉默认值，要求调用方传入 `maxBytes`：回传和 MCP 结果文件使用当前 `a2aFileBytes`，暂存使用已存储文件的大小。在真实沙箱镜像中，通过 `docker exec -i` 暂存 50 MiB 用时 0.4 秒，Python 读取得到相同的 SHA-256；10 MiB 上限的回传被拒绝。
- **下次怎么验证**：`grep` 旧上限的数值和常量名，覆盖 `scripts/` 与生成源码；用大于旧上限的真实文件走完接收 → 沙箱 → 程序读取，不能只验证入口接收成功。依据：[沙箱文件脚本](scripts/a2a-sandbox-files.mjs)、[暂存与回传](src/lib/a2a/local-sandbox.ts)、[限值回归](tests/unit/a2a-sandbox-files.test.ts)。
- **确认日期**：2026-11-10（用户报告）。

### TP-L046：会话历史读取不能复用当前执行授权

**规则**：工作区共享的只读会话按当前成员资格、持久化资源归属及根／父任务链授权，不要求观察者是任务发起人，也不使用 Agent 当前默认修订、可前移的 Context 指纹或当前执行策略验证历史。普通私有入口的根任务不因委派子任务共享而开放，详情、附件和流必须保留该私有边界。回复、审批、取消、重试继续独立检查原有执行权限；列表、详情、实时流与附件必须使用一致的读取边界，流仍持续重查成员资格。

- **证据（2026-11-11，PR #211 线上反馈）**：版本和新增路由均已部署，但 Work 的 A2A 列表按发起人筛选，任务树又以当前默认修订计算指纹；目标 Agent 的旧任务因此在侧栏消失，工作区日志仍可查看。隔离实例用另一名成员打开旧修订任务，实际显示原消息和产物；频道分组的折叠、刷新保留、深层搜索及 390px 布局也已通过真实浏览器检查。
- **下次怎么验证**：同一工作区至少两个账号；先产生真实根／子任务，再发布新默认修订并显式升级原入口 Context，验证另一成员可列出、打开、订阅并下载旧任务内容，但不能操作原任务。加入跨工作区、错配根子任务、成员移除后流撤权的拒绝案例，不能只验证发起人当前修订的单条任务。
- **依据**：[`getConsoleTaskTree` 与独立控制授权](src/lib/a2a/console-tasks.ts)、[上下文列表](src/lib/a2a/console-contexts.ts)、[核心集成回归](tests/integration/a2a-local.test.ts)。
- **确认日期**：2026-11-11。

### TP-L047：实时过程可见不代表结束后的历史可见

**规则**：执行过程验收必须覆盖运行中 → 完成 → 离开重开 → 刷新，并在进程内回放过期后检查账本恢复。不能只验证最终回答和产物，也不能仅凭 SSE 当时展示过调用过程就判定历史正常。

- **证据（2026-11-11，用户反馈）**：A2A 任务已保存 `toolplaneLiveOutput`，但会话只为最新且未结束任务打开实时流；已完成及较早任务没有加载这份过程记录，MCP 等工具调用在重开后不可见。任务详情现通过已有 `readTaskOutput` 恢复所选任务过程，页面复用原工具卡片，不为历史任务新增长期连接。
- **下次怎么验证**：真实发布工具活动并完成根／子任务，使用另一成员读取详情，推进时钟使内存回放过期后仍断言调用名、参数、结果存在；同时保留私有根与跨工作区拒绝断言。依据：[读取链路](src/lib/a2a/console-tasks.ts)、[展示](src/components/dashboard/work/A2AContextView.tsx)、[集成回归](tests/integration/a2a-local.test.ts)。
- **提交者回放（[#294](https://github.com/asharca/ToolPlane/issues/294)）**：会话详情查询已包含 `a2aActor.name`，但 Work 首屏序列化遗漏该字段，刷新后没有提交者。`serializeWorkSession` 现在把详情中的 actor 传给同一份 `WorkTranscript`；验证时直接打开已完成会话，并检查刷新后的提交者，而不只看详情 API。
- **确认日期**：2026-11-11、2026-11-22。

### TP-L048：容器内环境变量要按实际进程核对，不能只看传参

**规则**：`docker exec --env KEY` 从 Docker CLI 自身环境取值。给沙箱进程设置 `HOME` 等变量时，调用方传入值必须覆盖宿主值；宿主 CLI 仍需的配置（如 `DOCKER_CONFIG`）单独保留。验收看沙箱内实际进程的 `/proc/<pid>/environ` 或原生 `bash` 输出，不以代码传参为准。

- **证据（2026-11-12，Agent 共享 HOME 验收）**：`runPiSdk` 已传 `HOME=/workspace/.toolplane/agent-home`，但 `dockerEnv()` 先展开 `extra` 再用宿主 `HOME` 覆盖，真实 Pi 的 `$HOME` 为 `/home/ashark`，`~/.local/bin` 和 `.gitconfig` 落到容器 `/home/ashark`。此前被 `pi-sdk-session.mjs` 重写 HOME 掩盖；移除重写后才暴露。修复后两个会话分别得到共享 HOME，B 能调用 A 安装的工具并读到全局 Git 配置，网页终端一致。
- **下次怎么验证**：同一 Agent 两个真实 Work 会话 + 网页终端，各自 `echo $HOME`、调用另一会话安装的 `~/.local/bin` 工具；文件面板对 `.toolplane` 与越界符号链接返回拒绝。依据：[沙箱执行器](src/lib/agents/sandbox-runtime.ts)、[沙箱 MCP 服务](scripts/sandbox-mcp-server.mjs)。
- **确认日期**：2026-11-12。

### TP-L049：长时间运行的 `next dev` 会被 React 开发态异步追踪拖垮

**规则**：本地 Work 出现 Prisma 交互事务超时（`timeout ... 5000 ms`）而数据库查询本身很快时，先检查开发服务器主线程，不要先改事务超时或业务代码。

- **证据（2026-11-12，本地 :3000）**：运行约 2 天的 `next-server` RSS 48 GiB、`--max-old-space-size` 近乎无上限；CPU profile 中约 96% 主线程时间在 React Flight 开发态 `visitAsyncNode`（异步调试链追踪），同时 `psql` 计数查询仅 0.18 秒。Work 准入事务因此连续超时，一条运行卡在“准备中”。受控重启（确认旧 owner 退出、清理其遗留 sandbox-mcp-server，按日志 ACK 单次恢复）后 readiness 200，真实 Work 约 23 秒完成。上游问题：[react#38106](https://github.com/react/react/issues/38106)、[react#36995](https://github.com/react/react/pull/36995)；生产构建不受影响。
- **下次怎么验证**：`/proc/<pid>/status` 看 next-server RSS，`kill -USR1` 后用 inspector 采 10 秒 CPU profile；若 `visitAsyncNode` 主导即重启开发服务器，并按运行时运维流程恢复 owner。
- **确认日期**：2026-11-12。

### TP-L050：界面不暴露存储单位和内部 ID，概念按用户要做的事命名

**规则**：控制台展示金额、版本和状态时，换算成用户熟悉的单位（美元、`v3`、本地化时间、翻译后的失败原因）；存储格式（micro-USD、cuid、原始错误码）只留在 API 和数据库。多步骤功能按实际流程排列，并标出待处理数量。

- **证据（2026-11-12，用户纠正）**：自进化面板直接让用户输入“每月预算（微单位）”，显示修订 cuid、记录内部版本号 `v2`、原始 `failureCode` 和 ISO 时间；六个页签平级，读取失败时还显示写操作的“无法确认操作结果”。用户指出“很多概念不清晰”。改为美元输入（提交时换算 micro-USD）、`v3` 版本号（设置接口附带修订号映射）、按流程编号的步骤和待处理角标、本地化失败原因；基于旧版本的建议直接标为过期，不再提示“刷新重试”。
- **下次怎么验证**：新增管理界面时，逐个字段检查是否出现存储单位、内部 ID 或未翻译代码；用真实数据在浏览器里走一遍完整流程（本次：保存 $2.5 后库内为 2500000，批准建议后显示“候选版本 v4”，停止灰度落库为 `stopped`）。依据：[自进化面板](src/components/dashboard/agents/AgentEvolutionPanel.tsx)。
- **确认日期**：2026-11-12（用户纠正）。

### TP-L051：新增会话内容块必须同步历史导出

**规则**：增加内容块联合类型时，同步更新界面和 Markdown 导出的分支；rewind 的保留报告与 handoff 的摘要都应出现在历史导出中，并沿用凭据脱敏。

- **依据**：[会话导出](src/lib/agents/conversation-export.ts)、[导出回归](tests/integration/conversation-export.test.ts)。
- **约束层（结构）**：界面和导出共用 [`projectContent`](src/lib/conversation/content-projection.ts)，新增块与过程步骤须补齐穷尽分支。

### TP-L052：镜像能力要按真实 Agent 创建链路和固定资源验收

**规则**：依赖沙箱镜像能力（桌面、浏览器等）的功能，先确认 Agent 实际如何得到这个镜像及其修订固定的资源限额，再用真实创建、真实 Work 回合和浏览器交互闭环验收；接管类交互必须覆盖“交还”后 Agent 立刻继续操作。

- **证据（2026-11-16，桌面接管实现中的真实验收）**：方案假设 Agent 可从镜像列表选桌面镜像，实际 Agent 模板固定为默认镜像，镜像列表只用于独立沙箱；改为创建时开关。默认修订限额 128 个进程，Chromium 空闲约 85 个任务，导航即打满 `pids.max`，CDP 调用超时；桌面镜像改按 2 GiB／2 CPU／512 进程固定。首轮真实接管中用户点“已完成，继续”后控制租约仍有效，Agent 下一次截图得到 `DISPLAY_USER_CONTROLLED`；改为回答前先交还控制、工具在完成时删除租约。
- **下次怎么验证**：查 `AgentRevision.config.environment` 的镜像摘要和 `resourceLimits`，在同样 cgroup 限额的容器里跑一次浏览器导航；在 Work 中完成请求接管 → 打开屏幕控制 → noVNC 实际操作 → 已完成 → Agent 读取新页面，以及取消路径。依据：`src/lib/agents/revisions.ts`、`src/lib/sandboxes/desktop.ts`、`scripts/pi-desktop-tools.mjs`。
- **确认日期**：2026-11-16。

### TP-L053：精简界面要减少同屏元素，不是给它们加分组

**规则**：导航或表单“太多”时，先减少同一时刻可见的条目和文字（分层、合并、删除重复标题与常驻说明），不要靠再加一层组名或描边来“整理”；全站视觉令牌（描边、底色）的改动先给用户看效果再定，不以单一指标自行加重。

- **证据（2026-11-16，用户纠正）**：智能体设置原有 19 个平铺页签，首次整改只在左侧加了 5 个组名，可见行数反而从 19 增至 24；同一改动把全站输入框描边提高到 3:1，表单页的描边比文字还醒目。用户反馈“太繁琐，看花眼”。改为左侧 5 项加顶部子标签（任意时刻可见导航文字不超过 10 个），删除 11 个页签顶部重复的标题、徽标和说明段，描边在用户确认后改为浅底色加约 1.6:1 的细边。
- **复发（2026-11-17，用户纠正）**：左侧 5 项＋顶部子标签仍是两级 19 个入口，用户反馈“不太简易方便”；「内置工具」按 read／edit／memory_retain 等 24 个工具名逐个勾选，用户指出“展示给用户的应该是功能”。按用户选定方案改为单级 5 项、无子标签的分段页面；内置工具合并为 10 个功能开关（工具名只留在数据和运行时），能力页只列已添加的 MCP／技能／插件／子智能体，「添加」再弹出选择。层级拆分不等于精简：用户要逐个点开子标签才能看完一组，仍算繁琐；面向用户的开关以“能做什么”为单位，不以实现单位（工具、进程、接口）为单位。
- **同日补充（用户纠正）**：弹窗本身不宽，模型、思考强度、审批模式、最大轮次等短值控件却都占满整行，侧栏又被分隔线切成三块，用户反馈“整体观感不好”“不要分成这么多块”。短值控件改为 `DialogField layout="row"`：标签在左，控件按内容宽度放在右侧（模型选择 `w-72`、下拉 `w-40`、数字 `w-24`），只有名称、描述、指令保持整行；控制台侧栏合为一列连续菜单。弹窗内只有自由文本才占整行，分组靠留白，不加边框或分隔线。
- **同日图标补充（用户纠正）**：用户反馈分项侧栏“很丑很空”后，整改把弹窗缩到 `max-w-5xl`、按留白分组、为空列表加空状态，同时给 19 个侧栏项各加了一个 lucide 图标；用户随即要求“把 icon 去掉”。逐项图标同样是同屏新增元素，与文字标签重复，不能用来解决“空”。保留缩小弹窗、空状态，侧栏只留文字。下次处理“空”或“丑”时，先缩小容器、补齐真实内容的空状态，不加装饰性图标；整改前后同样数一次同屏元素。
- **侧栏间距、滚动条与动态加载补充（2026-11-26，用户反馈）**：① 主侧栏 `WorkspaceSidebar` 的分组带 `mt-3`、设置侧栏 `DialogNav` 的分组带 `pt-2`，在无组标题时让智能体／知识库下方以及设置侧栏项之间出现明显断层，统一移除分组额外间距，保持连续等距；② `.sidebar-scroll` 仅配置了标准 `scrollbar-color: transparent transparent`，在 Chromium/WebKit 下一旦配合 `::-webkit-scrollbar` 或默认滚动样式会常驻显示滚动条，且 `DialogNav`、知识库与模型供应商侧栏未接入 `useSidebarScroll`；统一补齐 `.sidebar-scroll::-webkit-scrollbar-thumb` 默认透明、仅 `data-scrolling="true"` 时显色，并将所有侧栏滚动容器接入 `useSidebarScroll`；③ `AgentSettings` 对 `AgentMessagingPanel`、`AgentA2APanel`、`RevisionChangelog` 使用无 `loading` 占位的 `next/dynamic`，首次点击对应设置侧栏项时 Suspense 向上冒泡到工作区 `loading.tsx`，导致居中加载条出现且整个设置弹窗被卸载消失（`AgentA2APanel` 的 `?settings=subAgents` 原生锚点跳转也会触发整页导航加载）；同时 `@modal` 并行路由槽缺少自己的 `loading.tsx`，打开或关闭拦截弹窗回到 Work／智能体界面时，Next.js 会用工作区级 `WorkspaceLoading`（`min-h-[50dvh] flex-1`）包裹 `{modal}` 槽，在 `<main>` 底部渲染半屏加载块并把整个智能体界面往上推。设置弹窗内的分栏面板统一改为静态导入，内部页签切换直接调用状态回调，并为 `@modal` 增加返回 `null` 的 `loading.tsx` 避免并行槽占位挤压主视图。
- **下次怎么验证**：整改前后各数一次同屏可见的导航项、标题和说明段数量，以及看完一组配置需要的点击次数，两者都没有下降就不算精简；逐页检查是否存在与页签同名的标题，以及是否向用户暴露工具名、内部 ID 等实现单位；检查主侧栏与设置侧栏相邻项间距一致、静止时滚动条拇指透明且滚动后自动隐藏、点击智能体设置侧栏所有分区均在弹窗内即时切换且开关弹窗回到主界面时 `<main>` 底部不出现 `@modal` 槽的加载占位；令牌改动在深浅主题的表单密集页（设置、部署弹窗）截图给用户确认。依据：[设置外壳](src/components/dashboard/agents/AgentSettings.tsx)、[并行弹窗加载边界](src/app/app/[workspace]/@modal/loading.tsx)、[主侧栏](src/components/workspace/workspace-sidebar.tsx)、[弹窗导航](src/components/dashboard/dialog/DialogParts.tsx)、[滚动条样式](src/app/beui.css)、[字段令牌](src/app/globals.css)、[功能映射](src/lib/agents/runtime-kind.ts)。
- **确认日期**：2026-11-16（用户纠正）；2026-11-17（用户纠正）；2026-11-26（用户反馈）。

### TP-L054：汇总耗时不能贴在某个条目旁边

**规则**：整轮、整组等汇总时间只放在汇总位置（回复头部），并能展开到逐步明细；每个步骤只显示它自己的起止耗时。界面上与某一行相邻的数字会被读成那一行的数据。

- **证据（2026-11-17，用户反馈）**：线上 Work `cmwkdtbz603sv01pj8xndhxrp` 的持久化记录中每个工具 `durationMs` 在 117ms–22.6s 之间，整轮 `data-work-timing.durationMs` 为 135229ms；正文把回复切成多个过程组，整轮耗时作为 `headerExtra` 挂在最后一个过程组标题上，而该组只含一个工具，用户以为该工具占用了 135s。改为过程组标题不带整轮耗时，回复头部总耗时可点击打开 `TraceWaterfall`；协调器为工具、思考、正文记录起止时间并保存执行阶段切换。本地真实 Work 回合（57.3s）瀑布图显示准备运行环境 23.4s、三次模型请求与两次 bash 的实际分布。
- **下次怎么验证**：显示任何汇总数字前，用含多个过程组（正文穿插工具）的真实回合截图，确认数字不与单个步骤相邻；改动时间记录后读一次持久化 parts，核对各步骤时间之和与整轮时间的差额能在明细中找到归属。依据：`src/lib/work/coordinator.ts`、`src/lib/work/turn-trace.ts`、`src/components/dashboard/work/WorkTurnTrace.tsx`。
- **确认日期**：2026-11-17（用户反馈）。

### TP-L055：输入栏本轮选择要按会话身份保存，不能混入稍后才到达的资源身份

**规则**：输入栏里的模型、思考强度等本轮选择只按 Agent 与会话（Work）身份存放；沙箱等创建后异步出现或变化的身份不能进入键。新会话创建后要把选择迁到同一个键，而不是另拼一个可能与渲染时不同的键。

- **证据（2026-11-17，用户反馈）**：Work 中把模型切到非默认后发出首条消息，回复实际使用所选模型，输入栏却回到默认模型。`WorkspaceWork` 的 `composerScope` 为 `agent:sandbox:session`：创建后把选择迁到 `agent:activeSandboxId:session`，但乐观会话的 `sandbox` 为 null，服务端数据到达后又换成会话自己的沙箱，两次都读不到选择。改为模型与思考强度使用不含沙箱的 `conversationScope`；隔离实例的真实浏览器中，修复前发送后 0.5s 即显示默认模型，修复后 40s 内（沙箱创建、回合执行完成）一直显示所选模型，已有会话的追问也保持选择。
- **下次怎么验证**：改动输入栏状态键时，用非默认选择从新会话发出首条消息，并在沙箱就绪、回合结束和后台刷新后再读一次输入栏显示。依据：`src/components/dashboard/work/WorkspaceWork.tsx`。
- **确认日期**：2026-11-17（用户反馈）。

### TP-L056：按入口实际渲染的组件验收，持久化回复要接住实时视图的过程

**规则**：同一类回复在不同入口可能由不同组件渲染；新增展示前先查清每个入口落到哪个组件，并在该组件里验收。实时视图在回复落库后隐藏时，落库的回复必须自带同样的过程记录（工具、思考及其载荷），不能只留正文。

- **证据（2026-11-17，用户报告 10030）**：PR [#263](https://github.com/asharca/ToolPlane/pull/263) 只在 `AgentConversation` 读取 `data-agent-timeline`，但频道会话在 Work 中走 `channelConversation` 分支、由 `WorkTranscript` 渲染，它只认 `data-work-timing`；10030 上频道回复已带 timeline，页面却无耗时入口。同时 `conversationOutputPersisted` 在回复落库后隐藏 `LiveOutputView`，而频道／对话回复只落库正文，工具记录随之消失。现由 timeline 步骤携带实时输出中已截断、已脱敏的工具输入输出，并按持久化正文重新锚定位置；`WorkTranscript` 与 `AgentConversation` 都从中还原过程与瀑布图。
- **下次怎么验证**：在用户实际使用的入口（Work 的频道会话、对话会话）各看一次已落库的回复：头部耗时可打开瀑布图、工具可展开到输入输出；再刷新页面确认不依赖实时视图。依据：`src/lib/agents/turn-timeline.ts`、`src/components/dashboard/work/WorkspaceWork.tsx`、`src/components/dashboard/agents/AgentConversation.tsx`。
- **确认日期**：2026-11-17（用户报告）。

### TP-L057：弹窗外层遮罩不得滚动，超高内容只能限制在弹窗内部滚动

**规则**：`CenterMorphModalContent` 等弹窗定位层（`fixed inset-4`）禁止挂 `overflow-y-auto` 或让外层出现视口级滚动条；弹窗面板自身通过 `flex max-h-full flex-col overflow-hidden` 约束在 `inset` 视口盒内，仅由内部正文/分栏容器（`min-h-0 flex-1 overflow-auto overscroll-contain`）滚动。若确需对某个非弹窗滚动容器居中内容，居中应放在 `min-h-full` 内层包裹器上，避免 flex 居中导致超高内容顶部不可达。

- **错误与原因**：2026-11-17 线上 10030 的 A2A 耗时瀑布图超高溢出视窗，当时保留了 `CenterMorphModalContent` 外层 `fixed inset-4 overflow-y-auto` 并加了内层 `py-8`，导致所有高弹窗（设置弹窗、瀑布图等）都在视口全局右侧出现外层滚动条，且瀑布图头部、工具栏与详情面板随整窗滚出视野。2026-11-20 按用户纠正改为外层完全不滚动、面板默认 `flex max-h-full flex-col overflow-hidden`，瀑布图改由弹窗内部分栏独立滚动并移除回放按钮。
- **约束层（结构）**：[中心展开浮层](src/components/motion/center-morph-modal.tsx)、[耗时瀑布图](src/components/agents/agent-traces.tsx)、[回合耗时弹窗](src/components/dashboard/work/WorkTurnTrace.tsx)。
- **下次怎么验证**：打开耗时瀑布图与设置类弹窗，在常规视口与压矮视口（如 520px）下检查：`html`/`body` 与 `CenterMorphModalContent` 外层均无滚动条且 `scrollHeight <= clientHeight`；仅弹窗内部容器可滚动，瀑布图头部、时间标尺与选中详情面板始终可达。
- **确认日期**：2026-11-17、2026-11-20（用户报告）。

### TP-L058：安全检查要放进共享鉴权入口，不能靠每个路由自己记得加

**规则**：适用于一类请求的安全检查（如会话 Cookie 写操作的同源校验）放在所有路由都会经过的鉴权入口里，默认生效；路由不再各自重复。确需不同期望来源的入口显式传入，而不是跳过。同源判断接受配置的公开地址或浏览器实际访问的主机，避免通过 IP／端口直连的部署因此无法写入。

- **错误与原因（2026-11-19，代码审计）**：`isSameOriginRequest` 只在 23 个文件中按需调用，`src/proxy.ts` 又不匹配 `/api`。直接用 `resolveRequestUser` 的 52 个写操作路由中有 46 个没有同源校验，包括 Agent 对话、Work 输入、MCP 终端会话与输入、助手 Run 和知识库写入。会话 Cookie 为 `SameSite=Lax`，同站不同源的页面（如兄弟子域）可以带 Cookie 发起简单请求。已改为由 `resolveRequestPrincipal()` 对会话的非 GET/HEAD/OPTIONS 请求统一校验来源，删除 10 处重复检查；沙箱 OAuth 授权页通过 `sessionOrigin` 传入其公开来源。
- **下次怎么验证**：新增或修改写操作路由时，确认它经由 `resolveRequestPrincipal()`／`resolveRequestUser()` 鉴权；测试会话请求在异源、`null`、缺失 Origin 时被拒绝，同源与 Bearer 请求照常通过。路由测试应模拟 `getCurrentUser` 而不是整个 `request-user`，否则测不到这条策略。
- **约束层**：结构，见 `src/lib/auth/request-user.ts`、`tests/unit/toolkit-principal.test.ts`。
- **确认日期**：2026-11-19（代码审计）。

### TP-L059：轮询和订阅依赖稳定值，不依赖文案函数身份

- **错误与原因**：Assistant 请求迁移时，恢复回调和断线订阅都依赖翻译函数。函数身份变化后，恢复结果触发渲染，每次渲染又启动一次恢复，回归卡在第一条对话用例。
- **约束层（结构）**：在渲染时求出 `processFailedText`；恢复和订阅用所需的字符串作为依赖，不捕获翻译函数。
- **下次怎么验证**：用 [`workspace-assistant-chat.test.tsx`](tests/unit/workspace-assistant-chat.test.tsx) 验收挂载后的恢复、轮询、订阅重连和停止操作；验证失败时区分请求没结束与请求被反复重建。

### TP-L061：页面渲染不能等远端网络发现，只为弹窗准备的数据更不能

**规则**：导航进入的服务端页面只读数据库和进程内状态。远端 MCP 的 `tools/list`、目录持久化和授权同步属于显式刷新或执行入口，不放在页面渲染路径上；页面需要的字段（名称、状态）单独提供无网络的查询。

- **错误与原因（2026-11-20，用户反馈“点击助手都会卡一下”）**：`/chat` 页面调用 `listChatDeploymentOptions()`，对每个运行中的远端 MCP 获取连接锁、建立连接并分页拉取 `tools/list`，再写回目录、触发授权同步；而页面只把 `id`／`name`／`status` 传给助手编辑弹窗。本机对公共远端 MCP 单次 `initialize` 或 `tools/list` 实测 1.5–2.2 秒，每次进入助手页都要等这一轮。改为 `listChatDeploymentChoices()`，只查库和 supervisor 状态；带工具列表的实时发现保留在 `/api/v1/chat/assistants/resources`。
- **下次怎么验证**：给页面加数据加载时，沿调用链检查是否有 `mcpRpc`、`startProcess`、外部 `fetch` 或写库副作用；用浏览器从其他页面点击进入，对比 RSC 请求耗时，不只看热缓存下的 curl。MCP 详情页按设计会实时检查单个部署，不适用本条。
- **约束层（结构）**：[`src/lib/chat/resources.ts`](src/lib/chat/resources.ts) 分开无网络的选项查询与实时发现。
- **确认日期**：2026-11-20。

### TP-L062：导入失败要说出哪一项、怎么改；重设计不能把原有入口藏进折叠

**规则**：解析用户粘贴的配置时，拒绝原因要落到具体字段、参数或行号，并给出可本地化的修改建议；客户端常见写法（如 `docker run` 的加固参数、`-e`、宿主文件挂载）能映射到 ToolPlane 模型的就自动转换，不能映射的才拒绝。重做入口时，旧流程里的功能要在新流程同等可见。

- **错误与原因（2026-11-21，用户反馈“不友好，用户不知道哪有问题，之前还能添加配置文件，现在没有了”）**：新添加弹窗把 `unsupported docker run option` 等解析细节过滤掉，只显示“MCP 配置无效”；一份带 `--read-only`、`--tmpfs`、`--mount type=bind` 的常见 Docker 配置因此无从修改。运行时文件输入框被收进默认折叠的“高级”，用户以为该功能被删除。改为 `McpIntakeIssue` 结构化原因（JSON 行号、字段、docker 参数、挂载），`importDockerRun` 丢弃沙箱已强制的加固参数、把 `-e` 并入环境变量、把绑定挂载转为必填运行时文件并改写参数路径；弹窗加宽为两栏，网络、配置文件和 JSON 编辑不再折叠。
- **下次怎么验证**：用各客户端 README 里的真实配置（含 Docker 加固和挂载）在浏览器里走一遍，错误文案要指出具体项；新旧流程逐项对照入口，确认每个旧功能在新流程中无需展开即可看到。
- **约束层（结构）**：[`src/lib/workspace/mcp-intake-docker.ts`](src/lib/workspace/mcp-intake-docker.ts)、[`McpIntakeIssue`](src/lib/workspace/mcp-intake-types.ts)；回归见 `tests/unit/mcp-intake.test.ts`。
- **确认日期**：2026-11-21。

### TP-L063：消息弹窗必须在所有浮层之上且不与操作区重叠或误关下层菜单

**规则**：全局消息弹窗（`Toaster` / `AnimatedToastStack`）的固定层级必须严格高于所有模态弹窗、命令面板、上下文菜单、弹出层、下拉选择和悬浮提示；默认位置避开模态框底部操作栏、右上角关闭按钮及底部输入栏（使用 `top-center`）；交互气泡（`[data-toast-stack]`）上的点击与滑动不得触发下层浮层的外部点击关闭或吞掉事件；每个认证壳层（控制台、管理后台、工作区/账户页）都必须挂载 `<Toaster />`，且 `afterReload` 队列只存可 JSON 序列化的纯数据。

- **错误与原因（2026-11-23，用户反馈“如果有弹窗，消息弹窗就会被挡住，很多页面都有这个问题”）**：`AnimatedToastStack` 原为 `fixed z-[90]`，低于 `CenterMorphModal`/`CommandPalette`/`ContextMenu`（`z-[100]`）、`Popover`/`MorphPopover`/`Select`/`Tooltip`（`z-[9999]`）和 `ModelPicker`（`z-[10000]`），在任意弹窗打开时提示都会被遮罩和弹窗挡住；`Toaster` 原采用 `bottom-right`，即使提层也会挡住模态框底部按钮和聊天输入栏；`useDismiss`、`MorphPopover`、`ContextMenu` 未忽略 `[data-toast-stack]`，点关闭提示会意外关闭开着的浮层；`WorkspaceAccountPage`（含通知中心、账户设置、工作区列表）缺少 `<Toaster />`；`Toaster` 的 `warning` 传入 JSX `<TriangleAlert />` 会在 `afterReload` 时破坏 `sessionStorage` 序列化，且 `truncate` 会截断错误文案、悬停不暂停倒计时、同文本连发会堆叠。
- **下次怎么验证**：在打开模态框与弹出层的状态下触发提示，确认 `[data-toast-stack]` 的 `z-[N]` 严格高于所有其他浮层、关闭提示不关闭模态框或 `Popover`/`MorphPopover`、悬停暂停且清空后不残留暂停锁、`warning` + `afterReload` 可无损恢复、同 ID 提示去重；运行 `node scripts/check-invariants.mjs` 确认 `src/` 中不存在 `>=` 提示层级的 `z-[N]` 或 `zIndex`。
- **约束层（结构＋检查）**：[`animated-toast-stack.tsx`](src/components/motion/animated-toast-stack.tsx)、[`Toaster.tsx`](src/components/dashboard/Toaster.tsx)、[`use-dismiss.ts`](src/lib/hooks/use-dismiss.ts)、[`popover-morph.tsx`](src/components/motion/popover-morph.tsx)、[`context-menu.tsx`](src/components/motion/context-menu.tsx)、[`WorkspaceAccountPage.tsx`](src/components/dashboard/WorkspaceAccountPage.tsx)；静态检查见 [`check-invariants.mjs`](scripts/check-invariants.mjs)；回归见 [`toaster.test.tsx`](tests/unit/toaster.test.tsx)。
- **确认日期**：2026-11-23（用户反馈）。

### TP-L064：模型正常结束不等于有回复，空回复不能记为完成

**规则**：一轮最后一条模型响应既无可见正文也无工具调用时，按空回复处理：先按工作区重试预算和备用模型重试，仍为空则以 `PI_SDK_MODEL_FAILED: EMPTY_RESPONSE` 失败，不能以 `stopReason` 正常就把任务记为完成。

- **错误与原因（2026-11-25，用户反馈 Work 未做完却显示 `Task completed. Results: …`）**：`deepseek-v4.1-flash` 经 OpenAI 兼容网关时，把下一次工具调用以 DSML 标记写进思考内容，网关未转成 `tool_calls`，响应只有思考、正常结束。Pi 宿主只把 `stopReason` 为 `error` 的响应视为失败，任务被记为 `COMPLETED`，`agentEntryResult` 再用占位句补正文。该实例 14 天内同类情况 3 次，均为此模型。现有空流重试只匹配流错误文本，覆盖不到这种情况。
- **下次怎么验证**：用可控网关返回只有 `reasoning_content`、`finish_reason: stop` 的响应，确认有重试预算时重试且失败尝试不回放，无预算时以 `EMPTY_RESPONSE` 失败（原实现下返回成功）。
- **约束层（结构）**：`emptyModelReply` 接入重试判定和回合失败判定，见 [`pi-sdk-session.mjs`](scripts/pi-sdk-session.mjs)；原因码在 [`runtime-failure.ts`](src/lib/agents/runtime-failure.ts) 和 [`native-runtime-session.mjs`](scripts/native-runtime-session.mjs) 登记；回归见 [`pi-sdk-host.test.ts`](tests/integration/pi-sdk-host.test.ts)。
- **确认日期**：2026-11-25（用户反馈）。

### TP-L065：弹窗只有一种底色，同一对象的设置入口克制保留

**规则**：弹窗内的导航、正文和底栏不再各自铺底色；`bg-background`／`bg-card` 在模态层内等于弹窗表面。同一对象（智能体、助手）的设置与新建对话统一放在侧栏行操作（悬停 `+` 按钮与 `...` 菜单的“设置”），页头、切换器与空状态不再重复放置新建笔按钮和设置按钮；侧栏行操作菜单（`ai-sidebar.tsx`）与侧栏顶部“列表选项”菜单（`SidebarToolbar.tsx`）统一使用 `align="start"` 向右侧展开，不向左遮挡侧栏名称。报错或待处理提示里的“去修复”链接仍可直达对应设置分区。

- **错误与原因（2026-11-25，用户反馈“弹窗一边灰一边黑”“进入设置的按钮很多”）**：`CenterMorphModal` 面板为 `bg-popover`（深色 `#232323`），而智能体设置分栏、`DialogFooter` 和新建智能体表单铺 `bg-background`（`#151515`），新建智能体表单还被 `DashboardPage` 的 `sm:px-6 py-6` 内缩成一块嵌套黑框（`p-0` 被纯拼接的 `cx` 吞掉）。Work 页同一智能体的设置入口有切换器菜单、空状态按钮和侧栏行菜单三处，助手页则是页头图标加侧栏“编辑”，两页形态不一致。
- **侧栏菜单与页头补充（2026-11-26，用户要求）**：用户明确要求智能体与助手三个点菜单均保留“设置”、将行菜单与顶部“列表选项”菜单都从右侧显示（`align="start"`），删除页头名称两侧的“新建（笔）”与“设置”图标按钮以及页头右上角和空状态中的沙箱胶囊徽标，保留侧栏切换按钮、对象名称切换器与右上角完成通知铃铛。
- **下次怎么验证**：打开新建智能体、新建助手和智能体设置弹窗，在深浅主题下读取弹窗内宽度超过 300px 的元素的计算背景色，除输入框的 `--field` 外应只有弹窗表面一种颜色；页头、切换器与空状态不放置新建笔按钮、设置按钮与沙箱胶囊徽标，保留右上角完成通知铃铛；智能体与助手侧栏 `...` 菜单均含“设置”，且行菜单与“列表选项”菜单均向右侧展开不遮挡侧栏名称。
- **约束层（结构）**：[`globals.css`](src/app/globals.css) 中 `[role="dialog"][aria-modal="true"]:not([data-mobile])` 把 `--background`、`--card` 指向 `--popover`；侧栏行菜单入口在 [`WorkSidebar.tsx`](src/components/dashboard/work/WorkSidebar.tsx) 与 [`WorkspaceAssistantChat.tsx`](src/components/dashboard/chat/WorkspaceAssistantChat.tsx)，展开方向在 [`ai-sidebar.tsx`](src/components/agents/ai-sidebar.tsx) 与 [`SidebarToolbar.tsx`](src/components/dashboard/SidebarToolbar.tsx)。
- **确认日期**：2026-11-25（用户反馈）；2026-11-26（用户纠正）。

### TP-L066：内联 `data:` Base64 产物预览与下载必须本地解码，禁止走 `fetch()`

**规则**：前端预览或下载 `data:<mime>;base64,...` 产物（如 A2A 内联 `raw` 产物）时，必须在客户端直接按 Base64 解码为 `Blob`，禁止调用 `fetch("data:...")`。应用 CSP 的 `connect-src 'self' http: https: ws: wss:` 不允许对 `data:` URI 发起 `fetch`，否则会在浏览器中静默落入“无法预览此文件”。

- **错误与原因（2026-11-27，浏览器真机验收发现）**：`ConversationFilePreview` 与右侧产物面板虽然允许 `DATA_BASE64_URL` 通过 URL 白名单，但打开预览和下载时统一走了 `fetchConversationFile(safeUrl)`，在真实浏览器 CSP 下被 `connect-src` 拦截，导致内联 A2A 产物卡片可见却无法在面板或弹窗中打开预览。
- **下次怎么验证**：在运行的 Next.js 页面（带真实响应头 CSP）中点击打开至少一个 `data:*;base64,...` 产物（如 CSV 表格或 Markdown 文档），确认控制台无 CSP 报错且预览内容正常渲染。
- **约束层（结构）**：[`ConversationComposer.tsx`](src/components/dashboard/ConversationComposer.tsx) 中 `decodeDataBase64Blob` 统一承接 `loadConversationArtifactBlob` 与 `ConversationFilePreview` 的 `data:` Base64 读取。
- **确认日期**：2026-11-27。

### TP-L067：新建或切换会话时的乐观选中与面板状态必须绑定会话身份，禁止在异步路由完成前落回旧服务端 Props

**规则**：在已选中旧会话时进入新建草稿态并提交首条消息：1）点击发送当帧即显示用户消息气泡与等待模型响应状态，失败时再回滚恢复输入框；2）创建接口返回新会话 ID 后，客户端必须同步写入 `optimisticWorkSessionId` 与带首条用户消息的乐观会话对象，在 App Router `router.push` 异步返回新服务端 Props 之前严禁清空草稿态后直接落回旧 `selectedWorkSessionId`／`selectedConversation`；3）右侧面板（文件预览、沙箱目录、终端）的展开状态必须按 `sessionScope` 绑定会话身份，切换会话或进入新建态时不得延续上一会话的打开状态。

- **错误与原因（2026-11-27，用户反馈）**：从已有会话点击新建后发送消息，`createWork` 在 `router.push` 完成前先调用 `setDraftSelectionKey(null)`，而服务端 Props 仍指向旧会话，导致画面瞬间闪回上一个聊天界面、停顿等待 RSC 返回后才切入新会话；同时右侧工作区面板使用全局未分域布尔值，切换会话后仍保持打开。
- **下次怎么验证**：在选中旧会话（含历史正文）的状态下触发新建并发送消息，断言请求在途与路由未刷新期间旧会话正文始终不出现在 DOM 中，且用户新消息与等待状态立即渲染；在会话 A 打开右侧面板后切换到会话 B，断言面板自动收起。
- **约束层（结构＋检查）**：[`WorkspaceWork.tsx`](src/components/dashboard/work/WorkspaceWork.tsx)（`optimisticWorkSessionId`、`panelSessionScope`）、[`useWorkComposer.ts`](src/components/dashboard/work/useWorkComposer.ts)（`pendingTurn` 与带首条消息的乐观 `WorkItem`）、[`WorkspacePanels.tsx`](src/components/dashboard/work/WorkspacePanels.tsx)（按 `sessionScope` 存储面板展开态）；单元回归见 [`workspace-work-failures.test.tsx`](tests/unit/workspace-work-failures.test.tsx)。
- **同日只读提示与工具栏折行补充（用户反馈）**：乐观构造的 `WorkItem` 漏填 `readOnly: false`，在 `selected.readOnly !== false` 判定下把新建运行中会话短暂误判为历史只读会话，弹出“历史会话的消息与文件仅供只读查看…”；同时 `ConversationComposer` 外层 `flex-wrap` 叠加 `WorkComposer`/`AgentConversation` 内层 `flex-wrap`＋`<span className="flex-1" />`，在运行态追加“插话／排队追问”按钮时阻止模型选择器收缩截断，反而把“思考·中”挤到左下第二行、右侧操作浮在两行中间。将 `WorkItem.readOnly` 收紧为必填 `boolean`，并把底部工具栏改为单行左右分组＋模型选择器优先截断。
- **确认日期**：2026-11-27（用户反馈）。

### TP-L068：只读 UI 轮询禁止加 `FOR UPDATE` 行锁或在事务内混用全局 `db`，Work 失败登记必须覆盖准备期固定错误码

**规则**：1）高频只读轮询接口（`GET /work-sessions/[id]/ui`、`readTaskUi`）只能在无锁快照上读取并校验授权，禁止开启交互式 `$transaction` 加 `FOR UPDATE` 行锁，更禁止在 `tx` 内部调用全局 `db`（如 `getAgentForRun`、`resolvePinnedAgent`）争抢第二条连接；写操作（`POST` 应答弹窗）必须在进入事务前完成只读预检并显式设置事务 `maxWait`/`timeout`。2）`ConversationExecution` 只在连续失败达到 `MAX_FAILURES` 时才展示“无法获取运行状态。”横幅，禁止首败即置 `failed=true`。3）`workFailures` 必须与 `worker.ts` 准备期及分阶段超时产生的 `PI_*` 固定码保持同步，禁止被 `coordinator.ts` 折叠成泛化的 `WORK_EXECUTION_FAILED`。

- **错误与原因（2026-11-27，用户反馈 `:3000` 出现 `WORK_EXECUTION_FAILED` 与“无法获取运行状态。”）**：`handleWorkUi` 在每 2 秒一次的 `GET` 轮询里开启默认 5 秒超时的交互式事务锁住 `A2ATask` 与 `WorkSession`，又在 `tx` 内走全局 `db` 查智能体与修订，叠加默认 10 连接池与开发态路由编译停顿导致连接池饥饿：轮询返回 `500`（`ConversationExecution` 在第 1 次失败即提前 `setFailed(true)` 显示红条），同期 `ensureAgentConversationSandbox` 的准备事务超时落入 `PI_TASK_STORAGE_UNAVAILABLE`，又因 `workFailures` 未收录该码被压成泛化的 `WORK_EXECUTION_FAILED` 写入反馈表。
- **下次怎么验证**：跑 `tests/integration/work-agent-revisions.test.ts` 与 `tests/integration/a2a-local.test.ts` 验证 `GET`/`POST` 授权边界不变；在 `:3000` 实际新建并执行一轮 Work 会话，确认轮询全部返回 `200`（耗时毫秒级）、无“无法获取运行状态。”提示且端到端正常回复。
- **约束层（结构）**：[`work-ui.ts`](src/lib/agents/execution/work-ui.ts)、[`task-ui.ts`](src/lib/agents/execution/task-ui.ts)、[`db.ts`](src/lib/db.ts)、[`conversation-sandbox.ts`](src/lib/agents/conversation-sandbox.ts)、[`ConversationExecution.tsx`](src/components/dashboard/work/ConversationExecution.tsx)、[`failures.ts`](src/lib/work/failures.ts)。
- **确认日期**：2026-11-27（用户反馈）。

### TP-L069：反馈截图必须捕获真实视图 DOM 并交由用户框选区域，禁止用 `textContent` 拼装伪造画布

**规则**：1）用户点击“反馈”或“反馈此问题”时，必须在跳转前捕获真实可见 DOM 视图并弹出区域框选遮罩（支持拖拽选区、移动与缩放、全屏、跳过及在反馈页重选位置），禁止直接拼接 `node.textContent` 手绘伪造截图再立即跳页丢失原界面。2）基于 SVG `<foreignObject>` 渲染真实 DOM 时，必须剔除 XML 1.0 非法控制字符（如终端输出中的 `\x1b` ANSI 转义序列）与外部 `url(...)` 资源，并掩码 `password` 输入框，避免 SVG 解析失败或污染 `<canvas>`。

- **错误与原因（2026-11-27，用户反馈“截图也有问题，可以点反馈以后用户自选截图位置”）**：旧版 `renderErrorScreenshotDataUrl` 未截取真实页面，而是抓取 `textContent` 把时间、按钮文案与消息黏连绘制成三行文本矩形，点击后立即跳转反馈页，既丢失真实界面布局也无法由用户指定截图区域。
- **下次怎么验证**：在运行中的浏览器点击侧栏“反馈”或报错条“反馈此问题”，拖拽框选局部区域并确认，检查反馈表单中预览图像与原页面局部 UI 排版一致，且点击“重新选择位置”可在原快照上重新裁剪。
- **约束层（结构＋检查）**：[`error-capture.ts`](src/lib/feedback/error-capture.ts)、[`FeedbackScreenshotCapture.tsx`](src/components/dashboard/FeedbackScreenshotCapture.tsx)、[`FeedbackClient.tsx`](src/components/dashboard/FeedbackClient.tsx)；单元回归见 [`feedback-capture.test.ts`](tests/unit/feedback-capture.test.ts)。
- **确认日期**：2026-11-27（用户反馈）。

### TP-L076：逐帧追加的正文不能交给 Streamdown 的 transition 提交，要在真实浏览器里逐帧测 DOM 增长

**规则**：正文按帧平滑输出时，Streamdown 必须同步提交块。它在 `mode="streaming"` 下默认用 transition 提交块，每帧的更新和每次增量引发的整段转写重渲染都会打断这个 transition，结果文字停住，直到输出暂停才整段跳出。判断是否平滑，要在真实浏览器里逐帧记录正文 DOM 的长度，并同时记录 SSE 增量到达的时间；单测里 hook 返回值逐帧增长，不代表页面真的在逐帧变化。

- **错误与原因（2026-12-03）**：`useSmoothText` 的单元探针显示 210 字在约 18 帧内均匀放出，但真实 Work 页面每次都整段跳出约 200 字。逐帧记录发现：hook 每帧都在调用 `setShown`，Streamdown 的块却一直停在旧内容。改用 `startTransition` 提交后问题更严重：生产构建中 SSE 每约 80ms 到一次增量，正文 DOM 却从 2 字直接跳到 587 字。后来改为传 `animated` 让 Streamdown 走同步路径，同时 `isAnimating={false}`，不启用它自带的动画插件（它会在每次渲染时把已显示字符的动画时长改成 0）。之后生产构建中同一类回合的 DOM 共变化 108 次，每次中位 6 字、最多 15 字。此外，块已经不是最后一个、`streaming` 变为 false 之后仍可能继续增长，平滑开关因此必须一旦开启就保持开启。
- **下次怎么验证**：在生产构建上，用 rAF 记录最后一条消息内各个 `[aria-live]` 区域的文本长度变化，同时包装 `EventSource` 记录增量到达时间。正文的增长步长应明显小于增量的突发量，并在增量到达后的几百毫秒内跟上。开发模式下整段转写每次重渲染约 150–300ms，用它衡量流畅度会失真。
- **约束层（结构）**：[`ConversationMessage.tsx`](src/components/dashboard/ConversationMessage.tsx) 的 `AssistantMarkdown` 是唯一的流式 Streamdown 入口，同步提交的原因写在它的注释里；未闭合代码块的状态由同文件的 `OpenFenceContext` 提供。[`use-smooth-text.ts`](src/lib/hooks/use-smooth-text.ts) 中 `paced` 一旦开启就不再关闭。
- **重渲染补充（2026-12-04）**：上一轮遗留的流式卡顿，jsdom 测量里历史消息和侧栏的渲染次数都降到 0，可生产构建里 Work 帧时长 p95 仍约 100ms。真实浏览器 CPU profile 显示主要开销是 motion 的 `measureScroll`：流式消息每次重新投影，已结束的待办和过程块拿到新对象后跟着重渲染，它们带 `layout` 的 motion 子节点在每次渲染时都会让整棵 projection 树重新测量 DOM。`ConversationTodoBlock` 和 `ConversationProcessBlock` 改为内容不变就跳过渲染之后，`measureScroll` 在 15 秒采样中从约 3.5 秒降到 83ms。剩下的开销是浏览器自身的 Paint 和 Layerize，与页面 DOM 规模有关。下次要先在生产构建里用 CPU profile 和 React 提交记录找出每次增量实际重渲染的组件，再决定改哪里；jsdom 没有布局，测不到 motion 的测量开销。
- **确认日期**：2026-12-03。

### TP-L078：每轮回复只记录本轮变化的内容，同一信息不能在同屏出现两次

**规则**：会话级状态（如待办清单）跨轮保留，回合落库时只记录本轮改动过的版本，不能用会话快照兜底填进每一轮。过程标题与其下方的步骤行只说一次：展开时步骤行已显示当前活动，标题不再重复；折叠时标题才代替步骤行显示当前活动。

- **错误与原因（2026-12-04，用户反馈“上面和下面都是一样的”）**：Work 运行中过程块默认展开，标题取最新思考标题或“正在思考”，最后一行步骤显示同一句话；同时协调器在本轮未产生待办时读取 `WorkSession.uiProjection.todos` 兜底，把首轮 5/5 清单原样写进之后每一轮，实测某会话 33 条回复都带同一份清单。
- **同日复查（2026-12-04，用户要求继续优化）**：上一轮修复后，在已有会话里仍数到三处重复。① 过程段只含一组工具、后面再跟一段思考时，展开后组标题与过程标题是同一句动作摘要，原因是判断条件按条目总数计，而不是按组数计。② 回复顶部已有「待办事项 5/5」，过程里又有 5 行「更新了待办」。③ 只有一次工具调用的过程段先显示「运行了命令」，点开后又是「运行了 …」（最近 30 天有工具调用的 94 条回复里，63 条只调用了一次）。另有 90/334 次工具调用的输出以 MCP/Pi 外壳 JSON 显示，同一段文本在 `content` 和 `structuredContent` 中各出现一次。
- **下次怎么验证**：在含多轮的真实会话中数同屏重复的清单与标题；运行中的过程块分别检查展开和折叠时标题与最后一行是否相同。改动过程分组后，再分别展开「一组工具＋末尾思考」「只有一次调用」「带待办」这三种过程段，检查相邻两行是否说同一件事；按工具统计持久化输出的形状，确认没有工具以外壳 JSON 显示。
- **约束层（结构）**：[`coordinator.ts`](src/lib/work/coordinator.ts) 只在本轮会话清单与开始时不同才落库；[`WorkTranscript.tsx`](src/components/dashboard/work/WorkTranscript.tsx) 隐藏与上一轮相同的清单（覆盖既有记录）；[`ConversationContentBlocks.tsx`](src/components/dashboard/ConversationContentBlocks.tsx) 展开时标题固定为“正在处理”，组标题按组数省略，单次调用的过程段直接显示该调用一行；[`projectContent`](src/lib/conversation/content-projection.ts) 在显示清单时去掉 `todo` 调用行；[`toolOutputText`](src/components/dashboard/ConversationMessage.tsx) 对纯文本外壳只取文本。
- **确认日期**：2026-12-04（用户反馈）。
