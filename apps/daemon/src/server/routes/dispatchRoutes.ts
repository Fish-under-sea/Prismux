import { handleDispatchRoute, isDispatchOrSecurityRoute } from "../DispatchRoutes.js";

import { type RouteHandler, readJsonBody } from "./routeContext.js";
export const dispatchRoutes: RouteHandler = async (ctx, req, res, method, requestUrl) => {
  const pathname = requestUrl.pathname;
  if (isDispatchOrSecurityRoute(pathname)) {
    const allowQueryToken = method === "GET" && pathname === "/v1/dispatch/events";
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res, requestUrl, allowQueryToken);
    if (trustedCallerScope === null) return true;
    const handled = await handleDispatchRoute(
      {
        req,
        res,
        method,
        pathname,
        searchParams: requestUrl.searchParams,
        callerScope: trustedCallerScope,
        readJsonBody: () => readJsonBody(req),
        registerSseCleanup: (cleanup) => {
          ctx.activeSseCleanups.add(cleanup);
        },
        unregisterSseCleanup: (cleanup) => {
          ctx.activeSseCleanups.delete(cleanup);
        },
      },
      {
        waiverStore: ctx.subscriptionWaiverStore,
        policyStore: ctx.subscriptionWaiverStore,
        dispatchHub: ctx.dispatchHub,
      },
    );
    if (handled) {
      return true;
    }
  }

  return false;
};
