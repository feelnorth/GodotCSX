'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  verifyStage1015NormalRuntime,
  verifyStage1015AllocationBenchmark,
  verifyStage1015FaultInjection,
} = require('./verify-stage1-015.cjs');
const { summarizeDistribution } = require('./verify-script-benchmark.cjs');
const { buildWeChatMiniGamePackage } = require('../../minigame/build-wechat-minigame.cjs');

const REPO_ROOT = path.resolve(__dirname, '../../..');

function makeValidNormalRecord(overrides = {}) {
  const calibration = Object.assign({
    api: 'GC.GetAllocatedBytesForCurrentThread',
    managedThreadId: 1,
    singleThreadedWasm: true,
    threadApiSupported: true,
    totalApiSupported: true,
    calibrated: true,
    startupAllocatedBytes: 51128,
    startupAllocatedMB: Number((51128 / 1048576).toFixed(6)),
    positiveControl64kExpectedMinBytes: 65536,
    positiveControl64kThreadBytes: 65552,
    positiveControl64kThreadMB: Number((65552 / 1048576).toFixed(6)),
    positiveControl64kTotalBytes: 65552,
    positiveControl4kExpectedMinBytes: 4096,
    positiveControl4kThreadBytes: 4320,
    positiveControl4kThreadMB: Number((4320 / 1048576).toFixed(6)),
    positiveControl4kTotalBytes: 4320,
    nullProbeThreadBytes: 0,
    nullProbeTotalBytes: 0,
    scope: 'Single-threaded browser-wasm managed GC heap allocations',
  }, overrides.calibration || {});

  const asyncRes = {
    normal: {
      instanceId: 1, generation: 1, startFrame: 2, resumeFrame: 4, framesAdvanced: 2,
      completedSynchronously: false, resumeCount: 1, resumeContext: 'godot_main_loop_pump',
      beforeY: 0, expectedY: 37.5, afterY: 37.5, peerVerified: true, peerObservedY: 37.5, hostVerified: true,
    },
    cancel: {
      instanceId: 8, startFrame: 4, endFrame: 6, completedSynchronously: false, suspendedAfterOneFrame: true,
      pendingWaitersObserved: 1, ctsRegistrationsObserved: 1, caughtCancel: 1, caughtFault: 0,
      finallyCount: 1, mutatedAfterCancel: 0, resumeContext: 'godot_main_loop_pump',
    },
    destroyFree: {
      instanceId: 9, generation: 9, startFrame: 6, queueFreeFrame: 7, freedFrame: 8, resumeFrame: 8,
      completedSynchronously: false, suspendedBeforeFree: true, freesBefore: 5, freesAfter: 6,
      isDisposed: true, nativeOwnerZeroed: true, disposedAccessRejected: true,
      caughtCancel: 1, caughtFault: 0, finallyCount: 1, mutatedAfterFree: 0, resumeContext: 'godot_main_loop_pump',
    },
    handleReuse: {
      oldInstanceId: 10, oldGeneration: 10, newInstanceId: 11, newGeneration: 11,
      oldStartFrame: 8, oldFreedFrame: 10, newCreatedFrame: 10, staleReleaseFrame: 10,
      allocatorReusedNativePtr: true, allocatorReusedGcHandle: true,
      completedSynchronously: false, suspendedBeforeFree: true,
      staleResumeCount: 1, staleResumeFrame: 11, staleResumeContext: 'godot_main_loop_pump',
      staleWriteBlocked: 1, collisionTokenRejected: 1, mutatedNewInstance: 0, finallyCount: 1,
      newNodeFinalX: 123, newNodeFinalY: 456, hostVerified: true,
    },
    r1CancellationHardening: {
      sameFrameFirstCompleted: 1, sameFramePendingAtCancel: true,
      sameFrameSecondSuccess: 0, sameFrameSecondCanceled: 1, sameFrameSecondFinally: 1, sameFrameSecondContext: 'godot_main_loop_pump',
      congestedCancelSuccess: 0, congestedCancelCaught: 1, congestedCancelFinally: 1, congestedCancelContext: 'godot_main_loop_pump',
      congestedTargetFrame: 13, congestedCancelFrame: 13, congestedCallbacksQueuedBeforeCancel: 135, congestedCallbacksPendingAtCancel: 135, congestedCallbacksDrainedTotal: 135,
      congestedFreeSuccess: 0, congestedFreeCaught: 1, congestedFreeFinally: 1, congestedFreeContext: 'godot_main_loop_pump',
      congestedFreeCallbacksPendingAtCancel: 144, congestedFreeCallbacksDrainedTotal: 400,
      congestedFreeDisposed: true, congestedFreeStaticCleared: true, congestedFreeAccessRejected: true,
      lateCancelStayedCompleted: true,
    },
    r2DisposalIntegrity: {
      throwingHookCaught: 1, throwingHookMarker: 'stage15-r2-dispose-throw',
      handlesAlreadyInvalidInHook: true, tokenAlreadyCanceledInHook: true,
      freesBefore: 9, freesAfter: 10, staticProbeRefCleared: true, postDisposeAccessRejected: true,
    },
    r3ReworkHardening: {
      sharedGateFinallyDuringFree: false, sharedGateListenerContext: 'godot_main_loop_pump',
      sharedGateListenerSuccess: 0, sharedGateListenerCancel: 1, sharedGateListenerFinally: 1,
      siblingDestroyCallbackRan: true, observerTotalCaught: 2,
      destroyCallbackCaught: 1, destroyCallbackSourceOk: true, destroyCallbackSource: 'System.Private.CoreLib',
      onDisposingCaught: 1, onDisposingSourceOk: true, onDisposingSource: 'GodotCSX.Stage0.Managed',
      freesBefore: 10, freesAfter: 11, staticProbeRefCleared: true, postDisposeAccessRejected: true,
      soloPreCanceledGateImmediate: true, normalGateReleaseStayedCompleted: true,
      gateRaceSuccess: 0, gateRaceCancel: 1, gateRaceFinally: 1, gateRaceContext: 'godot_main_loop_pump',
      trackedCanceledReports: 0, trackedOrdinaryFaultReports: 1,
      trackedFaultedOceStatus: 'Faulted', trackedFaultedOceReports: 1, trackedFaultedOceMarker: 'stage15-r3-faulted-oce',
      brokenObserverCaptured: 1, brokenObserverMarker: 'stage15-r3-broken-observer', brokenOriginalMarker: 'stage15-r3-original-fault',
    },
    r4MultiWaiterGate: {
      driverThreadId: 1,
      release: { waiters: 2, bothSuspended: true, success: 2, cancel: 0, finally: 2, offPump: 0, valueSum: 246 },
      cancel: { waiters: 2, bothSuspended: true, noInlineBeforePump: true, success: 0, cancel: 2, finally: 2, offPump: 0 },
      preCanceledJoin: { waiters: 2, bothSuspended: true, noInlineBeforePump: true, lateTaskCanceled: true, success: 0, cancel: 2, finally: 2, offPump: 0 },
      nodeDispose: { waiters: 2, bothSuspended: true, success: 0, cancel: 2, finally: 2, offPump: 0, finallyDuringFree: 0, freesBefore: 11, freesAfter: 12, staticProbeRefCleared: true, postDisposeAccessRejected: true },
    },
    baseline: {
      activeInstancesBefore: 3, activeInstancesAfter: 3,
      activeGcHandlesBefore: 3, activeGcHandlesAfter: 3,
      pendingWaitersBefore: 0, pendingWaitersAfter: 0, peakFrameWaiters: 2,
      pendingGatesBefore: 0, pendingGatesAfter: 0, peakGateWaiters: 1,
      ctsRegistrationsBefore: 0, ctsRegistrationsAfter: 0, peakCtsRegistrations: 2,
      pendingMainLoopCallbacksAfter: 0, pendingCancellationsAfter: 0,
      staticProbeRefCleared: true,
      pendingTasksAfterExcludingSelf: 0, peakPendingTasks: 1, unobservedTaskExceptions: 0,
    },
    allocation: {
      asyncPathBytes: 24576, asyncPathMB: Number((24576 / 1048576).toFixed(6)),
      exceptionPathBytes: 10904, exceptionPathMB: Number((10904 / 1048576).toFixed(6)),
    },
  };
  if (overrides.mutateAsync) overrides.mutateAsync(asyncRes);

  const exRes = {
    sync: {
      exceptionType: 'System.InvalidOperationException', marker: 'stage15-sync-marker',
      source: 'GodotCSX.Stage0.Managed', hasStackTrace: true, catchCount: 1, finallyCount: 1,
    },
    asyncSuspended: {
      startFrame: 20, throwFrame: 21, completedSynchronously: false,
      exceptionType: 'System.InvalidOperationException', marker: 'stage15-async-marker',
      source: 'GodotCSX.Stage0.Managed', hasStackTrace: true,
      innerFinallyCount: 1, caughtFaultCount: 1, caughtCancelCount: 0, outerFinallyCount: 1,
    },
    cancelVsFault: { caughtCancelCount: 1, caughtFaultCount: 0, finallyCount: 1 },
    runtimePolicy: { stackTraceSupported: true, useSystemResourceKeys: true },
    allocation: { exceptionPathBytes: 10904, exceptionPathMB: Number((10904 / 1048576).toFixed(6)) },
  };
  if (overrides.mutateEx) overrides.mutateEx(exRes);

  const hostVerify = Object.assign({
    normal_verified: true, normal_expected_y: 37.5, normal_observed_y: 37.5,
    handle_reuse_verified: true, reuse_expected_x: 123, reuse_expected_y: 456,
    reuse_observed_x: 123, reuse_observed_y: 456,
    native_script_creates: 15, native_script_frees: 12, native_live_scripts: 3,
  }, overrides.hostVerify || {});

  const lines = [
    'Godot Engine v4.6.2.stable.custom_build',
    'GODOTCSX_GODOT_BINDINGS=PASS',
    `GODOTCSX_ALLOCATION_CALIBRATION=${JSON.stringify(calibration)}`,
    'GODOTCSX_NODE_ASYNC_PEER_VERIFY=PASS verifier=HudPanelNode target=CSharpScriptPlayer expected_y=37.5 observed_y=37.5',
    `GODOTCSX_HOST_ASYNC_VERIFY=${JSON.stringify(hostVerify)}`,
    `GODOTCSX_ASYNC_LIFETIME_RESULT=${JSON.stringify(asyncRes)}`,
    `GODOTCSX_EXCEPTION_SEMANTICS_RESULT=${JSON.stringify(exRes)}`,
    'GODOTCSX_CHECK_ASYNC_CROSS_FRAME=PASS',
    'GODOTCSX_CHECK_ASYNC_CANCEL=PASS',
    'GODOTCSX_CHECK_ASYNC_DESTROY_FREE=PASS',
    'GODOTCSX_CHECK_ASYNC_HANDLE_REUSE=PASS',
    'GODOTCSX_CHECK_EXCEPTION_SEMANTICS=PASS',
    'GODOTCSX_STAGE1_015_SUITE=PASS',
  ];
  const rec = {
    fatalEvents: overrides.fatalEvents || [],
    events: lines.map(l => ({ type: 'console', level: 'log', values: [l] })),
  };
  if (overrides.extraEvents) rec.events.push(...overrides.extraEvents);
  return rec;
}

function makeValidBenchmarkRecord(perFrameAllocBytes = 0, overrides = {}) {
  const samples = Array.from({ length: 180 }, (_, idx) => {
    const ab = typeof perFrameAllocBytes === 'function' ? perFrameAllocBytes(idx) : perFrameAllocBytes;
    return {
      frame: idx + 1,
      script_tree_usec: 1000,
      script_tree_ms: 1.0,
      frame_delta_ms: 16.667,
      wasm_heap_bytes: 40304640,
      frame_script_calls: 1000,
      frame_script_notifications: 1000,
      managed_allocated_bytes: ab,
      managed_allocated_mb: ab === 0 ? 0 : ab / 1048576,
    };
  });
  const allocValues = samples.map(x => x.managed_allocated_bytes);
  const totalBytes = allocValues.reduce((s, x) => s + x, 0);
  const dist = summarizeDistribution(allocValues);
  const nonZero = allocValues.filter(x => x > 0).length;
  const summaryBytes = {
    min: dist.min, p50: dist.p50, p95: dist.p95, p99: dist.p99, max: dist.max,
    mean: dist.mean, total: totalBytes, non_zero_frames: nonZero, negative_frames: 0,
  };
  const summaryMB = {
    min: summaryBytes.min === 0 ? 0 : summaryBytes.min / 1048576,
    p50: summaryBytes.p50 === 0 ? 0 : summaryBytes.p50 / 1048576,
    p95: summaryBytes.p95 === 0 ? 0 : summaryBytes.p95 / 1048576,
    p99: summaryBytes.p99 === 0 ? 0 : summaryBytes.p99 / 1048576,
    max: summaryBytes.max === 0 ? 0 : summaryBytes.max / 1048576,
    mean: summaryBytes.mean === 0 ? 0 : summaryBytes.mean / 1048576,
    total: totalBytes === 0 ? 0 : totalBytes / 1048576,
    non_zero_frames: nonZero, negative_frames: 0,
  };
  const cal = Object.assign({
    api: 'GC.GetAllocatedBytesForCurrentThread',
    managedThreadId: 1,
    singleThreadedWasm: true,
    threadApiSupported: true,
    totalApiSupported: true,
    calibrated: true,
    startupAllocatedBytes: 329088,
    startupAllocatedMB: Number((329088 / 1048576).toFixed(6)),
    positiveControl64kThreadBytes: 65552,
    positiveControl64kThreadMB: Number((65552 / 1048576).toFixed(6)),
    positiveControl4kThreadBytes: 4320,
    positiveControl4kThreadMB: Number((4320 / 1048576).toFixed(6)),
    nullProbeThreadBytes: 0,
  }, overrides.calibration || {});

  const rec = {
    route: 'net10-aot-strip-eh-js',
    fatalEvents: [],
    failedRequests: [],
    checks: { CRITICAL_ASSETS_LOADED: true, GODOTCSX_CHECK_SCRIPT_BENCHMARK: true },
    firstFrameMs: 1500,
    firstFrameMeasurement: { timeOrigin: 1000, eventTimestamp: 2500, elapsedMs: 1500 },
    peakWasmMemoryBytes: 40304640,
    peakJsHeapUsedBytes: 36000000,
    events: [
      { type: 'console', level: 'log', values: ['page boot notice before engine'], timestamp: 1100 },
      { type: 'console', level: 'log', values: ['Godot Engine v4.6.2.stable.custom_build'], timestamp: 1400 },
      { type: 'console', level: 'log', values: ['GODOTCSX_AOT_REGISTERED_COUNT=5 managed=1'], timestamp: 2100 },
      ...(overrides.omitCalibration ? [] : [{ type: 'console', level: 'log', values: [`GODOTCSX_ALLOCATION_CALIBRATION=${JSON.stringify(cal)}`], timestamp: 2200 }]),
    ],
    scriptBenchmark: {
      node_count: 1000,
      warmup_frames: 60,
      measurement_frames: 180,
      total_script_calls: 240000,
      total_script_notifications: 240000,
      total_script_frees: 1000,
      active_script_instances_after: 0,
      active_gchandles_after: 0,
      peak_wasm_heap_bytes: 40304640,
      summary: {
        script_tree_ms: { min: 1.0, p50: 1.0, p95: 1.0, p99: 1.0, max: 1.0, mean: 1.0 },
        frame_delta_ms: { min: 16.667, p50: 16.667, p95: 16.667, p99: 16.667, max: 16.667, mean: 16.667 },
        managed_allocated_bytes: summaryBytes,
        managed_allocated_mb: summaryMB,
      },
      samples,
    },
  };
  if (overrides.mutateRecord) overrides.mutateRecord(rec);
  return rec;
}

function makeValidFaultInjectionRecord(overrides = {}) {
  const res = Object.assign({
    expected_fault_count: 4,
    observed_boundary_faults: 4,
    native_call_error_count: 1,
    native_set_error_count: 1,
    set_property_returned_false: true,
    callable_fault_triggered: true,
    healthy_post_fault_frames: 5,
    healthy_delta_x: 60,
    created_instances: 2,
    freed_instances: 2,
    active_instances_after: 0,
    active_gchandles_after: 0,
    static_probe_ref_cleared: true,
    unobserved_task_exceptions: 0,
  }, overrides.nativeResult || {});

  const events = [
    { type: 'console', level: 'log', values: ['GODOTCSX_GODOT_BINDINGS=PASS'] },
    { type: 'console', level: 'log', values: ['GODOTCSX_ENGINE=PASS'] },
    { type: 'console', level: 'log', values: ['GODOTCSX_FIRST_FRAME=PASS'] },
    { type: 'console', level: 'log', values: ['GODOTCSX_BOUNDARY_FAULT seq=1 kind=callable ex_type=System.InvalidOperationException marker=stage15-boundary-callable-fault has_stack=1 native_return=2'] },
    { type: 'console', level: 'error', values: ["ERROR: Error calling from signal 'stage15_fault_signal' to callable: CustomCallable."] },
    { type: 'console', level: 'error', values: ['   at: emit_signalp (core/object/object.cpp:1406)'] },
    { type: 'console', level: 'log', values: ['GODOTCSX_BOUNDARY_FAULT seq=2 kind=script_set ex_type=System.InvalidOperationException marker=stage15-boundary-set-fault has_stack=1 native_return=0'] },
    { type: 'console', level: 'log', values: ['GODOTCSX_BOUNDARY_FAULT seq=3 kind=script_call ex_type=System.InvalidOperationException marker=stage15-boundary-process-fault has_stack=1 native_return=0'] },
    { type: 'console', level: 'log', values: ['GODOTCSX_BOUNDARY_FAULT seq=4 kind=script_notification ex_type=System.InvalidOperationException marker=stage15-boundary-notify-fault has_stack=1 native_return=void_caught'] },
    { type: 'console', level: 'log', values: [`GODOTCSX_FAULT_INJECTION_RESULT=${JSON.stringify(res)}`] },
    { type: 'console', level: 'log', values: ['GODOTCSX_CHECK_FAULT_INJECTION=PASS'] },
  ];
  const rec = { fatalEvents: overrides.fatalEvents || [], events };
  if (overrides.mutateRecord) overrides.mutateRecord(rec);
  return rec;
}

test('STAGE1-015 normal runtime verifier accepts valid backed evidence and rejects all R4 normal-path mutations, sync fake, leaks, and R1/R2 regressions', () => {
  const ok = verifyStage1015NormalRuntime(makeValidNormalRecord(), { label: 'valid' });
  assert.equal(ok.status, 'passed');
  assert.equal(ok.calibration.calibrated, true);

  // R4 mutations + core negatives
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { a.normal.completedSynchronously = true; },
  })), /completed synchronously/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { a.normal.resumeFrame = a.normal.startFrame; },
  })), /did not cross frames/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { a.destroyFree.freedFrame = -20; a.destroyFree.resumeFrame = -30; },
  })), /invalid freedFrame/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { a.destroyFree.freedFrame = 5; a.destroyFree.resumeFrame = 5; },
  })), /freedFrame .* must be after startFrame|precedes queueFreeFrame/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { a.handleReuse.staleResumeFrame = -1; },
  })), /invalid staleResumeFrame/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { a.handleReuse.staleResumeFrame = 9; },
  })), /precedes newCreatedFrame/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { a.handleReuse.staleResumeContext = 'outside_main_loop'; },
  })), /outside main loop/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { delete a.baseline.activeGcHandlesBefore; delete a.baseline.activeGcHandlesAfter; },
  })), /missing\/invalid activeGcHandlesBefore/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    hostVerify: { native_script_creates: 3, native_script_frees: 90 },
  })), /too small|!== live/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    hostVerify: { native_script_creates: 10, native_script_frees: 4, native_live_scripts: 3 },
  })), /!== live/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateEx: e => { e.runtimePolicy.useSystemResourceKeys = false; },
  })), /useSystemResourceKeys/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateEx: e => { e.asyncSuspended.source = 'unrelated'; },
  })), /wrong async exception source/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateEx: e => { e.sync.source = ''; },
  })), /wrong sync exception source/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    extraEvents: [{ type: 'console', level: 'log', values: ['GODOTCSX_GODOT_BINDINGS=FAIL_METHOD_BAD'] }],
  })), /failure line present/i);

  // R1/R2 regressions in WASM evidence
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { a.r1CancellationHardening.congestedCancelSuccess = 1; },
  })), /congested cancel entered success/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { a.r1CancellationHardening.sameFrameSecondSuccess = 1; },
  })), /same-frame canceled waiter entered success/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { a.r2DisposalIntegrity.handlesAlreadyInvalidInHook = false; },
  })), /wrapper handles were still valid/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { a.baseline.staticProbeRefCleared = false; },
  })), /static probe reference still retained/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { a.normal.resumeCount = 2; },
  })), /expected exactly 1 normal async resume/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { a.destroyFree.mutatedAfterFree = 1; },
  })), /write occurred after destroy/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { a.handleReuse.collisionTokenRejected = 0; },
  })), /collision token was not rejected/i);

  // R3 regressions in WASM evidence
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { a.r3ReworkHardening.sharedGateFinallyDuringFree = true; },
  })), /resumed synchronously during FreeScriptInstance/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { a.r3ReworkHardening.sharedGateListenerContext = 'outside_main_loop'; },
  })), /resumed outside main loop/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { a.r3ReworkHardening.destroyCallbackCaught = 0; },
  })), /destroy callback exception was not reported/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { a.r3ReworkHardening.onDisposingCaught = 0; },
  })), /OnDisposing exception was not reported/i);
  for (const field of ['destroyCallbackSource', 'onDisposingSource']) {
    for (const value of [undefined, '', 'unrelated']) {
      assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
        mutateAsync: a => { a.r3ReworkHardening[field] = value; },
      })), /R3 wrong .* exception source/i);
    }
  }
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { a.r3ReworkHardening.freesBefore++; a.r3ReworkHardening.freesAfter++; },
  })), /free count changed between R2 and R3/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { a.r4MultiWaiterGate.nodeDispose.freesBefore++; a.r4MultiWaiterGate.nodeDispose.freesAfter++; },
  })), /free count changed between R3 and R4/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    hostVerify: { native_script_creates: 14, native_script_frees: 11 },
  })), /R4 managed and native free counts disagree/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { a.r3ReworkHardening.trackedFaultedOceReports = 0; },
  })), /Task\.FromException\(OCE\) fault was swallowed/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { a.r3ReworkHardening.brokenObserverCaptured = 0; },
  })), /throwing TrackTask observer error was not immediately captured/i);

  // R4 multi-waiter MainLoopGate regressions in WASM evidence
  for (const mode of ['release', 'cancel', 'preCanceledJoin', 'nodeDispose']) {
    assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
      mutateAsync: a => { a.r4MultiWaiterGate[mode].offPump = 1; },
    })), /resumed outside main-loop Pump safe point/i);
    assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
      mutateAsync: a => { a.r4MultiWaiterGate[mode].waiters = 1; },
    })), /requires >= 2 waiters/i);
    assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
      mutateAsync: a => {
        const record = a.r4MultiWaiterGate[mode];
        record.waiters++;
        record.finally++;
      },
    })), /outcomes do not cover all waiters/i);
  }
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { a.r4MultiWaiterGate.driverThreadId++; },
  })), /driver thread differs from calibration/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { a.r4MultiWaiterGate.nodeDispose.finallyDuringFree = 1; },
  })), /resumed synchronously during FreeScriptInstance/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { a.r4MultiWaiterGate.preCanceledJoin.noInlineBeforePump = false; },
  })), /resumed inline before Pump/i);
  assert.throws(() => verifyStage1015NormalRuntime(makeValidNormalRecord({
    mutateAsync: a => { delete a.r4MultiWaiterGate; },
  })), /missing r4MultiWaiterGate/i);
});

test('STAGE1-015 allocation benchmark verifier enforces single verified API, exact MB conversion, Godot banner segmentation, and zero-alloc gate', () => {
  const okZero = verifyStage1015AllocationBenchmark(makeValidBenchmarkRecord(0), 'net10-aot-strip-eh-js', 5, { maxSteadyTotalBytes: 0 });
  assert.equal(okZero.steadyStateManagedAllocation.totalBytes, 0);
  // Anchored to 'Godot Engine v4.6.2' at timestamp 1400 (NOT earlier page boot notice at 1100!)
  assert.equal(okZero.beforeEngineMs, 400);
  assert.equal(okZero.engineToFrameMs, 1100);

  const okNonZero = verifyStage1015AllocationBenchmark(makeValidBenchmarkRecord(i => (i % 2 === 0 ? 64 : 128)), 'net10-aot-strip-eh-js', 5);
  assert.equal(okNonZero.steadyStateManagedAllocation.totalBytes, 90 * 64 + 90 * 128);

  // R4 mutations
  assert.throws(() => verifyStage1015AllocationBenchmark(makeValidBenchmarkRecord(0, {
    calibration: { threadApiSupported: false, totalApiSupported: false },
  }), 'net10-aot-strip-eh-js', 5), /threadApiSupported/i);
  assert.throws(() => verifyStage1015AllocationBenchmark(makeValidBenchmarkRecord(0, {
    calibration: { api: 'GC.GetTotalAllocatedBytes(precise:true)' },
  }), 'net10-aot-strip-eh-js', 5), /Unsupported or mismatched allocation counter API/i);
  assert.throws(() => verifyStage1015AllocationBenchmark(makeValidBenchmarkRecord(0, {
    mutateRecord: r => { r.scriptBenchmark.samples[3].managed_allocated_mb = 0.0000009; },
  }), 'net10-aot-strip-eh-js', 5), /expected MB === 0/i);
  assert.throws(() => verifyStage1015AllocationBenchmark(makeValidBenchmarkRecord(0, {
    mutateRecord: r => { r.scriptBenchmark.summary.managed_allocated_bytes.mean = 1048576; r.scriptBenchmark.summary.managed_allocated_mb.mean = 1; },
  }), 'net10-aot-strip-eh-js', 5), /Reported mean bytes/i);
  assert.throws(() => verifyStage1015AllocationBenchmark(makeValidBenchmarkRecord(0, {
    mutateRecord: r => { delete r.scriptBenchmark.samples[20].managed_allocated_bytes; },
  }), 'net10-aot-strip-eh-js', 5), /missing or invalid managed_allocated_bytes/i);
  assert.throws(() => verifyStage1015AllocationBenchmark(makeValidBenchmarkRecord(0, { omitCalibration: true }), 'net10-aot-strip-eh-js', 5), /GODOTCSX_ALLOCATION_CALIBRATION/);
  assert.throws(() => verifyStage1015AllocationBenchmark(makeValidBenchmarkRecord(0, {
    calibration: { positiveControl64kThreadBytes: 0 },
  }), 'net10-aot-strip-eh-js', 5), /Positive 64k allocation control failed/i);
  assert.throws(() => verifyStage1015AllocationBenchmark(makeValidBenchmarkRecord(0, {
    calibration: { nullProbeThreadBytes: 32 },
  }), 'net10-aot-strip-eh-js', 5), /Null allocation probe allocated/i);
  assert.throws(() => verifyStage1015AllocationBenchmark(makeValidBenchmarkRecord(64), 'net10-aot-strip-eh-js', 5, { maxSteadyTotalBytes: 0 }), /allocation regressed/i);
});

test('STAGE1-015 fault-injection verifier requires exact 4 monotonic faults, single paired emit_signalp stack, cleared static ref, and rejects extra FAIL_* or errors', () => {
  const ok = verifyStage1015FaultInjection(makeValidFaultInjectionRecord(), { label: 'valid-fi' });
  assert.equal(ok.status, 'passed');
  assert.equal(ok.observedFaults.length, 4);

  const okWinPath = verifyStage1015FaultInjection(makeValidFaultInjectionRecord({
    mutateRecord: r => {
      for (const ev of r.events) {
        if (ev.values && String(ev.values[0]).includes('core/object/object.cpp')) {
          ev.values[0] = '   at: emit_signalp (core\\object\\object.cpp:1406)';
        }
      }
    },
  }), { label: 'valid-fi-win' });
  assert.equal(okWinPath.status, 'passed');

  // R4 mutations + R2 static ref check
  assert.throws(() => verifyStage1015FaultInjection(makeValidFaultInjectionRecord({
    mutateRecord: r => { r.events.push({ type: 'console', level: 'error', values: ['  at: emit_signalp (core/object/object.cpp:345)'] }); },
  })), /unexpected extra errors/i);
  assert.throws(() => verifyStage1015FaultInjection(makeValidFaultInjectionRecord({
    mutateRecord: r => { r.events.push({ type: 'console', level: 'log', values: ['GODOTCSX_GODOT_BINDINGS=FAIL_METHOD_BAD'] }); },
  })), /unexpected GODOTCSX_\*=FAIL/i);
  assert.throws(() => verifyStage1015FaultInjection(makeValidFaultInjectionRecord({
    mutateRecord: r => { r.events.push({ type: 'console', level: 'error', values: ['unrelated error'] }); },
  })), /unexpected extra errors/i);
  assert.throws(() => verifyStage1015FaultInjection(makeValidFaultInjectionRecord({
    mutateRecord: r => {
      for (const ev of r.events) {
        if (ev.values) ev.values = ev.values.map(s => String(s).replace(/BOUNDARY_FAULT seq=\d+/, 'BOUNDARY_FAULT seq=1'));
      }
    },
  })), /monotonic unique boundary fault sequence/i);
  assert.throws(() => verifyStage1015FaultInjection(makeValidFaultInjectionRecord({
    nativeResult: { static_probe_ref_cleared: false },
  })), /static LastCreatedProbeCollectible reference not cleared/i);
  assert.throws(() => verifyStage1015FaultInjection(makeValidFaultInjectionRecord({
    nativeResult: { healthy_post_fault_frames: 1 },
  })), /healthy sibling did not run >= 5/i);
  assert.throws(() => verifyStage1015FaultInjection(makeValidFaultInjectionRecord({
    fatalEvents: [{ type: 'unhandledrejection', detail: 'boom' }],
  })), /fatal JS\/WASM events/i);
});

test('STAGE1-015 R1, R2 & R3 managed regression on desktop .NET 10: queue congestion, same-frame cancel, disposal integrity, shared-gate pre-canceled join, destroy callback exceptions, faulted OCE, and broken observer', () => {
  const dotnetExe = path.join(REPO_ROOT, '.tools/dotnet-10/dotnet.exe');
  assert(fs.existsSync(dotnetExe), `Missing official .NET 10 SDK at ${dotnetExe}`);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-015-r1r2r3-probe-'));
  try {
    const genDir = path.join(tempDir, 'gen');
    fs.mkdirSync(genDir, { recursive: true });
    // Generate fresh GodotApi.g.cs via repo generator
    const apiGen = spawnSync(process.execPath, [
      path.join(REPO_ROOT, 'stage0/tools/generate-csharp-api-stubs.cjs'),
      '--api', path.join(REPO_ROOT, 'stage0/web/project/extension_api.json'),
      '--output', path.join(genDir, 'GodotApi.g.cs'),
    ], { encoding: 'utf8' });
    assert.equal(apiGen.status, 0, `generate-csharp-api-stubs failed: ${apiGen.stderr}`);

    // Minimal ScriptExports shim matching generated multi-script registry for managed-only probe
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

    const probeCs = `
#nullable enable
using System;
using System.IO;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using Godot;
using GodotCSX.Stage0;
using S = Godot.MainLoopScheduler;

static class R1R2R3Probe {
  sealed class CustomThrowingNode : Node2DScript {
    public int UserHookCalls;
    public CustomThrowingNode() : base(321) {}
    protected override void OnDisposing() {
      UserHookCalls++;
      throw new InvalidOperationException("user cleanup failed");
    }
  }

  static void Assert(bool cond, string msg) { if (!cond) throw new Exception("ASSERT_FAIL: " + msg); }

  static async Task ListenSharedGate(MainLoopGate gate, Action<string> onFinally) {
    try { await gate.WaitAsync(); }
    catch (OperationCanceledException) {}
    finally { onFinally(S.CurrentDispatchContext); }
  }

  [MethodImpl(MethodImplOptions.NoInlining)]
  static void TriggerBrokenObserver() {
    S.TrackTask(Task.FromException(new InvalidOperationException("REVIEW_ORIGINAL")), _ => throw new InvalidOperationException("REVIEW_OBSERVER"));
  }

  static void Main() {
    // Structural R2 checks: MarkDisposed is non-virtual, OnDisposedHandles removed, existing lifecycle virtuals preserved.
    var markMethod = typeof(NodeScript).GetMethod("MarkDisposed", BindingFlags.NonPublic | BindingFlags.Instance);
    Assert(markMethod != null && !markMethod.IsVirtual, "NodeScript.MarkDisposed must be non-virtual");
    Assert(typeof(NodeScript).GetMethod("OnDisposedHandles", BindingFlags.NonPublic | BindingFlags.Public | BindingFlags.Instance) == null, "OnDisposedHandles must be removed");
    foreach (var name in new[] { "_Init", "_Ready", "_Process", "_Notification" }) {
      var m = typeof(NodeScript).GetMethod(name, BindingFlags.Public | BindingFlags.Instance);
      Assert(m != null && m.IsVirtual, "Existing lifecycle method must remain virtual: " + name);
    }

    // R1-1: Same-frame earlier continuation cancels later due waiter
    {
      using var a = new CancellationTokenSource();
      var first = S.WaitFramesAsync(1);
      var second = S.WaitFramesAsync(1, a.Token);
      bool pendingAtCancel = false;
      int secondSuccess = 0, secondCanceled = 0, secondFinally = 0;
      string secondCtx = "";
      async Task ObserveSecond() {
        try { await second; secondSuccess++; }
        catch (OperationCanceledException) { secondCanceled++; secondCtx = S.CurrentDispatchContext; }
        finally { secondFinally++; }
      }
      var obs = ObserveSecond();
      first.GetAwaiter().OnCompleted(() => { pendingAtCancel = !second.IsCompleted; a.Cancel(); });
      S.Pump(1);
      Assert(pendingAtCancel, "R1-1 second must still be pending when first continuation cancels");
      Assert(second.Status == TaskStatus.Canceled, "R1-1 second outcome must be Canceled, got " + second.Status);
      Assert(secondSuccess == 0 && secondCanceled == 1 && secondFinally == 1, "R1-1 wrong branch counts");
      Assert(secondCtx == "godot_main_loop_pump", "R1-1 wrong dispatch context: " + secondCtx);
      Assert(obs.IsCompletedSuccessfully && S.ActiveCtsRegistrations == 0 && S.PendingFrameWaiters == 0, "R1-1 leaked state");
    }

    // R1-2: >128 normal callbacks queued BEFORE cancelBeforePump (without raising 128 cap)
    {
      using var b = new CancellationTokenSource();
      var delayed = S.WaitFramesAsync(1, b.Token);
      int ran = 0, success = 0, canceled = 0, fin = 0;
      string ctx = "";
      async Task ObserveDelayed() {
        try { await delayed; success++; }
        catch (OperationCanceledException) { canceled++; ctx = S.CurrentDispatchContext; }
        finally { fin++; }
      }
      var obs = ObserveDelayed();
      for (int i = 0; i < 135; i++) S.PostToMainLoop(() => ran++);
      b.Cancel();
      S.Pump(2);
      Assert(delayed.Status == TaskStatus.Canceled, "R1-2 delayed must be Canceled under >128 congestion, got " + delayed.Status);
      Assert(success == 0 && canceled == 1 && fin == 1 && ctx == "godot_main_loop_pump", "R1-2 wrong branch/ctx");
      Assert(ran == 135 && S.PendingMainLoopCallbacks == 0, "R1-2 follow-up drain expected 135 callbacks ran, got " + ran);
      Assert(obs.IsCompletedSuccessfully && S.ActiveCtsRegistrations == 0 && S.PendingFrameWaiters == 0 && S.PendingCancellations == 0, "R1-2 leaked state");
    }

    // R1-2b: >260 callbacks verifies throttling cap is still preserved (not solved by removing cap)
    {
      using var b2 = new CancellationTokenSource();
      var delayed2 = S.WaitFramesAsync(1, b2.Token);
      int ran2 = 0;
      for (int i = 0; i < 300; i++) S.PostToMainLoop(() => ran2++);
      b2.Cancel();
      S.Pump(3);
      Assert(delayed2.Status == TaskStatus.Canceled, "R1-2b must cancel even under 300 callbacks");
      Assert(ran2 == 256 && S.PendingMainLoopCallbacks == 44, "R1-2b expected throttling cap 256 (44 remaining), got ran=" + ran2 + " rem=" + S.PendingMainLoopCallbacks);
      S.Pump(4);
      Assert(ran2 == 300 && S.PendingMainLoopCallbacks == 0, "R1-2b remaining callbacks must drain on next tick");
    }

    // R1 control: empty queue cancel + late cancel after normal completion
    {
      using var c = new CancellationTokenSource();
      var normal = S.WaitFramesAsync(1, c.Token);
      c.Cancel();
      S.Pump(5);
      Assert(normal.Status == TaskStatus.Canceled && S.PendingMainLoopCallbacks == 0 && S.ActiveCtsRegistrations == 0, "R1 empty control failed");

      using var late = new CancellationTokenSource();
      var okTask = S.WaitFramesAsync(1, late.Token);
      S.Pump(6);
      Assert(okTask.Status == TaskStatus.RanToCompletion, "R1 normal completion control failed");
      late.Cancel();
      S.Pump(7);
      Assert(okTask.Status == TaskStatus.RanToCompletion && S.ActiveCtsRegistrations == 0, "R1 late cancel must stay RanToCompletion");
    }

    // R1-3 + R2: freeBeforePump under 135 callbacks + static reference cleared + throwing OnDisposing through real FreeScriptInstance
    unsafe {
      delegate* unmanaged[Cdecl]<int, nint, nint> create = &Stage0Exports.CreateScriptInstance;
      delegate* unmanaged[Cdecl]<int, int> control = &Stage0Exports.ControlStage15FaultProbe;
      delegate* unmanaged[Cdecl]<nint, int, double, byte> call = &Stage0Exports.CallScriptInstance;
      delegate* unmanaged[Cdecl]<nint, void> release = &Stage0Exports.FreeScriptInstance;

      nint h = create(0, 123);
      control(3);
      Assert(call(h, 0, 0) == 1, "fixture init failed");
      control(0);
      var instance = (CollectibleNode)GCHandle.FromIntPtr(h).Target!;
      instance.ThrowOnDispose = true;
      var token = instance.DestroyCancellationToken;
      var awaited = S.WaitFramesAsync(1, token);
      int freesBefore = Stage0Exports.TotalScriptFreeCount;
      for (int i = 0; i < 135; i++) S.PostToMainLoop(() => {});

      var prevErr = Console.Error;
      var errBuf = new StringWriter();
      Console.SetError(errBuf);
      try {
        release(h);
      } finally {
        Console.SetError(prevErr);
      }
      S.Pump(8);
      var wrapper2d = (Node2D)typeof(Node2DScript).GetField("_node2D", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(instance)!;
      var wrapperBase = (Node)typeof(NodeScript).GetField("_node", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(instance)!;
      Assert(token.IsCancellationRequested, "R1-3/R2 destroy token must be canceled");
      Assert(awaited.Status == TaskStatus.Canceled, "R1-3 awaited task must be Canceled, got " + awaited.Status);
      Assert(instance.IsDisposed && instance.NativeOwnerAddress == 0 && instance.ManagedGcHandle == 0, "R2 disposed flags/handles not cleared");
      Assert(!wrapper2d.Handle.IsValid && !wrapperBase.Handle.IsValid, "R2 wrapper handles must be invalid");
      Assert(Stage0Exports.ActiveScriptInstanceCount == 0 && Stage0Exports.ActiveGcHandleCount == 0, "R2 active instance/GCHandle leak");
      Assert(Stage0Exports.TotalScriptFreeCount == freesBefore + 1, "R2 TotalScriptFreeCount not incremented");
      Assert(Stage0Exports.LastCreatedProbeCollectible == null && control(16) == 0, "R2 static LastCreatedProbeCollectible reference leaked");
      Assert(errBuf.ToString().Contains("GODOTCSX_SCRIPT_DISPOSE=FAIL"), "R2 throwing OnDisposing must be reported on boundary stderr");
      Assert(S.ActiveCtsRegistrations == 0 && S.PendingFrameWaiters == 0 && S.PendingCancellations == 0, "R1-3 scheduler state leaked");

      // R3-1: Shared MainLoopGate pre-canceled join must NOT wake already-suspended waiter synchronously before Pump
      {
        var shared = S.CreateGate();
        var existing = shared.WaitAsync();
        string sharedCtx = "not_resumed";
        existing.GetAwaiter().OnCompleted(() => sharedCtx = S.CurrentDispatchContext);
        var late = shared.WaitAsync(new CancellationToken(true));
        Assert(existing.Status == TaskStatus.WaitingForActivation && late.Status == TaskStatus.WaitingForActivation,
          "R3-1 preCanceledJoin must stay WaitingForActivation before Pump, got prev=" + existing.Status + " late=" + late.Status);
        Assert(sharedCtx == "not_resumed", "R3-1 preCanceledJoin woke waiter synchronously before Pump: " + sharedCtx);
        S.Pump(9);
        Assert(existing.Status == TaskStatus.Canceled && late.Status == TaskStatus.Canceled, "R3-1 both waiters must settle Canceled in Pump");
        Assert(sharedCtx == "godot_main_loop_pump" && S.PendingGateWaiters == 0 && S.ActiveCtsRegistrations == 0, "R3-1 wrong ctx or leaked gates");

        // Independent solo pre-canceled gate completes immediately without artificial delay
        var solo = S.CreateGate();
        var soloTask = solo.WaitAsync(new CancellationToken(true));
        Assert(soloTask.IsCanceled && S.PendingGateWaiters == 0, "R3-1 independent solo pre-canceled gate must complete immediately");

        // Normal gate release + late cancel no-op
        using var normCts = new CancellationTokenSource();
        var normGate = S.CreateGate();
        var normTask = normGate.WaitAsync(normCts.Token);
        normGate.ReleaseNextFrame(77);
        S.Pump(10);
        Assert(normTask.IsCompletedSuccessfully && normTask.Result == 77, "R3-1 normal gate release failed");
        normCts.Cancel();
        S.Pump(11);
        Assert(normTask.IsCompletedSuccessfully && S.PendingGateWaiters == 0 && S.ActiveCtsRegistrations == 0, "R3-1 late cancel altered settled gate");

        // Cancel vs ReleaseNextFrame race -> single settlement Canceled in Pump
        using var raceCts = new CancellationTokenSource();
        var raceGate = S.CreateGate();
        var raceTask = raceGate.WaitAsync(raceCts.Token);
        string raceCtx = "not_resumed";
        raceTask.GetAwaiter().OnCompleted(() => raceCtx = S.CurrentDispatchContext);
        raceGate.ReleaseNextFrame(88);
        raceCts.Cancel();
        Assert(raceTask.Status == TaskStatus.WaitingForActivation && raceCtx == "not_resumed", "R3-1 gate race woke before Pump");
        S.Pump(12);
        Assert(raceTask.Status == TaskStatus.Canceled && raceCtx == "godot_main_loop_pump" && S.PendingGateWaiters == 0 && S.ActiveCtsRegistrations == 0, "R3-1 gate race failed");
      }

      // R3-2: Real FreeScriptInstance with shared gate + throwing DestroyCancellationToken callback + sibling callback + throwing OnDisposing
      {
        nint h2 = create(0, 124);
        control(3);
        Assert(call(h2, 0, 0) == 1, "R3-2 fixture init 2 failed");
        control(0);
        var obj2 = (CollectibleNode)GCHandle.FromIntPtr(h2).Target!;
        obj2.ThrowOnDispose = true;
        var insideFree = S.CreateGate();
        bool freeing = false, resumedDuringFree = false;
        string context = "not_resumed";
        var listener = ListenSharedGate(insideFree, c => { context = c; resumedDuringFree = freeing; });
        bool siblingRan = false, destroyCbThrown = false;
        obj2.DestroyCancellationToken.Register(() => { _ = insideFree.WaitAsync(obj2.DestroyCancellationToken); });
        obj2.DestroyCancellationToken.Register(() => { siblingRan = true; });
        obj2.DestroyCancellationToken.Register(() => { destroyCbThrown = true; throw new InvalidOperationException("REVIEW_DESTROY_CALLBACK"); });

        int obsDestroyCb = 0, obsOnDisposing = 0, obsTotal = 0;
        Stage0Exports.DisposeBoundaryObserver = (_, ex) => {
          obsTotal++;
          if (ex is InvalidOperationException && ex.Message == "REVIEW_DESTROY_CALLBACK") obsDestroyCb++;
          if (ex is InvalidOperationException && ex.Message == "stage15-r2-dispose-throw") obsOnDisposing++;
        };
        freeing = true;
        release(h2);
        freeing = false;
        Stage0Exports.DisposeBoundaryObserver = null;

        Assert(destroyCbThrown && siblingRan, "R3-2 destroy callback and sibling must both execute");
        Assert(obsTotal == 2 && obsDestroyCb == 1 && obsOnDisposing == 1,
          "R3-2 both destroy callback and OnDisposing exceptions must be independently observed, got total=" + obsTotal + " cb=" + obsDestroyCb + " disp=" + obsOnDisposing);
        Assert(!resumedDuringFree && context == "not_resumed", "R3-2 shared gate listener resumed during FreeScriptInstance!");
        Assert(obj2.IsDisposed && obj2.NativeOwnerAddress == 0 && Stage0Exports.ActiveScriptInstanceCount == 0 && Stage0Exports.ActiveGcHandleCount == 0,
          "R3-2 disposal/GCHandle cleanup incomplete");
        S.Pump(13);
        Assert(!resumedDuringFree && context == "godot_main_loop_pump" && listener.Status == TaskStatus.RanToCompletion && S.PendingGateWaiters == 0,
          "R3-2 shared gate listener must resume in godot_main_loop_pump, got ctx=" + context + " status=" + listener.Status);

        // Also verify default stderr reporting when DisposeBoundaryObserver == null
        nint h3 = create(0, 125);
        control(3);
        Assert(call(h3, 0, 0) == 1, "R3-2 fixture init 3 failed");
        control(0);
        var obj3 = (CollectibleNode)GCHandle.FromIntPtr(h3).Target!;
        obj3.ThrowOnDispose = true;
        obj3.DestroyCancellationToken.Register(() => throw new InvalidOperationException("REVIEW_DESTROY_STDERR"));
        var errBuf2 = new StringWriter();
        Console.SetError(errBuf2);
        try { release(h3); } finally { Console.SetError(prevErr); }
        string stderrText = errBuf2.ToString();
        Assert(stderrText.Contains("phase=destroy_cancel") && stderrText.Contains("REVIEW_DESTROY_STDERR"), "R3-2 missing destroy_cancel stderr log: " + stderrText);
        Assert(stderrText.Contains("phase=on_disposing") && stderrText.Contains("stage15-r2-dispose-throw"), "R3-2 missing on_disposing stderr log: " + stderrText);
        Assert(obj3.IsDisposed && Stage0Exports.ActiveScriptInstanceCount == 0 && Stage0Exports.ActiveGcHandleCount == 0, "R3-2 stderr path leaked handles");
      }
    }

    // R2 direct CustomThrowingNode.MarkDisposed cannot throw or leave wrappers valid
    {
      var custom = new CustomThrowingNode();
      var token = custom.DestroyCancellationToken;
      Exception? cbErr = custom.MarkDisposed();
      var w2d = (Node2D)typeof(Node2DScript).GetField("_node2D", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(custom)!;
      var wBase = (Node)typeof(NodeScript).GetField("_node", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(custom)!;
      Assert(cbErr == null && custom.IsDisposed && token.IsCancellationRequested && !w2d.Handle.IsValid && !wBase.Handle.IsValid && custom.UserHookCalls == 0,
        "R2 MarkDisposed must invalidate handles and cancel token without invoking user override");
    }

    // R3-3: TrackTask terminal state classification (FromCanceled vs FromException(IOE) vs FromException(OCE))
    {
      int faults = 0;
      Action<Exception> observe = _ => faults++;
      S.TrackTask(Task.FromCanceled(new CancellationToken(true)), observe);
      int onCancel = faults;
      S.TrackTask(Task.FromException(new InvalidOperationException("REVIEW_FAULT")), observe);
      int onOrdinary = faults - onCancel;
      var faultOce = Task.FromException(new OperationCanceledException("REVIEW_FAULTED_OCE"));
      S.TrackTask(faultOce, observe);
      int onOce = faults - onCancel - onOrdinary;
      Assert(onCancel == 0 && onOrdinary == 1 && faultOce.Status == TaskStatus.Faulted && onOce == 1 && S.PendingTrackedTasks == 0,
        "R3-3 TrackTask classification mismatch: cancel=" + onCancel + " ord=" + onOrdinary + " oce=" + onOce + " tracked=" + S.PendingTrackedTasks);
    }

    // R3-4: TrackTask with throwing onFault (BrokenObserver) — isolated desktop process ONLY (GC.Collect never in runtime/benchmark)
    {
      int beforeUnobserved = S.UnobservedTaskExceptionCount;
      var prevErr2 = Console.Error;
      var capture = new StringWriter();
      Console.SetError(capture);
      TriggerBrokenObserver();
      bool loggedImmediately = capture.ToString().Contains("REVIEW_OBSERVER") && capture.ToString().Contains("REVIEW_ORIGINAL");
      GC.Collect();
      GC.WaitForPendingFinalizers();
      Console.SetError(prevErr2);
      int unobservedDelta = S.UnobservedTaskExceptionCount - beforeUnobserved;
      Assert(loggedImmediately, "R3-4 broken observer must be reported immediately before GC, got: " + capture.ToString());
      Assert(unobservedDelta == 0 && S.PendingTrackedTasks == 0,
        "R3-4 broken observer leaked unobserved task exception: delta=" + unobservedDelta + " pending=" + S.PendingTrackedTasks);
    }

    // R1-4: 1,100-waiter cancellation stress (re-entrancy guard & zero leaks)
    {
      using var many = new CancellationTokenSource();
      var all = new Task<long>[1100];
      for (int i = 0; i < all.Length; i++) all[i] = S.WaitFramesAsync(1, many.Token);
      many.Cancel();
      S.Pump(14);
      S.Pump(15);
      Assert(Array.FindAll(all, v => v.IsCanceled).Length == 1100, "R1-4 stress not all 1100 canceled");
      Assert(S.ActiveCtsRegistrations == 0 && S.PendingCancellations == 0 && S.PendingFrameWaiters == 0, "R1-4 stress leaked scheduler state");
    }

    // R4-1: Multi-waiter MainLoopGate (n=1, n=2, n=4) across normal release, active cancel, and pre-canceled join
    // Independent inCall boolean & driverThreadId check: EVERY listener must resume synchronously inside Pump on driver thread!
    {
      int driverId = Environment.CurrentManagedThreadId;
      long nextFrame = 16;
      foreach (int n in new[] { 1, 2, 4 }) {
        foreach (string mode in new[] { "release", "cancel", "join" }) {
          var gate = S.CreateGate();
          using var cts = new CancellationTokenSource();
          bool inCall = false;
          int off = 0, succ = 0, canc = 0, fin = 0, sum = 0;
          async Task ListenMulti(int idx) {
            try {
              int v = await gate.WaitAsync(cts.Token);
              Interlocked.Increment(ref succ);
              Interlocked.Add(ref sum, v);
            } catch (OperationCanceledException) {
              Interlocked.Increment(ref canc);
            } finally {
              int tid = Environment.CurrentManagedThreadId;
              bool inside = Volatile.Read(ref inCall);
              bool pump = S.IsInMainLoopPump;
              if (tid != driverId || !inside || !pump) Interlocked.Increment(ref off);
              Interlocked.Increment(ref fin);
            }
          }
          var listeners = new Task[n];
          for (int i = 0; i < n; i++) listeners[i] = ListenMulti(i);
          if (mode == "release") gate.ReleaseNextFrame(55);
          else if (mode == "cancel") cts.Cancel();
          else _ = gate.WaitAsync(new CancellationToken(true));
          Assert(fin == 0, "R4-1 inline resume before Pump for " + mode + " n=" + n);
          Volatile.Write(ref inCall, true);
          S.Pump(nextFrame++);
          Volatile.Write(ref inCall, false);
          Assert(fin == n && off == 0, "R4-1 off-pump or incomplete resume for " + mode + " n=" + n + " fin=" + fin + " off=" + off);
          for (int i = 0; i < n; i++) Assert(listeners[i].IsCompletedSuccessfully, "R4-1 listener task not completed inside Pump");
          if (mode == "release") {
            Assert(succ == n && canc == 0 && sum == 55 * n, "R4-1 release counts/sum mismatch");
            cts.Cancel(); // late cancel after release must stay no-op
            S.Pump(nextFrame++);
          } else {
            Assert(succ == 0 && canc == n, "R4-1 cancel/join counts mismatch");
          }
          Assert(S.PendingGateWaiters == 0 && S.ActiveCtsRegistrations == 0 && S.PendingCancellations == 0 && S.PendingMainLoopCallbacks == 0,
            "R4-1 leaked scheduler state after " + mode + " n=" + n);
        }
      }
    }

    // R4-2: 8-waiter real FreeScriptInstance release + ReleaseNextFrame race + throwing callbacks + throwing observer
    {
      int driverId = Environment.CurrentManagedThreadId;
      nint h4;
      unsafe {
        delegate* unmanaged[Cdecl]<int, nint, nint> create = &Stage0Exports.CreateScriptInstance;
        delegate* unmanaged[Cdecl]<int, int> control = &Stage0Exports.ControlStage15FaultProbe;
        delegate* unmanaged[Cdecl]<nint, int, double, byte> call = &Stage0Exports.CallScriptInstance;
        h4 = create(0, 126);
        control(3);
        Assert(call(h4, 0, 0) == 1, "R4-2 fixture init failed");
        control(0);
      }
      var inst4 = (CollectibleNode)GCHandle.FromIntPtr(h4).Target!;
      inst4.ThrowOnDispose = true;
      var tok4 = inst4.DestroyCancellationToken;
      var gate4 = S.CreateGate();
      bool inCall4 = false;
      int succ4 = 0, canc4 = 0, fin4 = 0, off4 = 0;
      async Task ListenFree8(CancellationToken ct) {
        try { await gate4.WaitAsync(ct); Interlocked.Increment(ref succ4); }
        catch (OperationCanceledException) { Interlocked.Increment(ref canc4); }
        finally {
          if (Stage0Exports.IsFreeingScriptInstance || !Volatile.Read(ref inCall4) || !S.IsInMainLoopPump || Environment.CurrentManagedThreadId != driverId) {
            Interlocked.Increment(ref off4);
          }
          Interlocked.Increment(ref fin4);
        }
      }
      var waits8 = new Task[8];
      for (int i = 0; i < 8; i++) waits8[i] = ListenFree8(i % 2 == 0 ? tok4 : default);
      gate4.ReleaseNextFrame(27);
      int sib4 = 0, caught4 = 0;
      tok4.Register(() => { sib4++; _ = gate4.WaitAsync(inst4.DestroyCancellationToken); });
      tok4.Register(() => throw new InvalidOperationException("R4_MULTI_A"));
      tok4.Register(() => throw new ArgumentException("R4_MULTI_B"));
      var errBuf4 = new StringWriter();
      var prevErr4 = Console.Error;
      Console.SetError(errBuf4);
      Stage0Exports.DisposeBoundaryObserver = (_, _) => { caught4++; throw new InvalidOperationException("R4_BAD_OBSERVER"); };
      try {
        unsafe {
          delegate* unmanaged[Cdecl]<nint, void> release = &Stage0Exports.FreeScriptInstance;
          release(h4);
        }
      } finally { Stage0Exports.DisposeBoundaryObserver = null; Console.SetError(prevErr4); }
      string log4 = errBuf4.ToString();
      Assert(caught4 == 3 && sib4 == 1 && log4.Contains("R4_MULTI_A") && log4.Contains("R4_MULTI_B") && log4.Contains("stage15-r2-dispose-throw") && log4.Contains("R4_BAD_OBSERVER"),
        "R4-2 multi-exception + broken observer reporting failed");
      Assert(fin4 == 0 && inst4.IsDisposed && Stage0Exports.ActiveScriptInstanceCount == 0 && Stage0Exports.ActiveGcHandleCount == 0 && !Stage0Exports.IsFreeingScriptInstance,
        "R4-2 inline resume during free or leaked handle");
      Volatile.Write(ref inCall4, true);
      S.Pump(50);
      S.Pump(51);
      Volatile.Write(ref inCall4, false);
      Assert(fin4 == 8 && canc4 == 8 && succ4 == 0 && off4 == 0,
        "R4-2 8-waiter free resume failed: fin=" + fin4 + " canc=" + canc4 + " succ=" + succ4 + " off=" + off4);
      for (int i = 0; i < 8; i++) Assert(waits8[i].IsCompletedSuccessfully, "R4-2 waiter task not completed inside Pump");
      Assert(S.PendingGateWaiters == 0 && S.PendingCancellations == 0 && S.ActiveCtsRegistrations == 0 && S.PendingMainLoopCallbacks == 0,
        "R4-2 leaked scheduler state");
    }

    Console.WriteLine("R1_R2_R3_R4_MANAGED_PROBE=PASS");
  }
}
`;
    fs.writeFileSync(path.join(tempDir, 'R1R2R3Probe.cs'), probeCs, 'utf8');
    const sdkRoot = path.join(REPO_ROOT, '.tools/dotnet-10');
    const refDir = path.join(sdkRoot, 'packs/Microsoft.NETCore.App.Ref/10.0.0/ref/net10.0');
    const cscDll = path.join(sdkRoot, 'sdk/10.0.100/Roslyn/bincore/csc.dll');
    const refs = fs.readdirSync(refDir).filter(f => f.endsWith('.dll')).map(f => `-r:${path.join(refDir, f)}`);
    const outDll = path.join(tempDir, 'R1R2R3Probe.dll');
    const sources = [
      path.join(tempDir, 'R1R2R3Probe.cs'),
      path.join(REPO_ROOT, 'stage0/web/managed/ScriptInstance.cs'),
      path.join(REPO_ROOT, 'stage0/web/managed/Program.cs'),
      path.join(REPO_ROOT, 'stage0/web/managed/CollectibleNode.cs'),
      path.join(REPO_ROOT, 'stage0/web/managed/MyCSharpNode.cs'),
      path.join(REPO_ROOT, 'stage0/web/managed/HudPanelNode.cs'),
      path.join(REPO_ROOT, 'stage0/web/managed/GameStateNode.cs'),
      path.join(genDir, 'GodotApi.g.cs'),
      path.join(genDir, 'ScriptExports.g.cs'),
    ];
    const probeEnv = {
      ...process.env,
      DOTNET_ROOT: sdkRoot,
      DOTNET_CLI_HOME: tempDir,
      DOTNET_CLI_TELEMETRY_OPTOUT: '1',
      DOTNET_SKIP_FIRST_TIME_EXPERIENCE: '1',
      DOTNET_NOLOGO: '1',
      DOTNET_MULTILEVEL_LOOKUP: '0',
    };
    const compileRes = spawnSync(dotnetExe, [
      'exec', cscDll, '-nologo', '-target:exe', '-unsafe', '-nullable:enable',
      '-define:STAGE0_AOT_STRIP', '-optimize+', '-main:R1R2R3Probe', `-out:${outDll}`,
      ...refs, ...sources,
    ], { encoding: 'utf8', env: probeEnv, timeout: 60000 });
    assert.equal(compileRes.status, 0, `R1R2R3Probe csc compile failed:\n${compileRes.stdout}\n${compileRes.stderr}`);

    fs.writeFileSync(
      path.join(tempDir, 'R1R2R3Probe.runtimeconfig.json'),
      JSON.stringify({ runtimeOptions: { tfm: 'net10.0', framework: { name: 'Microsoft.NETCore.App', version: '10.0.0' } } }),
      'utf8'
    );
    const runRes = spawnSync(dotnetExe, ['exec', outDll], { encoding: 'utf8', env: probeEnv, timeout: 60000 });
    assert.equal(runRes.status, 0, `R1R2R3Probe failed (exit ${runRes.status}):\nSTDOUT:\n${runRes.stdout}\nSTDERR:\n${runRes.stderr}`);
    assert(runRes.stdout.includes('R1_R2_R3_R4_MANAGED_PROBE=PASS'), `Missing R1_R2_R3_R4_MANAGED_PROBE=PASS:\n${runRes.stdout}`);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('STAGE1-015 R3 output protection rejects completed same-work-order deliveries, reruns, and subdirectories BEFORE writing while allowing fresh dirs, auto-next rerun, and unfinished resume', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-015-r3-guard-'));
  try {
    const psScript = path.join(tempRoot, 'test-guard.ps1');
    fs.writeFileSync(psScript, `
param([Parameter(Mandatory)][string]$TempRoot, [Parameter(Mandatory)][string]$RunnerPath)
$ErrorActionPreference = 'Stop'
$node = (Get-Command node).Source
$ast = [Management.Automation.Language.Parser]::ParseFile($RunnerPath, [ref]$null, [ref]$null)
foreach ($name in 'Get-CanonicalPath','Test-PathWithinOrEqual','Get-Stage1015ProtectedDirs','Get-NextRerunDir','Assert-SafeStage1015OutputDir') {
  $f = $ast.Find({ param($i) $i -is [Management.Automation.Language.FunctionDefinitionAst] -and $i.Name -eq $name }, $true)
  if (-not $f) { throw "Missing function $name" }
  . ([scriptblock]::Create($f.Extent.Text))
}
$repo = Join-Path $TempRoot 'mock-repo'
$stage1Root = Join-Path $repo '.generated-checks/work-orders/stage1'
$out = Join-Path $stage1Root 'stage1-015'
New-Item -ItemType Directory -Path (Join-Path $stage1Root 'stage1-014/implementation-01') -Force | Out-Null
foreach ($d in @('implementation-01','rerun-01','rerun-02','review-01')) {
  New-Item -ItemType Directory -Path "$out/$d" -Force | Out-Null
  '{"workOrder":"STAGE1-015","status":"passed"}' | Set-Content "$out/$d/acceptance.json"
}
# Unfinished build directory (NO acceptance.json yet) must still allow -ResumeBuild!
New-Item -ItemType Directory -Path "$out/implementation-02/build" -Force | Out-Null

$protected = Get-Stage1015ProtectedDirs -CanonRepo (Get-CanonicalPath $repo)
$cases = @(
  @{ rel = 'stage1-015/implementation-01'; exp = $false },
  @{ rel = 'stage1-015/rerun-01'; exp = $false },
  @{ rel = 'stage1-015/rerun-02'; exp = $false },
  @{ rel = 'stage1-015/review-01'; exp = $false },
  @{ rel = 'stage1-015/implementation-01/child'; exp = $false },
  @{ rel = 'stage1-015/rerun-01/child/nested'; exp = $false },
  @{ rel = 'stage1-015/review-01/child'; exp = $false },
  @{ rel = 'stage1-014/implementation-01'; exp = $false },
  @{ rel = 'stage1-015/rerun-03'; exp = $true },
  @{ rel = 'stage1-015/implementation-02'; exp = $true }
)
$results = foreach ($c in $cases) {
  $allowed = $true
  try { Assert-SafeStage1015OutputDir -CandidateOutRoot (Join-Path $stage1Root $c.rel) -RepoRoot $repo -ProtectedSnapshot $protected }
  catch { $allowed = $false }
  [ordered]@{ rel = $c.rel; allowed = $allowed; expected = $c.exp }
}
$nextRerun = Split-Path -Leaf (Get-NextRerunDir -WorkOrderDir $out)
[ordered]@{ results = @($results); nextRerun = $nextRerun } | ConvertTo-Json -Depth 4
`, 'utf8');

    const psRes = spawnSync('pwsh', ['-NoProfile', '-File', psScript, '-TempRoot', tempRoot, '-RunnerPath', path.join(__dirname, 'run-stage1-015.ps1')], { encoding: 'utf8' });
    assert.equal(psRes.status, 0, `Guard check script failed:\n${psRes.stderr}\n${psRes.stdout}`);
    const parsed = JSON.parse(psRes.stdout);
    for (const item of parsed.results) {
      assert.equal(item.allowed, item.expected, `Guard mismatch for ${item.rel}: got allowed=${item.allowed}, expected=${item.expected}`);
    }
    assert.equal(parsed.nextRerun, 'rerun-03', `Expected auto-selected next rerun dir 'rerun-03', got '${parsed.nextRerun}'`);

    // Downstream packager protection: must refuse packaging/deleting inside completed STAGE1-015 dir or child!
    const completedDir = path.join(tempRoot, 'mock-repo/.generated-checks/work-orders/stage1/stage1-015/implementation-01');
    const pkgSentinel = path.join(completedDir, 'acceptance-package');
    fs.mkdirSync(pkgSentinel, { recursive: true });
    fs.writeFileSync(path.join(pkgSentinel, 'sentinel.txt'), 'keep', 'utf8');
    assert.throws(
      () => buildWeChatMiniGamePackage(tempRoot, pkgSentinel, { noBuildManifest: true }),
      /completed delivery directory containing acceptance\.json/i
    );
    assert.equal(fs.readFileSync(path.join(pkgSentinel, 'sentinel.txt'), 'utf8'), 'keep', 'Sentinel file must remain untouched');

    const prevSnap = process.env.GODOTCSX_PROTECTED_DIRS_SNAPSHOT;
    try {
      process.env.GODOTCSX_PROTECTED_DIRS_SNAPSHOT = JSON.stringify([completedDir]);
      assert.throws(
        () => buildWeChatMiniGamePackage(tempRoot, path.join(completedDir, 'child-pkg'), { noBuildManifest: true }),
        /protected directory/i
      );
    } finally {
      if (prevSnap === undefined) delete process.env.GODOTCSX_PROTECTED_DIRS_SNAPSHOT;
      else process.env.GODOTCSX_PROTECTED_DIRS_SNAPSHOT = prevSnap;
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('SCsub routes Mono glue objects to isolated build directory instead of writing next to SDK sources', () => {
  const scsub = fs.readFileSync(path.join(REPO_ROOT, 'stage0/web/godotcsx_web_static/SCsub'), 'utf8');
  assert(scsub.includes('mono-glue-obj'), 'SCsub must place Mono glue .o files in mono-glue-obj');
  assert(scsub.includes('env_module.Object(target=target_obj, source=source_path)'), 'SCsub must pass explicit isolated target_obj');
});

test('run-stage1-015.ps1 enforces read-only archive protection, no preview QR, dual-clock tests, alternating A/B, and README documentation', () => {
  const runnerPath = path.join(REPO_ROOT, 'stage0/web/editor/run-stage1-015.ps1');
  const runner = fs.readFileSync(runnerPath, 'utf8');
  for (const archived of ['stage1-007', 'stage1-008', 'stage1-009', 'stage1-010', 'stage1-011', 'stage1-012', 'stage1-013', 'stage1-014']) {
    assert(runner.includes(`"${archived}"`), `run-stage1-015.ps1 must protect ${archived}`);
  }
  assert(!/generate-wechat-preview-qr\.cjs/i.test(runner), 'run-stage1-015.ps1 must never invoke preview QR generation');
  assert(runner.includes('test-clock-plus30d.cjs'), 'run-stage1-015.ps1 must run +30d clock unit tests');
  assert(runner.includes('--fault-injection'), 'run-stage1-015.ps1 must run isolated fault-injection checks');
  assert(runner.includes('--require-stage1-015'), 'run-stage1-015.ps1 must verify Stage 1-015 markers across Worker and DevTools');
  assert(runner.includes('ab-vs-014'), 'run-stage1-015.ps1 must run alternating A/B performance comparison vs STAGE1-014');

  const readme = fs.readFileSync(path.join(REPO_ROOT, 'stage0/minigame/README.md'), 'utf8');
  assert(readme.includes('run-stage1-015.ps1'), 'README.md must document run-stage1-015.ps1');
});
