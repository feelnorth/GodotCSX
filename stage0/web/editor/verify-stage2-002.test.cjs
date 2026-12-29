'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const DOTNET_EXE = path.join(REPO_ROOT, '.tools/dotnet-10/dotnet.exe');
const NUGET_PACKAGES = path.join(REPO_ROOT, '.tools/nuget-net10');
const GODOT_EDITOR = process.env.GODOT_EDITOR || 'D:\\Godot_v4.6.2\\Godot_v4.6.2-stable_win64_console.exe';
const CLI_PATH = path.join(REPO_ROOT, 'tools/godotcsx-cli.cjs');
const GENERATOR_CSPROJ = path.join(__dirname, 'addons/godotcsx/export-generator/ExportGenerator.csproj');
const PACK_SCRIPT = path.join(__dirname, '../pack-project.gd');
const RUNNER_S202 = path.join(__dirname, 'run-stage2-002.ps1');
const cli = require(CLI_PATH);
const verifier = require('./verify-stage2-002.cjs');
const { requestedMethods } = require('../../tools/godot-api-subset.cjs');

let cachedGenDir = null;
let cachedGenDll = null;

function ensureExportGenerator() {
  if (cachedGenDll) return cachedGenDll;
  cachedGenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-s202-gen-'));
  const outDir = path.join(cachedGenDir, 'bin');
  const objDir = path.join(cachedGenDir, 'obj') + path.sep;
  const res = cp.spawnSync(DOTNET_EXE, [
    'build', GENERATOR_CSPROJ, '--configuration', 'Release', '--output', outDir,
    `-p:BaseIntermediateOutputPath=${objDir}`, `-p:MSBuildProjectExtensionsPath=${objDir}`,
  ], {
    encoding: 'utf8',
    env: {
      ...process.env,
      DOTNET_ROOT: path.dirname(DOTNET_EXE),
      DOTNET_MULTILEVEL_LOOKUP: '0',
      NUGET_PACKAGES,
      UseSharedCompilation: 'false',
      MSBUILDDISABLENODEREUSE: '1',
      DOTNET_CLI_USE_MSBUILD_SERVER: '0',
    },
  });
  assert.equal(res.status, 0, `ExportGenerator build failed:\n${res.stdout}\n${res.stderr}`);
  cachedGenDll = path.join(outDir, 'ExportGenerator.dll');
  return cachedGenDll;
}

test.after(() => {
  if (cachedGenDir) fs.rmSync(cachedGenDir, { recursive: true, force: true });
});

test('STAGE2-002 desktop .NET 10 probe: PointerInputDispatcher & AppLifecycleDispatcher re-entrant self-unregister never skips listeners and allocates 0 bytes steady-state; SaveStorage & GameConfig reject traversal', () => {
  const sdkRoot = path.join(REPO_ROOT, '.tools/dotnet-10');
  const sdkVer = fs.readdirSync(path.join(sdkRoot, 'sdk')).sort().pop();
  const cscDll = path.join(sdkRoot, 'sdk', sdkVer, 'Roslyn/bincore/csc.dll');
  const refVer = fs.readdirSync(path.join(sdkRoot, 'packs/Microsoft.NETCore.App.Ref')).sort().pop();
  const refDir = path.join(sdkRoot, 'packs/Microsoft.NETCore.App.Ref', refVer, 'ref/net10.0');
  const rtVer = fs.readdirSync(path.join(sdkRoot, 'shared/Microsoft.NETCore.App')).sort().pop();

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-s202-reentry-'));
  try {
    const genApi = path.join(tmp, 'GodotApi.g.cs');
    const apiRes = cp.spawnSync(process.execPath, [
      path.join(REPO_ROOT, 'stage0/tools/generate-csharp-api-stubs.cjs'),
      '--api', path.join(REPO_ROOT, 'stage0/web/project/extension_api.json'),
      '--output', genApi,
    ], { encoding: 'utf8' });
    assert.equal(apiRes.status, 0, apiRes.stderr);

    const probeCs = path.join(tmp, 'ReentryAndServicesProbe.cs');
    fs.writeFileSync(probeCs, `#nullable enable
using System;
using System.Collections.Generic;
using Godot;

static class Probe
{
    sealed class SelfRemovingListener : NodeScript
    {
        public readonly string Tag;
        public readonly List<string> Log;
        public readonly bool UnregisterSelfOnPointer;
        public readonly bool UnregisterSelfOnLifecycle;
        public readonly NodeScript? SiblingToUnregister;

        public SelfRemovingListener(nint owner, string tag, List<string> log, bool unregPtr = false, bool unregLife = false, NodeScript? sibling = null)
            : base(owner)
        {
            Tag = tag;
            Log = log;
            UnregisterSelfOnPointer = unregPtr;
            UnregisterSelfOnLifecycle = unregLife;
            SiblingToUnregister = sibling;
        }

        public void EnableAll() { RegisterPointerInput(); RegisterAppLifecycle(); }
        public override void _OnPointerInput(PointerInputEvent ev)
        {
            Log.Add("P:" + Tag);
            if (UnregisterSelfOnPointer) UnregisterPointerInput();
            if (SiblingToUnregister != null) PointerInputDispatcher.Unregister(SiblingToUnregister);
        }
        public override void _OnAppLifecycle(bool paused)
        {
            Log.Add("L:" + Tag + ":" + (paused ? "1" : "0"));
            if (UnregisterSelfOnLifecycle) UnregisterAppLifecycle();
            if (SiblingToUnregister != null) AppLifecycleDispatcher.Unregister(SiblingToUnregister);
        }
    }

    sealed class QuietListener : NodeScript
    {
        public int PointerHits;
        public int LifecycleHits;
        public QuietListener(nint owner) : base(owner) { RegisterPointerInput(); RegisterAppLifecycle(); }
        public override void _OnPointerInput(PointerInputEvent ev) => PointerHits++;
        public override void _OnAppLifecycle(bool paused) => LifecycleHits++;
    }

    static void Assert(bool cond, string msg) { if (!cond) throw new Exception(msg); }

    static int Main()
    {
        // 1. Multi-listener self-unregister on index 0 MUST NOT skip index 1 or index 2!
        var log = new List<string>();
        var a = new SelfRemovingListener(101, "A", log, unregPtr: true, unregLife: true);
        var b = new SelfRemovingListener(102, "B", log);
        var c = new SelfRemovingListener(103, "C", log);
        a.EnableAll(); b.EnableAll(); c.EnableAll();

        PointerInputDispatcher.Dispatch(0, 1, 10, 20);
        Assert(string.Join(",", log) == "P:A,P:B,P:C", "Pointer self-unregister skipped listener: " + string.Join(",", log));
        Assert(PointerInputDispatcher.ListenerCount == 2, "Expected 2 pointer listeners after A unreg");
        log.Clear();
        PointerInputDispatcher.Dispatch(1, 1, 10, 20);
        Assert(string.Join(",", log) == "P:B,P:C", "Second pointer dispatch wrong: " + string.Join(",", log));

        log.Clear();
        AppLifecycleDispatcher.Dispatch(true);
        Assert(string.Join(",", log) == "L:A:1,L:B:1,L:C:1", "Lifecycle self-unregister skipped listener: " + string.Join(",", log));
        Assert(AppLifecycleDispatcher.ListenerCount == 2, "Expected 2 lifecycle listeners after A unreg");
        log.Clear();
        AppLifecycleDispatcher.Dispatch(false);
        Assert(string.Join(",", log) == "L:B:0,L:C:0", "Second lifecycle dispatch wrong: " + string.Join(",", log));

        PointerInputDispatcher.Unregister(b); PointerInputDispatcher.Unregister(c);
        AppLifecycleDispatcher.Unregister(b); AppLifecycleDispatcher.Unregister(c);

        // 2. Sibling-unregister during dispatch: removing C while on A skips C cleanly, still invokes B!
        log.Clear();
        var sC = new SelfRemovingListener(203, "C", log);
        var sA = new SelfRemovingListener(201, "A", log, unregPtr: true, unregLife: true, sibling: sC);
        var sB = new SelfRemovingListener(202, "B", log);
        sA.EnableAll(); sB.EnableAll(); sC.EnableAll();
        PointerInputDispatcher.Dispatch(0, 2, 5, 6);
        Assert(string.Join(",", log) == "P:A,P:B", "Sibling unregister mismatch: " + string.Join(",", log));
        Assert(PointerInputDispatcher.ListenerCount == 1, "Expected only B remaining");
        PointerInputDispatcher.Unregister(sB);
        AppLifecycleDispatcher.Unregister(sA); AppLifecycleDispatcher.Unregister(sB); AppLifecycleDispatcher.Unregister(sC);

        // 3. Steady-state zero allocation check across 500 dispatches with fixed listeners
        var q = new QuietListener(301);
        PointerInputDispatcher.Dispatch(2, 0, 1, 2);
        AppLifecycleDispatcher.Dispatch(true);
        long before = GC.GetAllocatedBytesForCurrentThread();
        for (int i = 0; i < 500; i++)
        {
            PointerInputDispatcher.Dispatch(2, 0, i, i);
            AppLifecycleDispatcher.Dispatch((i & 1) == 0);
        }
        long after = GC.GetAllocatedBytesForCurrentThread();
        Assert(after - before == 0, "Expected 0 bytes steady allocation, got " + (after - before));
        Assert(q.PointerHits == 501 && q.LifecycleHits == 501, "Hit count mismatch");
        PointerInputDispatcher.Unregister(q);
        AppLifecycleDispatcher.Unregister(q);

        // 4. SaveStorage slotKey & GameConfig resPath traversal rejection
        string[] badKeys = { "", "../secret", "a/b", "a\\\\b", "bad key", "k:1", "k.json", new string('a', 65), "bad\\nkey" };
        foreach (string bk in badKeys)
        {
            Assert(!SaveStorage.IsValidSlotKey(bk), "Should reject slotKey: " + bk);
            bool threw = false;
            try { SaveStorage.WriteText(bk, "x"); } catch (ArgumentException) { threw = true; }
            Assert(threw, "WriteText did not throw ArgumentException for: " + bk);
            threw = false;
            try { SaveStorage.ReadText(bk); } catch (ArgumentException) { threw = true; }
            Assert(threw, "ReadText did not throw ArgumentException for: " + bk);
            threw = false;
            try { SaveStorage.Exists(bk); } catch (ArgumentException) { threw = true; }
            Assert(threw, "Exists did not throw ArgumentException for: " + bk);
            threw = false;
            try { SaveStorage.Delete(bk); } catch (ArgumentException) { threw = true; }
            Assert(threw, "Delete did not throw ArgumentException for: " + bk);
        }
        Assert(SaveStorage.IsValidSlotKey("player_profile-01"), "Valid slotKey rejected");

        string[] badPaths = { "", "user://x", "res://../escape.json", "res://a\\\\b.json", "res://" };
        foreach (string bp in badPaths)
        {
            Assert(!GameConfig.IsSafeResPath(bp), "Should reject resPath: " + bp);
            bool threw = false;
            try { GameConfig.ReadResText(bp); } catch (ArgumentException) { threw = true; }
            Assert(threw, "ReadResText did not throw ArgumentException for: " + bp);
        }
        Assert(GameConfig.IsSafeResPath("res://data/balance.json"), "Valid resPath rejected");

        Console.WriteLine("STAGE2_002_REENTRY_AND_SERVICES_PROBE=PASS");
        return 0;
    }
}
`, 'utf8');

    const outDll = path.join(tmp, 'Probe.dll');
    fs.writeFileSync(path.join(tmp, 'Probe.runtimeconfig.json'), JSON.stringify({
      runtimeOptions: { tfm: 'net10.0', framework: { name: 'Microsoft.NETCore.App', version: rtVer } },
    }), 'utf8');
    const refs = fs.readdirSync(refDir).filter(f => f.endsWith('.dll')).map(f => `-r:${path.join(refDir, f)}`);
    const cscRes = cp.spawnSync(DOTNET_EXE, [
      'exec', cscDll, '-nologo', '-target:exe', '-unsafe', '-nullable:enable', '-optimize+',
      `-out:${outDll}`, ...refs, probeCs,
      path.join(REPO_ROOT, 'stage0/web/managed/ScriptInstance.cs'),
      path.join(REPO_ROOT, 'sdk/GodotCSX.Runtime/PlatformServices.cs'),
      genApi,
    ], { encoding: 'utf8', env: { ...process.env, DOTNET_ROOT: sdkRoot, DOTNET_MULTILEVEL_LOOKUP: '0' } });
    assert.equal(cscRes.status, 0, `Probe compile failed:\n${cscRes.stdout}\n${cscRes.stderr}`);

    const runRes = cp.spawnSync(DOTNET_EXE, ['exec', outDll], {
      encoding: 'utf8',
      env: { ...process.env, DOTNET_ROOT: sdkRoot, DOTNET_MULTILEVEL_LOOKUP: '0' },
    });
    assert.equal(runRes.status, 0, `Probe execution failed:\n${runRes.stdout}\n${runRes.stderr}`);
    assert(runRes.stdout.includes('STAGE2_002_REENTRY_AND_SERVICES_PROBE=PASS'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('STAGE2-002 godotcsx-cli init scaffolds standalone commercial project, ExportGenerator parses recursive subdir + 0-export scripts + skips models, and pack-project.gd packs commercial scenes', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-s202-cli-'));
  try {
    const projDir = path.join(tmp, 'DemoGame');
    const initRes = cli.initCommercialProject({ projectDir: projDir, name: 'DemoGame' });
    assert.equal(initRes.status, 'created');
    assert.equal(initRes.assemblyName, 'DemoGame');
    assert(fs.existsSync(path.join(projDir, 'DemoGame.csproj')));
    assert(fs.existsSync(path.join(projDir, 'addons/godotcsx/csharp_loader.gd')));
    assert(fs.existsSync(path.join(projDir, 'scripts/controllers/SessionControllerNode.cs')));
    assert(fs.existsSync(path.join(projDir, 'scripts/models/GameModels.cs')));

    // Non-empty dir refused without --force
    assert.throws(() => cli.initCommercialProject({ projectDir: projDir, name: 'DemoGame' }), /not empty/i);
    const checkRes = cli.checkCommercialProject(projDir);
    assert.equal(checkRes.valid, true);

    // ExportGenerator recursive scan + --skip-non-scripts + 0-export controller script
    const genOut = path.join(tmp, 'gen');
    const genDll = ensureExportGenerator();
    const gRes = cp.spawnSync(DOTNET_EXE, [
      genDll, '--skip-non-scripts', '--root', projDir, '--output', genOut, path.join(projDir, 'scripts'),
    ], { encoding: 'utf8', env: { ...process.env, DOTNET_ROOT: path.dirname(DOTNET_EXE), DOTNET_MULTILEVEL_LOOKUP: '0' } });
    assert.equal(gRes.status, 0, `ExportGenerator failed:\n${gRes.stdout}\n${gRes.stderr}`);
    const meta = JSON.parse(fs.readFileSync(path.join(genOut, 'script-exports.json'), 'utf8'));
    assert.equal(meta.schema, 2);
    assert.equal(meta.scripts.length, 2, 'Expected exactly GameRootNode + SessionControllerNode (GameModels skipped)');
    const ctrl = meta.scripts.find(s => s.className === 'SessionControllerNode');
    assert(ctrl && ctrl.resPath === 'res://scripts/controllers/SessionControllerNode.cs' && ctrl.fields.length === 0);
    const root = meta.scripts.find(s => s.className === 'GameRootNode');
    assert(root && root.fields.length === 6);

    // pack-project.gd commercial mode packs main.tscn + scenes/main_game.tscn + data/balance.json cleanly
    const managedMock = path.join(tmp, 'managed');
    fs.mkdirSync(path.join(managedMock, 'scripts/controllers'), { recursive: true });
    fs.copyFileSync(path.join(genOut, 'script-exports.json'), path.join(managedMock, 'script-exports.json'));
    fs.copyFileSync(path.join(projDir, 'scripts/GameRootNode.cs'), path.join(managedMock, 'scripts/GameRootNode.cs'));
    fs.copyFileSync(path.join(projDir, 'scripts/controllers/SessionControllerNode.cs'), path.join(managedMock, 'scripts/controllers/SessionControllerNode.cs'));
    const pckOut = path.join(tmp, 'commercial.pck');
    const pRes = cp.spawnSync(GODOT_EDITOR, [
      '--headless', '--path', projDir, '--script', PACK_SCRIPT, '--', projDir, managedMock, pckOut,
    ], { encoding: 'utf8', timeout: 60000 });
    assert.equal(pRes.status, 0, `pack-project.gd commercial pack failed:\n${pRes.stdout}\n${pRes.stderr}`);
    assert(fs.existsSync(pckOut) && fs.statSync(pckOut).size > 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('STAGE2-002 verifyStage2002Delivery accepts clean commercial delivery and rejects internal probe leaks, non-zero IL, missing reload persistence, and tampered patch mount', () => {
  const mkLines = ({ version = 1, mult = 1, session = 1, loadedPrev = 0, bestScore = 120, lifecycle = false, patch = null, extra = [] }) => [
    'GODOTCSX_GODOT_BINDINGS=PASS',
    `GODOTCSX_API_TABLE=PASS methods=${requestedMethods.length} size=632 offset=8`,
    'GODOTCSX_AOT_REGISTERED_COUNT=6 managed=1',
    'GODOTCSX_COMMERCIAL_MODE=PASS entry_scene=res://scenes/main_game.tscn assembly=CommercialDemo',
    'GODOTCSX_MONO_UNMANAGED_ENTRY=PASS',
    'GODOTCSX_GODOT_HOST_BOOT=PASS',
    'GODOTCSX_FIRST_FRAME=PASS',
    'GODOTCSX_COMMERCIAL_CONTROLLER=PASS zero_export=true subdir=true',
    `GODOTCSX_COMMERCIAL_CONFIG=PASS version=${version} multiplier=${mult} banner=Season-v${version}`,
    `GODOTCSX_COMMERCIAL_SAVE=PASS session=${session} loaded_prev=${loadedPrev} best_score=${bestScore} level=3 player=商业演示-AOT-🚀`,
    'GODOTCSX_COMMERCIAL_APP_READY=PASS exports=6 spawn=144.5,88.25',
    ...(lifecycle ? [
      'GODOTCSX_COMMERCIAL_LIFECYCLE=PASS paused=1 count=1',
      'GODOTCSX_COMMERCIAL_CONTROLLER_LIFECYCLE=PASS paused=1 count=1 frames=2',
      'GODOTCSX_COMMERCIAL_LIFECYCLE=PASS paused=0 count=2',
      'GODOTCSX_COMMERCIAL_CONTROLLER_LIFECYCLE=PASS paused=0 count=2 frames=4',
    ] : []),
    ...(patch === 'APPLIED' ? ['GODOTCSX_DATA_PATCH=APPLIED version=2', 'GODOTCSX_DATA_PATCH_MOUNT=PASS path=/godotcsx-stage0/data-patch.pck'] : []),
    ...(patch === 'FALLBACK_BASE' ? ['GODOTCSX_DATA_PATCH=FALLBACK_BASE reason=invalid_signature version=0'] : []),
    ...extra,
  ];

  const baseInput = () => ({
    commercialBuildManifest: {
      variant: 'aot-strip',
      moduleProfile: 'slim-2d-v2',
      compilerAndTrimWarnings: 0,
      strictScan: 'passed',
      strictFullScan: 'passed',
      scriptCount: 2,
      ilStrip: { passed: true, noEhRetained: 1, allowedJsonSourceGenOpenGenericCount: 1, unexpectedNonEhRetained: 0, zeroIlTypeCount: 10 },
      sizesMB: { godotWasmBrotliMB: 3.31, mainPackageMB: 0.54, godotSubpackageMB: 3.31, assetsSubpackageMB: 1.12, totalPackageMB: 4.97 },
    },
    editorVerify: { passed: true },
    desktopSession1: { lines: mkLines({ session: 1, loadedPrev: 0, bestScore: 120 }) },
    desktopSession2: { lines: mkLines({ session: 2, loadedPrev: 1, bestScore: 120 }) },
    workerSession1: { lines: mkLines({ session: 1, loadedPrev: 0, bestScore: 120, lifecycle: true }) },
    workerSession2Patched: { lines: mkLines({ version: 2, mult: 2.5, session: 2, loadedPrev: 1, bestScore: 300, patch: 'APPLIED' }) },
    workerSession3Tampered: { lines: mkLines({ version: 1, mult: 1.0, session: 3, loadedPrev: 1, bestScore: 300, patch: 'FALLBACK_BASE' }) },
    devtoolsResult: { status: 'blocked', reason: 'synthetic unit test' },
    regressions: {
      allPassed: true,
      minigameHostRegressionPassed: true,
      wasmScannerRegressionPassed: true,
      realClock: { passed: true, tests: 120, pass: 120, fail: 0, skipped: 0, cancelled: 0 },
      plus30dClock: { passed: true, tests: 120, pass: 120, fail: 0, skipped: 0, cancelled: 0 },
    },
    chromeTempHygiene: { allCleanupSucceeded: true, leftoverCount: 0, survivingProcessTotal: 0 },
    consoleHygiene: { restoredMatch: true },
  });

  const ok = verifier.verifyStage2002Delivery(baseInput());
  assert.equal(ok.passed, true);

  const negatives = [
    ['stage0-probe-leak', x => { x.desktopSession1.lines.push('GODOTCSX_CHECK_MANAGED_CALL=PASS'); }, /leaked internal Stage 0\/1 test probe/],
    ['reload-lost-save', x => { x.desktopSession2.lines = mkLines({ session: 1, loadedPrev: 0, bestScore: 120 }); }, /save session=1 !== 2/],
    ['tampered-patch-mounted', x => { x.workerSession3Tampered.lines.push('GODOTCSX_DATA_PATCH_MOUNT=PASS path=/godotcsx-stage0/data-patch.pck'); }, /tampered patch must NOT mount/],
    ['missing-lifecycle', x => { x.workerSession1.lines = mkLines({ session: 1, loadedPrev: 0, bestScore: 120, lifecycle: false }); }, /_OnAppLifecycle/],
    ['nonzero-trim-warnings', x => { x.commercialBuildManifest.compilerAndTrimWarnings = 1; }, /0 compiler\/trim warnings/],
    ['nonzero-noeh-il', x => { x.commercialBuildManifest.ilStrip.unexpectedNonEhRetained = 1; }, /unexpectedNonEhRetained === 0/],
    ['godot-subpkg-over-budget', x => { x.commercialBuildManifest.sizesMB.godotSubpackageMB = 3.9; }, /exceeds 3.5 MB/],
    ['devtools-fail-marker', x => { x.devtoolsResult = { status: 'passed', lines: mkLines({ extra: ['GODOTCSX_COMMERCIAL_SAVE=FAIL'] }) }; }, /fatal FAIL markers/],
  ];
  for (const [label, mutate, errRe] of negatives) {
    const sample = baseInput();
    mutate(sample);
    assert.throws(() => verifier.verifyStage2002Delivery(sample), errRe, `Expected '${label}' to be rejected`);
  }
});

test('STAGE2-002 run-stage2-002.ps1 refuses archived stage1/stage2-001 dirs, completed acceptance.json dirs, and foreign sentinel files', () => {
  assert(fs.existsSync(RUNNER_S202), `Missing runner script: ${RUNNER_S202}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-s202-guard-'));
  try {
    const archivedS201 = path.join(REPO_ROOT, '.generated-checks/work-orders/stage2/stage2-001/implementation-01');
    const r1 = cp.spawnSync('pwsh', ['-NoProfile', '-File', RUNNER_S202, '-OutputDir', archivedS201], { encoding: 'utf8' });
    assert.notEqual(r1.status, 0, 'Must refuse archived stage2-001 dir');

    const completedDir = path.join(tmp, 'completed');
    fs.mkdirSync(completedDir, { recursive: true });
    fs.writeFileSync(path.join(completedDir, 'acceptance.json'), '{"passed":true}\n', 'utf8');
    const r2 = cp.spawnSync('pwsh', ['-NoProfile', '-File', RUNNER_S202, '-OutputDir', completedDir], { encoding: 'utf8' });
    assert.notEqual(r2.status, 0, 'Must refuse completed acceptance.json dir');

    const foreignDir = path.join(tmp, 'foreign');
    fs.mkdirSync(foreignDir, { recursive: true });
    const sentinel = path.join(foreignDir, 'user-sentinel.txt');
    fs.writeFileSync(sentinel, 'keep-me\n', 'utf8');
    const r3 = cp.spawnSync('pwsh', ['-NoProfile', '-File', RUNNER_S202, '-OutputDir', foreignDir], { encoding: 'utf8' });
    assert.notEqual(r3.status, 0, 'Must refuse foreign sentinel dir');
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep-me\n');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
