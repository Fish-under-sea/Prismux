export type BrowserController = "human" | "agent" | "none";

/** 优先展示当前操作，暂未收到动作说明时保留操作者身份。 */
export function agentBrowserCursorLabel(
  action: string | undefined,
  agent: string | undefined,
): string | undefined {
  return action?.trim() || agent?.trim() || undefined;
}
