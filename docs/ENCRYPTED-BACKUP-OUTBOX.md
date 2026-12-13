# 加密备份发件箱

## 2026-10-15 固定读取入口修复与实际SSH候选试收

只读入口已安装JSON文件身份成员顺序修复，固定账号、公钥、强制命令及读取／转发边界保持。已将同一新备份的验证密文经产品收件程序通过真实SSH收到Mac，再独立解密／恢复核对；四个验证子进程正常退出0。原正式流和Mac后台任务已恢复，恢复启动检查为空列表／0；本次候选验证副本核对后清理，源备份保留。

这证明更新后的读取和非空收件路径，不是自然日历触发、首次每日生成、5GiB满额或长期保留证明；远端确认仍未实现。准确信息与失败保留见[阿里云准备](ALIYUN-PREPARATION.md)，日常及三包仍C41。下方为历史范围。

## 2026-10-14 候选检查：容量上限与保留空间更明确

串联检查报告增加 `sourceLimits` 和 `retention` 的新增最大作业预留估算；保留份数不当作实际副本数，理论资料上限不当作归档一定装得下。`check` 遇到容量不足或未核实锁返回1，保持只读；普通备份执行仍逐次检查。固定Node24.16的Mac44项、语法和类型通过，5GiB仅使用稀疏逻辑样本及模拟磁盘空间，不代表实机满额归档。新脚本未安装云端，Root配置指纹重新绑定、LinuxCLI及正式日程仍待；旧预算、密文和日程保持。[准确结果](STATUS.md)。下方为历史。

## 2026-10-13 新版正向补验

容量预检版ff47现已实际通过Linux三段维护、正常服务恢复与关闭；准确新作业密文人工取回Mac后，GCM、清单和独立恢复／四表摘要均通过。正式SSH／后台收件配置未变，此人工取回不标为自动送达；正式首次日程及满额／保留仍待。使用默认项目，准确ID、摘要和证据位置见[阿里云准备](ALIYUN-PREPARATION.md)。下方为更早阶段。

## 2026-10-13 实机补验：整链、Mac 收取和独立恢复

当前准备来源已实际完成原生Linux备份→加密→发布，再经只读SSH收取到Mac，GCM认证、准确清单和独立恢复／四表类型化核对通过。样本只有默认项目；临时bootstrap不随备份转移。正式只读流与Mac后台配置已接通，系统加载与17:17自然定时检查为真实SSH空列表；正式云端每日生成和首次日历运行仍未启用／验收。

旧验证配置、状态、密文和失败报告保留，身份不能混用。Mac正式收件使用AppSupport下的 `received-daily-20261013/`，状态为 `state-daily-20261013/status.json`，活动配置仍在 `config/pull.json`；原state／received不是当前正式流。备份验收、收件、认证解密与独立恢复是相互引用的独立记录，收件器的pending-local仍不冒充GCM通过或云端确认送达。实际文件、ID和准确未完成范围见[阿里云准备](ALIYUN-PREPARATION.md)。下方更早“正式流未接通”描述保留其当时范围。

## 固定备份串联维护入口

新版`check`附当前容量报告，新`run`在任何备份阶段前检查同盘的三个阶段与回执预留、旧材料、已绑定附件和WAL。明确容量拒绝为已核实的失败：阶段0、作业null，保存result／settled且释放锁；不是执行结果待核实。保留策略仍不自动删除旧资料，候选数量不保证实际最低保留数。只读SQLite协调文件造成的目录时间变化不作为资料变化，正式文件集合／主文件／非空WAL及其他元数据继续核对。该报告不能代替各阶段的真实归档校验；实际38项及Linux正常检查／拒绝／安装范围见[阿里云准备](ALIYUN-PREPARATION.md)。

`cloud-backup-pipeline.mjs`将原备份作业、发件箱及交付CLI连成一条固定链；配置及各输入由Root文件／准确摘要控制，CLI不提供合成身份、任意命令、时钟覆盖、清锁或开启准入。Object API的合成绑定仅供本机测试，所有记录明确`synthetic-stage-boundaries`，不能当作Linux验收。

```text
node scripts/cloud-backup-pipeline.mjs check --config ROOT_JSON
node scripts/cloud-backup-pipeline.mjs run --config ROOT_JSON
node scripts/cloud-backup-pipeline.mjs publish --config ROOT_JSON --attempt-id ORIGINAL_UUID
```

`check`只核程序、配置和来源，不运行阶段或创建状态。`run`需要现有批准窗口与已管理准入满足原作业条件，等待三段子进程真实关闭，核对准确作业、父配置、来源和密文后发布。已知发布失败挡住新备份；`publish`仅沿原核实作业补做加密／发布，不生成另一个备份。多次已知补发失败保留各自记录；已解决的原尝试不能再次补发。未知调用、输出、提交或锁保留停止，管理员必须按真实状态核实，没有自动接管。

持久result在锁释放前写入，其自身仍记录lockRetained=true；释放并同步后新增带resultSHA的settled，二者与无未知锁一起构成正常终态。settled或解除待发布链接写入不确定，不得仅凭result宣称完成。成功仅为awaiting-retrieval／GCM false／remoteAcknowledged false，Mac实际认证和恢复另行验证。deadline只协作发SIGTERM，既有服务恢复可继续收尾，进程关闭前不宣称退出；系统停止没有强杀预算。已安装的Linux日程仍关闭，准确证据与待办见[阿里云准备](ALIYUN-PREPARATION.md)。

## Mac 收件准备

用户已选择将异地副本保存在自己的 Mac，不新增存储服务。计划采用 Mac 主动收取：在线时检查并收取，离线时云端保留待收密文。当前已建立专用只读SSH收件身份，并实际验证云端到Mac的传输及主动断开后显式续收；现在另已安装用户级Mac启动项，并实际完成系统加载收件和日历自然触发复用；当前只绑定验证备份流，正式每日生成／交付链仍待接通。

新增 `scripts/cloud-backup-delivery.mjs` 只准备独立的**密文交付副本**。原发件箱仍保持目录0700、文件0600；不用硬链接、不改原权限、不把回执写进原箱。新交付根由发布账号所有，以专用只读组和SGID继承文件组；发布账号不加入该组。项目录先私有，完成核验、同步和关闭后，才变为目录0750、密文及描述0640；内部意图文件仍0600。

```text
node scripts/cloud-backup-delivery.mjs export --config ROOT_JSON --item-id SHA256
```

CLI 配置必须是真正的 root 所有、祖先不可写的固定文件，没有测试用所有者覆盖项。对象API的 `trustedConfig` 必须由调用者经可信管理渠道取得，字段校验本身不证明配置来源。

配置格式 `tongzhou-encrypted-backup-delivery-v1` 严格包含：`sourceOutboxRoot`、`deliveryRoot`、实际非root的 `publisherUid`、`deliveryGid`；`expectedOutboxConfigSha256`、`expectedOperationsConfigSha256`、`expectedSourceIdentity`、`expectedServiceConfigurationIdentity`、`recipientSpkiSha256`；`maxItemBytes`、`maxStoredBytes`、`minFreeBytes`。不接受程序、命令或额外字段，来源与交付目录不能重叠。

重复执行核对原项目和配置后复用；内容、身份或权限变动及未完成项目均停止，不自动覆盖。交付根的持久 `.export.lock` 串行保护容量，不接管未知锁。**读取方必须尊重该锁**，不能仅凭可见的0750目录或 `status:ready` 判断可取回。撤回不确定时保留锁；数据完成全部核验、同步和FD关闭后的清锁异常属于已提交后的清理问题，返回 `E_LOCK_RELEASE_UNCERTAIN`，不会撤回已提交内容。CLI此时为 `status:exported`、退出1；不能由退出1推定没有副本。

成功返回 `delivery:awaiting-retrieval`、`gcmAuthenticated:false`，仅表示等待收取。实际收件人仍须验证完整摘要及GCM认证；SSH通道、确认回执与调度分别验收。容量统计包括交付树中的失败材料、锁及目录，取逻辑字节和已分配块的较大值，再预留64KiB；磁盘须保留本次密文、该预留及 `minFreeBytes`。原箱和交付区有两份密文，正式预算还须计入原备份、恢复空间及Mac存储，不宣称七份大备份或5GiB附件满额能力。

本Mac固定Node24的43项针对性测试、语法和产品类型检查已通过；实际密码学、复制和故障场景为合成当前UID／GID。Linux异组继承、root配置CLI正向执行和收件身份的实机结果另记在 [阿里云准备说明](ALIYUN-PREPARATION.md)，不从Mac结果继承。

这一环节把已经完成并独立恢复核验的备份，准备成只能由指定收件人解密的文件。当前没有配置自动传送或外部提醒；`ready` 表示加密文件已准备好，`delivery: "not-configured"` 明确表示自动传送未配置。本次样本另有人工取回Mac并实际解密、恢复的独立证据。

## 只读交付、Mac收件与SSH传输契约

- `cloud-backup-delivery-reader.mjs`：固定root配置中的真实非root读取UID必须区别于发布UID，且属于实际交付组；无测试身份覆盖。只接受list／describe／read，每页最多50项、每段最多32KiB，反复校验发布锁、单链接／权限／准确描述和文件身份。原ready摘要按发件箱真实的`JSON.stringify(value, null, 2) + "\n"`重建，不能用紧凑序列化代替。CLI仅`--config ROOT_JSON`，输入逐行`{id,request}`，输出对应`{id,response}`，没有任意文件路径、删除、上传或确认接口。
- `cloud-backup-receiver.mjs`：`receiveEncryptedBackup(trustedConfig, {itemId, transport, signal?})`保存至当前用户的私有目录。配置固定交付／发件／作业／服务／来源／收件人身份及容量；逐段校验、同步数据和进度，已知中断后只能经显式新调用继续。未知锁、变动或提交状态不清保持停止；不抢锁。完整SHA及封装结构验证、独占发布和同步后仅给出`pending-local`回执；不解密、不确认云端送达、不删除备份。
- `cloud-backup-ssh-transport.mjs`：`createSshBackupTransport(trustedConfig, {signal?})`返回`request()`／`close()`。使用系统`/usr/bin/ssh`单进程、单个在途请求，固定`tongzhou-backup-pull`账号、`tongzhou-backup-reader-v1`命令和`tongzhou-backup-cloud`主机别名。配置仅包含format、host、port、user、hostKeyAlias、privateIdentityPath、knownHostsPath、expectedKnownHostsSha256、requestTimeoutMs；私有凭据必须在严格的ASCII绝对路径下，权限和文件身份前后核验。校验可信渠道取得的主机公钥文件SHA，禁密码、agent、钥匙串、代理命令、用户SSH配置和转发；控制器不读取私钥正文。

收件调用方须等待`close()`真实进程关闭／退出0，才能把此次网络调用作为成功证据。取消／超时只结束同一个子进程，没有自动重新认证或重连；同一次响应错误、重复id、额外内容、截断、错误退出均失败。固定路径不等于真实发行者证明，配置和主机公钥须经可信管理渠道保存。

服务器强制命令和限制公钥是独立部署前提，客户端选项不能代替服务器授权。当前实机用root所有的包装程序及配置、账号专属Match限制，已证明普通命令、SFTP和TCP转发被拒绝；该账号不能修改自己的公钥、程序、配置和交付文件，只能读固定的加密副本。限制配置和凭据均未打入发行包。

当前Mac针对性78／49／28及语法、类型通过，Linux实际读取和拒绝通过；专用UID992实机SSH两个会话完成124,322字节收件及32,768字节处续收，两个进程退出0。此证据不包含物理断网、系统睡眠、断电、后台日程或Windows。自动安装器／LaunchAgent、云端已送达确认、失败提醒及正式容量尚待完成；详细证据与位置见[阿里云准备](ALIYUN-PREPARATION.md)。

## 有界自动收件轮次

`cloud-backup-pull.mjs run --config PRIVATE_JSON [--notify-macos]`只发起一轮收件，不常驻、重连或执行云端备份命令。配置格式`tongzhou-encrypted-backup-pull-v1`，仅包括stateDir、maxItems（1–50）、maxRunMs（1–60分钟）、既有ssh和receiver两个固定配置。CLI配置及状态文件要求当前用户0600、可信祖先／私有父目录；stateDir不能与收件或密钥目录重叠。

每轮列举一页，验证准确ID顺序与下一页位置，逐项复用既有收件器并核对列表和回执，再等待SSH正常退出。只有整轮成功才保存下一页位置；到末页回绕，新出现且位于旧位置之前的项目在后续轮次发现。失败保留上轮位置，已知部分文件由下一次明确计划调用校验后续收。每次旧完整文件仍经摘要核验，不根据缓存标记跳过。

状态原子替换并同步，根锁串行；未知锁或持久化不确定时停止，不清理不明文件。状态文件必须结合无未结锁才能作为完成依据。失败不会据本地进程退出推定远端交付已确认，所有成功仍为密文收取／GCM false／remoteAcknowledged false。

可选macOS通知只使用固定文本，通过系统osascript请求；正常情况静默，相同可持久化失败去重，配置／未知锁等无法形成状态的严重异常仍提示检查。`notification:requested`只代表系统API接受请求，不能当作横幅已显示或用户已读。启动项不启用KeepAlive，按日历运行；当前实际已完成一次加载和一次日历触发，详见[阿里云准备](ALIYUN-PREPARATION.md)。本轮30项仅该协调层的合成服务边界测试，实际调度另有独立证据。

## 范围与用法

云端维护工具为 `scripts/cloud-backup-outbox.mjs`，固定归档辅助程序为同目录 `cloud-backup-archive.py`，加密由 `cloud-backup-envelope.mjs` 的 recipient v3 接口完成。它们独立于网页、Agent 执行许可及日常安装包，不调用模型，不启动或停止网站，不删除原备份。

仅接受管理员保存并固定摘要的配置和指定历史作业：

```text
node scripts/cloud-backup-outbox.mjs prepare --config ROOT_JSON --job-id UUID
```

配置格式为 `tongzhou-encrypted-backup-outbox-v1`，字段严格限定如下：

| 字段 | 含义 |
|---|---|
| `operationsConfigPath`、`operationsConfigSha256` | 原备份作业配置及准确摘要 |
| `expectedSourceIdentity`、`expectedServiceConfigurationIdentity` | 原程序与服务配置身份 |
| `recipientPublicKeyPath`、`recipientPublicKeySha256`、`recipientSpkiSha256` | 指定收件人的 RSA3072 公钥及文件、SPKI 身份 |
| `outboxRoot` | 服务账号独有的 0700 发件箱目录 |
| `maxJobBytes`、`maxStoredBytes`、`minFreeBytes` | 每份、总存储及磁盘保留空间上限 |
| `archiveHelperSha256` | 固定 Python 辅助程序摘要 |

网页不接受程序路径、命令或任意密钥。配置、程序、公钥必须位于可信目录；公钥文件只接受 canonical SPKI，不能把私钥自动转换成公钥。收件人私钥只留在接收端。

## 准备和恢复规则

1. 按旧 Ops v1／v2 的固定格式，核对身份、作业终态、完整备份清单、核心回执及独立恢复摘要。在线维护 v2 还核对固定源码／配置、原管理结果及其核心回执；历史源码只读，不执行。未知锁、对应失败告警或不符记录会停止。
2. 先持久保存 `intent.json`，再做两轮固定 UTF-8 PAX 归档。第一轮计算长度和摘要，第二轮直接进入加密；逐文件与完整树前后核对，等待实际 Python 子进程关闭。发送端没有明文 tar 或 AES 密钥文件。
3. AES256-GCM 的随机密钥只存在内存，RSA3072 OAEP-SHA256 将它封装给固定收件人；作业、配置、程序、清单身份都纳入认证绑定。密钥缓冲区在结束时清零。
4. 密文和目录同步后，核对实际文件，再发布 `ready.json`。项目录正常只有 `intent.json`、`backup.tzenc`、`ready.json`，文件 0600、单链接。
5. 重复准备核对原文件、绑定和摘要后复用，不再生成一份。只有意图、内容被改动、目录替换或提交结果不确定时，保留材料并报错，不自动覆盖或重试。

发件端的 `inspect` 只证明结构和固定摘要匹配，返回 `gcmAuthenticated:false`。接收端必须通过可信途径取得 `ready` 的预期绑定和密文摘要，用私钥执行实际 GCM 验证，再按完整清单核验、在独立目录恢复。加密认证本身不能证明发行者身份，不能将外部提供的任意回执当成可信来源。

## 已验证及限制

Mac 固定 Node24 的 recipient v3 测试 39/39、原 v1／v2 测试 29/29、发件箱测试 32/32 和产品类型检查已通过。发件箱测试真正执行 Python、加密／解密、清单核对及独立恢复；服务、PID1 与维护回执使用明确的合成样本，不能代替 Linux 实机或周期运维验收。

相关检查包含中文／空格与合法长路径、旧格式、重复复用、取消、改动、链接／权限、存储不足、目录替换和提交时关闭失败。没有重新跑整个业务／页面回归。Windows 不作为此 POSIX 云端维护工具的已验证环境；用户的 Windows Agent 接入另行验收。

实际阿里云 Linux 补验 `t-bj06zuzcmyxdb0g` Root0（2026-10-13 06:58:33–06:58:37 CST）：服务 UID994:GID991 运行首次准备及重复复用，两 CLI 正常关闭／退出0；首次两 Python 归档子进程退出0。生成124,322字节密文，第二次三文件的字节与元数据一致；原数据、成功作业、操作记录及管理目录保持，管理许可文件仅核元数据。13单元关闭、两timer禁用、4330／4331／2450无监听。此次只准备加密包，没有新触发业务备份、云端解密、取回Mac、接收端恢复、周期启用或网络传送。

大量目录受系统文件描述符上限约束，尚未做大规模验收。每日触发、自动传送、外部失败提醒及正式备份容量仍须在准确配置和接收端就绪后验收。实际云端结果及文件位置统一记录在 [阿里云准备说明](ALIYUN-PREPARATION.md)。

本次v3实机样本随后已通过8次只读Root0取回Mac，密文完整SHA一致；固定Node单次解密／PAX／既有restore／只读核验四子进程实际关闭／0。真实GCM及绑定、manifest v14、schema21、全部17业务对象／其中9指定对象、成果及附件字节与引用通过，历史cold identity一致。私钥只留Mac、元数据保持；427固定输入前后核对。没有配置自动传送、周期或提醒，也不是本人账号／Windows／Mac云网页验收。准确位置和证据见上述阿里云说明，前文“尚未取回”为实机准备阶段的历史状态。

接收端另做一次只读全表核验，实际退出0：schema定义及四表全部类型化行／列定义摘要相同（objects17、conversation_entries1、events0、sqlite_sequence1），源／恢复树和文件保持。该检查不再运行restore、不读取私钥，原始回执独立保存。
