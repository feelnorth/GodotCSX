'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const repoRoot = path.resolve(__dirname, '../../..');
const apiPath = path.join(repoRoot, 'stage0/web/project/extension_api.json');
const gdbuildPath = path.join(repoRoot, 'stage0/web/profiles/slim-2d-v2.gdbuild');
const apiTableGen = path.join(repoRoot, 'stage0/tools/generate-godot-api-table.cjs');
const csharpStubsGen = path.join(repoRoot, 'stage0/tools/generate-csharp-api-stubs.cjs');
const exportGenProj = path.join(__dirname, 'addons/godotcsx/export-generator/ExportGenerator.csproj');
const packScript = path.join(repoRoot, 'stage0/web/pack-project.gd');
const dotnetExe = path.join(repoRoot, '.tools/dotnet-10/dotnet.exe');
const verifier = require('./verify-stage2-001.cjs');
const { requestedMethods } = require('../../tools/godot-api-subset.cjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

let cachedExportGenDll = null;
function ensureBuiltExportGen() {
  if (cachedExportGenDll && fs.existsSync(cachedExportGenDll)) return cachedExportGenDll;
  const dotnet = fs.existsSync(dotnetExe) ? dotnetExe : 'dotnet';
  const r = cp.spawnSync(dotnet, ['build', exportGenProj, '--configuration', 'Debug'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      UseSharedCompilation: 'false',
      MSBUILDDISABLENODEREUSE: '1',
      DOTNET_CLI_USE_MSBUILD_SERVER: '0',
    },
  });
  assert.equal(r.status, 0, `ExportGenerator build failed: ${r.stderr}\n${r.stdout}`);
  cachedExportGenDll = path.join(path.dirname(exportGenProj), 'bin/Debug/net10.0/ExportGenerator.dll');
  assert(fs.existsSync(cachedExportGenDll), `Missing built ExportGenerator.dll at ${cachedExportGenDll}`);
  return cachedExportGenDll;
}

function runExportGen(tmpDir, csContents, fileName = 'TestNode.cs') {
  const srcDir = path.join(tmpDir, 'proj/managed');
  const outDir = path.join(tmpDir, 'out');
  fs.mkdirSync(srcDir, { recursive: true });
  const csPath = path.join(srcDir, fileName);
  fs.writeFileSync(csPath, csContents, 'utf8');
  const dotnet = fs.existsSync(dotnetExe) ? dotnetExe : 'dotnet';
  const dll = ensureBuiltExportGen();
  const r = cp.spawnSync(
    dotnet,
    [dll, '--root', path.join(tmpDir, 'proj'), '--output', outDir, csPath],
    { encoding: 'utf8' }
  );
  return { ...r, outDir, csPath };
}

test('STAGE2-001 ABI slots 0..37 are immutable, total slots >= 95, and all bound classes are enabled in slim-2d-v2', () => {
  const summary = verifier.verifyBindingSubset({ apiPath, gdbuildPath });
  assert.equal(summary.passed, true);
  assert.equal(summary.frozenStage1SlotCount, 38);
  assert(summary.totalMethodCount >= 95, `Expected >= 95 methods, got ${summary.totalMethodCount}`);
  for (const requiredClass of [
    'Node', 'CanvasItem', 'CanvasLayer', 'Node2D', 'Sprite2D', 'AnimatedSprite2D',
    'Camera2D', 'ColorRect', 'Control', 'Label', 'BaseButton', 'Button',
    'TextureButton', 'TextureRect', 'Range', 'Timer', 'AudioStreamPlayer',
    'Image', 'ImageTexture', 'ClassDB',
  ]) {
    assert(summary.boundClasses.includes(requiredClass), `Missing bound class ${requiredClass}`);
  }
});

test('STAGE2-001 binding generators emit Vector2/Vector2I/Rect2/Color, NodePathScope, ClassDB lookup, and C++ static_assert ABI checks', () => {
  const tmp = makeTempDir('godotcsx-stage2-gen-');
  try {
    const headerOut = path.join(tmp, 'godotcsx_api_bindings.h');
    const csOut = path.join(tmp, 'GodotApi.g.cs');

    const r1 = cp.spawnSync(process.execPath, [apiTableGen, '--api', apiPath, '--output', headerOut], { encoding: 'utf8' });
    assert.equal(r1.status, 0, r1.stderr);
    const headerSrc = fs.readFileSync(headerOut, 'utf8');
    assert(headerSrc.includes(`GODOTCSX_METHOD_COUNT = ${requestedMethods.length}`));
    assert(headerSrc.includes('GODOTCSX_METHOD_NODE_GET_CHILD_COUNT = 0'));
    assert(headerSrc.includes('GODOTCSX_METHOD_CANVASITEM_SET_VISIBLE = 37'));

    const r2 = cp.spawnSync(process.execPath, [csharpStubsGen, '--api', apiPath, '--output', csOut], { encoding: 'utf8' });
    assert.equal(r2.status, 0, r2.stderr);
    const csSrc = fs.readFileSync(csOut, 'utf8');
    for (const token of [
      'public struct Vector2 : IEquatable<Vector2>',
      'public struct Vector2I : IEquatable<Vector2I>',
      'public struct Rect2 : IEquatable<Rect2>',
      'public struct Color : IEquatable<Color>',
      'internal ref struct NodePathScope',
      'public static bool IsInstanceOfClass(',
      'public Label? GetLabel(string path)',
      'public Button? GetButton(string path)',
      'public Sprite2D? GetSprite2D(string path)',
      'public class Sprite2D : Node2D',
      'public class AnimatedSprite2D : Node2D',
      'public class Camera2D : Node2D',
      'public class CanvasLayer : Node',
      'public class Label : Control',
      'public class Button : BaseButton',
      'public class CheckBox : Button',
      'public class TextureButton : BaseButton',
      'public class TextureRect : Control',
      'public class ProgressBar : Range',
      'public class HSlider : Range',
      'public class Timer : Node',
      'public class AudioStreamPlayer : Node',
      'public sealed class Image : Resource',
      'public sealed class ImageTexture : Texture2D',
    ]) {
      assert(csSrc.includes(token), `Generated GodotApi.g.cs missing '${token}'`);
    }

    const hostCpp = fs.readFileSync(path.join(repoRoot, 'stage0/web/godotcsx_web_static/MonoWasmHost.cpp'), 'utf8');
    for (const check of ['sizeof(Vector2) == 8', 'sizeof(Vector2i) == 8', 'sizeof(Rect2) == 16', 'sizeof(Color) == 16']) {
      assert(hostCpp.includes(check), `MonoWasmHost.cpp missing static_assert '${check}'`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('STAGE2-001 ExportGenerator supports Vector2/Color (zero-EH ScriptExports.g.cs) and rejects invalid/non-finite/non-literal defaults', () => {
  const tmp = makeTempDir('godotcsx-stage2-exp-');
  try {
    const validCs = `using Godot;
namespace Demo;
public sealed class ValidUiNode : ControlScript
{
    [Export] public int Level = 3;
    [Export] public bool Enabled = true;
    [Export] public float Speed = 2.5f;
    [Export] public string Title = "hello";
    [Export] public Vector2 Offset = new Vector2(12.5f, -8.0f);
    [Export] public Godot.Vector2 ShortOffset = new(1f, 2f);
    [Export] public Vector2 ZeroVec = Vector2.Zero;
    [Export] public Color TintRgb = new Color(0.25f, 0.5f, 0.75f);
    [Export] public Godot.Color TintRgba = new(0.1f, 0.2f, 0.3f, 0.4f);
    [Export] public Color WhiteTint = Color.White;
    public ValidUiNode(nint owner) : base(owner) {}
}`;
    const okDir = path.join(tmp, 'ok');
    const ok = runExportGen(okDir, validCs, 'ValidUiNode.cs');
    assert.equal(ok.status, 0, ok.stderr + ok.stdout);

    const meta = JSON.parse(fs.readFileSync(path.join(ok.outDir, 'script-exports.json'), 'utf8'));
    assert.equal(meta.schema, 2);
    assert.equal(meta.scripts.length, 1);
    const fields = meta.scripts[0].fields;
    assert.equal(fields.length, 10);
    assert.deepEqual(fields.find(f => f.name === 'Offset'), { index: 4, name: 'Offset', kind: 'vector2', value: { x: 12.5, y: -8 } });
    assert.deepEqual(fields.find(f => f.name === 'ShortOffset'), { index: 5, name: 'ShortOffset', kind: 'vector2', value: { x: 1, y: 2 } });
    assert.deepEqual(fields.find(f => f.name === 'ZeroVec'), { index: 6, name: 'ZeroVec', kind: 'vector2', value: { x: 0, y: 0 } });
    assert.deepEqual(fields.find(f => f.name === 'TintRgb'), { index: 7, name: 'TintRgb', kind: 'color', value: { r: 0.25, g: 0.5, b: 0.75, a: 1 } });
    assert.deepEqual(fields.find(f => f.name === 'TintRgba').kind, 'color');
    assert.deepEqual(fields.find(f => f.name === 'WhiteTint'), { index: 9, name: 'WhiteTint', kind: 'color', value: { r: 1, g: 1, b: 1, a: 1 } });

    const hdr = fs.readFileSync(path.join(ok.outDir, 'script_exports.generated.h'), 'utf8');
    assert(hdr.includes('GODOTCSX_VALUE_VECTOR2 = 5'));
    assert(hdr.includes('GODOTCSX_VALUE_COLOR = 6'));
    assert(hdr.includes('Variant::VECTOR2, Vector2(12.5f, -8.0f)'));
    assert(hdr.includes('Variant::COLOR, Color(0.25f, 0.5f, 0.75f, 1.0f)'));

    const genCs = fs.readFileSync(path.join(ok.outDir, 'ScriptExports.g.cs'), 'utf8');
    assert(genCs.includes('KindVector2 = 5'));
    assert(genCs.includes('KindColor = 6'));
    assert(!/\b(try|catch|finally|using)\b/.test(genCs), 'Generated ScriptExports.g.cs MUST NOT contain try/catch/finally/using');

    // Negative counterexamples MUST all be rejected!
    const badCases = [
      ['nan-vec2', '[Export] public Vector2 Bad = new Vector2(float.NaN, 1f);'],
      ['inf-color', '[Export] public Color Bad = new Color(float.PositiveInfinity, 0f, 0f, 1f);'],
      ['non-literal-vec2', 'static float F() => 1f; [Export] public Vector2 Bad = new Vector2(F(), 2f);'],
      ['wrong-arity-vec2', '[Export] public Vector2 Bad = new Vector2(1f);'],
      ['wrong-arity-color', '[Export] public Color Bad = new Color(1f, 2f);'],
      ['mismatched-ctor', '[Export] public Vector2 Bad = new Color(1f, 2f, 3f);'],
      ['unsupported-rect2', '[Export] public Rect2 Bad = new Rect2(0f, 0f, 1f, 1f);'],
    ];
    for (const [name, memberCode] of badCases) {
      const badCs = `using Godot;\nnamespace Demo;\npublic sealed class Bad_${name.replace(/[^A-Za-z0-9]/g, '_')} : ControlScript { ${memberCode} public Bad_${name.replace(/[^A-Za-z0-9]/g, '_')}(nint o):base(o){} }`;
      const res = runExportGen(path.join(tmp, 'bad-' + name), badCs, 'BadNode.cs');
      assert.notEqual(res.status, 0, `Expected ExportGenerator to reject invalid case '${name}'`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('STAGE2-001 pack-project.gd accepts valid Vector2/Color .tscn overrides and rejects wrong-type/non-finite overrides', (t) => {
  const godotEditor = process.env.GODOT_EDITOR || 'D:\\Godot_v4.6.2\\Godot_v4.6.2-stable_win64_console.exe';
  if (!fs.existsSync(godotEditor)) {
    t.skip(`Godot 4.6.2 editor not installed at ${godotEditor}`);
    return;
  }
  const tmp = makeTempDir('godotcsx-stage2-pack-');
  try {
    const csCode = `using Godot;
namespace Demo;
public sealed class PackTestNode : ControlScript
{
    [Export] public Vector2 SpawnOffset = new Vector2(1f, 2f);
    [Export] public Color BadgeColor = new Color(0.2f, 0.4f, 0.6f, 1.0f);
    public PackTestNode(nint owner) : base(owner) {}
}`;
    const gen = runExportGen(tmp, csCode, 'PackTestNode.cs');
    assert.equal(gen.status, 0, gen.stderr + gen.stdout);

    const projDir = path.join(tmp, 'proj');
    const managedDir = path.join(tmp, 'managed-out');
    fs.mkdirSync(managedDir, { recursive: true });
    fs.copyFileSync(path.join(gen.outDir, 'script-exports.json'), path.join(managedDir, 'script-exports.json'));
    fs.copyFileSync(gen.csPath, path.join(managedDir, 'PackTestNode.cs'));
    fs.writeFileSync(path.join(projDir, 'project.godot'), 'config_version=5\n\n[application]\nrun/main_scene="res://main.tscn"\n', 'utf8');
    fs.writeFileSync(path.join(projDir, 'main.gd'), 'extends Node\n', 'utf8');
    fs.writeFileSync(path.join(projDir, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n', 'utf8');
    fs.writeFileSync(path.join(projDir, 'global_script_class_cache.cfg'), 'list=[]\n', 'utf8');

    const runPack = (sceneBody, pckName) => {
      fs.writeFileSync(path.join(projDir, 'editor_scene.tscn'), sceneBody, 'utf8');
      return cp.spawnSync(godotEditor, ['--headless', '--script', packScript, '--', projDir, managedDir, path.join(tmp, pckName)], { encoding: 'utf8' });
    };

    const validScene = `[gd_scene format=3]

[ext_resource type="Script" path="res://managed/PackTestNode.cs" id="1"]

[node name="Root" type="Control"]
script = ExtResource("1")
SpawnOffset = Vector2(48.25, -16.5)
BadgeColor = Color(0.9, 0.35, 0.15, 0.85)
`;
    const okPack = runPack(validScene, 'valid.pck');
    assert.equal(okPack.status, 0, okPack.stderr + okPack.stdout);

    const badOverrides = [
      ['vec2-int', 'SpawnOffset = 42\nBadgeColor = Color(0.1, 0.2, 0.3, 1.0)'],
      ['vec2-color', 'SpawnOffset = Color(0.1, 0.2, 0.3, 1.0)\nBadgeColor = Color(0.1, 0.2, 0.3, 1.0)'],
      ['color-vec2', 'SpawnOffset = Vector2(1, 2)\nBadgeColor = Vector2(1, 2)'],
      ['color-string', 'SpawnOffset = Vector2(1, 2)\nBadgeColor = "#ff0000"'],
      ['vec2-inf', 'SpawnOffset = Vector2(inf, 0)\nBadgeColor = Color(0.1, 0.2, 0.3, 1.0)'],
    ];
    for (const [label, props] of badOverrides) {
      const badScene = `[gd_scene format=3]\n\n[ext_resource type="Script" path="res://managed/PackTestNode.cs" id="1"]\n\n[node name="Root" type="Control"]\nscript = ExtResource("1")\n${props}\n`;
      const badPack = runPack(badScene, `${label}.pck`);
      assert.notEqual(badPack.status, 0, `Expected pack-project.gd to reject '${label}'`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('STAGE2-001 verifyStage2001Delivery accepts valid synthetic delivery and rejects counterexamples', () => {
  const mkEvents = (methodsCount = requestedMethods.length, includeSuite = true, includeExport = true) => [
    { type: 'console', values: [`GODOTCSX_API_TABLE=PASS methods=${methodsCount} size=600 offset=8`] },
    ...(includeExport ? [{ type: 'console', values: ['GODOTCSX_STAGE2_001_EXPORT=PASS vec2=1 color=1'] }] : []),
    ...(includeSuite ? [{ type: 'console', values: ['GODOTCSX_STAGE2_001_SUITE=PASS controls=14 type_safety=true exports=6 timer_callbacks=1 button_callbacks=1 pointer_events=3'] }] : []),
    { type: 'console', values: ['GODOTCSX_STAGE1_015_SUITE=PASS'] },
  ];

  const baseInput = () => ({
    desktopVerified: {
      variant: 'aot-strip',
      moduleProfile: 'slim-2d-v2',
      miniGameHost: true,
      fatal: 0,
      strict: 'passed',
      strictFull: 'passed',
      scriptCount: 5,
      sizes: [
        { name: 'godot.wasm', rawBytes: 16000000, brotliBytes: 3420000 },
        { name: 'godot.pck', rawBytes: 1100000, brotliBytes: 270000 },
      ],
    },
    desktopSmokeRecord: { events: mkEvents() },
    benchmarkVerified: { totalScriptCalls: 240000, totalScriptFrees: 1000 },
    benchmarkAllocVerified: { steadyStateManagedAllocation: { totalBytes: 0, totalMB: 0, meanMBPerFrame: 0 } },
    minigameVerified: { variant: 'aot-strip' },
    minigameSmokeRecord: { events: mkEvents() },
    packageManifest: {
      mainPackageBytes: 1200000,
      mainPackageMB: 1.144,
      godotSubpackageBytes: 3420000,
      godotSubpackageMB: 3.262,
      assetsSubpackageBytes: 400000,
      assetsSubpackageMB: 0.381,
      totalBytes: 5020000,
      totalPackageMB: 4.787,
      budgets: { allPassed: true },
    },
    managedIlReport: {
      noEhRetained: 0,
      zeroIlTypes: verifier.STAGE2_ZERO_IL_TYPES.map(t => ({ fullTypeName: t.fullTypeName, executableIlBytes: 0 })),
    },
    regressions: {
      allPassed: true,
      realClock: { passed: true, tests: 115, pass: 115, fail: 0, skipped: 0, cancelled: 0 },
      plus30dClock: { passed: true, tests: 115, pass: 115, fail: 0, skipped: 0, cancelled: 0 },
    },
    chromeTempHygiene: { allCleanupSucceeded: true, leftoverCount: 0, survivingProcessTotal: 0 },
    consoleHygiene: { restoredMatch: true },
    devtoolsResult: { status: 'blocked', reason: 'no appid in synthetic unit test' },
  });

  const ok = verifier.verifyStage2001Delivery(baseInput());
  assert.equal(ok.passed, true);
  assert.equal(ok.desktopStage2.observedMethods, requestedMethods.length);

  // Negative counterexamples
  const badMutations = [
    ['old-38-methods', x => { x.desktopSmokeRecord.events = mkEvents(38); }, /methods=38 !== expected/],
    ['missing-stage2-suite', x => { x.desktopSmokeRecord.events = mkEvents(requestedMethods.length, false, true); }, /GODOTCSX_STAGE2_001_SUITE=PASS/],
    ['missing-stage2-export', x => { x.minigameSmokeRecord.events = mkEvents(requestedMethods.length, true, false); }, /GODOTCSX_STAGE2_001_EXPORT=PASS/],
    ['wasm-br-over-3.5mb', x => { x.desktopVerified.sizes[0].brotliBytes = 3800000; }, /exceeds 3\.50 MB/],
    ['nonzero-alloc', x => { x.benchmarkAllocVerified.steadyStateManagedAllocation.totalBytes = 64; }, /Expected 0 steady-state managed allocation/],
    ['nonzero-showcase-il', x => { x.managedIlReport.zeroIlTypes.find(t => t.fullTypeName.includes('CommercialUiShowcaseNode')).executableIlBytes = 12; }, /non-zero executable IL/],
    ['nonzero-noeh-retained', x => { x.managedIlReport.noEhRetained = 1; }, /noEhRetained === 0/],
    ['failed-plus30d-test', x => { x.regressions.plus30dClock.fail = 1; x.regressions.plus30dClock.pass = 114; }, /pass != tests|fail must be 0/],
  ];
  for (const [label, mutate, expectedErr] of badMutations) {
    const sample = baseInput();
    mutate(sample);
    assert.throws(() => verifier.verifyStage2001Delivery(sample), expectedErr, `Expected '${label}' to be rejected`);
  }
});

test('STAGE2-001 run-stage1-018.ps1 hygiene variable typo is fixed and no stale $hygieneReportPath remains', () => {
  const src018 = fs.readFileSync(path.join(__dirname, 'run-stage1-018.ps1'), 'utf8');
  assert(!src018.includes('$hygieneReportPath'), 'run-stage1-018.ps1 must not reference undefined $hygieneReportPath');
  assert(src018.includes('$chromeTempHygienePath'), 'run-stage1-018.ps1 must use $chromeTempHygienePath');
});

test('STAGE2-001 run-stage2-001.ps1 refuses archived Stage 1 dirs, completed acceptance.json dirs, and foreign sentinel files', () => {
  const runner201 = path.join(__dirname, 'run-stage2-001.ps1');
  const tmp = makeTempDir('godotcsx-s201-guard-');
  try {
    for (const relProtected of [
      '.generated-checks/work-orders/stage1/stage1-017/implementation-03',
      '.generated-checks/work-orders/stage1/stage1-018/implementation-02',
    ]) {
      const r = cp.spawnSync('pwsh', ['-NoProfile', '-File', runner201, '-OutputDir', relProtected, '-SkipUnitTests'], { cwd: repoRoot, encoding: 'utf8' });
      assert.notEqual(r.status, 0, `Expected ${relProtected} to be refused`);
      assert.match(r.stderr + r.stdout, /read-only archived|completed delivery|acceptance\.json/i);
    }

    const completedDir = path.join(tmp, 'completed');
    fs.mkdirSync(completedDir, { recursive: true });
    fs.writeFileSync(path.join(completedDir, 'acceptance.json'), '{"passed":true}\n');
    const rComp = cp.spawnSync('pwsh', ['-NoProfile', '-File', runner201, '-OutputDir', completedDir, '-SkipUnitTests'], { cwd: repoRoot, encoding: 'utf8' });
    assert.notEqual(rComp.status, 0);
    assert.match(rComp.stderr + rComp.stdout, /acceptance\.json/i);

    const foreignDir = path.join(tmp, 'foreign');
    fs.mkdirSync(foreignDir, { recursive: true });
    fs.writeFileSync(path.join(foreignDir, 'user-sentinel.txt'), 'do-not-touch\n');
    const rForeign = cp.spawnSync('pwsh', ['-NoProfile', '-File', runner201, '-OutputDir', foreignDir, '-SkipUnitTests'], { cwd: repoRoot, encoding: 'utf8' });
    assert.notEqual(rForeign.status, 0);
    assert.match(rForeign.stderr + rForeign.stdout, /unrecognized/i);
    assert.equal(fs.readFileSync(path.join(foreignDir, 'user-sentinel.txt'), 'utf8'), 'do-not-touch\n');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
