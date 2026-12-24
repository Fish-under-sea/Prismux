# Prismux 官方插件 · Atoll 审批上岛（`@prismux/plugin-atoll`）

本插件是 Prismux 官方认证的独立可选插件，**默认零预装**（桌面安装包严禁捆绑预装，检测本机已安装 Atoll 时亦不会自动下载或启用）。Prismux 决定哪些工具需要审批，本机 Atoll 灵动岛仅展示符合条件的单次审批，并将「允许一次 / 拒绝」结果回传 Prismux。两个应用必须运行在同一台机器、同一用户下。

## 开始使用

1. 安装包含官方审批桥接支持的 Prismux（`>=1.0.4`）以及独立桌面应用 [Atoll ≥ 3.0.3](https://github.com/Fish-under-sea/Atoll/releases/tag/v3.0.3)。旧版 Atoll 缺少会话托管协议时，审批自动留驻 Prismux 本地。
2. 在 Atoll「设置 → Agent」中同时启用「其他程序的审批」与「允许本机程序接入审批」（默认关闭）。
3. 在 Prismux **「设置 → 插件中心 → 官方认证插件目录」** 找到 **「Atoll 审批上岛」**，点击 **「安装」**。Prismux 会自动按需下载官方 `.wb-plugin` 归档、完成 SHA-256 完整性校验，并在确认后台审批（`approvals:respond`）、本机回环网络访问（`network:outbound`）与令牌只读访问（`fs:read`）权限后完成安装与启用。插件声明 `modelVisible: false`，绝不向模型暴露任何工具或提示词。
   - 离线或受限网络环境亦可在发布页获取 `prismux-plugin-atoll-<version>.wb-plugin` 与 `prismux-plugins-<version>-SHA256SUMS.txt`，核对 SHA-256 后在插件中心点击「导入本地 `.wb-plugin`」导入。
4. 在 Prismux 中选中受支持的智能体并启动会话。本插件仅作为后台审批桥接运行，不提供独立设置界面或侧栏入口；仅当真正建立了原生会话时才开始托管。
5. 发起一项原本就需要确认的普通操作。确认岛上出现「Prismux · 智能体名」和完整操作说明后，选择允许一次或拒绝。在 Prismux 先答复时，岛上的请求会立即撤回。

在插件中心停用或卸载本插件即可立刻撤回待审请求、释放全部会话托管并停止联动，不需要卸载 Atoll 的原生连接。异常断开沿用 30 秒租约自动失效，迟到的批准无效。「随软件更新自动升级已安装插件」仅作用于已安装项，卸载后不会自动装回，停用态升级亦不会重置你的停用选择。

## 哪些请求会上岛

- Codex、Claude Code、Antigravity、OpenCode、DeepSeek Harness、ZCode、Pi 与 omp 通过受支持的驱动或注册表身份识别。实际联动取决于适配器能否提供稳定的原生会话标识和可答复的工具请求，不会按模型名、进程名或目录猜测。
- 每个线程只托管当前选中的主会话。除常规工具审批外，亦支持 MCP 授权确认与用户询问桥接（Atoll `v3.0.4` 支持单题二选一询问上岛；待 Atoll 开放 `interactions-v1` / `ask-questions-v1` 后自动启用完整多题单选 / 多选 / 自定义文本问答）。后台独立会话、状态与统计保留各自原生行为；同一智能体的其他会话不受影响。
- Pi 的独立连接由 Atoll「设置 → Agent → Pi」管理，独立工具审批默认关闭。Prismux 启动 Pi 时，仍由 Prismux 的工具权限逻辑决定是否需要确认。
- 仅转发通过全文安全与风控审查的请求：高危破坏操作、包含已识别凭据 / 私钥 / 敏感配置路径、信息不完整或带特别警告的请求留在本地；通过安全审查的长命令会在 Prismux 侧自动安全裁剪至 Atoll 上限并附「完整内容见 Prismux」提示后上岛（Atoll `v3.0.4` 为 500 字符，支持 `interactions-v1` 后自动放宽至 2000 字符）。不要把密码放进命令行，检测规则无法识别所有秘密。
- 本机插件可读取符合条件的工具说明、命令或路径及理由。不会向 Atoll 发送会话原文、对话历史、模型令牌或工作区配置。会话键为原生标识的 SHA-256 摘要，仅用于关联同一会话，不能还原原始权限。
- 守护进程严格校验受管安装记录与官方包身份 `@prismux/plugin-atoll`，拒绝未授权或同名伪装包调用审批路由。每次发送前，插件都先验证 Atoll 身份，仅在同一个已验证的回环连接上传递令牌，且只接受匹配本次请求的明确单次答复。等待上限为 120 秒，超时、断开或关闭面板后保留本地决定权。

## 连接排查

| 状态               | 处理方式                                                                           |
| :----------------- | :--------------------------------------------------------------------------------- |
| 等待支持的会话     | 在 Prismux 启动受支持的会话，确认已经完成连接。                                    |
| 未开启本机程序审批 | 检查 Atoll 的两个审批开关。                                                        |
| 另一个窗口正在处理 | 在原窗口结束托管或等待租约到期，避免两个服务同时答复。                             |
| Atoll 暂不可用     | 检查版本（需 ≥ 3.0.3）、端口、数据目录和当前用户的文件访问权限。保持令牌文件私有。 |

默认地址为 `127.0.0.1:47213`。如有自定义配置，请给两个应用设置相同的 `ATOLL_PORT` 和绝对路径 `ATOLL_HOME`，然后重新启动。令牌由 Atoll 保存在 `<ATOLL_HOME>/host/agent-api/token`，默认数据根为 `~/.atoll`。不要复制令牌到插件设置、截图或日志中。活跃会话每 10 秒续期，每个服务最多登记 128 个会话，同时最多等待 5 个外部审批。

## 构建与测试

在 Prismux 仓库根目录执行以下命令：

```powershell
pnpm --filter @prismux/plugin-atoll test
pnpm --filter @prismux/server exec vp test run src/orchestration-v2/AtollApprovalBridge.test.ts
pnpm plugin:pack --plugin plugins-official/plugin-atoll --out .work/atoll-dist --json
```

输出的 `prismux-plugin-atoll-<version>.wb-plugin` 与 `.sha256` 文件不包含任何本机设置或审批令牌。
