# 同舟（Tongzhou Workbench）

> **项目状态：已归档 / 参考实现（Archived · Unmaintained）**
>
> 「同舟」是作者从零开始实践的第一个大型全栈项目——一个**本地优先（Local-First）的多人与多 AI 协作工作台**，从 2026 年 9 月迭代至 `v0.3.0-preview.64`（C64），包含 280+ 业务源码模块、340 个测试文件与 4,300+ 自动化测试用例。
>
> 由于同时适配多个闭源/半闭源本地 Agent 客户端的维护成本过高，以及个人主体难以承载公网聊天与在线 AI 交互服务等现实边界，本项目已停止迭代并以 MIT 协议开源归档，希望能为正在探索 **本地 AI 工作台、MCP/ACP 协议编排、多人协作与安全原件写回** 的开发者提供思路与架构参考。

---

## 核心理念与架构亮点

同舟试图回答一个问题：**“平时像聊天软件一样自然沟通，需要时能明确把资料打包交给不同 AI 执行、产出不可变版本，并安全审阅写回本地原件。”**

- **对话与协作工作台**
  - 单侧栏导航 + 中央对话主体 + 右侧工作/成果栏；支持好友、私聊、群聊、项目树管理、引用回复、草稿跨项目隔离与刷新恢复、`@` Agent 键盘选择、个人主题与多图背景图库。
- **多形态 Agent 与模型接入**
  - **原生协议适配层**（`apps/worker/`）：探索并实现了对 Codex、Hermes、Qoder CN、ZCode、DeepSeek Harness（DSH）等客户端的受控接入、进程生命周期管理与离线/无正文诊断。
  - **通用外部协作网关**（`apps/server/src/agent-gateway*.ts`、`agent-mcp.ts`、`agent-oauth.ts`）：支持短时接入票、Skill 引导与标准 MCP / OAuth 协议，让外部 Agent 在明确授权下领取任务并回传草稿。
  - **直连模型 API**：支持多协议 API 配置，密钥经独立加密保存在本机 `.local/api-secrets/`，不进 SQLite 也不进入业务备份。
- **成果版本链与安全原件写回**
  - 每次 AI 执行生成**不可变版本**并记录父版本与 SHA-256 摘要，支持双分支同题多 AI 方案对比（Diff）、批注修订、串行 Goal 接力（受控步数与时限）以及完整交付 ZIP 导出。
  - **并发原件保存保护**（`packages/local-files/` + `scripts/distribution/mac/preserve-file.c`）：写回本地原件或修改配置文件时通过目录 FD 与独占捕获防止静默覆盖用户文件。
- **跨设备出站配对与运维工具链**
  - 本地执行端采用主动出站配对架构，支持 24 小时本地任务许可与防重复执行日志（`device-run-journal.ts`）。
  - 附带独立无依赖的密码保护下载门户模板（`apps/download-portal/`）、加密冷备份封装工具（`scripts/cloud-backup-envelope.mjs`）以及 Mac Swift / Windows 分平台环境准备器源码（`scripts/launcher/`、`scripts/distribution/`）。

---

## 技术栈与仓库结构

| 目录 | 职责与核心技术 |
| --- | --- |
| `apps/server/` | 协作后端：Fastify 5 + SQLite（schema v23）+ Yjs / Hocuspocus + MCP SDK + Zod 4 |
| `apps/web/` | 前端工作台：React 19 + Vite 7 + CodeMirror 6 + Lucide React |
| `apps/worker/` | 本地执行器与 Agent 适配层：ACP / NDJSON / MCP stdio / HTTP API、密钥加密、隔离浏览器容器验收 |
| `apps/download-portal/` | 零外部依赖的独立密码保护安装包下载门户模板（Node.js 内置模块 + scrypt + CSRF/限流/SHA-256 校验） |
| `packages/contracts/` | 前后端与设备端共享的 24 个契约与校验模块 |
| `packages/local-files/` | 本地原件与配置并发保存保护协议 |
| `packages/examples/` | 无外部依赖的静态演示样本 |
| `scripts/` | 启动器源码（Swift / C / Windows 脚本）、打包分发、备份恢复与验证脚本 |
| `tests/` | 单元测试、集成测试、Python 校验测试与 Playwright E2E 脚本 |
| `docs/` | 精选架构文档、架构决策记录（ADR）与早期产品/Agent 架构调研（`docs/research/`） |

详细模块边界见 [docs/STRUCTURE.md](docs/STRUCTURE.md)。

---

## 快速开始（本地开发与运行）

环境要求：**Node.js >= 22.13**（推荐 24.x），Python 3（用于运行部分校验脚本）。

```bash
# 1. 安装依赖
npm install

# 2. 检查接入客户端产物、类型检查与前端构建
npm run agent:client:check
npm run typecheck
npm run build

# 3. 启动本地协作工作台（默认监听 127.0.0.1）
npm run dev
```

常用测试命令：

```bash
# 运行独立密码保护下载门户测试（零外部依赖）
node --test apps/download-portal/server.test.mjs

# 运行 Vitest 业务测试与 Python 单元测试
npm test

# 运行 Playwright 端到端测试（需先准备浏览器）
npm run test:e2e
```

> **提示**：本地运行数据默认存放在 `.local/`（已被 `.gitignore` 排除），环境变量参考 [`.env.example`](.env.example)。接入本地原生 Agent 时，需要你在本机自行完成对应官方客户端的安装与登录授权。

---

## 预发行准备包（C64 Archive Release）

最终归档快照 [`v0.3.0-preview.64`](https://github.com/xianxiamanyou-design/tongzhou-workbench/releases/tag/v0.3.0-preview.64) 提供三个平台的独立试用准备包及 `SHA256SUMS.txt`：

| 平台 | 文件 | 解压后启动入口 | 实际验证边界 |
| --- | --- | --- | --- |
| Mac Apple 芯片（arm64） | `Tongzhou-0.3.0-preview.64-darwin-arm64-...zip` | `同舟准备与启动.app` | 控制程序独立准备/启停/重开与非空备份恢复通过；原生按钮全点击流及新版真实 Agent 任务未重验 |
| Mac Intel（x64） | `Tongzhou-0.3.0-preview.64-darwin-x64-...zip` | `同舟准备与启动.app` | 包结构与跨架构编译核对通过；Intel 真机首装未实测 |
| Windows x64 | `Tongzhou-0.3.0-preview.64-win32-x64-...zip` | `开始使用-Windows.cmd` | 包完整性核对通过；Windows 真机首装与自动配置写回未放行 |

> **说明**：这些 ZIP 是运行环境准备包（首次准备会按清单下载固定 Node 运行时及依赖），并非单文件离线程序；Mac 启动器未经过 Apple Developer ID 公证，使用前请先核对 `SHA256SUMS.txt`。详情见 [docs/RELEASE-C64.md](docs/RELEASE-C64.md)。

---

## 精选文档导航

- **架构与关键决策**
  - [工程目录与模块职责](docs/STRUCTURE.md)
  - [ADR 0001：聊天体验、AI 对比分支与连接管理](docs/decisions/0001-chat-branches-and-connections.md)
  - [ADR 0002：朋友内测与本地执行端架构](docs/decisions/0002-friends-pilot-and-local-executor.md)
- **核心子系统设计**
  - [统一 Agent 接入（MCP / OAuth / Skill）](docs/AGENT-GATEWAY.md)
  - [主流 Agent 与模型 API 接入研究](docs/AGENT-API-ACCESS.md)
  - [好友、私聊/群聊与共同工作](docs/SOCIAL-COLLABORATION.md)
  - [本地工作副本与原件写回](docs/LOCAL-WORKSPACES.md)
  - [本地与云端协作边界](docs/LOCAL-CLOUD-COLLABORATION.md)
  - [独立密码保护下载门户模板](apps/download-portal/README.backend.md) · [设计边界](docs/DOWNLOAD-PORTAL.md)
  - [加密备份发件箱](docs/ENCRYPTED-BACKUP-OUTBOX.md) · [云端部署参考](docs/CLOUD-DEPLOYMENT.md)
  - [背景与个人图库](docs/BACKGROUND.md) · [插件与上游更新机制](docs/PLUGINS-AND-UPDATES.md)
- **早期调研与产品思考（`docs/research/`）**
  - [综合改进方案 v0.4](docs/research/项目方案-v0.4.md)
  - [多模型接入与团队工作流 / Skill 设计](docs/research/多模型接入与团队工作流-Skill设计.md)
  - [常用 Agent 架构调研与可用性落地方案](docs/research/常用Agent架构调研与可用性落地方案.md)
  - [互联网调研与开源项目深度总结](docs/research/互联网调研与开源项目深度总结.md)
  - [用户反馈逐项讨论与实施取舍](docs/research/用户反馈逐项讨论与实施取舍.md)
  - [项目规划与讨论纪要](docs/research/项目规划与讨论纪要.md)

---

## 许可证与第三方素材说明

- 本仓库第一方源码采用 **[MIT License](LICENSE)** 开源。
- 内置 5 张背景摄影图片使用 Unsplash 许可，来源与署名信息见 [`apps/web/public/backgrounds/ATTRIBUTION.md`](apps/web/public/backgrounds/ATTRIBUTION.md)。
- 外部 Agent 客户端（Codex、Hermes、Qoder、ZCode、DSH 等）及其底层模型服务均受各自官方条款与许可约束，本仓库不包含任何第三方闭源客户端、账号凭据或运行数据。
