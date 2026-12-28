import type { OrchestrationV2Checkpoint, OrchestrationV2TurnItem } from "@prismux/core-contracts";
import { toolOutputImages, omitToolOutputImageData } from "@prismux/core-shared/toolOutput";

const MAX_BYTES = 1024 * 1024;
const MARKER = "\n… 已截断超长输出 …\n";
const MAX_FILES = 4096;

// 预算包含提示语。只编码可能留存的两端，避免为整个异常输出分配缓冲区。
export function boundText(value: string, limit = MAX_BYTES) {
  if (value.length <= limit && Buffer.byteLength(value) <= limit) return value;
  const half = Math.floor((limit - Buffer.byteLength(MARKER)) / 2);
  const head = Buffer.from(value.slice(0, half))
    .subarray(0, half)
    .toString()
    .replace(/\uFFFD$/u, "");
  const tail = Buffer.from(value.slice(-half))
    .subarray(-half)
    .toString()
    .replace(/^\uFFFD/u, "");
  return head + MARKER + tail;
}

export function boundDynamic(value: unknown): unknown {
  if (typeof value === "string") return boundText(value);
  if (value === null || typeof value !== "object") return value;
  const images = toolOutputImages(value);
  const text = JSON.stringify(images.length === 0 ? value : omitToolOutputImageData(value));
  if (Buffer.byteLength(text) <= MAX_BYTES) return value;
  // 混合结果继续沿用共享图片索引，图片字节由提供方入口独立限流。
  // 混合数组还需为 JSON 引号、转义和图片描述留出空间，重复投影不再裁剪。
  const preview = boundText(text, images.length === 0 ? MAX_BYTES : MAX_BYTES / 2 - 2048);
  return images.length === 0
    ? preview
    : [
        { type: "text", text: preview },
        ...images.map(({ data, mimeType }) => ({ type: "image", mimeType, data })),
      ];
}

export function boundTurnItem(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (item.type === "command_execution" && item.output !== undefined) {
    const output = boundText(item.output);
    return output === item.output ? item : { ...item, output };
  }
  if (item.type !== "dynamic_tool") return item;
  const input = boundDynamic(item.input);
  const output = boundDynamic(item.output);
  return input === item.input && output === item.output ? item : { ...item, input, output };
}

export function boundCheckpoint<T extends Pick<OrchestrationV2Checkpoint, "files" | "filesTotal">>(
  value: T,
): T {
  if (value.files.length <= MAX_FILES) return value;
  const filesTotal =
    value.filesTotal ??
    value.files.reduce(
      (sum, file) => {
        sum.additions += file.additions;
        sum.deletions += file.deletions;
        return sum;
      },
      { count: value.files.length, additions: 0, deletions: 0 },
    );
  return { ...value, files: value.files.slice(0, MAX_FILES), filesTotal };
}
