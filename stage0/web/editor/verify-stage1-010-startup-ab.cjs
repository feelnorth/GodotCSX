'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {
  verifyWeChatRuntimeLog,
  verifyStartupTimeline,
} = require('../../minigame/wechat-devtools-lib.cjs');

function roundMs(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Number(value.toFixed(3)) : null;
}

function summarizeSeries(values) {
  const nums = values.filter(v => typeof v === 'number' && Number.isFinite(v));
  assert(nums.length > 0, 'Cannot summarize empty numeric series');
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const mean = sorted.reduce((acc, v) => acc + v, 0) / sorted.length;
  return {
    count: sorted.length,
    minMs: roundMs(sorted[0]),
    medianMs: roundMs(median),
    maxMs: roundMs(sorted[sorted.length - 1]),
    rangeMs: roundMs(sorted[sorted.length - 1] - sorted[0]),
    meanMs: roundMs(mean),
  };
}

function summarizeGroup(rounds) {
  const pick = fn => summarizeSeries(rounds.map(fn));
  return {
    rounds: rounds.length,
    firstFrameMs: pick(r => r.milestonesMs.firstFrameMs),
    queueFreeMs: pick(r => r.milestonesMs.queueFreeMs),
    subpackageGodotMs: pick(r => r.phases.subpackage_godot.durationMs),
    subpackageAssetsMs: pick(r => r.phases.subpackage_assets.durationMs),
    pckReadMs: pick(r => r.phases.pck_read.durationMs),
    wasmInstantiateMs: pick(r => r.phases.wasm_instantiate.durationMs),
    wasmReadyMs: pick(r => r.milestonesMs.wasmReadyMs),
    pckMountMs: pick(r => r.phases.pck_mount.durationMs),
    callMainMs: pick(r => r.phases.call_main.durationMs),
    aotInitMs: pick(r => r.phases.aot_init.durationMs),
    captureOverheadAtFirstFrameMs: pick(r => r.captureOverheadAtFirstFrameMs),
    captureOverheadAtQueueFreeMs: pick(r => r.captureOverheadAtQueueFreeMs),
    netFirstFrameMs: pick(r => r.netFirstFrameMs),
    netQueueFreeMs: pick(r => r.netQueueFreeMs),
  };
}

function computeDelta(candidateStats, controlStats) {
  const deltaEntry = (cand, ctrl) => {
    const deltaMedianMs = roundMs(cand.medianMs - ctrl.medianMs);
    const deltaPercent = ctrl.medianMs > 0 ? Number((((cand.medianMs - ctrl.medianMs) / ctrl.medianMs) * 100).toFixed(2)) : null;
    return {
      controlMedianMs: ctrl.medianMs,
      candidateMedianMs: cand.medianMs,
      baselineMedianMs: ctrl.medianMs,
      optimizedMedianMs: cand.medianMs,
      deltaMedianMs,
      deltaPercent,
      controlRangeMs: [ctrl.minMs, ctrl.maxMs],
      candidateRangeMs: [cand.minMs, cand.maxMs],
      baselineRangeMs: [ctrl.minMs, ctrl.maxMs],
      optimizedRangeMs: [cand.minMs, cand.maxMs],
    };
  };
  return {
    firstFrameMs: deltaEntry(candidateStats.firstFrameMs, controlStats.firstFrameMs),
    queueFreeMs: deltaEntry(candidateStats.queueFreeMs, controlStats.queueFreeMs),
    wasmReadyMs: deltaEntry(candidateStats.wasmReadyMs, controlStats.wasmReadyMs),
    callMainMs: deltaEntry(candidateStats.callMainMs, controlStats.callMainMs),
    aotInitMs: deltaEntry(candidateStats.aotInitMs, controlStats.aotInitMs),
    captureOverheadAtFirstFrameMs: deltaEntry(candidateStats.captureOverheadAtFirstFrameMs, controlStats.captureOverheadAtFirstFrameMs),
    captureOverheadAtQueueFreeMs: deltaEntry(candidateStats.captureOverheadAtQueueFreeMs, controlStats.captureOverheadAtQueueFreeMs),
    netFirstFrameMs: deltaEntry(candidateStats.netFirstFrameMs, controlStats.netFirstFrameMs),
    netQueueFreeMs: deltaEntry(candidateStats.netQueueFreeMs, controlStats.netQueueFreeMs),
  };
}

function classifyArm(experimentKind, startupMode, flushMode) {
  if (experimentKind === 'runtime-ab') {
    if (startupMode === 'sequential' || startupMode === 'baseline' || startupMode === 'legacy-baseline') {
      return { arm: 'control', label: startupMode };
    }
    if (startupMode === 'experimental-parallel' || startupMode === 'optimized') {
      return { arm: 'candidate', label: startupMode };
    }
    assert.fail(`Invalid runtime-ab startupMode '${startupMode}'`);
  }
  if (experimentKind === 'capture-ab') {
    if (flushMode === 'urgent-all') return { arm: 'control', label: 'urgent-all' };
    if (flushMode === 'coalesced') return { arm: 'candidate', label: 'coalesced' };
    assert.fail(`Invalid capture-ab flushMode '${flushMode}'`);
  }
  assert.fail(`Unsupported experimentKind '${experimentKind}' (expected 'runtime-ab' or 'capture-ab')`);
}

function verifyStartupAbRuns({
  captureFiles,
  preflight,
  minRoundsPerMode = 3,
  experimentKind = 'runtime-ab',
  repoRoot = null,
}) {
  assert(['runtime-ab', 'capture-ab'].includes(experimentKind), `Invalid experimentKind: ${experimentKind}`);
  assert(
    Array.isArray(captureFiles) && captureFiles.length >= minRoundsPerMode * 2 && captureFiles.length % 2 === 0,
    `Expected an even count >= ${minRoundsPerMode * 2} alternating startup capture files, got ${captureFiles?.length || 0}`
  );
  assert(preflight && preflight.status === 'passed', 'Valid preflight report is required');

  const seenRunIds = new Set();
  const seenFiles = new Set();
  const parsedRounds = [];
  let prevCapturedAtMs = -Infinity;
  let prevArm = null;
  let expectedControlLabel = null;
  let expectedCandidateLabel = null;

  for (let i = 0; i < captureFiles.length; i++) {
    const absPath = path.resolve(captureFiles[i]);
    assert(!seenFiles.has(absPath), `Duplicate startup capture file reused: ${absPath}`);
    seenFiles.add(absPath);
    assert(fs.existsSync(absPath), `Missing startup capture file: ${absPath}`);
    const raw = JSON.parse(fs.readFileSync(absPath, 'utf8').replace(/^\uFEFF/, ''));

    assert(raw.runId && !seenRunIds.has(raw.runId), `Duplicate or missing runId in startup capture: ${raw.runId}`);
    seenRunIds.add(raw.runId);
    assert(raw.diagnosticWrapperOptions && typeof raw.diagnosticWrapperOptions === 'object', `Missing diagnosticWrapperOptions in ${absPath}`);
    assert.notEqual(raw.diagnosticWrapperOptions.interactiveProbe, true, `Startup A/B capture must not run interactiveProbe (${absPath})`);

    const startupMode = raw.diagnosticWrapperOptions.startupMode;
    const flushMode = raw.diagnosticWrapperOptions.flushMode;
    assert(typeof startupMode === 'string' && startupMode.length > 0, `Missing startupMode in ${absPath}`);
    assert(flushMode === 'coalesced' || flushMode === 'urgent-all', `Invalid flushMode '${flushMode}' in ${absPath}`);

    const { arm, label } = classifyArm(experimentKind, startupMode, flushMode);
    if (i === 0) {
      assert.equal(arm, 'control', `Startup A/B sequence must begin with control arm; got '${label}' at index 0`);
    }
    if (prevArm !== null) {
      assert.notEqual(arm, prevArm, `Startup A/B captures must alternate control/candidate; found two '${arm}' runs in a row at index ${i}`);
    }
    prevArm = arm;

    if (arm === 'control') {
      if (expectedControlLabel === null) expectedControlLabel = label;
      assert.equal(label, expectedControlLabel, `Inconsistent control arm label '${label}' vs '${expectedControlLabel}' at index ${i}`);
    } else {
      if (expectedCandidateLabel === null) expectedCandidateLabel = label;
      assert.equal(label, expectedCandidateLabel, `Inconsistent candidate arm label '${label}' vs '${expectedCandidateLabel}' at index ${i}`);
    }

    const capturedMs = Date.parse(raw.capturedAt);
    assert(!Number.isNaN(capturedMs), `Invalid capturedAt in ${absPath}`);
    assert(capturedMs >= prevCapturedAtMs, `Startup capture timestamps must be chronological at index ${i}`);
    prevCapturedAtMs = capturedMs;

    const verified = verifyWeChatRuntimeLog({
      logInput: raw,
      preflight,
      targetEnvironment: 'wechat-devtools',
    });
    assert.equal(verified.status, 'passed');
    assert.equal(verified.diagnosticDiskVerified, true);
    const tl = verifyStartupTimeline(raw.lines, { requireTimeline: true });
    assert.equal(tl.startupMode, startupMode, `Timeline startupMode '${tl.startupMode}' mismatches wrapper startupMode '${startupMode}'`);

    // Strictly require complete numeric captureOverhead metrics (NEVER silently default missing overhead to 0!).
    const cap = raw.captureOverhead;
    assert(cap && typeof cap === 'object', `Missing captureOverhead object in ${absPath}`);
    assert.equal(cap.flushMode, flushMode, `captureOverhead.flushMode '${cap.flushMode}' disagrees with wrapper flushMode '${flushMode}' in ${absPath}`);
    assert(
      typeof cap.persistSyncCount === 'number' && Number.isFinite(cap.persistSyncCount) && cap.persistSyncCount >= 1,
      `Missing or invalid captureOverhead.persistSyncCount in ${absPath}`
    );
    assert(
      typeof cap.persistSyncTotalMs === 'number' && Number.isFinite(cap.persistSyncTotalMs) && cap.persistSyncTotalMs >= 0,
      `Missing or invalid captureOverhead.persistSyncTotalMs in ${absPath}`
    );
    assert(
      cap.atFirstFrame && typeof cap.atFirstFrame.persistSyncTotalMs === 'number' && Number.isFinite(cap.atFirstFrame.persistSyncTotalMs)
      && typeof cap.atFirstFrame.persistSyncCount === 'number' && Number.isFinite(cap.atFirstFrame.persistSyncCount),
      `Missing required captureOverhead.atFirstFrame numeric metrics in ${absPath} (never default to 0)`
    );
    assert(
      cap.atQueueFree && typeof cap.atQueueFree.persistSyncTotalMs === 'number' && Number.isFinite(cap.atQueueFree.persistSyncTotalMs)
      && typeof cap.atQueueFree.persistSyncCount === 'number' && Number.isFinite(cap.atQueueFree.persistSyncCount),
      `Missing required captureOverhead.atQueueFree numeric metrics in ${absPath} (never default to 0)`
    );

    const atFfMs = cap.atFirstFrame.persistSyncTotalMs;
    const atQfMs = cap.atQueueFree.persistSyncTotalMs;
    const atFfCount = cap.atFirstFrame.persistSyncCount;
    const atQfCount = cap.atQueueFree.persistSyncCount;

    parsedRounds.push({
      order: i + 1,
      roundPair: Math.floor(i / 2) + 1,
      arm,
      armLabel: label,
      mode: startupMode,
      flushMode,
      toastOnEveryLog: Boolean(tl.toastOnEveryLog),
      parallelWasmAndAssets: Boolean(tl.parallelWasmAndAssets),
      warmthClass: i < 2 ? 'round1-initial-pair' : 'warm-ide-pair',
      runId: raw.runId,
      capturedAt: raw.capturedAt,
      devtoolsVersion: verified.devtoolsVersion,
      baseLibVersion: verified.baseLibVersion,
      audioDriver: verified.audioDriver,
      memoryBaselineMB: verified.memoryBaselineMB,
      memoryPeriodicSampleCount: verified.memoryPeriodicSampleCount,
      peakWasmMemoryMB: verified.peakWasmMemoryMB,
      captureFile: repoRoot ? path.relative(repoRoot, absPath).split(path.sep).join('/') : absPath,
      milestonesMs: tl.milestonesMs,
      phases: tl.phases,
      captureOverheadAtFirstFrameCount: atFfCount,
      captureOverheadAtFirstFrameMs: roundMs(atFfMs),
      captureOverheadAtQueueFreeCount: atQfCount,
      captureOverheadAtQueueFreeMs: roundMs(atQfMs),
      totalPersistSyncCount: cap.persistSyncCount,
      totalPersistSyncMs: roundMs(cap.persistSyncTotalMs),
      netFirstFrameMs: roundMs(Math.max(0, tl.milestonesMs.firstFrameMs - atFfMs)),
      netQueueFreeMs: roundMs(Math.max(0, tl.milestonesMs.queueFreeMs - atQfMs)),
    });
  }

  // Strictly enforce matched experimental controls!
  const devtoolsVersions = [...new Set(parsedRounds.map(r => r.devtoolsVersion).filter(Boolean))];
  const baseLibVersions = [...new Set(parsedRounds.map(r => r.baseLibVersion).filter(Boolean))];
  const flushModes = [...new Set(parsedRounds.map(r => r.flushMode))];
  const startupModes = [...new Set(parsedRounds.map(r => r.mode))];
  const toastPolicies = [...new Set(parsedRounds.map(r => r.toastOnEveryLog))];

  assert.equal(devtoolsVersions.length, 1, `All A/B rounds must use the same devtoolsVersion (found: ${devtoolsVersions.join(', ')})`);
  assert.equal(baseLibVersions.length, 1, `All A/B rounds must use the same baseLibVersion (found: ${baseLibVersions.join(', ')})`);

  if (experimentKind === 'runtime-ab') {
    assert.equal(
      flushModes.length,
      1,
      `Runtime A/B requires identical flushMode across all rounds to prevent capture-overhead confounding (found: ${flushModes.join(', ')})`
    );
    assert.equal(
      toastPolicies.length,
      1,
      `Runtime A/B requires identical toast policy across all rounds to isolate parallel vs sequential instantiation (found toastOnEveryLog=${toastPolicies.join(', ')})`
    );
  } else if (experimentKind === 'capture-ab') {
    assert.equal(
      startupModes.length,
      1,
      `Capture-overhead A/B requires identical startupMode across all rounds (found: ${startupModes.join(', ')})`
    );
  }

  const controlRounds = parsedRounds.filter(r => r.arm === 'control');
  const candidateRounds = parsedRounds.filter(r => r.arm === 'candidate');
  assert(controlRounds.length >= minRoundsPerMode, `Need >= ${minRoundsPerMode} control rounds, got ${controlRounds.length}`);
  assert(candidateRounds.length >= minRoundsPerMode, `Need >= ${minRoundsPerMode} candidate rounds, got ${candidateRounds.length}`);
  assert.equal(controlRounds.length, candidateRounds.length, 'Unbalanced control/candidate round counts');

  const pairDeltas = [];
  for (let p = 0; p < controlRounds.length; p++) {
    const ctrl = controlRounds[p];
    const cand = candidateRounds[p];
    pairDeltas.push({
      pair: p + 1,
      controlRunId: ctrl.runId,
      candidateRunId: cand.runId,
      controlFirstFrameMs: ctrl.milestonesMs.firstFrameMs,
      candidateFirstFrameMs: cand.milestonesMs.firstFrameMs,
      firstFrameDeltaMs: roundMs(cand.milestonesMs.firstFrameMs - ctrl.milestonesMs.firstFrameMs),
      controlQueueFreeMs: ctrl.milestonesMs.queueFreeMs,
      candidateQueueFreeMs: cand.milestonesMs.queueFreeMs,
      queueFreeDeltaMs: roundMs(cand.milestonesMs.queueFreeMs - ctrl.milestonesMs.queueFreeMs),
    });
  }

  const controlStats = summarizeGroup(controlRounds);
  const candidateStats = summarizeGroup(candidateRounds);
  const deltaAll = computeDelta(candidateStats, controlStats);

  const warmControlRounds = controlRounds.slice(1);
  const warmCandidateRounds = candidateRounds.slice(1);
  const warmComparison = (warmControlRounds.length >= 2 && warmCandidateRounds.length >= 2)
    ? {
        control: summarizeGroup(warmControlRounds),
        candidate: summarizeGroup(warmCandidateRounds),
        baseline: summarizeGroup(warmControlRounds),
        optimized: summarizeGroup(warmCandidateRounds),
        deltaCandidateMinusControl: computeDelta(summarizeGroup(warmCandidateRounds), summarizeGroup(warmControlRounds)),
      }
    : null;

  const firstFrameNonOverlapping = candidateStats.firstFrameMs.maxMs < controlStats.firstFrameMs.minMs;
  const queueFreeNonOverlapping = candidateStats.queueFreeMs.maxMs < controlStats.queueFreeMs.minMs;
  const everyPairFirstFrameFaster = pairDeltas.every(p => p.firstFrameDeltaMs < 0);
  const everyPairQueueFreeFaster = pairDeltas.every(p => p.queueFreeDeltaMs < 0);
  const gainEstablished = deltaAll.firstFrameMs.deltaMedianMs < 0
    && deltaAll.queueFreeMs.deltaMedianMs < 0
    && firstFrameNonOverlapping
    && everyPairFirstFrameFaster;

  return {
    schema: 2,
    experimentKind,
    experimentStatus: 'passed',
    status: 'passed',
    gainEstablished,
    verdict: gainEstablished ? 'gain_established' : 'no_stable_gain_established',
    verifiedAt: new Date().toISOString(),
    sourcePackageFingerprint: preflight.packageFingerprint,
    controlArm: expectedControlLabel,
    candidateArm: expectedCandidateLabel,
    matchedFlushMode: flushModes.length === 1 ? flushModes[0] : null,
    matchedStartupMode: startupModes.length === 1 ? startupModes[0] : null,
    matchedToastOnEveryLog: toastPolicies.length === 1 ? toastPolicies[0] : null,
    roundsPerMode: controlRounds.length,
    totalRounds: parsedRounds.length,
    devtoolsVersion: devtoolsVersions[0],
    devtoolsVersions,
    baseLibVersion: baseLibVersions[0],
    baseLibVersions,
    warmthNote: 'All rounds ran in the same WeChat DevTools simulator session on the same machine without clearing simulator cache, using fresh unique staged directories and unique USER_DATA_PATH session files; Round 1 vs warm Rounds 2-3 are reported both combined and separately.',
    pairDeltas,
    rangeOverlap: {
      firstFrameNonOverlapping,
      queueFreeNonOverlapping,
      everyPairFirstFrameFaster,
      everyPairQueueFreeFaster,
    },
    allRounds: {
      control: controlStats,
      candidate: candidateStats,
      baseline: controlStats,
      optimized: candidateStats,
      deltaCandidateMinusControl: deltaAll,
      deltaOptimizedMinusBaseline: deltaAll,
    },
    warmRoundsOnly: warmComparison,
    strictNonOverlappingImprovement: gainEstablished,
    rounds: parsedRounds,
  };
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  let experimentKind = 'runtime-ab';
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--kind') experimentKind = argv[++i];
    else positional.push(argv[i]);
  }
  const [preflightPath, ...captureFiles] = positional;
  if (!preflightPath || captureFiles.length < 2) {
    throw new Error('Usage: node verify-stage1-010-startup-ab.cjs [--kind runtime-ab|capture-ab] <preflight.json> <capture1.json> <capture2.json> ...');
  }
  const preflight = JSON.parse(fs.readFileSync(path.resolve(preflightPath), 'utf8').replace(/^\uFEFF/, ''));
  const summary = verifyStartupAbRuns({ captureFiles, preflight, experimentKind });
  console.log(JSON.stringify(summary, null, 2));
}

module.exports = { verifyStartupAbRuns, summarizeSeries, summarizeGroup, computeDelta };
