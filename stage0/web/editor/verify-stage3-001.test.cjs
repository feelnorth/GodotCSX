'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const { generateApi } = require(path.join(REPO_ROOT, 'tools', 'generate-full-godot-csharp-api.cjs'));

function resolveDotnetExe() {
  const local = path.join(REPO_ROOT, '.tools', 'dotnet-10', 'dotnet.exe');
  if (fs.existsSync(local)) return local;
  if (process.env.GODOTCSX_DOTNET_ROOT) {
    const envBin = path.join(process.env.GODOTCSX_DOTNET_ROOT, 'dotnet.exe');
    if (fs.existsSync(envBin)) return envBin;
  }
  return 'dotnet';
}

test('STAGE3-001 full Godot 4.6.2 C# API generator emits >= 850 classes covering full 2D+3D+Physics+UI+Audio+Singletons', () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-api-test-'));
  try {
    const manifestPath = path.join(tmpOut, 'manifest.json');
    const summary = generateApi({
      apiPath: path.join(REPO_ROOT, 'stage0', 'web', 'project', 'extension_api.json'),
      outDir: tmpOut,
      manifestPath
    });

    assert.ok(summary.generatedClasses >= 850, `Expected >= 850 classes, got ${summary.generatedClasses}`);
    assert.ok(summary.generatedMethods >= 10000, `Expected >= 10000 methods, got ${summary.generatedMethods}`);
    assert.ok(summary.generatedProperties >= 2500, `Expected >= 2500 properties, got ${summary.generatedProperties}`);
    assert.ok(fs.existsSync(manifestPath));

    const allGeneratedText = fs.readdirSync(tmpOut)
      .filter((f) => f.endsWith('.g.cs'))
      .map((f) => fs.readFileSync(path.join(tmpOut, f), 'utf8'))
      .join('\n');

    const requiredClasses = [
      'GodotObject', 'RefCounted', 'Resource', 'PackedScene', 'Node',
      'Node2D', 'Sprite2D', 'CharacterBody2D', 'RigidBody2D', 'StaticBody2D', 'Area2D', 'RayCast2D',
      'Node3D', 'MeshInstance3D', 'BoxMesh', 'SphereMesh', 'CapsuleMesh', 'StandardMaterial3D',
      'Camera3D', 'DirectionalLight3D', 'OmniLight3D', 'WorldEnvironment', 'Environment',
      'CharacterBody3D', 'RigidBody3D', 'StaticBody3D', 'Area3D', 'CollisionShape3D',
      'BoxShape3D', 'SphereShape3D', 'KinematicCollision3D', 'RayCast3D', 'Path3D', 'PathFollow3D', 'Curve3D',
      'CanvasLayer', 'Control', 'Label', 'Button', 'ProgressBar', 'RichTextLabel', 'StyleBoxFlat',
      'AnimationPlayer', 'Tween', 'Timer', 'AudioStreamPlayer', 'AudioStreamPlayer3D',
      'SceneTree', 'Viewport', 'HTTPRequest', 'FileAccess', 'DirAccess', 'ResourceLoader',
      'Input', 'Engine', 'Time', 'OS', 'ProjectSettings', 'DisplayServer'
    ];
    for (const cls of requiredClasses) {
      assert.ok(
        allGeneratedText.includes(`public partial class ${cls}`),
        `Missing generated Godot class: ${cls}`
      );
    }
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test('STAGE3-001 GodotCSXBridgeApi & GodotCSXManagedExports ABI tables match exactly between C++ and C#', () => {
  const cppAbi = fs.readFileSync(path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'src', 'godotcsx_bridge_abi.h'), 'utf8');
  const csAbi = fs.readFileSync(path.join(REPO_ROOT, 'sdk', 'GodotCSX.Runtime', 'FullEngine', 'Bridge', 'GodotBridge.cs'), 'utf8');

  const cppBridgeBlock = cppAbi.match(/struct GodotCSXBridgeApi \{([\s\S]*?)\};/);
  const csBridgeBlock = csAbi.match(/public unsafe struct GodotCSXBridgeApi\s*\{([\s\S]*?)\n\}/);
  assert.ok(cppBridgeBlock && csBridgeBlock, 'Both C++ and C# must define GodotCSXBridgeApi');

  const cppBridgeFns = (cppBridgeBlock[1].match(/\(\*\w+\)\s*\(/g) || []).length;
  const csBridgeFns = (csBridgeBlock[1].match(/delegate\* unmanaged\[Cdecl\]/g) || []).length;
  assert.equal(cppBridgeFns, csBridgeFns, `Bridge API function count mismatch: C++=${cppBridgeFns} vs C#=${csBridgeFns}`);
  assert.ok(cppBridgeFns >= 25 && cppBridgeFns <= 45, `Expected ~30 fixed C-ABI bridge functions, got ${cppBridgeFns}`);

  const cppExportsBlock = cppAbi.match(/struct GodotCSXManagedExports \{([\s\S]*?)\};/);
  const csExportsBlock = csAbi.match(/public unsafe struct GodotCSXManagedExports\s*\{([\s\S]*?)\n\}/);
  assert.ok(cppExportsBlock && csExportsBlock, 'Both C++ and C# must define GodotCSXManagedExports');

  const cppExportFns = (cppExportsBlock[1].match(/\(\*\w+\)\s*\(/g) || []).length;
  const csExportFns = (csExportsBlock[1].match(/delegate\* unmanaged\[Cdecl\]/g) || []).length;
  assert.equal(cppExportFns, csExportFns, `ManagedExports count mismatch: C++=${cppExportFns} vs C#=${csExportFns}`);

  const cppImpl = fs.readFileSync(path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'src', 'godotcsx_bridge_impl.cpp'), 'utf8');
  assert.ok(cppImpl.includes('static_assert(sizeof(Variant) == 24'), 'Missing Variant layout static_assert');
  assert.ok(cppImpl.includes('static_assert(sizeof(Basis) == 36'), 'Missing Basis layout static_assert');
  assert.ok(cppImpl.includes('static_assert(sizeof(Transform3D) == 48'), 'Missing Transform3D layout static_assert');
});

test('STAGE3-001 Roslyn MetadataGenerator extracts 3D scripts, exports, ranges, enums, resources, signals, and hooks', () => {
  const dotnet = resolveDotnetExe();
  const metaGenProj = path.join(REPO_ROOT, 'tools', 'metadata-generator', 'GodotCSX.MetadataGenerator.csproj');
  const metaGenDll = path.join(REPO_ROOT, 'tools', 'metadata-generator', 'bin', 'Release', 'net10.0', 'GodotCSX.MetadataGenerator.dll');

  if (!fs.existsSync(metaGenDll)) {
    const build = spawnSync(dotnet, ['build', metaGenProj, '-c', 'Release', '-v', 'minimal'], { encoding: 'utf8' });
    assert.equal(build.status, 0, `MetadataGenerator build failed: ${build.stdout}\n${build.stderr}`);
  }

  const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-meta-test-'));
  try {
    fs.mkdirSync(path.join(tmpProj, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(tmpProj, 'scripts', 'SampleHero3D.cs'), `
using Godot;
namespace Demo;
public enum HeroStance { Idle = 0, Sprint = 1, Glide = 2 }
[Tool]
public partial class SampleHero3D : CharacterBody3D
{
    [ExportRange(1.0, 40.0, 0.5)] public float Speed { get; set; } = 10.5f;
    [Export] public Vector3 Offset = new Vector3(1f, 2f, 3f);
    [Export] public Color Accent { get; set; } = new Color(0.1f, 0.5f, 0.9f, 1.0f);
    [Export] public HeroStance Stance { get; set; } = HeroStance.Sprint;
    [Export] public PackedScene? Projectile { get; set; }
    [Export] public NodePath TargetPath { get; set; } = new NodePath("../Target");
    [Signal] public delegate void ScoreChangedEventHandler(int newScore, string reason);
    [GodotNode("Mesh")] private MeshInstance3D? _mesh;

    public override void _PhysicsProcess(double delta) { }
    public string Ping() => "ok";
}
`, 'utf8');

    const run = spawnSync(dotnet, [metaGenDll, '--project', tmpProj, '--assembly-name', 'DemoGame'], { encoding: 'utf8' });
    assert.equal(run.status, 0, `MetadataGenerator execution failed: ${run.stdout}\n${run.stderr}`);

    const metaPath = path.join(tmpProj, '.godotcsx', 'scripts-metadata.json');
    assert.ok(fs.existsSync(metaPath), 'scripts-metadata.json was not generated');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));

    assert.equal(meta.schemaVersion, 1);
    assert.equal(meta.assemblyName, 'DemoGame');
    assert.equal(meta.assemblyResPath, 'res://.godotcsx/bin/DemoGame.dll');
    assert.equal(meta.scripts.length, 1);

    const s = meta.scripts[0];
    assert.equal(s.resPath, 'res://scripts/SampleHero3D.cs');
    assert.equal(s.fullTypeName, 'Demo.SampleHero3D');
    assert.equal(s.baseType, 'CharacterBody3D');
    assert.equal(s.isTool, true);
    assert.ok(s.lifecycleHooks.includes('_physics_process'));
    assert.ok(s.lifecycleHooks.includes('_ready')); // auto-added because of [GodotNode]
    assert.ok(s.methods.includes('Ping'));

    const byName = new Map(s.exports.map((e) => [e.name, e]));
    assert.equal(byName.get('Speed').variantType, 3);
    assert.equal(byName.get('Speed').hint, 1);
    assert.equal(byName.get('Speed').hintString, '1.0,40.0,0.5');
    assert.equal(byName.get('Offset').variantType, 9);
    assert.deepEqual(byName.get('Offset').defaultValue, [1, 2, 3]);
    assert.equal(byName.get('Accent').variantType, 20);
    assert.equal(byName.get('Stance').variantType, 2);
    assert.equal(byName.get('Stance').hint, 2);
    assert.equal(byName.get('Stance').hintString, 'Idle:0,Sprint:1,Glide:2');
    assert.equal(byName.get('Stance').defaultValue, 1);
    assert.equal(byName.get('Projectile').variantType, 24);
    assert.equal(byName.get('Projectile').hint, 17);
    assert.equal(byName.get('Projectile').hintString, 'PackedScene');
    assert.equal(byName.get('TargetPath').variantType, 22);

    assert.equal(s.signals.length, 1);
    assert.equal(s.signals[0].name, 'score_changed');
    assert.equal(s.signals[0].arguments.length, 2);
  } finally {
    fs.rmSync(tmpProj, { recursive: true, force: true });
  }
});

test('STAGE3-001 ADR-0007, editor CoreCLR isolation guards, and zero hardcoded local paths hygiene', () => {
  const adrPath = path.join(REPO_ROOT, 'docs', 'adr', '0007-full-engine-gdextension-unrestricted-csharp-and-hotupdate.md');
  assert.ok(fs.existsSync(adrPath), 'ADR-0007 must exist');
  const adr = fs.readFileSync(adrPath, 'utf8');
  assert.ok(adr.includes('GodotCSXBridgeApi'));
  assert.ok(adr.includes('AssemblyLoadContext'));

  const coreclrCpp = fs.readFileSync(path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'src', 'godotcsx_coreclr_host.cpp'), 'utf8');
  const scriptCpp = fs.readFileSync(path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'src', 'godotcsx_script.cpp'), 'utf8');
  const langCpp = fs.readFileSync(path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'src', 'godotcsx_script_language.cpp'), 'utf8');
  assert.ok(coreclrCpp.includes('is_editor_hint()'), 'CoreCLR host must guard against editor process');
  assert.ok(scriptCpp.includes('is_editor_hint()'), 'GodotCSXScript must guard against editor process');
  assert.ok(langCpp.includes('is_editor_hint()'), 'GodotCSXScriptLanguage::_frame must guard against editor process');

  const filesToScan = [
    path.join(REPO_ROOT, 'tools', 'generate-full-godot-csharp-api.cjs'),
    path.join(REPO_ROOT, 'tools', 'build-native-runtime.cjs'),
    path.join(REPO_ROOT, 'tools', 'verify-stage3-001.ps1'),
    path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'SConstruct'),
    path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'src', 'godotcsx_coreclr_host.cpp')
  ];
  const badPathRe = /[DE]:\\(?:project|Godot_v|VisualStudio)/i;
  for (const f of filesToScan) {
    const content = fs.readFileSync(f, 'utf8');
    assert.ok(!badPathRe.test(content), `Hardcoded machine-specific path detected in ${f}`);
  }
});
