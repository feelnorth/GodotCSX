'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { packPckV3 } = require('../stage0/web/editor/pck-tools.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');
const BYTES_PER_MB = 1048576;
const toMB = bytes => Number((bytes / BYTES_PER_MB).toFixed(4));
const sha256Hex = buf => crypto.createHash('sha256').update(buf).digest('hex');

function resolveDotnetExe() {
  const local = path.join(REPO_ROOT, '.tools', 'dotnet-10', 'dotnet.exe');
  if (fs.existsSync(local)) return local;
  if (process.env.GODOTCSX_DOTNET_ROOT) {
    const candidate = path.join(process.env.GODOTCSX_DOTNET_ROOT, 'dotnet.exe');
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'dotnet';
}

function getDotnetEnv(dotnetExe) {
  const env = { ...process.env };
  if (path.isAbsolute(dotnetExe)) {
    env.DOTNET_ROOT = path.dirname(dotnetExe);
    env.DOTNET_MULTILEVEL_LOOKUP = '0';
  }
  env.MSBUILDDISABLENODEREUSE = '1';
  env.DOTNET_CLI_USE_MSBUILD_SERVER = '0';
  return env;
}

function findProjectCsproj(projectDir) {
  const entries = fs.readdirSync(projectDir, { withFileTypes: true });
  const csprojs = entries.filter(e => e.isFile() && e.name.toLowerCase().endsWith('.csproj')).map(e => e.name).sort();
  if (csprojs.length === 0) {
    throw new Error(`No .csproj found in project directory: ${projectDir}`);
  }
  return path.join(projectDir, csprojs[0]);
}

function inferAssemblyName(csprojPath) {
  const xml = fs.readFileSync(csprojPath, 'utf8');
  const m = xml.match(/<AssemblyName>\s*([^<\s]+)\s*<\/AssemblyName>/i);
  return m ? m[1].trim() : path.basename(csprojPath, path.extname(csprojPath));
}

function walkDirectoryFiles(rootDir, prefix = '') {
  const out = [];
  if (!fs.existsSync(rootDir)) return out;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(rootDir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...walkDirectoryFiles(full, rel));
    } else if (entry.isFile()) {
      out.push({ rel, full });
    }
  }
  return out;
}

function ensureMetadataGeneratorDll(dotnetExe, projectDir) {
  const prebuiltRepo = path.join(REPO_ROOT, 'prebuilt', 'metadata-generator', 'GodotCSX.MetadataGenerator.dll');
  if (fs.existsSync(prebuiltRepo)) return prebuiltRepo;
  if (projectDir) {
    const prebuiltProj = path.join(projectDir, 'libs', 'godotcsx', 'prebuilt', 'metadata-generator', 'GodotCSX.MetadataGenerator.dll');
    if (fs.existsSync(prebuiltProj)) return prebuiltProj;
  }
  const metaProj = path.join(REPO_ROOT, 'tools', 'metadata-generator', 'GodotCSX.MetadataGenerator.csproj');
  const metaDll = path.join(REPO_ROOT, 'tools', 'metadata-generator', 'bin', 'Release', 'net10.0', 'GodotCSX.MetadataGenerator.dll');
  if (!fs.existsSync(metaDll)) {
    const res = spawnSync(dotnetExe, ['build', metaProj, '-c', 'Release', '-v', 'minimal'], { encoding: 'utf8' });
    if (res.status !== 0) {
      throw new Error(`MetadataGenerator build failed:\n${res.stdout}\n${res.stderr}`);
    }
  }
  return metaDll;
}

function buildHotUpdatePackage(options) {
  const version = String(options.version || '').trim();
  const versionCode = Number(options.versionCode);
  const outputDir = path.resolve(String(options.outputDir || ''));
  const configuration = options.configuration || 'Release';
  const minBaseVersion = options.minBaseVersion || '1.0.0';
  const skipBuild = Boolean(options.skipBuild);
  const tamperSha256 = Boolean(options.tamperSha256);

  if (!version) throw new Error('--version is required (e.g., 1.1.0)');
  if (!Number.isInteger(versionCode) || versionCode <= 0) {
    throw new Error('--version-code must be a positive integer (e.g., 110)');
  }
  if (!options.outputDir) throw new Error('--output-dir is required');

  const dotnetExe = resolveDotnetExe();
  let assemblyName = options.assemblyName ? String(options.assemblyName).trim() : '';
  let assemblySourcePath = options.assemblyFile ? path.resolve(options.assemblyFile) : '';
  let projectDir = options.project ? path.resolve(options.project) : '';

  if (projectDir) {
    const csprojPath = findProjectCsproj(projectDir);
    if (!assemblyName) assemblyName = inferAssemblyName(csprojPath);
    if (!skipBuild) {
      const dotnetEnv = getDotnetEnv(dotnetExe);
      const buildRes = spawnSync(dotnetExe, ['build', csprojPath, '-c', configuration, '-v', 'minimal'], { encoding: 'utf8', env: dotnetEnv });
      if (buildRes.status !== 0) {
        throw new Error(`dotnet build failed for ${csprojPath}:\n${buildRes.stdout}\n${buildRes.stderr}`);
      }
      const metaDll = ensureMetadataGeneratorDll(dotnetExe, projectDir);
      const metaRes = spawnSync(dotnetExe, [metaDll, '--project', projectDir, '--assembly-name', assemblyName], { encoding: 'utf8', env: dotnetEnv });
      if (metaRes.status !== 0) {
        throw new Error(`MetadataGenerator failed:\n${metaRes.stdout}\n${metaRes.stderr}`);
      }
    }
    if (!assemblySourcePath) {
      const candidate1 = path.join(projectDir, 'bin', configuration, 'net10.0', `${assemblyName}.dll`);
      const candidate2 = path.join(projectDir, '.godotcsx', 'bin', `${assemblyName}.dll`);
      assemblySourcePath = fs.existsSync(candidate1) ? candidate1 : candidate2;
    }
  }

  if (!assemblySourcePath || !fs.existsSync(assemblySourcePath)) {
    throw new Error(`Compiled game assembly not found: ${assemblySourcePath || '<unspecified>'}`);
  }
  if (!assemblyName) {
    assemblyName = path.basename(assemblySourcePath, path.extname(assemblySourcePath));
  }

  fs.mkdirSync(outputDir, { recursive: true });
  const asmFileName = `${assemblyName}.dll`;
  const asmBytes = fs.readFileSync(assemblySourcePath);
  const asmOutPath = path.join(outputDir, asmFileName);
  fs.writeFileSync(asmOutPath, asmBytes);
  let asmSha = sha256Hex(asmBytes);
  if (tamperSha256) {
    asmSha = (asmSha[0] === '0' ? 'f' : '0') + asmSha.slice(1);
  }

  // Optional resource patch.pck (packs --patch-assets-dir and/or updated .godotcsx/scripts-metadata.json)
  const pckEntries = new Map();
  if (options.patchAssetsDir) {
    const patchDir = path.resolve(options.patchAssetsDir);
    if (!fs.existsSync(patchDir)) {
      throw new Error(`--patch-assets-dir not found: ${patchDir}`);
    }
    for (const item of walkDirectoryFiles(patchDir)) {
      pckEntries.set(item.rel.replace(/\\/g, '/'), fs.readFileSync(item.full));
    }
  }
  if (options.includeMetadata && projectDir) {
    const metaJson = path.join(projectDir, '.godotcsx', 'scripts-metadata.json');
    if (fs.existsSync(metaJson)) {
      pckEntries.set('.godotcsx/scripts-metadata.json', fs.readFileSync(metaJson));
    }
  }

  let patchPckFile = '';
  let patchPckSha256 = '';
  let patchPckSizeMB = 0;
  if (pckEntries.size > 0) {
    const pckBuf = packPckV3(pckEntries);
    patchPckFile = 'patch.pck';
    patchPckSha256 = sha256Hex(pckBuf);
    patchPckSizeMB = toMB(pckBuf.length);
    fs.writeFileSync(path.join(outputDir, patchPckFile), pckBuf);
  }

  const manifest = {
    schemaVersion: 1,
    unitStandard: 'MB (1 MB = 1,048,576 bytes)',
    version,
    versionCode,
    assemblyName,
    assemblyFile: asmFileName,
    assemblySha256: asmSha,
    assemblySizeMB: toMB(asmBytes.length),
    patchPckFile: patchPckFile || null,
    patchPckSha256: patchPckSha256 || null,
    patchPckSizeMB,
    pckEntryCount: pckEntries.size,
    minBaseVersion,
    tamperedForNegativeTest: tamperSha256,
    createdAtUtc: new Date().toISOString(),
  };

  const manifestPath = path.join(outputDir, 'hotupdate.manifest.json');
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return {
    outputDir,
    manifestPath,
    assemblyOutPath: asmOutPath,
    patchPckOutPath: patchPckFile ? path.join(outputDir, patchPckFile) : null,
    manifest,
  };
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--project') opts.project = argv[++i];
    else if (a === '--assembly-name') opts.assemblyName = argv[++i];
    else if (a === '--assembly-file') opts.assemblyFile = argv[++i];
    else if (a === '--version') opts.version = argv[++i];
    else if (a === '--version-code') opts.versionCode = Number(argv[++i]);
    else if (a === '--output-dir') opts.outputDir = argv[++i];
    else if (a === '--configuration') opts.configuration = argv[++i];
    else if (a === '--patch-assets-dir') opts.patchAssetsDir = argv[++i];
    else if (a === '--include-metadata') opts.includeMetadata = true;
    else if (a === '--min-base-version') opts.minBaseVersion = argv[++i];
    else if (a === '--skip-build') opts.skipBuild = true;
    else if (a === '--tamper-sha256') opts.tamperSha256 = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  const result = buildHotUpdatePackage(opts);
  console.log(JSON.stringify({
    outputDir: result.outputDir,
    version: result.manifest.version,
    versionCode: result.manifest.versionCode,
    assemblyFile: result.manifest.assemblyFile,
    assemblySizeMB: result.manifest.assemblySizeMB,
    assemblySha256: result.manifest.assemblySha256,
    patchPckFile: result.manifest.patchPckFile,
    patchPckSizeMB: result.manifest.patchPckSizeMB,
    patchPckSha256: result.manifest.patchPckSha256,
  }, null, 2));
}

module.exports = {
  buildHotUpdatePackage,
  sha256Hex,
  toMB,
};
