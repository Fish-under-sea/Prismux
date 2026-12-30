// @effect-diagnostics nodeBuiltinImport:off - Vite loads this before dependency installation and service initialization.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

interface CachedTestTask {
  command: string;
  cwd?: string;
  dependsOn?: Array<string>;
  cache:
    | false
    | {
        input: Array<string | { auto: true }>;
        output: Array<string>;
      };
}

interface TaskRunSummary {
  tasks: Array<{
    task_name: string;
    command: string;
    result: { CacheHit?: { source: string; saved_duration_ms: number } };
  }>;
}

// vp keeps one last-summary.json per cache, rewritten by every `vp run`, so a run is
// recognized by an uncached task that every test depends on and that carries its id.
const runTask = "test-cache:run";
const runCommand = (run: string) => `node -e "" ${run}`;

export function readRunSummary(cacheRoot: string, run: string): TaskRunSummary | undefined {
  try {
    for (const entry of NodeFS.readdirSync(cacheRoot)) {
      try {
        const summary: TaskRunSummary = JSON.parse(
          NodeFS.readFileSync(NodePath.join(cacheRoot, entry, "last-summary.json"), "utf8"),
        );
        if (summary.tasks.some((task) => task.command === runCommand(run))) return summary;
      } catch {
        continue;
      }
    }
  } catch {
    return undefined;
  }
}

// Git 和 Vitest 使用正斜杠，Windows 上的 path.relative 则返回反斜杠。
const normalizeTestPath = (file: string) => file.replaceAll(NodePath.sep, "/");

export function matchesTestPath(file: string, filters: Array<string>) {
  const path = normalizeTestPath(file);
  return (
    filters.length === 0 ||
    filters.some((filter) => {
      const prefix = normalizeTestPath(filter);
      return prefix === "" || path === prefix || path.startsWith(`${prefix}/`);
    })
  );
}

export function cachedTestTasks(
  raw: string | undefined,
  root = NodePath.resolve(import.meta.dirname, "../.."),
): Record<string, CachedTestTask> {
  if (!raw) return {};
  const request: unknown = JSON.parse(raw);
  if (
    typeof request !== "object" ||
    request === null ||
    !("files" in request) ||
    !Array.isArray(request.files) ||
    !("groupSize" in request) ||
    typeof request.groupSize !== "number" ||
    !Number.isSafeInteger(request.groupSize) ||
    request.groupSize < 1 ||
    !("run" in request) ||
    typeof request.run !== "string" ||
    !/^[\w-]+$/.test(request.run)
  ) {
    throw new Error("Invalid cached test request");
  }
  const excluded = "uncached" in request ? request.uncached : [];
  if (!Array.isArray(excluded) || !excluded.every((file) => typeof file === "string")) {
    throw new Error("Invalid uncached test files");
  }
  const uncached = new Set(excluded.map(normalizeTestPath));
  const files: Array<string> = [];
  for (const file of request.files) {
    if (
      typeof file !== "string" ||
      NodePath.isAbsolute(file) ||
      file.split(/[\\/]/).includes("..") ||
      !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)
    ) {
      throw new Error("Cached tests must be test files inside the checkout");
    }
    files.push(normalizeTestPath(file));
  }
  const tasks: Record<string, CachedTestTask> = {};
  const sorted = [...new Set(files)].sort();
  const packages = new Map<string, Array<string>>();
  for (const file of sorted) {
    let directory = NodePath.dirname(NodePath.join(root, file));
    while (directory !== root && !NodeFS.existsSync(NodePath.join(directory, "package.json"))) {
      directory = NodePath.dirname(directory);
    }
    const entries = packages.get(directory) ?? [];
    entries.push(file);
    packages.set(directory, entries);
  }
  for (const [directory, entries] of packages) {
    const manifest: unknown = JSON.parse(
      NodeFS.readFileSync(NodePath.join(directory, "package.json"), "utf8"),
    );
    const command =
      directory !== root &&
      typeof manifest === "object" &&
      manifest !== null &&
      "scripts" in manifest &&
      typeof manifest.scripts === "object" &&
      manifest.scripts !== null &&
      "test" in manifest.scripts &&
      typeof manifest.scripts.test === "string"
        ? manifest.scripts.test
        : "vp test run";
    if (!command.startsWith("vp test run")) {
      throw new Error(`Unsupported test command in ${directory}`);
    }
    const cacheable = entries.filter((file) => !uncached.has(file));
    const groups: Array<Array<string>> = [];
    for (let index = 0; index < cacheable.length; index += request.groupSize) {
      groups.push(cacheable.slice(index, index + request.groupSize));
    }
    groups.push(...entries.filter((file) => uncached.has(file)).map((file) => [file]));
    for (const group of groups) {
      const key = NodeCrypto.createHash("sha256").update(group.join("\0")).digest("hex");
      const args = group.map((file) => {
        const relative = NodePath.relative(directory, NodePath.join(root, file));
        return `'${normalizeTestPath(relative).replaceAll("'", "'\"'\"'")}'`;
      });
      tasks[`test-cache:${key}`] = {
        dependsOn: [runTask],
        command: `${command} ${args.join(" ")}`,
        ...(directory === root ? {} : { cwd: NodePath.relative(root, directory) }),
        cache: uncached.has(group[0]!)
          ? false
          : {
              // Vitest reads and rewrites these caches while running otherwise unchanged tests.
              input: [
                { auto: true },
                "!**/node_modules/.vite/**",
                "!**/node_modules/.vitest-cache/**",
              ],
              output: [],
            },
      };
    }
  }
  return {
    ...tasks,
    [runTask]: { command: runCommand(request.run), cache: false },
    "test-cache": { command: 'node -e ""', dependsOn: Object.keys(tasks), cache: false },
  };
}
