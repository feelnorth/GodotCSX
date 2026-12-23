[CmdletBinding()]
param(
    [string]$GodotEditor = $env:GODOT_EDITOR,
    [string]$EvidenceRoot = ".generated-checks/work-orders/stage1/stage1-007/implementation-01/matrix",
    [string]$AcceptanceOutput = ".generated-checks/work-orders/stage1/stage1-007/implementation-01/acceptance.json",
    [switch]$Resume,
    [string[]]$Cases = @("baseline-aot-strip", "cruise-aot-strip", "baseline-aot", "baseline-interpreter"),
    [string[]]$BenchmarkCases = @("baseline-aot-strip", "baseline-aot", "baseline-interpreter")
)

$ErrorActionPreference = "Stop"
if ($PSVersionTable.PSVersion.Major -lt 7) { throw "PowerShell 7 is required." }

$repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..\..")).Path
$matrixRoot = [IO.Path]::GetFullPath($EvidenceRoot, $repo)
$acceptancePath = [IO.Path]::GetFullPath($AcceptanceOutput, $repo)
$runner = Join-Path $PSScriptRoot "run-stage1-004.ps1"
$benchVerifier = Join-Path $PSScriptRoot "verify-script-benchmark.cjs"
$pwsh = Join-Path $PSHOME "pwsh.exe"
$node = (Get-Command node).Source

$runnerArgs = @("-NoProfile", "-File", $runner, "-EvidenceRoot", $matrixRoot)
if ($GodotEditor) { $runnerArgs += @("-GodotEditor", $GodotEditor) }
if ($Resume) { $runnerArgs += "-Resume" }
$runnerArgs += @("-Cases", ($Cases -join ","))

& $pwsh @runnerArgs
if ($LASTEXITCODE -ne 0) { throw "STAGE1-007 matrix execution failed with exit code $LASTEXITCODE." }

function Run-ChromeScriptBenchmark([string]$CaseName, [string]$Variant, [string]$RunDir, [string]$CaseDir) {
    $benchOutput = Join-Path $RunDir "chrome-script-benchmark.json"
    $benchVerifiedPath = Join-Path $RunDir "script-benchmark-verified.json"
    $benchLog = Join-Path $CaseDir "chrome-script-benchmark.log"
    $expectedRoute = "net10-$Variant-eh-js"
    $expectedAot = if ($Variant -eq "interpreter") { "0" } else { "8" }

    if ($Resume -and (Test-Path -LiteralPath $benchOutput) -and (Test-Path -LiteralPath $benchVerifiedPath)) {
        $recheck = & $node $benchVerifier $benchOutput $expectedRoute $expectedAot 2>&1
        if ($LASTEXITCODE -eq 0) {
            return ($recheck -join "`n" | ConvertFrom-Json)
        }
    }

    $profile = Join-Path $env:TEMP ("godotcsx-007-" + [guid]::NewGuid().ToString("N"))
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $listener.Start(); $port = $listener.LocalEndpoint.Port; $listener.Stop()
    $server = $null; $chrome = $null
    try {
        $server = Start-Process -WindowStyle Hidden -FilePath $node `
            -ArgumentList @("`"$repo/stage0/web/serve-stage0.mjs`"", "--root", "`"$RunDir/web`"", "--port", "$port") `
            -PassThru -RedirectStandardOutput (Join-Path $CaseDir "bench-http.log") -RedirectStandardError (Join-Path $CaseDir "bench-http.err")
        $chrome = Start-Process -WindowStyle Hidden -FilePath "C:\Program Files\Google\Chrome\Application\chrome.exe" `
            -ArgumentList @("--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-extensions", "--enable-unsafe-swiftshader", "--remote-debugging-port=0", "--user-data-dir=`"$profile`"", "about:blank") `
            -PassThru
        $until = (Get-Date).AddSeconds(30)
        while (-not (Test-Path (Join-Path $profile "DevToolsActivePort")) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 200 }
        if (-not (Test-Path (Join-Path $profile "DevToolsActivePort"))) { throw "Chrome did not start for script benchmark $CaseName." }
        $endpoint = "http://127.0.0.1:" + (Get-Content (Join-Path $profile "DevToolsActivePort") -First 1)
        $chromeArgs = @(
            (Join-Path $repo "stage0/web/run-chrome-checks.mjs"),
            "--route", $expectedRoute,
            "--url", "http://127.0.0.1:$port/index.html",
            "--output", $benchOutput,
            "--artifact-directory", (Join-Path $RunDir "web"),
            "--chrome-endpoint", $endpoint,
            "--timeout-ms", "120000",
            "--script-benchmark"
        )
        if ($Variant -eq "aot-strip") { $chromeArgs += "--aot-strip" }
        & $node @chromeArgs *> $benchLog
        if ($LASTEXITCODE -ne 0) { throw "Chrome 1000-node script benchmark failed for $CaseName; see $benchLog" }
    } finally {
        if ($server -and -not $server.HasExited) { Stop-Process -Id $server.Id -ErrorAction SilentlyContinue }
        if ($chrome -and -not $chrome.HasExited) { Stop-Process -Id $chrome.Id -ErrorAction SilentlyContinue }
        Start-Sleep -Milliseconds 300
        if (Test-Path -LiteralPath $profile) {
            $actual = (Resolve-Path -LiteralPath $profile).Path
            if ((Split-Path $actual) -eq (Resolve-Path -LiteralPath $env:TEMP).Path -and
                (Split-Path $actual -Leaf) -match '^godotcsx-007-[a-f0-9]{32}$') {
                Remove-Item -LiteralPath $actual -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    }

    $verifiedJson = & $node $benchVerifier $benchOutput $expectedRoute $expectedAot
    if ($LASTEXITCODE -ne 0) { throw "Script benchmark verification failed for $CaseName" }
    $verifiedJson | Set-Content -LiteralPath $benchVerifiedPath -Encoding utf8
    Write-Output "STAGE1_007_SCRIPT_BENCHMARK=PASS $CaseName run=$RunDir"
    return ($verifiedJson -join "`n" | ConvertFrom-Json)
}

$selectedCases = @($Cases | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
$selectedBenchCases = @($BenchmarkCases | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
$caseRecords = @()
$benchmarkRecords = @()

foreach ($caseName in $selectedCases) {
    $caseDir = Join-Path $matrixRoot $caseName
    $state = Get-Content -LiteralPath (Join-Path $caseDir "case-state.json") -Raw | ConvertFrom-Json
    if ($state.status -ne "passed") { throw "Case $caseName did not reach passed status: $($state.status)" }
    $run = $state.run
    $verified = Get-Content -LiteralPath (Join-Path $run "verified.json") -Raw | ConvertFrom-Json
    $templateZip = Get-Content -LiteralPath (Join-Path $run "template-zip.json") -Raw | ConvertFrom-Json
    $manifest = Get-Content -LiteralPath (Join-Path $run "build-manifest.json") -Raw | ConvertFrom-Json
    $chrome = Get-Content -LiteralPath (Join-Path $run "chrome-smoke.json") -Raw | ConvertFrom-Json
    $publishLogPath = Join-Path $run "managed-publish.log"
    $publishLog = if (Test-Path -LiteralPath $publishLogPath) { Get-Content -LiteralPath $publishLogPath -Raw } else { "" }
    $trimWarnings = @([regex]::Matches($publishLog, 'warning IL\d+:[^\r\n]*') | ForEach-Object { $_.Value.Trim() } | Sort-Object -Unique)

    $benchSummary = $null
    if ($selectedBenchCases -contains $caseName) {
        $benchSummary = Run-ChromeScriptBenchmark -CaseName $caseName -Variant $verified.variant -RunDir $run -CaseDir $caseDir
        $benchmarkRecords += [ordered]@{
            caseName = $caseName
            variant = $verified.variant
            run = [IO.Path]::GetRelativePath($repo, $run)
            benchmarkArtifact = [IO.Path]::GetRelativePath($repo, (Join-Path $run "chrome-script-benchmark.json"))
            nodeCount = $benchSummary.nodeCount
            warmupFrames = $benchSummary.warmupFrames
            measurementFrames = $benchSummary.measurementFrames
            totalScriptCalls = $benchSummary.totalScriptCalls
            totalScriptNotifications = $benchSummary.totalScriptNotifications
            totalScriptFrees = $benchSummary.totalScriptFrees
            aotRegisteredCount = $benchSummary.aotRegisteredCount
            aotManagedRegistered = $benchSummary.aotManagedRegistered
            scriptTreeMs = $benchSummary.scriptTreeMs
            frameDeltaMs = $benchSummary.frameDeltaMs
            peakWasmHeapBytes = $benchSummary.peakWasmHeapBytes
            peakWasmHeapMB = $benchSummary.peakWasmHeapMB
            peakJsHeapBytes = $benchSummary.peakJsHeapBytes
            peakJsHeapMB = $benchSummary.peakJsHeapMB
            firstFrameMs = $benchSummary.firstFrameMs
        }
    }

    $caseRecords += [ordered]@{
        name = $caseName
        field = $state.field
        variant = $verified.variant
        status = $state.status
        project = [IO.Path]::GetRelativePath($repo, $state.project)
        run = [IO.Path]::GetRelativePath($repo, $run)
        intermediateDirectory = $manifest.intermediateDirectory
        hotReloadIncluded = [bool]$manifest.hotReloadIncluded
        scriptCount = $verified.scriptCount
        scripts = $verified.scripts
        packedScenes = $verified.packedScenes
        sourceSha256 = $verified.sourceHash
        editorSceneInputSha256 = $verified.input
        editorSceneOutputSha256 = $verified.output
        subSceneInputSha256 = $verified.subSceneInput
        subSceneOutputSha256 = $verified.subSceneOutput
        templateZipSha256 = $templateZip.zipSha256
        templateZipEntries = $templateZip.entries
        checks = $verified.checks
        required = $verified.required
        fatal = $verified.fatal
        sceneCheck = $chrome.sceneCheck
        strict = $verified.strict
        strictFull = $verified.strictFull
        runtimeAot = $verified.runtimeAot
        nativeEntryVerified = $verified.nativeEntryVerified
        pckContainsPatchDll = ($verified.files -contains "hot-reload/patch.dll")
        sizes = $verified.sizes
        peakWasmMemoryBytes = $verified.peakWasmMemoryBytes
        peakWasmMemoryMB = $verified.peakWasmMemoryMB
        peakJsHeapUsedBytes = $verified.peakJsHeapUsedBytes
        peakJsHeapUsedMB = $verified.peakJsHeapUsedMB
        trimWarningCount = $trimWarnings.Count
        trimWarnings = $trimWarnings
        ilStrip = $verified.ilStrip
        scriptBenchmark = $benchSummary
    }
}

$acceptance = [ordered]@{
    workOrder = "STAGE1-007"
    unitStandard = "MB (1 MB = 1,048,576 bytes)"
    generatedAt = [DateTime]::UtcNow.ToString("o")
    evidenceRoot = [IO.Path]::GetRelativePath($repo, $matrixRoot)
    caseCount = $caseRecords.Count
    scriptBenchmarkCount = $benchmarkRecords.Count
    allPassed = ($caseRecords.Count -eq $selectedCases.Count) -and
        ($benchmarkRecords.Count -eq $selectedBenchCases.Count) -and
        (@($caseRecords | Where-Object { $_.status -ne "passed" -or $_.fatal -ne 0 -or $_.strict -ne "passed" -or $_.strictFull -ne "passed" }).Count -eq 0)
    cases = $caseRecords
    scriptBenchmarks = $benchmarkRecords
}

New-Item -ItemType Directory -Force -Path (Split-Path -Parent $acceptancePath) | Out-Null
$acceptance | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $acceptancePath -Encoding utf8
Write-Output "STAGE1_007_ACCEPTANCE=$acceptancePath cases=$($caseRecords.Count) benchmarks=$($benchmarkRecords.Count) allPassed=$($acceptance.allPassed)"
