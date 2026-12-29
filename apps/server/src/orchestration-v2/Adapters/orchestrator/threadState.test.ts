import { assert, it } from "@effect/vitest";

import { threadHasUnfinishedWork } from "../../Orchestrator.ts";

it("迁移项目时，已结束的运行和已解决的请求不再占用线程", () => {
  const runs = ["completed", "failed", "cancelled", "interrupted", "rolled_back"].map((status) => ({
    status,
  }));
  assert.isFalse(threadHasUnfinishedWork({ runs, runtimeRequests: [{ status: "resolved" }] }));
  assert.isTrue(threadHasUnfinishedWork({ runs, runtimeRequests: [{ status: "pending" }] }));
});

it("迁移项目时，队列中的运行与未知状态都按未完成处理", () => {
  for (const status of ["queued", "preparing", "running", "waiting", "unknown"]) {
    assert.isTrue(threadHasUnfinishedWork({ runs: [{ status }], runtimeRequests: [] }), status);
  }
});
