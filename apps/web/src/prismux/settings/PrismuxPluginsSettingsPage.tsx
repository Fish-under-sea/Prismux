import { SettingsPageContainer } from "../../components/settings/settingsLayout";
import { usePrismuxConnection } from "../PrismuxRuntimeProvider";
import { PrismuxPluginCenterView } from "./plugins/PrismuxPluginCenterView";

/** 插件中心只订阅守护进程连接，避免外观变化导致目录树重绘。 */
export function PrismuxPluginsSettingsPage() {
  const { daemon, daemonInfo } = usePrismuxConnection();

  return (
    <SettingsPageContainer>
      <PrismuxPluginCenterView daemon={daemon} daemonReady={daemonInfo.ready} />
    </SettingsPageContainer>
  );
}
