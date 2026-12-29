#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { ensureAndroidMonoRuntime, normalizeArch: normalizeAndroidArch } = require('./fetch-android-mono-runtime.cjs');
const { probeAndroidEnvironment } = require('./android-env-probe.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');
const GODOT_CPP_URL = 'https://github.com/godotengine/godot-cpp.git';
const GODOT_CPP_COMMIT = '6c9ee5d7ea2d94051968c4c048309eb6b3b04b5d';
const GODOT_CPP_DIR = path.join(REPO_ROOT, '.tools', 'godot-cpp');
const NATIVE_DIR = path.join(REPO_ROOT, 'native', 'godotcsx_runtime');
const API_FILE = path.join(REPO_ROOT, 'stage0', 'web', 'project', 'extension_api.json');

function readFlagValue(argv, idx, flagName) {
  const cur = argv[idx];
  const eqPrefix = `${flagName}=`;
  if (cur.startsWith(eqPrefix)) {
    return { value: cur.slice(eqPrefix.length), nextIdx: idx };
  }
  if (cur === flagName && idx + 1 < argv.length) {
    return { value: argv[idx + 1], nextIdx: idx + 1 };
  }
  return null;
}

function parseArgs(argv) {
  const opts = {
    targets: ['template_release', 'template_debug'],
    jobs: Math.max(2, Math.min(8, os.cpus().length)),
    arch: null,
    platform: 'windows',
    androidApiLevel: '24',
    ndkVersion: null,
    skipGitCheck: false,
  };
  const explicitTargets = [];
  for (let i = 2; i < argv.length; i++) {
    let m;
    if ((m = readFlagValue(argv, i, '--target'))) {
      explicitTargets.push(m.value);
      i = m.nextIdx;
    } else if ((m = readFlagValue(argv, i, '--jobs'))) {
      opts.jobs = Number(m.value) || opts.jobs;
      i = m.nextIdx;
    } else if ((m = readFlagValue(argv, i, '--arch'))) {
      opts.arch = m.value;
      i = m.nextIdx;
    } else if ((m = readFlagValue(argv, i, '--platform'))) {
      opts.platform = String(m.value).trim().toLowerCase();
      i = m.nextIdx;
    } else if ((m = readFlagValue(argv, i, '--android-api-level'))) {
      opts.androidApiLevel = String(m.value);
      i = m.nextIdx;
    } else if ((m = readFlagValue(argv, i, '--ndk-version'))) {
      opts.ndkVersion = String(m.value);
      i = m.nextIdx;
    } else if (argv[i] === '--skip-git-check') {
      opts.skipGitCheck = true;
    }
  }
  if (explicitTargets.length > 0) opts.targets = explicitTargets;
  if (!opts.arch) {
    opts.arch = opts.platform === 'android' ? 'arm64' : 'x86_64';
  }
  if (opts.platform === 'android') {
    opts.arch = normalizeAndroidArch(opts.arch);
  }
  return opts;
}

function runChecked(cmd, args, options = {}) {
  const res = spawnSync(cmd, args, {
    stdio: 'inherit',
    shell: false,
    ...options,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}`);
  }
  return res;
}

function ensureGodotCppCheckout() {
  if (!fs.existsSync(path.join(GODOT_CPP_DIR, '.git'))) {
    fs.mkdirSync(path.dirname(GODOT_CPP_DIR), { recursive: true });
    runChecked('git', ['clone', GODOT_CPP_URL, GODOT_CPP_DIR]);
  }
  const headRes = spawnSync('git', ['-C', GODOT_CPP_DIR, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  const head = (headRes.stdout || '').trim();
  if (head !== GODOT_CPP_COMMIT) {
    runChecked('git', ['-C', GODOT_CPP_DIR, 'fetch', '--all', '--tags']);
    runChecked('git', ['-C', GODOT_CPP_DIR, 'checkout', GODOT_CPP_COMMIT]);
  }
  const verified = spawnSync('git', ['-C', GODOT_CPP_DIR, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  if ((verified.stdout || '').trim() !== GODOT_CPP_COMMIT) {
    throw new Error(`godot-cpp commit mismatch: expected ${GODOT_CPP_COMMIT}, got ${(verified.stdout || '').trim()}`);
  }
  return GODOT_CPP_COMMIT;
}

function findVcvars64() {
  if (process.env.GODOTCSX_VCVARS64 && fs.existsSync(process.env.GODOTCSX_VCVARS64)) {
    return process.env.GODOTCSX_VCVARS64;
  }

  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const vswhere = path.join(pf86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  if (fs.existsSync(vswhere)) {
    const res = spawnSync(
      vswhere,
      ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'],
      { encoding: 'utf8' }
    );
    const inst = (res.stdout || '').trim().split(/\r?\n/)[0];
    if (inst) {
      const cand = path.join(inst, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
      if (fs.existsSync(cand)) return cand;
    }
  }

  const roots = [process.env.ProgramFiles || 'C:\\Program Files', pf86];
  const years = ['2026', '2022', '2019'];
  const editions = ['Enterprise', 'Professional', 'Community', 'BuildTools'];
  for (const r of roots) {
    for (const y of years) {
      for (const e of editions) {
        const cand = path.join(r, 'Microsoft Visual Studio', y, e, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
        if (fs.existsSync(cand)) return cand;
      }
    }
  }
  throw new Error('Could not locate Visual Studio vcvars64.bat. Install MSVC x64 tools or set GODOTCSX_VCVARS64.');
}

function buildWindowsTarget(target, opts, vcvars64) {
  const startMs = Date.now();
  const sconsArgs = [
    `platform=windows`,
    `target=${target}`,
    `arch=${opts.arch}`,
    `godot_cpp_dir=${GODOT_CPP_DIR}`,
    `custom_api_file=${API_FILE}`,
    `-j${opts.jobs}`,
  ].join(' ');

  const cmdLine = `call "${vcvars64}" && cd /d "${NATIVE_DIR}" && python -m SCons ${sconsArgs}`;
  const res = spawnSync(cmdLine, {
    stdio: 'inherit',
    shell: true,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`SCons build failed (${res.status}) for platform=windows target=${target}`);
  }

  const dllPath = path.join(NATIVE_DIR, 'bin', `godotcsx_runtime.windows.${target}.${opts.arch}.dll`);
  if (!fs.existsSync(dllPath)) {
    throw new Error(`Expected output DLL missing after build: ${dllPath}`);
  }
  const sizeBytes = fs.statSync(dllPath).size;
  const elapsedMs = Date.now() - startMs;
  return {
    platform: 'windows',
    arch: opts.arch,
    target,
    dllPath,
    outputPath: dllPath,
    sizeMB: Number((sizeBytes / 1048576).toFixed(4)),
    elapsedMs,
  };
}

function stageAndroidMonoDeps(monoInfo) {
  const destDir = path.join(NATIVE_DIR, 'bin', 'android', monoInfo.abi);
  fs.mkdirSync(destDir, { recursive: true });
  const staged = [];
  for (const soName of ['libmonosgen-2.0.so', 'libSystem.Native.so']) {
    const src = path.join(monoInfo.nativeDir, soName);
    if (fs.existsSync(src)) {
      const dst = path.join(destDir, soName);
      fs.copyFileSync(src, dst);
      staged.push({
        name: soName,
        path: dst,
        sizeMB: Number((fs.statSync(dst).size / 1048576).toFixed(4)),
      });
    }
  }
  return staged;
}

function buildAndroidTarget(target, opts, androidEnv, monoInfo) {
  const startMs = Date.now();
  const sconsArgs = [
    '-m',
    'SCons',
    'platform=android',
    `target=${target}`,
    `arch=${opts.arch}`,
    `android_api_level=${opts.androidApiLevel}`,
    `ndk_version=${androidEnv.ndk.ndkVersion}`,
    `godot_cpp_dir=${GODOT_CPP_DIR}`,
    `custom_api_file=${API_FILE}`,
    `mono_include_dir=${monoInfo.includeDir}`,
    `mono_lib_dir=${monoInfo.nativeDir}`,
    `-j${opts.jobs}`,
  ];
  if (androidEnv.sdkRoot) {
    sconsArgs.push(`ANDROID_HOME=${androidEnv.sdkRoot}`);
  }

  const childEnv = {
    ...process.env,
    ANDROID_HOME: androidEnv.sdkRoot || process.env.ANDROID_HOME || '',
    ANDROID_SDK_ROOT: androidEnv.sdkRoot || process.env.ANDROID_SDK_ROOT || '',
    ANDROID_NDK_ROOT: androidEnv.ndk.ndkRoot,
    PATH: `${androidEnv.ndk.llvmBinDir}${path.delimiter}${process.env.PATH || ''}`,
  };

  const res = spawnSync('python', sconsArgs, {
    cwd: NATIVE_DIR,
    env: childEnv,
    stdio: 'inherit',
    shell: false,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`SCons build failed (${res.status}) for platform=android arch=${opts.arch} target=${target}`);
  }

  const soPath = path.join(NATIVE_DIR, 'bin', `libgodotcsx_runtime.android.${target}.${opts.arch}.so`);
  if (!fs.existsSync(soPath)) {
    throw new Error(`Expected Android output .so missing after build: ${soPath}`);
  }
  const sizeBytes = fs.statSync(soPath).size;
  const elapsedMs = Date.now() - startMs;
  return {
    platform: 'android',
    arch: opts.arch,
    abi: monoInfo.abi,
    target,
    outputPath: soPath,
    sizeMB: Number((sizeBytes / 1048576).toFixed(4)),
    elapsedMs,
  };
}

async function main() {
  const opts = parseArgs(process.argv);
  const commit = opts.skipGitCheck ? GODOT_CPP_COMMIT : ensureGodotCppCheckout();
  const outputs = [];

  if (opts.platform === 'windows') {
    const vcvars64 = findVcvars64();
    for (const target of opts.targets) {
      outputs.push(buildWindowsTarget(target, opts, vcvars64));
    }
    console.log(JSON.stringify({
      godotCppCommit: commit,
      platform: opts.platform,
      arch: opts.arch,
      outputs,
    }, null, 2));
    return;
  }

  if (opts.platform === 'android') {
    const androidEnv = probeAndroidEnvironment({ ndkVersion: opts.ndkVersion });
    if (!androidEnv.ndk) {
      throw new Error('Unable to locate Android NDK. Set ANDROID_NDK_ROOT or ANDROID_SDK_ROOT/ANDROID_HOME with NDK installed.');
    }
    const monoInfo = await ensureAndroidMonoRuntime(opts.arch);
    const stagedDeps = stageAndroidMonoDeps(monoInfo);
    for (const target of opts.targets) {
      outputs.push(buildAndroidTarget(target, opts, androidEnv, monoInfo));
    }
    console.log(JSON.stringify({
      godotCppCommit: commit,
      platform: opts.platform,
      arch: opts.arch,
      abi: monoInfo.abi,
      ndkVersion: androidEnv.ndk.ndkVersion,
      monoPackage: `${monoInfo.packageId} ${monoInfo.version}`,
      stagedDeps,
      outputs,
    }, null, 2));
    return;
  }

  throw new Error(`Unsupported --platform='${opts.platform}'. Expected 'windows' or 'android'.`);
}

if (require.main === module) {
  main().catch(err => {
    console.error(`[build-native-runtime] ERROR: ${err.message || err}`);
    process.exit(1);
  });
}

module.exports = {
  GODOT_CPP_COMMIT,
  parseArgs,
  findVcvars64,
  ensureGodotCppCheckout,
  buildWindowsTarget,
  buildAndroidTarget,
  stageAndroidMonoDeps,
};
