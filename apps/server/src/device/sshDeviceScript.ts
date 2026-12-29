import { deviceToolMaintenanceScript } from "./deviceToolMaintenance.ts";
import { AGENT_DEVICE_VERSION, DEVICE_HUB_VERSION } from "./DeviceToolchain.ts";

export const quoteRemoteArg = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;

export const remoteDeviceEnvironment = `export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
if [ -z "$ANDROID_HOME" ]; then
  if [ -n "$ANDROID_SDK_ROOT" ]; then export ANDROID_HOME="$ANDROID_SDK_ROOT";
  elif [ -d "$HOME/Library/Android/sdk" ]; then export ANDROID_HOME="$HOME/Library/Android/sdk";
  elif [ -d "$HOME/Android/Sdk" ]; then export ANDROID_HOME="$HOME/Android/Sdk"; fi
fi
if [ -n "$ANDROID_HOME" ]; then export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$PATH"; fi
if [ -z "$JAVA_HOME" ] && ! command -v java >/dev/null 2>&1; then
  for device_java_home in "$HOME/.local/opt/android-studio/jbr" /opt/android-studio/jbr /Applications/Android\\ Studio.app/Contents/jbr "$HOME/Applications/Android Studio.app/Contents/jbr"; do
    if [ -x "$device_java_home/bin/java" ]; then export JAVA_HOME="$device_java_home"; break; fi
  done
fi
if [ -n "$JAVA_HOME" ]; then export PATH="$JAVA_HOME/bin:$PATH"; fi
`;

/** Runs on the host and returns host-local paths. */
export const remoteDeviceScript = (
  owner: string,
  mode: "probe" | "start" | "agent-start" | "stop-agent" | "stop",
) =>
  `
const owner = ${JSON.stringify(owner)};
const mode = ${JSON.stringify(mode)};
const hubVersion = ${JSON.stringify(DEVICE_HUB_VERSION)};
const agentVersion = ${JSON.stringify(AGENT_DEVICE_VERSION)};
` +
  deviceToolMaintenanceScript +
  String.raw`
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const root = path.join(os.homedir(), '.prismux', 'device');
const state = path.join(root, 'hosts', owner);
const exists = async (file) => { try { await fs.access(file); return true; } catch { return false; } };
const run = (command, args, options = {}) => new Promise(resolve => {
  const timeout = options.timeout ?? 30000;
  const maxBuffer = options.maxBuffer ?? 2 * 1024 * 1024;
  const env = { ...(options.env ?? process.env) };
  delete env.ELECTRON_RUN_AS_NODE;
  let settled = false;
  let timedOut = false;
  let stdout = '';
  let stderr = '';
  let error = null;
  let child;
  const finish = (status) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    resolve({ status, stdout, stderr, error });
  };
  const timer = timeout > 0 ? setTimeout(() => {
    if (settled) return;
    timedOut = true;
    error = Object.assign(new Error('Command timed out after ' + timeout + 'ms'), { code: 'ETIMEDOUT' });
    if (process.platform === 'win32' && child && child.pid) {
      execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000, env }, () => {
        try { child.kill('SIGKILL'); } catch {}
        finish(null);
      });
    } else {
      try { child && child.kill('SIGKILL'); } catch {}
      finish(null);
    }
  }, timeout) : null;
  timer?.unref?.();
  try {
    child = spawn(command, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (cause) {
    error = cause;
    finish(null);
    return;
  }
  let outBytes = 0;
  let errBytes = 0;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    if (outBytes >= maxBuffer) return;
    const remain = maxBuffer - outBytes;
    const slice = chunk.length > remain ? chunk.slice(0, remain) : chunk;
    stdout += slice;
    outBytes += Buffer.byteLength(slice, 'utf8');
  });
  child.stderr.on('data', chunk => {
    if (errBytes >= maxBuffer) return;
    const remain = maxBuffer - errBytes;
    const slice = chunk.length > remain ? chunk.slice(0, remain) : chunk;
    stderr += slice;
    errBytes += Buffer.byteLength(slice, 'utf8');
  });
  child.once('error', cause => {
    if (!error) error = cause;
  });
  child.once('exit', () => {
    if (timedOut) {
      child.stdout.destroy();
      child.stderr.destroy();
    }
  });
  child.once('close', code => {
    finish(timedOut || error ? null : code);
  });
});
const read = async (file) => { try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return null; } };
const write = async (file, value) => { const tmp = file + '.' + process.pid + '.' + crypto.randomUUID(); await fs.writeFile(tmp, JSON.stringify(value), { mode: 0o600 }); await fs.rename(tmp, file); };
const toolVersions = async (name, requiredVersion, entry, record) => {
  const directory = path.join(root, 'tools');
  const prefix = name + '@';
  let names = [];
  try { names = await fs.readdir(directory); } catch (error) { if (error.code !== 'ENOENT') return null; }
  let unreadable = false;
  const installedVersions = [];
  for (const item of names) {
    if (!item.startsWith(prefix)) continue;
    const version = item.slice(prefix.length);
    if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/.test(version)) continue;
    const dir = path.join(directory, prefix + version);
    try {
      if ((await fs.readFile(path.join(dir, '.install-complete'), 'utf8')).trim() === version && await exists(path.join(dir, 'node_modules', name, entry))) {
        installedVersions.push(version);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') unreadable = true;
    }
  }
  installedVersions.sort();
  if (unreadable) return null;
  let runningVersion = null;
  if (record?.entryPath && record?.pid) {
    const command = (await run('ps', ['-p', String(record.pid), '-o', 'command='])).stdout || '';
    runningVersion = installedVersions.find(version => {
      const install = path.join(directory, prefix + version);
      return record.entryPath === path.join(install, 'node_modules', name, entry) && command.includes(install + path.sep);
    }) ?? null;
  }
  return { requiredVersion, installedVersions, runningVersion };
};
const versions = async () => {
  const [hubRecord, agentRecord, daemonRecord] = await Promise.all([
    read(path.join(state, 'hub.json')),
    read(path.join(state, 'agent.json')),
    read(path.join(state, 'daemon.json')),
  ]);
  const [hub, agent] = await Promise.all([
    toolVersions('expo-device-hub', hubVersion, 'dist/server/cli.mjs', hubRecord),
    toolVersions('agent-device', agentVersion, 'bin/agent-device.mjs', { ...agentRecord, ...daemonRecord }),
  ]);
  return hub && agent ? { hub, agent } : undefined;
};
const stopHub = async hub => {
  if (!hub || hub.owner !== owner) return;
  const command = (await run('ps', ['-p', String(hub.pid), '-o', 'command='])).stdout || '';
  if (command.includes(hub.entryPath) && command.includes(String(hub.port))) {
    try { process.kill(hub.pid, 'SIGTERM'); } catch {}
  }
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const healthy = async (port, route) => { try { return (await fetch('http://127.0.0.1:' + port + route, { signal: AbortSignal.timeout(2000) })).ok; } catch { return false; } };
const port = () => new Promise((resolve, reject) => { const server = net.createServer(); server.once('error', reject); server.listen(0, '127.0.0.1', () => { const value = server.address().port; server.close(() => resolve(value)); }); });
async function acquireLock(lock, complete = async () => false) {
  const deadline = Date.now() + 600000;
  const token = process.pid + ':' + crypto.randomUUID();
  const readOwner = async () => { try { return await fs.readlink(lock); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
  while (true) {
    try {
      // Publishing the PID and token is atomic; suspension cannot leave an incomplete owner.
      await fs.symlink(token, lock);
      return async () => { if (await readOwner() === token) await fs.unlink(lock); };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (await complete()) return null;
      const previous = await readOwner();
      if (previous === null) continue;
      const pid = Number(previous.split(':')[0]);
      if (!Number.isSafeInteger(pid) || pid <= 0) throw Error('Invalid device lock at ' + lock);
      try { process.kill(pid, 0); } catch (error) {
        if (error.code === 'ESRCH' && await readOwner() === previous) {
          try { await fs.unlink(lock); } catch (error) { if (error.code !== 'ENOENT') throw error; }
          continue;
        }
      }
      if (Date.now() > deadline) throw Error('Device operation is locked at ' + lock + '. Check the other installer before removing the lock.');
      await sleep(500);
    }
  }
}
async function install(name, version, entry) {
  const dir = path.join(root, 'tools', name + '@' + version);
  const file = path.join(dir, 'node_modules', name, entry);
  const complete = async () => {
    if (!(await exists(file))) return false;
    const sentinel = path.join(dir, '.install-complete');
    try { return (await fs.readFile(sentinel, 'utf8')).trim() === version; } catch { return false; }
  };
  if (await complete()) return file;
  await fs.mkdir(path.dirname(dir), { recursive: true });
  const lock = dir + '.lock';
  const release = await acquireLock(lock, complete);
  if (!release) return file;
  let staging;
  try {
    if (await complete()) return file;
    staging = await fs.mkdtemp(path.join(path.dirname(dir), '.install-'));
    const result = await run('npm', ['install', '--prefix', staging, '--no-fund', '--no-audit', name + '@' + version], { timeout: 600000, maxBuffer: 8 * 1024 * 1024 });
    if (result.status !== 0) throw Error('Installing ' + name + ': ' + (result.error?.message || result.stderr?.slice(-2000)));
    if (!(await exists(path.join(staging, 'node_modules', name, entry)))) throw Error('Missing installed entry for ' + name);
    await fs.writeFile(path.join(staging, '.install-complete'), version);
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rename(staging, dir);
    return file;
  } finally {
    if (staging) await fs.rm(staging, { recursive: true, force: true });
    await release();
  }
}
(async () => {
  const ios = process.platform === 'darwin' && (await run('xcrun', ['simctl', 'help'])).status === 0;
  // The SSH shell setup chose ANDROID_HOME, so later commands use the SDK accepted here.
  const sdk = process.env.ANDROID_HOME;
  const executable = async (relative) => {
    try {
      const file = path.join(sdk, relative);
      await fs.access(file, fs.constants.X_OK);
      return (await fs.stat(file)).isFile();
    } catch {
      return false;
    }
  };
  let androidReason = null;
  if (!sdk) androidReason = 'Android SDK was not found. Install it with Android Studio or set ANDROID_HOME on the SSH host.';
  else if (!(await executable('platform-tools/adb'))) androidReason = 'Android SDK Platform-Tools are missing from ' + sdk + '. Install them in Android Studio SDK Manager.';
  else if (!(await executable('emulator/emulator'))) androidReason = 'Android Emulator is missing from ' + sdk + '. Install it in Android Studio SDK Manager.';
  else if (!(await executable('cmdline-tools/latest/bin/avdmanager'))) androidReason = 'Android SDK Command-line Tools (latest) are missing from ' + sdk + '. Install them in Android Studio SDK Manager.';
  else if ((await run(path.join(sdk, 'platform-tools', 'adb'), ['version'])).status !== 0) androidReason = 'adb in ' + sdk + ' failed to run. Reinstall Android SDK Platform-Tools.';
  const android = androidReason === null;
  const platforms = [
    { platform: 'ios', available: ios, ...(!ios ? { reason: 'iOS needs macOS with Xcode and working xcrun simctl.' } : {}) },
    { platform: 'android', available: android, ...(!android ? { reason: androidReason } : {}) },
  ];
  if (mode === 'probe') {
    const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
    if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 12)) throw Error('Node 22.12 or newer is required on the device host.');
    if ((await run('npm', ['--version'])).status !== 0) throw Error('npm is missing from the non-interactive SSH PATH.');
    console.log(JSON.stringify({ nodePath: process.execPath, platforms, tools: await versions() })); return;
  }
  await fs.mkdir(state, { recursive: true, mode: 0o700 });
  // Serialize starts and stops for this environment/host owner, including agent startup.
  const hostLock = path.join(state, 'runtime.lock');
  const releaseHost = await acquireLock(hostLock);
  try {
  const hubFile = path.join(state, 'hub.json');
  const daemonFile = path.join(state, 'daemon.json');
  const agentFile = path.join(state, 'agent.json');
  const stopAgent = async () => {
    const entry = (await read(agentFile))?.entryPath || path.join(root, 'tools', 'agent-device@' + agentVersion, 'node_modules', 'agent-device', 'bin', 'agent-device.mjs');
    if (await exists(entry)) return (await run(process.execPath, [entry, 'daemon', 'stop', '--state-dir', state])).status === 0;
    // A running daemon outlives its deleted CLI, so without one only a recorded pid that is gone counts as stopped.
    const pid = (await read(daemonFile))?.pid;
    return Number.isSafeInteger(pid) && pid > 0 && !maintenanceAlive(pid);
  };
  if (mode === 'stop' || mode === 'stop-agent') {
    const hub = await read(hubFile);
    if (mode === 'stop' && hub && hub.owner === owner) {
      await stopHub(hub);
      await fs.rm(hubFile, { force: true });
    }
    await stopAgent();
    return;
  }
  // A start without agent tools means the server holds no claims, so a daemon still here is
  // orphaned. Agent access was turned off while the tunnel was down, or a server crashed.
  // Close skips the release when start returns no endpoint, so the claims must end here.
  if (mode === 'start' && await read(daemonFile)) {
    if (!(await stopAgent())) throw Error('Could not stop the agent-device daemon in ' + state);
    await fs.rm(daemonFile, { force: true });
  }
  if (!ios && !android) throw Error(platforms.map(p => p.reason).join(' '));
  await fs.mkdir(state, { recursive: true, mode: 0o700 });
  const hubEntry = await install('expo-device-hub', hubVersion, 'dist/server/cli.mjs');
  // Only a Mac can list Apple simulators. Recording the filter replaces hubs started without it.
  const hubPlatform = process.platform === 'darwin' ? undefined : 'android';
  const cameraArgs = [];
  if (android) {
    for (const facing of ['front', 'back']) {
      const emulator = process.env.ANDROID_HOME ? path.join(process.env.ANDROID_HOME, 'emulator', 'emulator') : 'emulator';
      const help = await run(emulator, ['-help-camera-' + facing], { timeout: 5000 });
      const text = (help.stdout || '') + '\n' + (help.stderr || '');
      // The hub's imagefile camera mode is not supported by every installed SDK emulator.
      if (help.status === 0 && /\bemulated\b/.test(text) && !/\bimagefile\b/.test(text)) {
        cameraArgs.push('-camera-' + facing, 'emulated');
      }
    }
  }
  const emulatorExtraArgs = [cameraArgs.join(' '), process.env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS].filter(Boolean).join(' ');
  let hub = await read(hubFile);
  if (!hub || hub.owner !== owner || hub.entryPath !== hubEntry || hub.platform !== hubPlatform || hub.emulatorExtraArgs !== emulatorExtraArgs || !(await healthy(hub.port, '/readyz'))) {
    await stopHub(hub);
    for (let attempt = 0; attempt < 5; attempt++) {
      const hubPort = await port();
      const logHandle = await fs.open(path.join(state, 'hub.log'), 'a');
      let child;
      try {
        child = spawn(process.execPath, [hubEntry, '--port', String(hubPort), '--host', '127.0.0.1', '--hide-sidebar', '--hide-boot-device', ...(hubPlatform ? ['--platform', hubPlatform] : [])], {
          cwd: state, detached: true, stdio: ['ignore', logHandle.fd, logHandle.fd], env: { ...process.env, EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: emulatorExtraArgs, FORCE_COLOR: '0', NO_COLOR: '1' },
        });
        await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
      }
      finally { await logHandle.close(); }
      child.unref();
      hub = { owner, pid: child.pid, port: hubPort, entryPath: hubEntry, platform: hubPlatform, emulatorExtraArgs };
      await write(hubFile, hub);
      const deadline = Date.now() + 30000;
      let listening = false;
      while (child.exitCode === null && child.signalCode === null) {
        if (await healthy(hub.port, '/readyz')) { listening = true; break; }
        if (Date.now() > deadline) { await stopHub(hub); throw Error('Device hub did not become ready. See ' + path.join(state, 'hub.log')); }
        await sleep(200);
      }
      if (listening) break;
      // Port reservation and binding happen in different processes. Retry an early exit with a fresh port.
      await fs.rm(hubFile, { force: true });
      if (attempt === 4) throw Error('Device hub exited before becoming ready. See ' + path.join(state, 'hub.log'));
    }
  }
  let agentResult = {};
  if (mode === 'agent-start') {
  const agentEntry = await install('agent-device', agentVersion, 'bin/agent-device.mjs');
  const previousAgent = (await read(agentFile))?.entryPath;
  let daemon = await read(daemonFile);
  if (daemon && (previousAgent !== agentEntry || !(await healthy(daemon.httpPort, '/health')))) {
    const stopped = await run(process.execPath, [previousAgent || agentEntry, 'daemon', 'stop', '--state-dir', state]);
    if (stopped.status !== 0) throw Error('Could not stop the previous agent-device version.');
    await fs.rm(daemonFile, { force: true });
    daemon = null;
  }
  if (!daemon) {
    await fs.rm(daemonFile, { force: true });
    const env = { ...process.env, AGENT_DEVICE_STATE_DIR: state, AGENT_DEVICE_DAEMON_SERVER_MODE: 'http', AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '0', AGENT_DEVICE_NO_UPDATE_NOTIFIER: '1' };
    delete env.AGENT_DEVICE_DAEMON_BASE_URL; delete env.AGENT_DEVICE_DAEMON_AUTH_TOKEN; delete env.AGENT_DEVICE_CONFIG;
    await run(process.execPath, [agentEntry, 'devices', '--json'], { env });
    daemon = await read(daemonFile);
  }
  if (!daemon || !(await healthy(daemon.httpPort, '/health'))) throw Error('agent-device daemon did not become ready in ' + state);
  await write(agentFile, { entryPath: agentEntry });
  agentResult = { daemonPort: daemon.httpPort, token: daemon.token, entryPath: agentEntry };
  }
  const vendor = path.resolve(path.dirname(hubEntry), '../../vendor/serve-sim/dist');
  const optional = async file => (await exists(file)) ? file : null;
  await pruneTools(path.join(root, 'tools'), [['expo-device-hub', hubVersion], ...(mode === 'agent-start' ? [['agent-device', agentVersion]] : [])], true).catch(() => {});
  const [serveSimAxSettings, serveSimCli, resolvedTools] = await Promise.all([
    optional(path.join(vendor, 'simax/serve-sim-ax-settings')),
    optional(path.join(vendor, 'serve-sim.js')),
    versions(),
  ]);
  console.log(JSON.stringify({ nodePath: process.execPath, platforms, tools: resolvedTools, hubPort: hub.port, ...agentResult,
    helpers: { serveSimAxSettings, serveSimCli } }));
  } finally { await releaseHost(); }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
`;
