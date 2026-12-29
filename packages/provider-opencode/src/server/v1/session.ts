/** 实例依赖由驱动提供。每个 1.x 会话独立持有连接、事件队列和请求状态。 */
import type * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import { makeOpenCodeV1Background } from "./background.ts";
import { makeOpenCodeV1Messages } from "./messages.ts";
import { makeOpenCodeV1Prompts } from "./prompts.ts";
import { makeOpenCodeV1Requests } from "./requests.ts";
import { makeOpenCodeV1Routing } from "./routing.ts";
import type { OpenCodeV1Services } from "./services.ts";
import { makeOpenCodeV1Api } from "./sessionApi.ts";
import { makeOpenCodeV1Settlement } from "./settlement.ts";
import { makeOpenCodeV1Subagents } from "./subagents.ts";
import { makeOpenCodeV1Stream } from "./subscription.ts";
import { makeOpenCodeV1Threads } from "./threads.ts";
import { makeOpenCodeV1Tools } from "./tools.ts";
import { makeOpenCodeV1Transport } from "./transport.ts";
import { makeOpenCodeV1Updates } from "./turnUpdates.ts";

export const openV1Session = Effect.fnUntraced(function* (
  services: OpenCodeV1Services,
  input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
) {
  const transport = yield* makeOpenCodeV1Transport(services, input);
  const updates = makeOpenCodeV1Updates(services, transport);
  const subagents = makeOpenCodeV1Subagents(services, transport);
  const tools = makeOpenCodeV1Tools(services, transport, subagents);
  const requests = makeOpenCodeV1Requests(services, transport);
  const settlement = makeOpenCodeV1Settlement(transport, updates, requests);
  const messages = makeOpenCodeV1Messages({ services, transport, updates, tools, settlement });
  const background = makeOpenCodeV1Background(services, transport, subagents);
  const routing = makeOpenCodeV1Routing({
    transport,
    subagents,
    tools,
    requests,
    settlement,
    messages,
    background,
  });
  yield* makeOpenCodeV1Stream(transport, subagents, settlement, routing);
  const threads = makeOpenCodeV1Threads(services, transport);
  const prompts = makeOpenCodeV1Prompts(services, transport, settlement);
  return makeOpenCodeV1Api({
    services,
    transport,
    updates,
    subagents,
    settlement,
    messages,
    background,
    routing,
    threads,
    prompts,
  });
});
