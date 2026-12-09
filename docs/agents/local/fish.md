# 本机环境档案 · Fish

> 机器：Fish（`$env:USERNAME`），用户目录 `C:\Users\Fish`。
> 跨机器工程红线、通用环境坑与提交/发版门禁见仓库根 [`AGENTS.md`](../../../AGENTS.md)；档案规范见 [`../README.md`](../README.md)。
> **安全提示**：本文件仅记录路径与版本事实，严禁写入任何 Token、密码、API Key 或凭据正文。

## 一、工作区与实机保护路径

| 项                             | 路径                                         | 说明                                                         |
| :----------------------------- | :------------------------------------------- | :----------------------------------------------------------- |
| 本仓路径                       | `D:\Fish-code\AGY\Prismux`                   | 主开发工作区（临时实验产物放 `.work\`）                      |
| 实机运行数据（只读保护）       | `C:\Users\Fish\.prismux`                     | 实机 SQLite 记忆库与插件凭据根；开发测试期间严禁修改或覆盖   |
| 实机安装目录（只读保护）       | `%LOCALAPPDATA%\Programs\Prismux`            | 实机安装二进制；开发测试期间严禁触碰或覆盖                   |
| Steam 创意工坊壁纸库（431960） | `D:\Steam\steamapps\workshop\content\431960` | Electron 44 实机 Web / Scene（`scene.pkg`）壁纸 E2E 验证素材 |
| 可复用脚本与经验根             | `D:\Fish-code\工具\可复用脚本与经验\`        | 本机跨项目脚本与排障经验沉淀目录                             |

## 二、本仓工具链（实测版本）

| 工具                     | 路径与版本                                                               | 用途                                                     |
| :----------------------- | :----------------------------------------------------------------------- | :------------------------------------------------------- |
| PowerShell               | `pwsh 7.6.6`                                                             | 默认命令行入口                                           |
| Node（常规 / TS / 测试） | `C:\Program Files\nodejs\node.exe`（`v24.14.0`）                         | 默认 `PATH` 入口，直接跑 `scripts/*.ts` 与 `node --test` |
| Node（npm 大包发布备用） | `D:\Fish-code\工具\可复用工具集\Node22`（`v22.23.4`）                    | 发布 npm 大包避开 Node 24 zlib 异常时前置入 `PATH`       |
| pnpm                     | `12.3.4`                                                                 | Workspace 包管理与任务执行                               |
| Rust / Cargo             | `D:\Fish-code\工具\可复用工具集\Rust\1.99.1`（`rustc` / `cargo 1.99.1`） | 构建与测试 `native/resource-monitor`（传 `-j 1`）        |
| Git / GitHub CLI         | `git 2.52.0.windows.1`、`gh 2.89.0`                                      | `gh` 已登录账号 `Fish-under-sea`                         |

## 三、本机缓存与环境变量（已固化于 User 环境变量，归集 D 盘）

| 变量 / 目录              | 实测值                                                  | 说明                                                     |
| :----------------------- | :------------------------------------------------------ | :------------------------------------------------------- |
| `pnpm` Store             | `D:\Fish-code\工具\可复用工具集\pnpm-store\v11`         | `pnpm store path` 持久化包缓存                           |
| `npm_config_cache`       | `D:\Fish-code\工具\可复用工具集\npm-cache`              | npm 缓存目录                                             |
| `ELECTRON_CACHE`         | `D:\Fish-code\工具\可复用工具集\electron-cache`         | Electron 44 二进制缓存                                   |
| `ELECTRON_BUILDER_CACHE` | `D:\Fish-code\工具\可复用工具集\electron-builder-cache` | Electron 打包器与 NSIS 缓存                              |
| `RUSTUP_HOME`            | `D:\Fish-code\工具\可复用工具集\Rust\1.99.1\rustup`     | Rustup 工具链目录                                        |
| `CARGO_HOME`             | `D:\Fish-code\工具\可复用工具集\Rust\1.99.1\cargo`      | Cargo 缓存目录（执行前将 `...\cargo\bin` 前置入 `PATH`） |

```powershell
# Rust native/resource-monitor 构建前如未入 PATH，前置 cargo\bin（pwsh）
$env:PATH = "D:\Fish-code\工具\可复用工具集\Rust\1.99.1\cargo\bin;$env:PATH"
cargo test -j 1
```

## 四、凭据文件磁盘路径（严禁写正文）

| 凭据类型               | 磁盘文件路径                                         | 说明                                           |
| :--------------------- | :--------------------------------------------------- | :--------------------------------------------- |
| npm 凭据               | `C:\Users\Fish\.npmrc`                               | 认证失效时由本机用户刷新                       |
| Git / Gitee HTTPS 凭据 | `C:\Users\Fish\.git-credentials`                     | 同时供 `scripts/publish-gitee-release.ts` 读取 |
| GitHub CLI 认证        | `C:\Users\Fish\AppData\Roaming\GitHub CLI\hosts.yml` | 账号 `Fish-under-sea`                          |
| GitHub SSH 密钥        | `C:\Users\Fish\.ssh\id_rsa`                          | 命令级 SSH 推送通道使用                        |

## 五、本机特有现象与处置

> 跨机器通用坑（`schannel` OpenSSL、Clash TUN 清 `HTTP(S)_PROXY`、Rust `-j 1`）见根 `AGENTS.md` 第三节，此处仅记单机特有项：

| 现象                                                                 | 处置                                                                                                                                                     |
| :------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `127.0.0.1:7895` 代理导致 GitHub 大仓推送 OpenSSL EOF 断流           | 命令级通过 `GIT_CONFIG_COUNT` 注入 `url.git@github.com:.insteadOf=https://github.com/` 改走已认证 SSH，保持 `.git/config` 为 HTTPS 且不改 `~/.gitconfig` |
| Windows 下直接运行 GUI 版 `electron.exe` 立即返回，无法等待 E2E 结束 | 在 `pwsh` 中用 `Start-Process -Wait` 拉起并等待退出，结束后确认零残留 `electron.exe`                                                                     |

## 六、最近一次核对

- 日期：2026-12-09
- 核对人：Fish
