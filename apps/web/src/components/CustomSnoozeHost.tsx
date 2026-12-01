import { lazy, Suspense, useEffect } from "react";
import { create } from "zustand";

export type SnoozeChoice = { readonly snoozedUntil: string };
type Request = { readonly resolve: (choice: SnoozeChoice | null) => void };

const useCustomSnoozeRequestStore = create<{ request: Request | null }>(() => ({ request: null }));

export function requestCustomSnooze(): Promise<SnoozeChoice | null> {
  useCustomSnoozeRequestStore.getState().request?.resolve(null);
  return new Promise((resolve) => useCustomSnoozeRequestStore.setState({ request: { resolve } }));
}

export function finishCustomSnooze(choice: SnoozeChoice | null): void {
  const request = useCustomSnoozeRequestStore.getState().request;
  useCustomSnoozeRequestStore.setState({ request: null });
  request?.resolve(choice);
}

const LazyCustomSnoozeDialog = lazy(() =>
  import("./CustomSnoozeDialog").then((m) => ({ default: m.CustomSnoozeDialog })),
);

export function CustomSnoozeDialogHost() {
  const request = useCustomSnoozeRequestStore((state) => state.request);
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- resolves any pending snooze request promise with null when the dialog host unmounts
  useEffect(() => () => finishCustomSnooze(null), []);
  if (!request) return null;
  return (
    <Suspense fallback={null}>
      <LazyCustomSnoozeDialog />
    </Suspense>
  );
}
