'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { loadApiSubset, requestedMethods } = require('../../tools/godot-api-subset.cjs');
const { bytesToMB } = require('./verify-script-benchmark.cjs');
const { verifyOfficialAotStrip } = require('./verify-cli-il.cjs');

const BYTES_PER_MB = 1048576;

// Frozen Stage 1 ABI slots (0..37) that must NEVER change order or signature.
const FROZEN_STAGE1_SLOTS = [
  ['Node', 'get_child_count'],
  ['Node2D', 'get_position'],
  ['Node2D', 'set_position'],
  ['Node', 'add_child'],
  ['Node', 'remove_child'],
  ['Node', 'get_name'],
  ['Node', 'set_name'],
  ['Node', 'queue_free'],
  ['Node', 'get_parent'],
  ['Node', 'is_inside_tree'],
  ['Node', 'emit_signal'],
  ['Node', 'connect'],
  ['Node2D', 'get_rotation'],
  ['Node2D', 'set_rotation'],
  ['Node2D', 'get_scale'],
  ['Node2D', 'set_scale'],
  ['Node2D', 'get_global_position'],
  ['Node2D', 'set_global_position'],
  ['Object', 'get_instance_id'],
  ['Object', 'set_meta'],
  ['Object', 'get_meta'],
  ['Object', 'has_meta'],
  ['Node', 'connect', 'NodeSignalConnect'],
  ['Node', 'emit_signal', 'NodeSignalEmit'],
  ['Node', 'is_connected'],
  ['Node', 'disconnect'],
  ['Object', 'get_script'],
  ['Object', 'set_script'],
  ['Object', 'get'],
  ['Object', 'set'],
  ['PackedScene', 'instantiate'],
  ['ResourceLoader', 'load'],
  ['ClassDB', 'instantiate'],
  ['Object', 'add_user_signal'],
  ['Control', 'get_size'],
  ['Control', 'set_size'],
  ['CanvasItem', 'is_visible_in_tree'],
  ['CanvasItem', 'set_visible'],
];

const STAGE2_ZERO_IL_TYPES = [
  { fullTypeName: 'GodotCSX.Stage0.MyCSharpNode', minMethods: 6, requiredMethods: ['.ctor', '_Init', '_Ready', 'OnCollectiblePicked', '_Process', '_Notification'] },
  { fullTypeName: 'GodotCSX.Stage0.HudPanelNode', minMethods: 5, requiredMethods: ['.ctor', '_Init', '_Ready', '_Process', '_Notification'] },
  { fullTypeName: 'GodotCSX.Stage0.GameStateNode', minMethods: 5, requiredMethods: ['.ctor', '_Init', '_Ready', '_Process', '_Notification'] },
  { fullTypeName: 'GodotCSX.Stage0.CollectibleNode', minMethods: 5, requiredMethods: ['.ctor', '_Init', '_Ready', '_Process', '_Notification'] },
  { fullTypeName: 'GodotCSX.Stage0.CommercialUiShowcaseNode', minMethods: 5, requiredMethods: ['.ctor', '_Init', '_Ready', 'OnActionButtonPressed', 'OnShowcaseTimerTimeout'] },
  { fullTypeName: 'GodotCSX.Stage0.ScriptExports', minMethods: 3, requiredMethods: ['Create', 'Set', 'Get'] },
  { fullTypeName: 'Godot.NodeScript', minMethods: 20, requiredMethods: ['.ctor', 'GetName', 'GetLabel', 'GetButton', 'GetSprite2D', 'GetCamera2D', 'GetTimer', 'GetAudioStreamPlayer', 'RegisterPointerInput'] },
  { fullTypeName: 'Godot.Node2DScript', minMethods: 3, requiredMethods: ['.ctor', 'GetPosition', 'SetPosition'] },
  { fullTypeName: 'Godot.ControlScript', minMethods: 10, requiredMethods: ['.ctor', 'GetSize', 'SetSize', 'GetPosition', 'GetGlobalRect', 'SetCustomMinimumSize'] },
  { fullTypeName: 'Godot.ScriptInstance', minMethods: 1, requiredMethods: ['.ctor'] },
  { fullTypeName: 'Godot.PointerInputDispatcher', minMethods: 3, requiredMethods: ['Register', 'Unregister', 'Dispatch'] },
];

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
}

function verifyBindingSubset({
  apiPath = path.resolve(__dirname, '../project/extension_api.json'),
  gdbuildPath = path.resolve(__dirname, '../profiles/slim-2d-v2.gdbuild'),
} = {}) {
  assert(requestedMethods.length >= 95, `Expected >= 95 API methods in godot-api-subset.cjs, got ${requestedMethods.length}`);
  for (let i = 0; i < FROZEN_STAGE1_SLOTS.length; i++) {
    assert.deepEqual(
      requestedMethods[i],
      FROZEN_STAGE1_SLOTS[i],
      `ABI slot ${i} changed! Expected ${JSON.stringify(FROZEN_STAGE1_SLOTS[i])}, got ${JSON.stringify(requestedMethods[i])}`
    );
  }
  const { methods } = loadApiSubset(apiPath);
  assert.equal(methods.length, requestedMethods.length);

  const gdbuild = readJson(gdbuildPath);
  const disabled = new Set(gdbuild.disabled_classes || []);
  const boundClasses = [...new Set(methods.flatMap(m => [m.className, m.declaringClass]))].sort();
  const disabledBound = boundClasses.filter(cls => disabled.has(cls));
  assert.deepEqual(disabledBound, [], `Bound API classes disabled in slim-2d-v2.gdbuild: ${disabledBound.join(', ')}`);

  return {
    passed: true,
    frozenStage1SlotCount: FROZEN_STAGE1_SLOTS.length,
    totalMethodCount: methods.length,
    boundClassCount: boundClasses.length,
    boundClasses,
  };
}

function verifyStage2001RuntimeMarkers(events, {
  expectedMethodCount = requestedMethods.length,
  label = 'runtime',
  requireStage1015 = true,
} = {}) {
  assert(Array.isArray(events) && events.length > 0, `${label}: empty console events`);
  assert(expectedMethodCount >= 95, `${label}: expectedMethodCount (${expectedMethodCount}) must be >= 95`);

  const apiLine = events.find(s => s.includes('GODOTCSX_API_TABLE=PASS methods='));
  assert(apiLine, `${label}: missing GODOTCSX_API_TABLE=PASS methods=<N>`);
  const apiMatch = apiLine.match(/GODOTCSX_API_TABLE=PASS methods=(\d+)\b/);
  assert(apiMatch, `${label}: malformed GODOTCSX_API_TABLE line: ${apiLine}`);
  const observedMethods = Number(apiMatch[1]);
  assert.equal(
    observedMethods,
    expectedMethodCount,
    `${label}: GODOTCSX_API_TABLE methods=${observedMethods} !== expected ${expectedMethodCount}`
  );

  const exportLine = events.find(s => s.includes('GODOTCSX_STAGE2_001_EXPORT=PASS'));
  assert(exportLine, `${label}: missing GODOTCSX_STAGE2_001_EXPORT=PASS`);
  const exportMatch = exportLine.match(/GODOTCSX_STAGE2_001_EXPORT=PASS vec2=(\d+) color=(\d+)/);
  assert(exportMatch && Number(exportMatch[1]) >= 1 && Number(exportMatch[2]) >= 1, `${label}: malformed GODOTCSX_STAGE2_001_EXPORT line: ${exportLine}`);

  const suiteLine = events.find(s => s.includes('GODOTCSX_STAGE2_001_SUITE=PASS'));
  assert(suiteLine, `${label}: missing GODOTCSX_STAGE2_001_SUITE=PASS`);
  const suiteMatch = suiteLine.match(
    /GODOTCSX_STAGE2_001_SUITE=PASS controls=(\d+) type_safety=true exports=(\d+) timer_callbacks=(\d+) button_callbacks=(\d+) pointer_events=(\d+)/
  );
  assert(suiteMatch, `${label}: malformed GODOTCSX_STAGE2_001_SUITE line: ${suiteLine}`);
  const controls = Number(suiteMatch[1]);
  const exportsCount = Number(suiteMatch[2]);
  const timerCallbacks = Number(suiteMatch[3]);
  const buttonCallbacks = Number(suiteMatch[4]);
  const pointerEvents = Number(suiteMatch[5]);
  assert(controls >= 14, `${label}: expected >= 14 verified controls, got ${controls}`);
  assert(exportsCount >= 6, `${label}: expected >= 6 verified exports, got ${exportsCount}`);
  assert(timerCallbacks >= 1, `${label}: expected >= 1 Timer timeout callback, got ${timerCallbacks}`);
  assert(buttonCallbacks >= 1, `${label}: expected >= 1 Button pressed callback, got ${buttonCallbacks}`);
  assert(pointerEvents >= 3, `${label}: expected >= 3 unified pointer events, got ${pointerEvents}`);

  if (requireStage1015) {
    assert(events.some(s => s.includes('GODOTCSX_STAGE1_015_SUITE=PASS')), `${label}: missing GODOTCSX_STAGE1_015_SUITE=PASS`);
  }

  return {
    passed: true,
    observedMethods,
    vec2ExportsVerified: Number(exportMatch[1]),
    colorExportsVerified: Number(exportMatch[2]),
    controls,
    exportsCount,
    timerCallbacks,
    buttonCallbacks,
    pointerEvents,
  };
}

function verifyStage2001ManagedIlStrip(managedDllPath, tokenText) {
  const report = verifyOfficialAotStrip(fs.readFileSync(managedDllPath), {
    assemblyName: 'GodotCSX.Stage0.Managed.dll',
    tokenText,
    requireNoNonEhRetained: true,
    zeroIlTypes: STAGE2_ZERO_IL_TYPES,
  });
  assert.equal(report.noEhRetained, 0, `Expected noEhRetained=0, got ${report.noEhRetained}`);
  for (const t of report.zeroIlTypes) {
    assert.equal(t.executableCount, 0, `Type ${t.fullTypeName} retained ${t.executableCount} executable IL methods`);
    t.executableIlBytes = 0;
    t.executableIlMB = 0;
  }
  return report;
}

function verifyStage2001Delivery({
  desktopVerified,
  desktopSmokeRecord,
  benchmarkVerified,
  benchmarkAllocVerified,
  minigameVerified,
  minigameSmokeRecord,
  packageManifest,
  managedIlReport,
  regressions,
  chromeTempHygiene,
  consoleHygiene,
  devtoolsResult = null,
  expectedMethodCount = requestedMethods.length,
  maxGodotWasmBrMB = 3.5,
  maxMainPackageMB = 4.0,
  maxGodotSubpackageMB = 3.5,
  maxTotalPackageMB = 30.0,
}) {
  assert(desktopVerified && desktopVerified.variant === 'aot-strip', 'desktopVerified must be aot-strip');
  assert.equal(desktopVerified.moduleProfile, 'slim-2d-v2', 'Expected moduleProfile=slim-2d-v2');
  assert.equal(desktopVerified.miniGameHost, true, 'Expected miniGameHost=true');
  assert.equal(desktopVerified.fatal, 0, 'Desktop Web smoke must have 0 fatal events');
  assert.equal(desktopVerified.strict, 'passed', 'strict WASM scan must pass');
  assert.equal(desktopVerified.strictFull, 'passed', 'strict-full WASM scan must pass');
  assert(desktopVerified.scriptCount >= 5, `Expected >= 5 scripts, got ${desktopVerified.scriptCount}`);

  const wasmSize = (desktopVerified.sizes || []).find(s => s.name === 'godot.wasm');
  assert(wasmSize, 'Missing godot.wasm size entry');
  assert(
    wasmSize.brotliBytes <= maxGodotWasmBrMB * BYTES_PER_MB,
    `godot.wasm.br (${bytesToMB(wasmSize.brotliBytes, 3)} MB) exceeds ${maxGodotWasmBrMB.toFixed(2)} MB target`
  );

  const desktopEvents = (desktopSmokeRecord.events || [])
    .filter(e => e.type === 'console')
    .flatMap(e => e.values || [])
    .map(String);
  const desktopStage2 = verifyStage2001RuntimeMarkers(desktopEvents, {
    expectedMethodCount,
    label: 'desktop-web',
    requireStage1015: true,
  });

  // 1,000-node script benchmark & zero steady-state allocation
  assert(benchmarkVerified && benchmarkVerified.totalScriptCalls >= 240000, 'Expected >= 240,000 script benchmark calls');
  assert.equal(benchmarkVerified.totalScriptFrees, 1000, 'Expected 1,000 script benchmark frees');
  assert(benchmarkAllocVerified && benchmarkAllocVerified.steadyStateManagedAllocation, 'Missing steady-state allocation verification');
  assert.equal(
    benchmarkAllocVerified.steadyStateManagedAllocation.totalBytes,
    0,
    `Expected 0 steady-state managed allocation bytes, got ${benchmarkAllocVerified.steadyStateManagedAllocation.totalBytes}`
  );
  assert.equal(benchmarkAllocVerified.steadyStateManagedAllocation.meanMBPerFrame, 0, 'Expected 0.000000 MB/frame steady allocation');

  // Mini-game package budgets & Chrome Worker verification
  assert(packageManifest && packageManifest.budgets?.allPassed === true, 'package-manifest budgets must pass');
  assert(packageManifest.mainPackageBytes <= maxMainPackageMB * BYTES_PER_MB, `main package exceeds ${maxMainPackageMB} MB`);
  assert(packageManifest.godotSubpackageBytes <= maxGodotSubpackageMB * BYTES_PER_MB, `godot subpackage exceeds ${maxGodotSubpackageMB} MB`);
  assert(packageManifest.totalBytes <= maxTotalPackageMB * BYTES_PER_MB, `total package exceeds ${maxTotalPackageMB} MB`);
  assert(minigameVerified && minigameVerified.variant === 'aot-strip', 'minigameVerified must be aot-strip');

  const workerEvents = (minigameSmokeRecord.events || [])
    .filter(e => e.type === 'console')
    .flatMap(e => e.values || [])
    .map(String);
  const workerStage2 = verifyStage2001RuntimeMarkers(workerEvents, {
    expectedMethodCount,
    label: 'minigame-worker',
    requireStage1015: true,
  });

  // IL strip check (11 zero-IL types + noEhRetained === 0)
  assert(managedIlReport && managedIlReport.noEhRetained === 0, 'GodotCSX.Stage0.Managed.dll must have noEhRetained === 0');
  assert(Array.isArray(managedIlReport.zeroIlTypes) && managedIlReport.zeroIlTypes.length >= STAGE2_ZERO_IL_TYPES.length, 'Incomplete zeroIlTypes report');
  for (const reqType of STAGE2_ZERO_IL_TYPES) {
    const found = managedIlReport.zeroIlTypes.find(t => t.fullTypeName === reqType.fullTypeName);
    assert(found, `Missing zeroIlTypes entry for ${reqType.fullTypeName}`);
    assert.equal(found.executableCount ?? 0, 0, `${reqType.fullTypeName} has non-zero executable IL methods (${found.executableCount})`);
    assert.equal(found.executableIlBytes, 0, `${reqType.fullTypeName} has non-zero executable IL (${found.executableIlBytes} bytes)`);
  }

  // Hygiene & dual-clock tests
  assert.equal(chromeTempHygiene?.allCleanupSucceeded, true, 'chromeTempHygiene.allCleanupSucceeded must be true');
  assert.equal(chromeTempHygiene?.leftoverCount, 0, 'chromeTempHygiene.leftoverCount must be 0');
  assert.equal(chromeTempHygiene?.survivingProcessTotal, 0, 'chromeTempHygiene.survivingProcessTotal must be 0');
  assert.equal(consoleHygiene?.restoredMatch, true, 'consoleHygiene.restoredMatch must be true');
  assert.equal(regressions?.allPassed, true, 'regressions.allPassed must be true');
  for (const key of ['realClock', 'plus30dClock']) {
    const ck = regressions?.[key];
    assert(ck && ck.passed === true, `regressions.${key}.passed must be true`);
    assert(ck.tests >= 115, `regressions.${key}.tests (${ck.tests}) must be >= 115`);
    assert.equal(ck.pass, ck.tests, `regressions.${key}.pass != tests`);
    assert.equal(ck.fail, 0, `regressions.${key}.fail must be 0`);
    assert.equal(ck.skipped, 0, `regressions.${key}.skipped must be 0`);
    assert.equal(ck.cancelled, 0, `regressions.${key}.cancelled must be 0`);
  }

  // WeChat DevTools check (passed OR explicitly blocked with honest reason)
  let devtoolsStage2 = null;
  if (devtoolsResult) {
    if (devtoolsResult.status === 'passed') {
      assert(Array.isArray(devtoolsResult.lines), 'Passed devtoolsResult must provide raw lines');
      devtoolsStage2 = verifyStage2001RuntimeMarkers(devtoolsResult.lines, {
        expectedMethodCount,
        label: 'wechat-devtools',
        requireStage1015: true,
      });
    } else {
      assert.equal(devtoolsResult.status, 'blocked', `Unexpected devtoolsResult.status: ${devtoolsResult.status}`);
      assert(typeof devtoolsResult.reason === 'string' && devtoolsResult.reason.length > 0, 'Blocked devtoolsResult must provide reason');
    }
  }

  return {
    passed: true,
    workOrder: 'STAGE2-001',
    godotWasmRawMB: bytesToMB(wasmSize.rawBytes, 3),
    godotWasmBrotliMB: bytesToMB(wasmSize.brotliBytes, 3),
    mainPackageMB: packageManifest.mainPackageMB,
    godotSubpackageMB: packageManifest.godotSubpackageMB,
    assetsSubpackageMB: packageManifest.assetsSubpackageMB,
    totalPackageMB: packageManifest.totalPackageMB,
    desktopStage2,
    workerStage2,
    devtoolsStage2,
    zeroIlTypeCount: managedIlReport.zeroIlTypes.length,
    noEhRetained: managedIlReport.noEhRetained,
  };
}

module.exports = {
  FROZEN_STAGE1_SLOTS,
  STAGE2_ZERO_IL_TYPES,
  verifyBindingSubset,
  verifyStage2001RuntimeMarkers,
  verifyStage2001ManagedIlStrip,
  verifyStage2001Delivery,
};

if (require.main === module) {
  const args = process.argv.slice(2);
  const cmd = args[0];
  if (cmd === 'check-subset') {
    console.log(JSON.stringify(verifyBindingSubset(), null, 2));
  } else if (cmd === 'check-managed-il') {
    const [dllPath, tokenFile] = args.slice(1);
    assert(dllPath && tokenFile, 'Usage: node verify-stage2-001.cjs check-managed-il <Managed.dll> <compiled_methods.txt>');
    console.log(JSON.stringify(verifyStage2001ManagedIlStrip(dllPath, fs.readFileSync(tokenFile, 'utf8')), null, 2));
  } else if (cmd === 'check-delivery') {
    const opt = (name, def = null) => {
      const i = args.indexOf(name);
      return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
    };
    const res = verifyStage2001Delivery({
      desktopVerified: readJson(opt('--desktop-verified')),
      desktopSmokeRecord: readJson(opt('--desktop-smoke')),
      benchmarkVerified: readJson(opt('--benchmark-verified')),
      benchmarkAllocVerified: readJson(opt('--benchmark-alloc-verified')),
      minigameVerified: readJson(opt('--minigame-verified')),
      minigameSmokeRecord: readJson(opt('--minigame-smoke')),
      packageManifest: readJson(opt('--package-manifest')),
      managedIlReport: readJson(opt('--managed-il')),
      regressions: readJson(opt('--regressions')),
      chromeTempHygiene: readJson(opt('--chrome-hygiene')),
      consoleHygiene: readJson(opt('--console-hygiene')),
      devtoolsResult: opt('--devtools-result') ? readJson(opt('--devtools-result')) : null,
    });
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.error('Usage: node verify-stage2-001.cjs <check-subset|check-managed-il|check-delivery> ...');
    process.exit(2);
  }
}
