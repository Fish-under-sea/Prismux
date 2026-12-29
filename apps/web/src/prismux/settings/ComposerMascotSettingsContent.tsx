import { ComposerMascotCard } from "@prismux/appearance";
import { useSyncExternalStore } from "react";
import {
  dispatchComposerMascotAction,
  patchMascotPluginConfig,
  readMascotPluginConfig,
  resolveMascotBrandId,
  type MascotPluginConfig,
} from "../../components/chat/composerMascotConfig";
import { MASCOT_DEFAULT_POSITION_RATIO } from "../../components/chat/composerMascotFsm";
import { resolveMascotDisplayLabel } from "../../components/chat/composerMascotHarness";
import type { ActiveComposerMascotPlugin } from "../../components/chat/useComposerMascotPlugin";
import { AgentBrandLogo } from "../agentBrand";
import { getSeasonalBridgeState, subscribeSeasonalBridge } from "../seasonal/seasonalSceneBridge";
import type { ComposerMascotSettingsCardProps } from "./ComposerMascotSettingsCard";

export default function ComposerMascotSettingsContent({
  id,
  compact = false,
  onOpenPluginCenter,
  className,
  plugin,
}: ComposerMascotSettingsCardProps & { readonly plugin: ActiveComposerMascotPlugin }) {
  const seasonalBridge = useSyncExternalStore(
    subscribeSeasonalBridge,
    getSeasonalBridgeState,
    getSeasonalBridgeState,
  );
  const catalog = plugin.manifest.mascots;
  const config = readMascotPluginConfig(plugin);
  const handlePatchConfig = (patch: Partial<MascotPluginConfig>) =>
    patchMascotPluginConfig(plugin, patch);
  const detectedHarnessId = seasonalBridge.activePetHarnessId ?? catalog[0]?.harnessId ?? "claude";
  const detectedHarnessLabel = resolveMascotDisplayLabel(detectedHarnessId, catalog);

  return (
    <ComposerMascotCard
      {...(id ? { id } : {})}
      installState="active"
      config={config}
      catalog={catalog}
      defaultPositionRatio={MASCOT_DEFAULT_POSITION_RATIO}
      detectedHarnessId={detectedHarnessId}
      detectedHarnessLabel={detectedHarnessLabel}
      renderBrandIcon={(harnessId, size) => (
        <AgentBrandLogo
          provider={resolveMascotBrandId(harnessId)}
          size={size}
          online
          breathing={false}
        />
      )}
      seasonalActive={seasonalBridge.snapshot.active}
      seasonalBadgeLabel={seasonalBridge.snapshot.badgeZh}
      seasonalPropLabel={seasonalBridge.snapshot.propNameZh}
      canPlayWithSeasonalProp={seasonalBridge.registeredProp !== null}
      onPlayWithSeasonalProp={() => dispatchComposerMascotAction("play-prop")}
      onResetPosition={() => {
        dispatchComposerMascotAction("reset-position");
        handlePatchConfig({ positionXRatio: MASCOT_DEFAULT_POSITION_RATIO });
      }}
      onRest={() => dispatchComposerMascotAction("rest")}
      onPatchConfig={handlePatchConfig}
      {...(onOpenPluginCenter ? { onOpenPluginCenter } : {})}
      compact={compact}
      {...(className ? { className } : {})}
    />
  );
}
