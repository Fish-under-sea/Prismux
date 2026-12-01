import { lazy, Suspense, useRef, type ReactNode } from "react";
import {
  dispatchCommandPalette,
  useCommandPaletteMount,
  useCommandPaletteStore,
} from "../commandPaletteStore";
import { ComposerHandleContext } from "../composerHandleContext";
import type { ChatComposerHandle } from "./chat/ChatComposer";
import { ThreadContextDragGhost } from "./chat/ThreadContextDragGhost";
import type { CommandPaletteReturnContext } from "./CommandPalette.logic";
import { CommandDialog } from "./ui/command";

const LazyCommandPaletteDialog = lazy(() =>
  import("./CommandPalette").then((m) => ({ default: m.CommandPaletteDialog })),
);

/**
 * Lightweight startup shell for CommandPalette. Keeps keyboard shortcuts,
 * ComposerHandleContext, and drag ghost mounted eagerly while deferring the
 * 3k-line CommandPaletteDialog bundle until the palette is first opened.
 */
export function CommandPaletteShell({ children }: { children: ReactNode }) {
  useCommandPaletteMount();
  const state = useCommandPaletteStore();
  const setOpen = (open: boolean) => dispatchCommandPalette({ _tag: "SetOpen", open });
  const openChildSearch = (mode: "files" | "content", context: CommandPaletteReturnContext) =>
    dispatchCommandPalette({ _tag: "OpenChildSearch", mode, context });
  const composerHandleRef = useRef<ChatComposerHandle | null>(null);

  return (
    <ComposerHandleContext value={composerHandleRef}>
      <ThreadContextDragGhost />
      <div className="contents" inert={state.open}>
        {children}
      </div>
      {state.open ? (
        <CommandDialog
          open={state.open}
          onOpenChange={(open, eventDetails) => {
            if (!open && eventDetails.reason === "escape-key" && state.mode !== "command") {
              eventDetails.cancel();
              dispatchCommandPalette({ _tag: "BackToCommand" });
              return;
            }
            setOpen(open);
          }}
        >
          <Suspense fallback={null}>
            <LazyCommandPaletteDialog
              mode={state.mode}
              session={state.session}
              openIntent={state.openIntent}
              setOpen={setOpen}
              openChildSearch={openChildSearch}
              initialContext={state.restoredSearch}
            />
          </Suspense>
        </CommandDialog>
      ) : null}
    </ComposerHandleContext>
  );
}
