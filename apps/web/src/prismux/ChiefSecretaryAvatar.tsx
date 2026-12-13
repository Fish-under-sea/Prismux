/* oxlint-disable prismux/no-untranslated-copy -- Prismux Chief Secretary avatar labels (Chinese-only surface) */
import { memo, useEffect, useState } from "react";

import { cn } from "../lib/utils";
import { prismuxDaemonClient } from "./daemonClient";
import { resolvePrismuxLogoSrc } from "./PrismuxBootSplash";
import { useOptionalPrismuxActions, useOptionalPrismuxChiefSlot } from "./PrismuxRuntimeProvider";

export const CHIEF_AVATAR_UPDATED_EVENT = "prismux:chief-avatar-updated";
const CHIEF_SLOT_UPDATED_EVENT_NAME = "prismux:chief-slot-updated";

export interface ChiefAvatarBroadcastDetail {
  readonly avatarRevision: string | null;
}

let lastKnownAvatarRevision: string | null | undefined;

export function emitChiefAvatarUpdated(avatarRevision: string | null): void {
  const normalized =
    typeof avatarRevision === "string" && avatarRevision.trim().length > 0
      ? avatarRevision.trim()
      : null;
  lastKnownAvatarRevision = normalized;
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(
      new CustomEvent<ChiefAvatarBroadcastDetail>(CHIEF_AVATAR_UPDATED_EVENT, {
        detail: { avatarRevision: normalized },
      }),
    );
  }
}

export function resetLastKnownChiefAvatarForTests(): void {
  lastKnownAvatarRevision = undefined;
}

/**
 * Pure helper to determine whether a thread ID belongs to the Chief Secretary workspace/main thread.
 */
export function isChiefSessionThreadId(
  threadId: string | null | undefined,
  chiefServerThreadId?: string | null | undefined,
  chiefThreadIds?: ReadonlySet<string> | undefined,
): boolean {
  const normalized = typeof threadId === "string" ? threadId.trim() : "";
  if (!normalized) return false;
  if (normalized.startsWith("chief-main-")) return true;
  if (chiefServerThreadId && normalized === chiefServerThreadId.trim()) return true;
  if (chiefThreadIds?.has(normalized)) return true;
  return false;
}

/**
 * Pure helper to determine whether a WorkspaceTab represents a Chief Secretary session.
 * Non-thread tabs (terminal/diff/browser/etc.) and regular project threads always return false.
 */
export function isChiefSessionTab(
  tab: {
    readonly kind?: string | null | undefined;
    readonly threadId?: string | null | undefined;
    readonly title?: string | null | undefined;
  },
  chiefServerThreadId?: string | null | undefined,
  chiefThreadIds?: ReadonlySet<string> | undefined,
): boolean {
  if (tab.kind !== "thread") return false;
  if (isChiefSessionThreadId(tab.threadId, chiefServerThreadId, chiefThreadIds)) {
    return true;
  }
  const title = typeof tab.title === "string" ? tab.title.trim() : "";
  if (title.endsWith("· 持久主对话") || title.endsWith("· 持久主会话")) {
    return true;
  }
  return false;
}

export interface UseChiefAvatarResult {
  readonly src: string;
  readonly isCustom: boolean;
  readonly revision: string | null;
}

/**
 * Resolves the live Chief Secretary avatar URL synchronized across the sidebar workspace capsule,
 * Chief session tabs, and QQBOT plugin surfaces, falling back gracefully to the Prismux logo.
 */
export function useChiefAvatarSrc(options?: {
  readonly avatarRevision?: string | null | undefined;
  readonly avatarUrl?: string | null | undefined;
}): UseChiefAvatarResult {
  const chiefSlice = useOptionalPrismuxChiefSlot();
  const actions = useOptionalPrismuxActions();
  const runtimeRevision = chiefSlice?.chiefSlot.avatarRevision ?? null;
  const [broadcastRevision, setBroadcastRevision] = useState<string | null | undefined>(
    () => lastKnownAvatarRevision,
  );

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- subscribes to cross-surface Chief avatar update events
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onAvatarUpdated = (event: Event) => {
      const detail = (event as CustomEvent<ChiefAvatarBroadcastDetail | undefined>).detail;
      if (!detail || !("avatarRevision" in detail)) return;
      const next =
        typeof detail.avatarRevision === "string" && detail.avatarRevision.trim().length > 0
          ? detail.avatarRevision.trim()
          : null;
      lastKnownAvatarRevision = next;
      setBroadcastRevision(next);
    };
    const onSlotUpdated = (event: Event) => {
      const detail = (event as CustomEvent<{ avatarRevision?: string | null } | undefined>).detail;
      if (!detail || detail.avatarRevision === undefined) return;
      const next =
        typeof detail.avatarRevision === "string" && detail.avatarRevision.trim().length > 0
          ? detail.avatarRevision.trim()
          : null;
      lastKnownAvatarRevision = next;
      setBroadcastRevision(next);
    };
    window.addEventListener(CHIEF_AVATAR_UPDATED_EVENT, onAvatarUpdated);
    window.addEventListener(CHIEF_SLOT_UPDATED_EVENT_NAME, onSlotUpdated);
    return () => {
      window.removeEventListener(CHIEF_AVATAR_UPDATED_EVENT, onAvatarUpdated);
      window.removeEventListener(CHIEF_SLOT_UPDATED_EVENT_NAME, onSlotUpdated);
    };
  }, []);

  const explicitUrl =
    typeof options?.avatarUrl === "string" && options.avatarUrl.trim().length > 0
      ? options.avatarUrl.trim()
      : null;
  const fallbackLogo = resolvePrismuxLogoSrc();
  if (explicitUrl) {
    return {
      src: explicitUrl,
      isCustom: true,
      revision: options?.avatarRevision ?? null,
    };
  }

  const effectiveRevision =
    options?.avatarRevision !== undefined
      ? options.avatarRevision
      : broadcastRevision !== undefined
        ? broadcastRevision
        : runtimeRevision;

  const daemon = actions?.daemon ?? prismuxDaemonClient;
  const customUrl = effectiveRevision ? daemon.buildChiefAvatarUrl(effectiveRevision) : null;

  if (customUrl) {
    return {
      src: customUrl,
      isCustom: true,
      revision: effectiveRevision,
    };
  }

  return {
    src: fallbackLogo,
    isCustom: false,
    revision: null,
  };
}

export interface ChiefSecretaryAvatarProps {
  /** Pixel diameter of the circular avatar frame (default 16). */
  readonly size?: number;
  readonly alt?: string;
  readonly avatarRevision?: string | null | undefined;
  readonly avatarUrl?: string | null | undefined;
  /** Optional custom ring/border classes around the circular frame. */
  readonly className?: string | undefined;
  readonly imgClassName?: string | undefined;
}

/**
 * Circular Chief Secretary avatar with smooth ring framing and automatic fallback
 * to the default Prismux logo on missing/broken custom image.
 */
export const ChiefSecretaryAvatar = memo(function ChiefSecretaryAvatar({
  size = 16,
  alt = "主秘书头像",
  avatarRevision,
  avatarUrl,
  className,
  imgClassName,
}: ChiefSecretaryAvatarProps) {
  const { src, isCustom } = useChiefAvatarSrc({ avatarRevision, avatarUrl });
  const fallbackLogo = resolvePrismuxLogoSrc();
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const displayedSrc = failedSrc === src ? fallbackLogo : src;

  return (
    <span
      data-pmx-chief-avatar="true"
      data-pmx-chief-avatar-custom={isCustom && failedSrc !== src ? "1" : "0"}
      style={{ width: size, height: size }}
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-background/70 ring-1 ring-inset ring-foreground/15 select-none dark:ring-white/20",
        className,
      )}
    >
      <img
        src={displayedSrc}
        alt={alt}
        draggable={false}
        onError={() => {
          if (displayedSrc !== fallbackLogo) {
            setFailedSrc(src);
          }
        }}
        className={cn("size-full rounded-full object-cover select-none", imgClassName)}
      />
    </span>
  );
});
