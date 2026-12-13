# 同舟分平台准备包 · C38／0.3.0-preview.38 私人候选版

Mac M 系列、Mac Intel 与 Windows x64 分开下载。[C38 私人发行页](https://github.com/xianxiamanyou-design/tongzhou-workbench/releases/tag/v0.3.0-preview.38)的三个包已独立核对，五资产远端大小与 SHA 一致；旧包全部保留。本人原 Mac 日常入口已更新 C38，准确旧连接迁移、停服备份与恢复、正常启停及完整重开通过。Codex、Hermes、Qoder 各一次真实文稿与下载通过；ZCode 登录有效，但官方 `no_plan`，仍不可执行。本人 Windows／Intel、本包首次完整安装及真实双机仍待验。[C38 准确范围](C38-PACKAGES.md)

继续使用原 `启动协作台.app` 和 `http://127.0.0.1:4317`，原账号与成果保留，重新登录一次。各自安装默认使用各自本机资料，不会自动连接正式云端；备案结果、网站实际内容范围与正式 HTTPS 仍待确认。

## 选择下载包

| 电脑类型 | 完整准备包 | 要求 | 启动文件 |
|---|---|---|---|
| Mac · Apple 芯片（M 系列） | [下载 Mac M 系列包](https://github.com/xianxiamanyou-design/tongzhou-workbench/releases/download/v0.3.0-preview.38/Tongzhou-0.3.0-preview.38-darwin-arm64-c890fb7b3ac4.zip) | macOS 13.5 或更新 | **同舟准备与启动.app** |
| Mac · Intel 芯片 | [下载 Mac Intel 包](https://github.com/xianxiamanyou-design/tongzhou-workbench/releases/download/v0.3.0-preview.38/Tongzhou-0.3.0-preview.38-darwin-x64-c890fb7b3ac4.zip) | macOS 13.5 或更新 | **同舟准备与启动.app** |
| Windows · x64 | [下载 Windows x64 候选包](https://github.com/xianxiamanyou-design/tongzhou-workbench/releases/download/v0.3.0-preview.38/Tongzhou-0.3.0-preview.38-win32-x64-c890fb7b3ac4.zip) | Windows 10 2004 或更新／Windows 11 x64，系统 .NET Framework 4.8 | **开始使用-Windows.cmd** |

Mac 在苹果菜单“关于本机”查看“芯片”或“处理器”，Apple M 系列与 Intel 分开选择。Windows 在“设置 → 系统 → 关于”查看“系统类型”，需为 x64；Windows ARM/32 位暂不支持。`darwin-arm64`、`darwin-x64`、`win32-x64` 是三个包的文件名标记。

Mac 的整体要求按固定 Node 24.16.0 官方二进制的最低系统 **13.5** 计算，见 [Node 官方平台要求](https://github.com/nodejs/node/blob/v24.16.0/BUILDING.md#platform-list)。准备窗口自身的编译目标 13.0 不能代替完整运行环境要求。

GitHub“Code → Download ZIP”是开发源码。第一次试用请选择上表准备包，也可在发行页底部 Assets 下载。本机同样五份文件在项目外层 `交付文件/2026-10-12/同舟-0.3.0-preview.38-候选/`；包哈希见 `SHA256SUMS.txt`，按系统的实际验证边界见 [STATUS](STATUS.md) 与 [Windows 记录](WINDOWS-VALIDATION.md)。

## Windows 第一次打开

1. 下载 Windows 0.3.0-preview.38 候选完整包，右键 ZIP 选择“全部提取”，另建文件夹解压，例如 `D:\我的软件\同舟-C38` 或 `E:\AI 工具\同舟-C38`，旧目录保留。可带中文和空格，不要求 Product Creation 名字，也不要求 C 盘；不要只拖出启动文件或单独替换 CMD。
2. 打开完整解压的文件夹，双击 **开始使用-Windows.cmd**，等待中文准备窗口出现，点击 **准备并启动**。首次需要网络，窗口显示当前步骤和失败原因。
3. 等待浏览器打开网页，使用启动窗口显示的初始化凭证创建自己的账号。以后继续用同一用户名和密码，不需要每次建号。

窗口由 Windows 系统 .NET Framework 4.8 组件编译生成。开始写入前先用固定系统只读命令检查私有存储和 NTFS 权限；不运行 `.ps1`、不修改执行策略。缺少组件、路径不适合或组织策略拦截时会停止，不自动安装组件或绕过防护。

历史 Windows 0.2.0-preview.2 修复 AppData 父目录中额外只读授权被误拒绝的问题。无需删除 `CodexSandboxUsers` 或修改 AppData 权限；同舟自己的子目录仍须严格私有，检查通过才编译。CMD 使用 ASCII/CRLF，审计失败保留 `TZ_AUDIT` 原因与 `TZ_SETUP` 诊断码；中文操作说明在准备窗口显示。

历史 Windows 0.2.0-preview.3 已修复 PowerShell 7 经 Node/CMD 启动 5.1 子进程的模块路径继承，只设置检查子进程使用自己的内置模块；不卸载 PowerShell、不修改全局环境。已有版本在新窗口明确选择 **准备此包并切换**，保留旧目录和数据。

接入自己的 Agent，优先使用下方“统一提示词接入”。旧原生设备登记入口仍可生成 5 分钟票；它与新入口的 15 分钟外部协作授权不同。`TZ_CONNECT_STORAGE` 表示旧设备流程在读票前的目录预检失败，`TZ_CONNECT_LOCAL` 表示尚未发送申请的本机准备失败。保留已有记录，结果不明先查状态，不删除身份或重新申请。

不要放在磁盘根目录、网络共享盘或链接／重解析目录；过长路径和不符合私有权限的存储会被拒绝。

**Windows 当前验证范围：**C38 包、源码、清单与摘要核对完成；本人 Windows 10／11 安装、网页启动、退出重开、当前完整系统回归、真实 Codex 及双机 Agent 交付未完成。旧 Server 2022 评估虚拟机和旧版 CI 不代替 C38 本人真机验收。[准确记录](WINDOWS-VALIDATION.md)。

## Mac 第一次打开

1. 按“关于本机”的芯片选择 Mac M 系列或 Intel 包，完整解压到自选本机文件夹；保留包内所有文件。
2. 双击 **同舟准备与启动.app**。按 macOS 的首次打开提示操作，再点击 **准备并启动**，等待中文窗口完成准备。
3. 浏览器打开后，使用窗口初始化凭证创建自己的账号。已有旧账号时先按下方“旧版导入”迁移数据，再使用原账号登录。

准备包已有启动程序，普通用户无需安装 Apple 开发工具。此预览应用尚未做 Apple 开发者签名及公证，下载后可能需要系统首次打开确认；若 macOS 隔离应用位置，窗口会让本人选择完整解压包目录，不绕过系统保护。若系统仍拦截，请保留提示文字核查，不关闭系统保护。

已有 Mac 日常服务时，日常模式默认使用 4317。独立试用 C38 可在新窗口选择 **独立试用新版…**，选择另一文件夹，使用独立目录、端口和登录范围；正式迁移先保存、备份并从原窗口正常停服。本人当前 C38 日常入口继续使用原账号和迁移后的资料。

接入失败时，原准备窗口或本人 Agent 应报告固定的 `stage`、`diagnosticCode`、`childStarted` 和 `exitCode` 及安全提示，不贴票或凭据。`childStarted` 只表示接入子进程是否实际启动；预检失败不能证明没有旧身份。先只读查看接入状态，待核实结果不重新申请。

## 自动准备与日常使用

系统隐藏扩展名时，启动入口可能显示为“同舟准备与启动”或“开始使用-Windows”；按上方系统对应名称打开即可。

按钮下载固定官方 Node.js 24.16.0 并校验 SHA-256，为本版本安装锁定依赖、构建网页。它不修改系统 PATH，不要求手动 npm 命令、管理员权限或全局 Node。失败显示原因，保留现场，不自动重复执行。它不安装 Codex/Hermes、不登录 Agent，也不启动模型任务。

网页在本机 `http://127.0.0.1:4317` 打开。使用时保留启动窗口，结束点“停止服务”或关闭窗口，程序正常保存并关闭数据库。另一窗口启动的服务须到原窗口停止。

### 推荐：统一提示词接入（C35 起），在 Agent 对话中协作

1. 在已登录同舟网页打开“我的 AI → 添加 Agent”。
2. 选择允许的项目和操作，点击“授权并复制接入提示词”；首次领取有效 15 分钟。
3. 把提示词交给自己的 Agent。具备本机工具的 Agent 按说明核对来源、准备私有身份、登记并检查；新入口无需往返输入 8 位码。
4. 回同舟查看所属电脑、权限和结果。可以读取获准资料、领取明确交付的文稿任务、提交草稿；成果仍需本人查看和采纳。

这条入口不自动启动后台 Agent，也不证明同舟已能从 Mac 调用 Windows 的 Codex。只有桌面版、不具备本机工具的聊天客户端不能仅凭提示词配置电脑；厂商登录和系统信任要求本人完成。原生主动调用继续走单独的设备、固定执行程序、许可及真实验收链。详情见 [统一接入说明](AGENT-GATEWAY.md)。

### 兼容：原生设备登记与旧版自动接续

以下保留旧设备流程，首次设备信任核对与上方外部协作授权是两类入口。手动在准备窗口接入：

1. 保持准备窗口打开，在网页“我的 AI → 添加连接”选择产品和昵称，生成并下载接入票 JSON。
2. 回准备窗口点击 **选择接入票并登记**，选择下载文件。窗口核对当前准确版本、固定 Node 和完整执行依赖后申请身份，不要求全局 npm、不寻找 AppData 源码。
3. 窗口显示 8 位设备码后，本人回网页“我的设备”核对并确认；随后点击窗口 **网页确认后完成登记**，刷新网页连接列表。

服务仍认可未确认票时，**查看接入状态**可恢复原 8 位码；停止并重开本机服务会使未确认票失效。此时保留原身份，目前需维护者本人在准确的已准备版本和设备目录交互核实恢复，再生成新票；窗口尚无恢复按钮，不能删身份重试，也不要套用旧源码 npm 命令。

失败时先点 **查看接入状态**，保留窗口显示的固定诊断码、中文提示及退出码。结果不明不重复申请、不删除身份；检测到旧身份时先在原设备与网页核实。接入票仅复制到本人私有暂存，不显示正文或进入版本源码。提示词和 Skill 可让有本机工具的本人 Agent 完成定位、状态查询与登记；第一次人类设备核对仍保留。

**推荐：把接入提示词或 Skill 交给本人 Agent。** 网页“复制给 Agent 的接入提示词”与下载的 `SKILL.md` 绑定所选 Agent、目标系统与准确服务来源，不含接入票。Agent 先定位系统当前账号的既有同舟安装，按当前版本指针核对发行清单、源码、固定 Node 与完整依赖，再通过受控入口先查状态、单次申请；无需用户寻找 Product Creation、AppData 或私有源码文件夹。Windows 从系统 KnownFolder 取目录，不假定 C 盘；下载和解压仍可在 D/E 盘。源码方式只检查 Agent 已打开或本人明确提供的目录，不搜索磁盘。旧包、旧流程和原日常入口保留，不自动切换正式服务。

先让 Agent 完成环境定位和状态检查，再生成 5 分钟接入票并提供准确文件路径。第一次 8 位码仍由本人在网页“我的设备”核对；Agent 在有界等待内查到同一服务来源、Agent、准确安装版本和设备身份均符合登记条件后，自动完成同一连接登记，无需本人第二次回复“网页已确认”或再点完成按钮。等待超时、来源／版本不匹配、旧未绑定意图、撤销或结果不明时保留记录并停止自动登记，先查状态，不重复 `join`。工具不足或发行来源无法核实则回到原准备窗口。网页服务环境可能与 Agent 的电脑不同，不能用浏览器地址或云端系统猜测本机安装；跨设备须可达的 HTTPS 和准确受信证书，不要求先买域名，也不跳过证书验证。

失败报告须说明准确阶段、固定 `TZ_CONNECT` 诊断码、安全中文提示及退出码。`confirmed` 只表示网页身份确认，`registered` 才表示连接登记完成；状态未知、旧身份、撤销或超时均保留记录并先查状态，不重复 `join`、猜设备码、删除身份或替人填写恢复确认。提示词／Skill 是对已有工具的操作说明，不是新安装器或自动授权协议；没有终端工具的聊天 Agent 不能据此自行操作电脑。

登记只关联设备与所选 Agent，连接保持停用、待检查；不安装 CLI、登录 Agent、调用模型或授予执行许可。桌面版登录不代表 CLI 已安装；安装、登录、真实调用与 Windows 验收仍另行确认。旧源码开发方式的 npm 命令另见 README，不用于完整准备包的新手接入。

**本人 Mac 日常：**原 `启动协作台.app` 和 `http://127.0.0.1:4317` 已切到 C38；三家真实文稿、正常停止／重开和固定成果下载通过，原账号与项目保留，需重新登录。ZCode 登录有效但官方 no_plan，仍不能执行；原 C35 程序、配套备份和成果保留。

**云端与跨机范围：**新阿里云 C35 私有环境已完成三合成账号 HTTPS、好友与权限、中文 TXT、人工准确成果交付、备份恢复及 Mac 严格 TLS 接口检查。公网、正式域名浏览器、本人 Windows 和真实双机 Agent 仍待验；测试服务已停止。C21 腾讯云旧版双机社交流程属于历史证据。各自安装默认是各自资料，须登录同一可访问服务才能互通。[新阿里云准备](ALIYUN-PREPARATION.md)、[旧云端记录](CLOUD-DEPLOYMENT.md)。

### 旧原生设备流程的后续设计（与统一外部协作入口区分）

本版已实现首次网页核对后的自动接续。以下设计进一步把登记确认前移，仍未实现；它与首次设备信任核对是不同阶段。

目标是本人先在网页一次性批准“在这台已配对电脑登记指定 Agent”，随后只需把提示词交给 Agent；Agent 自动核对安装、领取准确登记意图、登记并返回结果，中间无需人再传设备码或点击完成。意图须绑定账号、既有设备、Agent、昵称、准确服务来源和受控版本，短时有效、重复领取返回同一结果；连接仍保持停用，具体任务另行授权。提示词只携带非秘密意图标识，设备凭据留在本机。

**这是下一期设计，当前没有实现预授权登记意图。** 新电脑首次配对继续使用本人设备核对，直到完成可信准备窗口的本机身份证明及前置所有者确认。域名和受信 HTTPS 能减少访问配置，但不会自动完成 Agent 登录或证明新电脑身份；不让 Agent 代填现有核对接口来宣称全自动。

## 数据位置与旧版导入

下载/解压路径可以自选。私有程序、数据、备份默认位置：

| 系统 | 私有目录 |
|---|---|
| Mac | `~/Library/Application Support/Tongzhou/workbench` |
| Windows | `%LOCALAPPDATA%\Tongzhou\workbench` |

这是系统当前账号的私有目录，没有写死 `C:\...`。下载在 D/E 盘仍可使用；系统重定向 LocalAppData 后也按系统返回位置处理。Windows 私有存储需本地 NTFS；共享盘、重解析点或过长路径会提示停止，不降低保护。

已有源码安装时，在新窗口选择“导入旧版数据”/“迁移旧版”，明确选择旧项目的 `.local` **数据目录**，先从旧窗口正常停止服务。原源码、原数据保持原样，不选整个源码目录，也不删除旧 `.local`。

便携导入、换机或备份恢复保留账号、项目、聊天、历史运行、成果和导出，同时按恢复政策撤销登录会话、设备许可和外部凭据，需重新登录及检查。API Key 不随业务备份迁移；厂商登录由产品保管。正常同机升级仅在原安装、机器绑定及准确执行政策都能核实时延续兼容连接；不能把备份恢复或缺少机器绑定的旧安装当成普通升级。[兼容规则](AGENT-GATEWAY.md)

## 更新与回退

新包有明确版本、平台和源码摘要，旧包不覆盖。新程序、依赖与网页进入独立目录。停服备份当前数据，恢复到新副本，由新程序独立检查数据库和历史成果，通过后才原子切换当前版本指针。

准备或数据检查失败，旧程序、旧指针和旧数据保留，失败副本留待核实。版本历史只展示确实启用过的记录。

从“版本历史与回退”选择准确启用点。回退先保存当前新版数据，再把所选旧版保存的数据恢复到另一份副本，由匹配旧程序检查。旧程序不会读取新版数据库。新版期间的工作留在新版目录及备份中，不自动合并到旧版；也可从历史明确选回那个新版数据点。

回退成功后，本窗口按钮变为“启动当前版本”。再次打开不同版本包时，默认继续当前版本，准备并切换需本人在窗口明确选择；已用过的历史版本须从历史选择准确数据点。本版不提供删除旧程序/数据的清理按钮。

文件哈希用于完整性核对，不代表发行者数字签名；从可信渠道取得完整包。安装包不等于跨机同步或公网部署。

## 维护者迭代

- 每次改动形成独立源码摘要，正式迭代递增版本。未验收环境继续标明，不补写通过。
- 发布前类型检查、构建、相关用例及完整回归；Mac 两架构编译和 Windows 原生编译、路径、退出重开分开记录。
- 正式切换前保留所有未提交工作，停服备份、新目录恢复核验，重检受影响原生执行保护。本轮构建不切换当前正式服务。
- 包内排除账号、接入票、Key、许可、数据库及本机真实验收证明。

维护者打包命令（普通用户无需执行）：

```sh
zsh scripts/distribution/build-mac-launcher.zsh .local/distribution-validation/mac-launchers
npx tsx scripts/distribution/build.ts --output .local/releases/platform-preview --mac-binaries .local/distribution-validation/mac-launchers
```

该构建使用已有开发工具，不安装环境、不覆盖正式网页 `apps/web/dist`。已有包拒绝覆盖，独立解压后重新核对清单和哈希。

## 历史 preview.10 与生命周期诊断记录

以下仅记录旧版本与旧环境，下载入口以本文顶部 C22 为准；旧 CI 与旧安装通过不作为 C22 证明。

准确提交 `d9285d6f` 的完整自动回归：Mac **843 项，836 通过／0 失败／7 Windows 系统排除**，Python 9、页面 45、类型与构建通过；[Linux 完整回归](https://github.com/xianxiamanyou-design/tongzhou-workbench/actions/runs/37176858467) **843 项，828／0／15 准确系统排除**，Python 9、维护自检 6、类型与构建通过；[Windows 完整回归](https://github.com/xianxiamanyou-design/tongzhou-workbench/actions/runs/37176857447) **843 项，836／0／7 Mac 系统排除**，原生 7 项、IPC相关4项（其中2项实际管道）、Python 9、类型与独立构建通过。三套安全报告逐条身份一致，843 个用例均在至少一个适用系统实际通过，0 未完成／todo／遗漏。Mac与Linux完整输入前后核验通过；Windows记录准确CI提交、独立副本执行和清理，未记录整套输入前后字节清单。

本版 Mac M 系包内实际准备、登记保护和停服重开 **19/19**、自动接续 **16/16**、备份及新目录恢复通过；首次所有者核对使用合成操作，不是原生窗口首次下载证明。Mac Intel 实际执行与个人 Windows 图形验收仍待完成。Windows 已记录准确CI提交、独立副本执行及清理，未记录整套执行输入的前后字节清单。

已保存的 **preview.10 准备包仍准确对应 `d9285d6f`**，不含本轮生命周期诊断补丁。新补丁 `30399b0f` 是未发行源码候选，验证单独记录；原三系统、页面及安装包通过记录不转用于新补丁。

准确30399的Windows完整回归原有1项断言失败（849／841／1／7），业务失败后Python与构建未执行。后续取证确认CI测试分类预期与Windows实际安全拒绝不符；测试修正f2bbcb33的[定向40项](https://github.com/xianxiamanyou-design/tongzhou-workbench/actions/runs/37191897290)全通过，随后[Windows完整回归](https://github.com/xianxiamanyou-design/tongzhou-workbench/actions/runs/37192336929)实际849项中842通过、0失败、7排除，原生7、Python9、类型及独立构建通过。Mac／Linux完整结果仍属于30399，三提交249生产文件一致，不宣称f2三系统重新全回归。VM旧激活原因仍未知；内部诊断包及只读光盘未在VM执行，候选未发行、不替换现有包。

[历史 preview.10 三平台准备包](https://github.com/xianxiamanyou-design/tongzhou-workbench/releases/tag/untagged-f831c21d07ee140d79d8)保存到私人 GitHub 预览草稿，需要登录有仓库权限的账号。此前 [0.3.0-preview.9](https://github.com/xianxiamanyou-design/tongzhou-workbench/releases/tag/untagged-ddfcc310671ac9d4736e)、[0.3.0-preview.8](https://github.com/xianxiamanyou-design/tongzhou-workbench/releases/tag/untagged-44eaf3024bb05db1d199)、[0.3.0-preview.4](https://github.com/xianxiamanyou-design/tongzhou-workbench/releases/tag/untagged-4cb14e3d3f35461b28d4)、[0.3.0-preview.3](https://github.com/xianxiamanyou-design/tongzhou-workbench/releases/tag/untagged-8f46928eea84205fbf36)、[0.3.0-preview.2](https://github.com/xianxiamanyou-design/tongzhou-workbench/releases/tag/untagged-d0662d3171cf6dccd24d)、[Windows 0.2.0-preview.3](https://github.com/xianxiamanyou-design/tongzhou-workbench/releases/tag/untagged-51555075236f1bd7a809)与 [Mac 0.2.0-preview.1](https://github.com/xianxiamanyou-design/tongzhou-workbench/releases/tag/untagged-49339b456bcb2e089c3f)原包保留。源码见[草稿 PR #2](https://github.com/xianxiamanyou-design/tongzhou-workbench/pull/2)，本机正式服务未切换候选。
