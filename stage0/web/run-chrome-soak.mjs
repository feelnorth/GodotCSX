import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const BYTES_PER_MB = 1048576;
const toMB = bytes => (typeof bytes === 'number' && Number.isFinite(bytes)) ? Number((bytes / BYTES_PER_MB).toFixed(3)) : null;

function readArgument(name, fallback) {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : process.argv[index + 1];
}

const route = readArgument('--route', 'net10-aot-strip-eh-js');
const testUrl = readArgument('--url');
const outputDir = readArgument('--output-dir');
const chromeEndpoint = readArgument('--chrome-endpoint', 'http://127.0.0.1:9223');
const rounds = Math.max(1, Number(readArgument('--rounds', '300')));
const minSeconds = Math.max(0, Number(readArgument('--min-seconds', '600')));
const warmupRounds = Math.max(1, Number(readArgument('--warmup-rounds', '2')));
const postGc = readArgument('--post-gc', '1') !== '0';
const postTouch = readArgument('--post-touch', '0') === '1';
const stallTimeoutMs = Math.max(15000, Number(readArgument('--stall-timeout-ms', '45000')));
const maxTimeoutMs = Math.max(
  (minSeconds + 180) * 1000,
  Number(readArgument('--timeout-ms', String(Math.max(900000, (minSeconds + 240) * 1000))))
);
const artifactDirectory = readArgument('--artifact-directory');
const viewport = readArgument('--viewport', '1280x800').split('x').map(Number);
const batchId = readArgument('--batch-id', `desktop-soak-${new Date().toISOString().replace(/[:.]/g, '-')}`);
const evidenceRunId = readArgument('--evidence-run-id', crypto.randomUUID());

if (!testUrl || !outputDir) {
  throw new Error('Usage: node run-chrome-soak.mjs --url <url> --output-dir <dir> [--rounds 300] [--min-seconds 600] [--chrome-endpoint http://127.0.0.1:9223]');
}

const resolvedOutDir = path.resolve(outputDir);
await fsp.mkdir(resolvedOutDir, { recursive: true });
const ndjsonPath = path.join(resolvedOutDir, 'soak-rounds.ndjson');
const summaryPath = path.join(resolvedOutDir, 'chrome-soak-summary.json');
fs.writeFileSync(ndjsonPath, '', 'utf8');

const artifacts = [];
const buildIdentity = {};
if (artifactDirectory) {
  for (const name of ['godot.wasm', 'godot.pck', 'godot.js']) {
    const bytes = await fsp.readFile(path.join(artifactDirectory, name));
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');
    artifacts.push({
      name,
      bytes: bytes.length,
      mb: toMB(bytes.length),
      sha256: hash,
    });
    if (name === 'godot.wasm') buildIdentity.wasmSha256 = hash;
    else if (name === 'godot.pck') buildIdentity.pckSha256 = hash;
    else if (name === 'godot.js') buildIdentity.godotJsSha256 = hash;
  }
}

const startedAt = new Date().toISOString();
let nextSeq = 0;
let ndjsonLineCount = 0;
const canonicalHash = crypto.createHash('sha256');
const rawFileHash = crypto.createHash('sha256');

function appendNdjson(obj) {
  const stamped = {
    seq: nextSeq++,
    evidenceRunId,
    ...obj,
  };
  const line = `${JSON.stringify(stamped)}\n`;
  fs.appendFileSync(ndjsonPath, line, 'utf8');
  ndjsonLineCount++;
  rawFileHash.update(line, 'utf8');
  canonicalHash.update(JSON.stringify(stamped) + '\n', 'utf8');
}

appendNdjson({
  type: 'GODOTCSX_SOAK_RUN_HEADER',
  wallIso: startedAt,
  payload: {
    schema: 3,
    evidenceRunId,
    batchId,
    environment: 'desktop-web-chrome',
    route,
    startedAt,
    buildIdentity,
  },
});
const hostSampleStart = performance.now();
let lastCpuTimes = os.cpus().map(cpu => ({ ...cpu.times }));
function sampleHostResources() {
  const cur = os.cpus().map(cpu => ({ ...cpu.times }));
  let total = 0;
  let idle = 0;
  for (let i = 0; i < cur.length; i++) {
    for (const k of Object.keys(cur[i])) total += cur[i][k] - lastCpuTimes[i][k];
    idle += cur[i].idle - lastCpuTimes[i].idle;
  }
  lastCpuTimes = cur;
  const freeBytes = os.freemem();
  return {
    elapsedMs: Number((performance.now() - hostSampleStart).toFixed(3)),
    cpuBusyPercent: total > 0 ? Number((100 * (1 - idle / total)).toFixed(2)) : null,
    freeMemoryBytes: freeBytes,
    freeMemoryMB: toMB(freeBytes),
  };
}

const target = await fetch(`${chromeEndpoint}/json/new?about:blank`, { method: 'PUT' });
if (!target.ok) throw new Error(`Chrome target creation failed with HTTP ${target.status}`);
const page = await target.json();
const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, { once: true });
  socket.addEventListener('error', reject, { once: true });
});

const waiting = new Map();
let nextId = 1;
const requests = [];
const requestsById = new Map();
const fatalEvents = [];
let lastActivityMs = Date.now();
let soakConfig = null;
let soakBaseline = null;
let soakFinal = null;
let soakSummary = null;
let soakPostGc = null;
let soakPassSeen = false;
let soakFailLine = null;
let firstFrameSeen = false;
let enginePassSeen = false;
let aotRegisteredLine = null;
let roundCount = 0;
let heartbeatCount = 0;
let peakWasmMemoryBytes = 0;
let peakJsHeapUsedBytes = 0;
let peakJsHeapRoundPointsBytes = 0;
let baselineJsHeap = null;
let finalJsHeap = null;
let jsHeapEverAvailable = false;
let latestJsHeap = { available: false, usedBytes: null, usedMB: null, totalBytes: null, totalMB: null, source: 'CDP Runtime.getHeapUsage', samplingPoint: 'init', reason: 'not yet sampled' };
let stallDetected = false;
const milestoneLines = [];
let ndjsonWriteChain = Promise.resolve();

const SOAK_PREFIXES = [
  'GODOTCSX_SOAK_CONFIG=',
  'GODOTCSX_SOAK_BASELINE=',
  'GODOTCSX_SOAK_HEARTBEAT=',
  'GODOTCSX_SOAK_ROUND=',
  'GODOTCSX_SOAK_FINAL=',
  'GODOTCSX_SCENE_SOAK_SUMMARY=',
  'GODOTCSX_SOAK_POST_GC=',
  'GODOTCSX_SOAK_READY_FOR_POST_TOUCH=',
  'GODOTCSX_SOAK_POST_TOUCH=',
  'GODOTCSX_CHECK_SCENE_SOAK=',
];

async function sampleJsHeapViaCdp(samplingPoint, isStablePoint) {
  const heapRes = await call('Runtime.getHeapUsage', {}, 5000).catch(() => null);
  if (heapRes && typeof heapRes.usedSize === 'number' && Number.isFinite(heapRes.usedSize)) {
    jsHeapEverAvailable = true;
    const snap = {
      available: true,
      usedBytes: heapRes.usedSize,
      usedMB: toMB(heapRes.usedSize),
      totalBytes: (typeof heapRes.totalSize === 'number' && Number.isFinite(heapRes.totalSize)) ? heapRes.totalSize : null,
      totalMB: (typeof heapRes.totalSize === 'number' && Number.isFinite(heapRes.totalSize)) ? toMB(heapRes.totalSize) : null,
      source: 'CDP Runtime.getHeapUsage',
      samplingPoint,
      reason: null,
    };
    latestJsHeap = snap;
    peakJsHeapUsedBytes = Math.max(peakJsHeapUsedBytes, snap.usedBytes);
    if (isStablePoint) {
      peakJsHeapRoundPointsBytes = Math.max(peakJsHeapRoundPointsBytes, snap.usedBytes);
    }
    return snap;
  }
  const unavailable = {
    available: false,
    usedBytes: null,
    usedMB: null,
    totalBytes: null,
    totalMB: null,
    source: 'CDP Runtime.getHeapUsage',
    samplingPoint,
    reason: 'CDP Runtime.getHeapUsage unavailable or failed',
  };
  latestJsHeap = unavailable;
  return unavailable;
}

const FATAL_RE = /GODOTCSX_\S*=FAIL|Unsupported Mono import|RuntimeError:|out of sync|Uncaught/;

socket.addEventListener('message', event => {
  const message = JSON.parse(event.data);
  if (message.method === 'Runtime.consoleAPICalled') {
    const level = message.params.type;
    const text = message.params.args.map(a => String(a.value ?? a.description ?? '')).join(' ');
    const ts = message.params.timestamp;

    if (text.includes('GODOTCSX_FIRST_FRAME=PASS')) { firstFrameSeen = true; lastActivityMs = Date.now(); milestoneLines.push(text); }
    if (text.includes('GODOTCSX_ENGINE=PASS')) { enginePassSeen = true; lastActivityMs = Date.now(); milestoneLines.push(text); }
    if (text.startsWith('GODOTCSX_AOT_REGISTERED_COUNT=')) { aotRegisteredLine = text; milestoneLines.push(text); }
    if (text.includes('GODOTCSX_CHECK_SCENE_SOAK=PASS')) { soakPassSeen = true; lastActivityMs = Date.now(); milestoneLines.push(text); }
    if (text.includes('GODOTCSX_CHECK_SCENE_SOAK=FAIL')) { soakFailLine = text; }

    if (level === 'error' || FATAL_RE.test(text)) {
      fatalEvents.push({ type: 'console', level, text, timestamp: ts });
    }

    const matchedPrefix = SOAK_PREFIXES.find(p => text.startsWith(p));
    if (matchedPrefix) {
      lastActivityMs = Date.now();
      const type = matchedPrefix.slice(0, -1);
      const rest = text.slice(matchedPrefix.length);
      let payload = null;
      if (rest.startsWith('{')) {
        try { payload = JSON.parse(rest); } catch {}
      }
      if (type === 'GODOTCSX_SOAK_CONFIG') soakConfig = payload;
      else if (type === 'GODOTCSX_SOAK_BASELINE') {
        soakBaseline = payload;
        if (payload && typeof payload.wasm_heap_bytes === 'number') peakWasmMemoryBytes = Math.max(peakWasmMemoryBytes, payload.wasm_heap_bytes);
      } else if (type === 'GODOTCSX_SOAK_HEARTBEAT') {
        heartbeatCount++;
        if (payload && typeof payload.wasm_heap_bytes === 'number') peakWasmMemoryBytes = Math.max(peakWasmMemoryBytes, payload.wasm_heap_bytes);
      } else if (type === 'GODOTCSX_SOAK_ROUND') {
        roundCount++;
        if (payload?.metrics && typeof payload.metrics.wasm_heap_bytes === 'number') {
          peakWasmMemoryBytes = Math.max(peakWasmMemoryBytes, payload.metrics.wasm_heap_bytes);
        }
      } else if (type === 'GODOTCSX_SOAK_FINAL') {
        soakFinal = payload;
        if (payload && typeof payload.wasm_heap_bytes === 'number') peakWasmMemoryBytes = Math.max(peakWasmMemoryBytes, payload.wasm_heap_bytes);
      } else if (type === 'GODOTCSX_SCENE_SOAK_SUMMARY') {
        soakSummary = payload;
        if (payload && typeof payload.peak_wasm_heap_bytes === 'number') peakWasmMemoryBytes = Math.max(peakWasmMemoryBytes, payload.peak_wasm_heap_bytes);
      } else if (type === 'GODOTCSX_SOAK_POST_GC') {
        soakPostGc = payload;
      }

      const wallIso = new Date().toISOString();
      const isStablePoint = (type === 'GODOTCSX_SOAK_BASELINE' || type === 'GODOTCSX_SOAK_ROUND' || type === 'GODOTCSX_SOAK_FINAL');
      const samplingPoint = type === 'GODOTCSX_SOAK_BASELINE'
        ? 'baseline'
        : (type === 'GODOTCSX_SOAK_FINAL' ? 'final' : (type === 'GODOTCSX_SOAK_ROUND' ? 'round' : 'event'));
      const hostRes = isStablePoint ? sampleHostResources() : null;

      ndjsonWriteChain = ndjsonWriteChain.then(async () => {
        const heapSnap = isStablePoint ? await sampleJsHeapViaCdp(samplingPoint, true) : { ...latestJsHeap };
        if (type === 'GODOTCSX_SOAK_BASELINE') baselineJsHeap = heapSnap;
        else if (type === 'GODOTCSX_SOAK_FINAL') finalJsHeap = heapSnap;
        appendNdjson({
          type,
          wallIso,
          cdpTimestamp: ts,
          payload,
          raw: payload ? undefined : text,
          jsHeap: heapSnap,
          host: hostRes,
        });
      }).catch(() => {});
    }
  } else if (message.method === 'Runtime.exceptionThrown') {
    fatalEvents.push({ type: 'exception', details: message.params.exceptionDetails });
  } else if (message.method === 'Network.requestWillBeSent') {
    const req = { requestId: message.params.requestId, url: message.params.request.url, status: null, error: null };
    requests.push(req);
    requestsById.set(req.requestId, req);
  } else if (message.method === 'Network.responseReceived') {
    const req = requestsById.get(message.params.requestId);
    if (req) req.status = message.params.response.status;
  } else if (message.method === 'Network.loadingFailed') {
    const req = requestsById.get(message.params.requestId);
    if (req) {
      req.error = message.params.errorText;
      req.blockedReason = message.params.blockedReason ?? null;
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

function call(method, params = {}, rpcTimeout = 30000) {
  const id = nextId++;
  socket.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!waiting.has(id)) return;
      waiting.delete(id);
      reject(new Error(`Timed out while waiting for ${method}`));
    }, rpcTimeout);
    waiting.set(id, { resolve, reject, timer });
  });
}

try {
  await call('Runtime.enable');
  await call('Page.enable');
  await call('Network.enable');
  await call('Performance.enable');
  await call('Network.setCacheDisabled', { cacheDisabled: true });
  await call('Emulation.setDeviceMetricsOverride', { width: viewport[0], height: viewport[1], deviceScaleFactor: 1, mobile: false });

  const navigationUrl = new URL(testUrl);
  navigationUrl.searchParams.set('run', `soak-${crypto.randomUUID()}`);
  navigationUrl.searchParams.set('scene-soak', '1');
  navigationUrl.searchParams.set('soak-rounds', String(rounds));
  navigationUrl.searchParams.set('soak-min-seconds', String(minSeconds));
  navigationUrl.searchParams.set('soak-warmup-rounds', String(warmupRounds));
  navigationUrl.searchParams.set('soak-post-gc', postGc ? '1' : '0');
  navigationUrl.searchParams.set('soak-post-touch', postTouch ? '1' : '0');
  await call('Page.navigate', { url: navigationUrl.href });

  const deadline = Date.now() + maxTimeoutMs;
  lastActivityMs = Date.now();
  let lastDiscardedRound = 0;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    if (roundCount >= lastDiscardedRound + 10) {
      lastDiscardedRound = roundCount;
      await call('Runtime.discardConsoleEntries', {}, 5000).catch(() => {});
    }
    await sampleJsHeapViaCdp('periodic-1hz', false);

    if (soakPassSeen && (!postGc || soakPostGc)) {
      break;
    }
    if (soakFailLine || fatalEvents.length > 0) {
      break;
    }
    if (Date.now() - lastActivityMs > stallTimeoutMs) {
      stallDetected = true;
      fatalEvents.push({ type: 'stall', message: `No soak heartbeat or round progress for > ${stallTimeoutMs} ms` });
      break;
    }
  }
  await ndjsonWriteChain;

  const browser = await (await fetch(`${chromeEndpoint}/json/version`)).json();
  const failedRequests = requests.filter(r => {
    if (!r.error && (r.status === null || r.status < 400)) return false;
    try { return path.basename(new URL(r.url).pathname) !== 'favicon.ico'; } catch { return true; }
  });
  const passed = Boolean(
    enginePassSeen
    && firstFrameSeen
    && soakPassSeen
    && soakConfig
    && soakBaseline
    && soakFinal
    && soakSummary
    && (!postGc || soakPostGc)
    && !soakFailLine
    && !stallDetected
    && fatalEvents.length === 0
    && failedRequests.length === 0
  );

  const ndjsonByteLength = fs.statSync(ndjsonPath).size;
  const evidenceBinding = {
    schema: 3,
    evidenceRunId,
    batchId,
    environment: 'desktop-web-chrome',
    hostBootId: soakConfig?.host_boot_id || soakBaseline?.host_boot_id || null,
    buildIdentity,
    ndjsonFileName: path.basename(ndjsonPath),
    ndjsonLineCount,
    ndjsonByteLength,
    ndjsonSha256: rawFileHash.digest('hex'),
    canonicalRecordsSha256: canonicalHash.digest('hex'),
    recordSequenceStart: 0,
    recordSequenceEnd: nextSeq - 1,
  };

  const summary = {
    schema: 3,
    environment: 'desktop-web-chrome',
    unitStandard: 'MB (1 MB = 1,048,576 bytes)',
    route,
    testUrl: navigationUrl.href,
    startedAt,
    finishedAt: new Date().toISOString(),
    wallDurationSec: Number(((Date.now() - Date.parse(startedAt)) / 1000).toFixed(3)),
    requested: { rounds, minSeconds, warmupRounds, postGc, postTouch, stallTimeoutMs },
    evidenceBinding,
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
    artifacts,
    aotRegisteredLine,
    ndjsonPath,
    roundCount,
    heartbeatCount,
    soakConfig,
    soakBaseline,
    soakFinal,
    soakSummary,
    soakPostGc,
    peakWasmMemoryBytes,
    peakWasmMemoryMB: toMB(peakWasmMemoryBytes),
    jsHeapSamplingSpec: {
      source: 'CDP Runtime.getHeapUsage',
      forcedGcDuringSoak: false,
      consoleEntriesDiscardedEveryRounds: 10,
      stablePointsSampledOnEvent: ['GODOTCSX_SOAK_BASELINE', 'GODOTCSX_SOAK_ROUND', 'GODOTCSX_SOAK_FINAL'],
      periodicPollingHz: 1,
      peakScopeAllSamples: 'max across 1 Hz periodic samples + BASELINE/ROUND/FINAL event samples',
      peakScopeStablePoints: 'max across BASELINE/ROUND/FINAL event samples only',
    },
    baselineJsHeap,
    finalJsHeap,
    peakJsHeapUsedBytes: jsHeapEverAvailable ? peakJsHeapUsedBytes : null,
    peakJsHeapUsedMB: jsHeapEverAvailable ? toMB(peakJsHeapUsedBytes) : null,
    peakJsHeapRoundPointsBytes: jsHeapEverAvailable ? peakJsHeapRoundPointsBytes : null,
    peakJsHeapRoundPointsMB: jsHeapEverAvailable ? toMB(peakJsHeapRoundPointsBytes) : null,
    latestJsHeap,
    stallDetected,
    soakFailLine,
    fatalEvents,
    failedRequests,
    milestoneLines,
    passed,
  };
  await fsp.writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({
    environment: summary.environment,
    route,
    passed,
    roundCount,
    wallDurationSec: summary.wallDurationSec,
    elapsedSec: soakSummary?.elapsed_sec ?? null,
    peakWasmMemoryMB: summary.peakWasmMemoryMB,
    peakJsHeapUsedMB: summary.peakJsHeapUsedMB,
    fatalCount: fatalEvents.length,
    stallDetected,
    summaryPath,
    ndjsonPath,
  }, null, 2));

  if (!passed) {
    throw new Error(`Desktop Web scene soak did not pass. Summary saved to ${summaryPath}`);
  }
} finally {
  await call('Page.close').catch(() => {});
  socket.close();
  for (const pending of waiting.values()) clearTimeout(pending.timer);
}
