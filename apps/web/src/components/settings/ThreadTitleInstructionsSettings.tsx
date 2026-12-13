import {
  DEFAULT_THREAD_TITLE_AUTO_REFRESH_ENABLED,
  DEFAULT_THREAD_TITLE_AUTO_REFRESH_INTERVAL_TURNS,
  MAX_THREAD_TITLE_AUTO_REFRESH_INTERVAL_TURNS,
  MIN_THREAD_TITLE_AUTO_REFRESH_INTERVAL_TURNS,
} from "@prismux/core-contracts";
import { useGT } from "gt-react";
import { useRef } from "react";

import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { SettingsRow, SettingResetButton } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const AUTO_REFRESH_INTERVAL_PRESETS = [1, 2, 3, 5, 8, 10, 15, 20] as const;

export function ThreadTitleAutoRefreshSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixedEnabled = useScopedSettingsMixed(["threadTitleAutoRefreshEnabled"]);
  const mixedInterval = useScopedSettingsMixed(["threadTitleAutoRefreshIntervalTurns"]);
  const enabled = settings.threadTitleAutoRefreshEnabled === true;
  const intervalTurns = Math.max(
    MIN_THREAD_TITLE_AUTO_REFRESH_INTERVAL_TURNS,
    Math.min(
      MAX_THREAD_TITLE_AUTO_REFRESH_INTERVAL_TURNS,
      Math.floor(
        settings.threadTitleAutoRefreshIntervalTurns ??
          DEFAULT_THREAD_TITLE_AUTO_REFRESH_INTERVAL_TURNS,
      ),
    ),
  );
  const intervalOptions = AUTO_REFRESH_INTERVAL_PRESETS.includes(
    intervalTurns as (typeof AUTO_REFRESH_INTERVAL_PRESETS)[number],
  )
    ? [...AUTO_REFRESH_INTERVAL_PRESETS]
    : [...AUTO_REFRESH_INTERVAL_PRESETS, intervalTurns].toSorted((a, b) => a - b);
  const isDirty =
    mixedEnabled ||
    mixedInterval ||
    enabled !== DEFAULT_THREAD_TITLE_AUTO_REFRESH_ENABLED ||
    intervalTurns !== DEFAULT_THREAD_TITLE_AUTO_REFRESH_INTERVAL_TURNS;

  return (
    <SettingsRow
      serverScoped
      settingKeys={["threadTitleAutoRefreshEnabled", "threadTitleAutoRefreshIntervalTurns"]}
      mixed={mixedEnabled || mixedInterval}
      {...searchableSetting("thread-title-auto-refresh")}
      description={gt(
        "Enabled by default: after the initial title on message 1, automatically summarizes and refreshes the thread title every N completed turns (default every 3 turns; manual renames are always preserved).",
      )}
      resetAction={
        isDirty ? (
          <SettingResetButton
            ariaLabel={gt("Reset automatic title refresh to default")}
            onClick={() =>
              updateSettings({
                threadTitleAutoRefreshEnabled: DEFAULT_THREAD_TITLE_AUTO_REFRESH_ENABLED,
                threadTitleAutoRefreshIntervalTurns:
                  DEFAULT_THREAD_TITLE_AUTO_REFRESH_INTERVAL_TURNS,
              })
            }
          />
        ) : null
      }
      control={
        <div className="flex flex-wrap items-center justify-end gap-2">
          {enabled || mixedEnabled ? (
            <Select
              value={mixedInterval ? null : String(intervalTurns)}
              onValueChange={(value) => {
                const parsed = Number.parseInt(String(value ?? ""), 10);
                if (!Number.isFinite(parsed)) return;
                const clamped = Math.max(
                  MIN_THREAD_TITLE_AUTO_REFRESH_INTERVAL_TURNS,
                  Math.min(MAX_THREAD_TITLE_AUTO_REFRESH_INTERVAL_TURNS, parsed),
                );
                updateSettings({ threadTitleAutoRefreshIntervalTurns: clamped });
              }}
            >
              <SelectTrigger
                size="sm"
                className="w-36"
                aria-label={gt("Auto-refresh title turn interval")}
              >
                <SelectValue>
                  {(value: string | null) =>
                    value === null
                      ? gt("Mixed")
                      : gt("Every {count} turns", { count: Number(value) })
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {intervalOptions.map((turns) => (
                  <SelectItem key={turns} hideIndicator value={String(turns)}>
                    {gt("Every {count} turns", { count: turns })}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          <Switch
            mixed={mixedEnabled}
            checked={mixedEnabled ? false : enabled}
            onCheckedChange={(checked) =>
              updateSettings({ threadTitleAutoRefreshEnabled: Boolean(checked) })
            }
            aria-label={gt("Auto-refresh thread title")}
          />
        </div>
      }
    />
  );
}

export function ThreadTitleInstructionsSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const { targets } = useSettingsScope();
  const scopeKey = targets.map((target) => `${target.environmentId}:${target.projectId}`).join(",");
  const edited = useRef(false);
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["threadTitleInstructions"]);

  return (
    <SettingsRow
      serverScoped
      settingKeys={["threadTitleInstructions"]}
      {...searchableSetting("thread-title-instructions")}
      description={gt("Appended to the prompt for new and regenerated thread titles.")}
      resetAction={
        mixed || settings.threadTitleInstructions !== "" ? (
          <SettingResetButton
            ariaLabel={gt("Reset thread title instructions to default")}
            onClick={() => updateSettings({ threadTitleInstructions: "" })}
          />
        ) : null
      }
    >
      <div className="mt-3 max-w-2xl pb-3.5">
        <Textarea
          key={`${scopeKey}:${mixed}:${settings.threadTitleInstructions}`}
          aria-label={gt("Thread title instructions")}
          onChange={() => {
            edited.current = true;
          }}
          rows={4}
          defaultValue={mixed ? "" : settings.threadTitleInstructions}
          placeholder={
            mixed
              ? gt("Mixed. Enter instructions to apply to all selected targets.")
              : gt("Keep titles to a few words. Lead with the main subject.")
          }
          onBlur={(event) => {
            const value = event.target.value.trim();
            if (edited.current && (mixed || value !== settings.threadTitleInstructions))
              updateSettings({ threadTitleInstructions: value });
            edited.current = false;
          }}
        />
      </div>
    </SettingsRow>
  );
}
