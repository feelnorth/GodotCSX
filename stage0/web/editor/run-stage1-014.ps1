[CmdletBinding()]
param(
    [string]$OutputDir = ".generated-checks/work-orders/stage1/stage1-014/implementation-01",
    [ValidateSet("slim-2d-v2", "slim-2d")][string]$ModuleProfile = "slim-2d-v2",
    [string]$GodotEditor = $env:GODOT_EDITOR,
    [string]$DevToolsCli = "D:\soft\微信开发工具\微信web开发者工具\cli.bat",
    [string]$AppIdConfig = "",
    [string]$AudioFile = "",
    [string]$ExistingRunDir = "",
    [int]$DataPatchMinVersion = 2,
    [int]$Jobs = 10,
    [switch]$RebuildWeb,
    [switch]$ResumeBuild
)

$ErrorActionPreference = "Stop"
if ($PSVersionTable.PSVersion.Major -lt 7) { throw "PowerShell 7 is required." }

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

function Get-Stage1014ProtectedDirs([string]$CanonRepo) {
    $stage1Root = Join-Path $CanonRepo ".generated-checks\work-orders\stage1"
    $protectedDirs = [System.Collections.Generic.List[string]]::new()
    foreach ($archived in @("stage1-007", "stage1-008", "stage1-009", "stage1-010", "stage1-011", "stage1-012", "stage1-013")) {
        $protectedDirs.Add((Join-Path $stage1Root $archived))
    }
    $s014Root = Join-Path $stage1Root "stage1-014"
    if (Test-Path -LiteralPath $s014Root -PathType Container) {
        foreach ($d in (Get-ChildItem -LiteralPath $s014Root -Directory -ErrorAction SilentlyContinue)) {
            if ($d.Name -match '^(?:review|recheck|verification|release)-') {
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

function Assert-SafeStage1014OutputDir([string]$CandidateOutRoot, [string]$RepoRoot, [string[]]$ProtectedSnapshot) {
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
    }
    foreach ($p in $ProtectedSnapshot) {
        if (Test-PathWithinOrEqual -BaseDir $p -CandidatePath $canonOut) {
            throw "Refusing to write or delete inside read-only archived directory: $p"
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
            try { $parsedAcc = Get-Content -LiteralPath $existingAcc -Raw | ConvertFrom-Json } catch {
                throw "Refusing to overwrite unreadable foreign acceptance.json: $existingAcc"
            }
            if (-not $parsedAcc -or $parsedAcc.workOrder -ne "STAGE1-014") {
                throw "Refusing to modify unrelated acceptance.json (workOrder='$($parsedAcc.workOrder)') in $canonOut"
            }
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
            "baseline-attribution.json",
            "candidate-measurements.json",
            "build",
            "build-input-audit.json",
            "script-benchmark",
            "startup-log-diff.json",
            "data-patch-v2",
            "desktop-web-reverified.json",
            "devtools-acceptance-probe",
            "diagnostic-runs",
            "imported-evidence",
            "chrome-worker-regression",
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
            "unit-tests-real-clock.log",
            "unit-tests-plus30d-clock.log",
            "git-bash-rerun01.log",
            "REPORT.md",
            "run.log"
        )
        foreach ($entry in (Get-ChildItem -LiteralPath $canonOut -Force -ErrorAction SilentlyContinue)) {
            if ($allowedRootEntries -notcontains $entry.Name) {
                throw "Refusing OutputDir containing unrecognized non-STAGE1-014 entry '$($entry.Name)': $canonOut"
            }
        }
    }
}

$protectedSnapshotAtStart = Get-Stage1014ProtectedDirs -CanonRepo (Get-CanonicalPath $repo)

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
Assert-SafeStage1014OutputDir -CandidateOutRoot $outRoot -RepoRoot $repo -ProtectedSnapshot $protectedSnapshotAtStart

$prevActiveWo = $env:GODOTCSX_ACTIVE_WORK_ORDER
$prevProtSnap = $env:GODOTCSX_PROTECTED_DIRS_SNAPSHOT
$prevOutputEncoding = $OutputEncoding
$prevConsoleOutputEncoding = $null
try { $prevConsoleOutputEncoding = [Console]::OutputEncoding } catch {}
$utf8NoBomEnc = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = $utf8NoBomEnc
try { [Console]::OutputEncoding = $utf8NoBomEnc } catch {}

$env:GODOTCSX_ACTIVE_WORK_ORDER = "stage1-014"
$env:GODOTCSX_PROTECTED_DIRS_SNAPSHOT = (ConvertTo-Json -InputObject @($protectedSnapshotAtStart) -Compress)

$ephemeralKeyDir = Join-Path $env:TEMP ("godotcsx-014-ephemeral-key-" + [guid]::NewGuid().ToString("N"))

try {
    $buildRoot = Join-Path $outRoot "build"
    $benchDir = Join-Path $outRoot "script-benchmark"
    $pkgDir = Join-Path $outRoot "acceptance-package"
    $patchV2Dir = Join-Path $outRoot "data-patch-v2"
    $cleanProbeDir = Join-Path $outRoot "devtools-acceptance-probe"
    $diagDir = Join-Path $outRoot "diagnostic-runs"
    $importDir = Join-Path $outRoot "imported-evidence"
    $cwDir = Join-Path $outRoot "chrome-worker-regression"
    $cw013Dir = Join-Path $outRoot "chrome-worker-013-legacy"
    $cw012Dir = Join-Path $outRoot "chrome-worker-012-legacy"
    $cw011Dir = Join-Path $outRoot "chrome-worker-011-legacy"
    $cw010Dir = Join-Path $outRoot "chrome-worker-010-legacy"
    $cw009Dir = Join-Path $outRoot "chrome-worker-009-legacy"
    $templatesDir = Join-Path $outRoot "templates"

    $stage1004Runner = Join-Path $PSScriptRoot "run-stage1-004.ps1"
    $benchVerifier = Join-Path $PSScriptRoot "verify-script-benchmark.cjs"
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
    $startupLogDiffPath = Join-Path $outRoot "startup-log-diff.json"
    $chromeWorkerVerifiedPath = Join-Path $cwDir "minigame-verified.json"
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

    function Invoke-ChromeScriptBenchmark {
        param(
            [Parameter(Mandatory)][string]$TargetWebDir,
            [Parameter(Mandatory)][int]$ExpectedAotCount,
            [Parameter(Mandatory)][string]$WorkOutDir
        )
        $benchOutput = Join-Path $WorkOutDir "chrome-script-benchmark.json"
        $benchVerifiedPath = Join-Path $WorkOutDir "script-benchmark-verified.json"
        $benchLog = Join-Path $WorkOutDir "chrome-script-benchmark.log"
        $profile = Join-Path $env:TEMP ("godotcsx-014-bench-" + [guid]::NewGuid().ToString("N"))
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
        return (($verifiedJson -join "`n") | ConvertFrom-Json)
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
            [switch]$RequireStage1011
        )
        $smokeOutput = Join-Path $WorkOutDir "chrome-minigame.raw.json"
        $smokeLog = Join-Path $WorkOutDir "minigame-chrome.log"
        $verifiedOut = Join-Path $WorkOutDir "minigame-verified.json"
        $profile = Join-Path $env:TEMP ("godotcsx-014-mg-" + [guid]::NewGuid().ToString("N"))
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

            & $node $miniGameChromeRunner `
                --route "net10-aot-strip-eh-js" `
                --url "http://127.0.0.1:$port/chrome-host-smoke.html" `
                --output $smokeOutput `
                --output-root $WorkOutDir `
                --worker-output-name "chrome-minigame-worker.raw.json" `
                --package-directory $TargetPackageDir `
                --web-directory $TargetWebDir `
                --chrome-endpoint $endpoint `
                --host-profile $HostProfile `
                --timeout-ms 90000 `
                --aot-strip *> $smokeLog
            if ($LASTEXITCODE -ne 0) { throw "Chrome Worker smoke ($HostProfile) failed; see $smokeLog" }
        } finally {
            if ($server -and -not $server.HasExited) { Stop-Process -Id $server.Id -ErrorAction SilentlyContinue }
            if ($chrome -and -not $chrome.HasExited) { Stop-Process -Id $chrome.Id -ErrorAction SilentlyContinue }
            Start-Sleep -Milliseconds 300
            if (Test-Path -LiteralPath $profile) { Remove-Item -LiteralPath $profile -Recurse -Force -ErrorAction SilentlyContinue }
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

    if (Test-Path -LiteralPath $accOut) { Remove-Item -LiteralPath $accOut -Force }
    if (Test-Path -LiteralPath $sessionLogPath) { Remove-Item -LiteralPath $sessionLogPath -Force }
    New-Item -ItemType Directory -Force -Path $outRoot, $buildRoot, $benchDir, $patchV2Dir, $cleanProbeDir, $diagDir, $importDir, $cwDir, $cw013Dir, $cw012Dir, $cw011Dir, $cw010Dir, $cw009Dir, $templatesDir, $ephemeralKeyDir | Out-Null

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
        if ($LASTEXITCODE -ne 0) { throw "STAGE1-014 $ModuleProfile aot-strip build/desktop verification failed." }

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

    # 2. Run STAGE1-007 1,000-node script benchmark on the slim-2d-v2 build.
    $scriptBenchObj = Invoke-ChromeScriptBenchmark -TargetWebDir $webDir -ExpectedAotCount $expectedAotCount -WorkOutDir $benchDir
    Write-Output ("STAGE1_014_SCRIPT_BENCHMARK=PASS p50=$($scriptBenchObj.scriptTreeMs.p50)ms p95=$($scriptBenchObj.scriptTreeMs.p95)ms p99=$($scriptBenchObj.scriptTreeMs.p99)ms peakWasmMB=$($scriptBenchObj.peakWasmHeapMB)")

    # 3. Generate ephemeral one-time Ed25519 keypair in system temp dir (deleted in finally).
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

    # 4. Package STAGE1-014 acceptance-package & assert headroom line in repackage.log.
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
    if ($LASTEXITCODE -ne 0) { throw "Failed to package STAGE1-014 acceptance-package; see repackage.log" }
    $repackageLogText = Get-Content -LiteralPath $repackageLogPath -Raw
    if ($repackageLogText -notmatch 'GODOTCSX_GODOT_SUBPACKAGE_HEADROOM:') {
        throw "repackage.log missing expected GODOTCSX_GODOT_SUBPACKAGE_HEADROOM line"
    }

    # 5. Preflight acceptance-package & generate 4 capture templates + v2 data hot-patch.
    & $node $workflowScript preflight --package-dir $pkgDir --run-dir $runDir --module-profile $ModuleProfile --output $preflightPath | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Preflight failed on STAGE1-014 acceptance-package" }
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

    # 6. Run the new Worker and each archived package from 009 through 013.
    $cwVerifiedObj = Invoke-MiniGameWorkerSmoke `
        -TargetPackageDir $pkgDir `
        -TargetWebDir $webDir `
        -TargetBuildManifestPath $buildManifestPath `
        -TargetTemplateHashesPath $templateHashesPath `
        -WorkOutDir $cwDir `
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

    # 7. Clean unmodified acceptance-package DevTools launch probe (NO preview QR!).
    $launchT0 = [DateTime]::UtcNow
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

    # 8. Five real WeChat DevTools sessions!
    if ($hasConfiguredAppId -and $probe.devtools.cliAvailable -and $probe.stages.projectOpened -eq "passed") {
        $plainRun = Invoke-DevToolsSessionWithSingleRetry -Label "stage1-014-plain-boot-sequential" -CaptureAction {
            $plainArgs = @(
                $diagScript,
                "--package-dir", $pkgDir,
                "--run-dir", $runDir,
                "--module-profile", $ModuleProfile,
                "--output-dir", $diagDir,
                "--wrapper-version", "5",
                "--flush-mode", "coalesced",
                "--startup-mode", "sequential",
                "--label", "stage1-014-plain-boot-sequential",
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

        $plainImportedPath = Join-Path $importDir "devtools-plain-boot.imported.json"
        & $node $importerScript import --preflight $preflightPath --raw $plainInfo.outPath --target wechat-devtools --output $plainImportedPath | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Zero-edit evidence import failed for plain boot capture" }

        $injRun = Invoke-DevToolsSessionWithSingleRetry -Label "stage1-014-audio-touch-resume-probe" -CaptureAction {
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
                "--label", "stage1-014-audio-touch-resume-probe",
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

        $appliedRun = Invoke-DevToolsSessionWithSingleRetry -Label "stage1-014-data-patch-applied-v2" -CaptureAction {
            return (Invoke-LoopbackPatchIdeCapture -Label "stage1-014-data-patch-applied-v2")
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

        $fallbackRun = Invoke-DevToolsSessionWithSingleRetry -Label "stage1-014-data-patch-fallback-bad-sig" -CaptureAction {
            return (Invoke-LoopbackPatchIdeCapture -Label "stage1-014-data-patch-fallback-bad-sig" -TamperSignature)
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

        $panelRun = Invoke-DevToolsSessionWithSingleRetry -Label "stage1-014-acceptance-panel-walkthrough" -CaptureAction {
            $panelArgs = @(
                $diagScript,
                "--package-dir", $pkgDir,
                "--run-dir", $runDir,
                "--module-profile", $ModuleProfile,
                "--output-dir", $diagDir,
                "--acceptance-panel-walkthrough",
                "--label", "stage1-014-acceptance-panel-walkthrough",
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

    # 9. Line-by-line startup log comparison across Desktop Web, Chrome Worker, and WeChat DevTools against slim-2d baseline!
    $baseWebSmokePath = Join-Path $run013Dir "chrome-smoke.json"
    $candWebSmokePath = Join-Path $runDir "chrome-smoke.json"
    $baseWorkerSmokePath = Join-Path $repo ".generated-checks\work-orders\stage1\stage1-013\implementation-06\chrome-worker-regression\chrome-minigame.raw.json"
    $candWorkerSmokePath = Join-Path $cwDir "chrome-minigame.raw.json"
    $baseIdePlainPath = [IO.Path]::GetFullPath($acc013.environmentAccounting.wechatDevToolsDiagnosticBoot.rawCapture, $repo)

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
        allPassed = [bool]($null -ne $diffIdeObj -and $diffIdeObj.passed)
        desktopWeb = ($diffWebRaw -join "`n") | ConvertFrom-Json
        chromeWorker = ($diffWorkerRaw -join "`n") | ConvertFrom-Json
        wechatDevTools = $diffIdeObj
    }
    $startupLogDiff | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $startupLogDiffPath -Encoding utf8

    # 10. Full automated regressions + historical 010/012 probe replays in isolated clean env.
    $testLogPath = Join-Path $outRoot "tests-regression.log"
    $probeReplayPath = Join-Path $outRoot "probe-replay.json"
    $probe012ReplayPath = Join-Path $outRoot "probe-012-replay.json"
    $testOutput = @()
    $prevAppIdForTests = $env:GODOTCSX_WECHAT_APP_ID
    $prevTokenForTests = $env:WECHAT_DEVTOOLS_CLI_TOKEN
    try {
        Remove-Item Env:GODOTCSX_WECHAT_APP_ID -ErrorAction SilentlyContinue
        Remove-Item Env:WECHAT_DEVTOOLS_CLI_TOKEN -ErrorAction SilentlyContinue
        $testOutput += & $node (Join-Path $repo "stage0\tests\minigame-host-regression.cjs") 2>&1
        if ($LASTEXITCODE -ne 0) { throw "minigame-host-regression.cjs failed" }
        $testOutput += & $node (Join-Path $repo "stage0\tests\wechat-wasm-scanner-regression.cjs") 2>&1
        if ($LASTEXITCODE -ne 0) { throw "wechat-wasm-scanner-regression.cjs failed" }
        $testFiles = @(Get-ChildItem -LiteralPath $PSScriptRoot -Filter "*.test.cjs" | Sort-Object Name | ForEach-Object { $_.FullName })
        $testOutput += & $node --test @testFiles 2>&1
        $unitExit = $LASTEXITCODE
        (Redact-Text ($testOutput -join "`n") $outerSecrets) | Set-Content -LiteralPath $testLogPath -Encoding utf8
        if ($unitExit -ne 0) { throw "Node unit test suite failed; see $testLogPath" }

        # Only the test process advances its clock. IDE and signing sessions use real time.
        $futureLogPath = Join-Path $outRoot "unit-tests-plus30d-clock.log"
        $futureOutput = & $node --require (Join-Path $PSScriptRoot "test-clock-plus30d.cjs") --test @testFiles 2>&1
        $futureExit = $LASTEXITCODE
        (Redact-Text ($futureOutput -join "`n") $outerSecrets) | Set-Content -LiteralPath $futureLogPath -Encoding utf8
        if ($futureExit -ne 0) { throw "Node unit test suite (+30 days) failed. See $futureLogPath" }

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
    }
    $passMatch = ($testOutput -join "`n") -match 'pass\s+(\d+)'
    $unitPassCount = if ($passMatch) { [int]$Matches[1] } else { 0 }
    $futureMatch = ($futureOutput -join "`n") -match 'pass\s+(\d+)'
    $futurePassCount = if ($futureMatch) { [int]$Matches[1] } else { 0 }
    if ($unitPassCount -le 0 -or $futurePassCount -ne $unitPassCount) {
        throw "Inconsistent test pass counts (real time $unitPassCount, +30 days $futurePassCount)"
    }

    # 11. Compare package size with 013 and script performance with 007 and 008.
    $relPath = { param($p) if ($p) { ([IO.Path]::GetRelativePath($repo, $p)).Replace('\', '/') } else { $null } }
    $acc007 = Get-Content -LiteralPath (Join-Path $repo ".generated-checks\work-orders\stage1\stage1-007\implementation-01\acceptance.json") -Raw | ConvertFrom-Json
    $baseBench007 = @($acc007.scriptBenchmarks | Where-Object { $_.caseName -eq "baseline-aot-strip" })
    if ($baseBench007.Count -ne 1) { throw "Expected one STAGE1-007 baseline-aot-strip case" }
    $baseBench007 = $baseBench007[0]
    $acc008 = Get-Content -LiteralPath (Join-Path $repo ".generated-checks\work-orders\stage1\stage1-008\implementation-01\acceptance.json") -Raw | ConvertFrom-Json
    $baseBench008 = $acc008.scriptBenchmarks[0]

    $ideBootPassed = [bool]($devtoolsRuntimeVerified -and $devtoolsRuntimeVerified.status -eq "passed")
    $ideInjPassed = [bool]($audioInjVerified -and $audioInjVerified.status -eq "passed" -and $audioInjVerified.touchChain.status -eq "passed" -and $audioInjVerified.resumeChain.status -eq "passed" -and $audioInjVerified.hostAudioChain.status -eq "passed" -and $audioInjVerified.wechatHostAudioProgressStatus -eq "passed")
    $idePatchAppliedPassed = [bool]($patchAppliedVerified -and $patchAppliedVerified.status -eq "passed" -and $patchAppliedParsed -and $patchAppliedParsed.status -eq "APPLIED")
    $idePatchFallbackPassed = [bool]($patchFallbackVerified -and $patchFallbackVerified.status -eq "passed" -and $patchFallbackParsed -and $patchFallbackParsed.status -eq "FALLBACK_BASE")
    $idePanelPassed = [bool]($panelWalkthroughImported -and $panelWalkthroughImported.verified.status -eq "passed" -and $panelWalkthroughImported.importInfo.rawInputFormat -eq "chunked-compressed" -and $panelWalkthroughImported.sourceEnvelope.naclSelfTest -and $panelWalkthroughImported.sourceEnvelope.naclSelfTest.ok)

    $pctDelta = { param([double]$cur, [double]$base) if ($base -eq 0) { 0 } else { [Math]::Round((($cur - $base) / $base) * 100.0, 2) } }

    $acceptance = [ordered]@{
        workOrder = "STAGE1-014"
        deliveryRound = (Split-Path -Leaf $outRoot)
        unitStandard = "MB (1 MB = 1,048,576 bytes)"
        generatedAt = [DateTime]::UtcNow.ToString("o")
        baseCommit = (& git -C $repo rev-parse HEAD).Trim()
        moduleProfile = $ModuleProfile
        scope = "local-development-only (NO preview QR, NO upload, NO review submission, NO publish; loopback-only data patch server)"
        archivedEvidenceUntouched = $true
        comparisonBaseline013 = [ordered]@{
            moduleProfile = $pkg013.moduleProfile
            packageDirectory = $pkg013.packageDirectory.Replace('\', '/')
            wasmRawMB = $pkg013.wasmRawMB
            wasmBrotliMB = $pkg013.wasmBrotliMB
            pckRawMB = $pkg013.pckRawMB
            mainPackageMB = $pkg013.mainPackageMB
            godotSubpackageMB = $pkg013.godotSubpackageMB
            godotHeadroomMB = [Math]::Round(5.0 - $pkg013.godotSubpackageMB, 3)
            assetsSubpackageMB = $pkg013.assetsSubpackageMB
            totalPackageMB = $pkg013.totalPackageMB
            desktopPeakWasmMemoryMB = $acc013.desktopWebRegression.peakWasmMemoryMB
            devtoolsFirstFrameMs = $acc013.environmentAccounting.wechatDevToolsDiagnosticBoot.startupTimeline.milestonesMs.firstFrameMs
            devtoolsPeakWasmMemoryMB = $acc013.environmentAccounting.wechatDevToolsDiagnosticBoot.peakWasmMemoryMB
            scriptBenchmark007 = [ordered]@{
                p50Ms = $baseBench007.scriptTreeMs.p50
                p95Ms = $baseBench007.scriptTreeMs.p95
                p99Ms = $baseBench007.scriptTreeMs.p99
                meanMs = $baseBench007.scriptTreeMs.mean
                firstFrameMs = $baseBench007.firstFrameMs
                peakWasmHeapMB = $baseBench007.peakWasmHeapMB
            }
            scriptBenchmark008 = [ordered]@{
                p50Ms = $baseBench008.scriptTreeMs.p50
                p95Ms = $baseBench008.scriptTreeMs.p95
                p99Ms = $baseBench008.scriptTreeMs.p99
                meanMs = $baseBench008.scriptTreeMs.mean
                firstFrameMs = $baseBench008.firstFrameMs
                peakWasmHeapMB = $baseBench008.peakWasmHeapMB
            }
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
            deltaVs013WasmRawMB = [Math]::Round($preflight.wasmRawMB - $pkg013.wasmRawMB, 3)
            deltaVs013WasmBrotliMB = [Math]::Round($preflight.wasmBrotliMB - $pkg013.wasmBrotliMB, 3)
            deltaVs013GodotSubpackageMB = [Math]::Round($preflight.godotSubpackageMB - $pkg013.godotSubpackageMB, 3)
            deltaVs013AssetsSubpackageMB = [Math]::Round($preflight.assetsSubpackageMB - $pkg013.assetsSubpackageMB, 3)
            deltaVs013TotalPackageMB = [Math]::Round($preflight.totalPackageMB - $pkg013.totalPackageMB, 3)
            budgetsPassed = $preflight.budgets.allPassed
            hashes = $preflight.hashes
            pckInspection = $preflight.pckInspection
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
            peakWasmHeapMB = $scriptBenchObj.peakWasmHeapMB
            peakJsHeapMB = $scriptBenchObj.peakJsHeapMB
            deltaPctVs007 = [ordered]@{
                p50Pct = (& $pctDelta $scriptBenchObj.scriptTreeMs.p50 $baseBench007.scriptTreeMs.p50)
                p95Pct = (& $pctDelta $scriptBenchObj.scriptTreeMs.p95 $baseBench007.scriptTreeMs.p95)
                p99Pct = (& $pctDelta $scriptBenchObj.scriptTreeMs.p99 $baseBench007.scriptTreeMs.p99)
                meanPct = (& $pctDelta $scriptBenchObj.scriptTreeMs.mean $baseBench007.scriptTreeMs.mean)
                firstFramePct = (& $pctDelta $scriptBenchObj.firstFrameMs $baseBench007.firstFrameMs)
                peakWasmHeapPct = (& $pctDelta $scriptBenchObj.peakWasmHeapMB $baseBench007.peakWasmHeapMB)
            }
            deltaPctVs008 = [ordered]@{
                p50Pct = (& $pctDelta $scriptBenchObj.scriptTreeMs.p50 $baseBench008.scriptTreeMs.p50)
                p95Pct = (& $pctDelta $scriptBenchObj.scriptTreeMs.p95 $baseBench008.scriptTreeMs.p95)
                p99Pct = (& $pctDelta $scriptBenchObj.scriptTreeMs.p99 $baseBench008.scriptTreeMs.p99)
                meanPct = (& $pctDelta $scriptBenchObj.scriptTreeMs.mean $baseBench008.scriptTreeMs.mean)
                firstFramePct = (& $pctDelta $scriptBenchObj.firstFrameMs $baseBench008.firstFrameMs)
                peakWasmHeapPct = (& $pctDelta $scriptBenchObj.peakWasmHeapMB $baseBench008.peakWasmHeapMB)
            }
            evidence = (& $relPath (Join-Path $benchDir "script-benchmark-verified.json"))
        }
        startupLogComparison = [ordered]@{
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
            chromeWorkerStage1014Regression = [ordered]@{
                status = if ($cwVerifiedObj -and $cwVerifiedObj.fatalCount -eq 0) { "passed" } else { "failed" }
                moduleProfile = $ModuleProfile
                packageFingerprint = $cwVerifiedObj.packageFingerprint
                fatalCount = $cwVerifiedObj.fatalCount
                peakWasmMemoryMB = $cwVerifiedObj.peakWasmMemoryMB
                evidence = (& $relPath $chromeWorkerVerifiedPath)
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
                blockingReasons = @("No preview QR generated and no physical Android device run performed within STAGE1-014 scope.")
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
    Write-Output "STAGE1_014_ACCEPTANCE_WRITTEN=$accOut"
} finally {
    if (Test-Path -LiteralPath $ephemeralKeyDir) {
        Remove-Item -LiteralPath $ephemeralKeyDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    if ($null -ne $prevActiveWo) { $env:GODOTCSX_ACTIVE_WORK_ORDER = $prevActiveWo } else { Remove-Item Env:GODOTCSX_ACTIVE_WORK_ORDER -ErrorAction SilentlyContinue }
    if ($null -ne $prevProtSnap) { $env:GODOTCSX_PROTECTED_DIRS_SNAPSHOT = $prevProtSnap } else { Remove-Item Env:GODOTCSX_PROTECTED_DIRS_SNAPSHOT -ErrorAction SilentlyContinue }
    $OutputEncoding = $prevOutputEncoding
    try { if ($null -ne $prevConsoleOutputEncoding) { [Console]::OutputEncoding = $prevConsoleOutputEncoding } } catch {}
}
