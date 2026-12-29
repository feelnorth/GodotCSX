'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..', '..', '..');
const lib = require(path.join(repoRoot, 'stage0', 'web', 'startup-attribution-lib.cjs'));
const verifier = require(path.join(repoRoot, 'stage0', 'web', 'editor', 'verify-stage1-018.cjs'));
const serveScript = path.join(repoRoot, 'stage0', 'web', 'serve-stage0.mjs');
const runnerScript = path.join(repoRoot, 'stage0', 'web', 'editor', 'run-stage1-018.ps1');

function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

function httpRequest(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method: 'GET', headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function waitForServer(port) {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await httpRequest(port, '/index.html');
      if (r.status === 200) return;
    } catch {}
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error(`serve-stage0 did not start on port ${port}`);
}

function createSyntheticBuildDir(dir, tag) {
  fs.mkdirSync(dir, { recursive: true });
  const files = {
    'index.html': Buffer.from(`<!doctype html><html><body>${tag}</body></html>`, 'utf8'),
    'godot.js': Buffer.from(`/* godot.js ${tag} */ console.log("${tag}");`, 'utf8'),
    'godot.wasm': Buffer.from(`WASM_PAYLOAD_${tag}_${'A'.repeat(2048)}`, 'utf8'),
    'godot.pck': Buffer.from(`PCK_PAYLOAD_${tag}_${'B'.repeat(1024)}`, 'utf8'),
  };
  const artifacts = [];
  for (const [name, buf] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), buf);
    artifacts.push({ name, bytes: buf.length, mb: lib.bytesToMB(buf.length), sha256: sha256Buf(buf) });
  }
  return artifacts;
}

let globalSampleSeq = 0;
function makeSyntheticRawSample({
  buildLabel,
  artifacts,
  batchId = 'test-batch-002',
  experimentName = 'historicalBatch1',
  pairIndex = 1,
  slotOrder = 'A->B',
  profileKey = null,
  mode = 'script-benchmark',
  cacheMode = 'disabled',
  probeEnabled = false,
  firstFrameMs = 2400,
  beforeEngineMs = 1900,
  wasmFetchStart = 120,
  wasmFetchEnd = 220,
  wasmApiStart = 140,
  wasmApiEnd = 250,
  idbStart = 255,
  idbEnd = 1850,
  fromDiskCache = false,
  port = 45678,
  startEpochMs = null,
  nonZeroAllocFrame = null,
}) {
  const seq = ++globalSampleSeq;
  const startedMs = startEpochMs ?? (1798500000000 + seq * 10000);
  const finishedMs = startedMs + 4000;
  const timeOrigin = startedMs + 50;
  const frameId = `FRAME-${seq}`;
  const loaderId = `LOADER-${seq}`;
  const ctxId = 10 + seq;
  const runSuffix = cacheMode === 'disabled' ? `run=stage18-${seq}` : '';
  const queryParts = [];
  if (runSuffix) queryParts.push(runSuffix);
  if (mode === 'script-benchmark') queryParts.push('script-benchmark=1');
  const docUrl = `http://127.0.0.1:${port}/index.html${queryParts.length ? '?' + queryParts.join('&') : ''}`;
  const artByName = Object.fromEntries(artifacts.map(a => [a.name, a]));

  const ev = (relMs, text) => ({
    type: 'console',
    level: 'log',
    values: [text],
    timestamp: timeOrigin + relMs,
    executionContextId: ctxId,
    hostReceivedMs: relMs + 5,
  });

  const events = [
    ev(beforeEngineMs, 'Godot Engine v4.6.2.stable.custom_build'),
    ev(beforeEngineMs + 220, 'OpenGL API OpenGL ES 3.0'),
    ev(beforeEngineMs + 280, 'GODOTCSX_ENGINE=PASS'),
    ev(beforeEngineMs + 340, 'GODOTCSX_GODOT_BINDINGS=PASS'),
    ev(beforeEngineMs + 380, 'GODOTCSX_AOT_REGISTERED_COUNT=41 managed=41'),
    ev(beforeEngineMs + 430, 'GODOTCSX_MONO_UNMANAGED_ENTRY=PASS'),
    ev(beforeEngineMs + 440, 'GODOTCSX_GODOT_HOST_BOOT=PASS'),
    ev(firstFrameMs, 'GODOTCSX_FIRST_FRAME=PASS'),
  ];

  let scriptBenchmark = null;
  if (mode === 'script-benchmark') {
    const samples = [];
    for (let i = 1; i <= 180; i++) {
      const allocBytes = (nonZeroAllocFrame === i) ? 4096 : 0;
      samples.push({
        frame: i,
        frame_delta_ms: 16.667,
        frame_script_calls: 1000,
        frame_script_notifications: 1000,
        managed_allocated_bytes: allocBytes,
        managed_allocated_mb: lib.round6(allocBytes / lib.BYTES_PER_MB),
        script_tree_ms: 1.5,
        wasm_heap_bytes: 40304640,
      });
    }
    scriptBenchmark = {
      node_count: 1000,
      warmup_frames: 60,
      measurement_frames: 180,
      total_script_calls: 240000,
      total_script_notifications: 242000,
      total_script_frees: 1000,
      peak_wasm_heap_bytes: 40304640,
      active_gchandles_after: 0,
      active_script_instances_after: 0,
      samples,
    };
    events.push(ev(firstFrameMs + 50, 'GODOTCSX_CHECK_SCRIPT_BENCHMARK=PASS'));
    events.push(ev(firstFrameMs + 55, `GODOTCSX_SCRIPT_BENCHMARK=${JSON.stringify(scriptBenchmark)}`));
  } else {
    const normalMarkers = [
      'GODOTCSX_API_TABLE=PASS methods=38 ok=true',
      'GODOTCSX_CHECK_MANAGED_CALL=PASS',
      'GODOTCSX_CHECK_EXCEPTION=PASS',
      'GODOTCSX_CHECK_TASK_DELAY=PASS',
      'GODOTCSX_CHECK_NODE2D=PASS',
      'GODOTCSX_CHECK_SIGNAL_EMIT=PASS',
      'GODOTCSX_CHECK_EXPORT_FIELD=PASS',
      'GODOTCSX_CHECK_SCRIPT_SCENE=PASS',
      'GODOTCSX_CHECK_CSHARP_NODE_SCRIPT=PASS',
      'GODOTCSX_CHECK_HUD_READY=PASS',
      'GODOTCSX_CHECK_GAMESTATE_READY=PASS',
      'GODOTCSX_CHECK_COLLECTIBLE_READY=PASS',
      'GODOTCSX_CHECK_SUBSCENE_SIGNAL=PASS',
      'GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS',
      'GODOTCSX_CHECK_SCRIPT_LIFETIME=PASS',
      'GODOTCSX_STAGE1_015_SUITE=PASS',
    ];
    normalMarkers.forEach((m, idx) => events.push(ev(firstFrameMs + 10 + idx, m)));
  }

  const cdpOriginSec = 1000 + seq * 10;
  const mkCdp = (name, startMs, endMs, bytes, isDoc = false) => ({
    requestId: `req-${seq}-${name}`,
    frameId,
    loaderId,
    resourceType: isDoc ? 'Document' : 'Fetch',
    url: isDoc ? docUrl : `http://127.0.0.1:${port}/${name}`,
    status: 200,
    fromDiskCache: isDoc ? false : fromDiskCache,
    fromServiceWorker: false,
    fromPrefetchCache: false,
    encodedDataLength: (!isDoc && fromDiskCache) ? 0 : bytes,
    responseHeaders: {
      'cache-control': cacheMode === 'disabled' ? 'no-store' : 'public, max-age=3600, immutable',
      'content-encoding': 'identity',
    },
    responseTiming: { proxyStart: -1, proxyEnd: -1, dnsStart: 0, dnsEnd: 0, connectStart: 0, connectEnd: 0.2, sendStart: 0.2, sendEnd: 0.3, receiveHeadersEnd: 1.5 },
    cdpRequestTimestampSec: cdpOriginSec + startMs / 1000,
    wallTimeSec: (timeOrigin + startMs) / 1000,
    cdpResponseTimestampSec: cdpOriginSec + (startMs + 2) / 1000,
    cdpFinishedTimestampSec: cdpOriginSec + endMs / 1000,
    relRequestStartMs: startMs,
    relResponseStartMs: startMs + 2,
    relFinishedMs: endMs,
    hostReceivedFinishedMs: endMs + 4,
    error: null,
  });

  const serverTimingEvents = fromDiskCache
    ? []
    : ['index.html', 'godot.js', 'godot.wasm', 'godot.pck'].map((name, idx) => ({
        reqSeq: idx + 1,
        pathname: `/${name}`,
        status: 200,
        bytesSent: artByName[name].bytes,
        bytesSentMB: lib.bytesToMB(artByName[name].bytes),
        responseFinishMs: 1.2,
      }));

  return {
    schema: 1,
    kind: 'stage1-018-web-startup-profile',
    batchId,
    experimentName,
    buildLabel,
    pairIndex,
    slotOrder,
    profileKey: profileKey || `prof-${seq}`,
    attemptIndex: 1,
    mode,
    cacheMode,
    cacheDisabled: cacheMode === 'disabled',
    probeEnabled,
    startedAt: new Date(startedMs).toISOString(),
    finishedAt: new Date(finishedMs).toISOString(),
    navigationUrl: docUrl,
    navigationBinding: {
      frameId,
      loaderId,
      mainExecutionContextId: ctxId,
      cdpOriginSec,
    },
    state: { url: docUrl, readyState: 'complete', timeOrigin },
    checks: { 'PAGE_READY=complete': true, CRITICAL_ASSETS_LOADED: true },
    artifacts,
    firstFrameMs,
    beforeEngineMs,
    engineToFrameMs: lib.round3(firstFrameMs - beforeEngineMs),
    firstFrameMeasurement: {
      timeOrigin,
      beforeEngineMs,
      engineToFrameMs: lib.round3(firstFrameMs - beforeEngineMs),
      firstFrameMs,
    },
    browserTiming: {
      navigation: {
        name: docUrl,
        fetchStart: 1,
        domainLookupStart: 1,
        domainLookupEnd: 1,
        connectStart: 1,
        connectEnd: 1.5,
        requestStart: 40,
        responseStart: 42,
        responseEnd: 43,
        domInteractive: 60,
        domContentLoadedEventEnd: 61,
        transferSize: artByName['index.html'].bytes,
      },
      resources: [
        { name: `http://127.0.0.1:${port}/godot.js`, startTime: 50, responseStart: 55, responseEnd: 90, transferSize: fromDiskCache ? 0 : artByName['godot.js'].bytes, encodedBodySize: artByName['godot.js'].bytes, decodedBodySize: artByName['godot.js'].bytes },
        { name: `http://127.0.0.1:${port}/godot.wasm`, startTime: wasmFetchStart, responseStart: wasmFetchStart + 5, responseEnd: wasmFetchEnd, transferSize: fromDiskCache ? 0 : artByName['godot.wasm'].bytes, encodedBodySize: artByName['godot.wasm'].bytes, decodedBodySize: artByName['godot.wasm'].bytes },
        { name: `http://127.0.0.1:${port}/godot.pck`, startTime: wasmFetchStart + 2, responseStart: wasmFetchStart + 6, responseEnd: wasmFetchStart + 30, transferSize: fromDiskCache ? 0 : artByName['godot.pck'].bytes, encodedBodySize: artByName['godot.pck'].bytes, decodedBodySize: artByName['godot.pck'].bytes },
      ],
    },
    networkRequests: [
      mkCdp('index.html', 1, 43, artByName['index.html'].bytes, true),
      mkCdp('godot.js', 50, 90, artByName['godot.js'].bytes, false),
      mkCdp('godot.wasm', wasmFetchStart, wasmFetchEnd, artByName['godot.wasm'].bytes, false),
      mkCdp('godot.pck', wasmFetchStart + 2, wasmFetchStart + 30, artByName['godot.pck'].bytes, false),
    ],
    serverTimingEvents,
    startupProbe: probeEnabled
      ? {
          schema: 2,
          timeOrigin,
          pageUrl: docUrl,
          installedAtMs: 0.5,
          wasmCalls: [
            { seq: 1, api: 'WebAssembly.instantiateStreaming', startMs: wasmApiStart, endMs: wasmApiEnd, durationMs: wasmApiEnd - wasmApiStart, status: 'resolved' },
          ],
          fetchCalls: [],
          canvasContextCalls: [{ seq: 2, contextType: 'webgl2', startMs: beforeEngineMs + 10, endMs: beforeEngineMs + 15, durationMs: 5, succeeded: true }],
          indexedDbCalls: [{ seq: 3, name: '/userfs', startMs: idbStart, endMs: idbEnd, durationMs: idbEnd - idbStart, status: 'success' }],
          errors: [],
        }
      : null,
    events,
    scriptBenchmark,
    fatalEvents: [],
    failedRequests: [],
    peakWasmMemoryBytes: 40304640,
    peakJsHeapUsedBytes: 25165824,
    hostCpuPeakPercent: 45.2,
    setupTimings: { artifactPreReadMs: 12, pageCreateMs: 20, cdpSetupMs: 15, collectorWallTotalMs: 3200 },
  };
}

function buildFullSyntheticV2Delivery(rootDir, buildADir, buildBDir, artsA, artsB, mutate = null) {
  const rawDir = path.join(rootDir, 'raw');
  fs.mkdirSync(rawDir, { recursive: true });
  const batchId = 'synth-batch-018-v2';
  let cursorMs = 1798500000000;
  const nextEpoch = () => {
    const t = cursorMs;
    cursorMs += 10000;
    return t;
  };
  const writeSample = (name, opts) => {
    const doc = makeSyntheticRawSample({ batchId, ...opts });
    if (mutate) mutate(name, doc);
    const abs = path.join(rawDir, name);
    fs.writeFileSync(abs, JSON.stringify(doc, null, 2), 'utf8');
    return `raw/${name}`;
  };

  const forwardOrders = new Set(['A->B', 'A1->A2', 'B1->B2', 'off->on', 'cold->warm']);
  const mkPairs = (expName, prefix, count, orders, baseOptsFn, candOptsFn) => {
    const out = [];
    for (let i = 1; i <= count; i++) {
      const ord = orders[(i - 1) % orders.length];
      const baseName = `${prefix}-p${i}-base.json`;
      const candName = `${prefix}-p${i}-cand.json`;
      let baseFile, candFile;
      if (forwardOrders.has(ord)) {
        const t1 = nextEpoch();
        const t2 = nextEpoch();
        baseFile = writeSample(baseName, { experimentName: expName, pairIndex: i, slotOrder: ord, startEpochMs: t1, ...baseOptsFn(i) });
        candFile = writeSample(candName, { experimentName: expName, pairIndex: i, slotOrder: ord, startEpochMs: t2, ...candOptsFn(i) });
      } else {
        const t1 = nextEpoch();
        const t2 = nextEpoch();
        candFile = writeSample(candName, { experimentName: expName, pairIndex: i, slotOrder: ord, startEpochMs: t1, ...candOptsFn(i) });
        baseFile = writeSample(baseName, { experimentName: expName, pairIndex: i, slotOrder: ord, startEpochMs: t2, ...baseOptsFn(i) });
      }
      out.push({ pair: i, order: ord, baselineFile: baseFile, candidateFile: candFile });
    }
    return out;
  };

  const manifest = {
    schema: 2,
    batchId,
    experiments: {
      sameBuildAA: mkPairs('sameBuildAA', 'aa', 4, ['A1->A2', 'A2->A1'], () => ({ buildLabel: 'A_015', artifacts: artsA, probeEnabled: false }), () => ({ buildLabel: 'A_015', artifacts: artsA, probeEnabled: false, firstFrameMs: 2420 })),
      sameBuildBB: mkPairs('sameBuildBB', 'bb', 4, ['B1->B2', 'B2->B1'], () => ({ buildLabel: 'B_016', artifacts: artsB, probeEnabled: false }), () => ({ buildLabel: 'B_016', artifacts: artsB, probeEnabled: false, firstFrameMs: 2410 })),
      historicalBatch1: mkPairs('historicalBatch1', 'hb1', 4, ['A->B', 'B->A'], () => ({ buildLabel: 'A_015', artifacts: artsA, probeEnabled: false }), () => ({ buildLabel: 'B_016', artifacts: artsB, probeEnabled: false, firstFrameMs: 2450 })),
      historicalBatch2: mkPairs('historicalBatch2', 'hb2', 4, ['B->A', 'A->B'], () => ({ buildLabel: 'A_015', artifacts: artsA, probeEnabled: false }), () => ({ buildLabel: 'B_016', artifacts: artsB, probeEnabled: false, firstFrameMs: 2390 })),
      normalSceneAB: mkPairs('normalSceneAB', 'norm', 4, ['A->B', 'B->A'], () => ({ buildLabel: 'A_015', artifacts: artsA, mode: 'normal', probeEnabled: false }), () => ({ buildLabel: 'B_016', artifacts: artsB, mode: 'normal', probeEnabled: false, firstFrameMs: 2430 })),
      diagnosticBreakdownAB: mkPairs('diagnosticBreakdownAB', 'diag', 4, ['A->B', 'B->A'], () => ({ buildLabel: 'A_015', artifacts: artsA, probeEnabled: true }), () => ({ buildLabel: 'B_016', artifacts: artsB, probeEnabled: true, firstFrameMs: 2440 })),
      cacheColdVsWarmA: mkPairs('cacheColdVsWarmA', 'cacheA', 3, ['cold->warm'], i => ({ buildLabel: 'A_015', artifacts: artsA, cacheMode: 'cold-enabled', fromDiskCache: false, probeEnabled: true, port: 46000 + i, profileKey: `cache-a-p${i}` }), i => ({ buildLabel: 'A_015', artifacts: artsA, cacheMode: 'warm-reuse', fromDiskCache: true, probeEnabled: true, port: 46000 + i, profileKey: `cache-a-p${i}`, firstFrameMs: 1100, beforeEngineMs: 700, idbEnd: 650 })),
      cacheColdVsWarmB: mkPairs('cacheColdVsWarmB', 'cacheB', 3, ['cold->warm'], i => ({ buildLabel: 'B_016', artifacts: artsB, cacheMode: 'cold-enabled', fromDiskCache: false, probeEnabled: true, port: 46100 + i, profileKey: `cache-b-p${i}` }), i => ({ buildLabel: 'B_016', artifacts: artsB, cacheMode: 'warm-reuse', fromDiskCache: true, probeEnabled: true, port: 46100 + i, profileKey: `cache-b-p${i}`, firstFrameMs: 1120, beforeEngineMs: 710, idbEnd: 660 })),
      probeOverhead: mkPairs('probeOverhead', 'probe', 4, ['off->on', 'on->off'], () => ({ buildLabel: 'B_016', artifacts: artsB, probeEnabled: false }), () => ({ buildLabel: 'B_016', artifacts: artsB, probeEnabled: true, firstFrameMs: 2415 })),
      warmProfileControlAB: mkPairs('warmProfileControlAB', 'warmprof', 4, ['A->B', 'B->A'], () => ({ buildLabel: 'A_015', artifacts: artsA, probeEnabled: false, firstFrameMs: 1200, beforeEngineMs: 800 }), () => ({ buildLabel: 'B_016', artifacts: artsB, probeEnabled: false, firstFrameMs: 1210, beforeEngineMs: 805 })),
    },
  };
  if (mutate) mutate('manifest', manifest);
  const manifestPath = path.join(rootDir, 'experiment-manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  return manifestPath;
}

test('STAGE1-018 R2 probe preserves exact Promise identity (===), getter-safe fetch inputs, return values, and rejections', async () => {
  let clock = 10;
  const listeners = new Map();
  class FakeIDBFactory {
    open(name) {
      const req = { name, addEventListener(evt, fn) { listeners.set(evt, fn); } };
      queueMicrotask(() => {
        clock += 12.5;
        if (listeners.has('success')) listeners.get('success')();
      });
      return req;
    }
  }
  class FakeCanvas {
    getContext(type) {
      clock += 3.5;
      if (type === 'throw') throw new Error('gl_boom');
      return { kind: type };
    }
  }
  const nativeWasmPromise = Promise.resolve({ instance: { tag: 'inst' }, module: { tag: 'mod' } });
  const nativeFetchPromise = Promise.resolve({ status: 200, url: 'data:text/plain,ok', headers: new Map([['content-length', '2']]), text: async () => 'ok' });

  const sandbox = {
    location: { href: 'http://127.0.0.1:45678/index.html?script-benchmark=1' },
    performance: { timeOrigin: 1798500000123.4, now: () => (clock += 1) },
    console: { log: () => {} },
    WebAssembly: {
      instantiateStreaming: (respPromise) => {
        if (respPromise && respPromise.__fail) return Promise.reject(new Error('wasm_reject'));
        return nativeWasmPromise;
      },
      compile: () => nativeWasmPromise,
    },
    fetch: (input) => {
      if (String(input).includes('fail')) return Promise.reject(new Error('net_fail'));
      return nativeFetchPromise;
    },
    HTMLCanvasElement: FakeCanvas,
    IDBFactory: FakeIDBFactory,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(lib.buildStartupProbeScript(), sandbox);

  // Exact Promise identity (===) MUST be preserved for both WebAssembly and fetch!
  const pWasm = sandbox.WebAssembly.compile(new Uint8Array(1));
  assert.equal(pWasm, nativeWasmPromise, 'WebAssembly wrapper must preserve exact Promise identity (===)');
  const ok = await sandbox.WebAssembly.instantiateStreaming(Promise.resolve({ url: 'http://127.0.0.1/godot.wasm', status: 200 }));
  assert.equal(ok.instance.tag, 'inst');
  await assert.rejects(() => sandbox.WebAssembly.instantiateStreaming({ __fail: true }), /wasm_reject/);

  // Getter-safe fetch input (from review-01/evidence-checks.cjs): must NOT invoke throwing `url` getter!
  const trickyInput = { get url() { throw new Error('unexpected getter'); }, toString() { return 'data:text/plain,ok'; } };
  const pFetch = sandbox.fetch(trickyInput);
  assert.equal(pFetch, nativeFetchPromise, 'fetch wrapper must preserve exact Promise identity (===)');
  const fRes = await pFetch;
  assert.equal(await fRes.text(), 'ok');
  await assert.rejects(() => sandbox.fetch('http://127.0.0.1/fail'), /net_fail/);

  const ctx = new sandbox.HTMLCanvasElement().getContext('webgl2');
  assert.equal(ctx.kind, 'webgl2');
  assert.throws(() => new sandbox.HTMLCanvasElement().getContext('throw'), /gl_boom/);

  const idbReq = new sandbox.IDBFactory().open('/userfs');
  assert.equal(idbReq.name, '/userfs');
  await new Promise(r => setTimeout(r, 15));

  const probe = sandbox.__godotcsxStartupProbe;
  assert.equal(probe.timeOrigin, 1798500000123.4);
  assert.equal(probe.pageUrl, 'http://127.0.0.1:45678/index.html?script-benchmark=1');
  assert.equal(probe.wasmCalls.length, 3);
  assert.equal(probe.wasmCalls[1].status, 'resolved');
  assert.equal(probe.wasmCalls[2].status, 'rejected');
  assert.equal(probe.fetchCalls.length, 2);
  assert.equal(probe.fetchCalls[0].outcome, 'resolved');
  assert.equal(probe.fetchCalls[1].outcome, 'rejected');
  assert.equal(probe.indexedDbCalls.length, 1);
  assert.equal(probe.indexedDbCalls[0].status, 'success');
});

test('STAGE1-018 serve-stage0.mjs preserves default no-store and supports --cache-profile immutable, ETag 304, and --timing-log', async () => {
  const tmp = makeTempDir('godotcsx-018-srv-');
  try {
    createSyntheticBuildDir(tmp, 'SRV');
    const portDefault = await getFreePort();
    const p1 = spawn(process.execPath, [serveScript, '--root', tmp, '--port', String(portDefault)], { stdio: 'ignore' });
    try {
      await waitForServer(portDefault);
      const r1 = await httpRequest(portDefault, '/godot.wasm');
      assert.equal(r1.status, 200);
      assert.equal(r1.headers['cache-control'], 'no-store');
      assert.equal(r1.headers.etag, undefined);
    } finally { p1.kill(); }

    const portCache = await getFreePort();
    const timingLog = path.join(tmp, 'srv-timing.ndjson');
    const p2 = spawn(process.execPath, [serveScript, '--root', tmp, '--port', String(portCache), '--cache-profile', 'immutable', '--timing-log', timingLog], { stdio: 'ignore' });
    try {
      await waitForServer(portCache);
      const r1 = await httpRequest(portCache, '/godot.wasm');
      assert.equal(r1.status, 200);
      assert.equal(r1.headers['cache-control'], 'public, max-age=3600, immutable');
      assert(typeof r1.headers.etag === 'string' && r1.headers.etag.startsWith('W/"'));
      const r304 = await httpRequest(portCache, '/godot.wasm', { 'If-None-Match': r1.headers.etag });
      assert.equal(r304.status, 304);
      assert.equal(r304.body.length, 0);
      const lines = fs.readFileSync(timingLog, 'utf8').trim().split(/\r?\n/).map(l => JSON.parse(l));
      const wasm200 = lines.find(e => e.pathname === '/godot.wasm' && e.status === 200);
      const wasm304 = lines.find(e => e.pathname === '/godot.wasm' && e.status === 304);
      assert(wasm200 && wasm200.bytesSentMB > 0 && typeof wasm200.responseFinishMs === 'number');
      assert(wasm304 && wasm304.notModified304 === true && wasm304.bytesSent === 0);
    } finally { p2.kill(); }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('STAGE1-018 R2 analyzeStartupTimeline counts ONLY directly observed intervals, preserves overlaps, and separates uninstrumented spans', () => {
  const tmp = makeTempDir('godotcsx-018-tl-');
  try {
    const arts = createSyntheticBuildDir(tmp, 'TL');
    // 1. Instrumented (probe=ON): genuine overlap preserved, idbEnd->firstGodotLog (60ms) stays in combinedOrUnobservedGaps!
    const rawOn = makeSyntheticRawSample({
      buildLabel: 'A_015',
      artifacts: arts,
      probeEnabled: true,
      wasmFetchStart: 120,
      wasmFetchEnd: 220,
      wasmApiStart: 140,
      wasmApiEnd: 260,
      idbStart: 265,
      idbEnd: 1840,
      beforeEngineMs: 1900,
      firstFrameMs: 2400,
    });
    const tlOn = lib.analyzeStartupTimeline(rawOn);
    assert.equal(tlOn.overlaps.wasmFetchAndCompile.overlaps, true);
    assert.equal(tlOn.overlaps.wasmFetchAndCompile.overlapMs, 80);
    assert.equal(tlOn.derivedPhases.wasmTailAfterFetchEndMs, 40);
    assert.equal(tlOn.derivedPhases.indexedDbInitMs, 1575);
    assert.equal(tlOn.derivedPhases.indexedDbEndToFirstGodotLogCombinedMs, 60);
    // Unobserved/combined MUST include the 60ms idbEnd->firstGodotLog span (NOT padded as covered!)
    assert(tlOn.beforeEngineCoverage.unobservedOrCombinedMs >= 60, `Expected unobservedOrCombinedMs >= 60, got ${tlOn.beforeEngineCoverage.unobservedOrCombinedMs}`);
    assert(tlOn.beforeEngineCoverage.combinedOrUnobservedGaps.some(g => g.classification === 'idb_end_to_first_godot_log_combined' && g.durationMs === 60));
    assert.equal(tlOn.beforeEngineCoverage.denominatorName, 'beforeEngineMs');
    assert.equal(tlOn.beforeEngineCoverage.denominatorMs, 1900);
    assert.equal(tlOn.perNavigationShares.htmlWaitPlusIdbPctOfFirstFrame, lib.round3(((39 + 1575) / 2400) * 100));

    // 2. Uninstrumented (probe=OFF): wasmInstantiation is null, wasmEndToFirstGodotLogMs is null, combined span labeled accurately!
    const rawOff = makeSyntheticRawSample({
      buildLabel: 'B_016',
      artifacts: arts,
      probeEnabled: false,
      wasmFetchStart: 120,
      wasmFetchEnd: 220,
      beforeEngineMs: 1900,
      firstFrameMs: 2400,
    });
    const tlOff = lib.analyzeStartupTimeline(rawOff);
    assert.equal(tlOff.wasmInstantiation, null);
    assert.equal(tlOff.derivedPhases.wasmEndToFirstGodotLogMs, null);
    assert.equal(tlOff.derivedPhases.wasmFetchEndToFirstGodotLogCombinedMs, 1680);
    assert(tlOff.beforeEngineCoverage.combinedOrUnobservedGaps.some(g => g.classification === 'wasm_fetch_end_to_first_godot_log_uninstrumented_combined' && g.durationMs === 1680));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('STAGE1-018 R3 parseNodeTestSummary accepts TAP & spec formats and rejects missing counts, failures, skips, cancels, and low totals', () => {
  const tapOk = '# tests 108\n# suites 0\n# pass 108\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';
  const rTap = lib.parseNodeTestSummary(tapOk, { exitCode: 0, minTests: 103 });
  assert.equal(rTap.passed, true);
  assert.equal(rTap.tests, 108);
  assert.equal(rTap.pass, 108);

  const specOk = 'ℹ tests 112\nℹ suites 0\nℹ pass 112\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\n';
  const rSpec = lib.parseNodeTestSummary(specOk, { exitCode: 0, minTests: 103 });
  assert.equal(rSpec.passed, true);
  assert.equal(rSpec.tests, 112);

  assert.equal(lib.parseNodeTestSummary('no summary here', { exitCode: 0, minTests: 103 }).passed, false);
  assert.equal(lib.parseNodeTestSummary('ℹ tests 108\nℹ pass 107\nℹ fail 1\nℹ skipped 0\nℹ cancelled 0\n', { exitCode: 0, minTests: 103 }).passed, false);
  assert.equal(lib.parseNodeTestSummary('ℹ tests 108\nℹ pass 107\nℹ fail 0\nℹ skipped 1\nℹ cancelled 0\n', { exitCode: 0, minTests: 103 }).passed, false);
  assert.equal(lib.parseNodeTestSummary('ℹ tests 108\nℹ pass 107\nℹ fail 0\nℹ skipped 0\nℹ cancelled 1\n', { exitCode: 0, minTests: 103 }).passed, false);
  assert.equal(lib.parseNodeTestSummary('ℹ tests 50\nℹ pass 50\nℹ fail 0\nℹ skipped 0\nℹ cancelled 0\n', { exitCode: 0, minTests: 103 }).passed, false);
  assert.equal(lib.parseNodeTestSummary(specOk, { exitCode: 1, minTests: 103 }).passed, false);
});

test('STAGE1-018 R1 verifyStage1018Delivery accepts valid schema 2 delivery and rejects ALL 24+ negative counterexamples', () => {
  const tmp = makeTempDir('godotcsx-018-ver2-');
  try {
    const buildADir = path.join(tmp, 'buildA');
    const buildBDir = path.join(tmp, 'buildB');
    const artsA = createSyntheticBuildDir(buildADir, 'BUILD_A');
    const artsB = createSyntheticBuildDir(buildBDir, 'BUILD_B');

    // 1. Positive control (full schema 2 delivery + summary + acceptance cross-check)
    const okRoot = path.join(tmp, 'ok');
    const okManifest = buildFullSyntheticV2Delivery(okRoot, buildADir, buildBDir, artsA, artsB);
    const verified = verifier.verifyStage1018Delivery({ evidenceRoot: okRoot, manifestPath: okManifest, buildADir, buildBDir });
    assert.equal(verified.passed, true);
    assert.equal(verified.nonZeroSteadyAllocCount, 0);
    assert.equal(verified.experiments.historicalCombined.pairs.length, 8);
    assert.equal(verified.experiments.diagnosticBreakdownAB.pairs.length, 4);
    assert.equal(verified.experiments.warmProfileControlAB.pairs.length, 4);

    const summaryPath = path.join(okRoot, 'summary.json');
    fs.writeFileSync(summaryPath, JSON.stringify(verified, null, 2));
    const acceptancePath = path.join(okRoot, 'acceptance.json');
    const validAcceptance = {
      schema: 2,
      passed: true,
      batchId: verified.batchId,
      builds: verified.builds,
      experimentsSummary: verified.experiments,
      nonZeroSteadyAllocCount: 0,
      nonZeroSteadyAllocations: [],
      regressions: {
        skipped: false,
        allPassed: true,
        realClock: { passed: true, tests: 108, pass: 108, fail: 0, skipped: 0, cancelled: 0 },
        plus30dClock: { passed: true, tests: 108, pass: 108, fail: 0, skipped: 0, cancelled: 0 },
      },
      chromeTempHygiene: { allCleanupSucceeded: true },
    };
    fs.writeFileSync(acceptancePath, JSON.stringify(validAcceptance, null, 2));
    verifier.verifyStage1018Delivery({ evidenceRoot: okRoot, manifestPath: okManifest, buildADir, buildBDir, summaryPath, acceptancePath });

    // 2. Full summary & acceptance tampering counterexamples
    const tamperSummary = (label, fn, errRe) => {
      const copy = JSON.parse(JSON.stringify(verified));
      fn(copy);
      const p = path.join(okRoot, `tamper-${label}.json`);
      fs.writeFileSync(p, JSON.stringify(copy, null, 2));
      assert.throws(() => verifier.verifyStage1018Delivery({ evidenceRoot: okRoot, manifestPath: okManifest, buildADir, buildBDir, summaryPath: p }), errRe, `Summary tamper '${label}' must fail`);
    };
    tamperSummary('first-frame', s => { s.experiments.historicalBatch1.stats.metrics.firstFrameMs.diff.median += 999; }, /tampered/);
    tamperSummary('idb-median', s => { s.experiments.diagnosticBreakdownAB.stats.metrics.indexedDbInitMs.diff.median += 9999; }, /tampered/);
    tamperSummary('build-hash', s => { s.builds.A_015.buildIdSha256 = '0'.repeat(64); }, /tampered builds/);
    tamperSummary('alloc-count', s => { s.nonZeroSteadyAllocCount = 99; }, /tampered nonZeroSteadyAllocCount/);
    tamperSummary('pair-order', s => { s.experiments.historicalBatch1.pairs[0].order = 'B->A'; }, /tampered/);

    const badAccPath = path.join(okRoot, 'bad-acceptance.json');
    const badAcc = JSON.parse(JSON.stringify(validAcceptance));
    badAcc.regressions.realClock.tests = 0;
    fs.writeFileSync(badAccPath, JSON.stringify(badAcc, null, 2));
    assert.throws(
      () => verifier.verifyStage1018Delivery({ evidenceRoot: okRoot, manifestPath: okManifest, buildADir, buildBDir, summaryPath, acceptancePath: badAccPath }),
      /realClock\.tests/
    );

    // 3. All R1 raw & manifest negative counterexamples
    const negCases = [
      ['missing_first_frame_marker', (n, d) => { if (n === 'hb1-p1-base.json') d.events = d.events.filter(e => !e.values.some(v => String(v).includes('GODOTCSX_FIRST_FRAME=PASS'))); }, /GODOTCSX_FIRST_FRAME=PASS/],
      ['duplicate_singleton_marker', (n, d) => { if (n === 'hb1-p1-base.json') d.events.push({ ...d.events[0], values: ['GODOTCSX_FIRST_FRAME=PASS'] }); }, /expected exactly 1 .*found 2/],
      ['duplicate_bindings_pass', (n, d) => { if (n === 'hb1-p1-base.json') { const ev = d.events.find(e => String(e.values?.[0]).includes('BINDINGS=PASS')); d.events.push(ev); } }, /GODOTCSX_GODOT_BINDINGS=PASS/],
      ['mixed_clock_negative_duration', (n, d) => { if (n === 'hb1-p1-base.json') { const ff = d.events.find(e => e.values.includes('GODOTCSX_FIRST_FRAME=PASS')); ff.timestamp = d.firstFrameMeasurement.timeOrigin + 100; } }, /firstFrame timestamp .* < Godot Engine log timestamp/],
      ['clock_drift_30s', (n, d) => { if (n === 'hb1-p1-base.json') d.navigationBinding.cdpOriginSec += 30; }, /CDP clock drift/],
      ['cross_page_loader_id_mismatch', (n, d) => { if (n === 'hb1-p1-base.json') d.networkRequests.find(r => r.url.endsWith('godot.wasm')).loaderId = 'FOREIGN-LOADER'; }, /not bound to target navigation frameId\/loaderId/],
      ['execution_context_mismatch', (n, d) => { if (n === 'hb1-p1-base.json') d.events.find(e => e.values.includes('GODOTCSX_FIRST_FRAME=PASS')).executionContextId = 9999; }, /executionContextId/],
      ['wrong_page_url', (n, d) => { if (n === 'hb1-p1-base.json') d.state.url = 'http://127.0.0.1:9999/other.html'; }, /wrong page|state\.url/],
      ['missing_server_timing_cold', (n, d) => { if (n === 'hb1-p1-base.json') d.serverTimingEvents = []; }, /missing serverTimingEvents/],
      ['swapped_build_hash', (n, d) => { if (n === 'hb1-p1-base.json') d.artifacts = artsB; }, /wrong or swapped build|artifact hash/i],
      ['wrong_experiment_pair_metadata', (n, d) => { if (n === 'hb1-p1-base.json') { d.experimentName = 'warmProfileControlAB'; d.pairIndex = 99; d.slotOrder = 'B->A'; } }, /experimentName mismatch/],
      ['reverse_orders_chronology', (n, m) => { if (n === 'manifest') m.experiments.historicalBatch1.forEach(x => { x.order = x.order === 'A->B' ? 'B->A' : 'A->B'; }); }, /slotOrder mismatch|contradicts actual start times/],
      ['reuse_first_pair_four_times', (n, m) => { if (n === 'manifest') { const h = m.experiments.historicalBatch1[0]; m.experiments.historicalBatch1.forEach(x => Object.assign(x, { baselineFile: h.baselineFile, candidateFile: h.candidateFile })); } }, /pairIndex mismatch|duplicate sample/],
      ['reuse_whole_first_group', (n, m) => { if (n === 'manifest') m.experiments.historicalBatch2 = m.experiments.historicalBatch1; }, /experimentName mismatch|duplicate sample/],
      ['swap_probe_from_other_page', (n, d) => { if (n === 'diag-p1-base.json') d.startupProbe.timeOrigin += 5000; }, /cross-page probe swap/],
      ['missing_wasm_calls', (n, d) => { if (n === 'diag-p1-base.json') d.startupProbe.wasmCalls = []; }, /recorded 0 WebAssembly calls/],
      ['idb_after_first_frame', (n, d) => { if (n === 'diag-p1-base.json') Object.assign(d.startupProbe.indexedDbCalls[0], { startMs: 60000, endMs: 66000, durationMs: 6000 }); }, /exceeds firstFrameMs|exceeds beforeEngineMs/],
      ['forged_warm_cache_hit_cdp_false', (n, d) => { if (n === 'cacheA-p1-cand.json') { for (const r of d.networkRequests) r.fromDiskCache = false; } }, /forged or missed warm cache hit/],
      ['network_despite_cache_transfer', (n, d) => { if (n === 'cacheA-p1-cand.json') { d.browserTiming.resources.find(x => x.name.endsWith('godot.wasm')).transferSize = 15000000; d.networkRequests.find(x => x.url.endsWith('godot.wasm')).encodedDataLength = 15000000; } }, /forged warm disk-cache hit/],
      ['forged_warm_cache_hit_server_200', (n, d) => { if (n === 'cacheA-p1-cand.json') { d.serverTimingEvents = [{ pathname: '/godot.wasm', status: 200, bytesSent: 2048 }]; } }, /forged warm cache hit/],
      ['cache_profile_mismatch', (n, d) => { if (n === 'cacheA-p1-cand.json') d.profileKey = 'foreign-profile'; }, /different profileKeys/],
      ['cache_url_mismatch', (n, d) => { if (n === 'cacheA-p1-cand.json') { for (const r of d.networkRequests) r.url = r.url.replace('46001', '46999'); d.state.url = d.state.url.replace('46001', '46999'); d.navigationUrl = d.navigationUrl.replace('46001', '46999'); d.browserTiming.navigation.name = d.browserTiming.navigation.name.replace('46001', '46999'); d.startupProbe.pageUrl = d.startupProbe.pageUrl.replace('46001', '46999'); } }, /URL mismatch/],
      ['unexpected_cache_hit_in_disabled_mode', (n, d) => { if (n === 'hb1-p1-base.json') d.networkRequests.find(r => r.url.endsWith('godot.wasm')).fromDiskCache = true; }, /unexpected .*cache hit/],
      ['cross_batch_splice', (n, d) => { if (n === 'hb1-p2-cand.json') d.batchId = 'foreign-batch-999'; }, /batchId mismatch/],
      ['path_traversal_escape', (n, m) => { if (n === 'manifest') m.experiments.sameBuildAA[0].baselineFile = '../outside.json'; }, /escapes evidenceRoot|outside/i],
      ['unbalanced_ab_ba_order', (n, m) => { if (n === 'manifest') { for (const p of m.experiments.historicalBatch1) p.order = 'A->B'; } }, /slotOrder mismatch|unbalanced/i],
      ['benchmark_console_event_wrong', (n, d) => { if (n === 'hb1-p1-base.json') { const ev = d.events.find(e => e.values?.[0]?.startsWith?.('GODOTCSX_SCRIPT_BENCHMARK=')); ev.values[0] = 'GODOTCSX_SCRIPT_BENCHMARK={"node_count":1}'; } }, /node_count \(1\) !== 1000/],
      ['missing_normal_015_suite_marker', (n, d) => { if (n === 'norm-p1-base.json') d.events = d.events.filter(e => !e.values.some(v => String(v).includes('GODOTCSX_STAGE1_015_SUITE=PASS'))); }, /GODOTCSX_STAGE1_015_SUITE=PASS/],
    ];

    for (const [caseName, mutator, expectedErr] of negCases) {
      const caseRoot = path.join(tmp, `neg-${caseName}`);
      const mPath = buildFullSyntheticV2Delivery(caseRoot, buildADir, buildBDir, artsA, artsB, mutator);
      assert.throws(
        () => verifier.verifyStage1018Delivery({ evidenceRoot: caseRoot, manifestPath: mPath, buildADir, buildBDir }),
        expectedErr,
        `Expected counterexample '${caseName}' to fail with ${expectedErr}`
      );
    }

    // 4. Copied & renamed duplicate file (different path, same navIdentity!) MUST be rejected
    const dupRoot = path.join(tmp, 'neg-copied-rename');
    const dupManifest = buildFullSyntheticV2Delivery(dupRoot, buildADir, buildBDir, artsA, artsB);
    const mDup = JSON.parse(fs.readFileSync(dupManifest, 'utf8'));
    const srcRaw = JSON.parse(fs.readFileSync(path.join(dupRoot, mDup.experiments.historicalBatch1[0].baselineFile), 'utf8'));
    srcRaw.experimentName = 'historicalBatch2';
    srcRaw.pairIndex = 1;
    srcRaw.slotOrder = mDup.experiments.historicalBatch2[0].order;
    const renamedPath = path.join(dupRoot, 'raw', 'renamed-copy.json');
    fs.writeFileSync(renamedPath, JSON.stringify(srcRaw));
    mDup.experiments.historicalBatch2[0].baselineFile = 'raw/renamed-copy.json';
    fs.writeFileSync(dupManifest, JSON.stringify(mDup));
    assert.throws(
      () => verifier.verifyStage1018Delivery({ evidenceRoot: dupRoot, manifestPath: dupManifest, buildADir, buildBDir }),
      /duplicate navigation identity/
    );

    // 5. Junction / symlink outside evidenceRoot must be rejected
    const outsideDir = makeTempDir('godotcsx-018-outside-');
    try {
      fs.writeFileSync(path.join(outsideDir, 'stolen.json'), '{}', 'utf8');
      const juncPath = path.join(okRoot, 'raw', 'junc-escape');
      fs.symlinkSync(outsideDir, juncPath, 'junction');
      assert.throws(
        () => verifier.assertContainedFile(okRoot, 'raw/junc-escape/stolen.json', 'junction-test'),
        /symlink|junction|escapes evidenceRoot/i
      );
      fs.unlinkSync(juncPath);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }

    // 5b. output-hashes.json exact match passes & tampered file hash is rejected
    const crypto = require('node:crypto');
    const manifestBytes = fs.readFileSync(okManifest);
    const validHashesPath = path.join(okRoot, 'output-hashes.json');
    fs.writeFileSync(validHashesPath, JSON.stringify({
      schema: 1,
      batchId: verified.batchId,
      fileCount: 1,
      files: [{
        relativePath: 'experiment-manifest.json',
        bytes: manifestBytes.length,
        mb: lib.round6(manifestBytes.length / lib.BYTES_PER_MB),
        sha256: crypto.createHash('sha256').update(manifestBytes).digest('hex'),
      }],
    }));
    verifier.verifyStage1018Delivery({
      evidenceRoot: okRoot,
      manifestPath: okManifest,
      buildADir,
      buildBDir,
      outputHashesPath: validHashesPath,
    });
    const badHashesPath = path.join(okRoot, 'output-hashes-bad.json');
    fs.writeFileSync(badHashesPath, JSON.stringify({
      schema: 1,
      batchId: verified.batchId,
      fileCount: 1,
      files: [{
        relativePath: 'experiment-manifest.json',
        bytes: manifestBytes.length,
        mb: lib.round6(manifestBytes.length / lib.BYTES_PER_MB),
        sha256: '0'.repeat(64),
      }],
    }));
    assert.throws(
      () => verifier.verifyStage1018Delivery({
        evidenceRoot: okRoot,
        manifestPath: okManifest,
        buildADir,
        buildBDir,
        outputHashesPath: badHashesPath,
      }),
      /output-hashes sha256 mismatch/
    );

    // 6. Non-zero steady-state allocation is explicitly recorded (never hidden)
    const allocRoot = path.join(tmp, 'alloc-track');
    const allocManifest = buildFullSyntheticV2Delivery(allocRoot, buildADir, buildBDir, artsA, artsB, (n, d) => {
      if (n === 'hb1-p1-cand.json') {
        d.scriptBenchmark.samples[10].managed_allocated_bytes = 4096;
        d.scriptBenchmark.samples[10].managed_allocated_mb = lib.round6(4096 / lib.BYTES_PER_MB);
        const ev = d.events.find(e => e.values?.[0]?.startsWith?.('GODOTCSX_SCRIPT_BENCHMARK='));
        ev.values[0] = `GODOTCSX_SCRIPT_BENCHMARK=${JSON.stringify(d.scriptBenchmark)}`;
      }
    });
    const allocRes = verifier.verifyStage1018Delivery({ evidenceRoot: allocRoot, manifestPath: allocManifest, buildADir, buildBDir });
    assert.equal(allocRes.nonZeroSteadyAllocCount, 1);
    assert.equal(allocRes.nonZeroSteadyAllocations[0].samples[0].frame, 11);
    assert.equal(allocRes.nonZeroSteadyAllocations[0].samples[0].bytes, 4096);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('STAGE1-018 run-stage1-018.ps1 refuses archived 017/018-v1/review dirs, completed acceptance.json dirs, and unrecognized files', () => {
  const tmp = makeTempDir('godotcsx-018-guard-');
  try {
    for (const relProtected of [
      '.generated-checks/work-orders/stage1/stage1-017/implementation-03',
      '.generated-checks/work-orders/stage1/stage1-018/implementation-01',
      '.generated-checks/work-orders/stage1/stage1-018/rerun-01',
      '.generated-checks/work-orders/stage1/stage1-018/review-01',
    ]) {
      const rArch = spawnSync('pwsh', ['-NoProfile', '-File', runnerScript, '-OutputDir', relProtected, '-SkipUnitTests'], { cwd: repoRoot, encoding: 'utf8' });
      assert.notEqual(rArch.status, 0, `Expected protected dir ${relProtected} to be refused`);
      assert.match(rArch.stderr + rArch.stdout, /read-only archived|completed delivery|acceptance\.json/i);
    }

    const completedDir = path.join(tmp, 'completed');
    fs.mkdirSync(completedDir, { recursive: true });
    fs.writeFileSync(path.join(completedDir, 'acceptance.json'), '{"passed":true}\n');
    const rComp = spawnSync('pwsh', ['-NoProfile', '-File', runnerScript, '-OutputDir', completedDir, '-SkipUnitTests'], { cwd: repoRoot, encoding: 'utf8' });
    assert.notEqual(rComp.status, 0);
    assert.match(rComp.stderr + rComp.stdout, /acceptance\.json/i);

    const foreignDir = path.join(tmp, 'foreign');
    fs.mkdirSync(foreignDir, { recursive: true });
    fs.writeFileSync(path.join(foreignDir, 'user-sentinel.txt'), 'do-not-touch\n');
    const rForeign = spawnSync('pwsh', ['-NoProfile', '-File', runnerScript, '-OutputDir', foreignDir, '-SkipUnitTests'], { cwd: repoRoot, encoding: 'utf8' });
    assert.notEqual(rForeign.status, 0);
    assert.match(rForeign.stderr + rForeign.stdout, /unrecognized/i);
    assert.equal(fs.readFileSync(path.join(foreignDir, 'user-sentinel.txt'), 'utf8'), 'do-not-touch\n');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
