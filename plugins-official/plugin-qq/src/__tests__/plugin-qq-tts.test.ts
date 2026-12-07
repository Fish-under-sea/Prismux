import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { PluginContext, PluginCredentialsHandle } from "@prismux/protocol";

import {
  applyWithOptions,
  DEFAULT_QQ_TTS_CONFIG,
  FISH_AUDIO_FREE_MODEL,
  FISH_AUDIO_HOT_VOICE_PRESETS,
  getActiveTtsAudioFormat,
  inferAudioExtensionFromBuffer,
  isOneBotRecordConverterMissingError,
  manifest,
  OneBotWsBridge,
  detectInboundVoiceTriggerIntent,
  extractSpeechText,
  inspectQqTtsCredentials,
  migrateLegacyTtsConfig,
  normalizeQqTtsConfig,
  readQqTtsApiKey,
  saveQqTtsApiKey,
  deleteQqTtsApiKey,
  searchFishAudioVoices,
  shouldSynthesizeQqVoice,
  synthesizeQqSpeech,
  testQqTtsConfiguration,
  validateTtsEndpointUrl,
  withTtsAudioFormat,
} from "../index.js";

function createMemoryCredentials(): PluginCredentialsHandle {
  const store = new Map<string, string>();
  return {
    async get(key: string): Promise<string | null> {
      return store.get(key) ?? null;
    },
    async set(key: string, value: string): Promise<void> {
      store.set(key, value);
    },
    async delete(key: string): Promise<void> {
      store.delete(key);
    },
  };
}

test("TTS config defaults to disabled, migrates legacy loopback fields, and hard-locks Fish Audio free model", () => {
  assert.equal(DEFAULT_QQ_TTS_CONFIG.mode, "disabled");
  assert.equal(DEFAULT_QQ_TTS_CONFIG.fishAudio.model, "s3-pro-free");
  assert.equal(DEFAULT_QQ_TTS_CONFIG.fishAudio.format, "wav");
  assert.equal(DEFAULT_QQ_TTS_CONFIG.genericApi.format, "wav");
  assert.equal(DEFAULT_QQ_TTS_CONFIG.local.format, "wav");
  assert.equal(FISH_AUDIO_FREE_MODEL, "s3-pro-free");
  assert.equal(
    inferAudioExtensionFromBuffer(Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt ", "binary")),
    ".wav",
  );
  assert.equal(inferAudioExtensionFromBuffer(Buffer.from("\x02#!SILK_V3abc", "binary")), ".silk");
  assert.equal(inferAudioExtensionFromBuffer(Buffer.from("OggS\x00\x02", "binary")), ".ogg");
  assert.equal(inferAudioExtensionFromBuffer(Buffer.from("ID3\x03\x00", "binary")), ".mp3");
  assert.equal(isOneBotRecordConverterMissingError("NERONET_RECORD_CONVERTER_MISSING"), true);
  assert.equal(isOneBotRecordConverterMissingError("missing ffmpeg binary"), true);
  assert.equal(isOneBotRecordConverterMissingError("network timeout"), false);
  const wavOverridden = withTtsAudioFormat(
    normalizeQqTtsConfig({ mode: "fish_audio_free", fishAudio: { format: "mp3" } }),
    "wav",
  );
  assert.equal(getActiveTtsAudioFormat(wavOverridden), "wav");
  assert.ok(FISH_AUDIO_HOT_VOICE_PRESETS.some((preset) => preset.query === "曼波"));
  assert.ok(FISH_AUDIO_HOT_VOICE_PRESETS.some((preset) => preset.query === "影视解说"));

  const migrated = migrateLegacyTtsConfig({
    optionalTtsEnabled: true,
    optionalTtsEndpoint: "http://127.0.0.1:9880",
    optionalTtsVoice: "breeze-zh",
  });
  assert.equal(migrated.mode, "local");
  assert.equal(migrated.local.endpointUrl, "http://127.0.0.1:9880");
  assert.equal(migrated.local.voice, "breeze-zh");

  // Attempting to tamper Fish Audio model to paid "s3-pro" is forcibly locked back to "s3-pro-free".
  const tampered = normalizeQqTtsConfig({
    mode: "fish_audio_free",
    fishAudio: {
      model: "s3-pro" as unknown as "s3-pro-free",
      referenceId: " 933563129e564b19a115bedd57b7406a ",
      voiceLabel: "曼波",
      format: "mp3",
    },
    trigger: {
      maxChars: 9999,
      cooldownMs: -100,
    },
  });
  assert.equal(tampered.fishAudio.model, "s3-pro-free");
  assert.equal(tampered.fishAudio.referenceId, "933563129e564b19a115bedd57b7406a");
  assert.equal(tampered.trigger.maxChars, 800);
  assert.equal(tampered.trigger.cooldownMs, 0);
});

test("SSRF & protocol security guard differentiates local loopback vs cloud generic endpoints", () => {
  assert.equal(validateTtsEndpointUrl("local", "http://127.0.0.1:9880/v1/audio/speech").ok, true);
  assert.equal(
    validateTtsEndpointUrl("local", "http://169.254.169.254/latest/meta-data").ok,
    false,
  );
  assert.equal(validateTtsEndpointUrl("local", "https://api.openai.com/v1/audio/speech").ok, false);

  const cloudMeta = validateTtsEndpointUrl(
    "generic_api",
    "http://169.254.169.254/latest/meta-data",
  );
  assert.equal(cloudMeta.ok, false);
  const gcpMeta = validateTtsEndpointUrl(
    "generic_api",
    "http://metadata.google.internal/computeMetadata/v1/",
  );
  assert.equal(gcpMeta.ok, false);
  const validCloud = validateTtsEndpointUrl("generic_api", "https://api.openai.com/v1");
  assert.equal(validCloud.ok, true);
  const badScheme = validateTtsEndpointUrl("generic_api", "file:///etc/passwd");
  assert.equal(badScheme.ok, false);
});

test("Fish Audio s3-pro-free synthesis enforces free model header, reference_id, and returns base64 audio", async () => {
  let capturedUrl = "";
  let capturedHeaders: Record<string, string> = {};
  let capturedBody: Record<string, unknown> = {};
  const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10]);

  const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(url);
    capturedHeaders = Object.fromEntries(new Headers(init?.headers).entries());
    capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    return new Response(fakeMp3, {
      status: 200,
      headers: { "content-type": "audio/mpeg" },
    });
  }) as typeof fetch;

  const config = normalizeQqTtsConfig({
    mode: "fish_audio_free",
    fishAudio: {
      model: "s3-pro-free",
      referenceId: "voice-manbo-123",
      voiceLabel: "曼波",
      format: "mp3",
    },
  });

  const res = await synthesizeQqSpeech({
    text: "主人好呀！**今天也要开心哦** https://example.com [STICKER:happy]",
    config,
    apiKey: "fish_secret_key_xyz",
    fetchFn: mockFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(capturedUrl, "https://api.fish.audio/v1/tts");
  assert.equal(capturedHeaders["authorization"], "Bearer fish_secret_key_xyz");
  assert.equal(capturedHeaders["model"], "s3-pro-free");
  assert.equal(capturedBody["reference_id"], "voice-manbo-123");
  assert.equal(capturedBody["format"], "mp3");
  assert.equal(capturedBody["text"], "主人好呀！今天也要开心哦");
  assert.equal(res.modelUsed, "s3-pro-free");
  assert.equal(res.audioBase64, fakeMp3.toString("base64"));
  assert.equal(res.mimeType, "audio/mpeg");

  // Issue #30: upstream `audio/opus` with OggS container normalizes to `audio/ogg` for Chromium `<audio>`.
  const fakeOggOpus = Buffer.from("OggS\x00\x02\x00\x00OpusHead", "binary");
  const opusRes = await synthesizeQqSpeech({
    text: "测试 Opus 浏览器试听 MIME 归一化",
    config: normalizeQqTtsConfig({
      mode: "fish_audio_free",
      fishAudio: { format: "opus" },
    }),
    apiKey: "fish_secret_key_xyz",
    fetchFn: (async () =>
      new Response(fakeOggOpus, {
        status: 200,
        headers: { "content-type": "audio/opus" },
      })) as typeof fetch,
  });
  assert.equal(opusRes.ok, true);
  assert.equal(opusRes.mimeType, "audio/ogg");
});

test("Generic OpenAI-compatible TTS auto-appends /v1/audio/speech and gracefully fails on JSON errors", async () => {
  let capturedUrl = "";
  let capturedBody: Record<string, unknown> = {};
  const fakeWav = Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt ", "binary");

  const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(url);
    capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    return new Response(fakeWav, {
      status: 200,
      headers: { "content-type": "audio/wav" },
    });
  }) as typeof fetch;

  const config = normalizeQqTtsConfig({
    mode: "generic_api",
    genericApi: {
      protocol: "openai_speech",
      endpointUrl: "https://tts.example.com/v1",
      model: "tts-1",
      voice: "alloy",
      format: "wav",
      speed: 1.15,
    },
  });

  const res = await synthesizeQqSpeech({
    text: "测试云端通用协议语音合成",
    config,
    apiKey: "sk-test-key",
    fetchFn: mockFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(capturedUrl, "https://tts.example.com/v1/audio/speech");
  assert.equal(capturedBody["model"], "tts-1");
  assert.equal(capturedBody["voice"], "alloy");
  assert.equal(capturedBody["response_format"], "wav");
  assert.equal(capturedBody["speed"], 1.15);

  // Error response degrades cleanly without throwing.
  const errRes = await synthesizeQqSpeech({
    text: "测试失败降级",
    config,
    apiKey: "sk-test-key",
    fetchFn: (async () =>
      new Response(JSON.stringify({ error: "quota exceeded" }), {
        status: 429,
        headers: { "content-type": "application/json" },
      })) as typeof fetch,
  });
  assert.equal(errRes.ok, false);
  assert.match(errRes.error ?? "", /429/);
});

test("Fish Audio online voice search queries /model and normalizes voice items", async () => {
  let capturedUrl = "";
  const mockFetch = (async (url: string | URL | Request) => {
    capturedUrl = String(url);
    return new Response(
      JSON.stringify({
        items: [
          {
            _id: "manbo-001",
            title: "曼波",
            description: "魔性可爱热门音色",
            task_count: 128900,
            languages: ["zh"],
            author: { nickname: "Community" },
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  const res = await searchFishAudioVoices({
    query: "曼波",
    apiKey: "fish_key_123",
    fetchFn: mockFetch,
  });

  assert.equal(res.ok, true);
  assert.match(capturedUrl, /^https:\/\/api\.fish\.audio\/model\?/);
  assert.match(capturedUrl, /title=%E6%9B%BC%E6%B3%A2/);
  assert.equal(res.voices.length, 1);
  assert.equal(res.voices[0]?.id, "manbo-001");
  assert.equal(res.voices[0]?.title, "曼波");
  assert.equal(res.voices[0]?.taskCount, 128900);
});

test("Hybrid trigger policy, speech text cleaning, and credential isolation work end-to-end", async () => {
  // Inbound intent detection
  assert.equal(detectInboundVoiceTriggerIntent("请用语音回复我一下", false)?.reason, "command");
  assert.equal(detectInboundVoiceTriggerIntent("/voice 讲个笑话", false)?.reason, "command");
  assert.equal(detectInboundVoiceTriggerIntent("普通文字消息", true)?.reason, "incoming_voice");
  assert.equal(detectInboundVoiceTriggerIntent("普通文字消息", false), null);

  // Speech cleaning strips markdown, code fences, URLs, and control tokens
  const cleaned = extractSpeechText(
    "### 标题\n看这个 `code`：\n```ts\nconst x = 1;\n```\n详情见 https://prismux.dev [STICKER:cute] 喵呜～",
  );
  assert.equal(cleaned.includes("https://"), false);
  assert.equal(cleaned.includes("const x"), false);
  assert.equal(cleaned.includes("STICKER"), false);
  assert.match(cleaned, /喵呜/);

  const enabledConfig = normalizeQqTtsConfig({
    mode: "fish_audio_free",
    trigger: {
      enableCommandTrigger: true,
      replyToIncomingVoice: true,
      autoVoiceForAllReplies: false,
      alsoSendText: true,
      maxChars: 100,
      cooldownMs: 5_000,
    },
  });

  // Disabled mode never triggers
  assert.equal(
    shouldSynthesizeQqVoice({
      config: DEFAULT_QQ_TTS_CONFIG,
      replyText: "你好呀",
      pendingIntentReason: "command",
      nowMs: 10_000,
    }).shouldSpeak,
    false,
  );
  // Explicit command triggers even when autoVoiceForAllReplies is false
  assert.equal(
    shouldSynthesizeQqVoice({
      config: enabledConfig,
      replyText: "主人晚上好呀～",
      pendingIntentReason: "command",
      nowMs: 10_000,
    }).shouldSpeak,
    true,
  );
  // Approval prompts never trigger TTS
  assert.equal(
    shouldSynthesizeQqVoice({
      config: normalizeQqTtsConfig({
        mode: "fish_audio_free",
        trigger: { autoVoiceForAllReplies: true },
      }),
      replyText: "【区区 · 权限审批请求 #A101】请回复批准",
      nowMs: 10_000,
    }).shouldSpeak,
    false,
  );
  // Cooldown blocks auto voice back-to-back
  assert.equal(
    shouldSynthesizeQqVoice({
      config: normalizeQqTtsConfig({
        mode: "fish_audio_free",
        trigger: { autoVoiceForAllReplies: true, cooldownMs: 5_000 },
      }),
      replyText: "第二条消息",
      lastVoiceSentAtMs: 8_000,
      nowMs: 10_000,
    }).shouldSpeak,
    false,
  );

  // Encrypted credential isolation
  const creds = createMemoryCredentials();
  await saveQqTtsApiKey(creds, "fish_audio_free", "fish_1234567890abcdef");
  assert.equal(await readQqTtsApiKey(creds, "fish_audio_free"), "fish_1234567890abcdef");
  const status = await inspectQqTtsCredentials(creds);
  assert.equal(status.fishAudioConfigured, true);
  assert.equal(status.genericApiConfigured, false);
  assert.ok(status.fishAudioMasked && !status.fishAudioMasked.includes("1234567890"));
  await deleteQqTtsApiKey(creds, "fish_audio_free");
  assert.equal(await readQqTtsApiKey(creds, "fish_audio_free"), null);

  // Test endpoint helper validates disabled/missing key cleanly
  const missingKeyTest = await testQqTtsConfiguration({
    config: enabledConfig,
    apiKey: null,
  });
  assert.equal(missingKeyTest.ok, false);
  assert.match(missingKeyTest.message, /API 密钥|API Key/i);
});

async function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

test("QqPluginRuntime TTS routes isolate API keys from JSON disk file and deliver OneBot record segments", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "prismux-qq-tts-rt-"));
  const port = await allocateFreePort();
  const credentials = createMemoryCredentials();
  const routes = new Map<string, (body?: unknown) => Promise<unknown> | unknown>();
  const capturedActions: Array<Record<string, unknown>> = [];

  let failNextTts = false;
  const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x22]);

  const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const urlStr = String(url);
    if (urlStr.startsWith("https://api.fish.audio/model")) {
      return new Response(
        JSON.stringify({
          items: [
            {
              _id: "voice-manbo-999",
              title: "曼波",
              description: "测试曼波音色",
              task_count: 99999,
              languages: ["zh"],
              author: { nickname: "FishTest" },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (urlStr === "https://api.fish.audio/v1/tts") {
      const hdrs = new Headers(init?.headers);
      assert.equal(hdrs.get("model"), "s3-pro-free");
      if (failNextTts) {
        return new Response(JSON.stringify({ message: "upstream unavailable" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(fakeMp3, {
        status: 200,
        headers: { "content-type": "audio/mpeg" },
      });
    }
    throw new Error(`Unexpected URL in mockFetch: ${urlStr}`);
  }) as typeof fetch;

  const server = new OneBotWsBridge(
    {
      mode: "reverse-ws",
      wsUrl: `ws://127.0.0.1:${port}/onebot/v11/ws`,
      ownerQqId: "10086",
      authorizedGroups: ["555666"],
      implementation: "neronet",
    },
    {
      onRawFrame: (frame) => {
        const obj = frame as Record<string, unknown>;
        if (typeof obj["action"] === "string") {
          capturedActions.push(obj);
          if (typeof obj["echo"] === "string") {
            server.sendAction({ status: "ok", retcode: 0, data: {}, echo: obj["echo"] } as never);
          }
        }
      },
    },
  );
  await server.connect();

  const ctx: PluginContext = {
    manifest,
    realm: "daemon",
    distribution: "managed",
    dataDir,
    credentials,
    logger: {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
    effect: () => undefined,
    registerRoute: (method, path, handler) => {
      routes.set(
        `${method.toUpperCase()} ${path}`,
        handler as (body?: unknown) => Promise<unknown>,
      );
    },
  };

  const runtime = applyWithOptions(ctx, {
    pluginDataDir: dataDir,
    autoAdoptRunning: false,
    ttsFetchFn: mockFetch,
    initialConfig: {
      mode: "forward-ws",
      wsUrl: `ws://127.0.0.1:${port}/onebot/v11/ws`,
      ownerQqId: "10086",
      authorizedGroups: ["555666"],
      implementation: "neronet",
    },
  });

  try {
    await runtime.connectTransport();

    // 1. Update TTS config + secret via route; ensure JSON on disk has ZERO plaintext key!
    const saveHandler = routes.get("POST /plugins/qq/tts/config");
    assert.ok(saveHandler);
    const saved = (await saveHandler({
      tts: {
        mode: "fish_audio_free",
        fishAudio: {
          model: "s3-pro" as unknown as "s3-pro-free",
          referenceId: "voice-manbo-999",
          voiceLabel: "曼波",
          format: "mp3",
        },
        trigger: {
          enableCommandTrigger: true,
          replyToIncomingVoice: true,
          autoVoiceForAllReplies: false,
          alsoSendText: true,
          maxChars: 200,
          cooldownMs: 0,
        },
      },
      apiKey: "fish_super_secret_token_987654",
      apiKeyMode: "fish_audio_free",
    })) as {
      ok: boolean;
      tts: { fishAudio: { model: string } };
      credentials: { fishAudioConfigured: boolean };
    };

    assert.equal(saved.ok, true);
    assert.equal(saved.tts.fishAudio.model, "s3-pro-free");
    assert.equal(saved.credentials.fishAudioConfigured, true);

    const diskJson = readFileSync(join(dataDir, "group-governance.json"), "utf8");
    assert.equal(diskJson.includes("fish_super_secret_token_987654"), false);

    // 2. Search & Preview routes work using stored encrypted key
    const searchHandler = routes.get("POST /plugins/qq/tts/voices/search");
    assert.ok(searchHandler);
    const searchRes = (await searchHandler({ query: "曼波" })) as {
      ok: boolean;
      voices: Array<{ id: string }>;
    };
    assert.equal(searchRes.ok, true);
    assert.equal(searchRes.voices[0]?.id, "voice-manbo-999");

    const previewHandler = routes.get("POST /plugins/qq/tts/preview");
    assert.ok(previewHandler);
    const previewRes = (await previewHandler({ text: "试听一下曼波音色呀！" })) as {
      ok: boolean;
      audioBase64?: string;
      modelUsed?: string;
    };
    assert.equal(previewRes.ok, true);
    assert.equal(previewRes.modelUsed, "s3-pro-free");
    assert.equal(previewRes.audioBase64, fakeMp3.toString("base64"));

    // 3. Inbound `/voice` intent survives an intermediate approval prompt and sends text + OneBot `record` segment!
    await runtime.handleInboundMessage({
      messageType: "private",
      userId: "10086",
      rawMessage: "/voice 帮我汇报一下进度",
    });

    capturedActions.length = 0;
    const approvalRes = await runtime.sendPrivateToOwner(
      "【区区 · 权限审批请求 #A101】\n请回复批准",
      { immediate: true },
    );
    assert.equal(approvalRes.ok, true);
    await waitUntil(() => capturedActions.length >= 1);
    // Approval prompt must NOT emit any record voice segment
    assert.equal(
      capturedActions.some(
        (a) =>
          Array.isArray((a["params"] as Record<string, unknown> | undefined)?.["message"]) &&
          ((a["params"] as Record<string, unknown>)["message"] as Array<{ type?: string }>).some(
            (s) => s.type === "record",
          ),
      ),
      false,
    );

    capturedActions.length = 0;
    const finalRes = await runtime.sendPrivateToOwner("主人，所有构建已经顺利通过啦！", {
      immediate: true,
    });
    assert.equal(finalRes.ok, true);
    await waitUntil(() => capturedActions.length >= 2);
    const hasRecordSeg = capturedActions.some((a) => {
      const msg = (a["params"] as Record<string, unknown> | undefined)?.["message"];
      return (
        Array.isArray(msg) &&
        msg.some(
          (seg) =>
            (seg as { type?: string; data?: { file?: string } }).type === "record" &&
            (seg as { data?: { file?: string } }).data?.file ===
              `base64://${fakeMp3.toString("base64")}`,
        )
      );
    });
    assert.equal(hasRecordSeg, true);

    // 4. Group chat incoming voice segment + `alsoSendText: false` sends voice-only `record` segment!
    await runtime.updateTtsConfig({
      tts: { trigger: { alsoSendText: false } },
    });
    await runtime.handleInboundMessage({
      messageType: "group",
      groupId: "555666",
      userId: "20001",
      rawMessage: "[CQ:record,file=abc.amr]",
      segments: [{ type: "record", data: { file: "abc.amr" } }],
    });
    capturedActions.length = 0;
    const grpRes = await runtime.sendGroupMessage("555666", "收到群友的语音啦，喵呜～");
    assert.equal(grpRes.ok, true);
    await waitUntil(() => capturedActions.length >= 1);
    const groupMsgs = capturedActions.filter((a) => a["action"] === "send_group_msg");
    assert.equal(groupMsgs.length, 1);
    const firstGrpParams = groupMsgs[0]?.["params"] as Record<string, unknown> | undefined;
    const firstGrpMsg = firstGrpParams?.["message"];
    assert.ok(Array.isArray(firstGrpMsg));
    assert.equal((firstGrpMsg[0] as { type?: string }).type, "record");

    // 5. Upstream TTS HTTP 500 silently falls back to plain text even when `alsoSendText: false`!
    failNextTts = true;
    await runtime.handleInboundMessage({
      messageType: "private",
      userId: "10086",
      rawMessage: "发语音给我说说",
    });
    capturedActions.length = 0;
    const fallbackRes = await runtime.sendPrivateToOwner("即使语音超时也能正常收到文字！", {
      immediate: true,
    });
    assert.equal(fallbackRes.ok, true);
    await waitUntil(() => capturedActions.length >= 1);
    const privMsgs = capturedActions.filter((a) => a["action"] === "send_private_msg");
    assert.equal(privMsgs.length, 1);
    const firstPrivParams = privMsgs[0]?.["params"] as Record<string, unknown> | undefined;
    assert.equal(String(firstPrivParams?.["message"]), "即使语音超时也能正常收到文字！");
  } finally {
    await runtime.dispose();
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("QQ TTS auto-falls back to WAV on NERONET_RECORD_CONVERTER_MISSING, recovers plain text on failure, retries temp file on base64 rejection, logs attachment fallback, and supports /tts/send-test", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "prismux-qq-tts-voice-fix-"));
  const port = await allocateFreePort();
  const credentials = createMemoryCredentials();
  const routes = new Map<string, (body?: unknown) => Promise<unknown> | unknown>();
  const capturedActions: Array<Record<string, unknown>> = [];
  const requestedFormats: string[] = [];

  const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x22]);
  const fakeWav = Buffer.from(
    "RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00data\x04\x00\x00\x00",
    "binary",
  );

  const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const urlStr = String(url);
    if (urlStr === "https://api.fish.audio/v1/tts") {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { format?: string };
      const fmt = parsed.format ?? "wav";
      requestedFormats.push(fmt);
      if (fmt === "wav") {
        return new Response(fakeWav, {
          status: 200,
          headers: { "content-type": "audio/wav" },
        });
      }
      return new Response(fakeMp3, {
        status: 200,
        headers: { "content-type": "audio/mpeg" },
      });
    }
    throw new Error(`Unexpected URL in mockFetch: ${urlStr}`);
  }) as typeof fetch;

  type RecordResponderMode = "reject_mp3_accept_wav" | "reject_all_record" | "require_temp_file";
  let responderMode: RecordResponderMode = "reject_mp3_accept_wav";

  const server = new OneBotWsBridge(
    {
      mode: "reverse-ws",
      wsUrl: `ws://127.0.0.1:${port}/onebot/v11/ws`,
      ownerQqId: "10086",
      authorizedGroups: ["555666"],
      implementation: "neronet",
    },
    {
      onRawFrame: (frame) => {
        const obj = frame as Record<string, unknown>;
        const action = typeof obj["action"] === "string" ? obj["action"] : "";
        if (!action) return;
        capturedActions.push(obj);
        const echo = typeof obj["echo"] === "string" ? obj["echo"] : undefined;
        if (!echo) return;

        const params = (obj["params"] as Record<string, unknown> | undefined) ?? {};
        const message = params["message"];
        const recordSeg = Array.isArray(message)
          ? (message.find((s) => (s as { type?: string })?.type === "record") as
              | { data?: { file?: string } }
              | undefined)
          : undefined;

        if (recordSeg) {
          const fileVal = String(recordSeg.data?.file ?? "");
          if (responderMode === "reject_all_record") {
            server.sendAction({
              status: "failed",
              retcode: 100,
              wording: "NERONET_RECORD_CONVERTER_MISSING: ffmpeg required",
              echo,
            } as never);
            return;
          }
          if (responderMode === "require_temp_file") {
            if (fileVal.startsWith("base64://")) {
              server.sendAction({
                status: "failed",
                retcode: 1200,
                wording: "record segment requires file extension",
                echo,
              } as never);
              return;
            }
            server.sendAction({
              status: "ok",
              retcode: 0,
              data: { message_id: 9002 },
              echo,
            } as never);
            return;
          }
          // reject_mp3_accept_wav: reject non-WAV base64 payloads just like NeroNet without ffmpeg
          if (fileVal === `base64://${fakeMp3.toString("base64")}`) {
            server.sendAction({
              status: "failed",
              retcode: 100,
              wording: "NERONET_RECORD_CONVERTER_MISSING: ffmpeg not found for mp3",
              echo,
            } as never);
            return;
          }
          server.sendAction({
            status: "ok",
            retcode: 0,
            data: { message_id: 7788 },
            echo,
          } as never);
          return;
        }

        server.sendAction({ status: "ok", retcode: 0, data: { message_id: 1001 }, echo } as never);
      },
    },
  );
  await server.connect();

  const ctx: PluginContext = {
    manifest,
    realm: "daemon",
    distribution: "managed",
    dataDir,
    credentials,
    logger: {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
    effect: () => undefined,
    registerRoute: (method, path, handler) => {
      routes.set(
        `${method.toUpperCase()} ${path}`,
        handler as (body?: unknown) => Promise<unknown>,
      );
    },
  };

  const runtime = applyWithOptions(ctx, {
    pluginDataDir: dataDir,
    autoAdoptRunning: false,
    ttsFetchFn: mockFetch,
    initialConfig: {
      mode: "forward-ws",
      wsUrl: `ws://127.0.0.1:${port}/onebot/v11/ws`,
      ownerQqId: "10086",
      authorizedGroups: ["555666"],
      implementation: "neronet",
    },
  });

  try {
    await runtime.connectTransport();

    // Configure legacy MP3 setting + alsoSendText: false to prove automatic WAV fallback
    await runtime.updateTtsConfig({
      tts: {
        mode: "fish_audio_free",
        fishAudio: {
          model: "s3-pro-free",
          referenceId: "voice-manbo-999",
          voiceLabel: "曼波",
          format: "mp3",
        },
        trigger: {
          enableCommandTrigger: true,
          replyToIncomingVoice: true,
          autoVoiceForAllReplies: false,
          alsoSendText: false,
          maxChars: 240,
          cooldownMs: 0,
        },
      },
      apiKey: "fish_key_voice_test",
      apiKeyMode: "fish_audio_free",
    });

    // 1. NeroNet rejects MP3 with NERONET_RECORD_CONVERTER_MISSING -> auto re-synthesizes WAV and delivers voice bubble!
    requestedFormats.length = 0;
    capturedActions.length = 0;
    await runtime.handleInboundMessage({
      messageType: "private",
      userId: "10086",
      rawMessage: "/voice 汇报一下今天的状态",
    });
    const autoWavRes = await runtime.sendPrivateToOwner("主人，一切运转正常！", {
      immediate: true,
    });
    assert.equal(autoWavRes.ok, true);
    assert.deepEqual(requestedFormats, ["mp3", "wav"]);
    const wavRecordSent = capturedActions.some((a) => {
      const msg = (a["params"] as Record<string, unknown> | undefined)?.["message"];
      return (
        Array.isArray(msg) &&
        msg.some(
          (seg) =>
            (seg as { type?: string; data?: { file?: string } }).type === "record" &&
            (seg as { data?: { file?: string } }).data?.file ===
              `base64://${fakeWav.toString("base64")}`,
        )
      );
    });
    assert.equal(wavRecordSent, true);
    assert.ok(
      runtime.getLogs().some((entry) => entry.message.includes("自动 WAV 兜底")),
      "Expected log entry noting automatic WAV fallback",
    );

    // 2. When record fails permanently AND alsoSendText is false, suppressed plain text MUST be delivered so reply is never lost!
    responderMode = "reject_all_record";
    capturedActions.length = 0;
    await runtime.handleInboundMessage({
      messageType: "private",
      userId: "10086",
      rawMessage: "/voice 再测试一次失败补发",
    });
    const textRecoveryRes = await runtime.sendPrivateToOwner("语音拒收时绝不能丢消息！", {
      immediate: true,
    });
    assert.equal(textRecoveryRes.ok, true);
    await waitUntil(() =>
      capturedActions.some(
        (a) =>
          a["action"] === "send_private_msg" &&
          String((a["params"] as Record<string, unknown> | undefined)?.["message"]) ===
            "语音拒收时绝不能丢消息！",
      ),
    );

    // 3. When OneBot backend rejects extensionless base64:// (non-converter error), falls back to .wav temp file!
    responderMode = "require_temp_file";
    await runtime.updateTtsConfig({
      tts: { fishAudio: { format: "wav" } },
    });
    capturedActions.length = 0;
    const sendTestHandler = routes.get("POST /plugins/qq/tts/send-test");
    assert.ok(sendTestHandler);
    const sendTestRes = (await sendTestHandler({
      text: "实测发送一条真正的 QQ 语音条",
    })) as {
      ok: boolean;
      messageId?: string;
      deliveryMethod?: string;
      formatUsed?: string;
    };
    assert.equal(sendTestRes.ok, true);
    assert.equal(sendTestRes.messageId, "9002");
    assert.equal(sendTestRes.deliveryMethod, "temp_file");
    assert.equal(sendTestRes.formatUsed, "wav");
    const tempFileRecord = capturedActions.find((a) => {
      const msg = (a["params"] as Record<string, unknown> | undefined)?.["message"];
      return (
        Array.isArray(msg) &&
        msg.some(
          (seg) =>
            (seg as { type?: string; data?: { file?: string } }).type === "record" &&
            String((seg as { data?: { file?: string } }).data?.file ?? "").endsWith(".wav"),
        )
      );
    });
    assert.ok(tempFileRecord, "Expected second record attempt with .wav temp file path");

    // 4. Send-test route with draftConfig mp3 triggers automatic WAV fallback and reports usedWavFallback: true
    responderMode = "reject_mp3_accept_wav";
    const draftFallbackTest = (await sendTestHandler({
      text: "测试 MP3 草稿自动切 WAV",
      draftConfig: {
        mode: "fish_audio_free",
        fishAudio: { format: "mp3" },
      },
    })) as {
      ok: boolean;
      usedWavFallback?: boolean;
      formatUsed?: string;
      messageId?: string;
    };
    assert.equal(draftFallbackTest.ok, true);
    assert.equal(draftFallbackTest.usedWavFallback, true);
    assert.equal(draftFallbackTest.formatUsed, "wav");
    assert.equal(draftFallbackTest.messageId, "7788");

    // 5. Attachment audio path (`<<<ATTACH:clip.mp3>>>`) falls back to file upload WITH explicit warning log when record fails!
    responderMode = "reject_all_record";
    const mp3AttachmentPath = join(dataDir, "clip.mp3");
    writeFileSync(mp3AttachmentPath, fakeMp3);
    capturedActions.length = 0;
    const attachRes = await runtime.sendPrivateToOwner("请查收音频附件", {
      immediate: true,
      attachments: [{ path: mp3AttachmentPath, name: "clip.mp3" }],
    });
    assert.equal(attachRes.ok, true);
    assert.ok(
      capturedActions.some((a) => a["action"] === "upload_private_file"),
      "Expected fallback upload_private_file after record rejection",
    );
    assert.ok(
      runtime
        .getLogs()
        .some(
          (entry) =>
            entry.level === "warn" &&
            entry.message.includes("clip.mp3") &&
            entry.message.includes("NERONET_RECORD_CONVERTER_MISSING") &&
            entry.message.includes("降级为普通文件上传"),
        ),
      "Expected explicit warn log describing NERONET_RECORD_CONVERTER_MISSING and file fallback",
    );
  } finally {
    await runtime.dispose();
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Issue #32: Chinese punctuation before /voice, natural voice phrases, owner group voice bucket isolation, explicit voice override, audio-attachment dedup, and group-governance.json hot-reload", async () => {
  // 1. Trigger regex coverage for Chinese punctuation & natural owner phrasing
  for (const sample of [
    "小悠，/voice 大家好",
    "@小悠，/voice 测试一下！",
    "[CQ:at,qq=99999]/voice 打个招呼",
    "小悠，语音打个招呼",
    "语音说一句早安",
    "语音来一段自我介绍",
    "语音聊两句吧",
    "语音回我一下",
    "给我来段语音",
    "发个语音听听",
  ]) {
    const intent = detectInboundVoiceTriggerIntent(sample, false, 10_000);
    assert.equal(intent?.reason, "command", `Expected voice trigger for: ${sample}`);
  }

  const dataDir = mkdtempSync(join(tmpdir(), "prismux-qq-issue32-"));
  const port = await allocateFreePort();
  const credentials = createMemoryCredentials();
  const capturedActions: Array<Record<string, unknown>> = [];
  const requestedTexts: string[] = [];
  const requestedFormats: string[] = [];
  const fakeWav = Buffer.from(
    "RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00data\x04\x00\x00\x00",
    "binary",
  );
  const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x22]);

  const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) === "https://api.fish.audio/v1/tts") {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { text?: string; format?: string };
      requestedTexts.push(parsed.text ?? "");
      requestedFormats.push(parsed.format ?? "wav");
      return new Response(parsed.format === "mp3" ? fakeMp3 : fakeWav, {
        status: 200,
        headers: { "content-type": parsed.format === "mp3" ? "audio/mpeg" : "audio/wav" },
      });
    }
    throw new Error(`Unexpected URL: ${String(url)}`);
  }) as typeof fetch;

  const server = new OneBotWsBridge(
    {
      mode: "reverse-ws",
      wsUrl: `ws://127.0.0.1:${port}/onebot/v11/ws`,
      ownerQqId: "10086",
      authorizedGroups: ["555666"],
      implementation: "neronet",
    },
    {
      onRawFrame: (frame) => {
        const obj = frame as Record<string, unknown>;
        if (typeof obj["action"] !== "string") return;
        capturedActions.push(obj);
        const echo = typeof obj["echo"] === "string" ? obj["echo"] : undefined;
        if (echo) {
          server.sendAction({
            status: "ok",
            retcode: 0,
            data: { message_id: 3201 },
            echo,
          } as never);
        }
      },
    },
  );
  await server.connect();

  const ctx: PluginContext = {
    manifest,
    realm: "daemon",
    distribution: "managed",
    dataDir,
    credentials,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    effect: () => undefined,
  };

  const runtime = applyWithOptions(ctx, {
    pluginDataDir: dataDir,
    autoAdoptRunning: false,
    ttsFetchFn: mockFetch,
    initialConfig: {
      mode: "forward-ws",
      wsUrl: `ws://127.0.0.1:${port}/onebot/v11/ws`,
      ownerQqId: "10086",
      authorizedGroups: ["555666"],
      implementation: "neronet",
    },
  });

  try {
    await runtime.connectTransport();
    await runtime.updateTtsConfig({
      tts: {
        mode: "fish_audio_free",
        fishAudio: {
          model: "s3-pro-free",
          referenceId: "ref-issue32",
          voiceLabel: "小悠",
          format: "wav",
        },
        trigger: {
          enableCommandTrigger: true,
          replyToIncomingVoice: true,
          autoVoiceForAllReplies: false,
          alsoSendText: true,
          maxChars: 240,
          cooldownMs: 0,
        },
      },
      apiKey: "fish_key_issue32",
      apiKeyMode: "fish_audio_free",
    });

    // 2. Owner group voice intent (`grp:555666:owner`) MUST NOT be stolen by a non-owner peer reply during async Chief turn!
    await runtime.handleInboundMessage({
      messageType: "group",
      groupId: "555666",
      userId: "10086",
      rawMessage: "小悠，/voice 大家好！",
    });
    capturedActions.length = 0;
    requestedTexts.length = 0;

    // Non-owner peer gets a normal text reply in the same group while owner's Chief turn is running
    const peerReply = await runtime.sendGroupMessage("555666", "群友你好呀～", {
      ownerAuthorized: false,
    });
    assert.equal(peerReply.ok, true);
    assert.equal(
      requestedTexts.length,
      0,
      "Non-owner group reply must NOT steal owner voice intent",
    );

    // Owner's async Chief reply finally lands with `ownerAuthorized: true` -> still synthesizes voice!
    const ownerGroupReply = await runtime.sendGroupMessage("555666", "大家好呀，我是小悠！", {
      ownerAuthorized: true,
    });
    assert.equal(ownerGroupReply.ok, true);
    assert.equal(requestedTexts.length, 1);
    assert.equal(requestedTexts[0], "大家好呀，我是小悠！");

    // 3. Explicit MCP `voice: true` + `voiceText` uses user's configured QQ plugin TTS directly
    requestedTexts.length = 0;
    const explicitRes = await runtime.sendGroupMessage("555666", "展示文字卡片内容", {
      ownerAuthorized: true,
      voice: true,
      voiceText: "主人好呀，这是通过配置好的统一语音通道发出的语音！",
    });
    assert.equal(explicitRes.ok, true);
    assert.equal(requestedTexts.length, 1);
    assert.equal(requestedTexts[0], "主人好呀，这是通过配置好的统一语音通道发出的语音！");

    // 4. Existing audio attachment skips duplicate automatic TTS synthesis (no double voice bubbles)
    const audioPath = join(dataDir, "voice-note.wav");
    writeFileSync(audioPath, fakeWav);
    await runtime.handleInboundMessage({
      messageType: "private",
      userId: "10086",
      rawMessage: "/voice 听一下这段",
    });
    requestedTexts.length = 0;
    const attachVoiceRes = await runtime.sendPrivateToOwner("附上音频啦", {
      immediate: true,
      attachments: [{ path: audioPath, name: "voice-note.wav", kind: "audio" }],
    });
    assert.equal(attachVoiceRes.ok, true);
    assert.equal(
      requestedTexts.length,
      0,
      "Auto TTS must be skipped when outbound already carries an audio attachment",
    );

    // 5. External modification of `group-governance.json` hot-reloads on next delivery without restart
    const govPath = join(dataDir, "group-governance.json");
    const currentGov = JSON.parse(readFileSync(govPath, "utf8")) as Record<string, unknown>;
    const ttsObj = (currentGov["tts"] ?? {}) as Record<string, unknown>;
    const fishObj = (ttsObj["fishAudio"] ?? {}) as Record<string, unknown>;
    fishObj["format"] = "mp3";
    ttsObj["fishAudio"] = fishObj;
    currentGov["tts"] = ttsObj;
    // Ensure mtime advances cleanly across filesystems with coarse timestamp resolution
    await new Promise((r) => setTimeout(r, 25));
    writeFileSync(govPath, JSON.stringify(currentGov, null, 2), "utf8");

    requestedFormats.length = 0;
    const hotReloadRes = await runtime.sendPrivateToOwner("热重载格式测试", {
      immediate: true,
      voice: true,
    });
    assert.equal(hotReloadRes.ok, true);
    assert.equal(requestedFormats[0], "mp3");
  } finally {
    await runtime.dispose();
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
