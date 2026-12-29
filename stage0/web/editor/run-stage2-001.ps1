[CmdletBinding()]
param(
    [string]$OutputDir = ".generated-checks/work-orders/stage2/stage2-001/implementation-01",
    [ValidateSet("slim-2d-v2", "slim-2d")][string]$ModuleProfile = "slim-2d-v2",
    [string]$GodotEditor = $env:GODOT_EDITOR,
    [string]$DevToolsCli = "D:\soft\微信开发工具\微信web开发者工具\cli.bat",
    [string]$AppIdConfig = "",
    [string]$AudioFile = "",
    [int]$Jobs = 10,
    [switch]$ResumeBuild,
    [switch]$SkipUnitTests
)

$ErrorActionPreference = "Stop"
if ($PSVersionTable.PSVersion.Major -lt 7) { throw "PowerShell 7 or later is required." }

$repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..\..")).Path
$node = (Get-Command node).Source
$pwsh = Join-Path $PSHOME "pwsh.exe"
$runnerHygieneLib = Join-Path $repo "stage0\web\runner-hygiene-lib.cjs"
$attributionLib = Join-Path $repo "stage0\web\startup-attribution-lib.cjs"
$stage1004Runner = Join-Path $PSScriptRoot "run-stage1-004.ps1"
$stage1015Verifier = Join-Path $PSScriptRoot "verify-stage1-015.cjs"
$stage2001Verifier = Join-Path $PSScriptRoot "verify-stage2-001.cjs"
$scriptBenchVerifier = Join-Path $PSScriptRoot "verify-script-benchmark.cjs"
$miniGamePackager = Join-Path $repo "stage0\minigame\build-wechat-minigame.cjs"
$miniGameChromeRunner = Join-Path $repo "stage0\minigame\run-minigame-chrome-checks.mjs"
$miniGameVerifier = Join-Path $PSScriptRoot "verify-minigame-smoke.cjs"
$workflowScript = Join-Path $repo "stage0\minigame\wechat-devtools-workflow.cjs"
$diagScript = Join-Path $repo "stage0\minigame\capture-devtools-diagnostic.cjs"
$serveScript = Join-Path $repo "stage0\web\serve-stage0.mjs"
$chromeRunner = Join-Path $repo "stage0\web\run-chrome-checks.mjs"
$chromeExe = "C:\Program Files\Google\Chrome\Application\chrome.exe"

if (-not $GodotEditor) { $GodotEditor = "D:\Godot_v4.6.2\Godot_v4.6.2-stable_win64_console.exe" }
if (-not $AudioFile) { $AudioFile = Join-Path $repo "stage0\minigame\assets\stage1-test-cue.wav" }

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

function Assert-SafeStage2001OutputDir([string]$CandidateOutRoot, [string]$RepoRoot) {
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
    # Protect ALL Stage 1 archived work-order directories (stage1-007 through stage1-018) strictly read-only.
    $stage1Root = Join-Path $canonRepo ".generated-checks\work-orders\stage1"
    foreach ($n in 7..18) {
        $p = Join-Path $stage1Root ("stage1-{0:D3}" -f $n)
        if (Test-PathWithinOrEqual -BaseDir $p -CandidatePath $canonOut) {
            throw "Refusing to write inside read-only archived Stage 1 directory: $p"
        }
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
            "acceptance.json", "acceptance-package", "acceptance-preflight.json", "binding-subset.json",
            "build", "chrome-minigame-worker", "chrome-temp-hygiene.json", "console-hygiene.json",
            "desktop-stage1-015-verified.json", "devtools-launch.log", "devtools-probe",
            "devtools-result.json", "devtools-runtime-verified.json", "devtools-stage1-015-verified.json",
            "diagnostic-runs", "managed-il-verified.json", "output-hashes.json", "repackage.log",
            "REPORT.md", "script-benchmark", "stage2-001-verified.json", "tests-regression.log",
            "unit-tests-plus30d-clock.log", "unit-tests-real-clock.log", "worker-stage1-015-verified.json"
        )
        foreach ($entry in (Get-ChildItem -LiteralPath $canonOut -Force -ErrorAction SilentlyContinue)) {
            if ($allowedRootEntries -notcontains $entry.Name) {
                throw "Refusing OutputDir containing unrecognized entry '$($entry.Name)': $canonOut"
            }
        }
    }
}

$outRoot = [IO.Path]::GetFullPath($OutputDir, $repo)
Assert-SafeStage2001OutputDir -CandidateOutRoot $outRoot -RepoRoot $repo

# Save Windows console input/output code pages & encodings for restoration on exit.
if (-not ([System.Management.Automation.PSTypeName]'GodotCsxConsoleCpNativeS201').Type) {
    Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class GodotCsxConsoleCpNativeS201 {
    [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
    [DllImport("kernel32.dll")] public static extern uint GetConsoleCP();
    [DllImport("kernel32.dll")] public static extern uint GetConsoleOutputCP();
    [DllImport("kernel32.dll")] public static extern bool SetConsoleCP(uint wCodePageID);
    [DllImport("kernel32.dll")] public static extern bool SetConsoleOutputCP(uint wCodePageID);
}
"@
}

function Get-ConsoleHygieneSnapshot {
    $hwnd = [IntPtr]::Zero; $inCp = [uint32]0; $outCp = [uint32]0
    try {
        $hwnd = [GodotCsxConsoleCpNativeS201]::GetConsoleWindow()
        $inCp = [GodotCsxConsoleCpNativeS201]::GetConsoleCP()
        $outCp = [GodotCsxConsoleCpNativeS201]::GetConsoleOutputCP()
    } catch {}
    $dnIn = 0; $dnOut = 0
    try { $dnIn = [Console]::InputEncoding.CodePage } catch {}
    try { $dnOut = [Console]::OutputEncoding.CodePage } catch {}
    return [ordered]@{
        capturedAt = [DateTime]::UtcNow.ToString("o")
        shellHost = if ($env:MSYSTEM) { "GitBash($($env:MSYSTEM))->pwsh" } else { "pwsh" }
        hasConsole = ($hwnd -ne [IntPtr]::Zero -or $inCp -gt 0 -or $outCp -gt 0)
        consoleInputCodePage = [int]$inCp
        consoleOutputCodePage = [int]$outCp
        dotNetConsoleInputEncodingCodePage = $dnIn
        dotNetConsoleOutputEncodingCodePage = $dnOut
        psOutputEncodingCodePage = if ($OutputEncoding) { $OutputEncoding.CodePage } else { 0 }
    }
}

$consoleBeforeSnapshot = Get-ConsoleHygieneSnapshot
$prevConsoleInputEncoding = try { [Console]::InputEncoding } catch { $null }
$prevConsoleOutputEncoding = try { [Console]::OutputEncoding } catch { $null }
$prevOutputEncoding = $OutputEncoding

$ownerRunId = "stage2-001-" + [guid]::NewGuid().ToString("N")
$batchId = "stage2-001-" + [guid]::NewGuid().ToString("N").Substring(0, 12)
$chromeTempHygienePath = Join-Path $outRoot "chrome-temp-hygiene.json"
$consoleHygienePath = Join-Path $outRoot "console-hygiene.json"
$chromeTempHygieneRecords = [System.Collections.Generic.List[object]]::new()
$activeOwnedChromeProfiles = @{}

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
    $raw = & $node $runnerHygieneLib create-temp --prefix "godotcsx-s201-chrome-" --owner-run-id $ownerRunId --purpose $Purpose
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
        workOrder = "STAGE2-001"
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

$hygieneFinalized = $false
try {
    New-Item -ItemType Directory -Force -Path $outRoot | Out-Null
    Write-Output "=== STAGE2-001 Commercial 2D Gameplay, UI & [Export] SDK Acceptance Runner ==="
    Write-Output "BatchId=$batchId"
    Write-Output "OutputDir=$outRoot"
    Write-Output "ModuleProfile=$ModuleProfile"

    # Step 0: Verify ABI binding subset & slim-2d-v2 compatibility
    Write-Output "[1/7] Checking ABI slot stability (0..37) and slim-2d-v2 class compatibility..."
    $bindingSubsetPath = Join-Path $outRoot "binding-subset.json"
    $subsetRaw = & $node $stage2001Verifier check-subset
    if ($LASTEXITCODE -ne 0) { throw "verify-stage2-001.cjs check-subset failed" }
    ($subsetRaw -join "`n") | Set-Content -LiteralPath $bindingSubsetPath -Encoding utf8
    $subsetObj = ($subsetRaw -join "`n") | ConvertFrom-Json
    Write-Output "  ABI slots OK: frozen=$($subsetObj.frozenStage1SlotCount), total=$($subsetObj.totalMethodCount), classes=$($subsetObj.boundClassCount)"

    # Step 1: Standard Godot 4.6.2 Editor save/reopen + slim-2d-v2 -MiniGameHost baseline-aot-strip build & Desktop Web smoke
    Write-Output "[2/7] Building slim-2d-v2 -MiniGameHost baseline-aot-strip (Editor + Managed + SCons + Desktop Web Chrome)..."
    $buildRoot = Join-Path $outRoot "build"
    $buildArgs = @(
        "-NoProfile", "-File", $stage1004Runner,
        "-EvidenceRoot", $buildRoot,
        "-ModuleProfile", $ModuleProfile,
        "-MiniGameHost",
        "-Jobs", "$Jobs",
        "-Cases", "baseline-aot-strip"
    )
    if ($GodotEditor) { $buildArgs += @("-GodotEditor", $GodotEditor) }
    if ($ResumeBuild) { $buildArgs += "-Resume" }
    & $pwsh @buildArgs
    if ($LASTEXITCODE -ne 0) { throw "STAGE2-001 baseline-aot-strip build/desktop verification failed." }

    $caseState = Get-Content -LiteralPath (Join-Path $buildRoot "baseline-aot-strip\case-state.json") -Raw | ConvertFrom-Json
    if ($caseState.status -ne "passed") { throw "baseline-aot-strip did not pass: $($caseState.status)" }
    $runDir = $caseState.run
    $webDir = Join-Path $runDir "web"
    $desktopVerifiedPath = Join-Path $runDir "verified.json"
    $desktopSmokePath = Join-Path $runDir "chrome-smoke.json"
    $buildManifestPath = Join-Path $runDir "build-manifest.json"
    $templateHashesPath = Join-Path $runDir "template-hashes.json"
    $buildManifestObj = Get-Content -LiteralPath $buildManifestPath -Raw | ConvertFrom-Json
    $expectedAotCount = @($buildManifestObj.aotModules).Count

    # Verify Stage 1-015 normal suite on Desktop Web smoke
    $desktopStage1015Path = Join-Path $outRoot "desktop-stage1-015-verified.json"
    $d15Raw = & $node $stage1015Verifier normal $desktopSmokePath "desktop-web"
    if ($LASTEXITCODE -ne 0) { throw "verify-stage1-015.cjs normal failed on Desktop Web" }
    ($d15Raw -join "`n") | Set-Content -LiteralPath $desktopStage1015Path -Encoding utf8

    # Verify Stage 2-001 11-type zero-IL strip gate on GodotCSX.Stage0.Managed.dll
    $managedIlPath = Join-Path $outRoot "managed-il-verified.json"
    $managedDllPath = Join-Path $runDir "managed\GodotCSX.Stage0.Managed.dll"
    $managedTokenPath = Join-Path $runDir "generated\aot-trim-tokens\GodotCSX_Stage0_Managed_dll_compiled_methods.txt"
    $ilRaw = & $node $stage2001Verifier check-managed-il $managedDllPath $managedTokenPath
    if ($LASTEXITCODE -ne 0) { throw "verify-stage2-001.cjs check-managed-il failed" }
    ($ilRaw -join "`n") | Set-Content -LiteralPath $managedIlPath -Encoding utf8
    Write-Output "  Desktop Web + 11-type zero-IL strip gate PASSED"

    # Step 2: 1,000-node --script-benchmark with steady-state allocation verification (0.000000 MB/frame)
    Write-Output "[3/7] Running 1,000-node --script-benchmark on Desktop Web..."
    $benchDir = Join-Path $outRoot "script-benchmark"
    New-Item -ItemType Directory -Force -Path $benchDir | Out-Null
    $benchRawPath = Join-Path $benchDir "chrome-script-benchmark.json"
    $benchVerifiedPath = Join-Path $benchDir "script-benchmark-verified.json"
    $benchAllocVerifiedPath = Join-Path $benchDir "script-benchmark-alloc-verified.json"
    $benchProfile = New-OwnedChromeProfileDir -Purpose "stage2-001-script-benchmark"
    $httpPort = Get-FreeLoopbackPort
    $cdpPort = Get-FreeLoopbackPort
    $srvProc = $null; $chromeProc = $null
    try {
        $srvProc = Start-Process -WindowStyle Hidden -FilePath $node -ArgumentList @("`"$serveScript`"", "--root", "`"$webDir`"", "--port", "$httpPort") -PassThru -RedirectStandardOutput (Join-Path $benchDir "http.log") -RedirectStandardError (Join-Path $benchDir "http.err")
        Register-OwnedProcess -ProfileDir $benchProfile -Process $srvProc -Role "http-server" -ExecutableName "node.exe" -RequiredTokens @("serve-stage0.mjs", "$httpPort")
        $readySrv = $false
        for ($i = 0; $i -lt 50; $i++) {
            try { $r = Invoke-WebRequest -Uri "http://127.0.0.1:$httpPort/index.html" -Method Head -TimeoutSec 2 -ErrorAction Stop; if ($r.StatusCode -eq 200) { $readySrv = $true; break } } catch { Start-Sleep -Milliseconds 100 }
        }
        if (-not $readySrv) { throw "Loopback HTTP server did not start for script benchmark" }

        $chromeProc = Start-Process -WindowStyle Hidden -FilePath $chromeExe -ArgumentList @(
            "--headless=new", "--no-first-run", "--no-default-browser-check",
            "--disable-background-networking", "--disable-extensions", "--enable-unsafe-swiftshader",
            "--remote-debugging-port=$cdpPort", "--user-data-dir=`"$benchProfile`"", "about:blank"
        ) -PassThru
        Register-OwnedProcess -ProfileDir $benchProfile -Process $chromeProc -Role "chrome-headless" -ExecutableName "chrome.exe" -RequiredTokens @("--remote-debugging-port=$cdpPort", $benchProfile)
        $cdpReady = $false
        for ($i = 0; $i -lt 80; $i++) {
            try { $v = Invoke-RestMethod -Uri "http://127.0.0.1:$cdpPort/json/version" -TimeoutSec 2 -ErrorAction Stop; if ($v.Browser) { $cdpReady = $true; break } } catch { Start-Sleep -Milliseconds 100 }
        }
        if (-not $cdpReady) { throw "Chrome CDP did not become ready for script benchmark" }

        $bOut = & $node $chromeRunner --route "net10-aot-strip-eh-js" --url "http://127.0.0.1:$httpPort/index.html" --output $benchRawPath --artifact-directory $webDir --chrome-endpoint "http://127.0.0.1:$cdpPort" --timeout-ms 120000 --aot-strip --script-benchmark 2>&1
        $bOut | Set-Content -LiteralPath (Join-Path $benchDir "chrome-benchmark.log") -Encoding utf8
        if ($LASTEXITCODE -ne 0) { throw "Chrome 1,000-node script benchmark failed" }
    } finally {
        if ($chromeProc -and -not $chromeProc.HasExited) { Stop-Process -Id $chromeProc.Id -Force -ErrorAction SilentlyContinue }
        if ($srvProc -and -not $srvProc.HasExited) { Stop-Process -Id $srvProc.Id -Force -ErrorAction SilentlyContinue }
        Remove-OwnedChromeProfileDir -ProfileDir $benchProfile -Purpose "stage2-001-script-benchmark"
    }
    $bvRaw = & $node $scriptBenchVerifier $benchRawPath "net10-aot-strip-eh-js" "$expectedAotCount"
    if ($LASTEXITCODE -ne 0) { throw "verify-script-benchmark.cjs failed" }
    ($bvRaw -join "`n") | Set-Content -LiteralPath $benchVerifiedPath -Encoding utf8
    $baRaw = & $node $stage1015Verifier benchmark $benchRawPath "net10-aot-strip-eh-js" "$expectedAotCount" --max-steady-bytes 0
    if ($LASTEXITCODE -ne 0) { throw "verify-stage1-015.cjs benchmark failed" }
    ($baRaw -join "`n") | Set-Content -LiteralPath $benchAllocVerifiedPath -Encoding utf8
    $bvObj = ($bvRaw -join "`n") | ConvertFrom-Json
    $baObj = ($baRaw -join "`n") | ConvertFrom-Json
    Write-Output ("  1,000-node benchmark PASSED: p50=$($bvObj.scriptTreeMs.p50)ms, alloc=$($baObj.steadyStateManagedAllocation.meanMBPerFrame.ToString('0.000000', [Globalization.CultureInfo]::InvariantCulture)) MB/frame, peakWasm=$($bvObj.peakWasmHeapMB) MB")

    # Step 3: WeChat mini-game subpackage build & Chrome Worker smoke
    Write-Output "[4/7] Building WeChat mini-game subpackage & running Chrome Worker smoke..."
    $pkgDir = Join-Path $outRoot "acceptance-package"
    $pkgManifestPath = Join-Path $pkgDir "package-manifest.json"
    $pkgOut = & $node $miniGamePackager $webDir $pkgDir --aot-strip --build-manifest $buildManifestPath --audio-file $AudioFile --max-main-mb 4 --max-godot-subpackage-mb 3.5 --max-total-mb 30 2>&1
    $pkgOut | Set-Content -LiteralPath (Join-Path $outRoot "repackage.log") -Encoding utf8
    if ($LASTEXITCODE -ne 0) { throw "build-wechat-minigame.cjs failed; see repackage.log" }

    $cwDir = Join-Path $outRoot "chrome-minigame-worker"
    New-Item -ItemType Directory -Force -Path $cwDir | Out-Null
    $cwRawPath = Join-Path $cwDir "chrome-minigame.raw.json"
    $cwVerifiedPath = Join-Path $cwDir "chrome-minigame-verified.json"
    $cwStage1015Path = Join-Path $outRoot "worker-stage1-015-verified.json"
    $cwProfile = New-OwnedChromeProfileDir -Purpose "stage2-001-minigame-worker"
    $cwHttpPort = Get-FreeLoopbackPort
    $cwCdpPort = Get-FreeLoopbackPort
    $cwSrv = $null; $cwChrome = $null
    try {
        $pckTxt = Join-Path $pkgDir "subpackage\assets\godot.pck.bin.txt"
        $pckPath = if (Test-Path -LiteralPath $pckTxt) { $pckTxt } else { Join-Path $pkgDir "subpackage\assets\godot.pck" }
        $cwSrv = Start-Process -WindowStyle Hidden -FilePath $node -ArgumentList @(
            "`"$serveScript`"",
            "--root", "`"$pkgDir`"",
            "--output-root", "`"$cwDir`"",
            "--port", "$cwHttpPort",
            "--mini-game-wasm-path", "`"$pkgDir\subpackage\godot\godot.wasm.br`"",
            "--mini-game-package-path", "`"$pckPath`"",
            "--mini-game-godot-runtime-path", "`"$pkgDir\code\godot.runtime.js`"",
            "--mini-game-mono-runtime-path", "`"$pkgDir\code\runtime.js`""
        ) -PassThru -RedirectStandardOutput (Join-Path $cwDir "http.log") -RedirectStandardError (Join-Path $cwDir "http.err")
        Register-OwnedProcess -ProfileDir $cwProfile -Process $cwSrv -Role "http-server" -ExecutableName "node.exe" -RequiredTokens @("serve-stage0.mjs", "$cwHttpPort")
        $readySrv = $false
        for ($i = 0; $i -lt 50; $i++) {
            try { $r = Invoke-WebRequest -Uri "http://127.0.0.1:$cwHttpPort/chrome-host-smoke.html" -Method Head -TimeoutSec 2 -ErrorAction Stop; if ($r.StatusCode -eq 200) { $readySrv = $true; break } } catch { Start-Sleep -Milliseconds 100 }
        }
        if (-not $readySrv) { throw "Loopback mini-game HTTP server did not start" }

        $cwChrome = Start-Process -WindowStyle Hidden -FilePath $chromeExe -ArgumentList @(
            "--headless=new", "--no-first-run", "--no-default-browser-check",
            "--disable-background-networking", "--disable-extensions", "--enable-unsafe-swiftshader",
            "--remote-debugging-port=$cwCdpPort", "--user-data-dir=`"$cwProfile`"", "about:blank"
        ) -PassThru
        Register-OwnedProcess -ProfileDir $cwProfile -Process $cwChrome -Role "chrome-headless" -ExecutableName "chrome.exe" -RequiredTokens @("--remote-debugging-port=$cwCdpPort", $cwProfile)
        $cdpReady = $false
        for ($i = 0; $i -lt 80; $i++) {
            try { $v = Invoke-RestMethod -Uri "http://127.0.0.1:$cwCdpPort/json/version" -TimeoutSec 2 -ErrorAction Stop; if ($v.Browser) { $cdpReady = $true; break } } catch { Start-Sleep -Milliseconds 100 }
        }
        if (-not $cdpReady) { throw "Chrome CDP did not become ready for mini-game Worker smoke" }

        $cwOut = & $node $miniGameChromeRunner --route "net10-aot-strip-eh-js" --url "http://127.0.0.1:$cwHttpPort/chrome-host-smoke.html" --output $cwRawPath --output-root $cwDir --package-directory $pkgDir --web-directory $webDir --chrome-endpoint "http://127.0.0.1:$cwCdpPort" --timeout-ms 120000 --aot-strip --require-stage1-015 --require-stage2-001 2>&1
        $cwOut | Set-Content -LiteralPath (Join-Path $cwDir "chrome-worker.log") -Encoding utf8
        if ($LASTEXITCODE -ne 0) { throw "Chrome mini-game Worker smoke failed; see chrome-worker.log" }
    } finally {
        if ($cwChrome -and -not $cwChrome.HasExited) { Stop-Process -Id $cwChrome.Id -Force -ErrorAction SilentlyContinue }
        if ($cwSrv -and -not $cwSrv.HasExited) { Stop-Process -Id $cwSrv.Id -Force -ErrorAction SilentlyContinue }
        Remove-OwnedChromeProfileDir -ProfileDir $cwProfile -Purpose "stage2-001-minigame-worker"
    }
    $mvRaw = & $node $miniGameVerifier --require-stage1-010 --require-stage1-011 --require-stage2-001 $cwRawPath $pkgManifestPath $buildManifestPath $templateHashesPath $webDir $pkgDir
    if ($LASTEXITCODE -ne 0) { throw "verify-minigame-smoke.cjs failed" }
    ($mvRaw -join "`n") | Set-Content -LiteralPath $cwVerifiedPath -Encoding utf8
    $w15Raw = & $node $stage1015Verifier normal $cwRawPath "chrome-worker"
    if ($LASTEXITCODE -ne 0) { throw "verify-stage1-015.cjs normal failed on Chrome Worker" }
    ($w15Raw -join "`n") | Set-Content -LiteralPath $cwStage1015Path -Encoding utf8
    Write-Output "  Mini-game subpackage & Chrome Worker smoke PASSED"

    # Step 4: Local WeChat DevTools smoke (run when CLI + AppIdConfig available; otherwise honest blocked record)
    Write-Output "[5/7] Checking WeChat DevTools preflight & local automated smoke..."
    $preflightPath = Join-Path $outRoot "acceptance-preflight.json"
    $pfArgs = @($workflowScript, "preflight", "--package-dir", $pkgDir, "--run-dir", $runDir, "--module-profile", $ModuleProfile, "--output", $preflightPath)
    if ($DevToolsCli -and (Test-Path -LiteralPath $DevToolsCli)) { $pfArgs += @("--cli-path", $DevToolsCli) }
    if ($AppIdConfig) { $pfArgs += @("--appid-config", $AppIdConfig) }
    $null = & $node @pfArgs
    if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools preflight failed" }
    $preflightObj = Get-Content -LiteralPath $preflightPath -Raw | ConvertFrom-Json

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
            "--run-dir", $runDir,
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
            $plainArgs = @(
                $diagScript, "--package-dir", $pkgDir, "--run-dir", $runDir, "--module-profile", $ModuleProfile,
                "--output-dir", $diagDir, "--wrapper-version", "5", "--flush-mode", "coalesced", "--startup-mode", "sequential",
                "--require-stage1-015", "--require-stage2-001", "--label", "stage2-001-plain-boot", "--timeout-ms", "55000", "--cli-path", $DevToolsCli
            )
            if ($AppIdConfig) { $plainArgs += @("--appid-config", $AppIdConfig) }
            $plainRaw = & $node @plainArgs
            if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools stage2-001 plain boot capture exited $LASTEXITCODE" }
            $plainInfo = ($plainRaw -join "`n") | ConvertFrom-Json
            if ($plainInfo.completionStatus -ne "complete") {
                # Single retry on environment timeout only
                if ($plainInfo.failureCategory -eq "environment_timeout") {
                    Start-Sleep -Seconds 4
                    $plainRaw = & $node @plainArgs
                    if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools retry capture exited $LASTEXITCODE" }
                    $plainInfo = ($plainRaw -join "`n") | ConvertFrom-Json
                }
            }
            if ($plainInfo.completionStatus -ne "complete") {
                throw "WeChat DevTools capture did not complete: status=$($plainInfo.completionStatus) reason=$($plainInfo.failureReason)"
            }
            $dtVerPath = Join-Path $outRoot "devtools-runtime-verified.json"
            & $node $workflowScript verify-log --preflight $preflightPath --log $plainInfo.outPath --target wechat-devtools --output $dtVerPath | Out-Null
            if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools runtime log verification failed" }
            $dt15Path = Join-Path $outRoot "devtools-stage1-015-verified.json"
            $dt15Raw = & $node $stage1015Verifier normal $plainInfo.outPath "wechat-devtools"
            if ($LASTEXITCODE -ne 0) { throw "verify-stage1-015.cjs normal failed on WeChat DevTools" }
            ($dt15Raw -join "`n") | Set-Content -LiteralPath $dt15Path -Encoding utf8
            $capObj = Get-Content -LiteralPath $plainInfo.outPath -Raw | ConvertFrom-Json
            $devtoolsResultObj = [ordered]@{
                status = "passed"
                runId = $plainInfo.runId
                captureFile = ([IO.Path]::GetRelativePath($outRoot, $plainInfo.outPath)).Replace('\', '/')
                verifiedFile = "devtools-runtime-verified.json"
                stage1015VerifiedFile = "devtools-stage1-015-verified.json"
                lines = @($capObj.lines)
            }
            Write-Output "  WeChat DevTools automated smoke PASSED (runId=$($plainInfo.runId))"
        } else {
            $devtoolsResultObj = [ordered]@{
                status = "blocked"
                reason = "WeChat DevTools CLI project open did not succeed (projectOpened=$($probe.stages.projectOpened), cliServiceProbe=$($probe.stages.cliServiceProbe))"
            }
            Write-Output "  WeChat DevTools BLOCKED: $($devtoolsResultObj.reason)"
        }
    } else {
        $reason = if (-not $hasCli) { "WeChat DevTools CLI not installed or unavailable" } else { "No AppID configured (-AppIdConfig or GODOTCSX_WECHAT_APP_ID not supplied)" }
        $devtoolsResultObj = [ordered]@{ status = "blocked"; reason = $reason }
        Write-Output "  WeChat DevTools BLOCKED: $reason"
    }
    $devtoolsResultObj | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $devtoolsResultPath -Encoding utf8

    # Step 5: Host/Scanner regressions + full dual-clock unit tests (Real + +30d)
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

        $realParsed = ((& $node -e 'const fs=require("fs"), lib=require(process.argv[1]); console.log(JSON.stringify(lib.parseNodeTestSummary(fs.readFileSync(process.argv[2],"utf8"), {exitCode:Number(process.argv[3]), minTests:115})));' $attributionLib $realLogPath "$realExit") -join "`n") | ConvertFrom-Json
        $plusParsed = ((& $node -e 'const fs=require("fs"), lib=require(process.argv[1]); console.log(JSON.stringify(lib.parseNodeTestSummary(fs.readFileSync(process.argv[2],"utf8"), {exitCode:Number(process.argv[3]), minTests:115})));' $attributionLib $plusLogPath "$plusExit") -join "`n") | ConvertFrom-Json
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

    # Step 6: Final hygiene snapshot + independent Stage 2-001 delivery verifier + acceptance.json
    Write-Output "[7/7] Verifying complete STAGE2-001 delivery gate..."
    $hygieneSummary = Write-ChromeTempHygieneReport -ThrowOnWriteError $true
    if (-not $hygieneSummary.allCleanupSucceeded) {
        throw "Chrome temp hygiene failed: leftover=$($hygieneSummary.leftoverCount), surviving=$($hygieneSummary.survivingProcessTotal)"
    }
    if ($activeOwnedChromeProfiles.Count -eq 0) { $hygieneFinalized = $true }

    # Restore console before writing console-hygiene.json & running final verifier
    if ($consoleBeforeSnapshot.hasConsole) {
        try { if ($consoleBeforeSnapshot.consoleInputCodePage -gt 0) { [void][GodotCsxConsoleCpNativeS201]::SetConsoleCP([uint32]$consoleBeforeSnapshot.consoleInputCodePage) } } catch {}
        try { if ($consoleBeforeSnapshot.consoleOutputCodePage -gt 0) { [void][GodotCsxConsoleCpNativeS201]::SetConsoleOutputCP([uint32]$consoleBeforeSnapshot.consoleOutputCodePage) } } catch {}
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
        workOrder = "STAGE2-001"
        restoredMatch = $consoleRestoredOk
        before = $consoleBeforeSnapshot
        after = $consoleAfterSnapshot
    } | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $consoleHygienePath -Encoding utf8

    $regJsonPath = Join-Path $outRoot "stage2-001-regressions.tmp.json"
    $regSummary | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $regJsonPath -Encoding utf8
    $s2VerPath = Join-Path $outRoot "stage2-001-verified.json"
    $s2VerRaw = & $node $stage2001Verifier check-delivery `
        --desktop-verified $desktopVerifiedPath `
        --desktop-smoke $desktopSmokePath `
        --benchmark-verified $benchVerifiedPath `
        --benchmark-alloc-verified $benchAllocVerifiedPath `
        --minigame-verified $cwVerifiedPath `
        --minigame-smoke $cwRawPath `
        --package-manifest $pkgManifestPath `
        --managed-il $managedIlPath `
        --regressions $regJsonPath `
        --chrome-hygiene $chromeTempHygienePath `
        --console-hygiene $consoleHygienePath `
        --devtools-result $devtoolsResultPath
    Remove-Item -LiteralPath $regJsonPath -Force -ErrorAction SilentlyContinue
    if ($LASTEXITCODE -ne 0) { throw "verify-stage2-001.cjs check-delivery failed!" }
    ($s2VerRaw -join "`n") | Set-Content -LiteralPath $s2VerPath -Encoding utf8
    $s2VerObj = ($s2VerRaw -join "`n") | ConvertFrom-Json

    $acceptance = [ordered]@{
        schema = 1
        workOrder = "STAGE2-001"
        generatedAt = [DateTime]::UtcNow.ToString("o")
        passed = [bool]$s2VerObj.passed
        batchId = $batchId
        shellHost = $consoleBeforeSnapshot.shellHost
        moduleProfile = $ModuleProfile
        unitStandard = "MB (1 MB = 1,048,576 bytes); allocation in MB/frame; durations in ms"
        bindingSubset = $subsetObj
        sizesMB = [ordered]@{
            godotWasmRawMB = $s2VerObj.godotWasmRawMB
            godotWasmBrotliMB = $s2VerObj.godotWasmBrotliMB
            mainPackageMB = $s2VerObj.mainPackageMB
            godotSubpackageMB = $s2VerObj.godotSubpackageMB
            assetsSubpackageMB = $s2VerObj.assetsSubpackageMB
            totalPackageMB = $s2VerObj.totalPackageMB
        }
        desktopStage2 = $s2VerObj.desktopStage2
        workerStage2 = $s2VerObj.workerStage2
        devtools = [ordered]@{
            status = $devtoolsResultObj.status
            reason = if ($devtoolsResultObj.status -eq "blocked") { $devtoolsResultObj.reason } else { $null }
            runId = if ($devtoolsResultObj.status -eq "passed") { $devtoolsResultObj.runId } else { $null }
            stage2 = $s2VerObj.devtoolsStage2
        }
        scriptBenchmark = [ordered]@{
            nodeCount = $bvObj.nodeCount
            totalScriptCalls = $bvObj.totalScriptCalls
            totalScriptFrees = $bvObj.totalScriptFrees
            scriptTreeP50Ms = $bvObj.scriptTreeMs.p50
            scriptTreeP95Ms = $bvObj.scriptTreeMs.p95
            scriptTreeP99Ms = $bvObj.scriptTreeMs.p99
            peakWasmHeapMB = $bvObj.peakWasmHeapMB
            steadyStateManagedAllocTotalMB = $baObj.steadyStateManagedAllocation.totalMB
            steadyStateManagedAllocPerFrameMB = $baObj.steadyStateManagedAllocation.meanMBPerFrame
        }
        managedIlStrip = [ordered]@{
            zeroIlTypeCount = $s2VerObj.zeroIlTypeCount
            noEhRetained = $s2VerObj.noEhRetained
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
        buildRunDirectory = ([IO.Path]::GetRelativePath($repo, $runDir)).Replace('\', '/')
        packageDirectory = ([IO.Path]::GetRelativePath($repo, $pkgDir)).Replace('\', '/')
    }
    $acceptancePath = Join-Path $outRoot "acceptance.json"
    $acceptance | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $acceptancePath -Encoding utf8

    # Write output-hashes.json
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
        workOrder = "STAGE2-001"
        generatedAt = [DateTime]::UtcNow.ToString("o")
        batchId = $batchId
        fileCount = $hashEntries.Count
        files = @($hashEntries)
    } | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $outputHashesPath -Encoding utf8

    Write-Output "=== STAGE2-001 COMPLETED SUCCESSFULLY ==="
    Write-Output "Acceptance=$acceptancePath"
} finally {
    $hygieneRewritten = $false
    foreach ($kvp in @($activeOwnedChromeProfiles.GetEnumerator())) {
        try { Remove-OwnedChromeProfileDir -ProfileDir $kvp.Key -Purpose $kvp.Value; $hygieneRewritten = $true } catch {}
    }
    if ($hygieneRewritten -or (-not $hygieneFinalized)) {
        try { [void](Write-ChromeTempHygieneReport -ThrowOnWriteError $false) } catch {}
    }
    if ($consoleBeforeSnapshot.hasConsole) {
        try { if ($consoleBeforeSnapshot.consoleInputCodePage -gt 0) { [void][GodotCsxConsoleCpNativeS201]::SetConsoleCP([uint32]$consoleBeforeSnapshot.consoleInputCodePage) } } catch {}
        try { if ($consoleBeforeSnapshot.consoleOutputCodePage -gt 0) { [void][GodotCsxConsoleCpNativeS201]::SetConsoleOutputCP([uint32]$consoleBeforeSnapshot.consoleOutputCodePage) } } catch {}
    }
    try { if ($prevConsoleInputEncoding) { [Console]::InputEncoding = $prevConsoleInputEncoding } } catch {}
    try { if ($prevConsoleOutputEncoding) { [Console]::OutputEncoding = $prevConsoleOutputEncoding } } catch {}
    $OutputEncoding = $prevOutputEncoding
}
