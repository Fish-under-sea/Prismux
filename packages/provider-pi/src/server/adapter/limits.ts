import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";

export const STREAM_FLUSH_MS = 50;

export const PI_REQUEST_TIMEOUT_MS = 15_000;

export const PI_SUBAGENT_ASYNC_PREFIX = "PI_SUBAGENT_ASYNC_JSON:";

export const decodePiJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export const PI_SESSION_TIMEOUT_MS = 60_000;

export const MAX_EXTENSION_STATUSES = 32;

export const MAX_EXTENSION_STATUS_KEY_LENGTH = 256;

export const MAX_EXTENSION_STATUS_TEXT_LENGTH = 4096;

export const PI_UNSOLICITED_ACTIVITY_ERROR =
  "Pi started agent work outside an active Prismux turn. The session was stopped to prevent invisible tool execution.";

export const SETTLE_PROBE_MAX_ATTEMPTS = 3;

export const SETTLE_PROBE_RETRY_DELAY = Duration.millis(100);

/** Pi 1.4.0 rejects prompts with this when they race a compaction it already started. */
export const PI_COMPACTING_PROMPT_REJECTION =
  "Cannot submit a prompt while compaction is in progress";
