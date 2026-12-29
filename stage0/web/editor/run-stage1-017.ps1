[CmdletBinding()]
param(
    [string]$OutputDir = ".generated-checks/work-orders/stage1/stage1-017/implementation-02",
    [ValidateSet("slim-2d-v2", "slim-2d")][string]$ModuleProfile = "slim-2d-v2",
    [string]$GodotEditor = $env:GODOT_EDITOR,
    [string]$DevToolsCli = "D:\soft\微信开发工具\微信web开发者工具\cli.bat",
    [string]$AppIdConfig = "",
    [string]$AudioFile = "",
    [string]$ExistingRunDir = "",
    [int]$DataPatchMinVersion = 2,
    [int]$AbPairs = 4,
    [int]$DesktopSoakRounds = 300,
    [int]$DesktopSoakMinutes = 10,
    [int]$WorkerSoakRounds = 60,
    [int]$WorkerSoakMinutes = 2,
    [int]$DevToolsSoakRounds = 10,
    [int]$Jobs = 10,
    [switch]$RebuildWeb,
    [switch]$ResumeBuild
)

$ErrorActionPreference = "Stop"
if ($PSVersionTable.PSVersion.Major -lt 7) { throw "PowerShell 7 is required." }

$repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..\..")).Path
$stage1016Runner = Join-Path $PSScriptRoot "run-stage1-016.ps1"

# Auto-select next free rerun-NN under stage1-017 when default OutputDir already contains completed acceptance.json.
$resolvedOut = [IO.Path]::GetFullPath($OutputDir, $repo)
if (-not $PSBoundParameters.ContainsKey('OutputDir') -and (Test-Path -LiteralPath (Join-Path $resolvedOut 'acceptance.json'))) {
    $woDir = Split-Path -Parent $resolvedOut
    $selected = $null
    for ($i = 1; $i -le 99; $i++) {
        $cand = Join-Path $woDir ("rerun-{0:D2}" -f $i)
        if (-not (Test-Path -LiteralPath $cand)) { $selected = $cand; break }
    }
    if (-not $selected) { throw "No free rerun-NN directory available under $woDir" }
    $resolvedOut = $selected
    Write-Output "Preserving previous STAGE1-017 delivery. OutputDir=$resolvedOut"
}

# Default read-only Web build reuse from verified STAGE1-016 implementation-02 when -RebuildWeb is not requested.
$resolvedExisting = $ExistingRunDir
if (-not $RebuildWeb -and [string]::IsNullOrWhiteSpace($resolvedExisting)) {
    $acc016Path = Join-Path $repo ".generated-checks\work-orders\stage1\stage1-016\implementation-02\acceptance.json"
    if (Test-Path -LiteralPath $acc016Path -PathType Leaf) {
        $acc016 = Get-Content -LiteralPath $acc016Path -Raw | ConvertFrom-Json
        $resolvedExisting = $acc016.deliveredAcceptancePackage.buildRunDirectory
    }
}

$forward = @{
    WorkOrder          = "stage1-017"
    OutputDir          = $resolvedOut
    ModuleProfile      = $ModuleProfile
    DevToolsCli        = $DevToolsCli
    DataPatchMinVersion = $DataPatchMinVersion
    AbPairs            = $AbPairs
    DesktopSoakRounds  = $DesktopSoakRounds
    DesktopSoakMinutes = $DesktopSoakMinutes
    WorkerSoakRounds   = $WorkerSoakRounds
    WorkerSoakMinutes  = $WorkerSoakMinutes
    DevToolsSoakRounds = $DevToolsSoakRounds
    Jobs               = $Jobs
}
if ($GodotEditor) { $forward.GodotEditor = $GodotEditor }
if ($AppIdConfig) { $forward.AppIdConfig = $AppIdConfig }
if ($AudioFile) { $forward.AudioFile = $AudioFile }
if ($resolvedExisting -and (-not $RebuildWeb)) { $forward.ExistingRunDir = $resolvedExisting }
if ($RebuildWeb) { $forward.RebuildWeb = $true }
if ($ResumeBuild) { $forward.ResumeBuild = $true }

& $stage1016Runner @forward
exit $LASTEXITCODE
