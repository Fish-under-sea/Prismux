import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { totalmem } from "node:os";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type HardwareVramTier = "0gb_cpu" | "4_6gb" | "8_12gb" | "16gb_plus";

export interface GpuHardwareInfo {
  name: string;
  vendor: "nvidia" | "amd" | "intel" | "apple" | "unknown";
  vramMb: number;
  source: "nvidia-smi" | "windows-registry" | "linux-sysfs" | "macos-unified" | "none";
}

export interface TtsModelRecommendation {
  id: string;
  name: string;
  tier: HardwareVramTier;
  minVramGb: number;
  supportsVoiceClone: boolean;
  runtimeType: "cloud_free_optional" | "local_cpu" | "local_gpu";
  defaultPort: number;
  summary: string;
  repoUrl: string;
  recommended: boolean;
}

export interface QqHardwareRecommendationReport {
  probedAt: number;
  platform: NodeJS.Platform;
  systemMemoryGb: number;
  gpus: GpuHardwareInfo[];
  bestVramGb: number;
  tier: HardwareVramTier;
  tierLabel: string;
  tierSummary: string;
  ffmpegAvailable: boolean;
  pythonAvailable: boolean;
  recommendations: TtsModelRecommendation[];
}

export function classifyVramTier(vramGb: number): HardwareVramTier {
  if (!Number.isFinite(vramGb) || vramGb < 3.5) return "0gb_cpu";
  if (vramGb < 7.5) return "4_6gb";
  if (vramGb < 15.0) return "8_12gb";
  return "16gb_plus";
}

export function buildTtsRecommendationsForTier(tier: HardwareVramTier): {
  tierLabel: string;
  tierSummary: string;
  recommendations: TtsModelRecommendation[];
} {
  const all: TtsModelRecommendation[] = [
    {
      id: "kokoro-82m-zh",
      name: "Kokoro-82M-v1.1-zh / Piper / Edge-TTS（零显存 CPU 极速档）",
      tier: "0gb_cpu",
      minVramGb: 0,
      supportsVoiceClone: false,
      runtimeType: "local_cpu",
      defaultPort: 5050,
      summary:
        "Apache-2.0 82M 轻量榜首：无需独显即可在 CPU 亚秒级合成自然中英文语音；亦可选 Piper 或轻量 Edge-TTS 本地封装，零显存占用。",
      repoUrl: "https://github.com/hexgrad/kokoro",
      recommended: tier === "0gb_cpu",
    },
    {
      id: "cosyvoice3-qwen3-0.6b",
      name: "Fun-CosyVoice3-0.5B / Qwen3-TTS-0.6B / Breeze-TTS-2.cpp（4–6 GB 入门克隆档）",
      tier: "4_6gb",
      minVramGb: 4,
      supportsVoiceClone: true,
      runtimeType: "local_gpu",
      defaultPort: 8080,
      summary:
        "4–6 GB 显存轻量克隆 SOTA：Apache-2.0 协议的 Fun-CosyVoice3-0.5B（18+ 方言/双向流式）与 Qwen3-TTS-0.6B（3 秒克隆/低延迟），亦可部署 Breeze-TTS-2.cpp 量化版。",
      repoUrl: "https://github.com/FunAudioLLM/CosyVoice",
      recommended: tier === "4_6gb",
    },
    {
      id: "breeze-tts-2-qwen3-1.7b",
      name: "Breeze TTS 2 / Qwen3-TTS-1.7B / Fun-CosyVoice3 / VoxCPM2（8–12 GB 甜点全能档）",
      tier: "8_12gb",
      minVramGb: 8,
      supportsVoiceClone: true,
      runtimeType: "local_gpu",
      defaultPort: 9880,
      summary:
        "8–12 GB 显存高表现力 SOTA：Breeze TTS 2（约 7.7 GiB，中英双语 + 音色设计/导演控制 + [笑]/[叹气]）与 Apache-2.0 的 Qwen3-TTS-1.7B（~100ms 首包）/ VoxCPM2（2B）。",
      repoUrl: "https://github.com/breezeblue-ai/breeze-tts",
      recommended: tier === "8_12gb",
    },
    {
      id: "breeze-tts-2-fish-s2-pro",
      name: "Breeze TTS 2 (--fast-all) / Fish Audio S2-Pro (2.5) / Qwen3-TTS-1.7B / IndexTTS-2（16 GB+ 旗舰档）",
      tier: "16gb_plus",
      minVramGb: 16,
      supportsVoiceClone: true,
      runtimeType: "local_gpu",
      defaultPort: 9880,
      summary:
        "16 GB+ 显存开源榜首旗舰：Breeze TTS 2 高速模式（~14.4 GiB，极低延迟实时流式与自然语言导演控制）与 Fish Audio S2-Pro（4.4B 双自回归 / 80+ 语种 / [laugh][whispers] 韵律），另可选 Apache-2.0 商用友好之 Qwen3-TTS-1.7B 与 IndexTTS-2。",
      repoUrl: "https://github.com/breezeblue-ai/breeze-tts",
      recommended: tier === "16gb_plus",
    },
  ];

  const meta: Record<HardwareVramTier, { label: string; summary: string }> = {
    "0gb_cpu": {
      label: "零显存 / CPU 档（< 4 GB VRAM）",
      summary: "推荐 Kokoro-82M-v1.1-zh（Apache-2.0）、Piper 或轻量 Edge-TTS，不挤占本地开发内存。",
    },
    "4_6gb": {
      label: "入门独显档（4–6 GB VRAM）",
      summary:
        "推荐 Fun-CosyVoice3-0.5B、Qwen3-TTS-0.6B（均 Apache-2.0）或 Breeze-TTS-2.cpp 量化版。",
    },
    "8_12gb": {
      label: "主流甜点档（8–12 GB VRAM）",
      summary:
        "推荐 Breeze TTS 2（~7.7 GiB）、Qwen3-TTS-1.7B（Apache-2.0）、Fun-CosyVoice3 或 VoxCPM2。",
    },
    "16gb_plus": {
      label: "旗舰大显存档（16 GB+ VRAM）",
      summary:
        "推荐 Breeze TTS 2 (--fast-all)、Fish Audio S2-Pro (2.5)、Qwen3-TTS-1.7B 或 IndexTTS-2，支持电影级情感与精细韵律控制。",
    },
  };

  return {
    tierLabel: meta[tier].label,
    tierSummary: meta[tier].summary,
    recommendations: all,
  };
}

/**
 * Decodes raw Windows registry `REG_BINARY` UTF-16LE byte arrays accidentally stringified by
 * PowerShell (e.g. `"73 0 110 0 116 0 101 0 108 0 ... 0 0"` -> `"Intel..."`) and strips NUL/control chars.
 */
export function sanitizeGpuAdapterName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  const tokens = trimmed.split(/[\s,]+/).filter(Boolean);
  if (tokens.length >= 8 && tokens.every((t) => /^\d{1,3}$/.test(t))) {
    const bytes = tokens.map((t) => Number.parseInt(t, 10));
    if (bytes.every((b) => b >= 0 && b <= 255)) {
      let oddCount = 0;
      let oddZeroCount = 0;
      for (let i = 1; i < bytes.length; i += 2) {
        oddCount += 1;
        if (bytes[i] === 0) oddZeroCount += 1;
      }
      const looksUtf16Le = bytes.length % 2 === 0 && oddCount > 0 && oddZeroCount / oddCount >= 0.6;
      const decoded = Buffer.from(bytes)
        .toString(looksUtf16Le ? "utf16le" : "utf8")
        .replace(/\u0000+/g, "")
        .replace(/[\x00-\x1f\x7f]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      if (decoded.length >= 3) {
        return decoded;
      }
    }
  }

  return trimmed
    .replace(/\u0000+/g, "")
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const VIRTUAL_DISPLAY_PATTERN =
  /virtual\s*display|gameviewer|parsec\s+virtual|iddsample|spacedesk|microsoft\s+basic\s+display|remote\s+desktop|luminoncore|citrix\s+indirect|oray|sunshine\s+virtual|moonlight\s+virtual/i;

export function isVirtualDisplayAdapter(name: string): boolean {
  return VIRTUAL_DISPLAY_PATTERN.test(name);
}

/**
 * Sanitizes, deduplicates, filters out 0 MB virtual display adapters (when real GPUs exist),
 * and sorts probed GPUs descending by VRAM so flagship discrete GPUs always appear first.
 */
export function normalizeProbedGpus(gpus: readonly GpuHardwareInfo[]): GpuHardwareInfo[] {
  const dedup = new Map<string, GpuHardwareInfo>();
  for (const rawGpu of gpus) {
    const cleanName = sanitizeGpuAdapterName(rawGpu.name);
    if (!cleanName) continue;
    const normalized: GpuHardwareInfo = {
      ...rawGpu,
      name: cleanName,
      vendor: detectVendor(cleanName),
      vramMb: Number.isFinite(rawGpu.vramMb) ? Math.max(0, Math.round(rawGpu.vramMb)) : 0,
    };
    const key = cleanName.toLowerCase();
    const existing = dedup.get(key);
    if (
      !existing ||
      normalized.vramMb > existing.vramMb ||
      (normalized.vramMb === existing.vramMb &&
        normalized.source === "nvidia-smi" &&
        existing.source !== "nvidia-smi")
    ) {
      dedup.set(key, normalized);
    }
  }

  const all = Array.from(dedup.values());
  const nonVirtual = all.filter((g) => !(g.vramMb === 0 && isVirtualDisplayAdapter(g.name)));
  const selected = nonVirtual.length > 0 ? nonVirtual : all;

  return selected.sort((a, b) => {
    if (b.vramMb !== a.vramMb) return b.vramMb - a.vramMb;
    if (a.source === "nvidia-smi" && b.source !== "nvidia-smi") return -1;
    if (b.source === "nvidia-smi" && a.source !== "nvidia-smi") return 1;
    return a.name.localeCompare(b.name);
  });
}

function detectVendor(name: string): GpuHardwareInfo["vendor"] {
  const lower = name.toLowerCase();
  if (
    lower.includes("nvidia") ||
    lower.includes("geforce") ||
    lower.includes("rtx") ||
    lower.includes("quadro")
  ) {
    return "nvidia";
  }
  if (lower.includes("amd") || lower.includes("radeon")) return "amd";
  if (
    lower.includes("intel") ||
    lower.includes("arc") ||
    lower.includes("uhd") ||
    lower.includes("iris")
  ) {
    return "intel";
  }
  if (lower.includes("apple")) return "apple";
  return "unknown";
}

async function probeNvidiaSmi(): Promise<GpuHardwareInfo[]> {
  try {
    const { stdout } = await execFileAsync(
      "nvidia-smi",
      ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
      { timeout: 3_000, windowsHide: true },
    );
    const gpus: GpuHardwareInfo[] = [];
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split(",");
      if (parts.length < 2) continue;
      const name = parts.slice(0, -1).join(",").trim();
      const vramMb = Number.parseFloat(parts[parts.length - 1]!.trim());
      if (name && Number.isFinite(vramMb) && vramMb > 0) {
        gpus.push({
          name,
          vendor: "nvidia",
          vramMb: Math.round(vramMb),
          source: "nvidia-smi",
        });
      }
    }
    return gpus;
  } catch {
    return [];
  }
}

/**
 * Reads 64-bit `HardwareInformation.qwMemorySize` from Windows Display Class registry keys
 * to avoid the classic 4 GB 32-bit uint cap in WMI `Win32_VideoController.AdapterRAM`.
 */
async function probeWindowsRegistryGpus(): Promise<GpuHardwareInfo[]> {
  if (process.platform !== "win32") return [];
  const psScript = [
    "$items = @()",
    "$root = 'HKLM:\\SYSTEM\\ControlSet001\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}'",
    "Get-ChildItem -Path $root -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -match '^\\d{4}$' } | ForEach-Object {",
    "  $p = Get-ItemProperty -Path $_.PSPath -ErrorAction SilentlyContinue",
    "  $rawName = $p.'HardwareInformation.AdapterString'",
    "  if ($rawName -is [byte[]]) { $name = [System.Text.Encoding]::Unicode.GetString($rawName).Trim([char]0) } elseif ($rawName) { $name = [string]$rawName } else { $name = '' }",
    "  if (-not $name -and $p.DriverDesc) { $name = [string]$p.DriverDesc }",
    "  $qw = $p.'HardwareInformation.qwMemorySize'",
    "  $mb = 0",
    "  if ($qw -is [int64] -or $qw -is [uint64] -or $qw -is [int32]) { $mb = [math]::Round([double]$qw / 1MB) }",
    "  if ($name) { $items += [pscustomobject]@{ name = $name.Trim(); vramMb = [int]$mb } }",
    "}",
    "$items | ConvertTo-Json -Compress",
  ].join("; ");

  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      { timeout: 4_000, windowsHide: true },
    );
    const trimmed = stdout.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed) as unknown;
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const gpus: GpuHardwareInfo[] = [];
    for (const item of list) {
      if (typeof item !== "object" || item === null) continue;
      const obj = item as Record<string, unknown>;
      const rawName = typeof obj["name"] === "string" ? obj["name"] : "";
      const name = sanitizeGpuAdapterName(rawName);
      const vramMb = typeof obj["vramMb"] === "number" ? Math.max(0, Math.round(obj["vramMb"])) : 0;
      if (!name) continue;
      gpus.push({
        name,
        vendor: detectVendor(name),
        vramMb,
        source: "windows-registry",
      });
    }
    return gpus;
  } catch {
    return [];
  }
}

function probeLinuxSysfsGpus(): GpuHardwareInfo[] {
  if (process.platform !== "linux") return [];
  const drmDir = "/sys/class/drm";
  if (!existsSync(drmDir)) return [];
  const gpus: GpuHardwareInfo[] = [];
  try {
    for (const entry of readdirSync(drmDir)) {
      if (!/^card\d+$/.test(entry)) continue;
      const vramPath = `${drmDir}/${entry}/device/mem_info_vram_total`;
      if (!existsSync(vramPath)) continue;
      const bytes = Number.parseInt(readFileSync(vramPath, "utf8").trim(), 10);
      if (Number.isFinite(bytes) && bytes > 0) {
        gpus.push({
          name: `Linux DRM ${entry}`,
          vendor: "amd",
          vramMb: Math.round(bytes / (1024 * 1024)),
          source: "linux-sysfs",
        });
      }
    }
  } catch {
    // Best-effort.
  }
  return gpus;
}

async function checkBinaryExists(cmd: string, args: string[]): Promise<boolean> {
  try {
    await execFileAsync(cmd, args, { timeout: 2_500, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Probes local GPU VRAM, ffmpeg, and python availability with zero external dependencies
 * so Prismux can give accurate, optional TTS recommendations without bundling heavy models.
 */
export async function probeHardwareForQqTts(): Promise<QqHardwareRecommendationReport> {
  const systemMemoryGb = Math.round((totalmem() / (1024 * 1024 * 1024)) * 10) / 10;

  const [nvidiaGpus, ffmpegAvailable, pythonAvailable] = await Promise.all([
    probeNvidiaSmi(),
    checkBinaryExists("ffmpeg", ["-version"]),
    checkBinaryExists(process.platform === "win32" ? "python" : "python3", ["--version"]),
  ]);

  let gpus: GpuHardwareInfo[] = [...nvidiaGpus];
  if (process.platform === "win32") {
    const regGpus = await probeWindowsRegistryGpus();
    gpus.push(...regGpus);
  } else if (process.platform === "darwin" && process.arch === "arm64") {
    // Apple Silicon unified memory: ~70% usable for ML workloads
    gpus.push({
      name: "Apple Silicon Unified GPU",
      vendor: "apple",
      vramMb: Math.round(systemMemoryGb * 0.7 * 1024),
      source: "macos-unified",
    });
  } else if (process.platform === "linux" && gpus.length === 0) {
    gpus = probeLinuxSysfsGpus();
  }

  gpus = normalizeProbedGpus(gpus);

  const maxVramMb = gpus.reduce((max, g) => Math.max(max, g.vramMb), 0);
  const bestVramGb = Math.round((maxVramMb / 1024) * 10) / 10;
  const tier = classifyVramTier(bestVramGb);
  const { tierLabel, tierSummary, recommendations } = buildTtsRecommendationsForTier(tier);

  return {
    probedAt: Date.now(),
    platform: process.platform,
    systemMemoryGb,
    gpus,
    bestVramGb,
    tier,
    tierLabel,
    tierSummary,
    ffmpegAvailable,
    pythonAvailable,
    recommendations,
  };
}

/**
 * Safely tests a user-configured local TTS endpoint (strictly restricted to loopback hosts
 * so this endpoint can never be abused as an SSRF proxy).
 */
export async function testLocalTtsEndpoint(
  endpointUrl: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: boolean; status?: number; latencyMs: number; message: string }> {
  const startedAt = Date.now();
  let parsed: URL;
  try {
    parsed = new URL(endpointUrl.trim());
  } catch {
    return { ok: false, latencyMs: 0, message: "无效的 TTS 服务 URL。" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, latencyMs: 0, message: "仅支持 http:// 或 https:// 本地 TTS 端点。" };
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
    return {
      ok: false,
      latencyMs: 0,
      message: "安全限制：仅允许探测本机回环地址（127.0.0.1 / localhost / ::1）的 TTS 服务。",
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4_000);
  if (typeof timer.unref === "function") timer.unref();

  try {
    const res = await fetchFn(parsed.toString(), { method: "GET", signal: controller.signal });
    const latencyMs = Math.max(0, Date.now() - startedAt);
    return {
      ok: res.status < 500,
      status: res.status,
      latencyMs,
      message:
        res.status < 500
          ? `本机 TTS 端点已响应（HTTP ${res.status}，${latencyMs} ms）。`
          : `本机 TTS 端点返回服务端错误（HTTP ${res.status}）。`,
    };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    return {
      ok: false,
      latencyMs,
      message: `无法连接本机 TTS 端点：${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}
