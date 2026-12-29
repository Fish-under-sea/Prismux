import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { PluginCredentialsHandle } from "@prismux/protocol";
import { isForbiddenProtoKey, isSafePluginId } from "./runtime/hookIsolation.js";

/** Legacy OpenSSL ChaCha20-Poly1305 envelope magic. */
const CREDENTIAL_MAGIC_V1 = Buffer.from("PRXC01", "ascii");
/** Cross-runtime AES-256-GCM envelope magic (supported by both OpenSSL Node and Electron BoringSSL). */
const CREDENTIAL_MAGIC_V2 = Buffer.from("PRXC02", "ascii");
const CREDENTIAL_HKDF_INFO = "prismux-plugin-cred-v1";
const CREDENTIAL_KEY_BYTES = 32;
const CREDENTIAL_IV_BYTES = 12;
const CREDENTIAL_AUTH_TAG_BYTES = 16;
const CREDENTIAL_CIPHER_V1 = "chacha20-poly1305" as const;
const CREDENTIAL_CIPHER_V2 = "aes-256-gcm" as const;

let chacha20SupportedCache: boolean | null = null;
function isChaCha20Supported(): boolean {
  if (chacha20SupportedCache === null) {
    chacha20SupportedCache = NodeCrypto.getCiphers().includes(CREDENTIAL_CIPHER_V1);
  }
  return chacha20SupportedCache;
}

export interface PluginCredentialStore {
  /** Resolves an isolated `0600` encrypted credential handle for a single plugin ID. */
  openForPlugin(pluginId: string): PluginCredentialsHandle;
}

export interface EncryptedPluginCredentialStoreOptions {
  dataDir: string;
  masterKey: string | Uint8Array;
}

export class PluginCredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PluginCredentialError";
  }
}

export function validateCredentialPluginId(pluginId: string): string {
  if (typeof pluginId !== "string" || pluginId.length === 0) {
    throw new PluginCredentialError("Plugin ID must be a non-empty string.");
  }
  if (!isSafePluginId(pluginId)) {
    throw new PluginCredentialError(
      `Invalid or unsafe plugin ID for credential storage: "${pluginId}".`,
    );
  }
  return pluginId;
}

function validateCredentialKey(key: string): string {
  if (typeof key !== "string" || key.length === 0) {
    throw new PluginCredentialError("Credential key must be a non-empty string.");
  }
  if (key.length > 256 || key.includes("\0") || isForbiddenProtoKey(key)) {
    throw new PluginCredentialError(`Invalid or forbidden credential key: "${key}".`);
  }
  return key;
}

function toNullProtoStringMap(record: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  for (const [key, val] of Object.entries(record)) {
    if (!isForbiddenProtoKey(key)) {
      out[key] = val;
    }
  }
  return out;
}

function isPlainStringRecord(value: unknown): value is Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  for (const val of Object.values(value)) {
    if (typeof val !== "string") {
      return false;
    }
  }
  return true;
}

/**
 * Isolated per-plugin encrypted credential store:
 * `<dataDir>/credentials/<plugin-id>.enc` (`0600`), HKDF-SHA256 per-plugin key,
 * and ChaCha20-Poly1305 (12B IV + 16B authTag).
 */
export class EncryptedPluginCredentialStore implements PluginCredentialStore {
  private readonly credentialsDir: string;
  private readonly masterKey: Buffer;
  private readonly pluginQueues = new Map<string, Promise<unknown>>();

  constructor(options: EncryptedPluginCredentialStoreOptions) {
    if (typeof options.dataDir !== "string" || options.dataDir.trim().length === 0) {
      throw new PluginCredentialError("dataDir must be a non-empty string.");
    }
    const keyBuf =
      typeof options.masterKey === "string"
        ? Buffer.from(options.masterKey, "utf8")
        : Buffer.from(options.masterKey);
    if (keyBuf.byteLength === 0) {
      throw new PluginCredentialError("masterKey must not be empty.");
    }

    this.credentialsDir = NodePath.resolve(options.dataDir, "credentials");
    this.masterKey = keyBuf;
  }

  getCredentialsDir(): string {
    return this.credentialsDir;
  }

  getCredentialFilePath(pluginId: string): string {
    const safeId = validateCredentialPluginId(pluginId);
    const resolved = NodePath.resolve(this.credentialsDir, `${safeId}.enc`);
    if (
      NodePath.dirname(resolved) !== this.credentialsDir ||
      NodePath.basename(resolved) !== `${safeId}.enc`
    ) {
      throw new PluginCredentialError(
        `Credential file path escaped credentials directory for "${pluginId}".`,
      );
    }
    return resolved;
  }

  openForPlugin(pluginId: string): PluginCredentialsHandle {
    const safeId = validateCredentialPluginId(pluginId);
    const filePath = this.getCredentialFilePath(safeId);

    const handle: PluginCredentialsHandle = {
      get: (key: string): Promise<string | null> => {
        let safeKey: string;
        try {
          safeKey = validateCredentialKey(key);
        } catch (error) {
          return Promise.reject(error);
        }
        return this.enqueue(safeId, () => {
          const map = this.readPluginMap(safeId, filePath);
          return Object.prototype.hasOwnProperty.call(map, safeKey) ? (map[safeKey] ?? null) : null;
        });
      },

      set: (key: string, value: string): Promise<void> => {
        let safeKey: string;
        try {
          safeKey = validateCredentialKey(key);
        } catch (error) {
          return Promise.reject(error);
        }
        if (typeof value !== "string") {
          return Promise.reject(new PluginCredentialError("Credential value must be a string."));
        }
        return this.enqueue(safeId, () => {
          const map = this.readPluginMap(safeId, filePath);
          map[safeKey] = value;
          this.writePluginMap(safeId, filePath, map);
        });
      },

      delete: (key: string): Promise<void> => {
        let safeKey: string;
        try {
          safeKey = validateCredentialKey(key);
        } catch (error) {
          return Promise.reject(error);
        }
        return this.enqueue(safeId, () => {
          if (!NodeFS.existsSync(filePath)) {
            return;
          }
          const map = this.readPluginMap(safeId, filePath);
          if (!Object.prototype.hasOwnProperty.call(map, safeKey)) {
            return;
          }
          delete map[safeKey];
          this.writePluginMap(safeId, filePath, map);
        });
      },
    };

    return Object.freeze(handle);
  }

  /**
   * Decrypts an explicit raw `.enc` buffer using the key and AAD bound solely to `pluginId`.
   */
  decryptRawForPlugin(pluginId: string, rawBytes: Uint8Array): Record<string, string> {
    const safeId = validateCredentialPluginId(pluginId);
    const buf = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);

    const minBytes =
      CREDENTIAL_MAGIC_V2.byteLength + CREDENTIAL_IV_BYTES + CREDENTIAL_AUTH_TAG_BYTES;
    if (buf.byteLength < minBytes) {
      throw new PluginCredentialError(
        `Corrupted credential blob for "${safeId}": payload too short.`,
      );
    }

    const magic = buf.subarray(0, CREDENTIAL_MAGIC_V2.byteLength);
    let cipherAlgorithm: typeof CREDENTIAL_CIPHER_V1 | typeof CREDENTIAL_CIPHER_V2;
    if (magic.equals(CREDENTIAL_MAGIC_V2)) {
      cipherAlgorithm = CREDENTIAL_CIPHER_V2;
    } else if (magic.equals(CREDENTIAL_MAGIC_V1)) {
      if (!isChaCha20Supported()) {
        throw new PluginCredentialError(
          `Legacy ChaCha20 credential blob for "${safeId}" cannot be decrypted in this Electron/BoringSSL runtime without re-saving credentials.`,
        );
      }
      cipherAlgorithm = CREDENTIAL_CIPHER_V1;
    } else {
      throw new PluginCredentialError(
        `Corrupted credential blob for "${safeId}": invalid magic header.`,
      );
    }

    const ivStart = CREDENTIAL_MAGIC_V2.byteLength;
    const tagStart = ivStart + CREDENTIAL_IV_BYTES;
    const ciphertextStart = tagStart + CREDENTIAL_AUTH_TAG_BYTES;

    const iv = buf.subarray(ivStart, tagStart);
    const authTag = buf.subarray(tagStart, ciphertextStart);
    const ciphertext = buf.subarray(ciphertextStart);

    const pluginKey = this.derivePluginKey(safeId);
    try {
      const aad = Buffer.from(`${CREDENTIAL_HKDF_INFO}:${safeId}`, "utf8");
      let plaintext: string;
      if (cipherAlgorithm === CREDENTIAL_CIPHER_V1) {
        const decipher = NodeCrypto.createDecipheriv(CREDENTIAL_CIPHER_V1, pluginKey, iv, {
          authTagLength: CREDENTIAL_AUTH_TAG_BYTES,
        });
        decipher.setAAD(aad, { plaintextLength: ciphertext.byteLength });
        decipher.setAuthTag(authTag);
        plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
      } else {
        const decipher = NodeCrypto.createDecipheriv(CREDENTIAL_CIPHER_V2, pluginKey, iv, {
          authTagLength: CREDENTIAL_AUTH_TAG_BYTES,
        });
        decipher.setAAD(aad);
        decipher.setAuthTag(authTag);
        plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
      }

      const parsed: unknown = JSON.parse(plaintext);
      if (!isPlainStringRecord(parsed)) {
        throw new PluginCredentialError(
          `Decrypted credential payload for "${safeId}" is not a string map.`,
        );
      }
      return toNullProtoStringMap(parsed);
    } catch (error) {
      if (error instanceof PluginCredentialError) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new PluginCredentialError(
        `Failed to decrypt credentials for plugin "${safeId}": ${message}`,
      );
    } finally {
      pluginKey.fill(0);
    }
  }

  private derivePluginKey(pluginId: string): Buffer {
    const derived = NodeCrypto.hkdfSync(
      "sha256",
      this.masterKey,
      pluginId,
      CREDENTIAL_HKDF_INFO,
      CREDENTIAL_KEY_BYTES,
    );
    return Buffer.from(derived);
  }

  private encryptMapForPlugin(pluginId: string, map: Record<string, string>): Buffer {
    const pluginKey = this.derivePluginKey(pluginId);
    try {
      const iv = NodeCrypto.randomBytes(CREDENTIAL_IV_BYTES);
      const plaintext = Buffer.from(JSON.stringify(map), "utf8");
      const aad = Buffer.from(`${CREDENTIAL_HKDF_INFO}:${pluginId}`, "utf8");
      const cipher = NodeCrypto.createCipheriv(CREDENTIAL_CIPHER_V2, pluginKey, iv, {
        authTagLength: CREDENTIAL_AUTH_TAG_BYTES,
      });
      cipher.setAAD(aad);

      const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const authTag = cipher.getAuthTag();

      return Buffer.concat([CREDENTIAL_MAGIC_V2, iv, authTag, ciphertext]);
    } finally {
      pluginKey.fill(0);
    }
  }

  private assertNoSymlinkPath(targetPath: string, expectDirectory: boolean): void {
    const stat = NodeFS.lstatSync(targetPath, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isSymbolicLink()) {
      throw new PluginCredentialError(`Credential storage refuses symlink path: "${targetPath}".`);
    }
    if (expectDirectory) {
      if (!stat.isDirectory()) {
        throw new PluginCredentialError(
          `Credential storage directory path is not a regular directory: "${targetPath}".`,
        );
      }
    } else if (!stat.isFile() || stat.nlink > 1) {
      throw new PluginCredentialError(
        `Credential file must be a standalone regular file: "${targetPath}".`,
      );
    }
  }

  private readPluginMap(pluginId: string, filePath: string): Record<string, string> {
    this.assertNoSymlinkPath(this.credentialsDir, true);
    const stat = NodeFS.lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat) {
      return Object.create(null) as Record<string, string>;
    }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1) {
      throw new PluginCredentialError(
        `Credential file must be a standalone regular file: "${filePath}".`,
      );
    }
    const raw = NodeFS.readFileSync(filePath);
    return this.decryptRawForPlugin(pluginId, raw);
  }

  private writePluginMap(pluginId: string, filePath: string, map: Record<string, string>): void {
    this.assertNoSymlinkPath(this.credentialsDir, true);
    this.assertNoSymlinkPath(filePath, false);
    NodeFS.mkdirSync(this.credentialsDir, { recursive: true, mode: 0o700 });
    if (NodePath.sep === "/") NodeFS.chmodSync(this.credentialsDir, 0o700);
    writePrivateFileAtomicSync(filePath, this.encryptMapForPlugin(pluginId, map));
  }
  private enqueue<T>(pluginId: string, task: () => T): Promise<T> {
    const previous = this.pluginQueues.get(pluginId) ?? Promise.resolve();
    const run = previous.then(
      () => task(),
      () => task(),
    );
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.pluginQueues.set(pluginId, settled);
    void settled.finally(() => {
      if (this.pluginQueues.get(pluginId) === settled) {
        this.pluginQueues.delete(pluginId);
      }
    });
    return run;
  }
}

export function writePrivateFileAtomicSync(targetPath: string, content: string | Uint8Array): void {
  const dir = NodePath.dirname(targetPath);
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const temp = NodePath.join(dir, `.tmp-${NodeCrypto.randomUUID()}.tmp`);
  const fd = NodeFS.openSync(temp, "wx", 0o600);
  let published = false;
  try {
    try {
      NodeFS.writeFileSync(fd, content);
      NodeFS.fsyncSync(fd);
    } finally {
      NodeFS.closeSync(fd);
    }
    for (let attempt = 0; ; attempt++) {
      try {
        NodeFS.renameSync(temp, targetPath);
        published = true;
        break;
      } catch (error) {
        if (
          NodePath.sep !== "\\" ||
          attempt >= 5 ||
          !["EBUSY", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")
        )
          throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * 2 ** attempt);
      }
    }
  } finally {
    if (!published) NodeFS.rmSync(temp, { force: true });
  }
}
