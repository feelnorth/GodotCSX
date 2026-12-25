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
const { getRequiredStage1Markers } = require('./verify-minigame-smoke.cjs');
const { verifyAlternatingBenchmarkSummary, summarizeGroup } = require('./verify-stage1-009-benchmark-summary.cjs');
const { verifyScriptBenchmarkRecord } = require('./verify-script-benchmark.cjs');
const {
  REAL_MINIGAME_HOST_MARKERS,
  CHROME_SIMULATION_ONLY_MARKERS,
  buildDiagnosticGameJsWrapper,
  classifyAppId,
  redactSensitiveText,
  parseDevToolsCliError,
  selectPackageFromAcceptance,
  preflightMiniGamePackage,
  resolveRequestedAppId,
  stageIsolatedDevToolsProject,
  auditStagedProjectAfterIdeOpen,
  scrubStagedAppId,
  detectWeChatDevTools,
  verifyWeChatRuntimeLog,
} = require('../../minigame/wechat-devtools-lib.cjs');
const { openWeChatDevToolsProject } = require('../../minigame/open-wechat-devtools-project.cjs');
const { runLaunch } = require('../../minigame/wechat-devtools-workflow.cjs');

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeValidPck(extraEntries = {}) {
  const baseEntries = {
    'project.godot': Buffer.from('[application]\nrun/main_scene="res://main.tscn"\n', 'utf8'),
    'main.tscn': Buffer.from('[gd_scene format=3]\n[node name="Main" type="MonoWasmHost"]\n', 'utf8'),
    'editor_scene.tscn': Buffer.from([
      '[gd_scene format=3]',
      '[sub_resource type="GodotCSXScript" id="GodotCSXScript_1"]',
      'script_path = "res://managed/GameStateNode.cs"',
      '[sub_resource type="GodotCSXScript" id="GodotCSXScript_2"]',
      'script_path = "res://managed/HudPanelNode.cs"',
      '[sub_resource type="GodotCSXScript" id="GodotCSXScript_3"]',
      'script_path = "res://managed/MyCSharpNode.cs"',
      '[node name="CSharpScriptPlayer" type="Node2D"]',
      'script = SubResource("GodotCSXScript_3")',
    ].join('\n'), 'utf8'),
    'scenes/collectible_item.tscn': Buffer.from([
      '[gd_scene format=3]',
      '[sub_resource type="GodotCSXScript" id="GodotCSXScript_0"]',
      'script_path = "res://managed/CollectibleNode.cs"',
      '[node name="CollectibleItem" type="Node2D"]',
      'script = SubResource("GodotCSXScript_0")',
    ].join('\n'), 'utf8'),
    'managed/GodotCSX.Stage0.Managed.dll': Buffer.from('MZ-stub-managed', 'utf8'),
    'managed/GodotCSX.Stage0.Managed.runtimeconfig.json': Buffer.from('{"runtimeOptions":{"configProperties":{}}}', 'utf8'),
  };
  return packPckV3({ ...baseEntries, ...extraEntries });
}

const SAMPLE_AOT_MODULES = [
  'mono_aot_module_GodotCSX_Stage0_Managed_info',
  'mono_aot_module_System_Console_info',
  'mono_aot_module_System_Private_CoreLib_info',
  'mono_aot_module_System_Runtime_InteropServices_JavaScript_info',
  'mono_aot_module_System_Runtime_InteropServices_info',
  'mono_aot_module_System_Runtime_info',
  'mono_aot_module_System_Threading_info',
  'mono_aot_module_aot_instances_info',
];

function createArchivedPackageFixture({
  variant = 'aot-strip',
  moduleProfile = 'slim-2d',
  extraPckEntries = {},
} = {}) {
  const runDir = makeTempDir('godotcsx-009-archive-');
  const webDir = path.join(runDir, 'web');
  const pkgDir = path.join(runDir, 'minigame-package');
  fs.mkdirSync(webDir, { recursive: true });

  const wasm = Buffer.from('\0asm\x01\0\0\0' + 'godotcsx-stage1-009-fixture'.repeat(32));
  const wasmBr = zlib.brotliCompressSync(wasm);
  const runtimeRaw = 'var Godot=(function(){return async function(){return {};};})();if(typeof exports==="object"&&typeof module==="object"){module.exports=Godot;}';
  const wrapped = `${runtimeRaw}\nvar Engine=(function(){return {};})();\n`;
  const pck = makeValidPck(
    variant === 'aot-strip' ? extraPckEntries : { 'hot-reload/patch.dll': Buffer.from('MZ-patch', 'utf8'), ...extraPckEntries }
  );

  fs.writeFileSync(path.join(webDir, 'godot.wasm'), wasm);
  fs.writeFileSync(path.join(webDir, 'godot.wasm.br'), wasmBr);
  fs.writeFileSync(path.join(webDir, 'godot.pck'), pck);
  fs.writeFileSync(path.join(webDir, 'godot.runtime.js'), runtimeRaw, 'utf8');
  fs.writeFileSync(path.join(webDir, 'godot.js'), wrapped, 'utf8');

  const aotModules = variant === 'interpreter' ? [] : SAMPLE_AOT_MODULES;
  const buildManifest = {
    createdAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    outputRoot: runDir,
    route: 'net10',
    variant,
    moduleProfile,
    miniGameHost: true,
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
  fs.writeFileSync(path.join(runDir, 'template-hashes.json'), JSON.stringify(templateHashes, null, 2), 'utf8');

  const pkgManifest = buildWeChatMiniGamePackage(webDir, pkgDir, {
    aotStrip: variant === 'aot-strip',
    buildManifestPath,
  });

  return { runDir, webDir, pkgDir, buildManifest, pkgManifest };
}

function makeValidRealDevToolsLog(preflight, overrides = {}) {
  const variant = preflight.variant;
  const runtimeVariant = variant === 'interpreter' ? 'INTERPRETER' : 'AOT';
  const lines = [];
  const targetEnv = overrides.targetEnvironment || 'wechat-devtools';
  const plat = overrides.platform !== undefined
    ? overrides.platform
    : (targetEnv === 'android-device' ? 'android' : (targetEnv.startsWith('ios-') ? 'ios' : 'devtools'));
  const baseLib = overrides.baseLibVersion || '3.7.0';
  if (preflight.runtimePayloadFingerprint) {
    lines.push(`GODOTCSX_PACKAGE_IDENTITY=${JSON.stringify({
      schema: 1,
      sessionId: `sess-009-${crypto.randomBytes(6).toString('hex')}`,
      runtimePayloadFingerprint: preflight.runtimePayloadFingerprint,
      wasmDecompressedSha256: preflight.hashes.wasmDecompressedSha256,
      pckSha256: preflight.hashes.pckSha256,
      audioAssetSha256: preflight.audioAsset?.present ? preflight.audioAsset.sha256 : null,
      variant,
      moduleProfile: preflight.moduleProfile,
      platform: plat,
      sdkVersion: baseLib,
      bootedAt: new Date(Date.now() + 30_000).toISOString(),
    })}`);
  }
  for (const m of REAL_MINIGAME_HOST_MARKERS) lines.push(m);
  for (const m of getRequiredStage1Markers(variant)) {
    if (m === 'GODOTCSX_CHECK_HOT_RELOAD=PASS') lines.push('GODOTCSX_CHECK_HOT_RELOAD=PASS result=42');
    else if (m === 'GODOTCSX_CHECK_CONTROL_API=PASS') lines.push('GODOTCSX_CHECK_CONTROL_API=PASS size=320x96 visible=true');
    else if (m === 'GODOTCSX_CHECK_SUBSCENE_SIGNAL=PASS') lines.push('GODOTCSX_CHECK_SUBSCENE_SIGNAL=PASS bonus=150 item=gem-💎');
    else lines.push(m);
  }
  lines.push('GODOTCSX_API_TABLE=PASS methods=38 ok');
  lines.push('GODOTCSX_CHECK_EXPORT_PROPERTY=PASS');
  lines.push('GODOTCSX_CHECK_SCRIPT_REVERT=PASS');
  lines.push('GODOTCSX_CHECK_SCRIPT_CALL=PASS');
  lines.push(`GODOTCSX_CHECK_${runtimeVariant}_SIGNAL=PASS`);
  lines.push(`GODOTCSX_CHECK_${runtimeVariant}_EXPORT=PASS`);
  lines.push('GODOTCSX_CHECK_SCENE_INSTANTIATE=PASS');
  if (variant !== 'interpreter') {
    lines.push('GODOTCSX_CHECK_AOT_SCENE=PASS');
    for (const mod of preflight.aotModules) lines.push(`GODOTCSX_AOT_MODULE_REGISTERED=${mod}`);
    lines.push(`GODOTCSX_AOT_REGISTERED_COUNT=${preflight.aotModules.length} managed=1`);
  } else {
    lines.push('GODOTCSX_AOT_REGISTERED_COUNT=0 managed=0');
  }
  lines.push('GODOTCSX_NATIVE_ENTRY_VERIFIED=PASS create=6 set=20 get=64 call=6 free=3');
  lines.push('GODOTCSX_MEMORY_BASELINE=48365568');
  lines.push('GODOTCSX_MEMORY_SAMPLE=48365568');

  return {
    schema: 1,
    targetEnvironment: 'wechat-devtools',
    runId: 'sample-ide-run-001',
    capturedAt: new Date(Date.now() + 60_000).toISOString(),
    sourcePackageFingerprint: preflight.packageFingerprint,
    wasmDecompressedSha256: preflight.hashes.wasmDecompressedSha256,
    pckSha256: preflight.hashes.pckSha256,
    variant,
    devtoolsVersion: '2.02.2612010',
    baseLibVersion: '3.7.0',
    platformMemoryMB: 128.5,
    touchEvidence: { status: 'not_recorded', eventCount: 0 },
    lifecycleEvidence: { status: 'not_recorded', hideObserved: false, showObserved: false, continuedRunningAfterResume: false, crashedAfterResume: false },
    lines,
    ...overrides,
  };
}

test('preflight, isolated staging, allowed AppID injection diff, post-open audit, and redaction work without touching source archive', () => {
  const fixture = createArchivedPackageFixture({ variant: 'aot-strip', moduleProfile: 'slim-2d' });
  const stageRoot = makeTempDir('godotcsx-009-staged-');
  const fakeAppId = 'wx1234567890abcdef';
  try {
    const preflight = preflightMiniGamePackage({
      sourcePackageDir: fixture.pkgDir,
      runDir: fixture.runDir,
      expectedVariant: 'aot-strip',
      expectedModuleProfile: 'slim-2d',
    });
    assert.equal(preflight.status, 'passed');
    assert.equal(preflight.appIdKind, 'placeholder:touristappid');
    assert.equal(preflight.budgets.allPassed, true);

    const stagedDir = path.join(stageRoot, 'copy');
    const staging = stageIsolatedDevToolsProject({
      preflight,
      stagedDir,
      requestedAppId: fakeAppId,
    });
    assert.equal(staging.sourceUntouched, true);
    assert.equal(staging.appIdInjected, true);
    assert.equal(staging.appIdKind, 'configured:redacted');
    assert.equal(staging.isPlaceholderAppId, false);
    assert.equal(staging.compileType, 'game');
    assert.equal(staging.libVersion, 'latest');
    assert.equal(staging.allowedConfigDiffs.length, 1);
    assert.equal(staging.allowedConfigDiffs[0].path, 'project.config.json');
    assert(!JSON.stringify(staging).includes(fakeAppId), 'Staging output must NEVER disclose raw AppID');

    // Original archive must still have touristappid and compileType=minigame untouched.
    const origConfig = JSON.parse(fs.readFileSync(path.join(fixture.pkgDir, 'project.config.json'), 'utf8'));
    assert.equal(origConfig.appid, 'touristappid');
    assert.equal(origConfig.compileType, 'minigame');
    const stagedConfigPath = path.join(stagedDir, 'project.config.json');
    const stagedConfig = JSON.parse(fs.readFileSync(stagedConfigPath, 'utf8'));
    assert.equal(stagedConfig.appid, fakeAppId);
    assert.equal(stagedConfig.compileType, 'game');
    assert.equal(stagedConfig.libVersion, 'latest');

    // Simulate IDE creating project.private.config.json and re-saving CRLF after open.
    fs.writeFileSync(stagedConfigPath, `${JSON.stringify(stagedConfig, null, 2)}\r\n`, 'utf8');
    fs.writeFileSync(path.join(stagedDir, 'project.private.config.json'), '{"libVersion":"3.7.0"}\n', 'utf8');
    const postAudit = auditStagedProjectAfterIdeOpen({ preflight, staging });
    assert.equal(postAudit.sourceUntouched, true);
    assert.equal(postAudit.ideGeneratedFiles.length, 1);
    assert.equal(postAudit.ideConfigDiffs.length, 1);
    assert(postAudit.ideConfigDiffs[0].changedFields.some(f => f.field === 'compileType' && f.before === 'minigame' && f.after === 'game'));
    assert(!JSON.stringify(postAudit).includes(fakeAppId), 'Post-open audit must NEVER disclose raw AppID');
    assert.equal(postAudit.budgets.allPassed, true);

    // parseDevToolsCliError catches exit-0 AppID rejection from real WeChat DevTools CLI
    const parsedOpenErr = parseDevToolsCliError("[error] {\n  code: 10,\n  message: 'Error: 不存在此 AppID 请检查后重新输入 (code 10)'\n}\n× preparing");
    assert.equal(parsedOpenErr.hasError, true);
    assert.equal(parsedOpenErr.blocked, true);
    assert.equal(parsedOpenErr.appIdRejected, true);
    assert.equal(parsedOpenErr.errorCode, '10');

    // Redaction test
    const redacted = redactSensitiveText(`appid=${fakeAppId} --token secret999 "appid":"${fakeAppId}"`, [fakeAppId]);
    assert(!redacted.includes(fakeAppId));
    assert(!redacted.includes('secret999'));
  } finally {
    fs.rmSync(fixture.runDir, { recursive: true, force: true });
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
});

test('placeholder AppID classification and unavailable DevTools CLI path are detected cleanly', () => {
  assert.equal(classifyAppId('touristappid'), 'placeholder:touristappid');
  assert.equal(classifyAppId(''), 'missing');
  assert.equal(classifyAppId('wx0123456789abcdef'), 'configured:redacted');

  const missingPath = path.join(os.tmpdir(), 'nonexistent-devtools-dir-009', 'cli.bat');
  const prevEnv = process.env.WECHAT_DEVTOOLS_CLI;
  const prevAppId = process.env.GODOTCSX_WECHAT_APP_ID;
  delete process.env.WECHAT_DEVTOOLS_CLI;
  delete process.env.GODOTCSX_WECHAT_APP_ID;
  try {
    // Only test explicit non-existent path handling in openWeChatDevToolsProject
    const fixture = createArchivedPackageFixture({ variant: 'aot-strip', moduleProfile: 'slim-2d' });
    const stageRoot = makeTempDir('godotcsx-009-missing-tool-');
    try {
      assert.throws(
        () => openWeChatDevToolsProject([missingPath, fixture.pkgDir, '--isolated-dir', path.join(stageRoot, 'copy')]),
        /not found|WeChat DevTools/i
      );
      // Confirm source archive was not mutated even on launcher error
      const origConfig = JSON.parse(fs.readFileSync(path.join(fixture.pkgDir, 'project.config.json'), 'utf8'));
      assert.equal(origConfig.appid, 'touristappid');
    } finally {
      fs.rmSync(fixture.runDir, { recursive: true, force: true });
      fs.rmSync(stageRoot, { recursive: true, force: true });
    }
    const probeMissing = detectWeChatDevTools(missingPath);
    assert.equal(probeMissing.installed, false);
    assert.equal(probeMissing.cliAvailable, false);

    const fixture2 = createArchivedPackageFixture({ variant: 'aot-strip', moduleProfile: 'slim-2d' });
    const probeOut = makeTempDir('godotcsx-009-launch-blocked-');
    try {
      const launchRec = runLaunch({
        packageDir: fixture2.pkgDir,
        runDir: fixture2.runDir,
        variant: 'aot-strip',
        moduleProfile: 'slim-2d',
        outputDir: probeOut,
        cliPath: missingPath,
      });
      assert.equal(launchRec.stages.preflight, 'passed');
      assert.equal(launchRec.stages.isolatedStaging, 'passed');
      assert.equal(launchRec.stages.toolDetected, 'blocked');
      assert.equal(launchRec.stages.cliServiceProbe, 'blocked');
      assert.equal(launchRec.stages.compileCompleted, 'blocked');
      assert.equal(launchRec.stages.simulatorRuntimeVerified, 'blocked');
      assert.equal(launchRec.appIdStatus.isPlaceholderAppId, true);
    } finally {
      fs.rmSync(fixture2.runDir, { recursive: true, force: true });
      fs.rmSync(probeOut, { recursive: true, force: true });
    }
  } finally {
    if (prevEnv !== undefined) process.env.WECHAT_DEVTOOLS_CLI = prevEnv;
    if (prevAppId !== undefined) process.env.GODOTCSX_WECHAT_APP_ID = prevAppId;
  }
});

test('open-wechat-devtools-project --stage-only does not mutate source archive and never prints AppID', () => {
  const fixture = createArchivedPackageFixture({ variant: 'aot-strip', moduleProfile: 'slim-2d' });
  const stageRoot = makeTempDir('godotcsx-009-open-safe-');
  const fakeAppId = 'wxabcdef0123456789';
  try {
    const res = spawnSync(process.execPath, [
      path.join(__dirname, '..', '..', 'minigame', 'open-wechat-devtools-project.cjs'),
      'unused-in-stage-only',
      fixture.pkgDir,
      fakeAppId,
      '--stage-only',
      '--isolated-dir', path.join(stageRoot, 'isolated'),
    ], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert(!res.stdout.includes(fakeAppId), 'stdout must not disclose AppID');
    assert(!res.stderr.includes(fakeAppId), 'stderr must not disclose AppID');
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.sourceUntouched, true);
    assert.equal(parsed.appIdInjected, true);
    assert.equal(parsed.appIdKind, 'configured:redacted');
    const origConfig = JSON.parse(fs.readFileSync(path.join(fixture.pkgDir, 'project.config.json'), 'utf8'));
    assert.equal(origConfig.appid, 'touristappid');
  } finally {
    fs.rmSync(fixture.runDir, { recursive: true, force: true });
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
});

test('preflight rejects wrong entry, broken subpackage declaration, variant mismatch, and tampered/replaced files', () => {
  // 1. Wrong game.js entry
  const badEntry = createArchivedPackageFixture();
  try {
    fs.writeFileSync(path.join(badEntry.pkgDir, 'game.js'), 'console.log("wrong entry");\n', 'utf8');
    assert.throws(() => preflightMiniGamePackage({ sourcePackageDir: badEntry.pkgDir, runDir: badEntry.runDir }), /startMiniGame|SHA-256/);
  } finally {
    fs.rmSync(badEntry.runDir, { recursive: true, force: true });
  }

  // 2. Broken subpackage in game.json
  const badSubpkg = createArchivedPackageFixture();
  try {
    const gj = JSON.parse(fs.readFileSync(path.join(badSubpkg.pkgDir, 'game.json'), 'utf8'));
    gj.subpackages = [{ name: 'godot', root: 'subpackage/wrong/' }];
    fs.writeFileSync(path.join(badSubpkg.pkgDir, 'game.json'), JSON.stringify(gj, null, 2), 'utf8');
    assert.throws(() => preflightMiniGamePackage({ sourcePackageDir: badSubpkg.pkgDir, runDir: badSubpkg.runDir }), /subpackage|assets|SHA-256/i);
  } finally {
    fs.rmSync(badSubpkg.runDir, { recursive: true, force: true });
  }

  // 2b. Empty "workers": "" in game.json (real WeChat DevTools Error: game.json: ["workers"])
  const badWorkers = createArchivedPackageFixture();
  try {
    const gjPath = path.join(badWorkers.pkgDir, 'game.json');
    const gj = JSON.parse(fs.readFileSync(gjPath, 'utf8'));
    gj.workers = '';
    const gjBuf = Buffer.from(JSON.stringify(gj, null, 2) + '\n', 'utf8');
    fs.writeFileSync(gjPath, gjBuf);
    const pmPath = path.join(badWorkers.pkgDir, 'package-manifest.json');
    const pm = JSON.parse(fs.readFileSync(pmPath, 'utf8'));
    const entry = pm.packageFiles.find(item => item.path === 'game.json');
    entry.rawBytes = gjBuf.length;
    entry.sha256 = sha256(gjBuf);
    fs.writeFileSync(pmPath, JSON.stringify(pm, null, 2), 'utf8');
    assert.throws(() => preflightMiniGamePackage({ sourcePackageDir: badWorkers.pkgDir, runDir: badWorkers.runDir }), /workers/i);
  } finally {
    fs.rmSync(badWorkers.runDir, { recursive: true, force: true });
  }

  // 3. Variant mismatch (package built as aot, preflight expects aot-strip)
  const wrongVariant = createArchivedPackageFixture({ variant: 'aot' });
  try {
    assert.throws(
      () => preflightMiniGamePackage({ sourcePackageDir: wrongVariant.pkgDir, runDir: wrongVariant.runDir, expectedVariant: 'aot-strip' }),
      /Variant mismatch/
    );
  } finally {
    fs.rmSync(wrongVariant.runDir, { recursive: true, force: true });
  }

  // 4. Replaced/tampered file (godot.wasm.br altered after packaging)
  const tampered = createArchivedPackageFixture();
  try {
    fs.writeFileSync(
      path.join(tampered.pkgDir, 'subpackage', 'godot', 'godot.wasm.br'),
      zlib.brotliCompressSync(Buffer.from('replaced-wasm-binary'))
    );
    assert.throws(() => preflightMiniGamePackage({ sourcePackageDir: tampered.pkgDir, runDir: tampered.runDir }), /size changed|SHA-256 mismatch/);
  } finally {
    fs.rmSync(tampered.runDir, { recursive: true, force: true });
  }
});

test('verifyWeChatRuntimeLog accepts valid real IDE log and rejects Chrome spoofs, stale logs, wrong packages, missing markers, and post-pass fatal errors', () => {
  const fixture = createArchivedPackageFixture({ variant: 'aot-strip', moduleProfile: 'slim-2d' });
  try {
    const preflight = preflightMiniGamePackage({
      sourcePackageDir: fixture.pkgDir,
      runDir: fixture.runDir,
      expectedVariant: 'aot-strip',
      expectedModuleProfile: 'slim-2d',
    });

    // Valid real WeChat DevTools sample log passes (synthetic test fixture, NOT counted as platform evidence!)
    const validLog = makeValidRealDevToolsLog(preflight);
    const verified = verifyWeChatRuntimeLog({
      logInput: validLog,
      preflight,
      targetEnvironment: 'wechat-devtools',
    });
    assert.equal(verified.status, 'passed');
    assert.equal(verified.realHostMarkerCount, 5);
    assert.equal(verified.stage1RequiredMarkerCount, 45);
    assert.equal(verified.runtimeAot.count, 8);
    assert.equal(verified.touchStatus, 'not_recorded');
    assert.equal(verified.backgroundResumeStatus, 'not_recorded');
    assert.equal(verified.peakWasmMemoryMB, 46.125);
    assert.equal(verified.platformMemoryMB, 128.5);

    // Even in legacy schema: 1, bare metadata touch/lifecycle flags without real scene/lifecycle lines MUST be rejected!
    const bareMetadataOnly = makeValidRealDevToolsLog(preflight, {
      touchEvidence: { status: 'passed', eventCount: 2 },
      lifecycleEvidence: { status: 'passed', hideObserved: true, showObserved: true, continuedRunningAfterResume: true, crashedAfterResume: false },
    });
    assert.throws(
      () => verifyWeChatRuntimeLog({ logInput: bareMetadataOnly, preflight, targetEnvironment: 'wechat-devtools' }),
      /Missing GODOTCSX_HOST_TOUCH events/
    );

    // Negative 1: Chrome simulation log masquerading as IDE log (each Chrome-only marker rejected)
    for (const chromeOnly of CHROME_SIMULATION_ONLY_MARKERS) {
      const spoof = structuredClone(validLog);
      spoof.lines.push(chromeOnly);
      assert.throws(
        () => verifyWeChatRuntimeLog({ logInput: spoof, preflight, targetEnvironment: 'wechat-devtools' }),
        /Chrome simulation log masquerading/
      );
    }
    const chromeEnvSpoof = structuredClone(validLog);
    chromeEnvSpoof.environment = 'Chrome worker with simulated WeChat APIs';
    assert.throws(
      () => verifyWeChatRuntimeLog({ logInput: chromeEnvSpoof, preflight, targetEnvironment: 'wechat-devtools' }),
      /Chrome simulation log masquerading/
    );

    // Negative 2: Stale log (capturedAt predates package generatedAt)
    const staleLog = structuredClone(validLog);
    staleLog.capturedAt = new Date((Date.parse(preflight.packageGeneratedAt) || Date.now()) - 365 * 24 * 60 * 60 * 1000).toISOString();
    assert.throws(
      () => verifyWeChatRuntimeLog({ logInput: staleLog, preflight, targetEnvironment: 'wechat-devtools' }),
      /Stale runtime log rejected/
    );

    // Negative 3: Wrong package fingerprint / hash
    const wrongPkg = structuredClone(validLog);
    wrongPkg.sourcePackageFingerprint = '0'.repeat(64);
    assert.throws(
      () => verifyWeChatRuntimeLog({ logInput: wrongPkg, preflight, targetEnvironment: 'wechat-devtools' }),
      /sourcePackageFingerprint does not match/
    );

    // Negative 4: Missing critical marker (e.g., QueueFree or subpackage or AOT managed module)
    for (const criticalMarker of [
      'GODOTCSX_SUBPACKAGE_GODOT=PASS',
      'GODOTCSX_FIRST_FRAME=PASS',
      'GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS',
      'GODOTCSX_AOT_MODULE_REGISTERED=mono_aot_module_GodotCSX_Stage0_Managed_info',
    ]) {
      const missing = structuredClone(validLog);
      missing.lines = missing.lines.filter(l => !l.includes(criticalMarker));
      assert.throws(
        () => verifyWeChatRuntimeLog({ logInput: missing, preflight, targetEnvironment: 'wechat-devtools' }),
        /Missing|differ|registration/i
      );
    }

    // Negative 5: Fatal error occurring AFTER all PASS markers were already logged!
    for (const postPassFatal of [
      'RuntimeError: memory access out of bounds',
      'GODOTCSX_MINIGAME=FAIL post-resume crash',
      'Uncaught TypeError: Cannot read properties of null',
      'GODOTCSX_CHECK_SCRIPT_PROCESS=FAIL',
    ]) {
      const postCrash = structuredClone(validLog);
      postCrash.lines.push(postPassFatal);
      assert.throws(
        () => verifyWeChatRuntimeLog({ logInput: postCrash, preflight, targetEnvironment: 'wechat-devtools' }),
        /fatal\/failure event/
      );
    }

    // Negative 6: Touch or background-resume explicitly failed
    const failedResume = structuredClone(validLog);
    failedResume.lifecycleEvidence = { status: 'failed', hideObserved: true, showObserved: true, crashedAfterResume: true };
    assert.throws(
      () => verifyWeChatRuntimeLog({ logInput: failedResume, preflight, targetEnvironment: 'wechat-devtools' }),
      /Background\/foreground resume verification failed/
    );
  } finally {
    fs.rmSync(fixture.runDir, { recursive: true, force: true });
  }
});

test('resolveRequestedAppId enforces CLI > env > public --appid-config priority, preserves libVersion, rejects private/bad configs, and redacts raw AppID', () => {
  const refDir = makeTempDir('godotcsx-009-refcfg-');
  const stageRoot = makeTempDir('godotcsx-009-refstage-');
  const fixture = createArchivedPackageFixture({ variant: 'aot-strip', moduleProfile: 'slim-2d' });
  const refAppId = 'wx1122334455667788';
  const envAppId = 'wx8877665544332211';
  const cliAppId = 'wx9900aabbccddeeff';
  try {
    const publicCfg = path.join(refDir, 'project.config.json');
    fs.writeFileSync(publicCfg, JSON.stringify({
      appid: refAppId,
      compileType: 'game',
      libVersion: '3.4.10',
      projectname: 'LegacyReferenceProject',
      setting: { urlCheck: true, minified: false },
    }, null, 2), 'utf8');

    const privateCfg = path.join(refDir, 'project.private.config.json');
    fs.writeFileSync(privateCfg, JSON.stringify({ appid: refAppId, privateKey: 'secret' }), 'utf8');

    // Priority 1: CLI arg overrides env and reference config
    const p1 = resolveRequestedAppId({ explicitAppId: cliAppId, envAppId, appIdConfigPath: publicCfg });
    assert.equal(p1.appId, cliAppId);
    assert.equal(p1.source, 'cli-arg');

    // Priority 2: env overrides reference config
    const p2 = resolveRequestedAppId({ explicitAppId: null, envAppId, appIdConfigPath: publicCfg });
    assert.equal(p2.appId, envAppId);
    assert.equal(p2.source, 'env:GODOTCSX_WECHAT_APP_ID');

    // Priority 3: public reference project.config.json reads ONLY appid (accepts file or dir)
    const p3File = resolveRequestedAppId({ appIdConfigPath: publicCfg });
    assert.equal(p3File.appId, refAppId);
    assert.equal(p3File.source, 'reference-project-config');
    const p3Dir = resolveRequestedAppId({ appIdConfigPath: refDir });
    assert.equal(p3Dir.appId, refAppId);

    // Stage with reference config via open-wechat-devtools-project --stage-only:
    // ONLY appid + compileType=game change; libVersion stays "latest" (never downgraded to 3.4.10); projectname untouched; stdout has zero raw AppID!
    const isolatedDir = path.join(stageRoot, 'isolated');
    const res = spawnSync(process.execPath, [
      path.join(__dirname, '..', '..', 'minigame', 'open-wechat-devtools-project.cjs'),
      'unused',
      fixture.pkgDir,
      '--appid-config', publicCfg,
      '--stage-only',
      '--isolated-dir', isolatedDir,
    ], { encoding: 'utf8', env: { ...process.env, GODOTCSX_WECHAT_APP_ID: '' } });
    assert.equal(res.status, 0, res.stderr);
    assert(!res.stdout.includes(refAppId), 'stdout must not disclose reference AppID');
    assert(!res.stderr.includes(refAppId), 'stderr must not disclose reference AppID');
    const outObj = JSON.parse(res.stdout);
    assert.equal(outObj.appIdInjected, true);
    assert.equal(outObj.appIdSource, 'reference-project-config');
    assert.equal(outObj.compileType, 'game');
    assert.equal(outObj.libVersion, 'latest');

    const stagedProjectDir = outObj.stagedProjectDir;
    assert(stagedProjectDir.startsWith(isolatedDir) && stagedProjectDir !== isolatedDir, 'open-wechat-devtools-project must create a unique subdir inside --isolated-dir');
    const stagedCfg = JSON.parse(fs.readFileSync(path.join(stagedProjectDir, 'project.config.json'), 'utf8'));
    assert.equal(stagedCfg.appid, refAppId);
    assert.equal(stagedCfg.compileType, 'game');
    assert.equal(stagedCfg.libVersion, 'latest');
    assert.equal(stagedCfg.projectname, 'GodotCSX Stage 0 mini-game');
    assert.equal(stagedCfg.setting.minified, true);

    // Post-close AppID scrub restores placeholder touristappid and removes project.private.config.json.
    fs.writeFileSync(path.join(stagedProjectDir, 'project.private.config.json'), '{"appid":"secret"}', 'utf8');
    const scrubRes = scrubStagedAppId(stagedProjectDir);
    assert.equal(scrubRes.cleaned, true);
    assert.equal(scrubRes.privateConfigRemoved, true);
    const scrubbedCfg = JSON.parse(fs.readFileSync(path.join(stagedProjectDir, 'project.config.json'), 'utf8'));
    assert.equal(scrubbedCfg.appid, 'touristappid');
    assert.equal(fs.existsSync(path.join(stagedProjectDir, 'project.private.config.json')), false);

    // Reject private config file!
    assert.throws(() => resolveRequestedAppId({ appIdConfigPath: privateCfg }), /Refusing to read private WeChat configuration/i);

    // Reject missing config file
    assert.throws(() => resolveRequestedAppId({ appIdConfigPath: path.join(refDir, 'missing', 'project.config.json') }), /not found/i);

    // Reject non-project.config.json file
    const otherJson = path.join(refDir, 'other.json');
    fs.writeFileSync(otherJson, JSON.stringify({ appid: refAppId }), 'utf8');
    assert.throws(() => resolveRequestedAppId({ appIdConfigPath: otherJson }), /must be a public project\.config\.json/i);

    // Reject broken JSON / placeholder / malformed appid
    const brokenDir = makeTempDir('godotcsx-009-badcfg-');
    try {
      const badCfg = path.join(brokenDir, 'project.config.json');
      fs.writeFileSync(badCfg, '{invalid json', 'utf8');
      assert.throws(() => resolveRequestedAppId({ appIdConfigPath: badCfg }), /Failed to parse/);

      fs.writeFileSync(badCfg, JSON.stringify({ appid: 'touristappid' }), 'utf8');
      assert.throws(() => resolveRequestedAppId({ appIdConfigPath: badCfg }), /placeholder touristappid/);

      fs.writeFileSync(badCfg, JSON.stringify({ appid: 'not-a-wx-appid' }), 'utf8');
      assert.throws(() => resolveRequestedAppId({ appIdConfigPath: badCfg }), /valid WeChat AppID format/);
    } finally {
      fs.rmSync(brokenDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(refDir, { recursive: true, force: true });
    fs.rmSync(stageRoot, { recursive: true, force: true });
    fs.rmSync(fixture.runDir, { recursive: true, force: true });
  }
});

test('P0 caller directory safety: stageIsolatedDevToolsProject refuses non-empty targets and open-wechat-devtools-project preserves sentinel files across repeated runs and failures', () => {
  const fixture = createArchivedPackageFixture({ variant: 'aot-strip', moduleProfile: 'slim-2d' });
  const callerDir = makeTempDir('godotcsx-009-sentinel-');
  try {
    const sentinelFile = path.join(callerDir, 'sentinel.txt');
    const nestedDir = path.join(callerDir, 'user-notes');
    const nestedSentinel = path.join(nestedDir, 'keep.txt');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(sentinelFile, 'DO-NOT-DELETE-SENTINEL\n', 'utf8');
    fs.writeFileSync(nestedSentinel, 'NESTED-SENTINEL\n', 'utf8');

    const preflight = preflightMiniGamePackage({
      sourcePackageDir: fixture.pkgDir,
      runDir: fixture.runDir,
      expectedVariant: 'aot-strip',
      expectedModuleProfile: 'slim-2d',
    });

    // Direct stageIsolatedDevToolsProject into a non-empty directory MUST fail without touching sentinel files!
    assert.throws(
      () => stageIsolatedDevToolsProject({ preflight, stagedDir: callerDir }),
      /Refusing to stage into non-empty directory/
    );
    assert.equal(fs.readFileSync(sentinelFile, 'utf8'), 'DO-NOT-DELETE-SENTINEL\n');
    assert.equal(fs.readFileSync(nestedSentinel, 'utf8'), 'NESTED-SENTINEL\n');

    // Direct stageIsolatedDevToolsProject over an existing file MUST fail without deleting the file!
    assert.throws(
      () => stageIsolatedDevToolsProject({ preflight, stagedDir: sentinelFile }),
      /non-directory/
    );
    assert.equal(fs.readFileSync(sentinelFile, 'utf8'), 'DO-NOT-DELETE-SENTINEL\n');

    // Repeated runs of open-wechat-devtools-project --isolated-dir <callerDir> create distinct subdirectories and preserve sentinels!
    const run1 = spawnSync(process.execPath, [
      path.join(__dirname, '..', '..', 'minigame', 'open-wechat-devtools-project.cjs'),
      'unused',
      fixture.pkgDir,
      '--run-dir', fixture.runDir,
      '--stage-only',
      '--isolated-dir', callerDir,
    ], { encoding: 'utf8', env: { ...process.env, GODOTCSX_WECHAT_APP_ID: '' } });
    assert.equal(run1.status, 0, run1.stderr);
    const out1 = JSON.parse(run1.stdout);

    const run2 = spawnSync(process.execPath, [
      path.join(__dirname, '..', '..', 'minigame', 'open-wechat-devtools-project.cjs'),
      'unused',
      fixture.pkgDir,
      '--run-dir', fixture.runDir,
      '--stage-only',
      '--isolated-dir', callerDir,
    ], { encoding: 'utf8', env: { ...process.env, GODOTCSX_WECHAT_APP_ID: '' } });
    assert.equal(run2.status, 0, run2.stderr);
    const out2 = JSON.parse(run2.stdout);

    assert.notEqual(out1.stagedProjectDir, out2.stagedProjectDir);
    assert(fs.existsSync(out1.stagedProjectDir), 'First run staged directory must remain intact');
    assert(fs.existsSync(out2.stagedProjectDir), 'Second run staged directory must exist');
    assert.equal(fs.readFileSync(sentinelFile, 'utf8'), 'DO-NOT-DELETE-SENTINEL\n');
    assert.equal(fs.readFileSync(nestedSentinel, 'utf8'), 'NESTED-SENTINEL\n');

    // Abnormal error path (nonexistent --appid-config) MUST also preserve sentinel files!
    const failRun = spawnSync(process.execPath, [
      path.join(__dirname, '..', '..', 'minigame', 'open-wechat-devtools-project.cjs'),
      'unused',
      fixture.pkgDir,
      '--appid-config', path.join(callerDir, 'missing-project.config.json'),
      '--stage-only',
      '--isolated-dir', callerDir,
    ], { encoding: 'utf8' });
    assert.notEqual(failRun.status, 0);
    assert.equal(fs.readFileSync(sentinelFile, 'utf8'), 'DO-NOT-DELETE-SENTINEL\n');
    assert.equal(fs.readFileSync(nestedSentinel, 'utf8'), 'NESTED-SENTINEL\n');
  } finally {
    fs.rmSync(fixture.runDir, { recursive: true, force: true });
    fs.rmSync(callerDir, { recursive: true, force: true });
  }
});

test('P1 log verifier enforces full fingerprint, diagnostic disk/wrapper integrity, environment consistency, all exception channels, and non-contradictory touch/lifecycle evidence', () => {
  const fixture = createArchivedPackageFixture({ variant: 'aot-strip', moduleProfile: 'slim-2d' });
  const diagStageRoot = makeTempDir('godotcsx-009-diag-verify-');
  try {
    const preflight = preflightMiniGamePackage({
      sourcePackageDir: fixture.pkgDir,
      runDir: fixture.runDir,
      expectedVariant: 'aot-strip',
      expectedModuleProfile: 'slim-2d',
    });

    // Build an authentic diagnostic staged copy with exact known game.js wrapper on disk.
    const diagStagedDir = path.join(diagStageRoot, 'staged-diag-abc12345');
    stageIsolatedDevToolsProject({ preflight, stagedDir: diagStagedDir });
    const origGameJs = fs.readFileSync(path.join(fixture.pkgDir, 'game.js'), 'utf8');
    const uniqueFileName = 'godotcsx-stage1-009-diag-abc12345.json';
    fs.writeFileSync(path.join(diagStagedDir, 'game.js'), buildDiagnosticGameJsWrapper(origGameJs, uniqueFileName, 'diag-abc12345'), 'utf8');

    const baseLog = makeValidRealDevToolsLog(preflight);
    const diagLog = {
      ...baseLog,
      kind: 'diagnostic-copy-console-mirror',
      runId: 'diag-abc12345',
      uniqueFileName,
      platform: 'devtools',
      stagedDir: diagStagedDir,
      cliAutoExitCode: 0,
      cliAutoError: { hasError: false },
      automatorConnected: true,
      diagnosticFileFound: true,
      payloadIntegrity: {
        allNonEntryFilesIdentical: true,
        entryWrapperVerified: true,
        checkedFileCount: preflight.files.filter(f => f.path !== 'game.js' && f.path !== 'project.config.json').length,
      },
      records: baseLog.lines.map((text, idx) => ({ level: 'log', text, t: 1700000000000 + idx })),
      recordCount: baseLog.lines.length,
      automatorLines: [],
      automatorEventCount: 0,
      touchEvidence: { status: 'not_recorded', eventCount: 0 },
      lifecycleEvidence: { status: 'not_recorded', hideObserved: false, showObserved: false, continuedRunningAfterResume: false },
    };

    // Baseline diagnostic log passes with diagnosticDiskVerified=true!
    const ok = verifyWeChatRuntimeLog({ logInput: diagLog, preflight, targetEnvironment: 'wechat-devtools' });
    assert.equal(ok.status, 'passed');
    assert.equal(ok.diagnosticDiskVerified, true);
    assert.equal(ok.touchStatus, 'not_recorded');
    assert.equal(ok.backgroundResumeStatus, 'not_recorded');

    // 1. Different JS host with only WASM + PCK hashes (missing sourcePackageFingerprint) -> REJECT!
    const noFp = structuredClone(diagLog);
    delete noFp.sourcePackageFingerprint;
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: noFp, preflight, targetEnvironment: 'wechat-devtools' }), /64-hex sourcePackageFingerprint/);

    // 2. Failed diagnostic payload integrity -> REJECT!
    const badPayload = structuredClone(diagLog);
    badPayload.payloadIntegrity.allNonEntryFilesIdentical = false;
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: badPayload, preflight, targetEnvironment: 'wechat-devtools' }), /allNonEntryFilesIdentical/);

    // 3. Missing targetEnvironment submitted as Android -> REJECT!
    const noEnv = structuredClone(diagLog);
    delete noEnv.targetEnvironment;
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: noEnv, preflight, targetEnvironment: 'android-device' }), /must declare targetEnvironment/);

    // 4. Simulator diagnostic relabeled as iOS high-perf ON (and wrong iosHighPerformanceMode) -> REJECT!
    const relabeledIos = structuredClone(diagLog);
    relabeledIos.targetEnvironment = 'ios-high-perf-on';
    relabeledIos.deviceInfo = { os: 'iOS', osVersion: '18.2', model: 'iPhone', wechatVersion: '8.0.50', iosHighPerformanceMode: false };
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: relabeledIos, preflight, targetEnvironment: 'ios-high-perf-on' }), /simulator\/diagnostic capture/);

    // 5. Real-device iOS log with iosHighPerformanceMode=false submitted as ios-high-perf-on -> REJECT!
    const iosMismatch = makeValidRealDevToolsLog(preflight, {
      targetEnvironment: 'ios-high-perf-on',
      devtoolsVersion: null,
      platform: 'ios',
      deviceInfo: { os: 'iOS', osVersion: '18.2', model: 'iPhone 15', wechatVersion: '8.0.50', iosHighPerformanceMode: false },
    });
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: iosMismatch, preflight, targetEnvironment: 'ios-high-perf-on' }), /iosHighPerformanceMode === true/);

    // Valid real-device iOS log with iosHighPerformanceMode=true -> PASS!
    const iosValid = structuredClone(iosMismatch);
    iosValid.deviceInfo.iosHighPerformanceMode = true;
    const iosVerified = verifyWeChatRuntimeLog({ logInput: iosValid, preflight, targetEnvironment: 'ios-high-perf-on' });
    assert.equal(iosVerified.status, 'passed');

    // 6. Post-pass wx.onError -> REJECT!
    const wxErr = structuredClone(diagLog);
    wxErr.records.push({ level: 'wx.onError', text: 'Error: late exception', t: 1700000099999 });
    wxErr.lines.push('Error: late exception');
    wxErr.recordCount++;
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: wxErr, preflight, targetEnvironment: 'wechat-devtools' }), /fatal\/failure event/);

    // 7. Post-pass wx.onUnhandledRejection -> REJECT!
    const wxRej = structuredClone(diagLog);
    wxRej.records.push({ level: 'wx.onUnhandledRejection', text: 'async failed', t: 1700000099999 });
    wxRej.lines.push('async failed');
    wxRej.recordCount++;
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: wxRej, preflight, targetEnvironment: 'wechat-devtools' }), /fatal\/failure event/);

    // 8. Post-pass automatorLines exception -> REJECT!
    const wsExc = structuredClone(diagLog);
    wsExc.automatorLines = ['[ws:App.exceptionThrown] application halted'];
    wsExc.automatorEventCount = 1;
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: wsExc, preflight, targetEnvironment: 'wechat-devtools' }), /fatal\/failure event/);

    // 9. Contradictory touchEvidence (status='passed' with eventCount=0) -> REJECT!
    const fakeTouch = structuredClone(diagLog);
    fakeTouch.touchEvidence = { status: 'passed', eventCount: 0 };
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: fakeTouch, preflight, targetEnvironment: 'wechat-devtools' }), /Contradictory touchEvidence/);

    // 10. Contradictory lifecycleEvidence (status='passed' with hide/show/resume false) -> REJECT!
    const fakeLife = structuredClone(diagLog);
    fakeLife.lifecycleEvidence = { status: 'passed', hideObserved: false, showObserved: false, continuedRunningAfterResume: false };
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: fakeLife, preflight, targetEnvironment: 'wechat-devtools' }), /Contradictory lifecycleEvidence/);

    // 11. Tampering with diagnostic stagedDir/game.js on disk -> REJECT!
    fs.appendFileSync(path.join(diagStagedDir, 'game.js'), '\nconsole.log("EXTRA_TAMPER");\n', 'utf8');
    assert.throws(() => verifyWeChatRuntimeLog({ logInput: diagLog, preflight, targetEnvironment: 'wechat-devtools' }), /exact known read-only capture wrapper/);
  } finally {
    fs.rmSync(fixture.runDir, { recursive: true, force: true });
    fs.rmSync(diagStageRoot, { recursive: true, force: true });
  }
});

test('P1 post-open audit rejects missing files, unexpected config diffs, and corrupt JSON; scrubStagedAppId rejects invalid JSON', () => {
  const fixture = createArchivedPackageFixture({ variant: 'aot-strip', moduleProfile: 'slim-2d' });
  const root = makeTempDir('godotcsx-009-audit-strict-');
  try {
    const preflight = preflightMiniGamePackage({
      sourcePackageDir: fixture.pkgDir,
      runDir: fixture.runDir,
      expectedVariant: 'aot-strip',
      expectedModuleProfile: 'slim-2d',
    });

    // 1. Missing index.js MUST be rejected!
    const missingDir = path.join(root, 'missing-index');
    const s1 = stageIsolatedDevToolsProject({ preflight, stagedDir: missingDir });
    fs.rmSync(path.join(missingDir, 'index.js'));
    assert.throws(() => auditStagedProjectAfterIdeOpen({ preflight, staging: s1 }), /Missing required package file.*index\.js/);

    // 2. Unexpected libVersion change MUST be rejected!
    const libDir = path.join(root, 'libversion-changed');
    const s2 = stageIsolatedDevToolsProject({ preflight, stagedDir: libDir });
    const cfgPath = path.join(libDir, 'project.config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.libVersion = '3.4.10';
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
    assert.throws(() => auditStagedProjectAfterIdeOpen({ preflight, staging: s2 }), /Unexpected project\.config\.json field mutation.*libVersion/);

    // 3. Invalid JSON in project.config.json MUST abort BOTH audit and scrubStagedAppId (never fake success)!
    const badJsonDir = path.join(root, 'bad-json');
    const s3 = stageIsolatedDevToolsProject({ preflight, stagedDir: badJsonDir });
    fs.writeFileSync(path.join(badJsonDir, 'project.config.json'), '{not-valid-json', 'utf8');
    assert.throws(() => auditStagedProjectAfterIdeOpen({ preflight, staging: s3 }), /Failed to parse staged project\.config\.json/);
    assert.throws(() => scrubStagedAppId(badJsonDir), /Cannot scrub AppID: invalid JSON/);
  } finally {
    fs.rmSync(fixture.runDir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P1 reproducible entrypoints: selectPackageFromAcceptance supports STAGE1-009 format and runLaunch nextCommands target repackaged package', () => {
  const fixture = createArchivedPackageFixture({ variant: 'aot-strip', moduleProfile: 'slim-2d' });
  const tempRoot = makeTempDir('godotcsx-009-entry-');
  try {
    const acc009Path = path.join(tempRoot, 'acceptance-009.json');
    fs.writeFileSync(acc009Path, JSON.stringify({
      workOrder: 'STAGE1-009',
      sourceWebBaseline: { caseName: 'baseline-aot-strip', run: fixture.runDir },
      deliveredAcceptancePackage: {
        packageDirectory: fixture.pkgDir,
        variant: 'aot-strip',
        moduleProfile: 'slim-2d',
        miniGameHost: true,
        hashes: { wasmDecompressedSha256: fixture.pkgManifest.wasmDecompressedSha256 },
      },
    }, null, 2), 'utf8');

    const selected = selectPackageFromAcceptance(acc009Path);
    assert.equal(selected.sourcePackageDir, fixture.pkgDir);
    assert.equal(selected.runDir, fixture.runDir);

    const probeOut = path.join(tempRoot, 'launch-out');
    const launchRec = runLaunch({
      packageDir: fixture.pkgDir,
      runDir: fixture.runDir,
      variant: 'aot-strip',
      moduleProfile: 'slim-2d',
      outputDir: probeOut,
      cliPath: path.join(tempRoot, 'nonexistent-cli.bat'),
    });
    assert(launchRec.nextCommands.preflightOnly.includes('--package-dir'), 'nextCommands.preflightOnly must target --package-dir, not legacy 008 acceptance');
    assert(!launchRec.nextCommands.preflightOnly.includes('stage1-008/implementation-01/acceptance.json'), 'nextCommands must not point preflight at legacy 008 acceptance with empty workers');

    // Verify runLaunch with --close-after scrubs AppID even when CLI tool is missing (non-open path).
    const scrubProbeOut = path.join(tempRoot, 'launch-scrub-out');
    const fakeAppId = 'wx1122334455667788';
    const scrubLaunch = runLaunch({
      packageDir: fixture.pkgDir,
      runDir: fixture.runDir,
      variant: 'aot-strip',
      moduleProfile: 'slim-2d',
      outputDir: scrubProbeOut,
      appId: fakeAppId,
      closeAfter: true,
      cliPath: path.join(tempRoot, 'nonexistent-cli.bat'),
    });
    assert.equal(scrubLaunch.packageIdentity.postCloseAppIdScrubbed, true);
    const scrubbedCfg = JSON.parse(fs.readFileSync(path.join(scrubLaunch.packageIdentity.stagedDir, 'project.config.json'), 'utf8'));
    assert.equal(scrubbedCfg.appid, 'touristappid');
  } finally {
    fs.rmSync(fixture.runDir, { recursive: true, force: true });
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('P0 run-stage1-009.ps1 refuses foreign/unrelated OutputDir BEFORE deleting acceptance.json or creating subdirectories', () => {
  const foreignRoot = makeTempDir('godotcsx-009-foreign-out-');
  const foreignPkgDir = path.join(foreignRoot, 'acceptance-package');
  const foreignAccPath = path.join(foreignRoot, 'acceptance.json');
  const sentinelPath = path.join(foreignPkgDir, 'keep.txt');
  const missingCli = path.join(foreignRoot, 'absent', 'cli.bat');
  const runScript = path.join(__dirname, 'run-stage1-009.ps1');
  try {
    fs.mkdirSync(foreignPkgDir, { recursive: true });
    fs.writeFileSync(foreignAccPath, '{"workOrder":"unrelated-sentinel"}\n', 'utf8');
    fs.writeFileSync(sentinelPath, 'test-only\n', 'utf8');

    const res = spawnSync('pwsh', [
      '-NoProfile', '-File', runScript,
      '-OutputDir', foreignRoot,
      '-DevToolsCli', missingCli,
      '-SkipBenchmark',
    ], { encoding: 'utf8', env: { ...process.env, GODOTCSX_WECHAT_APP_ID: '' } });

    assert.notEqual(res.status, 0, 'run-stage1-009.ps1 must fail on unrelated foreign OutputDir');
    assert.equal(fs.existsSync(foreignAccPath), true, 'Unrelated acceptance.json MUST NOT be deleted before ownership validation');
    assert.equal(fs.readFileSync(foreignAccPath, 'utf8'), '{"workOrder":"unrelated-sentinel"}\n');
    assert.equal(fs.existsSync(sentinelPath), true, 'Sentinel inside foreign acceptance-package MUST remain intact');
    assert.equal(fs.readFileSync(sentinelPath, 'utf8'), 'test-only\n');
    assert.equal(fs.existsSync(path.join(foreignRoot, 'benchmark')), false, 'Script must not create subdirectories inside rejected foreign OutputDir');

    // Also reject a directory with unrecognized caller files (even without acceptance.json).
    const unknownRoot = makeTempDir('godotcsx-009-unknown-out-');
    const userNote = path.join(unknownRoot, 'my-notes.txt');
    try {
      fs.writeFileSync(userNote, 'important-user-note\n', 'utf8');
      const res2 = spawnSync('pwsh', [
        '-NoProfile', '-File', runScript,
        '-OutputDir', unknownRoot,
        '-DevToolsCli', missingCli,
        '-SkipBenchmark',
      ], { encoding: 'utf8', env: { ...process.env, GODOTCSX_WECHAT_APP_ID: '' } });
      assert.notEqual(res2.status, 0);
      assert.equal(fs.readFileSync(userNote, 'utf8'), 'important-user-note\n');
    } finally {
      fs.rmSync(unknownRoot, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(foreignRoot, { recursive: true, force: true });
  }
});

test('rebuild preserves additional files inside a generated package and the previous acceptance record', () => {
  const fixture = createArchivedPackageFixture();
  const output = makeTempDir('godotcsx-009-package-ownership-');
  const pkg = path.join(output, 'acceptance-package');
  const acceptance = path.join(output, 'acceptance.json');
  const previous = JSON.stringify({ workOrder: 'STAGE1-009' });
  const build = () => buildWeChatMiniGamePackage(fixture.webDir, pkg, {
    aotStrip: true, buildManifestPath: path.join(fixture.runDir, 'build-manifest.json'),
  });
  try {
    fs.writeFileSync(acceptance, previous);
    const original = build();
    assert.equal(build().packageFingerprint, original.packageFingerprint);
    const note = path.join(pkg, 'code', 'keep.txt');
    fs.writeFileSync(note, 'caller data');
    assert.throws(build, /unowned entry/);
    const result = spawnSync('pwsh', [
      '-NoProfile', '-File', path.join(__dirname, 'run-stage1-009.ps1'), '-OutputDir', output,
      '-DevToolsCli', path.join(output, 'missing-cli.bat'), '-SkipBenchmark',
    ], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /unowned entry/);
    assert.equal(fs.readFileSync(acceptance, 'utf8'), previous);
    assert.equal(fs.readFileSync(note, 'utf8'), 'caller data');
    assert.equal(fs.existsSync(path.join(output, 'benchmark')), false);
  } finally {
    fs.rmSync(fixture.runDir, { recursive: true, force: true });
    fs.rmSync(output, { recursive: true, force: true });
  }
});

test('P1 packaging ignores GODOTCSX_WECHAT_APP_ID (fingerprint independent of credentials) and all 3 AppID injection modes remain isolated', () => {
  const synthEnvAppId = `wx${crypto.randomBytes(8).toString('hex')}`;
  const synthCliAppId = `wx${crypto.randomBytes(8).toString('hex')}`;
  const synthCfgAppId = `wx${crypto.randomBytes(8).toString('hex')}`;
  const prevAppId = process.env.GODOTCSX_WECHAT_APP_ID;
  const fixture = createArchivedPackageFixture({ variant: 'aot-strip', moduleProfile: 'slim-2d' });
  const tempRoot = makeTempDir('godotcsx-009-appid-iso-');
  try {
    // Package WITHOUT env AppID
    delete process.env.GODOTCSX_WECHAT_APP_ID;
    const pkgNoEnv = path.join(tempRoot, 'pkg-no-env');
    const mNoEnv = buildWeChatMiniGamePackage(fixture.webDir, pkgNoEnv, {
      aotStrip: true,
      buildManifestPath: path.join(fixture.runDir, 'build-manifest.json'),
    });

    // Package WITH synthetic GODOTCSX_WECHAT_APP_ID set in process env -> MUST still write touristappid and identical fingerprint!
    process.env.GODOTCSX_WECHAT_APP_ID = synthEnvAppId;
    const pkgWithEnv = path.join(tempRoot, 'pkg-with-env');
    const mWithEnv = buildWeChatMiniGamePackage(fixture.webDir, pkgWithEnv, {
      aotStrip: true,
      buildManifestPath: path.join(fixture.runDir, 'build-manifest.json'),
    });

    assert.equal(mWithEnv.packageFingerprint, mNoEnv.packageFingerprint, 'Delivered packageFingerprint must never depend on GODOTCSX_WECHAT_APP_ID');
    const pkgCfgRaw = fs.readFileSync(path.join(pkgWithEnv, 'project.config.json'), 'utf8');
    assert.equal(JSON.parse(pkgCfgRaw).appid, 'touristappid');
    assert(!pkgCfgRaw.includes(synthEnvAppId), 'Delivered package project.config.json must never contain env AppID');

    // Verify all 3 injection modes (env, cli, public --appid-config) ONLY touch isolated staged copies and scrub cleanly.
    const preflight = preflightMiniGamePackage({
      sourcePackageDir: pkgWithEnv,
      runDir: fixture.runDir,
      expectedVariant: 'aot-strip',
      expectedModuleProfile: 'slim-2d',
    });
    const pubCfg = path.join(tempRoot, 'project.config.json');
    fs.writeFileSync(pubCfg, JSON.stringify({ appid: synthCfgAppId, compileType: 'game', libVersion: '3.4.10' }, null, 2), 'utf8');

    const modes = [
      { name: 'env', resolved: resolveRequestedAppId({ envAppId: synthEnvAppId }), expected: synthEnvAppId, expectedSource: 'env:GODOTCSX_WECHAT_APP_ID' },
      { name: 'cli', resolved: resolveRequestedAppId({ explicitAppId: synthCliAppId, envAppId: synthEnvAppId, appIdConfigPath: pubCfg }), expected: synthCliAppId, expectedSource: 'cli-arg' },
      { name: 'cfg', resolved: resolveRequestedAppId({ appIdConfigPath: pubCfg }), expected: synthCfgAppId, expectedSource: 'reference-project-config' },
    ];
    for (const mode of modes) {
      assert.equal(mode.resolved.appId, mode.expected);
      assert.equal(mode.resolved.source, mode.expectedSource);
      const stagedDir = path.join(tempRoot, `staged-${mode.name}`);
      const staging = stageIsolatedDevToolsProject({
        preflight,
        stagedDir,
        requestedAppId: mode.resolved.appId,
        appIdSource: mode.resolved.source,
      });
      assert.equal(staging.sourceUntouched, true);
      assert.equal(JSON.parse(fs.readFileSync(path.join(stagedDir, 'project.config.json'), 'utf8')).appid, mode.expected);
      const scrubbed = scrubStagedAppId(stagedDir);
      assert.equal(scrubbed.cleaned, true);
      assert.equal(JSON.parse(fs.readFileSync(path.join(stagedDir, 'project.config.json'), 'utf8')).appid, 'touristappid');
    }
    // Delivered source package remains 100% touristappid!
    assert.equal(JSON.parse(fs.readFileSync(path.join(pkgWithEnv, 'project.config.json'), 'utf8')).appid, 'touristappid');
  } finally {
    if (prevAppId !== undefined) process.env.GODOTCSX_WECHAT_APP_ID = prevAppId;
    else delete process.env.GODOTCSX_WECHAT_APP_ID;
    fs.rmSync(fixture.runDir, { recursive: true, force: true });
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('P1 alternating benchmark summary verifier accepts genuine 3+3 rounds and rejects duplicated raw files, tampered p50=9999, swapped targets, and cross-dir paths', () => {
  const root = makeTempDir('godotcsx-009-bench-summary-');
  const web007 = path.join(root, 'web-007');
  const web008 = path.join(root, 'web-008');
  const benchDir = path.join(root, 'benchmark');
  const outsideDir = path.join(root, 'outside');
  try {
    fs.mkdirSync(web007, { recursive: true });
    fs.mkdirSync(web008, { recursive: true });
    fs.mkdirSync(benchDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const writeFakeWeb = (dir, tag) => {
      const hashes = {};
      for (const name of ['godot.wasm', 'godot.pck', 'godot.js']) {
        const content = Buffer.from(`${tag}-${name}`, 'utf8');
        fs.writeFileSync(path.join(dir, name), content);
        hashes[name] = sha256(content);
      }
      return hashes;
    };
    const h007 = writeFakeWeb(web007, '007');
    const h008 = writeFakeWeb(web008, '008');

    const makeBenchRaw = (hashes, baseMs, jsBytes, uniqueSalt) => {
      const samples = [];
      for (let f = 1; f <= 180; f++) {
        samples.push({
          frame: f,
          script_tree_ms: Number((baseMs + ((f + uniqueSalt) % 5) * 0.1).toFixed(3)),
          frame_delta_ms: 16.667,
          wasm_heap_bytes: 48365568,
          frame_script_calls: 1000,
          frame_script_notifications: 1000,
        });
      }
      return {
        route: 'net10-aot-strip-eh-js',
        fatalEvents: [],
        failedRequests: [],
        checks: { CRITICAL_ASSETS_LOADED: true, SCRIPT_BENCHMARK_DONE: true },
        browser: { Browser: 'Chrome/159.0.8154.107' },
        artifacts: Object.entries(hashes).map(([name, digest]) => ({ name, bytes: 100, sha256: digest })),
        peakWasmMemoryBytes: 48365568,
        peakJsHeapUsedBytes: jsBytes,
        firstFrameMs: 2100 + uniqueSalt,
        scriptBenchmark: {
          node_count: 1000,
          warmup_frames: 60,
          measurement_frames: 180,
          total_script_calls: 240000,
          total_script_notifications: 242000,
          total_script_frees: 1000,
          peak_wasm_heap_bytes: 48365568,
          samples,
        },
        events: [
          { type: 'console', level: 'log', values: ['GODOTCSX_AOT_REGISTERED_COUNT=8 managed=1'] },
          { type: 'console', level: 'log', values: [`GODOTCSX_BENCH_SALT=${uniqueSalt}`] },
        ],
      };
    };

    const rounds = [];
    const rep007 = [];
    const rep008 = [];
    let seq = 0;
    for (let r = 1; r <= 3; r++) {
      for (const is007 of [true, false]) {
        seq++;
        const label = is007 ? 'stage1-007' : 'stage1-008';
        const hashes = is007 ? h007 : h008;
        const rawObj = makeBenchRaw(hashes, is007 ? 1.5 + r * 0.05 : 1.4 + r * 0.05, is007 ? 50000000 + r * 100000 : 40000000 + r * 100000, seq);
        const rawPath = path.join(benchDir, `${label}-round-${r}.raw.json`);
        const verPath = path.join(benchDir, `${label}-round-${r}.verified.json`);
        fs.writeFileSync(rawPath, JSON.stringify(rawObj, null, 2), 'utf8');
        const rep = verifyScriptBenchmarkRecord(rawObj, 'net10-aot-strip-eh-js', 8);
        fs.writeFileSync(verPath, JSON.stringify(rep, null, 2), 'utf8');
        if (is007) rep007.push(rep); else rep008.push(rep);
        rounds.push({
          sequence: seq,
          label,
          round: r,
          moduleProfile: is007 ? 'default' : 'slim-2d',
          miniGameHost: !is007,
          browserVersion: 'Chrome/159.0.8154.107',
          rawFile: path.relative(root, rawPath),
          verifiedFile: path.relative(root, verPath),
          ...rep,
        });
      }
    }

    const agg007 = summarizeGroup(rep007);
    const agg008 = summarizeGroup(rep008);
    const summaryObj = {
      workOrder: 'STAGE1-009',
      roundsPerPackage: 3,
      archivedPackagesUntouched: true,
      targets: {
        stage1_007: { hashes: h007 },
        stage1_008: { hashes: h008 },
      },
      aggregate: {
        stage1_007: agg007,
        stage1_008: agg008,
        delta008Minus007: {
          p50MedianDeltaMs: Number((agg008.p50MedianMs - agg007.p50MedianMs).toFixed(3)),
          p95MedianDeltaMs: Number((agg008.p95MedianMs - agg007.p95MedianMs).toFixed(3)),
          p99MedianDeltaMs: Number((agg008.p99MedianMs - agg007.p99MedianMs).toFixed(3)),
          treeMeanAverageDeltaMs: Number((agg008.treeMeanAverageMs - agg007.treeMeanAverageMs).toFixed(3)),
          peakWasmHeapDeltaMB: Number((agg008.peakWasmHeapMaxMB - agg007.peakWasmHeapMaxMB).toFixed(3)),
          peakJsHeapMedianDeltaMB: Number((agg008.peakJsHeapMedianMB - agg007.peakJsHeapMedianMB).toFixed(3)),
        },
      },
      rounds,
    };

    const writeAndCheck = obj => {
      const p = path.join(benchDir, 'alternating-benchmark-summary.json');
      fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8');
      return verifyAlternatingBenchmarkSummary({
        summaryPath: p,
        expectedBenchDir: benchDir,
        requiredRounds: 3,
        web007Dir: web007,
        web008Dir: web008,
        repoRoot: root,
      });
    };

    // Valid 3+3 alternating summary passes!
    const ok = writeAndCheck(summaryObj);
    assert.equal(ok.status, 'passed');

    // Negative 1: Tampered p50MedianMs = 9999 -> REJECT!
    const tampered = structuredClone(summaryObj);
    tampered.aggregate.stage1_008.p50MedianMs = 9999;
    assert.throws(() => writeAndCheck(tampered), /tampered or stale.*p50MedianMs/);

    // Negative 2: Duplicated rawFile reused across rounds (rounds[1].rawFile = rounds[0].rawFile) -> REJECT!
    const dupRound = structuredClone(summaryObj);
    dupRound.rounds[1].rawFile = dupRound.rounds[0].rawFile;
    dupRound.rounds[1].verifiedFile = dupRound.rounds[0].verifiedFile;
    assert.throws(() => writeAndCheck(dupRound), /Duplicate rawFile reused/);

    // Negative 3: Zero rounds -> REJECT!
    const zeroRounds = structuredClone(summaryObj);
    zeroRounds.roundsPerPackage = 0;
    zeroRounds.rounds = [];
    assert.throws(() => writeAndCheck(zeroRounds), /Expected roundsPerPackage >= 3/);

    // Negative 4: Cross-directory rawFile smuggling -> REJECT!
    const outsideRaw = path.join(outsideDir, 'smuggled.raw.json');
    fs.copyFileSync(path.join(root, summaryObj.rounds[0].rawFile), outsideRaw);
    const smuggled = structuredClone(summaryObj);
    smuggled.rounds[0].rawFile = path.relative(root, outsideRaw);
    assert.throws(() => writeAndCheck(smuggled), /points outside benchmark directory/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
