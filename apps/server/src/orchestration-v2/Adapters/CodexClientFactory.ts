import * as Context from "effect/Context";

import type { CodexAppServerClientFactoryShape } from "./CodexAdapterV2.ts";

export class CodexAppServerClientFactory extends Context.Service<
  CodexAppServerClientFactory,
  CodexAppServerClientFactoryShape
>()("@prismux/server/orchestration-v2/Adapters/CodexClientFactory/CodexAppServerClientFactory") {}
