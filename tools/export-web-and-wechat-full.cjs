'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');
const { packPckV3 } = require('../stage0/web/editor/pck-tools.cjs');
const { getPlatformSpec, buildPlatformConfigFiles } = require('./godotcsx-cli/minigame-platforms.cjs');
const { buildSignedRpkPackage } = require('./godotcsx-cli/rpk-builder.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');
const MINIGAME_SRC_DIR = path.join(REPO_ROOT, 'stage0', 'minigame');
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

function refreshRuntimeDllInBclBundle(bclGzBuf, runtimeDllPath) {
  if (!runtimeDllPath || !fs.existsSync(runtimeDllPath)) return bclGzBuf;
  const freshDll = fs.readFileSync(runtimeDllPath);
  const raw = zlib.gunzipSync(bclGzBuf);
  if (raw.length < 8 || raw.toString('ascii', 0, 4) !== 'GCSX') return bclGzBuf;
  const count = raw.readUInt32LE(4);
  let off = 8;
  const entries = [];
  let replaced = false;
  let unchanged = false;
  for (let i = 0; i < count; i++) {
    const nLen = raw.readUInt16LE(off);
    off += 2;
    const name = raw.toString('utf8', off, off + nLen);
    off += nLen;
    const dLen = raw.readUInt32LE(off);
    off += 4;
    const data = raw.subarray(off, off + dLen);
    off += dLen;
    if (name === 'GodotCSX.Runtime.dll') {
      if (data.equals(freshDll)) {
        unchanged = true;
      }
      entries.push({ name, data: freshDll });
      replaced = true;
    } else {
      entries.push({ name, data });
    }
  }
  if (unchanged) return bclGzBuf;
  if (!replaced) entries.unshift({ name: 'GodotCSX.Runtime.dll', data: freshDll });
  const chunks = [];
  const header = Buffer.alloc(8);
  header.write('GCSX', 0, 'ascii');
  header.writeUInt32LE(entries.length, 4);
  chunks.push(header);
  for (const e of entries) {
    const nb = Buffer.from(e.name, 'utf8');
    const nl = Buffer.alloc(2);
    nl.writeUInt16LE(nb.length, 0);
    const dl = Buffer.alloc(4);
    dl.writeUInt32LE(e.data.length, 0);
    chunks.push(nl, nb, dl, e.data);
  }
  return zlib.gzipSync(Buffer.concat(chunks), { level: 9 });
}

function collectProjectPckEntries(projectDir, templateDir, assemblyName, assemblyDllPath) {
  const entries = new Map();
  const skipDirs = new Set(['bin', 'obj', '.godot', '.godotcsx', 'addons', 'libs', 'build', 'dist', 'export_templates', 'godotcsx_android', 'tools_check', '.git', 'node_modules']);
  const skipExactFiles = new Set(['nuget.config', 'export_presets.cfg', 'godotcsx.minigame.json']);
  const allowedExts = new Set([
    '.tscn', '.tres', '.scn', '.res', '.json', '.cfg', '.txt',
    '.png', '.jpg', '.jpeg', '.webp', '.svg', '.wav', '.ogg', '.mp3',
    '.gdshader', '.glb', '.gltf', '.font', '.ttf', '.otf', '.gd'
  ]);

  const projectGodotPath = path.join(projectDir, 'project.godot');
  if (!fs.existsSync(projectGodotPath)) {
    throw new Error(`Missing project.godot in ${projectDir}`);
  }
  entries.set('project.godot', fs.readFileSync(projectGodotPath));

  function walk(dir, relPrefix) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name) || entry.name.startsWith('.')) continue;
        walk(full, rel);
      } else if (entry.isFile()) {
        if (rel === 'project.godot') continue;
        if (skipExactFiles.has(entry.name.toLowerCase())) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (ext === '.cs') {
          // Pack a minimal compiled script marker so ResourceLoader path probes succeed without shipping raw C# source.
          entries.set(rel, Buffer.from(`// GodotCSX compiled script: res://${rel}\n`, 'utf8'));
        } else if (allowedExts.has(ext)) {
          entries.set(rel, fs.readFileSync(full));
        }
      }
    }
  }
  walk(projectDir, '');

  const metaPath = path.join(projectDir, '.godotcsx', 'scripts-metadata.json');
  if (!fs.existsSync(metaPath)) {
    throw new Error(`Missing .godotcsx/scripts-metadata.json in ${projectDir}`);
  }
  entries.set('.godotcsx/scripts-metadata.json', fs.readFileSync(metaPath));
  entries.set('.godot/global_script_class_cache.cfg', Buffer.from('list=[]\n', 'utf8'));

  // Business <Game>.dll is packed into .pck and loaded dynamically via Assembly.Load(byte[]) — NEVER baked into WASM!
  entries.set(`.godotcsx/bin/${assemblyName}.dll`, fs.readFileSync(assemblyDllPath));

  // Reusable template BCL bundle + runtimeconfig.json (auto-sync newer GodotCSX.Runtime.dll if present)
  const rtDir = path.join(templateDir, 'runtime');
  const bclBundle = path.join(rtDir, 'bcl-bundle.gz');
  const rtCfg = path.join(rtDir, 'GodotCSX.WebTemplateHost.runtimeconfig.json');
  if (!fs.existsSync(bclBundle)) throw new Error(`Missing template BCL bundle: ${bclBundle}`);
  if (!fs.existsSync(rtCfg)) throw new Error(`Missing template runtimeconfig.json: ${rtCfg}`);
  const candidateRtDll = [
    path.join(path.dirname(assemblyDllPath), 'GodotCSX.Runtime.dll'),
    path.join(projectDir, '.godotcsx', 'bin', 'GodotCSX.Runtime.dll'),
  ].find(p => fs.existsSync(p));
  const bclBuf = refreshRuntimeDllInBclBundle(fs.readFileSync(bclBundle), candidateRtDll);
  entries.set('.godotcsx/runtime/bcl-bundle.gz', bclBuf);
  entries.set('.godotcsx/runtime/GodotCSX.WebTemplateHost.runtimeconfig.json', fs.readFileSync(rtCfg));

  return entries;
}

function buildDesktopWebIndexHtml(projectTitle) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${projectTitle} - GodotCSX Full Web</title>
  <style>
    html, body, canvas { margin: 0; width: 100%; height: 100%; background: #10141c; overflow: hidden; }
    canvas { display: block; }
  </style>
</head>
<body>
  <canvas id="canvas"></canvas>
  <script>
    const pageParams = new URLSearchParams(location.search);
    if (pageParams.has("hotupdate-ns")) {
      globalThis.__godotcsxHotUpdateNamespace = pageParams.get("hotupdate-ns");
    }
    const stage0Record = globalThis.godotcsxStage0Record = {
      url: location.href,
      timeOrigin: performance.timeOrigin,
      userAgent: navigator.userAgent,
      startedAt: new Date(performance.timeOrigin).toISOString(),
      viewport: { width: innerWidth, height: innerHeight, devicePixelRatio },
      events: [],
      memorySamples: []
    };
    for (const level of ["log", "warn", "error"]) {
      const original = console[level].bind(console);
      console[level] = (...values) => {
        stage0Record.events.push({
          level,
          elapsedMs: performance.now(),
          values: values.map(value => value instanceof Error ? value.stack : String(value))
        });
        original(...values);
      };
    }
    addEventListener("error", event => console.error(event.error ?? event.message));
    addEventListener("unhandledrejection", event => console.error(event.reason));
    globalThis.saveGodotcsxStage0Record = async output => {
      const record = structuredClone(stage0Record);
      record.finishedAt = new Date().toISOString();
      record.pageState = document.readyState;
      const response = await fetch("/__stage0/record", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ output, record })
      });
      if (!response.ok) throw new Error(await response.text());
      return await response.json();
    };
  </script>
  <script src="godot.js"></script>
  <script>
    const params = new URLSearchParams(location.search);
    const userArgs = [];
    for (const key of ["hotupdate-url", "hotupdate-mode", "hotupdate-tamper-url", "hotupdate-crash-url", "hotupdate-expect-version"]) {
      if (params.has(key)) userArgs.push("--" + key + "=" + params.get(key));
    }
    const envForwardKeys = [
      ["auto-play-rounds", "GODOTCSX_AUTO_PLAY_ROUNDS"],
      ["stress-mobs", "GODOTCSX_STRESS_MOBS"],
      ["bench-frames", "GODOTCSX_BENCH_FRAMES"],
      ["save-reset", "GODOTCSX_SAVE_RESET"],
      ["expect-prev-save", "GODOTCSX_EXPECT_PREV_SAVE"],
      ["touch-probe", "GODOTCSX_TOUCH_PROBE"],
      ["verify-platform-sdk", "GODOTCSX_VERIFY_PLATFORM_SDK"],
      ["platform-mock", "GODOTCSX_PLATFORM_MOCK"],
    ];
    for (const [paramKey, envName] of envForwardKeys) {
      if (params.has(paramKey)) {
        const val = params.get(paramKey);
        userArgs.push("--" + paramKey + "=" + val);
        userArgs.push("--env:" + envName + "=" + val);
      }
    }
    for (const [k, v] of params.entries()) {
      if (k.startsWith("env:")) userArgs.push("--" + k + "=" + v);
    }
    const engine = new Engine({
      args: userArgs.length ? ["--", ...userArgs] : [],
      canvasResizePolicy: 2,
      executable: "godot",
      mainPack: "godot.pck",
      gdextensionLibs: [],
      ensureCrossOriginIsolationHeaders: false,
      serviceWorker: ""
    });
    engine.startGame().then(() => {
      console.log("GODOTCSX_ENGINE=PASS");
    }).catch(error => console.error("GODOTCSX_ENGINE=FAIL", error));
  </script>
</body>
</html>
`;
}

function buildMiniGameFullIndexJs(remoteConfig, platformSpec) {
  const pid = (platformSpec && platformSpec.id) || 'wechat';
  const ns = (platformSpec && platformSpec.apiNamespace) || 'wx';
  return `'use strict';

const { Stage0MiniGameHost } = require('./code/runtime.js');
const remoteConfig = ${JSON.stringify(remoteConfig, null, 2)};
const targetPlatformId = ${JSON.stringify(pid)};
const targetApiNamespace = ${JSON.stringify(ns)};

function resolveHostApi(platform, explicitApi) {
  if (explicitApi) return explicitApi;
  if (platform && platform[targetApiNamespace]) return platform[targetApiNamespace];
  return platform.wx || platform.tt || platform.ks || platform.bl || platform.qq || platform.mt || platform.my || platform.qg;
}

function installHostFetchPolyfill(platform, api) {
  if (typeof platform.fetch === 'function') return;
  if (!api || typeof api.request !== 'function') return;
  platform.fetch = function hostFetchPolyfill(url, opts) {
    const reqOpts = opts || {};
    return new Promise((resolve, reject) => {
      api.request({
        url: String(url),
        method: (reqOpts.method || 'GET').toUpperCase(),
        header: reqOpts.headers || {},
        data: reqOpts.body,
        responseType: 'arraybuffer',
        success(res) {
          const status = Number(res.statusCode || 200);
          const buf = res.data instanceof ArrayBuffer
            ? res.data
            : (ArrayBuffer.isView(res.data)
              ? res.data.buffer.slice(res.data.byteOffset, res.data.byteOffset + res.data.byteLength)
              : new TextEncoder().encode(typeof res.data === 'string' ? res.data : JSON.stringify(res.data || '')).buffer);
          const hdrs = res.header || {};
          resolve({
            ok: status >= 200 && status < 300,
            status,
            statusText: String(status),
            headers: {
              get(k) {
                const lk = String(k).toLowerCase();
                for (const key of Object.keys(hdrs)) {
                  if (key.toLowerCase() === lk) return hdrs[key];
                }
                return null;
              },
              forEach(cb) {
                for (const key of Object.keys(hdrs)) cb(hdrs[key], key);
              }
            },
            arrayBuffer: () => Promise.resolve(buf),
            text: () => Promise.resolve(new TextDecoder().decode(new Uint8Array(buf))),
            json: () => Promise.resolve(JSON.parse(new TextDecoder().decode(new Uint8Array(buf))))
          });
        },
        fail(err) {
          reject(new Error((err && err.errMsg) || String(err)));
        }
      });
    });
  };
}

function sha256HexFast(u8) {
  const fastSha = require('./code/vendor/fast-sha256-1.3.0.min.js');
  const digest = fastSha.hash(u8);
  let out = '';
  for (let i = 0; i < digest.length; i++) {
    out += digest[i].toString(16).padStart(2, '0');
  }
  return out;
}

function attachRemotePackSupport(host) {
  if (!remoteConfig || !remoteConfig.remoteBaseUrl) return;
  const origLoadSubpackage = host.loadSubpackage.bind(host);
  host.loadSubpackage = function (name) {
    if (name === 'assets') {
      host.log('GODOTCSX_SUBPACKAGE_ASSETS=PASS mode=remote-cdn');
      return Promise.resolve();
    }
    return origLoadSubpackage(name);
  };
  host.readPack = async function readRemotePackWithSha256Cache() {
    const fsMgr = host.api.getFileSystemManager();
    const userRoot = (host.api.env && host.api.env.USER_DATA_PATH) ? host.api.env.USER_DATA_PATH : '';
    const cacheDir = userRoot ? (userRoot + '/godotcsx_remote_cache') : '';
    const cacheFile = cacheDir ? (cacheDir + '/' + remoteConfig.pckSha256 + '.pck') : '';
    if (cacheFile) {
      try {
        const cached = fsMgr.readFileSync(cacheFile);
        const u8 = cached instanceof Uint8Array ? cached : new Uint8Array(cached);
        if (sha256HexFast(u8) === remoteConfig.pckSha256) {
          host.log('GODOTCSX_REMOTE_PCK_CACHE=HIT sha256=' + remoteConfig.pckSha256);
          return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
        }
      } catch {}
    }
    const url = remoteConfig.remoteBaseUrl.replace(/\\/+$/, '') + '/' + remoteConfig.pckFile;
    const resp = await host.platform.fetch(url);
    if (!resp || !resp.ok) {
      throw new Error('Failed to fetch remote PCK from ' + url + ' (status=' + (resp ? resp.status : 'none') + ')');
    }
    const ab = await resp.arrayBuffer();
    const u8 = new Uint8Array(ab);
    const actualSha = sha256HexFast(u8);
    if (actualSha !== remoteConfig.pckSha256) {
      throw new Error('Remote PCK SHA-256 mismatch: expected ' + remoteConfig.pckSha256 + ', got ' + actualSha);
    }
    if (cacheDir && cacheFile) {
      try { fsMgr.mkdirSync(cacheDir, true); } catch {}
      try { fsMgr.writeFileSync(cacheFile, ab); } catch {}
    }
    host.log('GODOTCSX_REMOTE_PCK_CACHE=DOWNLOAD_VERIFIED sha256=' + actualSha);
    return ab;
  };
}

function startMiniGame(platform = globalThis, options = {}) {
  const api = resolveHostApi(platform, options.api);
  platform.__GODOTCSX_PLATFORM_ID__ = options.platformId || targetPlatformId;
  installHostFetchPolyfill(platform, api);
  const host = new Stage0MiniGameHost(platform, { ...options, api, platformId: options.platformId || targetPlatformId });
  attachRemotePackSupport(host);
  return host.boot().catch(error => {
    host.fail(error);
  });
}

module.exports = { startMiniGame, remoteConfig, targetPlatformId, targetApiNamespace };
`;
}

function sumDirectoryBytes(dirPath) {
  let total = 0;
  if (!fs.existsSync(dirPath)) return 0;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) total += sumDirectoryBytes(full);
    else if (entry.isFile()) total += fs.statSync(full).size;
  }
  return total;
}

function exportWebAndWeChatFull(options) {
  const tStart = Date.now();
  const projectDir = path.resolve(String(options.project || ''));
  const projCachedWebTpl = path.join(projectDir, '.godotcsx', 'runtime-cache', 'web');
  const defaultWebTpl = fs.existsSync(path.join(projCachedWebTpl, 'template', 'godot.wasm.br'))
    ? projCachedWebTpl
    : path.join(REPO_ROOT, '.tools', 'web-full-template');
  const templateDir = path.resolve(String(options.templateDir || defaultWebTpl));
  const outputDir = path.resolve(String(options.outputDir || ''));
  const configuration = options.configuration || 'Release';
  const skipDotnetBuild = Boolean(options.skipDotnetBuild);
  const remoteUrl = options.remoteUrl ? String(options.remoteUrl).trim() : '';
  const platformSpec = getPlatformSpec(options.platform || 'wechat');
  const orientation = String(options.orientation || 'landscape').trim().toLowerCase() === 'portrait' ? 'portrait' : 'landscape';
  const appId = String(options.appId || platformSpec.placeholderAppId).trim() || platformSpec.placeholderAppId;
  const packageName = String(options.packageName || platformSpec.placeholderAppId).trim() || platformSpec.placeholderAppId;
  const maxMainMB = Number(options.maxMainMB ?? platformSpec.quotasMB.maxMainPackageMB);
  const maxGodotSubpackageMB = Number(options.maxGodotSubpackageMB ?? platformSpec.quotasMB.maxSubpackageMB);
  const maxTotalMB = Number(options.maxTotalMB ?? platformSpec.quotasMB.maxTotalPackageMB);

  if (!options.project || !fs.existsSync(projectDir)) {
    throw new Error(`Invalid --project directory: ${projectDir}`);
  }
  if (!options.outputDir) throw new Error('--output-dir is required');

  const tplSubDir = path.join(templateDir, 'template');
  for (const req of ['godot.wasm', 'godot.wasm.br', 'godot.js', 'godot.runtime.js']) {
    const p = path.join(tplSubDir, req);
    if (!fs.existsSync(p)) {
      throw new Error(`Missing full-engine template artifact: ${p}. Run tools/build-web-full-template.ps1 first.`);
    }
  }

  // Verify Brotli integrity of template godot.wasm.br
  const wasmBytes = fs.readFileSync(path.join(tplSubDir, 'godot.wasm'));
  const wasmBrBytes = fs.readFileSync(path.join(tplSubDir, 'godot.wasm.br'));
  const wasmDecompressed = zlib.brotliDecompressSync(wasmBrBytes);
  if (!wasmDecompressed.equals(wasmBytes)) {
    throw new Error('Template godot.wasm.br does not decompress identically to godot.wasm');
  }
  const wasmSha256 = sha256Hex(wasmBytes);
  const wasmBrSha256 = sha256Hex(wasmBrBytes);

  // Step 1: Build C# game assembly + Roslyn metadata (ZERO WASM rebuild!)
  const tBuildStart = Date.now();
  const csprojPath = findProjectCsproj(projectDir);
  const assemblyName = options.assemblyName ? String(options.assemblyName).trim() : inferAssemblyName(csprojPath);
  const dotnetExe = resolveDotnetExe();

  if (!skipDotnetBuild) {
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
  const builtDllPath = path.join(projectDir, 'bin', configuration, 'net10.0', `${assemblyName}.dll`);
  const fallbackDllPath = path.join(projectDir, '.godotcsx', 'bin', `${assemblyName}.dll`);
  const assemblyDllPath = fs.existsSync(builtDllPath) ? builtDllPath : fallbackDllPath;
  if (!fs.existsSync(assemblyDllPath)) {
    throw new Error(`Built game assembly not found: ${builtDllPath}`);
  }
  const dotnetBuildMs = Date.now() - tBuildStart;

  // Step 2: Pack godot.pck (project scenes + metadata + dynamic <Game>.dll + template bcl-bundle.gz)
  const tPckStart = Date.now();
  const pckEntries = collectProjectPckEntries(projectDir, templateDir, assemblyName, assemblyDllPath);
  const pckBuf = packPckV3(pckEntries);
  const pckSha256 = sha256Hex(pckBuf);
  const pckPackMs = Date.now() - tPckStart;

  // Step 3: Write Desktop Web H5 output
  const webDir = path.join(outputDir, 'web');
  fs.rmSync(webDir, { recursive: true, force: true });
  fs.mkdirSync(webDir, { recursive: true });
  fs.copyFileSync(path.join(tplSubDir, 'godot.wasm'), path.join(webDir, 'godot.wasm'));
  fs.copyFileSync(path.join(tplSubDir, 'godot.wasm.br'), path.join(webDir, 'godot.wasm.br'));
  const patchMonoCleanupStub = jsText => jsText.replace(
    /throw new Error\(["']Unsupported Mono import: mono_wasm_free_method_data["']\)/g,
    'return'
  );
  fs.writeFileSync(path.join(webDir, 'godot.js'), patchMonoCleanupStub(fs.readFileSync(path.join(tplSubDir, 'godot.js'), 'utf8')), 'utf8');
  fs.writeFileSync(path.join(webDir, 'godot.runtime.js'), patchMonoCleanupStub(fs.readFileSync(path.join(tplSubDir, 'godot.runtime.js'), 'utf8')), 'utf8');
  for (const worklet of ['godot.audio.worklet.js', 'godot.audio.position.worklet.js']) {
    const src = path.join(tplSubDir, worklet);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(webDir, worklet));
  }
  fs.writeFileSync(path.join(webDir, 'godot.pck'), pckBuf);
  fs.writeFileSync(path.join(webDir, 'index.html'), buildDesktopWebIndexHtml(assemblyName), 'utf8');

  // Step 4: Write Target MiniGame / QuickGame package (local subpackage or --remote-url CDN cache mode)
  const pkgDir = path.join(outputDir, platformSpec.outputSubdir);
  fs.rmSync(pkgDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(pkgDir, 'code', 'vendor'), { recursive: true });
  fs.mkdirSync(path.join(pkgDir, 'subpackage', 'godot'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'subpackage', 'godot', 'game.js'), "'use strict';\n", 'utf8');
  if (!remoteUrl) {
    fs.mkdirSync(path.join(pkgDir, 'subpackage', 'assets'), { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'subpackage', 'assets', 'game.js'), "'use strict';\n", 'utf8');
  }

  fs.copyFileSync(path.join(MINIGAME_SRC_DIR, 'game.js'), path.join(pkgDir, 'game.js'));
  if (platformSpec.family === 'quickgame-rpk') {
    fs.copyFileSync(path.join(MINIGAME_SRC_DIR, 'game.js'), path.join(pkgDir, 'main.js'));
  }
  fs.copyFileSync(path.join(MINIGAME_SRC_DIR, 'runtime.js'), path.join(pkgDir, 'code', 'runtime.js'));
  fs.copyFileSync(path.join(MINIGAME_SRC_DIR, 'data-patch-runtime.js'), path.join(pkgDir, 'code', 'data-patch-runtime.js'));
  fs.copyFileSync(path.join(MINIGAME_SRC_DIR, 'vendor', 'tweetnacl-1.0.3.nacl-fast.min.js'), path.join(pkgDir, 'code', 'vendor', 'tweetnacl-1.0.3.nacl-fast.min.js'));
  fs.copyFileSync(path.join(MINIGAME_SRC_DIR, 'vendor', 'fast-sha256-1.3.0.min.js'), path.join(pkgDir, 'code', 'vendor', 'fast-sha256-1.3.0.min.js'));
  for (const worklet of ['godot.audio.worklet.js', 'godot.audio.position.worklet.js']) {
    const src = path.join(tplSubDir, worklet);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(pkgDir, 'code', worklet));
  }

  // Transform godot.runtime.js factory for MiniGame CommonJS export
  const rawRuntimeJs = patchMonoCleanupStub(fs.readFileSync(path.join(tplSubDir, 'godot.runtime.js'), 'utf8'));
  let runtimeTransformed = rawRuntimeJs.replace(/^var Godot=/, 'globalThis.GodotCSXCreateModule=');
  if (runtimeTransformed === rawRuntimeJs) {
    throw new Error('Template godot.runtime.js did not contain expected "var Godot=" declaration');
  }
  const epilogue = runtimeTransformed.lastIndexOf('if(typeof exports==="object"');
  if (epilogue < 0) {
    throw new Error('Template godot.runtime.js missing Emscripten module export footer');
  }
  const multiHostPrefix = 'const wx = (typeof globalThis.wx !== "undefined" ? globalThis.wx : (globalThis.tt || globalThis.ks || globalThis.bl || globalThis.qq || globalThis.mt || globalThis.my || globalThis.qg));\n';
  runtimeTransformed = `${multiHostPrefix}${runtimeTransformed.slice(0, epilogue)}\nmodule.exports = globalThis.GodotCSXCreateModule;\n`;
  fs.writeFileSync(path.join(pkgDir, 'code', 'godot.runtime.js'), runtimeTransformed, 'utf8');

  const subpackages = remoteUrl
    ? [{ name: 'godot', root: 'subpackage/godot/' }]
    : [
        { name: 'godot', root: 'subpackage/godot/' },
        { name: 'assets', root: 'subpackage/assets/' },
      ];
  const cfgFiles = buildPlatformConfigFiles(platformSpec, {
    projectName: assemblyName,
    appId,
    packageName,
    orientation,
    subpackages,
  });
  for (const [fname, text] of Object.entries(cfgFiles)) {
    fs.writeFileSync(path.join(pkgDir, fname), text, 'utf8');
  }

  const remoteConfig = remoteUrl
    ? {
        mode: 'remote-cdn',
        remoteBaseUrl: remoteUrl,
        pckFile: 'godot.pck',
        pckSha256,
        pckSizeMB: toMB(pckBuf.length),
      }
    : {
        mode: 'local-subpackage',
        remoteBaseUrl: null,
        pckFile: 'subpackage/assets/godot.pck.bin.txt',
        pckSha256,
        pckSizeMB: toMB(pckBuf.length),
      };

  fs.writeFileSync(path.join(pkgDir, 'index.js'), buildMiniGameFullIndexJs(remoteConfig, platformSpec), 'utf8');
  fs.copyFileSync(path.join(tplSubDir, 'godot.wasm.br'), path.join(pkgDir, 'subpackage', 'godot', 'godot.wasm.br'));

  let remoteCdnPckPath = null;
  if (remoteUrl) {
    const cdnDir = path.join(outputDir, 'remote-cdn');
    fs.mkdirSync(cdnDir, { recursive: true });
    remoteCdnPckPath = path.join(cdnDir, 'godot.pck');
    fs.writeFileSync(remoteCdnPckPath, pckBuf);
  } else {
    fs.writeFileSync(path.join(pkgDir, 'subpackage', 'assets', 'godot.pck.bin.txt'), pckBuf);
  }

  // Write package-identity.js for DevTools & telemetry consistency
  const pkgIdentity = {
    schema: 1,
    platform: platformSpec.id,
    family: platformSpec.family,
    apiNamespace: platformSpec.apiNamespace,
    profile: 'full-engine-v3',
    variant: 'full-dynamic',
    moduleProfile: 'full-engine-v3',
    assemblyName,
    wasmDecompressedSha256: wasmSha256,
    wasmBrSha256,
    pckSha256,
    remoteMode: Boolean(remoteUrl),
    generatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(pkgDir, 'code', 'package-identity.js'), `'use strict';\nmodule.exports = ${JSON.stringify(pkgIdentity, null, 2)};\n`, 'utf8');

  // Build signed .rpk package for QuickGame platforms (oppo/vivo/xiaomi/huawei/honor)
  let rpkInfo = null;
  if (platformSpec.family === 'quickgame-rpk') {
    rpkInfo = buildSignedRpkPackage({
      projectDir,
      stageDir: pkgDir,
      platformId: platformSpec.id,
      packageName,
      outRpkPath: path.join(outputDir, `${packageName}.rpk`),
      privateKeyPath: options.privateKeyPath,
      certificatePath: options.certificatePath,
    });
  }

  // Measure target package sizes in MB (1 MB = 1,048,576 bytes)
  const godotSubBytes = sumDirectoryBytes(path.join(pkgDir, 'subpackage', 'godot'));
  const assetsSubBytes = remoteUrl ? 0 : sumDirectoryBytes(path.join(pkgDir, 'subpackage', 'assets'));
  const totalPkgBytes = sumDirectoryBytes(pkgDir);
  const mainPkgBytes = totalPkgBytes - godotSubBytes - assetsSubBytes;

  const sizesMB = {
    unit: 'MB (1 MB = 1,048,576 bytes)',
    godotWasmMB: toMB(wasmBytes.length),
    godotWasmBrMB: toMB(wasmBrBytes.length),
    godotPckMB: toMB(pckBuf.length),
    gameAssemblyDllMB: toMB(fs.statSync(assemblyDllPath).size),
    mainPackageMB: toMB(mainPkgBytes),
    godotSubpackageMB: toMB(godotSubBytes),
    assetsSubpackageMB: toMB(assetsSubBytes),
    totalPackageMB: toMB(totalPkgBytes),
    rpkSizeMB: rpkInfo ? rpkInfo.rpkSizeMB : null,
  };

  const budgets = {
    maxMainPackageMB: maxMainMB,
    maxGodotSubpackageMB: maxGodotSubpackageMB,
    maxTotalPackageMB: maxTotalMB,
    mainPackagePassed: sizesMB.mainPackageMB <= maxMainMB,
    godotSubpackagePassed: sizesMB.godotSubpackageMB <= maxGodotSubpackageMB,
    totalPackagePassed: sizesMB.totalPackageMB <= maxTotalMB,
    allPassed:
      sizesMB.mainPackageMB <= maxMainMB &&
      sizesMB.godotSubpackageMB <= maxGodotSubpackageMB &&
      sizesMB.totalPackageMB <= maxTotalMB,
  };

  if (!budgets.allPassed) {
    throw new Error(
      `${platformSpec.displayName} full-engine package exceeded quota: main=${sizesMB.mainPackageMB}/${maxMainMB} MB, ` +
      `godotSub=${sizesMB.godotSubpackageMB}/${maxGodotSubpackageMB} MB, total=${sizesMB.totalPackageMB}/${maxTotalMB} MB`
    );
  }

  // Write package-manifest.json inside wechat-minigame/
  const packageFiles = [];
  function walkPkg(dir, prefix) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walkPkg(full, rel);
      else if (entry.isFile()) {
        const b = fs.readFileSync(full);
        packageFiles.push({ path: rel, sizeMB: toMB(b.length), sha256: sha256Hex(b) });
      }
    }
  }
  walkPkg(pkgDir, '');
  const pkgManifest = {
    schemaVersion: 2,
    profile: 'full-engine-v3',
    variant: 'full-dynamic',
    moduleProfile: 'full-engine-v3',
    unitStandard: 'MB (1 MB = 1,048,576 bytes)',
    remoteMode: Boolean(remoteUrl),
    remoteConfig,
    sizesMB,
    budgets,
    hashes: {
      godotWasmSha256: wasmSha256,
      godotWasmBrSha256: wasmBrSha256,
      godotPckSha256: pckSha256,
    },
    packageFiles,
  };
  fs.writeFileSync(path.join(pkgDir, 'package-manifest.json'), `${JSON.stringify(pkgManifest, null, 2)}\n`, 'utf8');

  const exportManifest = {
    schemaVersion: 1,
    platform: platformSpec.id,
    family: platformSpec.family,
    apiNamespace: platformSpec.apiNamespace,
    profile: 'full-engine-v3',
    unitStandard: 'MB (1 MB = 1,048,576 bytes), ms',
    exportedAtUtc: new Date().toISOString(),
    assemblyName,
    remoteMode: Boolean(remoteUrl),
    wasmRebuilt: false,
    webDir,
    miniGameDir: pkgDir,
    wechatMiniGameDir: pkgDir,
    rpkInfo,
    remoteCdnPckPath,
    timingsMs: {
      dotnetBuildAndMetadataMs: dotnetBuildMs,
      pckPackMs,
      totalExportMs: Date.now() - tStart,
    },
    sizesMB,
    budgets,
    hashes: {
      godotWasmSha256: wasmSha256,
      godotWasmBrSha256: wasmBrSha256,
      godotPckSha256: pckSha256,
      gameAssemblySha256: sha256Hex(fs.readFileSync(assemblyDllPath)),
    },
  };
  fs.writeFileSync(path.join(outputDir, 'export-manifest.json'), `${JSON.stringify(exportManifest, null, 2)}\n`, 'utf8');
  return exportManifest;
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--project') opts.project = argv[++i];
    else if (a === '--template-dir') opts.templateDir = argv[++i];
    else if (a === '--output-dir') opts.outputDir = argv[++i];
    else if (a === '--assembly-name') opts.assemblyName = argv[++i];
    else if (a === '--configuration') opts.configuration = argv[++i];
    else if (a === '--remote-url') opts.remoteUrl = argv[++i];
    else if (a === '--max-main-mb') opts.maxMainMB = Number(argv[++i]);
    else if (a === '--max-godot-subpackage-mb') opts.maxGodotSubpackageMB = Number(argv[++i]);
    else if (a === '--max-total-mb') opts.maxTotalMB = Number(argv[++i]);
    else if (a === '--skip-dotnet-build') opts.skipDotnetBuild = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  const result = exportWebAndWeChatFull(opts);
  console.log(JSON.stringify({
    profile: result.profile,
    assemblyName: result.assemblyName,
    remoteMode: result.remoteMode,
    wasmRebuilt: result.wasmRebuilt,
    timingsMs: result.timingsMs,
    sizesMB: result.sizesMB,
    budgets: result.budgets,
    hashes: result.hashes,
  }, null, 2));
}

module.exports = {
  exportWebAndWeChatFull,
  collectProjectPckEntries,
  toMB,
  sha256Hex,
};
