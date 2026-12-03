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
      id: "edge-tts",
      name: "Edge-TTS / Kokoro-82M / Piper（零显存轻量化）",
      tier: "0gb_cpu",
      minVramGb: 0,
      supportsVoiceClone: false,
      runtimeType: "local_cpu",
      defaultPort: 5050,
      summary: "无需独立显卡，CPU 秒级合成自然中文语音，适合轻薄本或不想占用显存的主人。",
      repoUrl: "https://github.com/hexgrad/kokoro",
      recommended: tier === "0gb_cpu"
    },
    {
      id: "fish-speech-s1-mini",
      name: "Fish Speech S1-mini / CosyVoice2-0.5B（4–6 GB 入门克隆）",
      tier: "4_6gb",
      minVramGb: 4,
      supportsVoiceClone: true,
      runtimeType: "local_gpu",
      defaultPort: 8080,
      summary: "4–6 GB 显存即可运行零样本音色克隆，支持自然停顿与情绪语调。",
      repoUrl: "https://github.com/fishaudio/fish-speech",
      recommended: tier === "4_6gb"
    },
    {
      id: "gpt-sovits-v2",
      name: "GPT-SoVITS v2/v3 · CosyVoice2-0.5B · F5-TTS（8–12 GB 甜点档）",
      tier: "8_12gb",
      minVramGb: 8,
      supportsVoiceClone: true,
      runtimeType: "local_gpu",
      defaultPort: 9880,
      summary: "8–12 GB 显存黄金平衡档：极高中文拟人度、支持二次元角色音色微调与低延迟流式输出。",
      repoUrl: "https://github.com/RVC-Boss/GPT-SoVITS",
      recommended: tier === "8_12gb"
    },
    {
      id: "indextts2-fish15",
      name: "Fish Speech 1.5 / IndexTTS-2 / GPT-SoVITS v4（16 GB+ 旗舰档）",
      tier: "16gb_plus",
      minVramGb: 16,
      supportsVoiceClone: true,
      runtimeType: "local_gpu",
      defaultPort: 9880,
      summary: "16 GB 及以上显存旗舰体验：电影级情绪表达、笑声/叹气拟声词与高并发低延迟。",
      repoUrl: "https://github.com/index-tts/index-tts",
      recommended: tier === "16gb_plus"
    }
  ];

  const meta: Record<HardwareVramTier, { label: string; summary: string }> = {
    "0gb_cpu": {
      label: "零显存 / CPU 档（< 4 GB VRAM）",
      summary: "推荐免显存轻量引擎（Kokoro-82M / Piper / Edge-TTS），不挤占本地开发内存。"
    },
    "4_6gb": {
      label: "入门独显档（4–6 GB VRAM）",
      summary: "推荐 Fish Speech S1-mini 或 CosyVoice2-0.5B 量化版，兼顾音色克隆与显存余量。"
    },
    "8_12gb": {
      label: "主流甜点档（8–12 GB VRAM）",
      summary: "推荐 GPT-SoVITS v2/v3、CosyVoice2-0.5B 或 F5-TTS，中文拟人表现极佳。"
    },
    "16gb_plus": {
      label: "旗舰大显存档（16 GB+ VRAM）",
      summary: "推荐 Fish Speech 1.5、IndexTTS-2 或 GPT-SoVITS v4，可开启情绪与精细韵律控制。"
    }
  };

  return {
    tierLabel: meta[tier].label,
    tierSummary: meta[tier].summary,
    recommendations: all
  };
}

function detectVendor(name: string): GpuHardwareInfo["vendor"] {
  const lower = name.toLowerCase();
  if (lower.includes("nvidia") || lower.includes("geforce") || lower.includes("rtx") || lower.includes("quadro")) {
    return "nvidia";
  }
  if (lower.includes("amd") || lower.includes("radeon")) return "amd";
  if (lower.includes("intel") || lower.includes("arc") || lower.includes("uhd") || lower.includes("iris")) {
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
      { timeout: 3_000, windowsHide: true }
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
          source: "nvidia-smi"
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
    "  $name = $p.'HardwareInformation.AdapterString'",
    "  if (-not $name) { $name = $p.DriverDesc }",
    "  $qw = $p.'HardwareInformation.qwMemorySize'",
    "  $mb = 0",
    "  if ($qw -is [int64] -or $qw -is [uint64] -or $qw -is [int32]) { $mb = [math]::Round([double]$qw / 1MB) }",
    "  if ($name) { $items += [pscustomobject]@{ name = [string]$name; vramMb = [int]$mb } }",
    "}",
    "$items | ConvertTo-Json -Compress"
  ].join("; ");

  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      { timeout: 4_000, windowsHide: true }
    );
    const trimmed = stdout.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed) as unknown;
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const gpus: GpuHardwareInfo[] = [];
    for (const item of list) {
      if (typeof item !== "object" || item === null) continue;
      const obj = item as Record<string, unknown>;
      const name = typeof obj["name"] === "string" ? obj["name"].trim() : "";
      const vramMb = typeof obj["vramMb"] === "number" ? Math.max(0, Math.round(obj["vramMb"])) : 0;
      if (!name) continue;
      gpus.push({
        name,
        vendor: detectVendor(name),
        vramMb,
        source: "windows-registry"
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
          source: "linux-sysfs"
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
    checkBinaryExists(process.platform === "win32" ? "python" : "python3", ["--version"])
  ]);

  let gpus: GpuHardwareInfo[] = [...nvidiaGpus];
  if (process.platform === "win32") {
    const regGpus = await probeWindowsRegistryGpus();
    for (const g of regGpus) {
      if (!gpus.some((n) => n.name.toLowerCase() === g.name.toLowerCase())) {
        gpus.push(g);
      }
    }
  } else if (process.platform === "darwin" && process.arch === "arm64") {
    // Apple Silicon unified memory: ~70% usable for ML workloads
    gpus.push({
      name: "Apple Silicon Unified GPU",
      vendor: "apple",
      vramMb: Math.round(systemMemoryGb * 0.7 * 1024),
      source: "macos-unified"
    });
  } else if (process.platform === "linux" && gpus.length === 0) {
    gpus = probeLinuxSysfsGpus();
  }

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
    recommendations
  };
}

/**
 * Safely tests a user-configured local TTS endpoint (strictly restricted to loopback hosts
 * so this endpoint can never be abused as an SSRF proxy).
 */
export async function testLocalTtsEndpoint(
  endpointUrl: string,
  fetchFn: typeof fetch = fetch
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
      message: "安全限制：仅允许探测本机回环地址（127.0.0.1 / localhost / ::1）的 TTS 服务。"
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
          : `本机 TTS 端点返回服务端错误（HTTP ${res.status}）。`
    };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    return {
      ok: false,
      latencyMs,
      message: `无法连接本机 TTS 端点：${err instanceof Error ? err.message : String(err)}`
    };
  } finally {
    clearTimeout(timer);
  }
}
