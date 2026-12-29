/** 兼容旧导入路径。V2 指编排契约版本，原生 OpenCode 2.x 的适配器位于 v2/adapter。 */
export {
  makeOpenCodeAdapterV2,
  OpenCodeAdapterV2Driver,
  type OpenCodeAdapterV2DriverEnv,
} from "./v1/driver.js";

export {
  OPENCODE_PROVIDER,
  OPENCODE_DEFAULT_INSTANCE_ID,
  OPENCODE_SDK_PROTOCOL,
  openCodePermissionRequestKind,
} from "./protocol.js";

export {
  advanceOpenCodePromptAdmission,
  cancelOpenCodePromptAdmission,
  reconcileOpenCodePromptAdmissionStatus,
} from "./v1/admission.js";

export { type OpenCodeAdapterV2Options } from "./v1/services.js";

export { type OpenCodeProtocolLogEvent, makeOpenCodeProtocolLogger } from "./v1/logging.js";

export { openCodePermissionRules, openCodeChildPermissionRules } from "./v1/permissions.js";

export { openCodeBoundaryAfterProviderTurn } from "./v1/sdk.js";
