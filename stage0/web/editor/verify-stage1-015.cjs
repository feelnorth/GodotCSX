'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { BYTES_PER_MB, bytesToMB, summarizeDistribution, verifyScriptBenchmarkRecord } = require('./verify-script-benchmark.cjs');

const bytesToMB6 = bytes => Number((bytes / BYTES_PER_MB).toFixed(6));

function extractStructuredEvents(input) {
  let parsed = input;
  if (typeof input === 'string') {
    const raw = fs.readFileSync(input, 'utf8').replace(/^\uFEFF/, '');
    if (input.endsWith('.json')) {
      parsed = JSON.parse(raw);
    } else {
      return {
        lines: raw.split(/\r?\n/),
        errorEvents: [],
        fatalEvents: [],
        rawRecord: null,
      };
    }
  }
  if (Array.isArray(parsed)) {
    return {
      lines: parsed.map(String),
      errorEvents: [],
      fatalEvents: [],
      rawRecord: null,
    };
  }
  assert(parsed && typeof parsed === 'object', 'Expected structured log record object, array, or file path');
  const lines = [];
  const errorEvents = [];
  const fatalEvents = Array.isArray(parsed.fatalEvents) ? [...parsed.fatalEvents] : [];

  const evList = Array.isArray(parsed.events) ? parsed.events : (Array.isArray(parsed.records) ? parsed.records : null);
  if (evList) {
    for (const ev of evList) {
      if (!ev) continue;
      if (ev.type === 'exception' || ev.type === 'evaluationException' || ev.type === 'error' || ev.type === 'unhandledrejection') {
        fatalEvents.push(ev);
        continue;
      }
      const level = String(ev.level || '').toLowerCase();
      if (ev.type === 'console' && Array.isArray(ev.values)) {
        for (const v of ev.values) {
          const text = String(v);
          lines.push(text);
          if (level === 'error' || level === 'warning' || level === 'warn') {
            errorEvents.push({ level, text });
          }
        }
      } else if (typeof ev.text === 'string' || typeof ev.line === 'string') {
        const text = String(ev.text ?? ev.line);
        lines.push(text);
        if (level === 'error' || level === 'warning' || level === 'warn' || level === 'wx.onerror' || level === 'wx.onunhandledrejection') {
          errorEvents.push({ level, text });
          if (level === 'wx.onerror' || level === 'wx.onunhandledrejection') {
            fatalEvents.push(ev);
          }
        }
      } else if (typeof ev === 'string') {
        lines.push(ev);
      }
    }
  }
  if (lines.length === 0 && Array.isArray(parsed.lines)) {
    for (const l of parsed.lines) lines.push(String(l));
  }
  return { lines, errorEvents, fatalEvents, rawRecord: parsed };
}

function findSingleJsonMarker(lines, prefix) {
  const matches = lines.filter(l => l.includes(prefix));
  assert.equal(matches.length, 1, `Expected exactly 1 '${prefix}' marker, found ${matches.length}`);
  const line = matches[0];
  const jsonText = line.slice(line.indexOf(prefix) + prefix.length).trim();
  try {
    return JSON.parse(jsonText);
  } catch (err) {
    throw new Error(`Malformed JSON payload for '${prefix}': ${err.message}`);
  }
}

function assertPositiveInt(value, msg) {
  assert(typeof value === 'number' && Number.isInteger(value) && value >= 1, `${msg} (got ${value})`);
}

function assertNonNegInt(value, msg) {
  assert(typeof value === 'number' && Number.isInteger(value) && value >= 0, `${msg} (got ${value})`);
}

function assertExactBytesToMB(bytes, mb, label, tolerance = 1e-9) {
  assert(typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0, `${label}: invalid byte count ${bytes}`);
  assert(typeof mb === 'number' && Number.isFinite(mb) && mb >= 0, `${label}: invalid MB value ${mb}`);
  if (bytes === 0) {
    assert.equal(mb, 0, `${label}: expected MB === 0 when bytes === 0, got ${mb}`);
  } else {
    assert(
      Math.abs(mb - (bytes / BYTES_PER_MB)) <= tolerance,
      `${label}: MB (${mb}) disagrees with bytes (${bytes}, expected ${bytes / BYTES_PER_MB})`
    );
  }
}

function verifyAllocationCalibrationPayload(cal) {
  assert(cal && typeof cal === 'object', 'Missing GODOTCSX_ALLOCATION_CALIBRATION payload');
  assert.equal(cal.calibrated, true, 'Allocation probe calibration failed (calibrated !== true)');
  // Single consistent verified counter matching GetManagedAllocatedBytes() and every path measurement.
  assert.equal(
    cal.api,
    'GC.GetAllocatedBytesForCurrentThread',
    `Unsupported or mismatched allocation counter API: ${cal.api}`
  );
  assert.equal(cal.threadApiSupported, true, `Expected threadApiSupported === true, got ${cal.threadApiSupported}`);
  assert.equal(cal.singleThreadedWasm, true, 'Expected singleThreadedWasm === true');
  assert(typeof cal.managedThreadId === 'number' && Number.isInteger(cal.managedThreadId) && cal.managedThreadId > 0, 'Missing valid managedThreadId');
  assert(
    typeof cal.positiveControl64kThreadBytes === 'number' && cal.positiveControl64kThreadBytes >= 65536,
    `Positive 64k allocation control failed: got ${cal.positiveControl64kThreadBytes} bytes (expected >= 65536)`
  );
  assert(
    typeof cal.positiveControl4kThreadBytes === 'number' && cal.positiveControl4kThreadBytes >= 4096,
    `Positive 4k allocation control failed: got ${cal.positiveControl4kThreadBytes} bytes (expected >= 4096)`
  );
  assert(
    cal.positiveControl64kThreadBytes > cal.positiveControl4kThreadBytes,
    `Expected 64k control (${cal.positiveControl64kThreadBytes}) > 4k control (${cal.positiveControl4kThreadBytes})`
  );
  assert.equal(
    cal.nullProbeThreadBytes,
    0,
    `Null allocation probe allocated ${cal.nullProbeThreadBytes} bytes (expected 0)`
  );
  assert(
    typeof cal.startupAllocatedBytes === 'number' && cal.startupAllocatedBytes > 0,
    `Expected positive startupAllocatedBytes, got ${cal.startupAllocatedBytes}`
  );
  if (cal.startupAllocatedMB !== undefined) {
    assertExactBytesToMB(cal.startupAllocatedBytes, cal.startupAllocatedMB, 'calibration.startupAllocatedMB', 1e-6);
  }
  if (cal.positiveControl64kThreadMB !== undefined) {
    assertExactBytesToMB(cal.positiveControl64kThreadBytes, cal.positiveControl64kThreadMB, 'calibration.positiveControl64kThreadMB', 1e-6);
  }
  if (cal.positiveControl4kThreadMB !== undefined) {
    assertExactBytesToMB(cal.positiveControl4kThreadBytes, cal.positiveControl4kThreadMB, 'calibration.positiveControl4kThreadMB', 1e-6);
  }
  return {
    api: cal.api,
    managedThreadId: cal.managedThreadId,
    calibrated: true,
    startupAllocatedBytes: cal.startupAllocatedBytes,
    startupAllocatedMB: bytesToMB6(cal.startupAllocatedBytes),
    positiveControl64kBytes: cal.positiveControl64kThreadBytes,
    positiveControl64kMB: bytesToMB6(cal.positiveControl64kThreadBytes),
    positiveControl4kBytes: cal.positiveControl4kThreadBytes,
    positiveControl4kMB: bytesToMB6(cal.positiveControl4kThreadBytes),
    nullProbeBytes: cal.nullProbeThreadBytes,
    scope: cal.scope || null,
  };
}

function verifyStage1015NormalRuntime(input, { label = 'normal', requireCalibration = true } = {}) {
  const { lines, errorEvents, fatalEvents } = extractStructuredEvents(input);
  assert.equal(fatalEvents.length, 0, `${label}: fatal events observed: ${JSON.stringify(fatalEvents)}`);
  assert.equal(errorEvents.length, 0, `${label}: unexpected console error/warning events: ${JSON.stringify(errorEvents)}`);
  assert(!lines.some(l => /GODOTCSX_\S*=FAIL(?:\b|_)|GODOTCSX_UNOBSERVED_TASK_EXCEPTION|RuntimeError:|Uncaught/i.test(l)), `${label}: failure line present in normal run`);
  assert(lines.some(l => /\bGODOTCSX_GODOT_BINDINGS=PASS\b/.test(l)), `${label}: missing GODOTCSX_GODOT_BINDINGS=PASS`);

  for (const requiredMarker of [
    'GODOTCSX_CHECK_ASYNC_CROSS_FRAME=PASS',
    'GODOTCSX_CHECK_ASYNC_CANCEL=PASS',
    'GODOTCSX_CHECK_ASYNC_DESTROY_FREE=PASS',
    'GODOTCSX_CHECK_ASYNC_HANDLE_REUSE=PASS',
    'GODOTCSX_CHECK_EXCEPTION_SEMANTICS=PASS',
    'GODOTCSX_STAGE1_015_SUITE=PASS',
  ]) {
    assert(lines.some(l => l.includes(requiredMarker)), `${label}: missing marker ${requiredMarker}`);
  }

  const asyncRes = findSingleJsonMarker(lines, 'GODOTCSX_ASYNC_LIFETIME_RESULT=');
  const exRes = findSingleJsonMarker(lines, 'GODOTCSX_EXCEPTION_SEMANTICS_RESULT=');
  const hostVerify = findSingleJsonMarker(lines, 'GODOTCSX_HOST_ASYNC_VERIFY=');
  const calibration = requireCalibration
    ? verifyAllocationCalibrationPayload(findSingleJsonMarker(lines, 'GODOTCSX_ALLOCATION_CALIBRATION='))
    : null;

  // 1. Normal cross-frame async completion (anti-sync-fake, anti-duplicate-resume, independent peer + C++ host check)
  const n = asyncRes.normal;
  assert(n && typeof n === 'object', `${label}: missing normal async section`);
  assert.equal(n.completedSynchronously, false, `${label}: normal async completed synchronously (fake async)`);
  assert(typeof n.instanceId === 'number' && n.instanceId > 0, `${label}: invalid normal async instanceId`);
  assert(typeof n.generation === 'number' && n.generation > 0, `${label}: invalid normal async generation`);
  assert(typeof n.startFrame === 'number' && typeof n.resumeFrame === 'number' && n.resumeFrame > n.startFrame, `${label}: normal async did not cross frames (${n.startFrame} -> ${n.resumeFrame})`);
  assert(typeof n.framesAdvanced === 'number' && n.framesAdvanced >= 1, `${label}: main loop did not advance during await (${n.framesAdvanced})`);
  assert.equal(n.resumeCount, 1, `${label}: expected exactly 1 normal async resume, got ${n.resumeCount}`);
  assert.equal(n.resumeContext, 'godot_main_loop_pump', `${label}: unsafe async resume context '${n.resumeContext}'`);
  assert(Math.abs(n.afterY - n.expectedY) < 0.01, `${label}: mutated Y (${n.afterY}) != expectedY (${n.expectedY})`);
  assert(Math.abs(n.afterY - n.beforeY) > 1.0, `${label}: normal async did not meaningfully mutate node state`);
  assert.equal(n.peerVerified, true, `${label}: sibling HudPanelNode did not verify mutation`);
  assert(Math.abs(n.peerObservedY - n.expectedY) < 0.01, `${label}: HudPanelNode observedY (${n.peerObservedY}) != expectedY (${n.expectedY})`);
  const peerLine = lines.find(l => l.includes('GODOTCSX_NODE_ASYNC_PEER_VERIFY=PASS'));
  assert(peerLine, `${label}: missing GODOTCSX_NODE_ASYNC_PEER_VERIFY=PASS`);
  assert.equal(n.hostVerified, true, `${label}: C++ host flag not verified`);
  assert.equal(hostVerify.normal_verified, true, `${label}: C++ MonoWasmHost independent verify failed`);
  assert(Math.abs(hostVerify.normal_observed_y - n.expectedY) < 0.01, `${label}: C++ host observed Y (${hostVerify.normal_observed_y}) disagrees with expectedY (${n.expectedY})`);

  // 2. Active cancellation while genuinely suspended
  const c = asyncRes.cancel;
  assert(c && typeof c === 'object', `${label}: missing cancel section`);
  assert.equal(c.completedSynchronously, false, `${label}: cancel task completed synchronously`);
  assert.equal(c.suspendedAfterOneFrame, true, `${label}: cancel task was not suspended across a frame before cancel`);
  assert(c.endFrame > c.startFrame, `${label}: cancel did not cross frames`);
  assert(c.pendingWaitersObserved >= 1 && c.ctsRegistrationsObserved >= 1, `${label}: missing active waiter/CTS registration evidence`);
  assert.equal(c.caughtCancel, 1, `${label}: expected caughtCancel === 1, got ${c.caughtCancel}`);
  assert.equal(c.caughtFault, 0, `${label}: cancellation misclassified as fault`);
  assert.equal(c.finallyCount, 1, `${label}: cancel cleanup finally did not run exactly once`);
  assert.equal(c.mutatedAfterCancel, 0, `${label}: node mutated after cancellation`);
  assert.equal(c.resumeContext, 'godot_main_loop_pump', `${label}: cancel resumed outside main loop`);

  // 3. QueueFree + actual FreeScriptInstance while suspended
  const d = asyncRes.destroyFree;
  assert(d && typeof d === 'object', `${label}: missing destroyFree section`);
  assert.equal(d.completedSynchronously, false, `${label}: destroyFree task completed synchronously`);
  assert.equal(d.suspendedBeforeFree, true, `${label}: destroyFree task was not suspended prior to QueueFree`);
  assertPositiveInt(d.startFrame, `${label}: destroyFree invalid startFrame`);
  assertPositiveInt(d.freedFrame, `${label}: destroyFree invalid freedFrame`);
  assertPositiveInt(d.resumeFrame, `${label}: destroyFree invalid resumeFrame`);
  if (d.queueFreeFrame !== undefined) {
    assertPositiveInt(d.queueFreeFrame, `${label}: destroyFree invalid queueFreeFrame`);
    assert(d.queueFreeFrame >= d.startFrame + 1, `${label}: destroyFree queueFreeFrame (${d.queueFreeFrame}) not after startFrame (${d.startFrame})`);
    assert(d.freedFrame >= d.queueFreeFrame, `${label}: destroyFree freedFrame (${d.freedFrame}) precedes queueFreeFrame (${d.queueFreeFrame})`);
  }
  assert(d.freedFrame > d.startFrame, `${label}: destroyFree freedFrame (${d.freedFrame}) must be after startFrame (${d.startFrame})`);
  assert(d.resumeFrame >= d.freedFrame, `${label}: destroyFree resumeFrame (${d.resumeFrame}) precedes freedFrame (${d.freedFrame})`);
  assertNonNegInt(d.freesBefore, `${label}: destroyFree invalid freesBefore`);
  assertNonNegInt(d.freesAfter, `${label}: destroyFree invalid freesAfter`);
  assert(d.freesAfter > d.freesBefore, `${label}: FreeScriptInstance did not execute (${d.freesBefore} -> ${d.freesAfter})`);
  assert.equal(d.isDisposed, true, `${label}: node not marked disposed after FreeScriptInstance`);
  assert.equal(d.nativeOwnerZeroed, true, `${label}: native owner handle not zeroed on dispose`);
  assert.equal(d.disposedAccessRejected, true, `${label}: post-free native access was not rejected`);
  assert.equal(d.caughtCancel, 1, `${label}: destroyFree did not observe cancellation`);
  assert.equal(d.caughtFault, 0, `${label}: destroyFree misclassified as fault`);
  assert.equal(d.finallyCount, 1, `${label}: destroyFree cleanup finally did not run`);
  assert.equal(d.mutatedAfterFree, 0, `${label}: write occurred after destroy/free`);
  assert.equal(d.resumeContext, 'godot_main_loop_pump', `${label}: destroyFree resumed outside main loop`);

  // 4. Handle reuse defense (free old -> create new -> release stale waiter)
  const hr = asyncRes.handleReuse;
  assert(hr && typeof hr === 'object', `${label}: missing handleReuse section`);
  assert.equal(hr.completedSynchronously, false, `${label}: stale waiter completed synchronously`);
  assert.equal(hr.suspendedBeforeFree, true, `${label}: stale waiter was not suspended before free`);
  assertPositiveInt(hr.oldInstanceId, `${label}: handleReuse invalid oldInstanceId`);
  assertPositiveInt(hr.oldGeneration, `${label}: handleReuse invalid oldGeneration`);
  assertPositiveInt(hr.newInstanceId, `${label}: handleReuse invalid newInstanceId`);
  assertPositiveInt(hr.newGeneration, `${label}: handleReuse invalid newGeneration`);
  assert(hr.newInstanceId > hr.oldInstanceId && hr.newGeneration > hr.oldGeneration, `${label}: new instance lacks monotonically increasing identity/generation`);
  assertPositiveInt(hr.oldStartFrame, `${label}: handleReuse missing/invalid oldStartFrame`);
  assertPositiveInt(hr.oldFreedFrame, `${label}: handleReuse missing/invalid oldFreedFrame`);
  assertPositiveInt(hr.newCreatedFrame, `${label}: handleReuse missing/invalid newCreatedFrame`);
  assertPositiveInt(hr.staleReleaseFrame, `${label}: handleReuse missing/invalid staleReleaseFrame`);
  assertPositiveInt(hr.staleResumeFrame, `${label}: handleReuse missing/invalid staleResumeFrame`);
  assert(hr.oldFreedFrame >= hr.oldStartFrame, `${label}: handleReuse oldFreedFrame (${hr.oldFreedFrame}) precedes oldStartFrame (${hr.oldStartFrame})`);
  assert(hr.newCreatedFrame >= hr.oldFreedFrame, `${label}: handleReuse newCreatedFrame (${hr.newCreatedFrame}) precedes oldFreedFrame (${hr.oldFreedFrame})`);
  assert(hr.staleReleaseFrame >= hr.newCreatedFrame, `${label}: handleReuse staleReleaseFrame (${hr.staleReleaseFrame}) precedes newCreatedFrame (${hr.newCreatedFrame})`);
  assert(hr.staleResumeFrame >= hr.newCreatedFrame, `${label}: handleReuse staleResumeFrame (${hr.staleResumeFrame}) precedes newCreatedFrame (${hr.newCreatedFrame})`);
  assert.equal(hr.staleResumeCount, 1, `${label}: expected stale waiter to resume exactly once, got ${hr.staleResumeCount}`);
  assert.equal(hr.staleResumeContext, 'godot_main_loop_pump', `${label}: stale waiter resumed outside main loop`);
  assert.equal(hr.staleWriteBlocked, 1, `${label}: stale lifetime token was not blocked`);
  assert.equal(hr.collisionTokenRejected, 1, `${label}: handle-reuse collision token was not rejected`);
  assert.equal(hr.mutatedNewInstance, 0, `${label}: stale waiter mutated new instance`);
  assert.equal(hr.finallyCount, 1, `${label}: stale waiter finally cleanup did not run`);
  assert(Math.abs(hr.newNodeFinalX - 123) < 0.01 && Math.abs(hr.newNodeFinalY - 456) < 0.01, `${label}: new instance position altered (${hr.newNodeFinalX}, ${hr.newNodeFinalY})`);
  assert.equal(hr.hostVerified, true, `${label}: C++ host handleReuse flag false`);
  assert.equal(hostVerify.handle_reuse_verified, true, `${label}: C++ host independent handleReuse check failed`);
  assert(Math.abs(hostVerify.reuse_observed_x - 123) < 0.01 && Math.abs(hostVerify.reuse_observed_y - 456) < 0.01, `${label}: C++ host observed altered new instance pos`);

  // 4b. R1 cancellation hardening in real WASM (same-frame cancel, >128 congestion cancel & free, late cancel control)
  const r1 = asyncRes.r1CancellationHardening;
  assert(r1 && typeof r1 === 'object', `${label}: missing r1CancellationHardening evidence`);
  assert.equal(r1.sameFrameFirstCompleted, 1, `${label}: R1 sameFrameFirstCompleted !== 1`);
  assert.equal(r1.sameFramePendingAtCancel, true, `${label}: R1 second waiter was not pending when earlier continuation canceled it`);
  assert.equal(r1.sameFrameSecondSuccess, 0, `${label}: R1 same-frame canceled waiter entered success path`);
  assert.equal(r1.sameFrameSecondCanceled, 1, `${label}: R1 same-frame canceled waiter did not enter cancel path once`);
  assert.equal(r1.sameFrameSecondFinally, 1, `${label}: R1 same-frame canceled waiter finally !== 1`);
  assert.equal(r1.sameFrameSecondContext, 'godot_main_loop_pump', `${label}: R1 same-frame cancel resumed outside main loop`);
  assert.equal(r1.congestedCancelSuccess, 0, `${label}: R1 congested cancel entered success path`);
  assert.equal(r1.congestedCancelCaught, 1, `${label}: R1 congested cancel did not cancel once`);
  assert.equal(r1.congestedCancelFinally, 1, `${label}: R1 congested cancel finally !== 1`);
  assert.equal(r1.congestedCancelContext, 'godot_main_loop_pump', `${label}: R1 congested cancel resumed outside main loop`);
  assertPositiveInt(r1.congestedTargetFrame, `${label}: R1 invalid congestedTargetFrame`);
  assert.equal(r1.congestedCancelFrame, r1.congestedTargetFrame, `${label}: R1 congested cancel did not compete on target frame`);
  assert(typeof r1.congestedCallbacksPendingAtCancel === 'number' && r1.congestedCallbacksPendingAtCancel >= 128, `${label}: R1 congested cancel lacked >=128 queued callbacks (${r1.congestedCallbacksPendingAtCancel})`);
  assert.equal(r1.congestedCallbacksDrainedTotal, 135, `${label}: R1 congested normal callbacks did not drain cleanly`);
  assert.equal(r1.congestedFreeSuccess, 0, `${label}: R1 congested free entered success path`);
  assert.equal(r1.congestedFreeCaught, 1, `${label}: R1 congested free did not cancel once`);
  assert.equal(r1.congestedFreeFinally, 1, `${label}: R1 congested free finally !== 1`);
  assert.equal(r1.congestedFreeContext, 'godot_main_loop_pump', `${label}: R1 congested free resumed outside main loop`);
  assert(typeof r1.congestedFreeCallbacksPendingAtCancel === 'number' && r1.congestedFreeCallbacksPendingAtCancel >= 128, `${label}: R1 congested free lacked >=128 queued callbacks (${r1.congestedFreeCallbacksPendingAtCancel})`);
  assert.equal(r1.congestedFreeCallbacksDrainedTotal, 400, `${label}: R1 congested free callbacks did not drain cleanly`);
  assert.equal(r1.congestedFreeDisposed, true, `${label}: R1 congested free node not disposed`);
  assert.equal(r1.congestedFreeStaticCleared, true, `${label}: R1 congested free static ref not cleared`);
  assert.equal(r1.congestedFreeAccessRejected, true, `${label}: R1 congested free post-dispose access not rejected`);
  assert.equal(r1.lateCancelStayedCompleted, true, `${label}: R1 late cancel control failed`);

  // 4c. R2 disposal integrity in real WASM (throwing OnDisposing hook cannot bypass handle invalidation, token cancel, or GCHandle.Free)
  const r2 = asyncRes.r2DisposalIntegrity;
  assert(r2 && typeof r2 === 'object', `${label}: missing r2DisposalIntegrity evidence`);
  assert.equal(r2.throwingHookCaught, 1, `${label}: R2 throwing OnDisposing hook was not caught inside boundary`);
  assert.equal(r2.throwingHookMarker, 'stage15-r2-dispose-throw', `${label}: R2 unexpected hook marker`);
  assert.equal(r2.handlesAlreadyInvalidInHook, true, `${label}: R2 native wrapper handles were still valid inside OnDisposing`);
  assert.equal(r2.tokenAlreadyCanceledInHook, true, `${label}: R2 DestroyCancellationToken was not canceled before OnDisposing`);
  assertNonNegInt(r2.freesBefore, `${label}: R2 invalid freesBefore`);
  assert.equal(r2.freesAfter, r2.freesBefore + 1, `${label}: R2 GCHandle free count did not advance after throwing OnDisposing`);
  assert.equal(r2.staticProbeRefCleared, true, `${label}: R2 static probe ref not cleared`);
  assert.equal(r2.postDisposeAccessRejected, true, `${label}: R2 post-dispose access not rejected`);

  // 4d. R3 shared-gate pre-canceled join during FreeScriptInstance, destroy callback + OnDisposing reporting, TrackTask hardening
  const r3 = asyncRes.r3ReworkHardening;
  assert(r3 && typeof r3 === 'object', `${label}: missing r3ReworkHardening evidence`);
  assert.equal(r3.sharedGateFinallyDuringFree, false, `${label}: R3 shared-gate listener resumed synchronously during FreeScriptInstance`);
  assert.equal(r3.sharedGateListenerContext, 'godot_main_loop_pump', `${label}: R3 shared-gate listener resumed outside main loop ('${r3.sharedGateListenerContext}')`);
  assert.equal(r3.sharedGateListenerSuccess, 0, `${label}: R3 shared-gate listener entered success path`);
  assert.equal(r3.sharedGateListenerCancel, 1, `${label}: R3 shared-gate listener did not cancel once`);
  assert.equal(r3.sharedGateListenerFinally, 1, `${label}: R3 shared-gate listener finally !== 1`);
  assert.equal(r3.siblingDestroyCallbackRan, true, `${label}: R3 sibling destroy callback did not run`);
  assert.equal(r3.observerTotalCaught, 2, `${label}: R3 expected 2 independent dispose-boundary exceptions (destroy_cancel + on_disposing), got ${r3.observerTotalCaught}`);
  assert.equal(r3.destroyCallbackCaught, 1, `${label}: R3 destroy callback exception was not reported`);
  assert.equal(r3.destroyCallbackSourceOk, true, `${label}: R3 destroy callback exception lost source/stack`);
  // Mono AOT reports the cancellation dispatcher as the source when Cancel(false) rethrows.
  assert.equal(r3.destroyCallbackSource, 'System.Private.CoreLib', `${label}: R3 wrong destroy callback exception source`);
  assert.equal(r3.onDisposingCaught, 1, `${label}: R3 OnDisposing exception was not reported alongside destroy callback exception`);
  assert.equal(r3.onDisposingSourceOk, true, `${label}: R3 OnDisposing exception lost source/stack`);
  assert.equal(r3.onDisposingSource, 'GodotCSX.Stage0.Managed', `${label}: R3 wrong OnDisposing exception source`);
  assertNonNegInt(r3.freesBefore, `${label}: R3 invalid freesBefore`);
  assert.equal(r3.freesBefore, r2.freesAfter, `${label}: free count changed between R2 and R3`);
  assert.equal(r3.freesAfter, r3.freesBefore + 1, `${label}: R3 GCHandle free count did not advance`);
  assert.equal(r3.staticProbeRefCleared, true, `${label}: R3 static probe ref not cleared`);
  assert.equal(r3.postDisposeAccessRejected, true, `${label}: R3 post-dispose access not rejected`);
  assert.equal(r3.soloPreCanceledGateImmediate, true, `${label}: R3 independent pre-canceled gate did not complete immediately`);
  assert.equal(r3.normalGateReleaseStayedCompleted, true, `${label}: R3 normal gate release + late cancel control failed`);
  assert.equal(r3.gateRaceSuccess, 0, `${label}: R3 gate cancel-vs-release race entered success path`);
  assert.equal(r3.gateRaceCancel, 1, `${label}: R3 gate cancel-vs-release race did not settle canceled once`);
  assert.equal(r3.gateRaceFinally, 1, `${label}: R3 gate cancel-vs-release race finally !== 1`);
  assert.equal(r3.gateRaceContext, 'godot_main_loop_pump', `${label}: R3 gate race resumed outside main loop`);
  assert.equal(r3.trackedCanceledReports, 0, `${label}: R3 Task.FromCanceled misreported as fault`);
  assert.equal(r3.trackedOrdinaryFaultReports, 1, `${label}: R3 ordinary faulted task not reported once`);
  assert.equal(r3.trackedFaultedOceStatus, 'Faulted', `${label}: R3 Task.FromException(OCE) status was not Faulted`);
  assert.equal(r3.trackedFaultedOceReports, 1, `${label}: R3 Task.FromException(OCE) fault was swallowed as cancel`);
  assert.equal(r3.trackedFaultedOceMarker, 'stage15-r3-faulted-oce', `${label}: R3 unexpected faulted OCE marker`);
  assert.equal(r3.brokenObserverCaptured, 1, `${label}: R3 throwing TrackTask observer error was not immediately captured`);
  assert.equal(r3.brokenObserverMarker, 'stage15-r3-broken-observer', `${label}: R3 unexpected broken observer marker`);
  assert.equal(r3.brokenOriginalMarker, 'stage15-r3-original-fault', `${label}: R3 original fault marker lost when observer threw`);

  // 4e. R4 multi-waiter MainLoopGate safe-point dispatch (release, cancel, pre-canceled join, real node disposal)
  const r4 = asyncRes.r4MultiWaiterGate;
  assert(r4 && typeof r4 === 'object', `${label}: missing r4MultiWaiterGate evidence`);
  assertPositiveInt(r4.driverThreadId, `${label}: R4 invalid driverThreadId`);
  // This WASM target runs calibration and the native pump on one managed thread.
  if (calibration) {
    assert.equal(r4.driverThreadId, calibration.managedThreadId, `${label}: R4 driver thread differs from calibration`);
  }
  for (const [key, expSuccess, expCancel] of [
    ['release', 2, 0],
    ['cancel', 0, 2],
    ['preCanceledJoin', 0, 2],
    ['nodeDispose', 0, 2],
  ]) {
    const s = r4[key];
    assert(s && typeof s === 'object', `${label}: R4 missing ${key} section`);
    assert(typeof s.waiters === 'number' && s.waiters >= 2, `${label}: R4 ${key} requires >= 2 waiters`);
    assert.equal(s.bothSuspended, true, `${label}: R4 ${key} waiters did not both suspend before trigger`);
    assert.equal(s.success, expSuccess, `${label}: R4 ${key} expected success === ${expSuccess}, got ${s.success}`);
    assert.equal(s.cancel, expCancel, `${label}: R4 ${key} expected cancel === ${expCancel}, got ${s.cancel}`);
    assert.equal(s.success + s.cancel, s.waiters, `${label}: R4 ${key} outcomes do not cover all waiters`);
    assert.equal(s.finally, s.waiters, `${label}: R4 ${key} expected finally === ${s.waiters}, got ${s.finally}`);
    assert.equal(s.offPump, 0, `${label}: R4 ${key} resumed outside main-loop Pump safe point (offPump=${s.offPump})`);
  }
  assert.equal(r4.release.valueSum, 246, `${label}: R4 release valueSum mismatch`);
  assert.equal(r4.cancel.noInlineBeforePump, true, `${label}: R4 cancel resumed inline before Pump`);
  assert.equal(r4.preCanceledJoin.noInlineBeforePump, true, `${label}: R4 preCanceledJoin resumed inline before Pump`);
  assert.equal(r4.preCanceledJoin.lateTaskCanceled, true, `${label}: R4 preCanceledJoin late task did not settle canceled`);
  assert.equal(r4.nodeDispose.finallyDuringFree, 0, `${label}: R4 nodeDispose resumed synchronously during FreeScriptInstance`);
  assertNonNegInt(r4.nodeDispose.freesBefore, `${label}: R4 invalid nodeDispose.freesBefore`);
  assert.equal(r4.nodeDispose.freesBefore, r3.freesAfter, `${label}: free count changed between R3 and R4`);
  assert.equal(r4.nodeDispose.freesAfter, r4.nodeDispose.freesBefore + 1, `${label}: R4 GCHandle free count did not advance`);
  assert.equal(r4.nodeDispose.staticProbeRefCleared, true, `${label}: R4 static probe ref not cleared`);
  assert.equal(r4.nodeDispose.postDisposeAccessRejected, true, `${label}: R4 post-dispose access not rejected`);

  // 5. Resource/handle/task baseline return (independent C++ create - free === live count cross-check!)
  const b = asyncRes.baseline;
  assert(b && typeof b === 'object', `${label}: missing baseline cleanup counters`);
  assertPositiveInt(b.activeInstancesBefore, `${label}: missing/invalid activeInstancesBefore`);
  assertPositiveInt(b.activeInstancesAfter, `${label}: missing/invalid activeInstancesAfter`);
  assertPositiveInt(b.activeGcHandlesBefore, `${label}: missing/invalid activeGcHandlesBefore`);
  assertPositiveInt(b.activeGcHandlesAfter, `${label}: missing/invalid activeGcHandlesAfter`);
  assertNonNegInt(b.pendingWaitersBefore, `${label}: missing/invalid pendingWaitersBefore`);
  assertNonNegInt(b.pendingWaitersAfter, `${label}: missing/invalid pendingWaitersAfter`);
  assertPositiveInt(b.peakFrameWaiters, `${label}: expected peakFrameWaiters >= 1`);
  assertNonNegInt(b.pendingGatesBefore, `${label}: missing/invalid pendingGatesBefore`);
  assertNonNegInt(b.pendingGatesAfter, `${label}: missing/invalid pendingGatesAfter`);
  assertPositiveInt(b.peakGateWaiters, `${label}: expected peakGateWaiters >= 1`);
  assertNonNegInt(b.ctsRegistrationsBefore, `${label}: missing/invalid ctsRegistrationsBefore`);
  assertNonNegInt(b.ctsRegistrationsAfter, `${label}: missing/invalid ctsRegistrationsAfter`);
  assertPositiveInt(b.peakCtsRegistrations, `${label}: expected peakCtsRegistrations >= 1`);
  assertNonNegInt(b.pendingMainLoopCallbacksAfter, `${label}: missing/invalid pendingMainLoopCallbacksAfter`);
  assertNonNegInt(b.pendingCancellationsAfter, `${label}: missing/invalid pendingCancellationsAfter`);
  assertNonNegInt(b.pendingTasksAfterExcludingSelf, `${label}: missing/invalid pendingTasksAfterExcludingSelf`);
  assertNonNegInt(b.unobservedTaskExceptions, `${label}: missing/invalid unobservedTaskExceptions`);

  assertPositiveInt(hostVerify.native_script_creates, `${label}: missing/invalid host native_script_creates`);
  assertPositiveInt(hostVerify.native_script_frees, `${label}: missing/invalid host native_script_frees`);
  assertPositiveInt(hostVerify.native_live_scripts, `${label}: missing/invalid host native_live_scripts`);
  assert(hostVerify.native_script_creates >= 6, `${label}: native_script_creates too small (${hostVerify.native_script_creates})`);
  assert(hostVerify.native_script_frees >= 3, `${label}: native_script_frees too small (${hostVerify.native_script_frees})`);
  assert.equal(
    hostVerify.native_script_creates - hostVerify.native_script_frees,
    hostVerify.native_live_scripts,
    `${label}: host native create (${hostVerify.native_script_creates}) - free (${hostVerify.native_script_frees}) !== live (${hostVerify.native_live_scripts})`
  );

  // R4 nodeDispose is the last node released before the independent C++ host snapshot.
  assert.equal(r4.nodeDispose.freesAfter, hostVerify.native_script_frees, `${label}: R4 managed and native free counts disagree`);
  assert.equal(b.activeInstancesAfter, b.activeInstancesBefore, `${label}: active script instances leaked (${b.activeInstancesBefore} -> ${b.activeInstancesAfter})`);
  assert.equal(b.activeInstancesAfter, hostVerify.native_live_scripts, `${label}: managed active instances (${b.activeInstancesAfter}) != C++ native live scripts (${hostVerify.native_live_scripts})`);
  assert.equal(b.activeGcHandlesAfter, b.activeGcHandlesBefore, `${label}: GCHandles leaked (${b.activeGcHandlesBefore} -> ${b.activeGcHandlesAfter})`);
  assert.equal(b.activeGcHandlesAfter, hostVerify.native_live_scripts, `${label}: active GCHandles (${b.activeGcHandlesAfter}) != C++ native live scripts (${hostVerify.native_live_scripts})`);
  assert.equal(b.pendingWaitersAfter, 0, `${label}: frame waiters leaked (${b.pendingWaitersAfter})`);
  assert.equal(b.pendingGatesAfter, 0, `${label}: gate waiters leaked (${b.pendingGatesAfter})`);
  assert.equal(b.ctsRegistrationsAfter, 0, `${label}: CTS registrations leaked (${b.ctsRegistrationsAfter})`);
  assert.equal(b.pendingMainLoopCallbacksAfter, 0, `${label}: main-loop callbacks leaked (${b.pendingMainLoopCallbacksAfter})`);
  assert.equal(b.pendingCancellationsAfter, 0, `${label}: pending cancellations leaked (${b.pendingCancellationsAfter})`);
  assert.equal(b.staticProbeRefCleared, true, `${label}: static probe reference still retained at suite end`);
  assert.equal(b.pendingTasksAfterExcludingSelf, 0, `${label}: pending tracked tasks leaked (${b.pendingTasksAfterExcludingSelf})`);
  assert.equal(b.unobservedTaskExceptions, 0, `${label}: unobserved task exceptions occurred (${b.unobservedTaskExceptions})`);

  // 6. Exception semantics (sync throw, suspended async throw, cancel vs fault, stack trace & resource key policy)
  assert(exRes.sync && exRes.asyncSuspended && exRes.cancelVsFault && exRes.runtimePolicy, `${label}: incomplete exception semantics payload`);
  assert.equal(exRes.sync.exceptionType, 'System.InvalidOperationException', `${label}: wrong sync exceptionType`);
  assert.equal(exRes.sync.marker, 'stage15-sync-marker', `${label}: wrong sync marker`);
  assert.equal(exRes.sync.source, 'GodotCSX.Stage0.Managed', `${label}: wrong sync exception source '${exRes.sync.source}'`);
  assert.equal(exRes.sync.hasStackTrace, true, `${label}: sync exception missing stack trace`);
  assert.equal(exRes.sync.catchCount, 1, `${label}: sync catchCount !== 1`);
  assert.equal(exRes.sync.finallyCount, 1, `${label}: sync finallyCount !== 1`);

  assert.equal(exRes.asyncSuspended.completedSynchronously, false, `${label}: async exception completed synchronously`);
  assertPositiveInt(exRes.asyncSuspended.startFrame, `${label}: async exception invalid startFrame`);
  assertPositiveInt(exRes.asyncSuspended.throwFrame, `${label}: async exception invalid throwFrame`);
  assert(exRes.asyncSuspended.throwFrame > exRes.asyncSuspended.startFrame, `${label}: async exception did not throw after suspension`);
  assert.equal(exRes.asyncSuspended.exceptionType, 'System.InvalidOperationException', `${label}: wrong async exceptionType`);
  assert.equal(exRes.asyncSuspended.marker, 'stage15-async-marker', `${label}: wrong async marker`);
  assert.equal(exRes.asyncSuspended.source, 'GodotCSX.Stage0.Managed', `${label}: wrong async exception source '${exRes.asyncSuspended.source}'`);
  assert.equal(exRes.asyncSuspended.hasStackTrace, true, `${label}: async exception missing stack trace`);
  assert.equal(exRes.asyncSuspended.innerFinallyCount, 1, `${label}: async inner finallyCount !== 1`);
  assert.equal(exRes.asyncSuspended.caughtFaultCount, 1, `${label}: async caughtFaultCount !== 1`);
  assert.equal(exRes.asyncSuspended.caughtCancelCount, 0, `${label}: async fault misclassified as cancel`);
  assert.equal(exRes.asyncSuspended.outerFinallyCount, 1, `${label}: async outer finallyCount !== 1`);

  assert.equal(exRes.cancelVsFault.caughtCancelCount, 1, `${label}: cancelVsFault caughtCancelCount !== 1`);
  assert.equal(exRes.cancelVsFault.caughtFaultCount, 0, `${label}: cancelVsFault caughtFaultCount !== 0`);
  assert.equal(exRes.cancelVsFault.finallyCount, 1, `${label}: cancelVsFault finallyCount !== 1`);
  assert.equal(exRes.runtimePolicy.stackTraceSupported, true, `${label}: stackTraceSupported must remain true`);
  assert.equal(exRes.runtimePolicy.useSystemResourceKeys, true, `${label}: useSystemResourceKeys must remain true`);

  const asyncPathBytes = Number(asyncRes.allocation?.asyncPathBytes);
  const exPathBytes = Number(exRes.allocation?.exceptionPathBytes);
  assert(Number.isFinite(asyncPathBytes) && asyncPathBytes > 0, `${label}: invalid asyncPathBytes (${asyncPathBytes})`);
  assert(Number.isFinite(exPathBytes) && exPathBytes > 0, `${label}: invalid exceptionPathBytes (${exPathBytes})`);
  if (asyncRes.allocation?.asyncPathMB !== undefined) {
    assertExactBytesToMB(asyncPathBytes, asyncRes.allocation.asyncPathMB, `${label}.asyncPathMB`, 1e-6);
  }
  if (exRes.allocation?.exceptionPathMB !== undefined) {
    assertExactBytesToMB(exPathBytes, exRes.allocation.exceptionPathMB, `${label}.exceptionPathMB`, 1e-6);
  }

  return {
    label,
    status: 'passed',
    calibration,
    asyncLifetime: asyncRes,
    exceptionSemantics: exRes,
    hostVerify,
    allocationsMB: {
      startupMB: calibration ? calibration.startupAllocatedMB : null,
      asyncPathBytes,
      asyncPathMB: bytesToMB6(asyncPathBytes),
      exceptionPathBytes: exPathBytes,
      exceptionPathMB: bytesToMB6(exPathBytes),
    },
  };
}

function verifyStage1015AllocationBenchmark(record, expectedRoute, expectedAotCount = null, options = {}) {
  const { maxSteadyTotalBytes = null } = options || {};
  const base = verifyScriptBenchmarkRecord(record, expectedRoute, expectedAotCount);
  const { lines } = extractStructuredEvents(record);
  const calibration = verifyAllocationCalibrationPayload(findSingleJsonMarker(lines, 'GODOTCSX_ALLOCATION_CALIBRATION='));

  const bench = record.scriptBenchmark;
  assert.equal(bench.active_script_instances_after, 0, `Expected active_script_instances_after === 0, got ${bench.active_script_instances_after}`);
  assert.equal(bench.active_gchandles_after, 0, `Expected active_gchandles_after === 0, got ${bench.active_gchandles_after}`);

  const rawAllocBytes = [];
  let totalBytes = 0;
  let nonZeroFrames = 0;
  for (let i = 0; i < bench.samples.length; i++) {
    const s = bench.samples[i];
    assert(
      typeof s.managed_allocated_bytes === 'number' && Number.isFinite(s.managed_allocated_bytes) && s.managed_allocated_bytes >= 0,
      `Sample ${i + 1} missing or invalid managed_allocated_bytes: ${s.managed_allocated_bytes}`
    );
    assertExactBytesToMB(s.managed_allocated_bytes, s.managed_allocated_mb, `Sample ${i + 1} managed_allocated_mb`);
    rawAllocBytes.push(s.managed_allocated_bytes);
    totalBytes += s.managed_allocated_bytes;
    if (s.managed_allocated_bytes > 0) nonZeroFrames++;
  }

  const distBytes = summarizeDistribution(rawAllocBytes);
  const repBytes = bench.summary?.managed_allocated_bytes;
  const repMB = bench.summary?.managed_allocated_mb;
  assert(repBytes && repMB, 'Missing summary.managed_allocated_bytes or summary.managed_allocated_mb');
  assert.equal(repBytes.negative_frames, 0, `Detected negative managed allocation frames: ${repBytes.negative_frames}`);
  assert.equal(repMB.negative_frames, 0, `Detected negative MB allocation frames: ${repMB.negative_frames}`);
  assert.equal(repBytes.total, totalBytes, `Reported total allocation bytes (${repBytes.total}) disagrees with sum of raw samples (${totalBytes})`);
  assert.equal(repBytes.non_zero_frames, nonZeroFrames, `Reported non_zero_frames (${repBytes.non_zero_frames}) disagrees with recomputed (${nonZeroFrames})`);
  assert.equal(repMB.non_zero_frames, nonZeroFrames, `Reported MB non_zero_frames (${repMB.non_zero_frames}) disagrees with recomputed (${nonZeroFrames})`);
  assert.equal(repBytes.min, distBytes.min, `Reported min bytes (${repBytes.min}) disagrees with recomputed (${distBytes.min})`);
  assert(Math.abs(repBytes.mean - distBytes.mean) < 0.01, `Reported mean bytes (${repBytes.mean}) disagrees with recomputed (${distBytes.mean})`);
  assert(Math.abs(repBytes.p50 - distBytes.p50) < 0.01, `Reported p50 bytes (${repBytes.p50}) disagrees with recomputed (${distBytes.p50})`);
  assert(Math.abs(repBytes.p95 - distBytes.p95) < 0.01, `Reported p95 bytes (${repBytes.p95}) disagrees with recomputed (${distBytes.p95})`);
  assert(Math.abs(repBytes.p99 - distBytes.p99) < 0.01, `Reported p99 bytes (${repBytes.p99}) disagrees with recomputed (${distBytes.p99})`);
  assert.equal(repBytes.max, distBytes.max, `Reported max bytes (${repBytes.max}) disagrees with recomputed (${distBytes.max})`);
  assertExactBytesToMB(totalBytes, repMB.total, 'summary.managed_allocated_mb.total');
  assertExactBytesToMB(distBytes.min, repMB.min, 'summary.managed_allocated_mb.min');
  assertExactBytesToMB(distBytes.p50, repMB.p50, 'summary.managed_allocated_mb.p50');
  assertExactBytesToMB(distBytes.p95, repMB.p95, 'summary.managed_allocated_mb.p95');
  assertExactBytesToMB(distBytes.p99, repMB.p99, 'summary.managed_allocated_mb.p99');
  assertExactBytesToMB(distBytes.max, repMB.max, 'summary.managed_allocated_mb.max');
  assertExactBytesToMB(distBytes.mean, repMB.mean, 'summary.managed_allocated_mb.mean', 1e-8);
  if (maxSteadyTotalBytes !== null && maxSteadyTotalBytes !== undefined) {
    assert(
      totalBytes <= maxSteadyTotalBytes,
      `Steady-state 1000-node managed allocation regressed: ${totalBytes} bytes (${bytesToMB6(totalBytes)} MB) exceeds gate <= ${maxSteadyTotalBytes} bytes`
    );
  }

  // Anchor startup segmentation strictly to the Godot engine banner console line (not arbitrary first console message).
  const engineConsoleTs = (record.events || []).find(
    e => e.type === 'console' && typeof e.timestamp === 'number' && (e.values || []).some(v => String(v).startsWith('Godot Engine v'))
  )?.timestamp ?? null;
  const timeOrigin = record.firstFrameMeasurement?.timeOrigin ?? null;
  const firstFrameTs = record.firstFrameMeasurement?.eventTimestamp ?? null;
  const beforeEngineMs = (engineConsoleTs !== null && timeOrigin !== null) ? Number((engineConsoleTs - timeOrigin).toFixed(3)) : null;
  const engineToFrameMs = (engineConsoleTs !== null && firstFrameTs !== null) ? Number((firstFrameTs - engineConsoleTs).toFixed(3)) : null;

  return {
    ...base,
    beforeEngineMs,
    engineToFrameMs,
    activeScriptInstancesAfter: bench.active_script_instances_after,
    activeGcHandlesAfter: bench.active_gchandles_after,
    calibration,
    steadyStateManagedAllocation: {
      api: calibration.api,
      frameCount: rawAllocBytes.length,
      totalBytes,
      totalMB: bytesToMB6(totalBytes),
      meanBytesPerFrame: distBytes.mean,
      meanMBPerFrame: bytesToMB6(distBytes.mean),
      minBytesPerFrame: distBytes.min,
      minMBPerFrame: bytesToMB6(distBytes.min),
      p50BytesPerFrame: distBytes.p50,
      p50MBPerFrame: bytesToMB6(distBytes.p50),
      p95BytesPerFrame: distBytes.p95,
      p95MBPerFrame: bytesToMB6(distBytes.p95),
      p99BytesPerFrame: distBytes.p99,
      p99MBPerFrame: bytesToMB6(distBytes.p99),
      maxBytesPerFrame: distBytes.max,
      maxMBPerFrame: bytesToMB6(distBytes.max),
      nonZeroFrames,
      rawPerFrameBytes: rawAllocBytes,
    },
  };
}

const EXPECTED_BOUNDARY_FAULTS = [
  { kind: 'callable', exType: 'System.InvalidOperationException', marker: 'stage15-boundary-callable-fault', nativeReturn: '2' },
  { kind: 'script_set', exType: 'System.InvalidOperationException', marker: 'stage15-boundary-set-fault', nativeReturn: '0' },
  { kind: 'script_call', exType: 'System.InvalidOperationException', marker: 'stage15-boundary-process-fault', nativeReturn: '0' },
  { kind: 'script_notification', exType: 'System.InvalidOperationException', marker: 'stage15-boundary-notify-fault', nativeReturn: 'void_caught' },
];

function verifyStage1015FaultInjection(input, { label = 'fault-injection' } = {}) {
  const { lines, errorEvents, fatalEvents } = extractStructuredEvents(input);
  assert.equal(fatalEvents.length, 0, `${label}: fatal JS/WASM events occurred: ${JSON.stringify(fatalEvents)}`);
  assert(!lines.some(l => /GODOTCSX_UNEXPECTED_FAULT=FAIL|GODOTCSX_UNOBSERVED_TASK_EXCEPTION|RuntimeError:|Uncaught/i.test(l)), `${label}: unexpected fault/crash line detected`);
  assert(!lines.some(l => /GODOTCSX_\S*=FAIL(?:\b|_)/.test(l)), `${label}: unexpected GODOTCSX_*=FAIL* line detected`);

  assert(lines.some(l => /\bGODOTCSX_GODOT_BINDINGS=PASS\b/.test(l)), `${label}: missing GODOTCSX_GODOT_BINDINGS=PASS`);
  assert(lines.some(l => l.includes('GODOTCSX_ENGINE=PASS')), `${label}: missing GODOTCSX_ENGINE=PASS`);
  assert(lines.some(l => l.includes('GODOTCSX_FIRST_FRAME=PASS')), `${label}: missing GODOTCSX_FIRST_FRAME=PASS`);
  assert(lines.some(l => l.includes('GODOTCSX_CHECK_FAULT_INJECTION=PASS')), `${label}: missing GODOTCSX_CHECK_FAULT_INJECTION=PASS`);

  // Strictly match every GODOTCSX_BOUNDARY_FAULT line against the exact 4 expected faults (no missing, no duplicates, monotonic seq 1..4).
  const observedFaults = [];
  for (const line of lines) {
    if (!line.includes('GODOTCSX_BOUNDARY_FAULT ')) continue;
    const m = line.match(/GODOTCSX_BOUNDARY_FAULT\s+seq=(\d+)\s+kind=([^\s]+)\s+ex_type=([^\s]+)\s+marker=([^\s]+)\s+has_stack=([01])\s+native_return=([^\s]+)/);
    assert(m, `${label}: malformed GODOTCSX_BOUNDARY_FAULT line: ${line}`);
    observedFaults.push({
      seq: Number(m[1]),
      kind: m[2],
      exType: m[3],
      marker: m[4],
      hasStack: m[5] === '1',
      nativeReturn: m[6],
    });
  }
  assert.equal(
    observedFaults.length,
    EXPECTED_BOUNDARY_FAULTS.length,
    `${label}: expected exactly ${EXPECTED_BOUNDARY_FAULTS.length} boundary faults, got ${observedFaults.length}: ${JSON.stringify(observedFaults)}`
  );
  assert.deepEqual(
    observedFaults.map(f => f.seq),
    [1, 2, 3, 4],
    `${label}: expected monotonic unique boundary fault sequence [1,2,3,4], got ${JSON.stringify(observedFaults.map(f => f.seq))}`
  );
  for (const exp of EXPECTED_BOUNDARY_FAULTS) {
    const matches = observedFaults.filter(f => f.kind === exp.kind);
    assert.equal(matches.length, 1, `${label}: expected exactly 1 fault of kind '${exp.kind}', got ${matches.length}`);
    const got = matches[0];
    assert.equal(got.exType, exp.exType, `${label}: fault '${exp.kind}' wrong exType: ${got.exType}`);
    assert.equal(got.marker, exp.marker, `${label}: fault '${exp.kind}' wrong marker: ${got.marker}`);
    assert.equal(got.hasStack, true, `${label}: fault '${exp.kind}' missing stack trace`);
    assert.equal(got.nativeReturn, exp.nativeReturn, `${label}: fault '${exp.kind}' wrong native_return: ${got.nativeReturn}`);
  }

  // Strictly validate console error/warning lines: ONLY the single expected Godot emit_signal error + its single paired stack line are allowed.
  const isExpectedSignalMsg = txt => /Error calling from signal 'stage15_fault_signal' to callable:/i.test(txt);
  const isExpectedSignalStack = txt => /^\s*at:\s*emit_signalp\s*\(core[\/\\]object[\/\\]object\.cpp:\d+\)/.test(txt);
  const isExpectedSignalErr = txt => isExpectedSignalMsg(txt) || isExpectedSignalStack(txt);

  let expectedSignalErrCount = 0;
  let expectedSignalStackCount = 0;
  let awaitingPairedStack = false;
  const unexpectedErrors = [];
  for (const ev of errorEvents) {
    const t = String(ev.text || '');
    if (isExpectedSignalMsg(t)) {
      expectedSignalErrCount++;
      awaitingPairedStack = true;
    } else if (isExpectedSignalStack(t) && awaitingPairedStack && expectedSignalStackCount === 0) {
      expectedSignalStackCount++;
      awaitingPairedStack = false;
    } else {
      awaitingPairedStack = false;
      unexpectedErrors.push(ev);
    }
  }
  // Also scan plain lines for any ERROR:/WARNING: outside the expected signal error
  for (const line of lines) {
    if (/\b(?:ERROR|WARNING|SCRIPT ERROR|USER ERROR):/i.test(line) && !isExpectedSignalErr(line)) {
      unexpectedErrors.push({ level: 'line', text: line });
    }
  }
  assert.equal(expectedSignalErrCount, 1, `${label}: expected exactly 1 Godot emit_signalp error for 'stage15_fault_signal', got ${expectedSignalErrCount}`);
  assert.equal(expectedSignalStackCount, 1, `${label}: expected exactly 1 paired Godot emit_signalp stack line, got ${expectedSignalStackCount}`);
  assert.equal(unexpectedErrors.length, 0, `${label}: unexpected extra errors/warnings during fault injection: ${JSON.stringify(unexpectedErrors)}`);

  const res = findSingleJsonMarker(lines, 'GODOTCSX_FAULT_INJECTION_RESULT=');
  assert.equal(res.expected_fault_count, 4, `${label}: unexpected expected_fault_count`);
  assert.equal(res.observed_boundary_faults, 4, `${label}: observed_boundary_faults !== 4`);
  assert.equal(res.native_call_error_count, 1, `${label}: C++ GodotCSXScript::call_error_count !== 1`);
  assert.equal(res.native_set_error_count, 1, `${label}: C++ GodotCSXScript::set_error_count !== 1`);
  assert.equal(res.set_property_returned_false, true, `${label}: C++ Object::set did not return false on boundary fault`);
  assert.equal(res.callable_fault_triggered, true, `${label}: CallableCall boundary fault did not return error to emit_signal`);
  assert(res.healthy_post_fault_frames >= 5, `${label}: healthy sibling did not run >= 5 post-fault frames (${res.healthy_post_fault_frames})`);
  assert(res.healthy_delta_x >= 40, `${label}: healthy sibling position did not advance after fault (${res.healthy_delta_x})`);
  assert.equal(res.created_instances, 2, `${label}: expected 2 created instances`);
  assert.equal(res.freed_instances, 2, `${label}: expected 2 freed instances, got ${res.freed_instances}`);
  assert.equal(res.active_instances_after, 0, `${label}: leaked active instances (${res.active_instances_after})`);
  assert.equal(res.active_gchandles_after, 0, `${label}: leaked GCHandles (${res.active_gchandles_after})`);
  assert.equal(res.static_probe_ref_cleared, true, `${label}: static LastCreatedProbeCollectible reference not cleared after fault-injection free`);
  assert.equal(res.unobserved_task_exceptions, 0, `${label}: unobserved task exceptions (${res.unobserved_task_exceptions})`);

  return {
    label,
    status: 'passed',
    expectedFaultCount: 4,
    observedFaults,
    expectedGodotSignalErrorCount: expectedSignalErrCount,
    unexpectedErrorCount: 0,
    nativeResult: res,
  };
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  let maxSteadyTotalBytes = null;
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--max-steady-bytes') {
      maxSteadyTotalBytes = Number(argv[++i]);
      assert(Number.isFinite(maxSteadyTotalBytes) && maxSteadyTotalBytes >= 0, 'Invalid --max-steady-bytes value');
    } else {
      positional.push(argv[i]);
    }
  }
  const [mode, filePath, arg3, arg4] = positional;
  assert(mode && filePath, 'Usage: node verify-stage1-015.cjs <normal|benchmark|fault-injection> <json-or-log-path> [arg3] [arg4] [--max-steady-bytes N]');
  let out;
  if (mode === 'normal') {
    out = verifyStage1015NormalRuntime(filePath, { label: arg3 || 'normal', requireCalibration: arg4 !== 'no-cal' });
  } else if (mode === 'benchmark') {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    const aotCount = arg4 !== undefined && arg4 !== '' ? Number(arg4) : null;
    out = verifyStage1015AllocationBenchmark(raw, arg3 || null, aotCount, { maxSteadyTotalBytes });
  } else if (mode === 'fault-injection') {
    out = verifyStage1015FaultInjection(filePath, { label: arg3 || 'fault-injection' });
  } else {
    throw new Error(`Unknown mode: ${mode}`);
  }
  console.log(JSON.stringify(out, null, 2));
}

module.exports = {
  bytesToMB6,
  verifyAllocationCalibrationPayload,
  verifyStage1015NormalRuntime,
  verifyStage1015AllocationBenchmark,
  verifyStage1015FaultInjection,
  EXPECTED_BOUNDARY_FAULTS,
};
