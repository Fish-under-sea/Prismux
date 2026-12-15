/**
 * Floating non-blocking Seasonal, 24 Solar Terms & Festival Control Panel.
 * Opened via the brand menu (`切换节气与节日`) or `Ctrl+Alt+S` / `⌥⌘S`.
 */

import {
  DEFAULT_SEASONAL_ATMOSPHERE_CONFIG,
  SEASONAL_PREVIEW_PRESETS,
  SOLAR_TERMS,
  type SeasonalAtmosphereConfig,
  type SeasonalAtmosphereIntensity,
  type SeasonalFestivalScope,
  type SeasonalPreviewPresetId,
  type SeasonId,
} from "@prismux/appearance";
import { useAtomValue } from "@effect/atom-react";
import { RefreshCwIcon, RotateCcwIcon, SparklesIcon, WindIcon, XIcon } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { useLocale } from "gt-react";
import { isMacPlatform } from "@prismux/core-shared/keybindings";
import { isCommandPaletteOpen } from "~/commandPaletteBus";
import { resolveShortcutCommand, shortcutLabelForCommand } from "~/keybindings";
import { primaryServerKeybindingsAtom } from "~/state/server";
import {
  cycleSeasonalGreeting,
  getSeasonalBridgeState,
  getSeasonalPreviewContextPercent,
  setSeasonalPreviewContextPercent,
  subscribeSeasonalBridge,
  subscribeSeasonalControlPanelToggle,
  triggerSeasonalPropInteraction,
} from "./seasonalSceneBridge";

export interface SeasonalControlPanelDialogProps {
  readonly config: SeasonalAtmosphereConfig;
  readonly onChange: (next: SeasonalAtmosphereConfig) => void;
  readonly defaultOpen?: boolean;
}

const SEASON_GROUPS: readonly {
  readonly id: SeasonId;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly accent: string;
}[] = [
  { id: "spring", labelZh: "春 · 六节气", labelEn: "Spring", accent: "#f472b6" },
  { id: "summer", labelZh: "夏 · 六节气", labelEn: "Summer", accent: "#38bdf8" },
  { id: "autumn", labelZh: "秋 · 六节气", labelEn: "Autumn", accent: "#f97316" },
  { id: "winter", labelZh: "冬 · 六节气", labelEn: "Winter", accent: "#93c5fd" },
];

function splitPresetTitleAndMotif(raw: string): {
  readonly title: string;
  readonly motif: string | null;
} {
  const parts = raw.split(/\s*[·•]\s*/);
  if (parts.length >= 2) {
    return {
      title: parts[0]!.trim(),
      motif: parts.slice(1).join(" · ").trim() || null,
    };
  }
  return { title: raw.trim(), motif: null };
}

export function SeasonalControlPanelDialog({
  config,
  onChange,
  defaultOpen = false,
}: SeasonalControlPanelDialogProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [tab, setTab] = useState<"presets" | "solar-terms">("presets");
  const [previewContextPct, setPreviewContextPct] = useState<number | null>(() =>
    getSeasonalPreviewContextPercent(),
  );
  const locale = useLocale();
  const isZh = typeof locale === "string" ? locale.toLowerCase().startsWith("zh") : true;
  const platform = typeof navigator !== "undefined" ? navigator.platform : "";
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const resolvedShortcutLabel = shortcutLabelForCommand(keybindings, "seasonalPanel.toggle");
  const shortcutLabel =
    keybindings.length > 0
      ? (resolvedShortcutLabel ?? "")
      : isMacPlatform(platform)
        ? "⌥⌘S"
        : "Ctrl+Alt+S";

  const bridge = useSyncExternalStore(
    subscribeSeasonalBridge,
    getSeasonalBridgeState,
    getSeasonalBridgeState,
  );

  // Listen to menu / programmatic toggle events
  useEffect(() => {
    return subscribeSeasonalControlPanelToggle((action = "toggle") => {
      setOpen((prev) => {
        if (action === "open") return true;
        if (action === "close") return false;
        return !prev;
      });
    });
  }, []);

  // Global keyboard shortcut resolved via Prismux keybindings (`seasonalPanel.toggle`) + Escape to close
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented) return;
      if (
        event.target instanceof Element &&
        event.target.closest("[data-keybinding-capture]") !== null
      ) {
        return;
      }
      if (event.key === "Escape" && open) {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        return;
      }
      if (isCommandPaletteOpen()) return;
      if (keybindings.length > 0) {
        const command = resolveShortcutCommand(event, keybindings, { platform });
        if (command === "seasonalPanel.toggle") {
          event.preventDefault();
          event.stopPropagation();
          setOpen((prev) => !prev);
        }
        return;
      }
      const isMac = isMacPlatform(platform);
      const modPressed = isMac
        ? event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey
        : event.ctrlKey && event.altKey && !event.metaKey && !event.shiftKey;
      if (modPressed && (event.code === "KeyS" || event.key.toLowerCase() === "s")) {
        event.preventDefault();
        event.stopPropagation();
        setOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [keybindings, open, platform]);

  // Restore live thread context when the floating inspector closes
  useEffect(() => {
    if (!open && getSeasonalPreviewContextPercent() !== null) {
      setSeasonalPreviewContextPercent(null);
      setPreviewContextPct(null);
    }
  }, [open]);

  if (!open) return null;

  const normalized = config ?? DEFAULT_SEASONAL_ATMOSPHERE_CONFIG;
  const { snapshot } = bridge;

  const patch = (partial: Partial<SeasonalAtmosphereConfig>) => {
    onChange({ ...normalized, ...partial });
  };

  const selectPreset = (presetId: SeasonalPreviewPresetId | null) => {
    const activeFestivalPresetId = snapshot.festival ? `festival:${snapshot.festival.id}` : null;
    const activeSolarTermPresetId =
      snapshot.isSolarTermDay && !snapshot.festival ? `solar-term:${snapshot.solarTerm.id}` : null;
    const shouldCycleGreeting =
      presetId !== null &&
      (normalized.previewOverride === presetId ||
        (activeFestivalPresetId !== null && presetId === activeFestivalPresetId) ||
        (activeSolarTermPresetId !== null && presetId === activeSolarTermPresetId));
    patch({ enabled: true, previewOverride: presetId });
    if (shouldCycleGreeting) {
      cycleSeasonalGreeting();
    }
  };

  const seasonPresets = SEASONAL_PREVIEW_PRESETS.filter((item) => item.group === "season");
  const chinesePresets = SEASONAL_PREVIEW_PRESETS.filter((item) => item.group === "chinese");
  const westernPresets = SEASONAL_PREVIEW_PRESETS.filter((item) => item.group === "western");

  const effectiveContextPct = Math.round(
    previewContextPct ?? bridge.contextBuildup.contextPercent ?? bridge.contextBuildup.ratio * 100,
  );
  const clampedContextPct = Math.max(0, Math.min(100, effectiveContextPct));
  const accentHex = snapshot.accentHex || "#60a5fa";
  const readableAccentText = `color-mix(in srgb, ${accentHex} 72%, var(--foreground) 28%)`;

  return (
    <div
      role="dialog"
      aria-modal="false"
      aria-label={isZh ? "切换节气与节日" : "Seasonal & Festivals"}
      data-pmx-seasonal-control-panel="1"
      data-pmx-glass-zone="overlays"
      className="fixed top-14 right-5 z-[75] flex max-h-[calc(100vh-5.5rem)] w-[min(436px,calc(100vw-2rem))] flex-col overflow-hidden rounded-2xl border border-foreground/[0.1] bg-popover/96 text-popover-foreground shadow-[0_22px_54px_rgba(0,0,0,0.42)] backdrop-blur-xl [[data-pmx-glass='1']_&]:border-white/16 [[data-pmx-theme='light']_&]:border-black/[0.08] [[data-pmx-theme='light']_&]:shadow-[0_18px_46px_rgba(15,23,42,0.16)]"
    >
      {/* Top header */}
      <div className="flex items-center justify-between gap-2.5 border-b border-foreground/[0.07] px-4 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-xl"
            style={{
              backgroundColor: `${accentHex}1e`,
              color: accentHex,
              boxShadow: `inset 0 0 0 1px ${accentHex}38`,
            }}
          >
            <SparklesIcon className="size-3.5" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="truncate text-[13.5px] font-semibold tracking-tight text-foreground">
                {isZh ? "切换节气与节日" : "Seasonal & Festivals"}
              </h2>
              <span className="rounded-md bg-foreground/[0.06] px-1.5 py-0.5 font-mono text-[10px] font-medium text-muted-foreground">
                {shortcutLabel}
              </span>
            </div>
            <p className="mt-0.5 truncate text-[11px] text-muted-foreground/90">
              {snapshot.isPreview
                ? isZh
                  ? `手动预览中 · ${snapshot.badgeZh}`
                  : `Manual preview · ${snapshot.badgeEn}`
                : isZh
                  ? `时区自动 (${snapshot.timeZone}) · ${snapshot.badgeZh}${snapshot.lunarDate ? ` · 农历${snapshot.lunarDate.labelZh}` : ""}`
                  : `Auto (${snapshot.timeZone}) · ${snapshot.badgeEn}`}
            </p>
          </div>
        </div>
        <button
          type="button"
          aria-label={isZh ? "关闭面板" : "Close"}
          onClick={() => setOpen(false)}
          className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground"
        >
          <XIcon className="size-4" aria-hidden="true" />
        </button>
      </div>

      {/* Master controls & live reset */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-foreground/[0.06] bg-foreground/[0.025] px-4 py-2.5 text-xs">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-pmx-seasonal-panel-toggle="1"
            onClick={() => patch({ enabled: !normalized.enabled })}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-full px-2.5 py-1 text-[11.5px] font-medium transition-all"
            style={
              normalized.enabled
                ? {
                    backgroundColor: `${accentHex}1f`,
                    boxShadow: `inset 0 0 0 1px ${accentHex}4d`,
                    color: "var(--foreground)",
                  }
                : {
                    backgroundColor: "color-mix(in srgb, var(--foreground) 5%, transparent)",
                    boxShadow:
                      "inset 0 0 0 1px color-mix(in srgb, var(--foreground) 10%, transparent)",
                    color: "var(--muted-foreground)",
                  }
            }
          >
            <span
              className="size-2 rounded-full transition-colors"
              style={{
                backgroundColor: normalized.enabled ? accentHex : "var(--muted-foreground)",
              }}
            />
            <span>
              {normalized.enabled
                ? isZh
                  ? "氛围已开启"
                  : "Enabled"
                : isZh
                  ? "氛围已关闭"
                  : "Disabled"}
            </span>
          </button>

          <button
            type="button"
            data-pmx-seasonal-panel-auto="1"
            disabled={normalized.previewOverride === null}
            onClick={() => selectPreset(null)}
            className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-foreground/[0.05] px-2.5 py-1 text-[11px] text-foreground/85 transition-colors hover:bg-foreground/[0.1] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <RotateCcwIcon className="size-3" aria-hidden="true" />
            <span>{isZh ? "恢复时区自动" : "Restore Auto"}</span>
          </button>
        </div>

        {/* Sub-tabs: Seasons & Festivals vs 24 Solar Terms */}
        <div className="inline-flex rounded-xl bg-foreground/[0.06] p-0.5 text-[11px]">
          <button
            type="button"
            onClick={() => setTab("presets")}
            className={`cursor-pointer rounded-[9px] px-2.5 py-1 font-medium transition-all ${
              tab === "presets"
                ? "bg-background text-foreground shadow-xs ring-1 ring-foreground/[0.08]"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {isZh ? "四季与节日" : "Seasons & Festivals"}
          </button>
          <button
            type="button"
            onClick={() => setTab("solar-terms")}
            className={`cursor-pointer rounded-[9px] px-2.5 py-1 font-medium transition-all ${
              tab === "solar-terms"
                ? "bg-background text-foreground shadow-xs ring-1 ring-foreground/[0.08]"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {isZh ? "二十四节气" : "24 Solar Terms"}
          </button>
        </div>
      </div>

      {/* Scrollable selector area */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3 text-xs">
        {tab === "presets" ? (
          <>
            {/* 4 Seasons — compact single-row 4-column cards */}
            <div className="space-y-1.5">
              <div className="text-[10.5px] font-medium tracking-wide text-muted-foreground">
                {isZh ? "四季常态" : "Four Seasons"}
              </div>
              <div className="grid grid-cols-4 gap-1.5" data-pmx-seasonal-seasons-grid="4">
                {seasonPresets.map((item) => {
                  const active = normalized.previewOverride === item.id;
                  const parsed = splitPresetTitleAndMotif(isZh ? item.labelZh : item.labelEn);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      data-pmx-seasonal-preset={item.id}
                      onClick={() => selectPreset(item.id)}
                      className="flex cursor-pointer flex-col items-start gap-0.5 rounded-xl px-2.5 py-2 text-left transition-all hover:bg-foreground/[0.07]"
                      style={
                        active
                          ? {
                              backgroundColor: `${item.accentHex}1f`,
                              boxShadow: `inset 0 0 0 1px ${item.accentHex}70`,
                            }
                          : {
                              backgroundColor:
                                "color-mix(in srgb, var(--foreground) 3.5%, transparent)",
                              boxShadow:
                                "inset 0 0 0 1px color-mix(in srgb, var(--foreground) 6%, transparent)",
                            }
                      }
                    >
                      <span className="flex w-full items-center gap-1.5">
                        <span
                          className="size-2 shrink-0 rounded-full"
                          style={{ backgroundColor: item.accentHex }}
                        />
                        <span className="truncate text-[11.5px] font-semibold text-foreground">
                          {parsed.title}
                        </span>
                      </span>
                      {parsed.motif ? (
                        <span className="w-full truncate pl-3.5 text-[10px] text-muted-foreground/85">
                          {parsed.motif}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 7 Chinese Traditional Festivals — compact 3-column two-line cards */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[10.5px] text-muted-foreground">
                <span className="font-medium tracking-wide">
                  {isZh ? "中国传统节日" : "Chinese Traditional"}
                </span>
                <span className="font-mono text-[10px] opacity-75">
                  {isZh ? "7 · 重复点击换语录" : "7 · click again for quote"}
                </span>
              </div>
              <div className="grid grid-cols-3 gap-1.5" data-pmx-seasonal-chinese-grid="3">
                {chinesePresets.map((item) => {
                  const active = normalized.previewOverride === item.id;
                  const parsed = splitPresetTitleAndMotif(isZh ? item.labelZh : item.labelEn);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      data-pmx-seasonal-preset={item.id}
                      title={
                        isZh
                          ? `${item.labelZh}（再次点击切换 5 句专属语录）`
                          : `${item.labelEn} (click again to cycle 5 slogans)`
                      }
                      onClick={() => selectPreset(item.id)}
                      className="flex cursor-pointer flex-col items-start gap-0.5 rounded-xl px-2.5 py-1.5 text-left transition-all hover:bg-foreground/[0.07]"
                      style={
                        active
                          ? {
                              backgroundColor: `${item.accentHex}1f`,
                              boxShadow: `inset 0 0 0 1px ${item.accentHex}70`,
                            }
                          : {
                              backgroundColor:
                                "color-mix(in srgb, var(--foreground) 3.5%, transparent)",
                              boxShadow:
                                "inset 0 0 0 1px color-mix(in srgb, var(--foreground) 6%, transparent)",
                            }
                      }
                    >
                      <span className="flex w-full items-center gap-1.5">
                        <span
                          className="size-1.5 shrink-0 rounded-full"
                          style={{ backgroundColor: item.accentHex }}
                        />
                        <span
                          className={`truncate text-[11.5px] ${
                            active
                              ? "font-semibold text-foreground"
                              : "font-medium text-foreground/92"
                          }`}
                        >
                          {parsed.title}
                        </span>
                      </span>
                      {parsed.motif ? (
                        <span className="w-full truncate pl-3 text-[10px] text-muted-foreground/85">
                          {parsed.motif}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 5 Western Festivals — compact 3-column two-line cards */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[10.5px] text-muted-foreground">
                <span className="font-medium tracking-wide">
                  {isZh ? "西方经典节日" : "Western Festivals"}
                </span>
                <span className="font-mono text-[10px] opacity-75">5</span>
              </div>
              <div className="grid grid-cols-3 gap-1.5" data-pmx-seasonal-western-grid="3">
                {westernPresets.map((item) => {
                  const active = normalized.previewOverride === item.id;
                  const parsed = splitPresetTitleAndMotif(isZh ? item.labelZh : item.labelEn);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      data-pmx-seasonal-preset={item.id}
                      title={
                        isZh
                          ? `${item.labelZh}（再次点击切换 5 句专属语录）`
                          : `${item.labelEn} (click again to cycle 5 slogans)`
                      }
                      onClick={() => selectPreset(item.id)}
                      className="flex cursor-pointer flex-col items-start gap-0.5 rounded-xl px-2.5 py-1.5 text-left transition-all hover:bg-foreground/[0.07]"
                      style={
                        active
                          ? {
                              backgroundColor: `${item.accentHex}1f`,
                              boxShadow: `inset 0 0 0 1px ${item.accentHex}70`,
                            }
                          : {
                              backgroundColor:
                                "color-mix(in srgb, var(--foreground) 3.5%, transparent)",
                              boxShadow:
                                "inset 0 0 0 1px color-mix(in srgb, var(--foreground) 6%, transparent)",
                            }
                      }
                    >
                      <span className="flex w-full items-center gap-1.5">
                        <span
                          className="size-1.5 shrink-0 rounded-full"
                          style={{ backgroundColor: item.accentHex }}
                        />
                        <span
                          className={`truncate text-[11.5px] ${
                            active
                              ? "font-semibold text-foreground"
                              : "font-medium text-foreground/92"
                          }`}
                        >
                          {parsed.title}
                        </span>
                      </span>
                      {parsed.motif ? (
                        <span className="w-full truncate pl-3 text-[10px] text-muted-foreground/85">
                          {parsed.motif}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>
          </>
        ) : (
          <div className="space-y-3">
            {SEASON_GROUPS.map((group) => {
              const terms = SOLAR_TERMS.filter((term) => term.seasonNorth === group.id);
              return (
                <div key={group.id} className="space-y-1.5">
                  <div className="flex items-center gap-1.5 text-[10.5px] font-medium text-muted-foreground">
                    <span
                      className="size-2 rounded-full"
                      style={{ backgroundColor: group.accent }}
                    />
                    <span>{isZh ? group.labelZh : group.labelEn}</span>
                  </div>
                  <div className="grid grid-cols-3 gap-1.5">
                    {terms.map((term) => {
                      const presetId: SeasonalPreviewPresetId = `solar-term:${term.id}`;
                      const active = normalized.previewOverride === presetId;
                      return (
                        <button
                          key={term.id}
                          type="button"
                          title={isZh ? term.poeticZh : term.poeticEn}
                          data-pmx-seasonal-preset={presetId}
                          onClick={() => selectPreset(presetId)}
                          className="flex cursor-pointer flex-col items-start rounded-xl px-2.5 py-1.5 text-left transition-all hover:bg-foreground/[0.07]"
                          style={
                            active
                              ? {
                                  backgroundColor: `${group.accent}1f`,
                                  boxShadow: `inset 0 0 0 1px ${group.accent}70`,
                                }
                              : {
                                  backgroundColor:
                                    "color-mix(in srgb, var(--foreground) 3.5%, transparent)",
                                  boxShadow:
                                    "inset 0 0 0 1px color-mix(in srgb, var(--foreground) 6%, transparent)",
                                }
                          }
                        >
                          <span className="text-[11.5px] font-medium text-foreground">
                            {isZh ? term.nameZh : term.nameEn}
                          </span>
                          <span className="w-full truncate text-[10px] text-muted-foreground/85">
                            {isZh ? term.poeticZh : term.poeticEn}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Intensity & Festival Scope — Apple-style segmented controls */}
        <div className="space-y-2 rounded-xl border border-foreground/[0.06] bg-foreground/[0.03] p-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-muted-foreground">
              {isZh ? "呈现强度" : "Intensity"}
            </span>
            <div className="inline-flex rounded-lg bg-foreground/[0.055] p-0.5">
              {(
                [
                  { id: "full", zh: "完整", en: "Full" },
                  { id: "props-only", zh: "框饰与道具", en: "Props" },
                  { id: "badge-only", zh: "仅微标", en: "Badge" },
                ] as readonly { id: SeasonalAtmosphereIntensity; zh: string; en: string }[]
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => patch({ intensity: opt.id })}
                  className={`cursor-pointer rounded-md px-2 py-0.5 text-[11px] transition-all ${
                    normalized.intensity === opt.id
                      ? "bg-background font-medium text-foreground shadow-xs ring-1 ring-foreground/[0.08]"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {isZh ? opt.zh : opt.en}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-muted-foreground">
              {isZh ? "节日范围" : "Festivals"}
            </span>
            <div className="inline-flex flex-wrap justify-end rounded-lg bg-foreground/[0.055] p-0.5">
              {(
                [
                  { id: "all", zh: "中西全含", en: "All" },
                  { id: "chinese", zh: "中国传统", en: "Chinese" },
                  { id: "western", zh: "西方节日", en: "Western" },
                  { id: "solar-only", zh: "仅节气", en: "Solar" },
                ] as readonly { id: SeasonalFestivalScope; zh: string; en: string }[]
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => patch({ festivalScope: opt.id })}
                  className={`cursor-pointer rounded-md px-2 py-0.5 text-[11px] transition-all ${
                    normalized.festivalScope === opt.id
                      ? "bg-background font-medium text-foreground shadow-xs ring-1 ring-foreground/[0.08]"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {isZh ? opt.zh : opt.en}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Interactive context buildup, slogan refresh & prop preview tester */}
        <div className="space-y-2.5 rounded-xl border border-foreground/[0.06] bg-foreground/[0.03] p-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] font-medium text-foreground/90">
                {isZh ? "上下文堆料试看" : "Context buildup preview"}
              </span>
              <span
                className="rounded-md px-1.5 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums"
                style={{
                  backgroundColor: `${accentHex}22`,
                  color: readableAccentText,
                }}
              >
                {clampedContextPct}%
              </span>
            </div>
            {previewContextPct !== null ? (
              <button
                type="button"
                onClick={() => {
                  setSeasonalPreviewContextPercent(null);
                  setPreviewContextPct(null);
                }}
                className="cursor-pointer text-[11px] font-medium transition-opacity hover:opacity-80"
                style={{ color: readableAccentText }}
              >
                {isZh ? "恢复实时上下文" : "Use live context"}
              </button>
            ) : (
              <span className="text-[10.5px] text-muted-foreground/85">
                {isZh ? "当前跟随真实会话" : "Synced to thread"}
              </span>
            )}
          </div>

          {/* Custom soft slider track replacing harsh native neon range input */}
          <div className="relative flex h-5 items-center">
            <div className="pointer-events-none relative h-1.5 w-full overflow-hidden rounded-full bg-foreground/[0.1]">
              <div
                className="h-full rounded-full transition-[width] duration-75"
                style={{
                  width: `${clampedContextPct}%`,
                  background: `linear-gradient(90deg, ${accentHex}aa, ${accentHex})`,
                }}
              />
            </div>
            <div
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-background shadow-sm transition-[left] duration-75"
              style={{
                left: `${clampedContextPct}%`,
                backgroundColor: accentHex,
                boxShadow: `0 0 0 1px ${accentHex}55, 0 2px 6px rgba(0,0,0,0.3)`,
              }}
            />
            <input
              type="range"
              min={0}
              max={100}
              step={2}
              value={clampedContextPct}
              aria-label={isZh ? "上下文堆料试看百分比" : "Context buildup preview percent"}
              onChange={(event) => {
                const next = Number(event.target.value);
                setPreviewContextPct(next);
                setSeasonalPreviewContextPercent(next);
              }}
              className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
            />
          </div>

          <div className="grid grid-cols-3 gap-1.5">
            <button
              type="button"
              data-pmx-seasonal-refresh-slogan="1"
              onClick={() => {
                cycleSeasonalGreeting();
              }}
              className="inline-flex cursor-pointer items-center justify-center gap-1 rounded-lg bg-foreground/[0.06] px-2 py-1.5 text-[11px] font-medium text-foreground/92 transition-colors hover:bg-foreground/[0.12]"
            >
              <RefreshCwIcon className="size-3 shrink-0" aria-hidden="true" />
              <span className="truncate">{isZh ? "刷新语录" : "Refresh Slogan"}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setPreviewContextPct(18);
                setSeasonalPreviewContextPercent(18, { forceCompactionPulse: true });
              }}
              className="inline-flex cursor-pointer items-center justify-center gap-1 rounded-lg bg-foreground/[0.06] px-2 py-1.5 text-[11px] font-medium text-foreground/92 transition-colors hover:bg-foreground/[0.12]"
            >
              <WindIcon className="size-3 shrink-0" aria-hidden="true" />
              <span className="truncate">{isZh ? "模拟压缩抖落" : "Compaction"}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                triggerSeasonalPropInteraction({ actor: "user", action: "panel-test" });
              }}
              className="inline-flex cursor-pointer items-center justify-center gap-1 rounded-lg bg-foreground/[0.06] px-2 py-1.5 text-[11px] font-medium text-foreground/92 transition-colors hover:bg-foreground/[0.12]"
            >
              <SparklesIcon className="size-3 shrink-0" aria-hidden="true" />
              <span className="truncate">{isZh ? "触发屋檐互动" : "Roof Prop"}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
