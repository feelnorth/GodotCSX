'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const {
  BYTES_PER_MB,
  verifyScriptBenchmarkRecord,
} = require('./verify-script-benchmark.cjs');
const {
  DIAGNOSTIC_KIND,
  DIAGNOSTIC_MODE_METRICS,
  ENVIRONMENT_TO_DIAGNOSTIC_MODE,
  VERIFIER_MAX_EXPLAINED_NET_MB,
  isSha256Hex,
  evaluateDiagnosticCheckpoints,
} = require('../memory-diagnostic-lib.cjs');
const { isStrictChildPath } = require('../runner-hygiene-lib.cjs');
const { extractDevToolsSoakEvents } = require('../../minigame/soak-capture-parser.cjs');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const round3 = v => (typeof v === 'number' && Number.isFinite(v)) ? Number(v.toFixed(3)) : null;
const round6 = v => (typeof v === 'number' && Number.isFinite(v)) ? Number(v.toFixed(6)) : null;
const bytesToMB = bytes => (typeof bytes === 'number' && Number.isFinite(bytes)) ? round3(bytes / BYTES_PER_MB) : null;

function percentile(sorted, p) {
  if (!sorted.length) return null;
  if (sorted.length === 1) return round3(sorted[0]);
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  const frac = rank - lo;
  return round3(sorted[lo] * (1 - frac) + sorted[hi] * frac);
}

function summarizeSeries(values) {
  const valid = values.filter(v => typeof v === 'number' && Number.isFinite(v));
  if (!valid.length) return null;
  const sorted = [...valid].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    lowWater: round3(sorted[0]),
    min: round3(sorted[0]),
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    peak: round3(sorted[sorted.length - 1]),
    max: round3(sorted[sorted.length - 1]),
    mean: round3(sum / sorted.length),
  };
}

function analyzeThreeEqualWindows(values, baselineVal, finalVal, totalRounds, growthThreshold, decimals = 3) {
  const roundFn = decimals === 6 ? round6 : round3;
  const valid = values.filter(v => typeof v === 'number' && Number.isFinite(v));
  if (valid.length === 0) {
    return { available: false, baseline: null, firstWindow: null, middleWindow: null, lastWindow: null, finalHostOnly: null, lowWaterNetFirstToLast: null, lowWaterGrowthPerRound: null, sustainedLowWaterGrowth: false };
  }
  const n = valid.length;
  const w = Math.max(1, Math.floor(n / 3));
  const midStart = Math.floor((n - w) / 2);
  const firstSlice = valid.slice(0, w);
  const midSlice = valid.slice(midStart, midStart + w);
  const lastSlice = valid.slice(n - w);
  const firstW = summarizeSeries(firstSlice);
  const midW = summarizeSeries(midSlice);
  const lastW = summarizeSeries(lastSlice);
  const net = roundFn(lastW.lowWater - firstW.lowWater);
  const perRound = totalRounds > 0 ? round6(net / totalRounds) : 0;
  const strictlyRising = (lastW.lowWater > midW.lowWater) && (midW.lowWater > firstW.lowWater);
  const sustained = strictlyRising && (net > growthThreshold);
  return {
    available: true,
    windowSizeRounds: w,
    baseline: typeof baselineVal === 'number' && Number.isFinite(baselineVal) ? roundFn(baselineVal) : null,
    firstWindow: firstW,
    middleWindow: midW,
    lastWindow: lastW,
    finalHostOnly: typeof finalVal === 'number' && Number.isFinite(finalVal) ? roundFn(finalVal) : null,
    overallPeak: roundFn(Math.max(...valid)),
    overallLowWater: roundFn(Math.min(...valid)),
    lowWaterNetFirstToLast: net,
    lowWaterGrowthPerRound: perRound,
    strictlyRisingAcrossWindows: strictlyRising,
    sustainedLowWaterGrowth: sustained,
    growthThreshold,
  };
}

function parseNdjsonRecords(ndjsonInput) {
  let text;
  if (Array.isArray(ndjsonInput)) {
    return ndjsonInput;
  }
  if (typeof ndjsonInput === 'string') {
    if (ndjsonInput.includes('\n') || ndjsonInput.trim().startsWith('{')) {
      text = ndjsonInput;
    } else {
      text = fs.readFileSync(ndjsonInput, 'utf8');
    }
  } else {
    throw new Error('Expected NDJSON file path, NDJSON text, or array of parsed records.');
  }
  const records = [];
  const rawLines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i].trim();
    if (!line) continue;
    try {
      records.push(JSON.parse(line));
    } catch (err) {
      throw new Error(`Malformed NDJSON at line ${i + 1}: ${err.message}`);
    }
  }
  return records;
}

const SCENARIO_ROTATION = [
  'normal_complete',
  'active_cancel',
  'queue_free_while_waiting',
  'release_stale_after_new_ready',
];

const EXPECTED_PARTICIPANT_OUTCOME = {
  normal_complete: 'completed',
  active_cancel: 'canceled',
  queue_free_while_waiting: 'canceled',
  release_stale_after_new_ready: 'stale_rejected',
};

function assertFiniteNum(val, msg) {
  assert(typeof val === 'number' && Number.isFinite(val), `${msg} (got ${val})`);
}

function assertNonNegInt(val, msg) {
  assert(typeof val === 'number' && Number.isInteger(val) && val >= 0, `${msg} (got ${val})`);
}

function assertPosInt(val, msg) {
  assert(typeof val === 'number' && Number.isInteger(val) && val > 0, `${msg} (got ${val})`);
}

function validateDualScriptAsyncWaiters(aw, expectedRound, expectedScenario, expectedSceneAGen, prevGateId, label) {
  assert(aw && typeof aw === 'object', `${label}: round ${expectedRound} missing async_waiters dual-script evidence`);
  assert.equal(aw.scenario, expectedScenario, `${label}: round ${expectedRound} async_waiters.scenario mismatch`);
  assertPosInt(aw.gate_id, `${label}: round ${expectedRound} async_waiters.gate_id invalid`);
  assert(aw.gate_id > prevGateId, `${label}: round ${expectedRound} async_waiters.gate_id (${aw.gate_id}) did not advance past ${prevGateId}`);
  assertPosInt(aw.driver_thread_id, `${label}: round ${expectedRound} async_waiters.driver_thread_id invalid`);
  assert(
    typeof aw.suspended_waiter_count === 'number' && aw.suspended_waiter_count >= 2,
    `${label}: round ${expectedRound} async_waiters.suspended_waiter_count (${aw.suspended_waiter_count}) < 2`
  );
  assert.equal(aw.distinct_gate_count, 1, `${label}: round ${expectedRound} async_waiters.distinct_gate_count (${aw.distinct_gate_count}) !== 1`);
  assert(Array.isArray(aw.participants) && aw.participants.length === 2, `${label}: round ${expectedRound} async_waiters.participants must have length 2`);

  const [p0, p1] = aw.participants;
  assert(p0 && p1 && typeof p0 === 'object' && typeof p1 === 'object', `${label}: round ${expectedRound} invalid participant objects`);
  const scriptNames = new Set([p0.script, p1.script]);
  assert(
    scriptNames.has('MyCSharpNode') && scriptNames.has('HudPanelNode') && p0.script !== p1.script,
    `${label}: round ${expectedRound} participants must be two distinct mounted business scripts (MyCSharpNode + HudPanelNode), got [${p0.script}, ${p1.script}]`
  );
  assertPosInt(p0.instance_id, `${label}: round ${expectedRound} participant[0].instance_id invalid`);
  assertPosInt(p1.instance_id, `${label}: round ${expectedRound} participant[1].instance_id invalid`);
  assert.notEqual(
    p0.instance_id,
    p1.instance_id,
    `${label}: round ${expectedRound} participants share identical instance_id (${p0.instance_id}) — possible single-script impersonation`
  );
  assertPosInt(p0.generation, `${label}: round ${expectedRound} participant[0].generation invalid`);
  assertPosInt(p1.generation, `${label}: round ${expectedRound} participant[1].generation invalid`);
  assert.notEqual(
    p0.generation,
    p1.generation,
    `${label}: round ${expectedRound} participants share identical lifetime generation (${p0.generation})`
  );

  const expectedOutcome = EXPECTED_PARTICIPANT_OUTCOME[expectedScenario];
  for (let k = 0; k < 2; k++) {
    const part = aw.participants[k];
    const tag = `${label}: round ${expectedRound} participant[${k}] (${part.script})`;
    assert.equal(part.scene_generation, expectedSceneAGen, `${tag} scene_generation (${part.scene_generation}) != Scene A generation (${expectedSceneAGen})`);
    assert.equal(part.gate_id, aw.gate_id, `${tag} gate_id (${part.gate_id}) != shared gate_id (${aw.gate_id})`);
    assert.equal(part.suspended, true, `${tag} did not truly suspend on shared gate`);
    assertPosInt(part.suspend_frame, `${tag} invalid suspend_frame`);
    assertPosInt(part.resume_frame, `${tag} invalid resume_frame`);
    assert(part.resume_frame > part.suspend_frame, `${tag} resume_frame (${part.resume_frame}) <= suspend_frame (${part.suspend_frame})`);
    assert.equal(part.resume_thread_id, aw.driver_thread_id, `${tag} resume_thread_id (${part.resume_thread_id}) != driver_thread_id (${aw.driver_thread_id})`);
    assert.equal(part.resumed_on_main_loop, true, `${tag} resumed_on_main_loop !== true`);
    assert.equal(part.resumed_during_free, false, `${tag} resumed_during_free !== false`);
    assert.equal(part.cleanup_count, 1, `${tag} cleanup_count (${part.cleanup_count}) !== 1`);
    assert.equal(part.outcome, expectedOutcome, `${tag} outcome '${part.outcome}' != expected '${expectedOutcome}'`);
    if (expectedScenario === 'release_stale_after_new_ready') {
      assert.equal(part.stale_token_rejected, true, `${tag} stale_token_rejected !== true in release_stale_after_new_ready`);
    }
  }
  return aw.gate_id;
}

function loadMemoryDiagnostics(memoryDiagnostics) {
  const loaded = [];
  for (const item of (memoryDiagnostics || [])) {
    if (!item) continue;
    if (typeof item === 'string') {
      const resolved = path.resolve(item);
      assert(fs.existsSync(resolved), `Memory diagnostic file does not exist: ${resolved}`);
      const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8').replace(/^\uFEFF/, ''));
      loaded.push({ path: resolved, data: parsed });
    } else if (typeof item === 'object') {
      loaded.push({ path: item.path || '<inline-diagnostic>', data: item.data || item });
    }
  }
  return loaded;
}

function computeCanonicalRecordsSha256(records) {
  const h = crypto.createHash('sha256');
  for (const r of records) {
    h.update(`${JSON.stringify(r)}\n`, 'utf8');
  }
  return h.digest('hex');
}

function computeRawNdjsonInfo(ndjsonInput) {
  if (typeof ndjsonInput !== 'string') return { sha256: null, byteLength: null, filePath: null };
  let text;
  let filePath = null;
  if (ndjsonInput.includes('\n') || ndjsonInput.trim().startsWith('{')) {
    text = ndjsonInput;
  } else {
    filePath = path.resolve(ndjsonInput);
    text = fs.readFileSync(filePath, 'utf8');
  }
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  return {
    sha256: crypto.createHash('sha256').update(normalized, 'utf8').digest('hex'),
    byteLength: Buffer.byteLength(normalized, 'utf8'),
    filePath,
  };
}

function sha256FileIfExists(p) {
  if (!p || !fs.existsSync(p)) return null;
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').toLowerCase();
}

function validateDiagnosticEntryForRun(entry, expectedMode, summaryRecord, bindingContext = null) {
  const d = entry?.data;
  if (!d || typeof d !== 'object') return { ok: false, reason: 'diagnostic is not an object' };
  if (d.kind !== DIAGNOSTIC_KIND) return { ok: false, reason: `unexpected diagnostic kind '${d.kind}'` };
  if (d.mode !== expectedMode) return { ok: false, reason: `diagnostic mode '${d.mode}' != expected '${expectedMode}'` };

  const allowedModeMetrics = DIAGNOSTIC_MODE_METRICS[expectedMode];
  if (!Array.isArray(d.coversMetrics) || d.coversMetrics.length === 0 || !d.coversMetrics.every(m => allowedModeMetrics.includes(m))) {
    return { ok: false, reason: 'diagnostic coversMetrics invalid for mode' };
  }

  // Mandatory build/package hashes in diagnostic
  if (!d.buildHashes || typeof d.buildHashes !== 'object') return { ok: false, reason: 'diagnostic missing buildHashes' };
  if (!isSha256Hex(d.buildHashes.wasmSha256) || !isSha256Hex(d.buildHashes.pckSha256)) {
    return { ok: false, reason: 'diagnostic missing valid wasmSha256/pckSha256' };
  }
  const diagWasmSha = d.buildHashes.wasmSha256.toLowerCase();
  const diagPckSha = d.buildHashes.pckSha256.toLowerCase();
  const diagGodotJsSha = isSha256Hex(d.buildHashes.godotJsSha256) ? d.buildHashes.godotJsSha256.toLowerCase() : null;
  const diagPkgFp = isSha256Hex(d.buildHashes.packageFingerprint) ? d.buildHashes.packageFingerprint.toLowerCase() : null;
  const diagPayloadFp = isSha256Hex(d.buildHashes.runtimePayloadFingerprint) ? d.buildHashes.runtimePayloadFingerprint.toLowerCase() : null;

  let expectedWasmSha = null;
  let expectedPckSha = null;
  let expectedGodotJsSha = null;
  let expectedPackageFingerprint = null;
  let expectedRuntimePayloadFingerprint = null;

  if (expectedMode === 'desktop-web') {
    const summaryWasmArt = Array.isArray(summaryRecord?.artifacts)
      ? summaryRecord.artifacts.find(a => a && a.name === 'godot.wasm' && isSha256Hex(a.sha256))
      : null;
    const summaryPckArt = Array.isArray(summaryRecord?.artifacts)
      ? summaryRecord.artifacts.find(a => a && a.name === 'godot.pck' && isSha256Hex(a.sha256))
      : null;
    const summaryJsArt = Array.isArray(summaryRecord?.artifacts)
      ? summaryRecord.artifacts.find(a => a && a.name === 'godot.js' && isSha256Hex(a.sha256))
      : null;
    expectedWasmSha = summaryWasmArt ? summaryWasmArt.sha256.toLowerCase() : (bindingContext?.wasmSha256 || null);
    expectedPckSha = summaryPckArt ? summaryPckArt.sha256.toLowerCase() : (bindingContext?.pckSha256 || null);
    expectedGodotJsSha = summaryJsArt ? summaryJsArt.sha256.toLowerCase() : (bindingContext?.godotJsSha256 || null);
    if (!expectedWasmSha) return { ok: false, reason: 'summary missing godot.wasm hash' };
  } else if (expectedMode === 'worker-main-page') {
    const pv = summaryRecord?.packageVerification;
    if (!pv || typeof pv !== 'object' || !isSha256Hex(pv.packageFingerprint)) {
      return { ok: false, reason: 'worker summary missing packageVerification.packageFingerprint' };
    }
    expectedPackageFingerprint = pv.packageFingerprint.toLowerCase();
    if (isSha256Hex(pv.wasmDecompressedSha256)) expectedWasmSha = pv.wasmDecompressedSha256.toLowerCase();
    else if (bindingContext?.wasmSha256) expectedWasmSha = bindingContext.wasmSha256;
    if (isSha256Hex(pv.pckSha256)) expectedPckSha = pv.pckSha256.toLowerCase();
    else if (bindingContext?.pckSha256) expectedPckSha = bindingContext.pckSha256;
    if (isSha256Hex(pv.runtimePayloadFingerprint)) expectedRuntimePayloadFingerprint = pv.runtimePayloadFingerprint.toLowerCase();
    else if (bindingContext?.runtimePayloadFingerprint) expectedRuntimePayloadFingerprint = bindingContext.runtimePayloadFingerprint;
  }

  if (expectedWasmSha && diagWasmSha !== expectedWasmSha) return { ok: false, reason: 'diagnostic wasmSha256 mismatch' };
  if (expectedPckSha && diagPckSha !== expectedPckSha) return { ok: false, reason: 'diagnostic pckSha256 mismatch' };
  if (expectedGodotJsSha && diagGodotJsSha && diagGodotJsSha !== expectedGodotJsSha) {
    return { ok: false, reason: 'diagnostic godotJsSha256 mismatch' };
  }
  let boundBuildId = `wasm:${diagWasmSha}`;
  if (expectedMode === 'worker-main-page') {
    if (!diagPkgFp || diagPkgFp !== expectedPackageFingerprint) {
      return { ok: false, reason: 'diagnostic packageFingerprint mismatch' };
    }
    if (expectedRuntimePayloadFingerprint && diagPayloadFp && diagPayloadFp !== expectedRuntimePayloadFingerprint) {
      return { ok: false, reason: 'diagnostic runtimePayloadFingerprint mismatch' };
    }
    boundBuildId = `packageFingerprint:${diagPkgFp}`;
  }

  // Strict same-batch linkedFormalRun validation:
  // In strict mode (--require-evidence-binding), linkedFormalRun MUST be present with ALL 4 exact matching fields!
  if (bindingContext && bindingContext.strictActive) {
    const lfr = d.linkedFormalRun;
    if (!lfr || typeof lfr !== 'object') {
      return { ok: false, reason: 'diagnostic missing required linkedFormalRun for strict mode' };
    }
    if (typeof lfr.evidenceRunId !== 'string' || lfr.evidenceRunId !== bindingContext.evidenceRunId) {
      return { ok: false, reason: `diagnostic linkedFormalRun.evidenceRunId ('${lfr.evidenceRunId}') != '${bindingContext.evidenceRunId}'` };
    }
    if (typeof lfr.batchId !== 'string' || lfr.batchId !== bindingContext.batchId) {
      return { ok: false, reason: `diagnostic linkedFormalRun.batchId ('${lfr.batchId}') != '${bindingContext.batchId}'` };
    }
    if (typeof lfr.hostBootId !== 'string' || lfr.hostBootId !== bindingContext.hostBootId) {
      return { ok: false, reason: `diagnostic linkedFormalRun.hostBootId ('${lfr.hostBootId}') != '${bindingContext.hostBootId}'` };
    }
    if (!isSha256Hex(lfr.summaryNdjsonSha256) || lfr.summaryNdjsonSha256.toLowerCase() !== String(bindingContext.ndjsonSha256).toLowerCase()) {
      return { ok: false, reason: `diagnostic linkedFormalRun.summaryNdjsonSha256 mismatch` };
    }
  } else if (d.linkedFormalRun && typeof d.linkedFormalRun === 'object' && bindingContext) {
    const lfr = d.linkedFormalRun;
    if (lfr.evidenceRunId && bindingContext.evidenceRunId && lfr.evidenceRunId !== bindingContext.evidenceRunId) {
      return { ok: false, reason: 'diagnostic linkedFormalRun.evidenceRunId mismatch' };
    }
    if (lfr.batchId && bindingContext.batchId && lfr.batchId !== bindingContext.batchId) {
      return { ok: false, reason: 'diagnostic linkedFormalRun.batchId mismatch' };
    }
    if (lfr.hostBootId && bindingContext.hostBootId && lfr.hostBootId !== bindingContext.hostBootId) {
      return { ok: false, reason: 'diagnostic linkedFormalRun.hostBootId mismatch' };
    }
    if (lfr.summaryNdjsonSha256 && bindingContext.ndjsonSha256
        && String(lfr.summaryNdjsonSha256).toLowerCase() !== String(bindingContext.ndjsonSha256).toLowerCase()) {
      return { ok: false, reason: 'diagnostic linkedFormalRun.summaryNdjsonSha256 mismatch' };
    }
  }

  // Recompute per-round slope convergence directly from observed checkpoint rounds (evaluating JS heap AND sbrk independently!)
  const recomputed = evaluateDiagnosticCheckpoints(expectedMode, d.checkpoints, {
    roundsConfigured: Number.isInteger(d.roundsConfigured) ? d.roundsConfigured : null,
    requireObservedRound: Boolean(bindingContext && bindingContext.strictActive),
  });
  if (!recomputed.valid) return { ok: false, reason: `invalid diagnostic checkpoints: ${recomputed.reason}` };
  if (d.boundedOrConverging !== true || recomputed.boundedOrConverging !== true) {
    return { ok: false, reason: `diagnostic did not converge (${recomputed.classification}: ${recomputed.decisionBasis})` };
  }
  if (!recomputed.jsHeapEvaluation.boundedOrConverging || !recomputed.sbrkEvaluation.boundedOrConverging) {
    return { ok: false, reason: `independent JS heap or sbrk convergence failed (${recomputed.decisionBasis})` };
  }
  if (typeof d.deltaAfterGcFirstToLastMB === 'number' && Math.abs(d.deltaAfterGcFirstToLastMB - recomputed.deltaAfterGcFirstToLastMB) > 0.002) {
    return { ok: false, reason: 'diagnostic deltaAfterGcFirstToLastMB disagrees with checkpoints' };
  }
  if (typeof d.sbrkDeltaFirstToLastMB === 'number' && Math.abs(d.sbrkDeltaFirstToLastMB - recomputed.sbrkDeltaFirstToLastMB) > 0.002) {
    return { ok: false, reason: 'diagnostic sbrkDeltaFirstToLastMB disagrees with checkpoints' };
  }
  if (typeof d.afterGcRangeMB === 'number' && Math.abs(d.afterGcRangeMB - recomputed.afterGcRangeMB) > 0.002) {
    return { ok: false, reason: 'diagnostic afterGcRangeMB disagrees with checkpoints' };
  }
  if (typeof d.overallSlopeMBPerRound === 'number' && Math.abs(d.overallSlopeMBPerRound - recomputed.overallSlopeMBPerRound) > 0.00005) {
    return { ok: false, reason: 'diagnostic overallSlopeMBPerRound disagrees with observed-round checkpoints' };
  }
  if (typeof d.tailSlopeMBPerRound === 'number' && Math.abs(d.tailSlopeMBPerRound - recomputed.tailSlopeMBPerRound) > 0.00005) {
    return { ok: false, reason: 'diagnostic tailSlopeMBPerRound disagrees with observed-round checkpoints' };
  }
  if (typeof d.classification === 'string' && d.classification !== recomputed.classification) {
    return { ok: false, reason: `diagnostic classification ('${d.classification}') != recomputed ('${recomputed.classification}')` };
  }

  return { ok: true, d, boundBuildId, recomputed };
}

function findMatchingMemoryDiagnostic(loadedDiagnostics, metricName, trend, summaryRecord, environment, bindingContext = null) {
  const expectedMode = ENVIRONMENT_TO_DIAGNOSTIC_MODE[environment] || null;
  if (!expectedMode) return null;
  const allowedModeMetrics = DIAGNOSTIC_MODE_METRICS[expectedMode];
  if (!allowedModeMetrics || !allowedModeMetrics.includes(metricName)) return null;
  const verifierCap = VERIFIER_MAX_EXPLAINED_NET_MB[metricName];
  if (typeof verifierCap !== 'number' || !Number.isFinite(verifierCap) || verifierCap <= 0) return null;
  if (!summaryRecord || typeof summaryRecord !== 'object') return null;

  for (const entry of loadedDiagnostics) {
    const check = validateDiagnosticEntryForRun(entry, expectedMode, summaryRecord, bindingContext);
    if (!check.ok) continue;
    const { d, boundBuildId, recomputed } = check;
    if (!d.coversMetrics.includes(metricName)) continue;

    const declaredCap = d.maxExplainedNetMB && typeof d.maxExplainedNetMB === 'object'
      ? d.maxExplainedNetMB[metricName]
      : null;
    if (typeof declaredCap !== 'number' || !Number.isFinite(declaredCap) || declaredCap <= 0) continue;
    if (declaredCap > verifierCap) continue;
    const effectiveCap = Math.min(verifierCap, declaredCap);
    if (trend.lowWaterNetFirstToLast > effectiveCap) continue;

    return {
      accepted: true,
      path: entry.path,
      script: d.script || null,
      mode: d.mode,
      boundBuildId,
      linkedFormalRun: d.linkedFormalRun || null,
      verifierCapMB: verifierCap,
      declaredCapMB: declaredCap,
      maxExplainedNetMB: effectiveCap,
      recomputedConvergence: {
        checkpointCount: recomputed.checkpointCount,
        roundAxisSource: recomputed.roundAxisSource,
        sampleRounds: recomputed.sampleRounds,
        totalRoundSpan: recomputed.totalRoundSpan,
        deltaAfterGcFirstToLastMB: recomputed.deltaAfterGcFirstToLastMB,
        overallSlopeMBPerRound: recomputed.overallSlopeMBPerRound,
        afterGcRangeMB: recomputed.afterGcRangeMB,
        stepDeltasAfterGcMB: recomputed.stepDeltasAfterGcMB,
        segmentMetrics: recomputed.segmentMetrics,
        maxEarlierSlopeMBPerRound: recomputed.maxEarlierSlopeMBPerRound,
        tailSlopeMBPerRound: recomputed.tailSlopeMBPerRound,
        decelerationRatio: recomputed.decelerationRatio,
        sbrkDeltaFirstToLastMB: recomputed.sbrkDeltaFirstToLastMB,
        sbrkOverallSlopeMBPerRound: recomputed.sbrkOverallSlopeMBPerRound,
        sbrkTailSlopeMBPerRound: recomputed.sbrkTailSlopeMBPerRound,
        sbrkClassification: recomputed.sbrkClassification,
        sbrkSegmentMetrics: recomputed.sbrkSegmentMetrics,
        objectsFlat: recomputed.objectsFlat,
        cacheFlat: recomputed.cacheFlat,
        classification: recomputed.classification,
        decisionBasis: recomputed.decisionBasis,
        boundedOrConverging: recomputed.boundedOrConverging,
      },
      conclusion: d.conclusion || null,
    };
  }
  return null;
}

function verifySceneSoakRun(ndjsonInput, options = {}) {
  const {
    label = 'scene-soak',
    environment = 'desktop-web-chrome',
    minRounds = 300,
    minSeconds = 600,
    summaryRecord = null,
    memoryDiagnostics = [],
    requireJsHeap = false,
    requirePostTouch = false,
    requirePostGc = true,
    requireDualScript = false,
    requireTailReconcile = false,
    requireEvidenceBinding = false,
    webDir = null,
    preflightRecord = null,
    rawCapturePath = null,
    maxLowWaterMemoryGrowthMB = 2.0,
    maxLowWaterResourceGrowth = 0,
    maxReclaimFrames = 60,
  } = options;
  const loadedDiagnostics = loadMemoryDiagnostics(memoryDiagnostics);

  const records = parseNdjsonRecords(ndjsonInput);
  const rawNdjsonInfo = computeRawNdjsonInfo(ndjsonInput);
  const rawNdjsonSha256 = rawNdjsonInfo.sha256;
  const rawNdjsonByteLength = rawNdjsonInfo.byteLength;
  const canonicalRecordsSha256 = computeCanonicalRecordsSha256(records);
  assert(records.length > 0, `${label}: NDJSON contains 0 records`);

  let runHeaderRec = null;
  let runHeaderIdx = -1;
  let configRec = null;
  let baselineRec = null;
  let finalRec = null;
  let summaryRec = null;
  let postGcRec = null;
  let configIdx = -1;
  let baselineIdx = -1;
  let finalIdx = -1;
  let summaryIdx = -1;
  let postGcIdx = -1;
  let lastRoundIdx = -1;
  let checkPassCount = 0;
  let checkFailLines = [];
  let postTouchPassSeen = false;
  let postTouchRec = null;
  let postTouchIdx = -1;
  let readyPostTouchRec = null;
  let readyPostTouchIdx = -1;
  let csharpTouchSeen = false;
  let hudTouchSeen = false;
  const touchRecordIndices = [];
  const heartbeats = [];
  const rounds = [];
  const bootIds = new Set();

  for (let idx = 0; idx < records.length; idx++) {
    const rec = records[idx];
    assert(rec && typeof rec === 'object' && typeof rec.type === 'string', `${label}: invalid NDJSON record at index ${idx}`);
    const t = rec.type;
    const p = rec.payload;
    if (p && typeof p === 'object' && typeof p.host_boot_id === 'string' && p.host_boot_id.length > 0) {
      bootIds.add(p.host_boot_id);
    }
    if (t === 'GODOTCSX_SOAK_RUN_HEADER') {
      assert(!runHeaderRec, `${label}: duplicate GODOTCSX_SOAK_RUN_HEADER`);
      runHeaderRec = rec;
      runHeaderIdx = idx;
    } else if (t === 'GODOTCSX_SOAK_CONFIG') {
      assert(!configRec, `${label}: duplicate GODOTCSX_SOAK_CONFIG (possible stitched/restarted host)`);
      configRec = rec;
      configIdx = idx;
    } else if (t === 'GODOTCSX_SOAK_BASELINE') {
      assert(!baselineRec, `${label}: duplicate GODOTCSX_SOAK_BASELINE (possible stitched/restarted host)`);
      baselineRec = rec;
      baselineIdx = idx;
    } else if (t === 'GODOTCSX_SOAK_HEARTBEAT') {
      heartbeats.push(rec);
    } else if (t === 'GODOTCSX_SOAK_ROUND') {
      rounds.push(rec);
      lastRoundIdx = idx;
    } else if (t === 'GODOTCSX_SOAK_FINAL') {
      assert(!finalRec, `${label}: duplicate GODOTCSX_SOAK_FINAL`);
      finalRec = rec;
      finalIdx = idx;
    } else if (t === 'GODOTCSX_SCENE_SOAK_SUMMARY') {
      assert(!summaryRec, `${label}: duplicate GODOTCSX_SCENE_SOAK_SUMMARY`);
      summaryRec = rec;
      summaryIdx = idx;
    } else if (t === 'GODOTCSX_SOAK_POST_GC') {
      assert(!postGcRec, `${label}: duplicate GODOTCSX_SOAK_POST_GC`);
      postGcRec = rec;
      postGcIdx = idx;
    } else if (t === 'GODOTCSX_CHECK_SCENE_SOAK') {
      const raw = String(rec.raw || '');
      if (raw.includes('=PASS')) checkPassCount++;
      else checkFailLines.push(raw);
    } else if (t === 'GODOTCSX_SOAK_READY_FOR_POST_TOUCH') {
      readyPostTouchRec = rec;
      readyPostTouchIdx = idx;
      touchRecordIndices.push({ type: t, idx });
    } else if (t === 'GODOTCSX_SOAK_POST_TOUCH') {
      if (String(rec.raw || '').includes('=PASS')) postTouchPassSeen = true;
      postTouchRec = rec;
      postTouchIdx = idx;
      touchRecordIndices.push({ type: t, idx });
    } else if (t === 'GODOTCSX_CSHARP_TOUCH') {
      csharpTouchSeen = true;
      touchRecordIndices.push({ type: t, idx });
    } else if (t === 'GODOTCSX_HUD_TOUCH_FEEDBACK') {
      hudTouchSeen = true;
      touchRecordIndices.push({ type: t, idx });
    }
  }

  assert.equal(checkFailLines.length, 0, `${label}: soak failure line present: ${checkFailLines.join('; ')}`);
  assert.equal(checkPassCount, 1, `${label}: expected exactly 1 GODOTCSX_CHECK_SCENE_SOAK=PASS, found ${checkPassCount}`);
  assert(configRec && configRec.payload, `${label}: missing GODOTCSX_SOAK_CONFIG`);
  assert(baselineRec && baselineRec.payload, `${label}: missing GODOTCSX_SOAK_BASELINE`);
  assert(finalRec && finalRec.payload, `${label}: missing GODOTCSX_SOAK_FINAL`);
  assert(summaryRec && summaryRec.payload, `${label}: missing GODOTCSX_SCENE_SOAK_SUMMARY`);
  assert.equal(bootIds.size, 1, `${label}: expected exactly 1 continuous host_boot_id across all records, found ${bootIds.size} (${[...bootIds].join(', ')})`);
  const hostBootId = [...bootIds][0];

  // Strict NDJSON event ordering: CONFIG < BASELINE < lastRound < FINAL < SUMMARY (< POST_GC)
  assert(configIdx < baselineIdx, `${label}: GODOTCSX_SOAK_BASELINE appeared before GODOTCSX_SOAK_CONFIG`);
  assert(baselineIdx < lastRoundIdx, `${label}: rounds did not follow GODOTCSX_SOAK_BASELINE`);
  assert(lastRoundIdx < finalIdx, `${label}: GODOTCSX_SOAK_FINAL appeared before final round`);
  assert(finalIdx < summaryIdx, `${label}: GODOTCSX_SCENE_SOAK_SUMMARY appeared before GODOTCSX_SOAK_FINAL`);
  if (postGcRec) {
    assert(postGcIdx > summaryIdx, `${label}: GODOTCSX_SOAK_POST_GC appeared before GODOTCSX_SCENE_SOAK_SUMMARY (forced GC must occur strictly AFTER timing ends)`);
  }

  const isChromeEnv = environment === 'desktop-web-chrome' || environment === 'chrome-dedicated-worker-minigame';

  if (summaryRecord && typeof summaryRecord === 'object') {
    assert(!summaryRecord.stallDetected, `${label}: external summary recorded stallDetected=true`);
    assert(!summaryRecord.soakFailLine, `${label}: external summary recorded soakFailLine=${summaryRecord.soakFailLine}`);
    assert.equal((summaryRecord.fatalEvents || []).length, 0, `${label}: fatalEvents non-empty`);
    assert.equal((summaryRecord.failedRequests || []).length, 0, `${label}: failedRequests non-empty`);
    if (minSeconds >= 30) {
      assertFiniteNum(summaryRecord.wallDurationSec, `${label}: summaryRecord missing required wallDurationSec for timed soak`);
      assert(
        summaryRecord.wallDurationSec >= minSeconds * 0.85,
        `${label}: wallDurationSec (${summaryRecord.wallDurationSec}s) is far below claimed minSeconds (${minSeconds}s) — possible forged elapsed_sec`
      );
    } else if (typeof summaryRecord.wallDurationSec === 'number' && minSeconds > 0) {
      assert(
        summaryRecord.wallDurationSec >= minSeconds * 0.85,
        `${label}: wallDurationSec (${summaryRecord.wallDurationSec}s) is far below claimed minSeconds (${minSeconds}s)`
      );
    }
    if (typeof summaryRecord.heartbeatCount === 'number') {
      assert.equal(summaryRecord.heartbeatCount, heartbeats.length, `${label}: summaryRecord.heartbeatCount (${summaryRecord.heartbeatCount}) != NDJSON heartbeats (${heartbeats.length})`);
    }
    if (typeof summaryRecord.roundCount === 'number') {
      assert.equal(summaryRecord.roundCount, rounds.length, `${label}: summaryRecord.roundCount (${summaryRecord.roundCount}) != NDJSON rounds (${rounds.length})`);
    }
    // Cross-batch identity coherence check (catches swapping summary/diagnostic from another batch even on legacy 016 records!)
    if (summaryRecord.environment) {
      assert.equal(summaryRecord.environment, environment, `${label}: summaryRecord.environment ('${summaryRecord.environment}') != expected '${environment}'`);
    }
    if (summaryRecord.soakConfig && typeof summaryRecord.soakConfig.host_boot_id === 'string') {
      assert.equal(
        summaryRecord.soakConfig.host_boot_id,
        hostBootId,
        `${label}: cross-batch mismatch — summaryRecord.soakConfig.host_boot_id ('${summaryRecord.soakConfig.host_boot_id}') != NDJSON host_boot_id ('${hostBootId}')`
      );
    }
    if (summaryRecord.soakBaseline && typeof summaryRecord.soakBaseline.host_boot_id === 'string') {
      assert.equal(
        summaryRecord.soakBaseline.host_boot_id,
        hostBootId,
        `${label}: cross-batch mismatch — summaryRecord.soakBaseline.host_boot_id ('${summaryRecord.soakBaseline.host_boot_id}') != NDJSON host_boot_id ('${hostBootId}')`
      );
    }
    if (summaryRecord.soakFinal && typeof summaryRecord.soakFinal === 'object') {
      assertFiniteNum(summaryRecord.soakFinal.managed_heap_bytes, `${label}: summaryRecord.soakFinal missing managed_heap_bytes`);
      assertFiniteNum(summaryRecord.soakFinal.managed_heap_mb, `${label}: summaryRecord.soakFinal missing managed_heap_mb`);
      if (typeof summaryRecord.soakFinal.host_boot_id === 'string') {
        assert.equal(
          summaryRecord.soakFinal.host_boot_id,
          hostBootId,
          `${label}: cross-batch mismatch — summaryRecord.soakFinal.host_boot_id ('${summaryRecord.soakFinal.host_boot_id}') != NDJSON host_boot_id ('${hostBootId}')`
        );
      }
      if (typeof summaryRecord.soakFinal.main_loop_frame === 'number') {
        assert.equal(
          summaryRecord.soakFinal.main_loop_frame,
          finalRec.payload.main_loop_frame,
          `${label}: cross-batch mismatch — summaryRecord.soakFinal.main_loop_frame (${summaryRecord.soakFinal.main_loop_frame}) != NDJSON final frame (${finalRec.payload.main_loop_frame})`
        );
      }
    }
    if (summaryRecord.soakSummary && typeof summaryRecord.soakSummary === 'object') {
      if (typeof summaryRecord.soakSummary.host_boot_id === 'string') {
        assert.equal(
          summaryRecord.soakSummary.host_boot_id,
          hostBootId,
          `${label}: cross-batch mismatch — summaryRecord.soakSummary.host_boot_id != NDJSON host_boot_id`
        );
      }
      if (typeof summaryRecord.soakSummary.elapsed_sec === 'number') {
        assert(
          Math.abs(summaryRecord.soakSummary.elapsed_sec - summaryRec.payload.elapsed_sec) <= 0.005,
          `${label}: cross-batch mismatch — summaryRecord.soakSummary.elapsed_sec (${summaryRecord.soakSummary.elapsed_sec}) != NDJSON summary elapsed_sec (${summaryRec.payload.elapsed_sec})`
        );
      }
    }
  }

  // STAGE1-017 full stream integrity & same-batch binding verification (mandatory with --require-evidence-binding; explicitly flags legacy missing fields otherwise).
  let evidenceBindingStatus = null;
  let bindingContext = { strictActive: false, hostBootId };
  const hasStreamBinding = Boolean(runHeaderRec && summaryRecord && summaryRecord.evidenceBinding);
  if (requireEvidenceBinding || hasStreamBinding) {
    assert(runHeaderRec && runHeaderRec.payload, `${label}: missing required GODOTCSX_SOAK_RUN_HEADER record for strict same-batch evidence binding`);
    assert.equal(runHeaderIdx, 0, `${label}: GODOTCSX_SOAK_RUN_HEADER must be the first record (seq 0), found at index ${runHeaderIdx}`);
    assert(summaryRecord && summaryRecord.evidenceBinding && typeof summaryRecord.evidenceBinding === 'object', `${label}: summaryRecord missing required evidenceBinding block`);

    const hdr = runHeaderRec.payload;
    const eb = summaryRecord.evidenceBinding;
    assert(hdr.schema >= 3 && eb.schema >= 3, `${label}: evidence binding requires schema >= 3`);
    assert(typeof hdr.evidenceRunId === 'string' && hdr.evidenceRunId.length >= 8, `${label}: invalid header evidenceRunId`);
    assert.equal(eb.evidenceRunId, hdr.evidenceRunId, `${label}: cross-batch mismatch — summary evidenceRunId ('${eb.evidenceRunId}') != NDJSON header evidenceRunId ('${hdr.evidenceRunId}')`);
    assert(typeof hdr.batchId === 'string' && hdr.batchId.length > 0, `${label}: missing header batchId`);
    assert.equal(eb.batchId, hdr.batchId, `${label}: cross-batch mismatch — summary batchId ('${eb.batchId}') != NDJSON header batchId ('${hdr.batchId}')`);
    assert.equal(hdr.environment, environment, `${label}: header environment ('${hdr.environment}') != expected '${environment}'`);
    assert.equal(eb.environment, environment, `${label}: summary evidenceBinding.environment ('${eb.environment}') != expected '${environment}'`);
    assert.equal(eb.hostBootId, hostBootId, `${label}: summary evidenceBinding.hostBootId ('${eb.hostBootId}') != NDJSON host_boot_id ('${hostBootId}')`);
    if (hdr.hostBootId !== undefined && hdr.hostBootId !== null) {
      assert.equal(hdr.hostBootId, hostBootId, `${label}: header hostBootId ('${hdr.hostBootId}') != NDJSON host_boot_id ('${hostBootId}')`);
    }

    // Cross-check buildIdentity / packageFingerprint / artifacts / on-disk build & preflight!
    assert(hdr.buildIdentity && typeof hdr.buildIdentity === 'object', `${label}: header missing buildIdentity`);
    assert(eb.buildIdentity && typeof eb.buildIdentity === 'object', `${label}: summary evidenceBinding missing buildIdentity`);
    assert(isSha256Hex(hdr.buildIdentity.wasmSha256) && isSha256Hex(eb.buildIdentity.wasmSha256), `${label}: evidenceBinding missing valid wasmSha256`);
    const boundWasmSha = hdr.buildIdentity.wasmSha256.toLowerCase();
    assert.equal(boundWasmSha, eb.buildIdentity.wasmSha256.toLowerCase(), `${label}: header wasmSha256 != summary wasmSha256`);
    assert(isSha256Hex(hdr.buildIdentity.pckSha256) && isSha256Hex(eb.buildIdentity.pckSha256), `${label}: evidenceBinding missing valid pckSha256`);
    const boundPckSha = hdr.buildIdentity.pckSha256.toLowerCase();
    assert.equal(boundPckSha, eb.buildIdentity.pckSha256.toLowerCase(), `${label}: header pckSha256 != summary pckSha256`);

    let boundGodotJsSha = null;
    let boundPackageFp = null;
    let boundRuntimePayloadFp = null;
    let rawCaptureVerified = null;

    if (environment === 'desktop-web-chrome') {
      assert(Array.isArray(summaryRecord.artifacts), `${label}: desktop summaryRecord missing artifacts array for cross-check`);
      const artWasm = summaryRecord.artifacts.find(a => a && a.name === 'godot.wasm');
      const artPck = summaryRecord.artifacts.find(a => a && a.name === 'godot.pck');
      const artJs = summaryRecord.artifacts.find(a => a && a.name === 'godot.js');
      assert(artWasm && isSha256Hex(artWasm.sha256), `${label}: desktop summaryRecord.artifacts missing valid godot.wasm sha256`);
      assert(artPck && isSha256Hex(artPck.sha256), `${label}: desktop summaryRecord.artifacts missing valid godot.pck sha256`);
      assert.equal(boundWasmSha, artWasm.sha256.toLowerCase(), `${label}: buildIdentity.wasmSha256 != summaryRecord.artifacts[godot.wasm].sha256`);
      assert.equal(boundPckSha, artPck.sha256.toLowerCase(), `${label}: buildIdentity.pckSha256 != summaryRecord.artifacts[godot.pck].sha256`);

      if (artJs || hdr.buildIdentity.godotJsSha256 || eb.buildIdentity.godotJsSha256) {
        assert(artJs && isSha256Hex(artJs.sha256), `${label}: desktop summaryRecord.artifacts[godot.js] missing valid sha256`);
        assert(isSha256Hex(hdr.buildIdentity.godotJsSha256), `${label}: desktop header buildIdentity missing valid godotJsSha256`);
        assert(isSha256Hex(eb.buildIdentity.godotJsSha256), `${label}: desktop summary evidenceBinding.buildIdentity missing valid godotJsSha256`);
        boundGodotJsSha = artJs.sha256.toLowerCase();
        assert.equal(hdr.buildIdentity.godotJsSha256.toLowerCase(), boundGodotJsSha, `${label}: header godotJsSha256 != artifacts[godot.js].sha256`);
        assert.equal(eb.buildIdentity.godotJsSha256.toLowerCase(), boundGodotJsSha, `${label}: summary evidenceBinding godotJsSha256 != artifacts[godot.js].sha256`);
      }
      if (webDir) {
        const diskWasm = sha256FileIfExists(path.join(webDir, 'godot.wasm'));
        const diskPck = sha256FileIfExists(path.join(webDir, 'godot.pck'));
        const diskJs = sha256FileIfExists(path.join(webDir, 'godot.js'));
        assert(diskWasm && diskWasm === boundWasmSha, `${label}: bound wasmSha256 disagrees with on-disk --web-dir godot.wasm`);
        assert(diskPck && diskPck === boundPckSha, `${label}: bound pckSha256 disagrees with on-disk --web-dir godot.pck`);
        if (diskJs && boundGodotJsSha) {
          assert.equal(diskJs, boundGodotJsSha, `${label}: bound godotJsSha256 disagrees with on-disk --web-dir godot.js`);
        }
      }
    } else if (environment === 'chrome-dedicated-worker-minigame' || environment === 'wechat-devtools') {
      assert(isSha256Hex(hdr.buildIdentity.packageFingerprint), `${label}: header missing valid packageFingerprint`);
      assert(isSha256Hex(eb.buildIdentity.packageFingerprint), `${label}: summary evidenceBinding missing valid packageFingerprint`);
      boundPackageFp = hdr.buildIdentity.packageFingerprint.toLowerCase();
      assert.equal(boundPackageFp, eb.buildIdentity.packageFingerprint.toLowerCase(), `${label}: NDJSON packageFingerprint != summary packageFingerprint`);

      const pv = summaryRecord.packageVerification;
      assert(pv && typeof pv === 'object', `${label}: summaryRecord missing packageVerification for cross-check`);
      assert(isSha256Hex(pv.packageFingerprint), `${label}: summaryRecord.packageVerification missing valid packageFingerprint`);
      assert.equal(boundPackageFp, pv.packageFingerprint.toLowerCase(), `${label}: bound packageFingerprint != packageVerification.packageFingerprint`);
      if (pv.wasmDecompressedSha256 !== undefined) {
        assert(isSha256Hex(pv.wasmDecompressedSha256), `${label}: invalid packageVerification.wasmDecompressedSha256`);
        assert.equal(boundWasmSha, pv.wasmDecompressedSha256.toLowerCase(), `${label}: bound wasmSha256 != packageVerification.wasmDecompressedSha256`);
      }
      if (pv.pckSha256 !== undefined) {
        assert(isSha256Hex(pv.pckSha256), `${label}: invalid packageVerification.pckSha256`);
        assert.equal(boundPckSha, pv.pckSha256.toLowerCase(), `${label}: bound pckSha256 != packageVerification.pckSha256`);
      }
      if (hdr.buildIdentity.runtimePayloadFingerprint || eb.buildIdentity.runtimePayloadFingerprint || pv.runtimePayloadFingerprint) {
        assert(isSha256Hex(hdr.buildIdentity.runtimePayloadFingerprint), `${label}: header missing valid runtimePayloadFingerprint`);
        assert(isSha256Hex(eb.buildIdentity.runtimePayloadFingerprint), `${label}: summary evidenceBinding missing valid runtimePayloadFingerprint`);
        assert(isSha256Hex(pv.runtimePayloadFingerprint), `${label}: packageVerification missing valid runtimePayloadFingerprint`);
        boundRuntimePayloadFp = hdr.buildIdentity.runtimePayloadFingerprint.toLowerCase();
        assert.equal(boundRuntimePayloadFp, eb.buildIdentity.runtimePayloadFingerprint.toLowerCase(), `${label}: header runtimePayloadFingerprint != summary evidenceBinding.runtimePayloadFingerprint`);
        assert.equal(boundRuntimePayloadFp, pv.runtimePayloadFingerprint.toLowerCase(), `${label}: bound runtimePayloadFingerprint != packageVerification.runtimePayloadFingerprint`);
      }
      if (preflightRecord) {
        assert(isSha256Hex(preflightRecord.packageFingerprint), `${label}: --preflight missing valid packageFingerprint`);
        assert.equal(boundPackageFp, preflightRecord.packageFingerprint.toLowerCase(), `${label}: bound packageFingerprint != --preflight packageFingerprint`);
        if (isSha256Hex(preflightRecord.runtimePayloadFingerprint)) {
          assert(boundRuntimePayloadFp && boundRuntimePayloadFp === preflightRecord.runtimePayloadFingerprint.toLowerCase(), `${label}: bound runtimePayloadFingerprint != --preflight runtimePayloadFingerprint`);
        }
        if (isSha256Hex(preflightRecord.hashes?.wasmDecompressedSha256)) {
          assert.equal(boundWasmSha, preflightRecord.hashes.wasmDecompressedSha256.toLowerCase(), `${label}: bound wasmSha256 != --preflight wasmDecompressedSha256`);
        }
        if (isSha256Hex(preflightRecord.hashes?.pckSha256)) {
          assert.equal(boundPckSha, preflightRecord.hashes.pckSha256.toLowerCase(), `${label}: bound pckSha256 != --preflight pckSha256`);
        }
      }
    }

    // Per-record sequence continuity, duplicate detection, and evidenceRunId coherence across ENTIRE stream!
    const seenSeqs = new Set();
    for (let idx = 0; idx < records.length; idx++) {
      const r = records[idx];
      assert.equal(r.seq, idx, `${label}: NDJSON record sequence break/truncation/duplication at index ${idx} (got seq=${r.seq}, expected ${idx})`);
      assert(!seenSeqs.has(r.seq), `${label}: duplicate NDJSON seq ${r.seq}`);
      seenSeqs.add(r.seq);
      assert.equal(r.evidenceRunId, hdr.evidenceRunId, `${label}: record ${idx} evidenceRunId ('${r.evidenceRunId}') != stream evidenceRunId ('${hdr.evidenceRunId}') — spliced record detected`);
    }
    assert.equal(eb.ndjsonLineCount, records.length, `${label}: summary ndjsonLineCount (${eb.ndjsonLineCount}) != actual NDJSON record count (${records.length}) — truncated or appended stream`);
    assert.equal(eb.recordSequenceStart, 0, `${label}: summary recordSequenceStart (${eb.recordSequenceStart}) !== 0`);
    assert.equal(eb.recordSequenceEnd, records.length - 1, `${label}: summary recordSequenceEnd (${eb.recordSequenceEnd}) !== ${records.length - 1}`);
    assert(isSha256Hex(eb.canonicalRecordsSha256), `${label}: summary evidenceBinding missing valid canonicalRecordsSha256`);
    assert.equal(
      canonicalRecordsSha256.toLowerCase(),
      eb.canonicalRecordsSha256.toLowerCase(),
      `${label}: recomputed canonicalRecordsSha256 (${canonicalRecordsSha256}) != summary (${eb.canonicalRecordsSha256}) — middle record edited, truncated, or swapped`
    );
    assert(isSha256Hex(eb.ndjsonSha256), `${label}: summary evidenceBinding missing required ndjsonSha256`);
    if (rawNdjsonSha256) {
      assert.equal(
        rawNdjsonSha256.toLowerCase(),
        eb.ndjsonSha256.toLowerCase(),
        `${label}: recomputed raw ndjsonSha256 (${rawNdjsonSha256}) != summary (${eb.ndjsonSha256}) — file contents altered or swapped`
      );
    }
    if (typeof rawNdjsonByteLength === 'number') {
      assert(Number.isInteger(eb.ndjsonByteLength) && eb.ndjsonByteLength > 0, `${label}: summary evidenceBinding missing valid ndjsonByteLength`);
      assert.equal(eb.ndjsonByteLength, rawNdjsonByteLength, `${label}: summary ndjsonByteLength (${eb.ndjsonByteLength}) != actual NDJSON bytes (${rawNdjsonByteLength})`);
    }

    assert.equal(summaryRecord.passed, true, `${label}: summaryRecord.passed must be true in strict mode (got ${JSON.stringify(summaryRecord.passed)})`);
    if (Array.isArray(summaryRecord.fatalEvents)) {
      assert.equal(summaryRecord.fatalEvents.length, 0, `${label}: summaryRecord.fatalEvents is non-empty (${summaryRecord.fatalEvents.length})`);
    }
    if (Array.isArray(summaryRecord.failedRequests)) {
      assert.equal(summaryRecord.failedRequests.length, 0, `${label}: summaryRecord.failedRequests is non-empty (${summaryRecord.failedRequests.length})`);
    }

    // WeChat DevTools raw capture full recomputation & cross-verification:
    // Re-extract EVERY soak business event directly from raw capture records (strict JSON parsing),
    // and assert 1:1 equivalence of count, order, captureRecordIndex, raw text, type, wall/mono clocks,
    // parsed payload, capture health/completion status, and summary singletons.
    if (environment === 'wechat-devtools') {
      assert(typeof hdr.captureRunId === 'string' && hdr.captureRunId.length > 0, `${label}: DevTools header missing captureRunId`);
      assert.equal(eb.captureRunId, hdr.captureRunId, `${label}: DevTools summary captureRunId != header captureRunId`);
      assert(typeof hdr.captureFileName === 'string' && hdr.captureFileName.length > 0, `${label}: DevTools header missing captureFileName`);
      assert.equal(eb.captureFileName, hdr.captureFileName, `${label}: DevTools summary captureFileName != header captureFileName`);
      assert(isSha256Hex(eb.captureFileSha256), `${label}: DevTools summary missing valid captureFileSha256`);
      assert.equal(String(hdr.captureFileSha256 || '').toLowerCase(), eb.captureFileSha256.toLowerCase(), `${label}: DevTools header captureFileSha256 != summary captureFileSha256`);

      let capPath = rawCapturePath ? path.resolve(rawCapturePath) : null;
      if (!capPath && rawNdjsonInfo.filePath) {
        const ndjsonDir = fs.realpathSync.native(path.dirname(rawNdjsonInfo.filePath));
        const candidate = path.resolve(ndjsonDir, path.basename(eb.captureFileName));
        if (fs.existsSync(candidate)) {
          const realCand = fs.realpathSync.native(candidate);
          assert(realCand.toLowerCase().startsWith(ndjsonDir.toLowerCase() + path.sep), `${label}: DevTools raw capture escapes NDJSON directory`);
          capPath = realCand;
        }
      }
      assert(capPath && fs.existsSync(capPath), `${label}: DevTools raw capture file not found (${eb.captureFileName})`);
      const capText = fs.readFileSync(capPath, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
      const actualCapSha = crypto.createHash('sha256').update(capText, 'utf8').digest('hex');
      assert.equal(actualCapSha.toLowerCase(), eb.captureFileSha256.toLowerCase(), `${label}: DevTools raw capture sha256 mismatch`);
      const capObj = JSON.parse(capText);

      // Raw capture identity & completion/health assertions
      assert.equal(capObj.runId, eb.captureRunId, `${label}: DevTools raw capture runId != bound captureRunId`);
      assert.equal(String(capObj.sourcePackageFingerprint || '').toLowerCase(), boundPackageFp, `${label}: DevTools raw capture packageFingerprint mismatch`);
      if (boundRuntimePayloadFp && capObj.sourceRuntimePayloadFingerprint !== undefined && capObj.sourceRuntimePayloadFingerprint !== null) {
        assert.equal(String(capObj.sourceRuntimePayloadFingerprint).toLowerCase(), boundRuntimePayloadFp, `${label}: DevTools raw capture runtimePayloadFingerprint mismatch`);
      }
      assert.equal(String(capObj.wasmDecompressedSha256 || '').toLowerCase(), boundWasmSha, `${label}: DevTools raw capture wasmDecompressedSha256 mismatch`);
      assert.equal(String(capObj.pckSha256 || '').toLowerCase(), boundPckSha, `${label}: DevTools raw capture pckSha256 mismatch`);
      assert.equal(capObj.completionStatus, 'complete', `${label}: DevTools raw capture completionStatus must be 'complete' (got '${capObj.completionStatus}')`);
      assert(capObj.failureCategory === null || capObj.failureCategory === undefined, `${label}: DevTools raw capture has non-null failureCategory ('${capObj.failureCategory}')`);
      assert(capObj.timedOut !== true, `${label}: DevTools raw capture timedOut is true`);
      if (capObj.boundedCapture && typeof capObj.boundedCapture === 'object') {
        assert.equal(capObj.boundedCapture.integrityOk, true, `${label}: DevTools raw capture boundedCapture.integrityOk !== true`);
        assert.equal(capObj.boundedCapture.droppedCount ?? 0, 0, `${label}: DevTools raw capture dropped ${capObj.boundedCapture.droppedCount} records`);
      }
      if (capObj.payloadIntegrity && typeof capObj.payloadIntegrity === 'object') {
        assert.equal(capObj.payloadIntegrity.allNonEntryFilesIdentical, true, `${label}: DevTools raw capture payloadIntegrity.allNonEntryFilesIdentical !== true`);
        assert.equal(capObj.payloadIntegrity.entryWrapperVerified, true, `${label}: DevTools raw capture payloadIntegrity.entryWrapperVerified !== true`);
      }
      assert(Array.isArray(capObj.records), `${label}: DevTools raw capture missing records array`);

      // Recompute ALL relevant soak business events directly from raw capture (strict JSON parsing!)
      const recomputed = extractDevToolsSoakEvents(capObj.records, { strict: true });
      assert.equal(
        recomputed.fatalRecords.length,
        0,
        `${label}: DevTools raw capture contains ${recomputed.fatalRecords.length} fatal/error record(s): ${JSON.stringify(recomputed.fatalRecords[0])}`
      );
      assert.equal(recomputed.singletonCounts.GODOTCSX_SOAK_CONFIG, 1, `${label}: DevTools raw capture expected 1 GODOTCSX_SOAK_CONFIG, got ${recomputed.singletonCounts.GODOTCSX_SOAK_CONFIG}`);
      assert.equal(recomputed.singletonCounts.GODOTCSX_SOAK_BASELINE, 1, `${label}: DevTools raw capture expected 1 GODOTCSX_SOAK_BASELINE, got ${recomputed.singletonCounts.GODOTCSX_SOAK_BASELINE}`);
      assert.equal(recomputed.singletonCounts.GODOTCSX_SOAK_FINAL, 1, `${label}: DevTools raw capture expected 1 GODOTCSX_SOAK_FINAL, got ${recomputed.singletonCounts.GODOTCSX_SOAK_FINAL}`);
      assert.equal(recomputed.singletonCounts.GODOTCSX_SCENE_SOAK_SUMMARY, 1, `${label}: DevTools raw capture expected 1 GODOTCSX_SCENE_SOAK_SUMMARY, got ${recomputed.singletonCounts.GODOTCSX_SCENE_SOAK_SUMMARY}`);
      assert.equal(recomputed.singletonCounts.GODOTCSX_CHECK_SCENE_SOAK, 1, `${label}: DevTools raw capture expected 1 GODOTCSX_CHECK_SCENE_SOAK, got ${recomputed.singletonCounts.GODOTCSX_CHECK_SCENE_SOAK}`);

      const derivedRecords = records.slice(1);
      assert.equal(
        derivedRecords.length,
        recomputed.events.length,
        `${label}: DevTools derived NDJSON event count (${derivedRecords.length}) != recomputed raw capture business event count (${recomputed.events.length}) — omitted, duplicated, or extra raw soak record detected`
      );

      let prevCapIdx = -1;
      for (let i = 0; i < recomputed.events.length; i++) {
        const expected = recomputed.events[i];
        const actual = derivedRecords[i];
        const seqNum = i + 1;
        assert(
          Number.isInteger(actual.captureRecordIndex) && actual.captureRecordIndex > prevCapIdx && actual.captureRecordIndex < capObj.records.length,
          `${label}: DevTools record ${seqNum} invalid captureRecordIndex (${actual.captureRecordIndex})`
        );
        assert.equal(
          actual.captureRecordIndex,
          expected.captureRecordIndex,
          `${label}: DevTools record ${seqNum} captureRecordIndex (${actual.captureRecordIndex}) != recomputed index (${expected.captureRecordIndex})`
        );
        prevCapIdx = actual.captureRecordIndex;
        assert.equal(actual.raw, expected.raw, `${label}: DevTools record ${seqNum} text differs from raw capture[${expected.captureRecordIndex}]`);
        assert.equal(actual.type, expected.type, `${label}: DevTools record ${seqNum} derived type ('${actual.type}') != recomputed type ('${expected.type}') from raw capture[${expected.captureRecordIndex}]`);
        assert.equal(actual.t, expected.t, `${label}: DevTools record ${seqNum} wall timestamp t differs from raw capture[${expected.captureRecordIndex}]`);
        assert.equal(actual.tMono, expected.tMono, `${label}: DevTools record ${seqNum} monotonic timestamp tMono differs from raw capture[${expected.captureRecordIndex}]`);
        assert.deepStrictEqual(
          actual.payload,
          expected.payload,
          `${label}: DevTools record ${seqNum} (${expected.type}) derived payload disagrees with recomputed payload parsed from raw capture[${expected.captureRecordIndex}]`
        );
      }

      // Cross-verify summaryRecord singleton blocks against recomputed raw capture payloads
      for (const [sumKey, capVal] of [
        ['soakConfig', recomputed.singletons.soakConfig],
        ['soakBaseline', recomputed.singletons.soakBaseline],
        ['soakFinal', recomputed.singletons.soakFinal],
        ['soakSummary', recomputed.singletons.soakSummary],
        ['soakPostGc', recomputed.singletons.soakPostGc],
      ]) {
        if (capVal !== null || (summaryRecord[sumKey] !== undefined && summaryRecord[sumKey] !== null)) {
          assert.deepStrictEqual(
            summaryRecord[sumKey],
            capVal,
            `${label}: DevTools summaryRecord.${sumKey} disagrees with recomputed raw capture payload`
          );
        }
      }

      rawCaptureVerified = {
        captureRunId: eb.captureRunId,
        captureFileName: eb.captureFileName,
        captureFileSha256: actualCapSha,
        verifiedRecordCount: derivedRecords.length,
        recomputedEventCount: recomputed.events.length,
        recomputedFromRawCapture: true,
      };
    }

    bindingContext = {
      strictActive: true,
      evidenceRunId: hdr.evidenceRunId,
      batchId: hdr.batchId,
      hostBootId,
      ndjsonSha256: eb.ndjsonSha256.toLowerCase(),
      wasmSha256: boundWasmSha,
      pckSha256: boundPckSha,
      godotJsSha256: boundGodotJsSha,
      packageFingerprint: boundPackageFp,
      runtimePayloadFingerprint: boundRuntimePayloadFp,
    };

    // Unconditionally validate EVERY explicitly passed --memory-diagnostic in strict mode
    // so stale/unlinked/sbrk-linear diagnostics can NEVER slip by even when formal low-water dips!
    const expectedDiagMode = ENVIRONMENT_TO_DIAGNOSTIC_MODE[environment] || null;
    if (expectedDiagMode && loadedDiagnostics.length > 0) {
      for (const diagEntry of loadedDiagnostics) {
        const dCheck = validateDiagnosticEntryForRun(diagEntry, expectedDiagMode, summaryRecord, bindingContext);
        assert(dCheck.ok, `${label}: supplied --memory-diagnostic '${diagEntry.path}' failed strict validation: ${dCheck.reason}`);
      }
    }

    evidenceBindingStatus = {
      mode: 'strict_stream_bound',
      schema: eb.schema,
      evidenceRunId: hdr.evidenceRunId,
      batchId: hdr.batchId,
      ndjsonLineCount: records.length,
      ndjsonByteLength: eb.ndjsonByteLength,
      canonicalRecordsSha256,
      rawNdjsonSha256,
      rawCaptureVerified,
      cannotPassStrictStage1017Acceptance: false,
    };
  } else {
    const missingFields = [];
    if (!runHeaderRec) missingFields.push('GODOTCSX_SOAK_RUN_HEADER');
    if (!summaryRecord) missingFields.push('summaryRecord');
    else if (!summaryRecord.evidenceBinding) missingFields.push('summaryRecord.evidenceBinding');
    if (records.some(r => typeof r.seq !== 'number')) missingFields.push('record.seq');
    if (records.some(r => typeof r.evidenceRunId !== 'string')) missingFields.push('record.evidenceRunId');
    evidenceBindingStatus = {
      mode: 'legacy_read_only',
      missingFields,
      recomputedCanonicalRecordsSha256: canonicalRecordsSha256,
      recomputedRawNdjsonSha256: rawNdjsonSha256,
      cannotPassStrictStage1017Acceptance: true,
    };
  }

  const base = baselineRec.payload;
  const fin = finalRec.payload;
  const sum = summaryRec.payload;

  assert(rounds.length >= minRounds, `${label}: completed rounds (${rounds.length}) < required minRounds (${minRounds})`);
  assert.equal(sum.completed_rounds, rounds.length, `${label}: summary completed_rounds (${sum.completed_rounds}) != raw NDJSON round count (${rounds.length})`);
  assertFiniteNum(sum.elapsed_sec, `${label}: summary missing elapsed_sec`);
  assert(sum.elapsed_sec >= minSeconds, `${label}: elapsed_sec (${sum.elapsed_sec}s) < required minSeconds (${minSeconds}s)`);

  // Heartbeat presence, liveness, gap, and collector clock validation for timed soaks (minSeconds >= 30).
  let maxHeartbeatGapSec = 0;
  if (minSeconds >= 30) {
    const minExpectedHeartbeats = Math.max(1, Math.floor(minSeconds / 15));
    assert(
      heartbeats.length >= minExpectedHeartbeats,
      `${label}: insufficient GODOTCSX_SOAK_HEARTBEAT records (${heartbeats.length}, expected >= ${minExpectedHeartbeats} for ${minSeconds}s soak)`
    );
  }
  if (heartbeats.length > 0) {
    let prevHbElapsed = -0.001;
    let prevHbFrame = -1;
    let prevHbRounds = -1;
    let prevHbCdp = -Infinity;
    for (let h = 0; h < heartbeats.length; h++) {
      const hRec = heartbeats[h];
      const hp = hRec.payload;
      assert(hp && typeof hp === 'object', `${label}: heartbeat ${h} missing payload`);
      assert.equal(hp.host_boot_id, hostBootId, `${label}: heartbeat ${h} host_boot_id mismatch`);
      assertFiniteNum(hp.elapsed_sec, `${label}: heartbeat ${h} missing elapsed_sec`);
      assertNonNegInt(hp.main_loop_frame, `${label}: heartbeat ${h} invalid main_loop_frame`);
      assertNonNegInt(hp.completed_rounds, `${label}: heartbeat ${h} invalid completed_rounds`);
      assert(hp.elapsed_sec >= prevHbElapsed - 0.001, `${label}: heartbeat ${h} elapsed_sec regressed`);
      assert(hp.main_loop_frame >= prevHbFrame, `${label}: heartbeat ${h} main_loop_frame regressed`);
      assert(hp.completed_rounds >= prevHbRounds, `${label}: heartbeat ${h} completed_rounds regressed`);
      if (h > 0) {
        const dtHbElapsed = hp.elapsed_sec - prevHbElapsed;
        if (dtHbElapsed > maxHeartbeatGapSec) maxHeartbeatGapSec = dtHbElapsed;
        if (minSeconds >= 30) {
          assert(
            dtHbElapsed <= 30.0,
            `${label}: heartbeat gap between #${h - 1} and #${h} (${dtHbElapsed.toFixed(2)}s) exceeds 30.0s stall limit`
          );
        }
        if (isChromeEnv && typeof hRec.cdpTimestamp === 'number' && Number.isFinite(hRec.cdpTimestamp) && Number.isFinite(prevHbCdp)) {
          assert(hRec.cdpTimestamp >= prevHbCdp, `${label}: heartbeat ${h} cdpTimestamp regressed (${hRec.cdpTimestamp} < ${prevHbCdp})`);
          const dtHbCdpSec = (hRec.cdpTimestamp - prevHbCdp) / 1000;
          const hbTol = Math.max(1.5, Math.abs(dtHbElapsed) * 0.25);
          assert(
            Math.abs(dtHbCdpSec - dtHbElapsed) <= hbTol,
            `${label}: heartbeat ${h} cdpTimestamp delta (${dtHbCdpSec.toFixed(3)}s) disagrees with elapsed_sec delta (${dtHbElapsed.toFixed(3)}s, tol=${hbTol.toFixed(3)}s)`
          );
        }
      }
      prevHbElapsed = hp.elapsed_sec;
      prevHbFrame = hp.main_loop_frame;
      prevHbRounds = hp.completed_rounds;
      if (typeof hRec.cdpTimestamp === 'number' && Number.isFinite(hRec.cdpTimestamp)) {
        prevHbCdp = hRec.cdpTimestamp;
      }
    }
    if (heartbeats.length >= 2) {
      const firstHb = heartbeats[0].payload;
      const lastHb = heartbeats[heartbeats.length - 1].payload;
      assert(lastHb.elapsed_sec > firstHb.elapsed_sec, `${label}: heartbeats stuck at elapsed_sec=${firstHb.elapsed_sec}`);
      assert(lastHb.main_loop_frame > firstHb.main_loop_frame, `${label}: heartbeats stuck at main_loop_frame=${firstHb.main_loop_frame}`);
      assert(lastHb.completed_rounds > firstHb.completed_rounds, `${label}: heartbeats stuck at completed_rounds=${firstHb.completed_rounds}`);
    }
  }

  // Collector clock (cdpTimestamp) monotonicity across ALL timed records + alignment with elapsed_sec!
  const CLOCK_RECORD_TYPES = new Set([
    'GODOTCSX_SOAK_BASELINE',
    'GODOTCSX_SOAK_HEARTBEAT',
    'GODOTCSX_SOAK_ROUND',
    'GODOTCSX_SOAK_FINAL',
  ]);
  let maxRoundStepDiffSec = 0;
  let roundSpanDiffSec = 0;
  let firstRoundDiffSec = null;
  let roundToFinalTailDiffSec = null;
  let teardownTailMonoSec = null;
  let teardownTailWallSec = null;
  if (isChromeEnv) {
    let prevStreamCdp = -Infinity;
    let prevStreamType = null;
    for (let idx = 0; idx < records.length; idx++) {
      const rec = records[idx];
      if (!CLOCK_RECORD_TYPES.has(rec.type)) continue;
      if (minSeconds >= 30 || typeof rec.cdpTimestamp === 'number') {
        assertFiniteNum(rec.cdpTimestamp, `${label}: ${rec.type} at record ${idx} missing valid cdpTimestamp clock`);
        assert(
          rec.cdpTimestamp >= prevStreamCdp,
          `${label}: collector cdpTimestamp out of order at record ${idx} (${rec.type}: ${rec.cdpTimestamp} < previous ${prevStreamType}: ${prevStreamCdp})`
        );
        prevStreamCdp = rec.cdpTimestamp;
        prevStreamType = rec.type;
      }
    }
    if (rounds.length >= 2 && typeof rounds[0].cdpTimestamp === 'number') {
      for (let i = 1; i < rounds.length; i++) {
        const dtElapsed = rounds[i].payload.elapsed_sec - rounds[i - 1].payload.elapsed_sec;
        const dtCdpSec = (rounds[i].cdpTimestamp - rounds[i - 1].cdpTimestamp) / 1000;
        const stepDiff = Math.abs(dtCdpSec - dtElapsed);
        if (stepDiff > maxRoundStepDiffSec) maxRoundStepDiffSec = stepDiff;
        const stepTol = Math.max(1.5, Math.abs(dtElapsed) * 0.25);
        assert(
          stepDiff <= stepTol,
          `${label}: round ${i + 1} cdpTimestamp step (${dtCdpSec.toFixed(3)}s) disagrees with elapsed_sec step (${dtElapsed.toFixed(3)}s, diff=${stepDiff.toFixed(3)}s > tol=${stepTol.toFixed(3)}s)`
        );
      }
      const spanElapsed = rounds[rounds.length - 1].payload.elapsed_sec - rounds[0].payload.elapsed_sec;
      const spanCdpSec = (rounds[rounds.length - 1].cdpTimestamp - rounds[0].cdpTimestamp) / 1000;
      roundSpanDiffSec = Math.abs(spanCdpSec - spanElapsed);
      const spanTol = Math.max(3.0, spanElapsed * 0.05);
      assert(
        roundSpanDiffSec <= spanTol,
        `${label}: round cdpTimestamp span (${spanCdpSec.toFixed(3)}s) disagrees with elapsed_sec span (${spanElapsed.toFixed(3)}s, diff=${roundSpanDiffSec.toFixed(3)}s > tol=${spanTol.toFixed(3)}s)`
      );
    }
  } else if (environment === 'wechat-devtools') {
    const DEVTOOLS_CLOCK_TYPES = new Set([
      'GODOTCSX_SOAK_CONFIG',
      'GODOTCSX_SOAK_BASELINE',
      'GODOTCSX_SOAK_HEARTBEAT',
      'GODOTCSX_SOAK_ROUND',
      'GODOTCSX_SOAK_READY_FOR_POST_TOUCH',
      'GODOTCSX_CSHARP_TOUCH',
      'GODOTCSX_HUD_TOUCH_FEEDBACK',
      'GODOTCSX_SOAK_POST_TOUCH',
      'GODOTCSX_SOAK_FINAL',
      'GODOTCSX_SCENE_SOAK_SUMMARY',
      'GODOTCSX_SOAK_POST_GC',
      'GODOTCSX_CHECK_SCENE_SOAK',
    ]);
    let prevMono = -Infinity;
    let prevWall = -Infinity;
    let prevType = null;
    let lastClockRec = null;
    for (let idx = 0; idx < records.length; idx++) {
      const rec = records[idx];
      if (!DEVTOOLS_CLOCK_TYPES.has(rec.type)) continue;
      assertFiniteNum(rec.tMono, `${label}: ${rec.type} at record ${idx} missing valid tMono host clock`);
      assertFiniteNum(rec.t, `${label}: ${rec.type} at record ${idx} missing valid t wall clock`);
      assert(
        rec.tMono >= prevMono,
        `${label}: DevTools host tMono out of order at record ${idx} (${rec.type}: ${rec.tMono} < previous ${prevType}: ${prevMono})`
      );
      assert(
        rec.t >= prevWall,
        `${label}: DevTools wall clock t out of order at record ${idx} (${rec.type}: ${rec.t} < previous ${prevType}: ${prevWall})`
      );
      prevMono = rec.tMono;
      prevWall = rec.t;
      prevType = rec.type;
      lastClockRec = rec;
    }
    if (rounds.length >= 1) {
      // 1. First round (BASELINE -> Round 1) on BOTH tMono and wall t against Round 1 elapsed_sec!
      const r1Elapsed = rounds[0].payload.elapsed_sec;
      const r1MonoSec = (rounds[0].tMono - baselineRec.tMono) / 1000;
      const r1WallSec = (rounds[0].t - baselineRec.t) / 1000;
      const r1Tol = Math.max(0.10, Math.abs(r1Elapsed) * 0.25);
      const r1MonoDiff = Math.abs(r1MonoSec - r1Elapsed);
      const r1WallDiff = Math.abs(r1WallSec - r1Elapsed);
      firstRoundDiffSec = Math.max(r1MonoDiff, r1WallDiff);
      if (firstRoundDiffSec > maxRoundStepDiffSec) maxRoundStepDiffSec = firstRoundDiffSec;
      assert(
        r1MonoDiff <= r1Tol,
        `${label}: DevTools BASELINE->round 1 tMono step (${r1MonoSec.toFixed(3)}s) disagrees with round 1 elapsed_sec (${r1Elapsed.toFixed(3)}s, diff=${r1MonoDiff.toFixed(3)}s > tol=${r1Tol.toFixed(3)}s)`
      );
      assert(
        r1WallDiff <= r1Tol,
        `${label}: DevTools BASELINE->round 1 wall clock t step (${r1WallSec.toFixed(3)}s) disagrees with round 1 elapsed_sec (${r1Elapsed.toFixed(3)}s, diff=${r1WallDiff.toFixed(3)}s > tol=${r1Tol.toFixed(3)}s)`
      );
      const r1WallMonoTol = Math.max(0.10, Math.abs(r1MonoSec) * 0.20);
      assert(
        Math.abs(r1WallSec - r1MonoSec) <= r1WallMonoTol,
        `${label}: DevTools BASELINE->round 1 wall t (${r1WallSec.toFixed(3)}s) diverges from tMono (${r1MonoSec.toFixed(3)}s, tol=${r1WallMonoTol.toFixed(3)}s)`
      );
    }
    if (rounds.length >= 2) {
      // 2. Adjacent interior rounds (Round k-1 -> Round k) on BOTH tMono and wall t!
      for (let i = 1; i < rounds.length; i++) {
        const dtElapsed = rounds[i].payload.elapsed_sec - rounds[i - 1].payload.elapsed_sec;
        const dtMonoSec = (rounds[i].tMono - rounds[i - 1].tMono) / 1000;
        const dtWallSec = (rounds[i].t - rounds[i - 1].t) / 1000;
        const monoDiff = Math.abs(dtMonoSec - dtElapsed);
        const wallDiff = Math.abs(dtWallSec - dtElapsed);
        const stepDiff = Math.max(monoDiff, wallDiff);
        if (stepDiff > maxRoundStepDiffSec) maxRoundStepDiffSec = stepDiff;
        const stepTol = Math.max(0.10, Math.abs(dtElapsed) * 0.25);
        assert(
          monoDiff <= stepTol,
          `${label}: DevTools round ${i + 1} tMono step (${dtMonoSec.toFixed(3)}s) disagrees with elapsed_sec step (${dtElapsed.toFixed(3)}s, diff=${monoDiff.toFixed(3)}s > tol=${stepTol.toFixed(3)}s)`
        );
        assert(
          wallDiff <= stepTol,
          `${label}: DevTools round ${i + 1} wall clock t step (${dtWallSec.toFixed(3)}s) disagrees with elapsed_sec step (${dtElapsed.toFixed(3)}s, diff=${wallDiff.toFixed(3)}s > tol=${stepTol.toFixed(3)}s)`
        );
        const wallStepTol = Math.max(0.10, Math.abs(dtMonoSec) * 0.20);
        assert(
          Math.abs(dtWallSec - dtMonoSec) <= wallStepTol,
          `${label}: DevTools round ${i + 1} wall clock t step (${dtWallSec.toFixed(3)}s) disagrees with tMono step (${dtMonoSec.toFixed(3)}s, tol=${wallStepTol.toFixed(3)}s)`
        );
      }
      // 3. Round span (Round 1 -> Round N) on BOTH tMono and wall t!
      const spanElapsed = rounds[rounds.length - 1].payload.elapsed_sec - rounds[0].payload.elapsed_sec;
      const spanMonoSec = (rounds[rounds.length - 1].tMono - rounds[0].tMono) / 1000;
      const spanWallSec = (rounds[rounds.length - 1].t - rounds[0].t) / 1000;
      roundSpanDiffSec = Math.max(Math.abs(spanMonoSec - spanElapsed), Math.abs(spanWallSec - spanElapsed));
      const spanTol = Math.max(0.25, spanElapsed * 0.08);
      assert(
        Math.abs(spanMonoSec - spanElapsed) <= spanTol,
        `${label}: DevTools round tMono span (${spanMonoSec.toFixed(3)}s) disagrees with elapsed_sec span (${spanElapsed.toFixed(3)}s, diff=${Math.abs(spanMonoSec - spanElapsed).toFixed(3)}s > tol=${spanTol.toFixed(3)}s)`
      );
      assert(
        Math.abs(spanWallSec - spanElapsed) <= spanTol,
        `${label}: DevTools round wall t span (${spanWallSec.toFixed(3)}s) disagrees with elapsed_sec span (${spanElapsed.toFixed(3)}s, diff=${Math.abs(spanWallSec - spanElapsed).toFixed(3)}s > tol=${spanTol.toFixed(3)}s)`
      );
      const wallSpanTol = Math.max(0.25, spanMonoSec * 0.08);
      assert(
        Math.abs(spanWallSec - spanMonoSec) <= wallSpanTol,
        `${label}: DevTools wall clock t span (${spanWallSec.toFixed(3)}s) disagrees with tMono span (${spanMonoSec.toFixed(3)}s, tol=${wallSpanTol.toFixed(3)}s)`
      );
    }
    if (rounds.length >= 1) {
      // 4. Last round -> post-touch -> FINAL against (SUMMARY.elapsed_sec - lastRound.elapsed_sec) on BOTH tMono and wall t!
      const lastRound = rounds[rounds.length - 1];
      const gameTailElapsed = sum.elapsed_sec - lastRound.payload.elapsed_sec;
      const tailMonoSec = (finalRec.tMono - lastRound.tMono) / 1000;
      const tailWallSec = (finalRec.t - lastRound.t) / 1000;
      const tailTol = Math.max(0.15, Math.abs(gameTailElapsed) * 0.30);
      roundToFinalTailDiffSec = Math.max(Math.abs(tailMonoSec - gameTailElapsed), Math.abs(tailWallSec - gameTailElapsed));
      assert(
        Math.abs(tailMonoSec - gameTailElapsed) <= tailTol,
        `${label}: DevTools round ${rounds.length}->FINAL tMono segment (${tailMonoSec.toFixed(3)}s) disagrees with game tail elapsed (${gameTailElapsed.toFixed(3)}s, diff=${Math.abs(tailMonoSec - gameTailElapsed).toFixed(3)}s > tol=${tailTol.toFixed(3)}s)`
      );
      assert(
        Math.abs(tailWallSec - gameTailElapsed) <= tailTol,
        `${label}: DevTools round ${rounds.length}->FINAL wall t segment (${tailWallSec.toFixed(3)}s) disagrees with game tail elapsed (${gameTailElapsed.toFixed(3)}s, diff=${Math.abs(tailWallSec - gameTailElapsed).toFixed(3)}s > tol=${tailTol.toFixed(3)}s)`
      );
      // 5. Full game run (BASELINE -> FINAL) against SUMMARY.elapsed_sec on BOTH tMono and wall t!
      const baseToFinalMonoSec = (finalRec.tMono - baselineRec.tMono) / 1000;
      const baseToFinalWallSec = (finalRec.t - baselineRec.t) / 1000;
      const fullRunTol = Math.max(0.25, sum.elapsed_sec * 0.08);
      assert(
        Math.abs(baseToFinalMonoSec - sum.elapsed_sec) <= fullRunTol,
        `${label}: DevTools BASELINE->FINAL tMono span (${baseToFinalMonoSec.toFixed(3)}s) disagrees with summary elapsed_sec (${sum.elapsed_sec.toFixed(3)}s, tol=${fullRunTol.toFixed(3)}s)`
      );
      assert(
        Math.abs(baseToFinalWallSec - sum.elapsed_sec) <= fullRunTol,
        `${label}: DevTools BASELINE->FINAL wall t span (${baseToFinalWallSec.toFixed(3)}s) disagrees with summary elapsed_sec (${sum.elapsed_sec.toFixed(3)}s, tol=${fullRunTol.toFixed(3)}s)`
      );
      // 6. Post-FINAL teardown / flush tail (FINAL -> SUMMARY -> POST_GC -> CHECK_SCENE_SOAK), separated from game elapsed!
      const finalToSummaryMonoSec = (summaryRec.tMono - finalRec.tMono) / 1000;
      const finalToSummaryWallSec = (summaryRec.t - finalRec.t) / 1000;
      assert(
        finalToSummaryMonoSec <= 0.50 && finalToSummaryWallSec <= 0.50,
        `${label}: DevTools post-FINAL->SUMMARY flush gap too large (tMono=${finalToSummaryMonoSec.toFixed(3)}s, t=${finalToSummaryWallSec.toFixed(3)}s > 0.500s)`
      );
      teardownTailMonoSec = lastClockRec ? (lastClockRec.tMono - finalRec.tMono) / 1000 : finalToSummaryMonoSec;
      teardownTailWallSec = lastClockRec ? (lastClockRec.t - finalRec.t) / 1000 : finalToSummaryWallSec;
      assert(
        teardownTailMonoSec <= 2.00 && teardownTailWallSec <= 2.00,
        `${label}: DevTools post-FINAL teardown tail too large (tMono=${teardownTailMonoSec.toFixed(3)}s, t=${teardownTailWallSec.toFixed(3)}s > 2.000s)`
      );
    }
  }

  // Cross-check wall/CDP clocks for timed soaks (catches missing clocks & forged elapsed_sec).
  if (minSeconds >= 30) {
    const checkClock = (rec, name) => {
      assert(typeof rec.wallIso === 'string' && Number.isFinite(Date.parse(rec.wallIso)), `${label}: ${name} missing valid wallIso clock`);
      if (isChromeEnv) {
        assertFiniteNum(rec.cdpTimestamp, `${label}: ${name} missing valid cdpTimestamp clock`);
      }
    };
    checkClock(baselineRec, 'baseline');
    checkClock(finalRec, 'final');
    checkClock(rounds[0], 'round[0]');
    checkClock(rounds[rounds.length - 1], 'round[last]');
    const firstRoundWall = Date.parse(rounds[0].wallIso);
    const finalWall = Date.parse(finalRec.wallIso);
    const ndjsonWallSpanSec = (finalWall - firstRoundWall) / 1000;
    assert(
      ndjsonWallSpanSec >= minSeconds * 0.8,
      `${label}: NDJSON wall-clock span (${ndjsonWallSpanSec.toFixed(2)}s) disagrees with required minSeconds (${minSeconds}s) — possible forged duration`
    );
    if (isChromeEnv) {
      const cdpSpanSec = (finalRec.cdpTimestamp - rounds[0].cdpTimestamp) / 1000;
      assert(
        cdpSpanSec >= minSeconds * 0.8,
        `${label}: CDP timestamp span (${cdpSpanSec.toFixed(2)}s) disagrees with required minSeconds (${minSeconds}s)`
      );
    }
  }

  // Baseline validation (must already be clean with exactly Scene A's 3 scripts and zero leaks!)
  assertNonNegInt(base.main_loop_frame, `${label}: baseline missing main_loop_frame`);
  assertNonNegInt(base.native_script_creates, `${label}: baseline missing native_script_creates`);
  assertNonNegInt(base.native_script_frees, `${label}: baseline missing native_script_frees`);
  assert.equal(base.native_script_creates - base.native_script_frees, 3, `${label}: baseline script create/free balance (${base.native_script_creates} - ${base.native_script_frees}) !== 3`);
  assert.equal(base.native_live_scripts, 3, `${label}: baseline native_live_scripts (${base.native_live_scripts}) !== 3`);
  assert.equal(base.active_script_instances, 3, `${label}: baseline active_script_instances (${base.active_script_instances}) !== 3`);
  assert.equal(base.active_gchandles, 3, `${label}: baseline active_gchandles (${base.active_gchandles}) !== 3`);
  for (const zeroField of [
    'pending_gates', 'pending_gate_waiters', 'pending_frame_waiters',
    'active_cts_registrations', 'pending_tracked_tasks', 'pending_callbacks', 'pending_cancellations',
    'unobserved_task_exceptions', 'stale_signal_hits', 'duplicate_signal_hits',
    'stale_token_accepts', 'off_pump_resumes', 'during_free_resumes',
  ]) {
    assert.equal(base[zeroField], 0, `${label}: baseline leaked ${zeroField}=${base[zeroField]}`);
  }
  assert.equal(base.active_signal_connections, 1, `${label}: baseline active_signal_connections (${base.active_signal_connections}) !== 1`);
  assertFiniteNum(base.wasm_heap_bytes, `${label}: baseline missing wasm_heap_bytes`);
  assertFiniteNum(base.wasm_sbrk_bytes, `${label}: baseline missing wasm_sbrk_bytes`);
  assertFiniteNum(base.managed_allocated_bytes, `${label}: baseline missing managed_allocated_bytes`);
  assertFiniteNum(base.managed_heap_bytes, `${label}: baseline missing managed_heap_bytes`);
  assertNonNegInt(base.gc_gen0, `${label}: baseline missing gc_gen0`);
  assertNonNegInt(base.gc_gen1, `${label}: baseline missing gc_gen1`);
  assertNonNegInt(base.gc_gen2, `${label}: baseline missing gc_gen2`);
  assertNonNegInt(base.godot_object_count, `${label}: baseline missing godot_object_count`);
  assertNonNegInt(base.godot_resource_cache_count, `${label}: baseline missing godot_resource_cache_count`);
  assertNonNegInt(base.godot_node_count, `${label}: baseline missing godot_node_count`);
  assertPosInt(base.scene_a_object_id, `${label}: baseline invalid scene_a_object_id`);

  let prevFrame = base.main_loop_frame;
  let prevElapsed = -0.001;
  let prevCreates = base.native_script_creates;
  let prevFrees = base.native_script_frees;
  let prevManagedAllocated = base.managed_allocated_bytes;
  let prevGc0 = base.gc_gen0;
  let prevGc1 = base.gc_gen1;
  let prevGc2 = base.gc_gen2;
  let prevSceneAGen = base.scene_a_generation;
  let prevSceneAObj = base.scene_a_object_id;
  let prevGateId = 0;
  const seenRootObjectIds = new Set([base.scene_a_object_id]);

  const scenarioCounts = {
    normal_complete: 0,
    active_cancel: 0,
    queue_free_while_waiting: 0,
    release_stale_after_new_ready: 0,
  };

  const wasmHeapMBSeries = [];
  const wasmSbrkMBSeries = [];
  const managedHeapMBSeries = [];
  const managedAllocDeltaMBSeries = [];
  const jsHeapMBSeries = [];
  const mainPageJsHeapMBSeries = [];
  const objectCountSeries = [];
  const resourceCacheSeries = [];
  const nodeCountSeries = [];
  const normalP50Series = [];
  const normalP95Series = [];
  const normalP99Series = [];
  let recomputedSlowestNormalMs = 0;
  let recomputedSlowestNormalRound = 0;
  let recomputedSlowestSwitchMs = 0;
  let recomputedSlowestSwitchRound = 0;
  let recomputedSlowestReclaimMs = 0;
  let recomputedSlowestReclaimRound = 0;
  let recomputedSlowestSwitchOpMs = 0;
  let recomputedSlowestSwitchOpRound = 0;
  let recomputedSlowestReclaimOpMs = 0;
  let recomputedSlowestReclaimOpRound = 0;
  let recomputedSwitchFrames = 0;
  let recomputedReclaimFrames = 0;
  let recomputedNormalFrames = 0;
  let workerJsHeapUnavailableReason = null;
  let workerJsHeapAvailableCount = 0;
  let workerMatchesMainPageCount = 0;
  let dualScriptVerifiedRounds = 0;

  for (let i = 0; i < rounds.length; i++) {
    const rec = rounds[i];
    const p = rec.payload;
    assert(p && typeof p === 'object', `${label}: round index ${i} missing payload`);
    const expectedRound = i + 1;
    assert.equal(p.round, expectedRound, `${label}: round sequence mismatch at index ${i} (expected ${expectedRound}, got ${p.round})`);
    assert.equal(p.host_boot_id, hostBootId, `${label}: round ${expectedRound} host_boot_id mismatch`);

    if (minSeconds >= 30) {
      assert(typeof rec.wallIso === 'string' && Number.isFinite(Date.parse(rec.wallIso)), `${label}: round ${expectedRound} missing valid wallIso clock`);
      if (isChromeEnv) {
        assertFiniteNum(rec.cdpTimestamp, `${label}: round ${expectedRound} missing valid cdpTimestamp clock`);
      }
    }

    const expectedScenario = SCENARIO_ROTATION[i % 4];
    assert.equal(p.scenario, expectedScenario, `${label}: round ${expectedRound} scenario '${p.scenario}' != expected '${expectedScenario}'`);
    scenarioCounts[p.scenario]++;

    assertFiniteNum(p.elapsed_sec, `${label}: round ${expectedRound} missing elapsed_sec`);
    assert(p.elapsed_sec >= prevElapsed - 0.001, `${label}: round ${expectedRound} elapsed_sec regressed (${p.elapsed_sec} < ${prevElapsed})`);
    prevElapsed = p.elapsed_sec;

    assertNonNegInt(p.main_loop_frame, `${label}: round ${expectedRound} invalid main_loop_frame`);
    assert(p.main_loop_frame > prevFrame, `${label}: round ${expectedRound} main_loop_frame did not advance (${p.main_loop_frame} <= ${prevFrame})`);
    prevFrame = p.main_loop_frame;

    // Scene switching identity, uniqueness, and frame ordering evidence
    const saPrev = p.scene_a_prev;
    const sb = p.scene_b;
    const saNew = p.scene_a_new;
    assert(saPrev && sb && saNew, `${label}: round ${expectedRound} missing scene_a_prev / scene_b / scene_a_new`);
    assert.equal(saPrev.resource_path, 'res://editor_scene.tscn', `${label}: round ${expectedRound} invalid scene_a_prev path`);
    assert.equal(sb.resource_path, 'res://scenes/soak_arena.tscn', `${label}: round ${expectedRound} invalid scene_b path`);
    assert.equal(saNew.resource_path, 'res://editor_scene.tscn', `${label}: round ${expectedRound} invalid scene_a_new path`);
    assertPosInt(saPrev.object_id, `${label}: round ${expectedRound} invalid scene_a_prev.object_id`);
    assertPosInt(sb.object_id, `${label}: round ${expectedRound} invalid scene_b.object_id`);
    assertPosInt(saNew.object_id, `${label}: round ${expectedRound} invalid scene_a_new.object_id`);
    assert.equal(saPrev.generation, prevSceneAGen, `${label}: round ${expectedRound} scene_a_prev.generation (${saPrev.generation}) != previous active A generation (${prevSceneAGen})`);
    assert.equal(saPrev.object_id, prevSceneAObj, `${label}: round ${expectedRound} scene_a_prev.object_id != previous active A object_id`);
    assert(sb.generation > saPrev.generation && saNew.generation > sb.generation, `${label}: round ${expectedRound} scene generations not strictly increasing`);
    assert(!seenRootObjectIds.has(sb.object_id), `${label}: round ${expectedRound} scene_b.object_id (${sb.object_id}) reused a previously seen scene root ID`);
    seenRootObjectIds.add(sb.object_id);
    assert(!seenRootObjectIds.has(saNew.object_id), `${label}: round ${expectedRound} scene_a_new.object_id (${saNew.object_id}) reused a previously seen scene root ID`);
    seenRootObjectIds.add(saNew.object_id);

    assert.equal(saPrev.alive_after_reclaim, false, `${label}: round ${expectedRound} old Scene A still alive after reclaim`);
    assert.equal(sb.alive_after_reclaim, false, `${label}: round ${expectedRound} old Scene B still alive after reclaim`);
    assert(saPrev.reclaim_frames >= 1 && saPrev.reclaim_frames <= maxReclaimFrames, `${label}: round ${expectedRound} Scene A reclaim_frames out of bounds (${saPrev.reclaim_frames})`);
    assert(sb.reclaim_frames >= 1 && sb.reclaim_frames <= maxReclaimFrames, `${label}: round ${expectedRound} Scene B reclaim_frames out of bounds (${sb.reclaim_frames})`);

    assertNonNegInt(saPrev.created_frame, `${label}: round ${expectedRound} invalid scene_a_prev.created_frame`);
    assertNonNegInt(saPrev.queue_free_frame, `${label}: round ${expectedRound} invalid scene_a_prev.queue_free_frame`);
    assertNonNegInt(saPrev.freed_frame, `${label}: round ${expectedRound} invalid scene_a_prev.freed_frame`);
    assertNonNegInt(sb.created_frame, `${label}: round ${expectedRound} invalid scene_b.created_frame`);
    assertNonNegInt(sb.queue_free_frame, `${label}: round ${expectedRound} invalid scene_b.queue_free_frame`);
    assertNonNegInt(sb.freed_frame, `${label}: round ${expectedRound} invalid scene_b.freed_frame`);
    assertNonNegInt(saNew.created_frame, `${label}: round ${expectedRound} invalid scene_a_new.created_frame`);

    assert(saPrev.created_frame <= saPrev.queue_free_frame, `${label}: round ${expectedRound} Scene A created_frame (${saPrev.created_frame}) > queue_free_frame (${saPrev.queue_free_frame})`);
    assert(saPrev.queue_free_frame <= saPrev.freed_frame, `${label}: round ${expectedRound} Scene A freed_frame (${saPrev.freed_frame}) < queue_free_frame (${saPrev.queue_free_frame})`);
    assert(saPrev.freed_frame <= p.main_loop_frame, `${label}: round ${expectedRound} Scene A freed_frame (${saPrev.freed_frame}) > round main_loop_frame (${p.main_loop_frame})`);
    assert(sb.created_frame >= saPrev.queue_free_frame, `${label}: round ${expectedRound} Scene B created_frame (${sb.created_frame}) < Scene A queue_free_frame (${saPrev.queue_free_frame})`);
    assert(sb.created_frame <= sb.queue_free_frame, `${label}: round ${expectedRound} Scene B created_frame (${sb.created_frame}) > queue_free_frame (${sb.queue_free_frame})`);
    assert(sb.queue_free_frame <= sb.freed_frame, `${label}: round ${expectedRound} Scene B freed_frame (${sb.freed_frame}) < queue_free_frame (${sb.queue_free_frame})`);
    assert(sb.freed_frame <= p.main_loop_frame, `${label}: round ${expectedRound} Scene B freed_frame (${sb.freed_frame}) > round main_loop_frame (${p.main_loop_frame})`);
    assert(saNew.created_frame >= sb.queue_free_frame && saNew.created_frame <= p.main_loop_frame, `${label}: round ${expectedRound} Scene A new created_frame (${saNew.created_frame}) out of sequence`);

    // Dual-script shared-gate telemetry (enforced when --require-dual-script OR when async_waiters is present)
    if (requireDualScript || p.async_waiters !== undefined) {
      prevGateId = validateDualScriptAsyncWaiters(p.async_waiters, expectedRound, expectedScenario, saPrev.generation, prevGateId, label);
      dualScriptVerifiedRounds++;
    }

    prevSceneAGen = saNew.generation;
    prevSceneAObj = saNew.object_id;

    // Per-round allocation delta must be explicitly present & finite
    assertFiniteNum(p.alloc_delta_bytes, `${label}: round ${expectedRound} missing alloc_delta_bytes`);
    assertFiniteNum(p.alloc_delta_mb, `${label}: round ${expectedRound} missing alloc_delta_mb`);
    assert(p.alloc_delta_bytes >= 0, `${label}: round ${expectedRound} negative alloc_delta_bytes (${p.alloc_delta_bytes})`);

    // Metrics & zero-leak invariants
    const m = p.metrics;
    assert(m && typeof m === 'object', `${label}: round ${expectedRound} missing metrics snapshot`);
    for (const reqNum of [
      'wasm_heap_bytes', 'wasm_sbrk_bytes', 'managed_allocated_bytes', 'managed_heap_bytes',
      'gc_gen0', 'gc_gen1', 'gc_gen2',
      'godot_object_count', 'godot_resource_cache_count', 'godot_node_count',
      'native_script_creates', 'native_script_frees', 'native_live_scripts',
      'active_script_instances', 'active_gchandles',
      'pending_gates', 'pending_gate_waiters', 'pending_frame_waiters',
      'active_cts_registrations', 'pending_tracked_tasks', 'pending_callbacks', 'pending_cancellations',
      'active_signal_connections', 'unobserved_task_exceptions',
      'stale_signal_hits', 'duplicate_signal_hits', 'stale_token_accepts',
      'off_pump_resumes', 'during_free_resumes',
    ]) {
      assertFiniteNum(m[reqNum], `${label}: round ${expectedRound} missing or non-finite metrics.${reqNum}`);
    }
    assert(m.wasm_heap_bytes > 0 && m.wasm_sbrk_bytes > 0, `${label}: round ${expectedRound} missing positive WASM memory sample`);
    assert(m.managed_allocated_bytes >= prevManagedAllocated, `${label}: round ${expectedRound} managed_allocated_bytes regressed (${m.managed_allocated_bytes} < ${prevManagedAllocated})`);
    assert(Math.abs((m.managed_allocated_bytes - prevManagedAllocated) - p.alloc_delta_bytes) <= 4096 || i === 0, `${label}: round ${expectedRound} alloc_delta_bytes (${p.alloc_delta_bytes}) disagrees with managed_allocated_bytes delta (${m.managed_allocated_bytes - prevManagedAllocated})`);
    prevManagedAllocated = m.managed_allocated_bytes;

    assertNonNegInt(m.gc_gen0, `${label}: round ${expectedRound} invalid gc_gen0`);
    assertNonNegInt(m.gc_gen1, `${label}: round ${expectedRound} invalid gc_gen1`);
    assertNonNegInt(m.gc_gen2, `${label}: round ${expectedRound} invalid gc_gen2`);
    assert(m.gc_gen0 >= prevGc0, `${label}: round ${expectedRound} gc_gen0 regressed (${m.gc_gen0} < ${prevGc0})`);
    assert(m.gc_gen1 >= prevGc1, `${label}: round ${expectedRound} gc_gen1 regressed (${m.gc_gen1} < ${prevGc1})`);
    assert(m.gc_gen2 >= prevGc2, `${label}: round ${expectedRound} gc_gen2 regressed (${m.gc_gen2} < ${prevGc2})`);
    prevGc0 = m.gc_gen0;
    prevGc1 = m.gc_gen1;
    prevGc2 = m.gc_gen2;

    if (m.current_gen_signal_hits !== undefined) {
      assert.equal(m.current_gen_signal_hits, 1, `${label}: round ${expectedRound} current_gen_signal_hits (${m.current_gen_signal_hits}) !== 1`);
    }

    assert(m.native_script_creates > prevCreates, `${label}: round ${expectedRound} native_script_creates did not increase (${m.native_script_creates} <= ${prevCreates})`);
    assert(m.native_script_frees > prevFrees, `${label}: round ${expectedRound} native_script_frees did not increase (${m.native_script_frees} <= ${prevFrees})`);
    assert(m.native_script_creates - prevCreates >= 7, `${label}: round ${expectedRound} too few script creations (${m.native_script_creates - prevCreates}, expected >= 7 for Scene B + new Scene A + Collectible)`);
    assert(m.native_script_frees - prevFrees >= 7, `${label}: round ${expectedRound} too few script frees (${m.native_script_frees - prevFrees}, expected >= 7)`);
    assert.equal(
      m.native_script_creates - m.native_script_frees,
      m.native_live_scripts,
      `${label}: round ${expectedRound} native_script_creates (${m.native_script_creates}) - native_script_frees (${m.native_script_frees}) != native_live_scripts (${m.native_live_scripts})`
    );
    prevCreates = m.native_script_creates;
    prevFrees = m.native_script_frees;

    assert.equal(m.native_live_scripts, 3, `${label}: round ${expectedRound} leaked native_live_scripts=${m.native_live_scripts} (expected 3)`);
    assert.equal(m.active_script_instances, 3, `${label}: round ${expectedRound} leaked active_script_instances=${m.active_script_instances} (expected 3)`);
    assert.equal(m.active_gchandles, 3, `${label}: round ${expectedRound} leaked active_gchandles=${m.active_gchandles} (expected 3)`);
    assert.equal(m.pending_gates, 0, `${label}: round ${expectedRound} leaked pending_gates=${m.pending_gates}`);
    assert.equal(m.pending_gate_waiters, 0, `${label}: round ${expectedRound} leaked pending_gate_waiters=${m.pending_gate_waiters}`);
    assert.equal(m.pending_frame_waiters, 0, `${label}: round ${expectedRound} leaked pending_frame_waiters=${m.pending_frame_waiters}`);
    assert.equal(m.active_cts_registrations, 0, `${label}: round ${expectedRound} leaked active_cts_registrations=${m.active_cts_registrations}`);
    assert.equal(m.pending_tracked_tasks, 0, `${label}: round ${expectedRound} leaked pending_tracked_tasks=${m.pending_tracked_tasks}`);
    assert.equal(m.pending_callbacks, 0, `${label}: round ${expectedRound} leaked pending_callbacks=${m.pending_callbacks}`);
    assert.equal(m.pending_cancellations, 0, `${label}: round ${expectedRound} leaked pending_cancellations=${m.pending_cancellations}`);
    assert.equal(m.active_signal_connections, 1, `${label}: round ${expectedRound} leaked active_signal_connections=${m.active_signal_connections} (expected 1 for active Scene A)`);
    assert.equal(m.unobserved_task_exceptions, 0, `${label}: round ${expectedRound} unobserved_task_exceptions=${m.unobserved_task_exceptions}`);
    assert.equal(m.stale_signal_hits, 0, `${label}: round ${expectedRound} stale_signal_hits=${m.stale_signal_hits}`);
    assert.equal(m.duplicate_signal_hits, 0, `${label}: round ${expectedRound} duplicate_signal_hits=${m.duplicate_signal_hits}`);
    assert.equal(m.stale_token_accepts, 0, `${label}: round ${expectedRound} stale_token_accepts=${m.stale_token_accepts}`);
    assert.equal(m.off_pump_resumes, 0, `${label}: round ${expectedRound} off_pump_resumes=${m.off_pump_resumes}`);
    assert.equal(m.during_free_resumes, 0, `${label}: round ${expectedRound} during_free_resumes=${m.during_free_resumes}`);

    wasmHeapMBSeries.push(m.wasm_heap_bytes / BYTES_PER_MB);
    wasmSbrkMBSeries.push(m.wasm_sbrk_bytes / BYTES_PER_MB);
    managedHeapMBSeries.push(m.managed_heap_bytes / BYTES_PER_MB);
    managedAllocDeltaMBSeries.push(p.alloc_delta_bytes / BYTES_PER_MB);
    objectCountSeries.push(m.godot_object_count);
    resourceCacheSeries.push(m.godot_resource_cache_count);
    nodeCountSeries.push(m.godot_node_count);

    // JS Heap handling (strictly separating Worker JS heap vs main page JS heap & rejecting main-page spoofing)
    if (environment === 'chrome-dedicated-worker-minigame') {
      const wHeap = rec.workerJsHeap;
      assert(wHeap && typeof wHeap === 'object', `${label}: round ${expectedRound} missing workerJsHeap object`);
      if (typeof wHeap.source === 'string') {
        assert(
          !/main[\s_-]*page/i.test(wHeap.source),
          `${label}: round ${expectedRound} workerJsHeap.source ('${wHeap.source}') points to main page — refusing main-page heap substitution`
        );
      }
      const mpHeap = rec.mainPageJsHeap;
      assert(mpHeap && typeof mpHeap === 'object', `${label}: round ${expectedRound} missing mainPageJsHeap object`);
      if (mpHeap.available) {
        assertFiniteNum(mpHeap.usedBytes, `${label}: round ${expectedRound} mainPageJsHeap.usedBytes invalid`);
        mainPageJsHeapMBSeries.push(mpHeap.usedBytes / BYTES_PER_MB);
      } else {
        assert.equal(mpHeap.usedBytes, null, `${label}: round ${expectedRound} unavailable mainPageJsHeap must have usedBytes === null`);
      }
      if (wHeap.available) {
        assertFiniteNum(wHeap.usedBytes, `${label}: round ${expectedRound} workerJsHeap.usedBytes invalid`);
        if (typeof wHeap.source === 'string') {
          assert(
            /worker/i.test(wHeap.source),
            `${label}: round ${expectedRound} available workerJsHeap.source ('${wHeap.source}') does not identify a Worker scope`
          );
        }
        if (mpHeap.available && wHeap.usedBytes === mpHeap.usedBytes) {
          workerMatchesMainPageCount++;
        }
        jsHeapMBSeries.push(wHeap.usedBytes / BYTES_PER_MB);
        workerJsHeapAvailableCount++;
      } else {
        assert.equal(wHeap.usedBytes, null, `${label}: round ${expectedRound} unavailable workerJsHeap must have usedBytes === null`);
        assert(typeof wHeap.reason === 'string' && wHeap.reason.length > 0, `${label}: round ${expectedRound} unavailable workerJsHeap missing reason`);
        workerJsHeapUnavailableReason = wHeap.reason;
      }
    } else {
      const jHeap = rec.jsHeap;
      if (jHeap && jHeap.available && typeof jHeap.usedBytes === 'number' && Number.isFinite(jHeap.usedBytes)) {
        jsHeapMBSeries.push(jHeap.usedBytes / BYTES_PER_MB);
      } else if (requireJsHeap) {
        assert.fail(`${label}: round ${expectedRound} missing required JS heap memory sample`);
      }
    }

    // Classified frame timing must be present and finite on every round
    const nf = p.normal_frame_ms;
    assert(nf && typeof nf === 'object', `${label}: round ${expectedRound} missing normal_frame_ms object`);
    for (const stat of ['min', 'p50', 'p95', 'p99', 'max', 'mean']) {
      assertFiniteNum(nf[stat], `${label}: round ${expectedRound} missing normal_frame_ms.${stat}`);
    }
    assertNonNegInt(p.normal_frame_count, `${label}: round ${expectedRound} invalid normal_frame_count`);
    assertNonNegInt(p.switch_frame_count, `${label}: round ${expectedRound} invalid switch_frame_count`);
    assertNonNegInt(p.reclaim_frame_count, `${label}: round ${expectedRound} invalid reclaim_frame_count`);
    assertFiniteNum(p.switch_frame_max_ms, `${label}: round ${expectedRound} missing switch_frame_max_ms`);
    assertFiniteNum(p.reclaim_frame_max_ms, `${label}: round ${expectedRound} missing reclaim_frame_max_ms`);

    recomputedNormalFrames += p.normal_frame_count;
    recomputedSwitchFrames += p.switch_frame_count;
    recomputedReclaimFrames += p.reclaim_frame_count;
    normalP50Series.push(nf.p50);
    normalP95Series.push(nf.p95);
    normalP99Series.push(nf.p99);
    if (nf.max > recomputedSlowestNormalMs) {
      recomputedSlowestNormalMs = nf.max;
      recomputedSlowestNormalRound = expectedRound;
    }
    if (p.switch_frame_max_ms > recomputedSlowestSwitchMs) {
      recomputedSlowestSwitchMs = p.switch_frame_max_ms;
      recomputedSlowestSwitchRound = expectedRound;
    }
    if (p.reclaim_frame_max_ms > recomputedSlowestReclaimMs) {
      recomputedSlowestReclaimMs = p.reclaim_frame_max_ms;
      recomputedSlowestReclaimRound = expectedRound;
    }
    if (typeof p.switch_op_max_ms === 'number' && Number.isFinite(p.switch_op_max_ms) && p.switch_op_max_ms > recomputedSlowestSwitchOpMs) {
      recomputedSlowestSwitchOpMs = p.switch_op_max_ms;
      recomputedSlowestSwitchOpRound = expectedRound;
    }
    if (typeof p.reclaim_op_max_ms === 'number' && Number.isFinite(p.reclaim_op_max_ms) && p.reclaim_op_max_ms > recomputedSlowestReclaimOpMs) {
      recomputedSlowestReclaimOpMs = p.reclaim_op_max_ms;
      recomputedSlowestReclaimOpRound = expectedRound;
    }
  }

  // Round pacing distribution & summary elapsed_sec reconciliation
  const lastRound = rounds[rounds.length - 1].payload;
  const lastRoundElapsedSec = lastRound.elapsed_sec;
  if (minSeconds >= 30) {
    assert(
      lastRoundElapsedSec >= minSeconds * 0.85,
      `${label}: last round elapsed_sec (${lastRoundElapsedSec}s) < 85% of minSeconds (${minSeconds}s) — rounds were not paced across soak duration`
    );
    const midRound = rounds[Math.floor(rounds.length / 2)].payload;
    assert(
      midRound.elapsed_sec >= minSeconds * 0.30,
      `${label}: midpoint round elapsed_sec (${midRound.elapsed_sec}s) < 30% of minSeconds (${minSeconds}s) — rounds clustered instead of paced`
    );
  }
  const maxSummaryLagSec = Math.max(15, minSeconds * 0.15);
  assert(
    Math.abs(sum.elapsed_sec - lastRoundElapsedSec) <= maxSummaryLagSec,
    `${label}: summary elapsed_sec (${sum.elapsed_sec}s) disagrees with last round elapsed_sec (${lastRoundElapsedSec}s) by more than ${maxSummaryLagSec}s`
  );
  if (summaryRecord && typeof summaryRecord.wallDurationSec === 'number' && minSeconds >= 30) {
    assert(
      sum.elapsed_sec <= summaryRecord.wallDurationSec + 15,
      `${label}: summary elapsed_sec (${sum.elapsed_sec}s) exceeds external wallDurationSec (${summaryRecord.wallDurationSec}s) — possible forged elapsed_sec`
    );
  }

  // Final host-only baseline verification (zero leaked handles/scripts/signals/tasks, no counter reset)
  assert.equal(fin.host_boot_id, hostBootId, `${label}: final host_boot_id mismatch`);
  assert(fin.main_loop_frame > prevFrame, `${label}: final main_loop_frame did not advance past last round`);
  assert.equal(fin.final_scene_alive, false, `${label}: final Scene A still alive after unload`);
  assert(fin.final_reclaim_frames >= 1 && fin.final_reclaim_frames <= maxReclaimFrames, `${label}: final_reclaim_frames out of bounds (${fin.final_reclaim_frames})`);
  assertFiniteNum(fin.wasm_heap_bytes, `${label}: final missing wasm_heap_bytes`);
  assertFiniteNum(fin.wasm_sbrk_bytes, `${label}: final missing wasm_sbrk_bytes`);
  assertFiniteNum(fin.managed_allocated_bytes, `${label}: final missing managed_allocated_bytes`);
  assert(fin.managed_allocated_bytes >= prevManagedAllocated, `${label}: final managed_allocated_bytes regressed`);
  assertFiniteNum(fin.managed_heap_bytes, `${label}: final missing managed_heap_bytes`);
  if (fin.managed_heap_mb !== undefined || summaryRecord?.soakFinal) {
    assertFiniteNum(fin.managed_heap_mb, `${label}: final missing managed_heap_mb`);
  }
  assertNonNegInt(fin.godot_node_count, `${label}: final missing godot_node_count`);
  assert(
    fin.godot_node_count <= base.godot_node_count - 3,
    `${label}: final host-only godot_node_count (${fin.godot_node_count}) > baseline (${base.godot_node_count}) - 3 (extra nodes left in SceneTree after unloading Scene A)`
  );
  assert(fin.native_script_creates >= prevCreates, `${label}: final native_script_creates regressed (counter reset?)`);
  assert(fin.native_script_frees >= prevFrees + 3, `${label}: final native_script_frees did not release final Scene A's 3 scripts`);
  assert.equal(fin.native_script_creates, fin.native_script_frees, `${label}: final native_script_creates (${fin.native_script_creates}) != native_script_frees (${fin.native_script_frees})`);
  assert.equal(fin.native_live_scripts, 0, `${label}: final native_live_scripts !== 0`);
  assert.equal(fin.active_script_instances, 0, `${label}: final active_script_instances !== 0`);
  assert.equal(fin.active_gchandles, 0, `${label}: final active_gchandles !== 0`);
  assert.equal(fin.pending_gates, 0, `${label}: final pending_gates !== 0`);
  assert.equal(fin.pending_gate_waiters, 0, `${label}: final pending_gate_waiters !== 0`);
  assert.equal(fin.pending_frame_waiters, 0, `${label}: final pending_frame_waiters !== 0`);
  assert.equal(fin.active_cts_registrations, 0, `${label}: final active_cts_registrations !== 0`);
  assert.equal(fin.pending_tracked_tasks, 0, `${label}: final pending_tracked_tasks !== 0`);
  assert.equal(fin.pending_callbacks, 0, `${label}: final pending_callbacks !== 0`);
  assert.equal(fin.pending_cancellations, 0, `${label}: final pending_cancellations !== 0`);
  assert.equal(fin.active_signal_connections, 0, `${label}: final active_signal_connections !== 0`);
  assert.equal(fin.unobserved_task_exceptions, 0, `${label}: final unobserved_task_exceptions !== 0`);
  assert.equal(fin.stale_signal_hits, 0, `${label}: final stale_signal_hits !== 0`);
  assert.equal(fin.duplicate_signal_hits, 0, `${label}: final duplicate_signal_hits !== 0`);
  assert.equal(fin.stale_token_accepts, 0, `${label}: final stale_token_accepts !== 0`);
  assert.equal(fin.off_pump_resumes, 0, `${label}: final off_pump_resumes !== 0`);
  assert.equal(fin.during_free_resumes, 0, `${label}: final during_free_resumes !== 0`);

  // Frame summary & tail_frames reconciliation (catches fabricated slowest_* or missing tail breakdown!)
  const hasTailFrames = Boolean(fin.tail_frames && typeof fin.tail_frames === 'object');
  if (requireTailReconcile) {
    assert(hasTailFrames, `${label}: missing required final.tail_frames breakdown`);
  }
  const tail = hasTailFrames ? fin.tail_frames : null;
  const expectedSlowestNormalMs = tail ? Math.max(recomputedSlowestNormalMs, Number(tail.normal_frame_max_ms || 0)) : recomputedSlowestNormalMs;
  const expectedSlowestNormalRound = (tail && Number(tail.normal_frame_max_ms || 0) > recomputedSlowestNormalMs) ? 0 : recomputedSlowestNormalRound;
  const expectedSlowestSwitchMs = tail ? Math.max(recomputedSlowestSwitchMs, Number(tail.switch_frame_max_ms || 0)) : recomputedSlowestSwitchMs;
  const expectedSlowestSwitchRound = (tail && Number(tail.switch_frame_max_ms || 0) > recomputedSlowestSwitchMs) ? 0 : recomputedSlowestSwitchRound;
  const expectedSlowestReclaimMs = tail ? Math.max(recomputedSlowestReclaimMs, Number(tail.reclaim_frame_max_ms || 0)) : recomputedSlowestReclaimMs;
  const expectedSlowestReclaimRound = (tail && Number(tail.reclaim_frame_max_ms || 0) > recomputedSlowestReclaimMs) ? 0 : recomputedSlowestReclaimRound;

  for (const [kind, sumMs, sumRound, expMs, expRound] of [
    ['normal', sum.slowest_normal_ms, sum.slowest_normal_round, expectedSlowestNormalMs, expectedSlowestNormalRound],
    ['switch', sum.slowest_switch_ms, sum.slowest_switch_round, expectedSlowestSwitchMs, expectedSlowestSwitchRound],
    ['reclaim', sum.slowest_reclaim_ms, sum.slowest_reclaim_round, expectedSlowestReclaimMs, expectedSlowestReclaimRound],
  ]) {
    assertFiniteNum(sumMs, `${label}: summary missing slowest_${kind}_ms`);
    assertNonNegInt(sumRound, `${label}: summary invalid slowest_${kind}_round`);
    assert(sumRound <= rounds.length, `${label}: summary slowest_${kind}_round (${sumRound}) exceeds completed rounds (${rounds.length})`);
    if (sumRound === 0) {
      assert(hasTailFrames, `${label}: summary slowest_${kind}_round=0 (tail) without final.tail_frames breakdown`);
    }
    if (hasTailFrames) {
      assert(
        Math.abs(sumMs - expMs) <= 0.05,
        `${label}: summary slowest_${kind}_ms (${sumMs}) does not match raw recomputed max (${expMs})`
      );
      assert.equal(
        sumRound,
        expRound,
        `${label}: summary slowest_${kind}_round (${sumRound}) does not match raw recomputed round (${expRound})`
      );
    } else {
      // Legacy v1 without tail_frames: allow modest tail spike ONLY when attributed to final round and total frames > round sum
      const totalSummaryFrames = kind === 'normal' ? sum.total_normal_frames : (kind === 'switch' ? sum.total_switch_frames : sum.total_reclaim_frames);
      const totalRoundFrames = kind === 'normal' ? recomputedNormalFrames : (kind === 'switch' ? recomputedSwitchFrames : recomputedReclaimFrames);
      const hasUnattributedTail = totalSummaryFrames > totalRoundFrames && sumRound === rounds.length;
      if (hasUnattributedTail) {
        assert(
          sumMs >= expMs - 0.05 && sumMs <= Math.max(expMs * 2.0, 250),
          `${label}: summary slowest_${kind}_ms (${sumMs}) out of plausible bounds for legacy tail (raw round max=${expMs})`
        );
      } else {
        assert(
          Math.abs(sumMs - expMs) <= 0.05,
          `${label}: summary slowest_${kind}_ms (${sumMs}) does not match raw recomputed max (${expMs})`
        );
      }
    }
  }
  if (hasTailFrames) {
    assertNonNegInt(tail.normal_frame_count, `${label}: tail_frames invalid normal_frame_count`);
    assertNonNegInt(tail.switch_frame_count, `${label}: tail_frames invalid switch_frame_count`);
    assertNonNegInt(tail.reclaim_frame_count, `${label}: tail_frames invalid reclaim_frame_count`);
    assert.equal(recomputedNormalFrames + tail.normal_frame_count, sum.total_normal_frames, `${label}: normal frame count mismatch (rounds ${recomputedNormalFrames} + tail ${tail.normal_frame_count} != summary ${sum.total_normal_frames})`);
    assert.equal(recomputedSwitchFrames + tail.switch_frame_count, sum.total_switch_frames, `${label}: switch frame count mismatch (rounds ${recomputedSwitchFrames} + tail ${tail.switch_frame_count} != summary ${sum.total_switch_frames})`);
    assert.equal(recomputedReclaimFrames + tail.reclaim_frame_count, sum.total_reclaim_frames, `${label}: reclaim frame count mismatch (rounds ${recomputedReclaimFrames} + tail ${tail.reclaim_frame_count} != summary ${sum.total_reclaim_frames})`);

    if (typeof sum.slowest_switch_op_ms === 'number' && typeof tail.switch_op_max_ms === 'number') {
      const expSwitchOp = Math.max(recomputedSlowestSwitchOpMs, tail.switch_op_max_ms);
      assert(Math.abs(sum.slowest_switch_op_ms - expSwitchOp) <= 0.05, `${label}: summary slowest_switch_op_ms (${sum.slowest_switch_op_ms}) != recomputed (${expSwitchOp})`);
    }
    if (typeof sum.slowest_reclaim_op_ms === 'number' && typeof tail.reclaim_op_max_ms === 'number') {
      const expReclaimOp = Math.max(recomputedSlowestReclaimOpMs, tail.reclaim_op_max_ms);
      assert(Math.abs(sum.slowest_reclaim_op_ms - expReclaimOp) <= 0.05, `${label}: summary slowest_reclaim_op_ms (${sum.slowest_reclaim_op_ms}) != recomputed (${expReclaimOp})`);
    }
  } else {
    assert(sum.total_normal_frames >= recomputedNormalFrames, `${label}: summary total_normal_frames < sum of round normal frames`);
    assert(sum.total_switch_frames >= recomputedSwitchFrames, `${label}: summary total_switch_frames < sum of round switch frames`);
    assert(sum.total_reclaim_frames >= recomputedReclaimFrames, `${label}: summary total_reclaim_frames < sum of round reclaim frames`);
  }

  // Post-soak touch verification (must occur AFTER final round, BEFORE final unload, and match final Scene A generation!)
  let postTouchGen = null;
  let postTouchRound = null;
  if (requirePostTouch) {
    assert.equal(postTouchPassSeen, true, `${label}: missing GODOTCSX_SOAK_POST_TOUCH=PASS`);
    assert.equal(sum.post_touch_verified, true, `${label}: summary post_touch_verified !== true`);
    assert.equal(csharpTouchSeen, true, `${label}: missing GODOTCSX_CSHARP_TOUCH during post-soak touch check`);
    assert.equal(hudTouchSeen, true, `${label}: missing GODOTCSX_HUD_TOUCH_FEEDBACK during post-soak touch check`);
    for (const ti of touchRecordIndices) {
      assert(ti.idx > lastRoundIdx, `${label}: ${ti.type} appeared at index ${ti.idx} before last round (${lastRoundIdx})`);
      assert(ti.idx < finalIdx, `${label}: ${ti.type} appeared at index ${ti.idx} after GODOTCSX_SOAK_FINAL (${finalIdx})`);
    }
    const rawPt = String(postTouchRec?.raw || '');
    const genMatch = rawPt.match(/\bgeneration=(\d+)/);
    const roundMatch = rawPt.match(/\bround=(\d+)/);
    if (genMatch) {
      postTouchGen = Number(genMatch[1]);
      assert.equal(
        postTouchGen,
        lastRound.scene_a_new.generation,
        `${label}: GODOTCSX_SOAK_POST_TOUCH generation (${postTouchGen}) != final Scene A generation (${lastRound.scene_a_new.generation})`
      );
    } else {
      assert.fail(`${label}: GODOTCSX_SOAK_POST_TOUCH missing generation=<n>`);
    }
    if (roundMatch) {
      postTouchRound = Number(roundMatch[1]);
      assert.equal(postTouchRound, lastRound.round, `${label}: GODOTCSX_SOAK_POST_TOUCH round (${postTouchRound}) != last round (${lastRound.round})`);
    }
    if (readyPostTouchRec) {
      assert(readyPostTouchIdx > lastRoundIdx && readyPostTouchIdx < postTouchIdx, `${label}: GODOTCSX_SOAK_READY_FOR_POST_TOUCH out of sequence`);
    }
  }

  let postGcSummary = null;
  if (requirePostGc) {
    assert(postGcRec && postGcRec.payload, `${label}: missing post-timing GODOTCSX_SOAK_POST_GC record`);
    const pg = postGcRec.payload;
    assert.equal(pg.host_boot_id, hostBootId, `${label}: post_gc host_boot_id mismatch`);
    assert(pg.weak_refs_tracked >= 1, `${label}: post_gc weak_refs_tracked < 1`);
    assert.equal(pg.weak_refs_alive_after_gc, 0, `${label}: post_gc detected surviving old scene script WeakReferences (${pg.weak_refs_alive_after_gc} alive)`);
    postGcSummary = {
      weakRefsTracked: pg.weak_refs_tracked,
      weakRefsAliveAfterGc: pg.weak_refs_alive_after_gc,
      managedHeapBeforeGcMB: round3(pg.managed_heap_before_gc_mb),
      managedHeapAfterGcMB: round3(pg.managed_heap_after_gc_mb),
      godotObjectCount: pg.godot_object_count,
      godotResourceCacheCount: pg.godot_resource_cache_count,
      note: pg.note || null,
    };
  }

  // Reject Worker heap spoofing if available workerJsHeap matches mainPageJsHeap on every round,
  // or if baseline/final workerJsHeap source points to main page.
  if (environment === 'chrome-dedicated-worker-minigame') {
    for (const [tag, rec] of [['baseline', baselineRec], ['final', finalRec]]) {
      const wHeap = rec.workerJsHeap;
      if (wHeap && typeof wHeap.source === 'string') {
        assert(
          !/main[\s_-]*page/i.test(wHeap.source),
          `${label}: ${tag} workerJsHeap.source ('${wHeap.source}') points to main page — refusing main-page heap substitution`
        );
      }
    }
    if (workerJsHeapAvailableCount >= 3 && workerMatchesMainPageCount === workerJsHeapAvailableCount) {
      assert.fail(
        `${label}: workerJsHeap.usedBytes matched mainPageJsHeap.usedBytes on all ${workerJsHeapAvailableCount} rounds — refusing main-page heap substitution`
      );
    }
  }

  // Require REAL BASELINE and FINAL JS heap samples (NEVER fall back to first/last round!).
  let realBaseJsHeapMB = null;
  let realFinalJsHeapMB = null;
  let realBaseMainPageJsHeapMB = null;
  let realFinalMainPageJsHeapMB = null;

  if (environment === 'chrome-dedicated-worker-minigame') {
    if (baselineRec.workerJsHeap?.available && typeof baselineRec.workerJsHeap.usedBytes === 'number' && Number.isFinite(baselineRec.workerJsHeap.usedBytes)) {
      realBaseJsHeapMB = baselineRec.workerJsHeap.usedBytes / BYTES_PER_MB;
    }
    if (finalRec.workerJsHeap?.available && typeof finalRec.workerJsHeap.usedBytes === 'number' && Number.isFinite(finalRec.workerJsHeap.usedBytes)) {
      realFinalJsHeapMB = finalRec.workerJsHeap.usedBytes / BYTES_PER_MB;
    }
    assert(
      baselineRec.mainPageJsHeap && baselineRec.mainPageJsHeap.available === true
        && typeof baselineRec.mainPageJsHeap.usedBytes === 'number' && Number.isFinite(baselineRec.mainPageJsHeap.usedBytes),
      `${label}: GODOTCSX_SOAK_BASELINE missing available mainPageJsHeap sample (fallback to first round is forbidden)`
    );
    assert(
      finalRec.mainPageJsHeap && finalRec.mainPageJsHeap.available === true
        && typeof finalRec.mainPageJsHeap.usedBytes === 'number' && Number.isFinite(finalRec.mainPageJsHeap.usedBytes),
      `${label}: GODOTCSX_SOAK_FINAL missing available mainPageJsHeap sample (fallback to last round is forbidden)`
    );
    realBaseMainPageJsHeapMB = baselineRec.mainPageJsHeap.usedBytes / BYTES_PER_MB;
    realFinalMainPageJsHeapMB = finalRec.mainPageJsHeap.usedBytes / BYTES_PER_MB;
  } else if (requireJsHeap) {
    assert(
      baselineRec.jsHeap && baselineRec.jsHeap.available === true
        && typeof baselineRec.jsHeap.usedBytes === 'number' && Number.isFinite(baselineRec.jsHeap.usedBytes),
      `${label}: GODOTCSX_SOAK_BASELINE missing available jsHeap sample (fallback to first round is forbidden)`
    );
    assert(
      finalRec.jsHeap && finalRec.jsHeap.available === true
        && typeof finalRec.jsHeap.usedBytes === 'number' && Number.isFinite(finalRec.jsHeap.usedBytes),
      `${label}: GODOTCSX_SOAK_FINAL missing available jsHeap sample (fallback to last round is forbidden)`
    );
    realBaseJsHeapMB = baselineRec.jsHeap.usedBytes / BYTES_PER_MB;
    realFinalJsHeapMB = finalRec.jsHeap.usedBytes / BYTES_PER_MB;
  } else {
    if (baselineRec.jsHeap?.available && typeof baselineRec.jsHeap.usedBytes === 'number' && Number.isFinite(baselineRec.jsHeap.usedBytes)) {
      realBaseJsHeapMB = baselineRec.jsHeap.usedBytes / BYTES_PER_MB;
    }
    if (finalRec.jsHeap?.available && typeof finalRec.jsHeap.usedBytes === 'number' && Number.isFinite(finalRec.jsHeap.usedBytes)) {
      realFinalJsHeapMB = finalRec.jsHeap.usedBytes / BYTES_PER_MB;
    }
  }

  // First / Middle / Last equal-length window memory & resource trend analysis
  const trends = {
    wasmHeapMB: analyzeThreeEqualWindows(wasmHeapMBSeries, base.wasm_heap_bytes / BYTES_PER_MB, fin.wasm_heap_bytes / BYTES_PER_MB, rounds.length, maxLowWaterMemoryGrowthMB),
    wasmSbrkMB: analyzeThreeEqualWindows(wasmSbrkMBSeries, base.wasm_sbrk_bytes / BYTES_PER_MB, fin.wasm_sbrk_bytes / BYTES_PER_MB, rounds.length, maxLowWaterMemoryGrowthMB),
    managedHeapMB: analyzeThreeEqualWindows(managedHeapMBSeries, base.managed_heap_bytes / BYTES_PER_MB, fin.managed_heap_bytes / BYTES_PER_MB, rounds.length, maxLowWaterMemoryGrowthMB),
    jsHeapMB: analyzeThreeEqualWindows(jsHeapMBSeries, realBaseJsHeapMB, realFinalJsHeapMB, rounds.length, maxLowWaterMemoryGrowthMB),
    mainPageJsHeapMB: environment === 'chrome-dedicated-worker-minigame'
      ? analyzeThreeEqualWindows(mainPageJsHeapMBSeries, realBaseMainPageJsHeapMB, realFinalMainPageJsHeapMB, rounds.length, maxLowWaterMemoryGrowthMB)
      : null,
    godotObjectCount: analyzeThreeEqualWindows(objectCountSeries, base.godot_object_count, fin.godot_object_count, rounds.length, maxLowWaterResourceGrowth),
    godotResourceCacheCount: analyzeThreeEqualWindows(resourceCacheSeries, base.godot_resource_cache_count, fin.godot_resource_cache_count, rounds.length, maxLowWaterResourceGrowth),
    godotNodeCount: analyzeThreeEqualWindows(nodeCountSeries, base.godot_node_count, fin.godot_node_count, rounds.length, maxLowWaterResourceGrowth),
  };

  // Hard reject:
  // 1) Any metric exceeding the fixed hard ceiling (sustainedLowWaterGrowth), AND
  // 2) Any memory metric with strictly-rising three-window low-water (first < middle < last, net > 0)
  //    that does NOT have a matching reproducible bounded/converging diagnostic attached via --memory-diagnostic!
  const sustainedLeaks = [];
  const strictlyRisingMetrics = [];
  const unexplainedStrictlyRising = [];
  for (const [metricName, t] of Object.entries(trends)) {
    if (!t || !t.available) continue;
    if (t.sustainedLowWaterGrowth) {
      sustainedLeaks.push(`${metricName} (${t.firstWindow.lowWater} -> ${t.middleWindow.lowWater} -> ${t.lastWindow.lowWater}, net=+${t.lowWaterNetFirstToLast}, hardCap=${t.growthThreshold})`);
    }
    if (t.strictlyRisingAcrossWindows && t.lowWaterNetFirstToLast > 0) {
      const diagMatch = findMatchingMemoryDiagnostic(loadedDiagnostics, metricName, t, summaryRecord, environment, bindingContext);
      strictlyRisingMetrics.push({
        metric: metricName,
        firstWindowLowWater: t.firstWindow.lowWater,
        middleWindowLowWater: t.middleWindow.lowWater,
        lastWindowLowWater: t.lastWindow.lowWater,
        netFirstToLast: t.lowWaterNetFirstToLast,
        growthPerRound: t.lowWaterGrowthPerRound,
        hardCeiling: t.growthThreshold,
        exceededHardCeiling: t.sustainedLowWaterGrowth,
        diagnosticAccepted: Boolean(diagMatch),
        diagnostic: diagMatch,
      });
      if (!diagMatch && !t.sustainedLowWaterGrowth) {
        unexplainedStrictlyRising.push(
          `${metricName} (${t.firstWindow.lowWater} -> ${t.middleWindow.lowWater} -> ${t.lastWindow.lowWater}, net=+${t.lowWaterNetFirstToLast})`
        );
      }
    }
  }
  assert.equal(
    sustainedLeaks.length,
    0,
    `${label}: sustained low-water growth exceeded hard cap across first/middle/last equal-length windows: ${sustainedLeaks.join('; ')}`
  );
  assert.equal(
    unexplainedStrictlyRising.length,
    0,
    `${label}: strictly-rising three-window low-water trend detected without a matching reproducible --memory-diagnostic: ${unexplainedStrictlyRising.join('; ')}`
  );

  const normalRoundP50Dist = summarizeSeries(normalP50Series);
  const normalRoundP95Dist = summarizeSeries(normalP95Series);
  const normalRoundP99Dist = summarizeSeries(normalP99Series);
  const totalAllFrames = sum.total_normal_frames + sum.total_switch_frames + sum.total_reclaim_frames;
  const measuredEffectiveFps = sum.elapsed_sec > 0 ? round3(totalAllFrames / sum.elapsed_sec) : null;
  const measuredNormalFps = sum.elapsed_sec > 0 ? round3(sum.total_normal_frames / sum.elapsed_sec) : null;
  const impliedRefreshHzFromP50 = (normalRoundP50Dist && normalRoundP50Dist.p50 > 0) ? round3(1000 / normalRoundP50Dist.p50) : null;
  let throttlingAssessment = 'unknown';
  if (typeof measuredEffectiveFps === 'number') {
    if (measuredEffectiveFps > 75) throttlingAssessment = 'unthrottled_high_refresh_gt_75hz';
    else if (measuredEffectiveFps >= 45) throttlingAssessment = 'standard_60hz_band';
    else throttlingAssessment = 'low_cadence_or_throttled_lt_45hz';
  }

  return {
    unitStandard: 'MB (1 MB = 1,048,576 bytes)',
    label,
    environment,
    passed: true,
    hostBootId,
    evidenceBindingStatus,
    completedRounds: rounds.length,
    minRoundsRequired: minRounds,
    elapsedSec: round3(sum.elapsed_sec),
    minSecondsRequired: minSeconds,
    wallDurationSec: summaryRecord?.wallDurationSec ?? null,
    heartbeatCount: heartbeats.length,
    clockAlignment: {
      clockSource: isChromeEnv ? 'cdpTimestamp' : (environment === 'wechat-devtools' ? 'host_tMono_and_t' : 'none'),
      monotonicInversions: 0,
      wallClockInversions: environment === 'wechat-devtools' ? 0 : null,
      firstRoundDiffSec: firstRoundDiffSec !== null ? round3(firstRoundDiffSec) : null,
      maxRoundStepDiffSec: round3(maxRoundStepDiffSec),
      roundSpanDiffSec: round3(roundSpanDiffSec),
      roundToFinalTailDiffSec: roundToFinalTailDiffSec !== null ? round3(roundToFinalTailDiffSec) : null,
      gameElapsedSec: round3(sum.elapsed_sec),
      teardownTailMonoSec: teardownTailMonoSec !== null ? round3(teardownTailMonoSec) : null,
      teardownTailWallSec: teardownTailWallSec !== null ? round3(teardownTailWallSec) : null,
      maxHeartbeatGapSec: round3(maxHeartbeatGapSec),
      tolerances: environment === 'wechat-devtools'
        ? {
            firstRoundAbsSec: 0.10,
            roundStepAbsSec: 0.10,
            roundStepRelPct: 25,
            spanAbsSec: 0.25,
            spanRelPct: 8,
            wallVsMonoStepAbsSec: 0.10,
            wallVsMonoSpanAbsSec: 0.25,
            roundToFinalTailAbsSec: 0.15,
            roundToFinalTailRelPct: 30,
            baselineToFinalAbsSec: 0.25,
            finalToSummaryFlushMaxSec: 0.50,
            postFinalTeardownMaxSec: 2.00,
          }
        : {
            roundStepAbsSec: 1.5,
            roundStepRelPct: 25,
            spanAbsSec: 3.0,
            spanRelPct: 5,
            maxHeartbeatGapSec: 30.0,
          },
    },
    frameRateObservability: {
      effectiveElapsedSec: round3(sum.elapsed_sec),
      totalNormalFrames: sum.total_normal_frames,
      totalSwitchFrames: sum.total_switch_frames,
      totalReclaimFrames: sum.total_reclaim_frames,
      totalAllFrames,
      measuredEffectiveFps,
      measuredNormalFps,
      normalFrameDeltaP50Ms: normalRoundP50Dist ? normalRoundP50Dist.p50 : null,
      normalFrameDeltaP95Ms: normalRoundP95Dist ? normalRoundP95Dist.p95 : null,
      normalFrameDeltaP99Ms: normalRoundP99Dist ? normalRoundP99Dist.p99 : null,
      impliedRefreshHzFromP50,
      throttlingAssessment,
      comparabilityNote: 'Soak pass/fail is governed by lifecycle balance, round count, duration, and memory invariants — never raw FPS; performance conclusions come exclusively from cadence-matched alternating A/B pairs.',
    },
    scenarioCounts,
    dualScriptVerifiedRounds,
    finalFrame: fin.main_loop_frame,
    totalScriptCreates: fin.native_script_creates,
    totalScriptFrees: fin.native_script_frees,
    finalHostOnlyClean: true,
    finalReclaimFrames: fin.final_reclaim_frames,
    peakWasmHeapMB: round3(Math.max(sum.peak_wasm_heap_mb || 0, ...wasmHeapMBSeries)),
    jsHeapBaselineSource: baselineRec.jsHeap?.available ? 'GODOTCSX_SOAK_BASELINE' : 'unavailable',
    jsHeapFinalSource: finalRec.jsHeap?.available ? 'GODOTCSX_SOAK_FINAL' : 'unavailable',
    mainPageJsHeapBaselineSource: environment === 'chrome-dedicated-worker-minigame' ? 'GODOTCSX_SOAK_BASELINE' : null,
    mainPageJsHeapFinalSource: environment === 'chrome-dedicated-worker-minigame' ? 'GODOTCSX_SOAK_FINAL' : null,
    jsHeapPeakAllSamplesMB: summaryRecord?.peakJsHeapUsedMB ?? null,
    jsHeapPeakRoundPointsMB: trends.jsHeapMB.available ? trends.jsHeapMB.overallPeak : null,
    workerJsHeapAvailability: environment === 'chrome-dedicated-worker-minigame'
      ? {
          available: workerJsHeapAvailableCount > 0,
          sampledRounds: workerJsHeapAvailableCount,
          peakUsedMB: workerJsHeapAvailableCount > 0 ? trends.jsHeapMB.overallPeak : null,
          unavailableReason: workerJsHeapAvailableCount > 0 ? null : workerJsHeapUnavailableReason,
        }
      : null,
    perRoundAllocDeltaMB: summarizeSeries(managedAllocDeltaMBSeries),
    strictlyRisingMetrics,
    trends,
    frameTiming: {
      totalNormalFrames: sum.total_normal_frames,
      totalSwitchFrames: sum.total_switch_frames,
      totalReclaimFrames: sum.total_reclaim_frames,
      recomputedNormalFrames,
      recomputedSwitchFrames,
      recomputedReclaimFrames,
      tailFrames: tail || null,
      exactTailReconciled: hasTailFrames,
      normalRoundP50DistributionMs: summarizeSeries(normalP50Series),
      normalRoundP95DistributionMs: summarizeSeries(normalP95Series),
      normalRoundP99DistributionMs: summarizeSeries(normalP99Series),
      slowestNormalFrameMs: round3(expectedSlowestNormalMs),
      slowestNormalRound: sum.slowest_normal_round,
      slowestSwitchFrameMs: round3(expectedSlowestSwitchMs),
      slowestSwitchRound: sum.slowest_switch_round,
      slowestReclaimFrameMs: round3(expectedSlowestReclaimMs),
      slowestReclaimRound: sum.slowest_reclaim_round,
      slowestSwitchOpMs: typeof sum.slowest_switch_op_ms === 'number' ? round3(sum.slowest_switch_op_ms) : null,
      slowestSwitchOpRound: typeof sum.slowest_switch_op_round === 'number' ? sum.slowest_switch_op_round : null,
      slowestSwitchOpPhase: sum.slowest_switch_op_phase || null,
      slowestReclaimOpMs: typeof sum.slowest_reclaim_op_ms === 'number' ? round3(sum.slowest_reclaim_op_ms) : null,
      slowestReclaimOpRound: typeof sum.slowest_reclaim_op_round === 'number' ? sum.slowest_reclaim_op_round : null,
      slowestReclaimOpPhase: sum.slowest_reclaim_op_phase || null,
    },
    postTouch: {
      required: requirePostTouch,
      verified: postTouchPassSeen,
      csharpTouchSeen,
      hudTouchSeen,
      generation: postTouchGen,
      round: postTouchRound,
    },
    postGc: postGcSummary,
  };
}

function medianOf(values) {
  const valid = values.filter(v => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!valid.length) return null;
  const mid = Math.floor(valid.length / 2);
  if (valid.length % 2 === 1) return round3(valid[mid]);
  return round3((valid[mid - 1] + valid[mid]) / 2);
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function resolveRawBenchmarkPath(rawFile, baseDir, evidenceRoot = null) {
  assert(typeof rawFile === 'string' && rawFile.trim().length > 0, 'Missing rawFile path on A/B pair entry');
  let candidate;
  if (path.isAbsolute(rawFile)) {
    candidate = path.resolve(rawFile);
  } else {
    // Prefer evidenceRoot / baseDir first so normal delivery directory relocation works seamlessly!
    const fromEvidence = evidenceRoot ? path.resolve(evidenceRoot, rawFile) : null;
    const fromBase = baseDir ? path.resolve(baseDir, rawFile) : null;
    const fromRepo = path.resolve(REPO_ROOT, rawFile);
    if (fromEvidence && fs.existsSync(fromEvidence)) candidate = fromEvidence;
    else if (fromBase && fs.existsSync(fromBase)) candidate = fromBase;
    else candidate = fromRepo;
  }
  assert(fs.existsSync(candidate), `Raw benchmark source file does not exist: ${candidate}`);

  if (evidenceRoot) {
    const realEvidenceRoot = fs.realpathSync.native(path.resolve(evidenceRoot));
    // Reject symlinks/junctions anywhere along the path pointing outside realEvidenceRoot!
    const realCandidate = fs.realpathSync.native(candidate);
    assert(
      isStrictChildPath(realEvidenceRoot, realCandidate),
      `Paired A/B raw evidence escapes delivery evidenceRoot (${realEvidenceRoot}): '${rawFile}' resolved to '${realCandidate}'`
    );
    // Also reject any intermediate symlink/reparse point between candidate and evidenceRoot!
    const absCandidate = path.resolve(candidate);
    if (isStrictChildPath(realEvidenceRoot, absCandidate)) {
      let walk = absCandidate;
      while (walk && walk.toLowerCase() !== realEvidenceRoot.toLowerCase()) {
        const st = fs.lstatSync(walk);
        assert(!st.isSymbolicLink(), `Paired A/B raw evidence traverses symlink/junction at '${walk}' (forbidden)`);
        const parent = path.dirname(walk);
        if (parent === walk) break;
        walk = parent;
      }
    } else {
      // candidate lexically pointed outside evidenceRoot (e.g. via symlink into root or sibling prefix)
      assert.fail(`Paired A/B raw evidence path '${rawFile}' is outside delivery evidenceRoot '${realEvidenceRoot}'`);
    }
    return realCandidate;
  }
  return fs.realpathSync.native(candidate);
}

function recomputeBenchmarkEntryFromRawFile(rawFilePath) {
  assert(fs.existsSync(rawFilePath), `Raw benchmark source file does not exist: ${rawFilePath}`);
  const rawRec = JSON.parse(fs.readFileSync(rawFilePath, 'utf8').replace(/^\uFEFF/, ''));
  const verified = verifyScriptBenchmarkRecord(rawRec, 'net10-aot-strip-eh-js', null);
  const engineConsole = (rawRec.events || []).find(ev =>
    ev && ev.type === 'console' && typeof ev.timestamp === 'number'
    && Array.isArray(ev.values) && ev.values.some(v => String(v).startsWith('Godot Engine v'))
  );
  assert(engineConsole, `Raw benchmark ${rawFilePath} missing 'Godot Engine v*' console event`);
  assert(rawRec.firstFrameMeasurement && typeof rawRec.firstFrameMeasurement.timeOrigin === 'number', `Raw benchmark ${rawFilePath} missing firstFrameMeasurement`);
  const beforeEngineMs = round3(engineConsole.timestamp - rawRec.firstFrameMeasurement.timeOrigin);
  const engineToFrameMs = round3(rawRec.firstFrameMeasurement.eventTimestamp - engineConsole.timestamp);
  const firstFrameMs = round3(
    typeof rawRec.firstFrameMs === 'number'
      ? rawRec.firstFrameMs
      : (rawRec.firstFrameMeasurement.eventTimestamp - rawRec.firstFrameMeasurement.timeOrigin)
  );

  const artifactsByName = {};
  for (const a of (rawRec.artifacts || [])) {
    if (a && a.name && a.sha256) artifactsByName[a.name] = String(a.sha256).toLowerCase();
  }
  assert(artifactsByName['godot.wasm'] && artifactsByName['godot.pck'], `Raw benchmark ${rawFilePath} missing godot.wasm/godot.pck artifact hashes`);

  return {
    beforeEngineMs,
    engineToFrameMs,
    firstFrameMs,
    scriptP50Ms: verified.scriptTreeMs.p50,
    scriptP95Ms: verified.scriptTreeMs.p95,
    scriptP99Ms: verified.scriptTreeMs.p99,
    frameDeltaP50Ms: verified.frameDeltaMs.p50,
    frameDeltaP95Ms: verified.frameDeltaMs.p95,
    frameDeltaP99Ms: verified.frameDeltaMs.p99,
    peakWasmMB: bytesToMB(rawRec.scriptBenchmark.peak_wasm_heap_bytes),
    artifactsByName,
  };
}

function analyzeFixedCadencePairedAb(pairs, options = {}) {
  const {
    minComparablePairs = 4,
    cadenceTolerancePct = 15,
    baselineLabel = 'stage1-015',
    candidateLabel = 'stage1-016',
    verifyRawSources = true,
    baseDir = REPO_ROOT,
    evidenceRoot = null,
    baselineWebDir = null,
    candidateWebDir = null,
  } = options;

  assert(Array.isArray(pairs) && pairs.length > 0, 'Expected non-empty pairs array for fixed-cadence A/B analysis');

  let expectedBaseWasmSha = null;
  let expectedBasePckSha = null;
  let expectedCandWasmSha = null;
  let expectedCandPckSha = null;
  if (baselineWebDir) {
    expectedBaseWasmSha = sha256File(path.join(baselineWebDir, 'godot.wasm'));
    expectedBasePckSha = sha256File(path.join(baselineWebDir, 'godot.pck'));
  }
  if (candidateWebDir) {
    expectedCandWasmSha = sha256File(path.join(candidateWebDir, 'godot.wasm'));
    expectedCandPckSha = sha256File(path.join(candidateWebDir, 'godot.pck'));
  }

  const metricSpecs = [
    { key: 'beforeEngineMs', unit: 'ms', tol: 0.05 },
    { key: 'engineToFrameMs', unit: 'ms', tol: 0.05 },
    { key: 'firstFrameMs', unit: 'ms', tol: 0.05 },
    { key: 'scriptP50Ms', unit: 'ms', tol: 0.02 },
    { key: 'scriptP95Ms', unit: 'ms', tol: 0.02 },
    { key: 'scriptP99Ms', unit: 'ms', tol: 0.02 },
    { key: 'frameDeltaP50Ms', unit: 'ms', tol: 0.02 },
    { key: 'frameDeltaP95Ms', unit: 'ms', tol: 0.02 },
    { key: 'frameDeltaP99Ms', unit: 'ms', tol: 0.02 },
    { key: 'peakWasmMB', unit: 'MB', tol: 0.005 },
  ];

  const comparablePairs = [];
  const cadenceMismatchedPairs = [];
  const seenPairNums = new Set();
  const seenRawPaths = new Set();
  const orderCounts = new Map();
  let prevOrder = null;

  for (let idx = 0; idx < pairs.length; idx++) {
    const pair = pairs[idx];
    assert(pair && typeof pair === 'object', `Pair index ${idx} is invalid`);
    assertPosInt(pair.pair, `Pair index ${idx} invalid pair number`);
    assert(!seenPairNums.has(pair.pair), `Duplicate pair number ${pair.pair} (reused pair detected)`);
    seenPairNums.add(pair.pair);

    // Order alternation check
    assert(typeof pair.order === 'string' && pair.order.includes('->'), `Pair ${pair.pair} missing valid order string`);
    if (prevOrder !== null) {
      assert.notEqual(pair.order, prevOrder, `Pair ${pair.pair} order '${pair.order}' did not alternate from previous pair '${prevOrder}'`);
    }
    prevOrder = pair.order;
    orderCounts.set(pair.order, (orderCounts.get(pair.order) || 0) + 1);

    const base = pair.baseline;
    const cand = pair.candidate;
    assert(base && cand && typeof base === 'object' && typeof cand === 'object', `Pair ${pair.pair} missing baseline or candidate measurements`);

    // Require every required metric field to be present & finite on both baseline and candidate!
    for (const { key } of metricSpecs) {
      assertFiniteNum(base[key], `Pair ${pair.pair} baseline missing or invalid ${key}`);
      assertFiniteNum(cand[key], `Pair ${pair.pair} candidate missing or invalid ${key}`);
    }
    assert(base.frameDeltaP50Ms > 0, `Pair ${pair.pair} baseline.frameDeltaP50Ms must be > 0 (got ${base.frameDeltaP50Ms})`);
    assert(cand.frameDeltaP50Ms > 0, `Pair ${pair.pair} candidate.frameDeltaP50Ms must be > 0 (got ${cand.frameDeltaP50Ms})`);

    if (verifyRawSources) {
      const baseRawPath = resolveRawBenchmarkPath(base.rawFile, baseDir, evidenceRoot);
      const candRawPath = resolveRawBenchmarkPath(cand.rawFile, baseDir, evidenceRoot);
      const normBase = baseRawPath.toLowerCase();
      const normCand = candRawPath.toLowerCase();
      assert.notEqual(normBase, normCand, `Pair ${pair.pair} candidate rawFile is identical to baseline rawFile (${baseRawPath})`);
      assert(!seenRawPaths.has(normBase), `Pair ${pair.pair} baseline rawFile reused across pairs: ${baseRawPath}`);
      assert(!seenRawPaths.has(normCand), `Pair ${pair.pair} candidate rawFile reused across pairs: ${candRawPath}`);
      seenRawPaths.add(normBase);
      seenRawPaths.add(normCand);

      const recomputedBase = recomputeBenchmarkEntryFromRawFile(baseRawPath);
      const recomputedCand = recomputeBenchmarkEntryFromRawFile(candRawPath);

      // Baseline and candidate MUST NOT be identical build artifacts!
      assert(
        recomputedBase.artifactsByName['godot.wasm'] !== recomputedCand.artifactsByName['godot.wasm']
        || recomputedBase.artifactsByName['godot.pck'] !== recomputedCand.artifactsByName['godot.pck'],
        `Pair ${pair.pair} baseline and candidate raw records point to identical godot.wasm & godot.pck hashes`
      );
      if (expectedBaseWasmSha) {
        assert.equal(recomputedBase.artifactsByName['godot.wasm'], expectedBaseWasmSha, `Pair ${pair.pair} baseline godot.wasm hash mismatch`);
        assert.equal(recomputedBase.artifactsByName['godot.pck'], expectedBasePckSha, `Pair ${pair.pair} baseline godot.pck hash mismatch`);
      }
      if (expectedCandWasmSha) {
        assert.equal(recomputedCand.artifactsByName['godot.wasm'], expectedCandWasmSha, `Pair ${pair.pair} candidate godot.wasm hash mismatch`);
        assert.equal(recomputedCand.artifactsByName['godot.pck'], expectedCandPckSha, `Pair ${pair.pair} candidate godot.pck hash mismatch`);
      }

      for (const { key, tol } of metricSpecs) {
        assert(
          Math.abs(base[key] - recomputedBase[key]) <= tol,
          `Pair ${pair.pair} baseline.${key} (${base[key]}) disagrees with raw recomputed value (${recomputedBase[key]})`
        );
        assert(
          Math.abs(cand[key] - recomputedCand[key]) <= tol,
          `Pair ${pair.pair} candidate.${key} (${cand[key]}) disagrees with raw recomputed value (${recomputedCand[key]})`
        );
      }
    }

    const cadenceDiffPct = round3((Math.abs(cand.frameDeltaP50Ms - base.frameDeltaP50Ms) / base.frameDeltaP50Ms) * 100);
    const cadenceMatched = cadenceDiffPct <= cadenceTolerancePct;
    const baselineImpliedHz = round3(1000 / base.frameDeltaP50Ms);
    const candidateImpliedHz = round3(1000 / cand.frameDeltaP50Ms);
    const enriched = {
      ...pair,
      cadenceDiffPct,
      cadenceMatched,
      baselineImpliedHz,
      candidateImpliedHz,
      mismatchReason: cadenceMatched
        ? null
        : `Cadence mismatch (${cadenceDiffPct}% > ${cadenceTolerancePct}%): baseline ${base.frameDeltaP50Ms}ms (~${baselineImpliedHz} Hz) vs candidate ${cand.frameDeltaP50Ms}ms (~${candidateImpliedHz} Hz)`,
    };
    if (cadenceMatched) comparablePairs.push(enriched);
    else cadenceMismatchedPairs.push(enriched);
  }

  if (pairs.length >= 2) {
    assert.equal(orderCounts.size, 2, `A/B pairs must alternate across exactly 2 orders (found ${orderCounts.size}: ${[...orderCounts.keys()].join(', ')})`);
    const counts = [...orderCounts.values()];
    assert(Math.abs(counts[0] - counts[1]) <= 1, `A/B pair order counts are imbalanced: ${JSON.stringify(Object.fromEntries(orderCounts))}`);
  }

  assert(
    comparablePairs.length >= minComparablePairs,
    `Insufficient cadence-matched A/B pairs: got ${comparablePairs.length}, need >= ${minComparablePairs} (${cadenceMismatchedPairs.length} pairs mismatched cadence > ${cadenceTolerancePct}%)`
  );

  const metrics = {};
  const deltasOverFivePct = [];

  for (const { key, unit } of metricSpecs) {
    const baseVals = comparablePairs.map(p => p.baseline[key]);
    const candVals = comparablePairs.map(p => p.candidate[key]);
    const diffVals = comparablePairs.map(p => p.candidate[key] - p.baseline[key]);
    const diffPctVals = comparablePairs.map(p => p.baseline[key] !== 0
      ? (((p.candidate[key] - p.baseline[key]) / p.baseline[key]) * 100)
      : null);
    const slowerPairCount = diffVals.filter(d => d > 0).length;
    const fasterPairCount = diffVals.filter(d => d < 0).length;
    const baseMed = medianOf(baseVals);
    const candMed = medianOf(candVals);
    const pairDiffMed = medianOf(diffVals);
    const pairDiffPctMed = medianOf(diffPctVals);
    const exceedsFivePct = typeof pairDiffPctMed === 'number' && Math.abs(pairDiffPctMed) > 5.0;

    metrics[key] = {
      unit,
      baselineMedian: baseMed,
      candidateMedian: candMed,
      perPairDiffMedian: pairDiffMed,
      perPairDiffMedianPct: pairDiffPctMed,
      slowerPairCount,
      fasterPairCount,
      comparablePairCount: comparablePairs.length,
      exceedsFivePct,
    };
    if (exceedsFivePct) {
      deltasOverFivePct.push({
        metric: key,
        unit,
        baselineMedian: baseMed,
        candidateMedian: candMed,
        perPairDiffMedian: pairDiffMed,
        perPairDiffMedianPct: pairDiffPctMed,
        slowerPairCount,
        comparablePairCount: comparablePairs.length,
      });
    }
  }

  return {
    unitStandard: 'MB (1 MB = 1,048,576 bytes)',
    baselineLabel,
    candidateLabel,
    cadenceTolerancePct,
    rawSourcesRecomputed: verifyRawSources,
    totalPairsRun: pairs.length,
    comparablePairCount: comparablePairs.length,
    cadenceMismatchedPairCount: cadenceMismatchedPairs.length,
    orderBalance: Object.fromEntries(orderCounts),
    metrics,
    deltasOverFivePct,
    comparablePairs,
    cadenceMismatchedPairs,
  };
}

if (require.main === module) {
  const cmd = process.argv[2];
  if (cmd === 'soak') {
    const ndjsonPath = process.argv[3];
    const opts = {
      label: 'scene-soak',
      environment: 'desktop-web-chrome',
      minRounds: 300,
      minSeconds: 600,
      requireJsHeap: false,
      requirePostTouch: false,
      requirePostGc: true,
      requireDualScript: false,
      requireTailReconcile: false,
      memoryDiagnostics: [],
    };
    let summaryPath = null;
    let preflightPath = null;
    for (let i = 4; i < process.argv.length; i++) {
      const a = process.argv[i];
      if (a === '--label') opts.label = process.argv[++i];
      else if (a === '--env') opts.environment = process.argv[++i];
      else if (a === '--min-rounds') opts.minRounds = Number(process.argv[++i]);
      else if (a === '--min-seconds') opts.minSeconds = Number(process.argv[++i]);
      else if (a === '--summary') summaryPath = process.argv[++i];
      else if (a === '--web-dir') opts.webDir = process.argv[++i];
      else if (a === '--preflight') preflightPath = process.argv[++i];
      else if (a === '--raw-capture') opts.rawCapturePath = process.argv[++i];
      else if (a === '--memory-diagnostic') opts.memoryDiagnostics.push(process.argv[++i]);
      else if (a === '--require-js-heap') opts.requireJsHeap = true;
      else if (a === '--require-post-touch') opts.requirePostTouch = true;
      else if (a === '--no-post-gc') opts.requirePostGc = false;
      else if (a === '--require-dual-script') opts.requireDualScript = true;
      else if (a === '--require-tail-reconcile') opts.requireTailReconcile = true;
      else if (a === '--require-evidence-binding') opts.requireEvidenceBinding = true;
      else if (a === '--max-low-water-mb') opts.maxLowWaterMemoryGrowthMB = Number(process.argv[++i]);
      else if (a === '--max-low-water-resource') opts.maxLowWaterResourceGrowth = Number(process.argv[++i]);
    }
    if (summaryPath) {
      opts.summaryRecord = JSON.parse(fs.readFileSync(summaryPath, 'utf8').replace(/^\uFEFF/, ''));
    }
    if (preflightPath) {
      opts.preflightRecord = JSON.parse(fs.readFileSync(preflightPath, 'utf8').replace(/^\uFEFF/, ''));
    }
    const res = verifySceneSoakRun(ndjsonPath, opts);
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === 'paired-ab') {
    const inputPath = process.argv[3];
    let minPairs = 4;
    let baselineWebDir = null;
    let candidateWebDir = null;
    let evidenceRoot = null;
    let argStart = 4;
    if (process.argv[4] && !process.argv[4].startsWith('--')) {
      minPairs = Number(process.argv[4]);
      argStart = 5;
    }
    for (let i = argStart; i < process.argv.length; i++) {
      const a = process.argv[i];
      if (a === '--min-pairs') minPairs = Number(process.argv[++i]);
      else if (a === '--baseline-web-dir') baselineWebDir = process.argv[++i];
      else if (a === '--candidate-web-dir') candidateWebDir = process.argv[++i];
      else if (a === '--evidence-root') evidenceRoot = process.argv[++i];
    }
    const raw = JSON.parse(fs.readFileSync(inputPath, 'utf8').replace(/^\uFEFF/, ''));
    const pairs = Array.isArray(raw) ? raw : raw.pairs;
    const resolvedInputDir = path.dirname(path.resolve(inputPath));
    const res = analyzeFixedCadencePairedAb(pairs, {
      minComparablePairs: minPairs,
      verifyRawSources: true,
      baseDir: resolvedInputDir,
      evidenceRoot: evidenceRoot ? path.resolve(evidenceRoot) : resolvedInputDir,
      baselineWebDir,
      candidateWebDir,
    });
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.error('Usage: node verify-stage1-016.cjs <soak|paired-ab> ...');
    process.exit(2);
  }
}

module.exports = {
  verifySceneSoakRun,
  analyzeFixedCadencePairedAb,
  analyzeThreeEqualWindows,
  summarizeSeries,
  parseNdjsonRecords,
};
