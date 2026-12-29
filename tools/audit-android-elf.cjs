#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { probeAndroidEnvironment } = require('./android-env-probe.cjs');

const BYTES_PER_MB = 1048576;
const toMB = bytes => Number((bytes / BYTES_PER_MB).toFixed(4));

function parseReadobjOutput(text) {
  const is64Bit = /Class:\s*64-bit/i.test(text);
  const isLittleEndian = /DataEncoding:\s*LittleEndian/i.test(text);
  const machineMatch = text.match(/Machine:\s*([A-Za-z0-9_]+)/);
  const machine = machineMatch ? machineMatch[1] : 'UNKNOWN';

  // Parse all PT_LOAD program headers and their Alignment values
  const loadSegments = [];
  const phBlocks = text.split(/ProgramHeader\s*\{/);
  for (let i = 1; i < phBlocks.length; i++) {
    const block = phBlocks[i];
    if (/Type:\s*PT_LOAD\b/.test(block)) {
      const alignMatch = block.match(/Alignment:\s*(0x[0-9a-fA-F]+|\d+)/);
      const alignVal = alignMatch ? Number(alignMatch[1]) : 0;
      loadSegments.push({ alignment: alignVal, aligned16KB: alignVal >= 16384 });
    }
  }

  // Parse NeededLibraries block
  const neededLibs = [];
  const neededMatch = text.match(/NeededLibraries\s*\[([\s\S]*?)\]/);
  if (neededMatch) {
    for (const raw of neededMatch[1].split(/\r?\n/)) {
      const lib = raw.trim();
      if (lib) neededLibs.push(lib);
    }
  }

  return {
    is64Bit,
    isLittleEndian,
    machine,
    loadSegments,
    allLoadSegments16KBAligned: loadSegments.length > 0 && loadSegments.every(s => s.aligned16KB),
    minLoadAlignment: loadSegments.length > 0 ? Math.min(...loadSegments.map(s => s.alignment)) : 0,
    neededLibs,
  };
}

function parseNmSymbols(text) {
  const symbols = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length >= 2) {
      symbols.push({
        type: parts.length >= 3 ? parts[1] : parts[0],
        name: parts[parts.length - 1],
      });
    }
  }
  return symbols;
}

function auditAndroidElf(soPath, options = {}) {
  const resolvedSo = path.resolve(soPath);
  if (!fs.existsSync(resolvedSo)) {
    throw new Error(`Android ELF binary not found: ${resolvedSo}`);
  }

  const env = probeAndroidEnvironment({ ndkRoot: options.ndkRoot, sdkRoot: options.sdkRoot });
  if (!env.ndk || !fs.existsSync(env.ndk.readobj) || !fs.existsSync(env.ndk.nm)) {
    throw new Error('Android NDK llvm-readobj / llvm-nm not found.');
  }

  const expectedArch = options.expectedArch
    || (resolvedSo.includes('.arm64.') ? 'arm64' : (resolvedSo.includes('.x86_64.') ? 'x86_64' : null));
  const expectedMachine = expectedArch === 'arm64' ? 'EM_AARCH64' : (expectedArch === 'x86_64' ? 'EM_X86_64' : null);

  const readobjRes = spawnSync(env.ndk.readobj, ['--file-headers', '--program-headers', '--needed-libs', resolvedSo], {
    encoding: 'utf8',
    timeout: 30000,
  });
  if (readobjRes.status !== 0) {
    throw new Error(`llvm-readobj failed for ${resolvedSo}:\n${readobjRes.stderr}`);
  }
  const elfInfo = parseReadobjOutput(readobjRes.stdout || '');

  const nmDefRes = spawnSync(env.ndk.nm, ['-D', '--defined-only', resolvedSo], {
    encoding: 'utf8',
    timeout: 30000,
  });
  if (nmDefRes.status !== 0) {
    throw new Error(`llvm-nm -D --defined-only failed for ${resolvedSo}:\n${nmDefRes.stderr}`);
  }
  const definedSymbols = parseNmSymbols(nmDefRes.stdout || '');
  const definedNames = new Set(definedSymbols.map(s => s.name));

  const nmUndefRes = spawnSync(env.ndk.nm, ['-D', '--undefined-only', resolvedSo], {
    encoding: 'utf8',
    timeout: 30000,
  });
  if (nmUndefRes.status !== 0) {
    throw new Error(`llvm-nm -D --undefined-only failed for ${resolvedSo}:\n${nmUndefRes.stderr}`);
  }
  const undefinedSymbols = parseNmSymbols(nmUndefRes.stdout || '');

  const hasRuntimeLibraryInit = definedNames.has('godotcsx_runtime_library_init');
  const hasLibraryInitAlias = definedNames.has('godotcsx_library_init');

  const requiredNeeded = ['libmonosgen-2.0.so', 'liblog.so', 'libc.so', 'libm.so', 'libdl.so'];
  const missingNeeded = requiredNeeded.filter(lib => !elfInfo.neededLibs.includes(lib));

  // Verify zero dangling custom unresolved symbols (e.g., godotcsx_* or godot::* or missing Mono symbols)
  const monoSoPath = options.monoSoPath || null;
  let monoExportedSet = null;
  if (monoSoPath && fs.existsSync(monoSoPath)) {
    const monoNm = spawnSync(env.ndk.nm, ['-D', '--defined-only', monoSoPath], { encoding: 'utf8', timeout: 30000 });
    if (monoNm.status === 0) {
      monoExportedSet = new Set(parseNmSymbols(monoNm.stdout || '').map(s => s.name));
    }
  }

  const danglingCustomUndefined = [];
  const unresolvedMonoSymbols = [];
  const monoSymbolsUsed = [];
  for (const sym of undefinedSymbols) {
    const name = sym.name.split('@')[0];
    if (/godotcsx|_ZN5godot/i.test(name)) {
      danglingCustomUndefined.push(sym.name);
    }
    if (name.startsWith('mono_') || name.startsWith('monovm_')) {
      monoSymbolsUsed.push(name);
      if (monoExportedSet && !monoExportedSet.has(name)) {
        unresolvedMonoSymbols.push(name);
      }
    }
  }

  const buf = fs.readFileSync(resolvedSo);
  const machineMatches = expectedMachine ? (elfInfo.machine === expectedMachine) : true;
  const passed =
    elfInfo.is64Bit &&
    elfInfo.isLittleEndian &&
    machineMatches &&
    elfInfo.allLoadSegments16KBAligned &&
    hasRuntimeLibraryInit &&
    hasLibraryInitAlias &&
    missingNeeded.length === 0 &&
    danglingCustomUndefined.length === 0 &&
    unresolvedMonoSymbols.length === 0 &&
    monoSymbolsUsed.length > 0;

  return {
    passed,
    path: resolvedSo,
    fileName: path.basename(resolvedSo),
    expectedArch,
    sizeMB: toMB(buf.length),
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    elf: {
      is64Bit: elfInfo.is64Bit,
      isLittleEndian: elfInfo.isLittleEndian,
      machine: elfInfo.machine,
      machineMatches,
      loadSegmentCount: elfInfo.loadSegments.length,
      minLoadAlignment: elfInfo.minLoadAlignment,
      allLoadSegments16KBAligned: elfInfo.allLoadSegments16KBAligned,
      neededLibs: elfInfo.neededLibs,
      missingNeeded,
    },
    symbols: {
      hasRuntimeLibraryInit,
      hasLibraryInitAlias,
      monoSymbolsUsedCount: monoSymbolsUsed.length,
      monoSymbolsUsed: monoSymbolsUsed.sort(),
      unresolvedMonoSymbols,
      danglingCustomUndefined,
      totalUndefinedCount: undefinedSymbols.length,
    },
    rawReadobj: readobjRes.stdout || '',
  };
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--so' && argv[i + 1]) opts.so = argv[++i];
    else if (a.startsWith('--so=')) opts.so = a.slice('--so='.length);
    else if (a === '--expected-arch' && argv[i + 1]) opts.expectedArch = argv[++i];
    else if (a.startsWith('--expected-arch=')) opts.expectedArch = a.slice('--expected-arch='.length);
    else if (a === '--mono-so' && argv[i + 1]) opts.monoSoPath = argv[++i];
    else if (a.startsWith('--mono-so=')) opts.monoSoPath = a.slice('--mono-so='.length);
    else if (a === '--output' && argv[i + 1]) opts.output = argv[++i];
    else if (a.startsWith('--output=')) opts.output = a.slice('--output='.length);
  }
  return opts;
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  const res = auditAndroidElf(opts.so, opts);
  const summary = { ...res };
  delete summary.rawReadobj;
  if (opts.output) {
    fs.mkdirSync(path.dirname(path.resolve(opts.output)), { recursive: true });
    fs.writeFileSync(path.resolve(opts.output), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  }
  console.log(JSON.stringify(summary, null, 2));
  if (!res.passed) process.exit(1);
}

module.exports = {
  parseReadobjOutput,
  parseNmSymbols,
  auditAndroidElf,
};
