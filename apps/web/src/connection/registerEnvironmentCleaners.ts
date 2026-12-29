import { clearBrowserHistoryEnvironment } from "../browserHistoryStore";
import { clearClosedViewsEnvironment } from "../closedViewStore";
import { clearWorkspaceTabsEnvironment } from "../components/workspace/workspaceTabsStore";
import { clearRightPanelEnvironment } from "../rightPanelStore";
import { clearPullRequestsEnvironment } from "../state/pullRequests";
import { clearThreadSnapshotsEnvironment } from "../state/threads.js";
import { clearTerminalUiStatesEnvironment } from "../terminalUiStateStore";
import { clearEnvironmentThemesCache } from "../themePalette";
import { clearUiStateEnvironment } from "../uiStateStore";
import { registerEnvironmentDataCleaner } from "./environmentCleanup";

export function registerAllEnvironmentDataCleaners(): void {
  registerEnvironmentDataCleaner("terminalUiStateStore", clearTerminalUiStatesEnvironment);
  registerEnvironmentDataCleaner("rightPanelStore", clearRightPanelEnvironment);
  registerEnvironmentDataCleaner("workspaceTabsStore", clearWorkspaceTabsEnvironment);
  registerEnvironmentDataCleaner("uiStateStore", clearUiStateEnvironment);
  registerEnvironmentDataCleaner("browserHistoryStore", clearBrowserHistoryEnvironment);
  registerEnvironmentDataCleaner("themePalette", clearEnvironmentThemesCache);
  registerEnvironmentDataCleaner("state/pullRequests", clearPullRequestsEnvironment);
  registerEnvironmentDataCleaner("state/threads", clearThreadSnapshotsEnvironment);
  registerEnvironmentDataCleaner("closedViewStore", clearClosedViewsEnvironment);
}
