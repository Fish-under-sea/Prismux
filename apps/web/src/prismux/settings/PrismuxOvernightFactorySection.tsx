import type { ReactNode } from "react";
import { SettingsSection } from "../../components/settings/settingsLayout";
import { cn } from "../../lib/utils";

export const PMX_ACCENT_ICON_STYLE = {
  color: "var(--pmx-accent-text, var(--primary))",
} as const;
export const PMX_ACCENT_BADGE_STYLE = {
  backgroundColor: "var(--pmx-accent-soft, color-mix(in srgb, var(--primary) 14%, transparent))",
  color: "var(--pmx-accent-text, var(--primary))",
} as const;

export function OvernightSectionCard({
  standalone,
  embeddedInSettingsCard = false,
  id,
  title,
  description,
  icon,
  headerAction,
  className,
  children,
}: {
  readonly standalone: boolean;
  readonly embeddedInSettingsCard?: boolean;
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly icon: ReactNode;
  readonly headerAction?: ReactNode;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  if (embeddedInSettingsCard || standalone) {
    return (
      <section
        id={id}
        data-pmx-work-panel-card="1"
        className={cn(
          "overflow-hidden rounded-xl border border-border/60 bg-foreground/[0.025] dark:bg-white/[0.03]",
          className,
        )}
      >
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/50 px-3.5 py-3">
          <div className="min-w-0 space-y-0.5">
            <h2 className="flex min-w-0 items-center gap-2 text-xs font-semibold tracking-tight text-foreground">
              {icon}
              <span className="truncate">{title}</span>
            </h2>
            {description ? (
              <p className="text-2xs leading-relaxed text-muted-foreground">{description}</p>
            ) : null}
          </div>
          {headerAction ? (
            <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
              {headerAction}
            </div>
          ) : null}
        </div>
        {children}
      </section>
    );
  }

  return (
    <SettingsSection
      id={id}
      title={title}
      icon={icon}
      headerAction={headerAction}
      className={className}
    >
      {children}
    </SettingsSection>
  );
}
