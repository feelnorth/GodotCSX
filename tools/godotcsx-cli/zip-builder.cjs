'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

// Pure Node.js standard-library ZIP archive builder (Store + Deflate, zero external dependencies).

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getUTCFullYear());
  const dosDate = ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate();
  const dosTime = (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1);
  return { dosDate, dosTime };
}

function isAlreadyCompressedExt(relPath) {
  const lower = String(relPath).toLowerCase();
  return lower.endsWith('.br') || lower.endsWith('.gz') || lower.endsWith('.zip') ||
         lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg') ||
         lower.endsWith('.webp') || lower.endsWith('.ogg') || lower.endsWith('.mp3');
}

function buildZipBuffer(entries, options = {}) {
  const { dosDate, dosTime } = toDosDateTime(options.date || new Date(Date.UTC(2026, 0, 1, 0, 0, 0)));
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const item of entries) {
    const name = String(item.name).replace(/\\/g, '/').replace(/^\/+/, '');
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data);
    const crc = crc32(rawBuf);

    let method = 0;
    let payload = rawBuf;
    const tryDeflate = item.compress !== false && !isAlreadyCompressedExt(name) && rawBuf.length > 64;
    if (tryDeflate) {
      const deflated = zlib.deflateRawSync(rawBuf, { level: 9 });
      if (deflated.length < rawBuf.length) {
        method = 8;
        payload = deflated;
      }
    }

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4);         // Version needed
    localHeader.writeUInt16LE(0x0800, 6);     // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central dir signature
    centralHeader.writeUInt16LE(20, 4);         // Version made by
    centralHeader.writeUInt16LE(20, 6);         // Version needed
    centralHeader.writeUInt16LE(0x0800, 8);     // UTF-8 flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    localParts.push(localHeader, nameBuf, payload);
    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function zipDirectoryToFile(sourceDir, outZipPath, options = {}) {
  const absSrc = path.resolve(sourceDir);
  const excludeRelPrefixes = (options.excludeRelPrefixes || []).map(p => String(p).replace(/\\/g, '/').replace(/^\/+/, ''));
  const entries = [];

  function walk(dir, prefix) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, ent.name);
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (excludeRelPrefixes.some(ex => rel === ex || rel.startsWith(`${ex}/`))) continue;
      if (ent.isDirectory()) {
        walk(full, rel);
      } else if (ent.isFile()) {
        entries.push({ name: rel, data: fs.readFileSync(full) });
      }
    }
  }
  walk(absSrc, '');

  const zipBuf = buildZipBuffer(entries, options);
  fs.mkdirSync(path.dirname(path.resolve(outZipPath)), { recursive: true });
  fs.writeFileSync(outZipPath, zipBuf);
  return {
    zipPath: path.resolve(outZipPath),
    entryCount: entries.length,
    sizeMB: Number((zipBuf.length / 1048576).toFixed(4)),
  };
}

function listZipEntryNames(zipBuf) {
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= minOffset; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('Invalid ZIP buffer: EOCD not found');
  const count = zipBuf.readUInt16LE(eocdOffset + 10);
  let offset = zipBuf.readUInt32LE(eocdOffset + 16);
  const names = [];
  for (let i = 0; i < count; i++) {
    if (zipBuf.readUInt32LE(offset) !== 0x02014b50) throw new Error('Invalid ZIP CD signature');
    const nameLen = zipBuf.readUInt16LE(offset + 28);
    const extraLen = zipBuf.readUInt16LE(offset + 30);
    const commentLen = zipBuf.readUInt16LE(offset + 32);
    names.push(zipBuf.slice(offset + 46, offset + 46 + nameLen).toString('utf8'));
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

module.exports = {
  crc32,
  buildZipBuffer,
  zipDirectoryToFile,
  listZipEntryNames,
};
