'use strict';

/**
 * STAGE1-018 Independent Strict Verifier for Web Startup & First-Frame Attribution (Round 2 Hardened)
 *
 * Recomputes EVERY metric strictly from raw per-run event files (NEVER trusts summary JSON!).
 * Validates:
 *   - Canonical containment of all referenced raw files inside `evidenceRoot` (blocks `..`, abs paths, symlinks/junctions)
 *   - Actual on-disk build artifact SHA-256 verification (A_015 & B_016: index.html, godot.js, godot.wasm, godot.pck)
 *   - Batch identity (`batchId`), experiment/pair/slot metadata, physical & navigation identity deduplication
 *   - Actual chronological execution order (`startedAt`/`finishedAt`) matching declared AB/BA order
 *   - Cache pair linkage (same isolated profile & stable asset URLs; warm strictly after cold)
 *   - Page URL, navigation binding (`frameId`/`loaderId`/`mainExecutionContextId`), CDP clock origin coherence
 *   - Probe identity (`startupProbe.timeOrigin` & `pageUrl`) + interval bounds (`wasmCalls`, `indexedDbCalls`, `canvasContextCalls`)
 *   - Server timing log completeness on cold/disabled runs & strict cache-source / zero-transfer authenticity on warm runs
 *   - Raw console `GODOTCSX_SCRIPT_BENCHMARK=` re-parsing & cross-check against `scriptBenchmark`
 *   - Normal business scene readiness markers (including `GODOTCSX_STAGE1_015_SUITE=PASS` in schema 2)
 *   - Complete anti-tampering cross-check against `--summary` and optional `--acceptance`
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const {
  BYTES_PER_MB,
  CRITICAL_WEB_FILES,
  round3,
  round6,
  bytesToMB,
  isSha256Hex,
  fingerprintWebBuildDir,
  identifyBuildFromArtifacts,
  percentile,
  computePairedDiffStats,
  analyzeStartupTimeline,
} = require('../startup-attribution-lib.cjs');
const { isStrictChildPath } = require('../runner-hygiene-lib.cjs');

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
}

function assertApprox(actual, expected, tol, msg) {
  if (actual === null && expected === null) return;
  if (actual === undefined && expected === undefined) return;
  assert(
    typeof actual === 'number' && typeof expected === 'number' && Number.isFinite(actual) && Number.isFinite(expected),
    `${msg}: expected finite numbers (actual=${actual}, expected=${expected})`
  );
  assert(Math.abs(actual - expected) <= tol, `${msg}: actual (${actual}) != expected (${expected}) within tol ${tol}`);
}

function parseIsoMs(iso, label) {
  assert(typeof iso === 'string' && iso.length > 0, `${label}: missing ISO timestamp`);
  const ms = Date.parse(iso);
  assert(Number.isFinite(ms), `${label}: invalid ISO timestamp '${iso}'`);
  return ms;
}

function assertContainedFile(evidenceRoot, relOrAbsPath, label) {
  assert(typeof relOrAbsPath === 'string' && relOrAbsPath.length > 0, `${label}: missing file path`);
  const realRoot = fs.realpathSync.native(path.resolve(evidenceRoot));
  assert(!path.isAbsolute(relOrAbsPath), `${label}: raw sample path must be relative to evidenceRoot, got absolute path '${relOrAbsPath}'`);
  const candidate = path.resolve(realRoot, relOrAbsPath);
  assert(fs.existsSync(candidate), `${label}: referenced file does not exist: ${relOrAbsPath}`);
  const relNorm = path.relative(realRoot, candidate);
  assert(!relNorm.startsWith('..') && !path.isAbsolute(relNorm), `${label}: path escapes evidenceRoot (${relOrAbsPath})`);
  let cursor = realRoot;
  for (const part of relNorm.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    assert(!fs.lstatSync(cursor).isSymbolicLink(), `${label}: symlink/junction escape forbidden at ${cursor}`);
  }
  const realTarget = fs.realpathSync.native(candidate);
  assert(isStrictChildPath(realRoot, realTarget), `${label}: canonical realpath escapes evidenceRoot (${realTarget})`);
  return realTarget;
}

function verifySingleStartupSample(raw, {
  expectedBuildLabel,
  knownBuilds,
  expectedBatchId,
  expectedExperimentName = null,
  allowedExperimentNames = null,
  expectedPairIndex = null,
  expectedSlotOrder = null,
  expectedMode,
  expectedCacheMode,
  expectedProbeEnabled,
  requireStage1015SuiteInNormal = false,
  label = 'sample',
} = {}) {
  assert(raw && typeof raw === 'object', `${label}: raw sample must be an object`);
  assert.equal(raw.kind, 'stage1-018-web-startup-profile', `${label}: invalid kind '${raw.kind}'`);
  if (expectedBatchId) {
    assert.equal(raw.batchId, expectedBatchId, `${label}: batchId mismatch ('${raw.batchId}' != '${expectedBatchId}') — cross-batch splice detected`);
  }
  if (allowedExperimentNames) {
    assert(
      allowedExperimentNames.includes(raw.experimentName),
      `${label}: experimentName '${raw.experimentName}' not in allowed [${allowedExperimentNames.join(', ')}]`
    );
  } else if (expectedExperimentName) {
    assert.equal(raw.experimentName, expectedExperimentName, `${label}: experimentName mismatch ('${raw.experimentName}' != '${expectedExperimentName}')`);
  }
  if (expectedPairIndex !== null && expectedPairIndex !== undefined) {
    assert.equal(raw.pairIndex, expectedPairIndex, `${label}: pairIndex mismatch (${raw.pairIndex} != ${expectedPairIndex})`);
  }
  if (expectedSlotOrder) {
    assert.equal(raw.slotOrder, expectedSlotOrder, `${label}: slotOrder mismatch ('${raw.slotOrder}' != '${expectedSlotOrder}')`);
  }
  if (expectedMode) {
    assert.equal(raw.mode, expectedMode, `${label}: mode mismatch ('${raw.mode}' != '${expectedMode}')`);
  }
  if (expectedCacheMode) {
    assert.equal(raw.cacheMode, expectedCacheMode, `${label}: cacheMode mismatch ('${raw.cacheMode}' != '${expectedCacheMode}')`);
  }
  if (typeof expectedProbeEnabled === 'boolean') {
    assert.equal(Boolean(raw.probeEnabled), expectedProbeEnabled, `${label}: probeEnabled (${raw.probeEnabled}) != expected (${expectedProbeEnabled})`);
  }

  // Timestamps sanity for chronological order verification
  const startedAtMs = parseIsoMs(raw.startedAt, `${label}.startedAt`);
  const finishedAtMs = parseIsoMs(raw.finishedAt, `${label}.finishedAt`);
  assert(finishedAtMs >= startedAtMs, `${label}: finishedAt (${raw.finishedAt}) precedes startedAt (${raw.startedAt})`);

  // 1. Build artifact hash verification (never trust labels alone!)
  assert(Array.isArray(raw.artifacts) && raw.artifacts.length >= 4, `${label}: artifacts must include all 4 critical web files`);
  const artifactByName = {};
  for (const reqFile of CRITICAL_WEB_FILES) {
    const a = raw.artifacts.find(x => x && x.name === reqFile);
    assert(a && isSha256Hex(a.sha256), `${label}: missing valid SHA-256 for artifact '${reqFile}'`);
    artifactByName[reqFile] = a;
  }
  const detectedBuild = identifyBuildFromArtifacts(raw.artifacts, knownBuilds);
  assert(detectedBuild !== null, `${label}: artifact hashes do not match any verified read-only build`);
  if (expectedBuildLabel) {
    assert.equal(detectedBuild, expectedBuildLabel, `${label}: artifact hash identifies '${detectedBuild}', expected '${expectedBuildLabel}' (wrong or swapped build)`);
  }

  // 2. Fatal & failed request checks
  assert(Array.isArray(raw.fatalEvents) && raw.fatalEvents.length === 0, `${label}: non-empty fatalEvents (${raw.fatalEvents?.length})`);
  assert(Array.isArray(raw.failedRequests) && raw.failedRequests.length === 0, `${label}: non-empty failedRequests (${raw.failedRequests?.length})`);
  assert(raw.state && raw.state.readyState === 'complete', `${label}: document.readyState !== 'complete'`);
  assert(typeof raw.state.timeOrigin === 'number' && Number.isFinite(raw.state.timeOrigin) && raw.state.timeOrigin > 1e12, `${label}: invalid performance.timeOrigin (${raw.state.timeOrigin})`);

  // 3. Page URL, Navigation & Execution Context binding
  assert(raw.navigationBinding && typeof raw.navigationBinding === 'object', `${label}: missing navigationBinding`);
  const targetFrameId = raw.navigationBinding.frameId;
  const targetLoaderId = raw.navigationBinding.loaderId;
  assert(typeof targetFrameId === 'string' && targetFrameId.length > 0, `${label}: missing navigationBinding.frameId`);
  assert(typeof targetLoaderId === 'string' && targetLoaderId.length > 0, `${label}: missing navigationBinding.loaderId`);
  assert(Array.isArray(raw.networkRequests) && raw.networkRequests.length >= 4, `${label}: missing networkRequests`);

  const docReqs = raw.networkRequests.filter(r => {
    try { return (r.resourceType === 'Document' || path.basename(new URL(r.url).pathname) === 'index.html') && r.frameId === targetFrameId && r.loaderId === targetLoaderId; }
    catch { return false; }
  });
  assert(docReqs.length >= 1, `${label}: missing Document network request bound to target frameId/loaderId`);
  const navCdpReq = docReqs[0];
  const navUrlParsed = new URL(navCdpReq.url);
  assert.equal(navUrlParsed.hostname, '127.0.0.1', `${label}: navigation URL must be 127.0.0.1 loopback, got '${navUrlParsed.hostname}'`);
  assert.equal(path.basename(navUrlParsed.pathname), 'index.html', `${label}: unexpected document path '${navUrlParsed.pathname}'`);
  if (raw.mode === 'script-benchmark') {
    assert.equal(navUrlParsed.searchParams.get('script-benchmark'), '1', `${label}: script-benchmark mode missing '?script-benchmark=1' in document URL`);
  } else if (raw.mode === 'normal') {
    assert.equal(navUrlParsed.searchParams.get('script-benchmark'), null, `${label}: normal mode must NOT include 'script-benchmark' query param`);
  }
  if (typeof raw.state.url === 'string' && raw.state.url.length > 0) {
    assert.equal(raw.state.url, navCdpReq.url, `${label}: state.url ('${raw.state.url}') != navigated Document URL ('${navCdpReq.url}') — wrong page detected`);
  }
  if (typeof raw.navigationUrl === 'string' && raw.navigationUrl.length > 0) {
    assert.equal(raw.navigationUrl, navCdpReq.url, `${label}: navigationUrl ('${raw.navigationUrl}') != navigated Document URL ('${navCdpReq.url}')`);
  }
  if (raw.browserTiming?.navigation?.name) {
    assert.equal(raw.browserTiming.navigation.name, navCdpReq.url, `${label}: PerformanceNavigationTiming.name ('${raw.browserTiming.navigation.name}') != navigated Document URL ('${navCdpReq.url}')`);
  }

  // 4. Raw console events: required markers + duplicate singleton rejection + executionContextId check
  assert(Array.isArray(raw.events) && raw.events.length > 0, `${label}: missing raw events array`);
  const consoleEvents = raw.events.filter(e => e && e.type === 'console' && Array.isArray(e.values));
  const findAll = pred => consoleEvents.filter(e => e.values.some(v => pred(String(v))));

  const godotEngineLogs = findAll(s => s.startsWith('Godot Engine v'));
  const firstFrameLogs = findAll(s => s.includes('GODOTCSX_FIRST_FRAME=PASS'));
  const enginePassLogs = findAll(s => s.includes('GODOTCSX_ENGINE=PASS'));
  const bindingsPassLogs = findAll(s => s.includes('GODOTCSX_GODOT_BINDINGS=PASS'));
  const aotRegCountLogs = findAll(s => s.includes('GODOTCSX_AOT_REGISTERED_COUNT='));
  const hostBootLogs = findAll(s => s.includes('GODOTCSX_GODOT_HOST_BOOT=PASS'));

  assert.equal(godotEngineLogs.length, 1, `${label}: expected exactly 1 'Godot Engine v' marker, found ${godotEngineLogs.length}`);
  assert.equal(firstFrameLogs.length, 1, `${label}: expected exactly 1 'GODOTCSX_FIRST_FRAME=PASS' marker, found ${firstFrameLogs.length}`);
  assert.equal(enginePassLogs.length, 1, `${label}: expected exactly 1 'GODOTCSX_ENGINE=PASS' marker, found ${enginePassLogs.length}`);
  assert.equal(bindingsPassLogs.length, 1, `${label}: expected exactly 1 'GODOTCSX_GODOT_BINDINGS=PASS' marker, found ${bindingsPassLogs.length}`);
  assert.equal(aotRegCountLogs.length, 1, `${label}: expected exactly 1 'GODOTCSX_AOT_REGISTERED_COUNT=' marker, found ${aotRegCountLogs.length}`);
  assert.equal(hostBootLogs.length, 1, `${label}: expected exactly 1 'GODOTCSX_GODOT_HOST_BOOT=PASS' marker, found ${hostBootLogs.length}`);

  const mainCtxId = raw.navigationBinding.mainExecutionContextId;
  const criticalMarkerEvs = [godotEngineLogs[0], firstFrameLogs[0], enginePassLogs[0], bindingsPassLogs[0], aotRegCountLogs[0], hostBootLogs[0]];
  const observedCtxIds = new Set(criticalMarkerEvs.map(e => e.executionContextId).filter(id => id !== null && id !== undefined));
  assert(observedCtxIds.size <= 1, `${label}: critical console markers split across multiple executionContextIds (${[...observedCtxIds].join(',')})`);
  if (mainCtxId !== null && mainCtxId !== undefined && observedCtxIds.size === 1) {
    assert.equal([...observedCtxIds][0], mainCtxId, `${label}: console marker executionContextId (${[...observedCtxIds][0]}) != target mainExecutionContextId (${mainCtxId})`);
  }

  const unexpectedConsoleErrors = consoleEvents.filter(e => e.level === 'error');
  assert.equal(unexpectedConsoleErrors.length, 0, `${label}: unexpected console error(s) present`);

  // 5. Clock coherence checks (console timestamps, CDP origin calibration, resource alignment)
  const timeOrigin = raw.state.timeOrigin;
  const firstGodotEv = godotEngineLogs[0];
  const firstFrameEv = firstFrameLogs[0];
  assert(typeof firstGodotEv.timestamp === 'number' && Number.isFinite(firstGodotEv.timestamp), `${label}: invalid Godot Engine log timestamp`);
  assert(typeof firstFrameEv.timestamp === 'number' && Number.isFinite(firstFrameEv.timestamp), `${label}: invalid GODOTCSX_FIRST_FRAME timestamp`);
  assert(firstGodotEv.timestamp >= timeOrigin - 5, `${label}: clock mixing detected — Godot log timestamp (${firstGodotEv.timestamp}) < timeOrigin (${timeOrigin})`);
  assert(firstFrameEv.timestamp >= firstGodotEv.timestamp, `${label}: firstFrame timestamp (${firstFrameEv.timestamp}) < Godot Engine log timestamp (${firstGodotEv.timestamp})`);

  const recomputedBeforeEngineMs = round3(firstGodotEv.timestamp - timeOrigin);
  const recomputedFirstFrameMs = round3(firstFrameEv.timestamp - timeOrigin);
  const recomputedEngineToFrameMs = round3(firstFrameEv.timestamp - firstGodotEv.timestamp);

  assert(recomputedBeforeEngineMs >= 0 && recomputedBeforeEngineMs < 300000, `${label}: implausible beforeEngineMs (${recomputedBeforeEngineMs})`);
  assert(recomputedFirstFrameMs > 0 && recomputedFirstFrameMs < 300000, `${label}: implausible firstFrameMs (${recomputedFirstFrameMs})`);
  assert(recomputedEngineToFrameMs >= 0, `${label}: negative engineToFrameMs (${recomputedEngineToFrameMs})`);
  if (typeof raw.firstFrameMs === 'number') {
    assert(Math.abs(raw.firstFrameMs - recomputedFirstFrameMs) <= 0.05, `${label}: reported firstFrameMs (${raw.firstFrameMs}) != recomputed (${recomputedFirstFrameMs})`);
  }
  if (typeof raw.beforeEngineMs === 'number') {
    assert(Math.abs(raw.beforeEngineMs - recomputedBeforeEngineMs) <= 0.05, `${label}: reported beforeEngineMs (${raw.beforeEngineMs}) != recomputed (${recomputedBeforeEngineMs})`);
  }
  if (typeof raw.engineToFrameMs === 'number') {
    assert(Math.abs(raw.engineToFrameMs - recomputedEngineToFrameMs) <= 0.05, `${label}: reported engineToFrameMs (${raw.engineToFrameMs}) != recomputed (${recomputedEngineToFrameMs})`);
  }
  if (typeof firstFrameEv.hostReceivedMs === 'number' && Number.isFinite(firstFrameEv.hostReceivedMs)) {
    assert(
      firstFrameEv.hostReceivedMs >= recomputedFirstFrameMs - 150,
      `${label}: mixed/forged clock — hostReceivedMs (${firstFrameEv.hostReceivedMs}) precedes browser firstFrameMs (${recomputedFirstFrameMs})`
    );
  }

  // Recompute CDP monotonic origin & reject clock drift!
  if (typeof navCdpReq.cdpRequestTimestampSec === 'number' && typeof navCdpReq.wallTimeSec === 'number') {
    const recomputedCdpOriginSec = navCdpReq.cdpRequestTimestampSec - ((navCdpReq.wallTimeSec * 1000 - timeOrigin) / 1000);
    if (typeof raw.navigationBinding.cdpOriginSec === 'number') {
      assert(
        Math.abs(raw.navigationBinding.cdpOriginSec - recomputedCdpOriginSec) <= 0.05,
        `${label}: CDP clock drift detected — stored cdpOriginSec (${raw.navigationBinding.cdpOriginSec}) != recomputed (${recomputedCdpOriginSec})`
      );
    }
  }

  // 6. Critical asset network binding + origin isolation + resource timing coherence
  const criticalReqs = {};
  const resEntries = Array.isArray(raw.browserTiming?.resources) ? raw.browserTiming.resources : [];
  for (const assetName of CRITICAL_WEB_FILES) {
    const matchingAll = raw.networkRequests.filter(r => {
      try { return path.basename(new URL(r.url).pathname) === assetName; } catch { return false; }
    });
    assert(matchingAll.length >= 1, `${label}: missing network request for critical asset '${assetName}'`);
    const boundMatches = matchingAll.filter(r => r.frameId === targetFrameId && r.loaderId === targetLoaderId);
    assert(boundMatches.length >= 1, `${label}: critical asset '${assetName}' not bound to target navigation frameId/loaderId (cross-page contamination or missing binding)`);
    assert.equal(boundMatches.length, matchingAll.length, `${label}: cross-page contamination — '${assetName}' had request(s) from foreign frameId/loaderId`);
    const req = boundMatches[0];
    assert.equal(new URL(req.url).origin, navUrlParsed.origin, `${label}: asset '${assetName}' served from foreign origin '${new URL(req.url).origin}' != '${navUrlParsed.origin}'`);
    assert(req.status >= 200 && req.status < 400 && !req.error, `${label}: critical asset '${assetName}' failed (status=${req.status}, error=${req.error})`);
    if (typeof req.relRequestStartMs === 'number' && typeof req.relFinishedMs === 'number') {
      assert(req.relFinishedMs >= req.relRequestStartMs - 1, `${label}: negative network duration for '${assetName}'`);
      assert(req.relFinishedMs <= recomputedFirstFrameMs + 2000, `${label}: network finish for '${assetName}' (${req.relFinishedMs}) exceeds firstFrameMs (${recomputedFirstFrameMs})`);
    }
    if (assetName !== 'index.html') {
      const rt = resEntries.find(e => {
        try { return path.basename(new URL(e.name).pathname) === assetName; } catch { return false; }
      });
      if (rt && typeof rt.responseEnd === 'number') {
        assert(rt.responseEnd >= rt.startTime - 0.5, `${label}: negative ResourceTiming duration for '${assetName}'`);
        assert(rt.responseEnd <= recomputedFirstFrameMs + 500, `${label}: ResourceTiming responseEnd for '${assetName}' (${rt.responseEnd}) exceeds firstFrameMs (${recomputedFirstFrameMs})`);
        if (typeof req.relFinishedMs === 'number') {
          assert(
            Math.abs(req.relFinishedMs - rt.responseEnd) <= 500,
            `${label}: CDP/ResourceTiming clock mismatch on '${assetName}' (cdp=${req.relFinishedMs}, rt=${rt.responseEnd})`
          );
        }
      }
    }
    criticalReqs[assetName] = req;
  }

  // 7. Cache authenticity & server timing log verification (distinguishing disk_cache, revalidated_304, service_worker, network_200)
  const wasmReq = criticalReqs['godot.wasm'];
  const pckReq = criticalReqs['godot.pck'];
  const jsReq = criticalReqs['godot.js'];
  const timeline = analyzeStartupTimeline(raw);
  const wasmRes = timeline.resources.godotWasm;
  const pckRes = timeline.resources.godotPck;
  const jsRes = timeline.resources.godotJs;
  const serverEvents = Array.isArray(raw.serverTimingEvents) ? raw.serverTimingEvents : [];

  const isActualCacheHit = req => Boolean(
    req.fromDiskCache || req.fromServiceWorker || req.fromPrefetchCache || req.status === 304
  );
  const wasmCacheHit = isActualCacheHit(wasmReq);
  const pckCacheHit = isActualCacheHit(pckReq);
  const jsCacheHit = isActualCacheHit(jsReq);

  const assertServerServedCold200 = () => {
    assert(serverEvents.length >= 4, `${label}: missing serverTimingEvents for cold/disabled run (got ${serverEvents.length}, expected >= 4)`);
    for (const assetName of CRITICAL_WEB_FILES) {
      const srv = serverEvents.find(e => e && e.pathname && path.basename(e.pathname) === assetName && e.status === 200 && (e.bytesSent ?? 0) > 0);
      assert(srv, `${label}: missing serverTimingEvents HTTP 200 entry with bytesSent > 0 for '${assetName}'`);
      if (typeof artifactByName[assetName]?.bytes === 'number' && typeof srv.bytesSent === 'number') {
        assert.equal(srv.bytesSent, artifactByName[assetName].bytes, `${label}: server bytesSent (${srv.bytesSent}) != artifact size (${artifactByName[assetName].bytes}) for '${assetName}'`);
      }
    }
  };

  if (raw.cacheMode === 'disabled') {
    assert.equal(raw.cacheDisabled, true, `${label}: cacheMode='disabled' must set cacheDisabled=true`);
    assert.equal(wasmCacheHit, false, `${label}: unexpected godot.wasm cache hit in cacheMode='disabled'`);
    assert.equal(pckCacheHit, false, `${label}: unexpected godot.pck cache hit in cacheMode='disabled'`);
    assert.equal(jsCacheHit, false, `${label}: unexpected godot.js cache hit in cacheMode='disabled'`);
    assertServerServedCold200();
  } else if (raw.cacheMode === 'cold-enabled') {
    assert.equal(raw.cacheDisabled, false, `${label}: cacheMode='cold-enabled' must have cacheDisabled=false`);
    assert.equal(wasmCacheHit, false, `${label}: cold-enabled first load unexpectedly hit cache for godot.wasm`);
    assert.equal(pckCacheHit, false, `${label}: cold-enabled first load unexpectedly hit cache for godot.pck`);
    assert.equal(jsCacheHit, false, `${label}: cold-enabled first load unexpectedly hit cache for godot.js`);
    assert.equal(wasmReq.status, 200, `${label}: cold-enabled godot.wasm must return HTTP 200`);
    assertServerServedCold200();
  } else if (raw.cacheMode === 'warm-reuse') {
    assert.equal(raw.cacheDisabled, false, `${label}: cacheMode='warm-reuse' must have cacheDisabled=false`);
    assert(
      wasmCacheHit && pckCacheHit && jsCacheHit,
      `${label}: forged or missed warm cache hit — expected real cache hits on godot.wasm (${wasmCacheHit}), godot.pck (${pckCacheHit}), godot.js (${jsCacheHit})`
    );
    // Strict transfer-evidence check per cached asset (rejects network-despite-cache!)
    for (const [assetName, req, resObj] of [['godot.wasm', wasmReq, wasmRes], ['godot.pck', pckReq, pckRes], ['godot.js', jsReq, jsRes]]) {
      if (req.fromDiskCache) {
        if (typeof resObj?.transferSizeBytes === 'number') {
          assert.equal(resObj.transferSizeBytes, 0, `${label}: forged warm disk-cache hit on '${assetName}' — ResourceTiming transferSize=${resObj.transferSizeBytes} > 0`);
        }
        if (typeof req.encodedDataLength === 'number') {
          assert.equal(req.encodedDataLength, 0, `${label}: forged warm disk-cache hit on '${assetName}' — CDP encodedDataLength=${req.encodedDataLength} > 0`);
        }
      } else if (req.status === 304) {
        const srv304 = serverEvents.find(e => e && e.pathname && path.basename(e.pathname) === assetName && e.status === 304 && e.notModified304 === true && e.bytesSent === 0);
        assert(srv304, `${label}: 304 revalidation on '${assetName}' missing matching zero-body server 304 record`);
      }
      const srvFull = serverEvents.some(e => e && e.pathname && path.basename(e.pathname) === assetName && e.status === 200 && (e.bytesSent ?? 0) > 0);
      assert.equal(srvFull, false, `${label}: forged warm cache hit — server log recorded a full 200 ${assetName} transfer during warm-reuse`);
    }
  }

  // 8. Startup probe identity & interval-bounds validation
  if (raw.probeEnabled) {
    assert(raw.startupProbe && typeof raw.startupProbe === 'object', `${label}: probeEnabled=true but startupProbe snapshot missing`);
    // Bind probe strictly to THIS navigation's performance.timeOrigin & pageUrl (rejects swap-probe-from-other-page!)
    assert(typeof raw.startupProbe.timeOrigin === 'number' && Number.isFinite(raw.startupProbe.timeOrigin), `${label}: startupProbe missing timeOrigin binding`);
    assert(
      Math.abs(raw.startupProbe.timeOrigin - timeOrigin) <= 1.0,
      `${label}: cross-page probe swap detected — startupProbe.timeOrigin (${raw.startupProbe.timeOrigin}) != page timeOrigin (${timeOrigin})`
    );
    if (typeof raw.startupProbe.pageUrl === 'string' && raw.startupProbe.pageUrl.length > 0) {
      assert.equal(raw.startupProbe.pageUrl, navCdpReq.url, `${label}: cross-page probe swap detected — startupProbe.pageUrl ('${raw.startupProbe.pageUrl}') != document URL ('${navCdpReq.url}')`);
    }
    assert(Array.isArray(raw.startupProbe.wasmCalls) && raw.startupProbe.wasmCalls.length >= 1, `${label}: startupProbe recorded 0 WebAssembly calls`);
    const wi = timeline.wasmInstantiation;
    assert(wi && wi.status === 'resolved', `${label}: primary WebAssembly call did not resolve cleanly (${wi?.status})`);
    assert(wi.startMs >= 0 && wi.endMs >= wi.startMs, `${label}: invalid WebAssembly interval [${wi.startMs}, ${wi.endMs}]`);
    assert(wi.endMs <= recomputedFirstFrameMs + 50, `${label}: WebAssembly call end (${wi.endMs}) exceeds firstFrameMs (${recomputedFirstFrameMs})`);

    // Validate ALL resolved indexedDbCalls & canvasContextCalls stay strictly within navigation bounds (rejects idb-after-first-frame!)
    if (Array.isArray(raw.startupProbe.indexedDbCalls)) {
      for (const idb of raw.startupProbe.indexedDbCalls) {
        if (typeof idb.startMs === 'number' && typeof idb.endMs === 'number') {
          assert(idb.startMs >= 0 && idb.endMs >= idb.startMs, `${label}: invalid IndexedDB interval [${idb.startMs}, ${idb.endMs}]`);
          assert(
            idb.endMs <= recomputedFirstFrameMs + 50,
            `${label}: IndexedDB call '${idb.name}' end (${idb.endMs}) exceeds firstFrameMs (${recomputedFirstFrameMs})`
          );
          if (idb.name === '/userfs' && idb.status === 'success') {
            assert(
              idb.endMs <= recomputedBeforeEngineMs + 50,
              `${label}: IndexedDB '/userfs' init end (${idb.endMs}) exceeds beforeEngineMs (${recomputedBeforeEngineMs})`
            );
          }
        }
      }
    }
    if (Array.isArray(raw.startupProbe.canvasContextCalls)) {
      for (const cc of raw.startupProbe.canvasContextCalls) {
        if (typeof cc.startMs === 'number' && typeof cc.endMs === 'number') {
          assert(cc.startMs >= 0 && cc.endMs >= cc.startMs, `${label}: invalid canvas getContext interval [${cc.startMs}, ${cc.endMs}]`);
          assert(cc.endMs <= recomputedFirstFrameMs + 50, `${label}: canvas getContext end (${cc.endMs}) exceeds firstFrameMs (${recomputedFirstFrameMs})`);
        }
      }
    }
  } else {
    assert(raw.startupProbe === null || raw.startupProbe === undefined, `${label}: probeEnabled=false must NOT inject startupProbe`);
  }

  // 9. Mode-specific verification (strictly re-parsing raw console GODOTCSX_SCRIPT_BENCHMARK= event!)
  let scriptMetrics = null;
  let nonZeroAllocSamples = [];
  if (raw.mode === 'script-benchmark') {
    assert.equal(findAll(s => s.includes('GODOTCSX_CHECK_SCRIPT_BENCHMARK=PASS')).length, 1, `${label}: missing or duplicate GODOTCSX_CHECK_SCRIPT_BENCHMARK=PASS`);
    const benchConsoleEvs = findAll(s => s.includes('GODOTCSX_SCRIPT_BENCHMARK='));
    assert.equal(benchConsoleEvs.length, 1, `${label}: expected exactly 1 raw console GODOTCSX_SCRIPT_BENCHMARK= event, found ${benchConsoleEvs.length}`);
    const benchLine = benchConsoleEvs[0].values.map(String).find(v => v.includes('GODOTCSX_SCRIPT_BENCHMARK='));
    let rawParsedBench = null;
    try {
      rawParsedBench = JSON.parse(benchLine.slice(benchLine.indexOf('GODOTCSX_SCRIPT_BENCHMARK=') + 'GODOTCSX_SCRIPT_BENCHMARK='.length));
    } catch (err) {
      assert.fail(`${label}: raw console GODOTCSX_SCRIPT_BENCHMARK= contains invalid JSON: ${err.message}`);
    }
    const sb = rawParsedBench;
    assert(sb && typeof sb === 'object', `${label}: missing parsed scriptBenchmark payload from raw console event`);
    assert.equal(sb.node_count, 1000, `${label}: raw scriptBenchmark node_count (${sb.node_count}) !== 1000`);
    assert.equal(sb.warmup_frames, 60, `${label}: raw scriptBenchmark warmup_frames (${sb.warmup_frames}) !== 60`);
    assert.equal(sb.measurement_frames, 180, `${label}: raw scriptBenchmark measurement_frames (${sb.measurement_frames}) !== 180`);
    assert(sb.total_script_calls >= 240000, `${label}: raw total_script_calls (${sb.total_script_calls}) < 240000`);
    assert(sb.total_script_notifications >= 240000, `${label}: raw total_script_notifications (${sb.total_script_notifications}) < 240000`);
    assert(sb.total_script_frees >= 1000, `${label}: raw total_script_frees (${sb.total_script_frees}) < 1000`);
    assert(typeof sb.peak_wasm_heap_bytes === 'number' && sb.peak_wasm_heap_bytes > 0, `${label}: invalid raw peak_wasm_heap_bytes`);
    if (typeof sb.active_gchandles_after === 'number') {
      assert.equal(sb.active_gchandles_after, 0, `${label}: active_gchandles_after (${sb.active_gchandles_after}) !== 0`);
    }
    if (typeof sb.active_script_instances_after === 'number') {
      assert.equal(sb.active_script_instances_after, 0, `${label}: active_script_instances_after (${sb.active_script_instances_after}) !== 0`);
    }
    assert(Array.isArray(sb.samples) && sb.samples.length === 180, `${label}: raw scriptBenchmark.samples must have 180 entries (got ${sb.samples?.length})`);

    // Cross-check top-level raw.scriptBenchmark against the raw console event JSON (rejects benchmark-event-wrong!)
    if (raw.scriptBenchmark) {
      assert.equal(raw.scriptBenchmark.node_count, sb.node_count, `${label}: top-level scriptBenchmark.node_count disagrees with raw console event`);
      assert.equal(raw.scriptBenchmark.total_script_calls, sb.total_script_calls, `${label}: top-level scriptBenchmark.total_script_calls disagrees with raw console event`);
      assert.equal(raw.scriptBenchmark.total_script_frees, sb.total_script_frees, `${label}: top-level scriptBenchmark.total_script_frees disagrees with raw console event`);
      assert.equal(raw.scriptBenchmark.samples?.length, sb.samples.length, `${label}: top-level scriptBenchmark.samples.length disagrees with raw console event`);
    }

    const scriptTreeValues = [];
    const frameDeltaValues = [];
    let totalAllocBytes = 0;
    for (let i = 0; i < sb.samples.length; i++) {
      const s = sb.samples[i];
      assert.equal(s.frame, i + 1, `${label}: sample[${i}].frame (${s.frame}) !== ${i + 1}`);
      assert(typeof s.script_tree_ms === 'number' && Number.isFinite(s.script_tree_ms) && s.script_tree_ms >= 0, `${label}: invalid script_tree_ms at frame ${s.frame}`);
      assert(typeof s.frame_delta_ms === 'number' && Number.isFinite(s.frame_delta_ms) && s.frame_delta_ms > 0, `${label}: invalid frame_delta_ms at frame ${s.frame}`);
      assert(typeof s.wasm_heap_bytes === 'number' && Number.isFinite(s.wasm_heap_bytes) && s.wasm_heap_bytes > 0, `${label}: invalid wasm_heap_bytes at frame ${s.frame}`);
      assert.equal(s.frame_script_calls, 1000, `${label}: frame_script_calls at frame ${s.frame} !== 1000`);
      assert(s.frame_script_notifications >= 1000, `${label}: frame_script_notifications at frame ${s.frame} < 1000`);
      assert(typeof s.managed_allocated_bytes === 'number' && Number.isFinite(s.managed_allocated_bytes) && s.managed_allocated_bytes >= 0, `${label}: invalid managed_allocated_bytes at frame ${s.frame}`);
      if (raw.scriptBenchmark?.samples?.[i]) {
        assert.equal(raw.scriptBenchmark.samples[i].script_tree_ms, s.script_tree_ms, `${label}: top-level sample[${i}].script_tree_ms disagrees with raw console event`);
        assert.equal(raw.scriptBenchmark.samples[i].managed_allocated_bytes, s.managed_allocated_bytes, `${label}: top-level sample[${i}].managed_allocated_bytes disagrees with raw console event`);
      }
      scriptTreeValues.push(s.script_tree_ms);
      frameDeltaValues.push(s.frame_delta_ms);
      totalAllocBytes += s.managed_allocated_bytes;
      if (s.managed_allocated_bytes !== 0) {
        nonZeroAllocSamples.push({ frame: s.frame, bytes: s.managed_allocated_bytes, mb: round6(s.managed_allocated_bytes / BYTES_PER_MB) });
      }
    }
    const sortedScript = [...scriptTreeValues].sort((a, b) => a - b);
    const sortedFrame = [...frameDeltaValues].sort((a, b) => a - b);
    scriptMetrics = {
      nodeCount: sb.node_count,
      warmupFrames: sb.warmup_frames,
      measurementFrames: sb.measurement_frames,
      totalScriptCalls: sb.total_script_calls,
      totalScriptNotifications: sb.total_script_notifications,
      totalScriptFrees: sb.total_script_frees,
      peakWasmHeapMB: bytesToMB(sb.peak_wasm_heap_bytes),
      scriptP50Ms: round3(percentile(sortedScript, 50)),
      scriptP95Ms: round3(percentile(sortedScript, 95)),
      scriptP99Ms: round3(percentile(sortedScript, 99)),
      frameDeltaP50Ms: round3(percentile(sortedFrame, 50)),
      frameDeltaP95Ms: round3(percentile(sortedFrame, 95)),
      frameDeltaP99Ms: round3(percentile(sortedFrame, 99)),
      steadyAllocTotalMB: round6(totalAllocBytes / BYTES_PER_MB),
      steadyAllocMeanMBPerFrame: round6((totalAllocBytes / sb.samples.length) / BYTES_PER_MB),
      steadyAllocZeroFrames: sb.samples.length - nonZeroAllocSamples.length,
      nonZeroAllocSamples,
    };
  } else if (raw.mode === 'normal') {
    const requiredNormal = [
      'GODOTCSX_API_TABLE=PASS methods=38 ',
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
    ];
    if (requireStage1015SuiteInNormal) {
      requiredNormal.push('GODOTCSX_STAGE1_015_SUITE=PASS');
    }
    for (const marker of requiredNormal) {
      assert(findAll(s => s.includes(marker)).length >= 1, `${label}: normal business scene missing required marker '${marker}'`);
    }
  }

  return {
    label,
    detectedBuild,
    mode: raw.mode,
    cacheMode: raw.cacheMode,
    probeEnabled: Boolean(raw.probeEnabled),
    profileKey: raw.profileKey ?? null,
    startedAtMs,
    finishedAtMs,
    navIdentity: `${targetFrameId}|${targetLoaderId}|${timeOrigin}|${raw.startedAt}`,
    documentUrl: navCdpReq.url,
    assetUrls: {
      indexHtml: criticalReqs['index.html'].url,
      godotJs: jsReq.url,
      godotWasm: wasmReq.url,
      godotPck: pckReq.url,
    },
    cacheSources: {
      godotJs: jsRes.cacheSource,
      godotWasm: wasmRes.cacheSource,
      godotPck: pckRes.cacheSource,
    },
    firstFrameMs: recomputedFirstFrameMs,
    beforeEngineMs: recomputedBeforeEngineMs,
    engineToFrameMs: recomputedEngineToFrameMs,
    peakWasmMB: bytesToMB(raw.peakWasmMemoryBytes),
    peakJsHeapMB: bytesToMB(raw.peakJsHeapUsedBytes),
    hostCpuPeakPercent: round3(raw.hostCpuPeakPercent),
    cacheHits: { godotJs: jsCacheHit, godotWasm: wasmCacheHit, godotPck: pckCacheHit },
    wasmApi: timeline.wasmInstantiation?.api ?? null,
    indexHtmlDurationMs: timeline.derivedPhases.indexHtmlDurationMs,
    indexHtmlFetchToRequestMs: timeline.derivedPhases.indexHtmlFetchToRequestMs,
    indexHtmlRequestToResponseMs: timeline.derivedPhases.indexHtmlRequestToResponseMs,
    godotJsDurationMs: timeline.derivedPhases.godotJsDurationMs,
    jsEndToFirstWasmOrPckStartCombinedMs: timeline.derivedPhases.jsEndToFirstWasmOrPckStartCombinedMs,
    wasmFetchDurationMs: timeline.derivedPhases.wasmFetchDurationMs,
    pckFetchDurationMs: timeline.derivedPhases.pckFetchDurationMs,
    wasmFetchEndToFirstGodotLogCombinedMs: timeline.derivedPhases.wasmFetchEndToFirstGodotLogCombinedMs,
    wasmApiDurationMs: timeline.derivedPhases.wasmApiDurationMs,
    wasmOverlapMs: timeline.overlaps.wasmFetchAndCompile?.overlapMs ?? null,
    wasmTailAfterFetchEndMs: timeline.derivedPhases.wasmTailAfterFetchEndMs,
    wasmEndToFirstGodotLogMs: timeline.derivedPhases.wasmEndToFirstGodotLogMs,
    wasmEndToIndexedDbStartMs: timeline.derivedPhases.wasmEndToIndexedDbStartMs,
    indexedDbInitMs: timeline.derivedPhases.indexedDbInitMs,
    indexedDbEndToFirstGodotLogCombinedMs: timeline.derivedPhases.indexedDbEndToFirstGodotLogCombinedMs,
    wasmEndToWebGlStartMs: timeline.derivedPhases.wasmEndToWebGlStartMs,
    webglContextInitMs: timeline.derivedPhases.webglContextInitMs,
    godotLogToOpenGlMs: timeline.derivedPhases.godotLogToOpenGlMs,
    openGlToEnginePassMs: timeline.derivedPhases.openGlToEnginePassMs,
    enginePassToBindingsMs: timeline.derivedPhases.enginePassToBindingsMs,
    bindingsToAotMs: timeline.derivedPhases.bindingsToAotMs,
    aotToFirstFrameMs: timeline.derivedPhases.aotToFirstFrameMs,
    directObservedBeforeEnginePct: timeline.beforeEngineCoverage.directObservedPct,
    unobservedOrCombinedBeforeEngineMs: timeline.beforeEngineCoverage.unobservedOrCombinedMs,
    htmlWaitPlusIdbPctOfFirstFrame: timeline.perNavigationShares.htmlWaitPlusIdbPctOfFirstFrame,
    setupOverheadMs: raw.setupTimings || null,
    ...(scriptMetrics || {}),
    timeline,
  };
}

function assertSummaryMatchesRecomputed(claimed, real, label = 'summary') {
  assert(claimed && typeof claimed === 'object', `${label}: claimed summary must be an object`);
  assert.equal(claimed.passed, true, `${label}: claimed.passed must be true`);
  assert.equal(claimed.batchId, real.batchId, `${label}: tampered batchId (${claimed.batchId} != ${real.batchId})`);
  assert.equal(claimed.nonZeroSteadyAllocCount, real.nonZeroSteadyAllocCount, `${label}: tampered nonZeroSteadyAllocCount (${claimed.nonZeroSteadyAllocCount} != ${real.nonZeroSteadyAllocCount})`);
  assert.deepEqual(claimed.nonZeroSteadyAllocations, real.nonZeroSteadyAllocations, `${label}: tampered nonZeroSteadyAllocations`);

  // Verify build fingerprints & file hashes completely
  assert(claimed.builds && claimed.builds.A_015 && claimed.builds.B_016, `${label}: missing builds section`);
  for (const bKey of ['A_015', 'B_016']) {
    assert.equal(claimed.builds[bKey].buildIdSha256, real.builds[bKey].buildIdSha256, `${label}: tampered builds.${bKey}.buildIdSha256`);
    assert.deepEqual(claimed.builds[bKey].files, real.builds[bKey].files, `${label}: tampered builds.${bKey}.files`);
  }

  // Verify exact set of experiments
  assert(claimed.experiments && typeof claimed.experiments === 'object', `${label}: missing experiments`);
  const claimedKeys = Object.keys(claimed.experiments).sort();
  const realKeys = Object.keys(real.experiments).sort();
  assert.deepEqual(claimedKeys, realKeys, `${label}: tampered experiment keys (${claimedKeys.join(',')} != ${realKeys.join(',')})`);

  for (const expKey of realKeys) {
    const cExp = claimed.experiments[expKey];
    const rExp = real.experiments[expKey];
    assert(cExp && cExp.stats && cExp.stats.metrics, `${label}: missing ${expKey}.stats.metrics`);
    assert.deepEqual(cExp.orderCounts, rExp.orderCounts, `${label}: tampered ${expKey}.orderCounts`);
    assert.equal(cExp.stats.totalPairs, rExp.stats.totalPairs, `${label}: tampered ${expKey}.stats.totalPairs`);
    assert.equal(cExp.stats.comparablePairCount, rExp.stats.comparablePairCount, `${label}: tampered ${expKey}.stats.comparablePairCount`);
    assert.equal(cExp.stats.mismatchedPairCount, rExp.stats.mismatchedPairCount, `${label}: tampered ${expKey}.stats.mismatchedPairCount`);

    // Verify every pair entry (files, order, timings)
    assert(Array.isArray(cExp.pairs) && cExp.pairs.length === rExp.pairs.length, `${label}: tampered ${expKey}.pairs length`);
    for (let i = 0; i < rExp.pairs.length; i++) {
      const cp = cExp.pairs[i];
      const rp = rExp.pairs[i];
      assert.equal(cp.pair, rp.pair, `${label}: tampered ${expKey}.pairs[${i}].pair`);
      assert.equal(cp.order, rp.order, `${label}: tampered ${expKey}.pairs[${i}].order`);
      assert.equal(cp.baselineFile, rp.baselineFile, `${label}: tampered ${expKey}.pairs[${i}].baselineFile`);
      assert.equal(cp.candidateFile, rp.candidateFile, `${label}: tampered ${expKey}.pairs[${i}].candidateFile`);
      assertApprox(cp.baselineFirstFrameMs, rp.baselineFirstFrameMs, 0.01, `${label}: tampered ${expKey}.pairs[${i}].baselineFirstFrameMs`);
      assertApprox(cp.candidateFirstFrameMs, rp.candidateFirstFrameMs, 0.01, `${label}: tampered ${expKey}.pairs[${i}].candidateFirstFrameMs`);
      assertApprox(cp.diffFirstFrameMs, rp.diffFirstFrameMs, 0.01, `${label}: tampered ${expKey}.pairs[${i}].diffFirstFrameMs`);
      assertApprox(cp.baselineBeforeEngineMs, rp.baselineBeforeEngineMs, 0.01, `${label}: tampered ${expKey}.pairs[${i}].baselineBeforeEngineMs`);
      assertApprox(cp.candidateBeforeEngineMs, rp.candidateBeforeEngineMs, 0.01, `${label}: tampered ${expKey}.pairs[${i}].candidateBeforeEngineMs`);
      assertApprox(cp.baselineEngineToFrameMs, rp.baselineEngineToFrameMs, 0.01, `${label}: tampered ${expKey}.pairs[${i}].baselineEngineToFrameMs`);
      assertApprox(cp.candidateEngineToFrameMs, rp.candidateEngineToFrameMs, 0.01, `${label}: tampered ${expKey}.pairs[${i}].candidateEngineToFrameMs`);
    }

    // Verify EVERY metric key in stats.metrics (catches wrong-summary-idb and ANY other stage tampering!)
    const rMetricKeys = Object.keys(rExp.stats.metrics);
    for (const mk of rMetricKeys) {
      const cm = cExp.stats.metrics[mk];
      const rm = rExp.stats.metrics[mk];
      assert(cm, `${label}: summary missing metric '${mk}' in ${expKey}`);
      assert.equal(cm.comparablePairCount, rm.comparablePairCount, `${label}: tampered ${expKey}.${mk}.comparablePairCount`);
      assert.equal(cm.slowerCount, rm.slowerCount, `${label}: tampered ${expKey}.${mk}.slowerCount`);
      assert.equal(cm.fasterCount, rm.fasterCount, `${label}: tampered ${expKey}.${mk}.fasterCount`);
      assert.equal(cm.tiedCount, rm.tiedCount, `${label}: tampered ${expKey}.${mk}.tiedCount`);
      assert.equal(cm.exceedsFivePct, rm.exceedsFivePct, `${label}: tampered ${expKey}.${mk}.exceedsFivePct`);
      if (rm.comparablePairCount > 0) {
        assertApprox(cm.baseline.median, rm.baseline.median, 0.01, `${label}: tampered ${expKey}.${mk}.baseline.median`);
        assertApprox(cm.candidate.median, rm.candidate.median, 0.01, `${label}: tampered ${expKey}.${mk}.candidate.median`);
        assertApprox(cm.diff.median, rm.diff.median, 0.01, `${label}: tampered ${expKey}.${mk}.diff.median`);
        assertApprox(cm.diff.iqr, rm.diff.iqr, 0.01, `${label}: tampered ${expKey}.${mk}.diff.iqr`);
        assertApprox(cm.diff.min, rm.diff.min, 0.01, `${label}: tampered ${expKey}.${mk}.diff.min`);
        assertApprox(cm.diff.max, rm.diff.max, 0.01, `${label}: tampered ${expKey}.${mk}.diff.max`);
        if (rm.diffPct) {
          assertApprox(cm.diffPct.median, rm.diffPct.median, 0.02, `${label}: tampered ${expKey}.${mk}.diffPct.median`);
        }
      }
    }

    // Verify byOrder stats
    const rOrders = Object.keys(rExp.stats.byOrder || {}).sort();
    const cOrders = Object.keys(cExp.stats.byOrder || {}).sort();
    assert.deepEqual(cOrders, rOrders, `${label}: tampered ${expKey}.stats.byOrder keys`);
    for (const ord of rOrders) {
      assert.equal(cExp.stats.byOrder[ord].pairCount, rExp.stats.byOrder[ord].pairCount, `${label}: tampered ${expKey}.byOrder[${ord}].pairCount`);
      assertApprox(
        cExp.stats.byOrder[ord].metrics.firstFrameMs.diff.median,
        rExp.stats.byOrder[ord].metrics.firstFrameMs.diff.median,
        0.01,
        `${label}: tampered ${expKey}.byOrder[${ord}].firstFrameMs.diff.median`
      );
    }
  }
}

function verifyStage1018Delivery({
  evidenceRoot,
  manifestPath,
  buildADir,
  buildBDir,
  summaryPath = null,
  acceptancePath = null,
  outputHashesPath = null,
}) {
  const realRoot = fs.realpathSync.native(path.resolve(evidenceRoot));
  const manifest = readJson(path.resolve(manifestPath));
  assert(manifest.schema === 1 || manifest.schema === 2, `manifest.schema must be 1 or 2, got ${manifest.schema}`);
  assert(typeof manifest.batchId === 'string' && manifest.batchId.length > 0, 'manifest missing batchId');
  const isV2 = manifest.schema === 2;

  const buildA = fingerprintWebBuildDir(buildADir, 'A_015');
  const buildB = fingerprintWebBuildDir(buildBDir, 'B_016');
  const knownBuilds = [buildA, buildB];
  assert.notEqual(buildA.buildIdSha256, buildB.buildIdSha256, 'A_015 and B_016 builds must be distinct');

  const metricKeys = [
    'firstFrameMs',
    'beforeEngineMs',
    'engineToFrameMs',
    'indexHtmlDurationMs',
    'indexHtmlFetchToRequestMs',
    'indexHtmlRequestToResponseMs',
    'godotJsDurationMs',
    'jsEndToFirstWasmOrPckStartCombinedMs',
    'wasmFetchDurationMs',
    'pckFetchDurationMs',
    'wasmFetchEndToFirstGodotLogCombinedMs',
    'wasmApiDurationMs',
    'wasmOverlapMs',
    'wasmTailAfterFetchEndMs',
    'wasmEndToFirstGodotLogMs',
    'wasmEndToIndexedDbStartMs',
    'indexedDbInitMs',
    'indexedDbEndToFirstGodotLogCombinedMs',
    'wasmEndToWebGlStartMs',
    'webglContextInitMs',
    'godotLogToOpenGlMs',
    'openGlToEnginePassMs',
    'enginePassToBindingsMs',
    'bindingsToAotMs',
    'aotToFirstFrameMs',
    'directObservedBeforeEnginePct',
    'unobservedOrCombinedBeforeEngineMs',
    'htmlWaitPlusIdbPctOfFirstFrame',
    'scriptP50Ms',
    'scriptP95Ms',
    'scriptP99Ms',
    'frameDeltaP50Ms',
    'frameDeltaP95Ms',
    'frameDeltaP99Ms',
    'peakWasmMB',
  ];

  const allNonZeroAllocations = [];
  const seenPhysicalFiles = new Map();
  const seenNavIdentities = new Map();

  const registerUniqueSample = (canonicalFile, navIdentity, slotDesc) => {
    const fileKey = canonicalFile.toLowerCase();
    assert(!seenPhysicalFiles.has(fileKey), `${slotDesc}: duplicate sample file reused (already used by ${seenPhysicalFiles.get(fileKey)})`);
    seenPhysicalFiles.set(fileKey, slotDesc);
    assert(!seenNavIdentities.has(navIdentity), `${slotDesc}: duplicate navigation identity reused/copied (already used by ${seenNavIdentities.get(navIdentity)})`);
    seenNavIdentities.set(navIdentity, slotDesc);
  };

  const forwardOrders = new Set(['A->B', 'A1->A2', 'B1->B2', 'off->on', 'cold->warm', 'A->A', 'B->B']);
  const reverseOrders = new Set(['B->A', 'A2->A1', 'B2->B1', 'on->off']);

  const verifyPairedExperiment = (expName, pairsList, {
    minPairs,
    requireBalancedOrder = true,
    expectedMode,
    expectedCacheMode,
    expectedProbeEnabled,
    expectedBaseBuild,
    expectedCandBuild,
    allowedOrders = null,
    dedupAcrossDelivery = true,
    allowedRawExperimentNames = null,
    isCachePair = false,
    requireStage1015SuiteInNormal = false,
  }) => {
    assert(Array.isArray(pairsList) && pairsList.length >= minPairs, `${expName}: expected >= ${minPairs} pairs, got ${pairsList?.length ?? 0}`);
    const orderCounts = {};
    const verifiedPairs = [];
    const seenPairNums = new Set();

    for (let idx = 0; idx < pairsList.length; idx++) {
      const p = pairsList[idx];
      const ord = String(p.order || '');
      if (allowedOrders) {
        assert(allowedOrders.includes(ord), `${expName} pair ${p.pair}: invalid order '${ord}'`);
      }
      if (dedupAcrossDelivery) {
        assert(!seenPairNums.has(p.pair), `${expName}: duplicate pair number ${p.pair}`);
        seenPairNums.add(p.pair);
      }
      orderCounts[ord] = (orderCounts[ord] || 0) + 1;

      const basePath = assertContainedFile(realRoot, p.baselineFile, `${expName}:pair-${p.pair}:baseline`);
      const candPath = assertContainedFile(realRoot, p.candidateFile, `${expName}:pair-${p.pair}:candidate`);
      assert.notEqual(basePath.toLowerCase(), candPath.toLowerCase(), `${expName}:pair-${p.pair}: baseline and candidate point to identical file`);

      const baseRaw = readJson(basePath);
      const candRaw = readJson(candPath);
      const baseVer = verifySingleStartupSample(baseRaw, {
        expectedBuildLabel: expectedBaseBuild,
        knownBuilds,
        expectedBatchId: manifest.batchId,
        expectedExperimentName: allowedRawExperimentNames ? null : expName,
        allowedExperimentNames: allowedRawExperimentNames,
        expectedPairIndex: dedupAcrossDelivery ? p.pair : null,
        expectedSlotOrder: ord,
        expectedMode,
        expectedCacheMode: typeof expectedCacheMode === 'object' ? expectedCacheMode.baseline : expectedCacheMode,
        expectedProbeEnabled: typeof expectedProbeEnabled === 'object' ? expectedProbeEnabled.baseline : expectedProbeEnabled,
        requireStage1015SuiteInNormal,
        label: `${expName}:pair-${p.pair}:baseline`,
      });
      const candVer = verifySingleStartupSample(candRaw, {
        expectedBuildLabel: expectedCandBuild,
        knownBuilds,
        expectedBatchId: manifest.batchId,
        expectedExperimentName: allowedRawExperimentNames ? null : expName,
        allowedExperimentNames: allowedRawExperimentNames,
        expectedPairIndex: dedupAcrossDelivery ? p.pair : null,
        expectedSlotOrder: ord,
        expectedMode,
        expectedCacheMode: typeof expectedCacheMode === 'object' ? expectedCacheMode.candidate : expectedCacheMode,
        expectedProbeEnabled: typeof expectedProbeEnabled === 'object' ? expectedProbeEnabled.candidate : expectedProbeEnabled,
        requireStage1015SuiteInNormal,
        label: `${expName}:pair-${p.pair}:candidate`,
      });

      if (dedupAcrossDelivery) {
        registerUniqueSample(basePath, baseVer.navIdentity, `${expName}:pair-${p.pair}:baseline`);
        registerUniqueSample(candPath, candVer.navIdentity, `${expName}:pair-${p.pair}:candidate`);
      }

      // Chronological execution order MUST match declared order (rejects reverse-orders!)
      if (forwardOrders.has(ord)) {
        assert(
          baseVer.startedAtMs < candVer.startedAtMs,
          `${expName}:pair-${p.pair}: order '${ord}' contradicts actual start times (baseline ${baseRaw.startedAt} >= candidate ${candRaw.startedAt})`
        );
        assert(
          baseVer.finishedAtMs <= candVer.startedAtMs + 2000,
          `${expName}:pair-${p.pair}: non-serial overlap detected for '${ord}' (baseline finished ${baseRaw.finishedAt} after candidate started ${candRaw.startedAt})`
        );
      } else if (reverseOrders.has(ord)) {
        assert(
          candVer.startedAtMs < baseVer.startedAtMs,
          `${expName}:pair-${p.pair}: order '${ord}' contradicts actual start times (candidate ${candRaw.startedAt} >= baseline ${baseRaw.startedAt})`
        );
        assert(
          candVer.finishedAtMs <= baseVer.startedAtMs + 2000,
          `${expName}:pair-${p.pair}: non-serial overlap detected for '${ord}' (candidate finished ${candRaw.finishedAt} after baseline started ${baseRaw.startedAt})`
        );
      }

      // Cache cold->warm pair MUST share the same isolated profile & stable resource URLs!
      if (isCachePair) {
        assert(baseVer.finishedAtMs <= candVer.startedAtMs, `${expName}:pair-${p.pair}: warm run started before cold run finished`);
        if (baseVer.profileKey && candVer.profileKey) {
          assert.equal(baseVer.profileKey, candVer.profileKey, `${expName}:pair-${p.pair}: cold and warm runs used different profileKeys ('${baseVer.profileKey}' != '${candVer.profileKey}')`);
        }
        for (const assetKey of ['indexHtml', 'godotJs', 'godotWasm', 'godotPck']) {
          assert.equal(
            baseVer.assetUrls[assetKey],
            candVer.assetUrls[assetKey],
            `${expName}:pair-${p.pair}: cache pair '${assetKey}' URL mismatch (cold='${baseVer.assetUrls[assetKey]}', warm='${candVer.assetUrls[assetKey]}')`
          );
          assert(!String(baseVer.assetUrls[assetKey]).includes('run='), `${expName}:pair-${p.pair}: cache pair '${assetKey}' URL must be stable (no cache-busting 'run=' param)`);
        }
      }

      if (dedupAcrossDelivery) {
        if (baseVer.nonZeroAllocSamples?.length) {
          allNonZeroAllocations.push({ experiment: expName, pair: p.pair, slot: 'baseline', samples: baseVer.nonZeroAllocSamples });
        }
        if (candVer.nonZeroAllocSamples?.length) {
          allNonZeroAllocations.push({ experiment: expName, pair: p.pair, slot: 'candidate', samples: candVer.nonZeroAllocSamples });
        }
      }
      verifiedPairs.push({
        pair: p.pair,
        order: ord,
        baselineFile: p.baselineFile,
        candidateFile: p.candidateFile,
        baseline: baseVer,
        candidate: candVer,
      });
    }

    if (requireBalancedOrder && allowedOrders && allowedOrders.length === 2) {
      const c0 = orderCounts[allowedOrders[0]] || 0;
      const c1 = orderCounts[allowedOrders[1]] || 0;
      assert.equal(c0, c1, `${expName}: unbalanced pair order (${allowedOrders[0]}=${c0}, ${allowedOrders[1]}=${c1})`);
    }

    const stats = computePairedDiffStats(verifiedPairs, metricKeys);
    assert(stats.comparablePairCount >= minPairs, `${expName}: comparable pairs (${stats.comparablePairCount}) < required minimum (${minPairs})`);
    return {
      experiment: expName,
      orderCounts,
      stats,
      pairs: verifiedPairs.map(vp => ({
        pair: vp.pair,
        order: vp.order,
        baselineFile: vp.baselineFile,
        candidateFile: vp.candidateFile,
        baselineFirstFrameMs: vp.baseline.firstFrameMs,
        candidateFirstFrameMs: vp.candidate.firstFrameMs,
        diffFirstFrameMs: round3(vp.candidate.firstFrameMs - vp.baseline.firstFrameMs),
        diffFirstFramePct: vp.baseline.firstFrameMs > 0 ? round3(((vp.candidate.firstFrameMs - vp.baseline.firstFrameMs) / vp.baseline.firstFrameMs) * 100) : null,
        baselineBeforeEngineMs: vp.baseline.beforeEngineMs,
        candidateBeforeEngineMs: vp.candidate.beforeEngineMs,
        diffBeforeEngineMs: round3(vp.candidate.beforeEngineMs - vp.baseline.beforeEngineMs),
        baselineEngineToFrameMs: vp.baseline.engineToFrameMs,
        candidateEngineToFrameMs: vp.candidate.engineToFrameMs,
        diffEngineToFrameMs: round3(vp.candidate.engineToFrameMs - vp.baseline.engineToFrameMs),
        baselineWasmApiMs: vp.baseline.wasmApiDurationMs,
        candidateWasmApiMs: vp.candidate.wasmApiDurationMs,
        baselineWasmOverlapMs: vp.baseline.wasmOverlapMs,
        candidateWasmOverlapMs: vp.candidate.wasmOverlapMs,
        baselineIndexHtmlFetchToRequestMs: vp.baseline.indexHtmlFetchToRequestMs,
        candidateIndexHtmlFetchToRequestMs: vp.candidate.indexHtmlFetchToRequestMs,
        baselineIndexedDbInitMs: vp.baseline.indexedDbInitMs,
        candidateIndexedDbInitMs: vp.candidate.indexedDbInitMs,
        baselineCacheHits: vp.baseline.cacheHits,
        candidateCacheHits: vp.candidate.cacheHits,
        baselineCacheSources: vp.baseline.cacheSources,
        candidateCacheSources: vp.candidate.cacheSources,
      })),
    };
  };

  const exps = manifest.experiments || {};
  const primaryProbeExpected = isV2 ? false : true;

  const sameBuildAA = verifyPairedExperiment('sameBuildAA', exps.sameBuildAA, {
    minPairs: 4,
    requireBalancedOrder: true,
    expectedMode: 'script-benchmark',
    expectedCacheMode: 'disabled',
    expectedProbeEnabled: primaryProbeExpected,
    expectedBaseBuild: 'A_015',
    expectedCandBuild: 'A_015',
    allowedOrders: ['A1->A2', 'A2->A1'],
  });
  const sameBuildBB = verifyPairedExperiment('sameBuildBB', exps.sameBuildBB, {
    minPairs: 4,
    requireBalancedOrder: true,
    expectedMode: 'script-benchmark',
    expectedCacheMode: 'disabled',
    expectedProbeEnabled: primaryProbeExpected,
    expectedBaseBuild: 'B_016',
    expectedCandBuild: 'B_016',
    allowedOrders: ['B1->B2', 'B2->B1'],
  });

  const histBatch1 = verifyPairedExperiment('historicalBatch1', exps.historicalBatch1, {
    minPairs: 4,
    requireBalancedOrder: true,
    expectedMode: 'script-benchmark',
    expectedCacheMode: 'disabled',
    expectedProbeEnabled: primaryProbeExpected,
    expectedBaseBuild: 'A_015',
    expectedCandBuild: 'B_016',
    allowedOrders: ['A->B', 'B->A'],
  });
  const histBatch2 = verifyPairedExperiment('historicalBatch2', exps.historicalBatch2, {
    minPairs: 4,
    requireBalancedOrder: true,
    expectedMode: 'script-benchmark',
    expectedCacheMode: 'disabled',
    expectedProbeEnabled: primaryProbeExpected,
    expectedBaseBuild: 'A_015',
    expectedCandBuild: 'B_016',
    allowedOrders: ['A->B', 'B->A'],
  });
  const histCombinedAllPairs = [...(exps.historicalBatch1 || []), ...(exps.historicalBatch2 || [])];
  const historicalCombined = verifyPairedExperiment('historicalCombined', histCombinedAllPairs, {
    minPairs: 8,
    requireBalancedOrder: true,
    expectedMode: 'script-benchmark',
    expectedCacheMode: 'disabled',
    expectedProbeEnabled: primaryProbeExpected,
    expectedBaseBuild: 'A_015',
    expectedCandBuild: 'B_016',
    allowedOrders: ['A->B', 'B->A'],
    dedupAcrossDelivery: false,
    allowedRawExperimentNames: ['historicalBatch1', 'historicalBatch2'],
  });

  const normalSceneAB = verifyPairedExperiment('normalSceneAB', exps.normalSceneAB, {
    minPairs: 4,
    requireBalancedOrder: true,
    expectedMode: 'normal',
    expectedCacheMode: 'disabled',
    expectedProbeEnabled: primaryProbeExpected,
    expectedBaseBuild: 'A_015',
    expectedCandBuild: 'B_016',
    allowedOrders: ['A->B', 'B->A'],
    requireStage1015SuiteInNormal: isV2,
  });

  const diagnosticBreakdownAB = (isV2 || (Array.isArray(exps.diagnosticBreakdownAB) && exps.diagnosticBreakdownAB.length > 0))
    ? verifyPairedExperiment('diagnosticBreakdownAB', exps.diagnosticBreakdownAB, {
        minPairs: 4,
        requireBalancedOrder: true,
        expectedMode: 'script-benchmark',
        expectedCacheMode: 'disabled',
        expectedProbeEnabled: true,
        expectedBaseBuild: 'A_015',
        expectedCandBuild: 'B_016',
        allowedOrders: ['A->B', 'B->A'],
      })
    : null;

  const cacheColdVsWarmA = verifyPairedExperiment('cacheColdVsWarmA', exps.cacheColdVsWarmA, {
    minPairs: 3,
    requireBalancedOrder: false,
    expectedMode: 'script-benchmark',
    expectedCacheMode: { baseline: 'cold-enabled', candidate: 'warm-reuse' },
    expectedProbeEnabled: true,
    expectedBaseBuild: 'A_015',
    expectedCandBuild: 'A_015',
    allowedOrders: ['cold->warm'],
    isCachePair: true,
  });
  const cacheColdVsWarmB = verifyPairedExperiment('cacheColdVsWarmB', exps.cacheColdVsWarmB, {
    minPairs: 3,
    requireBalancedOrder: false,
    expectedMode: 'script-benchmark',
    expectedCacheMode: { baseline: 'cold-enabled', candidate: 'warm-reuse' },
    expectedProbeEnabled: true,
    expectedBaseBuild: 'B_016',
    expectedCandBuild: 'B_016',
    allowedOrders: ['cold->warm'],
    isCachePair: true,
  });

  const probeOverhead = verifyPairedExperiment('probeOverhead', exps.probeOverhead, {
    minPairs: 4,
    requireBalancedOrder: true,
    expectedMode: 'script-benchmark',
    expectedCacheMode: 'disabled',
    expectedProbeEnabled: { baseline: false, candidate: true },
    expectedBaseBuild: 'B_016',
    expectedCandBuild: 'B_016',
    allowedOrders: ['off->on', 'on->off'],
  });

  const warmProfileControlAB = Array.isArray(exps.warmProfileControlAB) && exps.warmProfileControlAB.length > 0
    ? verifyPairedExperiment('warmProfileControlAB', exps.warmProfileControlAB, {
        minPairs: 4,
        requireBalancedOrder: true,
        expectedMode: 'script-benchmark',
        expectedCacheMode: 'disabled',
        expectedProbeEnabled: primaryProbeExpected,
        expectedBaseBuild: 'A_015',
        expectedCandBuild: 'B_016',
        allowedOrders: ['A->B', 'B->A'],
      })
    : null;

  const experimentsOut = {
    sameBuildAA,
    sameBuildBB,
    historicalBatch1: histBatch1,
    historicalBatch2: histBatch2,
    historicalCombined,
    normalSceneAB,
    ...(diagnosticBreakdownAB ? { diagnosticBreakdownAB } : {}),
    cacheColdVsWarmA,
    cacheColdVsWarmB,
    probeOverhead,
    ...(warmProfileControlAB ? { warmProfileControlAB } : {}),
  };

  const result = {
    schema: manifest.schema,
    verifiedAt: new Date().toISOString(),
    passed: true,
    batchId: manifest.batchId,
    unitStandard: 'MB (1 MB = 1,048,576 bytes); durations in ms',
    uniqueVerifiedSampleCount: seenPhysicalFiles.size,
    builds: {
      A_015: { buildIdSha256: buildA.buildIdSha256, files: buildA.files },
      B_016: { buildIdSha256: buildB.buildIdSha256, files: buildB.files },
    },
    nonZeroSteadyAllocCount: allNonZeroAllocations.length,
    nonZeroSteadyAllocations: allNonZeroAllocations,
    experiments: experimentsOut,
  };

  if (summaryPath) {
    const claimed = readJson(path.resolve(summaryPath));
    assertSummaryMatchesRecomputed(claimed, result, 'summary');
  }

  if (acceptancePath) {
    const acc = readJson(path.resolve(acceptancePath));
    assert(acc && typeof acc === 'object', 'acceptance JSON must be an object');
    assert.equal(acc.passed, true, 'acceptance.passed must be true');
    assert.equal(acc.batchId, result.batchId, 'acceptance.batchId mismatch');
    assert.equal(acc.nonZeroSteadyAllocCount, result.nonZeroSteadyAllocCount, 'acceptance.nonZeroSteadyAllocCount mismatch');
    assert.deepEqual(acc.builds, result.builds, 'acceptance.builds mismatch');
    assertSummaryMatchesRecomputed({
      passed: acc.passed,
      batchId: acc.batchId,
      builds: acc.builds,
      nonZeroSteadyAllocCount: acc.nonZeroSteadyAllocCount,
      nonZeroSteadyAllocations: acc.nonZeroSteadyAllocations,
      experiments: acc.experimentsSummary,
    }, result, 'acceptance.experimentsSummary');
    if (acc.regressions && !acc.regressions.skipped) {
      assert.equal(acc.regressions.allPassed, true, 'acceptance.regressions.allPassed must be true');
      for (const clockKey of ['realClock', 'plus30dClock']) {
        const ck = acc.regressions[clockKey];
        assert(ck && ck.passed === true, `acceptance.regressions.${clockKey}.passed must be true`);
        assert(typeof ck.tests === 'number' && ck.tests >= 103, `acceptance.regressions.${clockKey}.tests (${ck?.tests}) must be >= 103`);
        assert.equal(ck.pass, ck.tests, `acceptance.regressions.${clockKey}.pass (${ck?.pass}) != tests (${ck?.tests})`);
        assert.equal(ck.fail, 0, `acceptance.regressions.${clockKey}.fail must be 0`);
        assert.equal(ck.skipped, 0, `acceptance.regressions.${clockKey}.skipped must be 0`);
        assert.equal(ck.cancelled, 0, `acceptance.regressions.${clockKey}.cancelled must be 0`);
      }
    }
    assert.equal(acc.chromeTempHygiene?.allCleanupSucceeded, true, 'acceptance.chromeTempHygiene.allCleanupSucceeded must be true');
  }

  if (outputHashesPath) {
    const oh = readJson(path.resolve(outputHashesPath));
    assert(oh && typeof oh === 'object', 'output-hashes JSON must be an object');
    assert.equal(oh.batchId, result.batchId, 'output-hashes.batchId mismatch');
    assert(Array.isArray(oh.files) && oh.files.length > 0, 'output-hashes.files must be a non-empty array');
    assert.equal(oh.fileCount, oh.files.length, `output-hashes.fileCount (${oh.fileCount}) != files.length (${oh.files.length})`);
    const seenPaths = new Set();
    for (const entry of oh.files) {
      assert(typeof entry?.relativePath === 'string' && entry.relativePath.length > 0, 'output-hashes entry missing relativePath');
      assert(!seenPaths.has(entry.relativePath), `output-hashes duplicate relativePath: ${entry.relativePath}`);
      seenPaths.add(entry.relativePath);
      const contained = assertContainedFile(realRoot, entry.relativePath, `output-hashes:${entry.relativePath}`);
      const buf = fs.readFileSync(contained);
      assert.equal(buf.length, entry.bytes, `output-hashes byte length mismatch for '${entry.relativePath}': actual=${buf.length} expected=${entry.bytes}`);
      const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
      assert.equal(actualSha, String(entry.sha256 || '').toLowerCase(), `output-hashes sha256 mismatch for '${entry.relativePath}'`);
    }
  }

  return result;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const opt = (name, def = null) => {
    const i = args.indexOf(name);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
  };
  const cmd = args[0];
  if (cmd === 'verify-delivery') {
    const res = verifyStage1018Delivery({
      evidenceRoot: opt('--evidence-root'),
      manifestPath: opt('--manifest'),
      buildADir: opt('--build-a-dir'),
      buildBDir: opt('--build-b-dir'),
      summaryPath: opt('--summary'),
      acceptancePath: opt('--acceptance'),
      outputHashesPath: opt('--output-hashes'),
    });
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === 'verify-sample') {
    const fileArg = opt('--file') || (args[1] && !args[1].startsWith('--') ? args[1] : null);
    assert(fileArg, 'verify-sample requires <raw.json> or --file <raw.json>');
    const raw = readJson(path.resolve(fileArg));
    const knownBuilds = [];
    if (opt('--build-a-dir')) knownBuilds.push(fingerprintWebBuildDir(opt('--build-a-dir'), 'A_015'));
    if (opt('--build-b-dir')) knownBuilds.push(fingerprintWebBuildDir(opt('--build-b-dir'), 'B_016'));
    const probeFlag = opt('--probe-enabled', opt('--expected-probe'));
    const expectedProbeEnabled = probeFlag !== null ? (probeFlag === 'true' || probeFlag === 'on') : undefined;
    const pairIdxArg = opt('--pair-index');
    const res = verifySingleStartupSample(raw, {
      expectedBuildLabel: opt('--expected-build'),
      knownBuilds,
      expectedBatchId: opt('--batch-id'),
      expectedExperimentName: opt('--experiment'),
      expectedPairIndex: pairIdxArg !== null ? Number(pairIdxArg) : null,
      expectedSlotOrder: opt('--slot-order'),
      expectedMode: opt('--mode', opt('--expected-mode')),
      expectedCacheMode: opt('--cache-mode', opt('--expected-cache-mode')),
      expectedProbeEnabled,
      requireStage1015SuiteInNormal: args.includes('--require-stage1-015-suite'),
      label: opt('--label', path.basename(fileArg)),
    });
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.error('Usage:\n  node verify-stage1-018.cjs verify-delivery --evidence-root <dir> --manifest <file> --build-a-dir <dir> --build-b-dir <dir> [--summary <file>] [--acceptance <file>]\n  node verify-stage1-018.cjs verify-sample <raw.json> --build-a-dir <dir> --build-b-dir <dir> ...');
    process.exit(2);
  }
}

module.exports = {
  assertContainedFile,
  verifySingleStartupSample,
  assertSummaryMatchesRecomputed,
  verifyStage1018Delivery,
};
