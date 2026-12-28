import { DpopProof, ManagedRelay } from "@prismux/client-runtime/relay";
import { RelayWebClientId } from "@prismux/core-contracts/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { loadOrCreateProofKey } from "./dpop";

const DISABLED_RELAY_REASON = "Cloud relay is disabled in local-only Prismux.";

const layerDisabledDpopSigner = Layer.succeed(
  ManagedRelay.ManagedRelayDpopSigner,
  ManagedRelay.ManagedRelayDpopSigner.of({
    thumbprint: Effect.fail(
      new ManagedRelay.ManagedRelayDpopKeyLoadError({
        keyStore: "indexed-db",
        cause: new Error(DISABLED_RELAY_REASON),
      }),
    ),
    createProof: Effect.fn("ManagedRelay.ManagedRelayDpopSigner.createProof")(function* (input) {
      return yield* new ManagedRelay.ManagedRelayDpopProofCreationError({
        method: input.method,
        url: input.url,
        cause: new Error(DISABLED_RELAY_REASON),
      });
    }),
  }),
);

function makeDisabledManagedRelayClient(): ManagedRelay.ManagedRelayClient["Service"] {
  const unavailable = (spanName: string) =>
    Effect.fn(spanName)(function* () {
      return yield* new ManagedRelay.ManagedRelayUrlInvalidError({ relayUrl: "disabled" });
    });
  return ManagedRelay.ManagedRelayClient.of({
    relayUrl: "",
    listEnvironments: unavailable("web.managedRelay.disabled.listEnvironments"),
    listDevices: unavailable("web.managedRelay.disabled.listDevices"),
    createEnvironmentLinkChallenge: unavailable(
      "web.managedRelay.disabled.createEnvironmentLinkChallenge",
    ),
    linkEnvironment: unavailable("web.managedRelay.disabled.linkEnvironment"),
    unlinkEnvironment: unavailable("web.managedRelay.disabled.unlinkEnvironment"),
    getT3ChatLink: unavailable("web.managedRelay.disabled.getT3ChatLink"),
    createT3ChatLinkRequest: unavailable("web.managedRelay.disabled.createT3ChatLinkRequest"),
    unlinkT3Chat: unavailable("web.managedRelay.disabled.unlinkT3Chat"),
    getEnvironmentStatus: unavailable("web.managedRelay.disabled.getEnvironmentStatus"),
    connectEnvironment: unavailable("web.managedRelay.disabled.connectEnvironment"),
    registerDevice: unavailable("web.managedRelay.disabled.registerDevice"),
    unregisterDevice: unavailable("web.managedRelay.disabled.unregisterDevice"),
    registerLiveActivity: unavailable("web.managedRelay.disabled.registerLiveActivity"),
    getAgentActivitySnapshot: unavailable("web.managedRelay.disabled.getAgentActivitySnapshot"),
    resetTokenCache: Effect.void,
  });
}

export const layerDisabled = Layer.mergeAll(
  layerDisabledDpopSigner,
  Layer.succeed(ManagedRelay.ManagedRelayClient, makeDisabledManagedRelayClient()),
);

const layerRelayDpopSigner = DpopProof.layerSigner({
  keyStore: "indexed-db",
  loadOrCreateKey: loadOrCreateProofKey(),
});

export const layer = (relayUrl: string | null) =>
  relayUrl === null
    ? layerDisabled
    : ManagedRelay.layer({ relayUrl, clientId: RelayWebClientId }).pipe(
        Layer.provideMerge(layerRelayDpopSigner),
      );
