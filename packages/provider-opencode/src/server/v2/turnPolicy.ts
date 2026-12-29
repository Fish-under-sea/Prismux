export const INTERRUPT_TIMEOUT = 10_000;

export const INSTRUCTIONS_KEY = "prismux";

export const MCP_TOOL_RELOAD_SETTLE = "250 millis";

export const ACTIVE_CHECK_TIMEOUT = "5 seconds";

// Other failures may still have admitted the prompt.
export const CLEAR_PROMPT_REJECTIONS: ReadonlySet<string> = new Set([
  "InvalidRequestError",
  "ConflictError",
  "UnauthorizedError",
  "CommandNotFoundError",
  "SkillNotFoundError",
]);

export const OPENCODE_2_STILL_STOPPING =
  "OpenCode is still stopping the previous turn. Send the message again in a moment.";
