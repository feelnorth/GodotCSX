import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const BYTES_PER_MB = 1048576;
const toMB = bytes => Number((bytes / BYTES_PER_MB).toFixed(3));
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function readArgument(name, fallback) {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : process.argv[index + 1];
}

const route = readArgument('--route', 'unknown');
const testUrl = readArgument('--url');
const outputPath = readArgument('--output');
const outputRoot = readArgument('--output-root');
const workerOutputName = readArgument('--worker-output-name', 'chrome-minigame-worker.raw.json');
const packageDirectory = readArgument('--package-directory');
const webDirectory = readArgument('--web-directory');
const chromeEndpoint = readArgument('--chrome-endpoint', 'http://127.0.0.1:9223');
const timeoutMs = Number(readArgument('--timeout-ms', '90000'));
const hostProfile = readArgument('--host-profile', 'auto');
const aotStrip = process.argv.includes('--aot-strip');
const faultInjection = process.argv.includes('--fault-injection');
const requireStage1015 = process.argv.includes('--require-stage1-015');
const requireStage2001 = process.argv.includes('--require-stage2-001');
const commercial = process.argv.includes('--commercial');
const dataPatchUrl = readArgument('--data-patch-url', '');
const dataPatchPubkey = readArgument('--data-patch-pubkey', '');
const waitMarker = readArgument('--wait-marker', '');
const triggerLifecycle = process.argv.includes('--trigger-lifecycle');
const autoPlayRounds = readArgument('--auto-play-rounds', '');
const autoPlayPauseCycle = process.argv.includes('--auto-play-pause-cycle');
const autoPlayResetSave = process.argv.includes('--auto-play-reset-save');

if (!testUrl || !outputPath || !packageDirectory || !webDirectory) {
  throw new Error('Usage: node run-minigame-chrome-checks.mjs --route <name> --url <url> --output <file> --package-directory <pkg> --web-directory <web> [--output-root <dir>] [--chrome-endpoint <url>] [--aot-strip] [--timeout-ms 90000]');
}

const resolvedOutput = path.resolve(outputPath);
const resolvedOutputRoot = path.resolve(outputRoot || path.dirname(resolvedOutput));
const workerRecordPath = path.resolve(resolvedOutputRoot, workerOutputName);
const resolvedPackageDir = path.resolve(packageDirectory);
const resolvedWebDir = path.resolve(webDirectory);

const startedAt = new Date().toISOString();
const target = await fetch(`${chromeEndpoint}/json/new?about:blank`, { method: 'PUT' });
if (!target.ok) throw new Error(`Chrome target creation failed with HTTP ${target.status}`);
const page = await target.json();
const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, { once: true });
  socket.addEventListener('error', reject, { once: true });
});

const pageEvents = [];
const pageMemorySamples = [];
const requests = [];
const waiting = new Map();
const requestsById = new Map();
let nextId = 1;
let savedMarkerLine = null;
let saveErrorLine = null;

socket.addEventListener('message', event => {
  const message = JSON.parse(event.data);
  if (message.method === 'Runtime.consoleAPICalled') {
    const values = message.params.args.map(argument => argument.value ?? argument.description ?? null);
    pageEvents.push({
      type: 'console',
      level: message.params.type,
      values,
      timestamp: message.params.timestamp,
    });
    for (const value of values.map(String)) {
      if (value.startsWith('GODOTCSX_MINIGAME_RECORD_SAVED=')) {
        savedMarkerLine = value;
      } else if (value.startsWith('GODOTCSX_MINIGAME_RECORD_ERROR=')) {
        saveErrorLine = value;
      }
    }
  } else if (message.method === 'Runtime.exceptionThrown') {
    pageEvents.push({ type: 'exception', details: message.params.exceptionDetails });
  } else if (message.method === 'Network.requestWillBeSent') {
    const request = { requestId: message.params.requestId, url: message.params.request.url, status: null, error: null };
    requests.push(request);
    requestsById.set(request.requestId, request);
  } else if (message.method === 'Network.responseReceived') {
    const request = requestsById.get(message.params.requestId);
    if (request) request.status = message.params.response.status;
  } else if (message.method === 'Network.loadingFailed') {
    const request = requestsById.get(message.params.requestId);
    if (request) {
      request.error = message.params.errorText;
      request.blockedReason = message.params.blockedReason ?? null;
    }
  }
  if (message.id && waiting.has(message.id)) {
    const pending = waiting.get(message.id);
    waiting.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
    else pending.resolve(message.result);
  }
});

function call(method, params = {}) {
  const id = nextId++;
  socket.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!waiting.has(id)) return;
      waiting.delete(id);
      reject(new Error(`Timed out while waiting for ${method}`));
    }, timeoutMs);
    waiting.set(id, { resolve, reject, timer });
  });
}

try {
  await call('Runtime.enable');
  await call('Page.enable');
  await call('Network.enable');
  await call('Performance.enable');
  await call('Network.setCacheDisabled', { cacheDisabled: true });

  const navigationUrl = new URL(testUrl);
  navigationUrl.searchParams.set('route', route);
  navigationUrl.searchParams.set('aot-strip', aotStrip ? '1' : '0');
  navigationUrl.searchParams.set('host-profile', hostProfile);
  if (faultInjection) navigationUrl.searchParams.set('fault-injection', '1');
  if (requireStage1015) navigationUrl.searchParams.set('require-stage1-015', '1');
  if (requireStage2001) navigationUrl.searchParams.set('require-stage2-001', '1');
  if (commercial) navigationUrl.searchParams.set('commercial', '1');
  if (dataPatchUrl) navigationUrl.searchParams.set('data-patch-url', dataPatchUrl);
  if (dataPatchPubkey) navigationUrl.searchParams.set('data-patch-pubkey', dataPatchPubkey);
  if (waitMarker) navigationUrl.searchParams.set('wait-marker', waitMarker);
  if (triggerLifecycle) navigationUrl.searchParams.set('trigger-lifecycle', '1');
  if (autoPlayRounds) navigationUrl.searchParams.set('auto-play-rounds', String(autoPlayRounds));
  if (autoPlayPauseCycle) navigationUrl.searchParams.set('auto-play-pause-cycle', '1');
  if (autoPlayResetSave) navigationUrl.searchParams.set('auto-play-reset-save', '1');
  navigationUrl.searchParams.set('timeout-ms', String(Math.max(15000, timeoutMs - 10000)));
  navigationUrl.searchParams.set('output', workerOutputName);
  navigationUrl.searchParams.set('run', `minigame-${crypto.randomUUID()}`);

  await call('Page.navigate', { url: navigationUrl.href });

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 250));
    const memResult = await call('Runtime.evaluate', {
      expression: 'JSON.stringify({ elapsedMs: performance.now(), jsHeapUsedBytes: performance.memory?.usedJSHeapSize ?? null, jsHeapTotalBytes: performance.memory?.totalJSHeapSize ?? null })',
      returnByValue: true,
    }).catch(() => null);
    if (typeof memResult?.result?.value === 'string') {
      pageMemorySamples.push(JSON.parse(memResult.result.value));
    }
    if (savedMarkerLine || saveErrorLine) {
      break;
    }
  }

  if (saveErrorLine) {
    throw new Error(`Mini-game worker failed to save record: ${saveErrorLine}`);
  }
  if (!savedMarkerLine) {
    throw new Error(`Timed out waiting for GODOTCSX_MINIGAME_RECORD_SAVED from ${navigationUrl.href}`);
  }

  const workerRecord = JSON.parse(await fs.readFile(workerRecordPath, 'utf8'));
  const browser = await (await fetch(`${chromeEndpoint}/json/version`)).json();

  // Compute on-disk hashes linking packaged mini-game files directly to web build outputs.
  const pkgWasmBrPath = path.join(resolvedPackageDir, 'subpackage', 'godot', 'godot.wasm.br');
  const webWasmPath = path.join(resolvedWebDir, 'godot.wasm');
  const pkgPckCandidate = path.join(resolvedPackageDir, 'subpackage', 'assets', 'godot.pck.bin.txt');
  const pkgPckPath = await fs.access(pkgPckCandidate).then(() => pkgPckCandidate, () => path.join(resolvedPackageDir, 'subpackage', 'assets', 'godot.pck'));
  const webPckPath = path.join(resolvedWebDir, 'godot.pck');
  const pkgRuntimeJsPath = path.join(resolvedPackageDir, 'code', 'godot.runtime.js');
  const webRuntimeJsPath = path.join(resolvedWebDir, 'godot.runtime.js');
  const pkgHostRuntimeJsPath = path.join(resolvedPackageDir, 'code', 'runtime.js');
  const pkgGameJsonPath = path.join(resolvedPackageDir, 'game.json');

  const pkgWasmBrBytes = await fs.readFile(pkgWasmBrPath);
  const pkgWasmDecompressed = zlib.brotliDecompressSync(pkgWasmBrBytes);
  const webWasmBytes = await fs.readFile(webWasmPath);
  const pkgPckBytes = await fs.readFile(pkgPckPath);
  const webPckBytes = await fs.readFile(webPckPath);
  const pkgRuntimeJsBytes = await fs.readFile(pkgRuntimeJsPath);
  const webRuntimeJsBytes = await fs.readFile(webRuntimeJsPath);
  const pkgHostRuntimeJsBytes = await fs.readFile(pkgHostRuntimeJsPath);
  const pkgGameJsonBytes = await fs.readFile(pkgGameJsonPath);

  // Compute canonical full-package fingerprint (covering host JS, game.json, entrypoints, WASM, and PCK)
  // so stale worker logs from older host packages can never be reused for a newer package.
  const excludedFiles = new Set([
    'package-manifest.json',
    'README.md',
    'chrome-host.raw.json',
    'chrome-minigame.raw.json',
    'project.private.config.json',
  ]);
  const enumeratedPkgFiles = [];
  async function walkPackage(dir) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walkPackage(full);
      } else {
        const rel = path.relative(resolvedPackageDir, full).split(path.sep).join('/');
        if (!excludedFiles.has(rel)) {
          const bytes = await fs.readFile(full);
          enumeratedPkgFiles.push({ path: rel, rawBytes: bytes.length, sha256: sha256(bytes) });
        }
      }
    }
  }
  await walkPackage(resolvedPackageDir);
  enumeratedPkgFiles.sort((a, b) => a.path.localeCompare(b.path));
  const packageFingerprint = sha256(
    Buffer.from(enumeratedPkgFiles.map(item => `${item.path}:${item.rawBytes}:${item.sha256.toLowerCase()}`).join('\n'), 'utf8')
  );
  const packageTotalBytes = enumeratedPkgFiles.reduce((sum, item) => sum + item.rawBytes, 0);

  const packageVerification = {
    packageFingerprint,
    packageFileCount: enumeratedPkgFiles.length,
    packageTotalBytes,
    packageTotalMB: toMB(packageTotalBytes),
    packageHostRuntimeJsSha256: sha256(pkgHostRuntimeJsBytes),
    packageGameJsonSha256: sha256(pkgGameJsonBytes),
    packageWasmBrBytes: pkgWasmBrBytes.length,
    packageWasmBrMB: toMB(pkgWasmBrBytes.length),
    packageWasmBrSha256: sha256(pkgWasmBrBytes),
    packageWasmDecompressedBytes: pkgWasmDecompressed.length,
    packageWasmDecompressedMB: toMB(pkgWasmDecompressed.length),
    packageWasmDecompressedSha256: sha256(pkgWasmDecompressed),
    webWasmBytes: webWasmBytes.length,
    webWasmMB: toMB(webWasmBytes.length),
    webWasmSha256: sha256(webWasmBytes),
    wasmDecompressedMatchesWeb: sha256(pkgWasmDecompressed) === sha256(webWasmBytes),
    packagePckBytes: pkgPckBytes.length,
    packagePckMB: toMB(pkgPckBytes.length),
    packagePckSha256: sha256(pkgPckBytes),
    webPckSha256: sha256(webPckBytes),
    pckMatchesWeb: sha256(pkgPckBytes) === sha256(webPckBytes),
    packageRuntimeJsBytes: pkgRuntimeJsBytes.length,
    packageRuntimeJsMB: toMB(pkgRuntimeJsBytes.length),
    packageRuntimeJsSha256: sha256(pkgRuntimeJsBytes),
    webRuntimeJsBytes: webRuntimeJsBytes.length,
    webRuntimeJsMB: toMB(webRuntimeJsBytes.length),
    webRuntimeJsSha256: sha256(webRuntimeJsBytes),
  };

  const failedRequests = requests.filter(item => {
    if (!item.error && (item.status === null || item.status < 400)) return false;
    try {
      return path.basename(new URL(item.url).pathname) !== 'favicon.ico';
    } catch {
      return true;
    }
  });
  const pageFatalEvents = pageEvents.filter(item => item.type === 'exception');
  const fatalEvents = [...(workerRecord.fatalEvents || []), ...pageFatalEvents];
  const peakJsHeapUsedBytes = Math.max(
    workerRecord.workerPeakJsHeapUsedBytes || 0,
    workerRecord.peakJsHeapUsedBytes || 0,
    ...pageMemorySamples.map(sample => sample.jsHeapUsedBytes || 0)
  );
  const peakWasmMemoryBytes = workerRecord.peakWasmMemoryBytes || 0;

  const mergedRecord = {
    unitStandard: 'MB (1 MB = 1,048,576 bytes)',
    environment: workerRecord.environment || 'Chrome worker with simulated WeChat APIs',
    route,
    aotStrip,
    runtimeVariant: workerRecord.runtimeVariant,
    requestedHostProfile: workerRecord.requestedHostProfile || hostProfile,
    effectiveHostProfile: workerRecord.effectiveHostProfile || null,
    hostSupportsStage1010: Boolean(workerRecord.hostSupportsStage1010),
    hostSupportsStage1011: Boolean(workerRecord.hostSupportsStage1011),
    audioDriver: workerRecord.audioDriver || null,
    audioCapabilities: workerRecord.audioCapabilities || null,
    hostAudioFirstTriggerStatus: workerRecord.hostAudioFirstTriggerStatus || null,
    hostAudioFirstTriggerLatencyMs: workerRecord.hostAudioFirstTriggerLatencyMs ?? null,
    hostAudioLastRetriggerLatencyMs: workerRecord.hostAudioLastRetriggerLatencyMs ?? null,
    startupTimeline: workerRecord.startupTimeline || null,
    testUrl: navigationUrl.href,
    startedAt,
    finishedAt: new Date().toISOString(),
    browser,
    host: {
      platform: os.platform(),
      release: os.release(),
      architecture: os.arch(),
      cpu: os.cpus()[0].model,
      logicalCpuCount: os.cpus().length,
      totalMemoryBytes: os.totalmem(),
      totalMemoryMB: toMB(os.totalmem()),
    },
    savedMarkerLine,
    workerRecordFile: path.basename(workerRecordPath),
    checks: workerRecord.checks || {},
    hostMarkers: workerRecord.hostMarkers || [],
    godotMarkers: workerRecord.godotMarkers || [],
    supplementalMarkers: workerRecord.supplementalMarkers || [],
    requiredMarkerCount: workerRecord.requiredMarkerCount || 0,
    sceneCheck: workerRecord.sceneCheck || 'MISSING',
    aotRegisteredModules: workerRecord.aotRegisteredModules || [],
    aotRegisteredCountLine: workerRecord.aotRegisteredCountLine || null,
    nativeEntryLine: workerRecord.nativeEntryLine || null,
    wasmMemorySamples: workerRecord.wasmMemorySamples || [],
    peakWasmMemoryBytes,
    peakWasmMemoryMB: toMB(peakWasmMemoryBytes),
    workerPeakJsHeapUsedBytes: workerRecord.workerPeakJsHeapUsedBytes || 0,
    workerPeakJsHeapUsedMB: toMB(workerRecord.workerPeakJsHeapUsedBytes || 0),
    mainPagePeakJsHeapUsedBytes: workerRecord.mainPagePeakJsHeapUsedBytes || 0,
    mainPagePeakJsHeapUsedMB: toMB(workerRecord.mainPagePeakJsHeapUsedBytes || 0),
    peakJsHeapUsedBytes,
    peakJsHeapUsedMB: toMB(peakJsHeapUsedBytes),
    packageVerification,
    fatalEvents,
    error: workerRecord.error || null,
    failedRequests,
    requests,
    events: workerRecord.events || [],
    pageEvents,
    memorySamples: workerRecord.memorySamples || pageMemorySamples,
  };

  await fs.mkdir(path.dirname(resolvedOutput), { recursive: true });
  await fs.writeFile(resolvedOutput, `${JSON.stringify(mergedRecord, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({
    route,
    aotStrip,
    outputPath: resolvedOutput,
    checks: mergedRecord.checks,
    peakWasmMemoryMB: mergedRecord.peakWasmMemoryMB,
    peakJsHeapUsedMB: mergedRecord.peakJsHeapUsedMB,
    wasmDecompressedMatchesWeb: packageVerification.wasmDecompressedMatchesWeb,
    pckMatchesWeb: packageVerification.pckMatchesWeb,
    fatalCount: fatalEvents.length,
    failedRequestCount: failedRequests.length,
  }, null, 2));

  if (
    fatalEvents.length > 0
    || failedRequests.length > 0
    || mergedRecord.error
    || !packageVerification.wasmDecompressedMatchesWeb
    || !packageVerification.pckMatchesWeb
    || Object.values(mergedRecord.checks).some(passed => passed !== true)
  ) {
    throw new Error(`Mini-game Chrome worker checks did not pass. Raw record saved to ${resolvedOutput}`);
  }
} finally {
  await call('Page.close').catch(() => {});
  socket.close();
  for (const pending of waiting.values()) clearTimeout(pending.timer);
}
