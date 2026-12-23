const fs = require('node:fs');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');

const PCK_MAGIC = 'GDPC';
const PCK_VERSION = 3;
const PCK_FLAG_REL_FILEBASE = 2;
const PCK_HEADER_SIZE = 128; // 40-byte v3 header + 16*4 reserved + padding to 128-byte file base
const PCK_ALIGNMENT = 32;

function alignUp(value, alignment) {
    return (value + alignment - 1) & ~(alignment - 1);
}

// Parse an unencrypted Godot 4.6.2 v3 PCK directory and reject duplicate entries.
function unpackPck(fileOrBytes) {
    const bytes = Buffer.isBuffer(fileOrBytes) ? fileOrBytes : fs.readFileSync(fileOrBytes);
    assert(bytes.length >= 40, 'PCK buffer is smaller than v3 header');
    assert.equal(bytes.toString('ascii', 0, 4), PCK_MAGIC, 'Invalid PCK magic');
    assert.equal(bytes.readUInt32LE(4), PCK_VERSION, 'Unsupported PCK format version');
    const base = Number(bytes.readBigUInt64LE(24));
    let offset = Number(bytes.readBigUInt64LE(32));
    assert(offset >= 40 && offset + 4 <= bytes.length, 'PCK directory offset is outside file bounds');
    const count = bytes.readUInt32LE(offset);
    const files = new Map();
    offset += 4;
    for (let i = 0; i < count; i++) {
        assert(offset + 4 <= bytes.length, 'Truncated PCK entry path length');
        const length = bytes.readUInt32LE(offset);
        offset += 4;
        assert(offset + length + 36 <= bytes.length, 'Truncated PCK directory entry');
        const name = bytes.toString('utf8', offset, offset + length).replace(/\x00+$/, '');
        offset += length;
        const start = base + Number(bytes.readBigUInt64LE(offset));
        const size = Number(bytes.readBigUInt64LE(offset + 8));
        assert(start >= base && start + size <= bytes.length, `PCK entry ${name} exceeds file bounds`);
        const contents = bytes.subarray(start, start + size);
        assert.equal(contents.length, size);
        assert(!files.has(name), 'Duplicate PCK entry ' + name);
        files.set(name, contents);
        offset += 36;
    }
    return files;
}

// Build a valid unencrypted Godot 4.6.2 v3 PCK archive from an ordered Map/entries of path -> Buffer.
function packPckV3(entries, engineVersion = [4, 6, 2]) {
    const list = entries instanceof Map ? [...entries.entries()] : Object.entries(entries);
    const fileRecords = [];
    let relOffset = 0;
    const dataChunks = [];
    for (const [name, raw] of list) {
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        const start = alignUp(relOffset, PCK_ALIGNMENT);
        if (start > relOffset) {
            dataChunks.push(Buffer.alloc(start - relOffset));
        }
        dataChunks.push(buf);
        const md5 = crypto.createHash('md5').update(buf).digest();
        fileRecords.push({ name, relOffset: start, size: buf.length, md5 });
        relOffset = start + buf.length;
    }
    const dirOffset = alignUp(PCK_HEADER_SIZE + relOffset, PCK_ALIGNMENT);
    const preDirPad = dirOffset - (PCK_HEADER_SIZE + relOffset);

    const dirParts = [];
    const countBuf = Buffer.alloc(4);
    countBuf.writeUInt32LE(fileRecords.length, 0);
    dirParts.push(countBuf);
    for (const rec of fileRecords) {
        const nameBytes = Buffer.from(rec.name, 'utf8');
        const paddedLen = Math.max(4, alignUp(nameBytes.length + 1, 4));
        const entryHeader = Buffer.alloc(4 + paddedLen + 36);
        entryHeader.writeUInt32LE(paddedLen, 0);
        nameBytes.copy(entryHeader, 4);
        const metaOff = 4 + paddedLen;
        entryHeader.writeBigUInt64LE(BigInt(rec.relOffset), metaOff);
        entryHeader.writeBigUInt64LE(BigInt(rec.size), metaOff + 8);
        rec.md5.copy(entryHeader, metaOff + 16);
        entryHeader.writeUInt32LE(0, metaOff + 32);
        dirParts.push(entryHeader);
    }

    const header = Buffer.alloc(PCK_HEADER_SIZE);
    header.write(PCK_MAGIC, 0, 'ascii');
    header.writeUInt32LE(PCK_VERSION, 4);
    header.writeUInt32LE(engineVersion[0], 8);
    header.writeUInt32LE(engineVersion[1], 12);
    header.writeUInt32LE(engineVersion[2], 16);
    header.writeUInt32LE(PCK_FLAG_REL_FILEBASE, 20);
    header.writeBigUInt64LE(BigInt(PCK_HEADER_SIZE), 24);
    header.writeBigUInt64LE(BigInt(dirOffset), 32);

    return Buffer.concat([header, ...dataChunks, Buffer.alloc(preDirPad), ...dirParts]);
}

// Shared production & test policy for PCK contents under interpreter/aot/aot-strip.
function assertPckStripPolicy(filesOrPck, variant, expectedHotReloadBytes = null) {
    assert(['interpreter', 'aot', 'aot-strip'].includes(variant), `Unknown variant: ${variant}`);
    const files = filesOrPck instanceof Map ? filesOrPck : unpackPck(filesOrPck);
    const forbiddenSources = [...files.keys()].filter(name => /\.cs$|script-exports\.json$/i.test(name));
    assert.equal(forbiddenSources.length, 0, `PCK must not contain raw C# or export metadata: ${forbiddenSources.join(', ')}`);
    if (variant === 'aot-strip') {
        assert(!files.has('hot-reload/patch.dll'), 'aot-strip PCK must not contain hot-reload/patch.dll');
        const hotReloadEntries = [...files.keys()].filter(name => name.toLowerCase().includes('hot-reload'));
        assert.equal(hotReloadEntries.length, 0, `aot-strip PCK must not contain hot-reload entries: ${hotReloadEntries.join(', ')}`);
    } else {
        assert(files.has('hot-reload/patch.dll'), `${variant} PCK must contain hot-reload/patch.dll`);
        if (expectedHotReloadBytes) {
            assert(files.get('hot-reload/patch.dll').equals(expectedHotReloadBytes), 'PCK hot-reload/patch.dll bytes mismatch');
        }
    }
    return files;
}

module.exports = { unpackPck, packPckV3, assertPckStripPolicy };
