# Magpie：Agent 配置管理借鉴

2026-10-14 后续：统一配置层已在 C39 候选独立实现（`apps/server/src/agent-config-adapters.mjs`），包括格式转换、原项保存、冲突／恢复和本机 MCP 桥。Mac 两种实际客户端完成零模型读取／发现；其他格式、Windows、模型交付与日常迁移的边界见 [统一接入](AGENT-GATEWAY.md)。未安装、直接嵌入或复制 Magpie 源码。下方“只读研究”为 10 月 12 日原记录。

2026-10-12，仅只读调研；没有安装、运行或集成 Magpie，没有读取本机 Agent 登录信息。参考固定上游版本 `34ce89945ba864e67d285db8fd7f270a18ddea24`。

Magpie 官方定位为多个 Agent 的模型／供应商配置与本地网关管理，同时管理 MCP 和 Skill。它对同舟有帮助，主要在减少用户配置步骤和适配器重复工作。[官方中文说明](https://github.com/yetone/magpie/blob/34ce89945ba864e67d285db8fd7f270a18ddea24/README.zh-CN.md)

## 值得借鉴的三项

1. **只管理自己写入的设置。** 自动配置保留用户其他配置、注释和权限；修改前记录原值，失败可恢复。适合补强同舟“一次授权后由 Agent 自行配置”的流程。[配置写入源码](https://github.com/yetone/magpie/blob/34ce89945ba864e67d285db8fd7f270a18ddea24/internal/library/mcp.go#L939)
2. **同一服务定义，转换成各 Agent 的格式。** 将差异集中在配置适配器，明确检查支持的通信方式，不让接入提示词不断增加产品分支。[能力与格式检查](https://github.com/yetone/magpie/blob/34ce89945ba864e67d285db8fd7f270a18ddea24/internal/library/mcp.go#L100)
3. **分别说明配置、连接和会话状态。** 区分“设置被外部更新覆盖”“连接仍在”“需要新开会话”，提供对应恢复操作；同舟的准确运行版本和候选验收仍独立执行。[Agent 契约](https://github.com/yetone/magpie/blob/34ce89945ba864e67d285db8fd7f270a18ddea24/internal/agent/agent.go#L95)

以上是根据源码与同舟现状作出的适用性判断，尚未验证实现效果。优先安排配置适配器的小范围实验，不直接嵌入整个程序或为本轮新增安装。

## 需要保留的边界

模型配置成功不等于能够领取同舟任务、调用另一台电脑、访问私人项目或提交准确成果；也不能解决 ZCode 官方账号 `no_plan`。Magpie 说明中的自动发现订阅登录信息、静默账号／模型切换和自动更新不能直接沿用：同舟仍需要明确的账号授权、准确运行绑定、任务确认和未知状态停止。此为产品兼容判断，不声称 Magpie 本身存在安全缺陷。

上游许可证为 MIT。若后续实际引用源码，记录准确文件、版本及修改，并保留版权与许可；本次仅借鉴设计，未复制实现。[许可证](https://github.com/yetone/magpie/blob/34ce89945ba864e67d285db8fd7f270a18ddea24/LICENSE)
