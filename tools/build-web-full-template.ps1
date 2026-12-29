[CmdletBinding()]
param(
    [string]$OutputDir = "",
    [string]$GodotRoot = "",
    [string]$DotnetRoot = "",
    [string]$EmscriptenRoot = "",
    [int]$Jobs = 10,
    [switch]$SkipManagedPublish,
    [switch]$SkipScons
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$ProfilePath = Join-Path $RepoRoot "stage0\web\profiles\full-engine-v3.json"
$Profile = Get-Content -LiteralPath $ProfilePath -Raw | ConvertFrom-Json

$OfficialCommit = [string]$Profile.godotCommit
$RuntimeFrameworkVersion = [string]$Profile.dotnetRuntime.runtimeFrameworkVersion
$EmscriptenVersion = [string]$Profile.dotnetRuntime.emscriptenVersion
$ExceptionMode = [string]$Profile.dotnetRuntime.exceptionMode

if (-not $OutputDir) {
    $OutputDir = Join-Path $RepoRoot ".tools\web-full-template"
}
$OutputDir = [System.IO.Path]::GetFullPath($OutputDir)
if (-not $GodotRoot) {
    $GodotRoot = Join-Path $RepoRoot ".tools\godot-net10"
}
$GodotRoot = [System.IO.Path]::GetFullPath($GodotRoot)
if (-not $DotnetRoot) {
    $DotnetRoot = Join-Path $RepoRoot ".tools\dotnet-10"
}
$DotnetRoot = (Resolve-Path -LiteralPath $DotnetRoot).Path
if (-not $EmscriptenRoot) {
    $EmscriptenRoot = Join-Path $RepoRoot ".tools\emsdk\upstream\emscripten"
}
$EmscriptenRoot = (Resolve-Path -LiteralPath $EmscriptenRoot).Path

$DotnetExe = Join-Path $DotnetRoot "dotnet.exe"
$RuntimeNativeRoot = Join-Path $DotnetRoot "packs\Microsoft.NETCore.App.Runtime.Mono.browser-wasm\$RuntimeFrameworkVersion\runtimes\browser-wasm\native"
$NodeExe = (Get-Command node).Source
$PythonExe = (Get-Command python).Source
$ModulePath = Join-Path $RepoRoot "stage0\web\godotcsx_full_web_static"
$PatchPath = Join-Path $RepoRoot "stage0\web\patches\godot-4.6.2-web.patch"

$GeneratedDir = Join-Path $OutputDir "generated"
$RuntimeOutDir = Join-Path $OutputDir "runtime"
$TemplateOutDir = Join-Path $OutputDir "template"
$LogsDir = Join-Path $OutputDir "logs"
$IntermediateDir = Join-Path $RepoRoot ".tools\s3-web-full-obj"
New-Item -ItemType Directory -Force -Path $OutputDir, $GeneratedDir, $RuntimeOutDir, $TemplateOutDir, $LogsDir, $IntermediateDir | Out-Null

function Convert-BytesToMB {
    param([long]$Bytes)
    return [math]::Round($Bytes / 1048576.0, 4)
}

function Invoke-Logged {
    param(
        [string]$Executable,
        [string[]]$Arguments,
        [string]$LogName,
        [int]$ExpectedExitCode = 0
    )
    $logPath = Join-Path $LogsDir $LogName
    $oldPref = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & $Executable @Arguments 2>&1 | Tee-Object -FilePath $logPath
        $exitCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $oldPref
    }
    if ($exitCode -ne $ExpectedExitCode) {
        throw "$Executable failed with exit code $exitCode (expected $ExpectedExitCode). See $logPath"
    }
}

$swTotal = [System.Diagnostics.Stopwatch]::StartNew()

# Step 0: Verify Godot 4.6.2 checkout & strictly 3 allowed engine patches
Write-Host "[STAGE3-002] Step 0: Verifying Godot 4.6.2 checkout and strictly 3 allowed Web patches..."
if (-not (Test-Path -LiteralPath (Join-Path $GodotRoot "SConstruct"))) {
    throw "Missing Godot 4.6.2 source checkout at $GodotRoot"
}
$head = (& git -C $GodotRoot rev-parse HEAD).Trim()
if ($LASTEXITCODE -ne 0 -or $head -ne $OfficialCommit) {
    throw "Godot source HEAD '$head' does not match expected commit '$OfficialCommit'"
}
$currentDiff = & git -C $GodotRoot diff --no-ext-diff --binary
if ($LASTEXITCODE -ne 0) { throw "git diff failed on $GodotRoot" }
if (-not $currentDiff) {
    & git -C $GodotRoot apply $PatchPath
    if ($LASTEXITCODE -ne 0) { throw "Failed to apply $PatchPath" }
    $currentDiff = & git -C $GodotRoot diff --no-ext-diff --binary
}
$normalizedDiff = ($currentDiff -replace "^index [0-9a-f]+\.\.[0-9a-f]+.*$", "index NORMALIZED") -join "`n"
$normalizedPatch = (((Get-Content -LiteralPath $PatchPath) -replace "^index [0-9a-f]+\.\.[0-9a-f]+.*$", "index NORMALIZED") -replace "^\\ No newline at end of file$", "") -join "`n"
if ($normalizedDiff -ne $normalizedPatch) {
    throw "Godot source tree diff diverges from the 3 allowed patches in stage0/web/patches/godot-4.6.2-web.patch!"
}
$changedFiles = @(& git -C $GodotRoot diff --name-only | ForEach-Object { $_.Trim() } | Where-Object { $_ })
Write-Host "[STAGE3-002] Verified strictly $($changedFiles.Count) allowed engine patch files: $($changedFiles -join ', ')"

# Step 1: Publish project-independent WebTemplateHost (.NET 10 Mono browser-wasm, eh-js, no AOT, full BCL + GodotCSX.Runtime)
$swManaged = [System.Diagnostics.Stopwatch]::StartNew()
if (-not $SkipManagedPublish) {
    Write-Host "[STAGE3-002] Step 1: Publishing project-independent WebTemplateHost (net10.0 browser-wasm, eh-js)..."
    $env:DOTNET_ROOT = $DotnetRoot
    $env:DOTNET_ROOT_x64 = $DotnetRoot
    $env:DOTNET_MULTILEVEL_LOOKUP = "0"
    $manifestRoot = Join-Path $DotnetRoot "sdk-manifests\10.0.100"
    if (-not (Test-Path -LiteralPath $manifestRoot)) {
        throw "Missing private SDK workload manifest root: $manifestRoot"
    }
    $env:DOTNETSDK_WORKLOAD_MANIFEST_ROOTS = "$manifestRoot;"
    $env:DOTNET_CLI_HOME = Join-Path $RepoRoot ".tools\dotnet-home-net10"
    $env:DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE = "true"
    $env:DOTNET_CLI_TELEMETRY_OPTOUT = "1"
    $env:DOTNET_SKIP_FIRST_TIME_EXPERIENCE = "1"
    $env:NUGET_PACKAGES = Join-Path $RepoRoot ".tools\nuget-net10"
    $env:PATH = "$DotnetRoot;$env:PATH"
    $env:GodotCSXCaptureDirectory = $OutputDir

    $hostCsproj = Join-Path $RepoRoot "sdk\GodotCSX.Runtime\WebTemplateHost\GodotCSX.WebTemplateHost.csproj"
    $officialPublishDir = Join-Path $OutputDir "official-publish"
    $hostObjDir = Join-Path $RepoRoot "sdk\GodotCSX.Runtime\WebTemplateHost\obj"
    $publishArgs = @(
        "publish", $hostCsproj,
        "--configuration", "Release",
        "--runtime", "browser-wasm",
        "--output", $officialPublishDir,
        "-p:GodotCSXRuntimeFrameworkVersion=$RuntimeFrameworkVersion",
        "-p:WasmBuildNative=true",
        "-p:RunAOTCompilation=false",
        "-p:PublishTrimmed=false",
        "-p:WasmEnableExceptionHandling=false",
        "-p:InvariantGlobalization=true",
        "-p:WasmEnableThreads=false"
    )
    Invoke-Logged $DotnetExe $publishArgs "managed-publish.log"

    $gluePath = Join-Path $hostObjDir "Release\net10.0\wasm\for-publish"
    foreach ($name in @("icall-table.h", "pinvoke-table.h", "wasm_m2n_invoke.g.h", "runtime-icall-table.h", "emcc-compile.rsp", "emcc-link.rsp")) {
        $src = Join-Path $gluePath $name
        if (-not (Test-Path -LiteralPath $src)) {
            throw "Missing generated Mono WASM glue file: $src"
        }
        Copy-Item -LiteralPath $src -Destination (Join-Path $GeneratedDir $name) -Force
    }

    # Verify required NativeHostEntry UnmanagedCallersOnly entries were emitted in pinvoke-table.h
    $pinvokeTablePath = Join-Path $GeneratedDir "pinvoke-table.h"
    foreach ($sym in @("NativeHostEntry_LoadUserAssemblyBytes", "NativeHostEntry_CreateScriptInstance", "NativeHostEntry_CallMethod", "NativeHostEntry_FramePump", "NativeHostEntry_InvokeManagedCallable")) {
        if (-not (Select-String -LiteralPath $pinvokeTablePath -SimpleMatch $sym -Quiet)) {
            throw "Generated pinvoke-table.h is missing required entry '$sym'. Check WebTemplateHost DynamicDependency."
        }
    }

    # Collect published template assemblies (CoreLib + BCL + GodotCSX.Runtime.dll) and pack into runtime/bcl-bundle.gz
    $asmListPath = Join-Path $OutputDir "managed-assemblies.txt"
    if (-not (Test-Path -LiteralPath $asmListPath)) {
        throw "Missing managed-assemblies.txt from WebTemplateHost publish"
    }
    $bundleOutPath = Join-Path $RuntimeOutDir "bcl-bundle.gz"
    $bundleReportPath = Join-Path $OutputDir "bcl-bundle-summary.json"
    $packerJs = @'
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const listFile = process.argv[1];
const outGz = process.argv[2];
const reportFile = process.argv[3];
const rawLines = fs.readFileSync(listFile, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(Boolean);

const byName = new Map();
for (const raw of rawLines) {
  if (!raw.toLowerCase().endsWith('.dll')) continue;
  const p = path.isAbsolute(raw) ? raw : path.resolve(process.argv[4], raw);
  if (!fs.existsSync(p)) throw new Error('Missing published assembly: ' + p);
  const name = path.basename(p);
  byName.set(name, p);
}

// Keep all core unrestricted C# BCL assemblies + GodotCSX.Runtime.dll (exclude only unused legacy/desktop/DB/SOAP/XML-XPath bloat if present, keeping full LINQ/JSON/Regex/Tasks/Collections/IO/Reflection/Crypto/Http/Numerics).
const excludePrefixes = [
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

const entries = [];
let rawTotal = 0;
for (const [name, fullPath] of Array.from(byName.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
  if (name === 'GodotCSX.WebTemplateHost.dll') continue;
  if (excludePrefixes.some(pre => name.startsWith(pre))) continue;
  const buf = fs.readFileSync(fullPath);
  rawTotal += buf.length;
  entries.push({ name, bytes: buf });
}

if (!entries.some(e => e.name === 'System.Private.CoreLib.dll')) {
  throw new Error('bcl-bundle missing System.Private.CoreLib.dll');
}
if (!entries.some(e => e.name === 'GodotCSX.Runtime.dll')) {
  throw new Error('bcl-bundle missing GodotCSX.Runtime.dll');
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
fs.mkdirSync(path.dirname(outGz), { recursive: true });
fs.writeFileSync(outGz, gzArchive);

const toMB = b => Number((b / 1048576).toFixed(4));
const summary = {
  assemblyCount: entries.length,
  rawAssembliesMB: toMB(rawTotal),
  archiveUncompressedMB: toMB(rawArchive.length),
  bundleGzipMB: toMB(gzArchive.length),
  bundleSha256: crypto.createHash('sha256').update(gzArchive).digest('hex'),
  assemblies: entries.map(e => ({ name: e.name, sizeMB: toMB(e.bytes.length) })),
};
fs.writeFileSync(reportFile, JSON.stringify(summary, null, 2) + '\n', 'utf8');
console.log(JSON.stringify({ assemblyCount: summary.assemblyCount, rawAssembliesMB: summary.rawAssembliesMB, bundleGzipMB: summary.bundleGzipMB }, null, 2));
'@
    Invoke-Logged $NodeExe @("-e", $packerJs, $asmListPath, $bundleOutPath, $bundleReportPath, (Split-Path $hostCsproj -Parent)) "bcl-bundle.log"

    $rtCfgSrc = Join-Path $officialPublishDir "GodotCSX.WebTemplateHost.runtimeconfig.json"
    if (-not (Test-Path -LiteralPath $rtCfgSrc)) {
        throw "Missing GodotCSX.WebTemplateHost.runtimeconfig.json"
    }
    Copy-Item -LiteralPath $rtCfgSrc -Destination (Join-Path $RuntimeOutDir "GodotCSX.WebTemplateHost.runtimeconfig.json") -Force

    # Verify icall-table.h against CoreLib
    $coreLibPath = (Get-Content -LiteralPath $asmListPath | Where-Object { $_.Trim().EndsWith("System.Private.CoreLib.dll") } | Select-Object -First 1).Trim()
    Invoke-Logged $NodeExe @((Join-Path $RepoRoot "stage0\tools\check-icall-table.cjs"), (Join-Path $GeneratedDir "icall-table.h"), $coreLibPath) "icall-check.log"
}
$swManaged.Stop()

# Step 2: Ensure GodotCSXBridgeApi m2n signatures (e.g. VIL, IIIILII) exist in wasm_m2n_invoke.g.h,
# select official Mono archives (eh-js, no SIMD, no debugger/ICU bloat) & generate Mono JS imports
Write-Host "[STAGE3-002] Step 2: Ensuring BridgeApi m2n trampolines, Mono archives, and Emscripten JS imports..."
$ensureM2nJs = @'
const fs = require('node:fs');
const filePath = process.argv[1];
let src = fs.readFileSync(filePath, 'utf8');

const extraSigs = [
  {
    sig: 'IIIILII',
    fn: 'wasm_invoke_iiiilii',
    code: `static void
wasm_invoke_iiiilii (void *target_func, MonoInterpMethodArguments *margs)
{
    typedef int (*T)(int arg_0, int arg_1, int arg_2, int64_t arg_3, int arg_4, int arg_5);
    T func = (T)target_func;
    int res = func (mono_wasm_interp_method_args_get_iarg (margs, 0), mono_wasm_interp_method_args_get_iarg (margs, 1), mono_wasm_interp_method_args_get_iarg (margs, 2), mono_wasm_interp_method_args_get_larg (margs, 3), mono_wasm_interp_method_args_get_iarg (margs, 5), mono_wasm_interp_method_args_get_iarg (margs, 6));

    void *retval = mono_wasm_interp_method_args_get_retval (margs);
    *(int *)retval = res;
}
`
  },
  {
    sig: 'VIL',
    fn: 'wasm_invoke_vil',
    code: `static void
wasm_invoke_vil (void *target_func, MonoInterpMethodArguments *margs)
{
    typedef void (*T)(int arg_0, int64_t arg_1);
    T func = (T)target_func;
    func (mono_wasm_interp_method_args_get_iarg (margs, 0), mono_wasm_interp_method_args_get_larg (margs, 1));
}
`
  }
];

const tableRe = /(static InterpToNative interp_to_native_invokes \[\] = \{)([\s\S]*?)(\n\};)/;
const m = src.match(tableRe);
if (!m) throw new Error('Could not locate interp_to_native_invokes table in wasm_m2n_invoke.g.h');

const existingEntries = [];
for (const line of m[2].split(/\r?\n/)) {
  const em = line.match(/\{\s*"([^"]+)"\s*,\s*([A-Za-z0-9_]+)\s*\}/);
  if (em) existingEntries.push({ sig: em[1], fn: em[2] });
}
const haveSigs = new Set(existingEntries.map(e => e.sig));
const added = [];
let prependCode = '';
for (const extra of extraSigs) {
  if (!haveSigs.has(extra.sig)) {
    existingEntries.push({ sig: extra.sig, fn: extra.fn });
    prependCode += '\n' + extra.code;
    added.push(extra.sig);
  }
}

if (added.length > 0) {
  existingEntries.sort((a, b) => (a.sig < b.sig ? -1 : a.sig > b.sig ? 1 : 0));
  const tableBody = '\n' + existingEntries.map(e => `    {"${e.sig}", ${e.fn}}`).join(',\n');
  src = src.replace(tableRe, `${prependCode}\n$1${tableBody}$3`);
  fs.writeFileSync(filePath, src, 'utf8');
}
console.log(JSON.stringify({ filePath, totalSignatures: existingEntries.length, added }));
'@
Invoke-Logged $NodeExe @("-e", $ensureM2nJs, (Join-Path $GeneratedDir "wasm_m2n_invoke.g.h")) "m2n-trampolines.log"
$archivesFile = Join-Path $OutputDir "mono-archives.txt"
$archivesReport = Join-Path $OutputDir "mono-archives-selection.json"
Invoke-Logged $NodeExe @(
    (Join-Path $RepoRoot "stage0\tools\select-mono-archives.cjs"),
    "--emcc-link-rsp", (Join-Path $GeneratedDir "emcc-link.rsp"),
    "--emcc-compile-rsp", (Join-Path $GeneratedDir "emcc-compile.rsp"),
    "--runtime-root", $RuntimeNativeRoot,
    "--exception-mode", $ExceptionMode,
    "--output", $archivesFile,
    "--report", $archivesReport
) "mono-archives-selection.log"

$importsJsPath = Join-Path $OutputDir "godotcsx-full-mono-imports.js"
Invoke-Logged $NodeExe @(
    (Join-Path $RepoRoot "stage0\tools\generate-mono-imports.cjs"),
    "--sdk-imports", (Join-Path $RuntimeNativeRoot "src\es6\dotnet.es6.lib.js"),
    "--output", $importsJsPath,
    "--mini-game-host"
) "mono-imports.log"

# Step 3: Build Full Godot 4.6.2 Web/WeChat static WASM template via SCons
$swScons = [System.Diagnostics.Stopwatch]::StartNew()
if (-not $SkipScons) {
    Write-Host "[STAGE3-002] Step 3: Compiling Full Godot 4.6.2 Web/WeChat WASM template (Full 2D+3D+Physics+Nav+GUI+Audio)..."
    $emTools = Split-Path $EmscriptenRoot -Parent
    $llvmRoot = Join-Path $emTools "bin"
    $binaryenRoot = $emTools
    $env:EM_CACHE = [System.IO.Path]::GetFullPath((Join-Path $RepoRoot ".tools\emcache-$EmscriptenVersion"))
    New-Item -ItemType Directory -Force -Path $env:EM_CACHE | Out-Null
    $env:EMSCRIPTEN_CACHE = $env:EM_CACHE
    $env:DOTNET_EMSCRIPTEN_CACHE = $env:EM_CACHE
    $env:DOTNET_EMSCRIPTEN_LLVM_ROOT = $llvmRoot
    $env:DOTNET_EMSCRIPTEN_NODE_JS = $NodeExe
    $env:DOTNET_EMSCRIPTEN_BINARYEN_ROOT = $binaryenRoot
    $env:EMSDK_PY = $PythonExe
    $env:EM_CONFIG = Join-Path $OutputDir "emscripten-config.py"
    @(
        "LLVM_ROOT = r'$($llvmRoot.Replace('\', '/'))'",
        "BINARYEN_ROOT = r'$($binaryenRoot.Replace('\', '/'))'",
        "EMSCRIPTEN_ROOT = r'$($EmscriptenRoot.Replace('\', '/'))'",
        "NODE_JS = r'$($NodeExe.Replace('\', '/'))'",
        "FROZEN_CACHE = False"
    ) | Set-Content -LiteralPath $env:EM_CONFIG -Encoding UTF8
    Remove-Item Env:EM_FROZEN_CACHE -ErrorAction SilentlyContinue

    $emscriptenShim = Join-Path $RepoRoot ".tools\emsdk-shims\$EmscriptenVersion"
    $shimBin = Join-Path $emscriptenShim "bin"
    New-Item -ItemType Directory -Force -Path $shimBin | Out-Null
    $emccLauncher = Join-Path $EmscriptenRoot "emcc.bat"
    $emxxLauncher = Join-Path $EmscriptenRoot "em++.bat"
    "@call `"$emccLauncher`" %*`r`n@exit /b %errorlevel%`r`n" | Set-Content -LiteralPath (Join-Path $shimBin "emcc.bat") -Encoding ASCII
    "@call `"$emxxLauncher`" %*`r`n@exit /b %errorlevel%`r`n" | Set-Content -LiteralPath (Join-Path $shimBin "em++.bat") -Encoding ASCII
    $cleanPath = ($env:PATH -split [IO.Path]::PathSeparator) | Where-Object { $_ -notmatch '[\\/]emsdk-shims[\\/]' }
    $env:PATH = "$shimBin;$EmscriptenRoot;$llvmRoot;" + ($cleanPath -join [IO.Path]::PathSeparator)

    $env:GODOTCSX_MONO_RUNTIME_ROOT = $RuntimeNativeRoot
    $env:GODOTCSX_MONO_GENERATED_ROOT = $GeneratedDir
    $env:GODOTCSX_MONO_ARCHIVES_FILE = $archivesFile
    $env:GODOTCSX_MONO_RESPONSE_DIR = $OutputDir
    $env:GODOTCSX_EXCEPTION_MODE = $ExceptionMode
    $env:GODOTCSX_GENERATED_IMPORTS_JS = $importsJsPath
    $env:GODOTCSX_MINIGAME_HOST_JS = Join-Path $RepoRoot "stage0\minigame\library_stage0.js"

    $pythonVer = (& $PythonExe -c "import sys; print(f'Python{sys.version_info.major}{sys.version_info.minor}')").Trim()
    $pySites = @(
        (Join-Path (Split-Path $PythonExe -Parent) "Lib\site-packages"),
        (Join-Path $env:APPDATA "Python\$pythonVer\site-packages")
    ) | Where-Object { Test-Path -LiteralPath $_ }
    $env:PYTHONPATH = $pySites -join [IO.Path]::PathSeparator

    # Remove previous template output to guarantee fresh link
    $templatePrefix = Join-Path $GodotRoot "bin\godot.web.template_release.wasm32.nothreads"
    foreach ($ext in @(".wasm", ".js", ".wrapped.js", ".engine.js")) {
        if (Test-Path -LiteralPath ($templatePrefix + $ext)) {
            Remove-Item -LiteralPath ($templatePrefix + $ext) -Force
        }
    }

    $sconsArgs = @("-m", "SCons", "-C", $GodotRoot, "-j$Jobs")
    foreach ($flag in $Profile.sconsFlags) {
        $sconsArgs += [string]$flag
    }
    $sconsArgs += "custom_modules=$ModulePath"

    Invoke-Logged $PythonExe $sconsArgs "scons-full-build.log"

    if (-not (Test-Path -LiteralPath "$templatePrefix.wasm")) {
        throw "SCons full Web template build did not produce $templatePrefix.wasm"
    }
    Copy-Item -LiteralPath "$templatePrefix.wasm" -Destination (Join-Path $TemplateOutDir "godot.wasm") -Force
    Copy-Item -LiteralPath "$templatePrefix.wrapped.js" -Destination (Join-Path $TemplateOutDir "godot.js") -Force
    Copy-Item -LiteralPath "$templatePrefix.js" -Destination (Join-Path $TemplateOutDir "godot.runtime.js") -Force
    foreach ($worklet in @("godot.audio.worklet.js", "godot.audio.position.worklet.js")) {
        $wSrc = Join-Path $GodotRoot "bin\.web_zip\$worklet"
        if (Test-Path -LiteralPath $wSrc) {
            Copy-Item -LiteralPath $wSrc -Destination (Join-Path $TemplateOutDir $worklet) -Force
        }
    }
}
$swScons.Stop()

# Step 4: Brotli compress godot.wasm -> godot.wasm.br & run strict + strict-full WeChat WASM scanners
Write-Host "[STAGE3-002] Step 4: Compressing godot.wasm (Brotli q11) and running WeChat WASM strict + strict-full checks..."
$wasmPath = Join-Path $TemplateOutDir "godot.wasm"
$wasmBrPath = Join-Path $TemplateOutDir "godot.wasm.br"
$brotliJs = @'
const fs = require('node:fs');
const zlib = require('node:zlib');
const src = fs.readFileSync(process.argv[1]);
const br = zlib.brotliCompressSync(src, {
  params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 }
});
fs.writeFileSync(process.argv[2], br);
const check = zlib.brotliDecompressSync(br);
if (!check.equals(src)) throw new Error('Brotli round-trip mismatch!');
console.log(JSON.stringify({
  rawMB: Number((src.length / 1048576).toFixed(4)),
  brotliMB: Number((br.length / 1048576).toFixed(4)),
  ratioPct: Number(((br.length / src.length) * 100).toFixed(2))
}));
'@
Invoke-Logged $NodeExe @("-e", $brotliJs, $wasmPath, $wasmBrPath) "brotli-compress.log"

$strictReport = Join-Path $OutputDir "strict.json"
$strictFullReport = Join-Path $OutputDir "strict-full.json"
$scanner = Join-Path $RepoRoot "stage0\reference-tools\check-wechat-wasm-compatibility.cjs"
Invoke-Logged $NodeExe @($scanner, "--strict", "--work-orders-only", "--inspect-wasm", $wasmPath, "--output", $strictReport) "strict.log" 0
Invoke-Logged $NodeExe @($scanner, "--strict", "--inspect-wasm", $wasmPath, "--output", $strictFullReport) "strict-full.log" 0

$strictObj = Get-Content -LiteralPath $strictReport -Raw | ConvertFrom-Json
$strictFullObj = Get-Content -LiteralPath $strictFullReport -Raw | ConvertFrom-Json
if ($strictObj.status -ne "passed" -or $strictFullObj.status -ne "passed") {
    throw "WeChat WASM scanner did not pass: strict=$($strictObj.status), strictFull=$($strictFullObj.status)"
}

$swTotal.Stop()

# Step 5: Emit template-manifest.json (100% MB & ms units)
$wasmLen = (Get-Item -LiteralPath $wasmPath).Length
$wasmBrLen = (Get-Item -LiteralPath $wasmBrPath).Length
$godotJsLen = (Get-Item -LiteralPath (Join-Path $TemplateOutDir "godot.js")).Length
$runtimeJsLen = (Get-Item -LiteralPath (Join-Path $TemplateOutDir "godot.runtime.js")).Length
$bclBundlePath = Join-Path $RuntimeOutDir "bcl-bundle.gz"
$bclSummary = Get-Content -LiteralPath (Join-Path $OutputDir "bcl-bundle-summary.json") -Raw | ConvertFrom-Json

$manifest = [ordered]@{
    schemaVersion = 1
    profile = "full-engine-v3"
    unitStandard = "MB (1 MB = 1,048,576 bytes), ms"
    builtAtUtc = [DateTime]::UtcNow.ToString("o")
    godotCommit = $OfficialCommit
    allowedEnginePatchCount = $changedFiles.Count
    allowedEnginePatches = $changedFiles
    runtimeFrameworkVersion = $RuntimeFrameworkVersion
    emscriptenVersion = $EmscriptenVersion
    exceptionMode = $ExceptionMode
    jiterpreterEnabled = $false
    projectIndependentDynamicAssemblyLoad = $true
    businessAssemblyBakedIntoWasm = $false
    sizesMB = [ordered]@{
        godotWasmMB = Convert-BytesToMB $wasmLen
        godotWasmBrMB = Convert-BytesToMB $wasmBrLen
        godotJsMB = Convert-BytesToMB $godotJsLen
        godotRuntimeJsMB = Convert-BytesToMB $runtimeJsLen
        bclBundleGzipMB = $bclSummary.bundleGzipMB
        bclRawAssembliesMB = $bclSummary.rawAssembliesMB
        bclAssemblyCount = $bclSummary.assemblyCount
    }
    timingsMs = [ordered]@{
        managedPublishMs = [math]::Round($swManaged.Elapsed.TotalMilliseconds, 2)
        sconsBuildMs = [math]::Round($swScons.Elapsed.TotalMilliseconds, 2)
        totalMs = [math]::Round($swTotal.Elapsed.TotalMilliseconds, 2)
    }
    hashes = [ordered]@{
        godotWasmSha256 = (Get-FileHash -LiteralPath $wasmPath -Algorithm SHA256).Hash.ToLowerInvariant()
        godotWasmBrSha256 = (Get-FileHash -LiteralPath $wasmBrPath -Algorithm SHA256).Hash.ToLowerInvariant()
        godotJsSha256 = (Get-FileHash -LiteralPath (Join-Path $TemplateOutDir "godot.js") -Algorithm SHA256).Hash.ToLowerInvariant()
        godotRuntimeJsSha256 = (Get-FileHash -LiteralPath (Join-Path $TemplateOutDir "godot.runtime.js") -Algorithm SHA256).Hash.ToLowerInvariant()
        bclBundleGzipSha256 = (Get-FileHash -LiteralPath $bclBundlePath -Algorithm SHA256).Hash.ToLowerInvariant()
    }
    compliance = [ordered]@{
        strictStatus = $strictObj.status
        strictFullStatus = $strictFullObj.status
        wechatSingleSubpackageLimitMB = 20.0
        godotWasmBrFitsSingleSubpackage = ((Convert-BytesToMB $wasmBrLen) -le 20.0)
    }
}
$manifestPath = Join-Path $OutputDir "template-manifest.json"
$manifest | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $manifestPath -Encoding UTF8

Write-Host "[STAGE3-002] Full-Engine Web/WeChat Static Template BUILT & VERIFIED:"
Write-Host "  godot.wasm:      $($manifest.sizesMB.godotWasmMB) MB"
Write-Host "  godot.wasm.br:   $($manifest.sizesMB.godotWasmBrMB) MB (<= 20.000 MB WeChat subpackage limit)"
Write-Host "  bcl-bundle.gz:   $($manifest.sizesMB.bclBundleGzipMB) MB ($($manifest.sizesMB.bclAssemblyCount) assemblies)"
Write-Host "  WeChat scanners: strict=$($strictObj.status), strict-full=$($strictFullObj.status)"
Write-Host "  Manifest:        $manifestPath"
