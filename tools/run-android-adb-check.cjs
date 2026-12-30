#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { probeAndroidEnvironment } = require('./android-env-probe.cjs');

function parseAdbDevicesOutput(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  const devices = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('List of devices') || line.startsWith('*')) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    devices.push({
      serial: parts[0],
      state: parts[1],
      details: parts.slice(2).join(' '),
    });
  }
  return devices;
}

function listOnlineAdbDevices(adbExe) {
  if (!adbExe) return { adbAvailable: false, allDevices: [], onlineDevices: [], rawOutput: '' };
  const res = spawnSync(adbExe, ['devices', '-l'], { encoding: 'utf8', timeout: 15000 });
  const rawOutput = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  const allDevices = parseAdbDevicesOutput(res.stdout || '');
  const onlineDevices = allDevices.filter(d => d.state === 'device');
  return {
    adbAvailable: res.status === 0,
    allDevices,
    onlineDevices,
    rawOutput,
  };
}

function sleepSync(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(200, end - Date.now()));
  }
}

const BYTES_PER_MB = 1048576;
const toMB = bytes => Number((bytes / BYTES_PER_MB).toFixed(4));

function runAndroidAdbCheck(options = {}) {
  const tStart = Date.now();
  const ifOnline = Boolean(options.ifOnline);
  const projectDir = options.project ? path.resolve(options.project) : null;
  let apkPath = options.apk ? path.resolve(options.apk) : null;
  if (!apkPath && projectDir && fs.existsSync(projectDir)) {
    const searchDirs = [
      path.join(projectDir, 'build', 'android'),
      path.join(projectDir, 'dist', 'android'),
      projectDir,
    ];
    for (const d of searchDirs) {
      if (!fs.existsSync(d)) continue;
      const found = fs.readdirSync(d).find(f => f.toLowerCase().endsWith('.apk'));
      if (found) { apkPath = path.join(d, found); break; }
    }
  }
  const apkReady = Boolean(apkPath && fs.existsSync(apkPath));
  const apkSizeMB = apkReady ? toMB(fs.statSync(apkPath).size) : 0;
  const packageId = options.packageName || options.packageId || 'com.godotcsx.arena3dandroid';
  const activity = options.activity || 'com.godot.game.GodotApp';
  const waitMarker = options.waitMarker || 'STAGE3_003_ANDROID_RUN=PASS';
  const reversePort = options.reversePort ? Number(options.reversePort) : 0;
  const timeoutMs = Number(options.timeoutMs || 60000);

  const env = probeAndroidEnvironment({ sdkRoot: options.androidSdk });
  const adbExe = options.adb || env.adb;
  const probe = listOnlineAdbDevices(adbExe);

  if (!adbExe || probe.onlineDevices.length === 0) {
    const result = {
      status: ifOnline ? 'offline_skipped' : 'failed_no_device',
      passed: ifOnline,
      ifOnline,
      apkPath: apkReady ? apkPath : null,
      apkReady,
      apkSizeMB,
      unitStandard: 'MB (1 MB = 1,048,576 bytes), ms',
      adbPath: adbExe || null,
      adbAvailable: probe.adbAvailable,
      onlineDevices: 0,
      allDevices: probe.allDevices,
      reversePort: reversePort || null,
      markerFound: false,
      elapsedMs: Date.now() - tStart,
      note: 'No online Android device/emulator detected via adb devices; offline ELF + signed APK unpack verification stands, and real-device logcat verification can be re-run immediately when a device/emulator is online.',
    };
    if (options.output) {
      fs.mkdirSync(path.dirname(path.resolve(options.output)), { recursive: true });
      fs.writeFileSync(path.resolve(options.output), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
    }
    return result;
  }

  if (!apkReady) {
    throw new Error(`--apk file is required when an Android device is online (got '${apkPath}')`);
  }

  const serial = options.serial || probe.onlineDevices[0].serial;
  const adbRun = (args, timeout = 60000) => spawnSync(adbExe, ['-s', serial, ...args], { encoding: 'utf8', timeout });

  let reverseConfigured = false;
  if (reversePort > 0) {
    const rev = adbRun(['reverse', `tcp:${reversePort}`, `tcp:${reversePort}`], 15000);
    reverseConfigured = rev.status === 0;
  }

  adbRun(['logcat', '-c'], 15000);
  const installRes = adbRun(['install', '-r', apkPath], 120000);
  if (installRes.status !== 0) {
    throw new Error(`adb install failed on ${serial}:\n${installRes.stdout}\n${installRes.stderr}`);
  }

  const startRes = adbRun(['shell', 'am', 'start', '-W', '-n', `${packageId}/${activity}`], 30000);
  if (startRes.status !== 0) {
    throw new Error(`adb am start failed on ${serial}:\n${startRes.stdout}\n${startRes.stderr}`);
  }

  const deadline = Date.now() + timeoutMs;
  let markerFound = false;
  let capturedLogcat = '';
  while (Date.now() < deadline) {
    const lc = adbRun(['logcat', '-d', '-s', 'godot:V', 'GodotCSX:V', 'AndroidRuntime:E'], 15000);
    capturedLogcat = lc.stdout || '';
    if (capturedLogcat.includes(waitMarker)) {
      markerFound = true;
      break;
    }
    sleepSync(1000);
  }

  adbRun(['shell', 'am', 'force-stop', packageId], 15000);

  const result = {
    status: markerFound ? 'passed' : 'failed_marker_timeout',
    passed: markerFound,
    ifOnline,
    adbPath: adbExe,
    adbAvailable: true,
    serial,
    apkPath,
    apkReady: true,
    apkSizeMB,
    reversePort: reversePort || null,
    reverseConfigured,
    unitStandard: 'MB (1 MB = 1,048,576 bytes), ms',
    onlineDevices: probe.onlineDevices.length,
    allDevices: probe.allDevices,
    packageId,
    waitMarker,
    markerFound,
    elapsedMs: Date.now() - tStart,
    logcatExcerpt: capturedLogcat.slice(-8000),
  };

  if (options.output) {
    fs.mkdirSync(path.dirname(path.resolve(options.output)), { recursive: true });
    fs.writeFileSync(path.resolve(options.output), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  }
  return result;
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--if-online') opts.ifOnline = true;
    else if (a === '--apk' && argv[i + 1]) opts.apk = argv[++i];
    else if (a.startsWith('--apk=')) opts.apk = a.slice('--apk='.length);
    else if (a === '--project' && argv[i + 1]) opts.project = argv[++i];
    else if (a.startsWith('--project=')) opts.project = a.slice('--project='.length);
    else if ((a === '--package-id' || a === '--package-name') && argv[i + 1]) opts.packageId = argv[++i];
    else if (a.startsWith('--package-id=')) opts.packageId = a.slice('--package-id='.length);
    else if (a.startsWith('--package-name=')) opts.packageId = a.slice('--package-name='.length);
    else if (a === '--reverse-port' && argv[i + 1]) opts.reversePort = Number(argv[++i]);
    else if (a.startsWith('--reverse-port=')) opts.reversePort = Number(a.slice('--reverse-port='.length));
    else if (a === '--wait-marker' && argv[i + 1]) opts.waitMarker = argv[++i];
    else if (a.startsWith('--wait-marker=')) opts.waitMarker = a.slice('--wait-marker='.length);
    else if (a === '--timeout-ms' && argv[i + 1]) opts.timeoutMs = Number(argv[++i]);
    else if (a.startsWith('--timeout-ms=')) opts.timeoutMs = Number(a.slice('--timeout-ms='.length));
    else if (a === '--serial' && argv[i + 1]) opts.serial = argv[++i];
    else if (a === '--output' && argv[i + 1]) opts.output = argv[++i];
    else if (a.startsWith('--output=')) opts.output = a.slice('--output='.length);
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

if (require.main === module) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const res = runAndroidAdbCheck(opts);
    console.log(JSON.stringify(res, null, 2));
    if (!res.passed) process.exit(1);
  } catch (err) {
    console.error(`[run-android-adb-check] ERROR: ${err.message || err}`);
    process.exit(1);
  }
}

module.exports = {
  parseAdbDevicesOutput,
  listOnlineAdbDevices,
  runAndroidAdbCheck,
};
