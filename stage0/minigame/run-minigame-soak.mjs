import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const BYTES_PER_MB = 1048576;
const toMB = bytes => (typeof bytes === 'number' && Number.isFinite(bytes)) ? Number((bytes / BYTES_PER_MB).toFixed(3)) : null;
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function readArgument(name, fallback) {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : process.argv[index + 1];
}

const route = readArgument('--route', 'net10-aot-strip-eh-js');
const testUrl = readArgument('--url');
const outputDir = readArgument('--output-dir');
const outputRoot = readArgument('--output-root');
const workerOutputName = readArgument('--worker-output-name', 'chrome-minigame-soak-worker.raw.json');
const packageDirectory = readArgument('--package-directory');
const webDirectory = readArgument('--web-directory');
const chromeEndpoint = readArgument('--chrome-endpoint', 'http://127.0.0.1:9223');
const aotStrip = process.argv.includes('--aot-strip');
const rounds = Math.max(1, Number(readArgument('--rounds', '60')));
const minSeconds = Math.max(0, Number(readArgument('--min-seconds', '120')));
const warmupRounds = Math.max(1, Number(readArgument('--warmup-rounds', '2')));
const postGc = readArgument('--post-gc', '1') !== '0';
const stallTimeoutMs = Math.max(15000, Number(readArgument('--stall-timeout-ms', '45000')));
const maxTimeoutMs = Math.max(
  (minSeconds + 150) * 1000,
  Number(readArgument('--timeout-ms', String(Math.max(300000, (minSeconds + 180) * 1000))))
);
const batchId = readArgument('--batch-id', `worker-soak-${new Date().toISOString().replace(/[:.]/g, '-')}`);
const evidenceRunId = readArgument('--evidence-run-id', crypto.randomUUID());

if (!testUrl || !outputDir || !packageDirectory || !webDirectory) {
  throw new Error('Usage: node run-minigame-soak.mjs --url <url> --output-dir <dir> --package-directory <pkg> --web-directory <web> [--rounds 60] [--min-seconds 120]');
}

const resolvedOutDir = path.resolve(outputDir);
const resolvedOutputRoot = path.resolve(outputRoot || resolvedOutDir);
const workerRecordPath = path.resolve(resolvedOutputRoot, workerOutputName);
const resolvedPackageDir = path.resolve(packageDirectory);
const resolvedWebDir = path.resolve(webDirectory);
await fsp.mkdir(resolvedOutDir, { recursive: true });
const ndjsonPath = path.join(resolvedOutDir, 'worker-soak-rounds.ndjson');
const summaryPath = path.join(resolvedOutDir, 'worker-soak-summary.json');
fs.writeFileSync(ndjsonPath, '', 'utf8');

// Compute package & build identity BEFORE starting soak so GODOTCSX_SOAK_RUN_HEADER at seq=0 binds the stream!
const pkgWasmBrPath = path.join(resolvedPackageDir, 'subpackage', 'godot', 'godot.wasm.br');
const webWasmPath = path.join(resolvedWebDir, 'godot.wasm');
const pkgPckCandidate = path.join(resolvedPackageDir, 'subpackage', 'assets', 'godot.pck.bin.txt');
const pkgPckPath = await fsp.access(pkgPckCandidate).then(() => pkgPckCandidate, () => path.join(resolvedPackageDir, 'subpackage', 'assets', 'godot.pck'));
const webPckPath = path.join(resolvedWebDir, 'godot.pck');
const pkgHostRuntimeJsPath = path.join(resolvedPackageDir, 'code', 'runtime.js');

const pkgWasmBrBytes = await fsp.readFile(pkgWasmBrPath);
const pkgWasmDecompressed = zlib.brotliDecompressSync(pkgWasmBrBytes);
const webWasmBytes = await fsp.readFile(webWasmPath);
const pkgPckBytes = await fsp.readFile(pkgPckPath);
const webPckBytes = await fsp.readFile(webPckPath);
const pkgHostRuntimeJsBytes = await fsp.readFile(pkgHostRuntimeJsPath);

const excludedFiles = new Set(['package-manifest.json', 'README.md', 'chrome-host.raw.json', 'chrome-minigame.raw.json', 'project.private.config.json']);
const enumeratedPkgFiles = [];
async function walkPackage(dir) {
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walkPackage(full);
    else {
      const rel = path.relative(resolvedPackageDir, full).split(path.sep).join('/');
      if (!excludedFiles.has(rel)) {
        const bytes = await fsp.readFile(full);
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
let runtimePayloadFingerprint = null;
const manifestFile = path.join(resolvedPackageDir, 'package-manifest.json');
if (fs.existsSync(manifestFile)) {
  try {
    const mObj = JSON.parse(fs.readFileSync(manifestFile, 'utf8').replace(/^\uFEFF/, ''));
    if (typeof mObj.runtimePayloadFingerprint === 'string') runtimePayloadFingerprint = mObj.runtimePayloadFingerprint.toLowerCase();
  } catch {}
}
const wasmDecompressedSha256 = sha256(pkgWasmDecompressed);
const pckSha256 = sha256(pkgPckBytes);
const packageHostRuntimeJsSha256 = sha256(pkgHostRuntimeJsBytes);
const packageVerification = {
  packageFingerprint,
  runtimePayloadFingerprint,
  wasmDecompressedSha256,
  pckSha256,
  packageHostRuntimeJsSha256,
  packageWasmBrMB: toMB(pkgWasmBrBytes.length),
  wasmDecompressedMatchesWeb: wasmDecompressedSha256 === sha256(webWasmBytes),
  pckMatchesWeb: pckSha256 === sha256(webPckBytes),
};
const buildIdentity = {
  packageFingerprint,
  runtimePayloadFingerprint,
  wasmSha256: wasmDecompressedSha256,
  pckSha256,
  hostRuntimeJsSha256: packageHostRuntimeJsSha256,
};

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
    environment: 'chrome-dedicated-worker-minigame',
    route,
    startedAt,
    buildIdentity,
  },
});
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
let savedMarkerLine = null;
let saveErrorLine = null;
let lastActivityMs = Date.now();
let soakConfig = null;
let soakBaseline = null;
let soakFinal = null;
let soakSummary = null;
let soakPostGc = null;
let soakPassSeen = false;
let soakFailLine = null;
let roundCount = 0;
let heartbeatCount = 0;
let peakWasmMemoryBytes = 0;
let peakWorkerJsHeapUsedBytes = null;
let workerJsHeapEverAvailable = false;
let workerJsHeapUnavailableReason = null;
let peakMainPageJsHeapUsedBytes = 0;
let peakMainPageJsHeapRoundPointsBytes = 0;
let mainPageJsHeapEverAvailable = false;
let baselineMainPageJsHeap = null;
let finalMainPageJsHeap = null;
let latestMainPageJsHeap = { available: false, usedBytes: null, usedMB: null, totalBytes: null, totalMB: null, source: 'CDP Runtime.getHeapUsage', samplingPoint: 'init', reason: 'not yet sampled' };
let latestWorkerJsHeap = { available: false, usedBytes: null, usedMB: null, totalBytes: null, totalMB: null, source: 'DedicatedWorkerGlobalScope performance.memory', reason: 'not yet sampled' };
let stallDetected = false;
let ndjsonWriteChain = Promise.resolve();

const SOAK_PREFIXES = [
  'GODOTCSX_SOAK_CONFIG=',
  'GODOTCSX_SOAK_BASELINE=',
  'GODOTCSX_SOAK_HEARTBEAT=',
  'GODOTCSX_SOAK_ROUND=',
  'GODOTCSX_SOAK_FINAL=',
  'GODOTCSX_SCENE_SOAK_SUMMARY=',
  'GODOTCSX_SOAK_POST_GC=',
  'GODOTCSX_WORKER_HEAP_SAMPLE=',
  'GODOTCSX_CHECK_SCENE_SOAK=',
];
const FATAL_RE = /GODOTCSX_\S*=FAIL|Unsupported Mono import|RuntimeError:|out of sync|GODOTCSX_MINIGAME_WORKER_ERROR=/;

async function sampleMainPageJsHeapViaCdp(samplingPoint, isStablePoint) {
  const heapRes = await call('Runtime.getHeapUsage', {}, 5000).catch(() => null);
  if (heapRes && typeof heapRes.usedSize === 'number' && Number.isFinite(heapRes.usedSize)) {
    mainPageJsHeapEverAvailable = true;
    const snap = {
      available: true,
      usedBytes: heapRes.usedSize,
      usedMB: toMB(heapRes.usedSize),
      totalBytes: (typeof heapRes.totalSize === 'number' && Number.isFinite(heapRes.totalSize)) ? heapRes.totalSize : null,
      totalMB: (typeof heapRes.totalSize === 'number' && Number.isFinite(heapRes.totalSize)) ? toMB(heapRes.totalSize) : null,
      source: 'CDP Runtime.getHeapUsage (main page only)',
      samplingPoint,
      reason: null,
    };
    latestMainPageJsHeap = snap;
    peakMainPageJsHeapUsedBytes = Math.max(peakMainPageJsHeapUsedBytes, snap.usedBytes);
    if (isStablePoint) {
      peakMainPageJsHeapRoundPointsBytes = Math.max(peakMainPageJsHeapRoundPointsBytes, snap.usedBytes);
    }
    return snap;
  }
  const unavailable = {
    available: false,
    usedBytes: null,
    usedMB: null,
    totalBytes: null,
    totalMB: null,
    source: 'CDP Runtime.getHeapUsage (main page only)',
    samplingPoint,
    reason: 'CDP Runtime.getHeapUsage unavailable on main page',
  };
  latestMainPageJsHeap = unavailable;
  return unavailable;
}

socket.addEventListener('message', event => {
  const message = JSON.parse(event.data);
  if (message.method === 'Runtime.consoleAPICalled') {
    const level = message.params.type;
    const text = message.params.args.map(a => String(a.value ?? a.description ?? '')).join(' ');
    const ts = message.params.timestamp;

    if (text.startsWith('GODOTCSX_MINIGAME_RECORD_SAVED=')) savedMarkerLine = text;
    if (text.startsWith('GODOTCSX_MINIGAME_RECORD_ERROR=')) saveErrorLine = text;
    if (text.includes('GODOTCSX_CHECK_SCENE_SOAK=PASS')) { soakPassSeen = true; lastActivityMs = Date.now(); }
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
      if (type === 'GODOTCSX_WORKER_HEAP_SAMPLE' && payload?.workerJsHeap) {
        latestWorkerJsHeap = payload.workerJsHeap;
        if (latestWorkerJsHeap.available && typeof latestWorkerJsHeap.usedBytes === 'number') {
          workerJsHeapEverAvailable = true;
          peakWorkerJsHeapUsedBytes = peakWorkerJsHeapUsedBytes === null
            ? latestWorkerJsHeap.usedBytes
            : Math.max(peakWorkerJsHeapUsedBytes, latestWorkerJsHeap.usedBytes);
        } else if (latestWorkerJsHeap.reason) {
          workerJsHeapUnavailableReason = latestWorkerJsHeap.reason;
        }
      } else if (type === 'GODOTCSX_SOAK_CONFIG') {
        soakConfig = payload;
      } else if (type === 'GODOTCSX_SOAK_BASELINE') {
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
      const workerSnap = { ...latestWorkerJsHeap };
      const isStablePoint = (type === 'GODOTCSX_SOAK_BASELINE' || type === 'GODOTCSX_SOAK_ROUND' || type === 'GODOTCSX_SOAK_FINAL');
      const samplingPoint = type === 'GODOTCSX_SOAK_BASELINE'
        ? 'baseline'
        : (type === 'GODOTCSX_SOAK_FINAL' ? 'final' : (type === 'GODOTCSX_SOAK_ROUND' ? 'round' : 'event'));

      ndjsonWriteChain = ndjsonWriteChain.then(async () => {
        const mainPageSnap = isStablePoint ? await sampleMainPageJsHeapViaCdp(samplingPoint, true) : { ...latestMainPageJsHeap };
        if (type === 'GODOTCSX_SOAK_BASELINE') baselineMainPageJsHeap = mainPageSnap;
        else if (type === 'GODOTCSX_SOAK_FINAL') finalMainPageJsHeap = mainPageSnap;
        appendNdjson({
          type,
          wallIso,
          cdpTimestamp: ts,
          payload,
          raw: payload ? undefined : text,
          workerJsHeap: workerSnap,
          mainPageJsHeap: mainPageSnap,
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

  const navigationUrl = new URL(testUrl);
  navigationUrl.searchParams.set('route', route);
  navigationUrl.searchParams.set('aot-strip', aotStrip ? '1' : '0');
  navigationUrl.searchParams.set('scene-soak', '1');
  navigationUrl.searchParams.set('soak-rounds', String(rounds));
  navigationUrl.searchParams.set('soak-min-seconds', String(minSeconds));
  navigationUrl.searchParams.set('soak-warmup-rounds', String(warmupRounds));
  navigationUrl.searchParams.set('soak-post-gc', postGc ? '1' : '0');
  navigationUrl.searchParams.set('timeout-ms', String(Math.max(30000, maxTimeoutMs - 15000)));
  navigationUrl.searchParams.set('output', workerOutputName);
  navigationUrl.searchParams.set('run', `worker-soak-${crypto.randomUUID()}`);

  await call('Page.navigate', { url: navigationUrl.href });

  const deadline = Date.now() + maxTimeoutMs;
  lastActivityMs = Date.now();
  let lastDiscardedRound = 0;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    if (roundCount >= lastDiscardedRound + 5) {
      lastDiscardedRound = roundCount;
      await call('Runtime.discardConsoleEntries', {}, 5000).catch(() => {});
    }
    await sampleMainPageJsHeapViaCdp('periodic-1hz', false);

    if (savedMarkerLine || saveErrorLine) {
      break;
    }
    if (soakFailLine || fatalEvents.length > 0) {
      await new Promise(r => setTimeout(r, 1500));
      break;
    }
    if (Date.now() - lastActivityMs > stallTimeoutMs) {
      stallDetected = true;
      fatalEvents.push({ type: 'stall', message: `No worker soak progress for > ${stallTimeoutMs} ms` });
      break;
    }
  }
  await ndjsonWriteChain;

  let workerRecord = null;
  if (fs.existsSync(workerRecordPath)) {
    try { workerRecord = JSON.parse(await fsp.readFile(workerRecordPath, 'utf8')); } catch {}
  }

  const browser = await (await fetch(`${chromeEndpoint}/json/version`)).json();
  const failedRequests = requests.filter(r => {
    if (!r.error && (r.status === null || r.status < 400)) return false;
    try { return path.basename(new URL(r.url).pathname) !== 'favicon.ico'; } catch { return true; }
  });
  const passed = Boolean(
    savedMarkerLine
    && !saveErrorLine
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
    && packageVerification.wasmDecompressedMatchesWeb
    && packageVerification.pckMatchesWeb
    && workerRecord?.checks
    && Object.values(workerRecord.checks).every(v => v === true)
  );

  const ndjsonByteLength = fs.statSync(ndjsonPath).size;
  const evidenceBinding = {
    schema: 3,
    evidenceRunId,
    batchId,
    environment: 'chrome-dedicated-worker-minigame',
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
    environment: 'chrome-dedicated-worker-minigame',
    unitStandard: 'MB (1 MB = 1,048,576 bytes)',
    route,
    aotStrip,
    testUrl: navigationUrl.href,
    startedAt,
    finishedAt: new Date().toISOString(),
    wallDurationSec: Number(((Date.now() - Date.parse(startedAt)) / 1000).toFixed(3)),
    requested: { rounds, minSeconds, warmupRounds, postGc, stallTimeoutMs },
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
    packageVerification,
    ndjsonPath,
    workerRecordPath,
    savedMarkerLine,
    roundCount,
    heartbeatCount,
    soakConfig,
    soakBaseline,
    soakFinal,
    soakSummary,
    soakPostGc,
    peakWasmMemoryBytes,
    peakWasmMemoryMB: toMB(peakWasmMemoryBytes),
    workerJsHeapReporting: {
      available: workerJsHeapEverAvailable,
      peakUsedBytes: workerJsHeapEverAvailable ? peakWorkerJsHeapUsedBytes : null,
      peakUsedMB: workerJsHeapEverAvailable ? toMB(peakWorkerJsHeapUsedBytes) : null,
      unavailableReason: workerJsHeapEverAvailable ? null : (workerJsHeapUnavailableReason || latestWorkerJsHeap.reason),
    },
    mainPageJsHeapReporting: {
      available: mainPageJsHeapEverAvailable,
      source: 'CDP Runtime.getHeapUsage (main page only)',
      forcedGcDuringSoak: false,
      consoleEntriesDiscardedEveryRounds: 5,
      baseline: baselineMainPageJsHeap,
      final: finalMainPageJsHeap,
      peakUsedBytes: mainPageJsHeapEverAvailable ? peakMainPageJsHeapUsedBytes : null,
      peakUsedMB: mainPageJsHeapEverAvailable ? toMB(peakMainPageJsHeapUsedBytes) : null,
      peakRoundPointsBytes: mainPageJsHeapEverAvailable ? peakMainPageJsHeapRoundPointsBytes : null,
      peakRoundPointsMB: mainPageJsHeapEverAvailable ? toMB(peakMainPageJsHeapRoundPointsBytes) : null,
      peakScopeAllSamples: 'max across 1 Hz periodic samples + BASELINE/ROUND/FINAL event samples on main page only',
      peakScopeStablePoints: 'max across BASELINE/ROUND/FINAL event samples on main page only',
      unavailableReason: mainPageJsHeapEverAvailable ? null : latestMainPageJsHeap.reason,
      note: 'Main page JS heap is reported separately from DedicatedWorker JS heap and never substituted for it.',
    },
    workerChecks: workerRecord?.checks || null,
    stallDetected,
    soakFailLine,
    fatalEvents,
    failedRequests,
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
    workerJsHeapPeakMB: summary.workerJsHeapReporting.peakUsedMB,
    mainPageJsHeapPeakMB: summary.mainPageJsHeapReporting.peakUsedMB,
    fatalCount: fatalEvents.length,
    stallDetected,
    summaryPath,
    ndjsonPath,
  }, null, 2));

  if (!passed) {
    throw new Error(`Mini-game Worker scene soak did not pass. Summary saved to ${summaryPath}`);
  }
} finally {
  await call('Page.close').catch(() => {});
  socket.close();
  for (const pending of waiting.values()) clearTimeout(pending.timer);
}
