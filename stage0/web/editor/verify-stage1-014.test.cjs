'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');

const { parseWasmLdMap, classifyArchive, parseWasmSections, analyzeWasmSize } = require('../../tools/analyze-wasm-size.cjs');
const { generateGodotBuildProfile, verifyBuildProfileAgainstInputs, extractSceneClassReferences } = require('../../tools/generate-godot-build-profile.cjs');
const { selectMonoArchivesFromOfficialRsp } = require('../../tools/select-mono-archives.cjs');
const { compareStartupLogs } = require('../../tools/compare-startup-logs.cjs');
const { buildWeChatMiniGamePackage } = require('../../minigame/build-wechat-minigame.cjs');
const { packPckV3 } = require('./pck-tools.cjs');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const API_PATH = path.join(REPO_ROOT, 'stage0/web/project/extension_api.json');
const PROJECT_ROOT = path.join(REPO_ROOT, 'stage0/web/project');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildMinimalValidWasm(codePayloadLen = 128, dataPayloadLen = 64) {
  const encodeVarUint = n => {
    const out = [];
    let v = n >>> 0;
    do {
      let b = v & 0x7f;
      v >>>= 7;
      if (v !== 0) b |= 0x80;
      out.push(b);
    } while (v !== 0);
    return Buffer.from(out);
  };
  const makeSection = (id, payload) => Buffer.concat([Buffer.from([id]), encodeVarUint(payload.length), payload]);
  const magic = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const codePayload = Buffer.alloc(codePayloadLen, 0x01);
  const dataPayload = Buffer.alloc(dataPayloadLen, 0x41);
  return Buffer.concat([
    magic,
    makeSection(1, Buffer.from([0x00])),
    makeSection(10, codePayload),
    makeSection(11, dataPayload),
  ]);
}

test('analyze-wasm-size parses wasm-ld map, excludes .bss, cleans ThinLTO member names, and meets <= 10% unattributed', () => {
  const tmp = makeTempDir('godotcsx-014-attr-');
  try {
    const wasmPath = path.join(tmp, 'test.wasm');
    const mapPath = path.join(tmp, 'test.map');
    const wasmBytes = buildMinimalValidWasm(10000, 4000);
    fs.writeFileSync(wasmPath, wasmBytes);

    const mapLines = [
      '    Addr      Off     Size Out     In      Symbol',
      '       -        8       10 TYPE',
      '       -       18     2710 CODE',
      '       -       18     1770         bin\\obj\\scene\\test.wasm.lto.libscene.web.template_release.wasm32.nothreads.a(visual_shader.web.template_release.wasm32.nothreads.o at 12345).o:(_Z4funcv)',
      '       -       18     1770                 _Z4funcv',
      '       -     1788      fa0         C:/sdk/runtimes/browser-wasm/native/libmonosgen-2.0.a(gmem.c.o):(mono_init)',
      '       -     2728      fa0 DATA',
      '     400     2728      ea0 .rodata',
      '     400     2728       64         <internal>:(.rodata)',
      '     464     278c      e3c         C:/build/System.Private.CoreLib.dll.o:(.rodata.aot)',
      '    12a0     35c8      100 .data',
      '    12a0     35c8      100         bin/obj/modules/libmodule_godot_physics_2d.web.template_release.wasm32.nothreads.a(sat.o):(.data.tbl)',
      '    13a0     2728     5000 .bss',
      '    13a0     2728     5000         bin/obj/core/libcore.web.template_release.wasm32.nothreads.a(big_bss.o):(.bss.buf)',
    ];
    fs.writeFileSync(mapPath, mapLines.join('\n') + '\n', 'utf8');

    const parsed = parseWasmLdMap(fs.readFileSync(mapPath, 'utf8'));
    assert.equal(parsed.sumCode, 0x1770 + 0xfa0);
    assert.equal(parsed.sumData, 0x64 + 0xe3c + 0x100);
    assert.equal(parsed.bssBytes, 0x5000);
    assert(parsed.byObject.has('libscene.a(visual_shader.o)'), 'ThinLTO member suffix should be cleaned');

    const sections = parseWasmSections(wasmBytes);
    assert.deepEqual(sections.map(s => s.name), ['TYPE', 'CODE', 'DATA']);

    const report = analyzeWasmSize({ mapPath, wasmPath });
    assert.equal(report.totals.meetsUnder10PctUnattributed, true);
    assert(report.totals.unattributedPct <= 10.0);
    assert(report.categories.some(c => c.id === 'godot_scene'));
    assert(report.categories.some(c => c.id === 'mono_runtime'));
    assert(report.categories.some(c => c.id === 'aot_assemblies'));
    assert(report.godotModules.some(m => m.id === 'godot_module:godot_physics_2d'));
    assert.equal(classifyArchive('bin/obj/modules/libmodule_webp.web.template_release.wasm32.nothreads.a').moduleName, 'webp');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('generate-godot-build-profile derives keep-list from api-subset + project scenes + runtime requirements with ancestor closure', () => {
  const { gdbuild, provenance } = generateGodotBuildProfile({
    apiPath: API_PATH,
    projectRoot: PROJECT_ROOT,
    profileName: 'slim-2d-v2',
  });

  assert.equal(gdbuild.type, 'build_profile');
  assert.equal(provenance.inputs.apiPath, 'stage0/web/project/extension_api.json');
  assert.equal(provenance.inputs.projectRoot, 'stage0/web/project');
  assert.equal(provenance.inputs.pckPath, null);
  assert(Array.isArray(gdbuild.disabled_classes) && gdbuild.disabled_classes.length > 500);
  const disabledSet = new Set(gdbuild.disabled_classes);
  const keptMap = new Map(provenance.keptClasses.map(c => [c.className, c]));

  // Every required API subset & scene class MUST be kept with provenance.
  for (const required of ['Object', 'Node', 'CanvasItem', 'Node2D', 'Control', 'ColorRect', 'Timer', 'PackedScene', 'ResourceLoader', 'ClassDB', 'SceneTree', 'Window', 'Viewport', 'InputEventScreenTouch', 'InputEventScreenDrag', 'AudioServer', 'FontFile', 'Theme', 'StyleBoxFlat', 'DPITexture', 'ProjectSettings', 'JSON', 'FileAccess', 'DirAccess']) {
    assert(keptMap.has(required), `Required class missing from keep-list: ${required}`);
    assert(!disabledSet.has(required), `Required class must not be disabled: ${required}`);
    assert(keptMap.get(required).sources.length >= 1, `Missing provenance for ${required}`);
  }

  // Heavy unused classes MUST be disabled.
  for (const dropped of ['VisualShader', 'RenderingDevice', 'TextEdit', 'CodeEdit', 'Tree', 'GraphEdit', 'TileMapLayer', 'TileSet', 'AnimationTree', 'TextServerAdvanced', 'AudioEffectReverb', 'RigidBody2D']) {
    assert(disabledSet.has(dropped), `Expected unused class to be disabled: ${dropped}`);
  }
  // TextServerExtension MUST stay enabled via ancestor closure because TextServerFallback & TextServerDummy inherit from it.
  assert(keptMap.has('TextServerExtension') && !disabledSet.has('TextServerExtension'), 'TextServerExtension must stay kept as ancestor of TextServerFallback/TextServerDummy');

  // CoreBind namespaced class Geometry3D must NOT be placed into global disabled_classes.gen.h.
  assert(!disabledSet.has('Geometry3D'), 'CoreBind::Geometry3D must not be placed in global disabled_classes');

  // Scene extractor detects custom and built-in types accurately.
  const refs = extractSceneClassReferences('[node name="Root" type="Node2D"]\n[sub_resource type="GodotCSXScript" id="1"]\n[node name="Hud" type="Control" parent="."]\n');
  assert.deepEqual(refs, ['Control', 'GodotCSXScript', 'Node2D']);

  // Build-time fail-loud verification on committed slim-2d-v2.gdbuild:
  const profilePath = path.join(REPO_ROOT, 'stage0/web/profiles/slim-2d-v2.gdbuild');
  const okVerify = verifyBuildProfileAgainstInputs({ profilePath, apiPath: API_PATH, projectRoot: PROJECT_ROOT });
  assert.equal(okVerify.verified, true);

  // Negative 1: project scene referencing a disabled class (TileMapLayer) must fail loudly at build time!
  const tmp = makeTempDir('godotcsx-014-prof-neg-');
  try {
    const badProject = path.join(tmp, 'proj');
    fs.mkdirSync(badProject, { recursive: true });
    fs.writeFileSync(path.join(badProject, 'bad.tscn'), '[gd_scene format=3]\n[node name="BadMap" type="TileMapLayer"]\n', 'utf8');
    assert.throws(
      () => verifyBuildProfileAgainstInputs({ profilePath, apiPath: API_PATH, projectRoot: badProject }),
      /TileMapLayer.*scene:project:bad\.tscn/
    );

    // Negative 2: profile disabling an ancestor (CanvasItem) of API subset class Node2D must fail loudly!
    const badProfile = path.join(tmp, 'bad.gdbuild');
    fs.writeFileSync(badProfile, JSON.stringify({ type: 'build_profile', disabled_build_options: {}, disabled_classes: ['CanvasItem'] }), 'utf8');
    assert.throws(
      () => verifyBuildProfileAgainstInputs({ profilePath: badProfile, apiPath: API_PATH, projectRoot: PROJECT_ROOT }),
      /CanvasItem.*api-subset/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('select-mono-archives honors official emcc-link.rsp stubs and rejects conflicting EH or timezone mismatches', () => {
  const tmp = makeTempDir('godotcsx-014-mono-');
  try {
    const rt = path.join(tmp, 'native');
    fs.mkdirSync(rt, { recursive: true });
    const allArchives = [
      'libmonosgen-2.0.a',
      'libmono-ee-interp.a',
      'libmono-wasm-eh-js.a',
      'libmono-wasm-eh-wasm.a',
      'libmono-wasm-nosimd.a',
      'libmono-wasm-simd.a',
      'libmono-component-debugger-static.a',
      'libmono-component-debugger-stub-static.a',
      'libmono-component-diagnostics_tracing-static.a',
      'libmono-component-diagnostics_tracing-stub-static.a',
      'wasm-bundled-timezones.a',
    ];
    for (const name of allArchives) {
      fs.writeFileSync(path.join(rt, name), Buffer.alloc(1024));
    }

    const linkRsp = path.join(tmp, 'emcc-link.rsp');
    const compileRsp = path.join(tmp, 'emcc-compile.rsp');
    fs.writeFileSync(linkRsp, [
      '-O2',
      `"${path.join(rt, 'libmonosgen-2.0.a')}"`,
      `"${path.join(rt, 'libmono-ee-interp.a')}"`,
      `"${path.join(rt, 'libmono-wasm-eh-js.a')}"`,
      `"${path.join(rt, 'libmono-wasm-nosimd.a')}"`,
      `"${path.join(rt, 'libmono-component-debugger-stub-static.a')}"`,
      `"${path.join(rt, 'libmono-component-diagnostics_tracing-stub-static.a')}"`,
    ].join('\n'));
    fs.writeFileSync(compileRsp, '-Oz\n-DINVARIANT_TIMEZONE=1\n-DINVARIANT_GLOBALIZATION=1\n');

    const ok = selectMonoArchivesFromOfficialRsp({
      emccLinkRspPath: linkRsp,
      emccCompileRspPath: compileRsp,
      runtimeRoot: rt,
      exceptionMode: 'js',
    });
    assert.equal(ok.invariantTimezoneDefine, true);
    assert.equal(ok.selectedCount, 6);
    assert(ok.excluded.some(a => a.name === 'libmono-component-debugger-static.a'));
    assert(ok.excluded.some(a => a.name === 'libmono-component-diagnostics_tracing-static.a'));
    assert(ok.excluded.some(a => a.name === 'wasm-bundled-timezones.a'));

    // Negative: requesting wasm EH when rsp has js EH must throw.
    assert.throws(() => selectMonoArchivesFromOfficialRsp({
      emccLinkRspPath: linkRsp,
      emccCompileRspPath: compileRsp,
      runtimeRoot: rt,
      exceptionMode: 'wasm',
    }), /missing expected exception archive/i);

    // Negative: missing -DINVARIANT_TIMEZONE when wasm-bundled-timezones.a was omitted must throw.
    const badCompileRsp = path.join(tmp, 'bad-compile.rsp');
    fs.writeFileSync(badCompileRsp, '-Oz\n-DINVARIANT_GLOBALIZATION=1\n');
    assert.throws(() => selectMonoArchivesFromOfficialRsp({
      emccLinkRspPath: linkRsp,
      emccCompileRspPath: badCompileRsp,
      runtimeRoot: rt,
      exceptionMode: 'js',
    }), /omitted wasm-bundled-timezones\.a without -DINVARIANT_TIMEZONE/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('compare-startup-logs passes clean logs and catches missing class / failed resource / binding failure regressions', () => {
  const baseline = [
    'GODOTCSX_GODOT_BINDINGS=PASS',
    'GODOTCSX_HOT_RELOAD=DISABLED_AOT_STRIP',
    '/__w/1/s/src/runtime/src/mono/mono/profiler/browser.c:367 <disabled>',
    'GODOTCSX_FIRST_FRAME=PASS',
  ];
  const cleanCandidate = [
    ...baseline,
    'GODOTCSX_ENGINE=PASS',
  ];
  const ok = compareStartupLogs({ label: 'clean', baselineInput: baseline, candidateInput: cleanCandidate });
  assert.equal(ok.passed, true);
  assert.equal(ok.newDiagnosticCount, 0);
  assert.equal(ok.bindingsPassObserved, true);

  // Negative 1: disabled class missing at runtime -> fail-loud detected!
  const missingClassCandidate = [
    ...baseline,
    "ERROR: Cannot instantiate class 'TileMapLayer'.",
  ];
  const bad1 = compareStartupLogs({ label: 'missing-class', baselineInput: baseline, candidateInput: missingClassCandidate });
  assert.equal(bad1.passed, false);
  assert.equal(bad1.newDiagnosticCount, 1);

  // Negative 2: missing loader / resource failure -> fail-loud detected!
  const missingLoaderCandidate = [
    ...baseline,
    'ERROR: No loader found for resource: res://icon.webp',
  ];
  const bad2 = compareStartupLogs({ label: 'missing-loader', baselineInput: baseline, candidateInput: missingLoaderCandidate });
  assert.equal(bad2.passed, false);
  assert.equal(bad2.newDiagnosticCount, 1);

  // Negative 3: GODOTCSX_GODOT_BINDINGS=FAIL_METHOD_Node2D.get_position -> fail-loud detected!
  const bindingFailCandidate = [
    'GODOTCSX_GODOT_BINDINGS=FAIL_METHOD_Node2D.get_position',
  ];
  const bad3 = compareStartupLogs({ label: 'binding-fail', baselineInput: baseline, candidateInput: bindingFailCandidate });
  assert.equal(bad3.passed, false);
  assert.equal(bad3.bindingsFailObserved, true);
});

test('build-wechat-minigame keeps 5.00 MB budget, records headroom in manifest, and prints headroom line in MB on CLI', () => {
  const tmp = makeTempDir('godotcsx-014-headroom-');
  try {
    const webDir = path.join(tmp, 'web');
    const pkgDir = path.join(tmp, 'pkg');
    fs.mkdirSync(webDir, { recursive: true });

    const wasmBytes = Buffer.alloc(65536, 0x22);
    const wasmBr = zlib.brotliCompressSync(wasmBytes);
    const pckBytes = packPckV3({
      'project.godot': '[application]\nconfig/name="Test"\n',
      'editor_scene.tscn': '[gd_scene format=3]\n[node name="CSharpScriptPlayer" type="Node2D"]\n',
      'scenes/collectible_item.tscn': '[gd_scene format=3]\n[node name="CollectibleItem" type="Node2D"]\n',
    });
    const runtimeJs = 'var Godot=function(){return {};};if(typeof exports==="object"&&typeof module==="object")module.exports=Godot;';
    fs.writeFileSync(path.join(webDir, 'godot.wasm'), wasmBytes);
    fs.writeFileSync(path.join(webDir, 'godot.wasm.br'), wasmBr);
    fs.writeFileSync(path.join(webDir, 'godot.pck'), pckBytes);
    fs.writeFileSync(path.join(webDir, 'godot.js'), runtimeJs);
    fs.writeFileSync(path.join(webDir, 'godot.runtime.js'), runtimeJs);

    const manifest = buildWeChatMiniGamePackage(webDir, pkgDir, { aotStrip: true, noBuildManifest: true });
    assert.equal(manifest.budgets.maxGodotSubpackageMB, 5.0);
    assert.equal(typeof manifest.godotSubpackageHeadroomMB, 'number');
    assert.equal(manifest.godotSubpackageHeadroomMB, manifest.budgets.godotSubpackageHeadroomMB);
    assert(manifest.godotSubpackageHeadroomMB > 4.9);

    // CLI emits valid JSON on stdout AND headroom line in MB on stderr.
    const pkgDir2 = path.join(tmp, 'pkg-cli');
    const cli = spawnSync(process.execPath, [
      path.join(REPO_ROOT, 'stage0/minigame/build-wechat-minigame.cjs'),
      webDir,
      pkgDir2,
      '--aot-strip',
      '--no-build-manifest',
    ], { encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr);
    const parsed = JSON.parse(cli.stdout);
    assert.equal(parsed.budgets.maxGodotSubpackageMB, 5.0);
    assert.match(cli.stderr, /GODOTCSX_GODOT_SUBPACKAGE_HEADROOM: used=\d+\.\d{3} MB \/ limit=5\.00 MB, remaining=\d+\.\d{3} MB/);

    // Still rejects godot subpackage exceeding 5.00 MB!
    const oversizedWebDir = path.join(tmp, 'web-oversize');
    fs.mkdirSync(oversizedWebDir, { recursive: true });
    // Create an incompressible random buffer > 5.00 MB for godot.wasm.br (matching raw via brotli).
    const bigRaw = require('node:crypto').randomBytes(5 * 1048576 + 65536);
    const bigBr = zlib.brotliCompressSync(bigRaw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 1 } });
    assert(bigBr.length > 5 * 1048576);
    fs.writeFileSync(path.join(oversizedWebDir, 'godot.wasm'), bigRaw);
    fs.writeFileSync(path.join(oversizedWebDir, 'godot.wasm.br'), bigBr);
    fs.writeFileSync(path.join(oversizedWebDir, 'godot.pck'), pckBytes);
    fs.writeFileSync(path.join(oversizedWebDir, 'godot.js'), runtimeJs);
    fs.writeFileSync(path.join(oversizedWebDir, 'godot.runtime.js'), runtimeJs);
    assert.throws(
      () => buildWeChatMiniGamePackage(oversizedWebDir, path.join(tmp, 'pkg-over'), { aotStrip: true, noBuildManifest: true }),
      /godot subpackage .* exceeds budget 5\.00 MB/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MonoWasmHost.cpp fails loudly with GODOTCSX_GODOT_BINDINGS=FAIL_METHOD_* when a required class or method is disabled', () => {
  const hostCpp = fs.readFileSync(path.join(REPO_ROOT, 'stage0/web/godotcsx_web_static/MonoWasmHost.cpp'), 'utf8');
  assert(hostCpp.includes('GODOTCSX_GODOT_BINDINGS=FAIL_METHOD_'), 'MonoWasmHost must emit fail-loud method binding marker');
  assert(hostCpp.includes('GODOTCSX_GODOT_BINDINGS=PASS'), 'MonoWasmHost must emit bindings pass marker');
});

test('build-stage0.ps1 -ResumeBuild rejects slim-2d vs slim-2d-v2 mismatch and run-stage1-014.ps1 forbids preview QR', () => {
  const tmp = makeTempDir('godotcsx-014-resume-');
  const projectDir = path.join(tmp, 'project');
  const runDir = path.join(tmp, 'run-1');
  try {
    fs.mkdirSync(path.join(projectDir, 'managed'), { recursive: true });
    fs.mkdirSync(path.join(runDir, 'managed'), { recursive: true });
    fs.mkdirSync(path.join(runDir, 'generated'), { recursive: true });
    const playerPath = path.join(projectDir, 'managed', 'MyCSharpNode.cs');
    const playerBytes = Buffer.from('public class MyCSharpNode {}\n', 'utf8');
    fs.writeFileSync(playerPath, playerBytes);
    fs.writeFileSync(path.join(projectDir, 'project.godot'), 'config_version=5\n', 'utf8');
    fs.writeFileSync(path.join(projectDir, 'editor_scene.tscn'), '[gd_scene format=3]\n', 'utf8');
    const sha = require('node:crypto').createHash('sha256').update(playerBytes).digest('hex');
    const exportsCs = path.join(runDir, 'managed', 'ScriptExports.g.cs');
    const exportsJson = path.join(runDir, 'generated', 'script-exports.json');
    fs.writeFileSync(exportsCs, '// generated\n', 'utf8');
    fs.writeFileSync(exportsJson, JSON.stringify({ schema: 2, scripts: [{ resPath: 'res://managed/MyCSharpNode.cs', sourceSha256: sha }] }), 'utf8');
    fs.writeFileSync(path.join(runDir, 'build-manifest.json'), JSON.stringify({
      outputRoot: runDir,
      projectRoot: projectDir,
      businessSource: playerPath,
      businessSourceSha256: sha.toUpperCase(),
      businessScripts: [{ resPath: 'res://managed/MyCSharpNode.cs', path: playerPath, sha256: sha.toUpperCase() }],
      generatedScriptExports: exportsCs,
      generatedMetadata: exportsJson,
      miniGameHost: true,
      moduleProfile: 'slim-2d',
      route: 'net10',
      variant: 'aot-strip',
      exceptionMode: 'js',
    }, null, 2), 'utf8');

    const r = spawnSync('pwsh', [
      '-NoProfile', '-File', path.join(REPO_ROOT, 'stage0/web/build-stage0.ps1'),
      '-Route', 'net10', '-Variant', 'aot-strip', '-ModuleProfile', 'slim-2d-v2',
      '-MiniGameHost', '-Step', 'Package', '-ResumeBuild', runDir,
    ], { encoding: 'utf8' });
    assert.notEqual(r.status, 0, 'Resuming slim-2d manifest with slim-2d-v2 must fail');
    assert.match(r.stdout + r.stderr, /module profile must match its manifest/i);

    const run014Text = fs.readFileSync(path.join(REPO_ROOT, 'stage0/web/editor/run-stage1-014.ps1'), 'utf8');
    assert(!run014Text.includes('GeneratePreviewQr'), 'run-stage1-014.ps1 must not expose preview QR generation');
    assert(!run014Text.includes('generate-wechat-preview-qr.cjs'), 'run-stage1-014.ps1 must not call preview QR script');

    const readmeText = fs.readFileSync(path.join(REPO_ROOT, 'stage0/minigame/README.md'), 'utf8');
    assert(readmeText.includes('run-stage1-014.ps1'), 'README.md must document run-stage1-014.ps1');
    assert(readmeText.includes('slim-2d-v2'), 'README.md must document slim-2d-v2');
    assert(!readmeText.includes('-AppIdConfigPath'), 'README.md must not use invalid -AppIdConfigPath');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('startup comparison requires the bindings marker and honors structured console severity', t => {
  const dir = makeTempDir('startup-log-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pass = 'GODOTCSX_GODOT_BINDINGS=PASS';
  const compare = candidateInput => compareStartupLogs({ label: 'startup', baselineInput: [pass], candidateInput });
  assert.equal(compare(['GODOTCSX_FIRST_FRAME=PASS']).passed, false);
  const capture = path.join(dir, 'capture.json');
  for (const data of [
    ...['warning', 'error'].map(level => ({ events: [
      { type: 'console', level: 'log', values: [pass] },
      { type: 'console', level, values: ['font unavailable'] },
    ] })),
    { lines: [pass, 'font unavailable'], records: [
      { level: 'log', text: pass }, { level: 'warn', text: 'font unavailable' },
    ] },
  ]) {
    fs.writeFileSync(capture, JSON.stringify(data));
    const result = compare(capture);
    assert.equal(result.bindingsPassObserved, true);
    assert.equal(result.newDiagnosticCount, 1);
    assert.equal(result.passed, false);
  }
});

test('profile rejects required custom classes and spaced scene type assignments', t => {
  const dir = makeTempDir('profile-guard-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const profile = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'stage0/web/profiles/slim-2d-v2.gdbuild'), 'utf8'));
  const profilePath = path.join(dir, 'test.gdbuild');
  const verify = projectRoot => verifyBuildProfileAgainstInputs({ profilePath, apiPath: API_PATH, projectRoot });
  for (const name of ['MonoWasmHost', 'GodotCSXScript', 'TextServerFallback']) {
    fs.writeFileSync(profilePath, JSON.stringify({ ...profile, disabled_classes: [...profile.disabled_classes, name] }));
    assert.throws(() => verify(PROJECT_ROOT), new RegExp(name + ' \\(needed by'));
  }
  fs.writeFileSync(profilePath, JSON.stringify(profile));
  fs.writeFileSync(path.join(dir, 'test.tscn'), '[gd_scene format=3]\n[node name="Body" type = "RigidBody2D"]\n');
  assert.throws(() => verify(dir), /RigidBody2D .*needed by scene/);
});
