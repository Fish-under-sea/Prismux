import type { PluginDisposable, PluginUnmountReason } from "@prismux/protocol";

const SAFE_PLUGIN_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const WINDOWS_RESERVED_SEGMENT_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const TRAILING_DOT_OR_SPACE_RE = /[. ]$/;
const MAX_PLUGIN_ID_LENGTH = 128;

const FORBIDDEN_PROTO_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);

/**
 * 统一校验插件 ID，拦截路径穿越、盘符、空字节、尾部点/空格及 Windows 保留设备名，
 * 避免跨插件目录/凭据碰撞或设备名阻塞。
 */
export function isSafePluginId(pluginId: unknown): pluginId is string {
  if (typeof pluginId !== "string") {
    return false;
  }
  if (
    pluginId.length === 0 ||
    pluginId.length > MAX_PLUGIN_ID_LENGTH ||
    pluginId !== pluginId.trim()
  ) {
    return false;
  }
  if (
    pluginId.includes("..") ||
    pluginId.includes("/") ||
    pluginId.includes("\\") ||
    pluginId.includes("\0") ||
    pluginId.includes(":") ||
    TRAILING_DOT_OR_SPACE_RE.test(pluginId) ||
    WINDOWS_RESERVED_SEGMENT_RE.test(pluginId) ||
    !SAFE_PLUGIN_ID_PATTERN.test(pluginId)
  ) {
    return false;
  }
  return true;
}

export function assertSafePluginId(pluginId: unknown, contextLabel = "plugin ID"): string {
  if (!isSafePluginId(pluginId)) {
    throw new Error(`Invalid or unsafe ${contextLabel}: "${String(pluginId)}".`);
  }
  return pluginId;
}

export function isForbiddenProtoKey(key: string): boolean {
  return FORBIDDEN_PROTO_KEYS.has(key);
}

/**
 * 防御性深拷贝并递归冻结任意上下文值，防止插件原地篡改共享的 `HookInvocationContext`
 * 或动作负载污染宿主与其他兄弟插件。
 */
export function cloneAndFreezeValue<T>(value: T): T {
  const seen = new WeakMap<object, unknown>();

  const cloneInner = (input: unknown): unknown => {
    if (input === null || typeof input !== "object") {
      return input;
    }
    const existing = seen.get(input);
    if (existing !== undefined) {
      return existing;
    }

    if (input instanceof Date) {
      const cloned = new Date(input.getTime());
      seen.set(input, cloned);
      return Object.freeze(cloned);
    }

    if (input instanceof RegExp) {
      const cloned = new RegExp(input.source, input.flags);
      cloned.lastIndex = input.lastIndex;
      seen.set(input, cloned);
      return Object.freeze(cloned);
    }

    if (ArrayBuffer.isView(input)) {
      if (input instanceof DataView) {
        const copy = new Uint8Array(input.byteLength);
        copy.set(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
        const cloned = new DataView(copy.buffer);
        seen.set(input, cloned);
        return Object.freeze(cloned);
      }
      const bytes = new Uint8Array(input.byteLength);
      bytes.set(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
      const ctor = input.constructor as new (buffer: ArrayBuffer) => ArrayBufferView;
      const cloned =
        typeof ctor === "function" && ctor !== Buffer ? new ctor(bytes.buffer) : Buffer.from(bytes);
      seen.set(input, cloned);
      return cloned;
    }

    if (input instanceof ArrayBuffer) {
      const cloned = input.slice(0);
      seen.set(input, cloned);
      return cloned;
    }

    if (Array.isArray(input)) {
      const cloned: unknown[] = [];
      seen.set(input, cloned);
      for (let i = 0; i < input.length; i += 1) {
        cloned.push(cloneInner(input[i]));
      }
      return Object.freeze(cloned);
    }

    if (input instanceof Map) {
      const cloned = new Map<unknown, unknown>();
      seen.set(input, cloned);
      for (const [k, v] of input.entries()) {
        cloned.set(cloneInner(k), cloneInner(v));
      }
      return Object.freeze(cloned);
    }

    if (input instanceof Set) {
      const cloned = new Set<unknown>();
      seen.set(input, cloned);
      for (const v of input.values()) {
        cloned.add(cloneInner(v));
      }
      return Object.freeze(cloned);
    }

    const cloned: Record<string, unknown> = {};
    seen.set(input, cloned);
    for (const key of Object.keys(input as Record<string, unknown>)) {
      if (FORBIDDEN_PROTO_KEYS.has(key)) {
        continue;
      }
      cloned[key] = cloneInner((input as Record<string, unknown>)[key]);
    }
    return Object.freeze(cloned);
  };

  return cloneInner(value) as T;
}

/**
 * 在可选单步超时限制内执行单个卸载回调，防止异步永不结算的清理回调卡死整个 LIFO 回收链路。
 */
export async function invokeDisposableWithTimeout(
  dispose: PluginDisposable,
  reason: PluginUnmountReason | undefined,
  timeoutMs: number | undefined,
): Promise<void> {
  if (timeoutMs === undefined) {
    await dispose(reason);
    return;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(() => dispose(reason)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Plugin scope disposal timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
