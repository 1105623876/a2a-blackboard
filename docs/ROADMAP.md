# A2A Blackboard 开发路线图（Roadmap）

本文档记录 **A2A Blackboard** 的长期演进蓝图。项目严格区分两个正交层：
- **L2（科研黑板语义层，核心自研）**：假设讨论、审稿异议、人类拍板冻结、变更申请、负结果保护、确定性事件路由与黑板交互界面。
- **L1（跨 Harness 执行与会话层，保持极薄、可插拔）**：优先复用各 Harness 官方 CLI / Resume / ACP / MCP 接口，绝不为了重造 IDE 而背上沉重的协议追赶包袱。

---

## 设计基线（贯穿所有阶段）

1. **本地优先、零遥测、零中心 LLM 税**：一切状态机、依赖解锁、异常盯盘与路由交接均由确定性代码完成。
2. **原生能力与认证隔离**：不接管或提取用户私有凭据，各 Agent 保持独立上下文并按需通过 MCP 拉取简报。
3. **冻结方案不可越权篡改**：任何进入 `frozen` 的实验设计在协议层只读；科研负结果（`negative` / `inconclusive`）正常流转至复审，不自动打回重跑。
4. **先验证真实日常使用，再按需扩展复杂能力**：不为尚不存在的需求提前引入重型分布式设施或强制 Git Worktree。

---

## Phase 0 / V0.1 — 原型闭环基线（已完成）

目标：以最小复杂度跑通**科研黑板核心状态机 + 维护者高频双 Harness（Droid & Codex）+ 模式 A 原生联动 + 真黑板前端**。

- [x] **Blackboard Core**：基于 Node 24 原生 `node:sqlite` 的 9 表持久化层、Markdown 镜像导出（默认不污染科研仓库 `git status`）、动态可修改工作目录。
- [x] **状态机与授权硬约束**：`Proposal` 生命周期、`FROZEN_PROPOSAL_READONLY` 只读锁、`bb_request_amendment` 版本升级（`v+1` + `superseded`）、负结果保护、单 Agent 串行队列与 `maxAutoHops` 防乒乓断路器。
- [x] **MCP 协作面**：9 个聚焦工具（`bb_get_brief`、`bb_get_item`、`bb_propose`、`bb_submit_review`、`bb_post_message`、`bb_update_task`、`bb_register_job`、`bb_request_amendment`、`bb_request_human`），同时支持 Streamable HTTP (`/mcp`) 与 Stdio 桥接 (`mcp-stdio.js`)。
- [x] **首批优先 Harness 驱动**：
  - `CodexDriver`（`codex --approve-for-me`、`exec` / `exec resume`、进程级 `-c` 注入黑板 MCP）；
  - `DroidDriver`（`droid exec --auto medium`、`-s <sessionId>` 续聊、禁用运行期自更新）。
- [x] **确定性 Job Watcher**：后台监控实验 PID、日志增量错误正则、完成标志文件、最大运行时长与定时汇报，触发 macOS 桌面通知。
- [x] **真「黑板」Web UI（V0.1）**：深板岩黑板画布、极简「写上去 → 顺着走 → 被擦掉」交互、粉笔色语义区分、Agent 与历史/擦除抽屉。
- [x] **零 Token 自动化测试套件**：覆盖状态机、负结果保护、Watcher、串行锁、`maxAutoHops` 与 Mock E2E。

---

## Phase 1 — 日常科研手感与可靠性打磨（下一步）

目标：让维护者在真实科研项目（如评测基准与消融实验）中能够天天稳定顺手使用。

- [ ] **黑板阅读与批注体验升级**：
  - 方案与结论卡片支持轻量 Markdown 渲染（代码块、表格、公式/指标高亮）及 `v1 -> v2` 修订差异对比；
  - 黑板内联预览实验产物摘要（如 JSON 指标卡、日志尾行高亮、快速折叠长日志）。
- [ ] **Droid & Codex 驱动强健性**：
  - 更细粒度的 JSONL 结构化事件解析（展示工具调用摘要、Token/耗时统计与清晰失败归因）；
  - 可复用的科研角色模板（如严苛审稿人、实验执行者、轻量日志诊断监工）与一键 MCP 健康检查（`doctor` 命令/界面指示）。
- [ ] **Mode A 原生协同流优化**：
  - 完善 macOS 通知点击跳转或一键复制「请拉取黑板审阅意见」快捷提示词，降低与 Antigravity 原生窗口切换的摩擦。

---

## Phase 2 — 多 Harness 扩展与 ACP 标准化

目标：从维护者优先使用的双 Harness 扩展到更广泛的开源与商业 Coding Agent 生态。

- [ ] **通用 ACP（Agent Client Protocol）驱动**：
  - 实现统一的 JSON-RPC ACP Driver，用一套适配层覆盖所有支持 ACP 的 Harness，并按需处理各家 `session/load` 历史回放与 Turn 结束判定差异。
- [ ] **新增一级 Harness 适配**：
  - **Claude Code**：支持 `claude -p --resume <session_id> --output-format stream-json` 与原生 Hooks；
  - **OpenCode**：接入 Headless Server v2 / ACP，支持按会话隔离 MCP；
  - **DeepSeek Harness (`dsh`)**：接入 `dsh --profile acp` / `headless` 与 `~/.dsh` 会话续接。
- [ ] **评估 Mode B（托管 Antigravity 异步唤醒）**：
  - 在上游 `agy acp` 账号策略与稳定性成熟后，再决定是否将 Antigravity 作为可选全自动节点接入黑板后端唤醒。

---

## Phase 3 — 可选常驻运行时与远程科研监控

目标：在不破坏本地轻量核的前提下，支撑跨机 GPU 训练监控与远程移动端审批。

- [ ] **可插拔长驻运行时 Driver（如对接 Paseo Daemon 等）**：
  - 当需要实时流式干预、交互式权限转发或端到端加密（E2EE）手机远程审批时，作为可选 Driver 接入黑板，Core 与黑板 UI 保持兼容不变。
- [ ] **远程计算节点 Job Watcher**：
  - 支持通过 SSH / 集群脚本观测远程 GPU 节点上的训练进程、显存/指标日志与定时汇报。
- [ ] **半自动 TUI 观测兜底**：
  - 借鉴 terminal/OSC 状态检测思路，为少数不提供 Headless/ACP 接口的交互式 CLI 提供半自动状态感知与待办提醒。
- [ ] **实验对比视图**：
  - 围绕同一冻结方案下的多轮消融/复现任务，提供紧凑的指标与正/负结果横向对比表。
