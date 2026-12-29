'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { unpackPck, assertPckStripPolicy } = require('../web/editor/pck-tools.cjs');

const BYTES_PER_MB = 1048576;
const toMB = bytes => Number((bytes / BYTES_PER_MB).toFixed(3));
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function canonicalizePath(targetPath) {
  let current = path.resolve(targetPath);
  const tail = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    tail.unshift(path.basename(current));
    current = parent;
  }
  const realBase = fs.existsSync(current) ? fs.realpathSync.native(current) : current;
  return tail.length ? path.join(realBase, ...tail) : realBase;
}

function isWithinDirectory(baseDir, targetDir) {
  const relative = path.relative(canonicalizePath(baseDir), canonicalizePath(targetDir));
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function isWithinOrSame(baseDir, targetDir) {
  const b = canonicalizePath(baseDir);
  const t = canonicalizePath(targetDir);
  if (b.toLowerCase() === t.toLowerCase()) return true;
  const relative = path.relative(b, t);
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function assertNotProtectedOutputPath(packageDirectory, { workspace, tempRoot, protectedDirs = null } = {}) {
  const canonPkg = canonicalizePath(packageDirectory);
  const canonWorkspace = canonicalizePath(workspace);
  const canonTemp = canonicalizePath(tempRoot);

  const snapshotDirs = [];
  if (Array.isArray(protectedDirs)) {
    for (const d of protectedDirs) snapshotDirs.push(d);
  }
  if (process.env.GODOTCSX_PROTECTED_DIRS_SNAPSHOT) {
    let parsed;
    try {
      parsed = JSON.parse(process.env.GODOTCSX_PROTECTED_DIRS_SNAPSHOT);
    } catch (err) {
      throw new Error(`Invalid GODOTCSX_PROTECTED_DIRS_SNAPSHOT JSON: ${err.message}`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error('GODOTCSX_PROTECTED_DIRS_SNAPSHOT must be a JSON array.');
    }
    for (const d of parsed) snapshotDirs.push(d);
  }
  for (const p of snapshotDirs) {
    if (isWithinOrSame(p, canonPkg)) {
      throw new Error(`Refusing to package or clean inside protected directory: ${p}`);
    }
  }

  // Defense-in-depth: never overwrite or delete inside a completed STAGE1-015 delivery/rerun directory or any subdirectory.
  const base = isWithinDirectory(canonTemp, canonPkg) ? canonTemp : canonWorkspace;
  for (let cur = canonPkg; cur && cur.toLowerCase() !== base.toLowerCase(); cur = path.dirname(cur)) {
    const accPath = path.join(cur, 'acceptance.json');
    if (fs.existsSync(accPath) && fs.lstatSync(accPath).isFile()) {
      let wo = null;
      try {
        wo = JSON.parse(fs.readFileSync(accPath, 'utf8').replace(/^\uFEFF/, '')).workOrder;
      } catch {
        // unreadable acceptance.json under active STAGE1-015 run is still blocked below
      }
      if (wo === 'STAGE1-015' || process.env.GODOTCSX_ACTIVE_WORK_ORDER === 'stage1-015') {
        throw new Error(`Refusing to package or clean inside completed delivery directory containing acceptance.json: ${cur}`);
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
  }
}
// A manifest identifies outputs of an earlier build. It does not grant ownership
// of additional files subsequently placed in the same directory.
function assertReplaceablePackage(directory) {
  const manifestPath = path.join(directory, 'package-manifest.json');
  if (!fs.lstatSync(directory).isDirectory() || !fs.lstatSync(manifestPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('Expected a generated package directory with a regular package-manifest.json.');
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
  const files = new Set((manifest.packageFiles || []).map(file => file.path));
  for (const required of ['game.js', 'game.json', 'code/runtime.js', 'subpackage/godot/godot.wasm.br']) {
    if (!files.has(required)) throw new Error('Unrecognized mini-game package manifest.');
  }
  files.add('package-manifest.json');
  files.add('README.md');
  const directories = new Set();
  for (const file of files) {
    const parts = file.split('/');
    while (parts.length > 1) {
      parts.pop();
      directories.add(parts.join('/'));
    }
  }
  function check(dir, prefix) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (entry.isDirectory() && directories.has(name)) {
        check(path.join(dir, entry.name), name + '/');
      } else if (!entry.isFile() || !files.has(name)) {
        throw new Error(`Refusing to replace package containing an unowned entry: ${name}`);
      }
    }
  }
  check(directory, '');
}

function parseArgs(argv) {
  const positional = [];
  const options = {
    aotStrip: false,
    commercial: false,
    buildManifestPath: null,
    noBuildManifest: false,
    audioFilePath: null,
    noAudioCue: false,
    dataPatchPublicKey: null,
    dataPatchMinVersion: 0,
    maxMainPackageMB: 4.0,
    maxGodotSubpackageMB: 5.0,
    maxTotalPackageMB: 30.0,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--aot-strip') {
      options.aotStrip = true;
    } else if (arg === '--commercial') {
      options.commercial = true;
    } else if (arg === '--no-build-manifest') {
      options.noBuildManifest = true;
    } else if (arg === '--build-manifest') {
      options.buildManifestPath = argv[++i];
    } else if (arg === '--audio-file') {
      options.audioFilePath = argv[++i];
    } else if (arg === '--no-audio-cue') {
      options.noAudioCue = true;
    } else if (arg === '--data-patch-pubkey') {
      options.dataPatchPublicKey = argv[++i];
    } else if (arg === '--data-patch-min-version') {
      options.dataPatchMinVersion = Number(argv[++i]);
    } else if (arg === '--max-main-mb') {
      options.maxMainPackageMB = Number(argv[++i]);
    } else if (arg === '--max-godot-subpackage-mb') {
      options.maxGodotSubpackageMB = Number(argv[++i]);
    } else if (arg === '--max-total-mb') {
      options.maxTotalPackageMB = Number(argv[++i]);
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  for (const [name, value] of [
    ['--max-main-mb', options.maxMainPackageMB],
    ['--max-godot-subpackage-mb', options.maxGodotSubpackageMB],
    ['--max-total-mb', options.maxTotalPackageMB],
  ]) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`${name} must be a positive number.`);
    }
  }
  return { positional, options };
}

function buildWeChatMiniGamePackage(sourceDirArg, packageDirArg, options = {}) {
  if (!sourceDirArg || !packageDirArg) {
    throw new Error('Usage: node build-wechat-minigame.cjs <web-output> <package-output> [--aot-strip] [--build-manifest <path>] [--max-main-mb 4.0] [--max-godot-subpackage-mb 5.0] [--max-total-mb 30.0]');
  }
  const sourceDirectory = path.resolve(sourceDirArg);
  const packageDirectory = path.resolve(packageDirArg);
  const workspace = path.resolve(__dirname, '..', '..');
  const tempRoot = path.resolve(os.tmpdir());
  // Never inject environment credentials into the delivered acceptance package; AppID is injected ONLY into isolated DevTools copies.
  const appId = 'touristappid';

  const allowedLocation = isWithinDirectory(workspace, packageDirectory) || isWithinDirectory(tempRoot, packageDirectory);
  if (!allowedLocation) {
    throw new Error('Place the generated mini-game package in a subdirectory of this repository or system temp directory.');
  }
  assertNotProtectedOutputPath(packageDirectory, { workspace, tempRoot, protectedDirs: options.protectedDirs });

  let buildManifest = null;
  let buildManifestFile = null;
  if (!options.noBuildManifest) {
    const candidate = options.buildManifestPath
      ? path.resolve(options.buildManifestPath)
      : path.join(sourceDirectory, '..', 'build-manifest.json');
    if (options.buildManifestPath || fs.existsSync(candidate)) {
      if (!fs.existsSync(candidate)) {
        throw new Error(`Missing build manifest: ${candidate}`);
      }
      buildManifestFile = candidate;
      buildManifest = JSON.parse(fs.readFileSync(candidate, 'utf8').replace(/^\uFEFF/, ''));
    }
  }

  if (buildManifest && !buildManifest.miniGameHost) {
    throw new Error('Source build manifest does not have miniGameHost=true; rebuild with -MiniGameHost.');
  }

  let aotStrip = Boolean(options.aotStrip);
  if (buildManifest) {
    if (aotStrip && buildManifest.variant !== 'aot-strip') {
      throw new Error(`--aot-strip specified, but build-manifest.json variant is '${buildManifest.variant}'.`);
    }
    if (buildManifest.variant === 'aot-strip') {
      aotStrip = true;
      if (buildManifest.hotReloadIncluded !== false) {
        throw new Error('aot-strip build manifest must record hotReloadIncluded=false.');
      }
    }
  }
  const variant = aotStrip ? 'aot-strip' : (buildManifest?.variant || null);
  const moduleProfile = buildManifest?.moduleProfile || 'default';

  const requiredInputs = ['godot.wasm', 'godot.wasm.br', 'godot.pck', 'godot.js'];
  const hasRuntimeJsInput = fs.existsSync(path.join(sourceDirectory, 'godot.runtime.js'));
  if (buildManifest?.miniGameHost && !hasRuntimeJsInput) {
    throw new Error('Missing Web export input for MiniGameHost build: godot.runtime.js');
  }
  for (const name of requiredInputs) {
    const filePath = path.join(sourceDirectory, name);
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      throw new Error(`Missing Web export input: ${name}`);
    }
  }

  // Verify godot.wasm.br decompresses byte-for-byte to godot.wasm before packaging.
  const rawWasmBytes = fs.readFileSync(path.join(sourceDirectory, 'godot.wasm'));
  const brWasmBytes = fs.readFileSync(path.join(sourceDirectory, 'godot.wasm.br'));
  let decompressedWasmBytes;
  try {
    decompressedWasmBytes = zlib.brotliDecompressSync(brWasmBytes);
  } catch (error) {
    throw new Error(`Failed to Brotli-decompress godot.wasm.br: ${error.message}`);
  }
  const rawWasmSha = sha256(rawWasmBytes);
  const decompressedWasmSha = sha256(decompressedWasmBytes);
  if (decompressedWasmSha !== rawWasmSha || !decompressedWasmBytes.equals(rawWasmBytes)) {
    throw new Error(`godot.wasm.br decompressed SHA-256 (${decompressedWasmSha}) does not match godot.wasm (${rawWasmSha}).`);
  }

  // Verify PCK contents strictly before writing output.
  const rawPckBytes = fs.readFileSync(path.join(sourceDirectory, 'godot.pck'));
  const pckFiles = unpackPck(rawPckBytes);
  const forbiddenSources = [...pckFiles.keys()].filter(name => /\.cs$|script-exports\.json$/i.test(name));
  if (forbiddenSources.length > 0) {
    throw new Error(`PCK must not contain raw C# or export metadata: ${forbiddenSources.join(', ')}`);
  }
  if (variant) {
    assertPckStripPolicy(pckFiles, variant, null);
  } else if (aotStrip) {
    assertPckStripPolicy(pckFiles, 'aot-strip', null);
  }
  const projectGodotText = pckFiles.has('project.godot') ? pckFiles.get('project.godot').toString('utf8') : '';
  const isCommercialPck = Boolean(options.commercial) || /\bcommercial_mode\s*=\s*true\b/.test(projectGodotText);
  const entrySceneMatch = projectGodotText.match(/\bentry_scene\s*=\s*"res:\/\/([^"\r\n]+)"/);
  const commercialEntryScene = entrySceneMatch ? entrySceneMatch[1] : null;
  const containsPatchDll = pckFiles.has('hot-reload/patch.dll');
  const containsEditorScene = pckFiles.has('editor_scene.tscn');
  const containsCollectibleScene = pckFiles.has('scenes/collectible_item.tscn');
  if (aotStrip) {
    if (containsPatchDll) {
      throw new Error('aot-strip mini-game PCK must not contain hot-reload/patch.dll.');
    }
    if (isCommercialPck) {
      if (!commercialEntryScene || !pckFiles.has(commercialEntryScene)) {
        throw new Error(`Commercial aot-strip mini-game PCK missing configured entry_scene: ${commercialEntryScene || '<unset>'}`);
      }
    } else if (!containsEditorScene || !containsCollectibleScene) {
      throw new Error(`aot-strip mini-game PCK must include both editor_scene.tscn and scenes/collectible_item.tscn (editor=${containsEditorScene}, collectible=${containsCollectibleScene}).`);
    }
  }
  let scenesConvertedCleanly = true;
  for (const [sceneName, sceneBuf] of pckFiles.entries()) {
    if (sceneName.endsWith('.tscn')) {
      const sceneText = sceneBuf.toString('utf8');
      if (/\[ext_resource[^\n]*\.cs"/.test(sceneText)) {
        scenesConvertedCleanly = false;
        throw new Error(`PCK scene ${sceneName} still retains unconverted .cs ext_resource entries.`);
      }
    }
  }

  // Verify and transform Godot Emscripten JS runtime factory.
  const godotJsBytes = fs.readFileSync(path.join(sourceDirectory, 'godot.js'));
  let runtimeSourceText;
  if (hasRuntimeJsInput) {
    const runtimeRawBytes = fs.readFileSync(path.join(sourceDirectory, 'godot.runtime.js'));
    if (runtimeRawBytes.length === 0 || runtimeRawBytes.length > godotJsBytes.length || !godotJsBytes.subarray(0, runtimeRawBytes.length).equals(runtimeRawBytes)) {
      throw new Error('godot.runtime.js does not match the Emscripten prefix of godot.js.');
    }
    runtimeSourceText = runtimeRawBytes.toString('utf8');
  } else {
    runtimeSourceText = godotJsBytes.toString('utf8');
  }
  let runtime = runtimeSourceText.replace(/^var Godot=/, 'globalThis.GodotCSXCreateModule=');
  if (runtime === runtimeSourceText) {
    throw new Error('The Godot Web wrapper did not contain the expected module declaration.');
  }
  const epilogue = runtime.lastIndexOf('if(typeof exports==="object"');
  if (epilogue < 0) {
    throw new Error('The Godot Emscripten module export footer is missing.');
  }
  runtime = `${runtime.slice(0, epilogue)}\nmodule.exports = globalThis.GodotCSXCreateModule;\n`;

  if (fs.existsSync(packageDirectory)) {
    assertReplaceablePackage(packageDirectory);
    const resolvedOutput = fs.realpathSync(packageDirectory);
    const resolvedWorkspace = fs.realpathSync(workspace);
    const resolvedTemp = fs.realpathSync(tempRoot);
    if (!isWithinDirectory(resolvedWorkspace, resolvedOutput) && !isWithinDirectory(resolvedTemp, resolvedOutput)) {
      throw new Error('The resolved output directory is outside this repository and temp directory.');
    }
    fs.rmSync(resolvedOutput, { recursive: true });
  }

  for (const directory of ['code', 'code/vendor', 'subpackage/godot', 'subpackage/assets']) {
    fs.mkdirSync(path.join(packageDirectory, directory), { recursive: true });
  }
  for (const name of ['godot', 'assets']) {
    fs.writeFileSync(path.join(packageDirectory, 'subpackage', name, 'game.js'), "'use strict';\n");
  }
  for (const name of ['game.js', 'index.js', 'game.json', 'project.config.json', 'README.md']) {
    fs.copyFileSync(path.join(__dirname, name), path.join(packageDirectory, name));
  }
  const copiedGameJson = JSON.parse(fs.readFileSync(path.join(packageDirectory, 'game.json'), 'utf8'));
  if (Object.prototype.hasOwnProperty.call(copiedGameJson, 'workers')) {
    const workersDir = typeof copiedGameJson.workers === 'string' ? copiedGameJson.workers.trim() : '';
    if (!workersDir || !fs.existsSync(path.join(packageDirectory, workersDir))) {
      fs.rmSync(packageDirectory, { recursive: true, force: true });
      throw new Error('game.json must not declare an empty or non-existent "workers" directory.');
    }
  }
  fs.copyFileSync(path.join(__dirname, 'runtime.js'), path.join(packageDirectory, 'code/runtime.js'));
  fs.copyFileSync(path.join(__dirname, 'data-patch-runtime.js'), path.join(packageDirectory, 'code/data-patch-runtime.js'));
  fs.copyFileSync(path.join(__dirname, 'vendor', 'tweetnacl-1.0.3.nacl-fast.min.js'), path.join(packageDirectory, 'code/vendor/tweetnacl-1.0.3.nacl-fast.min.js'));
  fs.copyFileSync(path.join(__dirname, 'vendor', 'fast-sha256-1.3.0.min.js'), path.join(packageDirectory, 'code/vendor/fast-sha256-1.3.0.min.js'));
  fs.copyFileSync(path.join(sourceDirectory, 'godot.wasm.br'), path.join(packageDirectory, 'subpackage/godot/godot.wasm.br'));
  fs.copyFileSync(path.join(sourceDirectory, 'godot.pck'), path.join(packageDirectory, 'subpackage/assets/godot.pck.bin.txt'));
  for (const name of ['godot.audio.worklet.js', 'godot.audio.position.worklet.js']) {
    const source = path.join(sourceDirectory, name);
    if (fs.existsSync(source)) fs.copyFileSync(source, path.join(packageDirectory, 'code', name));
  }
  fs.writeFileSync(path.join(packageDirectory, 'code/godot.runtime.js'), runtime);

  // Embed Ed25519 PUBLIC key metadata ONLY (never a private key!) + monotonic floor for signed data hot-patch verification.
  const embeddedMinPatchVersion = options.dataPatchMinVersion === undefined || options.dataPatchMinVersion === null
    ? 0
    : Number(options.dataPatchMinVersion);
  if (!Number.isInteger(embeddedMinPatchVersion) || embeddedMinPatchVersion < 0) {
    fs.rmSync(packageDirectory, { recursive: true, force: true });
    throw new Error(`Invalid --data-patch-min-version (must be integer >= 0): ${options.dataPatchMinVersion}`);
  }
  let dataPatchPublicKey = {
    schema: 2,
    algorithm: 'Ed25519',
    configured: false,
    publicKeyId: null,
    publicKeyBase64: null,
    minPatchVersion: embeddedMinPatchVersion,
  };
  if (options.dataPatchPublicKey) {
    let rawPubBytes = null;
    const rawSpec = String(options.dataPatchPublicKey).trim();
    if (/PRIVATE\s+KEY/i.test(rawSpec)) {
      fs.rmSync(packageDirectory, { recursive: true, force: true });
      throw new Error('Refusing private key material in --data-patch-pubkey; supply ONLY an Ed25519 public key.');
    }
    if (fs.existsSync(rawSpec) && fs.statSync(rawSpec).isFile()) {
      const content = fs.readFileSync(rawSpec, 'utf8').trim();
      if (/PRIVATE\s+KEY/i.test(content)) {
        fs.rmSync(packageDirectory, { recursive: true, force: true });
        throw new Error(`Refusing private key file in --data-patch-pubkey: ${rawSpec}`);
      }
      if (content.includes('BEGIN PUBLIC KEY')) {
        const pubObj = crypto.createPublicKey(content);
        if (pubObj.asymmetricKeyType !== 'ed25519') {
          fs.rmSync(packageDirectory, { recursive: true, force: true });
          throw new Error(`Expected Ed25519 public key, got ${pubObj.asymmetricKeyType}`);
        }
        const der = pubObj.export({ type: 'spki', format: 'der' });
        rawPubBytes = der.subarray(der.length - 32);
      } else {
        rawPubBytes = Buffer.from(content, 'base64');
      }
    } else if (rawSpec.includes('BEGIN PUBLIC KEY')) {
      const pubObj = crypto.createPublicKey(rawSpec);
      const der = pubObj.export({ type: 'spki', format: 'der' });
      rawPubBytes = der.subarray(der.length - 32);
    } else {
      rawPubBytes = Buffer.from(rawSpec, 'base64');
    }
    if (!rawPubBytes || rawPubBytes.length !== 32) {
      fs.rmSync(packageDirectory, { recursive: true, force: true });
      throw new Error(`Ed25519 public key must decode to 32 bytes, got ${rawPubBytes ? rawPubBytes.length : 0}`);
    }
    dataPatchPublicKey = {
      schema: 2,
      algorithm: 'Ed25519',
      configured: true,
      publicKeyId: sha256(rawPubBytes).slice(0, 16),
      publicKeyBase64: rawPubBytes.toString('base64'),
      minPatchVersion: embeddedMinPatchVersion,
    };
  }
  fs.writeFileSync(
    path.join(packageDirectory, 'code/data-patch-pubkey.js'),
    `'use strict';\nconst DATA_PATCH_PUBKEY = ${JSON.stringify(dataPatchPublicKey)};\nif (typeof module === 'object' && module.exports) { module.exports = DATA_PATCH_PUBKEY; } else { globalThis.__GODOTCSX_DATA_PATCH_PUBKEY__ = DATA_PATCH_PUBKEY; }\n`,
    'utf8'
  );

  // Bundle self-authored non-music test audio cue (or explicitly supplied local audio file) in main package assets/.
  let audioAsset = {
    present: false,
    path: 'assets/stage1-test-cue.wav',
    sourceKind: 'missing',
    rawBytes: 0,
    rawMB: 0,
    sha256: null,
  };
  if (!options.noAudioCue) {
    const defaultCuePath = path.join(__dirname, 'assets', 'stage1-test-cue.wav');
    const chosenAudioSource = options.audioFilePath ? path.resolve(options.audioFilePath) : defaultCuePath;
    if (options.audioFilePath && (!fs.existsSync(chosenAudioSource) || !fs.statSync(chosenAudioSource).isFile())) {
      fs.rmSync(packageDirectory, { recursive: true, force: true });
      throw new Error(`Requested local --audio-file not found: ${chosenAudioSource}`);
    }
    if (fs.existsSync(chosenAudioSource) && fs.statSync(chosenAudioSource).isFile()) {
      const ext = path.extname(chosenAudioSource).toLowerCase() || '.wav';
      const relAudioPath = `assets/stage1-test-cue${ext}`;
      const dstAudioPath = path.join(packageDirectory, ...relAudioPath.split('/'));
      fs.mkdirSync(path.dirname(dstAudioPath), { recursive: true });
      fs.copyFileSync(chosenAudioSource, dstAudioPath);
      const audioBytes = fs.readFileSync(dstAudioPath);
      audioAsset = {
        present: true,
        path: relAudioPath,
        sourceKind: options.audioFilePath ? 'custom-local-file' : 'self-authored-pcm-wav',
        rawBytes: audioBytes.length,
        rawMB: toMB(audioBytes.length),
        sha256: sha256(audioBytes),
      };
    }
  }

  const projectConfigPath = path.join(packageDirectory, 'project.config.json');
  const projectConfig = JSON.parse(fs.readFileSync(projectConfigPath, 'utf8'));
  projectConfig.appid = appId;
  projectConfig.packOptions = {
    ignore: ['package-manifest.json', 'README.md', 'chrome-host.raw.json', 'chrome-minigame.raw.json'].map(value => ({ type: 'file', value })),
  };
  fs.writeFileSync(projectConfigPath, `${JSON.stringify(projectConfig, null, 2)}\n`);

  const generatedAt = new Date().toISOString();
  const excludedPackageFiles = new Set(['package-manifest.json', 'README.md', 'chrome-host.raw.json', 'chrome-minigame.raw.json']);
  const sourceFileNames = hasRuntimeJsInput ? [...requiredInputs, 'godot.runtime.js'] : [...requiredInputs];
  const sourceFiles = sourceFileNames.map(name => {
    const bytes = fs.readFileSync(path.join(sourceDirectory, name));
    return {
      name,
      rawBytes: bytes.length,
      rawMB: toMB(bytes.length),
      sha256: sha256(bytes),
    };
  });

  function collectPackageFiles(extraExcluded = new Set()) {
    const collected = [];
    function enumerate(directory) {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          enumerate(file);
        } else {
          const rel = path.relative(packageDirectory, file).split(path.sep).join('/');
          if (!excludedPackageFiles.has(rel) && !extraExcluded.has(rel)) {
            const bytes = fs.readFileSync(file);
            collected.push({
              path: rel,
              rawBytes: bytes.length,
              rawMB: toMB(bytes.length),
              sha256: sha256(bytes),
            });
          }
        }
      }
    }
    enumerate(packageDirectory);
    collected.sort((a, b) => a.path.localeCompare(b.path));
    return collected;
  }

  // Embed deterministic runtime package identity module (code/package-identity.js) binding the exact payload
  // fingerprint, WASM/PCK/audio SHA-256, variant, moduleProfile, and build creation timestamp (never volatile
  // packaging wall-clock time) so repackaging identical inputs remains 100% deterministic while raw console/vConsole
  // exports carry verifiable package provenance without manual editing (R1).
  const payloadFilesBeforeIdentity = collectPackageFiles(new Set(['code/package-identity.js']));
  const runtimePayloadFingerprint = sha256(
    Buffer.from(payloadFilesBeforeIdentity.map(item => `${item.path}:${item.rawBytes}:${item.sha256.toLowerCase()}`).join('\n'), 'utf8')
  );
  const packageIdentityPayload = {
    schema: 1,
    buildCreatedAt: (buildManifest && buildManifest.createdAt) || null,
    variant,
    moduleProfile,
    runtimePayloadFingerprint,
    wasmDecompressedSha256: decompressedWasmSha,
    pckSha256: sha256(rawPckBytes),
    audioAssetPath: audioAsset.present ? audioAsset.path : null,
    audioAssetSha256: audioAsset.present ? audioAsset.sha256 : null,
  };
  fs.writeFileSync(
    path.join(packageDirectory, 'code/package-identity.js'),
    `'use strict';\nconst PACKAGE_IDENTITY = ${JSON.stringify(packageIdentityPayload)};\nif (typeof module === 'object' && module.exports) { module.exports = PACKAGE_IDENTITY; } else { globalThis.__GODOTCSX_PACKAGE_IDENTITY__ = PACKAGE_IDENTITY; }\n`,
    'utf8'
  );

  const packageFiles = collectPackageFiles();
  const packageFingerprint = sha256(
    Buffer.from(packageFiles.map(item => `${item.path}:${item.rawBytes}:${item.sha256.toLowerCase()}`).join('\n'), 'utf8')
  );

  const mainPackageBytes = packageFiles.filter(item => !item.path.startsWith('subpackage/')).reduce((sum, item) => sum + item.rawBytes, 0);
  const godotSubpackageBytes = packageFiles.filter(item => item.path.startsWith('subpackage/godot/')).reduce((sum, item) => sum + item.rawBytes, 0);
  const assetsSubpackageBytes = packageFiles.filter(item => item.path.startsWith('subpackage/assets/')).reduce((sum, item) => sum + item.rawBytes, 0);
  const totalBytes = packageFiles.reduce((sum, item) => sum + item.rawBytes, 0);

  const maxMainMB = options.maxMainPackageMB ?? 4.0;
  const maxGodotMB = options.maxGodotSubpackageMB ?? 5.0;
  const maxTotalMB = options.maxTotalPackageMB ?? 30.0;
  const mainPackagePassed = mainPackageBytes <= maxMainMB * BYTES_PER_MB;
  const godotSubpackagePassed = godotSubpackageBytes <= maxGodotMB * BYTES_PER_MB;
  const totalPackagePassed = totalBytes <= maxTotalMB * BYTES_PER_MB;
  const maxGodotBytes = Math.round(maxGodotMB * BYTES_PER_MB);
  const godotSubpackageHeadroomBytes = Math.max(0, maxGodotBytes - godotSubpackageBytes);
  const godotSubpackageHeadroomMB = toMB(godotSubpackageHeadroomBytes);

  const budgetErrors = [];
  if (!mainPackagePassed) {
    budgetErrors.push(`Main package ${toMB(mainPackageBytes).toFixed(3)} MB exceeds budget ${maxMainMB.toFixed(2)} MB`);
  }
  if (!godotSubpackagePassed) {
    budgetErrors.push(`godot subpackage ${toMB(godotSubpackageBytes).toFixed(3)} MB exceeds budget ${maxGodotMB.toFixed(2)} MB`);
  }
  if (!totalPackagePassed) {
    budgetErrors.push(`Total package ${toMB(totalBytes).toFixed(3)} MB exceeds budget ${maxTotalMB.toFixed(2)} MB`);
  }
  if (budgetErrors.length > 0) {
    fs.rmSync(packageDirectory, { recursive: true, force: true });
    throw new Error(`WeChat mini-game package budget exceeded: ${budgetErrors.join('; ')}`);
  }

  const manifest = {
    unitStandard: 'MB (1 MB = 1,048,576 bytes)',
    generatedAt,
    variant,
    moduleProfile,
    aotStrip,
    miniGameHost: buildManifest ? Boolean(buildManifest.miniGameHost) : true,
    buildManifest: buildManifestFile ? path.relative(workspace, buildManifestFile).split(path.sep).join('/') : null,
    packageFingerprint,
    runtimePayloadFingerprint,
    wasmDecompressedSha256: decompressedWasmSha,
    wasmDecompressedMatchesRaw: true,
    sourceFiles,
    packageFiles,
    mainPackageBytes,
    mainPackageMB: toMB(mainPackageBytes),
    subpackageBytes: { godot: godotSubpackageBytes, assets: assetsSubpackageBytes },
    subpackageMB: { godot: toMB(godotSubpackageBytes), assets: toMB(assetsSubpackageBytes) },
    godotSubpackageBytes,
    godotSubpackageMB: toMB(godotSubpackageBytes),
    godotSubpackageHeadroomBytes,
    godotSubpackageHeadroomMB,
    assetsSubpackageBytes,
    assetsSubpackageMB: toMB(assetsSubpackageBytes),
    totalBytes,
    totalPackageMB: toMB(totalBytes),
    totalMB: toMB(totalBytes),
    budgets: {
      maxMainPackageMB: maxMainMB,
      maxGodotSubpackageMB: maxGodotMB,
      maxTotalPackageMB: maxTotalMB,
      godotSubpackageHeadroomBytes,
      godotSubpackageHeadroomMB,
      mainPackagePassed,
      godotSubpackagePassed,
      totalPackagePassed,
      allPassed: true,
    },
    pckInspection: {
      entryCount: pckFiles.size,
      containsPatchDll,
      containsCSharpSources: false,
      containsEditorScene,
      containsCollectibleScene,
      commercialMode: isCommercialPck,
      commercialEntryScene,
      scenesConvertedCleanly,
      pckSha256: sha256(rawPckBytes),
    },
    measurementExcludes: [...excludedPackageFiles, 'IDE-generated files'],
    audioAsset,
    dataPatchPublicKey,
    systemRandomSource: 'wx.getRandomValues | wx.getUserCryptoManager().getRandomValues | native crypto.getRandomValues',
    graphicsCanvas: 'wx.createCanvas() / WebGL2 context',
    validation: { chrome: 'pending', wechatDeveloperTools: 'pending', iosDevice: 'pending', androidDevice: 'pending' },
  };
  fs.writeFileSync(path.join(packageDirectory, 'package-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

if (require.main === module) {
  const { positional, options } = parseArgs(process.argv.slice(2));
  const manifest = buildWeChatMiniGamePackage(positional[0], positional[1], options);
  console.log(JSON.stringify(manifest, null, 2));
  console.error(
    `GODOTCSX_GODOT_SUBPACKAGE_HEADROOM: used=${manifest.godotSubpackageMB.toFixed(3)} MB / limit=${manifest.budgets.maxGodotSubpackageMB.toFixed(2)} MB, remaining=${manifest.godotSubpackageHeadroomMB.toFixed(3)} MB`
  );
}

module.exports = { buildWeChatMiniGamePackage, assertReplaceablePackage, BYTES_PER_MB, toMB };
