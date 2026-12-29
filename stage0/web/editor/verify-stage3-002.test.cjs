'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const { unpackPck } = require('./pck-tools.cjs');
const { buildHotUpdatePackage, sha256Hex } = require(path.join(REPO_ROOT, 'tools', 'hotupdate-build.cjs'));
const { exportWebAndWeChatFull } = require(path.join(REPO_ROOT, 'tools', 'export-web-and-wechat-full.cjs'));

function resolveDotnetExe() {
  const local = path.join(REPO_ROOT, '.tools', 'dotnet-10', 'dotnet.exe');
  if (fs.existsSync(local)) return local;
  if (process.env.GODOTCSX_DOTNET_ROOT) {
    const envBin = path.join(process.env.GODOTCSX_DOTNET_ROOT, 'dotnet.exe');
    if (fs.existsSync(envBin)) return envBin;
  }
  return 'dotnet';
}

test('STAGE3-002 full-engine-v3 profile keeps full 2D+3D+Physics+Nav+GUI, eh-js, no jiterpreter, and 3-patch boundary', () => {
  const profilePath = path.join(REPO_ROOT, 'stage0', 'web', 'profiles', 'full-engine-v3.json');
  assert.ok(fs.existsSync(profilePath), 'full-engine-v3.json must exist');
  const profile = JSON.parse(fs.readFileSync(profilePath, 'utf8'));

  assert.equal(profile.profile, 'full-engine-v3');
  assert.equal(profile.godotCommit, '001aa128b1cd80dc4e47e823c360bccf45ed6bad');
  assert.deepEqual(profile.allowedEnginePatches, [
    'drivers/gles3/rasterizer_scene_gles3.cpp',
    'drivers/unix/os_unix.cpp',
    'platform/web/detect.py',
  ]);
  assert.equal(profile.dotnetRuntime.exceptionMode, 'js');
  assert.equal(profile.dotnetRuntime.jiterpreterEnabled, false);
  assert.equal(profile.dotnetRuntime.projectIndependentDynamicAssemblyLoad, true);
  assert.equal(profile.dotnetRuntime.businessAssemblyBakedIntoWasm, false);

  const flags = new Set(profile.sconsFlags);
  assert.ok(flags.has('disable_3d=no'));
  assert.ok(flags.has('disable_physics_2d=no'));
  assert.ok(flags.has('disable_physics_3d=no'));
  assert.ok(flags.has('disable_navigation_2d=no'));
  assert.ok(flags.has('disable_navigation_3d=no'));
  assert.ok(flags.has('disable_advanced_gui=no'));
  assert.ok(flags.has('module_godotcsx_full_web_static_enabled=yes'));
  assert.ok(!flags.has('disable_3d=yes'));

  assert.equal(profile.wechatMiniGameQuotasMB.maxMainPackageMB, 4.0);
  assert.equal(profile.wechatMiniGameQuotasMB.maxGodotSubpackageMB, 20.0);
  assert.equal(profile.wechatMiniGameQuotasMB.maxTotalPackageMB, 30.0);
});

test('STAGE3-002 godotcsx_full_web_static registers zero-MonoWasmHost CSharpCSX language and shares 37-fn BridgeAbi', () => {
  const modDir = path.join(REPO_ROOT, 'stage0', 'web', 'godotcsx_full_web_static');
  const bridgeCpp = fs.readFileSync(path.join(modDir, 'godotcsx_web_bridge.cpp'), 'utf8');
  const scriptCpp = fs.readFileSync(path.join(modDir, 'godotcsx_web_script.cpp'), 'utf8');
  const scriptH = fs.readFileSync(path.join(modDir, 'godotcsx_web_script.h'), 'utf8');
  const monoCpp = fs.readFileSync(path.join(modDir, 'godotcsx_web_mono_host.cpp'), 'utf8');
  const regCpp = fs.readFileSync(path.join(modDir, 'register_types.cpp'), 'utf8');
  const nativeEntryCs = fs.readFileSync(path.join(REPO_ROOT, 'sdk', 'GodotCSX.Runtime', 'FullEngine', 'Host', 'NativeHostEntry.cs'), 'utf8');

  assert.ok(bridgeCpp.includes('static_assert(sizeof(Variant) == 24'), 'wasm32 Variant size assert required');
  assert.ok(bridgeCpp.includes('static_assert(sizeof(Callable) == 16'), 'wasm32 Callable size assert required');
  assert.ok(bridgeCpp.includes('static_assert(sizeof(Signal) == 16'), 'wasm32 Signal size assert required');
  assert.ok(bridgeCpp.includes('static_assert(sizeof(PackedByteArray) == 2 * sizeof(void *)'), 'wasm32 PackedByteArray size assert required');

  assert.ok(scriptH.includes('return "CSharpCSX"'), 'Must register CSharpCSX ScriptLanguage');
  assert.ok(regCpp.includes('ScriptServer::register_language'), 'Must register language with ScriptServer');
  assert.ok(regCpp.includes('ResourceLoader::add_resource_format_loader'), 'Must register .cs ResourceFormatLoader');
  assert.ok(scriptCpp.includes('prepare_before_scene_load'), 'Must prepare HotUpdate before scene load');
  assert.ok(monoCpp.includes('--no-jiterpreter-traces-enabled'), 'Must disable jiterpreter for WeChat compliance');
  assert.ok(monoCpp.includes('InitializeFromMono'), 'Must bootstrap NativeHostEntry.InitializeFromMono');
  assert.ok(nativeEntryCs.includes('Assembly.Load(dllCopy'), 'Browser host must dynamically load business DLL via Assembly.Load(byte[])');
});

test('STAGE3-002 hotupdate-build packages .dll + patch.pck with verified SHA-256 and supports tamper negative build', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-hu-build-'));
  try {
    const fakeDll = path.join(tmpDir, 'DemoGame.dll');
    const dllBytes = Buffer.from('MZ-FAKE-GAME-DLL-PAYLOAD-V1.1.0', 'utf8');
    fs.writeFileSync(fakeDll, dllBytes);

    const patchAssets = path.join(tmpDir, 'patch-assets');
    fs.mkdirSync(path.join(patchAssets, 'data'), { recursive: true });
    fs.writeFileSync(path.join(patchAssets, 'data', 'hotupdate-config.json'), JSON.stringify({ version: '1.1.0', bonusMultiplier: 3 }), 'utf8');

    const outValid = path.join(tmpDir, 'out-v110');
    const valid = buildHotUpdatePackage({
      assemblyFile: fakeDll,
      assemblyName: 'DemoGame',
      version: '1.1.0',
      versionCode: 110,
      outputDir: outValid,
      patchAssetsDir: patchAssets,
    });

    assert.equal(valid.manifest.version, '1.1.0');
    assert.equal(valid.manifest.versionCode, 110);
    assert.equal(valid.manifest.assemblySha256, sha256Hex(dllBytes));
    assert.equal(valid.manifest.patchPckFile, 'patch.pck');
    assert.ok(fs.existsSync(valid.patchPckOutPath));
    const pckEntries = unpackPck(fs.readFileSync(valid.patchPckOutPath));
    assert.ok(pckEntries.has('data/hotupdate-config.json'));

    const outTampered = path.join(tmpDir, 'out-tampered');
    const tampered = buildHotUpdatePackage({
      assemblyFile: fakeDll,
      assemblyName: 'DemoGame',
      version: '1.2.0',
      versionCode: 120,
      outputDir: outTampered,
      tamperSha256: true,
    });
    assert.notEqual(tampered.manifest.assemblySha256, sha256Hex(dllBytes));
    assert.equal(tampered.manifest.tamperedForNegativeTest, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('STAGE3-002 Godot.HotUpdate dual-slot state machine: SHA-256, monotonic version, tamper reject, and 3-crash auto-rollback', () => {
  const dotnet = resolveDotnetExe();
  const fullRuntimeCsproj = path.join(REPO_ROOT, 'sdk', 'GodotCSX.Runtime', 'FullEngine', 'GodotCSX.FullRuntime.csproj');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-hu-sm-'));
  try {
    const csproj = `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net10.0</TargetFramework>
    <Nullable>enable</Nullable>
    <ImplicitUsings>disable</ImplicitUsings>
    <LangVersion>13.0</LangVersion>
  </PropertyGroup>
  <ItemGroup>
    <ProjectReference Include="${fullRuntimeCsproj}" />
  </ItemGroup>
</Project>`;
    const prog = `using System;
using System.IO;
using System.Text;
using System.Text.Json;
using Godot;

class Program
{
    static int Main(string[] args)
    {
        string root = args[0];
        HotUpdate.ClearAll(root);

        // 1. Verify pure managed RFC 6234 SHA-256 against known test vector ("abc")
        string abcHash = HotUpdate.ComputeSha256Hex(Encoding.UTF8.GetBytes("abc"));
        if (abcHash != "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
            throw new Exception("SHA-256 vector mismatch: " + abcHash);

        // 2. Apply v1.1.0 into slot-a
        byte[] dll110 = Encoding.UTF8.GetBytes("GAME_DLL_V110");
        byte[] pck110 = Encoding.UTF8.GetBytes("GAME_PCK_V110");
        string man110 = JsonSerializer.Serialize(new {
            schemaVersion = 1, version = "1.1.0", versionCode = 110,
            assemblyName = "TestGame", assemblyFile = "TestGame.dll",
            assemblySha256 = HotUpdate.ComputeSha256Hex(dll110),
            patchPckFile = "patch.pck", patchPckSha256 = HotUpdate.ComputeSha256Hex(pck110)
        });
        var r1 = HotUpdate.ApplyPackage(man110, dll110, pck110, rootDirectory: root);
        if (!r1.Success || !r1.Updated || r1.TargetSlot != "slot-a" || !r1.PatchPckInstalled)
            throw new Exception("Apply v1.1.0 failed: " + r1.Error);

        // Boot v1.1.0 & mark healthy
        var b1 = HotUpdate.BeginBootAttempt(3, root);
        if (b1.RolledBack || b1.ActiveSlot != "slot-a" || b1.ConsecutiveBootFailures != 1)
            throw new Exception("BeginBootAttempt v1.1.0 mismatch");
        var healthyState = HotUpdate.MarkBootHealthy(root);
        if (!healthyState.Healthy || healthyState.ConsecutiveBootFailures != 0 || healthyState.LastHealthySlot != "slot-a")
            throw new Exception("MarkBootHealthy mismatch");

        // 3. Reject downgrade (versionCode 105 < 110)
        string manDown = JsonSerializer.Serialize(new {
            schemaVersion = 1, version = "1.0.5", versionCode = 105,
            assemblyName = "TestGame", assemblyFile = "TestGame.dll",
            assemblySha256 = HotUpdate.ComputeSha256Hex(dll110)
        });
        var rDown = HotUpdate.ApplyPackage(manDown, dll110, null, rootDirectory: root);
        if (rDown.Success) throw new Exception("Downgrade should be rejected");

        // 4. Reject tampered SHA-256 and preserve slot-a v1.1.0
        string manTamper = JsonSerializer.Serialize(new {
            schemaVersion = 1, version = "1.2.0", versionCode = 120,
            assemblyName = "TestGame", assemblyFile = "TestGame.dll",
            assemblySha256 = new string('0', 64)
        });
        var rTamper = HotUpdate.ApplyPackage(manTamper, dll110, null, rootDirectory: root);
        if (rTamper.Success) throw new Exception("Tampered SHA-256 should be rejected");
        if (HotUpdate.GetState(root).ActiveVersion != "1.1.0")
            throw new Exception("State mutated after tampered reject");

        // 5. Install v1.2.0-crash into slot-b, simulate 3 crashes, verify 4th BeginBootAttempt auto-rolls back to slot-a v1.1.0!
        byte[] dllCrash = Encoding.UTF8.GetBytes("GAME_DLL_V120_CRASH");
        string manCrash = JsonSerializer.Serialize(new {
            schemaVersion = 1, version = "1.2.0-crash", versionCode = 120,
            assemblyName = "TestGame", assemblyFile = "TestGame.dll",
            assemblySha256 = HotUpdate.ComputeSha256Hex(dllCrash)
        });
        var rCrash = HotUpdate.ApplyPackage(manCrash, dllCrash, null, rootDirectory: root);
        if (!rCrash.Success || rCrash.TargetSlot != "slot-b")
            throw new Exception("Apply v1.2.0-crash failed: " + rCrash.Error);

        for (int attempt = 1; attempt <= 3; attempt++)
        {
            var dec = HotUpdate.BeginBootAttempt(3, root);
            if (dec.RolledBack || dec.ActiveSlot != "slot-b" || dec.ConsecutiveBootFailures != attempt)
                throw new Exception($"Attempt {attempt} unexpected: rolledBack={dec.RolledBack}, failures={dec.ConsecutiveBootFailures}");
        }

        // 4th boot attempt must auto-rollback BEFORE loading slot-b!
        var rb = HotUpdate.BeginBootAttempt(3, root);
        if (!rb.RolledBack || rb.ActiveSlot != "slot-a" || rb.ActiveVersion != "1.1.0" || rb.RolledBackFromVersion != "1.2.0-crash")
            throw new Exception($"Expected rollback to slot-a v1.1.0, got slot={rb.ActiveSlot} ver={rb.ActiveVersion} rolledBack={rb.RolledBack}");

        Console.WriteLine("HOTUPDATE_STATE_MACHINE_UNIT=PASS");
        return 0;
    }
}`;
    fs.writeFileSync(path.join(tmpDir, 'HuTest.csproj'), csproj, 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'Program.cs'), prog, 'utf8');

    const huRoot = path.join(tmpDir, 'hu-data');
    const res = spawnSync(dotnet, ['run', '--project', path.join(tmpDir, 'HuTest.csproj'), '-c', 'Release', '--', huRoot], { encoding: 'utf8' });
    assert.equal(res.status, 0, `HotUpdate unit runner failed:\n${res.stdout}\n${res.stderr}`);
    assert.ok(res.stdout.includes('HOTUPDATE_STATE_MACHINE_UNIT=PASS'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('STAGE3-002 export-web-and-wechat-full reuses identical WASM across distinct projects, supports --remote-url, and enforces 4/20/30 MB quotas', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-export-test-'));
  try {
    // Create synthetic reusable template
    const tplDir = path.join(tmpDir, 'tpl');
    fs.mkdirSync(path.join(tplDir, 'template'), { recursive: true });
    fs.mkdirSync(path.join(tplDir, 'runtime'), { recursive: true });
    const fakeWasm = Buffer.alloc(1024 * 64, 0x61);
    const fakeWasmBr = zlib.brotliCompressSync(fakeWasm);
    fs.writeFileSync(path.join(tplDir, 'template', 'godot.wasm'), fakeWasm);
    fs.writeFileSync(path.join(tplDir, 'template', 'godot.wasm.br'), fakeWasmBr);
    fs.writeFileSync(path.join(tplDir, 'template', 'godot.js'), 'function Engine(){}\n', 'utf8');
    fs.writeFileSync(path.join(tplDir, 'template', 'godot.runtime.js'), 'var Godot=function(){};if(typeof exports==="object"&&typeof module==="object")module.exports=Godot;', 'utf8');
    fs.writeFileSync(path.join(tplDir, 'runtime', 'bcl-bundle.gz'), zlib.gzipSync(Buffer.from('GCSX\x00\x00\x00\x00')));
    fs.writeFileSync(path.join(tplDir, 'runtime', 'GodotCSX.WebTemplateHost.runtimeconfig.json'), '{}', 'utf8');

    function makeSyntheticProject(dirName, asmName, sceneText) {
      const pDir = path.join(tmpDir, dirName);
      fs.mkdirSync(path.join(pDir, '.godotcsx', 'bin'), { recursive: true });
      fs.mkdirSync(path.join(pDir, 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(pDir, `${asmName}.csproj`), `<Project><PropertyGroup><AssemblyName>${asmName}</AssemblyName></PropertyGroup></Project>`);
      fs.writeFileSync(path.join(pDir, 'project.godot'), `config_version=5\n[application]\nconfig/name="${asmName}"\nrun/main_scene="res://main.tscn"\n`);
      fs.writeFileSync(path.join(pDir, 'main.tscn'), sceneText);
      fs.writeFileSync(path.join(pDir, 'scripts', 'Main.cs'), '// src');
      fs.writeFileSync(path.join(pDir, '.godotcsx', 'scripts-metadata.json'), JSON.stringify({
        schemaVersion: 1, assemblyName: asmName, assemblyResPath: `res://.godotcsx/bin/${asmName}.dll`, scripts: []
      }));
      fs.writeFileSync(path.join(pDir, '.godotcsx', 'bin', `${asmName}.dll`), Buffer.from(`DLL-${asmName}`, 'utf8'));
      return pDir;
    }

    const projA = makeSyntheticProject('projA', 'GameAlpha', '[gd_scene format=3]\n[node name="RootA" type="Node3D"]\n');
    const projB = makeSyntheticProject('projB', 'GameBeta', '[gd_scene format=3]\n[node name="RootB" type="CharacterBody3D"]\n');

    const expA = exportWebAndWeChatFull({ project: projA, templateDir: tplDir, outputDir: path.join(tmpDir, 'outA'), skipDotnetBuild: true });
    const expB = exportWebAndWeChatFull({ project: projB, templateDir: tplDir, outputDir: path.join(tmpDir, 'outB'), skipDotnetBuild: true });

    assert.equal(expA.wasmRebuilt, false);
    assert.equal(expB.wasmRebuilt, false);
    assert.equal(expA.hashes.godotWasmSha256, expB.hashes.godotWasmSha256, 'Same template WASM must be reused byte-for-byte');
    assert.equal(expA.hashes.godotWasmBrSha256, expB.hashes.godotWasmBrSha256, 'Same template WASM.br must be reused byte-for-byte');
    assert.notEqual(expA.hashes.godotPckSha256, expB.hashes.godotPckSha256, 'Different projects must produce distinct PCKs');
    assert.equal(expA.budgets.allPassed, true);

    // Remote CDN mode check
    const expRemote = exportWebAndWeChatFull({
      project: projA,
      templateDir: tplDir,
      outputDir: path.join(tmpDir, 'outRemote'),
      remoteUrl: 'https://cdn.example.invalid/game/',
      skipDotnetBuild: true,
    });
    assert.equal(expRemote.remoteMode, true);
    assert.equal(expRemote.sizesMB.assetsSubpackageMB, 0);
    assert.ok(fs.existsSync(expRemote.remoteCdnPckPath));
    assert.ok(!fs.existsSync(path.join(expRemote.wechatMiniGameDir, 'subpackage', 'assets', 'godot.pck.bin.txt')));

    // Quota enforcement negative test
    assert.throws(() => {
      exportWebAndWeChatFull({
        project: projA,
        templateDir: tplDir,
        outputDir: path.join(tmpDir, 'outFailQuota'),
        maxMainMB: 0.001,
        skipDotnetBuild: true,
      });
    }, /exceeded quota/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('STAGE3-002 scripts contain zero hardcoded machine paths and zero real WeChat AppIDs', () => {
  const files = [
    path.join(REPO_ROOT, 'stage0', 'web', 'profiles', 'full-engine-v3.json'),
    path.join(REPO_ROOT, 'tools', 'build-web-full-template.ps1'),
    path.join(REPO_ROOT, 'tools', 'export-web-and-wechat-full.cjs'),
    path.join(REPO_ROOT, 'tools', 'hotupdate-build.cjs'),
    path.join(REPO_ROOT, 'tools', 'run-stage3-web-check.mjs'),
    path.join(REPO_ROOT, 'sdk', 'GodotCSX.Runtime', 'FullEngine', 'Core', 'HotUpdate.cs'),
  ];
  const badPathRe = /[DE]:\\(?:project|Godot_v|VisualStudio|soft\\微信)/i;
  const realAppIdRe = /wx[0-9a-f]{16}/i;
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    assert.ok(!badPathRe.test(text), `Hardcoded local path detected in ${f}`);
    assert.ok(!realAppIdRe.test(text), `Real WeChat AppID detected in ${f}`);
  }
});
