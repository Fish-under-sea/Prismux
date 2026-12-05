import {
  normalizeKnownCanonicalHarnessId,
  type KnownCanonicalHarnessId,
} from "@prismux/core-contracts";

import type { AcpRegistrySettings } from "../settings.ts";
import { isDeepSeekHarnessSpawn } from "./dshLocal.ts";

export interface AcpRegistryHarnessIdentityInput {
  readonly settings: Pick<
    AcpRegistrySettings,
    "source" | "agentId" | "commandPath" | "commandArgs"
  >;
  readonly probeAgentName?: string | null | undefined;
}

const VALUE_CARRYING_NON_HARNESS_FLAGS = new Set([
  "-m",
  "--model",
  "--provider-model",
  "--profile",
  "--cwd",
  "--dir",
  "--workdir",
  "--config",
  "-c",
  "--env",
  "-e",
  "--prompt",
  "-p",
  "--system-prompt",
  "--title",
  "--name",
  "--log-file",
  "--log-level",
  "--port",
  "--host",
]);

function matchPathOrToken(raw: string): KnownCanonicalHarnessId | undefined {
  const trimmed = raw.trim().replace(/^["']|["']$/gu, "");
  if (trimmed.length === 0) return undefined;

  const direct = normalizeKnownCanonicalHarnessId(trimmed);
  if (direct) return direct;

  const segments = trimmed.split(/[\\/]+/u).filter((segment) => segment.length > 0);
  if (segments.length === 0) return undefined;

  // Check executable/file basename first, then walk parent directory/package segments right-to-left.
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index];
    if (!segment) continue;

    if (index > 0) {
      const parent = segments[index - 1];
      if (parent && parent.startsWith("@")) {
        const scopedMatch = normalizeKnownCanonicalHarnessId(`${parent}/${segment}`);
        if (scopedMatch) return scopedMatch;
      }
    }

    const segmentMatch = normalizeKnownCanonicalHarnessId(segment);
    if (segmentMatch) return segmentMatch;
  }

  return undefined;
}

function matchLaunchCommand(
  commandPath: string,
  commandArgs: ReadonlyArray<string>,
): KnownCanonicalHarnessId | undefined {
  const fromPath = matchPathOrToken(commandPath);
  if (fromPath) return fromPath;

  let skipNextArg = false;
  for (const arg of commandArgs) {
    const trimmed = arg.trim();
    if (trimmed.length === 0) continue;

    if (skipNextArg) {
      skipNextArg = false;
      continue;
    }

    if (trimmed.startsWith("-")) {
      const equalsIndex = trimmed.indexOf("=");
      const flagName = (equalsIndex >= 0 ? trimmed.slice(0, equalsIndex) : trimmed).toLowerCase();
      if (equalsIndex < 0 && VALUE_CARRYING_NON_HARNESS_FLAGS.has(flagName)) {
        skipNextArg = true;
      }
      continue;
    }

    const fromArg = matchPathOrToken(trimmed);
    if (fromArg) return fromArg;
  }

  return undefined;
}

/**
 * Resolves `canonicalHarnessId` for ACP Registry / local ACP instances solely from
 * DSH spawn rules, `agentId`, `agentInfo.name`, and launch tokens (never models or aliases).
 */
export function resolveAcpRegistryCanonicalHarnessId(
  input: AcpRegistryHarnessIdentityInput,
): string | undefined {
  if (
    input.settings.source === "local" &&
    isDeepSeekHarnessSpawn(input.settings.commandPath, input.settings.commandArgs)
  ) {
    return "dsh";
  }

  const fromAgentId = normalizeKnownCanonicalHarnessId(input.settings.agentId);
  if (fromAgentId) return fromAgentId;

  const fromProbeAgentName = normalizeKnownCanonicalHarnessId(input.probeAgentName);
  if (fromProbeAgentName) return fromProbeAgentName;

  const fromLaunch = matchLaunchCommand(input.settings.commandPath, input.settings.commandArgs);
  if (fromLaunch) return fromLaunch;

  if (input.settings.source === "registry") {
    const fallbackRegistryId = input.settings.agentId.trim().toLowerCase();
    if (fallbackRegistryId.length > 0) {
      return fallbackRegistryId;
    }
  }

  return undefined;
}
