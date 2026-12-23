'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');

const { packPckV3 } = require('./pck-tools.cjs');
const { buildWeChatMiniGamePackage } = require('../../minigame/build-wechat-minigame.cjs');
const {
  verifyMiniGameSmoke,
  HOST_REQUIRED_MARKERS,
  getRequiredStage1Markers,
} = require('./verify-minigame-smoke.cjs');

const repoRoot = path.resolve(__dirname, '..', '..', '..');
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeGodotJs(extraPaddingBytes = 0) {
  const pad = extraPaddingBytes > 0 ? `/*${'A'.repeat(extraPaddingBytes)}*/` : '';
  const runtimeRaw = `var Godot=(function(){${pad}return async function(){return {};};})();if(typeof exports==="object"&&typeof module==="object"){module.exports=Godot;}`;
  const wrapped = `${runtimeRaw}\nvar Engine=(function(){return {};})();\n`;
  return { runtimeRaw, wrapped };
}

function makeValidPck(extraEntries = {}) {
  const baseEntries = {
    'project.godot': Buffer.from('[application]\nrun/main_scene="res://main.tscn"\n', 'utf8'),
    'main.tscn': Buffer.from('[gd_scene format=3]\n[node name="Main" type="MonoWasmHost"]\n', 'utf8'),
    'editor_scene.tscn': Buffer.from(
      '[gd_scene format=3]\n[sub_resource type="GodotCSXScript" id="GodotCSXScript_3"]\nscript_path = "res://managed/MyCSharpNode.cs"\n[node name="CSharpScriptPlayer" type="Node2D"]\nscript = SubResource("GodotCSXScript_3")\n',
      'utf8'
    ),
    'scenes/collectible_item.tscn': Buffer.from(
      '[gd_scene format=3]\n[sub_resource type="GodotCSXScript" id="GodotCSXScript_0"]\nscript_path = "res://managed/CollectibleNode.cs"\n[node name="CollectibleItem" type="Node2D"]\nscript = SubResource("GodotCSXScript_0")\n',
      'utf8'
    ),
    'managed/GodotCSX.Stage0.Managed.dll': Buffer.from('MZ-stub-managed', 'utf8'),
  };
  return packPckV3({ ...baseEntries, ...extraEntries });
}

function createWebFixture({
  variant = 'aot-strip',
  moduleProfile = 'slim-2d',
  miniGameHost = true,
  wasmBytes = null,
  wasmBrBytes = null,
  runtimePaddingBytes = 0,
  extraPckEntries = {},
  overridePckBytes = null,
} = {}) {
  const runDir = makeTempDir('godotcsx-008-fixture-');
  const webDir = path.join(runDir, 'web');
  fs.mkdirSync(webDir, { recursive: true });

  const wasm = wasmBytes || Buffer.from('\0asm\x01\0\0\0' + 'godotcsx-wasm-fixture'.repeat(16));
  const wasmBr = wasmBrBytes || zlib.brotliCompressSync(wasm);
  const { runtimeRaw, wrapped } = makeFakeGodotJs(runtimePaddingBytes);
  const pck = overridePckBytes || makeValidPck(
    variant === 'aot-strip' ? extraPckEntries : { 'hot-reload/patch.dll': Buffer.from('MZ-patch', 'utf8'), ...extraPckEntries }
  );

  fs.writeFileSync(path.join(webDir, 'godot.wasm'), wasm);
  fs.writeFileSync(path.join(webDir, 'godot.wasm.br'), wasmBr);
  fs.writeFileSync(path.join(webDir, 'godot.pck'), pck);
  fs.writeFileSync(path.join(webDir, 'godot.runtime.js'), runtimeRaw, 'utf8');
  fs.writeFileSync(path.join(webDir, 'godot.js'), wrapped, 'utf8');

  const aotModules = variant === 'interpreter'
    ? []
    : ['mono_aot_module_GodotCSX_Stage0_Managed_info', 'mono_aot_module_System_Private_CoreLib_info'];

  const buildManifest = {
    outputRoot: runDir,
    route: 'net10',
    variant,
    moduleProfile,
    miniGameHost,
    hotReloadIncluded: variant !== 'aot-strip',
    exceptionMode: 'js',
    aotModules,
  };
  const buildManifestPath = path.join(runDir, 'build-manifest.json');
  fs.writeFileSync(buildManifestPath, JSON.stringify(buildManifest, null, 2), 'utf8');

  const templateHashes = [
    { path: path.join(webDir, 'godot.js'), sha256: sha256(Buffer.from(wrapped, 'utf8')).toUpperCase() },
    { path: path.join(webDir, 'godot.wasm'), sha256: sha256(wasm).toUpperCase() },
    { path: path.join(webDir, 'godot.runtime.js'), sha256: sha256(Buffer.from(runtimeRaw, 'utf8')).toUpperCase() },
  ];
  const templateHashesPath = path.join(runDir, 'template-hashes.json');
  fs.writeFileSync(templateHashesPath, JSON.stringify(templateHashes, null, 2), 'utf8');

  return { runDir, webDir, buildManifest, buildManifestPath, templateHashes, templateHashesPath, wasm, wasmBr, pck, runtimeRaw };
}

function createValidSmokeRecord({ variant, webDir, pkgDir, aotModules }) {
  const runtimeVariant = variant === 'interpreter' ? 'INTERPRETER' : 'AOT';
  const events = [];
  const pushLog = text => events.push({ type: 'console', level: 'log', values: [text], elapsedMs: 10 });

  for (const m of HOST_REQUIRED_MARKERS) pushLog(m);
  for (const m of getRequiredStage1Markers(variant)) {
    if (m === 'GODOTCSX_CHECK_HOT_RELOAD=PASS') pushLog('GODOTCSX_CHECK_HOT_RELOAD=PASS result=42');
    else if (m === 'GODOTCSX_CHECK_CONTROL_API=PASS') pushLog('GODOTCSX_CHECK_CONTROL_API=PASS size=320x96 visible=true');
    else if (m === 'GODOTCSX_CHECK_SUBSCENE_SIGNAL=PASS') pushLog('GODOTCSX_CHECK_SUBSCENE_SIGNAL=PASS bonus=150 item=gem-💎');
    else pushLog(m);
  }
  pushLog('GODOTCSX_API_TABLE=PASS methods=38 ok');
  pushLog('GODOTCSX_CHECK_EXPORT_PROPERTY=PASS');
  pushLog('GODOTCSX_CHECK_SCRIPT_REVERT=PASS');
  pushLog('GODOTCSX_CHECK_SCRIPT_CALL=PASS');
  pushLog(`GODOTCSX_CHECK_${runtimeVariant}_SIGNAL=PASS`);
  pushLog(`GODOTCSX_CHECK_${runtimeVariant}_EXPORT=PASS`);
  pushLog('GODOTCSX_CHECK_SCENE_INSTANTIATE=PASS');
  if (variant !== 'interpreter') {
    pushLog('GODOTCSX_CHECK_AOT_SCENE=PASS');
    for (const mod of aotModules) pushLog(`GODOTCSX_AOT_MODULE_REGISTERED=${mod}`);
    pushLog(`GODOTCSX_AOT_REGISTERED_COUNT=${aotModules.length} managed=1`);
  } else {
    pushLog('GODOTCSX_AOT_REGISTERED_COUNT=0 managed=0');
  }
  pushLog('GODOTCSX_NATIVE_ENTRY_VERIFIED=PASS create=7 set=16 get=30 call=8 free=4');
  pushLog('GODOTCSX_MEMORY_BASELINE=33554432');
  pushLog('GODOTCSX_MEMORY_SAMPLE=37748736');

  const webWasm = fs.readFileSync(path.join(webDir, 'godot.wasm'));
  const pkgWasmBr = fs.readFileSync(path.join(pkgDir, 'subpackage', 'godot', 'godot.wasm.br'));
  const decompressed = zlib.brotliDecompressSync(pkgWasmBr);
  const webPck = fs.readFileSync(path.join(webDir, 'godot.pck'));
  const pkgPckTxt = path.join(pkgDir, 'subpackage', 'assets', 'godot.pck.bin.txt');
  const pkgPck = fs.readFileSync(fs.existsSync(pkgPckTxt) ? pkgPckTxt : path.join(pkgDir, 'subpackage', 'assets', 'godot.pck'));
  const webRuntimeJs = fs.readFileSync(path.join(webDir, 'godot.runtime.js'));
  const pkgManifest = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package-manifest.json'), 'utf8'));
  const pkgHostRuntimeJs = fs.readFileSync(path.join(pkgDir, 'code', 'runtime.js'));
  const pkgGameJson = fs.readFileSync(path.join(pkgDir, 'game.json'));

  return {
    route: `net10-${variant}-eh-js`,
    aotStrip: variant === 'aot-strip',
    runtimeVariant,
    sceneCheck: 'PASS',
    checks: { engineStarted: true, minigameHost: true, godotManagedChecks: true },
    fatalEvents: [],
    error: null,
    failedRequests: [],
    peakWasmMemoryBytes: 37748736,
    peakWasmMemoryMB: 36,
    peakJsHeapUsedBytes: 12582912,
    peakJsHeapUsedMB: 12,
    packageVerification: {
      packageFingerprint: pkgManifest.packageFingerprint,
      packageTotalBytes: pkgManifest.totalBytes,
      packageHostRuntimeJsSha256: sha256(pkgHostRuntimeJs),
      packageGameJsonSha256: sha256(pkgGameJson),
      packageWasmDecompressedSha256: sha256(decompressed),
      webWasmSha256: sha256(webWasm),
      wasmDecompressedMatchesWeb: decompressed.equals(webWasm),
      packagePckSha256: sha256(pkgPck),
      webPckSha256: sha256(webPck),
      pckMatchesWeb: pkgPck.equals(webPck),
      webRuntimeJsSha256: sha256(webRuntimeJs),
    },
    events,
  };
}

test('build-wechat-minigame packages valid aot-strip slim-2d build with MB fields and clean PCK', () => {
  const fixture = createWebFixture({ variant: 'aot-strip', moduleProfile: 'slim-2d' });
  const pkgDir = path.join(fixture.runDir, 'minigame-package');
  try {
    const manifest = buildWeChatMiniGamePackage(fixture.webDir, pkgDir, {
      aotStrip: true,
      buildManifestPath: fixture.buildManifestPath,
    });
    assert.equal(manifest.variant, 'aot-strip');
    assert.equal(manifest.moduleProfile, 'slim-2d');
    assert.equal(manifest.aotStrip, true);
    assert.equal(manifest.wasmDecompressedMatchesRaw, true);
    assert.equal(manifest.budgets.allPassed, true);
    assert.equal(typeof manifest.mainPackageMB, 'number');
    assert.equal(typeof manifest.godotSubpackageMB, 'number');
    assert.equal(typeof manifest.assetsSubpackageMB, 'number');
    assert.equal(typeof manifest.totalPackageMB, 'number');
    assert.equal(manifest.pckInspection.containsPatchDll, false);
    assert.equal(manifest.pckInspection.containsCSharpSources, false);
    assert.equal(manifest.pckInspection.containsEditorScene, true);
    assert.equal(manifest.pckInspection.containsCollectibleScene, true);
    assert.equal(manifest.pckInspection.scenesConvertedCleanly, true);
  } finally {
    fs.rmSync(fixture.runDir, { recursive: true, force: true });
  }
});

test('build-wechat-minigame rejects main package exceeding 4.00 MB budget', () => {
  const fixture = createWebFixture({
    variant: 'aot-strip',
    runtimePaddingBytes: 4 * 1048576 + 65536,
  });
  const pkgDir = path.join(fixture.runDir, 'minigame-package');
  try {
    assert.throws(
      () => buildWeChatMiniGamePackage(fixture.webDir, pkgDir, { aotStrip: true, buildManifestPath: fixture.buildManifestPath }),
      /Main package .* exceeds budget 4\.00 MB/
    );
    assert.equal(fs.existsSync(path.join(pkgDir, 'package-manifest.json')), false);
  } finally {
    fs.rmSync(fixture.runDir, { recursive: true, force: true });
  }
});

test('build-wechat-minigame rejects godot subpackage exceeding 5.00 MB budget', () => {
  const incompressibleWasm = crypto.randomBytes(5 * 1048576 + 131072);
  const wasmBr = zlib.brotliCompressSync(incompressibleWasm, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 0 },
  });
  assert(wasmBr.length > 5 * 1048576, 'Test fixture godot.wasm.br must exceed 5.00 MB');
  const fixture = createWebFixture({
    variant: 'aot-strip',
    wasmBytes: incompressibleWasm,
    wasmBrBytes: wasmBr,
  });
  const pkgDir = path.join(fixture.runDir, 'minigame-package');
  try {
    assert.throws(
      () => buildWeChatMiniGamePackage(fixture.webDir, pkgDir, { aotStrip: true, buildManifestPath: fixture.buildManifestPath }),
      /godot subpackage .* exceeds budget 5\.00 MB/
    );
    assert.equal(fs.existsSync(path.join(pkgDir, 'package-manifest.json')), false);
  } finally {
    fs.rmSync(fixture.runDir, { recursive: true, force: true });
  }
});

test('build-wechat-minigame rejects total package exceeding 30.00 MB budget', () => {
  const hugeAsset = Buffer.alloc(30 * 1048576 + 262144, 0x5a);
  const fixture = createWebFixture({
    variant: 'aot-strip',
    extraPckEntries: { 'assets/huge.bin': hugeAsset },
  });
  const pkgDir = path.join(fixture.runDir, 'minigame-package');
  try {
    assert.throws(
      () => buildWeChatMiniGamePackage(fixture.webDir, pkgDir, { aotStrip: true, buildManifestPath: fixture.buildManifestPath }),
      /Total package .* exceeds budget 30\.00 MB/
    );
    assert.equal(fs.existsSync(path.join(pkgDir, 'package-manifest.json')), false);
  } finally {
    fs.rmSync(fixture.runDir, { recursive: true, force: true });
  }
});

test('build-wechat-minigame rejects aot-strip PCK containing hot-reload/patch.dll or .cs source', () => {
  const withPatch = createWebFixture({
    variant: 'aot-strip',
    extraPckEntries: { 'hot-reload/patch.dll': Buffer.from('MZ-illegal-patch', 'utf8') },
  });
  const withCs = createWebFixture({
    variant: 'aot-strip',
    extraPckEntries: { 'managed/MyCSharpNode.cs': Buffer.from('public class MyCSharpNode {}', 'utf8') },
  });
  try {
    assert.throws(
      () => buildWeChatMiniGamePackage(withPatch.webDir, path.join(withPatch.runDir, 'pkg'), { aotStrip: true, buildManifestPath: withPatch.buildManifestPath }),
      /hot-reload\/patch\.dll/
    );
    assert.throws(
      () => buildWeChatMiniGamePackage(withCs.webDir, path.join(withCs.runDir, 'pkg'), { aotStrip: true, buildManifestPath: withCs.buildManifestPath }),
      /raw C#|\.cs/
    );
  } finally {
    fs.rmSync(withPatch.runDir, { recursive: true, force: true });
    fs.rmSync(withCs.runDir, { recursive: true, force: true });
  }
});

test('build-wechat-minigame rejects godot.wasm.br decompressed hash mismatch', () => {
  const wasmA = Buffer.from('\0asm\x01\0\0\0wasm-A');
  const wasmB = Buffer.from('\0asm\x01\0\0\0wasm-B');
  const fixture = createWebFixture({
    variant: 'aot-strip',
    wasmBytes: wasmA,
    wasmBrBytes: zlib.brotliCompressSync(wasmB),
  });
  try {
    assert.throws(
      () => buildWeChatMiniGamePackage(fixture.webDir, path.join(fixture.runDir, 'pkg'), { aotStrip: true, buildManifestPath: fixture.buildManifestPath }),
      /does not match godot\.wasm/
    );
  } finally {
    fs.rmSync(fixture.runDir, { recursive: true, force: true });
  }
});

test('build-stage0.ps1 -ResumeBuild rejects cross-ModuleProfile mismatch (default vs slim-2d)', () => {
  const tempRoot = makeTempDir('godotcsx-008-resume-');
  const projectDir = path.join(tempRoot, 'project');
  const runDir = path.join(tempRoot, 'run-1');
  try {
    fs.mkdirSync(path.join(projectDir, 'managed'), { recursive: true });
    fs.mkdirSync(path.join(runDir, 'managed'), { recursive: true });
    fs.mkdirSync(path.join(runDir, 'generated'), { recursive: true });

    const playerPath = path.join(projectDir, 'managed', 'MyCSharpNode.cs');
    const playerBytes = Buffer.from('public class MyCSharpNode {}\n', 'utf8');
    fs.writeFileSync(playerPath, playerBytes);
    fs.writeFileSync(path.join(projectDir, 'project.godot'), 'config_version=5\n', 'utf8');
    fs.writeFileSync(path.join(projectDir, 'editor_scene.tscn'), '[gd_scene format=3]\n', 'utf8');

    const playerSha = sha256(playerBytes);
    const exportsCsPath = path.join(runDir, 'managed', 'ScriptExports.g.cs');
    const exportsJsonPath = path.join(runDir, 'generated', 'script-exports.json');
    fs.writeFileSync(exportsCsPath, '// generated\n', 'utf8');
    fs.writeFileSync(exportsJsonPath, JSON.stringify({
      schema: 2,
      scripts: [{ resPath: 'res://managed/MyCSharpNode.cs', sourceSha256: playerSha }],
    }, null, 2), 'utf8');

    const writeManifest = profile => {
      fs.writeFileSync(path.join(runDir, 'build-manifest.json'), JSON.stringify({
        outputRoot: runDir,
        projectRoot: projectDir,
        businessSource: playerPath,
        businessSourceSha256: playerSha.toUpperCase(),
        businessScripts: [{ resPath: 'res://managed/MyCSharpNode.cs', path: playerPath, sha256: playerSha.toUpperCase() }],
        generatedScriptExports: exportsCsPath,
        generatedMetadata: exportsJsonPath,
        miniGameHost: true,
        moduleProfile: profile,
        route: 'net10',
        variant: 'aot-strip',
        exceptionMode: 'js',
      }, null, 2), 'utf8');
    };

    const buildScript = path.join(repoRoot, 'stage0', 'web', 'build-stage0.ps1');

    writeManifest('default');
    const r1 = spawnSync('pwsh', [
      '-NoProfile', '-File', buildScript,
      '-Route', 'net10', '-Variant', 'aot-strip', '-ModuleProfile', 'slim-2d',
      '-MiniGameHost', '-Step', 'Package', '-ResumeBuild', runDir,
    ], { encoding: 'utf8' });
    assert.notEqual(r1.status, 0, 'Resuming default manifest with slim-2d must fail');
    assert.match(r1.stdout + r1.stderr, /module profile must match its manifest/i);

    writeManifest('slim-2d');
    const r2 = spawnSync('pwsh', [
      '-NoProfile', '-File', buildScript,
      '-Route', 'net10', '-Variant', 'aot-strip', '-ModuleProfile', 'default',
      '-MiniGameHost', '-Step', 'Package', '-ResumeBuild', runDir,
    ], { encoding: 'utf8' });
    assert.notEqual(r2.status, 0, 'Resuming slim-2d manifest with default must fail');
    assert.match(r2.stdout + r2.stderr, /module profile must match its manifest/i);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('verify-minigame-smoke accepts valid aot-strip smoke and rejects missing Stage 1 markers, hot-reload leak, hash mismatch, and missing host markers', () => {
  const fixture = createWebFixture({ variant: 'aot-strip', moduleProfile: 'slim-2d' });
  const pkgDir = path.join(fixture.runDir, 'minigame-package');
  try {
    const pkgManifest = buildWeChatMiniGamePackage(fixture.webDir, pkgDir, {
      aotStrip: true,
      buildManifestPath: fixture.buildManifestPath,
    });
    const baseSmoke = createValidSmokeRecord({
      variant: 'aot-strip',
      webDir: fixture.webDir,
      pkgDir,
      aotModules: fixture.buildManifest.aotModules,
    });

    // Positive check
    const verified = verifyMiniGameSmoke({
      smokeRecord: baseSmoke,
      packageManifest: pkgManifest,
      buildManifest: fixture.buildManifest,
      templateHashes: fixture.templateHashes,
      webDir: fixture.webDir,
      packageDir: pkgDir,
    });
    assert.equal(verified.variant, 'aot-strip');
    assert.equal(verified.moduleProfile, 'slim-2d');
    assert.equal(verified.fatalCount, 0);
    assert.equal(verified.runtimeAot.count, 2);
    assert.equal(verified.runtimeAot.registeredModules.length, 2);

    // Negative 1: missing Stage 1 multi-script marker
    const missingStage1 = structuredClone(baseSmoke);
    missingStage1.events = missingStage1.events.filter(e => !e.values.some(v => v.includes('GODOTCSX_CHECK_SUBSCENE_SIGNAL=PASS')));
    assert.throws(() => verifyMiniGameSmoke({
      smokeRecord: missingStage1,
      packageManifest: pkgManifest,
      buildManifest: fixture.buildManifest,
      templateHashes: fixture.templateHashes,
    }), /GODOTCSX_CHECK_SUBSCENE_SIGNAL=PASS/);

    // Negative 2: aot-strip accidentally leaks GODOTCSX_CHECK_HOT_RELOAD=PASS
    const leakedHotReload = structuredClone(baseSmoke);
    leakedHotReload.events.push({ type: 'console', level: 'log', values: ['GODOTCSX_CHECK_HOT_RELOAD=PASS result=42'], elapsedMs: 20 });
    assert.throws(() => verifyMiniGameSmoke({
      smokeRecord: leakedHotReload,
      packageManifest: pkgManifest,
      buildManifest: fixture.buildManifest,
      templateHashes: fixture.templateHashes,
    }), /must NOT emit GODOTCSX_CHECK_HOT_RELOAD=PASS/);

    // Negative 3: godot.wasm.br decompressed hash does not match template-hashes.json
    const badTemplateHashes = structuredClone(fixture.templateHashes).map(item =>
      path.basename(item.path) === 'godot.wasm' ? { ...item, sha256: '0'.repeat(64) } : item
    );
    assert.throws(() => verifyMiniGameSmoke({
      smokeRecord: baseSmoke,
      packageManifest: pkgManifest,
      buildManifest: fixture.buildManifest,
      templateHashes: badTemplateHashes,
    }), /does not match template-hashes\.json godot\.wasm/);

    // Negative 4: missing mini-game host marker
    const missingHost = structuredClone(baseSmoke);
    missingHost.events = missingHost.events.filter(e => !e.values.some(v => v.includes('GODOTCSX_MINIGAME_HOST=PASS')));
    assert.throws(() => verifyMiniGameSmoke({
      smokeRecord: missingHost,
      packageManifest: pkgManifest,
      buildManifest: fixture.buildManifest,
      templateHashes: fixture.templateHashes,
    }), /GODOTCSX_MINIGAME_HOST=PASS/);

    // Negative 5: missing GODOTCSX_AOT_MODULE_REGISTERED line
    const missingAotModLine = structuredClone(baseSmoke);
    missingAotModLine.events = missingAotModLine.events.filter(e => !e.values.some(v => v.startsWith('GODOTCSX_AOT_MODULE_REGISTERED=')));
    assert.throws(() => verifyMiniGameSmoke({
      smokeRecord: missingAotModLine,
      packageManifest: pkgManifest,
      buildManifest: fixture.buildManifest,
      templateHashes: fixture.templateHashes,
    }), /GODOTCSX_AOT_MODULE_REGISTERED/);

    // Negative 6: legacy worker smoke missing packageFingerprint (e.g. old 008 worker log reused for 009)
    const legacySmoke = structuredClone(baseSmoke);
    delete legacySmoke.packageVerification.packageFingerprint;
    assert.throws(() => verifyMiniGameSmoke({
      smokeRecord: legacySmoke,
      packageManifest: pkgManifest,
      buildManifest: fixture.buildManifest,
      templateHashes: fixture.templateHashes,
    }), /missing 64-hex packageVerification\.packageFingerprint/);

    // Negative 7: worker smoke from a different host JS package (same WASM/PCK, different packageFingerprint/code/runtime.js)
    const differentHostSmoke = structuredClone(baseSmoke);
    differentHostSmoke.packageVerification.packageFingerprint = '1'.repeat(64);
    assert.throws(() => verifyMiniGameSmoke({
      smokeRecord: differentHostSmoke,
      packageManifest: pkgManifest,
      buildManifest: fixture.buildManifest,
      templateHashes: fixture.templateHashes,
    }), /packageFingerprint does not match/);

    // Negative 8: on-disk godot.wasm.br tampered after packaging
    fs.writeFileSync(path.join(pkgDir, 'subpackage', 'godot', 'godot.wasm.br'), zlib.brotliCompressSync(Buffer.from('tampered-wasm')));
    assert.throws(() => verifyMiniGameSmoke({
      smokeRecord: baseSmoke,
      packageManifest: pkgManifest,
      buildManifest: fixture.buildManifest,
      templateHashes: fixture.templateHashes,
      webDir: fixture.webDir,
      packageDir: pkgDir,
    }), /On-disk package files do not match|On-disk subpackage\/godot\/godot\.wasm\.br/);
  } finally {
    fs.rmSync(fixture.runDir, { recursive: true, force: true });
  }
});
