import type { ScopedThreadRef } from "@prismux/core-contracts";
import type { RightPanelSurface } from "../rightPanelSurface";

export interface ClosedPanelSurfaceEvent {
  readonly threadRef: ScopedThreadRef;
  readonly surface: Exclude<RightPanelSurface, { kind: "terminal" }>;
}

type ClosedPanelSurfaceListener = (event: ClosedPanelSurfaceEvent) => void;

const listeners = new Set<ClosedPanelSurfaceListener>();

export function emitClosedPanelSurface(event: ClosedPanelSurfaceEvent): void {
  for (const listener of listeners) {
    listener(event);
  }
}

export function subscribeClosedPanelSurface(listener: ClosedPanelSurfaceListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
