# 本机工作副本：使用与验证范围

截至2026-10-21，本模块已随C61.1进入这台Mac的日常程序；原程序、资料与恢复副本保留。真实Agent修改、人工采纳及写回的完整流程仍待验收，不能只凭按钮出现就认定可日常使用。Windows公共原件写回尚未开放，Windows组件实验不等于完整流程通过。[当前版本与安装说明](C61-PACKAGES.md) · [准确验证记录](C61-CONTINUITY.md)。

本模块把原目录留在本人电脑。云端只能保存 `bindingId`（目录标识）、`copyId`、设备／所有者、白名单、基线清单及哈希；原目录、工作副本根、备份与实际路径仅写入设备私有目录的 `local-workspaces/`。登记与写回 API 不得挂到云端路由。

## 本机使用

新版源码准备窗口已有“本机工作副本”按钮：Mac打开系统Terminal，Windows打开Node交互控制台，随后显示系统目录选择器。只运行已安装版本的固定目录登记命令，不启动Agent，也不会代填确认。顶层`设备端-Windows.cmd`的C菜单也可进入。按钮需已有设备配对及正在运行的当前安装；没有新版安装时，可在本机终端执行：

```sh
npm run device -- workspace register
npm run device -- workspace share <bindingId>
npm run device -- workspace list
npm run device -- workspace copy <bindingId>
npm run device -- workspace inspect <copyId>
npm run device -- workspace propose <copyId>
npm run device -- workspace writeback <copyId>
npm run device -- workspace recover <copyId>
npm run device -- workspace discard <copyId>
```

`register`逐项输入原目录、已存在的独立工作副本根与相对文件路径，中文和空格可用；最多30个文件、总计256KiB文本。原目录与副本根必须属于当前系统用户，且不能互相包含，也不能包含私有登记目录。`choose`可替代`register`，仅这个明确子命令会调用Mac／Windows系统目录选择器；默认不会弹窗。Linux使用手动输入。Windows要求普通本地盘符，不允许UNC、ADS、重解析点及系统保留名称。

登记须在线核对当前设备所有者。保存本机登记后，会另问是否“确认上传选定正文”；拒绝后只保留本机登记，后续可用`share <bindingId>`单独确认上传。上传只包含白名单相对路径及选定文本，不包含实际目录。缺失的白名单文件不伪造成空文稿上传。已登记副本的查看、确认写回及恢复可以使用匹配设备的私有身份离线进行。目录选择不授予Agent模型或执行许可，也不自动把文件发到云端。

有Git元数据时创建独立的detached worktree，只放入选定文件；保留原目录未提交的选定文件内容。没有Git时复制白名单，不初始化Git。Git未安装、仓库损坏或没有初始提交会明确失败，不自动退化为普通复制。新副本不会读取未选定的隐藏凭据、依赖缓存或整个工程。

`list`同时列出本机登记与副本的随机ID，`inspect`可查看该副本关联的云端运行。`propose`固定成果差异后停止该副本的工具写入。`writeback`展示准确差异，必须在本机输入“确认写回原目录”。确认时核对全部选定原件与基线，遇到外部变化立即停止。写回前把原值、原权限与拟写入内容持久化并flush；正常失败尝试恢复，中断由`recover`恢复，遇到中断后的外部修改继续阻止覆盖。设备v2任务创建的副本同时绑定准确runId/taskId；写回在本人确认之后重新取得当前已采纳版本证据，必须是该运行的成果，且文稿哈希与冻结副本一致。未采纳、采纳了别的运行或已修改正文均拒绝；这个要求也由本机store强制执行。成功回执使重复确认不会再写一遍。同一登记的非终态副本阻止再创建副本。冲突／失败记录和工作树保留，恢复不运行模型，不自动删除用户副本。放弃尚未写回的副本可使用`discard`：必须本人明确确认；云任务副本还须在线核对该准确运行已成功、失败或停止，运行中及待核实状态继续阻止。放弃保留副本文件和记录，只解除后续执行／写回许可。已有写回意图须用`recover`，不能通过放弃绕过原件恢复。

## 集成接口

`apps/worker/src/local-workspace.ts`导出`LocalWorkspaceStore(privateDirectory, {ownerId, deviceId, test?})`：

- `register({originalDirectory, copyRoot, files})`返回云安全登记；`createCopy(bindingId)`返回基线清单。
- `publicBinding`／`publicCopy`只返回公开契约；`localDirectory(copyId)`只供本机适配器取得cwd，不能序列化到云端。
- `tools(copyId, ownerId, {baseManifestHash, files}, documentOnly=true)`返回受控工具函数，结果为`{result, copyId, baseManifestHash, manifest}`。支持list/read/write/delete；test只在`documentOnly=false`且提供固定、同步的本机test实现时开放，不接受云端命令。
- `registrationSnapshot(bindingId)`返回明确选定文本与基线；只有本人确认后才能调用`DeviceClient.registerWorkspace`上传。
- `setRun(copyId,{runId,taskId,documentPath})`由本机resolver绑定固定任务；`execution(copyId)`返回关联ID。
- `propose`／`diff`固定并展示成果；`confirmWriteback({copyId, proposalHash, ownerId, confirmation:'WRITE_BACK',adoption?})`仅供本人明确确认的本机流程；`recover`使用持久化意图恢复原值。
- `discard({copyId,ownerId,confirmation:'DISCARD_COPY',run?})`供本机明确放弃，run-bound必须提供当前设备认证的终态`runStatus`证据；不删除副本或修改原件。
- `LocalWorkspaceStore.openExisting(privateDirectory, deviceId)`只打开匹配该设备的既有私有身份，供离线恢复使用。

受控工具每次操作前后重新读取私有登记和副本状态，并核对目录身份、文件白名单、符号链接、硬链接、文本大小及疑似凭据。每个登记有排他锁；进程中断后须确认旧进程已退出才能恢复，不自动重试。该锁不约束用户的其他编辑器；写回和恢复都会再次检查实际文件内容。

## 已验证与限制

C58引入的成果起点保护已包含在C61.1：绑定本机目录之前已经采纳的云端文稿会保留，但它未必以这次导入为基础，不能直接写回该目录。取回列表只显示以本次导入为基础且通过完整性检查的成果；正常旧稿不再挡住同目录其他合格成果，也不会被改成“未采纳”。来源损坏、缺失基础版本或父版本异常仍会明确停止，不能通过重新绑定绕过。

合成目录验证覆盖中文／空格、非Git、已有Git及Git子目录、白名单、身份边界、冲突、真实子进程中断、持久化备份恢复及重复写回。未触发真实系统目录弹窗，未读取日常原目录，未调用模型或提交源码。Mac完整Swift源码类型检查通过；实际Swift终端参数生成器经编译及合成shell执行，验证中文、空格、引号、命令替换字符保持为字面参数，并移除Node预加载。未实际点击原生GUI或触发Terminal自动化授权。

Windows代码使用系统PowerShell检查目录所有者及重解析点，私有记录沿用NTFS ACL检查。独立Windows普通账号已完成文件保护、显式恢复及结果核对的组件实验，准确源码与各批证据保存在C61记录；公共原件写回仍未开放，上层接线、本人Windows及断电持久性待验。不能运行旧实验脚本来重放未知操作。

设备v2先完成原有本机运行许可／固定策略检查，再验证目录白名单与基线；云端document.md映射到选定的一个可写md/txt文件，云工具授权成功后才同步本机副本。v1保持临时目录行为；v2缺少私有目录登记时拒绝，不开放原生文件或额外命令。Node在Windows不提供目录fsync，组件的文件flush和恢复记录不能当作目录持久性或断电保证。通用文件系统不能阻止同一系统账号的恶意并发替换；文件检查与原子替换用于本机正常协作，不构成操作系统沙箱。新建文件恢复后可能保留空的父目录。Git工作树的`.git`指针只在本机，不向云端传递；未选定文件不会被检出。
