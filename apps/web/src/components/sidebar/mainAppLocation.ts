import { useNavigate, useRouter, type AnyRouter } from "@tanstack/react-router";

import { GUEST_PAGE_PATH } from "../../guestPage";
import { withoutAssistantCitationHash } from "../../lib/assistantCitationNavigation";
import { resolveThreadRouteTarget, type ThreadRouteTarget } from "../../threadRoutes";

/** Settings and Usage open as modals over the last main-app view. */
export function isAppModalPage(pathname: string) {
  return pathname === "/settings" || pathname.startsWith("/settings/") || pathname === "/usage";
}

export function isSidebarUtilityPage(pathname: string) {
  return (
    pathname.startsWith("/projects/") ||
    pathname === "/diagnostics" ||
    pathname === "/pull-requests" ||
    pathname === "/issues" ||
    pathname === "/tasks" ||
    pathname === "/workspace-board" ||
    pathname === "/scheduled-tasks" ||
    pathname === "/automations" ||
    pathname === "/overnight-factory" ||
    pathname === "/qq-groups"
  );
}

/**
 * Sidebar pages that expose a dedicated toggleable sidebar button (top QuickNav work panels,
 * footer utility panels, plus Issues / Pull Requests). Clicking the active button again closes
 * the panel and returns to the prior thread/chat session.
 */
export function isSidebarToggleablePanelPage(pathname: string): boolean {
  const normalized = normalizeSidebarPathname(pathname);
  return (
    normalized === "/diagnostics" ||
    normalized === "/tasks" ||
    normalized === "/workspace-board" ||
    normalized === "/scheduled-tasks" ||
    normalized === "/automations" ||
    normalized === "/overnight-factory" ||
    normalized === "/qq-groups" ||
    normalized === "/issues" ||
    normalized === "/pull-requests"
  );
}

function normalizeSidebarPathname(pathname: string): string {
  const trimmed = pathname.trim();
  if (trimmed.length > 1 && trimmed.endsWith("/")) {
    return trimmed.slice(0, -1);
  }
  return trimmed;
}

export function isSidebarPanelPathActive(
  currentPathname: string,
  panelPathnames: readonly string[],
): boolean {
  const normalizedCurrent = normalizeSidebarPathname(currentPathname);
  return panelPathnames.some(
    (candidate) => normalizeSidebarPathname(candidate) === normalizedCurrent,
  );
}

export interface SidebarPanelToggleNavigationDecision {
  readonly action: "open" | "close";
  readonly href: string;
}

/**
 * Pure toggle-close decision for sidebar work panels and Issue/PR icons:
 * if already viewing the panel, return to the remembered prior thread/chat route;
 * otherwise open the target panel route.
 */
export function resolveSidebarPanelToggleNavigation(input: {
  readonly currentPathname: string;
  readonly panelPathnames: readonly string[];
  readonly targetHref: string;
  readonly lastMainAppHref?: string | null | undefined;
}): SidebarPanelToggleNavigationDecision {
  if (isSidebarPanelPathActive(input.currentPathname, input.panelPathnames)) {
    const returnHref = input.lastMainAppHref?.trim();
    return {
      action: "close",
      href: returnHref && returnHref.length > 0 ? returnHref : "/",
    };
  }
  return {
    action: "open",
    href: input.targetHref,
  };
}

/**
 * Elements inside the left sidebar that own their own interactions and must never
 * trigger empty-space dismissal of an expanded sidebar panel.
 */
export const SIDEBAR_PANEL_DISMISS_EXCLUSION_SELECTOR = [
  "button",
  "a[href]",
  "input",
  "textarea",
  "select",
  "label",
  "[role='button']",
  "[role='link']",
  "[role='menuitem']",
  "[role='tab']",
  "[role='checkbox']",
  "[role='switch']",
  "[role='textbox']",
  "[contenteditable='true']",
  "[data-sidebar-row]",
  "[data-sidebar-card]",
  "[data-sidebar-chrome-header]",
  "[data-slot='sidebar-rail']",
  "[data-sidebar-quick-nav-item]",
  "[data-pmx-no-empty-dismiss]",
  "[data-slot='dialog-popup']",
  "[data-slot='popover-popup']",
  "[data-slot='menu-popup']",
].join(", ");

export interface SidebarPanelEmptyClickCheckInput {
  readonly pathname: string;
  readonly button: number;
  readonly altKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly shiftKey?: boolean;
  readonly defaultPrevented?: boolean;
  readonly hasTextSelection?: boolean;
  readonly pointerDistancePx?: number;
  readonly hitExcludedElement: boolean;
}

const MAX_EMPTY_CLICK_DRAG_PX = 5;

/**
 * Pure guard deciding whether a click on empty space inside the left sidebar should
 * dismiss the currently expanded sidebar panel (Workspace Board, Tasks, Diagnostics,
 * Scheduled Tasks, Overnight Factory, Issues, Pull Requests) and return to the prior thread.
 */
export function shouldDismissSidebarPanelOnEmptyClick(
  input: SidebarPanelEmptyClickCheckInput,
): boolean {
  if (!isSidebarToggleablePanelPage(input.pathname)) {
    return false;
  }
  if (input.button !== 0) {
    return false;
  }
  if (input.altKey || input.ctrlKey || input.metaKey || input.shiftKey) {
    return false;
  }
  if (input.defaultPrevented) {
    return false;
  }
  if (input.hasTextSelection) {
    return false;
  }
  if (
    typeof input.pointerDistancePx === "number" &&
    (!Number.isFinite(input.pointerDistancePx) || input.pointerDistancePx > MAX_EMPTY_CLICK_DRAG_PX)
  ) {
    return false;
  }
  if (input.hitExcludedElement) {
    return false;
  }
  return true;
}

// Pages the root route always renders without the app shell, so they are never
// a page to return to. Other paths seen before auth or on a prompt-link landing
// are still recorded; they are real app URLs, so returning to one is harmless.
const SHELL_LESS_PATHS = new Set(["/pair", "/connect", "/connect-agent", GUEST_PAGE_PATH]);

let mainAppHref: string | null = null;
let appModalReturnHref: string | null = null;
let appModalReturnHistoryIndex: number | null = null;
let appModalReturnThreadTarget: ThreadRouteTarget | null = null;
let initialHistoryIndex = 0;

/** Remembers where Settings, Usage, and the utility pages lead back to. */
export function startMainAppLocationTracking(router: AnyRouter): () => void {
  initialHistoryIndex = router.state.location.state.__TSR_index;
  const record = () => {
    const { pathname } = router.state.location;
    if (
      isAppModalPage(pathname) ||
      pathname.startsWith("/projects/") ||
      SHELL_LESS_PATHS.has(pathname)
    ) {
      return;
    }
    const href = withoutAssistantCitationHash(router.state.location.href);
    appModalReturnHref = href;
    // Only an entry that is exactly the return location can be stepped back to.
    appModalReturnHistoryIndex =
      href === router.state.location.href ? router.state.location.state.__TSR_index : null;
    appModalReturnThreadTarget = resolveThreadRouteTarget(
      router.state.matches.at(-1)?.params ?? {},
    );
    if (!isSidebarUtilityPage(pathname)) mainAppHref = href;
  };
  record();
  return router.subscribe("onResolved", record);
}

/** The thread Settings or Usage opened over, for views mounted while the modal is open. */
export function getAppModalReturnThreadTarget() {
  return appModalReturnThreadTarget;
}

/**
 * Normalizes a remembered return href into a strictly in-app relative path so
 * TanStack Router under Electron `createHashHistory()` never misinterprets it
 * as an external URL (`reloadDocument = true`, which would reload the whole window).
 */
export function normalizeSafeMainAppHref(
  candidate: string | null | undefined,
  fallbackHref = "/",
): string {
  const safeFallback =
    typeof fallbackHref === "string" &&
    fallbackHref.startsWith("/") &&
    !fallbackHref.startsWith("//")
      ? fallbackHref
      : "/";
  if (typeof candidate !== "string") return safeFallback;
  let trimmed = candidate.trim();
  if (!trimmed) return safeFallback;
  if (trimmed.startsWith("#")) {
    trimmed = trimmed.slice(1).trim();
  }
  // Reject scheme URLs (`http:`, `file:`, `prismux:`, etc.) and protocol-relative URLs (`//...`).
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed.startsWith("//")) {
    return safeFallback;
  }
  const normalized = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const pathname = normalized.split(/[?#]/, 1)[0] ?? "/";
  if (
    isAppModalPage(pathname) ||
    isSidebarUtilityPage(pathname) ||
    SHELL_LESS_PATHS.has(pathname)
  ) {
    return safeFallback;
  }
  return normalized;
}

/** Last recorded non-utility, non-modal main-app href (e.g. active thread or home). */
export function getMainAppReturnHref(fallbackHref = "/"): string {
  return normalizeSafeMainAppHref(mainAppHref, fallbackHref);
}

export function useNavigateToMainApp(fallbackHref = "/") {
  const navigate = useNavigate();
  return () => {
    const targetHref = normalizeSafeMainAppHref(mainAppHref, fallbackHref);
    return Promise.resolve(navigate({ href: targetHref })).catch(() =>
      navigate({ to: "/", replace: true }),
    );
  };
}

/** Leaves Settings or Usage for the page that opened it. */
export function useCloseAppModal() {
  const navigate = useNavigate();
  const router = useRouter();
  return () => {
    const candidateHref = appModalReturnHref ?? mainAppHref ?? "/";
    const isBounceHref =
      isAppModalPage(candidateHref.split(/[?#]/)[0] ?? "") ||
      candidateHref.startsWith("/projects/");
    const href = isBounceHref
      ? mainAppHref && !mainAppHref.startsWith("/projects/")
        ? mainAppHref
        : "/"
      : candidateHref;
    const returnIndex = appModalReturnHistoryIndex ?? 0;
    const steps = router.state.location.state.__TSR_index - returnIndex;
    // Stepping back past this document's first entry reloads the page. Written as a negated
    // comparison so a missing (NaN) history index also falls back to client navigation.
    if (isBounceHref || !(returnIndex > initialHistoryIndex && steps > 0)) {
      return navigate({ href, replace: true });
    }
    // Go back to the entry before the return page and push it again: only a push drops the
    // modal's entries from forward history, and reusing the old entry avoids a duplicate stop.
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(fallbackTimer);
      unsubscribe();
      void navigate({ href });
    };
    const unsubscribe = router.history.subscribe(finish);
    const fallbackTimer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      unsubscribe();
      void navigate({ href, replace: true });
    }, 120);
    router.history.go(-(steps + 1));
  };
}
