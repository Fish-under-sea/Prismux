import { LoaderCircleIcon } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";

import { Button } from "../../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Input } from "../../ui/input";
import { useOrcaProjectsCopy } from "./orcaProjectsCopy";

export interface OrcaRenameWorkspaceDialogProps {
  readonly open: boolean;
  readonly initialTitle: string;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSubmit: (nextTitle: string) => Promise<boolean>;
}

export const OrcaRenameWorkspaceDialog = memo(function OrcaRenameWorkspaceDialog({
  open,
  initialTitle,
  onOpenChange,
  onSubmit,
}: OrcaRenameWorkspaceDialogProps) {
  const copy = useOrcaProjectsCopy();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [title, setTitle] = useState(initialTitle);
  const [submitting, setSubmitting] = useState(false);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- initializes rename input each time modal opens
  useEffect(() => {
    if (!open) return;
    setTitle(initialTitle);
    setSubmitting(false);
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [initialTitle, open]);

  const trimmed = title.trim();

  const handleSubmit = async () => {
    if (submitting || trimmed.length === 0) return;
    setSubmitting(true);
    const ok = await onSubmit(trimmed);
    setSubmitting(false);
    if (ok) onOpenChange(false);
  };

  return (
    <Dialog
      open={open}
      disablePointerDismissal={submitting}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && submitting) return;
        onOpenChange(nextOpen);
      }}
    >
      <DialogPopup
        data-testid="orca-rename-workspace-dialog"
        data-pmx-glass-zone="overlays"
        className="sm:max-w-md"
      >
        <form
          className="flex flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle>{copy.renameWorkspaceTitle}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <Input
              ref={inputRef}
              data-testid="orca-rename-workspace-input"
              size="sm"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder={copy.renameWorkspacePlaceholder}
              disabled={submitting}
              autoComplete="off"
            />
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={submitting}
              onClick={() => onOpenChange(false)}
            >
              {copy.cancel}
            </Button>
            <Button
              type="submit"
              size="sm"
              data-testid="orca-rename-workspace-submit"
              disabled={submitting || trimmed.length === 0}
            >
              {submitting ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : null}
              <span>{copy.renameWorkspaceConfirm}</span>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
});

export interface OrcaDeleteWorkspaceDialogProps {
  readonly open: boolean;
  readonly workspaceTitle: string;
  readonly isWorktree: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onConfirm: () => Promise<boolean>;
}

export const OrcaDeleteWorkspaceDialog = memo(function OrcaDeleteWorkspaceDialog({
  open,
  workspaceTitle,
  isWorktree,
  onOpenChange,
  onConfirm,
}: OrcaDeleteWorkspaceDialogProps) {
  const copy = useOrcaProjectsCopy();
  const [submitting, setSubmitting] = useState(false);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- resets submitting flag when modal opens
  useEffect(() => {
    if (open) setSubmitting(false);
  }, [open]);

  const handleConfirm = async () => {
    if (submitting) return;
    setSubmitting(true);
    const ok = await onConfirm();
    setSubmitting(false);
    if (ok) onOpenChange(false);
  };

  return (
    <Dialog
      open={open}
      disablePointerDismissal={submitting}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && submitting) return;
        onOpenChange(nextOpen);
      }}
    >
      <DialogPopup
        data-testid="orca-delete-workspace-dialog"
        data-pmx-glass-zone="overlays"
        className="sm:max-w-md"
      >
        <DialogHeader>
          <DialogTitle>{copy.deleteWorkspaceTitle}</DialogTitle>
          <DialogDescription>
            {copy.deleteWorkspaceDescription(workspaceTitle, isWorktree)}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={submitting}
            onClick={() => onOpenChange(false)}
          >
            {copy.cancel}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            data-testid="orca-delete-workspace-confirm"
            disabled={submitting}
            onClick={() => void handleConfirm()}
          >
            {submitting ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : null}
            <span>{copy.deleteWorkspaceConfirm}</span>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
});
