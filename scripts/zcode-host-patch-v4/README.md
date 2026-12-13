# ZCode 独立 Host 实验补丁 v4

固定官方提交 `29628c9acdb81b703bbd4080c207a0e7ce5e276e`。六个上游公开文件逐一核对原始哈希，在独立目录完整重放补丁，再核对修改后哈希。上游许可与声明沿用 v3 的准确固定副本；v1、v2、v3 保留原字节。

v4 修复受控 MCP 会话的地址格式不一致：平台使用 `file:` URL 加载固定的 tsx loader，v3 的 Host 检查仍期待普通文件路径，导致带工具的文稿／代码会话在创建客户端前被拒绝。现在 Host 用 `pathToFileURL(...).href` 构造同一个准确地址；可执行文件、完整参数、环境变量、工具名单及后台行为仍须严格匹配，普通路径和额外参数继续拒绝。

v3 的受控 MCP scheduled／started 展示字段保持不变。没有新增工具权限、原生工具投影、官方 MCP 权益投影或 Skill 事件，不声称覆盖全部 ZCode 协议。

Host 源码须位于平台 `.local/<host目录>/`，依赖平台 worker 守卫及官方固定构建依赖，不是独立安装包。不包含登录凭据或业务数据。

离线边界回归：`tests/zcode-tool-session.test.ts` 从实际 v3／v4 补丁提取创建客户端前的检查片段，使用平台真实会话生成器和真实权限守卫，复现旧格式拒绝，并检查新 URL 接受、普通路径拒绝、额外参数拒绝。不会构造 Host、Agent 客户端或调用模型。工具事件夹具可另执行 `node --import tsx scripts/zcode-host-patch-v4/verify-tool-schema.ts .local/<host目录>`。

`manifest.json` 的 `replayVerified` 仅代表固定上游源码的离线补丁回放；`realTaskVerified` 保持 `false`。v3 的历史真实任务结果不转作 v4 的当前验收。部署新 Host 后仍需重新核对实际运行时，并分别进行受控会话和真实任务验收。
