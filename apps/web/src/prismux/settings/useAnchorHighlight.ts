import { useEffect, useState } from "react";

const ANCHOR_HIGHLIGHT_DURATION_MS = 1_800;

/**
 * Watches a route hash (from TanStack Router's `useLocation().hash`, safe under Electron hash history),
 * smoothly scrolls the matching element into view, and triggers a 1.8s theme-accent border pulse.
 */
export function useAnchorHighlight(
  rawHash: string | undefined,
  supportedAnchors: readonly string[],
): string | null {
  const normalized = (rawHash ?? "").replace(/^#/, "").trim().toLowerCase();
  const matched = supportedAnchors.includes(normalized) ? normalized : null;
  const [activeAnchor, setActiveAnchor] = useState<string | null>(null);

  useEffect(() => {
    if (!matched || typeof document === "undefined") {
      setActiveAnchor(null);
      return;
    }

    let cancelled = false;
    let clearTimer: number | undefined;
    const rafId = window.requestAnimationFrame(() => {
      if (cancelled) return;
      const el = document.getElementById(matched);
      if (!el) return;
      const prefersReducedMotion =
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      try {
        el.scrollIntoView({
          behavior: prefersReducedMotion ? "auto" : "smooth",
          block: "center",
        });
      } catch {
        // jsdom or detached node fallback
      }
      setActiveAnchor(matched);
      if (!prefersReducedMotion && typeof el.animate === "function") {
        try {
          el.animate(
            [
              {
                boxShadow:
                  "0 0 0 0px color-mix(in srgb, var(--pmx-accent, var(--primary)) 0%, transparent)",
              },
              {
                boxShadow:
                  "0 0 0 2.5px var(--pmx-accent, var(--primary)), 0 0 22px color-mix(in srgb, var(--pmx-accent, var(--primary)) 45%, transparent)",
                offset: 0.25,
              },
              {
                boxShadow:
                  "0 0 0 2px var(--pmx-accent, var(--primary)), 0 0 14px color-mix(in srgb, var(--pmx-accent, var(--primary)) 28%, transparent)",
                offset: 0.72,
              },
              {
                boxShadow:
                  "0 0 0 0px color-mix(in srgb, var(--pmx-accent, var(--primary)) 0%, transparent)",
              },
            ],
            {
              duration: ANCHOR_HIGHLIGHT_DURATION_MS,
              easing: "cubic-bezier(0.22, 1, 0.36, 1)",
            },
          );
        } catch {
          // Ignore Web Animations API incompatibility
        }
      }
      clearTimer = window.setTimeout(() => {
        if (!cancelled) {
          setActiveAnchor((prev) => (prev === matched ? null : prev));
        }
      }, ANCHOR_HIGHLIGHT_DURATION_MS);
    });

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
      if (clearTimer !== undefined) {
        window.clearTimeout(clearTimer);
      }
    };
  }, [matched]);

  return activeAnchor;
}

export function getAnchorHighlightProps(activeAnchor: string | null, anchorId: string) {
  const highlighted = activeAnchor === anchorId;
  return {
    id: anchorId,
    "data-pmx-anchor-highlighted": highlighted ? "true" : undefined,
    style: highlighted
      ? ({
          borderColor: "var(--pmx-accent, var(--primary))",
          boxShadow:
            "0 0 0 2px color-mix(in srgb, var(--pmx-accent, var(--primary)) 78%, transparent), 0 0 20px color-mix(in srgb, var(--pmx-accent, var(--primary)) 32%, transparent)",
        } as const)
      : undefined,
  };
}
