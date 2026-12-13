# ZCode 独立 Host 实验补丁 v3

固定官方提交 `29628c9acdb81b703bbd4080c207a0e7ce5e276e`，六文件补丁已在新目录重放并核对哈希，保留上游许可；v1/v2不覆盖。

在v2基础上增加受控MCP scheduled/started事件的display、readOnly、sideEffectScope。只接受本实验所需mcp_tool展示结构，保持严格校验；字段只是展示元数据，不授予工具权限。未开放原生工具投影、官方MCP权益投影或Skill事件，本补丁不声称覆盖全部ZCode协议。

Host源码须位于平台 `.local/<host目录>/`，依赖平台worker守卫及官方固定构建依赖，不是独立安装包。不包含登录凭据或业务数据。

离线回归：`node --import tsx scripts/zcode-host-patch-v3/verify-tool-schema.ts .local/<host目录>`。覆盖6种正常工具生命周期夹具与7种非法字段夹具，不启动Host或模型。

构建、类型检查、40项ZCode专项通过；随后经单独批准加载修复，真实文稿write document.md一次并正常结束，文件哈希与工具证据一致。首次失败记录保留；代码和正式业务集成仍未验收。
