import { settlePromise } from "@prismux/client-runtime/state/runtime";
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
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const USER_INPUT_WAIT_TIMEOUT_OPTIONS: ReadonlyArray<{
  readonly seconds: number;
  readonly label: string;
}> = [
  { seconds: 300, label: "5 分钟" },
  { seconds: 600, label: "10 分钟" },
  { seconds: 900, label: "15 分钟" },
  { seconds: 1800, label: "30 分钟（默认）" },
  { seconds: 3600, label: "60 分钟" },
  { seconds: 7200, label: "120 分钟（2 小时）" },
];

function formatUserInputWaitTimeoutLabel(seconds: number): string {
  const preset = USER_INPUT_WAIT_TIMEOUT_OPTIONS.find((item) => item.seconds === seconds);
  if (preset) return preset.label;
  const minutes = Math.max(1, Math.round(seconds / 60));
  return `${minutes} 分钟`;
}

export function NotificationSettings() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const mode = useScopedSettings((settings) => settings.notificationMode);
  const approvalSoundEnabled = useScopedSettings((settings) => settings.approvalSoundEnabled);
  const completionSoundEnabled = useScopedSettings((settings) => settings.completionSoundEnabled);
  const chiefSoundEnabled = useScopedSettings((settings) => settings.chiefSoundEnabled);
  const userInputWaitTimeoutSeconds = useScopedSettings(
    (settings) => settings.userInputWaitTimeoutSeconds,
  );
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

      <SettingsRow
        title="审批与选择框提示音"
        description="当普通工作区出现权限审批或交互选择卡片时播放提示音（默认开启）。"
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
              试听
            </Button>
            <Switch
              checked={soundActive && approvalSoundEnabled}
              aria-label="审批与选择框提示音"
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
        title="任务完成提示音"
        description="当普通工作区任务执行完成时播放提示音（默认开启）。"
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
              试听
            </Button>
            <Switch
              checked={soundActive && completionSoundEnabled}
              aria-label="任务完成提示音"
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
        title="主秘书工作区提示音"
        description="主秘书常驻处理 QQ / 邮件与子代理编排，默认静音以免频繁打扰；开启后将在主秘书完成、提问或高危审批时播放音效。"
        control={
          <Switch
            checked={soundActive && chiefSoundEnabled}
            aria-label="主秘书工作区提示音"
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

      <SettingsRow
        title="选择框与提问等待超时"
        description="代理弹出交互选择卡片后最长等待你作答的时间（默认 30 分钟，代理传入更短超时也会按此下限兜底，避免未及作答就过期）。"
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
              aria-label="选择框与提问等待超时"
            >
              <SelectValue>
                {formatUserInputWaitTimeoutLabel(userInputWaitTimeoutSeconds)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {USER_INPUT_WAIT_TIMEOUT_OPTIONS.map((option) => (
                <SelectItem key={option.seconds} hideIndicator value={String(option.seconds)}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
    </>
  );
}
