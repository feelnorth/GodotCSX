'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { requestedMethods } = require('../../tools/godot-api-subset.cjs');
const { inspect, verifyOfficialAotStrip, verifyAotObjectSymbols } = require('./verify-cli-il.cjs');

const BYTES_PER_MB = 1048576;
const EXPECTED_API_METHOD_COUNT = requestedMethods.length;

const FORBIDDEN_STAGE0_PROBE_MARKERS = [
  'GODOTCSX_CHECK_MANAGED_CALL=',
  'GODOTCSX_CHECK_NODE2D=',
  'GODOTCSX_CHECK_HOT_RELOAD=',
  'GODOTCSX_STAGE1_015_SUITE=',
  'GODOTCSX_STAGE2_001_SUITE=',
  'GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=',
  'GODOTCSX_CHECK_SCRIPT_SCENE=',
];

const CORE_RUNTIME_ZERO_IL_TYPES = [
  { fullTypeName: 'GodotCSX.Stage0.ScriptExports', minMethods: 3, requiredMethods: ['Create', 'Set', 'Get'] },
  { fullTypeName: 'Godot.NodeScript', minMethods: 10, requiredMethods: ['.ctor', 'BindLifetime', 'MarkDisposed', '_Ready'] },
  { fullTypeName: 'Godot.ControlScript', minMethods: 1, requiredMethods: ['.ctor'] },
  { fullTypeName: 'Godot.PointerInputDispatcher', minMethods: 3, requiredMethods: ['Register', 'Unregister', 'Dispatch'] },
  { fullTypeName: 'Godot.AppLifecycleDispatcher', minMethods: 3, requiredMethods: ['Register', 'Unregister', 'Dispatch'] },
  { fullTypeName: 'Godot.SaveStorage', minMethods: 4, requiredMethods: ['IsValidSlotKey', 'WriteText', 'ReadText', 'Exists'] },
  { fullTypeName: 'Godot.GameConfig', minMethods: 2, requiredMethods: ['IsSafeResPath', 'ReadResText', 'ResFileExists'] },
  { fullTypeName: 'Godot.PlatformAudio', minMethods: 1, requiredMethods: ['PlaySfx'] },
];

function checkCommercialIlStrip({
  managedDir,
  tokensDir,
  exportsJsonPath,
  assemblyName,
  aotObjDir = null,
  llvmNmPath = null,
}) {
  const exportsMeta = JSON.parse(fs.readFileSync(exportsJsonPath, 'utf8').replace(/^\uFEFF/, ''));
  assert.equal(exportsMeta.schema, 2, 'script-exports.json must use schema=2');
  assert(Array.isArray(exportsMeta.scripts) && exportsMeta.scripts.length >= 1, 'script-exports.json must list >= 1 script');

  const mainDllPath = path.join(managedDir, `${assemblyName}.dll`);
  assert(fs.existsSync(mainDllPath), `Missing main commercial DLL: ${mainDllPath}`);
  const mainDllBytes = fs.readFileSync(mainDllPath);
  const inspectedMain = inspect(mainDllBytes);

  const tokenFileName = `${assemblyName.replace(/[^A-Za-z0-9]/g, '_')}_dll_compiled_methods.txt`;
  const mainTokenPath = path.join(tokensDir, tokenFileName);
  assert(fs.existsSync(mainTokenPath), `Missing AOT trim token manifest for ${assemblyName}: ${mainTokenPath}`);
  const mainTokenText = fs.readFileSync(mainTokenPath, 'utf8');

  const zeroIlSpecs = [];
  for (const s of exportsMeta.scripts) {
    zeroIlSpecs.push({
      fullTypeName: s.fullTypeName,
      minMethods: 1,
      requiredMethods: ['.ctor'],
    });
  }
  for (const spec of CORE_RUNTIME_ZERO_IL_TYPES) {
    zeroIlSpecs.push(spec);
  }
  // Include Node2DScript / ScriptInstance if retained by ILLink in this project.
  for (const optionalBase of ['Godot.Node2DScript', 'Godot.ScriptInstance']) {
    if (inspectedMain.allMethods.some(m => m.rva > 0 && m.fullTypeName === optionalBase)) {
      zeroIlSpecs.push({ fullTypeName: optionalBase, minMethods: 1, requiredMethods: ['.ctor'] });
    }
  }

  const mainReport = verifyOfficialAotStrip(mainDllBytes, {
    assemblyName: `${assemblyName}.dll`,
    tokenText: mainTokenText,
    requireNoNonEhRetained: false,
    zeroIlTypes: zeroIlSpecs,
  });
  assert.equal(mainReport.sharedRvaRetained, 0, `${assemblyName}.dll unexpectedly retained shared-RVA methods`);
  const nonEhMethods = mainReport.retainedMethods.filter(m => !m.hasEhClauses);
  const allowedJsonGenNonEh = nonEhMethods.filter(
    m => m.name === 'TryGetTypeInfoForRuntimeCustomConverter' && /JsonContext$/i.test(m.typeName || '') && m.codeSize <= 64
  );
  const unexpectedNonEh = nonEhMethods.filter(m => !allowedJsonGenNonEh.includes(m));
  assert.equal(
    unexpectedNonEh.length,
    0,
    `${assemblyName}.dll retains unexpected non-EH executable IL methods: ${unexpectedNonEh.map(m => `${m.fullName}=${m.codeSize}`).join(', ')}`
  );
  for (const t of mainReport.zeroIlTypes) {
    assert.equal(t.executableCount, 0, `Type ${t.fullTypeName} retained ${t.executableCount} executable IL methods`);
    t.executableIlBytes = 0;
    t.executableIlMB = 0;
  }

  // Cross-check all other stripped assemblies that have token manifests in tokensDir.
  const otherAssemblies = [];
  for (const tokFile of fs.readdirSync(tokensDir).filter(f => f.endsWith('_compiled_methods.txt')).sort()) {
    if (tokFile === tokenFileName) continue;
    const tokText = fs.readFileSync(path.join(tokensDir, tokFile), 'utf8');
    // Find corresponding DLL in managedDir by mangled name match
    const baseKey = tokFile.replace(/_dll_compiled_methods\.txt$/i, '');
    const matchingDll = fs.readdirSync(managedDir).find(f =>
      f.endsWith('.dll') && f.replace(/\.dll$/i, '').replace(/[^A-Za-z0-9]/g, '_') === baseKey
    );
    if (!matchingDll) continue;
    const rep = verifyOfficialAotStrip(fs.readFileSync(path.join(managedDir, matchingDll)), {
      assemblyName: matchingDll,
      tokenText: tokText,
      requireNoNonEhRetained: false,
      zeroIlTypes: [],
    });
    otherAssemblies.push({
      name: matchingDll,
      mvid: rep.mvid,
      methodsWithRva: rep.methodsWithRva,
      zeroLengthBodies: rep.zeroLengthBodies,
      inTokensButNotStripped: rep.inTokensButNotStripped,
      notInTokensButStripped: rep.notInTokensButStripped,
    });
  }

  let aotObjectSymbols = null;
  if (aotObjDir && llvmNmPath && fs.existsSync(llvmNmPath)) {
    const objPath = path.join(aotObjDir, `${assemblyName}.dll.o`);
    if (fs.existsSync(objPath)) {
      const prefix = assemblyName.replace(/[^A-Za-z0-9]/g, '_');
      const ehRetainedMethods = mainReport.retainedMethods.filter(m => m.hasEhClauses);
      aotObjectSymbols = verifyAotObjectSymbols(objPath, ehRetainedMethods, llvmNmPath, prefix, {
        wrapperClassPrefix: 'GodotCSX_Runtime_RuntimeExports',
        requiredWrappers: [
          'Initialize',
          'PumpMainLoop',
          'GetAllocatedBytesForCurrentThread',
          'CreateScriptInstance',
          'SetScriptProperty',
          'GetScriptProperty',
          'NotifyScriptInstance',
          'FreeScriptInstance',
          'CallScriptInstance',
          'OnPointerInput',
          'OnAppLifecycle',
        ],
        forbiddenSubstrings: ['Stage0Exports', 'CreatePlayer', 'RunHotReload'],
      });
    }
  }

  return {
    ...mainReport,
    allowedJsonSourceGenOpenGenericCount: allowedJsonGenNonEh.length,
    unexpectedNonEhRetained: unexpectedNonEh.length,
    otherAssembliesCount: otherAssemblies.length,
    otherAssemblies,
    aotObjectSymbols,
  };
}

function extractLines(recordOrLines) {
  if (Array.isArray(recordOrLines)) return recordOrLines.map(String);
  if (recordOrLines && Array.isArray(recordOrLines.lines)) return recordOrLines.lines.map(String);
  if (recordOrLines && Array.isArray(recordOrLines.events)) {
    return recordOrLines.events
      .filter(e => e.type === 'console')
      .flatMap(e => e.values || [])
      .map(String);
  }
  throw new Error('Expected lines array or smoke record with events/lines.');
}

function verifyCommercialRuntimeLines(recordOrLines, options = {}) {
  const {
    label = 'commercial',
    expectedMethodCount = EXPECTED_API_METHOD_COUNT,
    expectedConfigVersion = 1,
    expectedMultiplier = 1.0,
    expectedSession = 1,
    expectedLoadedPrev = 0,
    expectedBestScore = null,
    requireLifecycle = false,
    expectedDataPatchStatus = null,
  } = options;

  const lines = extractLines(recordOrLines);
  const failLines = lines.filter(l => /GODOTCSX_\S*=FAIL\b/.test(l));
  assert.equal(failLines.length, 0, `${label}: fatal FAIL markers found: ${failLines.join('; ')}`);

  for (const forbidden of FORBIDDEN_STAGE0_PROBE_MARKERS) {
    assert(
      !lines.some(l => l.includes(forbidden)),
      `${label}: commercial runtime leaked internal Stage 0/1 test probe marker '${forbidden}'`
    );
  }

  assert(lines.some(l => l.includes('GODOTCSX_COMMERCIAL_MODE=PASS')), `${label}: missing GODOTCSX_COMMERCIAL_MODE=PASS`);
  assert(lines.some(l => l.includes('GODOTCSX_GODOT_BINDINGS=PASS')), `${label}: missing GODOTCSX_GODOT_BINDINGS=PASS`);
  assert(lines.some(l => l.includes('GODOTCSX_MONO_UNMANAGED_ENTRY=PASS')), `${label}: missing GODOTCSX_MONO_UNMANAGED_ENTRY=PASS`);
  assert(lines.some(l => l.includes('GODOTCSX_GODOT_HOST_BOOT=PASS')), `${label}: missing GODOTCSX_GODOT_HOST_BOOT=PASS`);
  assert(lines.some(l => l.includes('GODOTCSX_FIRST_FRAME=PASS')), `${label}: missing GODOTCSX_FIRST_FRAME=PASS`);

  const apiLine = lines.find(l => l.includes('GODOTCSX_API_TABLE=PASS methods='));
  assert(apiLine, `${label}: missing GODOTCSX_API_TABLE=PASS methods=<N>`);
  const apiMatch = apiLine.match(/GODOTCSX_API_TABLE=PASS methods=(\d+)\b/);
  assert(apiMatch, `${label}: malformed API table line: ${apiLine}`);
  const observedMethods = Number(apiMatch[1]);
  assert.equal(observedMethods, expectedMethodCount, `${label}: API methods=${observedMethods} !== ${expectedMethodCount}`);

  const aotLine = lines.find(l => l.includes('GODOTCSX_AOT_REGISTERED_COUNT='));
  assert(aotLine && /managed=1\b/.test(aotLine), `${label}: missing AOT registration with managed=1 (${aotLine || 'missing'})`);

  assert(
    lines.some(l => l.includes('GODOTCSX_COMMERCIAL_CONTROLLER=PASS zero_export=true subdir=true')),
    `${label}: missing subdirectory zero-export controller marker`
  );
  assert(lines.some(l => l.includes('GODOTCSX_COMMERCIAL_APP_READY=PASS')), `${label}: missing GODOTCSX_COMMERCIAL_APP_READY=PASS`);

  const cfgLine = lines.find(l => l.includes('GODOTCSX_COMMERCIAL_CONFIG=PASS '));
  assert(cfgLine, `${label}: missing GODOTCSX_COMMERCIAL_CONFIG=PASS`);
  const cfgMatch = cfgLine.match(/version=(\d+)\s+multiplier=([0-9.]+)\s+banner=(\S+)/);
  assert(cfgMatch, `${label}: malformed GODOTCSX_COMMERCIAL_CONFIG line: ${cfgLine}`);
  const observedConfigVersion = Number(cfgMatch[1]);
  const observedMultiplier = Number(cfgMatch[2]);
  assert.equal(observedConfigVersion, expectedConfigVersion, `${label}: configVersion=${observedConfigVersion} !== ${expectedConfigVersion}`);
  assert(Math.abs(observedMultiplier - expectedMultiplier) < 1e-4, `${label}: multiplier=${observedMultiplier} !== ${expectedMultiplier}`);

  const saveLine = lines.find(l => l.includes('GODOTCSX_COMMERCIAL_SAVE=PASS '));
  assert(saveLine, `${label}: missing GODOTCSX_COMMERCIAL_SAVE=PASS`);
  const saveMatch = saveLine.match(/session=(\d+)\s+loaded_prev=([01])\s+best_score=(\d+)\s+level=(\d+)\s+player=(.+)$/);
  assert(saveMatch, `${label}: malformed GODOTCSX_COMMERCIAL_SAVE line: ${saveLine}`);
  const observedSession = Number(saveMatch[1]);
  const observedLoadedPrev = Number(saveMatch[2]);
  const observedBestScore = Number(saveMatch[3]);
  const observedLevel = Number(saveMatch[4]);
  const observedPlayer = saveMatch[5].trim();
  assert.equal(observedSession, expectedSession, `${label}: save session=${observedSession} !== ${expectedSession}`);
  assert.equal(observedLoadedPrev, expectedLoadedPrev, `${label}: save loaded_prev=${observedLoadedPrev} !== ${expectedLoadedPrev}`);
  if (expectedBestScore !== null) {
    assert.equal(observedBestScore, expectedBestScore, `${label}: save best_score=${observedBestScore} !== ${expectedBestScore}`);
  }

  let lifecycleVerified = false;
  if (requireLifecycle) {
    const hasPause = lines.some(l => l.includes('GODOTCSX_COMMERCIAL_LIFECYCLE=PASS paused=1'));
    const hasResume = lines.some(l => l.includes('GODOTCSX_COMMERCIAL_LIFECYCLE=PASS paused=0'));
    const hasCtrlPause = lines.some(l => l.includes('GODOTCSX_COMMERCIAL_CONTROLLER_LIFECYCLE=PASS paused=1'));
    const hasCtrlResume = lines.some(l => l.includes('GODOTCSX_COMMERCIAL_CONTROLLER_LIFECYCLE=PASS paused=0'));
    assert(hasPause && hasResume && hasCtrlPause && hasCtrlResume, `${label}: missing _OnAppLifecycle pause/resume callbacks`);
    lifecycleVerified = true;
  }

  let dataPatchVerified = null;
  if (expectedDataPatchStatus === 'APPLIED') {
    assert(lines.some(l => l.includes('GODOTCSX_DATA_PATCH=APPLIED')), `${label}: expected GODOTCSX_DATA_PATCH=APPLIED`);
    assert(lines.some(l => l.includes('GODOTCSX_DATA_PATCH_MOUNT=PASS')), `${label}: expected GODOTCSX_DATA_PATCH_MOUNT=PASS`);
    dataPatchVerified = 'APPLIED';
  } else if (expectedDataPatchStatus === 'FALLBACK_BASE') {
    assert(lines.some(l => l.includes('GODOTCSX_DATA_PATCH=FALLBACK_BASE')), `${label}: expected GODOTCSX_DATA_PATCH=FALLBACK_BASE`);
    assert(!lines.some(l => l.includes('GODOTCSX_DATA_PATCH_MOUNT=PASS')), `${label}: tampered patch must NOT mount`);
    dataPatchVerified = 'FALLBACK_BASE';
  }

  return {
    passed: true,
    observedMethods,
    configVersion: observedConfigVersion,
    multiplier: observedMultiplier,
    banner: cfgMatch[3],
    session: observedSession,
    loadedPrev: observedLoadedPrev,
    bestScore: observedBestScore,
    level: observedLevel,
    player: observedPlayer,
    lifecycleVerified,
    dataPatchVerified,
  };
}

function verifyStage2002Delivery({
  commercialBuildManifest,
  editorVerify,
  desktopSession1,
  desktopSession2,
  workerSession1,
  workerSession2Patched,
  workerSession3Tampered,
  devtoolsResult = null,
  regressions,
  chromeTempHygiene,
  consoleHygiene,
  maxGodotWasmBrMB = 3.5,
  maxMainPackageMB = 4.0,
  maxGodotSubpackageMB = 3.5,
  maxTotalPackageMB = 30.0,
}) {
  assert(commercialBuildManifest && commercialBuildManifest.variant === 'aot-strip', 'Commercial build must use variant=aot-strip');
  assert.equal(commercialBuildManifest.moduleProfile, 'slim-2d-v2', 'Commercial build must use moduleProfile=slim-2d-v2');
  assert.equal(commercialBuildManifest.compilerAndTrimWarnings, 0, 'Commercial build must have 0 compiler/trim warnings');
  assert.equal(commercialBuildManifest.strictScan, 'passed', 'strict WASM scan must pass');
  assert.equal(commercialBuildManifest.strictFullScan, 'passed', 'strict-full WASM scan must pass');
  assert(commercialBuildManifest.ilStrip?.passed === true, 'Commercial IL strip gate must pass');
  assert.equal(commercialBuildManifest.ilStrip?.unexpectedNonEhRetained ?? commercialBuildManifest.ilStrip?.noEhRetained, 0, 'Commercial IL strip must have unexpectedNonEhRetained === 0');
  assert(commercialBuildManifest.scriptCount >= 2, 'Commercial project must include >= 2 scripts (with export + zero-export subdir)');

  const sizes = commercialBuildManifest.sizesMB || {};
  assert(sizes.godotWasmBrotliMB <= maxGodotWasmBrMB, `godot.wasm.br (${sizes.godotWasmBrotliMB} MB) exceeds ${maxGodotWasmBrMB} MB`);
  assert(sizes.mainPackageMB <= maxMainPackageMB, `mainPackageMB (${sizes.mainPackageMB} MB) exceeds ${maxMainPackageMB} MB`);
  assert(sizes.godotSubpackageMB <= maxGodotSubpackageMB, `godotSubpackageMB (${sizes.godotSubpackageMB} MB) exceeds ${maxGodotSubpackageMB} MB`);
  assert(sizes.totalPackageMB <= maxTotalPackageMB, `totalPackageMB (${sizes.totalPackageMB} MB) exceeds ${maxTotalPackageMB} MB`);

  assert(editorVerify && editorVerify.passed === true, 'Standard Godot 4.6.2 Editor verification must pass');

  const d1 = verifyCommercialRuntimeLines(desktopSession1, {
    label: 'desktop-session-1',
    expectedConfigVersion: 1,
    expectedMultiplier: 1.0,
    expectedSession: 1,
    expectedLoadedPrev: 0,
  });
  const d2 = verifyCommercialRuntimeLines(desktopSession2, {
    label: 'desktop-session-2-reload',
    expectedConfigVersion: 1,
    expectedMultiplier: 1.0,
    expectedSession: 2,
    expectedLoadedPrev: 1,
    expectedBestScore: d1.bestScore,
  });
  assert.equal(d2.player, d1.player, 'Desktop reload player name mismatch');
  assert.equal(d2.level, d1.level, 'Desktop reload level mismatch');

  const w1 = verifyCommercialRuntimeLines(workerSession1, {
    label: 'worker-session-1-base',
    expectedConfigVersion: 1,
    expectedMultiplier: 1.0,
    expectedSession: 1,
    expectedLoadedPrev: 0,
    requireLifecycle: true,
  });
  const w2 = verifyCommercialRuntimeLines(workerSession2Patched, {
    label: 'worker-session-2-patched-v2',
    expectedConfigVersion: 2,
    expectedMultiplier: 2.5,
    expectedSession: 2,
    expectedLoadedPrev: 1,
    expectedDataPatchStatus: 'APPLIED',
  });
  assert(w2.bestScore > w1.bestScore, `Patched v2 multiplier should raise bestScore (${w1.bestScore} -> ${w2.bestScore})`);

  const w3 = verifyCommercialRuntimeLines(workerSession3Tampered, {
    label: 'worker-session-3-tampered',
    expectedConfigVersion: 1,
    expectedMultiplier: 1.0,
    expectedSession: 3,
    expectedLoadedPrev: 1,
    expectedDataPatchStatus: 'FALLBACK_BASE',
  });

  let devtoolsVerified = null;
  if (devtoolsResult) {
    if (devtoolsResult.status === 'passed') {
      assert(Array.isArray(devtoolsResult.lines), 'Passed devtoolsResult must provide raw lines');
      devtoolsVerified = verifyCommercialRuntimeLines(devtoolsResult.lines, {
        label: 'wechat-devtools-commercial',
        expectedConfigVersion: 1,
        expectedMultiplier: 1.0,
        expectedSession: devtoolsResult.expectedSession ?? 1,
        expectedLoadedPrev: devtoolsResult.expectedLoadedPrev ?? 0,
      });
    } else {
      assert.equal(devtoolsResult.status, 'blocked', `Unexpected devtoolsResult.status: ${devtoolsResult.status}`);
      assert(typeof devtoolsResult.reason === 'string' && devtoolsResult.reason.length > 0, 'Blocked devtoolsResult must provide reason');
    }
  }

  assert.equal(chromeTempHygiene?.allCleanupSucceeded, true, 'chromeTempHygiene.allCleanupSucceeded must be true');
  assert.equal(chromeTempHygiene?.leftoverCount, 0, 'chromeTempHygiene.leftoverCount must be 0');
  assert.equal(chromeTempHygiene?.survivingProcessTotal, 0, 'chromeTempHygiene.survivingProcessTotal must be 0');
  assert.equal(consoleHygiene?.restoredMatch, true, 'consoleHygiene.restoredMatch must be true');

  assert.equal(regressions?.allPassed, true, 'regressions.allPassed must be true');
  assert.equal(regressions?.minigameHostRegressionPassed, true, 'minigameHostRegressionPassed must be true');
  assert.equal(regressions?.wasmScannerRegressionPassed, true, 'wasmScannerRegressionPassed must be true');
  for (const key of ['realClock', 'plus30dClock']) {
    const ck = regressions?.[key];
    assert(ck && ck.passed === true, `regressions.${key}.passed must be true`);
    assert(ck.tests >= 120, `regressions.${key}.tests (${ck.tests}) must be >= 120`);
    assert.equal(ck.pass, ck.tests, `regressions.${key}.pass != tests`);
    assert.equal(ck.fail, 0, `regressions.${key}.fail must be 0`);
    assert.equal(ck.skipped, 0, `regressions.${key}.skipped must be 0`);
    assert.equal(ck.cancelled, 0, `regressions.${key}.cancelled must be 0`);
  }

  return {
    passed: true,
    workOrder: 'STAGE2-002',
    sizesMB: sizes,
    desktop: { session1: d1, session2: d2 },
    worker: { session1: w1, session2Patched: w2, session3Tampered: w3 },
    devtools: devtoolsVerified,
  };
}

module.exports = {
  FORBIDDEN_STAGE0_PROBE_MARKERS,
  CORE_RUNTIME_ZERO_IL_TYPES,
  checkCommercialIlStrip,
  verifyCommercialRuntimeLines,
  verifyStage2002Delivery,
};

if (require.main === module) {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const opt = name => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : null;
  };
  const readJson = p => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));

  if (cmd === 'check-commercial-il') {
    const res = checkCommercialIlStrip({
      managedDir: opt('--managed-dir'),
      tokensDir: opt('--tokens-dir'),
      exportsJsonPath: opt('--exports-json'),
      assemblyName: opt('--assembly'),
      aotObjDir: opt('--aot-obj-dir'),
      llvmNmPath: opt('--llvm-nm'),
    });
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === 'check-delivery') {
    const dtPath = opt('--devtools-result');
    const res = verifyStage2002Delivery({
      commercialBuildManifest: readJson(opt('--build-manifest')),
      editorVerify: readJson(opt('--editor-verify')),
      desktopSession1: readJson(opt('--desktop-s1')),
      desktopSession2: readJson(opt('--desktop-s2')),
      workerSession1: readJson(opt('--worker-s1')),
      workerSession2Patched: readJson(opt('--worker-s2-patched')),
      workerSession3Tampered: readJson(opt('--worker-s3-tampered')),
      devtoolsResult: dtPath && fs.existsSync(dtPath) ? readJson(dtPath) : null,
      regressions: readJson(opt('--regressions')),
      chromeTempHygiene: readJson(opt('--chrome-hygiene')),
      consoleHygiene: readJson(opt('--console-hygiene')),
    });
    console.log(JSON.stringify(res, null, 2));
  } else {
    throw new Error('Usage: node verify-stage2-002.cjs <check-commercial-il|check-delivery> ...');
  }
}
