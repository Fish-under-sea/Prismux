# 本机环境档案 · 模板

> 复制本文件为 `local/<规范化用户名>.md` 后填写（规范见 [`../README.md`](../README.md)）。
> 本文件仅记录本机环境事实（路径、工具链、缓存目录、凭据文件磁盘路径与单机现象）；**严禁写入任何 Token、密码、API Key 或凭据正文**；跨机器规则统一维护在仓库根 [`AGENTS.md`](../../../AGENTS.md)。

> 机器：<原始用户名>（`$env:USERNAME` / `$USER`），用户目录 `<用户主目录>`。

## 一、工作区与仓库路径

| 项 | 值 | 备注 |
| :--- | :--- | :--- |
| 本仓路径 | | Prismux 本地克隆根目录 |
| 数据与运行目录 | | 默认 `~/.prismux`（或便携模式 `<可执行目录>/data`） |
| 一次性产物目录 | `<本仓>\.work` | 临时构建与实验产物目录，不入库 |
| 可复用工具 / 脚本根 | | 本机通用可复用工具或脚本根目录（无则填「无」） |

## 二、本仓工具链

| 工具 | 路径与版本 | 用途与备注 |
| :--- | :--- | :--- |
| PowerShell / Shell | | 默认推荐 `pwsh` 7+ |
| Node（常规 / TS 脚本 / 测试） | | 要求 `>= 24.12.0`（支持原生 TS 运行 `scripts/*.ts`） |
| Node（大包发布备用版） | | 规避部分机器 Node 24 大 buffer zlib 异常（如 Node 22 LTS；无异常可填「同常规版」） |
| pnpm | | 要求 `>= 10.0.0`，建议匹配根 `packageManager`（`12.3.4`） |
| Rust / Cargo（Electron 44 原生组件） | | 要求 `>= 1.85`（用于编译 `native/resource-monitor` 等原生二进制；填写 `rustc` / `cargo` 路径与版本） |
| Git / GitHub CLI | | `git`、`gh` 路径与版本；`gh` 可注明已登录账号名（仅账号名，勿写令牌） |

## 三、环境变量与包缓存目录

| 变量 / 目录 | 建议值或路径 | 说明 |
| :--- | :--- | :--- |
| `pnpm` Store 目录 | | 可写入的 pnpm content-addressable store 路径 |
| `npm_config_cache` | | npm 缓存目录（避免默认用户目录受限报 `EPERM`） |
| `RUSTUP_HOME` | | 自定义 Rustup 目录（默认 `~/.rustup`） |
| `CARGO_HOME` | | 自定义 Cargo 目录（默认 `~/.cargo`） |
| `PATH` 临时前置项 | | 如需前置备用 Node 22 或 Rust `cargo/bin` 时注明 |

## 四、凭据文件位置（仅写磁盘路径，严禁写凭据正文）

| 凭据类型 | 磁盘文件路径 | 备注 |
| :--- | :--- | :--- |
| npm 令牌 | | 如 `~/.npmrc` |
| Git 凭据 | | 如 `~/.git-credentials` 或系统凭据管理器 |
| GitHub CLI 认证 | | 如 `~/.config/gh/hosts.yml` 或 `%APPDATA%\GitHub CLI\hosts.yml` |
| 其他外部服务凭据 | | 如有（仅写文件路径与权限要求，如 `0600`） |

## 五、本机特有现象与处置

| 现象 | 处置 |
| :--- | :--- |
| | |

## 六、最近一次核对

- 日期：
- 核对人：
