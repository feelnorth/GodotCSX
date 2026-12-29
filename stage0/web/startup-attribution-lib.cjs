'use strict';

/**
 * STAGE1-018 Web Startup & First-Frame Attribution Library
 *
 * Provides deterministic, self-contained utilities for:
 *   1. Read-only auditing & recomputation of STAGE1-017's 12 historical A/B pairs (24 raw records)
 *      identifying builds strictly by served file SHA-256 hashes (index.html, godot.js, godot.wasm, godot.pck).
 *   2. Building an opt-in, strictly non-mutating browser startup probe script injected via CDP
 *      Page.addScriptToEvaluateOnNewDocument (can be toggled OFF to measure probe overhead;
 *      preserves exact return values, promises, and exception semantics).
 *   3. Recomputing startup timeline intervals, genuine streaming/parallel overlap windows,
 *      and unexplained gaps from raw browser/CDP/server events without falsely flagging
 *      overlapping phases as time regressions.
 *   4. Statistical distribution & paired comparison metrics (median, IQR, min/max/range,
 *      slower/faster counts, >5% flagging, order breakdown AB vs BA).
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const BYTES_PER_MB = 1048576;
const CRITICAL_WEB_FILES = ['index.html', 'godot.js', 'godot.wasm', 'godot.pck'];
const OPTIONAL_WEB_FILES = ['godot.runtime.js', 'godot.wasm.br', 'godot.pck.br'];

const round3 = v => (typeof v === 'number' && Number.isFinite(v)) ? Number(v.toFixed(3)) : null;
const round4 = v => (typeof v === 'number' && Number.isFinite(v)) ? Number(v.toFixed(4)) : null;
const round6 = v => (typeof v === 'number' && Number.isFinite(v)) ? Number(v.toFixed(6)) : null;
const bytesToMB = b => (typeof b === 'number' && Number.isFinite(b)) ? round4(b / BYTES_PER_MB) : null;

function isSha256Hex(v) {
  return typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v);
}

function sha256File(filePath) {
  const buf = fs.readFileSync(filePath);
  return {
    bytes: buf.length,
    mb: bytesToMB(buf.length),
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
  };
}

function fingerprintWebBuildDir(webDir, label = null) {
  const resolved = path.resolve(webDir);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Web build directory not found: ${resolved}`);
  }
  const files = {};
  for (const name of CRITICAL_WEB_FILES) {
    const p = path.join(resolved, name);
    if (!fs.existsSync(p)) {
      throw new Error(`Required web build artifact missing: ${p}`);
    }
    files[name] = sha256File(p);
  }
  for (const name of OPTIONAL_WEB_FILES) {
    const p = path.join(resolved, name);
    if (fs.existsSync(p)) {
      files[name] = sha256File(p);
    }
  }
  const compositeInput = CRITICAL_WEB_FILES.map(n => `${n}:${files[n].sha256}`).join('\n');
  const buildIdSha256 = crypto.createHash('sha256').update(compositeInput, 'utf8').digest('hex');
  return {
    label,
    webDir: resolved,
    buildIdSha256,
    files,
  };
}

function identifyBuildFromArtifacts(artifacts, knownBuilds) {
  if (!Array.isArray(artifacts) || !Array.isArray(knownBuilds)) return null;
  const byName = new Map();
  for (const a of artifacts) {
    if (a && typeof a.name === 'string' && isSha256Hex(a.sha256)) {
      byName.set(a.name, a.sha256.toLowerCase());
    }
  }
  for (const kb of knownBuilds) {
    let matchedCount = 0;
    let mismatch = false;
    for (const req of ['godot.wasm', 'godot.pck', 'godot.js']) {
      if (!byName.has(req)) continue;
      if (byName.get(req) !== kb.files[req].sha256.toLowerCase()) {
        mismatch = true;
        break;
      }
      matchedCount++;
    }
    if (!mismatch && matchedCount === 3) {
      if (byName.has('index.html') && byName.get('index.html') !== kb.files['index.html'].sha256.toLowerCase()) {
        continue;
      }
      return kb.label;
    }
  }
  return null;
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  if (sorted.length === 1) return sorted[0];
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  const frac = rank - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

function computeDistribution(values) {
  const valid = (values || []).filter(v => typeof v === 'number' && Number.isFinite(v));
  if (!valid.length) return null;
  const sorted = [...valid].sort((a, b) => a - b);
  const mean = sorted.reduce((acc, v) => acc + v, 0) / sorted.length;
  const variance = sorted.reduce((acc, v) => acc + (v - mean) ** 2, 0) / sorted.length;
  const p25 = percentile(sorted, 25);
  const p50 = percentile(sorted, 50);
  const p75 = percentile(sorted, 75);
  const p95 = percentile(sorted, 95);
  return {
    count: sorted.length,
    min: round3(sorted[0]),
    p25: round3(p25),
    median: round3(p50),
    p75: round3(p75),
    iqr: round3(p75 - p25),
    p95: round3(p95),
    max: round3(sorted[sorted.length - 1]),
    range: round3(sorted[sorted.length - 1] - sorted[0]),
    mean: round3(mean),
    stddev: round3(Math.sqrt(variance)),
  };
}

function extractHistorical017Metrics(rawRecord, knownBuilds) {
  const events = Array.isArray(rawRecord.events) ? rawRecord.events : [];
  const consoleEvents = events.filter(e => e && e.type === 'console' && Array.isArray(e.values));
  const findFirstConsole = pred => consoleEvents.find(e => e.values.some(v => pred(String(v))));

  const timeOrigin = Number(rawRecord.firstFrameMeasurement?.timeOrigin ?? rawRecord.state?.timeOrigin);
  const engineLog = findFirstConsole(s => s.startsWith('Godot Engine v'));
  const firstFrameLog = findFirstConsole(s => s.includes('GODOTCSX_FIRST_FRAME=PASS'));
  const openGlLog = findFirstConsole(s => s.startsWith('OpenGL API '));
  const enginePassLog = findFirstConsole(s => s.includes('GODOTCSX_ENGINE=PASS'));
  const bindingsLog = findFirstConsole(s => s.includes('GODOTCSX_GODOT_BINDINGS=PASS'));
  const aotCountLog = findFirstConsole(s => s.includes('GODOTCSX_AOT_REGISTERED_COUNT='));

  const firstFrameMs = (firstFrameLog && Number.isFinite(timeOrigin))
    ? Number((firstFrameLog.timestamp - timeOrigin).toFixed(3))
    : null;
  const beforeEngineMs = (engineLog && Number.isFinite(timeOrigin))
    ? Number((engineLog.timestamp - timeOrigin).toFixed(3))
    : null;
  const engineToFrameMs = (firstFrameLog && engineLog)
    ? Number((firstFrameLog.timestamp - engineLog.timestamp).toFixed(3))
    : null;

  const sb = rawRecord.scriptBenchmark || null;
  const frameDeltas = Array.isArray(sb?.frame_delta_ms) ? sb.frame_delta_ms.filter(n => typeof n === 'number' && Number.isFinite(n)) : [];
  const scriptTimes = Array.isArray(sb?.script_tree_ms) ? sb.script_tree_ms.filter(n => typeof n === 'number' && Number.isFinite(n)) : [];
  const allocDeltas = Array.isArray(sb?.managed_alloc_delta_bytes) ? sb.managed_alloc_delta_bytes : [];
  const sortedFrames = [...frameDeltas].sort((a, b) => a - b);
  const sortedScripts = [...scriptTimes].sort((a, b) => a - b);
  const zeroAllocFrames = allocDeltas.filter(b => b === 0).length;
  const totalAllocBytes = allocDeltas.reduce((acc, b) => acc + (typeof b === 'number' ? b : 0), 0);

  const detectedBuild = identifyBuildFromArtifacts(rawRecord.artifacts, knownBuilds);
  return {
    detectedBuildByHash: detectedBuild,
    wasmSha256: rawRecord.artifacts?.find(a => a.name === 'godot.wasm')?.sha256 || null,
    pckSha256: rawRecord.artifacts?.find(a => a.name === 'godot.pck')?.sha256 || null,
    godotJsSha256: rawRecord.artifacts?.find(a => a.name === 'godot.js')?.sha256 || null,
    firstFrameMs,
    beforeEngineMs,
    engineToFrameMs,
    openGlMs: (openGlLog && Number.isFinite(timeOrigin)) ? round3(openGlLog.timestamp - timeOrigin) : null,
    enginePassMs: (enginePassLog && Number.isFinite(timeOrigin)) ? round3(enginePassLog.timestamp - timeOrigin) : null,
    bindingsPassMs: (bindingsLog && Number.isFinite(timeOrigin)) ? round3(bindingsLog.timestamp - timeOrigin) : null,
    aotRegisteredMs: (aotCountLog && Number.isFinite(timeOrigin)) ? round3(aotCountLog.timestamp - timeOrigin) : null,
    scriptP50Ms: round3(percentile(sortedScripts, 50)),
    scriptP95Ms: round3(percentile(sortedScripts, 95)),
    scriptP99Ms: round3(percentile(sortedScripts, 99)),
    frameDeltaP50Ms: round3(percentile(sortedFrames, 50)),
    frameDeltaP95Ms: round3(percentile(sortedFrames, 95)),
    frameDeltaP99Ms: round3(percentile(sortedFrames, 99)),
    peakWasmMB: bytesToMB(rawRecord.peakWasmMemoryBytes),
    steadyAllocFrames: allocDeltas.length,
    steadyAllocZeroFrames: zeroAllocFrames,
    steadyAllocTotalMB: round6(totalAllocBytes / BYTES_PER_MB),
    hostCpuPeakPercent: round3(rawRecord.hostCpuPeakPercent),
    networkStageTimingsStatus: 'uncollected_in_017_raw_record',
    wasmApiTimingsStatus: 'uncollected_in_017_raw_record',
  };
}

function computePairedDiffStats(pairs, metricKeys, { cadenceMaxDiffPct = 5 } = {}) {
  const comparablePairs = [];
  const mismatchedPairs = [];
  for (const p of pairs) {
    const bF = p.baseline?.frameDeltaP50Ms;
    const cF = p.candidate?.frameDeltaP50Ms;
    let comparable = true;
    let cadenceDiffPct = null;
    if (typeof bF === 'number' && typeof cF === 'number' && bF > 0 && cF > 0) {
      cadenceDiffPct = round3((Math.abs(cF - bF) / Math.min(bF, cF)) * 100);
      if (cadenceDiffPct > cadenceMaxDiffPct) comparable = false;
    }
    const annotated = { ...p, comparable, cadenceDiffPct };
    if (comparable) comparablePairs.push(annotated);
    else mismatchedPairs.push(annotated);
  }

  const summarizeSubset = subset => {
    const out = {};
    for (const key of metricKeys) {
      const baseVals = [];
      const candVals = [];
      const diffVals = [];
      const pctVals = [];
      let slowerCount = 0;
      let fasterCount = 0;
      let tiedCount = 0;
      for (const p of subset) {
        const bv = p.baseline?.[key];
        const cv = p.candidate?.[key];
        if (typeof bv !== 'number' || !Number.isFinite(bv) || typeof cv !== 'number' || !Number.isFinite(cv)) continue;
        baseVals.push(bv);
        candVals.push(cv);
        const diff = cv - bv;
        diffVals.push(diff);
        if (bv !== 0) pctVals.push((diff / bv) * 100);
        if (diff > 0) slowerCount++;
        else if (diff < 0) fasterCount++;
        else tiedCount++;
      }
      const diffDist = computeDistribution(diffVals);
      const pctDist = computeDistribution(pctVals);
      out[key] = {
        comparablePairCount: diffVals.length,
        baseline: computeDistribution(baseVals),
        candidate: computeDistribution(candVals),
        diff: diffDist,
        diffPct: pctDist,
        absDiffMax: diffVals.length ? round3(Math.max(...diffVals.map(v => Math.abs(v)))) : null,
        slowerCount,
        fasterCount,
        tiedCount,
        exceedsFivePct: pctDist ? Math.abs(pctDist.median) > 5 : false,
      };
    }
    return out;
  };

  const orderGroups = {};
  for (const p of comparablePairs) {
    const ord = p.order || 'unknown';
    if (!orderGroups[ord]) orderGroups[ord] = [];
    orderGroups[ord].push(p);
  }
  const byOrder = {};
  for (const [ord, list] of Object.entries(orderGroups)) {
    byOrder[ord] = { pairCount: list.length, metrics: summarizeSubset(list) };
  }

  return {
    totalPairs: pairs.length,
    comparablePairCount: comparablePairs.length,
    mismatchedPairCount: mismatchedPairs.length,
    mismatchedPairs: mismatchedPairs.map(p => ({ pair: p.pair, order: p.order, cadenceDiffPct: p.cadenceDiffPct })),
    metrics: summarizeSubset(comparablePairs),
    byOrder,
  };
}

function auditHistorical017Samples({ repoRoot }) {
  const root = path.resolve(repoRoot);
  const readJson = rel => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8').replace(/^\uFEFF/, ''));

  const acc015 = readJson('.generated-checks/work-orders/stage1/stage1-015/implementation-04/acceptance.json');
  const acc017Impl = readJson('.generated-checks/work-orders/stage1/stage1-017/implementation-03/acceptance.json');
  const acc017Rerun = readJson('.generated-checks/work-orders/stage1/stage1-017/rerun-03/acceptance.json');
  const reviewAudit = readJson('.generated-checks/work-orders/stage1/stage1-017/review-03/benchmark-audit.json');

  const buildARunDir = path.resolve(root, acc017Impl.comparisonBaseline015.buildRunDirectory);
  const buildBRunDir = path.resolve(root, acc017Impl.deliveredAcceptancePackage.buildRunDirectory);
  const buildAFrom015 = path.resolve(root, acc015.deliveredAcceptancePackage.buildRunDirectory);
  if (buildARunDir.toLowerCase() !== buildAFrom015.toLowerCase()) {
    throw new Error(`015 buildRunDirectory mismatch between 015 and 017 acceptance.json`);
  }

  const buildA = fingerprintWebBuildDir(path.join(buildARunDir, 'web'), 'A_015');
  const buildB = fingerprintWebBuildDir(path.join(buildBRunDir, 'web'), 'B_016');
  const knownBuilds = [buildA, buildB];

  const batchSpecs = [
    { name: 'implementation-03', shell: 'pwsh', abDir: '.generated-checks/work-orders/stage1/stage1-017/implementation-03/ab-vs-015' },
    { name: 'rerun-03', shell: 'git-bash', abDir: '.generated-checks/work-orders/stage1/stage1-017/rerun-03/ab-vs-015' },
    { name: 'review-03-independent', shell: 'pwsh-review', abDir: '.generated-checks/work-orders/stage1/stage1-017/review-03/independent/ab-vs-015' },
  ];

  const metricKeys = [
    'firstFrameMs',
    'beforeEngineMs',
    'engineToFrameMs',
    'scriptP50Ms',
    'scriptP95Ms',
    'scriptP99Ms',
    'frameDeltaP50Ms',
    'frameDeltaP95Ms',
    'frameDeltaP99Ms',
  ];

  const batches = [];
  const allPairs = [];
  let totalRawRecords = 0;
  let allHashesMatched = true;

  for (const spec of batchSpecs) {
    const absAbDir = path.join(root, spec.abDir);
    const rawPairsDoc = JSON.parse(fs.readFileSync(path.join(absAbDir, 'raw-pairs.json'), 'utf8').replace(/^\uFEFF/, ''));
    const pairs = [];
    for (const entry of rawPairsDoc.pairs) {
      const basePath = path.join(absAbDir, entry.baseline.rawFile);
      const candPath = path.join(absAbDir, entry.candidate.rawFile);
      const baseRaw = JSON.parse(fs.readFileSync(basePath, 'utf8'));
      const candRaw = JSON.parse(fs.readFileSync(candPath, 'utf8'));
      totalRawRecords += 2;
      const baseM = extractHistorical017Metrics(baseRaw, knownBuilds);
      const candM = extractHistorical017Metrics(candRaw, knownBuilds);
      if (baseM.detectedBuildByHash !== 'A_015' || candM.detectedBuildByHash !== 'B_016') {
        allHashesMatched = false;
      }
      const pairObj = {
        batch: spec.name,
        pair: entry.pair,
        order: entry.order === '015->016' ? 'A->B' : (entry.order === '016->015' ? 'B->A' : entry.order),
        originalOrderLabel: entry.order,
        baselineFile: path.relative(root, basePath).split(path.sep).join('/'),
        candidateFile: path.relative(root, candPath).split(path.sep).join('/'),
        baseline: baseM,
        candidate: candM,
        diffFirstFrameMs: round3(candM.firstFrameMs - baseM.firstFrameMs),
        diffBeforeEngineMs: round3(candM.beforeEngineMs - baseM.beforeEngineMs),
        diffEngineToFrameMs: round3(candM.engineToFrameMs - baseM.engineToFrameMs),
      };
      pairs.push(pairObj);
      allPairs.push(pairObj);
    }
    const summary = computePairedDiffStats(pairs, metricKeys);
    batches.push({
      name: spec.name,
      shell: spec.shell,
      abDir: spec.abDir,
      summary,
      pairs,
    });
  }

  const combined = computePairedDiffStats(allPairs, metricKeys);
  const reviewMatch = {
    reviewCombinedFirstFrameDiffMs: reviewAudit.combined.stats.firstFrameMs.ms,
    recomputedCombinedFirstFrameDiffMs: combined.metrics.firstFrameMs.diff.median,
    reviewCombinedBeforeEngineDiffMs: reviewAudit.combined.stats.beforeEngineMs.ms,
    recomputedCombinedBeforeEngineDiffMs: combined.metrics.beforeEngineMs.diff.median,
    reviewCombinedEngineToFrameDiffMs: reviewAudit.combined.stats.engineToFrameMs.ms,
    recomputedCombinedEngineToFrameDiffMs: combined.metrics.engineToFrameMs.diff.median,
    reviewCombinedSlowerCount: reviewAudit.combined.stats.firstFrameMs.slower,
    recomputedCombinedSlowerCount: combined.metrics.firstFrameMs.slowerCount,
    matchesWithin1Ms:
      Math.abs(reviewAudit.combined.stats.firstFrameMs.ms - combined.metrics.firstFrameMs.diff.median) <= 0.01
      && Math.abs(reviewAudit.combined.stats.beforeEngineMs.ms - combined.metrics.beforeEngineMs.diff.median) <= 0.01
      && Math.abs(reviewAudit.combined.stats.engineToFrameMs.ms - combined.metrics.engineToFrameMs.diff.median) <= 0.01
      && reviewAudit.combined.stats.firstFrameMs.slower === combined.metrics.firstFrameMs.slowerCount,
  };

  return {
    schema: 1,
    generatedAt: new Date().toISOString(),
    unitStandard: 'MB (1 MB = 1,048,576 bytes); durations in ms',
    builds: {
      A_015: { ...buildA, webDirRel: path.relative(root, buildA.webDir).split(path.sep).join('/') },
      B_016: { ...buildB, webDirRel: path.relative(root, buildB.webDir).split(path.sep).join('/') },
    },
    sizeDiffsBMinusAMB: Object.fromEntries(
      [...CRITICAL_WEB_FILES, ...OPTIONAL_WEB_FILES]
        .filter(n => buildA.files[n] && buildB.files[n])
        .map(n => [n, round4(buildB.files[n].mb - buildA.files[n].mb)])
    ),
    totalRawRecords,
    totalPairs: allPairs.length,
    allHashesMatchedExpectedBuild: allHashesMatched,
    historicalMetricsLimitation: 'Old 017 raw records did not capture CDP Network phase timestamps, HTTP cache headers, server read/send timings, or WebAssembly API call timestamps; those fields are explicitly marked uncollected_in_017_raw_record and are NEVER back-calculated from summaries.',
    firstFrameSemanticsNote: 'GODOTCSX_FIRST_FRAME=PASS is emitted from MonoWasmHost.cpp frame_post_draw callback; it proves Godot completed its first post-draw callback, NOT physical monitor presentation.',
    review03CrossCheck: reviewMatch,
    combined,
    batches,
    rerun03BuildMatchesImpl03: acc017Rerun.deliveredAcceptancePackage.buildRunDirectory === acc017Impl.deliveredAcceptancePackage.buildRunDirectory,
  };
}

/**
 * Generates a small, strictly read-only startup instrumentation script for
 * CDP Page.addScriptToEvaluateOnNewDocument.
 *
 * Guarantees:
 *   - Does NOT modify on-disk build files (index.html, godot.js, godot.wasm, godot.pck stay untouched).
 *   - Preserves exact return values, Promise chains, `this` bindings, and thrown/rejected errors.
 *   - Can be completely disabled (--no-startup-probe) to quantify probe overhead.
 */
function buildStartupProbeScript() {
  return `(() => {
    if (globalThis.__godotcsxStartupProbe) return;
    const now = () => performance.now();
    const probe = globalThis.__godotcsxStartupProbe = {
      schema: 2,
      timeOrigin: performance.timeOrigin,
      pageUrl: typeof location !== 'undefined' ? String(location.href) : null,
      installedAtMs: now(),
      wasmCalls: [],
      fetchCalls: [],
      canvasContextCalls: [],
      indexedDbCalls: [],
      errors: [],
    };
    let seq = 0;

    // 1. Wrap WebAssembly streaming/buffer compile & instantiate APIs preserving EXACT Promise identity (===)
    if (globalThis.WebAssembly) {
      const wasmApis = ['instantiateStreaming', 'instantiate', 'compileStreaming', 'compile'];
      for (const api of wasmApis) {
        const orig = globalThis.WebAssembly[api];
        if (typeof orig !== 'function') continue;
        try {
          const wrapped = function (...args) {
            const callSeq = ++seq;
            const startMs = now();
            const entry = {
              seq: callSeq,
              api: 'WebAssembly.' + api,
              startMs,
              endMs: null,
              durationMs: null,
              status: 'pending',
              byteLength: null,
              responseUrl: null,
              responseStatus: null,
              responseContentType: null,
              errorMessage: null,
            };
            const firstArg = args[0];
            if (firstArg && typeof firstArg === 'object') {
              if (ArrayBuffer.isView(firstArg) || firstArg instanceof ArrayBuffer) {
                entry.byteLength = firstArg.byteLength;
              } else if (typeof Response !== 'undefined' && firstArg instanceof Response) {
                entry.responseUrl = firstArg.url || null;
                entry.responseStatus = firstArg.status ?? null;
                try { entry.responseContentType = firstArg.headers?.get?.('content-type') ?? null; } catch {}
              } else if (typeof firstArg.then === 'function') {
                firstArg.then(r => {
                  if (r && typeof Response !== 'undefined' && r instanceof Response) {
                    entry.responseUrl = r.url || null;
                    entry.responseStatus = r.status ?? null;
                    try { entry.responseContentType = r.headers?.get?.('content-type') ?? null; } catch {}
                  }
                }, () => {});
              }
            }
            probe.wasmCalls.push(entry);
            try {
              const ret = orig.apply(this, args);
              if (ret && typeof ret.then === 'function') {
                // Attach non-intrusive observer without replacing returned Promise identity!
                ret.then(
                  () => {
                    entry.endMs = now();
                    entry.durationMs = entry.endMs - entry.startMs;
                    entry.status = 'resolved';
                  },
                  err => {
                    entry.endMs = now();
                    entry.durationMs = entry.endMs - entry.startMs;
                    entry.status = 'rejected';
                    entry.errorMessage = err instanceof Error ? err.message : String(err);
                  }
                );
                return ret;
              }
              entry.endMs = now();
              entry.durationMs = entry.endMs - entry.startMs;
              entry.status = 'returned_sync';
              return ret;
            } catch (syncErr) {
              entry.endMs = now();
              entry.durationMs = entry.endMs - entry.startMs;
              entry.status = 'threw_sync';
              entry.errorMessage = syncErr instanceof Error ? syncErr.message : String(syncErr);
              throw syncErr;
            }
          };
          Object.defineProperty(globalThis.WebAssembly, api, {
            value: wrapped,
            writable: true,
            configurable: true,
          });
        } catch (err) {
          probe.errors.push({ hook: 'WebAssembly.' + api, message: String(err) });
        }
      }
    }

    // 2. Wrap window.fetch preserving EXACT Promise identity (===) and NEVER invoking custom getters on input
    if (typeof globalThis.fetch === 'function') {
      const origFetch = globalThis.fetch;
      try {
        globalThis.fetch = function (input, init) {
          const callSeq = ++seq;
          const startMs = now();
          let safeUrl = null;
          if (typeof input === 'string') {
            safeUrl = input;
          } else if (typeof Request !== 'undefined' && input instanceof Request) {
            safeUrl = input.url;
          } else if (typeof URL !== 'undefined' && input instanceof URL) {
            safeUrl = input.href;
          }
          const entry = {
            seq: callSeq,
            url: safeUrl,
            startMs,
            headersMs: null,
            status: null,
            contentLength: null,
            contentEncoding: null,
            cacheControl: null,
            outcome: 'pending',
            errorMessage: null,
          };
          probe.fetchCalls.push(entry);
          try {
            const p = origFetch.apply(this, arguments);
            if (p && typeof p.then === 'function') {
              p.then(
                resp => {
                  entry.headersMs = now();
                  entry.status = resp?.status ?? null;
                  if (!entry.url && resp && typeof resp.url === 'string' && resp.url) {
                    entry.url = resp.url;
                  }
                  try {
                    const cl = resp?.headers?.get?.('content-length');
                    entry.contentLength = cl ? Number(cl) : null;
                    entry.contentEncoding = resp?.headers?.get?.('content-encoding') || null;
                    entry.cacheControl = resp?.headers?.get?.('cache-control') || null;
                  } catch {}
                  entry.outcome = 'resolved';
                },
                err => {
                  entry.headersMs = now();
                  entry.outcome = 'rejected';
                  entry.errorMessage = err instanceof Error ? err.message : String(err);
                }
              );
            }
            return p;
          } catch (syncErr) {
            entry.headersMs = now();
            entry.outcome = 'threw_sync';
            entry.errorMessage = syncErr instanceof Error ? syncErr.message : String(syncErr);
            throw syncErr;
          }
        };
      } catch (err) {
        probe.errors.push({ hook: 'fetch', message: String(err) });
      }
    }

    // 3. Observe HTMLCanvasElement.prototype.getContext (measures WebGL2 context creation cleanly)
    if (globalThis.HTMLCanvasElement && globalThis.HTMLCanvasElement.prototype && typeof globalThis.HTMLCanvasElement.prototype.getContext === 'function') {
      const origGetContext = globalThis.HTMLCanvasElement.prototype.getContext;
      try {
        globalThis.HTMLCanvasElement.prototype.getContext = function (contextType, ...rest) {
          const callSeq = ++seq;
          const startMs = now();
          const entry = {
            seq: callSeq,
            contextType: String(contextType),
            startMs,
            endMs: null,
            durationMs: null,
            succeeded: false,
            errorMessage: null,
          };
          probe.canvasContextCalls.push(entry);
          try {
            const ctx = origGetContext.apply(this, [contextType, ...rest]);
            entry.endMs = now();
            entry.durationMs = entry.endMs - entry.startMs;
            entry.succeeded = Boolean(ctx);
            return ctx;
          } catch (err) {
            entry.endMs = now();
            entry.durationMs = entry.endMs - entry.startMs;
            entry.succeeded = false;
            entry.errorMessage = err instanceof Error ? err.message : String(err);
            throw err;
          }
        };
      } catch (err) {
        probe.errors.push({ hook: 'HTMLCanvasElement.getContext', message: String(err) });
      }
    }

    // 4. Observe IDBFactory.prototype.open (measures Godot IDBFS /userfs IndexedDB init cleanly)
    if (globalThis.IDBFactory && globalThis.IDBFactory.prototype && typeof globalThis.IDBFactory.prototype.open === 'function') {
      const origIdbOpen = globalThis.IDBFactory.prototype.open;
      try {
        globalThis.IDBFactory.prototype.open = function (dbName, ...rest) {
          const callSeq = ++seq;
          const startMs = now();
          const entry = {
            seq: callSeq,
            name: String(dbName),
            startMs,
            endMs: null,
            durationMs: null,
            status: 'pending',
            errorMessage: null,
          };
          probe.indexedDbCalls.push(entry);
          const req = origIdbOpen.apply(this, [dbName, ...rest]);
          if (req && typeof req.addEventListener === 'function') {
            const finish = status => {
              if (entry.endMs === null) {
                entry.endMs = now();
                entry.durationMs = entry.endMs - entry.startMs;
                entry.status = status;
              }
            };
            req.addEventListener('success', () => finish('success'), { once: true });
            req.addEventListener('error', () => {
              entry.errorMessage = req.error ? String(req.error) : 'idb_error';
              finish('error');
            }, { once: true });
            req.addEventListener('blocked', () => {
              entry.errorMessage = 'idb_blocked';
            }, { once: true });
          }
          return req;
        };
      } catch (err) {
        probe.errors.push({ hook: 'IDBFactory.open', message: String(err) });
      }
    }
  })();`;
}

function mergeIntervals(intervals) {
  const valid = intervals
    .filter(iv => iv && typeof iv.startMs === 'number' && typeof iv.endMs === 'number' && Number.isFinite(iv.startMs) && Number.isFinite(iv.endMs) && iv.endMs > iv.startMs)
    .map(iv => ({ startMs: iv.startMs, endMs: iv.endMs, label: iv.label }))
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  if (!valid.length) return [];
  const merged = [{ startMs: valid[0].startMs, endMs: valid[0].endMs, labels: [valid[0].label] }];
  for (let i = 1; i < valid.length; i++) {
    const cur = valid[i];
    const last = merged[merged.length - 1];
    if (cur.startMs <= last.endMs) {
      if (cur.endMs > last.endMs) last.endMs = cur.endMs;
      if (!last.labels.includes(cur.label)) last.labels.push(cur.label);
    } else {
      merged.push({ startMs: cur.startMs, endMs: cur.endMs, labels: [cur.label] });
    }
  }
  return merged;
}

function computeIntervalOverlap(a, b) {
  if (!a || !b) return null;
  if (typeof a.startMs !== 'number' || typeof a.endMs !== 'number' || typeof b.startMs !== 'number' || typeof b.endMs !== 'number') return null;
  const startMs = Math.max(a.startMs, b.startMs);
  const endMs = Math.min(a.endMs, b.endMs);
  if (endMs <= startMs) {
    return { overlaps: false, overlapMs: 0, startMs: null, endMs: null };
  }
  return {
    overlaps: true,
    overlapMs: round3(endMs - startMs),
    startMs: round3(startMs),
    endMs: round3(endMs),
  };
}

function computeCoverageAndGaps(windowStartMs, windowEndMs, intervals, minGapMs = 0.5) {
  if (typeof windowStartMs !== 'number' || typeof windowEndMs !== 'number' || windowEndMs <= windowStartMs) {
    return { windowMs: null, coveredMs: 0, unexplainedMs: null, gaps: [] };
  }
  const clipped = intervals
    .filter(iv => iv && typeof iv.startMs === 'number' && typeof iv.endMs === 'number')
    .map(iv => ({
      label: iv.label,
      startMs: Math.max(windowStartMs, iv.startMs),
      endMs: Math.min(windowEndMs, iv.endMs),
    }))
    .filter(iv => iv.endMs > iv.startMs);
  const merged = mergeIntervals(clipped);
  let covered = 0;
  const gaps = [];
  let cursor = windowStartMs;
  for (const m of merged) {
    if (m.startMs - cursor >= minGapMs) {
      gaps.push({
        startMs: round3(cursor),
        endMs: round3(m.startMs),
        durationMs: round3(m.startMs - cursor),
        kind: 'unexplained_or_combined_gap',
      });
    }
    covered += m.endMs - m.startMs;
    cursor = Math.max(cursor, m.endMs);
  }
  if (windowEndMs - cursor >= minGapMs) {
    gaps.push({
      startMs: round3(cursor),
      endMs: round3(windowEndMs),
      durationMs: round3(windowEndMs - cursor),
      kind: 'unexplained_or_combined_gap',
    });
  }
  const windowMs = windowEndMs - windowStartMs;
  const unexplainedMs = Math.max(0, windowMs - covered);
  return {
    windowMs: round3(windowMs),
    coveredMs: round3(covered),
    unexplainedMs: round3(unexplainedMs),
    mergedIntervals: merged.map(m => ({ startMs: round3(m.startMs), endMs: round3(m.endMs), durationMs: round3(m.endMs - m.startMs), labels: m.labels })),
    gaps,
  };
}

/**
 * Recompute the full startup attribution timeline strictly from raw events,
 * CDP network requests, browser PerformanceNavigationTiming/PerformanceResourceTiming,
 * optional startup probe events, and server-side timing records.
 */
function analyzeStartupTimeline(rawRecord) {
  const timeOrigin = Number(rawRecord.firstFrameMeasurement?.timeOrigin ?? rawRecord.state?.timeOrigin);
  const events = Array.isArray(rawRecord.events) ? rawRecord.events : [];
  const consoleEvents = events.filter(e => e && e.type === 'console' && Array.isArray(e.values));
  const findMilestone = pred => consoleEvents.find(e => e.values.some(v => pred(String(v))));
  const toRelMs = ev => (ev && Number.isFinite(ev.timestamp) && Number.isFinite(timeOrigin))
    ? round3(ev.timestamp - timeOrigin)
    : null;

  const firstGodotEv = findMilestone(s => s.startsWith('Godot Engine v'));
  const openGlEv = findMilestone(s => s.startsWith('OpenGL API '));
  const enginePassEv = findMilestone(s => s.includes('GODOTCSX_ENGINE=PASS'));
  const bindingsEv = findMilestone(s => s.includes('GODOTCSX_GODOT_BINDINGS=PASS'));
  const aotCountEv = findMilestone(s => s.includes('GODOTCSX_AOT_REGISTERED_COUNT='));
  const monoEntryEv = findMilestone(s => s.includes('GODOTCSX_MONO_UNMANAGED_ENTRY=PASS'));
  const hostBootEv = findMilestone(s => s.includes('GODOTCSX_GODOT_HOST_BOOT=PASS'));
  const firstFrameEv = findMilestone(s => s.includes('GODOTCSX_FIRST_FRAME=PASS'));

  const beforeEngineMs = toRelMs(firstGodotEv);
  const firstFrameMs = toRelMs(firstFrameEv);
  const engineToFrameMs = (firstFrameMs !== null && beforeEngineMs !== null)
    ? round3(firstFrameMs - beforeEngineMs)
    : null;

  const milestones = {
    firstGodotLogMs: beforeEngineMs,
    openGlMs: toRelMs(openGlEv),
    enginePassMs: toRelMs(enginePassEv),
    bindingsPassMs: toRelMs(bindingsEv),
    aotRegisteredMs: toRelMs(aotCountEv),
    monoEntryMs: toRelMs(monoEntryEv),
    hostBootMs: toRelMs(hostBootEv),
    firstFrameMs,
  };

  // Resource timing & CDP network alignment (bound to target frameId/loaderId)
  const nav = rawRecord.browserTiming?.navigation || null;
  const resEntries = Array.isArray(rawRecord.browserTiming?.resources) ? rawRecord.browserTiming.resources : [];
  const cdpReqs = Array.isArray(rawRecord.networkRequests) ? rawRecord.networkRequests : [];
  const targetFrameId = rawRecord.navigationBinding?.frameId || null;
  const targetLoaderId = rawRecord.navigationBinding?.loaderId || null;

  const classifyCacheSource = cdp => {
    if (!cdp) return 'unknown';
    if (cdp.fromDiskCache) return 'disk_cache';
    if (cdp.fromServiceWorker) return 'service_worker';
    if (cdp.fromPrefetchCache) return 'prefetch_cache';
    if (cdp.status === 304) return 'revalidated_304';
    if (cdp.status === 200) return 'network_200';
    return `http_${cdp.status ?? 'unknown'}`;
  };

  const findAsset = basename => {
    const cdp = cdpReqs.find(r => {
      try {
        const bn = path.basename(new URL(r.url).pathname);
        if (bn !== basename) return false;
        if (targetFrameId && r.frameId && r.frameId !== targetFrameId) return false;
        if (targetLoaderId && r.loaderId && r.loaderId !== targetLoaderId) return false;
        return true;
      } catch {
        return false;
      }
    }) || null;
    const rt = resEntries.find(r => {
      try { return path.basename(new URL(r.name).pathname) === basename; } catch { return false; }
    }) || null;
    const startMs = rt && typeof rt.startTime === 'number'
      ? round3(rt.startTime)
      : (cdp && typeof cdp.relRequestStartMs === 'number' ? round3(cdp.relRequestStartMs) : null);
    const responseStartMs = rt && typeof rt.responseStart === 'number' && rt.responseStart > 0
      ? round3(rt.responseStart)
      : (cdp && typeof cdp.relResponseStartMs === 'number' ? round3(cdp.relResponseStartMs) : null);
    const endMs = rt && typeof rt.responseEnd === 'number' && rt.responseEnd > 0
      ? round3(rt.responseEnd)
      : (cdp && typeof cdp.relFinishedMs === 'number' ? round3(cdp.relFinishedMs) : null);
    const durationMs = (startMs !== null && endMs !== null) ? round3(endMs - startMs) : null;
    return {
      asset: basename,
      present: Boolean(cdp || rt),
      url: cdp?.url || rt?.name || null,
      status: cdp?.status ?? rt?.responseStatus ?? null,
      cacheSource: classifyCacheSource(cdp),
      fromDiskCache: Boolean(cdp?.fromDiskCache),
      fromServiceWorker: Boolean(cdp?.fromServiceWorker),
      fromPrefetchCache: Boolean(cdp?.fromPrefetchCache),
      transferSizeBytes: rt?.transferSize ?? null,
      transferSizeMB: bytesToMB(rt?.transferSize),
      encodedBodySizeBytes: cdp?.encodedDataLength ?? rt?.encodedBodySize ?? null,
      encodedBodySizeMB: bytesToMB(cdp?.encodedDataLength ?? rt?.encodedBodySize),
      decodedBodySizeBytes: rt?.decodedBodySize ?? null,
      decodedBodySizeMB: bytesToMB(rt?.decodedBodySize),
      contentEncoding: cdp?.responseHeaders?.['content-encoding'] || 'identity',
      cacheControl: cdp?.responseHeaders?.['cache-control'] || null,
      startMs,
      responseStartMs,
      endMs,
      durationMs,
      cdpHostReceiptFinishMs: cdp?.hostReceivedFinishedMs ?? null,
    };
  };

  const htmlCdp = cdpReqs.find(r => {
    try {
      const bn = path.basename(new URL(r.url).pathname);
      if (bn !== 'index.html' && r.resourceType !== 'Document') return false;
      if (targetFrameId && r.frameId && r.frameId !== targetFrameId) return false;
      if (targetLoaderId && r.loaderId && r.loaderId !== targetLoaderId) return false;
      return true;
    } catch { return false; }
  }) || null;
  const rtDiff = (a, b) => (typeof a === 'number' && typeof b === 'number' && a >= 0 && b >= a) ? round3(b - a) : null;
  const htmlCdpTiming = htmlCdp?.responseTiming || null;
  const htmlInterval = nav
    ? {
        asset: 'index.html',
        present: true,
        url: htmlCdp?.url || nav.name || null,
        status: htmlCdp?.status ?? nav.responseStatus ?? null,
        fromDiskCache: Boolean(htmlCdp?.fromDiskCache),
        cacheControl: htmlCdp?.responseHeaders?.['cache-control'] || null,
        startMs: round3(nav.fetchStart ?? 0),
        domainLookupStartMs: round3(nav.domainLookupStart ?? null),
        domainLookupEndMs: round3(nav.domainLookupEnd ?? null),
        connectStartMs: round3(nav.connectStart ?? null),
        connectEndMs: round3(nav.connectEnd ?? null),
        requestStartMs: round3(nav.requestStart ?? null),
        responseStartMs: round3(nav.responseStart ?? null),
        endMs: round3(nav.responseEnd ?? null),
        domInteractiveMs: round3(nav.domInteractive ?? null),
        domContentLoadedMs: round3(nav.domContentLoadedEventEnd ?? null),
        durationMs: (typeof nav.responseEnd === 'number') ? round3(nav.responseEnd - (nav.fetchStart ?? 0)) : null,
        subPhases: {
          startToFetchStartMs: rtDiff(0, nav.fetchStart),
          fetchStartToRequestStartMs: rtDiff(nav.fetchStart, nav.requestStart),
          dnsMs: rtDiff(nav.domainLookupStart, nav.domainLookupEnd),
          tcpConnectMs: rtDiff(nav.connectStart, nav.connectEnd),
          requestToResponseStartMs: rtDiff(nav.requestStart, nav.responseStart),
          responseDownloadMs: rtDiff(nav.responseStart, nav.responseEnd),
          cdpProxyMs: htmlCdpTiming ? rtDiff(htmlCdpTiming.proxyStart, htmlCdpTiming.proxyEnd) : null,
          cdpDnsMs: htmlCdpTiming ? rtDiff(htmlCdpTiming.dnsStart, htmlCdpTiming.dnsEnd) : null,
          cdpConnectMs: htmlCdpTiming ? rtDiff(htmlCdpTiming.connectStart, htmlCdpTiming.connectEnd) : null,
          cdpSendMs: htmlCdpTiming ? rtDiff(htmlCdpTiming.sendStart, htmlCdpTiming.sendEnd) : null,
          cdpReceiveHeadersMs: htmlCdpTiming ? rtDiff(htmlCdpTiming.sendEnd, htmlCdpTiming.receiveHeadersEnd) : null,
        },
        transferSizeBytes: nav.transferSize ?? null,
        transferSizeMB: bytesToMB(nav.transferSize),
      }
    : findAsset('index.html');
  const godotJs = findAsset('godot.js');
  const godotWasm = findAsset('godot.wasm');
  const godotPck = findAsset('godot.pck');

  // Probe-observed WebAssembly API & Engine.startGame intervals (when probeEnabled === true)
  const probe = rawRecord.startupProbe || null;
  const wasmCalls = Array.isArray(probe?.wasmCalls) ? probe.wasmCalls : [];
  const primaryWasmCall = wasmCalls.find(c => c && (c.api === 'WebAssembly.instantiateStreaming' || c.api === 'WebAssembly.instantiate')) || wasmCalls[0] || null;
  const wasmInterval = primaryWasmCall && typeof primaryWasmCall.startMs === 'number' && typeof primaryWasmCall.endMs === 'number'
    ? {
        api: primaryWasmCall.api,
        status: primaryWasmCall.status,
        startMs: round3(primaryWasmCall.startMs),
        endMs: round3(primaryWasmCall.endMs),
        durationMs: round3(primaryWasmCall.endMs - primaryWasmCall.startMs),
        responseUrl: primaryWasmCall.responseUrl || null,
        byteLength: primaryWasmCall.byteLength ?? null,
      }
    : null;

  const engineStartCall = Array.isArray(probe?.engineCalls)
    ? probe.engineCalls.find(c => c && (c.api === 'Engine.startGame' || c.api === 'Engine.prototype.startGame')) || null
    : null;
  const engineInitCall = Array.isArray(probe?.engineCalls)
    ? probe.engineCalls.find(c => c && c.api === 'Engine.init') || null
    : null;
  const engineStartOnlyCall = Array.isArray(probe?.engineCalls)
    ? probe.engineCalls.find(c => c && c.api === 'Engine.start') || null
    : null;
  const engineStartInterval = engineStartCall && typeof engineStartCall.startMs === 'number'
    ? {
        startMs: round3(engineStartCall.startMs),
        endMs: typeof engineStartCall.endMs === 'number' ? round3(engineStartCall.endMs) : null,
        durationMs: typeof engineStartCall.durationMs === 'number' ? round3(engineStartCall.durationMs) : null,
        status: engineStartCall.status,
      }
    : null;
  const engineInitInterval = engineInitCall && typeof engineInitCall.startMs === 'number'
    ? {
        startMs: round3(engineInitCall.startMs),
        endMs: typeof engineInitCall.endMs === 'number' ? round3(engineInitCall.endMs) : null,
        durationMs: typeof engineInitCall.durationMs === 'number' ? round3(engineInitCall.durationMs) : null,
        status: engineInitCall.status,
      }
    : null;
  const engineCallMainStartInterval = engineStartOnlyCall && typeof engineStartOnlyCall.startMs === 'number'
    ? {
        startMs: round3(engineStartOnlyCall.startMs),
        endMs: typeof engineStartOnlyCall.endMs === 'number' ? round3(engineStartOnlyCall.endMs) : null,
        durationMs: typeof engineStartOnlyCall.durationMs === 'number' ? round3(engineStartOnlyCall.durationMs) : null,
        status: engineStartOnlyCall.status,
      }
    : null;

  const indexedDbCalls = Array.isArray(probe?.indexedDbCalls) ? probe.indexedDbCalls : [];
  const primaryIdbCall = indexedDbCalls.find(c => c && typeof c.startMs === 'number' && typeof c.endMs === 'number') || null;
  const indexedDbInit = primaryIdbCall
    ? {
        name: primaryIdbCall.name,
        startMs: round3(primaryIdbCall.startMs),
        endMs: round3(primaryIdbCall.endMs),
        durationMs: round3(primaryIdbCall.endMs - primaryIdbCall.startMs),
        status: primaryIdbCall.status,
      }
    : null;

  const canvasContextCalls = Array.isArray(probe?.canvasContextCalls) ? probe.canvasContextCalls : [];
  const webglCall = canvasContextCalls.find(c => c && (c.contextType === 'webgl2' || c.contextType === 'webgl' || c.contextType === 'experimental-webgl')) || null;
  const webglContextInit = webglCall && typeof webglCall.startMs === 'number' && typeof webglCall.endMs === 'number'
    ? {
        contextType: webglCall.contextType,
        startMs: round3(webglCall.startMs),
        endMs: round3(webglCall.endMs),
        durationMs: round3(webglCall.endMs - webglCall.startMs),
        succeeded: Boolean(webglCall.succeeded),
      }
    : null;
  const wasmEndToWebGlStartMs = (wasmInterval && webglContextInit && webglContextInit.startMs >= wasmInterval.endMs)
    ? round3(webglContextInit.startMs - wasmInterval.endMs)
    : null;
  const webglEndToFirstGodotLogMs = (webglContextInit && beforeEngineMs !== null && beforeEngineMs >= webglContextInit.endMs)
    ? round3(beforeEngineMs - webglContextInit.endMs)
    : null;

  // Explicit overlap analysis (genuine concurrency, NEVER treated as negative regression!)
  const overlapWasmFetchAndCompile = computeIntervalOverlap(godotWasm, wasmInterval);
  const overlapWasmAndPckFetch = computeIntervalOverlap(godotWasm, godotPck);
  const wasmTailAfterFetchEndMs = (wasmInterval && godotWasm.endMs !== null)
    ? round3(Math.max(0, wasmInterval.endMs - godotWasm.endMs))
    : null;
  const wasmEndToFirstGodotLogMs = (wasmInterval && beforeEngineMs !== null)
    ? round3(beforeEngineMs - wasmInterval.endMs)
    : null;
  const jsEndToStartGameMs = (godotJs.endMs !== null && engineStartInterval?.startMs !== null && engineStartInterval?.startMs !== undefined)
    ? round3(engineStartInterval.startMs - godotJs.endMs)
    : null;
  const startGameToWasmApiMs = (engineStartInterval?.startMs !== null && engineStartInterval?.startMs !== undefined && wasmInterval)
    ? round3(wasmInterval.startMs - engineStartInterval.startMs)
    : null;

  const indexedDbEndToFirstGodotLogCombinedMs = (indexedDbInit && beforeEngineMs !== null && beforeEngineMs >= indexedDbInit.endMs)
    ? round3(beforeEngineMs - indexedDbInit.endMs)
    : null;
  const wasmFetchEndToFirstGodotLogCombinedMs = (godotWasm.endMs !== null && beforeEngineMs !== null && beforeEngineMs >= godotWasm.endMs)
    ? round3(beforeEngineMs - godotWasm.endMs)
    : null;
  const jsEndToFirstWasmOrPckStartCombinedMs = (godotJs.endMs !== null && godotWasm.startMs !== null && godotWasm.startMs >= godotJs.endMs)
    ? round3(Math.min(godotWasm.startMs, godotPck.startMs ?? godotWasm.startMs) - godotJs.endMs)
    : null;

  // Build STRICTLY directly-observed active intervals inside [0, beforeEngineMs].
  // NEVER include synthetic gap-filling spans (e.g. idbEnd -> firstGodotLog or wasmEnd -> firstGodotLog)
  // in directObservedCoverage! Those are explicitly reported as combinedOrUnobservedGaps.
  const directObservedBeforeEngine = [];
  if (htmlInterval?.startMs !== null && htmlInterval?.endMs !== null) {
    directObservedBeforeEngine.push({ label: 'html_navigation', startMs: htmlInterval.startMs, endMs: htmlInterval.endMs });
  }
  if (godotJs.startMs !== null && godotJs.endMs !== null) {
    directObservedBeforeEngine.push({ label: 'godot_js_fetch', startMs: godotJs.startMs, endMs: godotJs.endMs });
  }
  if (godotWasm.startMs !== null && godotWasm.endMs !== null) {
    directObservedBeforeEngine.push({ label: 'godot_wasm_fetch', startMs: godotWasm.startMs, endMs: godotWasm.endMs });
  }
  if (godotPck.startMs !== null && godotPck.endMs !== null) {
    directObservedBeforeEngine.push({ label: 'godot_pck_fetch', startMs: godotPck.startMs, endMs: godotPck.endMs });
  }
  if (wasmInterval) {
    directObservedBeforeEngine.push({ label: wasmInterval.api, startMs: wasmInterval.startMs, endMs: wasmInterval.endMs });
  }
  if (indexedDbInit) {
    directObservedBeforeEngine.push({ label: 'indexeddb_userfs_init', startMs: indexedDbInit.startMs, endMs: indexedDbInit.endMs });
  }

  const rawBeforeEngineCov = computeCoverageAndGaps(0, beforeEngineMs, directObservedBeforeEngine);
  const beforeEngineCoverage = {
    denominatorName: 'beforeEngineMs',
    denominatorMs: rawBeforeEngineCov.windowMs,
    directObservedMs: rawBeforeEngineCov.coveredMs,
    directObservedPct: (rawBeforeEngineCov.windowMs && rawBeforeEngineCov.windowMs > 0)
      ? round3((rawBeforeEngineCov.coveredMs / rawBeforeEngineCov.windowMs) * 100)
      : null,
    unobservedOrCombinedMs: rawBeforeEngineCov.unexplainedMs,
    unobservedOrCombinedPct: (rawBeforeEngineCov.windowMs && rawBeforeEngineCov.windowMs > 0)
      ? round3((rawBeforeEngineCov.unexplainedMs / rawBeforeEngineCov.windowMs) * 100)
      : null,
    windowMs: rawBeforeEngineCov.windowMs,
    coveredMs: rawBeforeEngineCov.coveredMs,
    unexplainedMs: rawBeforeEngineCov.unexplainedMs,
    mergedObservedIntervals: rawBeforeEngineCov.mergedIntervals,
    mergedIntervals: rawBeforeEngineCov.mergedIntervals,
    combinedOrUnobservedGaps: rawBeforeEngineCov.gaps.map(g => {
      let classification = 'unobserved_gap';
      if (godotJs.endMs !== null && Math.abs(g.startMs - godotJs.endMs) <= 2) {
        classification = 'js_eval_and_engine_bootstrap_combined';
      } else if (indexedDbInit && Math.abs(g.startMs - indexedDbInit.endMs) <= 2 && beforeEngineMs !== null && Math.abs(g.endMs - beforeEngineMs) <= 2) {
        classification = 'idb_end_to_first_godot_log_combined';
      } else if (!wasmInterval && godotWasm.endMs !== null && Math.abs(g.startMs - godotWasm.endMs) <= 2 && beforeEngineMs !== null && Math.abs(g.endMs - beforeEngineMs) <= 2) {
        classification = 'wasm_fetch_end_to_first_godot_log_uninstrumented_combined';
      } else if (wasmInterval && !indexedDbInit && Math.abs(g.startMs - wasmInterval.endMs) <= 2 && beforeEngineMs !== null && Math.abs(g.endMs - beforeEngineMs) <= 2) {
        classification = 'wasm_end_to_first_godot_log_combined';
      } else if (wasmInterval && indexedDbInit && Math.abs(g.startMs - wasmInterval.endMs) <= 2 && Math.abs(g.endMs - indexedDbInit.startMs) <= 2) {
        classification = 'wasm_end_to_idb_start_combined';
      }
      return { ...g, classification };
    }),
    gaps: rawBeforeEngineCov.gaps,
  };

  const htmlWaitMs = htmlInterval?.subPhases?.fetchStartToRequestStartMs ?? null;
  const idbMs = indexedDbInit?.durationMs ?? null;
  const perNavigationShares = {
    denominatorFirstFrameMs: firstFrameMs,
    denominatorBeforeEngineMs: beforeEngineMs,
    htmlFetchToRequestPctOfFirstFrame: (htmlWaitMs !== null && firstFrameMs > 0) ? round3((htmlWaitMs / firstFrameMs) * 100) : null,
    indexedDbPctOfFirstFrame: (idbMs !== null && firstFrameMs > 0) ? round3((idbMs / firstFrameMs) * 100) : null,
    htmlWaitPlusIdbPctOfFirstFrame: (htmlWaitMs !== null && idbMs !== null && firstFrameMs > 0) ? round3(((htmlWaitMs + idbMs) / firstFrameMs) * 100) : null,
    htmlWaitPlusIdbPctOfBeforeEngine: (htmlWaitMs !== null && idbMs !== null && beforeEngineMs > 0) ? round3(((htmlWaitMs + idbMs) / beforeEngineMs) * 100) : null,
  };

  // Post-Godot-log sub-stages inside [beforeEngineMs, firstFrameMs]
  const postEngineSubStages = {
    godotLogToOpenGlMs: (milestones.openGlMs !== null && beforeEngineMs !== null) ? round3(milestones.openGlMs - beforeEngineMs) : null,
    openGlToEnginePassMs: (milestones.enginePassMs !== null && milestones.openGlMs !== null) ? round3(milestones.enginePassMs - milestones.openGlMs) : null,
    enginePassToBindingsMs: (milestones.bindingsPassMs !== null && milestones.enginePassMs !== null) ? round3(milestones.bindingsPassMs - milestones.enginePassMs) : null,
    bindingsToAotMs: (milestones.aotRegisteredMs !== null && milestones.bindingsPassMs !== null) ? round3(milestones.aotRegisteredMs - milestones.bindingsPassMs) : null,
    aotToFirstFrameMs: (firstFrameMs !== null && milestones.aotRegisteredMs !== null) ? round3(firstFrameMs - milestones.aotRegisteredMs) : null,
  };

  return {
    timeOrigin,
    probeEnabled: Boolean(rawRecord.probeEnabled),
    beforeEngineMs,
    engineToFrameMs,
    firstFrameMs,
    milestones,
    resources: {
      indexHtml: htmlInterval,
      godotJs,
      godotWasm,
      godotPck,
    },
    wasmInstantiation: wasmInterval,
    indexedDbInit,
    webglContextInit,
    engineStartGame: engineStartInterval,
    engineInit: engineInitInterval,
    engineStart: engineCallMainStartInterval,
    overlaps: {
      wasmFetchAndCompile: overlapWasmFetchAndCompile,
      wasmAndPckFetch: overlapWasmAndPckFetch,
    },
    derivedPhases: {
      indexHtmlDurationMs: htmlInterval?.durationMs ?? null,
      indexHtmlFetchToRequestMs: htmlInterval?.subPhases?.fetchStartToRequestStartMs ?? null,
      indexHtmlRequestToResponseMs: htmlInterval?.subPhases?.requestToResponseStartMs ?? null,
      godotJsDurationMs: godotJs.durationMs,
      jsEndToFirstWasmOrPckStartCombinedMs,
      wasmFetchDurationMs: godotWasm.durationMs,
      pckFetchDurationMs: godotPck.durationMs,
      wasmFetchEndToFirstGodotLogCombinedMs,
      wasmApiDurationMs: wasmInterval?.durationMs ?? null,
      wasmTailAfterFetchEndMs,
      wasmEndToFirstGodotLogMs,
      wasmEndToIndexedDbStartMs: (wasmInterval && indexedDbInit && indexedDbInit.startMs >= wasmInterval.endMs) ? round3(indexedDbInit.startMs - wasmInterval.endMs) : null,
      indexedDbInitMs: indexedDbInit?.durationMs ?? null,
      indexedDbEndToFirstGodotLogMs: indexedDbEndToFirstGodotLogCombinedMs,
      indexedDbEndToFirstGodotLogCombinedMs,
      wasmEndToWebGlStartMs,
      webglContextInitMs: webglContextInit?.durationMs ?? null,
      webglEndToFirstGodotLogMs,
      ...postEngineSubStages,
    },
    perNavigationShares,
    beforeEngineCoverage,
    setupOverheadMs: rawRecord.setupTimings || null,
  };
}

/**
 * Strictly parse Node.js test runner summary output (supporting BOTH TAP `# tests`
 * and Node 24 spec reporter `ℹ tests`). Never silently returns 0/passed on missing counts!
 */
function parseNodeTestSummary(outputText, { exitCode = 0, minTests = 1 } = {}) {
  const text = String(outputText || '');
  const readMetric = name => {
    const matches = [...text.matchAll(new RegExp(`^[ \\t]*(?:#|\\u2139)\\s*${name}\\s+(\\d+)\\b`, 'gm'))];
    if (matches.length === 0) return null;
    return Number(matches[matches.length - 1][1]);
  };
  const tests = readMetric('tests');
  const pass = readMetric('pass');
  const fail = readMetric('fail');
  const cancelled = readMetric('cancelled');
  const skipped = readMetric('skipped');
  const todo = readMetric('todo');
  const reasons = [];
  if (exitCode !== 0) reasons.push(`process exited with code ${exitCode}`);
  if (tests === null) reasons.push('missing parsed test total count');
  if (pass === null) reasons.push('missing parsed pass count');
  if (fail === null) reasons.push('missing parsed fail count');
  if (tests !== null && tests < minTests) reasons.push(`test count (${tests}) < minTests (${minTests})`);
  if (fail !== null && fail > 0) reasons.push(`failed tests: ${fail}`);
  if (cancelled !== null && cancelled > 0) reasons.push(`cancelled tests: ${cancelled}`);
  if (skipped !== null && skipped > 0) reasons.push(`skipped tests: ${skipped}`);
  if (tests !== null && pass !== null && pass !== tests) reasons.push(`pass (${pass}) !== tests (${tests})`);
  const passed = reasons.length === 0;
  return {
    passed,
    exitCode,
    tests,
    pass,
    fail,
    cancelled,
    skipped,
    todo,
    reasons,
  };
}

module.exports = {
  BYTES_PER_MB,
  CRITICAL_WEB_FILES,
  OPTIONAL_WEB_FILES,
  round3,
  round4,
  round6,
  bytesToMB,
  isSha256Hex,
  sha256File,
  fingerprintWebBuildDir,
  identifyBuildFromArtifacts,
  percentile,
  computeDistribution,
  extractHistorical017Metrics,
  computePairedDiffStats,
  auditHistorical017Samples,
  buildStartupProbeScript,
  mergeIntervals,
  computeIntervalOverlap,
  computeCoverageAndGaps,
  analyzeStartupTimeline,
  parseNodeTestSummary,
};
