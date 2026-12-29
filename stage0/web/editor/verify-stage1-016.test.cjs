'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  verifySceneSoakRun,
  analyzeFixedCadencePairedAb,
} = require('./verify-stage1-016.cjs');
const { buildDiagnosticGameJsWrapper } = require('../../minigame/wechat-devtools-lib.cjs');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const VERIFY_SCRIPT = path.join(__dirname, 'verify-stage1-016.cjs');
const DIAG_SCRIPT = path.join(REPO_ROOT, 'stage0', 'web', 'diagnose-desktop-js-heap.mjs');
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

function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeSyntheticSoakBundle({
  rounds = 300,
  minSeconds = 600,
  environment = 'desktop-web-chrome',
  hostBootId = 'host-synth-016',
  includePostTouch = false,
  includePostGc = true,
  workerJsHeapAvailable = false,
  includeDualScript = true,
  includeTailFrames = true,
  wasmSha256 = 'a'.repeat(64),
  pckSha256 = 'd'.repeat(64),
  packageFingerprint = 'e'.repeat(64),
} = {}) {
  const startWallMs = Date.parse('2026-12-28T00:00:00.000Z');
  const startCdpMs = 1798425600000;
  const startMonoMs = 1700.0;
  const isIde = environment === 'wechat-devtools';
  const stampClock = (rec, offsetMs) => {
    if (isIde) {
      rec.t = startWallMs + offsetMs;
      rec.tMono = Number((startMonoMs + offsetMs).toFixed(3));
    } else {
      rec.wallIso = new Date(startWallMs + offsetMs).toISOString();
      rec.cdpTimestamp = startCdpMs + offsetMs;
    }
    return rec;
  };
  const records = [];
  const stepSec = rounds > 0 ? (minSeconds > 0 ? (minSeconds / rounds) : 0.3) : 1;

  records.push(stampClock({
    type: 'GODOTCSX_SOAK_CONFIG',
    payload: {
      host_boot_id: hostBootId,
      target_rounds: rounds,
      min_seconds: minSeconds,
      warmup_rounds: 2,
      post_gc_enabled: includePostGc,
      post_touch_enabled: includePostTouch,
      scene_a_path: 'res://editor_scene.tscn',
      scene_b_path: 'res://scenes/soak_arena.tscn',
    },
  }, 0));

  let frame = 20;
  let creates = 17;
  let frees = 14;
  let gen = 5;
  let objId = 5000;
  let gateId = 0;
  let instId = 100;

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
      gc_gen0: 1,
      gc_gen1: 0,
      gc_gen2: 0,
      godot_object_count: 405,
      godot_resource_cache_count: 3,
      godot_node_count: 7,
      native_script_creates: creates,
      native_script_frees: frees,
      native_live_scripts: 3,
      active_script_instances: 3,
      active_gchandles: 3,
      pending_gates: 0,
      pending_gate_waiters: 0,
      pending_frame_waiters: 0,
      active_cts_registrations: 0,
      pending_tracked_tasks: 0,
      pending_callbacks: 0,
      pending_cancellations: 0,
      active_signal_connections: 1,
      unobserved_task_exceptions: 0,
      stale_signal_hits: 0,
      duplicate_signal_hits: 0,
      stale_token_accepts: 0,
      off_pump_resumes: 0,
      during_free_resumes: 0,
    },
  };
  if (environment === 'chrome-dedicated-worker-minigame') {
    baseRec.workerJsHeap = workerJsHeapAvailable
      ? { available: true, usedBytes: 8.1 * 1048576, usedMB: 8.1, source: 'DedicatedWorkerGlobalScope performance.memory', reason: null }
      : { available: false, usedBytes: null, usedMB: null, source: 'DedicatedWorkerGlobalScope performance.memory', reason: 'performance.memory is unavailable in DedicatedWorkerGlobalScope in this Chromium build' };
    baseRec.mainPageJsHeap = { available: true, usedBytes: 0.768 * 1048576, usedMB: 0.768, source: 'CDP Runtime.getHeapUsage (main page only)', reason: null };
  } else if (environment === 'desktop-web-chrome') {
    baseRec.jsHeap = { available: true, usedBytes: 5.226 * 1048576, usedMB: 5.226, source: 'CDP Runtime.getHeapUsage', reason: null };
  } else {
    baseRec.jsHeap = { available: false, usedBytes: null, usedMB: null, reason: 'WeChat DevTools MiniGame runtime does not expose V8 performance.memory' };
  }
  records.push(stampClock(baseRec, 500));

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
    frame += 14;
    creates += 7;
    frees += 7;
    gateId += 1;
    const playerInst = ++instId;
    const hudInst = ++instId;
    const scenario = SCENARIOS[(r - 1) % 4];
    const nowOffsetMs = 500 + Math.round(elapsed * 1000);

    while (minSeconds >= 30 && elapsed >= nextHbSec) {
      const hbOffsetMs = 500 + Math.round((nextHbSec - 0.05) * 1000);
      records.push(stampClock({
        type: 'GODOTCSX_SOAK_HEARTBEAT',
        payload: {
          host_boot_id: hostBootId,
          elapsed_sec: Number(Math.max(0.1, nextHbSec - 0.05).toFixed(3)),
          main_loop_frame: frame - 2,
          completed_rounds: r - 1,
          wasm_heap_bytes: 38 * 1048576,
          wasm_sbrk_bytes: 29.2 * 1048576,
          managed_heap_bytes: 4 * 1048576,
        },
      }, hbOffsetMs));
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
          created_frame: frame - 14,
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
        normal_frame_count: 8,
        normal_frame_ms: { min: 15.8, p50: 16.6, p95: 17.2, p99: 17.4, max: r === 1 ? 17.5 : 17.4, mean: 16.65 },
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
          wasm_sbrk_bytes: 29.2 * 1048576,
          managed_allocated_bytes: (2 * 1048576) + (r * 5120),
          managed_heap_bytes: 4 * 1048576,
          gc_gen0: 1 + Math.floor(r / 5),
          gc_gen1: 0,
          gc_gen2: 0,
          godot_object_count: 405,
          godot_resource_cache_count: 3,
          godot_node_count: 7,
          native_script_creates: creates,
          native_script_frees: frees,
          native_live_scripts: 3,
          active_script_instances: 3,
          active_gchandles: 3,
          pending_gates: 0,
          pending_gate_waiters: 0,
          pending_frame_waiters: 0,
          active_cts_registrations: 0,
          pending_tracked_tasks: 0,
          pending_callbacks: 0,
          pending_cancellations: 0,
          active_signal_connections: 1,
          current_gen_signal_hits: 1,
          unobserved_task_exceptions: 0,
          stale_signal_hits: 0,
          duplicate_signal_hits: 0,
          stale_token_accepts: 0,
          off_pump_resumes: 0,
          during_free_resumes: 0,
        },
      },
    };
    if (includeDualScript) {
      roundRec.payload.async_waiters = {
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
      };
    }
    if (environment === 'chrome-dedicated-worker-minigame') {
      roundRec.workerJsHeap = workerJsHeapAvailable
        ? { available: true, usedBytes: (8 + ((r % 2) * 0.1)) * 1048576, usedMB: 8, source: 'DedicatedWorkerGlobalScope performance.memory', reason: null }
        : { available: false, usedBytes: null, usedMB: null, source: 'DedicatedWorkerGlobalScope performance.memory', reason: 'performance.memory is unavailable in DedicatedWorkerGlobalScope in this Chromium build' };
      roundRec.mainPageJsHeap = {
        available: true,
        usedBytes: Math.round((0.52 + ((r % 3) * 0.05)) * 1048576),
        usedMB: Number((0.52 + ((r % 3) * 0.05)).toFixed(3)),
        source: 'CDP Runtime.getHeapUsage (main page only)',
        reason: null,
      };
    } else if (environment === 'desktop-web-chrome') {
      const jsMB = Number((5.25 + ((r % 3) * 0.15)).toFixed(3));
      roundRec.jsHeap = {
        available: true,
        usedBytes: Math.round(jsMB * 1048576),
        usedMB: jsMB,
        source: 'CDP Runtime.getHeapUsage',
        reason: null,
      };
    } else {
      roundRec.jsHeap = { available: false, usedBytes: null, usedMB: null, reason: 'WeChat DevTools MiniGame runtime does not expose V8 performance.memory' };
    }
    records.push(stampClock(roundRec, nowOffsetMs));
  }

  const finalElapsed = Number((rounds * stepSec).toFixed(3));
  const tailTouchSec = includePostTouch ? 0.22 : 0.04;
  const finalOffsetMs = 500 + Math.round((finalElapsed + tailTouchSec) * 1000);
  if (includePostTouch) {
    const touchBaseOffset = 500 + Math.round(finalElapsed * 1000) + 40;
    records.push(stampClock({ type: 'GODOTCSX_SOAK_READY_FOR_POST_TOUCH', raw: `GODOTCSX_SOAK_READY_FOR_POST_TOUCH=PASS host_boot_id=${hostBootId} generation=${gen} round=${rounds}` }, touchBaseOffset));
    records.push(stampClock({ type: 'GODOTCSX_CSHARP_TOUCH', raw: 'GODOTCSX_CSHARP_TOUCH script=MyCSharpNode phase=start' }, touchBaseOffset + 30));
    records.push(stampClock({ type: 'GODOTCSX_HUD_TOUCH_FEEDBACK', raw: 'GODOTCSX_HUD_TOUCH_FEEDBACK script=HudPanelNode phase=start' }, touchBaseOffset + 60));
    records.push(stampClock({ type: 'GODOTCSX_SOAK_POST_TOUCH', raw: `GODOTCSX_SOAK_POST_TOUCH=PASS host_boot_id=${hostBootId} generation=${gen} round=${rounds}` }, touchBaseOffset + 90));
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
    wasm_sbrk_bytes: 29.2 * 1048576,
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
    pending_gates: 0,
    pending_gate_waiters: 0,
    pending_frame_waiters: 0,
    active_cts_registrations: 0,
    pending_tracked_tasks: 0,
    pending_callbacks: 0,
    pending_cancellations: 0,
    active_signal_connections: 0,
    unobserved_task_exceptions: 0,
    stale_signal_hits: 0,
    duplicate_signal_hits: 0,
    stale_token_accepts: 0,
    off_pump_resumes: 0,
    during_free_resumes: 0,
  };
  if (includeTailFrames) {
    finalPayload.tail_frames = {
      phase: 'tail',
      normal_frame_count: tailNormalCount,
      normal_frame_max_ms: 16.9,
      switch_frame_count: tailSwitchCount,
      switch_frame_max_ms: 17.8,
      reclaim_frame_count: tailReclaimCount,
      reclaim_frame_max_ms: 16.7,
      switch_op_max_ms: 1.15,
      switch_op_total_ms: 1.15,
      reclaim_op_max_ms: 0.25,
      reclaim_op_total_ms: 0.25,
    };
  }
  const finalRec = stampClock({
    type: 'GODOTCSX_SOAK_FINAL',
    payload: finalPayload,
  }, finalOffsetMs);
  if (environment === 'chrome-dedicated-worker-minigame') {
    finalRec.workerJsHeap = workerJsHeapAvailable
      ? { available: true, usedBytes: 8.2 * 1048576, usedMB: 8.2, source: 'DedicatedWorkerGlobalScope performance.memory', reason: null }
      : { available: false, usedBytes: null, usedMB: null, source: 'DedicatedWorkerGlobalScope performance.memory', reason: 'performance.memory is unavailable in DedicatedWorkerGlobalScope in this Chromium build' };
    finalRec.mainPageJsHeap = { available: true, usedBytes: 0.744 * 1048576, usedMB: 0.744, source: 'CDP Runtime.getHeapUsage (main page only)', reason: null };
  } else if (environment === 'desktop-web-chrome') {
    finalRec.jsHeap = { available: true, usedBytes: 8.713 * 1048576, usedMB: 8.713, source: 'CDP Runtime.getHeapUsage', reason: null };
  } else {
    finalRec.jsHeap = { available: false, usedBytes: null, usedMB: null, reason: 'WeChat DevTools MiniGame runtime does not expose V8 performance.memory' };
  }
  records.push(finalRec);

  const summaryPayload = {
    host_boot_id: hostBootId,
    completed_rounds: rounds,
    target_rounds: rounds,
    min_seconds: minSeconds,
    elapsed_sec: Number((finalElapsed + tailTouchSec).toFixed(3)),
    main_loop_frame: frame,
    total_normal_frames: rounds * 8 + (includeTailFrames ? tailNormalCount : 0),
    total_switch_frames: rounds * 4 + (includeTailFrames ? tailSwitchCount : 0),
    total_reclaim_frames: rounds * 2 + (includeTailFrames ? tailReclaimCount : 0),
    slowest_normal_ms: 17.5,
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
    post_touch_enabled: includePostTouch,
    post_touch_verified: includePostTouch,
  };
  records.push(stampClock({
    type: 'GODOTCSX_SCENE_SOAK_SUMMARY',
    payload: summaryPayload,
  }, finalOffsetMs + 10));

  if (includePostGc) {
    records.push(stampClock({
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
    }, finalOffsetMs + 100));
  }

  records.push(stampClock({ type: 'GODOTCSX_CHECK_SCENE_SOAK', raw: 'GODOTCSX_CHECK_SCENE_SOAK=PASS' }, finalOffsetMs + 120));

  const summary = environment === 'wechat-devtools'
    ? null
    : environment === 'chrome-dedicated-worker-minigame'
      ? {
          schema: 2,
          environment,
          wallDurationSec: Number((finalElapsed + 5.0).toFixed(3)),
          heartbeatCount,
          packageVerification: {
            packageFingerprint,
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
        }
      : {
          schema: 2,
          environment,
          wallDurationSec: Number((finalElapsed + 5.0).toFixed(3)),
          heartbeatCount,
          artifacts: [
            { name: 'godot.wasm', bytes: 15945619, sha256: wasmSha256 },
            { name: 'godot.pck', bytes: 1093568, sha256: pckSha256 },
          ],
          soakFinal: structuredClone(finalPayload),
          soakSummary: structuredClone(summaryPayload),
          peakJsHeapUsedMB: 9.467,
          stallDetected: false,
          soakFailLine: null,
          fatalEvents: [],
          failedRequests: [],
          passed: true,
        };

  return { records, summary, wasmSha256, pckSha256, packageFingerprint };
}

function makeSyntheticDiagnostic({
  mode = 'desktop-web',
  wasmSha256 = 'a'.repeat(64),
  pckSha256 = 'd'.repeat(64),
  packageFingerprint = 'e'.repeat(64),
} = {}) {
  if (mode === 'desktop-web') {
    return {
      schema: 2,
      kind: 'isolated-non-formal-v8-heap-diagnostic',
      mode: 'desktop-web',
      script: 'stage0/web/diagnose-desktop-js-heap.mjs',
      buildHashes: { wasmSha256, pckSha256 },
      coversMetrics: ['jsHeapMB', 'wasmSbrkMB'],
      maxExplainedNetMB: { jsHeapMB: 0.75, wasmSbrkMB: 0.25 },
      boundedOrConverging: true,
      checkpoints: [
        { targetRound: 20, observedRound: 20, beforeGcUsedMB: 6.551, afterGcUsedMB: 4.9054, stepDeltaAfterGcMB: null, wasmSbrkMB: 36.2852, managedHeapMB: 4.0852, godotObjectCount: 405, godotResourceCacheCount: 3 },
        { targetRound: 60, observedRound: 60, beforeGcUsedMB: 7.324, afterGcUsedMB: 4.993, stepDeltaAfterGcMB: 0.0876, wasmSbrkMB: 36.2891, managedHeapMB: 4.0852, godotObjectCount: 405, godotResourceCacheCount: 3 },
        { targetRound: 120, observedRound: 120, beforeGcUsedMB: 8.711, afterGcUsedMB: 5.0318, stepDeltaAfterGcMB: 0.0388, wasmSbrkMB: 36.3125, managedHeapMB: 4.0852, godotObjectCount: 405, godotResourceCacheCount: 3 },
        { targetRound: 175, observedRound: 175, beforeGcUsedMB: 8.329, afterGcUsedMB: 5.045, stepDeltaAfterGcMB: 0.0132, wasmSbrkMB: 36.3125, managedHeapMB: 4.0852, godotObjectCount: 405, godotResourceCacheCount: 3 },
      ],
      deltaAfterGcFirstToLastMB: 0.1396,
      afterGcRangeMB: 0.1396,
      stepDeltasAfterGcMB: [0.0876, 0.0388, 0.0132],
      sbrkDeltaFirstToLastMB: 0.0273,
      objectsFlatAcrossCheckpoints: true,
      resourceCacheFlatAcrossCheckpoints: true,
      conclusion: 'Converging V8 JIT metadata + bounded sbrk plateau.',
    };
  }
  return {
    schema: 2,
    kind: 'isolated-non-formal-v8-heap-diagnostic',
    mode: 'worker-main-page',
    script: 'stage0/web/diagnose-desktop-js-heap.mjs',
    doesNotMeasureWorkerJsHeap: true,
    buildHashes: { wasmSha256, pckSha256, packageFingerprint },
    coversMetrics: ['mainPageJsHeapMB'],
    maxExplainedNetMB: { mainPageJsHeapMB: 0.30 },
    boundedOrConverging: true,
    checkpoints: [
      { targetRound: 4, observedRound: 4, beforeGcUsedMB: 0.7858, afterGcUsedMB: 0.5075, stepDeltaAfterGcMB: null, wasmSbrkMB: 36.2852, managedHeapMB: 4.0852, godotObjectCount: 405, godotResourceCacheCount: 3 },
      { targetRound: 16, observedRound: 16, beforeGcUsedMB: 0.5495, afterGcUsedMB: 0.5075, stepDeltaAfterGcMB: 0, wasmSbrkMB: 36.2852, managedHeapMB: 4.0852, godotObjectCount: 405, godotResourceCacheCount: 3 },
      { targetRound: 30, observedRound: 30, beforeGcUsedMB: 0.5808, afterGcUsedMB: 0.5075, stepDeltaAfterGcMB: 0, wasmSbrkMB: 36.2852, managedHeapMB: 4.0852, godotObjectCount: 405, godotResourceCacheCount: 3 },
      { targetRound: 44, observedRound: 44, beforeGcUsedMB: 0.5814, afterGcUsedMB: 0.5075, stepDeltaAfterGcMB: 0, wasmSbrkMB: 36.2852, managedHeapMB: 4.0852, godotObjectCount: 405, godotResourceCacheCount: 3 },
      { targetRound: 59, observedRound: 59, beforeGcUsedMB: 0.5865, afterGcUsedMB: 0.5075, stepDeltaAfterGcMB: 0, wasmSbrkMB: 36.2891, managedHeapMB: 4.0852, godotObjectCount: 405, godotResourceCacheCount: 3 },
    ],
    deltaAfterGcFirstToLastMB: 0,
    afterGcRangeMB: 0,
    stepDeltasAfterGcMB: [0, 0, 0, 0],
    sbrkDeltaFirstToLastMB: 0.0039,
    objectsFlatAcrossCheckpoints: true,
    resourceCacheFlatAcrossCheckpoints: true,
    conclusion: 'Flat post-GC Chrome main-page V8 heap across 5 checkpoints.',
  };
}

function makeSyntheticRawBenchmark({
  wasmSha,
  pckSha,
  beforeEngineMs = 3500,
  engineToFrameMs = 1100,
  scriptTreeMsBase = 1.2,
  frameDeltaMs = 16.667,
  peakWasmBytes = 40304640,
} = {}) {
  const timeOrigin = 1798425600000;
  const engineTs = timeOrigin + beforeEngineMs;
  const firstFrameTs = engineTs + engineToFrameMs;
  const samples = [];
  for (let i = 1; i <= 180; i++) {
    const sm = Number((scriptTreeMsBase + ((i % 5) * 0.1)).toFixed(3));
    samples.push({
      frame: i,
      frame_delta_ms: frameDeltaMs,
      frame_script_calls: 1000,
      frame_script_notifications: 1000,
      managed_allocated_bytes: 0,
      managed_allocated_mb: 0,
      script_tree_ms: sm,
      script_tree_usec: sm * 1000,
      wasm_heap_bytes: peakWasmBytes,
    });
  }
  const sortedScript = samples.map(s => s.script_tree_ms).sort((a, b) => a - b);
  const pct = (arr, p) => {
    const rank = (p / 100) * (arr.length - 1);
    const lo = Math.floor(rank);
    const hi = Math.ceil(rank);
    return Number((arr[lo] * (1 - (rank - lo)) + arr[hi] * (rank - lo)).toFixed(3));
  };
  const s50 = pct(sortedScript, 50);
  const s95 = pct(sortedScript, 95);
  const s99 = pct(sortedScript, 99);
  const peakWasmMB = Number((peakWasmBytes / 1048576).toFixed(3));

  const rawRecord = {
    route: 'net10-aot-strip-eh-js',
    fatalEvents: [],
    failedRequests: [],
    checks: {
      GODOTCSX_ENGINE: true,
      GODOTCSX_FIRST_FRAME: true,
      CRITICAL_ASSETS_LOADED: true,
    },
    artifacts: [
      { name: 'godot.wasm', bytes: 1024, sha256: wasmSha },
      { name: 'godot.pck', bytes: 512, sha256: pckSha },
    ],
    firstFrameMeasurement: {
      timeOrigin,
      eventTimestamp: firstFrameTs,
    },
    firstFrameMs: Number((beforeEngineMs + engineToFrameMs).toFixed(3)),
    events: [
      { type: 'console', level: 'log', values: ['Godot Engine v4.6.2.stable.custom_build'], timestamp: engineTs },
      { type: 'console', level: 'log', values: ['GODOTCSX_AOT_REGISTERED_COUNT=5 managed=5'], timestamp: engineTs + 200 },
      { type: 'console', level: 'log', values: ['GODOTCSX_FIRST_FRAME=PASS'], timestamp: firstFrameTs },
    ],
    scriptBenchmark: {
      node_count: 1000,
      warmup_frames: 60,
      measurement_frames: 180,
      total_script_calls: 240000,
      total_script_notifications: 242000,
      total_script_frees: 1000,
      active_script_instances_after: 0,
      active_gchandles_after: 0,
      peak_wasm_heap_bytes: peakWasmBytes,
      peak_wasm_heap_mb: peakWasmMB,
      samples,
      summary: {
        script_tree_ms: { p50: s50, p95: s95, p99: s99 },
        frame_delta_ms: { p50: frameDeltaMs, p95: frameDeltaMs, p99: frameDeltaMs },
      },
    },
  };
  const pairMetric = {
    beforeEngineMs: Number(beforeEngineMs.toFixed(3)),
    engineToFrameMs: Number(engineToFrameMs.toFixed(3)),
    firstFrameMs: Number((beforeEngineMs + engineToFrameMs).toFixed(3)),
    scriptP50Ms: s50,
    scriptP95Ms: s95,
    scriptP99Ms: s99,
    frameDeltaP50Ms: frameDeltaMs,
    frameDeltaP95Ms: frameDeltaMs,
    frameDeltaP99Ms: frameDeltaMs,
    peakWasmMB,
  };
  return { rawRecord, pairMetric };
}

test('positive: self-contained v2 Desktop Web (300r/600s), Chrome Worker (60r/120s), and DevTools (10r+post-touch) pass strict flags', () => {
  const desk = makeSyntheticSoakBundle({ rounds: 300, minSeconds: 600, environment: 'desktop-web-chrome' });
  const rDesk = verifySceneSoakRun(desk.records, {
    environment: 'desktop-web-chrome',
    minRounds: 300,
    minSeconds: 600,
    summaryRecord: desk.summary,
    requireJsHeap: true,
    requirePostGc: true,
    requireDualScript: true,
    requireTailReconcile: true,
  });
  assert.equal(rDesk.passed, true);
  assert.equal(rDesk.dualScriptVerifiedRounds, 300);
  assert.equal(rDesk.frameTiming.exactTailReconciled, true);
  assert.equal(rDesk.trends.jsHeapMB.baseline, 5.226);
  assert.equal(rDesk.trends.jsHeapMB.finalHostOnly, 8.713);
  assert.equal(rDesk.strictlyRisingMetrics.length, 0);
  assert.equal(rDesk.clockAlignment.monotonicInversions, 0);

  const wrk = makeSyntheticSoakBundle({ rounds: 60, minSeconds: 120, environment: 'chrome-dedicated-worker-minigame' });
  const rWrk = verifySceneSoakRun(wrk.records, {
    environment: 'chrome-dedicated-worker-minigame',
    minRounds: 60,
    minSeconds: 120,
    summaryRecord: wrk.summary,
    requirePostGc: true,
    requireDualScript: true,
    requireTailReconcile: true,
  });
  assert.equal(rWrk.passed, true);
  assert.equal(rWrk.workerJsHeapAvailability.available, false);
  assert.equal(rWrk.workerJsHeapAvailability.peakUsedMB, null);
  assert.equal(rWrk.trends.mainPageJsHeapMB.baseline, 0.768);
  assert.equal(rWrk.trends.mainPageJsHeapMB.finalHostOnly, 0.744);

  const ide = makeSyntheticSoakBundle({ rounds: 10, minSeconds: 0, environment: 'wechat-devtools', includePostTouch: true });
  const rIde = verifySceneSoakRun(ide.records, {
    environment: 'wechat-devtools',
    minRounds: 10,
    minSeconds: 0,
    requirePostTouch: true,
    requirePostGc: true,
    requireDualScript: true,
    requireTailReconcile: true,
  });
  assert.equal(rIde.passed, true);
  assert.equal(rIde.postTouch.verified, true);
  assert.equal(rIde.dualScriptVerifiedRounds, 10);
});

test('self-contained full soak mutation suite (100% synthetic fixtures): 5 controls PASS and ALL 110 negatives EXIT NON-ZERO under strict one-click flags', () => {
  const desktopRising = makeSyntheticSoakBundle({ rounds: 300, minSeconds: 600, environment: 'desktop-web-chrome' });
  desktopRising.records.filter(r => r.type === 'GODOTCSX_SOAK_ROUND').forEach((r, i) => {
    const jsBytes = Math.round((5.22 + (i / 300) * 0.58) * 1048576);
    r.jsHeap.usedBytes = jsBytes;
    r.jsHeap.usedMB = Number((jsBytes / 1048576).toFixed(3));
    r.payload.metrics.wasm_sbrk_bytes = Math.round((36.254 + (i / 300) * 0.06) * 1048576);
  });
  const workerRising = makeSyntheticSoakBundle({ rounds: 60, minSeconds: 120, environment: 'chrome-dedicated-worker-minigame' });
  workerRising.records.filter(r => r.type === 'GODOTCSX_SOAK_ROUND').forEach((r, i) => {
    const mpBytes = Math.round((0.516 + (i / 60) * 0.13) * 1048576);
    r.mainPageJsHeap.usedBytes = mpBytes;
    r.mainPageJsHeap.usedMB = Number((mpBytes / 1048576).toFixed(3));
  });

  const data = {
    desktop: {
      ...makeSyntheticSoakBundle({ rounds: 300, minSeconds: 600, environment: 'desktop-web-chrome' }),
      diag: makeSyntheticDiagnostic({ mode: 'desktop-web' }),
      flags: ['--label', 'self-desktop', '--env', 'desktop-web-chrome', '--min-rounds', '300', '--min-seconds', '600', '--require-js-heap', '--require-dual-script', '--require-tail-reconcile'],
    },
    desktopRising: {
      ...desktopRising,
      diag: makeSyntheticDiagnostic({ mode: 'desktop-web' }),
      flags: ['--label', 'self-desktop-rising', '--env', 'desktop-web-chrome', '--min-rounds', '300', '--min-seconds', '600', '--require-js-heap', '--require-dual-script', '--require-tail-reconcile'],
    },
    worker: {
      ...makeSyntheticSoakBundle({ rounds: 60, minSeconds: 120, environment: 'chrome-dedicated-worker-minigame' }),
      diag: makeSyntheticDiagnostic({ mode: 'worker-main-page' }),
      flags: ['--label', 'self-worker', '--env', 'chrome-dedicated-worker-minigame', '--min-rounds', '60', '--min-seconds', '120', '--require-dual-script', '--require-tail-reconcile'],
    },
    workerRising: {
      ...workerRising,
      diag: makeSyntheticDiagnostic({ mode: 'worker-main-page' }),
      flags: ['--label', 'self-worker-rising', '--env', 'chrome-dedicated-worker-minigame', '--min-rounds', '60', '--min-seconds', '120', '--require-dual-script', '--require-tail-reconcile'],
    },
    ide: {
      ...makeSyntheticSoakBundle({ rounds: 10, minSeconds: 0, environment: 'wechat-devtools', includePostTouch: true }),
      diag: null,
      flags: ['--label', 'self-ide', '--env', 'wechat-devtools', '--min-rounds', '10', '--min-seconds', '0', '--require-post-touch', '--require-dual-script', '--require-tail-reconcile'],
    },
  };

  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-016-self-soak-'));
  const fixture = path.join(sandbox, 'records.ndjson');
  const summaryFile = path.join(sandbox, 'summary.json');
  const diagFile = path.join(sandbox, 'diag.json');
  const findType = (rows, type) => rows.find(rec => rec.type === `GODOTCSX_${type}`);
  const escaped = [];
  const failedControls = [];
  let positiveCount = 0;
  let negativeCount = 0;

  // alterDiag: undefined = omit unless kind is *Rising (where valid diag is attached); null = force omit; function = mutate diagnostic copy
  function check(name, mutate, kind = 'desktop', alterDiag) {
    const { records, summary, flags, diag } = structuredClone(data[kind]);
    const rounds = records.filter(rec => rec.type === 'GODOTCSX_SOAK_ROUND');
    const entry = rounds[Math.floor(rounds.length / 2)];
    const attachDefaultDiag = kind === 'desktopRising' || kind === 'workerRising';
    const isNeg = Boolean(mutate) || typeof alterDiag === 'function' || (alterDiag === null && attachDefaultDiag);
    if (mutate) {
      mutate({
        records,
        rounds,
        entry,
        round: entry.payload,
        metrics: entry.payload.metrics,
        aw: entry.payload.async_waiters,
        summary,
        base: findType(records, 'SOAK_BASELINE'),
        final: findType(records, 'SOAK_FINAL'),
        sum: findType(records, 'SCENE_SOAK_SUMMARY'),
        gc: findType(records, 'SOAK_POST_GC'),
        hb: findType(records, 'SOAK_HEARTBEAT'),
      });
    }
    if (isNeg) negativeCount++;
    else positiveCount++;
    fs.writeFileSync(fixture, `${records.map(row => JSON.stringify(row)).join('\n')}\n`, 'utf8');
    const cliFlags = [...flags];
    if (summary) {
      fs.writeFileSync(summaryFile, JSON.stringify(summary), 'utf8');
      cliFlags.push('--summary', summaryFile);
    }
    if (diag && alterDiag !== null && (attachDefaultDiag || typeof alterDiag === 'function')) {
      const diagCopy = structuredClone(diag);
      if (typeof alterDiag === 'function') alterDiag(diagCopy);
      fs.writeFileSync(diagFile, JSON.stringify(diagCopy), 'utf8');
      cliFlags.push('--memory-diagnostic', diagFile);
    }
    const result = spawnSync(process.execPath, [VERIFY_SCRIPT, 'soak', fixture, ...cliFlags], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
    });
    assert.equal(result.error, undefined, `spawnSync error on ${name}`);
    if (isNeg) {
      if (result.status === 0) escaped.push(`${kind}:${name}`);
    } else if (result.status !== 0) {
      failedControls.push({ kind, name, stderr: result.stderr.slice(0, 400) });
    }
  }

  try {
    // 3 unaltered controls
    for (const kind of ['desktop', 'worker', 'ide']) check('unaltered', null, kind);

    // 43 review-01 mutations (strict new-format path)
    check('missing-round', ({ records, entry }) => records.splice(records.indexOf(entry), 1));
    check('duplicate-round', ({ records, entry }) => records.splice(records.indexOf(entry), 0, entry));
    check('switched-host', ({ round }) => { round.host_boot_id = 'other'; });
    check('frame-counter-regression', ({ round }) => { round.main_loop_frame = 1; });
    check('create-counter-regression', ({ metrics }) => { metrics.native_script_creates = 1; });
    check('final-release-missing', ({ final }) => { final.payload.native_script_frees--; });
    check('leaked-handle', ({ metrics }) => { metrics.active_gchandles++; });
    check('pending-task', ({ metrics }) => { metrics.pending_tracked_tasks++; });
    check('stale-callback', ({ metrics }) => { metrics.stale_signal_hits++; });
    check('duplicate-signal-indicator', ({ metrics }) => { metrics.duplicate_signal_hits++; });
    check('stale-token', ({ metrics }) => { metrics.stale_token_accepts++; });
    check('off-pump', ({ metrics }) => { metrics.off_pump_resumes++; });
    check('during-free', ({ metrics }) => { metrics.during_free_resumes++; });
    check('missing-wasm', ({ metrics }) => { delete metrics.wasm_heap_bytes; });
    check('missing-desktop-js', ({ entry }) => { delete entry.jsHeap; });
    check('missing-worker-heap', ({ entry }) => { delete entry.workerJsHeap; }, 'worker');
    check('old-root-survives', ({ gc }) => { gc.payload.weak_refs_alive_after_gc++; });
    check('short-wall', ({ summary }) => { summary.wallDurationSec = 42; });
    check('large-unreported-growth', ({ rounds }) => rounds.forEach(({ payload }, index) => { payload.metrics.godot_object_count += index; }));
    check('no-heartbeats', ({ records, summary }) => {
      const kept = records.filter(rec => rec.type !== 'GODOTCSX_SOAK_HEARTBEAT');
      records.splice(0, records.length, ...kept);
      summary.heartbeatCount = 0;
    });
    check('heartbeat-stopped', ({ records }) => records.filter(rec => rec.type === 'GODOTCSX_SOAK_HEARTBEAT').forEach(({ payload }) => {
      payload.elapsed_sec = 1; payload.main_loop_frame = 31; payload.completed_rounds = 0;
    }));
    check('all-rounds-in-1s', ({ rounds }) => rounds.forEach(({ payload }, index) => { payload.elapsed_sec = (index + 1) / 300; }));
    check('reported-10x-duration', ({ sum, summary }) => {
      sum.payload.elapsed_sec *= 10; summary.soakSummary.elapsed_sec = sum.payload.elapsed_sec;
    });
    check('missing-clocks', ({ records, summary }) => {
      for (const rec of records) { delete rec.wallIso; delete rec.cdpTimestamp; delete rec.host; }
      delete summary.wallDurationSec;
    });
    check('baseline-handle-leak', ({ base }) => { base.payload.active_gchandles++; });
    check('round-balance-disagrees', ({ rounds, final }) => {
      for (const { payload } of rounds.slice(120)) payload.metrics.native_script_creates++;
      final.payload.native_script_creates++;
      final.payload.native_script_frees++;
    });
    check('managed-allocation-decreases', ({ metrics }) => { metrics.managed_allocated_bytes = 0; });
    check('gc-counter-decreases', ({ rounds }) => { rounds[1].payload.metrics.gc_gen0 = 99; });
    check('absent-b-identity', ({ round }) => { delete round.scene_b.object_id; });
    check('reused-root-id', ({ rounds }) => {
      rounds[12].payload.scene_a_new.object_id = rounds[12].payload.scene_a_prev.object_id;
      rounds[13].payload.scene_a_prev.object_id = rounds[12].payload.scene_a_new.object_id;
    });
    check('b-created-after-freed', ({ round }) => { round.scene_b.created_frame = round.main_loop_frame + 120; });
    check('no-signal-hit', ({ metrics }) => { metrics.current_gen_signal_hits = 0; });
    check('two-signal-hits', ({ metrics }) => { metrics.current_gen_signal_hits = 2; });
    check('missing-per-round-allocation', ({ round }) => { delete round.alloc_delta_bytes; delete round.alloc_delta_mb; });
    check('missing-final-managed-heap', ({ final, summary }) => {
      for (const d of [final.payload, summary.soakFinal]) { delete d.managed_heap_bytes; delete d.managed_heap_mb; }
    });
    check('missing-worker-page-heap', ({ entry }) => { delete entry.mainPageJsHeap; }, 'worker');
    check('missing-classified-frames', ({ round }) => { delete round.normal_frame_ms; delete round.switch_frame_max_ms; delete round.reclaim_frame_max_ms; });
    check('no-raw-tail-frame-match', ({ sum }) => { sum.payload.slowest_switch_ms = 4000; sum.payload.slowest_switch_round = 310; });
    check('final-host-extra-nodes', ({ final }) => { final.payload.godot_node_count += 3; });
    check('small-unexplained-cache-rise', ({ rounds }) => rounds.forEach(({ payload }, index) => { payload.metrics.godot_resource_cache_count += Math.floor(index / 100); }));
    check('gc-before-timing-end', ({ records, gc }) => { records.splice(records.indexOf(gc), 1); records.splice(2, 0, gc); });
    check('touch-before-rounds', ({ records }) => {
      const touches = records.filter(rec => rec.type.includes('TOUCH'));
      for (const touch of touches) records.splice(records.indexOf(touch), 1);
      records.splice(2, 0, ...touches);
    }, 'ide');
    check('wrong-touch-generation', ({ records }) => {
      const marker = findType(records, 'SOAK_POST_TOUCH');
      marker.raw = marker.raw.replace(/generation=[0-9]+/, 'generation=1');
    }, 'ide');

    // 21 R1-dual-script mutations (review-02/mutations-02.cjs)
    check('same-instance-both', ({ aw }) => { aw.participants[1].instance_id = aw.participants[0].instance_id; aw.participants[1].generation = aw.participants[0].generation; });
    check('same-script-name', ({ aw }) => { aw.participants[1].script = aw.participants[0].script; });
    check('one-participant', ({ aw }) => { aw.participants.pop(); aw.suspended_waiter_count = 1; });
    check('gate-id-mismatch', ({ aw }) => { aw.participants[1].gate_id++; });
    check('two-distinct-gates', ({ aw }) => { aw.distinct_gate_count = 2; });
    check('waiter-count-one', ({ aw }) => { aw.suspended_waiter_count = 1; });
    check('not-suspended', ({ aw }) => { aw.participants[0].suspended = false; });
    check('resume-same-frame', ({ aw }) => { aw.participants[0].resume_frame = aw.participants[0].suspend_frame; });
    check('off-main-loop-flag-only', ({ aw }) => { aw.participants[1].resumed_on_main_loop = false; });
    check('during-free-flag-only', ({ aw }) => { aw.participants[0].resumed_during_free = true; });
    check('resume-other-thread', ({ aw }) => { aw.participants[0].resume_thread_id = 7; });
    check('cleanup-twice', ({ aw }) => { aw.participants[0].cleanup_count = 2; });
    check('cleanup-zero', ({ aw }) => { aw.participants[1].cleanup_count = 0; });
    check('outcome-wrong-for-scenario', ({ rounds }) => {
      const r = rounds.find(x => x.payload.async_waiters.scenario === 'normal_complete');
      r.payload.async_waiters.participants[0].outcome = 'canceled';
    });
    check('stale-not-rejected', ({ rounds }) => {
      const r = rounds.find(x => x.payload.async_waiters.scenario === 'release_stale_after_new_ready');
      r.payload.async_waiters.participants[1].stale_token_rejected = false;
    });
    check('participant-from-new-scene', ({ round, aw }) => { for (const p of aw.participants) p.scene_generation = round.scene_a_new.generation; });
    check('scenario-label-mismatch', ({ aw }) => { aw.scenario = aw.scenario === 'normal_complete' ? 'active_cancel' : 'normal_complete'; });
    check('scenario-rotation-broken', ({ rounds }) => rounds.forEach(({ payload }) => {
      payload.scenario = 'normal_complete';
      payload.async_waiters.scenario = 'normal_complete';
      for (const p of payload.async_waiters.participants) { p.outcome = 'completed'; delete p.stale_token_rejected; }
    }));
    check('async-waiters-missing', ({ round }) => { delete round.async_waiters; });
    check('ide-same-instance', ({ aw }) => { aw.participants[1].instance_id = aw.participants[0].instance_id; }, 'ide');
    check('worker-one-participant', ({ aw }) => { aw.participants.pop(); aw.suspended_waiter_count = 1; }, 'worker');

    // 8 review-02 R3-memory mutations + 3 additional mainPage BASELINE/FINAL/rise checks
    check('baseline-js-heap-missing', ({ base }) => { delete base.jsHeap; });
    check('final-js-heap-missing', ({ final }) => { delete final.jsHeap; });
    check('baseline-js-heap-unavailable', ({ base }) => { base.jsHeap = { available: false, usedBytes: null, usedMB: null, reason: 'probe' }; });
    check('worker-heap-zero-not-null', ({ rounds }) => rounds.forEach(r => { r.workerJsHeap.usedBytes = 0; r.workerJsHeap.usedMB = 0; }), 'worker');
    check('worker-heap-from-main-page', ({ rounds }) => rounds.forEach(r => { r.workerJsHeap = { ...r.mainPageJsHeap }; }), 'worker');
    check('small-sustained-sbrk-rise', ({ rounds, final }) => {
      rounds.forEach(({ payload }, i) => { payload.metrics.wasm_sbrk_bytes += i * 4096; });
      final.payload.wasm_sbrk_bytes += rounds.length * 4096;
    });
    check('small-sustained-js-rise', ({ rounds }) => {
      rounds.forEach((r, i) => {
        r.jsHeap.usedBytes += i * 4096;
        r.jsHeap.usedMB = Number((r.jsHeap.usedBytes / 1048576).toFixed(3));
      });
    });
    check('small-sustained-managed-rise', ({ rounds, final }) => {
      rounds.forEach(({ payload }, i) => { payload.metrics.managed_heap_bytes += i * 2048; });
      final.payload.managed_heap_bytes += rounds.length * 2048;
    });
    check('baseline-mainpage-heap-missing', ({ base }) => { delete base.mainPageJsHeap; }, 'worker');
    check('final-mainpage-heap-missing', ({ final }) => { delete final.mainPageJsHeap; }, 'worker');
    check('small-sustained-mainpage-js-rise', ({ rounds }) => {
      rounds.forEach((r, i) => {
        r.mainPageJsHeap.usedBytes += i * 4096;
        r.mainPageJsHeap.usedMB = Number((r.mainPageJsHeap.usedBytes / 1048576).toFixed(3));
      });
    }, 'worker');

    // 7 R4-frames mutations
    check('tail-normal-count-off', ({ final }) => { final.payload.tail_frames.normal_frame_count++; });
    check('round-normal-count-off', ({ round }) => { round.normal_frame_count += 5; });
    check('slowest-normal-round-shift', ({ sum }) => { sum.payload.slowest_normal_round++; });
    check('slowest-normal-value-off', ({ sum }) => { sum.payload.slowest_normal_ms += 1; });
    check('tail-missing', ({ final }) => { delete final.payload.tail_frames; });
    check('switch-op-exceeds-interval', ({ round }) => { round.switch_op_max_ms = 900; });
    check('ide-tail-switch-off', ({ final }) => { final.payload.tail_frames.switch_frame_count++; }, 'ide');

    // 5 clock mutations (including heartbeat-gap-200s WITH updated summary count to verify true gap detection!)
    check('heartbeat-gap-200s', ({ records, summary }) => {
      const hb = records.filter(rec => rec.type === 'GODOTCSX_SOAK_HEARTBEAT' && rec.payload.elapsed_sec > 200 && rec.payload.elapsed_sec < 400);
      for (const h of hb) records.splice(records.indexOf(h), 1);
      summary.heartbeatCount = records.filter(rec => rec.type === 'GODOTCSX_SOAK_HEARTBEAT').length;
    });
    check('cdp-compressed', ({ records }) => {
      const t0 = records[0].cdpTimestamp;
      records.forEach((rec, i) => { if (typeof rec.cdpTimestamp === 'number') rec.cdpTimestamp = t0 + i; });
    });
    check('cdp-out-of-order', ({ rounds }) => {
      const a = rounds[100].cdpTimestamp;
      rounds[100].cdpTimestamp = rounds[101].cdpTimestamp;
      rounds[101].cdpTimestamp = a;
    });
    check('round-elapsed-regress', ({ rounds }) => { rounds[150].payload.elapsed_sec = rounds[149].payload.elapsed_sec - 1; });
    check('ide-missing-round', ({ records, entry }) => records.splice(records.indexOf(entry), 1), 'ide');

    // 5 WeChat DevTools host clock (t / tMono) mutations (covering all 3 review-03 IDE clock cases + 2 extras)
    check('ide-t-and-tmono-swapped', ({ rounds }) => {
      const aT = rounds[3].t; const aM = rounds[3].tMono;
      rounds[3].t = rounds[4].t; rounds[3].tMono = rounds[4].tMono;
      rounds[4].t = aT; rounds[4].tMono = aM;
    }, 'ide');
    check('ide-tmono-regresses-r7-to-r3', ({ rounds }) => {
      rounds[6].tMono = rounds[2].tMono;
      rounds[6].t = rounds[2].t;
    }, 'ide');
    check('ide-tmono-stretched-100s', ({ records }) => {
      let step = 0;
      for (const r of records) {
        if (r.type === 'GODOTCSX_SOAK_ROUND') {
          step += 100000;
          r.tMono += step;
          r.t += step;
        } else if (step > 0 && typeof r.tMono === 'number') {
          r.tMono += step;
          r.t += step;
        }
      }
    }, 'ide');
    check('ide-touch-t-regresses', ({ records, rounds }) => {
      const pt = findType(records, 'SOAK_POST_TOUCH');
      pt.t = rounds[0].t - 10;
    }, 'ide');
    check('ide-tmono-missing', ({ rounds }) => { delete rounds[4].tMono; }, 'ide');

    // 2 additional rising positive controls + 18 review-03 & Round-4 diagnostic contract CLI negatives
    check('desktop-rising-valid-diagnostic', null, 'desktopRising');
    check('worker-rising-valid-diagnostic', null, 'workerRising');
    check('diag-desktop-rising-no-diag', null, 'desktopRising', null);
    check('diag-worker-rising-no-diag', null, 'workerRising', null);
    check('diag-wrong-kind', null, 'desktopRising', d => { d.kind = 'something-else'; });
    check('diag-not-converging', null, 'desktopRising', d => { d.boundedOrConverging = false; });
    check('diag-wrong-metric', null, 'desktopRising', d => { d.coversMetrics = ['managedHeapMB']; });
    check('diag-wrong-build', null, 'desktopRising', d => { d.buildHashes.wasmSha256 = '0'.repeat(64); });
    check('diag-no-build-hash', null, 'desktopRising', d => { delete d.buildHashes; });
    check('diag-one-checkpoint', null, 'desktopRising', d => { d.checkpoints = d.checkpoints.slice(0, 1); });
    check('diag-forged-converging-linear-growth', null, 'desktopRising', d => {
      d.checkpoints.forEach((c, i) => { c.afterGcUsedMB = 5 + i * 0.5; c.wasmSbrkMB = 36 + i * 0.5; });
      d.stepDeltasAfterGcMB = [0.5, 0.5, 0.5];
      d.deltaAfterGcFirstToLastMB = 1.5;
      d.sbrkDeltaFirstToLastMB = 1.5;
      d.boundedOrConverging = true;
    });
    check('diag-no-caps-js-rise-1.5mb', ({ rounds }) => {
      rounds.forEach((r, i) => {
        r.jsHeap.usedBytes += Math.round(i * 5243);
        r.jsHeap.usedMB = Number((r.jsHeap.usedBytes / 1048576).toFixed(3));
      });
    }, 'desktopRising', d => { delete d.maxExplainedNetMB; });
    check('diag-cap-exceeded-js-rise', ({ rounds }) => {
      rounds.forEach((r, i) => {
        r.jsHeap.usedBytes += Math.round(i * 2500);
        r.jsHeap.usedMB = Number((r.jsHeap.usedBytes / 1048576).toFixed(3));
      });
    }, 'desktopRising', d => { /* valid diag, but net growth ~0.86 MB > 0.75 MB verifier cap */ });
    check('diag-worker-mode-on-desktop', null, 'desktopRising', d => { d.mode = 'worker-main-page'; d.coversMetrics = ['mainPageJsHeapMB']; });
    check('diag-higher-cap-than-verifier', null, 'desktopRising', d => { d.maxExplainedNetMB.jsHeapMB = 1.8; });
    check('diag-desktop-only-2-checkpoints', null, 'desktopRising', d => { d.checkpoints = d.checkpoints.slice(0, 2); });
    check('diag-missing-checkpoint-sbrk', null, 'desktopRising', d => { delete d.checkpoints[1].wasmSbrkMB; });
    check('diag-missing-checkpoint-objects', null, 'desktopRising', d => { delete d.checkpoints[2].godotObjectCount; });
    check('diag-worker-wrong-package-fingerprint', null, 'workerRising', d => { d.buildHashes.packageFingerprint = '0'.repeat(64); });
    check('diag-worker-missing-package-fingerprint', null, 'workerRising', d => { delete d.buildHashes.packageFingerprint; });
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }

  assert.equal(positiveCount, 5, 'Expected 5 unaltered strict controls (desktop, worker, ide, desktopRising+diag, workerRising+diag)');
  assert.equal(negativeCount, 110, 'Expected 110 soak/clock/diagnostic negative mutations');
  assert.deepEqual(failedControls, [], `Unaltered controls failed: ${JSON.stringify(failedControls)}`);
  assert.deepEqual(escaped, [], `Soak negative mutations escaped (exited 0): ${JSON.stringify(escaped)}`);
});

test('self-contained paired-A/B mutation suite (100% synthetic fixtures): 1 control PASSES and ALL 15 negatives EXIT NON-ZERO', () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-016-self-ab-'));
  const web015 = path.join(sandbox, 'web-015');
  const web016 = path.join(sandbox, 'web-016');
  fs.mkdirSync(web015, { recursive: true });
  fs.mkdirSync(web016, { recursive: true });

  const w015Bytes = Buffer.from('synthetic-stage1-015-wasm-payload');
  const p015Bytes = Buffer.from('synthetic-stage1-015-pck-payload');
  const w016Bytes = Buffer.from('synthetic-stage1-016-wasm-payload');
  const p016Bytes = Buffer.from('synthetic-stage1-016-pck-payload');
  fs.writeFileSync(path.join(web015, 'godot.wasm'), w015Bytes);
  fs.writeFileSync(path.join(web015, 'godot.pck'), p015Bytes);
  fs.writeFileSync(path.join(web016, 'godot.wasm'), w016Bytes);
  fs.writeFileSync(path.join(web016, 'godot.pck'), p016Bytes);

  const w015Sha = sha256Buf(w015Bytes);
  const p015Sha = sha256Buf(p015Bytes);
  const w016Sha = sha256Buf(w016Bytes);
  const p016Sha = sha256Buf(p016Bytes);

  const basePairs = [];
  for (let i = 1; i <= 4; i++) {
    const bBench = makeSyntheticRawBenchmark({ wasmSha: w015Sha, pckSha: p015Sha, beforeEngineMs: 3500 + i * 20, scriptTreeMsBase: 1.2 + i * 0.01 });
    const cBench = makeSyntheticRawBenchmark({ wasmSha: w016Sha, pckSha: p016Sha, beforeEngineMs: 3480 + i * 20, scriptTreeMsBase: 1.18 + i * 0.01 });
    const bPath = path.join(sandbox, `pair-${i}-015.json`);
    const cPath = path.join(sandbox, `pair-${i}-016.json`);
    fs.writeFileSync(bPath, JSON.stringify(bBench.rawRecord), 'utf8');
    fs.writeFileSync(cPath, JSON.stringify(cBench.rawRecord), 'utf8');
    basePairs.push({
      pair: i,
      order: i % 2 === 1 ? '015->016' : '016->015',
      baseline: { version: 'stage1-015', ...bBench.pairMetric, rawFile: bPath },
      candidate: { version: 'stage1-016', ...cBench.pairMetric, rawFile: cPath },
    });
  }

  const fixture = path.join(sandbox, 'pairs.json');
  const escaped = [];
  let controlFailed = null;
  let negativeCount = 0;

  function rawCopy(srcPath, tag, alter) {
    const raw = JSON.parse(fs.readFileSync(srcPath, 'utf8'));
    if (alter) alter(raw);
    const out = path.join(sandbox, `mut-${tag}-${path.basename(srcPath)}`);
    fs.writeFileSync(out, JSON.stringify(raw), 'utf8');
    return out;
  }

  function exercise(name, alter, { baseDirArg = web015, candDirArg = web016 } = {}) {
    const copy = structuredClone({ pairs: basePairs });
    const isNeg = Boolean(alter || baseDirArg !== web015 || candDirArg !== web016);
    if (isNeg) negativeCount++;
    if (alter) alter(copy.pairs);
    fs.writeFileSync(fixture, JSON.stringify(copy), 'utf8');
    const result = spawnSync(process.execPath, [
      VERIFY_SCRIPT, 'paired-ab', fixture, '4',
      '--baseline-web-dir', baseDirArg,
      '--candidate-web-dir', candDirArg,
    ], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
    assert.equal(result.error, undefined, `spawnSync error on ${name}`);
    if (isNeg) {
      if (result.status === 0) escaped.push(name);
    } else if (result.status !== 0) {
      controlFailed = result.stderr.slice(0, 500);
    }
  }

  try {
    exercise('original', null);
    // 9 review-01 mutations
    exercise('three-pairs', pairs => pairs.pop());
    exercise('wrong-cadence', pairs => { pairs[2].baseline.frameDeltaP50Ms = 40; });
    exercise('one-pair-used-four-times', pairs => pairs.fill(pairs[0]));
    exercise('order-does-not-alternate', pairs => pairs.forEach(item => { item.order = '015->016'; }));
    exercise('candidate-is-baseline', pairs => { pairs[0].candidate = structuredClone(pairs[0].baseline); });
    exercise('zero-baseline-cadence', pairs => { pairs[0].baseline.frameDeltaP50Ms = 0; });
    exercise('missing-script-tails', pairs => pairs.forEach(({ candidate }) => { delete candidate.scriptP95Ms; delete candidate.scriptP99Ms; }));
    exercise('no-raw-source', pairs => { delete pairs[0].candidate.rawFile; });
    exercise('invented-metric', pairs => { pairs[0].candidate.scriptP95Ms = 987; });
    // 6 review-02 raw-file mutations
    exercise('raw-sample-edited-and-summary-matched', pairs => {
      pairs[0].candidate.rawFile = rawCopy(pairs[0].candidate.rawFile, 'edited', raw => {
        for (const s of raw.scriptBenchmark.samples) { s.script_tree_usec *= 2; s.script_tree_ms *= 2; }
      });
    });
    exercise('raw-files-swapped-015-016', pairs => {
      const t = pairs[1].baseline.rawFile;
      pairs[1].baseline.rawFile = pairs[1].candidate.rawFile;
      pairs[1].candidate.rawFile = t;
    });
    exercise('same-raw-file-reused-across-pairs', pairs => {
      pairs[3].candidate = structuredClone(pairs[2].candidate);
    });
    exercise('raw-sample-count-short', pairs => {
      pairs[0].baseline.rawFile = rawCopy(pairs[0].baseline.rawFile, 'short', raw => {
        raw.scriptBenchmark.samples = raw.scriptBenchmark.samples.slice(0, 90);
      });
    });
    exercise('raw-negative-frame-delta', pairs => {
      pairs[1].candidate.rawFile = rawCopy(pairs[1].candidate.rawFile, 'neg', raw => {
        raw.scriptBenchmark.samples[5].frame_delta_ms = -1;
      });
    });
    exercise('wrong-baseline-web-dir', null, { baseDirArg: web016 });
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }

  assert.equal(negativeCount, 15, 'Expected 15 paired-A/B negative mutations');
  assert.equal(controlFailed, null, `Unaltered paired-A/B control failed: ${controlFailed}`);
  assert.deepEqual(escaped, [], `Paired-A/B negatives escaped: ${JSON.stringify(escaped)}`);
});

test('strictly-rising memory trend recomputes diagnostic convergence, enforces build/package binding, verifier caps, and hard 2.0 MB ceiling', () => {
  const wasmSha = 'b'.repeat(64);
  const pckSha = 'd'.repeat(64);
  const pkgFp = 'e'.repeat(64);
  const { records, summary } = makeSyntheticSoakBundle({
    rounds: 300, minSeconds: 600, environment: 'desktop-web-chrome', wasmSha256: wasmSha, pckSha256: pckSha,
  });
  const rounds = records.filter(r => r.type === 'GODOTCSX_SOAK_ROUND');
  rounds.forEach((r, i) => {
    const jsBytes = Math.round((5.22 + (i / 300) * 0.58) * 1048576);
    r.jsHeap.usedBytes = jsBytes;
    r.jsHeap.usedMB = Number((jsBytes / 1048576).toFixed(3));
    const sbrkBytes = Math.round((36.254 + (i / 300) * 0.06) * 1048576);
    r.payload.metrics.wasm_sbrk_bytes = sbrkBytes;
  });

  const baseOpts = {
    environment: 'desktop-web-chrome',
    minRounds: 300,
    minSeconds: 600,
    summaryRecord: summary,
    requireJsHeap: true,
    requireDualScript: true,
    requireTailReconcile: true,
  };

  // 1. Without diagnostic -> MUST FAIL!
  assert.throws(() => verifySceneSoakRun(records, baseOpts), /strictly-rising three-window low-water trend.*jsHeapMB/);

  // 2. With valid full 4-checkpoint diagnostic -> PASSES & records recomputedConvergence + boundBuildId + verifierCapMB!
  const validDiag = makeSyntheticDiagnostic({ mode: 'desktop-web', wasmSha256: wasmSha, pckSha256: pckSha });
  const passed = verifySceneSoakRun(records, { ...baseOpts, memoryDiagnostics: [validDiag] });
  assert.equal(passed.passed, true);
  assert.equal(passed.strictlyRisingMetrics.length, 2);
  assert(passed.strictlyRisingMetrics.every(m => m.diagnosticAccepted === true && m.diagnostic.recomputedConvergence.boundedOrConverging === true));
  assert.equal(passed.strictlyRisingMetrics[0].diagnostic.boundBuildId, `wasm:${wasmSha}`);

  // 3. Missing summaryRecord (cannot bind build) -> MUST FAIL!
  assert.throws(
    () => verifySceneSoakRun(records, { ...baseOpts, summaryRecord: null, memoryDiagnostics: [validDiag] }),
    /strictly-rising/
  );

  // 4. Forged linear growth with boundedOrConverging: true -> MUST FAIL (recomputed false)!
  const forgedLinear = structuredClone(validDiag);
  forgedLinear.checkpoints.forEach((c, i) => { c.afterGcUsedMB = 5.0 + i * 0.5; c.wasmSbrkMB = 36.0 + i * 0.5; });
  forgedLinear.deltaAfterGcFirstToLastMB = 1.5;
  forgedLinear.sbrkDeltaFirstToLastMB = 1.5;
  assert.throws(
    () => verifySceneSoakRun(records, { ...baseOpts, memoryDiagnostics: [forgedLinear] }),
    /strictly-rising/
  );

  // 5. Missing checkpoint required fields (afterGcUsedMB / godotResourceCacheCount) -> MUST FAIL!
  const missField1 = structuredClone(validDiag);
  delete missField1.checkpoints[1].afterGcUsedMB;
  assert.throws(() => verifySceneSoakRun(records, { ...baseOpts, memoryDiagnostics: [missField1] }), /strictly-rising/);
  const missField2 = structuredClone(validDiag);
  delete missField2.checkpoints[2].godotResourceCacheCount;
  assert.throws(() => verifySceneSoakRun(records, { ...baseOpts, memoryDiagnostics: [missField2] }), /strictly-rising/);

  // 6. Missing or elevated maxExplainedNetMB -> MUST FAIL!
  const noCap = structuredClone(validDiag);
  delete noCap.maxExplainedNetMB;
  assert.throws(() => verifySceneSoakRun(records, { ...baseOpts, memoryDiagnostics: [noCap] }), /strictly-rising/);
  const highCap = structuredClone(validDiag);
  highCap.maxExplainedNetMB.jsHeapMB = 1.5;
  assert.throws(() => verifySceneSoakRun(records, { ...baseOpts, memoryDiagnostics: [highCap] }), /strictly-rising/);

  // 7. Missing buildHashes or mismatched wasmSha256/pckSha256 -> MUST FAIL!
  const noBuild = structuredClone(validDiag);
  delete noBuild.buildHashes;
  assert.throws(() => verifySceneSoakRun(records, { ...baseOpts, memoryDiagnostics: [noBuild] }), /strictly-rising/);
  const badPck = structuredClone(validDiag);
  badPck.buildHashes.pckSha256 = 'c'.repeat(64);
  assert.throws(() => verifySceneSoakRun(records, { ...baseOpts, memoryDiagnostics: [badPck] }), /strictly-rising/);

  // 8. Worker packageFingerprint binding: matching passes, mismatched or missing fails!
  const wBundle = makeSyntheticSoakBundle({
    rounds: 60, minSeconds: 120, environment: 'chrome-dedicated-worker-minigame', wasmSha256: wasmSha, pckSha256: pckSha, packageFingerprint: pkgFp,
  });
  wBundle.records.filter(r => r.type === 'GODOTCSX_SOAK_ROUND').forEach((r, i) => {
    const mpBytes = Math.round((0.52 + (i / 60) * 0.13) * 1048576);
    r.mainPageJsHeap.usedBytes = mpBytes;
    r.mainPageJsHeap.usedMB = Number((mpBytes / 1048576).toFixed(3));
  });
  const wOpts = {
    environment: 'chrome-dedicated-worker-minigame', minRounds: 60, minSeconds: 120,
    summaryRecord: wBundle.summary, requireDualScript: true, requireTailReconcile: true,
  };
  const validWorkerDiag = makeSyntheticDiagnostic({ mode: 'worker-main-page', wasmSha256: wasmSha, pckSha256: pckSha, packageFingerprint: pkgFp });
  const wPassed = verifySceneSoakRun(wBundle.records, { ...wOpts, memoryDiagnostics: [validWorkerDiag] });
  assert.equal(wPassed.strictlyRisingMetrics[0].diagnostic.boundBuildId, `packageFingerprint:${pkgFp}`);
  const wrongWorkerDiag = structuredClone(validWorkerDiag);
  wrongWorkerDiag.buildHashes.packageFingerprint = '9'.repeat(64);
  assert.throws(() => verifySceneSoakRun(wBundle.records, { ...wOpts, memoryDiagnostics: [wrongWorkerDiag] }), /strictly-rising/);

  // 9. Growth exceeding 2.0 MB hard ceiling -> MUST FAIL EVEN WITH diagnostic!
  const overCap = structuredClone(records);
  overCap.filter(r => r.type === 'GODOTCSX_SOAK_ROUND').forEach((r, i) => {
    r.jsHeap.usedBytes = Math.round((5.2 + (i / 300) * 3.5) * 1048576);
  });
  assert.throws(
    () => verifySceneSoakRun(overCap, { ...baseOpts, memoryDiagnostics: [validDiag] }),
    /exceeded hard cap.*jsHeapMB/
  );
});

test('workerJsHeap source check rejects main-page source and identical-to-mainPage values even when source claims worker', () => {
  const { records, summary } = makeSyntheticSoakBundle({ rounds: 60, minSeconds: 120, environment: 'chrome-dedicated-worker-minigame' });
  // Case A: workerJsHeap claims available with identical bytes to mainPageJsHeap on every round
  const spoofed = structuredClone(records);
  for (const r of spoofed.filter(x => x.type === 'GODOTCSX_SOAK_ROUND')) {
    r.workerJsHeap = {
      available: true,
      usedBytes: r.mainPageJsHeap.usedBytes,
      usedMB: r.mainPageJsHeap.usedMB,
      source: 'DedicatedWorkerGlobalScope performance.memory',
      reason: null,
    };
  }
  assert.throws(
    () => verifySceneSoakRun(spoofed, {
      environment: 'chrome-dedicated-worker-minigame',
      minRounds: 60,
      minSeconds: 120,
      summaryRecord: summary,
      requireDualScript: true,
      requireTailReconcile: true,
    }),
    /matched mainPageJsHeap\.usedBytes|main-page heap substitution/
  );

  // Case B: heartbeat cdpTimestamp delta warps by +4s while elapsed_sec advances 5s -> rejected!
  const warpedHb = structuredClone(records);
  const hbRounds = warpedHb.filter(x => x.type === 'GODOTCSX_SOAK_ROUND');
  const warpStartIdx = warpedHb.indexOf(hbRounds[10]);
  for (let i = warpStartIdx; i < warpedHb.length; i++) {
    if (typeof warpedHb[i].cdpTimestamp === 'number') warpedHb[i].cdpTimestamp += 4000;
  }
  assert.throws(
    () => verifySceneSoakRun(warpedHb, {
      environment: 'chrome-dedicated-worker-minigame',
      minRounds: 60,
      minSeconds: 120,
      summaryRecord: summary,
      requireDualScript: true,
      requireTailReconcile: true,
    }),
    /heartbeat .* cdpTimestamp delta.*disagrees with elapsed_sec/
  );

  // Case C: single round cdpTimestamp warps by +2s between heartbeats (stream still monotonic) -> rejected!
  const warpedRound = structuredClone(records);
  const rList = warpedRound.filter(x => x.type === 'GODOTCSX_SOAK_ROUND');
  rList[10].cdpTimestamp += 2000;
  assert.throws(
    () => verifySceneSoakRun(warpedRound, {
      environment: 'chrome-dedicated-worker-minigame',
      minRounds: 60,
      minSeconds: 120,
      summaryRecord: summary,
      requireDualScript: true,
      requireTailReconcile: true,
    }),
    /cdpTimestamp step.*disagrees with elapsed_sec/
  );
});

test('bounded DevTools v7 capture uses append-ndjson with bounded pending queue and surfaces flush errors loudly', () => {
  const src = buildDiagnosticGameJsWrapper('/* original game.js */', 'test-soak.json', 'sess-v7', {
    wrapperVersion: 7,
    sceneSoak: true,
    soakRounds: 10,
    soakMinSeconds: 0,
  });
  assert(src.includes('format: "append-ndjson"'), 'Wrapper v7 must use append-ndjson format');
  assert(src.includes('pending.length = 0'), 'Wrapper v7 must clear pending batch after flush');
  assert(src.includes('flushErrorCount++'), 'Wrapper v7 must track flush errors');
  assert(!src.includes('records.push('), 'Wrapper v7 must NOT retain unbounded in-memory records[] array');

  const fsStore = new Map();
  let failNextAppend = false;
  const mockWx = {
    env: { USER_DATA_PATH: 'wxfile://usr' },
    getFileSystemManager: () => ({
      writeFileSync(p, data) { fsStore.set(p, String(data)); },
      appendFileSync(p, data) {
        if (failNextAppend) { failNextAppend = false; throw new Error('disk_full_sim'); }
        fsStore.set(p, (fsStore.get(p) || '') + String(data));
      },
    }),
    getAppBaseInfo: () => ({ SDKVersion: '3.15.0' }),
    getDeviceInfo: () => ({ platform: 'devtools' }),
    onError: () => {},
    onUnhandledRejection: () => {},
  };
  const origConsole = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  const origWx = globalThis.wx;
  try {
    globalThis.wx = mockWx;
    const fn = new Function(src);
    fn();
    for (let i = 0; i < 25; i++) {
      console.log(`GODOTCSX_SOAK_ROUND={"round":${i + 1}}`);
    }
    console.log('GODOTCSX_CHECK_SCENE_SOAK=PASS');
    const meta = JSON.parse(fsStore.get('wxfile://usr/test-soak.json'));
    const ndLines = fsStore.get('wxfile://usr/test-soak.json.ndjson').trim().split('\n').map(JSON.parse);
    assert.equal(meta.format, 'append-ndjson');
    assert.equal(meta.flushErrorCount, 0);
    assert.equal(meta.droppedCount, 0);
    assert.equal(meta.writtenCount, ndLines.length);
    assert(meta.maxPendingBatchSize <= 8, `Expected bounded pending batch <= 8, got ${meta.maxPendingBatchSize}`);

    failNextAppend = true;
    console.log('GODOTCSX_CHECK_SCENE_SOAK=PASS');
    console.log('GODOTCSX_SOAK_FINAL={}');
    const metaAfterErr = JSON.parse(fsStore.get('wxfile://usr/test-soak.json'));
    assert(metaAfterErr.flushErrorCount >= 1, 'Expected flushErrorCount >= 1 after simulated write error');
    assert.match(String(metaAfterErr.lastFlushError), /disk_full_sim/);
  } finally {
    globalThis.wx = origWx;
    console.log = origConsole.log;
    console.info = origConsole.info;
    console.warn = origConsole.warn;
    console.error = origConsole.error;
  }
});

test('fixed-cadence paired A/B (unit mode) separates mismatched-cadence pairs and computes per-pair difference medians', () => {
  const makeMetric = (ff, s50, fd50) => ({
    beforeEngineMs: 500,
    engineToFrameMs: ff - 500,
    firstFrameMs: ff,
    scriptP50Ms: s50,
    scriptP95Ms: s50 + 0.2,
    scriptP99Ms: s50 + 0.3,
    frameDeltaP50Ms: fd50,
    frameDeltaP95Ms: fd50 + 1,
    frameDeltaP99Ms: fd50 + 2,
    peakWasmMB: 38.438,
  });
  const pairs = [
    { pair: 1, order: '015->016', baseline: makeMetric(1000, 2.0, 16.6), candidate: makeMetric(1010, 2.04, 16.7) },
    { pair: 2, order: '016->015', baseline: makeMetric(1020, 2.1, 16.7), candidate: makeMetric(1005, 2.08, 16.6) },
    { pair: 3, order: '015->016', baseline: makeMetric(1010, 2.0, 16.6), candidate: makeMetric(1150, 2.5, 100.0) },
    { pair: 4, order: '016->015', baseline: makeMetric(990, 2.05, 16.6), candidate: makeMetric(995, 2.07, 16.7) },
    { pair: 5, order: '015->016', baseline: makeMetric(1005, 2.02, 16.7), candidate: makeMetric(1015, 2.05, 16.6) },
  ];
  const ab = analyzeFixedCadencePairedAb(pairs, { minComparablePairs: 4, verifyRawSources: false });
  assert.equal(ab.totalPairsRun, 5);
  assert.equal(ab.comparablePairCount, 4);
  assert.equal(ab.cadenceMismatchedPairCount, 1);
  assert.equal(ab.cadenceMismatchedPairs[0].pair, 3);
  assert.equal(ab.metrics.scriptP50Ms.slowerPairCount, 3);
  assert.equal(ab.deltasOverFivePct.length, 0);

  assert.throws(
    () => analyzeFixedCadencePairedAb(pairs.slice(0, 4), { minComparablePairs: 4, verifyRawSources: false }),
    /Insufficient cadence-matched A\/B pairs/
  );
});

test('desktop .NET 10 managed dual-script probe: MyCSharpNode + HudPanelNode share one MainLoopGate across all 4 scenarios and collect cleanly', () => {
  const dotnetExe = path.join(REPO_ROOT, '.tools', 'dotnet-10', 'dotnet.exe');
  assert(fs.existsSync(dotnetExe), `Missing official .NET 10 SDK at ${dotnetExe}`);
  const sdkRoot = path.join(REPO_ROOT, '.tools', 'dotnet-10');
  const sdkVer = fs.readdirSync(path.join(sdkRoot, 'sdk')).sort().pop();
  const cscDll = path.join(sdkRoot, 'sdk', sdkVer, 'Roslyn', 'bincore', 'csc.dll');
  const refVer = fs.readdirSync(path.join(sdkRoot, 'packs', 'Microsoft.NETCore.App.Ref')).sort().pop();
  const refDir = path.join(sdkRoot, 'packs', 'Microsoft.NETCore.App.Ref', refVer, 'ref', 'net10.0');
  const runtimeVer = fs.readdirSync(path.join(sdkRoot, 'shared', 'Microsoft.NETCore.App')).sort().pop();

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-016-managed-probe-'));
  const genDir = path.join(tmpDir, 'gen');
  fs.mkdirSync(genDir, { recursive: true });
  try {
    const apiGen = spawnSync(process.execPath, [
      path.join(REPO_ROOT, 'stage0', 'tools', 'generate-csharp-api-stubs.cjs'),
      '--api', path.join(REPO_ROOT, 'stage0', 'web', 'project', 'extension_api.json'),
      '--output', path.join(genDir, 'GodotApi.g.cs'),
    ], { encoding: 'utf8' });
    assert.equal(apiGen.status, 0, `generate-csharp-api-stubs failed: ${apiGen.stderr}`);

    fs.writeFileSync(path.join(genDir, 'ScriptExports.g.cs'), `
#nullable enable
using System;
using Godot;
namespace GodotCSX.Stage0 {
  internal static class ScriptExports {
    public static NodeScript? Create(int scriptId, nint owner) => scriptId switch {
      0 => new CollectibleNode(owner),
      1 => new GameStateNode(owner),
      2 => new HudPanelNode(owner),
      3 => new MyCSharpNode(owner),
      _ => null,
    };
    public static unsafe byte Set(int s, NodeScript i, int p, int k, long iv, double fv, float* v, byte* t, int l) => 0;
    public static unsafe int Get(int s, NodeScript i, int p, int* k, long* iv, double* fv, float* v, byte* t, int c) => -1;
  }
}
`, 'utf8');

    const driverPath = path.join(tmpDir, 'SoakProbeDriver.cs');
    fs.writeFileSync(driverPath, `
#nullable enable
using System;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Threading;
using Godot;
using GodotCSX.Stage0;
using S = Godot.MainLoopScheduler;

public static class SoakProbeDriver
{
    private static unsafe (nint playerH, nint hudH) MountSceneA(int sceneGen, nint baseOwner)
    {
        delegate* unmanaged[Cdecl]<int, nint, nint> create = &Stage0Exports.CreateScriptInstance;
        delegate* unmanaged[Cdecl]<int, int, int, int> ctrl = &Stage0Exports.ControlStage16Soak;
        ctrl(1, sceneGen, 0);
        nint playerH = create(3, baseOwner);
        nint hudH = create(2, baseOwner + 16);
        var player = (MyCSharpNode)GCHandle.FromIntPtr(playerH).Target!;
        var hud = (HudPanelNode)GCHandle.FromIntPtr(hudH).Target!;
        Stage0Exports.ActivePlayerScript = player;
        Stage0Exports.ActiveHudScript = hud;
        return (playerH, hudH);
    }

    public static unsafe int Main()
    {
        delegate* unmanaged[Cdecl]<nint, void> free = &Stage0Exports.FreeScriptInstance;
        delegate* unmanaged[Cdecl]<long, void> pump = &Stage0Exports.PumpMainLoop;
        delegate* unmanaged[Cdecl]<int, int, int, int> ctrl = &Stage0Exports.ControlStage16Soak;
        delegate* unmanaged[Cdecl]<long*, int, void> getSnap = &Stage0Exports.GetStage16SoakAsyncSnapshot;

        long frame = 10;
        for (int s = 0; s < 4; s++)
        {
            int sceneGen = s + 1;
            var (pH, hH) = MountSceneA(sceneGen, (nint)(0x1000 + s * 0x100));
            pump(++frame);
            int rc = ctrl(2, s, sceneGen);
            if (rc != 1) { Console.Error.WriteLine($"FAIL StartScenario({s}) rc={rc}"); return 20 + s; }

            if (S.PendingGateCount != 1 || S.PendingGateWaiterCount < 2)
            {
                Console.Error.WriteLine($"FAIL scenario {s}: gates={S.PendingGateCount} waiters={S.PendingGateWaiterCount}");
                return 30 + s;
            }

            if (s == 0 || s == 1)
            {
                pump(++frame);
                pump(++frame);
                if (ctrl(4, 0, 0) != 1) return 35 + s;
            }
            if (ctrl(6, sceneGen, 0) != 1) return 40 + s;
            free(pH);
            free(hH);
            pump(++frame);
            pump(++frame);

            if (s == 3)
            {
                var (pH2, hH2) = MountSceneA(sceneGen + 100, (nint)(0x5000 + s * 0x100));
                if (ctrl(3, sceneGen + 100, 0) != 1) return 45 + s;
                pump(++frame);
                pump(++frame);
                free(pH2);
                free(hH2);
                pump(++frame);
            }
            if (ctrl(4, 0, 0) != 1) return 55 + s;

            long* buf = stackalloc long[36];
            getSnap(buf, 36);
            if (buf[0] <= 0 || buf[1] < 2 || buf[2] != 1 || buf[3] <= 0 || buf[4] != s || buf[5] != 2) return 70 + s;
            long p0Kind = buf[6], p0Inst = buf[7], p0Gen = buf[8], p0Gate = buf[10], p0Susp = buf[11], p0SuspF = buf[12], p0ResF = buf[13], p0OnMain = buf[15], p0DuringFree = buf[16], p0Out = buf[17], p0Clean = buf[18], p0StaleRej = buf[20];
            long p1Kind = buf[21], p1Inst = buf[22], p1Gen = buf[23], p1Gate = buf[25], p1Susp = buf[26], p1SuspF = buf[27], p1ResF = buf[28], p1OnMain = buf[30], p1DuringFree = buf[31], p1Out = buf[32], p1Clean = buf[33], p1StaleRej = buf[35];
            if (p0Kind != 1 || p1Kind != 2 || p0Inst == p1Inst || p0Gen == p1Gen || p0Gate != buf[0] || p1Gate != buf[0]) return 80 + s;
            if (p0Susp != 1 || p1Susp != 1 || p0ResF <= p0SuspF || p1ResF <= p1SuspF || p0OnMain != 1 || p1OnMain != 1 || p0DuringFree != 0 || p1DuringFree != 0 || p0Clean != 1 || p1Clean != 1) return 90 + s;
            long expectedOut = s == 0 ? 1 : (s == 3 ? 3 : 2);
            if (p0Out != expectedOut || p1Out != expectedOut) return 100 + s;
            if (s == 3 && (p0StaleRej != 1 || p1StaleRej != 1)) return 110 + s;
            if (S.PendingGateCount != 0 || S.PendingGateWaiterCount != 0 || S.ActiveCtsRegistrations != 0) return 120 + s;
        }

        int alive = ctrl(7, 0, 0);
        if (alive != 0) return 130;
        if (Stage0Exports.ActiveScriptInstanceCount != 0 || Stage0Exports.ActiveGcHandleCount != 0) return 131;

        Console.WriteLine("STAGE1_016_DUAL_SCRIPT_MANAGED_PROBE=PASS");
        return 0;
    }
}
`, 'utf8');

    const exeDll = path.join(tmpDir, 'SoakProbe.dll');
    const runtimeCfg = path.join(tmpDir, 'SoakProbe.runtimeconfig.json');
    fs.writeFileSync(runtimeCfg, JSON.stringify({
      runtimeOptions: {
        tfm: 'net10.0',
        framework: { name: 'Microsoft.NETCore.App', version: runtimeVer },
      },
    }), 'utf8');

    const refDlls = fs.readdirSync(refDir).filter(f => f.endsWith('.dll')).map(f => `-r:${path.join(refDir, f)}`);
    const env = {
      ...process.env,
      DOTNET_ROOT: sdkRoot,
      DOTNET_CLI_HOME: tmpDir,
      DOTNET_SKIP_FIRST_TIME_EXPERIENCE: '1',
      DOTNET_CLI_TELEMETRY_OPTOUT: '1',
      DOTNET_NOLOGO: '1',
      DOTNET_MULTILEVEL_LOOKUP: '0',
    };
    const sources = [
      driverPath,
      path.join(REPO_ROOT, 'stage0', 'web', 'managed', 'ScriptInstance.cs'),
      path.join(REPO_ROOT, 'stage0', 'web', 'managed', 'Program.cs'),
      path.join(REPO_ROOT, 'stage0', 'web', 'managed', 'CollectibleNode.cs'),
      path.join(REPO_ROOT, 'stage0', 'web', 'managed', 'MyCSharpNode.cs'),
      path.join(REPO_ROOT, 'stage0', 'web', 'managed', 'HudPanelNode.cs'),
      path.join(REPO_ROOT, 'stage0', 'web', 'managed', 'GameStateNode.cs'),
      path.join(genDir, 'GodotApi.g.cs'),
      path.join(genDir, 'ScriptExports.g.cs'),
    ];
    const cscRes = spawnSync(dotnetExe, [
      'exec', cscDll,
      '-nologo', '-target:exe', '-unsafe', '-nullable:enable',
      '-define:STAGE0_AOT_STRIP', '-optimize+', '-main:SoakProbeDriver',
      `-out:${exeDll}`,
      ...refDlls,
      ...sources,
    ], { encoding: 'utf8', env, timeout: 60000 });
    assert.equal(cscRes.status, 0, `csc compile failed:\n${cscRes.stdout}\n${cscRes.stderr}`);

    const runRes = spawnSync(dotnetExe, ['exec', exeDll], { encoding: 'utf8', env, timeout: 60000 });
    assert.equal(runRes.status, 0, `SoakProbe execution failed:\n${runRes.stdout}\n${runRes.stderr}`);
    assert.match(runRes.stdout, /STAGE1_016_DUAL_SCRIPT_MANAGED_PROBE=PASS/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('reproducible diagnostic script exists in repo, parses cleanly, and run-stage1-016.ps1 protects all read-only archives', () => {
  assert(fs.existsSync(DIAG_SCRIPT), `Missing reproducible diagnostic script: ${DIAG_SCRIPT}`);
  const syntax = spawnSync(process.execPath, ['--check', DIAG_SCRIPT], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, `diagnose-desktop-js-heap.mjs syntax error: ${syntax.stderr}`);
  const diagLibPath = path.join(REPO_ROOT, 'stage0', 'web', 'memory-diagnostic-lib.cjs');
  assert(fs.existsSync(diagLibPath), `Missing shared diagnostic lib: ${diagLibPath}`);
  const libSrc = fs.readFileSync(diagLibPath, 'utf8');
  assert(libSrc.includes('isolated-non-formal-v8-heap-diagnostic'), 'Shared diagnostic lib missing schema kind');
  const diagSrc = fs.readFileSync(DIAG_SCRIPT, 'utf8');
  assert(diagSrc.includes('./memory-diagnostic-lib.cjs'), 'Diagnostic script must share convergence logic from memory-diagnostic-lib.cjs');
  assert(diagSrc.includes('DIAGNOSTIC_KIND'), 'Diagnostic script missing DIAGNOSTIC_KIND');
  assert(diagSrc.includes('worker-main-page'), 'Diagnostic script missing worker-main-page mode');

  const runnerSrc = fs.readFileSync(path.join(__dirname, 'run-stage1-016.ps1'), 'utf8');
  for (const archived of ['stage1-007', 'stage1-008', 'stage1-009', 'stage1-010', 'stage1-011', 'stage1-012', 'stage1-013', 'stage1-014', 'stage1-015']) {
    assert(runnerSrc.includes(`"${archived}"`), `run-stage1-016.ps1 missing read-only archive guard for ${archived}`);
  }
  assert(runnerSrc.includes('--disable-background-timer-throttling'), 'run-stage1-016.ps1 missing fixed-cadence Chrome flag');
  assert(runnerSrc.includes('test-clock-plus30d.cjs'), 'run-stage1-016.ps1 missing +30d dual-clock test run');
  assert(!runnerSrc.includes('generate-wechat-preview-qr.cjs'), 'run-stage1-016.ps1 must never generate preview QR');
  const testSelfSrc = fs.readFileSync(__filename, 'utf8');
  const forbiddenCheckDir = ['.', 'generated', '-', 'checks'].join('');
  assert(!testSelfSrc.includes(forbiddenCheckDir), 'verify-stage1-016.test.cjs must NOT depend on gitignored check artifacts');
  const readmeSrc = fs.readFileSync(path.join(REPO_ROOT, 'stage0', 'minigame', 'README.md'), 'utf8');
  assert(readmeSrc.includes('run-stage1-016.ps1'), 'README.md missing run-stage1-016.ps1 command');
  assert(readmeSrc.includes('soak_arena.tscn'), 'README.md missing soak_arena.tscn documentation');
});
