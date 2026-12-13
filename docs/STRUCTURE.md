# 工程目录管理

## Mac 回归环境

`scripts/validation/mac-validation.mjs`固定当前用户的私有系统临时目录、合法HOME和单工作进程，检查祖先权限、Git边界及短IPC路径。仅显式`--full`启动仓库测试；`--check-environment`不启动测试。每个新报告名只执行一次，报告存放在`.local/mac-validation/`，保留真实退出、原始失败及源码摘要；不会安装软件、修改Agent许可或更新日常。对应原生预检用例在`tests/mac-validation.test.ts`。

## C54 共享文件保存保护

`packages/local-files/src/preserve-file.mjs` 及 `.d.mts` 是本地原件和 Agent 配置共用的固定保存协议；不是通用命令工具。`scripts/distribution/mac/preserve-file.c/.bin` 通过准确目录 FD、独占捕获和禁止覆盖发布保留实际文件，固定摘要与公开源码一起发行；未知／不支持系统不回退普通覆盖。恢复目录在用户选定文件旁，属于本机私人资料，不上传平台。

worker 的 `local-workspace-paths.ts` 只在原件写回／恢复用新保护，内部可丢弃工作副本沿用原方法。`local-workspace.ts` 的 v2 意图管理操作及父目录身份，旧 v1 恢复也经新程序；只读检查不要求被他人占位的目标为普通文件。CLI 只向本人显示恢复目录。Agent 配置层沿用八格式和原身份，操作元数据单独留档，接入构建器内置准确二进制，不下载或临时编译。对应测试靠近现有本地副本、配置和独立客户端测试；材料在 `.local/validation-c54-20261016/`。[范围与未验证系统](C54-VALIDATION.md)。

## C53 人工固定文稿取回

沿用contracts/local-workspace.ts、server的local-workspaces.ts/device-routes.ts和worker的local-workspace.ts/device-client.ts。新增独立manual-document版本包及只读领取入口，不制造run或让云端指定绝对目录。scripts/local-workspace.ts负责本机receive/编号选择/准确fresh采纳确认，原生classic-workspace-cli和Launcher仅分派白名单动作。私有copy新增revision来源，旧严格解析器拒读新字段，发行前须验证配套回退；现有业务对象不加迁移。新tests/local-workspace-revision.test.ts与原HTTP/WS测试核全链；非Git样本应在仓库外系统tmp并精确清理，回执留C53项目目录。

C53仍是未发行候选。现有local-workspace-paths.atomicWorkspaceText用于原件与恢复的并发覆盖问题已复现，后续应独立实现正确捕获/发布/恢复，不将只适用内部副本的rename当原件CAS。准确边界见[C53](C53-VALIDATION.md)。

## C52 固定救援登记与经典工作副本入口

`scripts/distribution/zcode-rescue-registration.ts` 从准确classic作业、原选择和真实维护许可推导新救援位置，管理不可序列化、单次使用的接续证明；`zcode-rescue-file.ts`只监督固定FD程序及实际exit/close，不签发许可。公开`mac/zcode-rescue-registration.c`及唯一固定pin的100464字节universal `.bin`纳入发行；不接受任意二进制或目标路径。初次／明确恢复仍由classic-upgrade.ts编排，旧封存副本不原地补登记，复用不再打开SQLite。

`classic-workspace-cli.ts`只读核当前经典选择、运行租约及原project-local executor身份，交互分派到选中版本固定workspace register。Launcher.swift的系统目录选择和PTY只填两个本人路径；`build-launcher.zsh --workspace-only`生成新的独立候选，退出不停止日常，不替换原App。不能借用managed安装身份。私有日志／样本／App集中`.local/validation-c52-20261016/`，真实缺设备身份与整链未验边界见[C52](C52-VALIDATION.md)。

`scripts/distribution/classic-candidate.ts` 只准备未发布的准确源码／依赖／网页副本和五字段私有候选指针；不调用npm或修改日常选择。`classic-typescript-runtime.mjs` 是固定Node原生转换的受限解析兼容层，保留模块URL，不是沙箱或维护许可。`scripts/launcher/Launcher.swift` 将准确预览／更新／作业救援接入窗口，精确目录选择后仍核对原有私有配置；维护子程序没有强杀超时。`build-launcher.zsh --output` 只允许新的准确外置App，严格资源锚点指回原项目；旧入口保持，实际GUI访问及升级结果单独记录。

## C47 备份证明与旧入口诊断候选

`scripts/backup.ts` 的 `inspectBackupIntegrity` 只读绑定备份全部字节，恢复核对实际副本并同步父链；`backupFencedSource` 仅消费正式 Mac 品牌许可，普通 backup 仍拒任何锁。`stable-service-fence.mjs` 仅 source-data 可无目标根，安全退役仍不支持。`mac-process-quiescence.mjs` 将原诊断与正式 prepare／issue／assert 分开：后者组合真实维护租约、准确旧选择、围栏及固定观察器，任何忙／未知使许可失效。公开 C 源码及唯一明确允许的 `mac/process-quiescence-helper.bin`（固定SHA、0755、67600字节、universal）进入两类源码包，其他临时二进制及任意bin仍拒绝；不在安装器临时编译或下载。材料在 C47/source-permit 及 classic-protocol。

## C47 旧工作台接续与受控 Host 构建

`scripts/distribution/stable-service-adoption.mjs` 仍提供独立双根预览／作业，原生导入门禁不变；不将当前 C24 目标混进单根更新。`classic-upgrade.ts` 负责经典项目根内的备份、旧schema救援、新版副本预检、连接保留及完整树小型证明，作业在 `.local/classic-upgrades/<operationId>/`，副本在原 `.local/daily-data/`。它提供本机维护 API 与只读 inspect；classic-upgrade-cli.ts 只分派固定 preview/status/upgrade/recover，修改须准确摘要及明确确认，不接受任意程序。恢复在 .local/classic-upgrades/<operationId>/recoveries/<id>/ 保留独立尝试与原证据，旧版新救援副本为 .local/daily-data/classic-recovery-<id>/data；完整旧副本核对后复用，未完成路径不覆盖。不会启动服务／Agent或重跑候选迁移。`stable-service-lease.mjs` 真实维护品牌和同一互斥覆盖整个 held 发布，`resolve-stable-service.mjs` 绑定预检源码／依赖、末次核对和父目录落盘，提交待核实保留租约。已增加真实死owner租约原子交接及恢复围栏后的新停稳许可；窗口接线、实际升级及未知半写状态仍待，不以测试 seam 放行。对应测试新增 `classic-upgrade`、`fenced-source-backup`，沿用租约、控制、恢复及包检查。

`scripts/distribution/zcode-host-rebuild.ts` 与固定公开输入清单负责离线、封闭内存构建；`scripts/build-zcode-host.ts` 是本机维护入口，不通过网页接受任意 SDK／程序路径。上游源码、依赖及账号不进入平台发行包，原 SDK 不修改；候选和失败证据集中 C47/zcode-host-build，真实执行单独验收。Mac/Windows 回执均在原 C47 验证根，不增加顶层目录。

`zcode-transport.ts` 保留自然 IPC 关闭并等待真实子程序 close；`zcode-managed-runtime.ts` 与 `zcode-driver.ts` 等待同一退出回执，超时保留待核实及工作副本。这是通信子程序生命周期，不代替 Host 服务的最终程序／私有状态分离及实际启停验收。相关合成子进程证据在 C47/zcode-transport。

## C47 ZCode 来源与历史解释

`apps/worker/src/zcode-publisher.ts`管理固定本机镜像的位置、只读验签／正常卸载及不确定状态，`scripts/zcode-publisher-source.ts`是唯一位置登记／明确清理入口；网页不接受路径。`scripts/distribution/legacy-zcode-deployment.ts`仅解释固定C41历史策略，新worker不使用。升级只复制位置引用。相关测试靠近现有检查，固定公开算法fixture在`tests/fixtures/`，私有实核材料仍C47/zcode-publisher；不打包DMG／私有登记。

## C47 Agent 升级接续

`apps/worker/src/mac-publisher.ts`只核对显式固定的Mac发行者、应用及可选准确文件，包含文件和父目录替换检查，不启动Agent。运行时切换／回退仍在原`runtime-releases.ts`、`runtime-integration.ts`；旧Host迁移与只读预检沿用`scripts/distribution/`，对应测试靠近原文件。材料在`.local/validation-c47-20261015/`，实际范围见[C47验证](C47-VALIDATION.md)。

## C46 备份准备与路由归位

`apps/server/src/backup-receipt-routes.ts` 只负责原备份确认 HTTP 路由与安全钩子，运行时依赖 zod；`backup-receipts.ts` 保留数据／签名业务并兼容导出原路由。app 直接导入路由，类型引用不把维护模块加入 Agent 执行策略。

`scripts/cloud-backup-cycle-configuration.mjs` 是配置校验，`cloud-backup-cycle-setup.mjs` 只生成新配置／未安装的 Mac 日程，`cloud-backup-notification.mjs` 只负责固定失败提醒及去重，均有对应声明。原 cycle 接续现有收件、恢复、确认和轮换；相关测试靠近既有备份检查，材料在 `.local/validation-c46-20261015/`。实际范围见 [C46验证](C46-VALIDATION.md)。

## 2026-10-13 加密发件箱归位

`scripts/cloud-backup-outbox.mjs`核对固定历史作业并持久准备密文；`cloud-backup-archive.py`只负责固定私有清单的两轮PAX流；`cloud-backup-envelope.mjs`保留v1／v2并新增recipient v3，相关测试靠近原维护测试。它们不进入原生Agent许可闭包或普通桌面包，技术说明在 `docs/ENCRYPTED-BACKUP-OUTBOX.md`。

本机 `.local/aliyun-deployment-20261011/daily-prepared-20261013/encrypted-outbox/` 保存本轮公开工具传输、原失败、模式修复、精确Linux回执及未执行草稿（约147KiB），不进Git／发行；云端 `/opt/tongzhou/maintenance/encrypted-outbox-20261013/` 为独立候选工具／配置／控制证据，`/var/lib/tongzhou/encrypted-outbox-probe-20261013/` 为124,322字节加密样本及intent／ready。原源码、数据、备份、私钥保持，不能按缓存删除；传送尚未配置，日常／三包C38不变。[准确范围](ALIYUN-PREPARATION.md)。

## 2026-10-13 新发行绑定配置与私有证书位置

`/etc/tongzhou/release-prepared-20261013/` 保存已实机绑定独立发行目录的新配置及30日localhost测试叶证书材料；私钥不进Git／安装包／业务备份。5个新单元位于 `/etc/systemd/system/`，全部关闭／timer禁用；安装阶段和成功证据在 `/opt/tongzhou/maintenance/release-bound-20261013/`，Mac的两轮预检失败、只读诊断和完整回执统一在 `.local/aliyun-deployment-20261011/daily-prepared-20261013/`。

旧8单元、旧配置／源码／证书及空库继续保留。新旧准备范围共用数据及4330／4331／2450端口，不能同时启动；准备证书不等于实际HTTPS／本人账号／正式域名验收。没有启用每日备份或开放网站，Mac日常／三包仍C38。[准确范围](ALIYUN-PREPARATION.md)。下方配置绑定待完成的表述为历史。

## 2026-10-13 云端首次建号与独立程序目录

`apps/server/src/friends-bootstrap.ts` 只负责云端首次凭证的私有文件保存／重启复用／准确消费，HTTP接线在原 `app.ts`，相关测试靠近现有Auth检查；local安装流程保持。凭证固定为服务数据根 `bootstrap-token`，不在网页目录、Git或业务备份中。

云端 `/opt/tongzhou/releases/c38-cloud-bootstrap-20261013/` 是新独立程序副本（约178MiB逻辑字节，不是Mac新增下载）；完整manifest与复制回执位于 `/opt/tongzhou/maintenance/release-prepared-20261013/`，测试材料须外置，不能加入生产清单根的tests目录。Mac新脚本／原失败及成功回执仍在 `.local/aliyun-deployment-20261011/daily-prepared-20261013/`。旧程序、数据库与关闭配置保留，新配置身份绑定待完成；不按缓存删除这些目录。[范围](ALIYUN-PREPARATION.md)。

## 2026-10-13 空库初始化证据与保留

`/var/lib/tongzhou/daily-prepared-20261013/data/data/workbench.sqlite` 是按既有真实Store创建的schema21空库，账号／业务记录0；协调文件保留，不能按残片删除。云端维护目录增加database-initialization及database-closure子目录，本机证据仍 `.local/aliyun-deployment-20261011/daily-prepared-20261013/`，原Root1、三个成功业务子进程和独立只读收尾Root0分别保存。未调用模型、变更源码／配置／权限／日常包，网站和timer保持关闭；[验证及未完成范围](ALIYUN-PREPARATION.md)。

## 2026-10-13 每日备份准备配置位置

本机 `.local/aliyun-deployment-20261011/daily-prepared-20261013/`：私有安装／续作脚本、静态检查、原失败、目录权限诊断及真实安装回执，不进Git／安装包。云端 `/etc/tongzhou/daily-prepared-20261013/` 保存无凭据配置，`/var/lib/tongzhou/daily-prepared-20261013/` 保存五个空私有目录，`/opt/tongzhou/maintenance/daily-prepared-20261013/` 保存阶段证据；五新单元在 `/etc/systemd/system/`，均关闭且timer禁用。SOURCE5及manifest现为这些准备配置的依赖，不能按测试缓存删除；旧备份／数据／失败继续保留。实际安装准备完成，不代表周期备份启用；[完整说明](ALIYUN-PREPARATION.md)。

## 2026-10-13 异地备份验证材料

`.local/aliyun-deployment-20261011/offsite-nonempty-20261012/`：固定原非空合成备份的云端一次编排、RSA公钥封装、加密取回、Mac解密／独立恢复和只读核验回执；全部私有、不进Git或发行包。`received/`密文、解密材料及有用恢复副本保留，不能按缓存清理。云端两个冗余明文文件已清理，原备份与失败证据保留；正式周期运维及外部提醒未启用。详见 [阿里云准备说明](ALIYUN-PREPARATION.md)。

## 2026-10-12 最新接续：在线维护证据及清理位置

生产维护源仍为 `cloud-backup-operations.ts`／`2a4ee763…ef479f`；本轮只修私有验收与清理检查器，未改产品运行时。实际备份／独立恢复及三个拒绝场景分别补验；原失败控制器及锁保留，不能把组件补验当原整轮通过。正式每日运维尚未安装，Mac日常与下载仍C38。

所有本机原始材料在 `.local/aliyun-deployment-20261011/scheduled-gated-20261012/`，不进入Git或发行包。云端保留 `/opt/tongzhou/maintenance/scheduled-gated-attempt{3,4,5}-20261012/` 的准确源／配置／证据及相应 `/var/lib/tongzhou/scheduled-gated-…{3,4,5}-20261012` 合成数据、备份与未知锁，继续有用，不删除。临时6单元／2授权／12上传分片已清；详见 [阿里云准备说明](ALIYUN-PREPARATION.md)。以下为较早阶段位置记录。

## 2026-10-12 在线运维候选位置与验证边界

- `scripts/cloud-backup-operations.ts`：保留 v1 inactive-only，新增严格 v2 active-gated、准确 TS／配置及回执绑定、终态后台复核、未知保锁和独立定时模板。相关 `tests/cloud-backup-operations.test.ts`／`cloud-backup-operations-gated.test.ts` 最终43项及类型通过；最新源 `2a4ee763…ef479f`。直接 CLI 初始化等待已修，生产只改入口一行，不强制退出。
- 真实 Linux 准备／窗口外拒绝已验；定时触发后检查器权限采样异常，整轮未通过。日常定时器未安装。`.local/aliyun-deployment-20261011/scheduled-gated-20261012/` 保存所有原失败及终态，不进入Git／发行包；实际返回码未知与未验分支明确保存。后续用固定独立 PID1 controller 持有原进程，不靠浏览器存活证明完成。
- 早期自有失败 copy/cache 和上传分片已清；attempt3 cloud source/cache、小样本、未知阻止锁及回执仍有用，保留 `/opt/tongzhou/maintenance/scheduled-gated-attempt3-20261012/` 和 `/var/lib/tongzhou/scheduled-gated-…3-20261012`。测试服务／许可／端口已结束，原三服务和原安装保留；Mac日常／三包仍C38。

## 源码如何归位

- `apps/server/src/agent-config-windows.mjs`及声明管理Windows配置的本机不可变意图、独占启动、只读核对与恢复配对，复用现有Windows组件和私有存储权限；不处理格式、厂商登录或新增执行许可，当前公开写入仍关闭。`tests/agent-configuration-windows.test.ts`明确模拟原生协议并使用真实临时元数据；`scripts/validation/windows-configuration-operations-probe.ts`为独立新批普通Windows验证，不是日常执行入口。私有材料沿用C61目录，准确完成范围见[C61](C61-CONTINUITY.md)。

- `scripts/cloud-gated-backup.ts`：准确 owner／gate 实例、source、任务静止和排空绑定既有 cold core；显式初始开启、取消恢复及未知入口补偿关闭，保留未知锁。不重复运维预算／调度逻辑。`cloud-nginx-admission-route.ts`：固定模板、root 首次激活回执和真实 master／worker／FD 只读证明；TLS key 只元数据，准确 sudo inspect。相关测试分别 `cloud-gated-backup.test.ts`／`cloud-nginx-admission-route.test.ts`；本机及独立 Linux 非空 TLS 恢复通过，在线调度与正式网站未安装。

- `scripts/cloud-admission-proxy.ts`：独立固定回环 HTTP 准入及私有 Unix 管理，持久关闭、真实配对流排空、严格重开与保留 SSE 的维护取消；root 固定配置，明确不代替后台任务／运行身份核验。相关真实网络用例 `tests/cloud-admission-proxy.test.ts`；独立实际 HTTPS／冷备份联动已验，正式入口和自动调度仍待；不挂进 app／Agent 许可闭包。

- `apps/server/src/social.ts`／`social-routes.ts`：独立好友、私聊、群聊、按入群身份的历史许可、幂等消息及个人阅读位置；不借用隐藏项目。
- `social-attachments.ts`：私有流式附件、图片解码预览、配额、未发送清理和当前消息授权下载；`social-work.ts`：显式文本复制、定向项目邀请和准确成果卡片，复用项目与工作授权。
- `account-invitations.ts`／`social-limits.ts`：邀请制建号、链接资格和服务端人数配置。
- `apps/web/src/social-ui.tsx/css`：消息／好友与会话界面；`social-work-ui.tsx/css`：一起工作、站内邀请和分享卡片。`packages/contracts/src/social*.ts`：社交公共契约。
- `scripts/distribution/native-dependency-check.mjs`：包内固定图片依赖的实际解码／预览自检；`scripts/backup.ts` 增加已发送社交附件及引用检查、未确认动作恢复撤销。

- `packages/contracts/src/connection-onboarding.ts`：短时接入票的严格格式、无凭据接入提示词和可下载 Skill；`apps/server/src/connection-onboarding.ts`：当前系统/入口元数据及本人单次票，复用现有设备身份授权与限流。
- `apps/web/src/agent-onboarding.tsx` / `agent-onboarding.css`：显式添加 Agent/API、按所选 Agent／系统／准确服务来源生成提示词与 Skill、既有安装自动定位和人工设备核对；`apps/worker/src/device-onboarding.ts`：非交互 join/finish 与不确定结果的明确核实，凭据留在系统私有目录，不授予模型调用。

- `apps/server/src/export-download.ts`：注册导出清单的权限/路径/哈希校验及有界ZIP下载，不接受任意路径。
- `apps/server/src/service-profile.ts`：local/friends来源、受信代理、独立数据目录及入口限流；friends关闭主机执行入口。
- `apps/web/src/revision-draft.ts`、`delivery-summary.ts` / `delivery-summary-ui.tsx`：固定批注修订草稿、纯记录交付摘要，沿用中央WorkChat的预览确认。
- `apps/worker/src/windows-codex.ts` / `windows-codex-acceptance.ts`：Windows固定官方npm CLI身份和策略、单独确认的真机文稿验收，证据不进入发行包或业务备份。

- `apps/server/src/device-runtime.ts`、`device-dispatch.ts`：既有Runtime的设备文稿适配及认证HTTP传输；`device-coordinator.ts`接原Engine，`device-access.ts`复核许可。v17已装载本机服务，HTTPS部署和双机实测仍单列。

- `apps/server/src/device-execution.ts`：原Run/ExecutionRequest的短租约及授权协调，不另建运行。未知状态保留占用，不承诺外部服务“恰好一次”。

- `packages/contracts/src/device-task.ts`：远程文稿固定任务包的服务端/设备端校验（含Node哈希，不用于浏览器）。`apps/worker/src/device-run-journal.ts`：独立设备数据库中的接收/启动/终态去重记录，不储存正文或凭据、不自行授权或调用Agent。接入现有运行前仍须实施实时授权与通信续租。

- `apps/server/src/devices.ts` / `device-routes.ts`：设备身份、配对、所有者确认和撤销；v16正式注册，仅回环服务，不授予任务执行权。`apps/web/src/devices.tsx`提供折叠管理页面，`scripts/device.ts`是本地身份端启动入口。
- `apps/worker/src/device-client.ts` / `device-credentials.ts`：出站身份/固定任务通信及独立私有凭证文件。仅回环允许HTTP，远程要求HTTPS，拒绝重定向和自动重试。私有凭证不放业务数据目录、不进入备份；Windows ACL已实现合成检查但未真机验收。
- `apps/worker/src/device-document-runner.ts`：单文稿消费器，串联绑定、去重、确认/续租、顺序工具及回执；`scripts/device.ts execute`接白名单驱动。当前仅假驱动端到端验收。
- `packages/contracts/src/device-command.ts`：设备动作与证据白名单，会话/有效配置/用量传给原Runtime，不允许设备以任意事件改变权限或运行状态。
- `packages/contracts/src/device-connection.ts`、`apps/server/src/device-connections.ts`：设备自有原生连接元数据登记，只创建禁用待检查连接，不上传凭据、不授予项目或模型权限；v17本机app已注册，不代表远程部署完成。
- `apps/worker/src/device-connection-file.ts`：私有本地登记及回执，稳定编号用于断线后重试；不是Agent认证或调用批准。`scripts/device.ts register`提供交互操作。
- 设备检查通过`device-connections.ts`的短时检查编号接收白名单报告；`deviceInspection`在连接中保存来源与接收时间。报告不自动授予健康ready、项目权限或执行批准。
- `apps/worker/src/device-inspection.ts`：仅调用适配器inspect/models/prepare，不运行任务；`scripts/device.ts check`在临时目录选择模型后回传报告，未知认证状态不补造。
- `apps/worker/src/device-binding.ts`：匹配本地许可、任务和检查版本/保护指纹；白名单驱动、私有目录准备，工具/结果前后复查，不接受服务端命令/路径。
- `apps/worker/src/device-approval-store.ts`：私有SQLite最多24小时许可、修订号及撤销；`device -- authorize/approvals`创建/离线管理，不属于业务备份。
- `apps/worker/src/device-journal-file.ts`：私有执行日志及单进程PID锁；`device -- reconcile`仅核实未知，不重跑旧任务。不同于业务库和原生认证目录。

已按以下职责实现；后续模块在有实际需要时再创建：

| 位置                  | 职责                                    | 不应放入                        |
| --------------------- | --------------------------------------- | ------------------------------- |
| `apps/web/src/`       | 页面、交互、前端状态                    | 密钥、数据库直连、外部 CLI 启动 |
| `apps/homepage/`      | 主域名个人主页的独立静态展示与开放配置  | 同舟账号／业务、追踪、真实凭据 |
| `apps/download-portal/` | 子域名本地安装包入口、独立密码会话及固定下载清单 | 同舟云端业务、真实口令、任意文件服务 |
| `apps/server/src/`    | 项目、消息、任务、成果、授权与持久化    | 各平台 CLI 输出解析细节         |
| `apps/worker/src/`    | 本地协议、Codex/Hermes 适配与模拟执行器 | 聊天 UI、团队业务的第二套实现   |
| `packages/contracts/` | 实际共享的事件、接口及校验规则          | 数据库对象和凭据实例            |
| `tests/`              | 集成、端到端、跨权限与恢复验证          | 真实个人聊天和付费调用默认配置  |
| `scripts/`            | 可重复运行的工具脚本                    | 临时试验垃圾、硬编码本机路径    |

这是当前模块划分，不要求独立部署多个服务；实现可在同一进程运行。若采用现成项目，优先尊重其正常结构，通过决策记录调整本约定，避免为了目录外观大量搬代码。

模块内部按业务功能组织，例如 `tasks/`、`artifacts/`、`connections/`。单元测试靠近源码；跨模块测试放 `tests/`。应用专用资源放其应用目录，公共资源只在确实共享时提取。

## 文件、数据与生成物

- `packages/contracts/src/project-library.ts`、server的`project-library.ts`/`project-state.ts`：个人分类/顺序和项目生命周期；SQLite v17保存`project_library`/`project_management`，备份格式10校验引用，不物理删除历史。web的`project-navigation.tsx`、`project-library-menu.tsx`/`project-library.css`负责分类树、拖动、批量及生命周期菜单。
- `apps/web/src/appearance.ts`、`theme.tsx`、`workspace-polish.css`与预加载`theme-init.js`：严格HEX底色、本浏览器持久化、主题与减少动效，不接收任意CSS/背景URL。Vite为React固定依赖独立分包，不改变框架或构建锁文件。
- `apps/server/src/native-protection.ts`：启动只读核验本机Qoder/ZCode当前安全证据，过期关闭执行和待授权但保留历史/登录；不启动CLI或自动重验，不向远程连接复制主机证明。

- `scripts/pilot-bundle.ts`：朋友内测源码白名单打包和完整性校验，维护命令不接入HTTP。`.local/releases/`保存独立发行源码包，不包含用户数据/凭据/本机证明；清单不是来源签名。`tests/pilot-bundle.test.ts`以临时合成目录覆盖排除、路径及篡改边界。

- `apps/web/src/project-navigation.tsx` 与 `task-menu.tsx`：项目树、子对话菜单和回收站筛选；`artifact-arrivals.ts`：新方案／成果差分识别。
- `apps/server/src/task-management.ts`：对话管理权限、并发版本和可恢复删除；`task_management`／`task_preference` 保存状态及个人列表偏好，不物理删除成果。

- Agent 分层选择：`apps/web/src/work-agent-catalog.ts` 按连接 ID 聚合模型，`work-selectors.tsx` 负责模型／强度和管理快捷入口；设备与所有者来自已授权目录，不在前端猜测。`apps/worker/src/codex-path.ts` 只探测固定官方应用位置，支持新旧应用布局及显式覆盖，不搜索工作副本提供的 PATH。

- v14 工作对话：contracts 的 `work-conversations.ts` 定义发言授权、对话、轮次、固定引用与模型排序；server 的同名服务／路由复用旧请求与成果，`work-access.ts` 统一发言检查并纳入确认／工具／发布守卫。web 拆成 `work-chat.tsx`、`work-members.tsx`、`work-selectors.tsx`、`record-copy.tsx` 和专用样式，不再将整块逻辑塞进协作主页面。工作草稿按账号／项目／对话存当前浏览器，退出清理；服务端仍负责授权，草稿绝不代表已批准。
- 新记录 `work_access`、`work_conversation`、`work_turn`、`work_quote`、`work_model_order`、`work_model_seen`、`record_copy` 存现有 SQLite；引用正文是主动共享的独立快照，保留来源与哈希。备份校验任务／请求／项目对应关系，恢复不自动执行。新测试在 `tests/work-conversations.test.ts` 与 `tests/e2e/work-conversations.spec.ts`，合成数据不混入正式库。
- v13 项目推进：contracts 的 `project-work.ts` 定义工作项、批注、人工交接和浏览器记录；server 的 `project-work.ts`／`project-work-routes.ts` 负责权限、并发、来源及聚合；`external-handoffs.ts` 负责固定任务包与回传；`project-delivery.ts` 生成导出时证据清单。web 的 `project-work-ui.tsx`、`handoff-ui.tsx`、`artifact-work-ui.tsx` 各司其职，仍嵌入现有三栏，不新建第四栏。
- `browser-verification.ts` 绑定现有请求／运行及图片证据；`browser-environment.ts` 检查固定容器镜像与宿主指纹，`browser-replay.ts` 重放有明确输入且目标唯一的历史步骤。worker 的 `browser-session.ts` 在非 root Linux 容器内执行；`mock-browser.ts` 仅供模拟验收。旧 Mac launcher 不作为正式回退。图片传送不能等同真实识图。
- `.local/handoffs/<id>/task.md` 存不可变外部任务包；`.local/browser-evidence/<id>/<image-id>.png` 存图片，数据库只存引用、哈希和操作记录。备份格式 9 纳入二者及引用检查；临时浏览器配置／Cookie 不保存到业务目录，也不进备份。导出仅附所采纳版本的 `delivery/evidence.json` 和对应证据，不附整个任务包或私人 Skill。
- `packages/examples/static-sample.ts` 提供无外部依赖、带已知交互问题的小网页；导入副本归本人私有。测试 `project-work.test.ts` 与 `e2e/project-work.spec.ts` 使用独立合成数据，不写正式库、不调用真实模型。

- 连接列表状态与可恢复删除类型放在 contracts 的 `connection-management.ts`；删除／恢复及授权失效由 server 的 `connection-removal.ts` 负责；紧凑条目、直接编辑和删除确认在 web 的 `connection-controls.tsx`。v12 连接的可选 `removal` 元数据随现有备份保留，不重写旧历史；删除不是擦除 Key 或卸载原生 Agent。恢复保持停用／待检查，项目授权与旧待执行请求不恢复。
- 模型 API 配置业务在 server 的 `api-connections.ts`；密钥保护、HTTPS 校验与三协议工具循环分别在 worker 的 `api-secrets.ts`、`api-http.ts`、`model-api.ts`；目录解析/检查在 `api-catalog.ts`，虚拟 DNS 的受限公开解析在 `api-dns.ts`；表单在 web 的 `api-connections.tsx`。API 专用共享检查类型在 contracts 的 `api-management.ts`。v12 连接的可选 `apiManagement` 保存目录、选用范围、失败原因及乐观并发版本；旧记录按 revision=0 读取，不重写历史。预检回执只在内存保存 10 分钟，不持久化密钥或允许执行。原生 Agent 与模型 API 共用请求、权限、受控工具和成果系统，不复制旧成果。
- `.local/api-secrets/` 仅存本机主密钥和加密 API Key，目录 0700、文件 0600，不进 SQLite、备份、源码检查点、导出或页面回显。恢复后需重新填写；连接的凭据引用不是 Key。轮换后的旧加密文件暂保留，不自动清除用户密钥；此机制不能抵御主机账号被控制。
- 顶层菜单／对话层集中在 `layers.tsx`，紧凑工作入口在 `composer-tools.tsx`；右工作栏独立占位，不能用不断增大 z-index 或把全部模块移到聊天下方解决遮挡。
- 额度、计划、持续目标和 Skill 分别由 server 的 `usage.ts`、`plans.ts`、`goals.ts`、`skills.ts` 管理；官方查询解析在 worker 的 `account-usage.ts`，界面在 web 的 `workflow-ui.tsx`、`usage-ui.tsx`、`skills-ui.tsx`、`pending-ui.tsx`。不再复制一套模型执行循环。
- v11 新对象（usage_snapshot、plan_version／plan_approval、skill／skill_version／skill_publication、work_goal／goal_grant／goal_settled、pending_question）保存在现有数据库，ID 跨类型唯一；版本内容及哈希不可变。备份格式 8 包含这些元数据，恢复撤销持续授权、过期问题并暂停目标；原生认证、短期令牌、socket 和本机保护证据不进入备份。
- 工程文件名以稳定、描述性的名称为主；源码目录用小写英文，遵循最终选定技术栈的规范。
- 不使用 `final2`、`new-copy`、`backup-old` 保存代码版本；源码历史交由上一级现有 Git 管理，只有已提交文件才有版本恢复保障。
- `.local/data/` 存账号、权限、个人对话偏好、项目转换记录、聊天、工程上下文、交接引用和事件；`.local/imports/` 存导入工程的不可变来源快照；`.local/workspaces/` 存任务副本；`.local/artifacts/` 存固定代码/文稿版本；`.local/exports/` 存新副本；`.local/backups/` 存离线备份；`.local/session-cache/` 只存实验性平台会话缓存且不进入备份；`.local/tmp/` 存临时文件。根路径由 `RELAY_DATA_DIR` 配置。连接器默认本机安装位置可通过环境变量覆盖。
- 数据库和成果不能当作缓存清理；删除任何用户数据前须明确授权和恢复方式。后续备份需同时考虑元数据与成果文件的一致性。
- 构建输出、依赖、覆盖率和测试报告不进入源码版本历史。安全测试样本须使用合成数据。
- Mac 启动小程序源码与构建脚本放在 `scripts/launcher/` 和 `scripts/build-launcher.zsh`；根目录 `启动协作台.app` 是可重建的本机产物，不进入 Git，服务与账号数据仍只存 `.local/`。
- `scripts/resolve-stable-service.mjs`：本机稳定启动选择与完整源码／物理隔离依赖核验；`.app` 和 `.command` 共用。私有 `.local/stable-service.json` 固定审阅后的副本，数据仍引用原 `.local`，不是备份或任意程序路径接口。错误选择停止，不回落开发树；证明和本机选择不进入发行包，解析器源码随两类源码包发行。
- 新版经典入口不将预览的源码／资料路径直接传给服务器，而是调用 `scripts/stable-service-lease.mjs start --root`；父子使用固定 Node 和私有 IPC，普通关闭等待子进程及离线状态，异常保留原租约。正式包与旧源码导出包均包含 lease、resolver、运行时核对及其准确依赖，不包含真实选择器／租约／运行资料。
- 第三方项目优先以正常依赖或明确适配引用；不把多个完整仓库散落在源码目录。需引入源码时，记录上游版本、许可证与修改范围。
- 配置参考 `.env.example`，应用不自动加载 `.env`；不放真实凭据。忽略规则只能减少误提交，不能阻止代码读取磁盘资料。

## 文档保持单一入口

- `device-private-storage.ts`集中POSIX私有权限与Windows NTFS ACL，所有设备凭证/登记/许可/日志复用；Windows数据留在本机用户AppData目录。`设备端-Windows.cmd`只调用固定CLI菜单，doctor不读凭据或调用模型。Windows原生执行独立受验收门槛保护，不复制Mac部署证明。
- `apps/worker/src/zcode-client.ts` 为ZCode自有NDJSON通信层，`zcode-inspection.ts` 仅作无正文能力检查；与ACP分开，默认拒绝鉴权材料和工具授权反向请求。`zcode-policy.ts` 为独立Host候选启动策略，`zcode-startup-guard.ts` 核验空启动目录、父配置及私有策略文件，`zcode-runtime-home.ts` 管理独立CLI环境，`zcode-tool-session.ts` 复用受控工具桥；现仅接入实验探针，未开放正式执行。当前并不代表ZCode任务执行器已完成。
- ZCode执行链增加`zcode-driver.ts`（正式适配）、`zcode-transport.ts`（独立子进程IPC）、`zcode-host-lifecycle.ts`（受控启动）。`zcode-access.ts`与`zcode-connections.ts`负责正式连接/验收授权；`qoder-acceptance.ts`复用同一流程但按产品隔离套件和尝试。通信bundle由`scripts/build-zcode-transport.ts`构建并登记哈希；官方Host仍为本机`.local`部署，不是可分发安装包。
- `zcode-managed-runtime.ts`负责服务端注入Host连接、独立空控制目录、传输关闭和停止竞争；复用engine的工具授权，不从网页接收Host地址或凭据。未验证的Plan/浏览器/续接在连接前拒绝；部署工厂和正式连接注册尚未接通。
- `zcode-deployment.ts`只读校验本机维护登记的Host文件清单，`scripts/register-zcode-deployment.ts`独占创建登记，不覆盖旧记录、不读凭据或启动模型。接口仅向主机所有者返回脱敏检查结果；这不是完整依赖供应链验证或任务执行许可，正式注册仍关闭。
- 隔离网页执行：worker 的 `browser-wire.ts` 校验有界消息、序号及资源哈希；`browser-container.ts` 控制固定摘要、断网、无主机挂载的专属容器；`browser-container-runner.ts` 只处理白名单动作，`browser-evidence.ts` 有界保存异步事件并标明丢失。`scripts/browser-container/` 存可信配方和探针，`prepare-browser-container.ts` 不打包用户项目或凭据。正式入口受环境检查保护，无模型验证不等于 AI 验收。
- `browser-verification-ui.tsx` 独立管理右栏验收配置和结果／截图／记录；不继续堆入聊天主组件。`check-browser-environment.ts` 是停服维护入口，正常用户使用所有者页面检查；`capture-browser-probe.ts` 和 `check-browser-faults.ts` 保存无模型合成证据。临时实例与镜像不进入业务备份。
- `browser-preflight.ts` 仅做固定资源的限额/哈希核验及依赖诊断，结果类型在 contracts 的 `project-work.ts`；它不是 HTML 清洗器，不保证发现动态生成的 URL，执行隔离不能依赖扫描结果。
- `scripts/check-browser-container.ts` 在明确指定的固定摘要镜像上执行合成页面的无模型端到端检查；不接收项目路径或任意网址。其成功不能代替镜像内核／沙箱探针，也不能代替真实 AI 识图验收。
- `scripts/verify-browser-real.ts` 是停服维护验收脚本，prepare/run分离，真实run必须有显式批次授权；只处理独立样本，不自动重试、采纳或导出。批次引用与核对结论在 `.local/checks/browser-real-batch.json`，普通用户仍走网页正式请求。

- `.local/tools/qoder-cn-<版本>/` 存经批准下载且校验的官方 CLI，不修改系统 PATH；`.local/agent-profiles/qoder-cn/` 存官方 CLI 自行管理的专用认证配置，仅本人可访问，不进入备份／导出。`scripts/qoder-login.ts` 是主机本地登录入口，不由网页自动执行。通用 ACP 通信及产品检查放在 `apps/worker/src/`；通信层存在不代表已开放任务运行。
- Qoder 的协议／策略／执行器与 `tool-bridge.ts`、`mcp-stdio.ts` 放在 worker；验收与发布门槛在 server 的 `qoder-acceptance.ts`／`qoder-access.ts`；独立页面片段在 web 的 `qoder-acceptance.tsx`，不继续堆入聊天主组件。私有 Unix socket 因 macOS 路径长度限制使用短临时目录，运行结束撤权并清理，不进入备份。`scripts/qoder-offline-inspection.ts` 和 `qoder-bundle-audit.ts` 为显式触发的离线用例和固定安装包分支对照；`--record-proof` 全部通过后登记 `.local/proofs/` 私有证据，由 worker 的 `qoder-proof.ts` 校验版本、系统、源码和权限。证据不进入备份／导出，不等于真实模型验收；仅可作为开放逐项确认验收的前置条件。

- `README.md`：项目入口、经过验证的运行命令。
- `docs/STATUS.md`：当前完成情况、下一步、已知阻碍；更新原文件，不累积日报。
- `docs/HANDOFF.md`：供新开发对话阅读的进度与下一阶段交接快照，包含边界、阅读顺序和接续入口；不替代 STATUS，不另建一套进度或研究记录。
- `docs/CLOUD-DEPLOYMENT.md`：云端独立部署位置、准确启动停止、备份恢复、私有 HTTPS 与真实跨机验证边界；实例详情、原始日志、证书、凭据及数据仍只放私有 `.local/cloud-validation-20261002/`。
- `scripts/verify-current-real.ts` 与 `verify-continuous-real.ts` 是本机维护用的显式真实验收入口，不加入自动测试。须停服、确认没有在途运行并取得当前批次授权；脚本复用正式预览、确认、受控工具、限额与采纳逻辑，持有同一服务锁，不直接改写通过标记，不自动重试。普通用户沿用网页操作。
- `docs/REVIEW.md`：当前全面检查的证据、问题及修复顺序；后续复查更新同一份记录。
- `docs/STRUCTURE.md`：目录和数据存放约定。
- `docs/AGENT-API-ACCESS.md`：Agent/API 接入及同类协作工作台研究、官方来源、阶段借鉴和核验边界；后续更新同一份，不复制成多个调查版本。研究建议不改变 STATUS 的功能验收状态。
- `docs/decisions/`：仅有重要技术取舍时创建，以 `0001-主题.md` 编号，包含决定、理由及影响。
- 上一级六份方案/研究文档：现有需求及研究依据，链接引用，不复制。

每次增加模块时检查归属；每个可运行里程碑检查未跟踪文件、敏感信息、失效文档和生成物。不要仅为“整理”搬迁正常工作的代码或删除用户文件。
- `apps/server/src/connection-setup.ts` / `apps/web/src/connection-setup.tsx`：自助检查及严格无凭据连接偏好迁移，不提供任意命令或登录资料导入。`apps/worker/src/local-runtime-defaults.ts` 负责已安装官方运行路径兼容；`scripts/check-cold-connections.ts` 仅停服独占维护检查，不发送任务正文。

## 统一 Agent 接入（C34）

- `packages/contracts/src/agent-gateway.ts` 定义外部协作身份、授权、任务和草稿，不与原生执行许可混用。
- server 的 `agent-gateway.ts` 共用业务与权限；`agent-gateway-routes.ts` 暴露 HTTP 与所有者接口；`agent-oauth.ts`、`agent-mcp.ts` 提供标准授权和官方 MCP SDK 传输；`agent-guide.ts` 与零依赖 `agent-client.mjs` 提供 Skill、提示词和私有身份准备。
- web 的 `agent-gateway.tsx/css` 是统一接入、任务交付和草稿查看页；`connection-display.ts` 只解释状态，不发放执行许可。
- worker 的 `agent-policy-dependencies.ts` 固定执行依赖范围；`scripts/distribution/upgrade-continuity.ts` 为核实的同机升级延续身份，便携备份仍撤权。
- `scripts/distribution/zcode-usage-continuity.ts` 仅在同机 Host 与前代执行身份匹配后，核验并保留已准备的两个公开用量客户端文件；不读取账号配置、不启动 Host，也不编译缺少源码输入的客户端。
- `scripts/cloud-backup-envelope.mjs` 是独立 POSIX 维护工具，对已经核验的冷备份归档分块加密／解密；不负责停服、创建业务备份、恢复数据库或安装周期任务，不进入 Agent 执行与许可链。
- `scripts/cloud-cold-backup.ts` 是受信管理适配器使用的冷备份收尾内核：私有维护锁、正常停服观察、独立备份／恢复核验和原服务恢复；不切换源数据，不开放网页命令，不安装调度。Linux 接线由下列独立入口负责。
- `scripts/cloud-systemd-backup.ts` 是 Linux 管理端的严格配置与 `inspect`／`run` 接线：公开程序与依赖清单、链接目标、服务引用、实例／作业、冷数据及原服务恢复；仅在受信维护窗口使用。实际阿里云独立合成三场景已验，不等于正式入口或周期运维安装；不通过网页接收命令。
- `docs/AGENT-GATEWAY.md` 汇总流程、协议与未验边界；测试及脱敏回执在 `.local/agent-gateway-validation/`，不随发行打包。
- `scripts/cloud-backup-operations.ts` 是 root 固定配置的低权限日常备份候选：仅已关闭服务、独占作业／未知终态锁、预算与独立恢复、私有失败告警和七次之外的保留候选；只生成未安装的定时文件，不自动删备份，不支持公开在线的无人值守停服。相关与实际 Linux 的准确范围见 STATUS。
