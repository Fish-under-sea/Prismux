import { createContext } from "react";

/**
 * True for a thread kept mounted under Settings or Usage, or shown as a side chat in its
 * parent's panel; its global shortcuts and listeners stand down.
 */
export const BackgroundThreadContext = createContext(false);

/** True only for a thread kept mounted out of sight under Settings or Usage. */
export const HiddenThreadContext = createContext(false);

/** 未获焦的分屏仍然可见，后台标记仅用于限定快捷键。 */
export function shouldHideComposerMascot(input: {
  readonly hiddenThread: boolean;
  readonly backgroundThread: boolean;
  readonly isComposerCollapsedMobile: boolean;
  readonly inVisibleSplitPane: boolean;
}): boolean {
  if (input.hiddenThread || input.isComposerCollapsedMobile) {
    return true;
  }
  return input.backgroundThread && !input.inVisibleSplitPane;
}
