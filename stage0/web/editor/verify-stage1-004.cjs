// node verify-stage1-004.cjs <run> <editor project> <TravelRate|CruiseRate> <variant>
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const assert = require('node:assert/strict');
const { verifyAotRuntime } = require('./verify-aot-runtime.cjs');
const { verifyOfficialAotStrip, verifyAotObjectSymbols } = require('./verify-cli-il.cjs');
const { unpackPck, assertPckStripPolicy } = require('./pck-tools.cjs');
const { bytesToMB } = require('./verify-script-benchmark.cjs');
const { requestedMethods } = require('../../tools/godot-api-subset.cjs');
const EXPECTED_STAGE2_API_METHODS = requestedMethods.length;

const [run, project, rate, variant, expectedProfileArg, expectedMiniGameArg] = process.argv.slice(2);
const expectedModuleProfile = expectedProfileArg || 'default';
const expectedMiniGameHost = expectedMiniGameArg === 'true';
const read = file => fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
const json = file => JSON.parse(read(file));
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const digest = file => hash(fs.readFileSync(file));

assert(['TravelRate', 'CruiseRate'].includes(rate));
assert(['interpreter', 'aot', 'aot-strip'].includes(variant));
assert(['default', 'slim-2d', 'slim-2d-v2'].includes(expectedModuleProfile));
const expected = rate === 'TravelRate' ? 100 : 417.5;
const manifest = json(run + '/build-manifest.json');
assert.equal(manifest.variant, variant);
assert.equal(manifest.route, 'net10');
assert.equal(manifest.exceptionMode, 'js');
assert.equal(manifest.moduleProfile || 'default', expectedModuleProfile);
assert.equal(Boolean(manifest.miniGameHost), expectedMiniGameHost);
assert.equal(path.resolve(manifest.outputRoot), path.resolve(run));
assert.equal(path.resolve(manifest.projectRoot), path.resolve(project));

const source = project + '/managed/MyCSharpNode.cs';
assert.equal(path.resolve(manifest.businessSource), path.resolve(source));
assert.equal(path.resolve(manifest.editorScene), path.resolve(project, 'editor_scene.tscn'));
const sourceHash = digest(source);
assert.equal(sourceHash, manifest.businessSourceSha256.toLowerCase());
const original = read(path.join(__dirname, '../managed/MyCSharpNode.cs'));
assert.equal(read(source), original.replaceAll('TravelRate', rate).replaceAll('100f', expected + 'f'));

const hasStage2Showcase = Array.isArray(manifest.businessScripts) && manifest.businessScripts.some(item => item.resPath === 'res://managed/CommercialUiShowcaseNode.cs');
const expectedScriptFiles = hasStage2Showcase
    ? ['CollectibleNode.cs', 'CommercialUiShowcaseNode.cs', 'GameStateNode.cs', 'HudPanelNode.cs', 'MyCSharpNode.cs']
    : ['CollectibleNode.cs', 'GameStateNode.cs', 'HudPanelNode.cs', 'MyCSharpNode.cs'];
assert(Array.isArray(manifest.businessScripts) && manifest.businessScripts.length === expectedScriptFiles.length, `Expected ${expectedScriptFiles.length} business scripts in build-manifest.json`);
const scriptHashes = {};
for (const fileName of expectedScriptFiles) {
    const resPath = 'res://managed/' + fileName;
    const projectFile = path.join(project, 'managed', fileName);
    const managedCopy = path.join(run, 'managed', fileName);
    const entry = manifest.businessScripts.find(item => item.resPath === resPath);
    assert(entry, 'Missing manifest businessScripts entry for ' + resPath);
    assert.equal(path.resolve(entry.path), path.resolve(projectFile));
    const fileSha = digest(projectFile);
    assert.equal(fileSha, entry.sha256.toLowerCase(), 'Manifest SHA mismatch for ' + resPath);
    assert.equal(fileSha, digest(managedCopy), 'Managed copy SHA mismatch for ' + resPath);
    if (fileName !== 'MyCSharpNode.cs') {
        assert.equal(fileSha, digest(path.join(__dirname, '../managed', fileName)), 'Repo copy mismatch for ' + fileName);
    }
    scriptHashes[resPath] = fileSha;
}

for (const entry of manifest.inputHashes) {
    assert.equal(digest(entry.path), entry.sha256.toLowerCase(), 'Changed build input: ' + entry.path);
}

const args = json(run + '/managed-command.json').arguments;
const businessSourcesArgs = args.filter(a => a.startsWith('-p:Stage0BusinessSources='));
assert.equal(businessSourcesArgs.length, 1, 'Expected single -p:Stage0BusinessSources argument');
const passedBusinessSources = businessSourcesArgs[0]
    .slice('-p:Stage0BusinessSources='.length)
    .split('%3B')
    .map(item => path.resolve(item));
assert.deepEqual(
    passedBusinessSources,
    expectedScriptFiles.map(file => path.resolve(run, 'managed', file)),
    'Stage0BusinessSources must match the 4 run-local scripts'
);

const singleInputs = {
    GeneratedScriptExports: 'ScriptExports.g.cs',
    ProgramSource: 'Program.cs',
    ScriptInstanceSource: 'ScriptInstance.cs',
    HotReloadBridgeSource: 'HotReloadBridge.cs',
    GodotApiSource: 'GodotApi.g.cs',
};
for (const [key, file] of Object.entries(singleInputs)) {
    const prefix = '-p:Stage0' + key + '=';
    const matches = args.filter(a => a.startsWith(prefix));
    const required = !(variant === 'aot-strip' && key === 'HotReloadBridgeSource');
    assert.equal(matches.length, required ? 1 : 0, key);
    if (required) {
        assert.equal(path.resolve(matches[0].slice(prefix.length)), path.resolve(run, 'managed', file));
        if (['ProgramSource', 'ScriptInstanceSource', 'HotReloadBridgeSource'].includes(key)) {
            assert.equal(digest(run + '/managed/' + file), digest(path.join(__dirname, '../managed', file)), file);
        }
    }
}

const schema = json(run + '/generated/script-exports.json');
assert.equal(schema.schema, 2);
assert(Array.isArray(schema.scripts) && schema.scripts.length === expectedScriptFiles.length);
assert.deepEqual(json(project + '/script-exports.json'), schema);
assert.deepEqual(json(run + '/managed/script-exports.json'), schema);

const expectedSchemaSummary = hasStage2Showcase
    ? [
        {
            scriptId: 0,
            resPath: 'res://managed/CollectibleNode.cs',
            className: 'CollectibleNode',
            fullTypeName: 'GodotCSX.Stage0.CollectibleNode',
            baseType: 'Node2D',
            sourceSha256: scriptHashes['res://managed/CollectibleNode.cs'],
            fields: [['BonusPoints', 'int', 25], ['ItemCode', 'string', 'coin']],
        },
        {
            scriptId: 1,
            resPath: 'res://managed/CommercialUiShowcaseNode.cs',
            className: 'CommercialUiShowcaseNode',
            fullTypeName: 'GodotCSX.Stage0.CommercialUiShowcaseNode',
            baseType: 'Control',
            sourceSha256: scriptHashes['res://managed/CommercialUiShowcaseNode.cs'],
            fields: [
                ['TargetLevel', 'int', 1],
                ['AutoPlaySfx', 'bool', false],
                ['UiZoom', 'float', 1],
                ['BannerTitle', 'string', 'default-ui'],
                ['SpawnOffset', 'vector2', { x: 12.5, y: -8 }],
                ['BadgeColor', 'color', { r: 0.25, g: 0.75, b: 1, a: 1 }],
            ],
        },
        {
            scriptId: 2,
            resPath: 'res://managed/GameStateNode.cs',
            className: 'GameStateNode',
            fullTypeName: 'GodotCSX.Stage0.GameStateNode',
            baseType: 'Node',
            sourceSha256: scriptHashes['res://managed/GameStateNode.cs'],
            fields: [['MaxLives', 'int', 3], ['HardMode', 'bool', true], ['TimeScale', 'float', 1]],
        },
        {
            scriptId: 3,
            resPath: 'res://managed/HudPanelNode.cs',
            className: 'HudPanelNode',
            fullTypeName: 'GodotCSX.Stage0.HudPanelNode',
            baseType: 'Control',
            sourceSha256: scriptHashes['res://managed/HudPanelNode.cs'],
            fields: [['ScoreLimit', 'int', 1000], ['ShowBanner', 'bool', false], ['Title', 'string', 'hud']],
        },
        {
            scriptId: 4,
            resPath: 'res://managed/MyCSharpNode.cs',
            className: 'MyCSharpNode',
            fullTypeName: 'GodotCSX.Stage0.MyCSharpNode',
            baseType: 'Node2D',
            sourceSha256: scriptHashes['res://managed/MyCSharpNode.cs'],
            fields: [[rate, 'float', expected], ['Tag', 'string', 'player']],
        },
    ]
    : [
        {
            scriptId: 0,
            resPath: 'res://managed/CollectibleNode.cs',
            className: 'CollectibleNode',
            fullTypeName: 'GodotCSX.Stage0.CollectibleNode',
            baseType: 'Node2D',
            sourceSha256: scriptHashes['res://managed/CollectibleNode.cs'],
            fields: [['BonusPoints', 'int', 25], ['ItemCode', 'string', 'coin']],
        },
        {
            scriptId: 1,
            resPath: 'res://managed/GameStateNode.cs',
            className: 'GameStateNode',
            fullTypeName: 'GodotCSX.Stage0.GameStateNode',
            baseType: 'Node',
            sourceSha256: scriptHashes['res://managed/GameStateNode.cs'],
            fields: [['MaxLives', 'int', 3], ['HardMode', 'bool', true], ['TimeScale', 'float', 1]],
        },
        {
            scriptId: 2,
            resPath: 'res://managed/HudPanelNode.cs',
            className: 'HudPanelNode',
            fullTypeName: 'GodotCSX.Stage0.HudPanelNode',
            baseType: 'Control',
            sourceSha256: scriptHashes['res://managed/HudPanelNode.cs'],
            fields: [['ScoreLimit', 'int', 1000], ['ShowBanner', 'bool', false], ['Title', 'string', 'hud']],
        },
        {
            scriptId: 3,
            resPath: 'res://managed/MyCSharpNode.cs',
            className: 'MyCSharpNode',
            fullTypeName: 'GodotCSX.Stage0.MyCSharpNode',
            baseType: 'Node2D',
            sourceSha256: scriptHashes['res://managed/MyCSharpNode.cs'],
            fields: [[rate, 'float', expected], ['Tag', 'string', 'player']],
        },
    ];
assert.deepEqual(
    schema.scripts.map(s => ({
        scriptId: s.scriptId,
        resPath: s.resPath,
        className: s.className,
        fullTypeName: s.fullTypeName,
        baseType: s.baseType,
        sourceSha256: s.sourceSha256,
        fields: s.fields.map(f => [f.name, f.kind, f.value]),
    })),
    expectedSchemaSummary
);

for (const file of ['ScriptExports.g.cs', 'GodotApi.g.cs']) {
    assert.equal(digest(run + '/managed/' + file), digest(run + '/generated/' + file));
}
const generatedExportsCs = read(run + '/managed/ScriptExports.g.cs');
assert(generatedExportsCs.includes('new global::GodotCSX.Stage0.CollectibleNode(owner)'));
assert(generatedExportsCs.includes('new global::GodotCSX.Stage0.GameStateNode(owner)'));
assert(generatedExportsCs.includes('new global::GodotCSX.Stage0.HudPanelNode(owner)'));
assert(generatedExportsCs.includes('new global::GodotCSX.Stage0.MyCSharpNode(owner)'));
assert(generatedExportsCs.includes('target.@' + rate + ' = (float)floatValue'));
assert(generatedExportsCs.includes('target.@BonusPoints = (int)intValue'));
assert(generatedExportsCs.includes('target.@ScoreLimit = (int)intValue'));
assert(generatedExportsCs.includes('target.@ShowBanner = intValue != 0'));
assert(generatedExportsCs.includes('target.@MaxLives = (int)intValue'));
assert(generatedExportsCs.includes('target.@HardMode = intValue != 0'));

const generatedExportsH = read(run + '/generated/script_exports.generated.h');
assert(generatedExportsH.includes('"' + rate + '", Variant::FLOAT, double(' + expected + ')'));
assert(generatedExportsH.includes('"BonusPoints", Variant::INT, int64_t(25LL)'));
assert(generatedExportsH.includes('"ScoreLimit", Variant::INT, int64_t(1000LL)'));
assert(generatedExportsH.includes('"ShowBanner", Variant::BOOL, false'));
assert(generatedExportsH.includes('"MaxLives", Variant::INT, int64_t(3LL)'));
assert(generatedExportsH.includes('"HardMode", Variant::BOOL, true'));
assert(read(source).includes(rate + ' != 333.25f'));

const fmtGdFloat = n => (Number.isInteger(n) ? `${n}.0` : String(n));
for (const mode of ['save', 'reopen']) {
    const subLog = read(path.join(project, '..', 'subscene-' + mode + '.log'));
    assert.doesNotMatch(subLog, /ERROR:|=FAIL/);
    assert(subLog.includes('GODOTCSX_INSPECTOR_SCRIPT=CollectibleItem res://managed/CollectibleNode.cs type=GDScript base=Node2D'));
    assert(subLog.includes('GODOTCSX_INSPECTOR_' + mode.toUpperCase() + '=PASS scene=res://scenes/collectible_item.tscn scripts=1 fields=2'));
    assert(subLog.includes('CONTROL=CollectibleItem.BonusPoints EditorPropertyInteger value=' + (mode === 'save' ? 25 : 150)));
    assert(subLog.includes('CONTROL=CollectibleItem.ItemCode EditorPropertyText value=' + (mode === 'save' ? 'coin' : 'gem-💎')));

    if (hasStage2Showcase) {
        const showcaseLog = read(path.join(project, '..', 'showcase-' + mode + '.log'));
        assert.doesNotMatch(showcaseLog, /ERROR:|=FAIL/);
        assert(showcaseLog.includes('GODOTCSX_INSPECTOR_SCRIPT=CommercialShowcase res://managed/CommercialUiShowcaseNode.cs type=GDScript base=Control'));
        assert(showcaseLog.includes('GODOTCSX_INSPECTOR_' + mode.toUpperCase() + '=PASS scene=res://scenes/commercial_showcase.tscn scripts=1 fields=6'));
        assert(showcaseLog.includes('CONTROL=CommercialShowcase.SpawnOffset EditorPropertyVector2'));
        assert(showcaseLog.includes('CONTROL=CommercialShowcase.BadgeColor EditorPropertyColor'));
    }

    const log = read(path.join(project, '..', mode + '.log'));
    assert.doesNotMatch(log, /ERROR:|=FAIL/);
    assert(log.includes('GODOTCSX_INSPECTOR_SCRIPT=CSharpScriptPlayer res://managed/MyCSharpNode.cs type=GDScript base=Node2D'));
    assert(log.includes('GODOTCSX_INSPECTOR_SCRIPT=HudPanel res://managed/HudPanelNode.cs type=GDScript base=Control'));
    assert(log.includes('GODOTCSX_INSPECTOR_SCRIPT=GameState res://managed/GameStateNode.cs type=GDScript base=Node'));
    assert(log.includes('GODOTCSX_INSPECTOR_' + mode.toUpperCase() + '=PASS scene=res://editor_scene.tscn scripts=3 fields=8'));
    assert(log.includes('CONTROL=CSharpScriptPlayer.' + rate + ' EditorPropertyFloat value=' + (mode === 'save' ? fmtGdFloat(expected) : '333.25')));
    assert(log.includes('CONTROL=CSharpScriptPlayer.Tag EditorPropertyText value=' + (mode === 'save' ? 'player' : 'plugin-中文-🎮')));
    assert(log.includes('CONTROL=HudPanel.ScoreLimit EditorPropertyInteger value=' + (mode === 'save' ? 1000 : 2048)));
    assert(log.includes('CONTROL=HudPanel.ShowBanner EditorPropertyCheck value=' + (mode === 'save' ? 'false' : 'true')));
    assert(log.includes('CONTROL=HudPanel.Title EditorPropertyText value=' + (mode === 'save' ? 'hud' : 'HUD-计分板-🏆')));
    assert(log.includes('CONTROL=GameState.MaxLives EditorPropertyInteger value=' + (mode === 'save' ? 3 : -7)));
    assert(log.includes('CONTROL=GameState.HardMode EditorPropertyCheck value=' + (mode === 'save' ? 'true' : 'false')));
    assert(log.includes('CONTROL=GameState.TimeScale EditorPropertyFloat value=' + (mode === 'save' ? '1.0' : '1.75')));
}

const files = unpackPck(run + '/web/godot.pck');
assertPckStripPolicy(files, variant, variant === 'aot-strip' ? null : fs.readFileSync(run + '/hot-reload-build/GodotCSX.Stage0.HotReload.dll'));
for (const name of ['main.tscn', 'main.gd', 'project.godot', 'scenes/probe.tscn']) {
    assert(files.get(name).equals(fs.readFileSync(project + '/' + name)));
}
assert(files.get('.godot/global_script_class_cache.cfg').equals(fs.readFileSync(project + '/global_script_class_cache.cfg')));
assert(files.get('project.godot').includes('run/main_scene="res://main.tscn"'));
assert(files.get('main.tscn').includes('type="MonoWasmHost"'));
assert(files.get('main.tscn').includes('method="boot"'));
assert(!files.get('main.tscn').includes('CSharpScriptPlayer'));
assert(files.has('managed/GodotCSX.Stage0.Managed.dll'));
for (const file of fs.readdirSync(run + '/managed').filter(f => /\.dll$|\.runtimeconfig\.json$/.test(f))) {
    assert(files.get('managed/' + file).equals(fs.readFileSync(run + '/managed/' + file)));
}
if (variant === 'aot-strip') {
    assert.equal(manifest.hotReloadIncluded, false);
    assert(!fs.existsSync(run + '/managed/HotReloadBridge.cs'));
    assert(!args.some(arg => arg.includes('Stage0HotReloadBridgeSource=')));
    const publishLog = read(run + '/managed-publish.log');
    const trimWarnings = publishLog.match(/warning IL\d+:[^\r\n]*/g) || [];
    assert.equal(trimWarnings.length, 0, 'aot-strip must produce 0 trim warnings, got: ' + trimWarnings.join('; '));
}

const packedScenesManifest = json(run + '/web/godot.pck.packed-scenes.json');
assert(Array.isArray(packedScenesManifest.scenes) && packedScenesManifest.scenes.length >= 4);
const packLog = read(run + '/pack.log');
const mainSceneRecord = packedScenesManifest.scenes.find(s => s.path === 'editor_scene.tscn');
const subSceneRecord = packedScenesManifest.scenes.find(s => s.path === 'scenes/collectible_item.tscn');
assert(mainSceneRecord && mainSceneRecord.converted === true);
assert(subSceneRecord && subSceneRecord.converted === true);

const pckScene = files.get('editor_scene.tscn').toString('utf8');
assert.equal(read(run + '/web/godot.pck.editor_scene.tscn'), pckScene);
assert(!/\[ext_resource[^\n]*\.cs"/.test(pckScene), 'Converted editor_scene.tscn must not retain .cs ext_resource entries');
for (const s of schema.scripts.filter(item => item.resPath !== 'res://managed/CollectibleNode.cs' && item.resPath !== 'res://managed/CommercialUiShowcaseNode.cs')) {
    const subHeader = `[sub_resource type="GodotCSXScript" id="GodotCSXScript_${s.scriptId}"]`;
    assert(pckScene.includes(subHeader), 'Missing sub_resource header: ' + subHeader);
    assert(pckScene.includes(`script_path = "${s.resPath}"`), 'Missing script_path: ' + s.resPath);
    assert(pckScene.includes(`script = SubResource("GodotCSXScript_${s.scriptId}")`), 'Missing SubResource slot for ' + s.resPath);
}
for (const snippet of [
    rate + ' = 333.25',
    'Tag = "plugin-中文-🎮"',
    'ScoreLimit = 2048',
    'ShowBanner = true',
    'Title = "HUD-计分板-🏆"',
    'MaxLives = -7',
    'HardMode = false',
    'TimeScale = 1.75',
]) {
    assert(pckScene.includes(snippet), 'Missing expected serialized override in converted editor_scene.tscn: ' + snippet);
}

const pckSubScene = files.get('scenes/collectible_item.tscn').toString('utf8');
assert.equal(read(run + '/web/godot.pck.scenes__collectible_item.tscn'), pckSubScene);
assert(!/\[ext_resource[^\n]*\.cs"/.test(pckSubScene), 'Converted scenes/collectible_item.tscn must not retain .cs ext_resource entries');
assert(pckSubScene.includes('[sub_resource type="GodotCSXScript" id="GodotCSXScript_0"]'));
assert(pckSubScene.includes('script_path = "res://managed/CollectibleNode.cs"'));
assert(pckSubScene.includes('script = SubResource("GodotCSXScript_0")'));
assert(pckSubScene.includes('BonusPoints = 150'));
assert(pckSubScene.includes('ItemCode = "gem-💎"'));

if (hasStage2Showcase) {
    const showcaseSceneRecord = packedScenesManifest.scenes.find(s => s.path === 'scenes/commercial_showcase.tscn');
    assert(showcaseSceneRecord && showcaseSceneRecord.converted === true, 'Missing converted scenes/commercial_showcase.tscn record');
    const pckShowcase = files.get('scenes/commercial_showcase.tscn').toString('utf8');
    assert.equal(read(run + '/web/godot.pck.scenes__commercial_showcase.tscn'), pckShowcase);
    assert(!/\[ext_resource[^\n]*\.cs"/.test(pckShowcase), 'Converted scenes/commercial_showcase.tscn must not retain .cs ext_resource entries');
    assert(pckShowcase.includes('[sub_resource type="GodotCSXScript" id="GodotCSXScript_1"]'));
    assert(pckShowcase.includes('script_path = "res://managed/CommercialUiShowcaseNode.cs"'));
    assert(pckShowcase.includes('script = SubResource("GodotCSXScript_1")'));
    assert(pckShowcase.includes('SpawnOffset = Vector2(48.25, -16.5)'));
    assert(pckShowcase.includes('BadgeColor = Color(0.9, 0.35, 0.15, 0.85)'));
}

const input = digest(project + '/editor_scene.tscn');
const output = hash(files.get('editor_scene.tscn'));
const subInput = digest(project + '/scenes/collectible_item.tscn');
const subOutput = hash(files.get('scenes/collectible_item.tscn'));
assert.equal(input, manifest.editorSceneSha256.toLowerCase());
assert.equal(input, mainSceneRecord.inputSha256);
assert.equal(output, mainSceneRecord.outputSha256);
assert.equal(subInput, subSceneRecord.inputSha256);
assert.equal(subOutput, subSceneRecord.outputSha256);
assert(packLog.includes('INPUT_SHA256=' + input));
assert(packLog.includes('OUTPUT_SHA256=' + output));
assert(packLog.includes(`GODOTCSX_SCENE_CONVERTED=editor_scene.tscn input_sha256=${input} output_sha256=${output}`));
assert(packLog.includes(`GODOTCSX_SCENE_CONVERTED=scenes/collectible_item.tscn input_sha256=${subInput} output_sha256=${subOutput}`));

const templates = json(run + '/template-hashes.json');
const requiredTemplates = expectedMiniGameHost ? ['godot.js', 'godot.wasm', 'godot.runtime.js'] : ['godot.js', 'godot.wasm'];
for (const name of requiredTemplates) {
    const file = path.resolve(run, 'web', name);
    const entries = templates.filter(t => path.resolve(t.path) === file);
    assert.equal(entries.length, 1, file);
    assert.equal(entries[0].sha256.toLowerCase(), digest(file), file);
}
for (const file of json(run + '/artifact-hashes.json')) {
    assert.equal(file.sha256.toLowerCase(), digest(run + '/web/' + file.name), file.name);
}

const rec = json(run + '/chrome-smoke.json');
assert.equal(rec.route, 'net10-' + variant + '-eh-js');
assert.equal(rec.fatalEvents.length, 0);
assert.equal(rec.requiredMarkerCount, 45);
assert(Object.keys(rec.checks).length >= 54, `Expected >= 54 chrome checks, got ${Object.keys(rec.checks).length}`);
assert.equal(Object.keys(rec.requiredMarkerChecks).length, 45);
assert([...Object.values(rec.checks), ...Object.values(rec.requiredMarkerChecks)].every(value => value === true));
assert.equal(rec.sceneCheck, 'PASS');

const events = rec.events.filter(e => e.type === 'console').flatMap(e => e.values ?? []).map(String);
let runtimeAot;
let ilStripSummary = null;

const nativeEntryLine = events.find(message => message.startsWith('GODOTCSX_NATIVE_ENTRY_VERIFIED='));
assert(nativeEntryLine, 'Missing GODOTCSX_NATIVE_ENTRY_VERIFIED runtime counter marker');
const nativeMatch = nativeEntryLine.match(/^GODOTCSX_NATIVE_ENTRY_VERIFIED=PASS create=(\d+) set=(\d+) get=(\d+) call=(\d+) free=(\d+)$/);
assert(nativeMatch, 'Invalid GODOTCSX_NATIVE_ENTRY_VERIFIED marker: ' + nativeEntryLine);
const nativeEntryVerified = {
    marker: nativeEntryLine,
    create: Number(nativeMatch[1]),
    set: Number(nativeMatch[2]),
    get: Number(nativeMatch[3]),
    call: Number(nativeMatch[4]),
    free: Number(nativeMatch[5]),
};
assert(nativeEntryVerified.create >= 6, 'Expected at least 6 managed ScriptInstance creations');
assert(nativeEntryVerified.set >= 12, 'Expected at least 12 managed ScriptInstance property writes');
assert(nativeEntryVerified.get >= 24, 'Expected at least 24 managed ScriptInstance property reads');
assert(nativeEntryVerified.call >= 6, 'Expected at least 6 managed ScriptInstance method calls');
assert(nativeEntryVerified.free >= 3, 'Expected at least 3 managed ScriptInstance frees');

for (const marker of Object.keys(rec.requiredMarkerChecks)) {
    assert(events.some(message => message.startsWith(marker)), marker);
}
if (variant === 'aot-strip') assert(events.includes('GODOTCSX_HOT_RELOAD=DISABLED_AOT_STRIP'));
else assert(events.some(message => message === 'GODOTCSX_CHECK_HOT_RELOAD=PASS result=42'));

assert.equal(events.filter(s => s === 'GODOTCSX_CHECK_SCRIPT_INIT=PASS').length, 2);
assert.equal(events.filter(s => s === 'GODOTCSX_CHECK_HUD_INIT=PASS').length, 2);
assert.equal(events.filter(s => s === 'GODOTCSX_CHECK_GAMESTATE_INIT=PASS').length, 2);
assert.equal(events.filter(s => s === 'GODOTCSX_CHECK_COLLECTIBLE_INIT=PASS').length, 1);
assert.equal(events.filter(s => s === 'GODOTCSX_CHECK_SCRIPT_FREE=PASS').length, 4);
assert(events.some(s => s.startsWith('GODOTCSX_CHECK_CONTROL_API=PASS size=320x96 visible=')));
assert(events.includes('GODOTCSX_CHECK_SUBSCENE_SIGNAL=PASS bonus=150 item=gem-💎'));
assert(events.includes('GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS'));
if (hasStage2Showcase) {
    assert(events.some(s => s.startsWith(`GODOTCSX_API_TABLE=PASS methods=${EXPECTED_STAGE2_API_METHODS} `)), `Missing exact Stage 2 API method count (${EXPECTED_STAGE2_API_METHODS})`);
    assert(events.some(s => s.startsWith('GODOTCSX_STAGE2_001_EXPORT=PASS')), 'Missing GODOTCSX_STAGE2_001_EXPORT=PASS');
    assert(events.some(s => s.startsWith('GODOTCSX_STAGE2_001_SUITE=PASS')), 'Missing GODOTCSX_STAGE2_001_SUITE=PASS');
}

const idx = label => {
    const pos = events.findIndex(s => s === label || s.startsWith(label + ' '));
    assert(pos >= 0, 'Missing event: ' + label);
    return pos;
};
const orderedChains = [
    [
        'GODOTCSX_CHECK_SCRIPT_SCENE=PASS',
        'GODOTCSX_CHECK_BASE_TYPE_MISMATCH=PASS',
        'GODOTCSX_CHECK_SCRIPT_GET=PASS',
        'GODOTCSX_CHECK_INT_BOUNDARY=PASS',
        'GODOTCSX_CHECK_SCRIPT_SET=PASS',
        'GODOTCSX_CHECK_MULTI_SCRIPT_ISOLATION=PASS',
        'GODOTCSX_CHECK_SCRIPT_LIFETIME=PASS',
        'GODOTCSX_CHECK_HUD_READY=PASS',
        'GODOTCSX_CHECK_COLLECTIBLE_INIT=PASS',
        'GODOTCSX_CHECK_SUBSCENE_SIGNAL=PASS',
        'GODOTCSX_CHECK_COLLECTIBLE_READY=PASS',
        'GODOTCSX_CHECK_COLLECTIBLE_NOTIFICATION=PASS',
        'GODOTCSX_CHECK_CSHARP_NODE_INSTANTIATE=PASS',
        'GODOTCSX_CHECK_SCRIPT_NOTIFICATION=PASS',
        'GODOTCSX_CHECK_SCRIPT_PROCESS=PASS',
    ],
    [
        'GODOTCSX_CHECK_COLLECTIBLE_NOTIFICATION=PASS',
        'GODOTCSX_CHECK_COLLECTIBLE_PROCESS=PASS',
        'GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS',
    ],
    [
        'GODOTCSX_CHECK_SCRIPT_LIFETIME=PASS',
        'GODOTCSX_CHECK_HUD_READY=PASS',
        'GODOTCSX_CHECK_HUD_NOTIFICATION=PASS',
        'GODOTCSX_CHECK_HUD_PROCESS=PASS',
    ],
    [
        'GODOTCSX_CHECK_SCRIPT_LIFETIME=PASS',
        'GODOTCSX_CHECK_GAMESTATE_READY=PASS',
        'GODOTCSX_CHECK_GAMESTATE_NOTIFICATION=PASS',
        'GODOTCSX_CHECK_GAMESTATE_PROCESS=PASS',
    ],
    [
        'GODOTCSX_CHECK_GAMESTATE_READY=PASS',
        'GODOTCSX_CHECK_CSHARP_NODE_INSTANTIATE=PASS',
    ],
];
for (const chain of orderedChains) {
    let prev = -1;
    for (const label of chain) {
        const next = idx(label);
        assert(next > prev, `Expected ${label} (${next}) after previous marker (${prev})`);
        prev = next;
    }
}

for (const name of ['godot.js', 'godot.wasm', 'godot.pck']) {
    assert.equal(rec.artifacts.find(a => a.name === name).sha256, digest(run + '/web/' + name));
    assert(rec.requests.some(r => r.url === new URL(name, rec.testUrl).href && r.status === 200 && !r.error), name);
}
for (const label of ['SIGNAL', 'EXPORT']) {
    const runtimeVariant = variant === 'aot-strip' ? 'AOT' : variant.toUpperCase();
    assert(events.includes('GODOTCSX_CHECK_' + runtimeVariant + '_' + label + '=PASS'));
}

if (variant === 'aot' || variant === 'aot-strip') {
    assert(args.includes('-p:RunAOTCompilation=true'));
    assert(args.includes('-p:WasmStripILAfterAOT=' + (variant === 'aot-strip' ? 'true' : 'false')));
    const driver = read(run + '/generated/driver-gen.c');
    const registrations = [...driver.matchAll(/mono_aot_register_module\s*\((mono_aot_module_\w+_info)\)/g)].map(m => m[1]);
    const recordedRegistrations = [...driver.matchAll(/mono_aot_register_module\s*\((mono_aot_module_\w+_info)\);\s*godotcsx_aot_module_registered\s*\(\"\1\"\);/g)].map(match => match[1]);
    assert.deepEqual(recordedRegistrations, registrations, 'Every registration must record its actual module after returning');
    if (expectedModuleProfile === 'slim-2d-v2') {
        assert(registrations.length >= 2 && registrations.length <= 8, `Expected 2..8 AOT registrations for slim-2d-v2, got ${registrations.length}`);
        assert(registrations.includes('mono_aot_module_System_Private_CoreLib_info'), 'Missing System.Private.CoreLib AOT module');
    } else {
        assert.equal(registrations.length, 8);
    }
    assert.deepEqual(registrations.sort(), [...manifest.aotModules].sort());
    assert(registrations.includes('mono_aot_module_GodotCSX_Stage0_Managed_info'));
    const objects = read(run + '/mono-aot-objects.txt').trim().split(/\r?\n/);
    assert.equal(objects.length, registrations.length);
    const link = read(run + '/godotcsx-mono-link.rsp');
    for (const object of objects) {
        assert(link.includes('"' + object.replaceAll('\\', '/') + '"'), object);
        assert(registrations.includes('mono_aot_module_' + path.basename(object, '.dll.o').replace(/[.-]/g, '_') + '_info'));
    }
    assert(events.includes('GODOTCSX_CHECK_AOT_SCENE=PASS'));
    runtimeAot = verifyAotRuntime(events, registrations, variant, { requireModuleLines: true });
    if (variant === 'aot-strip') {
        assert.equal(manifest.hotReloadIncluded, false);
        assert(events.includes('GODOTCSX_HOT_RELOAD=DISABLED_AOT_STRIP'));
        const tokenArchiveDir = path.join(run, 'generated', 'aot-trim-tokens');
        const tokenRecords = json(path.join(run, 'aot-trim-tokens.json'));
        assert(Array.isArray(tokenRecords) && tokenRecords.length > 0, 'Missing archived aot-trim-tokens.json records');
        const archivedTokenFiles = new Map();
        for (const entry of tokenRecords) {
            const fullPath = path.join(tokenArchiveDir, entry.path);
            assert(fs.existsSync(fullPath), 'Missing archived token file: ' + fullPath);
            assert.equal(fs.statSync(fullPath).size, entry.bytes, 'Token file byte length mismatch: ' + entry.path);
            assert.equal(digest(fullPath), entry.sha256.toLowerCase(), 'Token file SHA-256 mismatch: ' + entry.path);
            archivedTokenFiles.set(entry.path, read(fullPath));
        }
        const strippedAssemblies = [];
        for (const file of fs.readdirSync(run + '/managed').filter(name => name.endsWith('.dll') && !name.endsWith('.runtimeconfig.json')).sort()) {
            const tokenKey = file.replace(/[^A-Za-z0-9]/g, '_') + '_compiled_methods.txt';
            const tokenText = archivedTokenFiles.has(tokenKey) ? archivedTokenFiles.get(tokenKey) : null;
            const isManaged = file === 'GodotCSX.Stage0.Managed.dll';
            const report = verifyOfficialAotStrip(fs.readFileSync(path.join(run, 'managed', file)), {
                assemblyName: file,
                tokenText,
                requireNoNonEhRetained: isManaged,
                zeroIlTypes: isManaged ? [
                    { fullTypeName: 'GodotCSX.Stage0.MyCSharpNode', minMethods: 6, requiredMethods: ['.ctor', '_Init', '_Ready', 'OnCollectiblePicked', '_Process', '_Notification'] },
                    { fullTypeName: 'GodotCSX.Stage0.HudPanelNode', minMethods: 5, requiredMethods: ['.ctor', '_Init', '_Ready', '_Process', '_Notification'] },
                    { fullTypeName: 'GodotCSX.Stage0.GameStateNode', minMethods: 5, requiredMethods: ['.ctor', '_Init', '_Ready', '_Process', '_Notification'] },
                    { fullTypeName: 'GodotCSX.Stage0.CollectibleNode', minMethods: 5, requiredMethods: ['.ctor', '_Init', '_Ready', '_Process', '_Notification'] },
                    ...(hasStage2Showcase ? [{ fullTypeName: 'GodotCSX.Stage0.CommercialUiShowcaseNode', minMethods: 5, requiredMethods: ['.ctor', '_Init', '_Ready', 'OnActionButtonPressed', 'OnShowcaseTimerTimeout'] }] : []),
                    { fullTypeName: 'GodotCSX.Stage0.ScriptExports', minMethods: 3, requiredMethods: ['Create', 'Set', 'Get'] },
                    { fullTypeName: 'Godot.NodeScript', minMethods: 10, requiredMethods: ['.ctor', 'GetName', 'IsInsideTree', 'GetChildCount', 'GetParent', 'AddChild', 'QueueFree', 'AddUserSignal', 'ConnectSignal', 'IsSignalConnected', 'DisconnectSignal'] },
                    { fullTypeName: 'Godot.Node2DScript', minMethods: 3, requiredMethods: ['.ctor', 'GetPosition', 'SetPosition'] },
                    { fullTypeName: 'Godot.ControlScript', minMethods: 5, requiredMethods: ['.ctor', 'GetSize', 'SetSize', 'IsVisibleInTree', 'SetVisible'] },
                    { fullTypeName: 'Godot.ScriptInstance', minMethods: 1, requiredMethods: ['.ctor'] },
                ] : [],
            });
            strippedAssemblies.push(report);
        }
        const managedReport = strippedAssemblies.find(item => item.name === 'GodotCSX.Stage0.Managed.dll');
        assert(managedReport, 'Missing GodotCSX.Stage0.Managed.dll in stripped assemblies');
        const managedObject = objects.find(item => path.basename(item) === 'GodotCSX.Stage0.Managed.dll.o');
        assert(managedObject && fs.existsSync(managedObject), 'Missing GodotCSX.Stage0.Managed.dll.o in mono-aot-objects.txt');
        const manifestObjEntry = manifest.inputHashes.find(item => path.resolve(item.path) === path.resolve(managedObject));
        assert(manifestObjEntry && manifestObjEntry.sha256.toLowerCase() === digest(managedObject), 'GodotCSX.Stage0.Managed.dll.o hash mismatch against build-manifest.json');
        const llvmNmPath = path.resolve(__dirname, '../../../.tools/emsdk/upstream/bin/llvm-nm.exe');
        const aotObjectSymbols = verifyAotObjectSymbols(managedObject, managedReport.retainedMethods, llvmNmPath);
        ilStripSummary = {
            tokenManifestCount: tokenRecords.length,
            assemblies: strippedAssemblies.map(({ retainedMethods, ...summary }) => summary),
            managedRetainedMethods: managedReport.retainedMethods,
            managedZeroIlTypes: managedReport.zeroIlTypes,
            aotObjectSymbols,
        };
    } else {
        assert(!args.includes('-p:WasmStripILAfterAOT=true'));
    }
} else {
    assert.equal(manifest.aotModules.length, 0);
    assert(!args.includes('-p:RunAOTCompilation=true'));
    runtimeAot = verifyAotRuntime(events, [], variant, { requireModuleLines: true });
}

for (const name of ['strict', 'strict-full']) {
    const scan = json(run + '/' + name + '.json');
    assert.equal(scan.status, 'passed');
    const wasm = scan.wasmFiles.find(f => path.resolve(f.artifact) === path.resolve(run, 'web', 'godot.wasm'));
    assert.equal(wasm.size, fs.statSync(run + '/web/godot.wasm').size);
    assert.equal(wasm.hasExceptionSection, false);
    assert.equal(wasm.overlongCallIndirectCount, 0);
}

const sizes = json(run + '/artifact-sizes.json').files.map(item => {
    const file = run + '/web/' + item.name;
    const compressed = fs.readFileSync(file + '.br');
    assert.equal(fs.statSync(file).size, item.rawBytes);
    assert.equal(compressed.length, item.brotliBytes);
    assert(zlib.brotliDecompressSync(compressed).equals(fs.readFileSync(file)));
    return {
        name: item.name,
        rawBytes: item.rawBytes,
        rawMB: bytesToMB(item.rawBytes, 3),
        brotliBytes: item.brotliBytes,
        brotliMB: bytesToMB(item.brotliBytes, 3),
    };
});
assert.deepEqual(sizes.map(s => s.name).sort(), ['godot.pck', 'godot.wasm']);
if ((expectedModuleProfile === 'slim-2d' || expectedModuleProfile === 'slim-2d-v2') && variant === 'aot-strip') {
    const wasmSize = sizes.find(s => s.name === 'godot.wasm');
    assert(wasmSize.brotliBytes <= 5 * 1048576, `${expectedModuleProfile} aot-strip godot.wasm.br (${wasmSize.brotliMB} MB) exceeds 5.000 MB budget`);
}

const out = {
    variant,
    moduleProfile: expectedModuleProfile,
    miniGameHost: expectedMiniGameHost,
    rate,
    expected,
    project,
    run,
    scriptCount: schema.scripts.length,
    scripts: schema.scripts.map(s => ({
        scriptId: s.scriptId,
        resPath: s.resPath,
        className: s.className,
        baseType: s.baseType,
        sourceSha256: s.sourceSha256,
        fieldCount: s.fields.length,
    })),
    packedScenes: packedScenesManifest.scenes.map(s => ({
        path: s.path,
        converted: s.converted,
        inputSha256: s.inputSha256,
        outputSha256: s.outputSha256,
        scripts: s.scripts,
    })),
    sourceHash,
    input,
    output,
    subSceneInput: subInput,
    subSceneOutput: subOutput,
    files: [...files.keys()],
    artifacts: rec.artifacts,
    aotModules: manifest.aotModules,
    ilStrip: ilStripSummary,
    nativeEntryVerified,
    runtimeAot,
    checks: Object.keys(rec.checks).length,
    required: rec.requiredMarkerCount,
    fatal: rec.fatalEvents.length,
    peakWasmMemoryBytes: rec.peakWasmMemoryBytes || 0,
    peakWasmMemoryMB: bytesToMB(rec.peakWasmMemoryBytes || 0, 3),
    peakJsHeapUsedBytes: rec.peakJsHeapUsedBytes || 0,
    peakJsHeapUsedMB: bytesToMB(rec.peakJsHeapUsedBytes || 0, 3),
    strict: 'passed',
    strictFull: 'passed',
    sizes,
};
console.log(JSON.stringify(out, null, 2));
