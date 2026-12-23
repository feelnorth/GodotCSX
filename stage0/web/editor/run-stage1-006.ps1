[CmdletBinding()]
param(
    [string]$GodotEditor = $env:GODOT_EDITOR,
    [string]$EvidenceRoot = ".generated-checks/work-orders/stage1/stage1-006/implementation-01/matrix",
    [string]$AcceptanceOutput = ".generated-checks/work-orders/stage1/stage1-006/implementation-01/acceptance.json",
    [switch]$Resume,
    [string[]]$Cases = @("baseline-aot-strip", "cruise-aot-strip", "baseline-aot", "baseline-interpreter")
)

$ErrorActionPreference = "Stop"
if ($PSVersionTable.PSVersion.Major -lt 7) { throw "PowerShell 7 is required." }

$repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..\..")).Path
$matrixRoot = [IO.Path]::GetFullPath($EvidenceRoot, $repo)
$acceptancePath = [IO.Path]::GetFullPath($AcceptanceOutput, $repo)
$runner = Join-Path $PSScriptRoot "run-stage1-004.ps1"
$pwsh = Join-Path $PSHOME "pwsh.exe"

$runnerArgs = @("-NoProfile", "-File", $runner, "-EvidenceRoot", $matrixRoot)
if ($GodotEditor) { $runnerArgs += @("-GodotEditor", $GodotEditor) }
if ($Resume) { $runnerArgs += "-Resume" }
$runnerArgs += @("-Cases", ($Cases -join ","))

& $pwsh @runnerArgs
if ($LASTEXITCODE -ne 0) { throw "STAGE1-006 matrix execution failed with exit code $LASTEXITCODE." }

$selectedCases = @($Cases | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
$caseRecords = @()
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
        sourceSha256 = $verified.sourceHash
        editorSceneInputSha256 = $verified.input
        editorSceneOutputSha256 = $verified.output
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
        trimWarningCount = $trimWarnings.Count
        trimWarnings = $trimWarnings
        ilStrip = $verified.ilStrip
    }
}

$acceptance = [ordered]@{
    workOrder = "STAGE1-006"
    generatedAt = [DateTime]::UtcNow.ToString("o")
    evidenceRoot = [IO.Path]::GetRelativePath($repo, $matrixRoot)
    caseCount = $caseRecords.Count
    allPassed = ($caseRecords.Count -eq $selectedCases.Count) -and (@($caseRecords | Where-Object { $_.status -ne "passed" -or $_.fatal -ne 0 -or $_.strict -ne "passed" -or $_.strictFull -ne "passed" }).Count -eq 0)
    cases = $caseRecords
}

New-Item -ItemType Directory -Force -Path (Split-Path -Parent $acceptancePath) | Out-Null
$acceptance | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $acceptancePath -Encoding utf8
Write-Output "STAGE1_006_ACCEPTANCE=$acceptancePath cases=$($caseRecords.Count) allPassed=$($acceptance.allPassed)"
