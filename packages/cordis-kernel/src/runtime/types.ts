import type { PluginContext, PluginManifest } from "@prismux/protocol";
import type {
  DeclarativeAtomListener,
  DeclarativeAtomValue,
  DeclarativePanelHandlers,
  DeclarativeUiNode,
  DeclarativeUiPanelSpec,
} from "../DeclarativeUi.js";

export interface DeclarativePanelHandle {
  readonly panelId: string;
  getAtom(key: string): DeclarativeAtomValue | undefined;
  setAtom(key: string, value: DeclarativeAtomValue): void;
  getAtoms(): Record<string, DeclarativeAtomValue>;
  subscribeAtom(key: string, listener: DeclarativeAtomListener): () => void;
  updateTree(nextRoot: DeclarativeUiNode): void;
}

export interface CordisPluginContext extends PluginContext {
  registerStyle(styleId: string, cssText: string): void;
  registerDeclarativePanel(
    panelId: string,
    spec: DeclarativeUiPanelSpec,
    handlers?: DeclarativePanelHandlers,
  ): DeclarativePanelHandle;
  setInterval(fn: () => void, intervalMs: number): ReturnType<typeof setInterval>;
  setTimeout(fn: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  registerTimer(cancel: () => void, kind?: "interval" | "timeout" | "custom"): void;
}

export interface CordisPluginModule {
  manifest: PluginManifest;
  apply(ctx: CordisPluginContext): void | Promise<void>;
}
