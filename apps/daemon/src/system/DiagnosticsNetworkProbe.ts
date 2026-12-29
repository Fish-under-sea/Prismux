import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import type { DiagnosticCheckItem, DiagnosticCheckStatus } from "@prismux/protocol";

/**
 * Pure leaf module for HTTP/HTTPS diagnostics reachability probes and timeout/status helpers.
 * Intentionally has ZERO internal `system/*` imports to preserve a strictly acyclic module DAG.
 */

export interface NetworkProbeResult {
  reachable: boolean;
  statusCode: number | null;
  latencyMs: number | null;
  error?: string;
}

/**
 * Converts a Core Server URL (HTTP/HTTPS or WS/WSS, including `/ws` or `/rpc`
 * paths) into an HTTP/HTTPS endpoint suitable for lightweight liveness probing.
 */
export function normalizeCoreHttpProbeUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "ws:") {
      parsed.protocol = "http:";
    } else if (parsed.protocol === "wss:") {
      parsed.protocol = "https:";
    } else if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    const lowerPath = parsed.pathname.toLowerCase();
    if (
      lowerPath === "/ws" ||
      lowerPath === "/ws/" ||
      lowerPath === "/rpc" ||
      lowerPath === "/rpc/"
    ) {
      parsed.pathname = "/";
      parsed.search = "";
    }
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

export async function defaultNetworkProbe(
  url: string,
  timeoutMs: number,
  headers: Record<string, string> = {},
  method: "HEAD" | "GET" = "HEAD",
): Promise<NetworkProbeResult> {
  const started = performance.now();
  return new Promise<NetworkProbeResult>((resolvePromise) => {
    let settled = false;
    const done = (result: NetworkProbeResult) => {
      if (!settled) {
        settled = true;
        resolvePromise(result);
      }
    };

    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      done({
        reachable: false,
        statusCode: null,
        latencyMs: null,
        error: `无效 URL: ${url}`,
      });
      return;
    }

    const transport = parsed.protocol === "https:" ? NodeHttps : NodeHttp;
    const req = transport.request(
      parsed,
      {
        method,
        agent: false,
        headers: {
          "user-agent": "Mozilla/5.0 (compatible; Prismux-Diagnostics/0.1)",
          "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
          connection: "close",
          ...headers,
        },
      },
      (res) => {
        res.resume();
        const statusCode = res.statusCode ?? 0;
        const latencyMs = Math.max(0, Math.round(performance.now() - started));
        // 2xx, 3xx, or 405 (method not allowed on HEAD) still confirms endpoint reachability.
        const reachable = (statusCode >= 200 && statusCode < 400) || statusCode === 405;
        done({
          reachable,
          statusCode,
          latencyMs,
          ...(reachable ? {} : { error: `HTTP ${statusCode}` }),
        });
      },
    );

    const timer = setTimeout(() => {
      req.destroy(new Error(`请求超时（>${timeoutMs}ms）`));
    }, timeoutMs);
    timer.unref?.();

    req.on("error", (err) => {
      clearTimeout(timer);
      done({
        reachable: false,
        statusCode: null,
        latencyMs: Math.max(0, Math.round(performance.now() - started)),
        error: err.message,
      });
    });

    req.on("close", () => {
      clearTimeout(timer);
    });

    req.end();
  });
}

export function withTimeoutFallback<T>(
  promise: Promise<T>,
  timeoutMs: number,
  fallback: () => T | Promise<T>,
): Promise<T> {
  return new Promise<T>((resolvePromise) => {
    let settled = false;
    const resolveWithFallback = () => {
      void Promise.resolve(fallback()).then(resolvePromise);
    };
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolveWithFallback();
      }
    }, timeoutMs);
    timer.unref?.();

    promise
      .then((value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolvePromise(value);
        }
      })
      .catch(() => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolveWithFallback();
        }
      });
  });
}

export function computeGroupStatus(items: readonly DiagnosticCheckItem[]): DiagnosticCheckStatus {
  if (items.some((item) => item.status === "error")) {
    return "error";
  }
  if (items.some((item) => item.status === "degraded")) {
    return "degraded";
  }
  return "ok";
}

export type DiagnosticsNetworkProbeFn = (
  url: string,
  timeoutMs: number,
  headers?: Record<string, string>,
  method?: "HEAD" | "GET",
) => Promise<NetworkProbeResult>;

export async function probeMirrorEndpointCheck(
  networkProbeFn: DiagnosticsNetworkProbeFn,
  params: {
    id: string;
    name: string;
    url: string;
    headers?: Record<string, string>;
    fixAction: string;
    settingsRoute?: string;
    timeoutMs: number;
  },
): Promise<DiagnosticCheckItem> {
  const probed = await networkProbeFn(params.url, params.timeoutMs, params.headers);
  if (probed.reachable) {
    return {
      id: params.id,
      category: "network_mirrors",
      name: params.name,
      status: "ok",
      latencyMs: probed.latencyMs,
      summary: `可达（${probed.latencyMs ?? 0}ms · HTTP ${probed.statusCode ?? 200}）`,
      detail: params.url,
      ...(params.settingsRoute !== undefined ? { settingsRoute: params.settingsRoute } : {}),
    };
  }
  return {
    id: params.id,
    category: "network_mirrors",
    name: params.name,
    status: "degraded",
    latencyMs: probed.latencyMs,
    summary: `不可达或超时（${probed.error ?? "连接失败"}）`,
    detail: params.url,
    fixAction: params.fixAction,
    ...(params.settingsRoute !== undefined ? { settingsRoute: params.settingsRoute } : {}),
  };
}

export async function probeHuggingFaceMirrorCheck(
  networkProbeFn: DiagnosticsNetworkProbeFn,
  timeoutMs: number,
  configuredEndpoint: string | undefined,
): Promise<DiagnosticCheckItem> {
  const configured = configuredEndpoint?.trim();
  const primaryUrl =
    configured && /^https?:\/\//i.test(configured)
      ? configured.replace(/\/+$/, "")
      : "https://hf-mirror.com";
  const probe = await networkProbeFn(primaryUrl, timeoutMs);
  if (probe.reachable) {
    return {
      id: "mirror.huggingface",
      category: "network_mirrors",
      name: "HuggingFace / HF-Mirror",
      status: "ok",
      latencyMs: probe.latencyMs,
      summary: `镜像可达（${primaryUrl} · ${probe.latencyMs ?? 0}ms）`,
      detail: configured
        ? `已配置 HF_ENDPOINT=${configured}`
        : "国内网络建议设置 HF_ENDPOINT=https://hf-mirror.com 以加速语音/本地模型下载",
    };
  }
  return {
    id: "mirror.huggingface",
    category: "network_mirrors",
    name: "HuggingFace / HF-Mirror",
    status: "degraded",
    latencyMs: probe.latencyMs,
    summary: `镜像暂不可达（${primaryUrl}：${probe.error ?? "连接失败"}）`,
    fixAction: "国内环境建议配置 HF_ENDPOINT=https://hf-mirror.com",
    fixCommand: "$env:HF_ENDPOINT = 'https://hf-mirror.com'",
  };
}
