const { test } = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inspect, verify, verifyOfficialAotStrip } = require('./verify-cli-il.cjs');

const repoRoot = path.resolve(__dirname, '../../..');
const dotnetRoot = path.join(repoRoot, '.tools/dotnet-10');
const dotnetExe = path.join(dotnetRoot, 'dotnet.exe');
const corelib = path.join(
    dotnetRoot,
    'packs/Microsoft.NETCore.App.Runtime.Mono.browser-wasm/10.0.16/runtimes/browser-wasm/native/System.Private.CoreLib.dll'
);
const fixtureSource = path.join(__dirname, 'fixtures/cli-il-fixture/Fixture.cs');

function findCscDll() {
    const sdkRoot = path.join(dotnetRoot, 'sdk');
    const versions = fs.readdirSync(sdkRoot).sort();
    for (const version of versions) {
        const candidate = path.join(sdkRoot, version, 'Roslyn/bincore/csc.dll');
        if (fs.existsSync(candidate)) return candidate;
    }
    throw new Error(`Could not locate Roslyn csc.dll under ${sdkRoot}`);
}

let cachedFixtureDll = null;
function buildFreshFixtureDll() {
    if (cachedFixtureDll) return Buffer.from(cachedFixtureDll);
    assert(fs.existsSync(dotnetExe), `Required private dotnet missing: ${dotnetExe}`);
    assert(fs.existsSync(corelib), `Required SDK CoreLib missing: ${corelib}`);
    assert(fs.existsSync(fixtureSource), `Fixture source missing: ${fixtureSource}`);
    const cscDll = findCscDll();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-cli-il-fixture-'));
    const outDll = path.join(tempDir, 'CliIlFixture.dll');
    const res = cp.spawnSync(
        dotnetExe,
        [
            'exec',
            cscDll,
            '-nologo',
            '-target:library',
            '-optimize+',
            '-deterministic',
            '-nostdlib',
            `-r:${corelib}`,
            `-out:${outDll}`,
            fixtureSource,
        ],
        {
            encoding: 'utf8',
            env: {
                ...process.env,
                DOTNET_ROOT: dotnetRoot,
                DOTNET_MULTILEVEL_LOOKUP: '0',
                DOTNET_CLI_TELEMETRY_OPTOUT: '1',
            },
        }
    );
    assert.equal(res.status, 0, `Fixture compilation failed: ${res.stdout}\n${res.stderr}`);
    cachedFixtureDll = fs.readFileSync(outDll);
    fs.rmSync(tempDir, { recursive: true, force: true });
    return Buffer.from(cachedFixtureDll);
}

function zeroMethodBody(buffer, method) {
    if (method.header === 'tiny') {
        buffer[method.bodyOffset] = 0x02;
    } else if (method.header === 'fat') {
        buffer.writeUInt16LE(buffer.readUInt16LE(method.bodyOffset) & ~0x0008, method.bodyOffset);
        buffer.writeUInt32LE(0, method.bodyOffset + 4);
    } else {
        throw new Error(`Unexpected header kind for ${method.name}: ${method.header}`);
    }
}

function buildTokenFile(mvid, tokens) {
    return ['CliIlFixture.dll', mvid.toUpperCase(), ...tokens.map(t => t.toString(16))].join('\n') + '\n';
}

test('rejects real SDK CoreLib as an unstripped counterexample', () => {
    assert(fs.existsSync(corelib), `Required SDK counterexample is missing: ${corelib}`);
    const bytes = fs.readFileSync(corelib);
    const result = inspect(bytes);
    assert(result.methodCount > 1000);
    assert(result.executableMethods > 0);
    assert.throws(() => verify(bytes), /retains executable CLI method bodies/);
});

test('rejects non-PE and metadata-free inputs', () => {
    assert.throws(() => inspect(Buffer.alloc(512)), /PE signature/);
});

test('freshly compiled C# fixture verifies tiny/fat nonempty rejection, empty acceptance, and bounds rejection', () => {
    const original = buildFreshFixtureDll();
    const inspected = inspect(original);

    const tiny = inspected.methods.find(method => method.name === 'TinyAdd');
    const fatNoEh = inspected.methods.find(method => method.name === 'FatNoEh');
    const fatEh = inspected.methods.find(method => method.name === 'FatCompute');
    assert(tiny && fatNoEh && fatEh, 'Expected TinyAdd, FatNoEh, and FatCompute methods');
    assert.equal(tiny.fullTypeName, 'GodotCSX.CliIlFixture.Sample');
    assert.equal(tiny.header, 'tiny');
    assert.equal(tiny.hasEhClauses, false);
    assert(tiny.codeSize > 0);
    assert.equal(fatNoEh.header, 'fat');
    assert.equal(fatNoEh.hasEhClauses, false);
    assert(fatNoEh.codeSize > 0);
    assert.equal(fatEh.header, 'fat');
    assert.equal(fatEh.hasEhClauses, true);
    assert(fatEh.ehClauseCount >= 2, 'FatCompute must parse real try/catch/finally EH clauses');
    assert(fatEh.codeSize > 0);

    // 1. Original fixture containing tiny and fat non-empty bodies must be rejected.
    assert.throws(() => verify(original), /retains executable CLI method bodies/);

    // 2. Zeroing everything except FatCompute must still be rejected.
    const onlyFatNonEmpty = Buffer.from(original);
    for (const method of inspected.methods) {
        if (method.token !== fatEh.token) zeroMethodBody(onlyFatNonEmpty, method);
    }
    const fatCheck = inspect(onlyFatNonEmpty);
    assert.equal(fatCheck.executableMethods, 1);
    assert.equal(fatCheck.methods[0].name, 'FatCompute');
    assert.throws(() => verify(onlyFatNonEmpty), /FatCompute=/);

    // 3. Zeroing everything except TinyAdd must still be rejected.
    const onlyTinyNonEmpty = Buffer.from(original);
    for (const method of inspected.methods) {
        if (method.token !== tiny.token) zeroMethodBody(onlyTinyNonEmpty, method);
    }
    const tinyCheck = inspect(onlyTinyNonEmpty);
    assert.equal(tinyCheck.executableMethods, 1);
    assert.equal(tinyCheck.methods[0].name, 'TinyAdd');
    assert.throws(() => verify(onlyTinyNonEmpty), /TinyAdd=/);

    // 4. Zeroing all tiny and fat bodies must be accepted by verify().
    const allEmpty = Buffer.from(original);
    for (const method of inspected.methods) {
        zeroMethodBody(allEmpty, method);
    }
    const verified = verify(allEmpty);
    assert.equal(verified.executableMethods, 0);
    assert.equal(verified.zeroLengthBodies, verified.methodsWithRva);
    assert(verified.zeroLengthBodies >= 3);

    // 5. Out-of-bounds fat CodeSize and truncated tiny body must be rejected.
    const badFatBounds = Buffer.from(original);
    badFatBounds.writeUInt32LE(0x7fffffff, fatNoEh.bodyOffset + 4);
    assert.throws(() => inspect(badFatBounds), /outside file bounds/);

    const truncatedTiny = Buffer.from(original.subarray(0, tiny.bodyOffset + 1));
    assert.throws(() => inspect(truncatedTiny), /outside file bounds/);
});

test('verifyOfficialAotStrip accepts valid EH-only retention and rejects all 5 invariant violations', () => {
    const original = buildFreshFixtureDll();
    const inspected = inspect(original);
    const tiny = inspected.methods.find(m => m.name === 'TinyAdd');
    const fatNoEh = inspected.methods.find(m => m.name === 'FatNoEh');
    const fatEh = inspected.methods.find(m => m.name === 'FatCompute');

    // Positive case: strip all non-EH methods (TinyAdd, FatNoEh), retain FatCompute with genuine EHTable.
    const strippedValid = Buffer.from(original);
    zeroMethodBody(strippedValid, tiny);
    zeroMethodBody(strippedValid, fatNoEh);
    const validTokens = buildTokenFile(inspected.mvid, [tiny.token, fatNoEh.token]);

    const ok = verifyOfficialAotStrip(strippedValid, {
        assemblyName: 'CliIlFixture.dll',
        tokenText: validTokens,
        requireNoNonEhRetained: true,
    });
    assert.equal(ok.inTokensButNotStripped, 0);
    assert.equal(ok.notInTokensButStripped, 0);
    assert.equal(ok.noEhRetained, 0);
    assert.equal(ok.ehRetained, 1);
    assert.equal(ok.zeroLengthBodies, 2);

    // Counterexample 1: Token MVID mismatch must be rejected.
    const badMvid = (inspected.mvid[0] === '0' ? 'f' : '0') + inspected.mvid.slice(1);
    assert.throws(
        () => verifyOfficialAotStrip(strippedValid, {
            assemblyName: 'CliIlFixture.dll',
            tokenText: buildTokenFile(badMvid, [tiny.token, fatNoEh.token]),
            requireNoNonEhRetained: true,
        }),
        /does not match DLL MVID/
    );

    // Counterexample 2: Method listed in compiled tokens but not stripped (inTokensButNotStripped > 0) must be rejected.
    const unstrippedTiny = Buffer.from(original);
    zeroMethodBody(unstrippedTiny, fatNoEh);
    assert.throws(
        () => verifyOfficialAotStrip(unstrippedTiny, {
            assemblyName: 'CliIlFixture.dll',
            tokenText: validTokens,
            requireNoNonEhRetained: true,
        }),
        /in compiled token list that were not stripped/
    );

    // Counterexample 3: Non-EH method omitted from token list and left non-empty (noEhRetained > 0) must be rejected.
    const onlyFatNoEhTokens = buildTokenFile(inspected.mvid, [fatNoEh.token]);
    assert.throws(
        () => verifyOfficialAotStrip(unstrippedTiny, {
            assemblyName: 'CliIlFixture.dll',
            tokenText: onlyFatNoEhTokens,
            requireNoNonEhRetained: true,
        }),
        /retains non-EH executable IL/
    );

    // Counterexample 3b: Stripped method absent from token list (notInTokensButStripped > 0) must be rejected.
    assert.throws(
        () => verifyOfficialAotStrip(strippedValid, {
            assemblyName: 'CliIlFixture.dll',
            tokenText: onlyFatNoEhTokens,
            requireNoNonEhRetained: true,
        }),
        /absent from compiled token list/
    );

    // Counterexample 4a: Spoofing CorILMethod_MoreSects (0x0008) on a Fat method without a real EH section must be rejected.
    const spoofedMoreSects = Buffer.from(original);
    spoofedMoreSects.writeUInt16LE(spoofedMoreSects.readUInt16LE(fatNoEh.bodyOffset) | 0x0008, fatNoEh.bodyOffset);
    assert.throws(
        () => inspect(spoofedMoreSects),
        /without a valid EHTable|Malformed CLI EHTable|Invalid CLI method data section|exceeds PE section bounds|outside file bounds/
    );

    // Counterexample 4b: Truncating/corrupting a real EHTable section size must be rejected.
    const corruptEhSect = Buffer.from(original);
    const ehSectOff = (fatEh.bodyOffset + fatEh.headerSize + fatEh.codeSize + 3) & ~3;
    corruptEhSect[ehSectOff] = 0x01; // Tiny EHTable
    corruptEhSect[ehSectOff + 1] = 7; // Invalid size: (7 - 4) % 12 !== 0
    assert.throws(() => inspect(corruptEhSect), /Malformed CLI EHTable section/);

    // Counterexample 5: Target zero-IL type retaining any executable method (even with valid EH) must be rejected.
    assert.throws(
        () => verifyOfficialAotStrip(strippedValid, {
            assemblyName: 'CliIlFixture.dll',
            tokenText: validTokens,
            requireNoNonEhRetained: true,
            zeroIlTypes: [{ fullTypeName: 'GodotCSX.CliIlFixture.Sample', minMethods: 3 }],
        }),
        /target zero-IL type GodotCSX\.CliIlFixture\.Sample retains executable IL/
    );
});
