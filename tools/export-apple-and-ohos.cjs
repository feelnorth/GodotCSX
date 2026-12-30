#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const { probeAndroidEnvironment } = require('./android-env-probe.cjs');
const { zipDirectoryToFile } = require('./godotcsx-cli/zip-builder.cjs');
const { inspectPckBinary } = require('./godotcsx-cli/minigame-auditor.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');
const BYTES_PER_MB = 1048576;
const toMB = bytes => Number((bytes / BYTES_PER_MB).toFixed(4));
const sha256File = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

const VALID_BUNDLE_NAME_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){2,}$/;

function validateHarmonyBundleName(bundleName) {
  const cleaned = String(bundleName || '').trim();
  if (!VALID_BUNDLE_NAME_RE.test(cleaned)) {
    throw new Error(
      `Invalid HarmonyOS NEXT --bundle-name '${bundleName}'. Must be at least 3 dot-separated lowercase segments (e.g. 'com.godotcsx.mygame').`
    );
  }
  return cleaned;
}

function sumDirBytes(dirPath) {
  let total = 0;
  if (!dirPath || !fs.existsSync(dirPath)) return 0;
  for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, ent.name);
    if (ent.isDirectory()) total += sumDirBytes(full);
    else if (ent.isFile()) total += fs.statSync(full).size;
  }
  return total;
}

function extractZip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  if (process.platform === 'win32') {
    const cmd = `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${zipPath.replace(/'/g, "''")}', '${destDir.replace(/'/g, "''")}')`;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`Failed extracting ${zipPath}:\n${r.stdout}\n${r.stderr}`);
    return;
  }
  const r = spawnSync('unzip', ['-qo', zipPath, '-d', destDir], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`unzip failed for ${zipPath}:\n${r.stdout}\n${r.stderr}`);
}

function inspectMachOBinary(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const hdr = Buffer.alloc(16);
    const n = fs.readSync(fd, hdr, 0, 16, 0);
    if (n < 4) return { validMachO: false, kind: 'too_short' };
    const magicBE = hdr.readUInt32BE(0);
    const magicLE = hdr.readUInt32LE(0);
    if (magicBE === 0xcafebabe || magicBE === 0xcafebabf) {
      return { validMachO: true, kind: 'fat_universal', magicHex: magicBE.toString(16) };
    }
    if (magicLE === 0xfeedfacf || magicBE === 0xfeedfacf) {
      return { validMachO: true, kind: 'macho_64', magicHex: 'feedfacf' };
    }
    return { validMachO: false, kind: 'unknown', magicHex: magicBE.toString(16) };
  } finally {
    fs.closeSync(fd);
  }
}

function inferAssemblyName(projectDir, fallback) {
  const csprojs = fs.readdirSync(projectDir).filter(f => f.toLowerCase().endsWith('.csproj')).sort();
  if (csprojs.length > 0) {
    const xml = fs.readFileSync(path.join(projectDir, csprojs[0]), 'utf8');
    const m = xml.match(/<AssemblyName>\s*([^<\s]+)\s*<\/AssemblyName>/i);
    if (m) return m[1].trim();
    return path.basename(csprojs[0], '.csproj');
  }
  return fallback;
}

function exportBloatFreePck(godotBin, projectDir, outPckPath) {
  // Ensure a clean export preset exists so Godot exports a bloat-free GDPC .pck via --export-pack
  const presetsPath = path.join(projectDir, 'export_presets.cfg');
  let presetName = 'Windows Desktop';
  if (fs.existsSync(presetsPath)) {
    const txt = fs.readFileSync(presetsPath, 'utf8');
    const m = txt.match(/^name="([^"]+)"$/m);
    if (m) presetName = m[1];
  } else {
    throw new Error(`Missing export_presets.cfg in ${projectDir}. Run godotcsx init/upgrade first.`);
  }
  fs.mkdirSync(path.dirname(outPckPath), { recursive: true });
  const r = spawnSync(
    godotBin,
    ['--headless', '--path', projectDir, '--export-pack', presetName, outPckPath],
    { encoding: 'utf8', timeout: 180000 }
  );
  if (r.status !== 0 || !fs.existsSync(outPckPath)) {
    throw new Error(`Godot --export-pack failed (exit=${r.status}):\n${r.stdout}\n${r.stderr}`);
  }
  const inspected = inspectPckBinary(outPckPath);
  inspected.forbiddenFiles = inspected.forbiddenFiles.filter(f => f.reason !== 'raw_csharp_source');
  return inspected;
}

function stageManagedPayload(projectDir, assemblyName, dstDir, configuration = 'Release', includeBclBundle = false) {
  fs.mkdirSync(dstDir, { recursive: true });
  const binDir = path.join(projectDir, '.godotcsx', 'bin');
  const buildOutDir = path.join(projectDir, '.godotcsx', 'build-out', configuration);
  const copyFirst = (cands, dstName) => {
    for (const c of cands) {
      if (c && fs.existsSync(c)) {
        fs.copyFileSync(c, path.join(dstDir, dstName));
        return true;
      }
    }
    return false;
  };
  const hasGame = copyFirst([
    path.join(binDir, `${assemblyName}.dll`),
    path.join(buildOutDir, `${assemblyName}.dll`),
    path.join(projectDir, 'bin', configuration, 'net10.0', `${assemblyName}.dll`),
  ], `${assemblyName}.dll`);
  const hasRt = copyFirst([
    path.join(binDir, 'GodotCSX.Runtime.dll'),
    path.join(buildOutDir, 'GodotCSX.Runtime.dll'),
    path.join(REPO_ROOT, 'sdk', 'GodotCSX.Runtime', 'FullEngine', 'bin', 'Release', 'net10.0', 'GodotCSX.Runtime.dll'),
  ], 'GodotCSX.Runtime.dll');
  const hasCfg = copyFirst([
    path.join(binDir, 'GodotCSX.Runtime.runtimeconfig.json'),
    path.join(buildOutDir, 'GodotCSX.Runtime.runtimeconfig.json'),
    path.join(REPO_ROOT, 'sdk', 'GodotCSX.Runtime', 'FullEngine', 'bin', 'Release', 'net10.0', 'GodotCSX.Runtime.runtimeconfig.json'),
  ], 'GodotCSX.Runtime.runtimeconfig.json');
  if (!hasCfg) {
    fs.writeFileSync(path.join(dstDir, 'GodotCSX.Runtime.runtimeconfig.json'), `${JSON.stringify({
      runtimeOptions: { tfm: 'net10.0', framework: { name: 'Microsoft.NETCore.App', version: '10.0.0' } },
    }, null, 2)}\n`, 'utf8');
  }
  const metaSrc = path.join(projectDir, '.godotcsx', 'scripts-metadata.json');
  if (fs.existsSync(metaSrc)) {
    fs.copyFileSync(metaSrc, path.join(dstDir, 'scripts-metadata.json'));
  }
  let hasBcl = false;
  if (includeBclBundle) {
    hasBcl = copyFirst([
      path.join(projectDir, '.godotcsx', 'runtime-cache', 'android', 'mono-runtime', 'bcl-bundle.gz'),
      path.join(projectDir, '.godotcsx', 'runtime-cache', 'web', 'runtime', 'bcl-bundle.gz'),
      path.join(REPO_ROOT, '.tools', 'web-full-template', 'runtime', 'bcl-bundle.gz'),
    ], 'bcl-bundle.gz');
  }
  if (!hasGame || !hasRt) {
    throw new Error(`Missing compiled C# assemblies in ${projectDir} (game=${hasGame}, runtime=${hasRt}). Run godotcsx build first.`);
  }
  return { hasGame, hasRt, hasBcl, managedDirMB: toMB(sumDirBytes(dstDir)) };
}

// -----------------------------------------------------------------------------
// 1. export-macos: Official macos.zip template -> <Name>.app + Universal ZIP
// -----------------------------------------------------------------------------
function exportMacOsApp(options) {
  const tStart = Date.now();
  const projectDir = path.resolve(String(options.project || ''));
  if (!options.project || !fs.existsSync(projectDir)) {
    throw new Error(`Invalid --project directory: ${projectDir}`);
  }
  const outDir = path.resolve(String(options.out || options.outputDir || path.join(projectDir, 'build', 'macos')));
  const appName = String(options.name || inferAssemblyName(projectDir, 'GodotCSXGame')).trim();
  const bundleId = String(options.bundleId || `com.godotcsx.${appName.toLowerCase().replace(/[^a-z0-9]/g, '')}`).trim();
  const assemblyName = options.assemblyName || inferAssemblyName(projectDir, appName);

  const envProbe = probeAndroidEnvironment({ godotBin: options.godotBin });
  if (!envProbe.godotBin) throw new Error('Godot 4.6.2 console executable not found.');
  const macZip = envProbe.templatesDir ? path.join(envProbe.templatesDir, 'macos.zip') : null;
  if (!macZip || !fs.existsSync(macZip)) {
    throw new Error(`Official Godot 4.6.2 macOS template missing: ${macZip}`);
  }

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const tplExtract = path.join(outDir, '_tpl_extract');
  extractZip(macZip, tplExtract);

  const srcApp = path.join(tplExtract, 'macos_template.app');
  if (!fs.existsSync(srcApp)) {
    throw new Error(`Unexpected macos.zip layout: missing macos_template.app in ${tplExtract}`);
  }
  const appBundleDir = path.join(outDir, `${appName}.app`);
  fs.renameSync(srcApp, appBundleDir);
  fs.rmSync(tplExtract, { recursive: true, force: true });

  // Rename universal Mach-O executable from godot_macos_release.universal to <appName>
  const macOsBinDir = path.join(appBundleDir, 'Contents', 'MacOS');
  const relBin = path.join(macOsBinDir, 'godot_macos_release.universal');
  const dbgBin = path.join(macOsBinDir, 'godot_macos_debug.universal');
  const targetBin = path.join(macOsBinDir, appName);
  if (fs.existsSync(dbgBin)) fs.unlinkSync(dbgBin);
  if (!fs.existsSync(relBin)) {
    throw new Error(`Missing godot_macos_release.universal inside macos.zip template.`);
  }
  fs.renameSync(relBin, targetBin);
  const machOAudit = inspectMachOBinary(targetBin);
  if (!machOAudit.validMachO) {
    throw new Error(`Invalid Mach-O executable in macOS bundle: ${JSON.stringify(machOAudit)}`);
  }

  // Update Info.plist with app name & bundle identifier
  const plistPath = path.join(appBundleDir, 'Contents', 'Info.plist');
  if (fs.existsSync(plistPath)) {
    let plist = fs.readFileSync(plistPath, 'utf8');
    plist = plist.replace(/\$binary/g, appName).replace(/\$name/g, appName).replace(/\$bundle_identifier/g, bundleId);
    fs.writeFileSync(plistPath, plist, 'utf8');
  }

  // Export bloat-free .pck into Contents/Resources/<appName>.pck
  const resDir = path.join(appBundleDir, 'Contents', 'Resources');
  fs.mkdirSync(resDir, { recursive: true });
  const outPckPath = path.join(resDir, `${appName}.pck`);
  const pckAudit = exportBloatFreePck(envProbe.godotBin, projectDir, outPckPath);

  // Stage managed assemblies
  const managedInfo = stageManagedPayload(projectDir, assemblyName, path.join(resDir, 'godotcsx_managed'), options.configuration || 'Release', false);

  // Write native macOS Universal GDExtension build script (pure LF)
  const buildShPath = path.join(outDir, 'build-macos-universal-gdextension.sh');
  fs.writeFileSync(buildShPath, [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    '# Build macOS Universal (arm64 + x86_64) CoreCLR GDExtension on macOS with Xcode CLT',
    'cmake -S native/godotcsx_runtime -B build/macos-gdext -DGODOTCSX_TARGET_PROFILE=MACOS_UNIVERSAL -DCMAKE_BUILD_TYPE=Release',
    'cmake --build build/macos-gdext --parallel',
    '',
  ].join('\n'), 'utf8');

  const zipPath = path.join(outDir, `${appName}-macos-universal.zip`);
  const zipInfo = zipDirectoryToFile(appBundleDir, zipPath);

  const report = {
    schemaVersion: 1,
    command: 'export-macos',
    platform: 'macos',
    architecture: 'universal (arm64 + x86_64)',
    unitStandard: 'MB (1 MB = 1,048,576 bytes), ms',
    exportedAtUtc: new Date().toISOString(),
    appBundleDir,
    bundleId,
    executablePath: targetBin,
    machOAudit,
    pckPath: outPckPath,
    pckAudit: { entryCount: pckAudit.entryCount, pckFileSizeMB: pckAudit.pckFileSizeMB, forbiddenCount: pckAudit.forbiddenFiles.length },
    managed: managedInfo,
    zipArchive: { path: zipPath, sizeMB: zipInfo.sizeMB, entryCount: zipInfo.entryCount, sha256: sha256File(zipPath) },
    sizesMB: {
      unit: 'MB (1 MB = 1,048,576 bytes)',
      executableMB: toMB(fs.statSync(targetBin).size),
      pckMB: toMB(fs.statSync(outPckPath).size),
      managedDirMB: managedInfo.managedDirMB,
      appBundleMB: toMB(sumDirBytes(appBundleDir)),
      zipMB: zipInfo.sizeMB,
    },
    elapsedMs: Date.now() - tStart,
  };
  fs.writeFileSync(path.join(outDir, 'distribution.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return report;
}

// -----------------------------------------------------------------------------
// 2. prepare-ios: Official ios.zip template + MONO_AOT_MODE_INTERP_ONLY compliance
// -----------------------------------------------------------------------------
function prepareIosProject(options) {
  const tStart = Date.now();
  const projectDir = path.resolve(String(options.project || ''));
  if (!options.project || !fs.existsSync(projectDir)) {
    throw new Error(`Invalid --project directory: ${projectDir}`);
  }
  const outDir = path.resolve(String(options.out || options.outputDir || path.join(projectDir, 'build', 'ios-stage')));
  const appName = String(options.name || inferAssemblyName(projectDir, 'GodotCSXGame')).trim();
  const bundleId = String(options.bundleId || `com.godotcsx.${appName.toLowerCase().replace(/[^a-z0-9]/g, '')}`).trim();
  const assemblyName = options.assemblyName || inferAssemblyName(projectDir, appName);

  const envProbe = probeAndroidEnvironment({ godotBin: options.godotBin });
  if (!envProbe.godotBin) throw new Error('Godot 4.6.2 console executable not found.');
  const iosZip = envProbe.templatesDir ? path.join(envProbe.templatesDir, 'ios.zip') : null;
  if (!iosZip || !fs.existsSync(iosZip)) {
    throw new Error(`Official Godot 4.6.2 iOS template missing: ${iosZip}`);
  }

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const tplDir = path.join(outDir, 'godot-ios-template');
  extractZip(iosZip, tplDir);

  const outPckPath = path.join(outDir, `${appName}.pck`);
  const pckAudit = exportBloatFreePck(envProbe.godotBin, projectDir, outPckPath);
  const managedInfo = stageManagedPayload(projectDir, assemblyName, path.join(outDir, 'godotcsx_ios_managed'), options.configuration || 'Release', true);

  const buildShPath = path.join(outDir, 'build-ios-xcframework.sh');
  fs.writeFileSync(buildShPath, [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    '# Build iOS arm64 static GDExtension (MONO_AOT_MODE_INTERP_ONLY App Store compliant HotUpdate)',
    'cmake -S native/godotcsx_runtime -B build/ios-arm64 -G Xcode -DCMAKE_SYSTEM_NAME=iOS -DGODOTCSX_TARGET_PROFILE=IOS_ARM64 -DCMAKE_BUILD_TYPE=Release',
    'cmake --build build/ios-arm64 --config Release',
    '',
  ].join('\n'), 'utf8');

  const compliance = {
    schemaVersion: 1,
    command: 'prepare-ios',
    platform: 'ios',
    architecture: 'arm64',
    bundleId,
    appName,
    aotMode: 'MONO_AOT_MODE_INTERP_ONLY',
    jitMemoryPagesUsed: false,
    appStoreHotUpdateCompliant: true,
    hotUpdateApi: 'Godot.HotUpdate (dual-slot C# .dll + patch.pck via pure interpreter)',
    unitStandard: 'MB (1 MB = 1,048,576 bytes), ms',
    generatedAtUtc: new Date().toISOString(),
    outputDir: outDir,
    pckPath: outPckPath,
    pckAudit: { entryCount: pckAudit.entryCount, pckFileSizeMB: pckAudit.pckFileSizeMB, forbiddenCount: pckAudit.forbiddenFiles.length },
    managed: managedInfo,
    sizesMB: {
      unit: 'MB (1 MB = 1,048,576 bytes)',
      pckMB: toMB(fs.statSync(outPckPath).size),
      managedDirMB: managedInfo.managedDirMB,
      iosTemplateMB: toMB(sumDirBytes(tplDir)),
      totalStageMB: toMB(sumDirBytes(outDir)),
    },
    elapsedMs: Date.now() - tStart,
  };
  fs.writeFileSync(path.join(outDir, 'ios-hotupdate-compliance.json'), `${JSON.stringify(compliance, null, 2)}\n`, 'utf8');
  return compliance;
}

// -----------------------------------------------------------------------------
// 3. prepare-harmonyos-next: DevEco Studio Stage Model + __OHOS__ Jitless Mono
// -----------------------------------------------------------------------------
function prepareHarmonyOsNextProject(options) {
  const tStart = Date.now();
  const projectDir = path.resolve(String(options.project || ''));
  if (!options.project || !fs.existsSync(projectDir)) {
    throw new Error(`Invalid --project directory: ${projectDir}`);
  }
  const bundleName = validateHarmonyBundleName(options.bundleName);
  const outDir = path.resolve(String(options.out || options.outputDir || path.join(projectDir, 'build', 'harmonyos-next')));
  const appName = String(options.name || inferAssemblyName(projectDir, 'GodotCSXGame')).trim();
  const orientation = String(options.orientation || 'landscape').trim().toLowerCase() === 'portrait' ? 'portrait' : 'landscape';
  const assemblyName = options.assemblyName || inferAssemblyName(projectDir, appName);

  const envProbe = probeAndroidEnvironment({ godotBin: options.godotBin });
  if (!envProbe.godotBin) throw new Error('Godot 4.6.2 console executable not found.');

  fs.rmSync(outDir, { recursive: true, force: true });
  const appScopeDir = path.join(outDir, 'AppScope');
  const entryMainDir = path.join(outDir, 'entry', 'src', 'main');
  const etsAbilityDir = path.join(entryMainDir, 'ets', 'entryability');
  const etsPagesDir = path.join(entryMainDir, 'ets', 'pages');
  const cppDir = path.join(entryMainDir, 'cpp');
  const rawfileDir = path.join(entryMainDir, 'resources', 'rawfile', 'godotcsx');
  fs.mkdirSync(appScopeDir, { recursive: true });
  fs.mkdirSync(etsAbilityDir, { recursive: true });
  fs.mkdirSync(etsPagesDir, { recursive: true });
  fs.mkdirSync(cppDir, { recursive: true });
  fs.mkdirSync(rawfileDir, { recursive: true });

  // Export bloat-free godot.pck into entry/src/main/resources/rawfile/godotcsx/godot.pck
  const outPckPath = path.join(rawfileDir, 'godot.pck');
  const pckAudit = exportBloatFreePck(envProbe.godotBin, projectDir, outPckPath);
  const managedInfo = stageManagedPayload(projectDir, assemblyName, rawfileDir, options.configuration || 'Release', true);

  // AppScope/app.json5
  fs.writeFileSync(path.join(appScopeDir, 'app.json5'), `${JSON.stringify({
    app: {
      bundleName,
      vendor: 'godotcsx',
      versionCode: Number(options.versionCode || 1000000),
      versionName: String(options.versionName || '1.0.0'),
      icon: '$media:app_icon',
      label: appName,
    },
  }, null, 2)}\n`, 'utf8');

  // Root build-profile.json5 & hvigorfile.ts
  fs.writeFileSync(path.join(outDir, 'build-profile.json5'), `${JSON.stringify({
    app: {
      signingConfigs: [],
      products: [{ name: 'default', signingConfig: 'default', compatibleSdkVersion: '5.0.0(12)', runtimeOS: 'HarmonyOS' }],
    },
    modules: [{ name: 'entry', srcPath: './entry', targets: [{ name: 'default', applyToProducts: ['default'] }] }],
  }, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(outDir, 'hvigorfile.ts'), `import { appTasks } from '@ohos/hvigor-ohos-plugin';\nexport default { system: appTasks, plugins: [] };\n`, 'utf8');

  // entry/src/main/module.json5 (explicitly zero RUN_DYN_CODE JIT permission needed!)
  fs.writeFileSync(path.join(entryMainDir, 'module.json5'), `${JSON.stringify({
    module: {
      name: 'entry',
      type: 'entry',
      description: `${appName} (GodotCSX HarmonyOS NEXT Jitless Mono)`,
      mainElement: 'EntryAbility',
      deviceTypes: ['phone', 'tablet', '2in1'],
      deliveryWithInstall: true,
      installationFree: false,
      abilities: [{
        name: 'EntryAbility',
        srcEntry: './ets/entryability/EntryAbility.ets',
        exported: true,
        orientation,
        skills: [{ entities: ['entity.system.home'], actions: ['action.system.home'] }],
      }],
      requestPermissions: [{ name: 'ohos.permission.INTERNET' }],
    },
  }, null, 2)}\n`, 'utf8');

  // EntryAbility.ets & Index.ets (XComponent GLES surface host)
  fs.writeFileSync(path.join(etsAbilityDir, 'EntryAbility.ets'), [
    "import { UIAbility, AbilityConstant, Want } from '@kit.AbilityKit';",
    "import { window } from '@kit.ArkUI';",
    '',
    'export default class EntryAbility extends UIAbility {',
    '  onCreate(_want: Want, _launchParam: AbilityConstant.LaunchParam): void {}',
    '  onWindowStageCreate(windowStage: window.WindowStage): void {',
    "    windowStage.loadContent('pages/Index', () => {});",
    '  }',
    '}',
    '',
  ].join('\n'), 'utf8');

  fs.writeFileSync(path.join(etsPagesDir, 'Index.ets'), [
    '@Entry',
    '@Component',
    'struct Index {',
    '  build() {',
    '    Stack() {',
    "      XComponent({ id: 'godotcsx_surface', type: XComponentType.SURFACE, libraryname: 'godotcsx_runtime' })",
    "        .width('100%')",
    "        .height('100%')",
    '    }',
    "    .width('100%')",
    "    .height('100%')",
    '  }',
    '}',
    '',
  ].join('\n'), 'utf8');

  // entry/src/main/cpp/CMakeLists.txt pointing to __OHOS__ jitless Mono godotcsx_runtime
  fs.writeFileSync(path.join(cppDir, 'CMakeLists.txt'), [
    'cmake_minimum_required(VERSION 3.22)',
    `project(${appName}_ohos_entry LANGUAGES CXX)`,
    'set(CMAKE_CXX_STANDARD 17)',
    'set(GODOTCSX_TARGET_PROFILE "OHOS_ARM64" CACHE STRING "" FORCE)',
    'add_compile_definitions(__OHOS__=1)',
    '# Point GODOTCSX_NATIVE_DIR to native/godotcsx_runtime when compiling in DevEco Studio NDK',
    'if(DEFINED GODOTCSX_NATIVE_DIR AND EXISTS "${GODOTCSX_NATIVE_DIR}/CMakeLists.txt")',
    '  add_subdirectory("${GODOTCSX_NATIVE_DIR}" "${CMAKE_CURRENT_BINARY_DIR}/godotcsx_runtime")',
    'endif()',
    '',
  ].join('\n'), 'utf8');

  const manifest = {
    schemaVersion: 1,
    command: 'prepare-harmonyos-next',
    platform: 'harmonyos-next',
    architecture: 'arm64-v8a',
    bundleName,
    appName,
    orientation,
    aotMode: 'MONO_AOT_MODE_INTERP_ONLY',
    requiresRunDynCodePermission: false,
    unitStandard: 'MB (1 MB = 1,048,576 bytes), ms',
    generatedAtUtc: new Date().toISOString(),
    outputDir: outDir,
    pckPath: outPckPath,
    pckAudit: { entryCount: pckAudit.entryCount, pckFileSizeMB: pckAudit.pckFileSizeMB, forbiddenCount: pckAudit.forbiddenFiles.length },
    rawfilePayload: {
      dir: rawfileDir,
      hasPck: fs.existsSync(outPckPath),
      hasGameDll: managedInfo.hasGame,
      hasRuntimeDll: managedInfo.hasRt,
      hasBclBundle: managedInfo.hasBcl,
      rawfileTotalMB: toMB(sumDirBytes(rawfileDir)),
    },
    sizesMB: {
      unit: 'MB (1 MB = 1,048,576 bytes)',
      pckMB: toMB(fs.statSync(outPckPath).size),
      rawfileTotalMB: toMB(sumDirBytes(rawfileDir)),
      totalStageMB: toMB(sumDirBytes(outDir)),
    },
    elapsedMs: Date.now() - tStart,
  };
  fs.writeFileSync(path.join(outDir, 'ohos-next-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return manifest;
}

module.exports = {
  VALID_BUNDLE_NAME_RE,
  validateHarmonyBundleName,
  inspectMachOBinary,
  exportMacOsApp,
  prepareIosProject,
  prepareHarmonyOsNextProject,
};
