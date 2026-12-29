import { lazy, Suspense } from "react";
import { RenderErrorBoundary } from "../../components/RenderErrorBoundary";
import { useComposerMascotPlugin } from "../../components/chat/useComposerMascotPlugin";

const ComposerMascotSettingsContent = lazy(() => import("./ComposerMascotSettingsContent"));

export interface ComposerMascotSettingsCardProps {
  readonly id?: string;
  readonly compact?: boolean;
  readonly onOpenPluginCenter?: () => void;
  readonly className?: string;
}

export function ComposerMascotSettingsCard(props: ComposerMascotSettingsCardProps) {
  const plugin = useComposerMascotPlugin();
  if (!plugin) return null;
  return (
    <RenderErrorBoundary fallback={null} resetKeys={[plugin.version]}>
      <Suspense fallback={null}>
        <ComposerMascotSettingsContent {...props} plugin={plugin} />
      </Suspense>
    </RenderErrorBoundary>
  );
}
