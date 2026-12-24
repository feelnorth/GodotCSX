[CmdletBinding()]
param(
    [string]$OutputDir = ".generated-checks/work-orders/stage1/stage1-011/implementation-03",
    [string]$GodotEditor = $env:GODOT_EDITOR,
    [string]$DevToolsCli = "D:\soft\微信开发工具\微信web开发者工具\cli.bat",
    [string]$AppIdConfig = "",
    [string]$AudioFile = "",
    [string]$ExistingRunDir = "",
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

function Get-Stage1011ProtectedDirs([string]$CanonRepo) {
    $stage1Root = Join-Path $CanonRepo ".generated-checks\work-orders\stage1"
    $protectedDirs = [System.Collections.Generic.List[string]]::new()
    foreach ($archived in @("stage1-007", "stage1-008", "stage1-009", "stage1-010")) {
        $protectedDirs.Add((Join-Path $stage1Root $archived))
    }
    $s011Root = Join-Path $stage1Root "stage1-011"
    if (Test-Path -LiteralPath $s011Root -PathType Container) {
        foreach ($d in (Get-ChildItem -LiteralPath $s011Root -Directory -ErrorAction SilentlyContinue)) {
            if ($d.Name -match '^(?:review|recheck|verification|release)-' -or $d.Name -match '^implementation-0[123]$') {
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

function Assert-SafeStage1011OutputDir([string]$CandidateOutRoot, [string]$RepoRoot, [string[]]$ProtectedSnapshot) {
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
            if (-not $parsedAcc -or $parsedAcc.workOrder -ne "STAGE1-011") {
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
            "capability-probe",
            "desktop-web-reverified.json",
            "devtools-acceptance-probe",
            "diagnostic-runs",
            "imported-evidence",
            "chrome-worker-regression",
            "chrome-worker-010-legacy",
            "chrome-worker-009-legacy",
            "templates",
            "devtools-runtime-verified.json",
            "devtools-audio-event-injection-verified.json",
            "evidence-summary.json",
            "probe-replay.json",
            "devtools-launch.log",
            "repackage.log",
            "tests-regression.log",
            "REPORT.md",
            "DEVICE-CAPTURE-CHECKLIST.md",
            "run.log"
        )
        foreach ($entry in (Get-ChildItem -LiteralPath $canonOut -Force -ErrorAction SilentlyContinue)) {
            if ($allowedRootEntries -notcontains $entry.Name) {
                throw "Refusing OutputDir containing unrecognized non-STAGE1-011 entry '$($entry.Name)': $canonOut"
            }
        }
    }
}

# P2 #4: Snapshot protected directories ONCE at run start (before creating $outRoot),
# so a newly created output directory (such as rerun-01) is never falsely intercepted mid-run!
$protectedSnapshotAtStart = Get-Stage1011ProtectedDirs -CanonRepo (Get-CanonicalPath $repo)

$outRoot = [IO.Path]::GetFullPath($OutputDir, $repo)
if (-not $PSBoundParameters.ContainsKey('OutputDir') -and (Test-Path -LiteralPath (Join-Path $outRoot 'acceptance.json'))) {
    $outRoot = Get-NextRerunDir -WorkOrderDir (Split-Path -Parent $outRoot)
    Write-Output "Preserving previous delivery. OutputDir=$outRoot"
}
if ($ExistingRunDir) {
    $runDir = [IO.Path]::GetFullPath($ExistingRunDir, $repo)
    if ((Test-PathWithinOrEqual $runDir $outRoot) -or
        ((Test-PathWithinOrEqual $outRoot $runDir) -and
         -not (Test-PathWithinOrEqual (Join-Path $outRoot 'build') $runDir))) {
        throw "Refusing OutputDir overlapping read-only ExistingRunDir: $runDir"
    }
}
Assert-SafeStage1011OutputDir -CandidateOutRoot $outRoot -RepoRoot $repo -ProtectedSnapshot $protectedSnapshotAtStart
$env:GODOTCSX_ACTIVE_WORK_ORDER = "stage1-011"
$env:GODOTCSX_PROTECTED_DIRS_SNAPSHOT = (ConvertTo-Json -InputObject @($protectedSnapshotAtStart) -Compress)

$buildRoot = Join-Path $outRoot "build"
$pkgDir = Join-Path $outRoot "acceptance-package"
$cleanProbeDir = Join-Path $outRoot "devtools-acceptance-probe"
$diagDir = Join-Path $outRoot "diagnostic-runs"
$importDir = Join-Path $outRoot "imported-evidence"
$cwDir = Join-Path $outRoot "chrome-worker-regression"
$cw010Dir = Join-Path $outRoot "chrome-worker-010-legacy"
$cw009Dir = Join-Path $outRoot "chrome-worker-009-legacy"
$templatesDir = Join-Path $outRoot "templates"

$stage1004Runner = Join-Path $PSScriptRoot "run-stage1-004.ps1"
$packagerScript = Join-Path $repo "stage0\minigame\build-wechat-minigame.cjs"
$workflowScript = Join-Path $repo "stage0\minigame\wechat-devtools-workflow.cjs"
$importerScript = Join-Path $repo "stage0\minigame\import-wechat-evidence.cjs"
$diagScript = Join-Path $repo "stage0\minigame\capture-devtools-diagnostic.cjs"
$miniGameChromeRunner = Join-Path $repo "stage0\minigame\run-minigame-chrome-checks.mjs"
$miniGameVerifier = Join-Path $PSScriptRoot "verify-minigame-smoke.cjs"

$preflightPath = Join-Path $outRoot "acceptance-preflight.json"
$desktopReverifiedPath = Join-Path $outRoot "desktop-web-reverified.json"
$chromeWorkerVerifiedPath = Join-Path $cwDir "minigame-verified.json"
$chromeWorker010VerifiedPath = Join-Path $cw010Dir "minigame-verified.json"
$chromeWorker009VerifiedPath = Join-Path $cw009Dir "minigame-verified.json"
$devtoolsRuntimeVerifiedPath = Join-Path $outRoot "devtools-runtime-verified.json"
$devtoolsAudioInjVerifiedPath = Join-Path $outRoot "devtools-audio-event-injection-verified.json"
$evidenceSummaryPath = Join-Path $outRoot "evidence-summary.json"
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
        [switch]$RequireStage1010,
        [switch]$RequireStage1011
    )
    $smokeOutput = Join-Path $WorkOutDir "chrome-minigame.raw.json"
    $smokeLog = Join-Path $WorkOutDir "minigame-chrome.log"
    $verifiedOut = Join-Path $WorkOutDir "minigame-verified.json"
    $profile = Join-Path $env:TEMP ("godotcsx-011-mg-" + [guid]::NewGuid().ToString("N"))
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
New-Item -ItemType Directory -Force -Path $outRoot, $buildRoot, $cleanProbeDir, $diagDir, $importDir, $cwDir, $cw010Dir, $cw009Dir, $templatesDir | Out-Null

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
    if ($LASTEXITCODE -ne 0) { throw "STAGE1-011 slim-2d aot-strip build/desktop verification failed." }

    $caseState = Get-Content -LiteralPath (Join-Path $buildRoot "baseline-aot-strip\case-state.json") -Raw | ConvertFrom-Json
    if ($caseState.status -ne "passed") { throw "baseline-aot-strip did not reach passed status: $($caseState.status)" }
    $runDir = $caseState.run
    $webDir = Join-Path $runDir "web"
    $desktopEvidencePath = Join-Path $runDir "verified.json"
    $desktopVerified = Get-Content -LiteralPath $desktopEvidencePath -Raw | ConvertFrom-Json
    $buildManifestPath = Join-Path $runDir "build-manifest.json"
    $templateHashesPath = Join-Path $runDir "template-hashes.json"
}

# 2. Package STAGE1-011 acceptance-package (bundles self-authored WAV cue or explicit -AudioFile; placeholder touristappid only).
$pkgArgs = @($packagerScript, $webDir, $pkgDir, "--aot-strip", "--build-manifest", $buildManifestPath)
if ($AudioFile) { $pkgArgs += @("--audio-file", $AudioFile) }
& $node @pkgArgs *> (Join-Path $outRoot "repackage.log")
if ($LASTEXITCODE -ne 0) { throw "Failed to package STAGE1-011 acceptance-package; see repackage.log" }

# 3. Preflight acceptance-package & generate all 4 capture templates.
& $node $workflowScript preflight --package-dir $pkgDir --run-dir $runDir --output $preflightPath | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Preflight failed on STAGE1-011 acceptance-package" }
$preflight = Get-Content -LiteralPath $preflightPath -Raw | ConvertFrom-Json

foreach ($target in @("wechat-devtools", "android-device", "ios-high-perf-on", "ios-high-perf-off")) {
    $tplOut = Join-Path $templatesDir "$target-capture-template.json"
    & $node $workflowScript device-template --preflight $preflightPath --target $target --output $tplOut | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Failed to generate capture template for $target" }
}

# 4a. Chrome Dedicated Worker regression against the new STAGE1-011 acceptance-package (strict stage1-011 gates).
$cwVerifiedObj = Invoke-MiniGameWorkerSmoke `
    -TargetPackageDir $pkgDir `
    -TargetWebDir $webDir `
    -TargetBuildManifestPath $buildManifestPath `
    -TargetTemplateHashesPath $templateHashesPath `
    -WorkOutDir $cwDir `
    -HostProfile "stage1-011" `
    -RequireStage1011

# 4b. Archived STAGE1-010 acceptance-package Chrome Dedicated Worker regression (100% read-only on 010 archive!).
$acc010Path = Join-Path $repo ".generated-checks\work-orders\stage1\stage1-010\implementation-02\acceptance.json"
$acc010 = Get-Content -LiteralPath $acc010Path -Raw | ConvertFrom-Json
$pkg010 = $acc010.deliveredAcceptancePackage
$pkg010Dir = [IO.Path]::GetFullPath($pkg010.packageDirectory, $repo)
$run010Dir = [IO.Path]::GetFullPath($pkg010.buildRunDirectory, $repo)
$web010Dir = Join-Path $run010Dir "web"
$cw010VerifiedObj = Invoke-MiniGameWorkerSmoke `
    -TargetPackageDir $pkg010Dir `
    -TargetWebDir $web010Dir `
    -TargetBuildManifestPath (Join-Path $run010Dir "build-manifest.json") `
    -TargetTemplateHashesPath (Join-Path $run010Dir "template-hashes.json") `
    -WorkOutDir $cw010Dir `
    -HostProfile "stage1-010" `
    -RequireStage1010

# 4c. Archived STAGE1-009 acceptance-package Chrome Dedicated Worker regression (100% read-only on 009 archive!).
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
$audioInjVerified = $null
$audioInjCapture = $null
$evidenceSummaryObj = $null

# 6. Real WeChat DevTools diagnostic runs (plain sequential boot + full audio/touch/3-cycle resume event-injection probe, wrapperVersion=5) + zero-edit import & summary!
if ($hasConfiguredAppId -and $probe.devtools.cliAvailable -and $probe.stages.projectOpened -eq "passed") {
    # 6a. Plain sequential boot capture (wrapperVersion=5, coalesced flush, no event injection)
    $plainArgs = @(
        $diagScript,
        "--package-dir", $pkgDir,
        "--run-dir", $runDir,
        "--output-dir", $diagDir,
        "--wrapper-version", "5",
        "--flush-mode", "coalesced",
        "--startup-mode", "sequential",
        "--label", "stage1-011-r2-plain-boot-sequential",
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

    $plainImportedPath = Join-Path $importDir "devtools-plain-boot.imported.json"
    & $node $importerScript import --preflight $preflightPath --raw $plainInfo.outPath --target wechat-devtools --output $plainImportedPath | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Zero-edit evidence import failed for plain boot capture" }

    # 6b. Labeled touch + 3-cycle resume + full C# -> wx.createInnerAudioContext lifecycle event-injection probe (wrapperVersion=5 isolates first-trigger wait before retrigger!)
    $injArgs = @(
        $diagScript,
        "--package-dir", $pkgDir,
        "--run-dir", $runDir,
        "--output-dir", $diagDir,
        "--wrapper-version", "5",
        "--flush-mode", "coalesced",
        "--startup-mode", "sequential",
        "--interactive-probe",
        "--audio-probe",
        "--probe-cycles", "3",
        "--label", "stage1-011-r2-audio-touch-resume-probe",
        "--timeout-ms", "65000"
    )
    if ($DevToolsCli) { $injArgs += @("--cli-path", $DevToolsCli) }
    if ($AppIdConfig) { $injArgs += @("--appid-config", $AppIdConfig) }
    $injRaw = & $node @injArgs
    if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools audio+touch+resume probe failed" }
    $injInfo = ($injRaw -join "`n") | ConvertFrom-Json
    & $node $workflowScript verify-log --preflight $preflightPath --log $injInfo.outPath --target wechat-devtools --output $devtoolsAudioInjVerifiedPath | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools audio+touch+resume log verification failed" }
    $audioInjVerified = Get-Content -LiteralPath $devtoolsAudioInjVerifiedPath -Raw | ConvertFrom-Json
    $audioInjCapture = Get-Content -LiteralPath $injInfo.outPath -Raw | ConvertFrom-Json

    $injImportedPath = Join-Path $importDir "devtools-audio-event-injection.imported.json"
    & $node $importerScript import --preflight $preflightPath --raw $injInfo.outPath --target wechat-devtools --output $injImportedPath | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Zero-edit evidence import failed for audio+touch+resume probe" }

    # 6c. Multi-environment evidence summary over all currently imported sessions.
    & $node $importerScript summarize --preflight $preflightPath --inputs $plainImportedPath $injImportedPath --output $evidenceSummaryPath | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Evidence summary generation failed" }
    $evidenceSummaryObj = Get-Content -LiteralPath $evidenceSummaryPath -Raw | ConvertFrom-Json
}

# 7. Full automated regressions + read-only 010 review-01 probe verification in isolated clean env.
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

# 8. Assemble strict per-environment & per-capability acceptance.json (all sizes/deltas/memory in MB).
$relPath = { param($p) if ($p) { ([IO.Path]::GetRelativePath($repo, $p)).Replace('\', '/') } else { $null } }

$ideBootPassed = [bool]($devtoolsRuntimeVerified -and $devtoolsRuntimeVerified.status -eq "passed")
$ideInjPassed = [bool]($audioInjVerified -and $audioInjVerified.status -eq "passed" -and $audioInjVerified.touchChain.status -eq "passed" -and $audioInjVerified.resumeChain.status -eq "passed" -and $audioInjVerified.hostAudioChain.status -eq "passed" -and $audioInjVerified.wechatHostAudioProgressStatus -eq "passed")
$androidDevices = @($probe.devices.android.devices)
$iosDevices = @($probe.devices.ios.devices)
$capProbePath = Join-Path $outRoot "capability-probe\audio-capabilities-probe.redacted.json"

$acceptance = [ordered]@{
    workOrder = "STAGE1-011"
    deliveryRound = "implementation-03"
    unitStandard = "MB (1 MB = 1,048,576 bytes)"
    generatedAt = [DateTime]::UtcNow.ToString("o")
    baseCommit = (& git -C $repo rev-parse HEAD).Trim()
    scope = "local-development-and-verification-only (no upload, no external preview, no share, no review submission, no publish)"
    defaultRuntimeStartupMode = "sequential"
    archivedEvidenceUntouched = $true
    comparisonBaseline010 = [ordered]@{
        packageDirectory = $pkg010.packageDirectory.Replace('\', '/')
        packageFingerprint = $pkg010.packageFingerprint
        mainPackageMB = $pkg010.mainPackageMB
        godotSubpackageMB = $pkg010.godotSubpackageMB
        assetsSubpackageMB = $pkg010.assetsSubpackageMB
        totalPackageMB = $pkg010.totalPackageMB
        wasmBrotliMB = $pkg010.wasmBrotliMB
        peakWasmMemoryMB = $acc010.environmentAccounting.wechatDevToolsDiagnosticBoot.peakWasmMemoryMB
        firstFrameMs = $acc010.environmentAccounting.wechatDevToolsDiagnosticBoot.startupTimeline.milestonesMs.firstFrameMs
        queueFreeMs = $acc010.environmentAccounting.wechatDevToolsDiagnosticBoot.startupTimeline.milestonesMs.queueFreeMs
    }
    deliveredAcceptancePackage = [ordered]@{
        packageDirectory = (& $relPath $pkgDir)
        manifestPath = (& $relPath (Join-Path $pkgDir "package-manifest.json"))
        preflightPath = (& $relPath $preflightPath)
        buildRunDirectory = (& $relPath $runDir)
        packageFingerprint = $preflight.packageFingerprint
        runtimePayloadFingerprint = $preflight.runtimePayloadFingerprint
        packageIdentityEmbedded = [bool]$preflight.packageIdentityEmbedded
        variant = $preflight.variant
        moduleProfile = $preflight.moduleProfile
        miniGameHost = $preflight.miniGameHost
        audioAsset = $preflight.audioAsset
        wasmRawMB = $preflight.wasmRawMB
        wasmBrotliMB = $preflight.wasmBrotliMB
        pckRawMB = $preflight.pckRawMB
        mainPackageMB = $preflight.mainPackageMB
        godotSubpackageMB = $preflight.godotSubpackageMB
        assetsSubpackageMB = $preflight.assetsSubpackageMB
        totalPackageMB = $preflight.totalPackageMB
        godotBudgetRemainingMB = [Math]::Round(5.0 - $preflight.godotSubpackageMB, 3)
        deltaVs010MainPackageMB = [Math]::Round($preflight.mainPackageMB - $pkg010.mainPackageMB, 3)
        deltaVs010GodotSubpackageMB = [Math]::Round($preflight.godotSubpackageMB - $pkg010.godotSubpackageMB, 3)
        deltaVs010AssetsSubpackageMB = [Math]::Round($preflight.assetsSubpackageMB - $pkg010.assetsSubpackageMB, 3)
        deltaVs010TotalPackageMB = [Math]::Round($preflight.totalPackageMB - $pkg010.totalPackageMB, 3)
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
    audioArchitectureVerdicts = [ordered]@{
        capabilityProbeEvidence = if (Test-Path -LiteralPath $capProbePath) { (& $relPath $capProbePath) } else { $null }
        godotAudioDriver = if ($ideBootPassed) { $devtoolsRuntimeVerified.audioDriver } else { $cwVerifiedObj.audioDriver }
        godotMixerAudioStatus = "unavailable_dummy_driver"
        godotMixerReason = "WeChat MiniGame lacks AudioWorkletNode (verified in DevTools baseLib 3.18.1 before runtime.js adaptation); Godot 4.6.2 upstream library_godot_audio.js unconditionally uses AudioWorkletNode, so runtime.js hides partial AudioContext and Godot selects Dummy driver safely without patching engine sources."
        wechatHostAudioBackend = "wx.createInnerAudioContext"
        wechatHostAudioApiCallStatus = if ($ideInjPassed) { $audioInjVerified.wechatHostAudioApiCallStatus } else { "blocked" }
        wechatHostAudioCallbackStatus = if ($ideInjPassed) { $audioInjVerified.wechatHostAudioCallbackStatus } else { "blocked" }
        wechatHostAudioProgressStatus = if ($ideInjPassed) { $audioInjVerified.wechatHostAudioProgressStatus } else { "blocked" }
        wechatHostAudioApiStatus = if ($ideInjPassed) { $audioInjVerified.wechatHostAudioApiStatus } else { "blocked" }
        firstTriggerTimingStatus = if ($ideInjPassed) { $audioInjVerified.firstTriggerTimingStatus } else { "not_measured" }
        firstTriggerApiLatencyMs = if ($ideInjPassed) { $audioInjVerified.firstTriggerApiLatencyMs } else { $null }
        retriggerApiLatencyMs = if ($ideInjPassed) { $audioInjVerified.retriggerApiLatencyMs } else { $null }
        audibleHumanConfirmationStatus = "blocked"
        audibleConfirmationReason = "Automated/event-injection/Worker callbacks (onCanplay/onPlay/onTimeUpdate) NEVER prove human-audible speaker output; real manual or physical device listening confirmation is required."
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
        chromeWorkerStage1011Regression = [ordered]@{
            status = if ($cwVerifiedObj -and $cwVerifiedObj.fatalCount -eq 0) { "passed" } else { "failed" }
            countsAsWeChatDevToolsOrDeviceEvidence = $false
            effectiveHostProfile = $cwVerifiedObj.effectiveHostProfile
            inputSource = "chrome-worker-simulation"
            packageFingerprint = $cwVerifiedObj.packageFingerprint
            hostMarkerCount = $cwVerifiedObj.hostMarkerCount
            stage1RequiredMarkerCount = $cwVerifiedObj.stage1RequiredMarkerCount
            fatalCount = $cwVerifiedObj.fatalCount
            audioDriver = $cwVerifiedObj.audioDriver
            godotMixerAudioStatus = "unavailable_dummy_driver"
            hostAudioLifecycleSimulated = $cwVerifiedObj.hostAudioLifecycleSimulated
            audibleHumanConfirmationStatus = "not_applicable_worker_simulation"
            hostAudioChain = $cwVerifiedObj.hostAudioChain
            peakWasmMemoryMB = $cwVerifiedObj.peakWasmMemoryMB
            peakJsHeapUsedMB = $cwVerifiedObj.peakJsHeapUsedMB
            evidence = (& $relPath $chromeWorkerVerifiedPath)
        }
        chromeWorkerLegacy010Regression = [ordered]@{
            status = if ($cw010VerifiedObj -and $cw010VerifiedObj.fatalCount -eq 0) { "passed" } else { "failed" }
            countsAsWeChatDevToolsOrDeviceEvidence = $false
            effectiveHostProfile = $cw010VerifiedObj.effectiveHostProfile
            sourcePackageDirectory = $pkg010.packageDirectory.Replace('\', '/')
            packageFingerprint = $cw010VerifiedObj.packageFingerprint
            hostMarkerCount = $cw010VerifiedObj.hostMarkerCount
            stage1RequiredMarkerCount = $cw010VerifiedObj.stage1RequiredMarkerCount
            fatalCount = $cw010VerifiedObj.fatalCount
            peakWasmMemoryMB = $cw010VerifiedObj.peakWasmMemoryMB
            peakJsHeapUsedMB = $cw010VerifiedObj.peakJsHeapUsedMB
            evidence = (& $relPath $chromeWorker010VerifiedPath)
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
            bootStatus = if ($ideBootPassed) { $devtoolsRuntimeVerified.bootStatus } else { "blocked" }
            touchStatus = "not_run"
            resumeStatus = "not_run"
            godotMixerAudioStatus = if ($ideBootPassed) { $devtoolsRuntimeVerified.godotMixerAudioStatus } else { "blocked" }
            wechatHostAudioApiStatus = if ($ideBootPassed) { $devtoolsRuntimeVerified.wechatHostAudioApiStatus } else { "blocked" }
            audibleHumanConfirmationStatus = "blocked"
            completionStatus = if ($devtoolsCaptureRecord) { $devtoolsCaptureRecord.completionStatus } else { $null }
            devtoolsVersion = if ($ideBootPassed) { $devtoolsRuntimeVerified.devtoolsVersion } else { $probe.devtools.version }
            baseLibVersion = if ($ideBootPassed) { $devtoolsRuntimeVerified.baseLibVersion } else { $null }
            diagnosticDiskVerified = if ($ideBootPassed) { [bool]$devtoolsRuntimeVerified.diagnosticDiskVerified } else { $false }
            audioDriver = if ($ideBootPassed) { $devtoolsRuntimeVerified.audioDriver } else { $null }
            audioCapabilities = if ($ideBootPassed) { $devtoolsRuntimeVerified.audioCapabilities } else { $null }
            fatalCount = if ($ideBootPassed) { $devtoolsRuntimeVerified.fatalCount } else { $null }
            memoryBaselineMB = if ($ideBootPassed) { $devtoolsRuntimeVerified.memoryBaselineMB } else { $null }
            memoryPeriodicSampleCount = if ($ideBootPassed) { $devtoolsRuntimeVerified.memoryPeriodicSampleCount } else { 0 }
            memoryPeriodicPeakMB = if ($ideBootPassed) { $devtoolsRuntimeVerified.memoryPeriodicPeakMB } else { $null }
            periodicMemorySamplingObserved = if ($ideBootPassed) { [bool]$devtoolsRuntimeVerified.periodicMemorySamplingObserved } else { $false }
            peakWasmMemoryMB = if ($ideBootPassed) { $devtoolsRuntimeVerified.peakWasmMemoryMB } else { $null }
            startupTimeline = if ($ideBootPassed) { $devtoolsRuntimeVerified.startupTimeline } else { $null }
            captureOverhead = if ($devtoolsCaptureRecord) { $devtoolsCaptureRecord.captureOverhead } else { $null }
            evidence = if ($ideBootPassed) { (& $relPath $devtoolsRuntimeVerifiedPath) } else { $null }
            rawCapture = if ($devtoolsCaptureRecord) { (& $relPath (Join-Path $diagDir ($devtoolsCaptureRecord.runId + "-capture.redacted.json"))) } else { $null }
        }
        wechatDevToolsEventInjectionAndAudioProbe = [ordered]@{
            status = if ($ideInjPassed) { "passed" } else { "blocked" }
            bootStatus = if ($ideInjPassed) { $audioInjVerified.bootStatus } else { "blocked" }
            touchStatus = if ($ideInjPassed) { $audioInjVerified.touchStatus } else { "blocked" }
            resumeStatus = if ($ideInjPassed) { $audioInjVerified.resumeStatus } else { "blocked" }
            godotMixerAudioStatus = if ($ideInjPassed) { $audioInjVerified.godotMixerAudioStatus } else { "blocked" }
            wechatHostAudioApiCallStatus = if ($ideInjPassed) { $audioInjVerified.wechatHostAudioApiCallStatus } else { "blocked" }
            wechatHostAudioCallbackStatus = if ($ideInjPassed) { $audioInjVerified.wechatHostAudioCallbackStatus } else { "blocked" }
            wechatHostAudioProgressStatus = if ($ideInjPassed) { $audioInjVerified.wechatHostAudioProgressStatus } else { "blocked" }
            wechatHostAudioApiStatus = if ($ideInjPassed) { $audioInjVerified.wechatHostAudioApiStatus } else { "blocked" }
            firstTriggerTimingStatus = if ($ideInjPassed) { $audioInjVerified.firstTriggerTimingStatus } else { "not_measured" }
            firstTriggerApiLatencyMs = if ($ideInjPassed) { $audioInjVerified.firstTriggerApiLatencyMs } else { $null }
            retriggerApiLatencyMs = if ($ideInjPassed) { $audioInjVerified.retriggerApiLatencyMs } else { $null }
            audibleHumanConfirmationStatus = "blocked"
            completionStatus = if ($audioInjCapture) { $audioInjCapture.completionStatus } else { $null }
            inputSource = "event-injection"
            countsAsManualTouch = $false
            countsAsManualLifecycle = $false
            countsAsAudibleConfirmation = $false
            devtoolsVersion = if ($ideInjPassed) { $audioInjVerified.devtoolsVersion } else { $probe.devtools.version }
            baseLibVersion = if ($ideInjPassed) { $audioInjVerified.baseLibVersion } else { $null }
            diagnosticDiskVerified = if ($ideInjPassed) { [bool]$audioInjVerified.diagnosticDiskVerified } else { $false }
            audioDriver = if ($ideInjPassed) { $audioInjVerified.audioDriver } else { $null }
            audioCapabilities = if ($ideInjPassed) { $audioInjVerified.audioCapabilities } else { $null }
            fatalCount = if ($ideInjPassed) { $audioInjVerified.fatalCount } else { $null }
            memoryBaselineMB = if ($ideInjPassed) { $audioInjVerified.memoryBaselineMB } else { $null }
            memoryPeriodicSampleCount = if ($ideInjPassed) { $audioInjVerified.memoryPeriodicSampleCount } else { 0 }
            memoryPeriodicPeakMB = if ($ideInjPassed) { $audioInjVerified.memoryPeriodicPeakMB } else { $null }
            periodicMemorySamplingObserved = if ($ideInjPassed) { [bool]$audioInjVerified.periodicMemorySamplingObserved } else { $false }
            peakWasmMemoryMB = if ($ideInjPassed) { $audioInjVerified.peakWasmMemoryMB } else { $null }
            touchChain = if ($ideInjPassed) { $audioInjVerified.touchChain } else { $null }
            resumeChain = if ($ideInjPassed) { $audioInjVerified.resumeChain } else { $null }
            hostAudioChain = if ($ideInjPassed) { $audioInjVerified.hostAudioChain } else { $null }
            evidence = if ($ideInjPassed) { (& $relPath $devtoolsAudioInjVerifiedPath) } else { $null }
            rawCapture = if ($audioInjCapture) { (& $relPath (Join-Path $diagDir ($audioInjCapture.runId + "-capture.redacted.json"))) } else { $null }
        }
        wechatDevToolsManual = [ordered]@{
            status = "blocked"
            bootStatus = "not_run"
            touchStatus = "not_run"
            resumeStatus = "not_run"
            godotMixerAudioStatus = "unavailable_dummy_driver"
            wechatHostAudioApiStatus = "not_run"
            audibleHumanConfirmationStatus = "blocked"
            blockingReasons = @(
                "Headless/CLI agent session cannot physically perform manual mouse/touch clicks, simulator Home/Resume UI clicks, or listen to speaker audio; event-injection proof is accounted separately and NEVER counted as manual-touch or audible confirmation."
            )
            captureTemplate = (& $relPath (Join-Path $templatesDir "wechat-devtools-capture-template.json"))
        }
        androidDevice = [ordered]@{
            status = "blocked"
            bootStatus = "not_run"
            touchStatus = "not_run"
            resumeStatus = "not_run"
            godotMixerAudioStatus = "not_run"
            wechatHostAudioApiStatus = "not_run"
            audibleHumanConfirmationStatus = "blocked"
            toolAvailable = $probe.devices.android.toolAvailable
            connectedCount = $androidDevices.Count
            blockingReasons = @(
                "No physical Android device attached (adb devices returned $($androidDevices.Count) devices) and remote device preview requires uploading to WeChat servers which is outside local-only authorization."
            )
            captureTemplate = (& $relPath (Join-Path $templatesDir "android-device-capture-template.json"))
        }
        iosHighPerfOn = [ordered]@{
            status = "blocked"
            bootStatus = "not_run"
            touchStatus = "not_run"
            resumeStatus = "not_run"
            godotMixerAudioStatus = "not_run"
            wechatHostAudioApiStatus = "not_run"
            audibleHumanConfirmationStatus = "blocked"
            iosHighPerformanceMode = $true
            toolAvailable = $probe.devices.ios.toolAvailable
            connectedCount = $iosDevices.Count
            blockingReasons = @(
                "No physical iOS device or iOS bridge tool attached on this Windows host, and remote preview upload is outside local-only authorization."
            )
            captureTemplate = (& $relPath (Join-Path $templatesDir "ios-high-perf-on-capture-template.json"))
        }
        iosHighPerfOff = [ordered]@{
            status = "blocked"
            bootStatus = "not_run"
            touchStatus = "not_run"
            resumeStatus = "not_run"
            godotMixerAudioStatus = "not_run"
            wechatHostAudioApiStatus = "not_run"
            audibleHumanConfirmationStatus = "blocked"
            iosHighPerformanceMode = $false
            toolAvailable = $probe.devices.ios.toolAvailable
            connectedCount = $iosDevices.Count
            blockingReasons = @(
                "No physical iOS device or iOS bridge tool attached on this Windows host, and remote preview upload is outside local-only authorization."
            )
            captureTemplate = (& $relPath (Join-Path $templatesDir "ios-high-perf-off-capture-template.json"))
        }
        evidenceImportSummary = [ordered]@{
            status = if ($evidenceSummaryObj) { "passed" } else { "blocked" }
            importedCount = if ($evidenceSummaryObj) { $evidenceSummaryObj.importedCount } else { 0 }
            evidence = if ($evidenceSummaryObj) { (& $relPath $evidenceSummaryPath) } else { $null }
        }
    }
}

$acceptance | ConvertTo-Json -Depth 16 | Set-Content -LiteralPath $accOut -Encoding utf8
Write-Output "STAGE1_011_RUN=COMPLETE acceptance=$accOut"
