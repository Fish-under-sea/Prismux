import { prismuxDaemonClient, type PrismuxDaemonClient } from "./daemonClient";

const SHARED_CHIEF_STATUS_TTL_MS = 3_000;

interface CachedChiefStatusEntry {
  readonly data: unknown;
  readonly fetchedAt: number;
}

const cacheByClient = new WeakMap<
  Pick<PrismuxDaemonClient, "requestJson">,
  CachedChiefStatusEntry
>();
const inflightByClient = new WeakMap<Pick<PrismuxDaemonClient, "requestJson">, Promise<unknown>>();

export function invalidateSharedChiefStatusCache(
  client: Pick<PrismuxDaemonClient, "requestJson"> = prismuxDaemonClient,
): void {
  cacheByClient.delete(client);
}

/**
 * Deduplicates concurrent and short-window `/v1/chief/status` polls across
 * `SidebarChiefWorkspaceCapsule`, `ChiefWorkspaceBanner`, and status widgets.
 */
export async function fetchSharedChiefStatus<T = unknown>(
  client: Pick<PrismuxDaemonClient, "requestJson"> = prismuxDaemonClient,
  options?: { readonly forceRefresh?: boolean },
): Promise<T> {
  const now = Date.now();
  if (!options?.forceRefresh) {
    const cached = cacheByClient.get(client);
    if (cached && now - cached.fetchedAt < SHARED_CHIEF_STATUS_TTL_MS) {
      return cached.data as T;
    }
    const existing = inflightByClient.get(client);
    if (existing) {
      return (await existing) as T;
    }
  }

  const request = client
    .requestJson<T>("/v1/chief/status")
    .then((data) => {
      cacheByClient.set(client, { data, fetchedAt: Date.now() });
      return data;
    })
    .finally(() => {
      if (inflightByClient.get(client) === request) {
        inflightByClient.delete(client);
      }
    });

  inflightByClient.set(client, request);
  return request;
}
