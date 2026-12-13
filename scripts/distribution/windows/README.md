# Windows 准备入口

包根的 `开始使用-Windows.cmd` 用 Windows 自带 .NET Framework 编译器将 `bootstrap/Bootstrap.cs` 编译到当前用户 AppData 根目录中新建的随机私有目录，再打开中文窗口。首次写入前用固定系统 PowerShell 只读审计 NTFS、AppData 所有者与 ACL，并拒绝路径所有祖先的重解析点；不复用可能被改动的 `Tongzhou/bootstrap` 父目录。无需提前安装 Node 或运行 `.ps1` 文件；不修改执行策略、系统 PATH，不申请管理员权限。

`0.2.0-preview.2` 修正父目录只读权限误判：AppData 中其他账号或组可保留标准 `ReadAndExecute | Synchronize` 子集，未知权限、写入、删除、改权限或改所有权仍拒绝，不按组名特许。新建的同舟准备目录在任何编译／日志写入前去掉继承权限，并再次核对受保护 ACL；这里只允许本人、SYSTEM、管理员。C# 启动器与实际资料目录继续执行原严格私有检查，不修改 AppData 根的权限，不删除 `CodexSandboxUsers` 或其他系统组。

CMD 源统一为纯 ASCII 与 CRLF，中文留在原生准备窗口，避免批处理错误提示被当成命令。只读审计输出 `TZ_AUDIT` 失败类别和阶段，不再完全隐藏 PowerShell 错误；检查失败仍不继续编译、下载或运行任务。

`0.2.0-preview.3` 修正 PowerShell 7 经 Node/CMD 启动系统 PowerShell 5.1 时的模块路径继承问题：仅在检查子进程设置其自带模块目录，不修改用户或系统环境变量。设备目录与接入票检查采用同样隔离，保留原 NTFS/普通路径校验。`TZ_CONNECT_STORAGE` 表示本次在读取票之前的目录预检失败；`TZ_CONNECT_LOCAL` 表示本次尚未发出申请的准备失败。发出申请后的通信、响应或本机保存失败仍标记待核实，不重复申请或自动清除身份。

点击“准备并启动”才联网下载固定官方 Node 24.16.0 x64 ZIP；校验 ZIP、`node.exe` 和后续运行环境文件清单。当前只支持 Windows 10 2004 或更新及 Windows 11 x64；ARM64 和 32 位不会尝试下载。程序/版本/资料位于 `%LOCALAPPDATA%/Tongzhou/workbench`；安装、升级和回退由统一 `control.mjs` 执行，GUI 不覆盖旧源码或旧数据。保持窗口打开，停止或退出通过监督器 stdin 正常关停；不按 PID 杀进程。

首次建号凭证只放在窗口中的密码框，可本人点击显示；不会存日志。已有账号首次迁移可选择旧版 `.local`，先本人确认旧服务和设备执行器已停；程序只备份恢复到新副本。升级后的新资料保留，回退不会自动合并到旧版。Agent 安装、登录、无正文检查和真实验收仍分别处理。

准备包可解压到 D/E 盘的中文或空格文件夹，入口使用它自己的实际位置，不要求 `Product Creation` 名字或 C 盘源码目录。数据默认放用户 AppData，是与下载位置分开的稳定目录。回退成功后本窗口主按钮改为“启动当前版本”，再次点击只启动已经选定的旧版。重开新版包再点准备时，如果当前版本与包不同，窗口默认推荐“启动当前版本”，只有明确选“准备此包并切换”才准备切换；包已在保留历史中则引导从准确版本记录恢复，不重新安装覆盖。

该源码入口尚未做 Windows 实机编译、GUI、组织策略、NTFS、自定义盘符/中文/空格路径及正常退出验收。Mac 回归只检查源码保护合同，原生 smoke 在 Windows 才运行。当前不下载 SDK 或编译器到 Mac。组织策略或 AppLocker 拦截系统编译器/程序时，明确停下；不关闭防护或绕过策略。清单是文件完整性检查，不是发布者签名，应从可信私人仓库/准备包取得。

固定运行环境来源：[Node 官方 SHA-256 清单](https://nodejs.org/download/release/v24.16.0/SHASUMS256.txt)。系统组件依据：[Microsoft .NET 与 Windows 对应版本](https://learn.microsoft.com/en-us/dotnet/framework/install/versions-and-dependencies)、[Microsoft C# 命令行编译器](https://learn.microsoft.com/en-us/dotnet/csharp/language-reference/compiler-options/)。
