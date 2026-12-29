import fs from 'node:fs/promises';
import fssync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  BYTES_PER_MB,
  CRITICAL_WEB_FILES,
  round3,
  bytesToMB,
  buildStartupProbeScript,
  analyzeStartupTimeline,
} = require('./startup-attribution-lib.cjs');

function readArgument(name, fallback = null) {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : process.argv[index + 1];
}

const route = readArgument('--route', 'net10-aot-strip-eh-js');
const testUrl = readArgument('--url');
const outputPath = readArgument('--output');
const artifactDirectory = readArgument('--artifact-directory');
const chromeEndpoint = readArgument('--chrome-endpoint', 'http://127.0.0.1:9223');
const timeoutMs = Number(readArgument('--timeout-ms', '120000'));
const mode = readArgument('--mode', 'script-benchmark'); // 'script-benchmark' | 'normal'
const cacheMode = readArgument('--cache-mode', 'disabled'); // 'disabled' | 'cold-enabled' | 'warm-reuse'
const startupProbe = process.argv.includes('--startup-probe') && !process.argv.includes('--no-startup-probe');
const stableUrl = process.argv.includes('--stable-url') || cacheMode !== 'disabled';
const aotStrip = process.argv.includes('--aot-strip');
const batchId = readArgument('--batch-id', null);
const experimentName = readArgument('--experiment', null);
const buildLabel = readArgument('--build-label', null);
const pairIndexRaw = readArgument('--pair-index', null);
const pairIndex = pairIndexRaw !== null ? Number(pairIndexRaw) : null;
const slotOrder = readArgument('--slot-order', null);
const profileKey = readArgument('--profile-key', null);
const attemptIndexRaw = readArgument('--attempt', '1');
const attemptIndex = Number(attemptIndexRaw);
const serverTimingLogPath = readArgument('--server-timing-log', null);
const setupTimingsRaw = readArgument('--setup-timings-json', null);
const viewport = readArgument('--viewport', '1280x800').split('x').map(Number);

if (!testUrl || !outputPath) {
  throw new Error('Usage: node run-web-startup-profile.mjs --url <url> --output <file> [--mode script-benchmark|normal] [--cache-mode disabled|cold-enabled|warm-reuse] [--startup-probe|--no-startup-probe]');
}
if (!['script-benchmark', 'normal'].includes(mode)) {
  throw new Error(`Unsupported --mode '${mode}'; expected 'script-benchmark' or 'normal'.`);
}
if (!['disabled', 'cold-enabled', 'warm-reuse'].includes(cacheMode)) {
  throw new Error(`Unsupported --cache-mode '${cacheMode}'; expected 'disabled', 'cold-enabled', or 'warm-reuse'.`);
}
if (viewport.length !== 2 || viewport.some(v => !Number.isInteger(v) || v <= 0)) {
  throw new Error('--viewport must use positive integer WIDTHxHEIGHT dimensions.');
}

let externalSetupTimings = null;
if (setupTimingsRaw) {
  try {
    externalSetupTimings = JSON.parse(setupTimingsRaw);
  } catch {
    throw new Error('--setup-timings-json must be valid JSON.');
  }
}

const scriptMarkers = [
  'GODOTCSX_CHECK_SCRIPT_SCENE=PASS',
  'GODOTCSX_CHECK_SCRIPT_INSTANCE=PASS',
  'GODOTCSX_CHECK_SCRIPT_INIT=PASS',
  'GODOTCSX_CHECK_SCRIPT_GET=PASS',
  'GODOTCSX_CHECK_SCRIPT_SET=PASS',
  'GODOTCSX_CHECK_SCRIPT_NOTIFICATION=PASS',
  'GODOTCSX_CHECK_SCRIPT_PROCESS=PASS',
  'GODOTCSX_CHECK_SCRIPT_PROPERTIES=PASS',
  'GODOTCSX_CHECK_CSHARP_NODE_INSTANTIATE=PASS',
  'GODOTCSX_CHECK_CSHARP_NODE_SCRIPT=PASS',
  'GODOTCSX_CHECK_SCRIPT_FREE=PASS',
  'GODOTCSX_CHECK_SCRIPT_LIFETIME=PASS',
  'GODOTCSX_HUD_INIT=PASS',
  'GODOTCSX_HUD_READY=PASS',
  'GODOTCSX_CONTROL_API=PASS',
  'GODOTCSX_HUD_NOTIFICATION=PASS',
  'GODOTCSX_HUD_PROCESS=PASS',
  'GODOTCSX_GAMESTATE_INIT=PASS',
  'GODOTCSX_GAMESTATE_READY=PASS',
  'GODOTCSX_GAMESTATE_NOTIFICATION=PASS',
  'GODOTCSX_GAMESTATE_PROCESS=PASS',
  'GODOTCSX_BASE_TYPE_MISMATCH=PASS',
  'GODOTCSX_INT_BOUNDARY=PASS',
  'GODOTCSX_MULTI_SCRIPT_ISOLATION=PASS',
  'GODOTCSX_COLLECTIBLE_INIT=PASS',
  'GODOTCSX_COLLECTIBLE_READY=PASS',
  'GODOTCSX_COLLECTIBLE_NOTIFICATION=PASS',
  'GODOTCSX_COLLECTIBLE_PROCESS=PASS',
  'GODOTCSX_SUBSCENE_SIGNAL=PASS',
  'GODOTCSX_SUBSCENE_QUEUE_FREE=PASS',
];

const normalRequiredMarkers = [
  'GODOTCSX_API_TABLE=PASS methods=38 ',
  'GODOTCSX_CHECK_EXPORT_PROPERTY=PASS',
  'GODOTCSX_CHECK_SCRIPT_REVERT=PASS',
  'GODOTCSX_CHECK_SCRIPT_CALL=PASS',
  'GODOTCSX_CHECK_AOT_SIGNAL=PASS',
  'GODOTCSX_CHECK_AOT_EXPORT=PASS',
  'GODOTCSX_CHECK_MANAGED_CALL=PASS',
  'GODOTCSX_CHECK_EXCEPTION=PASS',
  'GODOTCSX_CHECK_TASK_DELAY=PASS',
  'GODOTCSX_ENGINE=PASS',
  'GODOTCSX_GODOT_BINDINGS=PASS',
  'GODOTCSX_FIRST_FRAME=PASS',
  'GODOTCSX_MONO_UNMANAGED_ENTRY=PASS',
  'GODOTCSX_GODOT_HOST_BOOT=PASS',
  'GODOTCSX_AOT_REGISTERED_COUNT=',
  'GODOTCSX_CHECK_NODE2D=PASS',
  'GODOTCSX_CHECK_GET_NAME=PASS',
  'GODOTCSX_CHECK_IS_INSIDE_TREE=PASS',
  'GODOTCSX_CHECK_NODE2D_PROCESS=PASS',
  'GODOTCSX_CHECK_SIGNAL_EMIT=PASS',
  'GODOTCSX_CHECK_SIGNAL_CONNECT=PASS',
  'GODOTCSX_CHECK_EXPORT_FIELD=PASS',
  'GODOTCSX_CHECK_TIMER_SIGNAL=PASS',
  'GODOTCSX_STAGE1_015_SUITE=PASS',
  aotStrip ? 'GODOTCSX_HOT_RELOAD=DISABLED_AOT_STRIP' : 'GODOTCSX_CHECK_HOT_RELOAD=PASS',
  ...scriptMarkers.map(m => (m.startsWith('GODOTCSX_CHECK_') ? m : `GODOTCSX_CHECK_${m.slice('GODOTCSX_'.length)}`)),
];

const scriptBenchmarkMarkers = [
  'GODOTCSX_ENGINE=PASS',
  'GODOTCSX_GODOT_BINDINGS=PASS',
  'GODOTCSX_FIRST_FRAME=PASS',
  'GODOTCSX_GODOT_HOST_BOOT=PASS',
  'GODOTCSX_AOT_REGISTERED_COUNT=',
  'GODOTCSX_CHECK_SCRIPT_BENCHMARK=PASS',
  'GODOTCSX_SCRIPT_BENCHMARK=',
];

const allMarkers = mode === 'script-benchmark' ? scriptBenchmarkMarkers : normalRequiredMarkers;

const startedAt = new Date().toISOString();
const collectorStartMs = performance.now();

// Count pre-existing lines in serverTimingLogPath so we only attach records from THIS run
let serverTimingStartOffset = 0;
if (serverTimingLogPath && fssync.existsSync(serverTimingLogPath)) {
  serverTimingStartOffset = fssync.statSync(serverTimingLogPath).size;
}

// Measure artifact hash pre-read overhead explicitly (kept separate from in-page startup timing!)
const artifactPreReadStartMs = performance.now();
const artifacts = [];
if (artifactDirectory) {
  for (const name of CRITICAL_WEB_FILES) {
    const filePath = path.join(artifactDirectory, name);
    const bytes = await fs.readFile(filePath);
    artifacts.push({
      name,
      bytes: bytes.length,
      mb: bytesToMB(bytes.length),
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    });
  }
}
const artifactPreReadMs = round3(performance.now() - artifactPreReadStartMs);

const pageCreateStartMs = performance.now();
const target = await fetch(`${chromeEndpoint}/json/new?about:blank`, { method: 'PUT' });
if (!target.ok) throw new Error(`Chrome target creation failed with HTTP ${target.status}`);
const page = await target.json();
const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, { once: true });
  socket.addEventListener('error', reject, { once: true });
});
const pageCreateMs = round3(performance.now() - pageCreateStartMs);

const events = [];
const memorySamples = [];
const networkRequests = [];
const networkById = new Map();
const frameNavigations = [];
const executionContexts = [];
const waiting = new Map();
let nextId = 1;
let navigateCallHostMs = performance.now();

function normalizeHeaders(headers) {
  const out = {};
  if (headers && typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      out[String(k).toLowerCase()] = String(v);
    }
  }
  return out;
}

socket.addEventListener('message', event => {
  const receivedHostMs = round3(performance.now() - navigateCallHostMs);
  const message = JSON.parse(event.data);
  if (message.method === 'Runtime.consoleAPICalled') {
    events.push({
      type: 'console',
      level: message.params.type,
      values: message.params.args.map(arg => arg.value ?? arg.description ?? null),
      timestamp: message.params.timestamp,
      executionContextId: message.params.executionContextId ?? null,
      hostReceivedMs: receivedHostMs,
    });
  } else if (message.method === 'Runtime.exceptionThrown') {
    events.push({
      type: 'exception',
      timestamp: message.params.timestamp ?? null,
      hostReceivedMs: receivedHostMs,
      details: message.params.exceptionDetails,
    });
  } else if (message.method === 'Runtime.executionContextCreated') {
    const ctx = message.params?.context;
    if (ctx) {
      executionContexts.push({
        id: ctx.id ?? null,
        origin: ctx.origin ?? null,
        name: ctx.name ?? null,
        frameId: ctx.auxData?.frameId ?? null,
        isDefault: Boolean(ctx.auxData?.isDefault),
        type: ctx.auxData?.type ?? null,
        hostReceivedMs: receivedHostMs,
      });
    }
  } else if (message.method === 'Page.frameNavigated') {
    frameNavigations.push({
      frameId: message.params.frame?.id ?? null,
      parentId: message.params.frame?.parentId ?? null,
      loaderId: message.params.frame?.loaderId ?? null,
      url: message.params.frame?.url ?? null,
      hostReceivedMs: receivedHostMs,
    });
  } else if (message.method === 'Network.requestWillBeSent') {
    const p = message.params;
    const req = {
      requestId: p.requestId,
      frameId: p.frameId ?? null,
      loaderId: p.loaderId ?? null,
      documentURL: p.documentURL ?? null,
      url: p.request?.url ?? null,
      method: p.request?.method ?? null,
      resourceType: p.type ?? null,
      initiatorType: p.initiator?.type ?? null,
      cdpRequestTimestampSec: p.timestamp ?? null,
      wallTimeSec: p.wallTime ?? null,
      hostReceivedStartMs: receivedHostMs,
      status: null,
      statusText: null,
      fromDiskCache: false,
      fromServiceWorker: false,
      fromPrefetchCache: false,
      protocol: null,
      responseHeaders: null,
      responseTiming: null,
      cdpResponseTimestampSec: null,
      hostReceivedResponseMs: null,
      cdpFinishedTimestampSec: null,
      hostReceivedFinishedMs: null,
      encodedDataLength: null,
      error: null,
      blockedReason: null,
      canceled: false,
    };
    networkRequests.push(req);
    networkById.set(req.requestId, req);
  } else if (message.method === 'Network.responseReceived') {
    const p = message.params;
    const req = networkById.get(p.requestId);
    if (req) {
      req.frameId = req.frameId ?? p.frameId ?? null;
      req.loaderId = req.loaderId ?? p.loaderId ?? null;
      req.status = p.response?.status ?? null;
      req.statusText = p.response?.statusText ?? null;
      req.fromDiskCache = Boolean(p.response?.fromDiskCache);
      req.fromServiceWorker = Boolean(p.response?.fromServiceWorker);
      req.fromPrefetchCache = Boolean(p.response?.fromPrefetchCache);
      req.protocol = p.response?.protocol ?? null;
      req.responseHeaders = normalizeHeaders(p.response?.headers);
      req.responseTiming = p.response?.timing ?? null;
      req.cdpResponseTimestampSec = p.timestamp ?? null;
      req.hostReceivedResponseMs = receivedHostMs;
    }
  } else if (message.method === 'Network.loadingFinished') {
    const p = message.params;
    const req = networkById.get(p.requestId);
    if (req) {
      req.cdpFinishedTimestampSec = p.timestamp ?? null;
      req.encodedDataLength = p.encodedDataLength ?? null;
      req.hostReceivedFinishedMs = receivedHostMs;
    }
  } else if (message.method === 'Network.loadingFailed') {
    const p = message.params;
    const req = networkById.get(p.requestId);
    if (req) {
      req.error = p.errorText ?? 'loading_failed';
      req.blockedReason = p.blockedReason ?? null;
      req.canceled = Boolean(p.canceled);
      req.cdpFinishedTimestampSec = p.timestamp ?? null;
      req.hostReceivedFinishedMs = receivedHostMs;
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

const hostCpuStart = os.cpus().map(cpu => ({ ...cpu.times }));
const hostSampleStart = performance.now();
const hostSamples = [];
let lastCpuSample = { elapsedMs: 0, times: hostCpuStart };

try {
  const cdpSetupStartMs = performance.now();
  await call('Runtime.enable');
  await call('Page.enable');
  await call('Network.enable');
  await call('Performance.enable');
  await call('Network.setCacheDisabled', { cacheDisabled: cacheMode === 'disabled' });
  await call('Emulation.setDeviceMetricsOverride', {
    width: viewport[0],
    height: viewport[1],
    deviceScaleFactor: 1,
    mobile: false,
  });
  let probeScriptIdentifier = null;
  if (startupProbe) {
    const added = await call('Page.addScriptToEvaluateOnNewDocument', { source: buildStartupProbeScript() });
    probeScriptIdentifier = added?.identifier ?? null;
  }
  const cdpSetupMs = round3(performance.now() - cdpSetupStartMs);

  const runToken = `stage18-${crypto.randomUUID()}`;
  const navigationUrl = new URL(testUrl);
  if (!stableUrl) {
    navigationUrl.searchParams.set('run', runToken);
  }
  if (mode === 'script-benchmark') {
    navigationUrl.searchParams.set('script-benchmark', '1');
  }

  navigateCallHostMs = performance.now();
  const navResult = await call('Page.navigate', { url: navigationUrl.href });
  const targetFrameId = navResult?.frameId ?? null;
  const targetLoaderId = navResult?.loaderId ?? null;

  const deadline = Date.now() + timeoutMs;
  const minimumRunTime = Date.now() + (mode === 'normal' ? 4000 : 5000);
  let state = null;
  let hasLeftInitialPage = false;
  let evaluationFailuresDuringNavigation = 0;

  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 250));
    const evalRes = await call('Runtime.evaluate', {
      expression: `JSON.stringify({
        url: location.href,
        readyState: document.readyState,
        timeOrigin: performance.timeOrigin,
        elapsedMs: performance.now(),
        jsHeapTotalBytes: performance.memory?.totalJSHeapSize ?? null,
        jsHeapUsedBytes: performance.memory?.usedJSHeapSize ?? null
      })`,
      returnByValue: true,
      awaitPromise: true,
    });
    if (evalRes.exceptionDetails || typeof evalRes.result?.value !== 'string') {
      if (!hasLeftInitialPage) {
        evaluationFailuresDuringNavigation++;
        continue;
      }
      events.push({ type: 'evaluationException', details: evalRes.exceptionDetails ?? evalRes.result ?? null });
      break;
    }
    state = JSON.parse(evalRes.result.value);
    if (state.url !== 'about:blank') hasLeftInitialPage = true;
    memorySamples.push({ elapsedMs: state.elapsedMs, jsHeapUsedBytes: state.jsHeapUsedBytes });

    const currentTimes = os.cpus().map(cpu => ({ ...cpu.times }));
    let totalCpuTicks = 0;
    let idleCpuTicks = 0;
    for (let i = 0; i < currentTimes.length; i++) {
      for (const k of Object.keys(currentTimes[i])) {
        totalCpuTicks += currentTimes[i][k] - lastCpuSample.times[i][k];
      }
      idleCpuTicks += currentTimes[i].idle - lastCpuSample.times[i].idle;
    }
    const hostElapsedMs = performance.now() - hostSampleStart;
    hostSamples.push({
      elapsedMs: round3(hostElapsedMs),
      busyPercent: totalCpuTicks ? round3(100 * (1 - idleCpuTicks / totalCpuTicks)) : null,
      freeMemoryMB: bytesToMB(os.freemem()),
    });
    lastCpuSample = { elapsedMs: hostElapsedMs, times: currentTimes };

    const messages = events.filter(item => item.type === 'console').flatMap(item => item.values.map(String));
    const hasUnexpectedError = events.some(item => item.type === 'console' && item.level === 'error');
    if (
      state.readyState === 'complete'
      && Date.now() >= minimumRunTime
      && allMarkers.every(marker => messages.some(msg => msg.includes(marker)))
      && !hasUnexpectedError
    ) {
      break;
    }
  }

  // Extract browser-monotonic NavigationTiming, ResourceTiming, and optional StartupProbe snapshot
  const timingEval = await call('Runtime.evaluate', {
    expression: `JSON.stringify({
      navigation: (() => {
        const n = performance.getEntriesByType('navigation')[0];
        if (!n) return null;
        return {
          name: n.name,
          entryType: n.entryType,
          type: n.type,
          startTime: n.startTime,
          fetchStart: n.fetchStart,
          domainLookupStart: n.domainLookupStart,
          domainLookupEnd: n.domainLookupEnd,
          connectStart: n.connectStart,
          connectEnd: n.connectEnd,
          requestStart: n.requestStart,
          responseStart: n.responseStart,
          responseEnd: n.responseEnd,
          domInteractive: n.domInteractive,
          domContentLoadedEventStart: n.domContentLoadedEventStart,
          domContentLoadedEventEnd: n.domContentLoadedEventEnd,
          loadEventStart: n.loadEventStart,
          loadEventEnd: n.loadEventEnd,
          transferSize: n.transferSize,
          encodedBodySize: n.encodedBodySize,
          decodedBodySize: n.decodedBodySize,
          nextHopProtocol: n.nextHopProtocol || null,
          responseStatus: n.responseStatus ?? null,
        };
      })(),
      resources: performance.getEntriesByType('resource').map(r => ({
        name: r.name,
        initiatorType: r.initiatorType,
        startTime: r.startTime,
        fetchStart: r.fetchStart,
        requestStart: r.requestStart,
        responseStart: r.responseStart,
        responseEnd: r.responseEnd,
        duration: r.duration,
        transferSize: r.transferSize,
        encodedBodySize: r.encodedBodySize,
        decodedBodySize: r.decodedBodySize,
        nextHopProtocol: r.nextHopProtocol || null,
        responseStatus: r.responseStatus ?? null,
      })),
      probe: globalThis.__godotcsxStartupProbe ?? null,
    })`,
    returnByValue: true,
    awaitPromise: true,
  });
  const browserSnapshot = (timingEval.result?.value && typeof timingEval.result.value === 'string')
    ? JSON.parse(timingEval.result.value)
    : { navigation: null, resources: [], probe: null };

  // Calibrate CDP Network monotonic timestamps (seconds) to page performance.timeOrigin (ms)
  const navCdpReq = networkRequests.find(r => r.loaderId === targetLoaderId && r.resourceType === 'Document')
    || networkRequests.find(r => r.resourceType === 'Document')
    || networkRequests[0]
    || null;
  let cdpOriginSec = null;
  if (navCdpReq && typeof navCdpReq.cdpRequestTimestampSec === 'number' && typeof navCdpReq.wallTimeSec === 'number' && state?.timeOrigin) {
    cdpOriginSec = navCdpReq.cdpRequestTimestampSec - ((navCdpReq.wallTimeSec * 1000 - state.timeOrigin) / 1000);
  }
  for (const r of networkRequests) {
    if (cdpOriginSec !== null) {
      if (typeof r.cdpRequestTimestampSec === 'number') r.relRequestStartMs = round3((r.cdpRequestTimestampSec - cdpOriginSec) * 1000);
      if (typeof r.cdpResponseTimestampSec === 'number') r.relResponseStartMs = round3((r.cdpResponseTimestampSec - cdpOriginSec) * 1000);
      if (typeof r.cdpFinishedTimestampSec === 'number') r.relFinishedMs = round3((r.cdpFinishedTimestampSec - cdpOriginSec) * 1000);
    }
  }

  // Read any server-side timing entries appended during this run
  const serverTimingEvents = [];
  if (serverTimingLogPath && fssync.existsSync(serverTimingLogPath)) {
    const fd = fssync.openSync(serverTimingLogPath, 'r');
    try {
      const size = fssync.fstatSync(fd).size;
      if (size > serverTimingStartOffset) {
        const buf = Buffer.alloc(size - serverTimingStartOffset);
        fssync.readSync(fd, buf, 0, buf.length, serverTimingStartOffset);
        const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean);
        for (const line of lines) {
          try { serverTimingEvents.push(JSON.parse(line)); } catch {}
        }
      }
    } finally {
      fssync.closeSync(fd);
    }
  }

  const messages = events.filter(item => item.type === 'console').flatMap(item => item.values.map(String));
  const scenePass = messages.some(m => m.includes('GODOTCSX_CHECK_SCENE_INSTANTIATE=PASS'));
  const sceneSkip = messages.some(m => m.includes('GODOTCSX_CHECK_SCENE_INSTANTIATE=SKIP'));
  const checks = Object.fromEntries(allMarkers.map(marker => [marker, messages.some(m => m.includes(marker))]));
  if (mode === 'normal') checks['GODOTCSX_CHECK_SCENE_INSTANTIATE=PASS|SKIP'] = scenePass || sceneSkip;
  checks['PAGE_READY=complete'] = state?.readyState === 'complete';

  const targetFrameReqs = networkRequests.filter(r => (!targetFrameId || !r.frameId || r.frameId === targetFrameId) && (!targetLoaderId || !r.loaderId || r.loaderId === targetLoaderId));
  const criticalLoaded = ['godot.js', 'godot.wasm', 'godot.pck'].every(name => {
    const req = targetFrameReqs.find(r => {
      try { return path.basename(new URL(r.url).pathname) === name; } catch { return false; }
    });
    return req && req.status >= 200 && req.status < 400 && !req.error;
  });
  checks['CRITICAL_ASSETS_LOADED'] = criticalLoaded;

  const browser = await (await fetch(`${chromeEndpoint}/json/version`)).json();
  const firstFrameEv = events.find(item => item.type === 'console' && item.values.some(v => String(v).includes('GODOTCSX_FIRST_FRAME=PASS')));
  const firstGodotEv = events.find(item => item.type === 'console' && item.values.some(v => String(v).startsWith('Godot Engine v')));
  const scriptBenchmarkLog = messages.find(v => v.includes('GODOTCSX_SCRIPT_BENCHMARK='));

  const failedRequests = targetFrameReqs.filter(r => {
    try {
      if (path.basename(new URL(r.url).pathname) === 'favicon.ico' && r.status === 404) return false;
    } catch {}
    return Boolean(r.error) || (typeof r.status === 'number' && r.status >= 400);
  });
  const fatalEvents = events.filter(item =>
    item.type === 'exception'
    || item.type === 'evaluationException'
    || (item.type === 'console' && item.values.some(v => /GODOTCSX_\S*=FAIL|Unsupported Mono import|RuntimeError:|out of sync/.test(String(v))))
  );

  const peakWasmMemoryBytes = Math.max(0, ...messages
    .filter(v => v.includes('GODOTCSX_MEMORY_SAMPLE=') || v.includes('GODOTCSX_MEMORY_BASELINE=') || v.includes('GODOTCSX_MEMORY_BENCHMARK='))
    .map(v => Number(v.slice(v.indexOf('=') + 1)))
    .filter(Number.isFinite));
  const peakJsHeapUsedBytes = Math.max(0, ...memorySamples.map(s => s.jsHeapUsedBytes || 0));
  const hostCpuPeakPercent = Math.max(0, ...hostSamples.map(s => s.busyPercent ?? 0));

  const setupTimings = {
    ...(externalSetupTimings || {}),
    artifactPreReadMs,
    pageCreateMs,
    cdpSetupMs,
    collectorWallTotalMs: round3(performance.now() - collectorStartMs),
  };

  const record = {
    schema: 1,
    kind: 'stage1-018-web-startup-profile',
    unitStandard: 'MB (1 MB = 1,048,576 bytes); durations in ms',
    batchId,
    experimentName,
    buildLabel,
    pairIndex,
    slotOrder,
    profileKey,
    attemptIndex,
    mode,
    cacheMode,
    cacheDisabled: cacheMode === 'disabled',
    stableUrl,
    probeEnabled: startupProbe,
    probeScriptIdentifier,
    route,
    testUrl,
    navigationUrl: navigationUrl.href,
    navigationBinding: {
      targetId: page.id ?? null,
      frameId: targetFrameId,
      loaderId: targetLoaderId,
      mainExecutionContextId: (() => {
        const matching = executionContexts.filter(c => c.isDefault && (!targetFrameId || c.frameId === targetFrameId) && c.origin && c.origin.startsWith('http://127.0.0.1:'));
        return matching.length ? matching[matching.length - 1].id : null;
      })(),
      executionContexts,
      frameNavigations,
      cdpOriginSec,
    },
    startedAt,
    finishedAt: new Date().toISOString(),
    browser,
    host: {
      platform: os.platform(),
      release: os.release(),
      architecture: os.arch(),
      cpu: os.cpus()[0].model,
      logicalCpuCount: os.cpus().length,
      totalMemoryMB: bytesToMB(os.totalmem()),
    },
    setupTimings,
    artifacts,
    state,
    checks,
    fatalEvents,
    failedRequests,
    evaluationFailuresDuringNavigation,
    firstFrameMs: (firstFrameEv && state?.timeOrigin) ? round3(firstFrameEv.timestamp - state.timeOrigin) : null,
    beforeEngineMs: (firstGodotEv && state?.timeOrigin) ? round3(firstGodotEv.timestamp - state.timeOrigin) : null,
    engineToFrameMs: (firstFrameEv && firstGodotEv) ? round3(firstFrameEv.timestamp - firstGodotEv.timestamp) : null,
    firstFrameMeasurement: (firstFrameEv && state?.timeOrigin)
      ? {
          eventTimestamp: firstFrameEv.timestamp,
          hostReceivedMs: firstFrameEv.hostReceivedMs,
          timeOrigin: state.timeOrigin,
          elapsedMs: round3(firstFrameEv.timestamp - state.timeOrigin),
        }
      : null,
    firstFrameSemanticsNote: 'GODOTCSX_FIRST_FRAME=PASS comes from MonoWasmHost.cpp frame_post_draw callback; it proves Godot completed its first post-draw callback, not physical display presentation.',
    scriptBenchmark: scriptBenchmarkLog ? JSON.parse(scriptBenchmarkLog.slice(scriptBenchmarkLog.indexOf('GODOTCSX_SCRIPT_BENCHMARK=') + 'GODOTCSX_SCRIPT_BENCHMARK='.length)) : null,
    peakWasmMemoryBytes,
    peakWasmMemoryMB: bytesToMB(peakWasmMemoryBytes),
    peakJsHeapUsedBytes,
    peakJsHeapUsedMB: bytesToMB(peakJsHeapUsedBytes),
    hostCpuPeakPercent: round3(hostCpuPeakPercent),
    hostSamples,
    memorySamples,
    browserTiming: {
      navigation: browserSnapshot.navigation,
      resources: browserSnapshot.resources,
    },
    startupProbe: browserSnapshot.probe,
    networkRequests,
    serverTimingEvents,
    events,
    // Keep legacy `requests` array shape for compatibility with existing script-benchmark verifiers
    requests: networkRequests.map(r => ({
      requestId: r.requestId,
      url: r.url,
      status: r.status,
      error: r.error,
      fromDiskCache: r.fromDiskCache,
    })),
  };

  record.timeline = analyzeStartupTimeline(record);

  await fs.mkdir(path.dirname(path.resolve(outputPath)), { recursive: true });
  await fs.writeFile(outputPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({
    mode,
    cacheMode,
    probeEnabled: startupProbe,
    buildLabel,
    outputPath,
    firstFrameMs: record.firstFrameMs,
    beforeEngineMs: record.beforeEngineMs,
    engineToFrameMs: record.engineToFrameMs,
    wasmApi: record.timeline.wasmInstantiation?.api ?? null,
    wasmDurationMs: record.timeline.wasmInstantiation?.durationMs ?? null,
    wasmFromDiskCache: record.timeline.resources.godotWasm.fromDiskCache,
    checksPassed: Object.values(checks).every(Boolean) && fatalEvents.length === 0 && failedRequests.length === 0,
  }));

  if (fatalEvents.length > 0 || failedRequests.length > 0 || Object.values(checks).some(passed => !passed)) {
    throw new Error(`Web startup profile run did not pass all checks. Raw record saved to ${outputPath}`);
  }
} finally {
  await call('Page.close').catch(() => {});
  socket.close();
  for (const pending of waiting.values()) clearTimeout(pending.timer);
}
