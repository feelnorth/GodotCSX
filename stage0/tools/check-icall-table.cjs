#!/usr/bin/env node
"use strict";
// Checks that a Mono wasm icall-table.h was generated from the exact
// System.Private.CoreLib.dll that will be shipped.
//
// icall-table.h maps MethodDef row numbers to C functions. ILLink trimming
// renumbers rows, so a table from one build used with a CoreLib from another
// makes Mono report "Your mono runtime and class libraries are out of sync"
// and then throw MissingMethodException.
//
// Usage: node check-icall-table.cjs <icall-table.h> <System.Private.CoreLib.dll>
// Exit code 0: every table row is an InternalCall method in that CoreLib.
// Exit code 1: mismatch (do not ship this pair).
// Exit code 2: bad input.

const fs = require("fs");

function readMethodDefs(file) {
  const b = fs.readFileSync(file);
  const pe = b.readUInt32LE(0x3c);
  if (b.readUInt32LE(pe) !== 0x4550) throw new Error(`not a PE file: ${file}`);
  const coff = pe + 4;
  const sectionCount = b.readUInt16LE(coff + 2);
  const optionalSize = b.readUInt16LE(coff + 16);
  const optional = coff + 20;
  const dataDirectories = optional + (b.readUInt16LE(optional) === 0x20b ? 112 : 96);
  const cliRva = b.readUInt32LE(dataDirectories + 14 * 8);
  const sections = [];
  for (let i = 0, s = optional + optionalSize; i < sectionCount; i++, s += 40) {
    sections.push({ va: b.readUInt32LE(s + 12), vs: b.readUInt32LE(s + 8), rs: b.readUInt32LE(s + 16), rp: b.readUInt32LE(s + 20) });
  }
  const toOffset = rva => {
    for (const s of sections) if (rva >= s.va && rva < s.va + Math.max(s.vs, s.rs)) return rva - s.va + s.rp;
    throw new Error(`RVA 0x${rva.toString(16)} is outside every section`);
  };
  const cli = toOffset(cliRva);
  const metadata = toOffset(b.readUInt32LE(cli + 8));
  if (b.readUInt32LE(metadata) !== 0x424a5342) throw new Error("metadata root signature missing");
  let p = metadata + 16 + b.readUInt32LE(metadata + 12) + 2;
  const streamCount = b.readUInt16LE(p);
  p += 2;
  const streams = {};
  for (let i = 0; i < streamCount; i++) {
    const offset = b.readUInt32LE(p);
    const size = b.readUInt32LE(p + 4);
    p += 8;
    let end = p;
    while (b[end]) end++;
    streams[b.toString("latin1", p, end)] = { o: metadata + offset, size };
    p = (end + 4) & ~3;
  }
  const tables = streams["#~"] || streams["#-"];
  const strings = streams["#Strings"].o;
  const heapSizes = b[tables.o + 6];
  const strIdx = heapSizes & 1 ? 4 : 2;
  const guidIdx = heapSizes & 2 ? 4 : 2;
  const blobIdx = heapSizes & 4 ? 4 : 2;
  const valid = b.readBigUInt64LE(tables.o + 8);
  const rows = new Array(64).fill(0);
  let q = tables.o + 24;
  for (let i = 0; i < 64; i++) if ((valid >> BigInt(i)) & 1n) { rows[i] = b.readUInt32LE(q); q += 4; }
  if (heapSizes & 0x40) q += 4;
  const idx = table => (rows[table] < 65536 ? 2 : 4);
  const coded = (list, bits) => (Math.max(...list.map(t => rows[t])) < 1 << (16 - bits) ? 2 : 4);
  const resolutionScope = coded([0x00, 0x1a, 0x23, 0x01], 2);
  const typeDefOrRef = coded([0x02, 0x01, 0x1b], 2);
  // Module, TypeRef, TypeDef, FieldPtr, Field, MethodPtr row sizes.
  const sizes = [
    2 + strIdx + 3 * guidIdx,
    resolutionScope + 2 * strIdx,
    4 + 2 * strIdx + typeDefOrRef + idx(0x04) + idx(0x06),
    idx(0x04),
    2 + strIdx + blobIdx,
    idx(0x06),
  ];
  const typeDefStart = q + rows[0] * sizes[0] + rows[1] * sizes[1];
  let methodDefStart = q;
  for (let i = 0; i < 6; i++) methodDefStart += rows[i] * sizes[i];
  const read = (o, n) => (n === 2 ? b.readUInt16LE(o) : b.readUInt32LE(o));
  const str = i => { let e = strings + i; while (b[e]) e++; return b.toString("utf8", strings + i, e); };
  const types = [];
  for (let r = 0; r < rows[2]; r++) {
    const o = typeDefStart + r * sizes[2];
    const name = str(read(o + 4, strIdx));
    const ns = str(read(o + 4 + strIdx, strIdx));
    types.push({ full: ns ? `${ns}.${name}` : name, methodList: read(o + 4 + 2 * strIdx + typeDefOrRef + idx(0x04), idx(0x06)) });
  }
  const methodDefSize = 4 + 2 + 2 + strIdx + blobIdx + idx(0x08);
  const out = [null];
  let typeIndex = 0;
  for (let r = 1; r <= rows[6]; r++) {
    while (typeIndex + 1 < types.length && types[typeIndex + 1].methodList <= r) typeIndex++;
    const o = methodDefStart + (r - 1) * methodDefSize;
    out.push({ implFlags: b.readUInt16LE(o + 4), name: str(read(o + 8, strIdx)), type: types[typeIndex] ? types[typeIndex].full : "?" });
  }
  return out;
}

function main() {
  const [header, corelib] = process.argv.slice(2);
  if (!header || !corelib) {
    console.error("usage: node check-icall-table.cjs <icall-table.h> <System.Private.CoreLib.dll>");
    process.exit(2);
  }
  const source = fs.readFileSync(header, "utf8");
  const marker = "static void *corlib_icall_funcs [] = {";
  if (!source.includes(marker)) {
    console.error("no corlib_icall_funcs table in the header");
    process.exit(2);
  }
  const block = source.split(marker)[1].split("};")[0];
  const entries = [...block.matchAll(/\/\*\s*\d+:(\d+)\s*\*\/\s*([A-Za-z0-9_]+)/g)].map(m => ({ row: Number(m[1]), fn: m[2] }));
  const defs = readMethodDefs(corelib);
  const bad = [];
  for (const entry of entries) {
    const def = defs[entry.row];
    if (!def || (def.implFlags & 0x1000) === 0) {
      bad.push(`row ${entry.row}: table=${entry.fn} | CoreLib=${def ? `${def.type}::${def.name} (not an internal call)` : "row out of range"}`);
    }
  }
  console.log(`corlib table entries=${entries.length}, CoreLib MethodDef rows=${defs.length - 1}, entries that are not internal calls=${bad.length}`);
  for (const line of bad.slice(0, 5)) console.log(`  ${line}`);
  process.exit(bad.length === 0 && entries.length > 0 ? 0 : 1);
}

main();
