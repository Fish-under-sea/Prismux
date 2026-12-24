import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeTest from "node:test";
import { createBridge } from "../bridge.mjs";
import { createClient } from "../client.mjs";

const owner = "c3a5afe9-ada7-4bbb-905f-618be8d3cd83";
const session = { agent: "codex", sessionKey: "a".repeat(64) };
const snapshot = { owner, revision: 1, sessions: [session] };
const ask = {
  id: "83a25edf-ac21-431f-a131-a28658836e5a",
  owner,
  revision: 1,
  ...session,
  purpose: "运行 npm test",
};

async function host(t, options = {}) {
  const token = NodeCrypto.randomBytes(32).toString("hex");
  const received = [];
  const clients = new Set();
  const server = NodeHttp.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const nonce = url.searchParams.get("nonce");
    const reply = (code, body) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/v1/info") {
      NodeAssert.equal(req.headers.authorization, undefined);
      clients.add(req.socket);
      if (options.close) res.setHeader("connection", "close");
      const proof = NodeCrypto.createHmac("sha256", token).update(nonce).digest("hex");
      return reply(200, {
        app: "atoll",
        nonce,
        proof: options.invalid ? "a".repeat(64) : proof,
        capabilities: options.legacy
          ? ["proof"]
          : options.interactions
            ? ["proof", "approval-claims-v1", "interactions-v1"]
            : ["proof", "approval-claims-v1"],
      });
    }
    NodeAssert.ok(clients.has(req.socket), "身份校验和授权请求必须使用同一连接");
    NodeAssert.equal(req.headers.authorization, "Bearer " + token);
    let text = "";
    for await (const chunk of req) text += chunk;
    const data = JSON.parse(text);
    received.push({ path: url.pathname, data });
    if (url.pathname === "/v1/approval-claims") {
      if (options.conflict) return reply(409, { error: "conflict" });
      return reply(200, {
        ok: true,
        revision: data.revision,
        count: data.sessions.length,
        ttlMs: 30_000,
      });
    }
    if (data.cancel) return reply(200, { ok: true });
    if (options.answer) return options.answer(data, reply, url.pathname);
    if (url.pathname === "/v1/interactions") {
      return reply(200, {
        id: data.id,
        action: "answer",
        answers: [{ id: data.questions[0].id, selected: [data.questions[0].options[0].label] }],
      });
    }
    return reply(200, { id: data.id, decision: "allow" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const client = createClient({ port: server.address().port, readToken: async () => token });
  return { received, bridge: createBridge(client), token };
}

NodeTest.test("只在验证通过的同一回环连接上传递凭据和会话摘要", async (t) => {
  const { bridge, received, token } = await host(t);
  NodeAssert.equal((await bridge.sync(snapshot)).ok, true);
  NodeAssert.deepEqual(received[0], { path: "/v1/approval-claims", data: snapshot });
  NodeAssert.deepEqual(await bridge.ask(ask), { id: ask.id, decision: "accept" });
  NodeAssert.deepEqual(received[1].data.claim, { owner, revision: 1, ...session });
  NodeAssert.equal(received[1].data.caller, "Prismux · Codex");
  NodeAssert.ok(!JSON.stringify(bridge.status()).includes(token));
  NodeAssert.deepEqual(bridge.status(), {
    enabled: true,
    state: "connected",
    sessions: 1,
    pending: 0,
    agents: [{ name: "Codex", count: 1 }],
  });
  await bridge.close();
  NodeAssert.deepEqual(bridge.status().agents, []);
  NodeAssert.deepEqual(received.at(-1).data.sessions, []);
  NodeAssert.equal(received.at(-1).data.revision, 2);
});

for (const key of ["invalid", "legacy", "close"]) {
  NodeTest.test("冒名、旧版或连接被替换时，不发送 Bearer 或审批内容 · " + key, async (t) => {
    const { received, bridge } = await host(t, { [key]: true });
    NodeAssert.equal((await bridge.sync(snapshot)).ok, false);
    NodeAssert.deepEqual(received, []);
    NodeAssert.equal((await bridge.ask(ask)).decision, "local");
    await bridge.close();
  });
}

NodeTest.test("拒绝托管冲突、旧版本、未选中会话和混有原始信息的登记", async (t) => {
  const { received, bridge } = await host(t);
  NodeAssert.equal(
    (await bridge.sync({ ...snapshot, sessions: [{ ...session, nativeId: "私密路径" }] })).ok,
    false,
  );
  NodeAssert.equal(
    (await bridge.sync({ ...snapshot, sessions: [{ ...session, sessionKey: "raw" }] })).ok,
    false,
  );
  NodeAssert.equal((await bridge.sync({ ...snapshot, sessions: [session, session] })).ok, false);
  NodeAssert.equal((await bridge.sync(snapshot)).ok, true);
  NodeAssert.equal((await bridge.sync(snapshot)).ok, false);
  NodeAssert.equal((await bridge.ask({ ...ask, agent: "pi" })).decision, "local");
  NodeAssert.equal((await bridge.ask({ ...ask, purpose: "a".repeat(501) })).decision, "local");
  NodeAssert.equal(received.length, 1);
  await bridge.close();
  const other = await host(t, { conflict: true });
  NodeAssert.equal((await other.bridge.sync(snapshot)).ok, false);
  NodeAssert.equal((await other.bridge.ask(ask)).decision, "local");
  await other.bridge.close();
});

NodeTest.test("只映射明确、匹配当前请求的单次决定", async (t) => {
  const replies = [
    [403, "deny", "decline"],
    [403, "timeout", "local"],
    [200, "acceptAlways", "local"],
    [403, "allow", "local"],
    [200, "deny", "local"],
    [200, "allow", "local", "another"],
  ];
  for (const [code, decision, expected, id] of replies) {
    const { bridge } = await host(t, {
      answer: (data, reply) => reply(code, { id: id ?? data.id, decision }),
    });
    await bridge.sync(snapshot);
    NodeAssert.equal((await bridge.ask(ask)).decision, expected);
    await bridge.close();
  }
});

NodeTest.test("先在桌面回答或卸载时立即撤回，晚到的允许无效", async (t) => {
  for (const action of ["cancel", "close", "release"]) {
    const entered = Promise.withResolvers();
    const { bridge, received } = await host(t, { answer: (_, reply) => entered.resolve(reply) });
    await bridge.sync(snapshot);
    const pending = bridge.ask(ask);
    const finish = await entered.promise;
    if (action === "cancel") await bridge.cancel({ id: ask.id, owner });
    else if (action === "close") await bridge.close();
    else await bridge.sync({ ...snapshot, revision: 2, sessions: [] });
    finish(200, { id: ask.id, decision: "allow" });
    NodeAssert.equal((await pending).decision, "local");
    NodeAssert.ok(received.some(({ data }) => data.cancel === true || data.sessions?.length === 0));
    await bridge.close();
    NodeAssert.equal((await bridge.sync({ ...snapshot, revision: 3 })).ok, false);
  }
});

NodeTest.test("续期的确认只在匹配的回执到达后生效，失效后不能回传旧决定", async () => {
  let now = 100;
  const heartbeat = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let calls = 0;
  const bridge = createBridge(
    async (path, data) => {
      if (path === "/v1/approval-claims") {
        if (data.revision === 2) await heartbeat.promise;
        return {
          status: 200,
          body: { ok: true, revision: data.revision, count: data.sessions.length, ttlMs: 30000 },
        };
      }
      calls++;
      if (data.id !== ask.id) return { status: 200, body: { id: data.id, decision: "allow" } };
      entered.resolve();
      await reply.promise;
      return { status: 200, body: { id: data.id, decision: "allow" } };
    },
    () => now,
  );
  await bridge.sync(snapshot);
  const pending = bridge.ask(ask);
  await entered.promise;
  const renewal = bridge.sync({ ...snapshot, revision: 2 });
  const unconfirmed = await bridge.ask({ ...ask, id: NodeCrypto.randomUUID(), revision: 2 });
  NodeAssert.equal(unconfirmed.decision, "local");
  NodeAssert.equal(calls, 1);
  heartbeat.resolve();
  await renewal;
  now += 30000;
  reply.resolve();
  NodeAssert.equal((await pending).decision, "local");
  await bridge.close();
});

NodeTest.test(
  "支持能力协商：interactions-v1 开放结构化问答与 2000 字长正文，未开放时静默回退本地",
  async (t) => {
    const questionReq = {
      id: NodeCrypto.randomUUID(),
      owner,
      revision: 1,
      ...session,
      questions: [
        {
          id: "q1",
          header: "通道",
          question: "选择发布通道",
          multiSelect: false,
          allowCustom: true,
          options: [
            { label: "Beta", description: "先行版" },
            { label: "正式版", description: "全量" },
          ],
        },
      ],
    };

    // v3.0.4 无 interactions-v1：问答不外发，回退本地
    const legacyHost = await host(t);
    const legacySync = await legacyHost.bridge.sync(snapshot);
    NodeAssert.equal(legacySync.ok, true);
    NodeAssert.deepEqual(legacySync.capabilities, ["proof", "approval-claims-v1"]);
    NodeAssert.deepEqual(await legacyHost.bridge.question(questionReq), {
      id: questionReq.id,
      action: "local",
    });
    NodeAssert.equal(
      (await legacyHost.bridge.ask({ ...ask, purpose: "pwsh\t-Command 'ok'" })).decision,
      "accept",
    );
    await legacyHost.bridge.close();

    // 具备 interactions-v1：问答走 /v1/interactions 并放宽 /ask 至 2000 字符
    const v2Host = await host(t, { interactions: true });
    const v2Sync = await v2Host.bridge.sync(snapshot);
    NodeAssert.equal(v2Sync.ok, true);
    NodeAssert.ok(v2Sync.capabilities.includes("interactions-v1"));
    const qRes = await v2Host.bridge.question(questionReq);
    NodeAssert.deepEqual(qRes, {
      id: questionReq.id,
      action: "answer",
      answers: [{ id: "q1", selected: ["Beta"] }],
    });
    NodeAssert.equal(
      v2Host.received.some((r) => r.path === "/v1/interactions"),
      true,
    );
    NodeAssert.equal(
      (await v2Host.bridge.ask({ ...ask, id: NodeCrypto.randomUUID(), purpose: "a".repeat(1200) }))
        .decision,
      "accept",
    );
    await v2Host.bridge.close();
  },
);
