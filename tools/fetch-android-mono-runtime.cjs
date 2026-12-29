#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_VERSION = '10.0.16';
const DEFAULT_CACHE_DIR = path.join(REPO_ROOT, '.tools', 'android-mono-net10');

const ARCH_PACKAGE_MAP = {
  arm64: {
    rid: 'android-arm64',
    abi: 'arm64-v8a',
    packageId: 'Microsoft.NETCore.App.Runtime.Mono.android-arm64',
  },
  x86_64: {
    rid: 'android-x64',
    abi: 'x86_64',
    packageId: 'Microsoft.NETCore.App.Runtime.Mono.android-x64',
  },
};

function normalizeArch(arch) {
  const a = String(arch || '').trim().toLowerCase();
  if (a === 'arm64' || a === 'arm64-v8a' || a === 'aarch64') return 'arm64';
  if (a === 'x86_64' || a === 'x64' || a === 'amd64') return 'x86_64';
  throw new Error(`Unsupported Android arch '${arch}'. Expected 'arm64' or 'x86_64'.`);
}

function buildNugetFlatContainerUrl(packageId, version) {
  const idLower = packageId.toLowerCase();
  const verLower = version.toLowerCase();
  return `https://api.nuget.org/v3-flatcontainer/${idLower}/${verLower}/${idLower}.${verLower}.nupkg`;
}

function downloadFile(url, destPath, maxRedirects = 6) {
  return new Promise((resolve, reject) => {
    const tmpPath = `${destPath}.part`;
    fs.mkdirSync(path.dirname(destPath), { recursive: true });

    function doRequest(currentUrl, redirectsLeft) {
      https.get(currentUrl, { headers: { 'User-Agent': 'GodotCSX-AndroidMonoFetcher/1.0' } }, res => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) {
            reject(new Error(`Too many redirects while downloading ${url}`));
            return;
          }
          const nextUrl = new URL(res.headers.location, currentUrl).toString();
          doRequest(nextUrl, redirectsLeft - 1);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode} downloading ${currentUrl}`));
          return;
        }
        const out = fs.createWriteStream(tmpPath);
        res.pipe(out);
        out.on('finish', () => {
          out.close(() => {
            try {
              if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
              fs.renameSync(tmpPath, destPath);
              resolve(destPath);
            } catch (err) {
              reject(err);
            }
          });
        });
        out.on('error', err => {
          try { fs.unlinkSync(tmpPath); } catch {}
          reject(err);
        });
      }).on('error', err => {
        try { fs.unlinkSync(tmpPath); } catch {}
        reject(err);
      });
    }

    doRequest(url, maxRedirects);
  });
}

function extractZip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  if (process.platform === 'win32') {
    const psCmd = `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${zipPath.replace(/'/g, "''")}', '${destDir.replace(/'/g, "''")}')`;
    const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
      encoding: 'utf8',
    });
    if (res.status !== 0) {
      throw new Error(`Failed to extract ${zipPath}:\n${res.stdout}\n${res.stderr}`);
    }
    return;
  }
  const res = spawnSync('unzip', ['-qo', zipPath, '-d', destDir], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`unzip failed for ${zipPath}:\n${res.stdout}\n${res.stderr}`);
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function resolveRuntimePaths(extractDir, rid) {
  const nativeDir = path.join(extractDir, 'runtimes', rid, 'native');
  const libDir = path.join(extractDir, 'runtimes', rid, 'lib', 'net10.0');
  const monoSo = path.join(nativeDir, 'libmonosgen-2.0.so');
  const systemNativeSo = path.join(nativeDir, 'libSystem.Native.so');
  const includeDir = path.join(nativeDir, 'include', 'mono-2.0');
  const altIncludeDir = path.join(nativeDir, 'include');
  const coreLibNative = path.join(nativeDir, 'System.Private.CoreLib.dll');
  const coreLibLib = path.join(libDir, 'System.Private.CoreLib.dll');
  const coreLib = fs.existsSync(coreLibNative) ? coreLibNative : coreLibLib;
  return {
    extractDir,
    nativeDir,
    libDir,
    monoSo,
    systemNativeSo,
    includeDir: fs.existsSync(includeDir) ? includeDir : altIncludeDir,
    coreLib,
  };
}

async function ensureAndroidMonoRuntime(arch, options = {}) {
  const normArch = normalizeArch(arch);
  const meta = ARCH_PACKAGE_MAP[normArch];
  const version = String(options.version || DEFAULT_VERSION);
  const cacheDir = path.resolve(options.cacheDir || DEFAULT_CACHE_DIR);
  const pkgRoot = path.join(cacheDir, `${meta.packageId}.${version}`);
  const extractDir = path.join(pkgRoot, 'extracted');
  const nupkgPath = path.join(pkgRoot, `${meta.packageId.toLowerCase()}.${version}.nupkg`);
  const markerPath = path.join(pkgRoot, '.ready.json');

  const paths = resolveRuntimePaths(extractDir, meta.rid);
  if (fs.existsSync(markerPath) && fs.existsSync(paths.monoSo) && fs.existsSync(paths.coreLib)) {
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    return {
      arch: normArch,
      abi: meta.abi,
      rid: meta.rid,
      packageId: meta.packageId,
      version,
      cached: true,
      nupkgPath,
      ...resolveRuntimePaths(extractDir, meta.rid),
      monoSoSha256: marker.monoSoSha256,
      monoSoSizeMB: marker.monoSoSizeMB,
    };
  }

  fs.mkdirSync(pkgRoot, { recursive: true });
  const url = buildNugetFlatContainerUrl(meta.packageId, version);
  if (!fs.existsSync(nupkgPath)) {
    console.log(`[AndroidMono] Downloading ${meta.packageId} ${version} from NuGet...`);
    await downloadFile(url, nupkgPath);
  }

  if (fs.existsSync(extractDir)) {
    fs.rmSync(extractDir, { recursive: true, force: true });
  }
  console.log(`[AndroidMono] Extracting ${path.basename(nupkgPath)}...`);
  extractZip(nupkgPath, extractDir);

  const verified = resolveRuntimePaths(extractDir, meta.rid);
  if (!fs.existsSync(verified.monoSo)) {
    throw new Error(`Extracted NuGet package missing libmonosgen-2.0.so at ${verified.monoSo}`);
  }
  if (!fs.existsSync(verified.coreLib)) {
    throw new Error(`Extracted NuGet package missing System.Private.CoreLib.dll at ${verified.coreLib}`);
  }

  const monoSoBytes = fs.statSync(verified.monoSo).size;
  const monoSoSha256 = sha256File(verified.monoSo);
  const monoSoSizeMB = Number((monoSoBytes / 1048576).toFixed(4));

  const readyMeta = {
    arch: normArch,
    abi: meta.abi,
    rid: meta.rid,
    packageId: meta.packageId,
    version,
    sourceUrl: url,
    nupkgSha256: sha256File(nupkgPath),
    monoSoSha256,
    monoSoSizeMB,
    extractedAtUtc: new Date().toISOString(),
  };
  fs.writeFileSync(markerPath, `${JSON.stringify(readyMeta, null, 2)}\n`, 'utf8');

  return {
    arch: normArch,
    abi: meta.abi,
    rid: meta.rid,
    packageId: meta.packageId,
    version,
    cached: false,
    nupkgPath,
    ...verified,
    monoSoSha256,
    monoSoSizeMB,
  };
}

async function main() {
  const argv = process.argv.slice(2);
  let arches = [];
  let version = DEFAULT_VERSION;
  let cacheDir = DEFAULT_CACHE_DIR;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--arch' && argv[i + 1]) arches.push(argv[++i]);
    else if (a.startsWith('--arch=')) arches.push(a.slice('--arch='.length));
    else if (a === '--version' && argv[i + 1]) version = argv[++i];
    else if (a.startsWith('--version=')) version = a.slice('--version='.length);
    else if (a === '--cache-dir' && argv[i + 1]) cacheDir = argv[++i];
    else if (a.startsWith('--cache-dir=')) cacheDir = a.slice('--cache-dir='.length);
  }
  if (arches.length === 0) arches = ['arm64', 'x86_64'];
  const results = [];
  for (const arch of arches) {
    results.push(await ensureAndroidMonoRuntime(arch, { version, cacheDir }));
  }
  console.log(JSON.stringify({ version, cacheDir, runtimes: results }, null, 2));
}

if (require.main === module) {
  main().catch(err => {
    console.error(`[AndroidMono] ERROR: ${err.message || err}`);
    process.exit(1);
  });
}

module.exports = {
  DEFAULT_VERSION,
  DEFAULT_CACHE_DIR,
  ARCH_PACKAGE_MAP,
  normalizeArch,
  buildNugetFlatContainerUrl,
  ensureAndroidMonoRuntime,
};
