'use strict';

const fs = require('node:fs');
const assert = require('node:assert/strict');
const { requestedMethods } = require('../../tools/godot-api-subset.cjs');
const { FORBIDDEN_STAGE0_PROBE_MARKERS } = require('./verify-stage2-002.cjs');

function extractLines(recordOrLines) {
  if (Array.isArray(recordOrLines)) return recordOrLines.map(String);
  if (recordOrLines && Array.isArray(recordOrLines.lines)) return recordOrLines.lines.map(String);
  if (recordOrLines && Array.isArray(recordOrLines.events)) {
    return recordOrLines.events
      .filter(e => e && e.type === 'console' && Array.isArray(e.values))
      .flatMap(e => e.values.map(String));
  }
  return [];
}

const BYTES_PER_MB = 1048576;
const EXPECTED_API_METHOD_COUNT = requestedMethods.length;

const REQUIRED_FIVE_SCENES = [
  'scenes/title_menu.tscn',
  'scenes/battle_arena.tscn',
  'scenes/enemy_unit.tscn',
  'scenes/loot_orb.tscn',
  'scenes/result_summary.tscn',
];

const REQUIRED_BUSINESS_SCRIPTS = [
  'StarfallVanguard.TitleMenuController',
  'StarfallVanguard.BattleArenaController',
  'StarfallVanguard.BattleHudController',
  'StarfallVanguard.Entities.EnemyUnit',
  'StarfallVanguard.Entities.LootOrb',
  'StarfallVanguard.ResultSummaryController',
];

function toMB(bytes, digits = 3) {
  return Number((Number(bytes || 0) / BYTES_PER_MB).toFixed(digits));
}

function parseTitleMarker(lines, label) {
  const titleLines = lines.filter(l => l.includes('GODOTCSX_GAME_TITLE=PASS '));
  assert(titleLines.length > 0, `${label}: missing GODOTCSX_GAME_TITLE=PASS`);
  const last = titleLines[titleLines.length - 1];
  const m = last.match(
    /config_version=(\d+)\s+multiplier=([0-9.]+)\s+banner=(\S+)\s+total_gold=(\d+)\s+best_score=(\d+)\s+total_waves=(\d+)\s+runs_completed=(\d+)\s+loaded_prev=([01])/
  );
  assert(m, `${label}: malformed GODOTCSX_GAME_TITLE line: ${last}`);
  return {
    configVersion: Number(m[1]),
    multiplier: Number(m[2]),
    banner: m[3],
    totalGold: Number(m[4]),
    bestScore: Number(m[5]),
    totalWaves: Number(m[6]),
    runsCompleted: Number(m[7]),
    loadedPrev: Number(m[8]),
    titleEventCount: titleLines.length,
  };
}

function parseReleaseCompleteMarker(lines, label) {
  const line = lines.find(l => l.includes('GODOTCSX_COMMERCIAL_RELEASE_COMPLETE=PASS '));
  assert(line, `${label}: missing GODOTCSX_COMMERCIAL_RELEASE_COMPLETE=PASS`);
  const getNum = key => {
    const m = line.match(new RegExp(`\\b${key}=([0-9.]+)\\b`));
    assert(m, `${label}: missing ${key} in GODOTCSX_COMMERCIAL_RELEASE_COMPLETE`);
    return Number(m[1]);
  };
  const bannerMatch = line.match(/\bbanner=(\S+)/);
  assert(bannerMatch, `${label}: missing banner in GODOTCSX_COMMERCIAL_RELEASE_COMPLETE`);
  return {
    rounds: getNum('rounds'),
    configVersion: getNum('config_version'),
    multiplier: getNum('multiplier'),
    banner: bannerMatch[1],
    totalGold: getNum('total_gold'),
    bestScore: getNum('best_score'),
    totalWaves: getNum('total_waves'),
    runsCompleted: getNum('runs_completed'),
    activeScripts: getNum('active_scripts'),
    activeGcHandles: getNum('active_gchandles'),
    pendingWaiters: getNum('pending_waiters'),
    pendingTasks: getNum('pending_tasks'),
    activeCts: getNum('active_cts'),
    unobservedExceptions: getNum('unobserved_exceptions'),
    steadyAllocFrames: getNum('steady_alloc_frames'),
    steadyAllocMaxBytes: getNum('steady_alloc_max_bytes'),
    steadyAllocAvgMBPerFrame: getNum('steady_alloc_avg_mb'),
    steadyAllocMaxMBPerFrame: getNum('steady_alloc_max_mb'),
    lifecyclePauses: getNum('lifecycle_pauses'),
    lifecycleResumes: getNum('lifecycle_resumes'),
  };
}

function verifyCommercialGameRun(recordOrLines, {
  label = 'commercial-game',
  minRounds = 1,
  expectedConfigVersion = 1,
  expectedMultiplier = 1.0,
  expectedBanner = '星陨先锋-S1-常规演练',
  expectedWavesPerRun = 2,
  expectedInitialLoadedPrev = null,
  requireLifecycle = false,
  expectedDataPatchStatus = null,
  expectedDataPatchReason = null,
  maxSteadyAllocBytesPerFrame = 0,
  expectedMethodCount = EXPECTED_API_METHOD_COUNT,
} = {}) {
  const lines = extractLines(recordOrLines);
  assert(lines.length > 0, `${label}: empty console log`);

  for (const forbidden of FORBIDDEN_STAGE0_PROBE_MARKERS) {
    assert(
      !lines.some(l => l.includes(forbidden)),
      `${label}: commercial game log contains forbidden Stage 0/1 internal probe marker '${forbidden}'`
    );
  }
  assert(
    !lines.some(l => /GODOTCSX_\S*=FAIL\b/.test(l)),
    `${label}: detected fatal GODOTCSX_*=FAIL line`
  );

  assert(
    lines.some(l => l.includes('GODOTCSX_COMMERCIAL_MODE=PASS entry_scene=res://scenes/title_menu.tscn assembly=StarfallVanguard')),
    `${label}: missing StarfallVanguard commercial boot marker`
  );
  assert(lines.some(l => l.includes('GODOTCSX_MONO_UNMANAGED_ENTRY=PASS')), `${label}: missing GODOTCSX_MONO_UNMANAGED_ENTRY=PASS`);
  assert(lines.some(l => l.includes('GODOTCSX_GODOT_HOST_BOOT=PASS')), `${label}: missing GODOTCSX_GODOT_HOST_BOOT=PASS`);
  assert(lines.some(l => l.includes('GODOTCSX_FIRST_FRAME=PASS')), `${label}: missing GODOTCSX_FIRST_FRAME=PASS`);

  const apiLine = lines.find(l => l.includes('GODOTCSX_API_TABLE=PASS methods='));
  assert(apiLine, `${label}: missing GODOTCSX_API_TABLE=PASS methods=<N>`);
  const apiMatch = apiLine.match(/GODOTCSX_API_TABLE=PASS methods=(\d+)\b/);
  assert(apiMatch && Number(apiMatch[1]) === expectedMethodCount, `${label}: expected ${expectedMethodCount} API methods, got ${apiLine}`);

  const aotLine = lines.find(l => l.includes('GODOTCSX_AOT_REGISTERED_COUNT='));
  assert(aotLine && /managed=1\b/.test(aotLine), `${label}: missing AOT registration with managed=1`);

  // Verify data patch outcome if requested
  if (expectedDataPatchStatus === 'APPLIED') {
    assert(lines.some(l => l.includes('GODOTCSX_DATA_PATCH=APPLIED')), `${label}: expected GODOTCSX_DATA_PATCH=APPLIED`);
    assert(lines.some(l => l.includes('GODOTCSX_DATA_PATCH_MOUNT=PASS')), `${label}: expected GODOTCSX_DATA_PATCH_MOUNT=PASS`);
  } else if (expectedDataPatchStatus === 'FALLBACK_BASE') {
    const fbLine = lines.find(l => l.includes('GODOTCSX_DATA_PATCH=FALLBACK_BASE'));
    assert(fbLine, `${label}: expected GODOTCSX_DATA_PATCH=FALLBACK_BASE`);
    assert(!lines.some(l => l.includes('GODOTCSX_DATA_PATCH_MOUNT=PASS')), `${label}: rejected data patch must NOT mount`);
    if (expectedDataPatchReason) {
      assert(
        fbLine.includes(`reason=${expectedDataPatchReason}`),
        `${label}: expected FALLBACK_BASE reason=${expectedDataPatchReason}, got ${fbLine}`
      );
    }
  }

  // First title boot check
  const firstTitleLine = lines.find(l => l.includes('GODOTCSX_GAME_TITLE=PASS '));
  assert(firstTitleLine, `${label}: missing initial GODOTCSX_GAME_TITLE=PASS`);
  const firstTitle = parseTitleMarker([firstTitleLine], `${label}:initial-title`);
  if (expectedInitialLoadedPrev !== null) {
    assert.equal(firstTitle.loadedPrev, expectedInitialLoadedPrev, `${label}: initial loaded_prev mismatch`);
  }

  // Parse all per-round JSON records
  const roundLines = lines.filter(l => l.includes('GODOTCSX_GAME_ROUND='));
  assert(roundLines.length >= minRounds, `${label}: expected >= ${minRounds} rounds, observed ${roundLines.length}`);
  const rounds = roundLines.map((raw, idx) => {
    const jsonPart = raw.slice(raw.indexOf('GODOTCSX_GAME_ROUND=') + 'GODOTCSX_GAME_ROUND='.length).trim();
    const obj = JSON.parse(jsonPart);
    assert.equal(obj.round, idx + 1, `${label}: round index out of order at #${idx + 1} (got ${obj.round})`);
    assert.equal(obj.configVersion, expectedConfigVersion, `${label}: round ${obj.round} configVersion mismatch`);
    assert(Math.abs(obj.goldMultiplier - expectedMultiplier) < 1e-4, `${label}: round ${obj.round} goldMultiplier mismatch`);
    assert.equal(obj.banner, expectedBanner, `${label}: round ${obj.round} banner mismatch`);
    assert(obj.wavesCleared >= expectedWavesPerRun, `${label}: round ${obj.round} wavesCleared=${obj.wavesCleared} < ${expectedWavesPerRun}`);
    assert(obj.enemiesSpawned >= expectedWavesPerRun * 2, `${label}: round ${obj.round} enemiesSpawned too low`);
    assert.equal(obj.enemiesDefeated, obj.enemiesSpawned, `${label}: round ${obj.round} enemiesDefeated !== enemiesSpawned`);
    assert(obj.lootCollected >= obj.enemiesDefeated, `${label}: round ${obj.round} lootCollected < enemiesDefeated`);
    assert(obj.roundGold > 0, `${label}: round ${obj.round} roundGold must be > 0`);
    assert(obj.roundScore > 0, `${label}: round ${obj.round} roundScore must be > 0`);
    assert.equal(obj.activeGcHandles, obj.activeScriptInstances, `${label}: round ${obj.round} GCHandle mismatch (${obj.activeGcHandles} vs ${obj.activeScriptInstances})`);
    assert.equal(obj.activeScriptInstances, 1, `${label}: round ${obj.round} leaked ScriptInstances (${obj.activeScriptInstances} !== 1)`);
    assert.equal(obj.pendingFrameWaiters, 0, `${label}: round ${obj.round} leaked pendingFrameWaiters=${obj.pendingFrameWaiters}`);
    assert.equal(obj.pendingTrackedTasks, 0, `${label}: round ${obj.round} leaked pendingTrackedTasks=${obj.pendingTrackedTasks}`);
    assert.equal(obj.activeCtsRegistrations, 0, `${label}: round ${obj.round} leaked activeCtsRegistrations=${obj.activeCtsRegistrations}`);
    assert.equal(obj.unobservedTaskExceptions, 0, `${label}: round ${obj.round} unobservedTaskExceptions=${obj.unobservedTaskExceptions}`);
    assert(obj.steadyAllocFrames >= 16, `${label}: round ${obj.round} steadyAllocFrames=${obj.steadyAllocFrames} < 16`);
    assert(
      obj.steadyAllocMaxBytes <= maxSteadyAllocBytesPerFrame,
      `${label}: round ${obj.round} steadyAllocMaxBytes=${obj.steadyAllocMaxBytes} > ${maxSteadyAllocBytesPerFrame}`
    );
    return obj;
  });

  // Check strict monotonic cumulative gold/waves/runs across rounds
  for (let i = 1; i < rounds.length; i++) {
    const prev = rounds[i - 1];
    const curr = rounds[i];
    assert.equal(curr.runsCompleted, prev.runsCompleted + 1, `${label}: runsCompleted not monotonic at round ${curr.round}`);
    assert.equal(curr.totalGold, prev.totalGold + curr.roundGold, `${label}: totalGold mismatch at round ${curr.round}`);
    assert(curr.bestScore >= prev.bestScore, `${label}: bestScore regressed at round ${curr.round}`);
    assert.equal(curr.totalWavesCleared, prev.totalWavesCleared + curr.wavesCleared, `${label}: totalWavesCleared mismatch at round ${curr.round}`);
  }

  const complete = parseReleaseCompleteMarker(lines, label);
  const lastRound = rounds[rounds.length - 1];
  assert.equal(complete.rounds, rounds.length, `${label}: release-complete rounds disagrees with per-round count`);
  assert.equal(complete.configVersion, expectedConfigVersion, `${label}: release-complete configVersion mismatch`);
  assert(Math.abs(complete.multiplier - expectedMultiplier) < 1e-4, `${label}: release-complete multiplier mismatch`);
  assert.equal(complete.banner, expectedBanner, `${label}: release-complete banner mismatch`);
  assert.equal(complete.totalGold, lastRound.totalGold, `${label}: release-complete totalGold mismatch`);
  assert.equal(complete.bestScore, lastRound.bestScore, `${label}: release-complete bestScore mismatch`);
  assert.equal(complete.totalWaves, lastRound.totalWavesCleared, `${label}: release-complete totalWaves mismatch`);
  assert.equal(complete.runsCompleted, lastRound.runsCompleted, `${label}: release-complete runsCompleted mismatch`);
  assert.equal(complete.activeScripts, 1, `${label}: final active_scripts=${complete.activeScripts} !== 1`);
  assert.equal(complete.activeGcHandles, 1, `${label}: final active_gchandles=${complete.activeGcHandles} !== 1`);
  assert.equal(complete.pendingWaiters, 0, `${label}: final pending_waiters !== 0`);
  assert.equal(complete.pendingTasks, 0, `${label}: final pending_tasks !== 0`);
  assert.equal(complete.activeCts, 0, `${label}: final active_cts !== 0`);
  assert.equal(complete.unobservedExceptions, 0, `${label}: final unobserved_exceptions !== 0`);
  assert(complete.steadyAllocMaxBytes <= maxSteadyAllocBytesPerFrame, `${label}: final steadyAllocMaxBytes exceeded`);

  if (requireLifecycle) {
    assert(lines.some(l => l.includes('GODOTCSX_GAME_LIFECYCLE=PASS paused=1')), `${label}: missing _OnAppLifecycle(paused=1)`);
    assert(lines.some(l => l.includes('GODOTCSX_GAME_LIFECYCLE=PASS paused=0')), `${label}: missing _OnAppLifecycle(paused=0)`);
    assert(complete.lifecyclePauses >= 1 && complete.lifecycleResumes >= 1, `${label}: lifecycle pause/resume counters < 1`);
  }

  // Optional memory convergence telemetry
  const wasmSamples = Array.isArray(recordOrLines?.wasmMemorySamples)
    ? recordOrLines.wasmMemorySamples.filter(n => typeof n === 'number' && n > 0)
    : [];
  const wasmStartMB = wasmSamples.length > 0 ? toMB(wasmSamples[0]) : null;
  const wasmEndMB = wasmSamples.length > 0 ? toMB(wasmSamples[wasmSamples.length - 1]) : null;
  const peakWasmMB = typeof recordOrLines?.peakWasmMemoryMB === 'number'
    ? recordOrLines.peakWasmMemoryMB
    : (wasmSamples.length > 0 ? toMB(Math.max(...wasmSamples)) : null);
  const peakJsHeapMB = typeof recordOrLines?.peakJsHeapUsedMB === 'number' ? recordOrLines.peakJsHeapUsedMB : null;

  if (wasmSamples.length >= 6) {
    const mid = Math.floor(wasmSamples.length / 2);
    const earlyMax = Math.max(...wasmSamples.slice(1, mid + 1));
    const tailMax = Math.max(...wasmSamples.slice(-3));
    const growthMB = toMB(tailMax - earlyMax);
    assert(growthMB <= 8.0, `${label}: WASM linear memory tail grew by ${growthMB} MB (> 8.0 MB threshold)`);
  }

  return {
    passed: true,
    roundsCompletedInSession: rounds.length,
    configVersion: complete.configVersion,
    goldMultiplier: complete.multiplier,
    banner: complete.banner,
    roundGoldSample: rounds[0].roundGold,
    finalTotalGold: complete.totalGold,
    finalBestScore: complete.bestScore,
    finalTotalWavesCleared: complete.totalWaves,
    finalRunsCompleted: complete.runsCompleted,
    finalActiveScriptInstances: complete.activeScripts,
    finalActiveGcHandles: complete.activeGcHandles,
    pendingWaiters: complete.pendingWaiters,
    pendingTasks: complete.pendingTasks,
    activeCts: complete.activeCts,
    unobservedExceptions: complete.unobservedExceptions,
    steadyAllocFrames: complete.steadyAllocFrames,
    steadyAllocMaxBytes: complete.steadyAllocMaxBytes,
    steadyAllocAvgMBPerFrame: complete.steadyAllocAvgMBPerFrame,
    steadyAllocMaxMBPerFrame: complete.steadyAllocMaxMBPerFrame,
    lifecyclePauses: complete.lifecyclePauses,
    lifecycleResumes: complete.lifecycleResumes,
    dataPatchStatus: expectedDataPatchStatus,
    firstFrameMs: typeof recordOrLines?.firstFrameMs === 'number' ? Number(recordOrLines.firstFrameMs.toFixed(2)) : null,
    wasmStartMB,
    wasmEndMB,
    peakWasmMemoryMB: peakWasmMB,
    peakJsHeapUsedMB: peakJsHeapMB,
  };
}

function verifyReloadPersistence(beforeRunSummary, reloadRecordOrLines, { label = 'desktop-reload' } = {}) {
  const lines = extractLines(reloadRecordOrLines);
  assert(lines.length > 0, `${label}: empty console log`);
  for (const forbidden of FORBIDDEN_STAGE0_PROBE_MARKERS) {
    assert(!lines.some(l => l.includes(forbidden)), `${label}: forbidden internal probe marker '${forbidden}'`);
  }
  assert(!lines.some(l => /GODOTCSX_\S*=FAIL\b/.test(l)), `${label}: detected fatal FAIL marker`);
  assert(lines.some(l => l.includes('GODOTCSX_FIRST_FRAME=PASS')), `${label}: missing GODOTCSX_FIRST_FRAME=PASS`);

  const title = parseTitleMarker(lines, label);
  assert.equal(title.loadedPrev, 1, `${label}: expected loaded_prev=1 after real reload`);
  assert.equal(title.totalGold, beforeRunSummary.finalTotalGold, `${label}: reloaded total_gold (${title.totalGold}) !== pre-reload (${beforeRunSummary.finalTotalGold})`);
  assert.equal(title.bestScore, beforeRunSummary.finalBestScore, `${label}: reloaded best_score (${title.bestScore}) !== pre-reload (${beforeRunSummary.finalBestScore})`);
  assert.equal(title.totalWaves, beforeRunSummary.finalTotalWavesCleared, `${label}: reloaded total_waves (${title.totalWaves}) !== pre-reload (${beforeRunSummary.finalTotalWavesCleared})`);
  assert.equal(title.runsCompleted, beforeRunSummary.finalRunsCompleted, `${label}: reloaded runs_completed (${title.runsCompleted}) !== pre-reload (${beforeRunSummary.finalRunsCompleted})`);

  return {
    passed: true,
    loadedPrev: title.loadedPrev,
    totalGold: title.totalGold,
    bestScore: title.bestScore,
    totalWaves: title.totalWaves,
    runsCompleted: title.runsCompleted,
    firstFrameMs: typeof reloadRecordOrLines?.firstFrameMs === 'number' ? Number(reloadRecordOrLines.firstFrameMs.toFixed(2)) : null,
  };
}

function verifyStage2003Delivery({
  commercialBuildManifest,
  commercialIlReport,
  editorVerify,
  desktopSoak,
  desktopReload,
  workerBase,
  workerPatchedV2,
  workerTamperedSig,
  workerMismatchFp,
  devtoolsSoak = null,
  regressions,
  chromeTempHygiene,
  consoleHygiene,
  maxGodotWasmBrMB = 3.6,
  maxMainPackageMB = 4.0,
  maxGodotSubpackageMB = 3.6,
  maxTotalPackageMB = 30.0,
}) {
  // 1. Commercial build manifest & 100% zero-IL across all 6 business scripts + runtime
  assert(commercialBuildManifest && commercialBuildManifest.assemblyName === 'StarfallVanguard', 'Build manifest assemblyName must be StarfallVanguard');
  assert.equal(commercialBuildManifest.entryScene, 'res://scenes/title_menu.tscn', 'Build manifest entryScene mismatch');
  assert.equal(commercialBuildManifest.variant, 'aot-strip', 'Release build must use variant=aot-strip');
  assert.equal(commercialBuildManifest.moduleProfile, 'slim-2d-v2', 'Release build must use moduleProfile=slim-2d-v2');
  assert.equal(commercialBuildManifest.compilerAndTrimWarnings, 0, 'Release build must have 0 compiler/trim warnings');
  assert.equal(commercialBuildManifest.strictScan, 'passed', 'WeChat strict WASM scan must pass');
  assert.equal(commercialBuildManifest.strictFullScan, 'passed', 'WeChat strict-full WASM scan must pass');
  assert(commercialBuildManifest.scriptCount >= 6, `Expected >= 6 business scripts, got ${commercialBuildManifest.scriptCount}`);

  const sizes = commercialBuildManifest.sizesMB || {};
  assert(sizes.godotWasmBrotliMB <= maxGodotWasmBrMB, `godot.wasm.br (${sizes.godotWasmBrotliMB} MB) exceeds ${maxGodotWasmBrMB} MB`);
  assert(sizes.mainPackageMB <= maxMainPackageMB, `mainPackageMB (${sizes.mainPackageMB} MB) exceeds ${maxMainPackageMB} MB`);
  assert(sizes.godotSubpackageMB <= maxGodotSubpackageMB, `godotSubpackageMB (${sizes.godotSubpackageMB} MB) exceeds ${maxGodotSubpackageMB} MB`);
  assert(sizes.totalPackageMB <= maxTotalPackageMB, `totalPackageMB (${sizes.totalPackageMB} MB) exceeds ${maxTotalPackageMB} MB`);

  assert(commercialIlReport && commercialIlReport.unexpectedNonEhRetained === 0, 'IL strip report must have unexpectedNonEhRetained === 0');
  assert.equal(commercialIlReport.inTokensButNotStripped, 0, 'IL strip inTokensButNotStripped must be 0');
  assert.equal(commercialIlReport.notInTokensButStripped, 0, 'IL strip notInTokensButStripped must be 0');
  const zeroIlNames = new Set((commercialIlReport.zeroIlTypes || []).map(t => t.fullTypeName));
  for (const bizType of REQUIRED_BUSINESS_SCRIPTS) {
    assert(zeroIlNames.has(bizType), `Business script ${bizType} missing from zeroIlTypes audit`);
    const entry = commercialIlReport.zeroIlTypes.find(t => t.fullTypeName === bizType);
    assert.equal(entry.executableCount, 0, `Business script ${bizType} retained ${entry.executableCount} executable IL methods`);
    assert.equal(entry.executableIlMB, 0, `Business script ${bizType} executableIlMB must be 0.000 MB`);
  }

  // 2. Five-scene standard Godot 4.6.2 Editor verification
  assert(editorVerify && editorVerify.passed === true, 'Godot 4.6.2 five-scene Editor verification must pass');
  const verifiedScenes = new Map((editorVerify.scenes || []).map(s => [s.scene, s]));
  for (const reqScene of REQUIRED_FIVE_SCENES) {
    const rec = verifiedScenes.get(reqScene);
    assert(rec && rec.passed === true, `Editor verification missing or failed for ${reqScene}`);
  }

  // 3. Desktop Web Chrome 30-round soak + real reload persistence
  const dSoak = verifyCommercialGameRun(desktopSoak, {
    label: 'desktop-soak-30',
    minRounds: 30,
    expectedConfigVersion: 1,
    expectedMultiplier: 1.0,
    expectedBanner: '星陨先锋-S1-常规演练',
    expectedWavesPerRun: 2,
    expectedInitialLoadedPrev: 0,
    requireLifecycle: true,
    maxSteadyAllocBytesPerFrame: 0,
  });
  const dReload = verifyReloadPersistence(dSoak, desktopReload, { label: 'desktop-reload-title' });

  // 4. Chrome Mini-Game Worker 15-round base + lifecycle + LiveOps v2 hot-patch + tampered sig + fingerprint mismatch
  const wBase = verifyCommercialGameRun(workerBase, {
    label: 'worker-base-15',
    minRounds: 15,
    expectedConfigVersion: 1,
    expectedMultiplier: 1.0,
    expectedBanner: '星陨先锋-S1-常规演练',
    expectedWavesPerRun: 2,
    expectedInitialLoadedPrev: 0,
    requireLifecycle: true,
    maxSteadyAllocBytesPerFrame: 0,
  });
  const wPatchV2 = verifyCommercialGameRun(workerPatchedV2, {
    label: 'worker-patched-v2',
    minRounds: 2,
    expectedConfigVersion: 2,
    expectedMultiplier: 2.5,
    expectedBanner: '星陨先锋-S2-热更双倍半狂欢',
    expectedWavesPerRun: 3,
    expectedInitialLoadedPrev: 1,
    expectedDataPatchStatus: 'APPLIED',
    maxSteadyAllocBytesPerFrame: 0,
  });
  assert(
    wPatchV2.roundGoldSample > wBase.roundGoldSample,
    `LiveOps v2 patched roundGold (${wPatchV2.roundGoldSample}) must exceed base roundGold (${wBase.roundGoldSample})`
  );
  assert(
    wPatchV2.finalTotalGold > wBase.finalTotalGold,
    `LiveOps v2 cumulative totalGold (${wPatchV2.finalTotalGold}) must accumulate on top of persisted Worker base save (${wBase.finalTotalGold})`
  );

  const wTampered = verifyCommercialGameRun(workerTamperedSig, {
    label: 'worker-tampered-sig',
    minRounds: 1,
    expectedConfigVersion: 1,
    expectedMultiplier: 1.0,
    expectedBanner: '星陨先锋-S1-常规演练',
    expectedWavesPerRun: 2,
    expectedInitialLoadedPrev: 1,
    expectedDataPatchStatus: 'FALLBACK_BASE',
    expectedDataPatchReason: 'invalid_signature',
    maxSteadyAllocBytesPerFrame: 0,
  });
  assert(
    wTampered.finalTotalGold > wPatchV2.finalTotalGold,
    `Tampered patch fallback must preserve persisted gold (${wTampered.finalTotalGold} vs ${wPatchV2.finalTotalGold})`
  );

  const wMismatch = verifyCommercialGameRun(workerMismatchFp, {
    label: 'worker-fingerprint-mismatch',
    minRounds: 1,
    expectedConfigVersion: 1,
    expectedMultiplier: 1.0,
    expectedBanner: '星陨先锋-S1-常规演练',
    expectedWavesPerRun: 2,
    expectedInitialLoadedPrev: 1,
    expectedDataPatchStatus: 'FALLBACK_BASE',
    expectedDataPatchReason: 'base_fingerprint_mismatch',
    maxSteadyAllocBytesPerFrame: 0,
  });
  assert(
    wMismatch.finalTotalGold > wTampered.finalTotalGold,
    `Cross-package fingerprint mismatch fallback must preserve persisted gold (${wMismatch.finalTotalGold} vs ${wTampered.finalTotalGold})`
  );

  // 5. Local WeChat DevTools IDE >= 5 rounds
  let dtVerified = null;
  if (devtoolsSoak && devtoolsSoak.status === 'passed') {
    dtVerified = verifyCommercialGameRun(devtoolsSoak.lines || devtoolsSoak, {
      label: 'wechat-devtools-5',
      minRounds: 5,
      expectedConfigVersion: 1,
      expectedMultiplier: 1.0,
      expectedBanner: '星陨先锋-S1-常规演练',
      expectedWavesPerRun: 2,
      maxSteadyAllocBytesPerFrame: 0,
    });
  } else {
    assert(
      devtoolsSoak && devtoolsSoak.status === 'blocked' && typeof devtoolsSoak.reason === 'string' && devtoolsSoak.reason.length > 0,
      'WeChat DevTools result must either pass or explicitly document a blocked reason'
    );
  }

  // 6. Regressions & hygiene
  assert(regressions && regressions.allPassed === true, 'Dual-clock regressions must pass');
  assert(regressions.realClock?.passed === true && regressions.realClock?.tests >= 120, 'Real-clock unit tests must pass >= 120');
  assert(regressions.plus30dClock?.passed === true && regressions.plus30dClock?.tests >= 120, '+30d-clock unit tests must pass >= 120');
  assert(chromeTempHygiene && chromeTempHygiene.allCleanupSucceeded === true, 'Chrome temp hygiene must succeed');
  assert.equal(chromeTempHygiene.leftoverCount, 0, 'Chrome temp leftoverCount must be 0');
  assert.equal(chromeTempHygiene.survivingProcessTotal, 0, 'Chrome survivingProcessTotal must be 0');
  assert(consoleHygiene && consoleHygiene.restoredMatch === true, 'Console codepage hygiene must restore cleanly');

  return {
    passed: true,
    unitStandard: 'MB (1 MB = 1,048,576 bytes); allocation in MB/frame; durations in ms',
    desktop: { soak30: dSoak, reloadPersistence: dReload },
    worker: {
      base15: wBase,
      patchedV2: wPatchV2,
      tamperedSignature: wTampered,
      fingerprintMismatch: wMismatch,
    },
    devtools: dtVerified || { status: 'blocked', reason: devtoolsSoak.reason },
  };
}

function readArg(argv, name, fallback = null) {
  const idx = argv.indexOf(name);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : fallback;
}

if (require.main === module) {
  const cmd = process.argv[2];
  if (cmd === 'check-delivery') {
    const loadJson = flag => {
      const p = readArg(process.argv, flag);
      if (!p) return null;
      return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
    };
    const result = verifyStage2003Delivery({
      commercialBuildManifest: loadJson('--build-manifest'),
      commercialIlReport: loadJson('--il-report'),
      editorVerify: loadJson('--editor-verify'),
      desktopSoak: loadJson('--desktop-soak'),
      desktopReload: loadJson('--desktop-reload'),
      workerBase: loadJson('--worker-base'),
      workerPatchedV2: loadJson('--worker-patched-v2'),
      workerTamperedSig: loadJson('--worker-tampered-sig'),
      workerMismatchFp: loadJson('--worker-mismatch-fp'),
      devtoolsSoak: loadJson('--devtools-soak'),
      regressions: loadJson('--regressions'),
      chromeTempHygiene: loadJson('--chrome-hygiene'),
      consoleHygiene: loadJson('--console-hygiene'),
    });
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.error('Usage: node verify-stage2-003.cjs check-delivery [flags]');
    process.exit(2);
  }
}

module.exports = {
  REQUIRED_FIVE_SCENES,
  REQUIRED_BUSINESS_SCRIPTS,
  verifyCommercialGameRun,
  verifyReloadPersistence,
  verifyStage2003Delivery,
};
