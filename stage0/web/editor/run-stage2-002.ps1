[CmdletBinding()]
param(
    [string]$OutputDir = ".generated-checks/work-orders/stage2/stage2-002/implementation-01",
    [ValidateSet("slim-2d-v2", "slim-2d")][string]$ModuleProfile = "slim-2d-v2",
    [string]$GodotEditor = $env:GODOT_EDITOR,
    [string]$DevToolsCli = "D:\soft\微信开发工具\微信web开发者工具\cli.bat",
    [string]$AppIdConfig = "",
    [int]$Jobs = 10,
    [switch]$SkipUnitTests
)

$ErrorActionPreference = "Stop"
if ($PSVersionTable.PSVersion.Major -lt 7) { throw "PowerShell 7 or later is required." }

$repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..\..")).Path
$node = (Get-Command node).Source
$pwsh = Join-Path $PSHOME "pwsh.exe"
$runnerHygieneLib = Join-Path $repo "stage0\web\runner-hygiene-lib.cjs"
$attributionLib = Join-Path $repo "stage0\web\startup-attribution-lib.cjs"
$cliScript = Join-Path $repo "tools\godotcsx-cli.cjs"
$commercialBuildScript = Join-Path $repo "tools\build-commercial-project.ps1"
$stage2002Verifier = Join-Path $PSScriptRoot "verify-stage2-002.cjs"
$serveScript = Join-Path $repo "stage0\web\serve-stage0.mjs"
$chromeRunner = Join-Path $repo "stage0\web\run-chrome-checks.mjs"
$miniGameChromeRunner = Join-Path $repo "stage0\minigame\run-minigame-chrome-checks.mjs"
$workflowScript = Join-Path $repo "stage0\minigame\wechat-devtools-workflow.cjs"
$diagScript = Join-Path $repo "stage0\minigame\capture-devtools-diagnostic.cjs"
$patchServerScript = Join-Path $repo "stage0\minigame\serve-data-patch-loopback.cjs"
$chromeExe = "C:\Program Files\Google\Chrome\Application\chrome.exe"

if (-not $GodotEditor) { $GodotEditor = "D:\Godot_v4.6.2\Godot_v4.6.2-stable_win64_console.exe" }

function Get-CanonicalPath([string]$TargetPath) {
    $resolved = [IO.Path]::GetFullPath($TargetPath)
    $tail = [System.Collections.Generic.List[string]]::new()
    $cur = $resolved
    while (-not (Test-Path -LiteralPath $cur)) {
        $parent = Split-Path -Path $cur -Parent
        if (-not $parent -or $parent -eq $cur) { break }
        $tail.Insert(0, (Split-Path -Path $cur -Leaf))
        $cur = $parent
    }
    if (Test-Path -LiteralPath $cur) {
        $info = Get-Item -LiteralPath $cur
        $realBase = if ($info.LinkTarget) { (Resolve-Path -LiteralPath $cur).Path } else { $info.FullName }
    } else {
        $realBase = $cur
    }
    $out = $realBase
    foreach ($seg in $tail) { $out = Join-Path $out $seg }
    return $out.TrimEnd('\', '/')
}

function Test-PathWithinOrEqual([string]$BaseDir, [string]$CandidatePath) {
    $b = Get-CanonicalPath $BaseDir
    $c = Get-CanonicalPath $CandidatePath
    if ($c.Equals($b, [StringComparison]::OrdinalIgnoreCase)) { return $true }
    return $c.StartsWith($b + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)
}

function Assert-SafeStage2002OutputDir([string]$CandidateOutRoot, [string]$RepoRoot) {
    $canonOut = Get-CanonicalPath $CandidateOutRoot
    $canonRepo = Get-CanonicalPath $RepoRoot
    $canonTemp = Get-CanonicalPath ([IO.Path]::GetTempPath())
    if ($canonOut.Equals($canonRepo, [StringComparison]::OrdinalIgnoreCase) -or $canonOut.Equals($canonTemp, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to use repository root or temp root directly as OutputDir: $canonOut"
    }
    $inRepo = Test-PathWithinOrEqual -BaseDir $canonRepo -CandidatePath $canonOut
    $inTemp = Test-PathWithinOrEqual -BaseDir $canonTemp -CandidatePath $canonOut
    if (-not $inRepo -and -not $inTemp) {
        throw "Refusing OutputDir outside repository and system temp directory: $canonOut"
    }
    $base = if ($inTemp) { $canonTemp } else { $canonRepo }
    for ($dir = $canonOut; $dir -ne $base; $dir = Split-Path -Parent $dir) {
        if (-not $dir) { throw "OutputDir has no recognized parent." }
        if ((Test-Path -LiteralPath $dir) -and ((Get-Item -Force -LiteralPath $dir).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Refusing linked output path: $dir"
        }
        $ancestorAcc = Join-Path $dir "acceptance.json"
        if (Test-Path -LiteralPath $ancestorAcc -PathType Leaf) {
            throw "Refusing to write inside completed delivery directory containing acceptance.json: $dir"
        }
    }
    # Protect ALL archived Stage 1 (007..018) and STAGE2-001 directories strictly read-only.
    $stage1Root = Join-Path $canonRepo ".generated-checks\work-orders\stage1"
    foreach ($n in 7..18) {
        $p = Join-Path $stage1Root ("stage1-{0:D3}" -f $n)
        if (Test-PathWithinOrEqual -BaseDir $p -CandidatePath $canonOut) {
            throw "Refusing to write inside read-only archived Stage 1 directory: $p"
        }
    }
    $s201Root = Join-Path $canonRepo ".generated-checks\work-orders\stage2\stage2-001"
    if (Test-PathWithinOrEqual -BaseDir $s201Root -CandidatePath $canonOut) {
        throw "Refusing to write inside read-only archived STAGE2-001 directory: $s201Root"
    }
    if (Test-Path -LiteralPath $canonOut) {
        if (-not (Test-Path -LiteralPath $canonOut -PathType Container)) {
            throw "Refusing OutputDir because a non-directory file exists at: $canonOut"
        }
        $link = Get-ChildItem -LiteralPath $canonOut -Recurse -Force -Attributes ReparsePoint -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($link) { throw "Refusing linked entry in OutputDir: $($link.FullName)" }
        if (Test-Path -LiteralPath (Join-Path $canonOut "acceptance.json")) {
            throw "Refusing to overwrite completed acceptance.json: $(Join-Path $canonOut 'acceptance.json')"
        }
        $allowedRootEntries = @(
            "acceptance.json", "acceptance-preflight.json", "chrome-temp-hygiene.json", "commercial-dist",
            "commercial-project", "console-hygiene.json", "desktop-tests", "devtools-launch.log",
            "devtools-probe", "devtools-result.json", "diagnostic-runs", "editor-verify.json",
            "editor-verify.log", "output-hashes.json", "REPORT.md", "stage2-002-verified.json",
            "tests-regression.log", "unit-tests-plus30d-clock.log", "unit-tests-real-clock.log",
            "worker-tests"
        )
        foreach ($entry in (Get-ChildItem -LiteralPath $canonOut -Force -ErrorAction SilentlyContinue)) {
            if ($allowedRootEntries -notcontains $entry.Name) {
                throw "Refusing OutputDir containing unrecognized entry '$($entry.Name)': $canonOut"
            }
        }
    }
}

$outRoot = [IO.Path]::GetFullPath($OutputDir, $repo)
Assert-SafeStage2002OutputDir -CandidateOutRoot $outRoot -RepoRoot $repo

if (-not ([System.Management.Automation.PSTypeName]'GodotCsxConsoleCpNativeS202').Type) {
    Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class GodotCsxConsoleCpNativeS202 {
    [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
    [DllImport("kernel32.dll")] public static extern uint GetConsoleCP();
    [DllImport("kernel32.dll")] public static extern uint GetConsoleOutputCP();
    [DllImport("kernel32.dll")] public static extern bool SetConsoleCP(uint wCodePageID);
    [DllImport("kernel32.dll")] public static extern bool SetConsoleOutputCP(uint wCodePageID);
}
"@ -ErrorAction SilentlyContinue
}

function Get-ConsoleHygieneSnapshot {
    $hasWin = ([GodotCsxConsoleCpNativeS202]::GetConsoleWindow() -ne [IntPtr]::Zero)
    $dnIn = try { [Console]::InputEncoding.CodePage } catch { 0 }
    $dnOut = try { [Console]::OutputEncoding.CodePage } catch { 0 }
    return [ordered]@{
        hasConsole = $hasWin
        shellHost = if ($PSVersionTable.PSEdition -eq "Core") { "pwsh" } else { "powershell" }
        consoleInputCodePage = if ($hasWin) { [int][GodotCsxConsoleCpNativeS202]::GetConsoleCP() } else { 0 }
        consoleOutputCodePage = if ($hasWin) { [int][GodotCsxConsoleCpNativeS202]::GetConsoleOutputCP() } else { 0 }
        dotNetConsoleInputEncodingCodePage = [int]$dnIn
        dotNetConsoleOutputEncodingCodePage = [int]$dnOut
        psOutputEncodingCodePage = if ($OutputEncoding) { [int]$OutputEncoding.CodePage } else { 0 }
    }
}

$consoleBeforeSnapshot = Get-ConsoleHygieneSnapshot
$prevConsoleInputEncoding = try { [Console]::InputEncoding } catch { $null }
$prevConsoleOutputEncoding = try { [Console]::OutputEncoding } catch { $null }
$prevOutputEncoding = $OutputEncoding
try {
    $utf8NoBom = [Text.UTF8Encoding]::new($false)
    [Console]::InputEncoding = $utf8NoBom
    [Console]::OutputEncoding = $utf8NoBom
    $OutputEncoding = $utf8NoBom
    if ($consoleBeforeSnapshot.hasConsole) {
        [void][GodotCsxConsoleCpNativeS202]::SetConsoleCP(65001)
        [void][GodotCsxConsoleCpNativeS202]::SetConsoleOutputCP(65001)
    }
} catch {}

$batchId = "stage2-002-" + ([guid]::NewGuid().ToString("N").Substring(0, 12))
$ownerRunId = "s202-" + ([guid]::NewGuid().ToString("N").Substring(0, 12))
$chromeTempHygienePath = Join-Path $outRoot "chrome-temp-hygiene.json"
$consoleHygienePath = Join-Path $outRoot "console-hygiene.json"
$activeOwnedChromeProfiles = [System.Collections.Generic.Dictionary[string, string]]::new([StringComparer]::OrdinalIgnoreCase)
$chromeTempHygieneRecords = [System.Collections.Generic.List[object]]::new()
$ephemeralKeyDir = Join-Path ([IO.Path]::GetTempPath()) ("godotcsx-s202-keys-" + [guid]::NewGuid().ToString("N").Substring(0, 10))
$hygieneFinalized = $false

function Get-FileSha256Hex([string]$PathToHash) {
    return (Get-FileHash -LiteralPath $PathToHash -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Get-FreeLoopbackPort {
    $l = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $l.Start()
    $p = $l.LocalEndpoint.Port
    $l.Stop()
    return $p
}

function New-OwnedChromeProfileDir([string]$Purpose) {
    $raw = & $node $runnerHygieneLib create-temp --prefix "godotcsx-s202-chrome-" --owner-run-id $ownerRunId --purpose $Purpose
    if ($LASTEXITCODE -ne 0) { throw "Failed to create owned temp Chrome profile dir for $Purpose" }
    $info = ($raw -join "`n") | ConvertFrom-Json
    $activeOwnedChromeProfiles[$info.dirPath] = $Purpose
    return [string]$info.dirPath
}

function Register-OwnedProcess([string]$ProfileDir, $Process, [string]$Role, [string]$ExecutableName, [string[]]$RequiredTokens) {
    if (-not $Process) { return }
    $regArgs = @(
        $runnerHygieneLib, "register-proc",
        "--dir", $ProfileDir,
        "--owner-run-id", $ownerRunId,
        "--pid", "$($Process.Id)",
        "--role", $Role,
        "--exe", $ExecutableName
    )
    try {
        $startMs = [DateTimeOffset]::new($Process.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()
        if ($startMs -gt 0) { $regArgs += @("--start-time-ms", "$startMs") }
    } catch {}
    foreach ($tok in $RequiredTokens) {
        if (-not [string]::IsNullOrWhiteSpace($tok)) { $regArgs += @("--cmdline-token", $tok) }
    }
    $null = & $node @regArgs
    if ($LASTEXITCODE -ne 0) { throw "Failed to register owned process pid=$($Process.Id) role=$Role" }
}

function Remove-OwnedChromeProfileDir([string]$ProfileDir, [string]$Purpose) {
    if ([string]::IsNullOrWhiteSpace($ProfileDir)) { return }
    Start-Sleep -Milliseconds 250
    $raw = & $node $runnerHygieneLib cleanup-temp --dir $ProfileDir --owner-run-id $ownerRunId --max-attempts 16 --retry-delay-ms 400
    $exit = $LASTEXITCODE
    $parsed = try { ($raw -join "`n") | ConvertFrom-Json } catch { $null }
    $activeOwnedChromeProfiles.Remove($ProfileDir)
    $chromeTempHygieneRecords.Add([ordered]@{
        purpose = $Purpose
        profileDir = $ProfileDir
        cleanupExitCode = $exit
        ownershipVerified = if ($parsed) { [bool]$parsed.ownershipVerified } else { $false }
        cleanupSucceeded = if ($parsed) { [bool]$parsed.cleanupSucceeded } else { $false }
        removed = if ($parsed) { [bool]$parsed.removed } else { $false }
        leftoverExists = if ($parsed) { [bool]$parsed.leftoverExists } else { (Test-Path -LiteralPath $ProfileDir) }
        survivingProcessCount = if ($parsed) { [int]$parsed.survivingProcessCount } else { 0 }
        error = if ($parsed) { $parsed.error } else { "cleanup-temp exit $exit" }
    })
}

function Write-ChromeTempHygieneReport([bool]$ThrowOnWriteError = $false) {
    $records = @($chromeTempHygieneRecords)
    $removed = @($records | Where-Object { $_.removed }).Count
    $leftover = @($records | Where-Object { $_.leftoverExists }).Count
    $failed = @($records | Where-Object { -not $_.cleanupSucceeded }).Count
    $surviving = 0
    foreach ($r in $records) { $surviving += [int]$r.survivingProcessCount }
    $summary = [ordered]@{
        generatedAt = [DateTime]::UtcNow.ToString("o")
        workOrder = "STAGE2-002"
        ownerRunId = $ownerRunId
        totalManagedProfiles = $records.Count
        removedCount = $removed
        leftoverCount = $leftover
        cleanupFailedCount = $failed
        survivingProcessTotal = $surviving
        allCleanupSucceeded = ($leftover -eq 0 -and $failed -eq 0 -and $surviving -eq 0)
        records = $records
    }
    try {
        if (Test-Path -LiteralPath $outRoot -PathType Container) {
            $summary | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $chromeTempHygienePath -Encoding utf8
        }
    } catch {
        if ($ThrowOnWriteError) { throw }
    }
    return $summary
}

try {
    New-Item -ItemType Directory -Force -Path $outRoot, $ephemeralKeyDir | Out-Null
    Write-Output "=== STAGE2-002 Commercial Runtime SDK, SaveStorage, Hot-Patch & CLI Acceptance ==="
    Write-Output "BatchId=$batchId"
    Write-Output "OutputDir=$outRoot"
    Write-Output "ModuleProfile=$ModuleProfile"

    # [1/7] Scaffold standalone commercial project & verify in Standard Godot 4.6.2 Editor
    Write-Output "[1/7] Scaffolding standalone commercial project & running Godot 4.6.2 Editor verification..."
    $projDir = Join-Path $outRoot "commercial-project"
    $initOut = & $node $cliScript init --project-dir $projDir --name CommercialDemo --force
    if ($LASTEXITCODE -ne 0) { throw "godotcsx-cli init failed" }

    # Generate editor metadata first so Godot 4.6.2 plugin loads GameRootNode.cs + SessionControllerNode.cs
    $dotnetRoot = (Resolve-Path (Join-Path $repo ".tools\dotnet-10")).Path
    $dotnet = Join-Path $dotnetRoot "dotnet.exe"
    $env:DOTNET_ROOT = $dotnetRoot
    $env:DOTNET_MULTILEVEL_LOOKUP = "0"
    $env:NUGET_PACKAGES = Join-Path $repo ".tools\nuget-net10"
    $genProj = Join-Path $repo "stage0\web\editor\addons\godotcsx\export-generator\ExportGenerator.csproj"
    $edMetaOut = Join-Path $ephemeralKeyDir "editor-meta"
    $null = & $dotnet run --project $genProj "-p:BaseIntermediateOutputPath=$ephemeralKeyDir\gen-obj\" -- --skip-non-scripts --root $projDir --output $edMetaOut (Join-Path $projDir "scripts")
    if ($LASTEXITCODE -ne 0) { throw "ExportGenerator failed for standalone commercial editor metadata" }
    Copy-Item -LiteralPath (Join-Path $edMetaOut "script-exports.json") -Destination (Join-Path $projDir "script-exports.json") -Force

    # Verify Standard Godot 4.6.2 Editor loads the commercial scene with 6-type [Export] + 0-export subdir controller, modifies & saves, and reopens!
    $editorVerifyScript = Join-Path $ephemeralKeyDir "verify_commercial_editor.gd"
    @'
extends SceneTree

func _init() -> void:
    var loader_script := load("res://addons/godotcsx/csharp_loader.gd")
    if loader_script == null:
        push_error("Failed to load res://addons/godotcsx/csharp_loader.gd")
        quit(1)
        return
    loader_script.enabled = true
    var loader = loader_script.new()
    ResourceLoader.add_resource_format_loader(loader, true)

    var packed := ResourceLoader.load("res://scenes/main_game.tscn", "PackedScene", ResourceLoader.CACHE_MODE_IGNORE) as PackedScene
    if packed == null:
        push_error("Failed to load res://scenes/main_game.tscn")
        quit(2)
        return
    var root: Node = packed.instantiate()
    if root == null:
        push_error("Failed to instantiate res://scenes/main_game.tscn")
        quit(3)
        return
    var ctrl: Node = root.get_node_or_null("SessionController")
    if ctrl == null or ctrl.get_script() == null:
        push_error("Missing 0-export SessionController script on child node")
        quit(4)
        return
    # Modify Vector2, Color, int, string exports and save back cleanly
    root.set("StartingLevel", 5)
    root.set("HeroSpawn", Vector2(210.5, 96.25))
    root.set("ThemeAccent", Color(0.85, 0.35, 0.15, 1.0))
    var repacked := PackedScene.new()
    if repacked.pack(root) != OK or ResourceSaver.save(repacked, "res://scenes/main_game.tscn") != OK:
        push_error("Failed to save modified commercial scene")
        quit(5)
        return
    root.free()

    # Reopen from disk without cache and verify exact round-trip
    var reopened := ResourceLoader.load("res://scenes/main_game.tscn", "PackedScene", ResourceLoader.CACHE_MODE_IGNORE) as PackedScene
    if reopened == null:
        push_error("Failed to reopen res://scenes/main_game.tscn")
        quit(6)
        return
    var r2: Node = reopened.instantiate()
    var lvl = r2.get("StartingLevel")
    var sp = r2.get("HeroSpawn")
    var col = r2.get("ThemeAccent")
    var ctrl2: Node = r2.get_node_or_null("SessionController")
    if int(lvl) != 5 or not (sp is Vector2) or abs(sp.x - 210.5) > 0.001 or abs(sp.y - 96.25) > 0.001 or not (col is Color) or abs(col.r - 0.85) > 0.001 or ctrl2 == null or ctrl2.get_script() == null:
        push_error("Reopened commercial scene values mismatch: lvl=%s sp=%s col=%s" % [str(lvl), str(sp), str(col)])
        quit(7)
        return
    print("GODOTCSX_COMMERCIAL_EDITOR_VERIFY=PASS level=%d spawn=(%s,%s) color=(%s,%s,%s,%s) controller_zero_export=true" % [int(lvl), str(sp.x), str(sp.y), str(col.r), str(col.g), str(col.b), str(col.a)])
    r2.free()
    ResourceLoader.remove_resource_format_loader(loader)
    quit(0)
'@ | Set-Content -LiteralPath $editorVerifyScript -Encoding utf8

    $edLogPath = Join-Path $outRoot "editor-verify.log"
    $edOut = & $GodotEditor --headless --path $projDir --script $editorVerifyScript 2>&1
    $edExit = $LASTEXITCODE
    ($edOut -join "`n") | Set-Content -LiteralPath $edLogPath -Encoding utf8
    if ($edExit -ne 0 -or -not (($edOut -join "`n") -match 'GODOTCSX_COMMERCIAL_EDITOR_VERIFY=PASS')) {
        throw "Standard Godot 4.6.2 Editor verification failed on commercial project; see $edLogPath"
    }
    $editorVerifyPath = Join-Path $outRoot "editor-verify.json"
    [ordered]@{
        passed = $true
        godotEditor = $GodotEditor
        scene = "res://scenes/main_game.tscn"
        modifiedLevel = 5
        modifiedHeroSpawn = @{ x = 210.5; y = 96.25 }
        modifiedThemeAccent = @{ r = 0.85; g = 0.35; b = 0.15; a = 1.0 }
        zeroExportSubdirControllerVerified = $true
        logFile = "editor-verify.log"
    } | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $editorVerifyPath -Encoding utf8
    Write-Output "  Godot 4.6.2 Editor save & reopen PASSED (Vector2, Color, 0-export subdir controller)"

    # [2/7] Build standalone commercial project + ephemeral Ed25519 v2 data hot-patch via tools/build-commercial-project.ps1
    Write-Output "[2/7] Building standalone commercial project via tools/build-commercial-project.ps1..."
    $privKeyPath = Join-Path $ephemeralKeyDir "ephemeral-ed25519.pem"
    $pubKeyRaw = & $node -e 'const crypto=require("crypto"), fs=require("fs"); const kp=crypto.generateKeyPairSync("ed25519"); fs.writeFileSync(process.argv[1], kp.privateKey.export({type:"pkcs8",format:"pem"}), "utf8"); const spki=kp.publicKey.export({type:"spki",format:"der"}); console.log(spki.subarray(spki.length-32).toString("base64"));' $privKeyPath
    if ($LASTEXITCODE -ne 0) { throw "Failed to generate ephemeral Ed25519 keypair" }
    $ephemeralPubBase64 = ($pubKeyRaw -join "").Trim()

    $patchSrcDir = Join-Path $ephemeralKeyDir "patch-v2-src"
    New-Item -ItemType Directory -Force -Path (Join-Path $patchSrcDir "data") | Out-Null
    '{"configVersion":2,"seasonBanner":"HotPatchSeason-v2","scoreMultiplier":2.5}' | Set-Content -LiteralPath (Join-Path $patchSrcDir "data\balance.json") -Encoding utf8

    $distDir = Join-Path $outRoot "commercial-dist"
    & $pwsh -NoProfile -File $commercialBuildScript `
        -ProjectDir $projDir `
        -OutputDir $distDir `
        -Variant aot-strip `
        -ModuleProfile $ModuleProfile `
        -GodotEditor $GodotEditor `
        -Jobs $Jobs `
        -UpdateEditorMetadata `
        -BuildDataPatchDir $patchSrcDir `
        -DataPatchVersion 2 `
        -DataPatchPrivateKey $privKeyPath `
        -DataPatchPublicKey $ephemeralPubBase64 `
        -DataPatchMinVersion 0 `
        -MaxMainMB 4.0 `
        -MaxGodotSubpackageMB 3.5 `
        -MaxTotalMB 30.0
    if ($LASTEXITCODE -ne 0) { throw "build-commercial-project.ps1 failed" }

    $commercialManifestPath = Join-Path $distDir "commercial-build-manifest.json"
    $commercialManifest = Get-Content -LiteralPath $commercialManifestPath -Raw | ConvertFrom-Json
    $webDir = Join-Path $distDir "web"
    $pkgDir = Join-Path $distDir "wechat-minigame"
    $patchDir = Join-Path $distDir "data-patch"
    $buildArtifactsDir = Join-Path $distDir "build-artifacts"

    # [3/7] Desktop Web Chrome: Save -> Browser Restart/Reload (same profile) -> Load
    Write-Output "[3/7] Running Desktop Web Chrome persistence test (Session 1 Save -> Reload -> Session 2 Load)..."
    $dtDir = Join-Path $outRoot "desktop-tests"
    New-Item -ItemType Directory -Force -Path $dtDir | Out-Null
    $dS1Path = Join-Path $dtDir "desktop-session-1.raw.json"
    $dS2Path = Join-Path $dtDir "desktop-session-2-reload.raw.json"
    $desktopProfile = New-OwnedChromeProfileDir -Purpose "stage2-002-desktop-persistence"
    $httpPort = Get-FreeLoopbackPort
    $srvProc = $null
    try {
        $srvProc = Start-Process -WindowStyle Hidden -FilePath $node -ArgumentList @("`"$serveScript`"", "--root", "`"$webDir`"", "--port", "$httpPort") -PassThru -RedirectStandardOutput (Join-Path $dtDir "http.log") -RedirectStandardError (Join-Path $dtDir "http.err")
        Register-OwnedProcess -ProfileDir $desktopProfile -Process $srvProc -Role "http-server" -ExecutableName "node.exe" -RequiredTokens @("serve-stage0.mjs", "$httpPort")
        $readySrv = $false
        for ($i = 0; $i -lt 50; $i++) {
            try { $r = Invoke-WebRequest -Uri "http://127.0.0.1:$httpPort/index.html" -Method Head -TimeoutSec 2 -ErrorAction Stop; if ($r.StatusCode -eq 200) { $readySrv = $true; break } } catch { Start-Sleep -Milliseconds 100 }
        }
        if (-not $readySrv) { throw "Loopback HTTP server did not start for Desktop Web persistence test" }

        foreach ($sessionInfo in @(
            @{ num = 1; out = $dS1Path; log = "chrome-s1.log" },
            @{ num = 2; out = $dS2Path; log = "chrome-s2.log" }
        )) {
            $cdpPort = Get-FreeLoopbackPort
            $chromeProc = $null
            try {
                $chromeProc = Start-Process -WindowStyle Hidden -FilePath $chromeExe -ArgumentList @(
                    "--headless=new", "--no-first-run", "--no-default-browser-check",
                    "--disable-background-networking", "--disable-extensions", "--enable-unsafe-swiftshader",
                    "--remote-debugging-port=$cdpPort", "--user-data-dir=`"$desktopProfile`"", "about:blank"
                ) -PassThru
                Register-OwnedProcess -ProfileDir $desktopProfile -Process $chromeProc -Role "chrome-desktop-s$($sessionInfo.num)" -ExecutableName "chrome.exe" -RequiredTokens @("--remote-debugging-port=$cdpPort", $desktopProfile)
                $cdpReady = $false
                for ($i = 0; $i -lt 80; $i++) {
                    try { $v = Invoke-RestMethod -Uri "http://127.0.0.1:$cdpPort/json/version" -TimeoutSec 2 -ErrorAction Stop; if ($v.Browser) { $cdpReady = $true; break } } catch { Start-Sleep -Milliseconds 100 }
                }
                if (-not $cdpReady) { throw "Chrome CDP did not become ready for desktop session $($sessionInfo.num)" }
                $cOut = & $node $chromeRunner --route "net10-aot-strip-eh-js" --url "http://127.0.0.1:$httpPort/index.html" --output $sessionInfo.out --artifact-directory $webDir --chrome-endpoint "http://127.0.0.1:$cdpPort" --timeout-ms 90000 --aot-strip --commercial --wait-marker "GODOTCSX_COMMERCIAL_APP_READY=PASS" 2>&1
                $cOut | Set-Content -LiteralPath (Join-Path $dtDir $sessionInfo.log) -Encoding utf8
                if ($LASTEXITCODE -ne 0) { throw "Desktop Web commercial session $($sessionInfo.num) failed" }
            } finally {
                if ($chromeProc -and -not $chromeProc.HasExited) { Stop-Process -Id $chromeProc.Id -Force -ErrorAction SilentlyContinue }
                Start-Sleep -Milliseconds 500
            }
        }
    } finally {
        if ($srvProc -and -not $srvProc.HasExited) { Stop-Process -Id $srvProc.Id -Force -ErrorAction SilentlyContinue }
        Remove-OwnedChromeProfileDir -ProfileDir $desktopProfile -Purpose "stage2-002-desktop-persistence"
    }
    Write-Output "  Desktop Web Save -> Reload -> Load persistence PASSED"

    # [4/7] Chrome Mini-Game Worker: Base Save+Lifecycle -> Restart + Signed v2 Patch -> Restart + Tampered Patch Rejection
    Write-Output "[4/7] Running Chrome Mini-Game Worker persistence + Ed25519 hot-patch (v1 -> v2 -> tampered)..."
    $wkDir = Join-Path $outRoot "worker-tests"
    New-Item -ItemType Directory -Force -Path $wkDir | Out-Null
    $storageFile = Join-Path $wkDir "minigame-storage.json"
    $wS1Path = Join-Path $wkDir "worker-session-1-base.raw.json"
    $wS2Path = Join-Path $wkDir "worker-session-2-patched-v2.raw.json"
    $wS3Path = Join-Path $wkDir "worker-session-3-tampered.raw.json"

    # Prepare tampered patch directory (flip signature byte -> fail-closed rejection)
    $tamperedPatchDir = Join-Path $ephemeralKeyDir "patch-v2-tampered"
    Copy-Item -LiteralPath $patchDir -Destination $tamperedPatchDir -Recurse -Force
    $tManPath = Join-Path $tamperedPatchDir "patch-manifest.json"
    $tMan = Get-Content -LiteralPath $tManPath -Raw | ConvertFrom-Json
    $sigChars = $tMan.signature.ToCharArray()
    $sigChars[0] = if ($sigChars[0] -eq 'A') { 'B' } else { 'A' }
    $tMan.signature = -join $sigChars
    $tMan | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $tManPath -Encoding utf8

    $wkProfile = New-OwnedChromeProfileDir -Purpose "stage2-002-worker-persistence"
    $wkHttpPort = Get-FreeLoopbackPort
    $validPatchPort = Get-FreeLoopbackPort
    $tamperedPatchPort = Get-FreeLoopbackPort
    $wkSrv = $null; $validPatchSrv = $null; $tamperedPatchSrv = $null
    try {
        $pckTxt = Join-Path $pkgDir "subpackage\assets\godot.pck.bin.txt"
        $pckFile = if (Test-Path -LiteralPath $pckTxt) { $pckTxt } else { Join-Path $pkgDir "subpackage\assets\godot.pck" }
        $wkSrv = Start-Process -WindowStyle Hidden -FilePath $node -ArgumentList @(
            "`"$serveScript`"",
            "--root", "`"$pkgDir`"",
            "--output-root", "`"$wkDir`"",
            "--port", "$wkHttpPort",
            "--storage-file", "`"$storageFile`"",
            "--mini-game-wasm-path", "`"$pkgDir\subpackage\godot\godot.wasm.br`"",
            "--mini-game-package-path", "`"$pckFile`"",
            "--mini-game-godot-runtime-path", "`"$pkgDir\code\godot.runtime.js`"",
            "--mini-game-mono-runtime-path", "`"$pkgDir\code\runtime.js`""
        ) -PassThru -RedirectStandardOutput (Join-Path $wkDir "http.log") -RedirectStandardError (Join-Path $wkDir "http.err")
        Register-OwnedProcess -ProfileDir $wkProfile -Process $wkSrv -Role "worker-http" -ExecutableName "node.exe" -RequiredTokens @("serve-stage0.mjs", "$wkHttpPort")

        $validPatchSrv = Start-Process -WindowStyle Hidden -FilePath $node -ArgumentList @("`"$patchServerScript`"", "--patch-dir", "`"$patchDir`"", "--port", "$validPatchPort") -PassThru -RedirectStandardOutput (Join-Path $wkDir "patch-valid.log") -RedirectStandardError (Join-Path $wkDir "patch-valid.err")
        Register-OwnedProcess -ProfileDir $wkProfile -Process $validPatchSrv -Role "patch-valid-http" -ExecutableName "node.exe" -RequiredTokens @("serve-data-patch-loopback.cjs", "$validPatchPort")

        $tamperedPatchSrv = Start-Process -WindowStyle Hidden -FilePath $node -ArgumentList @("`"$patchServerScript`"", "--patch-dir", "`"$tamperedPatchDir`"", "--port", "$tamperedPatchPort") -PassThru -RedirectStandardOutput (Join-Path $wkDir "patch-tampered.log") -RedirectStandardError (Join-Path $wkDir "patch-tampered.err")
        Register-OwnedProcess -ProfileDir $wkProfile -Process $tamperedPatchSrv -Role "patch-tampered-http" -ExecutableName "node.exe" -RequiredTokens @("serve-data-patch-loopback.cjs", "$tamperedPatchPort")

        $readyAll = $false
        for ($i = 0; $i -lt 50; $i++) {
            try {
                $r1 = Invoke-WebRequest -Uri "http://127.0.0.1:$wkHttpPort/chrome-host-smoke.html" -Method Head -TimeoutSec 2 -ErrorAction Stop
                $r2 = Invoke-WebRequest -Uri "http://127.0.0.1:$validPatchPort/patch-manifest.json" -Method Get -TimeoutSec 2 -ErrorAction Stop
                $r3 = Invoke-WebRequest -Uri "http://127.0.0.1:$tamperedPatchPort/patch-manifest.json" -Method Get -TimeoutSec 2 -ErrorAction Stop
                if ($r1.StatusCode -eq 200 -and $r2.StatusCode -eq 200 -and $r3.StatusCode -eq 200) { $readyAll = $true; break }
            } catch { Start-Sleep -Milliseconds 100 }
        }
        if (-not $readyAll) { throw "Loopback servers for mini-game worker tests did not start" }

        $workerRuns = @(
            @{ name = "s1-base"; out = $wS1Path; workerFile = "w-s1.raw.json"; patchUrl = ""; lifecycle = $true },
            @{ name = "s2-patched"; out = $wS2Path; workerFile = "w-s2.raw.json"; patchUrl = "http://127.0.0.1:$validPatchPort/patch-manifest.json"; lifecycle = $false },
            @{ name = "s3-tampered"; out = $wS3Path; workerFile = "w-s3.raw.json"; patchUrl = "http://127.0.0.1:$tamperedPatchPort/patch-manifest.json"; lifecycle = $false }
        )
        foreach ($wr in $workerRuns) {
            $cdpPort = Get-FreeLoopbackPort
            $chromeProc = $null
            try {
                $chromeProc = Start-Process -WindowStyle Hidden -FilePath $chromeExe -ArgumentList @(
                    "--headless=new", "--no-first-run", "--no-default-browser-check",
                    "--disable-background-networking", "--disable-extensions", "--enable-unsafe-swiftshader",
                    "--remote-debugging-port=$cdpPort", "--user-data-dir=`"$wkProfile`"", "about:blank"
                ) -PassThru
                Register-OwnedProcess -ProfileDir $wkProfile -Process $chromeProc -Role "chrome-worker-$($wr.name)" -ExecutableName "chrome.exe" -RequiredTokens @("--remote-debugging-port=$cdpPort", $wkProfile)
                $cdpReady = $false
                for ($i = 0; $i -lt 80; $i++) {
                    try { $v = Invoke-RestMethod -Uri "http://127.0.0.1:$cdpPort/json/version" -TimeoutSec 2 -ErrorAction Stop; if ($v.Browser) { $cdpReady = $true; break } } catch { Start-Sleep -Milliseconds 100 }
                }
                if (-not $cdpReady) { throw "Chrome CDP did not become ready for worker run $($wr.name)" }
                $rArgs = @(
                    $miniGameChromeRunner,
                    "--route", "net10-aot-strip-eh-js",
                    "--url", "http://127.0.0.1:$wkHttpPort/chrome-host-smoke.html",
                    "--output", $wr.out,
                    "--output-root", $wkDir,
                    "--worker-output-name", $wr.workerFile,
                    "--package-directory", $pkgDir,
                    "--web-directory", $webDir,
                    "--chrome-endpoint", "http://127.0.0.1:$cdpPort",
                    "--timeout-ms", "90000",
                    "--aot-strip",
                    "--commercial",
                    "--wait-marker", "GODOTCSX_COMMERCIAL_APP_READY=PASS"
                )
                if ($wr.patchUrl) { $rArgs += @("--data-patch-url", $wr.patchUrl, "--data-patch-pubkey", $ephemeralPubBase64) }
                if ($wr.lifecycle) { $rArgs += "--trigger-lifecycle" }
                $wOut = & $node @rArgs 2>&1
                $wOut | Set-Content -LiteralPath (Join-Path $wkDir "$($wr.name).log") -Encoding utf8
                if ($LASTEXITCODE -ne 0) { throw "Mini-game worker run $($wr.name) failed" }
            } finally {
                if ($chromeProc -and -not $chromeProc.HasExited) { Stop-Process -Id $chromeProc.Id -Force -ErrorAction SilentlyContinue }
                Start-Sleep -Milliseconds 400
            }
        }
    } finally {
        if ($tamperedPatchSrv -and -not $tamperedPatchSrv.HasExited) { Stop-Process -Id $tamperedPatchSrv.Id -Force -ErrorAction SilentlyContinue }
        if ($validPatchSrv -and -not $validPatchSrv.HasExited) { Stop-Process -Id $validPatchSrv.Id -Force -ErrorAction SilentlyContinue }
        if ($wkSrv -and -not $wkSrv.HasExited) { Stop-Process -Id $wkSrv.Id -Force -ErrorAction SilentlyContinue }
        Remove-OwnedChromeProfileDir -ProfileDir $wkProfile -Purpose "stage2-002-worker-persistence"
    }
    Write-Output "  Mini-game Worker persistence + Ed25519 hot-patch (v1 -> v2 -> tampered) PASSED"

    # [5/7] Real Local WeChat DevTools IDE automated smoke on commercial package
    Write-Output "[5/7] Running local WeChat DevTools automated commercial smoke..."
    $preflightPath = Join-Path $outRoot "acceptance-preflight.json"
    $pfArgs = @($workflowScript, "preflight", "--package-dir", $pkgDir, "--run-dir", $distDir, "--module-profile", $ModuleProfile, "--output", $preflightPath)
    if ($DevToolsCli -and (Test-Path -LiteralPath $DevToolsCli)) { $pfArgs += @("--cli-path", $DevToolsCli) }
    if ($AppIdConfig) { $pfArgs += @("--appid-config", $AppIdConfig) }
    $null = & $node @pfArgs
    if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools preflight failed" }

    $devtoolsResultPath = Join-Path $outRoot "devtools-result.json"
    $devtoolsResultObj = $null
    $hasCli = [bool]($DevToolsCli -and (Test-Path -LiteralPath $DevToolsCli))
    $hasAppId = [bool]($AppIdConfig -or $env:GODOTCSX_WECHAT_APP_ID)
    if ($hasCli -and $hasAppId) {
        $probeDir = Join-Path $outRoot "devtools-probe"
        $diagDir = Join-Path $outRoot "diagnostic-runs"
        New-Item -ItemType Directory -Force -Path $probeDir, $diagDir | Out-Null
        $launchArgs = @(
            $workflowScript, "launch",
            "--package-dir", $pkgDir,
            "--run-dir", $distDir,
            "--module-profile", $ModuleProfile,
            "--output-dir", $probeDir,
            "--close-after",
            "--timeout-ms", "45000",
            "--cli-path", $DevToolsCli
        )
        if ($AppIdConfig) { $launchArgs += @("--appid-config", $AppIdConfig) }
        $launchAttempt = 1
        while ($true) {
            $launchOut = & $node @launchArgs 2>&1
            $launchExit = $LASTEXITCODE
            ($launchOut -join "`n") | Set-Content -LiteralPath (Join-Path $outRoot "devtools-launch.log") -Encoding utf8
            $probe = Get-Content -LiteralPath (Join-Path $probeDir "devtools-probe.json") -Raw | ConvertFrom-Json
            if ($launchExit -eq 0 -and $probe.stages.projectOpened -ne "passed" -and $probe.stages.cliServiceProbe -eq "failed" -and $launchAttempt -lt 2) {
                Start-Sleep -Seconds 5
                $launchAttempt++
                continue
            }
            break
        }
        if ($launchExit -eq 0 -and $probe.stages.projectOpened -eq "passed") {
            $capArgs = @(
                $diagScript, "--package-dir", $pkgDir, "--run-dir", $distDir, "--module-profile", $ModuleProfile,
                "--output-dir", $diagDir, "--wrapper-version", "5", "--flush-mode", "coalesced", "--startup-mode", "sequential",
                "--commercial", "--wait-marker", "GODOTCSX_COMMERCIAL_APP_READY=PASS",
                "--label", "stage2-002-commercial-boot", "--timeout-ms", "55000", "--cli-path", $DevToolsCli
            )
            if ($AppIdConfig) { $capArgs += @("--appid-config", $AppIdConfig) }
            $capRaw = & $node @capArgs
            if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools commercial capture exited $LASTEXITCODE" }
            $capInfo = ($capRaw -join "`n") | ConvertFrom-Json
            if ($capInfo.completionStatus -ne "complete" -and $capInfo.failureCategory -eq "environment_timeout") {
                Start-Sleep -Seconds 4
                $capRaw = & $node @capArgs
                if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools commercial retry capture exited $LASTEXITCODE" }
                $capInfo = ($capRaw -join "`n") | ConvertFrom-Json
            }
            if ($capInfo.completionStatus -ne "complete") {
                throw "WeChat DevTools commercial capture did not complete: status=$($capInfo.completionStatus) reason=$($capInfo.failureReason)"
            }
            $capObj = Get-Content -LiteralPath $capInfo.outPath -Raw | ConvertFrom-Json
            # Parse observed session number (DevTools shares persistent wx storage across runs!)
            $saveMatch = (@($capObj.lines) | Where-Object { $_ -match 'GODOTCSX_COMMERCIAL_SAVE=PASS session=(\d+) loaded_prev=([01])' } | Select-Object -First 1)
            $obsSess = 1; $obsPrev = 0
            if ($saveMatch -match 'session=(\d+) loaded_prev=([01])') { $obsSess = [int]$Matches[1]; $obsPrev = [int]$Matches[2] }
            $devtoolsResultObj = [ordered]@{
                status = "passed"
                runId = $capInfo.runId
                captureFile = ([IO.Path]::GetRelativePath($outRoot, $capInfo.outPath)).Replace('\', '/')
                expectedSession = $obsSess
                expectedLoadedPrev = $obsPrev
                lines = @($capObj.lines)
            }
            Write-Output "  WeChat DevTools commercial smoke PASSED (runId=$($capInfo.runId), session=$obsSess)"
        } else {
            $devtoolsResultObj = [ordered]@{
                status = "blocked"
                reason = "WeChat DevTools CLI project open did not succeed (projectOpened=$($probe.stages.projectOpened))"
            }
            Write-Output "  WeChat DevTools BLOCKED: $($devtoolsResultObj.reason)"
        }
    } else {
        $reason = if (-not $hasCli) { "WeChat DevTools CLI not installed" } else { "No AppID configured" }
        $devtoolsResultObj = [ordered]@{ status = "blocked"; reason = $reason }
        Write-Output "  WeChat DevTools BLOCKED: $reason"
    }
    $devtoolsResultObj | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $devtoolsResultPath -Encoding utf8

    # [6/7] Host/Scanner regressions + full dual-clock unit tests (Real + +30d)
    $regSummary = [ordered]@{ skipped = [bool]$SkipUnitTests; allPassed = $false }
    if (-not $SkipUnitTests) {
        Write-Output "[6/7] Running host/scanner regressions and full dual-clock unit tests (real + +30d)..."
        $regLogPath = Join-Path $outRoot "tests-regression.log"
        $realLogPath = Join-Path $outRoot "unit-tests-real-clock.log"
        $plusLogPath = Join-Path $outRoot "unit-tests-plus30d-clock.log"

        $hostRegOut = & $node (Join-Path $repo "stage0\tests\minigame-host-regression.cjs") 2>&1
        if ($LASTEXITCODE -ne 0) { $hostRegOut | Set-Content -LiteralPath $regLogPath -Encoding utf8; throw "minigame-host-regression.cjs failed" }
        $scanRegOut = & $node (Join-Path $repo "stage0\tests\wechat-wasm-scanner-regression.cjs") 2>&1
        if ($LASTEXITCODE -ne 0) { (@($hostRegOut) + @($scanRegOut)) | Set-Content -LiteralPath $regLogPath -Encoding utf8; throw "wechat-wasm-scanner-regression.cjs failed" }
        (@("=== minigame-host-regression.cjs ===") + @($hostRegOut) + @("=== wechat-wasm-scanner-regression.cjs ===") + @($scanRegOut)) | Set-Content -LiteralPath $regLogPath -Encoding utf8

        $testFiles = @(Get-ChildItem -LiteralPath $PSScriptRoot -Filter "*.test.cjs" | Sort-Object Name | ForEach-Object { $_.FullName })
        $realOut = & $node --test --test-concurrency=4 @testFiles 2>&1
        $realExit = $LASTEXITCODE
        $realOut | Set-Content -LiteralPath $realLogPath -Encoding utf8

        $clockHelper = Join-Path $PSScriptRoot "test-clock-plus30d.cjs"
        $plusOut = & $node --require $clockHelper --test --test-concurrency=4 @testFiles 2>&1
        $plusExit = $LASTEXITCODE
        $plusOut | Set-Content -LiteralPath $plusLogPath -Encoding utf8

        $realParsed = ((& $node -e 'const fs=require("fs"), lib=require(process.argv[1]); console.log(JSON.stringify(lib.parseNodeTestSummary(fs.readFileSync(process.argv[2],"utf8"), {exitCode:Number(process.argv[3]), minTests:120})));' $attributionLib $realLogPath "$realExit") -join "`n") | ConvertFrom-Json
        $plusParsed = ((& $node -e 'const fs=require("fs"), lib=require(process.argv[1]); console.log(JSON.stringify(lib.parseNodeTestSummary(fs.readFileSync(process.argv[2],"utf8"), {exitCode:Number(process.argv[3]), minTests:120})));' $attributionLib $plusLogPath "$plusExit") -join "`n") | ConvertFrom-Json
        if (-not $realParsed.passed) { throw "Real-clock unit tests failed: $($realParsed.reasons -join '; ')" }
        if (-not $plusParsed.passed) { throw "+30d-clock unit tests failed: $($plusParsed.reasons -join '; ')" }
        $regSummary = [ordered]@{
            skipped = $false
            minigameHostRegressionPassed = $true
            wasmScannerRegressionPassed = $true
            testFileCount = $testFiles.Count
            realClock = $realParsed
            plus30dClock = $plusParsed
            allPassed = ($realParsed.passed -and $plusParsed.passed)
        }
        Write-Output "  Dual-clock unit tests PASSED: real=$($realParsed.pass)/$($realParsed.tests), +30d=$($plusParsed.pass)/$($plusParsed.tests)"
    }

    # [7/7] Final hygiene, independent STAGE2-002 delivery verifier, acceptance.json & output-hashes.json
    Write-Output "[7/7] Verifying complete STAGE2-002 delivery gate..."
    $hygieneSummary = Write-ChromeTempHygieneReport -ThrowOnWriteError $true
    if (-not $hygieneSummary.allCleanupSucceeded) {
        throw "Chrome temp hygiene failed: leftover=$($hygieneSummary.leftoverCount), surviving=$($hygieneSummary.survivingProcessTotal)"
    }
    if ($activeOwnedChromeProfiles.Count -eq 0) { $hygieneFinalized = $true }

    if ($consoleBeforeSnapshot.hasConsole) {
        try { if ($consoleBeforeSnapshot.consoleInputCodePage -gt 0) { [void][GodotCsxConsoleCpNativeS202]::SetConsoleCP([uint32]$consoleBeforeSnapshot.consoleInputCodePage) } } catch {}
        try { if ($consoleBeforeSnapshot.consoleOutputCodePage -gt 0) { [void][GodotCsxConsoleCpNativeS202]::SetConsoleOutputCP([uint32]$consoleBeforeSnapshot.consoleOutputCodePage) } } catch {}
    }
    try { if ($prevConsoleInputEncoding) { [Console]::InputEncoding = $prevConsoleInputEncoding } } catch {}
    try { if ($prevConsoleOutputEncoding) { [Console]::OutputEncoding = $prevConsoleOutputEncoding } } catch {}
    $OutputEncoding = $prevOutputEncoding
    $consoleAfterSnapshot = Get-ConsoleHygieneSnapshot
    $consoleRestoredOk = (
        ($consoleBeforeSnapshot.consoleInputCodePage -eq $consoleAfterSnapshot.consoleInputCodePage) -and
        ($consoleBeforeSnapshot.consoleOutputCodePage -eq $consoleAfterSnapshot.consoleOutputCodePage) -and
        ($consoleBeforeSnapshot.dotNetConsoleInputEncodingCodePage -eq $consoleAfterSnapshot.dotNetConsoleInputEncodingCodePage) -and
        ($consoleBeforeSnapshot.dotNetConsoleOutputEncodingCodePage -eq $consoleAfterSnapshot.dotNetConsoleOutputEncodingCodePage) -and
        ($consoleBeforeSnapshot.psOutputEncodingCodePage -eq $consoleAfterSnapshot.psOutputEncodingCodePage)
    )
    [ordered]@{
        generatedAt = [DateTime]::UtcNow.ToString("o")
        workOrder = "STAGE2-002"
        restoredMatch = $consoleRestoredOk
        before = $consoleBeforeSnapshot
        after = $consoleAfterSnapshot
    } | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $consoleHygienePath -Encoding utf8

    $regJsonPath = Join-Path $outRoot "stage2-002-regressions.tmp.json"
    $regSummary | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $regJsonPath -Encoding utf8
    $s2VerPath = Join-Path $outRoot "stage2-002-verified.json"
    $s2VerRaw = & $node $stage2002Verifier check-delivery `
        --build-manifest $commercialManifestPath `
        --editor-verify $editorVerifyPath `
        --desktop-s1 $dS1Path `
        --desktop-s2 $dS2Path `
        --worker-s1 $wS1Path `
        --worker-s2-patched $wS2Path `
        --worker-s3-tampered $wS3Path `
        --devtools-result $devtoolsResultPath `
        --regressions $regJsonPath `
        --chrome-hygiene $chromeTempHygienePath `
        --console-hygiene $consoleHygienePath
    Remove-Item -LiteralPath $regJsonPath -Force -ErrorAction SilentlyContinue
    if ($LASTEXITCODE -ne 0) { throw "verify-stage2-002.cjs check-delivery failed!" }
    ($s2VerRaw -join "`n") | Set-Content -LiteralPath $s2VerPath -Encoding utf8
    $s2VerObj = ($s2VerRaw -join "`n") | ConvertFrom-Json

    $acceptance = [ordered]@{
        schema = 1
        workOrder = "STAGE2-002"
        generatedAt = [DateTime]::UtcNow.ToString("o")
        passed = [bool]$s2VerObj.passed
        batchId = $batchId
        shellHost = $consoleBeforeSnapshot.shellHost
        moduleProfile = $ModuleProfile
        unitStandard = "MB (1 MB = 1,048,576 bytes); allocation in MB/frame; durations in ms"
        commercialBuild = [ordered]@{
            assemblyName = $commercialManifest.assemblyName
            entryScene = $commercialManifest.entryScene
            variant = $commercialManifest.variant
            compilerAndTrimWarnings = $commercialManifest.compilerAndTrimWarnings
            scriptCount = $commercialManifest.scriptCount
            strictScan = $commercialManifest.strictScan
            strictFullScan = $commercialManifest.strictFullScan
            ilStrip = $commercialManifest.ilStrip
            sizesMB = $commercialManifest.sizesMB
        }
        editorVerify = (Get-Content -LiteralPath $editorVerifyPath -Raw | ConvertFrom-Json)
        desktop = $s2VerObj.desktop
        worker = $s2VerObj.worker
        devtools = [ordered]@{
            status = $devtoolsResultObj.status
            reason = if ($devtoolsResultObj.status -eq "blocked") { $devtoolsResultObj.reason } else { $null }
            runId = if ($devtoolsResultObj.status -eq "passed") { $devtoolsResultObj.runId } else { $null }
            verified = $s2VerObj.devtools
        }
        regressions = $regSummary
        chromeTempHygiene = [ordered]@{
            totalManagedProfiles = $hygieneSummary.totalManagedProfiles
            removedCount = $hygieneSummary.removedCount
            leftoverCount = $hygieneSummary.leftoverCount
            survivingProcessTotal = $hygieneSummary.survivingProcessTotal
            allCleanupSucceeded = $hygieneSummary.allCleanupSucceeded
        }
        consoleHygiene = [ordered]@{ restoredMatch = $consoleRestoredOk }
    }
    $acceptancePath = Join-Path $outRoot "acceptance.json"
    $acceptance | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $acceptancePath -Encoding utf8

    $outputHashesPath = Join-Path $outRoot "output-hashes.json"
    $outFiles = Get-ChildItem -LiteralPath $outRoot -Recurse -File | Where-Object { $_.FullName -ne $outputHashesPath } | Sort-Object FullName
    $hashEntries = [System.Collections.Generic.List[object]]::new()
    foreach ($f in $outFiles) {
        $hashEntries.Add([ordered]@{
            relativePath = [IO.Path]::GetRelativePath($outRoot, $f.FullName).Replace('\', '/')
            bytes = [long]$f.Length
            mb = [Math]::Round($f.Length / 1048576.0, 6)
            sha256 = Get-FileSha256Hex $f.FullName
        })
    }
    [ordered]@{
        schema = 1
        workOrder = "STAGE2-002"
        generatedAt = [DateTime]::UtcNow.ToString("o")
        batchId = $batchId
        fileCount = $hashEntries.Count
        files = @($hashEntries)
    } | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $outputHashesPath -Encoding utf8

    Write-Output "=== STAGE2-002 COMPLETED SUCCESSFULLY ==="
    Write-Output "Acceptance=$acceptancePath"
} finally {
    if (Test-Path -LiteralPath $ephemeralKeyDir) {
        try { Remove-Item -LiteralPath $ephemeralKeyDir -Recurse -Force -ErrorAction SilentlyContinue } catch {}
    }
    $hygieneRewritten = $false
    foreach ($kvp in @($activeOwnedChromeProfiles.GetEnumerator())) {
        try { Remove-OwnedChromeProfileDir -ProfileDir $kvp.Key -Purpose $kvp.Value; $hygieneRewritten = $true } catch {}
    }
    if ($hygieneRewritten -or (-not $hygieneFinalized)) {
        try { [void](Write-ChromeTempHygieneReport -ThrowOnWriteError $false) } catch {}
    }
    if ($consoleBeforeSnapshot.hasConsole) {
        try { if ($consoleBeforeSnapshot.consoleInputCodePage -gt 0) { [void][GodotCsxConsoleCpNativeS202]::SetConsoleCP([uint32]$consoleBeforeSnapshot.consoleInputCodePage) } } catch {}
        try { if ($consoleBeforeSnapshot.consoleOutputCodePage -gt 0) { [void][GodotCsxConsoleCpNativeS202]::SetConsoleOutputCP([uint32]$consoleBeforeSnapshot.consoleOutputCodePage) } } catch {}
    }
    try { if ($prevConsoleInputEncoding) { [Console]::InputEncoding = $prevConsoleInputEncoding } } catch {}
    try { if ($prevConsoleOutputEncoding) { [Console]::OutputEncoding = $prevConsoleOutputEncoding } } catch {}
    $OutputEncoding = $prevOutputEncoding
}
