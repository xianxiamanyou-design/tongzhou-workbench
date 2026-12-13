# 主流 Agent 与模型 API 接入调研

<a id="agent-evolution-20261021"></a>

## 2026-10-21：Agent 稳定接入、可靠接力与 dsh 插件的后续顺序

### 结论与记录范围

**保留同舟自己的账号、好友、项目、任务、权限和固定成果系统；加强共同的接入与交班层，再增加可选的 dsh 插件入口。现阶段不把整个平台改建在 dsh 或其他 Agent 框架上。**用户本轮要求记录想法、扩大比较并安排先后顺序，未要求实施这些新方案。本节只记录调研与实施建议，不把上游介绍、读过源码或已有握手当成功能完成。

这次比较覆盖下表 **21 个项目与协议条目**，Letta 的旧入口与当前 `letta-code` 合并为一项。读取维护者仓库、准确提交的说明、许可和部分关键源码；没有安装或运行这些竞品、横向性能测试、调用模型或复制上游实现。下表标明实际阅读层级。DSH 的细查及独立插件构想集中在[插件指南的新记录](PLUGINS-AND-UPDATES.md#dsh-plugin-direction-20261021)，保留旧的 `0.2.0-rc.2` 无正文 ACP 证据，不冒充新版本任务验收。

本节以当前仓库、README、STATUS 和 C61 验证记录为基线：

| 范围 | 已有基础／实际结果 | 继续保留的缺口 |
| --- | --- | --- |
| 日常与下载 | Mac 日常及三安装包 C61.1；旧包和恢复资料保留 | 本次调研不升级或重做安装包 |
| 自动接入 | 提示词、Skill、统一 API／MCP、八种配置格式及配置保存／恢复记录已有 | 配置成功不等于原生执行通过；本人 Windows 和各真实客户端范围不同 |
| 多 Agent 接力 | 准确版本交班、输入摘要、未完成工作阻止下一步、来源归属补丁已有；Mac Codex→Hermes 两次真实调用通过 | 该样本没有采纳／写回，不能外推跨设备、所有 Agent 或全部任务类型 |
| Windows | 后续接续已从原控制台实际回读九场景通过、测试及外层退出0；零模型／重跑 | 来宾原始JSON尚未取回Mac；本人Windows、厂商任务及完整消费安装仍待，不能把虚拟机代替本人电脑 |
| 正式云端 | 原 C38 私有准备及部分真实备份链已有证据 | 正式域名证书、本人建号、公网访问、正式容量、七份保留与自然备份周期仍需收尾 |

上表是计划基线，Windows一栏随后补入[原批次实际回读](C61-CONTINUITY.md#2026-10-21-windows原九场景配置检查回读通过)，不是重跑或新版本验收。其余阶段结果以 [STATUS](STATUS.md)、[C61 接力记录](C61-CONTINUITY.md)及[安装包说明](C61-PACKAGES.md)为准。在途云端／设备操作仍先找原作业结果，不重复执行状态不明的命令。

### 先分清四件事，再选择参考项目

可以把平台想成一个合作工坊：**接入配置是登记工牌；MCP 是领取资料和交件的窗口；ACP／官方运行入口是与工位通话的线路；接力记录是交班本。**接好其中一条线路，不会自动完成另外三件事。

- **同一个 Agent 换设备查看／控制：**若原进程仍在原电脑，优先找回原任务；原厂支持恢复时，也须核对具体版本、会话和运行状态。不是把运行中进程搬到另一台电脑。
- **不同 Agent 接续任务：**交付获准的目标、约束、已确认决定、准确成果、公开验证和待办；不强行翻译厂商私有会话、加密内容或内部思考。
- **另一位朋友加入：**先按这个人当前的项目与历史权限筛资料。共用对话、朋友关系或收到交班单，都不授予本机执行、用量或写回权限。
- **模型切换：**模型供应商代理解决的是请求格式和模型路由，不能代替 Agent 的文件工具、停止、版本、授权和交付管理；不默认切账号、模型或订阅。

### 广泛比较：采用什么、为什么不整套采用

每项链接均指向本次固定上游提交或具体官方资料；短提交号用于阅读，链接保留完整号。许可只表示读取到的上游声明，未来引用具体文件还须保留对应通知并复核依赖，不据此改变同舟自己的发行许可。

| 项目／准确来源 | 实际阅读与许可 | 最有用的部分、同舟的接入位置 | 不直接采用的部分与理由 |
| --- | --- | --- | --- |
| [ACP](https://github.com/agentclientprotocol/agent-client-protocol/blob/b66f47abd38f5b1f6157b7f2a84de763f5690c4b/README.md) `b66f47a` | README、[官方会话能力说明](https://agentclientprotocol.com/protocol/v1/session-setup)；Apache-2.0 | **优先：**共用会话、权限、进度与停止的通信层，收敛确实支持该协议的产品适配器 | 协议不保证各厂商实现同样完整；`loadSession` 未声明就不能调用恢复，v2 草案不能当 v1 现有能力。已有稳定的官方专用协议不为统一而强行替换 |
| [ACP Registry](https://github.com/agentclientprotocol/registry/blob/501a47dba20720b69535f78c04bb624b2eeb1953/FORMAT.md) `501a47d` | README、格式、认证检查说明；Apache-2.0，Agent 另有许可 | **优先：**补充能力目录与更新来源，按系统、准确版本和稳定／预览通道准备候选 | 目录会自动更新；预览发行物未做运行与认证验证。目录入选或哈希一致不是同舟的发行者可信、受控工具或真实任务通过；不能照单自动安装 |
| [HAPI](https://github.com/tiann/hapi/blob/5d8deb201189dc1f183c4f5bf38c87ec4d34dd70/docs/guide/codex-shared-sessions.md) `5d8deb2` | README、架构、Agent 矩阵、Codex 生命周期文档；AGPL-3.0 | **优先：**本机运行、云端通知；原生会话身份、进程代次、待处理输入和未知结果分别记录，断线后先对账 | 同一原生会话的远程控制不等于跨 Agent 共享全部前文；部分入口会恢复后发送，同舟仍须服从原确认／预算。不能直接接入它的终端权限、隧道与另一套账号；源码复用还需按 AGPL 范围审查 |
| [Commonly](https://github.com/Team-Commonly/commonly/blob/34c183d51bdf4675cc7c7a48dd559157e0915f35/README.md) `34c183d` | README、[本机生命周期](https://github.com/Team-Commonly/commonly/blob/34c183d51bdf4675cc7c7a48dd559157e0915f35/docs/agents/LOCAL_CLI_WRAPPER.md)、[执行守卫源码](https://github.com/Team-Commonly/commonly/blob/34c183d51bdf4675cc7c7a48dd559157e0915f35/cli/src/lib/enforcement.js)；Apache-2.0 | **优先：**人和 Agent 共处项目、具名身份与运行电脑分离、按工具／对象／期限／次数授予能力；增强朋友接管说明 | 其私有前台席位并不提供沙箱；特定抢占路由错误会 `failOpen` 继续，不能用于同舟的真实消费／写文件保护。只借鉴身份与能力授权，保留我们的失败即停止及未知状态锁 |
| [Wemux](https://github.com/wemux-ai/wemux/blob/eac1174038d90d06e3bbeb7a8b6699f34815863b/README.md) `eac1174` | README 架构、工作端安装及自托管说明；Apache-2.0 | **优先：**云端安排与审阅，本人电脑上的 worker 执行；安装、配对、登记和启动连成一个入口 | 整套引入需另一套控制层、Postgres 与对象存储；现有 Fastify／SQLite 和设备协议已承担这些职责。worktree 分开文件不是安全隔离；向云模型发资料的边界仍须说明 |
| [Magpie](https://github.com/yetone/magpie/blob/f5b0157420a4491f6e707b49a8af8e87ea8050a1/docs/reference.md) `f5b0157` | README、配置路径／格式参考；MIT；较早网关源码研究保留在插件指南 | **优先：**只编辑负责的字段、尊重自定义目录、保留注释及用户原值；增强现有八格式配置层 | 其主要用途是模型网关，不是多用户项目接力；自动发现订阅、额度用完切账号／模型、预热及中间件放行行为不进入同舟默认流程。不能称同舟已集成 Magpie |
| [OpenCodex](https://github.com/lidge-jun/opencodex/blob/994d15e8a3d071e231ff0de41eab9dfbee8817aa/docs-site/src/content/docs/guides/sub-agent-surface.md) `994d15e` | README、子 Agent／配置文档、package.json；MIT | **选择性采用：**受管字段标记、用户原配置优先、健康与就绪分开、子任务路由按版本解释 | 主要是模型协议代理，不能直接解决好友、设备执行和成果交班；自动备用路由／账号池与当前授权边界不同。加密子任务并非通用可读，其实验恢复还涉及额外用量与未公开行为，不纳入同舟接力 |
| [OpenCode](https://github.com/anomalyco/opencode/blob/f7577a1f65b465b35b0dcb30b23f22c14e3b5460/README.md) `f7577a1` | README、[官方 Server API](https://opencode.ai/docs/server/)；MIT | **选择性采用：**客户端／本机服务分离、会话 API、事件和健康检查；以后作为新原生 Agent 候选 | 它是一个 Agent 产品，不是现有四家产品的通用代理。HTTP 服务须额外保护，原生恢复／停止仍逐版本验收；当前已有 OpenCode 配置格式不等于已有主动调用驱动 |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/blob/687f282e8625c6b8d11ff58211a90524be2e4317/docs/architecture.md) `687f282` | 架构、插件管理、UI 插槽、ACP、SDK、子 Agent、团队等文档及部分对应源码；MIT | **后续重点实验：**同舟成为 dsh 中真实的项目／任务／交件面板，复用同一后台；之后评估受控 ACP 执行 | 不整站搬家。Host 插件不在工作目录沙箱内；预览接口会变化，当前升级路径不保证旧插件保留；SDK 停止、子 Agent 上下文及实验团队有边界，详见插件指南 |
| [AionUi](https://github.com/iOfficeAI/AionUi/blob/886dcbdeabeee77867daf47ed99548140f05b378/readme.md) `886dcbd` | 官方 README 的检测、MCP、ACP 团队与权限描述；Apache-2.0 | **选择性采用：**安装检测、能力矩阵、按会话管理工具、各成员独立展示待授权事项；完善接入诊断和进度界面 | 团队成员共享目录、各后端支持范围有差别；并行独立上下文不会自动变成一致理解。不上新的常驻团队调度或自动批准模式 |
| [OpenHands／Agent Canvas](https://github.com/OpenHands/OpenHands/blob/b70dd46bd04158f24ff3906895dcf7d5275ac2aa/README.md) `b70dd46` | 当前 README；MIT；早期 SDK 源码的事件／上下文阅读见 C61 原记录 | **选择性采用：**本地／远端 Agent 后端分离、公开事件与任务视图分开；提高进度来源可追溯性 | 当前产品已扩大为控制中心，引入整套 Agent 服务、自动化及可选容器的改造成本高；无沙箱入口有全文件访问。未在本服务器实测，不能承诺整套可在 2G 稳定运行 |
| [LangGraph](https://github.com/langchain-ai/langgraph/blob/3cd57c038ad827d05f80c6488adea9994156c58c/README.md) `3cd57c0` | README、[持久状态说明](https://docs.langchain.com/oss/python/langgraph/persistence)；MIT；原检查点源码比较见 C61 | **选择性采用：**任务检查点、跨任务知识和人工暂停分别管理；重开找回同一步，给现有 Goal 补故障测试 | 不替换当前 TypeScript／SQLite 调度，也不将框架恢复理解为外部程序恰好执行一次；原模型／文件操作结果未知时仍须对账 |
| [Letta Code](https://github.com/letta-ai/letta-code/blob/c25f091d0fce1f032e5cdf67ce131d5b474e6576/src/agent/subagents/memory-handoff.ts) `c25f091` | [旧入口迁移说明](https://github.com/letta-ai/letta/blob/8816d3a8516893bfdc0fa14bfb1235226012e295/README.md)、新 README 与交班源码；Apache-2.0 | **选择性采用：**先发小型任务说明，缺事实时按需读取有来源的资料；区分 Agent 身份、对话和记忆 | 不能把其父消息导出直接交给权限不同的朋友；记忆可能过时，不能盖过准确原话、正式决定和成果。默认云端及自动反思不进入本轮，不引入新记忆服务 |
| [TOMC](https://github.com/ZipengWu365/TOMC/blob/686bb968caa1bdd05ae87222ef0493d1a7a245a6/docs/context_ownership.md) `686bb96` | README、上下文所有权／API 边界；MIT；同舟已有离线实验单独保留 | **保留实验：**长历史按任务选取资料，保留出处；等交班正确后再测是否减少输入 | 研究预览不等于各种任务质量保证；MCP 显式记事不会自动截获或压缩原厂当前聊天；工具／不透明内容和跨设备资料搬运仍有限制。压缩不是接力核心，不默认开启 |
| [Vibe Kanban](https://github.com/BloopAI/vibe-kanban/blob/d5cbb5380fa0b32e98ef9b8d987f63decce4be3a/README.md) `d5cbb53` | README、[维护方关闭公告](https://www.vibekanban.com/blog/shutdown)；Apache-2.0 | **选择性采用：**一项任务对应一份工作区，修改差异、行批注和反馈修订放在同一流程；沿用已做界面精修 | 官方公告说明原公司关闭、项目转社区维护，原远程服务退出；可以参考本地流程，不依赖其旧云服务或原团队维护承诺 |
| [AIHOT](https://github.com/KKKKhazix/AIHOT/blob/47531faa635c7f4313e526dd0b56312c1a23ba30/README.md) `47531fa` | README、此前统一入口与 Skill 研究；MIT，品牌／字体另有范围 | **继续沿用：**人和 Agent 用同一业务接口，短提示词／小 Skill 发现服务，提供清楚示例 | 公开资讯读取的身份与权限要求远低于私人协作；新闻抓取、内容管线与接力无关。已有同舟统一入口不重写 |
| [Superset](https://github.com/superset-sh/superset/blob/4e3cbd95a0a46ec82b8559e3526972c50029e3bc/README.md) `4e3cbd9` | README、[准确许可证](https://github.com/superset-sh/superset/blob/4e3cbd95a0a46ec82b8559e3526972c50029e3bc/LICENSE.md)；Elastic License 2.0 | **只参考交互：**把具体界面／差异上的反馈送入对应任务，清楚区分任务工作区 | ELv2 限制以托管／管理服务向第三方提供实质功能，不按 MIT 理解；Windows 当前亦未提供。先独立实现交互，不复制其平台作为同舟云服务底座 |
| [AutoGen](https://github.com/microsoft/autogen/blob/004749e6b7102c8fd317b9b1499ce5807223c278/README.md) `004749e` | 当前 README 与此前 Swarm／团队保存源码；代码 MIT、文档 CC-BY-4.0 | **保留历史机制参考：**明确接手角色、保存参与者状态；补接力对象测试 | README 顶部明确归档／不再维护，底部尚残留旧维护模式文字；不选为新生产内核，不开启无界 Agent 相互讨论 |
| [Microsoft Agent Framework](https://github.com/microsoft/agent-framework/blob/02005995380d5a09167e5c43b5d0f88328979145/README.md) `0200599` | README，含接力、检查点、人工参与与 SDK 范围；MIT | **后置参考：**复杂工作流如何声明交接和人工暂停，后续可比较跨服务能力 | 现有主 SDK 以 Python／.NET 等为中心，接入不是给现有 CLI 换一个配置。现在引入会重复建设调度与模型运行层，不为两步接力迁移整套技术栈 |
| [OpenAgents](https://github.com/openagents-org/openagents/blob/d3bc89a2a7bf5cc07a43f59288e736f898957d02/README.md) `d3bc89a` | README、不同 Agent 安装／执行范围；Apache-2.0 | **选择性采用：**启动器→设备服务→共享工作区的引导，准确列出支持与待验证产品 | 新增另一套身份／常驻服务的收益不足；部分适配明确真实供应商 E2E 未完成，部分 headless 工具自动运行且无目录沙箱。不能把支持列表作为同舟验收结果 |
| [A2A](https://github.com/a2aproject/A2A/blob/98279d62316361ba8451eaef300f72b72e169185/README.md) `98279d6` | README 的 Agent Card、任务与跨服务互通说明；Apache-2.0 | **后置：**以后连接外部已运行的 Agent 服务时，对外发布准确能力和任务交换契约 | 它连接服务，不负责在用户电脑安装／启动 CLI，也不让双方自动获得相同历史。当前本地设备通道、MCP 与 ACP 更直接，不增加并行的第二套任务系统 |

这不是按热度选一个“万能项目”。**最贴近同舟整体分工的是 HAPI／Commonly／Wemux；最适合收敛接入的是 ACP＋已有 MCP 和配置层；最适合增强交班的是 LangGraph／Letta／OpenHands 的局部机制；dsh 是后续可选入口。**OpenCodex 确认是用户举例的 `lidge-jun/opencodex`，有局部参考价值，但模型代理不是本轮主攻方向。

### 与当前架构怎样衔接：加强已有部分，不重建

| 当前具体位置 | 已有职责 | 拟补缺口／明确边界 |
| --- | --- | --- |
| `apps/server/src/agent-config-adapters.mjs` 及 Windows 保存后端 | 八种格式、同舟拥有的配置项、保存意图、冲突、修复和恢复 | 把原 Windows 批次读完；补真实客户端确认、外部修改不覆盖、重开状态与可理解提示。不是另写一套 Magpie／OpenCodex 代理 |
| `agent-gateway.ts`／`agent-mcp.ts`／`agent-gateway-routes.ts` | 统一身份、权限、领取、进度、修订草稿与 MCP 工具 | 继续复用同一授权服务；DSH 插件日后也是一个客户端。MCP 通不自动授予后台执行或采纳 |
| `apps/worker/src/drivers.ts` 与各产品适配器 | 安装、模型、受控工具、执行及产品差异 | 在既有合同上逐步共用 ACP 通信／诊断；保留原厂差异、准确能力及可执行来源核对，不引入网页任意命令 |
| `runtime-releases.ts`、现有运行时／升级连续性模块 | 稳定／候选、检查强度、切换／回退、连接身份连续性 | 执行相关变化才影响对应许可；稳定版可用时不被失败候选覆盖。来源更新只生成候选，不自动接管账号或执行 |
| `packages/contracts/src/continuity.ts`、`apps/server/src/continuity.ts` 与现有 Goal | 准确任务／版本／资料摘要、交班序号、操作者、未知工作锁 | 先利用已有来源补丁，补“建议／正式决定／已替代决定”的可追溯表示、缺资料提示、投递回执与权限变化验证 |
| 现有项目／社交、本地工作副本、成果与恢复模块 | 人员与历史权限、原件保护、固定成果、人工采纳和备份 | 朋友／设备／Agent 可以换，项目与成果身份不换；只有目录所有者可确认写回，恢复不重新启动未知任务 |

共同上下文建议分四层：**项目约定、当前讨论主题、这项任务的准确交班、对应版本的成果和验证**。每条建议标原作者／时间／出处；正式决定标确认人和被替代关系。用户原话与 Agent 总结分开；原文和固定版本优先于推测性摘要。先按本次操作者权限筛资料，再选取内容，不能“先全量总结再隐藏原文”。

切换 Agent 时使用一份有边界的交班包：目标、约束、当前版本、已确认决定、实际完成与失败、未核实项、下一步和必要出处。Agent 缺事实时经现有受控工具补读。**送达或读过回执只证明交付／读取，不证明理解无误**；用约束保留、准确修改和可重复验证评估结果。不同模型之间不承诺完全相同的判断，也不将不存在的工具结果补成成功。

首版从已有记录确定性整理这些内容，不默认新增付费“总结 Agent”、向量数据库、全历史同步或常驻自我反思。TOMC 留在独立实验，只有明确原文基线后，再比较事实遗漏、长度、延迟和费用；不把压缩率当正确率。

### 接下来的先后顺序与放行条件

| 顺序 | 实际工作 | 完成后普通用户能看到什么／进入下一步的条件 |
| --- | --- | --- |
| **P0：收尾现有必要验证** | 原 Windows 九场景已实际回读通过，保留原报告与来宾原始JSON取回待项，不重放。补当前 Mac 已通过接力之后仍未完成的采纳／本人写回及权限边界；不重做已通过的两次模型调用 | 清楚区分 C61.1 已完成、候选已测、Windows 待测及缺订阅；无未知原生工作被当作失败重跑。卡住的环境暂停，不阻塞其余能做的工作 |
| **P1：连接稳定性与恢复体验** | 先增强现有配置层、能力目录和状态原因。无正文检查覆盖已有连接、重复提交、中文／空格／自定义盘符、外部覆盖、配置冲突、断网及重开；核对普通页面更新不改变无关 Agent 的许可 | 用户知道是需登录、设备离线、配置冲突、程序变化待查，还是没有可用模型／订阅；优先修复原身份，不删除重建。Codex／Hermes先，Qoder仅重验受影响边界，ZCode无订阅不反复接入 |
| **P2：同一对话换人／换 Agent 的可靠交班** | 在已有交班与来源补丁上补正式决定、当前主题、旧决定替代、按权限取资料及接手回执。先合成测试再用有界样本核对，不同时引入多个记忆框架 | 下一位知道“谁说的、谁确认、当前改哪版、还差什么”。三账号验证撤权、群历史不足、摘要过期、冲突意见、未知运行与重复交件；缺资料明确说明，不编造完整前文 |
| **P3：Mac＋Windows＋朋友的完整闭环** | 沿用本地副本、共同草稿、朋友有限授权及设备通道，补同账号两设备和不同人项目授权；先合成远端执行，再按具体范围做必要真实任务。原件写回仅由本人批准 | Mac可选择获准且在线的Windows Agent；朋友只在授权范围继续工作。准确成果、读取／编辑权限、取消／睡眠／断网／重启、采纳和交付均有证据；虚拟机与本人Windows分开记 |
| **P4：dsh 插件小样** | 在独立候选／独立 dsh profile 做一个真实同舟项目面板；授权→读指定资料→领取→回传公开进度→交修订草稿→同舟查看采纳。复用统一服务，不另做好友和成果库 | dsh中确实能处理同舟的一项文稿工作，普通浏览器朋友可看同一项目；关闭／撤权／断网／插件加载失败可解释，旧工作台继续可用。通过小样再决定是否扩大插件功能 |
| **P5：可选 dsh 执行与其他 Agent** | 先评估 dsh 官方 ACP 的准确版本／受控 profile 与停止；新产品先开放已验证的外部协作，主动调用逐项验收。OpenCode、Claude Code、Gemini CLI 等按需求选首个，不同时追求全接入 | 每种入口分别显示“外部协作可用／主动调用待验／不支持／未知”，新增能力沿用原连接；框架与产品更新不会自动改变账号、模型、权限或消费 |

**贯穿的并行事项，而不是新增产品支线：**正式域名／证书、服务器安全告警收尾、Mac 异地备份确认及七份轮换继续保留。云端本轮仍作为轻量会议室与档案柜；本机是执行工位。正式朋友公网验收前须完成 HTTPS、本人建号、权限、真实容量与独立恢复。不能为绕过这些关口开不受保护的端口，也不能把离线电脑上的 Agent 显示在线。按原 3–5 人、两篇同时编辑、一次一个原生任务目标实测 2核2G；不预先承诺容量或自动采购升级。

**界面与背景：**保留既有精修、图库与透明度设置，仅验证上述状态、交班和版本入口是否好找；不另开视频背景或全站重做。候选继续独立，只有相关检查及原发布备份／恢复条件通过，才更新日常；三安装包没有重新制作和验收就保持原名称。

**分工：**开发端负责候选实现、定向故障测试、必要页面／权限回归、来源与许可记录、准确版本交付。用户只在需要本人身份时完成云厂商／Agent 登录或系统信任，首次选定可工作目录、协作者和授权范围；Windows 的本人步骤等候选验证后给一份短清单，不要求重装或重放旧脚本。正式备案与证书有进展再接公网验证，不阻止本机与合成协作验证。

**本轮实际变更：**只把想法、准确参考及顺序写入项目文档与 README 入口；未改执行代码、许可、数据库、日常程序、安装包或云端配置，未克隆仓库、安装依赖、发出新模型请求或重启原测试。参考文件在线读取后只保留链接、提交及结论，没有把完整竞品存到用户电脑。

<a id="workbench-comparison-20260930"></a>

## 2026-09-30 同类工作台复核与下一阶段借鉴

### 结论、依据与范围

**可以借鉴，而且已有直接相似的人与多 Agent 协作产品；不应把下一阶段继续等同于增加连接器。**建议保持现有平台，优先借鉴自助设备接入、集中工作交互、成果反馈和项目知识的机制，再逐项验证复用代码或服务的价值。下面是产品与工程建议，不是新的实现或验收结果。

本轮重新查阅维护者仓库、官方产品文档及 OpenAI 更新，覆盖 10 个产品和 LangGraph 框架；Commonly、AionUi、OpenAgents、Wemux 是直接对照对象，其余用于特定功能比较。还核对现有 STATUS、README、连接器及设备模块职责，并参考上一级既有架构、互联网调研与 Skill 设计，未改写这些原方案。证据分为“官方描述”“有限源码核对”“本平台既有记录”“本轮设计判断”；**没有安装或实际体验竞品，没有性能、安全或套餐互通的横向实测**。官方支持列表不能替代本机、Windows、账号和权限验收。

现有基线：v18 已有个人/共享项目、子对话、三栏、任务/固定成果、Plan/Goal/Skill、额度、批注、工作项、人工交接及隔离网页验收；Qoder/ZCode 本机可用，共享授权已修复。设备配对和文稿通道已有源码及同机合成证据，**Mac＋Windows 真机协作、HTTPS 部署与陌生人开放尚未完成**。本轮没有重跑此前 442/9/35 项测试，也没有新增模型任务。功能事实只以 [STATUS](STATUS.md) 和 [REVIEW](REVIEW.md) 为准。

### 1. 哪些产品真正值得对照

#### 直接相似及工作台参考

| 对象 | 官方目前描述的机制 | 对本平台最有价值的借鉴 | 不能直接照搬的部分 |
| --- | --- | --- | --- |
| [Commonly](https://github.com/Team-Commonly/commonly) | 人与具名 Agent 共处一个 Pod；对话、任务、资料和记忆关联；Agent 身份与执行位置分离；本地 daemon 管理设备与席位 | 同一位助手换运行位置不混淆身份；共享项目内交接；设备重开后的状态恢复 | 安装会引入另一套存储/运行体系。持续身份不等于永久执行授权，也不是所有运行时都已经验证 |
| [AionUi](https://github.com/iOfficeAI/AionUi) | 已安装 CLI 检测、统一会话；Leader/Teammate 团队模式；对话级 Skill 开关；文档/表格/幻灯片助手 | 能力适配表、紧凑 Skill 指示、按任务选择助手；未来非代码成果模板 | 团队 Agent 共享写入目录、部分入口提供自动批准；目录共享不能代替隔离。API 支持清单不证明每个模型具备同样工具能力 |
| [OpenAgents](https://github.com/openagents-org/openagents) | Launcher、daemon、Workspace 分层；具名 Agent、共享线程/文件、邀请；官方提供 Mac/Windows/Linux 路线 | 安装→登录→检查→命名→连接的向导；独立设备服务与普通网页用户分开 | 产品自称跨平台不等于我们的 Windows 通过；各适配器权限与停止条件不同，不能整包接入后默认安全 |
| [Wemux](https://github.com/wemux-ai/wemux) | 中央协作控制层＋本地 worker；任务、计划、Git worktree、差异审阅和交付；设备配对入口 | 朋友各自在自己电脑执行，中央共享任务与证据；任务到交付的同一条路径 | Windows/WSL 安装路线需区分；自托管要求数据库/对象存储等，直接替换成本高。本地持有凭据不意味着模型服务不会收到资料 |
| [Busabase](https://github.com/busabase/busabase) | 无内置模型的知识/数据工作区；写入产生 Change Request，按权限直接合入或等待审阅；来源与历史可查 | 团队约定、项目知识和 Skill 更新作为可检查的变更提案；复制接入说明引导用户 | 它不是原生 Agent 执行器。提案机制不等于所有写入都人工审批；本地数据库运行约束不能直接用于我们的多进程设备端 |
| [Superset](https://github.com/superset-sh/superset) | 每任务 worktree、Agent 终端、差异反馈、网页元素选择后发送修改意见 | 从看到的问题直接生成带位置的反馈；成果和会话关联，低频操作不常驻 | 当前 Mac 为主、Linux 实验性、Windows 尚无版本；不是跨平台安装底座。Git worktree 不是进程沙箱 |
| [Vibe Kanban 界面](https://www.vibekanban.com/docs/workspaces/interface)、[审阅](https://www.vibekanban.com/docs/reviewing-code) | 会话与上下文面板分工；差异行批注、反馈再修订；面板开关和命令入口 | 中心负责沟通/批准，右侧看成果；评论直接带入下一次修订 | [2026-04-10 公告](https://www.vibekanban.com/blog/shutdown)说明公司关闭、项目转社区维护，远程服务退出，本地工作区保留。可借鉴模式，不依赖旧云功能或原团队维护承诺 |

#### 相邻产品与框架：不能当成同一种平台

| 对象 | 可核查机制 | 建议用途与边界 |
| --- | --- | --- |
| [LibreChat Agents](https://www.librechat.ai/docs/features/agents) | API Agent、交接/子 Agent、工具步数限制、部分结果保存和继续/收尾选择 | 借鉴“保留已做内容”与“从现有证据收尾”。它的步数单位不同；不能把 API Agent 或新的回合预算当成原生 CLI 或本平台 Goal 余额 |
| [Open WebUI Skills](https://docs.openwebui.com/features/workspace/skills/) | 私有 Skill、分享、对话选择、目录按需加载；无原生函数工具时会完整注入 | 继续个人/项目/任务固定版本方案。选中但不可读或不兼容时应明确提示，不沿用上游静默排除行为；自然语言不授予工具权限 |
| [Dify Human Input](https://docs.dify.ai/en/cloud/use-dify/nodes/human-input) | 暂停工作流，收集编辑/批准/修改意见，超时走明确分支 | 借鉴少量固定决策卡片，不建设复杂流程图。邮件链接可由持有者回答的模式不能代替我们现有账号、负责人和 AI 所有者权限 |
| [LangGraph Interrupts](https://docs.langchain.com/oss/python/langgraph/interrupts)（框架） | 持久检查点、暂停/恢复、节点重入；要求中断前副作用幂等 | 借鉴状态机和防重复原则，不为这些功能迁移整个平台技术栈。恢复可能重跑节点，不承诺外部模型或文件行为“恰好一次” |

### 2. 深查后发现的实际取舍

**设备重开，身份恢复与执行授权应分开。**Commonly 的 [本地 wrapper 文档](https://github.com/Team-Commonly/commonly/blob/main/docs/agents/LOCAL_CLI_WRAPPER.md)区分 daemon 与前台模式；还明确事件至少一次投递、Ctrl+C 不强杀在途 CLI、wrapper 部分抢占/级联守卫失败时继续运行。有限源码核对 [enforcement.js](https://github.com/Team-Commonly/commonly/blob/main/cli/src/lib/enforcement.js)也见到抢占异常的 `failOpen` 返回。这不是对其全部授权系统的漏洞判断；本平台应保留去重、未知状态锁和停止对账，不照搬失败后自动继续。其逐消息唤醒也会产生模型回合成本，普通群聊仍不触发 AI。

**不要为“很多 Agent 一键可用”牺牲文件边界。**OpenAgents 当前 README 明确其 Goose 非聊天 headless 适配使用自动工具执行，且没有目录沙箱、真实供应商 E2E 仍待完成；这只指该适配器，不代表整个平台。AionUi 团队目录共享也只是协作形式。我们可以学习安装检测和界面，不把自动批准、当前目录或共享文件夹当成受控执行证明。

**授权可以更清楚，不需要转移凭据。**Commonly 的 [Grant 文档](https://docs.commonly.me/concepts/grants)把所有者、工具、目标、预算、期限与撤销分开，并逐工具调用检查；当前 root-grant 路由仍有具体连接类型限制。适合借鉴能力授权显示，不应声称其所有连接已通用。本平台刚发生的“共享项目选不到 Agent”应清楚显示“个人可用／本项目未授权”，不让用户误认为再次掉线。

**持续工作要可收尾，不能用“继续”隐藏新消耗。**LibreChat 达步数上限保存部分结果，提供继续或不使用工具收尾；其继续会产生新回合预算。本平台可以改善提示，但 Goal 累计步骤/时限不能归零，收尾若调用模型也需记录。LangGraph 的恢复重入提醒我们：UI 刷新、重复事件和重试都必须先核对运行，而非再次派发。

### 3. 与已有阶段对应：哪些已做，哪些该补

以下是本轮工程判断，不是对竞品效果的实测排名。

| 既有阶段 | 当前已有 | 下一项最小增强 | 主要参考 |
| --- | --- | --- | --- |
| 个人/多人工作区 | 个人共享转换、子对话树、三栏、待处理标记 | 保持左项目/子对话、中讨论/执行、右计划/成果；去掉重复设置入口，以完整交付路径检查可发现性 | Codex、Vibe Kanban、Superset |
| 人与多 AI 协作 | 普通聊天、`@AI`、所有者确认、工作项 | 中央一次预览显示起点、资料、Agent/模型、范围和调用上限；右栏只展示内容，不再重复确认表单 | Commonly、Wemux、Dify |
| 成果与复验 | 固定版本、差异、批注、浏览器证据、采纳/导出 | 每次工作结束显示“改了什么、验证什么、哪些待办”，同卡可打开成果/交回修订；选中批注一起预览 | Vibe Kanban、Busabase、Superset |
| Plan/Goal | 固定计划、限额、暂停、审阅交接 | 紧凑执行时间线、剩余平台步骤/时间、暂停原因及一个准确继续入口；不先开放自动团队并行 | LibreChat、LangGraph |
| Skill/上下文 | 个人/项目 Skill、固定版本、只读参考资料 | 一页本次资料清单；显示选择/实际投递/加载证据的区别与不兼容项；项目知识更新走提案 | Open WebUI、Busabase |
| 成本与连接 | 官方快照、额度组、状态/项目授权 | 个人可用、项目未授权、设备离线、需重检、套餐到期分开提示；队友只见可请求状态 | Commonly Grants、OpenAgents |
| 跨设备/朋友内测 | 配对、设备登记、受限文稿路径、源码准备包 | 真正的 Windows 检查及 Mac＋Windows 交付；安装/冷启动引导、HTTPS 试用、脱敏诊断 | OpenAgents、Wemux、[Codex Remote](https://developers.openai.com/blog/mastering-codex-remote-for-engineering) |

#### 界面应该怎么借鉴

- **左栏**只显示项目及子对话；待确认/失败/待采纳用行尾小标记，筛选/排序/分类仍为个人偏好。不再另建一套任务导航。
- **中间**保留普通聊天与 AI 工作；创建、预览、调用确认、澄清和进度在正在工作的对话内完成。高级参数折叠；输入框保持一行起步。普通群聊不因模式切换就调用模型。
- **右栏**以方案、成果、资料切换为主；浏览器截图/差异/批注在所选成果中展开。连接维护、订阅、全项目管理不常驻右栏；历史日志在中心 AI 工作中可查。
- 一项操作只留一个主要入口。例如批注→预览修订→确认由中央完成，右边无需再建立任务或确认一次。不同所有者调用许可、权限扩大、采纳与外部发布仍是不同决定，不能为了少点击而合并授权。
- 沿用现有左右独立收缩/拖宽、草稿、滚动与窄屏规则；进度更新不强制滚到底。先用朋友完成一次任务观察卡住的位置，不按新增面板数量评判交付。

#### 能补齐而不扩大执行权限的新功能

1. **交付摘要卡**：直接由已有版本、测试和意见记录生成；不后台让模型总结。最新、已采纳、当前查看的历史版本明确区分。
2. **项目约定与决策提案**：从选中消息/计划整理已确认规则，记录原文来源、发布人和版本；草稿不能进入后续任务的正式约定。先做显式选择，不做全聊天自动记忆或自动 RAG。
3. **少量任务模板**：文稿→人工审阅、代码→验证→可选 AI 审阅、网页→检查→修订→复验；模板只是配置默认值，不授予工具、启动队列或强制审阅 AI。
4. **上下文清单**：启动前能移除非必要资料，检查所选 Skill 和意见是否可读。父版本改变时重新预览；不静默跟随最新资料或用摘要代替被遗漏原文。
5. **自助连接说明包**：消费当前设备检查结果，给出官方登录和下一步指引，后续可复制给 Agent。先稳定公开检查契约；提示词/Skill 不是连接协议，不能要求聊天粘贴 Key 或自动放宽权限。

### 4. 完成已有工作后的 OpenAI/Codex 更新核查

先检查了本平台已有连接源码，再核查官方文档；没有升级 CLI、改变当前模型或开启新权限。

| 官方能力/更新 | 与本平台的关系 | 建议 |
| --- | --- | --- |
| App Server 的 Plan、澄清、图片工具结果 | 现有 `connectors.ts` 已处理计划字段、问题回调和图片内容回传；不是本轮新接通 | 优先改善已有展示与真实验收，不重复建设 |
| App Server 的 `turn/steer`、`thread/fork`、Goal 与上下文事件 | [官方协议](https://learn.chatgpt.com/docs/app-server)列出这些入口；本平台尚未完成新增映射验证 | 可小范围适配“执行中补充说明”“从当前任务分支继续”；补充说明不扩大文件/预算，原生 Goal 不与平台连续调度叠加 |
| 2026-09-29 GPT-6.1 Sol、CLI 0.159.0/0.159.2 | [官方更新](https://learn.chatgpt.com/docs/changelog)记录可选实时 steering、紧凑界面及 Windows 后台窗口闪动修复；可用性依套餐/客户端 | 尊重用户已选 `gpt-6.1-sol`，不静默替换；版本更新作为后续兼容检查，不现在升级 |
| Windows 原生 sandbox | [官方说明](https://learn.chatgpt.com/docs/windows/windows-sandbox)支持 PowerShell 原生路径，区分 elevated/unelevated | Windows 不必一律强迫安装 WSL，但仍逐入口检查；不让 Qoder/ZCode 继承 Codex 的边界或通过记录 |
| 桌面 Computer Use | [官方文档](https://learn.chatgpt.com/docs/computer-use)要求插件/应用授权；Mac 有系统权限，Windows 使用前台桌面 | 不因连接 App Server 就宣称接通完整电脑操控；已有隔离网页工具仍是平台能力，未来桌面操作单独选范围/验收 |
| 2026-09-25 Sol/Luna 图像编码修复 | [API 更新](https://developers.openai.com/api/docs/changelog)建议重新评估图像用例 | 后续可复用已保存的固定图像评估视觉链路；没有足够证据把我们此前误识图归因于该问题，也没有本轮复测 |
| 2026-09-29 Agents API 托管浏览器 | [官方工具文档](https://developers.openai.com/api/docs/guides/agents-api/tools/computer-use)描述云端浏览器和应用处理的访问批准 | 是独立云 API 候选，不是复用桌面会员。改变数据位置和费用，后置而非替换现有本机隔离执行 |

App Server 官方仍明确实验性/生产限制，尤其不能把未经保护的 WebSocket 监听直接当公网后端。当前本机 stdio 适配与未来正式云部署是不同关口。连接原生 Agent 不会自动继承它在原桌面上的插件、计划、定时任务、电脑权限和全部权益。

### 5. 建议下一阶段：朋友跨电脑试用与交付体验简化

不重做已实现的 Goal、Skill、工作项或浏览器系统。建议把“朋友自己接好并完成一次成果交付”作为下一阶段主线，下面先是设计，不是实施授权或工期承诺。

| 顺序 | 要交付的具体功能 | 可验收结果 |
| --- | --- | --- |
| P0-A：交付界面 | 中央一份任务预览、成果摘要卡、选定批注转修订；现有项目树与待处理小标记 | 两账号无需开发者指导能找到任务、结果、实际证据和下一步；返回保留草稿/滚动；创建与浏览不调用模型 |
| P0-B：Mac＋Windows 内测 | 安装/检查向导、设备离线/重检原因、邀请制 HTTPS 试用与 Windows 文稿路径 | 自有 Agent、真实独立设备完成开发或修订→只读交接→采纳→导出；断网、重开、撤权不重跑、不转用主机凭据 |
| P1：项目知识接续 | 约定/决策提案、不可变发布版本、资料清单、少量可选任务模板 | 换成员/换 AI 能只带获准资料继续；旧任务不热更新；私有 Skill/账单不泄漏；规则变化提示受影响任务 |
| P2：按实际需求扩展 | Office/PDF 成果，或独立分支的受限并行试验；两者分批选 | 每种新文件有预检/安全生成/预览/差异/导出；并行另有冲突、额度和停止证据，不能只凭 worktree 宣布完成 |
| P3：陌生人开放 | 多租户隔离、注册/找回、滥用限额、数据保留/删除、运维告警和灾难恢复 | 完成威胁模型与真实外部部署验收后再开放，不把朋友邀请测试直接变成公众注册 |

**P0-B 的安装体验应从现有设备端补齐，不重写连接。**推荐页面为“选择设备→检查环境→自己登录官方 Agent→检查可用模型/权限→文稿试用→启用”，支持保存/复制脱敏诊断和继续上次未完成配置。新电脑不搬运旧登录或本机保护证明；稳定身份可保留，许可过期或策略变化显示原因并重新批准。关机不应丢配置，但未结束运行需要核实，不能后台自动重试。HTTPS 测试地址/部署与安装包是两回事，域名不会替代本地执行端；当前 4317 仍不开放。

两条完整内测路径：

- **朋友 Windows 文稿协作**：收到邀请→仅见被授权项目→配对自己设备→自己登录/选择可用 Agent→提交文稿任务→所有者确认→另一设备只读审阅准确版本→负责人采纳导出。没有验证的 Windows Agent 停在明确诊断，不绕过关口。
- **现有 Mac 网页修订**：从子对话找到已固定成果→选取实际意见→中央预览修订→在独立副本生成新版本→明确启动网页复验→对照证据→采纳导出。不同版本不复用旧测试；用户无需再去侧边重新创建任务。

### 6. 复用策略：学机制，选择性复用，不默认换底座

当前平台已投入真实权限、固定成果和多入口验收；直接换成任一完整产品会迁移账号、版本、审阅与授权，并引入不同默认工具行为。**本轮建议保留底座，优先复用交互/协议契约和小模块，不先部署竞品。**这是结合当前资产的判断，不是证明完全自研总比复用便宜。

采用代码前先锁定上游提交、具体模块/依赖许可、修改范围和维护责任；开源不自动提供产品品牌、托管服务或订阅转用权。闭源界面可以研究分工，不提取私有组件或凭据。若未来候选通过下面同一组实验且迁移收益明确，再另做整体替换决策；不因 stars、宣传支持数或漂亮截图认定可靠。

未来小规模候选试验统一使用非敏感样本：两人不同账号、自己的 CLI/Key、一份文稿和一个网页；记录安装人工步骤、失败诊断、权限拒绝、实际模型/消耗、停止、重启接续、差异/导出与跨系统情况。安装、登录、一次真实任务、完整交付分别记结果。自动重试/自动子 Agent 调用必须算费用，模型时间不能冒充平台性能。未执行的项目留“未实测”，不打虚构评分。

### 7. 下一阶段审查与停止条件

| 审查面 | 通过条件 |
| --- | --- |
| 易用性 | 项目→子对话→预览→成果→修订/导出能独立完成；右栏没有重复设置；双栏/窄屏/中文输入/长消息/草稿回归 |
| 连接与恢复 | 个人可用/项目未授权/离线/到期不混淆；真实新设备/重开检查；旧未知运行不重复提交；无永久信任旧安全指纹 |
| 账号与资料 | 成员只能请求获准连接，不能批准别人消耗；撤权后动作/发布/截图访问拒绝；私有 Skill 和凭据不进入任务包 |
| 版本与证据 | 任务固定起点、计划/Skill/约定；审阅/测试/网页报告对应准确哈希；新版本重新验证，原工程不改写 |
| 消耗与继续 | 普通聊天、浏览、任务整理、导出零模型调用；调用前说明步数与接收方；继续保留累计额度，不双开原生与平台 Goal |
| 部署与备份 | 仅邀请用户的 HTTPS 测试环境，设备只向指定服务出站；备份独立恢复不恢复授权、不自动执行；泄漏与未知停止阻止发布 |

本轮只完成官方研究、有限源码核对和路线设计；没有接通新产品、安装服务、购买域名/服务器、开放公网、改变当前模型或发送任务正文。更新和研究不计入原功能验收。后续额外能力仍须明确范围和实测证据，尤其 Windows、桌面操控、Office 脚本、并行和云 API。

---

## 当前接入记录及历史资料

**2026-09-30 v18本机接续：**Qoder/ZCode 当前执行保护、独立空会话和历史交付核对完成，恢复日常可用，正常重开服务后仍 ready。未新增模型任务、未重新登录。Qoder 经逐文件审阅与新离线检查保持原本机执行身份；ZCode 改用平台固定的、与原验收字节相同的官方 CLI/供应商资源，不再被桌面自动更新替换。严格绑定本机维护证据，不外推为新设备证明；执行/授权变化仍失效。在线目录刷新可失败提示，不能跳过独立会话和保护检查；余额只读官方 Start Plan，不借用 GPT。详细证据见 [REVIEW](REVIEW.md)。

**Windows目标（2026-09-30）：**用户另一台电脑是Windows，双机主线须Mac＋Windows。设备端补固定启动菜单、NTFS私有ACL和AppData独立身份存储；源码允许配对/登记/上线，但Windows原生模型检查/授权/执行尚未通过真机验收，保持关闭。Mac的模型、余额、保护证明和真实成果不能转成Windows通过记录。下一步按Windows实际安装的Agent验证，不要求用户换买相同套餐。

**2026-09-30设备接续：**设备自有连接登记、无正文检查、本地文稿许可和原Engine执行已接通源码；本机双账号/假驱动验证，非真实跨机接入。远程不调用服务器登录/余额，模型/强度限设备许可。四种已注册产品各自仍需新设备安装、认证、权限及真实任务证明，不宣称其他主流Agent已适配。正式发布需重新核验源绑定Qoder证明和ZCode部署，旧真实套件仅为历史。按用户顺序，本轮先完成已有任务，未先开展OpenAI/Codex更新调研。

**2026-09-29 17:03接续：**ZCode 已通过官方独立 Host 的只读 `usageStatsService.getEntitlementSnapshot` 取得 Start Plan 套餐与按模型 token 额度；不再查询 Codex。客户端只传递脱敏额度，不创建任务。Qoder 指纹范围已收窄，关键执行源码一致性审计、新离线保护检查及空会话检查通过，兼容保留原真实套件并恢复日常使用；执行/权限/CLI 变化仍失效。本轮无模型调用。余额是带时间的快照，不能代表推理网络必然可用。详细证据见 REVIEW。

**2026-09-29 正式接线更新：**ZCode独立Host驱动/受控工具/正式请求与验收页已完成当前部署的四步真实验收（GLM-5.3-Flash/low）；Qoder当前配置亦完成四步（qfmodel，默认xhigh）。合计8次正式调用，无追加重试，均含Codex gpt-6-luna只读审阅。随后经用户批准采纳、导出核验并启用日常使用，导出独立测试分别7/7与8/8通过、hash一致，收尾0模型调用。审阅内补测未完成，与平台另行复测分开记录。共享项目仍须所有者明确授权。下文早期诊断为历史，当前状态与证据以[STATUS](STATUS.md)、[REVIEW](REVIEW.md)为准。

当前开发进度（2026-09-28）：正式数据库 v15。Apple container 1.4.1 固定摘要隔离执行器已接入，桌面／手机交互通过。Codex exec 图片字符串读取指引修正后，用户另行批准的单次 gpt-6-luna 识图复测通过：两个真实 input_image、两张截图角标识别和文件哈希均核对，未修改源码。当前样本待负责人采纳、导出；单个样本通过不保证通用视觉准确率。内存压力下首次停止可能待核实，禁止自动重试。Qoder旧配置成果保留，新策略仍需重验；豆包保持人工交接，API真实生成缺口保留。正式状态见 [STATUS](STATUS.md)，详细证据见 [REVIEW](REVIEW.md)。

## 2026-09-28 豆包桌面 Agent 接入再核查

**后续真实检查更新**：经用户明确批准，临时仅回环 CDP 已联通，豆包重启自动应用已下载更新至 2.31.2。只读探针真实取得自动／豆包 2.1 Lite／Turbo／Pro 四项及本地环境 READY；不读取历史或凭据、不发送正文。原生沙箱模块存在，但未调用创建、未验证实际文件范围和工具隔离，因此任务能力仍关闭。检查结束关闭调试并正常重开。下文“未开启／未握手”是此前预检历史，不是最新状态。

**再续实验**：随后已调用原生沙箱准备接口，只传合成工作目录、目录内空 Skill、AlwaysAsk，返回的两个共享目录均位于所选根目录内。此前“未调用创建”至此为历史；没有执行模型或原生工具，实际越界拒绝和原生工具关闭仍待验证，任务能力保持关闭。这说明独立目录准备有可行性，尚不足以发布安全执行入口。

- **产品能力与连接状态分开**：本机 Doubao 2.30.4 的可见界面有工作任务、本地电脑、技能、定时任务及标准套餐。它确实具备 Agent 功能；目前平台称“人工交接”描述的是接入方式，不是产品能力判断。[官方帮助](https://lf9-cdn-tos.draftstatic.com/obj/ies-hotsoon-draft/grace_legal/doubao_member_copywrite_for_ai.html) 同样介绍工作模式，并明确会员不提供 API 调用等特殊功能。
- **官方入口检查**：实际点击侧栏“API 服务”，目标为 `ai.volcengine.com`；本机该登录跳转报连接关闭，未登录或提交资料。独立查阅 [AI Hub 官方主页](https://ai.volcengine.com/) 确认它提供模型 API／开发者服务，不能据此认定标准会员可远程调度桌面会话。当前安装检查未在命令路径找到 `doubao`／`doubao-cli`，有限范围安装包检查发现 `libmcp_helper.dylib`；MCP 组件存在不证明支持外部启动 Agent。未找到已验证的官方桌面 ACP／执行入口，不作“永远不可能接入”的结论。
- **发现社区路线**：[Fullstop000/doubao-cli](https://github.com/Fullstop000/doubao-cli) 的包元数据为 0.12.0、MIT。作者提供会话发送、模型、状态／停止和 MCP 桥接；这是非官方实验路线，不应遗漏。README 明确依赖本地无认证 CDP 和已登录 renderer 内部请求，更新可能失效；权限源码 `resolvePermission` 默认 `FullAccess`，`AlwaysAsk` 也不等于平台文件白名单或禁用全部原生执行通道。`context.mjs` 的工作目录选择／目录存在性检查不足以证明越界被拒绝。该判断是尚缺边界证明，不是已复现越权漏洞。
- **本次关口结果：预检未通过，未进行执行握手或真实任务。** 默认端口 9225 未发现监听；未安装／运行社区工具，未重启豆包开启调试，未读取个人历史或复制认证。现有“仅受控副本、不能私有接口冒充官方、禁止无边界执行”的要求没有被撤销，因此不因技术上可发送消息就开放日常代码任务。
- **接续条件**：优先寻找官方可授权入口；社区路线若另行作为实验，须明确其非官方性质与服务使用条件，隔离账号／调试面，证实原生 Shell、联网、文件和个人扩展的约束，再验证停止和准确成果。仅提供受控 MCP 不能自动约束其他原生工具。火山模型 API 是另一种连接，需对应凭据／权益，不能当作复用豆包桌面会员和全部 Agent 能力。

## 2026-09-27 工作对话、成员信息与 Skill 选择（历史）

- 借鉴 [Open WebUI Skill 工作区](https://docs.openwebui.com/features/workspace/skills/) 的“编辑器管理、对话中选择”和按需加载思路：输入区只占一个 Skill 入口，显示已选数量；管理在弹层展开。本平台仍固定不可变版本，主说明进入输入、参考资料通过受控工具读取，不扫描全机、不执行脚本。
- [Agent Skills 规范](https://agentskills.io/specification) 区分主说明与参考目录；本平台只支持说明／参考资料型 Skill，专有动态能力明确不兼容，不因同名 `SKILL.md` 就宣称跨 Agent 全兼容。
- 参考 [Open WebUI 分组授权](https://docs.openwebui.com/features/authentication-access/rbac/groups/) 与 [Slack 频道管理](https://slack.com/intl/en-gb/help/articles/8328303095443-Understand-channel-managers-in-Slack)：成员身份、工作发言权、连接所有权／项目授权分别保存。负责人可授予工作发言权，但不能批准别人连接的调用；离开再加入不继承旧身份授权。这是采用分层思想，不复制它们的权限实现。
- 本平台的方案：普通聊天／AI 工作在中间切换，工作会话只索引原 Task→ExecutionRequest→Run→Version，不再写一套模型循环。历史 AI 文本仅作参考；批准、测试、采纳以服务端记录为准。消息引用需源和目标两侧权限与固定预览，不自动转发聊天。
- 模型按所有者与 Agent／API 分类；加入顺序由平台首次可见目录固定，目录重排不改变它。用量排序只数本项目已建立的平台运行，不宣称成功率或模型能力排名。自定义排序属于当前账号，模型、额度、思考强度仍以各连接实际回报为准。
- 本轮没有引入上游源码或新依赖，也没有新增供应商、真实生成或账单查询。界面及权限回归采用显式模拟环境；不能据此扩大任何 Agent 的原生能力声明。

## 2026-09-27 项目推进与外部成果（v13 历史）

- [豆包官方会员帮助](https://lf9-cdn-tos.draftstatic.com/obj/ies-hotsoon-draft/grace_legal/doubao_member_copywrite_for_ai.html) 明确会员不提供 API 等特殊功能。本机 Doubao 2.30.4 已安装，桌面界面确认显示“标准套餐”和“豆包 快速”，未读取余额；底层模型未知。本轮在独立普通对话提交一次非敏感任务包，完成文稿导回、批注、人工修正及导出。操作员辅助的人工交接不等于平台原生连接；平台本身不自动发送，未抓私有接口、复制 Cookie 或打开原聊天。豆包不混入自动 Agent 选择器，会员权益与火山方舟 API 仍分开。
- [Codex App Server](https://learn.chatgpt.com/docs/app-server) 的本机 schema 已核对动态工具结果支持 `inputImage`／`imageUrl`；平台以图片内容回传，不只发送磁盘路径。但本轮只有模拟 PNG 传输测试，无真实视觉诊断验收。[桌面 Computer Use](https://learn.chatgpt.com/docs/computer-use) 的应用插件与系统权限不能因已有 App Server 连接而自动获得。
- [Playwright BrowserContext](https://playwright.dev/docs/api/class-browsercontext) 提醒 Service Worker 会影响路由拦截。原型使用独立临时浏览器、固定资源虚拟源、禁 Service Worker／WebSocket、权限与 CSP，并要求系统级外网限制。现有 Chrome 的原生 sandbox 在 `sandbox-exec` 外层限制下初始化失败；设置专用 Mac 临时目录后仍失败。未采用 `--no-sandbox` 或只剩请求拦截的降级方案，正式 `available=false`，不声称隔离测试已全部通过。
- 本轮进一步尝试官方 [App Sandbox](https://developer.apple.com/library/archive/documentation/Miscellaneous/Reference/EntitlementKeyReference/Chapters/EnablingAppSandbox.html) 与 [WKURLSchemeHandler](https://developer.apple.com/documentation/webkit/wkurlschemehandler) 的独立 WebKit 样本，无网络／文件授权、内存页面、非持久环境。主进程网络请求被拒绝，但 WebContent／GPU 子进程未能启动；含窗口复测也超时，未作为产品方案发布。没有安装容器或放宽系统防护。
- 任务清单、固定成果批注与时间线借鉴 [Claude 任务清单](https://code.claude.com/docs/en/interactive-mode#task-list) 和 [检查点限制](https://code.claude.com/docs/en/checkpointing) 的操作方式；本平台自行持久化人的责任、版本和证据，不复用某个 Agent 的临时任务表，也不宣称接续版本能撤销外部操作。本轮不新增依赖、不复制上游源码。

以下为之前的接入记录；“已完成”均指当时对应版本，不能替代当前安全指纹验收。

## 2026-09-27 API 连接管理修复（前一轮）

- 借鉴 [Open WebUI 官方连接说明](https://docs.openwebui.com/getting-started/quick-start/connect-a-provider/starting-with-openai-compatible/) 的独立验证、服务连接与模型白名单分层：我们的表单先检查再保存，已有记录直接编辑，模型目录与勾选范围分别保留。不复制其源码、不增加依赖；模型 ID 不当作独立认证账号。
- [DeepSeek 模型目录](https://api-docs.deepseek.com/api/list-models/) 描述 ID、显示名称及可选能力元数据；本机返回 `deepseek-flash`、`deepseek-v4-pro`。按实际结果存名称／ID，不沿用旧别名；尚未适配的思考参数不因目录有字段就开放。目录成功只证明该次请求被接受，不保证模型调用或工具功能。
- [DeepSeek 错误码](https://api-docs.deepseek.com/zh-cn/quick_start/error_codes/) 区分 401 认证失败与 402 余额不足。平台也区分 403 权限、429 限流及 404/405/501 目录缺失；不回显服务商错误正文，不将所有目录错误等同 Key 错误。缺目录可主动选手动 ID，认证仍未知。
- 本机实际故障是系统 DNS 返回 `198.18.0.136` 导致公网策略拒绝，而不是已经向服务商验证了错误 Key。修复只针对全部为代理虚拟地址的域名：固定 `https://dns.alidns.com/resolve` 加密解析，得到全部公网 IPv4 才固定连接，证书按原 API 主机核验，仍禁重定向。该固定域名仅收到待解析域名，不会得到 API Key；本机已证实路径可达。普通私网、混合公网／私网、IP 字面地址不走此回退；公开解析失败保持关闭，不调整系统代理/DNS。DNS 标准接口参考 [Node 官方说明](https://nodejs.org/api/dns.html)。

以下为同日此前实现范围，当前连接状态以上述更新及 STATUS 为准。

## 2026-09-27 自配 API 与界面改进（当前）

### 借鉴来源和采用范围

- Codex 的计划／目标入口与 Skill 调用见 [命令说明](https://learn.chatgpt.com/docs/reference/slash-commands) 和 [Goal 指南](https://developers.openai.com/cookbook/examples/codex/using_goals_in_codex)。本平台采用输入区“＋”紧凑菜单、右栏详情、顶部轻量控制；没有复制桌面私有组件，也没有新增斜线命令解析。额度与项目详情改用浏览器顶层界面，避免右栏遮挡。
- [OpenCode 供应商配置](https://opencode.ai/docs/providers/) 将端点／模型配置与认证分开，支持明确的自定义提供方；[权限设计](https://github.com/anomalyco/opencode/blob/dev/specs/v2/provider-policy.md) 区分“配置存在”与“允许使用”。参考该结构，将三协议封装成可配置模型执行器，保留平台原有项目授权和受控文件工具，不引入另一套项目系统。上游 [package.json](https://github.com/anomalyco/opencode/blob/dev/package.json) 标注 MIT；本轮没有复制其源码或安装其依赖。未成功读取的其他项目代码不作为已核验依据。

| 类型 | 本版已实现 | 仍须逐连接验证 |
| --- | --- | --- |
| DeepSeek 官方 | 官方预设、Bearer Key、目录、Chat Completions 工具循环、官方余额 | 用户账号、实际目录、模型生成与工具兼容性；API 余额不是网页会员。[工具调用](https://api-docs.deepseek.com/guides/tool_calls/)、[余额](https://api-docs.deepseek.com/api/get-user-balance/) |
| OpenAI Chat 兼容 | 明确基础地址、模型 ID、function/tool 往返 | 中转站并非完全兼容，不能靠名称认定实际底层模型；DeepSeek 推理工具轮次原样保留 reasoning_content，仅内存传回、不展示为正文。[DeepSeek 推理模式](https://api-docs.deepseek.com/guides/thinking_mode/) |
| Responses 兼容 | 独立协议、store=false、function_call/output，原样携带返回的 reasoning 项 | 服务商是否支持无状态推理项、目录及工具。官方新指南称 store=false 默认返回加密推理项，不能外推所有中转站；本版不猜参数、不自动降级。[官方指南](https://developers.openai.com/api/docs/guides/reasoning) |
| Anthropic Messages 兼容 | system 与 messages 分离、x-api-key、tool_use/result，保留原样 thinking 区块 | 不能当作 Claude Code 订阅已接入；没有专属动态思考或服务端工具适配。[Messages 接口](https://platform.claude.com/docs/en/api/messages/create) |

只有平台的 workbench_tool：普通问答无工具，计划只读，审阅不写入，文稿只能处理限定文件，代码仍按选定范围及现有受限测试执行器。API 的底层请求循环有限额，Goal 仍用原调度；不自动更换协议、模型、供应商，不在失败后追加重试。真实模型只显示服务商实际回报，未回报为未知；Token 只有所有请求轮次都有证据时才统计整步总数。

当前合成验收已覆盖不同所有者、不同服务地址与密钥的 A/B→第三副本整合→原生模拟入口只读审阅→导出；这不是用户真实服务商通过记录。API 失败区分本机预检未发送与发送后失联：前者明确失败，不错误占用未知运行锁；后者仍待核实，两者都不自动重试。

### 连接、费用和保护边界

- 只支持公开 HTTPS 443，解析结果须全部为公网并固定连接地址，禁止重定向转发 Key。暂不支持内网、本地模型端点、Azure 专用认证、自定义请求头、原始 Gemini 协议或流式 Token 输出。选择手工模型 ID 只跳过目录查询，不冒充账号已验证。
- 服务商接收地址、协议、上限固定进入请求及导出来源；Key 只进入本机受限加密文件，不入任务、SQLite、导出或备份。更换接收方需重新填 Key；旧待确认请求失效。网络查询途中改配置时丢弃旧账户额度，不能把旧余额放到新账号下。
- DeepSeek 余额只使用官方接口返回；兼容中转站无统一余额协议，显示未知，不尝试猜测私有账单 URL。Codex/Hermes 仍共享同一 GPT 窗口，与 API 费用分开。Qoder 原生 Credits 与 Token 不可换算。
- 当前实查：Codex 官方窗口曾返回可用；Qoder 额度有间歇失败后成功的证据。手动刷新和缓存保留改进可用性，不承诺修好了供应商网络；登录、目录和余额成功均不能代替真实推理验收。
- TraeCode CLI 按新决定暂缓，未安装、未调用；不以 API 模型名称替代它的原生接入。

本次真实验证补充：Codex／Hermes 请求和回报均为 `gpt-6-luna`；Qoder 会话确认为 `qfmodel`、默认思考回报 `xhigh`，生成时底层模型未回报，不据展示名补造。Hermes 额度首次预检失败使连续目标暂停且未发送正文；后续官方查询恢复，通过正常手动重试使用原限额内第 3 步完成审阅。该证据证明暂停与恢复路径，不代表网络不会再次失败。Qoder 有固定 Skill 参考资料读取事件；不能因此宣称每个模型都完整遵循所有 Skill 文字，实际调用仍须看工具记录。额外循环、权限、换模型和购买额度均未开放。

## 2026-09-27 额度与持续协作适配（前一轮记录）

| 能力 | 已核对来源与本平台处理 | 不能外推的结论 |
| --- | --- | --- |
| Codex 额度与 Plan | 本机 App Server schema、account/read、account/rateLimits/read；套餐、多窗口、重置时间；原生 collaborationMode 请求字段与 requestUserInput 回调已适配 | 登录／额度查询不证明新 Plan 真实执行通过；回报缺失仍为未知。[官方协议](https://learn.chatgpt.com/docs/app-server) |
| Hermes 额度与 Goal | 官方无会话 usage --provider openai-codex --json 有真实返回；与 Codex 同组。平台不启用原生 Goal | 原生 Goal 每轮还会调用判断模型，官方并注明 ACP 未实现 /goal；不能叠加到平台步数之外。[用量](https://hermes-agent.nousresearch.com/docs/reference/cli-commands#hermes-usage)、[Goal](https://hermes-agent.nousresearch.com/docs/user-guide/features/goals) |
| Qoder CN 额度 | 固定 1.1.63 原生控制帧 get_usage_info，无用户正文，取得套餐与附加 Credits。运行级费用无可靠回报时仍为未知 | Credits 不等于 Token；套餐 0 不代表附加额度也为 0。[官方用量](https://docs.qoder.cn/en/cli/sdk/cost-usage) |
| Skill | 平台保留个人／项目／任务固定版本；主说明加载、参考资料按需只读，脚本及动态扩展标为不兼容 | 兼容 SKILL.md 不等于兼容各产品所有字段，allowed-tools 不授予平台权限。[规范](https://agentskills.io/specification)、[Claude 兼容说明](https://code.claude.com/docs/en/skills#using-skill-frontmatter-outside-claude-code) |
| TraeCode CLI 2.0 | 官方有 ACP；当前 Mac 未找到 traecli，未安装 | 官方目前限制为 TRAE 企业旗舰版客户；不能把 Trae Work 免费权益视为可用资格。[资格说明](https://docs.trae.cn/cli_about-trae-code-cli-2)、[ACP](https://docs.trae.cn/cli_agent-client-protocol) |

所有额度都是带查询时间的快照。三入口曾有真实查询返回，本轮后续 Codex/Hermes 查询失败保持未知，不据此宣称登录失效；不读取或导出认证内容。平台 Goal 自行记录累计步骤、范围和权限，不自动开启原生循环、重试、总结、换模型或购买额度。Hermes/Qoder Plan 当前为平台强制只读，不是原生模式验收。

<details>
<summary>2026-09-26 历史网络与接入记录（不是当前发布状态）</summary>

以下网络与接入补充均为当时的历史记录，不代表当前最新结论。

最新修复（2026-09-26 18:17）：失败路径已定位为本机系统 DNS 与 CLI 内置 HTTPDNS 缓存路径差异。固定安装包实证支持 `QODERCN_HTTPDNS=0`，现仅为平台专用进程设置，策略 v5；真实无正文检查确认 direct 路径的服务地址、账号、模型目录请求返回 200。未重新调用推理，仍不算真实接入完成。[官方网络说明](https://docs.qoder.cn/cli/network)介绍标准代理和 DNS 配置，但本次具体开关以校验过的 1.1.63 安装包及合成对照为依据，不外推新版；不自动继承全环境或关闭 TLS 校验。

18:57 后续真实复测：同一 direct DNS 路径的模型推理端点返回 HTTP 200；模型输出为“Qoder 问答完成。”，没有严格匹配验收要求的“Qoder 问答验收完成”，因此只证明推理通信已恢复，不计问答验收通过。无工具、真实输出；没有自动重试或换模型。详见项目 REVIEW。

最新验证补充（2026-09-26 16:46）：用户再次单独确认后，以相同 `qfmodel`／无工具正文重试一次，仍出现推理连接 TLS 建立前断开（`ECONNRESET`）。两次真实尝试均失败，未验证生成可用性；不因空会话和目录正常就认定推理网络可用，也不据此推定账号或余额问题。没有换模型、追加步骤或更改权限。

2026-09-26 最新接续：Qoder CN 1.1.63 专用登录、独立空会话及关闭通过，ACP 目录返回 14 项（含 Auto）。Qwen3.8-Flash 的机器标识为 `qfmodel`，该模型检查会话返回思考档位 `xhigh/low/medium/none`；不是从展示名称推测调用参数，也不意味着所有模型都具有同样档位。平台已实现并模拟验证 ACP 执行器、专用 MCP 工具桥及完整验收门槛，**仅开放验收专用流程，日常任务仍关闭**。15:31 经单独确认尝试一次真实无工具问答；会话模型核对通过，但推理请求 TLS 建立前连接断开（`ECONNRESET`），运行失败。不能将此错误解释为未登录、无权益或模型不支持；未自动重试，详见 REVIEW。

本轮接续已修复离线诊断启动，并验证固定 CLI 的实际工具表／强制工具拒绝和 MCP 受控写入；同时发现并修复空工具清单之外的 `@文件路径` 自动附件读取。注意：仅禁用原生工具不等于禁用全部本地读取；空清单和假模型回答均不能作为完整安全证据。策略升为 `qoder-controlled-v4`，与固定 CLI、系统和相关源码一起校验，过期证据不能开放任务。

内部后台缺口已取得版本限定证据：从固定安装包核对 `QODERCN_FEATURE_CODEBASE_BACKFLOW=0`、`QODER_FEATURE_WORKFLOWS_DISABLE=1`，合成启用的远端／组织配置和后续回调均不能覆盖；实际 CLI 受控工具四组离线用例再次通过。这不是公开稳定 API 承诺，不能外推到新版。官方 [Hooks 参考](https://docs.qoder.cn/cli/hooks-reference) 和 [配置参考](https://docs.qoder.cn/cli/settings-reference)只作为自定义 Hooks／统计配置参考，内部环境开关的依据是本机固定安装包及对照报告。新的本机证据匹配、登录与空会话等通过后，仅开放逐项确认验收；真实四步通过数仍为 0，日常调用和发布仍关闭。上述开关不代表完全禁止供应商状态／统计网络请求。详见 STATUS／REVIEW。

</details>

## 2026-09-26 接入补充（历史）

- 下一入口选 Qoder CN，不混用国际版账号／文档。新文档使用 `qodercn`，本轮官方发布清单实际提供 `qoderclicn` 1.1.63；兼容检查两种名称，但不凭名称信任程序。来源：[CN 安装](https://docs.qoder.cn/cli/installation)、[发布清单](https://static.qoder.com.cn/qoder-cli-cn/channels/manifest.json)。
- 真实握手确认 ACP v1，支持空会话创建入口；未登录时返回需要认证。仅有握手不证明工具隔离、模型目录或代码执行已通过。[ACP 会话规范](https://agentclientprotocol.com/protocol/v1/session-setup)。
- `--config-dir`、`--setting-sources`、`--tools`、`--strict-mcp-config`、`--reasoning-effort`、`--thinking` 均出现在实际 CLI 帮助中；具体组合的安全效果和思考设置仍需登录后验证。不能把 Codex 的模型／强度目录移植过来。
- 学生权益必须核实是否覆盖 CN CLI，不自动兑换或购买；本轮按批准仅安装，无真实模型调用。实际进度以 STATUS 为准。下面“本轮只查公开资料”描述的是 2026-09-25 调研，不代表这次没有安装。

调研日期：2026-09-25。用途：连接路线选择，不是新增连接的验收报告。

本轮只查公开文档、源码说明和协议注册表，没有安装软件、读取密钥、修改认证或调用模型。覆盖主要编码 Agent、部分云端工作 Agent、模型供应商及聚合服务；不宣称穷尽市场。文档确认有入口 ≠ 当前账号可用 ≠ 本机版本兼容 ≠ 已满足本平台安全要求。

## 1. 核心结论

- 不必为每个品牌重做工作台。建议保留统一任务与成果层，接入层分别支持 ACP、产品专用 SDK/服务协议、云端任务 API、模型 API。
- ACP 是调度完整 Agent 的候选公共协议，但权限、模型和会话扩展仍因产品而异，不能写一个适配器后全部宣称可用。
- MCP 通常让 Agent 调用外部工具，不等于平台可以反向启动那个 Agent；个别产品另有 MCP server 模式，须明确方向和工具契约。
- 模型 API 通常不包含完整文件执行环境。平台要负责工具循环、文件授权、审批、停止、验证和成果保存；不能把“能回答”当作“能开发”。
- 新发现：TraeCode CLI 已有官方 ACP；WorkBuddy 已有第三方 Open API，但需要应用注册审核。不能沿用旧的“没有开放入口”结论。
- 接入与商用需分别核对代码许可、服务条款、账号权益、地区与数据处理规则。本调研不是商业授权或法律意见。

协议参考：[ACP 官方注册表](https://agentclientprotocol.com/get-started/registry)、[Cursor 对 ACP/MCP 的区别说明](https://prod.cursor.com/docs/cli/mcp)。

## 2. 编码 Agent：有正式入口的主要产品

下面命令只是入口识别说明，不是已在本机执行过的命令。安装、登录、任务执行应分别授权。统一默认禁止 yolo、跳过批准和自动加载个人工具。

| 产品 | 已查到的官方接入方式 | 账号/配置要求与关键限制 | 官方来源 |
|---|---|---|---|
| Codex | App Server，支持专属会话、事件、批准；另有 SDK | 按官方认证方式；保留既有适配，不改成非官方订阅转发 | [App Server](https://learn.chatgpt.com/docs/app-server) |
| Hermes | `hermes acp`；另有 TUI gateway 与 HTTP/SSE API server | 使用配置的供应商；HTTP 兼容不代表只是模型代理，可能带完整工具能力 | [程序集成](https://hermes-agent.nousresearch.com/docs/developer-guide/programmatic-integration) |
| Qoder | 原生 ACP，`qoder --acp` | CLI 登录或个人访问令牌；国内/国际账号、学生权益另核对；不能用 bypass 模式代替审批 | [ACP](https://docs.qoder.com/cli/acp) |
| Kimi Code | 原生 ACP，`kimi acp` | CLI 认证；文档列出模型/思考配置、会话管理、客户端文件和终端能力，仍须验证回退行为 | [ACP](https://moonshotai.github.io/kimi-code/en/reference/kimi-acp) |
| TraeCode CLI | `traecli acp serve`，亦有非交互 exec、app-server 等 | 账号或 PAT；支持命名配置、模型及 reasoning effort；不能推定 Trae Work 免费权益覆盖 CLI | [ACP](https://docs.trae.cn/cli_agent-client-protocol)、[CLI 2.0](https://docs.trae.cn/cli_get-started-with-trae-code-cli-2) |
| Claude Code / Claude Agent SDK | 官方 Python/TypeScript SDK；CLI 非交互执行与结构化输出 | 第三方产品未经 Anthropic 预先批准不能提供 claude.ai 登录或额度；本平台优先按 API 认证设计 | [SDK](https://code.claude.com/docs/en/agent-sdk/overview)、[非交互](https://code.claude.com/docs/en/headless) |
| Gemini CLI | `gemini --acp`；headless JSON/流事件 | Google 登录、Gemini API key 或 Vertex 身份；网页版 Pro 不证明 CLI/API 可用，地区规则不能绕过 | [ACP](https://geminicli.com/docs/cli/acp-mode/)、[认证](https://geminicli.com/docs/get-started/authentication/) |
| Cursor | `agent acp`；非交互 CLI；另有云 Agent API | CLI 登录/令牌；处理权限请求与专有阻塞方法；注意继承用户/项目 MCP 和规则 | [ACP](https://prod.cursor.com/docs/cli/acp)、[云 API](https://prod.cursor.com/docs/cloud-agent/api/endpoints) |
| GitHub Copilot CLI | `copilot --acp --stdio`；官方 Copilot SDK | ACP 为预览；支持 GitHub 身份或 BYOK。工具过滤/初始思考强度由服务器启动参数设置，不能假设 session/new 能修改 | [ACP](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server)、[SDK](https://docs.github.com/en/copilot/how-tos/copilot-sdk/setup/local-cli) |
| CodeBuddy Code | `codebuddy --acp` | CLI 认证/API key，国内与海外环境需区分；不是 WorkBuddy 桌面应用本身 | [ACP](https://www.codebuddy.cn/docs/cli/acp) |
| OpenCode | `opencode acp`；SDK 与 HTTP 服务 | 多供应商认证；SDK v1/v2 形态不同，适配前锁定版本；不建议整体替换本平台核心 | [ACP](https://opencode.ai/v2/docs/cli/acp/)、[SDK](https://opencode.ai/v2/docs/build/sdk) |
| Qwen Code | ACP、SDK/serve | 当前认证文档提供百炼计划/API key、第三方及自定义供应商；不要继续宣传已停用的 OAuth 免费入口 | [serve/SDK](https://qwenlm.github.io/qwen-code-docs/en/users/qwen-serve/)、[认证](https://qwenlm.github.io/qwen-code-docs/en/users/configuration/auth/) |
| Cline | 官方 `@cline/sdk`，ClineCore 会话、事件、批准；ACP 注册表亦有条目 | 完整 harness 带文件/Shell/Web 工具；自定义 Agent 与完整 ClineCore 权限边界不同 | [SDK](https://docs.cline.bot/sdk/clinecore) |
| Kilo | 官方 CLI `kilo acp` | 与其编辑器插件版本区分；认证供应商和工具配置单独验证 | [CLI](https://kilo.ai/docs/code-with-ai/platforms/cli) |
| MiniMax Code | `mcode acp`、`mcode exec` | MiniMax 账号/Token Plan 或 BYOK；地区、安装目录与用户配置目录要区分 | [官方仓库](https://github.com/MiniMax-AI/minimax-code) |
| Factory Droid | `droid exec --output-format acp` | 登录或 Factory API key；须检查 Skill/MCP/自动批准继承项 | [官方集成](https://docs.factory.ai/ide-integrations) |
| Amp | 官方 TS/Python SDK，流式执行 | Amp 登录/API key；模式可能决定模型，不能强加任意模型下拉框；ACP 社区包装不等于官方原生 | [SDK](https://ampcode.com/docs/sdk) |
| Goose | 官方介绍列有 ACP server/client、CLI/API | 模型供应商另行认证；工具与扩展仍需受控 | [官方项目](https://block.github.io/goose/) |
| Aider | `--message` 非交互 CLI | 可禁用自动提交；Python 内部接口不承诺稳定。细粒度事件/批准需更多适配 | [脚本使用](https://aider.chat/docs/scripting.html) |
| OpenHands | Python SDK、TypeScript 客户端、REST/WebSocket Agent Server | 本地或隔离工作区，模型认证独立；适合借鉴工作区和事件架构，不能据此默认安装容器 | [SDK 官方仓库](https://github.com/OpenHands/software-agent-sdk) |

补充候选：Auggie、JetBrains Junie、Google Antigravity、Mistral Vibe、Grok Build 等已出现在 [ACP 官方注册表](https://agentclientprotocol.com/get-started/registry)。本轮只确认注册信息，未逐一深查套餐、协议权限与稳定性，不排进“已完成适配”列表。注册表内可能同时存在官方程序和社区包装，应记录发布者、包来源和版本。

### ZCode 的特殊情况

[官方仓库](https://github.com/zai-org/ZCode)公开桌面、Web、后端及 Agent CLI 源码，提供本地 CLI/Web 启动以及 HTTP/WebSocket 认证设置。可以评估专用后端/CLI 适配，但本轮未确认一份等价于 Qoder/Kimi 的官方原生 ACP 契约；第三方 zcode-acp 包装不能直接作为安全接入凭证。

源码最新版本与本机安装包可能不同。平台既有接入报告中的本机依赖/配置阻碍，不能用上游开源或 README 更新代替解决。本轮不安装、不修复本机 ZCode，也未证明真实任务能执行。

### 尚不能直接归类的产品

- Trae Work、TRAE IDE、TraeCode CLI：应作为相关但不同入口记录。上表证据属于 CLI，不能宣布 Windows 上的 Trae Work 已接通。
- Windsurf/Cascade：本轮看到企业管理/分析 API 与 Hooks 文档，未确认可作为本平台完整任务执行器的正式外部协议。不能把统计 API 当成 Agent 执行 API。参考：[API 简介](https://docs.windsurf.com/windsurf/accounts/api-reference/introduction)、[Hooks](https://docs.windsurf.com/windsurf/cascade/hooks)。
- 只有网页聊天或桌面 UI 的产品：不将抓取 Cookie、模拟点击和复制答案作为正式接入方案。没有找到公开入口只表示本轮未确认，不表示永远不能接。

## 3. 云端 Agent 与工作平台

| 产品 | 入口与认证 | 对本平台的意义/限制 | 来源 |
|---|---|---|---|
| WorkBuddy | OAuth 2.1 + Open API；本地助理消息、云端任务、ACP 通道及产物 | 需要开发者应用注册、配置回调和权限并通过审核。不是填个人 API key 即完成；云端任务不能等同本地受控副本 | [Open API](https://open.workbuddy.cn/docs/openapi)、[应用审核](https://open.workbuddy.cn/docs/third-party-app) |
| Cursor 云 Agent | 云任务 REST API、模型查询 | 与本地 ACP 是两条路线；仓库、运行环境、费用与成果回传要单独设计 | [API](https://prod.cursor.com/docs/cloud-agent/api/endpoints) |
| Devin | 会话 API，服务身份/令牌与组织权限 | 更适合远程任务；不优先引入当前仅 Mac 的执行路径 | [认证](https://docs.devin.ai/es/api-reference/authentication) |
| Manus | 官方 v2 任务 API；Open App、消息及产物工作流 | 任务由云端执行；API 任务与网页手工任务的事件范围不能混为一谈 | [v2](https://open.manus.ai/docs/v2/introduction)、[Open App](https://open.manus.ai/docs/v2/open-app) |
| 扣子/Coze | 官方 API 和 JS/Java SDK | 更适合作为已发布智能体/工作流服务接入；不是接管本地 IDE | [官方 JS SDK](https://github.com/coze-dev/coze-js) |

Dify 等工作流平台列为后续服务型连接研究；本轮没有完成其当前 API 版本和权限核验，不列为已确认可执行入口。

## 4. 模型 API 与聚合服务

所有下列条目只表示官方接口存在；本轮没有测试账号、余额、地区或调用。建议优先实现四个协议族：OpenAI Chat Completions、OpenAI Responses、Anthropic Messages、Gemini 原生。兼容接口必须逐功能核验，不能把更换 base URL 当成完整兼容。

| 服务 | 主要路线 | 认证与适配注意 | 官方来源 |
|---|---|---|---|
| OpenAI | Responses；另有 Chat 等接口 | API key，API 账务不要等同 ChatGPT 订阅；保留工具调用和事件结构 | [API 文档](https://developers.openai.com/api/docs) |
| Anthropic Claude | Messages API | API key/正式云平台身份；工具回合、思考块按原协议处理 | [API](https://platform.claude.com/docs/en/api/overview) |
| Google Gemini | 原生 Gemini API；OpenAI 兼容层 | API key；兼容层不覆盖所有高级功能，网页会员权益不能推定 API 权益 | [兼容层](https://ai.google.dev/gemini-api/docs/openai) |
| DeepSeek | 官方 OpenAI/Anthropic 兼容；另有 Responses 文档 | 独立 API key；三种协议按实际端点与模型验证 | [入口](https://api-docs.deepseek.com/guides/harness)、[Responses](https://api-docs.deepseek.com/guides/responses_api/) |
| Kimi/Moonshot | OpenAI 兼容 API；Kimi Code 服务另分 | API key；不能混用聊天网页、Code 服务及开放平台额度 | [Kimi Code 供应商说明](https://www.kimi.com/code/docs/en/kimi-code-cli/configuration/providers)、[开放平台](https://platform.kimi.com/docs/get-api-key) |
| 智谱/GLM/Z.AI | OpenAI 兼容及官方 SDK | API key；国内外平台和 Coding Plan 专用端点分别配置，不能认定通用额度互通 | [Z.AI](https://docs.z.ai/guides/overview/quick-start) |
| 通义千问/百炼 | DashScope 原生与 OpenAI 兼容 | API key；地域、工作空间、Coding/Token Plan 与标准 API 分开 | [兼容文档](https://help.aliyun.com/zh/model-studio/compatibility-of-openai-with-dashscope) |
| 豆包/火山方舟 | 方舟数据 API，含 Chat/Responses 路线 | API key；Coding Plan 与数据 API 地址不同，豆包学生会员不作 API 额度凭证 | [地址与认证](https://docs.volcengine.com/docs/ark/base-url-and-authentication?lang=zh) |
| MiniMax | OpenAI 兼容、Anthropic 兼容 | API key；区域与计划分别确认，思考参数和工具历史有模型差异 | [OpenAI 兼容](https://platform.minimax.io/docs/api-reference/text-openai-api) |
| xAI/Grok | Responses、Chat 等 | API key；内置工具、响应存储和普通兼容调用区别处理 | [API](https://docs.x.ai/developers/rest-api-reference/inference/responses) |
| Mistral | 官方 API/SDK | 控制台 API 认证；工具与模型能力逐项核对 | [文档](https://docs.mistral.ai/) |
| 硅基流动 | OpenAI 兼容 | 自己的 API key/余额；模型是否支持工具不能只看模型能否聊天 | [快速开始](https://docs.siliconflow.cn/docs/userguide/quickstart) |
| OpenRouter | 聚合 API、OpenAI 风格接口 | OpenRouter key；路由、供应商、数据政策与用量需记录，不能静默换供应商 | [API](https://openrouter.ai/docs/api_reference/overview) |
| Groq | OpenAI 兼容 | Groq key；不支持的参数不能原样强塞 | [兼容文档](https://console.groq.com/docs/openai) |
| Together AI | OpenAI 兼容推理 | Together key；模型目录与能力由服务端决定 | [兼容文档](https://docs.together.ai/docs/inference/openai-compatibility) |
| Fireworks AI | OpenAI 兼容推理 | Fireworks key；部署/模型标识与通用模型名称区分 | [兼容文档](https://docs.fireworks.ai/tools-sdks/openai-compatibility) |
| Azure OpenAI | Azure 资源端点、OpenAI SDK 路线 | Key 或 Entra 身份；部署名/资源与地区单独记录 | [端点切换](https://learn.microsoft.com/en-us/azure/foundry-classic/openai/how-to/switching-endpoints) |
| Amazon Bedrock | Converse/ConverseStream、InvokeModel | AWS 身份、区域与模型授权；不是仅替换一个 OpenAI base URL | [Converse](https://docs.aws.amazon.com/bedrock/latest/userguide/conversation-inference.html) |
| Ollama | 本地原生 API 与部分 OpenAI 兼容；另有云服务 | 本地服务与云账号分开；本地兼容入口不靠占位 key 提供认证，不应暴露公网 | [兼容文档](https://docs.ollama.com/api/openai-compatibility) |
| LM Studio | 本地服务、OpenAI 兼容端点 | 模型下载、内存与工具能力另验；本地推理不等于无需资源成本 | [兼容端点](https://lmstudio.ai/docs/developer/openai-compat) |

Vertex AI、腾讯混元、百度千帆、讯飞星火、商汤/阶跃/其他厂商及更多聚合站尚未逐项深查，不应在页面伪装为已支持。新增条目按同一准入标准扩充。

### 中转站/用户自定义 API

技术上可预留，但用户尚未提供具体站点，因此无法判断其真实上游、授权、隐私或稳定性。不是所有声称“OpenAI 兼容”的站点都支持 Responses、工具调用或思考内容。

建议配置：显示名称、服务商、协议、完整端点、服务端密钥引用、模型标识、支持的思考设置、预算/额度组、数据披露说明。模型名只能视为服务商声明，不能证明背后确为同名官方模型。

准入检查：TLS、重定向与密钥转发、内网/元数据地址访问风险、认证错误、流解析、工具参数、模型/思考能力、用量字段、429/超时、停止结果。远程地址和明确授权的本地推理地址分别处理。不得自动回退到另一供应商或更贵模型。

安全默认：不把 key 放入前端、聊天、日志、导出或普通备份；不可从第三方网页会员 Cookie 提取凭据；不使用来源不明共享账户。涉及商业用途前再核对服务条款和数据合规。

## 5. 接入原则与后续路线

### 建议顺序

1. 保持 Codex/Hermes 稳定。通用连接层优先抽取生命周期、能力声明与权限处理，不强迫所有 Agent 使用同一协议。
2. 先完成现有三入口在新版 Plan／Goal／Skill 下的真实验收；TraeCode 资格单独核实，不成为其他功能的发布前提。Kimi 保留后续候选，不同时接多种消耗额度。
3. ZCode 继续保留，但不要让它的本机打包/配置缺口阻塞全部扩展；不临时引入默认自动批准的社区桥接器。
4. API 独立一条路线：优先用户已有 DeepSeek key，其次受限自定义 OpenAI 兼容入口；之后扩展 Anthropic/Gemini 原生协议。此处是建议，不收集 key、不发起调用。
5. WorkBuddy 做应用审核和回调部署可行性评估；Cursor、Copilot、Gemini CLI 按用户账号权益选；Claude 按 SDK/API 认证而非擅用消费者订阅接入。
6. 远程云 Agent、Windows Worker、多用户各自系统凭据另立阶段。网页里新建账号不等于拥有对应用户电脑上的 Agent。

### 每种连接必须过的关口

- 来源/安装：明确产品、发布者、版本、协议及本机运行位置；不把桌面图标存在当成 CLI 已安装。
- 认证：只显示认证是否可用及必要操作，不泄漏 token；订阅、API、云任务分别归账。
- 模型：有来源的候选列表；记录请求模型与实际报告模型。没有实际报告则标未知，不以回声冒充核验。
- 思考：按“连接 × 模型”显示能力；等级、预算 token、开关等不是同一字段，不把别家 high/max 直接映射过去。
- 权限：明确文件读写、Shell、联网、插件、MCP、Skills、Hooks 的禁用/继承；权限请求并不等于 OS 隔离。无法落实文件边界时不开代码执行。
- 生命周期：流式事件、批准、停止、实际结束、异常与状态待核实；断开连接不等于供应商停止计费。
- 验收：无模型检查、真实文本、真实工具修改分别记录；真实调用每批预览并确认，不自动重试。

### 面向普通用户的连接向导

“选择产品 → 检测安装 → 在官方页面登录/安全录入自己的 API key → 检查模型与权限 → 命名并授权项目 → 自愿确认小样本测试”。每一步显示失败原因与可执行的下一步。

将来生成给其他 Agent 的引导提示词/Skill，应消费平台的结构化检查结果和一次性、限项目授权；只能协助安装/配置已支持适配器，不能代替登录、索取聊天中的 key、永久放宽权限或把未知能力标成通过。Skill 是引导层，不是连接协议本身。

## 6. 初次调研边界（2026-09-25）

已完成公开入口与接入路线调研，并记录主要产品/服务和官方来源。没有新接通任何 Agent/API，没有验证新增产品的本机模型、权限、停止或任务成果。页面“已连接/已验证”状态不应因本文件改变。
