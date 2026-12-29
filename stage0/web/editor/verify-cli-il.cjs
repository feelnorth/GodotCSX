const fs = require('node:fs');
const cp = require('node:child_process');
const assert = require('node:assert/strict');

const MVID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STAGE0_REQUIRED_WRAPPERS = [
    'Initialize',
    'CreatePlayer',
    'ProcessPlayer',
    'OnTimerTimeout',
    'RunHotReload',
    'RunEhBenchmark',
    'CreateScriptInstance',
    'SetScriptProperty',
    'GetScriptProperty',
    'NotifyScriptInstance',
    'FreeScriptInstance',
    'CallScriptInstance',
];

function inspect(bytes) {
    const u16 = offset => bytes.readUInt16LE(offset);
    const u32 = offset => bytes.readUInt32LE(offset);
    const checked = (offset, length, label) => {
        assert(
            Number.isSafeInteger(offset) && Number.isSafeInteger(length) && offset >= 0 && length >= 0 && offset + length <= bytes.length,
            `${label} is outside file bounds`
        );
    };
    checked(0x3c, 4, 'DOS e_lfanew');
    const pe = u32(0x3c);
    checked(pe, 24, 'PE header');
    assert.equal(u32(pe), 0x4550, 'Missing PE signature');
    const sectionsCount = u16(pe + 6);
    const optionalSize = u16(pe + 20);
    const optional = pe + 24;
    checked(optional, optionalSize, 'Optional header');
    const directories = optional + (u16(optional) === 0x20b ? 112 : 96);
    checked(directories + 14 * 8, 8, 'CLI data directory');
    const sectionTable = optional + optionalSize;
    checked(sectionTable, sectionsCount * 40, 'Section table');
    const sections = Array.from({ length: sectionsCount }, (_, index) => {
        const offset = sectionTable + index * 40;
        return { virtualSize: u32(offset + 8), rva: u32(offset + 12), rawSize: u32(offset + 16), raw: u32(offset + 20) };
    });
    const rvaToSectionAndOffset = rva => {
        const section = sections.find(item => rva >= item.rva && rva < item.rva + Math.max(item.virtualSize, item.rawSize));
        assert(section, `Unmapped RVA 0x${rva.toString(16)}`);
        const offset = section.raw + rva - section.rva;
        checked(offset, 1, `RVA 0x${rva.toString(16)}`);
        const sectionEnd = Math.min(bytes.length, section.raw + section.rawSize);
        return { section, offset, sectionEnd };
    };
    const rvaToOffset = rva => rvaToSectionAndOffset(rva).offset;

    const cli = rvaToOffset(u32(directories + 14 * 8));
    checked(cli, 16, 'CLI header');
    const metadata = rvaToOffset(u32(cli + 8));
    checked(metadata, 20, 'Metadata root');
    assert.equal(bytes.toString('ascii', metadata, metadata + 4), 'BSJB', 'Missing CLI metadata');
    const versionLength = u32(metadata + 12);
    let cursor = metadata + 16 + versionLength;
    cursor = (cursor + 3) & ~3;
    checked(cursor, 4, 'Metadata stream header');
    cursor += 2;
    const streamCount = u16(cursor);
    cursor += 2;
    const streams = {};
    for (let index = 0; index < streamCount; index++) {
        checked(cursor, 8, 'Metadata stream descriptor');
        const relativeOffset = u32(cursor), size = u32(cursor + 4);
        cursor += 8;
        let end = cursor;
        while (end < bytes.length && bytes[end] !== 0) end++;
        assert(end < bytes.length, 'Unterminated metadata stream name');
        const name = bytes.toString('ascii', cursor, end);
        cursor = (end + 4) & ~3;
        checked(metadata + relativeOffset, size, `Metadata stream ${name}`);
        streams[name] = { offset: metadata + relativeOffset, size };
    }
    const tables = streams['#~'] || streams['#-'];
    assert(tables, 'Missing CLI metadata tables');
    cursor = tables.offset + 6;
    const heapSizes = bytes[cursor++];
    cursor++;
    const valid = bytes.readBigUInt64LE(cursor);
    cursor += 16;
    const rows = Array(64).fill(0);
    for (let table = 0; table < 64; table++) {
        if ((valid >> BigInt(table)) & 1n) {
            checked(cursor, 4, 'Metadata row count');
            rows[table] = u32(cursor);
            cursor += 4;
        }
    }
    if (heapSizes & 0x40) cursor += 4;
    const tableIndex = table => rows[table] < 0x10000 ? 2 : 4;
    const codedIndex = (items, bits) => Math.max(...items.map(table => rows[table])) < 2 ** (16 - bits) ? 2 : 4;
    const strSize = heapSizes & 1 ? 4 : 2;
    const guidSize = heapSizes & 2 ? 4 : 2;
    const blobSize = heapSizes & 4 ? 4 : 2;
    const readIndex = (offset, size) => size === 2 ? u16(offset) : u32(offset);

    const stringHeap = streams['#Strings'];
    assert(stringHeap, 'Missing #Strings metadata stream');
    const readString = (index, label) => {
        const start = stringHeap.offset + index;
        assert(index >= 0 && start < stringHeap.offset + stringHeap.size, `${label} string index out of bounds`);
        let end = start;
        while (end < stringHeap.offset + stringHeap.size && bytes[end] !== 0) end++;
        assert(end < stringHeap.offset + stringHeap.size, `Unterminated ${label}`);
        return bytes.toString('utf8', start, end);
    };

    checked(cursor, 2 + strSize + 3 * guidSize, 'Module row');
    const mvidIndex = readIndex(cursor + 2 + strSize, guidSize);
    const guidHeap = streams['#GUID'];
    assert(guidHeap && mvidIndex > 0 && mvidIndex * 16 <= guidHeap.size, 'Invalid module MVID index');
    const guidOffset = guidHeap.offset + (mvidIndex - 1) * 16;
    const guidBytes = bytes.subarray(guidOffset, guidOffset + 16);
    const mvid = [
        guidBytes.readUInt32LE(0).toString(16).padStart(8, '0'),
        guidBytes.readUInt16LE(4).toString(16).padStart(4, '0'),
        guidBytes.readUInt16LE(6).toString(16).padStart(4, '0'),
        guidBytes.subarray(8, 10).toString('hex'),
        guidBytes.subarray(10).toString('hex'),
    ].join('-');

    const resolutionScope = codedIndex([0, 26, 35, 1], 2);
    const typeDefOrRef = codedIndex([2, 1, 27], 2);
    const fieldIdxSize = tableIndex(4);
    const methodIdxSize = tableIndex(6);
    const sizes = [
        2 + strSize + 3 * guidSize,                                          // 0x00 Module
        resolutionScope + 2 * strSize,                                       // 0x01 TypeRef
        4 + 2 * strSize + typeDefOrRef + fieldIdxSize + methodIdxSize,       // 0x02 TypeDef
        fieldIdxSize,                                                        // 0x03 FieldPtr
        2 + strSize + blobSize,                                              // 0x04 Field
        methodIdxSize,                                                       // 0x05 MethodPtr
    ];

    const typeDefStart = cursor + rows[0] * sizes[0] + rows[1] * sizes[1];
    const typeDefSize = sizes[2];
    checked(typeDefStart, rows[2] * typeDefSize, 'TypeDef table');
    const typeDefs = [];
    for (let row = 0; row < rows[2]; row++) {
        const offset = typeDefStart + row * typeDefSize;
        const typeName = readString(readIndex(offset + 4, strSize), `TypeDef[${row + 1}].TypeName`);
        const typeNamespace = readString(readIndex(offset + 4 + strSize, strSize), `TypeDef[${row + 1}].TypeNamespace`);
        const methodList = readIndex(offset + 4 + 2 * strSize + typeDefOrRef + fieldIdxSize, methodIdxSize);
        assert(methodList >= 1 && methodList <= rows[6] + 1, `TypeDef[${row + 1}].MethodList (${methodList}) out of bounds`);
        if (typeDefs.length > 0) {
            assert(methodList >= typeDefs[typeDefs.length - 1].methodList, `Non-monotonic TypeDef.MethodList at row ${row + 1}`);
        }
        typeDefs.push({ row: row + 1, typeNamespace, typeName, methodList });
    }
    const methodOwner = new Array(rows[6] + 1).fill(null);
    for (let idx = 0; idx < typeDefs.length; idx++) {
        const td = typeDefs[idx];
        const nextMethodList = idx + 1 < typeDefs.length ? typeDefs[idx + 1].methodList : rows[6] + 1;
        for (let mRow = td.methodList; mRow < nextMethodList; mRow++) {
            methodOwner[mRow] = td;
        }
    }

    let methodStart = cursor;
    for (let table = 0; table < 6; table++) methodStart += rows[table] * sizes[table];
    const methodSize = 8 + strSize + blobSize + tableIndex(8);
    checked(methodStart, rows[6] * methodSize, 'MethodDef table');

    const methods = [];
    for (let row = 0; row < rows[6]; row++) {
        const offset = methodStart + row * methodSize;
        const rva = u32(offset);
        const name = readString(readIndex(offset + 8, strSize), `MethodDef[${row + 1}].Name`);
        const owner = methodOwner[row + 1];
        const typeNamespace = owner ? owner.typeNamespace : '';
        const typeName = owner ? owner.typeName : '';
        const fullTypeName = typeNamespace ? `${typeNamespace}.${typeName}` : typeName;
        const fullName = fullTypeName ? `${fullTypeName}.${name}` : name;
        const token = 0x06000000 + row + 1;

        if (!rva) {
            methods.push({
                token, name, typeNamespace, typeName, fullTypeName, fullName,
                rva: 0, codeSize: 0, header: null, hasEhClauses: false, ehClauseCount: 0,
            });
            continue;
        }

        const { offset: body, sectionEnd } = rvaToSectionAndOffset(rva);
        const first = bytes[body];
        let headerSize, codeSize, format;
        let hasEhClauses = false;
        let ehClauseCount = 0;

        if ((first & 3) === 2) {
            format = 'tiny';
            headerSize = 1;
            codeSize = first >> 2;
            checked(body, headerSize + codeSize, `Method body token 0x${token.toString(16)} ${fullName}`);
        } else if ((first & 3) === 3) {
            checked(body, 12, `Fat method header ${fullName}`);
            format = 'fat';
            const flagsAndSize = u16(body);
            const headerFlags = flagsAndSize & 0x0fff;
            headerSize = (flagsAndSize >> 12) * 4;
            assert(headerSize >= 12, `Invalid fat header size for ${fullName}`);
            codeSize = u32(body + 4);
            checked(body, headerSize + codeSize, `Method body token 0x${token.toString(16)} ${fullName}`);

            // ECMA-335 II.25.4.5: CorILMethod_MoreSects (0x0008) requires a valid 4-byte-aligned trailing section chain.
            if ((headerFlags & 0x0008) !== 0) {
                let sectOffset = (body + headerSize + codeSize + 3) & ~3;
                let sectCount = 0;
                while (true) {
                    sectCount++;
                    assert(sectCount <= 64, `Too many CLI method data sections for ${fullName}`);
                    checked(sectOffset, 4, `CLI method data section header for ${fullName}`);
                    assert(sectOffset + 4 <= sectionEnd, `CLI method data section header exceeds PE section bounds for ${fullName}`);
                    const kind = bytes[sectOffset];
                    const sectType = kind & 0x3f;
                    const isFatSect = (kind & 0x40) !== 0;
                    const hasMoreSects = (kind & 0x80) !== 0;
                    const dataSize = isFatSect
                        ? (bytes[sectOffset + 1] | (bytes[sectOffset + 2] << 8) | (bytes[sectOffset + 3] << 16))
                        : bytes[sectOffset + 1];
                    assert(dataSize >= 4, `Invalid CLI method data section size (${dataSize}) for ${fullName}`);
                    checked(sectOffset, dataSize, `CLI method data section for ${fullName}`);
                    assert(sectOffset + dataSize <= sectionEnd, `CLI method data section exceeds PE section bounds for ${fullName}`);
                    if (sectType === 0x01) {
                        const clauseSize = isFatSect ? 24 : 12;
                        const payloadSize = dataSize - 4;
                        assert(
                            payloadSize >= clauseSize && payloadSize % clauseSize === 0,
                            `Malformed CLI EHTable section (dataSize=${dataSize}, fat=${isFatSect}) for ${fullName}`
                        );
                        ehClauseCount += payloadSize / clauseSize;
                        hasEhClauses = true;
                    }
                    if (!hasMoreSects) break;
                    sectOffset = (sectOffset + dataSize + 3) & ~3;
                }
                assert(
                    hasEhClauses && ehClauseCount > 0,
                    `Method ${fullName} (0x${token.toString(16)}) sets CorILMethod_MoreSects (0x0008) without a valid EHTable section`
                );
            }
        } else {
            throw new Error(`Invalid CLI method header for token 0x${token.toString(16)} ${fullName}: 0x${first.toString(16)}`);
        }

        methods.push({
            token, name, typeNamespace, typeName, fullTypeName, fullName,
            rva, bodyOffset: body, headerSize, codeSize, header: format, hasEhClauses, ehClauseCount,
        });
    }

    const nonEmpty = methods.filter(method => method.codeSize > 0);
    return {
        mvid,
        typeCount: typeDefs.length,
        methodCount: methods.length,
        methodsWithRva: methods.filter(method => method.rva).length,
        zeroLengthBodies: methods.filter(method => method.rva && method.codeSize === 0).length,
        executableMethods: nonEmpty.length,
        methods: nonEmpty,
        allMethods: methods,
    };
}

function verify(bytes) {
    const result = inspect(bytes);
    assert.equal(
        result.executableMethods,
        0,
        `Assembly retains executable CLI method bodies: ${result.methods.map(method => `0x${method.token.toString(16)} ${method.name}=${method.codeSize}`).join(', ')}`
    );
    return {
        mvid: result.mvid,
        methodCount: result.methodCount,
        methodsWithRva: result.methodsWithRva,
        zeroLengthBodies: result.zeroLengthBodies,
        executableMethods: 0,
    };
}

function parseCompiledMethodTokens(tokenText, label = 'compiled_methods.txt') {
    const lines = String(tokenText).replace(/^\uFEFF/, '').trim().split(/\r?\n/);
    assert(lines.length >= 2, `${label} must contain at least assembly path and MVID header lines`);
    const assemblyPath = lines[0].trim();
    const mvid = lines[1].trim();
    assert(assemblyPath.length > 0, `${label} header line 1 (assembly path) is empty`);
    assert(MVID_RE.test(mvid), `${label} header line 2 is not a valid MVID GUID: ${mvid}`);
    const tokens = new Set();
    for (let i = 2; i < lines.length; i++) {
        const raw = lines[i].trim();
        if (!raw) continue;
        assert(/^[0-9a-f]+$/i.test(raw), `${label} line ${i + 1} is not a valid hex MethodDef token: ${raw}`);
        const token = parseInt(raw, 16);
        assert((token >>> 24) === 0x06, `${label} line ${i + 1} is not a MethodDef (0x06xxxxxx) token: 0x${token.toString(16)}`);
        tokens.add(token);
    }
    return { assemblyPath, mvid, tokens, totalLines: lines.length };
}

function verifyOfficialAotStrip(bytes, options = {}) {
    const {
        assemblyName = 'assembly.dll',
        tokenText = null,
        requireNoNonEhRetained = false,
        zeroIlTypes = [],
    } = options;
    const inspected = inspect(bytes);

    if (inspected.methodsWithRva === 0) {
        assert.equal(inspected.executableMethods, 0, `${assemblyName} has no RVA methods yet reports executable IL`);
        if (tokenText !== null) {
            const parsed = parseCompiledMethodTokens(tokenText, `${assemblyName} tokens`);
            assert.equal(parsed.mvid.toLowerCase(), inspected.mvid.toLowerCase(), `${assemblyName} token MVID mismatch`);
            assert.equal(parsed.tokens.size, 0, `${assemblyName} has no RVA methods but non-empty token list`);
        }
        return {
            name: assemblyName,
            mvid: inspected.mvid,
            methodCount: inspected.methodCount,
            methodsWithRva: 0,
            zeroLengthBodies: 0,
            executableMethods: 0,
            tokenCount: 0,
            inTokensButNotStripped: 0,
            notInTokensButStripped: 0,
            sharedRvaRetained: 0,
            ehRetained: 0,
            noEhRetained: 0,
            zeroIlTypes: [],
            retainedMethods: [],
        };
    }

    assert(tokenText !== null && tokenText !== undefined, `Missing compiled method token file for ${assemblyName}`);
    const parsedTokens = parseCompiledMethodTokens(tokenText, `${assemblyName} tokens`);
    assert.equal(
        parsedTokens.mvid.toLowerCase(),
        inspected.mvid.toLowerCase(),
        `${assemblyName} token MVID (${parsedTokens.mvid}) does not match DLL MVID (${inspected.mvid})`
    );

    const knownTokens = new Set(inspected.allMethods.map(m => m.token));
    for (const tok of parsedTokens.tokens) {
        assert(knownTokens.has(tok), `${assemblyName} token file lists unknown MethodDef token 0x${tok.toString(16)}`);
    }

    // Mirror official ILStrip.cs ComputeMethodBodyUsage() RVA reference counting.
    const rvaUses = new Map();
    for (const method of inspected.allMethods) {
        if (method.rva) rvaUses.set(method.rva, (rvaUses.get(method.rva) || 0) + 1);
    }
    for (const method of inspected.allMethods) {
        if (method.rva && parsedTokens.tokens.has(method.token)) {
            rvaUses.set(method.rva, rvaUses.get(method.rva) - 1);
        }
    }
    for (const [rva, uses] of rvaUses.entries()) {
        assert(uses >= 0, `${assemblyName} negative ILStrip RVA usage count (${uses}) at RVA 0x${rva.toString(16)}`);
    }

    const inTokensButNotStripped = inspected.allMethods.filter(m => m.rva > 0 && rvaUses.get(m.rva) === 0 && m.codeSize > 0);
    const notInTokensButStripped = inspected.allMethods.filter(m => m.rva > 0 && rvaUses.get(m.rva) > 0 && m.codeSize === 0);
    const sharedRvaRetained = inspected.methods.filter(m => parsedTokens.tokens.has(m.token) && rvaUses.get(m.rva) > 0);

    assert.equal(
        inTokensButNotStripped.length,
        0,
        `${assemblyName} has methods in compiled token list that were not stripped: ${inTokensButNotStripped.map(m => `0x${m.token.toString(16)} ${m.fullName}=${m.codeSize}`).join(', ')}`
    );
    assert.equal(
        notInTokensButStripped.length,
        0,
        `${assemblyName} has stripped zero-length methods that are absent from compiled token list: ${notInTokensButStripped.map(m => `0x${m.token.toString(16)} ${m.fullName}`).join(', ')}`
    );

    const ehRetained = inspected.methods.filter(m => m.hasEhClauses);
    const noEhRetained = inspected.methods.filter(m => !m.hasEhClauses);
    if (requireNoNonEhRetained) {
        assert.equal(
            sharedRvaRetained.length,
            0,
            `${assemblyName} unexpectedly retained ${sharedRvaRetained.length} shared-RVA token methods`
        );
        assert.equal(
            noEhRetained.length,
            0,
            `${assemblyName} retains non-EH executable IL methods: ${noEhRetained.map(m => `0x${m.token.toString(16)} ${m.fullName}=${m.codeSize}`).join(', ')}`
        );
        assert.equal(ehRetained.length, inspected.executableMethods);
    }

    const zeroIlTypeReports = [];
    for (const spec of zeroIlTypes) {
        const typeMethods = inspected.allMethods.filter(m => m.rva > 0 && m.fullTypeName === spec.fullTypeName);
        const minMethods = spec.minMethods ?? 1;
        assert(
            typeMethods.length >= minMethods,
            `${assemblyName} expected at least ${minMethods} RVA methods in ${spec.fullTypeName}, found ${typeMethods.length}`
        );
        for (const reqName of spec.requiredMethods || []) {
            assert(
                typeMethods.some(m => m.name === reqName),
                `${assemblyName} missing expected method ${spec.fullTypeName}.${reqName}`
            );
        }
        const nonZero = typeMethods.filter(m => m.codeSize > 0);
        assert.equal(
            nonZero.length,
            0,
            `${assemblyName} target zero-IL type ${spec.fullTypeName} retains executable IL: ${nonZero.map(m => `${m.name}=${m.codeSize}`).join(', ')}`
        );
        zeroIlTypeReports.push({
            fullTypeName: spec.fullTypeName,
            methodCount: typeMethods.length,
            zeroLengthCount: typeMethods.length,
            executableCount: 0,
            methods: typeMethods.map(m => m.name),
        });
    }

    return {
        name: assemblyName,
        mvid: inspected.mvid,
        methodCount: inspected.methodCount,
        methodsWithRva: inspected.methodsWithRva,
        zeroLengthBodies: inspected.zeroLengthBodies,
        executableMethods: inspected.executableMethods,
        tokenCount: parsedTokens.tokens.size,
        inTokensButNotStripped: 0,
        notInTokensButStripped: 0,
        sharedRvaRetained: sharedRvaRetained.length,
        ehRetained: ehRetained.length,
        noEhRetained: noEhRetained.length,
        zeroIlTypes: zeroIlTypeReports,
        retainedMethods: inspected.methods.map(m => ({
            token: '0x' + m.token.toString(16).padStart(8, '0'),
            fullName: m.fullName,
            typeNamespace: m.typeNamespace,
            typeName: m.typeName,
            name: m.name,
            codeSize: m.codeSize,
            hasEhClauses: m.hasEhClauses,
            ehClauseCount: m.ehClauseCount,
        })),
    };
}

function mangleAotIdent(value) {
    return String(value).replace(/</g, '_').replace(/>/g, '').replace(/[^A-Za-z0-9_]/g, '_');
}

function verifyAotObjectSymbols(objectPath, retainedMethods, llvmNmPath, assemblyPrefix = 'GodotCSX_Stage0_Managed', options = {}) {
    assert(fs.existsSync(objectPath), `AOT object file missing: ${objectPath}`);
    assert(fs.existsSync(llvmNmPath), `llvm-nm executable missing: ${llvmNmPath}`);
    const wrapperClassPrefix = options.wrapperClassPrefix || 'Stage0Exports';
    const requiredWrappers = options.requiredWrappers || STAGE0_REQUIRED_WRAPPERS;
    const forbiddenSubstrings = options.forbiddenSubstrings || [];
    const res = cp.spawnSync(llvmNmPath, ['--defined-only', objectPath], {
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
    });
    assert.equal(res.status, 0, `llvm-nm failed for ${objectPath}: ${res.stderr}`);

    const allDefined = new Set();
    const textDefined = [];
    for (const line of (res.stdout || '').split(/\r?\n/)) {
        const match = line.trim().match(/^[0-9a-f]+\s+([A-Za-z])\s+(.+)$/);
        if (!match) continue;
        const [, symType, symName] = match;
        allDefined.add(symName);
        if (symType === 't' || symType === 'T') textDefined.push(symName);
    }

    const moduleSymbol = `mono_aot_module_${assemblyPrefix}_info`;
    assert(allDefined.has(moduleSymbol), `AOT object missing module info symbol: ${moduleSymbol}`);

    for (const forbidden of forbiddenSubstrings) {
        const hit = textDefined.find(sym => sym.includes(forbidden));
        assert(!hit, `AOT object contains forbidden symbol matching '${forbidden}': ${hit}`);
    }

    const missingWrappers = [];
    for (const entry of requiredWrappers) {
        const prefix = `${assemblyPrefix}_wrapper_native_to_managed_${wrapperClassPrefix}_${entry}`;
        const found = textDefined.some(sym => sym === prefix || sym.startsWith(`${prefix}_`));
        if (!found) missingWrappers.push(entry);
    }
    assert.equal(
        missingWrappers.length,
        0,
        `AOT object missing native-to-managed ${wrapperClassPrefix} wrappers: ${missingWrappers.join(', ')}`
    );

    const missingRetained = [];
    const matchedRetained = [];
    for (const method of retainedMethods) {
        const mangledType = mangleAotIdent(method.typeName);
        const mangledName = mangleAotIdent(method.name.replace(/^\./, '_'));
        let match;
        if (method.typeNamespace) {
            const mangledNs = mangleAotIdent(method.typeNamespace);
            const exact = `${assemblyPrefix}_${mangledNs}_${mangledType}_${mangledName}`;
            match = textDefined.find(sym => sym === exact || sym.startsWith(`${exact}_`));
        } else {
            const suffix = `_${mangledType}_${mangledName}`;
            match = textDefined.find(
                sym => sym.startsWith(`${assemblyPrefix}_`) && (sym.endsWith(suffix) || sym.includes(`${suffix}_`))
            );
        }
        if (!match) missingRetained.push(`${method.token} ${method.fullName}`);
        else matchedRetained.push({ token: method.token, fullName: method.fullName, symbol: match });
    }
    assert.equal(
        missingRetained.length,
        0,
        `AOT object missing compiled function symbols for retained EH methods: ${missingRetained.join(', ')}`
    );

    return {
        objectPath,
        moduleSymbol,
        stage0WrapperCount: STAGE0_REQUIRED_WRAPPERS.length,
        retainedMethodCount: retainedMethods.length,
        matchedRetainedCount: matchedRetained.length,
        coveragePercent: retainedMethods.length === 0 ? 100 : Math.round((matchedRetained.length / retainedMethods.length) * 100),
    };
}

if (require.main === module) {
    const file = process.argv[2];
    console.log(JSON.stringify({ file, ...verify(fs.readFileSync(file)) }, null, 2));
}

module.exports = {
    inspect,
    verify,
    parseCompiledMethodTokens,
    verifyOfficialAotStrip,
    verifyAotObjectSymbols,
};
