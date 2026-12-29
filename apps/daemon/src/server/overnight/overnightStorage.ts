import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { readJsonProtected } from "../../storage/VersionedJsonStore.js";
import { writeFileAtomic } from "../../utils/atomicWrite.js";
import type { InboundEmailMessage, OvernightFactory } from "../../workflows/OvernightFactory.js";
import { isPlainRecord } from "../business/errors.js";
import {
  createDefaultOvernightConfig,
  extractEmailAddress,
  normalizePersistedConfig,
} from "./presetsAndConfig.js";
import {
  EMAIL_FINGERPRINT_DEDUP_WINDOW_MS,
  EMAIL_INBOX_FILENAME,
  EMAIL_PROCESSED_LEDGER_FILENAME,
  EMAIL_STALE_POLL_GRACE_MS,
  EMAIL_UPGRADE_BASELINE_GRACE_MS,
  EMAIL_WATERMARK_CLOCK_SKEW_MS,
  MAX_PERSISTED_EMAIL_FINGERPRINTS,
  MAX_PERSISTED_EMAIL_INBOX,
  MAX_PERSISTED_PROCESSED_EMAIL_IDS,
  MAX_PERSISTED_RUNS,
  MAX_PERSISTED_TASKS,
  OVERNIGHT_CONFIG_FILENAME,
  OVERNIGHT_RUNS_FILENAME,
  OVERNIGHT_TASKS_FILENAME,
  type EmailInboxRecord,
  type EmailProcessedLedger,
  type OvernightFactoryPersistedConfig,
  type OvernightRunRecord,
  type OvernightTaskDefinition,
} from "./types.js";

export async function pathExistsAsync(filePath: string): Promise<boolean> {
  try {
    await NodeFSP.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export function normalizeProcessedEmailKey(rawId: string): string {
  return rawId
    .trim()
    .replace(/^<+|>+$/g, "")
    .toLowerCase();
}

export function computeInboundEmailContentFingerprint(input: {
  readonly sender: string;
  readonly subject: string;
  readonly body: string;
}): string {
  const normSender = (extractEmailAddress(input.sender) || input.sender).trim().toLowerCase();
  const normSubject = input.subject.trim().replace(/\s+/g, " ").toLowerCase();
  const normBody = input.body.trim().replace(/\s+/g, " ").slice(0, 400).toLowerCase();
  return NodeCrypto.createHash("sha256")
    .update(`${normSender}\n${normSubject}\n${normBody}`)
    .digest("hex")
    .slice(0, 32);
}

interface FileWriteSlot {
  chain: Promise<void>;
  pendingJson: string | null;
  scheduled: boolean;
  lastWriteError: unknown;
}

export interface OvernightPersistenceStoreOptions {
  readonly dataDir: string;
  readonly overnightFactory: OvernightFactory;
  readonly now: () => number;
}

/**
 * Owns persisted Overnight Factory & Email Channel state with:
 * - One-time synchronous bootstrap loads in the constructor so callers can read immediately.
 * - Per-file serialized, coalescing async atomic writes (`writeFileAtomic`) for all runtime updates.
 * - Safe shutdown (`markStopped`) that cancels unstarted writes and ignores teardown `ENOENT`.
 */
export class OvernightPersistenceStore {
  readonly configPath: string;
  readonly runsPath: string;
  readonly tasksPath: string;
  readonly emailInboxPath: string;
  readonly emailProcessedLedgerPath: string;

  config: OvernightFactoryPersistedConfig;
  runs: OvernightRunRecord[];
  emailInbox: EmailInboxRecord[];
  tasks: OvernightTaskDefinition[];
  emailProcessedLedger: EmailProcessedLedger;

  private readonly overnightFactory: OvernightFactory;
  private readonly now: () => number;
  private readonly writeSlots = new Map<string, FileWriteSlot>();
  private persistRunsTimer: ReturnType<typeof setTimeout> | undefined;
  private persistRunsDirty = false;
  private stopped = false;

  constructor(options: OvernightPersistenceStoreOptions) {
    this.configPath = NodePath.join(options.dataDir, OVERNIGHT_CONFIG_FILENAME);
    this.runsPath = NodePath.join(options.dataDir, OVERNIGHT_RUNS_FILENAME);
    this.tasksPath = NodePath.join(options.dataDir, OVERNIGHT_TASKS_FILENAME);
    this.emailInboxPath = NodePath.join(options.dataDir, EMAIL_INBOX_FILENAME);
    this.emailProcessedLedgerPath = NodePath.join(options.dataDir, EMAIL_PROCESSED_LEDGER_FILENAME);
    this.overnightFactory = options.overnightFactory;
    this.now = options.now;

    // One-time startup synchronous loads (keeps constructor semantics synchronous).
    this.config = this.loadPersistedConfig();
    this.runs = this.loadPersistedRuns();
    this.emailInbox = this.loadPersistedEmailInbox();
    this.tasks = this.loadPersistedTasks();
    const loadedLedger = this.loadPersistedEmailProcessedLedger();
    this.emailProcessedLedger = loadedLedger.ledger;
    const isNewProcessedLedger = !loadedLedger.existed;

    this.migrateAndHydrateOnStartup(isNewProcessedLedger);
  }

  private migrateAndHydrateOnStartup(isNewProcessedLedger: boolean): void {
    // Auto-migrate legacy `chief-mail-*` entries out of Nightly Factory runs into the dedicated
    // Chief Email Inbox ledger so normal Chief emails never pollute Nightly Factory history.
    let migratedChiefMails = false;
    const pureFactoryRuns: OvernightRunRecord[] = [];
    for (const run of this.runs) {
      if (run.jobId.startsWith("chief-mail-")) {
        const alreadyInInbox = this.emailInbox.some(
          (entry) => entry.id === run.id || (run.messageId && entry.messageId === run.messageId),
        );
        if (!alreadyInInbox) {
          this.emailInbox.push({
            id: run.id,
            messageId: run.messageId,
            threadId: run.threadId,
            serverProjectId: run.serverProjectId ?? null,
            serverThreadId: run.serverThreadId ?? null,
            subject: run.subject,
            sender: run.sender,
            status:
              run.status === "blocked_whitelist"
                ? "blocked_whitelist"
                : run.status === "completed"
                  ? "completed"
                  : "failed",
            prompt: run.prompt ?? "",
            summary: run.oracleSummary || "",
            deepLink: run.deepLink,
            replied: run.reportSent,
            recipient: run.reportRecipient ?? run.sender,
            createdAt: run.createdAt,
            completedAt: run.completedAt,
            errorMessage: run.errorMessage,
          });
        }
        migratedChiefMails = true;
      } else {
        pureFactoryRuns.push(run);
      }
    }
    if (migratedChiefMails) {
      this.runs = pureFactoryRuns;
      this.emailInbox.sort((a, b) => b.createdAt - a.createdAt);
      if (this.emailInbox.length > MAX_PERSISTED_EMAIL_INBOX) {
        this.emailInbox.length = MAX_PERSISTED_EMAIL_INBOX;
      }
    }

    // Hydrate processed inbound email IDs from permanent append-only ledger + runs + email inbox
    // so daemon restarts or deleting UI history records NEVER resurrect old emails.
    let ledgerDirty = false;
    for (const storedId of Object.keys(this.emailProcessedLedger.processedIds)) {
      this.overnightFactory.markMessageProcessed(storedId);
    }
    let maxKnownEmailTimeMs = 0;
    let recoveredOrphans = false;
    for (const run of this.runs) {
      if (run.messageId && run.source !== "manual") {
        if (this.recordProcessedEmailInLedger(run.messageId, run.createdAt)) {
          ledgerDirty = true;
        }
        if (run.createdAt > maxKnownEmailTimeMs) {
          maxKnownEmailTimeMs = run.createdAt;
        }
      }
      if (run.status === "queued" || run.status === "running") {
        run.status = "failed";
        run.stage = "failed";
        run.completedAt = this.now();
        run.errorMessage = run.errorMessage || "Daemon 重启导致上次运行中断，可点击重跑。";
        recoveredOrphans = true;
      }
    }
    let recoveredInboxOrphans = false;
    for (const entry of this.emailInbox) {
      if (entry.messageId) {
        if (this.recordProcessedEmailInLedger(entry.messageId, entry.createdAt)) {
          ledgerDirty = true;
        }
        if (entry.createdAt > maxKnownEmailTimeMs) {
          maxKnownEmailTimeMs = entry.createdAt;
        }
      }
      if (entry.status === "running") {
        entry.status = "failed";
        entry.completedAt = this.now();
        entry.errorMessage = entry.errorMessage || "Daemon 重启导致上次邮件受理中断。";
        recoveredInboxOrphans = true;
      }
    }

    // First-time upgrade bootstrap: if an existing user already has email history, advance the
    // watermark so deleted/pruned old inbox messages can never resurrect across restarts.
    if (isNewProcessedLedger && maxKnownEmailTimeMs > 0) {
      const upgradeBaselineMs = Math.max(
        maxKnownEmailTimeMs,
        this.now() - EMAIL_UPGRADE_BASELINE_GRACE_MS,
      );
      if (upgradeBaselineMs > this.emailProcessedLedger.highWaterReceivedAtMs) {
        this.emailProcessedLedger.highWaterReceivedAtMs = upgradeBaselineMs;
        ledgerDirty = true;
      }
    }
    if (migratedChiefMails || recoveredOrphans) {
      void this.persistRuns();
    }
    if (migratedChiefMails || recoveredInboxOrphans) {
      void this.persistEmailInbox();
    }
    if (ledgerDirty) {
      void this.persistEmailProcessedLedger();
    }
  }

  private enqueueJsonWrite(
    filePath: string,
    payload: unknown,
    options?: { readonly propagateError?: boolean },
  ): Promise<void> {
    if (this.stopped) {
      return Promise.resolve();
    }
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    let slot = this.writeSlots.get(filePath);
    if (!slot) {
      slot = {
        chain: Promise.resolve(),
        pendingJson: null,
        scheduled: false,
        lastWriteError: null,
      };
      this.writeSlots.set(filePath, slot);
    }
    slot.pendingJson = serialized;
    const propagateError = options?.propagateError === true;
    if (!slot.scheduled) {
      slot.scheduled = true;
      const targetSlot = slot;
      const runWrite = async (): Promise<void> => {
        // Yield one microtask so back-to-back mutations in the same tick coalesce,
        // and synchronous `stop()` during test teardown cleanly cancels unstarted writes.
        await Promise.resolve();
        targetSlot.scheduled = false;
        targetSlot.lastWriteError = null;
        if (this.stopped) {
          targetSlot.pendingJson = null;
          return;
        }
        const data = targetSlot.pendingJson;
        targetSlot.pendingJson = null;
        if (data === null) {
          return;
        }
        try {
          await writeFileAtomic(filePath, data);
        } catch (err: unknown) {
          const code = (err as NodeJS.ErrnoException | null)?.code;
          if (this.stopped || code === "ENOENT") {
            return;
          }
          targetSlot.lastWriteError = err;
          console.warn(
            `[OvernightPersistenceStore] Failed to persist ${filePath}:`,
            err instanceof Error ? err.message : String(err),
          );
        }
      };
      targetSlot.chain = targetSlot.chain.then(runWrite, runWrite);
    }
    if (propagateError) {
      const targetSlot = slot;
      return targetSlot.chain.then(() => {
        if (targetSlot.lastWriteError !== null) {
          throw targetSlot.lastWriteError;
        }
      });
    }
    return slot.chain;
  }

  async flushAll(): Promise<void> {
    if (this.persistRunsTimer !== undefined) {
      clearTimeout(this.persistRunsTimer);
      this.persistRunsTimer = undefined;
      if (this.persistRunsDirty) {
        void this.persistRuns();
      }
    }
    while (true) {
      const chains = Array.from(this.writeSlots.values(), (slot) => slot.chain);
      if (chains.length === 0) {
        return;
      }
      await Promise.allSettled(chains);
      const hasMore = Array.from(this.writeSlots.values()).some(
        (slot) => slot.scheduled || slot.pendingJson !== null,
      );
      if (!hasMore || this.stopped) {
        return;
      }
    }
  }

  markStarted(): void {
    this.stopped = false;
  }

  markStopped(): void {
    this.stopped = true;
    if (this.persistRunsTimer !== undefined) {
      clearTimeout(this.persistRunsTimer);
      this.persistRunsTimer = undefined;
    }
    this.persistRunsDirty = false;
    for (const slot of this.writeSlots.values()) {
      slot.pendingJson = null;
    }
  }

  private loadPersistedConfig(): OvernightFactoryPersistedConfig {
    if (!NodeFS.existsSync(this.configPath)) {
      return createDefaultOvernightConfig();
    }
    try {
      const raw = readJsonProtected(this.configPath) as unknown;
      return normalizePersistedConfig(raw);
    } catch {
      return createDefaultOvernightConfig();
    }
  }

  persistConfig(): Promise<void> {
    this.config = {
      ...this.config,
      updatedAt: this.now(),
    };
    return this.enqueueJsonWrite(this.configPath, this.config, { propagateError: true });
  }

  private loadPersistedTasks(): OvernightTaskDefinition[] {
    if (!NodeFS.existsSync(this.tasksPath)) {
      return [];
    }
    try {
      const parsed = readJsonProtected(this.tasksPath) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter(
          (item): item is OvernightTaskDefinition =>
            isPlainRecord(item) &&
            typeof item["id"] === "string" &&
            typeof item["prompt"] === "string",
        )
        .slice(0, MAX_PERSISTED_TASKS);
    } catch {
      return [];
    }
  }

  persistTasks(): Promise<void> {
    if (this.tasks.length > MAX_PERSISTED_TASKS) {
      this.tasks = this.tasks.slice(0, MAX_PERSISTED_TASKS);
    }
    return this.enqueueJsonWrite(this.tasksPath, this.tasks);
  }

  private loadPersistedEmailProcessedLedger(): {
    ledger: EmailProcessedLedger;
    existed: boolean;
  } {
    const empty: EmailProcessedLedger = {
      version: 1,
      highWaterReceivedAtMs: 0,
      lastSuccessfulPollAtMs: null,
      processedIds: {},
      contentFingerprints: {},
    };
    if (!NodeFS.existsSync(this.emailProcessedLedgerPath)) {
      return { ledger: empty, existed: false };
    }
    try {
      const parsed = readJsonProtected(this.emailProcessedLedgerPath) as unknown;
      if (!isPlainRecord(parsed)) {
        return { ledger: empty, existed: true };
      }
      const processedIds: Record<string, number> = {};
      if (isPlainRecord(parsed["processedIds"])) {
        for (const [k, v] of Object.entries(parsed["processedIds"])) {
          const norm = normalizeProcessedEmailKey(k);
          if (norm && typeof v === "number" && Number.isFinite(v)) {
            processedIds[norm] = v;
          }
        }
      }
      const contentFingerprints: Record<string, number> = {};
      if (isPlainRecord(parsed["contentFingerprints"])) {
        for (const [k, v] of Object.entries(parsed["contentFingerprints"])) {
          if (k.trim() && typeof v === "number" && Number.isFinite(v)) {
            contentFingerprints[k.trim()] = v;
          }
        }
      }
      const rawHighWater = parsed["highWaterReceivedAtMs"];
      const rawLastPoll = parsed["lastSuccessfulPollAtMs"];
      return {
        existed: true,
        ledger: {
          version: 1,
          highWaterReceivedAtMs:
            typeof rawHighWater === "number" && Number.isFinite(rawHighWater) && rawHighWater > 0
              ? rawHighWater
              : 0,
          lastSuccessfulPollAtMs:
            typeof rawLastPoll === "number" && Number.isFinite(rawLastPoll) && rawLastPoll > 0
              ? rawLastPoll
              : null,
          processedIds,
          contentFingerprints,
        },
      };
    } catch {
      return { ledger: empty, existed: true };
    }
  }

  persistEmailProcessedLedger(): Promise<void> {
    const idEntries = Object.entries(this.emailProcessedLedger.processedIds);
    if (idEntries.length > MAX_PERSISTED_PROCESSED_EMAIL_IDS) {
      idEntries.sort((a, b) => b[1] - a[1]);
      this.emailProcessedLedger.processedIds = Object.fromEntries(
        idEntries.slice(0, MAX_PERSISTED_PROCESSED_EMAIL_IDS),
      );
    }
    const fpEntries = Object.entries(this.emailProcessedLedger.contentFingerprints);
    if (fpEntries.length > MAX_PERSISTED_EMAIL_FINGERPRINTS) {
      fpEntries.sort((a, b) => b[1] - a[1]);
      this.emailProcessedLedger.contentFingerprints = Object.fromEntries(
        fpEntries.slice(0, MAX_PERSISTED_EMAIL_FINGERPRINTS),
      );
    }
    return this.enqueueJsonWrite(this.emailProcessedLedgerPath, this.emailProcessedLedger);
  }

  recordProcessedEmailInLedger(
    messageId: string,
    processedAtMs: number,
    options?: {
      readonly receivedAtMs?: number | undefined;
      readonly contentFingerprint?: string | undefined;
      readonly persistNow?: boolean | undefined;
    },
  ): boolean {
    const norm = normalizeProcessedEmailKey(messageId);
    let changed = false;
    if (norm) {
      this.overnightFactory.markMessageProcessed(messageId);
      if (this.emailProcessedLedger.processedIds[norm] === undefined) {
        this.emailProcessedLedger.processedIds[norm] = processedAtMs;
        changed = true;
      }
    }
    const receivedAtMs = options?.receivedAtMs;
    if (
      typeof receivedAtMs === "number" &&
      Number.isFinite(receivedAtMs) &&
      receivedAtMs > this.emailProcessedLedger.highWaterReceivedAtMs
    ) {
      this.emailProcessedLedger.highWaterReceivedAtMs = receivedAtMs;
      changed = true;
    }
    const fp = options?.contentFingerprint?.trim();
    if (fp) {
      this.emailProcessedLedger.contentFingerprints[fp] = processedAtMs;
      changed = true;
    }
    if (changed && options?.persistNow) {
      void this.persistEmailProcessedLedger();
    }
    return changed;
  }

  isInboundEmailStaleOrProcessed(email: InboundEmailMessage): boolean {
    const norm = normalizeProcessedEmailKey(email.messageId);
    if (
      this.overnightFactory.hasProcessedMessage(email.messageId) ||
      (norm.length > 0 && this.emailProcessedLedger.processedIds[norm] !== undefined)
    ) {
      return true;
    }
    const receivedAt = email.receivedAt;
    if (typeof receivedAt === "number" && Number.isFinite(receivedAt) && receivedAt > 0) {
      if (
        this.emailProcessedLedger.highWaterReceivedAtMs > 0 &&
        receivedAt < this.emailProcessedLedger.highWaterReceivedAtMs - EMAIL_WATERMARK_CLOCK_SKEW_MS
      ) {
        return true;
      }
      if (
        this.emailProcessedLedger.lastSuccessfulPollAtMs !== null &&
        receivedAt < this.emailProcessedLedger.lastSuccessfulPollAtMs - EMAIL_STALE_POLL_GRACE_MS
      ) {
        return true;
      }
    }
    return false;
  }

  hasRecentDuplicateContentFingerprint(fingerprint: string, nowMs: number): boolean {
    const prev = this.emailProcessedLedger.contentFingerprints[fingerprint];
    if (typeof prev !== "number" || !Number.isFinite(prev)) {
      return false;
    }
    return nowMs - prev >= 0 && nowMs - prev <= EMAIL_FINGERPRINT_DEDUP_WINDOW_MS;
  }

  private loadPersistedEmailInbox(): EmailInboxRecord[] {
    if (!NodeFS.existsSync(this.emailInboxPath)) {
      return [];
    }
    try {
      const parsed = readJsonProtected(this.emailInboxPath) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter(
          (item): item is EmailInboxRecord => isPlainRecord(item) && typeof item["id"] === "string",
        )
        .slice(0, MAX_PERSISTED_EMAIL_INBOX);
    } catch {
      return [];
    }
  }

  persistEmailInbox(): Promise<void> {
    if (this.emailInbox.length > MAX_PERSISTED_EMAIL_INBOX) {
      this.emailInbox = this.emailInbox.slice(0, MAX_PERSISTED_EMAIL_INBOX);
    }
    return this.enqueueJsonWrite(this.emailInboxPath, this.emailInbox);
  }

  appendEmailInboxRecord(record: EmailInboxRecord): void {
    this.emailInbox.unshift(record);
    if (this.emailInbox.length > MAX_PERSISTED_EMAIL_INBOX) {
      this.emailInbox.length = MAX_PERSISTED_EMAIL_INBOX;
    }
    void this.persistEmailInbox();
  }

  private loadPersistedRuns(): OvernightRunRecord[] {
    if (!NodeFS.existsSync(this.runsPath)) {
      return [];
    }
    try {
      const parsed = readJsonProtected(this.runsPath) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter(
          (item): item is OvernightRunRecord =>
            isPlainRecord(item) && typeof item["id"] === "string",
        )
        .slice(0, MAX_PERSISTED_RUNS);
    } catch {
      return [];
    }
  }

  schedulePersistRuns(): void {
    if (this.stopped) return;
    this.persistRunsDirty = true;
    if (this.persistRunsTimer !== undefined) return;
    this.persistRunsTimer = setTimeout(() => {
      this.persistRunsTimer = undefined;
      if (this.persistRunsDirty && !this.stopped) {
        void this.persistRuns();
      }
    }, 250);
    this.persistRunsTimer.unref?.();
  }

  persistRuns(): Promise<void> {
    if (this.persistRunsTimer !== undefined) {
      clearTimeout(this.persistRunsTimer);
      this.persistRunsTimer = undefined;
    }
    this.persistRunsDirty = false;
    if (this.runs.length > MAX_PERSISTED_RUNS) {
      this.runs = this.runs.slice(0, MAX_PERSISTED_RUNS);
    }
    return this.enqueueJsonWrite(this.runsPath, this.runs);
  }
}
