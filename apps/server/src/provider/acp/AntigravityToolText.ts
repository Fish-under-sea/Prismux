export const TOOL_TEXT_LIMIT = 8_000;
export const TOOL_TEXT_TRUNCATED = "[Earlier output truncated]\n\n";

export function copyBoundedText(text: string): string {
  return Buffer.from(text, "utf16le").toString("utf16le");
}

/** Keeps the tail of long tool text, as every bounded tool payload does. */
export function boundAntigravityToolText(text: string, limit = TOOL_TEXT_LIMIT): string {
  return text.length <= limit
    ? text
    : copyBoundedText(`${TOOL_TEXT_TRUNCATED}${text.slice(-limit)}`);
}

/** True when bounding cut some of this text. */
export const isCutAntigravityToolText = (text: string) => text.includes(TOOL_TEXT_TRUNCATED);
