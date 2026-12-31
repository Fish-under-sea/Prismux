import { BootSplashCard, resolveBasePolarity, type AppearanceConfig } from "@prismux/appearance";
import { BOOT_SPLASH_STYLES, type BootSplashStyle } from "@prismux/protocol";
import { useGT } from "gt-react";
import { Radio, RadioGroup } from "../../components/ui/radio-group";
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
        preview: gt("Preview animation"),
      }}
    >
      <RadioGroup
        aria-label={gt("Animation style")}
        name="bootSplashStyle"
        data-pmx-boot-style-picker="1"
        value={style}
        onValueChange={(value) => {
          const next = BOOT_SPLASH_STYLES.find((item) => item === value);
          if (next) onChange({ ...config, bootSplashStyle: next });
        }}
      >
        {BOOT_SPLASH_STYLES.map((value) => (
          <label key={value} data-pmx-boot-choice={value} data-selected={style === value}>
            <img
              data-pmx-boot-thumbnail={value}
              width={384}
              height={160}
              alt=""
              src={thumbnail(value)}
              decoding="async"
              draggable={false}
            />
            <span>
              {names[value]}
              <Radio value={value} />
            </span>
          </label>
        ))}
      </RadioGroup>
    </BootSplashCard>
  );
}
