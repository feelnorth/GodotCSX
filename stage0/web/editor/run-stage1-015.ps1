[CmdletBinding()]
param(
    [string]$OutputDir = ".generated-checks/work-orders/stage1/stage1-015/implementation-04",
    [ValidateSet("slim-2d-v2", "slim-2d")][string]$ModuleProfile = "slim-2d-v2",
    [string]$GodotEditor = $env:GODOT_EDITOR,
    [string]$DevToolsCli = "D:\soft\微信开发工具\微信web开发者工具\cli.bat",
    [string]$AppIdConfig = "",
    [string]$AudioFile = "",
    [string]$ExistingRunDir = "",
    [int]$DataPatchMinVersion = 2,
    [int]$AbPairs = 4,
    [int]$Jobs = 10,
    [switch]$RebuildWeb,
    [switch]$ResumeBuild
)

$ErrorActionPreference = "Stop"
if ($PSVersionTable.PSVersion.Major -lt 7) { throw "PowerShell 7 is required." }
if ($AbPairs -lt 3) { throw "AbPairs must be at least 3 for alternating A/B comparison against STAGE1-014." }

$repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..\..")).Path
$node = (Get-Command node).Source
$pwsh = Join-Path $PSHOME "pwsh.exe"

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

function Get-Stage1015ProtectedDirs([string]$CanonRepo) {
    $stage1Root = Join-Path $CanonRepo ".generated-checks\work-orders\stage1"
    $protectedDirs = [System.Collections.Generic.List[string]]::new()
    foreach ($archived in @("stage1-007", "stage1-008", "stage1-009", "stage1-010", "stage1-011", "stage1-012", "stage1-013", "stage1-014")) {
        $protectedDirs.Add((Join-Path $stage1Root $archived))
    }
    $s015Root = Join-Path $stage1Root "stage1-015"
    if (Test-Path -LiteralPath $s015Root -PathType Container) {
        foreach ($d in (Get-ChildItem -LiteralPath $s015Root -Directory -ErrorAction SilentlyContinue)) {
            $hasAcceptance = Test-Path -LiteralPath (Join-Path $d.FullName "acceptance.json") -PathType Leaf
            if ($hasAcceptance -or $d.Name -match '^(?:review|recheck|verification|release)-') {
                $protectedDirs.Add($d.FullName)
            }
        }
    }
    return @($protectedDirs)
}

function Get-NextRerunDir([string]$WorkOrderDir) {
    for ($i = 1; $i -le 99; $i++) {
        $candidate = Join-Path $WorkOrderDir ("rerun-{0:D2}" -f $i)
        if (-not (Test-Path -LiteralPath $candidate)) { return $candidate }
    }
    return Join-Path $WorkOrderDir ("rerun-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
}

function Assert-SafeStage1015OutputDir([string]$CandidateOutRoot, [string]$RepoRoot, [string[]]$ProtectedSnapshot) {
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
        $existingPkg = Join-Path $canonOut "acceptance-package"
        if (Test-Path -LiteralPath $existingPkg) {
            $packager = Join-Path $RepoRoot "stage0\minigame\build-wechat-minigame.cjs"
            & $node -e 'require(process.argv[1]).assertReplaceablePackage(process.argv[2])' $packager $existingPkg
            if ($LASTEXITCODE -ne 0) { throw "Refusing to overwrite unrecognized or mixed acceptance-package: $existingPkg" }
        }
        $allowedRootEntries = @(
            "acceptance.json",
            "acceptance-preflight.json",
            "acceptance-package",
            "ab-vs-014",
            "allocation-baseline",
            "build",
            "build-input-audit.json",
            "script-benchmark",
            "fault-injection-desktop",
            "fault-injection-worker",
            "startup-log-diff.json",
            "data-patch-v2",
            "desktop-web-reverified.json",
            "desktop-web-stage1-015-verified.json",
            "devtools-stage1-015-verified.json",
            "devtools-acceptance-probe",
            "diagnostic-runs",
            "imported-evidence",
            "chrome-worker-regression",
            "chrome-worker-014-legacy",
            "chrome-worker-013-legacy",
            "chrome-worker-012-legacy",
            "chrome-worker-011-legacy",
            "chrome-worker-010-legacy",
            "chrome-worker-009-legacy",
            "templates",
            "devtools-runtime-verified.json",
            "devtools-audio-event-injection-verified.json",
            "devtools-data-patch-applied-verified.json",
            "devtools-data-patch-fallback-verified.json",
            "devtools-acceptance-panel-imported.json",
            "evidence-summary.json",
            "probe-replay.json",
            "probe-012-replay.json",
            "devtools-launch.log",
            "devtools-sessions.log",
            "repackage.log",
            "tests-regression.log",
            "unit-tests-plus30d-clock.log",
            "git-bash-rerun01.log",
            "git-bash-rerun03.log",
            "git-bash-rerun05.log",
            "git-bash-rerun07.log",
            "mutations-replay.json",
            "REPORT.md",
            "run.log"
        )
        foreach ($entry in (Get-ChildItem -LiteralPath $canonOut -Force -ErrorAction SilentlyContinue)) {
            if ($allowedRootEntries -notcontains $entry.Name) {
                throw "Refusing OutputDir containing unrecognized non-STAGE1-015 entry '$($entry.Name)': $canonOut"
            }
        }
    }
}

$protectedSnapshotAtStart = Get-Stage1015ProtectedDirs -CanonRepo (Get-CanonicalPath $repo)

$outRoot = [IO.Path]::GetFullPath($OutputDir, $repo)
if (-not $PSBoundParameters.ContainsKey('OutputDir') -and (Test-Path -LiteralPath (Join-Path $outRoot 'acceptance.json'))) {
    $outRoot = Get-NextRerunDir -WorkOrderDir (Split-Path -Parent $outRoot)
    Write-Output "Preserving previous delivery. OutputDir=$outRoot"
}
$useExistingRun = (-not $RebuildWeb) -and (-not [string]::IsNullOrWhiteSpace($ExistingRunDir))
if ($useExistingRun) {
    $runDir = [IO.Path]::GetFullPath($ExistingRunDir, $repo)
    if ((Test-PathWithinOrEqual $runDir $outRoot) -or
        ((Test-PathWithinOrEqual $outRoot $runDir) -and
         -not (Test-PathWithinOrEqual (Join-Path $outRoot 'build') $runDir))) {
        throw "Refusing OutputDir overlapping read-only ExistingRunDir: $runDir"
    }
}
Assert-SafeStage1015OutputDir -CandidateOutRoot $outRoot -RepoRoot $repo -ProtectedSnapshot $protectedSnapshotAtStart

$prevActiveWo = $env:GODOTCSX_ACTIVE_WORK_ORDER
$prevProtSnap = $env:GODOTCSX_PROTECTED_DIRS_SNAPSHOT
$prevOutputEncoding = $OutputEncoding
$prevConsoleOutputEncoding = $null
try { $prevConsoleOutputEncoding = [Console]::OutputEncoding } catch {}
$utf8NoBomEnc = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = $utf8NoBomEnc
try { [Console]::OutputEncoding = $utf8NoBomEnc } catch {}

$env:GODOTCSX_ACTIVE_WORK_ORDER = "stage1-015"
$env:GODOTCSX_PROTECTED_DIRS_SNAPSHOT = (ConvertTo-Json -InputObject @($protectedSnapshotAtStart) -Compress)

$ephemeralKeyDir = Join-Path $env:TEMP ("godotcsx-015-ephemeral-key-" + [guid]::NewGuid().ToString("N"))

try {
    $buildRoot = Join-Path $outRoot "build"
    $benchDir = Join-Path $outRoot "script-benchmark"
    $abDir = Join-Path $outRoot "ab-vs-014"
    $fiDesktopDir = Join-Path $outRoot "fault-injection-desktop"
    $fiWorkerDir = Join-Path $outRoot "fault-injection-worker"
    $pkgDir = Join-Path $outRoot "acceptance-package"
    $patchV2Dir = Join-Path $outRoot "data-patch-v2"
    $cleanProbeDir = Join-Path $outRoot "devtools-acceptance-probe"
    $diagDir = Join-Path $outRoot "diagnostic-runs"
    $importDir = Join-Path $outRoot "imported-evidence"
    $cwDir = Join-Path $outRoot "chrome-worker-regression"
    $cw014Dir = Join-Path $outRoot "chrome-worker-014-legacy"
    $cw013Dir = Join-Path $outRoot "chrome-worker-013-legacy"
    $cw012Dir = Join-Path $outRoot "chrome-worker-012-legacy"
    $cw011Dir = Join-Path $outRoot "chrome-worker-011-legacy"
    $cw010Dir = Join-Path $outRoot "chrome-worker-010-legacy"
    $cw009Dir = Join-Path $outRoot "chrome-worker-009-legacy"
    $templatesDir = Join-Path $outRoot "templates"

    $stage1004Runner = Join-Path $PSScriptRoot "run-stage1-004.ps1"
    $benchVerifier = Join-Path $PSScriptRoot "verify-script-benchmark.cjs"
    $stage1015Verifier = Join-Path $PSScriptRoot "verify-stage1-015.cjs"
    $packagerScript = Join-Path $repo "stage0\minigame\build-wechat-minigame.cjs"
    $patchBuilderScript = Join-Path $repo "stage0\minigame\build-data-patch.cjs"
    $patchServerScript = Join-Path $repo "stage0\minigame\serve-data-patch-loopback.cjs"
    $workflowScript = Join-Path $repo "stage0\minigame\wechat-devtools-workflow.cjs"
    $importerScript = Join-Path $repo "stage0\minigame\import-wechat-evidence.cjs"
    $diagScript = Join-Path $repo "stage0\minigame\capture-devtools-diagnostic.cjs"
    $miniGameChromeRunner = Join-Path $repo "stage0\minigame\run-minigame-chrome-checks.mjs"
    $miniGameVerifier = Join-Path $PSScriptRoot "verify-minigame-smoke.cjs"
    $logDiffScript = Join-Path $repo "stage0\tools\compare-startup-logs.cjs"

    $preflightPath = Join-Path $outRoot "acceptance-preflight.json"
    $buildInputAuditPath = Join-Path $outRoot "build-input-audit.json"
    $desktopReverifiedPath = Join-Path $outRoot "desktop-web-reverified.json"
    $desktopStage1015Path = Join-Path $outRoot "desktop-web-stage1-015-verified.json"
    $devtoolsStage1015Path = Join-Path $outRoot "devtools-stage1-015-verified.json"
    $workerStage1015Path = Join-Path $cwDir "stage1-015-verified.json"
    $startupLogDiffPath = Join-Path $outRoot "startup-log-diff.json"
    $abSummaryPath = Join-Path $abDir "performance-ab.json"
    $chromeWorkerVerifiedPath = Join-Path $cwDir "minigame-verified.json"
    $chromeWorker014VerifiedPath = Join-Path $cw014Dir "minigame-verified.json"
    $chromeWorker013VerifiedPath = Join-Path $cw013Dir "minigame-verified.json"
    $chromeWorker012VerifiedPath = Join-Path $cw012Dir "minigame-verified.json"
    $chromeWorker011VerifiedPath = Join-Path $cw011Dir "minigame-verified.json"
    $chromeWorker010VerifiedPath = Join-Path $cw010Dir "minigame-verified.json"
    $chromeWorker009VerifiedPath = Join-Path $cw009Dir "minigame-verified.json"
    $devtoolsRuntimeVerifiedPath = Join-Path $outRoot "devtools-runtime-verified.json"
    $devtoolsAudioInjVerifiedPath = Join-Path $outRoot "devtools-audio-event-injection-verified.json"
    $devtoolsPatchAppliedVerifiedPath = Join-Path $outRoot "devtools-data-patch-applied-verified.json"
    $devtoolsPatchFallbackVerifiedPath = Join-Path $outRoot "devtools-data-patch-fallback-verified.json"
    $devtoolsPanelImportedPath = Join-Path $outRoot "devtools-acceptance-panel-imported.json"
    $evidenceSummaryPath = Join-Path $outRoot "evidence-summary.json"
    $sessionLogPath = Join-Path $outRoot "devtools-sessions.log"
    $accOut = Join-Path $outRoot "acceptance.json"

    $outerEnvAppId = $env:GODOTCSX_WECHAT_APP_ID
    $outerCliToken = $env:WECHAT_DEVTOOLS_CLI_TOKEN
    $outerSecrets = @($outerEnvAppId, $outerCliToken) | Where-Object { $_ -and $_.Trim().Length -ge 4 -and $_.Trim().ToLowerInvariant() -ne "touristappid" }

    function Redact-Text([string]$Text, [string[]]$Secrets) {
        $res = if ($null -eq $Text) { "" } else { $Text }
        foreach ($s in $Secrets) {
            if ($s) { $res = $res.Replace($s.Trim(), "[REDACTED_SECRET]") }
        }
        return $res
    }

    function Write-DevToolsSessionLog([string]$Line) {
        $entry = "$([DateTime]::UtcNow.ToString('o')) $(Redact-Text $Line $outerSecrets)"
        Add-Content -LiteralPath $sessionLogPath -Value $entry -Encoding utf8
    }

    function Get-Median([double[]]$Values) {
        $valid = @($Values | Where-Object { $null -ne $_ } | Sort-Object)
        if ($valid.Count -eq 0) { return $null }
        $mid = [int][Math]::Floor($valid.Count / 2)
        if ($valid.Count % 2 -eq 1) { return [Math]::Round([double]$valid[$mid], 3) }
        return [Math]::Round(([double]$valid[$mid - 1] + [double]$valid[$mid]) / 2.0, 3)
    }

    function Invoke-ChromeScriptBenchmark {
        param(
            [Parameter(Mandatory)][string]$TargetWebDir,
            [Parameter(Mandatory)][int]$ExpectedAotCount,
            [Parameter(Mandatory)][string]$WorkOutDir,
            [switch]$VerifyStage1015Allocation
        )
        New-Item -ItemType Directory -Force -Path $WorkOutDir | Out-Null
        $benchOutput = Join-Path $WorkOutDir "chrome-script-benchmark.json"
        $benchVerifiedPath = Join-Path $WorkOutDir "script-benchmark-verified.json"
        $allocVerifiedPath = Join-Path $WorkOutDir "stage1-015-allocation-verified.json"
        $benchLog = Join-Path $WorkOutDir "chrome-script-benchmark.log"
        $profile = Join-Path $env:TEMP ("godotcsx-015-bench-" + [guid]::NewGuid().ToString("N"))
        $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
        $listener.Start(); $port = $listener.LocalEndpoint.Port; $listener.Stop()
        $server = $null; $chrome = $null
        try {
            $server = Start-Process -WindowStyle Hidden -FilePath $node `
                -ArgumentList @("`"$repo/stage0/web/serve-stage0.mjs`"", "--root", "`"$TargetWebDir`"", "--port", "$port") `
                -PassThru -RedirectStandardOutput (Join-Path $WorkOutDir "bench-http.log") -RedirectStandardError (Join-Path $WorkOutDir "bench-http.err")
            $chrome = Start-Process -WindowStyle Hidden -FilePath "C:\Program Files\Google\Chrome\Application\chrome.exe" `
                -ArgumentList @("--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-extensions", "--enable-unsafe-swiftshader", "--remote-debugging-port=0", "--user-data-dir=`"$profile`"", "about:blank") `
                -PassThru
            $until = (Get-Date).AddSeconds(30)
            while (-not (Test-Path (Join-Path $profile "DevToolsActivePort")) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 200 }
            if (-not (Test-Path (Join-Path $profile "DevToolsActivePort"))) { throw "Chrome did not start for 1000-node script benchmark." }
            $endpoint = "http://127.0.0.1:" + (Get-Content (Join-Path $profile "DevToolsActivePort") -First 1)
            & $node (Join-Path $repo "stage0/web/run-chrome-checks.mjs") `
                --route "net10-aot-strip-eh-js" `
                --url "http://127.0.0.1:$port/index.html" `
                --output $benchOutput `
                --artifact-directory $TargetWebDir `
                --chrome-endpoint $endpoint `
                --timeout-ms 120000 `
                --aot-strip `
                --script-benchmark *> $benchLog
            if ($LASTEXITCODE -ne 0) { throw "Chrome 1000-node script benchmark failed; see $benchLog" }
        } finally {
            if ($server -and -not $server.HasExited) { Stop-Process -Id $server.Id -ErrorAction SilentlyContinue }
            if ($chrome -and -not $chrome.HasExited) { Stop-Process -Id $chrome.Id -ErrorAction SilentlyContinue }
            Start-Sleep -Milliseconds 300
            if (Test-Path -LiteralPath $profile) { Remove-Item -LiteralPath $profile -Recurse -Force -ErrorAction SilentlyContinue }
        }
        $verifiedJson = & $node $benchVerifier $benchOutput "net10-aot-strip-eh-js" "$ExpectedAotCount"
        if ($LASTEXITCODE -ne 0) { throw "verify-script-benchmark.cjs failed" }
        $verifiedJson | Set-Content -LiteralPath $benchVerifiedPath -Encoding utf8
        $baseObj = ($verifiedJson -join "`n") | ConvertFrom-Json

        $rawRec = Get-Content -LiteralPath $benchOutput -Raw | ConvertFrom-Json
        $engineConsole = @($rawRec.events | Where-Object {
            $_.type -eq "console" -and $null -ne $_.timestamp -and (@($_.values) | Where-Object { [string]$_ -like "Godot Engine v*" }).Count -gt 0
        }) | Select-Object -First 1
        if (-not $engineConsole) { throw "Missing 'Godot Engine v*' startup console marker in $benchOutput" }
        $timeOrigin = if ($rawRec.firstFrameMeasurement) { [double]$rawRec.firstFrameMeasurement.timeOrigin } else { $null }
        $firstFrameTs = if ($rawRec.firstFrameMeasurement) { [double]$rawRec.firstFrameMeasurement.eventTimestamp } else { $null }
        $beforeEngineMs = if ($null -ne $timeOrigin) { [Math]::Round([double]$engineConsole.timestamp - $timeOrigin, 3) } else { $null }
        $engineToFrameMs = if ($null -ne $firstFrameTs) { [Math]::Round($firstFrameTs - [double]$engineConsole.timestamp, 3) } else { $null }

        $allocObj = $null
        if ($VerifyStage1015Allocation) {
            $allocRaw = & $node $stage1015Verifier benchmark $benchOutput "net10-aot-strip-eh-js" "$ExpectedAotCount" --max-steady-bytes 0
            if ($LASTEXITCODE -ne 0) { throw "verify-stage1-015.cjs benchmark failed for $benchOutput" }
            $allocRaw | Set-Content -LiteralPath $allocVerifiedPath -Encoding utf8
            $allocObj = ($allocRaw -join "`n") | ConvertFrom-Json
        }
        return [pscustomobject]@{
            rawPath = $benchOutput
            verifiedPath = $benchVerifiedPath
            allocVerifiedPath = if ($VerifyStage1015Allocation) { $allocVerifiedPath } else { $null }
            base = $baseObj
            alloc = $allocObj
            beforeEngineMs = $beforeEngineMs
            engineToFrameMs = $engineToFrameMs
        }
    }

    function Invoke-DesktopFaultInjection {
        param(
            [Parameter(Mandatory)][string]$TargetWebDir,
            [Parameter(Mandatory)][string]$WorkOutDir
        )
        New-Item -ItemType Directory -Force -Path $WorkOutDir | Out-Null
        $fiOutput = Join-Path $WorkOutDir "chrome-fault-injection.json"
        $fiVerifiedPath = Join-Path $WorkOutDir "fault-injection-verified.json"
        $fiLog = Join-Path $WorkOutDir "chrome-fault-injection.log"
        $profile = Join-Path $env:TEMP ("godotcsx-015-fid-" + [guid]::NewGuid().ToString("N"))
        $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
        $listener.Start(); $port = $listener.LocalEndpoint.Port; $listener.Stop()
        $server = $null; $chrome = $null
        try {
            $server = Start-Process -WindowStyle Hidden -FilePath $node `
                -ArgumentList @("`"$repo/stage0/web/serve-stage0.mjs`"", "--root", "`"$TargetWebDir`"", "--port", "$port") `
                -PassThru -RedirectStandardOutput (Join-Path $WorkOutDir "fi-http.log") -RedirectStandardError (Join-Path $WorkOutDir "fi-http.err")
            $chrome = Start-Process -WindowStyle Hidden -FilePath "C:\Program Files\Google\Chrome\Application\chrome.exe" `
                -ArgumentList @("--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-extensions", "--enable-unsafe-swiftshader", "--remote-debugging-port=0", "--user-data-dir=`"$profile`"", "about:blank") `
                -PassThru
            $until = (Get-Date).AddSeconds(30)
            while (-not (Test-Path (Join-Path $profile "DevToolsActivePort")) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 200 }
            if (-not (Test-Path (Join-Path $profile "DevToolsActivePort"))) { throw "Chrome did not start for Desktop Web fault-injection." }
            $endpoint = "http://127.0.0.1:" + (Get-Content (Join-Path $profile "DevToolsActivePort") -First 1)
            & $node (Join-Path $repo "stage0/web/run-chrome-checks.mjs") `
                --route "net10-aot-strip-eh-js" `
                --url "http://127.0.0.1:$port/index.html" `
                --output $fiOutput `
                --artifact-directory $TargetWebDir `
                --chrome-endpoint $endpoint `
                --timeout-ms 90000 `
                --aot-strip `
                --fault-injection *> $fiLog
            if ($LASTEXITCODE -ne 0) { throw "Desktop Web isolated fault-injection run failed; see $fiLog" }
        } finally {
            if ($server -and -not $server.HasExited) { Stop-Process -Id $server.Id -ErrorAction SilentlyContinue }
            if ($chrome -and -not $chrome.HasExited) { Stop-Process -Id $chrome.Id -ErrorAction SilentlyContinue }
            Start-Sleep -Milliseconds 300
            if (Test-Path -LiteralPath $profile) { Remove-Item -LiteralPath $profile -Recurse -Force -ErrorAction SilentlyContinue }
        }
        $verifiedRaw = & $node $stage1015Verifier fault-injection $fiOutput "desktop-web-fault-injection"
        if ($LASTEXITCODE -ne 0) { throw "verify-stage1-015.cjs fault-injection failed on Desktop Web" }
        $verifiedRaw | Set-Content -LiteralPath $fiVerifiedPath -Encoding utf8
        return [pscustomobject]@{
            rawPath = $fiOutput
            verifiedPath = $fiVerifiedPath
            verified = (($verifiedRaw -join "`n") | ConvertFrom-Json)
        }
    }

    function Invoke-MiniGameWorkerSmoke {
        param(
            [Parameter(Mandatory)][string]$TargetPackageDir,
            [Parameter(Mandatory)][string]$TargetWebDir,
            [Parameter(Mandatory)][string]$TargetBuildManifestPath,
            [Parameter(Mandatory)][string]$TargetTemplateHashesPath,
            [Parameter(Mandatory)][string]$WorkOutDir,
            [Parameter(Mandatory)][string]$HostProfile,
            [switch]$RequireStage1010,
            [switch]$RequireStage1011,
            [switch]$RequireStage1015,
            [switch]$FaultInjection
        )
        New-Item -ItemType Directory -Force -Path $WorkOutDir | Out-Null
        $smokeOutput = Join-Path $WorkOutDir $(if ($FaultInjection) { "chrome-minigame-fault-injection.raw.json" } else { "chrome-minigame.raw.json" })
        $smokeLog = Join-Path $WorkOutDir "minigame-chrome.log"
        $verifiedOut = Join-Path $WorkOutDir $(if ($FaultInjection) { "fault-injection-verified.json" } else { "minigame-verified.json" })
        $profile = Join-Path $env:TEMP ("godotcsx-015-mg-" + [guid]::NewGuid().ToString("N"))
        $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
        $listener.Start(); $port = $listener.LocalEndpoint.Port; $listener.Stop()
        $server = $null; $chrome = $null
        try {
            $pckTxt = Join-Path $TargetPackageDir "subpackage\assets\godot.pck.bin.txt"
            $pckPath = if (Test-Path -LiteralPath $pckTxt) { $pckTxt } else { Join-Path $TargetPackageDir "subpackage\assets\godot.pck" }
            $serverArgs = @(
                "`"$repo/stage0/web/serve-stage0.mjs`"",
                "--root", "`"$TargetPackageDir`"",
                "--output-root", "`"$WorkOutDir`"",
                "--port", "$port",
                "--mini-game-wasm-path", "`"$TargetPackageDir/subpackage/godot/godot.wasm.br`"",
                "--mini-game-package-path", "`"$pckPath`"",
                "--mini-game-godot-runtime-path", "`"$TargetPackageDir/code/godot.runtime.js`"",
                "--mini-game-mono-runtime-path", "`"$TargetPackageDir/code/runtime.js`""
            )
            $server = Start-Process -WindowStyle Hidden -FilePath $node -ArgumentList $serverArgs `
                -PassThru -RedirectStandardOutput (Join-Path $WorkOutDir "minigame-http.log") -RedirectStandardError (Join-Path $WorkOutDir "minigame-http.err")
            $chrome = Start-Process -WindowStyle Hidden -FilePath "C:\Program Files\Google\Chrome\Application\chrome.exe" `
                -ArgumentList @("--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-extensions", "--enable-unsafe-swiftshader", "--remote-debugging-port=0", "--user-data-dir=`"$profile`"", "about:blank") `
                -PassThru
            $until = (Get-Date).AddSeconds(30)
            while (-not (Test-Path (Join-Path $profile "DevToolsActivePort")) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 200 }
            if (-not (Test-Path (Join-Path $profile "DevToolsActivePort"))) { throw "Chrome did not start for mini-game smoke ($HostProfile)." }
            $endpoint = "http://127.0.0.1:" + (Get-Content (Join-Path $profile "DevToolsActivePort") -First 1)

            $runnerArgs = @(
                $miniGameChromeRunner,
                "--route", "net10-aot-strip-eh-js",
                "--url", "http://127.0.0.1:$port/chrome-host-smoke.html",
                "--output", $smokeOutput,
                "--output-root", $WorkOutDir,
                "--worker-output-name", $(if ($FaultInjection) { "chrome-minigame-worker-fault.raw.json" } else { "chrome-minigame-worker.raw.json" }),
                "--package-directory", $TargetPackageDir,
                "--web-directory", $TargetWebDir,
                "--chrome-endpoint", $endpoint,
                "--host-profile", $HostProfile,
                "--timeout-ms", "90000",
                "--aot-strip"
            )
            if ($RequireStage1015) { $runnerArgs += "--require-stage1-015" }
            if ($FaultInjection) { $runnerArgs += "--fault-injection" }
            & $node @runnerArgs *> $smokeLog
            if ($LASTEXITCODE -ne 0) { throw "Chrome Worker smoke ($HostProfile, fault=$FaultInjection) failed; see $smokeLog" }
        } finally {
            if ($server -and -not $server.HasExited) { Stop-Process -Id $server.Id -ErrorAction SilentlyContinue }
            if ($chrome -and -not $chrome.HasExited) { Stop-Process -Id $chrome.Id -ErrorAction SilentlyContinue }
            Start-Sleep -Milliseconds 300
            if (Test-Path -LiteralPath $profile) { Remove-Item -LiteralPath $profile -Recurse -Force -ErrorAction SilentlyContinue }
        }
        if ($FaultInjection) {
            $fiRaw = & $node $stage1015Verifier fault-injection $smokeOutput "chrome-worker-fault-injection"
            if ($LASTEXITCODE -ne 0) { throw "verify-stage1-015.cjs fault-injection failed on Chrome Worker" }
            $fiRaw | Set-Content -LiteralPath $verifiedOut -Encoding utf8
            return [pscustomobject]@{
                rawPath = $smokeOutput
                verifiedPath = $verifiedOut
                verified = (($fiRaw -join "`n") | ConvertFrom-Json)
            }
        }
        $verifyArgs = @($miniGameVerifier)
        if ($RequireStage1010) { $verifyArgs += "--require-stage1-010" }
        if ($RequireStage1011) { $verifyArgs += "--require-stage1-011" }
        $verifyArgs += @($smokeOutput, (Join-Path $TargetPackageDir "package-manifest.json"), $TargetBuildManifestPath, $TargetTemplateHashesPath, $TargetWebDir, $TargetPackageDir)
        $cwVerified = & $node @verifyArgs
        if ($LASTEXITCODE -ne 0) { throw "verify-minigame-smoke.cjs ($HostProfile) failed" }
        $cwVerified | Set-Content -LiteralPath $verifiedOut -Encoding utf8
        return (($cwVerified -join "`n") | ConvertFrom-Json)
    }

    if (Test-Path -LiteralPath $accOut) { throw "Refusing to overwrite completed acceptance.json: $accOut" }
    if (Test-Path -LiteralPath $sessionLogPath) { Remove-Item -LiteralPath $sessionLogPath -Force }
    New-Item -ItemType Directory -Force -Path $outRoot, $buildRoot, $benchDir, $abDir, $fiDesktopDir, $fiWorkerDir, $patchV2Dir, $cleanProbeDir, $diagDir, $importDir, $cwDir, $cw014Dir, $cw013Dir, $cw012Dir, $cw011Dir, $cw010Dir, $cw009Dir, $templatesDir, $ephemeralKeyDir | Out-Null

    # 1. Build new slim-2d-v2 aot-strip Web build (or read-only re-verify ExistingRunDir).
    $desktopEvidencePath = $null
    $buildInputAuditObj = $null
    if ($useExistingRun) {
        $buildManifestPath = Join-Path $runDir "build-manifest.json"
        $templateHashesPath = Join-Path $runDir "template-hashes.json"
        $existingVerifiedPath = Join-Path $runDir "verified.json"
        if (-not (Test-Path -LiteralPath $buildManifestPath) -or -not (Test-Path -LiteralPath $existingVerifiedPath)) {
            throw "ExistingRunDir missing build-manifest.json or verified.json: $runDir"
        }
        $bm = Get-Content -LiteralPath $buildManifestPath -Raw | ConvertFrom-Json
        if (($bm.moduleProfile) -ne $ModuleProfile) {
            throw "ExistingRunDir moduleProfile '$($bm.moduleProfile)' mismatches requested '$ModuleProfile'"
        }
        $bmCreatedUtc = if ($bm.createdAt -is [DateTime]) {
            if ($bm.createdAt.Kind -eq [DateTimeKind]::Utc) { $bm.createdAt } else { $bm.createdAt.ToUniversalTime() }
        } else {
            [DateTimeOffset]::Parse([string]$bm.createdAt).UtcDateTime
        }
        $checkedInputs = [System.Collections.Generic.List[object]]::new()
        foreach ($entry in $bm.inputHashes) {
            if (-not (Test-Path -LiteralPath $entry.path -PathType Leaf)) {
                throw "ExistingRunDir build input missing: $($entry.path)"
            }
            $fi = Get-Item -LiteralPath $entry.path
            $actualHash = (Get-FileHash -LiteralPath $entry.path -Algorithm SHA256).Hash
            if ($actualHash -ne $entry.sha256) {
                throw "ExistingRunDir build input SHA-256 changed since build: $($entry.path)"
            }
            if ($fi.LastWriteTimeUtc -gt $bmCreatedUtc.AddSeconds(5)) {
                throw "ExistingRunDir build input mtime ($($fi.LastWriteTimeUtc.ToString('o'))) is newer than build createdAt ($($bmCreatedUtc.ToString('o'))): $($entry.path)"
            }
            $checkedInputs.Add([ordered]@{
                path = $entry.path
                sha256 = $actualHash
                lastWriteTimeUtc = $fi.LastWriteTimeUtc.ToString("o")
                hashMatched = $true
                mtimeNotNewerThanBuild = $true
            })
        }
        $buildInputAuditObj = [ordered]@{
            verifiedAt = [DateTime]::UtcNow.ToString("o")
            reusedBuildRunDir = ([IO.Path]::GetRelativePath($repo, $runDir)).Replace('\', '/')
            buildCreatedAt = $bm.createdAt
            checkedInputCount = $checkedInputs.Count
            allHashesAndMtimesUnchanged = $true
            inputs = @($checkedInputs)
        }
        $buildInputAuditObj | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $buildInputAuditPath -Encoding utf8

        $reverified = & $node (Join-Path $PSScriptRoot "verify-stage1-004.cjs") $runDir $bm.projectRoot "TravelRate" "aot-strip" $ModuleProfile "true"
        if ($LASTEXITCODE -ne 0) { throw "verify-stage1-004.cjs replay failed for ExistingRunDir: $runDir" }
        $reverified | Set-Content -LiteralPath $desktopReverifiedPath -Encoding utf8
        $desktopEvidencePath = $desktopReverifiedPath
        $webDir = Join-Path $runDir "web"
        $desktopVerified = ($reverified -join "`n") | ConvertFrom-Json
    } else {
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
        if ($LASTEXITCODE -ne 0) { throw "STAGE1-015 $ModuleProfile aot-strip build/desktop verification failed." }

        $caseState = Get-Content -LiteralPath (Join-Path $buildRoot "baseline-aot-strip\case-state.json") -Raw | ConvertFrom-Json
        if ($caseState.status -ne "passed") { throw "baseline-aot-strip did not reach passed status: $($caseState.status)" }
        $runDir = $caseState.run
        $webDir = Join-Path $runDir "web"
        $desktopEvidencePath = Join-Path $runDir "verified.json"
        $desktopVerified = Get-Content -LiteralPath $desktopEvidencePath -Raw | ConvertFrom-Json
        $buildManifestPath = Join-Path $runDir "build-manifest.json"
        $templateHashesPath = Join-Path $runDir "template-hashes.json"
    }

    $buildManifestObj = Get-Content -LiteralPath $buildManifestPath -Raw | ConvertFrom-Json
    $expectedAotCount = @($buildManifestObj.aotModules).Count

    # 1b. Verify Stage 1-015 normal async/lifetime/exception/calibration evidence on Desktop Web chrome-smoke.json.
    $desktopSmokePath = Join-Path $runDir "chrome-smoke.json"
    $desktopStage1015Raw = & $node $stage1015Verifier normal $desktopSmokePath "desktop-web"
    if ($LASTEXITCODE -ne 0) { throw "verify-stage1-015.cjs normal failed on Desktop Web chrome-smoke.json" }
    $desktopStage1015Raw | Set-Content -LiteralPath $desktopStage1015Path -Encoding utf8
    $desktopStage1015Obj = ($desktopStage1015Raw -join "`n") | ConvertFrom-Json
    Write-Output "STAGE1_015_DESKTOP_NORMAL=PASS"

    # 2. Isolated Desktop Web fault-injection verification (NEVER during normal startup!).
    $fiDesktopRes = Invoke-DesktopFaultInjection -TargetWebDir $webDir -WorkOutDir $fiDesktopDir
    Write-Output "STAGE1_015_DESKTOP_FAULT_INJECTION=PASS faults=$($fiDesktopRes.verified.observedFaults.Count)"

    # 3. 1,000-node managed-allocation-instrumented script benchmark on STAGE1-015.
    $scriptBenchRun = Invoke-ChromeScriptBenchmark -TargetWebDir $webDir -ExpectedAotCount $expectedAotCount -WorkOutDir $benchDir -VerifyStage1015Allocation
    $scriptBenchObj = $scriptBenchRun.base
    $allocBenchObj = $scriptBenchRun.alloc
    Write-Output ("STAGE1_015_SCRIPT_BENCHMARK=PASS p50=$($scriptBenchObj.scriptTreeMs.p50)ms allocTotalMB=$($allocBenchObj.steadyStateManagedAllocation.totalMB.ToString('0.000000', [Globalization.CultureInfo]::InvariantCulture)) peakWasmMB=$($scriptBenchObj.peakWasmHeapMB)")

    # 4. Alternating A/B comparison (AbPairs >= 3, swapping order each pair) against read-only STAGE1-014 baseline.
    $acc014Path = Join-Path $repo ".generated-checks\work-orders\stage1\stage1-014\implementation-01\acceptance.json"
    $acc014 = Get-Content -LiteralPath $acc014Path -Raw | ConvertFrom-Json
    $pkg014 = $acc014.deliveredAcceptancePackage
    $pkg014Dir = [IO.Path]::GetFullPath($pkg014.packageDirectory, $repo)
    $run014Dir = [IO.Path]::GetFullPath($pkg014.buildRunDirectory, $repo)
    $web014Dir = Join-Path $run014Dir "web"
    $bm014 = Get-Content -LiteralPath (Join-Path $run014Dir "build-manifest.json") -Raw | ConvertFrom-Json
    $aotCount014 = @($bm014.aotModules).Count

    $abRuns014 = [System.Collections.Generic.List[object]]::new()
    $abRuns015 = [System.Collections.Generic.List[object]]::new()
    $abPairLogs = [System.Collections.Generic.List[object]]::new()
    for ($pair = 1; $pair -le $AbPairs; $pair++) {
        $order = if ($pair % 2 -eq 1) { @("014", "015") } else { @("015", "014") }
        $pairTag = "pair-{0:D2}" -f $pair
        $pairResults = [ordered]@{ pair = $pair; order = ($order -join "->") }
        foreach ($ver in $order) {
            $slotDir = Join-Path $abDir "$pairTag-$ver"
            if ($ver -eq "014") {
                $r = Invoke-ChromeScriptBenchmark -TargetWebDir $web014Dir -ExpectedAotCount $aotCount014 -WorkOutDir $slotDir
                $rec = [ordered]@{
                    pair = $pair
                    order = ($order -join "->")
                    version = "stage1-014"
                    beforeEngineMs = $r.beforeEngineMs
                    engineToFrameMs = $r.engineToFrameMs
                    firstFrameMs = $r.base.firstFrameMs
                    scriptP50Ms = $r.base.scriptTreeMs.p50
                    scriptP95Ms = $r.base.scriptTreeMs.p95
                    scriptP99Ms = $r.base.scriptTreeMs.p99
                    scriptMeanMs = $r.base.scriptTreeMs.mean
                    peakWasmMB = $r.base.peakWasmHeapMB
                    rawFile = ([IO.Path]::GetRelativePath($repo, $r.rawPath)).Replace('\', '/')
                }
                $abRuns014.Add($rec)
                $pairResults["stage1014"] = $rec
            } else {
                $r = Invoke-ChromeScriptBenchmark -TargetWebDir $webDir -ExpectedAotCount $expectedAotCount -WorkOutDir $slotDir -VerifyStage1015Allocation
                $rec = [ordered]@{
                    pair = $pair
                    order = ($order -join "->")
                    version = "stage1-015"
                    beforeEngineMs = $r.beforeEngineMs
                    engineToFrameMs = $r.engineToFrameMs
                    firstFrameMs = $r.base.firstFrameMs
                    scriptP50Ms = $r.base.scriptTreeMs.p50
                    scriptP95Ms = $r.base.scriptTreeMs.p95
                    scriptP99Ms = $r.base.scriptTreeMs.p99
                    scriptMeanMs = $r.base.scriptTreeMs.mean
                    peakWasmMB = $r.base.peakWasmHeapMB
                    steadyAllocTotalBytes = $r.alloc.steadyStateManagedAllocation.totalBytes
                    steadyAllocTotalMB = $r.alloc.steadyStateManagedAllocation.totalMB
                    steadyAllocNonZeroFrames = $r.alloc.steadyStateManagedAllocation.nonZeroFrames
                    rawFile = ([IO.Path]::GetRelativePath($repo, $r.rawPath)).Replace('\', '/')
                }
                $abRuns015.Add($rec)
                $pairResults["stage1015"] = $rec
            }
        }
        $abPairLogs.Add($pairResults)
    }

    $pctDelta = { param([double]$cur, [double]$base) if ($base -eq 0) { 0 } else { [Math]::Round((($cur - $base) / $base) * 100.0, 2) } }
    $med014 = [ordered]@{
        beforeEngineMs = Get-Median @($abRuns014 | ForEach-Object { $_.beforeEngineMs })
        engineToFrameMs = Get-Median @($abRuns014 | ForEach-Object { $_.engineToFrameMs })
        firstFrameMs = Get-Median @($abRuns014 | ForEach-Object { $_.firstFrameMs })
        scriptP50Ms = Get-Median @($abRuns014 | ForEach-Object { $_.scriptP50Ms })
        scriptP95Ms = Get-Median @($abRuns014 | ForEach-Object { $_.scriptP95Ms })
        scriptP99Ms = Get-Median @($abRuns014 | ForEach-Object { $_.scriptP99Ms })
        scriptMeanMs = Get-Median @($abRuns014 | ForEach-Object { $_.scriptMeanMs })
        peakWasmMB = Get-Median @($abRuns014 | ForEach-Object { $_.peakWasmMB })
    }
    $med015 = [ordered]@{
        beforeEngineMs = Get-Median @($abRuns015 | ForEach-Object { $_.beforeEngineMs })
        engineToFrameMs = Get-Median @($abRuns015 | ForEach-Object { $_.engineToFrameMs })
        firstFrameMs = Get-Median @($abRuns015 | ForEach-Object { $_.firstFrameMs })
        scriptP50Ms = Get-Median @($abRuns015 | ForEach-Object { $_.scriptP50Ms })
        scriptP95Ms = Get-Median @($abRuns015 | ForEach-Object { $_.scriptP95Ms })
        scriptP99Ms = Get-Median @($abRuns015 | ForEach-Object { $_.scriptP99Ms })
        scriptMeanMs = Get-Median @($abRuns015 | ForEach-Object { $_.scriptMeanMs })
        peakWasmMB = Get-Median @($abRuns015 | ForEach-Object { $_.peakWasmMB })
        steadyAllocTotalBytes = Get-Median @($abRuns015 | ForEach-Object { [double]$_.steadyAllocTotalBytes })
        steadyAllocTotalMB = Get-Median @($abRuns015 | ForEach-Object { [double]$_.steadyAllocTotalMB })
    }
    $abSummaryObj = [ordered]@{
        generatedAt = [DateTime]::UtcNow.ToString("o")
        pairCount = $AbPairs
        totalRuns = $AbPairs * 2
        baseline014RunDir = ([IO.Path]::GetRelativePath($repo, $run014Dir)).Replace('\', '/')
        candidate015RunDir = ([IO.Path]::GetRelativePath($repo, $runDir)).Replace('\', '/')
        medians014 = $med014
        medians015 = $med015
        deltaPct015Vs014 = [ordered]@{
            beforeEnginePct = (& $pctDelta $med015.beforeEngineMs $med014.beforeEngineMs)
            engineToFramePct = (& $pctDelta $med015.engineToFrameMs $med014.engineToFrameMs)
            firstFramePct = (& $pctDelta $med015.firstFrameMs $med014.firstFrameMs)
            scriptP50Pct = (& $pctDelta $med015.scriptP50Ms $med014.scriptP50Ms)
            scriptP95Pct = (& $pctDelta $med015.scriptP95Ms $med014.scriptP95Ms)
            scriptP99Pct = (& $pctDelta $med015.scriptP99Ms $med014.scriptP99Ms)
            scriptMeanPct = (& $pctDelta $med015.scriptMeanMs $med014.scriptMeanMs)
            peakWasmMBPct = (& $pctDelta $med015.peakWasmMB $med014.peakWasmMB)
        }
        pairs = @($abPairLogs)
        rawRuns014 = @($abRuns014)
        rawRuns015 = @($abRuns015)
    }
    $abSummaryObj | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $abSummaryPath -Encoding utf8
    Write-Output ("STAGE1_015_AB_VS_014=PASS pairs=$AbPairs scriptP50_014=$($med014.scriptP50Ms)ms scriptP50_015=$($med015.scriptP50Ms)ms firstFrame_014=$($med014.firstFrameMs)ms firstFrame_015=$($med015.firstFrameMs)ms")

    # 5. Ephemeral one-time Ed25519 keypair in system temp dir (deleted in finally).
    $ephemeralPrivPath = Join-Path $ephemeralKeyDir "ephemeral-ed25519.private.pem"
    $ephemeralPubPath = Join-Path $ephemeralKeyDir "ephemeral-ed25519.public.pem"
    $keyInfoRaw = & $node -e '
const fs = require("node:fs");
const crypto = require("node:crypto");
const kp = crypto.generateKeyPairSync("ed25519");
fs.writeFileSync(process.argv[1], kp.privateKey.export({ type: "pkcs8", format: "pem" }), "utf8");
fs.writeFileSync(process.argv[2], kp.publicKey.export({ type: "spki", format: "pem" }), "utf8");
const der = kp.publicKey.export({ type: "spki", format: "der" });
const rawPub = der.subarray(der.length - 32);
console.log(JSON.stringify({ publicKeyBase64: rawPub.toString("base64"), publicKeyId: crypto.createHash("sha256").update(rawPub).digest("hex").slice(0, 16) }));
' $ephemeralPrivPath $ephemeralPubPath
    if ($LASTEXITCODE -ne 0) { throw "Failed to generate ephemeral Ed25519 keypair in temp dir" }
    $keyInfo = ($keyInfoRaw -join "`n") | ConvertFrom-Json

    # 6. Package STAGE1-015 acceptance-package & assert headroom line in repackage.log.
    $repackageLogPath = Join-Path $outRoot "repackage.log"
    $pkgArgs = @(
        $packagerScript, $webDir, $pkgDir,
        "--aot-strip",
        "--build-manifest", $buildManifestPath,
        "--data-patch-pubkey", $ephemeralPubPath,
        "--data-patch-min-version", "$DataPatchMinVersion"
    )
    if ($AudioFile) { $pkgArgs += @("--audio-file", $AudioFile) }
    & $node @pkgArgs *> $repackageLogPath
    if ($LASTEXITCODE -ne 0) { throw "Failed to package STAGE1-015 acceptance-package; see repackage.log" }
    $repackageLogText = Get-Content -LiteralPath $repackageLogPath -Raw
    if ($repackageLogText -notmatch 'GODOTCSX_GODOT_SUBPACKAGE_HEADROOM:') {
        throw "repackage.log missing expected GODOTCSX_GODOT_SUBPACKAGE_HEADROOM line"
    }

    # 7. Preflight acceptance-package & generate 4 capture templates + signed v2 data hot-patch.
    & $node $workflowScript preflight --package-dir $pkgDir --run-dir $runDir --module-profile $ModuleProfile --output $preflightPath | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Preflight failed on STAGE1-015 acceptance-package" }
    $preflight = Get-Content -LiteralPath $preflightPath -Raw | ConvertFrom-Json

    foreach ($target in @("wechat-devtools", "android-device", "ios-high-perf-on", "ios-high-perf-off")) {
        $tplOut = Join-Path $templatesDir "$target-capture-template.json"
        & $node $workflowScript device-template --preflight $preflightPath --target $target --output $tplOut | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Failed to generate capture template for $target" }
    }

    $patchSourceDir = Join-Path $ephemeralKeyDir "patch-v2-src"
    New-Item -ItemType Directory -Force -Path (Join-Path $patchSourceDir "data") | Out-Null
    & $node -e '
const fs = require("node:fs");
const path = require("node:path");
const { unpackPck } = require(path.resolve(process.argv[1]));
const pckFiles = unpackPck(process.argv[2]);
const baseScene = pckFiles.get("editor_scene.tscn").toString("utf8");
const patchedScene = baseScene
  .replace("ScoreLimit = 2048", "ScoreLimit = 4096")
  .replace("Title = \"HUD-计分板-🏆\"", "Title = \"HUD-热更-v2-🚀\"");
if (patchedScene === baseScene) throw new Error("Failed to apply expected Export override to editor_scene.tscn");
fs.writeFileSync(path.join(process.argv[3], "editor_scene.tscn"), patchedScene, "utf8");
fs.writeFileSync(path.join(process.argv[3], "data", "stage1-config.json"), JSON.stringify({
  schema: 1,
  configVersion: 2,
  bannerLabel: "patch-v2",
  bonusMultiplier: 3,
}, null, 2) + "\n", "utf8");
' (Join-Path $repo "stage0\web\editor\pck-tools.cjs") (Join-Path $pkgDir "subpackage\assets\godot.pck.bin.txt") $patchSourceDir
    if ($LASTEXITCODE -ne 0) { throw "Failed to prepare v2 data hot-patch source files" }

    $patchBuildRaw = & $node $patchBuilderScript `
        --source-dir $patchSourceDir `
        --preflight $preflightPath `
        --patch-version 2 `
        --private-key $ephemeralPrivPath `
        --output-dir $patchV2Dir
    if ($LASTEXITCODE -ne 0) { throw "Failed to build signed v2 data hot-patch" }
    $patchBuildInfo = ($patchBuildRaw -join "`n") | ConvertFrom-Json

    # 8. Run 015 normal Worker + Stage 1-015 verification, 015 isolated fault-injection Worker, and read-only archived Workers 014..009!
    $cwVerifiedObj = Invoke-MiniGameWorkerSmoke `
        -TargetPackageDir $pkgDir `
        -TargetWebDir $webDir `
        -TargetBuildManifestPath $buildManifestPath `
        -TargetTemplateHashesPath $templateHashesPath `
        -WorkOutDir $cwDir `
        -HostProfile "stage1-011" `
        -RequireStage1011 `
        -RequireStage1015
    $workerStage1015Raw = & $node $stage1015Verifier normal (Join-Path $cwDir "chrome-minigame.raw.json") "chrome-worker"
    if ($LASTEXITCODE -ne 0) { throw "verify-stage1-015.cjs normal failed on Chrome Worker" }
    $workerStage1015Raw | Set-Content -LiteralPath $workerStage1015Path -Encoding utf8
    $workerStage1015Obj = ($workerStage1015Raw -join "`n") | ConvertFrom-Json
    Write-Output "STAGE1_015_WORKER_NORMAL=PASS"

    $fiWorkerRes = Invoke-MiniGameWorkerSmoke `
        -TargetPackageDir $pkgDir `
        -TargetWebDir $webDir `
        -TargetBuildManifestPath $buildManifestPath `
        -TargetTemplateHashesPath $templateHashesPath `
        -WorkOutDir $fiWorkerDir `
        -HostProfile "stage1-011" `
        -FaultInjection
    Write-Output "STAGE1_015_WORKER_FAULT_INJECTION=PASS faults=$($fiWorkerRes.verified.observedFaults.Count)"

    $cw014VerifiedObj = Invoke-MiniGameWorkerSmoke `
        -TargetPackageDir $pkg014Dir `
        -TargetWebDir $web014Dir `
        -TargetBuildManifestPath (Join-Path $run014Dir "build-manifest.json") `
        -TargetTemplateHashesPath (Join-Path $run014Dir "template-hashes.json") `
        -WorkOutDir $cw014Dir `
        -HostProfile "stage1-011" `
        -RequireStage1011

    $acc013Path = Join-Path $repo ".generated-checks\work-orders\stage1\stage1-013\implementation-06\acceptance.json"
    $acc013 = Get-Content -LiteralPath $acc013Path -Raw | ConvertFrom-Json
    $pkg013 = $acc013.deliveredAcceptancePackage
    $pkg013Dir = [IO.Path]::GetFullPath($pkg013.packageDirectory, $repo)
    $run013Dir = [IO.Path]::GetFullPath($pkg013.buildRunDirectory, $repo)
    $cw013VerifiedObj = Invoke-MiniGameWorkerSmoke `
        -TargetPackageDir $pkg013Dir `
        -TargetWebDir (Join-Path $run013Dir "web") `
        -TargetBuildManifestPath (Join-Path $run013Dir "build-manifest.json") `
        -TargetTemplateHashesPath (Join-Path $run013Dir "template-hashes.json") `
        -WorkOutDir $cw013Dir `
        -HostProfile "stage1-011" `
        -RequireStage1011

    $acc012Path = Join-Path $repo ".generated-checks\work-orders\stage1\stage1-012\implementation-01\acceptance.json"
    $acc012 = Get-Content -LiteralPath $acc012Path -Raw | ConvertFrom-Json
    $pkg012 = $acc012.deliveredAcceptancePackage
    $pkg012Dir = [IO.Path]::GetFullPath($pkg012.packageDirectory, $repo)
    $run012Dir = [IO.Path]::GetFullPath($pkg012.buildRunDirectory, $repo)
    $cw012VerifiedObj = Invoke-MiniGameWorkerSmoke `
        -TargetPackageDir $pkg012Dir `
        -TargetWebDir (Join-Path $run012Dir "web") `
        -TargetBuildManifestPath (Join-Path $run012Dir "build-manifest.json") `
        -TargetTemplateHashesPath (Join-Path $run012Dir "template-hashes.json") `
        -WorkOutDir $cw012Dir `
        -HostProfile "stage1-011" `
        -RequireStage1011

    $acc011Path = Join-Path $repo ".generated-checks\work-orders\stage1\stage1-011\implementation-03\acceptance.json"
    $acc011 = Get-Content -LiteralPath $acc011Path -Raw | ConvertFrom-Json
    $pkg011 = $acc011.deliveredAcceptancePackage
    $pkg011Dir = [IO.Path]::GetFullPath($pkg011.packageDirectory, $repo)
    $run011Dir = [IO.Path]::GetFullPath($pkg011.buildRunDirectory, $repo)
    $cw011VerifiedObj = Invoke-MiniGameWorkerSmoke `
        -TargetPackageDir $pkg011Dir `
        -TargetWebDir (Join-Path $run011Dir "web") `
        -TargetBuildManifestPath (Join-Path $run011Dir "build-manifest.json") `
        -TargetTemplateHashesPath (Join-Path $run011Dir "template-hashes.json") `
        -WorkOutDir $cw011Dir `
        -HostProfile "stage1-011" `
        -RequireStage1011

    $acc010Path = Join-Path $repo ".generated-checks\work-orders\stage1\stage1-010\implementation-02\acceptance.json"
    $acc010 = Get-Content -LiteralPath $acc010Path -Raw | ConvertFrom-Json
    $pkg010 = $acc010.deliveredAcceptancePackage
    $pkg010Dir = [IO.Path]::GetFullPath($pkg010.packageDirectory, $repo)
    $run010Dir = [IO.Path]::GetFullPath($pkg010.buildRunDirectory, $repo)
    $cw010VerifiedObj = Invoke-MiniGameWorkerSmoke `
        -TargetPackageDir $pkg010Dir `
        -TargetWebDir (Join-Path $run010Dir "web") `
        -TargetBuildManifestPath (Join-Path $run010Dir "build-manifest.json") `
        -TargetTemplateHashesPath (Join-Path $run010Dir "template-hashes.json") `
        -WorkOutDir $cw010Dir `
        -HostProfile "stage1-010" `
        -RequireStage1010

    $acc009Path = Join-Path $repo ".generated-checks\work-orders\stage1\stage1-009\implementation-03\acceptance.json"
    $acc009 = Get-Content -LiteralPath $acc009Path -Raw | ConvertFrom-Json
    $pkg009 = $acc009.deliveredAcceptancePackage
    $pkg009Dir = [IO.Path]::GetFullPath($pkg009.packageDirectory, $repo)
    $run009Dir = [IO.Path]::GetFullPath($acc009.sourceWebBaseline.run, $repo)
    $cw009VerifiedObj = Invoke-MiniGameWorkerSmoke `
        -TargetPackageDir $pkg009Dir `
        -TargetWebDir (Join-Path $run009Dir "web") `
        -TargetBuildManifestPath (Join-Path $run009Dir "build-manifest.json") `
        -TargetTemplateHashesPath (Join-Path $run009Dir "template-hashes.json") `
        -WorkOutDir $cw009Dir `
        -HostProfile "legacy-009"

    # 9. Clean unmodified acceptance-package DevTools launch probe (NO preview QR!).
    $launchArgs = @(
        $workflowScript, "launch",
        "--package-dir", $pkgDir,
        "--run-dir", $runDir,
        "--module-profile", $ModuleProfile,
        "--output-dir", $cleanProbeDir,
        "--try-auto",
        "--close-after",
        "--timeout-ms", "45000"
    )
    if ($DevToolsCli) { $launchArgs += @("--cli-path", $DevToolsCli) }
    if ($AppIdConfig) { $launchArgs += @("--appid-config", $AppIdConfig) }
    $hasConfiguredAppId = [bool]($AppIdConfig -or $env:GODOTCSX_WECHAT_APP_ID)
    $launchAttempt = 1
    while ($true) {
        $launchT0 = [DateTime]::UtcNow
        $launchOut = & $node @launchArgs 2>&1
        $launchExit = $LASTEXITCODE
        $launchDurationMs = [int]([DateTime]::UtcNow - $launchT0).TotalMilliseconds
        (Redact-Text ($launchOut -join "`n") $outerSecrets) | Set-Content -LiteralPath (Join-Path $outRoot "devtools-launch.log") -Encoding utf8
        if ($launchExit -ne 0) { throw "WeChat DevTools clean launch probe failed; see devtools-launch.log" }

        $staging = Get-Content -LiteralPath (Join-Path $cleanProbeDir "staging.json") -Raw | ConvertFrom-Json
        $probe = Get-Content -LiteralPath (Join-Path $cleanProbeDir "devtools-probe.json") -Raw | ConvertFrom-Json
        Write-DevToolsSessionLog "[DEVTOOLS_LAUNCH_PROBE] attempt=$launchAttempt status=$($probe.stages.projectOpened) cli_probe=$($probe.stages.cliServiceProbe) duration_ms=$launchDurationMs close_idle_ms=$($probe.packageIdentity.closeQuiescence.totalIdleWaitMs) port_closed=$($probe.packageIdentity.closeQuiescence.portClosed)"
        if ($hasConfiguredAppId -and $probe.devtools.cliAvailable -and $probe.stages.projectOpened -ne "passed" -and $probe.stages.cliServiceProbe -eq "failed" -and $launchAttempt -lt 2) {
            Write-DevToolsSessionLog "[DEVTOOLS_LAUNCH_PROBE_RETRY] attempt=$launchAttempt reason=cold_ide_port_timeout wait_ms=5000"
            Start-Sleep -Milliseconds 5000
            $launchAttempt++
            continue
        }
        break
    }

    $devtoolsRuntimeVerified = $null
    $devtoolsStage1015Obj = $null
    $devtoolsCaptureRecord = $null
    $plainCapturePath = $null
    $audioInjVerified = $null
    $audioInjCapture = $null
    $patchAppliedVerified = $null
    $patchAppliedCapture = $null
    $patchAppliedParsed = $null
    $patchFallbackVerified = $null
    $patchFallbackCapture = $null
    $patchFallbackParsed = $null
    $panelWalkthroughCapture = $null
    $panelWalkthroughImported = $null
    $panelInfo = $null
    $evidenceSummaryObj = $null
    $sessionStabilityRecords = [System.Collections.Generic.List[object]]::new()

    function Invoke-DevToolsSessionWithSingleRetry {
        param(
            [Parameter(Mandatory)][string]$Label,
            [Parameter(Mandatory)][scriptblock]$CaptureAction
        )
        $attempts = [System.Collections.Generic.List[object]]::new()
        $maxAttempts = 2
        $retryReason = $null
        for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
            $t0 = [DateTime]::UtcNow
            $info = & $CaptureAction
            $elapsedMs = [int]([DateTime]::UtcNow - $t0).TotalMilliseconds
            $cat = if ($info -and $info.failureCategory) { [string]$info.failureCategory } else { "" }
            $rsn = if ($info -and $info.failureReason) { [string]$info.failureReason } else { "complete" }
            $comp = if ($info -and $info.completionStatus) { [string]$info.completionStatus } else { "unknown" }
            $closeMs = if ($info -and $null -ne $info.closeAndIdleMs) { [int]$info.closeAndIdleMs } else { $null }

            if ($comp -eq "complete" -and -not $cat) {
                $attempts.Add([ordered]@{
                    attempt = $attempt
                    status = "passed"
                    durationMs = $elapsedMs
                    closeAndIdleMs = $closeMs
                    failureCategory = $null
                    reason = $rsn
                    runId = $info.runId
                })
                Write-DevToolsSessionLog "[DEVTOOLS_SESSION] label=$Label attempt=$attempt/$maxAttempts status=passed runId=$($info.runId) duration_ms=$elapsedMs close_idle_ms=$closeMs"
                $summary = [ordered]@{
                    label = $Label
                    status = "passed"
                    attempts = @($attempts)
                    attemptCount = $attempts.Count
                    retried = ($attempt -gt 1)
                    retryCount = ($attempt - 1)
                    retryReason = $retryReason
                    failureCategory = $null
                    finalRunId = $info.runId
                    durationMs = $elapsedMs
                    closeAndIdleMs = $closeMs
                }
                $sessionStabilityRecords.Add($summary)
                return [pscustomobject]@{ info = $info; stability = $summary }
            }

            $attempts.Add([ordered]@{
                attempt = $attempt
                status = "failed"
                durationMs = $elapsedMs
                closeAndIdleMs = $closeMs
                failureCategory = if ($cat) { $cat } else { "verification_failure" }
                reason = $rsn
                runId = if ($info) { $info.runId } else { $null }
            })
            if ($cat -eq "environment_timeout" -and $attempt -lt $maxAttempts) {
                $retryReason = $rsn
                Write-DevToolsSessionLog "[DEVTOOLS_ENV_TIMEOUT_RETRY] label=$Label attempt=$attempt/$maxAttempts category=environment_timeout reason=$rsn runId=$($info.runId) duration_ms=$elapsedMs retry_wait_ms=4000"
                Start-Sleep -Milliseconds 4000
                continue
            }

            $finalCat = if ($cat) { $cat } else { "verification_failure" }
            Write-DevToolsSessionLog "[DEVTOOLS_SESSION_FAILED] label=$Label attempt=$attempt/$maxAttempts category=$finalCat retry_allowed=false reason=$rsn runId=$($info.runId) duration_ms=$elapsedMs"
            throw "WeChat DevTools session '$Label' failed [category=$finalCat, attempt=$attempt/$maxAttempts, reason=$rsn, runId=$($info.runId)]"
        }
    }

    function Invoke-LoopbackPatchIdeCapture {
        param(
            [Parameter(Mandatory)][string]$Label,
            [switch]$TamperSignature
        )
        $readyFile = Join-Path $ephemeralKeyDir ("srv-" + [guid]::NewGuid().ToString("N") + ".json")
        $srvArgs = @("`"$patchServerScript`"", "--patch-dir", "`"$patchV2Dir`"", "--port", "0", "--ready-file", "`"$readyFile`"")
        if ($TamperSignature) { $srvArgs += "--tamper-signature" }
        $srvProc = $null
        try {
            $srvProc = Start-Process -WindowStyle Hidden -FilePath $node -ArgumentList $srvArgs -PassThru
            $deadline = (Get-Date).AddSeconds(15)
            while (-not (Test-Path -LiteralPath $readyFile) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 }
            if (-not (Test-Path -LiteralPath $readyFile)) { throw "Loopback data patch server failed to start ($Label)" }
            $srvInfo = Get-Content -LiteralPath $readyFile -Raw | ConvertFrom-Json

            $capArgs = @(
                $diagScript,
                "--package-dir", $pkgDir,
                "--run-dir", $runDir,
                "--module-profile", $ModuleProfile,
                "--output-dir", $diagDir,
                "--wrapper-version", "6",
                "--flush-mode", "coalesced",
                "--startup-mode", "sequential",
                "--data-patch-url", $srvInfo.manifestUrl,
                "--data-patch-pubkey", $keyInfo.publicKeyBase64,
                "--data-patch-timeout-ms", "4000",
                "--label", $Label,
                "--timeout-ms", "45000"
            )
            if ($DevToolsCli) { $capArgs += @("--cli-path", $DevToolsCli) }
            if ($AppIdConfig) { $capArgs += @("--appid-config", $AppIdConfig) }
            $capRaw = & $node @capArgs
            if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools data-patch capture script exited $LASTEXITCODE ($Label)" }
            return (($capRaw -join "`n") | ConvertFrom-Json)
        } finally {
            if ($srvProc -and -not $srvProc.HasExited) { Stop-Process -Id $srvProc.Id -ErrorAction SilentlyContinue }
        }
    }

    # 10. Five real WeChat DevTools sessions (plain boot requires Stage 1-015 markers + full verifier!).
    if ($hasConfiguredAppId -and $probe.devtools.cliAvailable -and $probe.stages.projectOpened -eq "passed") {
        $plainRun = Invoke-DevToolsSessionWithSingleRetry -Label "stage1-015-plain-boot-sequential" -CaptureAction {
            $plainArgs = @(
                $diagScript,
                "--package-dir", $pkgDir,
                "--run-dir", $runDir,
                "--module-profile", $ModuleProfile,
                "--output-dir", $diagDir,
                "--wrapper-version", "5",
                "--flush-mode", "coalesced",
                "--startup-mode", "sequential",
                "--require-stage1-015",
                "--label", "stage1-015-plain-boot-sequential",
                "--timeout-ms", "45000"
            )
            if ($DevToolsCli) { $plainArgs += @("--cli-path", $DevToolsCli) }
            if ($AppIdConfig) { $plainArgs += @("--appid-config", $AppIdConfig) }
            $plainRaw = & $node @plainArgs
            if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools plain diagnostic capture exited $LASTEXITCODE" }
            return (($plainRaw -join "`n") | ConvertFrom-Json)
        }
        $plainInfo = $plainRun.info
        $plainCapturePath = $plainInfo.outPath
        & $node $workflowScript verify-log --preflight $preflightPath --log $plainInfo.outPath --target wechat-devtools --output $devtoolsRuntimeVerifiedPath | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools plain runtime log verification failed" }
        $devtoolsRuntimeVerified = Get-Content -LiteralPath $devtoolsRuntimeVerifiedPath -Raw | ConvertFrom-Json
        $devtoolsCaptureRecord = Get-Content -LiteralPath $plainInfo.outPath -Raw | ConvertFrom-Json

        $devtoolsStage1015Raw = & $node $stage1015Verifier normal $plainInfo.outPath "wechat-devtools"
        if ($LASTEXITCODE -ne 0) { throw "verify-stage1-015.cjs normal failed on WeChat DevTools plain boot capture" }
        $devtoolsStage1015Raw | Set-Content -LiteralPath $devtoolsStage1015Path -Encoding utf8
        $devtoolsStage1015Obj = ($devtoolsStage1015Raw -join "`n") | ConvertFrom-Json
        Write-Output "STAGE1_015_DEVTOOLS_NORMAL=PASS"

        $plainImportedPath = Join-Path $importDir "devtools-plain-boot.imported.json"
        & $node $importerScript import --preflight $preflightPath --raw $plainInfo.outPath --target wechat-devtools --output $plainImportedPath | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Zero-edit evidence import failed for plain boot capture" }

        $injRun = Invoke-DevToolsSessionWithSingleRetry -Label "stage1-015-audio-touch-resume-probe" -CaptureAction {
            $injArgs = @(
                $diagScript,
                "--package-dir", $pkgDir,
                "--run-dir", $runDir,
                "--module-profile", $ModuleProfile,
                "--output-dir", $diagDir,
                "--wrapper-version", "5",
                "--flush-mode", "coalesced",
                "--startup-mode", "sequential",
                "--interactive-probe",
                "--audio-probe",
                "--probe-cycles", "3",
                "--label", "stage1-015-audio-touch-resume-probe",
                "--timeout-ms", "65000"
            )
            if ($DevToolsCli) { $injArgs += @("--cli-path", $DevToolsCli) }
            if ($AppIdConfig) { $injArgs += @("--appid-config", $AppIdConfig) }
            $injRaw = & $node @injArgs
            if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools audio+touch+resume probe exited $LASTEXITCODE" }
            return (($injRaw -join "`n") | ConvertFrom-Json)
        }
        $injInfo = $injRun.info
        & $node $workflowScript verify-log --preflight $preflightPath --log $injInfo.outPath --target wechat-devtools --output $devtoolsAudioInjVerifiedPath | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools audio+touch+resume log verification failed" }
        $audioInjVerified = Get-Content -LiteralPath $devtoolsAudioInjVerifiedPath -Raw | ConvertFrom-Json
        $audioInjCapture = Get-Content -LiteralPath $injInfo.outPath -Raw | ConvertFrom-Json

        $injImportedPath = Join-Path $importDir "devtools-audio-event-injection.imported.json"
        & $node $importerScript import --preflight $preflightPath --raw $injInfo.outPath --target wechat-devtools --output $injImportedPath | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Zero-edit evidence import failed for audio+touch+resume probe" }

        & $node $importerScript summarize --preflight $preflightPath --inputs $plainImportedPath $injImportedPath --output $evidenceSummaryPath | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Evidence summary generation failed" }
        $evidenceSummaryObj = Get-Content -LiteralPath $evidenceSummaryPath -Raw | ConvertFrom-Json

        $appliedRun = Invoke-DevToolsSessionWithSingleRetry -Label "stage1-015-data-patch-applied-v2" -CaptureAction {
            return (Invoke-LoopbackPatchIdeCapture -Label "stage1-015-data-patch-applied-v2")
        }
        $appliedInfo = $appliedRun.info
        & $node $workflowScript verify-log --preflight $preflightPath --log $appliedInfo.outPath --target wechat-devtools --output $devtoolsPatchAppliedVerifiedPath | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools data-patch applied log verification failed" }
        $patchAppliedVerified = Get-Content -LiteralPath $devtoolsPatchAppliedVerifiedPath -Raw -Encoding utf8 | ConvertFrom-Json
        $patchAppliedCapture = Get-Content -LiteralPath $appliedInfo.outPath -Raw -Encoding utf8 | ConvertFrom-Json
        $patchAppliedParsedFile = Join-Path $diagDir ($appliedInfo.runId + "-datapatch-parsed.json")
        & $node -e 'const fs=require("fs"); const {parseDataPatchLog}=require(process.argv[1]); const cap=JSON.parse(fs.readFileSync(process.argv[2],"utf8")); fs.writeFileSync(process.argv[3], JSON.stringify(parseDataPatchLog(cap.lines || [])), "utf8");' (Join-Path $repo "stage0\minigame\wechat-devtools-lib.cjs") $appliedInfo.outPath $patchAppliedParsedFile
        if ($LASTEXITCODE -ne 0) { throw "Failed to parse data-patch APPLIED log" }
        $patchAppliedParsed = Get-Content -LiteralPath $patchAppliedParsedFile -Raw -Encoding utf8 | ConvertFrom-Json
        if ($patchAppliedParsed.status -ne "APPLIED" -or $patchAppliedParsed.version -ne 2 -or $patchAppliedParsed.mountStatus -ne "PASS" -or -not $patchAppliedParsed.sceneDataState.patchMounted -or $patchAppliedParsed.sceneDataState.scoreLimit -ne 4096 -or $patchAppliedParsed.sceneDataState.title -ne "HUD-热更-v2-🚀" -or [double]$patchAppliedParsed.sceneDataState.configVersion -ne 2 -or $patchAppliedParsed.sceneDataState.bannerLabel -ne "patch-v2" -or [double]$patchAppliedParsed.sceneDataState.bonusMultiplier -ne 3) {
            throw "Data hot-patch APPLIED session did not observe expected patched scene/config values"
        }

        $fallbackRun = Invoke-DevToolsSessionWithSingleRetry -Label "stage1-015-data-patch-fallback-bad-sig" -CaptureAction {
            return (Invoke-LoopbackPatchIdeCapture -Label "stage1-015-data-patch-fallback-bad-sig" -TamperSignature)
        }
        $fallbackInfo = $fallbackRun.info
        & $node $workflowScript verify-log --preflight $preflightPath --log $fallbackInfo.outPath --target wechat-devtools --output $devtoolsPatchFallbackVerifiedPath | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools data-patch fallback log verification failed" }
        $patchFallbackVerified = Get-Content -LiteralPath $devtoolsPatchFallbackVerifiedPath -Raw -Encoding utf8 | ConvertFrom-Json
        $patchFallbackCapture = Get-Content -LiteralPath $fallbackInfo.outPath -Raw -Encoding utf8 | ConvertFrom-Json
        $patchFallbackParsedFile = Join-Path $diagDir ($fallbackInfo.runId + "-datapatch-parsed.json")
        & $node -e 'const fs=require("fs"); const {parseDataPatchLog}=require(process.argv[1]); const cap=JSON.parse(fs.readFileSync(process.argv[2],"utf8")); fs.writeFileSync(process.argv[3], JSON.stringify(parseDataPatchLog(cap.lines || [])), "utf8");' (Join-Path $repo "stage0\minigame\wechat-devtools-lib.cjs") $fallbackInfo.outPath $patchFallbackParsedFile
        if ($LASTEXITCODE -ne 0) { throw "Failed to parse data-patch FALLBACK log" }
        $patchFallbackParsed = Get-Content -LiteralPath $patchFallbackParsedFile -Raw -Encoding utf8 | ConvertFrom-Json
        if ($patchFallbackParsed.status -ne "FALLBACK_BASE" -or $patchFallbackParsed.reason -ne "invalid_signature" -or $patchFallbackParsed.sceneDataState.patchMounted -ne $false -or $patchFallbackParsed.sceneDataState.scoreLimit -ne 2048 -or $patchFallbackParsed.sceneDataState.title -ne "HUD-计分板-🏆") {
            throw "Data hot-patch FALLBACK session did not observe clean fallback to base values"
        }

        $panelRun = Invoke-DevToolsSessionWithSingleRetry -Label "stage1-015-acceptance-panel-walkthrough" -CaptureAction {
            $panelArgs = @(
                $diagScript,
                "--package-dir", $pkgDir,
                "--run-dir", $runDir,
                "--module-profile", $ModuleProfile,
                "--output-dir", $diagDir,
                "--acceptance-panel-walkthrough",
                "--label", "stage1-015-acceptance-panel-walkthrough",
                "--timeout-ms", "50000"
            )
            if ($DevToolsCli) { $panelArgs += @("--cli-path", $DevToolsCli) }
            if ($AppIdConfig) { $panelArgs += @("--appid-config", $AppIdConfig) }
            $panelRaw = & $node @panelArgs
            if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools acceptance-panel walkthrough exited $LASTEXITCODE" }
            return (($panelRaw -join "`n") | ConvertFrom-Json)
        }
        $panelInfo = $panelRun.info
        $panelWalkthroughCapture = Get-Content -LiteralPath $panelInfo.outPath -Raw | ConvertFrom-Json
        & $node $importerScript import --preflight $preflightPath --raw $panelInfo.vconsoleExportPath --target wechat-devtools --output $devtoolsPanelImportedPath | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Exported acceptance-panel vConsole log failed zero-edit importer verification" }
        $panelWalkthroughImported = Get-Content -LiteralPath $devtoolsPanelImportedPath -Raw | ConvertFrom-Json
    }

    # 11. Line-by-line startup log comparison across Desktop Web, Chrome Worker, and WeChat DevTools against STAGE1-014 baseline!
    $acc014RerunPath = Join-Path $repo ".generated-checks\work-orders\stage1\stage1-014\rerun-04\acceptance.json"
    $acc014Ref = if (Test-Path -LiteralPath $acc014RerunPath) { Get-Content -LiteralPath $acc014RerunPath -Raw | ConvertFrom-Json } else { $acc014 }
    $baseWebSmokePath = Join-Path $run014Dir "chrome-smoke.json"
    $candWebSmokePath = Join-Path $runDir "chrome-smoke.json"
    $baseWorkerSmokePath = Join-Path $repo ".generated-checks\work-orders\stage1\stage1-014\rerun-04\chrome-worker-regression\chrome-minigame.raw.json"
    if (-not (Test-Path -LiteralPath $baseWorkerSmokePath)) {
        $baseWorkerSmokePath = Join-Path $repo ".generated-checks\work-orders\stage1\stage1-014\implementation-01\chrome-worker-regression\chrome-minigame.raw.json"
    }
    $candWorkerSmokePath = Join-Path $cwDir "chrome-minigame.raw.json"
    $baseIdePlainPath = [IO.Path]::GetFullPath($acc014Ref.environmentAccounting.wechatDevToolsDiagnosticBoot.rawCapture, $repo)

    $diffWebRaw = & $node $logDiffScript --label "desktop-web" --baseline $baseWebSmokePath --candidate $candWebSmokePath
    if ($LASTEXITCODE -ne 0) { throw "Desktop Web startup log comparison detected new errors or warnings!" }
    $diffWorkerRaw = & $node $logDiffScript --label "chrome-worker" --baseline $baseWorkerSmokePath --candidate $candWorkerSmokePath
    if ($LASTEXITCODE -ne 0) { throw "Chrome Worker startup log comparison detected new errors or warnings!" }
    $diffIdeObj = $null
    if ($plainCapturePath -and (Test-Path -LiteralPath $baseIdePlainPath)) {
        $diffIdeRaw = & $node $logDiffScript --label "wechat-devtools" --baseline $baseIdePlainPath --candidate $plainCapturePath
        if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools startup log comparison detected new errors or warnings!" }
        $diffIdeObj = ($diffIdeRaw -join "`n") | ConvertFrom-Json
    }
    $startupLogDiff = [ordered]@{
        generatedAt = [DateTime]::UtcNow.ToString("o")
        baselineRef = "stage1-014/rerun-04"
        allPassed = [bool]($null -ne $diffIdeObj -and $diffIdeObj.passed)
        desktopWeb = ($diffWebRaw -join "`n") | ConvertFrom-Json
        chromeWorker = ($diffWorkerRaw -join "`n") | ConvertFrom-Json
        wechatDevTools = $diffIdeObj
    }
    $startupLogDiff | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $startupLogDiffPath -Encoding utf8

    # 12. Full automated regressions (real clock + +30d clock) + historical 010/012 probe replays in isolated clean env.
    $testLogPath = Join-Path $outRoot "tests-regression.log"
    $futureLogPath = Join-Path $outRoot "unit-tests-plus30d-clock.log"
    $probeReplayPath = Join-Path $outRoot "probe-replay.json"
    $probe012ReplayPath = Join-Path $outRoot "probe-012-replay.json"
    $testOutput = @()
    $prevAppIdForTests = $env:GODOTCSX_WECHAT_APP_ID
    $prevTokenForTests = $env:WECHAT_DEVTOOLS_CLI_TOKEN
    $prevActiveWoForTests = $env:GODOTCSX_ACTIVE_WORK_ORDER
    $prevProtSnapForTests = $env:GODOTCSX_PROTECTED_DIRS_SNAPSHOT
    try {
        Remove-Item Env:GODOTCSX_WECHAT_APP_ID -ErrorAction SilentlyContinue
        Remove-Item Env:WECHAT_DEVTOOLS_CLI_TOKEN -ErrorAction SilentlyContinue
        Remove-Item Env:GODOTCSX_ACTIVE_WORK_ORDER -ErrorAction SilentlyContinue
        Remove-Item Env:GODOTCSX_PROTECTED_DIRS_SNAPSHOT -ErrorAction SilentlyContinue
        $testOutput += & $node (Join-Path $repo "stage0\tests\minigame-host-regression.cjs") 2>&1
        if ($LASTEXITCODE -ne 0) { throw "minigame-host-regression.cjs failed" }
        $testOutput += & $node (Join-Path $repo "stage0\tests\wechat-wasm-scanner-regression.cjs") 2>&1
        if ($LASTEXITCODE -ne 0) { throw "wechat-wasm-scanner-regression.cjs failed" }
        $testFiles = @(Get-ChildItem -LiteralPath $PSScriptRoot -Filter "*.test.cjs" | Sort-Object Name | ForEach-Object { $_.FullName })
        $testOutput += & $node --test @testFiles 2>&1
        $unitExit = $LASTEXITCODE
        (Redact-Text ($testOutput -join "`n") $outerSecrets) | Set-Content -LiteralPath $testLogPath -Encoding utf8
        if ($unitExit -ne 0) { throw "Node unit test suite failed; see $testLogPath" }

        $futureOutput = & $node --require (Join-Path $PSScriptRoot "test-clock-plus30d.cjs") --test @testFiles 2>&1
        $futureExit = $LASTEXITCODE
        (Redact-Text ($futureOutput -join "`n") $outerSecrets) | Set-Content -LiteralPath $futureLogPath -Encoding utf8
        if ($futureExit -ne 0) { throw "Node unit test suite (+30 days) failed; see $futureLogPath" }

        $reviewProbeScript = Join-Path $repo ".generated-checks\work-orders\stage1\stage1-010\review-01\probe.cjs"
        if (Test-Path -LiteralPath $reviewProbeScript) {
            $probeRaw = & $node $reviewProbeScript
            if ($LASTEXITCODE -ne 0) { throw "review-01/probe.cjs execution failed" }
            $probeRaw | Set-Content -LiteralPath $probeReplayPath -Encoding utf8
        }
        $review012ProbeScript = Join-Path $repo ".generated-checks\work-orders\stage1\stage1-012\review-01\probe-012.cjs"
        if (Test-Path -LiteralPath $review012ProbeScript) {
            $p12Raw = & $node $review012ProbeScript 2>$null
            if ($LASTEXITCODE -ne 0) { throw "stage1-012/review-01/probe-012.cjs execution failed" }
            $p12Raw | Set-Content -LiteralPath $probe012ReplayPath -Encoding utf8
        }
    } finally {
        if ($null -ne $prevAppIdForTests) { $env:GODOTCSX_WECHAT_APP_ID = $prevAppIdForTests } else { Remove-Item Env:GODOTCSX_WECHAT_APP_ID -ErrorAction SilentlyContinue }
        if ($null -ne $prevTokenForTests) { $env:WECHAT_DEVTOOLS_CLI_TOKEN = $prevTokenForTests } else { Remove-Item Env:WECHAT_DEVTOOLS_CLI_TOKEN -ErrorAction SilentlyContinue }
        if ($null -ne $prevActiveWoForTests) { $env:GODOTCSX_ACTIVE_WORK_ORDER = $prevActiveWoForTests } else { Remove-Item Env:GODOTCSX_ACTIVE_WORK_ORDER -ErrorAction SilentlyContinue }
        if ($null -ne $prevProtSnapForTests) { $env:GODOTCSX_PROTECTED_DIRS_SNAPSHOT = $prevProtSnapForTests } else { Remove-Item Env:GODOTCSX_PROTECTED_DIRS_SNAPSHOT -ErrorAction SilentlyContinue }
    }
    $passMatch = ($testOutput -join "`n") -match 'pass\s+(\d+)'
    $unitPassCount = if ($passMatch) { [int]$Matches[1] } else { 0 }
    $futureMatch = ($futureOutput -join "`n") -match 'pass\s+(\d+)'
    $futurePassCount = if ($futureMatch) { [int]$Matches[1] } else { 0 }
    if ($unitPassCount -le 0 -or $futurePassCount -ne $unitPassCount) {
        throw "Inconsistent test pass counts (real time $unitPassCount, +30 days $futurePassCount)"
    }

    # 13. Assemble comprehensive MB-only acceptance.json.
    $relPath = { param($p) if ($p) { ([IO.Path]::GetRelativePath($repo, $p)).Replace('\', '/') } else { $null } }
    $ideBootPassed = [bool]($devtoolsRuntimeVerified -and $devtoolsRuntimeVerified.status -eq "passed" -and $devtoolsStage1015Obj -and $devtoolsStage1015Obj.status -eq "passed")
    $ideInjPassed = [bool]($audioInjVerified -and $audioInjVerified.status -eq "passed" -and $audioInjVerified.touchChain.status -eq "passed" -and $audioInjVerified.resumeChain.status -eq "passed" -and $audioInjVerified.hostAudioChain.status -eq "passed" -and $audioInjVerified.wechatHostAudioProgressStatus -eq "passed")
    $idePatchAppliedPassed = [bool]($patchAppliedVerified -and $patchAppliedVerified.status -eq "passed" -and $patchAppliedParsed -and $patchAppliedParsed.status -eq "APPLIED")
    $idePatchFallbackPassed = [bool]($patchFallbackVerified -and $patchFallbackVerified.status -eq "passed" -and $patchFallbackParsed -and $patchFallbackParsed.status -eq "FALLBACK_BASE")
    $idePanelPassed = [bool]($panelWalkthroughImported -and $panelWalkthroughImported.verified.status -eq "passed" -and $panelWalkthroughImported.importInfo.rawInputFormat -eq "chunked-compressed" -and $panelWalkthroughImported.sourceEnvelope.naclSelfTest -and $panelWalkthroughImported.sourceEnvelope.naclSelfTest.ok)

    $acceptance = [ordered]@{
        workOrder = "STAGE1-015"
        deliveryRound = (Split-Path -Leaf $outRoot)
        unitStandard = "MB (1 MB = 1,048,576 bytes)"
        generatedAt = [DateTime]::UtcNow.ToString("o")
        baseCommit = (& git -C $repo rev-parse HEAD).Trim()
        moduleProfile = $ModuleProfile
        scope = "local-development-only (NO preview QR, NO upload, NO review submission, NO publish; loopback-only data patch server)"
        archivedEvidenceUntouched = $true
        comparisonBaseline014 = [ordered]@{
            moduleProfile = $pkg014.moduleProfile
            packageDirectory = $pkg014.packageDirectory.Replace('\', '/')
            buildRunDirectory = $pkg014.buildRunDirectory.Replace('\', '/')
            wasmRawMB = $pkg014.wasmRawMB
            wasmBrotliMB = $pkg014.wasmBrotliMB
            pckRawMB = $pkg014.pckRawMB
            mainPackageMB = $pkg014.mainPackageMB
            godotSubpackageMB = $pkg014.godotSubpackageMB
            godotHeadroomMB = [Math]::Round(5.0 - $pkg014.godotSubpackageMB, 3)
            assetsSubpackageMB = $pkg014.assetsSubpackageMB
            totalPackageMB = $pkg014.totalPackageMB
            desktopPeakWasmMemoryMB = $acc014.desktopWebRegression.peakWasmMemoryMB
            devtoolsFirstFrameMs = $acc014Ref.environmentAccounting.wechatDevToolsDiagnosticBoot.startupTimeline.milestonesMs.firstFrameMs
            devtoolsPeakWasmMemoryMB = $acc014Ref.environmentAccounting.wechatDevToolsDiagnosticBoot.peakWasmMemoryMB
        }
        deliveredAcceptancePackage = [ordered]@{
            packageDirectory = (& $relPath $pkgDir)
            manifestPath = (& $relPath (Join-Path $pkgDir "package-manifest.json"))
            preflightPath = (& $relPath $preflightPath)
            buildRunDirectory = (& $relPath $runDir)
            buildInputAuditPath = if (Test-Path -LiteralPath $buildInputAuditPath) { (& $relPath $buildInputAuditPath) } else { $null }
            packageFingerprint = $preflight.packageFingerprint
            runtimePayloadFingerprint = $preflight.runtimePayloadFingerprint
            variant = $preflight.variant
            moduleProfile = $preflight.moduleProfile
            miniGameHost = $preflight.miniGameHost
            aotModuleCount = $expectedAotCount
            aotModules = @($buildManifestObj.aotModules)
            wasmRawMB = $preflight.wasmRawMB
            wasmBrotliMB = $preflight.wasmBrotliMB
            pckRawMB = $preflight.pckRawMB
            mainPackageMB = $preflight.mainPackageMB
            godotSubpackageMB = $preflight.godotSubpackageMB
            godotBudgetLimitMB = 5.0
            godotSubpackageHeadroomMB = [Math]::Round(5.0 - $preflight.godotSubpackageMB, 3)
            meetsTarget470MB = ($preflight.godotSubpackageMB -le 4.70)
            assetsSubpackageMB = $preflight.assetsSubpackageMB
            totalPackageMB = $preflight.totalPackageMB
            deltaVs014WasmRawMB = [Math]::Round($preflight.wasmRawMB - $pkg014.wasmRawMB, 3)
            deltaVs014WasmBrotliMB = [Math]::Round($preflight.wasmBrotliMB - $pkg014.wasmBrotliMB, 3)
            deltaVs014GodotSubpackageMB = [Math]::Round($preflight.godotSubpackageMB - $pkg014.godotSubpackageMB, 3)
            deltaVs014AssetsSubpackageMB = [Math]::Round($preflight.assetsSubpackageMB - $pkg014.assetsSubpackageMB, 3)
            deltaVs014TotalPackageMB = [Math]::Round($preflight.totalPackageMB - $pkg014.totalPackageMB, 3)
            budgetsPassed = $preflight.budgets.allPassed
            hashes = $preflight.hashes
            pckInspection = $preflight.pckInspection
        }
        stage1015Verification = [ordered]@{
            normalAsyncLifetimeAndExceptions = [ordered]@{
                desktopWeb = [ordered]@{
                    status = $desktopStage1015Obj.status
                    allocationsMB = $desktopStage1015Obj.allocationsMB
                    evidence = (& $relPath $desktopStage1015Path)
                }
                chromeWorker = [ordered]@{
                    status = $workerStage1015Obj.status
                    allocationsMB = $workerStage1015Obj.allocationsMB
                    evidence = (& $relPath $workerStage1015Path)
                }
                wechatDevTools = [ordered]@{
                    status = if ($devtoolsStage1015Obj) { $devtoolsStage1015Obj.status } else { "blocked" }
                    allocationsMB = if ($devtoolsStage1015Obj) { $devtoolsStage1015Obj.allocationsMB } else { $null }
                    evidence = if ($devtoolsStage1015Obj) { (& $relPath $devtoolsStage1015Path) } else { $null }
                }
            }
            isolatedFaultInjection = [ordered]@{
                desktopWeb = [ordered]@{
                    status = $fiDesktopRes.verified.status
                    observedFaultCount = $fiDesktopRes.verified.observedFaults.Count
                    healthyPostFaultFrames = $fiDesktopRes.verified.nativeResult.healthy_post_fault_frames
                    healthyDeltaX = $fiDesktopRes.verified.nativeResult.healthy_delta_x
                    activeInstancesAfter = $fiDesktopRes.verified.nativeResult.active_instances_after
                    activeGcHandlesAfter = $fiDesktopRes.verified.nativeResult.active_gchandles_after
                    evidence = (& $relPath $fiDesktopRes.verifiedPath)
                }
                chromeWorker = [ordered]@{
                    status = $fiWorkerRes.verified.status
                    observedFaultCount = $fiWorkerRes.verified.observedFaults.Count
                    healthyPostFaultFrames = $fiWorkerRes.verified.nativeResult.healthy_post_fault_frames
                    healthyDeltaX = $fiWorkerRes.verified.nativeResult.healthy_delta_x
                    activeInstancesAfter = $fiWorkerRes.verified.nativeResult.active_instances_after
                    activeGcHandlesAfter = $fiWorkerRes.verified.nativeResult.active_gchandles_after
                    evidence = (& $relPath $fiWorkerRes.verifiedPath)
                }
            }
            managedAllocation1000Nodes = [ordered]@{
                calibration = $allocBenchObj.calibration
                steadyState = [ordered]@{
                    api = $allocBenchObj.steadyStateManagedAllocation.api
                    frameCount = $allocBenchObj.steadyStateManagedAllocation.frameCount
                    totalBytes = $allocBenchObj.steadyStateManagedAllocation.totalBytes
                    totalMB = $allocBenchObj.steadyStateManagedAllocation.totalMB
                    meanBytesPerFrame = $allocBenchObj.steadyStateManagedAllocation.meanBytesPerFrame
                    meanMBPerFrame = $allocBenchObj.steadyStateManagedAllocation.meanMBPerFrame
                    p50BytesPerFrame = $allocBenchObj.steadyStateManagedAllocation.p50BytesPerFrame
                    p50MBPerFrame = $allocBenchObj.steadyStateManagedAllocation.p50MBPerFrame
                    p95BytesPerFrame = $allocBenchObj.steadyStateManagedAllocation.p95BytesPerFrame
                    p95MBPerFrame = $allocBenchObj.steadyStateManagedAllocation.p95MBPerFrame
                    p99BytesPerFrame = $allocBenchObj.steadyStateManagedAllocation.p99BytesPerFrame
                    p99MBPerFrame = $allocBenchObj.steadyStateManagedAllocation.p99MBPerFrame
                    maxBytesPerFrame = $allocBenchObj.steadyStateManagedAllocation.maxBytesPerFrame
                    maxMBPerFrame = $allocBenchObj.steadyStateManagedAllocation.maxMBPerFrame
                    nonZeroFrames = $allocBenchObj.steadyStateManagedAllocation.nonZeroFrames
                }
                activeScriptInstancesAfter = $allocBenchObj.activeScriptInstancesAfter
                activeGcHandlesAfter = $allocBenchObj.activeGcHandlesAfter
                evidence = (& $relPath $scriptBenchRun.allocVerifiedPath)
            }
            alternatingAbVs014 = [ordered]@{
                pairCount = $AbPairs
                totalRuns = $AbPairs * 2
                medians014 = $med014
                medians015 = $med015
                deltaPct015Vs014 = $abSummaryObj.deltaPct015Vs014
                evidence = (& $relPath $abSummaryPath)
            }
        }
        desktopWebRegression = [ordered]@{
            status = "passed"
            existingRunReadOnly = [bool]$useExistingRun
            checks = $desktopVerified.checks
            required = $desktopVerified.required
            fatal = $desktopVerified.fatal
            strict = $desktopVerified.strict
            strictFull = $desktopVerified.strictFull
            peakWasmMemoryMB = $desktopVerified.peakWasmMemoryMB
            peakJsHeapUsedMB = $desktopVerified.peakJsHeapUsedMB
            evidence = (& $relPath $desktopEvidencePath)
        }
        scriptBenchmark1000Nodes = [ordered]@{
            status = "passed"
            nodeCount = $scriptBenchObj.nodeCount
            warmupFrames = $scriptBenchObj.warmupFrames
            measurementFrames = $scriptBenchObj.measurementFrames
            totalScriptCalls = $scriptBenchObj.totalScriptCalls
            totalScriptFrees = $scriptBenchObj.totalScriptFrees
            aotRegisteredCount = $scriptBenchObj.aotRegisteredCount
            scriptTreeMs = $scriptBenchObj.scriptTreeMs
            frameDeltaMs = $scriptBenchObj.frameDeltaMs
            firstFrameMs = $scriptBenchObj.firstFrameMs
            beforeEngineMs = $scriptBenchRun.beforeEngineMs
            engineToFrameMs = $scriptBenchRun.engineToFrameMs
            peakWasmHeapMB = $scriptBenchObj.peakWasmHeapMB
            peakJsHeapMB = $scriptBenchObj.peakJsHeapMB
            evidence = (& $relPath $scriptBenchRun.verifiedPath)
        }
        startupLogComparison = [ordered]@{
            baselineRef = "stage1-014/rerun-04"
            allPassed = $startupLogDiff.allPassed
            desktopWebNewDiagnostics = $startupLogDiff.desktopWeb.newDiagnosticCount
            chromeWorkerNewDiagnostics = $startupLogDiff.chromeWorker.newDiagnosticCount
            wechatDevToolsNewDiagnostics = if ($startupLogDiff.wechatDevTools) { $startupLogDiff.wechatDevTools.newDiagnosticCount } else { $null }
            evidence = (& $relPath $startupLogDiffPath)
        }
        devtoolsSessionStability = [ordered]@{
            launchProbeDurationMs = $launchDurationMs
            sessionsLog = (& $relPath $sessionLogPath)
            sessions = @($sessionStabilityRecords)
            totalRetries = (@($sessionStabilityRecords | Where-Object { $_.retried })).Count
        }
        environmentAccounting = [ordered]@{
            automatedTestsAndRegressions = [ordered]@{
                status = "passed"
                unitTestPassCount = $unitPassCount
                unitTestPassCountPlus30Days = $futurePassCount
                evidencePlus30Days = (& $relPath $futureLogPath)
                evidence = (& $relPath $testLogPath)
            }
            chromeWorkerStage1015Regression = [ordered]@{
                status = if ($cwVerifiedObj -and $cwVerifiedObj.fatalCount -eq 0 -and $workerStage1015Obj -and $workerStage1015Obj.status -eq "passed") { "passed" } else { "failed" }
                moduleProfile = $ModuleProfile
                packageFingerprint = $cwVerifiedObj.packageFingerprint
                fatalCount = $cwVerifiedObj.fatalCount
                peakWasmMemoryMB = $cwVerifiedObj.peakWasmMemoryMB
                evidence = (& $relPath $chromeWorkerVerifiedPath)
                stage1015Evidence = (& $relPath $workerStage1015Path)
            }
            chromeWorkerLegacy014Regression = [ordered]@{
                status = if ($cw014VerifiedObj -and $cw014VerifiedObj.fatalCount -eq 0) { "passed" } else { "failed" }
                packageFingerprint = $cw014VerifiedObj.packageFingerprint
                fatalCount = $cw014VerifiedObj.fatalCount
                evidence = (& $relPath $chromeWorker014VerifiedPath)
            }
            chromeWorkerLegacy013Regression = [ordered]@{
                status = if ($cw013VerifiedObj -and $cw013VerifiedObj.fatalCount -eq 0) { "passed" } else { "failed" }
                packageFingerprint = $cw013VerifiedObj.packageFingerprint
                fatalCount = $cw013VerifiedObj.fatalCount
                evidence = (& $relPath $chromeWorker013VerifiedPath)
            }
            chromeWorkerLegacy012Regression = [ordered]@{
                status = if ($cw012VerifiedObj -and $cw012VerifiedObj.fatalCount -eq 0) { "passed" } else { "failed" }
                packageFingerprint = $cw012VerifiedObj.packageFingerprint
                fatalCount = $cw012VerifiedObj.fatalCount
                evidence = (& $relPath $chromeWorker012VerifiedPath)
            }
            chromeWorkerLegacy011Regression = [ordered]@{
                status = if ($cw011VerifiedObj -and $cw011VerifiedObj.fatalCount -eq 0) { "passed" } else { "failed" }
                packageFingerprint = $cw011VerifiedObj.packageFingerprint
                fatalCount = $cw011VerifiedObj.fatalCount
                evidence = (& $relPath $chromeWorker011VerifiedPath)
            }
            chromeWorkerLegacy010Regression = [ordered]@{
                status = if ($cw010VerifiedObj -and $cw010VerifiedObj.fatalCount -eq 0) { "passed" } else { "failed" }
                packageFingerprint = $cw010VerifiedObj.packageFingerprint
                fatalCount = $cw010VerifiedObj.fatalCount
                evidence = (& $relPath $chromeWorker010VerifiedPath)
            }
            chromeWorkerLegacy009Regression = [ordered]@{
                status = if ($cw009VerifiedObj -and $cw009VerifiedObj.fatalCount -eq 0) { "passed" } else { "failed" }
                packageFingerprint = $cw009VerifiedObj.packageFingerprint
                fatalCount = $cw009VerifiedObj.fatalCount
                evidence = (& $relPath $chromeWorker009VerifiedPath)
            }
            wechatDevToolsCleanOpen = [ordered]@{
                status = $probe.stages.projectOpened
                devtoolsVersion = $probe.devtools.version
                postCloseAppIdScrubbed = [bool]$probe.packageIdentity.postCloseAppIdScrubbed
                sourceUntouched = [bool]$probe.packageIdentity.postOpenAudit.sourceUntouched
                evidence = (& $relPath (Join-Path $cleanProbeDir "devtools-probe.json"))
            }
            wechatDevToolsDiagnosticBoot = [ordered]@{
                status = if ($ideBootPassed) { "passed" } else { "blocked" }
                fatalCount = if ($ideBootPassed) { $devtoolsRuntimeVerified.fatalCount } else { $null }
                peakWasmMemoryMB = if ($ideBootPassed) { $devtoolsRuntimeVerified.peakWasmMemoryMB } else { $null }
                startupTimeline = if ($ideBootPassed) { $devtoolsRuntimeVerified.startupTimeline } else { $null }
                evidence = if ($ideBootPassed) { (& $relPath $devtoolsRuntimeVerifiedPath) } else { $null }
                stage1015Evidence = if ($ideBootPassed) { (& $relPath $devtoolsStage1015Path) } else { $null }
                rawCapture = if ($plainCapturePath) { (& $relPath $plainCapturePath) } else { $null }
            }
            wechatDevToolsEventInjectionAndAudioProbe = [ordered]@{
                status = if ($ideInjPassed) { "passed" } else { "blocked" }
                touchStatus = if ($ideInjPassed) { $audioInjVerified.touchStatus } else { "blocked" }
                resumeStatus = if ($ideInjPassed) { $audioInjVerified.resumeStatus } else { "blocked" }
                wechatHostAudioProgressStatus = if ($ideInjPassed) { $audioInjVerified.wechatHostAudioProgressStatus } else { "blocked" }
                evidence = if ($ideInjPassed) { (& $relPath $devtoolsAudioInjVerifiedPath) } else { $null }
            }
            wechatDevToolsDataPatchApplied = [ordered]@{
                status = if ($idePatchAppliedPassed) { "passed" } else { "blocked" }
                evidence = if ($idePatchAppliedPassed) { (& $relPath $devtoolsPatchAppliedVerifiedPath) } else { $null }
            }
            wechatDevToolsDataPatchFallback = [ordered]@{
                status = if ($idePatchFallbackPassed) { "passed" } else { "blocked" }
                evidence = if ($idePatchFallbackPassed) { (& $relPath $devtoolsPatchFallbackVerifiedPath) } else { $null }
            }
            wechatDevToolsAcceptancePanelWalkthrough = [ordered]@{
                status = if ($idePanelPassed) { "passed" } else { "blocked" }
                vconsoleExportParts = if ($panelWalkthroughCapture -and $panelWalkthroughCapture.vconsoleExport) { $panelWalkthroughCapture.vconsoleExport.parts } else { $null }
                zeroEditImportStatus = if ($panelWalkthroughImported) { $panelWalkthroughImported.verified.status } else { "not_run" }
                importedEvidence = if ($panelWalkthroughImported) { (& $relPath $devtoolsPanelImportedPath) } else { $null }
            }
            androidDevice = [ordered]@{
                status = "blocked"
                blockingReasons = @("No preview QR generated and no physical Android device run performed within STAGE1-015 scope.")
                captureTemplate = (& $relPath (Join-Path $templatesDir "android-device-capture-template.json"))
            }
            iosHighPerfOn = [ordered]@{
                status = "blocked"
                blockingReasons = @("No physical iOS device attached on this Windows host.")
                captureTemplate = (& $relPath (Join-Path $templatesDir "ios-high-perf-on-capture-template.json"))
            }
            iosHighPerfOff = [ordered]@{
                status = "blocked"
                blockingReasons = @("No physical iOS device attached on this Windows host.")
                captureTemplate = (& $relPath (Join-Path $templatesDir "ios-high-perf-off-capture-template.json"))
            }
        }
    }

    $acceptance | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $accOut -Encoding utf8
    Write-Output "STAGE1_015_ACCEPTANCE_WRITTEN=$accOut"
} finally {
    if (Test-Path -LiteralPath $ephemeralKeyDir) {
        Remove-Item -LiteralPath $ephemeralKeyDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    if ($null -ne $prevActiveWo) { $env:GODOTCSX_ACTIVE_WORK_ORDER = $prevActiveWo } else { Remove-Item Env:GODOTCSX_ACTIVE_WORK_ORDER -ErrorAction SilentlyContinue }
    if ($null -ne $prevProtSnap) { $env:GODOTCSX_PROTECTED_DIRS_SNAPSHOT = $prevProtSnap } else { Remove-Item Env:GODOTCSX_PROTECTED_DIRS_SNAPSHOT -ErrorAction SilentlyContinue }
    $OutputEncoding = $prevOutputEncoding
    try { if ($null -ne $prevConsoleOutputEncoding) { [Console]::OutputEncoding = $prevConsoleOutputEncoding } } catch {}
}
