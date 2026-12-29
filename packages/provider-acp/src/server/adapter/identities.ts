import type { OrchestrationV2ProviderThread } from "@prismux/core-contracts";
import type * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import { acpProviderItemNativeId } from "./providerIdentity.ts";
import type { AcpServices } from "./services.ts";

export const makeAcpSessionContext = Effect.fnUntraced(function* (
  services: AcpServices,
  input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
) {
  const sessionScope = yield* Effect.scope;
  let itemIdentityVersion: 2 | undefined =
    input.initialProviderItemIdentityVersion ??
    (input.initialNativeThreadId === undefined ? 2 : undefined);
  const providerNativeId = (nativeId: string) =>
    acpProviderItemNativeId({
      instanceId: services.options.instanceId,
      itemIdentityVersion,
      nativeId,
    });
  const providerNodeId = (nativeItemId: string) =>
    services.idAllocator.derive.nodeFromProviderItem({
      driver: services.driver,
      nativeItemId: providerNativeId(nativeItemId),
    });
  const providerMessageId = (nativeItemId: string) =>
    services.idAllocator.derive.messageFromProviderItem({
      driver: services.driver,
      nativeItemId: providerNativeId(nativeItemId),
    });
  const providerTurnItemId = (nativeItemId: string) =>
    services.idAllocator.derive.turnItemFromProviderItem({
      driver: services.driver,
      nativeItemId: providerNativeId(nativeItemId),
    });
  const deriveProviderTurnId = (nativeTurnId: string) =>
    services.idAllocator.derive.providerTurn({
      driver: services.driver,
      nativeTurnId: providerNativeId(nativeTurnId),
    });
  const useProviderThreadIdentity = (thread: OrchestrationV2ProviderThread): void => {
    itemIdentityVersion = thread.nativeMetadata?.itemIdentityVersion;
  };
  return {
    input,
    sessionScope,
    get itemIdentityVersion() {
      return itemIdentityVersion;
    },
    set itemIdentityVersion(value) {
      itemIdentityVersion = value;
    },
    providerNodeId,
    providerMessageId,
    providerTurnItemId,
    deriveProviderTurnId,
    useProviderThreadIdentity,
  };
});
export type AcpSessionContext = Effect.Success<ReturnType<typeof makeAcpSessionContext>>;
