[CmdletBinding()]
param(
    [ValidateSet("net10", "net11")][string]$Route = "net10",
    [ValidateSet("interpreter", "aot", "aot-strip")][string]$Variant = "interpreter",
    [ValidateSet("js", "wasm")][string]$ExceptionMode = "js",
    [ValidateSet("default", "slim-2d", "slim-2d-v2")][string]$ModuleProfile = "default",
    [ValidateSet("All", "Managed", "Template", "Package", "Check")][string]$Step = "All",
    [string]$DotnetRoot,
    [string]$GodotRoot,
    [string]$GodotRemote = "https://github.com/godotengine/godot.git",
    [string]$EmscriptenRoot,
    [string]$GodotEditor,
    [string]$ExtensionApi,
    [string]$ProjectRoot,
    [string]$BusinessSource,
    [string]$OutputRoot,
    [string]$ResumeBuild,
    [string]$IntermediateDirectory,
    [string]$ChromeEndpoint,
    [string]$WebBaseUrl,
    [switch]$MiniGameHost,
    [switch]$RunBenchmark,
    [switch]$RunScriptBenchmark,
    [switch]$RunExceptionBenchmark,
    [int]$Jobs = 6,
    [switch]$SkipRestore
)

$ErrorActionPreference = "Stop"
if ($PSVersionTable.PSVersion.Major -lt 7) { throw "PowerShell 7 or later is required." }
$stage0Run = [guid]::NewGuid().ToString("N")
$officialCommit = "001aa128b1cd80dc4e47e823c360bccf45ed6bad"
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$config = @{
    net10 = @{ Tfm = "net10.0"; Runtime = "10.0.16"; Emscripten = "4.0.23"; FeatureBand = "10.0.100" }
    net11 = @{ Tfm = "net11.0"; Runtime = "11.0.1"; Emscripten = "6.0.3"; FeatureBand = "11.0.100" }
}[$Route]
if (-not $OutputRoot) {
    $routeOutput = Join-Path $repoRoot ".generated-checks\work-orders\stage0-round6\$Route"
    $OutputRoot = if ($Variant -eq "interpreter") { $routeOutput } else { Join-Path $routeOutput "variants\$Variant" }
}
$baseOutputRoot = if ($MiniGameHost) { Join-Path $OutputRoot "minigame" } else { $OutputRoot }
if ($ExceptionMode -eq "wasm") { $baseOutputRoot = Join-Path $baseOutputRoot "eh-wasm" }
if ($ResumeBuild) {
    $OutputRoot = (Resolve-Path -LiteralPath $ResumeBuild).Path
    $savedManifest = Get-Content -LiteralPath (Join-Path $OutputRoot "build-manifest.json") -Raw | ConvertFrom-Json
    if ($OutputRoot -ne $savedManifest.outputRoot) { throw "The build manifest belongs to another run directory." }
    if ($ProjectRoot -and (Resolve-Path -LiteralPath $ProjectRoot).Path -ne $savedManifest.projectRoot) {
        throw "The resumed project root must match the build manifest."
    }
    $ProjectRoot = $savedManifest.projectRoot
    if ($BusinessSource -and (Resolve-Path -LiteralPath $BusinessSource).Path -ne $savedManifest.businessSource) {
        throw "The resumed business source must match the build manifest."
    }
    if (-not $savedManifest.businessSource -or -not $savedManifest.businessSourceSha256) { throw "The build manifest has no business source identity." }
    if ((Get-FileHash -LiteralPath $savedManifest.businessSource -Algorithm SHA256).Hash -ne $savedManifest.businessSourceSha256) { throw "Business source changed since this build: $($savedManifest.businessSource)" }
    $BusinessSource = $savedManifest.businessSource
    $sourceHash = $savedManifest.businessSourceSha256
    if (-not (Test-Path -LiteralPath $savedManifest.generatedScriptExports) -or -not (Test-Path -LiteralPath $savedManifest.generatedMetadata)) { throw "Generated script export files are missing from the build." }
    $sourceSchema = Get-Content -LiteralPath $savedManifest.generatedMetadata -Raw | ConvertFrom-Json
    if ([int]$sourceSchema.schema -ne 2 -or -not $sourceSchema.scripts) { throw "Generated export metadata must use schema=2." }
    $playerEntry = @($sourceSchema.scripts | Where-Object { $_.resPath -eq "res://managed/MyCSharpNode.cs" })
    if ($playerEntry.Count -ne 1 -or $playerEntry[0].sourceSha256 -ne $sourceHash.ToLowerInvariant()) { throw "Generated export metadata does not match the recorded source." }
    foreach ($scriptEntry in $savedManifest.businessScripts) {
        if (-not (Test-Path -LiteralPath $scriptEntry.path -PathType Leaf) -or (Get-FileHash -LiteralPath $scriptEntry.path -Algorithm SHA256).Hash -ne $scriptEntry.sha256) {
            throw "Business script changed since this build: $($scriptEntry.path)"
        }
    }
    if ([bool]$savedManifest.miniGameHost -ne [bool]$MiniGameHost) {
        throw "The resumed build host must match its manifest. Pass -MiniGameHost for a mini-game build."
    }
    $savedProfile = if ($savedManifest.moduleProfile) { [string]$savedManifest.moduleProfile } else { "default" }
    if ($savedProfile -ne $ModuleProfile) {
        throw "The resumed build module profile must match its manifest. Expected '$savedProfile', got '$ModuleProfile'."
    }
    if ($savedManifest.route -ne $Route -or $savedManifest.variant -ne $Variant -or $savedManifest.exceptionMode -ne $ExceptionMode) {
        throw "The resumed build route, variant, and exception mode must match its manifest."
    }
} elseif ($Step -in @("All", "Managed")) {
    $OutputRoot = Join-Path $baseOutputRoot "run-$stage0Run"
} else {
    throw "Pass -ResumeBuild with an existing managed publish for -Step $Step."
}
if (-not $ProjectRoot) { $ProjectRoot = Join-Path $PSScriptRoot "project" }
$projectRoot = (Resolve-Path -LiteralPath $ProjectRoot).Path
if (-not (Test-Path -LiteralPath (Join-Path $projectRoot "project.godot"))) { throw "The selected Godot project root has no project.godot." }
$projectManagedDir = Join-Path $projectRoot "managed"
$usingDefaultProjectFallback = $false
if (-not (Test-Path -LiteralPath (Join-Path $projectManagedDir "MyCSharpNode.cs") -PathType Leaf) -and $projectRoot -eq (Join-Path $PSScriptRoot "project")) {
    $usingDefaultProjectFallback = $true
    $candidate = Join-Path $PSScriptRoot "managed/MyCSharpNode.cs"
} else {
    $candidate = Join-Path $projectManagedDir "MyCSharpNode.cs"
}
if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) { throw "Missing project business source: $candidate" }
if ($BusinessSource) {
    $BusinessSource = (Resolve-Path -LiteralPath $BusinessSource).Path
} else {
    $BusinessSource = $candidate
}
if ([IO.Path]::GetFileName($BusinessSource) -ne "MyCSharpNode.cs") { throw "Business source must be MyCSharpNode.cs: $BusinessSource" }
$sourceHash = (Get-FileHash -LiteralPath $BusinessSource -Algorithm SHA256).Hash
$scriptSourceFiles = if ($usingDefaultProjectFallback) {
    @("CollectibleNode.cs", "CommercialUiShowcaseNode.cs", "GameStateNode.cs", "HudPanelNode.cs", "MyCSharpNode.cs") | ForEach-Object {
        if ($_ -eq "MyCSharpNode.cs") { $BusinessSource } else { (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "managed/$_")).Path }
    }
} else {
    @(Get-ChildItem -LiteralPath $projectManagedDir -Filter "*.cs" -File | Sort-Object Name | ForEach-Object {
        if ($_.Name -eq "MyCSharpNode.cs") { $BusinessSource } else { $_.FullName }
    })
}
if ($scriptSourceFiles.Count -eq 0) { throw "No C# scripts found in project." }
$exportRoot = if ($usingDefaultProjectFallback) { $PSScriptRoot } else { $projectRoot }
$businessScripts = @($scriptSourceFiles | Sort-Object { [IO.Path]::GetFileName($_) } | ForEach-Object {
    @{
        resPath = "res://managed/" + [IO.Path]::GetFileName($_)
        path = $_
        sha256 = (Get-FileHash -LiteralPath $_ -Algorithm SHA256).Hash
    }
})
$outputPath = [IO.Path]::GetFullPath($OutputRoot)
New-Item -ItemType Directory -Force -Path $outputPath | Out-Null
if (-not $DotnetRoot) { $DotnetRoot = Join-Path $repoRoot (".tools\dotnet-" + $Route.Substring(3)) }
$DotnetRoot = (Resolve-Path $DotnetRoot).Path
$dotnet = Join-Path $DotnetRoot "dotnet.exe"
$runtimeRoot = Join-Path $DotnetRoot "packs\Microsoft.NETCore.App.Runtime.Mono.browser-wasm\$($config.Runtime)\runtimes\browser-wasm\native"
$buildPath = if ($IntermediateDirectory) {
    [IO.Path]::GetFullPath($IntermediateDirectory)
} elseif ($ResumeBuild -and $savedManifest.intermediateDirectory) {
    $savedManifest.intermediateDirectory
} elseif ($ResumeBuild) {
    Join-Path $outputPath "managed-build"
} else {
    Join-Path $repoRoot ".tools\s0\$stage0Run"
}
$managedPath = Join-Path $outputPath "managed"
$generatedPath = Join-Path $outputPath "generated"
$manifestPath = Join-Path $outputPath "build-manifest.json"
$modulePath = Join-Path $PSScriptRoot "godotcsx_web_static"
$python = (Get-Command python).Source
$node = (Get-Command node).Source
$pythonVersion = & $python -c "import sys; print(f'Python{sys.version_info.major}{sys.version_info.minor}')"
$pythonSitePackages = @(
    (Join-Path (Split-Path $python) "Lib\site-packages"),
    (Join-Path $env:APPDATA "Python\$pythonVersion\site-packages")
) | Where-Object { Test-Path -LiteralPath $_ }
$pythonPath = $pythonSitePackages -join [IO.Path]::PathSeparator

function Invoke-Logged([string]$Executable, [string[]]$Arguments, [string]$Log, [int]$ExpectedExitCode = 0) {
    $oldPreference = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & $Executable @Arguments 2>&1 | Tee-Object -FilePath (Join-Path $outputPath $Log)
        $exitCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $oldPreference
    }
    if ($exitCode -ne $ExpectedExitCode) { throw "$Executable returned exit code $exitCode, expected $ExpectedExitCode. See $Log" }
}

# The packer enumerates all managed assemblies. Pin the file set as well as
# the bytes, including the native export table that controls the field IDs.
function Get-Stage0InputHashes {
    $sceneFiles = @(
        Get-ChildItem -LiteralPath $projectRoot -Filter "*.tscn" -File | Select-Object -ExpandProperty FullName
        if (Test-Path -LiteralPath (Join-Path $projectRoot "scenes") -PathType Container) {
            Get-ChildItem -LiteralPath (Join-Path $projectRoot "scenes") -Filter "*.tscn" -Recurse -File | Select-Object -ExpandProperty FullName
        }
    )
    $files = @(
        $BusinessSource
        foreach ($scriptEntry in $businessScripts) { $scriptEntry.path }
        foreach ($name in @("project.godot", "main.gd", "global_script_class_cache.cfg")) {
            Join-Path $projectRoot $name
        }
        if (Test-Path -LiteralPath (Join-Path $projectRoot "data") -PathType Container) {
            Get-ChildItem -LiteralPath (Join-Path $projectRoot "data") -Filter "*.json" -File | Select-Object -ExpandProperty FullName
        }
        if ($ModuleProfile -eq "slim-2d-v2") {
            Join-Path $PSScriptRoot "profiles\slim-2d-v2.gdbuild"
        }
        foreach ($sceneFile in $sceneFiles) { $sceneFile }
        if ($Variant -ne "aot-strip") { Join-Path $outputPath "hot-reload-build/GodotCSX.Stage0.HotReload.dll" }
        Get-ChildItem -LiteralPath $managedPath -File | Select-Object -ExpandProperty FullName
        Get-ChildItem -LiteralPath $generatedPath -File | Where-Object { $_.Extension -in ".h", ".cs", ".c", ".json" } | Select-Object -ExpandProperty FullName
        Get-ChildItem -LiteralPath $modulePath -File | Where-Object { $_.Extension -in ".cpp", ".h" -or $_.Name -eq "SCsub" } | Select-Object -ExpandProperty FullName
        if ($Variant -ne "interpreter") {
            $objectList = Join-Path $outputPath "mono-aot-objects.txt"
            $objectList
            Get-Content -LiteralPath $objectList
        }
    )
    foreach ($file in ($files | Sort-Object -Unique)) {
        @{ path = $file; sha256 = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash }
    }
}

function Assert-Stage0Inputs($Manifest) {
    $expected = @{}
    foreach ($entry in $Manifest.inputHashes) { $expected[$entry.path] = $entry.sha256 }
    $actual = @(Get-Stage0InputHashes)
    foreach ($entry in $actual) {
        if ($expected[$entry.path] -ne $entry.sha256) { throw "Build input changed or missing from manifest: $($entry.path)" }
    }
    if ($expected.Count -ne $actual.Count) { throw "Build input set changed. Rebuild managed inputs." }
}

if ($ResumeBuild) { Assert-Stage0Inputs $savedManifest }

if ($Step -in @("All", "Managed", "Template") -and -not $ResumeBuild) {
    New-Item -ItemType Directory -Force -Path $generatedPath, $managedPath | Out-Null
    if (-not $GodotEditor) { $GodotEditor = $env:GODOT_EDITOR }
    if (-not $ExtensionApi) {
        if (-not $GodotEditor) { throw "Pass -GodotEditor or -ExtensionApi from the official Godot 4.6.2 editor." }
        Push-Location $generatedPath
        try { Invoke-Logged $GodotEditor @("--headless", "--dump-extension-api") "api-dump.log" }
        finally { Pop-Location }
        $ExtensionApi = Join-Path $generatedPath "extension_api.json"
    }
    Invoke-Logged $node @((Join-Path $repoRoot "stage0\tools\generate-godot-api-table.cjs"), "--api", $ExtensionApi, "--output", (Join-Path $generatedPath "godotcsx_api_bindings.h")) "godot-api-bindings.log"
    Invoke-Logged $node @((Join-Path $repoRoot "stage0\tools\generate-csharp-api-stubs.cjs"), "--api", $ExtensionApi, "--output", (Join-Path $generatedPath "GodotApi.g.cs")) "godot-csharp-stubs.log"
    Copy-Item -LiteralPath (Join-Path $generatedPath "GodotApi.g.cs") -Destination (Join-Path $outputPath "managed\GodotApi.g.cs") -Force
    $exportGenArgs = @("run", "--project", (Join-Path $PSScriptRoot "editor/addons/godotcsx/export-generator/ExportGenerator.csproj"), "-p:BaseIntermediateOutputPath=$generatedPath\generator-obj\", "--", "--root", $exportRoot, "--output", $generatedPath) + @($businessScripts | ForEach-Object { $_.path })
    Invoke-Logged $dotnet $exportGenArgs "script-exports.log"
    Copy-Item -LiteralPath (Join-Path $generatedPath "ScriptExports.g.cs") -Destination (Join-Path $managedPath "ScriptExports.g.cs") -Force
    foreach ($scriptEntry in $businessScripts) {
        Copy-Item -LiteralPath $scriptEntry.path -Destination (Join-Path $managedPath ([IO.Path]::GetFileName($scriptEntry.path))) -Force
    }
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "managed\Program.cs") -Destination $managedPath -Force
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "managed\ScriptInstance.cs") -Destination $managedPath -Force
    Copy-Item -LiteralPath (Join-Path $repoRoot "sdk\GodotCSX.Runtime\PlatformServices.cs") -Destination $managedPath -Force
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "managed\HotReloadBridge.cs") -Destination $managedPath -Force
    if ($Variant -eq "aot-strip") { Remove-Item -LiteralPath (Join-Path $managedPath "HotReloadBridge.cs") -Force }
}

if ($Step -in @("All", "Managed") -and -not $ResumeBuild) {
    New-Item -ItemType Directory -Force -Path $buildPath, $managedPath, $generatedPath | Out-Null
    $env:DOTNET_ROOT = $DotnetRoot
    $env:DOTNET_ROOT_x64 = $DotnetRoot
    $env:DOTNET_MULTILEVEL_LOOKUP = "0"
    $manifestRoot = Join-Path (Join-Path $DotnetRoot "sdk-manifests") $config.FeatureBand
    if (-not (Test-Path -LiteralPath $manifestRoot)) { throw "The private SDK workload manifest root is missing: $manifestRoot" }
    $env:DOTNETSDK_WORKLOAD_MANIFEST_ROOTS = "$manifestRoot;"
    $env:DOTNET_CLI_HOME = Join-Path $repoRoot ".tools\dotnet-home-$Route"
    $env:DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE = "true"
    $env:DOTNET_CLI_TELEMETRY_OPTOUT = "1"
    $env:DOTNET_SKIP_FIRST_TIME_EXPERIENCE = "1"
    $env:NUGET_PACKAGES = Join-Path $repoRoot ".tools\nuget-$Route"
    $env:PATH = "$DotnetRoot;$env:PATH"
    $env:BaseIntermediateOutputPath = $buildPath + "\"
    $env:MSBuildProjectExtensionsPath = $env:BaseIntermediateOutputPath

    $hotReloadOutput = Join-Path $outputPath "hot-reload-build"
    $hotReloadIntermediate = Join-Path $buildPath "hot-reload\"
    $hotReloadArgs = @(
        "build", (Join-Path $PSScriptRoot "hot-reload\GodotCSX.Stage0.HotReload.csproj"),
        "--configuration", "Release", "--output", $hotReloadOutput,
        "-p:Stage0TargetFramework=$($config.Tfm)",
        "-p:Stage0RuntimeFrameworkVersion=$($config.Runtime)",
        "-p:BaseIntermediateOutputPath=$hotReloadIntermediate",
        "-p:MSBuildProjectExtensionsPath=$hotReloadIntermediate"
    )
    Invoke-Logged $dotnet $hotReloadArgs "hot-reload-build.log"
    $hotReloadDll = Join-Path $hotReloadOutput "GodotCSX.Stage0.HotReload.dll"
    if (-not (Test-Path -LiteralPath $hotReloadDll)) { throw "The in-memory hot-reload assembly was not built." }

    $copiedBusinessSources = @($businessScripts | ForEach-Object { Join-Path $managedPath ([IO.Path]::GetFileName($_.path)) })
    $env:Stage0CaptureDirectory = $outputPath
    $publishArgs = @(
        "publish", (Join-Path $PSScriptRoot "managed\GodotCSX.Stage0.Managed.csproj"),
        "--configuration", "Release", "--runtime", "browser-wasm",
        "--output", (Join-Path $outputPath "official-publish"),
        "-p:Stage0TargetFramework=$($config.Tfm)",
        "-p:Stage0GeneratedScriptExports=$(Join-Path $managedPath 'ScriptExports.g.cs')",
        "-p:Stage0BusinessSources=$($copiedBusinessSources -join '%3B')",
        "-p:Stage0ProgramSource=$(Join-Path $managedPath 'Program.cs')",
        "-p:Stage0ScriptInstanceSource=$(Join-Path $managedPath 'ScriptInstance.cs')",
        "-p:Stage0PlatformServicesSource=$(Join-Path $managedPath 'PlatformServices.cs')",
        "-p:Stage0GodotApiSource=$(Join-Path $managedPath 'GodotApi.g.cs')",
        "-p:Stage0RuntimeFrameworkVersion=$($config.Runtime)",
        "-p:BaseIntermediateOutputPath=$buildPath\",
        "-p:MSBuildProjectExtensionsPath=$buildPath\",
        "-p:PublishTrimmed=true", "-p:WasmBuildNative=true",
        "-p:WasmEnableExceptionHandling=$($ExceptionMode -eq 'wasm' ? 'true' : 'false')", "-p:InvariantGlobalization=true",
        "-p:WasmEnableThreads=false"
    )
    if ($Variant -ne "aot-strip") { $publishArgs += "-p:Stage0HotReloadBridgeSource=$(Join-Path $managedPath 'HotReloadBridge.cs')" }
    if ($Variant -ne "interpreter") {
        $publishArgs += "-p:RunAOTCompilation=true"
        $publishArgs += "-p:WasmStripILAfterAOT=$($Variant -eq 'aot-strip' ? 'true' : 'false')"
        $publishArgs += "-p:AOTMode=LLVMOnlyInterp"
    }
    if ($Variant -eq "aot-strip") { $publishArgs += "-p:Stage0AotStrip=true" }
    if ($ModuleProfile -eq "slim-2d-v2") {
        $publishArgs += "-p:Stage0MinimalTrimming=true"
        $publishArgs += "-p:InvariantTimezone=true"
    }
    if ($SkipRestore -and (Test-Path -LiteralPath (Join-Path $buildPath "project.assets.json"))) { $publishArgs += "--no-restore" }
    @{ executable = $dotnet; arguments = $publishArgs } | ConvertTo-Json -Depth 4 |
        Set-Content -LiteralPath (Join-Path $outputPath "managed-command.json") -Encoding UTF8
    Invoke-Logged $dotnet $publishArgs "managed-publish.log"
    Copy-Item -LiteralPath (Join-Path $generatedPath "script-exports.json") -Destination $managedPath -Force
    if ($LASTEXITCODE -ne 0) { throw "The official managed publish failed. Stale outputs will not be packaged." }
    if ($Variant -ne "interpreter") {
        $driverGenOutput = Join-Path $buildPath "Release\$($config.Tfm)\wasm\for-publish\driver-gen.c"
        if (-not (Test-Path -LiteralPath $driverGenOutput)) { throw "The current AOT publish did not produce driver-gen.c." }
        $aotSymbols = @(Select-String -LiteralPath $driverGenOutput -Pattern '^extern void \*mono_aot_module_([A-Za-z0-9_]+)_info;' | ForEach-Object { $_.Matches[0].Groups[1].Value } | Sort-Object -Unique)
        if ($aotSymbols.Count -lt 2) { throw "The current AOT publish returned an empty module table." }
        $aotObjectDirectory = Join-Path $buildPath "Release\$($config.Tfm)\wasm\for-publish"
        $aotObjectCandidates = @(Get-ChildItem -LiteralPath $aotObjectDirectory -Filter "*.dll.o" -File)
        $objectSymbols = @($aotObjectCandidates | ForEach-Object { $_.BaseName -replace '\.dll$', '' -replace '[^A-Za-z0-9]', '_' } | Sort-Object -Unique)
        $missingObjects = @($aotSymbols | Where-Object { $_ -notin $objectSymbols })
        $unregisteredObjects = @($objectSymbols | Where-Object { $_ -notin $aotSymbols })
        if ($missingObjects -or $unregisteredObjects) {
            throw "Official AOT objects do not exactly match driver-gen.c. Missing: $($missingObjects -join ', '). Unregistered: $($unregisteredObjects -join ', ')."
        }
        $aotSpecificObjects = @($aotObjectCandidates)
        $aotSpecificObjects.FullName | Set-Content -LiteralPath (Join-Path $outputPath "mono-aot-objects.txt") -Encoding UTF8
        $driverGenSource = (Get-Content -LiteralPath $driverGenOutput -Raw).Replace('#include <mono/jit/jit.h>"', '#include <mono/jit/jit.h>')
        if ($driverGenSource -notmatch '^#include <mono/jit/jit.h>\r?\n') { throw "The official AOT module table has an unexpected include directive." }
        $driverGenSource = "extern void godotcsx_aot_module_registered (const char *name);`n" +
            [regex]::Replace($driverGenSource, '^[ \t]*mono_aot_register_module \((mono_aot_module_[A-Za-z0-9_]+_info)\);', {
                param($match)
                $name = $match.Groups[1].Value
                '    mono_aot_register_module (' + $name + ');' + "`n" + '    godotcsx_aot_module_registered (' + [char]34 + $name + [char]34 + ');'
            }, [Text.RegularExpressions.RegexOptions]::Multiline)
    }
    $linkedPath = Join-Path $buildPath "Release\$($config.Tfm)\linked"
    $gluePath = Join-Path $buildPath "Release\$($config.Tfm)\wasm\for-publish"
    if (-not (Test-Path -LiteralPath (Join-Path $linkedPath "System.Private.CoreLib.dll"))) {
        throw "The official publish did not produce a linked CoreLib."
    }
    Get-ChildItem -LiteralPath $managedPath -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '\.dll$|\.runtimeconfig\.json$' } | Remove-Item -Force
    $assemblyList = Join-Path $outputPath "managed-assemblies.txt"
    if (-not (Test-Path -LiteralPath $assemblyList)) { throw "The official publish input manifest is missing." }
    $assemblyPaths = @(Get-Content -LiteralPath $assemblyList | Where-Object { $_.Trim() })
    if (-not $assemblyPaths) { throw "The official publish input manifest is empty." }
    foreach ($assembly in $assemblyPaths) {
        if (-not (Test-Path -LiteralPath $assembly)) { throw "Official publish assembly missing: $assembly" }
        Copy-Item -LiteralPath $assembly -Destination $managedPath -Force
    }
    $runtimeConfig = Join-Path $outputPath "official-publish\GodotCSX.Stage0.Managed.runtimeconfig.json"
    if (-not (Test-Path -LiteralPath $runtimeConfig)) { throw "The official publish did not produce the runtime configuration." }
    Copy-Item -LiteralPath $runtimeConfig -Destination $managedPath -Force
    foreach ($entryName in @("Initialize", "CreatePlayer", "ProcessPlayer", "OnTimerTimeout", "RunHotReload", "RunEhBenchmark", "CreateScriptInstance", "SetScriptProperty", "GetScriptProperty", "NotifyScriptInstance", "FreeScriptInstance", "CallScriptInstance")) {
        if (-not (Select-String -LiteralPath (Join-Path $gluePath "pinvoke-table.h") -SimpleMatch "Stage0Exports_$entryName" -Quiet)) {
            throw "The official publish did not generate the native-to-managed entry $entryName."
        }
    }
    foreach ($name in @("icall-table.h", "pinvoke-table.h", "wasm_m2n_invoke.g.h", "runtime-icall-table.h", "emcc-compile.rsp", "emcc-link.rsp")) {
        Copy-Item -LiteralPath (Join-Path $gluePath $name) -Destination (Join-Path $generatedPath $name) -Force
    }
    if ($Variant -ne "interpreter") {
        $driverGen = Join-Path $buildPath "Release\$($config.Tfm)\wasm\for-publish\driver-gen.c"
        if (-not (Test-Path -LiteralPath $driverGen)) { throw "The official AOT module table is missing." }
        $outputDriverGen = Join-Path $generatedPath "driver-gen.c"
        [IO.File]::WriteAllText($outputDriverGen, $driverGenSource)
        $env:GODOTCSX_MONO_AOT_OBJECTS_FILE = Join-Path $outputPath "mono-aot-objects.txt"
        $env:GODOTCSX_MONO_AOT_DRIVER = Join-Path $generatedPath "driver-gen.c"
        $env:GODOTCSX_MONO_AOT_ENABLED = "1"
        if ($Variant -eq "aot-strip") {
            $tokensPath = Join-Path $buildPath "Release\$($config.Tfm)\wasm\for-publish\tokens"
            if (-not (Test-Path -LiteralPath $tokensPath -PathType Container)) { throw "Missing official AOT trim token directory: $tokensPath" }
            $tokenArchive = Join-Path $outputPath "generated\aot-trim-tokens"
            Copy-Item -LiteralPath $tokensPath -Destination $tokenArchive -Recurse -Force
            $tokenRecords = @(Get-ChildItem -LiteralPath $tokenArchive -File | Sort-Object Name | ForEach-Object { @{ path = $_.Name; sha256 = (Get-FileHash $_.FullName).Hash; bytes = $_.Length } })
            $tokenRecords | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $outputPath "aot-trim-tokens.json") -Encoding utf8
        }
    } else {
        Remove-Item Env:GODOTCSX_MONO_AOT_OBJECTS_FILE -ErrorAction SilentlyContinue
        Remove-Item Env:GODOTCSX_MONO_AOT_ENABLED -ErrorAction SilentlyContinue
        Remove-Item Env:GODOTCSX_MONO_AOT_DRIVER -ErrorAction SilentlyContinue
    }
    $aotModules = @()
    if ($Variant -ne "interpreter") {
        $aotModules = @(Select-String -LiteralPath (Join-Path $generatedPath "driver-gen.c") -Pattern 'mono_aot_module_[A-Za-z0-9_]+_info' | ForEach-Object { $_.Matches.Value } | Sort-Object -Unique)
    }
    $sourceInputFiles = @((Get-ChildItem -LiteralPath $PSScriptRoot -Recurse -File) + (Get-ChildItem -LiteralPath (Join-Path $repoRoot "stage0\tools") -File))
    if ($MiniGameHost) {
        # The mini-game package and Worker smoke harness are part of the build
        # contract. Track every source file so -Resume cannot reuse a package
        # produced by an older packager or host script.
        $sourceInputFiles += Get-ChildItem -LiteralPath (Join-Path $repoRoot "stage0\minigame") -Recurse -File
    }
    $sourceInputs = @($sourceInputFiles |
        Where-Object { $_.FullName -notmatch '[\\/](bin|obj|\.tools|\.generated-checks|__pycache__|\.godot)[\\/]' } |
        Sort-Object FullName -Unique | ForEach-Object {
            @{ path = [IO.Path]::GetRelativePath($repoRoot, $_.FullName); sha256 = (Get-FileHash -LiteralPath $_.FullName).Hash }
        })
    $manifest = [ordered]@{
        createdAt = [DateTime]::UtcNow.ToString("o")
        sourceInputs = $sourceInputs
        intermediateDirectory = $buildPath
        outputRoot = $outputPath
        route = $Route
        variant = $Variant
        moduleProfile = $ModuleProfile
        hotReloadIncluded = ($Variant -ne "aot-strip")
        miniGameHost = [bool]$MiniGameHost
        projectRoot = $projectRoot
        businessSource = $BusinessSource
        businessSourceSha256 = $sourceHash
        businessScripts = $businessScripts
        editorScene = (Join-Path $projectRoot "editor_scene.tscn")
        editorSceneSha256 = (Get-FileHash -LiteralPath (Join-Path $projectRoot "editor_scene.tscn") -Algorithm SHA256).Hash
        generatedScriptExports = (Join-Path $managedPath "ScriptExports.g.cs")
        generatedMetadata = (Join-Path $generatedPath "script-exports.json")
        inputHashes = @(Get-Stage0InputHashes)
        exceptionMode = $ExceptionMode
        targetFramework = $config.Tfm
        runtimeFrameworkVersion = $config.Runtime
        emscriptenVersion = $config.Emscripten
        godotCommit = $officialCommit
        sdkRoot = $DotnetRoot
        compilerPath = $EmscriptenRoot
        emCachePath = $env:EM_CACHE
        mainAssembly = "GodotCSX.Stage0.Managed"
        aotModules = $aotModules
        coreLibSha256 = (Get-FileHash -LiteralPath (Join-Path $managedPath "System.Private.CoreLib.dll")).Hash
        icallSha256 = (Get-FileHash -LiteralPath (Join-Path $generatedPath "icall-table.h")).Hash
    }
    $manifest | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $manifestPath -Encoding UTF8
}

Invoke-Logged $node @((Join-Path $repoRoot "stage0\tools\check-icall-table.cjs"), (Join-Path $generatedPath "icall-table.h"), (Join-Path $managedPath "System.Private.CoreLib.dll")) "icall-check.log"
if ($Step -in @("Managed", "Check")) { return }

if ($ResumeBuild) {
    $savedTemplatePath = Join-Path $outputPath "template-command.json"
    $savedTemplate = if (Test-Path -LiteralPath $savedTemplatePath) {
        Get-Content -LiteralPath $savedTemplatePath -Raw | ConvertFrom-Json
    } elseif ($Step -in @("All", "Template")) {
        $null
    } else { throw "The build manifest has no recorded template command. Rerun Step All or Template before packaging." }
    if (-not $IntermediateDirectory -and $savedManifest.intermediateDirectory) { $buildPath = [IO.Path]::GetFullPath($savedManifest.intermediateDirectory) }
    if (-not $GodotRoot -and $savedTemplate.godotRoot) { $GodotRoot = $savedTemplate.godotRoot }
    if (-not $EmscriptenRoot -and $savedTemplate.emscriptenRoot) { $EmscriptenRoot = $savedTemplate.emscriptenRoot }
    if ($savedTemplate.emCache) { $env:EM_CACHE = $savedTemplate.emCache }
    if ($savedTemplate.emConfig) { $env:EM_CONFIG = $savedTemplate.emConfig }
    if ($savedTemplate.aotDriver) { $env:GODOTCSX_MONO_AOT_DRIVER = $savedTemplate.aotDriver }
    if ($savedTemplate.aotObjects) { $env:GODOTCSX_MONO_AOT_OBJECTS_FILE = $savedTemplate.aotObjects }
    if ($savedTemplate.aotDriver) { $env:GODOTCSX_MONO_AOT_ENABLED = "1" }
}
if (-not $GodotRoot) { $GodotRoot = Join-Path $repoRoot ".tools\godot-$Route" }
$GodotRoot = [IO.Path]::GetFullPath($GodotRoot)
$patch = Join-Path $PSScriptRoot "patches\godot-4.6.2-web.patch"
if ($Step -in @("All", "Template")) {
    if (-not (Test-Path -LiteralPath (Join-Path $GodotRoot "SConstruct"))) {
        & git init --initial-branch=main $GodotRoot
        if ($LASTEXITCODE -ne 0) { throw "Godot git init failed" }
        & git -C $GodotRoot fetch --depth 1 --no-tags $GodotRemote $officialCommit
        if ($LASTEXITCODE -ne 0) { throw "Official Godot fetch failed" }
        & git -C $GodotRoot checkout --detach FETCH_HEAD
        if ($LASTEXITCODE -ne 0) { throw "Official Godot checkout failed" }
    }
    $head = & git -C $GodotRoot rev-parse HEAD
    if ($LASTEXITCODE -ne 0 -or $head -ne $officialCommit) { throw "Godot must be a checkout of $officialCommit" }
    $currentDiff = & git -C $GodotRoot diff --no-ext-diff --binary
    if ($LASTEXITCODE -ne 0) { throw "Could not inspect Godot source changes" }
    if (-not $currentDiff) {
        & git -C $GodotRoot apply $patch
        if ($LASTEXITCODE -ne 0) { throw "Could not apply the three allowed Godot patches" }
        $currentDiff = & git -C $GodotRoot diff --no-ext-diff --binary
    }
    $normalizedDiff = $currentDiff -replace "^index [0-9a-f]+\.\.[0-9a-f]+.*$", "index NORMALIZED"
    $normalizedPatch = (Get-Content -LiteralPath $patch) -replace "^index [0-9a-f]+\.\.[0-9a-f]+.*$", "index NORMALIZED"
    $normalizedPatch = $normalizedPatch -replace "^\\ No newline at end of file$", ""
    if (($normalizedDiff -join "`n") -ne ($normalizedPatch -join "`n")) {
        throw "Godot contains changes beyond the three allowed patches or differs from the approved patch."
    }
    $currentDiff | Set-Content -LiteralPath (Join-Path $outputPath "godot-source.diff") -Encoding UTF8

    if (-not $EmscriptenRoot) {
        if ($Route -eq "net10") {
            $EmscriptenRoot = Join-Path $repoRoot ".tools\emsdk\upstream\emscripten"
        } else {
            $EmscriptenRoot = Join-Path $DotnetRoot "packs\Microsoft.NET.Runtime.Emscripten.6.0.2.Sdk.win-x64\$($config.Runtime)\tools\emscripten"
        }
    }
    $EmscriptenRoot = (Resolve-Path $EmscriptenRoot).Path
    $emTools = if ($Route -eq "net10") { Join-Path $repoRoot ".tools\emsdk\upstream" } else { Split-Path $EmscriptenRoot }
    $llvmRoot = Join-Path $emTools "bin"
    $binaryenRoot = $emTools
    $env:EM_CACHE = Join-Path $repoRoot $(if ($Route -eq "net10") { ".tools\emcache-4.0.23" } else { ".tools\emcache-6.0.3" })
    New-Item -ItemType Directory -Force -Path $env:EM_CACHE | Out-Null
    $env:EM_CACHE = [IO.Path]::GetFullPath($env:EM_CACHE)

    $env:DOTNET_EMSCRIPTEN_LLVM_ROOT = $llvmRoot
    $env:DOTNET_EMSCRIPTEN_NODE_JS = $node
    $env:DOTNET_EMSCRIPTEN_BINARYEN_ROOT = $binaryenRoot
    $env:EMSCRIPTEN_CACHE = $env:EM_CACHE
    $env:DOTNET_EMSCRIPTEN_CACHE = $env:EM_CACHE
    $env:EMSDK_PY = $python
    $env:EM_CONFIG = Join-Path $outputPath "emscripten-config.py"
    @(
        "LLVM_ROOT = r'$($llvmRoot.Replace('\', '/'))'",
        "BINARYEN_ROOT = r'$($binaryenRoot.Replace('\', '/'))'",
        "EMSCRIPTEN_ROOT = r'$($EmscriptenRoot.Replace('\', '/'))'",
        "NODE_JS = r'$($node.Replace('\', '/'))'",
        "FROZEN_CACHE = False"
    ) | Set-Content -LiteralPath $env:EM_CONFIG -Encoding UTF8
    Remove-Item Env:EM_FROZEN_CACHE -ErrorAction SilentlyContinue
    $emscriptenShim = Join-Path $repoRoot ".tools\emsdk-shims\$($config.Emscripten)"
    $shimBin = Join-Path $emscriptenShim "bin"
    $shimCache = Join-Path $emscriptenShim "cache"
    New-Item -ItemType Directory -Force -Path $shimBin | Out-Null
    if (-not (Test-Path -LiteralPath $shimCache)) {
        New-Item -ItemType Junction -Path $shimCache -Target $env:EM_CACHE | Out-Null
    } elseif ((Get-Item -LiteralPath $shimCache).Target -ne $env:EM_CACHE) {
        throw "The Emscripten shim cache points at a different version."
    }
    $emccLauncher = Join-Path $EmscriptenRoot "emcc.bat"
    $emxxLauncher = Join-Path $EmscriptenRoot "em++.bat"
    "@call `"$emccLauncher`" %*
@exit /b %errorlevel%
" | Set-Content -LiteralPath (Join-Path $shimBin "emcc.bat") -Encoding ASCII
    "@call `"$emxxLauncher`" %*
@exit /b %errorlevel%
" | Set-Content -LiteralPath (Join-Path $shimBin "em++.bat") -Encoding ASCII
    $environmentCleanPath = ($env:PATH -split [IO.Path]::PathSeparator) | Where-Object { $_ -notmatch '[\\/]emsdk-shims[\\/]'  }
    $env:PATH = "$shimBin;$EmscriptenRoot;$llvmRoot;" + ($environmentCleanPath -join [IO.Path]::PathSeparator)
    Invoke-Logged (Join-Path $EmscriptenRoot "emcc.bat") @("--version") "emcc-version.log"

    $archivesFile = Join-Path $outputPath "mono-archives.txt"
    if ($ModuleProfile -eq "slim-2d-v2") {
        $monoSelectionReport = Join-Path $outputPath "mono-archives-selection.json"
        Invoke-Logged $node @(
            (Join-Path $repoRoot "stage0\tools\select-mono-archives.cjs"),
            "--emcc-link-rsp", (Join-Path $generatedPath "emcc-link.rsp"),
            "--emcc-compile-rsp", (Join-Path $generatedPath "emcc-compile.rsp"),
            "--runtime-root", $runtimeRoot,
            "--exception-mode", $ExceptionMode,
            "--output", $archivesFile,
            "--report", $monoSelectionReport
        ) "mono-archives-selection.log"
        $selObj = Get-Content -LiteralPath $monoSelectionReport -Raw | ConvertFrom-Json
        if ($selObj.invariantTimezoneDefine) {
            $env:GODOTCSX_INVARIANT_TIMEZONE = "1"
        } else {
            Remove-Item Env:GODOTCSX_INVARIANT_TIMEZONE -ErrorAction SilentlyContinue
        }
    } else {
        Remove-Item Env:GODOTCSX_INVARIANT_TIMEZONE -ErrorAction SilentlyContinue
        $exceptionArchiveName = if ($ExceptionMode -eq "wasm") { "libmono-wasm-eh-wasm.a" } else { "libmono-wasm-eh-js.a" }
        $archives = @(Get-ChildItem -LiteralPath $runtimeRoot -Filter "*.a" -File |
            Where-Object { $_.Name -notin @("libmono-wasm-simd.a", "libmono-wasm-eh-wasm.a", "libmono-wasm-eh-js.a") })

        $selectedExceptionArchive = Join-Path $runtimeRoot $exceptionArchiveName
        if (-not (Test-Path -LiteralPath $selectedExceptionArchive)) { throw "Required Mono exception archive is missing: $exceptionArchiveName" }
        $archives += Get-Item -LiteralPath $selectedExceptionArchive
        $archives.FullName | Set-Content -LiteralPath $archivesFile -Encoding UTF8
    }
    $aotObjectsFile = Join-Path $outputPath "mono-aot-objects.txt"
    if ($Variant -ne "interpreter" -and -not (Test-Path -LiteralPath $aotObjectsFile)) {
        throw "The current official AOT object list is missing."
    }
    $env:GODOTCSX_MONO_RUNTIME_ROOT = $runtimeRoot
    $env:GODOTCSX_MONO_GENERATED_ROOT = $generatedPath
    $env:GODOTCSX_MONO_ARCHIVES_FILE = $archivesFile
    $env:GODOTCSX_MONO_RESPONSE_DIR = $outputPath
    $env:GODOTCSX_EXCEPTION_MODE = $ExceptionMode
    $env:GODOTCSX_EMSCRIPTEN_VERSION = $config.Emscripten
    $importsPath = Join-Path $outputPath "godotcsx-mono-imports.js"
    $env:GODOTCSX_GENERATED_IMPORTS_JS = $importsPath
    $env:GODOTCSX_MONO_IMPORTS_JS = $importsPath
    $importArguments = @((Join-Path $repoRoot "stage0\tools\generate-mono-imports.cjs"), "--sdk-imports", (Join-Path $runtimeRoot "src\es6\dotnet.es6.lib.js"), "--output", $importsPath)
    if ($MiniGameHost) {
        $env:GODOTCSX_MINIGAME_HOST_JS = Join-Path $repoRoot "stage0\minigame\library_stage0.js"
        $importArguments += "--mini-game-host"
    } else {
        Remove-Item Env:GODOTCSX_MINIGAME_HOST_JS -ErrorAction SilentlyContinue
    }
    Invoke-Logged $node $importArguments "mono-imports.log"

    if ($Variant -ne "interpreter") {
        $env:GODOTCSX_MONO_AOT_ENABLED = "1"
        $env:GODOTCSX_MONO_AOT_OBJECTS_FILE = Join-Path $outputPath "mono-aot-objects.txt"
        $env:GODOTCSX_MONO_AOT_DRIVER = Join-Path $generatedPath "driver-gen.c"
        if ($Variant -eq "aot-strip") { $env:GODOTCSX_AOT_STRIP = "1" } else { Remove-Item Env:GODOTCSX_AOT_STRIP -ErrorAction SilentlyContinue }
    } else {
        Remove-Item Env:GODOTCSX_AOT_STRIP -ErrorAction SilentlyContinue
        Remove-Item Env:GODOTCSX_MONO_AOT_ENABLED -ErrorAction SilentlyContinue
        Remove-Item Env:GODOTCSX_MONO_AOT_OBJECTS_FILE -ErrorAction SilentlyContinue
        Remove-Item Env:GODOTCSX_MONO_AOT_DRIVER -ErrorAction SilentlyContinue
    }

    $env:PYTHONPATH = $pythonPath
    $optimizeLevel = if ($ModuleProfile -eq "slim-2d-v2") { "size_extra" } else { "size" }
    $sconsArgs = @(
        "-m", "SCons", "-C", $GodotRoot, "-j$Jobs",
        "platform=web", "arch=wasm32", "target=template_release",
        "threads=no", "optimize=$optimizeLevel", "production=yes", "disable_3d=yes",
        "custom_modules=$modulePath", "module_godotcsx_web_static_enabled=yes",
        "module_gdscript_enabled=no", "module_webrtc_enabled=no"
    )
    if ($ModuleProfile -eq "slim-2d" -or $ModuleProfile -eq "slim-2d-v2") {
        $sconsArgs += @(
            "disable_navigation_2d=yes",
            "module_text_server_adv_enabled=no",
            "module_text_server_fb_enabled=yes",
            "module_mbedtls_enabled=no",
            "module_enet_enabled=no",
            "module_multiplayer_enabled=no",
            "module_upnp_enabled=no",
            "module_jsonrpc_enabled=no",
            "module_regex_enabled=no",
            "module_webxr_enabled=no",
            "module_mobile_vr_enabled=no",
            "module_openxr_enabled=no",
            "module_camera_enabled=no",
            "module_navigation_2d_enabled=no",
            "module_navigation_3d_enabled=no",
            "module_theora_enabled=no",
            "module_vorbis_enabled=no",
            "module_ogg_enabled=no",
            "module_interactive_music_enabled=no",
            "module_noise_enabled=no",
            "module_basis_universal_enabled=no",
            "module_tinyexr_enabled=no",
            "module_hdr_enabled=no",
            "module_dds_enabled=no",
            "module_ktx_enabled=no",
            "module_tga_enabled=no",
            "module_bmp_enabled=no",
            "module_astcenc_enabled=no",
            "module_etcpak_enabled=no",
            "module_bcdec_enabled=no"
        )
    }
    if ($ModuleProfile -eq "slim-2d-v2") {
        $buildProfilePath = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "profiles\slim-2d-v2.gdbuild")).Path.Replace('\', '/')
        $verifyApiPath = if ($ExtensionApi -and (Test-Path -LiteralPath $ExtensionApi)) { $ExtensionApi } else { Join-Path $PSScriptRoot "project\extension_api.json" }
        Invoke-Logged $node @(
            (Join-Path $repoRoot "stage0\tools\generate-godot-build-profile.cjs"),
            "--verify-profile", $buildProfilePath,
            "--api", $verifyApiPath,
            "--project-root", $projectRoot
        ) "build-profile-verify.log"
        $sconsArgs += @(
            "disable_physics_2d=yes",
            "disable_advanced_gui=yes",
            "deprecated=no",
            "minizip=no",
            "module_godot_physics_2d_enabled=no",
            "module_jpg_enabled=no",
            "module_webp_enabled=no",
            "module_svg_enabled=no",
            "module_mp3_enabled=no",
            "module_msdfgen_enabled=no",
            "module_websocket_enabled=no",
            "module_zip_enabled=no",
            "build_profile=$buildProfilePath"
        )
    }
    $exceptionDisabled = if ($ExceptionMode -eq "wasm") { "no" } else { "yes" }
    $sconsArgs += "disable_exceptions=$exceptionDisabled"
    if ($ExceptionMode -eq "wasm") {
        $sconsArgs += "lto=none"
    }
    @{ executable = $python; arguments = $sconsArgs; moduleProfile = $ModuleProfile; intermediateDirectory = $buildPath; godotRoot = $GodotRoot; emscriptenRoot = $EmscriptenRoot; emCache = $env:EM_CACHE; emConfig = $env:EM_CONFIG; runtimeRoot = $runtimeRoot; generatedRoot = $generatedPath; imports = $importsPath; archives = $archivesFile; aotObjects = $aotObjectsFile; aotDriver = $env:GODOTCSX_MONO_AOT_DRIVER } |
        ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $outputPath "template-command.json") -Encoding UTF8
    Invoke-Logged $python $sconsArgs "template-build.log"
    if (-not (Test-Path -LiteralPath $GodotRoot)) { throw "The Godot template build did not complete." }
}

$webPath = Join-Path $outputPath "web"
$wasmPath = Join-Path $webPath "godot.wasm"
if ($Step -in @("All", "Template")) {
    if (-not $GodotEditor) { $GodotEditor = $env:GODOT_EDITOR }
    if (-not $GodotEditor) { throw "Pass -GodotEditor or set GODOT_EDITOR to the official standard Godot 4.6.2 executable" }
    New-Item -ItemType Directory -Force -Path $webPath | Out-Null
    $templatePrefix = Join-Path $GodotRoot "bin\godot.web.template_release.wasm32.nothreads"
    if (-not (Test-Path -LiteralPath "$templatePrefix.wasm")) { throw "The current Godot template build did not produce a WASM template." }
    Copy-Item -LiteralPath "$templatePrefix.wasm" -Destination $wasmPath -Force
    Copy-Item -LiteralPath "$templatePrefix.wrapped.js" -Destination (Join-Path $webPath "godot.js") -Force
    if ($MiniGameHost) {
        Copy-Item -LiteralPath "$templatePrefix.js" -Destination (Join-Path $webPath "godot.runtime.js") -Force
    }
    Copy-Item -LiteralPath (Join-Path $GodotRoot "bin\.web_zip\godot.audio.worklet.js") -Destination (Join-Path $webPath "godot.audio.worklet.js") -Force
    Copy-Item -LiteralPath (Join-Path $GodotRoot "bin\.web_zip\godot.audio.position.worklet.js") -Destination (Join-Path $webPath "godot.audio.position.worklet.js") -Force
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "project\index.html") -Destination $webPath -Force
    $templateHashNames = @("godot.js", "godot.wasm")
    if ($MiniGameHost) { $templateHashNames += "godot.runtime.js" }
    $templateHashNames | ForEach-Object {
        @{ path = (Join-Path $webPath $_); sha256 = (Get-FileHash -LiteralPath (Join-Path $webPath $_) -Algorithm SHA256).Hash }
    } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $outputPath "template-hashes.json") -Encoding UTF8
}
if ($Step -in @("All", "Template", "Package")) {
    if ($ResumeBuild) { Assert-Stage0Inputs $savedManifest } else { Assert-Stage0Inputs $manifest }
    if ((Get-FileHash -LiteralPath $BusinessSource -Algorithm SHA256).Hash -ne $sourceHash) { throw "Business source changed before packaging." }
    $packagedSchema = Get-Content -LiteralPath (Join-Path $generatedPath "script-exports.json") -Raw | ConvertFrom-Json
    if ([int]$packagedSchema.schema -ne 2 -or -not $packagedSchema.scripts) { throw "Packaged export metadata must use schema=2." }
    foreach ($scriptEntry in $businessScripts) {
        $match = @($packagedSchema.scripts | Where-Object { $_.resPath -eq $scriptEntry.resPath })
        if ($match.Count -ne 1 -or $match[0].sourceSha256 -ne $scriptEntry.sha256.ToLowerInvariant()) {
            throw "Packaged export metadata differs from business script: $($scriptEntry.path)"
        }
    }
    $templateFiles = Get-Content -LiteralPath (Join-Path $outputPath "template-hashes.json") -Raw | ConvertFrom-Json
    $requiredTemplateNames = @("godot.js", "godot.wasm")
    if ($MiniGameHost) { $requiredTemplateNames += "godot.runtime.js" }
    foreach ($name in $requiredTemplateNames) {
        $path = Join-Path $webPath $name
        $records = @($templateFiles | Where-Object { $_.path -eq $path })
        if ($records.Count -ne 1 -or (Get-FileHash -LiteralPath $path).Hash -ne $records[0].sha256) {
            throw "Missing or mismatched template entry: $path"
        }
    }
    if (-not (Test-Path -LiteralPath $wasmPath)) { throw "The current run has no Godot WASM template to package." }
    if (-not $GodotEditor) { $GodotEditor = $env:GODOT_EDITOR }
    if (-not $GodotEditor) { throw "Pass -GodotEditor or set GODOT_EDITOR to the official standard Godot 4.6.2 executable" }
    New-Item -ItemType Directory -Force -Path $webPath | Out-Null
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "project\index.html") -Destination $webPath -Force
    $packArguments = @("--headless", "--path", $projectRoot, "--script", (Join-Path $PSScriptRoot "pack-project.gd"), "--", $projectRoot, $managedPath, (Join-Path $webPath "godot.pck"))
    if ($Variant -ne "aot-strip") { $packArguments += (Join-Path $outputPath "hot-reload-build\GodotCSX.Stage0.HotReload.dll") }
    Invoke-Logged $GodotEditor $packArguments "pack.log"
    $compression = Join-Path $repoRoot "stage0\tools\measure-compression.cjs"
    Invoke-Logged $node @($compression, $wasmPath, (Join-Path $webPath "godot.pck"), (Join-Path $outputPath "artifact-sizes.json")) "artifact-sizes.log"
}
$strictReport = Join-Path $outputPath "strict.json"
$strictExitCode = if ($ExceptionMode -eq "wasm") { 1 } else { 0 }
Invoke-Logged $node @((Join-Path $repoRoot "stage0\reference-tools\check-wechat-wasm-compatibility.cjs"), "--strict", "--work-orders-only", "--inspect-wasm", $wasmPath, "--output", $strictReport) "strict.log" $strictExitCode
$strictResult = Get-Content -LiteralPath $strictReport -Raw | ConvertFrom-Json
$expectedStrictStatus = if ($ExceptionMode -eq "wasm") { "blocked" } else { "passed" }
if ($strictResult.status -ne $expectedStrictStatus) { throw "The WeChat WASM scanner returned an unexpected result for the $ExceptionMode archive." }
$ownReport = if ($ExceptionMode -eq "wasm") { Join-Path $outputPath "strict-eh-wasm.json" } else { Join-Path $outputPath "strict-full.json" }
$ownArguments = @((Join-Path $repoRoot "stage0\reference-tools\check-wechat-wasm-compatibility.cjs"), "--strict", "--inspect-wasm", $wasmPath, "--output", $ownReport)
$ownExitCode = if ($ExceptionMode -eq "wasm") { 1 } else { 0 }
Invoke-Logged $node $ownArguments "strict-full.log" $ownExitCode
$artifactHashes = @(Get-ChildItem -LiteralPath $webPath -File | ForEach-Object {
    @{ name = $_.Name; bytes = $_.Length; sha256 = (Get-FileHash -LiteralPath $_.FullName).Hash }
})
$artifactHashes | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $outputPath "artifact-hashes.json") -Encoding UTF8
if ($ChromeEndpoint) {
    $benchModeCount = @($RunBenchmark, $RunScriptBenchmark, $RunExceptionBenchmark) | Where-Object { $_ } | Measure-Object | Select-Object -ExpandProperty Count
    if ($benchModeCount -gt 1) { throw "Run benchmark, script-benchmark, and EH benchmark in separate Chrome launches." }
    if (-not $WebBaseUrl) { throw "Pass -WebBaseUrl for the HTTP server serving this build's web directory." }
    $chromeOutputName = if ($RunBenchmark) { "chrome-benchmark.raw.json" } elseif ($RunScriptBenchmark) { "chrome-script-benchmark.json" } elseif ($RunExceptionBenchmark) { "chrome-eh.raw.json" } else { "chrome-checks.raw.json" }
    $chromeLogName = if ($RunBenchmark) { "chrome-benchmark.log" } elseif ($RunScriptBenchmark) { "chrome-script-benchmark.log" } elseif ($RunExceptionBenchmark) { "chrome-eh.log" } else { "chrome-checks.log" }
    $chromeArguments = @((Join-Path $PSScriptRoot "run-chrome-checks.mjs"), "--route", "$Route-$Variant-eh-$ExceptionMode", "--url", ($WebBaseUrl.TrimEnd('/') + "/index.html"), "--output", (Join-Path $outputPath $chromeOutputName), "--artifact-directory", $webPath, "--chrome-endpoint", $ChromeEndpoint, "--timeout-ms", "120000")
    if ($Variant -eq "aot-strip") { $chromeArguments += "--aot-strip" }
    if ($RunBenchmark) { $chromeArguments += "--benchmark" }
    if ($RunScriptBenchmark) { $chromeArguments += "--script-benchmark" }
    if ($RunExceptionBenchmark) { $chromeArguments += "--exception-benchmark" }
    Invoke-Logged $node $chromeArguments $chromeLogName
}
Write-Output "STAGE0_ROUTE=$Route"
Write-Output "STAGE0_VARIANT=$Variant"
Write-Output "STAGE0_MODULE_PROFILE=$ModuleProfile"
Write-Output "STAGE0_WEB_ROOT=$webPath"
