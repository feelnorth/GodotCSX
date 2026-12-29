'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const PREFERRED_NDK_VERSION = '28.1.13356709';

function listWindowsFixedDrives() {
  if (process.platform !== 'win32') return ['/'];
  const drives = [];
  for (let code = 67; code <= 90; code++) {
    const drv = `${String.fromCharCode(code)}:\\`;
    try {
      if (fs.existsSync(drv)) drives.push(drv);
    } catch {}
  }
  return drives;
}

function compareSemverDesc(a, b) {
  const pa = String(a).split(/[^0-9]+/).filter(Boolean).map(Number);
  const pb = String(b).split(/[^0-9]+/).filter(Boolean).map(Number);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pb[i] || 0) - (pa[i] || 0);
    if (diff !== 0) return diff;
  }
  return String(b).localeCompare(String(a));
}

function isValidAndroidSdk(dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  return fs.existsSync(path.join(dir, 'platform-tools')) || fs.existsSync(path.join(dir, 'build-tools'));
}

function detectAndroidSdk(explicitPath) {
  const candidates = [];
  if (explicitPath) candidates.push(explicitPath);
  if (process.env.ANDROID_SDK_ROOT) candidates.push(process.env.ANDROID_SDK_ROOT);
  if (process.env.ANDROID_HOME) candidates.push(process.env.ANDROID_HOME);
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk'));
  }
  if (process.env.HOME) {
    candidates.push(path.join(process.env.HOME, 'Android', 'Sdk'));
    candidates.push(path.join(process.env.HOME, 'Library', 'Android', 'sdk'));
  }
  if (process.platform === 'win32') {
    for (const drv of listWindowsFixedDrives()) {
      candidates.push(path.join(drv, 'Android', 'Sdk'));
      candidates.push(path.join(drv, 'android-sdk'));
      candidates.push(path.join(drv, 'soft', 'androidSDK'));
      candidates.push(path.join(drv, 'soft', 'android-sdk'));
      candidates.push(path.join(drv, 'soft', 'Android', 'Sdk'));
    }
  }
  for (const cand of candidates) {
    if (isValidAndroidSdk(cand)) return path.resolve(cand);
  }
  return null;
}

function isValidAndroidNdk(dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  const hostTag = process.platform === 'win32'
    ? 'windows-x86_64'
    : (process.platform === 'darwin' ? 'darwin-x86_64' : 'linux-x86_64');
  const clangName = process.platform === 'win32' ? 'clang++.exe' : 'clang++';
  return fs.existsSync(path.join(dir, 'toolchains', 'llvm', 'prebuilt', hostTag, 'bin', clangName));
}

function detectAndroidNdk(options = {}) {
  const sdkRoot = options.sdkRoot || detectAndroidSdk(options.explicitSdk);
  const preferredVer = options.ndkVersion || process.env.ANDROID_NDK_VERSION || PREFERRED_NDK_VERSION;
  const candidates = [];

  if (options.explicitNdk) candidates.push(options.explicitNdk);
  if (process.env.ANDROID_NDK_ROOT) candidates.push(process.env.ANDROID_NDK_ROOT);
  if (process.env.ANDROID_NDK_HOME) candidates.push(process.env.ANDROID_NDK_HOME);
  if (sdkRoot) {
    const ndkParent = path.join(sdkRoot, 'ndk');
    if (fs.existsSync(ndkParent)) {
      candidates.push(path.join(ndkParent, preferredVer));
      const versions = fs.readdirSync(ndkParent, { withFileTypes: true })
        .filter(e => e.isDirectory())
        .map(e => e.name)
        .sort(compareSemverDesc);
      for (const v of versions) {
        candidates.push(path.join(ndkParent, v));
      }
    }
    candidates.push(path.join(sdkRoot, 'ndk-bundle'));
  }

  for (const cand of candidates) {
    if (isValidAndroidNdk(cand)) {
      const resolved = path.resolve(cand);
      const hostTag = process.platform === 'win32'
        ? 'windows-x86_64'
        : (process.platform === 'darwin' ? 'darwin-x86_64' : 'linux-x86_64');
      const llvmBinDir = path.join(resolved, 'toolchains', 'llvm', 'prebuilt', hostTag, 'bin');
      const exeExt = process.platform === 'win32' ? '.exe' : '';
      return {
        ndkRoot: resolved,
        ndkVersion: path.basename(resolved),
        llvmBinDir,
        clang: path.join(llvmBinDir, `clang${exeExt}`),
        clangxx: path.join(llvmBinDir, `clang++${exeExt}`),
        readobj: path.join(llvmBinDir, `llvm-readobj${exeExt}`),
        nm: path.join(llvmBinDir, `llvm-nm${exeExt}`),
      };
    }
  }
  return null;
}

function isValidJavaHome(dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  const exeExt = process.platform === 'win32' ? '.exe' : '';
  return fs.existsSync(path.join(dir, 'bin', `java${exeExt}`)) &&
         fs.existsSync(path.join(dir, 'bin', `keytool${exeExt}`));
}

function detectJavaHome(explicitJava) {
  const candidates = [];
  if (explicitJava) candidates.push(explicitJava);
  if (process.env.JAVA_HOME) candidates.push(process.env.JAVA_HOME);
  if (process.env.JDK_HOME) candidates.push(process.env.JDK_HOME);

  if (process.platform === 'win32') {
    for (const drv of listWindowsFixedDrives()) {
      candidates.push(path.join(drv, 'soft', 'java17'));
      candidates.push(path.join(drv, 'soft', 'jdk17'));
      candidates.push(path.join(drv, 'Java', 'jdk-17'));
      const pfJava = path.join(drv, 'Program Files', 'Java');
      if (fs.existsSync(pfJava)) {
        for (const e of fs.readdirSync(pfJava, { withFileTypes: true }).sort((a, b) => b.name.localeCompare(a.name))) {
          if (e.isDirectory() && /jdk[-_]?17/i.test(e.name)) {
            candidates.push(path.join(pfJava, e.name));
          }
        }
      }
      const msJdk = path.join(drv, 'Program Files', 'Microsoft');
      if (fs.existsSync(msJdk)) {
        for (const e of fs.readdirSync(msJdk, { withFileTypes: true }).sort((a, b) => b.name.localeCompare(a.name))) {
          if (e.isDirectory() && /jdk[-_]?17/i.test(e.name)) {
            candidates.push(path.join(msJdk, e.name));
          }
        }
      }
    }
  }

  for (const cand of candidates) {
    if (isValidJavaHome(cand)) {
      const resolved = path.resolve(cand);
      const exeExt = process.platform === 'win32' ? '.exe' : '';
      return {
        javaHome: resolved,
        java: path.join(resolved, 'bin', `java${exeExt}`),
        keytool: path.join(resolved, 'bin', `keytool${exeExt}`),
      };
    }
  }
  return null;
}

function detectAndroidBuildTools(sdkRoot) {
  if (!sdkRoot) return null;
  const btDir = path.join(sdkRoot, 'build-tools');
  if (!fs.existsSync(btDir)) return null;
  const versions = fs.readdirSync(btDir, { withFileTypes: true })
    .filter(e => e.isDirectory() && !e.name.startsWith('.'))
    .map(e => e.name)
    .sort(compareSemverDesc);

  const signerName = process.platform === 'win32' ? 'apksigner.bat' : 'apksigner';
  const zipalignName = process.platform === 'win32' ? 'zipalign.exe' : 'zipalign';
  for (const v of versions) {
    const dir = path.join(btDir, v);
    const apksigner = path.join(dir, signerName);
    const apksignerJar = path.join(dir, 'lib', 'apksigner.jar');
    const zipalign = path.join(dir, zipalignName);
    if (fs.existsSync(apksigner) || fs.existsSync(apksignerJar)) {
      return {
        version: v,
        dir,
        apksigner: fs.existsSync(apksigner) ? apksigner : null,
        apksignerJar: fs.existsSync(apksignerJar) ? apksignerJar : null,
        zipalign: fs.existsSync(zipalign) ? zipalign : null,
      };
    }
  }
  return null;
}

function detectAdb(sdkRoot) {
  const exeName = process.platform === 'win32' ? 'adb.exe' : 'adb';
  if (sdkRoot) {
    const cand = path.join(sdkRoot, 'platform-tools', exeName);
    if (fs.existsSync(cand)) return cand;
  }
  const whichCmd = process.platform === 'win32' ? 'where' : 'which';
  const res = spawnSync(whichCmd, ['adb'], { encoding: 'utf8' });
  if (res.status === 0 && res.stdout) {
    const first = res.stdout.trim().split(/\r?\n/)[0];
    if (first && fs.existsSync(first)) return first;
  }
  return null;
}

function detectGodotConsoleBin(explicitGodot) {
  const candidates = [];
  if (explicitGodot) candidates.push(explicitGodot);
  if (process.env.GODOT_EDITOR) candidates.push(process.env.GODOT_EDITOR);
  if (process.env.GODOT_BIN) candidates.push(process.env.GODOT_BIN);

  if (process.platform === 'win32') {
    for (const drv of listWindowsFixedDrives()) {
      candidates.push(path.join(drv, 'Godot_v4.6.2', 'Godot_v4.6.2-stable_win64_console.exe'));
      candidates.push(path.join(drv, 'soft', 'Godot_v4.6.2', 'Godot_v4.6.2-stable_win64_console.exe'));
      candidates.push(path.join(drv, 'Godot', 'Godot_v4.6.2-stable_win64_console.exe'));
    }
  }

  for (const cand of candidates) {
    if (cand && fs.existsSync(cand)) return path.resolve(cand);
  }
  return null;
}

function detectOfficialAndroidTemplatesDir() {
  const candidates = [];
  if (process.env.GODOT_EXPORT_TEMPLATES_DIR) {
    candidates.push(process.env.GODOT_EXPORT_TEMPLATES_DIR);
  }
  if (process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, 'Godot', 'export_templates', '4.6.2.stable'));
  }
  if (process.env.HOME) {
    candidates.push(path.join(process.env.HOME, '.local', 'share', 'godot', 'export_templates', '4.6.2.stable'));
    candidates.push(path.join(process.env.HOME, 'Library', 'Application Support', 'Godot', 'export_templates', '4.6.2.stable'));
  }
  for (const dir of candidates) {
    if (dir && fs.existsSync(path.join(dir, 'android_release.apk'))) {
      return path.resolve(dir);
    }
  }
  return null;
}

function probeAndroidEnvironment(options = {}) {
  const sdkRoot = detectAndroidSdk(options.sdkRoot);
  const ndk = detectAndroidNdk({ sdkRoot, explicitNdk: options.ndkRoot, ndkVersion: options.ndkVersion });
  const java = detectJavaHome(options.javaHome);
  const buildTools = detectAndroidBuildTools(sdkRoot);
  const adb = detectAdb(sdkRoot);
  const godotBin = detectGodotConsoleBin(options.godotBin);
  const templatesDir = detectOfficialAndroidTemplatesDir();
  return {
    sdkRoot,
    ndk,
    java,
    buildTools,
    adb,
    godotBin,
    templatesDir,
  };
}

module.exports = {
  PREFERRED_NDK_VERSION,
  detectAndroidSdk,
  detectAndroidNdk,
  detectJavaHome,
  detectAndroidBuildTools,
  detectAdb,
  detectGodotConsoleBin,
  detectOfficialAndroidTemplatesDir,
  probeAndroidEnvironment,
};
