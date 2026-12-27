# Changelog

## [2026.12.1](https://github.com/asharca/ToolPlane/compare/v2026.12.0...v2026.12.1) (2026-12-27)


### Features

* **ui:** 更新 ToolPlane 标志并统一侧栏布局与图标提示 ([#480](https://github.com/asharca/ToolPlane/issues/480)) ([83a7fca](https://github.com/asharca/ToolPlane/commit/83a7fca23e50495d0c415ae799f02dcd2daa6ba0))

## [2026.12.0](https://github.com/asharca/ToolPlane/compare/v0.49.0...v2026.12.0) (2026-12-27)


### Features

* **agents:** 接入沙箱 ACP 内核并按内核审核插件资源 ([#477](https://github.com/asharca/ToolPlane/issues/477)) ([2441021](https://github.com/asharca/ToolPlane/commit/24410217974757d4e87238eb8dde8132973c4ed9))
* **connector:** 在设备端授权并运行本机 ACP 任务 ([#476](https://github.com/asharca/ToolPlane/issues/476)) ([53155c7](https://github.com/asharca/ToolPlane/commit/53155c79258ffd924f1a391ec812c33390472fcb))
* **external-apps:** 支持按 server_url 匹配凭据并按需跳过未授权 MCP ([#399](https://github.com/asharca/ToolPlane/issues/399)) ([9b6c8d0](https://github.com/asharca/ToolPlane/commit/9b6c8d026a9c2d7495cb943044a4f0d970abe4d0))
* **external-apps:** 支持控制台只读观测外部应用会话及助手默认联网搜索 ([#400](https://github.com/asharca/ToolPlane/issues/400)) ([c028d39](https://github.com/asharca/ToolPlane/commit/c028d391b30a140c89fbbf51421e8c08607afea5))
* **external-apps:** 支持零后端脚本嵌入公开网页悬浮助手 ([#397](https://github.com/asharca/ToolPlane/issues/397)) ([af1c492](https://github.com/asharca/ToolPlane/commit/af1c492acea272a8b442c15239d284e473e94e8f))
* **providers:** 支持关联 Sub2API 账号并直接使用其模型 ([#453](https://github.com/asharca/ToolPlane/issues/453)) ([9a754c7](https://github.com/asharca/ToolPlane/commit/9a754c775671f3e2170147c3b4ca65c230715128))
* **ui:** 同步 beUI 组件并统一控制台交互 ([#396](https://github.com/asharca/ToolPlane/issues/396)) ([4e22af2](https://github.com/asharca/ToolPlane/commit/4e22af253ae8c38d56974de942c2a5ebc98f58e1))
* **work:** 集中处理跨会话审批并同步待办提醒 ([#475](https://github.com/asharca/ToolPlane/issues/475)) ([66d1142](https://github.com/asharca/ToolPlane/commit/66d11424bc45a03df29e46ed436d8e0b9b73734b))
* 完善工具治理网关、长任务发现、控制执行解耦与控制台密钥收敛 ([#451](https://github.com/asharca/ToolPlane/issues/451)) ([7a256a9](https://github.com/asharca/ToolPlane/commit/7a256a990d20e999ed1f47fa7a6b203886b7d848))


### Bug Fixes

* **agents:** 创建失败时说明镜像拉取原因并记录日志 ([#412](https://github.com/asharca/ToolPlane/issues/412)) ([6087b5e](https://github.com/asharca/ToolPlane/commit/6087b5e37ebe3ddd4429784093edf851fe41c435))
* **agents:** 校验 Antigravity 握手版本并拒绝未登录恢复 ([#478](https://github.com/asharca/ToolPlane/issues/478)) ([6d32ab6](https://github.com/asharca/ToolPlane/commit/6d32ab6ec7c1986f5e548a8de8d4ac68512899a3))
* **auth:** 切换语言后保留密码重置表单 ([#435](https://github.com/asharca/ToolPlane/issues/435)) ([7b4b60c](https://github.com/asharca/ToolPlane/commit/7b4b60ca1261ae7d1c76fcb5d57bc32a342355f1))
* **chat:** 标明未完成和空的助手回复 ([#422](https://github.com/asharca/ToolPlane/issues/422)) ([043f48d](https://github.com/asharca/ToolPlane/commit/043f48d5020ed3edeee3c9db3eb1de6ad840bc7d))
* **composer:** 附件部分上传失败时保留成功的文件并翻译错误 ([#430](https://github.com/asharca/ToolPlane/issues/430)) ([9404d4a](https://github.com/asharca/ToolPlane/commit/9404d4a709a11f028609fdac0fe172b342fb00db))
* **console:** 修复弹窗名称输入框丢失开头字符 ([#420](https://github.com/asharca/ToolPlane/issues/420)) ([1b744aa](https://github.com/asharca/ToolPlane/commit/1b744aa983a6e7026e3681a03221233bfef6f998))
* **console:** 修复英文界面标签截断 ([#436](https://github.com/asharca/ToolPlane/issues/436)) ([eaa5a8b](https://github.com/asharca/ToolPlane/commit/eaa5a8bb3f8b5042ddd748948b81ce39284b756e))
* **console:** 取消侧栏与设置面板的默认折叠 ([#452](https://github.com/asharca/ToolPlane/issues/452)) ([70550e4](https://github.com/asharca/ToolPlane/commit/70550e45c79cefac2d4eb04e59ce0304ca74d6d9))
* **console:** 客户端日期按账户时区显示 ([#432](https://github.com/asharca/ToolPlane/issues/432)) ([6ce0d63](https://github.com/asharca/ToolPlane/commit/6ce0d63adfc48ccedddb20b44a7f93c3ab0d9571))
* **console:** 恢复侧栏收起后的按钮提示 ([#418](https://github.com/asharca/ToolPlane/issues/418)) ([bfe3489](https://github.com/asharca/ToolPlane/commit/bfe34894a702f75394941c011bff040aed6722cd))
* **console:** 提示无效的邀请邮箱并统一取消按钮文案 ([#444](https://github.com/asharca/ToolPlane/issues/444)) ([3214533](https://github.com/asharca/ToolPlane/commit/321453382b94d4aa5d92e290b10d4f98faa5630c))
* **console:** 补齐智能体创建入口并修正移动端侧栏 ([#413](https://github.com/asharca/ToolPlane/issues/413)) ([69163d8](https://github.com/asharca/ToolPlane/commit/69163d8d038cde1243366eb8db346f342a7ac03b))
* **conversation:** 限制用户消息气泡宽度，避免长文件名撑出屏幕 ([#442](https://github.com/asharca/ToolPlane/issues/442)) ([48d71d0](https://github.com/asharca/ToolPlane/commit/48d71d0e8c9d8668946925fe10a23b152f98f26d))
* **external-apps:** 撤销刚创建的密钥后收起明文 ([#438](https://github.com/asharca/ToolPlane/issues/438)) ([eb343b1](https://github.com/asharca/ToolPlane/commit/eb343b18a902fd7b30ded42d76953e2dc5c33976))
* **external-apps:** 组件设置保存失败时指出填错的字段 ([#440](https://github.com/asharca/ToolPlane/issues/440)) ([efd958a](https://github.com/asharca/ToolPlane/commit/efd958a93231a831a26af211d4fad211c6d1d95b))
* **mcp:** 不再把内置工具和外挂沙箱的失败归为 MCP 服务故障 ([#448](https://github.com/asharca/ToolPlane/issues/448)) ([70913fe](https://github.com/asharca/ToolPlane/commit/70913fe2edc435fba96c75494b77c314102763a9))
* **mcp:** 工具测试拦截缺失的必填参数并区分错误结果 ([#449](https://github.com/asharca/ToolPlane/issues/449)) ([71d3633](https://github.com/asharca/ToolPlane/commit/71d36331b5aef37a487713ce35ddb76597cbddf1))
* **mcp:** 远程地址有响应但不是 MCP 端点时单独提示 ([#450](https://github.com/asharca/ToolPlane/issues/450)) ([d13320b](https://github.com/asharca/ToolPlane/commit/d13320bc0e3da9226e43d3a5d2bda98b0d490f9f))
* **providers:** 首个提供商自动获取模型并改进表单校验 ([#411](https://github.com/asharca/ToolPlane/issues/411)) ([3d7512c](https://github.com/asharca/ToolPlane/commit/3d7512caf75689a84c95a48126f2f7a197eaeb5b))
* **skills:** 保存 SKILL.md 时同步技能说明 ([#428](https://github.com/asharca/ToolPlane/issues/428)) ([6a686ec](https://github.com/asharca/ToolPlane/commit/6a686ecb925422274990e12372450e1dedc608d4))
* **skills:** 保证同一工作区内技能 slug 唯一 ([#427](https://github.com/asharca/ToolPlane/issues/427)) ([00b2913](https://github.com/asharca/ToolPlane/commit/00b291348df0833b8320fe0aa6369cd4e73a9da9))
* **skills:** 区分 GitHub 导入失败原因 ([#429](https://github.com/asharca/ToolPlane/issues/429)) ([76ab3e6](https://github.com/asharca/ToolPlane/commit/76ab3e6e393e3bc0a90272ab14f2e8b43dd44ccf))
* **work:** 保留中断轮次的正文并移除重试残段 ([#410](https://github.com/asharca/ToolPlane/issues/410)) ([8074024](https://github.com/asharca/ToolPlane/commit/80740240b7ffb78f1ca3b65f8ac5ca59577990c9))
* **work:** 保留每一轮的失败原因 ([#417](https://github.com/asharca/ToolPlane/issues/417)) ([334fbe6](https://github.com/asharca/ToolPlane/commit/334fbe62744b4186b9286edd04a66b42b0410cd0))
* 在压缩、断线和执行中断后保留当前会话进度 ([#474](https://github.com/asharca/ToolPlane/issues/474)) ([8dd7f54](https://github.com/asharca/ToolPlane/commit/8dd7f54babe3c2a41d5142b5ea09a887057f4db6))

## [0.49.0](https://github.com/asharca/ToolPlane/compare/v0.48.1...v0.49.0) (2026-12-23)


### ⚠ BREAKING CHANGES

* **channels:** 频道统一归属 Agent 并支持 Discord 文件投递 ([#358](https://github.com/asharca/ToolPlane/issues/358))

### Features

* **a2a:** 远程 Agent 的后续任务沿用同一远端会话 ([#384](https://github.com/asharca/ToolPlane/issues/384)) ([5e13a91](https://github.com/asharca/ToolPlane/commit/5e13a918d0fa584a429a954753011803f050a517))
* **admin:** 增强管理后台态势分析与排障下钻体验 ([#392](https://github.com/asharca/ToolPlane/issues/392)) ([5aab8ec](https://github.com/asharca/ToolPlane/commit/5aab8ec178388fbf0677ef13ae4c8eb6f2368061))
* **agents:** 优化会话启动与并发删除，支持环境变量注入专属电脑 ([#353](https://github.com/asharca/ToolPlane/issues/353)) ([dc535ea](https://github.com/asharca/ToolPlane/commit/dc535ea4b5581a6dd16454ee3c9216aff299d9c6))
* **agents:** 支持批量清理会话、大文件流式传输、自定义模型上限与运行时镜像自拉取 ([#386](https://github.com/asharca/ToolPlane/issues/386)) ([b7e6114](https://github.com/asharca/ToolPlane/commit/b7e6114e011cf216187b3b763cd0ff286da3929e))
* **channels:** 频道统一归属 Agent 并支持 Discord 文件投递 ([#358](https://github.com/asharca/ToolPlane/issues/358)) ([3f756fe](https://github.com/asharca/ToolPlane/commit/3f756fef23747829397f7df01834af7d26251863))
* **composer:** 将推理强度并入模型选择器 ([#376](https://github.com/asharca/ToolPlane/issues/376)) ([cd5b12c](https://github.com/asharca/ToolPlane/commit/cd5b12c38237f82b4a253245ef776ee602ec0442))
* **control:** 新增工作区控制面 API、原生内置工具与 tp CLI ([#393](https://github.com/asharca/ToolPlane/issues/393)) ([1fb67e5](https://github.com/asharca/ToolPlane/commit/1fb67e5a733c48099349090811a660d7e7094d13))
* **conversation:** 按段折叠过程步骤并平滑输出流式文字 ([#360](https://github.com/asharca/ToolPlane/issues/360)) ([203030a](https://github.com/asharca/ToolPlane/commit/203030a767960cdd9590eb10e361c93c25859da4))
* **external-apps:** 支持外部应用通过 OpenAI Responses API 调用助手或智能体 ([#394](https://github.com/asharca/ToolPlane/issues/394)) ([22d7501](https://github.com/asharca/ToolPlane/commit/22d7501467aea2419b62421dedcaaece528d9a59))
* **feedback:** 改用原地抽屉与原生截帧并补齐对话失败重试 ([#390](https://github.com/asharca/ToolPlane/issues/390)) ([780e296](https://github.com/asharca/ToolPlane/commit/780e2967362ec1d16f81a316e5cc8f257bbe6d18))
* **mcp:** 移除页面外层滚动条并优化各 MCP 页面布局与交互 ([#357](https://github.com/asharca/ToolPlane/issues/357)) ([39fea8a](https://github.com/asharca/ToolPlane/commit/39fea8a2464640beb850512d1fdd0bbbd8752fee))
* **plugins:** 支持直接同步只含 SKILL.md 的 Agent Skills 仓库 ([#388](https://github.com/asharca/ToolPlane/issues/388)) ([128cf0f](https://github.com/asharca/ToolPlane/commit/128cf0f27617d33636ef13bf2321ed70e863a331))
* **work:** 发送第一条消息前浏览器面板显示预热沙箱的画面 ([#382](https://github.com/asharca/ToolPlane/issues/382)) ([7f8e460](https://github.com/asharca/ToolPlane/commit/7f8e460b8dfb7a465982e1af31bdcd0aa66f2aaf))


### Bug Fixes

* **a2a:** 回合自动附带 outputs 产物时按内容摘要去重 ([#389](https://github.com/asharca/ToolPlane/issues/389)) ([e6cb84f](https://github.com/asharca/ToolPlane/commit/e6cb84f9458e04e6c2b24f0fcbf1255aa8413a15))
* **agents:** 记录专属电脑不可用原因并拒绝缓存空 Pi SDK 归档 ([#337](https://github.com/asharca/ToolPlane/issues/337)) ([a7ca1d8](https://github.com/asharca/ToolPlane/commit/a7ca1d835a10bfae47a84a4ee83b0d207e85de74))
* **chat:** 助手 MCP 连接不可用时给出明确的失败原因 ([#374](https://github.com/asharca/ToolPlane/issues/374)) ([add07cc](https://github.com/asharca/ToolPlane/commit/add07cc8a25caacc4d7cc53ef38fc95d15dcf4a3))
* **console:** 修正旧插件源和 Token 设置地址的重定向 ([#365](https://github.com/asharca/ToolPlane/issues/365)) ([ec574dc](https://github.com/asharca/ToolPlane/commit/ec574dcc97f6ed4bc3c02d3a5ad6a3cc2693bdb3))
* **conversation:** 去掉对话过程中重复显示的标题、待办和状态 ([#361](https://github.com/asharca/ToolPlane/issues/361)) ([4f69d05](https://github.com/asharca/ToolPlane/commit/4f69d05827376027c89b5338d6840bf8d88fdabb))
* **conversation:** 去掉过程中的重复行并以文本显示工具输出 ([#362](https://github.com/asharca/ToolPlane/issues/362)) ([5c03ba8](https://github.com/asharca/ToolPlane/commit/5c03ba8d7e1abecf7d789d3e9ab81fe1fe195e79))
* **observability:** 修复日志预览按钮遮挡首列文字 ([#359](https://github.com/asharca/ToolPlane/issues/359)) ([6ed7eff](https://github.com/asharca/ToolPlane/commit/6ed7eff54a83d0ce9ca90451762aa18c1b55848b))
* **observability:** 失败的 MCP 调用显示错误码而不是事件名 ([#372](https://github.com/asharca/ToolPlane/issues/372)) ([0c33f7b](https://github.com/asharca/ToolPlane/commit/0c33f7be1f3b6f9516ce9429fc07ca3ea7e689fc))
* **sandboxes:** 修复专属电脑恢复超时与错误态死锁并拆分 VM 休眠配置 ([#355](https://github.com/asharca/ToolPlane/issues/355)) ([7f80ff2](https://github.com/asharca/ToolPlane/commit/7f80ff2b4e0673aaad02cd81e033988ac4b4aae0))
* **sandboxes:** 开启专属电脑时保留会话浏览器，并防止电脑里的 Firefox 被换成 snap ([#383](https://github.com/asharca/ToolPlane/issues/383)) ([8414f10](https://github.com/asharca/ToolPlane/commit/8414f10b00604162010d3403673a23cdea9dcca6))
* **security:** 升级 undici 与 @modelcontextprotocol/sdk 修复多项高危漏洞 ([#381](https://github.com/asharca/ToolPlane/issues/381)) ([0a81ea6](https://github.com/asharca/ToolPlane/commit/0a81ea6a537807282e7b85b076b735cf7f47affb))
* **skills:** 技能页标题使用首字母大写的文案 ([#366](https://github.com/asharca/ToolPlane/issues/366)) ([564161d](https://github.com/asharca/ToolPlane/commit/564161d6ad7f98d0aeecb19803c9b2cabfbe33bf))
* **tokens:** 去掉令牌列表中重复的分隔符 ([#373](https://github.com/asharca/ToolPlane/issues/373)) ([0ed8aec](https://github.com/asharca/ToolPlane/commit/0ed8aec77ac5b1cf91fcb0f5cf9709d87de5b82d))
* **work:** 修复侧栏预览随后台刷新闪烁、打开面板时对话回滚 ([#387](https://github.com/asharca/ToolPlane/issues/387)) ([b6ae299](https://github.com/asharca/ToolPlane/commit/b6ae299f35ccd176dc509e3f7e8b05a1565e31a3))
* **work:** 创建会话期间不再重复预热 ([#378](https://github.com/asharca/ToolPlane/issues/378)) ([4b79e12](https://github.com/asharca/ToolPlane/commit/4b79e12a3693a89da98d209d7fa99db49851072b))
* **work:** 应用新修订后仍能读取工作会话的执行状态 ([#371](https://github.com/asharca/ToolPlane/issues/371)) ([01d9e7f](https://github.com/asharca/ToolPlane/commit/01d9e7f9e9fea1c1ddcbd2201c6512defda3fd52))
* 修复提供商浏览器登录、助手失败原因与 Work 选中等线上问题 ([#375](https://github.com/asharca/ToolPlane/issues/375)) ([856c030](https://github.com/asharca/ToolPlane/commit/856c03009f4472ca5879fbdd7a07002b646ab8f1))


### Performance Improvements

* **agents:** Work 预热时预先导入 Pi SDK ([#354](https://github.com/asharca/ToolPlane/issues/354)) ([9d1362e](https://github.com/asharca/ToolPlane/commit/9d1362e10f596b6fa1348220dfa641742efffa88))
* **agents:** 会话 MCP 工具发现不再阻塞 Work 准备 ([#377](https://github.com/asharca/ToolPlane/issues/377)) ([f725df1](https://github.com/asharca/ToolPlane/commit/f725df1269d62fd01fc973098babd169fdaa6a7a))
* **agents:** 缩短智能体首轮在工具发现与 SDK 导入上的等待 ([#356](https://github.com/asharca/ToolPlane/issues/356)) ([ed139e1](https://github.com/asharca/ToolPlane/commit/ed139e1d8e5ed14df101482ccb60f9222502309e))
* **agents:** 远端 MCP 工具发现改用缓存清单，过期预热在回到输入框时续期 ([#380](https://github.com/asharca/ToolPlane/issues/380)) ([41191f6](https://github.com/asharca/ToolPlane/commit/41191f6fa5026f7c5b477d2c7ee6d4569599d95d))

## [0.48.1](https://github.com/asharca/ToolPlane/compare/v0.48.0...v0.48.1) (2026-12-02)


### Bug Fixes

* **mcp:** 支持自动将 uvx 的 GitHub Git 依赖固定到完整提交 SHA ([#351](https://github.com/asharca/ToolPlane/issues/351)) ([04c66d5](https://github.com/asharca/ToolPlane/commit/04c66d5e6a9ee0e2100444efe845fe8cfe7d50c4))

## [0.48.0](https://github.com/asharca/ToolPlane/compare/v0.47.5...v0.48.0) (2026-12-02)


### Features

* **auth:** 支持 OIDC 单点登录与后台配置 ([#349](https://github.com/asharca/ToolPlane/issues/349)) ([e4d667b](https://github.com/asharca/ToolPlane/commit/e4d667be6abf806ae553d45cfa494419c23ca08e))

## [0.47.5](https://github.com/asharca/ToolPlane/compare/v0.47.4...v0.47.5) (2026-12-02)


### Bug Fixes

* **agents:** 默认启用桌面沙箱并修复旧镜像浏览器切换与预检校验 ([#347](https://github.com/asharca/ToolPlane/issues/347)) ([b37c1d0](https://github.com/asharca/ToolPlane/commit/b37c1d02b9488dbba540e1a6e71bea2f9d1d6d23))

## [0.47.4](https://github.com/asharca/ToolPlane/compare/v0.47.3...v0.47.4) (2026-12-02)


### Bug Fixes

* **a2a:** 优先解析携带 toolplaneFileId 的真实 A2A 产物文件 ([#345](https://github.com/asharca/ToolPlane/issues/345)) ([662d3ae](https://github.com/asharca/ToolPlane/commit/662d3ae842c0f267944fd8a7ca84b1aac83eb93a))

## [0.47.3](https://github.com/asharca/ToolPlane/compare/v0.47.2...v0.47.3) (2026-12-02)


### Bug Fixes

* **sandboxes:** 删除会话沙箱卷前停用并清理关联会话 MCP 容器 ([#343](https://github.com/asharca/ToolPlane/issues/343)) ([be11f6c](https://github.com/asharca/ToolPlane/commit/be11f6c3669295190373dfe399fc570b4356dbc2))

## [0.47.2](https://github.com/asharca/ToolPlane/compare/v0.47.1...v0.47.2) (2026-12-02)


### Bug Fixes

* **sandboxes:** 支持本机预装桌面基础镜像以跳过开机在线安装 ([#341](https://github.com/asharca/ToolPlane/issues/341)) ([dd537d4](https://github.com/asharca/ToolPlane/commit/dd537d403656733c20db0a207a040f1f38788b37))

## [0.47.1](https://github.com/asharca/ToolPlane/compare/v0.47.0...v0.47.1) (2026-12-02)


### Bug Fixes

* **mcp:** 保留会话工作区文件共享并透传 MCP 失败原因 ([#338](https://github.com/asharca/ToolPlane/issues/338)) ([be8649d](https://github.com/asharca/ToolPlane/commit/be8649d40b06eae58d0e646fdc5ec25e9d5ba5d5))

## [0.47.0](https://github.com/asharca/ToolPlane/compare/v0.46.2...v0.47.0) (2026-12-01)


### ⚠ BREAKING CHANGES

* **sandboxes:** Docker daemon 必须注册 runsc 运行时，Docker socket 代理需放行 INFO；部署前备份数据库与卷并应用 session_sandboxes 迁移。

### Features

* **agents:** 浏览器改由桌面镜像提供并支持随时接管 ([e8ae0a3](https://github.com/asharca/ToolPlane/commit/e8ae0a335de860b2bf9f84ca129d6bed7663418e))
* **browser:** 用 browser 工具取代桌面坐标工具，电脑屏幕工具改名 computer ([e8ae0a3](https://github.com/asharca/ToolPlane/commit/e8ae0a335de860b2bf9f84ca129d6bed7663418e))
* **computer:** 专属电脑开关改为启动开关，打开即开机、关闭即关机 ([e8ae0a3](https://github.com/asharca/ToolPlane/commit/e8ae0a335de860b2bf9f84ca129d6bed7663418e))
* **computer:** 专属电脑桌面预装 Firefox 并设为默认浏览器 ([e8ae0a3](https://github.com/asharca/ToolPlane/commit/e8ae0a335de860b2bf9f84ca129d6bed7663418e))
* **computer:** 为专属电脑提供 desktop 屏幕操作工具 ([e8ae0a3](https://github.com/asharca/ToolPlane/commit/e8ae0a335de860b2bf9f84ca129d6bed7663418e))
* **computer:** 打开专属电脑即开机并在工作面板显示桌面 ([e8ae0a3](https://github.com/asharca/ToolPlane/commit/e8ae0a335de860b2bf9f84ca129d6bed7663418e))
* **console:** 优化侧边栏与设置弹窗交互并支持报错反馈自动采集 ([#331](https://github.com/asharca/ToolPlane/issues/331)) ([62d41d5](https://github.com/asharca/ToolPlane/commit/62d41d54117a32321cc0f94b6e994ea6b3c5511a))
* **sandboxes:** 新会话直接以 /workspace 为工作目录 ([e8ae0a3](https://github.com/asharca/ToolPlane/commit/e8ae0a335de860b2bf9f84ca129d6bed7663418e))
* **sandboxes:** 新增可挂给多个智能体的 KVM 外挂电脑 ([e8ae0a3](https://github.com/asharca/ToolPlane/commit/e8ae0a335de860b2bf9f84ca129d6bed7663418e))
* **sandboxes:** 智能体专属电脑与工作区限额 ([e8ae0a3](https://github.com/asharca/ToolPlane/commit/e8ae0a335de860b2bf9f84ca129d6bed7663418e))
* **sandboxes:** 每个会话改用独立的 gVisor 沙箱 ([e8ae0a3](https://github.com/asharca/ToolPlane/commit/e8ae0a335de860b2bf9f84ca129d6bed7663418e))
* **work:** 打开文件、终端或浏览器面板时唤醒空闲的会话沙箱 ([e8ae0a3](https://github.com/asharca/ToolPlane/commit/e8ae0a335de860b2bf9f84ca129d6bed7663418e))
* **work:** 输入时预热新会话 ([e8ae0a3](https://github.com/asharca/ToolPlane/commit/e8ae0a335de860b2bf9f84ca129d6bed7663418e))


### Bug Fixes

* **agents:** 能力预检脚本改经 stdin 传入捕获容器 ([e8ae0a3](https://github.com/asharca/ToolPlane/commit/e8ae0a335de860b2bf9f84ca129d6bed7663418e))
* **browser:** 隐藏桌面 Chromium 的崩溃恢复提示 ([e8ae0a3](https://github.com/asharca/ToolPlane/commit/e8ae0a335de860b2bf9f84ca129d6bed7663418e))
* **channels:** 频道只能在智能体中创建 ([e8ae0a3](https://github.com/asharca/ToolPlane/commit/e8ae0a335de860b2bf9f84ca129d6bed7663418e))
* **mcp:** 配置文档型 MCP 的已保存变量恢复查看按钮 ([e8ae0a3](https://github.com/asharca/ToolPlane/commit/e8ae0a335de860b2bf9f84ca129d6bed7663418e))


### Performance Improvements

* **agents:** 会话沙箱共享只读 Pi SDK 卷并加快安装校验 ([e8ae0a3](https://github.com/asharca/ToolPlane/commit/e8ae0a335de860b2bf9f84ca129d6bed7663418e))

## [0.46.2](https://github.com/asharca/ToolPlane/compare/v0.46.1...v0.46.2) (2026-11-26)


### Bug Fixes

* **mcp:** 原样返回 MCP 工具结果，不再按部署凭据拒绝 ([#329](https://github.com/asharca/ToolPlane/issues/329)) ([3f9fc44](https://github.com/asharca/ToolPlane/commit/3f9fc44895e3ece2ddebe8a86d2393dbaff2285d))

## [0.46.1](https://github.com/asharca/ToolPlane/compare/v0.46.0...v0.46.1) (2026-11-25)


### Bug Fixes

* **ui:** 统一弹窗底色并收敛智能体与助手设置入口 ([#327](https://github.com/asharca/ToolPlane/issues/327)) ([646f199](https://github.com/asharca/ToolPlane/commit/646f199f040d7a6d0200c03a53603ea59c2ceadb))

## [0.46.0](https://github.com/asharca/ToolPlane/compare/v0.45.1...v0.46.0) (2026-11-25)


### Features

* **console:** 重构控制台设置导航、动效控件与对话工作台交互 ([#320](https://github.com/asharca/ToolPlane/issues/320)) ([21f52e7](https://github.com/asharca/ToolPlane/commit/21f52e752b3c6d1ae3d7750e1f98785eb035397e))
* **ui:** 优化控制台导航、工作台交互与设计系统一致性 ([#321](https://github.com/asharca/ToolPlane/issues/321)) ([d73414f](https://github.com/asharca/ToolPlane/commit/d73414fed8e63c5366065353db2eda5e740aaf13))
* **work:** 支持仅附件或引用发起会话，并本地化输入框与弹窗名称 ([#322](https://github.com/asharca/ToolPlane/issues/322)) ([63579d7](https://github.com/asharca/ToolPlane/commit/63579d72d1d4ec5b5c988d7548586f39af72fa93))


### Bug Fixes

* **agents:** 修复对话结果持久化并减少执行链路重复开销 ([#323](https://github.com/asharca/ToolPlane/issues/323)) ([5aae8a0](https://github.com/asharca/ToolPlane/commit/5aae8a01d88a34ee1096e131c36c433cf6f3549f))
* **agents:** 模型只返回思考内容时不再把回合记为完成 ([#324](https://github.com/asharca/ToolPlane/issues/324)) ([6bf1041](https://github.com/asharca/ToolPlane/commit/6bf104140a1399eff9e3a34dbd1c4ba0dda8b00c))

## [0.45.1](https://github.com/asharca/ToolPlane/compare/v0.45.0...v0.45.1) (2026-11-24)


### Bug Fixes

* **runtime:** load i18n messages from disk to avoid duplicating catalogs in server chunks ([#318](https://github.com/asharca/ToolPlane/issues/318)) ([7dfccac](https://github.com/asharca/ToolPlane/commit/7dfccac04f240b5d5b5f48589a3c82059ec55291))

## [0.45.0](https://github.com/asharca/ToolPlane/compare/v0.44.0...v0.45.0) (2026-11-24)


### ⚠ BREAKING CHANGES

* **agents:** 触发器收敛为定时与签名 Webhook，并按线程延续会话 ([#300](https://github.com/asharca/ToolPlane/issues/300))

### Features

* **agents:** 支持管理账号连接并在触发器中使用 ([#299](https://github.com/asharca/ToolPlane/issues/299)) ([619392a](https://github.com/asharca/ToolPlane/commit/619392af5998d20745d52eb2a2950ee4de6aacc5))
* **agents:** 支持订阅 GitHub 通知、X 提及和 YouTube 频道 ([c7dd933](https://github.com/asharca/ToolPlane/commit/c7dd933ca9fa2cbc758e6d64affaf3151fa3d020))
* **agents:** 触发器收敛为定时与签名 Webhook，并按线程延续会话 ([#300](https://github.com/asharca/ToolPlane/issues/300)) ([15a9113](https://github.com/asharca/ToolPlane/commit/15a9113e6d6e5f3ab9c590719863fa5bc8eb1343))
* **console:** 移除一级页面重复标题并统一顶栏与双栏布局 ([#292](https://github.com/asharca/ToolPlane/issues/292)) ([569d282](https://github.com/asharca/ToolPlane/commit/569d282c40e458e08e4e9615d820302ea7b35b9b))
* **feedback:** 在管理员后台新增统一反馈区，支持系统、用户与模型反馈 ([#302](https://github.com/asharca/ToolPlane/issues/302)) ([00a9845](https://github.com/asharca/ToolPlane/commit/00a984518360c86487f2b66f3cdfcedff61ed4c6))
* **mcp:** 支持原文配置版本、任意 stdio 命令与完整 MCP 协议 ([#288](https://github.com/asharca/ToolPlane/issues/288)) ([71209f2](https://github.com/asharca/ToolPlane/commit/71209f29a4f0a495de20fca4e50869a702b5e371))
* **plugins:** 官方插件支持平台预设与自定义环境变量 ([#304](https://github.com/asharca/ToolPlane/issues/304)) ([accc899](https://github.com/asharca/ToolPlane/commit/accc8994b27fd89008bacc71d233cce50ed9ec2e))
* **providers:** 支持通过 OAuth 连接模型供应商 ([c739953](https://github.com/asharca/ToolPlane/commit/c7399539743159a17bbbaa4bd2dc80240ca3ae18))
* **workspaces:** 平台管理员按用户管理工作区成员、角色与单项权限 ([#301](https://github.com/asharca/ToolPlane/issues/301)) ([966b080](https://github.com/asharca/ToolPlane/commit/966b0804d768b59010a73256d8e083caf8008b20))
* **work:** 统一展示用户附件和智能体产物 ([f391079](https://github.com/asharca/ToolPlane/commit/f391079aac3e78e014659a7a6ba3346534996bb2))


### Bug Fixes

* **console:** address Playwright UX audit issues ([#307](https://github.com/asharca/ToolPlane/issues/307)-[#314](https://github.com/asharca/ToolPlane/issues/314)) ([#315](https://github.com/asharca/ToolPlane/issues/315)) ([b2bc31f](https://github.com/asharca/ToolPlane/commit/b2bc31f83790eac7558bcc78d452015759459514))
* **mcp:** 支持 uvx/uv 发布校验使用固定 40 位提交 SHA 的 HTTPS Git 来源 ([#303](https://github.com/asharca/ToolPlane/issues/303)) ([e0682b3](https://github.com/asharca/ToolPlane/commit/e0682b347b0c41b5f1f080e941739843ea91fcc5))
* **ui:** 提升消息弹窗层级至所有浮层之上并优化顶部居中交互 ([#305](https://github.com/asharca/ToolPlane/issues/305)) ([8915bf5](https://github.com/asharca/ToolPlane/commit/8915bf5e589c556e82f13e9f2532799e181f3960))

## [0.44.0](https://github.com/asharca/ToolPlane/compare/v0.43.2...v0.44.0) (2026-11-20)


### Features

* **site:** 将落地页重设计为交互式产品演示 ([#286](https://github.com/asharca/ToolPlane/issues/286)) ([db1c100](https://github.com/asharca/ToolPlane/commit/db1c10009be001dc12149f3fa7b9192fef740884))
* **ui:** 优化耗时瀑布图交互并禁止弹窗外层滚动 ([#285](https://github.com/asharca/ToolPlane/issues/285)) ([a5d5cab](https://github.com/asharca/ToolPlane/commit/a5d5cab660ed80a06f0491cb0a25d7d19cf84693))


### Performance Improvements

* **chat:** 进入助手页时不再等待远端 MCP 工具发现 ([#284](https://github.com/asharca/ToolPlane/issues/284)) ([2bb43cc](https://github.com/asharca/ToolPlane/commit/2bb43ccdb64842a195417cfe2972ff4937e00ce0))

## [0.43.2](https://github.com/asharca/ToolPlane/compare/v0.43.1...v0.43.2) (2026-11-20)


### Bug Fixes

* **runtime:** 避免瞬时超时锁死运行时导致在线更新停机 ([#282](https://github.com/asharca/ToolPlane/issues/282)) ([6195407](https://github.com/asharca/ToolPlane/commit/6195407b5c712f5af5c0697be621df68b90631cf))

## [0.43.1](https://github.com/asharca/ToolPlane/compare/v0.43.0...v0.43.1) (2026-11-20)


### Bug Fixes

* **agents:** 修复频道回复长时间停顿并补充插件同步反馈 ([#279](https://github.com/asharca/ToolPlane/issues/279)) ([d65d08b](https://github.com/asharca/ToolPlane/commit/d65d08beebeb7fb6860d17c735fe50afe407b349))
* **agents:** 工具执行后切换兜底模型并原地续跑 ([#280](https://github.com/asharca/ToolPlane/issues/280)) ([f3f9870](https://github.com/asharca/ToolPlane/commit/f3f9870388681f0f6eb4ea41957a5a17ca67bd23))

## [0.43.0](https://github.com/asharca/ToolPlane/compare/v0.42.1...v0.43.0) (2026-11-19)


### ⚠ BREAKING CHANGES

* **storage:** 按用户限制存储与工作区数量并新增文件管理 ([#275](https://github.com/asharca/ToolPlane/issues/275))
* **platform:** 拆分执行与控制台模块并统一授权边界 ([#274](https://github.com/asharca/ToolPlane/issues/274))

### Features

* **storage:** 按用户限制存储与工作区数量并新增文件管理 ([#275](https://github.com/asharca/ToolPlane/issues/275)) ([ab86763](https://github.com/asharca/ToolPlane/commit/ab8676341e610f083b828a72cbed9c557f330bb9))


### Refactors

* **platform:** 拆分执行与控制台模块并统一授权边界 ([#274](https://github.com/asharca/ToolPlane/issues/274)) ([2664cf8](https://github.com/asharca/ToolPlane/commit/2664cf87cdbd88a01faf78421fbd4adda5eb2ddf))

## [0.42.1](https://github.com/asharca/ToolPlane/compare/v0.42.0...v0.42.1) (2026-11-17)


### Bug Fixes

* **work:** 修复耗时瀑布图超高时弹层首屏无法滚到顶部 ([#270](https://github.com/asharca/ToolPlane/issues/270)) ([afb853d](https://github.com/asharca/ToolPlane/commit/afb853d8478b268977d15fed838366953e174bf0))

## [0.42.0](https://github.com/asharca/ToolPlane/compare/v0.41.0...v0.42.0) (2026-11-17)


### Features

* **agents:** 收紧智能体设置弹窗，环境凭据移到沙箱页 ([#266](https://github.com/asharca/ToolPlane/issues/266)) ([9ca6fe5](https://github.com/asharca/ToolPlane/commit/9ca6fe5440ce27e2378a36d745d194d08af44933))


### Bug Fixes

* **agents:** 频道与对话回复恢复耗时瀑布图和工具过程记录 ([#267](https://github.com/asharca/ToolPlane/issues/267)) ([4b900ea](https://github.com/asharca/ToolPlane/commit/4b900ea309627a4a27990b9c53a362a5b9c66046))
* **work:** 发送后输入栏保留所选模型 ([#265](https://github.com/asharca/ToolPlane/issues/265)) ([d088769](https://github.com/asharca/ToolPlane/commit/d088769a2e3554be033243d7dec6ca4fce4b7f1b))

## [0.41.0](https://github.com/asharca/ToolPlane/compare/v0.40.0...v0.41.0) (2026-11-17)


### Features

* **agents:** 对话、频道与 A2A 回复支持耗时瀑布图 ([#263](https://github.com/asharca/ToolPlane/issues/263)) ([4fed68f](https://github.com/asharca/ToolPlane/commit/4fed68f3f3704841b899bc46245942dc5854926e))
* **work:** 回复总耗时可展开为步骤瀑布图 ([#261](https://github.com/asharca/ToolPlane/issues/261)) ([78607d1](https://github.com/asharca/ToolPlane/commit/78607d19363489c27bc33629d0e937dff1ad3f6f))


### Bug Fixes

* **agents:** 恢复智能体设置的分项侧栏 ([f947917](https://github.com/asharca/ToolPlane/commit/f9479174d70e5a9bc32149a66e94c6b942950d24))
* **channels:** 按工具调用分段发送频道回复，插话直接进入当前上下文 ([#260](https://github.com/asharca/ToolPlane/issues/260)) ([0873664](https://github.com/asharca/ToolPlane/commit/0873664da0acbee694352a6db158888d5bed6031))

## [0.40.0](https://github.com/asharca/ToolPlane/compare/v0.39.0...v0.40.0) (2026-11-17)


### ⚠ BREAKING CHANGES

* **console:** 移除从 OMP 导入智能体配置的功能，POST /api/v1/workspaces/{slug}/agents/import 与 /import/preview 不再可用。

### Features

* **agents:** 支持桌面浏览器沙箱与用户接管 ([#255](https://github.com/asharca/ToolPlane/issues/255)) ([dee4d4b](https://github.com/asharca/ToolPlane/commit/dee4d4bd271b09eb62db39f349cd8da585f3ee48))
* **console:** 统一首次上手引导并精简导航与设置界面 ([#257](https://github.com/asharca/ToolPlane/issues/257)) ([a6d757f](https://github.com/asharca/ToolPlane/commit/a6d757f16ce35152c991a1a3ce6d1145864dd345))


### Bug Fixes

* **agents:** 推理摘要标题用作运行状态，工具路径摘要保留文件名 ([#256](https://github.com/asharca/ToolPlane/issues/256)) ([cebed19](https://github.com/asharca/ToolPlane/commit/cebed198727d0c171a315aeded8ac1177ad712e2))
* **agents:** 频道执行失败带出原因，支持实时进度与按 Agent 设置任务时限 ([#258](https://github.com/asharca/ToolPlane/issues/258)) ([f66a9cd](https://github.com/asharca/ToolPlane/commit/f66a9cd91d39e8ffeec532a333e73b20513ec418))

## [0.39.0](https://github.com/asharca/ToolPlane/compare/v0.38.1...v0.39.0) (2026-11-16)


### Features

* **agents:** 上下文占用显示 Pi 分类明细 ([#228](https://github.com/asharca/ToolPlane/issues/228)) ([53c81b9](https://github.com/asharca/ToolPlane/commit/53c81b95ab65d3492dc3162e7a62f5ad8d4f9363))
* **agents:** 升级 Pi SDK 至 1.5.2 并原地兼容 0.87.1 修订与会话 ([#229](https://github.com/asharca/ToolPlane/issues/229)) ([fe48926](https://github.com/asharca/ToolPlane/commit/fe489260e7ac7dc0ae3dcf8dba41db250a53cdc9))
* **agents:** 回合中途超出月度预算时告警 ([#234](https://github.com/asharca/ToolPlane/issues/234)) ([c460d78](https://github.com/asharca/ToolPlane/commit/c460d78abbf61eaf83962ca1a9e95c0c64977b22))
* **agents:** 支持兜底模型以及压缩与标题角色模型 ([#240](https://github.com/asharca/ToolPlane/issues/240)) ([0943c90](https://github.com/asharca/ToolPlane/commit/0943c9065556a036246dd0a29282c8a99d42e2e0))
* **agents:** 支持按修订加载项目指令文件（AGENTS.md） ([#232](https://github.com/asharca/ToolPlane/issues/232)) ([1075bfb](https://github.com/asharca/ToolPlane/commit/1075bfb6e85931712903117e08c3473cba9117d6))
* **agents:** 支持默认思考强度并在 Work 输入框调整 ([#227](https://github.com/asharca/ToolPlane/issues/227)) ([3655271](https://github.com/asharca/ToolPlane/commit/3655271fc571296a47d5f60ce18f9e674dad5bca))
* **agents:** 新增 advisor 审查模型，在回合中注入建议 ([#251](https://github.com/asharca/ToolPlane/issues/251)) ([3853231](https://github.com/asharca/ToolPlane/commit/3853231bb0ea27c417743d98ebf1ee699b4374fd))
* **agents:** 新增 browser 可选工具，默认沙箱镜像内置 Chromium ([#249](https://github.com/asharca/ToolPlane/issues/249)) ([76e3522](https://github.com/asharca/ToolPlane/commit/76e352207cd4994409f5713fe2ab2d4f8b488d8e))
* **agents:** 新增 checkpoint/rewind/context_notes 工具与 /handoff 命令 ([#246](https://github.com/asharca/ToolPlane/issues/246)) ([2e4569c](https://github.com/asharca/ToolPlane/commit/2e4569cc4ee45a1fa47c4177198eda3674df7868))
* **agents:** 新增 web_search 与 web_fetch 可选工具 ([#242](https://github.com/asharca/ToolPlane/issues/242)) ([12bc8cd](https://github.com/asharca/ToolPlane/commit/12bc8cdc27d14d5a42c7e407508ce896190f5356))
* **agents:** 新增保留会话状态的 eval 可选工具 ([#244](https://github.com/asharca/ToolPlane/issues/244)) ([2c9f890](https://github.com/asharca/ToolPlane/commit/2c9f89020fcc58969dfaf7b474351ba1bbbf2faf))
* **agents:** 新增基于 DAP 的 debug 可选工具 ([#248](https://github.com/asharca/ToolPlane/issues/248)) ([58cc308](https://github.com/asharca/ToolPlane/commit/58cc3089ad9595a14e7c9cdf938be9093734acad))
* **agents:** 新增基于语言服务器的 lsp 可选工具 ([#247](https://github.com/asharca/ToolPlane/issues/247)) ([a0343de](https://github.com/asharca/ToolPlane/commit/a0343de280652701f2ea0aa334cc12ec1dc428bc))
* **agents:** 新增按修订启用的可选内置工具机制 ([#233](https://github.com/asharca/ToolPlane/issues/233)) ([ffe0359](https://github.com/asharca/ToolPlane/commit/ffe0359b32ff07812e3ddeeb9df7bd45d6ee5ed9))
* **agents:** 新增沙箱内并发子代理 task 可选工具 ([#245](https://github.com/asharca/ToolPlane/issues/245)) ([072f659](https://github.com/asharca/ToolPlane/commit/072f6597585f85cab0aeca22676315128c443b03))
* **agents:** 新增流式规则，匹配输出或工具调用时提醒或阻止 ([#235](https://github.com/asharca/ToolPlane/issues/235)) ([862577d](https://github.com/asharca/ToolPlane/commit/862577d9cb78593956e4a412636ab093c3257c6b))
* **agents:** 新增跨会话的 Agent 记忆工具与管理面板 ([#243](https://github.com/asharca/ToolPlane/issues/243)) ([d070756](https://github.com/asharca/ToolPlane/commit/d070756246c40a4054deef0a2ebdebc9cbabdc03))
* **agents:** 新增逐工具审批，支持控制台与频道短码审批 ([#241](https://github.com/asharca/ToolPlane/issues/241)) ([2084ab3](https://github.com/asharca/ToolPlane/commit/2084ab32f956ea290cef899567bf8824dbd8d0a5))
* **agents:** 模型网关对已登记环境凭据做占位符混淆 ([#250](https://github.com/asharca/ToolPlane/issues/250)) ([042e1e0](https://github.com/asharca/ToolPlane/commit/042e1e0245ad96cc29ef25a8a8f28ae8b10ad35e))
* **agents:** 触发器会话分组并支持将结果发送到频道 ([#226](https://github.com/asharca/ToolPlane/issues/226)) ([78442ca](https://github.com/asharca/ToolPlane/commit/78442ca91b34cda4fbc570529a5600f6a8050d3c))
* **work:** 在工具调用中显示 edit/write 的文件 diff ([#231](https://github.com/asharca/ToolPlane/issues/231)) ([1888645](https://github.com/asharca/ToolPlane/commit/1888645758ae29b097f9a2bf8e8787e8c402131a))
* **work:** 支持在 Agent 运行中插话和排队追问 ([#238](https://github.com/asharca/ToolPlane/issues/238)) ([86bf66d](https://github.com/asharca/ToolPlane/commit/86bf66d7eba6424f5b9ba4e976d131786fca4aa1))
* **work:** 支持导出 Agent 会话为 JSONL、HTML 或 Markdown ([#236](https://github.com/asharca/ToolPlane/issues/236)) ([9138b3c](https://github.com/asharca/ToolPlane/commit/9138b3cc678774906d9379311644af071fa45e19))
* **work:** 支持编辑消息重新执行、重试最后一轮和从消息分支 ([#237](https://github.com/asharca/ToolPlane/issues/237)) ([2f110ac](https://github.com/asharca/ToolPlane/commit/2f110ac428b00b7ccc1a4221b742e10ad20b125f))
* **work:** 输入框支持 @ 引用已授权的委派 Agent ([#239](https://github.com/asharca/ToolPlane/issues/239)) ([c436bcb](https://github.com/asharca/ToolPlane/commit/c436bcb00546c361cdac0c92443635ff8a506cc2))


### Bug Fixes

* **agents:** 旧 Agent 浏览入口改为跳转插件中心并更新失效路径引用 ([#230](https://github.com/asharca/ToolPlane/issues/230)) ([ce0008d](https://github.com/asharca/ToolPlane/commit/ce0008d09fa8799477a2c26ba0d2fb85f87061e9))

## [0.38.1](https://github.com/asharca/ToolPlane/compare/v0.38.0...v0.38.1) (2026-11-12)


### Bug Fixes

* **agents:** 理清自进化界面概念与流程 ([#223](https://github.com/asharca/ToolPlane/issues/223)) ([bbbc089](https://github.com/asharca/ToolPlane/commit/bbbc08991543c0037e19175cb0a493eb169cfe96))

## [0.38.0](https://github.com/asharca/ToolPlane/compare/v0.37.0...v0.38.0) (2026-11-12)


### Features

* **agents:** 添加受控自进化与修订差异审核 ([#221](https://github.com/asharca/ToolPlane/issues/221)) ([2618a82](https://github.com/asharca/ToolPlane/commit/2618a827831dd10e77168514b538d7433e3e7555))

## [0.37.0](https://github.com/asharca/ToolPlane/compare/v0.36.2...v0.37.0) (2026-11-11)


### Features

* **admin:** 重构管理控制台并完善后台结构化日志 ([#217](https://github.com/asharca/ToolPlane/issues/217)) ([858fbf1](https://github.com/asharca/ToolPlane/commit/858fbf1e87bae17c0b4b3d7db94f735d24870418))
* 同一智能体的会话共享 HOME 与 shared 目录 ([#218](https://github.com/asharca/ToolPlane/issues/218)) ([3deb1e1](https://github.com/asharca/ToolPlane/commit/3deb1e1a8d0a2646b5d88a0b7f454b779c7efb94))


### Bug Fixes

* 修复发布验收的宿主环境与过期测试契约 ([#220](https://github.com/asharca/ToolPlane/issues/220)) ([9ed055e](https://github.com/asharca/ToolPlane/commit/9ed055ef6bf06ae956e8e848e09df26046daa442))

## [0.36.2](https://github.com/asharca/ToolPlane/compare/v0.36.1...v0.36.2) (2026-11-11)


### Bug Fixes

* **a2a:** 恢复任务结束后的工具调用过程记录 ([#215](https://github.com/asharca/ToolPlane/issues/215)) ([c3abe03](https://github.com/asharca/ToolPlane/commit/c3abe0355b79ea2b2f8b2ff539f327b31db7609a))

## [0.36.1](https://github.com/asharca/ToolPlane/compare/v0.36.0...v0.36.1) (2026-11-11)


### Bug Fixes

* **work:** 修复共享会话历史读取与频道折叠分组 ([#213](https://github.com/asharca/ToolPlane/issues/213)) ([335659a](https://github.com/asharca/ToolPlane/commit/335659ab98ae071c772a3527dd3cc358a466603d))

## [0.36.0](https://github.com/asharca/ToolPlane/compare/v0.35.2...v0.36.0) (2026-11-11)


### Features

* **a2a:** 在工作侧栏以只读会话展示收到的 A2A 任务 ([#211](https://github.com/asharca/ToolPlane/issues/211)) ([c195f19](https://github.com/asharca/ToolPlane/commit/c195f19c091bf81a75b551385192fda60884e737))
* **sandbox:** 记录共享沙箱安装的软件并在容器重建后重装 ([#208](https://github.com/asharca/ToolPlane/issues/208)) ([8551959](https://github.com/asharca/ToolPlane/commit/8551959b09df1a3ca57c2bfacac60699a7918644))


### Bug Fixes

* **a2a:** 保留中文附件文件名并编码下载响应头 ([c117bf6](https://github.com/asharca/ToolPlane/commit/c117bf68a0582c6a250430d826c948e05cdf1cbf))
* **plugins:** 允许 Agent 执行期间同步插件和修改绑定 ([#209](https://github.com/asharca/ToolPlane/issues/209)) ([cf4322e](https://github.com/asharca/ToolPlane/commit/cf4322e578379c422ac50ae8beeae9f4abebc111))

## [0.35.2](https://github.com/asharca/ToolPlane/compare/v0.35.1...v0.35.2) (2026-11-10)


### Bug Fixes

* **a2a:** 文件超限返回具体原因，任务文件限额改由管理后台配置 ([#206](https://github.com/asharca/ToolPlane/issues/206)) ([c7036df](https://github.com/asharca/ToolPlane/commit/c7036df32bf614e3ed0ffeb9d74af1eeab88e162))
* **work:** 工具错误仅记为失败结果，正文与工具调用按序穿插展示 ([#205](https://github.com/asharca/ToolPlane/issues/205)) ([3421f85](https://github.com/asharca/ToolPlane/commit/3421f85f3aa8edee83eb02bbbc3482869300a618))

## [0.35.1](https://github.com/asharca/ToolPlane/compare/v0.35.0...v0.35.1) (2026-11-10)


### Bug Fixes

* **a2a:** 沙箱文件与 MCP 结果文件改用管理员配置的上限 ([#203](https://github.com/asharca/ToolPlane/issues/203)) ([ec62777](https://github.com/asharca/ToolPlane/commit/ec627774cdf6857d29e2c070bf02dccd52e2e033))
* **chat:** 助手消息按实际顺序穿插显示处理过程与正文 ([#201](https://github.com/asharca/ToolPlane/issues/201)) ([f40a44d](https://github.com/asharca/ToolPlane/commit/f40a44da54db24b72f45c250b133537eed62c2ac))
* **chat:** 对话处理过程默认折叠，流式输出不再跳动 ([#202](https://github.com/asharca/ToolPlane/issues/202)) ([d5920fc](https://github.com/asharca/ToolPlane/commit/d5920fcd0050e89c9cc773ad02c7a0b4cb39ce04))

## [0.35.0](https://github.com/asharca/ToolPlane/compare/v0.34.0...v0.35.0) (2026-11-09)


### Features

* **mcp:** 支持查看已保存的环境变量值，受影响对象显示名称 ([#197](https://github.com/asharca/ToolPlane/issues/197)) ([2f88450](https://github.com/asharca/ToolPlane/commit/2f88450d6af8c4a8823d3add7be7bb5e5293cd19))


### Bug Fixes

* **agents:** 在设置中克隆智能体并可选复制 MCP、技能和插件 ([#199](https://github.com/asharca/ToolPlane/issues/199)) ([a1cb27c](https://github.com/asharca/ToolPlane/commit/a1cb27c9144250bdc034934c4343a4873152d8fc))

## [0.34.0](https://github.com/asharca/ToolPlane/compare/v0.33.3...v0.34.0) (2026-11-07)


### Features

* **agents:** 支持同一沙箱内多会话并发 ([#179](https://github.com/asharca/ToolPlane/issues/179)) ([3b6771a](https://github.com/asharca/ToolPlane/commit/3b6771afee34a425c1262936283a2aedcab4dd6c))
* **console:** 优化工作区成员与通知管理 ([#180](https://github.com/asharca/ToolPlane/issues/180)) ([0e92f71](https://github.com/asharca/ToolPlane/commit/0e92f71149ed5cb309e04b305bf35a1b472fee99))
* observe channel and A2A execution live ([#193](https://github.com/asharca/ToolPlane/issues/193)) ([3d0e3a2](https://github.com/asharca/ToolPlane/commit/3d0e3a2152aaa792a72dc8a0639fb71856859cc6))
* **plugins:** 安全预览固定版本资源 ([#189](https://github.com/asharca/ToolPlane/issues/189)) ([814e6de](https://github.com/asharca/ToolPlane/commit/814e6de8c7c7a01438f24f7cf8b6178871e4413d))
* **plugins:** 展示固定版本身份与能力筛选 ([#192](https://github.com/asharca/ToolPlane/issues/192)) ([95a7957](https://github.com/asharca/ToolPlane/commit/95a7957bd2fdef866b30751eb5be06a1aa590c3c))
* **plugins:** 打通插件选择到智能体草稿流程 ([#191](https://github.com/asharca/ToolPlane/issues/191)) ([c994227](https://github.com/asharca/ToolPlane/commit/c9942274626b0388fbf11e0f0f5f46b4865e7288))
* **plugins:** 拆分插件中心与我的插件，支持在智能体设置内添加市场插件 ([#194](https://github.com/asharca/ToolPlane/issues/194)) ([8ec062c](https://github.com/asharca/ToolPlane/commit/8ec062c9f64ac67883a288d35221e5ece7cdcbcd))


### Bug Fixes

* **channels:** 重构频道发送人准入、会话路由与持久化入站 ([#178](https://github.com/asharca/ToolPlane/issues/178)) ([59b13ed](https://github.com/asharca/ToolPlane/commit/59b13ed75446beb66ff3aa7c68a1175cda464a7f))
* **plugins:** 保留搜索条件并修正已添加空态 ([#188](https://github.com/asharca/ToolPlane/issues/188)) ([955a5f2](https://github.com/asharca/ToolPlane/commit/955a5f273af8290699ecaeb5385990896af25e96))
* **plugins:** 前置移动端安装与版本操作 ([#190](https://github.com/asharca/ToolPlane/issues/190)) ([00ac756](https://github.com/asharca/ToolPlane/commit/00ac756a2a7a017dd4d1695ffa52b8fee27f7ab0))
* **plugins:** 区分草稿选择与已应用插件版本 ([#187](https://github.com/asharca/ToolPlane/issues/187)) ([56b312d](https://github.com/asharca/ToolPlane/commit/56b312da28420873bbbb7a117f0ca515c4dc2521))


### Refactors

* **observability:** 移除已失效的旧 Toolkit 插件遥测 ([#195](https://github.com/asharca/ToolPlane/issues/195)) ([4b46b07](https://github.com/asharca/ToolPlane/commit/4b46b0798c49e3955a9c634bc4ae840598998193))

## [0.33.3](https://github.com/asharca/ToolPlane/compare/v0.33.2...v0.33.3) (2026-11-04)


### Bug Fixes

* 简化沙箱管理并支持配置空闲自动关闭 ([#176](https://github.com/asharca/ToolPlane/issues/176)) ([d68d04b](https://github.com/asharca/ToolPlane/commit/d68d04bf61f7666e577716c8edd79ceb2bbebf4e))

## [0.33.2](https://github.com/asharca/ToolPlane/compare/v0.33.1...v0.33.2) (2026-11-04)


### Bug Fixes

* **observability:** preserve complete logs and native task details ([#172](https://github.com/asharca/ToolPlane/issues/172)) ([06a1024](https://github.com/asharca/ToolPlane/commit/06a10249f6950eab25c064b06c38f5e394f9faf1))

## [0.33.1](https://github.com/asharca/ToolPlane/compare/v0.33.0...v0.33.1) (2026-11-04)


### Bug Fixes

* preserve shared legacy sandbox mappings during upgrade ([#170](https://github.com/asharca/ToolPlane/issues/170)) ([6826062](https://github.com/asharca/ToolPlane/commit/6826062e4b8e4e21b377e07921ca22d14e0b8ca2))

## [0.33.0](https://github.com/asharca/ToolPlane/compare/v0.32.0...v0.33.0) (2026-11-04)

### 新增

- 智能体支持 Pi SDK 与 OMP 两套独立原生执行内核，提供原生工具、插件、技能、交互对话和持久会话；支持将 OMP 配置转换为平台资源，并在预览、权限审阅后应用。
- 智能体与助手使用不可变能力修订，固定模型、提示词、插件和 MCP 授权；变更通过显式审阅应用，既有会话保持原修订，可通过升级入口前移。
- OMP 原生子任务与平台智能体委派可以同时启用。平台委派使用已审阅的父子授权边，不要求子智能体开放全局入站；支持等待结果、异步提交及子任务活动展示。
- 插件中心统一管理 GitHub 固定提交中的版本化资源，支持来源同步、成员选择、权限审阅及更新差异。插件 README、变更记录和不可变来源可在控制台查看。
- 同一智能体共享持久 Docker 执行环境，每个会话拥有独立工作目录、HOME 和原生历史；不同智能体保留独立容器与可写卷。支持会话目录迁移、空闲回收及保留卷恢复。
- 增加管理员配置的智能体与平台执行并发限制、可取消排队、沙箱批量启停，以及受工作区授权约束的外挂沙箱与 SSH 服务器配置。
- 增加按请求关联的 MCP／A2A 日志、任务时间线及文件产物传递；调试请求体仅管理员可见，经过脱敏并限时保留。

### 改进与修复

- Work 展示排队、准备、等待模型、生成和工具执行阶段，支持持久订阅、刷新恢复、原生交互与完成通知；客户端断开不再等同取消执行。
- 批量写入每轮可信宿主脚本，减少 Pi／OMP 准备阶段的 Docker 命令往返，同时保留覆盖、完整性校验和授权边界。
- 修复后台数据刷新重建终端 PTY、丢失 shell 状态和未提交命令的问题；终端输入串行发送，关闭前排空待写入内容，晚返回的创建请求按自身会话回收。
- 修复首次启动失败后，将界面失败记录误判为原生会话历史而无法继续的问题。真正产生正文、推理或工具活动的会话仍必须恢复历史，不静默重建或自动重放旧请求。
- 修复 OMP 原生 MCP 刷新移除平台宿主工具、模型流代理压缩协商及共享沙箱原生历史路径迁移问题。
- 统一助手与智能体的消息、工具结果、复制、模型选择和执行进度展示；保留运行期间输入的下一条草稿，避免流结束或组件重挂载清空内容。
- 优化工作区侧栏、设置弹层、修订升级说明、插件详情和响应式终端交互；修复重复导航、活动区域裁剪及后台刷新引起的列表跳变。
- 更新受管启动与升级流程，先排空运行时所有权，再替换文件并重启；以 readiness、目标版本和新进程身份共同确认升级完成。
- 提交与推送钩子检查暂存快照和共享 lint／类型规则；CI 聚焦核心行为、授权和恢复边界，不再使用全仓覆盖率百分比作为门槛。

### 不兼容变化与升级

- 运行环境要求 Node.js **26.12.1 或更高版本**。Hermes 执行内核及其记录移除；其他已退役运行时的保留历史只读，不能恢复旧执行或复用旧凭据。
- 原资源中心改为插件中心，官方仓库为 `asharca/toolplane-plugins`。公共目录内容只来自固定 GitHub 提交，不再提供旧的手工目录发布、直接 npm／Git／ZIP 发布和旧市场安装入口；工作区私有创作与会话附件保持独立。
- 智能体沙箱由独立会话容器迁移为智能体共享容器与会话目录。同一智能体内不再承诺进程／容器级隔离；目录分离不能替代操作系统安全边界。
- 升级前备份数据库及沙箱卷，应用本版本全部 Prisma 迁移并重新生成客户端，按单运行时所有者流程受控重启。旧会话卷按首次使用迁移，失败时保留原数据，不用空工作区替代。
- 公共 Agent API 基础设施保留，但当前运行时不支持公共 Endpoint 执行。助手继续采用独立修订与持久 Runs，仅支持远程 MCP，不执行智能体、技能、stdio 或 A2A。
- 公共开发文档已迁至独立站点；应用内旧 `/docs` 路径提供兼容跳转，实时 OpenAPI 仍由实例提供。

升级与恢复细节见 [运行时运维](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/RUNTIME_OPERATIONS) 和 [沙箱指南](https://asharca.github.io/toolplane-docs/docs/zh/guides/docs/SANDBOXES)。

## [0.32.0](https://github.com/asharca/ToolPlane/compare/v0.31.2...v0.32.0) (2026-09-28)

### Features
* rebuild console chat and adopt persistent Pi agent harness ([#160](https://github.com/asharca/ToolPlane/issues/160)) ([138e20b](https://github.com/asharca/ToolPlane/commit/138e20b4c51c5f2c4e82f060ba30ac3e9bfc65d1))
* restore streaming sandbox runner for dedicated Work runtimes ([#159](https://github.com/asharca/ToolPlane/issues/159)) ([40d8869](https://github.com/asharca/ToolPlane/commit/40d88697058f6410efdb9d2a9b91ae7cb336fd67))
* rebuild agent and assistant chats with the full beUI Chat App resource tree and conversation components
* streamline assistant and agent beUI sidebars and responsive headers; separate the assistant editor from the chat page
* move assistant creation into the list header, add per-assistant session creation, and remove the Work sidebar search and top actions
* remove the workspace Agent manager from the Work list options while keeping create-only entry
* automatically fill and persist provider model prices, pricing tiers, context/output limits, reasoning, and input modalities from exact catalog matches; prioritize the selected Pi provider or known endpoint, then the native protocol catalog for compatible proxies; populate editable model fields, preserve manual values, and leave unresolved models unset
* configure provider pricing with Pi's native base rates and optional `tiers[]`: add/remove multiple tiers, edit input thresholds and all four token rates, and preserve tier data when settings collapse; clarify that cached input counts toward strict thresholds and the highest matching tier prices the entire request

### Bug Fixes
* upgrade React and React DOM to 19.3.0 so animated form controls keep pending submissions disabled until the action settles
* align Shiki with the Streamdown code plugin so clean installs share compatible highlighting types
* hide closed and exiting overlays from assistive technology, focus visible controls when dialogs open, and expose required custom form controls correctly
* render initial virtualized table rows before client measurement and preserve keyboard input during IME composition
* keep toolkit sync scripts compatible with macOS Bash by moving the embedded Node heredoc outside command substitution
* use a disposable PostgreSQL test database in CI and align regression coverage with Pi-only creation, native protocol catalog references, and current chat controls
* synchronize chat sidebar state after rendering to keep responsive resizing compatible with React ref rules
* center the provider model test icon alongside edit and remove actions by using the stateful button's icon slot instead of its animated text slot
* keep the theme bootstrap executable during SSR but inert on client mounts, avoiding React script warnings while preserving theme persistence and switching
* align knowledge base sidebar, tabs, and content with the WorkspaceShell surface and reuse shared sidebar primitives
* sync workspace shell menus and sidebar hover animation with current beUI source
* prevent sidebar action menus from reopening during dismissal
* keep the agent prompt composer full-width inside its tools popover
* show an Agent's green indicator only while it has a running Work session; clear it on completion, with yellow warnings and red errors
* align model provider navigation, search, and icon actions on desktop and mobile; show beUI Tooltip only for icon-only controls and collapsed sidebar navigation, not visible text labels
* bound beUI form select option lists to a scrollable viewport so provider formats do not stretch their dialog
* save new model providers immediately, then discover models through an independent request with per-provider progress, failure, and refresh controls; keep saved providers and model caches on discovery failure
* update the Pi model catalog to 0.87.1, including GPT-6 models, and recognize native provider metadata even when other Pi providers list the same model ID
* refresh stale automatically discovered context/output limits and full pricing tiers from the official Pi catalog during discovery and provider-page backfill; preserve manually edited values and unmatched model metadata
* correct Pi 0.87.1's stale OpenAI GPT-6 Astra/Sol/Luna context metadata to the documented 1,050,000-token maximum when importing or refreshing provider models; retain the separate 272,000-token pricing threshold, manual limits, and provider-specific catalog values

## [0.31.2](https://github.com/asharca/ToolPlane/compare/v0.31.1...v0.31.2) (2026-09-24)


### Bug Fixes

* allow native chat tasks without a2a opt-in ([8261678](https://github.com/asharca/ToolPlane/commit/8261678028cf5fbf370bad7d3e777d32b1e32825))

## [0.31.1](https://github.com/asharca/ToolPlane/compare/v0.31.0...v0.31.1) (2026-09-24)


### Bug Fixes

* avoid conflicting workspace sandbox routes ([#152](https://github.com/asharca/ToolPlane/issues/152)) ([fc5bbd6](https://github.com/asharca/ToolPlane/commit/fc5bbd643f55118390b99639e6a875c9295ac682))

## [0.31.0](https://github.com/asharca/ToolPlane/compare/v0.30.0...v0.31.0) (2026-09-23)


### Features

* export sandbox MCP for ChatGPT OAuth and add SSH sandboxes ([#148](https://github.com/asharca/ToolPlane/issues/148)) ([cb71998](https://github.com/asharca/ToolPlane/commit/cb71998c66dfaa53d76b80fb52273680b62414cf))


### Bug Fixes

* preserve work page through workspace login ([#150](https://github.com/asharca/ToolPlane/issues/150)) ([af61f9a](https://github.com/asharca/ToolPlane/commit/af61f9a296ed0e121455f7db6632e9760614fe4f))

## [0.30.0](https://github.com/asharca/ToolPlane/compare/v0.29.0...v0.30.0) (2026-09-23)


### Features

* add independent Hermes RPC sandbox runtime ([#141](https://github.com/asharca/ToolPlane/issues/141)) ([2fe394c](https://github.com/asharca/ToolPlane/commit/2fe394cdbe8e8c1624e21b6d9175f19a958ea83a))
* unify native A2A tasks, local Agent delegation and durable continuations ([#145](https://github.com/asharca/ToolPlane/issues/145)) ([84599a8](https://github.com/asharca/ToolPlane/commit/84599a8185988d150f68e68ba23baf3d1e9c02de))


### Bug Fixes

* harden authorization, toolkit sync, runtime ownership and attachment lifecycle ([#130](https://github.com/asharca/ToolPlane/issues/130)–[#137](https://github.com/asharca/ToolPlane/issues/137)) ([#138](https://github.com/asharca/ToolPlane/issues/138)) ([35c308e](https://github.com/asharca/ToolPlane/commit/35c308e83e75228f1b42e7660ceefdc1e459d04f))
* **mcp:** 支持 HTTP 远程 MCP 并明确提示明文传输风险 ([#147](https://github.com/asharca/ToolPlane/issues/147)) ([f1d44d4](https://github.com/asharca/ToolPlane/commit/f1d44d40b3fdb4757168ebfb820c91d2e949c723))
* restore MCP request payload logs ([#143](https://github.com/asharca/ToolPlane/issues/143)) ([2c0bce0](https://github.com/asharca/ToolPlane/commit/2c0bce03387337620781efbf078955179d87c53e))

## [0.29.0](https://github.com/asharca/ToolPlane/compare/v0.28.0...v0.29.0) (2026-09-10)


### Features

* complete workspace lifecycle, admin workflows and observability ([#125](https://github.com/asharca/ToolPlane/issues/125)) ([93e728f](https://github.com/asharca/ToolPlane/commit/93e728f04b8a04da5a346e5c664f8adc0963a2e2))
* persist workspace sidebar organization ([#122](https://github.com/asharca/ToolPlane/issues/122)) ([410e25f](https://github.com/asharca/ToolPlane/commit/410e25f45708af03adfe0550387abf862712b343))
* refine workspace and personal settings navigation ([#127](https://github.com/asharca/ToolPlane/issues/127)) ([d37c1a5](https://github.com/asharca/ToolPlane/commit/d37c1a55c7f1eb335d8bc059d7a117cd18f7cf23))
* unify assistant composer tools ([#120](https://github.com/asharca/ToolPlane/issues/120)) ([24db3e0](https://github.com/asharca/ToolPlane/commit/24db3e0460580949bc4a0777aff83963632e91e3))


### Bug Fixes

* load skills in Claude sandbox runtime ([#124](https://github.com/asharca/ToolPlane/issues/124)) ([67b2a6a](https://github.com/asharca/ToolPlane/commit/67b2a6aaf31f0a2ea713311f065e4c1302a5b369))
* MCP viewport overflow and standalone feature windows ([#126](https://github.com/asharca/ToolPlane/issues/126)) ([bafbcc5](https://github.com/asharca/ToolPlane/commit/bafbcc56f099280e01d4099da15bc4dac8425d90))
* reorder sidebar assistants and conversations ([#123](https://github.com/asharca/ToolPlane/issues/123)) ([a5cd39d](https://github.com/asharca/ToolPlane/commit/a5cd39d7c5018167f8277db1d7827d64bc7f90a7))
* **ui:** remove assistant composer top gap ([00769f6](https://github.com/asharca/ToolPlane/commit/00769f6913d837ea7ea8739868a0d76682a101a5))

## [0.28.0](https://github.com/asharca/ToolPlane/compare/v0.27.0...v0.28.0) (2026-09-06)


### Features

* add sandbox-scoped agent channels and native commands ([#116](https://github.com/asharca/ToolPlane/issues/116)) ([469183a](https://github.com/asharca/ToolPlane/commit/469183a3d26ec54ae39477f145f869fe7e3037e3))
* **console:** expand assistant and agent configuration ([#115](https://github.com/asharca/ToolPlane/issues/115)) ([0c73603](https://github.com/asharca/ToolPlane/commit/0c73603e400e6e42d6a90d4545fc8ca5b3e8e300))
* refine workspace UI and agent runtime lifecycle ([#111](https://github.com/asharca/ToolPlane/issues/111)) ([442d223](https://github.com/asharca/ToolPlane/commit/442d223be9cf9c2b043b03be5c549bf960113878))

## [0.27.0](https://github.com/asharca/ToolPlane/compare/v0.26.0...v0.27.0) (2026-09-04)


### Features

* **console:** improve work feedback and resource management ([089773b](https://github.com/asharca/ToolPlane/commit/089773bf8c979081d777f4b1a56f7fed644f6ed6))


### Bug Fixes

* **connector:** skip npm audit during hosted install ([105f22f](https://github.com/asharca/ToolPlane/commit/105f22f53fa74abf26e9ca64e2cb9374ac8a8ca2))

## [0.26.0](https://github.com/asharca/ToolPlane/compare/v0.25.0...v0.26.0) (2026-09-03)


### Features

* **console:** add collapsible workspace sidebar ([#105](https://github.com/asharca/ToolPlane/issues/105)) ([d3c6ae7](https://github.com/asharca/ToolPlane/commit/d3c6ae7d9c2756a28bcd19ba0caa3c4be5fe169f))
* **console:** improve workspace navigation and updates ([0f67442](https://github.com/asharca/ToolPlane/commit/0f6744288cc9813b0412a733e185594a7c101881))
* improve managed MCPs and console updates ([2c48e84](https://github.com/asharca/ToolPlane/commit/2c48e847a52c0e5dcc9a35ad04879f27148ff1aa))
* **mcp:** add managed remote runtime ([de3f5be](https://github.com/asharca/ToolPlane/commit/de3f5be77e1db37b2223a975cbd7514b0e7a4252))

## [0.25.0](https://github.com/asharca/ToolPlane/compare/v0.24.0...v0.25.0) (2026-09-02)


### Features

* **mcp:** configure trusted private remote targets ([3fabc2d](https://github.com/asharca/ToolPlane/commit/3fabc2d2f6dd36f80380eba4ef5ea1d099581404))

## [0.24.0](https://github.com/asharca/ToolPlane/compare/v0.23.1...v0.24.0) (2026-09-02)


### Features

* **mcp:** support remote HTTP MCP configs ([1c06cec](https://github.com/asharca/ToolPlane/commit/1c06cec565c94e50780d39f422640957cbb444d2))
* **ui:** extract reusable interface package ([#100](https://github.com/asharca/ToolPlane/issues/100)) ([d43eaa2](https://github.com/asharca/ToolPlane/commit/d43eaa2e67092368c8373697cd621b362698d8c8))
* **ui:** improve chat rendering and package release flow ([4922f67](https://github.com/asharca/ToolPlane/commit/4922f67a46d4d05fa89e4acafef9a97185fba3fa))

## [0.23.1](https://github.com/asharca/ToolPlane/compare/v0.23.0...v0.23.1) (2026-09-01)


### Bug Fixes

* **sandboxes:** retry failed screen sessions ([#99](https://github.com/asharca/ToolPlane/issues/99)) ([9469782](https://github.com/asharca/ToolPlane/commit/9469782d7e1bc355543444f993100ac2d4401a53))
* **sandboxes:** support Android and remote screens ([#97](https://github.com/asharca/ToolPlane/issues/97)) ([7de3a9c](https://github.com/asharca/ToolPlane/commit/7de3a9c7493f382768d3d34d3df4eae7b012b1fa))

## [0.23.0](https://github.com/asharca/ToolPlane/compare/v0.22.1...v0.23.0) (2026-08-31)


### Features

* **agents:** add Hermes conversation profiles ([#95](https://github.com/asharca/ToolPlane/issues/95)) ([9b10903](https://github.com/asharca/ToolPlane/commit/9b10903bac5a6d6fa813827a2b6709c664b15834))


### Bug Fixes

* **deploy:** pin pgvector to trixie ([3661fe3](https://github.com/asharca/ToolPlane/commit/3661fe32689d176b628ada808047801e96935ba5))

## [0.22.1](https://github.com/asharca/ToolPlane/compare/v0.22.0...v0.22.1) (2026-08-29)


### Bug Fixes

* **release:** preserve public directory in runtime artifacts ([daa780c](https://github.com/asharca/ToolPlane/commit/daa780c72bae28174ff34eea385341ad462418fc))

## [0.22.0](https://github.com/asharca/ToolPlane/releases/tag/v0.22.0) (2026-08-20)

### What's Changed
* feat: allow admin-configured skill import limits
* fix(skills): make large GitHub skill imports reliable
* feat(sandboxes): run interactive terminals as root with service-user Hermes CLI
* feat(sandboxes): make Hermes agent sudo an opt-in sandbox setting
* fix(sandboxes): surface the Hermes sudo opt-in in the managed runtime settings

**Full Changelog**: https://github.com/asharca/ToolPlane/compare/v0.21.7...v0.22.0

## [0.21.7](https://github.com/asharca/ToolPlane/releases/tag/v0.21.7) (2026-08-17)

### What's Changed
* fix: start the Hermes dashboard broker on boot by @renhedata in https://github.com/asharca/ToolPlane/pull/86


**Full Changelog**: https://github.com/asharca/ToolPlane/compare/v0.21.6...v0.21.7

## [0.21.6](https://github.com/asharca/ToolPlane/releases/tag/v0.21.6) (2026-08-17)

### What's Changed
* fix: keep startup recovery off the request path by @renhedata in https://github.com/asharca/ToolPlane/pull/85


**Full Changelog**: https://github.com/asharca/ToolPlane/compare/v0.21.5...v0.21.6

## [0.21.5](https://github.com/asharca/ToolPlane/releases/tag/v0.21.5) (2026-08-17)

### What's Changed
* fix(hermes): proxy dynamic dashboard assets by @renhedata in https://github.com/asharca/ToolPlane/pull/84


**Full Changelog**: https://github.com/asharca/ToolPlane/compare/v0.21.4...v0.21.5

## [0.21.4](https://github.com/asharca/ToolPlane/releases/tag/v0.21.4) (2026-08-17)

### What's Changed
* fix(hermes): make dashboard runtime files reliable by @renhedata in https://github.com/asharca/ToolPlane/pull/83


**Full Changelog**: https://github.com/asharca/ToolPlane/compare/v0.21.3...v0.21.4

## [0.21.3](https://github.com/asharca/ToolPlane/releases/tag/v0.21.3) (2026-08-17)

### What's Changed
* fix: run Hermes config checks as hermes user by @renhedata in https://github.com/asharca/ToolPlane/pull/82


**Full Changelog**: https://github.com/asharca/ToolPlane/compare/v0.21.2...v0.21.3

## [0.21.2](https://github.com/asharca/ToolPlane/releases/tag/v0.21.2) (2026-08-17)

### What's Changed
* feat(mcp): improve deployment management by @renhedata in https://github.com/asharca/ToolPlane/pull/81


**Full Changelog**: https://github.com/asharca/ToolPlane/compare/v0.21.1...v0.21.2

## [0.21.1](https://github.com/asharca/ToolPlane/releases/tag/v0.21.1) (2026-08-13)

### What's Changed
* fix: make Hermes channel restarts reliable by @renhedata in https://github.com/asharca/ToolPlane/pull/79
* refactor: adopt Radix primitives for dialogs and popovers by @renhedata in https://github.com/asharca/ToolPlane/pull/80


**Full Changelog**: https://github.com/asharca/ToolPlane/compare/v0.21.0...v0.21.1

## [0.21.0](https://github.com/asharca/ToolPlane/releases/tag/v0.21.0) (2026-08-10)

### What's Changed
* feat: add workspace Agent Control MCP by @renhedata in https://github.com/asharca/ToolPlane/pull/77
* feat: add public Agent API for Hermes runtimes by @renhedata in https://github.com/asharca/ToolPlane/pull/78


**Full Changelog**: https://github.com/asharca/ToolPlane/compare/v0.20.0...v0.21.0

## [0.20.0](https://github.com/asharca/ToolPlane/releases/tag/v0.20.0) (2026-08-09)

### What's Changed
* feat: production readiness, public discovery, and account recovery by @renhedata in https://github.com/asharca/ToolPlane/pull/76


**Full Changelog**: https://github.com/asharca/ToolPlane/compare/v0.19.1...v0.20.0

## [0.19.1](https://github.com/asharca/ToolPlane/releases/tag/v0.19.1) (2026-08-09)

### What's Changed
* fix: allow Hermes auto-TTS temporary output by @asharca in https://github.com/asharca/ToolPlane/pull/75


**Full Changelog**: https://github.com/asharca/ToolPlane/compare/v0.19.0...v0.19.1

## [0.19.0](https://github.com/asharca/ToolPlane/releases/tag/v0.19.0) (2026-08-08)

### What's Changed
* feat: configure MCP startup timeouts by @renhedata in https://github.com/asharca/ToolPlane/pull/74


**Full Changelog**: https://github.com/asharca/ToolPlane/compare/v0.18.2...v0.19.0

## [0.18.2](https://github.com/asharca/ToolPlane/releases/tag/v0.18.2) (2026-08-08)

### What's Changed
* fix: remove failed MCP runtime containers by @renhedata in https://github.com/asharca/ToolPlane/pull/73


**Full Changelog**: https://github.com/asharca/ToolPlane/compare/v0.18.1...v0.18.2

## [0.18.1](https://github.com/asharca/ToolPlane/releases/tag/v0.18.1) (2026-08-08)

### What's Changed
* fix: stream MCP config volume materialization by @renhedata in https://github.com/asharca/ToolPlane/pull/72


**Full Changelog**: https://github.com/asharca/ToolPlane/compare/v0.18.0...v0.18.1

## [0.18.0](https://github.com/asharca/ToolPlane/releases/tag/v0.18.0) (2026-08-08)

### What's Changed
* feat: add managed Hermes sandbox controls by @renhedata in https://github.com/asharca/ToolPlane/pull/70
* feat(mcp): add JSON runtime files and generic Git launch support by @renhedata in https://github.com/asharca/ToolPlane/pull/71


**Full Changelog**: https://github.com/asharca/ToolPlane/compare/v0.17.1...v0.18.0

## [0.17.1](https://github.com/asharca/ToolPlane/releases/tag/v0.17.1) (2026-08-06)

### What's Changed
* fix: accept portable Hermes archive backups by @renhedata in https://github.com/asharca/ToolPlane/pull/69


**Full Changelog**: https://github.com/asharca/ToolPlane/compare/v0.17.0...v0.17.1

## [0.17.0](https://github.com/asharca/ToolPlane/releases/tag/v0.17.0) (2026-08-06)

### What's Changed
* feat: support Hermes image upgrades and version selection by @renhedata in https://github.com/asharca/ToolPlane/pull/67
* feat: stream MCP runtime lifecycle and logs by @renhedata in https://github.com/asharca/ToolPlane/pull/68


**Full Changelog**: https://github.com/asharca/ToolPlane/compare/v0.16.1...v0.17.0

## [0.16.1](https://github.com/asharca/ToolPlane/releases/tag/v0.16.1) (2026-08-05)

### What's Changed
* feat: expose deployed MCP container logs by @renhedata in https://github.com/asharca/ToolPlane/pull/64
* feat: stream large Hermes archive imports by @renhedata in https://github.com/asharca/ToolPlane/pull/65
* feat: improve observability logs by @renhedata in https://github.com/asharca/ToolPlane/pull/66


**Full Changelog**: https://github.com/asharca/ToolPlane/compare/v0.16.0...v0.16.1

## [0.16.0](https://github.com/asharca/ToolPlane/releases/tag/v0.16.0) (2026-08-04)

### What's Changed
* feat: import .hermes archives as managed sandboxes by @renhedata in https://github.com/asharca/ToolPlane/pull/62
* feat: support full-fidelity agent cloning by @renhedata in https://github.com/asharca/ToolPlane/pull/63


**Full Changelog**: https://github.com/asharca/ToolPlane/compare/v0.15.2...v0.16.0

## [0.15.2](https://github.com/asharca/ToolPlane/releases/tag/v0.15.2) (2026-08-03)

### What's Changed
* feat: separate public site from workspace marketplace by @renhedata in https://github.com/asharca/ToolPlane/pull/61


**Full Changelog**: https://github.com/asharca/ToolPlane/compare/v0.15.1...v0.15.2

## [0.15.1](https://github.com/asharca/ToolPlane/releases/tag/v0.15.1) (2026-08-03)

### What's Changed
* test: fix release validation regressions by @asharca in https://github.com/asharca/ToolPlane/pull/1
* Feat/auto release please by @asharca in https://github.com/asharca/ToolPlane/pull/2
* feat: invite workspace members by @asharca in https://github.com/asharca/ToolPlane/pull/4
* Improve agent interface by @asharca in https://github.com/asharca/ToolPlane/pull/7
* Add Hermes toolkit sync support by @asharca in https://github.com/asharca/ToolPlane/pull/6
* Rename observability UI copy to logs by @asharca in https://github.com/asharca/ToolPlane/pull/5
* chore(main): release 0.2.0 by @github-actions[bot] in https://github.com/asharca/ToolPlane/pull/8
* Harden Hermes toolkit sync and uninstall cleanup by @asharca in https://github.com/asharca/ToolPlane/pull/9
* chore(main): release 0.2.1 by @github-actions[bot] in https://github.com/asharca/ToolPlane/pull/10
* chore(main): release 0.2.2 by @github-actions[bot] in https://github.com/asharca/ToolPlane/pull/11
* feat: add tp-skills registry sync by @asharca in https://github.com/asharca/ToolPlane/pull/12
* chore(main): release 0.3.0 by @github-actions[bot] in https://github.com/asharca/ToolPlane/pull/13
* chore(main): release 0.3.1 by @github-actions[bot] in https://github.com/asharca/ToolPlane/pull/15
* Extend sandbox env and file actions by @asharca in https://github.com/asharca/ToolPlane/pull/16
* chore(main): release 0.4.0 by @github-actions[bot] in https://github.com/asharca/ToolPlane/pull/17
* Fix agent system prompt chat message placement by @asharca in https://github.com/asharca/ToolPlane/pull/18
* fix: Add PowerShell connector support by @asharca in https://github.com/asharca/ToolPlane/pull/19
* fix: publish connector broker port by @asharca in https://github.com/asharca/ToolPlane/pull/20
* fix: Streamline UI and source links by @asharca in https://github.com/asharca/ToolPlane/pull/21
* chore(main): release 0.5.0 by @github-actions[bot] in https://github.com/asharca/ToolPlane/pull/22
* feat: add Hermes-backed agent runtime by @asharca in https://github.com/asharca/ToolPlane/pull/24
* feat: improve frontend usability and performance by @asharca in https://github.com/asharca/ToolPlane/pull/25
* fix: let Hermes own its system prompt by @asharca in https://github.com/asharca/ToolPlane/pull/26
* feat: improve GitHub skill imports and resource selection by @asharca in https://github.com/asharca/ToolPlane/pull/27
* feat: support cross-platform sandbox connectors by @asharca in https://github.com/asharca/ToolPlane/pull/28
* chore(main): release 0.6.0 by @github-actions[bot] in https://github.com/asharca/ToolPlane/pull/29
* fix: preserve Hermes assistant message boundaries by @asharca in https://github.com/asharca/ToolPlane/pull/30
* feat: add user timezone preferences by @asharca in https://github.com/asharca/ToolPlane/pull/31
* chore(main): release 0.7.0 by @github-actions[bot] in https://github.com/asharca/ToolPlane/pull/32
* feat: support OpenAI Responses providers by @asharca in https://github.com/asharca/ToolPlane/pull/33
* build: reduce runtime artifact size by @asharca in https://github.com/asharca/ToolPlane/pull/34
* chore(main): release 0.8.0 by @github-actions[bot] in https://github.com/asharca/ToolPlane/pull/35
* fix: sync Hermes runtime and show action feedback by @asharca in https://github.com/asharca/ToolPlane/pull/36
* feat: add toolkit management actions by @renhedata in https://github.com/asharca/ToolPlane/pull/38
* feat: add sandbox clone and snapshots by @renhedata in https://github.com/asharca/ToolPlane/pull/39
* feat: add agent clone and delete actions by @renhedata in https://github.com/asharca/ToolPlane/pull/37
* chore(main): release 0.9.0 by @github-actions[bot] in https://github.com/asharca/ToolPlane/pull/40
* feat: support MCP JSON configs by @renhedata in https://github.com/asharca/ToolPlane/pull/41
* chore(main): release 0.10.0 by @github-actions[bot] in https://github.com/asharca/ToolPlane/pull/42
* Improve model provider management by @renhedata in https://github.com/asharca/ToolPlane/pull/43
* feat: add MCP management and AI tool exposure by @renhedata in https://github.com/asharca/ToolPlane/pull/45
* fix: polish console controls and flows by @renhedata in https://github.com/asharca/ToolPlane/pull/44
* chore(main): release 0.11.0 by @github-actions[bot] in https://github.com/asharca/ToolPlane/pull/46
* Use assistant-ui for agent conversations by @asharca in https://github.com/asharca/ToolPlane/pull/47
* chore(main): release 0.12.0 by @github-actions[bot] in https://github.com/asharca/ToolPlane/pull/48
* feat: redesign admin console by @asharca in https://github.com/asharca/ToolPlane/pull/49
* chore(main): release 0.13.0 by @github-actions[bot] in https://github.com/asharca/ToolPlane/pull/50
* feat: let Hermes agents use multiple model providers by @renhedata in https://github.com/asharca/ToolPlane/pull/51
* chore(main): release 0.14.0 by @github-actions[bot] in https://github.com/asharca/ToolPlane/pull/52
* feat: manage Hermes runtime environment by @renhedata in https://github.com/asharca/ToolPlane/pull/54
* feat: add agent marketplace and portable cloning by @asharca in https://github.com/asharca/ToolPlane/pull/56
* feat: add MCP clone and rename actions by @renhedata in https://github.com/asharca/ToolPlane/pull/57
* fix: stream agent attachments outside model context by @renhedata in https://github.com/asharca/ToolPlane/pull/58
* chore(main): release 0.15.0 by @github-actions[bot] in https://github.com/asharca/ToolPlane/pull/59
* fix: make system updates proxy-safe by @renhedata in https://github.com/asharca/ToolPlane/pull/60

### New Contributors
* @asharca made their first contribution in https://github.com/asharca/ToolPlane/pull/1
* @github-actions[bot] made their first contribution in https://github.com/asharca/ToolPlane/pull/8
* @renhedata made their first contribution in https://github.com/asharca/ToolPlane/pull/38

**Full Changelog**: https://github.com/asharca/ToolPlane/compare/v0.1.6...v0.15.1

## [0.15.0](https://github.com/asharca/ToolPlane/compare/toolplane-v0.14.0...toolplane-v0.15.0) (2026-07-31)


### Features

* add agent marketplace and portable cloning ([#56](https://github.com/asharca/ToolPlane/issues/56)) ([1beda23](https://github.com/asharca/ToolPlane/commit/1beda2310b635988400976bdce0423954c28153b))
* add MCP clone and rename actions ([1e691ee](https://github.com/asharca/ToolPlane/commit/1e691eee0e397456d4d152e523b350c13fa55a6f))
* add MCP clone and rename actions ([49968ac](https://github.com/asharca/ToolPlane/commit/49968ac825496ac22b78acfffcf74df8d1f04d54))
* manage Hermes runtime environment ([#54](https://github.com/asharca/ToolPlane/issues/54)) ([8aa964f](https://github.com/asharca/ToolPlane/commit/8aa964f2f0be6a52c54575a5f1a368e403f2fe3e))


### Bug Fixes

* stream agent attachments outside model context ([6a97281](https://github.com/asharca/ToolPlane/commit/6a97281c5247851383af859458a2327883fc0435))
* stream agent attachments outside model context ([#58](https://github.com/asharca/ToolPlane/issues/58)) ([b641eb5](https://github.com/asharca/ToolPlane/commit/b641eb52d79cee5c0856de00b6393e462ee458f8))

## [0.14.0](https://github.com/asharca/ToolPlane/compare/toolplane-v0.13.0...toolplane-v0.14.0) (2026-07-17)


### Features

* let Hermes agents use multiple providers ([#51](https://github.com/asharca/ToolPlane/issues/51)) ([651e3b6](https://github.com/asharca/ToolPlane/commit/651e3b6ab1ca883dbb4247c25feceac45e90ffc0))

## [0.13.0](https://github.com/asharca/ToolPlane/compare/toolplane-v0.12.0...toolplane-v0.13.0) (2026-07-16)


### Features

* redesign admin console ([#49](https://github.com/asharca/ToolPlane/issues/49)) ([bf3cb3d](https://github.com/asharca/ToolPlane/commit/bf3cb3d565e7e554014aacb10332b42eabe89987))

## [0.12.0](https://github.com/asharca/ToolPlane/compare/toolplane-v0.11.0...toolplane-v0.12.0) (2026-07-16)


### Features

* **agents:** adopt assistant-ui for chat ([#47](https://github.com/asharca/ToolPlane/issues/47)) ([172cdb9](https://github.com/asharca/ToolPlane/commit/172cdb95a7025c0323f0855824dd354b7273cc2b))

## [0.11.0](https://github.com/asharca/ToolPlane/compare/toolplane-v0.10.0...toolplane-v0.11.0) (2026-07-15)


### Features

* add MCP management and AI tool exposure ([#45](https://github.com/asharca/ToolPlane/issues/45)) ([922d262](https://github.com/asharca/ToolPlane/commit/922d262932cc730e34ee0c2cf51ebcd976355509))
* improve model provider management ([#43](https://github.com/asharca/ToolPlane/issues/43)) ([d81781f](https://github.com/asharca/ToolPlane/commit/d81781fe8d8653fd085119047207cabcab0f71f9))


### Bug Fixes

* polish console controls and flows ([#44](https://github.com/asharca/ToolPlane/issues/44)) ([e223d78](https://github.com/asharca/ToolPlane/commit/e223d782081bba05a76d0f49add2cb55d72623c4))

## [0.10.0](https://github.com/asharca/ToolPlane/compare/toolplane-v0.9.0...toolplane-v0.10.0) (2026-07-14)


### Features

* support MCP JSON configs ([#41](https://github.com/asharca/ToolPlane/issues/41)) ([d527bdb](https://github.com/asharca/ToolPlane/commit/d527bdbbf992faa4c96b59622f7b08f8c1673484))

## [0.9.0](https://github.com/asharca/ToolPlane/compare/toolplane-v0.8.0...toolplane-v0.9.0) (2026-07-14)


### Features

* add agent clone and delete actions ([#37](https://github.com/asharca/ToolPlane/issues/37)) ([6030f12](https://github.com/asharca/ToolPlane/commit/6030f12a3d9f5b19bc2e3e2e62f4ebed79b4e465))
* add sandbox clone and snapshots ([#39](https://github.com/asharca/ToolPlane/issues/39)) ([998dad2](https://github.com/asharca/ToolPlane/commit/998dad2c55c0285eda338f21ffd0144ab9ba789c))
* add toolkit management actions ([#38](https://github.com/asharca/ToolPlane/issues/38)) ([167c24d](https://github.com/asharca/ToolPlane/commit/167c24dc3921e7a7a50de8d4bb34a4f0a9116873))


### Bug Fixes

* sync Hermes runtime and show action feedback ([#36](https://github.com/asharca/ToolPlane/issues/36)) ([498dddd](https://github.com/asharca/ToolPlane/commit/498dddd29e2f8936eb155c97b63d139e5658dcbe))

## [0.8.0](https://github.com/asharca/ToolPlane/compare/toolplane-v0.7.0...toolplane-v0.8.0) (2026-07-14)


### Features

* support OpenAI Responses providers ([#33](https://github.com/asharca/ToolPlane/issues/33)) ([e6a3848](https://github.com/asharca/ToolPlane/commit/e6a3848b6d13c15ca0090820f25663666d80e006))


### Build System

* reduce runtime artifact size ([#34](https://github.com/asharca/ToolPlane/issues/34)) ([812f049](https://github.com/asharca/ToolPlane/commit/812f04946c0217f4f14387ed867ed2d68ed4c9d8))

## [0.7.0](https://github.com/asharca/ToolPlane/compare/toolplane-v0.6.0...toolplane-v0.7.0) (2026-07-14)


### Features

* add user timezone preferences ([#31](https://github.com/asharca/ToolPlane/issues/31)) ([b2eae0b](https://github.com/asharca/ToolPlane/commit/b2eae0b3a03069fd7cb6953275d275397d5a5600))


### Bug Fixes

* preserve Hermes assistant message boundaries ([#30](https://github.com/asharca/ToolPlane/issues/30)) ([ea94444](https://github.com/asharca/ToolPlane/commit/ea9444421b20a4d170b857c84820739484bfbfd6))

## [0.6.0](https://github.com/asharca/ToolPlane/compare/toolplane-v0.5.0...toolplane-v0.6.0) (2026-07-12)


### Features

* improve frontend usability and performance ([#25](https://github.com/asharca/ToolPlane/issues/25)) ([9855b9b](https://github.com/asharca/ToolPlane/commit/9855b9b9fc3c5d8db98ad2f690db61575c79ea6c))
* improve skill imports and resource selection ([#27](https://github.com/asharca/ToolPlane/issues/27)) ([f4b2fac](https://github.com/asharca/ToolPlane/commit/f4b2fac240d3283803c880605b34b71284898c3c))
* integrate Hermes agent runtime ([#24](https://github.com/asharca/ToolPlane/issues/24)) ([f4ebae1](https://github.com/asharca/ToolPlane/commit/f4ebae16b31b0bea46a9b47aef181a29419396f7))
* support cross-platform sandbox connectors ([#28](https://github.com/asharca/ToolPlane/issues/28)) ([59afd5b](https://github.com/asharca/ToolPlane/commit/59afd5bc6aeadbce676ad635be5ff41d8ee3f915))


### Bug Fixes

* let Hermes own its system prompt ([#26](https://github.com/asharca/ToolPlane/issues/26)) ([397614c](https://github.com/asharca/ToolPlane/commit/397614cf5793423d3ab83a67bf8d0e861b89aa30))

## [0.5.0](https://github.com/asharca/ToolPlane/compare/toolplane-v0.4.0...toolplane-v0.5.0) (2026-07-10)


### Features

* add powershell connector support ([#19](https://github.com/asharca/ToolPlane/issues/19)) ([6ab6f58](https://github.com/asharca/ToolPlane/commit/6ab6f58aaff3b344c08a1ef3d8190b51f841dc7c))
* streamline UI and source links ([#21](https://github.com/asharca/ToolPlane/issues/21)) ([4eee90f](https://github.com/asharca/ToolPlane/commit/4eee90fa114fc5f4648e0b8f947cdbf3fe09505b))


### Bug Fixes

* publish connector broker port ([#20](https://github.com/asharca/ToolPlane/issues/20)) ([a33af0b](https://github.com/asharca/ToolPlane/commit/a33af0b643353dd61fd21b2164aab555683466ac))
* send agent system prompt as chat message ([#18](https://github.com/asharca/ToolPlane/issues/18)) ([f4cbe1c](https://github.com/asharca/ToolPlane/commit/f4cbe1c609b998043622d7ab270d14af077a2d94))

## [0.4.0](https://github.com/asharca/ToolPlane/compare/toolplane-v0.3.1...toolplane-v0.4.0) (2026-07-09)


### Features

* extend sandbox env and file actions ([#16](https://github.com/asharca/ToolPlane/issues/16)) ([dfaca95](https://github.com/asharca/ToolPlane/commit/dfaca95b64d108690fc6bf888ffd9d149bbc23e2))

## [0.3.1](https://github.com/asharca/ToolPlane/compare/toolplane-v0.3.0...toolplane-v0.3.1) (2026-07-09)


### Bug Fixes

* auto-sync Hermes toolkits on session start ([7bf2c71](https://github.com/asharca/ToolPlane/commit/7bf2c719cffacab5d1ae569f6c8a6712b208e2e4))

## [0.3.0](https://github.com/asharca/ToolPlane/compare/toolplane-v0.2.2...toolplane-v0.3.0) (2026-07-09)


### Features

* add tp-skills registry sync ([#12](https://github.com/asharca/ToolPlane/issues/12)) ([f8aa555](https://github.com/asharca/ToolPlane/commit/f8aa5550a644c0b4144404829c329e71ab4123dc))


### Bug Fixes

* expose compose app port ([c71d1fe](https://github.com/asharca/ToolPlane/commit/c71d1fe9350d626150ee5c8beff557e93e0924f8))
* update compose port contract test ([cde4ca7](https://github.com/asharca/ToolPlane/commit/cde4ca71c474eb15f3c8d0c8d2e11394bf7ff48d))

## [0.2.2](https://github.com/asharca/ToolPlane/compare/toolplane-v0.2.1...toolplane-v0.2.2) (2026-07-08)


### Bug Fixes

* align Hermes synced skill names ([18e028c](https://github.com/asharca/ToolPlane/commit/18e028c8bd0d3c0900a4699ae89aae4d8110740d))
* use Hermes skill names for toolkit sync ([2fa43a4](https://github.com/asharca/ToolPlane/commit/2fa43a41dac00e7b30db19d7d42f05be52ff033b))

## [0.2.1](https://github.com/asharca/ToolPlane/compare/toolplane-v0.2.0...toolplane-v0.2.1) (2026-07-08)


### Bug Fixes

* harden Hermes toolkit sync and cleanup ([307e5d9](https://github.com/asharca/ToolPlane/commit/307e5d9fbf15cc5d3376b64005151f1325e83b26))

## [0.2.0](https://github.com/asharca/ToolPlane/compare/toolplane-v0.1.6...toolplane-v0.2.0) (2026-07-08)


### Features

* add manual release workflow ([d23776c](https://github.com/asharca/ToolPlane/commit/d23776c7c11ba4dc021b507e16c6867e62df02bf))
* invite workspace members ([a23373e](https://github.com/asharca/ToolPlane/commit/a23373e3714f56ed8d044df679211bf1986e17e9))
* invite workspace members ([b6ef982](https://github.com/asharca/ToolPlane/commit/b6ef982275fe18586f9274b2670a93605975f738))


### Bug Fixes

* provision postgres for ci tests ([47693c1](https://github.com/asharca/ToolPlane/commit/47693c1bfa1ef1f96dae51e5e9b2878cb4f0a9a7))
* refresh after system update restart ([1956ea0](https://github.com/asharca/ToolPlane/commit/1956ea0f473d1c8f3041d6ac94b5e1f9ec0dae82))

## Changelog

All notable changes to this project will be documented in this file.
