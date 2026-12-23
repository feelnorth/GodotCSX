[CmdletBinding()]
param(
    [string]$Acceptance007 = ".generated-checks/work-orders/stage1/stage1-007/implementation-01/acceptance.json",
    [string]$Acceptance008 = ".generated-checks/work-orders/stage1/stage1-008/implementation-01/acceptance.json",
    [string]$OutputDir = ".generated-checks/work-orders/stage1/stage1-009/implementation-01/benchmark",
    [int]$Rounds = 3
)

$ErrorActionPreference = "Stop"
if ($PSVersionTable.PSVersion.Major -lt 7) { throw "PowerShell 7 is required." }
if ($Rounds -lt 3) { throw "Rounds must be at least 3 for alternating comparison." }

$repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..\..")).Path
$acc007Path = [IO.Path]::GetFullPath($Acceptance007, $repo)
$acc008Path = [IO.Path]::GetFullPath($Acceptance008, $repo)
$outRoot = [IO.Path]::GetFullPath($OutputDir, $repo)
$node = (Get-Command node).Source
$chromeExe = "C:\Program Files\Google\Chrome\Application\chrome.exe"
$benchVerifier = Join-Path $PSScriptRoot "verify-script-benchmark.cjs"

if (-not (Test-Path -LiteralPath $chromeExe)) { throw "Chrome executable not found: $chromeExe" }
New-Item -ItemType Directory -Force -Path $outRoot | Out-Null

function Get-ArchivedTarget([string]$AccPath, [string]$Label) {
    $acc = Get-Content -LiteralPath $AccPath -Raw | ConvertFrom-Json
    $case = @($acc.cases | Where-Object { $_.name -eq "baseline-aot-strip" })[0]
    if (-not $case) { throw "Missing baseline-aot-strip in $AccPath" }
    $runDir = [IO.Path]::GetFullPath($case.run, $repo)
    $webDir = Join-Path $runDir "web"
    $manifest = Get-Content -LiteralPath (Join-Path $runDir "build-manifest.json") -Raw | ConvertFrom-Json
    $hashes = @{}
    foreach ($f in @("godot.wasm", "godot.pck", "godot.js")) {
        $full = Join-Path $webDir $f
        if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { throw "Missing archived Web artifact: $full" }
        $hashes[$f] = (Get-FileHash -LiteralPath $full -Algorithm SHA256).Hash
    }
    return [ordered]@{
        label = $Label
        acceptance = [IO.Path]::GetRelativePath($repo, $AccPath)
        runDir = $runDir
        runRel = [IO.Path]::GetRelativePath($repo, $runDir)
        webDir = $webDir
        variant = [string]$manifest.variant
        moduleProfile = if ($manifest.moduleProfile) { [string]$manifest.moduleProfile } else { "default" }
        miniGameHost = [bool]$manifest.miniGameHost
        wasmBytes = (Get-Item -LiteralPath (Join-Path $webDir "godot.wasm")).Length
        wasmMB = [Math]::Round((Get-Item -LiteralPath (Join-Path $webDir "godot.wasm")).Length / 1048576.0, 3)
        wasmBrMB = if (Test-Path -LiteralPath (Join-Path $webDir "godot.wasm.br")) {
            [Math]::Round((Get-Item -LiteralPath (Join-Path $webDir "godot.wasm.br")).Length / 1048576.0, 3)
        } else { $null }
        hashesBefore = $hashes
    }
}

$target007 = Get-ArchivedTarget -AccPath $acc007Path -Label "stage1-007"
$target008 = Get-ArchivedTarget -AccPath $acc008Path -Label "stage1-008"

function Run-SingleRound([hashtable]$Target, [int]$RoundIndex, [int]$SequenceIndex) {
    $tag = "{0}-round-{1}" -f $Target.label, $RoundIndex
    $rawPath = Join-Path $outRoot "$tag.raw.json"
    $verifiedPath = Join-Path $outRoot "$tag.verified.json"
    $logPath = Join-Path $outRoot "$tag.log"

    $profile = Join-Path $env:TEMP ("godotcsx-009-bench-" + [guid]::NewGuid().ToString("N"))
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $listener.Start(); $port = $listener.LocalEndpoint.Port; $listener.Stop()
    $server = $null; $chrome = $null
    try {
        $server = Start-Process -WindowStyle Hidden -FilePath $node `
            -ArgumentList @("`"$repo/stage0/web/serve-stage0.mjs`"", "--root", "`"$($Target.webDir)`"", "--port", "$port") `
            -PassThru -RedirectStandardOutput (Join-Path $outRoot "$tag.http.log") -RedirectStandardError (Join-Path $outRoot "$tag.http.err")
        $chrome = Start-Process -WindowStyle Hidden -FilePath $chromeExe `
            -ArgumentList @("--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-extensions", "--enable-unsafe-swiftshader", "--remote-debugging-port=0", "--user-data-dir=`"$profile`"", "about:blank") `
            -PassThru
        $until = (Get-Date).AddSeconds(30)
        while (-not (Test-Path (Join-Path $profile "DevToolsActivePort")) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 200 }
        if (-not (Test-Path (Join-Path $profile "DevToolsActivePort"))) { throw "Chrome did not start for $tag." }
        $endpoint = "http://127.0.0.1:" + (Get-Content (Join-Path $profile "DevToolsActivePort") -First 1)

        $chromeArgs = @(
            (Join-Path $repo "stage0/web/run-chrome-checks.mjs"),
            "--route", "net10-aot-strip-eh-js",
            "--url", "http://127.0.0.1:$port/index.html",
            "--output", $rawPath,
            "--artifact-directory", $Target.webDir,
            "--chrome-endpoint", $endpoint,
            "--timeout-ms", "120000",
            "--script-benchmark",
            "--aot-strip"
        )
        & $node @chromeArgs *> $logPath
        if ($LASTEXITCODE -ne 0) { throw "Chrome benchmark round failed for $tag; see $logPath" }
    } finally {
        if ($server -and -not $server.HasExited) { Stop-Process -Id $server.Id -ErrorAction SilentlyContinue }
        if ($chrome -and -not $chrome.HasExited) { Stop-Process -Id $chrome.Id -ErrorAction SilentlyContinue }
        Start-Sleep -Milliseconds 500
        if (Test-Path -LiteralPath $profile) {
            $actual = (Resolve-Path -LiteralPath $profile).Path
            if ((Split-Path $actual) -eq (Resolve-Path -LiteralPath $env:TEMP).Path -and
                (Split-Path $actual -Leaf) -match '^godotcsx-009-bench-[a-f0-9]{32}$') {
                Remove-Item -LiteralPath $actual -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    }

    $verifiedText = & $node $benchVerifier $rawPath "net10-aot-strip-eh-js" "8"
    if ($LASTEXITCODE -ne 0) { throw "Benchmark verification failed for $tag" }
    $verifiedText | Set-Content -LiteralPath $verifiedPath -Encoding utf8
    $verified = $verifiedText -join "`n" | ConvertFrom-Json
    $rawObj = Get-Content -LiteralPath $rawPath -Raw | ConvertFrom-Json

    return [ordered]@{
        sequence = $SequenceIndex
        label = $Target.label
        round = $RoundIndex
        moduleProfile = $Target.moduleProfile
        miniGameHost = $Target.miniGameHost
        browserVersion = $rawObj.browser.Browser
        rawFile = [IO.Path]::GetRelativePath($repo, $rawPath)
        verifiedFile = [IO.Path]::GetRelativePath($repo, $verifiedPath)
        nodeCount = $verified.nodeCount
        warmupFrames = $verified.warmupFrames
        measurementFrames = $verified.measurementFrames
        totalScriptCalls = $verified.totalScriptCalls
        totalScriptNotifications = $verified.totalScriptNotifications
        totalScriptFrees = $verified.totalScriptFrees
        aotRegisteredCount = $verified.aotRegisteredCount
        aotManagedRegistered = $verified.aotManagedRegistered
        scriptTreeMs = $verified.scriptTreeMs
        frameDeltaMs = $verified.frameDeltaMs
        peakWasmHeapBytes = $verified.peakWasmHeapBytes
        peakWasmHeapMB = $verified.peakWasmHeapMB
        peakJsHeapBytes = $verified.peakJsHeapBytes
        peakJsHeapMB = $verified.peakJsHeapMB
        firstFrameMs = $verified.firstFrameMs
    }
}

$roundResults = @()
$seq = 0
for ($r = 1; $r -le $Rounds; $r++) {
    $seq++
    $res007 = Run-SingleRound -Target $target007 -RoundIndex $r -SequenceIndex $seq
    $roundResults += $res007
    Write-Output ("BENCH_ROUND seq={0} label=stage1-007 round={1} p50={2}ms p95={3}ms p99={4}ms mean={5}ms wasm={6}MB js={7}MB" -f $seq, $r, $res007.scriptTreeMs.p50, $res007.scriptTreeMs.p95, $res007.scriptTreeMs.p99, $res007.scriptTreeMs.mean, $res007.peakWasmHeapMB, $res007.peakJsHeapMB)
    Start-Sleep -Seconds 2

    $seq++
    $res008 = Run-SingleRound -Target $target008 -RoundIndex $r -SequenceIndex $seq
    $roundResults += $res008
    Write-Output ("BENCH_ROUND seq={0} label=stage1-008 round={1} p50={2}ms p95={3}ms p99={4}ms mean={5}ms wasm={6}MB js={7}MB" -f $seq, $r, $res008.scriptTreeMs.p50, $res008.scriptTreeMs.p95, $res008.scriptTreeMs.p99, $res008.scriptTreeMs.mean, $res008.peakWasmHeapMB, $res008.peakJsHeapMB)
    Start-Sleep -Seconds 2
}

# Confirm archived 007 and 008 packages were never modified during benchmarking.
foreach ($t in @($target007, $target008)) {
    foreach ($f in @("godot.wasm", "godot.pck", "godot.js")) {
        $after = (Get-FileHash -LiteralPath (Join-Path $t.webDir $f) -Algorithm SHA256).Hash
        if ($after -ne $t.hashesBefore[$f]) {
            throw "Archived file modified unexpectedly: $($t.webDir)/$f"
        }
    }
}

function Summarize-Group([object[]]$Items) {
    $median = {
        param([double[]]$Vals)
        $sorted = @($Vals | Sort-Object)
        $n = $sorted.Count
        if ($n % 2 -eq 1) { return [Math]::Round($sorted[[int][Math]::Floor($n / 2)], 3) }
        return [Math]::Round(($sorted[$n / 2 - 1] + $sorted[$n / 2]) / 2.0, 3)
    }
    $mean = {
        param([double[]]$Vals)
        return [Math]::Round((($Vals | Measure-Object -Average).Average), 3)
    }
    $p50s = @($Items | ForEach-Object { [double]$_.scriptTreeMs.p50 })
    $p95s = @($Items | ForEach-Object { [double]$_.scriptTreeMs.p95 })
    $p99s = @($Items | ForEach-Object { [double]$_.scriptTreeMs.p99 })
    $means = @($Items | ForEach-Object { [double]$_.scriptTreeMs.mean })
    $wasmMBs = @($Items | ForEach-Object { [double]$_.peakWasmHeapMB })
    $jsMBs = @($Items | ForEach-Object { [double]$_.peakJsHeapMB })
    return [ordered]@{
        rounds = $Items.Count
        p50MedianMs = & $median $p50s
        p50MeanMs = & $mean $p50s
        p95MedianMs = & $median $p95s
        p95MeanMs = & $mean $p95s
        p99MedianMs = & $median $p99s
        p99MeanMs = & $mean $p99s
        treeMeanMedianMs = & $median $means
        treeMeanAverageMs = & $mean $means
        peakWasmHeapMaxMB = [Math]::Round((($wasmMBs | Measure-Object -Maximum).Maximum), 3)
        peakJsHeapMedianMB = & $median $jsMBs
        peakJsHeapMaxMB = [Math]::Round((($jsMBs | Measure-Object -Maximum).Maximum), 3)
    }
}

$items007 = @($roundResults | Where-Object { $_.label -eq "stage1-007" })
$items008 = @($roundResults | Where-Object { $_.label -eq "stage1-008" })
$sum007 = Summarize-Group $items007
$sum008 = Summarize-Group $items008

$summary = [ordered]@{
    workOrder = "STAGE1-009"
    purpose = "Alternating 1000-node desktop Chrome ScriptInstance benchmark comparing archived STAGE1-007 vs STAGE1-008 baseline-aot-strip packages"
    unitStandard = "MB (1 MB = 1,048,576 bytes)"
    measuredAt = [DateTime]::UtcNow.ToString("o")
    roundsPerPackage = $Rounds
    executionOrder = ($roundResults | ForEach-Object { "$($_.label)-r$($_.round)" })
    browserVersion = $roundResults[0].browserVersion
    archivedPackagesUntouched = $true
    confoundingDifferenceNote = "STAGE1-007 uses moduleProfile=default with MiniGameHost=false (JS setTimeout timer path), whereas STAGE1-008 uses moduleProfile=slim-2d with MiniGameHost=true (frame-pumped GodotCSXMiniGameTimers + library_stage0.js). Observed differences reflect the combined configuration and host scheduling variance, and cannot be attributed solely to engine module trimming."
    targets = [ordered]@{
        stage1_007 = [ordered]@{
            run = $target007.runRel
            moduleProfile = $target007.moduleProfile
            miniGameHost = $target007.miniGameHost
            wasmRawMB = $target007.wasmMB
            wasmBrotliMB = $target007.wasmBrMB
            hashes = $target007.hashesBefore
        }
        stage1_008 = [ordered]@{
            run = $target008.runRel
            moduleProfile = $target008.moduleProfile
            miniGameHost = $target008.miniGameHost
            wasmRawMB = $target008.wasmMB
            wasmBrotliMB = $target008.wasmBrMB
            hashes = $target008.hashesBefore
        }
    }
    aggregate = [ordered]@{
        stage1_007 = $sum007
        stage1_008 = $sum008
        delta008Minus007 = [ordered]@{
            p50MedianDeltaMs = [Math]::Round($sum008.p50MedianMs - $sum007.p50MedianMs, 3)
            p95MedianDeltaMs = [Math]::Round($sum008.p95MedianMs - $sum007.p95MedianMs, 3)
            p99MedianDeltaMs = [Math]::Round($sum008.p99MedianMs - $sum007.p99MedianMs, 3)
            treeMeanAverageDeltaMs = [Math]::Round($sum008.treeMeanAverageMs - $sum007.treeMeanAverageMs, 3)
            peakWasmHeapDeltaMB = [Math]::Round($sum008.peakWasmHeapMaxMB - $sum007.peakWasmHeapMaxMB, 3)
            peakJsHeapMedianDeltaMB = [Math]::Round($sum008.peakJsHeapMedianMB - $sum007.peakJsHeapMedianMB, 3)
        }
    }
    rounds = $roundResults
}

$summaryPath = Join-Path $outRoot "alternating-benchmark-summary.json"
$summary | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $summaryPath -Encoding utf8
Write-Output "STAGE1_009_BENCHMARK=PASS summary=$summaryPath rounds=$Rounds"
