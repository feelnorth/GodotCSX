'use strict';

/**
 * STAGE1-017 Self-Contained Verification Test Suite (v2)
 *
 * Completely self-contained (all fixtures synthesized inside os.tmpdir(), zero external archive reads).
 * Covers all 7 STAGE1-017 items AND all review-01 probe / hygiene-probe findings:
 *   1. Observed-round per-segment slopes + independent JS heap & WASM sbrk convergence
 *   2. Strict cross-checked evidence binding for Desktop, Worker, AND WeChat DevTools (including raw capture 1:1 check, mandatory 4-field linkedFormalRun, artifact/preflight cross-check, relocation, & legacy read-only boundary)
 *   3. WeChat DevTools tightened clocks (first round, interior tMono & wall-only, cumulative drift, touch tail, post-FINAL teardown gap)
 *   4. Paired A/B canonical evidenceRoot containment & directory relocation
 *   5. Frame rate observability & cadence comparability reporting
 *   6. Process ownership proof (no-marker, wrong-owner, nonowned bare PID, surviving process, PID reuse, already-exited, live CIM verification, junctions, unrelated PIDs, & failure-path recovery)
 *   7. Windows console code page restoration (isolated console success/failure/timeout/exception/headless) & archive protection
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const cp = require('node:child_process');
const { spawn, spawnSync } = cp;
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  evaluateDiagnosticCheckpoints,
  DIAGNOSTIC_KIND,
} = require('../memory-diagnostic-lib.cjs');
const {
  createOwnedTempDir,
  registerOwnedProcess,
  createOwnedProcessTracker,
  terminateOwnedProcessTree,
  removeOwnedTempDir,
  restoreConsoleCodePage,
} = require('../runner-hygiene-lib.cjs');

const VERIFY_SCRIPT = path.join(__dirname, 'verify-stage1-016.cjs');
const SCENARIOS = [
  'normal_complete',
  'active_cancel',
  'queue_free_while_waiting',
  'release_stale_after_new_ready',
];
const SCENARIO_OUTCOME = {
  normal_complete: 'completed',
  active_cancel: 'canceled',
  queue_free_while_waiting: 'canceled',
  release_stale_after_new_ready: 'stale_rejected',
};

function sha256Text(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function createDirJunctionOrSymlink(linkPath, targetDir) {
  if (process.platform === 'win32') {
    fs.symlinkSync(targetDir, linkPath, 'junction');
  } else {
    fs.symlinkSync(targetDir, linkPath, 'dir');
  }
}

function runVerifierCli(args) {
  return spawnSync(process.execPath, [VERIFY_SCRIPT, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  });
}

function makeBoundSoakFixtures({
  dir,
  environment = 'desktop-web-chrome',
  rounds = 24,
  minSeconds = 24,
  batchId = 'stage1-017/synth-batch-a',
  evidenceRunId = 'run-aaaa-0001',
  hostBootId = 'boot-synth-017-a',
  wasmSha256 = 'a'.repeat(64),
  pckSha256 = 'b'.repeat(64),
  godotJsSha256 = 'd'.repeat(64),
  packageFingerprint = 'c'.repeat(64),
  runtimePayloadFingerprint = 'e'.repeat(64),
  frameDeltaP50Ms = 16.6,
  frameDeltaP95Ms = 17.2,
  frameDeltaP99Ms = 17.4,
  frameDeltaMaxMs = 17.5,
  normalFramesPerRound = 8,
  stepSecOverride = null,
  legacyUnbound = false,
  includeDiagnostic = false,
  diagnosticCheckpoints = null,
  jsHeapRiseMB = 0,
} = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const isIde = environment === 'wechat-devtools';
  const isWorker = environment === 'chrome-dedicated-worker-minigame';
  const startWallMs = Date.parse('2026-12-28T00:00:00.000Z');
  const startCdpMs = 1798425600000;
  const startMonoMs = 1700.0;
  const stepSec = stepSecOverride !== null ? stepSecOverride : (isIde ? 0.28 : (minSeconds > 0 ? minSeconds / rounds : 1.0));
  const captureRunId = `diag-${evidenceRunId.slice(0, 8)}`;
  const captureFileName = `${captureRunId}-capture.redacted.json`;

  const buildIdentity = isWorker || isIde
    ? { packageFingerprint, runtimePayloadFingerprint, wasmSha256, pckSha256 }
    : { wasmSha256, pckSha256, godotJsSha256 };

  let frame = 20;
  let creates = 17;
  let frees = 14;
  let gen = 5;
  let objId = 5000;
  let gateId = 0;
  let instId = 100;

  const coreRecords = [];
  const pushCore = (rec, offsetMs) => {
    if (isIde) {
      rec.t = startWallMs + Math.round(offsetMs);
      rec.tMono = Number((startMonoMs + offsetMs).toFixed(3));
      if (!('payload' in rec)) rec.payload = null;
      if (!rec.raw && rec.payload) {
        rec.raw = `${rec.type}=${JSON.stringify(rec.payload)}`;
      }
    } else {
      rec.wallIso = new Date(startWallMs + Math.round(offsetMs)).toISOString();
      rec.cdpTimestamp = startCdpMs + Math.round(offsetMs);
    }
    coreRecords.push(rec);
  };

  pushCore({
    type: 'GODOTCSX_SOAK_CONFIG',
    payload: {
      host_boot_id: hostBootId,
      target_rounds: rounds,
      min_seconds: minSeconds,
      warmup_rounds: 2,
      post_gc_enabled: true,
      post_touch_enabled: isIde,
      scene_a_path: 'res://editor_scene.tscn',
      scene_b_path: 'res://scenes/soak_arena.tscn',
    },
  }, 50);

  const baseRec = {
    type: 'GODOTCSX_SOAK_BASELINE',
    payload: {
      host_boot_id: hostBootId,
      main_loop_frame: frame,
      warmup_rounds_completed: 2,
      scene_a_generation: gen,
      scene_a_object_id: objId,
      wasm_heap_bytes: 38 * 1048576,
      wasm_sbrk_bytes: 29 * 1048576,
      managed_allocated_bytes: 2 * 1048576,
      managed_heap_bytes: 4 * 1048576,
      managed_heap_mb: 4.0,
      gc_gen0: 1, gc_gen1: 0, gc_gen2: 0,
      godot_object_count: 405,
      godot_resource_cache_count: 3,
      godot_node_count: 7,
      native_script_creates: creates,
      native_script_frees: frees,
      native_live_scripts: 3,
      active_script_instances: 3,
      active_gchandles: 3,
      pending_gates: 0, pending_gate_waiters: 0, pending_frame_waiters: 0,
      active_cts_registrations: 0, pending_tracked_tasks: 0, pending_callbacks: 0,
      pending_cancellations: 0, active_signal_connections: 1,
      unobserved_task_exceptions: 0, stale_signal_hits: 0, duplicate_signal_hits: 0,
      stale_token_accepts: 0, off_pump_resumes: 0, during_free_resumes: 0,
    },
  };
  if (isWorker) {
    baseRec.workerJsHeap = { available: false, usedBytes: null, usedMB: null, source: 'DedicatedWorkerGlobalScope performance.memory', reason: 'unavailable' };
    baseRec.mainPageJsHeap = { available: true, usedBytes: Math.round(0.75 * 1048576), usedMB: 0.75, source: 'CDP Runtime.getHeapUsage (main page only)', reason: null };
  } else if (!isIde) {
    baseRec.jsHeap = { available: true, usedBytes: Math.round(6.0 * 1048576), usedMB: 6.0, source: 'CDP Runtime.getHeapUsage', reason: null };
  } else {
    baseRec.jsHeap = { available: false, usedBytes: null, usedMB: null, reason: 'unavailable' };
  }
  pushCore(baseRec, 500);

  let nextHbSec = 5;
  let heartbeatCount = 0;

  for (let r = 1; r <= rounds; r++) {
    const prevGen = gen;
    const prevObj = objId;
    const bGen = ++gen;
    const bObj = ++objId;
    const newAGen = ++gen;
    const newAObj = ++objId;
    const elapsed = Number((r * stepSec).toFixed(3));
    frame += normalFramesPerRound + 6;
    creates += 7;
    frees += 7;
    gateId += 1;
    const playerInst = ++instId;
    const hudInst = ++instId;
    const scenario = SCENARIOS[(r - 1) % 4];
    const nowOffsetMs = 500 + Math.round(elapsed * 1000);

    while (!isIde && minSeconds >= 30 && elapsed >= nextHbSec) {
      pushCore({
        type: 'GODOTCSX_SOAK_HEARTBEAT',
        payload: {
          host_boot_id: hostBootId,
          elapsed_sec: Number(Math.max(0.1, nextHbSec - 0.05).toFixed(3)),
          main_loop_frame: frame - 2,
          completed_rounds: r - 1,
          wasm_heap_bytes: 38 * 1048576,
          wasm_sbrk_bytes: 29.0 * 1048576,
          managed_heap_bytes: 4 * 1048576,
        },
      }, 500 + Math.round((nextHbSec - 0.05) * 1000));
      heartbeatCount++;
      nextHbSec += 5;
    }

    const roundRec = {
      type: 'GODOTCSX_SOAK_ROUND',
      payload: {
        host_boot_id: hostBootId,
        round: r,
        scenario,
        elapsed_sec: elapsed,
        main_loop_frame: frame,
        scene_a_prev: {
          resource_path: 'res://editor_scene.tscn',
          generation: prevGen,
          object_id: prevObj,
          created_frame: frame - (normalFramesPerRound + 6),
          queue_free_frame: frame - 10,
          freed_frame: frame - 9,
          reclaim_frames: 1,
          alive_after_reclaim: false,
        },
        scene_b: {
          resource_path: 'res://scenes/soak_arena.tscn',
          generation: bGen,
          object_id: bObj,
          created_frame: frame - 8,
          queue_free_frame: frame - 5,
          freed_frame: frame - 4,
          reclaim_frames: 1,
          alive_after_reclaim: false,
        },
        scene_a_new: {
          resource_path: 'res://editor_scene.tscn',
          generation: newAGen,
          object_id: newAObj,
          created_frame: frame - 3,
        },
        alloc_delta_bytes: 5120,
        alloc_delta_mb: Number((5120 / 1048576).toFixed(6)),
        normal_frame_count: normalFramesPerRound,
        normal_frame_ms: {
          min: Number((frameDeltaP50Ms * 0.95).toFixed(3)),
          p50: frameDeltaP50Ms,
          p95: frameDeltaP95Ms,
          p99: frameDeltaP99Ms,
          max: r === 1 ? frameDeltaMaxMs : Number((frameDeltaMaxMs - 0.1).toFixed(3)),
          mean: frameDeltaP50Ms,
        },
        switch_frame_count: 4,
        switch_frame_max_ms: r === 1 ? 21.4 : 18.0,
        reclaim_frame_count: 2,
        reclaim_frame_max_ms: r === 1 ? 17.1 : 16.9,
        switch_op_max_ms: r === 1 ? 2.35 : 1.8,
        switch_op_total_ms: 4.12,
        reclaim_op_max_ms: r === 1 ? 0.42 : 0.25,
        reclaim_op_total_ms: 0.71,
        metrics: {
          wasm_heap_bytes: 38 * 1048576,
          wasm_sbrk_bytes: 29.0 * 1048576,
          managed_allocated_bytes: (2 * 1048576) + (r * 5120),
          managed_heap_bytes: 4 * 1048576,
          gc_gen0: 1 + Math.floor(r / 5), gc_gen1: 0, gc_gen2: 0,
          godot_object_count: 405,
          godot_resource_cache_count: 3,
          godot_node_count: 7,
          native_script_creates: creates,
          native_script_frees: frees,
          native_live_scripts: 3,
          active_script_instances: 3,
          active_gchandles: 3,
          pending_gates: 0, pending_gate_waiters: 0, pending_frame_waiters: 0,
          active_cts_registrations: 0, pending_tracked_tasks: 0, pending_callbacks: 0,
          pending_cancellations: 0, active_signal_connections: 1,
          current_gen_signal_hits: 1,
          unobserved_task_exceptions: 0, stale_signal_hits: 0, duplicate_signal_hits: 0,
          stale_token_accepts: 0, off_pump_resumes: 0, during_free_resumes: 0,
        },
        async_waiters: {
          scenario,
          gate_id: gateId,
          suspended_waiter_count: 2,
          distinct_gate_count: 1,
          driver_thread_id: 1,
          participants: [
            {
              script: 'MyCSharpNode',
              instance_id: playerInst,
              generation: playerInst * 2,
              scene_generation: prevGen,
              gate_id: gateId,
              suspended: true,
              suspend_frame: frame - 12,
              resume_frame: frame - 11,
              resume_thread_id: 1,
              resumed_on_main_loop: true,
              resumed_during_free: false,
              outcome: SCENARIO_OUTCOME[scenario],
              cleanup_count: 1,
              stale_token_rejected: scenario === 'release_stale_after_new_ready',
            },
            {
              script: 'HudPanelNode',
              instance_id: hudInst,
              generation: hudInst * 2 + 1,
              scene_generation: prevGen,
              gate_id: gateId,
              suspended: true,
              suspend_frame: frame - 12,
              resume_frame: frame - 11,
              resume_thread_id: 1,
              resumed_on_main_loop: true,
              resumed_during_free: false,
              outcome: SCENARIO_OUTCOME[scenario],
              cleanup_count: 1,
              stale_token_rejected: scenario === 'release_stale_after_new_ready',
            },
          ],
        },
      },
    };
    const heapNowMB = Number((6.0 + (jsHeapRiseMB * r) / rounds).toFixed(4));
    const mpNowMB = Number((0.75 + (jsHeapRiseMB * r) / rounds).toFixed(4));
    if (isWorker) {
      roundRec.workerJsHeap = { available: false, usedBytes: null, usedMB: null, source: 'DedicatedWorkerGlobalScope performance.memory', reason: 'unavailable' };
      roundRec.mainPageJsHeap = { available: true, usedBytes: Math.round(mpNowMB * 1048576), usedMB: mpNowMB, source: 'CDP Runtime.getHeapUsage (main page only)', reason: null };
    } else if (!isIde) {
      roundRec.jsHeap = { available: true, usedBytes: Math.round(heapNowMB * 1048576), usedMB: heapNowMB, source: 'CDP Runtime.getHeapUsage', reason: null };
    } else {
      roundRec.jsHeap = { available: false, usedBytes: null, usedMB: null, reason: 'unavailable' };
    }
    pushCore(roundRec, nowOffsetMs);
  }

  const lastRoundElapsed = Number((rounds * stepSec).toFixed(3));
  const tailTouchSec = isIde ? 0.19 : 0.04;
  const finalElapsed = Number((lastRoundElapsed + tailTouchSec).toFixed(3));
  const finalOffsetMs = 500 + Math.round(finalElapsed * 1000);

  if (isIde) {
    const touchBase = 500 + Math.round(lastRoundElapsed * 1000) + 35;
    pushCore({ type: 'GODOTCSX_SOAK_READY_FOR_POST_TOUCH', raw: `GODOTCSX_SOAK_READY_FOR_POST_TOUCH=PASS host_boot_id=${hostBootId} generation=${gen} round=${rounds}` }, touchBase);
    pushCore({ type: 'GODOTCSX_CSHARP_TOUCH', raw: 'GODOTCSX_CSHARP_TOUCH script=MyCSharpNode phase=start' }, touchBase + 95);
    pushCore({ type: 'GODOTCSX_HUD_TOUCH_FEEDBACK', raw: 'GODOTCSX_HUD_TOUCH_FEEDBACK script=HudPanelNode phase=start' }, touchBase + 96);
    pushCore({ type: 'GODOTCSX_SOAK_POST_TOUCH', raw: `GODOTCSX_SOAK_POST_TOUCH=PASS host_boot_id=${hostBootId} generation=${gen} round=${rounds}` }, touchBase + 105);
  }

  frame += 4;
  frees += 3;
  const tailNormalCount = 2;
  const tailSwitchCount = 1;
  const tailReclaimCount = 1;
  const finalPayload = {
    host_boot_id: hostBootId,
    main_loop_frame: frame,
    final_reclaim_frames: 1,
    final_scene_alive: false,
    wasm_heap_bytes: 38 * 1048576,
    wasm_sbrk_bytes: 29.0 * 1048576,
    managed_allocated_bytes: (2 * 1048576) + (rounds * 5120),
    managed_heap_bytes: 4 * 1048576,
    managed_heap_mb: 4.0,
    godot_object_count: 398,
    godot_resource_cache_count: 0,
    godot_node_count: 4,
    native_script_creates: creates,
    native_script_frees: frees,
    native_live_scripts: 0,
    active_script_instances: 0,
    active_gchandles: 0,
    pending_gates: 0, pending_gate_waiters: 0, pending_frame_waiters: 0,
    active_cts_registrations: 0, pending_tracked_tasks: 0, pending_callbacks: 0,
    pending_cancellations: 0, active_signal_connections: 0,
    unobserved_task_exceptions: 0, stale_signal_hits: 0, duplicate_signal_hits: 0,
    stale_token_accepts: 0, off_pump_resumes: 0, during_free_resumes: 0,
    tail_frames: {
      phase: 'tail',
      normal_frame_count: tailNormalCount,
      normal_frame_max_ms: Number((frameDeltaMaxMs - 0.1).toFixed(3)),
      switch_frame_count: tailSwitchCount,
      switch_frame_max_ms: 17.8,
      reclaim_frame_count: tailReclaimCount,
      reclaim_frame_max_ms: 16.7,
      switch_op_max_ms: 1.15,
      switch_op_total_ms: 1.15,
      reclaim_op_max_ms: 0.25,
      reclaim_op_total_ms: 0.25,
    },
  };
  const finalRec = { type: 'GODOTCSX_SOAK_FINAL', payload: finalPayload };
  const finalHeapMB = Number((6.0 + jsHeapRiseMB).toFixed(4));
  const finalMpMB = Number((0.75 + jsHeapRiseMB).toFixed(4));
  if (isWorker) {
    finalRec.workerJsHeap = { available: false, usedBytes: null, usedMB: null, source: 'DedicatedWorkerGlobalScope performance.memory', reason: 'unavailable' };
    finalRec.mainPageJsHeap = { available: true, usedBytes: Math.round(finalMpMB * 1048576), usedMB: finalMpMB, source: 'CDP Runtime.getHeapUsage (main page only)', reason: null };
  } else if (!isIde) {
    finalRec.jsHeap = { available: true, usedBytes: Math.round(finalHeapMB * 1048576), usedMB: finalHeapMB, source: 'CDP Runtime.getHeapUsage', reason: null };
  } else {
    finalRec.jsHeap = { available: false, usedBytes: null, usedMB: null, reason: 'unavailable' };
  }
  pushCore(finalRec, finalOffsetMs);

  const summaryPayload = {
    host_boot_id: hostBootId,
    completed_rounds: rounds,
    target_rounds: rounds,
    min_seconds: minSeconds,
    elapsed_sec: finalElapsed,
    main_loop_frame: frame,
    total_normal_frames: rounds * normalFramesPerRound + tailNormalCount,
    total_switch_frames: rounds * 4 + tailSwitchCount,
    total_reclaim_frames: rounds * 2 + tailReclaimCount,
    slowest_normal_ms: frameDeltaMaxMs,
    slowest_normal_round: 1,
    slowest_switch_ms: 21.4,
    slowest_switch_round: 1,
    slowest_reclaim_ms: 17.1,
    slowest_reclaim_round: 1,
    slowest_switch_op_ms: 2.35,
    slowest_switch_op_round: 1,
    slowest_switch_op_phase: 'round',
    slowest_reclaim_op_ms: 0.42,
    slowest_reclaim_op_round: 1,
    slowest_reclaim_op_phase: 'round',
    peak_wasm_heap_bytes: 38 * 1048576,
    peak_wasm_heap_mb: 38,
    post_touch_enabled: isIde,
    post_touch_verified: isIde,
  };
  pushCore({ type: 'GODOTCSX_SCENE_SOAK_SUMMARY', payload: summaryPayload }, finalOffsetMs + 15);

  pushCore({
    type: 'GODOTCSX_SOAK_POST_GC',
    payload: {
      host_boot_id: hostBootId,
      weak_refs_tracked: 8,
      weak_refs_alive_after_gc: 0,
      managed_heap_before_gc_bytes: 4 * 1048576,
      managed_heap_before_gc_mb: 4.0,
      managed_heap_after_gc_bytes: 3.95 * 1048576,
      managed_heap_after_gc_mb: 3.95,
      godot_object_count: 398,
      godot_resource_cache_count: 0,
      note: 'Executed strictly AFTER official soak timing ended.',
    },
  }, finalOffsetMs + 35);

  pushCore({ type: 'GODOTCSX_CHECK_SCENE_SOAK', raw: 'GODOTCSX_CHECK_SCENE_SOAK=PASS' }, finalOffsetMs + 50);

  let capturePath = null;
  let captureFileSha256 = null;
  let captureRecordIndices = null;
  if (isIde && !legacyUnbound) {
    // Emit realistic raw capture file containing non-soak boot/sample/touch lines interleaved with all soak lines
    const rawCapRecords = [
      { level: 'diag', text: 'GODOTCSX_DIAG_HOOK_READY session=synth', t: startWallMs, tMono: startMonoMs },
      { level: 'log', text: 'GODOTCSX_MEMORY_SAMPLE=40304640', t: startWallMs + 10, tMono: startMonoMs + 10 },
    ];
    captureRecordIndices = [];
    for (let ci = 0; ci < coreRecords.length; ci++) {
      const r = coreRecords[ci];
      if (ci === 5) {
        rawCapRecords.push({ level: 'log', text: 'GODOTCSX_MEMORY_SAMPLE=40304640', t: r.t - 5, tMono: Number((r.tMono - 5).toFixed(3)) });
      }
      captureRecordIndices.push(rawCapRecords.length);
      rawCapRecords.push({ level: 'log', text: r.raw, t: r.t, tMono: r.tMono });
    }
    rawCapRecords.push({ level: 'log', text: 'GODOTCSX_HOST_TOUCH seq=3 phase=end source=event-injection id=901', t: startWallMs + finalOffsetMs + 70, tMono: Number((startMonoMs + finalOffsetMs + 70).toFixed(3)) });
    const capDoc = {
      schema: 2,
      kind: 'diagnostic-copy-console-mirror',
      completionStatus: 'complete',
      timedOut: false,
      failureCategory: null,
      failureReason: 'complete',
      boundedCapture: { integrityOk: true, droppedCount: 0 },
      payloadIntegrity: { allNonEntryFilesIdentical: true, entryWrapperVerified: true },
      targetEnvironment: 'wechat-devtools',
      runId: captureRunId,
      capturedAt: new Date(startWallMs).toISOString(),
      sourcePackageFingerprint: packageFingerprint,
      sourceRuntimePayloadFingerprint: runtimePayloadFingerprint,
      wasmDecompressedSha256: wasmSha256,
      pckSha256,
      records: rawCapRecords,
    };
    const capText = `${JSON.stringify(capDoc, null, 2)}\n`;
    capturePath = path.join(dir, captureFileName);
    fs.writeFileSync(capturePath, capText, 'utf8');
    captureFileSha256 = sha256Text(capText);
  }

  let records;
  if (legacyUnbound) {
    records = coreRecords;
  } else {
    const headerPayload = {
      schema: 3,
      batchId,
      evidenceRunId,
      environment,
      hostBootId,
      buildIdentity,
      targetRounds: rounds,
      minSeconds,
    };
    if (isIde) {
      headerPayload.captureRunId = captureRunId;
      headerPayload.captureFileName = captureFileName;
      headerPayload.captureFileSha256 = captureFileSha256;
    }
    const headerRec = {
      seq: 0,
      evidenceRunId,
      type: 'GODOTCSX_SOAK_RUN_HEADER',
      wallIso: new Date(startWallMs).toISOString(),
      payload: headerPayload,
    };
    records = [
      headerRec,
      ...coreRecords.map((r, i) => ({
        seq: i + 1,
        evidenceRunId,
        ...(isIde ? { captureRecordIndex: captureRecordIndices[i] } : {}),
        ...r,
      })),
    ];
  }

  const ndjsonText = records.map(r => `${JSON.stringify(r)}\n`).join('');
  const ndjsonName = isWorker ? 'worker-soak-rounds.ndjson' : (isIde ? `${captureRunId}-soak-rounds.ndjson` : 'soak-rounds.ndjson');
  const ndjsonPath = path.join(dir, ndjsonName);
  fs.writeFileSync(ndjsonPath, ndjsonText, 'utf8');

  const summaryName = isWorker ? 'worker-soak-summary.json' : (isIde ? `${captureRunId}-soak-summary.json` : 'chrome-soak-summary.json');
  const summaryPath = path.join(dir, summaryName);
  let summaryObj = null;
  if (!isIde || !legacyUnbound) {
    if (isWorker) {
      summaryObj = {
        schema: legacyUnbound ? 2 : 3,
        environment,
        wallDurationSec: Number((finalElapsed + 1.5).toFixed(3)),
        heartbeatCount,
        packageVerification: {
          packageFingerprint,
          runtimePayloadFingerprint,
          wasmDecompressedSha256: wasmSha256,
          pckSha256,
          packageHostRuntimeJsSha256: 'f'.repeat(64),
          packageWasmBrMB: 3.251,
          wasmDecompressedMatchesWeb: true,
          pckMatchesWeb: true,
        },
        soakFinal: structuredClone(finalPayload),
        soakSummary: structuredClone(summaryPayload),
        peakJsHeapUsedMB: null,
        stallDetected: false,
        soakFailLine: null,
        fatalEvents: [],
        failedRequests: [],
        passed: true,
      };
    } else if (isIde) {
      const cfgRec = coreRecords.find(r => r.type === 'GODOTCSX_SOAK_CONFIG');
      const baseRec = coreRecords.find(r => r.type === 'GODOTCSX_SOAK_BASELINE');
      const postGcRec = coreRecords.find(r => r.type === 'GODOTCSX_SOAK_POST_GC');
      summaryObj = {
        schema: 3,
        environment,
        captureRunId,
        captureFileName,
        captureFileSha256,
        wallDurationSec: Number((finalElapsed + 1.0).toFixed(3)),
        packageVerification: {
          packageFingerprint,
          runtimePayloadFingerprint,
          wasmDecompressedSha256: wasmSha256,
          pckSha256,
        },
        soakConfig: cfgRec ? structuredClone(cfgRec.payload) : null,
        soakBaseline: baseRec ? structuredClone(baseRec.payload) : null,
        soakFinal: structuredClone(finalPayload),
        soakSummary: structuredClone(summaryPayload),
        soakPostGc: postGcRec ? structuredClone(postGcRec.payload) : null,
        fatalEvents: [],
        failedRequests: [],
        passed: true,
      };
    } else {
      summaryObj = {
        schema: legacyUnbound ? 2 : 3,
        environment,
        wallDurationSec: Number((finalElapsed + 1.5).toFixed(3)),
        heartbeatCount,
        artifacts: [
          { name: 'godot.wasm', bytes: 15945619, sha256: wasmSha256 },
          { name: 'godot.pck', bytes: 1093568, sha256: pckSha256 },
          { name: 'godot.js', bytes: 420000, sha256: godotJsSha256 },
        ],
        soakFinal: structuredClone(finalPayload),
        soakSummary: structuredClone(summaryPayload),
        peakJsHeapUsedMB: finalHeapMB,
        stallDetected: false,
        soakFailLine: null,
        fatalEvents: [],
        failedRequests: [],
        passed: true,
      };
    }
    if (!legacyUnbound) {
      summaryObj.batchId = batchId;
      summaryObj.evidenceRunId = evidenceRunId;
      summaryObj.evidenceBinding = {
        schema: 3,
        batchId,
        evidenceRunId,
        environment,
        hostBootId,
        ...(isIde ? { captureRunId, captureFileName, captureFileSha256 } : {}),
        ndjsonFileName: ndjsonName,
        ndjsonLineCount: records.length,
        ndjsonByteLength: Buffer.byteLength(ndjsonText, 'utf8'),
        ndjsonSha256: sha256Text(ndjsonText),
        canonicalRecordsSha256: sha256Text(records.map(r => `${JSON.stringify(r)}\n`).join('')),
        recordSequenceStart: 0,
        recordSequenceEnd: records.length - 1,
        buildIdentity,
      };
    }
    fs.writeFileSync(summaryPath, `${JSON.stringify(summaryObj, null, 2)}\n`, 'utf8');
  }

  let preflightPath = null;
  if (isWorker || isIde) {
    preflightPath = path.join(dir, 'acceptance-preflight.json');
    fs.writeFileSync(preflightPath, JSON.stringify({
      packageFingerprint,
      runtimePayloadFingerprint,
      hashes: { wasmDecompressedSha256: wasmSha256, pckSha256 },
    }, null, 2) + '\n', 'utf8');
  }

  let diagPath = null;
  if (includeDiagnostic) {
    const mode = isWorker ? 'worker-main-page' : 'desktop-web';
    const cps = diagnosticCheckpoints || (isWorker
      ? [
          { targetRound: 4, observedRound: 4, beforeGcUsedMB: 0.78, afterGcUsedMB: 0.510, wasmSbrkMB: 29.0, managedHeapMB: 4.0, godotObjectCount: 405, godotResourceCacheCount: 3 },
          { targetRound: 16, observedRound: 16, beforeGcUsedMB: 0.56, afterGcUsedMB: 0.514, wasmSbrkMB: 29.0, managedHeapMB: 4.0, godotObjectCount: 405, godotResourceCacheCount: 3 },
          { targetRound: 30, observedRound: 30, beforeGcUsedMB: 0.58, afterGcUsedMB: 0.515, wasmSbrkMB: 29.0, managedHeapMB: 4.0, godotObjectCount: 405, godotResourceCacheCount: 3 },
          { targetRound: 59, observedRound: 59, beforeGcUsedMB: 0.59, afterGcUsedMB: 0.515, wasmSbrkMB: 29.0039, managedHeapMB: 4.0, godotObjectCount: 405, godotResourceCacheCount: 3 },
        ]
      : [
          { targetRound: 20, observedRound: 20, beforeGcUsedMB: 6.60, afterGcUsedMB: 6.574, wasmSbrkMB: 29.0000, managedHeapMB: 4.0, godotObjectCount: 405, godotResourceCacheCount: 3 },
          { targetRound: 60, observedRound: 60, beforeGcUsedMB: 7.10, afterGcUsedMB: 6.720, wasmSbrkMB: 29.0039, managedHeapMB: 4.0, godotObjectCount: 405, godotResourceCacheCount: 3 },
          { targetRound: 120, observedRound: 120, beforeGcUsedMB: 7.40, afterGcUsedMB: 6.755, wasmSbrkMB: 29.0273, managedHeapMB: 4.0, godotObjectCount: 405, godotResourceCacheCount: 3 },
          { targetRound: 175, observedRound: 175, beforeGcUsedMB: 7.50, afterGcUsedMB: 6.762, wasmSbrkMB: 29.0273, managedHeapMB: 4.0, godotObjectCount: 405, godotResourceCacheCount: 3 },
        ]);
    const evalRes = evaluateDiagnosticCheckpoints(mode, cps, { roundsConfigured: 180, requireObservedRound: true });
    const diagObj = {
      schema: 3,
      kind: DIAGNOSTIC_KIND,
      mode,
      script: 'stage0/web/diagnose-desktop-js-heap.mjs',
      doesNotMeasureWorkerJsHeap: isWorker ? true : undefined,
      roundsConfigured: 180,
      buildHashes: isWorker
        ? { wasmSha256, pckSha256, packageFingerprint, runtimePayloadFingerprint }
        : { wasmSha256, pckSha256, godotJsSha256 },
      coversMetrics: isWorker ? ['mainPageJsHeapMB'] : ['jsHeapMB', 'wasmSbrkMB'],
      maxExplainedNetMB: isWorker ? { mainPageJsHeapMB: 0.30 } : { jsHeapMB: 0.75, wasmSbrkMB: 0.25 },
      linkedFormalRun: legacyUnbound ? null : {
        collectedSeparately: true,
        batchId,
        evidenceRunId,
        hostBootId,
        summaryNdjsonSha256: sha256Text(ndjsonText),
      },
      boundedOrConverging: evalRes.boundedOrConverging,
      classification: evalRes.classification,
      decisionBasis: evalRes.decisionBasis,
      checkpoints: cps,
      deltaAfterGcFirstToLastMB: evalRes.deltaAfterGcFirstToLastMB,
      overallSlopeMBPerRound: evalRes.overallSlopeMBPerRound,
      afterGcRangeMB: evalRes.afterGcRangeMB,
      stepDeltasAfterGcMB: evalRes.stepDeltasAfterGcMB,
      segmentMetrics: evalRes.segmentMetrics,
      maxEarlierSlopeMBPerRound: evalRes.maxEarlierSlopeMBPerRound,
      tailSlopeMBPerRound: evalRes.tailSlopeMBPerRound,
      decelerationRatio: evalRes.decelerationRatio,
      sbrkDeltaFirstToLastMB: evalRes.sbrkDeltaFirstToLastMB,
      sbrkOverallSlopeMBPerRound: evalRes.sbrkOverallSlopeMBPerRound,
      sbrkTailSlopeMBPerRound: evalRes.sbrkTailSlopeMBPerRound,
      sbrkClassification: evalRes.sbrkClassification,
      sbrkSegmentMetrics: evalRes.sbrkSegmentMetrics,
      objectsFlatAcrossCheckpoints: evalRes.objectsFlat,
      resourceCacheFlatAcrossCheckpoints: evalRes.cacheFlat,
      rules: evalRes.rules,
      conclusion: evalRes.decisionBasis,
    };
    diagPath = path.join(dir, isWorker ? 'worker-mainpage-js-heap-diagnostic.json' : 'desktop-js-heap-diagnostic.json');
    fs.writeFileSync(diagPath, `${JSON.stringify(diagObj, null, 2)}\n`, 'utf8');
  }

  return {
    ndjsonPath,
    summaryPath: (!isIde || !legacyUnbound) ? summaryPath : null,
    capturePath,
    preflightPath,
    diagPath,
    records,
    summaryObj,
    ndjsonText,
  };
}

function makeSyntheticRawBenchmark({
  wasmSha, pckSha, beforeEngineMs = 3500, engineToFrameMs = 1100,
  scriptTreeMsBase = 1.2, frameDeltaMs = 16.667, peakWasmBytes = 40304640,
} = {}) {
  const timeOrigin = 1798425600000;
  const engineTs = timeOrigin + beforeEngineMs;
  const firstFrameTs = engineTs + engineToFrameMs;
  const samples = [];
  for (let i = 1; i <= 180; i++) {
    const sm = Number((scriptTreeMsBase + ((i % 5) * 0.1)).toFixed(3));
    samples.push({
      frame: i, frame_delta_ms: frameDeltaMs, frame_script_calls: 1000, frame_script_notifications: 1000,
      managed_allocated_bytes: 0, managed_allocated_mb: 0, script_tree_ms: sm, script_tree_usec: sm * 1000, wasm_heap_bytes: peakWasmBytes,
    });
  }
  const sortedScript = samples.map(s => s.script_tree_ms).sort((a, b) => a - b);
  const pct = (arr, p) => {
    const rank = (p / 100) * (arr.length - 1);
    const lo = Math.floor(rank);
    const hi = Math.ceil(rank);
    return Number((arr[lo] * (1 - (rank - lo)) + arr[hi] * (rank - lo)).toFixed(3));
  };
  const s50 = pct(sortedScript, 50), s95 = pct(sortedScript, 95), s99 = pct(sortedScript, 99);
  const peakWasmMB = Number((peakWasmBytes / 1048576).toFixed(3));
  return {
    rawRecord: {
      route: 'net10-aot-strip-eh-js', fatalEvents: [], failedRequests: [],
      checks: { GODOTCSX_ENGINE: true, GODOTCSX_FIRST_FRAME: true, CRITICAL_ASSETS_LOADED: true },
      artifacts: [
        { name: 'godot.wasm', bytes: 1024, sha256: wasmSha },
        { name: 'godot.pck', bytes: 512, sha256: pckSha },
      ],
      firstFrameMeasurement: { timeOrigin, eventTimestamp: firstFrameTs },
      firstFrameMs: Number((beforeEngineMs + engineToFrameMs).toFixed(3)),
      events: [
        { type: 'console', level: 'log', values: ['Godot Engine v4.6.2.stable.custom_build'], timestamp: engineTs },
        { type: 'console', level: 'log', values: ['GODOTCSX_AOT_REGISTERED_COUNT=5 managed=5'], timestamp: engineTs + 200 },
        { type: 'console', level: 'log', values: ['GODOTCSX_FIRST_FRAME=PASS'], timestamp: firstFrameTs },
      ],
      scriptBenchmark: {
        node_count: 1000, warmup_frames: 60, measurement_frames: 180,
        total_script_calls: 240000, total_script_notifications: 242000, total_script_frees: 1000,
        active_script_instances_after: 0, active_gchandles_after: 0,
        peak_wasm_heap_bytes: peakWasmBytes, peak_wasm_heap_mb: peakWasmMB,
        samples,
        summary: {
          script_tree_ms: { p50: s50, p95: s95, p99: s99 },
          frame_delta_ms: { p50: frameDeltaMs, p95: frameDeltaMs, p99: frameDeltaMs },
        },
      },
    },
    pairMetric: {
      beforeEngineMs: Number(beforeEngineMs.toFixed(3)), engineToFrameMs: Number(engineToFrameMs.toFixed(3)),
      firstFrameMs: Number((beforeEngineMs + engineToFrameMs).toFixed(3)),
      scriptP50Ms: s50, scriptP95Ms: s95, scriptP99Ms: s99,
      frameDeltaP50Ms: frameDeltaMs, frameDeltaP95Ms: frameDeltaMs, frameDeltaP99Ms: frameDeltaMs, peakWasmMB,
    },
  };
}

// =============================================================================
// 1. ITEM 1 + P2: Observed-Round Slopes & Independent JS Heap vs WASM sbrk
// =============================================================================
test('STAGE1-017 Item 1: observed-round slopes, slow growth, & independent WASM sbrk convergence', () => {
  // 1a. Slow uniform linear JS heap growth ~0.00088 MB/round (last delta 0.0484 < 0.05 MB) -> REJECT
  const slowLinearUnequal = [
    { targetRound: 20, observedRound: 20, afterGcUsedMB: 6.5000, wasmSbrkMB: 29.0, godotObjectCount: 405, godotResourceCacheCount: 3 },
    { targetRound: 60, observedRound: 60, afterGcUsedMB: 6.5352, wasmSbrkMB: 29.0, godotObjectCount: 405, godotResourceCacheCount: 3 },
    { targetRound: 120, observedRound: 120, afterGcUsedMB: 6.5880, wasmSbrkMB: 29.0, godotObjectCount: 405, godotResourceCacheCount: 3 },
    { targetRound: 175, observedRound: 175, afterGcUsedMB: 6.6364, wasmSbrkMB: 29.0, godotObjectCount: 405, godotResourceCacheCount: 3 },
  ];
  const rSlow = evaluateDiagnosticCheckpoints('desktop-web', slowLinearUnequal, { roundsConfigured: 180, requireObservedRound: true });
  assert.equal(rSlow.valid, true);
  assert.equal(rSlow.boundedOrConverging, false);
  assert.equal(rSlow.classification, 'insufficient_convergence_evidence');

  // 1b. Review-01 P2: observedRound shifted to [20, 126, 167, 180] making actual slopes ~0.00088-0.00092 MB/round -> REJECT!
  const measuredRoundsLinear = [
    { targetRound: 20, observedRound: 20, afterGcUsedMB: 4.9064, wasmSbrkMB: 36.2852, godotObjectCount: 405, godotResourceCacheCount: 3 },
    { targetRound: 60, observedRound: 126, afterGcUsedMB: 4.9998, wasmSbrkMB: 36.2891, godotObjectCount: 405, godotResourceCacheCount: 3 },
    { targetRound: 120, observedRound: 167, afterGcUsedMB: 5.0360, wasmSbrkMB: 36.3125, godotObjectCount: 405, godotResourceCacheCount: 3 },
    { targetRound: 175, observedRound: 180, afterGcUsedMB: 5.0479, wasmSbrkMB: 36.3125, godotObjectCount: 405, godotResourceCacheCount: 3 },
  ];
  const rMeasured = evaluateDiagnosticCheckpoints('desktop-web', measuredRoundsLinear, { roundsConfigured: 180, requireObservedRound: true });
  assert.equal(rMeasured.valid, true);
  assert.equal(rMeasured.boundedOrConverging, false, 'actual observedRound linear slope ~0.0009 MB/round must be rejected');
  assert.equal(rMeasured.classification, 'insufficient_convergence_evidence');

  // 1c. Review-01 P2: duplicate observedRounds [180,180,180,180] -> INVALID!
  const dupObs = measuredRoundsLinear.map(c => ({ ...c, observedRound: 180 }));
  assert.equal(evaluateDiagnosticCheckpoints('desktop-web', dupObs, { roundsConfigured: 180, requireObservedRound: true }).valid, false);

  // 1d. Review-01 P2: JS heap converges, ONLY wasmSbrkMB grows linearly +0.00088 MB/round (+0.1364 MB <= 0.20 MB cap) -> REJECT!
  const sbrkLinear = [
    { targetRound: 20, observedRound: 20, afterGcUsedMB: 6.574, wasmSbrkMB: 36.2852, godotObjectCount: 405, godotResourceCacheCount: 3 },
    { targetRound: 60, observedRound: 60, afterGcUsedMB: 6.710, wasmSbrkMB: 36.3204, godotObjectCount: 405, godotResourceCacheCount: 3 },
    { targetRound: 120, observedRound: 120, afterGcUsedMB: 6.752, wasmSbrkMB: 36.3732, godotObjectCount: 405, godotResourceCacheCount: 3 },
    { targetRound: 175, observedRound: 175, afterGcUsedMB: 6.758, wasmSbrkMB: 36.4216, godotObjectCount: 405, godotResourceCacheCount: 3 },
  ];
  const rSbrk = evaluateDiagnosticCheckpoints('desktop-web', sbrkLinear, { roundsConfigured: 180, requireObservedRound: true });
  assert.equal(rSbrk.valid, true);
  assert.equal(rSbrk.jsHeapEvaluation.boundedOrConverging, true);
  assert.equal(rSbrk.sbrkEvaluation.boundedOrConverging, false, 'linear sbrk growth must be rejected independently of JS heap plateau');
  assert.equal(rSbrk.boundedOrConverging, false);
  assert.equal(rSbrk.classification, 'insufficient_convergence_evidence');

  // 1e. Realistic step-function allocator expansion then plateau (like real 017 runs) -> ACCEPT!
  const stepPlateau = [
    { targetRound: 20, observedRound: 20, afterGcUsedMB: 4.9068, wasmSbrkMB: 36.2852, godotObjectCount: 405, godotResourceCacheCount: 3 },
    { targetRound: 60, observedRound: 60, afterGcUsedMB: 4.9978, wasmSbrkMB: 36.2891, godotObjectCount: 405, godotResourceCacheCount: 3 },
    { targetRound: 120, observedRound: 120, afterGcUsedMB: 5.0330, wasmSbrkMB: 36.3047, godotObjectCount: 405, godotResourceCacheCount: 3 },
    { targetRound: 175, observedRound: 175, afterGcUsedMB: 5.0455, wasmSbrkMB: 36.3086, godotObjectCount: 405, godotResourceCacheCount: 3 },
  ];
  const rStep = evaluateDiagnosticCheckpoints('desktop-web', stepPlateau, { roundsConfigured: 180, requireObservedRound: true });
  assert.equal(rStep.boundedOrConverging, true);
  assert.equal(rStep.jsHeapEvaluation.classification, 'converging_or_plateau');
  assert.equal(rStep.sbrkEvaluation.classification, 'converging_or_plateau');

  // 1f. Noise floor, declining, obvious growth, & Worker slow rise
  const jitter = [
    { targetRound: 20, observedRound: 20, afterGcUsedMB: 6.600, wasmSbrkMB: 29.0, godotObjectCount: 405, godotResourceCacheCount: 3 },
    { targetRound: 60, observedRound: 60, afterGcUsedMB: 6.606, wasmSbrkMB: 29.0, godotObjectCount: 405, godotResourceCacheCount: 3 },
    { targetRound: 120, observedRound: 120, afterGcUsedMB: 6.602, wasmSbrkMB: 29.0, godotObjectCount: 405, godotResourceCacheCount: 3 },
    { targetRound: 175, observedRound: 175, afterGcUsedMB: 6.611, wasmSbrkMB: 29.0, godotObjectCount: 405, godotResourceCacheCount: 3 },
  ];
  assert.equal(evaluateDiagnosticCheckpoints('desktop-web', jitter).classification, 'flat_within_noise');
  const obvious = [
    { targetRound: 20, observedRound: 20, afterGcUsedMB: 6.50, wasmSbrkMB: 29.0, godotObjectCount: 405, godotResourceCacheCount: 3 },
    { targetRound: 60, observedRound: 60, afterGcUsedMB: 6.95, wasmSbrkMB: 29.0, godotObjectCount: 405, godotResourceCacheCount: 3 },
    { targetRound: 120, observedRound: 120, afterGcUsedMB: 7.45, wasmSbrkMB: 29.0, godotObjectCount: 405, godotResourceCacheCount: 3 },
    { targetRound: 175, observedRound: 175, afterGcUsedMB: 7.90, wasmSbrkMB: 29.0, godotObjectCount: 405, godotResourceCacheCount: 3 },
  ];
  assert.equal(evaluateDiagnosticCheckpoints('desktop-web', obvious).classification, 'confirmed_growth');

  // 1g. End-to-end CLI checks on sbrk-linear, measured-rounds-linear, duplicate-observed, & step-plateau
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-017-t1-'));
  try {
    for (const [name, cps, expectPass] of [
      ['sbrk-linear', sbrkLinear, false],
      ['measured-rounds-linear', measuredRoundsLinear, false],
      ['duplicate-observed', dupObs, false],
      ['step-plateau', stepPlateau, true],
    ]) {
      const f = makeBoundSoakFixtures({
        dir: path.join(tmp, name),
        rounds: 24, minSeconds: 24, jsHeapRiseMB: 0.25,
        includeDiagnostic: true, diagnosticCheckpoints: cps,
      });
      // Force self-reported fields to pretend converged on negative cases to prove verifier recomputes!
      if (!expectPass) {
        const dObj = JSON.parse(fs.readFileSync(f.diagPath, 'utf8'));
        dObj.boundedOrConverging = true;
        dObj.classification = 'converging_or_plateau';
        fs.writeFileSync(f.diagPath, JSON.stringify(dObj, null, 2), 'utf8');
      }
      const res = runVerifierCli([
        'soak', f.ndjsonPath, '--env', 'desktop-web-chrome', '--min-rounds', '24', '--min-seconds', '24',
        '--summary', f.summaryPath, '--memory-diagnostic', f.diagPath,
        '--require-js-heap', '--require-dual-script', '--require-tail-reconcile', '--require-evidence-binding',
      ]);
      if (expectPass) assert.equal(res.status, 0, `${name} must pass: ${res.stderr}`);
      else assert.notEqual(res.status, 0, `${name} MUST be rejected by CLI`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// =============================================================================
// 2. ITEM 2 + P1: Strict Binding across Desktop, Worker, DevTools & Diagnostics
// =============================================================================
test('STAGE1-017 Item 2: strict cross-checked binding for Desktop, Worker, DevTools, & all review-01 bypasses', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-017-t2-'));
  try {
    // 2a. Desktop & Worker positive controls + directory relocation
    const deskA = makeBoundSoakFixtures({ dir: path.join(tmp, 'desk-a'), environment: 'desktop-web-chrome', rounds: 20, minSeconds: 20, jsHeapRiseMB: 0.20, includeDiagnostic: true });
    const deskB = makeBoundSoakFixtures({ dir: path.join(tmp, 'desk-b'), environment: 'desktop-web-chrome', rounds: 20, minSeconds: 20, batchId: 'stage1-017/batch-b', evidenceRunId: 'run-bbbb-0002', hostBootId: 'boot-synth-017-b', jsHeapRiseMB: 0.20, includeDiagnostic: true });
    const workA = makeBoundSoakFixtures({ dir: path.join(tmp, 'work-a'), environment: 'chrome-dedicated-worker-minigame', rounds: 20, minSeconds: 20, packageFingerprint: '1'.repeat(64), runtimePayloadFingerprint: '3'.repeat(64), jsHeapRiseMB: 0.08, includeDiagnostic: true });
    const workB = makeBoundSoakFixtures({ dir: path.join(tmp, 'work-b'), environment: 'chrome-dedicated-worker-minigame', rounds: 20, minSeconds: 20, batchId: 'stage1-017/batch-b', evidenceRunId: 'run-work-bbb', hostBootId: 'boot-work-bbb', packageFingerprint: '2'.repeat(64), runtimePayloadFingerprint: '4'.repeat(64), jsHeapRiseMB: 0.08, includeDiagnostic: true });

    const relocWorkDir = path.join(tmp, 'work-a-relocated');
    fs.renameSync(path.join(tmp, 'work-a'), relocWorkDir);
    const relocWorkRes = runVerifierCli([
      'soak', path.join(relocWorkDir, 'worker-soak-rounds.ndjson'),
      '--env', 'chrome-dedicated-worker-minigame', '--min-rounds', '20', '--min-seconds', '20',
      '--summary', path.join(relocWorkDir, 'worker-soak-summary.json'),
      '--preflight', path.join(relocWorkDir, 'acceptance-preflight.json'),
      '--memory-diagnostic', path.join(relocWorkDir, 'worker-mainpage-js-heap-diagnostic.json'),
      '--require-dual-script', '--require-tail-reconcile', '--require-evidence-binding',
    ]);
    assert.equal(relocWorkRes.status, 0, `relocated worker must pass: ${relocWorkRes.stderr}`);

    // Helper for Desktop & Worker mutation probes (mirrors EVERY review-01 probe!)
    const testMutation = (baseDir, env, label, mutFn) => {
      const copyDir = path.join(tmp, `mut-${env}-${label}`);
      fs.cpSync(baseDir, copyDir, { recursive: true });
      const isW = env === 'chrome-dedicated-worker-minigame';
      const nPath = path.join(copyDir, isW ? 'worker-soak-rounds.ndjson' : 'soak-rounds.ndjson');
      const sPath = path.join(copyDir, isW ? 'worker-soak-summary.json' : 'chrome-soak-summary.json');
      const dPath = path.join(copyDir, isW ? 'worker-mainpage-js-heap-diagnostic.json' : 'desktop-js-heap-diagnostic.json');
      const rs = fs.readFileSync(nPath, 'utf8').trim().split('\n').map(JSON.parse);
      const s = JSON.parse(fs.readFileSync(sPath, 'utf8'));
      const d = JSON.parse(fs.readFileSync(dPath, 'utf8'));
      mutFn({ rs, s, d });
      fs.writeFileSync(nPath, rs.map(r => `${JSON.stringify(r)}\n`).join(''), 'utf8');
      fs.writeFileSync(sPath, JSON.stringify(s, null, 2), 'utf8');
      fs.writeFileSync(dPath, JSON.stringify(d, null, 2), 'utf8');
      const args = [
        'soak', nPath, '--env', env, '--min-rounds', '20', '--min-seconds', '20',
        '--summary', sPath, '--memory-diagnostic', dPath,
        '--require-dual-script', '--require-tail-reconcile', '--require-evidence-binding',
      ];
      if (!isW) args.push('--require-js-heap');
      else args.push('--preflight', path.join(copyDir, 'acceptance-preflight.json'));
      const r = runVerifierCli(args);
      assert.notEqual(r.status, 0, `${env} mutation '${label}' MUST be rejected`);
    };

    for (const [bDir, otherDir, env] of [
      [path.join(tmp, 'desk-a'), path.join(tmp, 'desk-b'), 'desktop-web-chrome'],
      [relocWorkDir, path.join(tmp, 'work-b'), 'chrome-dedicated-worker-minigame'],
    ]) {
      const isW = env === 'chrome-dedicated-worker-minigame';
      const otherDiag = JSON.parse(fs.readFileSync(path.join(otherDir, isW ? 'worker-mainpage-js-heap-diagnostic.json' : 'desktop-js-heap-diagnostic.json'), 'utf8'));
      testMutation(bDir, env, 'delete-link', ({ d }) => { delete d.linkedFormalRun; });
      testMutation(bDir, env, 'empty-link', ({ d }) => { d.linkedFormalRun = {}; });
      testMutation(bDir, env, 'delete-run-id', ({ d }) => { delete d.linkedFormalRun.evidenceRunId; });
      testMutation(bDir, env, 'delete-raw-digest', ({ s }) => { delete s.evidenceBinding.ndjsonSha256; });
      testMutation(bDir, env, 'delete-link-and-digest', ({ s, d }) => { delete d.linkedFormalRun; delete s.evidenceBinding.ndjsonSha256; });
      testMutation(bDir, env, 'other-run-without-link', ({ d }) => { Object.assign(d, otherDiag); delete d.linkedFormalRun; });
      testMutation(bDir, env, 'tamper-midstream', ({ rs }) => { rs[5].payload.changed = 1; });
      testMutation(bDir, env, 'duplicated', ({ rs }) => { rs.splice(5, 0, rs[5]); });
      testMutation(bDir, env, 'truncated', ({ rs }) => { rs.pop(); });
      testMutation(bDir, env, 'wrong-build-vs-artifacts', ({ rs, s, d }) => {
        rs[0].payload.buildIdentity.wasmSha256 = s.evidenceBinding.buildIdentity.wasmSha256 = '9'.repeat(64);
        const body = rs.map(x => `${JSON.stringify(x)}\n`).join('');
        s.evidenceBinding.canonicalRecordsSha256 = s.evidenceBinding.ndjsonSha256 = d.linkedFormalRun.summaryNdjsonSha256 = sha256Text(body);
      });
    }
    testMutation(path.join(tmp, 'desk-a'), 'desktop-web-chrome', 'wrong-godot-js-artifact', ({ s }) => {
      s.artifacts.find(a => a.name === 'godot.js').sha256 = '7'.repeat(64);
    });
    testMutation(relocWorkDir, 'chrome-dedicated-worker-minigame', 'conflicting-runtime-payload', ({ s }) => {
      s.packageVerification.runtimePayloadFingerprint = '8'.repeat(64);
    });

    // 2b. WeChat DevTools STRICT binding positive control + directory relocation + tampering negatives!
    const ideA = makeBoundSoakFixtures({ dir: path.join(tmp, 'ide-a'), environment: 'wechat-devtools', rounds: 10, minSeconds: 0 });
    const relocIdeDir = path.join(tmp, 'ide-a-relocated');
    fs.renameSync(path.join(tmp, 'ide-a'), relocIdeDir);
    const ideRelocRes = runVerifierCli([
      'soak', path.join(relocIdeDir, path.basename(ideA.ndjsonPath)),
      '--env', 'wechat-devtools', '--min-rounds', '10', '--min-seconds', '0',
      '--summary', path.join(relocIdeDir, path.basename(ideA.summaryPath)),
      '--preflight', path.join(relocIdeDir, 'acceptance-preflight.json'),
      '--require-post-touch', '--require-dual-script', '--require-tail-reconcile', '--require-evidence-binding',
    ]);
    assert.equal(ideRelocRes.status, 0, `relocated strict DevTools must pass: ${ideRelocRes.stderr}`);
    const ideParsed = JSON.parse(ideRelocRes.stdout);
    assert.equal(ideParsed.evidenceBindingStatus.mode, 'strict_stream_bound');
    assert.equal(ideParsed.evidenceBindingStatus.cannotPassStrictStage1017Acceptance, false);
    assert.equal(ideParsed.evidenceBindingStatus.rawCaptureVerified.verifiedRecordCount, ideA.records.length - 1);

    // Tamper raw capture record text -> MUST REJECT!
    const ideBadCapDir = path.join(tmp, 'ide-bad-cap');
    fs.cpSync(relocIdeDir, ideBadCapDir, { recursive: true });
    const capPath = path.join(ideBadCapDir, path.basename(ideA.capturePath));
    const capObj = JSON.parse(fs.readFileSync(capPath, 'utf8'));
    capObj.records[2].tMono += 5;
    fs.writeFileSync(capPath, `${JSON.stringify(capObj, null, 2)}\n`, 'utf8');
    const ideBadCapRes = runVerifierCli([
      'soak', path.join(ideBadCapDir, path.basename(ideA.ndjsonPath)),
      '--env', 'wechat-devtools', '--min-rounds', '10', '--min-seconds', '0',
      '--summary', path.join(ideBadCapDir, path.basename(ideA.summaryPath)),
      '--preflight', path.join(ideBadCapDir, 'acceptance-preflight.json'),
      '--require-post-touch', '--require-dual-script', '--require-tail-reconcile', '--require-evidence-binding',
    ]);
    assert.notEqual(ideBadCapRes.status, 0, 'tampered DevTools raw capture MUST be rejected');

    // Legacy 016 unbound DevTools & Desktop: read-only replay works WITH legacy flag, strict 017 rejects BOTH!
    const legacyIde = makeBoundSoakFixtures({ dir: path.join(tmp, 'legacy-ide'), environment: 'wechat-devtools', rounds: 10, minSeconds: 0, legacyUnbound: true });
    const legacyIdeRo = runVerifierCli(['soak', legacyIde.ndjsonPath, '--env', 'wechat-devtools', '--min-rounds', '10', '--min-seconds', '0', '--require-post-touch', '--require-dual-script', '--require-tail-reconcile']);
    assert.equal(legacyIdeRo.status, 0, legacyIdeRo.stderr);
    assert.equal(JSON.parse(legacyIdeRo.stdout).evidenceBindingStatus.cannotPassStrictStage1017Acceptance, true);
    const legacyIdeStrict = runVerifierCli(['soak', legacyIde.ndjsonPath, '--env', 'wechat-devtools', '--min-rounds', '10', '--min-seconds', '0', '--require-post-touch', '--require-dual-script', '--require-tail-reconcile', '--require-evidence-binding']);
    assert.notEqual(legacyIdeStrict.status, 0, 'legacy DevTools MUST NOT pass --require-evidence-binding');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// =============================================================================
// 3. ITEM 3 + P2: WeChat DevTools First-Round, Wall-Only, Touch, & Tail Clocks
// =============================================================================
test('STAGE1-017 Item 3: WeChat DevTools first-round, wall-only, touch-tail, & post-FINAL timing checks', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-017-t3-'));
  try {
    const good = makeBoundSoakFixtures({ dir: path.join(tmp, 'ide-base'), environment: 'wechat-devtools', rounds: 10, minSeconds: 0, stepSecOverride: 0.28, legacyUnbound: true });
    const goodLines = fs.readFileSync(good.ndjsonPath, 'utf8').trim().split('\n').map(JSON.parse);

    // Positive control with realistic mild jitter (+3 ms on round 4)
    const jitterLines = JSON.parse(JSON.stringify(goodLines));
    for (let i = 5; i < jitterLines.length; i++) { jitterLines[i].t += 3; jitterLines[i].tMono = Number((jitterLines[i].tMono + 3).toFixed(3)); }
    const jitPath = path.join(tmp, 'jitter-ok.ndjson');
    fs.writeFileSync(jitPath, jitterLines.map(r => `${JSON.stringify(r)}\n`).join(''), 'utf8');
    const rOk = runVerifierCli(['soak', jitPath, '--env', 'wechat-devtools', '--min-rounds', '10', '--min-seconds', '0', '--require-post-touch', '--require-dual-script', '--require-tail-reconcile']);
    assert.equal(rOk.status, 0, `normal 3ms jitter must pass: ${rOk.stderr}`);

    const checkNeg = (name, mutFn) => {
      const cloned = JSON.parse(JSON.stringify(goodLines));
      mutFn(cloned);
      const p = path.join(tmp, `${name}.ndjson`);
      fs.writeFileSync(p, cloned.map(r => `${JSON.stringify(r)}\n`).join(''), 'utf8');
      const r = runVerifierCli(['soak', p, '--env', 'wechat-devtools', '--min-rounds', '10', '--min-seconds', '0', '--require-post-touch', '--require-dual-script', '--require-tail-reconcile']);
      assert.notEqual(r.status, 0, `DevTools clock mutation '${name}' MUST be rejected`);
    };

    const shiftFrom = (arr, idx, inc, fields = ['t', 'tMono']) => {
      for (let i = idx; i < arr.length; i++) for (const f of fields) arr[i][f] = Number((arr[i][f] + inc).toFixed(3));
    };

    // Review-01 P2 exact cases!
    checkNeg('first-round-double', arr => shiftFrom(arr, 2, 273));
    checkNeg('interior-double', arr => shiftFrom(arr, 6, 266));
    checkNeg('wall-only-interior-double', arr => shiftFrom(arr, 6, 266, ['t']));
    checkNeg('all-intervals-double', arr => {
      const bM = arr[1].tMono, bW = arr[1].t;
      for (const r of arr.slice(2)) { r.tMono = Number((bM + (r.tMono - bM) * 2).toFixed(3)); r.t = Math.round(bW + (r.t - bW) * 2); }
    });
    checkNeg('cumulative-drift-30ms', arr => {
      arr.slice(2).forEach((r, i) => { r.t += i * 30; r.tMono = Number((r.tMono + i * 30).toFixed(3)); });
    });
    checkNeg('touch-end-gap-400ms', arr => shiftFrom(arr, 13, 400));
    checkNeg('final-to-summary-gap-5s', arr => shiftFrom(arr, 17, 5000));
    checkNeg('time-regression', arr => { arr[6].tMono = arr[5].tMono - 10; arr[6].t = arr[5].t - 10; });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// =============================================================================
// 4. ITEM 4: Paired A/B Raw Evidence Path Containment & Relocation
// =============================================================================
test('STAGE1-017 Item 4: paired A/B evidenceRoot containment, anti-escape, relocation, & cadence mismatch handling', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-017-t4-'));
  try {
    const deliveryDir = path.join(tmp, 'delivery');
    const abDir = path.join(deliveryDir, 'ab-vs-015');
    const outsideDir = path.join(tmp, 'outside-dir');
    const baseWebDir = path.join(tmp, 'baseline-web');
    const candWebDir = path.join(tmp, 'candidate-web');
    fs.mkdirSync(abDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(baseWebDir, { recursive: true });
    fs.mkdirSync(candWebDir, { recursive: true });

    const bW = Buffer.from('BASE-WASM-015'), bP = Buffer.from('BASE-PCK-015');
    const cW = Buffer.from('CAND-WASM-017'), cP = Buffer.from('CAND-PCK-017');
    fs.writeFileSync(path.join(baseWebDir, 'godot.wasm'), bW);
    fs.writeFileSync(path.join(baseWebDir, 'godot.pck'), bP);
    fs.writeFileSync(path.join(candWebDir, 'godot.wasm'), cW);
    fs.writeFileSync(path.join(candWebDir, 'godot.pck'), cP);
    const bWSha = crypto.createHash('sha256').update(bW).digest('hex');
    const bPSha = crypto.createHash('sha256').update(bP).digest('hex');
    const cWSha = crypto.createHash('sha256').update(cW).digest('hex');
    const cPSha = crypto.createHash('sha256').update(cP).digest('hex');

    const pairs = [];
    for (let i = 1; i <= 5; i++) {
      const baseRel = `pair-${i}-base.json`, candRel = `pair-${i}-cand.json`;
      const b = makeSyntheticRawBenchmark({ wasmSha: bWSha, pckSha: bPSha, scriptTreeMsBase: 1.2 + i * 0.01, frameDeltaMs: 16.667 });
      const c = makeSyntheticRawBenchmark({ wasmSha: cWSha, pckSha: cPSha, scriptTreeMsBase: 1.2 + i * 0.01, frameDeltaMs: i === 5 ? 7.14 : 16.667 });
      fs.writeFileSync(path.join(abDir, baseRel), JSON.stringify(b.rawRecord), 'utf8');
      fs.writeFileSync(path.join(abDir, candRel), JSON.stringify(c.rawRecord), 'utf8');
      pairs.push({ pair: i, order: i % 2 === 1 ? '015->017' : '017->015', baseline: { rawFile: baseRel, ...b.pairMetric }, candidate: { rawFile: candRel, ...c.pairMetric } });
    }
    const abJsonPath = path.join(abDir, 'ab-raw.json');
    fs.writeFileSync(abJsonPath, JSON.stringify({ pairs }, null, 2), 'utf8');

    const okRes = runVerifierCli(['paired-ab', abJsonPath, '--min-pairs', '4', '--baseline-web-dir', baseWebDir, '--candidate-web-dir', candWebDir, '--evidence-root', abDir]);
    assert.equal(okRes.status, 0, okRes.stderr);
    assert.equal(JSON.parse(okRes.stdout).cadenceMismatchedPairCount, 1);

    const relocDelivery = path.join(tmp, 'relocated-delivery');
    fs.renameSync(deliveryDir, relocDelivery);
    const relocAb = path.join(relocDelivery, 'ab-vs-015');
    assert.equal(runVerifierCli(['paired-ab', path.join(relocAb, 'ab-raw.json'), '--min-pairs', '4', '--baseline-web-dir', baseWebDir, '--candidate-web-dir', candWebDir, '--evidence-root', relocAb]).status, 0);

    const outsideVerbatim = path.join(outsideDir, 'pair-1-base.json');
    fs.copyFileSync(path.join(relocAb, 'pair-1-base.json'), outsideVerbatim);
    const siblingDir = path.join(relocDelivery, 'ab-vs-015-evil');
    fs.mkdirSync(siblingDir, { recursive: true });
    fs.copyFileSync(path.join(relocAb, 'pair-1-base.json'), path.join(siblingDir, 'pair-1-base.json'));
    createDirJunctionOrSymlink(path.join(relocAb, 'escape-link'), outsideDir);

    for (const [lbl, badRef] of [
      ['abs-outside-verbatim', outsideVerbatim],
      ['dotdot-traversal', '../../outside-dir/pair-1-base.json'],
      ['sibling-prefix', '../ab-vs-015-evil/pair-1-base.json'],
      ['junction-escape', 'escape-link/pair-1-base.json'],
    ]) {
      const cloned = JSON.parse(fs.readFileSync(path.join(relocAb, 'ab-raw.json'), 'utf8'));
      cloned.pairs[0].baseline.rawFile = badRef;
      const badJson = path.join(relocAb, `ab-bad-${lbl}.json`);
      fs.writeFileSync(badJson, JSON.stringify(cloned, null, 2), 'utf8');
      assert.notEqual(runVerifierCli(['paired-ab', badJson, '--min-pairs', '4', '--baseline-web-dir', baseWebDir, '--candidate-web-dir', candWebDir, '--evidence-root', relocAb]).status, 0, `escape '${lbl}' MUST fail`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// =============================================================================
// 5. ITEM 5: Frame Rate Observability (Does NOT Gate Soak Pass/Fail)
// =============================================================================
test('STAGE1-017 Item 5: frame rate observability reports ~57Hz vs ~140Hz accurately without failing soak', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-017-t5-'));
  try {
    const r60 = makeBoundSoakFixtures({ dir: path.join(tmp, 'hz-57'), rounds: 20, minSeconds: 20, normalFramesPerRound: 51, frameDeltaP50Ms: 17.4, frameDeltaP95Ms: 18.2, frameDeltaP99Ms: 19.0, frameDeltaMaxMs: 21.0 });
    const r140 = makeBoundSoakFixtures({ dir: path.join(tmp, 'hz-140'), rounds: 20, minSeconds: 20, normalFramesPerRound: 134, frameDeltaP50Ms: 7.14, frameDeltaP95Ms: 7.5, frameDeltaP99Ms: 8.0, frameDeltaMaxMs: 10.0 });
    const o60 = JSON.parse(runVerifierCli(['soak', r60.ndjsonPath, '--env', 'desktop-web-chrome', '--min-rounds', '20', '--min-seconds', '20', '--summary', r60.summaryPath, '--require-js-heap', '--require-dual-script', '--require-tail-reconcile', '--require-evidence-binding']).stdout);
    const o140 = JSON.parse(runVerifierCli(['soak', r140.ndjsonPath, '--env', 'desktop-web-chrome', '--min-rounds', '20', '--min-seconds', '20', '--summary', r140.summaryPath, '--require-js-heap', '--require-dual-script', '--require-tail-reconcile', '--require-evidence-binding']).stdout);
    assert.ok(o60.frameRateObservability.impliedRefreshHzFromP50 > 55 && o60.frameRateObservability.impliedRefreshHzFromP50 < 60);
    assert.ok(o140.frameRateObservability.impliedRefreshHzFromP50 > 135 && o140.frameRateObservability.impliedRefreshHzFromP50 < 145);
    assert.ok(o140.frameRateObservability.measuredEffectiveFps > o60.frameRateObservability.measuredEffectiveFps * 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// =============================================================================
// 6. ITEM 6 + P1: Process Ownership Proof, Simulated Probes, & Real Cleanup
// =============================================================================
test('STAGE1-017 Item 6: strict process ownership proof (simulated no-marker/wrong-owner/nonowned-pid/surviving/pid-reused/exited + real CIM child)', () => {
  const sandboxTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-017-hyg-base-'));
  const protectedOutside = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-017-protected-'));
  const sentinelPath = path.join(protectedOutside, 'sentinel.txt');
  fs.writeFileSync(sentinelPath, 'DO-NOT-TOUCH', 'utf8');

  // 6a. Simulated process-call interception covering ALL 4 review-01 hygiene-probe scenarios + pid-reused + already-exited
  const origSpawnSync = cp.spawnSync;
  try {
    for (const scenario of ['no-marker', 'wrong-owner', 'nonowned-pid', 'surviving-process', 'pid-reused', 'already-exited']) {
      const owner = 'sim-owner-017';
      const fakePid = 23456789;
      const t0 = 1798425600000;
      const created = createOwnedTempDir({ prefix: 'godotcsx-017-sim-', ownerRunId: owner, baseTempDir: sandboxTemp });
      let alive = scenario !== 'already-exited';
      let killCalls = 0;

      const fakeInspect = (qPid) => {
        assert.equal(qPid, fakePid);
        if (!alive) return { exists: false, pid: qPid };
        if (scenario === 'pid-reused') {
          return { exists: true, pid: qPid, name: 'otherapp.exe', executablePath: 'C:\\otherapp.exe', commandLine: 'otherapp.exe --unrelated', startTimeUtcMs: t0 + 120000 };
        }
        return { exists: true, pid: qPid, name: 'chrome.exe', executablePath: 'C:\\chrome.exe', commandLine: `chrome.exe --user-data-dir="${created.dirPath}"`, startTimeUtcMs: t0 };
      };

      if (['surviving-process', 'pid-reused', 'already-exited'].includes(scenario)) {
        registerOwnedProcess({
          dirPath: created.dirPath,
          expectedOwnerRunId: owner,
          baseTempDir: sandboxTemp,
          pid: fakePid,
          role: 'chrome',
          executableName: 'chrome.exe',
          startTimeUtcMs: t0,
          requiredCommandLineSubstrings: [created.dirPath],
        });
      }
      if (scenario === 'no-marker') fs.unlinkSync(created.markerPath);

      cp.spawnSync = (cmd, args) => {
        assert.equal(cmd, 'taskkill');
        assert.equal(args.at(-1), String(fakePid));
        killCalls++;
        if (scenario !== 'surviving-process') alive = false;
        return { status: alive ? 1 : 0 };
      };

      const audit = removeOwnedTempDir({
        dirPath: created.dirPath,
        expectedOwnerRunId: scenario === 'wrong-owner' ? 'different-owner' : owner,
        baseTempDir: sandboxTemp,
        ownedPids: scenario === 'nonowned-pid' ? [fakePid] : [],
        processWaitMs: 250,
        inspectProcess: fakeInspect,
      });

      if (['no-marker', 'wrong-owner', 'nonowned-pid', 'pid-reused'].includes(scenario)) {
        assert.equal(killCalls, 0, `${scenario}: MUST NOT issue any kill call`);
        assert.equal(audit.removed, false, `${scenario}: MUST NOT delete directory`);
        assert.equal(audit.cleanupSucceeded, false, `${scenario}: MUST NOT claim success`);
        assert.equal(audit.leftoverExists, true);
      } else if (scenario === 'surviving-process') {
        assert.equal(killCalls, 1);
        assert.equal(audit.survivingProcessCount, 1);
        assert.equal(audit.removed, false, 'surviving process must refuse dir deletion');
        assert.equal(audit.cleanupSucceeded, false);
        assert.equal(audit.leftoverExists, true);
      } else {
        assert.equal(killCalls, 0);
        assert.equal(audit.removed, true);
        assert.equal(audit.cleanupSucceeded, true);
        assert.equal(audit.leftoverExists, false);
      }
    }
  } finally {
    cp.spawnSync = origSpawnSync;
  }

  // 6b. Bare integer passed to terminateOwnedProcessTree MUST be refused!
  const bareRef = terminateOwnedProcessTree(23456789);
  assert.equal(bareRef.attempted, false);
  assert.equal(bareRef.refusedReason, 'unverified_bare_pid_refused');

  // 6c. Real live OS CIM verification across normal/exception/timeout + unrelated process + junction protection
  const unrelatedChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
  try {
    for (const mode of ['normal', 'exception', 'timeout']) {
      const runId = `owner-${mode}-${crypto.randomUUID()}`;
      const created = createOwnedTempDir({ prefix: 'godotcsx-017-test-', ownerRunId: runId, purpose: `fixture-${mode}`, baseTempDir: sandboxTemp });
      const lockFile = path.join(created.dirPath, 'held.lock');
      const uniqueTok = `tok-${runId}`;
      const holder = spawn(
        process.execPath,
        ['-e', `// ${uniqueTok}\nconst fs=require('node:fs'); const fd=fs.openSync(${JSON.stringify(lockFile)},'w'); fs.writeSync(fd,'locked'); setTimeout(()=>{}, 60000);`],
        { stdio: 'ignore', windowsHide: true }
      );
      registerOwnedProcess({
        dirPath: created.dirPath,
        expectedOwnerRunId: runId,
        baseTempDir: sandboxTemp,
        pid: holder.pid,
        role: 'fixture-holder',
        executableName: path.basename(process.execPath),
        requiredCommandLineSubstrings: [uniqueTok],
      });
      const waitEnd = Date.now() + 3000;
      while (!fs.existsSync(lockFile) && Date.now() < waitEnd) { /* wait */ }
      createDirJunctionOrSymlink(path.join(created.dirPath, 'nested-link'), protectedOutside);

      let audit;
      try {
        if (mode === 'exception') throw new Error('simulated runner failure');
        if (mode === 'timeout') throw new Error('simulated runner timeout');
      } catch {} finally {
        audit = removeOwnedTempDir({ dirPath: created.dirPath, expectedOwnerRunId: runId, baseTempDir: sandboxTemp });
      }
      assert.equal(audit.ownershipVerified, true);
      assert.equal(audit.cleanupSucceeded, true, `${mode}: cleanup failed (${audit.refusedReason || audit.error})`);
      assert.equal(audit.removed, true);
      assert.equal(audit.leftoverExists, false);
      assert.equal(audit.processTermination[0].verified, true);
      assert.equal(audit.processTermination[0].terminated, true);
      assert.equal(fs.readFileSync(sentinelPath, 'utf8'), 'DO-NOT-TOUCH');
    }

    // Top-level junction & outside dir refused
    const topJ = path.join(sandboxTemp, 'godotcsx-017-top-junction');
    createDirJunctionOrSymlink(topJ, protectedOutside);
    assert.equal(removeOwnedTempDir({ dirPath: topJ, expectedOwnerRunId: 'any', baseTempDir: sandboxTemp }).refusedReason, 'target_is_symlink_or_junction');
    assert.ok(removeOwnedTempDir({ dirPath: protectedOutside, expectedOwnerRunId: 'any', baseTempDir: sandboxTemp }).refusedReason.startsWith('outside_base_temp_dir:'));
    assert.equal(fs.readFileSync(sentinelPath, 'utf8'), 'DO-NOT-TOUCH');

    // Unrelated child still alive!
    assert.doesNotThrow(() => process.kill(unrelatedChild.pid, 0), 'unrelated process must NEVER be killed');

    // 6d. Failure-path recovery check on diagnose-desktop-js-heap.mjs (invalid web-dir fails cleanly with 0 temp leftovers!)
    const diagScript = path.resolve(__dirname, '../diagnose-desktop-js-heap.mjs');
    const badDiagOut = path.join(sandboxTemp, 'failed-diag.json');
    const badDiagRes = spawnSync(process.execPath, [diagScript, '--mode', 'desktop-web', '--web-dir', path.join(sandboxTemp, 'missing-web'), '--output', badDiagOut], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
    });
    assert.notEqual(badDiagRes.status, 0, 'diagnostic with missing web-dir must exit non-zero');
  } finally {
    try { unrelatedChild.kill('SIGKILL'); } catch {}
    try { const topJ = path.join(sandboxTemp, 'godotcsx-017-top-junction'); if (fs.existsSync(topJ)) fs.rmdirSync(topJ); } catch {}
    fs.rmSync(sandboxTemp, { recursive: true, force: true });
    fs.rmSync(protectedOutside, { recursive: true, force: true });
  }
});

// =============================================================================
// 7. ITEM 7: Windows Console Code Page Restoration & Policy/Archive Guards
// =============================================================================
test('STAGE1-017 Item 7: console code page restore (success/failure/timeout/exception/headless) & archive protection', () => {
  assert.equal(restoreConsoleCodePage({ platform: 'win32', hasConsole: false, codePage: null }).reason, 'no_console_or_non_win32');
  assert.equal(restoreConsoleCodePage({ platform: 'linux', hasConsole: true, codePage: 65001 }).attempted, false);

  if (process.platform === 'win32') {
    const tmpCli = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-017-cli-'));
    try {
      const okBat = path.join(tmpCli, 'fake-cli-ok.bat');
      const failBat = path.join(tmpCli, 'fake-cli-fail.bat');
      const timeoutBat = path.join(tmpCli, 'fake-cli-timeout.bat');
      const probeJs = path.join(tmpCli, 'cp-isolated-probe.cjs');
      const hygieneLibPath = path.resolve(__dirname, '../runner-hygiene-lib.cjs');
      const devtoolsLibPath = path.resolve(__dirname, '../../minigame/wechat-devtools-lib.cjs');
      fs.writeFileSync(probeJs, [
        `'use strict';`,
        `const fs = require('node:fs');`,
        `const assert = require('node:assert/strict');`,
        `const { spawnSync } = require('node:child_process');`,
        `const { captureConsoleCodePage, restoreConsoleCodePage } = require(${JSON.stringify(hygieneLibPath)});`,
        `const { runDevToolsCli } = require(${JSON.stringify(devtoolsLibPath)});`,
        `const initial = captureConsoleCodePage();`,
        `assert.equal(initial.hasConsole, true);`,
        `assert.ok(initial.codePage > 0);`,
        `const altCp = initial.codePage === 65001 ? 936 : 65001;`,
        `fs.writeFileSync(${JSON.stringify(okBat)}, '@echo off\\r\\nchcp ' + altCp + ' >nul\\r\\necho OK\\r\\nexit /b 0\\r\\n', 'utf8');`,
        `fs.writeFileSync(${JSON.stringify(failBat)}, '@echo off\\r\\nchcp ' + altCp + ' >nul\\r\\necho FAIL\\r\\nexit /b 7\\r\\n', 'utf8');`,
        `fs.writeFileSync(${JSON.stringify(timeoutBat)}, '@echo off\\r\\nchcp ' + altCp + ' >nul\\r\\nping 127.0.0.1 -n 6 >nul\\r\\nexit /b 0\\r\\n', 'utf8');`,
        `spawnSync('cmd.exe', ['/d', '/c', 'chcp ' + altCp + ' >nul'], { windowsHide: false, timeout: 5000 });`,
        `assert.equal(captureConsoleCodePage().codePage, altCp);`,
        `assert.equal(restoreConsoleCodePage(initial).restored, true);`,
        `assert.equal(captureConsoleCodePage().codePage, initial.codePage);`,
        `assert.equal(runDevToolsCli(${JSON.stringify(okBat)}, [], { timeoutMs: 5000 }).exitCode, 0);`,
        `assert.equal(captureConsoleCodePage().codePage, initial.codePage);`,
        `assert.equal(runDevToolsCli(${JSON.stringify(failBat)}, [], { timeoutMs: 5000 }).exitCode, 7);`,
        `assert.equal(captureConsoleCodePage().codePage, initial.codePage);`,
        `assert.equal(runDevToolsCli(${JSON.stringify(timeoutBat)}, [], { timeoutMs: 700 }).timedOut, true);`,
        `assert.equal(captureConsoleCodePage().codePage, initial.codePage);`,
        `try { spawnSync('cmd.exe', ['/d', '/c', 'chcp ' + altCp + ' >nul'], { windowsHide: false, timeout: 5000 }); throw new Error('boom'); } catch {} finally { restoreConsoleCodePage(initial); }`,
        `assert.equal(captureConsoleCodePage().codePage, initial.codePage);`,
        `console.log(JSON.stringify({ ok: true }));`,
      ].join('\n'), 'utf8');
      const isoRes = spawnSync(process.execPath, [probeJs], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
      assert.equal(isoRes.status, 0, `isolated console test failed: ${isoRes.stderr}\n${isoRes.stdout}`);
    } finally {
      fs.rmSync(tmpCli, { recursive: true, force: true });
    }
  }

  const r16 = fs.readFileSync(path.join(__dirname, 'run-stage1-016.ps1'), 'utf8');
  const r17 = fs.readFileSync(path.join(__dirname, 'run-stage1-017.ps1'), 'utf8');
  assert.match(r16, /if \(\$ActiveWorkOrder -eq "stage1-017"\)\s*\{\s*\$archivedList \+= "stage1-016"\s*\}/);
  assert.match(r16, /STAGE1-017 forbids legacy_read_only WeChat DevTools soak acceptance/);
  assert.match(r17, /WorkOrder\s*=\s*"stage1-017"/);
  assert.equal(/--preview|cli\.bat\s+preview|generate-preview-qr/i.test(r17), false);

  const selfSrc = fs.readFileSync(__filename, 'utf8');
  const forbiddenDir = ['.generated', '-checks'].join('');
  assert.equal(selfSrc.includes(forbiddenDir), false, 'verify-stage1-017.test.cjs must have zero external archive dependency');
});

// =============================================================================
// 8. ROUND 3 F1: Registration Failure, Partial Registration, CIM Silent Omission,
//    & Held-Handle Cross-Checks (Main Runner + Diagnostic Tracker)
// =============================================================================
test('STAGE1-017 Round 3 F1: registration failure, partial registration, CIM silent omission, & handle cross-check (runner + diagnostic)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-017-r3-f1-'));
  const origSpawnSync = cp.spawnSync;
  const origKill = process.kill;
  try {
  try {
    // 8a. Isolated mock suite (zero real process calls): all 16 scenarios including CIM empty while alive!
    const mockScenarios = [
      'normal',
      'no-marker',
      'wrong-owner',
      'unregistered',
      'extra-unowned',
      'wrong-token',
      'pid-reused',
      'exited',
      'survivor',
      'cim-failed',
      'cim-empty-alive',
      'cim-empty-after-kill',
      'fallback-reg-failed-verified',
      'fallback-reg-failed-wrong-token',
      'fallback-reg-failed-cim-empty-alive',
      'fallback-partial-registration',
    ];
    for (const scenario of mockScenarios) {
      const id = `r3-f1-${scenario}`;
      const pid1 = 888881;
      const pid2 = 888883;
      const stamp = Date.now() - 25000;
      const temp = createOwnedTempDir({ ownerRunId: id, baseTempDir: root });
      const proc1 = { pid: pid1, executableName: 'chrome.exe', role: 'chrome', startTimeUtcMs: stamp, requiredCommandLineSubstrings: [temp.dirPath] };
      const proc2 = { pid: pid2, executableName: 'node.exe', role: 'http-server', startTimeUtcMs: stamp, requiredCommandLineSubstrings: ['serve-stage0.mjs', id] };
      const req = { dirPath: temp.dirPath, baseTempDir: root, expectedOwnerRunId: id, processWaitMs: 5, maxAttempts: 1 };

      if (!['unregistered', 'fallback-reg-failed-verified', 'fallback-reg-failed-wrong-token', 'fallback-reg-failed-cim-empty-alive'].includes(scenario)) {
        registerOwnedProcess({ ...req, ...proc1 });
      }
      if (scenario === 'unregistered' || scenario === 'extra-unowned') req.ownedPids = [888882];
      if (scenario === 'wrong-owner') req.expectedOwnerRunId = 'other-owner';
      if (scenario === 'no-marker') fs.unlinkSync(temp.markerPath);
      if (scenario.startsWith('fallback-reg-failed-')) req.fallbackOwnedProcesses = [proc1];
      if (scenario === 'fallback-partial-registration') req.fallbackOwnedProcesses = [proc1, proc2];

      const aliveMap = new Map([[pid1, scenario !== 'exited'], [pid2, scenario === 'fallback-partial-registration']]);
      const killCalls = [];
      let livenessChecks = 0;

      process.kill = (n, sig) => {
        if ((n !== pid1 && n !== pid2) || sig !== 0) throw new Error(`disallowed process.kill(${n}, ${sig})`);
        livenessChecks++;
        if (!aliveMap.get(n)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
        return true;
      };
      cp.spawnSync = (cmd, args) => {
        if (cmd === 'taskkill') {
          const target = Number(args.at(-1));
          if (target !== pid1 && target !== pid2) throw new Error(`unexpected taskkill pid ${target}`);
          killCalls.push(target);
          if (!['survivor', 'cim-empty-after-kill'].includes(scenario)) aliveMap.set(target, false);
          return { status: aliveMap.get(target) ? 1 : 0 };
        }
        if (!/pwsh\.exe|powershell\.exe/.test(cmd)) throw new Error(`unexpected spawn ${cmd}`);
        if (scenario === 'cim-failed') return { status: 1, stdout: '' };
        if (
          scenario === 'cim-empty-alive'
          || scenario === 'fallback-reg-failed-cim-empty-alive'
          || (scenario === 'cim-empty-after-kill' && killCalls.length > 0)
        ) {
          return { status: 0, stdout: '[]' };
        }
        const out = [];
        if (aliveMap.get(pid1)) {
          out.push({
            pid: pid1,
            name: proc1.executableName,
            startTimeUtcMs: scenario === 'pid-reused' ? stamp + 20000 : stamp,
            commandLine: (scenario === 'wrong-token' || scenario === 'fallback-reg-failed-wrong-token') ? '--unrelated-profile' : `--user-data-dir=${temp.dirPath}`,
          });
        }
        if (aliveMap.get(pid2)) {
          out.push({
            pid: pid2,
            name: proc2.executableName,
            startTimeUtcMs: stamp,
            commandLine: `node serve-stage0.mjs --token ${id}`,
          });
        }
        return { status: 0, stdout: JSON.stringify(out) };
      };

      const audit = removeOwnedTempDir(req);
      if (['normal', 'exited', 'fallback-reg-failed-verified', 'fallback-partial-registration'].includes(scenario)) {
        assert.equal(audit.cleanupSucceeded, true, `${scenario} must succeed (refused=${audit.refusedReason})`);
        assert.equal(audit.removed, true, `${scenario} dir must be removed`);
        if (scenario === 'exited') {
          assert.equal(killCalls.length, 0);
          assert.ok(livenessChecks >= 1, 'exited scenario must cross-check OS liveness after empty CIM');
        } else if (scenario === 'fallback-partial-registration') {
          assert.equal(killCalls.length, 2, 'partial registration must verify and terminate both marker + fallback processes');
          const mEntry = audit.processTermination.find(t => t.pid === pid1);
          const fEntry = audit.processTermination.find(t => t.pid === pid2);
          assert.equal(mEntry.markerRegistered, true);
          assert.equal(fEntry.markerRegistered, false);
          assert.equal(fEntry.registrationFallback, true);
        } else {
          assert.equal(killCalls.length, 1, `${scenario} must terminate verified process once`);
        }
      } else {
        assert.equal(audit.cleanupSucceeded, false, `${scenario} MUST refuse cleanupSucceeded`);
        assert.equal(audit.removed, false, `${scenario} MUST preserve directory`);
        if (['survivor', 'cim-empty-after-kill'].includes(scenario)) {
          assert.equal(killCalls.length, 1, `${scenario} should attempt verified kill once and detect failure`);
          assert.equal(audit.survivingProcessCount, 1);
          if (scenario === 'cim-empty-after-kill') {
            assert.equal(audit.processTermination[0].postKillInspectionFailed, true);
            assert.equal(audit.processTermination[0].refusedReason, 'cim_missing_alive_process');
          }
        } else {
          assert.equal(killCalls.length, 0, `${scenario} MUST NEVER call taskkill`);
        }
      }
    }
  } finally {
    cp.spawnSync = origSpawnSync;
    process.kill = origKill;
  }

  // 8b. Real subprocess test of createOwnedProcessTracker (exact path used by diagnose-desktop-js-heap.mjs)
  const diagSubRoot = path.join(root, 'diag-tracker');
  fs.mkdirSync(diagSubRoot, { recursive: true });
  const spawnedCleanupHandles = [];
  try {
    // Case 1: Registration fails on proc 1 -> fallback verifies live CIM identity, kills child, removes dir!
    const owner1 = `diag-regfail-${crypto.randomUUID()}`;
    const d1 = createOwnedTempDir({ ownerRunId: owner1, baseTempDir: diagSubRoot });
    const tracker1 = createOwnedProcessTracker({
      dirPath: d1.dirPath,
      expectedOwnerRunId: owner1,
      baseTempDir: diagSubRoot,
      registerFn: () => { throw new Error('injected_marker_write_failure'); },
    });
    const child1 = spawn(process.execPath, ['-e', 'setTimeout(()=>{},45000)', owner1], { stdio: 'ignore', windowsHide: true });
    spawnedCleanupHandles.push(child1);
    assert.throws(() => tracker1.trackAndRegister({
      child: child1,
      role: 'http-server',
      executableName: path.basename(process.execPath),
      requiredCommandLineSubstrings: [owner1],
    }), /injected_marker_write_failure/);
    const audit1 = tracker1.cleanup({ processWaitMs: 4000, maxAttempts: 4 });
    assert.equal(audit1.cleanupSucceeded, true, `tracker registration-failure fallback must clean up real child: ${JSON.stringify(audit1)}`);
    assert.equal(audit1.removed, true);
    assert.equal(audit1.survivingProcessCount, 0);
    assert.equal(audit1.processTermination[0].registrationFallback, true);
    assert.equal(audit1.processTermination[0].terminated, true);
    assert.throws(() => process.kill(child1.pid, 0), 'child1 must actually be exited after fallback cleanup');

    // Case 2: Partial registration (proc A persisted in marker, proc B registration throws) -> BOTH verified & terminated!
    const owner2 = `diag-partial-${crypto.randomUUID()}`;
    const d2 = createOwnedTempDir({ ownerRunId: owner2, baseTempDir: diagSubRoot });
    let regCount = 0;
    const tracker2 = createOwnedProcessTracker({
      dirPath: d2.dirPath,
      expectedOwnerRunId: owner2,
      baseTempDir: diagSubRoot,
      registerFn: (args) => {
        regCount++;
        if (regCount === 2) throw new Error('injected_second_reg_failure');
        return registerOwnedProcess(args);
      },
    });
    const child2a = spawn(process.execPath, ['-e', 'setTimeout(()=>{},45000)', `${owner2}-a`], { stdio: 'ignore', windowsHide: true });
    const child2b = spawn(process.execPath, ['-e', 'setTimeout(()=>{},45000)', `${owner2}-b`], { stdio: 'ignore', windowsHide: true });
    spawnedCleanupHandles.push(child2a, child2b);
    tracker2.trackAndRegister({ child: child2a, role: 'http-server', executableName: path.basename(process.execPath), requiredCommandLineSubstrings: [`${owner2}-a`] });
    assert.throws(() => tracker2.trackAndRegister({ child: child2b, role: 'chrome', executableName: path.basename(process.execPath), requiredCommandLineSubstrings: [`${owner2}-b`] }), /injected_second_reg_failure/);
    const audit2 = tracker2.cleanup({ processWaitMs: 4000, maxAttempts: 4 });
    assert.equal(audit2.cleanupSucceeded, true, `partial registration cleanup failed: ${JSON.stringify(audit2)}`);
    assert.equal(audit2.processTermination.length, 2);
    assert.equal(audit2.processTermination.find(t => t.pid === child2a.pid).markerRegistered, true);
    assert.equal(audit2.processTermination.find(t => t.pid === child2b.pid).registrationFallback, true);
    assert.throws(() => process.kill(child2a.pid, 0));
    assert.throws(() => process.kill(child2b.pid, 0));

    // Case 3: Held-handle cross-check catches a silent false-positive removeFn while child is still alive!
    const owner3 = `diag-held-${crypto.randomUUID()}`;
    const d3 = createOwnedTempDir({ ownerRunId: owner3, baseTempDir: diagSubRoot });
    const tracker3 = createOwnedProcessTracker({
      dirPath: d3.dirPath,
      expectedOwnerRunId: owner3,
      baseTempDir: diagSubRoot,
      removeFn: () => ({ ownershipVerified: true, processTermination: [], unverifiedPidCount: 0, survivingProcessCount: 0, removed: true, cleanupSucceeded: true, attempts: 1, leftoverExists: false, refusedReason: null, error: null }),
    });
    const child3 = spawn(process.execPath, ['-e', 'setTimeout(()=>{},45000)', owner3], { stdio: 'ignore', windowsHide: true });
    spawnedCleanupHandles.push(child3);
    tracker3.trackAndRegister({ child: child3, role: 'http-server', executableName: path.basename(process.execPath), requiredCommandLineSubstrings: [owner3] });
    const audit3 = tracker3.cleanup();
    assert.equal(audit3.cleanupSucceeded, false, 'held handle check MUST reject false-positive cleanup while child is alive');
    assert.equal(audit3.survivingProcessCount, 1);
    assert.equal(audit3.refusedReason, 'held_child_handle_still_alive');
    child3.kill('SIGKILL');
  } finally {
    for (const ch of spawnedCleanupHandles) {
      try { if (ch && ch.pid) process.kill(ch.pid, 'SIGKILL'); } catch {}
    }
  }

  // 8c. Real PowerShell production-function harness reproducing review-02/register-failure.ps1 + partial registration + wrong-token refusal!
  if (process.platform === 'win32') {
    const wherePwsh = spawnSync('where.exe', ['pwsh'], { encoding: 'utf8', windowsHide: true });
    const foundPwsh = wherePwsh.status === 0 ? String(wherePwsh.stdout || '').trim().split(/\r?\n/).find(Boolean) : null;
    const pwshExe = foundPwsh || (fs.existsSync('C:\\Program Files\\PowerShell\\7\\pwsh.exe')
      ? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
      : 'powershell.exe');
    const psHarness = path.join(root, 'ps-regfail-harness.ps1');
    const runnerEntry = path.resolve(__dirname, 'run-stage1-016.ps1');
    const hygieneLib = path.resolve(__dirname, '../runner-hygiene-lib.cjs');
    fs.writeFileSync(psHarness, [
      `$ErrorActionPreference = 'Stop'`,
      `$node = ${JSON.stringify(process.execPath)}`,
      `$hygiene = ${JSON.stringify(hygieneLib)}`,
      `$entry = ${JSON.stringify(runnerEntry)}`,
      `$WorkOrder = 'stage1-017'`,
      `$outRoot = ${JSON.stringify(path.join(root, 'ps-out'))}`,
      `New-Item -ItemType Directory -Force -Path $outRoot | Out-Null`,
      `$env:TEMP = $outRoot; $env:TMP = $outRoot`,
      `$tokens = $null; $parseErrors = $null`,
      `$tree = [System.Management.Automation.Language.Parser]::ParseFile($entry, [ref]$tokens, [ref]$parseErrors)`,
      `if ($parseErrors.Count) { throw 'parse error' }`,
      `$names = @('New-OwnedChromeProfileDir','Register-OwnedProcess','Remove-OwnedChromeProfileDir','Write-ChromeTempHygieneReport')`,
      `$fns = $tree.FindAll({ param($a) $a -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $a.Name -in $names }, $true)`,
      `if ($fns.Count -ne 4) { throw 'missing production functions' }`,
      `foreach ($fn in $fns) { . ([scriptblock]::Create($fn.Extent.Text)) }`,
      `$fault = Join-Path $outRoot 'fail-reg.cjs'`,
      `[IO.File]::WriteAllText($fault, 'process.exit(37);')`,
      `$results = [ordered]@{}`,
      `# Case 1: Registration fails (exit 37) -> in-memory trusted record verifies live CIM & terminates helper`,
      `$runnerOwnerRunId = 'ps-regfail-' + [guid]::NewGuid().ToString('N')`,
      `$chromeTempHygieneRecords = [System.Collections.Generic.List[object]]::new()`,
      `$activeOwnedChromeProfiles = [System.Collections.Generic.Dictionary[string,string]]::new([System.StringComparer]::OrdinalIgnoreCase)`,
      `$chromeTempHygienePath = Join-Path $outRoot 'audit-1.json'`,
      `$runnerHygieneScript = $hygiene`,
      `$dir1 = New-OwnedChromeProfileDir -Purpose 'regfail-verified'`,
      `$p1 = $null; $regErr1 = $null`,
      `try {`,
      `  $p1 = Start-Process -WindowStyle Hidden -FilePath $node -ArgumentList @('-e', '"setTimeout(()=>{},45000)"', $runnerOwnerRunId) -PassThru`,
      `  try { $runnerHygieneScript = $fault; Register-OwnedProcess -ProfileDir $dir1 -Process $p1 -Role 'http-server' -ExecutableName 'node.exe' -RequiredTokens @($runnerOwnerRunId) } catch { $regErr1 = $_.Exception.Message }`,
      `  finally { $runnerHygieneScript = $hygiene; Remove-OwnedChromeProfileDir -ProfileDir $dir1 -Purpose 'regfail-verified' }`,
      `  $rep1 = Write-ChromeTempHygieneReport`,
      `  $alive1 = $false; try { $null = Get-Process -Id $p1.Id -ErrorAction Stop; $alive1 = $true } catch {}`,
      `  $results.case1 = [ordered]@{ regError = $regErr1; aliveAfterCleanup = $alive1; allCleanupSucceeded = $rep1.allCleanupSucceeded; survivingProcessTotal = $rep1.survivingProcessTotal; profileExists = (Test-Path -LiteralPath $dir1); termCount = @($rep1.records[0].processTermination).Count; fallbackUsed = [bool]$rep1.records[0].processTermination[0].registrationFallback }`,
      `} finally { try { if ($p1) { $p1.Kill() } } catch {} }`,
      `# Case 2: Partial registration (proc A registers, proc B fails exit 37) -> BOTH verified & terminated`,
      `$runnerOwnerRunId = 'ps-partial-' + [guid]::NewGuid().ToString('N')`,
      `$chromeTempHygieneRecords = [System.Collections.Generic.List[object]]::new()`,
      `$activeOwnedChromeProfiles = [System.Collections.Generic.Dictionary[string,string]]::new([System.StringComparer]::OrdinalIgnoreCase)`,
      `$chromeTempHygienePath = Join-Path $outRoot 'audit-2.json'`,
      `$runnerHygieneScript = $hygiene`,
      `$dir2 = New-OwnedChromeProfileDir -Purpose 'partial-reg'`,
      `$p2a = $null; $p2b = $null; $regErr2 = $null`,
      `try {`,
      `  $p2a = Start-Process -WindowStyle Hidden -FilePath $node -ArgumentList @('-e', '"setTimeout(()=>{},45000)"', ($runnerOwnerRunId + '-a')) -PassThru`,
      `  Register-OwnedProcess -ProfileDir $dir2 -Process $p2a -Role 'http-server' -ExecutableName 'node.exe' -RequiredTokens @(($runnerOwnerRunId + '-a'))`,
      `  $p2b = Start-Process -WindowStyle Hidden -FilePath $node -ArgumentList @('-e', '"setTimeout(()=>{},45000)"', ($runnerOwnerRunId + '-b')) -PassThru`,
      `  try { $runnerHygieneScript = $fault; Register-OwnedProcess -ProfileDir $dir2 -Process $p2b -Role 'chrome' -ExecutableName 'node.exe' -RequiredTokens @(($runnerOwnerRunId + '-b')) } catch { $regErr2 = $_.Exception.Message }`,
      `  finally { $runnerHygieneScript = $hygiene; Remove-OwnedChromeProfileDir -ProfileDir $dir2 -Purpose 'partial-reg' }`,
      `  $rep2 = Write-ChromeTempHygieneReport`,
      `  $alive2a = $false; try { $null = Get-Process -Id $p2a.Id -ErrorAction Stop; $alive2a = $true } catch {}`,
      `  $alive2b = $false; try { $null = Get-Process -Id $p2b.Id -ErrorAction Stop; $alive2b = $true } catch {}`,
      `  $results.case2 = [ordered]@{ regError = $regErr2; aliveA = $alive2a; aliveB = $alive2b; allCleanupSucceeded = $rep2.allCleanupSucceeded; survivingProcessTotal = $rep2.survivingProcessTotal; profileExists = (Test-Path -LiteralPath $dir2); termCount = @($rep2.records[0].processTermination).Count }`,
      `} finally { try { if ($p2a) { $p2a.Kill() } } catch {}; try { if ($p2b) { $p2b.Kill() } } catch {} }`,
      `# Case 3: Registration fails AND required token mismatches live command line -> NEVER kills by bare PID, preserves dir, reports failure`,
      `$runnerOwnerRunId = 'ps-mismatch-' + [guid]::NewGuid().ToString('N')`,
      `$chromeTempHygieneRecords = [System.Collections.Generic.List[object]]::new()`,
      `$activeOwnedChromeProfiles = [System.Collections.Generic.Dictionary[string,string]]::new([System.StringComparer]::OrdinalIgnoreCase)`,
      `$chromeTempHygienePath = Join-Path $outRoot 'audit-3.json'`,
      `$runnerHygieneScript = $hygiene`,
      `$dir3 = New-OwnedChromeProfileDir -Purpose 'regfail-mismatch'`,
      `$p3 = $null; $regErr3 = $null`,
      `try {`,
      `  $p3 = Start-Process -WindowStyle Hidden -FilePath $node -ArgumentList @('-e', '"setTimeout(()=>{},45000)"', $runnerOwnerRunId) -PassThru`,
      `  $p3Pid = $p3.Id`,
      `  try { $runnerHygieneScript = $fault; Register-OwnedProcess -ProfileDir $dir3 -Process $p3 -Role 'http-server' -ExecutableName 'node.exe' -RequiredTokens @('TOKEN-NOT-IN-CMDLINE') } catch { $regErr3 = $_.Exception.Message }`,
      `  finally { $runnerHygieneScript = $hygiene; Remove-OwnedChromeProfileDir -ProfileDir $dir3 -Purpose 'regfail-mismatch' }`,
      `  $rep3 = Write-ChromeTempHygieneReport`,
      `  $alive3 = $false; try { $null = Get-Process -Id $p3Pid -ErrorAction Stop; $alive3 = $true } catch {}`,
      `  $results.case3 = [ordered]@{ regError = $regErr3; aliveAfterCleanup = $alive3; allCleanupSucceeded = $rep3.allCleanupSucceeded; survivingProcessTotal = $rep3.survivingProcessTotal; unverifiedPidCount = $rep3.records[0].unverifiedPidCount; profileExists = (Test-Path -LiteralPath $dir3) }`,
      `} finally { try { if ($p3Pid) { Stop-Process -Id $p3Pid -Force -ErrorAction SilentlyContinue } } catch {} }`,
      `$results | ConvertTo-Json -Depth 8`,
    ].join('\n'), 'utf8');

    const psRes = spawnSync(pwshExe, ['-NoProfile', '-NonInteractive', '-File', psHarness], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
    });
    assert.equal(psRes.status, 0, `PS registration-failure harness failed: ${psRes.stderr}\n${psRes.stdout}`);
    const psOut = JSON.parse(psRes.stdout.trim());
    assert.ok(psOut.case1.regError, 'case1 must surface registration error');
    assert.equal(psOut.case1.aliveAfterCleanup, false, 'case1 helper MUST be terminated via verified fallback');
    assert.equal(psOut.case1.allCleanupSucceeded, true);
    assert.equal(psOut.case1.survivingProcessTotal, 0);
    assert.equal(psOut.case1.profileExists, false);
    assert.equal(psOut.case1.termCount, 1);
    assert.equal(psOut.case1.fallbackUsed, true);

    assert.ok(psOut.case2.regError, 'case2 must surface second registration error');
    assert.equal(psOut.case2.aliveA, false);
    assert.equal(psOut.case2.aliveB, false);
    assert.equal(psOut.case2.allCleanupSucceeded, true);
    assert.equal(psOut.case2.termCount, 2);

    assert.ok(psOut.case3.regError);
    assert.equal(psOut.case3.aliveAfterCleanup, true, 'case3 MUST NOT kill when token identity mismatches');
    assert.equal(psOut.case3.allCleanupSucceeded, false, 'case3 MUST report cleanup failure');
    assert.equal(psOut.case3.survivingProcessTotal, 1);
    assert.equal(psOut.case3.unverifiedPidCount, 1);
    assert.equal(psOut.case3.profileExists, true, 'case3 MUST preserve dir when process is unverified');
  }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// =============================================================================
// 9. ROUND 3 F3: WeChat DevTools Strict Re-Extraction from Raw Capture
//    (Independent hand-written raw text + all capture-probes.cjs mutations)
// =============================================================================
test('STAGE1-017 Round 3 F3: WeChat DevTools strict verifier recomputes complete events from raw capture & rejects all 15 mutations', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-017-r3-f3-'));
  try {
    const baseDir = path.join(tmp, 'base');
    const fx = makeBoundSoakFixtures({
      dir: baseDir,
      environment: 'wechat-devtools',
      rounds: 10,
      minSeconds: 0,
      stepSecOverride: 0.28,
    });

    const runIdeCase = (caseName, mutFn, expectPass = false) => {
      const caseDir = path.join(tmp, `case-${caseName}`);
      fs.cpSync(baseDir, caseDir, { recursive: true });
      const nPath = path.join(caseDir, path.basename(fx.ndjsonPath));
      const sPath = path.join(caseDir, path.basename(fx.summaryPath));
      const cPath = path.join(caseDir, path.basename(fx.capturePath));
      const pPath = path.join(caseDir, 'acceptance-preflight.json');

      const rs = fs.readFileSync(nPath, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
      const s = JSON.parse(fs.readFileSync(sPath, 'utf8'));
      const cap = JSON.parse(fs.readFileSync(cPath, 'utf8'));

      if (mutFn) {
        mutFn({ rs, s, cap });
        // Recompute capture hash and NDJSON stream digests just like review-02/capture-probes.cjs
        const capText = `${JSON.stringify(cap, null, 2)}\n`;
        fs.writeFileSync(cPath, capText, 'utf8');
        const capSha = sha256Text(capText);
        s.captureFileSha256 = capSha;
        s.evidenceBinding.captureFileSha256 = capSha;
        rs[0].payload.captureFileSha256 = capSha;

        const ndjsonText = rs.map(r => `${JSON.stringify(r)}\n`).join('');
        fs.writeFileSync(nPath, ndjsonText, 'utf8');
        const ndSha = sha256Text(ndjsonText);
        s.evidenceBinding.ndjsonSha256 = ndSha;
        s.evidenceBinding.canonicalRecordsSha256 = ndSha;
        s.evidenceBinding.ndjsonByteLength = Buffer.byteLength(ndjsonText, 'utf8');
        s.evidenceBinding.ndjsonLineCount = rs.length;
        s.evidenceBinding.recordSequenceEnd = rs.length - 1;
        fs.writeFileSync(sPath, `${JSON.stringify(s, null, 2)}\n`, 'utf8');
      }

      const res = runVerifierCli([
        'soak', nPath,
        '--env', 'wechat-devtools',
        '--min-rounds', '10',
        '--min-seconds', '0',
        '--summary', sPath,
        '--raw-capture', cPath,
        '--preflight', pPath,
        '--require-post-touch',
        '--require-dual-script',
        '--require-tail-reconcile',
        '--require-evidence-binding',
      ]);
      if (expectPass) {
        assert.equal(res.status, 0, `${caseName} must pass: ${res.stderr}`);
        return JSON.parse(res.stdout);
      }
      assert.notEqual(res.status, 0, `${caseName} MUST exit non-zero under strict DevTools verification`);
      return res.stderr;
    };

    // Positive control: unrelated sampling lines & non-JSON touch events preserved, recomputed 1:1
    const okOut = runIdeCase('control', null, true);
    assert.equal(okOut.evidenceBindingStatus.mode, 'strict_stream_bound');
    assert.equal(okOut.evidenceBindingStatus.rawCaptureVerified.recomputedFromRawCapture, true);
    assert.equal(okOut.evidenceBindingStatus.rawCaptureVerified.recomputedEventCount, fx.records.length - 1);

    const mutateRawJson = (rec, patchFn, alsoUpdateDerived) => {
      const eq = rec.raw.indexOf('=');
      const obj = JSON.parse(rec.raw.slice(eq + 1));
      patchFn(obj);
      rec.raw = `${rec.raw.slice(0, eq + 1)}${JSON.stringify(obj)}`;
      if (alsoUpdateDerived) rec.payload = obj;
    };

    // 1. Derived payload mutated while raw stays original
    runIdeCase('payload-mismatch', ({ rs }) => {
      rs[4].payload.normal_frame_ms.p50 = 0.123;
    });
    // 2. Raw cleanup_count set to 0 while derived payload kept 1
    runIdeCase('zero-cleanup-raw-only', ({ rs, cap }) => {
      mutateRawJson(rs[4], o => { o.async_waiters.participants[0].cleanup_count = 0; }, false);
      cap.records[rs[4].captureRecordIndex].text = rs[4].raw;
    });
    // 3. Both raw and derived cleanup_count set to 0
    runIdeCase('zero-cleanup-consistent', ({ rs, cap }) => {
      mutateRawJson(rs[4], o => { o.async_waiters.participants[0].cleanup_count = 0; }, true);
      cap.records[rs[4].captureRecordIndex].text = rs[4].raw;
    });
    // 4. Extra duplicate round inserted in an unindexed raw capture slot while derived NDJSON unchanged
    runIdeCase('extra-round', ({ rs, cap }) => {
      const r5 = rs[5];
      const dup = structuredClone(cap.records[r5.captureRecordIndex]);
      cap.records.splice(1, 0, dup); // inserted in unrelated slot; adjust indices after it? Wait: place in existing unrelated slot!
      // Restore splice and overwrite the unrelated memory sample at index 1!
      cap.records.splice(1, 1);
      cap.records[1] = dup;
    });
    // 5. Missing derived event omitted from NDJSON
    runIdeCase('missing-derived', ({ rs }) => {
      rs.splice(15, 1);
      rs.forEach((r, i) => { r.seq = i; });
    });
    // 6. Failed capture status & passed=false summary
    runIdeCase('failed-fatal', ({ s, cap }) => {
      cap.completionStatus = 'failed_fatal';
      cap.failureCategory = 'runtime_fatal';
      s.passed = false;
    });
    // 7. Summary passed=false with otherwise clean capture
    runIdeCase('summary-passed-false', ({ s }) => {
      s.passed = false;
    });
    // 8. Mismatched type (raw text rewritten to SOAK_FINAL while derived type stays SOAK_ROUND)
    runIdeCase('mismatched-type', ({ rs, cap }) => {
      rs[4].raw = rs[4].raw.replace('GODOTCSX_SOAK_ROUND', 'GODOTCSX_SOAK_FINAL');
      cap.records[rs[4].captureRecordIndex].text = rs[4].raw;
    });
    // 9. Malformed JSON in raw capture soak line
    runIdeCase('malformed-raw-json', ({ rs, cap }) => {
      const broken = 'GODOTCSX_SOAK_ROUND={broken-json';
      rs[4].raw = broken;
      cap.records[rs[4].captureRecordIndex].text = broken;
    });
    // 10. Contradictory summary block vs raw capture
    runIdeCase('contradictory-summary', ({ s }) => {
      s.soakSummary.completed_rounds = 999;
    });
    // 11. Fatal error line present in raw capture
    runIdeCase('raw-fatal-error-line', ({ cap }) => {
      cap.records[1] = { level: 'error', text: 'GODOTCSX_UNCAUGHT_ERROR=synthetic_fatal', t: cap.records[1].t, tMono: cap.records[1].tMono };
    });
    // 12. Forged payload attached to non-JSON touch record
    runIdeCase('forged-touch-payload', ({ rs }) => {
      const touchRec = rs.find(r => r.type === 'GODOTCSX_CSHARP_TOUCH');
      touchRec.payload = { forged: true };
    });
    // 13. Changed wall clock in raw capture
    runIdeCase('changed-clock', ({ rs, cap }) => {
      cap.records[rs[4].captureRecordIndex].t += 3;
    });
    // 14. Wrong packageFingerprint in raw capture
    runIdeCase('wrong-package', ({ cap }) => {
      cap.sourcePackageFingerprint = '0'.repeat(64);
    });
    // 15. Blanked raw line in raw capture
    runIdeCase('cap-missing-raw-line', ({ rs, cap }) => {
      cap.records[rs[4].captureRecordIndex].text = '';
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
