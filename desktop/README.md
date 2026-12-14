# idid Desktop (Experimental)

Optional native desktop wrapper built with **Tauri 2 + a single bundled portable Node.js 22 binary**.
The CLI (`npx useidid` / `idid`) remains the primary distribution; this desktop directory is **not** published to npm and is distributed via GitHub Releases.

## How it works

- **Zero background daemon, zero auto-start**: opening the app starts the bundled Node 22 binary running `dist/cli.js serve --port 0 --bind 127.0.0.1 --no-open` on a random free loopback port and opens the native window directly. Closing the app cleanly terminates the Node child process.
- **Shared local state**: reads and writes the exact same `~/.idid/idid.db` and `~/.idid/config.json` as the CLI.
- **Incremental sync & overdue catch-up on launch**: opening the app runs one incremental sync automatically. If you turned on scheduled auto-classification or weekly topic cleanup in Settings and a cycle was missed while the app was closed, it catches up once behind the 0-token dirty gate; if schedules are off, nothing extra runs.

## First-launch note (unnotarized experimental builds)

Experimental GitHub Releases installers are currently **not notarized** (macOS `.dmg` builds are ad-hoc signed; Windows builds are unsigned):

- **macOS (Apple Silicon & Intel `.dmg`)**: after dragging `idid.app` to `/Applications`, clear the browser download quarantine flag once in Terminal (no manual `codesign` needed):
  ```bash
  xattr -cr /Applications/idid.app
  ```
  (Or open **System Settings → Privacy & Security** and click **Open Anyway**.)
- **Windows (x64)**:
  - **Portable `.zip` (Recommended)**: download `idid_<version>_x64-portable.zip`, unzip anywhere, and double-click `idid.exe` directly (no installation, zero background process when closed).
  - **Installer (`*-setup.exe`, optional)**: provided if you prefer Start Menu integration or need automatic WebView2 bootstrapping on older Windows 10.
  - If Windows SmartScreen prompts "Windows protected your PC", click **More info → Run anyway**.

---

## 实验性桌面端说明（中文）

这是基于 **Tauri 2 + 内置精简 Node.js 22 单文件** 的可选桌面端外壳（不打包进 npm，随 GitHub Releases 提供），CLI（`npx useidid`）仍是主入口。

- **零后台驻留、不改开机启动项**：打开 App 自动在本地随机空闲端口启动内置 Node 服务并展示界面，关闭窗口立即干净回收子进程。
- **与 CLI 共用数据**：直接复用 `~/.idid/idid.db` 和 `~/.idid/config.json`。
- **打开自动增量同步 + 超期补跑**：启动后自动做一次增量同步；仅当你在设置里开启了定时归类或每周整理且已超周期时，才会在同步后补跑一次（无新增变动 0 消耗）；未开启定时则完全不动。

### 未公证安装包首次放行说明

- **macOS（已做 ad-hoc 整包签名，未公证）**：把 `idid.app` 拖入「应用程序」后，仅需在终端清一次下载隔离属性即可（无需手动 `codesign`）：
  ```bash
  xattr -cr /Applications/idid.app
  ```
  （或在「系统设置 → 隐私与安全性」点击「仍要打开」。）
- **Windows（未签名）**：
  - **绿色免安装便携版 `.zip`（推荐）**：下载 `idid_<version>_x64-portable.zip`，解压后直接双击 `idid.exe` 即可运行（无需安装，关窗即停）。
  - **安装版 `*-setup.exe`（可选）**：适合需要开始菜单入口或在较老 Windows 10 上自动补装 WebView2 的场景。
  - 如 SmartScreen 拦截提示“Windows 已保护你的电脑”，点击「更多信息 → 仍要运行」。

---

## Building locally (requires Rust + Tauri 2 prerequisites)

```bash
# 1. Build idid server & Web UI in repo root
npm run build

# 2. Stage runtime + bundled portable Node 22 binary
node desktop/scripts/prepare-sidecar.mjs

# 3. Install Tauri CLI and build native installer
npm --prefix desktop install
npm --prefix desktop run build
```

For quick local dev using your local Node binary without downloading from nodejs.org:

```bash
npm run build
node desktop/scripts/prepare-sidecar.mjs --use-local-node
npm --prefix desktop run dev
```
