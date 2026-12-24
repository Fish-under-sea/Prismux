import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

const MAX_RESPONSE = 16 * 1024;
const PROBE_MS = 2_000;
const HOST = "127.0.0.1";

async function readLocalToken() {
  const root = NodeProcess.env.ATOLL_HOME || NodePath.join(NodeOS.homedir(), ".atoll");
  if (!NodePath.isAbsolute(root) || /^[\\/]{2}/.test(root)) throw new Error("数据目录无效");
  const path = NodePath.join(root, "host", "agent-api", "token");
  const info = await NodeFSP.lstat(path);
  if (!info.isFile() || info.size > 256) throw new Error("令牌文件无效");
  return (await NodeFSP.readFile(path, "utf8")).trim();
}

// 每次操作使用一条独立的 HTTP/1.1 连接。认证后若服务退出，禁止向新进程重发凭据。
class SingleConnection extends NodeHttp.Agent {
  #connected = false;
  createConnection(options, callback) {
    if (this.#connected) {
      queueMicrotask(() => callback(new Error("校验连接已失效")));
      return undefined;
    }
    this.#connected = true;
    return super.createConnection(options, callback);
  }
}

function request(agent, port, path, signal, token, data) {
  return new Promise((resolve, reject) => {
    const body = data === undefined ? undefined : JSON.stringify(data);
    const req = NodeHttp.request(
      {
        agent,
        host: HOST,
        port,
        path,
        signal,
        method: body === undefined ? "GET" : "POST",
        headers: {
          Accept: "application/json",
          ...(token === undefined
            ? {}
            : {
                Authorization: "Bearer " + token,
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(body),
                Connection: "close",
              }),
        },
      },
      (res) => {
        const parts = [];
        let size = 0;
        res.on("error", reject);
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size > MAX_RESPONSE) res.destroy(new Error("响应过长"));
          else parts.push(chunk);
        });
        res.on("end", () => {
          try {
            const value = JSON.parse(Buffer.concat(parts).toString("utf8"));
            if (!value || typeof value !== "object" || Array.isArray(value))
              throw new Error("响应无效");
            resolve({ status: res.statusCode, body: value });
          } catch {
            reject(new Error("响应无效"));
          }
        });
      },
    );
    req.once("error", reject);
    req.end(body);
  });
}

export function createClient({
  port = Number(NodeProcess.env.ATOLL_PORT || "47213"),
  readToken = readLocalToken,
} = {}) {
  return async (path, data, signal, waitMs = 2_500) => {
    if (
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535 ||
      !["/v1/approval-claims", "/ask", "/v1/interactions"].includes(path)
    )
      throw new Error("地址无效");
    const agent = new SingleConnection({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
    const timeout = AbortSignal.timeout(waitMs);
    const limit = AbortSignal.any([signal, timeout]);
    try {
      const nonce = NodeCrypto.randomBytes(24).toString("hex");
      const info = await request(
        agent,
        port,
        "/v1/info?nonce=" + nonce,
        AbortSignal.any([limit, AbortSignal.timeout(PROBE_MS)]),
      );
      const { body } = info;
      if (
        info.status !== 200 ||
        body.app !== "atoll" ||
        body.nonce !== nonce ||
        !Array.isArray(body.capabilities) ||
        !body.capabilities.includes("approval-claims-v1") ||
        typeof body.proof !== "string" ||
        !/^[0-9a-f]{64}$/.test(body.proof)
      ) {
        throw new Error("Atoll 版本或身份无效");
      }
      if (
        path === "/v1/interactions" &&
        !body.capabilities.includes("interactions-v1") &&
        !body.capabilities.includes("ask-questions-v1")
      ) {
        throw new Error("Atoll 当前版本尚未开放结构化问答接口");
      }
      // 首次请求会让 Atoll 初始化令牌文件，握手返回后再读取。
      const token = await readToken();
      if (!/^[a-f0-9]{32,128}$/i.test(token)) throw new Error("令牌格式无效");
      const proof = NodeCrypto.createHmac("sha256", token).update(nonce).digest();
      if (!NodeCrypto.timingSafeEqual(proof, Buffer.from(body.proof, "hex")))
        throw new Error("身份校验失败");
      limit.throwIfAborted();
      const result = await request(agent, port, path, limit, token, data);
      return {
        ...result,
        capabilities: body.capabilities.filter((cap) => typeof cap === "string"),
      };
    } finally {
      agent.destroy();
    }
  };
}
