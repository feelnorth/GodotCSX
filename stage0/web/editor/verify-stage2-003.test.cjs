'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { requestedMethods } = require('../../tools/godot-api-subset.cjs');
const {
  REQUIRED_FIVE_SCENES,
  REQUIRED_BUSINESS_SCRIPTS,
  verifyCommercialGameRun,
  verifyReloadPersistence,
  verifyStage2003Delivery,
} = require('./verify-stage2-003.cjs');

const API_COUNT = requestedMethods.length;

function makeSyntheticRunLines({
  rounds = 30,
  startRuns = 0,
  startGold = 0,
  startWaves = 0,
  startBestScore = 0,
  configVersion = 1,
  multiplier = 1.0,
  banner = '星陨先锋-S1-常规演练',
  wavesPerRun = 2,
  loadedPrev = 0,
  steadyMaxBytes = 0,
  activeScripts = 1,
  activeHandles = 1,
  pendingWaiters = 0,
  includeLifecycle = false,
  dataPatch = null,
  dataPatchReason = null,
  injectProbe = false,
} = {}) {
  const lines = [
    `GODOTCSX_API_TABLE=PASS methods=${API_COUNT} size=760 offset=8`,
    'GODOTCSX_AOT_REGISTERED_COUNT=10 managed=1',
    'GODOTCSX_COMMERCIAL_MODE=PASS entry_scene=res://scenes/title_menu.tscn assembly=StarfallVanguard',
    'GODOTCSX_MONO_UNMANAGED_ENTRY=PASS',
    'GODOTCSX_GODOT_HOST_BOOT=PASS',
    'GODOTCSX_FIRST_FRAME=PASS',
  ];
  if (dataPatch === 'APPLIED') {
    lines.push('GODOTCSX_DATA_PATCH=APPLIED version=2 source=remote files=1 pack_mb=0.001 verify_ms=10.1 total_ms=25.0');
    lines.push('GODOTCSX_DATA_PATCH_MOUNT=PASS path=/godotcsx-stage0/data-patch.pck');
  } else if (dataPatch === 'FALLBACK_BASE') {
    lines.push(`GODOTCSX_DATA_PATCH=FALLBACK_BASE reason=${dataPatchReason || 'invalid_signature'} version=0 verify_ms=8.0 total_ms=8.0`);
  }
  if (injectProbe) {
    lines.push('GODOTCSX_CHECK_MANAGED_CALL=PASS');
  }

  let totalGold = startGold;
  let totalWaves = startWaves;
  let bestScore = startBestScore;
  let runsCompleted = startRuns;

  lines.push(
    `GODOTCSX_GAME_TITLE=PASS config_version=${configVersion} multiplier=${multiplier} banner=${banner} ` +
    `total_gold=${totalGold} best_score=${bestScore} total_waves=${totalWaves} runs_completed=${runsCompleted} loaded_prev=${loadedPrev} tier=1 preview=480,220`
  );

  if (includeLifecycle) {
    lines.push('GODOTCSX_GAME_LIFECYCLE=PASS paused=1 pauses=1 resumes=0');
    lines.push('GODOTCSX_GAME_LIFECYCLE=PASS paused=0 pauses=1 resumes=1');
  }

  const perRoundRawGold = wavesPerRun * 2 * 25;
  const roundGold = Math.round(perRoundRawGold * multiplier) + 10;
  const roundScore = wavesPerRun * 2 * 120;

  for (let r = 1; r <= rounds; r++) {
    totalGold += roundGold;
    totalWaves += wavesPerRun;
    runsCompleted += 1;
    if (roundScore > bestScore) bestScore = roundScore;
    lines.push(`GODOTCSX_GAME_ROUND=${JSON.stringify({
      round: r,
      runsCompleted,
      configVersion,
      goldMultiplier: multiplier,
      banner,
      wavesCleared: wavesPerRun,
      enemiesSpawned: wavesPerRun * 2,
      enemiesDefeated: wavesPerRun * 2,
      lootCollected: wavesPerRun * 2,
      roundScore,
      roundGold,
      totalGold,
      bestScore,
      totalWavesCleared: totalWaves,
      activeScriptInstances: activeScripts,
      activeGcHandles: activeHandles,
      pendingFrameWaiters: pendingWaiters,
      pendingTrackedTasks: 0,
      activeCtsRegistrations: 0,
      unobservedTaskExceptions: 0,
      steadyAllocFrames: 16,
      steadyAllocMaxBytes: steadyMaxBytes,
      steadyAllocAvgMBPerFrame: Number((steadyMaxBytes / 1048576).toFixed(6)),
      steadyAllocMaxMBPerFrame: Number((steadyMaxBytes / 1048576).toFixed(6)),
    })}`);
  }

  lines.push(
    `GODOTCSX_COMMERCIAL_RELEASE_COMPLETE=PASS rounds=${rounds} config_version=${configVersion} multiplier=${multiplier} banner=${banner} ` +
    `total_gold=${totalGold} best_score=${bestScore} total_waves=${totalWaves} runs_completed=${runsCompleted} ` +
    `active_scripts=${activeScripts} active_gchandles=${activeHandles} pending_waiters=${pendingWaiters} pending_tasks=0 active_cts=0 unobserved_exceptions=0 ` +
    `steady_alloc_frames=${rounds * 16} steady_alloc_max_bytes=${steadyMaxBytes} ` +
    `steady_alloc_avg_mb=${(steadyMaxBytes / 1048576).toFixed(6)} steady_alloc_max_mb=${(steadyMaxBytes / 1048576).toFixed(6)} ` +
    `lifecycle_pauses=${includeLifecycle ? 1 : 0} lifecycle_resumes=${includeLifecycle ? 1 : 0}`
  );
  return { lines, totalGold, bestScore, totalWaves, runsCompleted };
}

function makeFullSyntheticDelivery() {
  const dSoak = makeSyntheticRunLines({ rounds: 30, includeLifecycle: true });
  const dReload = {
    lines: [
      'GODOTCSX_FIRST_FRAME=PASS',
      `GODOTCSX_GAME_TITLE=PASS config_version=1 multiplier=1 banner=星陨先锋-S1-常规演练 total_gold=${dSoak.totalGold} best_score=${dSoak.bestScore} total_waves=${dSoak.totalWaves} runs_completed=${dSoak.runsCompleted} loaded_prev=1 tier=1 preview=480,220`,
    ],
  };

  const wBase = makeSyntheticRunLines({ rounds: 15, includeLifecycle: true });
  const wV2 = makeSyntheticRunLines({
    rounds: 2,
    startRuns: wBase.runsCompleted,
    startGold: wBase.totalGold,
    startWaves: wBase.totalWaves,
    startBestScore: wBase.bestScore,
    configVersion: 2,
    multiplier: 2.5,
    banner: '星陨先锋-S2-热更双倍半狂欢',
    wavesPerRun: 3,
    loadedPrev: 1,
    dataPatch: 'APPLIED',
  });
  const wTampered = makeSyntheticRunLines({
    rounds: 1,
    startRuns: wV2.runsCompleted,
    startGold: wV2.totalGold,
    startWaves: wV2.totalWaves,
    startBestScore: wV2.bestScore,
    loadedPrev: 1,
    dataPatch: 'FALLBACK_BASE',
    dataPatchReason: 'invalid_signature',
  });
  const wMismatch = makeSyntheticRunLines({
    rounds: 1,
    startRuns: wTampered.runsCompleted,
    startGold: wTampered.totalGold,
    startWaves: wTampered.totalWaves,
    startBestScore: wTampered.bestScore,
    loadedPrev: 1,
    dataPatch: 'FALLBACK_BASE',
    dataPatchReason: 'base_fingerprint_mismatch',
  });
  const dt5 = makeSyntheticRunLines({ rounds: 5 });

  return {
    commercialBuildManifest: {
      assemblyName: 'StarfallVanguard',
      entryScene: 'res://scenes/title_menu.tscn',
      variant: 'aot-strip',
      moduleProfile: 'slim-2d-v2',
      compilerAndTrimWarnings: 0,
      scriptCount: 6,
      strictScan: 'passed',
      strictFullScan: 'passed',
      sizesMB: {
        godotWasmBrotliMB: 3.412,
        mainPackageMB: 0.54,
        godotSubpackageMB: 3.412,
        totalPackageMB: 5.28,
      },
    },
    commercialIlReport: {
      unexpectedNonEhRetained: 0,
      inTokensButNotStripped: 0,
      notInTokensButStripped: 0,
      zeroIlTypes: REQUIRED_BUSINESS_SCRIPTS.map(name => ({
        fullTypeName: name,
        executableCount: 0,
        executableIlMB: 0,
      })),
    },
    editorVerify: {
      passed: true,
      scenes: REQUIRED_FIVE_SCENES.map(scene => ({ scene, passed: true })),
    },
    desktopSoak: { lines: dSoak.lines, wasmMemorySamples: [40304640, 48365568, 48365568, 48365568, 48365568, 48365568], peakWasmMemoryMB: 46.125 },
    desktopReload: dReload,
    workerBase: { lines: wBase.lines, peakWasmMemoryMB: 38.438 },
    workerPatchedV2: { lines: wV2.lines, peakWasmMemoryMB: 38.438 },
    workerTamperedSig: { lines: wTampered.lines, peakWasmMemoryMB: 38.438 },
    workerMismatchFp: { lines: wMismatch.lines, peakWasmMemoryMB: 38.438 },
    devtoolsSoak: { status: 'passed', lines: dt5.lines },
    regressions: {
      allPassed: true,
      realClock: { passed: true, tests: 125 },
      plus30dClock: { passed: true, tests: 125 },
    },
    chromeTempHygiene: { allCleanupSucceeded: true, leftoverCount: 0, survivingProcessTotal: 0 },
    consoleHygiene: { restoredMatch: true },
  };
}

test('STAGE2-003 positive: full 3-host release delivery gate passes cleanly', () => {
  const res = verifyStage2003Delivery(makeFullSyntheticDelivery());
  assert.equal(res.passed, true);
  assert.equal(res.desktop.soak30.roundsCompletedInSession, 30);
  assert.equal(res.desktop.soak30.steadyAllocMaxMBPerFrame, 0);
  assert.equal(res.desktop.reloadPersistence.loadedPrev, 1);
  assert.equal(res.worker.base15.roundsCompletedInSession, 15);
  assert.equal(res.worker.patchedV2.configVersion, 2);
  assert.equal(res.devtools.roundsCompletedInSession, 5);
});

test('STAGE2-003 negative: rejects steady-state non-zero allocation, handle leak, and internal Stage 0 probe', () => {
  const allocLeak = makeSyntheticRunLines({ rounds: 5, steadyMaxBytes: 64 });
  assert.throws(() => verifyCommercialGameRun(allocLeak.lines, { minRounds: 5, maxSteadyAllocBytesPerFrame: 0 }), /steadyAllocMaxBytes/);

  const handleLeak = makeSyntheticRunLines({ rounds: 5, activeScripts: 2, activeHandles: 2 });
  assert.throws(() => verifyCommercialGameRun(handleLeak.lines, { minRounds: 5 }), /leaked ScriptInstances/);

  const waiterLeak = makeSyntheticRunLines({ rounds: 5, pendingWaiters: 1 });
  assert.throws(() => verifyCommercialGameRun(waiterLeak.lines, { minRounds: 5 }), /pendingFrameWaiters/);

  const probePolluted = makeSyntheticRunLines({ rounds: 5, injectProbe: true });
  assert.throws(() => verifyCommercialGameRun(probePolluted.lines, { minRounds: 5 }), /forbidden Stage 0\/1/);
});

test('STAGE2-003 negative: rejects reload save mismatch, tampered patch mount, fingerprint mismatch pass-through, and over-budget WASM', () => {
  const d = makeFullSyntheticDelivery();

  // 1. Reload lost gold
  const badReload = structuredClone(d);
  badReload.desktopReload.lines[1] = badReload.desktopReload.lines[1].replace(/total_gold=\d+/, 'total_gold=0');
  assert.throws(() => verifyStage2003Delivery(badReload), /reloaded total_gold/);

  // 2. Tampered patch mounted anyway
  const badTamper = structuredClone(d);
  badTamper.workerTamperedSig.lines.push('GODOTCSX_DATA_PATCH_MOUNT=PASS path=/godotcsx-stage0/data-patch.pck');
  assert.throws(() => verifyStage2003Delivery(badTamper), /must NOT mount/);

  // 3. Cross-package fingerprint mismatch wrong reason
  const badFp = structuredClone(d);
  badFp.workerMismatchFp.lines = badFp.workerMismatchFp.lines.map(l => l.replace('reason=base_fingerprint_mismatch', 'reason=other'));
  assert.throws(() => verifyStage2003Delivery(badFp), /reason=base_fingerprint_mismatch/);

  // 4. godot.wasm.br exceeds 3.60 MB
  const overBudget = structuredClone(d);
  overBudget.commercialBuildManifest.sizesMB.godotWasmBrotliMB = 3.75;
  assert.throws(() => verifyStage2003Delivery(overBudget), /exceeds 3.6 MB/);

  // 5. Missing one of the 5 scenes in Editor verification
  const missingScene = structuredClone(d);
  missingScene.editorVerify.scenes.pop();
  assert.throws(() => verifyStage2003Delivery(missingScene), /Editor verification missing/);

  // 6. Business script retains non-zero IL
  const dirtyIl = structuredClone(d);
  dirtyIl.commercialIlReport.zeroIlTypes[0].executableCount = 1;
  assert.throws(() => verifyStage2003Delivery(dirtyIl), /retained 1 executable IL/);
});

test('STAGE2-003 negative: rejects insufficient rounds and WASM linear memory runaway growth', () => {
  const shortRun = makeSyntheticRunLines({ rounds: 29, includeLifecycle: true });
  assert.throws(() => verifyCommercialGameRun(shortRun.lines, { minRounds: 30, requireLifecycle: true }), /expected >= 30 rounds/);

  const memRun = makeSyntheticRunLines({ rounds: 5 });
  assert.throws(() => verifyCommercialGameRun({
    lines: memRun.lines,
    wasmMemorySamples: [40 * 1048576, 42 * 1048576, 44 * 1048576, 48 * 1048576, 56 * 1048576, 60 * 1048576],
  }, { minRounds: 5 }), /tail grew by/);
});
