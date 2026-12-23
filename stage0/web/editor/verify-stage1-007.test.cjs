const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { unpackPck } = require('./pck-tools.cjs');
const { bytesToMB, formatMB, summarizeDistribution, verifyScriptBenchmarkRecord } = require('./verify-script-benchmark.cjs');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const DOTNET_EXE = path.join(REPO_ROOT, '.tools/dotnet-10/dotnet.exe');
const NUGET_PACKAGES = path.join(REPO_ROOT, '.tools/nuget-net10');
const GENERATOR_CSPROJ = path.join(__dirname, 'addons/godotcsx/export-generator/ExportGenerator.csproj');
const PACK_SCRIPT = path.join(__dirname, '../pack-project.gd');
const GODOT_EDITOR = process.env.GODOT_EDITOR || 'D:\\Godot_v4.6.2\\Godot_v4.6.2-stable_win64_console.exe';

let builtGeneratorDll = null;
let generatorTempDir = null;

function ensureGeneratorBuilt() {
    if (builtGeneratorDll) return builtGeneratorDll;
    assert(fs.existsSync(DOTNET_EXE), `Missing private .NET 10 SDK at ${DOTNET_EXE}`);
    generatorTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-007-gen-'));
    const outDir = path.join(generatorTempDir, 'bin');
    const objDir = path.join(generatorTempDir, 'obj') + path.sep;
    const res = cp.spawnSync(
        DOTNET_EXE,
        [
            'build',
            GENERATOR_CSPROJ,
            '--configuration', 'Release',
            '--output', outDir,
            `-p:BaseIntermediateOutputPath=${objDir}`,
            `-p:MSBuildProjectExtensionsPath=${objDir}`,
        ],
        {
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
        }
    );
    assert.equal(res.status, 0, `ExportGenerator build failed:\n${res.stdout}\n${res.stderr}`);
    builtGeneratorDll = path.join(outDir, 'ExportGenerator.dll');
    return builtGeneratorDll;
}

function runGenerator(args) {
    const dll = ensureGeneratorBuilt();
    return cp.spawnSync(DOTNET_EXE, [dll, ...args], {
        encoding: 'utf8',
        env: {
            ...process.env,
            DOTNET_ROOT: path.dirname(DOTNET_EXE),
            DOTNET_MULTILEVEL_LOOKUP: '0',
        },
    });
}

test.after(() => {
    if (generatorTempDir) {
        fs.rmSync(generatorTempDir, { recursive: true, force: true });
    }
});

test('pack-project.gd converts multiple C# scenes and rejects invalid subscenes or leaked exports', () => {
    assert(fs.existsSync(GODOT_EDITOR), `Missing standard Godot 4.6.2 editor at ${GODOT_EDITOR}`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-007-pack-'));
    try {
        const validMainScene = `[gd_scene format=3 uid="uid://n2batwjaumjd"]

[ext_resource type="Script" uid="uid://cyyh4dbt062bw" path="res://managed/MyCSharpNode.cs" id="1_a"]
[ext_resource type="Script" uid="uid://dnmqdw7672mgm" path="res://managed/HudPanelNode.cs" id="2_b"]
[ext_resource type="Script" uid="uid://bex4wv2du4w7m" path="res://managed/GameStateNode.cs" id="3_c"]

[node name="CSharpScriptPlayer" type="Node2D"]
script = ExtResource("1_a")
TravelRate = 333.25
Tag = "plugin-中文-🎮"

[node name="HudPanel" type="Control" parent="."]
layout_mode = 3
anchors_preset = 0
script = ExtResource("2_b")
ScoreLimit = 2048
ShowBanner = true
Title = "HUD-计分板-🏆"

[node name="GameState" type="Node" parent="."]
script = ExtResource("3_c")
MaxLives = -7
HardMode = false
TimeScale = 1.75
`;
        const validSubScene = `[gd_scene format=3]

[ext_resource type="Script" path="res://managed/CollectibleNode.cs" id="1_col"]

[node name="CollectibleItem" type="Node2D"]
script = ExtResource("1_col")
BonusPoints = 150
ItemCode = "gem-💎"
`;

        function runPackCase(name, subSceneText, probeSceneOverride = null) {
            const root = path.join(dir, name);
            const proj = path.join(root, 'project');
            const managed = path.join(root, 'managed');
            const outPck = path.join(root, 'out.pck');
            fs.mkdirSync(path.join(proj, 'managed'), { recursive: true });
            fs.mkdirSync(path.join(proj, 'scenes'), { recursive: true });
            fs.mkdirSync(managed, { recursive: true });

            for (const f of ['project.godot', 'main.tscn', 'main.gd', 'global_script_class_cache.cfg']) {
                fs.copyFileSync(path.join(REPO_ROOT, 'stage0/web/project', f), path.join(proj, f));
            }
            if (probeSceneOverride !== null) {
                fs.writeFileSync(path.join(proj, 'scenes/probe.tscn'), probeSceneOverride, 'utf8');
            } else {
                fs.copyFileSync(path.join(REPO_ROOT, 'stage0/web/project/scenes/probe.tscn'), path.join(proj, 'scenes/probe.tscn'));
            }
            for (const script of ['CollectibleNode.cs', 'GameStateNode.cs', 'HudPanelNode.cs', 'MyCSharpNode.cs']) {
                const src = path.join(REPO_ROOT, 'stage0/web/managed', script);
                fs.copyFileSync(src, path.join(proj, 'managed', script));
                fs.copyFileSync(src, path.join(managed, script));
            }
            const gen = runGenerator(['--root', proj, '--output', managed, path.join(proj, 'managed')]);
            assert.equal(gen.status, 0, `ExportGenerator failed for ${name}: ${gen.stderr}`);
            fs.writeFileSync(path.join(proj, 'editor_scene.tscn'), validMainScene, 'utf8');
            fs.writeFileSync(path.join(proj, 'scenes/collectible_item.tscn'), subSceneText, 'utf8');

            const res = cp.spawnSync(
                GODOT_EDITOR,
                ['--headless', '--path', proj, '--script', PACK_SCRIPT, '--', proj, managed, outPck],
                { encoding: 'utf8' }
            );
            return { res, outPck };
        }

        // Positive: both editor_scene.tscn and scenes/collectible_item.tscn are converted cleanly
        const ok = runPackCase('valid-multi-scene', validSubScene);
        assert.equal(ok.res.status, 0, `Expected multi-scene pack to pass:\n${ok.res.stdout}\n${ok.res.stderr}`);
        const pck = unpackPck(ok.outPck);
        const packedMain = pck.get('editor_scene.tscn').toString('utf8');
        const packedSub = pck.get('scenes/collectible_item.tscn').toString('utf8');
        assert(!/\[ext_resource[^\n]*\.cs"/.test(packedMain));
        assert(!/\[ext_resource[^\n]*\.cs"/.test(packedSub));
        assert(packedMain.includes('script_path = "res://managed/MyCSharpNode.cs"'));
        assert(packedSub.includes('[sub_resource type="GodotCSXScript" id="GodotCSXScript_0"]'));
        assert(packedSub.includes('script_path = "res://managed/CollectibleNode.cs"'));
        assert(packedSub.includes('BonusPoints = 150'));
        const manifest = JSON.parse(fs.readFileSync(ok.outPck + '.packed-scenes.json', 'utf8'));
        assert.equal(manifest.scenes.filter(s => s.converted).length, 2);
        assert.equal(manifest.scenes.filter(s => !s.converted).length, 2);

        // Negative 1: subscene attaches Node2D script to plain Node
        const neg1 = runPackCase(
            'neg-subscene-bad-base',
            validSubScene.replace('type="Node2D"', 'type="Node"')
        );
        assert.notEqual(neg1.res.status, 0, 'Expected pack-project.gd to reject incompatible base type in subscene');
        assert.match(neg1.res.stderr + neg1.res.stdout, /incompatible with script/i);

        // Negative 2: subscene has unknown property
        const neg2 = runPackCase('neg-subscene-unknown-prop', validSubScene + 'Mystery = 1\n');
        assert.notEqual(neg2.res.status, 0, 'Expected pack-project.gd to reject unknown property in subscene');
        assert.match(neg2.res.stderr + neg2.res.stdout, /Unknown property/i);

        // Negative 3: subscene overrides property belonging to another script
        const neg3 = runPackCase('neg-subscene-foreign-prop', validSubScene + 'TravelRate = 10.0\n');
        assert.notEqual(neg3.res.status, 0, 'Expected pack-project.gd to reject foreign script property in subscene');
        assert.match(neg3.res.stderr + neg3.res.stdout, /belonging to another script/i);

        // Negative 4: subscene assigns string to int field BonusPoints
        const neg4 = runPackCase('neg-subscene-wrong-type', validSubScene.replace('BonusPoints = 150', 'BonusPoints = "150"'));
        assert.notEqual(neg4.res.status, 0, 'Expected pack-project.gd to reject string assigned to int field in subscene');
        assert.match(neg4.res.stderr + neg4.res.stdout, /Wrong C# scene export type/i);

        // Negative 5: unscripted probe.tscn contains leaked C# export property
        const badProbe = `[gd_scene format=3]\n\n[node name="ProbeScene" type="Node2D"]\nBonusPoints = 10\n`;
        const neg5 = runPackCase('neg-unscripted-leaked-export', validSubScene, badProbe);
        assert.notEqual(neg5.res.status, 0, 'Expected pack-project.gd to reject C# export property in unscripted scene');
        assert.match(neg5.res.stderr + neg5.res.stdout, /Unexpected C# export property/i);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('verify-script-benchmark validates 1000-node statistics, MB formatting, and rejects malformed benchmark records', () => {
    assert.equal(bytesToMB(1048576, 3), 1);
    assert.equal(bytesToMB(50331648, 2), 48);
    assert.equal(bytesToMB(6414690, 2), 6.12);
    assert.equal(formatMB(50331648, 2), '48.00 MB');
    assert.equal(formatMB(281239, 2), '0.27 MB');

    const makeValidRecord = () => {
        const samples = Array.from({ length: 180 }, (_, i) => ({
            frame: i + 1,
            script_tree_usec: 1000 + i * 10,
            script_tree_ms: Number(((1000 + i * 10) / 1000).toFixed(3)),
            frame_delta_ms: 16.667,
            wasm_heap_bytes: 50331648,
            frame_script_calls: 1000,
            frame_script_notifications: 1000,
        }));
        const treeSummary = summarizeDistribution(samples.map(s => s.script_tree_ms));
        const deltaSummary = summarizeDistribution(samples.map(s => s.frame_delta_ms));
        return {
            route: 'net10-aot-strip-eh-js',
            fatalEvents: [],
            failedRequests: [],
            checks: {
                'GODOTCSX_ENGINE=PASS': true,
                'GODOTCSX_CHECK_SCRIPT_BENCHMARK=PASS': true,
                'GODOTCSX_SCRIPT_BENCHMARK=': true,
                'PAGE_READY=complete': true,
                CRITICAL_ASSETS_LOADED: true,
            },
            firstFrameMs: 412.5,
            peakWasmMemoryBytes: 50331648,
            peakJsHeapUsedBytes: 12582912,
            events: [
                { type: 'console', values: ['GODOTCSX_AOT_REGISTERED_COUNT=8 managed=1'] },
            ],
            scriptBenchmark: {
                node_count: 1000,
                warmup_frames: 60,
                measurement_frames: 180,
                total_script_calls: 240000,
                total_script_notifications: 240000,
                total_script_frees: 1000,
                peak_wasm_heap_bytes: 50331648,
                peak_wasm_heap_mb: 48,
                summary: { script_tree_ms: treeSummary, frame_delta_ms: deltaSummary },
                samples,
            },
        };
    };

    const summary = verifyScriptBenchmarkRecord(makeValidRecord(), 'net10-aot-strip-eh-js', 8);
    assert.equal(summary.nodeCount, 1000);
    assert.equal(summary.totalScriptCalls, 240000);
    assert.equal(summary.totalScriptFrees, 1000);
    assert.equal(summary.peakWasmHeapMB, 48);
    assert.equal(summary.peakJsHeapMB, 12);
    assert.equal(summary.scriptTreeMs.min, 1);
    assert.equal(summary.scriptTreeMs.max, 2.79);

    // Negative 1: missing sample (179 frames)
    const missingFrame = makeValidRecord();
    missingFrame.scriptBenchmark.samples.pop();
    assert.throws(() => verifyScriptBenchmarkRecord(missingFrame, 'net10-aot-strip-eh-js', 8), /Expected 180 benchmark samples/);

    // Negative 2: wrong node_count
    const wrongNodes = makeValidRecord();
    wrongNodes.scriptBenchmark.node_count = 500;
    assert.throws(() => verifyScriptBenchmarkRecord(wrongNodes, 'net10-aot-strip-eh-js', 8), /Expected node_count === 1000/);

    // Negative 3: too few script calls
    const lowCalls = makeValidRecord();
    lowCalls.scriptBenchmark.total_script_calls = 239999;
    assert.throws(() => verifyScriptBenchmarkRecord(lowCalls, 'net10-aot-strip-eh-js', 8), /total_script_calls >= 240000/);

    // Negative 4: leaked script frees (< 1000)
    const lowFrees = makeValidRecord();
    lowFrees.scriptBenchmark.total_script_frees = 999;
    assert.throws(() => verifyScriptBenchmarkRecord(lowFrees, 'net10-aot-strip-eh-js', 8), /total_script_frees >= 1000/);

    // Negative 5: fatal event recorded
    const fatalRec = makeValidRecord();
    fatalRec.fatalEvents = [{ type: 'exception', details: { text: 'boom' } }];
    assert.throws(() => verifyScriptBenchmarkRecord(fatalRec, 'net10-aot-strip-eh-js', 8), /fatal events/);

    // Negative 6: per-frame dispatch dropped below 1000
    const badFrameCalls = makeValidRecord();
    badFrameCalls.scriptBenchmark.samples[10].frame_script_calls = 999;
    assert.throws(() => verifyScriptBenchmarkRecord(badFrameCalls, 'net10-aot-strip-eh-js', 8), /Expected 1000 script calls/);

    // Negative 7: AOT registered count mismatch
    assert.throws(() => verifyScriptBenchmarkRecord(makeValidRecord(), 'net10-aot-strip-eh-js', 0), /Expected AOT module count 0/);

    // Negative 8: tampered summary p50
    const tamperedP50 = makeValidRecord();
    tamperedP50.scriptBenchmark.summary.script_tree_ms.p50 = 0.01;
    assert.throws(() => verifyScriptBenchmarkRecord(tamperedP50, 'net10-aot-strip-eh-js', 8), /Reported p50 disagrees/);

    // Positive: automatic browser favicon.ico 404 is allowed when critical assets loaded
    const withFavicon404 = makeValidRecord();
    withFavicon404.failedRequests = [{ requestId: '1', url: 'http://127.0.0.1:8080/favicon.ico', status: 404, error: null }];
    assert.equal(verifyScriptBenchmarkRecord(withFavicon404, 'net10-aot-strip-eh-js', 8).nodeCount, 1000);

    // Negative 9: non-favicon asset failure must still be rejected
    const withWasm404 = makeValidRecord();
    withWasm404.failedRequests = [{ requestId: '2', url: 'http://127.0.0.1:8080/godot.wasm', status: 404, error: null }];
    assert.throws(() => verifyScriptBenchmarkRecord(withWasm404, 'net10-aot-strip-eh-js', 8), /Benchmark had failed requests/);
});
