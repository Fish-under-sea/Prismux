import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { writeFileAtomicSync } from "../version.js";
import type { QqRuntimeMode } from "./types.js";
import { buildWslWorkdirGuardLines, execWslBashScript } from "./wslExec.js";

export type NeroNetActionCategoryKey =
  | "group-notice"
  | "group-admin"
  | "message-extended"
  | "friend-ops"
  | "file-ops"
  | "web-credentials";

export const SAFE_TOGGLEABLE_NERONET_CATEGORIES: readonly NeroNetActionCategoryKey[] = [
  "group-notice",
  "group-admin",
  "message-extended",
  "friend-ops",
  "file-ops"
] as const;

export interface NeroNetActionsConfigState {
  found: boolean;
  configPath: string | null;
  mode: QqRuntimeMode;
  categories: Record<NeroNetActionCategoryKey, boolean>;
  webCredentialsRiskDetected: boolean;
  strictSegments: boolean | null;
  needsRestart: boolean;
  warning?: string;
}

const DEFAULT_CATEGORY_FLAGS: Record<NeroNetActionCategoryKey, boolean> = {
  "group-notice": false,
  "group-admin": false,
  "message-extended": false,
  "friend-ops": false,
  "file-ops": false,
  "web-credentials": false
};

export function resolveNeroNetConfigDir(options: {
  mode: QqRuntimeMode;
  pluginDataDir: string;
  neronetWinDir?: string;
}): string | null {
  if (options.mode === "win-isolated") {
    return resolve(options.pluginDataDir, "instances", "win-isolated", "neronet-data", "data", "config");
  }
  if (options.mode === "win-local") {
    if (options.neronetWinDir) {
      return resolve(options.neronetWinDir, "data", "config");
    }
    return resolve(options.pluginDataDir, "neronet", "win-x64", "data", "config");
  }
  return null;
}

function parseActionsJson(raw: string): Record<NeroNetActionCategoryKey, boolean> {
  const result = { ...DEFAULT_CATEGORY_FLAGS };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) return result;
    const obj = parsed as Record<string, unknown>;
    const source =
      typeof obj["categories"] === "object" && obj["categories"] !== null
        ? (obj["categories"] as Record<string, unknown>)
        : typeof obj["actions"] === "object" && obj["actions"] !== null
          ? (obj["actions"] as Record<string, unknown>)
          : obj;
    for (const key of Object.keys(DEFAULT_CATEGORY_FLAGS) as NeroNetActionCategoryKey[]) {
      const val = source[key];
      if (typeof val === "boolean") {
        result[key] = val;
      } else if (typeof val === "object" && val !== null && typeof (val as { enabled?: unknown }).enabled === "boolean") {
        result[key] = (val as { enabled: boolean }).enabled;
      }
    }
  } catch {
    // Return defaults on unparseable config.
  }
  return result;
}

function readStrictSegmentsFromConfigDir(configDir: string): boolean | null {
  if (!existsSync(configDir)) return null;
  try {
    const files = readdirSync(configDir);
    const obFile = files.find((f) => /^onebot_.*\.json$/i.test(f));
    if (!obFile) return null;
    const parsed = JSON.parse(readFileSync(join(configDir, obFile), "utf8")) as Record<string, unknown>;
    const messages = parsed["messages"];
    if (typeof messages === "object" && messages !== null) {
      const strict = (messages as Record<string, unknown>)["strictSegments"];
      if (typeof strict === "boolean") return strict;
    }
  } catch {
    // Ignore malformed file.
  }
  return null;
}

function computeNeedsRestart(
  categories: Record<NeroNetActionCategoryKey, boolean>,
  liveSupportedActions: readonly string[]
): boolean {
  if (liveSupportedActions.length === 0) return false;
  const set = new Set(liveSupportedActions);
  const liveGroupNotice = set.has("_send_group_notice") || set.has("_get_group_notice");
  const liveGroupAdmin = set.has("set_group_ban") || set.has("set_group_card");
  if (categories["group-notice"] !== liveGroupNotice) return true;
  if (categories["group-admin"] !== liveGroupAdmin) return true;
  return false;
}

export async function readNeroNetActionsState(options: {
  mode: QqRuntimeMode;
  pluginDataDir: string;
  neronetWinDir?: string;
  wslDistro?: string;
  liveSupportedActions?: readonly string[];
}): Promise<NeroNetActionsConfigState> {
  const liveActions = options.liveSupportedActions ?? [];

  if (options.mode === "wsl-linux") {
    if (!options.wslDistro?.trim()) {
      return {
        found: false,
        configPath: null,
        mode: options.mode,
        categories: { ...DEFAULT_CATEGORY_FLAGS },
        webCredentialsRiskDetected: false,
        strictSegments: null,
        needsRestart: false,
        warning: "未配置 WSL2 发行版名称，无法读取 WSL 内 NeroNet 动作开关。"
      };
    }
    try {
      const script = [
        ...buildWslWorkdirGuardLines(),
        'CFG="${WORKDIR:?}/neronet/data/config/neronet-actions.json"',
        'if [ -f "$CFG" ]; then cat "$CFG"; else echo "__MISSING__"; fi'
      ].join("\n");
      const out = await execWslBashScript({
        distro: options.wslDistro.trim(),
        script,
        timeoutMs: 6_000
      });
      const trimmed = out.stdout.trim();
      if (!trimmed || trimmed === "__MISSING__") {
        return {
          found: false,
          configPath: "~/.prismux-qq/neronet/data/config/neronet-actions.json",
          mode: options.mode,
          categories: { ...DEFAULT_CATEGORY_FLAGS },
          webCredentialsRiskDetected: false,
          strictSegments: null,
          needsRestart: false
        };
      }
      const categories = parseActionsJson(trimmed);
      return {
        found: true,
        configPath: "~/.prismux-qq/neronet/data/config/neronet-actions.json",
        mode: options.mode,
        categories,
        webCredentialsRiskDetected: categories["web-credentials"] === true,
        strictSegments: null,
        needsRestart: computeNeedsRestart(categories, liveActions)
      };
    } catch (err) {
      return {
        found: false,
        configPath: null,
        mode: options.mode,
        categories: { ...DEFAULT_CATEGORY_FLAGS },
        webCredentialsRiskDetected: false,
        strictSegments: null,
        needsRestart: false,
        warning: err instanceof Error ? err.message : String(err)
      };
    }
  }

  const configDir = resolveNeroNetConfigDir(options);
  if (!configDir) {
    return {
      found: false,
      configPath: null,
      mode: options.mode,
      categories: { ...DEFAULT_CATEGORY_FLAGS },
      webCredentialsRiskDetected: false,
      strictSegments: null,
      needsRestart: false
    };
  }

  const actionsPath = join(configDir, "neronet-actions.json");
  const strictSegments = readStrictSegmentsFromConfigDir(configDir);
  if (!existsSync(actionsPath)) {
    return {
      found: false,
      configPath: actionsPath,
      mode: options.mode,
      categories: { ...DEFAULT_CATEGORY_FLAGS },
      webCredentialsRiskDetected: false,
      strictSegments,
      needsRestart: false
    };
  }

  const categories = parseActionsJson(readFileSync(actionsPath, "utf8"));
  return {
    found: true,
    configPath: actionsPath,
    mode: options.mode,
    categories,
    webCredentialsRiskDetected: categories["web-credentials"] === true,
    strictSegments,
    needsRestart: computeNeedsRestart(categories, liveActions)
  };
}

/**
 * Safely toggles NeroNet action categories in `neronet-actions.json`.
 * HARD SECURITY GUARD: Enabling `web-credentials` is strictly forbidden because it exposes
 * QQ Cookies / CSRF tokens (`get_cookies` / `get_credentials`).
 */
export async function updateNeroNetActionsConfig(options: {
  mode: QqRuntimeMode;
  pluginDataDir: string;
  neronetWinDir?: string;
  wslDistro?: string;
  patch: Partial<Record<NeroNetActionCategoryKey, boolean>>;
  liveSupportedActions?: readonly string[];
}): Promise<NeroNetActionsConfigState> {
  if (options.patch["web-credentials"] === true) {
    throw new Error(
      "NERONET_WEB_CREDENTIALS_FORBIDDEN: 严禁开启 NeroNet 的 web-credentials 类别（该类别会暴露 QQ Cookie 与 CSRF 凭据，存在高危账号风险）。"
    );
  }

  const current = await readNeroNetActionsState(options);
  const nextCategories: Record<NeroNetActionCategoryKey, boolean> = {
    ...current.categories
  };
  for (const key of SAFE_TOGGLEABLE_NERONET_CATEGORIES) {
    if (typeof options.patch[key] === "boolean") {
      nextCategories[key] = options.patch[key]!;
    }
  }
  // Explicitly allow turning OFF web-credentials if user had enabled it manually.
  if (options.patch["web-credentials"] === false) {
    nextCategories["web-credentials"] = false;
  }

  const serialized = JSON.stringify(
    {
      schema: 1,
      updatedBy: "prismux-plugin-qq",
      updatedAt: new Date().toISOString(),
      categories: nextCategories
    },
    null,
    2
  );

  if (options.mode === "wsl-linux") {
    if (!options.wslDistro?.trim()) {
      throw new Error("未配置 WSL2 发行版名称，无法写入 WSL 内 NeroNet 动作开关。");
    }
    const b64 = Buffer.from(serialized, "utf8").toString("base64");
    const script = [
      ...buildWslWorkdirGuardLines(),
      'mkdir -p "${WORKDIR:?}/neronet/data/config"',
      `printf '%s' '${b64}' | base64 -d > "\${WORKDIR:?}/neronet/data/config/neronet-actions.json"`
    ].join("\n");
    await execWslBashScript({
      distro: options.wslDistro.trim(),
      script,
      timeoutMs: 8_000
    });
  } else {
    const configDir = resolveNeroNetConfigDir(options);
    if (!configDir) {
      throw new Error("无法解析当前运行模式对应的 NeroNet 配置目录。");
    }
    const actionsPath = join(configDir, "neronet-actions.json");
    mkdirSync(dirname(actionsPath), { recursive: true });
    writeFileAtomicSync(actionsPath, serialized);
  }

  return {
    ...current,
    found: true,
    categories: nextCategories,
    webCredentialsRiskDetected: nextCategories["web-credentials"] === true,
    needsRestart: true
  };
}
