#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const { probeAndroidEnvironment } = require('./android-env-probe.cjs');
const { ensureLinuxDotnetRuntime, normalizeLinuxArch } = require('./fetch-linux-dotnet-runtime.cjs');
const { inspectPckBinary } = require('./godotcsx-cli/minigame-auditor.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');
const BYTES_PER_MB = 1048576;
const toMB = bytes => Number((bytes / BYTES_PER_MB).toFixed(4));
const sha256File = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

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

function copyDirRecursive(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, ent.name);
    const dst = path.join(dstDir, ent.name);
    if (ent.isDirectory()) copyDirRecursive(src, dst);
    else if (ent.isFile()) fs.copyFileSync(src, dst);
  }
}

function inspectLinuxElfBinary(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const hdr = Buffer.alloc(64);
    const read = fs.readSync(fd, hdr, 0, 64, 0);
    if (read < 20) return { validElf: false, reason: 'file_too_short' };
    const isElf = hdr[0] === 0x7f && hdr[1] === 0x45 && hdr[2] === 0x4c && hdr[3] === 0x46;
    const is64Bit = hdr[4] === 2;
    const isLittleEndian = hdr[5] === 1;
    const machine = isLittleEndian ? hdr.readUInt16LE(18) : hdr.readUInt16BE(18);
    const archName = machine === 62 ? 'x86_64' : (machine === 183 ? 'arm64' : `unknown(${machine})`);
    return {
      validElf: isElf && is64Bit,
      is64Bit,
      isLittleEndian,
      machine,
      arch: archName,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function buildSteamDeckLaunchSh(exeFileName, hasBundledDotnet) {
  const lines = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
    'export LD_LIBRARY_PATH="${SCRIPT_DIR}:${SCRIPT_DIR}/addons/godotcsx_runtime/bin:${LD_LIBRARY_PATH:-}"',
  ];
  if (hasBundledDotnet) {
    lines.push('if [ -d "${SCRIPT_DIR}/dotnet_runtime" ]; then');
    lines.push('  export GODOTCSX_DOTNET_ROOT="${SCRIPT_DIR}/dotnet_runtime"');
    lines.push('  export DOTNET_ROOT="${SCRIPT_DIR}/dotnet_runtime"');
    lines.push('fi');
  }
  lines.push(`exec "\${SCRIPT_DIR}/${exeFileName}" "$@"`);
  // Strictly LF line endings for Linux / SteamOS / Steam Deck!
  return `${lines.join('\n')}\n`;
}

function ensureLinuxPresetInExportPresets(projectDir, arch, excludeCsv) {
  const presetsPath = path.join(projectDir, 'export_presets.cfg');
  let text = fs.existsSync(presetsPath) ? fs.readFileSync(presetsPath, 'utf8') : '';
  if (/^name="Linux"$/m.test(text)) {
    return presetsPath;
  }
  const existingIndices = [...text.matchAll(/^\[preset\.(\d+)\]/gm)].map(m => Number(m[1]));
  const nextIdx = existingIndices.length > 0 ? Math.max(...existingIndices) + 1 : 0;
  const block = `
[preset.${nextIdx}]

name="Linux"
platform="Linux"
runnable=true
advanced_options=false
dedicated_server=false
custom_features=""
export_filter="all_resources"
include_filter=""
exclude_filter="${excludeCsv}"
export_path=""
patches=PackedStringArray()
encryption_include_filters=""
encryption_exclude_filters=""
seed=0
encrypt_pck=false
encrypt_directory=false
script_export_mode=2

[preset.${nextIdx}.options]

binary_format/architecture="${arch}"
binary_format/embed_pck=false
`;
  fs.writeFileSync(presetsPath, `${text.trimEnd()}\n${block}`, 'utf8');
  return presetsPath;
}

async function exportLinuxPackage(options) {
  const tStart = Date.now();
  const projectDir = path.resolve(String(options.project || ''));
  if (!options.project || !fs.existsSync(projectDir)) {
    throw new Error(`Invalid --project directory: ${projectDir}`);
  }
  const outDir = path.resolve(String(options.out || options.outputDir || path.join(projectDir, 'build', 'linux')));
  const arch = normalizeLinuxArch(options.arch || 'x86_64');
  const exeName = String(options.name || path.basename(projectDir).replace(/[^A-Za-z0-9_-]/g, '') || 'Game').trim();
  const configuration = options.configuration || 'Release';
  const bundleDotnet = Boolean(options.bundleDotnet);
  const createTarGz = Boolean(options.tarGz);
  const writeReport = options.writeReport !== false;

  const envProbe = probeAndroidEnvironment({ godotBin: options.godotBin });
  if (!envProbe.godotBin) {
    throw new Error('Godot 4.6.2 console executable not found for Linux export.');
  }
  const templateExe = envProbe.templatesDir
    ? path.join(envProbe.templatesDir, `linux_release.${arch}`)
    : null;
  if (!templateExe || !fs.existsSync(templateExe)) {
    throw new Error(`Official Godot 4.6.2 Linux export template missing: ${templateExe}`);
  }

  // Ensure Linux preset exists with bloat-free exclude filters
  const excludeRules = Array.isArray(options.excludeRules)
    ? options.excludeRules
    : ['bin/*', 'bin/**', 'obj/*', 'obj/**', '.godotcsx/*', '.godotcsx/**', 'libs/godotcsx/*', 'libs/godotcsx/**', 'addons/godotcsx_editor/*', 'addons/godotcsx_editor/**', 'tools_check/*', 'NuGet.Config', '*.nupkg', '*.pdb', '*.rpk', '*.pem', '*.key', '*.keystore', '*.jks', '*.idsig', '*.csproj', '*.sln', '*.dll', '*.so'];
  ensureLinuxPresetInExportPresets(projectDir, arch, excludeRules.join(','));

  // Build C# assembly if caller supplied buildRunner or rely on existing .godotcsx/bin
  let assemblyName = options.assemblyName;
  if (!assemblyName) {
    const csprojs = fs.readdirSync(projectDir).filter(f => f.toLowerCase().endsWith('.csproj')).sort();
    if (csprojs.length > 0) {
      const xml = fs.readFileSync(path.join(projectDir, csprojs[0]), 'utf8');
      const m = xml.match(/<AssemblyName>\s*([^<\s]+)\s*<\/AssemblyName>/i);
      assemblyName = m ? m[1].trim() : path.basename(csprojs[0], '.csproj');
    } else {
      assemblyName = exeName;
    }
  }

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const exeFileName = `${exeName}.${arch}`;
  const outExePath = path.join(outDir, exeFileName);
  const outPckPath = path.join(outDir, `${exeName}.pck`);

  const linuxSoName = `libgodotcsx_runtime.linux.template_release.${arch}.so`;
  const hasProjectLinuxSo = fs.existsSync(path.join(projectDir, 'addons', 'godotcsx_runtime', 'bin', linuxSoName));

  if (hasProjectLinuxSo) {
    const expRes = spawnSync(
      envProbe.godotBin,
      ['--headless', '--path', projectDir, '--export-release', 'Linux', outExePath],
      { encoding: 'utf8', timeout: 180000 }
    );
    if (expRes.status !== 0 || !fs.existsSync(outExePath) || !fs.existsSync(outPckPath)) {
      throw new Error(`Godot official Linux export failed (exit=${expRes.status}):\n${expRes.stdout}\n${expRes.stderr}`);
    }
  } else {
    // Cross-exporting from Windows/macOS before Linux GDExtension .so is built:
    // export bloat-free .pck via official Godot --export-pack and pair with official linux_release.<arch> ELF64 binary.
    const packRes = spawnSync(
      envProbe.godotBin,
      ['--headless', '--path', projectDir, '--export-pack', 'Linux', outPckPath],
      { encoding: 'utf8', timeout: 180000 }
    );
    if (packRes.status !== 0 || !fs.existsSync(outPckPath)) {
      throw new Error(`Godot official Linux --export-pack failed (exit=${packRes.status}):\n${packRes.stdout}\n${packRes.stderr}`);
    }
    fs.copyFileSync(templateExe, outExePath);
  }
  try { fs.chmodSync(outExePath, 0o755); } catch {}

  const elfAudit = inspectLinuxElfBinary(outExePath);
  if (!elfAudit.validElf || elfAudit.arch !== arch) {
    throw new Error(`Exported Linux binary failed ELF64 ${arch} check: ${JSON.stringify(elfAudit)}`);
  }

  // Stage managed assemblies into godotcsx_managed/ (loaded by POSIX CoreCLR host!)
  const managedDir = path.join(outDir, 'godotcsx_managed');
  fs.mkdirSync(managedDir, { recursive: true });
  const binDir = path.join(projectDir, '.godotcsx', 'bin');
  const buildOutDir = path.join(projectDir, '.godotcsx', 'build-out', configuration);
  const copyFirst = (candidates, dstName) => {
    for (const c of candidates) {
      if (c && fs.existsSync(c)) {
        fs.copyFileSync(c, path.join(managedDir, dstName));
        return true;
      }
    }
    return false;
  };
  const hasGameDll = copyFirst([
    path.join(binDir, `${assemblyName}.dll`),
    path.join(buildOutDir, `${assemblyName}.dll`),
    path.join(projectDir, 'bin', configuration, 'net10.0', `${assemblyName}.dll`),
  ], `${assemblyName}.dll`);
  const hasRuntimeDll = copyFirst([
    path.join(binDir, 'GodotCSX.Runtime.dll'),
    path.join(buildOutDir, 'GodotCSX.Runtime.dll'),
    path.join(REPO_ROOT, 'sdk', 'GodotCSX.Runtime', 'FullEngine', 'bin', 'Release', 'net10.0', 'GodotCSX.Runtime.dll'),
  ], 'GodotCSX.Runtime.dll');
  const hasRuntimeCfg = copyFirst([
    path.join(binDir, 'GodotCSX.Runtime.runtimeconfig.json'),
    path.join(buildOutDir, 'GodotCSX.Runtime.runtimeconfig.json'),
    path.join(REPO_ROOT, 'sdk', 'GodotCSX.Runtime', 'FullEngine', 'bin', 'Release', 'net10.0', 'GodotCSX.Runtime.runtimeconfig.json'),
  ], 'GodotCSX.Runtime.runtimeconfig.json');
  const metaSrc = path.join(projectDir, '.godotcsx', 'scripts-metadata.json');
  if (fs.existsSync(metaSrc)) {
    fs.copyFileSync(metaSrc, path.join(managedDir, 'scripts-metadata.json'));
  }
  if (!hasGameDll || !hasRuntimeDll) {
    throw new Error(`Missing compiled managed assemblies in ${projectDir} (gameDll=${hasGameDll}, runtimeDll=${hasRuntimeDll}). Run godotcsx build first.`);
  }
  if (!hasRuntimeCfg) {
    fs.writeFileSync(path.join(managedDir, 'GodotCSX.Runtime.runtimeconfig.json'), `${JSON.stringify({
      runtimeOptions: { tfm: 'net10.0', framework: { name: 'Microsoft.NETCore.App', version: '10.0.0' } },
    }, null, 2)}\n`, 'utf8');
  }

  // Copy prebuilt Linux GDExtension .so if available (or record native build note for Linux CI)
  const linuxSoCandidates = [
    path.join(projectDir, 'addons', 'godotcsx_runtime', 'bin', linuxSoName),
    path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'bin', linuxSoName),
  ];
  let nativeSoBundled = false;
  for (const cand of linuxSoCandidates) {
    if (fs.existsSync(cand)) {
      fs.mkdirSync(path.join(outDir, 'addons', 'godotcsx_runtime', 'bin'), { recursive: true });
      fs.copyFileSync(cand, path.join(outDir, 'addons', 'godotcsx_runtime', 'bin', linuxSoName));
      fs.copyFileSync(cand, path.join(outDir, linuxSoName));
      nativeSoBundled = true;
      break;
    }
  }

  // Optional: Bundle official Microsoft Linux .NET 10 runtime (libhostfxr.so + libcoreclr.so + BCL)
  let dotnetRuntimeInfo = null;
  if (bundleDotnet) {
    const rt = await ensureLinuxDotnetRuntime(arch, { version: options.dotnetVersion });
    const dstDotnetDir = path.join(outDir, 'dotnet_runtime');
    copyDirRecursive(rt.dotnetRootDir, dstDotnetDir);
    try { fs.unlinkSync(path.join(dstDotnetDir, '.ready.json')); } catch {}
    dotnetRuntimeInfo = {
      bundled: true,
      rid: rt.rid,
      version: rt.version,
      hostfxrPresent: fs.existsSync(path.join(dstDotnetDir, 'host', 'fxr', rt.version, 'libhostfxr.so')),
      coreclrPresent: fs.existsSync(path.join(dstDotnetDir, 'shared', 'Microsoft.NETCore.App', rt.version, 'libcoreclr.so')),
      dotnetRuntimeMB: toMB(sumDirBytes(dstDotnetDir)),
    };
  }

  // Write Steam Deck / SteamOS / Linux pure-LF launch.sh
  const launchShPath = path.join(outDir, 'launch.sh');
  const launchShContent = buildSteamDeckLaunchSh(exeFileName, bundleDotnet);
  fs.writeFileSync(launchShPath, launchShContent, 'utf8');
  try { fs.chmodSync(launchShPath, 0o755); } catch {}

  // Audit exported .pck for zero bloat leaks (no libs/godotcsx, .pdb, .nupkg, .keystore, .pem, .dll, .so)
  const pckAudit = inspectPckBinary(outPckPath);
  const pckLeaks = pckAudit.forbiddenFiles.filter(f => f.reason !== 'raw_csharp_source');
  const pckTop = pckAudit.top10LargestFiles || [];

  let tarGzInfo = null;
  if (createTarGz) {
    const tarName = `${exeName}-linux-${arch}.tar.gz`;
    const tarPath = path.join(path.dirname(outDir), tarName);
    if (fs.existsSync(tarPath)) fs.unlinkSync(tarPath);
    const tarRes = spawnSync('tar', ['-czf', tarPath, '-C', path.dirname(outDir), path.basename(outDir)], { encoding: 'utf8' });
    if (tarRes.status !== 0 || !fs.existsSync(tarPath)) {
      throw new Error(`tar -czf failed for Linux distribution:\n${tarRes.stdout}\n${tarRes.stderr}`);
    }
    tarGzInfo = {
      tarGzPath: tarPath,
      fileName: tarName,
      sizeMB: toMB(fs.statSync(tarPath).size),
      sha256: sha256File(tarPath),
    };
  }

  const sizesMB = {
    unit: 'MB (1 MB = 1,048,576 bytes)',
    executableMB: toMB(fs.statSync(outExePath).size),
    pckMB: toMB(fs.statSync(outPckPath).size),
    managedDirMB: toMB(sumDirBytes(managedDir)),
    dotnetRuntimeMB: dotnetRuntimeInfo ? dotnetRuntimeInfo.dotnetRuntimeMB : 0,
    totalDirectoryMB: toMB(sumDirBytes(outDir)),
    tarGzMB: tarGzInfo ? tarGzInfo.sizeMB : null,
  };

  const report = {
    schemaVersion: 1,
    command: 'export-linux',
    platform: 'linux',
    arch,
    steamDeckReady: true,
    unitStandard: 'MB (1 MB = 1,048,576 bytes), ms',
    exportedAtUtc: new Date().toISOString(),
    outputDir: outDir,
    executablePath: outExePath,
    pckPath: outPckPath,
    launchScriptPath: launchShPath,
    launchScriptLfOnly: !launchShContent.includes('\r'),
    elfAudit,
    nativeGdExtensionBundled: nativeSoBundled,
    nativeGdExtensionBuildHint: nativeSoBundled
      ? 'Bundled prebuilt Linux GDExtension .so'
      : `Build on Linux/Docker via: scons platform=linux target=template_release arch=${arch} OR cmake -DGODOTCSX_TARGET_PROFILE=LINUX_${arch.toUpperCase()}`,
    dotnetRuntime: dotnetRuntimeInfo,
    pckAudit: {
      entryCount: pckAudit.entryCount,
      pckFileSizeMB: pckAudit.pckFileSizeMB,
      forbiddenCount: pckLeaks.length,
      forbiddenFiles: pckLeaks,
      top5LargestFiles: pckTop.slice(0, 5),
    },
    tarGz: tarGzInfo,
    sizesMB,
    elapsedMs: Date.now() - tStart,
  };

  if (writeReport) {
    fs.writeFileSync(path.join(outDir, 'distribution.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  return report;
}

module.exports = {
  inspectLinuxElfBinary,
  buildSteamDeckLaunchSh,
  exportLinuxPackage,
};
