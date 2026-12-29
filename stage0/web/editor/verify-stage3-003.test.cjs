'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const {
  DEFAULT_VERSION,
  ARCH_PACKAGE_MAP,
  normalizeArch,
  buildNugetFlatContainerUrl,
} = require(path.join(REPO_ROOT, 'tools', 'fetch-android-mono-runtime.cjs'));
const { parseArgs: parseNativeBuildArgs } = require(path.join(REPO_ROOT, 'tools', 'build-native-runtime.cjs'));
const {
  buildAndroidBclBundle,
  parseBclBundleGz,
  buildAndroidExportPresetsCfg,
  isManagedClrPeDll,
} = require(path.join(REPO_ROOT, 'tools', 'export-android-apk.cjs'));
const { parseReadobjOutput, parseNmSymbols } = require(path.join(REPO_ROOT, 'tools', 'audit-android-elf.cjs'));
const { parseAdbDevicesOutput } = require(path.join(REPO_ROOT, 'tools', 'run-android-adb-check.cjs'));

test('STAGE3-003 Android Mono NuGet fetcher targets official .NET 10.0.16 arm64 & x64 packages', () => {
  assert.equal(DEFAULT_VERSION, '10.0.16');
  assert.equal(normalizeArch('arm64-v8a'), 'arm64');
  assert.equal(normalizeArch('aarch64'), 'arm64');
  assert.equal(normalizeArch('x64'), 'x86_64');
  assert.equal(normalizeArch('x86_64'), 'x86_64');
  assert.throws(() => normalizeArch('armv7'), /Unsupported Android arch/);

  assert.equal(ARCH_PACKAGE_MAP.arm64.packageId, 'Microsoft.NETCore.App.Runtime.Mono.android-arm64');
  assert.equal(ARCH_PACKAGE_MAP.x86_64.packageId, 'Microsoft.NETCore.App.Runtime.Mono.android-x64');
  assert.equal(
    buildNugetFlatContainerUrl(ARCH_PACKAGE_MAP.arm64.packageId, '10.0.16'),
    'https://api.nuget.org/v3-flatcontainer/microsoft.netcore.app.runtime.mono.android-arm64/10.0.16/microsoft.netcore.app.runtime.mono.android-arm64.10.0.16.nupkg'
  );
});

test('STAGE3-003 native build config, SConstruct, register_types, host backend, and .gdextension template meet Android 16KB & Mono requirements', () => {
  const sconstruct = fs.readFileSync(path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'SConstruct'), 'utf8');
  const regCpp = fs.readFileSync(path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'src', 'register_types.cpp'), 'utf8');
  const hostCpp = fs.readFileSync(path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'src', 'godotcsx_coreclr_host.cpp'), 'utf8');
  const gdext = fs.readFileSync(path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'godotcsx_runtime.gdextension.template'), 'utf8');
  const gitignore = fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8');

  // 16 KB page alignment & Mono/Android NDK link flags
  assert.ok(sconstruct.includes('-Wl,-z,max-page-size=16384'), 'SConstruct must enforce 16 KB page alignment');
  assert.ok(sconstruct.includes('-lmonosgen-2.0'), 'SConstruct must link libmonosgen-2.0');
  assert.ok(sconstruct.includes('-llog'), 'SConstruct must link liblog');

  // Dual entry point compatibility (godotcsx_runtime_library_init + godotcsx_library_init)
  assert.ok(regCpp.includes('GDExtensionBool GDE_EXPORT godotcsx_runtime_library_init'), 'Primary entry symbol must exist');
  assert.ok(regCpp.includes('GDExtensionBool GDE_EXPORT godotcsx_library_init'), 'Compatibility alias godotcsx_library_init must exist');

  // Android MonoVM embedding + HotUpdate dual-slot & rollback
  assert.ok(hostCpp.includes('#elif defined(__ANDROID__)'), 'Android Mono host backend must be present');
  assert.ok(hostCpp.includes('monovm_initialize'), 'Android host must initialize MonoVM');
  assert.ok(hostCpp.includes('mono_jit_init_version'), 'Android host must boot Mono JIT domain');
  assert.ok(hostCpp.includes('InitializeFromMono'), 'Android host must invoke NativeHostEntry.InitializeFromMono');
  assert.ok(hostCpp.includes('GODOTCSX_HOTUPDATE_BOOT'), 'Cross-platform HotUpdate boot sequence must run on Android');

  // .gdextension template libraries & dependencies
  assert.ok(gdext.includes('entry_symbol = "godotcsx_runtime_library_init"'));
  assert.ok(gdext.includes('windows.release.x86_64 ='));
  assert.ok(gdext.includes('android.release.arm64 = "res://addons/godotcsx_runtime/bin/libgodotcsx_runtime.android.template_release.arm64.so"'));
  assert.ok(gdext.includes('android.release.x86_64 = "res://addons/godotcsx_runtime/bin/libgodotcsx_runtime.android.template_release.x86_64.so"'));
  assert.ok(gdext.includes('[dependencies]'));
  assert.ok(gdext.includes('android.arm64 =') && gdext.includes('arm64-v8a/libmonosgen-2.0.so'));
  assert.ok(gdext.includes('android.x86_64 =') && gdext.includes('x86_64/libmonosgen-2.0.so'));

  // .gitignore protects keystores and idsig
  assert.ok(gitignore.includes('*.keystore'));
  assert.ok(gitignore.includes('*.jks'));
  assert.ok(gitignore.includes('*.idsig'));

  // build-native-runtime CLI parsing supports both --flag=value and --flag value
  const parsedAnd = parseNativeBuildArgs(['node', 'script', '--platform=android', '--arch=arm64', '--target=template_release']);
  assert.equal(parsedAnd.platform, 'android');
  assert.equal(parsedAnd.arch, 'arm64');
  assert.deepEqual(parsedAnd.targets, ['template_release']);

  const parsedWin = parseNativeBuildArgs(['node', 'script', '--platform', 'windows', '--arch', 'x86_64']);
  assert.equal(parsedWin.platform, 'windows');
  assert.equal(parsedWin.arch, 'x86_64');
});

test('STAGE3-003 Android BCL bundle pack/unpack round-trip & managed export preset excludes desktop/wasm/keystore leaks', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-s303-bcl-'));
  try {
    const nativeDir = path.join(tmpDir, 'native');
    const libDir = path.join(tmpDir, 'lib');
    fs.mkdirSync(nativeDir, { recursive: true });
    fs.mkdirSync(libDir, { recursive: true });

    const coreLibPath = path.join(nativeDir, 'System.Private.CoreLib.dll');
    fs.writeFileSync(coreLibPath, Buffer.from('CORELIB_MOCK_PAYLOAD'));
    fs.writeFileSync(path.join(libDir, 'System.Linq.dll'), Buffer.from('LINQ_MOCK_PAYLOAD'));
    fs.writeFileSync(path.join(libDir, 'System.Text.Json.dll'), Buffer.from('JSON_MOCK_PAYLOAD'));
    // Should be excluded by BCL filter
    fs.writeFileSync(path.join(libDir, 'Microsoft.VisualBasic.dll'), Buffer.from('VB_BLOAT'));

    const gzPath = path.join(tmpDir, 'out', 'bcl-bundle.gz');
    const info = buildAndroidBclBundle({ coreLib: coreLibPath, libDir }, gzPath);
    assert.equal(info.assemblyCount, 3);
    assert.equal(info.assemblyNames[0], 'System.Private.CoreLib.dll');
    assert.ok(!info.assemblyNames.includes('Microsoft.VisualBasic.dll'));

    const unpacked = parseBclBundleGz(fs.readFileSync(gzPath));
    assert.equal(unpacked.size, 3);
    assert.equal(unpacked.get('System.Private.CoreLib.dll').toString(), 'CORELIB_MOCK_PAYLOAD');
    assert.equal(unpacked.get('System.Linq.dll').toString(), 'LINQ_MOCK_PAYLOAD');
    assert.equal(unpacked.get('System.Text.Json.dll').toString(), 'JSON_MOCK_PAYLOAD');

    const cfg = buildAndroidExportPresetsCfg({
      packageId: 'com.godotcsx.test3d',
      appName: 'Test3D',
      arches: ['arm64', 'x86_64'],
      keystorePath: '/tmp/ignored/debug.keystore',
      keystoreUser: 'debug',
      keystorePassword: 'secret',
    });
    assert.ok(cfg.includes('gradle_build/use_gradle_build=false'), 'Must use official prebuilt APK template');
    assert.ok(cfg.includes('custom_template/release=""'), 'Must use unmodified official template');
    assert.ok(cfg.includes('architectures/arm64-v8a=true'));
    assert.ok(cfg.includes('architectures/x86_64=true'));
    assert.ok(cfg.includes('addons/godotcsx_runtime/bin/*.dll'));
    assert.ok(cfg.includes('*.wasm'));
    assert.ok(cfg.includes('*.keystore'));

    // Negative check on non-CLR buffer
    assert.equal(isManagedClrPeDll(Buffer.from('NOT_A_PE_FILE')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('STAGE3-003 ELF readobj/nm parser and ADB devices parser correctly validate 16KB alignment and offline/online states', () => {
  const sampleReadobj = `
File: libgodotcsx_runtime.android.template_release.arm64.so
ElfHeader {
  Ident {
    Class: 64-bit (0x2)
    DataEncoding: LittleEndian (0x1)
  }
  Machine: EM_AARCH64 (0xB7)
}
ProgramHeaders [
  ProgramHeader {
    Type: PT_LOAD (0x1)
    Alignment: 16384
  }
  ProgramHeader {
    Type: PT_LOAD (0x1)
    Alignment: 16384
  }
]
NeededLibraries [
  libmonosgen-2.0.so
  liblog.so
  libm.so
  libdl.so
  libc.so
]
`;
  const parsedOk = parseReadobjOutput(sampleReadobj);
  assert.equal(parsedOk.is64Bit, true);
  assert.equal(parsedOk.isLittleEndian, true);
  assert.equal(parsedOk.machine, 'EM_AARCH64');
  assert.equal(parsedOk.allLoadSegments16KBAligned, true);
  assert.equal(parsedOk.minLoadAlignment, 16384);
  assert.ok(parsedOk.neededLibs.includes('libmonosgen-2.0.so'));

  const badReadobj = sampleReadobj.replace('Alignment: 16384', 'Alignment: 4096');
  const parsedBad = parseReadobjOutput(badReadobj);
  assert.equal(parsedBad.allLoadSegments16KBAligned, false);
  assert.equal(parsedBad.minLoadAlignment, 4096);

  const syms = parseNmSymbols('0000000000012340 T godotcsx_runtime_library_init\n                 U monovm_initialize\n');
  assert.equal(syms.length, 2);
  assert.equal(syms[0].name, 'godotcsx_runtime_library_init');
  assert.equal(syms[1].name, 'monovm_initialize');

  assert.deepEqual(parseAdbDevicesOutput('List of devices attached\n\n'), []);
  const online = parseAdbDevicesOutput('List of devices attached\nemulator-5554          device product:sdk_gphone64\n192.168.1.9:5555       offline\n');
  assert.equal(online.length, 2);
  assert.equal(online[0].serial, 'emulator-5554');
  assert.equal(online[0].state, 'device');
  assert.equal(online[1].state, 'offline');
});

test('STAGE3-003 scripts contain zero hardcoded local machine paths', () => {
  const files = [
    path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'SConstruct'),
    path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'godotcsx_runtime.gdextension.template'),
    path.join(REPO_ROOT, 'tools', 'android-env-probe.cjs'),
    path.join(REPO_ROOT, 'tools', 'fetch-android-mono-runtime.cjs'),
    path.join(REPO_ROOT, 'tools', 'build-native-runtime.cjs'),
    path.join(REPO_ROOT, 'tools', 'export-android-apk.cjs'),
    path.join(REPO_ROOT, 'tools', 'audit-android-elf.cjs'),
    path.join(REPO_ROOT, 'tools', 'run-android-adb-check.cjs'),
    path.join(REPO_ROOT, 'tools', 'verify-stage3-003.ps1'),
  ];
  const badPathRe = /[CDEF]:\\(?:soft|project|Godot_v|Users\\Administrator)/i;
  for (const f of files) {
    assert.ok(fs.existsSync(f), `Expected Stage3-003 file missing: ${f}`);
    const content = fs.readFileSync(f, 'utf8');
    assert.ok(!badPathRe.test(content), `Hardcoded local machine path found in ${f}`);
  }
});
