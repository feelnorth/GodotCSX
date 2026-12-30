'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const cli = require(path.join(REPO_ROOT, 'tools', 'godotcsx-cli', 'godotcsx-cli.cjs'));
const linuxFetch = require(path.join(REPO_ROOT, 'tools', 'fetch-linux-dotnet-runtime.cjs'));
const linuxExp = require(path.join(REPO_ROOT, 'tools', 'export-linux.cjs'));
const appleOhos = require(path.join(REPO_ROOT, 'tools', 'export-apple-and-ohos.cjs'));
const adbCheck = require(path.join(REPO_ROOT, 'tools', 'run-android-adb-check.cjs'));

test('STAGE4-003: CLI preserves STAGE3_SUBCOMMANDS (14) and exposes all 6 STAGE4_SUBCOMMANDS in ALL_SUBCOMMANDS', () => {
  assert.equal(cli.STAGE3_SUBCOMMANDS.length, 14);
  for (const cmd of ['pack-release', 'export-linux', 'export-macos', 'prepare-ios', 'prepare-harmonyos-next', 'android-run']) {
    assert.ok(cli.STAGE4_SUBCOMMANDS.includes(cmd), `STAGE4_SUBCOMMANDS missing ${cmd}`);
    assert.ok(cli.ALL_SUBCOMMANDS.includes(cmd), `ALL_SUBCOMMANDS missing ${cmd}`);
  }
  assert.equal(cli.ALL_SUBCOMMANDS.length, cli.STAGE3_SUBCOMMANDS.length + cli.STAGE4_SUBCOMMANDS.length);
  assert.equal(typeof cli.cmdExportLinux, 'function');
  assert.equal(typeof cli.cmdExportMacOs, 'function');
  assert.equal(typeof cli.cmdPrepareIos, 'function');
  assert.equal(typeof cli.cmdPrepareHarmonyOsNext, 'function');
  assert.equal(typeof cli.cmdAndroidRun, 'function');
});

test('STAGE4-003: Native host C++, CMakeLists.txt, SConstruct, and .gdextension template cover POSIX CoreCLR & Jitless Mono (iOS/OHOS)', () => {
  const hostCpp = fs.readFileSync(path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'src', 'godotcsx_coreclr_host.cpp'), 'utf8');
  assert.ok(hostCpp.includes('GODOTCSX_USE_DESKTOP_CORECLR'));
  assert.ok(hostCpp.includes('GODOTCSX_USE_MONO_VM'));
  assert.ok(hostCpp.includes('libhostfxr.so'));
  assert.ok(hostCpp.includes('libhostfxr.dylib'));
  assert.ok(hostCpp.includes('dlopen('));
  assert.ok(hostCpp.includes('MONO_AOT_MODE_INTERP_ONLY'));
  assert.ok(hostCpp.includes('GODOTCSX_IS_OHOS'));
  assert.ok(hostCpp.includes('GODOTCSX_IS_IOS'));

  const cmakeText = fs.readFileSync(path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'CMakeLists.txt'), 'utf8');
  for (const prof of ['LINUX_X86_64', 'LINUX_ARM64', 'MACOS_UNIVERSAL', 'IOS_ARM64', 'OHOS_ARM64', 'ANDROID']) {
    assert.ok(cmakeText.includes(prof), `CMakeLists.txt missing profile ${prof}`);
  }

  const sconsText = fs.readFileSync(path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'SConstruct'), 'utf8');
  assert.ok(sconsText.includes('platform == "linux"'));
  assert.ok(sconsText.includes('platform == "macos"'));

  const gdextText = fs.readFileSync(path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'godotcsx_runtime.gdextension.template'), 'utf8');
  for (const entry of ['windows.release.x86_64', 'linux.release.x86_64', 'linux.release.arm64', 'macos.release', 'android.release.arm64', 'ios.release.arm64']) {
    assert.ok(gdextText.includes(entry), `gdextension template missing ${entry}`);
  }
});

test('STAGE4-003: Linux ELF64 inspector, Steam Deck pure-LF launch.sh, and NuGet Linux runtime URL builder work offline', () => {
  assert.equal(linuxFetch.normalizeLinuxArch('x64'), 'x86_64');
  assert.equal(linuxFetch.normalizeLinuxArch('aarch64'), 'arm64');
  assert.throws(() => linuxFetch.normalizeLinuxArch('mips'), /Unsupported Linux arch/);

  const url = linuxFetch.buildNugetUrl('Microsoft.NETCore.App.Runtime.linux-x64', '10.0.16');
  assert.equal(url, 'https://api.nuget.org/v3-flatcontainer/microsoft.netcore.app.runtime.linux-x64/10.0.16/microsoft.netcore.app.runtime.linux-x64.10.0.16.nupkg');

  const launchSh = linuxExp.buildSteamDeckLaunchSh('Demo3D.x86_64', true);
  assert.ok(!launchSh.includes('\r'), 'launch.sh must strictly use LF line endings');
  assert.ok(launchSh.includes('GODOTCSX_DOTNET_ROOT'));
  assert.ok(launchSh.includes('LD_LIBRARY_PATH'));
  assert.ok(launchSh.includes('exec "${SCRIPT_DIR}/Demo3D.x86_64" "$@"'));

  // Synthetic ELF64 x86-64 header check + non-ELF rejection
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-s403-elf-'));
  try {
    const elfPath = path.join(tmp, 'test.x86_64');
    const hdr = Buffer.alloc(64, 0);
    hdr[0] = 0x7f; hdr[1] = 0x45; hdr[2] = 0x4c; hdr[3] = 0x46;
    hdr[4] = 2; // ELFCLASS64
    hdr[5] = 1; // little endian
    hdr.writeUInt16LE(62, 18); // EM_X86_64
    fs.writeFileSync(elfPath, hdr);
    const ok = linuxExp.inspectLinuxElfBinary(elfPath);
    assert.equal(ok.validElf, true);
    assert.equal(ok.arch, 'x86_64');

    const badPath = path.join(tmp, 'not-elf.bin');
    fs.writeFileSync(badPath, Buffer.from('MZ' + '0'.repeat(64)));
    assert.equal(linuxExp.inspectLinuxElfBinary(badPath).validElf, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('STAGE4-003: HarmonyOS NEXT strict 3-segment bundleName validator, Mach-O inspector, and ADB offline fallback work cleanly', () => {
  assert.equal(appleOhos.validateHarmonyBundleName('com.godotcsx.squashthecreeps3d'), 'com.godotcsx.squashthecreeps3d');
  assert.throws(() => appleOhos.validateHarmonyBundleName('com.onlytwo'), /at least 3 dot-separated/);
  assert.throws(() => appleOhos.validateHarmonyBundleName('Com.Upper.Bad'), /at least 3 dot-separated/);
  assert.throws(() => appleOhos.validateHarmonyBundleName(''), /at least 3 dot-separated/);

  // Mach-O Universal FAT & 64-bit magic check
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-s403-macho-'));
  try {
    const fatPath = path.join(tmp, 'universal');
    const fat = Buffer.alloc(16);
    fat.writeUInt32BE(0xcafebabe, 0);
    fs.writeFileSync(fatPath, fat);
    const fatRes = appleOhos.inspectMachOBinary(fatPath);
    assert.equal(fatRes.validMachO, true);
    assert.equal(fatRes.kind, 'fat_universal');

    const armPath = path.join(tmp, 'arm64');
    const arm = Buffer.alloc(16);
    arm.writeUInt32LE(0xfeedfacf, 0);
    fs.writeFileSync(armPath, arm);
    assert.equal(appleOhos.inspectMachOBinary(armPath).validMachO, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // ADB check with non-existent adb executable & ifOnline=true returns offline_skipped gracefully
  const adbRes = adbCheck.runAndroidAdbCheck({ adb: path.join(os.tmpdir(), 'nonexistent-adb-exe'), ifOnline: true });
  assert.equal(adbRes.status, 'offline_skipped');
  assert.equal(adbRes.passed, true);
  assert.ok(adbRes.unitStandard.includes('MB'));
});

test('STAGE4-003: Studio export center includes Linux/Apple/HarmonyOS/ADB controls, synced to sample, and packager includes new modules with zero leaks', () => {
  const sdkEc = fs.readFileSync(path.join(REPO_ROOT, 'sdk', 'addons', 'godotcsx_editor', 'godotcsx_export_center.gd'), 'utf8');
  const sampleEc = fs.readFileSync(path.join(REPO_ROOT, 'samples', 'squash-the-creeps-3d', 'addons', 'godotcsx_editor', 'godotcsx_export_center.gd'), 'utf8');
  assert.equal(sdkEc, sampleEc);
  for (const token of ['"linux"', '"apple"', '"harmonyos"', 'AndroidAdbRunButton', 'export-linux', 'export-macos', 'prepare-ios', 'prepare-harmonyos-next', 'android-run']) {
    assert.ok(sdkEc.includes(token), `godotcsx_export_center.gd missing ${token}`);
  }

  const pkgText = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'package-release', 'package-godotcsx-release.cjs'), 'utf8');
  for (const rel of ['tools/export-linux.cjs', 'tools/fetch-linux-dotnet-runtime.cjs', 'tools/export-apple-and-ohos.cjs', 'CMakeLists.txt']) {
    assert.ok(pkgText.includes(rel), `package-godotcsx-release.cjs missing ${rel}`);
  }

  // Zero hardcoded machine paths or real AppIDs in new STAGE4-003 files
  const scanFiles = [
    path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'src', 'godotcsx_coreclr_host.cpp'),
    path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'CMakeLists.txt'),
    path.join(REPO_ROOT, 'tools', 'fetch-linux-dotnet-runtime.cjs'),
    path.join(REPO_ROOT, 'tools', 'export-linux.cjs'),
    path.join(REPO_ROOT, 'tools', 'export-apple-and-ohos.cjs'),
    path.join(REPO_ROOT, 'tools', 'run-android-adb-check.cjs'),
  ];
  const forbiddenRe = /[A-Za-z]:\\(?:soft\\|Godot_v|Users\\|project\\)|(?:wx|tt)(?!0{16})[0-9a-f]{16}/i;
  for (const fp of scanFiles) {
    const content = fs.readFileSync(fp, 'utf8');
    assert.ok(!forbiddenRe.test(content), `Forbidden hardcoded path or secret found in ${path.relative(REPO_ROOT, fp)}`);
  }
});
