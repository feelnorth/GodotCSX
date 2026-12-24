[CmdletBinding()]
param(
    [string]$OutputDir = ".generated-checks/work-orders/stage1/stage1-010/implementation-02",
    [string]$GodotEditor = $env:GODOT_EDITOR,
    [string]$DevToolsCli = "D:\soft\微信开发工具\微信web开发者工具\cli.bat",
    [string]$AppIdConfig = "",
    [int]$StartupAbRounds = 3,
    [string]$ExistingRunDir = "",
    [switch]$ResumeBuild,
    [switch]$SkipStartupAb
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

function Assert-SafeStage1010OutputDir([string]$CandidateOutRoot, [string]$RepoRoot) {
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

    # Strictly protect stage1-007, stage1-008, stage1-009, stage1-010/implementation-01, and stage1-010/review-* archives!
    $stage1Root = Join-Path $canonRepo ".generated-checks\work-orders\stage1"
    $protectedDirs = [System.Collections.Generic.List[string]]::new()
    foreach ($archived in @("stage1-007", "stage1-008", "stage1-009", "stage1-010\implementation-01", "stage1-010\review-01")) {
        $protectedDirs.Add((Join-Path $stage1Root $archived))
    }
    $s010Root = Join-Path $stage1Root "stage1-010"
    if (Test-Path -LiteralPath $s010Root -PathType Container) {
        foreach ($d in (Get-ChildItem -LiteralPath $s010Root -Directory -ErrorAction SilentlyContinue)) {
            if ($d.Name -match '^review-') {
                $protectedDirs.Add($d.FullName)
            }
        }
    }
    foreach ($p in $protectedDirs) {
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
            if (-not $parsedAcc -or $parsedAcc.workOrder -ne "STAGE1-010") {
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
            "build",
            "desktop-web-reverified.json",
            "devtools-acceptance-probe",
            "diagnostic-runs",
            "startup-ab",
            "startup-ab-runtime",
            "startup-ab-capture",
            "chrome-worker-regression",
            "chrome-worker-009-legacy",
            "templates",
            "devtools-runtime-verified.json",
            "devtools-event-injection-verified.json",
            "startup-ab-summary.json",
            "startup-runtime-ab-summary.json",
            "startup-capture-ab-summary.json",
            "probe-replay.json",
            "devtools-launch.log",
            "repackage.log",
            "tests-regression.log",
            "REPORT.md",
            "run.log"
        )
        foreach ($entry in (Get-ChildItem -LiteralPath $canonOut -Force -ErrorAction SilentlyContinue)) {
            if ($allowedRootEntries -notcontains $entry.Name) {
                throw "Refusing OutputDir containing unrecognized non-STAGE1-010 entry '$($entry.Name)': $canonOut"
            }
        }
    }
}

$outRoot = [IO.Path]::GetFullPath($OutputDir, $repo)
if (-not $PSBoundParameters.ContainsKey('OutputDir') -and (Test-Path -LiteralPath (Join-Path $outRoot 'acceptance.json'))) {
    $outRoot = Join-Path (Split-Path -Parent $outRoot) ("rerun-" + [guid]::NewGuid().ToString('N'))
    Write-Output "Preserving previous delivery. OutputDir=$outRoot"
}
if ($ExistingRunDir) {
    $runDir = [IO.Path]::GetFullPath($ExistingRunDir, $repo)
    # Replaying a build under the output's build/ tree is safe because replay never builds there.
    if ((Test-PathWithinOrEqual $runDir $outRoot) -or
        ((Test-PathWithinOrEqual $outRoot $runDir) -and
         -not (Test-PathWithinOrEqual (Join-Path $outRoot 'build') $runDir))) {
        throw "Refusing OutputDir overlapping read-only ExistingRunDir: $runDir"
    }
}
Assert-SafeStage1010OutputDir -CandidateOutRoot $outRoot -RepoRoot $repo

$buildRoot = Join-Path $outRoot "build"
$pkgDir = Join-Path $outRoot "acceptance-package"
$cleanProbeDir = Join-Path $outRoot "devtools-acceptance-probe"
$diagDir = Join-Path $outRoot "diagnostic-runs"
$startupRuntimeAbDir = Join-Path $outRoot "startup-ab-runtime"
$startupCaptureAbDir = Join-Path $outRoot "startup-ab-capture"
$cwDir = Join-Path $outRoot "chrome-worker-regression"
$cw009Dir = Join-Path $outRoot "chrome-worker-009-legacy"
$templatesDir = Join-Path $outRoot "templates"

$stage1004Runner = Join-Path $PSScriptRoot "run-stage1-004.ps1"
$packagerScript = Join-Path $repo "stage0\minigame\build-wechat-minigame.cjs"
$workflowScript = Join-Path $repo "stage0\minigame\wechat-devtools-workflow.cjs"
$diagScript = Join-Path $repo "stage0\minigame\capture-devtools-diagnostic.cjs"
$miniGameChromeRunner = Join-Path $repo "stage0\minigame\run-minigame-chrome-checks.mjs"
$miniGameVerifier = Join-Path $PSScriptRoot "verify-minigame-smoke.cjs"
$startupAbVerifier = Join-Path $PSScriptRoot "verify-stage1-010-startup-ab.cjs"

$preflightPath = Join-Path $outRoot "acceptance-preflight.json"
$desktopReverifiedPath = Join-Path $outRoot "desktop-web-reverified.json"
$chromeWorkerVerifiedPath = Join-Path $cwDir "minigame-verified.json"
$chromeWorker009VerifiedPath = Join-Path $cw009Dir "minigame-verified.json"
$devtoolsRuntimeVerifiedPath = Join-Path $outRoot "devtools-runtime-verified.json"
$devtoolsEventInjectionVerifiedPath = Join-Path $outRoot "devtools-event-injection-verified.json"
$startupRuntimeAbSummaryPath = Join-Path $outRoot "startup-runtime-ab-summary.json"
$startupCaptureAbSummaryPath = Join-Path $outRoot "startup-capture-ab-summary.json"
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

function Invoke-MiniGameWorkerSmoke {
    param(
        [Parameter(Mandatory)][string]$TargetPackageDir,
        [Parameter(Mandatory)][string]$TargetWebDir,
        [Parameter(Mandatory)][string]$TargetBuildManifestPath,
        [Parameter(Mandatory)][string]$TargetTemplateHashesPath,
        [Parameter(Mandatory)][string]$WorkOutDir,
        [Parameter(Mandatory)][string]$HostProfile,
        [switch]$RequireStage1010
    )
    $smokeOutput = Join-Path $WorkOutDir "chrome-minigame.raw.json"
    $smokeLog = Join-Path $WorkOutDir "minigame-chrome.log"
    $verifiedOut = Join-Path $WorkOutDir "minigame-verified.json"
    $profile = Join-Path $env:TEMP ("godotcsx-010-mg-" + [guid]::NewGuid().ToString("N"))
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
    $verifyArgs += @($smokeOutput, (Join-Path $TargetPackageDir "package-manifest.json"), $TargetBuildManifestPath, $TargetTemplateHashesPath, $TargetWebDir, $TargetPackageDir)
    $cwVerified = & $node @verifyArgs
    if ($LASTEXITCODE -ne 0) { throw "verify-minigame-smoke.cjs ($HostProfile) failed" }
    $cwVerified | Set-Content -LiteralPath $verifiedOut -Encoding utf8
    return (($cwVerified -join "`n") | ConvertFrom-Json)
}

if (Test-Path -LiteralPath $accOut) { Remove-Item -LiteralPath $accOut -Force }
New-Item -ItemType Directory -Force -Path $outRoot, $buildRoot, $cleanProbeDir, $diagDir, $startupRuntimeAbDir, $startupCaptureAbDir, $cwDir, $cw009Dir, $templatesDir | Out-Null

# 1. Build (or strictly READ-ONLY replay existing) slim-2d aot-strip MiniGameHost Web build & Desktop Chrome verification.
$desktopEvidencePath = $null
if ($ExistingRunDir) {
    $buildManifestPath = Join-Path $runDir "build-manifest.json"
    $templateHashesPath = Join-Path $runDir "template-hashes.json"
    $existingVerifiedPath = Join-Path $runDir "verified.json"
    if (-not (Test-Path -LiteralPath $buildManifestPath) -or -not (Test-Path -LiteralPath $existingVerifiedPath)) {
        throw "ExistingRunDir missing build-manifest.json or verified.json: $runDir"
    }
    $bm = Get-Content -LiteralPath $buildManifestPath -Raw | ConvertFrom-Json
    foreach ($entry in $bm.inputHashes) {
        if (-not (Test-Path -LiteralPath $entry.path -PathType Leaf) -or (Get-FileHash -LiteralPath $entry.path -Algorithm SHA256).Hash -ne $entry.sha256) {
            throw "ExistingRunDir build input changed since build: $($entry.path)"
        }
    }
    # Strictly READ-ONLY replay of verify-stage1-004.cjs: write output ONLY into $outRoot, NEVER into $ExistingRunDir!
    $reverified = & $node (Join-Path $PSScriptRoot "verify-stage1-004.cjs") $runDir $bm.projectRoot "TravelRate" "aot-strip" "slim-2d" "true"
    if ($LASTEXITCODE -ne 0) { throw "verify-stage1-004.cjs replay failed for ExistingRunDir: $runDir" }
    $reverified | Set-Content -LiteralPath $desktopReverifiedPath -Encoding utf8
    $desktopEvidencePath = $desktopReverifiedPath
    $webDir = Join-Path $runDir "web"
    $desktopVerified = ($reverified -join "`n") | ConvertFrom-Json
} else {
    $buildArgs = @(
        "-NoProfile", "-File", $stage1004Runner,
        "-EvidenceRoot", $buildRoot,
        "-ModuleProfile", "slim-2d",
        "-MiniGameHost",
        "-Cases", "baseline-aot-strip"
    )
    if ($GodotEditor) { $buildArgs += @("-GodotEditor", $GodotEditor) }
    if ($ResumeBuild) { $buildArgs += "-Resume" }
    & $pwsh @buildArgs
    if ($LASTEXITCODE -ne 0) { throw "STAGE1-010 slim-2d aot-strip build/desktop verification failed." }

    $caseState = Get-Content -LiteralPath (Join-Path $buildRoot "baseline-aot-strip\case-state.json") -Raw | ConvertFrom-Json
    if ($caseState.status -ne "passed") { throw "baseline-aot-strip did not reach passed status: $($caseState.status)" }
    $runDir = $caseState.run
    $webDir = Join-Path $runDir "web"
    $desktopEvidencePath = Join-Path $runDir "verified.json"
    $desktopVerified = Get-Content -LiteralPath $desktopEvidencePath -Raw | ConvertFrom-Json
    $buildManifestPath = Join-Path $runDir "build-manifest.json"
    $templateHashesPath = Join-Path $runDir "template-hashes.json"
}

# 2. Package STAGE1-010 acceptance-package from freshly built web/ artifacts (placeholder touristappid only).
& $node $packagerScript $webDir $pkgDir --aot-strip --build-manifest $buildManifestPath *> (Join-Path $outRoot "repackage.log")
if ($LASTEXITCODE -ne 0) { throw "Failed to package STAGE1-010 acceptance-package; see repackage.log" }

# 3. Preflight acceptance-package & generate all 4 capture templates.
& $node $workflowScript preflight --package-dir $pkgDir --run-dir $runDir --output $preflightPath | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Preflight failed on STAGE1-010 acceptance-package" }
$preflight = Get-Content -LiteralPath $preflightPath -Raw | ConvertFrom-Json

foreach ($target in @("wechat-devtools", "android-device", "ios-high-perf-on", "ios-high-perf-off")) {
    $tplOut = Join-Path $templatesDir "$target-capture-template.json"
    & $node $workflowScript device-template --preflight $preflightPath --target $target --output $tplOut | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Failed to generate capture template for $target" }
}

# 4a. Chrome Dedicated Worker regression against the new STAGE1-010 acceptance-package (strict stage1-010 gates).
$cwVerifiedObj = Invoke-MiniGameWorkerSmoke `
    -TargetPackageDir $pkgDir `
    -TargetWebDir $webDir `
    -TargetBuildManifestPath $buildManifestPath `
    -TargetTemplateHashesPath $templateHashesPath `
    -WorkOutDir $cwDir `
    -HostProfile "stage1-010" `
    -RequireStage1010

# 4b. Legacy STAGE1-009 acceptance-package Chrome Dedicated Worker regression (read-only on 009 archive!).
$acc009Path = Join-Path $repo ".generated-checks\work-orders\stage1\stage1-009\implementation-03\acceptance.json"
$acc009 = Get-Content -LiteralPath $acc009Path -Raw | ConvertFrom-Json
$pkg009 = $acc009.deliveredAcceptancePackage
$pkg009Dir = [IO.Path]::GetFullPath($pkg009.packageDirectory, $repo)
$run009Dir = [IO.Path]::GetFullPath($acc009.sourceWebBaseline.run, $repo)
$web009Dir = Join-Path $run009Dir "web"
$cw009VerifiedObj = Invoke-MiniGameWorkerSmoke `
    -TargetPackageDir $pkg009Dir `
    -TargetWebDir $web009Dir `
    -TargetBuildManifestPath (Join-Path $run009Dir "build-manifest.json") `
    -TargetTemplateHashesPath (Join-Path $run009Dir "template-hashes.json") `
    -WorkOutDir $cw009Dir `
    -HostProfile "legacy-009"

# 5. Clean unmodified acceptance-package DevTools launch probe (scrubs AppID after close).
$launchArgs = @(
    $workflowScript, "launch",
    "--package-dir", $pkgDir,
    "--run-dir", $runDir,
    "--output-dir", $cleanProbeDir,
    "--try-auto",
    "--close-after",
    "--timeout-ms", "45000"
)
if ($DevToolsCli) { $launchArgs += @("--cli-path", $DevToolsCli) }
if ($AppIdConfig) { $launchArgs += @("--appid-config", $AppIdConfig) }
$launchOut = & $node @launchArgs 2>&1
$launchExit = $LASTEXITCODE
(Redact-Text ($launchOut -join "`n") $outerSecrets) | Set-Content -LiteralPath (Join-Path $outRoot "devtools-launch.log") -Encoding utf8
if ($launchExit -ne 0) { throw "WeChat DevTools clean launch probe failed; see devtools-launch.log" }

$staging = Get-Content -LiteralPath (Join-Path $cleanProbeDir "staging.json") -Raw | ConvertFrom-Json
$probe = Get-Content -LiteralPath (Join-Path $cleanProbeDir "devtools-probe.json") -Raw | ConvertFrom-Json

$hasConfiguredAppId = [bool]($AppIdConfig -or $env:GODOTCSX_WECHAT_APP_ID)
$devtoolsRuntimeVerified = $null
$devtoolsCaptureRecord = $null
$eventInjectionVerified = $null
$eventInjectionCapture = $null
$startupRuntimeAbSummary = $null
$startupCaptureAbSummary = $null

# 6. WeChat DevTools diagnostic runs (plain boot + labeled batched+cancel event-injection probe + matched Runtime A/B + separate Capture-Overhead A/B).
if ($hasConfiguredAppId -and $probe.devtools.cliAvailable -and $probe.stages.projectOpened -eq "passed") {
    # 6a. Plain console-mirror capture (default sequential startup, coalesced flush, no event injection)
    $plainArgs = @(
        $diagScript,
        "--package-dir", $pkgDir,
        "--run-dir", $runDir,
        "--output-dir", $diagDir,
        "--flush-mode", "coalesced",
        "--startup-mode", "sequential",
        "--label", "plain-boot-sequential",
        "--timeout-ms", "45000"
    )
    if ($DevToolsCli) { $plainArgs += @("--cli-path", $DevToolsCli) }
    if ($AppIdConfig) { $plainArgs += @("--appid-config", $AppIdConfig) }
    $plainRaw = & $node @plainArgs
    if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools plain diagnostic capture failed" }
    $plainInfo = ($plainRaw -join "`n") | ConvertFrom-Json
    & $node $workflowScript verify-log --preflight $preflightPath --log $plainInfo.outPath --target wechat-devtools --output $devtoolsRuntimeVerifiedPath | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools plain runtime log verification failed" }
    $devtoolsRuntimeVerified = Get-Content -LiteralPath $devtoolsRuntimeVerifiedPath -Raw | ConvertFrom-Json
    $devtoolsCaptureRecord = Get-Content -LiteralPath $plainInfo.outPath -Raw | ConvertFrom-Json

    # 6b. Labeled batched+cancel event-injection touch + 3-cycle hide/show resume probe inside real WeChat DevTools
    $injArgs = @(
        $diagScript,
        "--package-dir", $pkgDir,
        "--run-dir", $runDir,
        "--output-dir", $diagDir,
        "--flush-mode", "coalesced",
        "--startup-mode", "sequential",
        "--interactive-probe",
        "--probe-cycles", "3",
        "--label", "event-injection-batched-cancel-3cycles",
        "--timeout-ms", "60000"
    )
    if ($DevToolsCli) { $injArgs += @("--cli-path", $DevToolsCli) }
    if ($AppIdConfig) { $injArgs += @("--appid-config", $AppIdConfig) }
    $injRaw = & $node @injArgs
    if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools event-injection probe failed" }
    $injInfo = ($injRaw -join "`n") | ConvertFrom-Json
    & $node $workflowScript verify-log --preflight $preflightPath --log $injInfo.outPath --target wechat-devtools --output $devtoolsEventInjectionVerifiedPath | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools event-injection log verification failed" }
    $eventInjectionVerified = Get-Content -LiteralPath $devtoolsEventInjectionVerifiedPath -Raw | ConvertFrom-Json
    $eventInjectionCapture = Get-Content -LiteralPath $injInfo.outPath -Raw | ConvertFrom-Json

    if (-not $SkipStartupAb) {
        # 6c. Matched-capture 3+3 Runtime A/B (sequential vs experimental-parallel, BOTH coalesced + fail-only toast!)
        $runtimeAbFiles = @()
        for ($r = 1; $r -le $StartupAbRounds; $r++) {
            foreach ($pair in @(
                @{ mode = "sequential"; flush = "coalesced"; label = "rt-r$r-sequential" },
                @{ mode = "experimental-parallel"; flush = "coalesced"; label = "rt-r$r-experimental-parallel" }
            )) {
                $abArgs = @(
                    $diagScript,
                    "--package-dir", $pkgDir,
                    "--run-dir", $runDir,
                    "--output-dir", $startupRuntimeAbDir,
                    "--flush-mode", $pair.flush,
                    "--startup-mode", $pair.mode,
                    "--label", $pair.label,
                    "--timeout-ms", "45000"
                )
                if ($DevToolsCli) { $abArgs += @("--cli-path", $DevToolsCli) }
                if ($AppIdConfig) { $abArgs += @("--appid-config", $AppIdConfig) }
                $abRaw = & $node @abArgs
                if ($LASTEXITCODE -ne 0) { throw "Runtime A/B capture failed for $($pair.label)" }
                $abInfo = ($abRaw -join "`n") | ConvertFrom-Json
                $runtimeAbFiles += $abInfo.outPath
                Start-Sleep -Milliseconds 1500
            }
        }
        $rtAbRaw = & $node $startupAbVerifier --kind runtime-ab $preflightPath @runtimeAbFiles
        if ($LASTEXITCODE -ne 0) { throw "Matched Runtime A/B verification failed" }
        $rtAbRaw | Set-Content -LiteralPath $startupRuntimeAbSummaryPath -Encoding utf8
        $startupRuntimeAbSummary = ($rtAbRaw -join "`n") | ConvertFrom-Json

        # 6d. Separate 3+3 Capture-Overhead A/B (urgent-all vs coalesced, BOTH default sequential startup!)
        $captureAbFiles = @()
        for ($r = 1; $r -le $StartupAbRounds; $r++) {
            foreach ($pair in @(
                @{ mode = "sequential"; flush = "urgent-all"; label = "cap-r$r-urgent-all" },
                @{ mode = "sequential"; flush = "coalesced"; label = "cap-r$r-coalesced" }
            )) {
                $abArgs = @(
                    $diagScript,
                    "--package-dir", $pkgDir,
                    "--run-dir", $runDir,
                    "--output-dir", $startupCaptureAbDir,
                    "--flush-mode", $pair.flush,
                    "--startup-mode", $pair.mode,
                    "--label", $pair.label,
                    "--timeout-ms", "45000"
                )
                if ($DevToolsCli) { $abArgs += @("--cli-path", $DevToolsCli) }
                if ($AppIdConfig) { $abArgs += @("--appid-config", $AppIdConfig) }
                $abRaw = & $node @abArgs
                if ($LASTEXITCODE -ne 0) { throw "Capture-Overhead A/B capture failed for $($pair.label)" }
                $abInfo = ($abRaw -join "`n") | ConvertFrom-Json
                $captureAbFiles += $abInfo.outPath
                Start-Sleep -Milliseconds 1500
            }
        }
        $capAbRaw = & $node $startupAbVerifier --kind capture-ab $preflightPath @captureAbFiles
        if ($LASTEXITCODE -ne 0) { throw "Capture-Overhead A/B verification failed" }
        $capAbRaw | Set-Content -LiteralPath $startupCaptureAbSummaryPath -Encoding utf8
        $startupCaptureAbSummary = ($capAbRaw -join "`n") | ConvertFrom-Json
    }
}

# 7. Full automated regressions + read-only review-01 probe verification in isolated clean env.
$testLogPath = Join-Path $outRoot "tests-regression.log"
$probeReplayPath = Join-Path $outRoot "probe-replay.json"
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

    $reviewProbeScript = Join-Path $repo ".generated-checks\work-orders\stage1\stage1-010\review-01\probe.cjs"
    if (Test-Path -LiteralPath $reviewProbeScript) {
        $probeRaw = & $node $reviewProbeScript
        if ($LASTEXITCODE -ne 0) { throw "review-01/probe.cjs execution failed" }
        $probeRaw | Set-Content -LiteralPath $probeReplayPath -Encoding utf8
        $probeParsed = ($probeRaw -join "`n") | ConvertFrom-Json
        $probeMismatches = @($probeParsed.probes | Where-Object { $_.actual -ne $_.expected })
        if ($probeMismatches.Count -gt 0 -or $probeParsed.batched.batch -ne "passed") {
            throw "review-01/probe.cjs failed: mismatches=$($probeMismatches.Count) batched=$($probeParsed.batched.batch)"
        }
    }
} finally {
    if ($null -ne $prevAppIdForTests) { $env:GODOTCSX_WECHAT_APP_ID = $prevAppIdForTests } else { Remove-Item Env:GODOTCSX_WECHAT_APP_ID -ErrorAction SilentlyContinue }
    if ($null -ne $prevTokenForTests) { $env:WECHAT_DEVTOOLS_CLI_TOKEN = $prevTokenForTests } else { Remove-Item Env:WECHAT_DEVTOOLS_CLI_TOKEN -ErrorAction SilentlyContinue }
}
$passMatch = ($testOutput -join "`n") -match 'pass\s+(\d+)'
$unitPassCount = if ($passMatch) { [int]$Matches[1] } else { 0 }

# 8. Assemble strict per-environment acceptance.json (all sizes/memory in MB).
$relPath = { param($p) if ($p) { ([IO.Path]::GetRelativePath($repo, $p)).Replace('\', '/') } else { $null } }

$ideBootPassed = [bool]($devtoolsRuntimeVerified -and $devtoolsRuntimeVerified.status -eq "passed")
$ideInjPassed = [bool]($eventInjectionVerified -and $eventInjectionVerified.status -eq "passed" -and $eventInjectionVerified.touchChain.status -eq "passed" -and $eventInjectionVerified.resumeChain.status -eq "passed")
$androidDevices = @($probe.devices.android.devices)
$iosDevices = @($probe.devices.ios.devices)

$acceptance = [ordered]@{
    workOrder = "STAGE1-010"
    deliveryRound = "implementation-02"
    unitStandard = "MB (1 MB = 1,048,576 bytes)"
    generatedAt = [DateTime]::UtcNow.ToString("o")
    baseCommit = (& git -C $repo rev-parse HEAD).Trim()
    scope = "local-development-and-verification-only (no upload, no external preview, no share, no review submission, no publish)"
    defaultRuntimeStartupMode = "sequential"
    archivedEvidenceUntouched = $true
    comparisonBaseline009 = [ordered]@{
        packageDirectory = $pkg009.packageDirectory.Replace('\', '/')
        packageFingerprint = $pkg009.packageFingerprint
        mainPackageMB = $pkg009.mainPackageMB
        godotSubpackageMB = $pkg009.godotSubpackageMB
        assetsSubpackageMB = $pkg009.assetsSubpackageMB
        totalPackageMB = $pkg009.totalPackageMB
        wasmBrotliMB = $pkg009.wasmBrotliMB
    }
    deliveredAcceptancePackage = [ordered]@{
        packageDirectory = (& $relPath $pkgDir)
        manifestPath = (& $relPath (Join-Path $pkgDir "package-manifest.json"))
        preflightPath = (& $relPath $preflightPath)
        buildRunDirectory = (& $relPath $runDir)
        packageFingerprint = $preflight.packageFingerprint
        variant = $preflight.variant
        moduleProfile = $preflight.moduleProfile
        miniGameHost = $preflight.miniGameHost
        wasmRawMB = $preflight.wasmRawMB
        wasmBrotliMB = $preflight.wasmBrotliMB
        pckRawMB = $preflight.pckRawMB
        mainPackageMB = $preflight.mainPackageMB
        godotSubpackageMB = $preflight.godotSubpackageMB
        assetsSubpackageMB = $preflight.assetsSubpackageMB
        totalPackageMB = $preflight.totalPackageMB
        deltaVs009MainPackageMB = [Math]::Round($preflight.mainPackageMB - $pkg009.mainPackageMB, 3)
        deltaVs009GodotSubpackageMB = [Math]::Round($preflight.godotSubpackageMB - $pkg009.godotSubpackageMB, 3)
        deltaVs009AssetsSubpackageMB = [Math]::Round($preflight.assetsSubpackageMB - $pkg009.assetsSubpackageMB, 3)
        deltaVs009TotalPackageMB = [Math]::Round($preflight.totalPackageMB - $pkg009.totalPackageMB, 3)
        budgetsPassed = $preflight.budgets.allPassed
        hashes = $preflight.hashes
        pckInspection = $preflight.pckInspection
    }
    desktopWebRegression = [ordered]@{
        status = "passed"
        existingRunReadOnly = [bool]$ExistingRunDir
        checks = $desktopVerified.checks
        required = $desktopVerified.required
        fatal = $desktopVerified.fatal
        strict = $desktopVerified.strict
        strictFull = $desktopVerified.strictFull
        peakWasmMemoryMB = $desktopVerified.peakWasmMemoryMB
        peakJsHeapUsedMB = $desktopVerified.peakJsHeapUsedMB
        managedZeroIlTypes = $desktopVerified.ilStrip.managedZeroIlTypes
        evidence = (& $relPath $desktopEvidencePath)
    }
    environmentAccounting = [ordered]@{
        automatedTestsAndRegressions = [ordered]@{
            status = "passed"
            countsAsPlatformEvidence = $false
            unitTestPassCount = $unitPassCount
            regressionScripts = @("stage0/tests/minigame-host-regression.cjs", "stage0/tests/wechat-wasm-scanner-regression.cjs")
            review01ProbeReplay = if (Test-Path -LiteralPath $probeReplayPath) { (& $relPath $probeReplayPath) } else { $null }
            evidence = (& $relPath $testLogPath)
        }
        chromeWorkerRegression = [ordered]@{
            status = if ($cwVerifiedObj -and $cwVerifiedObj.fatalCount -eq 0) { "passed" } else { "failed" }
            countsAsWeChatDevToolsOrDeviceEvidence = $false
            effectiveHostProfile = $cwVerifiedObj.effectiveHostProfile
            inputSource = "chrome-worker-simulation"
            packageFingerprint = $cwVerifiedObj.packageFingerprint
            hostMarkerCount = $cwVerifiedObj.hostMarkerCount
            stage1RequiredMarkerCount = $cwVerifiedObj.stage1RequiredMarkerCount
            fatalCount = $cwVerifiedObj.fatalCount
            audioDriver = $cwVerifiedObj.audioDriver
            audioPlaybackStatus = "not_verified"
            touchSceneChainSimulated = $cwVerifiedObj.touchSceneChainSimulated
            batchedTouchAndCancelSimulated = $cwVerifiedObj.batchedTouchAndCancelSimulated
            resumeLifecycleSimulated = $cwVerifiedObj.resumeLifecycleSimulated
            startupTimelineRecorded = [bool]$cwVerifiedObj.startupTimeline
            peakWasmMemoryMB = $cwVerifiedObj.peakWasmMemoryMB
            peakJsHeapUsedMB = $cwVerifiedObj.peakJsHeapUsedMB
            evidence = (& $relPath $chromeWorkerVerifiedPath)
        }
        chromeWorkerLegacy009Regression = [ordered]@{
            status = if ($cw009VerifiedObj -and $cw009VerifiedObj.fatalCount -eq 0) { "passed" } else { "failed" }
            countsAsWeChatDevToolsOrDeviceEvidence = $false
            effectiveHostProfile = $cw009VerifiedObj.effectiveHostProfile
            sourcePackageDirectory = $pkg009.packageDirectory.Replace('\', '/')
            packageFingerprint = $cw009VerifiedObj.packageFingerprint
            hostMarkerCount = $cw009VerifiedObj.hostMarkerCount
            stage1RequiredMarkerCount = $cw009VerifiedObj.stage1RequiredMarkerCount
            fatalCount = $cw009VerifiedObj.fatalCount
            peakWasmMemoryMB = $cw009VerifiedObj.peakWasmMemoryMB
            peakJsHeapUsedMB = $cw009VerifiedObj.peakJsHeapUsedMB
            evidence = (& $relPath $chromeWorker009VerifiedPath)
        }
        wechatDevToolsCleanOpen = [ordered]@{
            status = $probe.stages.projectOpened
            toolInstalled = $probe.devtools.installed
            devtoolsVersion = $probe.devtools.version
            servicePort = $probe.devtools.servicePort
            loggedIn = $probe.devtools.loggedIn
            compileType = $staging.compileType
            libVersion = $staging.libVersion
            appIdSource = $probe.appIdStatus.appIdSource
            postCloseAppIdScrubbed = [bool]$probe.packageIdentity.postCloseAppIdScrubbed
            sourceUntouched = [bool]$probe.packageIdentity.postOpenAudit.sourceUntouched
            budgetsPassedAfterOpen = [bool]$probe.packageIdentity.postOpenAudit.budgets.allPassed
            evidence = (& $relPath (Join-Path $cleanProbeDir "devtools-probe.json"))
        }
        wechatDevToolsDiagnosticBoot = [ordered]@{
            status = if ($ideBootPassed) { "passed" } else { "blocked" }
            completionStatus = if ($devtoolsCaptureRecord) { $devtoolsCaptureRecord.completionStatus } else { $null }
            devtoolsVersion = if ($ideBootPassed) { $devtoolsRuntimeVerified.devtoolsVersion } else { $probe.devtools.version }
            baseLibVersion = if ($ideBootPassed) { $devtoolsRuntimeVerified.baseLibVersion } else { $null }
            diagnosticDiskVerified = if ($ideBootPassed) { [bool]$devtoolsRuntimeVerified.diagnosticDiskVerified } else { $false }
            audioDriver = if ($ideBootPassed) { $devtoolsRuntimeVerified.audioDriver } else { $null }
            audioPlaybackStatus = "not_verified"
            fatalCount = if ($ideBootPassed) { $devtoolsRuntimeVerified.fatalCount } else { $null }
            memoryBaselineMB = if ($ideBootPassed) { $devtoolsRuntimeVerified.memoryBaselineMB } else { $null }
            memoryPeriodicSampleCount = if ($ideBootPassed) { $devtoolsRuntimeVerified.memoryPeriodicSampleCount } else { 0 }
            periodicMemorySamplingObserved = if ($ideBootPassed) { [bool]$devtoolsRuntimeVerified.periodicMemorySamplingObserved } else { $false }
            peakWasmMemoryMB = if ($ideBootPassed) { $devtoolsRuntimeVerified.peakWasmMemoryMB } else { $null }
            startupTimeline = if ($ideBootPassed) { $devtoolsRuntimeVerified.startupTimeline } else { $null }
            captureOverhead = if ($devtoolsCaptureRecord) { $devtoolsCaptureRecord.captureOverhead } else { $null }
            evidence = if ($ideBootPassed) { (& $relPath $devtoolsRuntimeVerifiedPath) } else { $null }
            rawCapture = if ($devtoolsCaptureRecord) { (& $relPath (Join-Path $diagDir ($devtoolsCaptureRecord.runId + "-capture.redacted.json"))) } else { $null }
        }
        wechatDevToolsEventInjectionProbe = [ordered]@{
            status = if ($ideInjPassed) { "passed" } else { "blocked" }
            completionStatus = if ($eventInjectionCapture) { $eventInjectionCapture.completionStatus } else { $null }
            inputSource = "event-injection"
            countsAsManualTouch = $false
            countsAsManualLifecycle = $false
            devtoolsVersion = if ($ideInjPassed) { $eventInjectionVerified.devtoolsVersion } else { $probe.devtools.version }
            baseLibVersion = if ($ideInjPassed) { $eventInjectionVerified.baseLibVersion } else { $null }
            diagnosticDiskVerified = if ($ideInjPassed) { [bool]$eventInjectionVerified.diagnosticDiskVerified } else { $false }
            audioDriver = if ($ideInjPassed) { $eventInjectionVerified.audioDriver } else { $null }
            audioPlaybackStatus = "not_verified"
            fatalCount = if ($ideInjPassed) { $eventInjectionVerified.fatalCount } else { $null }
            memoryBaselineMB = if ($ideInjPassed) { $eventInjectionVerified.memoryBaselineMB } else { $null }
            memoryPeriodicSampleCount = if ($ideInjPassed) { $eventInjectionVerified.memoryPeriodicSampleCount } else { 0 }
            periodicMemorySamplingObserved = if ($ideInjPassed) { [bool]$eventInjectionVerified.periodicMemorySamplingObserved } else { $false }
            peakWasmMemoryMB = if ($ideInjPassed) { $eventInjectionVerified.peakWasmMemoryMB } else { $null }
            touchChain = if ($ideInjPassed) { $eventInjectionVerified.touchChain } else { $null }
            resumeChain = if ($ideInjPassed) { $eventInjectionVerified.resumeChain } else { $null }
            evidence = if ($ideInjPassed) { (& $relPath $devtoolsEventInjectionVerifiedPath) } else { $null }
            rawCapture = if ($eventInjectionCapture) { (& $relPath (Join-Path $diagDir ($eventInjectionCapture.runId + "-capture.redacted.json"))) } else { $null }
        }
        wechatDevToolsManualTouchAndResume = [ordered]@{
            status = "blocked"
            touchStatus = "not_run"
            backgroundResumeStatus = "not_run"
            blockingReasons = @(
                "Headless/CLI agent session cannot physically perform manual mouse/touch clicks or simulator Home/Resume UI clicks without human interaction; event-injection proof is accounted separately and NEVER counted as manual-touch."
            )
            captureTemplate = (& $relPath (Join-Path $templatesDir "wechat-devtools-capture-template.json"))
        }
        startupRuntimeAb = if ($startupRuntimeAbSummary) {
            [ordered]@{
                experimentStatus = $startupRuntimeAbSummary.experimentStatus
                gainEstablished = $startupRuntimeAbSummary.gainEstablished
                verdict = $startupRuntimeAbSummary.verdict
                controlArm = $startupRuntimeAbSummary.controlArm
                candidateArm = $startupRuntimeAbSummary.candidateArm
                matchedFlushMode = $startupRuntimeAbSummary.matchedFlushMode
                matchedToastOnEveryLog = $startupRuntimeAbSummary.matchedToastOnEveryLog
                roundsPerMode = $startupRuntimeAbSummary.roundsPerMode
                totalRounds = $startupRuntimeAbSummary.totalRounds
                devtoolsVersion = $startupRuntimeAbSummary.devtoolsVersion
                baseLibVersion = $startupRuntimeAbSummary.baseLibVersion
                pairDeltas = $startupRuntimeAbSummary.pairDeltas
                rangeOverlap = $startupRuntimeAbSummary.rangeOverlap
                allRounds = $startupRuntimeAbSummary.allRounds
                warmRoundsOnly = $startupRuntimeAbSummary.warmRoundsOnly
                evidence = (& $relPath $startupRuntimeAbSummaryPath)
            }
        } else {
            [ordered]@{ experimentStatus = if ($SkipStartupAb) { "not_run" } else { "blocked" }; gainEstablished = $false; evidence = $null }
        }
        startupCaptureOverheadAb = if ($startupCaptureAbSummary) {
            [ordered]@{
                experimentStatus = $startupCaptureAbSummary.experimentStatus
                gainEstablished = $startupCaptureAbSummary.gainEstablished
                verdict = $startupCaptureAbSummary.verdict
                controlArm = $startupCaptureAbSummary.controlArm
                candidateArm = $startupCaptureAbSummary.candidateArm
                matchedStartupMode = $startupCaptureAbSummary.matchedStartupMode
                roundsPerMode = $startupCaptureAbSummary.roundsPerMode
                totalRounds = $startupCaptureAbSummary.totalRounds
                devtoolsVersion = $startupCaptureAbSummary.devtoolsVersion
                baseLibVersion = $startupCaptureAbSummary.baseLibVersion
                pairDeltas = $startupCaptureAbSummary.pairDeltas
                rangeOverlap = $startupCaptureAbSummary.rangeOverlap
                allRounds = $startupCaptureAbSummary.allRounds
                warmRoundsOnly = $startupCaptureAbSummary.warmRoundsOnly
                evidence = (& $relPath $startupCaptureAbSummaryPath)
            }
        } else {
            [ordered]@{ experimentStatus = if ($SkipStartupAb) { "not_run" } else { "blocked" }; gainEstablished = $false; evidence = $null }
        }
        audioCapability = [ordered]@{
            driver = if ($ideBootPassed) { $devtoolsRuntimeVerified.audioDriver } else { $cwVerifiedObj.audioDriver }
            driverStatus = "observed"
            playbackStatus = "blocked"
            playbackNote = "Dummy audio driver is active when platform lacks AudioWorkletNode; Dummy driver NEVER proves real audio playback."
        }
        androidDevice = [ordered]@{
            status = if ($androidDevices.Count -eq 0) { "blocked" } else { "not_run" }
            toolAvailable = $probe.devices.android.toolAvailable
            connectedCount = $androidDevices.Count
            blockingReasons = @("No physical Android device attached (adb devices returned $($androidDevices.Count) devices).")
            captureTemplate = (& $relPath (Join-Path $templatesDir "android-device-capture-template.json"))
        }
        iosHighPerfOn = [ordered]@{
            status = if ($iosDevices.Count -eq 0) { "blocked" } else { "not_run" }
            iosHighPerformanceMode = $true
            toolAvailable = $probe.devices.ios.toolAvailable
            connectedCount = $iosDevices.Count
            blockingReasons = @("No physical iOS device or iOS bridge tool attached on this Windows host.")
            captureTemplate = (& $relPath (Join-Path $templatesDir "ios-high-perf-on-capture-template.json"))
        }
        iosHighPerfOff = [ordered]@{
            status = if ($iosDevices.Count -eq 0) { "blocked" } else { "not_run" }
            iosHighPerformanceMode = $false
            toolAvailable = $probe.devices.ios.toolAvailable
            connectedCount = $iosDevices.Count
            blockingReasons = @("No physical iOS device or iOS bridge tool attached on this Windows host.")
            captureTemplate = (& $relPath (Join-Path $templatesDir "ios-high-perf-off-capture-template.json"))
        }
    }
}

$acceptance | ConvertTo-Json -Depth 14 | Set-Content -LiteralPath $accOut -Encoding utf8
Write-Output "STAGE1_010_RUN=COMPLETE acceptance=$accOut"
