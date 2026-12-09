import { useLocale } from "gt-react";

import { getActiveLocale } from "../../i18n/messages";

export interface PrismuxSidebarQuickNavCopy {
  readonly tasks: string;
  readonly workspaceBoard: string;
  readonly scheduledTasks: string;
  readonly overnightFactory: string;
}

const ZH_COPY: PrismuxSidebarQuickNavCopy = {
  tasks: "任务面板",
  workspaceBoard: "实时指挥台",
  scheduledTasks: "定时任务",
  overnightFactory: "夜间工场",
};

const EN_COPY: PrismuxSidebarQuickNavCopy = {
  tasks: "Tasks",
  workspaceBoard: "Mission Control",
  scheduledTasks: "Scheduled Tasks",
  overnightFactory: "Overnight Factory",
};

export function getPrismuxSidebarQuickNavCopy(
  locale: string | null | undefined,
): PrismuxSidebarQuickNavCopy {
  const normalized = (locale ?? getActiveLocale() ?? "en").toLowerCase();
  return normalized.startsWith("zh") ? ZH_COPY : EN_COPY;
}

export function usePrismuxSidebarQuickNavCopy(): PrismuxSidebarQuickNavCopy {
  const locale = useLocale();
  return getPrismuxSidebarQuickNavCopy(locale);
}
