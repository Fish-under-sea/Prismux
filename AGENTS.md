# Prismux · Agent 必读

> 本文件仅承载**跨机器工程红线、不可自动化的决策口径与交付流程**。
> 本机路径、工具链版本、缓存目录与凭据磁盘路径统一放在 `docs/agents/local/<规范化用户名>.md`（规范见 [`docs/agents/README.md`](./docs/agents/README.md)）；历史架构宪法见 [`docs/specs/master-prompt-v1.3.md`](./docs/specs/master-prompt-v1.3.md) 与 [`docs/specs/ui-ux-design-mandate.md`](./docs/specs/ui-ux-design-mandate.md)（**只读归档，未经明确授权严禁修改**）；插件开发与 Hook/Token 详表见 [`docs/plugins/plugin-development-guide.md`](./docs/plugins/plugin-development-guide.md) 与 [`docs/plugins/official-hooks-and-theme-tokens.md`](./docs/plugins/official-hooks-and-theme-tokens.md)。

## 零、开工前先读本机环境档案

1. 读取 `$env:USERNAME`（Linux/macOS 回退 `$USER`/`whoami`），小写化并将空白、`\`、`/`、`:` 及非 ASCII 转为 `-`（合并连续 `-`、去首尾 `-`），读取 `docs/agents/local/<规范化用户名>.md`（如 `Fish` → `docs/agents/local/fish.md`）。
2. 若缺失，复制 [`docs/agents/local/_template.md`](./docs/agents/local/_template.md) 填写后按精确路径**单独提交**（严禁写入任何 Token/密码/API Key 正文）。
3. **优先级**：本机路径、缓存、凭据路径与单机网络现象以个人档案为准；工程红线、品牌常量、合规口径与交付门禁以本文件为准。

## 一、品牌常量、Workspace 边界与工具链约定

| 常量                          | 标准值                                          | 说明                                                                          |
| :---------------------------- | :---------------------------------------------- | :---------------------------------------------------------------------------- |
| `APP_NAME` / `APP_SLUG`       | `Prismux` / `prismux`                           | 正式名称 / CLI 与 `~/.prismux`（严禁混入 `fish` 词根或遗留 `<APP_*>` 占位符） |
| `NPM_SCOPE` / `PLUGIN_PREFIX` | `@prismux` / `prismux-plugin-`                  | 内部包与官方插件作用域 / 社区插件前缀（Topic：`prismux-plugin`）              |
| 上游仓库                      | `https://github.com/Fish-under-sea/Prismux.git` | 100% 第一方统一 Monorepo（`pnpm-workspace.yaml` 为目录单一真相源）            |

- **工具链**：`Node >= 24.12.0`、`pnpm@12.3.4`、`vite-plus`（`vp`）、`TypeScript >= 5.8`（自研包遵守 `NodeNext` + `verbatimModuleSyntax`，相对导入带 `.js` 后缀，纯类型用 `import type`）、`Electron 44`、`React 19`、`Rust >= 1.85`。
- **职责分层**：视觉与壁纸引擎保持外置沉淀于 `packages/prismux-appearance` 与 `packages/prismux-wallpaper`；守护进程、记忆、插件内核与同步沉淀于 `apps/daemon` 与 `packages/{protocol,memory-core,cordis-kernel,sync-vault}`。
- **零依赖运维脚本**：`scripts/` 下运维脚本直接由 Node 24 原生 TS 运行，禁止使用 `enum` 或构造函数参数属性等需转译语法。
- **Git Hooks 洁净**：执行 `pnpm install` / `vp` 必须设 `VP_GIT_HOOKS=0`；严禁向 `.git/config` 写入 `core.hookspath` 或修改 `~/.gitconfig`。

## 二、绝对工程红线

> 机械可检规则（循环依赖、品牌纯净、热路径同步阻塞、私有端点、插件零运行期 `@prismux/*` 导入、许可门禁、供应链 SHA 固定与文档断链）已由 `pnpm test:scripts` 与 `.github/workflows/pr-ci.yml` 自动兜底；以下为开发与评审必须守住的架构与合规边界：

1. **纯本地零遥测与独立底座**
   - 彻底切断一切静默遥测、远端云账号绑定与冷启动外联；远控仅保留局域网 / Tailscale 纯二维码配对，严禁恢复云端登录或付费导流。
2. **禁止回流 4 项已裁撤冗余模块**
   - 禁止实现脱离会话的重型项目看板（Task Board）、AgentTeam DAG、Skill Lens、Visual Companion 及自建重型会话归档后端；统一以五大原语替代（`PersistentPtyPool`、`HandoffEngine`、`CollectorAndGuard`、`LifecycleHookBus`、`WorktreeSandbox`）。
   - **保留并持续打磨**：原生轻量线程归档（`/settings/archived`）与 Orca 轻量「工作区板（`/workspace-board`）」及「任务（`/tasks`）」。
3. **单文件 SQLite 记忆与物理隔离**
   - 固定单文件 `~/.prismux/data/memory.db`（`SQLite WAL + FTS5 + sqlite-vec`），零 PostgreSQL/Qdrant/MinIO/Obsidian 客户端运行依赖；主记忆层坚持小而精准的原子化存储与小预算渐进式检索。
   - 查询层必须在传输层通过 `forwardIdentity` 覆写 `_callerScope`，**绝不信任模型自报参数**；`qq_group:<gid>` 物理锁定 `WHERE namespace = 'social/qq-group-' || :gid AND deleted_at IS NULL`。
4. **原生 CLI 身份、Antigravity 合规（2026-12-01 第 6 条）与订阅风控护栏**
   - **严禁覆写上游 CLI 原生身份**：保持 Codex 原生 `codex_cli_rs`、Claude Code 原生入口、Antigravity 本机未修改官方 `agy` / `agy acp` / `agy -p` 通道；严禁私有端点（`cloudcode-pa`、`v1internal`）、窃读 `state.vscdb`/Keyring/Cookie、裸模型反代或多号池化；额度维持 15 分钟随机抖动缓存 + 懒刷新 + 不并发双开 `/credits`。
   - **Antigravity 三档分级边界**：
     - **免签直通**：本人单人官方 `agy` + Google 第一方 Gemini 模型（桌面主秘书、跨代理/蜂群、本人唯一 5–13 位纯数字 QQ 白名单私聊、精确个人发件人白名单邮箱严禁 `*@domain`、带四层熔断的夜间工场、间隔 ≥ 15 分钟本机定时任务）。
     - **Switch A 默认锁定（HTTP 403）**：AGY 内置第三方模型（如 Claude）与辅助纯文本 JSON 生成，仅在用户于 `/settings/providers#subscription-risk-waiver` 签署统一免责并开启 Switch A 后解锁。
     - **永久硬锁（`AGY_MULTI_USER_FORBIDDEN`）**：QQ 群聊陪聊与外部 Webhook 永久禁调个人 AGY（须路由至非 AGY 的 `qqGroupFallbackProvider` / 本地引擎，未配则硬拦截）。
   - **统一鉴权探针与 Switch B**：`PrismuxProviderProbeService` 无侵入分类 `api_or_custom` / `local` / `subscription_oauth` / `unknown`，严禁将 CCS / Magpie / 自定义端点 / API Key / Cloud IAM / `unknown` 误判为 `subscription_oauth` 且零读凭据正文；外部个人订阅 OAuth（Claude Code / Codex）跨代理/蜂群默认 403（须签免责开 Switch B），`api_or_custom` 与 `local` 100% 免签直通。
   - **免责弹窗交互红线**：双层磨砂模糊 + 5 秒强制倒计时 + 单行完整原文确认输入框；严禁一键复制按钮或「可复制/粘贴」文案，仅保留自然文本选中（`select-text`）。
5. **官方独立插件严禁预装**
   - 当前活跃官方插件为 **`qq`** 与 **`composer-mascots`**（以 `plugins-official/catalog/official.json` 为单一真相源），独立存于 `plugins-official/` 按需安装；核心主程序与桌面安装包严禁捆绑任何官方插件。
   - `pet`、`ssh`、`fishdock-hook` 已永久停用并移除，严禁重新打包或上架；社区/官方插件均受 `distribution: "managed"` 托管单写锁、免 Git 无脚本流式安装与 `0600` 独立凭据隔离约束（详规见插件指南）。
6. **视觉层 0 Token 开销与界面/壁纸一致性**
   - **纯宿主 0 Token**：壁纸、8 分区 360° Fresnel 液态玻璃、6 款诗意基底（`pure` / `starry-violet` / `emerald-stars` / `sakura-drift` / `ocean-caustics` / `gilded-lunar`，右侧边栏与 `/settings/appearance` 双向同步）、24h 动态天穹、伴宠挂件、字体调色、音频律动与安装向导严禁向大模型注入 Tool Schema 或 System Prompt；须保持 ≥ 4.5:1 无障碍对比度与无 GPU / 减少透明度降级。
   - **画框、文件树与设置页一致性**：`<PrismuxStageFrame>`（`14px` 内凹圆角 + 单层 `shellCutout` SVG 遮罩）覆盖含最大化右侧边栏在内的主工作区且避免双重模糊；`@pierre/trees` 文件树全部焦点与选中色绑定 `--pmx-accent` / `--pmx-glass-base-*`（禁硬编码 `#009fff`）；全部 `/settings/*` 统一全宽布局（`SettingsPageContainer width="full"`、`max-w-none`、`px-6`）。
   - **Steam Web / Scene 壁纸红线**：Web 壁纸须执行零 Referer `../` 越界钳制、画布尺寸与就绪守卫并接入全局静音控制器（默认静音）；Scene（`scene.pkg`）4K/8K 图像与内置 MP4 走零拷贝 Range 流与视口百分比缩放布局，骨骼偶动画（Puppet）与 GPU 压缩 DXT 背景必须完整回退至 `preview.gif` / `preview.jpg`。

## 三、跨机器高频环境坑

| 现象                                             | 标准处置                                                                                                    |
| :----------------------------------------------- | :---------------------------------------------------------------------------------------------------------- |
| Node 24 `npm pack/publish` 大包报 `Z_DATA_ERROR` | 插件归档走 `pnpm plugin:pack`（含 `gunzipSync` 回环自检）；npm 大包发布切换至个人档案中的 Node 22 LTS       |
| Windows 深路径 `Filename too long`               | Git 命令显式带 `-c core.longpaths=true`                                                                     |
| Windows Rust 链接偶发 `0xC0000005`               | 在 `native/resource-monitor` 固定传 `cargo check/test/build -j 1`                                           |
| Electron 派生的子进程 / PTY 误入纯 Node 模式     | 子进程 `env` 必须剔除 `ELECTRON_RUN_AS_NODE`                                                                |
| `node --test` 在受限沙箱报 `spawn EPERM`         | 常规环境用默认进程隔离；仅沙箱被拒时临时加 `--test-isolation=none`，真子进程用例须单次授权重跑              |
| `git`/网络 `unexpected eof` 或 `schannel` 异常   | Git 追加 `-c http.sslBackend=openssl -c http.version=HTTP/1.1`；TUN 模式若残留 `HTTP(S)_PROXY` 先清空再直连 |
| `vp` / `pnpm install` 写脏 `core.hookspath`      | 固定 `VP_GIT_HOOKS=0`，提交前核验 `git config --local --get core.hookspath` 为空                            |

## 四、提交与交付规范

- **命令行与提交**：Windows 默认 `pwsh`；遵循中文 Conventional Commits（`<type>(<scope>): <简明中文描述>`）原子提交；**严禁 `git add .` / `git add -A`**，一律精确路径暂存。
- **禁入库物**：`.work/`、任何凭据（`.env`、`.npmrc`、密钥）、构建产物（`dist/`、`dist-electron/`、`target/`、`*.wb-plugin`、`*.sha256`）及未授权修改的 `docs/specs/*`。
- **临时产物清理与档案分流**：一次性产物统一落 `.work/`，收尾仅按精确路径清理本人产物；个人环境档案（`docs/agents/local/<user>.md`）须与业务/发版提交严格分离。

## 五、标准发版与四端交付门禁

1. **版本递进与命名口径**：
   - 除非用户指定版本号，按改动量级自主抉择：**大版本递进**（修订号 `+0.0.1`，RC 归 `1`，用于新功能/架构或交互重设计）或 **小版本递进**（修订号不变，RC `+1`，用于修补/热修/微调）；未经明确要求严禁 `+0.1` 跳级。
   - **满 9 进 1**：修订号为 `9` 再 `+0.0.1` 时进位至下一个次版本（如 `0.2.9-rc.x` → `0.3.0-rc.1`，严禁 `0.2.10`）；`0.9.9` 进位 `1.0.0` 前须先向用户确认。
   - **大小写约定**：Release 标题、UI 与文档用大写 `RC`（`Prismux v0.3.8-RC.2`，GitHub `--latest` + `isPrerelease: false`，Gitee `prerelease: false`）；SemVer、Git Tag、`package.json` 与 npm 用小写 `rc`（`0.3.8-rc.2`、`v0.3.8-rc.2`，npm RC 带 `--tag rc`）。
   - 用 `node scripts/update-release-package-versions.ts <version>` 同步全仓与活跃插件版本，更新 `README.md` / `README.en.md`，运行 `node scripts/render-readme.mjs` 重绘资产并肉眼核验版本卡。
2. **发版前强制 PR CI 等价预检（阻断打包发版）**：
   - 清空代理后，**在执行 `pnpm release:build`、打标或推送前**，必须按 `.github/workflows/pr-ci.yml` 在本地完整跑绿以下三组等价预检（任一项失败即阻断打包发版，严禁先推后补）：
     - **守卫与格式**：`pnpm test:scripts` 与 `pnpm fmt:check`（更新 `README*.md` 或 `plugins-official/catalog/official.json` 后须复跑 `pnpm fmt:check`，并核验 `official.json` 与发版产物 SHA-256 一致）；
     - **构建与严格类型检查**：构建 `@prismux/{protocol,cordis-kernel,memory-core,sync-vault,appearance,wallpaper,daemon,plugin-qq,plugin-composer-mascots}` 与 `vp run build:desktop`，跑绿 `@prismux/{core-contracts,core-shared,client-runtime,provider-acp-registry}` 的 `typecheck`，并对 `@prismux/desktop` 与 `@prismux/web` 执行 `effect-tsgo tsrs --noEmit`（覆盖测试文件与 `exactOptionalPropertyTypes`）；
     - **单测与仓内卫生**：跑绿 `@prismux/{protocol,cordis-kernel,memory-core,sync-vault,appearance,wallpaper,plugin-qq,plugin-composer-mascots,core-contracts,daemon}` 及本次改动受影响包的单测；核查 `docs/specs/*` diff 为 0、`core.hookspath` 为空、`~/.gitconfig` 未改；关键 UI 改动启动实机 Electron 44 截屏自审并确保收尾零残留 `electron.exe`。
3. **打包红线（`pnpm release:build`）**：Windows NSIS 须 `perMachine: false`、默认 `$LOCALAPPDATA\Programs\Prismux`、双语快捷方式页、非 `.asar` `vec0.dll` 与随包 `7za.exe`、**零预装官方插件**；仅打包活跃官方插件（`qq`、`composer-mascots`），严禁打包已停用插件。
4. **打标、双推与四端验收**：
   - 打 Annotated Tag `v<version>`，推送 `main` 与 `v<version>` 至 `origin`（GitHub）与 `gitee`，并确认 `main` 触发的 `.github/workflows/pr-ci.yml` 全部作业通过。
   - **GitHub Release**：标题大写 `RC`、`--latest`，上传完整安装包与全部活跃插件归档并校验服务器 SHA-256；**严禁删除历史 Release 或附件**。
   - **Gitee Release**：`scripts/publish-gitee-release.ts` 上传 80 MB `.7z.001..N` 分卷与活跃插件附件，验匿名 `HEAD 200` 与 SHA-256，并**自动清理旧版 Gitee 附件（保留历史说明页）**。
   - **GitHub Packages**：确认 `.github/workflows/publish-github-packages.yml` 成功发布全部活跃插件包，并保持废弃包零残留（Packages 计数严格等于活跃插件数）。
   - **npm（`npmjs.org`）**：切 Node 22 LTS 发布全部活跃插件包（`--tag rc`），确保已停用包维持 `npm deprecate`，用 `npm view` 核验线上最新版本号。
