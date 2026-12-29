'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const assert = require('node:assert/strict');
const { verifyAotRuntime } = require('./verify-aot-runtime.cjs');
const { bytesToMB } = require('./verify-script-benchmark.cjs');
const { requestedMethods } = require('../../tools/godot-api-subset.cjs');
const EXPECTED_STAGE2_METHOD_COUNT = requestedMethods.length;

const BYTES_PER_MB = 1048576;
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

const EXCLUDED_PACKAGE_FILES = new Set([
  'package-manifest.json',
  'README.md',
  'chrome-host.raw.json',
  'chrome-minigame.raw.json',
  'project.private.config.json',
]);

function computePackageFingerprintFromEntries(packageFiles) {
  const canonical = [...packageFiles]
    .filter(item => !EXCLUDED_PACKAGE_FILES.has(item.path))
    .sort((a, b) => a.path.localeCompare(b.path))
    .map(item => `${item.path}:${item.rawBytes}:${item.sha256.toLowerCase()}`)
    .join('\n');
  return sha256(Buffer.from(canonical, 'utf8'));
}

function enumeratePackageDiskFiles(packageDir) {
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        const rel = path.relative(packageDir, full).split(path.sep).join('/');
        if (!EXCLUDED_PACKAGE_FILES.has(rel)) {
          const bytes = fs.readFileSync(full);
          files.push({ path: rel, rawBytes: bytes.length, sha256: sha256(bytes) });
        }
      }
    }
  }
  walk(packageDir);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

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
  requireStage1010 = false,
  requireStage1011 = false,
  requireStage2001 = false,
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

  // Full-package fingerprint binding (covering host JS, game.json, entrypoints, WASM, and PCK):
  // prevents stale worker logs from older packages (e.g., STAGE1-008 host JS) from passing against a newer package.
  assert(Array.isArray(packageManifest.packageFiles) && packageManifest.packageFiles.length > 0, 'package-manifest.json missing packageFiles');
  const expectedPackageFingerprint = computePackageFingerprintFromEntries(packageManifest.packageFiles);
  if (packageManifest.packageFingerprint) {
    assert.equal(
      packageManifest.packageFingerprint.toLowerCase(),
      expectedPackageFingerprint,
      'package-manifest.json packageFingerprint disagrees with packageFiles'
    );
  }
  const manifestHostRuntime = packageManifest.packageFiles.find(item => item.path === 'code/runtime.js');
  const manifestGameJson = packageManifest.packageFiles.find(item => item.path === 'game.json');
  assert(manifestHostRuntime, 'package-manifest.json missing code/runtime.js entry');
  assert(manifestGameJson, 'package-manifest.json missing game.json entry');

  assert(
    typeof smokeRecord.packageVerification.packageFingerprint === 'string' && /^[0-9a-f]{64}$/i.test(smokeRecord.packageVerification.packageFingerprint),
    'Mini-game smoke record missing 64-hex packageVerification.packageFingerprint (cannot bind worker run to current host JS and package files)'
  );
  assert.equal(
    smokeRecord.packageVerification.packageFingerprint.toLowerCase(),
    expectedPackageFingerprint,
    'Mini-game smoke packageVerification.packageFingerprint does not match current package-manifest.json'
  );
  assert(
    typeof smokeRecord.packageVerification.packageHostRuntimeJsSha256 === 'string' && /^[0-9a-f]{64}$/i.test(smokeRecord.packageVerification.packageHostRuntimeJsSha256),
    'Mini-game smoke record missing packageVerification.packageHostRuntimeJsSha256'
  );
  assert.equal(
    smokeRecord.packageVerification.packageHostRuntimeJsSha256.toLowerCase(),
    manifestHostRuntime.sha256.toLowerCase(),
    'Mini-game smoke code/runtime.js SHA-256 does not match current package'
  );
  if (smokeRecord.packageVerification.packageGameJsonSha256) {
    assert.equal(
      smokeRecord.packageVerification.packageGameJsonSha256.toLowerCase(),
      manifestGameJson.sha256.toLowerCase(),
      'Mini-game smoke game.json SHA-256 does not match current package'
    );
  }
  if (typeof smokeRecord.packageVerification.packageTotalBytes === 'number') {
    assert.equal(
      smokeRecord.packageVerification.packageTotalBytes,
      packageManifest.totalBytes,
      'Mini-game smoke packageTotalBytes does not match current package'
    );
  }

  if (webDir && packageDir) {
    const diskPkgFiles = enumeratePackageDiskFiles(packageDir);
    const diskPackageFingerprint = computePackageFingerprintFromEntries(diskPkgFiles);
    assert.equal(
      diskPackageFingerprint,
      expectedPackageFingerprint,
      'On-disk package files do not match package-manifest.json packageFingerprint'
    );

    const diskWasm = fs.readFileSync(path.join(webDir, 'godot.wasm'));
    const diskWasmBr = fs.readFileSync(path.join(packageDir, 'subpackage', 'godot', 'godot.wasm.br'));
    const diskDecompressed = zlib.brotliDecompressSync(diskWasmBr);
    assert.equal(sha256(diskWasm), templateWasmSha, 'On-disk web/godot.wasm does not match template-hashes.json');
    assert.equal(sha256(diskDecompressed), templateWasmSha, 'On-disk subpackage/godot/godot.wasm.br decompressed SHA-256 does not match template-hashes.json');
    assert(diskDecompressed.equals(diskWasm), 'On-disk godot.wasm.br does not decompress identically to web/godot.wasm');

    const pkgPckTxt = path.join(packageDir, 'subpackage', 'assets', 'godot.pck.bin.txt');
    const pkgPckPath = fs.existsSync(pkgPckTxt) ? pkgPckTxt : path.join(packageDir, 'subpackage', 'assets', 'godot.pck');
    const diskPkgPck = fs.readFileSync(pkgPckPath);
    const diskWebPck = fs.readFileSync(path.join(webDir, 'godot.pck'));
    assert(diskPkgPck.equals(diskWebPck), 'On-disk subpackage/assets PCK differs from web/godot.pck');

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

  const apiTableLine = events.find(msg => msg.includes('GODOTCSX_API_TABLE=PASS methods='));
  assert(apiTableLine, 'Missing GODOTCSX_API_TABLE=PASS methods=<N> marker in mini-game worker');
  const apiTableMatch = apiTableLine.match(/GODOTCSX_API_TABLE=PASS methods=(\d+)\b/);
  assert(apiTableMatch, `Malformed GODOTCSX_API_TABLE marker in mini-game worker: ${apiTableLine}`);
  const observedApiMethods = Number(apiTableMatch[1]);
  if (requireStage2001) {
    assert(
      observedApiMethods === EXPECTED_STAGE2_METHOD_COUNT && observedApiMethods >= 95,
      `Stage 2-001 mini-game worker requires exact ${EXPECTED_STAGE2_METHOD_COUNT} (>= 95) API methods, got ${observedApiMethods}`
    );
    assert(events.some(msg => msg.includes('GODOTCSX_STAGE2_001_EXPORT=PASS')), 'Missing GODOTCSX_STAGE2_001_EXPORT=PASS in mini-game worker');
    assert(events.some(msg => msg.includes('GODOTCSX_STAGE2_001_SUITE=PASS')), 'Missing GODOTCSX_STAGE2_001_SUITE=PASS in mini-game worker');
  } else {
    assert(
      observedApiMethods === 38 || observedApiMethods === EXPECTED_STAGE2_METHOD_COUNT,
      `Unexpected GODOTCSX_API_TABLE method count in mini-game worker: ${observedApiMethods} (expected 38 or ${EXPECTED_STAGE2_METHOD_COUNT})`
    );
  }

  for (const supp of [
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

  // Preserve backward compatibility with STAGE1-008/009/010 smoke records while strictly enforcing STAGE1-010/011 gates when required.
  const startupTimelineLine = events.find(msg => msg.startsWith('GODOTCSX_STARTUP_TIMELINE='));
  const startupTimeline = startupTimelineLine ? JSON.parse(startupTimelineLine.slice('GODOTCSX_STARTUP_TIMELINE='.length)) : (smokeRecord.startupTimeline || null);
  const audioDriverLine = events.find(msg => msg.startsWith('GODOTCSX_AUDIO_DRIVER='));
  const audioDriver = audioDriverLine ? (audioDriverLine.match(/name=([^\s]+)/)?.[1] || null) : (smokeRecord.audioDriver || null);
  const audioCapsLine = events.find(msg => msg.startsWith('GODOTCSX_AUDIO_CAPABILITIES='));
  const audioCapabilities = audioCapsLine ? JSON.parse(audioCapsLine.slice('GODOTCSX_AUDIO_CAPABILITIES='.length)) : (smokeRecord.audioCapabilities || null);
  const effectiveHostProfile = smokeRecord.effectiveHostProfile || (audioCapabilities ? 'stage1-011' : (startupTimeline ? 'stage1-010' : 'legacy-009'));
  let hostAudioChain = null;

  if (requireStage1010 || requireStage1011) {
    if (requireStage1011) {
      assert.equal(effectiveHostProfile, 'stage1-011', `Expected effectiveHostProfile='stage1-011', got '${effectiveHostProfile}'`);
    } else {
      assert(
        effectiveHostProfile === 'stage1-010' || effectiveHostProfile === 'stage1-011',
        `Expected effectiveHostProfile='stage1-010', got '${effectiveHostProfile}'`
      );
    }
    assert.equal(Boolean(smokeRecord.checks && smokeRecord.checks.touchSceneChainSimulated), true, 'STAGE1-010/011 worker smoke must pass touchSceneChainSimulated');
    assert.equal(Boolean(smokeRecord.checks && smokeRecord.checks.batchedTouchAndCancelSimulated), true, 'STAGE1-010/011 worker smoke must pass batchedTouchAndCancelSimulated');
    assert.equal(Boolean(smokeRecord.checks && smokeRecord.checks.resumeLifecycleSimulated), true, 'STAGE1-010/011 worker smoke must pass resumeLifecycleSimulated');
    assert.equal(Boolean(smokeRecord.checks && smokeRecord.checks.startupTimelineRecorded), true, 'STAGE1-010/011 worker smoke must pass startupTimelineRecorded');
    assert(startupTimeline && startupTimeline.milestonesMs && startupTimeline.milestonesMs.firstFrameMs > 0, 'STAGE1-010/011 worker smoke missing valid GODOTCSX_STARTUP_TIMELINE');
    assert(audioDriver, 'STAGE1-010/011 worker smoke missing GODOTCSX_AUDIO_DRIVER');
    // Lazy require avoids circular top-level load with wechat-devtools-lib.cjs.
    const {
      verifyTouchSceneChain,
      verifyBackgroundResumeChain,
      verifyHostAudioChain,
      verifyStartupTimeline,
    } = require('../../minigame/wechat-devtools-lib.cjs');
    verifyStartupTimeline(events, { requireTimeline: true });
    const touchChain = verifyTouchSceneChain(events, {
      expectedInputSource: 'chrome-worker-simulation',
      requireBatchedProbe: true,
      requireAllPhases: true,
      requirePrimarySwitch: true,
    });
    assert.equal(touchChain.sawBatchedStart, true, 'STAGE1-010/011 worker smoke must verify batched two-finger touchstart');
    assert.equal(touchChain.sawBatchedCancel, true, 'STAGE1-010/011 worker smoke must verify batched two-finger cancel on hide');
    assert.equal(touchChain.cancelDistinguishedInManaged, true, 'STAGE1-010/011 worker smoke must distinguish cancel from end in managed scripts');
    const resumeChain = verifyBackgroundResumeChain(events, {
      minCycles: 3,
      requireContinuedFrames: true,
      requireHoldTouchCancelOnHide: true,
      requirePostResumeTouch: true,
      expectedSource: 'chrome-worker-simulation',
    });
    assert.equal(touchChain.playerInstanceId, resumeChain.instanceIds.MyCSharpNode, 'STAGE1-010/011 worker touch/resume MyCSharpNode instance mismatch');
    assert.equal(touchChain.hudInstanceId, resumeChain.instanceIds.HudPanelNode, 'STAGE1-010/011 worker touch/resume HudPanelNode instance mismatch');

    if (requireStage1011) {
      assert(packageManifest.audioAsset && packageManifest.audioAsset.present === true, 'STAGE1-011 package-manifest.json must bundle audioAsset');
      assert.equal(Boolean(smokeRecord.checks && smokeRecord.checks.hostAudioLifecycleSimulated), true, 'STAGE1-011 worker smoke must pass hostAudioLifecycleSimulated');
      if (packageManifest.runtimePayloadFingerprint) {
        const idLine = events.find(msg => msg.startsWith('GODOTCSX_PACKAGE_IDENTITY='));
        assert(idLine, 'STAGE1-011 worker smoke missing GODOTCSX_PACKAGE_IDENTITY runtime marker');
        const idObj = JSON.parse(idLine.slice('GODOTCSX_PACKAGE_IDENTITY='.length));
        assert.equal(
          String(idObj.runtimePayloadFingerprint || '').toLowerCase(),
          packageManifest.runtimePayloadFingerprint.toLowerCase(),
          'STAGE1-011 worker GODOTCSX_PACKAGE_IDENTITY runtimePayloadFingerprint mismatches package-manifest.json'
        );
      }
      hostAudioChain = verifyHostAudioChain(events, {
        requireCapabilities: true,
        requireCSharpTrigger: true,
        requireCallbacks: true,
        requireProgress: true,
        requireLifecycleTransitions: true,
        requireInterruptionLifecycle: true,
        requireNoGestureBlock: true,
        requireFinalDestroy: true,
        requireUnambiguousFirstTrigger: true,
        expectedPlayerInstanceId: touchChain.playerInstanceId,
      });
      assert(hostAudioChain.lateCallbacksIgnoredCount >= 1, 'STAGE1-011 worker smoke must verify post-destroy late callback ignore');
    }
  }

  return {
    unitStandard: 'MB (1 MB = 1,048,576 bytes)',
    route: smokeRecord.route,
    variant,
    moduleProfile,
    effectiveHostProfile,
    hostMarkerCount: HOST_REQUIRED_MARKERS.length,
    stage1RequiredMarkerCount: requiredStage1.length,
    fatalCount: smokeRecord.fatalEvents.length,
    sceneCheck: smokeRecord.sceneCheck,
    runtimeAot,
    nativeEntryVerified,
    audioDriver,
    audioPlaybackVerified: false,
    audioCapabilities,
    hostAudioChain,
    hostAudioLifecycleSimulated: Boolean(smokeRecord.checks && smokeRecord.checks.hostAudioLifecycleSimulated),
    startupTimeline,
    touchSceneChainSimulated: Boolean(smokeRecord.checks && smokeRecord.checks.touchSceneChainSimulated),
    batchedTouchAndCancelSimulated: Boolean(smokeRecord.checks && smokeRecord.checks.batchedTouchAndCancelSimulated),
    resumeLifecycleSimulated: Boolean(smokeRecord.checks && smokeRecord.checks.resumeLifecycleSimulated),
    mainPackageBytes: packageManifest.mainPackageBytes,
    mainPackageMB: packageManifest.mainPackageMB,
    godotSubpackageBytes: packageManifest.godotSubpackageBytes,
    godotSubpackageMB: packageManifest.godotSubpackageMB,
    assetsSubpackageBytes: packageManifest.assetsSubpackageBytes,
    assetsSubpackageMB: packageManifest.assetsSubpackageMB,
    totalPackageBytes: packageManifest.totalBytes,
    totalPackageMB: packageManifest.totalPackageMB,
    budgets: packageManifest.budgets,
    packageFingerprint: expectedPackageFingerprint,
    packageHostRuntimeJsSha256: manifestHostRuntime.sha256.toLowerCase(),
    packageGameJsonSha256: manifestGameJson.sha256.toLowerCase(),
    smokeStartedAt: smokeRecord.startedAt || null,
    wasmDecompressedSha256: templateWasmSha,
    godotRuntimeJsSha256: templateRuntimeJsSha,
    peakWasmMemoryBytes,
    peakWasmMemoryMB: bytesToMB(peakWasmMemoryBytes, 3),
    peakJsHeapUsedBytes,
    peakJsHeapUsedMB: bytesToMB(peakJsHeapUsedBytes, 3),
  };
}

module.exports = {
  verifyMiniGameSmoke,
  HOST_REQUIRED_MARKERS,
  STAGE1_SCRIPT_MARKERS,
  getRequiredStage1Markers,
};

if (require.main === module) {
  const argv = process.argv.slice(2);
  const requireStage1010 = argv.includes('--require-stage1-010');
  const requireStage1011 = argv.includes('--require-stage1-011');
  const requireStage2001 = argv.includes('--require-stage2-001');
  const positional = argv.filter(a => a !== '--require-stage1-010' && a !== '--require-stage1-011' && a !== '--require-stage2-001');
  const [smokePath, pkgManifestPath, buildManifestPath, templateHashesPath, webDir, packageDir] = positional;
  if (!smokePath || !pkgManifestPath || !buildManifestPath || !templateHashesPath) {
    throw new Error('Usage: node verify-minigame-smoke.cjs [--require-stage1-010] [--require-stage1-011] [--require-stage2-001] <chrome-minigame.raw.json> <package-manifest.json> <build-manifest.json> <template-hashes.json> [webDir] [packageDir]');
  }
  const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  const result = verifyMiniGameSmoke({
    smokeRecord: readJson(smokePath),
    packageManifest: readJson(pkgManifestPath),
    buildManifest: readJson(buildManifestPath),
    templateHashes: readJson(templateHashesPath),
    webDir: webDir || null,
    packageDir: packageDir || null,
    requireStage1010,
    requireStage1011,
    requireStage2001,
  });
  console.log(JSON.stringify(result, null, 2));
}
