# Prismux · Agent 必读

> 本文件仅承载**跨机器工程红线、模块化复用入口、不可自动化的决策口径与交付门禁**。
> 本机路径、工具链与凭据磁盘路径见 `docs/agents/local/<规范化用户名>.md`（规范见 [`docs/agents/README.md`](./docs/agents/README.md)）；历史架构宪法见 [`docs/specs/master-prompt-v1.3.md`](./docs/specs/master-prompt-v1.3.md) 与 [`docs/specs/ui-ux-design-mandate.md`](./docs/specs/ui-ux-design-mandate.md)（**只读归档，未经明确授权严禁修改**）；插件开发与 Hook/Token 详表见 [`docs/plugins/plugin-development-guide.md`](./docs/plugins/plugin-development-guide.md) 与 [`docs/plugins/official-hooks-and-theme-tokens.md`](./docs/plugins/official-hooks-and-theme-tokens.md)。

## 零、开工前先读本机环境档案

- 按 [`docs/agents/README.md`](./docs/agents/README.md) 规范化 `$env:USERNAME` 后读取 `docs/agents/local/<规范化用户名>.md`（如 `Fish` → `docs/agents/local/fish.md`）；缺失时复制 [`docs/agents/local/_template.md`](./docs/agents/local/_template.md) 单独提交（严禁写入凭据正文）。
- **优先级**：单机路径、缓存、凭据路径与本机网络现象以个人档案为准；工程红线、品牌常量、合规口径与交付门禁以本文件为准。

## 一、品牌常量、工具链与模块化复用地图

| 常量                          | 标准值                                          | 说明                                                                          |
| :---------------------------- | :---------------------------------------------- | :---------------------------------------------------------------------------- |
| `APP_NAME` / `APP_SLUG`       | `Prismux` / `prismux`                           | 正式名称 / CLI 与 `~/.prismux`（严禁混入 `fish` 词根或遗留 `<APP_*>` 占位符） |
| `NPM_SCOPE` / `PLUGIN_PREFIX` | `@prismux` / `prismux-plugin-`                  | 内部包与官方插件作用域 / 社区插件前缀（Topic：`prismux-plugin`）              |
| 上游仓库                      | `https://github.com/Fish-under-sea/Prismux.git` | 第一方 Monorepo（包边界以 `pnpm-workspace.yaml` 为单一真相源）                |

- **工具链**：`Node >= 24.12.0`、`pnpm@12.3.4`、`vite-plus`（`vp`）、`TypeScript >= 5.8`（自研包遵守 `NodeNext` + `verbatimModuleSyntax`，相对导入带 `.js` 后缀，纯类型用 `import type`）、`Electron 44`、`React 19`、`Rust >= 1.85`；`scripts/` 直接由 Node 24 原生 TS 运行（禁 `enum` 与参数属性）。
- **Git Hooks 洁净**：执行 `pnpm install` / `vp` 必须设 `VP_GIT_HOOKS=0`；严禁写 `.git/config` 的 `core.hookspath` 或改 `~/.gitconfig`。

### 复用入口与单一真相源（动手前先查后建，严禁重复造轮子）

| 分层 / 领域            | 唯一复用入口（SSOT）                                                                                                                                          | 禁止行为                                                                           |
| :--------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------ | :--------------------------------------------------------------------------------- |
| **协议与公共类型**     | `packages/contracts`（`@prismux/core-contracts`）、`packages/protocol`（`@prismux/protocol`）、`packages/shared`                                              | 禁止在前端/路由手写重复 DTO 副本（Web 守护进程客户端须复用 `@prismux/protocol`）   |
| **Server 编排与仓储**  | `apps/server/src/orchestration-v2/ProjectionStore.ts`（薄门面）+ `storage/*`（11 个分域仓储）、`apps/server/src/storage/internalStorageHttp.ts`               | 禁止外部模块绕过仓储直拼 SQL 或把逻辑塞回 `ProjectionStore.ts` 门面                |
| **Server 持久化底座**  | `packages/shared/src/nodeSqliteClient.ts`（读写/Checkpoint Worker 池）、`packages/shared/src/atomicWrite.ts`、`apps/server/src/persistence/`                  | 禁止非事务 `SELECT` 遗漏 `NodeSqliteClient.readOnly` 阻塞单 Writer                 |
| **Daemon 持久化底座**  | `apps/daemon/src/storage/DaemonStateDb.ts`（`data/daemon-state.db`）、`VersionedJsonStore.ts`、`apps/daemon/src/utils/atomicWrite.ts`                         | 禁止手搓裸 `renameSync`/裸写 JSON/吞错静默覆写；高频集合态入库不新增散落 JSON      |
| **Daemon HTTP 路由**   | `apps/daemon/src/server/DaemonRpcServer.ts`（宿主）+ `apps/daemon/src/server/routes/*.ts`                                                                     | 禁止向 `DaemonRpcServer.ts` 主文件堆砌新业务 `if/else` 路由                        |
| **记忆、同步与内核**   | `packages/memory-core`、`packages/sync-vault`（`portableMode` + `SyncChannelStateStore`）、`packages/cordis-kernel`                                           | 禁止绕过 `trustedCallerScope`；禁止用 `HEAD` 取远端最新 ETag 绕过乐观锁            |
| **Web 持久化与大对象** | `apps/web/src/lib/storageFacade.ts`、`apps/web/src/lib/blobStorage.ts`、`apps/web/src/connection/{storage,environmentCleanup,registerEnvironmentCleaners}.ts` | 禁止新写裸 `localStorage`、禁止将 Base64 大图塞进 `localStorage`、禁漏环境清理注册 |
| **Web 核心领域模块**   | `apps/web/src/prismux/daemon/*`、`apps/web/src/composer/*`、`apps/web/src/rightPanel/*`                                                                       | 禁止把领域客户端、草稿持久化、面板算法回塞进顶层巨型 Store 门面                    |
| **UI、主题与 i18n**    | `packages/prismux-appearance`（`--pmx-*`）、`packages/prismux-wallpaper`、`apps/web/src/components/ui/*` & `settings/*` & `i18n`                              | 禁止重复造已有按钮/弹窗/下拉/表单/设置容器组件；改文案必跑 `pnpm i18n:check`       |

### 模块化设计铁律

1. **先查后建**：新增组件、Hook、Store、Repository、HTTP 路由、工具函数前必须先检索上表复用入口；仅当既有实现确实无法承载时才新建，并须在说明中写清无法复用的原因。
2. **薄门面 + 分域子模块**：禁止继续向已有超大文件堆积新功能；严格遵守 `scripts/__tests__/arch-guards.test.ts` 的零运行期循环依赖与门面行数棘轮（`ProjectionStore <= 400`、`DaemonRpcServer <= 2200`、`daemonClient <= 750`、`composerDraftStore <= 3100`、`rightPanelStore <= 1800`）。
3. **无状态纯逻辑分离**：状态迁移、过滤、裁剪、合并算法尽量沉淀为可单测纯函数模块，与 IO/React/SQL 副作用解耦。

## 二、绝对工程红线

> 机械可检规则（循环依赖、单库所有权、统一原子写、门面行数棘轮、品牌纯净、热路径阻塞、私有端点、零冷启动外联、插件零运行期 `@prismux/*` 导入、许可与供应链 SHA、文档断链）已由 `pnpm test:scripts`、`oxlint-plugin-prismux`（`pnpm lint`）与 [`.github/workflows/pr-ci.yml`](./.github/workflows/pr-ci.yml) 自动兜底；以下为开发与评审必须守住的架构与合规边界：

1. **纯本地零遥测与独立底座**
   - 彻底切断一切静默遥测、远端云账号绑定、冷启动外联与扫码远控/口袋审查/Tailscale 暴露；本机后端严格回环（`127.0.0.1`），跨机连接仅保留本机 SSH 隧道，严禁恢复云端登录、云端 `prismux:cloud-auth` IDB、`--tailscale-serve`、远程配对或付费导流。
2. **禁止回流 4 项已裁撤冗余模块**
   - 禁建脱离会话的重型项目看板（Task Board）、AgentTeam DAG、Skill Lens、Visual Companion 及自建重型归档后端；统一以五大原语替代（`PersistentPtyPool`、`HandoffEngine`、`CollectorAndGuard`、`LifecycleHookBus`、`WorktreeSandbox`）。保留并持续打磨原生轻量线程归档（`/settings/archived`）、Orca 轻量工作区板（`/workspace-board`）与任务（`/tasks`）。
3. **三库单一所有权、隔离与凭据安全**
   - **`statev2.sqlite` 归 `apps/server` 独占**：Daemon 或外部工具严禁跨进程直连该 SQLite 文件或向 `userdata/` 写快照，一律经 `/api/internal/storage/*` 交互；非事务读走 `NodeSqliteClient.readOnly`；超期软删除线程与 FTS5、过期配对链接与终态 outbox 由 `ProjectionMaintenance` 周期回收；非 Git checkpoint 归位 `<baseDir>/checkpoints/non-git` 并由 `storageCleanup` 托管。
   - **`memory.db` 归 `packages/memory-core` 管理**：固定单文件 `<dataDir>/data/memory.db`（`SQLite WAL + FTS5 + sqlite-vec`，`PRAGMA user_version` 迁移，Win32 `mmap_size=0`，零 Obsidian/外部 DB 依赖）。传输层经 `forwardIdentity` 覆写 `_callerScope`，**绝不信任模型或插件自报参数**；`query`/`upsert`/`upsertBatch`/`softDelete` 均在 SQL 事务层对 `qq_group:<gid>` 物理锁定 `namespace = 'social/qq-group-' || :gid`（严禁跨命名空间 ID 劫持覆写）。
   - **`daemon-state.db` 与 Dev/Prod 隔离**：Daemon 高频集合状态统一入 `<dataDir>/data/daemon-state.db`，低频配置走 `VersionedJsonStore`；开发态 Desktop 拉起 Daemon 必须显式传 `--data-dir` 隔离至 `~/.prismux/dev-daemon`，严禁读写生产 `~/.prismux`。
   - **凭据与同步安全**：Desktop 须拒绝 Linux `safeStorage` 的 `basic_text` 弱后端降级，浏览器模式禁将 Bearer Token 明文落 IndexedDB；`DesktopClientSettings` 须维持 `SynchronizedRef` 串行写锁；SyncVault 须以持久化的 `lastSyncedEtag` 与 `baseConfig` 执行真乐观锁三方合并。
4. **原生 CLI 身份、Antigravity 合规（2026-12-01 第 6 条）与订阅风控**
   - 保持 Codex（`codex_cli_rs`）、Claude Code 与官方未修改 `agy` / `agy acp` / `agy -p` 原生身份；严禁私有端点、窃读 `state.vscdb`/Keyring/Cookie、裸模型反代或多号池化；额度维持 15 分钟随机抖动缓存 + 懒刷新 + 不并发双开 `/credits`。
   - **AGY 三档边界**：
     - **免签直通**：本人官方 `agy` + Google 第一方 Gemini（主秘书、跨代理/蜂群、本人唯一 5–13 位纯数字 QQ 白名单私聊、精确个人发件人邮箱严禁 `*@domain`、四层熔断夜间工场、间隔 ≥ 15 分钟本机定时任务）。
     - **Switch A 默认锁定（403）**：AGY 内置第三方模型（如 Claude）与辅助纯文本 JSON 生成，须在 `/settings/providers#subscription-risk-waiver` 签免责并开启 Switch A。
     - **单人白名单与多人硬锁（`AGY_MULTI_USER_FORBIDDEN` / `OWNER_ONLY_SUBSCRIPTION_LOCKED`）**：QQ 群聊在「指定回复人员白名单仅主人」单人模式下个人订阅号免签直连，未签/受限时前后端硬锁禁止切换全群或添加他人 QQ；多人 QQ 群聊与外部 Webhook 永久禁调个人 AGY，须路由至非 AGY 的 `qqGroupFallbackProvider` / 本地引擎。
   - **统一鉴权探针与 2026 分层放宽口径**：`PrismuxProviderProbeService` 结合非敏感 `<dataDir>/caches/*.json` 无侵入分类 `api_or_custom` / `local` / `subscription_oauth` / `unknown`（零读凭据正文，严禁将 CCS / Magpie / 自定义端点 / API Key / Cloud IAM / `unknown` 误判为 OAuth）；`api_or_custom` 与 `local` 100% 免签直通；未签协议时 OpenAI Codex 单人桌面/协作/远程/定时/夜间免签直通，Google AI Ultra / Gemini CLI 个人订阅单人桌面/交互协作/本人私聊免签直通（无人值守定时/夜间需开 Switch B，多人 QQ 群与 Webhook 永久硬锁），纯订阅态 Anthropic Claude Code 本人桌面与私聊免签直通（跨代理蜂群与自动化需开 Switch B）。
   - **免责弹窗红线**：双层磨砂模糊 + 5 秒强制倒计时 + 单行完整原文确认输入；严禁一键复制按钮或「可复制/粘贴」文案，仅保留自然选中（`select-text`）。
5. **官方独立插件严禁预装**
   - 活跃官方插件以 `plugins-official/catalog/official.json` 为单一真相源（当前为 **`qq`**、**`composer-mascots`** 与 **`atoll`**），核心主程序与桌面安装包**严禁捆绑预装**；`pet`、`ssh`、`fishdock-hook` 已永久停用，严禁重新打包上架。
   - 插件受 `distribution: "managed"` 托管单写锁（按 `pluginId` 互斥）、损坏元数据隔离容错、免 Git 无脚本流式安装、`0600` 凭据隔离及本地媒体/缓存 TTL 容量配额约束。
6. **视觉层 0 Token 与界面/壁纸一致性**
   - **纯宿主 0 Token**：壁纸、8 分区 360° Fresnel 液态玻璃、6 款诗意基底（`pure` / `starry-violet` / `emerald-stars` / `sakura-drift` / `ocean-caustics` / `gilded-lunar`，右侧边栏与 `/settings/appearance` 双向同步）、24h 动态天穹、伴宠挂件、字体调色、音频律动与安装向导严禁向模型注入 Tool Schema 或 System Prompt；保障 ≥ 4.5:1 对比度与无 GPU / 减少透明度降级。
   - **布局与控件一致性**：`<PrismuxStageFrame>`（`14px` 内凹圆角 + 单层 `shellCutout` SVG 遮罩）覆盖含最大化右侧边栏的主工作区且避免双重模糊；`@pierre/trees` 焦点与选中色绑定 `--pmx-accent` / `--pmx-glass-base-*`（禁硬编码 `#009fff`）；全部 `/settings/*` 统一全宽（`SettingsPageContainer width="full"`、`max-w-none`、`px-6`）。
   - **Steam Web / Scene 壁纸红线**：Web 壁纸执行零 Referer `../` 越界钳制、画布就绪守卫与默认全局静音；Scene（`scene.pkg`）4K/8K 图像与内置 MP4 走零拷贝 Range 流与视口百分比缩放，Puppet 骨骼动画与 DXT 背景须完整回退至 `preview.gif` / `preview.jpg`。

## 三、高频校验命令与跨机器环境坑

- **日常验证**：`pnpm test:scripts`、`pnpm fmt:check`、`pnpm lint`、`pnpm i18n:check`、`pnpm typecheck:core`；新增 `.ts`/`.tsx` 文件必过 `pnpm exec vp lint --report-unused-disable-directives <files>`。

| 现象                                             | 标准处置                                                                                           |
| :----------------------------------------------- | :------------------------------------------------------------------------------------------------- |
| Node 24 `npm pack/publish` 大包报 `Z_DATA_ERROR` | 插件归档走 `pnpm plugin:pack`（含 `gunzipSync` 自检）；npm 大包发布切 Node 22 LTS                  |
| Windows 深路径 `Filename too long`               | Git 显式加 `-c core.longpaths=true`                                                                |
| Windows Rust 链接偶发 `0xC0000005`               | 在 `native/resource-monitor` 固定传 `cargo check/test/build -j 1`                                  |
| Electron 子进程 / PTY 误入纯 Node 模式           | 子进程 `env` 必须剔除 `ELECTRON_RUN_AS_NODE`                                                       |
| 沙箱 `node --test` 报 `spawn EPERM`              | 常规跑默认隔离；受限时临时加 `--test-isolation=none`，真子进程用例须单次授权重跑                   |
| `git`/网络 `unexpected eof` 或 `schannel` 异常   | Git 追加 `-c http.sslBackend=openssl -c http.version=HTTP/1.1`；TUN 模式先清空残留 `HTTP(S)_PROXY` |
| `vp` / `pnpm install` 写脏 `core.hookspath`      | 固定 `VP_GIT_HOOKS=0`，提交前核验 `git config --local --get core.hookspath` 为空                   |

## 四、提交规范与禁入库物

- 按精确路径暂存原子提交（中文 Conventional Commits），**严禁 `git add .` / `git add -A`**。
- **禁入库物**：`.work/`、任何凭据（`.env`、`.npmrc`、密钥）、构建产物（`dist/`、`dist-electron/`、`target/`、`*.wb-plugin`、`*.sha256`）及未授权修改的 `docs/specs/*`。
- 个人环境档案（`docs/agents/local/<user>.md`）与业务/发版提交严格分离。

## 五、标准发版与四端交付门禁

1. **版本递进与双更新通道**：仅保留「正式版」（默认，无后缀，Tag `vX.Y.Z`，GitHub `--latest`、Gitee `prerelease: false`、npm `latest`）与「先行版」（仅 `beta`，SemVer/Tag/npm 小写 `beta` + `--tag beta`，标题/UI 用 `Beta`，GitHub `--prerelease` 不覆写 `--latest`、Gitee `prerelease: true`）；常规修订 `+0.0.1`，**满 9 进 1**（禁 `1.0.10`），大版本跨级须用户确认。版本与 README 卡统一走 `scripts/update-release-package-versions.ts` 与 `scripts/render-readme.mjs`。
2. **打包前强制本地等价预检**：与 [`.github/workflows/pr-ci.yml`](./.github/workflows/pr-ci.yml) 100% 对齐，清空代理后跑绿 `pnpm test:scripts`、`pnpm fmt:check`、`build-and-typecheck`、`core-unit-tests` 与受影响包单测；核查 `docs/specs/*` diff 为 0、`core.hookspath` 为空、`~/.gitconfig` 未改；关键 UI 改动跑实机 Electron 44 截屏自审并确认零残留 `electron.exe`。
3. **打包与说明单一真相源**：执行 `pnpm release:build`，三端统一 `Prismux-<version>-<os>-<arch>.<ext>`（Windows NSIS `perMachine: false`、`$LOCALAPPDATA\Programs\Prismux`、非 `.asar` `vec0.dll` 与 `7za.exe`、零预装官方插件）。发行说明强制走 `scripts/render-release-notes.ts` 生成固定 4 段模板（**正式版「更新亮点」须汇总自上一正式版以来所有 Beta 及收尾改动，严禁只写最后一次提交**）；跨平台 CI 补齐 macOS/Linux 后追加 `--sync-github` 重渲并同步 GitHub/Gitee。
4. **打标、双推与四端验收**：打 Annotated Tag `v<version>`，双推 `origin`（GitHub）与 `gitee`；验收 GitHub Release（禁删历史 Release/附件）、Gitee Release（`scripts/publish-gitee-release.ts` 自动按 900 MiB 安全预算清理旧附件且 Beta 优先保最新正式版，验匿名 `HEAD 200` 与 SHA-256，禁跳过）、GitHub Packages（计数等于活跃插件数）与 npm（Node 22 LTS 发布，`npm view` 验线上版本）。
