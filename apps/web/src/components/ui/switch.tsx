import { Switch as SwitchPrimitive } from "@base-ui/react/switch";

import { cn } from "~/lib/utils";

function Switch({
  className,
  size = "default",
  mixed = false,
  ...props
}: SwitchPrimitive.Root.Props & { size?: "default" | "sm"; mixed?: boolean }) {
  return (
    <SwitchPrimitive.Root
      className={cn(
        "group/switch relative inline-flex h-[calc(var(--thumb-size)+4px)] w-[calc(var(--thumb-size)*2+4px)] shrink-0 cursor-pointer items-center rounded-full p-[2px] outline-none transition-[background-color,background-image,box-shadow,filter,opacity] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
        // Accessible keyboard focus indicator (inset ring so ancestors never clip it)
        "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        // OFF track: frosted recessed groove with crisp rim (Light + Dark / Liquid Glass)
        "data-unchecked:bg-[rgba(15,23,42,0.14)] data-unchecked:shadow-[inset_0_1px_2px_rgba(15,23,42,0.14),inset_0_0_0_1px_rgba(15,23,42,0.18)]",
        "dark:data-unchecked:bg-[rgba(255,255,255,0.12)] dark:data-unchecked:shadow-[inset_0_1px_2px_rgba(0,0,0,0.32),inset_0_0_0_1px_rgba(255,255,255,0.20)]",
        "not-data-disabled:hover:data-unchecked:bg-[rgba(15,23,42,0.19)] not-data-disabled:hover:data-unchecked:shadow-[inset_0_1px_2px_rgba(15,23,42,0.16),inset_0_0_0_1px_rgba(15,23,42,0.24)]",
        "dark:not-data-disabled:hover:data-unchecked:bg-[rgba(255,255,255,0.16)] dark:not-data-disabled:hover:data-unchecked:shadow-[inset_0_1px_2px_rgba(0,0,0,0.34),inset_0_0_0_1px_rgba(255,255,255,0.28)]",
        // ON track: layered sculpted accent fill (preserves semantic bg-primary while tempering neon saturation with a depth glaze + luminous inner bevel)
        "data-checked:bg-primary data-checked:[background-image:linear-gradient(180deg,rgba(11,15,23,0.28)_0%,rgba(11,15,23,0.18)_58%,rgba(255,255,255,0.08)_100%)] data-checked:shadow-[inset_0_1px_2px_rgba(0,0,0,0.26),inset_0_0_0_1px_color-mix(in_srgb,var(--pmx-accent,var(--primary))_45%,rgba(255,255,255,0.35))]",
        "not-data-disabled:hover:data-checked:brightness-[1.06]",
        // Centered white micro ON bar (matching .pmx-appearance .pmx-switch; uses inset-y-0 + my-auto to avoid Tailwind v4 translate + CSS transform double-offset)
        "before:pointer-events-none before:absolute before:inset-y-0 before:left-[6px] before:my-auto before:h-[7px] before:w-[2px] before:rounded-full before:bg-white/85 before:opacity-0 before:transition-opacity before:duration-150 motion-reduce:before:transition-none data-checked:not-data-[mixed]:before:opacity-100",
        // Mixed (indeterminate) track: neutral recessed groove
        "data-[mixed]:bg-[rgba(15,23,42,0.18)] data-[mixed]:[background-image:none] data-[mixed]:shadow-[inset_0_1px_2px_rgba(15,23,42,0.16),inset_0_0_0_1px_rgba(15,23,42,0.24)] dark:data-[mixed]:bg-[rgba(255,255,255,0.16)] dark:data-[mixed]:shadow-[inset_0_1px_2px_rgba(0,0,0,0.34),inset_0_0_0_1px_rgba(255,255,255,0.26)]",
        // Disabled state
        "data-disabled:cursor-not-allowed data-disabled:opacity-50",
        size === "sm"
          ? "[--thumb-size:14px] sm:[--thumb-size:13px] before:left-[5px] before:h-[5px]"
          : "[--thumb-size:18px] sm:[--thumb-size:16px]",
        className,
      )}
      data-size={size}
      data-slot="switch"
      data-mixed={mixed ? "" : undefined}
      // Base UI overwrites aria-checked even with undefined; pass it only for mixed state.
      {...(mixed ? { "aria-checked": "mixed" as const } : {})}
      {...props}
    >
      <SwitchPrimitive.Thumb
        className={cn(
          "pointer-events-none relative z-[1] block size-(--thumb-size) shrink-0 origin-left rounded-full",
          // Always opaque high-contrast white knob (never bg-background!) with 3D layered shadow & fine edge ring
          "bg-[#ffffff] shadow-[0_1px_2.5px_rgba(15,23,42,0.28),0_0.5px_1px_rgba(15,23,42,0.18),0_0_0_1px_rgba(15,23,42,0.08)]",
          "dark:data-unchecked:bg-[#f1f5f9] dark:data-unchecked:shadow-[0_1px_3px_rgba(0,0,0,0.42),0_0.5px_1px_rgba(0,0,0,0.28),inset_0_1px_0_rgba(255,255,255,0.85),0_0_0_1px_rgba(0,0,0,0.12)]",
          "data-checked:bg-[#ffffff] data-checked:shadow-[0_1px_3px_rgba(0,0,0,0.38),0_0.5px_1px_rgba(0,0,0,0.25),inset_0_1px_0_rgba(255,255,255,0.95),0_0_0_1px_rgba(0,0,0,0.08)]",
          // Spring slide (sub-pixel overshoot) + tactile press squish (disabled under reduced motion)
          "in-[[role=switch]:active,[data-slot=label]:active,[data-slot=field-label]:active]:not-data-disabled:scale-x-110 [transition:translate_320ms_var(--pmx-ease-spring-snappy),background-color_160ms_ease,box-shadow_160ms_ease,scale_120ms_var(--pmx-ease-press),transform-origin_150ms_ease] motion-reduce:transition-none",
          "data-checked:origin-right data-checked:translate-x-(--thumb-size)",
          mixed &&
            "translate-x-[calc(var(--thumb-size)/2)] bg-[#ffffff] opacity-90 data-checked:translate-x-[calc(var(--thumb-size)/2)] dark:bg-[#f1f5f9]",
        )}
        data-slot="switch-thumb"
      />
    </SwitchPrimitive.Root>
  );
}

export { Switch };
