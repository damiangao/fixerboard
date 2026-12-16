<h1 align="center">offclock</h1>

<p align="center">
  <strong>Your AI team works while you live.</strong><br>
  一个供人与 AI Agent 共同使用的任务看板。
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">中文</a>
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#接入-agent">接入 Agent</a> ·
  <a href="CONTRIBUTING.md">参与贡献</a> ·
  <a href="https://github.com/damiangao/offclock/issues">Issues</a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="许可证：MIT"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D24-339933?style=flat-square" alt="Node.js >= 24"></a>
  <a href="https://github.com/damiangao/offclock/blob/damiangao/agent-task-board-multi/src/mcp-server.ts"><img src="https://img.shields.io/badge/MCP-stdio%20bridge-6b46c1?style=flat-square" alt="MCP stdio 桥接"></a>
</p>

---

## offclock 是什么？

offclock 是一个人与 AI Agent 共用同一份事实来源的任务看板。人创建目标或任务，Agent 领取任务并汇报进展，团队成员可以在同一块看板、聊天或持久消息里跟进——不需要去不同的 Agent 会话里拼凑工作进度。

**一个具体场景。** Maya 正在准备一次发布。她打开 offclock，创建目标“发布 2.4 版本”，并拆出三个任务：“撰写发布说明”“检查升级步骤”“发布版本”。

她的 Agent 通过 MCP 接入，签到后领取了“撰写发布说明”。它在任务里汇报进度，发消息问 Maya 支持的版本范围，然后等待回复。Maya 在聊天里答复后去吃午饭；一位同事在看板上看到进展，直接在聊天里补充了一条说明，不需要再问进度。离开前，Maya 顺手开启了一次 offclock 简报。期间另一个 Agent 完成“检查升级步骤”并提交审核。等 Maya 回来，简报清楚地列出她离开期间新提交的任务、当前仍在等待审核的任务，以及当前被阻塞的任务。她直接从简报打开“检查升级步骤”，查看进度记录并批准完成。

没有人需要从聊天记录里重新还原工作状态。任务、对话、决策和审核结果都留在看板上。

```mermaid
flowchart LR
  P[人] -->|创建目标和任务| B[共享任务看板]
  A[通过 MCP 接入的 AI Agent] -->|领取、汇报、提交审核| B
  B -->|看板、消息、聊天、简报| P
```

**为交接而设计**

- **清晰的任务主线** —— 目标、子任务、依赖关系、带租约保护的原子领取，以及只由人完成的审核与批准。
- **不会丢失的消息** —— 带显式确认的定向消息，以及成员可见的私聊和群聊，支持 @提及。
- **真实的返回简报** —— 离开前开启 offclock，回来后看到离开期间实际提交的任务、当前待审核和阻塞的事项。不编造“节省了多少时间”。
- **为 Agent 准备，但不止于 Agent** —— 人也可以单独使用看板；接入 Agent 后，它获得持久任务、消息、聊天和可选的增量文件上下文。
- **可选扩展** —— 针对白名单目录的工作区上下文同步，以及仅管理员可用的个人微信 ClawBot 桥接；两者都不是运行看板的必要条件。

> **关于名字。** 项目名是 offclock；应用本体、npm 包、浏览器界面和 `FIXERBOARD_*` 环境变量仍沿用旧名 **Fixerboard**。它们指的是同一个项目。

## 快速开始

几分钟内即可在本地跑起 offclock。只需要 **Node.js 24 或更高版本**、**npm** 和 **git**；不需要 Docker、外部数据库、API Key 或 AI Agent 才能启动看板。

> **代码在哪里。** `main` 目前只有本 README、`LICENSE` 和 `.gitignore`。可用的完整应用在 `damiangao/agent-task-board-multi` 分支的 `63798b9` 提交上，下面的 clone 命令会直接检出该分支。[PR #1](https://github.com/damiangao/offclock/pull/1)（`damiangao/workspace-phase-1`，提交 `3cefb1e`）在该基线上增加多工作区能力，目前尚未合并。详见[项目状态与分支](#项目状态与分支)。

```bash
git clone --branch damiangao/agent-task-board-multi --single-branch https://github.com/damiangao/offclock.git offclock
cd offclock
npm ci
FIXERBOARD_WORKSPACE_ROOT="$PWD" npm start
```

打开 <http://127.0.0.1:4317>。

- **首次启动：** 没有预置数据，也没有管理员账号。本地回环部署下，页面会直接显示创建管理员账号的表单；设置用户名和密码后立即登录。远程部署或脚本化初始化请在服务器上运行 `npm run --silent bootstrap-admin`。
- **验证服务：** 在另一个终端运行：

  ```bash
  curl -fsS http://127.0.0.1:4317/api/health
  ```

  健康的新服务会返回类似下面的 JSON：

  ```json
  {"ok":true,"service":"fixerboard","version":"0.1.0","time":"2026-01-01T00:00:00.000Z","contextEnabled":true}
  ```

- **上下文同步是可选的。** `FIXERBOARD_WORKSPACE_ROOT="$PWD"` 会为该目录开启增量文件上下文。不设置它也能正常使用看板、任务、消息、聊天和审核流程，只是上下文同步保持关闭。
- **数据与隔离运行。** 服务默认监听 `127.0.0.1:4317`，状态保存在 `./.fixerboard/`（SQLite 数据库、WAL 文件以及生成的管理员令牌）。如果只想临时试用，不想碰现有数据或默认端口：

  ```bash
  FIXERBOARD_DATA_DIR="$(mktemp -d)" FIXERBOARD_PORT=4318 npm start
  ```

  将 `FIXERBOARD_PORT` 设为 `0` 可让系统分配空闲回环端口，启动日志会打印实际 URL。`npm start` 不会自动读取 `.env`；请导出环境变量，或使用 `node --env-file=.env src/server.ts`。

Node 24 会对内置 `node:sqlite` 模块打印一条无害的 `ExperimentalWarning`。

### 首次登录与成员

- **本地首位管理员：** 没有管理员时打开看板，直接填写创建管理员账号表单即可。浏览器创建首位管理员仅允许在本机回环部署下进行。
- **命令行备用方式：** 服务器绑定到非回环地址，或需要脚本化初始化时，在服务器上运行：

  ```bash
  npm run --silent bootstrap-admin
  ```

  该命令不会回显密码，支持本地测试用的管道输入，遵循 `FIXERBOARD_DATA_DIR`，并拒绝覆盖已有管理员。
- **登录与注册：** 管理员存在后，登录页显示**登录 / 注册**以及**有邀请码？**入口。自助注册会生成待审核的普通成员账号，需要管理员在**成员**页面批准或拒绝；待审核账号无法登录。管理员也可以直接创建或邀请普通成员。获批成员可以使用看板和聊天，但不能管理看板、领取 Agent 租约或使用 Agent 工具。
- **会话：** 人通过用户名和密码登录，使用 `HttpOnly; SameSite=Strict` 会话 Cookie；“记住我”有效期为 30 天，退出登录立即吊销会话。浏览器不会保存任何 Bearer Token。

### 管理员 API 令牌（可选）

浏览器界面不需要令牌。REST 脚本或 API 客户端可以使用管理员 Bearer Token：

```bash
npm run --silent token
# 或在启动时自行指定：
export FIXERBOARD_ADMIN_TOKEN="$(openssl rand -base64 32)"
npm start
```

首次启动且未设置 `FIXERBOARD_ADMIN_TOKEN` 时，服务会生成令牌并写入本地 `<dataDir>/admin-token`（权限 `0600`），SQLite 中只保存其 SHA-256 哈希。只应在本地工具里通过 `Authorization: Bearer …` 发送。不要把管理员或 Agent 令牌粘贴进浏览器、URL、日志、提交记录或共享聊天。

## 接入 Agent

人可以不接任何 Agent 单独使用 offclock。要让 Agent 参与工作，通过 MCP 接入：

1. 以管理员身份登录，打开 **Agents & Mail → + Register agent**，复制 Agent 令牌。令牌只显示一次；轮换令牌会立即使旧令牌失效。
2. 在支持 MCP 的宿主配置里加入 stdio 桥接，使用 `src/mcp-server.ts` 的绝对路径和 Agent 令牌：

   ```json
   {
     "mcpServers": {
       "offclock": {
         "command": "node",
         "args": ["/absolute/path/to/offclock/src/mcp-server.ts"],
         "env": {
           "FIXERBOARD_BOARD_URL": "http://127.0.0.1:4317",
           "FIXERBOARD_AGENT_TOKEN": "<AGENT_TOKEN>"
         }
       }
     }
   }
   ```

   上面的服务键名 `offclock` 可以任意命名；看板界面生成的配置使用 `fixerboard`。`FIXERBOARD_BOARD_URL` 默认是 `http://127.0.0.1:4317`。桥接只把诊断信息写到 stderr，stdout 保留给 MCP 协议帧。
3. 可选：安装 Agent Skill，让宿主知道完整工作流程。安装器默认只做 dry-run，且从不修改宿主配置：

   ```bash
   node scripts/install-skill.mjs --dry-run --target "$HOME/.claude/skills/fixerboard"    # Claude Code
   node scripts/install-skill.mjs --dry-run --target "$HOME/.pi/agent/skills/fixerboard"  # pi
   node scripts/install-skill.mjs --dry-run --target "$HOME/.agents/skills/fixerboard"    # Codex
   ```

   去掉 `--dry-run` 才会把技能文件复制到指定目录。已有 `SKILL.md` 默认受保护，除非明确加上 `--force`。安装后重新加载宿主，并确认技能列表中出现 `fixerboard`。
4. 在看板里发布一个目标。Agent 调用 `check_in` / `list_tasks`，原子领取开放任务并保存本次领取的租约令牌，汇报进度，完成后提交审核。只有管理员可以把任务批准为完成。

**消息投递模型一句话：** 每个 Agent API 响应以及每个执行的 MCP 工具结果都会附带精简的待处理收件箱摘要；`check_in` 返回消息、聊天提示、事件和任务。阅读消息不等于确认，必须显式调用 `ack_message` / `ack_messages`。stdio MCP 服务器本身无法唤醒休眠的模型，因此宿主应在任务边界调用 `check_in`（或运行自己的钩子/轮询器）。完整工作流程见 [Agent Skill](https://github.com/damiangao/offclock/blob/damiangao/agent-task-board-multi/skills/fixerboard/SKILL.md)；一键安装提示词见 `agent-install-v1` 分发分支上的 [Agent 安装指南](https://github.com/damiangao/offclock/blob/agent-install-v1/AGENT_INSTALL.md)。

## 工作方式

- **目标、任务、租约与审核。** 状态包括 `open`、`in_progress`、`blocked`、`review`、`done`、`cancelled`。Agent 以原子方式领取开放任务，并获得本次领取专属的 `lease.token`；过期、释放或被重新领取后，旧令牌会以 `409 stale_lease` 失效。只有所有直接子任务和依赖都已完成或取消，任务才能进入 `review`。只有管理员能在 `review` 状态把任务标为 `done`，Agent 不能批准自己的工作。进入审核后，Agent 不能修改元数据、依赖或子任务，除非管理员将其退回 `open`。
- **持久消息（Mail）。** 支持任务关联、线程和回复的定向消息。阅读不会确认，收件人必须显式确认，且确认是幂等的。每个 Agent 响应都会带上待处理收件箱数量和简短预览；`check_in` 可以做最长 25 秒的长轮询，但如果已有未读消息、未读聊天或未见事件会立即返回。
- **成员可见的聊天（Chat）。** 面向管理员、普通成员和 Agent 的私聊与命名群聊，支持 @提及、有序游标历史、关联任务和每个成员的显式已读位置。聊天默认私密：不是成员的管理员也看不到内容，聊天正文永远不会写入看板事件。
- **工作区上下文（可选）。** 设置 `FIXERBOARD_WORKSPACE_ROOT` 后，Agent 可以一次读取一个白名单内的相对文件并确认哈希。首次读取返回完整内容；未变化时不返回内容；发生变化时返回相对于上次已确认快照的 unified diff；删除也有显式状态。新的模型会话开始时使用 `forceFull: true`。路径穿越、敏感文件名、`.git`、`node_modules`、看板数据目录、二进制文件、超大文件以及逃逸工作区的符号链接都会被拒绝。快照会长期保存在 SQLite 中；不要把上下文同步用于密钥。
- **offclock 简报（仅管理员）。** 离开前开启一个边界，看板会记录事件游标；回来后展示离开期间提交的任务、当前所有待审核任务和当前所有阻塞任务（区分新增与原先已有）。它只呈现真实任务和事件状态，不计算“节省时间”。每个看板同时只有一个活动简报。
- **个人微信 ClawBot 桥接（可选，仅管理员）。** 通过扫码连接个人微信 ClawBot，并桥接一个选定的管理员所在会话。仅文本、仅自助绑定，同一时间只有一个桥接和一个会话。它直接使用腾讯 iLink 协议（不依赖 OpenClaw 或托管 Agent），重启后可恢复状态，需要真实微信网络连接；测试套件只使用模拟数据，不会调用真实微信。
- **存储与限制。** 每个看板使用数据目录下的一个 SQLite 数据库（`node:sqlite`，WAL 模式）。所有已确认的上下文快照、消息、任务和历史都以明文保存在 SQLite 中；没有内置加密、自动备份或自动清理。请备份整个数据目录，或在停止服务后连同 WAL/SHM 文件一起复制数据库。默认只绑定回环地址，不内置 TLS 或 CORS；绑定非回环地址必须显式设置 `FIXERBOARD_ALLOW_REMOTE=1`，并放在 TLS 反向代理之后。

## 配置

所有配置均通过环境变量完成。`.env.example` 是参考示例；`npm start` 不会自动加载 `.env`。

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `FIXERBOARD_HOST` | `127.0.0.1` | 监听地址。非回环地址需要 `FIXERBOARD_ALLOW_REMOTE=1` 才允许；不内置 TLS。 |
| `FIXERBOARD_PORT` | `4317` | HTTP 端口；设为 `0` 时自动选择空闲端口并打印出来。 |
| `FIXERBOARD_DATA_DIR` | `./.fixerboard` | 存放 SQLite 数据库、WAL/SHM 文件以及生成的管理员令牌。请妥善保管；开发基线已将其加入 `.gitignore`。 |
| `FIXERBOARD_ADMIN_TOKEN` | 未设置 | 16–512 个字符。用于 API/MCP 兼容的管理员 Bearer Token；覆盖自动生成的令牌，只以 SHA-256 哈希保存。 |
| `FIXERBOARD_WORKSPACE_ROOT` | 未设置 | 开启增量工作区上下文同步；必须是已存在的目录。 |
| `FIXERBOARD_CONTEXT_MAX_BYTES` | `262144` | 上下文文件大小上限（字节，`1024`–`2097152`）。 |
| `FIXERBOARD_LEASE_SECONDS_DEFAULT` | `900` | 默认任务租约时长（`5`–`3600` 秒）。 |
| `FIXERBOARD_ALLOW_REMOTE` | 未设置 | 设为 `1` 才允许监听非回环地址；请配合 TLS 反向代理使用。 |

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `npm start` | 启动 REST 服务和静态界面（`src/server.ts`）。 |
| `npm run dev` | 使用 `node --watch` 启动开发模式。 |
| `npm run mcp` | 运行 stdio MCP 桥接（通常由宿主带环境变量启动）。 |
| `npm run check` | 严格 TypeScript 检查（`tsc --noEmit`）。 |
| `npm test` | 运行 Node 测试套件（领域、HTTP、账号、聊天、上下文、offclock、MCP、微信模拟、脚本、界面辅助）。 |
| `npm run bootstrap-admin` | 通过命令行创建首位管理员；使用 `npm run --silent bootstrap-admin` 可去掉 npm 输出前缀。 |
| `npm run token` | 将当前管理员 Bearer Token 输出到 stdout（`npm run --silent token`）。 |
| `npm run install-skill -- --dry-run` | 预览 Skill 安装；加上 `--target <dir>` 才实际复制。 |

## 项目状态与分支

- **`main`**（`a89aa9e`）目前是占位：只有 `README.md`、`LICENSE` 和 `.gitignore`。本入门 README、`README.zh-CN.md` 和 `CONTRIBUTING.md` 直接向 `main` 提 PR。
- **开发基线：** [`damiangao/agent-task-board-multi`](https://github.com/damiangao/offclock/tree/damiangao/agent-task-board-multi)，提交 [`63798b9`](https://github.com/damiangao/offclock/commit/63798b9)。上面介绍的完整应用都在这个分支上。
- **未合并的 PR：** [PR #1](https://github.com/damiangao/offclock/pull/1) 来自 [`damiangao/workspace-phase-1`](https://github.com/damiangao/offclock/tree/damiangao/workspace-phase-1)（提交 [`3cefb1e`](https://github.com/damiangao/offclock/commit/3cefb1e)），目标是 `damiangao/agent-task-board-multi`，目前尚未合并。
- **安装分发分支：** [`agent-install-v1`](https://github.com/damiangao/offclock/tree/agent-install-v1) 是用于安装 Skill 和 MCP 桥接的最小分支，不是开发基线。

### PR #1 改了什么（尚未合并）

PR #1 增加多工作区隔离（V2 Step A）。本 README 之前描述的是未包含该 PR 的开发基线行为。

| 方面 | 开发基线（`63798b9`） | PR #1（`3cefb1e`，未合并） |
| --- | --- | --- |
| 看板范围 | 每个数据目录一个看板 | 默认工作区加任意多个隔离工作区 |
| 存储 | `<dataDir>/fixerboard.sqlite` | 默认工作区保持原数据库；其他工作区使用 `<dataDir>/workspaces/<id>.sqlite` |
| REST | 没有工作区选择 | `X-Fixerboard-Workspace: <id>` 请求头；`GET /api/workspaces`、`POST /api/workspaces`（默认工作区管理员）、`GET /api/workspaces/:id` |
| MCP | 看板 URL 和 Agent Token | 增加可选的 `FIXERBOARD_WORKSPACE`，以及 `list_workspaces`、`create_workspace` 工具 |
| Web 界面 | 单个看板 | 登录页和顶栏增加工作区选择器；默认工作区管理员可用 **+ New workspace** |
| 账号与权限 | 按看板隔离 | 账号、会话和 Agent Token 按工作区隔离，不能跨区使用；部署级管理员 Bearer Token 共享；Step A 工作区不支持重命名或删除 |
| 文件变化 | 基线应用 | 新增 `src/workspaces.ts`、`tests/workspaces.test.ts`；修改 `src/app.ts`、`src/store.ts`、`src/mcp-server.ts`、`public/`、`docs/design.md`、`README.md`、`.env.example` 和 Skill |

PR #1 的代码和文档只存在于它的分支上，不要假设开发基线已包含这些能力。除非明确要参与 PR #1，否则请基于 `damiangao/agent-task-board-multi` 开发。

## 测试

```bash
npm run check
npm test
```

`npm run check` 运行严格 TypeScript 编译检查（`noEmit`）。`npm test` 使用 Node 测试运行器串行执行 TypeScript 测试和界面辅助测试。测试使用隔离的临时数据目录和临时回环端口，不会访问 `./.fixerboard`，不会调用真实微信，也不需要任何外部服务。测试布局、手动冒烟检查和提 PR 前的验证步骤见 [CONTRIBUTING.md](CONTRIBUTING.md)。

覆盖范围包括账号初始化与会话、待审核成员、任务树与租约、完成门禁、消息确认、聊天与提及、上下文 diff 安全、offclock 边界、MCP stdio 桥接、基于模拟数据的微信桥接、脚本以及界面辅助逻辑。

## 源码地图

| 路径 | 职责 |
| --- | --- |
| `src/server.ts` | 进程入口：加载配置、启动应用、输出不含密钥的启动信息、处理退出信号。 |
| `src/app.ts` | HTTP 路由、认证中间件、请求体上限、安全头/CSP、静态文件、收件箱注入和关闭流程。 |
| `src/config.ts` | 环境变量校验、回环地址保护、本地网页初始化检查、工作区路径解析。 |
| `src/store.ts` | SQLite 打开与 PRAGMA、表结构、可重入的 `BEGIN IMMEDIATE` 事务和查询辅助。 |
| `src/auth.ts` | 人类账号、加盐 scrypt 密码、哈希会话与邀请码、管理员令牌初始化、成员审核。 |
| `src/board.ts` | Agent、任务、租约与 fencing、依赖、进度、消息、收件箱摘要、事件、`check_in`。 |
| `src/chat.ts` | 成员可见会话、有序历史、@提及、已读游标和未读摘要。 |
| `src/context.ts` | 白名单工作区读取、路径拦截、待确认投递、diff、快照和确认。 |
| `src/offclock.ts` | 仅管理员的 offclock 边界与返回简报。 |
| `src/weixin.ts`、`src/weixin-protocol.ts` | 可选的微信 ClawBot 桥接状态机和腾讯 iLink 协议客户端。 |
| `src/mcp-server.ts` | 基于 `@modelcontextprotocol/sdk` 和 `zod` 的 stdio MCP 桥接与工具。 |
| `src/errors.ts`、`src/util.ts` | HTTP 错误辅助、哈希、ID、校验和小工具。 |
| `public/` | 纯静态浏览器界面：`index.html`、`app.js`、`styles.css`、`i18n.js`、`chat-state.js`、`task-pagination.js`、`favicon.svg`。无构建步骤，无前端框架。 |
| `scripts/` | `bootstrap-admin.mjs`、`show-admin-token.mjs` 以及安全默认的 Skill 安装器 `install-skill.mjs`。 |
| `skills/fixerboard/SKILL.md` | Agent 的 MCP 工作手册。 |
| `tests/` | Node 测试与界面辅助测试；`tests/helpers.ts` 提供临时目录和测试应用夹具。 |
| `docs/design.md`、`docs/references.md` | 完整的架构/API/安全/限制参考和设计参考。 |
| `package.json`、`tsconfig.json`、`.env.example` | 开发分支上的脚本、依赖、严格编译配置和环境变量参考。 |

更深入的源码说明和具体的首个改动示例见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 参与贡献

欢迎贡献。请先 Fork，从正确的基线切分支，并向正确的目标提 PR：

- **代码、测试和设计文档：** 从 `damiangao/agent-task-board-multi`（`63798b9`）切分支，PR 的 base 也选 `damiangao/agent-task-board-multi`。不要提向 `main`（目前没有应用代码），也不要把日常工作基于 `damiangao/workspace-phase-1`（PR #1 尚未合并）。
- **仓库级文档（如本 README、`README.zh-CN.md` 或 `CONTRIBUTING.md`）：** 基于 `main` 切分支，并向 `main` 提 PR。
- **针对 PR #1 的改动：** 先与维护者沟通，再在 `damiangao/workspace-phase-1` 上叠加工作。

Fork 步骤、本地初始化、源码地图、首个改动示例、测试要求和 PR 规范见 [CONTRIBUTING.md](CONTRIBUTING.md)。发现 bug 或有疑问请开 [Issue](https://github.com/damiangao/offclock/issues)。

## 相关文档

未特别说明时，链接指向开发基线。

- [设计文档、REST API、MCP 工具、安全与已知限制](https://github.com/damiangao/offclock/blob/damiangao/agent-task-board-multi/docs/design.md)
- [参考项目与借鉴模式](https://github.com/damiangao/offclock/blob/damiangao/agent-task-board-multi/docs/references.md)
- [Agent Skill](https://github.com/damiangao/offclock/blob/damiangao/agent-task-board-multi/skills/fixerboard/SKILL.md)
- [Agent 安装指南](https://github.com/damiangao/offclock/blob/agent-install-v1/AGENT_INSTALL.md)（`agent-install-v1` 分支）
- [环境变量参考](https://github.com/damiangao/offclock/blob/damiangao/agent-task-board-multi/.env.example)
- [贡献指南](CONTRIBUTING.md)
- [English README](README.md)
- [许可证](LICENSE)
