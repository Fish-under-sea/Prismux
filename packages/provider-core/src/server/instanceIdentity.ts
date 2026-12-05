import {
  resolveCanonicalHarnessIdFromDriver,
  type ProviderDriverKind,
  type ServerProvider,
} from "@prismux/core-contracts";

import type { ProviderInstance } from "@prismux/provider-core/server/driver";
import type { ServerProviderDraft } from "@prismux/provider-core/server/snapshotProbe";

export const withInstanceIdentity =
  (input: {
    readonly instanceId: ProviderInstance["instanceId"];
    readonly driverKind: ProviderDriverKind;
    readonly displayName: string | undefined;
    readonly accentColor: string | undefined;
    readonly continuationGroupKey: string;
  }) =>
  (snapshot: ServerProviderDraft): ServerProvider => {
    const canonicalHarnessId = resolveCanonicalHarnessIdFromDriver(input.driverKind);
    return {
      ...snapshot,
      instanceId: input.instanceId,
      driver: input.driverKind,
      ...(canonicalHarnessId ? { canonicalHarnessId } : {}),
      ...(input.displayName ? { displayName: input.displayName } : {}),
      ...(input.accentColor ? { accentColor: input.accentColor } : {}),
      continuation: { groupKey: input.continuationGroupKey },
    };
  };
