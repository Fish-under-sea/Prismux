import { BootSplashCard, resolveBasePolarity, type AppearanceConfig } from "@prismux/appearance";
import { BOOT_SPLASH_STYLES, type BootSplashStyle } from "@prismux/protocol";
import { useGT } from "gt-react";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { showPrismuxBootSplashPreview } from "../boot/splashLifecycle";

export function BootSplashSettingsCard({
  config,
  onChange,
}: {
  readonly config: AppearanceConfig;
  readonly onChange: (next: AppearanceConfig) => void;
}) {
  const gt = useGT();
  const style = config.bootSplashStyle;
  const cinematic = config.enableCinematicBootSplash;
  const names: Record<BootSplashStyle, string> = {
    weave: gt("Interwoven light"),
    ink: gt("Refracted signature"),
    pixel: gt("Pixel cursor"),
  };
  const polarity = resolveBasePolarity(config);
  const base = typeof window !== "undefined" && window.location.protocol === "file:" ? "." : "";
  const thumbnail = (value: BootSplashStyle) => `${base}/boot-styles/${value}-${polarity}.webp`;

  return (
    <BootSplashCard
      config={config}
      onChange={onChange}
      onPreviewBootSplash={(mode, selected) =>
        showPrismuxBootSplashPreview(undefined, mode, selected)
      }
      labels={{
        title: gt("Boot splash screen"),
        autoplay: gt("Play animation on startup"),
        hint: config.bootSplashEnabled
          ? gt("Click or press Esc to skip the animation at startup.")
          : gt("Startup animation is off. You can still preview it here."),
        preview: cinematic ? gt("Preview galaxy") : gt("Preview animation"),
        cinematic: gt("Use the AI character galaxy intro"),
        cinematicHint: gt(
          "Play the 5-second galaxy intro instead. Turn it off to restore your selected style.",
        ),
      }}
    >
      <img
        className="aspect-[12/5] w-40 max-w-full rounded-lg border border-border/60 object-cover"
        data-pmx-boot-thumbnail={style}
        width={384}
        height={160}
        alt={names[style]}
        src={thumbnail(style)}
        decoding="async"
        draggable={false}
      />
      <div className="flex min-w-0 max-w-full flex-col gap-1">
        <span className="text-xs text-secondary-label">{gt("Animation style")}</span>
        <Select
          items={BOOT_SPLASH_STYLES.map((value) => ({ value, label: names[value] }))}
          value={style}
          disabled={cinematic}
          onValueChange={(value) => {
            if (value) onChange({ ...config, bootSplashStyle: value });
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-48 max-w-full min-w-0"
            aria-label={gt("Animation style")}
            data-pmx-boot-style-picker="1"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {BOOT_SPLASH_STYLES.map((value) => (
              <SelectItem key={value} value={value}>
                <span className="flex items-center gap-2">
                  <img className="h-6 w-14 rounded-sm object-cover" alt="" src={thumbnail(value)} />
                  {names[value]}
                </span>
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
    </BootSplashCard>
  );
}
