#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const GODOT_CPP_URL = 'https://github.com/godotengine/godot-cpp.git';
const GODOT_CPP_COMMIT = '6c9ee5d7ea2d94051968c4c048309eb6b3b04b5d';
const GODOT_CPP_DIR = path.join(REPO_ROOT, '.tools', 'godot-cpp');
const NATIVE_DIR = path.join(REPO_ROOT, 'native', 'godotcsx_runtime');
const API_FILE = path.join(REPO_ROOT, 'stage0', 'web', 'project', 'extension_api.json');

function parseArgs(argv) {
  const opts = {
    targets: ['template_release', 'template_debug'],
    jobs: Math.max(2, Math.min(8, os.cpus().length)),
    arch: 'x86_64',
    platform: 'windows',
    skipGitCheck: false
  };
  const explicitTargets = [];
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--target' && argv[i + 1]) explicitTargets.push(argv[++i]);
    else if (a === '--jobs' && argv[i + 1]) opts.jobs = Number(argv[++i]) || opts.jobs;
    else if (a === '--arch' && argv[i + 1]) opts.arch = argv[++i];
    else if (a === '--skip-git-check') opts.skipGitCheck = true;
  }
  if (explicitTargets.length > 0) opts.targets = explicitTargets;
  return opts;
}

function runChecked(cmd, args, options = {}) {
  const res = spawnSync(cmd, args, {
    stdio: 'inherit',
    shell: false,
    ...options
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
    const res = spawnSync(vswhere, ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'], {
      encoding: 'utf8'
    });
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

function buildTarget(target, opts, vcvars64) {
  const startMs = Date.now();
  const sconsArgs = [
    `platform=${opts.platform}`,
    `target=${target}`,
    `arch=${opts.arch}`,
    `godot_cpp_dir=${GODOT_CPP_DIR}`,
    `custom_api_file=${API_FILE}`,
    `-j${opts.jobs}`
  ].join(' ');

  const cmdLine = `call "${vcvars64}" && cd /d "${NATIVE_DIR}" && python -m SCons ${sconsArgs}`;
  const res = spawnSync(cmdLine, {
    stdio: 'inherit',
    shell: true
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`SCons build failed (${res.status}) for target=${target}`);
  }

  const dllPath = path.join(NATIVE_DIR, 'bin', `godotcsx_runtime.${opts.platform}.${target}.${opts.arch}.dll`);
  if (!fs.existsSync(dllPath)) {
    throw new Error(`Expected output DLL missing after build: ${dllPath}`);
  }
  const sizeBytes = fs.statSync(dllPath).size;
  const elapsedMs = Date.now() - startMs;
  return {
    target,
    dllPath,
    sizeMB: Number((sizeBytes / 1048576).toFixed(4)),
    elapsedMs
  };
}

function main() {
  const opts = parseArgs(process.argv);
  const commit = opts.skipGitCheck ? GODOT_CPP_COMMIT : ensureGodotCppCheckout();
  const vcvars64 = findVcvars64();
  const outputs = [];
  for (const target of opts.targets) {
    outputs.push(buildTarget(target, opts, vcvars64));
  }
  console.log(JSON.stringify({
    godotCppCommit: commit,
    platform: opts.platform,
    arch: opts.arch,
    outputs
  }, null, 2));
}

if (require.main === module) {
  main();
}

module.exports = {
  GODOT_CPP_COMMIT,
  findVcvars64,
  ensureGodotCppCheckout,
  buildTarget
};
