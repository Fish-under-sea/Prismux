import { useLocale } from "gt-react";
import { getActiveLocale } from "../../../i18n/messages";
import type { OrcaActivityGroupBy, OrcaActivityStatusBucket } from "./orcaProjects.logic";

export interface OrcaProjectsCopy {
  readonly isZh: boolean;
  readonly projectsTitle: string;
  readonly expandProjectsSection: string;
  readonly collapseProjectsSection: string;
  readonly expandAllProjects: string;
  readonly collapseAllProjects: string;
  readonly openActivityView: string;
  readonly closeActivityView: string;
  readonly railNotificationsTooltip: string;
  readonly railCloseNotificationsTooltip: string;
  readonly activityFilterPlaceholder: string;
  readonly activitySearchAriaLabel: string;
  readonly clearSearch: string;
  readonly noActivityMatches: string;
  readonly resetFilters: string;
  readonly filtersSection: string;
  readonly showUnreadOnly: string;
  readonly showChildAgents: string;
  readonly hideAutomationCreated: string;
  readonly hideCliCreated: string;
  readonly viewSection: string;
  readonly groupAgentActivityBy: string;
  readonly groupByLabels: Readonly<Record<OrcaActivityGroupBy, string>>;
  readonly statusBucketLabels: Readonly<Record<OrcaActivityStatusBucket, string>>;
  readonly recentActivityHeading: string;
  readonly compactMode: string;
  readonly showSearch: string;
  readonly markAllRead: string;
  readonly clearCompleted: string;
  readonly optionsTooltip: string;
  readonly optionsTooltipCount: (count: number) => string;
  readonly addProjectTitle: string;
  readonly projectHostLabel: string;
  readonly connectedStatus: string;
  readonly disconnectedStatus: string;
  readonly browseFolder: string;
  readonly cloneFromUrl: string;
  readonly createNewProject: string;
  readonly cloneDialogTitle: string;
  readonly cloneDialogDescription: (host: string) => string;
  readonly gitUrlLabel: string;
  readonly gitUrlPlaceholder: string;
  readonly parentFolderLabel: string;
  readonly parentFolderPlaceholder: string;
  readonly chooseFolder: string;
  readonly cloneTargetPreview: string;
  readonly cloneAction: string;
  readonly cloningAction: string;
  readonly cloneUrlEmptyError: string;
  readonly cloneUrlInvalidError: string;
  readonly createProjectDialogTitle: string;
  readonly createProjectDialogDescription: (host: string) => string;
  readonly projectNameLabel: string;
  readonly projectNamePlaceholder: string;
  readonly createProjectInitGitLabel: string;
  readonly createProjectInitGitHint: string;
  readonly createProjectAction: string;
  readonly creatingProjectAction: string;
  readonly projectNameEmptyError: string;
  readonly projectNameInvalidError: string;
  readonly startFreeChatMenuLabel: string;
  readonly playgroundTitle: string;
  readonly playgroundNonGitBadge: string;
  readonly playgroundNewSessionTooltip: string;
  readonly playgroundEmptyHint: string;
  readonly playgroundEmptyStartAction: string;
  readonly playgroundPromoteAction: string;
  readonly playgroundPromoteTooltip: string;
  readonly playgroundSandboxTooltip: string;
  readonly nonGitFolderBadge: string;
  readonly nonGitFolderTooltip: string;
  readonly initializeGitAction: string;
  readonly initializeGitTooltip: string;
  readonly browseFolderDialogTitle: string;
  readonly browseFolderDialogDescription: (host: string) => string;
  readonly folderPathLabel: string;
  readonly folderPathPlaceholder: string;
  readonly addFolderAction: string;
  readonly cancel: string;
  readonly newWorkspaceTooltip: string;
  readonly createWorkspaceTitle: string;
  readonly projectLabel: string;
  readonly noProjectOption: string;
  readonly noProjectSelectPlaceholder: string;
  readonly runOnLabel: string;
  readonly workspaceNameLabel: string;
  readonly optionalTag: string;
  readonly workspaceNamePlaceholder: string;
  readonly addEmojiTooltip: string;
  readonly emojiSearchPlaceholder: string;
  readonly agentLabel: string;
  readonly configureAgentsTooltip: string;
  readonly defaultAgentOption: string;
  readonly agentStatusUnavailable: string;
  readonly agentStatusLimited: string;
  readonly agentStatusNotReady: string;
  readonly advancedLabel: string;
  readonly workspaceModeLabel: string;
  readonly workspaceModeLocal: string;
  readonly workspaceModeLocalHint: string;
  readonly workspaceModeWorktree: string;
  readonly workspaceModeWorktreeHint: string;
  readonly createWorkspaceNoProjectHint: string;
  readonly createWorkspaceEmptyProjectError: string;
  readonly defaultBranchLabel: string;
  readonly defaultBranchPlaceholder: string;
  readonly initialPromptLabel: string;
  readonly initialPromptPlaceholder: string;
  readonly createMoreLabel: string;
  readonly createButtonLabel: string;
  readonly creatingButtonLabel: string;
  readonly markedAllReadToast: (count: number) => string;
  readonly clearedCompletedToast: (count: number) => string;
  readonly workspaceCreatedToast: (title: string) => string;
  readonly workspaceRenamedToast: (title: string) => string;
  readonly workspaceDeletedToast: (title: string) => string;
  readonly environmentUnavailable: string;
  readonly unreadBadge: string;
  readonly markReadAction: string;
  readonly primaryWorkspaceBadge: string;
  readonly logicalWorkspaceBadge: string;
  readonly worktreeWorkspaceBadge: string;
  readonly newWorkspaceInProjectTooltip: (project: string) => string;
  readonly newSessionInWorkspaceTooltip: (workspace: string) => string;
  readonly newSessionInProjectRootMenuLabel: string;
  readonly emptyWorkspaceNewSessionHint: string;
  readonly emptyProjectNewSessionLabel: string;
  readonly emptyProjectNewSessionTooltip: string;
  readonly openWorkspaceFilesTooltip: string;
  readonly resetToDefaultBranchAction: string;
  readonly resetToDefaultBranchTooltip: string;
  readonly workspaceBranchResetToast: (branch: string) => string;
  readonly workspaceBranchResetFailedTitle: string;
  readonly toggleHostGroupTooltip: string;
  readonly renameWorkspaceTitle: string;
  readonly renameWorkspacePlaceholder: string;
  readonly renameWorkspaceConfirm: string;
  readonly deleteWorkspaceTitle: string;
  readonly deleteWorkspaceConfirm: string;
  readonly deleteWorkspaceDescription: (title: string, isWorktree: boolean) => string;
  readonly cloneRunningTooltip: string;
  readonly cloneFailedTooltip: string;
  readonly cloneCancelledTooltip: string;
  readonly cloneRunningBadge: string;
  readonly cloneFailedBadge: string;
  readonly cloneCancelledBadge: string;
}

const ZH_COPY: OrcaProjectsCopy = {
  isZh: true,
  projectsTitle: "项目",
  expandProjectsSection: "展开项目",
  collapseProjectsSection: "折叠项目",
  expandAllProjects: "展开所有项目",
  collapseAllProjects: "折叠所有项目",
  openActivityView: "查看代理活动",
  closeActivityView: "关闭代理活动视图",
  railNotificationsTooltip: "通知",
  railCloseNotificationsTooltip: "关闭通知",
  activityFilterPlaceholder: "筛选...",
  activitySearchAriaLabel: "筛选代理活动",
  clearSearch: "清空筛选",
  noActivityMatches: "没有代理活动与这些筛选条件匹配",
  resetFilters: "重置筛选条件",
  filtersSection: "筛选",
  showUnreadOnly: "仅显示未读",
  showChildAgents: "显示子代理",
  hideAutomationCreated: "隐藏自动化创建的工作区",
  hideCliCreated: "隐藏 CLI 创建的工作区",
  viewSection: "视图",
  groupAgentActivityBy: "对代理活动进行分组",
  groupByLabels: {
    status: "状态",
    project: "项目",
    recent: "最近活动",
  },
  statusBucketLabels: {
    attention: "等待处理",
    working: "进行中",
    unread: "未读",
    failed: "失败",
    completed: "已完成",
  },
  recentActivityHeading: "最近活动",
  compactMode: "紧凑模式",
  showSearch: "显示搜索",
  markAllRead: "标记全部已读",
  clearCompleted: "清除已完成",
  optionsTooltip: "筛选与视图选项",
  optionsTooltipCount: (count) => `筛选与视图选项（已启用 ${count} 项筛选）`,
  addProjectTitle: "添加项目",
  projectHostLabel: "目标运行环境",
  connectedStatus: "已连接",
  disconnectedStatus: "未连接",
  browseFolder: "浏览文件夹...",
  cloneFromUrl: "从 URL 克隆...",
  createNewProject: "创建新项目...",
  cloneDialogTitle: "从 URL 克隆项目",
  cloneDialogDescription: (host) => `输入 Git 仓库地址并选择在 ${host} 上的克隆位置。`,
  gitUrlLabel: "Git URL",
  gitUrlPlaceholder: "https://github.com/owner/repo.git 或 owner/repo",
  parentFolderLabel: "目标目录",
  parentFolderPlaceholder: "留空则使用默认项目目录",
  chooseFolder: "选择文件夹",
  cloneTargetPreview: "将克隆至",
  cloneAction: "开始克隆",
  cloningAction: "克隆中...",
  cloneUrlEmptyError: "请输入有效的 Git 仓库 URL。",
  cloneUrlInvalidError: "无法识别的 Git 地址格式，支持 HTTPS、SSH 或 owner/repo。",
  createProjectDialogTitle: "创建新项目",
  createProjectDialogDescription: (host) => `在 ${host} 创建新项目目录，可自由选择是否初始化 Git。`,
  projectNameLabel: "项目名称",
  projectNamePlaceholder: "my-project",
  createProjectInitGitLabel: "初始化 Git 仓库",
  createProjectInitGitHint:
    "开启时执行 git init 并建立首提交；关闭则创建纯本地文件夹，后续随时可按需初始化 Git。",
  createProjectAction: "创建项目",
  creatingProjectAction: "创建中...",
  projectNameEmptyError: "请输入项目名称。",
  projectNameInvalidError: "项目名称不能包含路径分隔符或特殊非法字符。",
  startFreeChatMenuLabel: "自由对话（非 Git 沙箱）",
  playgroundTitle: "自由对话",
  playgroundNonGitBadge: "非 Git",
  playgroundNewSessionTooltip: "新建自由对话（独立非 Git 临时沙箱）",
  playgroundEmptyHint: "无项目独立临时沙箱，随便聊聊或做小实验，满意后可一键转正为项目。",
  playgroundEmptyStartAction: "开启自由对话",
  playgroundPromoteAction: "转为项目",
  playgroundPromoteTooltip: "将该自由对话的临时目录原地转正为正式项目",
  playgroundSandboxTooltip:
    "独立非 Git 临时沙箱，不影响用户主目录或任何正式项目，支持一键转正为项目",
  nonGitFolderBadge: "非 Git",
  nonGitFolderTooltip: "当前为普通本地文件夹（未初始化 Git 仓库），可随时一键初始化 Git",
  initializeGitAction: "初始化 Git",
  initializeGitTooltip: "在当前文件夹初始化 Git 仓库，启用分支、Worktree 与 Git Diff",
  browseFolderDialogTitle: "添加本地文件夹",
  browseFolderDialogDescription: (host) => `请输入 ${host} 上已存在项目的完整目录路径。`,
  folderPathLabel: "文件夹路径",
  folderPathPlaceholder: "D:\\Projects\\my-app",
  addFolderAction: "添加项目",
  cancel: "取消",
  newWorkspaceTooltip: "新建工作区",
  createWorkspaceTitle: "创建工作区",
  projectLabel: "项目",
  noProjectOption: "无项目",
  noProjectSelectPlaceholder: "暂无项目（请先添加项目）",
  runOnLabel: "运行于",
  workspaceNameLabel: "工作区名称",
  optionalTag: "[可选]",
  workspaceNamePlaceholder: "输入工作区名称（留空自动命名）...",
  addEmojiTooltip: "添加表情符号",
  emojiSearchPlaceholder: "搜索表情...",
  agentLabel: "默认代理（首条会话）",
  configureAgentsTooltip: "配置代理提供方",
  defaultAgentOption: "跟随项目默认代理",
  agentStatusUnavailable: "不可用",
  agentStatusLimited: "受限",
  agentStatusNotReady: "未就绪",
  advancedLabel: "高级选项",
  workspaceModeLabel: "工作区模式",
  workspaceModeLocal: "逻辑工作区（共享主目录）",
  workspaceModeLocalHint: "与主工作区共用代码目录，独立分组管理会话",
  workspaceModeWorktree: "独立 Git Worktree",
  workspaceModeWorktreeHint: "创建独立分支与隔离目录，多任务并行互不干扰",
  createWorkspaceNoProjectHint: "请先通过右侧「添加项目」添加项目，再在项目下创建工作区。",
  createWorkspaceEmptyProjectError: "请先选择一个所属项目。",
  defaultBranchLabel: "基础分支",
  defaultBranchPlaceholder: "自动跟随项目默认分支（如 main）",
  initialPromptLabel: "首条会话初始提示词",
  initialPromptPlaceholder: "可选：创建工作区后自动预填到新会话输入框...",
  createMoreLabel: "继续创建更多",
  createButtonLabel: "创建工作区",
  creatingButtonLabel: "创建中...",
  markedAllReadToast: (count) => `已将 ${count} 条活动标记为已读`,
  clearedCompletedToast: (count) => `已清除 ${count} 条已完成会话`,
  workspaceCreatedToast: (title) => `已创建工作区「${title}」`,
  workspaceRenamedToast: (title) => `工作区已重命名为「${title}」`,
  workspaceDeletedToast: (title) => `已删除工作区「${title}」`,
  environmentUnavailable: "当前所选运行环境未连接，请先检查环境连接状态。",
  unreadBadge: "未读",
  markReadAction: "标记已读",
  primaryWorkspaceBadge: "主工作区",
  logicalWorkspaceBadge: "逻辑",
  worktreeWorkspaceBadge: "Worktree",
  newWorkspaceInProjectTooltip: (project) => `在「${project}」中新建工作区`,
  newSessionInWorkspaceTooltip: (workspace) => `在「${workspace}」中新建会话`,
  newSessionInProjectRootMenuLabel: "在主目录新建对话",
  emptyWorkspaceNewSessionHint: "新建会话",
  emptyProjectNewSessionLabel: "新建对话",
  emptyProjectNewSessionTooltip: "点击在项目主目录开启新对话，发送首条消息后自动创建主工作区",
  openWorkspaceFilesTooltip: "查看工作区文件与变更",
  resetToDefaultBranchAction: "切回默认分支",
  resetToDefaultBranchTooltip: "项目收尾：工作树干净时一键切回默认分支",
  workspaceBranchResetToast: (branch) => `主工作区已切回默认分支「${branch}」`,
  workspaceBranchResetFailedTitle: "无法切回默认分支",
  toggleHostGroupTooltip: "折叠或展开宿主机分组",
  renameWorkspaceTitle: "重命名工作区",
  renameWorkspacePlaceholder: "输入新的工作区名称...",
  renameWorkspaceConfirm: "保存名称",
  deleteWorkspaceTitle: "删除工作区",
  deleteWorkspaceConfirm: "删除工作区",
  deleteWorkspaceDescription: (title, isWorktree) =>
    isWorktree
      ? `确定删除工作区「${title}」及其对应的 Git Worktree 目录和内部会话记录吗？此操作不可撤销。`
      : `确定删除工作区「${title}」及其内部会话记录吗？不会删除项目代码目录。`,
  cloneRunningTooltip: "正在克隆 Git 仓库…",
  cloneFailedTooltip: "克隆失败",
  cloneCancelledTooltip: "克隆已取消",
  cloneRunningBadge: "克隆中",
  cloneFailedBadge: "克隆失败",
  cloneCancelledBadge: "已取消",
};

const EN_COPY: OrcaProjectsCopy = {
  isZh: false,
  projectsTitle: "Projects",
  expandProjectsSection: "Expand Projects",
  collapseProjectsSection: "Collapse Projects",
  expandAllProjects: "Expand all projects",
  collapseAllProjects: "Collapse all projects",
  openActivityView: "View activity",
  closeActivityView: "Turn off activity view",
  railNotificationsTooltip: "Notifications",
  railCloseNotificationsTooltip: "Close notifications",
  activityFilterPlaceholder: "Filter...",
  activitySearchAriaLabel: "Filter agent activity",
  clearSearch: "Clear filter",
  noActivityMatches: "No agent activity matches these filters.",
  resetFilters: "Reset filters",
  filtersSection: "Filters",
  showUnreadOnly: "Show unread only",
  showChildAgents: "Show child agents",
  hideAutomationCreated: "Hide automation-created workspaces",
  hideCliCreated: "Hide CLI-created workspaces",
  viewSection: "View",
  groupAgentActivityBy: "Group agent activity by",
  groupByLabels: {
    status: "Status",
    project: "Project",
    recent: "Recent",
  },
  statusBucketLabels: {
    attention: "Needs You",
    working: "Working",
    unread: "Unread",
    failed: "Failed",
    completed: "Completed",
  },
  recentActivityHeading: "Recent activity",
  compactMode: "Compact mode",
  showSearch: "Show search",
  markAllRead: "Mark all read",
  clearCompleted: "Clear completed",
  optionsTooltip: "Filter & view options",
  optionsTooltipCount: (count) =>
    count === 1 ? "Filter & view options (1 filter)" : `Filter & view options (${count} filters)`,
  addProjectTitle: "Add project",
  projectHostLabel: "Project host",
  connectedStatus: "Connected",
  disconnectedStatus: "Disconnected",
  browseFolder: "Browse folder…",
  cloneFromUrl: "Clone from URL…",
  createNewProject: "Create new project…",
  cloneDialogTitle: "Clone from URL",
  cloneDialogDescription: (host) => `Enter a Git URL and choose where to clone it on ${host}.`,
  gitUrlLabel: "Git URL",
  gitUrlPlaceholder: "https://github.com/owner/repo.git or owner/repo",
  parentFolderLabel: "Destination folder",
  parentFolderPlaceholder: "Leave blank to use default projects directory",
  chooseFolder: "Choose folder",
  cloneTargetPreview: "Will clone to",
  cloneAction: "Clone",
  cloningAction: "Cloning…",
  cloneUrlEmptyError: "Please enter a Git repository URL.",
  cloneUrlInvalidError: "Invalid Git URL. Supports HTTPS, SSH, or owner/repo.",
  createProjectDialogTitle: "Create new project",
  createProjectDialogDescription: (host) =>
    `Create a new project folder on ${host}, with optional Git initialization.`,
  projectNameLabel: "Project name",
  projectNamePlaceholder: "my-project",
  createProjectInitGitLabel: "Initialize Git repository",
  createProjectInitGitHint:
    "Runs git init with an initial commit. Turn off to create a plain local folder without Git.",
  createProjectAction: "Create project",
  creatingProjectAction: "Creating…",
  projectNameEmptyError: "Please enter a project name.",
  projectNameInvalidError: "Project name cannot include path separators or reserved characters.",
  startFreeChatMenuLabel: "Free chat (non-Git sandbox)",
  playgroundTitle: "Free Chat",
  playgroundNonGitBadge: "No Git",
  playgroundNewSessionTooltip: "Start a new free chat in an isolated non-Git sandbox",
  playgroundEmptyHint:
    "Isolated non-Git sandbox for quick chats or experiments — promote to a project anytime.",
  playgroundEmptyStartAction: "Start free chat",
  playgroundPromoteAction: "Make project",
  playgroundPromoteTooltip: "Promote this sandbox folder into a full project in place",
  playgroundSandboxTooltip:
    "Isolated non-Git sandbox folder — never touches your home directory or other projects",
  nonGitFolderBadge: "Non-Git",
  nonGitFolderTooltip:
    "Plain local folder without a Git repository — click to initialize Git anytime",
  initializeGitAction: "Initialize Git",
  initializeGitTooltip:
    "Initialize a Git repository here to enable branches, worktrees, and Git diffs",
  browseFolderDialogTitle: "Add local folder",
  browseFolderDialogDescription: (host) => `Enter the full folder path on ${host}.`,
  folderPathLabel: "Folder path",
  folderPathPlaceholder: "/path/to/my-project",
  addFolderAction: "Add project",
  cancel: "Cancel",
  newWorkspaceTooltip: "New workspace",
  createWorkspaceTitle: "Create workspace",
  projectLabel: "Project",
  noProjectOption: "No project",
  noProjectSelectPlaceholder: "No projects (add a project first)",
  runOnLabel: "Run on",
  workspaceNameLabel: "Workspace name",
  optionalTag: "[Optional]",
  workspaceNamePlaceholder: "Enter workspace name (auto-named if blank)…",
  addEmojiTooltip: "Add emoji",
  emojiSearchPlaceholder: "Filter emojis…",
  agentLabel: "Default agent (first session)",
  configureAgentsTooltip: "Configure agents",
  defaultAgentOption: "Use project default agent",
  agentStatusUnavailable: "Unavailable",
  agentStatusLimited: "Limited",
  agentStatusNotReady: "Not ready",
  advancedLabel: "Advanced",
  workspaceModeLabel: "Workspace mode",
  workspaceModeLocal: "Logical workspace (shared root)",
  workspaceModeLocalHint: "Shares the primary directory while grouping sessions independently",
  workspaceModeWorktree: "Isolated Git worktree",
  workspaceModeWorktreeHint: "Creates a dedicated branch and folder for parallel work",
  createWorkspaceNoProjectHint:
    "Add a project first using the folder button to create a workspace.",
  createWorkspaceEmptyProjectError: "Please select a project first.",
  defaultBranchLabel: "Base branch",
  defaultBranchPlaceholder: "Follow project default branch (e.g. main)",
  initialPromptLabel: "Initial session prompt",
  initialPromptPlaceholder: "Optional: prefill initial prompt in the first session…",
  createMoreLabel: "Create more",
  createButtonLabel: "Create workspace",
  creatingButtonLabel: "Creating…",
  markedAllReadToast: (count) =>
    count === 1 ? "Marked 1 activity as read" : `Marked ${count} activities as read`,
  clearedCompletedToast: (count) =>
    count === 1 ? "Cleared 1 completed session" : `Cleared ${count} completed sessions`,
  workspaceCreatedToast: (title) => `Created workspace "${title}"`,
  workspaceRenamedToast: (title) => `Renamed workspace to "${title}"`,
  workspaceDeletedToast: (title) => `Deleted workspace "${title}"`,
  environmentUnavailable: "The selected environment is not connected.",
  unreadBadge: "Unread",
  markReadAction: "Mark as read",
  primaryWorkspaceBadge: "primary",
  logicalWorkspaceBadge: "logical",
  worktreeWorkspaceBadge: "worktree",
  newWorkspaceInProjectTooltip: (project) => `New workspace in ${project}`,
  newSessionInWorkspaceTooltip: (workspace) => `New session in ${workspace}`,
  newSessionInProjectRootMenuLabel: "New session in project root",
  emptyWorkspaceNewSessionHint: "New session",
  emptyProjectNewSessionLabel: "New session",
  emptyProjectNewSessionTooltip:
    "Start a new session in the project root; the primary workspace is created once you send a message",
  openWorkspaceFilesTooltip: "Inspect workspace files",
  resetToDefaultBranchAction: "Switch to default branch",
  resetToDefaultBranchTooltip: "Wrap up: switch back to the default branch when clean",
  workspaceBranchResetToast: (branch) => `Primary workspace switched to "${branch}"`,
  workspaceBranchResetFailedTitle: "Could not switch to default branch",
  toggleHostGroupTooltip: "Toggle host group",
  renameWorkspaceTitle: "Rename workspace",
  renameWorkspacePlaceholder: "Enter a new workspace name…",
  renameWorkspaceConfirm: "Save name",
  deleteWorkspaceTitle: "Delete workspace",
  deleteWorkspaceConfirm: "Delete workspace",
  deleteWorkspaceDescription: (title, isWorktree) =>
    isWorktree
      ? `Delete workspace "${title}", its Git worktree directory, and its sessions? This cannot be undone.`
      : `Delete workspace "${title}" and its sessions? Your project directory will not be deleted.`,
  cloneRunningTooltip: "Cloning Git repository...",
  cloneFailedTooltip: "Clone failed",
  cloneCancelledTooltip: "Clone cancelled",
  cloneRunningBadge: "Cloning",
  cloneFailedBadge: "Failed",
  cloneCancelledBadge: "Cancelled",
};

export const DEFAULT_PRIMARY_WORKSPACE_TITLES: ReadonlySet<string> = new Set([
  EN_COPY.primaryWorkspaceBadge.toLowerCase(),
  "primary workspace",
  ZH_COPY.primaryWorkspaceBadge,
  "默认工作区",
]);

export function getOrcaProjectsCopy(locale: string | null | undefined): OrcaProjectsCopy {
  const normalized = (locale ?? getActiveLocale() ?? "en").toLowerCase();
  return normalized.startsWith("zh") ? ZH_COPY : EN_COPY;
}

export function useOrcaProjectsCopy(): OrcaProjectsCopy {
  const locale = useLocale();
  return getOrcaProjectsCopy(locale);
}
