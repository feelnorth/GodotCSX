#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { ensureAndroidMonoRuntime } = require('./fetch-android-mono-runtime.cjs');
const { probeAndroidEnvironment } = require('./android-env-probe.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');
const BYTES_PER_MB = 1048576;
const toMB = bytes => Number((bytes / BYTES_PER_MB).toFixed(4));
const sha256Hex = buf => crypto.createHash('sha256').update(buf).digest('hex');

const DEFAULT_KEYSTORE_DIR = path.join(REPO_ROOT, '.tools', 'android-keystore');
const DEFAULT_KEYSTORE_ALIAS = 'godotcsxdebug';
const DEFAULT_KEYSTORE_PASS = 'godotcsx123456';

const ANDROID_BCL_EXCLUDE_PREFIXES = [
  'Microsoft.VisualBasic',
  'System.Data.',
  'System.Xml.XPath',
  'System.Xml.XDocument',
  'System.Xml.XmlSerializer',
  'System.Private.DataContractSerialization',
  'System.Runtime.Serialization.Formatters',
  'System.Runtime.Serialization.Xml',
  'System.Security.Cryptography.X509Certificates',
  'System.Net.Mail',
  'System.Net.WebSockets',
  'System.Net.Ping',
  'System.Net.Quic',
  'System.Net.Security',
  'System.Net.NetworkInformation',
  'System.Net.NameResolution',
  'System.Diagnostics.Process',
  'System.Diagnostics.FileVersionInfo',
  'System.Transactions',
  'System.Formats.Asn1',
  'System.Formats.Tar',
  'System.Formats.Cbor',
  'System.IO.Packaging',
  'System.IO.Pipes',
  'System.IO.MemoryMappedFiles',
  'System.IO.IsolatedStorage',
  'System.Reflection.Metadata',
  'System.Reflection.DispatchProxy',
  'System.ComponentModel.Annotations',
  'System.Linq.Parallel',
];

function resolveDotnetExe() {
  const local = path.join(REPO_ROOT, '.tools', 'dotnet-10', 'dotnet.exe');
  if (fs.existsSync(local)) return local;
  if (process.env.GODOTCSX_DOTNET_ROOT) {
    const cand = path.join(process.env.GODOTCSX_DOTNET_ROOT, 'dotnet.exe');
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
  env.MSBUILDDISABLENODEREUSE = '1';
  env.DOTNET_CLI_USE_MSBUILD_SERVER = '0';
  return env;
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

function ensureMetadataGeneratorDll(dotnetExe, projectDir) {
  const prebuiltRepo = path.join(REPO_ROOT, 'prebuilt', 'metadata-generator', 'GodotCSX.MetadataGenerator.dll');
  if (fs.existsSync(prebuiltRepo)) return prebuiltRepo;
  if (projectDir) {
    const prebuiltProj = path.join(projectDir, 'libs', 'godotcsx', 'prebuilt', 'metadata-generator', 'GodotCSX.MetadataGenerator.dll');
    if (fs.existsSync(prebuiltProj)) return prebuiltProj;
  }
  const metaProj = path.join(REPO_ROOT, 'tools', 'metadata-generator', 'GodotCSX.MetadataGenerator.csproj');
  const metaDll = path.join(REPO_ROOT, 'tools', 'metadata-generator', 'bin', 'Release', 'net10.0', 'GodotCSX.MetadataGenerator.dll');
  if (!fs.existsSync(metaDll)) {
    const res = spawnSync(dotnetExe, ['build', metaProj, '-c', 'Release', '-v', 'minimal'], { encoding: 'utf8' });
    if (res.status !== 0) {
      throw new Error(`MetadataGenerator build failed:\n${res.stdout}\n${res.stderr}`);
    }
  }
  return metaDll;
}

function ensureFullRuntimeDll(dotnetExe, projectDir) {
  if (projectDir) {
    const candidates = [
      path.join(projectDir, '.godotcsx', 'runtime-cache', 'android', 'runtime', 'GodotCSX.Runtime.dll'),
      path.join(projectDir, '.godotcsx', 'runtime-cache', 'windows', 'runtime', 'GodotCSX.Runtime.dll'),
      path.join(projectDir, '.godotcsx', 'bin', 'GodotCSX.Runtime.dll'),
      path.join(projectDir, 'bin', 'Release', 'net10.0', 'GodotCSX.Runtime.dll'),
      path.join(projectDir, 'bin', 'Debug', 'net10.0', 'GodotCSX.Runtime.dll'),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
  }
  const rtProj = path.join(REPO_ROOT, 'sdk', 'GodotCSX.Runtime', 'FullEngine', 'GodotCSX.FullRuntime.csproj');
  const rtDll = path.join(REPO_ROOT, 'sdk', 'GodotCSX.Runtime', 'FullEngine', 'bin', 'Release', 'net10.0', 'GodotCSX.Runtime.dll');
  if (!fs.existsSync(rtDll)) {
    const res = spawnSync(dotnetExe, ['build', rtProj, '-c', 'Release', '-v', 'minimal'], { encoding: 'utf8' });
    if (res.status !== 0) {
      throw new Error(`GodotCSX.FullRuntime build failed:\n${res.stdout}\n${res.stderr}`);
    }
  }
  return rtDll;
}

function ensureDebugKeystore(javaInfo, explicitKeystore, alias, password) {
  const isStandalone = fs.existsSync(path.join(REPO_ROOT, 'prebuilt', 'toolchain-manifest.json'));
  const defaultKsDir = isStandalone
    ? path.join(os.homedir(), '.godotcsx', 'android-keystore')
    : DEFAULT_KEYSTORE_DIR;
  const ksPath = path.resolve(explicitKeystore || path.join(defaultKsDir, 'godotcsx-debug.keystore'));
  const ksAlias = alias || DEFAULT_KEYSTORE_ALIAS;
  const ksPass = password || DEFAULT_KEYSTORE_PASS;

  if (fs.existsSync(ksPath)) {
    return { keystorePath: ksPath, alias: ksAlias, password: ksPass, generated: false };
  }

  if (!javaInfo || !javaInfo.keytool) {
    throw new Error('JDK 17 keytool not found; set JAVA_HOME to generate Android signing keystore.');
  }
  fs.mkdirSync(path.dirname(ksPath), { recursive: true });
  const args = [
    '-genkeypair',
    '-v',
    '-keystore', ksPath,
    '-storetype', 'PKCS12',
    '-alias', ksAlias,
    '-keyalg', 'RSA',
    '-keysize', '2048',
    '-validity', '10000',
    '-storepass', ksPass,
    '-keypass', ksPass,
    '-dname', 'CN=GodotCSX Debug, OU=Engineering, O=GodotCSX, L=Local, S=Local, C=US',
  ];
  const res = spawnSync(javaInfo.keytool, args, { encoding: 'utf8' });
  if (res.status !== 0 || !fs.existsSync(ksPath)) {
    throw new Error(`keytool failed to generate Android signing keystore:\n${res.stdout}\n${res.stderr}`);
  }
  return { keystorePath: ksPath, alias: ksAlias, password: ksPass, generated: true };
}

function buildAndroidBclBundle(monoInfo, outGzPath) {
  const byName = new Map();
  byName.set('System.Private.CoreLib.dll', monoInfo.coreLib);

  for (const entry of fs.readdirSync(monoInfo.libDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.dll')) continue;
    if (ANDROID_BCL_EXCLUDE_PREFIXES.some(pre => entry.name.startsWith(pre))) continue;
    if (!byName.has(entry.name)) {
      byName.set(entry.name, path.join(monoInfo.libDir, entry.name));
    }
  }

  const entries = [];
  let rawBytesTotal = 0;
  const sortedNames = Array.from(byName.keys()).sort((a, b) => {
    if (a === 'System.Private.CoreLib.dll') return -1;
    if (b === 'System.Private.CoreLib.dll') return 1;
    return a.localeCompare(b);
  });

  for (const name of sortedNames) {
    const buf = fs.readFileSync(byName.get(name));
    rawBytesTotal += buf.length;
    entries.push({ name, bytes: buf });
  }

  const chunks = [];
  const header = Buffer.alloc(8);
  header.write('GCSX', 0, 'ascii');
  header.writeUInt32LE(entries.length, 4);
  chunks.push(header);
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const nLen = Buffer.alloc(2);
    nLen.writeUInt16LE(nameBuf.length, 0);
    const dLen = Buffer.alloc(4);
    dLen.writeUInt32LE(e.bytes.length, 0);
    chunks.push(nLen, nameBuf, dLen, e.bytes);
  }
  const rawArchive = Buffer.concat(chunks);
  const gzArchive = zlib.gzipSync(rawArchive, { level: 9 });
  fs.mkdirSync(path.dirname(outGzPath), { recursive: true });
  fs.writeFileSync(outGzPath, gzArchive);

  return {
    bundlePath: outGzPath,
    assemblyCount: entries.length,
    assemblyNames: sortedNames,
    rawAssembliesMB: toMB(rawBytesTotal),
    bundleGzipMB: toMB(gzArchive.length),
    bundleSha256: sha256Hex(gzArchive),
  };
}

function parseBclBundleGz(gzBuf) {
  const raw = zlib.gunzipSync(gzBuf);
  if (raw.length < 8 || raw.slice(0, 4).toString('ascii') !== 'GCSX') {
    throw new Error('Invalid GCSX magic in bcl-bundle.gz');
  }
  const count = raw.readUInt32LE(4);
  let offset = 8;
  const assemblies = new Map();
  for (let i = 0; i < count; i++) {
    const nameLen = raw.readUInt16LE(offset);
    offset += 2;
    const name = raw.slice(offset, offset + nameLen).toString('utf8');
    offset += nameLen;
    const dataLen = raw.readUInt32LE(offset);
    offset += 4;
    const data = raw.slice(offset, offset + dataLen);
    offset += dataLen;
    assemblies.set(name, data);
  }
  return assemblies;
}

function buildAndroidExportPresetsCfg({
  packageId,
  appName,
  arches,
  keystorePath,
  keystoreUser,
  keystorePassword,
}) {
  const hasArm64 = arches.includes('arm64');
  const hasX86_64 = arches.includes('x86_64');
  const ksNormalized = keystorePath.replace(/\\/g, '/');

  return `[preset.0]

name="Android"
platform="Android"
runnable=true
advanced_options=false
dedicated_server=false
custom_features=""
export_filter="all_resources"
include_filter="godotcsx_android/*,scripts/*.cs,data/*"
exclude_filter="addons/godotcsx_runtime/bin/*.dll,addons/godotcsx_runtime/bin/*.exp,addons/godotcsx_runtime/bin/*.lib,addons/godotcsx_runtime/bin/*.pdb,addons/godotcsx_editor/*,addons/godotcsx_editor/**,libs/*,libs/**,.godotcsx/*,.godotcsx/**,NuGet.Config,*.nupkg,*.wasm,*.wasm.br,*.keystore,*.jks,*.idsig,*.pdb,*.csproj,*.sln,bin/*,bin/**,obj/*,obj/**,tools_check/*"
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
gradle_build/use_gradle_build=false
gradle_build/export_format=0
gradle_build/min_sdk=""
gradle_build/target_sdk=""
architectures/armeabi-v7a=false
architectures/arm64-v8a=${hasArm64 ? 'true' : 'false'}
architectures/x86=false
architectures/x86_64=${hasX86_64 ? 'true' : 'false'}
version/code=1
version/name="1.0.0"
package/unique_name="${packageId}"
package/name="${appName}"
package/signed=true
keystore/debug="${ksNormalized}"
keystore/debug_user="${keystoreUser}"
keystore/debug_password="${keystorePassword}"
keystore/release="${ksNormalized}"
keystore/release_user="${keystoreUser}"
keystore/release_password="${keystorePassword}"
permissions/internet=true
`;
}

function getGodotEditorSettingsPath() {
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'Godot', 'editor_settings-4.6.tres');
  }
  if (process.env.HOME) {
    const linuxPath = path.join(process.env.HOME, '.config', 'godot', 'editor_settings-4.6.tres');
    if (fs.existsSync(linuxPath)) return linuxPath;
    const macPath = path.join(process.env.HOME, 'Library', 'Application Support', 'Godot', 'editor_settings-4.6.tres');
    if (fs.existsSync(macPath)) return macPath;
  }
  return null;
}

function withTemporaryGodotAndroidSettings(androidEnv, fn) {
  const settingsPath = getGodotEditorSettingsPath();
  if (!settingsPath || !fs.existsSync(settingsPath)) {
    return fn();
  }
  const original = fs.readFileSync(settingsPath, 'utf8');
  let patched = original;

  function upsertSetting(text, key, value) {
    const escaped = value.replace(/\\/g, '/').replace(/"/g, '\\"');
    const line = `${key} = "${escaped}"`;
    const re = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=.*$`, 'm');
    if (re.test(text)) {
      return text.replace(re, line);
    }
    return `${text.trimEnd()}\n${line}\n`;
  }

  let needsWrite = false;
  if (androidEnv.sdkRoot) {
    const sdkMatch = original.match(/^export\/android\/android_sdk_path\s*=\s*"([^"]*)"/m);
    const curSdk = sdkMatch ? sdkMatch[1] : '';
    const curSdkValid = curSdk && fs.existsSync(path.join(curSdk, 'platform-tools')) && fs.existsSync(path.join(curSdk, 'build-tools'));
    if (!curSdkValid) {
      patched = upsertSetting(patched, 'export/android/android_sdk_path', androidEnv.sdkRoot);
      needsWrite = true;
    }
  }
  if (androidEnv.java && androidEnv.java.javaHome) {
    const javaMatch = original.match(/^export\/android\/java_sdk_path\s*=\s*"([^"]*)"/m);
    const curJava = javaMatch ? javaMatch[1] : '';
    const curJavaValid = curJava && fs.existsSync(path.join(curJava, 'bin'));
    if (!curJavaValid) {
      patched = upsertSetting(patched, 'export/android/java_sdk_path', androidEnv.java.javaHome);
      needsWrite = true;
    }
  }

  if (!needsWrite) {
    return fn();
  }

  fs.writeFileSync(settingsPath, patched, 'utf8');
  try {
    return fn();
  } finally {
    fs.writeFileSync(settingsPath, original, 'utf8');
  }
}

function invokeApkSigner(androidEnv, args) {
  if (!androidEnv.buildTools) {
    throw new Error('Android SDK build-tools (apksigner) not found.');
  }
  if (androidEnv.buildTools.apksignerJar && androidEnv.java && androidEnv.java.java) {
    return spawnSync(androidEnv.java.java, ['-jar', androidEnv.buildTools.apksignerJar, ...args], {
      encoding: 'utf8',
    });
  }
  if (androidEnv.buildTools.apksigner) {
    return spawnSync(androidEnv.buildTools.apksigner, args, {
      encoding: 'utf8',
      shell: process.platform === 'win32',
    });
  }
  throw new Error('Neither apksigner.jar nor apksigner executable was found.');
}

function verifyApkSignature(androidEnv, apkPath) {
  const res = invokeApkSigner(androidEnv, ['verify', '--verbose', '--print-certs', apkPath]);
  const output = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  const verified = res.status === 0 && /Verifies/i.test(output);
  const v1 = /Verified using v1 scheme.*:\s*true/i.test(output);
  const v2 = /Verified using v2 scheme.*:\s*true/i.test(output);
  const v3 = /Verified using v3 scheme.*:\s*true/i.test(output);
  return {
    passed: verified && (v2 || v3),
    exitCode: res.status,
    v1Scheme: v1,
    v2Scheme: v2,
    v3Scheme: v3,
    output,
  };
}

function readZipEntries(zipBuf) {
  // Locate End of Central Directory (EOCD) signature 0x06054b50
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= minOffset; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid APK/ZIP file: EOCD signature not found');
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  const entries = new Map();
  let offset = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (zipBuf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error(`Invalid ZIP central directory header at offset ${offset}`);
    }
    const method = zipBuf.readUInt16LE(offset + 10);
    const compressedSize = zipBuf.readUInt32LE(offset + 20);
    const uncompressedSize = zipBuf.readUInt32LE(offset + 24);
    const nameLen = zipBuf.readUInt16LE(offset + 28);
    const extraLen = zipBuf.readUInt16LE(offset + 30);
    const commentLen = zipBuf.readUInt16LE(offset + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(offset + 42);
    const name = zipBuf.slice(offset + 46, offset + 46 + nameLen).toString('utf8');

    const localNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataOffset = localHeaderOffset + 30 + localNameLen + localExtraLen;

    entries.set(name, {
      name,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      dataOffset,
      aligned16KB: method === 0 ? (dataOffset % 16384 === 0) : false,
      readBuffer() {
        const slice = zipBuf.slice(dataOffset, dataOffset + compressedSize);
        if (method === 0) return slice;
        if (method === 8) return zlib.inflateRawSync(slice);
        throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);
      },
    });

    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function isManagedClrPeDll(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 256) return false;
  if (buf[0] !== 0x4d || buf[1] !== 0x5a) return false; // MZ
  const peOffset = buf.readUInt32LE(0x3c);
  if (peOffset + 0x100 > buf.length) return false;
  if (buf.readUInt32LE(peOffset) !== 0x00004550) return false; // PE\0\0
  const magic = buf.readUInt16LE(peOffset + 24);
  const comDescOffset = magic === 0x20b ? (peOffset + 24 + 224) : (peOffset + 24 + 208);
  if (comDescOffset + 8 > buf.length) return false;
  const clrRva = buf.readUInt32LE(comDescOffset);
  const clrSize = buf.readUInt32LE(comDescOffset + 4);
  return clrRva > 0 && clrSize > 0;
}

function auditExportedApk(apkPath, { assemblyName, target = 'release', arches = ['arm64', 'x86_64'] }) {
  const apkBuf = fs.readFileSync(apkPath);
  const entries = readZipEntries(apkBuf);
  const targetToken = target === 'debug' ? 'template_debug' : 'template_release';

  const requiredFiles = [
    'assets/godotcsx_android/scripts-metadata.json',
    'assets/godotcsx_android/GodotCSX.Runtime.dll',
    `assets/godotcsx_android/${assemblyName}.dll`,
    'assets/godotcsx_android/bcl-bundle.gz',
  ];
  if (arches.includes('arm64')) {
    requiredFiles.push(
      `lib/arm64-v8a/libgodotcsx_runtime.android.${targetToken}.arm64.so`,
      'lib/arm64-v8a/libmonosgen-2.0.so',
      'lib/arm64-v8a/libgodot_android.so'
    );
  }
  if (arches.includes('x86_64')) {
    requiredFiles.push(
      `lib/x86_64/libgodotcsx_runtime.android.${targetToken}.x86_64.so`,
      'lib/x86_64/libmonosgen-2.0.so',
      'lib/x86_64/libgodot_android.so'
    );
  }

  const missingRequired = requiredFiles.filter(f => !entries.has(f));

  // Contamination checks
  const forbiddenFindings = [];
  for (const [name, entry] of entries.entries()) {
    const lower = name.toLowerCase();
    if (lower.startsWith('lib/') && lower.endsWith('.dll')) {
      forbiddenFindings.push(`desktop_dll_in_lib:${name}`);
    }
    if (lower.includes('godotcsx_runtime.windows.')) {
      forbiddenFindings.push(`windows_gdextension_leaked:${name}`);
    }
    if (lower.endsWith('.wasm') || lower.endsWith('.wasm.br')) {
      forbiddenFindings.push(`wasm_leaked:${name}`);
    }
    if (lower.endsWith('.keystore') || lower.endsWith('.jks') || lower.endsWith('.idsig')) {
      forbiddenFindings.push(`keystore_leaked:${name}`);
    }
    if (lower.endsWith('.pdb')) {
      forbiddenFindings.push(`pdb_leaked:${name}`);
    }
    if (lower.endsWith('.dll') && lower.startsWith('assets/')) {
      const dllBuf = entry.readBuffer();
      if (!isManagedClrPeDll(dllBuf)) {
        forbiddenFindings.push(`non_managed_native_dll_in_assets:${name}`);
      }
    }
  }

  // Inspect bcl-bundle.gz inside APK
  let bclAudit = { present: false, assemblyCount: 0, hasCoreLib: false, hasLinq: false, hasJson: false };
  if (entries.has('assets/godotcsx_android/bcl-bundle.gz')) {
    const gzBuf = entries.get('assets/godotcsx_android/bcl-bundle.gz').readBuffer();
    const bclMap = parseBclBundleGz(gzBuf);
    bclAudit = {
      present: true,
      assemblyCount: bclMap.size,
      hasCoreLib: bclMap.has('System.Private.CoreLib.dll'),
      hasLinq: bclMap.has('System.Linq.dll'),
      hasJson: bclMap.has('System.Text.Json.dll'),
      hasCollections: bclMap.has('System.Collections.dll'),
    };
  }

  // Inspect scripts-metadata.json inside APK
  let metadataAudit = { present: false, assemblyName: null, scriptCount: 0 };
  if (entries.has('assets/godotcsx_android/scripts-metadata.json')) {
    const metaJson = JSON.parse(entries.get('assets/godotcsx_android/scripts-metadata.json').readBuffer().toString('utf8'));
    metadataAudit = {
      present: true,
      assemblyName: metaJson.assemblyName || null,
      scriptCount: Array.isArray(metaJson.scripts) ? metaJson.scripts.length : 0,
    };
  }

  // Verify uncompressed + 16 KB zip alignment of all GodotCSX & Mono .so entries in lib/
  // (Official Godot template stores libgodot_android.so deflated; all GDExtension & dependency .so files are stored uncompressed at 16 KB boundaries.)
  const soZipAlignment = [];
  for (const [name, entry] of entries.entries()) {
    if (name.startsWith('lib/') && name.endsWith('.so')) {
      const isGdExtensionOrMono =
        name.includes('libgodotcsx_runtime.android.') ||
        name.endsWith('libmonosgen-2.0.so') ||
        name.endsWith('libSystem.Native.so');
      soZipAlignment.push({
        path: name,
        isGdExtensionOrMono,
        uncompressed: entry.method === 0,
        dataOffsetMod16384: entry.dataOffset % 16384,
        aligned16KB: entry.aligned16KB,
        sizeMB: toMB(entry.uncompressedSize),
      });
    }
  }
  const gdextSoEntries = soZipAlignment.filter(s => s.isGdExtensionOrMono);
  const allSoZipAligned16KB = gdextSoEntries.length > 0 && gdextSoEntries.every(s => s.uncompressed && s.aligned16KB);

  // Compute exact MB breakdown (1 MB = 1,048,576 bytes)
  let totalUncompressedBytes = 0;
  let godotEngineArm64Bytes = 0;
  let godotEngineX86_64Bytes = 0;
  let godotEngineTotalBytes = 0;
  let monoArm64Bytes = 0;
  let monoX86_64Bytes = 0;
  let monoTotalBytes = 0;
  let runtimeArm64Bytes = 0;
  let runtimeX86_64Bytes = 0;
  let runtimeTotalBytes = 0;
  let assetsTotalBytes = 0;
  let assetsCompressedTotalBytes = 0;

  for (const [name, e] of entries.entries()) {
    totalUncompressedBytes += e.uncompressedSize;
    if (name.startsWith('lib/')) {
      if (name.endsWith('libgodot_android.so') || name.endsWith('libc++_shared.so')) {
        godotEngineTotalBytes += e.uncompressedSize;
        if (name === 'lib/arm64-v8a/libgodot_android.so') godotEngineArm64Bytes += e.uncompressedSize;
        if (name === 'lib/x86_64/libgodot_android.so') godotEngineX86_64Bytes += e.uncompressedSize;
      } else if (name.endsWith('libmonosgen-2.0.so') || name.endsWith('libSystem.Native.so')) {
        monoTotalBytes += e.uncompressedSize;
        if (name === 'lib/arm64-v8a/libmonosgen-2.0.so') monoArm64Bytes += e.uncompressedSize;
        if (name === 'lib/x86_64/libmonosgen-2.0.so') monoX86_64Bytes += e.uncompressedSize;
      } else if (name.includes('libgodotcsx_runtime.android.')) {
        runtimeTotalBytes += e.uncompressedSize;
        if (name.startsWith('lib/arm64-v8a/')) runtimeArm64Bytes += e.uncompressedSize;
        if (name.startsWith('lib/x86_64/')) runtimeX86_64Bytes += e.uncompressedSize;
      }
    } else if (name.startsWith('assets/')) {
      assetsTotalBytes += e.uncompressedSize;
      assetsCompressedTotalBytes += e.compressedSize;
    }
  }

  const bclBundleEntry = entries.get('assets/godotcsx_android/bcl-bundle.gz');
  const runtimeDllEntry = entries.get('assets/godotcsx_android/GodotCSX.Runtime.dll');
  const gameDllEntry = entries.get(`assets/godotcsx_android/${assemblyName}.dll`);

  const sizesMB = {
    unit: 'MB (1 MB = 1,048,576 bytes)',
    apkTotalMB: toMB(apkBuf.length),
    apkUncompressedTotalMB: toMB(totalUncompressedBytes),
    officialGodotEngineArm64MB: toMB(godotEngineArm64Bytes),
    officialGodotEngineX86_64MB: toMB(godotEngineX86_64Bytes),
    officialGodotEngineTotalMB: toMB(godotEngineTotalBytes),
    monoLibArm64MB: toMB(monoArm64Bytes),
    monoLibX86_64MB: toMB(monoX86_64Bytes),
    monoRuntimeNativeTotalMB: toMB(monoTotalBytes),
    godotcsxRuntimeArm64MB: toMB(runtimeArm64Bytes),
    godotcsxRuntimeX86_64MB: toMB(runtimeX86_64Bytes),
    godotcsxRuntimeTotalMB: toMB(runtimeTotalBytes),
    androidBclBundleGzMB: bclBundleEntry ? toMB(bclBundleEntry.uncompressedSize) : 0,
    godotcsxRuntimeDllMB: runtimeDllEntry ? toMB(runtimeDllEntry.uncompressedSize) : 0,
    gameAssemblyDllMB: gameDllEntry ? toMB(gameDllEntry.uncompressedSize) : 0,
    managedAndAssetsUncompressedMB: toMB(assetsTotalBytes),
    managedAndAssetsCompressedInApkMB: toMB(assetsCompressedTotalBytes),
  };

  const passed =
    missingRequired.length === 0 &&
    forbiddenFindings.length === 0 &&
    bclAudit.present &&
    bclAudit.hasCoreLib &&
    metadataAudit.present &&
    allSoZipAligned16KB;

  return {
    passed,
    entryCount: entries.size,
    apkSha256: sha256Hex(apkBuf),
    missingRequired,
    forbiddenFindings,
    bclAudit,
    metadataAudit,
    allSoZipAligned16KB,
    soZipAlignment,
    sizesMB,
  };
}

async function exportAndroidApk(options) {
  const tStart = Date.now();
  const projectDir = path.resolve(String(options.project || ''));
  const outputApk = path.resolve(String(options.output || ''));
  const target = (options.target || 'release').toLowerCase() === 'debug' ? 'debug' : 'release';
  const arches = Array.isArray(options.arches)
    ? options.arches
    : String(options.arches || 'arm64,x86_64').split(',').map(s => s.trim()).filter(Boolean);
  const configuration = options.configuration || (target === 'debug' ? 'Debug' : 'Release');

  if (!options.project || !fs.existsSync(projectDir)) {
    throw new Error(`Invalid --project directory: ${projectDir}`);
  }
  if (!options.output) {
    throw new Error('--output <apk-path> is required');
  }

  const androidEnv = probeAndroidEnvironment({
    sdkRoot: options.androidSdk,
    javaHome: options.javaHome,
    godotBin: options.godotBin,
  });
  if (!androidEnv.godotBin) throw new Error('Godot 4.6.2 console executable not found. Set GODOT_EDITOR or pass --godot.');
  if (!androidEnv.sdkRoot || !androidEnv.buildTools) throw new Error('Android SDK + build-tools not found. Set ANDROID_SDK_ROOT/ANDROID_HOME.');
  if (!androidEnv.java) throw new Error('JDK 17 not found. Set JAVA_HOME.');
  if (!androidEnv.templatesDir) throw new Error('Official Godot 4.6.2 Android export templates not found.');

  const officialTemplateApk = path.join(androidEnv.templatesDir, target === 'debug' ? 'android_debug.apk' : 'android_release.apk');
  if (!fs.existsSync(officialTemplateApk)) {
    throw new Error(`Official Godot Android template missing: ${officialTemplateApk}`);
  }

  // Step 1: Ensure Android Mono .NET 10.0.16 runtimes & stage native .so libraries into project addon
  const tStageStart = Date.now();
  const addonDir = path.join(projectDir, 'addons', 'godotcsx_runtime');
  const addonBinDir = path.join(addonDir, 'bin');
  fs.mkdirSync(addonBinDir, { recursive: true });
  const gdextTpl = path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'godotcsx_runtime.gdextension.template');
  if (fs.existsSync(gdextTpl) && !fs.existsSync(path.join(addonDir, 'godotcsx_runtime.gdextension'))) {
    fs.copyFileSync(gdextTpl, path.join(addonDir, 'godotcsx_runtime.gdextension'));
  }

  const cachedAndRoot = path.join(projectDir, '.godotcsx', 'runtime-cache', 'android');
  const cachedBclPath = path.join(cachedAndRoot, 'mono-runtime', 'bcl-bundle.gz');
  const cachedMonoInfoPath = path.join(cachedAndRoot, 'mono-runtime', 'mono-info.json');
  const hasOfflineAndroidCache = fs.existsSync(cachedBclPath) && arches.every(arch => {
    const abi = arch === 'arm64' ? 'arm64-v8a' : 'x86_64';
    const soName = `libgodotcsx_runtime.android.template_${target}.${arch}.so`;
    return fs.existsSync(path.join(addonBinDir, soName)) &&
           fs.existsSync(path.join(addonBinDir, 'android', abi, 'libmonosgen-2.0.so'));
  });

  const monoByArch = {};
  let offlineMonoMeta = null;
  if (hasOfflineAndroidCache) {
    offlineMonoMeta = fs.existsSync(cachedMonoInfoPath)
      ? JSON.parse(fs.readFileSync(cachedMonoInfoPath, 'utf8'))
      : { monoVersion: '10.0.16', bclAssemblyCount: 137, bclRawAssembliesMB: 0, bclBundleGzipMB: toMB(fs.statSync(cachedBclPath).size), bclBundleSha256: sha256Hex(fs.readFileSync(cachedBclPath)) };
  } else {
    for (const arch of arches) {
      monoByArch[arch] = await ensureAndroidMonoRuntime(arch);
    }

    const nativeBinRoot = path.join(REPO_ROOT, 'native', 'godotcsx_runtime', 'bin');
    for (const arch of arches) {
      const mono = monoByArch[arch];
      for (const tgt of ['template_release', 'template_debug']) {
        const soName = `libgodotcsx_runtime.android.${tgt}.${arch}.so`;
        const srcSo = path.join(nativeBinRoot, soName);
        if (fs.existsSync(srcSo)) {
          fs.copyFileSync(srcSo, path.join(addonBinDir, soName));
        } else if (!fs.existsSync(path.join(addonBinDir, soName)) && ((target === 'release' && tgt === 'template_release') || (target === 'debug' && tgt === 'template_debug'))) {
          throw new Error(`Missing built Android GDExtension: ${srcSo}. Run install-runtime --platforms android or tools/build-native-runtime.cjs first.`);
        }
      }
      const abiDest = path.join(addonBinDir, 'android', mono.abi);
      fs.mkdirSync(abiDest, { recursive: true });
      for (const depName of ['libmonosgen-2.0.so', 'libSystem.Native.so']) {
        const depSrc = path.join(mono.nativeDir, depName);
        if (fs.existsSync(depSrc)) {
          fs.copyFileSync(depSrc, path.join(abiDest, depName));
        }
      }
    }
  }

  // Step 2: Build business <Game>.dll + Roslyn scripts-metadata.json + stage GodotCSX.Runtime.dll + Android BCL bundle
  const dotnetExe = resolveDotnetExe();
  const csprojPath = findProjectCsproj(projectDir);
  const assemblyName = options.assemblyName ? String(options.assemblyName).trim() : inferAssemblyName(csprojPath);

  if (!options.skipDotnetBuild) {
    const dotnetEnv = getDotnetEnv(dotnetExe);
    const buildRes = spawnSync(dotnetExe, ['build', csprojPath, '-c', configuration, '-v', 'minimal'], { encoding: 'utf8', env: dotnetEnv });
    if (buildRes.status !== 0) {
      throw new Error(`dotnet build failed for ${csprojPath}:\n${buildRes.stdout}\n${buildRes.stderr}`);
    }
    const metaDll = ensureMetadataGeneratorDll(dotnetExe, projectDir);
    const metaRes = spawnSync(dotnetExe, [metaDll, '--project', projectDir, '--assembly-name', assemblyName], { encoding: 'utf8', env: dotnetEnv });
    if (metaRes.status !== 0) {
      throw new Error(`MetadataGenerator failed:\n${metaRes.stdout}\n${metaRes.stderr}`);
    }
  }
  const runtimeDllSrc = ensureFullRuntimeDll(dotnetExe, projectDir);

  const builtGameDll = path.join(projectDir, 'bin', configuration, 'net10.0', `${assemblyName}.dll`);
  const fallbackGameDll = path.join(projectDir, '.godotcsx', 'bin', `${assemblyName}.dll`);
  const gameDllSrc = fs.existsSync(builtGameDll) ? builtGameDll : fallbackGameDll;
  if (!fs.existsSync(gameDllSrc)) {
    throw new Error(`Missing built game assembly: ${builtGameDll}`);
  }

  const projectBinDir = path.join(projectDir, '.godotcsx', 'bin');
  fs.mkdirSync(projectBinDir, { recursive: true });
  fs.copyFileSync(gameDllSrc, path.join(projectBinDir, `${assemblyName}.dll`));
  fs.copyFileSync(runtimeDllSrc, path.join(projectBinDir, 'GodotCSX.Runtime.dll'));
  // Remove PDB from .godotcsx/bin if present in release mode so release APK stays clean
  const stalePdb = path.join(projectBinDir, `${assemblyName}.pdb`);
  if (target === 'release' && fs.existsSync(stalePdb)) {
    fs.unlinkSync(stalePdb);
  }

  // Stage Android managed runtime assets in non-dot directory res://godotcsx_android/
  // (Godot's EditorFileSystem skips dot-directories like .godotcsx/ when exporting Android APKs.)
  const androidManagedDir = path.join(projectDir, 'godotcsx_android');
  fs.mkdirSync(androidManagedDir, { recursive: true });
  fs.copyFileSync(gameDllSrc, path.join(androidManagedDir, `${assemblyName}.dll`));
  fs.copyFileSync(runtimeDllSrc, path.join(androidManagedDir, 'GodotCSX.Runtime.dll'));
  const metaSrc = path.join(projectDir, '.godotcsx', 'scripts-metadata.json');
  if (!fs.existsSync(metaSrc)) {
    throw new Error(`Missing Roslyn scripts-metadata.json: ${metaSrc}`);
  }
  fs.copyFileSync(metaSrc, path.join(androidManagedDir, 'scripts-metadata.json'));

  // Pack Android .NET 10 BCL bundle (architecture-independent managed IL + CoreLib)
  const bclBundlePath = path.join(androidManagedDir, 'bcl-bundle.gz');
  let bclInfo;
  let monoVersionStr;
  if (hasOfflineAndroidCache) {
    fs.copyFileSync(cachedBclPath, bclBundlePath);
    const bclBuf = fs.readFileSync(bclBundlePath);
    const parsedBcl = parseBclBundleGz(bclBuf);
    bclInfo = {
      bundlePath: bclBundlePath,
      assemblyCount: parsedBcl.size,
      rawAssembliesMB: offlineMonoMeta.bclRawAssembliesMB || 0,
      bundleGzipMB: toMB(bclBuf.length),
      bundleSha256: sha256Hex(bclBuf),
    };
    monoVersionStr = offlineMonoMeta.monoVersion || '10.0.16';
  } else {
    const primaryMono = monoByArch.arm64 || monoByArch[arches[0]];
    bclInfo = buildAndroidBclBundle(primaryMono, bclBundlePath);
    monoVersionStr = primaryMono.version;
  }
  const stageMs = Date.now() - tStageStart;

  // Step 3: Ensure ignored signing keystore (NEVER inside projectDir!)
  const ks = ensureDebugKeystore(androidEnv.java, options.keystore, options.keystoreUser, options.keystorePassword);
  const relKsCheck = path.relative(projectDir, ks.keystorePath);
  if (!relKsCheck.startsWith('..') && !path.isAbsolute(relKsCheck)) {
    throw new Error(`Refusing to use keystore inside project directory (would risk leaking into APK): ${ks.keystorePath}`);
  }

  // Step 4: Ensure ETC2/ASTC texture import is enabled for Android, generate clean "Android" export_presets.cfg & warm up extension_list.cfg
  const projectGodotPath = path.join(projectDir, 'project.godot');
  if (fs.existsSync(projectGodotPath)) {
    const pgOrig = fs.readFileSync(projectGodotPath, 'utf8');
    if (!/textures\/vram_compression\/import_etc2_astc\s*=\s*true/.test(pgOrig)) {
      const pgUpdated = /\[rendering\]/.test(pgOrig)
        ? pgOrig.replace(/\[rendering\]/, '[rendering]\n\ntextures/vram_compression/import_etc2_astc=true')
        : `${pgOrig.trimEnd()}\n\n[rendering]\n\ntextures/vram_compression/import_etc2_astc=true\n`;
      fs.writeFileSync(projectGodotPath, pgUpdated, 'utf8');
    }
  }

  const packageId = options.packageId || `com.godotcsx.${assemblyName.toLowerCase().replace(/[^a-z0-9]/g, '')}`;
  const presetsPath = path.join(projectDir, 'export_presets.cfg');
  fs.writeFileSync(presetsPath, buildAndroidExportPresetsCfg({
    packageId,
    appName: assemblyName,
    arches,
    keystorePath: ks.keystorePath,
    keystoreUser: ks.alias,
    keystorePassword: ks.password,
  }), 'utf8');

  fs.mkdirSync(path.dirname(outputApk), { recursive: true });
  if (fs.existsSync(outputApk)) fs.unlinkSync(outputApk);
  const idsigPath = `${outputApk}.idsig`;
  if (fs.existsSync(idsigPath)) fs.unlinkSync(idsigPath);

  const tExportStart = Date.now();
  const exportFlag = target === 'debug' ? '--export-debug' : '--export-release';
  const childEnv = {
    ...process.env,
    ANDROID_HOME: androidEnv.sdkRoot,
    ANDROID_SDK_ROOT: androidEnv.sdkRoot,
    JAVA_HOME: androidEnv.java.javaHome,
    PATH: `${path.join(androidEnv.java.javaHome, 'bin')}${path.delimiter}${process.env.PATH || ''}`,
  };

  let warmupRes;
  let exportRes;
  withTemporaryGodotAndroidSettings(androidEnv, () => {
    warmupRes = spawnSync(androidEnv.godotBin, ['--headless', '--editor', '--quit', '--path', projectDir], {
      env: childEnv,
      encoding: 'utf8',
      timeout: 90000,
    });
    exportRes = spawnSync(androidEnv.godotBin, ['--headless', '--path', projectDir, exportFlag, 'Android', outputApk], {
      env: childEnv,
      encoding: 'utf8',
      timeout: 180000,
    });
  });

  if (exportRes.error) throw exportRes.error;
  if (exportRes.status !== 0 || !fs.existsSync(outputApk)) {
    throw new Error(
      `Godot Android export failed (exit=${exportRes.status}):\n--- STDOUT ---\n${exportRes.stdout}\n--- STDERR ---\n${exportRes.stderr}`
    );
  }
  const exportMs = Date.now() - tExportStart;

  // Step 5: Verify APK v2/v3 signature via Android SDK apksigner
  const tVerifyStart = Date.now();
  let sigCheck = verifyApkSignature(androidEnv, outputApk);
  if (!sigCheck.passed) {
    // Fallback: explicitly sign with apksigner if Godot printed unsigned warning, then re-verify
    const signRes = invokeApkSigner(androidEnv, [
      'sign',
      '--ks', ks.keystorePath,
      '--ks-key-alias', ks.alias,
      '--ks-pass', `pass:${ks.password}`,
      '--key-pass', `pass:${ks.password}`,
      outputApk,
    ]);
    if (signRes.status !== 0) {
      throw new Error(`apksigner sign failed:\n${signRes.stdout}\n${signRes.stderr}`);
    }
    sigCheck = verifyApkSignature(androidEnv, outputApk);
  }
  if (!sigCheck.passed) {
    throw new Error(`apksigner verify failed for ${outputApk}:\n${sigCheck.output}`);
  }
  const verifyMs = Date.now() - tVerifyStart;

  // Step 6: Unpack & strictly audit APK contents + MB size breakdown
  const audit = auditExportedApk(outputApk, { assemblyName, target, arches });
  if (!audit.passed) {
    throw new Error(
      `Exported APK failed integrity/contamination audit: missing=${JSON.stringify(audit.missingRequired)}, forbidden=${JSON.stringify(audit.forbiddenFindings)}, allSoZipAligned16KB=${audit.allSoZipAligned16KB}`
    );
  }

  return {
    status: 'passed',
    unitStandard: 'MB (1 MB = 1,048,576 bytes), ms',
    assemblyName,
    packageId,
    target,
    arches,
    outputApk,
    officialTemplateApk,
    officialTemplateSizeMB: toMB(fs.statSync(officialTemplateApk).size),
    androidBuildToolsVersion: androidEnv.buildTools.version,
    monoVersion: monoVersionStr,
    bclBundle: {
      assemblyCount: bclInfo.assemblyCount,
      rawAssembliesMB: bclInfo.rawAssembliesMB,
      bundleGzipMB: bclInfo.bundleGzipMB,
      bundleSha256: bclInfo.bundleSha256,
    },
    signatureVerification: sigCheck,
    audit,
    timingsMs: {
      stageAndDotnetBuildMs: stageMs,
      godotApkExportMs: exportMs,
      apksignerVerifyMs: verifyMs,
      totalMs: Date.now() - tStart,
    },
    godotExportStdout: exportRes.stdout || '',
    godotExportStderr: exportRes.stderr || '',
  };
}

function readFlag(argv, idx, name) {
  const cur = argv[idx];
  if (cur.startsWith(`${name}=`)) return { value: cur.slice(name.length + 1), nextIdx: idx };
  if (cur === name && idx + 1 < argv.length) return { value: argv[idx + 1], nextIdx: idx + 1 };
  return null;
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    let m;
    if ((m = readFlag(argv, i, '--project'))) { opts.project = m.value; i = m.nextIdx; }
    else if ((m = readFlag(argv, i, '--output'))) { opts.output = m.value; i = m.nextIdx; }
    else if ((m = readFlag(argv, i, '--target'))) { opts.target = m.value; i = m.nextIdx; }
    else if ((m = readFlag(argv, i, '--arches'))) { opts.arches = m.value; i = m.nextIdx; }
    else if ((m = readFlag(argv, i, '--package-id'))) { opts.packageId = m.value; i = m.nextIdx; }
    else if ((m = readFlag(argv, i, '--assembly-name'))) { opts.assemblyName = m.value; i = m.nextIdx; }
    else if ((m = readFlag(argv, i, '--keystore'))) { opts.keystore = m.value; i = m.nextIdx; }
    else if ((m = readFlag(argv, i, '--keystore-user'))) { opts.keystoreUser = m.value; i = m.nextIdx; }
    else if ((m = readFlag(argv, i, '--keystore-pass'))) { opts.keystorePassword = m.value; i = m.nextIdx; }
    else if ((m = readFlag(argv, i, '--godot'))) { opts.godotBin = m.value; i = m.nextIdx; }
    else if ((m = readFlag(argv, i, '--android-sdk'))) { opts.androidSdk = m.value; i = m.nextIdx; }
    else if ((m = readFlag(argv, i, '--java-home'))) { opts.javaHome = m.value; i = m.nextIdx; }
    else if ((m = readFlag(argv, i, '--manifest-out'))) { opts.manifestOut = m.value; i = m.nextIdx; }
    else if (argv[i] === '--skip-dotnet-build') opts.skipDotnetBuild = true;
    else throw new Error(`Unknown option: ${argv[i]}`);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const result = await exportAndroidApk(opts);
  const summary = { ...result };
  delete summary.godotExportStdout;
  delete summary.godotExportStderr;
  if (opts.manifestOut) {
    fs.mkdirSync(path.dirname(path.resolve(opts.manifestOut)), { recursive: true });
    fs.writeFileSync(path.resolve(opts.manifestOut), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  }
  console.log(JSON.stringify(summary, null, 2));
}

if (require.main === module) {
  main().catch(err => {
    console.error(`[export-android-apk] ERROR: ${err.message || err}`);
    process.exit(1);
  });
}

module.exports = {
  exportAndroidApk,
  buildAndroidBclBundle,
  parseBclBundleGz,
  buildAndroidExportPresetsCfg,
  readZipEntries,
  isManagedClrPeDll,
  auditExportedApk,
  verifyApkSignature,
};
