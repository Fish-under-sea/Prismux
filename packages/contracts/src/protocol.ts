// core-contracts 以源码运行，protocol 则独立编译。只从无运行时依赖的协议模块单向取值，
// 避免依赖预先生成的 dist，也不让 Daemon 反向加载 Effect Schema。
export { BRAND } from "../../protocol/src/brand.ts";
export {
  ANTIGRAVITY_DEFAULT_MODEL_ID,
  DISPATCH_CALLER_KINDS,
  DISPATCH_MODES,
  isAntigravityThirdPartyModel,
  SUBSCRIPTION_BLOCKED_REASON_CODES,
  SUBSCRIPTION_ORCHESTRATION_BLOCKED_CODE,
  type DispatchCallerKind,
  type DispatchEnvelopeFields,
  type DispatchReplyChannel,
  type PrismuxDispatchEnvelope as ProtocolDispatchEnvelope,
} from "../../protocol/src/dispatch.ts";
export { CANONICAL_PROVIDER_DISPLAY_NAMES } from "../../protocol/src/providerProbe.ts";
