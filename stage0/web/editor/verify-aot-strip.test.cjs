const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inspect, verify } = require('./verify-cli-il.cjs');
const { unpackPck, packPckV3, assertPckStripPolicy } = require('./pck-tools.cjs');

const corelib = path.resolve(
    __dirname,
    '../../../.tools/dotnet-10/packs/Microsoft.NETCore.App.Runtime.Mono.browser-wasm/10.0.16/runtimes/browser-wasm/native/System.Private.CoreLib.dll'
);

test('actual SDK IL assembly is rejected as a non-stripped counterexample', () => {
    assert(fs.existsSync(corelib), `Required SDK counterexample is missing: ${corelib}`);
    const bytes = fs.readFileSync(corelib);
    const result = inspect(bytes);
    assert(result.executableMethods > 0);
    assert.throws(() => verify(bytes), /retains executable CLI method bodies/);
});

test('shared PCK strip policy accepts clean aot-strip PCK and rejects patch injection', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-pck-policy-'));
    try {
        const baseEntries = new Map([
            ['project.godot', Buffer.from('[application]\nrun/main_scene="res://main.tscn"\n', 'utf8')],
            ['main.tscn', Buffer.from('[gd_scene format=3]\n[node name="Main" type="MonoWasmHost"]\n', 'utf8')],
            ['managed/GodotCSX.Stage0.Managed.dll', Buffer.from('MZ-stripped-placeholder', 'utf8')],
        ]);
        const cleanPckPath = path.join(tempDir, 'clean.pck');
        fs.writeFileSync(cleanPckPath, packPckV3(baseEntries));

        const cleanFiles = unpackPck(cleanPckPath);
        assert.equal(cleanFiles.size, 3);
        assert(cleanFiles.get('project.godot').equals(baseEntries.get('project.godot')));
        assertPckStripPolicy(cleanPckPath, 'aot-strip');
        assert.throws(() => assertPckStripPolicy(cleanPckPath, 'aot'), /must contain hot-reload\/patch\.dll/);

        // Inject hot-reload/patch.dll into a real Godot v3 PCK and verify the shared production policy rejects it for aot-strip.
        const patchBytes = Buffer.from('MZ-injected-hot-reload-patch', 'utf8');
        const injectedEntries = new Map(baseEntries);
        injectedEntries.set('hot-reload/patch.dll', patchBytes);
        const injectedPckPath = path.join(tempDir, 'injected.pck');
        fs.writeFileSync(injectedPckPath, packPckV3(injectedEntries));

        const injectedFiles = unpackPck(injectedPckPath);
        assert(injectedFiles.has('hot-reload/patch.dll'));
        assert(injectedFiles.get('hot-reload/patch.dll').equals(patchBytes));
        assert.throws(() => assertPckStripPolicy(injectedPckPath, 'aot-strip'), /must not contain hot-reload\/patch\.dll/);

        // The same PCK with hot-reload/patch.dll must pass the non-stripped policy with exact byte verification.
        assertPckStripPolicy(injectedPckPath, 'aot', patchBytes);
        assertPckStripPolicy(injectedPckPath, 'interpreter', patchBytes);

        // Raw C# source reintroduction must be rejected across all variants.
        const sourceLeakEntries = new Map(baseEntries);
        sourceLeakEntries.set('managed/MyCSharpNode.cs', Buffer.from('class Leak {}', 'utf8'));
        const leakPckPath = path.join(tempDir, 'source-leak.pck');
        fs.writeFileSync(leakPckPath, packPckV3(sourceLeakEntries));
        assert.throws(() => assertPckStripPolicy(leakPckPath, 'aot-strip'), /must not contain raw C#/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});
