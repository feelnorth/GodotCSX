#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_VERSION = '10.0.16';
const DEFAULT_CACHE_DIR = path.join(REPO_ROOT, '.tools', 'linux-dotnet-net10');
const BYTES_PER_MB = 1048576;
const toMB = bytes => Number((bytes / BYTES_PER_MB).toFixed(4));

const ARCH_PACKAGES = Object.freeze({
  x86_64: Object.freeze({
    rid: 'linux-x64',
    runtimePkg: 'Microsoft.NETCore.App.Runtime.linux-x64',
  }),
  arm64: Object.freeze({
    rid: 'linux-arm64',
    runtimePkg: 'Microsoft.NETCore.App.Runtime.linux-arm64',
  }),
});

function normalizeLinuxArch(arch) {
  const a = String(arch || 'x86_64').trim().toLowerCase();
  if (a === 'x86_64' || a === 'x64' || a === 'amd64') return 'x86_64';
  if (a === 'arm64' || a === 'aarch64') return 'arm64';
  throw new Error(`Unsupported Linux arch '${arch}'. Expected 'x86_64' or 'arm64'.`);
}

function buildNugetUrl(packageId, version) {
  const idLower = packageId.toLowerCase();
  const verLower = version.toLowerCase();
  return `https://api.nuget.org/v3-flatcontainer/${idLower}/${verLower}/${idLower}.${verLower}.nupkg`;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function downloadFile(url, destPath, maxRedirects = 6) {
  return new Promise((resolve, reject) => {
    const tmpPath = `${destPath}.part`;
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    function req(currentUrl, left) {
      https.get(currentUrl, { headers: { 'User-Agent': 'GodotCSX-LinuxDotnetFetcher/1.1' } }, res => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          if (left <= 0) return reject(new Error(`Too many redirects: ${url}`));
          return req(new URL(res.headers.location, currentUrl).toString(), left - 1);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode} downloading ${currentUrl}`));
        }
        const out = fs.createWriteStream(tmpPath);
        res.pipe(out);
        out.on('finish', () => {
          out.close(() => {
            try {
              if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
              fs.renameSync(tmpPath, destPath);
              resolve(destPath);
            } catch (e) {
              reject(e);
            }
          });
        });
        out.on('error', err => { try { fs.unlinkSync(tmpPath); } catch {} reject(err); });
      }).on('error', err => { try { fs.unlinkSync(tmpPath); } catch {} reject(err); });
    }
    req(url, maxRedirects);
  });
}

function extractZip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  if (process.platform === 'win32') {
    const cmd = `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${zipPath.replace(/'/g, "''")}', '${destDir.replace(/'/g, "''")}')`;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`Failed to extract ${zipPath}:\n${r.stdout}\n${r.stderr}`);
    return;
  }
  const r = spawnSync('unzip', ['-qo', zipPath, '-d', destDir], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`unzip failed for ${zipPath}:\n${r.stdout}\n${r.stderr}`);
}

function copyFlatDirFiles(srcDir, dstDir) {
  if (!fs.existsSync(srcDir)) return 0;
  fs.mkdirSync(dstDir, { recursive: true });
  let count = 0;
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (!ent.isFile()) continue;
    fs.copyFileSync(path.join(srcDir, ent.name), path.join(dstDir, ent.name));
    count++;
  }
  return count;
}

function sumDirBytes(dirPath) {
  let total = 0;
  if (!fs.existsSync(dirPath)) return 0;
  for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, ent.name);
    if (ent.isDirectory()) total += sumDirBytes(full);
    else if (ent.isFile()) total += fs.statSync(full).size;
  }
  return total;
}

async function ensureNugetExtracted(packageId, version, cacheDir) {
  const pkgDir = path.join(cacheDir, `${packageId}.${version}`);
  const extractDir = path.join(pkgDir, 'extracted');
  const nupkgPath = path.join(pkgDir, `${packageId.toLowerCase()}.${version}.nupkg`);
  if (fs.existsSync(extractDir) && fs.readdirSync(extractDir).length > 0) {
    return { extractDir, nupkgPath, cached: true };
  }
  fs.mkdirSync(pkgDir, { recursive: true });
  if (!fs.existsSync(nupkgPath)) {
    await downloadFile(buildNugetUrl(packageId, version), nupkgPath);
  }
  fs.rmSync(extractDir, { recursive: true, force: true });
  extractZip(nupkgPath, extractDir);
  return { extractDir, nupkgPath, cached: false };
}

async function ensureLinuxDotnetRuntime(arch = 'x86_64', options = {}) {
  const normArch = normalizeLinuxArch(arch);
  const spec = ARCH_PACKAGES[normArch];
  const version = String(options.version || DEFAULT_VERSION);
  const cacheDir = path.resolve(options.cacheDir || DEFAULT_CACHE_DIR);
  const layoutRoot = path.join(cacheDir, `dotnet_runtime_${spec.rid}_${version}`);
  const fxrDir = path.join(layoutRoot, 'host', 'fxr', version);
  const sharedDir = path.join(layoutRoot, 'shared', 'Microsoft.NETCore.App', version);
  const hostfxrSo = path.join(fxrDir, 'libhostfxr.so');
  const coreclrSo = path.join(sharedDir, 'libcoreclr.so');
  const markerPath = path.join(layoutRoot, '.ready.json');

  if (fs.existsSync(markerPath) && fs.existsSync(hostfxrSo) && fs.existsSync(coreclrSo)) {
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    return { ...marker, cached: true, dotnetRootDir: layoutRoot, hostfxrSo, coreclrSo, sharedDir };
  }

  const rt = await ensureNugetExtracted(spec.runtimePkg, version, cacheDir);

  fs.rmSync(layoutRoot, { recursive: true, force: true });
  fs.mkdirSync(fxrDir, { recursive: true });
  fs.mkdirSync(sharedDir, { recursive: true });

  // Copy Linux native runtime (.so) & BCL (.dll) into shared/Microsoft.NETCore.App/<version>/
  // and place libhostfxr.so into host/fxr/<version>/ (standard .NET host layout)
  const rtNativeDir = path.join(rt.extractDir, 'runtimes', spec.rid, 'native');
  const rtLibDir = path.join(rt.extractDir, 'runtimes', spec.rid, 'lib', 'net10.0');
  const srcFxr = path.join(rtNativeDir, 'libhostfxr.so');
  if (!fs.existsSync(srcFxr)) {
    throw new Error(`Missing libhostfxr.so in ${spec.runtimePkg}: ${srcFxr}`);
  }
  fs.copyFileSync(srcFxr, hostfxrSo);

  const nativeCount = copyFlatDirFiles(rtNativeDir, sharedDir);
  const bclCount = copyFlatDirFiles(rtLibDir, sharedDir);

  // Generate Microsoft.NETCore.App.deps.json & runtimeconfig if absent
  const depsJson = path.join(sharedDir, 'Microsoft.NETCore.App.deps.json');
  if (!fs.existsSync(depsJson)) {
    fs.writeFileSync(depsJson, `${JSON.stringify({ runtimeTarget: { name: `.NETCoreApp,Version=v10.0/${spec.rid}` }, targets: {}, libraries: {} }, null, 2)}\n`, 'utf8');
  }

  if (!fs.existsSync(coreclrSo)) {
    throw new Error(`Missing libcoreclr.so in ${spec.runtimePkg}: ${coreclrSo}`);
  }

  const totalMB = toMB(sumDirBytes(layoutRoot));
  const meta = {
    schemaVersion: 1,
    arch: normArch,
    rid: spec.rid,
    version,
    unitStandard: 'MB (1 MB = 1,048,576 bytes)',
    nativeFilesCount: nativeCount,
    bclFilesCount: bclCount,
    hostfxrSizeMB: toMB(fs.statSync(hostfxrSo).size),
    hostfxrSha256: sha256File(hostfxrSo),
    coreclrSizeMB: toMB(fs.statSync(coreclrSo).size),
    coreclrSha256: sha256File(coreclrSo),
    totalRuntimeMB: totalMB,
    preparedAtUtc: new Date().toISOString(),
  };
  fs.writeFileSync(markerPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');

  return { ...meta, cached: false, dotnetRootDir: layoutRoot, hostfxrSo, coreclrSo, sharedDir };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  let arch = 'x86_64';
  let version = DEFAULT_VERSION;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--arch' && args[i + 1]) arch = args[++i];
    else if (args[i] === '--version' && args[i + 1]) version = args[++i];
  }
  ensureLinuxDotnetRuntime(arch, { version })
    .then(res => console.log(JSON.stringify(res, null, 2)))
    .catch(err => {
      console.error(`[fetch-linux-dotnet-runtime] ERROR: ${err.message || err}`);
      process.exit(1);
    });
}

module.exports = {
  DEFAULT_VERSION,
  DEFAULT_CACHE_DIR,
  ARCH_PACKAGES,
  normalizeLinuxArch,
  buildNugetUrl,
  ensureLinuxDotnetRuntime,
};
