import * as NodeVM from "node:vm";

const invoke = new NodeVM.Script("invoke()", { filename: "cordis-host-callback" });

// 旧版嵌入接口允许宿主注入捕获本地状态的受信闭包，无法结构化克隆。
// 此处只给闭包加执行时限。外部安装的插件从导入到卸载都必须走独立 Worker。
export function runHostCallback<T>(
  callback: () => T,
  timeoutMs: number,
  onTimeout: (reason: Error) => void,
): T {
  let result: T;
  const deadline = performance.now() + timeoutMs;
  try {
    result = invoke.runInNewContext({ invoke: callback }, { timeout: timeoutMs });
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ERR_SCRIPT_EXECUTION_TIMEOUT"
    ) {
      const reason = new Error("宿主回调执行超时");
      onTimeout(reason);
      throw reason;
    }
    throw error;
  }
  if (result instanceof Promise) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          const reason = new Error("宿主异步回调执行超时");
          onTimeout(reason);
          reject(reason);
        },
        Math.max(1, Math.ceil(deadline - performance.now())),
      );
      result.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    }) as T;
  }
  return result;
}
