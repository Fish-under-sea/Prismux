import { settlePromise } from "@prismux/client-runtime/state/runtime";
import { DEFAULT_SERVER_SETTINGS } from "@prismux/core-contracts";
import { useGT, useMessages } from "gt-react";
import { Volume2Icon } from "lucide-react";
import { useState } from "react";

import {
  hasDesktopNotifications,
  hasNotificationSound,
  NOTIFICATION_MODE_LABELS,
  playNotificationSound,
  unlockNotificationAudio,
} from "../../threadNotifications";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { AdvancedSettings } from "./AdvancedSettings";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const USER_INPUT_WAIT_TIMEOUT_PRESETS: ReadonlyArray<number> = [300, 600, 900, 1800, 3600, 7200];

export function UserInputWaitTimeoutSetting() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const userInputWaitTimeoutSeconds = useScopedSettings(
    (settings) => settings.userInputWaitTimeoutSeconds,
  );
  const updateSettings = useUpdateScopedSettings();
  const defaultSeconds = DEFAULT_SERVER_SETTINGS.userInputWaitTimeoutSeconds;

  const formatTimeoutLabel = (seconds: number): string => {
    const minutes = Math.max(1, Math.round(seconds / 60));
    if (seconds === defaultSeconds) {
      return gt("{minutes} min (default)", { minutes });
    }
    if (seconds >= 3600 && seconds % 3600 === 0) {
      const hours = seconds / 3600;
      return gt("{minutes} min ({hours} hr)", { minutes, hours });
    }
    return gt("{minutes} min", { minutes });
  };

  return (
    <SettingsRow
      serverScoped
      settingKeys={["userInputWaitTimeoutSeconds"]}
      {...searchableSetting("user-input-wait-timeout")}
      description={gt(
        "Maximum time an agent waits for your answer on interactive question cards (default 30 min; also acts as a lower bound so prompts do not expire prematurely).",
      )}
      resetAction={
        userInputWaitTimeoutSeconds !== defaultSeconds ? (
          <SettingResetButton
            ariaLabel={gt("Reset interactive prompt wait timeout to default")}
            onClick={() => updateSettings({ userInputWaitTimeoutSeconds: defaultSeconds })}
          />
        ) : null
      }
      control={
        <Select
          value={String(userInputWaitTimeoutSeconds)}
          onValueChange={(value) => {
            const parsed = Number.parseInt(String(value ?? ""), 10);
            if (!Number.isFinite(parsed) || parsed < 60 || parsed > 7200) return;
            updateSettings({ userInputWaitTimeoutSeconds: parsed });
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-full sm:w-56"
            aria-label={gt("Interactive prompt wait timeout")}
          >
            <SelectValue>{formatTimeoutLabel(userInputWaitTimeoutSeconds)}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {USER_INPUT_WAIT_TIMEOUT_PRESETS.map((seconds) => (
              <SelectItem key={seconds} hideIndicator value={String(seconds)}>
                {formatTimeoutLabel(seconds)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

export function NotificationSettings() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const mode = useScopedSettings((settings) => settings.notificationMode);
  const approvalSoundEnabled = useScopedSettings((settings) => settings.approvalSoundEnabled);
  const completionSoundEnabled = useScopedSettings((settings) => settings.completionSoundEnabled);
  const chiefSoundEnabled = useScopedSettings((settings) => settings.chiefSoundEnabled);
  const updateSettings = useUpdateScopedSettings();
  const [permissionMessage, setPermissionMessage] = useState<string | null>(null);
  const [requesting, setRequesting] = useState(false);
  const soundActive = hasNotificationSound(mode);

  const ensureSoundModeEnabled = () => {
    if (soundActive) return {};
    return {
      notificationMode:
        mode === "notifications" ? ("notifications-and-sound" as const) : ("sound" as const),
    };
  };

  return (
    <>
      <SettingsRow
        {...searchableSetting("thread-notifications")}
        description={
          permissionMessage ??
          gt(
            "System alerts when a thread finishes, fails, or needs input or approval. Applies to this device while Prismux is open.",
          )
        }
        control={
          <Select
            value={mode}
            disabled={requesting}
            onValueChange={async (value) => {
              if (
                value !== "off" &&
                value !== "notifications" &&
                value !== "sound" &&
                value !== "notifications-and-sound"
              )
                return;
              setPermissionMessage(null);
              if (hasNotificationSound(value)) unlockNotificationAudio();
              if (hasDesktopNotifications(value)) {
                if (typeof Notification === "undefined" || !window.isSecureContext) {
                  setPermissionMessage(
                    gt(
                      "Notifications need a supported browser over HTTPS, or the desktop app. Sound only is still available.",
                    ),
                  );
                  return;
                }
                setRequesting(true);
                const permission = await settlePromise(() => Notification.requestPermission());
                setRequesting(false);
                if (permission._tag === "Failure") {
                  setPermissionMessage(
                    gt(
                      "Notifications are unavailable in this browser. Sound only is still available.",
                    ),
                  );
                  return;
                }
                if (permission.value !== "granted") {
                  setPermissionMessage(
                    gt(
                      "Allow notifications in your browser or system settings, then choose this option again. Sound only is still available.",
                    ),
                  );
                  return;
                }
              }
              updateSettings({ notificationMode: value });
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-full sm:w-56"
              aria-label={gt("Thread notifications")}
            >
              <SelectValue>{m(NOTIFICATION_MODE_LABELS[mode])}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {Object.entries(NOTIFICATION_MODE_LABELS).map(([value, label]) => (
                <SelectItem key={value} hideIndicator value={value}>
                  {m(label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />

      <AdvancedSettings
        targetIds={[
          searchableSetting("approval-sound").id,
          searchableSetting("completion-sound").id,
          searchableSetting("chief-sound").id,
        ]}
      >
        <SettingsRow
          {...searchableSetting("approval-sound")}
          description={gt(
            "Play a sound when a workspace shows an approval request or interactive question card (enabled by default).",
          )}
          control={
            <div className="flex items-center gap-2">
              <Button
                size="xs"
                variant="outline"
                type="button"
                onClick={() => {
                  unlockNotificationAudio();
                  void playNotificationSound("approval", () => true);
                }}
              >
                <Volume2Icon className="size-3.5" />
                {gt("Test sound")}
              </Button>
              <Switch
                checked={soundActive && approvalSoundEnabled}
                aria-label={gt("Approval and prompt sound")}
                onCheckedChange={(checked) => {
                  const next = Boolean(checked);
                  if (next) unlockNotificationAudio();
                  updateSettings({
                    ...(next ? ensureSoundModeEnabled() : {}),
                    approvalSoundEnabled: next,
                  });
                }}
              />
            </div>
          }
        />

        <SettingsRow
          {...searchableSetting("completion-sound")}
          description={gt("Play a sound when a workspace task finishes (enabled by default).")}
          control={
            <div className="flex items-center gap-2">
              <Button
                size="xs"
                variant="outline"
                type="button"
                onClick={() => {
                  unlockNotificationAudio();
                  void playNotificationSound("completion", () => true);
                }}
              >
                <Volume2Icon className="size-3.5" />
                {gt("Test sound")}
              </Button>
              <Switch
                checked={soundActive && completionSoundEnabled}
                aria-label={gt("Task completion sound")}
                onCheckedChange={(checked) => {
                  const next = Boolean(checked);
                  if (next) unlockNotificationAudio();
                  updateSettings({
                    ...(next ? ensureSoundModeEnabled() : {}),
                    completionSoundEnabled: next,
                  });
                }}
              />
            </div>
          }
        />

        <SettingsRow
          {...searchableSetting("chief-sound")}
          description={gt(
            "Chief runs continuously for QQ, email, and subagent orchestration, so its sound is muted by default to avoid frequent interruptions.",
          )}
          control={
            <Switch
              checked={soundActive && chiefSoundEnabled}
              aria-label={gt("Chief workspace sound")}
              onCheckedChange={(checked) => {
                const next = Boolean(checked);
                if (next) unlockNotificationAudio();
                updateSettings({
                  ...(next ? ensureSoundModeEnabled() : {}),
                  chiefSoundEnabled: next,
                });
              }}
            />
          }
        />
      </AdvancedSettings>
    </>
  );
}
