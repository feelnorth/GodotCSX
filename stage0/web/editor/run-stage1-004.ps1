[CmdletBinding()]
param(
    [string]$GodotEditor = $env:GODOT_EDITOR,
    [string]$EvidenceRoot = ".generated-checks/work-orders/stage1/stage1-004/inspector/matrix",
    [switch]$Resume,
    [ValidateSet("default", "slim-2d", "slim-2d-v2")][string]$ModuleProfile = "default",
    [switch]$MiniGameHost,
    [int]$Jobs = 0,
    [string[]]$Cases = @("cruise-aot", "baseline-aot", "cruise-aot-strip", "baseline-aot-strip", "cruise-interpreter", "baseline-interpreter")
)
$ErrorActionPreference = "Stop"
if ($PSVersionTable.PSVersion.Major -lt 7) { throw "PowerShell 7 is required." }
if (-not $GodotEditor) { $GodotEditor = "D:\Godot_v4.6.2\Godot_v4.6.2-stable_win64_console.exe" }
if (-not (Test-Path -LiteralPath $GodotEditor)) { throw "Godot editor not found: $GodotEditor" }
$repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..\..\")).Path
$EvidenceRoot = [IO.Path]::GetFullPath($EvidenceRoot, $repo)
$verifier = Join-Path $PSScriptRoot "verify-stage1-004.cjs"
$zipVerifier = Join-Path $PSScriptRoot "verify-template.ps1"
foreach ($file in $verifier, $zipVerifier) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing verifier: $file" }
}
$pwsh = Join-Path $PSHOME "pwsh.exe"
$node = (Get-Command node).Source
$env:DOTNET_ROOT = Join-Path $repo ".tools/dotnet-10"
$env:UseSharedCompilation = "false"
$env:MSBUILDDISABLENODEREUSE = "1"
$env:DOTNET_CLI_USE_MSBUILD_SERVER = "0"
New-Item -ItemType Directory -Force -Path $EvidenceRoot | Out-Null
# Bind a resumed matrix to the source files used to create its editor projects.
# Re-run both editor processes if any fixture, plugin or generator has changed.
$editorInputs = @(
    Get-Item -LiteralPath "$PSScriptRoot/verify-inspector.ps1","$PSScriptRoot/verify_plugin.gd",
        "$PSScriptRoot/../managed/MyCSharpNode.cs","$PSScriptRoot/../managed/HudPanelNode.cs",
        "$PSScriptRoot/../managed/GameStateNode.cs","$PSScriptRoot/../managed/CollectibleNode.cs",
        "$PSScriptRoot/../managed/CommercialUiShowcaseNode.cs",
        "$PSScriptRoot/../managed/ScriptInstance.cs",
        "$PSScriptRoot/../project/project.godot",
        "$PSScriptRoot/../project/main.tscn","$PSScriptRoot/../project/main.gd",
        "$PSScriptRoot/../project/global_script_class_cache.cfg","$PSScriptRoot/../project/scenes/probe.tscn",
        "$PSScriptRoot/../project/scenes/soak_arena.tscn",
        "$PSScriptRoot/../project/data/stage1-config.json"
    Get-ChildItem -LiteralPath "$PSScriptRoot/addons/godotcsx","$PSScriptRoot/addons/godotcsx/export-generator" -File
)
$fingerprint = ($editorInputs | Sort-Object FullName | Get-FileHash).Hash -join ':'
$fields = @(@{ field = "CruiseRate"; default = "417.5"; folder = "cruise-editor" }, @{ field = "TravelRate"; default = "100"; folder = "baseline-editor" })
$roots = @{}
foreach ($item in $fields) {
    $log = Join-Path $EvidenceRoot ($item.folder + ".log")
    $text = if ($Resume -and (Test-Path -LiteralPath $log)) { Get-Content -LiteralPath $log -Raw }
    $useEditor = $text -and $text.Contains("EDITOR_INPUTS=$fingerprint") -and
        $text -match '(?m)^GODOTCSX_PROJECT_ROOT=(.+)$' -and
        (Test-Path -LiteralPath (Join-Path $Matches[1].Trim() "editor_scene.tscn"))
    if (-not $useEditor) {
        $args = @("-NoProfile", "-File", (Join-Path $PSScriptRoot "verify-inspector.ps1"), "-GodotEditor", $GodotEditor, "-OutputRoot", (Join-Path $EvidenceRoot $item.folder))
        if ($item.field -eq "CruiseRate") { $args += @("-RateField", "CruiseRate", "-RateDefault", $item.default) }
        $lines = & $pwsh @args 2>&1
        $code = $LASTEXITCODE
        $lines | Set-Content -LiteralPath $log -Encoding utf8
        if ($code -ne 0) { throw "Editor validation failed for $($item.field); see $log" }
        Add-Content -LiteralPath $log -Value "EDITOR_INPUTS=$fingerprint" -Encoding utf8
    }
    $text = Get-Content -LiteralPath $log -Raw
    if ($text -notmatch "GODOTCSX_PROJECT_ROOT=(.+)") { throw "Editor log lacks project root: $log" }
    $roots[$item.field] = $Matches[1].Trim()
}
$matrix = @(
    @{ name = "cruise-aot"; field = "CruiseRate"; variant = "aot" },
    @{ name = "baseline-aot"; field = "TravelRate"; variant = "aot" },
    @{ name = "cruise-aot-strip"; field = "CruiseRate"; variant = "aot-strip" },
    @{ name = "baseline-aot-strip"; field = "TravelRate"; variant = "aot-strip" },
    @{ name = "cruise-interpreter"; field = "CruiseRate"; variant = "interpreter" },
    @{ name = "baseline-interpreter"; field = "TravelRate"; variant = "interpreter" }
)
$selectedCases = @($Cases | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
$matrix = @($matrix | Where-Object { $selectedCases -contains $_.name })
if ($matrix.Count -eq 0) { throw "No recognized cases were selected: $($selectedCases -join ', ')" }
foreach ($case in $matrix) {
    $dir = Join-Path $EvidenceRoot $case.name
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $stateFile = Join-Path $dir "case-state.json"
    $state = if ($Resume -and (Test-Path $stateFile)) { Get-Content $stateFile -Raw | ConvertFrom-Json } else { $null }
    $project = $roots[$case.field]
    if (-not (Test-Path -LiteralPath (Join-Path $project "editor_scene.tscn"))) { throw "No current editor scene for $($case.name): $project" }
    $expectedParent = if ($MiniGameHost) { Join-Path $dir "minigame" } else { $dir }
    $reuse = $state -and $state.status -in "built","passed" -and
        $state.name -eq $case.name -and $state.variant -eq $case.variant -and
        $state.field -eq $case.field -and $state.project -eq $project -and
        (Split-Path -Parent $state.run) -eq $expectedParent -and
        (Test-Path -LiteralPath (Join-Path $state.run "template.zip")) -and
        (Test-Path -LiteralPath (Join-Path $state.run "web/godot.pck"))
    if ($reuse) {
        $manifest = Get-Content -LiteralPath (Join-Path $state.run "build-manifest.json") -Raw | ConvertFrom-Json
        $savedProfile = if ($manifest.moduleProfile) { [string]$manifest.moduleProfile } else { "default" }
        $reuse = $manifest.projectRoot -eq $project -and $manifest.outputRoot -eq $state.run -and
            $manifest.variant -eq $case.variant -and $manifest.route -eq "net10" -and
            $savedProfile -eq $ModuleProfile -and ([bool]$manifest.miniGameHost -eq [bool]$MiniGameHost)
        foreach ($entry in $manifest.sourceInputs + $manifest.inputHashes) {
            $path = [IO.Path]::GetFullPath($entry.path, $repo)
            if (-not (Test-Path -LiteralPath $path -PathType Leaf) -or (Get-FileHash -LiteralPath $path).Hash -ne $entry.sha256) {
                Write-Output "Build input changed, rebuilding $($case.name): $path"
                $reuse = $false
                break
            }
        }
    }
    if (-not $reuse) {
        $buildLog = Join-Path $dir "build.log"
        $state = [pscustomobject]@{ name = $case.name; field = $case.field; variant = $case.variant; moduleProfile = $ModuleProfile; miniGameHost = [bool]$MiniGameHost; project = $project; run = $null; status = "building" }
        $state | ConvertTo-Json | Set-Content -LiteralPath $stateFile -Encoding utf8
        $args = @("-NoProfile", "-File", (Join-Path $repo "stage0/web/build-stage0.ps1"), "-Route", "net10", "-Variant", $case.variant, "-ModuleProfile", $ModuleProfile, "-Step", "All", "-GodotEditor", $GodotEditor, "-ProjectRoot", $project, "-OutputRoot", $dir)
        if ($MiniGameHost) { $args += "-MiniGameHost" }
        if ($Jobs -gt 0) { $args += @("-Jobs", "$Jobs") }
        $lines = & $pwsh @args 2>&1
        $code = $LASTEXITCODE
        $lines | Set-Content -LiteralPath $buildLog -Encoding utf8
        if ($code -ne 0) {
            $state.status = "build-failed"
            $state | ConvertTo-Json | Set-Content -LiteralPath $stateFile -Encoding utf8
            throw "Build failed for $($case.name), exit $code; fix then resume this case."
        }
        $rootsFromBuild = @($lines | Where-Object { $_ -like "STAGE0_WEB_ROOT=*" })
        if ($rootsFromBuild.Count -ne 1) { throw "Missing or ambiguous STAGE0_WEB_ROOT for $($case.name)" }
        $run = Split-Path -Parent $rootsFromBuild[0].Substring("STAGE0_WEB_ROOT=".Length)
        $expectedParent = if ($MiniGameHost) { Join-Path $dir "minigame" } else { $dir }
        if ((Split-Path -Parent $run) -ne $expectedParent) { throw "Unexpected build location: $run (expected under $expectedParent)" }
        $command = Get-Content -LiteralPath (Join-Path $run "template-command.json") -Raw | ConvertFrom-Json
        $zip = Join-Path $command.godotRoot "bin/godot.web.template_release.wasm32.nothreads.zip"
        Copy-Item -LiteralPath $zip -Destination (Join-Path $run "template.zip")
        $state.run = $run
        $state.status = "built"
        $state | ConvertTo-Json | Set-Content -LiteralPath $stateFile -Encoding utf8
    }
    $run = $state.run
    $previouslyPassed = $state.status -eq "passed"
    $state.status = "verifying"
    $state | ConvertTo-Json | Set-Content -LiteralPath $stateFile -Encoding utf8
    & $zipVerifier -Run $run
    if (-not $previouslyPassed -or -not (Test-Path -LiteralPath (Join-Path $run "chrome-smoke.json"))) {
        # A failed Chrome launch can also write JSON. Only a previously verified pass is reusable.
        $state.status = "built"
        $state | ConvertTo-Json | Set-Content -LiteralPath $stateFile -Encoding utf8
        $profile = Join-Path $env:TEMP ("godotcsx-004-" + [guid]::NewGuid().ToString("N"))
        $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
        $listener.Start(); $port = $listener.LocalEndpoint.Port; $listener.Stop()
        $server = $null; $chrome = $null
        try {
            $server = Start-Process -WindowStyle Hidden -FilePath $node -ArgumentList @("`"$repo/stage0/web/serve-stage0.mjs`"", "--root", "`"$run/web`"", "--port", "$port") -PassThru -RedirectStandardOutput (Join-Path $dir "http.log") -RedirectStandardError (Join-Path $dir "http.err")
            $chrome = Start-Process -WindowStyle Hidden -FilePath "C:\Program Files\Google\Chrome\Application\chrome.exe" -ArgumentList @("--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-extensions", "--enable-unsafe-swiftshader", "--remote-debugging-port=0", "--user-data-dir=`"$profile`"", "about:blank") -PassThru
            $until = (Get-Date).AddSeconds(30)
            while (-not (Test-Path (Join-Path $profile "DevToolsActivePort")) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 200 }
            if (-not (Test-Path (Join-Path $profile "DevToolsActivePort"))) { throw "Chrome did not start for $($case.name)." }
            $endpoint = "http://127.0.0.1:" + (Get-Content (Join-Path $profile "DevToolsActivePort") -First 1)
            $chromeLog = Join-Path $dir "chrome.log"
            $chromeArgs = @((Join-Path $repo "stage0/web/run-chrome-checks.mjs"), "--route", "net10-$($case.variant)-eh-js", "--url", "http://127.0.0.1:$port/index.html", "--output", (Join-Path $run "chrome-smoke.json"), "--artifact-directory", (Join-Path $run "web"), "--chrome-endpoint", $endpoint, "--timeout-ms", "90000")
            if ($case.variant -eq "aot-strip") { $chromeArgs += "--aot-strip" }
            if (Test-Path -LiteralPath (Join-Path $project "managed/CommercialUiShowcaseNode.cs") -PathType Leaf) {
                $chromeArgs += @("--require-stage1-015", "--require-stage2-001")
            }
            & $node @chromeArgs *> $chromeLog
            if ($LASTEXITCODE -ne 0) { throw "Chrome smoke failed for $($case.name); see $chromeLog" }
        } finally {
            if ($server -and -not $server.HasExited) { Stop-Process -Id $server.Id -ErrorAction SilentlyContinue }
            if ($chrome -and -not $chrome.HasExited) { Stop-Process -Id $chrome.Id -ErrorAction SilentlyContinue }
            Start-Sleep -Milliseconds 300
            if (Test-Path -LiteralPath $profile) {
                $actual = (Resolve-Path -LiteralPath $profile).Path
                if ((Split-Path $actual) -eq (Resolve-Path -LiteralPath $env:TEMP).Path -and
                    (Split-Path $actual -Leaf) -match '^godotcsx-004-[a-f0-9]{32}$') {
                    Remove-Item -LiteralPath $actual -Recurse -Force -ErrorAction SilentlyContinue
                }
            }
        }
    }
    $verifyLog = Join-Path $dir "verify-web.log"
    $state.status = "verifying"
    $state | ConvertTo-Json | Set-Content -LiteralPath $stateFile -Encoding utf8
    $verified = & $node $verifier $run $project $case.field $case.variant $ModuleProfile ($MiniGameHost ? "true" : "false") 2> $verifyLog
    if ($LASTEXITCODE -ne 0) { throw "PCK/hash/browser verification failed for $($case.name); see $verifyLog" }
    $verified | Set-Content -LiteralPath (Join-Path $run "verified.json") -Encoding utf8
    $state.status = "passed"
    $state | ConvertTo-Json | Set-Content -LiteralPath $stateFile -Encoding utf8
    Write-Output "STAGE1_004_CASE=PASS $($case.name) run=$run"
}
