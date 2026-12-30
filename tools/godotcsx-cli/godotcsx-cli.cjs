#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync, spawn } = require('node:child_process');

const { probeAndroidEnvironment, detectGodotConsoleBin } = require('../android-env-probe.cjs');
const { exportAndroidApk } = require('../export-android-apk.cjs');
const { exportWebAndWeChatFull } = require('../export-web-and-wechat-full.cjs');
const { buildHotUpdatePackage } = require('../hotupdate-build.cjs');
const { exportLinuxPackage } = require('../export-linux.cjs');
const { exportMacOsApp, prepareIosProject, prepareHarmonyOsNextProject } = require('../export-apple-and-ohos.cjs');
const { runAndroidAdbCheck } = require('../run-android-adb-check.cjs');
const { exportWebH5Package, ALL_CHANNELS } = require('./web-h5-packager.cjs');
const { auditMiniGamePackage } = require('./minigame-auditor.cjs');
const {
  ALL_MINIGAME_PLATFORM_IDS,
  getPlatformSpec,
  detectDouyinDevToolsExe,
  buildDouyinLaunchUri,
} = require('./minigame-platforms.cjs');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CLI_SCRIPT_PATH = path.resolve(__filename);
const SDK_EDITOR_ADDON_DIR = path.join(REPO_ROOT, 'sdk', 'addons', 'godotcsx_editor');
const NATIVE_GDEXT_TEMPLATE = path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'godotcsx_runtime.gdextension.template');
const NATIVE_BIN_DIR = path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'bin');
const FULL_RUNTIME_CSPROJ = path.join(REPO_ROOT, 'sdk', 'GodotCSX.Runtime', 'FullEngine', 'GodotCSX.FullRuntime.csproj');
const METADATA_GEN_CSPROJ = path.join(REPO_ROOT, 'tools', 'metadata-generator', 'GodotCSX.MetadataGenerator.csproj');
const DEFAULT_WEB_TEMPLATE_DIR = path.join(REPO_ROOT, '.tools', 'web-full-template');

const BYTES_PER_MB = 1048576;
const toMB = bytes => Number((bytes / BYTES_PER_MB).toFixed(4));
const sha256File = filePath => crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');

const STAGE3_SUBCOMMANDS = Object.freeze([
  'init',
  'install-runtime',
  'upgrade',
  'doctor',
  'new-script',
  'build',
  'codegen',
  'export-windows',
  'export-android',
  'export-web-h5',
  'export-minigame',
  'hotupdate-build',
  'audit-minigame',
  'open-devtools',
]);

const STAGE4_SUBCOMMANDS = Object.freeze([
  'pack-release',
  'export-linux',
  'export-macos',
  'prepare-ios',
  'prepare-harmonyos-next',
  'android-run',
]);

const ALL_SUBCOMMANDS = Object.freeze([
  ...STAGE3_SUBCOMMANDS,
  ...STAGE4_SUBCOMMANDS,
]);

const MANAGED_EXCLUDE_RULES = [
  'bin/*',
  'bin/**',
  'obj/*',
  'obj/**',
  '.godotcsx/*',
  '.godotcsx/**',
  'libs/godotcsx/*',
  'libs/godotcsx/**',
  'addons/godotcsx_editor/*',
  'addons/godotcsx_editor/**',
  'tools_check/*',
  'NuGet.Config',
  '*.nupkg',
  '*.pdb',
  '*.rpk',
  '*.pem',
  '*.key',
  '*.keystore',
  '*.jks',
  '*.idsig',
  '*.csproj',
  '*.sln',
  '*.exp',
  '*.lib',
];

function detectToolchainMode(projectDir) {
  const repoManifestPath = path.join(REPO_ROOT, 'prebuilt', 'toolchain-manifest.json');
  if (fs.existsSync(repoManifestPath)) {
    try {
      return {
        standalone: true,
        toolchainRoot: REPO_ROOT,
        manifest: JSON.parse(fs.readFileSync(repoManifestPath, 'utf8')),
      };
    } catch {}
  }
  if (projectDir) {
    const projToolchainRoot = path.join(projectDir, 'libs', 'godotcsx');
    const projManifestPath = path.join(projToolchainRoot, 'prebuilt', 'toolchain-manifest.json');
    if (fs.existsSync(projManifestPath)) {
      try {
        return {
          standalone: true,
          toolchainRoot: projToolchainRoot,
          manifest: JSON.parse(fs.readFileSync(projManifestPath, 'utf8')),
        };
      } catch {}
    }
  }
  return {
    standalone: false,
    toolchainRoot: REPO_ROOT,
    manifest: null,
  };
}

function writeStandaloneNugetConfig(projectDir, options = {}) {
  const cfgPath = path.join(projectDir, 'NuGet.Config');
  const onlineLine = options.allowOnlineNuget
    ? '\n    <add key="nuget.org" value="https://api.nuget.org/v3/index.json" />'
    : '';
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <packageSources>
    <clear />
    <add key="GodotCSXLocal" value="./libs/godotcsx/nuget" />${onlineLine}
  </packageSources>
</configuration>
`;
  fs.writeFileSync(cfgPath, xml, 'utf8');
  return cfgPath;
}

function parseSha256Sums(sumsPath) {
  if (!fs.existsSync(sumsPath)) {
    throw new Error(`Missing SHA256SUMS.txt in cache directory: ${sumsPath}`);
  }
  const map = new Map();
  const lines = fs.readFileSync(sumsPath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (!m) continue;
    map.set(m[2].trim(), m[1].toLowerCase());
  }
  return map;
}

function verifyCacheArchives(cacheDir, requiredFiles) {
  const sumsPath = path.join(cacheDir, 'SHA256SUMS.txt');
  const sums = parseSha256Sums(sumsPath);
  const verified = [];
  for (const fname of requiredFiles) {
    const expected = sums.get(fname);
    if (!expected) {
      throw new Error(`SHA256SUMS.txt is missing required archive entry '${fname}' in ${cacheDir}`);
    }
    const full = path.join(cacheDir, fname);
    if (!fs.existsSync(full)) {
      throw new Error(`Missing cached archive '${fname}' in ${cacheDir}`);
    }
    const actual = sha256File(full);
    if (actual !== expected) {
      throw new Error(`SHA-256 verification failed for '${fname}': expected ${expected}, got ${actual}`);
    }
    verified.push({
      file: fname,
      sha256: actual,
      sizeMB: toMB(fs.statSync(full).size),
    });
  }
  return verified;
}

function extractTarGzToDir(archivePath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const res = spawnSync('tar', ['-xzf', path.resolve(archivePath), '-C', path.resolve(destDir)], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`tar -xzf failed for ${archivePath}:\n${res.stdout}\n${res.stderr}`);
  }
}

function resolveDotnetRootFromExe(dotnetExe) {
  if (path.isAbsolute(dotnetExe)) return path.dirname(dotnetExe);
  if (process.env.GODOTCSX_DOTNET_ROOT && fs.existsSync(process.env.GODOTCSX_DOTNET_ROOT)) {
    return process.env.GODOTCSX_DOTNET_ROOT;
  }
  if (process.env.DOTNET_ROOT && fs.existsSync(process.env.DOTNET_ROOT)) {
    return process.env.DOTNET_ROOT;
  }
  const locator = process.platform === 'win32' ? 'where.exe' : 'which';
  const loc = spawnSync(locator, ['dotnet'], { encoding: 'utf8' });
  if (loc.status === 0) {
    const first = (loc.stdout || '').split(/\r?\n/).map(s => s.trim()).find(Boolean);
    if (first && fs.existsSync(first)) return path.dirname(first);
  }
  return '';
}

function ensureStandaloneRuntimeConfig(dstCfgPath) {
  const cfg = {
    runtimeOptions: {
      tfm: 'net10.0',
      framework: {
        name: 'Microsoft.NETCore.App',
        version: '10.0.0',
      },
    },
  };
  fs.mkdirSync(path.dirname(dstCfgPath), { recursive: true });
  fs.writeFileSync(dstCfgPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  return dstCfgPath;
}

function sanitizeIdentifier(rawName, fallback = 'GodotCSXGame') {
  const cleaned = String(rawName || '')
    .trim()
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map(part => part[0].toUpperCase() + part.slice(1))
    .join('');
  if (!cleaned) return fallback;
  return /^[0-9]/.test(cleaned) ? `Game${cleaned}` : cleaned;
}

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
  env.DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER = '1';
  env.UseSharedCompilation = 'false';
  return env;
}

function detectWeChatDevToolsCli() {
  const candidates = [];
  if (process.env.GODOTCSX_WECHAT_DEVTOOLS_CLI) candidates.push(process.env.GODOTCSX_WECHAT_DEVTOOLS_CLI);
  if (process.platform === 'win32') {
    for (let code = 67; code <= 90; code++) {
      const drv = `${String.fromCharCode(code)}:\\`;
      try {
        if (!fs.existsSync(drv)) continue;
      } catch {
        continue;
      }
      candidates.push(path.join(drv, 'Program Files (x86)', 'Tencent', '微信web开发者工具', 'cli.bat'));
      candidates.push(path.join(drv, 'Program Files', 'Tencent', '微信web开发者工具', 'cli.bat'));
      candidates.push(path.join(drv, 'soft', '微信开发工具', '微信web开发者工具', 'cli.bat'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/wechatwebdevtools.app/Contents/MacOS/cli');
  }
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return path.resolve(c);
  }
  return null;
}

function copyDirRecursive(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) copyDirRecursive(src, dst);
    else if (entry.isFile()) fs.copyFileSync(src, dst);
  }
}

function sumDirectoryBytes(dirPath) {
  let total = 0;
  if (!dirPath || !fs.existsSync(dirPath)) return 0;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) total += sumDirectoryBytes(full);
    else if (entry.isFile()) total += fs.statSync(full).size;
  }
  return total;
}

function findProjectCsproj(projectDir) {
  const entries = fs.readdirSync(projectDir, { withFileTypes: true });
  const csprojs = entries
    .filter(e => e.isFile() && e.name.toLowerCase().endsWith('.csproj'))
    .map(e => e.name)
    .sort();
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

function ensureFullRuntimeBuilt(dotnetExe, projectDir, stageOutDir) {
  if (projectDir) {
    const cachedDll = path.join(projectDir, '.godotcsx', 'runtime-cache', 'windows', 'runtime', 'GodotCSX.Runtime.dll');
    const cachedCfg = path.join(projectDir, '.godotcsx', 'runtime-cache', 'windows', 'runtime', 'GodotCSX.Runtime.runtimeconfig.json');
    if (fs.existsSync(cachedDll)) {
      if (!fs.existsSync(cachedCfg)) ensureStandaloneRuntimeConfig(cachedCfg);
      return { rtDll: cachedDll, rtCfg: cachedCfg };
    }
    const projBinDll = path.join(projectDir, '.godotcsx', 'bin', 'GodotCSX.Runtime.dll');
    const projBinCfg = path.join(projectDir, '.godotcsx', 'bin', 'GodotCSX.Runtime.runtimeconfig.json');
    if (fs.existsSync(projBinDll)) {
      if (!fs.existsSync(projBinCfg)) ensureStandaloneRuntimeConfig(projBinCfg);
      return { rtDll: projBinDll, rtCfg: projBinCfg };
    }
    if (stageOutDir) {
      const stageDll = path.join(stageOutDir, 'GodotCSX.Runtime.dll');
      if (fs.existsSync(stageDll)) {
        const genCfg = path.join(projectDir, '.godotcsx', 'bin', 'GodotCSX.Runtime.runtimeconfig.json');
        ensureStandaloneRuntimeConfig(genCfg);
        return { rtDll: stageDll, rtCfg: genCfg };
      }
    }
  }
  const env = getDotnetEnv(dotnetExe);
  const rtDll = path.join(REPO_ROOT, 'sdk', 'GodotCSX.Runtime', 'FullEngine', 'bin', 'Release', 'net10.0', 'GodotCSX.Runtime.dll');
  const rtCfg = path.join(REPO_ROOT, 'sdk', 'GodotCSX.Runtime', 'FullEngine', 'bin', 'Release', 'net10.0', 'GodotCSX.Runtime.runtimeconfig.json');
  if (!fs.existsSync(rtDll) || !fs.existsSync(rtCfg)) {
    const res = spawnSync(dotnetExe, ['build', FULL_RUNTIME_CSPROJ, '-c', 'Release', '-v', 'minimal'], { encoding: 'utf8', env });
    if (res.status !== 0) {
      throw new Error(`GodotCSX.FullRuntime build failed:\n${res.stdout}\n${res.stderr}`);
    }
  }
  return { rtDll, rtCfg };
}

function ensureMetadataGeneratorBuilt(dotnetExe, projectDir) {
  const prebuiltRepo = path.join(REPO_ROOT, 'prebuilt', 'metadata-generator', 'GodotCSX.MetadataGenerator.dll');
  if (fs.existsSync(prebuiltRepo)) return prebuiltRepo;
  if (projectDir) {
    const prebuiltProj = path.join(projectDir, 'libs', 'godotcsx', 'prebuilt', 'metadata-generator', 'GodotCSX.MetadataGenerator.dll');
    if (fs.existsSync(prebuiltProj)) return prebuiltProj;
  }
  const env = getDotnetEnv(dotnetExe);
  const metaDll = path.join(REPO_ROOT, 'tools', 'metadata-generator', 'bin', 'Release', 'net10.0', 'GodotCSX.MetadataGenerator.dll');
  if (!fs.existsSync(metaDll)) {
    const res = spawnSync(dotnetExe, ['build', METADATA_GEN_CSPROJ, '-c', 'Release', '-v', 'minimal'], { encoding: 'utf8', env });
    if (res.status !== 0) {
      throw new Error(`MetadataGenerator build failed:\n${res.stdout}\n${res.stderr}`);
    }
  }
  return metaDll;
}

function formatCsprojReference(projectDir) {
  const tcMode = detectToolchainMode(projectDir);
  if (tcMode.standalone) {
    const pkgVer = (tcMode.manifest && (tcMode.manifest.nugetPackageVersion || tcMode.manifest.version)) || '1.1.0';
    return `    <PackageReference Include="GodotCSX.Runtime" Version="${pkgVer}" />`;
  }
  if (fs.existsSync(FULL_RUNTIME_CSPROJ)) {
    const rel = path.relative(projectDir, FULL_RUNTIME_CSPROJ);
    const usePath = (!path.isAbsolute(rel) && rel.split(path.sep).length <= 8) ? rel : FULL_RUNTIME_CSPROJ;
    return `    <ProjectReference Include="${usePath}" />`;
  }
  return '    <Reference Include="GodotCSX.Runtime"><HintPath>.godotcsx\\bin\\GodotCSX.Runtime.dll</HintPath></Reference>';
}

function buildCsprojContent(projectDir, assemblyName) {
  const tcMode = detectToolchainMode(projectDir);
  const restorePathLine = tcMode.standalone
    ? '\n    <RestorePackagesPath>.godotcsx\\nuget-packages</RestorePackagesPath>'
    : '';
  return `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <AssemblyName>${assemblyName}</AssemblyName>
    <RootNamespace>${assemblyName}</RootNamespace>
    <Nullable>enable</Nullable>
    <ImplicitUsings>disable</ImplicitUsings>
    <LangVersion>13.0</LangVersion>
    <DebugType>portable</DebugType>${restorePathLine}
    <DefaultItemExcludes>$(DefaultItemExcludes);addons\\**;libs\\**;build\\**;dist\\**;export_templates\\**;.godot\\**;.godotcsx\\**;tools_check\\**</DefaultItemExcludes>
  </PropertyGroup>
  <ItemGroup>
${formatCsprojReference(projectDir)}
  </ItemGroup>
  <ItemGroup>
    <Compile Include=".godotcsx\\generated\\**\\*.g.cs" Condition="Exists('.godotcsx\\generated')" />
  </ItemGroup>
</Project>
`;
}

function buildManagedExportPresetsCfg(assemblyName, packageId) {
  const pkg = packageId || `com.godotcsx.${assemblyName.toLowerCase().replace(/[^a-z0-9]/g, '')}`;
  const commonExclude = MANAGED_EXCLUDE_RULES.join(',');
  return `[preset.0]

name="Windows Desktop"
platform="Windows Desktop"
runnable=true
dedicated_server=false
custom_features=""
export_filter="all_resources"
include_filter=".godotcsx/scripts-metadata.json,.godotcsx/bin/*.dll,.godotcsx/bin/*.runtimeconfig.json,scripts/*.cs"
exclude_filter="${commonExclude},addons/godotcsx_runtime/bin/*.so,addons/godotcsx_runtime/bin/android/*,*.wasm,*.wasm.br"
export_path=""
patches=PackedStringArray()
encryption_include_filters=""
encryption_exclude_filters=""
seed=0
encrypt_pck=false
encrypt_directory=false
script_export_mode=2

[preset.0.options]

custom_template/debug=""
custom_template/release=""
debug/export_console_wrapper=2
binary_format/embed_pck=false
texture_format/s3tc_bptc=true
texture_format/etc2_astc=false
binary_format/architecture="x86_64"
codesign/enable=false

[preset.1]

name="Android"
platform="Android"
runnable=true
advanced_options=false
dedicated_server=false
custom_features=""
export_filter="all_resources"
include_filter="godotcsx_android/*,scripts/*.cs,data/*"
exclude_filter="${commonExclude},addons/godotcsx_runtime/bin/*.dll,*.wasm,*.wasm.br"
export_path=""
patches=PackedStringArray()
encryption_include_filters=""
encryption_exclude_filters=""
seed=0
encrypt_pck=false
encrypt_directory=false
script_export_mode=2

[preset.1.options]

custom_template/debug=""
custom_template/release=""
gradle_build/use_gradle_build=false
gradle_build/export_format=0
architectures/armeabi-v7a=false
architectures/arm64-v8a=true
architectures/x86=false
architectures/x86_64=false
version/code=1
version/name="1.0.0"
package/unique_name="${pkg}"
package/name="${assemblyName}"
package/signed=true
permissions/internet=true

[preset.2]

name="Web"
platform="Web"
runnable=true
dedicated_server=false
custom_features=""
export_filter="all_resources"
include_filter="scripts/*.cs,data/*"
exclude_filter="${commonExclude},addons/godotcsx_runtime/bin/*,addons/godotcsx_runtime/bin/**"
export_path=""
patches=PackedStringArray()
encryption_include_filters=""
encryption_exclude_filters=""
seed=0
encrypt_pck=false
encrypt_directory=false
script_export_mode=2

[preset.2.options]

custom_template/debug=""
custom_template/release=""
variant/extensions_support=false
variant/thread_support=false
vram_texture_compression/for_desktop=true
vram_texture_compression/for_mobile=true
`;
}

function buildVscodeConfigs(projectDir, options = {}) {
  const tcMode = detectToolchainMode(projectDir);
  const godotBin = tcMode.standalone
    ? '${env:GODOT_EDITOR}'
    : (options.godotBin || detectGodotConsoleBin() || '${env:GODOT_EDITOR}');
  const dotnetExe = resolveDotnetExe();
  const dotnetRoot = tcMode.standalone
    ? '${env:GODOTCSX_DOTNET_ROOT}'
    : (path.isAbsolute(dotnetExe) ? path.dirname(dotnetExe) : '${env:GODOTCSX_DOTNET_ROOT}');
  let cliArg;
  if (tcMode.standalone) {
    cliArg = '${workspaceFolder}/libs/godotcsx/tools/godotcsx-cli/godotcsx-cli.cjs';
  } else {
    const relCli = path.relative(projectDir, CLI_SCRIPT_PATH);
    cliArg = (!path.isAbsolute(relCli) && relCli.split(path.sep).length <= 6)
      ? `\${workspaceFolder}/${relCli.replace(/\\/g, '/')}`
      : CLI_SCRIPT_PATH.replace(/\\/g, '/');
  }

  const launchJson = {
    version: '0.2.0',
    configurations: [
      {
        name: 'GodotCSX: Launch & Debug (F5)',
        type: 'coreclr',
        request: 'launch',
        preLaunchTask: 'godotcsx: build',
        program: godotBin,
        args: ['--path', '${workspaceFolder}'],
        cwd: '${workspaceFolder}',
        stopAtEntry: false,
        justMyCode: false,
        console: 'internalConsole',
        env: {
          GODOTCSX_DOTNET_ROOT: dotnetRoot,
        },
      },
      {
        name: 'GodotCSX: Attach to Running Godot',
        type: 'coreclr',
        request: 'attach',
        processId: '${command:pickProcess}',
        justMyCode: false,
      },
    ],
  };

  const tasksJson = {
    version: '2.0.0',
    tasks: [
      {
        label: 'godotcsx: build',
        type: 'shell',
        command: 'node',
        args: [cliArg, 'build', '--project', '${workspaceFolder}', '--configuration', 'Debug'],
        options: { cwd: '${workspaceFolder}' },
        group: { kind: 'build', isDefault: true },
        problemMatcher: '$msCompile',
        presentation: { reveal: 'silent', panel: 'shared' },
      },
      {
        label: 'godotcsx: watch (HMR)',
        type: 'shell',
        command: 'node',
        args: [cliArg, 'build', '--project', '${workspaceFolder}', '--configuration', 'Debug', '--watch'],
        options: { cwd: '${workspaceFolder}' },
        isBackground: true,
        problemMatcher: '$msCompile',
      },
      {
        label: 'godotcsx: codegen',
        type: 'shell',
        command: 'node',
        args: [cliArg, 'codegen', '--project', '${workspaceFolder}'],
        options: { cwd: '${workspaceFolder}' },
        problemMatcher: [],
      },
    ],
  };

  return { launchJson, tasksJson };
}

function writeEditorAddonToProject(projectDir) {
  if (!fs.existsSync(SDK_EDITOR_ADDON_DIR)) {
    throw new Error(`Missing SDK editor plugin directory: ${SDK_EDITOR_ADDON_DIR}`);
  }
  const destDir = path.join(projectDir, 'addons', 'godotcsx_editor');
  copyDirRecursive(SDK_EDITOR_ADDON_DIR, destDir);
  const tcMode = detectToolchainMode(projectDir);
  const hintPath = path.join(destDir, 'godotcsx_cli_hint.json');
  if (tcMode.standalone) {
    // Standalone projects resolve ./libs/godotcsx/tools/godotcsx-cli/godotcsx-cli.cjs directly with zero machine paths
    if (fs.existsSync(hintPath)) {
      try { fs.unlinkSync(hintPath); } catch {}
    }
  } else {
    const hint = {
      schemaVersion: 1,
      cliPath: CLI_SCRIPT_PATH.replace(/\\/g, '/'),
      repoRoot: REPO_ROOT.replace(/\\/g, '/'),
    };
    fs.writeFileSync(hintPath, `${JSON.stringify(hint, null, 2)}\n`, 'utf8');
  }
  return destDir;
}

function readOwnershipFile(projectDir) {
  const p = path.join(projectDir, '.godotcsx', 'runtime-ownership.json');
  if (!fs.existsSync(p)) {
    return { schemaVersion: 1, files: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.files && typeof parsed.files === 'object') {
      return parsed;
    }
  } catch {}
  return { schemaVersion: 1, files: {} };
}

function writeOwnershipFile(projectDir, ownership) {
  const p = path.join(projectDir, '.godotcsx', 'runtime-ownership.json');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  ownership.updatedAtUtc = new Date().toISOString();
  fs.writeFileSync(p, `${JSON.stringify(ownership, null, 2)}\n`, 'utf8');
}

function assertManagedWriteAllowed(projectDir, relPath, ownership, force) {
  const fullPath = path.join(projectDir, relPath);
  if (!fs.existsSync(fullPath)) return;
  if (force) return;
  const normKey = relPath.replace(/\\/g, '/');
  const rec = ownership.files[normKey];
  if (!rec || !rec.sha256) {
    throw new Error(`Refusing to overwrite unmanaged file '${normKey}' (pass --force to override).`);
  }
  const currentSha = sha256File(fullPath);
  if (currentSha !== rec.sha256) {
    throw new Error(`Refusing to overwrite locally modified runtime file '${normKey}' (pass --force to override).`);
  }
}

function copyManagedFile(projectDir, srcPath, relDstPath, ownership, force, platformTag) {
  const normKey = relDstPath.replace(/\\/g, '/');
  assertManagedWriteAllowed(projectDir, normKey, ownership, force);
  const dstFull = path.join(projectDir, normKey);
  fs.mkdirSync(path.dirname(dstFull), { recursive: true });
  fs.copyFileSync(srcPath, dstFull);
  const sha = sha256File(dstFull);
  const sizeMB = toMB(fs.statSync(dstFull).size);
  ownership.files[normKey] = {
    managedBy: 'godotcsx-cli',
    platform: platformTag,
    sha256: sha,
    sizeMB,
    installedAtUtc: new Date().toISOString(),
  };
  return { path: normKey, sizeMB, sha256: sha, platform: platformTag };
}

function writeManagedJson(projectDir, relDstPath, obj, ownership, force, platformTag) {
  const normKey = relDstPath.replace(/\\/g, '/');
  assertManagedWriteAllowed(projectDir, normKey, ownership, force);
  const dstFull = path.join(projectDir, normKey);
  fs.mkdirSync(path.dirname(dstFull), { recursive: true });
  fs.writeFileSync(dstFull, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  const sha = sha256File(dstFull);
  const sizeMB = toMB(fs.statSync(dstFull).size);
  ownership.files[normKey] = {
    managedBy: 'godotcsx-cli',
    platform: platformTag,
    sha256: sha,
    sizeMB,
    installedAtUtc: new Date().toISOString(),
  };
  return { path: normKey, sizeMB, sha256: sha, platform: platformTag };
}

function parsePlatformsOption(raw) {
  const token = String(raw || 'host').trim().toLowerCase();
  if (token === 'all') return ['windows', 'android', 'web'];
  if (token === 'host') {
    if (process.platform === 'win32') return ['windows'];
    return ['windows'];
  }
  const list = token.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  const valid = new Set(['windows', 'android', 'web']);
  for (const p of list) {
    if (!valid.has(p)) {
      throw new Error(`Unsupported platform '${p}' in --platforms. Expected host|windows,android,web|all.`);
    }
  }
  return [...new Set(list)];
}

function ensureExtensionListRegistered(projectDir) {
  const extListPath = path.join(projectDir, '.godot', 'extension_list.cfg');
  const gdextRes = 'res://addons/godotcsx_runtime/godotcsx_runtime.gdextension';
  fs.mkdirSync(path.dirname(extListPath), { recursive: true });
  const existingLines = fs.existsSync(extListPath)
    ? fs.readFileSync(extListPath, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    : [];
  if (!existingLines.includes(gdextRes)) {
    existingLines.push(gdextRes);
    fs.writeFileSync(extListPath, `${existingLines.join('\n')}\n`, 'utf8');
  }
}

function resolveCacheDirForInstall(options, releaseTag) {
  if (options.cacheDir) return path.resolve(String(options.cacheDir));
  if (process.env.GODOTCSX_CACHE_DIR) return path.resolve(process.env.GODOTCSX_CACHE_DIR);
  if (releaseTag) return path.join(os.homedir(), '.godotcsx', 'cache', releaseTag);
  return '';
}

function isPlatformAlreadyInstalledUnmodified(projectDir, ownership, platforms, releaseTag) {
  if (!ownership || !ownership.files) return false;
  if (releaseTag && ownership.releaseTag !== releaseTag) return false;
  const needed = new Set(['common', ...platforms]);
  const matchingEntries = Object.entries(ownership.files).filter(([, rec]) => rec && needed.has(rec.platform));
  if (matchingEntries.length === 0) return false;
  for (const p of platforms) {
    if (!matchingEntries.some(([, rec]) => rec.platform === p)) return false;
  }
  for (const [relPath, rec] of matchingEntries) {
    const full = path.join(projectDir, relPath);
    if (!fs.existsSync(full)) return false;
    if (sha256File(full) !== rec.sha256) return false;
  }
  return true;
}

function copyTreeManaged(projectDir, srcRoot, relDstRoot, ownership, force, platformTag, installedOut) {
  if (!fs.existsSync(srcRoot)) return;
  function walk(curDir, relPrefix) {
    for (const ent of fs.readdirSync(curDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(curDir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(full, rel);
      else if (ent.isFile()) {
        installedOut.push(copyManagedFile(projectDir, full, `${relDstRoot}/${rel}`, ownership, force, platformTag));
      }
    }
  }
  walk(srcRoot, '');
}

// -----------------------------------------------------------------------------
// Subcommand 2: install-runtime
// -----------------------------------------------------------------------------
function cmdInstallRuntime(options) {
  const tStart = Date.now();
  const projectDir = path.resolve(String(options.project || ''));
  if (!options.project || !fs.existsSync(projectDir)) {
    throw new Error(`Invalid --project directory: ${projectDir}`);
  }
  const platforms = parsePlatformsOption(options.platforms || 'host');
  const force = Boolean(options.force);
  const ownership = readOwnershipFile(projectDir);
  const tcMode = detectToolchainMode(projectDir);

  const hasExplicitCacheOrVersion = Boolean(options.cacheDir || options.version);
  const hasSourceBinaries = fs.existsSync(path.join(NATIVE_BIN_DIR, 'godotcsx_runtime.windows.template_release.x86_64.dll'));
  const useCacheMode = hasExplicitCacheOrVersion || tcMode.standalone || (!hasSourceBinaries && Boolean(process.env.GODOTCSX_CACHE_DIR));

  if (useCacheMode) {
    const releaseTag = String(
      options.version ||
      (tcMode.manifest && tcMode.manifest.releaseTag) ||
      'v1.1.0'
    ).trim();
    const cacheDir = resolveCacheDirForInstall(options, releaseTag);
    if (!cacheDir || !fs.existsSync(cacheDir)) {
      throw new Error(`Release cache directory not found: ${cacheDir || '<unspecified>'} (set --cache-dir or GODOTCSX_CACHE_DIR).`);
    }

    // Check if local managed files were modified without --force BEFORE doing anything
    if (!force) {
      for (const [relPath] of Object.entries(ownership.files || {})) {
        assertManagedWriteAllowed(projectDir, relPath, ownership, false);
      }
    }

    const sumsPath = path.join(cacheDir, 'SHA256SUMS.txt');
    const sums = parseSha256Sums(sumsPath);

    const needsToolchainExtract = !fs.existsSync(path.join(projectDir, 'libs', 'godotcsx', 'prebuilt', 'toolchain-manifest.json'));
    const requiredArchives = [];
    if (needsToolchainExtract && (sums.has('godotcsx-toolchain.tar.gz') || fs.existsSync(path.join(cacheDir, 'godotcsx-toolchain.tar.gz')))) {
      requiredArchives.push('godotcsx-toolchain.tar.gz');
    }

    const useAllArchive =
      platforms.includes('windows') &&
      platforms.includes('android') &&
      platforms.includes('web') &&
      sums.has('godotcsx-runtime-all-platforms.tar.gz') &&
      fs.existsSync(path.join(cacheDir, 'godotcsx-runtime-all-platforms.tar.gz'));

    if (useAllArchive) {
      requiredArchives.push('godotcsx-runtime-all-platforms.tar.gz');
    } else {
      if (platforms.includes('windows')) requiredArchives.push('godotcsx-runtime-windows-x86_64.tar.gz');
      if (platforms.includes('android')) requiredArchives.push('godotcsx-runtime-android.tar.gz');
      if (platforms.includes('web')) requiredArchives.push('godotcsx-runtime-web-wasm.tar.gz');
    }

    // Mandatory SHA-256 verification BEFORE touching any file in projectDir!
    const verifiedArchives = verifyCacheArchives(cacheDir, requiredArchives);

    // Idempotent skip if same releaseTag already installed & unmodified
    if (!force && !needsToolchainExtract && isPlatformAlreadyInstalledUnmodified(projectDir, ownership, platforms, releaseTag)) {
      if (options.withStarter) {
        cmdInit({
          project: projectDir,
          name: options.name,
          withStarter: true,
          allowOnlineNuget: Boolean(options.allowOnlineNuget),
          skipRuntimeInstall: true,
        });
      }
      return {
        command: 'install-runtime',
        mode: 'cache',
        projectDir,
        releaseTag,
        cacheDir,
        platforms,
        force,
        skipped: true,
        installedCount: 0,
        totalInstalledMB: 0,
        verifiedArchives,
        unitStandard: 'MB (1 MB = 1,048,576 bytes), ms',
        elapsedMs: Date.now() - tStart,
        installed: [],
        warnings: [],
        ownershipFile: path.join(projectDir, '.godotcsx', 'runtime-ownership.json'),
      };
    }

    const installed = [];
    const warnings = [];
    const extractTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-rt-extract-'));

    try {
      if (needsToolchainExtract && requiredArchives.includes('godotcsx-toolchain.tar.gz')) {
        extractTarGzToDir(path.join(cacheDir, 'godotcsx-toolchain.tar.gz'), projectDir);
      }

      const gdextSrc = fs.existsSync(path.join(projectDir, 'libs', 'godotcsx', 'native', 'godotcsx_runtime', 'godotcsx_runtime.gdextension.template'))
        ? path.join(projectDir, 'libs', 'godotcsx', 'native', 'godotcsx_runtime', 'godotcsx_runtime.gdextension.template')
        : NATIVE_GDEXT_TEMPLATE;
      if (fs.existsSync(gdextSrc)) {
        installed.push(copyManagedFile(
          projectDir,
          gdextSrc,
          'addons/godotcsx_runtime/godotcsx_runtime.gdextension',
          ownership,
          force,
          'common'
        ));
        ensureExtensionListRegistered(projectDir);
      }

      for (const archName of requiredArchives) {
        if (archName === 'godotcsx-toolchain.tar.gz') continue;
        extractTarGzToDir(path.join(cacheDir, archName), extractTmp);
      }

      if (platforms.includes('windows')) {
        const winBinSrc = path.join(extractTmp, 'windows', 'addons', 'godotcsx_runtime', 'bin');
        copyTreeManaged(projectDir, winBinSrc, 'addons/godotcsx_runtime/bin', ownership, force, 'windows', installed);
        const winRtSrc = path.join(extractTmp, 'windows', 'runtime');
        copyTreeManaged(projectDir, winRtSrc, '.godotcsx/runtime-cache/windows/runtime', ownership, force, 'windows', installed);
        if (fs.existsSync(winRtSrc)) {
          fs.mkdirSync(path.join(projectDir, '.godotcsx', 'bin'), { recursive: true });
          for (const f of ['GodotCSX.Runtime.dll', 'GodotCSX.Runtime.runtimeconfig.json']) {
            const s = path.join(winRtSrc, f);
            if (fs.existsSync(s)) fs.copyFileSync(s, path.join(projectDir, '.godotcsx', 'bin', f));
          }
        }
      }

      if (platforms.includes('android')) {
        const andBinSrc = path.join(extractTmp, 'android', 'addons', 'godotcsx_runtime', 'bin');
        copyTreeManaged(projectDir, andBinSrc, 'addons/godotcsx_runtime/bin', ownership, force, 'android', installed);
        const andMonoSrc = path.join(extractTmp, 'android', 'mono-runtime');
        copyTreeManaged(projectDir, andMonoSrc, '.godotcsx/runtime-cache/android/mono-runtime', ownership, force, 'android', installed);
        const andRtSrc = path.join(extractTmp, 'android', 'runtime');
        copyTreeManaged(projectDir, andRtSrc, '.godotcsx/runtime-cache/android/runtime', ownership, force, 'android', installed);
      }

      if (platforms.includes('web')) {
        const webRootSrc = path.join(extractTmp, 'web');
        copyTreeManaged(projectDir, webRootSrc, '.godotcsx/runtime-cache/web', ownership, force, 'web', installed);
        const tplManifestPath = path.join(projectDir, '.godotcsx', 'runtime-cache', 'web', 'template-manifest.json');
        const tplWasmBr = path.join(projectDir, '.godotcsx', 'runtime-cache', 'web', 'template', 'godot.wasm.br');
        const tplWasm = path.join(projectDir, '.godotcsx', 'runtime-cache', 'web', 'template', 'godot.wasm');
        if (fs.existsSync(tplManifestPath) && fs.existsSync(tplWasmBr)) {
          const manifest = JSON.parse(fs.readFileSync(tplManifestPath, 'utf8'));
          installed.push(writeManagedJson(
            projectDir,
            'export_templates/web-full/web-template-info.json',
            {
              schemaVersion: 1,
              managedBy: 'godotcsx-cli',
              releaseTag,
              profile: manifest.profile || 'full-engine-v3',
              templateDir: '.godotcsx/runtime-cache/web',
              godotWasmMB: fs.existsSync(tplWasm) ? toMB(fs.statSync(tplWasm).size) : 0,
              godotWasmBrMB: toMB(fs.statSync(tplWasmBr).size),
              godotWasmSha256: manifest.hashes?.godotWasmSha256 || null,
              godotWasmBrSha256: manifest.hashes?.godotWasmBrSha256 || null,
              installedAtUtc: new Date().toISOString(),
            },
            ownership,
            force,
            'web'
          ));
        }
      }

      ownership.releaseTag = releaseTag;
      ownership.sourceMode = 'cache';
      writeOwnershipFile(projectDir, ownership);

      if (options.withStarter) {
        cmdInit({
          project: projectDir,
          name: options.name,
          withStarter: true,
          allowOnlineNuget: Boolean(options.allowOnlineNuget),
          skipRuntimeInstall: true,
        });
      }

      const totalInstalledMB = Number(installed.reduce((acc, x) => acc + (x.sizeMB || 0), 0).toFixed(4));
      return {
        command: 'install-runtime',
        mode: 'cache',
        projectDir,
        releaseTag,
        cacheDir,
        platforms,
        force,
        skipped: false,
        installedCount: installed.length,
        totalInstalledMB,
        verifiedArchives,
        unitStandard: 'MB (1 MB = 1,048,576 bytes), ms',
        elapsedMs: Date.now() - tStart,
        installed,
        warnings,
        ownershipFile: path.join(projectDir, '.godotcsx', 'runtime-ownership.json'),
      };
    } finally {
      fs.rmSync(extractTmp, { recursive: true, force: true });
    }
  }

  const templateDir = path.resolve(String(options.templateDir || DEFAULT_WEB_TEMPLATE_DIR));
  const installed = [];
  const warnings = [];

  // Always install .gdextension descriptor (managed) and register in .godot/extension_list.cfg
  if (fs.existsSync(NATIVE_GDEXT_TEMPLATE)) {
    installed.push(copyManagedFile(
      projectDir,
      NATIVE_GDEXT_TEMPLATE,
      'addons/godotcsx_runtime/godotcsx_runtime.gdextension',
      ownership,
      force,
      'common'
    ));
    ensureExtensionListRegistered(projectDir);
  }

  if (platforms.includes('windows')) {
    const winFiles = [
      'godotcsx_runtime.windows.template_debug.x86_64.dll',
      'godotcsx_runtime.windows.template_release.x86_64.dll',
    ];
    for (const f of winFiles) {
      const src = path.join(NATIVE_BIN_DIR, f);
      if (fs.existsSync(src)) {
        installed.push(copyManagedFile(projectDir, src, `addons/godotcsx_runtime/bin/${f}`, ownership, force, 'windows'));
      } else {
        warnings.push(`Missing local Windows GDExtension binary: ${f} (run tools/build-native-runtime.cjs --platform=windows)`);
      }
    }
  }

  if (platforms.includes('android')) {
    const androidSos = [
      'libgodotcsx_runtime.android.template_debug.arm64.so',
      'libgodotcsx_runtime.android.template_release.arm64.so',
      'libgodotcsx_runtime.android.template_debug.x86_64.so',
      'libgodotcsx_runtime.android.template_release.x86_64.so',
    ];
    for (const f of androidSos) {
      const src = path.join(NATIVE_BIN_DIR, f);
      if (fs.existsSync(src)) {
        installed.push(copyManagedFile(projectDir, src, `addons/godotcsx_runtime/bin/${f}`, ownership, force, 'android'));
      } else {
        warnings.push(`Missing local Android GDExtension binary: ${f}`);
      }
    }
    for (const abi of ['arm64-v8a', 'x86_64']) {
      for (const dep of ['libmonosgen-2.0.so', 'libSystem.Native.so']) {
        const src = path.join(NATIVE_BIN_DIR, 'android', abi, dep);
        if (fs.existsSync(src)) {
          installed.push(copyManagedFile(projectDir, src, `addons/godotcsx_runtime/bin/android/${abi}/${dep}`, ownership, force, 'android'));
        }
      }
    }
  }

  if (platforms.includes('web')) {
    const tplManifestPath = path.join(templateDir, 'template-manifest.json');
    const tplWasmBr = path.join(templateDir, 'template', 'godot.wasm.br');
    const tplWasm = path.join(templateDir, 'template', 'godot.wasm');
    if (fs.existsSync(tplManifestPath) && fs.existsSync(tplWasmBr)) {
      const manifest = JSON.parse(fs.readFileSync(tplManifestPath, 'utf8'));
      const webRecord = {
        schemaVersion: 1,
        managedBy: 'godotcsx-cli',
        profile: manifest.profile || 'full-engine-v3',
        templateDir: templateDir.replace(/\\/g, '/'),
        godotWasmMB: fs.existsSync(tplWasm) ? toMB(fs.statSync(tplWasm).size) : 0,
        godotWasmBrMB: toMB(fs.statSync(tplWasmBr).size),
        godotWasmSha256: manifest.hashes?.godotWasmSha256 || null,
        godotWasmBrSha256: manifest.hashes?.godotWasmBrSha256 || null,
        installedAtUtc: new Date().toISOString(),
      };
      installed.push(writeManagedJson(
        projectDir,
        'export_templates/web-full/web-template-info.json',
        webRecord,
        ownership,
        force,
        'web'
      ));
    } else {
      warnings.push(`Full-engine Web static template not built yet at ${templateDir} (run tools/build-web-full-template.ps1)`);
    }
  }

  writeOwnershipFile(projectDir, ownership);
  const totalInstalledMB = Number(installed.reduce((acc, x) => acc + (x.sizeMB || 0), 0).toFixed(4));
  return {
    command: 'install-runtime',
    projectDir,
    platforms,
    force,
    installedCount: installed.length,
    totalInstalledMB,
    unitStandard: 'MB (1 MB = 1,048,576 bytes), ms',
    elapsedMs: Date.now() - tStart,
    installed,
    warnings,
    ownershipFile: path.join(projectDir, '.godotcsx', 'runtime-ownership.json'),
  };
}

// -----------------------------------------------------------------------------
// Subcommand 1: init
// -----------------------------------------------------------------------------
function upsertProjectGodot(projectDir, { name, mainScene, enablePlugin }) {
  const pgPath = path.join(projectDir, 'project.godot');
  if (!fs.existsSync(pgPath)) {
    const lines = [
      '; Engine configuration file.',
      '; Full-engine unrestricted .NET 10 C# Godot 4.6.2 project initialized by godotcsx-cli',
      '',
      'config_version=5',
      '',
      '[application]',
      '',
      `config/name="${name}"`,
    ];
    if (mainScene) lines.push(`run/main_scene="${mainScene}"`);
    lines.push('config/features=PackedStringArray("4.6", "GL Compatibility")', '');
    if (enablePlugin) {
      lines.push('[editor_plugins]', '', 'enabled=PackedStringArray("res://addons/godotcsx_editor/plugin.cfg")', '');
    }
    lines.push(
      '[rendering]',
      '',
      'textures/vram_compression/import_etc2_astc=true',
      'renderer/rendering_method="gl_compatibility"',
      'renderer/rendering_method.mobile="gl_compatibility"',
      ''
    );
    fs.writeFileSync(pgPath, lines.join('\n'), 'utf8');
    return;
  }

  let text = fs.readFileSync(pgPath, 'utf8');
  if (mainScene && !/^\s*run\/main_scene\s*=/m.test(text)) {
    text = text.replace(/(\[application\][^\[]*)/, m => `${m.trimEnd()}\nrun/main_scene="${mainScene}"\n\n`);
  }
  if (enablePlugin && !text.includes('res://addons/godotcsx_editor/plugin.cfg')) {
    if (/\[editor_plugins\]/.test(text) && /enabled=PackedStringArray\(([^)]*)\)/.test(text)) {
      text = text.replace(/enabled=PackedStringArray\(([^)]*)\)/, (m, inner) => {
        const trimmed = inner.trim();
        return trimmed
          ? `enabled=PackedStringArray(${trimmed}, "res://addons/godotcsx_editor/plugin.cfg")`
          : 'enabled=PackedStringArray("res://addons/godotcsx_editor/plugin.cfg")';
      });
    } else {
      text = `${text.trimEnd()}\n\n[editor_plugins]\n\nenabled=PackedStringArray("res://addons/godotcsx_editor/plugin.cfg")\n`;
    }
  }
  if (!/textures\/vram_compression\/import_etc2_astc\s*=/.test(text)) {
    if (/\[rendering\]/.test(text)) {
      text = text.replace(/\[rendering\]/, '[rendering]\n\ntextures/vram_compression/import_etc2_astc=true');
    } else {
      text = `${text.trimEnd()}\n\n[rendering]\n\ntextures/vram_compression/import_etc2_astc=true\n`;
    }
  }
  fs.writeFileSync(pgPath, text, 'utf8');
}

function writeStarterAssets(projectDir, safeName) {
  fs.mkdirSync(path.join(projectDir, 'scenes'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'data'), { recursive: true });

  fs.writeFileSync(path.join(projectDir, 'data', 'starter-config.json'), `${JSON.stringify({
    version: '1.0.0',
    title: `${safeName} Starter 3D`,
    bonusMultiplier: 2,
  }, null, 2)}\n`, 'utf8');

  fs.writeFileSync(path.join(projectDir, 'scripts', 'StarterHero3D.cs'), `#nullable enable
using Godot;

namespace ${safeName};

public partial class StarterHero3D : CharacterBody3D
{
    [Export] public float MoveSpeed { get; set; } = 6.0f;
    [PersistState] public int Steps { get; set; }

    [GodotNode("MeshInstance3D")]
    private MeshInstance3D? _mesh = null;

    public string GetStarterTag() => "starter-v1";

    public override void _Ready()
    {
        if (_mesh != null)
        {
            var mat = new StandardMaterial3D();
            mat.AlbedoColor = new Color(0.22f, 0.78f, 0.96f, 1.0f);
            _mesh.SetSurfaceOverrideMaterial(0, mat);
        }
    }

    public override void _PhysicsProcess(double delta)
    {
        Steps++;
        Velocity = new Vector3(MoveSpeed * 0.25f, -9.8f, 0f);
        MoveAndSlide();
    }
}
`, 'utf8');

  fs.writeFileSync(path.join(projectDir, 'scripts', 'StarterGameController.cs'), `#nullable enable
using System;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using Godot;

namespace ${safeName};

public sealed record StarterConfig(string version, string title, int bonusMultiplier);

public partial class StarterGameController : Node3D
{
    [GodotNode("StarterHero3D")] private StarterHero3D? _hero = null;
    [GodotNode("HudLayer/StatusLabel")] private Label? _statusLabel = null;

    public override void _Ready()
    {
        _ = RunStartupAsync();
    }

    private async Task RunStartupAsync()
    {
        try
        {
            await Task.Delay(30);
            byte[]? cfgBytes = GodotBridge.ReadResFileBytes("res://data/starter-config.json");
            StarterConfig? cfg = cfgBytes != null
                ? JsonSerializer.Deserialize<StarterConfig>(Encoding.UTF8.GetString(cfgBytes))
                : null;
            int total = new[] { 10, 20, 30 }.Where(x => x >= 20).Sum() * (cfg?.bonusMultiplier ?? 1);
            string tag = _hero?.GetStarterTag() ?? "missing";
            if (_statusLabel != null)
            {
                _statusLabel.Text = $"{cfg?.title ?? "${safeName}"} | {tag} | {total}";
            }
            HotUpdate.MarkBootHealthy();
            GD.Print($"GODOTCSX_STARTER_3D_READY=PASS tag={tag} score={total} mainThread={GodotSynchronizationContext.IsOnMainThread}");
            if (System.Environment.GetEnvironmentVariable("GODOTCSX_SMOKE_QUIT") == "1")
            {
                GetTree()?.Quit(0);
            }
        }
        catch (Exception ex)
        {
            GD.PrintErr($"GODOTCSX_STARTER_3D_READY=FAIL ex={ex}");
            if (System.Environment.GetEnvironmentVariable("GODOTCSX_SMOKE_QUIT") == "1")
            {
                GetTree()?.Quit(1);
            }
        }
    }
}
`, 'utf8');

  fs.writeFileSync(path.join(projectDir, 'scenes', 'starter_3d.tscn'), `[gd_scene load_steps=6 format=3]

[ext_resource type="Script" path="res://scripts/StarterGameController.cs" id="1_ctrl"]
[ext_resource type="Script" path="res://scripts/StarterHero3D.cs" id="2_hero"]

[sub_resource type="BoxShape3D" id="BoxShape3D_floor"]
size = Vector3(20, 1, 20)

[sub_resource type="BoxMesh" id="BoxMesh_floor"]
size = Vector3(20, 1, 20)

[sub_resource type="BoxShape3D" id="BoxShape3D_hero"]
size = Vector3(1, 1, 1)

[sub_resource type="BoxMesh" id="BoxMesh_hero"]
size = Vector3(1, 1, 1)

[node name="StarterRoot" type="Node3D"]
script = ExtResource("1_ctrl")

[node name="Floor" type="StaticBody3D" parent="."]
transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, -0.5, 0)

[node name="CollisionShape3D" type="CollisionShape3D" parent="Floor"]
shape = SubResource("BoxShape3D_floor")

[node name="MeshInstance3D" type="MeshInstance3D" parent="Floor"]
mesh = SubResource("BoxMesh_floor")

[node name="StarterHero3D" type="CharacterBody3D" parent="."]
transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0.6, 0)
script = ExtResource("2_hero")
MoveSpeed = 8.0

[node name="CollisionShape3D" type="CollisionShape3D" parent="StarterHero3D"]
shape = SubResource("BoxShape3D_hero")

[node name="MeshInstance3D" type="MeshInstance3D" parent="StarterHero3D"]
mesh = SubResource("BoxMesh_hero")

[node name="MainCamera" type="Camera3D" parent="."]
transform = Transform3D(1, 0, 0, 0, 0.866, 0.5, 0, -0.5, 0.866, 0, 5, 8)

[node name="Sun" type="DirectionalLight3D" parent="."]

[node name="HudLayer" type="CanvasLayer" parent="."]

[node name="StatusLabel" type="Label" parent="HudLayer"]
text = "GodotCSX Starter 3D"
`, 'utf8');
}

function cmdInit(options) {
  const tStart = Date.now();
  const projectDir = path.resolve(String(options.project || ''));
  if (!options.project) throw new Error('--project <dir> is required');
  const rawName = options.name || path.basename(projectDir) || 'GodotCSXGame';
  const safeName = sanitizeIdentifier(rawName);
  const withStarter = Boolean(options.withStarter);
  const enablePlugin = !options.noEnablePlugin;
  const force = Boolean(options.force);

  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'scripts'), { recursive: true });

  // 1. project.godot (zero MonoWasmHost, import_etc2_astc=true)
  upsertProjectGodot(projectDir, {
    name: rawName,
    mainScene: withStarter ? 'res://scenes/starter_3d.tscn' : null,
    enablePlugin,
  });

  // 2. <Name>.csproj + standalone offline NuGet.Config
  const tcMode = detectToolchainMode(projectDir);
  let nugetConfigPath = null;
  if (tcMode.standalone) {
    nugetConfigPath = writeStandaloneNugetConfig(projectDir, {
      allowOnlineNuget: Boolean(options.allowOnlineNuget),
    });
  }
  const csprojPath = path.join(projectDir, `${safeName}.csproj`);
  if (!fs.existsSync(csprojPath) || force) {
    fs.writeFileSync(csprojPath, buildCsprojContent(projectDir, safeName), 'utf8');
  }

  // 3. addons/godotcsx_editor/
  const editorAddonDir = writeEditorAddonToProject(projectDir);

  // 4. addons/godotcsx_runtime/ (install host runtime if built locally or via cache when provided)
  let runtimeInstall = { installedCount: 0 };
  if (!options.skipRuntimeInstall) {
    const canInstallFromRepo = !tcMode.standalone;
    const canInstallFromCache = Boolean(options.cacheDir || process.env.GODOTCSX_CACHE_DIR);
    if (canInstallFromRepo || canInstallFromCache) {
      runtimeInstall = cmdInstallRuntime({
        project: projectDir,
        platforms: options.platforms || 'host',
        version: options.version,
        cacheDir: options.cacheDir,
        force: true,
      });
    } else if (fs.existsSync(NATIVE_GDEXT_TEMPLATE)) {
      const own = readOwnershipFile(projectDir);
      copyManagedFile(projectDir, NATIVE_GDEXT_TEMPLATE, 'addons/godotcsx_runtime/godotcsx_runtime.gdextension', own, true, 'common');
      ensureExtensionListRegistered(projectDir);
      writeOwnershipFile(projectDir, own);
      runtimeInstall = { installedCount: 1 };
    }
  }

  // 5. .vscode/launch.json & .vscode/tasks.json (CoreCLR F5 debugging)
  const vscodeDir = path.join(projectDir, '.vscode');
  fs.mkdirSync(vscodeDir, { recursive: true });
  const { launchJson, tasksJson } = buildVscodeConfigs(projectDir, { godotBin: options.godotBin });
  const launchPath = path.join(vscodeDir, 'launch.json');
  const tasksPath = path.join(vscodeDir, 'tasks.json');
  if (!fs.existsSync(launchPath) || force) {
    fs.writeFileSync(launchPath, `${JSON.stringify(launchJson, null, 2)}\n`, 'utf8');
  }
  if (!fs.existsSync(tasksPath) || force) {
    fs.writeFileSync(tasksPath, `${JSON.stringify(tasksJson, null, 2)}\n`, 'utf8');
  }

  // 6. Managed bloat-free export_presets.cfg (Windows / Android / Web)
  const presetsPath = path.join(projectDir, 'export_presets.cfg');
  if (!fs.existsSync(presetsPath) || force) {
    fs.writeFileSync(presetsPath, buildManagedExportPresetsCfg(safeName), 'utf8');
  }

  // 7. godotcsx.minigame.json (placeholder AppID 'touristappid')
  const minigameCfgPath = path.join(projectDir, 'godotcsx.minigame.json');
  if (!fs.existsSync(minigameCfgPath) || force) {
    const cfg = {
      schemaVersion: 1,
      unitStandard: 'MB (1 MB = 1,048,576 bytes)',
      wechat: {
        appId: 'touristappid',
        orientation: 'landscape',
        remoteUrl: '',
        budgetsMB: {
          maxMainPackageMB: 4.0,
          maxSubpackageMB: 20.0,
          maxTotalPackageMB: 30.0,
        },
      },
    };
    fs.writeFileSync(minigameCfgPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  }

  // 8. .gitignore
  const gitignorePath = path.join(projectDir, '.gitignore');
  if (!fs.existsSync(gitignorePath) || force) {
    fs.writeFileSync(gitignorePath, [
      '# GodotCSX project ignores',
      '.godot/',
      '.godotcsx/',
      'bin/',
      'obj/',
      'build/',
      'dist/',
      'export_templates/',
      'godotcsx_android/',
      'libs/godotcsx/',
      '*.nupkg',
      '*.pdb',
      '*.keystore',
      '*.jks',
      '*.key',
      '*.idsig',
      '*.apk',
      '*.exe',
      '*.pck',
      'addons/godotcsx_runtime/bin/',
      'addons/godotcsx_editor/godotcsx_cli_hint.json',
      '',
    ].join('\n'), 'utf8');
  }

  // 9. Optional --with-starter 3D scene & scripts
  if (withStarter) {
    writeStarterAssets(projectDir, safeName);
  }

  return {
    command: 'init',
    status: 'initialized',
    projectDir,
    name: rawName,
    assemblyName: safeName,
    standaloneMode: tcMode.standalone,
    nugetConfigPath,
    csprojPath,
    editorAddonDir,
    withStarter,
    pluginEnabled: enablePlugin,
    vscodeLaunchPath: launchPath,
    vscodeTasksPath: tasksPath,
    exportPresetsPath: presetsPath,
    minigameConfigPath: minigameCfgPath,
    runtimeInstalledCount: runtimeInstall.installedCount,
    unitStandard: 'MB (1 MB = 1,048,576 bytes), ms',
    elapsedMs: Date.now() - tStart,
  };
}

// -----------------------------------------------------------------------------
// Subcommand 3: upgrade
// -----------------------------------------------------------------------------
function mergeManagedExcludesIntoPresets(presetsText) {
  return presetsText.replace(/^exclude_filter="([^"]*)"/gm, (full, current) => {
    const parts = current.split(',').map(s => s.trim()).filter(Boolean);
    const existingSet = new Set(parts);
    for (const rule of MANAGED_EXCLUDE_RULES) {
      if (!existingSet.has(rule)) {
        parts.push(rule);
        existingSet.add(rule);
      }
    }
    return `exclude_filter="${parts.join(',')}"`;
  });
}

function cmdUpgrade(options) {
  const tStart = Date.now();
  const projectDir = path.resolve(String(options.project || ''));
  if (!options.project || !fs.existsSync(projectDir)) {
    throw new Error(`Invalid --project directory: ${projectDir}`);
  }
  const dryRun = Boolean(options.dryRun);
  const actions = [];

  // 1. Editor addon upgrade
  actions.push({
    target: 'addons/godotcsx_editor/',
    action: 'sync_editor_addon',
    applied: !dryRun,
  });
  if (!dryRun) {
    writeEditorAddonToProject(projectDir);
  }

  // 2. .gdextension descriptor upgrade
  if (fs.existsSync(NATIVE_GDEXT_TEMPLATE)) {
    const dstGdext = path.join(projectDir, 'addons', 'godotcsx_runtime', 'godotcsx_runtime.gdextension');
    const srcContent = fs.readFileSync(NATIVE_GDEXT_TEMPLATE, 'utf8');
    const changed = !fs.existsSync(dstGdext) || fs.readFileSync(dstGdext, 'utf8') !== srcContent;
    actions.push({
      target: 'addons/godotcsx_runtime/godotcsx_runtime.gdextension',
      action: changed ? 'update_gdextension' : 'up_to_date',
      applied: !dryRun && changed,
    });
    if (!dryRun && changed) {
      fs.mkdirSync(path.dirname(dstGdext), { recursive: true });
      fs.writeFileSync(dstGdext, srcContent, 'utf8');
    }
  }

  // 2b. Standalone offline NuGet.Config refresh
  const tcMode = detectToolchainMode(projectDir);
  if (tcMode.standalone) {
    actions.push({
      target: 'NuGet.Config',
      action: 'sync_standalone_nuget_config',
      applied: !dryRun,
    });
    if (!dryRun) {
      writeStandaloneNugetConfig(projectDir, { allowOnlineNuget: Boolean(options.allowOnlineNuget) });
    }
  }

  // 3. SDK reference & generated .g.cs include in .csproj (preserves all custom user sections!)
  let csprojPath = null;
  try {
    csprojPath = findProjectCsproj(projectDir);
  } catch {}
  if (csprojPath) {
    let xml = fs.readFileSync(csprojPath, 'utf8');
    let xmlChanged = false;
    if (!xml.includes('SceneNodes.g.cs') && !xml.includes('.godotcsx\\generated\\**\\*.g.cs')) {
      xml = xml.replace(
        /<\/Project>/i,
        '  <ItemGroup>\n    <Compile Include=".godotcsx\\generated\\**\\*.g.cs" Condition="Exists(\'.godotcsx\\generated\')" />\n  </ItemGroup>\n</Project>'
      );
      xmlChanged = true;
    }
    if (!xml.includes('GodotCSX.FullRuntime.csproj') && !xml.includes('GodotCSX.Runtime.dll') && !xml.includes('Include="GodotCSX.Runtime"')) {
      xml = xml.replace(
        /<\/Project>/i,
        `  <ItemGroup>\n${formatCsprojReference(projectDir)}\n  </ItemGroup>\n</Project>`
      );
      xmlChanged = true;
    }
    actions.push({
      target: path.basename(csprojPath),
      action: xmlChanged ? 'update_sdk_reference' : 'up_to_date',
      applied: !dryRun && xmlChanged,
    });
    if (!dryRun && xmlChanged) {
      fs.writeFileSync(csprojPath, xml, 'utf8');
    }
  }

  // 4. Managed exclude_filter rules in export_presets.cfg
  const presetsPath = path.join(projectDir, 'export_presets.cfg');
  if (fs.existsSync(presetsPath)) {
    const before = fs.readFileSync(presetsPath, 'utf8');
    const after = mergeManagedExcludesIntoPresets(before);
    const changed = before !== after;
    actions.push({
      target: 'export_presets.cfg',
      action: changed ? 'merge_managed_exclude_rules' : 'up_to_date',
      applied: !dryRun && changed,
    });
    if (!dryRun && changed) {
      fs.writeFileSync(presetsPath, after, 'utf8');
    }
  }

  return {
    command: 'upgrade',
    projectDir,
    dryRun,
    userScriptsPreserved: true,
    userScenesPreserved: true,
    actions,
    unitStandard: 'MB (1 MB = 1,048,576 bytes), ms',
    elapsedMs: Date.now() - tStart,
  };
}

// -----------------------------------------------------------------------------
// Subcommand 4: doctor
// -----------------------------------------------------------------------------
function cmdDoctor(options) {
  const tStart = Date.now();
  const projectDir = options.project ? path.resolve(String(options.project)) : null;
  const dotnetExe = resolveDotnetExe();
  const dotnetVerRes = spawnSync(dotnetExe, ['--version'], { encoding: 'utf8', env: getDotnetEnv(dotnetExe) });
  const dotnetVersion = dotnetVerRes.status === 0 ? dotnetVerRes.stdout.trim() : null;

  const envProbe = probeAndroidEnvironment({ godotBin: options.godotBin });
  let godotVersion = null;
  if (envProbe.godotBin) {
    const gRes = spawnSync(envProbe.godotBin, ['--version'], { encoding: 'utf8' });
    if (gRes.status === 0) godotVersion = gRes.stdout.trim();
  }

  const projBinDir = projectDir ? path.join(projectDir, 'addons', 'godotcsx_runtime', 'bin') : '';
  const pickFirstExisting = cands => cands.find(p => p && fs.existsSync(p)) || cands[0];

  const winRel = pickFirstExisting([
    projBinDir ? path.join(projBinDir, 'godotcsx_runtime.windows.template_release.x86_64.dll') : '',
    path.join(NATIVE_BIN_DIR, 'godotcsx_runtime.windows.template_release.x86_64.dll'),
  ]);
  const winDbg = pickFirstExisting([
    projBinDir ? path.join(projBinDir, 'godotcsx_runtime.windows.template_debug.x86_64.dll') : '',
    path.join(NATIVE_BIN_DIR, 'godotcsx_runtime.windows.template_debug.x86_64.dll'),
  ]);
  const andArmRel = pickFirstExisting([
    projBinDir ? path.join(projBinDir, 'libgodotcsx_runtime.android.template_release.arm64.so') : '',
    path.join(NATIVE_BIN_DIR, 'libgodotcsx_runtime.android.template_release.arm64.so'),
  ]);
  const andX64Rel = pickFirstExisting([
    projBinDir ? path.join(projBinDir, 'libgodotcsx_runtime.android.template_release.x86_64.so') : '',
    path.join(NATIVE_BIN_DIR, 'libgodotcsx_runtime.android.template_release.x86_64.so'),
  ]);
  const webTplWasmBr = pickFirstExisting([
    projectDir ? path.join(projectDir, '.godotcsx', 'runtime-cache', 'web', 'template', 'godot.wasm.br') : '',
    path.join(DEFAULT_WEB_TEMPLATE_DIR, 'template', 'godot.wasm.br'),
  ]);

  const winExportTpl = envProbe.templatesDir ? path.join(envProbe.templatesDir, 'windows_release_x86_64.exe') : null;
  const andExportTpl = envProbe.templatesDir ? path.join(envProbe.templatesDir, 'android_release.apk') : null;
  const wechatCli = detectWeChatDevToolsCli();
  const douyinExe = detectDouyinDevToolsExe();

  let projectChecks = null;
  if (projectDir && fs.existsSync(projectDir)) {
    const pgPath = path.join(projectDir, 'project.godot');
    const pgText = fs.existsSync(pgPath) ? fs.readFileSync(pgPath, 'utf8') : '';
    let csprojFound = null;
    try { csprojFound = path.basename(findProjectCsproj(projectDir)); } catch {}
    projectChecks = {
      projectDir,
      hasProjectGodot: fs.existsSync(pgPath),
      csproj: csprojFound,
      hasRuntimeAddon: fs.existsSync(path.join(projectDir, 'addons', 'godotcsx_runtime', 'godotcsx_runtime.gdextension')),
      hasEditorAddon: fs.existsSync(path.join(projectDir, 'addons', 'godotcsx_editor', 'plugin.cfg')),
      hasVscodeLaunch: fs.existsSync(path.join(projectDir, '.vscode', 'launch.json')),
      hasVscodeTasks: fs.existsSync(path.join(projectDir, '.vscode', 'tasks.json')),
      importEtc2AstcEnabled: /textures\/vram_compression\/import_etc2_astc\s*=\s*true/.test(pgText),
      hasScriptsMetadata: fs.existsSync(path.join(projectDir, '.godotcsx', 'scripts-metadata.json')),
    };
  }

  const checks = {
    node: { ok: true, version: process.version },
    dotnet10: { ok: Boolean(dotnetVersion && dotnetVersion.startsWith('10.')), version: dotnetVersion },
    godot462: { ok: Boolean(godotVersion && godotVersion.startsWith('4.6.2')), version: godotVersion, found: Boolean(envProbe.godotBin) },
    runtimes: {
      windows: {
        ok: fs.existsSync(winRel) && fs.existsSync(winDbg),
        releaseDllMB: fs.existsSync(winRel) ? toMB(fs.statSync(winRel).size) : 0,
        debugDllMB: fs.existsSync(winDbg) ? toMB(fs.statSync(winDbg).size) : 0,
      },
      android: {
        ok: fs.existsSync(andArmRel) && fs.existsSync(andX64Rel),
        arm64ReleaseSoMB: fs.existsSync(andArmRel) ? toMB(fs.statSync(andArmRel).size) : 0,
        x86_64ReleaseSoMB: fs.existsSync(andX64Rel) ? toMB(fs.statSync(andX64Rel).size) : 0,
      },
      webFullTemplate: {
        ok: fs.existsSync(webTplWasmBr),
        godotWasmBrMB: fs.existsSync(webTplWasmBr) ? toMB(fs.statSync(webTplWasmBr).size) : 0,
      },
    },
    officialExportTemplates: {
      windowsReady: Boolean(winExportTpl && fs.existsSync(winExportTpl)),
      windowsTemplateMB: (winExportTpl && fs.existsSync(winExportTpl)) ? toMB(fs.statSync(winExportTpl).size) : 0,
      androidReady: Boolean(andExportTpl && fs.existsSync(andExportTpl)),
      androidTemplateMB: (andExportTpl && fs.existsSync(andExportTpl)) ? toMB(fs.statSync(andExportTpl).size) : 0,
    },
    androidToolchain: {
      sdkReady: Boolean(envProbe.sdkRoot),
      ndkReady: Boolean(envProbe.ndk),
      ndkVersion: envProbe.ndk ? envProbe.ndk.ndkVersion : null,
      buildToolsReady: Boolean(envProbe.buildTools),
      buildToolsVersion: envProbe.buildTools ? envProbe.buildTools.version : null,
      jdk17Ready: Boolean(envProbe.java),
      adbReady: Boolean(envProbe.adb),
    },
    wechatDevTools: {
      ok: Boolean(wechatCli),
      found: Boolean(wechatCli),
    },
    douyinDevTools: {
      ok: Boolean(douyinExe),
      found: Boolean(douyinExe),
    },
    supportedMiniGamePlatforms: ALL_MINIGAME_PLATFORM_IDS,
  };

  const coreReady = checks.node.ok && checks.dotnet10.ok && checks.godot462.ok && checks.runtimes.windows.ok;
  return {
    command: 'doctor',
    status: coreReady ? 'healthy' : 'warnings',
    coreReady,
    unitStandard: 'MB (1 MB = 1,048,576 bytes), ms',
    elapsedMs: Date.now() - tStart,
    checks,
    projectChecks,
  };
}

// -----------------------------------------------------------------------------
// Subcommand 5: new-script
// -----------------------------------------------------------------------------
function cmdNewScript(options) {
  const tStart = Date.now();
  const projectDir = path.resolve(String(options.project || ''));
  if (!options.project || !fs.existsSync(projectDir)) {
    throw new Error(`Invalid --project directory: ${projectDir}`);
  }
  const className = String(options.name || '').trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(className)) {
    throw new Error(`Invalid C# class name '${className}'. Must match /^[A-Za-z_][A-Za-z0-9_]*$/`);
  }
  const baseClass = String(options.base || 'Node3D').trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(baseClass)) {
    throw new Error(`Invalid base class '${baseClass}'.`);
  }
  const subDir = String(options.dir || 'scripts').trim().replace(/^[/\\]+/, '');
  const force = Boolean(options.force);

  let ns = sanitizeIdentifier(path.basename(projectDir));
  try {
    ns = inferAssemblyName(findProjectCsproj(projectDir));
  } catch {}

  const outFile = path.join(projectDir, subDir, `${className}.cs`);
  if (fs.existsSync(outFile) && !force) {
    throw new Error(`Script already exists (pass --force to overwrite): ${outFile}`);
  }
  fs.mkdirSync(path.dirname(outFile), { recursive: true });

  const needsPhysics = /Body(2D|3D)$|Area(2D|3D)$/.test(baseClass);
  const physicsBlock = needsPhysics
    ? `\n    public override void _PhysicsProcess(double delta)\n    {\n        // Physics step logic here\n    }\n`
    : '';

  const content = `#nullable enable
using System;
using Godot;

namespace ${ns};

public partial class ${className} : ${baseClass}
{
    [Export]
    public float Speed { get; set; } = 5.0f;

    [Export]
    public string LabelText { get; set; } = "${className}";

    public override void _Ready()
    {
        GD.Print($"${className} ready (Speed={Speed})");
    }

    public override void _Process(double delta)
    {
        // Frame update logic here
    }${physicsBlock}}
`;
  fs.writeFileSync(outFile, content, 'utf8');
  return {
    command: 'new-script',
    projectDir,
    className,
    baseClass,
    namespace: ns,
    resPath: `res://${path.relative(projectDir, outFile).replace(/\\/g, '/')}`,
    filePath: outFile,
    elapsedMs: Date.now() - tStart,
  };
}

// -----------------------------------------------------------------------------
// Subcommand 6: build (and --watch HMR mode)
// -----------------------------------------------------------------------------
function parseMsbuildDiagnostics(outputText) {
  const diagnostics = [];
  const re = /^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+([A-Za-z0-9]+):\s+(.+?)(?:\s+\[.*\])?$/gm;
  let m;
  while ((m = re.exec(outputText)) !== null) {
    diagnostics.push({
      file: m[1].trim(),
      line: Number(m[2]),
      column: Number(m[3]),
      severity: m[4],
      code: m[5],
      message: m[6].trim(),
    });
  }
  return diagnostics;
}

function runSingleBuild(projectDir, configuration = 'Debug', options = {}) {
  const tStart = Date.now();
  const dotnetExe = resolveDotnetExe();
  const env = getDotnetEnv(dotnetExe);
  const csprojPath = findProjectCsproj(projectDir);
  const assemblyName = options.assemblyName || inferAssemblyName(csprojPath);

  const stageOutDir = path.join(projectDir, '.godotcsx', 'build-out', configuration);
  const binDir = path.join(projectDir, '.godotcsx', 'bin');
  fs.mkdirSync(stageOutDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const buildArgs = [
    'build',
    csprojPath,
    '-c', configuration,
    '-o', stageOutDir,
    '-v', 'minimal',
    '--nologo',
    '--disable-build-servers',
    '-p:UseSharedCompilation=false',
  ];
  const buildRes = spawnSync(dotnetExe, buildArgs, { encoding: 'utf8', env });
  const combinedOut = `${buildRes.stdout || ''}\n${buildRes.stderr || ''}`.trim();
  const diagnostics = parseMsbuildDiagnostics(combinedOut);

  if (buildRes.status !== 0) {
    const errors = diagnostics.filter(d => d.severity === 'error');
    const summaryLines = errors.length > 0
      ? errors.map(e => `${e.file}(${e.line},${e.column}): error ${e.code}: ${e.message}`).join('\n')
      : combinedOut;
    const err = new Error(`C# build failed:\n${summaryLines}`);
    err.buildResult = {
      command: 'build',
      ok: false,
      projectDir,
      configuration,
      assemblyName,
      exitCode: buildRes.status,
      elapsedMs: Date.now() - tStart,
      diagnostics,
      errors,
      rawOutput: combinedOut,
    };
    throw err;
  }

  // Copy compiled game DLL + optional PDB into .godotcsx/bin/ (atomic temp-rename style avoids transient reads)
  const srcGameDll = path.join(stageOutDir, `${assemblyName}.dll`);
  if (!fs.existsSync(srcGameDll)) {
    throw new Error(`Expected built assembly missing: ${srcGameDll}`);
  }
  const dstGameDll = path.join(binDir, `${assemblyName}.dll`);
  fs.copyFileSync(srcGameDll, dstGameDll);

  const srcGamePdb = path.join(stageOutDir, `${assemblyName}.pdb`);
  const dstGamePdb = path.join(binDir, `${assemblyName}.pdb`);
  let hasPdb = false;
  if (configuration.toLowerCase() === 'debug' && fs.existsSync(srcGamePdb)) {
    fs.copyFileSync(srcGamePdb, dstGamePdb);
    hasPdb = true;
  } else if (configuration.toLowerCase() !== 'debug' && fs.existsSync(dstGamePdb)) {
    try { fs.unlinkSync(dstGamePdb); } catch {}
  }

  // Stage GodotCSX.Runtime.dll + runtimeconfig.json if missing or outdated
  const { rtDll, rtCfg } = ensureFullRuntimeBuilt(dotnetExe, projectDir, stageOutDir);
  const dstRtDll = path.join(binDir, 'GodotCSX.Runtime.dll');
  const dstRtCfg = path.join(binDir, 'GodotCSX.Runtime.runtimeconfig.json');
  if (!options.skipHostRuntimeCopy || !fs.existsSync(dstRtDll)) {
    if (path.resolve(rtDll) !== path.resolve(dstRtDll)) {
      try { fs.copyFileSync(rtDll, dstRtDll); } catch {}
    }
    if (path.resolve(rtCfg) !== path.resolve(dstRtCfg)) {
      try { fs.copyFileSync(rtCfg, dstRtCfg); } catch {}
    }
  }

  // Run Roslyn MetadataGenerator to refresh .godotcsx/scripts-metadata.json
  const metaDll = ensureMetadataGeneratorBuilt(dotnetExe, projectDir);
  const metaRes = spawnSync(dotnetExe, [metaDll, '--project', projectDir, '--assembly-name', assemblyName], {
    encoding: 'utf8',
    env,
  });
  if (metaRes.status !== 0) {
    throw new Error(`MetadataGenerator failed:\n${metaRes.stdout}\n${metaRes.stderr}`);
  }

  const metaPath = path.join(projectDir, '.godotcsx', 'scripts-metadata.json');
  const metaJson = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, 'utf8')) : { scripts: [] };

  return {
    command: 'build',
    ok: true,
    projectDir,
    configuration,
    assemblyName,
    assemblyPath: dstGameDll,
    assemblySizeMB: toMB(fs.statSync(dstGameDll).size),
    hasPdb,
    metadataPath: metaPath,
    scriptCount: Array.isArray(metaJson.scripts) ? metaJson.scripts.length : 0,
    diagnostics,
    unitStandard: 'MB (1 MB = 1,048,576 bytes), ms',
    elapsedMs: Date.now() - tStart,
  };
}

function collectCsSnapshot(projectDir) {
  const map = new Map();
  const skip = new Set(['bin', 'obj', '.godot', '.godotcsx', 'addons', 'build', 'dist', 'node_modules', '.git']);
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (skip.has(ent.name) || ent.name.startsWith('.')) continue;
        walk(full);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.cs')) {
        const st = fs.statSync(full);
        map.set(full, `${st.mtimeMs}:${st.size}`);
      }
    }
  }
  walk(projectDir);
  return map;
}

function hasSnapshotChanged(prev, next) {
  if (prev.size !== next.size) return true;
  for (const [k, v] of next.entries()) {
    if (prev.get(k) !== v) return true;
  }
  return false;
}

function readNextHmrGeneration(triggerPath) {
  if (!fs.existsSync(triggerPath)) return 1;
  try {
    const parsed = JSON.parse(fs.readFileSync(triggerPath, 'utf8'));
    const g = Number(parsed.generation);
    if (Number.isInteger(g) && g >= 0) return g + 1;
  } catch {}
  return 1;
}

function cmdBuild(options) {
  const projectDir = path.resolve(String(options.project || ''));
  if (!options.project || !fs.existsSync(projectDir)) {
    throw new Error(`Invalid --project directory: ${projectDir}`);
  }
  const configuration = String(options.configuration || 'Debug');
  const initial = runSingleBuild(projectDir, configuration, options);

  if (!options.watch) {
    return initial;
  }

  // Watch mode: listen for .cs changes, run incremental build, and atomically bump .godotcsx/hmr-trigger.json
  const triggerPath = path.join(projectDir, '.godotcsx', 'hmr-trigger.json');
  let generation = readNextHmrGeneration(triggerPath);
  let snapshot = collectCsSnapshot(projectDir);
  let building = false;
  let pendingTrigger = false;

  const doRebuild = () => {
    if (building) {
      pendingTrigger = true;
      return;
    }
    building = true;
    try {
      const res = runSingleBuild(projectDir, configuration, { ...options, skipHostRuntimeCopy: true });
      const payload = {
        generation,
        assemblyName: res.assemblyName,
        assemblyResPath: `res://.godotcsx/bin/${res.assemblyName}.dll`,
        pdbResPath: res.hasPdb ? `res://.godotcsx/bin/${res.assemblyName}.pdb` : '',
        buildElapsedMs: res.elapsedMs,
        assemblySizeMB: res.assemblySizeMB,
        timestampUtc: new Date().toISOString(),
      };
      const tmpPath = `${triggerPath}.tmp`;
      fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      fs.renameSync(tmpPath, triggerPath);
      console.log(`GODOTCSX_WATCH_REBUILD=PASS generation=${generation} elapsedMs=${res.elapsedMs} assemblySizeMB=${res.assemblySizeMB}`);
      generation += 1;
    } catch (err) {
      console.error(`GODOTCSX_WATCH_REBUILD=FAIL ${err.message || err}`);
    } finally {
      building = false;
      if (pendingTrigger) {
        pendingTrigger = false;
        setTimeout(doRebuild, 80);
      }
    }
  };

  let debounceTimer = null;
  const scheduleCheck = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      const nextSnap = collectCsSnapshot(projectDir);
      if (hasSnapshotChanged(snapshot, nextSnap)) {
        snapshot = nextSnap;
        doRebuild();
      }
    }, 120);
  };

  const watchers = [];
  const watchTarget = fs.existsSync(path.join(projectDir, 'scripts')) ? path.join(projectDir, 'scripts') : projectDir;
  try {
    const w = fs.watch(watchTarget, { recursive: true }, (_event, filename) => {
      if (!filename || String(filename).toLowerCase().endsWith('.cs')) {
        scheduleCheck();
      }
    });
    watchers.push(w);
  } catch {}

  const pollInterval = setInterval(() => {
    const nextSnap = collectCsSnapshot(projectDir);
    if (hasSnapshotChanged(snapshot, nextSnap)) {
      snapshot = nextSnap;
      doRebuild();
    }
  }, 250);

  const cleanup = () => {
    clearInterval(pollInterval);
    if (debounceTimer) clearTimeout(debounceTimer);
    for (const w of watchers) {
      try { w.close(); } catch {}
    }
    process.exit(0);
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  console.log(JSON.stringify(initial, null, 2));
  console.log(`GODOTCSX_WATCH_READY=PASS projectDir=${projectDir} watchTarget=${watchTarget}`);
  return { ...initial, watching: true };
}

// -----------------------------------------------------------------------------
// Subcommand 7: codegen
// -----------------------------------------------------------------------------
function parseTscnNodes(tscnText) {
  const nodes = [];
  const headerRe = /^\[node\s+([^\]]+)\]/gm;
  let m;
  while ((m = headerRe.exec(tscnText)) !== null) {
    const attrs = m[1];
    const nameMatch = attrs.match(/\bname="([^"]+)"/);
    const typeMatch = attrs.match(/\btype="([^"]+)"/);
    const parentMatch = attrs.match(/\bparent="([^"]+)"/);
    if (!nameMatch) continue;
    const name = nameMatch[1];
    const type = typeMatch ? typeMatch[1] : 'Node';
    const parent = parentMatch ? parentMatch[1] : null;
    let relPath = '.';
    if (parent !== null) {
      relPath = parent === '.' ? name : `${parent}/${name}`;
    }
    nodes.push({ name, type, parent, relPath });
  }
  return nodes;
}

function cmdCodegen(options) {
  const tStart = Date.now();
  const projectDir = path.resolve(String(options.project || ''));
  if (!options.project || !fs.existsSync(projectDir)) {
    throw new Error(`Invalid --project directory: ${projectDir}`);
  }

  let ns = sanitizeIdentifier(path.basename(projectDir));
  try {
    ns = inferAssemblyName(findProjectCsproj(projectDir));
  } catch {}

  const skip = new Set(['.godot', '.godotcsx', 'addons', 'bin', 'obj', 'build', 'dist', 'node_modules', '.git']);
  const tscnFiles = [];
  function walk(dir, prefix) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, ent.name);
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (skip.has(ent.name) || ent.name.startsWith('.')) continue;
        walk(full, rel);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.tscn')) {
        tscnFiles.push({ full, rel });
      }
    }
  }
  walk(projectDir, '');

  const lines = [
    '// <auto-generated by godotcsx-cli codegen />',
    '#nullable enable',
    'using Godot;',
    '',
    `namespace ${ns}.Generated;`,
    '',
    'public static class SceneNodes',
    '{',
  ];

  const scenesSummary = [];
  const usedSceneClassNames = new Set();
  for (const scene of tscnFiles) {
    const parsed = parseTscnNodes(fs.readFileSync(scene.full, 'utf8'));
    let sceneClass = sanitizeIdentifier(path.basename(scene.rel, '.tscn'), 'Scene');
    if (usedSceneClassNames.has(sceneClass)) {
      sceneClass = sanitizeIdentifier(scene.rel.replace(/\.tscn$/i, ''), 'Scene');
    }
    usedSceneClassNames.add(sceneClass);

    lines.push(`    public static class ${sceneClass}`);
    lines.push('    {');
    lines.push(`        public const string SceneResPath = "res://${scene.rel}";`);

    const usedMembers = new Set(['SceneResPath']);
    for (const node of parsed) {
      if (node.parent === null) continue; // root node
      let ident = sanitizeIdentifier(node.relPath.replace(/\//g, '_'), 'NodeItem');
      if (usedMembers.has(ident)) {
        let idx = 2;
        while (usedMembers.has(`${ident}_${idx}`)) idx++;
        ident = `${ident}_${idx}`;
      }
      usedMembers.add(ident);
      const safeRelPath = node.relPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const safeType = /^[A-Za-z_][A-Za-z0-9_]*$/.test(node.type) ? node.type : 'Node';
      lines.push(`        public const string ${ident}Path = "${safeRelPath}";`);
      lines.push(`        public static ${safeType} Get${ident}(Node root) => root.GetNode<${safeType}>(${ident}Path);`);
      lines.push(`        public static ${safeType}? Get${ident}OrNull(Node root) => root.GetNodeOrNull<${safeType}>(${ident}Path);`);
    }

    lines.push('    }');
    lines.push('');
    scenesSummary.push({
      sceneResPath: `res://${scene.rel}`,
      className: sceneClass,
      nodeCount: parsed.length,
    });
  }

  lines.push('}');
  lines.push('');

  const genPath = path.join(projectDir, '.godotcsx', 'generated', 'SceneNodes.g.cs');
  fs.mkdirSync(path.dirname(genPath), { recursive: true });
  fs.writeFileSync(genPath, lines.join('\n'), 'utf8');

  let buildResult = null;
  if (!options.skipBuild) {
    buildResult = runSingleBuild(projectDir, options.configuration || 'Debug', options);
  }

  return {
    command: 'codegen',
    projectDir,
    generatedFile: genPath,
    sceneCount: scenesSummary.length,
    scenes: scenesSummary,
    buildOk: buildResult ? buildResult.ok : true,
    unitStandard: 'MB (1 MB = 1,048,576 bytes), ms',
    elapsedMs: Date.now() - tStart,
  };
}

// -----------------------------------------------------------------------------
// Subcommand 8: export-windows
// -----------------------------------------------------------------------------
function assertSafeExportOutputDir(projectDir, outDir) {
  const absProj = path.resolve(projectDir);
  const absOut = path.resolve(outDir);
  const rel = path.relative(absProj, absOut);
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
    throw new Error(`Refusing conflicting --out directory inside or equal to --project (${absOut} inside ${absProj}). Choose an external output directory.`);
  }
  const parsed = path.parse(absOut);
  if (parsed.root === absOut) {
    throw new Error(`Refusing root directory as --out: ${absOut}`);
  }
}

function compareSemverAsc(a, b) {
  const pa = a.split(/[^0-9]+/).map(Number);
  const pb = b.split(/[^0-9]+/).map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return a.localeCompare(b);
}

function cmdExportWindows(options) {
  const tStart = Date.now();
  const projectDir = path.resolve(String(options.project || ''));
  const outDir = path.resolve(String(options.out || options.outputDir || ''));
  if (!options.project || !fs.existsSync(projectDir)) {
    throw new Error(`Invalid --project directory: ${projectDir}`);
  }
  if (!options.out && !options.outputDir) {
    throw new Error('--out <dir> is required for export-windows');
  }
  assertSafeExportOutputDir(projectDir, outDir);

  const configuration = String(options.configuration || 'Release');
  const godotBin = options.godotBin || detectGodotConsoleBin();
  if (!godotBin) {
    throw new Error('Godot 4.6.2 console executable not found. Set GODOT_EDITOR or pass --godot.');
  }

  // 1. Ensure Windows GDExtension DLLs are installed in project
  const winRelInProj = path.join(projectDir, 'addons', 'godotcsx_runtime', 'bin', 'godotcsx_runtime.windows.template_release.x86_64.dll');
  if (!fs.existsSync(winRelInProj)) {
    cmdInstallRuntime({ project: projectDir, platforms: 'windows', force: true });
  }

  // 2. Build latest C# assembly + Roslyn metadata
  const buildRes = runSingleBuild(projectDir, configuration, options);
  const exeBaseName = sanitizeIdentifier(options.name || buildRes.assemblyName);

  // 3. Ensure export_presets.cfg has "Windows Desktop" preset
  const presetsPath = path.join(projectDir, 'export_presets.cfg');
  if (!fs.existsSync(presetsPath) || !fs.readFileSync(presetsPath, 'utf8').includes('name="Windows Desktop"')) {
    fs.writeFileSync(presetsPath, buildManagedExportPresetsCfg(buildRes.assemblyName), 'utf8');
  }

  // 4. Warm up Godot extension_list.cfg + run official template export
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const warmup = spawnSync(godotBin, ['--headless', '--editor', '--quit', '--path', projectDir], {
    encoding: 'utf8',
    timeout: 90000,
  });
  if (warmup.error) throw warmup.error;

  const exePath = path.join(outDir, `${exeBaseName}.exe`);
  const exportFlag = configuration.toLowerCase() === 'debug' ? '--export-debug' : '--export-release';
  const tExp = Date.now();
  const expRes = spawnSync(godotBin, ['--headless', '--path', projectDir, exportFlag, 'Windows Desktop', exePath], {
    encoding: 'utf8',
    timeout: 180000,
  });
  const exportElapsedMs = Date.now() - tExp;
  if (expRes.status !== 0 || !fs.existsSync(exePath)) {
    throw new Error(`Godot Windows export failed (exit=${expRes.status}):\n${expRes.stdout}\n${expRes.stderr}`);
  }

  // 5. Stage minimal bundled .NET 10 runtime (host/fxr/<latest> + shared/Microsoft.NETCore.App/<latest>)
  const dotnetExe = resolveDotnetExe();
  const dotnetRoot = resolveDotnetRootFromExe(dotnetExe);
  const stagedDotnetDir = path.join(outDir, 'dotnet-runtime');
  let dotnetRuntimeVersion = null;
  if (dotnetRoot && fs.existsSync(path.join(dotnetRoot, 'host', 'fxr')) && fs.existsSync(path.join(dotnetRoot, 'shared', 'Microsoft.NETCore.App'))) {
    const fxrLatest = fs.readdirSync(path.join(dotnetRoot, 'host', 'fxr')).sort(compareSemverAsc).pop();
    const sharedLatest = fs.readdirSync(path.join(dotnetRoot, 'shared', 'Microsoft.NETCore.App')).sort(compareSemverAsc).pop();
    if (fxrLatest && sharedLatest) {
      copyDirRecursive(path.join(dotnetRoot, 'host', 'fxr', fxrLatest), path.join(stagedDotnetDir, 'host', 'fxr', fxrLatest));
      copyDirRecursive(path.join(dotnetRoot, 'shared', 'Microsoft.NETCore.App', sharedLatest), path.join(stagedDotnetDir, 'shared', 'Microsoft.NETCore.App', sharedLatest));
      dotnetRuntimeVersion = sharedLatest;
    }
  }

  // 6. Stage managed runtime folder next to .exe
  const stagedRuntimeDir = path.join(outDir, 'runtime');
  fs.mkdirSync(stagedRuntimeDir, { recursive: true });
  const projBin = path.join(projectDir, '.godotcsx', 'bin');
  for (const fname of ['GodotCSX.Runtime.dll', 'GodotCSX.Runtime.runtimeconfig.json', `${buildRes.assemblyName}.dll`]) {
    const src = path.join(projBin, fname);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(stagedRuntimeDir, fname));
  }
  const metaSrc = path.join(projectDir, '.godotcsx', 'scripts-metadata.json');
  if (fs.existsSync(metaSrc)) fs.copyFileSync(metaSrc, path.join(stagedRuntimeDir, 'scripts-metadata.json'));

  const pckPath = path.join(outDir, `${exeBaseName}.pck`);
  const consoleExePath = path.join(outDir, `${exeBaseName}.console.exe`);
  const gdextDstDll = fs.readdirSync(outDir).find(f => f.toLowerCase().includes('godotcsx_runtime') && f.toLowerCase().endsWith('.dll'));

  const distribution = {
    schemaVersion: 1,
    platform: 'windows-x86_64',
    unitStandard: 'MB (1 MB = 1,048,576 bytes), ms',
    exportedAtUtc: new Date().toISOString(),
    configuration,
    assemblyName: buildRes.assemblyName,
    exeName: `${exeBaseName}.exe`,
    exePath,
    consoleExePath: fs.existsSync(consoleExePath) ? consoleExePath : null,
    outputDir: outDir,
    dotnetRuntimeVersion,
    timingsMs: {
      csharpBuildMs: buildRes.elapsedMs,
      godotExportMs: exportElapsedMs,
      totalElapsedMs: Date.now() - tStart,
    },
    sizesMB: {
      unit: 'MB (1 MB = 1,048,576 bytes)',
      exeMB: toMB(fs.statSync(exePath).size),
      consoleExeMB: fs.existsSync(consoleExePath) ? toMB(fs.statSync(consoleExePath).size) : 0,
      pckMB: fs.existsSync(pckPath) ? toMB(fs.statSync(pckPath).size) : 0,
      gdextensionDllMB: gdextDstDll ? toMB(fs.statSync(path.join(outDir, gdextDstDll)).size) : 0,
      managedRuntimeDirMB: toMB(sumDirectoryBytes(stagedRuntimeDir)),
      bundledDotnetRuntimeMB: toMB(sumDirectoryBytes(stagedDotnetDir)),
      totalDistributionMB: toMB(sumDirectoryBytes(outDir)),
    },
  };

  const reportPath = path.join(outDir, 'distribution.json');
  if (options.writeReport !== false) {
    fs.writeFileSync(reportPath, `${JSON.stringify(distribution, null, 2)}\n`, 'utf8');
  }
  return { command: 'export-windows', reportPath, ...distribution };
}

// -----------------------------------------------------------------------------
// Subcommand 9: export-android
// -----------------------------------------------------------------------------
async function cmdExportAndroid(options) {
  const projectDir = path.resolve(String(options.project || ''));
  const outApk = path.resolve(String(options.out || options.output || ''));
  if (!options.project || !fs.existsSync(projectDir)) {
    throw new Error(`Invalid --project directory: ${projectDir}`);
  }
  if (!options.out && !options.output) {
    throw new Error('--out <apk-path> is required for export-android');
  }
  const reportPath = options.writeReport ? `${outApk}.report.json` : options.manifestOut;
  const result = await exportAndroidApk({
    project: projectDir,
    output: outApk,
    arches: options.archs || 'arm64',
    packageId: options.packageName || options.packageId,
    target: options.target || 'release',
    configuration: options.configuration,
    skipDotnetBuild: Boolean(options.skipDotnetBuild),
    godotBin: options.godotBin,
  });
  const summary = {
    command: 'export-android',
    reportPath: reportPath || null,
    ...result,
  };
  delete summary.godotExportStdout;
  delete summary.godotExportStderr;
  if (reportPath) {
    fs.mkdirSync(path.dirname(path.resolve(reportPath)), { recursive: true });
    fs.writeFileSync(path.resolve(reportPath), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  }
  return summary;
}

// -----------------------------------------------------------------------------
// Subcommand 10: export-web-h5
// -----------------------------------------------------------------------------
function resolveWebTemplateDirForProject(projectDir, explicitTemplateDir) {
  if (explicitTemplateDir) return path.resolve(String(explicitTemplateDir));
  const projCached = path.join(projectDir, '.godotcsx', 'runtime-cache', 'web');
  if (fs.existsSync(path.join(projCached, 'template', 'godot.wasm.br'))) {
    return projCached;
  }
  return DEFAULT_WEB_TEMPLATE_DIR;
}

function cmdExportWebH5(options) {
  const projectDir = path.resolve(String(options.project || ''));
  const resolvedTpl = options.project ? resolveWebTemplateDirForProject(projectDir, options.templateDir) : options.templateDir;
  const result = exportWebH5Package({ ...options, templateDir: resolvedTpl });
  return { command: 'export-web-h5', ...result };
}

// -----------------------------------------------------------------------------
// Subcommand 11: export-minigame
// -----------------------------------------------------------------------------
function readSavedProfile(projectDir, section) {
  const p = path.join(projectDir, '.godotcsx', 'export-profiles.json');
  if (!fs.existsSync(p)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed[section] && typeof parsed[section] === 'object') {
      return parsed[section];
    }
  } catch {}
  return {};
}

function cmdExportMiniGame(options) {
  const projectDir = path.resolve(String(options.project || ''));
  if (!options.project || !fs.existsSync(projectDir)) {
    throw new Error(`Invalid --project directory: ${projectDir}`);
  }
  const platformSpec = getPlatformSpec(options.platform || 'wechat');
  const platform = platformSpec.id;

  const savedProfile = options.useSavedProfile
    ? (readSavedProfile(projectDir, platform) && Object.keys(readSavedProfile(projectDir, platform)).length > 0
      ? readSavedProfile(projectDir, platform)
      : readSavedProfile(projectDir, 'wechat'))
    : {};
  let cfgPlatform = {};
  const cfgPath = path.join(projectDir, 'godotcsx.minigame.json');
  if (fs.existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      cfgPlatform = parsed[platform] || (platform === 'wechat' ? parsed.wechat : {}) || {};
    } catch {}
  }

  const outDir = path.resolve(String(
    options.out || options.outputDir || savedProfile.outDir || path.join(projectDir, 'build', platformSpec.outputSubdir)
  ));
  const orientation = String(options.orientation || savedProfile.orientation || cfgPlatform.orientation || 'landscape');
  const appId = String(options.appId || savedProfile.appId || cfgPlatform.appId || platformSpec.placeholderAppId);
  const packageName = String(options.packageName || savedProfile.packageName || cfgPlatform.packageName || platformSpec.placeholderAppId);
  const remoteUrl = options.remoteUrl !== undefined
    ? String(options.remoteUrl || '').trim()
    : String(savedProfile.remoteUrl || cfgPlatform.remoteUrl || '').trim();

  const res = exportWebAndWeChatFull({
    project: projectDir,
    platform,
    templateDir: resolveWebTemplateDirForProject(projectDir, options.templateDir),
    outputDir: outDir,
    configuration: options.configuration || 'Release',
    skipDotnetBuild: Boolean(options.skipDotnetBuild),
    remoteUrl: remoteUrl || undefined,
    orientation,
    appId,
    packageName,
    privateKeyPath: options.privateKey,
    certificatePath: options.certificate,
    maxMainMB: options.maxMainMB,
    maxGodotSubpackageMB: options.maxSubpackageMB,
    maxTotalMB: options.maxTotalMB,
  });

  return {
    command: 'export-minigame',
    platform,
    family: platformSpec.family,
    apiNamespace: platformSpec.apiNamespace,
    orientation,
    appId,
    packageName,
    usedSavedProfile: Boolean(options.useSavedProfile),
    ...res,
  };
}

// -----------------------------------------------------------------------------
// Subcommand 12: hotupdate-build
// -----------------------------------------------------------------------------
function deriveVersionCode(version) {
  const parts = String(version || '').split(/[^0-9]+/).filter(Boolean).map(Number);
  if (parts.length === 0) return 100;
  const major = parts[0] || 0;
  const minor = parts[1] || 0;
  const patch = parts[2] || 0;
  return Math.max(1, major * 10000 + minor * 100 + patch);
}

function cmdHotUpdateBuild(options) {
  const tStart = Date.now();
  const projectDir = path.resolve(String(options.project || ''));
  const outDir = path.resolve(String(options.out || options.outputDir || ''));
  const version = String(options.version || '').trim();
  const versionCode = options.versionCode ? Number(options.versionCode) : deriveVersionCode(version);
  const targetRaw = String(options.target || 'all').trim().toLowerCase();
  const targets = targetRaw === 'all'
    ? ['windows', 'android', 'web', 'minigame']
    : targetRaw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

  const validTargets = new Set(['windows', 'android', 'web', 'minigame']);
  for (const t of targets) {
    if (!validTargets.has(t)) {
      throw new Error(`Unsupported hotupdate --target '${t}'. Expected windows|android|web|minigame|all.`);
    }
  }

  const res = buildHotUpdatePackage({
    project: projectDir,
    version,
    versionCode,
    outputDir: outDir,
    configuration: options.configuration || 'Release',
    patchAssetsDir: options.patchAssets || options.patchAssetsDir,
    includeMetadata: true,
    skipBuild: Boolean(options.skipBuild),
    tamperSha256: Boolean(options.tamperSha256),
  });

  const targetManifests = [];
  for (const tgt of targets) {
    const tManifest = {
      ...res.manifest,
      target: tgt,
    };
    const tPath = path.join(outDir, `hotupdate.${tgt}.manifest.json`);
    fs.writeFileSync(tPath, `${JSON.stringify(tManifest, null, 2)}\n`, 'utf8');
    targetManifests.push({ target: tgt, manifestPath: tPath });
  }

  return {
    command: 'hotupdate-build',
    outputDir: outDir,
    version: res.manifest.version,
    versionCode: res.manifest.versionCode,
    targets,
    manifestPath: res.manifestPath,
    targetManifests,
    assemblyFile: res.manifest.assemblyFile,
    assemblySizeMB: res.manifest.assemblySizeMB,
    assemblySha256: res.manifest.assemblySha256,
    patchPckFile: res.manifest.patchPckFile,
    patchPckSizeMB: res.manifest.patchPckSizeMB,
    unitStandard: 'MB (1 MB = 1,048,576 bytes), ms',
    elapsedMs: Date.now() - tStart,
  };
}

// -----------------------------------------------------------------------------
// Subcommand 13a: audit-minigame
// -----------------------------------------------------------------------------
function cmdAuditMiniGame(options) {
  return {
    command: 'audit-minigame',
    ...auditMiniGamePackage(options),
  };
}

// -----------------------------------------------------------------------------
// Subcommand 13b: open-devtools
// -----------------------------------------------------------------------------
function cmdOpenDevTools(options) {
  const tStart = Date.now();
  const projectDir = path.resolve(String(options.project || ''));
  if (!options.project || !fs.existsSync(projectDir)) {
    throw new Error(`Invalid --project directory: ${projectDir}`);
  }
  const platform = String(options.platform || 'wechat').trim().toLowerCase();
  if (platform !== 'wechat' && platform !== 'douyin') {
    throw new Error(`Unsupported --platform '${platform}' for open-devtools. Supported: wechat, douyin`);
  }

  const spec = getPlatformSpec(platform);
  const miniGameDir = options.minigameDir
    ? path.resolve(String(options.minigameDir))
    : (() => {
        const c1 = path.join(projectDir, 'build', spec.outputSubdir, spec.outputSubdir);
        if (fs.existsSync(path.join(c1, 'game.json'))) return c1;
        return path.join(projectDir, 'build', spec.outputSubdir);
      })();

  const cliPath = options.cliPath || (platform === 'douyin' ? detectDouyinDevToolsExe() : detectWeChatDevToolsCli());
  const dryRun = Boolean(options.dryRun);
  const launchUri = platform === 'douyin' ? buildDouyinLaunchUri(miniGameDir) : null;
  const args = platform === 'douyin'
    ? [launchUri]
    : ['open', '--project', miniGameDir];

  if (dryRun) {
    return {
      command: 'open-devtools',
      platform,
      dryRun: true,
      miniGameDir,
      miniGameDirExists: fs.existsSync(miniGameDir),
      cliFound: Boolean(cliPath),
      cliPath: cliPath || null,
      launchUri,
      launchArgs: args,
      elapsedMs: Date.now() - tStart,
    };
  }

  if (!fs.existsSync(miniGameDir)) {
    throw new Error(`MiniGame output directory does not exist: ${miniGameDir}. Run export-minigame --platform ${platform} first.`);
  }
  if (!cliPath) {
    const hint = platform === 'douyin'
      ? 'Douyin DevTools not found. Set GODOTCSX_DOUYIN_DEVTOOLS_EXE or install Douyin DevTools.'
      : 'WeChat DevTools CLI not found. Set GODOTCSX_WECHAT_DEVTOOLS_CLI or install WeChat Web DevTools.';
    throw new Error(hint);
  }

  const child = spawn(cliPath, args, {
    detached: true,
    stdio: 'ignore',
    shell: process.platform === 'win32' && platform === 'wechat',
  });
  child.unref();

  return {
    command: 'open-devtools',
    platform,
    dryRun: false,
    launched: true,
    pid: child.pid,
    miniGameDir,
    cliPath,
    launchUri,
    launchArgs: args,
    elapsedMs: Date.now() - tStart,
  };
}

// -----------------------------------------------------------------------------
// CLI Argument Parser & Main Dispatch
// -----------------------------------------------------------------------------
function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq > 2) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { command: positionals[0] || 'help', positionals: positionals.slice(1), flags };
}

function normalizeFlagOptions(flags) {
  return {
    project: flags.project || flags['project-dir'],
    name: flags.name,
    withStarter: Boolean(flags['with-starter']),
    noEnablePlugin: Boolean(flags['no-enable-plugin']),
    force: Boolean(flags.force),
    platforms: flags.platforms,
    dryRun: Boolean(flags['dry-run']),
    json: Boolean(flags.json),
    base: flags.base,
    dir: flags.dir,
    configuration: flags.configuration,
    watch: Boolean(flags.watch),
    out: flags.out || flags['output-dir'] || flags.output,
    writeReport: flags['write-report'] === undefined ? undefined : Boolean(flags['write-report']),
    archs: flags.archs,
    packageName: flags['package-name'] || flags['package-id'],
    target: flags.target,
    channel: flags.channel,
    compression: flags.compression,
    maxDpr: flags['max-dpr'],
    scaleMode: flags['scale-mode'],
    orientation: flags.orientation,
    zip: flags.zip,
    platform: flags.platform,
    appId: flags['app-id'],
    remoteUrl: flags['remote-url'],
    useSavedProfile: Boolean(flags['use-saved-profile']),
    version: flags.version,
    versionCode: flags['version-code'] ? Number(flags['version-code']) : undefined,
    patchAssets: flags['patch-assets'] || flags['patch-assets-dir'],
    minigameDir: flags['minigame-dir'],
    pckPath: flags.pck,
    failOnError: Boolean(flags['fail-on-error']),
    skipDotnetBuild: Boolean(flags['skip-dotnet-build']),
    skipBuild: Boolean(flags['skip-build']),
    godotBin: flags.godot,
    templateDir: flags['template-dir'],
    cliPath: flags['cli-path'],
    cacheDir: flags['cache-dir'],
    releaseTag: flags['release-tag'],
    allowOnlineNuget: Boolean(flags['allow-online-nuget']),
    skipRuntimeInstall: Boolean(flags['skip-runtime-install']),
    privateKey: flags['private-key'],
    certificate: flags.certificate || flags.cert,
    rpkPath: flags.rpk,
    arch: flags.arch,
    bundleDotnet: Boolean(flags['bundle-dotnet']),
    tarGz: Boolean(flags['tar-gz']),
    bundleId: flags['bundle-id'],
    bundleName: flags['bundle-name'],
    apk: flags.apk,
    reversePort: flags['reverse-port'] ? Number(flags['reverse-port']) : undefined,
    waitMarker: flags['wait-marker'],
    ifOnline: Boolean(flags['if-online']),
    serial: flags.serial,
    timeoutMs: flags['timeout-ms'] ? Number(flags['timeout-ms']) : undefined,
  };
}

async function cmdExportLinux(options) {
  const projectDir = path.resolve(String(options.project || ''));
  if (!options.project || !fs.existsSync(projectDir)) {
    throw new Error(`Invalid --project directory: ${projectDir}`);
  }
  if (!options.skipDotnetBuild) {
    runSingleBuild(projectDir, options.configuration || 'Release');
  }
  return exportLinuxPackage({
    ...options,
    project: projectDir,
    excludeRules: [...MANAGED_EXCLUDE_RULES, '*.dll', '*.so'],
  });
}

function cmdExportMacOs(options) {
  const projectDir = path.resolve(String(options.project || ''));
  if (!options.project || !fs.existsSync(projectDir)) {
    throw new Error(`Invalid --project directory: ${projectDir}`);
  }
  if (!options.skipDotnetBuild) {
    runSingleBuild(projectDir, options.configuration || 'Release');
  }
  return exportMacOsApp({ ...options, project: projectDir });
}

function cmdPrepareIos(options) {
  const projectDir = path.resolve(String(options.project || ''));
  if (!options.project || !fs.existsSync(projectDir)) {
    throw new Error(`Invalid --project directory: ${projectDir}`);
  }
  if (!options.skipDotnetBuild) {
    runSingleBuild(projectDir, options.configuration || 'Release');
  }
  return prepareIosProject({ ...options, project: projectDir });
}

function cmdPrepareHarmonyOsNext(options) {
  const projectDir = path.resolve(String(options.project || ''));
  if (!options.project || !fs.existsSync(projectDir)) {
    throw new Error(`Invalid --project directory: ${projectDir}`);
  }
  if (!options.skipDotnetBuild) {
    runSingleBuild(projectDir, options.configuration || 'Release');
  }
  return prepareHarmonyOsNextProject({ ...options, project: projectDir });
}

function cmdAndroidRun(options) {
  return {
    command: 'android-run',
    ...runAndroidAdbCheck({
      project: options.project,
      apk: options.apk,
      packageName: options.packageName,
      reversePort: options.reversePort,
      waitMarker: options.waitMarker,
      ifOnline: options.ifOnline,
      serial: options.serial,
      timeoutMs: options.timeoutMs,
    }),
  };
}

async function cmdPackRelease(options) {
  const packagerPath = path.join(REPO_ROOT, 'tools', 'package-release', 'package-godotcsx-release.cjs');
  if (!fs.existsSync(packagerPath)) {
    throw new Error('pack-release is only available from the GodotCSX source repository.');
  }
  const { packageGodotCsxRelease } = require(packagerPath);
  return packageGodotCsxRelease({
    version: options.version,
    releaseTag: options.releaseTag,
    outputDir: options.out,
    templateDir: options.templateDir,
  });
}

function printUsage() {
  console.log(`GodotCSX Commercial CLI v1.1 (100% MB / ms units, zero third-party deps)
Usage: godotcsx <command> [options]

Commands:
  init              --project <dir> [--name <Name>] [--with-starter] [--allow-online-nuget] [--no-enable-plugin] [--force]
  install-runtime   --project <dir> [--platforms host|windows,android,web|all] [--version <tag>] [--cache-dir <dir>] [--with-starter] [--force]
  upgrade           --project <dir> [--dry-run] [--allow-online-nuget]
  doctor            [--project <dir>] [--json]
  new-script        --project <dir> --name <ClassName> [--base Node3D] [--dir scripts] [--force]
  build             --project <dir> [--configuration Debug|Release] [--watch]
  codegen           --project <dir>
  export-windows         --project <dir> --out <dir> [--name <Exe>] [--write-report]
  export-linux           --project <dir> --out <dir> [--name <Exe>] [--arch x86_64|arm64] [--bundle-dotnet] [--tar-gz] [--write-report]
  export-macos           --project <dir> --out <dir> [--name <App>] [--bundle-id <id>]
  prepare-ios            --project <dir> --out <dir> [--name <App>] [--bundle-id <id>]
  prepare-harmonyos-next --project <dir> --out <dir> --bundle-name <com.org.app> [--orientation landscape|portrait]
  export-android         --project <dir> --out <apk> [--archs arm64|arm64,x86_64] [--package-name <id>] [--write-report]
  android-run            --project <dir> [--apk <apk>] [--package-name <id>] [--reverse-port <port>] [--wait-marker <str>] [--if-online] [--json]
  export-web-h5          --project <dir> [--channel ${ALL_CHANNELS.join('|')}] [--compression br-gz|gz|br|none] [--max-dpr 2] [--scale-mode responsive] --out <dir> [--zip]
  export-minigame        --project <dir> --platform <13 platforms> [--out <dir>] [--orientation landscape|portrait] [--app-id <id>] [--package-name <pkg>] [--remote-url <url>] [--use-saved-profile]
  hotupdate-build        --project <dir> --version <ver> [--version-code <int>] [--target windows|android|web|minigame|all] [--patch-assets <dir>] --out <dir>
  audit-minigame         --project <dir> [--minigame-dir <dir>] [--platform <13 platforms>] [--fail-on-error] [--json]
  open-devtools          --project <dir> [--minigame-dir <dir>] --platform wechat|douyin [--dry-run]
  pack-release           [--version 1.1.0] [--release-tag v1.1.0] --out <dir>
`);
}

async function runCli(argv) {
  const { command, flags } = parseCliArgs(argv);
  if (!command || command === 'help' || command === '--help' || flags.help) {
    printUsage();
    return { command: 'help', ok: true };
  }
  const opts = normalizeFlagOptions(flags);

  switch (command) {
    case 'init': {
      const res = cmdInit(opts);
      console.log(JSON.stringify(res, null, 2));
      return res;
    }
    case 'install-runtime': {
      const res = cmdInstallRuntime(opts);
      console.log(JSON.stringify(res, null, 2));
      return res;
    }
    case 'upgrade': {
      const res = cmdUpgrade(opts);
      console.log(JSON.stringify(res, null, 2));
      return res;
    }
    case 'doctor': {
      const res = cmdDoctor(opts);
      console.log(JSON.stringify(res, null, 2));
      return res;
    }
    case 'new-script': {
      const res = cmdNewScript(opts);
      console.log(JSON.stringify(res, null, 2));
      return res;
    }
    case 'build': {
      const res = cmdBuild(opts);
      if (!opts.watch) console.log(JSON.stringify(res, null, 2));
      return res;
    }
    case 'codegen': {
      const res = cmdCodegen(opts);
      console.log(JSON.stringify(res, null, 2));
      return res;
    }
    case 'export-windows': {
      const res = cmdExportWindows(opts);
      console.log(JSON.stringify(res, null, 2));
      return res;
    }
    case 'export-android': {
      const res = await cmdExportAndroid(opts);
      console.log(JSON.stringify(res, null, 2));
      return res;
    }
    case 'export-web-h5': {
      const res = cmdExportWebH5(opts);
      console.log(JSON.stringify(res, null, 2));
      return res;
    }
    case 'export-minigame': {
      const res = cmdExportMiniGame(opts);
      console.log(JSON.stringify(res, null, 2));
      return res;
    }
    case 'hotupdate-build': {
      const res = cmdHotUpdateBuild(opts);
      console.log(JSON.stringify(res, null, 2));
      return res;
    }
    case 'audit-minigame': {
      const res = cmdAuditMiniGame(opts);
      console.log(JSON.stringify(res, null, 2));
      if (opts.failOnError && !res.passed) {
        process.exitCode = 1;
      }
      return res;
    }
    case 'open-devtools': {
      const res = cmdOpenDevTools(opts);
      console.log(JSON.stringify(res, null, 2));
      return res;
    }
    case 'pack-release': {
      const res = await cmdPackRelease(opts);
      console.log(JSON.stringify(res, null, 2));
      return res;
    }
    case 'export-linux': {
      const res = await cmdExportLinux(opts);
      console.log(JSON.stringify(res, null, 2));
      return res;
    }
    case 'export-macos': {
      const res = cmdExportMacOs(opts);
      console.log(JSON.stringify(res, null, 2));
      return res;
    }
    case 'prepare-ios': {
      const res = cmdPrepareIos(opts);
      console.log(JSON.stringify(res, null, 2));
      return res;
    }
    case 'prepare-harmonyos-next': {
      const res = cmdPrepareHarmonyOsNext(opts);
      console.log(JSON.stringify(res, null, 2));
      return res;
    }
    case 'android-run': {
      const res = cmdAndroidRun(opts);
      console.log(JSON.stringify(res, null, 2));
      if (!res.passed) process.exitCode = 1;
      return res;
    }
    default:
      throw new Error(`Unknown command '${command}'. Run 'godotcsx help' for usage.`);
  }
}

if (require.main === module) {
  runCli(process.argv.slice(2)).catch(err => {
    if (err && err.buildResult) {
      console.error(JSON.stringify(err.buildResult, null, 2));
    } else {
      console.error(`GODOTCSX_CLI=FAIL ${err.message || err}`);
    }
    process.exit(1);
  });
}

module.exports = {
  STAGE3_SUBCOMMANDS,
  STAGE4_SUBCOMMANDS,
  ALL_SUBCOMMANDS,
  ALL_MINIGAME_PLATFORM_IDS,
  MANAGED_EXCLUDE_RULES,
  sanitizeIdentifier,
  detectToolchainMode,
  writeStandaloneNugetConfig,
  parseSha256Sums,
  verifyCacheArchives,
  parseCliArgs,
  parseMsbuildDiagnostics,
  parseTscnNodes,
  buildVscodeConfigs,
  buildManagedExportPresetsCfg,
  cmdInit,
  cmdInstallRuntime,
  cmdUpgrade,
  cmdDoctor,
  cmdNewScript,
  cmdBuild,
  runSingleBuild,
  cmdCodegen,
  cmdExportWindows,
  cmdExportAndroid,
  cmdExportWebH5,
  cmdExportMiniGame,
  cmdHotUpdateBuild,
  cmdAuditMiniGame,
  cmdOpenDevTools,
  cmdPackRelease,
  cmdExportLinux,
  cmdExportMacOs,
  cmdPrepareIos,
  cmdPrepareHarmonyOsNext,
  cmdAndroidRun,
  runCli,
};
