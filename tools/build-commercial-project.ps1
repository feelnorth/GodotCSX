[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$ProjectDir,
    [Parameter(Mandatory)][string]$OutputDir,
    [ValidateSet("aot-strip", "aot", "interpreter")][string]$Variant = "aot-strip",
    [ValidateSet("slim-2d-v2", "slim-2d", "default")][string]$ModuleProfile = "slim-2d-v2",
    [string]$GodotEditor = $env:GODOT_EDITOR,
    [string]$AudioFile = "",
    [int]$Jobs = 10,
    [switch]$UpdateEditorMetadata,
    [string]$BuildDataPatchDir = "",
    [int]$DataPatchVersion = 2,
    [string]$DataPatchPrivateKey = "",
    [string]$DataPatchPublicKey = "",
    [int]$DataPatchMinVersion = 0,
    [double]$MaxMainMB = 4.0,
    [double]$MaxGodotSubpackageMB = 3.5,
    [double]$MaxTotalMB = 30.0
)

$ErrorActionPreference = "Stop"
if ($PSVersionTable.PSVersion.Major -lt 7) { throw "PowerShell 7 or later is required." }

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$projectRoot = (Resolve-Path -LiteralPath $ProjectDir).Path
$outRoot = [IO.Path]::GetFullPath($OutputDir)
$node = (Get-Command node).Source
$python = (Get-Command python).Source
$dotnetRoot = (Resolve-Path (Join-Path $repoRoot ".tools\dotnet-10")).Path
$dotnet = Join-Path $dotnetRoot "dotnet.exe"
$runtimeVer = "10.0.16"
$tfm = "net10.0"
$featureBand = "10.0.100"
$emscriptenVer = "4.0.23"
$officialCommit = "001aa128b1cd80dc4e47e823c360bccf45ed6bad"
$runtimeRoot = Join-Path $dotnetRoot "packs\Microsoft.NETCore.App.Runtime.Mono.browser-wasm\$runtimeVer\runtimes\browser-wasm\native"

if (-not $GodotEditor) { $GodotEditor = "D:\Godot_v4.6.2\Godot_v4.6.2-stable_win64_console.exe" }
if (-not (Test-Path -LiteralPath $GodotEditor -PathType Leaf)) { throw "Godot 4.6.2 editor executable not found: $GodotEditor" }
if (-not $AudioFile) { $AudioFile = Join-Path $repoRoot "stage0\minigame\assets\stage1-test-cue.wav" }

$cliScript = Join-Path $PSScriptRoot "godotcsx-cli.cjs"
$projCheckRaw = & $node $cliScript check-project --project-dir $projectRoot
if ($LASTEXITCODE -ne 0) { throw "Commercial project check failed for $projectRoot" }
$projCheck = ($projCheckRaw -join "`n") | ConvertFrom-Json
$projCfg = Get-Content -LiteralPath (Join-Path $projectRoot "godotcsx.project.json") -Raw | ConvertFrom-Json
$assemblyName = [string]$projCheck.assemblyName
$csprojPath = Join-Path $projectRoot ([string]$projCheck.csproj)
$scriptsRelDir = if ($projCfg.scriptsDir) { [string]$projCfg.scriptsDir } else { "scripts" }
$scriptsDir = Join-Path $projectRoot $scriptsRelDir
if (-not (Test-Path -LiteralPath $scriptsDir -PathType Container)) { throw "Scripts directory missing: $scriptsDir" }

$runId = [guid]::NewGuid().ToString("N")
$buildRoot = Join-Path $outRoot "build-artifacts"
$generatedPath = Join-Path $buildRoot "generated"
$managedPath = Join-Path $buildRoot "managed"
$webPath = Join-Path $outRoot "web"
$miniGamePath = Join-Path $outRoot "wechat-minigame"
$intermediateDir = Join-Path $repoRoot ".tools\s2\$runId"
$logsDir = Join-Path $buildRoot "logs"
New-Item -ItemType Directory -Force -Path $outRoot, $buildRoot, $generatedPath, $managedPath, $webPath, $intermediateDir, $logsDir | Out-Null

function Invoke-Logged([string]$Executable, [string[]]$Arguments, [string]$LogName, [int]$ExpectedExitCode = 0) {
    $logFile = Join-Path $logsDir $LogName
    $oldPref = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & $Executable @Arguments 2>&1 | Set-Content -LiteralPath $logFile -Encoding utf8
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $oldPref
    }
    if ($code -ne $ExpectedExitCode) {
        $tail = (Get-Content -LiteralPath $logFile -Tail 40 -ErrorAction SilentlyContinue) -join "`n"
        throw "$Executable failed with exit $code (expected $ExpectedExitCode). Log: $logFile`n$tail"
    }
    return $logFile
}

function To-MB([long]$Bytes) {
    return [Math]::Round($Bytes / 1048576.0, 3)
}

Write-Output "=== GodotCSX Commercial Project Build ($assemblyName) ==="
Write-Output "ProjectDir=$projectRoot"
Write-Output "OutputDir=$outRoot"
Write-Output "Variant=$Variant ModuleProfile=$ModuleProfile"

# 1. Generate Godot API C++ bindings & C# stubs from extension_api.json (145 methods)
$extensionApi = Join-Path $repoRoot "stage0\web\project\extension_api.json"
if (-not (Test-Path -LiteralPath $extensionApi -PathType Leaf)) { throw "Missing extension_api.json: $extensionApi" }
[void](Invoke-Logged $node @((Join-Path $repoRoot "stage0\tools\generate-godot-api-table.cjs"), "--api", $extensionApi, "--output", (Join-Path $generatedPath "godotcsx_api_bindings.h")) "godot-api-bindings.log")
[void](Invoke-Logged $node @((Join-Path $repoRoot "stage0\tools\generate-csharp-api-stubs.cjs"), "--api", $extensionApi, "--output", (Join-Path $generatedPath "GodotApi.g.cs")) "godot-csharp-stubs.log")

# 2. Run Roslyn ExportGenerator recursively across scripts/**/*.cs (--skip-non-scripts allows DTO/JsonSerializerContext files & 0-export NodeScript controllers)
$env:DOTNET_ROOT = $dotnetRoot
$env:DOTNET_ROOT_x64 = $dotnetRoot
$env:DOTNET_MULTILEVEL_LOOKUP = "0"
$manifestRoot = Join-Path (Join-Path $dotnetRoot "sdk-manifests") $featureBand
if (-not (Test-Path -LiteralPath $manifestRoot)) { throw "Missing .NET 10 workload manifest root: $manifestRoot" }
$env:DOTNETSDK_WORKLOAD_MANIFEST_ROOTS = "$manifestRoot;"
$env:DOTNET_CLI_HOME = Join-Path $repoRoot ".tools\dotnet-home-net10"
$env:DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE = "true"
$env:DOTNET_CLI_TELEMETRY_OPTOUT = "1"
$env:DOTNET_SKIP_FIRST_TIME_EXPERIENCE = "1"
$env:NUGET_PACKAGES = Join-Path $repoRoot ".tools\nuget-net10"
$env:PATH = "$dotnetRoot;$env:PATH"

$exportGenProj = Join-Path $repoRoot "stage0\web\editor\addons\godotcsx\export-generator\ExportGenerator.csproj"
$exportGenLog = Invoke-Logged $dotnet @(
    "run", "--project", $exportGenProj,
    "-p:BaseIntermediateOutputPath=$generatedPath\generator-obj\",
    "--", "--skip-non-scripts", "--root", $projectRoot, "--output", $generatedPath, $scriptsDir
) "script-exports.log"

$exportsJsonPath = Join-Path $generatedPath "script-exports.json"
$exportsMeta = Get-Content -LiteralPath $exportsJsonPath -Raw | ConvertFrom-Json
if ([int]$exportsMeta.schema -ne 2 -or @($exportsMeta.scripts).Count -lt 1) {
    throw "ExportGenerator produced invalid schema=2 metadata: $exportsJsonPath"
}
Copy-Item -LiteralPath $exportsJsonPath -Destination (Join-Path $managedPath "script-exports.json") -Force
if ($UpdateEditorMetadata) {
    Copy-Item -LiteralPath $exportsJsonPath -Destination (Join-Path $projectRoot "script-exports.json") -Force
}

# Copy all registered script sources preserving relative paths so pack-project.gd verifies exact SHA-256
foreach ($sEntry in $exportsMeta.scripts) {
    $rel = ([string]$sEntry.resPath).TrimStart() -replace '^res://', ''
    $srcFile = Join-Path $projectRoot ($rel -replace '/', '\')
    $dstFile = Join-Path $managedPath ($rel -replace '/', '\')
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dstFile) | Out-Null
    Copy-Item -LiteralPath $srcFile -Destination $dstFile -Force
}

# 3. Publish commercial .csproj for browser-wasm with .NET 10 AOT / aot-strip
$env:Stage0CaptureDirectory = $buildRoot
$officialPublishDir = Join-Path $buildRoot "official-publish"
$publishArgs = @(
    "publish", $csprojPath,
    "--configuration", "Release",
    "--runtime", "browser-wasm",
    "--output", $officialPublishDir,
    "-p:GodotCSXTargetFramework=$tfm",
    "-p:GodotCSXRuntimeFrameworkVersion=$runtimeVer",
    "-p:GodotCSXGodotApiSource=$(Join-Path $generatedPath 'GodotApi.g.cs')",
    "-p:GodotCSXGeneratedScriptExports=$(Join-Path $generatedPath 'ScriptExports.g.cs')",
    "-p:GodotCSXCapturePublish=true",
    "-p:BaseIntermediateOutputPath=$intermediateDir\",
    "-p:MSBuildProjectExtensionsPath=$intermediateDir\",
    "-p:PublishTrimmed=true",
    "-p:WasmBuildNative=true",
    "-p:WasmEnableExceptionHandling=false",
    "-p:InvariantGlobalization=true",
    "-p:WasmEnableThreads=false"
)
if ($Variant -ne "interpreter") {
    $publishArgs += @(
        "-p:RunAOTCompilation=true",
        "-p:WasmStripILAfterAOT=$($Variant -eq 'aot-strip' ? 'true' : 'false')",
        "-p:AOTMode=LLVMOnlyInterp"
    )
}
if ($Variant -eq "aot-strip") { $publishArgs += "-p:GodotCSXAotStrip=true" }
if ($ModuleProfile -eq "slim-2d-v2") { $publishArgs += "-p:InvariantTimezone=true" }

$publishLog = Invoke-Logged $dotnet $publishArgs "managed-publish.log"
$publishText = Get-Content -LiteralPath $publishLog -Raw
$trimWarnings = @([regex]::Matches($publishText, '(?m)warning\s+(IL\d{4}|CS\d{4}):.*$') | ForEach-Object { $_.Value.Trim() })
if ($trimWarnings.Count -gt 0) {
    throw "Commercial publish emitted $($trimWarnings.Count) compiler/trim warning(s):`n$($trimWarnings -join "`n")"
}
Write-Output "  [1/6] Managed publish PASSED (0 compiler/trim warnings)"

# 4. Collect published assemblies, AOT objects, driver-gen.c & trim tokens
$gluePath = Join-Path $intermediateDir "Release\$tfm\wasm\for-publish"
$assemblyListPath = Join-Path $buildRoot "managed-assemblies.txt"
if (-not (Test-Path -LiteralPath $assemblyListPath)) { throw "Missing managed-assemblies.txt from capture-publish.targets" }
$assemblyPaths = @(Get-Content -LiteralPath $assemblyListPath | Where-Object { $_.Trim() })
foreach ($asm in $assemblyPaths) {
    Copy-Item -LiteralPath $asm -Destination $managedPath -Force
}
$rtCfgPath = Join-Path $officialPublishDir "$assemblyName.runtimeconfig.json"
if (-not (Test-Path -LiteralPath $rtCfgPath)) { throw "Missing runtimeconfig.json: $rtCfgPath" }
Copy-Item -LiteralPath $rtCfgPath -Destination $managedPath -Force

foreach ($name in @("icall-table.h", "pinvoke-table.h", "wasm_m2n_invoke.g.h", "runtime-icall-table.h", "emcc-compile.rsp", "emcc-link.rsp")) {
    Copy-Item -LiteralPath (Join-Path $gluePath $name) -Destination (Join-Path $generatedPath $name) -Force
}

$aotObjectsFile = Join-Path $buildRoot "mono-aot-objects.txt"
$aotModules = @()
if ($Variant -ne "interpreter") {
    $driverGenInput = Join-Path $gluePath "driver-gen.c"
    if (-not (Test-Path -LiteralPath $driverGenInput)) { throw "Missing driver-gen.c: $driverGenInput" }
    $aotObjDir = Join-Path $intermediateDir "Release\$tfm\wasm\for-publish"
    $aotObjects = @(Get-ChildItem -LiteralPath $aotObjDir -Filter "*.dll.o" -File | Sort-Object Name)
    if ($aotObjects.Count -eq 0) { throw "No AOT .dll.o objects found in $aotObjDir" }
    $aotObjects.FullName | Set-Content -LiteralPath $aotObjectsFile -Encoding utf8

    $driverGenSource = (Get-Content -LiteralPath $driverGenInput -Raw).Replace('#include <mono/jit/jit.h>"', '#include <mono/jit/jit.h>')
    $driverGenSource = "extern void godotcsx_aot_module_registered (const char *name);`n" +
        [regex]::Replace($driverGenSource, '^[ \t]*mono_aot_register_module \((mono_aot_module_[A-Za-z0-9_]+_info)\);', {
            param($match)
            $sym = $match.Groups[1].Value
            '    mono_aot_register_module (' + $sym + ');' + "`n" + '    godotcsx_aot_module_registered (' + [char]34 + $sym + [char]34 + ');'
        }, [Text.RegularExpressions.RegexOptions]::Multiline)
    $driverGenOut = Join-Path $generatedPath "driver-gen.c"
    [IO.File]::WriteAllText($driverGenOut, $driverGenSource)
    $aotModules = @(Select-String -LiteralPath $driverGenOut -Pattern 'mono_aot_module_[A-Za-z0-9_]+_info' | ForEach-Object { $_.Matches.Value } | Sort-Object -Unique)

    if ($Variant -eq "aot-strip") {
        $tokensSrc = Join-Path $gluePath "tokens"
        if (-not (Test-Path -LiteralPath $tokensSrc -PathType Container)) { throw "Missing AOT trim tokens dir: $tokensSrc" }
        Copy-Item -LiteralPath $tokensSrc -Destination (Join-Path $generatedPath "aot-trim-tokens") -Recurse -Force
    }
}

[void](Invoke-Logged $node @((Join-Path $repoRoot "stage0\tools\check-icall-table.cjs"), (Join-Path $generatedPath "icall-table.h"), (Join-Path $managedPath "System.Private.CoreLib.dll")) "icall-check.log")

# 5. Run SCons to link slim-2d-v2 Godot 4.6.2 Web WASM template (with mini-game host & platform JS)
$godotRoot = (Resolve-Path (Join-Path $repoRoot ".tools\godot-net10")).Path
$patchFile = Join-Path $repoRoot "stage0\web\patches\godot-4.6.2-web.patch"
$head = & git -C $godotRoot rev-parse HEAD
if ($LASTEXITCODE -ne 0 -or $head -ne $officialCommit) { throw "Godot source must be at commit $officialCommit" }
$currentDiff = & git -C $godotRoot diff --no-ext-diff --binary
$normalizedDiff = ($currentDiff -replace "^index [0-9a-f]+\.\.[0-9a-f]+.*$", "index NORMALIZED") -join "`n"
$normalizedPatch = (((Get-Content -LiteralPath $patchFile) -replace "^index [0-9a-f]+\.\.[0-9a-f]+.*$", "index NORMALIZED") -replace "^\\ No newline at end of file$", "") -join "`n"
if ($normalizedDiff -ne $normalizedPatch) { throw "Godot source differs from approved 3-hunk patch." }

$emscriptenRoot = (Resolve-Path (Join-Path $repoRoot ".tools\emsdk\upstream\emscripten")).Path
$emTools = Join-Path $repoRoot ".tools\emsdk\upstream"
$llvmRoot = Join-Path $emTools "bin"
$emCache = [IO.Path]::GetFullPath((Join-Path $repoRoot ".tools\emcache-$emscriptenVer"))
New-Item -ItemType Directory -Force -Path $emCache | Out-Null
$env:EM_CACHE = $emCache
$env:EMSCRIPTEN_CACHE = $emCache
$env:DOTNET_EMSCRIPTEN_CACHE = $emCache
$env:DOTNET_EMSCRIPTEN_LLVM_ROOT = $llvmRoot
$env:DOTNET_EMSCRIPTEN_NODE_JS = $node
$env:DOTNET_EMSCRIPTEN_BINARYEN_ROOT = $emTools
$env:EMSDK_PY = $python
$env:EM_CONFIG = Join-Path $buildRoot "emscripten-config.py"
@(
    "LLVM_ROOT = r'$($llvmRoot.Replace('\', '/'))'",
    "BINARYEN_ROOT = r'$($emTools.Replace('\', '/'))'",
    "EMSCRIPTEN_ROOT = r'$($emscriptenRoot.Replace('\', '/'))'",
    "NODE_JS = r'$($node.Replace('\', '/'))'",
    "FROZEN_CACHE = False"
) | Set-Content -LiteralPath $env:EM_CONFIG -Encoding utf8
$shimBin = Join-Path $repoRoot ".tools\emsdk-shims\$emscriptenVer\bin"
$env:PATH = "$shimBin;$emscriptenRoot;$llvmRoot;" + (($env:PATH -split [IO.Path]::PathSeparator | Where-Object { $_ -notmatch '[\\/]emsdk-shims[\\/]' }) -join [IO.Path]::PathSeparator)

$archivesFile = Join-Path $buildRoot "mono-archives.txt"
if ($ModuleProfile -eq "slim-2d-v2") {
    $selReport = Join-Path $buildRoot "mono-archives-selection.json"
    [void](Invoke-Logged $node @(
        (Join-Path $repoRoot "stage0\tools\select-mono-archives.cjs"),
        "--emcc-link-rsp", (Join-Path $generatedPath "emcc-link.rsp"),
        "--emcc-compile-rsp", (Join-Path $generatedPath "emcc-compile.rsp"),
        "--runtime-root", $runtimeRoot,
        "--exception-mode", "js",
        "--output", $archivesFile,
        "--report", $selReport
    ) "mono-archives-selection.log")
    $selObj = Get-Content -LiteralPath $selReport -Raw | ConvertFrom-Json
    if ($selObj.invariantTimezoneDefine) { $env:GODOTCSX_INVARIANT_TIMEZONE = "1" } else { Remove-Item Env:GODOTCSX_INVARIANT_TIMEZONE -ErrorAction SilentlyContinue }
} else {
    Remove-Item Env:GODOTCSX_INVARIANT_TIMEZONE -ErrorAction SilentlyContinue
    $archives = @(Get-ChildItem -LiteralPath $runtimeRoot -Filter "*.a" -File | Where-Object { $_.Name -notin @("libmono-wasm-simd.a", "libmono-wasm-eh-wasm.a", "libmono-wasm-eh-js.a") })
    $archives += Get-Item -LiteralPath (Join-Path $runtimeRoot "libmono-wasm-eh-js.a")
    $archives.FullName | Set-Content -LiteralPath $archivesFile -Encoding utf8
}

$importsPath = Join-Path $buildRoot "godotcsx-mono-imports.js"
[void](Invoke-Logged $node @(
    (Join-Path $repoRoot "stage0\tools\generate-mono-imports.cjs"),
    "--sdk-imports", (Join-Path $runtimeRoot "src\es6\dotnet.es6.lib.js"),
    "--output", $importsPath,
    "--mini-game-host"
) "mono-imports.log")

$env:GODOTCSX_MONO_RUNTIME_ROOT = $runtimeRoot
$env:GODOTCSX_MONO_GENERATED_ROOT = $generatedPath
$env:GODOTCSX_MONO_ARCHIVES_FILE = $archivesFile
$env:GODOTCSX_MONO_RESPONSE_DIR = $buildRoot
$env:GODOTCSX_EXCEPTION_MODE = "js"
$env:GODOTCSX_EMSCRIPTEN_VERSION = $emscriptenVer
$env:GODOTCSX_GENERATED_IMPORTS_JS = $importsPath
$env:GODOTCSX_MONO_IMPORTS_JS = $importsPath
$env:GODOTCSX_MINIGAME_HOST_JS = Join-Path $repoRoot "stage0\minigame\library_stage0.js"
if ($Variant -ne "interpreter") {
    $env:GODOTCSX_MONO_AOT_ENABLED = "1"
    $env:GODOTCSX_MONO_AOT_OBJECTS_FILE = $aotObjectsFile
    $env:GODOTCSX_MONO_AOT_DRIVER = Join-Path $generatedPath "driver-gen.c"
    if ($Variant -eq "aot-strip") { $env:GODOTCSX_AOT_STRIP = "1" } else { Remove-Item Env:GODOTCSX_AOT_STRIP -ErrorAction SilentlyContinue }
} else {
    Remove-Item Env:GODOTCSX_AOT_STRIP, Env:GODOTCSX_MONO_AOT_ENABLED, Env:GODOTCSX_MONO_AOT_OBJECTS_FILE, Env:GODOTCSX_MONO_AOT_DRIVER -ErrorAction SilentlyContinue
}

$pythonVersion = & $python -c "import sys; print(f'Python{sys.version_info.major}{sys.version_info.minor}')"
$pythonSitePackages = @((Join-Path (Split-Path $python) "Lib\site-packages"), (Join-Path $env:APPDATA "Python\$pythonVersion\site-packages")) | Where-Object { Test-Path -LiteralPath $_ }
$env:PYTHONPATH = $pythonSitePackages -join [IO.Path]::PathSeparator

$modulePath = Join-Path $repoRoot "stage0\web\godotcsx_web_static"
$optimizeLevel = if ($ModuleProfile -eq "slim-2d-v2") { "size_extra" } else { "size" }
$sconsArgs = @(
    "-m", "SCons", "-C", $godotRoot, "-j$Jobs",
    "platform=web", "arch=wasm32", "target=template_release",
    "threads=no", "optimize=$optimizeLevel", "production=yes", "disable_3d=yes",
    "custom_modules=$modulePath", "module_godotcsx_web_static_enabled=yes",
    "module_gdscript_enabled=no", "module_webrtc_enabled=no", "disable_exceptions=yes"
)
if ($ModuleProfile -eq "slim-2d" -or $ModuleProfile -eq "slim-2d-v2") {
    $sconsArgs += @(
        "disable_navigation_2d=yes", "module_text_server_adv_enabled=no", "module_text_server_fb_enabled=yes",
        "module_mbedtls_enabled=no", "module_enet_enabled=no", "module_multiplayer_enabled=no",
        "module_upnp_enabled=no", "module_jsonrpc_enabled=no", "module_regex_enabled=no",
        "module_webxr_enabled=no", "module_mobile_vr_enabled=no", "module_openxr_enabled=no",
        "module_camera_enabled=no", "module_navigation_2d_enabled=no", "module_navigation_3d_enabled=no",
        "module_theora_enabled=no", "module_vorbis_enabled=no", "module_ogg_enabled=no",
        "module_interactive_music_enabled=no", "module_noise_enabled=no", "module_basis_universal_enabled=no",
        "module_tinyexr_enabled=no", "module_hdr_enabled=no", "module_dds_enabled=no",
        "module_ktx_enabled=no", "module_tga_enabled=no", "module_bmp_enabled=no",
        "module_astcenc_enabled=no", "module_etcpak_enabled=no", "module_bcdec_enabled=no"
    )
}
if ($ModuleProfile -eq "slim-2d-v2") {
    $buildProfilePath = (Resolve-Path (Join-Path $repoRoot "stage0\web\profiles\slim-2d-v2.gdbuild")).Path.Replace('\', '/')
    $sconsArgs += @(
        "disable_physics_2d=yes", "disable_advanced_gui=yes", "deprecated=no", "minizip=no",
        "module_godot_physics_2d_enabled=no", "module_jpg_enabled=no", "module_webp_enabled=no",
        "module_svg_enabled=no", "module_mp3_enabled=no", "module_msdfgen_enabled=no",
        "module_websocket_enabled=no", "module_zip_enabled=no", "build_profile=$buildProfilePath"
    )
}

Write-Output "  [2/6] Linking Godot 4.6.2 $ModuleProfile WASM template..."
# Remove stale final link outputs so SCons always links against this run's fresh AOT .dll.o MVIDs
# (cached Godot C++ .o object files are untouched and reused automatically).
$templatePrefix = Join-Path $godotRoot "bin\godot.web.template_release.wasm32.nothreads"
foreach ($ext in @(".wasm", ".js", ".wrapped.js", ".zip")) {
    $stale = "$templatePrefix$ext"
    if (Test-Path -LiteralPath $stale -PathType Leaf) { Remove-Item -LiteralPath $stale -Force }
}
[void](Invoke-Logged $python $sconsArgs "template-build.log")

$wasmPath = Join-Path $webPath "godot.wasm"
Copy-Item -LiteralPath "$templatePrefix.wasm" -Destination $wasmPath -Force
Copy-Item -LiteralPath "$templatePrefix.wrapped.js" -Destination (Join-Path $webPath "godot.js") -Force
Copy-Item -LiteralPath "$templatePrefix.js" -Destination (Join-Path $webPath "godot.runtime.js") -Force
Copy-Item -LiteralPath (Join-Path $godotRoot "bin\.web_zip\godot.audio.worklet.js") -Destination (Join-Path $webPath "godot.audio.worklet.js") -Force
Copy-Item -LiteralPath (Join-Path $godotRoot "bin\.web_zip\godot.audio.position.worklet.js") -Destination (Join-Path $webPath "godot.audio.position.worklet.js") -Force
Copy-Item -LiteralPath (Join-Path $repoRoot "stage0\web\project\index.html") -Destination (Join-Path $webPath "index.html") -Force

$templateHashesPath = Join-Path $outRoot "template-hashes.json"
@("godot.js", "godot.wasm", "godot.runtime.js") | ForEach-Object {
    @{ path = (Join-Path $webPath $_); sha256 = (Get-FileHash -LiteralPath (Join-Path $webPath $_) -Algorithm SHA256).Hash }
} | ConvertTo-Json | Set-Content -LiteralPath $templateHashesPath -Encoding utf8

# 6. Pack commercial scenes & managed DLLs into godot.pck
Write-Output "  [3/6] Packing commercial scenes & resources into godot.pck..."
$pckPath = Join-Path $webPath "godot.pck"
[void](Invoke-Logged $GodotEditor @("--headless", "--path", $projectRoot, "--script", (Join-Path $repoRoot "stage0\web\pack-project.gd"), "--", $projectRoot, $managedPath, $pckPath) "pack.log")
$artifactSizesPath = Join-Path $buildRoot "artifact-sizes.json"
[void](Invoke-Logged $node @((Join-Path $repoRoot "stage0\tools\measure-compression.cjs"), $wasmPath, $pckPath, $artifactSizesPath) "artifact-sizes.log")
$artifactSizes = Get-Content -LiteralPath $artifactSizesPath -Raw | ConvertFrom-Json

# 7. Gate A: IL Strip Gate (100% 0.000 MB executable IL on all user scripts + ScriptExports + GodotCSX.Runtime base/service types)
$ilReportPath = Join-Path $buildRoot "commercial-il-strip-verified.json"
$ilReport = $null
if ($Variant -eq "aot-strip") {
    Write-Output "  [4/6] Running aot-strip 100% zero-IL gate & llvm-nm AOT symbol audit..."
    $llvmNm = Join-Path $llvmRoot "llvm-nm.exe"
    $ilRaw = & $node (Join-Path $repoRoot "stage0\web\editor\verify-stage2-002.cjs") check-commercial-il `
        --managed-dir $managedPath `
        --tokens-dir (Join-Path $generatedPath "aot-trim-tokens") `
        --exports-json $exportsJsonPath `
        --assembly $assemblyName `
        --aot-obj-dir $gluePath `
        --llvm-nm $llvmNm
    if ($LASTEXITCODE -ne 0) { throw "Commercial aot-strip IL gate failed!" }
    ($ilRaw -join "`n") | Set-Content -LiteralPath $ilReportPath -Encoding utf8
    $ilReport = ($ilRaw -join "`n") | ConvertFrom-Json
    Write-Output "    Zero-IL gate PASSED: types=$($ilReport.zeroIlTypes.Count), unexpectedNonEh=$($ilReport.unexpectedNonEhRetained), jsonGenOpenGeneric=$($ilReport.allowedJsonSourceGenOpenGenericCount)"
}

# 8. Gate B: WeChat strict & strict-full WASM compatibility scans
Write-Output "  [5/6] Running WeChat strict & strict-full WASM static scans..."
$strictPath = Join-Path $buildRoot "strict.json"
$strictFullPath = Join-Path $buildRoot "strict-full.json"
[void](Invoke-Logged $node @((Join-Path $repoRoot "stage0\reference-tools\check-wechat-wasm-compatibility.cjs"), "--strict", "--work-orders-only", "--inspect-wasm", $wasmPath, "--output", $strictPath) "strict.log")
[void](Invoke-Logged $node @((Join-Path $repoRoot "stage0\reference-tools\check-wechat-wasm-compatibility.cjs"), "--strict", "--inspect-wasm", $wasmPath, "--output", $strictFullPath) "strict-full.log")
$strictObj = Get-Content -LiteralPath $strictPath -Raw | ConvertFrom-Json
$strictFullObj = Get-Content -LiteralPath $strictFullPath -Raw | ConvertFrom-Json
if ($strictObj.status -ne "passed" -or $strictFullObj.status -ne "passed") {
    throw "WeChat WASM compatibility scan failed: strict=$($strictObj.status), strictFull=$($strictFullObj.status)"
}

# Write build-manifest.json for mini-game packager & preflight compatibility
$buildManifestPath = Join-Path $outRoot "build-manifest.json"
[ordered]@{
    createdAt = [DateTime]::UtcNow.ToString("o")
    route = "net10"
    variant = $Variant
    moduleProfile = $ModuleProfile
    hotReloadIncluded = ($Variant -ne "aot-strip")
    miniGameHost = $true
    commercialMode = $true
    projectRoot = $projectRoot
    entryScene = [string]$projCheck.entryScene
    mainAssembly = $assemblyName
    aotModules = $aotModules
    wasmSha256 = (Get-FileHash -LiteralPath $wasmPath -Algorithm SHA256).Hash
    pckSha256 = (Get-FileHash -LiteralPath $pckPath -Algorithm SHA256).Hash
} | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $buildManifestPath -Encoding utf8

# 9. Build WeChat Mini-Game subpackage (<OutputDir>/wechat-minigame/)
Write-Output "  [6/6] Packaging WeChat mini-game subpackage & optional Ed25519 data patch..."
$pkgArgs = @(
    (Join-Path $repoRoot "stage0\minigame\build-wechat-minigame.cjs"),
    $webPath, $miniGamePath,
    "--commercial",
    "--build-manifest", $buildManifestPath,
    "--audio-file", $AudioFile,
    "--max-main-mb", "$MaxMainMB",
    "--max-godot-subpackage-mb", "$MaxGodotSubpackageMB",
    "--max-total-mb", "$MaxTotalMB"
)
if ($Variant -eq "aot-strip") { $pkgArgs += "--aot-strip" }
if ($DataPatchPublicKey) { $pkgArgs += @("--data-patch-pubkey", $DataPatchPublicKey) }
if ($DataPatchMinVersion -gt 0) { $pkgArgs += @("--data-patch-min-version", "$DataPatchMinVersion") }
[void](Invoke-Logged $node $pkgArgs "minigame-package.log")
$pkgManifestPath = Join-Path $miniGamePath "package-manifest.json"
$pkgManifest = Get-Content -LiteralPath $pkgManifestPath -Raw | ConvertFrom-Json

# Optional signed data hot-patch package (<OutputDir>/data-patch/)
$dataPatchSummary = $null
if ($BuildDataPatchDir) {
    if (-not $DataPatchPrivateKey) { throw "Pass -DataPatchPrivateKey when using -BuildDataPatchDir" }
    $patchOutDir = Join-Path $outRoot "data-patch"
    [void](Invoke-Logged $node @(
        (Join-Path $repoRoot "stage0\minigame\build-data-patch.cjs"),
        "--source-dir", (Resolve-Path -LiteralPath $BuildDataPatchDir).Path,
        "--output-dir", $patchOutDir,
        "--patch-version", "$DataPatchVersion",
        "--base-fingerprint", [string]$pkgManifest.runtimePayloadFingerprint,
        "--private-key", (Resolve-Path -LiteralPath $DataPatchPrivateKey).Path
    ) "data-patch-build.log")
    $dpManifest = Get-Content -LiteralPath (Join-Path $patchOutDir "patch-manifest.json") -Raw | ConvertFrom-Json
    $packBytesVal = if ($dpManifest.pack -and $dpManifest.pack.rawBytes) { [long]$dpManifest.pack.rawBytes } elseif ($dpManifest.packRawBytes) { [long]$dpManifest.packRawBytes } elseif ($dpManifest.packBytes) { [long]$dpManifest.packBytes } else { (Get-Item -LiteralPath (Join-Path $patchOutDir "patch.pck")).Length }
    $packShaVal = if ($dpManifest.pack -and $dpManifest.pack.sha256) { [string]$dpManifest.pack.sha256 } else { [string]$dpManifest.packSha256 }
    $dataPatchSummary = [ordered]@{
        outputDir = $patchOutDir
        patchVersion = [int]$dpManifest.patchVersion
        baseRuntimePayloadFingerprint = [string]$dpManifest.baseRuntimePayloadFingerprint
        packSha256 = $packShaVal
        packMB = To-MB $packBytesVal
    }
}

$wasmSizeEntry = @($artifactSizes.files | Where-Object { $_.name -eq "godot.wasm" })[0]
$pckSizeEntry = @($artifactSizes.files | Where-Object { $_.name -eq "godot.pck" })[0]
$commercialManifestPath = Join-Path $outRoot "commercial-build-manifest.json"
$commercialManifest = [ordered]@{
    schema = 1
    workOrder = "STAGE2-002"
    generatedAt = [DateTime]::UtcNow.ToString("o")
    unitStandard = "MB (1 MB = 1,048,576 bytes)"
    projectDir = $projectRoot
    outputDir = $outRoot
    assemblyName = $assemblyName
    entryScene = [string]$projCheck.entryScene
    variant = $Variant
    moduleProfile = $ModuleProfile
    compilerAndTrimWarnings = 0
    scriptCount = @($exportsMeta.scripts).Count
    scripts = @($exportsMeta.scripts | ForEach-Object {
        [ordered]@{
            scriptId = [int]$_.scriptId
            resPath = [string]$_.resPath
            fullTypeName = [string]$_.fullTypeName
            baseType = [string]$_.baseType
            fieldCount = @($_.fields).Count
        }
    })
    sizesMB = [ordered]@{
        godotWasmRawMB = To-MB ([long]$wasmSizeEntry.rawBytes)
        godotWasmBrotliMB = To-MB ([long]$wasmSizeEntry.brotliBytes)
        godotPckRawMB = To-MB ([long]$pckSizeEntry.rawBytes)
        godotPckBrotliMB = To-MB ([long]$pckSizeEntry.brotliBytes)
        mainPackageMB = $pkgManifest.mainPackageMB
        godotSubpackageMB = $pkgManifest.godotSubpackageMB
        assetsSubpackageMB = $pkgManifest.assetsSubpackageMB
        totalPackageMB = $pkgManifest.totalPackageMB
    }
    strictScan = $strictObj.status
    strictFullScan = $strictFullObj.status
    ilStrip = if ($ilReport) {
        [ordered]@{
            passed = $true
            assembly = $ilReport.name
            zeroIlTypeCount = @($ilReport.zeroIlTypes).Count
            noEhRetained = [int]$ilReport.noEhRetained
            allowedJsonSourceGenOpenGenericCount = [int]$ilReport.allowedJsonSourceGenOpenGenericCount
            unexpectedNonEhRetained = [int]$ilReport.unexpectedNonEhRetained
            inTokensButNotStripped = [int]$ilReport.inTokensButNotStripped
            notInTokensButStripped = [int]$ilReport.notInTokensButStripped
        }
    } else { $null }
    outputs = [ordered]@{
        webDir = $webPath
        wechatMiniGameDir = $miniGamePath
        dataPatch = $dataPatchSummary
    }
}
$commercialManifest | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $commercialManifestPath -Encoding utf8

Write-Output "=== COMMERCIAL BUILD PASSED ==="
Write-Output ("Sizes: godot.wasm.br=$($commercialManifest.sizesMB.godotWasmBrotliMB) MB, main=$($commercialManifest.sizesMB.mainPackageMB) MB, total=$($commercialManifest.sizesMB.totalPackageMB) MB")
Write-Output "Manifest=$commercialManifestPath"
