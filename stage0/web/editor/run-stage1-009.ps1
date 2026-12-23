[CmdletBinding()]
param(
    [string]$Acceptance007 = ".generated-checks/work-orders/stage1/stage1-007/implementation-01/acceptance.json",
    [string]$Acceptance008 = ".generated-checks/work-orders/stage1/stage1-008/implementation-01/acceptance.json",
    [string]$OutputDir = ".generated-checks/work-orders/stage1/stage1-009/implementation-03",
    [string]$DevToolsCli = "D:\soft\微信开发工具\微信web开发者工具\cli.bat",
    [string]$AppIdConfig = "",
    [int]$BenchmarkRounds = 3,
    [switch]$ReuseExistingArtifacts,
    [switch]$SkipBenchmark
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
    # Normalize Windows 8.3 short paths (e.g. ADMINI~1 -> Administrator) via DirectoryInfo/FileInfo when existing.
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

function Assert-SafeStage1009OutputDir([string]$CandidateOutRoot, [string]$RepoRoot) {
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
    # Resolve-Path alone preserves junctions. Do not follow an alias into an archive.
    $base = if ($inTemp) { $canonTemp } else { $canonRepo }
    for ($dir = $canonOut; $dir -ne $base; $dir = Split-Path -Parent $dir) {
        if (-not $dir) { throw "OutputDir has no recognized parent." }
        if ((Test-Path -LiteralPath $dir) -and ((Get-Item -Force -LiteralPath $dir).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Refusing linked output path: $dir"
        }
    }

    # Protect archived work orders, previous implementations, review dirs, and verification-03 from ANY writes or deletes!
    $stage1Root = Join-Path $canonRepo ".generated-checks\work-orders\stage1"
    $stage1009Root = Join-Path $stage1Root "stage1-009"
    $protectedDirs = @(
        (Join-Path $stage1Root "stage1-007"),
        (Join-Path $stage1Root "stage1-008"),
        (Join-Path $stage1009Root "implementation-01"),
        (Join-Path $stage1009Root "implementation-02"),
        (Join-Path $stage1009Root "verification-03")
    )
    if (Test-Path -LiteralPath $stage1009Root -PathType Container) {
        foreach ($d in (Get-ChildItem -LiteralPath $stage1009Root -Directory -ErrorAction SilentlyContinue)) {
            if ($d.Name -match '^review-') {
                $protectedDirs += $d.FullName
            }
        }
    }
    foreach ($p in $protectedDirs) {
        if (Test-PathWithinOrEqual -BaseDir $p -CandidatePath $canonOut) {
            throw "Refusing to write or delete inside read-only protected directory: $p (requested OutputDir=$canonOut)"
        }
    }

    # Pre-existing directory ownership validation BEFORE creating, deleting, or replacing ANY file!
    if (Test-Path -LiteralPath $canonOut) {
        if (-not (Test-Path -LiteralPath $canonOut -PathType Container)) {
            throw "Refusing OutputDir because a non-directory file exists at: $canonOut"
        }

        $link = Get-ChildItem -LiteralPath $canonOut -Recurse -Force -Attributes ReparsePoint | Select-Object -First 1
        if ($link) { throw "Refusing linked entry in OutputDir: $($link.FullName)" }
        $existingAcc = Join-Path $canonOut "acceptance.json"
        if (Test-Path -LiteralPath $existingAcc) {
            try {
                $parsedAcc = Get-Content -LiteralPath $existingAcc -Raw | ConvertFrom-Json
            } catch {
                throw "Refusing to overwrite/delete unreadable foreign acceptance.json in OutputDir: $existingAcc"
            }
            if (-not $parsedAcc -or $parsedAcc.workOrder -ne "STAGE1-009") {
                throw "Refusing to modify or delete unrelated acceptance.json (workOrder='$($parsedAcc.workOrder)') in OutputDir: $canonOut"
            }
        }

        $existingPkg = Join-Path $canonOut "acceptance-package"
        if (Test-Path -LiteralPath $existingPkg) {
            if (-not (Test-Path -LiteralPath $existingPkg -PathType Container)) {
                throw "Refusing OutputDir because acceptance-package is a non-directory file: $existingPkg"
            }
            # Perform the packager's ownership check before invalidating acceptance.json.
            $packager = Join-Path $RepoRoot "stage0\minigame\build-wechat-minigame.cjs"
            & $node -e 'require(process.argv[1]).assertReplaceablePackage(process.argv[2])' $packager $existingPkg
            if ($LASTEXITCODE -ne 0) { throw "Refusing to overwrite an unrecognized or mixed package directory: $existingPkg" }
        }

        $allowedRootEntries = @(
            "acceptance.json",
            "acceptance-preflight.json",
            "acceptance-package",
            "devtools-acceptance-probe",
            "devtools-probe",
            "diagnostic-runs",
            "chrome-worker-regression",
            "templates",
            "benchmark",
            "devtools-runtime-verified.json",
            "devtools-launch.log",
            "repackage.log",
            "benchmark-run.log",
            "tests-regression.log",
            "probe-verification.json",
            "edge-and-reuse-verification.json",
            "reuse-and-entrypoint-verification.log",
            "REPORT.md",
            "run.log",
            "nb.log"
        )
        foreach ($entry in (Get-ChildItem -LiteralPath $canonOut -Force -ErrorAction SilentlyContinue)) {
            if ($allowedRootEntries -notcontains $entry.Name) {
                throw "Refusing OutputDir containing unrecognized non-STAGE1-009 entry '$($entry.Name)' (preserving existing files): $canonOut"
            }
        }
    }
}

$outRoot = [IO.Path]::GetFullPath($OutputDir, $repo)
# P0: Validate OutputDir location and ownership BEFORE any directory creation, file deletion, or write!
Assert-SafeStage1009OutputDir -CandidateOutRoot $outRoot -RepoRoot $repo

$acc007Path = [IO.Path]::GetFullPath($Acceptance007, $repo)
$acc008Path = [IO.Path]::GetFullPath($Acceptance008, $repo)
$acc007 = Get-Content -LiteralPath $acc007Path -Raw | ConvertFrom-Json
$acc008 = Get-Content -LiteralPath $acc008Path -Raw | ConvertFrom-Json
$case007 = @($acc007.cases | Where-Object { $_.name -eq "baseline-aot-strip" })[0]
$case008 = @($acc008.cases | Where-Object { $_.name -eq "baseline-aot-strip" })[0]
if (-not $case007) { throw "Cannot find baseline-aot-strip in $acc007Path" }
if (-not $case008) { throw "Cannot find baseline-aot-strip in $acc008Path" }

$run007 = [IO.Path]::GetFullPath($case007.run, $repo)
$web007 = Join-Path $run007 "web"
$run008 = [IO.Path]::GetFullPath($case008.run, $repo)
$web008 = Join-Path $run008 "web"
$pkgDir = Join-Path $outRoot "acceptance-package"
$cleanProbeDir = Join-Path $outRoot "devtools-acceptance-probe"
$diagDir = Join-Path $outRoot "diagnostic-runs"
$cwDir = Join-Path $outRoot "chrome-worker-regression"
$templatesDir = Join-Path $outRoot "templates"
$benchDir = Join-Path $outRoot "benchmark"

$packagerScript = Join-Path $repo "stage0\minigame\build-wechat-minigame.cjs"
$workflowScript = Join-Path $repo "stage0\minigame\wechat-devtools-workflow.cjs"
$diagScript = Join-Path $repo "stage0\minigame\capture-devtools-diagnostic.cjs"
$miniGameChromeRunner = Join-Path $repo "stage0\minigame\run-minigame-chrome-checks.mjs"
$miniGameVerifier = Join-Path $repo "stage0\web\editor\verify-minigame-smoke.cjs"
$benchSummaryVerifier = Join-Path $PSScriptRoot "verify-stage1-009-benchmark-summary.cjs"
$benchScript = Join-Path $PSScriptRoot "run-stage1-009-benchmark.ps1"

$preflightPath = Join-Path $outRoot "acceptance-preflight.json"
$chromeWorkerVerifiedPath = Join-Path $cwDir "minigame-verified.json"
$devtoolsRuntimeVerifiedPath = Join-Path $outRoot "devtools-runtime-verified.json"
$benchSummaryPath = Join-Path $benchDir "alternating-benchmark-summary.json"
$accOut = Join-Path $outRoot "acceptance.json"

# Capture outer env secrets for redaction and test isolation (packaging NEVER embeds env AppID).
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

# Only AFTER ownership validation passes: remove prior owned STAGE1-009 acceptance.json so a failed rerun cannot leave stale passed state.
if (Test-Path -LiteralPath $accOut) {
    Remove-Item -LiteralPath $accOut -Force
}
New-Item -ItemType Directory -Force -Path $outRoot, $cleanProbeDir, $diagDir, $cwDir, $templatesDir, $benchDir | Out-Null

function Get-FileSha256Lower([string]$FilePath) {
    if (-not (Test-Path -LiteralPath $FilePath -PathType Leaf)) { return $null }
    return (Get-FileHash -Algorithm SHA256 -LiteralPath $FilePath).Hash.ToLowerInvariant()
}

function Get-ExpectedPackagedProjectConfigText([string]$RepoRoot) {
    $tpl = Get-Content -LiteralPath (Join-Path $RepoRoot "stage0\minigame\project.config.json") -Raw | ConvertFrom-Json
    $tpl.appid = "touristappid"
    $ignoreList = @("package-manifest.json", "README.md", "chrome-host.raw.json", "chrome-minigame.raw.json") | ForEach-Object {
        [ordered]@{ type = "file"; value = $_ }
    }
    $tpl | Add-Member -NotePropertyName "packOptions" -NotePropertyValue ([ordered]@{ ignore = $ignoreList }) -Force
    return ($tpl | ConvertTo-Json -Depth 10 -Compress)
}

function Test-ReusableAcceptancePackage([string]$PackageDir, [string]$Run008Dir, [string]$Web008Dir, [string]$RepoRoot) {
    $manifestPath = Join-Path $PackageDir "package-manifest.json"
    if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) { return $false }

    # Verify packaged files still match current repo host sources & read-only STAGE1-008 binaries.
    $expectedPairs = @(
        @((Join-Path $RepoRoot "stage0\minigame\game.js"), (Join-Path $PackageDir "game.js")),
        @((Join-Path $RepoRoot "stage0\minigame\game.json"), (Join-Path $PackageDir "game.json")),
        @((Join-Path $RepoRoot "stage0\minigame\index.js"), (Join-Path $PackageDir "index.js")),
        @((Join-Path $RepoRoot "stage0\minigame\runtime.js"), (Join-Path $PackageDir "code\runtime.js")),
        @((Join-Path $Web008Dir "godot.wasm.br"), (Join-Path $PackageDir "subpackage\godot\godot.wasm.br")),
        @((Join-Path $Web008Dir "godot.pck"), (Join-Path $PackageDir "subpackage\assets\godot.pck.bin.txt"))
    )
    foreach ($pair in $expectedPairs) {
        $srcHash = Get-FileSha256Lower $pair[0]
        $pkgHash = Get-FileSha256Lower $pair[1]
        if (-not $srcHash -or -not $pkgHash -or $srcHash -ne $pkgHash) {
            return $false
        }
    }

    # Verify packaged project.config.json matches the EXACT deterministic packager generation rule (touristappid + packOptions).
    try {
        $expectedCfg = Get-ExpectedPackagedProjectConfigText -RepoRoot $RepoRoot
        $actualCfgObj = Get-Content -LiteralPath (Join-Path $PackageDir "project.config.json") -Raw | ConvertFrom-Json
        if ($actualCfgObj.appid -ne "touristappid") { return $false }
        $actualCfg = $actualCfgObj | ConvertTo-Json -Depth 10 -Compress
        if ($actualCfg -ne $expectedCfg) { return $false }
    } catch {
        return $false
    }

    # Verify packaged code/godot.runtime.js matches exact header + epilogue transform of read-only web/godot.runtime.js.
    try {
        $webRuntime = Get-Content -LiteralPath (Join-Path $Web008Dir "godot.runtime.js") -Raw
        $transformed = [regex]::Replace($webRuntime, '^var Godot=', 'globalThis.GodotCSXCreateModule=')
        if ($transformed -eq $webRuntime) { return $false }
        $epilogue = $transformed.LastIndexOf('if(typeof exports==="object"')
        if ($epilogue -lt 0) { return $false }
        $expectedRuntime = $transformed.Substring(0, $epilogue) + "`nmodule.exports = globalThis.GodotCSXCreateModule;`n"
        $actualRuntime = Get-Content -LiteralPath (Join-Path $PackageDir "code\godot.runtime.js") -Raw
        if ($actualRuntime -ne $expectedRuntime) { return $false }
    } catch {
        return $false
    }

    # Verify package-manifest.json contains 64-hex packageFingerprint and preflight passes.
    try {
        $pm = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
        if (-not $pm.packageFingerprint -or $pm.packageFingerprint -notmatch '^[0-9a-fA-F]{64}$') { return $false }
    } catch {
        return $false
    }

    & $node $workflowScript preflight --package-dir $PackageDir --run-dir $Run008Dir *> $null
    return ($LASTEXITCODE -eq 0)
}

function Test-ValidBenchmarkSummary([string]$SummaryPath, [string]$ExpectedBenchDir, [int]$RequiredRounds, [string]$Web007Dir, [string]$Web008Dir, [string]$RepoRoot) {
    if (-not (Test-Path -LiteralPath $SummaryPath -PathType Leaf)) { return $null }
    & $node $benchSummaryVerifier $SummaryPath $ExpectedBenchDir $RequiredRounds $Web007Dir $Web008Dir $RepoRoot *> $null
    if ($LASTEXITCODE -ne 0) { return $null }
    return (Get-Content -LiteralPath $SummaryPath -Raw | ConvertFrom-Json)
}

# 1. Repackage STAGE1-009 acceptance-package from read-only STAGE1-008 web/ outputs (re-check exact deterministic rules before reusing).
$canReusePkg = $ReuseExistingArtifacts -and (Test-ReusableAcceptancePackage -PackageDir $pkgDir -Run008Dir $run008 -Web008Dir $web008 -RepoRoot $repo)
$repackagedThisRun = $false
if (-not $canReusePkg) {
    & $node $packagerScript $web008 $pkgDir --aot-strip --build-manifest (Join-Path $run008 "build-manifest.json") *> (Join-Path $outRoot "repackage.log")
    if ($LASTEXITCODE -ne 0) { throw "Failed to repackage STAGE1-009 acceptance-package" }
    $repackagedThisRun = $true
}

# 2. Preflight final acceptance-package & generate package-bound capture templates.
& $node $workflowScript preflight --package-dir $pkgDir --run-dir $run008 --output $preflightPath | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Preflight failed on acceptance-package" }
$preflight = Get-Content -LiteralPath $preflightPath -Raw | ConvertFrom-Json
$pkgGeneratedAt = [DateTimeOffset]::Parse($preflight.packageGeneratedAt)

foreach ($target in @("wechat-devtools", "android-device", "ios-high-perf-on", "ios-high-perf-off")) {
    $tplOut = Join-Path $templatesDir "$target-capture-template.json"
    & $node $workflowScript device-template --preflight $preflightPath --target $target --output $tplOut | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Failed to generate capture template for $target" }
}

# 3. Chrome Dedicated Worker regression against the repackaged STAGE1-009 acceptance-package.
# Require exact full-package fingerprint (covering host JS + game.json + WASM + PCK) AND timestamp >= packageGeneratedAt!
$smokeOutput = Join-Path $cwDir "chrome-minigame.raw.json"
$cwVerifiedObj = $null
if ($ReuseExistingArtifacts -and (-not $repackagedThisRun) -and (Test-Path -LiteralPath $smokeOutput -PathType Leaf)) {
    $replayedCw = & $node $miniGameVerifier $smokeOutput (Join-Path $pkgDir "package-manifest.json") (Join-Path $run008 "build-manifest.json") (Join-Path $run008 "template-hashes.json") $web008 $pkgDir 2>&1
    if ($LASTEXITCODE -eq 0) {
        try {
            $parsedCw = ($replayedCw -join "`n") | ConvertFrom-Json
            $smokeTimeOk = $parsedCw.smokeStartedAt -and ([DateTimeOffset]::Parse($parsedCw.smokeStartedAt) -ge $pkgGeneratedAt)
            if (
                $parsedCw -and
                $parsedCw.fatalCount -eq 0 -and
                $parsedCw.packageFingerprint -and
                $parsedCw.packageFingerprint.ToLowerInvariant() -eq $preflight.packageFingerprint.ToLowerInvariant() -and
                $parsedCw.wasmDecompressedSha256 -eq $preflight.hashes.wasmDecompressedSha256 -and
                [int64]$parsedCw.totalPackageBytes -eq [int64]$preflight.totalPackageBytes -and
                $smokeTimeOk
            ) {
                $replayedCw | Set-Content -LiteralPath $chromeWorkerVerifiedPath -Encoding utf8
                $cwVerifiedObj = $parsedCw
            }
        } catch {}
    }
}
if (-not $cwVerifiedObj) {
    if (Test-Path -LiteralPath $chromeWorkerVerifiedPath) { Remove-Item -LiteralPath $chromeWorkerVerifiedPath -Force }
    if (Test-Path -LiteralPath $smokeOutput) { Remove-Item -LiteralPath $smokeOutput -Force }
    $smokeLog = Join-Path $cwDir "minigame-chrome.log"
    $profile = Join-Path $env:TEMP ("godotcsx-009-mg-" + [guid]::NewGuid().ToString("N"))
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $listener.Start(); $port = $listener.LocalEndpoint.Port; $listener.Stop()
    $server = $null; $chrome = $null
    try {
        $serverArgs = @(
            "`"$repo/stage0/web/serve-stage0.mjs`"",
            "--root", "`"$pkgDir`"",
            "--output-root", "`"$cwDir`"",
            "--port", "$port",
            "--mini-game-wasm-path", "`"$pkgDir/subpackage/godot/godot.wasm.br`"",
            "--mini-game-package-path", "`"$pkgDir/subpackage/assets/godot.pck.bin.txt`"",
            "--mini-game-godot-runtime-path", "`"$pkgDir/code/godot.runtime.js`"",
            "--mini-game-mono-runtime-path", "`"$pkgDir/code/runtime.js`""
        )
        $server = Start-Process -WindowStyle Hidden -FilePath $node -ArgumentList $serverArgs `
            -PassThru -RedirectStandardOutput (Join-Path $cwDir "minigame-http.log") -RedirectStandardError (Join-Path $cwDir "minigame-http.err")
        $chrome = Start-Process -WindowStyle Hidden -FilePath "C:\Program Files\Google\Chrome\Application\chrome.exe" `
            -ArgumentList @("--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-extensions", "--enable-unsafe-swiftshader", "--remote-debugging-port=0", "--user-data-dir=`"$profile`"", "about:blank") `
            -PassThru
        $until = (Get-Date).AddSeconds(30)
        while (-not (Test-Path (Join-Path $profile "DevToolsActivePort")) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 200 }
        if (-not (Test-Path (Join-Path $profile "DevToolsActivePort"))) { throw "Chrome did not start for STAGE1-009 mini-game smoke." }
        $endpoint = "http://127.0.0.1:" + (Get-Content (Join-Path $profile "DevToolsActivePort") -First 1)

        & $node $miniGameChromeRunner `
            --route "net10-aot-strip-eh-js" `
            --url "http://127.0.0.1:$port/chrome-host-smoke.html" `
            --output $smokeOutput `
            --output-root $cwDir `
            --worker-output-name "chrome-minigame-worker.raw.json" `
            --package-directory $pkgDir `
            --web-directory $web008 `
            --chrome-endpoint $endpoint `
            --timeout-ms 90000 `
            --aot-strip *> $smokeLog
        if ($LASTEXITCODE -ne 0) { throw "Chrome Worker smoke failed; see $smokeLog" }
    } finally {
        if ($server -and -not $server.HasExited) { Stop-Process -Id $server.Id -ErrorAction SilentlyContinue }
        if ($chrome -and -not $chrome.HasExited) { Stop-Process -Id $chrome.Id -ErrorAction SilentlyContinue }
        Start-Sleep -Milliseconds 300
        if (Test-Path -LiteralPath $profile) { Remove-Item -LiteralPath $profile -Recurse -Force -ErrorAction SilentlyContinue }
    }
    $cwVerified = & $node $miniGameVerifier $smokeOutput (Join-Path $pkgDir "package-manifest.json") (Join-Path $run008 "build-manifest.json") (Join-Path $run008 "template-hashes.json") $web008 $pkgDir
    if ($LASTEXITCODE -ne 0) { throw "verify-minigame-smoke.cjs failed for acceptance-package" }
    $cwVerified | Set-Content -LiteralPath $chromeWorkerVerifiedPath -Encoding utf8
    $cwVerifiedObj = ($cwVerified -join "`n") | ConvertFrom-Json
}

# 4. Clean unmodified acceptance-package DevTools launch probe (scrubs AppID after close).
$hasConfiguredAppId = [bool]($AppIdConfig -or $env:GODOTCSX_WECHAT_APP_ID)
$expectedAppIdSource = if ($env:GODOTCSX_WECHAT_APP_ID) { "env:GODOTCSX_WECHAT_APP_ID" } elseif ($AppIdConfig) { "reference-project-config" } else { "none" }
$probePath = Join-Path $cleanProbeDir "devtools-probe.json"
$stagingPath = Join-Path $cleanProbeDir "staging.json"
$postOpenAuditPath = Join-Path $cleanProbeDir "post-open-audit.json"
$canReuseProbe = $false
if ($ReuseExistingArtifacts -and (-not $repackagedThisRun) -and (Test-Path -LiteralPath $probePath -PathType Leaf) -and (Test-Path -LiteralPath $stagingPath -PathType Leaf)) {
    try {
        $cachedProbe = Get-Content -LiteralPath $probePath -Raw | ConvertFrom-Json
        $cachedStaging = Get-Content -LiteralPath $stagingPath -Raw | ConvertFrom-Json
        $fpMatch = $cachedProbe.packageIdentity.sourcePackageFingerprint -eq $preflight.packageFingerprint
        $appIdModeMatch = ([bool]$cachedProbe.appIdStatus.isPlaceholderAppId) -eq (-not $hasConfiguredAppId) -and ($cachedProbe.appIdStatus.appIdSource -eq $expectedAppIdSource)
        $stagedInThisDir = $cachedStaging.stagedDir -and (Test-PathWithinOrEqual -BaseDir $cleanProbeDir -CandidatePath $cachedStaging.stagedDir) -and (Test-Path -LiteralPath $cachedStaging.stagedDir -PathType Container)
        $probeTimeOk = $cachedProbe.recordedAt -and ([DateTimeOffset]::Parse($cachedProbe.recordedAt) -ge $pkgGeneratedAt)
        $auditValid = ($cachedProbe.stages.projectOpened -ne "passed") -or ((Test-Path -LiteralPath $postOpenAuditPath) -and [bool]$cachedProbe.packageIdentity.postOpenAudit.sourceUntouched)
        $cliExistsMatch = (-not $DevToolsCli) -or ($cachedProbe.devtools.installed -eq (Test-Path -LiteralPath $DevToolsCli))
        if ($fpMatch -and $appIdModeMatch -and $stagedInThisDir -and $probeTimeOk -and $auditValid -and $cliExistsMatch) {
            $canReuseProbe = $true
        }
    } catch {}
}
if (-not $canReuseProbe) {
    $launchArgs = @(
        $workflowScript, "launch",
        "--package-dir", $pkgDir,
        "--run-dir", $run008,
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
}

$staging = Get-Content -LiteralPath $stagingPath -Raw | ConvertFrom-Json
$probe = Get-Content -LiteralPath $probePath -Raw | ConvertFrom-Json

# 5. Isolated console-mirror capture + strict verify-log replay.
# No-AppID runs OR freshly repackaged runs must NEVER carry over previous devtools-runtime-verified.json!
$devtoolsRuntimeVerified = $null
$devtoolsCaptureRecord = $null
if (-not $hasConfiguredAppId) {
    if (Test-Path -LiteralPath $devtoolsRuntimeVerifiedPath) {
        Remove-Item -LiteralPath $devtoolsRuntimeVerifiedPath -Force
    }
} else {
    $canReuseDevToolsRuntime = $false
    if ($ReuseExistingArtifacts -and (-not $repackagedThisRun) -and (Test-Path -LiteralPath $devtoolsRuntimeVerifiedPath -PathType Leaf)) {
        try {
            $cachedVerified = Get-Content -LiteralPath $devtoolsRuntimeVerifiedPath -Raw | ConvertFrom-Json
            if ($cachedVerified -and $cachedVerified.runId) {
                $capCandidate = Join-Path $diagDir ($cachedVerified.runId + "-capture.redacted.json")
                if ((Test-Path -LiteralPath $capCandidate -PathType Leaf) -and (Test-PathWithinOrEqual -BaseDir $diagDir -CandidatePath $capCandidate)) {
                    $capParsed = Get-Content -LiteralPath $capCandidate -Raw | ConvertFrom-Json
                    $capStagedInThisDir = $capParsed.stagedDir -and (Test-PathWithinOrEqual -BaseDir $diagDir -CandidatePath $capParsed.stagedDir)
                    if ($capStagedInThisDir) {
                        & $node $workflowScript verify-log --preflight $preflightPath --log $capCandidate --target wechat-devtools --output $devtoolsRuntimeVerifiedPath *> $null
                        if ($LASTEXITCODE -eq 0) {
                            $devtoolsRuntimeVerified = Get-Content -LiteralPath $devtoolsRuntimeVerifiedPath -Raw | ConvertFrom-Json
                            $devtoolsCaptureRecord = $capParsed
                            $capTimeOk = $devtoolsRuntimeVerified.capturedAt -and ([DateTimeOffset]::Parse($devtoolsRuntimeVerified.capturedAt) -ge $pkgGeneratedAt)
                            if ($devtoolsRuntimeVerified.status -eq "passed" -and $devtoolsRuntimeVerified.sourcePackageFingerprint -eq $preflight.packageFingerprint -and $capTimeOk) {
                                $canReuseDevToolsRuntime = $true
                            }
                        }
                    }
                }
            }
        } catch {}
    }
    if (-not $canReuseDevToolsRuntime) {
        if (Test-Path -LiteralPath $devtoolsRuntimeVerifiedPath) {
            Remove-Item -LiteralPath $devtoolsRuntimeVerifiedPath -Force
        }
        $devtoolsRuntimeVerified = $null
        $devtoolsCaptureRecord = $null
        if ($probe.devtools.cliAvailable -and $probe.stages.projectOpened -eq "passed") {
            $diagArgs = @(
                $diagScript,
                "--package-dir", $pkgDir,
                "--run-dir", $run008,
                "--output-dir", $diagDir,
                "--timeout-ms", "45000"
            )
            if ($DevToolsCli) { $diagArgs += @("--cli-path", $DevToolsCli) }
            if ($AppIdConfig) { $diagArgs += @("--appid-config", $AppIdConfig) }
            $capRaw = & $node @diagArgs
            if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools console-mirror capture failed" }
            $capInfo = ($capRaw -join "`n") | ConvertFrom-Json
            & $node $workflowScript verify-log --preflight $preflightPath --log $capInfo.outPath --target wechat-devtools --output $devtoolsRuntimeVerifiedPath | Out-Null
            if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools runtime log verification failed" }
            $devtoolsRuntimeVerified = Get-Content -LiteralPath $devtoolsRuntimeVerifiedPath -Raw | ConvertFrom-Json
            $devtoolsCaptureRecord = Get-Content -LiteralPath $capInfo.outPath -Raw | ConvertFrom-Json
        }
    }
}

# 6. Alternating 1,000-node Chrome performance re-test (replays & recomputes all 6 raw rounds before reusing; handles -SkipBenchmark cleanly).
$bench = $null
$benchStatus = "not_run"
if (-not $SkipBenchmark) {
    if ($ReuseExistingArtifacts) {
        $bench = Test-ValidBenchmarkSummary -SummaryPath $benchSummaryPath -ExpectedBenchDir $benchDir -RequiredRounds $BenchmarkRounds -Web007Dir $web007 -Web008Dir $web008 -RepoRoot $repo
    }
    if (-not $bench) {
        if (Test-Path -LiteralPath $benchSummaryPath) { Remove-Item -LiteralPath $benchSummaryPath -Force }
        & $pwsh -NoProfile -File $benchScript -Acceptance007 $acc007Path -Acceptance008 $acc008Path -OutputDir $benchDir -Rounds $BenchmarkRounds *> (Join-Path $outRoot "benchmark-run.log")
        if ($LASTEXITCODE -ne 0) { throw "Alternating 1000-node benchmark failed; see benchmark-run.log" }
        $bench = Test-ValidBenchmarkSummary -SummaryPath $benchSummaryPath -ExpectedBenchDir $benchDir -RequiredRounds $BenchmarkRounds -Web007Dir $web007 -Web008Dir $web008 -RepoRoot $repo
        if (-not $bench) { throw "Benchmark summary validation failed after running $benchScript" }
    }
    $benchStatus = "passed"
}

# 7. Full automated unit tests & regressions with isolated clean env (NO outer AppID/token pollution) & redacted failure logs!
$testLogPath = Join-Path $outRoot "tests-regression.log"
$testOutput = @()
$unitExit = 1
$prevAppIdForTests = $env:GODOTCSX_WECHAT_APP_ID
$prevTokenForTests = $env:WECHAT_DEVTOOLS_CLI_TOKEN
try {
    Remove-Item Env:GODOTCSX_WECHAT_APP_ID -ErrorAction SilentlyContinue
    Remove-Item Env:WECHAT_DEVTOOLS_CLI_TOKEN -ErrorAction SilentlyContinue

    $testOutput += & $node (Join-Path $repo "stage0\tests\minigame-host-regression.cjs") 2>&1
    if ($LASTEXITCODE -ne 0) {
        (Redact-Text ($testOutput -join "`n") $outerSecrets) | Set-Content -LiteralPath $testLogPath -Encoding utf8
        throw "minigame-host-regression.cjs failed"
    }
    $testOutput += & $node (Join-Path $repo "stage0\tests\wechat-wasm-scanner-regression.cjs") 2>&1
    if ($LASTEXITCODE -ne 0) {
        (Redact-Text ($testOutput -join "`n") $outerSecrets) | Set-Content -LiteralPath $testLogPath -Encoding utf8
        throw "wechat-wasm-scanner-regression.cjs failed"
    }
    $testFiles = @(Get-ChildItem -LiteralPath $PSScriptRoot -Filter "*.test.cjs" | Sort-Object Name | ForEach-Object { $_.FullName })
    $testOutput += & $node --test @testFiles 2>&1
    $unitExit = $LASTEXITCODE
    (Redact-Text ($testOutput -join "`n") $outerSecrets) | Set-Content -LiteralPath $testLogPath -Encoding utf8
    if ($unitExit -ne 0) { throw "Node unit test suite failed; see $testLogPath" }
} finally {
    if ($null -ne $prevAppIdForTests) { $env:GODOTCSX_WECHAT_APP_ID = $prevAppIdForTests } else { Remove-Item Env:GODOTCSX_WECHAT_APP_ID -ErrorAction SilentlyContinue }
    if ($null -ne $prevTokenForTests) { $env:WECHAT_DEVTOOLS_CLI_TOKEN = $prevTokenForTests } else { Remove-Item Env:WECHAT_DEVTOOLS_CLI_TOKEN -ErrorAction SilentlyContinue }
}

$passMatch = ($testOutput -join "`n") -match 'pass\s+(\d+)'
$unitPassCount = if ($passMatch) { [int]$Matches[1] } else { 0 }

# 8. Strictly derive environment statuses and dynamic blockers (never hardcode device/tool/AppID reasons!).
$ideVerifiedClean = [bool](
    $probe.stages.projectOpened -eq "passed" -and
    $devtoolsRuntimeVerified -and
    $devtoolsCaptureRecord -and
    $devtoolsRuntimeVerified.status -eq "passed" -and
    $devtoolsRuntimeVerified.sourcePackageFingerprint -eq $preflight.packageFingerprint
)
$ideCompileStatus = if ($ideVerifiedClean) { "passed" } else { $probe.stages.compileCompleted }
$ideRuntimeStatus = if ($ideVerifiedClean) { "passed" } else { $probe.stages.simulatorRuntimeVerified }
$ideTouchStatus = if ($ideVerifiedClean) { $devtoolsRuntimeVerified.touchStatus } else { "not_run" }
$ideBgResumeStatus = if ($ideVerifiedClean) { $devtoolsRuntimeVerified.backgroundResumeStatus } else { "not_run" }

$androidDevices = @($probe.devices.android.devices)
$iosDevices = @($probe.devices.ios.devices)

$androidReasons = @()
if ($probe.appIdStatus.isPlaceholderAppId) { $androidReasons += "No valid MiniGame AppID configured (placeholder touristappid)." }
if (-not $probe.devices.android.toolAvailable) { $androidReasons += "Android adb tool is not installed or not on PATH." }
elseif ($androidDevices.Count -eq 0) { $androidReasons += "No physical Android device attached (adb devices returned 0 devices)." }
$androidStatus = if ($androidReasons.Count -gt 0) { "blocked" } else { "not_run" }
if ($androidStatus -eq "not_run") { $androidReasons += "Physical Android device detected ($($androidDevices.Count)), awaiting real WeChat MiniGame log import via verify-log." }

$iosOnReasons = @()
if ($probe.appIdStatus.isPlaceholderAppId) { $iosOnReasons += "No valid MiniGame AppID configured (placeholder touristappid)." }
if (-not $probe.devices.ios.toolAvailable) { $iosOnReasons += "No iOS device bridge tool (idevice_id) available on this host ($($iosDevices.Count) iOS devices detected)." }
elseif ($iosDevices.Count -eq 0) { $iosOnReasons += "No physical iOS device attached (0 iOS devices detected)." }
$iosOnStatus = if ($iosOnReasons.Count -gt 0) { "blocked" } else { "not_run" }
if ($iosOnStatus -eq "not_run") { $iosOnReasons += "Physical iOS device detected ($($iosDevices.Count)), awaiting real iOS high-performance ON log import via verify-log." }

$iosOffReasons = @()
if ($probe.appIdStatus.isPlaceholderAppId) { $iosOffReasons += "No valid MiniGame AppID configured (placeholder touristappid)." }
if (-not $probe.devices.ios.toolAvailable) { $iosOffReasons += "No iOS device bridge tool (idevice_id) available on this host ($($iosDevices.Count) iOS devices detected)." }
elseif ($iosDevices.Count -eq 0) { $iosOffReasons += "No physical iOS device attached (0 iOS devices detected)." }
$iosOffStatus = if ($iosOffReasons.Count -gt 0) { "blocked" } else { "not_run" }
if ($iosOffStatus -eq "not_run") { $iosOffReasons += "Physical iOS device detected ($($iosDevices.Count)), awaiting real iOS high-performance OFF log import via verify-log." }

$platformBlockers = @()
if (-not $probe.devtools.cliAvailable) {
    $platformBlockers += "WeChat DevTools CLI not detected on this machine."
}
if ($probe.appIdStatus.isPlaceholderAppId) {
    $platformBlockers += "No formal WeChat MiniGame AppID configured (placeholder touristappid rejected by WeChat DevTools CLI)."
}
if ($ideVerifiedClean) {
    if ($ideTouchStatus -ne "passed") {
        $platformBlockers += "WeChat DevTools simulator interactive touch events were not triggered interactively (touchStatus=$ideTouchStatus; not forged)."
    }
    if ($ideBgResumeStatus -ne "passed") {
        $platformBlockers += "WeChat DevTools simulator background/foreground lifecycle (onHide -> onShow -> resumed frames) was not triggered interactively (backgroundResumeStatus=$ideBgResumeStatus; not forged)."
    }
} else {
    foreach ($r in @($probe.blockingReasons)) {
        if ($r -and ($platformBlockers -notcontains $r)) { $platformBlockers += $r }
    }
}
foreach ($r in ($androidReasons + $iosOnReasons)) {
    if ($r -and ($platformBlockers -notcontains $r)) { $platformBlockers += $r }
}

$pkgRel = ([IO.Path]::GetRelativePath($repo, $pkgDir)).Replace('\', '/')
$run008Rel = ([IO.Path]::GetRelativePath($repo, $run008)).Replace('\', '/')
$preflightRel = ([IO.Path]::GetRelativePath($repo, $preflightPath)).Replace('\', '/')

$desktopPerfObj = if ($benchStatus -eq "passed" -and $bench) {
    [ordered]@{
        status = "passed"
        roundsPerPackage = $bench.roundsPerPackage
        stage1_007 = $bench.aggregate.stage1_007
        stage1_008 = $bench.aggregate.stage1_008
        delta008Minus007 = $bench.aggregate.delta008Minus007
        confoundingDifferenceNote = $bench.confoundingDifferenceNote
        evidence = [IO.Path]::GetRelativePath($repo, $benchSummaryPath)
    }
} else {
    [ordered]@{
        status = "not_run"
        reason = if ($SkipBenchmark) { "Skipped via -SkipBenchmark" } else { "No verified benchmark summary available" }
        roundsPerPackage = 0
        evidence = $null
    }
}

$postOpenAuditUntouched = if ($probe.packageIdentity.postOpenAudit) { [bool]$probe.packageIdentity.postOpenAudit.sourceUntouched } else { $true }
$benchArchivedUntouched = if ($bench) { [bool]$bench.archivedPackagesUntouched } else { $true }

$acceptance = [ordered]@{
    workOrder = "STAGE1-009"
    unitStandard = "MB (1 MB = 1,048,576 bytes)"
    generatedAt = [DateTime]::UtcNow.ToString("o")
    baseCommit = (& git -C $repo rev-parse HEAD).Trim()
    scope = "local-development-and-verification-only (no upload, no review submission, no external share, no publish)"
    archivedEvidenceUntouched = ([bool]$staging.sourceUntouched -and $postOpenAuditUntouched -and $benchArchivedUntouched)
    sourceWebBaseline = [ordered]@{
        acceptance = [IO.Path]::GetRelativePath($repo, $acc008Path)
        caseName = "baseline-aot-strip"
        run = $case008.run
        archived008MiniGamePackage = $case008.miniGamePackage.packageDirectory
        archived008Untouched = $true
        variant = $preflight.variant
        moduleProfile = $preflight.moduleProfile
        miniGameHost = $preflight.miniGameHost
    }
    deliveredAcceptancePackage = [ordered]@{
        packageDirectory = [IO.Path]::GetRelativePath($repo, $pkgDir)
        manifestPath = [IO.Path]::GetRelativePath($repo, (Join-Path $pkgDir "package-manifest.json"))
        preflightPath = [IO.Path]::GetRelativePath($repo, $preflightPath)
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
        deltaVsArchived008MainPackageMB = [Math]::Round($preflight.mainPackageMB - $case008.miniGamePackage.mainPackageMB, 3)
        deltaVsArchived008TotalPackageMB = [Math]::Round($preflight.totalPackageMB - $case008.miniGamePackage.totalPackageMB, 3)
        budgetsPassed = $preflight.budgets.allPassed
        hashes = $preflight.hashes
        pckInspection = $preflight.pckInspection
    }
    isolatedCleanCopy = [ordered]@{
        stagedDirectory = [IO.Path]::GetRelativePath($repo, $staging.stagedDir)
        appIdSource = $probe.appIdStatus.appIdSource
        appIdKind = $staging.appIdKind
        isPlaceholderAppId = $staging.isPlaceholderAppId
        compileType = $staging.compileType
        libVersion = $staging.libVersion
        postCloseAppIdScrubbed = [bool]$probe.packageIdentity.postCloseAppIdScrubbed
        mainPackageMB = if ($probe.packageIdentity.postOpenAudit) { $probe.packageIdentity.postOpenAudit.mainPackageMB } else { $staging.mainPackageMB }
        godotSubpackageMB = if ($probe.packageIdentity.postOpenAudit) { $probe.packageIdentity.postOpenAudit.godotSubpackageMB } else { $staging.godotSubpackageMB }
        assetsSubpackageMB = if ($probe.packageIdentity.postOpenAudit) { $probe.packageIdentity.postOpenAudit.assetsSubpackageMB } else { $staging.assetsSubpackageMB }
        totalPackageMB = if ($probe.packageIdentity.postOpenAudit) { $probe.packageIdentity.postOpenAudit.totalPackageMB } else { $staging.totalPackageMB }
        budgetsPassed = if ($probe.packageIdentity.postOpenAudit) { [bool]$probe.packageIdentity.postOpenAudit.budgets.allPassed } else { [bool]$staging.budgets.allPassed }
        allowedConfigDiffs = [object[]]@($staging.allowedConfigDiffs)
        postOpenIdeConfigDiffs = if ($probe.packageIdentity.postOpenAudit) { [object[]]@($probe.packageIdentity.postOpenAudit.ideConfigDiffs) } else { [object[]]@() }
        postOpenIdeGeneratedFiles = if ($probe.packageIdentity.postOpenAudit) { [object[]]@($probe.packageIdentity.postOpenAudit.ideGeneratedFiles) } else { [object[]]@() }
    }
    environmentAccounting = [ordered]@{
        localPreflight = [ordered]@{
            status = $preflight.status
            evidence = [IO.Path]::GetRelativePath($repo, $preflightPath)
        }
        isolatedStaging = [ordered]@{
            status = $staging.status
            evidence = [IO.Path]::GetRelativePath($repo, $stagingPath)
        }
        automatedTestsAndRegressions = [ordered]@{
            status = "passed"
            countsAsPlatformEvidence = $false
            unitTestPassCount = $unitPassCount
            regressionScripts = @("stage0/tests/minigame-host-regression.cjs", "stage0/tests/wechat-wasm-scanner-regression.cjs")
            evidence = [IO.Path]::GetRelativePath($repo, $testLogPath)
        }
        desktopPerformanceRetest = $desktopPerfObj
        chromeWorkerRegression = [ordered]@{
            status = if ($cwVerifiedObj -and $cwVerifiedObj.fatalCount -eq 0 -and $cwVerifiedObj.packageFingerprint -eq $preflight.packageFingerprint) { "passed" } else { "failed" }
            repackagedForStage1_009 = $true
            countsAsWeChatDevToolsOrDeviceEvidence = $false
            packageFingerprint = $cwVerifiedObj.packageFingerprint
            packageHostRuntimeJsSha256 = $cwVerifiedObj.packageHostRuntimeJsSha256
            hostMarkerCount = $cwVerifiedObj.hostMarkerCount
            stage1RequiredMarkerCount = $cwVerifiedObj.stage1RequiredMarkerCount
            fatalCount = $cwVerifiedObj.fatalCount
            runtimeAot = $cwVerifiedObj.runtimeAot
            nativeEntryVerified = $cwVerifiedObj.nativeEntryVerified
            peakWasmMemoryMB = $cwVerifiedObj.peakWasmMemoryMB
            peakJsHeapUsedMB = $cwVerifiedObj.peakJsHeapUsedMB
            evidence = [IO.Path]::GetRelativePath($repo, $chromeWorkerVerifiedPath)
        }
        wechatDevTools = [ordered]@{
            toolInstalled = $probe.devtools.installed
            cliPath = $probe.devtools.cliPath
            version = if ($ideVerifiedClean -and $devtoolsRuntimeVerified.devtoolsVersion) { $devtoolsRuntimeVerified.devtoolsVersion } else { $probe.devtools.version }
            executableVersion = $probe.devtools.version
            nwVersion = $probe.devtools.nwVersion
            baseLibVersion = if ($ideVerifiedClean) { $devtoolsRuntimeVerified.baseLibVersion } else { $null }
            servicePort = $probe.devtools.servicePort
            loggedIn = $probe.devtools.loggedIn
            cliServiceProbeStatus = $probe.stages.cliServiceProbe
            ideProcessStartedStatus = $probe.stages.ideProcessStarted
            projectOpenStatus = $probe.stages.projectOpened
            compileStatus = $ideCompileStatus
            runtimeStatus = $ideRuntimeStatus
            touchStatus = $ideTouchStatus
            backgroundResumeStatus = $ideBgResumeStatus
            captureKind = if ($ideVerifiedClean) { $devtoolsRuntimeVerified.captureKind } else { $null }
            diagnosticDiskVerified = if ($ideVerifiedClean) { [bool]$devtoolsRuntimeVerified.diagnosticDiskVerified } else { $false }
            captureNote = if ($ideVerifiedClean -and $devtoolsCaptureRecord) { $devtoolsCaptureRecord.note } else { $null }
            payloadIntegrity = if ($ideVerifiedClean -and $devtoolsCaptureRecord) { $devtoolsCaptureRecord.payloadIntegrity } else { $null }
            timing = if ($ideVerifiedClean -and $devtoolsCaptureRecord) { $devtoolsCaptureRecord.timing } else { $null }
            realHostMarkerCount = if ($ideVerifiedClean) { $devtoolsRuntimeVerified.realHostMarkerCount } else { 0 }
            stage1RequiredMarkerCount = if ($ideVerifiedClean) { $devtoolsRuntimeVerified.stage1RequiredMarkerCount } else { 0 }
            supplementalMarkerCount = if ($ideVerifiedClean) { $devtoolsRuntimeVerified.supplementalMarkerCount } else { 0 }
            fatalCount = if ($ideVerifiedClean) { $devtoolsRuntimeVerified.fatalCount } else { $null }
            runtimeAot = if ($ideVerifiedClean) { $devtoolsRuntimeVerified.runtimeAot } else { $null }
            nativeEntryVerified = if ($ideVerifiedClean) { $devtoolsRuntimeVerified.nativeEntryVerified } else { $null }
            peakWasmMemoryMB = if ($ideVerifiedClean) { $devtoolsRuntimeVerified.peakWasmMemoryMB } else { $null }
            platformMemoryMB = if ($ideVerifiedClean) { $devtoolsRuntimeVerified.platformMemoryMB } else { $null }
            blockingReasons = if ($ideVerifiedClean) { [object[]]@() } else { [object[]]@($probe.blockingReasons) }
            cleanLaunchEvidence = [IO.Path]::GetRelativePath($repo, $probePath)
            runtimeCaptureEvidence = if ($ideVerifiedClean -and $devtoolsRuntimeVerified.runId) { [IO.Path]::GetRelativePath($repo, (Join-Path $diagDir ($devtoolsRuntimeVerified.runId + "-capture.redacted.json"))) } else { $null }
            runtimeVerifiedEvidence = if ($ideVerifiedClean) { [IO.Path]::GetRelativePath($repo, $devtoolsRuntimeVerifiedPath) } else { $null }
            captureTemplate = [IO.Path]::GetRelativePath($repo, (Join-Path $templatesDir "wechat-devtools-capture-template.json"))
        }
        androidDevice = [ordered]@{
            status = $androidStatus
            adbAvailable = $probe.devices.android.toolAvailable
            connectedDeviceCount = $androidDevices.Count
            captureTemplate = [IO.Path]::GetRelativePath($repo, (Join-Path $templatesDir "android-device-capture-template.json"))
            blockingReasons = [object[]]@($androidReasons)
        }
        iosHighPerfOn = [ordered]@{
            status = $iosOnStatus
            toolAvailable = $probe.devices.ios.toolAvailable
            connectedDeviceCount = $iosDevices.Count
            captureTemplate = [IO.Path]::GetRelativePath($repo, (Join-Path $templatesDir "ios-high-perf-on-capture-template.json"))
            blockingReasons = [object[]]@($iosOnReasons)
        }
        iosHighPerfOff = [ordered]@{
            status = $iosOffStatus
            toolAvailable = $probe.devices.ios.toolAvailable
            connectedDeviceCount = $iosDevices.Count
            captureTemplate = [IO.Path]::GetRelativePath($repo, (Join-Path $templatesDir "ios-high-perf-off-capture-template.json"))
            blockingReasons = [object[]]@($iosOffReasons)
        }
    }
    localDeliverablesPassed = ($preflight.status -eq "passed") -and ($staging.status -eq "passed") -and ($cwVerifiedObj.fatalCount -eq 0) -and ($cwVerifiedObj.packageFingerprint -eq $preflight.packageFingerprint) -and ($benchStatus -eq "passed") -and ($unitPassCount -ge 31)
    wechatDevToolsBootAndSmokePassed = $ideVerifiedClean
    platformAcceptancePassed = $ideVerifiedClean -and ($ideTouchStatus -eq "passed") -and ($ideBgResumeStatus -eq "passed") -and ($androidStatus -eq "passed") -and ($iosOnStatus -eq "passed") -and ($iosOffStatus -eq "passed")
    platformBlockers = [object[]]@($platformBlockers)
    nextCommands = [ordered]@{
        preflightOnly = "node stage0/minigame/wechat-devtools-workflow.cjs preflight --package-dir `"$pkgRel`" --run-dir `"$run008Rel`""
        launchWithAppId = "`$env:GODOTCSX_WECHAT_APP_ID=`"<your-minigame-appid>`"; node stage0/minigame/wechat-devtools-workflow.cjs launch --package-dir `"$pkgRel`" --run-dir `"$run008Rel`" --output-dir <isolated-dir> --close-after"
        openStandalonePreflight = "node stage0/minigame/open-wechat-devtools-project.cjs `"$DevToolsCli`" `"$pkgRel`" --run-dir `"$run008Rel`" --preflight-only"
        verifyImportedIdeLog = "node stage0/minigame/wechat-devtools-workflow.cjs verify-log --preflight `"$preflightRel`" --log <captured-ide-log.json> --target wechat-devtools --output <ide-verified.json>"
        verifyAndroidLog = "node stage0/minigame/wechat-devtools-workflow.cjs verify-log --preflight `"$preflightRel`" --log <captured-android-log.json> --target android-device --output <android-verified.json>"
        verifyIosHighPerfOnLog = "node stage0/minigame/wechat-devtools-workflow.cjs verify-log --preflight `"$preflightRel`" --log <captured-ios-on-log.json> --target ios-high-perf-on --output <ios-on-verified.json>"
        verifyIosHighPerfOffLog = "node stage0/minigame/wechat-devtools-workflow.cjs verify-log --preflight `"$preflightRel`" --log <captured-ios-off-log.json> --target ios-high-perf-off --output <ios-off-verified.json>"
    }
}

$acceptance | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $accOut -Encoding utf8
Write-Output "STAGE1_009_ACCEPTANCE=$accOut localDeliverablesPassed=$($acceptance.localDeliverablesPassed) wechatDevToolsBootAndSmokePassed=$($acceptance.wechatDevToolsBootAndSmokePassed) platformAcceptancePassed=$($acceptance.platformAcceptancePassed)"
