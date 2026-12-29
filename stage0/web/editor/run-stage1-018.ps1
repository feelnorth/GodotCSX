[CmdletBinding()]
param(
    [string]$OutputDir = ".generated-checks/work-orders/stage1/stage1-018/implementation-02",
    [string]$BuildADir = "",
    [string]$BuildBDir = "",
    [int]$SameBuildPairs = 4,
    [int]$HistoricalBatchPairs = 4,
    [int]$NormalScenePairs = 4,
    [int]$DiagnosticPairs = 4,
    [int]$CachePairs = 3,
    [int]$ProbeControlPairs = 4,
    [int]$WarmProfileControlPairs = 4,
    [switch]$SkipUnitTests
)

$ErrorActionPreference = "Stop"
if ($PSVersionTable.PSVersion.Major -lt 7) { throw "PowerShell 7 is required." }
if ($SameBuildPairs -lt 4 -or ($SameBuildPairs % 2) -ne 0) { throw "SameBuildPairs must be an even integer >= 4." }
if ($HistoricalBatchPairs -lt 4 -or ($HistoricalBatchPairs % 2) -ne 0) { throw "HistoricalBatchPairs must be an even integer >= 4." }
if ($NormalScenePairs -lt 4 -or ($NormalScenePairs % 2) -ne 0) { throw "NormalScenePairs must be an even integer >= 4." }
if ($DiagnosticPairs -lt 4 -or ($DiagnosticPairs % 2) -ne 0) { throw "DiagnosticPairs must be an even integer >= 4." }
if ($CachePairs -lt 3) { throw "CachePairs must be >= 3." }
if ($ProbeControlPairs -lt 4 -or ($ProbeControlPairs % 2) -ne 0) { throw "ProbeControlPairs must be an even integer >= 4." }
if ($WarmProfileControlPairs -lt 4 -or ($WarmProfileControlPairs % 2) -ne 0) { throw "WarmProfileControlPairs must be an even integer >= 4." }

$repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..\..")).Path
$node = (Get-Command node).Source
$chrome = @(
    "C:\Program Files\Google\Chrome\Application\chrome.exe",
    "C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
if (-not $chrome) { throw "Chrome executable not found." }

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
    if (Test-Path -LiteralPath $realBase -PathType Container) {
        $di = [IO.DirectoryInfo]::new($realBase)
        $parts = [System.Collections.Generic.List[string]]::new()
        $walk = $di
        while ($walk.Parent) {
            $match = $walk.Parent.GetDirectories($walk.Name) | Select-Object -First 1
            $parts.Insert(0, $(if ($match) { $match.Name } else { $walk.Name }))
            $walk = $walk.Parent
        }
        $realBase = $walk.FullName
        foreach ($p in $parts) { $realBase = Join-Path $realBase $p }
    }
    $out = $realBase
    foreach ($seg in $tail) { $out = Join-Path $out $seg }
    return $out.TrimEnd('\', '/')
}

function Test-PathWithinOrEqual([string]$BaseDir, [string]$CandidatePath) {
    $b = (Get-CanonicalPath $BaseDir)
    $c = (Get-CanonicalPath $CandidatePath)
    if ($c.Equals($b, [StringComparison]::OrdinalIgnoreCase)) { return $true }
    return $c.StartsWith($b + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)
}

function Get-Stage1018ProtectedDirs([string]$CanonRepo) {
    $stage1Root = Join-Path $CanonRepo ".generated-checks\work-orders\stage1"
    $protected = [System.Collections.Generic.List[string]]::new()
    foreach ($archived in @("stage1-007", "stage1-008", "stage1-009", "stage1-010", "stage1-011", "stage1-012", "stage1-013", "stage1-014", "stage1-015", "stage1-016", "stage1-017")) {
        $protected.Add((Join-Path $stage1Root $archived))
    }
    $protected.Add((Join-Path $CanonRepo ".tools\dotnet-10"))
    $s018Root = Join-Path $stage1Root "stage1-018"
    if (Test-Path -LiteralPath $s018Root -PathType Container) {
        foreach ($d in (Get-ChildItem -LiteralPath $s018Root -Directory -ErrorAction SilentlyContinue)) {
            $hasAcc = Test-Path -LiteralPath (Join-Path $d.FullName "acceptance.json") -PathType Leaf
            if ($hasAcc -or $d.Name -match '^(?:review|recheck|verification|release)-' -or $d.Name -in @("implementation-01", "rerun-01")) {
                if (-not $protected.Contains($d.FullName)) { $protected.Add($d.FullName) }
            }
        }
    }
    return @($protected)
}

function Get-NextRerunDir([string]$WorkOrderDir) {
    for ($i = 1; $i -le 99; $i++) {
        $cand = Join-Path $WorkOrderDir ("rerun-{0:D2}" -f $i)
        if (-not (Test-Path -LiteralPath $cand)) { return $cand }
    }
    return Join-Path $WorkOrderDir ("rerun-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
}

function Assert-SafeStage1018OutputDir([string]$CandidateOutRoot, [string]$RepoRoot, [string[]]$ProtectedSnapshot) {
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
            throw "Refusing to write inside completed delivery/rerun directory containing acceptance.json: $dir"
        }
    }
    foreach ($p in $ProtectedSnapshot) {
        if (Test-PathWithinOrEqual -BaseDir $p -CandidatePath $canonOut) {
            throw "Refusing to write or delete inside read-only archived or completed directory: $p"
        }
    }

    if (Test-Path -LiteralPath $canonOut) {
        if (-not (Test-Path -LiteralPath $canonOut -PathType Container)) {
            throw "Refusing OutputDir because a non-directory file exists at: $canonOut"
        }
        $link = Get-ChildItem -LiteralPath $canonOut -Recurse -Force -Attributes ReparsePoint -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($link) { throw "Refusing linked entry in OutputDir: $($link.FullName)" }
        $existingAcc = Join-Path $canonOut "acceptance.json"
        if (Test-Path -LiteralPath $existingAcc) {
            throw "Refusing to overwrite completed acceptance.json: $existingAcc"
        }
        $allowedRootEntries = @(
            "acceptance.json",
            "chrome-temp-hygiene.json",
            "console-hygiene.json",
            "experiment-plan.json",
            "experiment-manifest.json",
            "historical-017-audit.json",
            "output-hashes.json",
            "startup-attribution-verified.json",
            "raw",
            "logs",
            "tests-regression.log",
            "unit-tests-real-clock.log",
            "unit-tests-plus30d-clock.log",
            "REPORT.md",
            "run.log"
        )
        foreach ($entry in (Get-ChildItem -LiteralPath $canonOut -Force -ErrorAction SilentlyContinue)) {
            if ($allowedRootEntries -notcontains $entry.Name) {
                throw "Refusing OutputDir containing unrecognized non-STAGE1-018 entry '$($entry.Name)': $canonOut"
            }
        }
    }
}

$protectedSnapshotAtStart = Get-Stage1018ProtectedDirs -CanonRepo (Get-CanonicalPath $repo)

$outRoot = [IO.Path]::GetFullPath($OutputDir, $repo)
if (-not $PSBoundParameters.ContainsKey("OutputDir") -and (Test-Path -LiteralPath (Join-Path $outRoot "acceptance.json"))) {
    $outRoot = Get-NextRerunDir -WorkOrderDir (Split-Path -Parent $outRoot)
    Write-Output "Preserving previous STAGE1-018 delivery. OutputDir=$outRoot"
}
Assert-SafeStage1018OutputDir -CandidateOutRoot $outRoot -RepoRoot $repo -ProtectedSnapshot $protectedSnapshotAtStart

# Resolve default read-only build A (STAGE1-015) & build B (STAGE1-016) directories
if ([string]::IsNullOrWhiteSpace($BuildADir)) {
    $acc015Path = Join-Path $repo ".generated-checks\work-orders\stage1\stage1-015\implementation-04\acceptance.json"
    $acc015 = Get-Content -LiteralPath $acc015Path -Raw | ConvertFrom-Json
    $BuildADir = Join-Path ([IO.Path]::GetFullPath($acc015.deliveredAcceptancePackage.buildRunDirectory, $repo)) "web"
} else {
    $BuildADir = [IO.Path]::GetFullPath($BuildADir, $repo)
}
if ([string]::IsNullOrWhiteSpace($BuildBDir)) {
    $acc016Path = Join-Path $repo ".generated-checks\work-orders\stage1\stage1-016\implementation-02\acceptance.json"
    $acc016 = Get-Content -LiteralPath $acc016Path -Raw | ConvertFrom-Json
    $BuildBDir = Join-Path ([IO.Path]::GetFullPath($acc016.deliveredAcceptancePackage.buildRunDirectory, $repo)) "web"
} else {
    $BuildBDir = [IO.Path]::GetFullPath($BuildBDir, $repo)
}
if (-not (Test-Path -LiteralPath $BuildADir -PathType Container)) { throw "BuildADir not found: $BuildADir" }
if (-not (Test-Path -LiteralPath $BuildBDir -PathType Container)) { throw "BuildBDir not found: $BuildBDir" }
if ((Test-PathWithinOrEqual $BuildADir $outRoot) -or (Test-PathWithinOrEqual $BuildBDir $outRoot)) {
    throw "Refusing OutputDir overlapping read-only BuildADir or BuildBDir."
}

# Save Windows console code pages & encodings (restored unconditionally in finally; never modifies user/system registry)
if (-not ([System.Management.Automation.PSTypeName]"GodotCsxConsoleCpNative018").Type) {
    Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class GodotCsxConsoleCpNative018 {
    [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
    [DllImport("kernel32.dll")] public static extern uint GetConsoleCP();
    [DllImport("kernel32.dll")] public static extern uint GetConsoleOutputCP();
    [DllImport("kernel32.dll")] public static extern bool SetConsoleCP(uint wCodePageID);
    [DllImport("kernel32.dll")] public static extern bool SetConsoleOutputCP(uint wCodePageID);
}
"@
}
function Get-ConsoleHygieneSnapshot {
    $hwnd = [IntPtr]::Zero
    $inCp = [uint32]0
    $outCp = [uint32]0
    try {
        $hwnd = [GodotCsxConsoleCpNative018]::GetConsoleWindow()
        $inCp = [GodotCsxConsoleCpNative018]::GetConsoleCP()
        $outCp = [GodotCsxConsoleCpNative018]::GetConsoleOutputCP()
    } catch {}
    $hasConsole = ($inCp -gt 0) -or ($outCp -gt 0)
    $conInEncCp = $null
    $conOutEncCp = $null
    try { $conInEncCp = [Console]::InputEncoding.CodePage } catch {}
    try { $conOutEncCp = [Console]::OutputEncoding.CodePage } catch {}
    return [ordered]@{
        capturedAt = [DateTime]::UtcNow.ToString("o")
        shellHost = if ($env:MSYSTEM) { "GitBash($($env:MSYSTEM))->pwsh" } else { "pwsh" }
        hasConsole = [bool]$hasConsole
        hasConsoleWindow = ($hwnd -ne [IntPtr]::Zero)
        consoleInputCodePage = [int]$inCp
        consoleOutputCodePage = [int]$outCp
        dotNetConsoleInputEncodingCodePage = $conInEncCp
        dotNetConsoleOutputEncodingCodePage = $conOutEncCp
        psOutputEncodingCodePage = if ($OutputEncoding) { $OutputEncoding.CodePage } else { $null }
    }
}

$consoleBeforeSnapshot = Get-ConsoleHygieneSnapshot
$prevOutputEncoding = $OutputEncoding
$prevConsoleInputEncoding = $null
$prevConsoleOutputEncoding = $null
try { $prevConsoleInputEncoding = [Console]::InputEncoding } catch {}
try { $prevConsoleOutputEncoding = [Console]::OutputEncoding } catch {}
$utf8NoBomEnc = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = $utf8NoBomEnc
try { [Console]::OutputEncoding = $utf8NoBomEnc } catch {}

$batchId = "stage1-018-" + [guid]::NewGuid().ToString("N").Substring(0, 12)
$runnerOwnerRunId = "stage1-018-" + [guid]::NewGuid().ToString("N")
$runnerHygieneScript = Join-Path $repo "stage0\web\runner-hygiene-lib.cjs"
$serveScript = Join-Path $repo "stage0\web\serve-stage0.mjs"
$profilerScript = Join-Path $repo "stage0\web\run-web-startup-profile.mjs"
$attributionLib = Join-Path $repo "stage0\web\startup-attribution-lib.cjs"
$verifierScript = Join-Path $PSScriptRoot "verify-stage1-018.cjs"

$chromeTempHygieneRecords = [System.Collections.Generic.List[object]]::new()
$activeOwnedChromeProfiles = [System.Collections.Generic.Dictionary[string, string]]::new([System.StringComparer]::OrdinalIgnoreCase)
$script:activeOwnedProcessRecords = [System.Collections.Generic.Dictionary[string, System.Collections.Generic.List[object]]]::new([System.StringComparer]::OrdinalIgnoreCase)
$chromeTempHygienePath = Join-Path $outRoot "chrome-temp-hygiene.json"
$consoleHygienePath = Join-Path $outRoot "console-hygiene.json"

function Get-FileSha256Hex([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Get-FreeLoopbackPort {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    $listener.Start()
    $port = $listener.LocalEndpoint.Port
    $listener.Stop()
    return $port
}

function New-OwnedChromeProfileDir([string]$Purpose) {
    $raw = & $node $runnerHygieneScript create-temp --prefix "godotcsx-018-chrome-" --owner-run-id $runnerOwnerRunId --purpose $Purpose
    if ($LASTEXITCODE -ne 0) { throw "Failed to create owned Chrome temp profile ($Purpose)" }
    $createdDir = (($raw -join "`n") | ConvertFrom-Json).dirPath
    $activeOwnedChromeProfiles[$createdDir] = $Purpose
    $script:activeOwnedProcessRecords[$createdDir] = [System.Collections.Generic.List[object]]::new()
    return $createdDir
}

function Register-OwnedProcess {
    param(
        [Parameter(Mandatory)][string]$ProfileDir,
        [Parameter(Mandatory)]$Process,
        [Parameter(Mandatory)][string]$Role,
        [Parameter(Mandatory)][string]$ExecutableName,
        [Parameter(Mandatory)][string[]]$RequiredTokens
    )
    if ($null -eq $Process -or $Process.Id -le 0) { return }
    if (-not $script:activeOwnedProcessRecords.ContainsKey($ProfileDir)) {
        $script:activeOwnedProcessRecords[$ProfileDir] = [System.Collections.Generic.List[object]]::new()
    }
    try { [void]$Process.Handle } catch {}
    $startMs = $null
    try { $startMs = [DateTimeOffset]::new($Process.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds() } catch {
        $startMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    }
    $cleanTokens = @($RequiredTokens | Where-Object { -not [string]::IsNullOrEmpty($_) })
    $trackedEntry = [ordered]@{
        pid = [int]$Process.Id
        role = $Role
        executableName = $ExecutableName
        startTimeUtcMs = [long]$startMs
        requiredCommandLineSubstrings = @($cleanTokens)
        process = $Process
        registrationStatus = "pending"
        registrationError = $null
    }
    $script:activeOwnedProcessRecords[$ProfileDir].Add($trackedEntry)

    $regArgs = @(
        $runnerHygieneScript, "register-proc",
        "--dir", $ProfileDir,
        "--owner-run-id", $runnerOwnerRunId,
        "--pid", "$($Process.Id)",
        "--role", $Role,
        "--exe", $ExecutableName
    )
    if ($null -ne $startMs) { $regArgs += @("--start-time-ms", "$startMs") }
    foreach ($tok in $cleanTokens) { $regArgs += @("--cmdline-token", $tok) }
    $null = & $node @regArgs
    if ($LASTEXITCODE -ne 0) {
        $trackedEntry.registrationStatus = "failed"
        $trackedEntry.registrationError = "register_proc_exit_$LASTEXITCODE"
        throw "Failed to register owned process ($Role pid=$($Process.Id)) into $ProfileDir"
    }
    $trackedEntry.registrationStatus = "registered"
}

function Remove-OwnedChromeProfileDir([string]$ProfileDir, [string]$Purpose) {
    if ([string]::IsNullOrWhiteSpace($ProfileDir)) { return }
    $trackedList = if ($script:activeOwnedProcessRecords.ContainsKey($ProfileDir)) { @($script:activeOwnedProcessRecords[$ProfileDir]) } else { @() }
    $fallbackPayload = [System.Collections.Generic.List[object]]::new()
    foreach ($entry in $trackedList) {
        $fallbackPayload.Add([ordered]@{
            pid = [int]$entry.pid
            role = [string]$entry.role
            executableName = [string]$entry.executableName
            startTimeUtcMs = [long]$entry.startTimeUtcMs
            requiredCommandLineSubstrings = @($entry.requiredCommandLineSubstrings)
        })
    }

    Start-Sleep -Milliseconds 250
    if ($fallbackPayload.Count -gt 0) {
        $fallbackJson = ConvertTo-Json -InputObject @($fallbackPayload) -Compress -Depth 6
        $raw = $fallbackJson | & $node $runnerHygieneScript cleanup-temp --dir $ProfileDir --owner-run-id $runnerOwnerRunId --max-attempts 16 --retry-delay-ms 400 --fallback-processes-stdin
    } else {
        $raw = & $node $runnerHygieneScript cleanup-temp --dir $ProfileDir --owner-run-id $runnerOwnerRunId --max-attempts 16 --retry-delay-ms 400
    }
    $cleanExit = $LASTEXITCODE
    $obj = $null
    try { $obj = (($raw -join "`n") | ConvertFrom-Json) } catch {}
    $dirStillExists = Test-Path -LiteralPath $ProfileDir
    $termList = [System.Collections.Generic.List[object]]::new()
    if ($obj -and $null -ne $obj.processTermination) {
        foreach ($t in @($obj.processTermination)) { if ($null -ne $t) { $termList.Add($t) } }
    }
    $survivingCount = if ($obj -and $null -ne $obj.survivingProcessCount) { [int]$obj.survivingProcessCount } else { 0 }
    $unverifiedCount = if ($obj -and $null -ne $obj.unverifiedPidCount) { [int]$obj.unverifiedPidCount } else { 0 }
    $succeeded = if ($obj -and $null -ne $obj.cleanupSucceeded) { [bool]$obj.cleanupSucceeded } else { ($cleanExit -eq 0 -and (-not $dirStillExists)) }
    $refusedReason = if ($obj) { $obj.refusedReason } else { $null }
    $errText = if ($obj) { $obj.error } else { if ($cleanExit -ne 0) { "cleanup_exit_$cleanExit" } else { $null } }

    foreach ($entry in $trackedList) {
        $procObj = $entry.process
        if ($null -eq $procObj) { continue }
        $isStillAlive = $false
        try {
            $procObj.Refresh()
            $isStillAlive = (-not $procObj.HasExited)
        } catch {}
        if ($isStillAlive) {
            $survivingCount++
            $succeeded = $false
            if (-not $refusedReason) { $refusedReason = "held_process_handle_still_alive" }
            if (-not $errText) { $errText = "held_process_handle_still_alive" }
            $termList.Add([ordered]@{
                pid = [int]$entry.pid
                role = [string]$entry.role
                stillAlive = $true
                terminated = $false
                refusedReason = "held_process_handle_still_alive"
            })
        }
        try { $procObj.Dispose() } catch {}
    }

    $chromeTempHygieneRecords.Add([ordered]@{
        purpose = $Purpose
        profileDir = $ProfileDir
        cleanupExitCode = $cleanExit
        ownershipVerified = if ($obj) { [bool]$obj.ownershipVerified } else { $false }
        cleanupSucceeded = $succeeded
        removed = if ($obj) { [bool]$obj.removed } else { -not $dirStillExists }
        attempts = if ($obj) { [int]$obj.attempts } else { 0 }
        leftoverExists = if ($obj) { [bool]$obj.leftoverExists } else { $dirStillExists }
        survivingProcessCount = $survivingCount
        unverifiedPidCount = $unverifiedCount
        processTermination = $termList.ToArray()
        refusedReason = $refusedReason
        error = $errText
    })
    [void]$activeOwnedChromeProfiles.Remove($ProfileDir)
    [void]$script:activeOwnedProcessRecords.Remove($ProfileDir)
}

function Write-ChromeTempHygieneReport([bool]$ThrowOnWriteError = $true) {
    if (-not (Test-Path -LiteralPath $outRoot -PathType Container)) { return $null }
    $failedEntries = @($chromeTempHygieneRecords | Where-Object { (-not $_.cleanupSucceeded) -or $_.leftoverExists -or (-not $_.removed) -or ($_.survivingProcessCount -gt 0) -or ($_.unverifiedPidCount -gt 0) })
    $leftoverEntries = @($chromeTempHygieneRecords | Where-Object { $_.leftoverExists -or (-not $_.removed) })
    $survivingTotal = 0
    foreach ($r in $chromeTempHygieneRecords) { if ($r.survivingProcessCount) { $survivingTotal += [int]$r.survivingProcessCount } }
    $summary = [ordered]@{
        generatedAt = [DateTime]::UtcNow.ToString("o")
        workOrder = "STAGE1-018"
        ownerRunId = $runnerOwnerRunId
        totalManagedProfiles = $chromeTempHygieneRecords.Count
        removedCount = (@($chromeTempHygieneRecords | Where-Object { $_.cleanupSucceeded -and $_.removed -and (-not $_.leftoverExists) })).Count
        leftoverCount = $leftoverEntries.Count
        cleanupFailedCount = $failedEntries.Count
        survivingProcessTotal = $survivingTotal
        allCleanupSucceeded = ($failedEntries.Count -eq 0 -and $leftoverEntries.Count -eq 0 -and $survivingTotal -eq 0)
        records = @($chromeTempHygieneRecords)
    }
    try {
        $summary | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $chromeTempHygienePath -Encoding utf8
    } catch {
        if ($ThrowOnWriteError) { throw }
        [Console]::Error.WriteLine("ERROR writing chrome-temp-hygiene.json: $($_.Exception.Message)")
    }
    return $summary
}

$retriesLog = [System.Collections.Generic.List[object]]::new()
$attemptHistory = [System.Collections.Generic.List[object]]::new()

function Invoke-SingleProfileRun {
    param(
        [Parameter(Mandatory)][string]$Experiment,
        [Parameter(Mandatory)][int]$PairIndex,
        [Parameter(Mandatory)][string]$SlotOrder,
        [Parameter(Mandatory)][string]$SlotTag,
        [Parameter(Mandatory)][string]$BuildLabel,
        [Parameter(Mandatory)][string]$WebDir,
        [Parameter(Mandatory)][string]$Mode,
        [Parameter(Mandatory)][string]$CacheMode,
        [Parameter(Mandatory)][bool]$ProbeEnabled,
        [Parameter(Mandatory)][string]$OutputStem,
        [string]$ReuseProfileDir = "",
        [string]$LogicalProfileKey = "",
        [int]$FixedHttpPort = 0,
        [switch]$ImmutableCache
    )

    $maxAttempts = 2
    for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
        # R3: Every attempt writes to its own distinct path so failed attempts are NEVER overwritten!
        $attemptOut = Join-Path $rawDir ("{0}-attempt-{1}.json" -f $OutputStem, $attempt)
        $relOut = [IO.Path]::GetRelativePath($outRoot, $attemptOut).Replace("\", "/")
        $ownTempProfile = [string]::IsNullOrWhiteSpace($ReuseProfileDir)
        $profileDir = if ($ownTempProfile) { New-OwnedChromeProfileDir -Purpose "$Experiment-p$PairIndex-$SlotTag-a$attempt" } else { $ReuseProfileDir }
        $effProfileKey = if (-not [string]::IsNullOrWhiteSpace($LogicalProfileKey)) { $LogicalProfileKey } else { "fresh-$Experiment-p$PairIndex-$SlotTag-a$attempt" }
        $httpPort = if ($FixedHttpPort -gt 0) { $FixedHttpPort } else { Get-FreeLoopbackPort }
        $cdpPort = Get-FreeLoopbackPort
        $timingLog = Join-Path $logsDir ("server-$OutputStem-attempt-$attempt.ndjson")
        $httpStdout = Join-Path $logsDir ("http-$OutputStem-attempt-$attempt.out.log")
        $httpStderr = Join-Path $logsDir ("http-$OutputStem-attempt-$attempt.err.log")
        $profilerLog = Join-Path $logsDir ("profiler-$OutputStem-attempt-$attempt.log")

        $serveArgs = @($serveScript, "--root", $WebDir, "--port", "$httpPort", "--timing-log", $timingLog)
        if ($ImmutableCache) { $serveArgs += @("--cache-profile", "immutable") }

        $swServer = [System.Diagnostics.Stopwatch]::StartNew()
        $sp = $null
        $cp = $null
        $runSucceeded = $false
        $runError = $null
        $errorClass = $null
        $retryable = $false
        try {
            $sp = Start-Process -FilePath $node -ArgumentList $serveArgs -RedirectStandardOutput $httpStdout -RedirectStandardError $httpStderr -PassThru -WindowStyle Hidden
            Register-OwnedProcess -ProfileDir $profileDir -Process $sp -Role "http-server" -ExecutableName "node.exe" -RequiredTokens @("serve-stage0.mjs", "$httpPort")
            $ready = $false
            for ($i = 0; $i -lt 80; $i++) {
                try {
                    $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$httpPort/index.html" -Method Head -TimeoutSec 2 -ErrorAction Stop
                    if ($resp.StatusCode -eq 200) { $ready = $true; break }
                } catch { Start-Sleep -Milliseconds 100 }
            }
            if (-not $ready) {
                $errorClass = "httpServerStartFailed"
                $retryable = $true
                throw "Loopback HTTP server did not become ready on port $httpPort"
            }
            $swServer.Stop()

            $swChrome = [System.Diagnostics.Stopwatch]::StartNew()
            $chromeArgs = @(
                "--headless=new",
                "--disable-gpu-sandbox",
                "--no-first-run",
                "--no-default-browser-check",
                "--remote-debugging-port=$cdpPort",
                "--user-data-dir=$profileDir",
                "about:blank"
            )
            $cp = Start-Process -FilePath $chrome -ArgumentList $chromeArgs -PassThru -WindowStyle Hidden
            Register-OwnedProcess -ProfileDir $profileDir -Process $cp -Role "chrome-headless" -ExecutableName "chrome.exe" -RequiredTokens @("--remote-debugging-port=$cdpPort", $profileDir)
            $cdpReady = $false
            for ($i = 0; $i -lt 100; $i++) {
                try {
                    $ver = Invoke-RestMethod -Uri "http://127.0.0.1:$cdpPort/json/version" -TimeoutSec 2 -ErrorAction Stop
                    if ($ver.Browser) { $cdpReady = $true; break }
                } catch { Start-Sleep -Milliseconds 100 }
            }
            if (-not $cdpReady) {
                $errorClass = "cdpConnectTimeout"
                $retryable = $true
                throw "Chrome CDP endpoint did not become ready on port $cdpPort"
            }
            $swChrome.Stop()

            $setupJson = ConvertTo-Json -InputObject ([ordered]@{
                httpServerReadyMs = [Math]::Round($swServer.Elapsed.TotalMilliseconds, 3)
                chromeLaunchReadyMs = [Math]::Round($swChrome.Elapsed.TotalMilliseconds, 3)
                freshProfile = $ownTempProfile
                attempt = $attempt
            }) -Compress

            $url = if ($Mode -eq "script-benchmark") { "http://127.0.0.1:$httpPort/index.html?script-benchmark=1" } else { "http://127.0.0.1:$httpPort/index.html" }
            $pArgs = @(
                $profilerScript,
                "--url", $url,
                "--output", $attemptOut,
                "--artifact-directory", $WebDir,
                "--chrome-endpoint", "http://127.0.0.1:$cdpPort",
                "--mode", $Mode,
                "--cache-mode", $CacheMode,
                "--aot-strip",
                "--server-timing-log", $timingLog,
                "--setup-timings-json", $setupJson,
                "--batch-id", $batchId,
                "--experiment", $Experiment,
                "--build-label", $BuildLabel,
                "--pair-index", "$PairIndex",
                "--slot-order", $SlotOrder,
                "--profile-key", $effProfileKey,
                "--attempt", "$attempt"
            )
            if ($ProbeEnabled) { $pArgs += "--startup-probe" } else { $pArgs += "--no-startup-probe" }
            if ($ImmutableCache -or $CacheMode -ne "disabled") { $pArgs += "--stable-url" }

            $profOut = & $node @pArgs 2>&1
            $profExit = $LASTEXITCODE
            $profOut | Set-Content -LiteralPath $profilerLog -Encoding utf8
            if ($profExit -ne 0) {
                $joinedProf = ($profOut -join " | ")
                if ($joinedProf -match "Timed out while waiting for|Chrome target creation failed|ECONNREFUSED|WebSocket") {
                    $errorClass = "navigationTimeout"
                    $retryable = $true
                } else {
                    $errorClass = "checksFailed"
                    $retryable = $false
                }
                throw "Profiler exited with code $profExit ($joinedProf)"
            }

            $verArgs = @(
                $verifierScript, "verify-sample",
                "--file", $attemptOut,
                "--build-a-dir", $BuildADir,
                "--build-b-dir", $BuildBDir,
                "--expected-build", $BuildLabel,
                "--batch-id", $batchId,
                "--experiment", $Experiment,
                "--pair-index", "$PairIndex",
                "--slot-order", $SlotOrder,
                "--mode", $Mode,
                "--cache-mode", $CacheMode,
                "--probe-enabled", $(if ($ProbeEnabled) { "true" } else { "false" })
            )
            if ($Mode -eq "normal") { $verArgs += "--require-stage1-015-suite" }
            $verOut = & $node @verArgs 2>&1
            if ($LASTEXITCODE -ne 0) {
                $errorClass = "verifierRejected"
                $retryable = $false
                throw "Single-sample verifier rejected $relOut ($($verOut -join ' | '))"
            }
            $runSucceeded = $true
        } catch {
            $runError = $_.Exception.Message
            if (-not $errorClass) {
                $errorClass = "chromeLaunchFailed"
                $retryable = $true
            }
        } finally {
            if ($ownTempProfile) {
                Remove-OwnedChromeProfileDir -ProfileDir $profileDir -Purpose "$Experiment-p$PairIndex-$SlotTag-a$attempt"
            } else {
                if ($cp) {
                    try { $cp.Refresh(); if (-not $cp.HasExited) { $cp.Kill($true); [void]$cp.WaitForExit(5000) } } catch {}
                }
                if ($sp) {
                    try { $sp.Refresh(); if (-not $sp.HasExited) { $sp.Kill($true); [void]$sp.WaitForExit(5000) } } catch {}
                }
                Start-Sleep -Milliseconds 400
            }
        }

        $attemptHistory.Add([ordered]@{
            timestamp = [DateTime]::UtcNow.ToString("o")
            experiment = $Experiment
            pair = $PairIndex
            slot = $SlotTag
            build = $BuildLabel
            mode = $Mode
            cacheMode = $CacheMode
            probeEnabled = $ProbeEnabled
            attempt = $attempt
            succeeded = $runSucceeded
            errorClass = $errorClass
            retryable = $retryable
            error = $runError
            rawFile = if (Test-Path -LiteralPath $attemptOut) { $relOut } else { $null }
            profilerLog = [IO.Path]::GetRelativePath($outRoot, $profilerLog).Replace("\", "/")
        })

        if ($runSucceeded) {
            [Console]::Out.WriteLine(("[OK] {0} pair={1} slot={2} build={3} mode={4} cache={5} probe={6} attempt={7}" -f $Experiment, $PairIndex, $SlotTag, $BuildLabel, $Mode, $CacheMode, $ProbeEnabled, $attempt))
            return $relOut
        }

        $retriesLog.Add([ordered]@{
            timestamp = [DateTime]::UtcNow.ToString("o")
            experiment = $Experiment
            pair = $PairIndex
            slot = $SlotTag
            build = $BuildLabel
            attempt = $attempt
            errorClass = $errorClass
            retryable = $retryable
            error = $runError
            retainedRawFile = if (Test-Path -LiteralPath $attemptOut) { $relOut } else { $null }
            retainedProfilerLog = [IO.Path]::GetRelativePath($outRoot, $profilerLog).Replace("\", "/")
        })
        if (-not $retryable -or $attempt -ge $maxAttempts) {
            throw "Experiment $Experiment pair $PairIndex slot $SlotTag failed (errorClass=$errorClass, retryable=$retryable, attempt=$attempt): $runError"
        }
        Write-Warning ("[RETRY] {0} pair={1} slot={2} attempt={3} errorClass={4}: {5}" -f $Experiment, $PairIndex, $SlotTag, $attempt, $errorClass, $runError)
        Start-Sleep -Seconds 2
    }
}

$hygieneFinalized = $false
try {
    $rawDir = Join-Path $outRoot "raw"
    $logsDir = Join-Path $outRoot "logs"
    New-Item -ItemType Directory -Force -Path $outRoot, $rawDir, $logsDir | Out-Null

    Write-Output "=== STAGE1-018 Desktop Web Startup Attribution Runner (Round 2 / schema 2) ==="
    Write-Output "BatchId=$batchId"
    Write-Output "OutputDir=$outRoot"
    Write-Output "BuildADir=$BuildADir"
    Write-Output "BuildBDir=$BuildBDir"

    # R3: Pre-commit experiment plan, invocation command, build & source hashes BEFORE running sample #1!
    $planPath = Join-Path $outRoot "experiment-plan.json"
    $sourceFiles = @(
        "stage0\web\serve-stage0.mjs",
        "stage0\web\startup-attribution-lib.cjs",
        "stage0\web\run-web-startup-profile.mjs",
        "stage0\web\runner-hygiene-lib.cjs",
        "stage0\web\editor\verify-stage1-018.cjs",
        "stage0\web\editor\run-stage1-018.ps1"
    )
    $sourceHashes = [ordered]@{}
    foreach ($sf in $sourceFiles) {
        $absSf = Join-Path $repo $sf
        $sourceHashes[$sf.Replace("\", "/")] = Get-FileSha256Hex $absSf
    }
    $buildFingerprintsJson = & $node -e 'const lib=require(process.argv[1]); console.log(JSON.stringify({A_015:lib.fingerprintWebBuildDir(process.argv[2],"A_015"), B_016:lib.fingerprintWebBuildDir(process.argv[3],"B_016")}));' $attributionLib $BuildADir $BuildBDir
    if ($LASTEXITCODE -ne 0) { throw "Failed to fingerprint BuildADir / BuildBDir" }
    $buildFingerprints = ($buildFingerprintsJson -join "`n") | ConvertFrom-Json

    $reconstructedCmd = "pwsh -NoProfile -File stage0/web/editor/run-stage1-018.ps1 -OutputDir `"$OutputDir`" -SameBuildPairs $SameBuildPairs -HistoricalBatchPairs $HistoricalBatchPairs -NormalScenePairs $NormalScenePairs -DiagnosticPairs $DiagnosticPairs -CachePairs $CachePairs -ProbeControlPairs $ProbeControlPairs -WarmProfileControlPairs $WarmProfileControlPairs" + $(if ($SkipUnitTests) { " -SkipUnitTests" } else { "" })
    $experimentPlan = [ordered]@{
        schema = 2
        workOrder = "STAGE1-018"
        plannedAt = [DateTime]::UtcNow.ToString("o")
        batchId = $batchId
        shellHost = $consoleBeforeSnapshot.shellHost
        invocationCommand = $reconstructedCmd
        rawInvocationLine = $MyInvocation.Line
        buildADir = $BuildADir
        buildBDir = $BuildBDir
        buildFingerprints = $buildFingerprints
        sourceFilesSha256 = $sourceHashes
        protocol = [ordered]@{
            executionOrder = @(
                "historical-017-audit",
                "sameBuildAA (probe=OFF)",
                "sameBuildBB (probe=OFF)",
                "historicalBatch1 (probe=OFF)",
                "historicalBatch2 (probe=OFF)",
                "normalSceneAB (probe=OFF, require GODOTCSX_STAGE1_015_SUITE=PASS)",
                "diagnosticBreakdownAB (probe=ON)",
                "cacheColdVsWarmA (probe=ON, cold->warm)",
                "cacheColdVsWarmB (probe=ON, cold->warm)",
                "probeOverhead (B_016, probe OFF vs ON)",
                "warmProfileControlAB (probe=OFF, pre-warmed isolated profile + cache=disabled)"
            )
            serialExecution = $true
            cadenceComparabilityMaxDiffPct = 5
            exclusionRule = "Never drop completed samples; separate pairs whose frameDeltaP50Ms differs by > 5% into mismatchedPairs."
            maxRetriesPerSlot = 1
            retryableErrorClasses = @("httpServerStartFailed", "chromeLaunchFailed", "cdpConnectTimeout", "navigationTimeout")
            nonRetryableErrorClasses = @("checksFailed", "verifierRejected")
            attemptRetentionRule = "Each attempt writes to an independent raw/<stem>-attempt-<n>.json path; failed attempts and logs are never overwritten."
            pairCounts = [ordered]@{
                sameBuildAA = $SameBuildPairs
                sameBuildBB = $SameBuildPairs
                historicalBatch1 = $HistoricalBatchPairs
                historicalBatch2 = $HistoricalBatchPairs
                normalSceneAB = $NormalScenePairs
                diagnosticBreakdownAB = $DiagnosticPairs
                cacheColdVsWarmA = $CachePairs
                cacheColdVsWarmB = $CachePairs
                probeOverhead = $ProbeControlPairs
                warmProfileControlAB = $WarmProfileControlPairs
            }
        }
    }
    $experimentPlan | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $planPath -Encoding utf8

    # Step 1: Audit historical STAGE1-017 12 pairs strictly from raw files (read-only)
    Write-Output "[1/12] Auditing historical STAGE1-017 12 pairs..."
    $histAuditPath = Join-Path $outRoot "historical-017-audit.json"
    & $node -e 'const fs=require("fs"); const lib=require(process.argv[1]); const res=lib.auditHistorical017Samples({repoRoot:process.argv[2]}); fs.writeFileSync(process.argv[3], JSON.stringify(res,null,2)+"\n","utf8"); console.log("Historical 017 audit OK: pairs="+res.combined.totalPairs+" median="+res.combined.metrics.firstFrameMs.diff.median+"ms allHashesMatched="+res.allHashesMatchedExpectedBuild);' $attributionLib $repo $histAuditPath
    if ($LASTEXITCODE -ne 0) { throw "Historical 017 audit failed." }

    # Step 2: Uninstrumented Same-build control A/A (probe=OFF)
    Write-Output "[2/12] Running sameBuildAA ($SameBuildPairs pairs, script-benchmark, cache=disabled, probe=OFF)..."
    $sameBuildAA = [System.Collections.Generic.List[object]]::new()
    for ($p = 1; $p -le $SameBuildPairs; $p++) {
        $ord = if (($p % 2) -eq 1) { "A1->A2" } else { "A2->A1" }
        $s1 = ("same-aa-p{0:D2}-a1" -f $p)
        $s2 = ("same-aa-p{0:D2}-a2" -f $p)
        if ($ord -eq "A1->A2") {
            $r1 = Invoke-SingleProfileRun -Experiment "sameBuildAA" -PairIndex $p -SlotOrder $ord -SlotTag "a1" -BuildLabel "A_015" -WebDir $BuildADir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $false -OutputStem $s1
            $r2 = Invoke-SingleProfileRun -Experiment "sameBuildAA" -PairIndex $p -SlotOrder $ord -SlotTag "a2" -BuildLabel "A_015" -WebDir $BuildADir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $false -OutputStem $s2
        } else {
            $r2 = Invoke-SingleProfileRun -Experiment "sameBuildAA" -PairIndex $p -SlotOrder $ord -SlotTag "a2" -BuildLabel "A_015" -WebDir $BuildADir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $false -OutputStem $s2
            $r1 = Invoke-SingleProfileRun -Experiment "sameBuildAA" -PairIndex $p -SlotOrder $ord -SlotTag "a1" -BuildLabel "A_015" -WebDir $BuildADir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $false -OutputStem $s1
        }
        $sameBuildAA.Add([ordered]@{ pair = $p; order = $ord; baselineFile = $r1; candidateFile = $r2 })
    }

    # Step 3: Uninstrumented Same-build control B/B (probe=OFF)
    Write-Output "[3/12] Running sameBuildBB ($SameBuildPairs pairs, script-benchmark, cache=disabled, probe=OFF)..."
    $sameBuildBB = [System.Collections.Generic.List[object]]::new()
    for ($p = 1; $p -le $SameBuildPairs; $p++) {
        $ord = if (($p % 2) -eq 1) { "B1->B2" } else { "B2->B1" }
        $s1 = ("same-bb-p{0:D2}-b1" -f $p)
        $s2 = ("same-bb-p{0:D2}-b2" -f $p)
        if ($ord -eq "B1->B2") {
            $r1 = Invoke-SingleProfileRun -Experiment "sameBuildBB" -PairIndex $p -SlotOrder $ord -SlotTag "b1" -BuildLabel "B_016" -WebDir $BuildBDir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $false -OutputStem $s1
            $r2 = Invoke-SingleProfileRun -Experiment "sameBuildBB" -PairIndex $p -SlotOrder $ord -SlotTag "b2" -BuildLabel "B_016" -WebDir $BuildBDir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $false -OutputStem $s2
        } else {
            $r2 = Invoke-SingleProfileRun -Experiment "sameBuildBB" -PairIndex $p -SlotOrder $ord -SlotTag "b2" -BuildLabel "B_016" -WebDir $BuildBDir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $false -OutputStem $s2
            $r1 = Invoke-SingleProfileRun -Experiment "sameBuildBB" -PairIndex $p -SlotOrder $ord -SlotTag "b1" -BuildLabel "B_016" -WebDir $BuildBDir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $false -OutputStem $s1
        }
        $sameBuildBB.Add([ordered]@{ pair = $p; order = $ord; baselineFile = $r1; candidateFile = $r2 })
    }

    # Step 4: Uninstrumented Historical condition reproduction Batch 1 (probe=OFF)
    Write-Output "[4/12] Running historicalBatch1 ($HistoricalBatchPairs pairs, script-benchmark, cache=disabled, probe=OFF)..."
    $historicalBatch1 = [System.Collections.Generic.List[object]]::new()
    for ($p = 1; $p -le $HistoricalBatchPairs; $p++) {
        $ord = if (($p % 2) -eq 1) { "A->B" } else { "B->A" }
        $sA = ("hist-b1-p{0:D2}-a" -f $p)
        $sB = ("hist-b1-p{0:D2}-b" -f $p)
        if ($ord -eq "A->B") {
            $rA = Invoke-SingleProfileRun -Experiment "historicalBatch1" -PairIndex $p -SlotOrder $ord -SlotTag "a" -BuildLabel "A_015" -WebDir $BuildADir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $false -OutputStem $sA
            $rB = Invoke-SingleProfileRun -Experiment "historicalBatch1" -PairIndex $p -SlotOrder $ord -SlotTag "b" -BuildLabel "B_016" -WebDir $BuildBDir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $false -OutputStem $sB
        } else {
            $rB = Invoke-SingleProfileRun -Experiment "historicalBatch1" -PairIndex $p -SlotOrder $ord -SlotTag "b" -BuildLabel "B_016" -WebDir $BuildBDir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $false -OutputStem $sB
            $rA = Invoke-SingleProfileRun -Experiment "historicalBatch1" -PairIndex $p -SlotOrder $ord -SlotTag "a" -BuildLabel "A_015" -WebDir $BuildADir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $false -OutputStem $sA
        }
        $historicalBatch1.Add([ordered]@{ pair = $p; order = $ord; baselineFile = $rA; candidateFile = $rB })
    }

    # Step 5: Uninstrumented Historical condition reproduction Batch 2 (probe=OFF)
    Write-Output "[5/12] Running historicalBatch2 ($HistoricalBatchPairs pairs, script-benchmark, cache=disabled, probe=OFF)..."
    $historicalBatch2 = [System.Collections.Generic.List[object]]::new()
    for ($p = 1; $p -le $HistoricalBatchPairs; $p++) {
        $ord = if (($p % 2) -eq 1) { "B->A" } else { "A->B" }
        $sA = ("hist-b2-p{0:D2}-a" -f $p)
        $sB = ("hist-b2-p{0:D2}-b" -f $p)
        if ($ord -eq "A->B") {
            $rA = Invoke-SingleProfileRun -Experiment "historicalBatch2" -PairIndex $p -SlotOrder $ord -SlotTag "a" -BuildLabel "A_015" -WebDir $BuildADir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $false -OutputStem $sA
            $rB = Invoke-SingleProfileRun -Experiment "historicalBatch2" -PairIndex $p -SlotOrder $ord -SlotTag "b" -BuildLabel "B_016" -WebDir $BuildBDir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $false -OutputStem $sB
        } else {
            $rB = Invoke-SingleProfileRun -Experiment "historicalBatch2" -PairIndex $p -SlotOrder $ord -SlotTag "b" -BuildLabel "B_016" -WebDir $BuildBDir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $false -OutputStem $sB
            $rA = Invoke-SingleProfileRun -Experiment "historicalBatch2" -PairIndex $p -SlotOrder $ord -SlotTag "a" -BuildLabel "A_015" -WebDir $BuildADir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $false -OutputStem $sA
        }
        $historicalBatch2.Add([ordered]@{ pair = $p; order = $ord; baselineFile = $rA; candidateFile = $rB })
    }

    # Step 6: Uninstrumented Normal business scene A/B (probe=OFF, full 015 suite required!)
    Write-Output "[6/12] Running normalSceneAB ($NormalScenePairs pairs, mode=normal, cache=disabled, probe=OFF)..."
    $normalSceneAB = [System.Collections.Generic.List[object]]::new()
    for ($p = 1; $p -le $NormalScenePairs; $p++) {
        $ord = if (($p % 2) -eq 1) { "A->B" } else { "B->A" }
        $sA = ("normal-p{0:D2}-a" -f $p)
        $sB = ("normal-p{0:D2}-b" -f $p)
        if ($ord -eq "A->B") {
            $rA = Invoke-SingleProfileRun -Experiment "normalSceneAB" -PairIndex $p -SlotOrder $ord -SlotTag "a" -BuildLabel "A_015" -WebDir $BuildADir -Mode "normal" -CacheMode "disabled" -ProbeEnabled $false -OutputStem $sA
            $rB = Invoke-SingleProfileRun -Experiment "normalSceneAB" -PairIndex $p -SlotOrder $ord -SlotTag "b" -BuildLabel "B_016" -WebDir $BuildBDir -Mode "normal" -CacheMode "disabled" -ProbeEnabled $false -OutputStem $sB
        } else {
            $rB = Invoke-SingleProfileRun -Experiment "normalSceneAB" -PairIndex $p -SlotOrder $ord -SlotTag "b" -BuildLabel "B_016" -WebDir $BuildBDir -Mode "normal" -CacheMode "disabled" -ProbeEnabled $false -OutputStem $sB
            $rA = Invoke-SingleProfileRun -Experiment "normalSceneAB" -PairIndex $p -SlotOrder $ord -SlotTag "a" -BuildLabel "A_015" -WebDir $BuildADir -Mode "normal" -CacheMode "disabled" -ProbeEnabled $false -OutputStem $sA
        }
        $normalSceneAB.Add([ordered]@{ pair = $p; order = $ord; baselineFile = $rA; candidateFile = $rB })
    }

    # Step 7: Diagnostic instrumented breakdown A/B (probe=ON, separately tracked as diagnostic!)
    Write-Output "[7/12] Running diagnosticBreakdownAB ($DiagnosticPairs pairs, script-benchmark, cache=disabled, probe=ON)..."
    $diagnosticBreakdownAB = [System.Collections.Generic.List[object]]::new()
    for ($p = 1; $p -le $DiagnosticPairs; $p++) {
        $ord = if (($p % 2) -eq 1) { "A->B" } else { "B->A" }
        $sA = ("diag-p{0:D2}-a" -f $p)
        $sB = ("diag-p{0:D2}-b" -f $p)
        if ($ord -eq "A->B") {
            $rA = Invoke-SingleProfileRun -Experiment "diagnosticBreakdownAB" -PairIndex $p -SlotOrder $ord -SlotTag "a" -BuildLabel "A_015" -WebDir $BuildADir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $true -OutputStem $sA
            $rB = Invoke-SingleProfileRun -Experiment "diagnosticBreakdownAB" -PairIndex $p -SlotOrder $ord -SlotTag "b" -BuildLabel "B_016" -WebDir $BuildBDir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $true -OutputStem $sB
        } else {
            $rB = Invoke-SingleProfileRun -Experiment "diagnosticBreakdownAB" -PairIndex $p -SlotOrder $ord -SlotTag "b" -BuildLabel "B_016" -WebDir $BuildBDir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $true -OutputStem $sB
            $rA = Invoke-SingleProfileRun -Experiment "diagnosticBreakdownAB" -PairIndex $p -SlotOrder $ord -SlotTag "a" -BuildLabel "A_015" -WebDir $BuildADir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $true -OutputStem $sA
        }
        $diagnosticBreakdownAB.Add([ordered]@{ pair = $p; order = $ord; baselineFile = $rA; candidateFile = $rB })
    }

    # Step 8: Cold vs Warm cache comparison (A x 3, B x 3; same isolated profile & stable port per pair, --cache-profile immutable, probe=ON)
    Write-Output "[8/12] Running cacheColdVsWarmA & cacheColdVsWarmB ($CachePairs pairs each)..."
    $cacheColdVsWarmA = [System.Collections.Generic.List[object]]::new()
    for ($p = 1; $p -le $CachePairs; $p++) {
        $logicalKey = "cache-a-p$p"
        $sharedProf = New-OwnedChromeProfileDir -Purpose $logicalKey
        $fixedPort = Get-FreeLoopbackPort
        try {
            $rCold = Invoke-SingleProfileRun -Experiment "cacheColdVsWarmA" -PairIndex $p -SlotOrder "cold->warm" -SlotTag "cold" -BuildLabel "A_015" -WebDir $BuildADir -Mode "script-benchmark" -CacheMode "cold-enabled" -ProbeEnabled $true -OutputStem ("cache-a-p{0:D2}-cold" -f $p) -ReuseProfileDir $sharedProf -LogicalProfileKey $logicalKey -FixedHttpPort $fixedPort -ImmutableCache
            $rWarm = Invoke-SingleProfileRun -Experiment "cacheColdVsWarmA" -PairIndex $p -SlotOrder "cold->warm" -SlotTag "warm" -BuildLabel "A_015" -WebDir $BuildADir -Mode "script-benchmark" -CacheMode "warm-reuse" -ProbeEnabled $true -OutputStem ("cache-a-p{0:D2}-warm" -f $p) -ReuseProfileDir $sharedProf -LogicalProfileKey $logicalKey -FixedHttpPort $fixedPort -ImmutableCache
            $cacheColdVsWarmA.Add([ordered]@{ pair = $p; order = "cold->warm"; baselineFile = $rCold; candidateFile = $rWarm })
        } finally {
            Remove-OwnedChromeProfileDir -ProfileDir $sharedProf -Purpose $logicalKey
        }
    }
    $cacheColdVsWarmB = [System.Collections.Generic.List[object]]::new()
    for ($p = 1; $p -le $CachePairs; $p++) {
        $logicalKey = "cache-b-p$p"
        $sharedProf = New-OwnedChromeProfileDir -Purpose $logicalKey
        $fixedPort = Get-FreeLoopbackPort
        try {
            $rCold = Invoke-SingleProfileRun -Experiment "cacheColdVsWarmB" -PairIndex $p -SlotOrder "cold->warm" -SlotTag "cold" -BuildLabel "B_016" -WebDir $BuildBDir -Mode "script-benchmark" -CacheMode "cold-enabled" -ProbeEnabled $true -OutputStem ("cache-b-p{0:D2}-cold" -f $p) -ReuseProfileDir $sharedProf -LogicalProfileKey $logicalKey -FixedHttpPort $fixedPort -ImmutableCache
            $rWarm = Invoke-SingleProfileRun -Experiment "cacheColdVsWarmB" -PairIndex $p -SlotOrder "cold->warm" -SlotTag "warm" -BuildLabel "B_016" -WebDir $BuildBDir -Mode "script-benchmark" -CacheMode "warm-reuse" -ProbeEnabled $true -OutputStem ("cache-b-p{0:D2}-warm" -f $p) -ReuseProfileDir $sharedProf -LogicalProfileKey $logicalKey -FixedHttpPort $fixedPort -ImmutableCache
            $cacheColdVsWarmB.Add([ordered]@{ pair = $p; order = "cold->warm"; baselineFile = $rCold; candidateFile = $rWarm })
        } finally {
            Remove-OwnedChromeProfileDir -ProfileDir $sharedProf -Purpose $logicalKey
        }
    }

    # Step 9: Updated probe overhead control (B_016, probe OFF vs ON, balanced order)
    Write-Output "[9/12] Running probeOverhead ($ProbeControlPairs pairs on B_016, probe OFF vs ON)..."
    $probeOverhead = [System.Collections.Generic.List[object]]::new()
    for ($p = 1; $p -le $ProbeControlPairs; $p++) {
        $ord = if (($p % 2) -eq 1) { "off->on" } else { "on->off" }
        $sOff = ("probe-p{0:D2}-off" -f $p)
        $sOn = ("probe-p{0:D2}-on" -f $p)
        if ($ord -eq "off->on") {
            $rOff = Invoke-SingleProfileRun -Experiment "probeOverhead" -PairIndex $p -SlotOrder $ord -SlotTag "off" -BuildLabel "B_016" -WebDir $BuildBDir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $false -OutputStem $sOff
            $rOn = Invoke-SingleProfileRun -Experiment "probeOverhead" -PairIndex $p -SlotOrder $ord -SlotTag "on" -BuildLabel "B_016" -WebDir $BuildBDir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $true -OutputStem $sOn
        } else {
            $rOn = Invoke-SingleProfileRun -Experiment "probeOverhead" -PairIndex $p -SlotOrder $ord -SlotTag "on" -BuildLabel "B_016" -WebDir $BuildBDir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $true -OutputStem $sOn
            $rOff = Invoke-SingleProfileRun -Experiment "probeOverhead" -PairIndex $p -SlotOrder $ord -SlotTag "off" -BuildLabel "B_016" -WebDir $BuildBDir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $false -OutputStem $sOff
        }
        $probeOverhead.Add([ordered]@{ pair = $p; order = $ord; baselineFile = $rOff; candidateFile = $rOn })
    }

    # Step 10: Single-variable uninstrumented low-noise control — pre-warmed isolated Chrome profile + cache disabled (probe=OFF!)
    Write-Output "[10/12] Running warmProfileControlAB (1 warmup + $WarmProfileControlPairs balanced pairs, cache=disabled, probe=OFF)..."
    $warmProfileControlAB = [System.Collections.Generic.List[object]]::new()
    $warmProf = New-OwnedChromeProfileDir -Purpose "warm-profile-control"
    try {
        $null = Invoke-SingleProfileRun -Experiment "warmProfileWarmup" -PairIndex 0 -SlotOrder "warmup" -SlotTag "warmup" -BuildLabel "A_015" -WebDir $BuildADir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $false -OutputStem "warm-profile-warmup" -ReuseProfileDir $warmProf -LogicalProfileKey "warm-profile-control"
        for ($p = 1; $p -le $WarmProfileControlPairs; $p++) {
            $ord = if (($p % 2) -eq 1) { "A->B" } else { "B->A" }
            $sA = ("warmprof-p{0:D2}-a" -f $p)
            $sB = ("warmprof-p{0:D2}-b" -f $p)
            if ($ord -eq "A->B") {
                $rA = Invoke-SingleProfileRun -Experiment "warmProfileControlAB" -PairIndex $p -SlotOrder $ord -SlotTag "a" -BuildLabel "A_015" -WebDir $BuildADir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $false -OutputStem $sA -ReuseProfileDir $warmProf -LogicalProfileKey "warm-profile-control"
                $rB = Invoke-SingleProfileRun -Experiment "warmProfileControlAB" -PairIndex $p -SlotOrder $ord -SlotTag "b" -BuildLabel "B_016" -WebDir $BuildBDir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $false -OutputStem $sB -ReuseProfileDir $warmProf -LogicalProfileKey "warm-profile-control"
            } else {
                $rB = Invoke-SingleProfileRun -Experiment "warmProfileControlAB" -PairIndex $p -SlotOrder $ord -SlotTag "b" -BuildLabel "B_016" -WebDir $BuildBDir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $false -OutputStem $sB -ReuseProfileDir $warmProf -LogicalProfileKey "warm-profile-control"
                $rA = Invoke-SingleProfileRun -Experiment "warmProfileControlAB" -PairIndex $p -SlotOrder $ord -SlotTag "a" -BuildLabel "A_015" -WebDir $BuildADir -Mode "script-benchmark" -CacheMode "disabled" -ProbeEnabled $false -OutputStem $sA -ReuseProfileDir $warmProf -LogicalProfileKey "warm-profile-control"
            }
            $warmProfileControlAB.Add([ordered]@{ pair = $p; order = $ord; baselineFile = $rA; candidateFile = $rB })
        }
    } finally {
        Remove-OwnedChromeProfileDir -ProfileDir $warmProf -Purpose "warm-profile-control"
    }

    # Step 11: Write actual experiment manifest & run strict independent verifier
    Write-Output "[11/12] Verifying entire STAGE1-018 delivery strictly from raw records..."
    $manifestPath = Join-Path $outRoot "experiment-manifest.json"
    $manifest = [ordered]@{
        schema = 2
        workOrder = "STAGE1-018"
        generatedAt = [DateTime]::UtcNow.ToString("o")
        batchId = $batchId
        shellHost = $consoleBeforeSnapshot.shellHost
        invocationCommand = $reconstructedCmd
        planFile = "experiment-plan.json"
        planFileSha256 = Get-FileSha256Hex $planPath
        buildADir = $BuildADir
        buildBDir = $BuildBDir
        sourceFilesSha256 = $sourceHashes
        retries = @($retriesLog)
        attemptHistory = @($attemptHistory)
        experiments = [ordered]@{
            sameBuildAA = @($sameBuildAA)
            sameBuildBB = @($sameBuildBB)
            historicalBatch1 = @($historicalBatch1)
            historicalBatch2 = @($historicalBatch2)
            normalSceneAB = @($normalSceneAB)
            diagnosticBreakdownAB = @($diagnosticBreakdownAB)
            cacheColdVsWarmA = @($cacheColdVsWarmA)
            cacheColdVsWarmB = @($cacheColdVsWarmB)
            probeOverhead = @($probeOverhead)
            warmProfileControlAB = @($warmProfileControlAB)
        }
    }
    $manifest | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $manifestPath -Encoding utf8

    $verifiedPath = Join-Path $outRoot "startup-attribution-verified.json"
    $verRaw = & $node $verifierScript verify-delivery --evidence-root $outRoot --manifest $manifestPath --build-a-dir $BuildADir --build-b-dir $BuildBDir
    if ($LASTEXITCODE -ne 0) { throw "verify-stage1-018.cjs verify-delivery failed with exit $LASTEXITCODE" }
    ($verRaw -join "`n") | Set-Content -LiteralPath $verifiedPath -Encoding utf8
    $verifiedObj = ($verRaw -join "`n") | ConvertFrom-Json

    # Step 12: Run full regression suites & dual-clock unit tests AFTER all timing runs finish (zero interference!)
    $regressionSummary = [ordered]@{ skipped = [bool]$SkipUnitTests; allPassed = $false }
    if (-not $SkipUnitTests) {
        Write-Output "[12/12] Running host/scanner regressions and dual-clock unit tests (real + +30d)..."
        $regLogPath = Join-Path $outRoot "tests-regression.log"
        $realClockLogPath = Join-Path $outRoot "unit-tests-real-clock.log"
        $plus30dLogPath = Join-Path $outRoot "unit-tests-plus30d-clock.log"

        $hostRegOut = & $node (Join-Path $repo "stage0\tests\minigame-host-regression.cjs") 2>&1
        if ($LASTEXITCODE -ne 0) { $hostRegOut | Set-Content -LiteralPath $regLogPath -Encoding utf8; throw "minigame-host-regression.cjs failed" }
        $scanRegOut = & $node (Join-Path $repo "stage0\tests\wechat-wasm-scanner-regression.cjs") 2>&1
        if ($LASTEXITCODE -ne 0) { (@($hostRegOut) + @($scanRegOut)) | Set-Content -LiteralPath $regLogPath -Encoding utf8; throw "wechat-wasm-scanner-regression.cjs failed" }
        (@("=== minigame-host-regression.cjs ===") + @($hostRegOut) + @("=== wechat-wasm-scanner-regression.cjs ===") + @($scanRegOut)) | Set-Content -LiteralPath $regLogPath -Encoding utf8

        $testFiles = @(Get-ChildItem -LiteralPath $PSScriptRoot -Filter "*.test.cjs" | Sort-Object Name | ForEach-Object { $_.FullName })
        $realOut = & $node --test --test-concurrency=4 @testFiles 2>&1
        $realExit = $LASTEXITCODE
        $realOut | Set-Content -LiteralPath $realClockLogPath -Encoding utf8

        $clockHelper = Join-Path $PSScriptRoot "test-clock-plus30d.cjs"
        $plusOut = & $node --require $clockHelper --test --test-concurrency=4 @testFiles 2>&1
        $plusExit = $LASTEXITCODE
        $plusOut | Set-Content -LiteralPath $plus30dLogPath -Encoding utf8

        # R3: Strict dual-clock test parser (rejects missing counts, fail>0, skipped>0, cancelled>0, exitCode!=0, or tests<103!)
        $realParsedJson = & $node -e 'const fs=require("fs"), lib=require(process.argv[1]); const r=lib.parseNodeTestSummary(fs.readFileSync(process.argv[2],"utf8"), {exitCode:Number(process.argv[3]), minTests:103}); console.log(JSON.stringify(r));' $attributionLib $realClockLogPath "$realExit"
        $plusParsedJson = & $node -e 'const fs=require("fs"), lib=require(process.argv[1]); const r=lib.parseNodeTestSummary(fs.readFileSync(process.argv[2],"utf8"), {exitCode:Number(process.argv[3]), minTests:103}); console.log(JSON.stringify(r));' $attributionLib $plus30dLogPath "$plusExit"
        $realParsed = ($realParsedJson -join "`n") | ConvertFrom-Json
        $plusParsed = ($plusParsedJson -join "`n") | ConvertFrom-Json

        if (-not $realParsed.passed) {
            throw "Real-clock unit tests failed strict acceptance gate: $($realParsed.reasons -join '; ')"
        }
        if (-not $plusParsed.passed) {
            throw "+30d-clock unit tests failed strict acceptance gate: $($plusParsed.reasons -join '; ')"
        }

        $regressionSummary = [ordered]@{
            skipped = $false
            minigameHostRegressionPassed = $true
            wasmScannerRegressionPassed = $true
            testFileCount = $testFiles.Count
            realClock = $realParsed
            plus30dClock = $plusParsed
            allPassed = ($realParsed.passed -and $plusParsed.passed)
        }
    } else {
        $regressionSummary = [ordered]@{ skipped = $true; allPassed = $false }
    }

    $hygieneSummary = Write-ChromeTempHygieneReport -ThrowOnWriteError $true
    if (-not $hygieneSummary.allCleanupSucceeded) {
        throw "Chrome temp hygiene failed: leftover=$($hygieneSummary.leftoverCount), failed=$($hygieneSummary.cleanupFailedCount), surviving=$($hygieneSummary.survivingProcessTotal)"
    }
    if ($activeOwnedChromeProfiles.Count -eq 0) {
        $hygieneFinalized = $true
    }

    $histAuditObj = Get-Content -LiteralPath $histAuditPath -Raw | ConvertFrom-Json
    $fullPassed = [bool]($verifiedObj.passed -and $hygieneSummary.allCleanupSucceeded -and ($SkipUnitTests -or $regressionSummary.allPassed))
    $acceptance = [ordered]@{
        schema = 2
        workOrder = "STAGE1-018"
        generatedAt = [DateTime]::UtcNow.ToString("o")
        passed = $fullPassed
        batchId = $batchId
        shellHost = $consoleBeforeSnapshot.shellHost
        invocationCommand = $reconstructedCmd
        sourceFilesSha256 = $sourceHashes
        unitStandard = "MB (1 MB = 1,048,576 bytes); durations in ms"
        builds = $verifiedObj.builds
        historical017Summary = [ordered]@{
            totalPairs = $histAuditObj.combined.totalPairs
            comparablePairCount = $histAuditObj.combined.comparablePairCount
            allHashesMatched = $histAuditObj.allHashesMatchedExpectedBuild
            firstFrameDiffMedianMs = $histAuditObj.combined.metrics.firstFrameMs.diff.median
            beforeEngineDiffMedianMs = $histAuditObj.combined.metrics.beforeEngineMs.diff.median
            engineToFrameDiffMedianMs = $histAuditObj.combined.metrics.engineToFrameMs.diff.median
            slowerCount = $histAuditObj.combined.metrics.firstFrameMs.slowerCount
        }
        experimentsSummary = $verifiedObj.experiments
        nonZeroSteadyAllocCount = $verifiedObj.nonZeroSteadyAllocCount
        nonZeroSteadyAllocations = $verifiedObj.nonZeroSteadyAllocations
        retryCount = $retriesLog.Count
        retries = @($retriesLog)
        attemptCount = $attemptHistory.Count
        regressions = $regressionSummary
        chromeTempHygiene = [ordered]@{
            totalManagedProfiles = $hygieneSummary.totalManagedProfiles
            removedCount = $hygieneSummary.removedCount
            leftoverCount = $hygieneSummary.leftoverCount
            cleanupFailedCount = $hygieneSummary.cleanupFailedCount
            survivingProcessTotal = $hygieneSummary.survivingProcessTotal
            allCleanupSucceeded = $hygieneSummary.allCleanupSucceeded
        }
        artifacts = [ordered]@{
            experimentPlan = "experiment-plan.json"
            historical017Audit = "historical-017-audit.json"
            experimentManifest = "experiment-manifest.json"
            startupAttributionVerified = "startup-attribution-verified.json"
            chromeTempHygiene = "chrome-temp-hygiene.json"
            consoleHygiene = "console-hygiene.json"
            outputHashes = "output-hashes.json"
        }
    }
    $acceptancePath = Join-Path $outRoot "acceptance.json"
    $acceptance | ConvertTo-Json -Depth 14 | Set-Content -LiteralPath $acceptancePath -Encoding utf8

    # Cross-check acceptance.json + startup-attribution-verified.json strictly via independent verifier!
    $null = & $node $verifierScript verify-delivery --evidence-root $outRoot --manifest $manifestPath --build-a-dir $BuildADir --build-b-dir $BuildBDir --summary $verifiedPath --acceptance $acceptancePath
    if ($LASTEXITCODE -ne 0) {
        Remove-Item -LiteralPath $acceptancePath -Force -ErrorAction SilentlyContinue
        throw "Final cross-check of acceptance.json against raw records failed!"
    }

    # R3: Write complete output-hashes.json covering all raw files, logs, plan, manifest, verified, hygiene, & acceptance
    $outputHashesPath = Join-Path $outRoot "output-hashes.json"
    $outFiles = Get-ChildItem -LiteralPath $outRoot -Recurse -File | Where-Object { $_.FullName -ne $outputHashesPath } | Sort-Object FullName
    $hashEntries = [System.Collections.Generic.List[object]]::new()
    foreach ($f in $outFiles) {
        $hashEntries.Add([ordered]@{
            relativePath = [IO.Path]::GetRelativePath($outRoot, $f.FullName).Replace("\", "/")
            bytes = [long]$f.Length
            mb = [Math]::Round($f.Length / 1048576.0, 6)
            sha256 = Get-FileSha256Hex $f.FullName
        })
    }
    [ordered]@{
        schema = 1
        workOrder = "STAGE1-018"
        generatedAt = [DateTime]::UtcNow.ToString("o")
        batchId = $batchId
        fileCount = $hashEntries.Count
        files = @($hashEntries)
    } | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $outputHashesPath -Encoding utf8

    Write-Output "=== STAGE1-018 ROUND 2 COMPLETED SUCCESSFULLY ==="
    Write-Output "Acceptance=$acceptancePath"
} finally {
    $hygieneRewrittenInFinally = $false
    foreach ($kvp in @($activeOwnedChromeProfiles.GetEnumerator())) {
        try {
            Remove-OwnedChromeProfileDir -ProfileDir $kvp.Key -Purpose $kvp.Value
            $hygieneRewrittenInFinally = $true
        } catch {
            [Console]::Error.WriteLine("Cleanup error for $($kvp.Key): $($_.Exception.Message)")
            $hygieneRewrittenInFinally = $true
        }
    }
    if ($hygieneRewrittenInFinally -or (-not $hygieneFinalized)) {
        try { [void](Write-ChromeTempHygieneReport -ThrowOnWriteError $false); $hygieneRewrittenInFinally = $true } catch {}
    }

    if ($consoleBeforeSnapshot.hasConsole) {
        try { if ($consoleBeforeSnapshot.consoleInputCodePage -gt 0) { [void][GodotCsxConsoleCpNative018]::SetConsoleCP([uint32]$consoleBeforeSnapshot.consoleInputCodePage) } } catch {}
        try { if ($consoleBeforeSnapshot.consoleOutputCodePage -gt 0) { [void][GodotCsxConsoleCpNative018]::SetConsoleOutputCP([uint32]$consoleBeforeSnapshot.consoleOutputCodePage) } } catch {}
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
    if (Test-Path -LiteralPath $outRoot -PathType Container) {
        $consoleHygieneReport = [ordered]@{
            generatedAt = [DateTime]::UtcNow.ToString("o")
            workOrder = "STAGE1-018"
            restoredMatch = $consoleRestoredOk
            before = $consoleBeforeSnapshot
            after = $consoleAfterSnapshot
        }
        try {
            $consoleHygieneReport | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $consoleHygienePath -Encoding utf8
            $ohPath = Join-Path $outRoot "output-hashes.json"
            if (Test-Path -LiteralPath $ohPath -PathType Leaf) {
                $ohDoc = Get-Content -LiteralPath $ohPath -Raw | ConvertFrom-Json
                $fi = Get-Item -LiteralPath $consoleHygienePath
                $refreshSet = @("console-hygiene.json")
                if ($hygieneRewrittenInFinally -and (Test-Path -LiteralPath $chromeTempHygienePath -PathType Leaf)) {
                    $refreshSet += "chrome-temp-hygiene.json"
                }
                $list = [System.Collections.Generic.List[object]]::new()
                foreach ($item in @($ohDoc.files)) {
                    if ($refreshSet -notcontains $item.relativePath) { $list.Add($item) }
                }
                $list.Add([ordered]@{
                    relativePath = "console-hygiene.json"
                    bytes = [long]$fi.Length
                    mb = [Math]::Round($fi.Length / 1048576.0, 6)
                    sha256 = Get-FileSha256Hex $consoleHygienePath
                })
                if ($refreshSet -contains "chrome-temp-hygiene.json") {
                    $hfi = Get-Item -LiteralPath $chromeTempHygienePath
                    $list.Add([ordered]@{
                        relativePath = "chrome-temp-hygiene.json"
                        bytes = [long]$hfi.Length
                        mb = [Math]::Round($hfi.Length / 1048576.0, 6)
                        sha256 = Get-FileSha256Hex $chromeTempHygienePath
                    })
                }
                $ohDoc.files = @($list | Sort-Object relativePath)
                $ohDoc.fileCount = $ohDoc.files.Count
                $ohDoc | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $ohPath -Encoding utf8
            }
        } catch {}
    }
}
