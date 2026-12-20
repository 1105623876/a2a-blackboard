# A2A Blackboard — 跨 Harness 智能体科研协作板

> [!NOTE]
> **项目状态：早期原型开发中（V0.1 Prototype）**
> 本项目正处于面向真实科研日常的快速原型迭代期，当前**优先接入并打磨维护者高频使用的 Agent Harness**（**Factory Droid** 与 **OpenAI Codex CLI**，以及通过 MCP 联动的 **Google Antigravity** 原生会话）。更多 Harness 与高级特性正按 [docs/ROADMAP.md](./docs/ROADMAP.md) 分阶段推进。

**A2A Blackboard** 是一块**本地优先、零中心 LLM 调度**的共享科研协作黑板，用来替代人工在不同 AI 终端/桌面窗口之间来回复制粘贴消息、方案、实验结果与评审意见的机械工作。

**核心原则：不统一模型，不统一 Harness，不强制统一上下文，只统一协作空间。**

---

## 它是什么，不是什么

- **是**：一块共享的持久化黑板，各 Agent 保留自己原生的 Harness、登录凭据、订阅额度、Skills、MCP 和独立上下文，通过按需读取黑板完成提问、审查、冻结审批、执行交接与结论留证。
- **不是**：
  - 不是一个新的 Coding Harness 或统一 API 聊天客户端；
  - 不是一个要求某个昂贵主控模型 7×24 小时常驻盯盘的多智能体框架；
  - 不是一个强行给每个任务开 Git Worktree 的并发编码工作台（科研项目通常包含大数据集与 checkpoint，默认围绕指定科研目录串行推进）。

---

## 核心能力与设计

1. **「写上去 → 顺着走 → 被擦掉」的黑板工作流**
   - 直接写下一段想法或实验方案即可贴上黑板（首行自动提取标题，无需填写繁琐工单字段）；
   - 审阅异议以黄粉笔批注呈现在旁，人类**拍板冻结**后以青粉笔锁定，实验结果与便签用完可一键擦离黑板进入历史抽屉。
2. **零中心 LLM 的确定性控制面**
   - 状态流转、任务依赖解锁、事件路由、防无限互 @ 断路器（`maxAutoHops`）和串行队列锁全部由本地程序确定性执行，不消耗额外模型推理额度。
3. **人类决策权与冻结方案硬锁**
   - 一旦方案进入 `frozen` 状态，所有 Agent 无法原地修改；若执行中确需调整，只能通过 `bb_request_amendment` 提交修订申请并挂起等待人类批准（批准后自动生成 `v+1` 冻结版并将旧版标为 `superseded`）。
4. **科研负结果一等公民保护**
   - 低分、空召回、假说被证伪（`negative` / `inconclusive`）属于有效科研结论，会正常流转至 `awaiting_review` 交由复审者与人类评估，系统绝不会自动打回要求执行 Agent 擅自“调参修复”。
5. **一轮一进程 + 原生 Session Resume = 真休眠**
   - 每次事件触发仅唤醒目标 Harness 运行一个 Turn，提交结论后进程立即退出进入 `sleeping`（0 CPU / 0 内存 / 0 Token），下次唤醒通过原生 `session_id` 无缝续接上下文。
6. **确定性后台实验监工（Job Watcher）**
   - 耗时训练或评测由执行 Agent 启动后调用 `bb_register_job` 登记 PID、日志路径、完成标志和错误特征即刻休眠；由内置 Watcher 纯程序盯盘，异常直推桌面通知，完成后再按规则唤醒复审。
7. **极简 9 工具 MCP 接口（防上下文膨胀）**
   - `bb_get_brief`、`bb_get_item`、`bb_propose`、`bb_submit_review`、`bb_post_message`、`bb_update_task`、`bb_register_job`、`bb_request_amendment`、`bb_request_human`。

---

## 当前 Harness 支持矩阵

| Harness | 接入形态 | 当前状态 | 权限 / 说明 |
| --- | --- | --- | --- |
| **OpenAI Codex CLI** | `codex exec` / `exec resume` | **已接入（V0.1 优先）** | 默认 `--approve-for-me`，进程级 `-c` 临时注入黑板 MCP，不改全局配置 |
| **Factory Droid** | `droid exec` / `-s <sessionId>` | **已接入（V0.1 优先）** | 默认 `--auto medium`，需一次性通过 `droid mcp add` 注册黑板 MCP |
| **Google Antigravity** | 原生会话 + 本地 MCP（模式 A） | **半自动联动** | 保留原生讨论体验，通过 MCP 按需读写黑板；托管 ACP（模式 B）见路线图 |
| **Claude Code / OpenCode / DeepSeek Harness (`dsh`) / ACP** | Headless / ACP | **规划中** | 详见 [docs/ROADMAP.md](./docs/ROADMAP.md) |

---

## 快速开始

### 前置要求

- **Node.js `>= 24`**（使用原生内置 `node:sqlite`，无需额外安装数据库或 C++ 编译工具链）
- **pnpm**
- 本机已安装并登录所需 Harness CLI（如 `codex`、`droid`）

### 1. 安装、构建并启动

```bash
git clone https://github.com/1105623876/a2a-blackboard.git
cd a2a-blackboard
pnpm install
pnpm build
pnpm start
```

启动后访问 `http://127.0.0.1:4310`。在顶部点击工作目录胶囊，即可随时指定或切换当前科研目录（例如指向某个实验子目录），无需重启服务。

### 2. 为 Factory Droid 注册 Blackboard MCP（一次性）

`droid exec` 统一从全局 `droid mcp` 注册表读取 MCP 服务，运行一次以下命令即可让 Droid 在任意科研目录中调用黑板工具（不会向科研仓库写入配置文件）：

```bash
droid mcp add blackboard -- node <path-to-a2a-blackboard>/dist/server/mcp-stdio.js
```

> Codex CLI 会在每次被黑板唤醒时通过进程级 `-c` 参数自动挂载黑板 MCP，无需手动修改 `~/.codex/config.toml`。

### 3. 连接原生交互会话（如 Antigravity 模式 A）

若希望在原生对话界面中直接把讨论方案写入黑板或拉取审阅意见，可在该客户端的 MCP 配置中添加：

- **Streamable HTTP**：`http://127.0.0.1:4310/mcp?agent=gemini`
- **或 Stdio 桥接**：命令 `node <path-to-a2a-blackboard>/dist/server/mcp-stdio.js`，环境变量 `BLACKBOARD_AGENT_ID=gemini`

---

## 常用开发命令

```bash
pnpm dev        # 启动后端开发监听（默认 127.0.0.1:4310）
pnpm dev:web    # 启动 Vite 前端热更新（http://127.0.0.1:5173）
pnpm typecheck  # TypeScript 类型检查
pnpm build      # 编译服务端与前端静态资源到 dist/
pnpm test       # 使用 MockDriver 运行零 Token 自动化测试套件
pnpm test:web   # 构建后用 Playwright + Chromium 验证 Mock 黑板界面
```

浏览器回归使用已有的 Playwright 和 Chromium。使用独立安装的运行时时，可用 `PLAYWRIGHT_MODULE` 指向 Playwright 模块入口，用 `PLAYWRIGHT_CHROMIUM_EXECUTABLE` 指向浏览器可执行文件。

---

## 数据存储与安全边界

- **本地绑定与零遥测**：服务默认仅绑定 `127.0.0.1:4310` 并校验 `Host` 头，不收集或上传任何遥测、会话内容或账号标识。
- **不接触用户凭据**：所有 Harness 直接以用户本机已有登录态运行，黑板不读取、不存储任何 API Key 或 Cookie。
- **数据目录**（默认 `~/.a2a-blackboard/`，可通过 `BLACKBOARD_HOME` 环境变量自定义）：
  - `blackboard.db`：权威 SQLite 状态库
  - `logs/<runId>.jsonl`：每次 Agent Turn 的原始输出回溯日志
  - `mirrors/<project_slug>/`：人类可读的 Markdown 镜像（默认不写入目标科研仓库，可在项目设置中按需开启）

---

## 路线图

完整的架构分阶段推进计划见 [docs/ROADMAP.md](./docs/ROADMAP.md)。

---

## 许可证

本项目采用 [MIT + NO CLAUDE License（MITNC-1.0）](./LICENSE)。
