import { scopeThreadRef } from "@prismux/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@prismux/core-contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createBlobStorage } from "../lib/blobStorage";
import { createMemoryStateStorage } from "../lib/storageFacade";
import {
  COMPOSER_DRAFT_STORAGE_KEY,
  COMPOSER_DRAFT_STORAGE_VERSION,
  COMPOSER_INLINE_IMAGE_MAX_CHARS,
  createComposerDraftPersistenceRuntime,
  hydrateBlobBackedAttachments,
  normalizePersistedAttachment,
  offloadPersistedAttachmentsToBlobStorage,
  stripInlineImageDataUrlsForQuotaFallback,
} from "./draftPersistence";

function makeBase64DataUrl(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  for (let index = 0; index < byteLength; index += 1) {
    bytes[index] = (index % 251) + 1;
  }
  let binary = "";
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]!);
  }
  return `data:image/png;base64,${btoa(binary)}`;
}

describe("composer draftPersistence blob offload and quota safety", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("offloads oversized Base64 attachments to blob storage and rehydrates them losslessly", async () => {
    const blobStore = createBlobStorage({
      indexedDbFactory: null,
      maxTotalBytes: 4 * 1024 * 1024,
    });
    const largeDataUrl = makeBase64DataUrl(40 * 1024);
    expect(largeDataUrl.length).toBeGreaterThan(COMPOSER_INLINE_IMAGE_MAX_CHARS);
    const smallDataUrl = makeBase64DataUrl(16);

    const prepared = await offloadPersistedAttachmentsToBlobStorage(
      "env-1:thread-1",
      [
        {
          id: "img-large",
          name: "screenshot.png",
          mimeType: "image/png",
          sizeBytes: 40 * 1024,
          dataUrl: largeDataUrl,
        },
        {
          id: "img-small",
          name: "icon.png",
          mimeType: "image/png",
          sizeBytes: 16,
          dataUrl: smallDataUrl,
        },
      ],
      blobStore,
    );

    expect(prepared[0]?.dataUrl).toBe("");
    expect(prepared[0]?.blobKey).toBeTruthy();
    expect(prepared[1]?.dataUrl).toBe(smallDataUrl);
    expect(prepared[1]?.blobKey).toBeUndefined();

    const normalizedRef = normalizePersistedAttachment(prepared[0]);
    expect(normalizedRef).toEqual(prepared[0]);

    const rehydrated = await hydrateBlobBackedAttachments(prepared, blobStore);
    expect(rehydrated).toHaveLength(1);
    expect(rehydrated[0]?.id).toBe("img-large");
    expect(rehydrated[0]?.previewUrl).toBe(largeDataUrl);
    expect(rehydrated[0]?.file.size).toBe(40 * 1024);
  });

  it("keeps backward compatibility with legacy inline dataUrl attachments", () => {
    const legacy = {
      id: "legacy-img",
      name: "legacy.png",
      mimeType: "image/png",
      sizeBytes: 8,
      dataUrl: makeBase64DataUrl(8),
    };
    expect(normalizePersistedAttachment(legacy)).toEqual(legacy);
    expect(normalizePersistedAttachment({ ...legacy, dataUrl: "" })).toBeNull();
  });

  it("survives localStorage QuotaExceededError by stripping non-blob inline images and keeping prompts", () => {
    const backing = createMemoryStateStorage();
    let quotaThrown = false;
    const quotaStorage = {
      getItem: (name: string) => backing.getItem(name),
      removeItem: (name: string) => backing.removeItem(name),
      setItem: (name: string, value: string) => {
        if (value.length > 500) {
          quotaThrown = true;
          const error = new Error("QuotaExceededError");
          error.name = "QuotaExceededError";
          throw error;
        }
        backing.setItem(name, value);
      },
    };
    vi.stubGlobal("localStorage", quotaStorage);

    const runtime = createComposerDraftPersistenceRuntime();
    runtime.persistStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, {
      version: COMPOSER_DRAFT_STORAGE_VERSION,
      state: {
        draftsByThreadKey: {
          "env-a:thread-a": {
            prompt: "keep my prompt safe",
            attachments: [
              {
                id: "inline-huge",
                name: "huge.png",
                mimeType: "image/png",
                sizeBytes: 800,
                dataUrl: `data:image/png;base64,${"A".repeat(800)}`,
              },
              {
                id: "blob-ref",
                name: "offloaded.png",
                mimeType: "image/png",
                sizeBytes: 90_000,
                dataUrl: "",
                blobKey: "composer-image:env-a:blob-ref",
              },
            ],
          },
        },
        draftThreadsByThreadKey: {},
        logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      },
    });
    expect(() => runtime.flush()).not.toThrow();
    expect(quotaThrown).toBe(true);

    const savedRaw = backing.getItem(COMPOSER_DRAFT_STORAGE_KEY);
    expect(typeof savedRaw).toBe("string");
    const saved = JSON.parse(savedRaw as string) as {
      state: {
        draftsByThreadKey: Record<
          string,
          { prompt: string; attachments: Array<{ id: string; blobKey?: string }> }
        >;
      };
    };
    expect(saved.state.draftsByThreadKey["env-a:thread-a"]?.prompt).toBe("keep my prompt safe");
    expect(saved.state.draftsByThreadKey["env-a:thread-a"]?.attachments).toEqual([
      {
        id: "blob-ref",
        name: "offloaded.png",
        mimeType: "image/png",
        sizeBytes: 90_000,
        dataUrl: "",
        blobKey: "composer-image:env-a:blob-ref",
      },
    ]);
  });

  it("returns null from stripInlineImageDataUrlsForQuotaFallback when no inline image exists", () => {
    const payload = JSON.stringify({
      version: COMPOSER_DRAFT_STORAGE_VERSION,
      state: {
        draftsByThreadKey: {
          "env:t": { prompt: "hello", attachments: [] },
        },
        draftThreadsByThreadKey: {},
        logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      },
    });
    expect(stripInlineImageDataUrlsForQuotaFallback(payload)).toBeNull();
  });

  it("offloads large attachments via syncPersistedAttachments and deletes blobs on environment clear", async () => {
    const sharedStorage = createMemoryStateStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.resetModules();
    try {
      const [{ appBlobStorage: activeBlobStorage }, storeModule] = await Promise.all([
        import("../lib/blobStorage"),
        import("../composerDraftStore"),
      ]);
      const envId = EnvironmentId.make("env-blob-e2e");
      const threadRef = scopeThreadRef(envId, ThreadId.make("thread-blob-e2e"));
      const largeDataUrl = makeBase64DataUrl(36 * 1024);
      const imageFile = new File([new Uint8Array(36 * 1024).fill(7)], "big.png", {
        type: "image/png",
      });

      const store = storeModule.useComposerDraftStore.getState();
      store.addImage(threadRef, {
        type: "image",
        id: "big-img-1",
        name: "big.png",
        mimeType: "image/png",
        sizeBytes: imageFile.size,
        previewUrl: "blob:big-img-1",
        file: imageFile,
      });

      await store.syncPersistedAttachments(threadRef, [
        {
          id: "big-img-1",
          name: "big.png",
          mimeType: "image/png",
          sizeBytes: imageFile.size,
          dataUrl: largeDataUrl,
        },
      ]);

      const persistedDraft = storeModule.useComposerDraftStore
        .getState()
        .getComposerDraft(threadRef);
      const persistedAttachment = persistedDraft?.persistedAttachments[0];
      expect(persistedAttachment?.id).toBe("big-img-1");
      expect(persistedAttachment?.dataUrl).toBe("");
      expect(persistedAttachment?.blobKey).toBeTruthy();
      expect(await activeBlobStorage.getString(persistedAttachment!.blobKey!)).toBe(largeDataUrl);

      storeModule.clearComposerDraftsEnvironment(envId);
      await Promise.resolve();
      await Promise.resolve();
      expect(await activeBlobStorage.getString(persistedAttachment!.blobKey!)).toBeNull();
    } finally {
      vi.resetModules();
    }
  });
});
