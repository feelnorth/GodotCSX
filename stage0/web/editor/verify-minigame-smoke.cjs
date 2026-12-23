'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const assert = require('node:assert/strict');
const { verifyAotRuntime } = require('./verify-aot-runtime.cjs');
const { bytesToMB } = require('./verify-script-benchmark.cjs');

const BYTES_PER_MB = 1048576;
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

const HOST_REQUIRED_MARKERS = [
  'GODOTCSX_SUBPACKAGE_GODOT=PASS',
  'GODOTCSX_SUBPACKAGE_ASSETS=PASS',
  'GODOTCSX_WX_WASM_PATH=PASS',
  'GODOTCSX_MINIGAME_WASM=PASS',
  'GODOTCSX_MINIGAME_PCK=PASS',
  'GODOTCSX_MINIGAME_TOUCH=PASS',
  'GODOTCSX_MINIGAME_HOST=PASS',
];

const STAGE1_SCRIPT_MARKERS = [
  'GODOTCSX_CHECK_SCRIPT_SCENE=PASS',
  'GODOTCSX_CHECK_SCRIPT_INSTANCE=PASS',
  'GODOTCSX_CHECK_SCRIPT_INIT=PASS',
  'GODOTCSX_CHECK_SCRIPT_GET=PASS',
  'GODOTCSX_CHECK_SCRIPT_SET=PASS',
  'GODOTCSX_CHECK_SCRIPT_NOTIFICATION=PASS',
  'GODOTCSX_CHECK_SCRIPT_PROCESS=PASS',
  'GODOTCSX_CHECK_SCRIPT_PROPERTIES=PASS',
  'GODOTCSX_CHECK_CSHARP_NODE_INSTANTIATE=PASS',
  'GODOTCSX_CHECK_CSHARP_NODE_SCRIPT=PASS',
  'GODOTCSX_CHECK_SCRIPT_FREE=PASS',
  'GODOTCSX_CHECK_SCRIPT_LIFETIME=PASS',
  'GODOTCSX_CHECK_HUD_INIT=PASS',
  'GODOTCSX_CHECK_HUD_READY=PASS',
  'GODOTCSX_CHECK_CONTROL_API=PASS',
  'GODOTCSX_CHECK_HUD_NOTIFICATION=PASS',
  'GODOTCSX_CHECK_HUD_PROCESS=PASS',
  'GODOTCSX_CHECK_GAMESTATE_INIT=PASS',
  'GODOTCSX_CHECK_GAMESTATE_READY=PASS',
  'GODOTCSX_CHECK_GAMESTATE_NOTIFICATION=PASS',
  'GODOTCSX_CHECK_GAMESTATE_PROCESS=PASS',
  'GODOTCSX_CHECK_BASE_TYPE_MISMATCH=PASS',
  'GODOTCSX_CHECK_INT_BOUNDARY=PASS',
  'GODOTCSX_CHECK_MULTI_SCRIPT_ISOLATION=PASS',
  'GODOTCSX_CHECK_COLLECTIBLE_INIT=PASS',
  'GODOTCSX_CHECK_COLLECTIBLE_READY=PASS',
  'GODOTCSX_CHECK_COLLECTIBLE_NOTIFICATION=PASS',
  'GODOTCSX_CHECK_COLLECTIBLE_PROCESS=PASS',
  'GODOTCSX_CHECK_SUBSCENE_SIGNAL=PASS',
  'GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS',
];

function getRequiredStage1Markers(variant) {
  return [
    'GODOTCSX_CHECK_MANAGED_CALL=PASS',
    'GODOTCSX_CHECK_EXCEPTION=PASS',
    'GODOTCSX_CHECK_TASK_DELAY=PASS',
    'GODOTCSX_ENGINE=PASS',
    'GODOTCSX_FIRST_FRAME=PASS',
    'GODOTCSX_MONO_UNMANAGED_ENTRY=PASS',
    'GODOTCSX_CHECK_NODE2D=PASS',
    'GODOTCSX_CHECK_GET_NAME=PASS',
    'GODOTCSX_CHECK_IS_INSIDE_TREE=PASS',
    'GODOTCSX_CHECK_NODE2D_PROCESS=PASS',
    'GODOTCSX_CHECK_SIGNAL_EMIT=PASS',
    'GODOTCSX_CHECK_SIGNAL_CONNECT=PASS',
    'GODOTCSX_CHECK_EXPORT_FIELD=PASS',
    'GODOTCSX_CHECK_TIMER_SIGNAL=PASS',
    variant === 'aot-strip' ? 'GODOTCSX_HOT_RELOAD=DISABLED_AOT_STRIP' : 'GODOTCSX_CHECK_HOT_RELOAD=PASS',
    ...STAGE1_SCRIPT_MARKERS,
  ];
}

function verifyMiniGameSmoke({
  smokeRecord,
  packageManifest,
  buildManifest,
  templateHashes,
  webDir = null,
  packageDir = null,
  maxMainMB = 4.0,
  maxGodotSubpackageMB = 5.0,
  maxTotalMB = 30.0,
}) {
  assert(smokeRecord && typeof smokeRecord === 'object', 'Missing mini-game smoke record');
  assert(packageManifest && typeof packageManifest === 'object', 'Missing package-manifest.json');
  assert(buildManifest && typeof buildManifest === 'object', 'Missing build-manifest.json');
  assert(Array.isArray(templateHashes) && templateHashes.length >= 3, 'Expected template-hashes.json with godot.js, godot.wasm, godot.runtime.js');

  const variant = buildManifest.variant;
  assert(['interpreter', 'aot', 'aot-strip'].includes(variant), `Invalid variant: ${variant}`);
  const moduleProfile = buildManifest.moduleProfile || 'default';
  const expectedRoute = `net10-${variant}-eh-js`;
  const runtimeVariant = variant === 'interpreter' ? 'INTERPRETER' : 'AOT';

  assert.equal(Boolean(buildManifest.miniGameHost), true, 'build-manifest.json must record miniGameHost=true');
  assert.equal(smokeRecord.route, expectedRoute, `Mini-game smoke route mismatch: ${smokeRecord.route} !== ${expectedRoute}`);
  assert.equal(Boolean(smokeRecord.aotStrip), variant === 'aot-strip', 'Mini-game smoke aotStrip flag mismatches build variant');
  assert.equal(smokeRecord.error || null, null, `Mini-game smoke reported error: ${smokeRecord.error}`);
  assert(Array.isArray(smokeRecord.fatalEvents) && smokeRecord.fatalEvents.length === 0, `Mini-game smoke had fatal events: ${JSON.stringify(smokeRecord.fatalEvents)}`);

  const nonFaviconFailures = (smokeRecord.failedRequests || []).filter(req => {
    try {
      return path.basename(new URL(req.url).pathname) !== 'favicon.ico';
    } catch {
      return true;
    }
  });
  assert.equal(nonFaviconFailures.length, 0, `Mini-game smoke had failed requests: ${JSON.stringify(nonFaviconFailures)}`);

  // Verify package budgets & manifest MB fields.
  assert.equal(packageManifest.wasmDecompressedMatchesRaw, true, 'package-manifest.json must verify wasmDecompressedMatchesRaw=true');
  assert(packageManifest.budgets && packageManifest.budgets.allPassed === true, 'package-manifest.json budgets must pass');
  assert(packageManifest.mainPackageBytes <= maxMainMB * BYTES_PER_MB, `Main package (${bytesToMB(packageManifest.mainPackageBytes, 3)} MB) exceeds ${maxMainMB.toFixed(2)} MB`);
  assert(packageManifest.godotSubpackageBytes <= maxGodotSubpackageMB * BYTES_PER_MB, `godot subpackage (${bytesToMB(packageManifest.godotSubpackageBytes, 3)} MB) exceeds ${maxGodotSubpackageMB.toFixed(2)} MB`);
  assert(packageManifest.totalBytes <= maxTotalMB * BYTES_PER_MB, `Total package (${bytesToMB(packageManifest.totalBytes, 3)} MB) exceeds ${maxTotalMB.toFixed(2)} MB`);
  assert.equal(packageManifest.mainPackageMB, bytesToMB(packageManifest.mainPackageBytes, 3));
  assert.equal(packageManifest.godotSubpackageMB, bytesToMB(packageManifest.godotSubpackageBytes, 3));
  assert.equal(packageManifest.assetsSubpackageMB, bytesToMB(packageManifest.assetsSubpackageBytes, 3));
  assert.equal(packageManifest.totalPackageMB, bytesToMB(packageManifest.totalBytes, 3));

  assert(packageManifest.pckInspection, 'package-manifest.json missing pckInspection');
  assert.equal(packageManifest.pckInspection.containsCSharpSources, false, 'Mini-game PCK must not contain .cs sources');
  assert.equal(packageManifest.pckInspection.containsEditorScene, true, 'Mini-game PCK must contain editor_scene.tscn');
  assert.equal(packageManifest.pckInspection.containsCollectibleScene, true, 'Mini-game PCK must contain scenes/collectible_item.tscn');
  assert.equal(packageManifest.pckInspection.scenesConvertedCleanly, true, 'Mini-game PCK scenes must be converted cleanly');
  if (variant === 'aot-strip') {
    assert.equal(packageManifest.pckInspection.containsPatchDll, false, 'aot-strip mini-game PCK must not contain hot-reload/patch.dll');
  } else {
    assert.equal(packageManifest.pckInspection.containsPatchDll, true, `${variant} mini-game PCK must contain hot-reload/patch.dll`);
  }

  // Cross-check godot.wasm.br decompressed SHA-256 and godot.runtime.js SHA-256 against template-hashes.json (and disk if provided).
  const findTemplateHash = fileName => {
    const matches = templateHashes.filter(entry => path.basename(entry.path) === fileName);
    assert.equal(matches.length, 1, `Expected one template-hashes.json entry for ${fileName}`);
    return matches[0].sha256.toLowerCase();
  };
  const templateWasmSha = findTemplateHash('godot.wasm');
  const templateRuntimeJsSha = findTemplateHash('godot.runtime.js');

  assert(smokeRecord.packageVerification, 'smokeRecord missing packageVerification');
  assert.equal(smokeRecord.packageVerification.wasmDecompressedMatchesWeb, true, 'Packaged godot.wasm.br decompressed bytes did not match web/godot.wasm');
  assert.equal(smokeRecord.packageVerification.pckMatchesWeb, true, 'Packaged godot.pck did not match web/godot.pck');
  assert.equal(
    smokeRecord.packageVerification.packageWasmDecompressedSha256.toLowerCase(),
    templateWasmSha,
    'Packaged godot.wasm.br decompressed SHA-256 does not match template-hashes.json godot.wasm'
  );
  assert.equal(
    packageManifest.wasmDecompressedSha256.toLowerCase(),
    templateWasmSha,
    'package-manifest.json wasmDecompressedSha256 does not match template-hashes.json godot.wasm'
  );
  assert.equal(
    smokeRecord.packageVerification.webRuntimeJsSha256.toLowerCase(),
    templateRuntimeJsSha,
    'web/godot.runtime.js SHA-256 does not match template-hashes.json godot.runtime.js'
  );

  if (webDir && packageDir) {
    const diskWasm = fs.readFileSync(path.join(webDir, 'godot.wasm'));
    const diskWasmBr = fs.readFileSync(path.join(packageDir, 'subpackage', 'godot', 'godot.wasm.br'));
    const diskDecompressed = zlib.brotliDecompressSync(diskWasmBr);
    assert.equal(sha256(diskWasm), templateWasmSha, 'On-disk web/godot.wasm does not match template-hashes.json');
    assert.equal(sha256(diskDecompressed), templateWasmSha, 'On-disk subpackage/godot/godot.wasm.br decompressed SHA-256 does not match template-hashes.json');
    assert(diskDecompressed.equals(diskWasm), 'On-disk godot.wasm.br does not decompress identically to web/godot.wasm');

    const diskPkgPck = fs.readFileSync(path.join(packageDir, 'subpackage', 'assets', 'godot.pck'));
    const diskWebPck = fs.readFileSync(path.join(webDir, 'godot.pck'));
    assert(diskPkgPck.equals(diskWebPck), 'On-disk subpackage/assets/godot.pck differs from web/godot.pck');

    const diskRuntimeJs = fs.readFileSync(path.join(webDir, 'godot.runtime.js'));
    assert.equal(sha256(diskRuntimeJs), templateRuntimeJsSha, 'On-disk web/godot.runtime.js does not match template-hashes.json');
  }

  // Verify worker checks & console markers.
  assert(smokeRecord.checks && Object.values(smokeRecord.checks).every(v => v === true), `Mini-game worker checks failed: ${JSON.stringify(smokeRecord.checks)}`);
  const events = (smokeRecord.events || []).filter(e => e.type === 'console').flatMap(e => e.values ?? []).map(String);

  for (const marker of HOST_REQUIRED_MARKERS) {
    assert(events.some(msg => msg.includes(marker)), `Missing mini-game host marker: ${marker}`);
  }
  const requiredStage1 = getRequiredStage1Markers(variant);
  for (const marker of requiredStage1) {
    assert(events.some(msg => msg.includes(marker)), `Missing Stage 1 marker in mini-game worker: ${marker}`);
  }

  if (variant === 'aot-strip') {
    assert(events.includes('GODOTCSX_HOT_RELOAD=DISABLED_AOT_STRIP'), 'aot-strip mini-game worker must emit GODOTCSX_HOT_RELOAD=DISABLED_AOT_STRIP');
    assert(!events.some(msg => msg.includes('GODOTCSX_CHECK_HOT_RELOAD=PASS')), 'aot-strip mini-game worker must NOT emit GODOTCSX_CHECK_HOT_RELOAD=PASS');
  } else {
    assert(events.some(msg => msg === 'GODOTCSX_CHECK_HOT_RELOAD=PASS result=42'), `${variant} mini-game worker must pass hot-reload check`);
  }

  for (const supp of [
    'GODOTCSX_API_TABLE=PASS methods=38 ',
    'GODOTCSX_CHECK_EXPORT_PROPERTY=PASS',
    'GODOTCSX_CHECK_SCRIPT_REVERT=PASS',
    'GODOTCSX_CHECK_SCRIPT_CALL=PASS',
    `GODOTCSX_CHECK_${runtimeVariant}_SIGNAL=PASS`,
    `GODOTCSX_CHECK_${runtimeVariant}_EXPORT=PASS`,
    'GODOTCSX_CHECK_SCENE_INSTANTIATE=PASS',
  ]) {
    assert(events.some(msg => msg.includes(supp)), `Missing supplemental Stage 1 marker in mini-game worker: ${supp}`);
  }
  if (variant !== 'interpreter') {
    assert(events.includes('GODOTCSX_CHECK_AOT_SCENE=PASS'), 'AOT mini-game worker must emit GODOTCSX_CHECK_AOT_SCENE=PASS');
  }

  assert(events.some(msg => msg.startsWith('GODOTCSX_CHECK_CONTROL_API=PASS size=320x96 visible=')), 'Missing Control API marker in mini-game worker');
  assert(events.includes('GODOTCSX_CHECK_SUBSCENE_SIGNAL=PASS bonus=150 item=gem-💎'), 'Missing sub-scene Signal marker in mini-game worker');
  assert(events.includes('GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS'), 'Missing sub-scene QueueFree marker in mini-game worker');

  const nativeEntryLine = events.find(msg => msg.startsWith('GODOTCSX_NATIVE_ENTRY_VERIFIED='));
  assert(nativeEntryLine, 'Missing GODOTCSX_NATIVE_ENTRY_VERIFIED in mini-game worker');
  const nativeMatch = nativeEntryLine.match(/^GODOTCSX_NATIVE_ENTRY_VERIFIED=PASS create=(\d+) set=(\d+) get=(\d+) call=(\d+) free=(\d+)$/);
  assert(nativeMatch, `Malformed GODOTCSX_NATIVE_ENTRY_VERIFIED marker: ${nativeEntryLine}`);
  const nativeEntryVerified = {
    marker: nativeEntryLine,
    create: Number(nativeMatch[1]),
    set: Number(nativeMatch[2]),
    get: Number(nativeMatch[3]),
    call: Number(nativeMatch[4]),
    free: Number(nativeMatch[5]),
  };
  assert(nativeEntryVerified.create >= 6, 'Expected >= 6 ScriptInstance creations in mini-game worker');
  assert(nativeEntryVerified.set >= 12, 'Expected >= 12 ScriptInstance sets in mini-game worker');
  assert(nativeEntryVerified.get >= 24, 'Expected >= 24 ScriptInstance gets in mini-game worker');
  assert(nativeEntryVerified.call >= 6, 'Expected >= 6 ScriptInstance calls in mini-game worker');
  assert(nativeEntryVerified.free >= 3, 'Expected >= 3 ScriptInstance frees in mini-game worker');

  const registrations = Array.isArray(buildManifest.aotModules) ? buildManifest.aotModules : [];
  const runtimeAot = verifyAotRuntime(events, registrations, variant, { requireModuleLines: true });

  const peakWasmMemoryBytes = smokeRecord.peakWasmMemoryBytes || 0;
  const peakJsHeapUsedBytes = smokeRecord.peakJsHeapUsedBytes || 0;
  assert(peakWasmMemoryBytes > 0, 'Mini-game worker must record peakWasmMemoryBytes > 0');

  return {
    unitStandard: 'MB (1 MB = 1,048,576 bytes)',
    route: smokeRecord.route,
    variant,
    moduleProfile,
    hostMarkerCount: HOST_REQUIRED_MARKERS.length,
    stage1RequiredMarkerCount: requiredStage1.length,
    fatalCount: smokeRecord.fatalEvents.length,
    sceneCheck: smokeRecord.sceneCheck,
    runtimeAot,
    nativeEntryVerified,
    mainPackageBytes: packageManifest.mainPackageBytes,
    mainPackageMB: packageManifest.mainPackageMB,
    godotSubpackageBytes: packageManifest.godotSubpackageBytes,
    godotSubpackageMB: packageManifest.godotSubpackageMB,
    assetsSubpackageBytes: packageManifest.assetsSubpackageBytes,
    assetsSubpackageMB: packageManifest.assetsSubpackageMB,
    totalPackageBytes: packageManifest.totalBytes,
    totalPackageMB: packageManifest.totalPackageMB,
    budgets: packageManifest.budgets,
    wasmDecompressedSha256: templateWasmSha,
    godotRuntimeJsSha256: templateRuntimeJsSha,
    peakWasmMemoryBytes,
    peakWasmMemoryMB: bytesToMB(peakWasmMemoryBytes, 3),
    peakJsHeapUsedBytes,
    peakJsHeapUsedMB: bytesToMB(peakJsHeapUsedBytes, 3),
  };
}

if (require.main === module) {
  const [smokePath, pkgManifestPath, buildManifestPath, templateHashesPath, webDir, packageDir] = process.argv.slice(2);
  if (!smokePath || !pkgManifestPath || !buildManifestPath || !templateHashesPath) {
    throw new Error('Usage: node verify-minigame-smoke.cjs <chrome-minigame.raw.json> <package-manifest.json> <build-manifest.json> <template-hashes.json> [webDir] [packageDir]');
  }
  const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  const result = verifyMiniGameSmoke({
    smokeRecord: readJson(smokePath),
    packageManifest: readJson(pkgManifestPath),
    buildManifest: readJson(buildManifestPath),
    templateHashes: readJson(templateHashesPath),
    webDir: webDir || null,
    packageDir: packageDir || null,
  });
  console.log(JSON.stringify(result, null, 2));
}

module.exports = {
  verifyMiniGameSmoke,
  HOST_REQUIRED_MARKERS,
  STAGE1_SCRIPT_MARKERS,
  getRequiredStage1Markers,
};
