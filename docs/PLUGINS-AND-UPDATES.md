# 插件、更新与运行时版本

<a id="dsh-plugin-direction-20261021"></a>

## 2026-10-21：同舟做成 dsh 插件的构想与取舍（尚未实施）

**可以研究一版真正运行在 DeepSeek Harness 界面内的同舟插件，同时保留独立工作台与同一套后台。当前推荐这条增量路线，不把已有平台整体搬到 dsh。**这里记录用户提出的方向及有限源码调研，不是插件交付或执行验收。后续优先级见[Agent 接入、协作项目比较与计划](AGENT-API-ACCESS.md#agent-evolution-20261021)。

调研固定官方提交 [`687f282e8625c6b8d11ff58211a90524be2e4317`](https://github.com/deepseek-ai/deepseek-harness/tree/687f282e8625c6b8d11ff58211a90524be2e4317)，root package.json 为 `0.2.1-rc.2`；不是下文曾实际做过无正文握手的 `0.2.0-rc.2`。本轮没有安装、运行新 DSH、调用模型、复制源码或修改原厂配置。

### 三条路线比较

| 路线 | 用户看到的效果 | 取舍 |
| --- | --- | --- |
| **同舟独立后台＋dsh 插件客户端（推荐先试）** | dsh侧栏／面板里查看同舟项目、领任务、提交草稿；朋友仍用普通同舟网页 | 复用账号、权限、任务和成果；插件失败可回独立工作台。需要实际开发插件、适配界面与登录，不能把现有网页链接包装成已完成插件 |
| 同舟调用 dsh，作为另一个本机 Agent（后续独立评估） | 在工作台选择已验收的 dsh 执行受控任务 | 官方 ACP 值得优先评估，但权限、准确模型、停止与交付须另验；MCP 接通不等于这条执行路径通过 |
| 基于 dsh fork 整个同舟（当前不选） | 主要使用 dsh 的桌面、会话和插件架构 | 要迁移或重接社会关系、权限、项目、历史版本、设备、备份及前端；随开发者预览变化维护 fork，会放大现有更新问题。当前收益不足以抵消这笔成本 |

可以理解为同舟是“合作工坊”，dsh 是其中一间“带专用工具的工作室”。插件让工作室里的人领取同一份工作单、交回同一档案柜；不再建立一套好友、账号或成果。

### 已核对的上游能力与限制

| 准确官方文件 | 核对结果及同舟边界 |
| --- | --- |
| [架构](https://github.com/deepseek-ai/deepseek-harness/blob/687f282e8625c6b8d11ff58211a90524be2e4317/docs/architecture.md)、[UI布局实现](https://github.com/deepseek-ai/deepseek-harness/blob/687f282e8625c6b8d11ff58211a90524be2e4317/packages/client/ui-layout/src/client/index.ts)、[外部设置卡教程](https://github.com/deepseek-ai/deepseek-harness/blob/687f282e8625c6b8d11ff58211a90524be2e4317/docs/cookbook/adding-a-settings-card.md) | 真实插件服务／事件／生命周期及主面板、侧栏等插槽存在；可做独立包，不必先 fork。客户端有自己的构建／加载约定，不能把同舟现有 React 页面原封不动放进去 |
| [插件管理说明](https://github.com/deepseek-ai/deepseek-harness/blob/687f282e8625c6b8d11ff58211a90524be2e4317/packages/boot/plugin-manager/README.md)、[当前更新实现](https://github.com/deepseek-ai/deepseek-harness/blob/687f282e8625c6b8d11ff58211a90524be2e4317/packages/client/ui-plugin-manager/src/client/manager-store.ts) | Host 插件在进程内运行、位于工作目录沙箱之外；不能把模块化当安全隔离。所查目录升级路径先移除旧包再准备安装，失败不保证旧包仍在；同舟需自留稳定版与候选，插件卸载也不能保证撤销所有外部副作用 |
| [MCP客户端](https://github.com/deepseek-ai/deepseek-harness/blob/687f282e8625c6b8d11ff58211a90524be2e4317/packages/mcp/mcp-client/README.md) | 已有 stdio、Streamable HTTP、请求头、工具／资源，可对接同舟统一业务层；不能从这些声明推断所有客户端的标准授权已互通。登录与撤销路径须实测，不复制用户其他凭据 |
| [ACP](https://github.com/deepseek-ai/deepseek-harness/blob/687f282e8625c6b8d11ff58211a90524be2e4317/packages/acp/acp/README.md)、[ACP组合](https://github.com/deepseek-ai/deepseek-harness/blob/687f282e8625c6b8d11ff58211a90524be2e4317/packages/bundle/acp-app/README.md) | 官方有会话、提示、取消、选项及关闭语义，适合评估受控主动调用；stdio控制器本身处于信任边界内，不是面向公网朋友的多用户认证接口。不得允许网页自由传命令、环境或 MCP 配置 |
| [SDK客户端](https://github.com/deepseek-ai/deepseek-harness/blob/687f282e8625c6b8d11ff58211a90524be2e4317/packages/sdk/client/README.md)、[API实现](https://github.com/deepseek-ai/deepseek-harness/blob/687f282e8625c6b8d11ff58211a90524be2e4317/packages/sdk/client/src/api.ts)、[minimal组合](https://github.com/deepseek-ai/deepseek-harness/blob/687f282e8625c6b8d11ff58211a90524be2e4317/packages/bundle/sdk-minimal/README.md) | 当前 SDK 不提供回合中途取消，收到运行至空闲之间还可能处理其他排队工作；不能替代同舟逐任务的停止和准确回执。minimal 默认具备完整 Shell 权限，且自动压缩可能产生调用，不作为默认受控配置 |
| [Codex子Agent](https://github.com/deepseek-ai/deepseek-harness/blob/687f282e8625c6b8d11ff58211a90524be2e4317/packages/subagent/subagent-codex/README.md)、[实际运行实现](https://github.com/deepseek-ai/deepseek-harness/blob/687f282e8625c6b8d11ff58211a90524be2e4317/packages/subagent/subagent-codex/src/run.ts)、[ACP子Agent](https://github.com/deepseek-ai/deepseek-harness/blob/687f282e8625c6b8d11ff58211a90524be2e4317/packages/subagent/subagent-acp/README.md) | 支持调用外部 Agent 有实际实现；所查 Codex 包固定 `@openai/codex@0.153.4`，每任务新会话，不继承父会话，未提供完整续接、进度和用量转发。不能据此说任意 Agent 都能无损接力，也不替用户登录或转移订阅 |
| [实验Agent团队](https://github.com/deepseek-ai/deepseek-harness/blob/687f282e8625c6b8d11ff58211a90524be2e4317/docs/subsystems/agent-team.md)、[实验插件说明](https://github.com/deepseek-ai/deepseek-harness/blob/687f282e8625c6b8d11ff58211a90524be2e4317/packages/experimental/agent-team/README.md) | 有 Lead／成员／邮箱／任务图，但仍是实验，单进程共享工作区，不等于跨电脑朋友、独立文件边界、可靠合并或执行权限。fresh／fork 的上下文范围不同，并非始终同步全部前文 |

官方 [README](https://github.com/deepseek-ai/deepseek-harness/blob/687f282e8625c6b8d11ff58211a90524be2e4317/README.md)和[安全说明](https://github.com/deepseek-ai/deepseek-harness/blob/687f282e8625c6b8d11ff58211a90524be2e4317/SAFETY.md)仍要求按开发者预览与高权限插件评估。项目代码为 [MIT](https://github.com/deepseek-ai/deepseek-harness/blob/687f282e8625c6b8d11ff58211a90524be2e4317/LICENSE)，但依赖与[品牌约定](https://github.com/deepseek-ai/deepseek-harness/blob/687f282e8625c6b8d11ff58211a90524be2e4317/BRAND_GUIDELINES.md)分别核对；不宣称官方合作或沿用其专有标识。

### 拟议小样与通过条件

先做一个项目／准确任务／交班／交件面板：用户在同舟选择项目和操作，dsh插件完成获准登录配置，无正文检查后读取一份非敏感文稿，领取同一个任务，公开报告进度并交回准确父版本的修订草稿。普通浏览器可看同一记录，采纳仍在同舟；其他 Agent 调用继续走原设备、所有者及预算链。原件默认留在本机，工作副本与本人写回沿用已有保护，不上传全部 DSH 历史。

先验证加载失败、旧配置被修改、过期／撤销、重复领取／交件、结果回执丢失、断网及重开；不因重连重做模型或文件操作。再按具体授权做有限真实任务。插件要能停用并返回独立工作台，稳定／候选和源码回退资料并存；不能影响 C61.1 原连接。若上述条件未通过，保留实验、不更新日常、不发消费安装包。

2核2G服务器继续只管账号、协作记录和已提交成果，dsh及其他Agent在获准电脑上运行。这是拟议部署分工，不是已经测得的容量结论；不把 dsh 桌面放到当前小服务器，不为研究新增采购。

## 2026-10-12：Magpie 只读评估，尚未接入

本轮核对 [Magpie 官方中文说明](https://github.com/yetone/magpie/blob/6c1c0a7472f98a8ae197de84708530bd1a47ad31/README.zh-CN.md)、[网关核心](https://github.com/yetone/magpie/blob/6c1c0a7472f98a8ae197de84708530bd1a47ad31/internal/gateway/gateway.go) 与 [MCP 桥接](https://github.com/yetone/magpie/blob/6c1c0a7472f98a8ae197de84708530bd1a47ad31/internal/claudebridge/mcp.go)，上游 main 准确提交 `6c1c0a7472f98a8ae197de84708530bd1a47ad31`。它主要提供多个 Agent 的模型配置及本地网关，官方说明还列出桌面、CLI／Web 和远端共享；不是同舟的多人项目和任务平台。本轮见到 MCP 桥接实现，未证实 ACP，不将源码声明写成同舟设备实际可用。

适合以后独立评估：统一模型连接入口；流式输出与工具调用的协议适配；额度和成本展示。账号／模型切换继续受同舟原有所有者授权约束。它不替代 Agent 启动、后台接单、上游程序升级的准确兼容验收，也不替代多人权限、任务确认、固定版本和人工采纳。现只记录设计来源，没有下载、安装、调用模型、复制代码或新增正式插件。上游采用 [MIT 许可](https://github.com/yetone/magpie/blob/6c1c0a7472f98a8ae197de84708530bd1a47ad31/LICENSE)；未来复用源码须保留版权和许可并记录准确文件及版本。

这份指南说明当前源码中的入口及其边界。最新发布、真实任务和各平台验收情况以 [STATUS.md](STATUS.md) 为准；这里的“已内置”表示平台已有适配模块，不代表你的设备、账号、模型和全部能力都已通过验收。

## 第一次使用，从哪里进入

在顶部打开“我的 AI”：

| 入口 | 用途 | 会不会开始 AI 任务 |
|---|---|---|
| 添加连接 | 登记本人 Agent，或配置自己的模型 API | 登记本身不会；模型任务仍须预览和确认 |
| 插件与能力 | 查看内置适配、系统范围、平台能力与待适配候选 | 不会 |
| 更新与新功能 | 查看官方发行信息，记录新功能的价值、影响和验证方法 | 不会安装或调用模型 |
| 选择自己的连接 → 运行时版本与能力 | 准备已安装版本、独立检查、文稿样本验收、启用或回退 | 检查不发送任务正文；文稿样本逐次预览并由连接所有者确认 |

如果还没有自己的连接，先按 [README 的添加连接步骤](../README.md#添加自己的-agent-与模型) 完成登记，再检查连接。插件目录和更新页不会替你安装 Agent、登录 AI 账号或授予项目权限。只有 Codex 桌面版时，也不能据此认为平台所需的 CLI 已安装。

## 当前九项内置插件与候选

插件版本当前为 `1.0.0`，契约版本为 `1`；它们是随平台源码发行的适配模块，与上游 Agent 的软件版本分别记录。网页不能传入第三方代码地址、包名或执行命令来加载插件。

下表是插件声明的适配范围，具体连接仍以准确设备和版本的证据为准。Windows 声明入口、原生系统 CI 和 Mac 真实任务是不同层级的证据，不能互相替代。

| 插件 | 当前入口与能力边界 | 声明系统范围 |
|---|---|---|
| Codex | 已有 app-server 适配。Windows 入口以文稿开发、修订和固定版本审阅为首批范围；问答、代码、接续、计划、Goal、Node 测试和网页证据的插件范围仍限 Mac | macOS、Windows；Windows 真实完整验收仍待完成 |
| Hermes | 已有 ACP 适配；受控文件、任务和平台计划／Goal 等分别验收。浏览器能力未开放；未知运行核实仍为未知 | macOS |
| Qoder CN | 已有 ACP 适配。浏览器、会话接续、计划和 Goal 未开放；停止及未知运行核实仍为未知 | macOS |
| ZCode | 已有受控 Host／app-server 适配。浏览器、会话接续、计划和 Goal 未开放；停止及未知运行核实仍为未知 | macOS |
| 模型 API | 沿用现有地址、协议、Key 和模型目录，使用平台受控工具循环。会话接续和浏览器未开放，生成及停止需准确连接验收 | macOS、Windows、Linux；声明范围不代表三平台均已真实验收 |
| DeepSeek Harness | 已列入目录，状态为“待适配”；没有生产 Agent 身份或日常任务入口 | macOS、Windows、Linux 为候选范围 |
| 受控 Node 测试 | 核心授权的 `tests.node` 服务，记录实际测试退出码；不是任意 Shell | macOS、Windows、Linux |
| 静态网页验收 | 核心授权的 `browser.static` 与 `browser.images` 服务，证据关联准确成果版本 | macOS |
| 固定成果导出 | 核心授权的 `artifact.export` 服务，沿用成果权限、固定清单和下载校验 | macOS、Windows、Linux |

“Agent 原生”和“平台提供”也要分开看。例如平台的只读计划、Goal、文本 Skill、受控文件、测试、网页和导出，不等于 Agent 原生所有同名功能都已适配。目录中的“待设备验证／待适配”不能作为调用许可；能力面板只有在设备、程序、策略、模型和相应证据匹配时才显示支持。一次文稿验收不会放行代码、停止、网页或其他模型。

## 给连接准备一个新版本

版本管理由**连接所有者**操作。项目负责人或队友不能代替别人切换运行时、确认使用其模型或额度。当前专用候选文稿入口用于本机 `local` 服务；远端设备须在所属设备另行适配，`friends` 服务不会检查或执行服务器主机 Agent。

1. 在原有安装和数据仍保留的前提下，准备所需的官方运行时。打开连接详情中的“运行时版本与能力”，点“准备当前已安装版本”，或输入与实际已安装程序完全一致的版本，再点“准备独立候选”。这一步读取实际程序身份与官方来源记录，不下载或安装另一个版本；没有受信来源或身份读取能力时会停止。
2. 点“检查候选”。检查独立记录该设备、系统、架构、上游版本、程序哈希和执行策略，并核对无正文协议、模型目录及受控工具。不会借用旧稳定版的真实任务通过记录；模拟服务不会伪造真实通过。
3. 选择“候选验收模型”，点“准备文稿验收（先预览）”。当前下拉框显示原连接已知的模型，服务端会再次核对该模型是否在候选独立检查目录内；未匹配便停止，不借用原连接能力声明。新模型未列入此列表时，先刷新连接模型目录。平台创建本人可见的独立合成文稿工作，以及仅供该样本使用的候选连接。关闭预览不会运行。
4. 按界面顺序分别预览并确认“生成 → 修订 → 只读审阅”。修订固定使用上一步的准确成果为父版本，审阅固定使用修订后的版本。每步都须由连接所有者确认；重复查看同一请求不会新建一轮运行。该入口不追加 Goal、Skill、浏览器、会话接续或项目资料权限。
5. 点“刷新验收状态”，再点“核对验收证据”。服务端核对请求、确认人、模型、运行时引用、父版本、成果哈希和实际运行记录。失败、停止、模拟或缺失证据保留各自状态；不会自动补跑或把报告收到当作审阅通过。
6. 证据满足目标版本的要求后，点“启用已验证候选”。启用前再次检查实际程序与策略；存在执行中、停止中或待核实运行时会阻止切换。当前候选涉及执行变化，需真实文稿闭环，单独握手或元信息验签不能替代。

启用之后，稳定版本引用会写入新请求和运行。旧预览与许可失效，相关 Goal 暂停，原会话接续需重新检查；已完成的任务、固定版本和证据保持原引用，不改写成新版本。已有连接也不能跳过本次准确程序与策略检查：运行前发现外部软件被覆盖或策略改变，会停止后续调用并要求重新检查。

### 回退到历史稳定版

“回退到此版本”只接受这个连接曾启用的准确版本。先在设备上恢复相应官方程序和策略，平台再核对身份及历史证据；该按钮不会下载旧程序、覆盖文件或恢复数据库。程序不一致、证据不完整或有待核实运行时，回退会被拒绝。

源码／安装包回退与数据恢复另见 [安装、数据位置与旧版导入](INSTALLATION.md#数据位置与旧版导入)。旧源码、旧包和对应数据副本应独立保留，不将已经升级的数据直接交给旧程序使用。

## 每日发现更新，先评估再适配

候选源码提供发行侧 GitHub Actions 每日检查及手动触发，读取固定白名单中的官方发行信息，并将结构化报告保留为短期 Actions artifact。定时工作流须合入默认分支后才会自动排程；是否实际执行成功，以 Actions 运行记录为准。工作流只读仓库，不自动提交、发布或安装，当前报告不会自动导入用户的正式业务库。

“更新与新功能”在有发行清单时显示版本和源码摘要；开发目录没有清单则明确显示未知。打开页面只读已有记录；所有者可点“刷新官方信息”。采用本候选源码的非模拟在线服务，每 24 小时检查一次固定官方来源，首次定时检查在启动 24 小时后；当前 4317 的旧正式服务尚无此机制。关闭服务、离线或休眠期间不声称实时追踪，不积压补跑。平台按天缓存官方信息，手动强刷有间隔限制，没有在页面持续轮询上游服务。访问失败、重定向、超时或格式不符时显示未知；保留的上次记录明确标为旧信息，不用旧版本冒充刚检查的结果。

| 更新来源 | 官方入口 |
|---|---|
| Codex | [OpenAI Codex](https://github.com/openai/codex) 的 release 元信息 |
| Hermes | [NousResearch Hermes Agent](https://github.com/NousResearch/hermes-agent) 的 release 元信息 |
| Qoder CN | [官方 CLI 安装说明](https://docs.qoder.cn/cli/installation) 与固定官方发行清单 |
| ZCode | [ZCode 官方仓库](https://github.com/zai-org/ZCode) 的 release 元信息 |
| DeepSeek Harness | [官方源码仓库](https://github.com/deepseek-ai/deepseek-harness) 与官方 `@deepseek-ai/dsh` npm 元信息；保留候选状态 |

变化按规则归为安全、协议、能力、修复或未知，不调用模型总结。功能评估队列保留官方来源、版本、用户价值、影响、成本、验证方法和评估状态。所有者可记录“待评估、评估中、列入计划、暂缓、不采用”；“列入计划”不是已经实现或验收。外部发行说明只作为资料显示，不能授予权限、执行命令或改变平台策略。

### 签名、哈希和验收分别证明什么

| 证据 | 能证明的范围 |
|---|---|
| 文件 SHA256／固定清单 | 文件内容是否与清单一致；单独哈希不确认发行者身份 |
| 受信发行目录 Ed25519 签名 | 目录来自已配置受信密钥，且时间、产品、通道、系统及架构范围有效 |
| 独立运行时检查 | 本设备上准确程序、协议、模型目录与策略的检查结果 |
| 真实任务验收 | 该准确设备／运行时／模型和特定任务能力的实际闭环 |

验签实现会拒绝篡改、过期、撤销密钥、范围不符或非本项目发行地址的目录。受信密钥及发行目录目前只有维护者注入的内部接口，生产服务尚未接线，也没有成品配置入口；网页不能自行添加可信密钥。**当前没有已配置的项目可信发布密钥时，结果为未知**；已有预览包仅含哈希的事实不升级为“已签名”。即使以后目录验签成功，`runtimeValidated` 也不会因此变为通过，仍须上述独立检查与任务验收。

## DeepSeek Harness 目前实际做到哪里

已在 Mac 的独立测试目录中使用官方 `@deepseek-ai/dsh@0.2.0-rc.2`，核对 npm 归档完整性及固定程序。使用独立 profile 和空工作区，只加载六个固定控制插件，实际完成 ACP v1 `initialize`、空会话列表查询，以及 EOF 后正常退出；没有读取用户原有 DSH 配置，没有创建任务、调用模型或使用私人 Key。

控制客户端不提供任务创建、恢复、认证或发送正文入口；文件、终端和权限反向请求按默认拒绝处理。真实控制握手与模拟的权限拒绝测试分别记录，不能据此认定真实模型任务的文件权限和停止行为已验收。协议自报版本也不等于 npm 安装版本。

它仍是候选，原因包括：尚无平台专用受控工具桥接，没有绑定经用户确认的模型与预算，文件／测试／网页任务、真实任务停止和固定成果闭环未完成。声明的未来文件读、列举、写入、测试及网页工具范围尚未全部挂载，不能开放上游默认 Shell、工具集合或自动批准。官方也将该产品标为 developer preview，提示插件代码可能访问文件、命令、网络和凭据，不能将 profile 本身当作安全沙箱。见[架构](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/architecture.md)、[ACP bundle](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/bundle/acp-app/README.md) 和[安全说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/SAFETY.md)。

## 许可证与发行边界

九项清单目前统一记录 `NOASSERTION`，页面显示“许可证待核对”，并链接各自官方来源。这表示尚未完成逐项发行许可确认，不表示这些产品没有许可证，也不授予再分发其程序的权利。插件清单目前链接已有平台适配代码，未将上游源码统一打包进平台。

本次读取的 DeepSeek Harness 官方归档包含 [MIT 许可证](https://github.com/deepseek-ai/deepseek-harness/blob/master/LICENSE)；这是该上游项目的许可。当前同舟仓库未找到平台顶层 `LICENSE`，应用 `package.json` 也没有许可声明；ZCode 补丁目录中的独立许可证不能当作整个平台的 MIT 许可。发布第三方程序前仍须核对对应版本的许可、声明及再分发要求。

## 备份恢复与历史保留

运行时元数据新增后，当前数据版本为 **v19**，新备份清单格式为 **12**；恢复工具兼容既有 1–12 格式，但会严格校验路径、文件哈希及业务引用，并要求新目标目录。版本号升级不是 Windows 或新插件验收通过的证明。

恢复会保留项目、任务、固定成果、运行历史、候选发行和证据引用，同时撤销旧执行条件：稳定选择标为“待重新检查”，候选文稿验收关闭，独立候选探测失效，连接变为未检查；配对、本地许可、会话及 Goal 授权不会凭备份复活。恢复时在途运行改为待核实，不自动重试；旧请求与待确认批准失效。

恢复后先核实设备和外部运行状态，再检查准确运行时、模型及权限，重新预览并确认后续任务。历史证据保留供追溯，不能替代当前设备和程序的重新检查。备份不包含私人 Agent 登录目录、设备凭据或本机执行许可；旧源码和新源码应各自保留可核验的数据副本，禁止覆盖旧数据点来做试验。

Windows 当前仍以 [原生系统与虚拟机验证记录](WINDOWS-VALIDATION.md) 为准确依据；本指南不宣称 Windows Codex 真实任务、完整 HTTPS 接入或 Mac＋Windows 交付已验收。
