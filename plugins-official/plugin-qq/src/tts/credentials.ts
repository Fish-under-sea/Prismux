import type { PluginCredentialsHandle } from "@prismux/protocol";

import type { QqTtsProviderMode } from "./types.js";

export const QQ_TTS_CREDENTIAL_KEYS: Readonly<
  Record<Exclude<QqTtsProviderMode, "disabled">, string>
> = {
  fish_audio_free: "qq.tts.fish_audio.api_key",
  generic_api: "qq.tts.generic_api.api_key",
  local: "qq.tts.local.api_key",
};

export interface QqTtsCredentialsStatus {
  readonly fishAudioConfigured: boolean;
  readonly genericApiConfigured: boolean;
  readonly localConfigured: boolean;
  readonly fishAudioMasked?: string;
  readonly genericApiMasked?: string;
  readonly localMasked?: string;
}

export function maskTtsSecret(secret: string | null | undefined): string | undefined {
  const trimmed = secret?.trim() ?? "";
  if (!trimmed) return undefined;
  if (trimmed.length <= 8) {
    return `${trimmed.slice(0, 2)}****`;
  }
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`;
}

export async function saveQqTtsApiKey(
  credentials: PluginCredentialsHandle | undefined,
  mode: Exclude<QqTtsProviderMode, "disabled">,
  apiKey: string,
): Promise<boolean> {
  if (!credentials) return false;
  const trimmed = apiKey.trim();
  const keyName = QQ_TTS_CREDENTIAL_KEYS[mode];
  if (!trimmed) {
    await credentials.delete(keyName);
    return true;
  }
  await credentials.set(keyName, trimmed);
  return true;
}

export async function readQqTtsApiKey(
  credentials: PluginCredentialsHandle | undefined,
  mode: Exclude<QqTtsProviderMode, "disabled">,
): Promise<string | null> {
  if (!credentials) return null;
  const raw = await credentials.get(QQ_TTS_CREDENTIAL_KEYS[mode]);
  const trimmed = raw?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

export async function deleteQqTtsApiKey(
  credentials: PluginCredentialsHandle | undefined,
  mode: Exclude<QqTtsProviderMode, "disabled">,
): Promise<void> {
  if (!credentials) return;
  await credentials.delete(QQ_TTS_CREDENTIAL_KEYS[mode]);
}

export async function inspectQqTtsCredentials(
  credentials: PluginCredentialsHandle | undefined,
): Promise<QqTtsCredentialsStatus> {
  const [fish, generic, local] = await Promise.all([
    readQqTtsApiKey(credentials, "fish_audio_free").catch(() => null),
    readQqTtsApiKey(credentials, "generic_api").catch(() => null),
    readQqTtsApiKey(credentials, "local").catch(() => null),
  ]);
  const fishAudioMasked = maskTtsSecret(fish);
  const genericApiMasked = maskTtsSecret(generic);
  const localMasked = maskTtsSecret(local);
  return {
    fishAudioConfigured: fish !== null,
    genericApiConfigured: generic !== null,
    localConfigured: local !== null,
    ...(fishAudioMasked ? { fishAudioMasked } : {}),
    ...(genericApiMasked ? { genericApiMasked } : {}),
    ...(localMasked ? { localMasked } : {}),
  };
}
