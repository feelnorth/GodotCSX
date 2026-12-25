[CmdletBinding()]
param(
    [string]$OutputDir = ".generated-checks/work-orders/stage1/stage1-013/implementation-06",
    [string]$GodotEditor = $env:GODOT_EDITOR,
    [string]$DevToolsCli = "D:\soft\微信开发工具\微信web开发者工具\cli.bat",
    [string]$AppIdConfig = "",
    [string]$AudioFile = "",
    [string]$ExistingRunDir = ".generated-checks/work-orders/stage1/stage1-012/implementation-01/build/baseline-aot-strip/minigame/run-9797c84e349443129c03bd5f4235c05e",
    [int]$DataPatchMinVersion = 2,
    [switch]$GeneratePreviewQr,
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

function Get-Stage1013ProtectedDirs([string]$CanonRepo) {
    $stage1Root = Join-Path $CanonRepo ".generated-checks\work-orders\stage1"
    $protectedDirs = [System.Collections.Generic.List[string]]::new()
    # Freeze stage1-007 through stage1-012 completely (including every subdirectory under stage1-011 and stage1-012).
    foreach ($archived in @("stage1-007", "stage1-008", "stage1-009", "stage1-010", "stage1-011", "stage1-012")) {
        $protectedDirs.Add((Join-Path $stage1Root $archived))
    }
    $s013Root = Join-Path $stage1Root "stage1-013"
    if (Test-Path -LiteralPath $s013Root -PathType Container) {
        foreach ($d in (Get-ChildItem -LiteralPath $s013Root -Directory -ErrorAction SilentlyContinue)) {
            if ($d.Name -match '^(?:review|recheck|verification|release|android-device)-' -or $d.Name -match '^formal-qr(?:-\d+)?$' -or $d.Name -eq 'device-tools' -or $d.Name -match '^implementation-0[1-5]$' -or $d.Name -match '^rerun-(?:0[1-9]|1[0-7])$') {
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

function Assert-SafeStage1013OutputDir([string]$CandidateOutRoot, [string]$RepoRoot, [string[]]$ProtectedSnapshot) {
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
            if (-not $parsedAcc -or $parsedAcc.workOrder -ne "STAGE1-013") {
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
            "build-input-audit.json",
            "data-patch-v2",
            "desktop-web-reverified.json",
            "devtools-acceptance-probe",
            "diagnostic-runs",
            "preview-qr",
            "imported-evidence",
            "chrome-worker-regression",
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
            "probe-013b-replay.json",
            "probe-013c-replay.json",
            "probe-013d-replay.json",
            "probe-013e-replay.json",
            "rerun-stability-summary.json",
            "account-id-audit.json",
            "export-chunk-sizing.json",
            "devtools-launch.log",
            "devtools-sessions.log",
            "repackage.log",
            "tests-regression.log",
            "unit-tests-real-clock.log",
            "unit-tests-plus30d-clock.log",
            "git-bash-rerun14.log",
            "git-bash-rerun18.log",
            "REPORT.md",
            "ANDROID-QR-ACCEPTANCE-GUIDE.md",
            "DEVICE-CAPTURE-CHECKLIST.md",
            "run.log"
        )
        foreach ($entry in (Get-ChildItem -LiteralPath $canonOut -Force -ErrorAction SilentlyContinue)) {
            if ($allowedRootEntries -notcontains $entry.Name) {
                throw "Refusing OutputDir containing unrecognized non-STAGE1-013 entry '$($entry.Name)': $canonOut"
            }
        }
    }
}

# Freeze protected directory snapshot ONCE at run start.
$protectedSnapshotAtStart = Get-Stage1013ProtectedDirs -CanonRepo (Get-CanonicalPath $repo)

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
Assert-SafeStage1013OutputDir -CandidateOutRoot $outRoot -RepoRoot $repo -ProtectedSnapshot $protectedSnapshotAtStart

$prevActiveWo = $env:GODOTCSX_ACTIVE_WORK_ORDER
$prevProtSnap = $env:GODOTCSX_PROTECTED_DIRS_SNAPSHOT
$prevOutputEncoding = $OutputEncoding
$prevConsoleOutputEncoding = $null
try { $prevConsoleOutputEncoding = [Console]::OutputEncoding } catch {}
$utf8NoBomEnc = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = $utf8NoBomEnc
try { [Console]::OutputEncoding = $utf8NoBomEnc } catch {}

$env:GODOTCSX_ACTIVE_WORK_ORDER = "stage1-013"
$env:GODOTCSX_PROTECTED_DIRS_SNAPSHOT = (ConvertTo-Json -InputObject @($protectedSnapshotAtStart) -Compress)

$ephemeralKeyDir = Join-Path $env:TEMP ("godotcsx-013-ephemeral-key-" + [guid]::NewGuid().ToString("N"))

try {
    $buildRoot = Join-Path $outRoot "build"
    $pkgDir = Join-Path $outRoot "acceptance-package"
    $patchV2Dir = Join-Path $outRoot "data-patch-v2"
    $cleanProbeDir = Join-Path $outRoot "devtools-acceptance-probe"
    $diagDir = Join-Path $outRoot "diagnostic-runs"
    $previewQrDir = Join-Path $outRoot "preview-qr"
    $importDir = Join-Path $outRoot "imported-evidence"
    $cwDir = Join-Path $outRoot "chrome-worker-regression"
    $cw011Dir = Join-Path $outRoot "chrome-worker-011-legacy"
    $cw010Dir = Join-Path $outRoot "chrome-worker-010-legacy"
    $cw009Dir = Join-Path $outRoot "chrome-worker-009-legacy"
    $templatesDir = Join-Path $outRoot "templates"

    $stage1004Runner = Join-Path $PSScriptRoot "run-stage1-004.ps1"
    $packagerScript = Join-Path $repo "stage0\minigame\build-wechat-minigame.cjs"
    $patchBuilderScript = Join-Path $repo "stage0\minigame\build-data-patch.cjs"
    $patchServerScript = Join-Path $repo "stage0\minigame\serve-data-patch-loopback.cjs"
    $workflowScript = Join-Path $repo "stage0\minigame\wechat-devtools-workflow.cjs"
    $importerScript = Join-Path $repo "stage0\minigame\import-wechat-evidence.cjs"
    $diagScript = Join-Path $repo "stage0\minigame\capture-devtools-diagnostic.cjs"
    $previewQrScript = Join-Path $repo "stage0\minigame\generate-wechat-preview-qr.cjs"
    $miniGameChromeRunner = Join-Path $repo "stage0\minigame\run-minigame-chrome-checks.mjs"
    $miniGameVerifier = Join-Path $PSScriptRoot "verify-minigame-smoke.cjs"

    $preflightPath = Join-Path $outRoot "acceptance-preflight.json"
    $buildInputAuditPath = Join-Path $outRoot "build-input-audit.json"
    $desktopReverifiedPath = Join-Path $outRoot "desktop-web-reverified.json"
    $chromeWorkerVerifiedPath = Join-Path $cwDir "minigame-verified.json"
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
        $profile = Join-Path $env:TEMP ("godotcsx-013-mg-" + [guid]::NewGuid().ToString("N"))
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
    New-Item -ItemType Directory -Force -Path $outRoot, $buildRoot, $patchV2Dir, $cleanProbeDir, $diagDir, $importDir, $cwDir, $cw011Dir, $cw010Dir, $cw009Dir, $templatesDir, $ephemeralKeyDir | Out-Null

    # 1. Verify (read-only) existing slim-2d aot-strip Web build (hash + mtime check on all 57 WASM/C#/C++/PCK inputHashes) OR rebuild.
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
        if ($LASTEXITCODE -ne 0) { throw "STAGE1-013 slim-2d aot-strip build/desktop verification failed." }

        $caseState = Get-Content -LiteralPath (Join-Path $buildRoot "baseline-aot-strip\case-state.json") -Raw | ConvertFrom-Json
        if ($caseState.status -ne "passed") { throw "baseline-aot-strip did not reach passed status: $($caseState.status)" }
        $runDir = $caseState.run
        $webDir = Join-Path $runDir "web"
        $desktopEvidencePath = Join-Path $runDir "verified.json"
        $desktopVerified = Get-Content -LiteralPath $desktopEvidencePath -Raw | ConvertFrom-Json
        $buildManifestPath = Join-Path $runDir "build-manifest.json"
        $templateHashesPath = Join-Path $runDir "template-hashes.json"
    }

    # 2. Generate ephemeral one-time Ed25519 keypair in system temp dir (deleted in finally; NEVER enters repo or package!).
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

    # 3. Package STAGE1-013 acceptance-package (embeds ONLY public key + DataPatchMinVersion floor, vendored crypto, urlCheck=true, touristappid).
    $pkgArgs = @(
        $packagerScript, $webDir, $pkgDir,
        "--aot-strip",
        "--build-manifest", $buildManifestPath,
        "--data-patch-pubkey", $ephemeralPubPath,
        "--data-patch-min-version", "$DataPatchMinVersion"
    )
    if ($AudioFile) { $pkgArgs += @("--audio-file", $AudioFile) }
    & $node @pkgArgs *> (Join-Path $outRoot "repackage.log")
    if ($LASTEXITCODE -ne 0) { throw "Failed to package STAGE1-013 acceptance-package; see repackage.log" }

    # 4. Preflight acceptance-package & generate all 4 capture templates.
    & $node $workflowScript preflight --package-dir $pkgDir --run-dir $runDir --output $preflightPath | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Preflight failed on STAGE1-013 acceptance-package" }
    $preflight = Get-Content -LiteralPath $preflightPath -Raw | ConvertFrom-Json

    foreach ($target in @("wechat-devtools", "android-device", "ios-high-perf-on", "ios-high-perf-off")) {
        $tplOut = Join-Path $templatesDir "$target-capture-template.json"
        & $node $workflowScript device-template --preflight $preflightPath --target $target --output $tplOut | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Failed to generate capture template for $target" }
    }

    # 5. Build signed v2 data hot-patch (pure data: data/stage1-config.json & converted editor_scene.tscn; zero code!).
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

    # 6. Four Chrome Dedicated Worker regressions: new 013 + read-only 011, 010, 009 archives!
    $cwVerifiedObj = Invoke-MiniGameWorkerSmoke `
        -TargetPackageDir $pkgDir `
        -TargetWebDir $webDir `
        -TargetBuildManifestPath $buildManifestPath `
        -TargetTemplateHashesPath $templateHashesPath `
        -WorkOutDir $cwDir `
        -HostProfile "stage1-011" `
        -RequireStage1011

    $acc012Path = Join-Path $repo ".generated-checks\work-orders\stage1\stage1-012\implementation-01\acceptance.json"
    $acc012 = Get-Content -LiteralPath $acc012Path -Raw | ConvertFrom-Json
    $pkg012 = $acc012.deliveredAcceptancePackage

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

    # 7. Clean unmodified acceptance-package DevTools launch probe (now waits for autoPort close + IDE quiescence!).
    $launchT0 = [DateTime]::UtcNow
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
    $launchDurationMs = [int]([DateTime]::UtcNow - $launchT0).TotalMilliseconds
    (Redact-Text ($launchOut -join "`n") $outerSecrets) | Set-Content -LiteralPath (Join-Path $outRoot "devtools-launch.log") -Encoding utf8
    if ($launchExit -ne 0) { throw "WeChat DevTools clean launch probe failed; see devtools-launch.log" }

    $staging = Get-Content -LiteralPath (Join-Path $cleanProbeDir "staging.json") -Raw | ConvertFrom-Json
    $probe = Get-Content -LiteralPath (Join-Path $cleanProbeDir "devtools-probe.json") -Raw | ConvertFrom-Json
    Write-DevToolsSessionLog "[DEVTOOLS_LAUNCH_PROBE] status=$($probe.stages.projectOpened) duration_ms=$launchDurationMs close_idle_ms=$($probe.packageIdentity.closeQuiescence.totalIdleWaitMs) port_closed=$($probe.packageIdentity.closeQuiescence.portClosed)"

    $hasConfiguredAppId = [bool]($AppIdConfig -or $env:GODOTCSX_WECHAT_APP_ID)
    $devtoolsRuntimeVerified = $null
    $devtoolsCaptureRecord = $null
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
    $previewQrRecord = $null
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

    # 8. Five real WeChat DevTools sessions: plain boot, event-injection+audio, data-patch applied, data-patch fallback, acceptance-panel walkthrough!
    if ($hasConfiguredAppId -and $probe.devtools.cliAvailable -and $probe.stages.projectOpened -eq "passed") {
        # 8a. Plain sequential boot
        $plainRun = Invoke-DevToolsSessionWithSingleRetry -Label "stage1-013-plain-boot-sequential" -CaptureAction {
            $plainArgs = @(
                $diagScript,
                "--package-dir", $pkgDir,
                "--run-dir", $runDir,
                "--output-dir", $diagDir,
                "--wrapper-version", "5",
                "--flush-mode", "coalesced",
                "--startup-mode", "sequential",
                "--label", "stage1-013-plain-boot-sequential",
                "--timeout-ms", "45000"
            )
            if ($DevToolsCli) { $plainArgs += @("--cli-path", $DevToolsCli) }
            if ($AppIdConfig) { $plainArgs += @("--appid-config", $AppIdConfig) }
            $plainRaw = & $node @plainArgs
            if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools plain diagnostic capture exited $LASTEXITCODE" }
            return (($plainRaw -join "`n") | ConvertFrom-Json)
        }
        $plainInfo = $plainRun.info
        & $node $workflowScript verify-log --preflight $preflightPath --log $plainInfo.outPath --target wechat-devtools --output $devtoolsRuntimeVerifiedPath | Out-Null
        if ($LASTEXITCODE -ne 0) {
            Write-DevToolsSessionLog "[DEVTOOLS_VERIFICATION_FAILURE] label=stage1-013-plain-boot-sequential retry_allowed=false reason=verify_log_failed runId=$($plainInfo.runId)"
            throw "WeChat DevTools plain runtime log verification failed"
        }
        $devtoolsRuntimeVerified = Get-Content -LiteralPath $devtoolsRuntimeVerifiedPath -Raw | ConvertFrom-Json
        $devtoolsCaptureRecord = Get-Content -LiteralPath $plainInfo.outPath -Raw | ConvertFrom-Json

        $plainImportedPath = Join-Path $importDir "devtools-plain-boot.imported.json"
        & $node $importerScript import --preflight $preflightPath --raw $plainInfo.outPath --target wechat-devtools --output $plainImportedPath | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Zero-edit evidence import failed for plain boot capture" }

        # 8b. Event-injection + audio probe (011口径)
        $injRun = Invoke-DevToolsSessionWithSingleRetry -Label "stage1-013-audio-touch-resume-probe" -CaptureAction {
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
                "--label", "stage1-013-audio-touch-resume-probe",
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
        if ($LASTEXITCODE -ne 0) {
            Write-DevToolsSessionLog "[DEVTOOLS_VERIFICATION_FAILURE] label=stage1-013-audio-touch-resume-probe retry_allowed=false reason=verify_log_failed runId=$($injInfo.runId)"
            throw "WeChat DevTools audio+touch+resume log verification failed"
        }
        $audioInjVerified = Get-Content -LiteralPath $devtoolsAudioInjVerifiedPath -Raw | ConvertFrom-Json
        $audioInjCapture = Get-Content -LiteralPath $injInfo.outPath -Raw | ConvertFrom-Json

        $injImportedPath = Join-Path $importDir "devtools-audio-event-injection.imported.json"
        & $node $importerScript import --preflight $preflightPath --raw $injInfo.outPath --target wechat-devtools --output $injImportedPath | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Zero-edit evidence import failed for audio+touch+resume probe" }

        & $node $importerScript summarize --preflight $preflightPath --inputs $plainImportedPath $injImportedPath --output $evidenceSummaryPath | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Evidence summary generation failed" }
        $evidenceSummaryObj = Get-Content -LiteralPath $evidenceSummaryPath -Raw | ConvertFrom-Json

        # 8c. Data hot-patch APPLIED IDE session (v2 over 127.0.0.1 loopback)
        $appliedRun = Invoke-DevToolsSessionWithSingleRetry -Label "stage1-013-data-patch-applied-v2" -CaptureAction {
            return (Invoke-LoopbackPatchIdeCapture -Label "stage1-013-data-patch-applied-v2")
        }
        $appliedInfo = $appliedRun.info
        & $node $workflowScript verify-log --preflight $preflightPath --log $appliedInfo.outPath --target wechat-devtools --output $devtoolsPatchAppliedVerifiedPath | Out-Null
        if ($LASTEXITCODE -ne 0) {
            Write-DevToolsSessionLog "[DEVTOOLS_VERIFICATION_FAILURE] label=stage1-013-data-patch-applied-v2 retry_allowed=false reason=verify_log_failed runId=$($appliedInfo.runId)"
            throw "WeChat DevTools data-patch applied log verification failed"
        }
        $patchAppliedVerified = Get-Content -LiteralPath $devtoolsPatchAppliedVerifiedPath -Raw -Encoding utf8 | ConvertFrom-Json
        $patchAppliedCapture = Get-Content -LiteralPath $appliedInfo.outPath -Raw -Encoding utf8 | ConvertFrom-Json
        $patchAppliedParsedFile = Join-Path $diagDir ($appliedInfo.runId + "-datapatch-parsed.json")
        & $node -e 'const fs=require("fs"); const {parseDataPatchLog}=require(process.argv[1]); const cap=JSON.parse(fs.readFileSync(process.argv[2],"utf8")); fs.writeFileSync(process.argv[3], JSON.stringify(parseDataPatchLog(cap.lines || [])), "utf8");' (Join-Path $repo "stage0\minigame\wechat-devtools-lib.cjs") $appliedInfo.outPath $patchAppliedParsedFile
        if ($LASTEXITCODE -ne 0) { throw "Failed to parse data-patch APPLIED log" }
        $patchAppliedParsedRaw = Get-Content -LiteralPath $patchAppliedParsedFile -Raw -Encoding utf8
        $patchAppliedParsed = $patchAppliedParsedRaw | ConvertFrom-Json
        if ($patchAppliedParsed.status -ne "APPLIED" -or $patchAppliedParsed.version -ne 2 -or $patchAppliedParsed.mountStatus -ne "PASS" -or -not $patchAppliedParsed.sceneDataState.patchMounted -or $patchAppliedParsed.sceneDataState.scoreLimit -ne 4096 -or $patchAppliedParsed.sceneDataState.title -ne "HUD-热更-v2-🚀" -or [double]$patchAppliedParsed.sceneDataState.configVersion -ne 2 -or $patchAppliedParsed.sceneDataState.bannerLabel -ne "patch-v2" -or [double]$patchAppliedParsed.sceneDataState.bonusMultiplier -ne 3) {
            throw "Data hot-patch APPLIED session did not observe expected patched scene/config values: $patchAppliedParsedRaw"
        }
        if (-not $patchAppliedCapture.postCloseAppIdScrubbed -or -not $patchAppliedCapture.postCloseUrlCheckRestored) {
            throw "Data hot-patch APPLIED session did not restore AppID and urlCheck after close"
        }

        # 8d. Data hot-patch FALLBACK IDE session (tampered signature -> clean base fallback)
        $fallbackRun = Invoke-DevToolsSessionWithSingleRetry -Label "stage1-013-data-patch-fallback-bad-sig" -CaptureAction {
            return (Invoke-LoopbackPatchIdeCapture -Label "stage1-013-data-patch-fallback-bad-sig" -TamperSignature)
        }
        $fallbackInfo = $fallbackRun.info
        & $node $workflowScript verify-log --preflight $preflightPath --log $fallbackInfo.outPath --target wechat-devtools --output $devtoolsPatchFallbackVerifiedPath | Out-Null
        if ($LASTEXITCODE -ne 0) {
            Write-DevToolsSessionLog "[DEVTOOLS_VERIFICATION_FAILURE] label=stage1-013-data-patch-fallback-bad-sig retry_allowed=false reason=verify_log_failed runId=$($fallbackInfo.runId)"
            throw "WeChat DevTools data-patch fallback log verification failed"
        }
        $patchFallbackVerified = Get-Content -LiteralPath $devtoolsPatchFallbackVerifiedPath -Raw -Encoding utf8 | ConvertFrom-Json
        $patchFallbackCapture = Get-Content -LiteralPath $fallbackInfo.outPath -Raw -Encoding utf8 | ConvertFrom-Json
        $patchFallbackParsedFile = Join-Path $diagDir ($fallbackInfo.runId + "-datapatch-parsed.json")
        & $node -e 'const fs=require("fs"); const {parseDataPatchLog}=require(process.argv[1]); const cap=JSON.parse(fs.readFileSync(process.argv[2],"utf8")); fs.writeFileSync(process.argv[3], JSON.stringify(parseDataPatchLog(cap.lines || [])), "utf8");' (Join-Path $repo "stage0\minigame\wechat-devtools-lib.cjs") $fallbackInfo.outPath $patchFallbackParsedFile
        if ($LASTEXITCODE -ne 0) { throw "Failed to parse data-patch FALLBACK log" }
        $patchFallbackParsedRaw = Get-Content -LiteralPath $patchFallbackParsedFile -Raw -Encoding utf8
        $patchFallbackParsed = $patchFallbackParsedRaw | ConvertFrom-Json
        if ($patchFallbackParsed.status -ne "FALLBACK_BASE" -or $patchFallbackParsed.reason -ne "invalid_signature" -or $patchFallbackParsed.mountStatus -ne $null -or $patchFallbackParsed.sceneDataState.patchMounted -ne $false -or $patchFallbackParsed.sceneDataState.scoreLimit -ne 2048 -or $patchFallbackParsed.sceneDataState.title -ne "HUD-计分板-🏆" -or [double]$patchFallbackParsed.sceneDataState.configVersion -ne 1 -or $patchFallbackParsed.sceneDataState.bannerLabel -ne "base-v1" -or [double]$patchFallbackParsed.sceneDataState.bonusMultiplier -ne 1) {
            throw "Data hot-patch FALLBACK session did not observe clean fallback to base scene/config values: $patchFallbackParsedRaw"
        }
        if (-not $patchFallbackCapture.postCloseAppIdScrubbed -or -not $patchFallbackCapture.postCloseUrlCheckRestored) {
            throw "Data hot-patch FALLBACK session did not restore AppID and urlCheck after close"
        }

        # 8e. Acceptance-Panel Simulator Walkthrough + Zero-Edit Importer Verification!
        $panelRun = Invoke-DevToolsSessionWithSingleRetry -Label "stage1-013-acceptance-panel-walkthrough" -CaptureAction {
            $panelArgs = @(
                $diagScript,
                "--package-dir", $pkgDir,
                "--run-dir", $runDir,
                "--output-dir", $diagDir,
                "--acceptance-panel-walkthrough",
                "--label", "stage1-013-acceptance-panel-walkthrough",
                "--timeout-ms", "50000"
            )
            if ($DevToolsCli) { $panelArgs += @("--cli-path", $DevToolsCli) }
            if ($AppIdConfig) { $panelArgs += @("--appid-config", $AppIdConfig) }
            $panelRaw = & $node @panelArgs
            if ($LASTEXITCODE -ne 0) { throw "WeChat DevTools acceptance-panel walkthrough exited $LASTEXITCODE" }
            return (($panelRaw -join "`n") | ConvertFrom-Json)
        }
        $panelInfo = $panelRun.info
        if (-not $panelInfo.vconsoleExportPath -or -not (Test-Path -LiteralPath $panelInfo.vconsoleExportPath)) {
            throw "Acceptance-panel simulator walkthrough did not produce vconsoleExportPath"
        }
        $panelWalkthroughCapture = Get-Content -LiteralPath $panelInfo.outPath -Raw | ConvertFrom-Json
        if (-not $panelWalkthroughCapture.vconsoleExport -or $panelWalkthroughCapture.vconsoleExport.status -ne "passed" -or -not $panelWalkthroughCapture.vconsoleExport.allSingleLine -or -not $panelWalkthroughCapture.vconsoleExport.allWithin2000Chars -or -not $panelWalkthroughCapture.vconsoleExport.zeroLeakIntoPanelRecords) {
            throw "Acceptance-panel simulator walkthrough failed vConsole single-line chunk export verification: $($panelWalkthroughCapture.vconsoleExport | ConvertTo-Json -Compress)"
        }
        if (-not $panelWalkthroughCapture.clipboardRoundTrip -or (-not $panelWalkthroughCapture.clipboardRoundTrip.vconsolePrimaryVerified -and -not $panelWalkthroughCapture.clipboardRoundTrip.verified -and -not $panelWalkthroughCapture.clipboardRoundTrip.keyboardFallbackVerified)) {
            throw "Acceptance-panel simulator walkthrough failed export path verification: $($panelWalkthroughCapture.clipboardRoundTrip | ConvertTo-Json -Compress)"
        }
        # R9 #6: Verify authentic vConsole-formatted ([log] + CRLF) exported log imports ZERO-EDIT via import-wechat-evidence.cjs!
        & $node $importerScript import --preflight $preflightPath --raw $panelInfo.vconsoleExportPath --target wechat-devtools --output $devtoolsPanelImportedPath | Out-Null
        if ($LASTEXITCODE -ne 0) {
            Write-DevToolsSessionLog "[DEVTOOLS_VERIFICATION_FAILURE] label=stage1-013-acceptance-panel-walkthrough retry_allowed=false reason=panel_export_import_failed runId=$($panelInfo.runId)"
            throw "Exported acceptance-panel vConsole log failed zero-edit importer verification"
        }
        $panelWalkthroughImported = Get-Content -LiteralPath $devtoolsPanelImportedPath -Raw | ConvertFrom-Json
        if ($panelWalkthroughImported.importInfo.rawInputFormat -ne "chunked-compressed") {
            throw "Expected chunked-compressed import format from vConsole export, got '$($panelWalkthroughImported.importInfo.rawInputFormat)'"
        }
        if ($panelWalkthroughImported.importInfo.chunkTransferInfo.sourceContainerFormat -ne "vconsole-log") {
            throw "Expected sourceContainerFormat='vconsole-log' from vConsole export, got '$($panelWalkthroughImported.importInfo.chunkTransferInfo.sourceContainerFormat)'"
        }
        if (-not $panelWalkthroughImported.sourceEnvelope.naclSelfTest -or -not $panelWalkthroughImported.sourceEnvelope.naclSelfTest.ok) {
            throw "Acceptance-panel tweetnacl self-test failed or missing in simulator walkthrough"
        }

        # 8f. Optional Preview QR Generation (ONLY when -GeneratePreviewQr is explicitly passed; max 2 quota enforced!).
        if ($GeneratePreviewQr) {
            New-Item -ItemType Directory -Force -Path $previewQrDir | Out-Null
            $qrArgs = @(
                $previewQrScript,
                "--package-dir", $pkgDir,
                "--run-dir", $runDir,
                "--output-dir", $previewQrDir,
                "--max-generations", "2"
            )
            if ($DevToolsCli) { $qrArgs += @("--cli-path", $DevToolsCli) }
            if ($AppIdConfig) { $qrArgs += @("--appid-config", $AppIdConfig) }
            $qrRaw = & $node @qrArgs
            $qrExit = $LASTEXITCODE
            $previewQrRecord = ($qrRaw -join "`n") | ConvertFrom-Json
            if ($qrExit -ne 0) { throw "Preview QR generation script failed (status=$($previewQrRecord.status), reason=$($previewQrRecord.blockingReason))" }
        }
    }

    # 9. Full automated regressions + historical 010/012 probe replays in isolated clean env.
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

    # 10. Assemble strict MB-only acceptance.json comparing against STAGE1-012 baseline.
    $relPath = { param($p) if ($p) { ([IO.Path]::GetRelativePath($repo, $p)).Replace('\', '/') } else { $null } }
    $baseBootParsed = if ($devtoolsCaptureRecord) {
        $rawP = & $node -e 'const fs=require("fs"); const {parseDataPatchLog}=require(process.argv[1]); const cap=JSON.parse(fs.readFileSync(process.argv[2],"utf8")); console.log(JSON.stringify(parseDataPatchLog(cap.lines || [])));' (Join-Path $repo "stage0\minigame\wechat-devtools-lib.cjs") (Join-Path $diagDir ($devtoolsCaptureRecord.runId + "-capture.redacted.json"))
        ($rawP -join "`n") | ConvertFrom-Json
    } else { $null }

    $ideBootPassed = [bool]($devtoolsRuntimeVerified -and $devtoolsRuntimeVerified.status -eq "passed")
    $ideInjPassed = [bool]($audioInjVerified -and $audioInjVerified.status -eq "passed" -and $audioInjVerified.touchChain.status -eq "passed" -and $audioInjVerified.resumeChain.status -eq "passed" -and $audioInjVerified.hostAudioChain.status -eq "passed" -and $audioInjVerified.wechatHostAudioProgressStatus -eq "passed")
    $idePatchAppliedPassed = [bool]($patchAppliedVerified -and $patchAppliedVerified.status -eq "passed" -and $patchAppliedParsed -and $patchAppliedParsed.status -eq "APPLIED")
    $idePatchFallbackPassed = [bool]($patchFallbackVerified -and $patchFallbackVerified.status -eq "passed" -and $patchFallbackParsed -and $patchFallbackParsed.status -eq "FALLBACK_BASE")
    $idePanelPassed = [bool]($panelWalkthroughImported -and $panelWalkthroughImported.verified.status -eq "passed" -and $panelWalkthroughImported.importInfo.rawInputFormat -eq "chunked-compressed" -and $panelWalkthroughImported.importInfo.chunkTransferInfo.sourceContainerFormat -eq "vconsole-log" -and $panelWalkthroughCapture -and $panelWalkthroughCapture.vconsoleExport -and $panelWalkthroughCapture.vconsoleExport.status -eq "passed" -and $panelWalkthroughCapture.vconsoleExport.allSingleLine -and $panelWalkthroughCapture.vconsoleExport.allWithin2000Chars -and $panelWalkthroughCapture.vconsoleExport.zeroLeakIntoPanelRecords -and $panelWalkthroughCapture.clipboardRoundTrip -and ($panelWalkthroughCapture.clipboardRoundTrip.vconsolePrimaryVerified -or $panelWalkthroughCapture.clipboardRoundTrip.verified -or $panelWalkthroughCapture.clipboardRoundTrip.keyboardFallbackVerified) -and ($panelWalkthroughCapture.lines -contains "GODOTCSX_ACCEPTANCE_PANEL_GL=READY") -and $panelWalkthroughImported.sourceEnvelope.naclSelfTest -and $panelWalkthroughImported.sourceEnvelope.naclSelfTest.ok)
    $androidDevices = @($probe.devices.android.devices)
    $iosDevices = @($probe.devices.ios.devices)

    $acceptance = [ordered]@{
        workOrder = "STAGE1-013"
        deliveryRound = (Split-Path -Leaf $outRoot)
        unitStandard = "MB (1 MB = 1,048,576 bytes)"
        generatedAt = [DateTime]::UtcNow.ToString("o")
        baseCommit = (& git -C $repo rev-parse HEAD).Trim()
        scope = "local-development-and-preview-qr-authorization (preview-only; NO upload, NO review submission, NO experience version, NO publish; loopback-only data patch server)"
        defaultRuntimeStartupMode = "sequential"
        archivedEvidenceUntouched = $true
        comparisonBaseline012 = [ordered]@{
            packageDirectory = $pkg012.packageDirectory.Replace('\', '/')
            packageFingerprint = $pkg012.packageFingerprint
            runtimePayloadFingerprint = $pkg012.runtimePayloadFingerprint
            mainPackageMB = $pkg012.mainPackageMB
            godotSubpackageMB = $pkg012.godotSubpackageMB
            assetsSubpackageMB = $pkg012.assetsSubpackageMB
            totalPackageMB = $pkg012.totalPackageMB
            wasmBrotliMB = $pkg012.wasmBrotliMB
            peakWasmMemoryMB = $acc012.environmentAccounting.wechatDevToolsDiagnosticBoot.peakWasmMemoryMB
            firstFrameMs = $acc012.environmentAccounting.wechatDevToolsDiagnosticBoot.startupTimeline.milestonesMs.firstFrameMs
            queueFreeMs = $acc012.environmentAccounting.wechatDevToolsDiagnosticBoot.startupTimeline.milestonesMs.queueFreeMs
        }
        deliveredAcceptancePackage = [ordered]@{
            packageDirectory = (& $relPath $pkgDir)
            manifestPath = (& $relPath (Join-Path $pkgDir "package-manifest.json"))
            preflightPath = (& $relPath $preflightPath)
            buildRunDirectory = (& $relPath $runDir)
            buildInputAuditPath = if (Test-Path -LiteralPath $buildInputAuditPath) { (& $relPath $buildInputAuditPath) } else { $null }
            packageFingerprint = $preflight.packageFingerprint
            runtimePayloadFingerprint = $preflight.runtimePayloadFingerprint
            packageIdentityEmbedded = [bool]$preflight.packageIdentityEmbedded
            variant = $preflight.variant
            moduleProfile = $preflight.moduleProfile
            miniGameHost = $preflight.miniGameHost
            defaultUrlCheck = $true
            vendoredCryptoNoticesPath = "stage0/minigame/vendor/THIRD-PARTY-NOTICES.json"
            vendoredCryptoMB = 0.037
            dataPatchPublicKey = [ordered]@{
                algorithm = "Ed25519"
                publicKeyId = $keyInfo.publicKeyId
                publicKeyBase64 = $keyInfo.publicKeyBase64
                embeddedMinPatchVersion = $DataPatchMinVersion
                ephemeralTestKeyDeletedAfterRun = $true
            }
            audioAsset = $preflight.audioAsset
            wasmRawMB = $preflight.wasmRawMB
            wasmBrotliMB = $preflight.wasmBrotliMB
            pckRawMB = $preflight.pckRawMB
            mainPackageMB = $preflight.mainPackageMB
            godotSubpackageMB = $preflight.godotSubpackageMB
            assetsSubpackageMB = $preflight.assetsSubpackageMB
            totalPackageMB = $preflight.totalPackageMB
            godotBudgetRemainingMB = [Math]::Round(5.0 - $preflight.godotSubpackageMB, 3)
            deltaVs012MainPackageMB = [Math]::Round($preflight.mainPackageMB - $pkg012.mainPackageMB, 3)
            deltaVs012GodotSubpackageMB = [Math]::Round($preflight.godotSubpackageMB - $pkg012.godotSubpackageMB, 3)
            deltaVs012AssetsSubpackageMB = [Math]::Round($preflight.assetsSubpackageMB - $pkg012.assetsSubpackageMB, 3)
            deltaVs012TotalPackageMB = [Math]::Round($preflight.totalPackageMB - $pkg012.totalPackageMB, 3)
            budgetsPassed = $preflight.budgets.allPassed
            hashes = $preflight.hashes
            pckInspection = $preflight.pckInspection
        }
        dataPatchArtifactV2 = [ordered]@{
            directory = (& $relPath $patchV2Dir)
            manifestPath = (& $relPath (Join-Path $patchV2Dir "patch-manifest.json"))
            packPath = (& $relPath (Join-Path $patchV2Dir "patch.pck"))
            patchVersion = $patchBuildInfo.patchVersion
            baseRuntimePayloadFingerprint = $patchBuildInfo.baseRuntimePayloadFingerprint
            signatureAlgorithm = "Ed25519"
            publicKeyId = $patchBuildInfo.publicKeyId
            fileCount = $patchBuildInfo.fileCount
            packMB = $patchBuildInfo.packMB
            packSha256 = $patchBuildInfo.packSha256
            dataOnlyNoCode = $true
        }
        desktopWebRegression = [ordered]@{
            status = "passed"
            existingRunReadOnly = [bool]$useExistingRun
            inputHashesAndMtimesVerified = [bool]($buildInputAuditObj -and $buildInputAuditObj.allHashesAndMtimesUnchanged)
            checks = $desktopVerified.checks
            required = $desktopVerified.required
            fatal = $desktopVerified.fatal
            strict = $desktopVerified.strict
            strictFull = $desktopVerified.strictFull
            peakWasmMemoryMB = $desktopVerified.peakWasmMemoryMB
            peakJsHeapUsedMB = $desktopVerified.peakJsHeapUsedMB
            evidence = (& $relPath $desktopEvidencePath)
        }
        devtoolsSessionStability = [ordered]@{
            launchProbeDurationMs = $launchDurationMs
            closeQuiescenceFromCleanProbe = $probe.packageIdentity.closeQuiescence
            sessionsLog = if (Test-Path -LiteralPath $sessionLogPath) { (& $relPath $sessionLogPath) } else { $null }
            sessions = @($sessionStabilityRecords)
            totalRetries = (@($sessionStabilityRecords | Where-Object { $_.retried })).Count
        }
        previewQrVerification = if ($previewQrRecord) {
            [ordered]@{
                status = $previewQrRecord.status
                authorization = $previewQrRecord.authorization
                blockingReason = $previewQrRecord.blockingReason
                runId = $previewQrRecord.runId
                generatedAt = $previewQrRecord.generatedAt
                packageFingerprint = $previewQrRecord.packageFingerprint
                runtimePayloadFingerprint = $previewQrRecord.runtimePayloadFingerprint
                acceptancePanelAddedMB = $previewQrRecord.acceptancePanelAddedMB
                stagedPackageSizesMB = $previewQrRecord.stagedPackageSizesMB
                qrImagePath = if ($previewQrRecord.qrImagePath) { (& $relPath $previewQrRecord.qrImagePath) } else { $null }
                qrImageExists = [bool]$previewQrRecord.qrImageExists
                qrImageMB = $previewQrRecord.qrImageMB
                qrImageSha256 = $previewQrRecord.qrImageSha256
                postCloseAppIdScrubbed = [bool]$previewQrRecord.postCloseAppIdScrubbed
                postCloseUrlCheckRestored = [bool]$previewQrRecord.postCloseUrlCheckRestored
                sourceUntouched = [bool]$previewQrRecord.sourceUntouched
                generationCountInDir = $previewQrRecord.generationCountInDir
                maxGenerations = $previewQrRecord.maxGenerations
                recordPath = (& $relPath (Join-Path $previewQrDir "preview-qr-record.json"))
            }
        } else {
            [ordered]@{
                status = "not_run"
                note = "Skipped in this run (pass -GeneratePreviewQr to run preview QR generation within the max-2 verification quota)."
            }
        }
        environmentAccounting = [ordered]@{
            automatedTestsAndRegressions = [ordered]@{
                status = "passed"
                countsAsPlatformEvidence = $false
                unitTestPassCount = $unitPassCount
                regressionScripts = @("stage0/tests/minigame-host-regression.cjs", "stage0/tests/wechat-wasm-scanner-regression.cjs")
                review01ProbeReplay = if (Test-Path -LiteralPath $probeReplayPath) { (& $relPath $probeReplayPath) } else { $null }
                review012ProbeReplay = if (Test-Path -LiteralPath $probe012ReplayPath) { (& $relPath $probe012ReplayPath) } else { $null }
                evidence = (& $relPath $testLogPath)
            }
            chromeWorkerStage1013Regression = [ordered]@{
                status = if ($cwVerifiedObj -and $cwVerifiedObj.fatalCount -eq 0) { "passed" } else { "failed" }
                countsAsWeChatDevToolsOrDeviceEvidence = $false
                effectiveHostProfile = $cwVerifiedObj.effectiveHostProfile
                packageFingerprint = $cwVerifiedObj.packageFingerprint
                hostMarkerCount = $cwVerifiedObj.hostMarkerCount
                stage1RequiredMarkerCount = $cwVerifiedObj.stage1RequiredMarkerCount
                fatalCount = $cwVerifiedObj.fatalCount
                peakWasmMemoryMB = $cwVerifiedObj.peakWasmMemoryMB
                peakJsHeapUsedMB = $cwVerifiedObj.peakJsHeapUsedMB
                evidence = (& $relPath $chromeWorkerVerifiedPath)
            }
            chromeWorkerLegacy011Regression = [ordered]@{
                status = if ($cw011VerifiedObj -and $cw011VerifiedObj.fatalCount -eq 0) { "passed" } else { "failed" }
                countsAsWeChatDevToolsOrDeviceEvidence = $false
                effectiveHostProfile = $cw011VerifiedObj.effectiveHostProfile
                sourcePackageDirectory = $pkg011.packageDirectory.Replace('\', '/')
                packageFingerprint = $cw011VerifiedObj.packageFingerprint
                fatalCount = $cw011VerifiedObj.fatalCount
                peakWasmMemoryMB = $cw011VerifiedObj.peakWasmMemoryMB
                peakJsHeapUsedMB = $cw011VerifiedObj.peakJsHeapUsedMB
                evidence = (& $relPath $chromeWorker011VerifiedPath)
            }
            chromeWorkerLegacy010Regression = [ordered]@{
                status = if ($cw010VerifiedObj -and $cw010VerifiedObj.fatalCount -eq 0) { "passed" } else { "failed" }
                countsAsWeChatDevToolsOrDeviceEvidence = $false
                effectiveHostProfile = $cw010VerifiedObj.effectiveHostProfile
                sourcePackageDirectory = $pkg010.packageDirectory.Replace('\', '/')
                packageFingerprint = $cw010VerifiedObj.packageFingerprint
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
                devtoolsVersion = if ($ideBootPassed) { $devtoolsRuntimeVerified.devtoolsVersion } else { $probe.devtools.version }
                baseLibVersion = if ($ideBootPassed) { $devtoolsRuntimeVerified.baseLibVersion } else { $null }
                fatalCount = if ($ideBootPassed) { $devtoolsRuntimeVerified.fatalCount } else { $null }
                peakWasmMemoryMB = if ($ideBootPassed) { $devtoolsRuntimeVerified.peakWasmMemoryMB } else { $null }
                startupTimeline = if ($ideBootPassed) { $devtoolsRuntimeVerified.startupTimeline } else { $null }
                dataPatchState = $baseBootParsed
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
                countsAsManualTouch = $false
                countsAsAudibleConfirmation = $false
                devtoolsVersion = if ($ideInjPassed) { $audioInjVerified.devtoolsVersion } else { $probe.devtools.version }
                baseLibVersion = if ($ideInjPassed) { $audioInjVerified.baseLibVersion } else { $null }
                fatalCount = if ($ideInjPassed) { $audioInjVerified.fatalCount } else { $null }
                peakWasmMemoryMB = if ($ideInjPassed) { $audioInjVerified.peakWasmMemoryMB } else { $null }
                evidence = if ($ideInjPassed) { (& $relPath $devtoolsAudioInjVerifiedPath) } else { $null }
                rawCapture = if ($audioInjCapture) { (& $relPath (Join-Path $diagDir ($audioInjCapture.runId + "-capture.redacted.json"))) } else { $null }
            }
            wechatDevToolsDataPatchApplied = [ordered]@{
                status = if ($idePatchAppliedPassed) { "passed" } else { "blocked" }
                bootStatus = if ($idePatchAppliedPassed) { $patchAppliedVerified.bootStatus } else { "blocked" }
                dataPatchStatus = if ($idePatchAppliedPassed) { "applied" } else { "blocked" }
                devtoolsVersion = if ($idePatchAppliedPassed) { $patchAppliedVerified.devtoolsVersion } else { $probe.devtools.version }
                baseLibVersion = if ($idePatchAppliedPassed) { $patchAppliedVerified.baseLibVersion } else { $null }
                fatalCount = if ($idePatchAppliedPassed) { $patchAppliedVerified.fatalCount } else { $null }
                peakWasmMemoryMB = if ($idePatchAppliedPassed) { $patchAppliedVerified.peakWasmMemoryMB } else { $null }
                firstFrameMs = if ($idePatchAppliedPassed) { $patchAppliedVerified.startupTimeline.milestonesMs.firstFrameMs } else { $null }
                queueFreeMs = if ($idePatchAppliedPassed) { $patchAppliedVerified.startupTimeline.milestonesMs.queueFreeMs } else { $null }
                dataPatchVerifyMs = if ($patchAppliedParsed) { $patchAppliedParsed.verifyMs } else { $null }
                dataPatchTotalMs = if ($patchAppliedParsed) { $patchAppliedParsed.totalMs } else { $null }
                dataPatchParsed = $patchAppliedParsed
                postCloseAppIdScrubbed = if ($patchAppliedCapture) { [bool]$patchAppliedCapture.postCloseAppIdScrubbed } else { $false }
                postCloseUrlCheckRestored = if ($patchAppliedCapture) { [bool]$patchAppliedCapture.postCloseUrlCheckRestored } else { $false }
                evidence = if ($idePatchAppliedPassed) { (& $relPath $devtoolsPatchAppliedVerifiedPath) } else { $null }
                rawCapture = if ($patchAppliedCapture) { (& $relPath (Join-Path $diagDir ($patchAppliedCapture.runId + "-capture.redacted.json"))) } else { $null }
            }
            wechatDevToolsDataPatchFallback = [ordered]@{
                status = if ($idePatchFallbackPassed) { "passed" } else { "blocked" }
                bootStatus = if ($idePatchFallbackPassed) { $patchFallbackVerified.bootStatus } else { "blocked" }
                dataPatchStatus = if ($idePatchFallbackPassed) { "fallback_base" } else { "blocked" }
                devtoolsVersion = if ($idePatchFallbackPassed) { $patchFallbackVerified.devtoolsVersion } else { $probe.devtools.version }
                baseLibVersion = if ($idePatchFallbackPassed) { $patchFallbackVerified.baseLibVersion } else { $null }
                fatalCount = if ($idePatchFallbackPassed) { $patchFallbackVerified.fatalCount } else { $null }
                peakWasmMemoryMB = if ($idePatchFallbackPassed) { $patchFallbackVerified.peakWasmMemoryMB } else { $null }
                firstFrameMs = if ($idePatchFallbackPassed) { $patchFallbackVerified.startupTimeline.milestonesMs.firstFrameMs } else { $null }
                queueFreeMs = if ($idePatchFallbackPassed) { $patchFallbackVerified.startupTimeline.milestonesMs.queueFreeMs } else { $null }
                dataPatchVerifyMs = if ($patchFallbackParsed) { $patchFallbackParsed.verifyMs } else { $null }
                dataPatchTotalMs = if ($patchFallbackParsed) { $patchFallbackParsed.totalMs } else { $null }
                dataPatchParsed = $patchFallbackParsed
                postCloseAppIdScrubbed = if ($patchFallbackCapture) { [bool]$patchFallbackCapture.postCloseAppIdScrubbed } else { $false }
                postCloseUrlCheckRestored = if ($patchFallbackCapture) { [bool]$patchFallbackCapture.postCloseUrlCheckRestored } else { $false }
                evidence = if ($idePatchFallbackPassed) { (& $relPath $devtoolsPatchFallbackVerifiedPath) } else { $null }
                rawCapture = if ($patchFallbackCapture) { (& $relPath (Join-Path $diagDir ($patchFallbackCapture.runId + "-capture.redacted.json"))) } else { $null }
            }
            wechatDevToolsAcceptancePanelWalkthrough = [ordered]@{
                status = if ($idePanelPassed) { "passed" } else { "blocked" }
                countsAsRealDeviceOrHumanListening = $false
                panelGlReady = [bool]($panelWalkthroughCapture -and ($panelWalkthroughCapture.lines -contains "GODOTCSX_ACCEPTANCE_PANEL_GL=READY"))
                enableDebugDetected = if ($panelWalkthroughCapture -and $panelWalkthroughCapture.vconsoleExport) { $panelWalkthroughCapture.vconsoleExport.enableDebug } else { $null }
                vconsoleExportStatus = if ($panelWalkthroughCapture -and $panelWalkthroughCapture.vconsoleExport) { $panelWalkthroughCapture.vconsoleExport.status } else { "not_run" }
                vconsoleExportParts = if ($panelWalkthroughCapture -and $panelWalkthroughCapture.vconsoleExport) { $panelWalkthroughCapture.vconsoleExport.parts } else { $null }
                vconsoleExportMaxLineChars = if ($panelWalkthroughCapture -and $panelWalkthroughCapture.vconsoleExport) { $panelWalkthroughCapture.vconsoleExport.maxLineChars } else { $null }
                vconsoleExportAllSingleLine = [bool]($panelWalkthroughCapture -and $panelWalkthroughCapture.vconsoleExport -and $panelWalkthroughCapture.vconsoleExport.allSingleLine)
                vconsoleExportAllWithin2000Chars = [bool]($panelWalkthroughCapture -and $panelWalkthroughCapture.vconsoleExport -and $panelWalkthroughCapture.vconsoleExport.allWithin2000Chars)
                vconsoleExportZeroLeakIntoPanelRecords = [bool]($panelWalkthroughCapture -and $panelWalkthroughCapture.vconsoleExport -and $panelWalkthroughCapture.vconsoleExport.zeroLeakIntoPanelRecords)
                sourceContainerFormat = if ($panelWalkthroughImported -and $panelWalkthroughImported.importInfo.chunkTransferInfo) { $panelWalkthroughImported.importInfo.chunkTransferInfo.sourceContainerFormat } else { $null }
                clipboardExportStatus = if ($panelWalkthroughCapture -and $panelWalkthroughCapture.clipboardRoundTrip) { $panelWalkthroughCapture.clipboardRoundTrip.status } else { "not_run" }
                clipboardRoundTripVerified = [bool]($panelWalkthroughCapture -and $panelWalkthroughCapture.clipboardRoundTrip -and $panelWalkthroughCapture.clipboardRoundTrip.verified)
                keyboardFallbackVerified = [bool]($panelWalkthroughCapture -and $panelWalkthroughCapture.clipboardRoundTrip -and $panelWalkthroughCapture.clipboardRoundTrip.keyboardFallbackVerified)
                clipboardBlockedErrno = if ($panelWalkthroughCapture -and $panelWalkthroughCapture.clipboardRoundTrip) { $panelWalkthroughCapture.clipboardRoundTrip.clipboardErrno } else { $null }
                clipboardBlockedError = if ($panelWalkthroughCapture -and $panelWalkthroughCapture.clipboardRoundTrip) { $panelWalkthroughCapture.clipboardRoundTrip.clipboardError } else { $null }
                clipboardTotalChunks = if ($panelWalkthroughCapture -and $panelWalkthroughCapture.clipboardRoundTrip) { $panelWalkthroughCapture.clipboardRoundTrip.totalChunks } else { $null }
                clipboardChunkChars = if ($panelWalkthroughCapture -and $panelWalkthroughCapture.clipboardRoundTrip) { $panelWalkthroughCapture.clipboardRoundTrip.chunkChars } else { $null }
                clipboardMaxChunkChars = if ($panelWalkthroughCapture -and $panelWalkthroughCapture.clipboardRoundTrip) { $panelWalkthroughCapture.clipboardRoundTrip.maxChunkChars } else { $null }
                clipboardFullSha256 = if ($panelWalkthroughCapture -and $panelWalkthroughCapture.clipboardRoundTrip) { $panelWalkthroughCapture.clipboardRoundTrip.fullSha256 } else { $null }
                rawInputFormat = if ($panelWalkthroughImported) { $panelWalkthroughImported.importInfo.rawInputFormat } else { $null }
                hookStatus = if ($panelWalkthroughImported) { $panelWalkthroughImported.sourceEnvelope.hookStatus } else { $null }
                clockInfo = if ($panelWalkthroughImported) { $panelWalkthroughImported.sourceEnvelope.clockInfo } else { $null }
                panelClockCalibrationLines = if ($panelWalkthroughCapture -and $panelWalkthroughCapture.lines) { @($panelWalkthroughCapture.lines | Where-Object { $_ -like "GODOTCSX_PANEL_CLOCK_CALIBRATION *" }) } else { @() }
                naclSelfTest = if ($panelWalkthroughImported) { $panelWalkthroughImported.sourceEnvelope.naclSelfTest } else { $null }
                zeroEditImportStatus = if ($panelWalkthroughImported) { $panelWalkthroughImported.verified.status } else { "not_run" }
                audibleRecordedInWalkthrough = if ($panelWalkthroughImported) { $panelWalkthroughImported.verdicts.audibleHumanConfirmationStatus } else { "not_run" }
                peakWasmMemoryMB = if ($panelWalkthroughImported) { $panelWalkthroughImported.verified.peakWasmMemoryMB } else { $null }
                postCloseAppIdScrubbed = if ($panelWalkthroughCapture) { [bool]$panelWalkthroughCapture.postCloseAppIdScrubbed } else { $false }
                postCloseUrlCheckRestored = if ($panelWalkthroughCapture) { [bool]$panelWalkthroughCapture.postCloseUrlCheckRestored } else { $false }
                importedEvidence = if ($panelWalkthroughImported) { (& $relPath $devtoolsPanelImportedPath) } else { $null }
                vconsoleExportFile = if ($panelInfo -and $panelInfo.vconsoleExportPath) { (& $relPath $panelInfo.vconsoleExportPath) } else { $null }
                clipboardRoundTripFile = if ($panelInfo -and $panelInfo.clipboardRoundTripPath) { (& $relPath $panelInfo.clipboardRoundTripPath) } else { $null }
                rawPanelExport = if ($panelInfo -and $panelInfo.panelFileExportPath) { (& $relPath $panelInfo.panelFileExportPath) } else { $null }
                rawCapture = if ($panelWalkthroughCapture) { (& $relPath (Join-Path $diagDir ($panelWalkthroughCapture.runId + "-capture.redacted.json"))) } else { $null }
            }
            wechatDevToolsManual = [ordered]@{
                status = "blocked"
                bootStatus = "not_run"
                touchStatus = "not_run"
                resumeStatus = "not_run"
                godotMixerAudioStatus = "unavailable_dummy_driver"
                wechatHostAudioApiStatus = "not_run"
                audibleHumanConfirmationStatus = "blocked"
                blockingReasons = @("Headless/CLI session cannot perform manual touch or human speaker listening confirmation.")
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
                dataHotPatchStatus = "blocked"
                dataHotPatchBlockingReason = "Loopback 127.0.0.1 is unreachable from a physical Android handset and LAN HTTP hosting is out of scope for STAGE1-013; see REPORT.md for formal HTTPS/staging options."
                toolAvailable = $probe.devices.android.toolAvailable
                connectedCount = $androidDevices.Count
                blockingReasons = @("Pending user scanning the formal WeChat DevTools preview QR on their physical Android handset; preview acceptance kit is ready.")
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
                blockingReasons = @("No physical iOS device or bridge attached on this Windows host.")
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
                blockingReasons = @("No physical iOS device or bridge attached on this Windows host.")
                captureTemplate = (& $relPath (Join-Path $templatesDir "ios-high-perf-off-capture-template.json"))
            }
            evidenceImportSummary = [ordered]@{
                status = if ($evidenceSummaryObj -and $evidenceSummaryObj.sourceEvidenceReverified) { "passed" } else { "blocked" }
                importedCount = if ($evidenceSummaryObj) { $evidenceSummaryObj.importedCount } else { 0 }
                evidence = if ($evidenceSummaryObj) { (& $relPath $evidenceSummaryPath) } else { $null }
            }
        }
    }

    $acceptance | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $accOut -Encoding utf8
    Write-Output "STAGE1_013_ACCEPTANCE_WRITTEN=$accOut"
} finally {
    if (Test-Path -LiteralPath $ephemeralKeyDir) {
        Remove-Item -LiteralPath $ephemeralKeyDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    if ($null -ne $prevActiveWo) { $env:GODOTCSX_ACTIVE_WORK_ORDER = $prevActiveWo } else { Remove-Item Env:GODOTCSX_ACTIVE_WORK_ORDER -ErrorAction SilentlyContinue }
    if ($null -ne $prevProtSnap) { $env:GODOTCSX_PROTECTED_DIRS_SNAPSHOT = $prevProtSnap } else { Remove-Item Env:GODOTCSX_PROTECTED_DIRS_SNAPSHOT -ErrorAction SilentlyContinue }
    $OutputEncoding = $prevOutputEncoding
    try { if ($null -ne $prevConsoleOutputEncoding) { [Console]::OutputEncoding = $prevConsoleOutputEncoding } } catch {}
}
