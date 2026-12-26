# 控制台界面与交互

使用方式和记录规则见[错题本索引](../LESSONS.md)。

### TP-L011：设置放在拥有它的对象上，复用已有控件

**规则**：动手前先确认一个设置归哪个对象管（MCP 部署、Agent 还是会话），并找到界面上已有的对应控件；需求说“在某处选择”时先看那里是否已有入口，不要在另一处另起一套平行设置。

- **错误与原因**：用户要求 MCP 工具默认全选、可指定，实现时在 Agent 设置和助手编辑器里各加了“全部工具 / 指定工具”，并新增 `toolSelection` 字段；而 MCP 工具页已有“工具访问权限”控制所有已连接 Agent 可用的工具，用户随即指出选择应在那里进行，导致字段、界面和测试返工删除。
- **下次怎么验证**：方案阶段列出该设置的现有入口（`grep` 相关字段在页面中的使用，如 `mcpToolExposure`），在回复中说明放在哪里、为何不复用已有入口；不确定时先问。
- **证据**：[工具访问权限编辑器](../src/components/dashboard/McpToolExposureEditor.tsx)、[绑定跟随目录](../src/lib/process/mcp-grant-sync.ts)、[删除字段的迁移](../prisma/migrations/20261101010000_mcp_bindings_follow_catalog/migration.sql)。
- **频道接入补充（2026-11-01）**：微信已经添加并完成配置，仍因独立的 A2A“消息渠道执行身份”开关报 `Authorize a native channel operator in Agent A2A settings first.`；用户明确不需要第二次手动启用。频道添加应绑定当前管理账户，扫码完成应自动启动，而不是耦合 A2A 委派开关。验证须覆盖入站/出站均关闭时的真实频道任务接纳、非管理员不能绑定身份，以及真实页面和 API 创建后的身份持久化；不能把工作区所有者当作未绑定记录的默认身份。证据：[频道管理入口](../src/app/api/v1/workspaces/[slug]/agent-channels/route.ts)、[原生入口策略](../src/lib/a2a/local-policy.ts)、[频道集成回归](../tests/integration/agent-channels.test.ts)。
- **确认日期**：2026-11-01（用户纠正）。

### TP-L012：移动侧栏中的 Portal 要在打开时重测位置

**规则**：浮层依赖触发器的视口坐标时，在打开时重新测量；不能把侧栏挂载或动画期间的坐标永久复用。

- **错误与原因**：系统更新面板桌面实测正常，但在 390px 宽移动侧栏内打开后，左边界为 -196px，裁掉了标题、当前版本及大部分日志；定位 hook 只监听尺寸、滚动和窗口变化，没有随浮层打开重测侧栏动画后的坐标。
- **下次怎么验证**：真实打开移动侧栏，再打开弹层，检查完整标题、两列版本和内容滚动；同时检查弹层视口边界，而不是只检查 DOM 文本存在。本次修复后左边界 14px、右边界 388px，390px 视口内完整可读。
- **证据**：[Popover 打开测量](../src/components/motion/popover.tsx)、[定位 hook](../src/components/motion/popover-position.ts)、[系统更新面板](../src/components/dashboard/SystemUpdateButton.tsx)；本次实际浏览器截图与视口边界检查。
- **Portal 变量补充（2026-12-23，体验走查）**：移动抽屉的宽度取自定义在 provider 容器上的 `--sidebar-width-mobile`，抽屉经 Portal 挂到 `body` 后取不到，宽度退化为 `auto`，实测只有 153–181px。Portal 内容用到的 CSS 变量要定义在 `:root`；验收移动抽屉时量一次实际宽度。
- **确认日期**：2026-11-01；2026-12-23。

### TP-L013：新增翻译必须同时验证新页面和已打开页面

**规则**：修改 locale JSON 后，不只看磁盘键值和新开页面；同时检查已打开页面在热更新后收到的消息及浏览器错误。不要用硬编码文案或吞掉 `MISSING_MESSAGE` 代替修正消息来源。

- **错误与原因**：系统更新新增版本、Changelog 翻译后，新开浏览器页面实测正常，但用户已打开的页面继续报告这些键缺失；此前交付只验证了新页截图，没有覆盖长驻布局中的旧消息快照。此次检查确认 `src/i18n/request.ts` 使用的两份 JSON 均已有这些键，新的页面响应和实际中英文页面均包含正确翻译，无需重复添加键或改写加载器。
- **下次怎么验证**：保留一个修改前已打开的页面，更新翻译后检查 console 和实际文案；若旧页消息未更新，执行整页刷新后再核验。不能为了修复旧客户端快照而盲目重启 runtime owner。
- **静态检查解构补充（2026-12-11，线上 10030 报 `MISSING_MESSAGE: console.plugins.env.secret (zh)`）**：`plugins/[listingId]/page.tsx` 通过 `const [..., t, ...] = await Promise.all([..., getTranslations("console.plugins"), ...])` 获取翻译器，`scripts/check-invariants.mjs` 此前仅追踪单变量声明而漏检该文件中的 `env.secret`。已补齐中英文键并扩展 [`check-invariants.mjs`](../scripts/check-invariants.mjs) 追踪 `Promise.all` 数组解构的翻译器。
- **证据**：[消息加载入口](../src/i18n/request.ts)、[长驻工作区布局](../src/app/app/[workspace]/layout.tsx)、[系统更新面板](../src/components/dashboard/SystemUpdateButton.tsx)、[`scripts/check-invariants.mjs`](../scripts/check-invariants.mjs)；2026-11-01 用户报告及 2026-12-11 10030 日志。
- **确认日期**：2026-11-01（用户报告）；2026-12-11（10030 现场确认）。

### TP-L015：嵌套浮层的 Escape 必须止于当前层

**规则**：下拉框通过 Portal 出现在弹窗中时，当前浮层处理 Escape 后必须停止事件冒泡，并恢复触发按钮焦点；不能只调用 `preventDefault()`，也不能只验证浮层从 DOM 消失。

- **错误与原因**：全站下拉重做后的 390px 浏览器验收发现，模型搜索输入按 Escape 会连同智能体创建弹窗一起关闭；旧处理仅阻止默认行为，按键继续到达外层弹窗的全局监听。即时检查还可能把正在退出的弹窗误判为仍然打开。
- **下次怎么验证**：实际打开创建弹窗及模型下拉，按 Escape 后等待焦点返回模型按钮，确认下拉关闭而创建表单仍可操作；同时验证搜索、方向键及 Enter 选择。检查浮层内其他可聚焦控件的 Escape，而不只检查搜索输入。
- **证据**：[模型选择器的根级按键处理](../src/components/dashboard/models/ModelPicker.tsx)。本次真实移动浏览器已确认 Escape 后按钮重新获得焦点、创建表单保留，并通过搜索与键盘选择更新未提交的模型字段。
- **侧栏补充（2026-11-05）**：资源菜单通过 Portal 冒泡的 Escape 会到达移动侧栏的关闭处理；菜单关闭后的无条件异步 focus 还可能抢走新确认弹窗焦点并滚回原行。菜单边界消费 Escape，仅在菜单自身持有焦点时同步恢复原行且 `preventScroll`。390px 实测菜单关闭后侧栏和分组仍展开。依据：[资源菜单事件与焦点边界](../src/components/agents/ai-sidebar.tsx)。
- **确认日期**：2026-11-01。

### TP-L016：不同日志页签不能复用上一种数据的组件状态

**规则**：同一个客户端组件按页签渲染不同数据结构时，组件身份必须包含日志类型；涉及工作区切换时同时包含工作区身份。不能依赖 `useEffect` 在渲染后清空旧结果，也不能给必需字段加空值兜底掩盖类型混用。

- **错误与原因**：用户报告 A2A 日志页报错。浏览器实测从已有 MCP 记录的页签切到 A2A，`LogExplorer` 仍持有 MCP 列表，`A2ATaskTable` 读取不存在的 `taskId` 并调用 `slice`，触发页面错误边界。直接打开 A2A 页正常；此前逐页直达验证遗漏了真实客户端切换。
- **下次怎么验证**：使用真实非空数据，点击 MCP、智能体工具、内部调用、A2A 页签往返，等待列表加载完成并检查记录类型及浏览器异常；不能只用整页导航验证。管理后台也使用相同查看器，应检查两个入口。
- **证据**：[工作区查看器身份](../src/app/app/[workspace]/observability/page.tsx)、[管理后台查看器身份](../src/app/admin/logs/page.tsx)、[旧数据读取处](../src/components/observability/A2ATaskTable.tsx)。本次浏览器已复现修复前的 `Cannot read properties of undefined (reading 'slice')`，修复后工作区四类页签往返成功，A2A 方向筛选正常提交。
- **确认日期**：2026-11-01（用户报告）。

### TP-L018：澄清选项要按用户看到的操作描述，推荐项要贴合原话

**规则**：向用户确认需求时，选项写成用户在界面上会做什么（如“在界面填写服务器地址和私钥”），不要只用内部机制名（如“管理员授权目标”）；推荐项应贴合用户原话，而不是改动最小或现有实现。

- **错误与原因**：用户要求“沙箱可以 ssh”，我把“沿用管理员授权的 SSH 目标（`TOOLPLANE_SSH_TARGETS_FILE`）”列为推荐项，用户按推荐选择后才发现本意是“有 SSH 服务器就直接在界面添加”，导致创建入口、凭据存储、运行时和文档返工。
- **下次怎么验证**：发出澄清前，逐项检查选项描述能否被不了解代码的用户读懂，并说明各选项下用户实际怎么操作；推荐理由不能只是“改动小/安全面小”，要与原话逐字对照。
- **证据**：[SSH 服务器入口](../src/lib/sandboxes/ssh-management.ts)、[凭据与网络策略](../src/lib/sandboxes/ssh-servers.ts)、[网络策略回归](../tests/integration/ssh-server-policy.test.ts)。
- **确认日期**：2026-11-01（用户纠正）。

### TP-L021：多阶段审核表单不能让 React 自动重置选择器

**规则**：保存草稿后还需审核、应用的受控表单，沿用显式 `onSubmit`、`preventDefault()` 与 `new FormData()` 的提交方式，避免 React 19 的函数 `action` 完成后自动重置表单，触发第三方选择器的 reset 回调。

- **错误与原因**：双模式子智能体在实际 `:3000` 页面保存原生并发 2、深度 1 后，PUT 已正确持久化，界面却回退到深度 3、重新标脏且审核区消失。React 自动 reset 触发 Radix Select 的初始值回调；该回调不检查 `defaultPrevented`，仅拦截 `onReset` 不能解决。
- **下次怎么验证**：实际改动非默认下拉值，跨页签返回后保存，等待权限审核出现并确认选择值未回退、未重新标脏；点击应用后重开页面核对已应用修订，再验证取消不落库。不能把 HTTP 200 或数据库草稿正确当成整个设置流程成功。
- **证据**：[Agent 设置表单](../src/components/dashboard/agents/AgentSettingsForm.tsx)、[共享 FormSelect](../src/components/ui/FormSelect.tsx)；复用既有 AssistantEditor 的显式提交流程，不修改 vendored Radix 源码。
- **快照传输补充（2026-11-05，真实保存验收）**：Office 技能的 XML 附件以 U+FEFF 开头，Prepare 的正确摘要跨 Flight 后对应内容少一个字符，发布抛出 `AGENT_SKILL_CHECKSUM_MISMATCH`；纯 JSON／数据库回归均未触发。审核 action 返回完整 `configJson`，客户端解析后继续现有审核与 CAS 提交，不放宽校验或改写原始内容。真实生产页面保留五个技能完成保存，发布 v7；下次验收须包含带 BOM 的长附件并完成浏览器 Prepare → Apply 往返，不能只验证捕获函数或普通短文本。
- **插件来源补充（2026-11-05，用户报告）**：新增私有来源失败时，React Action 正常返回错误状态仍触发 reset，文本和 PAT 被清空；只在冒泡阶段 `preventDefault()` 后，Radix 原生监听仍把“私有”改回“公开”。`PluginActionForm` 在失败的 reset 捕获阶段同时阻止默认行为和传播，成功仍允许重置。隔离数据库上的真实页面已验证仓库格式拒绝、GitHub 拒绝 PAT 后全部输入保留，以及真实公开来源注册成功后表单清空并可读回记录；原生产失败输入已丢失，不能把格式错误推测为已确认的 PAT 权限问题。下次必须检查实际提交的可见性、失败后 PAT 是否保留，以及成功重置，不只检查错误文案。依据：[插件表单](../src/components/dashboard/plugins/PluginForms.tsx)、[来源校验](../src/lib/plugins/sources.ts)。
- **确认日期**：2026-11-02（真实浏览器验收）。

### TP-L028：插件说明必须同时检查制品与展示入口

**规则**：插件详情应展示所选不可变版本中的 README；不能以资源路径清单替代说明，也不能从浮动分支补读后冒充该版本内容。缺少 README 时明确说明，不伪造作者文档。

- **证据**：2026-11-03 用户指出插件详情没有 README。指定的 `omp-import-agents` 版本实际只有 `package.json` 和 `import-calc.md`，页面也没有文档展示区。现已增加介绍／资源／配置分区，并将 README 纳入官方模板校验；官方 OCR 插件补文档同时递增版本，不改写旧发布。
- **下次怎么验证**：分别用含 README 和不含 README 的真实发布检查详情页，切换版本、资源及配置页；在手机宽度检查文档与搜索栏，不能只看构建通过。本次 390px 验收同时发现筛选器挤窄搜索框，已改为手机端搜索独占一行。依据：[插件详情](../src/app/app/[workspace]/plugins/[listingId]/page.tsx)、[安全文档渲染](../src/components/dashboard/plugins/PluginReadme.tsx)。
- **同次链接验收补充**：官方 README 已正常显示，但 `skills/ocrplane-cli/SKILL.md` 这类不带 `./` 的相对链接在 `rehype-harden` 阶段先变成 blocked，后续 `urlTransform` 无法恢复。为净化器提供固定提交的文档基准 URL，仍保留原 HTML sanitize 和协议限制；回归同时检查链接、图片的提交固定及 script／iframe／活动 URL 被拒绝。依据：[README 回归](../tests/unit/plugin-readme.test.tsx)。
- **连续历史补充（2026-11-04，用户纠正）**：初版更新日志只展示所选版本，用户要求向下连续阅读历史。更新日志应按新到旧连续排列，版本导航只负责定位，不应把它当成 README 的单版本预览。下次使用多个长版本说明实际滚到最旧版本并检查移动端；本次以真实页面组件和 12 个版本的受控数据完成桌面、390px 浏览器滚动验收，数据来源为临时 fixture，未冒充线上端到端验证。

### TP-L029：消息组件接入须验证实际复制与生产 CSP

**规则**：消息展示更换为现成 UI 组件后，仍须实际点击正文、代码和工具结果的复制入口，检查剪贴板内容及权限拒绝回退；在生产 CSP 下检查代码高亮，不能只以按钮出现和构建通过判定可用。

- **证据（2026-11-03）**：助手输出验收时，正文已有复制回退，但新接入工具和代码块组件直接调用 Clipboard API，浏览器报 `Write permission denied`；代码高亮默认 WebAssembly 引擎被现有 `script-src` 拦截。工具输入标签还因误用 `console.work` 而显示词典键名。
- **修复与下次检查**：代码块和工具结果复用 [CopyButton](../src/components/dashboard/CopyButton.tsx)，[高亮器](../src/components/agents/agent-code.tsx) 使用 JavaScript 正则引擎，不放宽 CSP；工具标签复用 `console.agents`。用真实联网工具结果与 Markdown 代码块检查折叠、解包、复制原文、翻译及控制台错误，并分别验证创建和切换分支入口。
- **验收补充**：点击后等待“已复制”，再读取原生 `navigator.clipboard.readText()`；本次浏览器工具的剪贴板 shim 曾返回旧哨兵值，而原生 API 已读到 `const ready = true;`。选择器须限定代码块，不能以 `button.absolute` 误点侧栏折叠把手；翻译命名空间以实际词典路径为准，复制词条位于 `common.copy`。
- **发送生命周期补充（2026-11-04，用户纠正）**：用户指出已发送内容仍留在输入框，执行进度、复制按钮和模型位置没有真正对齐智能体。根因是 `await chat.sendMessage()` 等待整段执行流结束后才清空输入，期间输入的下一条草稿还会被结尾清空。提交时须先冻结本次内容并清空编辑器，结束时不能再覆盖新草稿；等待首个模型事件时也须有执行进度。复用智能体的 `ConversationActivity`、`StreamingResponse`、消息头元数据和 `MessageFooter`，而非只仿造按钮外观。回归在受控未结束的流中检查立即清空，并在完成后检查下一条草稿仍在；现已纳入 `tests/unit/workspace-assistant-chat.test.tsx`。
- **真实刷新补充（同日验收）**：真实模型流结束后，分支的 `activeMessageId` 改变了 `AssistantConversation` 的 React key，父组件刷新导致重挂载，仍清空执行期间写下的草稿。未发送文本须按会话保存在父层；回归须在完成回调触发重挂载后重新查找输入框，不能只断言已脱离 DOM 的旧元素。依据：`WorkspaceAssistantChat.tsx` 的会话 key 与 `tests/unit/workspace-assistant-chat.test.tsx` 的完成后草稿回归。
- **执行阶段补充（2026-11-04）**：会话已接纳、连接已建立或收到流 start 都不能证明模型已生成内容。分别追踪排队、准备、真实 provider 请求、首个内容与工具执行；工具后再次请求模型时回到等待阶段。使用真实 Pi／OMP `bash` 回合及助手会话观察阶段切换，并在 OMP 工具运行中刷新验证快照恢复；助手持久化回归暂停首个模型输出，检查等待阶段、游标重放及历史不受污染。依据：`src/lib/agents/execution-stages.ts`、`src/lib/chat/execution-stage.ts`、`tests/integration/chat-background.test.ts`。
- **准备耗时补充（2026-11-04，用户反馈）**：真实热会话暴露逐文件 tracked Docker exec 的固定开销；宿主脚本批量写入后，Pi／OMP 的准备等待下降，但不能省略每轮可信源码覆盖和完整性校验。性能比较须分开冷启动、热轮次与远程发现耗时；本次助手远程 `tools/list` 从约 0.4 秒波动到 1.4 秒，不能把总准备时间变化全部归因于本地并发修改。验收同时执行真实原生工具，不能只观察阶段标签。
- **创建就绪补充（2026-11-04，用户纠正）**：用户向已创建的 OMP Agent 只发“你好”，首轮沙箱仍在下载 276,244,656 字节二进制，文件写入持续约 539 秒。创建／发布必须在数据库事务外先完成固定运行时制品准备；聊天仅从已校验的服务端缓存本地分发，并在沙箱离线校验，不能把首次网络安装藏在“准备中”。失败回归检查 Agent、沙箱及 Deployment 未残留；验收须使用刚创建 Agent 自己的全新沙箱执行真实原生工具，再检查第二轮二进制未被重写，不能把已有 Agent 热会话或提示词中的哨兵文字当成功结果。依据：`src/lib/agents/omp-runtime.ts`、`scripts/omp-install.mjs`、`tests/integration/agents-mutations.test.ts`。
- **Pi 冷安装补充（同日实测）**：不能用已有 SDK 的热沙箱证明离线安装正常。全新沙箱暴露合法主目录别名被缓存路径检查拒绝，以及 `FileHandle.createWriteStream({ autoClose: false })` 的流结束后 `FileHandle.close()` 未收尾；流改用显式 fd，主目录先取 canonical path。验收从固定镜像真实导出制品，在禁网、只读根容器完成离线安装并执行版本检查，再由新建 Pi Agent 实际完成首次和第二轮 `bash`，从原生 JSONL 核对成功的 toolResult。测量分开记录：本次 Pi 首轮准备 25.51 秒、热轮 1.35 秒，OMP 热轮 3.80 秒；不能把共享缓存就绪称为首轮无等待，或把供应商 503 算成本地安装耗时。依据：`src/lib/agents/pi-runtime.ts`、`scripts/pi-sdk-install.mjs`、真实 Work 与原生会话记录。
- **2026-11-05 冷准备优化（用户再次反馈慢）**：固定 SDK 的 14,106 个文件、约 119 MB 在独立禁网容器中安装需 10.05 秒；逐文件流式复制再逐文件流式校验重复创建大量 stream。专用安装进程改用 256 KiB 复用缓冲区做文件复制与摘要，保留归档摘要、路径／链接验证及安装后完整校验，同一制品安装降到 3.22 秒。全新 Pi Agent 真实首轮准备 11.05 秒，闲置后会话重启 2.60 秒、紧接热轮 0.99 秒，三轮均有成功原生 bash 结果。下次须单独测量离线安装与端到端阶段；不能把安装提速比例当成整个首轮比例，也不能把仍需沙箱启动、资源加载和远程发现的首轮称为零准备。依据：`scripts/pi-sdk-install.mjs`、Work `cmw36flzj004h9mmqlccxj02j`。
- **2026-12-03 首轮宿主冷启动（用户再次反馈 10030 首轮约 10 秒）**：上一轮优化未按阶段拆分首轮耗时。按 `data-work-timing` 阶段时间戳和 Docker events 拆分后，Work 预热已把沙箱接纳压到约 0.3 秒（未预热约 4 秒：卷初始化辅助容器 0.8 秒、gVisor 启动 0.6 秒、环境同步和 DNS 探测 0.9 秒），剩余主耗时在 Pi 宿主冷启动：同一沙箱杀掉驻留宿主后，准备完成到 `model_request` 从 0.66 秒升到 4.19 秒；其中 gVisor 内导入 SDK 1,715 个模块需 2.0–2.9 秒（runc 0.85 秒），5,149 次模块解析占约 1.6 秒，Node 编译缓存无效。改为 Work 预热沙箱就绪后启动 standby broker，预先导入 SDK，首轮 job 再把该进程交接为宿主；真实 gVisor 回放中，冷启动到 `model_request` 为 2.5–3.0 秒，standby 提前 6 秒就绪时为 0.61 秒，只提前 1 秒时为 1.92 秒。约束层：结构（standby 只接受同一 broker 摘要和同 statePath 的首个 job，cwd、node 参数不一致时回退普通启动）＋检查 [`native-runtime-session.test.ts`](../tests/integration/native-runtime-session.test.ts) 的 standby 用例。下次性能问题先取阶段时间戳和容器事件，再选优化点；模型首字延迟（本次 2–4 秒）属于供应商，不计入本地准备。依据：`scripts/native-runtime-session.mjs`、`src/lib/agents/sandbox-runtime/pi-exec.ts`、`src/app/api/v1/work-sessions/prewarm/route.ts`。
- **2026-12-05 会话 MCP 发现（用户反馈 10030 Work 开头准备很长）**：按 `runtime.state`／`mcp.rpc` 时间戳拆分，`routeros-mcp` 会话容器启动 2.9–4.7 秒后，每次 `tools/list` 还要 2.24–2.31 秒（72 小时内 6 次）。原因是发现时带了 `callbackContext`，请求走桥接的 `/session`，每次在容器里另起一个 MCP 进程，单是导入 Python `mcp` SDK 就要 1.3–2.3 秒；进程内工具目录缓存又只在服务未启动时使用，部署重启后也会丢失。现在发现改走已初始化的主进程，目录按定义、镜像、运行时文件、凭据和放置位置的 MAC 持久化到 `McpSessionToolCatalog`，服务启动中也直接返回，工具调用前同样复用。Work 的会话 MCP 以 A2A context 区分，而 context 在提交时才创建，所以预热只覆盖沙箱和 Pi 宿主；输入框一打开就预热。约束层：结构（[`session-mcp-tool-catalog.ts`](../src/lib/process/session-mcp-tool-catalog.ts) 是唯一的缓存入口，凭据只进 MAC）＋检查 [`session-mcp-lifecycle-catalog.test.ts`](../tests/unit/session-mcp-lifecycle-catalog.test.ts) 要求发现走主进程、调用走会话。下次先看 `mcp.rpc` 的 `tools/list` 耗时，不要把 MCP 进程启动算成模型或沙箱耗时。
- **2026-12-06 远端 MCP 与过期预热（用户反馈“准备时间还是很长”）**：上一轮只按一个使用会话容器 MCP 的 Agent 验收，没有统计其他 Agent 用的 MCP 类型。这次的 Work 提交后约 9.8 秒才发出模型请求：沙箱启动 2.7 秒，Pi 宿主冷启动 2.6 秒，远端 MCP `trilium` 的 `tools/list` 2.9 秒。远端 MCP 没有会话目录缓存，每轮发现、每次工具调用前都要现场列一遍（72 小时内 67 次，平均 1.5 秒），而且同一部署的操作排在一个队列里，会互相阻塞。预热没生效是因为输入框 3 小时前打开时已经预热过，回到新建页面时不再续期，直到开始输入才重发，这时离发送只剩 0.47 秒。修复：远端 MCP 也写入 `McpSessionToolCatalog`，键里额外加上地址和传输方式；命中缓存时，在后台按部署每 5 分钟最多刷新一次。输入框打开、窗口重新获得焦点或开始输入时，只要预热已超过续期时间就重新预热。下次先按部署汇总 `mcp.rpc` 的 `tools/list` 次数和耗时，覆盖所有 MCP 类型；预热要用“打开后搁置、再回来”的路径验收，不能只看首次打开。

### TP-L032：沙箱分类按用户用途，不暴露内部生命周期记录

**规则**：界面只区分智能体沙箱与外挂沙箱；环境模板和历史迁移副本是内部记录，不作为并列资源分类或计入当前沙箱数量。运行状态必须来自实际执行沙箱，不能用模板的停止状态代表智能体不可用。

- **证据（2026-11-04，用户纠正）**：修复“列表全是停止”时，初版改为执行、模板、外挂、历史四类，用户明确要求只保留智能体和外挂两类。真实工作区只有 6 个当前执行沙箱，但另有 10 个模板和 47 条历史记录，暴露内部分类会放大资源数量并增加理解成本。
- **下次怎么验证**：用同时存在模板、当前执行环境与迁移副本的工作区核对两个分类及计数；在另一 Work 标签执行真实原生工具，返回列表确认对应智能体行自动更新，而非新增一个副本。自动关闭开关另以独立数据库和真实 Docker 验证：模拟该临时记录空闲 16 分钟，关闭时仍运行，重新开启后同一容器停止，不改生产时钟或用户资源。
- **依据**：`src/app/app/[workspace]/sandboxes/page.tsx`、`src/lib/sandboxes/queries.ts`、`src/lib/agents/conversation-sandbox.ts`、`tests/integration/sandbox-queries.test.ts`。

### TP-L033：会话列表改版必须验收资源菜单与失败反馈

**规则**：统一侧栏后逐类核对普通聊天、渠道和 Work 的操作权限；自定义菜单不能遗漏既有删除入口或以默认菜单回退暴露无效操作。失败的表单提交不能闪现成功状态。

- **证据（2026-11-04，用户反馈）**：线上普通聊天菜单只返回移动按钮，后端删除 action 仍存在却未接入。实际执行线上发布包的菜单回调，仅得到 Move up/down；恢复删除后，独立数据库中的真实浏览器完成取消、确认删除、正确 Agent 跳转和保留其他会话。运行时未就绪时错误显示在弹窗，另修正 SubmitButton 未传 error 导致短暂显示 Saved 的误导。
- **Work 删除与长列表补充（2026-11-05，用户反馈）**：原归档后整页跳转会重建侧栏，默认展开状态也随列表重挂载丢失；后端 `take: 100` 另会静默截断历史。改为确认后经既有生命周期真正删除、局部移除和受控展开，仅删除当前项时客户端导航。110 条会话夹具实测尾部可浏览和搜索；删除非当前项保留 URL、文档实例及两个 Agent 展开，滚动只随被删行高度调整；当前项删除切到下一会话，409 保留行与错误弹窗。真实 Docker 回归确认仅清理目标目录／附件，保留共享容器和其他会话。依据：[Work 删除集成回归](../tests/integration/work-session-deletion.test.ts)。
- **首次预览纠正（2026-11-05）**：上一轮把“不反复点更多”误解成初始铺开全部，用户再次明确首次只展开前几项。首次预览与完整历史可访问是两个独立要求；改为每 Agent 前 5 条加当前项、列表尾部一次展开全部，搜索仍查全部历史。28 条夹具实测首次 5 条、一次展开 28 条、收回 5 条，搜索第 28 条后恢复 5 条；验收必须覆盖全新初始状态，不能只证明全部记录能访问。
- **顺序跳动补充（2026-11-07，用户反馈）**：Work 列表按 `updatedAt` 排序，旧会话更新标题或状态后跳到最前，切换和后台刷新又采用新顺序。独立数据库回归先复现更新后的移位，再改为 `createdAt desc, id desc`；普通会话补上相同时间的 ID 次序。真实浏览器检查三个 Work 来回切换、旧会话更新后刷新，以及拖动排序后刷新，位置保持预期。下次列表验收须覆盖活跃更新和时间戳相同的记录，不能只看初始顺序。依据：[排序回归](../tests/integration/work-session-deletion.test.ts)、[Work 查询](../src/lib/work/sessions.ts)。
- **下次怎么验证**：在独立数据库实际删除一次性聊天、取消另一个聊天，检查渠道无删除入口；拖动排序后刷新核对持久顺序，不能只检查菜单文案或后端函数存在。
- **依据**：`src/components/dashboard/work/WorkspaceWork.tsx`、`src/components/agents/ai-sidebar.tsx`、`src/lib/agents/actions.ts`。

### TP-L036：输入框工具菜单只用一个面板，+ 与 / 行为一致，子步骤在原面板内进行

**规则**：输入框的工具入口（+ 按钮、`/`、固定在工具栏的快捷按钮）共用 `src/components/dashboard/composer-menu.tsx`。面板贴在输入框外框上方，不遮挡文本区；MCP 资源、提示词（含参数表单）和服务器状态都在同一面板内逐级进入，不额外弹出全屏或居中弹窗。

- **证据（2026-11-06，用户反馈）**：上一版精简后，+ 弹层锚定在按钮上并盖住了输入框；+ 和 `/` 显示的列表不同；点 MCP 先弹出居中的选择窗，再打开另一个大小不同的选择窗。三个输入框各自维护一套菜单和三个 Mcp*PickerButton 弹窗。现在 + 等同于在光标处输入 `/`，取消时连同插入的 `/` 一起删除；解析结果晚于关闭到达时不再写入输入框。
- **频道入口补充（2026-11-07，用户反馈）**：频道操作继续使用独立居中弹窗，在已有设置弹窗中逐级操作时叠加过深。凭据、访问权限、日志、历史、迁移、删除统一切换为频道面板内视图，返回和取消只退出当前子视图，不复用会关闭外层的 `DialogCancel`。真实浏览器从 Agent 设置逐一进入六类操作，桌面可见弹窗保持一层；390px 下无横向溢出，并通过隔离数据库验证新增、保存、删除。下次验收必须从实际嵌套入口进入，检查可见弹窗数量及取消后外层仍打开，而非只单独挂载子组件。证据：[频道视图](../src/components/dashboard/agents/ChannelDetailPanel.tsx)、[频道操作](../src/components/dashboard/agents/AgentMessagingPanel.tsx)。
- **同日展示返工**：仅把弹窗替换为面板仍未解决平台标题重复、列表缺少连接辨识度和六个图标挤在一行的问题，用户再次要求优化。改为默认全部连接、平台筛选、单行展开、详情标签和更多操作，次要配置折叠。验收除弹窗层数外，还须用多平台连接检查默认可见性、主操作可识别性、展开时其他连接保留，以及桌面／390px 下的字段与操作布局；不能把“没有嵌套弹窗”等同于展示优化完成。
- **配置与观察职责纠正（同日）**：用户进一步要求设置只保留基础和权限；对话记录与日志迁至频道观测页，通过会话链接查看执行过程。验收须确认原设置中不再残留历史／日志标签，普通频道与 A2A 都在任务完成前显示真实工具和文本，而不是仅轮询已落库回复。
- **下次怎么验证**：在智能体任务、智能体会话、助手三个输入框里，分别用 + 和 `/` 打开菜单并比较选项；用 `getBoundingClientRect` 确认面板底边在输入框外框之上；走一遍 MCP 提示词→参数表单→插入；按 Esc 和点外部关闭后，检查没有残留的 `/`、没有新开 `role=dialog`；390px 宽度下再看一次。
- **依据**：[共享菜单](../src/components/dashboard/composer-menu.tsx)、[MCP 视图](../src/components/dashboard/composer-mcp-menu.ts)、[Work 输入框回归](../tests/unit/work-composer.test.tsx)。
- **确认日期**：2026-11-06；2026-11-07。

### TP-L040：要在控制台展示的日志属性，不能挂在 Agent 范围的事件上

**规则**：`recordEvent` 遇到带 `agentId`（含继承的日志上下文）的事件，会把 attributes 收窄为数值遥测，防止 Agent 内容进入元数据。需要按属性聚合展示的运维事件（如发送人 ID），要在不带 agentId 的独立上下文中记录；测试 fixture 必须和真实连接一样绑定 Agent。

- **证据（2026-11-06，频道重设计验收）**：`channel.sender_rejected` 的集成测试使用未绑定 Agent 的连接，属性完整，测试通过；在 :3000 上对已绑定 Agent 的真实连接调用准入后，两条拒绝日志的 `attributes.data` 都是 `{}`，控制台“最近被拒绝的发送者”因此始终为空。同一轮验收还发现查询读取的是 `attributes->>'userId'`，实际字段在 `attributes->'data'` 之下。现改为以 `withLogContext({ workspaceId, channelId }, …, true)` 记录、按 `data` 读取，回归 fixture 已绑定 Agent。
- **下次怎么验证**：新增依赖日志属性的控制台视图时，用绑定 Agent 的真实连接写一条事件，直接查 `LogEvent.attributes`，再在页面确认列表有数据；回归见 `tests/integration/agent-channel-access.test.ts` 的 “denies v2 empty allowlists”。依据：[事件脱敏](../src/lib/observability/events.ts)、[准入记录](../src/lib/agents/channel-sender-access.ts)。
- **确认日期**：2026-11-06。

### TP-L044：流式输出中的折叠状态只由读者改变

**规则**：对话输出的过程组、工具步骤等披露不随运行状态自动展开或收起；运行中用一行标题反映当前步骤，内容只在读者点击后挂载。验收看真实流式回合的布局指标，不只看完成后的截图。

- **证据（2026-11-10，用户反馈“工具调用和输出堆在一起、窗口一直跳动”）**：共享渲染器让过程组运行时展开、完成后收起，每轮工具后正文开始又触发一次收起；vendored `ToolResult` 在状态变为 running 时也会自动展开。连续同名工具行只显示“bash Completed”，无法区分。改为默认折叠、仅点击切换（用捕获阶段标记过滤组件自身的状态驱动回调）、工具行显示参数摘要、思考两行预览后，真实 Work 三次 `bash` 回合测得 CLS 0、`aria-expanded` 自动变化 0 次、滚动高度回缩 0 次。另发现展开披露会暂停 `MessageScroller` 跟随，助手和 Work 发送新消息后未恢复；已与智能体对话一样在发送时恢复跟随。
- **下次怎么验证**：真实回合中用 `PerformanceObserver('layout-shift')`、`aria-expanded` 变更计数和滚动容器高度回缩次数取证；先展开一个旧披露再发送，确认新输出仍跟到底部。依据：`ConversationContentBlocks.tsx`、`tests/unit/workspace-work-failures.test.tsx`。
- **点击切换复发（2026-11-10，线上用户反馈“工具调用不能正常折叠展开”）**：上述捕获阶段标记用 `queueMicrotask` 复位。React 的捕获与冒泡处理分属根节点上的两个原生监听器，真实点击在两者之间会清空微任务，`onOpenChange` 到达时标记已复位，工具行永远打不开；单元测试的程序化 `click()` 在同一脚本栈内执行，微任务不会提前运行，所以测试通过。改为 `setTimeout(0)` 复位。本地真实浏览器（CDP 输入）先复现微任务版点击后 `aria-expanded` 仍为 false，修复后打开／收起均生效。下次凡依赖事件阶段之间的时序，必须用真实浏览器输入验收，不能只用 Testing Library。
- **约束层（结构）**：`ConversationContentBlocks.tsx` 以受控 `open` 渲染工具披露，不订阅状态驱动的 `onOpenChange`；只处理自身标题按钮的点击，不再靠微任务或定时器判断事件来源。仍须在真实浏览器验收流式期间的点击和布局。
- **正文顺序补充（同日）**：#201 只修了助手对话；Work 的实时视图把全部正文拼在活动之后，持久化又只存任务最终结果为末尾一段文本，于是工具调用和正文各自堆在一起。实时活动现记录开始时的正文偏移，`interleaveLiveText` 按偏移穿插；协调器按到达顺序记录正文片段，与最终结果去空白后一致时按序持久化，否则仍追加在末尾。已持久化的旧消息无法可靠拆分，保持原样。真实 Work 两次 bash 回合的实时和刷新后结构均为“思考｜正文｜工具｜正文｜工具｜正文”。依据：[协调器](../src/lib/work/coordinator.ts)、[输出通道](../src/lib/work/run-control.ts)。
- **推理摘要补充（2026-11-16，用户反馈“流式输出很奇怪”）**：OpenAI Responses 的推理摘要是 `**标题**` 加可选正文，常常只有标题；思考步骤按纯文本渲染，星号原样可见，仅有标题的 reasoning 连续占行。工具行摘要从头截 120 字符，而会话目录前缀就占 102 字符，两次 `read` 只剩相同的 `/.toolplane/runtim`。现在标题作为运行中的状态行，紧跟其他推理的裸标题不占行，路径摘要去掉会话与运行时前缀并保留尾部。验收时先用 chat-completions 协议的脚本化模型回放，标题状态行正常；换成 Responses 协议后 reasoning item 立即结束，标题被“生成中”阶段标签盖住，才把标题优先级调到阶段标签之前。下次推理展示须用与线上相同协议的流验收，覆盖仅标题、连续多个 reasoning item、标题加正文，并在运行中采样状态行文本，不能只看结束后展开的结果。本次经助手对话和本地脚本化 Responses 端点走完真实服务端链路，未做 Work 沙箱回合。依据：`splitReasoning`（`src/lib/conversation/content-blocks.ts`）、`ConversationContentBlocks.tsx`。
- **频道补充（2026-11-17，用户反馈“回复挤在一堆”）**：Work 已按工具偏移穿插正文，频道流式进度却仍把整轮 text_delta 拼成一段编辑进同一条消息，跨工具的多段说明首尾相连、无分隔。参照 Hermes 的工具边界分段（[hermes-agent 8dee82e](https://github.com/NousResearch/hermes-agent/commit/8dee82ea1e1783b95b380f074386c7a9c5cf376c)），实时输出另记不随插话重置的顶层正文分段，频道在每次工具调用前定稿当前消息、后续正文另起新消息，最终回复只发送未发出的部分。下次新增任何正文消费方（频道、通知、导出）都要处理工具边界，不能直接消费拼接后的 `text`；回归见 `tests/unit/agent-channel-delivery.test.ts` 的工具调用分段用例。

### TP-L050：界面不暴露存储单位和内部 ID，概念按用户要做的事命名

**规则**：控制台展示金额、版本和状态时，换算成用户熟悉的单位（美元、`v3`、本地化时间、翻译后的失败原因）；存储格式（micro-USD、cuid、原始错误码）只留在 API 和数据库。多步骤功能按实际流程排列，并标出待处理数量。

- **证据（2026-11-12，用户纠正）**：自进化面板直接让用户输入“每月预算（微单位）”，显示修订 cuid、记录内部版本号 `v2`、原始 `failureCode` 和 ISO 时间；六个页签平级，读取失败时还显示写操作的“无法确认操作结果”。用户指出“很多概念不清晰”。改为美元输入（提交时换算 micro-USD）、`v3` 版本号（设置接口附带修订号映射）、按流程编号的步骤和待处理角标、本地化失败原因；基于旧版本的建议直接标为过期，不再提示“刷新重试”。
- **下次怎么验证**：新增管理界面时，逐个字段检查是否出现存储单位、内部 ID 或未翻译代码；用真实数据在浏览器里走一遍完整流程（本次：保存 $2.5 后库内为 2500000，批准建议后显示“候选版本 v4”，停止灰度落库为 `stopped`）。依据：[自进化面板](../src/components/dashboard/agents/AgentEvolutionPanel.tsx)。
- **确认日期**：2026-11-12（用户纠正）。

### TP-L051：新增会话内容块必须同步历史导出

**规则**：增加内容块联合类型时，同步更新界面和 Markdown 导出的分支；rewind 的保留报告与 handoff 的摘要都应出现在历史导出中，并沿用凭据脱敏。

- **依据**：[会话导出](../src/lib/agents/conversation-export.ts)、[导出回归](../tests/integration/conversation-export.test.ts)。
- **约束层（结构）**：界面和导出共用 [`projectContent`](../src/lib/conversation/content-projection.ts)，新增块与过程步骤须补齐穷尽分支。

### TP-L053：精简界面要减少同屏元素，不是给它们加分组

**规则**：导航或表单“太多”时，先减少同一时刻可见的条目和文字（分层、合并、删除重复标题与常驻说明），不要靠再加一层组名或描边来“整理”；全站视觉令牌（描边、底色）的改动先给用户看效果再定，不以单一指标自行加重。

- **证据（2026-11-16，用户纠正）**：智能体设置原有 19 个平铺页签，首次整改只在左侧加了 5 个组名，可见行数反而从 19 增至 24；同一改动把全站输入框描边提高到 3:1，表单页的描边比文字还醒目。用户反馈“太繁琐，看花眼”。改为左侧 5 项加顶部子标签（任意时刻可见导航文字不超过 10 个），删除 11 个页签顶部重复的标题、徽标和说明段，描边在用户确认后改为浅底色加约 1.6:1 的细边。
- **复发（2026-11-17，用户纠正）**：左侧 5 项＋顶部子标签仍是两级 19 个入口，用户反馈“不太简易方便”；「内置工具」按 read／edit／memory_retain 等 24 个工具名逐个勾选，用户指出“展示给用户的应该是功能”。按用户选定方案改为单级 5 项、无子标签的分段页面；内置工具合并为 10 个功能开关（工具名只留在数据和运行时），能力页只列已添加的 MCP／技能／插件／子智能体，「添加」再弹出选择。层级拆分不等于精简：用户要逐个点开子标签才能看完一组，仍算繁琐；面向用户的开关以“能做什么”为单位，不以实现单位（工具、进程、接口）为单位。
- **同日补充（用户纠正）**：弹窗本身不宽，模型、思考强度、审批模式、最大轮次等短值控件却都占满整行，侧栏又被分隔线切成三块，用户反馈“整体观感不好”“不要分成这么多块”。短值控件改为 `DialogField layout="row"`：标签在左，控件按内容宽度放在右侧（模型选择 `w-72`、下拉 `w-40`、数字 `w-24`），只有名称、描述、指令保持整行；控制台侧栏合为一列连续菜单。弹窗内只有自由文本才占整行，分组靠留白，不加边框或分隔线。
- **同日图标补充（用户纠正）**：用户反馈分项侧栏“很丑很空”后，整改把弹窗缩到 `max-w-5xl`、按留白分组、为空列表加空状态，同时给 19 个侧栏项各加了一个 lucide 图标；用户随即要求“把 icon 去掉”。逐项图标同样是同屏新增元素，与文字标签重复，不能用来解决“空”。保留缩小弹窗、空状态，侧栏只留文字。下次处理“空”或“丑”时，先缩小容器、补齐真实内容的空状态，不加装饰性图标；整改前后同样数一次同屏元素。
- **侧栏间距、滚动条与动态加载补充（2026-11-26，用户反馈）**：① 主侧栏 `WorkspaceSidebar` 的分组带 `mt-3`、设置侧栏 `DialogNav` 的分组带 `pt-2`，在无组标题时让智能体／知识库下方以及设置侧栏项之间出现明显断层，统一移除分组额外间距，保持连续等距；② `.sidebar-scroll` 仅配置了标准 `scrollbar-color: transparent transparent`，在 Chromium/WebKit 下一旦配合 `::-webkit-scrollbar` 或默认滚动样式会常驻显示滚动条，且 `DialogNav`、知识库与模型供应商侧栏未接入 `useSidebarScroll`；统一补齐 `.sidebar-scroll::-webkit-scrollbar-thumb` 默认透明、仅 `data-scrolling="true"` 时显色，并将所有侧栏滚动容器接入 `useSidebarScroll`；③ `AgentSettings` 对 `AgentMessagingPanel`、`AgentA2APanel`、`RevisionChangelog` 使用无 `loading` 占位的 `next/dynamic`，首次点击对应设置侧栏项时 Suspense 向上冒泡到工作区 `loading.tsx`，导致居中加载条出现且整个设置弹窗被卸载消失（`AgentA2APanel` 的 `?settings=subAgents` 原生锚点跳转也会触发整页导航加载）；同时 `@modal` 并行路由槽缺少自己的 `loading.tsx`，打开或关闭拦截弹窗回到 Work／智能体界面时，Next.js 会用工作区级 `WorkspaceLoading`（`min-h-[50dvh] flex-1`）包裹 `{modal}` 槽，在 `<main>` 底部渲染半屏加载块并把整个智能体界面往上推。设置弹窗内的分栏面板统一改为静态导入，内部页签切换直接调用状态回调，并为 `@modal` 增加返回 `null` 的 `loading.tsx` 避免并行槽占位挤压主视图。
- **下次怎么验证**：整改前后各数一次同屏可见的导航项、标题和说明段数量，以及看完一组配置需要的点击次数，两者都没有下降就不算精简；逐页检查是否存在与页签同名的标题，以及是否向用户暴露工具名、内部 ID 等实现单位；检查主侧栏与设置侧栏相邻项间距一致、静止时滚动条拇指透明且滚动后自动隐藏、点击智能体设置侧栏所有分区均在弹窗内即时切换且开关弹窗回到主界面时 `<main>` 底部不出现 `@modal` 槽的加载占位；令牌改动在深浅主题的表单密集页（设置、部署弹窗）截图给用户确认。依据：[设置外壳](../src/components/dashboard/agents/AgentSettings.tsx)、[并行弹窗加载边界](../src/app/app/[workspace]/@modal/loading.tsx)、[主侧栏](../src/components/workspace/workspace-sidebar.tsx)、[弹窗导航](../src/components/dashboard/dialog/DialogParts.tsx)、[滚动条样式](../src/app/beui.css)、[字段令牌](../src/app/globals.css)、[功能映射](../src/lib/agents/runtime-kind.ts)。
- **确认日期**：2026-11-16（用户纠正）；2026-11-17（用户纠正）；2026-11-26（用户反馈）。

### TP-L054：汇总耗时不能贴在某个条目旁边

**规则**：整轮、整组等汇总时间只放在汇总位置（回复头部），并能展开到逐步明细；每个步骤只显示它自己的起止耗时。界面上与某一行相邻的数字会被读成那一行的数据。

- **证据（2026-11-17，用户反馈）**：线上 Work `cmwkdtbz603sv01pj8xndhxrp` 的持久化记录中每个工具 `durationMs` 在 117ms–22.6s 之间，整轮 `data-work-timing.durationMs` 为 135229ms；正文把回复切成多个过程组，整轮耗时作为 `headerExtra` 挂在最后一个过程组标题上，而该组只含一个工具，用户以为该工具占用了 135s。改为过程组标题不带整轮耗时，回复头部总耗时可点击打开 `TraceWaterfall`；协调器为工具、思考、正文记录起止时间并保存执行阶段切换。本地真实 Work 回合（57.3s）瀑布图显示准备运行环境 23.4s、三次模型请求与两次 bash 的实际分布。
- **下次怎么验证**：显示任何汇总数字前，用含多个过程组（正文穿插工具）的真实回合截图，确认数字不与单个步骤相邻；改动时间记录后读一次持久化 parts，核对各步骤时间之和与整轮时间的差额能在明细中找到归属。依据：`src/lib/work/coordinator.ts`、`src/lib/work/turn-trace.ts`、`src/components/dashboard/work/WorkTurnTrace.tsx`。
- **确认日期**：2026-11-17（用户反馈）。

### TP-L056：按入口实际渲染的组件验收，持久化回复要接住实时视图的过程

**规则**：同一类回复在不同入口可能由不同组件渲染；新增展示前先查清每个入口落到哪个组件，并在该组件里验收。实时视图在回复落库后隐藏时，落库的回复必须自带同样的过程记录（工具、思考及其载荷），不能只留正文。

- **证据（2026-11-17，用户报告 10030）**：PR [#263](https://github.com/asharca/ToolPlane/pull/263) 只在 `AgentConversation` 读取 `data-agent-timeline`，但频道会话在 Work 中走 `channelConversation` 分支、由 `WorkTranscript` 渲染，它只认 `data-work-timing`；10030 上频道回复已带 timeline，页面却无耗时入口。同时 `conversationOutputPersisted` 在回复落库后隐藏 `LiveOutputView`，而频道／对话回复只落库正文，工具记录随之消失。现由 timeline 步骤携带实时输出中已截断、已脱敏的工具输入输出，并按持久化正文重新锚定位置；`WorkTranscript` 与 `AgentConversation` 都从中还原过程与瀑布图。
- **下次怎么验证**：在用户实际使用的入口（Work 的频道会话、对话会话）各看一次已落库的回复：头部耗时可打开瀑布图、工具可展开到输入输出；再刷新页面确认不依赖实时视图。依据：`src/lib/agents/turn-timeline.ts`、`src/components/dashboard/work/WorkspaceWork.tsx`、`src/components/dashboard/agents/AgentConversation.tsx`。
- **确认日期**：2026-11-17（用户报告）。

### TP-L057：弹窗外层遮罩不得滚动，超高内容只能限制在弹窗内部滚动

**规则**：`CenterMorphModalContent` 等弹窗定位层（`fixed inset-4`）禁止挂 `overflow-y-auto` 或让外层出现视口级滚动条；弹窗面板自身通过 `flex max-h-full flex-col overflow-hidden` 约束在 `inset` 视口盒内，仅由内部正文/分栏容器（`min-h-0 flex-1 overflow-auto overscroll-contain`）滚动。若确需对某个非弹窗滚动容器居中内容，居中应放在 `min-h-full` 内层包裹器上，避免 flex 居中导致超高内容顶部不可达。

- **错误与原因**：2026-11-17 线上 10030 的 A2A 耗时瀑布图超高溢出视窗，当时保留了 `CenterMorphModalContent` 外层 `fixed inset-4 overflow-y-auto` 并加了内层 `py-8`，导致所有高弹窗（设置弹窗、瀑布图等）都在视口全局右侧出现外层滚动条，且瀑布图头部、工具栏与详情面板随整窗滚出视野。2026-11-20 按用户纠正改为外层完全不滚动、面板默认 `flex max-h-full flex-col overflow-hidden`，瀑布图改由弹窗内部分栏独立滚动并移除回放按钮。
- **约束层（结构）**：[中心展开浮层](../src/components/motion/center-morph-modal.tsx)、[耗时瀑布图](../src/components/agents/agent-traces.tsx)、[回合耗时弹窗](../src/components/dashboard/work/WorkTurnTrace.tsx)。
- **下次怎么验证**：打开耗时瀑布图与设置类弹窗，在常规视口与压矮视口（如 520px）下检查：`html`/`body` 与 `CenterMorphModalContent` 外层均无滚动条且 `scrollHeight <= clientHeight`；仅弹窗内部容器可滚动，瀑布图头部、时间标尺与选中详情面板始终可达。
- **确认日期**：2026-11-17、2026-11-20（用户报告）。

### TP-L062：导入失败要说出哪一项、怎么改；重设计不能把原有入口藏进折叠

**规则**：解析用户粘贴的配置时，拒绝原因要落到具体字段、参数或行号，并给出可本地化的修改建议；客户端常见写法（如 `docker run` 的加固参数、`-e`、宿主文件挂载）能映射到 ToolPlane 模型的就自动转换，不能映射的才拒绝。重做入口时，旧流程里的功能要在新流程同等可见。

- **错误与原因（2026-11-21，用户反馈“不友好，用户不知道哪有问题，之前还能添加配置文件，现在没有了”）**：新添加弹窗把 `unsupported docker run option` 等解析细节过滤掉，只显示“MCP 配置无效”；一份带 `--read-only`、`--tmpfs`、`--mount type=bind` 的常见 Docker 配置因此无从修改。运行时文件输入框被收进默认折叠的“高级”，用户以为该功能被删除。改为 `McpIntakeIssue` 结构化原因（JSON 行号、字段、docker 参数、挂载），`importDockerRun` 丢弃沙箱已强制的加固参数、把 `-e` 并入环境变量、把绑定挂载转为必填运行时文件并改写参数路径；弹窗加宽为两栏，网络、配置文件和 JSON 编辑不再折叠。
- **下次怎么验证**：用各客户端 README 里的真实配置（含 Docker 加固和挂载）在浏览器里走一遍，错误文案要指出具体项；新旧流程逐项对照入口，确认每个旧功能在新流程中无需展开即可看到。
- **约束层（结构）**：[`src/lib/workspace/mcp-intake-docker.ts`](../src/lib/workspace/mcp-intake-docker.ts)、[`McpIntakeIssue`](../src/lib/workspace/mcp-intake-types.ts)；回归见 `tests/unit/mcp-intake.test.ts`。
- **确认日期**：2026-11-21。

### TP-L063：消息弹窗必须在所有浮层之上且不与操作区重叠或误关下层菜单

**规则**：全局消息弹窗（`Toaster` / `AnimatedToastStack`）的固定层级必须严格高于所有模态弹窗、命令面板、上下文菜单、弹出层、下拉选择和悬浮提示；默认位置避开模态框底部操作栏、右上角关闭按钮及底部输入栏（使用 `top-center`）；交互气泡（`[data-toast-stack]`）上的点击与滑动不得触发下层浮层的外部点击关闭或吞掉事件；每个认证壳层（控制台、管理后台、工作区/账户页）都必须挂载 `<Toaster />`，且 `afterReload` 队列只存可 JSON 序列化的纯数据。

- **错误与原因（2026-11-23，用户反馈“如果有弹窗，消息弹窗就会被挡住，很多页面都有这个问题”）**：`AnimatedToastStack` 原为 `fixed z-[90]`，低于 `CenterMorphModal`/`CommandPalette`/`ContextMenu`（`z-[100]`）、`Popover`/`MorphPopover`/`Select`/`Tooltip`（`z-[9999]`）和 `ModelPicker`（`z-[10000]`），在任意弹窗打开时提示都会被遮罩和弹窗挡住；`Toaster` 原采用 `bottom-right`，即使提层也会挡住模态框底部按钮和聊天输入栏；`useDismiss`、`MorphPopover`、`ContextMenu` 未忽略 `[data-toast-stack]`，点关闭提示会意外关闭开着的浮层；`WorkspaceAccountPage`（含通知中心、账户设置、工作区列表）缺少 `<Toaster />`；`Toaster` 的 `warning` 传入 JSX `<TriangleAlert />` 会在 `afterReload` 时破坏 `sessionStorage` 序列化，且 `truncate` 会截断错误文案、悬停不暂停倒计时、同文本连发会堆叠。
- **下次怎么验证**：在打开模态框与弹出层的状态下触发提示，确认 `[data-toast-stack]` 的 `z-[N]` 严格高于所有其他浮层、关闭提示不关闭模态框或 `Popover`/`MorphPopover`、悬停暂停且清空后不残留暂停锁、`warning` + `afterReload` 可无损恢复、同 ID 提示去重；运行 `node scripts/check-invariants.mjs` 确认 `src/` 中不存在 `>=` 提示层级的 `z-[N]` 或 `zIndex`。
- **约束层（结构＋检查）**：[`animated-toast-stack.tsx`](../src/components/motion/animated-toast-stack.tsx)、[`Toaster.tsx`](../src/components/dashboard/Toaster.tsx)、[`use-dismiss.ts`](../src/lib/hooks/use-dismiss.ts)、[`popover-morph.tsx`](../src/components/motion/popover-morph.tsx)、[`context-menu.tsx`](../src/components/motion/context-menu.tsx)、[`WorkspaceAccountPage.tsx`](../src/components/dashboard/WorkspaceAccountPage.tsx)；静态检查见 [`check-invariants.mjs`](../scripts/check-invariants.mjs)；回归见 [`toaster.test.tsx`](../tests/unit/toaster.test.tsx)。
- **确认日期**：2026-11-23（用户反馈）。

### TP-L065：弹窗只有一种底色，同一对象的设置入口克制保留

**规则**：弹窗内的导航、正文和底栏不再各自铺底色；`bg-background`／`bg-card` 在模态层内等于弹窗表面。同一对象（智能体、助手）的设置与新建对话统一放在侧栏行操作（悬停 `+` 按钮与 `...` 菜单的“设置”），页头、切换器与空状态不再重复放置新建笔按钮和设置按钮；侧栏行操作菜单（`ai-sidebar.tsx`）与侧栏顶部“列表选项”菜单（`SidebarToolbar.tsx`）统一使用 `align="start"` 向右侧展开，不向左遮挡侧栏名称。报错或待处理提示里的“去修复”链接仍可直达对应设置分区。

- **错误与原因（2026-11-25，用户反馈“弹窗一边灰一边黑”“进入设置的按钮很多”）**：`CenterMorphModal` 面板为 `bg-popover`（深色 `#232323`），而智能体设置分栏、`DialogFooter` 和新建智能体表单铺 `bg-background`（`#151515`），新建智能体表单还被 `DashboardPage` 的 `sm:px-6 py-6` 内缩成一块嵌套黑框（`p-0` 被纯拼接的 `cx` 吞掉）。Work 页同一智能体的设置入口有切换器菜单、空状态按钮和侧栏行菜单三处，助手页则是页头图标加侧栏“编辑”，两页形态不一致。
- **侧栏菜单与页头补充（2026-11-26，用户要求）**：用户明确要求智能体与助手三个点菜单均保留“设置”、将行菜单与顶部“列表选项”菜单都从右侧显示（`align="start"`），删除页头名称两侧的“新建（笔）”与“设置”图标按钮以及页头右上角和空状态中的沙箱胶囊徽标，保留侧栏切换按钮、对象名称切换器与右上角完成通知铃铛。
- **下次怎么验证**：打开新建智能体、新建助手和智能体设置弹窗，在深浅主题下读取弹窗内宽度超过 300px 的元素的计算背景色，除输入框的 `--field` 外应只有弹窗表面一种颜色；页头、切换器与空状态不放置新建笔按钮、设置按钮与沙箱胶囊徽标，保留右上角完成通知铃铛；智能体与助手侧栏 `...` 菜单均含“设置”，且行菜单与“列表选项”菜单均向右侧展开不遮挡侧栏名称。
- **约束层（结构）**：[`globals.css`](../src/app/globals.css) 中 `[role="dialog"][aria-modal="true"]:not([data-mobile])` 把 `--background`、`--card` 指向 `--popover`；侧栏行菜单入口在 [`WorkSidebar.tsx`](../src/components/dashboard/work/WorkSidebar.tsx) 与 [`WorkspaceAssistantChat.tsx`](../src/components/dashboard/chat/WorkspaceAssistantChat.tsx)，展开方向在 [`ai-sidebar.tsx`](../src/components/agents/ai-sidebar.tsx) 与 [`SidebarToolbar.tsx`](../src/components/dashboard/SidebarToolbar.tsx)。
- **确认日期**：2026-11-25（用户反馈）；2026-11-26（用户纠正）。

### TP-L066：内联 `data:` Base64 产物预览与下载必须本地解码，禁止走 `fetch()`

**规则**：前端预览或下载 `data:<mime>;base64,...` 产物（如 A2A 内联 `raw` 产物）时，必须在客户端直接按 Base64 解码为 `Blob`，禁止调用 `fetch("data:...")`。应用 CSP 的 `connect-src 'self' http: https: ws: wss:` 不允许对 `data:` URI 发起 `fetch`，否则会在浏览器中静默落入“无法预览此文件”。

- **错误与原因（2026-11-27，浏览器真机验收发现）**：`ConversationFilePreview` 与右侧产物面板虽然允许 `DATA_BASE64_URL` 通过 URL 白名单，但打开预览和下载时统一走了 `fetchConversationFile(safeUrl)`，在真实浏览器 CSP 下被 `connect-src` 拦截，导致内联 A2A 产物卡片可见却无法在面板或弹窗中打开预览。
- **下次怎么验证**：在运行的 Next.js 页面（带真实响应头 CSP）中点击打开至少一个 `data:*;base64,...` 产物（如 CSV 表格或 Markdown 文档），确认控制台无 CSP 报错且预览内容正常渲染。
- **约束层（结构）**：[`ConversationComposer.tsx`](../src/components/dashboard/ConversationComposer.tsx) 中 `decodeDataBase64Blob` 统一承接 `loadConversationArtifactBlob` 与 `ConversationFilePreview` 的 `data:` Base64 读取。
- **确认日期**：2026-11-27。

### TP-L067：新建或切换会话时的乐观选中与面板状态必须绑定会话身份，禁止在异步路由完成前落回旧服务端 Props

**规则**：在已选中旧会话时进入新建草稿态并提交首条消息：1）点击发送当帧即显示用户消息气泡与等待模型响应状态，失败时再回滚恢复输入框；2）创建接口返回新会话 ID 后，客户端必须同步写入 `optimisticWorkSessionId` 与带首条用户消息的乐观会话对象，在 App Router `router.push` 异步返回新服务端 Props 之前严禁清空草稿态后直接落回旧 `selectedWorkSessionId`／`selectedConversation`；3）右侧面板（文件预览、沙箱目录、终端）的展开状态必须按 `sessionScope` 绑定会话身份，切换会话或进入新建态时不得延续上一会话的打开状态。

- **错误与原因（2026-11-27，用户反馈）**：从已有会话点击新建后发送消息，`createWork` 在 `router.push` 完成前先调用 `setDraftSelectionKey(null)`，而服务端 Props 仍指向旧会话，导致画面瞬间闪回上一个聊天界面、停顿等待 RSC 返回后才切入新会话；同时右侧工作区面板使用全局未分域布尔值，切换会话后仍保持打开。
- **下次怎么验证**：在选中旧会话（含历史正文）的状态下触发新建并发送消息，断言请求在途与路由未刷新期间旧会话正文始终不出现在 DOM 中，且用户新消息与等待状态立即渲染；在会话 A 打开右侧面板后切换到会话 B，断言面板自动收起。
- **约束层（结构＋检查）**：[`WorkspaceWork.tsx`](../src/components/dashboard/work/WorkspaceWork.tsx)（`optimisticWorkSessionId`、`panelSessionScope`）、[`useWorkComposer.ts`](../src/components/dashboard/work/useWorkComposer.ts)（`pendingTurn` 与带首条消息的乐观 `WorkItem`）、[`WorkspacePanels.tsx`](../src/components/dashboard/work/WorkspacePanels.tsx)（按 `sessionScope` 存储面板展开态）；单元回归见 [`workspace-work-failures.test.tsx`](../tests/unit/workspace-work-failures.test.tsx)。
- **同日只读提示与工具栏折行补充（用户反馈）**：乐观构造的 `WorkItem` 漏填 `readOnly: false`，在 `selected.readOnly !== false` 判定下把新建运行中会话短暂误判为历史只读会话，弹出“历史会话的消息与文件仅供只读查看…”；同时 `ConversationComposer` 外层 `flex-wrap` 叠加 `WorkComposer`/`AgentConversation` 内层 `flex-wrap`＋`<span className="flex-1" />`，在运行态追加“插话／排队追问”按钮时阻止模型选择器收缩截断，反而把“思考·中”挤到左下第二行、右侧操作浮在两行中间。将 `WorkItem.readOnly` 收紧为必填 `boolean`，并把底部工具栏改为单行左右分组＋模型选择器优先截断。
- **确认日期**：2026-11-27（用户反馈）。

### TP-L068：只读 UI 轮询禁止加 `FOR UPDATE` 行锁或在事务内混用全局 `db`，Work 失败登记必须覆盖准备期固定错误码

**规则**：1）高频只读轮询接口（`GET /work-sessions/[id]/ui`、`readTaskUi`）只能在无锁快照上读取并校验授权，禁止开启交互式 `$transaction` 加 `FOR UPDATE` 行锁，更禁止在 `tx` 内部调用全局 `db`（如 `getAgentForRun`、`resolvePinnedAgent`）争抢第二条连接；写操作（`POST` 应答弹窗）必须在进入事务前完成只读预检并显式设置事务 `maxWait`/`timeout`。2）`ConversationExecution` 只在连续失败达到 `MAX_FAILURES` 时才展示“无法获取运行状态。”横幅，禁止首败即置 `failed=true`。3）`workFailures` 必须与 `worker.ts` 准备期及分阶段超时产生的 `PI_*` 固定码保持同步，禁止被 `coordinator.ts` 折叠成泛化的 `WORK_EXECUTION_FAILED`。

- **错误与原因（2026-11-27，用户反馈 `:3000` 出现 `WORK_EXECUTION_FAILED` 与“无法获取运行状态。”）**：`handleWorkUi` 在每 2 秒一次的 `GET` 轮询里开启默认 5 秒超时的交互式事务锁住 `A2ATask` 与 `WorkSession`，又在 `tx` 内走全局 `db` 查智能体与修订，叠加默认 10 连接池与开发态路由编译停顿导致连接池饥饿：轮询返回 `500`（`ConversationExecution` 在第 1 次失败即提前 `setFailed(true)` 显示红条），同期 `ensureAgentConversationSandbox` 的准备事务超时落入 `PI_TASK_STORAGE_UNAVAILABLE`，又因 `workFailures` 未收录该码被压成泛化的 `WORK_EXECUTION_FAILED` 写入反馈表。
- **下次怎么验证**：跑 `tests/integration/work-agent-revisions.test.ts` 与 `tests/integration/a2a-local.test.ts` 验证 `GET`/`POST` 授权边界不变；在 `:3000` 实际新建并执行一轮 Work 会话，确认轮询全部返回 `200`（耗时毫秒级）、无“无法获取运行状态。”提示且端到端正常回复。
- **约束层（结构）**：[`work-ui.ts`](../src/lib/agents/execution/work-ui.ts)、[`task-ui.ts`](../src/lib/agents/execution/task-ui.ts)、[`db.ts`](../src/lib/db.ts)、[`conversation-sandbox.ts`](../src/lib/agents/conversation-sandbox.ts)、[`ConversationExecution.tsx`](../src/components/dashboard/work/ConversationExecution.tsx)、[`failures.ts`](../src/lib/work/failures.ts)。
- **确认日期**：2026-11-27（用户反馈）。

### TP-L069：反馈截图必须捕获真实视图 DOM 并交由用户框选区域，禁止用 `textContent` 拼装伪造画布

**规则**：1）用户点击“反馈”或“反馈此问题”时，必须在跳转前捕获真实可见 DOM 视图并弹出区域框选遮罩（支持拖拽选区、移动与缩放、全屏、跳过及在反馈页重选位置），禁止直接拼接 `node.textContent` 手绘伪造截图再立即跳页丢失原界面。2）基于 SVG `<foreignObject>` 渲染真实 DOM 时，必须剔除 XML 1.0 非法控制字符（如终端输出中的 `\x1b` ANSI 转义序列）与外部 `url(...)` 资源，并掩码 `password` 输入框，避免 SVG 解析失败或污染 `<canvas>`。

- **错误与原因（2026-11-27，用户反馈“截图也有问题，可以点反馈以后用户自选截图位置”）**：旧版 `renderErrorScreenshotDataUrl` 未截取真实页面，而是抓取 `textContent` 把时间、按钮文案与消息黏连绘制成三行文本矩形，点击后立即跳转反馈页，既丢失真实界面布局也无法由用户指定截图区域。
- **下次怎么验证**：在运行中的浏览器点击侧栏“反馈”或报错条“反馈此问题”，拖拽框选局部区域并确认，检查反馈表单中预览图像与原页面局部 UI 排版一致，且点击“重新选择位置”可在原快照上重新裁剪。
- **约束层（结构＋检查）**：[`error-capture.ts`](../src/lib/feedback/error-capture.ts)、[`FeedbackScreenshotCapture.tsx`](../src/components/dashboard/FeedbackScreenshotCapture.tsx)、[`FeedbackClient.tsx`](../src/components/dashboard/FeedbackClient.tsx)；单元回归见 [`feedback-capture.test.ts`](../tests/unit/feedback-capture.test.ts)。
- **确认日期**：2026-11-27（用户反馈）。

### TP-L085：在 React 之外监听表单事件并更新状态，必须等 React 的 `onChange` 先执行

**规则**：`document` 级的 `input`／`change` 委托监听若会 `setState`，只能用冒泡阶段。捕获阶段的监听早于 React 的 `onChange`，状态更新会让受控输入框先按旧值重新渲染，用户这次输入随之丢失。

- **错误与原因（2026-12-23，体验走查）**：`useDirtyFields` 在捕获阶段更新 `dirtyNames`，新建助手的名称必丢前两个字符，新建外挂沙箱的名称丢第一个。整体填充或粘贴后再改动不易察觉，jsdom 的 `dispatchEvent` 也不会在两个监听之间执行微任务，因此单元测试复现不了。
- **下次怎么验证**：在真实浏览器里打开弹窗，从空输入框开始逐个按键，核对完整的值；同时检查非受控字段修改和还原时“已修改”标记是否正确。
- **约束层（结构）**：[`useDirtyFields.ts`](../src/components/dashboard/dialog/useDirtyFields.ts) 的 `input`、`change` 监听使用冒泡阶段，原因写在注释里。
- **确认日期**：2026-12-23。

### TP-L076：逐帧追加的正文不能交给 Streamdown 的 transition 提交，要在真实浏览器里逐帧测 DOM 增长

**规则**：正文按帧平滑输出时，Streamdown 必须同步提交块。它在 `mode="streaming"` 下默认用 transition 提交块，每帧的更新和每次增量引发的整段转写重渲染都会打断这个 transition，结果文字停住，直到输出暂停才整段跳出。判断是否平滑，要在真实浏览器里逐帧记录正文 DOM 的长度，并同时记录 SSE 增量到达的时间；单测里 hook 返回值逐帧增长，不代表页面真的在逐帧变化。

- **错误与原因（2026-12-03）**：`useSmoothText` 的单元探针显示 210 字在约 18 帧内均匀放出，但真实 Work 页面每次都整段跳出约 200 字。逐帧记录发现：hook 每帧都在调用 `setShown`，Streamdown 的块却一直停在旧内容。改用 `startTransition` 提交后问题更严重：生产构建中 SSE 每约 80ms 到一次增量，正文 DOM 却从 2 字直接跳到 587 字。后来改为传 `animated` 让 Streamdown 走同步路径，同时 `isAnimating={false}`，不启用它自带的动画插件（它会在每次渲染时把已显示字符的动画时长改成 0）。之后生产构建中同一类回合的 DOM 共变化 108 次，每次中位 6 字、最多 15 字。此外，块已经不是最后一个、`streaming` 变为 false 之后仍可能继续增长，平滑开关因此必须一旦开启就保持开启。
- **下次怎么验证**：在生产构建上，用 rAF 记录最后一条消息内各个 `[aria-live]` 区域的文本长度变化，同时包装 `EventSource` 记录增量到达时间。正文的增长步长应明显小于增量的突发量，并在增量到达后的几百毫秒内跟上。开发模式下整段转写每次重渲染约 150–300ms，用它衡量流畅度会失真。
- **约束层（结构）**：[`ConversationMessage.tsx`](../src/components/dashboard/ConversationMessage.tsx) 的 `AssistantMarkdown` 是唯一的流式 Streamdown 入口，同步提交的原因写在它的注释里；未闭合代码块的状态由同文件的 `OpenFenceContext` 提供。[`use-smooth-text.ts`](../src/lib/hooks/use-smooth-text.ts) 中 `paced` 一旦开启就不再关闭。
- **重渲染补充（2026-12-04）**：上一轮遗留的流式卡顿，jsdom 测量里历史消息和侧栏的渲染次数都降到 0，可生产构建里 Work 帧时长 p95 仍约 100ms。真实浏览器 CPU profile 显示主要开销是 motion 的 `measureScroll`：流式消息每次重新投影，已结束的待办和过程块拿到新对象后跟着重渲染，它们带 `layout` 的 motion 子节点在每次渲染时都会让整棵 projection 树重新测量 DOM。`ConversationTodoBlock` 和 `ConversationProcessBlock` 改为内容不变就跳过渲染之后，`measureScroll` 在 15 秒采样中从约 3.5 秒降到 83ms。剩下的开销是浏览器自身的 Paint 和 Layerize，与页面 DOM 规模有关。下次要先在生产构建里用 CPU profile 和 React 提交记录找出每次增量实际重渲染的组件，再决定改哪里；jsdom 没有布局，测不到 motion 的测量开销。
- **确认日期**：2026-12-03。

### TP-L086：设置和导航默认全部展开，不用折叠分组收纳

**规则**：工作区侧栏、设置弹窗导航和详情页的设置面板直接平铺，不加“更多／收起”“高级”这类折叠外壳。内容太多时拆成标签页或调整顺序。只有工具输出、原始日志、解析明细这类按需查看的内容才用展开。

- **错误与原因（2026-12-24，用户反馈“太丑了”）**：为了减少首屏内容，侧栏的管理入口、智能体设置的“高级治理与运维”、MCP 与外部应用的设置面板都被放进折叠区。面板本身已有标题和边框，展开后出现两层标题和两层边框；用户找常用入口也要多点一次。
- **下次怎么验证**：打开侧栏、智能体设置、MCP 设置和外部应用详情，每个入口和面板都应直接可见，同一面板只有一个标题。
- **约束层（文字）**：`DialogNav` 已移除折叠分组参数；`tests/unit/console-progressive-disclosure.test.tsx` 覆盖侧栏和智能体设置的入口直接可见。
- **确认日期**：2026-12-24（用户反馈）。

### TP-L078：每轮回复只记录本轮变化的内容，同一信息不能在同屏出现两次

**规则**：会话级状态（如待办清单）跨轮保留，回合落库时只记录本轮改动过的版本，不能用会话快照兜底填进每一轮。过程标题与其下方的步骤行只说一次：展开时步骤行已显示当前活动，标题不再重复；折叠时标题才代替步骤行显示当前活动。

- **错误与原因（2026-12-04，用户反馈“上面和下面都是一样的”）**：Work 运行中过程块默认展开，标题取最新思考标题或“正在思考”，最后一行步骤显示同一句话；同时协调器在本轮未产生待办时读取 `WorkSession.uiProjection.todos` 兜底，把首轮 5/5 清单原样写进之后每一轮，实测某会话 33 条回复都带同一份清单。
- **同日复查（2026-12-04，用户要求继续优化）**：上一轮修复后，在已有会话里仍数到三处重复。① 过程段只含一组工具、后面再跟一段思考时，展开后组标题与过程标题是同一句动作摘要，原因是判断条件按条目总数计，而不是按组数计。② 回复顶部已有「待办事项 5/5」，过程里又有 5 行「更新了待办」。③ 只有一次工具调用的过程段先显示「运行了命令」，点开后又是「运行了 …」（最近 30 天有工具调用的 94 条回复里，63 条只调用了一次）。另有 90/334 次工具调用的输出以 MCP/Pi 外壳 JSON 显示，同一段文本在 `content` 和 `structuredContent` 中各出现一次。
- **下次怎么验证**：在含多轮的真实会话中数同屏重复的清单与标题；运行中的过程块分别检查展开和折叠时标题与最后一行是否相同。改动过程分组后，再分别展开「一组工具＋末尾思考」「只有一次调用」「带待办」这三种过程段，检查相邻两行是否说同一件事；按工具统计持久化输出的形状，确认没有工具以外壳 JSON 显示。
- **约束层（结构）**：[`coordinator.ts`](../src/lib/work/coordinator.ts) 只在本轮会话清单与开始时不同才落库；[`WorkTranscript.tsx`](../src/components/dashboard/work/WorkTranscript.tsx) 隐藏与上一轮相同的清单（覆盖既有记录）；[`ConversationContentBlocks.tsx`](../src/components/dashboard/ConversationContentBlocks.tsx) 展开时标题固定为“正在处理”，组标题按组数省略，单次调用的过程段直接显示该调用一行；[`projectContent`](../src/lib/conversation/content-projection.ts) 在显示清单时去掉 `todo` 调用行；[`toolOutputText`](../src/components/dashboard/ConversationMessage.tsx) 对纯文本外壳只取文本。
- **确认日期**：2026-12-04（用户反馈）。

### TP-L084：操作结果会让宿主组件卸载时，不能用 effect 接结果

**规则**：表单的 action 会触发页面数据刷新。如果刷新后宿主分支被替换（例如空状态变成列表），弹窗会在 effect 执行前卸载。后续动作要放在包装后的 action 里、拿到结果后直接调用。

- **错误与原因（2026-12-23，体验走查）**：第一个模型提供商从空状态的弹窗创建，成功后空状态连同弹窗一起卸载，`AddProviderDialog` 用 `useEffect` 调用的 `onCreated` 没有执行，模型列表不会自动获取。从列表里添加的后续提供商一直正常，所以没有被发现。
- **下次怎么验证**：带空状态的列表页，分别用“从零创建第一个”和“已有数据时再创建一个”走一遍完整流程。
- **约束层（文字）**：现有写法见 [`ProviderDialogs.tsx`](../src/components/dashboard/agents/ProviderDialogs.tsx)。
- **确认日期**：2026-12-23。

### TP-L087：整页跳转回来的结果提示会早于 `Toaster` 挂载，共享 `notify()` 必须先排队

**规则**：页面在挂载 effect 里根据 URL 参数提示结果时，直接调用 `notify()`，不要自己加延时。提示能否送达由 `notify()` 保证。

- **错误与原因（2026-12-26，关联模型账号的浏览器验收）**：授权回调整页跳回提供商页，地址参数已被清除，提示却没有出现。子组件的 effect 先于 `DashboardChrome` 末尾的 `Toaster` 执行，此时没有监听者，`notify()` 直接丢弃了提示。MCP OAuth 回调使用同样的写法。
- **下次怎么验证**：从外部站点跳回页面（不是站内导航），确认成功和失败提示都出现。
- **约束层（结构）**：[`Toaster.tsx`](../src/components/dashboard/Toaster.tsx) 的 `notify()` 在没有监听者时写入待显示队列，由 `Toaster` 挂载后显示。
- **确认日期**：2026-12-26。
