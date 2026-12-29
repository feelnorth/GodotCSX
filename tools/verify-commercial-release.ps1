[CmdletBinding()]
param(
    [string]$ProjectDir = "",
    [Parameter(Mandatory)][string]$OutputDir,
    [ValidateSet("slim-2d-v2", "slim-2d", "default")][string]$ModuleProfile = "slim-2d-v2",
    [int]$Jobs = 10,
    [string]$GodotEditor = $env:GODOT_EDITOR,
    [string]$ChromeExe = $env:GODOTCSX_CHROME_EXE,
    [string]$DevToolsCli = $env:GODOTCSX_WECHAT_DEVTOOLS_CLI,
    [string]$AppIdConfig = "",
    [int]$DesktopRounds = 30,
    [int]$WorkerBaseRounds = 15,
    [int]$DevToolsRounds = 5,
    [switch]$SkipUnitTests
)

$ErrorActionPreference = "Stop"
if ($PSVersionTable.PSVersion.Major -lt 7) { throw "PowerShell 7 or later is required." }

$repo = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
if (-not $ProjectDir) { $ProjectDir = Join-Path $repo "samples\commercial-2d-game" }
$projectRoot = (Resolve-Path -LiteralPath $ProjectDir).Path
$outRoot = [IO.Path]::GetFullPath($OutputDir)

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw "Node.js not found on PATH." }
$node = (Get-Command node).Source

if (-not $GodotEditor) { $GodotEditor = "D:\Godot_v4.6.2\Godot_v4.6.2-stable_win64_console.exe" }
if (-not (Test-Path -LiteralPath $GodotEditor -PathType Leaf)) { throw "Godot 4.6.2 editor not found: $GodotEditor" }

if (-not $ChromeExe) {
    $candidates = @(
        "C:\Program Files\Google\Chrome\Application\chrome.exe",
        "C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        (Join-Path $env:LOCALAPPDATA "Google\Chrome\Application\chrome.exe")
    )
    $ChromeExe = $candidates | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) } | Select-Object -First 1
}
if (-not $ChromeExe -or -not (Test-Path -LiteralPath $ChromeExe -PathType Leaf)) { throw "Chrome executable not found." }

if (-not $DevToolsCli) {
    $cliCandidates = @(
        "D:\soft\微信开发工具\微信web开发者工具\cli.bat",
        "D:\Program Files (x86)\Tencent\微信web开发者工具\cli.bat",
        "C:\Program Files (x86)\Tencent\微信web开发者工具\cli.bat",
        "C:\Program Files\Tencent\微信web开发者工具\cli.bat"
    )
    $DevToolsCli = $cliCandidates | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) } | Select-Object -First 1
}

# Preserve console codepage & encodings
if (-not ("GodotCsxConsoleCpNativeS203" -as [type])) {
    Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class GodotCsxConsoleCpNativeS203 {
    [DllImport("kernel32.dll")] public static extern uint GetConsoleCP();
    [DllImport("kernel32.dll")] public static extern uint GetConsoleOutputCP();
    [DllImport("kernel32.dll")] public static extern bool SetConsoleCP(uint wCodePageID);
    [DllImport("kernel32.dll")] public static extern bool SetConsoleOutputCP(uint wCodePageID);
}
"@ -ErrorAction SilentlyContinue
}

function Get-ConsoleHygieneSnapshot {
    $conIn = 0; $conOut = 0
    try { $conIn = [int][GodotCsxConsoleCpNativeS203]::GetConsoleCP() } catch {}
    try { $conOut = [int][GodotCsxConsoleCpNativeS203]::GetConsoleOutputCP() } catch {}
    $dotIn = 0; $dotOut = 0
    try { $dotIn = [int][Console]::InputEncoding.CodePage } catch {}
    try { $dotOut = [int][Console]::OutputEncoding.CodePage } catch {}
    $psOut = 0
    try { $psOut = [int]$OutputEncoding.CodePage } catch {}
    return [ordered]@{
        shellHost = if ($PSVersionTable.PSEdition -eq "Core") { "pwsh" } else { "powershell" }
        hasConsole = ($conIn -gt 0 -or $conOut -gt 0)
        consoleInputCodePage = $conIn
        consoleOutputCodePage = $conOut
        dotNetConsoleInputEncodingCodePage = $dotIn
        dotNetConsoleOutputEncodingCodePage = $dotOut
        psOutputEncodingCodePage = $psOut
    }
}

$consoleBeforeSnapshot = Get-ConsoleHygieneSnapshot
$prevConsoleInputEncoding = $null
$prevConsoleOutputEncoding = $null
$prevOutputEncoding = $OutputEncoding
try { $prevConsoleInputEncoding = [Console]::InputEncoding } catch {}
try { $prevConsoleOutputEncoding = [Console]::OutputEncoding } catch {}
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
try { [Console]::InputEncoding = $utf8NoBom } catch {}
try { [Console]::OutputEncoding = $utf8NoBom } catch {}
$OutputEncoding = $utf8NoBom

# Output directory protection
$allowedRoot = [IO.Path]::GetFullPath((Join-Path $repo ".generated-checks\work-orders\stage2\stage2-003"))
$normOut = $outRoot.TrimEnd('\', '/')
$normAllowed = $allowedRoot.TrimEnd('\', '/')
$isInsideAllowed = $normOut.StartsWith($normAllowed + [IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)
$isTempDir = $normOut.StartsWith([IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)
if (-not $isInsideAllowed -and -not $isTempDir) {
    throw "Refusing to write STAGE2-003 output outside .generated-checks\work-orders\stage2\stage2-003\ or system temp: $outRoot"
}
if ((Test-Path -LiteralPath $outRoot) -and (@(Get-ChildItem -LiteralPath $outRoot -Force -ErrorAction SilentlyContinue).Count -gt 0)) {
    throw "OutputDir already exists and is non-empty (refusing to overwrite historical evidence): $outRoot"
}
New-Item -ItemType Directory -Force -Path $outRoot | Out-Null

$batchId = "stage2-003-" + ([guid]::NewGuid().ToString("N").Substring(0, 12))
$chromeTempHygienePath = Join-Path $outRoot "chrome-temp-hygiene.json"
$consoleHygienePath = Join-Path $outRoot "console-hygiene.json"
$ownedChromeProfiles = [System.Collections.ArrayList]::new()
$activeOwnedChromeProfiles = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
$ownedProcessRecords = [System.Collections.ArrayList]::new()
$tempRootCanonical = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\', '/')

function Get-FreeLoopbackPort {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    $listener.Start()
    $p = ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port
    $listener.Stop()
    return $p
}

function Get-ProcessCommandLineAndStart([int]$ProcessId) {
    try {
        $p = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$ProcessId" -ErrorAction Stop
        if ($p) {
            return [ordered]@{
                found = $true
                name = [string]$p.Name
                commandLine = [string]$p.CommandLine
                creationDate = if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString("o") } else { $null }
            }
        }
    } catch {}
    return [ordered]@{ found = $false; name = $null; commandLine = $null; creationDate = $null }
}

function Register-OwnedProcess([string]$ProfileDir, [System.Diagnostics.Process]$Process, [string]$Role, [string]$ExecutableName, [string[]]$RequiredTokens) {
    if (-not $Process) { return }
    $info = Get-ProcessCommandLineAndStart -ProcessId $Process.Id
    [void]$ownedProcessRecords.Add([ordered]@{
        pid = [int]$Process.Id
        role = $Role
        profileDir = $ProfileDir
        executableName = $ExecutableName
        requiredTokens = @($RequiredTokens)
        creationDate = $info.creationDate
        terminated = $false
        verifiedExited = $false
    })
}

function New-OwnedChromeProfileDir([string]$Purpose) {
    $token = "godotcsx-s203-" + ([guid]::NewGuid().ToString("N").Substring(0, 12))
    $dir = Join-Path $tempRootCanonical $token
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    [void]$activeOwnedChromeProfiles.Add($dir)
    [void]$ownedChromeProfiles.Add([ordered]@{
        path = $dir
        purpose = $Purpose
        createdAt = [DateTime]::UtcNow.ToString("o")
        removed = $false
        survivingProcesses = 0
    })
    return $dir
}

function Stop-OwnedProcessesForProfile([string]$ProfileDir) {
    $surviving = 0
    foreach ($rec in $ownedProcessRecords) {
        if ($rec.profileDir -ne $ProfileDir) { continue }
        $procObj = Get-Process -Id $rec.pid -ErrorAction SilentlyContinue
        if (-not $procObj) {
            $rec.verifiedExited = $true
            continue
        }
        $info = Get-ProcessCommandLineAndStart -ProcessId $rec.pid
        $identityMatch = $info.found -and ($info.name -ieq $rec.executableName) -and ((-not $rec.creationDate) -or ($info.creationDate -eq $rec.creationDate))
        if ($identityMatch -and $info.commandLine) {
            foreach ($tok in $rec.requiredTokens) {
                if ($tok -and ($info.commandLine.IndexOf($tok, [System.StringComparison]::OrdinalIgnoreCase) -lt 0)) {
                    $identityMatch = $false; break
                }
            }
        }
        if ($identityMatch) {
            try { Stop-Process -Id $rec.pid -Force -ErrorAction SilentlyContinue } catch {}
            Start-Sleep -Milliseconds 150
            $still = Get-Process -Id $rec.pid -ErrorAction SilentlyContinue
            if (-not $still) { $rec.terminated = $true; $rec.verifiedExited = $true }
            else { $surviving++ }
        } else {
            $rec.verifiedExited = $true
        }
    }
    return $surviving
}

function Remove-OwnedChromeProfileDir([string]$ProfileDir, [string]$Purpose) {
    if (-not $ProfileDir) { return }
    $surviving = Stop-OwnedProcessesForProfile -ProfileDir $ProfileDir
    $removed = $false
    for ($attempt = 1; $attempt -le 8; $attempt++) {
        if (-not (Test-Path -LiteralPath $ProfileDir)) { $removed = $true; break }
        try { Remove-Item -LiteralPath $ProfileDir -Recurse -Force -ErrorAction Stop; $removed = $true; break }
        catch { Start-Sleep -Milliseconds (200 * $attempt) }
    }
    [void]$activeOwnedChromeProfiles.Remove($ProfileDir)
    foreach ($entry in $ownedChromeProfiles) {
        if ($entry.path -eq $ProfileDir) {
            $entry.removed = $removed
            $entry.survivingProcesses = $surviving
            $entry.cleanedAt = [DateTime]::UtcNow.ToString("o")
        }
    }
}

function Write-ChromeTempHygieneReport([bool]$ThrowOnWriteError = $false) {
    $leftover = 0; $survivingTotal = 0; $removedCount = 0
    foreach ($entry in $ownedChromeProfiles) {
        if ($entry.removed -and (-not (Test-Path -LiteralPath $entry.path))) { $removedCount++ } else { $leftover++ }
        $survivingTotal += [int]$entry.survivingProcesses
    }
    $summary = [ordered]@{
        generatedAt = [DateTime]::UtcNow.ToString("o")
        workOrder = "STAGE2-003"
        batchId = $batchId
        totalManagedProfiles = $ownedChromeProfiles.Count
        removedCount = $removedCount
        leftoverCount = $leftover
        survivingProcessTotal = $survivingTotal
        allCleanupSucceeded = ($leftover -eq 0 -and $survivingTotal -eq 0)
        profiles = @($ownedChromeProfiles)
    }
    try {
        $summary | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $chromeTempHygienePath -Encoding utf8
    } catch {
        if ($ThrowOnWriteError) { throw }
    }
    return $summary
}

$buildCommercialScript = Join-Path $repo "tools\build-commercial-project.ps1"
$buildPatchScript = Join-Path $repo "stage0\minigame\build-data-patch.cjs"
$serveScript = Join-Path $repo "stage0\web\serve-stage0.mjs"
$chromeRunner = Join-Path $repo "stage0\web\run-chrome-checks.mjs"
$miniGameChromeRunner = Join-Path $repo "stage0\minigame\run-minigame-chrome-checks.mjs"
$patchServerScript = Join-Path $repo "stage0\minigame\serve-data-patch-loopback.cjs"
$workflowScript = Join-Path $repo "stage0\minigame\wechat-devtools-workflow.cjs"
$diagScript = Join-Path $repo "stage0\minigame\capture-devtools-diagnostic.cjs"
$stage2003Verifier = Join-Path $repo "stage0\web\editor\verify-stage2-003.cjs"
$attributionLib = Join-Path $repo "stage0\web\startup-attribution-lib.cjs"

$ephemeralDir = Join-Path $tempRootCanonical ("godotcsx-s203-keys-" + [guid]::NewGuid().ToString("N").Substring(0, 10))
New-Item -ItemType Directory -Force -Path $ephemeralDir | Out-Null
$hygieneFinalized = $false

try {
    Write-Output "=== STAGE2-003 Commercial 2D Reference Game & Release Gate ==="
    Write-Output "BatchId=$batchId"
    Write-Output "ProjectDir=$projectRoot"
    Write-Output "OutputDir=$outRoot"
    Write-Output "ModuleProfile=$ModuleProfile DesktopRounds=$DesktopRounds WorkerBaseRounds=$WorkerBaseRounds DevToolsRounds=$DevToolsRounds"

    # Generate ephemeral Ed25519 keypair outside repo/delivery (destroyed in finally)
    $ephemeralPrivPath = Join-Path $ephemeralDir "ed25519-priv.pem"
    $ephemeralPubBase64 = (& $node -e 'const c=require("crypto"),fs=require("fs");const {publicKey,privateKey}=c.generateKeyPairSync("ed25519");fs.writeFileSync(process.argv[1],privateKey.export({type:"pkcs8",format:"pem"}),"utf8");const spki=publicKey.export({type:"spki",format:"der"});console.log(spki.subarray(spki.length-32).toString("base64"));' $ephemeralPrivPath).Trim()
    if ($LASTEXITCODE -ne 0 -or -not $ephemeralPubBase64) { throw "Failed to generate ephemeral Ed25519 keypair" }

    # Prepare LiveOps v2 hot-patch source directory (updates res://data/game-balance.json -> multiplier 2.5x, 3 waves, S2 banner)
    $patchSourceDir = Join-Path $ephemeralDir "liveops-v2-source"
    New-Item -ItemType Directory -Force -Path (Join-Path $patchSourceDir "data") | Out-Null
    @{
        configVersion = 2
        bannerLabel = "星陨先锋-S2-热更双倍半狂欢"
        goldMultiplier = 2.5
        wavesPerRun = 3
        enemiesPerWave = 2
        baseScorePerEnemy = 100
        baseGoldPerOrb = 25
    } | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $patchSourceDir "data\game-balance.json") -Encoding utf8

    # [1/7] Build commercial release package (aot-strip + slim-2d-v2 + UpdateEditorMetadata + LiveOps v2 data patch)
    Write-Output "[1/7] Building StarfallVanguard commercial release package via tools/build-commercial-project.ps1..."
    $distDir = Join-Path $outRoot "commercial-dist"
    & pwsh -NoProfile -File $buildCommercialScript `
        -ProjectDir $projectRoot `
        -OutputDir $distDir `
        -Variant aot-strip `
        -ModuleProfile $ModuleProfile `
        -GodotEditor $GodotEditor `
        -Jobs $Jobs `
        -UpdateEditorMetadata `
        -BuildDataPatchDir $patchSourceDir `
        -DataPatchVersion 2 `
        -DataPatchPrivateKey $ephemeralPrivPath `
        -DataPatchPublicKey $ephemeralPubBase64 `
        -MaxMainMB 4.0 `
        -MaxGodotSubpackageMB 3.6 `
        -MaxTotalMB 30.0
    if ($LASTEXITCODE -ne 0) { throw "build-commercial-project.ps1 failed for $projectRoot" }

    $commercialManifestPath = Join-Path $distDir "commercial-build-manifest.json"
    $commercialManifest = Get-Content -LiteralPath $commercialManifestPath -Raw | ConvertFrom-Json
    $ilReportPath = Join-Path $distDir "build-artifacts\commercial-il-strip-verified.json"
    $webDir = Join-Path $distDir "web"
    $pkgDir = Join-Path $distDir "wechat-minigame"
    $patchDir = Join-Path $distDir "data-patch"

    # [2/7] Standard Godot 4.6.2 Editor 5-scene load, export-modify, save & reopen verification (isolated copy!)
    Write-Output "[2/7] Verifying all 5 commercial .tscn scenes in standard Godot 4.6.2 Editor..."
    $editorCopyDir = Join-Path $ephemeralDir "editor-verify-project"
    Copy-Item -LiteralPath $projectRoot -Destination $editorCopyDir -Recurse -Force
    $editorVerifyPath = Join-Path $outRoot "editor-verify.json"
    $editorGdPath = Join-Path $editorCopyDir "verify_five_scenes.gd"
    @'
extends SceneTree

func _check_scene(res_path: String, mods: Dictionary) -> Dictionary:
	var packed := ResourceLoader.load(res_path, "PackedScene", ResourceLoader.CACHE_MODE_IGNORE) as PackedScene
	if packed == null:
		return { "scene": res_path, "passed": false, "error": "load_failed" }
	var root: Node = packed.instantiate()
	if root == null:
		return { "scene": res_path, "passed": false, "error": "instantiate_failed" }
	if root.get_script() == null:
		root.free()
		return { "scene": res_path, "passed": false, "error": "missing_script_proxy" }
	for key in mods.keys():
		root.set(key, mods[key])
	var save_pack := PackedScene.new()
	if save_pack.pack(root) != OK:
		root.free()
		return { "scene": res_path, "passed": false, "error": "pack_failed" }
	if ResourceSaver.save(save_pack, res_path) != OK:
		root.free()
		return { "scene": res_path, "passed": false, "error": "save_failed" }
	root.free()

	var reopened := ResourceLoader.load(res_path, "PackedScene", ResourceLoader.CACHE_MODE_IGNORE) as PackedScene
	if reopened == null:
		return { "scene": res_path, "passed": false, "error": "reopen_failed" }
	var check_root: Node = reopened.instantiate()
	if check_root == null:
		return { "scene": res_path, "passed": false, "error": "reopen_instantiate_failed" }
	if check_root.get_script() == null:
		check_root.free()
		return { "scene": res_path, "passed": false, "error": "reopen_missing_script_proxy" }
	for key in mods.keys():
		var expected = mods[key]
		var actual = check_root.get(key)
		var ok := false
		if actual == null:
			ok = false
		elif typeof(expected) == TYPE_FLOAT:
			ok = (typeof(actual) == TYPE_FLOAT or typeof(actual) == TYPE_INT) and abs(float(actual) - float(expected)) < 0.001
		elif typeof(expected) == TYPE_VECTOR2:
			ok = actual is Vector2 and actual.distance_to(expected) < 0.001
		elif typeof(expected) == TYPE_COLOR:
			ok = actual is Color and abs(actual.r - expected.r) < 0.001 and abs(actual.g - expected.g) < 0.001 and abs(actual.b - expected.b) < 0.001 and abs(actual.a - expected.a) < 0.001
		else:
			ok = (actual == expected)
		if not ok:
			check_root.free()
			return { "scene": res_path, "passed": false, "error": "mismatch_" + String(key) }
	check_root.free()
	return { "scene": res_path.trim_prefix("res://"), "passed": true, "verifiedExports": mods.keys().size() }

func _init() -> void:
	var loader_script := load("res://addons/godotcsx/csharp_loader.gd")
	if loader_script == null:
		printerr("Failed to load res://addons/godotcsx/csharp_loader.gd")
		quit(1)
		return
	loader_script.enabled = true
	var loader = loader_script.new()
	ResourceLoader.add_resource_format_loader(loader, true)
	var checks := [
		_check_scene("res://scenes/title_menu.tscn", {
			"TitleBannerText": "星陨先锋 · 编辑器复验",
			"AccentColor": Color(0.92, 0.45, 0.2, 1.0),
			"HeroPreviewOffset": Vector2(512.5, 240.25),
			"DefaultVolumePercent": 65.0,
			"EnableVfxByDefault": false,
			"TargetDifficultyTier": 3
		}),
		_check_scene("res://scenes/battle_arena.tscn", {
			"ArenaCenter": Vector2(500.0, 260.0),
			"HeroTint": Color(0.35, 0.9, 0.6, 1.0),
			"HeroMoveSpeed": 385.5,
			"PickupRadius": 42.0,
			"StartingHp": 120,
			"AutoAimEnabled": true
		}),
		_check_scene("res://scenes/enemy_unit.tscn", {
			"MoveSpeed": 118.5,
			"MaxHp": 4,
			"TintColor": Color(0.85, 0.15, 0.45, 1.0),
			"HitboxHalfSize": Vector2(18.5, 18.5)
		}),
		_check_scene("res://scenes/loot_orb.tscn", {
			"BaseGoldValue": 40,
			"OrbColor": Color(0.95, 0.72, 0.1, 1.0),
			"BobAmplitude": 6.5
		}),
		_check_scene("res://scenes/result_summary.tscn", {
			"VictoryBannerText": "商业结算验证通过",
			"HighlightColor": Color(0.4, 0.95, 0.75, 1.0),
			"MinimumClearBonus": 25
		})
	]
	var all_ok := true
	for c in checks:
		if not c.get("passed", false):
			all_ok = false
			printerr("EDITOR_SCENE_VERIFY_FAIL: " + JSON.stringify(c))
	print("GODOTCSX_FIVE_SCENE_EDITOR_VERIFY=" + JSON.stringify({ "passed": all_ok, "sceneCount": checks.size(), "scenes": checks }))
	ResourceLoader.remove_resource_format_loader(loader)
	quit(0 if all_ok else 1)
'@ | Set-Content -LiteralPath $editorGdPath -Encoding utf8

    $editorLog = Join-Path $outRoot "editor-verify.log"
    $editorOut = & $GodotEditor --headless --path $editorCopyDir --script res://verify_five_scenes.gd 2>&1
    $editorExit = $LASTEXITCODE
    $editorOut | Set-Content -LiteralPath $editorLog -Encoding utf8
    if ($editorExit -ne 0) { throw "Standard Godot 4.6.2 5-scene editor verification failed (exit $editorExit). See $editorLog" }
    $editorJsonLine = ($editorOut | Where-Object { $_ -match 'GODOTCSX_FIVE_SCENE_EDITOR_VERIFY=' } | Select-Object -First 1)
    if (-not $editorJsonLine) { throw "Missing GODOTCSX_FIVE_SCENE_EDITOR_VERIFY JSON output in $editorLog" }
    $editorObj = ($editorJsonLine -replace '^.*GODOTCSX_FIVE_SCENE_EDITOR_VERIFY=', '') | ConvertFrom-Json
    [ordered]@{
        passed = [bool]$editorObj.passed
        godotEditor = $GodotEditor
        sceneCount = [int]$editorObj.sceneCount
        scenes = @($editorObj.scenes)
        logFile = "editor-verify.log"
    } | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $editorVerifyPath -Encoding utf8
    Write-Output "  Godot 4.6.2 5-scene Editor save & reopen PASSED ($($editorObj.sceneCount)/5 scenes)"

    # [3/7] Desktop Web Chrome: 30-round 3-scene gameplay soak + real browser reload persistence
    Write-Output "[3/7] Running Desktop Web Chrome $DesktopRounds-round 3-scene soak + reload persistence..."
    $dtDir = Join-Path $outRoot "desktop-tests"
    New-Item -ItemType Directory -Force -Path $dtDir | Out-Null
    $dSoakPath = Join-Path $dtDir "desktop-soak-30.raw.json"
    $dReloadPath = Join-Path $dtDir "desktop-reload-title.raw.json"
    $desktopProfile = New-OwnedChromeProfileDir -Purpose "stage2-003-desktop-soak"
    $httpPort = Get-FreeLoopbackPort
    $srvProc = $null
    try {
        $srvProc = Start-Process -WindowStyle Hidden -FilePath $node -ArgumentList @("`"$serveScript`"", "--root", "`"$webDir`"", "--port", "$httpPort") -PassThru -RedirectStandardOutput (Join-Path $dtDir "http.log") -RedirectStandardError (Join-Path $dtDir "http.err")
        Register-OwnedProcess -ProfileDir $desktopProfile -Process $srvProc -Role "desktop-http" -ExecutableName "node.exe" -RequiredTokens @("serve-stage0.mjs", "$httpPort")
        $readySrv = $false
        for ($i = 0; $i -lt 50; $i++) {
            try { $r = Invoke-WebRequest -Uri "http://127.0.0.1:$httpPort/index.html" -Method Head -TimeoutSec 2 -ErrorAction Stop; if ($r.StatusCode -eq 200) { $readySrv = $true; break } } catch { Start-Sleep -Milliseconds 100 }
        }
        if (-not $readySrv) { throw "Loopback HTTP server did not start for Desktop Web soak" }

        $desktopSessions = @(
            @{
                name = "soak"
                url = "http://127.0.0.1:$httpPort/index.html?auto-play-rounds=$DesktopRounds&auto-play-pause-cycle=1&auto-play-reset-save=1"
                out = $dSoakPath
                waitMarker = "GODOTCSX_COMMERCIAL_RELEASE_COMPLETE=PASS"
                timeoutMs = 180000
                log = "chrome-soak.log"
            },
            @{
                name = "reload"
                url = "http://127.0.0.1:$httpPort/index.html"
                out = $dReloadPath
                waitMarker = "GODOTCSX_GAME_TITLE=PASS"
                timeoutMs = 60000
                log = "chrome-reload.log"
            }
        )
        foreach ($ds in $desktopSessions) {
            $cdpPort = Get-FreeLoopbackPort
            $chromeProc = $null
            try {
                $chromeProc = Start-Process -WindowStyle Hidden -FilePath $chromeExe -ArgumentList @(
                    "--headless=new", "--no-first-run", "--no-default-browser-check",
                    "--disable-background-networking", "--disable-extensions", "--enable-unsafe-swiftshader",
                    "--remote-debugging-port=$cdpPort", "--user-data-dir=`"$desktopProfile`"", "about:blank"
                ) -PassThru
                Register-OwnedProcess -ProfileDir $desktopProfile -Process $chromeProc -Role "chrome-desktop-$($ds.name)" -ExecutableName "chrome.exe" -RequiredTokens @("--remote-debugging-port=$cdpPort", $desktopProfile)
                $cdpReady = $false
                for ($i = 0; $i -lt 80; $i++) {
                    try { $v = Invoke-RestMethod -Uri "http://127.0.0.1:$cdpPort/json/version" -TimeoutSec 2 -ErrorAction Stop; if ($v.Browser) { $cdpReady = $true; break } } catch { Start-Sleep -Milliseconds 100 }
                }
                if (-not $cdpReady) { throw "Chrome CDP not ready for desktop $($ds.name)" }
                $cOut = & $node $chromeRunner --route "net10-aot-strip-eh-js" --url $ds.url --output $ds.out --artifact-directory $webDir --chrome-endpoint "http://127.0.0.1:$cdpPort" --timeout-ms "$($ds.timeoutMs)" --aot-strip --commercial --wait-marker $ds.waitMarker 2>&1
                $cOut | Set-Content -LiteralPath (Join-Path $dtDir $ds.log) -Encoding utf8
                if ($LASTEXITCODE -ne 0) { throw "Desktop Web $($ds.name) failed (see $($ds.log))" }
            } finally {
                if ($chromeProc -and -not $chromeProc.HasExited) { Stop-Process -Id $chromeProc.Id -Force -ErrorAction SilentlyContinue }
                Start-Sleep -Milliseconds 500
            }
        }
    } finally {
        if ($srvProc -and -not $srvProc.HasExited) { Stop-Process -Id $srvProc.Id -Force -ErrorAction SilentlyContinue }
        Remove-OwnedChromeProfileDir -ProfileDir $desktopProfile -Purpose "stage2-003-desktop-soak"
    }
    Write-Output "  Desktop Web $DesktopRounds-round soak + reload persistence PASSED"

    # [4/7] Chrome Mini-Game Worker: 15-round base + lifecycle + LiveOps v2 hot-patch + tampered sig + cross-package fingerprint mismatch
    Write-Output "[4/7] Running Chrome Mini-Game Worker $WorkerBaseRounds-round soak + LiveOps v2 hot-patch + fail-closed checks..."
    $wkDir = Join-Path $outRoot "worker-tests"
    New-Item -ItemType Directory -Force -Path $wkDir | Out-Null
    $storageFile = Join-Path $wkDir "minigame-storage.json"
    $wBasePath = Join-Path $wkDir "worker-base-15.raw.json"
    $wPatchV2Path = Join-Path $wkDir "worker-patched-v2.raw.json"
    $wTamperedPath = Join-Path $wkDir "worker-tampered-sig.raw.json"
    $wMismatchPath = Join-Path $wkDir "worker-mismatch-fp.raw.json"

    # Tampered signature patch (flip signature byte)
    $tamperedPatchDir = Join-Path $ephemeralDir "patch-v2-tampered"
    Copy-Item -LiteralPath $patchDir -Destination $tamperedPatchDir -Recurse -Force
    $tManPath = Join-Path $tamperedPatchDir "patch-manifest.json"
    $tMan = Get-Content -LiteralPath $tManPath -Raw | ConvertFrom-Json
    $sigChars = $tMan.signature.ToCharArray()
    $sigChars[0] = if ($sigChars[0] -eq 'A') { 'B' } else { 'A' }
    $tMan.signature = -join $sigChars
    $tMan | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $tManPath -Encoding utf8

    # Cross-package fingerprint mismatch patch (valid signature, wrong baseRuntimePayloadFingerprint)
    $mismatchPatchDir = Join-Path $ephemeralDir "patch-v2-mismatch-fp"
    $null = & $node $buildPatchScript `
        --source-dir $patchSourceDir `
        --output-dir $mismatchPatchDir `
        --patch-version 2 `
        --base-fingerprint ("a" * 64) `
        --private-key $ephemeralPrivPath
    if ($LASTEXITCODE -ne 0) { throw "Failed to build cross-package fingerprint mismatch test patch" }

    $wkProfile = New-OwnedChromeProfileDir -Purpose "stage2-003-worker-soak"
    $wkHttpPort = Get-FreeLoopbackPort
    $validPatchPort = Get-FreeLoopbackPort
    $tamperedPatchPort = Get-FreeLoopbackPort
    $mismatchPatchPort = Get-FreeLoopbackPort
    $wkSrv = $null; $validPatchSrv = $null; $tamperedPatchSrv = $null; $mismatchPatchSrv = $null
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

        $validPatchSrv = Start-Process -WindowStyle Hidden -FilePath $node -ArgumentList @("`"$patchServerScript`"", "--patch-dir", "`"$patchDir`"", "--port", "$validPatchPort") -PassThru -RedirectStandardOutput (Join-Path $wkDir "patch-v2.log") -RedirectStandardError (Join-Path $wkDir "patch-v2.err")
        Register-OwnedProcess -ProfileDir $wkProfile -Process $validPatchSrv -Role "patch-v2-http" -ExecutableName "node.exe" -RequiredTokens @("serve-data-patch-loopback.cjs", "$validPatchPort")

        $tamperedPatchSrv = Start-Process -WindowStyle Hidden -FilePath $node -ArgumentList @("`"$patchServerScript`"", "--patch-dir", "`"$tamperedPatchDir`"", "--port", "$tamperedPatchPort") -PassThru -RedirectStandardOutput (Join-Path $wkDir "patch-tampered.log") -RedirectStandardError (Join-Path $wkDir "patch-tampered.err")
        Register-OwnedProcess -ProfileDir $wkProfile -Process $tamperedPatchSrv -Role "patch-tampered-http" -ExecutableName "node.exe" -RequiredTokens @("serve-data-patch-loopback.cjs", "$tamperedPatchPort")

        $mismatchPatchSrv = Start-Process -WindowStyle Hidden -FilePath $node -ArgumentList @("`"$patchServerScript`"", "--patch-dir", "`"$mismatchPatchDir`"", "--port", "$mismatchPatchPort") -PassThru -RedirectStandardOutput (Join-Path $wkDir "patch-mismatch.log") -RedirectStandardError (Join-Path $wkDir "patch-mismatch.err")
        Register-OwnedProcess -ProfileDir $wkProfile -Process $mismatchPatchSrv -Role "patch-mismatch-http" -ExecutableName "node.exe" -RequiredTokens @("serve-data-patch-loopback.cjs", "$mismatchPatchPort")

        $readyAll = $false
        for ($i = 0; $i -lt 50; $i++) {
            try {
                $r1 = Invoke-WebRequest -Uri "http://127.0.0.1:$wkHttpPort/chrome-host-smoke.html" -Method Head -TimeoutSec 2 -ErrorAction Stop
                $r2 = Invoke-WebRequest -Uri "http://127.0.0.1:$validPatchPort/patch-manifest.json" -Method Get -TimeoutSec 2 -ErrorAction Stop
                $r3 = Invoke-WebRequest -Uri "http://127.0.0.1:$tamperedPatchPort/patch-manifest.json" -Method Get -TimeoutSec 2 -ErrorAction Stop
                $r4 = Invoke-WebRequest -Uri "http://127.0.0.1:$mismatchPatchPort/patch-manifest.json" -Method Get -TimeoutSec 2 -ErrorAction Stop
                if ($r1.StatusCode -eq 200 -and $r2.StatusCode -eq 200 -and $r3.StatusCode -eq 200 -and $r4.StatusCode -eq 200) { $readyAll = $true; break }
            } catch { Start-Sleep -Milliseconds 100 }
        }
        if (-not $readyAll) { throw "Loopback servers for Chrome Worker tests did not start" }

        $workerRuns = @(
            @{ name = "w1-base-15"; out = $wBasePath; workerFile = "w1-base-15.worker.json"; rounds = $WorkerBaseRounds; reset = $true; lifecycle = $true; patchUrl = ""; timeoutMs = 150000 },
            @{ name = "w2-patched-v2"; out = $wPatchV2Path; workerFile = "w2-patched-v2.worker.json"; rounds = 2; reset = $false; lifecycle = $false; patchUrl = "http://127.0.0.1:$validPatchPort/patch-manifest.json"; timeoutMs = 90000 },
            @{ name = "w3-tampered-sig"; out = $wTamperedPath; workerFile = "w3-tampered-sig.worker.json"; rounds = 1; reset = $false; lifecycle = $false; patchUrl = "http://127.0.0.1:$tamperedPatchPort/patch-manifest.json"; timeoutMs = 90000 },
            @{ name = "w4-mismatch-fp"; out = $wMismatchPath; workerFile = "w4-mismatch-fp.worker.json"; rounds = 1; reset = $false; lifecycle = $false; patchUrl = "http://127.0.0.1:$mismatchPatchPort/patch-manifest.json"; timeoutMs = 90000 }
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
                if (-not $cdpReady) { throw "Chrome CDP not ready for worker $($wr.name)" }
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
                    "--timeout-ms", "$($wr.timeoutMs)",
                    "--aot-strip",
                    "--commercial",
                    "--auto-play-rounds", "$($wr.rounds)",
                    "--wait-marker", "GODOTCSX_COMMERCIAL_RELEASE_COMPLETE=PASS"
                )
                if ($wr.reset) { $rArgs += "--auto-play-reset-save" }
                if ($wr.lifecycle) { $rArgs += "--trigger-lifecycle" }
                if ($wr.patchUrl) { $rArgs += @("--data-patch-url", $wr.patchUrl, "--data-patch-pubkey", $ephemeralPubBase64) }
                $wOut = & $node @rArgs 2>&1
                $wOut | Set-Content -LiteralPath (Join-Path $wkDir "$($wr.name).log") -Encoding utf8
                if ($LASTEXITCODE -ne 0) { throw "Chrome Worker $($wr.name) failed (see $($wr.name).log)" }
            } finally {
                if ($chromeProc -and -not $chromeProc.HasExited) { Stop-Process -Id $chromeProc.Id -Force -ErrorAction SilentlyContinue }
                Start-Sleep -Milliseconds 400
            }
        }
    } finally {
        if ($mismatchPatchSrv -and -not $mismatchPatchSrv.HasExited) { Stop-Process -Id $mismatchPatchSrv.Id -Force -ErrorAction SilentlyContinue }
        if ($tamperedPatchSrv -and -not $tamperedPatchSrv.HasExited) { Stop-Process -Id $tamperedPatchSrv.Id -Force -ErrorAction SilentlyContinue }
        if ($validPatchSrv -and -not $validPatchSrv.HasExited) { Stop-Process -Id $validPatchSrv.Id -Force -ErrorAction SilentlyContinue }
        if ($wkSrv -and -not $wkSrv.HasExited) { Stop-Process -Id $wkSrv.Id -Force -ErrorAction SilentlyContinue }
        Remove-OwnedChromeProfileDir -ProfileDir $wkProfile -Purpose "stage2-003-worker-soak"
    }
    Write-Output "  Chrome Mini-Game Worker $WorkerBaseRounds-round soak + LiveOps v2 + fail-closed PASSED"

    # [5/7] Real Local WeChat DevTools IDE >= 5-round commercial soak
    Write-Output "[5/7] Running local WeChat DevTools IDE $DevToolsRounds-round commercial soak..."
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
                "--commercial", "--auto-play-rounds", "$DevToolsRounds", "--auto-play-reset-save",
                "--wait-marker", "GODOTCSX_COMMERCIAL_RELEASE_COMPLETE=PASS",
                "--label", "stage2-003-commercial-soak", "--timeout-ms", "120000", "--cli-path", $DevToolsCli
            )
            if ($AppIdConfig) { $capArgs += @("--appid-config", $AppIdConfig) }
            $capRaw = & $node @capArgs
            if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools commercial soak capture exited $LASTEXITCODE" }
            $capInfo = ($capRaw -join "`n") | ConvertFrom-Json
            if ($capInfo.completionStatus -ne "complete" -and $capInfo.failureCategory -eq "environment_timeout") {
                Start-Sleep -Seconds 4
                $capRaw = & $node @capArgs
                if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools retry capture exited $LASTEXITCODE" }
                $capInfo = ($capRaw -join "`n") | ConvertFrom-Json
            }
            if ($capInfo.completionStatus -ne "complete") {
                throw "WeChat DevTools commercial soak did not complete: status=$($capInfo.completionStatus) reason=$($capInfo.failureReason)"
            }
            $capObj = Get-Content -LiteralPath $capInfo.outPath -Raw | ConvertFrom-Json
            $devtoolsResultObj = [ordered]@{
                status = "passed"
                runId = $capInfo.runId
                captureFile = ([IO.Path]::GetRelativePath($outRoot, $capInfo.outPath)).Replace('\', '/')
                lines = @($capObj.lines)
            }
            Write-Output "  WeChat DevTools $DevToolsRounds-round commercial soak PASSED (runId=$($capInfo.runId))"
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

        $editorTestsDir = Join-Path $repo "stage0\web\editor"
        $testFiles = @(Get-ChildItem -LiteralPath $editorTestsDir -Filter "*.test.cjs" | Sort-Object Name | ForEach-Object { $_.FullName })
        $realOut = & $node --test --test-concurrency=4 @testFiles 2>&1
        $realExit = $LASTEXITCODE
        $realOut | Set-Content -LiteralPath $realLogPath -Encoding utf8

        $clockHelper = Join-Path $editorTestsDir "test-clock-plus30d.cjs"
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

    # [7/7] Hygiene, independent STAGE2-003 release gate verification, acceptance.json & output-hashes.json
    Write-Output "[7/7] Verifying complete STAGE2-003 commercial release gate..."
    $hygieneSummary = Write-ChromeTempHygieneReport -ThrowOnWriteError $true
    if (-not $hygieneSummary.allCleanupSucceeded) {
        throw "Chrome temp hygiene failed: leftover=$($hygieneSummary.leftoverCount), surviving=$($hygieneSummary.survivingProcessTotal)"
    }
    if ($activeOwnedChromeProfiles.Count -eq 0) { $hygieneFinalized = $true }

    if ($consoleBeforeSnapshot.hasConsole) {
        try { if ($consoleBeforeSnapshot.consoleInputCodePage -gt 0) { [void][GodotCsxConsoleCpNativeS203]::SetConsoleCP([uint32]$consoleBeforeSnapshot.consoleInputCodePage) } } catch {}
        try { if ($consoleBeforeSnapshot.consoleOutputCodePage -gt 0) { [void][GodotCsxConsoleCpNativeS203]::SetConsoleOutputCP([uint32]$consoleBeforeSnapshot.consoleOutputCodePage) } } catch {}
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
        workOrder = "STAGE2-003"
        restoredMatch = $consoleRestoredOk
        before = $consoleBeforeSnapshot
        after = $consoleAfterSnapshot
    } | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $consoleHygienePath -Encoding utf8

    $regJsonPath = Join-Path $outRoot "stage2-003-regressions.tmp.json"
    $regSummary | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $regJsonPath -Encoding utf8
    $s3VerPath = Join-Path $outRoot "stage2-003-verified.json"
    $s3VerRaw = & $node $stage2003Verifier check-delivery `
        --build-manifest $commercialManifestPath `
        --il-report $ilReportPath `
        --editor-verify $editorVerifyPath `
        --desktop-soak $dSoakPath `
        --desktop-reload $dReloadPath `
        --worker-base $wBasePath `
        --worker-patched-v2 $wPatchV2Path `
        --worker-tampered-sig $wTamperedPath `
        --worker-mismatch-fp $wMismatchPath `
        --devtools-soak $devtoolsResultPath `
        --regressions $regJsonPath `
        --chrome-hygiene $chromeTempHygienePath `
        --console-hygiene $consoleHygienePath
    Remove-Item -LiteralPath $regJsonPath -Force -ErrorAction SilentlyContinue
    if ($LASTEXITCODE -ne 0) { throw "verify-stage2-003.cjs check-delivery failed!" }
    ($s3VerRaw -join "`n") | Set-Content -LiteralPath $s3VerPath -Encoding utf8
    $s3VerObj = ($s3VerRaw -join "`n") | ConvertFrom-Json

    $acceptance = [ordered]@{
        schema = 1
        workOrder = "STAGE2-003"
        generatedAt = [DateTime]::UtcNow.ToString("o")
        passed = [bool]$s3VerObj.passed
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
        desktop = $s3VerObj.desktop
        worker = $s3VerObj.worker
        devtools = [ordered]@{
            status = $devtoolsResultObj.status
            reason = if ($devtoolsResultObj.status -eq "blocked") { $devtoolsResultObj.reason } else { $null }
            runId = if ($devtoolsResultObj.status -eq "passed") { $devtoolsResultObj.runId } else { $null }
            verified = $s3VerObj.devtools
        }
        regressions = $regSummary
        chromeTempHygiene = [ordered]@{
            totalManagedProfiles = $hygieneSummary.totalManagedProfiles
            removedCount = $hygieneSummary.removedCount
            leftoverCount = $hygieneSummary.leftoverCount
            survivingProcessTotal = $hygieneSummary.survivingProcessTotal
            allCleanupSucceeded = $hygieneSummary.allCleanupSucceeded
        }
        consoleHygiene = [ordered]@{
            restoredMatch = $consoleRestoredOk
        }
    }
    $acceptancePath = Join-Path $outRoot "acceptance.json"
    $acceptance | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $acceptancePath -Encoding utf8

    # Generate output-hashes.json
    $hashesPath = Join-Path $outRoot "output-hashes.json"
    $hashEntries = [System.Collections.ArrayList]::new()
    Get-ChildItem -LiteralPath $outRoot -Recurse -File | Sort-Object FullName | ForEach-Object {
        if ($_.FullName -eq $hashesPath) { return }
        $rel = ([IO.Path]::GetRelativePath($outRoot, $_.FullName)).Replace('\', '/')
        $h = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
        [void]$hashEntries.Add([ordered]@{
            path = $rel
            bytes = [long]$_.Length
            sizeMB = [Math]::Round($_.Length / 1048576.0, 4)
            sha256 = $h
        })
    }
    [ordered]@{
        generatedAt = [DateTime]::UtcNow.ToString("o")
        workOrder = "STAGE2-003"
        fileCount = $hashEntries.Count
        files = @($hashEntries)
    } | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $hashesPath -Encoding utf8

    Write-Output "=== STAGE2-003 COMMERCIAL RELEASE GATE PASSED ==="
    Write-Output "Acceptance=$acceptancePath"
} finally {
    if ($ephemeralDir -and (Test-Path -LiteralPath $ephemeralDir)) {
        Remove-Item -LiteralPath $ephemeralDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    foreach ($remaining in @($activeOwnedChromeProfiles)) {
        Remove-OwnedChromeProfileDir -ProfileDir $remaining -Purpose "finally-fallback"
    }
    if (-not $hygieneFinalized -and (Test-Path -LiteralPath $outRoot)) {
        [void](Write-ChromeTempHygieneReport -ThrowOnWriteError $false)
    }
    if ($consoleBeforeSnapshot.hasConsole) {
        try { if ($consoleBeforeSnapshot.consoleInputCodePage -gt 0) { [void][GodotCsxConsoleCpNativeS203]::SetConsoleCP([uint32]$consoleBeforeSnapshot.consoleInputCodePage) } } catch {}
        try { if ($consoleBeforeSnapshot.consoleOutputCodePage -gt 0) { [void][GodotCsxConsoleCpNativeS203]::SetConsoleOutputCP([uint32]$consoleBeforeSnapshot.consoleOutputCodePage) } } catch {}
    }
    try { if ($prevConsoleInputEncoding) { [Console]::InputEncoding = $prevConsoleInputEncoding } } catch {}
    try { if ($prevConsoleOutputEncoding) { [Console]::OutputEncoding = $prevConsoleOutputEncoding } } catch {}
    $OutputEncoding = $prevOutputEncoding
}
