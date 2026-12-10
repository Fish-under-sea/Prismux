import { ClockIcon, ChevronDownIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { Popover, PopoverPopup, PopoverTrigger } from "./popover";

const HOURS = Array.from({ length: 24 }, (_, index) => String(index).padStart(2, "0"));
const MINUTES = Array.from({ length: 60 }, (_, index) => String(index).padStart(2, "0"));

function parseTimeValue(value: string): { readonly hour: string; readonly minute: string } {
  const match = /^(\d{1,2}):(\d{1,2})/.exec(value.trim());
  if (!match) return { hour: "00", minute: "00" };
  const h = Math.min(23, Math.max(0, Number.parseInt(match[1] ?? "0", 10) || 0));
  const m = Math.min(59, Math.max(0, Number.parseInt(match[2] ?? "0", 10) || 0));
  return {
    hour: String(h).padStart(2, "0"),
    minute: String(m).padStart(2, "0"),
  };
}

export interface TimePickerProps {
  readonly id?: string | undefined;
  readonly value: string;
  readonly onValueChange: (next: string) => void;
  readonly ariaLabel?: string | undefined;
  readonly "aria-describedby"?: string | undefined;
  readonly presets?: ReadonlyArray<string> | undefined;
  readonly className?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly "data-pmx-work-panel-control"?: string;
  readonly "data-pmx-chief-dream-nightly-time"?: string;
  readonly "data-pmx-chief-dream-window-start"?: string;
  readonly "data-pmx-chief-dream-window-end"?: string;
  readonly "data-testid"?: string;
}

/**
 * Tri-mode (light / dark / liquid-glass) 24-hour time selector replacing native browser
 * `<input type="time">` popups to prevent AM/PM clipping and OS chrome mismatch.
 */
export function TimePicker({
  id,
  value,
  onValueChange,
  ariaLabel,
  presets,
  className,
  disabled = false,
  ...rest
}: TimePickerProps) {
  const [open, setOpen] = useState(false);
  const { hour, minute } = parseTimeValue(value);
  const hourListRef = useRef<HTMLDivElement | null>(null);
  const minuteListRef = useRef<HTMLDivElement | null>(null);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- scrolls active hour/minute into view when popup opens
  useEffect(() => {
    if (!open) return;
    const raf = window.requestAnimationFrame(() => {
      hourListRef.current
        ?.querySelector<HTMLElement>(`[data-time-hour="${hour}"]`)
        ?.scrollIntoView({ block: "center" });
      minuteListRef.current
        ?.querySelector<HTMLElement>(`[data-time-minute="${minute}"]`)
        ?.scrollIntoView({ block: "center" });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open, hour, minute]);

  const selectHour = (nextHour: string) => {
    onValueChange(`${nextHour}:${minute}`);
  };

  const selectMinute = (nextMinute: string) => {
    onValueChange(`${hour}:${nextMinute}`);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        id={id}
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-describedby={rest["aria-describedby"]}
        data-pmx-work-panel-control={rest["data-pmx-work-panel-control"]}
        data-pmx-chief-dream-nightly-time={rest["data-pmx-chief-dream-nightly-time"]}
        data-pmx-chief-dream-window-start={rest["data-pmx-chief-dream-window-start"]}
        data-pmx-chief-dream-window-end={rest["data-pmx-chief-dream-window-end"]}
        data-testid={rest["data-testid"]}
        className={cn(
          "inline-flex h-8 min-w-[7.25rem] cursor-pointer items-center justify-between gap-2 rounded-lg border border-input bg-background px-2.5 text-sm font-medium text-foreground tabular-nums shadow-xs/5 transition-colors hover:bg-accent/55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60",
          "dark:bg-input/32 [[data-pmx-glass='1']_&]:border-foreground/15 [[data-pmx-glass='1']_&]:bg-card/60 [[data-pmx-glass='1']_&]:hover:bg-card/80",
          className,
        )}
      >
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <ClockIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="font-mono tracking-tight">
            {hour}:{minute}
          </span>
        </span>
        <ChevronDownIcon
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150",
            open && "rotate-180",
          )}
          aria-hidden="true"
        />
      </PopoverTrigger>
      <PopoverPopup align="start" padding="compact" className="w-52">
        <div className="flex flex-col gap-2">
          <div className="grid grid-cols-2 gap-1.5">
            <div className="flex flex-col gap-1">
              <div className="px-1 text-center text-2xs font-medium text-muted-foreground">时</div>
              <div
                ref={hourListRef}
                className="flex h-44 flex-col gap-0.5 overflow-y-auto pr-0.5 [scrollbar-width:thin]"
              >
                {HOURS.map((item) => {
                  const active = item === hour;
                  return (
                    <button
                      key={item}
                      type="button"
                      data-time-hour={item}
                      aria-pressed={active}
                      onClick={() => selectHour(item)}
                      className={cn(
                        "flex h-7 shrink-0 cursor-pointer items-center justify-center rounded-md border text-xs font-mono tabular-nums transition-colors",
                        active
                          ? "border-primary/40 bg-primary/16 font-semibold text-primary"
                          : "border-transparent text-foreground/85 hover:bg-accent/70 hover:text-foreground",
                      )}
                    >
                      {item}
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="flex flex-col gap-1">
              <div className="px-1 text-center text-2xs font-medium text-muted-foreground">分</div>
              <div
                ref={minuteListRef}
                className="flex h-44 flex-col gap-0.5 overflow-y-auto pr-0.5 [scrollbar-width:thin]"
              >
                {MINUTES.map((item) => {
                  const active = item === minute;
                  return (
                    <button
                      key={item}
                      type="button"
                      data-time-minute={item}
                      aria-pressed={active}
                      onClick={() => selectMinute(item)}
                      className={cn(
                        "flex h-7 shrink-0 cursor-pointer items-center justify-center rounded-md border text-xs font-mono tabular-nums transition-colors",
                        active
                          ? "border-primary/40 bg-primary/16 font-semibold text-primary"
                          : "border-transparent text-foreground/85 hover:bg-accent/70 hover:text-foreground",
                      )}
                    >
                      {item}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {presets && presets.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1 border-t border-border/60 pt-2">
              {presets.map((preset) => {
                const active = `${hour}:${minute}` === preset;
                return (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => {
                      onValueChange(preset);
                      setOpen(false);
                    }}
                    className={cn(
                      "cursor-pointer rounded-md border px-1.5 py-0.5 font-mono text-2xs tabular-nums transition-colors",
                      active
                        ? "border-primary/40 bg-primary/16 font-semibold text-primary"
                        : "border-border/60 bg-background/60 text-muted-foreground hover:bg-accent/70 hover:text-foreground",
                    )}
                  >
                    {preset}
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
