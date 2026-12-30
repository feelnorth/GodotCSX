#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const { zipDirectoryToFile, listZipEntryNames } = require('../godotcsx-cli/zip-builder.cjs');
const { ensureAndroidMonoRuntime } = require('../fetch-android-mono-runtime.cjs');
const { buildAndroidBclBundle } = require('../export-android-apk.cjs');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BYTES_PER_MB = 1048576;
const toMB = bytes => Number((bytes / BYTES_PER_MB).toFixed(4));
const sha256File = filePath => crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');

const DEFAULT_VERSION = '1.1.0';

function resolveDotnetExe() {
  const local = path.join(REPO_ROOT, '.tools', 'dotnet-10', process.platform === 'win32' ? 'dotnet.exe' : 'dotnet');
  if (fs.existsSync(local)) return local;
  if (process.env.GODOTCSX_DOTNET_ROOT) {
    const cand = path.join(process.env.GODOTCSX_DOTNET_ROOT, process.platform === 'win32' ? 'dotnet.exe' : 'dotnet');
    if (fs.existsSync(cand)) return cand;
  }
  return 'dotnet';
}

function getDotnetEnv(dotnetExe) {
  const env = { ...process.env };
  if (path.isAbsolute(dotnetExe)) {
    env.DOTNET_ROOT = path.dirname(dotnetExe);
    env.DOTNET_MULTILEVEL_LOOKUP = '0';
  }
  const nugetCache = path.join(REPO_ROOT, '.tools', 'nuget-net10');
  if (fs.existsSync(nugetCache) && !env.NUGET_PACKAGES) {
    env.NUGET_PACKAGES = nugetCache;
  }
  env.MSBUILDDISABLENODEREUSE = '1';
  env.DOTNET_CLI_USE_MSBUILD_SERVER = '0';
  return env;
}

function copyFileEnsured(src, dst) {
  if (!fs.existsSync(src)) {
    throw new Error(`Missing required source file for release packaging: ${src}`);
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

function copyDirFiltered(srcDir, dstDir, options = {}) {
  const skipNames = new Set(options.skipNames || []);
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (skipNames.has(ent.name)) continue;
    const src = path.join(srcDir, ent.name);
    const dst = path.join(dstDir, ent.name);
    if (ent.isDirectory()) copyDirFiltered(src, dst, options);
    else if (ent.isFile()) fs.copyFileSync(src, dst);
  }
}

function countAndSumDir(dirPath) {
  let files = 0;
  let bytes = 0;
  if (!fs.existsSync(dirPath)) return { files, bytes };
  function walk(d) {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        files++;
        bytes += fs.statSync(full).size;
      }
    }
  }
  walk(dirPath);
  return { files, bytes };
}

function createTarGz(sourceDir, outTarGzPath, entries) {
  fs.mkdirSync(path.dirname(path.resolve(outTarGzPath)), { recursive: true });
  if (fs.existsSync(outTarGzPath)) fs.unlinkSync(outTarGzPath);
  const args = ['-czf', path.resolve(outTarGzPath), '-C', path.resolve(sourceDir), ...entries];
  const res = spawnSync('tar', args, { encoding: 'utf8' });
  if (res.status !== 0 || !fs.existsSync(outTarGzPath)) {
    throw new Error(`tar -czf failed for ${outTarGzPath}:\n${res.stdout}\n${res.stderr}`);
  }
  return {
    tarPath: path.resolve(outTarGzPath),
    sizeMB: toMB(fs.statSync(outTarGzPath).size),
    sha256: sha256File(outTarGzPath),
  };
}

function buildInstallerManifest(version, releaseTag, nupkgFileName) {
  return {
    schemaVersion: 1,
    version,
    releaseTag,
    unitStandard: 'MB (1 MB = 1,048,576 bytes), ms',
    archives: {
      addonZip: 'godotcsx-addon.zip',
      assetLibZip: 'godotcsx-assetlib.zip',
      toolchainTarGz: 'godotcsx-toolchain.tar.gz',
      nugetPackage: nupkgFileName,
      windowsRuntimeTarGz: 'godotcsx-runtime-windows-x86_64.tar.gz',
      androidRuntimeTarGz: 'godotcsx-runtime-android.tar.gz',
      webRuntimeTarGz: 'godotcsx-runtime-web-wasm.tar.gz',
      allPlatformsRuntimeTarGz: 'godotcsx-runtime-all-platforms.tar.gz',
      checksumsFile: 'SHA256SUMS.txt',
    },
    packedAtUtc: new Date().toISOString(),
  };
}

async function packageGodotCsxRelease(options = {}) {
  const tStart = Date.now();
  const version = String(options.version || DEFAULT_VERSION).trim().replace(/^v/i, '');
  if (!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version)) {
    throw new Error(`Invalid semantic version '${version}'. Expected e.g. 1.1.0`);
  }
  const releaseTag = String(options.releaseTag || `v${version}`).trim();
  const outputDir = path.resolve(String(options.outputDir || path.join(REPO_ROOT, 'dist', 'release', releaseTag)));
  const templateDir = path.resolve(String(options.templateDir || path.join(REPO_ROOT, '.tools', 'web-full-template')));

  fs.rmSync(outputDir, { recursive: true, force: true });
  fs.mkdirSync(outputDir, { recursive: true });

  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-pack-release-'));
  const dotnetExe = resolveDotnetExe();
  const dotnetEnv = getDotnetEnv(dotnetExe);

  try {
    // -------------------------------------------------------------------------
    // 1. Pack offline NuGet package: GodotCSX.Runtime.<version>.nupkg
    // -------------------------------------------------------------------------
    const tNuget = Date.now();
    const fullRuntimeCsproj = path.join(REPO_ROOT, 'sdk', 'GodotCSX.Runtime', 'FullEngine', 'GodotCSX.FullRuntime.csproj');
    const packRes = spawnSync(
      dotnetExe,
      [
        'pack',
        fullRuntimeCsproj,
        '-c', 'Release',
        `-p:PackageVersion=${version}`,
        `-p:Version=${version}`,
        '-o', outputDir,
        '-v', 'minimal',
        '--nologo',
      ],
      { encoding: 'utf8', env: dotnetEnv }
    );
    if (packRes.status !== 0) {
      throw new Error(`dotnet pack GodotCSX.FullRuntime failed:\n${packRes.stdout}\n${packRes.stderr}`);
    }
    const nupkgFileName = `GodotCSX.Runtime.${version}.nupkg`;
    const nupkgPath = path.join(outputDir, nupkgFileName);
    if (!fs.existsSync(nupkgPath)) {
      throw new Error(`Expected NuGet package not produced: ${nupkgPath}`);
    }
    const nugetPackMs = Date.now() - tNuget;

    // -------------------------------------------------------------------------
    // 2. Publish precompiled GodotCSX.MetadataGenerator (zero source build for end-users!)
    // -------------------------------------------------------------------------
    const tMetaPub = Date.now();
    const metaProj = path.join(REPO_ROOT, 'tools', 'metadata-generator', 'GodotCSX.MetadataGenerator.csproj');
    const metaPubDir = path.join(stageRoot, 'meta-pub');
    const pubRes = spawnSync(
      dotnetExe,
      [
        'publish',
        metaProj,
        '-c', 'Release',
        '-o', metaPubDir,
        '-v', 'minimal',
        '--nologo',
      ],
      { encoding: 'utf8', env: dotnetEnv }
    );
    if (pubRes.status !== 0 || !fs.existsSync(path.join(metaPubDir, 'GodotCSX.MetadataGenerator.dll'))) {
      throw new Error(`dotnet publish MetadataGenerator failed:\n${pubRes.stdout}\n${pubRes.stderr}`);
    }
    const metaPubMs = Date.now() - tMetaPub;

    // -------------------------------------------------------------------------
    // 3. Build godotcsx-addon.zip & godotcsx-assetlib.zip (zero machine paths!)
    // -------------------------------------------------------------------------
    const installerManifest = buildInstallerManifest(version, releaseTag, nupkgFileName);
    const sdkAddonSrc = path.join(REPO_ROOT, 'sdk', 'addons', 'godotcsx_editor');

    const addonStageDir = path.join(stageRoot, 'addon-zip-root');
    const addonInnerDir = path.join(addonStageDir, 'addons', 'godotcsx_editor');
    copyDirFiltered(sdkAddonSrc, addonInnerDir, { skipNames: ['godotcsx_cli_hint.json'] });
    fs.writeFileSync(
      path.join(addonInnerDir, 'installer_manifest.json'),
      `${JSON.stringify(installerManifest, null, 2)}\n`,
      'utf8'
    );
    const addonZipPath = path.join(outputDir, 'godotcsx-addon.zip');
    const addonZipInfo = zipDirectoryToFile(addonStageDir, addonZipPath);

    const assetLibStageDir = path.join(stageRoot, 'assetlib-zip-root');
    const assetLibInnerDir = path.join(assetLibStageDir, `godotcsx-${version}`, 'addons', 'godotcsx_editor');
    copyDirFiltered(addonInnerDir, assetLibInnerDir);
    const assetLibZipPath = path.join(outputDir, 'godotcsx-assetlib.zip');
    const assetLibZipInfo = zipDirectoryToFile(assetLibStageDir, assetLibZipPath);

    // -------------------------------------------------------------------------
    // 4. Build godotcsx-toolchain.tar.gz (extracts cleanly to libs/godotcsx/...)
    // -------------------------------------------------------------------------
    const tcStageRoot = path.join(stageRoot, 'toolchain-root');
    const tcBase = path.join(tcStageRoot, 'libs', 'godotcsx');

    // 4a. CLI & required tools scripts
    const cliScripts = [
      'tools/godotcsx-cli/godotcsx-cli.cjs',
      'tools/godotcsx-cli/minigame-auditor.cjs',
      'tools/godotcsx-cli/minigame-platforms.cjs',
      'tools/godotcsx-cli/rpk-builder.cjs',
      'tools/godotcsx-cli/web-h5-packager.cjs',
      'tools/godotcsx-cli/zip-builder.cjs',
      'tools/android-env-probe.cjs',
      'tools/export-android-apk.cjs',
      'tools/audit-android-elf.cjs',
      'tools/run-android-adb-check.cjs',
      'tools/export-web-and-wechat-full.cjs',
      'tools/export-linux.cjs',
      'tools/fetch-linux-dotnet-runtime.cjs',
      'tools/export-apple-and-ohos.cjs',
      'tools/hotupdate-build.cjs',
      'tools/fetch-android-mono-runtime.cjs',
      'stage0/web/editor/pck-tools.cjs',
    ];
    for (const rel of cliScripts) {
      copyFileEnsured(path.join(REPO_ROOT, rel), path.join(tcBase, rel));
    }

    // 4b. MiniGame pure JS host/runtime/vendor scripts needed by export-minigame
    const minigameFiles = [
      'stage0/minigame/game.js',
      'stage0/minigame/project.config.json',
      'stage0/minigame/runtime.js',
      'stage0/minigame/data-patch-runtime.js',
      'stage0/minigame/vendor/tweetnacl-1.0.3.nacl-fast.min.js',
      'stage0/minigame/vendor/tweetnacl-1.0.3.LICENSE',
      'stage0/minigame/vendor/fast-sha256-1.3.0.min.js',
      'stage0/minigame/vendor/fast-sha256-1.3.0.LICENSE',
      'stage0/minigame/vendor/THIRD-PARTY-NOTICES.json',
    ];
    for (const rel of minigameFiles) {
      copyFileEnsured(path.join(REPO_ROOT, rel), path.join(tcBase, rel));
    }

    // 4c. Editor addon + GDExtension descriptor template
    copyDirFiltered(addonInnerDir, path.join(tcBase, 'sdk', 'addons', 'godotcsx_editor'));
    copyFileEnsured(
      path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'godotcsx_runtime.gdextension.template'),
      path.join(tcBase, 'native', 'godotcsx_runtime', 'godotcsx_runtime.gdextension.template')
    );
    copyFileEnsured(
      path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'CMakeLists.txt'),
      path.join(tcBase, 'native', 'godotcsx_runtime', 'CMakeLists.txt')
    );

    // 4d. Offline NuGet package
    copyFileEnsured(nupkgPath, path.join(tcBase, 'nuget', nupkgFileName));

    // 4e. Precompiled MetadataGenerator (strip .pdb for lean release toolchain)
    copyDirFiltered(metaPubDir, path.join(tcBase, 'prebuilt', 'metadata-generator'), {
      skipNames: ['GodotCSX.MetadataGenerator.pdb'],
    });
    // Also clean any nested .pdb inside metadata-generator
    for (const ent of fs.readdirSync(path.join(tcBase, 'prebuilt', 'metadata-generator'))) {
      if (ent.toLowerCase().endsWith('.pdb')) {
        fs.unlinkSync(path.join(tcBase, 'prebuilt', 'metadata-generator', ent));
      }
    }

    const tcStats = countAndSumDir(tcBase);
    const toolchainManifest = {
      schemaVersion: 1,
      mode: 'standalone',
      version,
      releaseTag,
      nugetPackageId: 'GodotCSX.Runtime',
      nugetPackageVersion: version,
      nugetPackageFile: nupkgFileName,
      nugetPackageSha256: sha256File(nupkgPath),
      metadataGeneratorRelPath: 'prebuilt/metadata-generator/GodotCSX.MetadataGenerator.dll',
      filesCount: tcStats.files + 1,
      totalSizeMB: toMB(tcStats.bytes),
      unitStandard: 'MB (1 MB = 1,048,576 bytes)',
      builtAtUtc: new Date().toISOString(),
    };
    fs.writeFileSync(
      path.join(tcBase, 'prebuilt', 'toolchain-manifest.json'),
      `${JSON.stringify(toolchainManifest, null, 2)}\n`,
      'utf8'
    );

    const toolchainTarPath = path.join(outputDir, 'godotcsx-toolchain.tar.gz');
    const toolchainTarInfo = createTarGz(tcStageRoot, toolchainTarPath, ['libs']);

    // -------------------------------------------------------------------------
    // 5. Build platform & all-platforms runtime archives (.tar.gz)
    // -------------------------------------------------------------------------
    const rtStageRoot = path.join(stageRoot, 'runtimes-root');
    const nativeBinDir = path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'bin');
    const fullRtBuildOut = path.join(REPO_ROOT, 'sdk', 'GodotCSX.Runtime', 'FullEngine', 'bin', 'Release', 'net10.0');

    // 5a. Windows x86_64 runtime
    const winStage = path.join(rtStageRoot, 'windows');
    copyFileEnsured(
      path.join(nativeBinDir, 'godotcsx_runtime.windows.template_debug.x86_64.dll'),
      path.join(winStage, 'addons', 'godotcsx_runtime', 'bin', 'godotcsx_runtime.windows.template_debug.x86_64.dll')
    );
    copyFileEnsured(
      path.join(nativeBinDir, 'godotcsx_runtime.windows.template_release.x86_64.dll'),
      path.join(winStage, 'addons', 'godotcsx_runtime', 'bin', 'godotcsx_runtime.windows.template_release.x86_64.dll')
    );
    for (const f of ['GodotCSX.Runtime.dll', 'GodotCSX.Runtime.runtimeconfig.json', 'GodotCSX.Runtime.deps.json']) {
      const src = path.join(fullRtBuildOut, f);
      if (fs.existsSync(src)) {
        copyFileEnsured(src, path.join(winStage, 'runtime', f));
      }
    }
    const winStats = countAndSumDir(winStage);
    fs.writeFileSync(
      path.join(winStage, 'runtime-manifest.json'),
      `${JSON.stringify({
        schemaVersion: 1,
        platform: 'windows-x86_64',
        version,
        releaseTag,
        filesCount: winStats.files + 1,
        uncompressedMB: toMB(winStats.bytes),
        unitStandard: 'MB (1 MB = 1,048,576 bytes)',
      }, null, 2)}\n`,
      'utf8'
    );
    const winTarInfo = createTarGz(rtStageRoot, path.join(outputDir, 'godotcsx-runtime-windows-x86_64.tar.gz'), ['windows']);

    // 5b. Android (arm64 + x86_64 16 KB aligned GDExtension + Mono native libs + prebuilt offline bcl-bundle.gz)
    const andStage = path.join(rtStageRoot, 'android');
    const andSos = [
      'libgodotcsx_runtime.android.template_debug.arm64.so',
      'libgodotcsx_runtime.android.template_release.arm64.so',
      'libgodotcsx_runtime.android.template_debug.x86_64.so',
      'libgodotcsx_runtime.android.template_release.x86_64.so',
    ];
    for (const so of andSos) {
      copyFileEnsured(
        path.join(nativeBinDir, so),
        path.join(andStage, 'addons', 'godotcsx_runtime', 'bin', so)
      );
    }
    const monoArm64 = await ensureAndroidMonoRuntime('arm64');
    const monoX64 = await ensureAndroidMonoRuntime('x86_64');
    for (const [abi, mono] of [['arm64-v8a', monoArm64], ['x86_64', monoX64]]) {
      for (const dep of ['libmonosgen-2.0.so', 'libSystem.Native.so']) {
        const srcNative = path.join(nativeBinDir, 'android', abi, dep);
        const src = fs.existsSync(srcNative) ? srcNative : path.join(mono.nativeDir, dep);
        copyFileEnsured(src, path.join(andStage, 'addons', 'godotcsx_runtime', 'bin', 'android', abi, dep));
      }
    }
    copyFileEnsured(
      path.join(fullRtBuildOut, 'GodotCSX.Runtime.dll'),
      path.join(andStage, 'runtime', 'GodotCSX.Runtime.dll')
    );
    const bclOut = path.join(andStage, 'mono-runtime', 'bcl-bundle.gz');
    const bclInfo = buildAndroidBclBundle(monoArm64, bclOut);
    fs.writeFileSync(
      path.join(andStage, 'mono-runtime', 'mono-info.json'),
      `${JSON.stringify({
        schemaVersion: 1,
        monoVersion: monoArm64.version,
        arches: ['arm64', 'x86_64'],
        bclAssemblyCount: bclInfo.assemblyCount,
        bclRawAssembliesMB: bclInfo.rawAssembliesMB,
        bclBundleGzipMB: bclInfo.bundleGzipMB,
        bclBundleSha256: bclInfo.bundleSha256,
        unitStandard: 'MB (1 MB = 1,048,576 bytes)',
      }, null, 2)}\n`,
      'utf8'
    );
    const andStats = countAndSumDir(andStage);
    fs.writeFileSync(
      path.join(andStage, 'runtime-manifest.json'),
      `${JSON.stringify({
        schemaVersion: 1,
        platform: 'android',
        arches: ['arm64', 'x86_64'],
        version,
        releaseTag,
        filesCount: andStats.files + 1,
        uncompressedMB: toMB(andStats.bytes),
        unitStandard: 'MB (1 MB = 1,048,576 bytes)',
      }, null, 2)}\n`,
      'utf8'
    );
    const andTarInfo = createTarGz(rtStageRoot, path.join(outputDir, 'godotcsx-runtime-android.tar.gz'), ['android']);

    // 5c. Web / WeChat Full-Engine Static WASM Template
    const webStage = path.join(rtStageRoot, 'web');
    const tplSub = path.join(templateDir, 'template');
    const tplRt = path.join(templateDir, 'runtime');
    for (const f of ['godot.wasm', 'godot.wasm.br', 'godot.js', 'godot.runtime.js']) {
      copyFileEnsured(path.join(tplSub, f), path.join(webStage, 'template', f));
    }
    for (const opt of ['godot.audio.worklet.js', 'godot.audio.position.worklet.js']) {
      const s = path.join(tplSub, opt);
      if (fs.existsSync(s)) copyFileEnsured(s, path.join(webStage, 'template', opt));
    }
    copyFileEnsured(path.join(tplRt, 'bcl-bundle.gz'), path.join(webStage, 'runtime', 'bcl-bundle.gz'));
    copyFileEnsured(
      path.join(tplRt, 'GodotCSX.WebTemplateHost.runtimeconfig.json'),
      path.join(webStage, 'runtime', 'GodotCSX.WebTemplateHost.runtimeconfig.json')
    );
    // Sanitize template-manifest.json to remove any local machine paths
    const rawTplManifest = JSON.parse(fs.readFileSync(path.join(templateDir, 'template-manifest.json'), 'utf8'));
    const cleanTplManifest = {
      schemaVersion: rawTplManifest.schemaVersion || 1,
      profile: rawTplManifest.profile || 'full-engine-v3',
      godotCommit: rawTplManifest.godotCommit || null,
      emscriptenVersion: rawTplManifest.emscriptenVersion || null,
      runtimeFrameworkVersion: rawTplManifest.runtimeFrameworkVersion || null,
      sizesMB: rawTplManifest.sizesMB || {},
      hashes: rawTplManifest.hashes || {},
      compliance: rawTplManifest.compliance || {},
    };
    fs.writeFileSync(path.join(webStage, 'template-manifest.json'), `${JSON.stringify(cleanTplManifest, null, 2)}\n`, 'utf8');
    const webStats = countAndSumDir(webStage);
    fs.writeFileSync(
      path.join(webStage, 'runtime-manifest.json'),
      `${JSON.stringify({
        schemaVersion: 1,
        platform: 'web-wasm',
        profile: cleanTplManifest.profile,
        version,
        releaseTag,
        filesCount: webStats.files + 1,
        uncompressedMB: toMB(webStats.bytes),
        unitStandard: 'MB (1 MB = 1,048,576 bytes)',
      }, null, 2)}\n`,
      'utf8'
    );
    const webTarInfo = createTarGz(rtStageRoot, path.join(outputDir, 'godotcsx-runtime-web-wasm.tar.gz'), ['web']);

    // 5d. All-platforms merged runtime archive
    fs.writeFileSync(
      path.join(rtStageRoot, 'all-platforms-manifest.json'),
      `${JSON.stringify({
        schemaVersion: 1,
        version,
        releaseTag,
        platforms: ['windows', 'android', 'web'],
        unitStandard: 'MB (1 MB = 1,048,576 bytes)',
      }, null, 2)}\n`,
      'utf8'
    );
    const allTarInfo = createTarGz(
      rtStageRoot,
      path.join(outputDir, 'godotcsx-runtime-all-platforms.tar.gz'),
      ['windows', 'android', 'web', 'all-platforms-manifest.json']
    );

    // -------------------------------------------------------------------------
    // 6. Generate SHA256SUMS.txt & release-manifest.json (100% MB & ms!)
    // -------------------------------------------------------------------------
    const artifactNames = [
      nupkgFileName,
      'godotcsx-addon.zip',
      'godotcsx-assetlib.zip',
      'godotcsx-toolchain.tar.gz',
      'godotcsx-runtime-windows-x86_64.tar.gz',
      'godotcsx-runtime-android.tar.gz',
      'godotcsx-runtime-web-wasm.tar.gz',
      'godotcsx-runtime-all-platforms.tar.gz',
    ];

    const artifacts = [];
    const sumLines = [];
    for (const fname of artifactNames) {
      const full = path.join(outputDir, fname);
      const sizeMB = toMB(fs.statSync(full).size);
      const sha256 = sha256File(full);
      artifacts.push({ name: fname, sizeMB, sha256 });
      sumLines.push(`${sha256}  ${fname}`);
    }

    const sha256SumsPath = path.join(outputDir, 'SHA256SUMS.txt');
    fs.writeFileSync(sha256SumsPath, `${sumLines.join('\n')}\n`, 'utf8');

    const totalArtifactsMB = Number(artifacts.reduce((acc, a) => acc + a.sizeMB, 0).toFixed(4));
    const releaseManifest = {
      schemaVersion: 1,
      command: 'pack-release',
      version,
      releaseTag,
      unitStandard: 'MB (1 MB = 1,048,576 bytes), ms',
      generatedAtUtc: new Date().toISOString(),
      outputDir,
      timingsMs: {
        nugetPackMs,
        metadataGeneratorPublishMs: metaPubMs,
        totalElapsedMs: Date.now() - tStart,
      },
      zipVerification: {
        addonEntryCount: addonZipInfo.entryCount,
        addonTopLevelPrefix: listZipEntryNames(fs.readFileSync(addonZipPath)).every(n => n.startsWith('addons/godotcsx_editor/')),
        assetLibEntryCount: assetLibZipInfo.entryCount,
        assetLibTopLevelPrefix: listZipEntryNames(fs.readFileSync(assetLibZipPath)).every(n => n.startsWith(`godotcsx-${version}/addons/godotcsx_editor/`)),
      },
      toolchainSummary: {
        filesCount: toolchainManifest.filesCount,
        uncompressedMB: toolchainManifest.totalSizeMB,
        archiveMB: toolchainTarInfo.sizeMB,
      },
      runtimeArchivesMB: {
        windowsX86_64MB: winTarInfo.sizeMB,
        androidMB: andTarInfo.sizeMB,
        webWasmMB: webTarInfo.sizeMB,
        allPlatformsMB: allTarInfo.sizeMB,
      },
      totalArtifactsMB,
      sha256SumsPath,
      artifacts,
    };

    const manifestPath = path.join(outputDir, 'release-manifest.json');
    fs.writeFileSync(manifestPath, `${JSON.stringify(releaseManifest, null, 2)}\n`, 'utf8');
    return releaseManifest;
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--version' && argv[i + 1]) opts.version = argv[++i];
    else if (a.startsWith('--version=')) opts.version = a.slice('--version='.length);
    else if (a === '--release-tag' && argv[i + 1]) opts.releaseTag = argv[++i];
    else if (a.startsWith('--release-tag=')) opts.releaseTag = a.slice('--release-tag='.length);
    else if ((a === '--output-dir' || a === '--out') && argv[i + 1]) opts.outputDir = argv[++i];
    else if (a.startsWith('--output-dir=')) opts.outputDir = a.slice('--output-dir='.length);
    else if (a.startsWith('--out=')) opts.outputDir = a.slice('--out='.length);
    else if (a === '--template-dir' && argv[i + 1]) opts.templateDir = argv[++i];
    else if (a.startsWith('--template-dir=')) opts.templateDir = a.slice('--template-dir='.length);
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  packageGodotCsxRelease(opts)
    .then(res => {
      console.log(JSON.stringify(res, null, 2));
    })
    .catch(err => {
      console.error(`[package-godotcsx-release] ERROR: ${err.message || err}`);
      process.exit(1);
    });
}

module.exports = {
  DEFAULT_VERSION,
  packageGodotCsxRelease,
  buildInstallerManifest,
};
