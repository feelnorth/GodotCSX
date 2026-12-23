const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { unpackPck } = require('./pck-tools.cjs');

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
    generatorTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-gen-test-'));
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
    assert(fs.existsSync(builtGeneratorDll), `Missing ExportGenerator.dll at ${builtGeneratorDll}`);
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

function writeFiles(root, files) {
    for (const [rel, content] of Object.entries(files)) {
        const full = path.join(root, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
    }
}

test.after(() => {
    if (generatorTempDir) {
        fs.rmSync(generatorTempDir, { recursive: true, force: true });
    }
});

test('ExportGenerator schema=2 supports 3 base types, 4 export kinds, int32 boundaries, and rejects invalid scripts', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-expgen-'));
    try {
        const validProj = path.join(dir, 'valid');
        const validOut = path.join(dir, 'valid-out');
        writeFiles(validProj, {
            'managed/AlphaNode.cs': `using Godot;
namespace TestNs;
internal sealed class AlphaNode : NodeScript
{
    [Export] public int MinVal = -2147483648;
    [Export] public int MaxVal = 2147483647;
    [Export] public bool Active = true;
    [Export] public float Factor = -2.5f;
    public AlphaNode(nint owner) : base(owner) {}
}`,
            'managed/BetaControl.cs': `using Godot;
namespace TestNs;
internal sealed class BetaControl : ControlScript
{
    [Export] public bool VisibleFlag = false;
    [Export] public string Label = "标签-🏆";
    public BetaControl(nint owner) : base(owner) {}
}`,
            'managed/Gamma2D.cs': `using Godot;
namespace TestNs;
internal sealed class Gamma2D : Node2DScript
{
    [Export] public float Speed = 100f;
    public Gamma2D(nint owner) : base(owner) {}
}`,
        });

        const ok = runGenerator(['--root', validProj, '--output', validOut, path.join(validProj, 'managed')]);
        assert.equal(ok.status, 0, `Expected valid multi-script generation to pass:\n${ok.stdout}\n${ok.stderr}`);
        assert(ok.stdout.includes('GODOTCSX_EXPORT_GENERATION=PASS scripts=3 fields=7'));

        const meta = JSON.parse(fs.readFileSync(path.join(validOut, 'script-exports.json'), 'utf8'));
        assert.equal(meta.schema, 2);
        assert.deepEqual(
            meta.scripts.map(s => [s.scriptId, s.resPath, s.className, s.fullTypeName, s.baseType]),
            [
                [0, 'res://managed/AlphaNode.cs', 'AlphaNode', 'TestNs.AlphaNode', 'Node'],
                [1, 'res://managed/BetaControl.cs', 'BetaControl', 'TestNs.BetaControl', 'Control'],
                [2, 'res://managed/Gamma2D.cs', 'Gamma2D', 'TestNs.Gamma2D', 'Node2D'],
            ]
        );
        assert.deepEqual(
            meta.scripts[0].fields.map(f => [f.name, f.kind, f.value]),
            [
                ['MinVal', 'int', -2147483648],
                ['MaxVal', 'int', 2147483647],
                ['Active', 'bool', true],
                ['Factor', 'float', -2.5],
            ]
        );
        const generatedH = fs.readFileSync(path.join(validOut, 'script_exports.generated.h'), 'utf8');
        assert(generatedH.includes('int64_t(-2147483648LL)'));
        assert(generatedH.includes('int64_t(2147483647LL)'));
        assert(generatedH.includes('GODOTCSX_VALUE_INT = 2'));
        const generatedCs = fs.readFileSync(path.join(validOut, 'ScriptExports.g.cs'), 'utf8');
        assert(generatedCs.includes('new global::TestNs.AlphaNode(owner)'));
        assert(generatedCs.includes('new global::TestNs.BetaControl(owner)'));
        assert(generatedCs.includes('new global::TestNs.Gamma2D(owner)'));
        assert(!generatedCs.includes('System.Reflection'));

        const negativeCases = [
            {
                name: 'unknown base class',
                files: {
                    'managed/BadBase.cs': `using Godot;
namespace TestNs;
internal sealed class BadBase : UnknownBase
{
    [Export] public int Count = 1;
}`,
                },
                expectPattern: /Unsupported script base class/i,
            },
            {
                name: 'unsupported export type double',
                files: {
                    'managed/BadDouble.cs': `using Godot;
namespace TestNs;
internal sealed class BadDouble : NodeScript
{
    [Export] public double Ratio = 1.5;
}`,
                },
                expectPattern: /Unsupported export type 'double'/i,
            },
            {
                name: 'unsupported export type object',
                files: {
                    'managed/BadObject.cs': `using Godot;
namespace TestNs;
internal sealed class BadObject : NodeScript
{
    [Export] public object Payload = null;
}`,
                },
                expectPattern: /Unsupported export type 'object'/i,
            },
            {
                name: 'duplicate class name across files',
                files: {
                    'managed/First.cs': `using Godot;
namespace TestNs;
internal sealed class DupNode : NodeScript
{
    [Export] public int A = 1;
}`,
                    'managed/Second.cs': `using Godot;
namespace TestNs;
internal sealed class DupNode : Node2DScript
{
    [Export] public int B = 2;
}`,
                },
                expectPattern: /Duplicate script class name/i,
            },
            {
                name: 'missing default literal',
                files: {
                    'managed/NoDefault.cs': `using Godot;
namespace TestNs;
internal sealed class NoDefault : NodeScript
{
    [Export] public int Count;
}`,
                },
                expectPattern: /Missing literal default/i,
            },
            {
                name: 'multiple classes in one file',
                files: {
                    'managed/TwoClasses.cs': `using Godot;
namespace TestNs;
internal sealed class One : NodeScript { [Export] public int A = 1; }
internal sealed class Two : NodeScript { [Export] public int B = 2; }`,
                },
                expectPattern: /Expected exactly one class declaration/i,
            },
            {
                name: 'export attribute with arguments',
                files: {
                    'managed/AttrArg.cs': `using Godot;
namespace TestNs;
internal sealed class AttrArg : NodeScript
{
    [Export(Hint = "range")] public int Value = 1;
}`,
                },
                expectPattern: /without attribute arguments/i,
            },
            {
                name: 'readonly export field',
                files: {
                    'managed/ReadonlyField.cs': `using Godot;
namespace TestNs;
internal sealed class ReadonlyField : NodeScript
{
    [Export] public readonly int Value = 1;
}`,
                },
                expectPattern: /public mutable instance fields/i,
            },
            {
                name: 'int32 overflow default literal',
                files: {
                    'managed/IntOverflow.cs': `using Godot;
namespace TestNs;
internal sealed class IntOverflow : NodeScript
{
    [Export] public int TooBig = 2147483648;
}`,
                },
                expectPattern: /Unsupported int literal default/i,
            },
        ];

        for (const [idx, nc] of negativeCases.entries()) {
            const caseProj = path.join(dir, `neg-${idx}`);
            const caseOut = path.join(dir, `neg-out-${idx}`);
            writeFiles(caseProj, nc.files);
            const res = runGenerator(['--root', caseProj, '--output', caseOut, path.join(caseProj, 'managed')]);
            assert.notEqual(res.status, 0, `Expected ExportGenerator to reject: ${nc.name}`);
            assert.match(res.stderr, nc.expectPattern, `Unexpected error for ${nc.name}: ${res.stderr}`);
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('pack-project.gd accepts valid 3-script scene and rejects base mismatch, cross-script overrides, wrong types, and stale hashes', () => {
    assert(fs.existsSync(GODOT_EDITOR), `Missing standard Godot 4.6.2 editor at ${GODOT_EDITOR}`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-pack-test-'));
    try {
        function createProjectFixture(name, sceneText, mutateAfterGen = null) {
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
            fs.copyFileSync(path.join(REPO_ROOT, 'stage0/web/project/scenes/probe.tscn'), path.join(proj, 'scenes/probe.tscn'));
            for (const script of ['GameStateNode.cs', 'HudPanelNode.cs', 'MyCSharpNode.cs']) {
                const src = path.join(REPO_ROOT, 'stage0/web/managed', script);
                fs.copyFileSync(src, path.join(proj, 'managed', script));
                fs.copyFileSync(src, path.join(managed, script));
            }
            const gen = runGenerator(['--root', proj, '--output', managed, path.join(proj, 'managed')]);
            assert.equal(gen.status, 0, `ExportGenerator failed for pack fixture ${name}: ${gen.stderr}`);
            fs.writeFileSync(path.join(proj, 'editor_scene.tscn'), sceneText, 'utf8');
            if (mutateAfterGen) mutateAfterGen({ proj, managed });

            const res = cp.spawnSync(
                GODOT_EDITOR,
                ['--headless', '--path', proj, '--script', PACK_SCRIPT, '--', proj, managed, outPck],
                { encoding: 'utf8' }
            );
            return { res, outPck, proj, managed };
        }

        const validScene = `[gd_scene format=3]

[ext_resource type="Script" path="res://managed/MyCSharpNode.cs" id="1_a"]
[ext_resource type="Script" path="res://managed/HudPanelNode.cs" id="2_b"]
[ext_resource type="Script" path="res://managed/GameStateNode.cs" id="3_c"]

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
        const okPack = createProjectFixture('valid', validScene);
        assert.equal(okPack.res.status, 0, `Expected valid 3-script pack to pass:\n${okPack.res.stdout}\n${okPack.res.stderr}`);
        const pckFiles = unpackPck(okPack.outPck);
        const packedScene = pckFiles.get('editor_scene.tscn').toString('utf8');
        assert(!/\[ext_resource[^\n]*\.cs"/.test(packedScene));
        assert(packedScene.includes('script_path = "res://managed/MyCSharpNode.cs"'));
        assert(packedScene.includes('script_path = "res://managed/HudPanelNode.cs"'));
        assert(packedScene.includes('script_path = "res://managed/GameStateNode.cs"'));

        // Negative 1: Control script attached to Node2D node
        const badBaseControlOn2D = validScene.replace(
            '[node name="HudPanel" type="Control" parent="."]',
            '[node name="HudPanel" type="Node2D" parent="."]'
        ).replace('layout_mode = 3\nanchors_preset = 0\n', '');
        const neg1 = createProjectFixture('neg-control-on-node2d', badBaseControlOn2D);
        assert.notEqual(neg1.res.status, 0, 'Expected pack-project.gd to reject Control script on Node2D');
        assert.match(neg1.res.stderr + neg1.res.stdout, /incompatible with script/i);

        // Negative 2: Node2D script attached to plain Node
        const badBase2DOnNode = validScene.replace(
            '[node name="CSharpScriptPlayer" type="Node2D"]',
            '[node name="CSharpScriptPlayer" type="Node"]'
        );
        const neg2 = createProjectFixture('neg-node2d-on-node', badBase2DOnNode);
        assert.notEqual(neg2.res.status, 0, 'Expected pack-project.gd to reject Node2D script on Node');
        assert.match(neg2.res.stderr + neg2.res.stdout, /incompatible with script/i);

        // Negative 3: Child node overrides parent script's exported property
        const badCrossProp = validScene + 'TravelRate = 5.0\n';
        const neg3 = createProjectFixture('neg-cross-script-prop', badCrossProp);
        assert.notEqual(neg3.res.status, 0, 'Expected pack-project.gd to reject parent property on child node');
        assert.match(neg3.res.stderr + neg3.res.stdout, /belonging to another script/i);

        // Negative 4: bool field assigned integer 1
        const badBoolInt = validScene.replace('ShowBanner = true', 'ShowBanner = 1');
        const neg4 = createProjectFixture('neg-bool-as-int', badBoolInt);
        assert.notEqual(neg4.res.status, 0, 'Expected pack-project.gd to reject integer on bool export');
        assert.match(neg4.res.stderr + neg4.res.stdout, /Wrong C# scene export type/i);

        // Negative 5: int field assigned string "100"
        const badIntStr = validScene.replace('ScoreLimit = 2048', 'ScoreLimit = "100"');
        const neg5 = createProjectFixture('neg-int-as-string', badIntStr);
        assert.notEqual(neg5.res.status, 0, 'Expected pack-project.gd to reject string on int export');
        assert.match(neg5.res.stderr + neg5.res.stdout, /Wrong C# scene export type/i);

        // Negative 6: int field assigned bool true
        const badIntBool = validScene.replace('MaxLives = -7', 'MaxLives = true');
        const neg6 = createProjectFixture('neg-int-as-bool', badIntBool);
        assert.notEqual(neg6.res.status, 0, 'Expected pack-project.gd to reject bool on int export');
        assert.match(neg6.res.stderr + neg6.res.stdout, /Wrong C# scene export type/i);

        // Negative 7: Stale C# script hash after metadata generation
        const neg7 = createProjectFixture('neg-stale-hash', validScene, ({ proj }) => {
            fs.appendFileSync(path.join(proj, 'managed/HudPanelNode.cs'), '\n// stale edit\n', 'utf8');
        });
        assert.notEqual(neg7.res.status, 0, 'Expected pack-project.gd to reject stale C# script SHA-256');
        assert.match(neg7.res.stderr + neg7.res.stdout, /Mismatched C# source SHA-256/i);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('verifier rejects cross-case mismatch and runner tracks all multi-script/tool inputs for -Resume invalidation', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-resume-test-'));
    try {
        const fakeRun = path.join(dir, 'run');
        const fakeProj = path.join(dir, 'proj');
        fs.mkdirSync(path.join(fakeProj, 'managed'), { recursive: true });
        fs.mkdirSync(fakeRun, { recursive: true });
        fs.copyFileSync(path.join(REPO_ROOT, 'stage0/web/managed/MyCSharpNode.cs'), path.join(fakeProj, 'managed/MyCSharpNode.cs'));
        fs.writeFileSync(path.join(fakeProj, 'editor_scene.tscn'), '[gd_scene format=3]\n', 'utf8');
        fs.writeFileSync(
            path.join(fakeRun, 'build-manifest.json'),
            JSON.stringify({
                variant: 'aot-strip',
                route: 'net10',
                exceptionMode: 'js',
                miniGameHost: false,
                outputRoot: fakeRun,
                projectRoot: fakeProj,
                businessSource: path.join(fakeProj, 'managed/MyCSharpNode.cs'),
                businessSourceSha256: '0'.repeat(64),
                editorScene: path.join(fakeProj, 'editor_scene.tscn'),
            }),
            'utf8'
        );

        // Cross-variant mismatch: manifest is aot-strip, verifier asked for aot
        const wrongVariant = cp.spawnSync(
            process.execPath,
            [path.join(__dirname, 'verify-stage1-004.cjs'), fakeRun, fakeProj, 'TravelRate', 'aot'],
            { encoding: 'utf8' }
        );
        assert.notEqual(wrongVariant.status, 0, 'Verifier must reject variant mismatch');

        // Cross-rate mismatch: source contains TravelRate, verifier asked for CruiseRate
        const wrongRate = cp.spawnSync(
            process.execPath,
            [path.join(__dirname, 'verify-stage1-004.cjs'), fakeRun, fakeProj, 'CruiseRate', 'aot-strip'],
            { encoding: 'utf8' }
        );
        assert.notEqual(wrongRate.status, 0, 'Verifier must reject rate mismatch');

        // Verify runner & build scripts pin all 3 scripts, ScriptInstance, and stage0/tools for -Resume invalidation
        const runnerSrc = fs.readFileSync(path.join(__dirname, 'run-stage1-004.ps1'), 'utf8');
        for (const requiredInput of ['MyCSharpNode.cs', 'HudPanelNode.cs', 'GameStateNode.cs', 'ScriptInstance.cs', 'verify-inspector.ps1', 'verify_plugin.gd', 'export-generator']) {
            assert(runnerSrc.includes(requiredInput), `run-stage1-004.ps1 missing -Resume editor fingerprint input: ${requiredInput}`);
        }
        const buildSrc = fs.readFileSync(path.join(__dirname, '../build-stage0.ps1'), 'utf8');
        assert(buildSrc.includes('stage0\\tools'), 'build-stage0.ps1 sourceInputs must include stage0\\tools for -Resume invalidation');
        assert(buildSrc.includes('businessScripts'), 'build-stage0.ps1 must record and validate all businessScripts in manifest');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
