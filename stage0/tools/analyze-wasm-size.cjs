'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const BYTES_PER_MB = 1048576;
const toMB = (bytes, decimals = 3) => Number((bytes / BYTES_PER_MB).toFixed(decimals));
const round2 = value => Number(value.toFixed(2));

const WASM_SECTION_NAMES = {
  0: 'CUSTOM',
  1: 'TYPE',
  2: 'IMPORT',
  3: 'FUNCTION',
  4: 'TABLE',
  5: 'MEMORY',
  6: 'GLOBAL',
  7: 'EXPORT',
  8: 'START',
  9: 'ELEM',
  10: 'CODE',
  11: 'DATA',
  12: 'DATACOUNT',
  13: 'TAG',
};

function readVarUint32(buf, offset) {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++];
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result >>> 0, next: pos };
    shift += 7;
    if (shift > 35) throw new Error('Invalid LEB128 varuint32 in WASM binary');
  }
  throw new Error('Unexpected EOF reading LEB128 varuint32');
}

function parseWasmSections(wasmBytes) {
  if (wasmBytes.length < 8 || wasmBytes.readUInt32LE(0) !== 0x6d736100) {
    throw new Error('Invalid WASM magic header');
  }
  const sections = [];
  let pos = 8;
  while (pos < wasmBytes.length) {
    const start = pos;
    const id = wasmBytes[pos++];
    const lenInfo = readVarUint32(wasmBytes, pos);
    const payloadStart = lenInfo.next;
    const payloadEnd = payloadStart + lenInfo.value;
    if (payloadEnd > wasmBytes.length) {
      throw new Error(`Truncated WASM section id=${id}`);
    }
    let name = WASM_SECTION_NAMES[id] || `SECTION_${id}`;
    if (id === 0) {
      const nameLen = readVarUint32(wasmBytes, payloadStart);
      const customName = wasmBytes.subarray(nameLen.next, nameLen.next + nameLen.value).toString('utf8');
      name = `CUSTOM(${customName})`;
    }
    sections.push({
      id,
      name,
      headerBytes: payloadStart - start,
      payloadBytes: lenInfo.value,
      totalBytes: payloadEnd - start,
      payload: wasmBytes.subarray(payloadStart, payloadEnd),
    });
    pos = payloadEnd;
  }
  return sections;
}

function brotliCompressSize(buffer, quality = 11) {
  return zlib.brotliCompressSync(buffer, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality },
  }).length;
}

function parseWasmLdMap(mapText) {
  const lines = mapText.split(/\r?\n/);
  if (lines.length === 0 || !lines[0].includes('Out') || !lines[0].includes('In')) {
    throw new Error('Unrecognized wasm-ld map header');
  }
  const header = lines[0];
  const outCol = header.indexOf('Out');
  const inCol = header.indexOf('In');
  const symCol = header.indexOf('Symbol');

  let section = null;
  let dataSubSection = null;
  const sectionTotals = {};
  const byArchive = new Map();
  const byObject = new Map();
  let sumCode = 0;
  let sumData = 0;
  let bssBytes = 0;

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.length <= outCol) continue;

    // Parse first 3 columns (Addr, Off, Size) dynamically so wide hex numbers never corrupt indentation checks.
    const match = line.match(/^\s*([0-9a-f]+|-)\s+([0-9a-f]+)\s+([0-9a-f]+)(\s+)(.+)$/);
    if (!match) continue;
    const addr = match[1];
    const size = parseInt(match[3], 16);
    const spacesAfterSize = match[4].length;
    const rest = match[5];
    if (Number.isNaN(size)) continue;

    // Column hierarchy in wasm-ld --Map:
    //   1 space  after Size -> Out (top-level section like CODE / DATA, or data segment like .rodata / .data / .bss)
    //   9 spaces after Size -> In  (input object/archive section or function)
    //  17 spaces after Size -> Symbol (individual symbol inside the input item)
    if (spacesAfterSize <= 2) {
      if (addr === '-' && (/^[A-Z0-9_]+$/.test(rest) || rest.startsWith('CUSTOM('))) {
        section = rest;
        dataSubSection = null;
        sectionTotals[section] = size;
      } else if (section === 'DATA' && rest.startsWith('.')) {
        dataSubSection = rest;
        if (rest === '.bss') bssBytes += size;
      }
      continue;
    }

    if (spacesAfterSize >= 13) {
      // Symbol line — already accounted for by its parent Input line.
      continue;
    }

    // Input contribution line (typically 9 spaces after Size).
    if (section !== 'CODE' && section !== 'DATA') continue;
    if (section === 'DATA' && dataSubSection === '.bss') continue;

    const splitIdx = rest.lastIndexOf(':(');
    const filePart = (splitIdx >= 0 ? rest.slice(0, splitIdx) : rest)
      .replace(/\\/g, '/')
      .replace(/\/+/g, '/');

    let archive = filePart;
    let member = '';
    const paren = filePart.indexOf('(');
    if (paren >= 0) {
      archive = filePart.slice(0, paren);
      member = filePart.slice(paren + 1, filePart.endsWith(')') ? -1 : undefined);
    }
    // Strip ThinLTO temporary prefix like "<out>.wasm.lto." so names match real source archives/objects.
    archive = archive.replace(/[^/]+\.wasm\.lto\./g, '');
    member = member
      .replace(/\s+at\s+\d+\)?(\.o)?$/g, '')
      .replace(/\.web\.template_release\.wasm32\.nothreads\.o$/g, '.o');

    const prev = byArchive.get(archive) || { archive, codeBytes: 0, dataBytes: 0, entries: 0 };
    if (section === 'CODE') {
      prev.codeBytes += size;
      sumCode += size;
    } else {
      prev.dataBytes += size;
      sumData += size;
    }
    prev.entries++;
    byArchive.set(archive, prev);

    const baseArch = path.basename(archive)
      .replace(/\.web\.template_release\.wasm32\.nothreads\.a$/, '.a')
      .replace(/\.web\.template_release\.wasm32\.nothreads\.o$/, '.o');
    const objKey = member ? `${baseArch}(${member})` : baseArch;
    const prevObj = byObject.get(objKey) || { key: objKey, archive, member, codeBytes: 0, dataBytes: 0, entries: 0 };
    if (section === 'CODE') prevObj.codeBytes += size;
    else prevObj.dataBytes += size;
    prevObj.entries++;
    byObject.set(objKey, prevObj);
  }

  return {
    outCol,
    inCol,
    symCol,
    sectionTotals,
    sumCode,
    sumData,
    bssBytes,
    byArchive,
    byObject,
  };
}

function classifyArchive(archivePath) {
  const norm = archivePath.replace(/\\/g, '/');
  const base = path.basename(norm);

  if (norm === '<internal>') {
    return {
      category: 'unattributed_internal_rodata',
      group: 'Unattributed (<internal> merged string/rodata pool)',
      itemName: '<internal>:(.rodata)',
      attributed: false,
    };
  }
  if (base.endsWith('.dll.o')) {
    const asmName = base.replace(/\.o$/, '');
    return {
      category: 'aot_assemblies',
      group: 'Managed AOT Assemblies (.dll.o)',
      itemName: asmName,
      attributed: true,
    };
  }
  if (norm.includes('/bin/obj/core/') || norm.startsWith('bin/obj/core/')) {
    return { category: 'godot_core', group: 'Godot Core (libcore)', itemName: 'godot:core', attributed: true };
  }
  if (norm.includes('/bin/obj/scene/') || norm.startsWith('bin/obj/scene/')) {
    return { category: 'godot_scene', group: 'Godot Scene (libscene)', itemName: 'godot:scene', attributed: true };
  }
  if (norm.includes('/bin/obj/servers/') || norm.startsWith('bin/obj/servers/')) {
    return { category: 'godot_servers', group: 'Godot Servers (libservers)', itemName: 'godot:servers', attributed: true };
  }
  if (norm.includes('/bin/obj/drivers/') || norm.startsWith('bin/obj/drivers/')) {
    return { category: 'godot_drivers', group: 'Godot Drivers (libdrivers)', itemName: 'godot:drivers', attributed: true };
  }
  if (norm.includes('/bin/obj/main/') || norm.startsWith('bin/obj/main/')) {
    return { category: 'godot_main', group: 'Godot Main (libmain)', itemName: 'godot:main', attributed: true };
  }
  if (norm.includes('/bin/obj/platform/') || norm.startsWith('bin/obj/platform/')) {
    const unit = base.replace(/\.web\.template_release\.wasm32\.nothreads\.(a|o)$/, '.$1');
    return { category: 'godot_platform', group: 'Godot Platform Web', itemName: `godot:platform/${unit}`, attributed: true };
  }
  if (norm.includes('/bin/obj/modules/') || norm.startsWith('bin/obj/modules/')) {
    const clean = base.replace(/\.web\.template_release\.wasm32\.nothreads\.a$/, '');
    const modName = clean
      .replace(/^libmodule_/, '')
      .replace(/^lib/, '')
      .replace(/_builtin$/, ' (builtin)');
    return {
      category: `godot_module:${modName}`,
      group: `Godot Module: ${modName}`,
      itemName: `godot:module/${modName}`,
      moduleName: modName,
      attributed: true,
    };
  }
  if (norm.includes('Microsoft.NETCore.App.Runtime.Mono.browser-wasm') || norm.includes('/runtimes/browser-wasm/native/')) {
    return {
      category: 'mono_runtime',
      group: 'Mono Native Runtime & Components',
      itemName: `mono:${base}`,
      attributed: true,
    };
  }
  if (norm.includes('emcache') || norm.includes('sysroot/lib/wasm32-emscripten') || norm.includes('emsdk')) {
    return {
      category: 'emscripten_runtime',
      group: 'Emscripten C/C++ Sysroot & Runtime',
      itemName: `emscripten:${base}`,
      attributed: true,
    };
  }
  return {
    category: 'other_unclassified',
    group: 'Unclassified External Input',
    itemName: base,
    attributed: false,
  };
}

function analyzeWasmSize({ mapPath, wasmPath, wasmBrPath = null }) {
  const mapText = fs.readFileSync(mapPath, 'utf8');
  const wasmBytes = fs.readFileSync(wasmPath);
  const wasmBrBytes = wasmBrPath && fs.existsSync(wasmBrPath)
    ? fs.readFileSync(wasmBrPath)
    : zlib.brotliCompressSync(wasmBytes, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } });

  const sections = parseWasmSections(wasmBytes);
  const map = parseWasmLdMap(mapText);

  const codeSec = sections.find(s => s.name === 'CODE');
  const dataSec = sections.find(s => s.name === 'DATA');
  if (!codeSec || !dataSec) {
    throw new Error('WASM binary missing CODE or DATA section');
  }

  const finalTotalBytes = wasmBytes.length;
  const finalBrotliBytes = wasmBrBytes.length;
  const finalCodeBytes = codeSec.payloadBytes;
  const finalDataBytes = dataSec.payloadBytes;
  const otherSectionsBytes = finalTotalBytes - finalCodeBytes - finalDataBytes;

  // Measure independent Brotli compressibility of CODE, DATA, and non-CODE/DATA sections,
  // then normalize slightly so sum of estimated Brotli bytes equals exact finalBrotliBytes.
  const codeIndependentBr = brotliCompressSize(codeSec.payload);
  const dataIndependentBr = brotliCompressSize(dataSec.payload);
  const otherIndependentBr = Math.max(1, Math.round(otherSectionsBytes * (finalBrotliBytes / finalTotalBytes)));
  const independentBrSum = codeIndependentBr + dataIndependentBr + otherIndependentBr;
  const brNormFactor = finalBrotliBytes / independentBrSum;

  const codeBrShareBytes = codeIndependentBr * brNormFactor;
  const dataBrShareBytes = dataIndependentBr * brNormFactor;
  const otherBrShareBytes = otherIndependentBr * brNormFactor;

  const codeScale = map.sumCode > 0 ? finalCodeBytes / map.sumCode : 1;
  const dataScale = map.sumData > 0 ? finalDataBytes / map.sumData : 1;
  const codeBrPerFinalByte = finalCodeBytes > 0 ? codeBrShareBytes / finalCodeBytes : 0;
  const dataBrPerFinalByte = finalDataBytes > 0 ? dataBrShareBytes / finalDataBytes : 0;

  const scaleAndEstimate = (preCode, preData) => {
    const scaledCode = preCode * codeScale;
    const scaledData = preData * dataScale;
    const scaledTotal = scaledCode + scaledData;
    const estBr = scaledCode * codeBrPerFinalByte + scaledData * dataBrPerFinalByte;
    return {
      preOptCodeBytes: preCode,
      preOptDataBytes: preData,
      preOptTotalBytes: preCode + preData,
      rawBytes: Math.round(scaledTotal),
      rawMB: toMB(scaledTotal),
      codeRawMB: toMB(scaledCode),
      dataRawMB: toMB(scaledData),
      brotliEstimatedBytes: Math.round(estBr),
      brotliEstimatedMB: toMB(estBr),
      sharePct: round2((scaledTotal / finalTotalBytes) * 100),
      brotliSharePct: round2((estBr / finalBrotliBytes) * 100),
    };
  };

  // Group into categories and item-level entries.
  const categoryMap = new Map();
  const itemMap = new Map();
  let attributedRawScaled = 0;
  let unattributedRawScaled = otherSectionsBytes;

  for (const entry of map.byArchive.values()) {
    const cls = classifyArchive(entry.archive);
    const scaledCode = entry.codeBytes * codeScale;
    const scaledData = entry.dataBytes * dataScale;
    const scaledTotal = scaledCode + scaledData;
    if (cls.attributed) attributedRawScaled += scaledTotal;
    else unattributedRawScaled += scaledTotal;

    const cat = categoryMap.get(cls.category) || {
      id: cls.category,
      group: cls.group,
      attributed: cls.attributed,
      preCode: 0,
      preData: 0,
      items: new Map(),
    };
    cat.preCode += entry.codeBytes;
    cat.preData += entry.dataBytes;
    const sub = cat.items.get(cls.itemName) || { name: cls.itemName, preCode: 0, preData: 0 };
    sub.preCode += entry.codeBytes;
    sub.preData += entry.dataBytes;
    cat.items.set(cls.itemName, sub);
    categoryMap.set(cls.category, cat);

    const item = itemMap.get(cls.itemName) || {
      name: cls.itemName,
      category: cls.category,
      group: cls.group,
      attributed: cls.attributed,
      preCode: 0,
      preData: 0,
    };
    item.preCode += entry.codeBytes;
    item.preData += entry.dataBytes;
    itemMap.set(cls.itemName, item);
  }

  // Add WASM structural sections as an explicit unattributed bucket so totals sum to 100.0%.
  const categories = [];
  for (const cat of categoryMap.values()) {
    const stats = scaleAndEstimate(cat.preCode, cat.preData);
    const subItems = [...cat.items.values()]
      .map(s => ({ name: s.name, ...scaleAndEstimate(s.preCode, s.preData) }))
      .sort((a, b) => b.rawBytes - a.rawBytes);
    categories.push({
      id: cat.id,
      group: cat.group,
      attributed: cat.attributed,
      ...stats,
      subItems,
    });
  }
  categories.push({
    id: 'unattributed_wasm_structure',
    group: 'Unattributed (WASM TYPE/IMPORT/FUNCTION/ELEM/EXPORT headers)',
    attributed: false,
    preOptCodeBytes: 0,
    preOptDataBytes: 0,
    preOptTotalBytes: otherSectionsBytes,
    rawBytes: otherSectionsBytes,
    rawMB: toMB(otherSectionsBytes),
    codeRawMB: 0,
    dataRawMB: 0,
    brotliEstimatedBytes: Math.round(otherBrShareBytes),
    brotliEstimatedMB: toMB(otherBrShareBytes),
    sharePct: round2((otherSectionsBytes / finalTotalBytes) * 100),
    brotliSharePct: round2((otherBrShareBytes / finalBrotliBytes) * 100),
    subItems: sections
      .filter(s => s.name !== 'CODE' && s.name !== 'DATA')
      .map(s => ({
        name: `wasm:${s.name}`,
        rawBytes: s.totalBytes,
        rawMB: toMB(s.totalBytes),
        sharePct: round2((s.totalBytes / finalTotalBytes) * 100),
      })),
  });
  categories.sort((a, b) => b.rawBytes - a.rawBytes);

  // Coarse summary rollup (Godot engine / Godot modules / Mono runtime / AOT assemblies / Emscripten / Unattributed).
  const rollupDefs = [
    { id: 'godot_engine_core', label: 'Godot Engine Core (scene + core + servers + drivers + main + platform)', match: c => ['godot_scene', 'godot_core', 'godot_servers', 'godot_drivers', 'godot_main', 'godot_platform'].includes(c.id) },
    { id: 'godot_modules', label: 'Godot Modules (all linked modules)', match: c => c.id.startsWith('godot_module:') },
    { id: 'aot_assemblies', label: 'Managed AOT Assemblies (.dll.o)', match: c => c.id === 'aot_assemblies' },
    { id: 'mono_runtime', label: 'Mono Native Runtime & Components', match: c => c.id === 'mono_runtime' },
    { id: 'emscripten_runtime', label: 'Emscripten C/C++ Sysroot & Runtime', match: c => c.id === 'emscripten_runtime' },
    { id: 'unattributed', label: 'Unattributed (<internal> merged strings + WASM headers)', match: c => !c.attributed },
  ];
  const rollup = rollupDefs.map(def => {
    const matched = categories.filter(def.match);
    const rawBytes = matched.reduce((s, c) => s + c.rawBytes, 0);
    const brBytes = matched.reduce((s, c) => s + c.brotliEstimatedBytes, 0);
    return {
      id: def.id,
      label: def.label,
      rawBytes,
      rawMB: toMB(rawBytes),
      sharePct: round2((rawBytes / finalTotalBytes) * 100),
      brotliEstimatedBytes: brBytes,
      brotliEstimatedMB: toMB(brBytes),
      brotliSharePct: round2((brBytes / finalBrotliBytes) * 100),
    };
  });

  const top30Items = [...itemMap.values()]
    .map(item => ({
      name: item.name,
      category: item.category,
      group: item.group,
      attributed: item.attributed,
      ...scaleAndEstimate(item.preCode, item.preData),
    }))
    .sort((a, b) => b.rawBytes - a.rawBytes)
    .slice(0, 30);

  const top30Objects = [...map.byObject.values()]
    .filter(o => o.archive !== '<internal>')
    .map(o => {
      const cls = classifyArchive(o.archive);
      return {
        object: o.key,
        category: cls.category,
        group: cls.group,
        ...scaleAndEstimate(o.codeBytes, o.dataBytes),
      };
    })
    .sort((a, b) => b.rawBytes - a.rawBytes)
    .slice(0, 30);

  const attributedPct = round2((attributedRawScaled / finalTotalBytes) * 100);
  const unattributedPct = round2((unattributedRawScaled / finalTotalBytes) * 100);

  return {
    unitStandard: 'MB (1 MB = 1,048,576 bytes)',
    generatedAt: new Date().toISOString(),
    inputs: {
      mapPath: path.resolve(mapPath),
      wasmPath: path.resolve(wasmPath),
      wasmBrPath: wasmBrPath ? path.resolve(wasmBrPath) : null,
    },
    totals: {
      finalWasmRawBytes: finalTotalBytes,
      finalWasmRawMB: toMB(finalTotalBytes),
      finalWasmBrotliBytes: finalBrotliBytes,
      finalWasmBrotliMB: toMB(finalBrotliBytes),
      overallBrotliRatio: Number((finalBrotliBytes / finalTotalBytes).toFixed(4)),
      preOptCodeMB: toMB(map.sumCode),
      finalCodeRawMB: toMB(finalCodeBytes),
      wasmOptCodeScaleFactor: Number(codeScale.toFixed(4)),
      codeBrotliRatio: Number((codeBrShareBytes / finalCodeBytes).toFixed(4)),
      codeBrotliEstimatedMB: toMB(codeBrShareBytes),
      preOptDataFileBackedMB: toMB(map.sumData),
      preOptBssExcludedMB: toMB(map.bssBytes),
      finalDataRawMB: toMB(finalDataBytes),
      wasmOptDataScaleFactor: Number(dataScale.toFixed(4)),
      dataBrotliRatio: Number((dataBrShareBytes / finalDataBytes).toFixed(4)),
      dataBrotliEstimatedMB: toMB(dataBrShareBytes),
      otherSectionsRawMB: toMB(otherSectionsBytes),
      attributedRawMB: toMB(attributedRawScaled),
      attributedPct,
      unattributedRawMB: toMB(unattributedRawScaled),
      unattributedPct,
      meetsUnder10PctUnattributed: unattributedPct <= 10.0,
    },
    sections: sections.map(s => ({
      name: s.name,
      rawBytes: s.totalBytes,
      rawMB: toMB(s.totalBytes),
      payloadMB: toMB(s.payloadBytes),
      sharePct: round2((s.totalBytes / finalTotalBytes) * 100),
    })),
    rollup,
    categories,
    godotModules: categories.filter(c => c.id.startsWith('godot_module:')).sort((a, b) => b.rawBytes - a.rawBytes),
    monoRuntimeComponents: (categories.find(c => c.id === 'mono_runtime')?.subItems || []),
    aotAssemblies: (categories.find(c => c.id === 'aot_assemblies')?.subItems || []),
    top30Items,
    top30Objects,
  };
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--map') opts.mapPath = argv[++i];
    else if (arg === '--wasm') opts.wasmPath = argv[++i];
    else if (arg === '--wasm-br') opts.wasmBrPath = argv[++i];
    else if (arg === '--output') opts.outputPath = argv[++i];
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!opts.mapPath || !opts.wasmPath) {
    throw new Error('Usage: node analyze-wasm-size.cjs --map <linker.map> --wasm <godot.wasm> [--wasm-br <godot.wasm.br>] [--output <attribution.json>]');
  }
  return opts;
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  const report = analyzeWasmSize(opts);
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (opts.outputPath) {
    fs.mkdirSync(path.dirname(path.resolve(opts.outputPath)), { recursive: true });
    fs.writeFileSync(opts.outputPath, serialized, 'utf8');
  }
  console.log(JSON.stringify({
    finalWasmRawMB: report.totals.finalWasmRawMB,
    finalWasmBrotliMB: report.totals.finalWasmBrotliMB,
    attributedPct: report.totals.attributedPct,
    unattributedPct: report.totals.unattributedPct,
    meetsUnder10PctUnattributed: report.totals.meetsUnder10PctUnattributed,
    rollup: report.rollup,
  }, null, 2));
}

module.exports = { analyzeWasmSize, parseWasmLdMap, parseWasmSections, classifyArchive };
