import { AlertTriangle, MessageSquarePlus, X, Zap } from "lucide-react";
import { useGT } from "gt-react";
import type {
  DetectedTerminalError,
  TerminalErrorKind,
} from "@prismux/core-shared/terminalErrorDetector";
import type { TerminalContextSelection } from "~/lib/terminalContext";

interface TerminalErrorCapsuleProps {
  readonly error: DetectedTerminalError;
  readonly canAskBtw: boolean;
  readonly onAskBtw: (selection: TerminalContextSelection, error: DetectedTerminalError) => void;
  readonly onAddToChat: (selection: TerminalContextSelection) => void;
  readonly onDismiss: (fingerprint: string) => void;
}

function errorKindLabel(kind: TerminalErrorKind, gt: ReturnType<typeof useGT>): string {
  switch (kind) {
    case "typescript":
      return gt("TypeScript Error");
    case "test":
      return gt("Test Failed");
    case "rust":
      return gt("Rust Error");
    case "python":
      return gt("Python Traceback");
    case "build":
      return gt("Build Failed");
    case "runtime":
      return gt("Runtime Error");
    case "command":
      return gt("Command Failed");
  }
}

export function TerminalErrorCapsule({
  error,
  canAskBtw,
  onAskBtw,
  onAddToChat,
  onDismiss,
}: TerminalErrorCapsuleProps) {
  const gt = useGT();
  const selection: TerminalContextSelection = {
    terminalId: error.terminalId,
    terminalLabel: error.terminalLabel,
    lineStart: error.lineStart,
    lineEnd: error.lineEnd,
    text: error.text,
  };
  const kindText = errorKindLabel(error.kind, gt);

  return (
    <div
      role="status"
      aria-live="polite"
      data-terminal-error-capsule="1"
      data-terminal-error-kind={error.kind}
      onPointerDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.preventDefault()}
      className="pointer-events-auto absolute right-2.5 bottom-2.5 z-25 flex max-w-[min(560px,calc(100%-1.25rem))] items-center gap-2 rounded-full border border-destructive/35 bg-popover/92 py-1 pr-1.5 pl-2.5 text-xs text-foreground shadow-md backdrop-blur-md transition-all"
    >
      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-destructive/15 px-1.5 py-0.5 text-2xs font-medium text-destructive">
        <AlertTriangle className="size-3 shrink-0" />
        <span>{kindText}</span>
      </span>

      <span className="min-w-0 flex-1 truncate font-mono text-2xs text-foreground/88">
        {error.summary}
      </span>

      <span className="hidden shrink-0 text-3xs text-muted-foreground sm:inline">
        {gt("{count} lines", { count: error.lineCount })}
      </span>

      <div className="flex shrink-0 items-center gap-1">
        {canAskBtw ? (
          <button
            type="button"
            data-terminal-error-action="ask-btw"
            aria-label={gt("Send this terminal error directly to /btw read-only diagnosis")}
            onClick={() => onAskBtw(selection, error)}
            className="inline-flex items-center gap-1 rounded-full bg-primary px-2.5 py-0.5 text-2xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
          >
            <Zap className="size-3 shrink-0" />
            <span>{gt("Ask /btw")}</span>
          </button>
        ) : null}

        <button
          type="button"
          data-terminal-error-action="add-to-chat"
          aria-label={gt("Attach this terminal error as a context chip in the composer")}
          onClick={() => onAddToChat(selection)}
          className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-background/60 px-2 py-0.5 text-2xs font-medium text-foreground/90 transition-colors hover:bg-accent"
        >
          <MessageSquarePlus className="size-3 shrink-0" />
          <span>{gt("+ Chat")}</span>
        </button>

        <button
          type="button"
          data-terminal-error-action="dismiss"
          onClick={() => onDismiss(error.fingerprint)}
          aria-label={gt("Dismiss terminal error capsule")}
          className="inline-flex size-5 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <X className="size-3" />
        </button>
      </div>
    </div>
  );
}
