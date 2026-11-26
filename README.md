# A2A Blackboard (`a2a-blackboard`)

本地优先、零中心 LLM 调度的跨 Harness 科研协作黑板（V0.1 MVP）。

采用 **模式 A**：你继续在顺手的 **Antigravity 原生对话** 里与 Gemini 讨论科研问题，通过本地 MCP 把想法/方案写到黑板上；黑板确定性地唤醒 **Factory Droid (Claude)** 独立审阅、由你在黑板上**拍板冻结**，再唤醒 **OpenAI Codex CLI** 执行代码与实验、用**纯确定性 Watcher** 盯后台长跑实验，最后汇总证据与负结果等待复审。

## 核心设计

- **真「黑板」交互（写上去 → 顺着走 → 被擦掉）**：单画布深板岩黑板视觉，只需一段文字即可贴上黑板（首行自动提取标题）；讨论、审阅黄粉笔批注、青色冻结锁、紫色有效负结果、完成后一键擦入历史抽屉。
- **零 LLM 确定性控制面**：SQLite (`node:sqlite`) 持久化状态机、依赖解锁、冻结方案只读锁（`FROZEN_PROPOSAL_READONLY`）与修订申请机制（`bb_request_amendment`）。
- **科研负结果保护**：`negative` / `inconclusive` 结果直接流转至 `awaiting_review` 交由复审与人类评估，绝不自动打回重跑或篡改冻结实验设计。
- **一轮一进程 + 原生 Session Resume**：每次唤醒仅运行 1 个 Turn，完成后退出即进入 `sleeping`（0 CPU / 0 内存 / 0 Token），保留 `nativeSessionId` 供下轮续接。
- **确定性 Job Watcher**：后台实验启动后调用 `bb_register_job` 即结束 Turn 休眠，由程序监控 PID、日志异常模式、完成标志文件与定时同步。

## 快速启动

```bash
pnpm install
pnpm build
pnpm start
```

打开浏览器访问 `http://127.0.0.1:4310`，点击顶部路径胶囊即可切换/修改科研目录（如 `SII` 或 `SciEvoBench`）。

### 1. 为 Factory Droid 注册 Blackboard MCP（一次性）

`droid exec` 统一从全局 `droid mcp` 注册表读取 MCP：

```bash
droid mcp add blackboard -- node /Users/yui/Dev/vibecoding/a2a-blackboard/dist/server/mcp-stdio.js
```

### 2. Antigravity 原生会话联动（模式 A）

你可以在 Antigravity 的 MCP 配置中添加本地黑板地址，讨论成熟后让 Gemini 直接调用 `bb_propose` 写入黑板（或 `bb_get_brief` 拉取 Claude/Codex 最新反馈）：

- Streamable HTTP MCP：`http://127.0.0.1:4310/mcp?agent=gemini`
- 或 Stdio MCP：`node /Users/yui/Dev/vibecoding/a2a-blackboard/dist/server/mcp-stdio.js`（环境变量 `BLACKBOARD_AGENT_ID=gemini`）

> Codex CLI 通过 `CodexDriver` 在每次唤醒时自动以 `-c mcp_servers.blackboard...` 进程级注入，无需修改 `~/.codex/config.toml`。

## 常用命令

- `pnpm dev`：开发模式启动后端（默认监听 `127.0.0.1:4310`）
- `pnpm dev:web`：启动 Vite 前端热更新（`http://127.0.0.1:5173`）
- `pnpm typecheck`：TypeScript 类型检查
- `pnpm build`：编译服务端与前端静态资源到 `dist/`
- `pnpm test`：运行零 Token 自动化测试套件（MockDriver）

## 数据目录

默认位于 `~/.a2a-blackboard/`（可通过环境变量 `BLACKBOARD_HOME` 覆盖）：

- `blackboard.db`：权威 SQLite 数据库
- `logs/<runId>.jsonl`：每次 Agent 唤醒的原始输出日志
- `mirrors/<project_slug>/`：人类可读 Markdown 镜像（默认不写入科研仓库，可在项目设置开启）
