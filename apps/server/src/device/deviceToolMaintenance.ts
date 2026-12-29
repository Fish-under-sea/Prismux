// @effect-diagnostics globalJsonInEffect:off - JSON string literals safely embed paths and arguments in generated JavaScript.
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as ProcessRunner from "../processRunner.ts";
import { AGENT_DEVICE_VERSION, DEVICE_HUB_VERSION } from "./DeviceToolchain.ts";

export const deviceToolMaintenanceScript = String.raw`
const maintenanceFs = require('node:fs/promises');
const maintenancePath = require('node:path');
const maintenanceAlive = pid => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
};
const maintenanceScanProcesses = () => new Promise(resolve => {
  const cp = require('node:child_process');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const command = process.platform === 'win32' ? 'powershell.exe' : 'ps';
  const args = process.platform === 'win32'
    ? ['-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process | Select-Object -ExpandProperty CommandLine']
    : ['-ax', '-o', 'command='];
  let settled = false;
  let child;
  const finish = value => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve(value);
  };
  const timer = setTimeout(() => {
    if (settled) return;
    if (process.platform === 'win32' && child && child.pid) {
      cp.execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000, env }, () => {
        try { child.kill('SIGKILL'); } catch {}
        finish(null);
      });
    } else {
      try { child && child.kill('SIGKILL'); } catch {}
      finish(null);
    }
  }, 10000);
  timer.unref?.();
  try {
    child = cp.execFile(
      command,
      args,
      { encoding: 'utf8', timeout: 10000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, env },
      (error, stdout) => {
        if (error || !stdout) finish(null);
        else finish(stdout);
      },
    );
  } catch {
    finish(null);
  }
});
async function withToolMaintenance(root, operation) {
  await maintenanceFs.mkdir(root, { recursive: true });
  const lock = maintenancePath.join(root, '.maintenance-lock');
  const nonce = require('node:crypto').randomUUID();
  const ownerFile = process.pid + '.' + nonce + '.json';
  const candidate = lock + '.' + nonce;
  const holder = { pid: process.pid };
  const deadline = Date.now() + 30000;
  const removeEmptyLock = async () => {
    try { await maintenanceFs.rmdir(lock); }
    catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'EPERM', 'EBUSY'].includes(error.code)) throw error; }
  };
  await maintenanceFs.mkdir(candidate);
  try {
    await maintenanceFs.writeFile(maintenancePath.join(candidate, ownerFile), JSON.stringify(holder));
    while (true) {
      try {
        // Publish a populated directory atomically; rename cannot replace another populated lock.
        await maintenanceFs.rename(candidate, lock);
        break;
      }
      catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
        let files = [];
        try { files = await maintenanceFs.readdir(lock); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (files.length === 1) {
          const previousFile = maintenancePath.join(lock, files[0]);
          let previous;
          try { previous = JSON.parse(await maintenanceFs.readFile(previousFile, 'utf8')); } catch {}
          if (Number.isSafeInteger(previous?.pid) && previous.pid > 0 && !maintenanceAlive(previous.pid)) {
            // The unique filename belongs only to that owner. Never unlink a replacement owner's file.
            try { await maintenanceFs.unlink(previousFile); } catch (error) { if (error.code !== 'ENOENT') throw error; }
          }
        }
        // A concurrent acquirer publishes its owner file with the directory, so this cannot remove it.
        await removeEmptyLock();
        if (Date.now() >= deadline) throw Error('Device tool maintenance is locked. Retry when the other operation finishes.');
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    try { return await operation(); }
    finally {
      await maintenanceFs.unlink(maintenancePath.join(lock, ownerFile));
      await removeEmptyLock();
    }
  } finally {
    await maintenanceFs.rm(candidate, { recursive: true, force: true });
  }
}
function pruneTools(root, specs, flat) {
  return withToolMaintenance(root, async () => {
    // Keep installs used by any running helper, including older releases.
    const scanStdout = await maintenanceScanProcesses();
    if (!scanStdout) return;
    for (const [name, required] of specs) {
      const parent = flat ? root : maintenancePath.join(root, name);
      let names;
      try { names = await maintenanceFs.readdir(parent); } catch { continue; }
      const completed = [];
      for (const item of names) {
        const version = flat ? (item.startsWith(name + '@') ? item.slice(name.length + 1) : '') : item;
        if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/.test(version)) continue;
        const directory = maintenancePath.join(parent, item);
        try {
          if (!(await maintenanceFs.lstat(directory)).isDirectory()) continue;
          const sentinel = maintenancePath.join(directory, '.install-complete');
          if ((await maintenanceFs.readFile(sentinel, 'utf8')).trim() !== version) continue;
          completed.push({ version, directory, modified: (await maintenanceFs.stat(sentinel)).mtimeMs });
        } catch {}
      }
      // Never prune until the required install has completed. Retain the last other successful install.
      if (!completed.some(value => value.version === required)) continue;
      const previous = completed.filter(value => value.version !== required).sort((a, b) => b.modified - a.modified || b.version.localeCompare(a.version, 'en', { numeric: true }))[0]?.version;
      for (const { version, directory } of completed) {
        if (version === required || version === previous || scanStdout.includes(directory + maintenancePath.sep)) continue;
        await maintenanceFs.rm(directory, { recursive: true, force: true });
      }
    }
  });
}
`;

class DeviceToolMaintenanceError extends Schema.TaggedError<DeviceToolMaintenanceError>()(
  "DeviceToolMaintenanceError",
  {
    operation: Schema.Literal("prune"),
    tool: Schema.Literals(["hub", "agent"]),
    exitCode: Schema.NullOr(Schema.Int),
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Device tool ${this.operation} failed for ${this.tool} (exit code ${this.exitCode ?? "unknown"}).`;
  }
}

const runMaintenance = Effect.fn("DeviceToolchain.maintenance")(function* (
  nodePath: string,
  script: string,
  operation: "prune",
  tool: "hub" | "agent",
) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const result = yield* runner.run({
    command: nodePath,
    args: [
      "-e",
      deviceToolMaintenanceScript +
        "\n" +
        script +
        ".catch(error => { console.error(error.message); process.exitCode = 1; });",
    ],
  });
  if (result.code !== 0)
    return yield* new DeviceToolMaintenanceError({
      operation,
      tool,
      exitCode: result.code,
      cause: result,
    });
});

export const pruneLocalDeviceTools = Effect.fn("DeviceToolchain.prune")(function* (
  baseDir: string,
  nodePath: string,
  tool: "hub" | "agent",
) {
  const path = yield* Path.Path;
  yield* runMaintenance(
    nodePath,
    `pruneTools(${JSON.stringify(path.join(baseDir, "tools"))}, ${JSON.stringify(tool === "hub" ? [["expo-device-hub", DEVICE_HUB_VERSION]] : [["agent-device", AGENT_DEVICE_VERSION]])}, false)`,
    "prune",
    tool,
  );
});
