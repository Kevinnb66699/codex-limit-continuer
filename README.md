[中文](#codex-limit-continuer) | [English](#english)

# Codex Limit Continuer

一个用于 OpenAI Codex（支持 **Codex CLI** 与 **Codex Desktop (`ChatGPT.app`)**，`codex-cli >= 0.174`，Node.js `>= 20`）的插件：当账号额度（Usage Limit / Rate Limit）耗尽并在之后恢复时，自动继续中断的对话；如果会话处于 `/goal` 模式，会自动恢复并持续推进 Goal 目标。

## 安装方式

### 方式一：直接从 GitHub 安装（推荐，2 行命令）

```bash
codex plugin marketplace add Kevinnb66699/codex-limit-continuer
codex plugin add limit-continuer@limit-continuer
```

安装完成后，启动或重启 Codex CLI / Codex Desktop：
- 插件内置的 MCP Server 会自动拉起独立后台守护进程（状态与日志位于 `~/.codex/plugins/data/limit-continuer/`）。
- **可选优化**：在 Codex CLI 中运行一次 `/hooks` 信任本插件的异步 Hook，可获得毫秒级事件唤醒（即使未信任 Hook，后台守护进程也会通过定时巡检正常自动恢复）。

### 方式二：克隆仓库本地安装

```bash
git clone https://github.com/Kevinnb66699/codex-limit-continuer.git
cd codex-limit-continuer
./install.sh
```

## 核心特性

- **基线快照防误触**：首次启动时会对已有历史中断建立基线快照，仅自动恢复插件启用后新发生的额度中断，不会意外唤醒历史旧会话。
- **`/goal` 原生恢复**：检测到 `goal.status === "usageLimited"` 后，额度恢复时自动通过 `thread/goal/set` 切回 `active` 并触发续跑轮次，随后由 Codex 原生 Goal 引擎继续自主循环。
- **Codex Desktop 跨进程无感唤醒**：当目标会话在 Codex Desktop 中打开并持有 `active writer` 锁时，自动切换为 `thread/queue/add` + `codex://threads/wake/<threadId>` 后台接力唤醒，不抢占窗口焦点；针对 Desktop 中的 `/goal` 会话支持多轮续跑推进。
- **普通对话智能续跑**：
  - 若上一轮刚开始就因额度报错（无助手输出与工具执行），原样重发该轮原始用户消息；
  - 若执行到中途才触发限额，自动发送续跑指令继续未完成的工作。
- **串行优先级调度**：多个会话同时等待时，`/goal` 会话优先，其次按最近活跃时间倒序逐个恢复，避免并发瞬间再次打满限额。
- **独立后台守护进程 + macOS 通知 + 自动重连**：关闭 Codex 窗口后仍持续监测，恢复时推送 macOS 系统通知，并在 `app-server` 自动升级或断连后自动重连。
- **内置 MCP 工具与 Skill**：可直接在 Codex 对话中用自然语言查询状态、调整配置或管理队列（如“查看 limit-continuer 状态”、“暂停自动续跑”、“修改续跑提示词”）：
  - `limit_continuer_status`：查看守护进程状态、最新额度检查结果、等待队列与历史记录
  - `limit_continuer_configure`：修改续跑提示词、冷却缓冲时间、最大重试次数、通知开关或暂停/恢复
  - `limit_continuer_manage_queue`：立即唤醒检查（`wake`）、移除单个等待会话（`remove`）或清空队列（`clear`）

## 更新与卸载

### 更新插件

```bash
codex plugin marketplace upgrade limit-continuer
codex plugin remove limit-continuer@limit-continuer
codex plugin add limit-continuer@limit-continuer
```

如更新前后台守护进程已在运行，建议重启一次守护进程以加载新版本代码：

```bash
node ~/.codex/plugins/cache/limit-continuer/limit-continuer/*/src/cli.mjs restart
```

（如使用方式二本地安装，在仓库根目录重新执行 `./install.sh` 即可。）

### 卸载插件

```bash
node ~/.codex/plugins/cache/limit-continuer/limit-continuer/*/src/cli.mjs stop
codex plugin remove limit-continuer@limit-continuer
codex plugin marketplace remove limit-continuer
```

## 常用 CLI 命令与本地开发

```bash
# 查看后台守护进程与等待队列状态
npm run status

# 手动控制后台守护进程
node plugins/limit-continuer/src/cli.mjs start
node plugins/limit-continuer/src/cli.mjs restart
node plugins/limit-continuer/src/cli.mjs stop
node plugins/limit-continuer/src/cli.mjs wake
node plugins/limit-continuer/src/cli.mjs clear

# 运行自动化测试（零外部依赖）
npm test
```

---

## English

An OpenAI Codex plugin (for **Codex CLI** and **Codex Desktop / `ChatGPT.app`**) that automatically resumes interrupted conversations and `/goal` runs as soon as your usage or rate limits reset.

### Requirements

- **OpenAI Codex CLI / Codex Desktop**: `codex-cli >= 0.174`
- **Node.js**: `>= 20.0.0` (zero external npm dependencies)
- **OS**: macOS (native desktop notifications via `osascript` and Codex Desktop background wake via `codex://threads/wake/<threadId>`) or POSIX environments for CLI-only usage

### Quick Install from GitHub (Recommended)

```bash
codex plugin marketplace add Kevinnb66699/codex-limit-continuer
codex plugin add limit-continuer@limit-continuer
```

Then launch or restart Codex CLI / Codex Desktop:
- The plugin's MCP server automatically starts the detached background watcher daemon (state and logs are stored in `~/.codex/plugins/data/limit-continuer/`).
- **Optional**: Run `/hooks` once in Codex CLI to trust the plugin's async hooks for instant event wakeups (even without hooks trusted, periodic background sweeps still detect and resume interrupted sessions automatically).

### Alternative: Clone & Local Install

```bash
git clone https://github.com/Kevinnb66699/codex-limit-continuer.git
cd codex-limit-continuer
./install.sh
```

### Key Features

- **Baseline Snapshot on First Launch**: Records pre-existing failed turns and `usageLimited` goals on initial startup so only new interruptions after activation are auto-resumed.
- **Native `/goal` Recovery**: Detects `goal.status === "usageLimited"`, switches the goal back to `active` via `thread/goal/set`, and triggers a continuation turn so Codex's native goal loop takes over.
- **Seamless Codex Desktop Handoff**: When Codex Desktop holds the exclusive thread writer lock (`already has an active writer`), automatically falls back to `thread/queue/add` + `open -g "codex://threads/wake/<threadId>"` in the background without stealing focus (including multi-turn continuation for Desktop `/goal` threads).
- **Smart Chat Continuation**: Re-sends the original user message verbatim if a turn failed with zero progress, or sends a configurable continuation prompt if interrupted mid-turn.
- **Serial Priority Scheduling**: Resumes `/goal` threads first, then normal chats ordered by most recent activity, one at a time to avoid immediately re-triggering rate limits.
- **Detached Watcher Daemon & Notifications**: Keeps monitoring even after closing Codex windows, reconnects automatically across `app-server` upgrades, and posts macOS notifications on auto-resume.
- **Built-in MCP Tools & Skill**: Ask Codex directly in natural language to check status, adjust settings, or manage the queue via `limit_continuer_status`, `limit_continuer_configure`, and `limit_continuer_manage_queue`.

### Upgrade & Uninstall

**Upgrade:**

```bash
codex plugin marketplace upgrade limit-continuer
codex plugin remove limit-continuer@limit-continuer
codex plugin add limit-continuer@limit-continuer
node ~/.codex/plugins/cache/limit-continuer/limit-continuer/*/src/cli.mjs restart
```

**Uninstall:**

```bash
node ~/.codex/plugins/cache/limit-continuer/limit-continuer/*/src/cli.mjs stop
codex plugin remove limit-continuer@limit-continuer
codex plugin marketplace remove limit-continuer
```

### Development & Testing

```bash
npm test
npm run status
```

## License

[MIT](./LICENSE)
