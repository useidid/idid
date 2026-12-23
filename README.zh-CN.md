<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/icon-dark.png" />
    <img alt="idid" src="docs/assets/icon-light.png" width="84" />
  </picture>
</p>

<h1 align="center">idid</h1>

<p align="center">
  <strong>I did. AI did.</strong><br />
  本地记录你与所有 AI 助手的对话，随时回顾、总结与复盘。
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="https://useidid.github.io/idid/">在线试玩</a>
</p>

<p align="center">
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-18181B?style=flat-square" /></a>
  <img alt="Node 22.16+" src="https://img.shields.io/badge/node-22.16%2B-2563EB?style=flat-square" />
  <img alt="100% 本地" src="https://img.shields.io/badge/100%25-local-169A64?style=flat-square" />
  <img alt="零运行时依赖" src="https://img.shields.io/badge/runtime%20deps-0-52525B?style=flat-square" />
</p>

---

`idid` 把你分散在多台机器、多个 AI 编程助手里的历史会话，100% 在本地汇总进一个 SQLite 数据库。装好就能直接看今天做了什么、日/周/月日历、按仓库分布、12 周热力图、完整交接上下文，还能直接当本地 MCP Server 给你的 AI 用。接入本机已有的 CLI 助手（`claude`、`codex`、`agy`、`opencode`、`pi`、`dsh`）后，还能一键运行确定性分批 `auto-classify`（按批跑完所选范围，每批完成即入库）与「整理全部事情」，在独立的「报告」空间生成并回看日报/周报/月报/年报或自定义区间报告（支持可视化排版与 PDF 导出），以及 4 个视角的深度复盘——每条结论都带可点击的原文链接，直接跳回当时原话。

## 界面预览

### 今天 — 今日动态、专注分布与待整理队列
一眼看清今天推进了哪些对话、24 小时节奏、哪些事情停了下来需要接手，以及新采集到待归类的对话。

![idid 今天视图](docs/assets/zh/preview-today.png)

### 日历 — 日 / 周 / 月视图
支持按事情或按仓库自由切换（自动合并 git worktree 与跨机器同名仓库），直观查看每日节奏、会话耗时与跨天连续分布。

![idid 日历周视图](docs/assets/zh/preview-calendar.png)

### 报告 — 可视化结构化周期报告与 PDF 导出
支持日报 / 周报 / 月报 / 年报 / 自定义区间，单行日期步进切换。基于真实本地统计自动渲染 KPI、亮点、投入分布与自适应节奏柱状图（悬停查看明细），支持「可视化 / 纯文本」一键切换、右侧目录跳转、在线编辑、复制纯文本与导出 PDF。

![idid 报告可视化视图](docs/assets/zh/preview-report.png)

### 洞察 — 12 周热力图、全天活跃时段与 4 套复盘视角
从习惯与规则、时间与投入、决策与取舍、卡点与作息 4 个视角回顾你与 AI 的协作方式，每条洞察都能点回原始对话逐句核对。

![idid 洞察视图](docs/assets/zh/preview-insights.png)

### 专注画像卡 — 5 套结构化风格模板
基于真实统计一键生成日/周/月/年专注画像卡，提供 **5 套风格模板**（**极简白**、**极简黑**、**热敏小票**、**极光海报**、**终端极客**），支持隐藏项目名脱敏，以及 2× PNG 复制与保存。

![idid 5 套风格专注画像卡](docs/assets/zh/preview-share-cards.png)

## 60 秒上手

不想安装只想先点点看？直接打开 **[在线试玩 Demo](https://useidid.github.io/idid/)**，浏览器里就能零安装体验完整界面。

环境要求：**Node.js `>= 22.16`**（直接使用内置 `node:sqlite`、`node:test` 与原生 TypeScript 支持）。原生支持 **macOS、Linux 与 Windows**（远程 SSH 多机同步支持 `rsync`，在未装 `rsync` 的 Windows 10/11 上自动降级使用系统自带 `ssh` + `tar`）。

### 1. 安装并启动

全局安装后直接运行 `idid`，几秒后会在本地打开 `http://127.0.0.1:3777`（传 `--no-open` 可关闭自动开浏览器，SSH/CI 环境下自动跳过），并在后台实时扫描你本机已有 Agent 的会话记录：

```bash
npm install -g useidid
idid
```

> 想先用合成演示数据预览界面（完全不碰 `~/.idid/idid.db`）？运行 `idid demo`。如果只是临时试玩不想全局安装，也可以直接用 `npx useidid` 或 `npx useidid demo`。

### 2. 实验性桌面端（可选）

`npm install -g useidid` 仍然是主要使用方式。如果你想免配置直接用原生窗口，也可以到 **[GitHub Releases](https://github.com/useidid/idid/releases)** 下载实验性桌面端：

- **macOS**：Apple Silicon 与 Intel 安装包（`.dmg`）
- **Windows**：推荐绿色免安装便携版 `.zip`（解压后直接双击 `idid.exe` 运行），同时提供可选 `setup.exe` 安装版

桌面端内置精简 Node 22，打开即用、关窗即停，与 CLI 共用 `~/.idid` 数据目录。支持应用内一键检查更新（从 GitHub Releases 下载校验、重启完成替换并自动清理临时备份；未签名安装包在 Windows 上可能触发杀毒或 SmartScreen 提示），外部链接也会直接在系统默认浏览器打开。更多细节见 [desktop/README.md](desktop/README.md)。

> **未公证/未签名安装包首次放行提示**：
> - **macOS**：拖入「应用程序」后在终端运行一次 `xattr -cr /Applications/idid.app`（已做 ad-hoc 整包签名，无需再手动 `codesign`）。
> - **Windows**：如 SmartScreen 拦截，点击「更多信息 → 仍要运行」。

### 3. 从源码运行

```bash
git clone https://github.com/useidid/idid.git
cd idid
npm install
npm run demo   # 合成数据 Demo 预览
npm start      # 在自己的本机对话上启动
```

### 常用 CLI 命令

```bash
idid                                                       # 启动本地 HTTP API 与 Web 界面（同 idid serve）
idid demo                                                  # 启动 100% 合成数据演示预览
idid sync                                                  # 从已配置主机采集会话
idid stats [--days <n>]                                    # 输出最近 n 天的统计与耗时
idid topics [--status <planned|active|done|stalled|archived>] [--json]  # 列出事情、会话数与最新进展
idid topic <name-or-id> [--json]                           # 查看单个事情的进展、里程碑与最近对话
idid compact                                               # 清理历史重复的 Codex 系统审查提示并压缩数据库（完整保留所有 Token 与时长统计）
idid mcp                                                   # 以 stdio 方式向 Agent 提供本地 MCP 服务
idid install-skill                                         # 软链或复制内置 Skill 到 ~/.agents、~/.claude 与 ~/.codex
idid schedule sync <on|off> [--minutes <n>]                # 安装/移除系统级定时同步（launchd / cron / Windows 任务计划）
```

### 自定义数据目录与数据库位置

默认情况下，`idid` 会将数据库 `idid.db`、配置 `config.json` 与远程镜像存放在 `~/.idid`：

- **整体迁移数据目录**（包含 `idid.db`、`config.json`、`mirrors/`）：设置 `IDID_HOME`
  ```bash
  IDID_HOME=/path/to/idid-data idid
  ```
- **单独指定 SQLite 文件路径**（适用于 `serve`、`sync`、`stats`、`topics`、`topic`、`compact`、`mcp`）：传入 `--db`
  ```bash
  idid serve --db /path/to/custom.db
  ```

## 支持的 Agent

以下 6 个 Agent 同时支持作为**会话采集源**与**本地 CLI 执行器**（用于自动归类、报告与复盘洞察）：

| Agent | 状态 | CLI 执行器 | 默认会话路径 | 采集内容 |
| --- | --- | --- | --- | --- |
| **Claude Code** | **支持** | `claude` | `~/.claude/projects` | 主/子代理树、分叉去重、回合、工具调用、人工批准与用量 |
| **Codex** | **支持** | `codex` | `~/.codex/sessions`（+ `state_5.sqlite`） | 主/子/系统线程、回合边界、工具调用、仓库地址与标题 |
| **Antigravity** | **支持** | `agy` | `~/.gemini/antigravity` | 会话记录、子代理父子链、步骤、工具调用与用量 |
| **OpenCode** | **支持** | `opencode` | `~/.local/share/opencode` | SQLite 与旧版 JSON 会话、回合、工具与 Token |
| **DeepSeek Harness (DSH)** | **支持** | `dsh` | `~/.dsh` / `~/.local/share/dsh` | JSONL（含 v4 `.zstd`）会话、用户与工具回合、用量 |
| **Pi (`pi-coding-agent`)** | **实验性（Beta）** | `pi` | `~/.pi/agent/sessions` | 树状 JSONL 会话 *（已实测 Pi 0.73.1，欢迎复杂会话反馈）* |

想接入 **Cursor**、**Windsurf**、**Cline** 或其他工具？参照 [CONTRIBUTING.md 中的 6 步接入指南](CONTRIBUTING.md#how-to-add-a-new-agent-parser) 即可扩展。

## 开放可扩展架构：采集 → 核心 → 插件

`idid` 不只是一个封闭看板，而是一套面向 AI 编程记录的开放的三层结构：

```text
采集层（本机 + SSH）            核心数据层（本地 SQLite）       消费层（开放可替换）
──────────────────             ──────────────────────        ──────────────────────
Claude Code · Codex       ──▶  sessions · turns         ──▶  16 个本地 MCP 工具（stdio）
Antigravity · OpenCode         tool_calls · topics           11 个内置 SKILL.md 插件
DSH · Pi · 自定义解析器          annotations · insights        Web 界面 · ~/.idid/plugins/*.md
```

内置的全部 AI 能力——确定性分批自动归类、整理全部事情、今日计划、日报/周报/月报/年报与 4 套深度复盘视角——均以基于这 **16 个本地 MCP 工具**（含 `search_sessions` 历史对话关键词检索工具）的标准 Markdown `SKILL.md` 实现。你可以随时查看、改写内置 Skill，或者直接在 `~/.idid/plugins/` 里放一个 Markdown 文件扩展自己的专属分析。

例如，把下面 15 行内容保存为 `~/.idid/plugins/resume-highlights.md`，就能按需从近 30 天真实会话里提炼技术亮点与简历素材：

```markdown
---
name: resume-highlights
description: Distill concrete engineering achievements from the last 30 days of sessions.
readMode: dialogue
---

# 30 天技术亮点与简历素材提炼

通过已连接的 `idid` MCP 工具，从我近 30 天的真实协作记录里提炼可写进简历或晋升材料的技术成果：

1. 调用 `stats` 和 `overview` 获取近 30 天按专注时长排序的核心事情与仓库。
2. 挑出投入最高的 3–5 场关键会话，调用 `read_session(sessionId, mode: "dialogue")` 核实真实改动与数据指标。
3. 用自然中文输出 4–6 条亮点（按「背景问题 → 关键取舍 → 量化结果」组织），每条附上对应的 `sessionId` 出处。
4. 严禁编造数据；整理完毕后直接输出或通过 `write_insight` 存回本地。
```

## MCP 与 Skills 接入

`idid` 内置标准 stdio MCP Server 与 10 个开箱即用的分析 Skill（归类新对话、整理全部事情、进展总结、多周期报告及 4 套深度洞察）。

### 接入本地 MCP Server

推荐用社区通用的 [`add-mcp`](https://github.com/neon-solutions/add-mcp) 一条命令自动写入（支持 **Antigravity、Claude Code、Claude Desktop、Codex、Cursor、OpenCode、Pi、VS Code、Windsurf** 等 28+ 客户端）：

```bash
npx -y add-mcp "idid mcp" -n idid -g
```

也可以手动粘贴进任意支持 MCP 的客户端配置：

```json
{
  "mcpServers": {
    "idid": {
      "command": "idid",
      "args": ["mcp"]
    }
  }
}
```

若未全局安装，把命令里的 `"idid mcp"` 换成 `"npx -y useidid mcp"`（或源码目录下的 `node /path/to/idid/scripts/idid.mjs mcp`）即可。

### 安装内置 Skills

推荐通过通用 `skills` 命令安装：

```bash
npx skills add useidid/idid
```

也可以离线将内置 Skills 安装到 `~/.agents/skills`、`~/.claude/skills` 与 `~/.codex/skills`：

```bash
# 若已通过 npm install -g useidid 全局安装
idid install-skill

# 或在源码仓库目录运行
node scripts/idid.mjs install-skill
```

## 多机 SSH、视图范围与隐私承诺

- **免远端常驻服务的多机采集**：在网页 **设置 → 数据源** 里可直接添加、测试并管理远程 SSH 主机（支持 `user@host` 或 `~/.ssh/config` 别名），增量拉取远端会话到本地汇总。
- **工作 / 个人区分（可选）**：默认关闭，在设置里一键开启。开启后，全部/工作/个人视图切换收在设置顶栏里，主界面保持干净方便截图，专注画像卡不带多余范围小字，周报与洞察也会按所选范围独立生成和存储。
- **可选定时日/周报**：默认关闭，可在 **设置 → 定时** 开启（每日 21:00 后生成今日小结 / 每周五 18:00 后生成本周周报），内置零 Token 脏检查（区间内无新有效对话或已有最新报告则自动跳过）。
- **单条临时对话可逆忽略与项目归并**：随手试跑或废会话可在列表里单条忽略，不再进入统计、时间线和 AI 上下文，需要时随时在设置里恢复；按项目统计（`byProject`）也会自动将 Codex 日期临时目录与系统临时目录归并到 `(unknown)`，保留数据库原始 `cwd` 不被污染。
- **100% 本地运行**：所有数据只保存在 `~/.idid/idid.db`（目录权限 `0700`），Web 服务默认仅监听 `127.0.0.1`，零遥测、零云端上传。
- **入库前自动密钥脱敏**：API Key、Bearer Token、PEM 私钥和带密码的连接串在落库前自动脱敏（`src/redact.ts`）。
- **项目级隐私档位**：可按仓库或路径设置「只留统计（不存正文）」或「忽略采集（不入库并清理历史）」。

完整安全架构与漏洞反馈方式见 [SECURITY.md](SECURITY.md)。

## 质量门禁

每次改动均由 6 层自动化门禁守护：

```bash
npm run check:all
```

1. `typecheck` — 前后端严格 TypeScript 类型检查。
2. `build:web` — 前端 Vite 生产构建。
3. `check:privacy` — 全仓扫描，拦截真实密钥、个人路径、内网域名或未授权截图。
4. `check:ui` — 强制校验界面红线（零原生 `<select>`、图标与文案规范）。
5. `test` — 基于 Node 内置 `node:test` 的完整单测与集成测试。
6. `test:e2e` — 无头 Chromium 实跑核心页面、弹窗与布局几何校验，要求 0 报错。

## 社区

欢迎在 [LINUX DO](https://linux.do) 社区或 GitHub Issues 交流使用体验、提交新 Agent 解析器与改进建议。

## 开源协议

[MIT](LICENSE)
