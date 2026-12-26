'use strict';

const fs = require('node:fs');
const path = require('node:path');

const BYTES_PER_MB = 1048576;
const toMB = bytes => Number((bytes / BYTES_PER_MB).toFixed(3));

function parseRspLines(rspPath) {
  const raw = fs.readFileSync(rspPath, 'utf8').replace(/^\uFEFF/, '');
  return raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => {
      if ((line.startsWith('"') && line.endsWith('"')) || (line.startsWith("'") && line.endsWith("'"))) {
        return line.slice(1, -1);
      }
      return line;
    });
}

function selectMonoArchivesFromOfficialRsp({
  emccLinkRspPath,
  emccCompileRspPath = null,
  runtimeRoot,
  exceptionMode = 'js',
}) {
  if (!emccLinkRspPath || !fs.existsSync(emccLinkRspPath)) {
    throw new Error(`Missing official emcc-link.rsp: ${emccLinkRspPath}`);
  }
  if (!runtimeRoot || !fs.existsSync(runtimeRoot)) {
    throw new Error(`Missing Mono runtime native root: ${runtimeRoot}`);
  }
  if (!['js', 'wasm'].includes(exceptionMode)) {
    throw new Error(`Unsupported exceptionMode: ${exceptionMode}`);
  }

  const resolvedRuntimeRoot = path.resolve(runtimeRoot);
  const diskArchives = fs.readdirSync(resolvedRuntimeRoot)
    .filter(name => name.endsWith('.a'))
    .sort()
    .map(name => ({
      name,
      fullPath: path.join(resolvedRuntimeRoot, name),
      bytes: fs.statSync(path.join(resolvedRuntimeRoot, name)).size,
    }));
  const diskByName = new Map(diskArchives.map(a => [a.name.toLowerCase(), a]));

  const linkLines = parseRspLines(emccLinkRspPath);
  const selected = [];
  const seen = new Set();
  for (const token of linkLines) {
    if (!token.toLowerCase().endsWith('.a')) continue;
    const base = path.basename(token);
    const key = base.toLowerCase();
    const resolved = path.resolve(token);
    const matchesRuntime = diskByName.has(key) &&
      path.dirname(resolved).toLowerCase() === resolvedRuntimeRoot.toLowerCase();
    if (!matchesRuntime) {
      // Ignore non-runtime .a files if any ever appear; fail if a runtime archive path doesn't exist.
      if (!fs.existsSync(resolved)) {
        throw new Error(`Archive listed in emcc-link.rsp does not exist: ${token}`);
      }
      continue;
    }
    if (!seen.has(key)) {
      seen.add(key);
      selected.push(diskByName.get(key));
    }
  }

  const expectedEh = exceptionMode === 'wasm' ? 'libmono-wasm-eh-wasm.a' : 'libmono-wasm-eh-js.a';
  const forbiddenEh = exceptionMode === 'wasm' ? 'libmono-wasm-eh-js.a' : 'libmono-wasm-eh-wasm.a';

  if (!seen.has('libmonosgen-2.0.a')) {
    throw new Error('Official emcc-link.rsp did not include required libmonosgen-2.0.a');
  }
  if (!seen.has(expectedEh)) {
    throw new Error(`Official emcc-link.rsp missing expected exception archive: ${expectedEh}`);
  }
  if (seen.has(forbiddenEh)) {
    throw new Error(`Official emcc-link.rsp unexpectedly includes conflicting exception archive: ${forbiddenEh}`);
  }

  let invariantTimezoneDefine = false;
  if (emccCompileRspPath && fs.existsSync(emccCompileRspPath)) {
    const compileLines = parseRspLines(emccCompileRspPath);
    invariantTimezoneDefine = compileLines.some(line => /^-DINVARIANT_TIMEZONE(?:=1)?$/.test(line));
  }
  if (invariantTimezoneDefine && seen.has('wasm-bundled-timezones.a')) {
    throw new Error('Official emcc-compile.rsp defines INVARIANT_TIMEZONE, yet emcc-link.rsp still includes wasm-bundled-timezones.a');
  }
  if (!invariantTimezoneDefine && emccCompileRspPath && fs.existsSync(emccCompileRspPath) && !seen.has('wasm-bundled-timezones.a')) {
    throw new Error('Official emcc-link.rsp omitted wasm-bundled-timezones.a without -DINVARIANT_TIMEZONE in emcc-compile.rsp');
  }

  const excluded = diskArchives.filter(a => !seen.has(a.name.toLowerCase()));
  return {
    selectionMode: 'official-emcc-link-rsp',
    exceptionMode,
    invariantTimezoneDefine,
    selectedCount: selected.length,
    excludedCount: excluded.length,
    selectedTotalMB: toMB(selected.reduce((s, a) => s + a.bytes, 0)),
    excludedTotalMB: toMB(excluded.reduce((s, a) => s + a.bytes, 0)),
    selected: selected.map(a => ({ name: a.name, fullPath: a.fullPath, bytes: a.bytes, mb: toMB(a.bytes) })),
    excluded: excluded.map(a => ({ name: a.name, fullPath: a.fullPath, bytes: a.bytes, mb: toMB(a.bytes) })),
  };
}

function parseArgs(argv) {
  const opts = { exceptionMode: 'js' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--emcc-link-rsp') opts.emccLinkRspPath = argv[++i];
    else if (arg === '--emcc-compile-rsp') opts.emccCompileRspPath = argv[++i];
    else if (arg === '--runtime-root') opts.runtimeRoot = argv[++i];
    else if (arg === '--exception-mode') opts.exceptionMode = argv[++i];
    else if (arg === '--output') opts.outputPath = argv[++i];
    else if (arg === '--report') opts.reportPath = argv[++i];
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  const result = selectMonoArchivesFromOfficialRsp(opts);
  if (opts.outputPath) {
    fs.mkdirSync(path.dirname(path.resolve(opts.outputPath)), { recursive: true });
    fs.writeFileSync(opts.outputPath, `${result.selected.map(a => a.fullPath).join('\n')}\n`, 'utf8');
  }
  if (opts.reportPath) {
    fs.mkdirSync(path.dirname(path.resolve(opts.reportPath)), { recursive: true });
    fs.writeFileSync(opts.reportPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  }
  console.log(JSON.stringify({
    selectionMode: result.selectionMode,
    invariantTimezoneDefine: result.invariantTimezoneDefine,
    selectedCount: result.selectedCount,
    excludedCount: result.excludedCount,
    excludedArchives: result.excluded.map(a => `${a.name} (${a.mb} MB)`),
  }, null, 2));
}

module.exports = { selectMonoArchivesFromOfficialRsp, parseRspLines };
