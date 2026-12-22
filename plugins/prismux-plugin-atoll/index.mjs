import { createBridge } from "./bridge.mjs";

export function apply(ctx) {
  if (
    ctx.realm !== "daemon" ||
    ctx.manifest.modelVisible ||
    !ctx.manifest.permissions.includes("approvals:respond")
  ) {
    throw new Error("Atoll 桥接需要明确授权的后台审批权限。");
  }
  const bridge = createBridge();
  ctx.effect(bridge.close);
  ctx.registerRoute("GET", "/plugins/atoll/status", bridge.status);
  ctx.registerRoute("POST", "/plugins/atoll/sessions", bridge.sync);
  ctx.registerRoute("POST", "/plugins/atoll/ask", (body, meta) => bridge.ask(body, meta?.signal));
  ctx.registerRoute("POST", "/plugins/atoll/cancel", bridge.cancel);
}
