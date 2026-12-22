import { useState } from "react";
import { PackageIcon, PuzzleIcon } from "lucide-react";

import { cn } from "../../../lib/utils";
import { resolvePrismuxLogoSrc } from "../../PrismuxBootSplash";

const OFFICIAL_STATIC_PLUGIN_ICON_IDS: ReadonlySet<string> = new Set([
  "qq",
  "composer-mascots",
  "atoll",
]);

export function resolveOfficialPluginIconSrc(pluginId: string): string | null {
  const cleanId = pluginId.trim().toLowerCase();
  if (!OFFICIAL_STATIC_PLUGIN_ICON_IDS.has(cleanId)) {
    return null;
  }
  if (typeof window !== "undefined" && window.location?.protocol === "file:") {
    return `./plugin-icons/${cleanId}.png`;
  }
  return `/plugin-icons/${cleanId}.png`;
}

export interface PluginIconBadgeProps {
  readonly pluginId: string;
  readonly alt: string;
  /** Optional authenticated daemon icon URL (e.g. from `daemon.resolveMediaUrl(plugin.iconUrl)`). */
  readonly resolvedDaemonIconUrl?: string | null;
  /** Optional fallback kind when no plugin icon is available or loading fails. */
  readonly fallbackKind?: "package" | "puzzle" | "prismux-app";
  /** Outer badge container className. */
  readonly className?: string;
  /** Inner <img> className. */
  readonly imgClassName?: string;
  /** Pixel width/height hint for layout stability. */
  readonly sizePx?: number;
}

/**
 * Renders a plugin's square icon with fallback priority:
 * Daemon bundled icon -> official static preview icon -> built-in glyph.
 */
export function PluginIconBadge({
  pluginId,
  alt,
  resolvedDaemonIconUrl,
  fallbackKind = "package",
  className,
  imgClassName,
  sizePx = 36,
}: PluginIconBadgeProps) {
  const candidates: string[] = [];
  if (resolvedDaemonIconUrl && resolvedDaemonIconUrl.trim().length > 0) {
    candidates.push(resolvedDaemonIconUrl.trim());
  }
  const officialSrc = resolveOfficialPluginIconSrc(pluginId);
  if (officialSrc && !candidates.includes(officialSrc)) {
    candidates.push(officialSrc);
  }

  const candidateKey = candidates.join("|");
  const [failedState, setFailedState] = useState<{
    readonly key: string;
    readonly index: number;
  }>({ key: candidateKey, index: 0 });
  const candidateIndex = failedState.key === candidateKey ? failedState.index : 0;
  const activeSrc = candidates[candidateIndex] ?? null;

  if (activeSrc) {
    return (
      <span
        className={cn(
          "relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-xl",
          className,
        )}
      >
        <img
          src={activeSrc}
          alt={alt}
          width={sizePx}
          height={sizePx}
          draggable={false}
          className={cn("size-full object-contain select-none", imgClassName)}
          onError={() => {
            setFailedState((prev) => ({
              key: candidateKey,
              index: (prev.key === candidateKey ? prev.index : 0) + 1,
            }));
          }}
        />
      </span>
    );
  }

  if (fallbackKind === "prismux-app") {
    return (
      <span
        className={cn(
          "relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-xl",
          className,
        )}
      >
        <img
          src={resolvePrismuxLogoSrc()}
          alt={alt}
          width={sizePx}
          height={sizePx}
          draggable={false}
          className={cn("size-full rounded-full object-cover select-none", imgClassName)}
        />
      </span>
    );
  }

  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-xl border border-primary/20 bg-primary/10 text-primary",
        className,
      )}
    >
      {fallbackKind === "puzzle" ? (
        <PuzzleIcon className="size-4.5" />
      ) : (
        <PackageIcon className="size-4" />
      )}
    </span>
  );
}
