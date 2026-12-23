// node verify-stage1-004.cjs <run> <editor project> <TravelRate|CruiseRate> <variant>
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const assert = require('node:assert/strict');
const { verifyAotRuntime } = require('./verify-aot-runtime.cjs');
const { verifyOfficialAotStrip, verifyAotObjectSymbols } = require('./verify-cli-il.cjs');
const { unpackPck, assertPckStripPolicy } = require('./pck-tools.cjs');
const [run,project,rate,variant] = process.argv.slice(2);
const read = file => fs.readFileSync(file,'utf8').replace(/^\uFEFF/,'');
const json = file => JSON.parse(read(file));
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const digest = file => hash(fs.readFileSync(file));

assert(['TravelRate','CruiseRate'].includes(rate));
assert(['interpreter','aot','aot-strip'].includes(variant));
const expected = rate==='TravelRate' ? 100 : 417.5;
const manifest = json(run+'/build-manifest.json');
assert.equal(manifest.variant,variant);
assert.equal(manifest.route,'net10');
assert.equal(manifest.exceptionMode,'js');
assert.equal(manifest.miniGameHost,false);
assert.equal(path.resolve(manifest.outputRoot),path.resolve(run));
assert.equal(path.resolve(manifest.projectRoot),path.resolve(project));
const source = project+'/managed/MyCSharpNode.cs';
assert.equal(path.resolve(manifest.businessSource),path.resolve(source));
assert.equal(path.resolve(manifest.editorScene),path.resolve(project,'editor_scene.tscn'));
const sourceHash = digest(source);
assert.equal(sourceHash,manifest.businessSourceSha256.toLowerCase());
const original = read(path.join(__dirname,'../managed/MyCSharpNode.cs'));
assert.equal(read(source),original.replaceAll('TravelRate',rate).replaceAll('100f',expected+'f'));
for (const entry of manifest.inputHashes) {
    assert.equal(digest(entry.path),entry.sha256.toLowerCase(),'Changed build input: '+entry.path);
}
const args = json(run+'/managed-command.json').arguments;
const inputs = {
    BusinessSource: 'MyCSharpNode.cs', GeneratedScriptExports: 'ScriptExports.g.cs',
    ProgramSource: 'Program.cs', ScriptInstanceSource: 'ScriptInstance.cs',
    HotReloadBridgeSource: 'HotReloadBridge.cs', GodotApiSource: 'GodotApi.g.cs'
};
for (const [key,file] of Object.entries(inputs)) {
    const prefix = '-p:Stage0'+key+'=';
    const matches = args.filter(a=>a.startsWith(prefix));
    const required = !(variant==='aot-strip' && key==='HotReloadBridgeSource');
    assert.equal(matches.length,required?1:0,key);
    if (required) {
        assert.equal(path.resolve(matches[0].slice(prefix.length)),path.resolve(run,'managed',file));
        if (['ProgramSource','ScriptInstanceSource','HotReloadBridgeSource'].includes(key)) {
            assert.equal(digest(run+'/managed/'+file),digest(path.join(__dirname,'../managed',file)),file);
        }
    }
}
assert.equal(sourceHash,digest(run+'/managed/MyCSharpNode.cs'));
const schema = json(run+'/generated/script-exports.json');
assert.equal(sourceHash,schema.sourceSha256);
assert.deepEqual(json(project+'/script-exports.json'),schema);
assert.deepEqual(json(run+'/managed/script-exports.json'),schema);
assert.deepEqual(schema.fields.map(f=>[f.name,f.kind,f.value]),[[rate,'float',expected],['Tag','string','player']]);
for (const file of ['ScriptExports.g.cs','GodotApi.g.cs']) {
    assert.equal(digest(run+'/managed/'+file),digest(run+'/generated/'+file));
}
assert(read(run+'/managed/ScriptExports.g.cs').includes('instance.@'+rate+' = (float)number'));
assert(read(run+'/generated/script_exports.generated.h').includes('"'+rate+'", Variant::FLOAT, double('+expected+')'));
assert(read(source).includes(rate+' != 333.25f'));
for (const mode of ['save','reopen']) {
    const log = read(path.join(project,'..',mode+'.log'));
    assert.doesNotMatch(log,/ERROR:|=FAIL/);
    assert(log.includes('GODOTCSX_INSPECTOR_SCRIPT=res://managed/MyCSharpNode.cs type=GDScript'));
    assert(log.includes('GODOTCSX_INSPECTOR_'+mode.toUpperCase()+'=PASS fields=2'));
    assert(log.includes('CONTROL='+rate+' EditorPropertyFloat value='+(mode==='save'?expected:333.25)));
    assert(log.includes('CONTROL=Tag EditorPropertyText value='+(mode==='save'?'player':'plugin-中文-🎮')));
}
const files=unpackPck(run+'/web/godot.pck');
assertPckStripPolicy(files, variant, variant==='aot-strip' ? null : fs.readFileSync(run+'/hot-reload-build/GodotCSX.Stage0.HotReload.dll'));
for (const name of ['main.tscn','main.gd','project.godot','scenes/probe.tscn']) assert(files.get(name).equals(fs.readFileSync(project+'/'+name)));
assert(files.get('.godot/global_script_class_cache.cfg').equals(fs.readFileSync(project+'/global_script_class_cache.cfg')));
assert(files.get('project.godot').includes('run/main_scene="res://main.tscn"'));
assert(files.get('main.tscn').includes('type="MonoWasmHost"'));
assert(files.get('main.tscn').includes('method="boot"'));
assert(!files.get('main.tscn').includes('CSharpScriptPlayer'));
assert(files.has('managed/GodotCSX.Stage0.Managed.dll'));
for (const file of fs.readdirSync(run+'/managed').filter(f=>/\.dll$|\.runtimeconfig\.json$/.test(f))) {
    assert(files.get('managed/'+file).equals(fs.readFileSync(run+'/managed/'+file)));
}
if (variant==='aot-strip') {
    assert.equal(manifest.hotReloadIncluded,false);
    assert(!fs.existsSync(run+'/managed/HotReloadBridge.cs'));
    assert(!args.some(arg=>arg.includes('Stage0HotReloadBridgeSource=')));
}
const scene = read(project+'/editor_scene.tscn');
const id = scene.match(/path="res:\/\/managed\/MyCSharpNode\.cs" id="([^"]+)"/)[1];
const converted = scene.replace(/^\[ext_resource type="Script"[^\n]*\]/m,'[sub_resource type="GodotCSXScript" id="Script_player"]')
    .replace('script = ExtResource("'+id+'")','script = SubResource("Script_player")');
assert(converted.includes(rate+' = 333.25'));
assert(converted.includes('Tag = "plugin-中文-🎮"'));
assert.equal(files.get('editor_scene.tscn').toString('utf8'),converted);
assert.equal(read(run+'/web/godot.pck.editor_scene.tscn'),converted);
const input=digest(project+'/editor_scene.tscn'), output=hash(files.get('editor_scene.tscn'));
assert.equal(input,manifest.editorSceneSha256.toLowerCase());
assert(read(run+'/pack.log').includes('INPUT_SHA256='+input));
assert(read(run+'/pack.log').includes('OUTPUT_SHA256='+output));
const templates = json(run+'/template-hashes.json');
for (const name of ['godot.js','godot.wasm']) {
    const file = path.resolve(run,'web',name);
    const entries = templates.filter(t=>path.resolve(t.path)===file);
    assert.equal(entries.length,1,file);
    assert.equal(entries[0].sha256.toLowerCase(),digest(file),file);
}
for (const file of json(run+'/artifact-hashes.json')) {
    assert.equal(file.sha256.toLowerCase(),digest(run+'/web/'+file.name),file.name);
}
const rec = json(run+'/chrome-smoke.json');
assert.equal(rec.route,'net10-'+variant+'-eh-js');
assert.equal(rec.fatalEvents.length,0);
assert.equal(rec.requiredMarkerCount,27);
assert.equal(Object.keys(rec.checks).length,36);
assert.equal(Object.keys(rec.requiredMarkerChecks).length,27);
assert([...Object.values(rec.checks),...Object.values(rec.requiredMarkerChecks)].every(value=>value===true));
assert.equal(rec.sceneCheck,'PASS');
const events=rec.events.filter(e=>e.type==='console').flatMap(e=>e.values??[]).map(String);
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
assert(nativeEntryVerified.create >= 2, 'Expected at least 2 managed ScriptInstance creations');
assert(nativeEntryVerified.set >= 2, 'Expected at least 2 managed ScriptInstance property writes');
assert(nativeEntryVerified.get >= 4, 'Expected at least 4 managed ScriptInstance property reads');
assert(nativeEntryVerified.call >= 1, 'Expected at least 1 managed ScriptInstance method call');
assert(nativeEntryVerified.free >= 1, 'Expected at least 1 managed ScriptInstance free');
for (const marker of Object.keys(rec.requiredMarkerChecks)) {
    assert(events.some(message=>message.startsWith(marker)),marker);
}
if (variant==='aot-strip') assert(events.includes('GODOTCSX_HOT_RELOAD=DISABLED_AOT_STRIP'));
else assert(events.some(message=>message==='GODOTCSX_CHECK_HOT_RELOAD=PASS result=42'));
assert.equal(events.filter(s=>s==='GODOTCSX_CHECK_SCRIPT_INIT=PASS').length,2);
assert.equal(events.filter(s=>s==='GODOTCSX_CHECK_SCRIPT_FREE=PASS').length,1);
let prev=-1;
for(const label of ['SCRIPT_SCENE','SCRIPT_GET','SCRIPT_SET','SCRIPT_FREE','SCRIPT_LIFETIME','CSHARP_NODE_INSTANTIATE','SCRIPT_NOTIFICATION','SCRIPT_PROCESS']) {
    const next=events.indexOf('GODOTCSX_CHECK_'+label+'=PASS');
    assert(next>prev,label);
    prev=next;
}
for (const name of ['godot.js','godot.wasm','godot.pck']) {
    assert.equal(rec.artifacts.find(a=>a.name===name).sha256,digest(run+'/web/'+name));
    assert(rec.requests.some(r=>r.url===new URL(name,rec.testUrl).href && r.status===200 && !r.error),name);
}
for (const label of ['SIGNAL','EXPORT']) {
    const runtimeVariant = variant==='aot-strip'?'AOT':variant.toUpperCase();
    assert(events.includes('GODOTCSX_CHECK_'+runtimeVariant+'_'+label+'=PASS'));
}
if (variant==='aot' || variant==='aot-strip') {
    assert(args.includes('-p:RunAOTCompilation=true'));
    assert(args.includes('-p:WasmStripILAfterAOT='+(variant==='aot-strip'?'true':'false')));
    const driver = read(run+'/generated/driver-gen.c');
    const registrations = [...driver.matchAll(/mono_aot_register_module\s*\((mono_aot_module_\w+_info)\)/g)].map(m=>m[1]);
    const recordedRegistrations = [...driver.matchAll(/mono_aot_register_module\s*\((mono_aot_module_\w+_info)\);\s*godotcsx_aot_module_registered\s*\(\"\1\"\);/g)].map(match=>match[1]);
    assert.deepEqual(recordedRegistrations,registrations,'Every registration must record its actual module after returning');
    assert.equal(registrations.length,8);
    assert.deepEqual(registrations.sort(),[...manifest.aotModules].sort());
    assert(registrations.includes('mono_aot_module_GodotCSX_Stage0_Managed_info'));
    const objects = read(run+'/mono-aot-objects.txt').trim().split(/\r?\n/);
    assert.equal(objects.length,registrations.length);
    const link = read(run+'/godotcsx-mono-link.rsp');
    for (const object of objects) {
        assert(link.includes('"'+object.replaceAll('\\','/')+'"'),object);
        assert(registrations.includes('mono_aot_module_'+path.basename(object,'.dll.o').replace(/[.-]/g,'_')+'_info'));
    }
    assert(events.includes('GODOTCSX_CHECK_AOT_SCENE=PASS'));
    runtimeAot = verifyAotRuntime(events,registrations,variant);
    if (variant==='aot-strip') {
        assert.equal(manifest.hotReloadIncluded,false);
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
        for (const file of fs.readdirSync(run+'/managed').filter(name=>name.endsWith('.dll') && !name.endsWith('.runtimeconfig.json')).sort()) {
            const tokenKey = file.replace(/[^A-Za-z0-9]/g, '_') + '_compiled_methods.txt';
            const tokenText = archivedTokenFiles.has(tokenKey) ? archivedTokenFiles.get(tokenKey) : null;
            const isManaged = file === 'GodotCSX.Stage0.Managed.dll';
            const report = verifyOfficialAotStrip(fs.readFileSync(path.join(run, 'managed', file)), {
                assemblyName: file,
                tokenText,
                requireNoNonEhRetained: isManaged,
                zeroIlTypes: isManaged ? [
                    { fullTypeName: 'GodotCSX.Stage0.MyCSharpNode', minMethods: 5, requiredMethods: ['.ctor', '_Init', '_Ready', '_Process', '_Notification'] },
                    { fullTypeName: 'GodotCSX.Stage0.ScriptExports', minMethods: 2, requiredMethods: ['Set', 'Get'] },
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
    assert.equal(manifest.aotModules.length,0);
    assert(!args.includes('-p:RunAOTCompilation=true'));
    runtimeAot = verifyAotRuntime(events,[],variant);
}
for(const name of ['strict','strict-full']) {
    const scan=json(run+'/'+name+'.json');
    assert.equal(scan.status,'passed');
    const wasm=scan.wasmFiles.find(f=>path.resolve(f.artifact)===path.resolve(run,'web','godot.wasm'));
    assert.equal(wasm.size,fs.statSync(run+'/web/godot.wasm').size);
    assert.equal(wasm.hasExceptionSection,false);
    assert.equal(wasm.overlongCallIndirectCount,0);
}
const sizes=json(run+'/artifact-sizes.json').files;
assert.deepEqual(sizes.map(s=>s.name).sort(),['godot.pck','godot.wasm']);
for(const item of sizes) {
    const file=run+'/web/'+item.name;
    const compressed=fs.readFileSync(file+'.br');
    assert.equal(fs.statSync(file).size,item.rawBytes);
    assert.equal(compressed.length,item.brotliBytes);
    assert(zlib.brotliDecompressSync(compressed).equals(fs.readFileSync(file)));
}
const out={variant,rate,expected,project,run,sourceHash,input,output,files:[...files.keys()],artifacts:rec.artifacts,aotModules:manifest.aotModules,
    ilStrip:ilStripSummary,
    nativeEntryVerified,
    runtimeAot,checks:Object.keys(rec.checks).length,required:rec.requiredMarkerCount,fatal:rec.fatalEvents.length,strict:'passed',strictFull:'passed',sizes};
console.log(JSON.stringify(out,null,2));
