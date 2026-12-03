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
        title="权限审批提示音"
        description="当普通工作区出现权限审批或等待用户输入时播放提示音（默认开启）。"
        control={
          <div className="flex items-center gap-2">
            <Button
              size="xs"
              variant="outline"
              type="button"
              onClick={() => {
                unlockNotificationAudio();
                void playNotificationSound("input", () => true);
              }}
            >
              <Volume2Icon className="size-3.5" />
              试听
            </Button>
            <Switch
              checked={approvalSoundEnabled}
              disabled={!soundActive}
              aria-label="权限审批提示音"
              onCheckedChange={(checked) => {
                if (checked) unlockNotificationAudio();
                updateSettings({ approvalSoundEnabled: Boolean(checked) });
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
              checked={completionSoundEnabled}
              disabled={!soundActive}
              aria-label="任务完成提示音"
              onCheckedChange={(checked) => {
                if (checked) unlockNotificationAudio();
                updateSettings({ completionSoundEnabled: Boolean(checked) });
              }}
            />
          </div>
        }
      />

      <SettingsRow
        title="主秘书工作区提示音"
        description="主秘书常驻处理 QQ / 邮件与子代理编排，默认静音以免频繁打扰；开启后将在主秘书完成或极度高危审批时播放音效。"
        control={
          <Switch
            checked={chiefSoundEnabled}
            disabled={!soundActive}
            aria-label="主秘书工作区提示音"
            onCheckedChange={(checked) => {
              if (checked) unlockNotificationAudio();
              updateSettings({ chiefSoundEnabled: Boolean(checked) });
            }}
          />
        }
      />
    </>
  );
}
