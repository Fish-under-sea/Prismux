import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { T, useGT } from "gt-react";
import { XIcon } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";

import { getCommandPaletteOpener } from "../commandPaletteStore";
import { useStableCallback } from "../hooks/useStableCallback";
import { cn } from "../lib/utils";
import { useNativeTitlebarHeight } from "../lib/windowControlsOverlay";
import { requestWorkspaceFocus } from "../lib/workspaceFocus";
import { useCloseAppModal } from "./sidebar/mainAppLocation";
import { GlobalVoiceInputIndicator } from "./chat/GlobalVoiceInputIndicator";
import { Button } from "./ui/button";
import { DialogBackdrop } from "./ui/dialog";
import {
  createBackdropDismissGuardState,
  recordBackdropPointerDown,
  shouldDismissOnBackdropClick,
} from "./ui/dialog-styles";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

/**
 * Failsafe deadline past the 150ms entrance transition: if a wedged transition/frame ever leaves
 * `data-starting-style` stuck on an open modal, force visibility so Settings can never stall at opacity 0.
 */
const APP_MODAL_ENTRANCE_FAILSAFE_MS = 260;
const APP_MODAL_EXIT_FAILSAFE_MS = 500;

/**
 * Large modal for the Settings and Usage routes. Esc, the close button, or a press on the
 * backdrop returns to the page that opened it. Keyboard guards that skip dialogs exempt
 * `[data-app-modal]`, because these pages own their shortcuts.
 */
export function AppRouteModal({ label, children }: { label: string; children: ReactNode }) {
  const closeAppModal = useCloseAppModal();
  const [open, setOpen] = useState(true);
  const [entranceFailsafeActive, setEntranceFailsafeActive] = useState(false);
  const closeCompletedRef = useRef(false);
  // Text selection ending on backdrop or dismissing an inner Select/Popover must never close Settings.
  const backdropGuardRef = useRef(createBackdropDismissGuardState());
  // Focus the surface, not its first control: no stray focus ring, no phone keyboard.
  // On close, return focus to the opener only after a keyboard close; after a pointer close it
  // would paint a focus ring.
  const popupRef = useRef<HTMLDivElement>(null);
  const [opener] = useState(
    () =>
      getCommandPaletteOpener() ??
      (document.activeElement instanceof HTMLElement ? document.activeElement : null),
  );
  // Clear the native window controls (macOS traffic lights, the Windows and Linux caption
  // buttons) symmetrically on top and bottom so the modal stays strictly centered in the viewport.
  const nativeTitlebarHeight = useNativeTitlebarHeight();

  const finalizeClose = useStableCallback(() => {
    if (closeCompletedRef.current) return;
    closeCompletedRef.current = true;
    void closeAppModal();
  });

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- Entrance visibility & exit completion failsafes guarantee the modal never stalls at opacity 0 or fails to unmount.
  useEffect(() => {
    if (open) {
      const timer = window.setTimeout(() => {
        const popup = popupRef.current;
        if (!popup) return;
        const opacity = Number.parseFloat(window.getComputedStyle(popup).opacity);
        if (
          popup.hasAttribute("data-starting-style") ||
          (Number.isFinite(opacity) && opacity < 0.99)
        ) {
          popup.removeAttribute("data-starting-style");
          setEntranceFailsafeActive(true);
        }
      }, APP_MODAL_ENTRANCE_FAILSAFE_MS);
      return () => window.clearTimeout(timer);
    }
    const exitTimer = window.setTimeout(finalizeClose, APP_MODAL_EXIT_FAILSAFE_MS);
    return () => window.clearTimeout(exitTimer);
  }, [finalizeClose, open]);

  const requestClose = () => {
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && popupRef.current?.contains(focused)) focused.blur();
    setEntranceFailsafeActive(false);
    setOpen(false);
  };

  const portalContainer = typeof document !== "undefined" ? document.body : undefined;

  return (
    <DialogPrimitive.Root
      open={open}
      // Portaled layers outside this tree (toasts, confirm dialogs) are not backdrop presses.
      disablePointerDismissal
      onOpenChange={(nextOpen, eventDetails) => {
        if (nextOpen) return;
        // Esc from a layer outside Base UI is that layer's to handle.
        const target = eventDetails.event.target;
        if (
          eventDetails.reason === "escape-key" &&
          target !== document.body &&
          target instanceof Node &&
          !popupRef.current?.contains(target)
        ) {
          return eventDetails.cancel();
        }
        // Closing unmounts a focused field without a blur, so commit-on-blur rows would
        // drop what was typed. Blur first so they commit.
        requestClose();
      }}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) finalizeClose();
      }}
    >
      <DialogPrimitive.Portal container={portalContainer}>
        <DialogBackdrop
          data-app-modal-backdrop=""
          onPointerDownCapture={(event) => {
            recordBackdropPointerDown(backdropGuardRef.current, event, popupRef.current);
          }}
          onClick={(event) => {
            if (shouldDismissOnBackdropClick(backdropGuardRef.current, event, popupRef.current)) {
              requestClose();
            }
          }}
        />
        <DialogPrimitive.Viewport
          data-slot="app-route-modal-viewport"
          style={
            {
              "--app-modal-titlebar-height": `${nativeTitlebarHeight}px`,
              "--app-modal-top-inset": `max(env(safe-area-inset-top), ${nativeTitlebarHeight}px)`,
              "--app-modal-safe-y": `max(1.5rem, ${nativeTitlebarHeight}px)`,
              "--app-modal-lg-y": `max(2.5rem, ${nativeTitlebarHeight}px)`,
            } as CSSProperties
          }
          // Electron hit-tests drag regions under the backdrop regardless of z-index; without
          // this, presses above the modal move the window instead of dismissing it.
          className="fixed inset-0 z-50 flex items-center justify-center [-webkit-app-region:no-drag] sm:px-6 sm:py-(--app-modal-safe-y) lg:px-10 lg:py-(--app-modal-lg-y)"
          onPointerDownCapture={(event) => {
            recordBackdropPointerDown(backdropGuardRef.current, event, popupRef.current);
          }}
          onClick={(event) => {
            if (shouldDismissOnBackdropClick(backdropGuardRef.current, event, popupRef.current)) {
              requestClose();
            }
          }}
        >
          <DialogPrimitive.Popup
            ref={popupRef}
            initialFocus={popupRef}
            finalFocus={(closeType) => {
              if (closeType !== "keyboard" || !opener?.isConnected) return false;
              if (!opener.closest("[inert]")) return opener;
              // The thread behind the modal stays inert until the route closes, so its area
              // takes focus once it is usable again.
              const area = opener.closest<HTMLElement>("[data-workspace-area]");
              if (area?.dataset.workspaceArea)
                requestWorkspaceFocus({ area: area.dataset.workspaceArea });
              return false;
            }}
            aria-label={label}
            data-pmx-glass-zone="overlays"
            data-slot="dialog-popup"
            data-app-modal=""
            className={cn(
              "relative flex size-full min-h-0 min-w-0 flex-col overflow-hidden bg-background max-sm:pt-(--app-modal-top-inset) max-sm:pb-safe text-foreground outline-none transition-[opacity,scale] duration-150 ease-out [-webkit-app-region:no-drag] data-ending-style:scale-[0.985] data-ending-style:opacity-0 data-starting-style:scale-[0.985] data-starting-style:opacity-0 sm:max-h-[60rem] sm:max-w-[80rem] sm:rounded-2xl sm:border sm:shadow-2xl/40",
              open && entranceFailsafeActive && "scale-100! opacity-100!",
            )}
          >
            {/* The emptied strip still moves the window, as the titlebar it replaces does. */}
            <div
              aria-hidden
              className="absolute inset-x-0 top-0 hidden h-(--app-modal-titlebar-height) [-webkit-app-region:drag] max-sm:block"
            />
            {children}
            <GlobalVoiceInputIndicator />
          </DialogPrimitive.Popup>
        </DialogPrimitive.Viewport>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

export function AppRouteModalClose() {
  const gt = useGT();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <DialogPrimitive.Close
            aria-label={gt("Close")}
            render={<Button size="icon-sm" variant="ghost" />}
          />
        }
      >
        <XIcon />
      </TooltipTrigger>
      <TooltipPopup side="bottom">
        <T>Close (Esc)</T>
      </TooltipPopup>
    </Tooltip>
  );
}
