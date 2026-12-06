import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { PluginContext, PluginCredentialsHandle } from "@prismux/protocol";

import {
  applyWithOptions,
  DEFAULT_QQ_TTS_CONFIG,
  FISH_AUDIO_FREE_MODEL,
  FISH_AUDIO_HOT_VOICE_PRESETS,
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
  assert.equal(FISH_AUDIO_FREE_MODEL, "s3-pro-free");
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
