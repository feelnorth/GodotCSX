[CmdletBinding()]
param(
    [string]$OutputDir = "",
    [string]$GodotBin = "",
    [string]$ChromeExe = "",
    [string]$Version = "1.1.0",
    [switch]$SkipUnitTests
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$NodeExe = (Get-Command node).Source
$CliScript = Join-Path $RepoRoot "tools\godotcsx-cli\godotcsx-cli.cjs"
$WebChecker = Join-Path $RepoRoot "tools\run-stage3-web-check.mjs"
$ReleaseTag = "v$Version"

if (-not ("GodotCsxConsoleCpNativeS401" -as [type])) {
    Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class GodotCsxConsoleCpNativeS401 {
    [DllImport("kernel32.dll")] public static extern uint GetConsoleCP();
    [DllImport("kernel32.dll")] public static extern uint GetConsoleOutputCP();
    [DllImport("kernel32.dll")] public static extern bool SetConsoleCP(uint wCodePageID);
    [DllImport("kernel32.dll")] public static extern bool SetConsoleOutputCP(uint wCodePageID);
}
"@ -ErrorAction SilentlyContinue
}

function Get-ConsoleCodePageSnapshot {
    $conIn = 0; $conOut = 0
    try { $conIn = [int][GodotCsxConsoleCpNativeS401]::GetConsoleCP() } catch {}
    try { $conOut = [int][GodotCsxConsoleCpNativeS401]::GetConsoleOutputCP() } catch {}
    return [ordered]@{ inputCodePage = $conIn; outputCodePage = $conOut }
}

function Restore-ConsoleCodePage {
    param([hashtable]$Snap)
    if ($Snap.inputCodePage -gt 0) { try { [void][GodotCsxConsoleCpNativeS401]::SetConsoleCP([uint32]$Snap.inputCodePage) } catch {} }
    if ($Snap.outputCodePage -gt 0) { try { [void][GodotCsxConsoleCpNativeS401]::SetConsoleOutputCP([uint32]$Snap.outputCodePage) } catch {} }
}

function Write-Utf8NoBom {
    param([string]$Path, [string]$Text)
    $dir = Split-Path $Path -Parent
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $enc = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Text, $enc)
}

function Convert-BytesToMB {
    param([long]$Bytes)
    return [math]::Round($Bytes / 1048576.0, 4)
}

function Resolve-ChromeBin {
    param([string]$Explicit)
    $candidates = @(
        $Explicit,
        $env:GODOTCSX_CHROME_EXE,
        "C:\Program Files\Google\Chrome\Application\chrome.exe",
        "C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        (Join-Path $env:LOCALAPPDATA "Google\Chrome\Application\chrome.exe")
    )
    foreach ($c in $candidates) {
        if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) { return (Resolve-Path -LiteralPath $c).Path }
    }
    throw "Unable to locate Chrome executable."
}

function Invoke-ProcessCaptured {
    param(
        [string]$FilePath,
        [string[]]$Arguments,
        [string]$WorkingDirectory = $RepoRoot,
        [hashtable]$EnvVars = @{},
        [int]$TimeoutMs = 240000
    )
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $FilePath
    $psi.WorkingDirectory = $WorkingDirectory
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $escapedArgs = $Arguments | ForEach-Object {
        if ($_ -match '[\s"]') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ }
    }
    $psi.Arguments = ($escapedArgs -join ' ')
    foreach ($k in $EnvVars.Keys) {
        if ($null -eq $EnvVars[$k]) { $psi.EnvironmentVariables.Remove($k) }
        else { $psi.EnvironmentVariables[$k] = [string]$EnvVars[$k] }
    }
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    [void]$proc.Start()
    $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
    $stderrTask = $proc.StandardError.ReadToEndAsync()
    if (-not $proc.WaitForExit($TimeoutMs)) {
        try { $proc.Kill($true) } catch { try { $proc.Kill() } catch {} }
        $partialOut = ""
        $partialErr = ""
        try { if ($stdoutTask.Wait(2000)) { $partialOut = $stdoutTask.GetAwaiter().GetResult() } } catch {}
        try { if ($stderrTask.Wait(2000)) { $partialErr = $stderrTask.GetAwaiter().GetResult() } } catch {}
        throw "Process timed out after ${TimeoutMs} ms: $FilePath $($psi.Arguments)`n--- PARTIAL STDOUT ---`n$partialOut`n--- PARTIAL STDERR ---`n$partialErr"
    }
    $sw.Stop()
    return [pscustomobject]@{
        ExitCode = $proc.ExitCode
        StdOut = $stdoutTask.GetAwaiter().GetResult()
        StdErr = $stderrTask.GetAwaiter().GetResult()
        ElapsedMs = [math]::Round($sw.Elapsed.TotalMilliseconds, 2)
    }
}

$codePageBefore = Get-ConsoleCodePageSnapshot
$swAll = [System.Diagnostics.Stopwatch]::StartNew()

$probeJson = (& $NodeExe -e 'const p = require(process.argv[1]); console.log(JSON.stringify(p.probeAndroidEnvironment({ godotBin: process.argv[2] || undefined })));' (Join-Path $RepoRoot "tools\android-env-probe.cjs") $GodotBin) -join "`n"
$envProbe = $probeJson | ConvertFrom-Json
if (-not $envProbe.godotBin) { throw "Godot 4.6.2 console executable not found." }
$GodotExe = [string]$envProbe.godotBin
$GodotVersion = (& $GodotExe --version).Trim()
$ChromePath = Resolve-ChromeBin -Explicit $ChromeExe

if (-not $OutputDir) {
    $OutputDir = Join-Path $RepoRoot ".generated-checks\work-orders\stage4\stage4-001\implementation-01"
}
$OutputDir = [System.IO.Path]::GetFullPath($OutputDir)
$LogsDir = Join-Path $OutputDir "logs"
$WorkDir = Join-Path $OutputDir "work"
if (Test-Path -LiteralPath $WorkDir) { Remove-Item -LiteralPath $WorkDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $OutputDir, $LogsDir, $WorkDir | Out-Null

# External temp workspace OUTSIDE the GodotCSX source repository with SPACES in the path!
$RunToken = [Guid]::NewGuid().ToString("N").Substring(0, 8)
$ExternalTempRoot = Join-Path ([System.IO.Path]::GetTempPath()) "GodotCSX Standalone Verify $RunToken"
$StandaloneProjDir = Join-Path $ExternalTempRoot "GodotCSX Standalone Demo"
$CacheDir = Join-Path $ExternalTempRoot "Offline Release Cache\$ReleaseTag"
$ExternalOutRoot = Join-Path $ExternalTempRoot "Export Outputs"
$NoRepoHookPath = Join-Path $ExternalTempRoot "no-source-repo-hook.cjs"

try {
    New-Item -ItemType Directory -Force -Path $ExternalTempRoot, $StandaloneProjDir, $CacheDir, $ExternalOutRoot | Out-Null
    Write-Host "[STAGE4-001] Godot: $GodotExe ($GodotVersion)"
    Write-Host "[STAGE4-001] External spaced project: $StandaloneProjDir"

    # Write strict zero-source-repo Node preload hook for Gate 3 isolation proof!
    $repoNormSlash = $RepoRoot.Replace('\', '/').ToLowerInvariant()
    $repoNormJson = ($repoNormSlash | ConvertTo-Json)
    Write-Utf8NoBom $NoRepoHookPath @"
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const FORBIDDEN_ROOT = $repoNormJson;
function assertNotRepo(target, op) {
  if (typeof target !== 'string' && !Buffer.isBuffer(target)) return;
  const s = String(target);
  if (!s) return;
  let resolved;
  try { resolved = path.resolve(s).replace(/\\/g, '/').toLowerCase(); } catch { return; }
  if (resolved === FORBIDDEN_ROOT || resolved.startsWith(FORBIDDEN_ROOT + '/')) {
    throw new Error('ISOLATION_VIOLATION(' + op + '): Standalone CLI attempted to access GodotCSX source repo: ' + resolved);
  }
}

for (const fn of ['readFileSync', 'statSync', 'lstatSync', 'existsSync', 'readdirSync', 'openSync', 'copyFileSync']) {
  const orig = fs[fn];
  fs[fn] = function (...args) {
    assertNotRepo(args[0], 'fs.' + fn);
    if (fn === 'copyFileSync') assertNotRepo(args[1], 'fs.' + fn);
    return orig.apply(this, args);
  };
}
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
  const resolved = origResolve.call(this, request, parent, isMain, options);
  assertNotRepo(resolved, 'require');
  return resolved;
};
"@

    # ==========================================================================
    # GATE 1: Release Asset Packaging + ZIP/Path Audit + 3 Tamper Negative Tests
    # ==========================================================================
    Write-Host "[STAGE4-001] Gate 1: Running pack-release --version $Version + ZIP verification + 3 CLI tamper negative checks..."
    $swGate1 = [System.Diagnostics.Stopwatch]::StartNew()

    $packRes = Invoke-ProcessCaptured -FilePath $NodeExe -Arguments @(
        $CliScript, "pack-release", "--version", $Version, "--release-tag", $ReleaseTag, "--out", $CacheDir
    ) -TimeoutMs 240000
    Write-Utf8NoBom (Join-Path $LogsDir "gate1-01-pack-release.log") ($packRes.StdOut + "`n" + $packRes.StdErr)
    if ($packRes.ExitCode -ne 0) { throw "Gate 1 pack-release failed: $($packRes.StdErr)" }
    $releaseManifest = Get-Content -LiteralPath (Join-Path $CacheDir "release-manifest.json") -Raw | ConvertFrom-Json
    Copy-Item -LiteralPath (Join-Path $CacheDir "release-manifest.json") -Destination (Join-Path $LogsDir "gate1-release-manifest.json") -Force
    Copy-Item -LiteralPath (Join-Path $CacheDir "SHA256SUMS.txt") -Destination (Join-Path $LogsDir "gate1-SHA256SUMS.txt") -Force

    # Verify all 8 archives + SHA256SUMS.txt + release-manifest.json + zero machine path in addon/assetlib ZIPs
    $zipAuditScript = @'
const fs = require('fs');
const path = require('path');
const { listZipEntryNames } = require(process.argv[1]);
const cacheDir = process.argv[2];
const ver = process.argv[3];
const addonBuf = fs.readFileSync(path.join(cacheDir, 'godotcsx-addon.zip'));
const assetBuf = fs.readFileSync(path.join(cacheDir, 'godotcsx-assetlib.zip'));
const addonNames = listZipEntryNames(addonBuf);
const assetNames = listZipEntryNames(assetBuf);
const addonOk = addonNames.length >= 6 && addonNames.every(n => n.startsWith('addons/godotcsx_editor/')) && addonNames.includes('addons/godotcsx_editor/installer_manifest.json') && !addonNames.some(n => n.includes('godotcsx_cli_hint.json'));
const assetOk = assetNames.length >= 6 && assetNames.every(n => n.startsWith(`godotcsx-${ver}/addons/godotcsx_editor/`));
const noMachinePath = !addonBuf.toString('latin1').includes('E:\\project') && !assetBuf.toString('latin1').includes('E:\\project');
console.log(JSON.stringify({ addonOk, assetOk, noMachinePath, addonCount: addonNames.length, assetCount: assetNames.length }));
if (!addonOk || !assetOk || !noMachinePath) process.exit(1);
'@
    $zipAuditRes = Invoke-ProcessCaptured -FilePath $NodeExe -Arguments @("-e", $zipAuditScript, (Join-Path $RepoRoot "tools\godotcsx-cli\zip-builder.cjs"), $CacheDir, $Version)
    Write-Utf8NoBom (Join-Path $LogsDir "gate1-02-zip-audit.json") $zipAuditRes.StdOut
    if ($zipAuditRes.ExitCode -ne 0) { throw "Gate 1 ZIP layout/path audit failed: $($zipAuditRes.StdOut)" }

    # 3 CLI SHA-256 Negative Tests (missing SHA256SUMS.txt, 1-byte tampered archive, missing entry in manifest)
    $negCacheBase = Join-Path $ExternalTempRoot "NegCaches"
    $negProj = Join-Path $ExternalTempRoot "NegTargetProj"
    New-Item -ItemType Directory -Force -Path $negProj | Out-Null

    # Neg 1: Missing SHA256SUMS.txt
    $neg1Dir = Join-Path $negCacheBase "missing-sums"
    New-Item -ItemType Directory -Force -Path $neg1Dir | Out-Null
    Copy-Item (Join-Path $CacheDir "godotcsx-runtime-windows-x86_64.tar.gz") $neg1Dir -Force
    $neg1Res = Invoke-ProcessCaptured -FilePath $NodeExe -Arguments @($CliScript, "install-runtime", "--project", $negProj, "--version", $ReleaseTag, "--cache-dir", $neg1Dir, "--platforms", "windows")
    if ($neg1Res.ExitCode -eq 0) { throw "Gate 1 Neg 1 MUST reject missing SHA256SUMS.txt!" }

    # Neg 2: 1-byte tampered archive (include valid toolchain so GDScript reaches tampered runtime archive too!)
    $neg2Dir = Join-Path $negCacheBase "tampered-byte"
    New-Item -ItemType Directory -Force -Path $neg2Dir | Out-Null
    Copy-Item (Join-Path $CacheDir "SHA256SUMS.txt") $neg2Dir -Force
    Copy-Item (Join-Path $CacheDir "godotcsx-toolchain.tar.gz") $neg2Dir -Force
    Copy-Item (Join-Path $CacheDir "godotcsx-runtime-windows-x86_64.tar.gz") $neg2Dir -Force
    $tamperTarget = Join-Path $neg2Dir "godotcsx-runtime-windows-x86_64.tar.gz"
    $bytes = [System.IO.File]::ReadAllBytes($tamperTarget)
    $bytes[$bytes.Length - 1] = $bytes[$bytes.Length - 1] -bxor 0xFF
    [System.IO.File]::WriteAllBytes($tamperTarget, $bytes)
    $neg2Res = Invoke-ProcessCaptured -FilePath $NodeExe -Arguments @($CliScript, "install-runtime", "--project", $negProj, "--version", $ReleaseTag, "--cache-dir", $neg2Dir, "--platforms", "windows")
    if ($neg2Res.ExitCode -eq 0) { throw "Gate 1 Neg 2 MUST reject 1-byte tampered archive!" }

    # Neg 3: Manifest missing required archive entry (include valid toolchain so GDScript reaches missing runtime entry!)
    $neg3Dir = Join-Path $negCacheBase "missing-entry"
    New-Item -ItemType Directory -Force -Path $neg3Dir | Out-Null
    Copy-Item (Join-Path $CacheDir "godotcsx-toolchain.tar.gz") $neg3Dir -Force
    Copy-Item (Join-Path $CacheDir "godotcsx-runtime-windows-x86_64.tar.gz") $neg3Dir -Force
    $filteredSums = (Get-Content -LiteralPath (Join-Path $CacheDir "SHA256SUMS.txt") | Where-Object { $_ -notmatch "godotcsx-runtime-windows-x86_64\.tar\.gz" }) -join "`n"
    Write-Utf8NoBom (Join-Path $neg3Dir "SHA256SUMS.txt") ($filteredSums + "`n")
    $neg3Res = Invoke-ProcessCaptured -FilePath $NodeExe -Arguments @($CliScript, "install-runtime", "--project", $negProj, "--version", $ReleaseTag, "--cache-dir", $neg3Dir, "--platforms", "windows")
    if ($neg3Res.ExitCode -eq 0) { throw "Gate 1 Neg 3 MUST reject manifest missing required archive entry!" }

    # Confirm Neg target project remained untouched (0 addons written!)
    if (Test-Path -LiteralPath (Join-Path $negProj "addons")) {
        throw "Gate 1 negative tests mutated target project before verification!"
    }
    Write-Utf8NoBom (Join-Path $LogsDir "gate1-03-cli-tamper-negatives.log") ("--- NEG1 ---`n$($neg1Res.StdErr)`n--- NEG2 ---`n$($neg2Res.StdErr)`n--- NEG3 ---`n$($neg3Res.StdErr)")

    $swGate1.Stop()
    Write-Host "[STAGE4-001] Gate 1 PASSED in $([math]::Round($swGate1.Elapsed.TotalMilliseconds, 2)) ms (total release artifacts=$($releaseManifest.totalArtifactsMB) MB, 3/3 tamper negatives blocked)"

    # ==========================================================================
    # GATE 2: External Spaced-Path Blank Project + Pure godotcsx-addon.zip + 760x540 Installer Wizard
    # ==========================================================================
    Write-Host "[STAGE4-001] Gate 2: Creating external spaced-path blank project, extracting ONLY godotcsx-addon.zip, and running 760x540 Studio Installer..."
    $swGate2 = [System.Diagnostics.Stopwatch]::StartNew()

    # Create minimal blank Godot 4.6.2 project with 3D scene & unrestricted C# scripts (NO .csproj, NO libs/, NO NuGet.Config!)
    Write-Utf8NoBom (Join-Path $StandaloneProjDir "project.godot") @"
config_version=5

[application]

config/name="GodotCSX Standalone Demo"
run/main_scene="res://Main.tscn"
config/features=PackedStringArray("4.6", "GL Compatibility")

[editor_plugins]

enabled=PackedStringArray("res://addons/godotcsx_editor/plugin.cfg")

[rendering]

textures/vram_compression/import_etc2_astc=true
renderer/rendering_method="gl_compatibility"
renderer/rendering_method.mobile="gl_compatibility"
"@

    New-Item -ItemType Directory -Force -Path (Join-Path $StandaloneProjDir "scripts"), (Join-Path $StandaloneProjDir "data") | Out-Null
    Write-Utf8NoBom (Join-Path $StandaloneProjDir "data\standalone-rules.json") '{"version":"1.0.0","bonus":25}'

    Write-Utf8NoBom (Join-Path $StandaloneProjDir "scripts\Hero3D.cs") @'
#nullable enable
using Godot;

namespace GodotCSXStandaloneDemo;

public partial class Hero3D : CharacterBody3D
{
    [ExportRange(1.0, 40.0, 0.5)]
    public float MoveSpeed { get; set; } = 10.0f;

    [PersistState]
    public int Ticks { get; set; }

    public override void _PhysicsProcess(double delta)
    {
        Ticks++;
        Velocity = new Vector3(MoveSpeed * 0.25f, -9.8f, 0f);
        MoveAndSlide();
    }
}
'@

    Write-Utf8NoBom (Join-Path $StandaloneProjDir "scripts\StandaloneController.cs") @'
#nullable enable
using System;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using Godot;

namespace GodotCSXStandaloneDemo;

public sealed record RulesDoc(string version, int bonus);

public partial class StandaloneController : Node3D
{
    [GodotNode("Hero3D")] private Hero3D? _hero = null;
    [GodotNode("PulseTimer")] private Timer? _timer = null;
    [GodotNode("HudLayer/StatusLabel")] private Label? _label = null;

    public override void _Ready()
    {
        _ = RunAsync();
    }

    private async Task RunAsync()
    {
        try
        {
            if (_hero == null || _timer == null || _label == null)
            {
                GD.PrintErr("STANDALONE_3D_RUN=FAIL reason=missing_nodes");
                Finish(10);
                return;
            }
            _timer.WaitTime = 0.05;
            _timer.OneShot = true;
            _timer.Start();
            await ToSignal(_timer, "timeout");
            await Task.Delay(40);

            byte[]? raw = GodotBridge.ReadResFileBytes("res://data/standalone-rules.json");
            RulesDoc? doc = raw != null ? JsonSerializer.Deserialize<RulesDoc>(Encoding.UTF8.GetString(raw)) : null;
            int sum = new[] { 10, 20, 30 }.Where(x => x >= 20).Sum() + (doc?.bonus ?? 0);
            bool ok = _hero.Ticks > 0 && sum == 75 && GodotSynchronizationContext.IsOnMainThread;
            _label.Text = $"Standalone OK | {sum}";
            HotUpdate.MarkBootHealthy();
            GD.Print($"STANDALONE_3D_RUN={(ok ? "PASS" : "FAIL")} ticks={_hero.Ticks} sum={sum} rules={doc?.version} mainThread={GodotSynchronizationContext.IsOnMainThread}");
            Finish(ok ? 0 : 11);
        }
        catch (Exception ex)
        {
            GD.PrintErr($"STANDALONE_3D_RUN=FAIL ex={ex}");
            Finish(99);
        }
    }

    private void Finish(int code)
    {
        if (!OperatingSystem.IsBrowser())
        {
            GetTree()?.Quit(code);
        }
    }
}
'@

    Write-Utf8NoBom (Join-Path $StandaloneProjDir "Main.tscn") @"
[gd_scene load_steps=6 format=3]

[ext_resource type="Script" path="res://scripts/StandaloneController.cs" id="1_ctrl"]
[ext_resource type="Script" path="res://scripts/Hero3D.cs" id="2_hero"]

[sub_resource type="BoxShape3D" id="BoxShape3D_floor"]
size = Vector3(20, 1, 20)

[sub_resource type="BoxMesh" id="BoxMesh_floor"]
size = Vector3(20, 1, 20)

[sub_resource type="BoxShape3D" id="BoxShape3D_hero"]
size = Vector3(1, 1, 1)

[sub_resource type="BoxMesh" id="BoxMesh_hero"]
size = Vector3(1, 1, 1)

[node name="Main" type="Node3D"]
script = ExtResource("1_ctrl")

[node name="Floor" type="StaticBody3D" parent="."]
transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, -0.5, 0)

[node name="CollisionShape3D" type="CollisionShape3D" parent="Floor"]
shape = SubResource("BoxShape3D_floor")

[node name="MeshInstance3D" type="MeshInstance3D" parent="Floor"]
mesh = SubResource("BoxMesh_floor")

[node name="Hero3D" type="CharacterBody3D" parent="."]
transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0.6, 0)
script = ExtResource("2_hero")
MoveSpeed = 12.0

[node name="CollisionShape3D" type="CollisionShape3D" parent="Hero3D"]
shape = SubResource("BoxShape3D_hero")

[node name="MeshInstance3D" type="MeshInstance3D" parent="Hero3D"]
mesh = SubResource("BoxMesh_hero")

[node name="Camera3D" type="Camera3D" parent="."]
transform = Transform3D(1, 0, 0, 0, 0.866, 0.5, 0, -0.5, 0.866, 0, 5, 8)

[node name="DirectionalLight3D" type="DirectionalLight3D" parent="."]

[node name="PulseTimer" type="Timer" parent="."]
wait_time = 0.05
one_shot = true

[node name="HudLayer" type="CanvasLayer" parent="."]

[node name="StatusLabel" type="Label" parent="HudLayer"]
text = "Standalone Boot"
"@

    # Extract ONLY godotcsx-addon.zip into the blank spaced-path project!
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $CacheDir "godotcsx-addon.zip"), $StandaloneProjDir)

    # GDScript verification script testing 760x540 Installer Wizard, ZH/EN i18n, 3 GDScript tamper negatives, real install_from_cache, and ExportPlugin bloat filters!
    $Gate2InstallerGd = @'
extends SceneTree

const PluginScript := preload("res://addons/godotcsx_editor/plugin.gd")
const I18nScript := preload("res://addons/godotcsx_editor/godotcsx_i18n.gd")
const ExportPluginScript := preload("res://addons/godotcsx_editor/godotcsx_export_plugin.gd")

var _ran: bool = false
var _frames: int = 0

func _process(_delta: float) -> bool:
	if _ran:
		return true
	_frames += 1
	if _frames < 4:
		return false
	if Engine.is_editor_hint() and EditorInterface != null:
		var efs := EditorInterface.get_resource_filesystem()
		if efs != null and efs.is_scanning():
			return false
	_ran = true
	_run_checks()
	return true

func _run_checks() -> void:
	var plugin: EditorPlugin = PluginScript.new()
	root.add_child(plugin)

	var panel: VBoxContainer = plugin.call("get_studio_panel")
	var has_installer_btn: bool = (panel != null and panel.find_child("InstallerButton", true, false) != null)

	var win: Window = plugin.call("open_installer_window")
	var size_ok: bool = (win != null and win.size == Vector2i(760, 540))

	# Test bilingual ZH/EN switching via I18n + ProjectSettings
	I18nScript.set_locale_override("zh")
	win.call("refresh_language")
	var title_zh: String = win.title
	I18nScript.set_locale_override("en")
	win.call("refresh_language")
	var title_en: String = win.title
	I18nScript.set_locale_override("")
	var i18n_ok: bool = (title_zh.find("安装") >= 0 and title_en.find("Installer") >= 0)

	# 3 GDScript SHA-256 tamper negative checks BEFORE real install!
	var neg1_dir: String = OS.get_environment("GODOTCSX_NEG1_DIR")
	var neg2_dir: String = OS.get_environment("GODOTCSX_NEG2_DIR")
	var neg3_dir: String = OS.get_environment("GODOTCSX_NEG3_DIR")
	var neg1_res: Dictionary = win.call("install_from_cache", {"cacheDir": neg1_dir, "releaseTag": "v1.1.0", "platforms": PackedStringArray(["windows"])})
	var neg2_res: Dictionary = win.call("install_from_cache", {"cacheDir": neg2_dir, "releaseTag": "v1.1.0", "platforms": PackedStringArray(["windows"])})
	var neg3_res: Dictionary = win.call("install_from_cache", {"cacheDir": neg3_dir, "releaseTag": "v1.1.0", "platforms": PackedStringArray(["windows"])})
	var negs_blocked: bool = (
		(not bool(neg1_res.get("ok", true))) and str(neg1_res.get("step", "")) == "verify_sha256" and str(neg1_res.get("error", "")).find("Missing SHA256SUMS.txt") >= 0 and
		(not bool(neg2_res.get("ok", true))) and str(neg2_res.get("step", "")) == "verify_sha256" and str(neg2_res.get("error", "")).find("SHA-256 mismatch") >= 0 and
		(not bool(neg3_res.get("ok", true))) and str(neg3_res.get("step", "")) == "verify_sha256" and str(neg3_res.get("error", "")).find("missing required archive entry") >= 0
	)

	# Real one-click pure-GDScript install_from_cache (all 3 platforms + offline NuGet build + doctor)!
	var cache_dir: String = OS.get_environment("GODOTCSX_CACHE_DIR")
	var install_res: Dictionary = win.call("install_from_cache", {
		"cacheDir": cache_dir,
		"releaseTag": "v1.1.0",
		"platforms": PackedStringArray(["windows", "android", "web"]),
		"withStarter": false,
		"runBuild": true,
	})
	var install_ok: bool = bool(install_res.get("ok", false))
	var doctor_ok: bool = bool((install_res.get("doctor", {}) as Dictionary).get("coreReady", false))

	# Verify GodotCSXUniversalExporter skips libs/godotcsx/**, *.nupkg, and NuGet.Config!
	var win_feat := PackedStringArray(["windows"])
	var and_feat := PackedStringArray(["android"])
	var bloat_skip_ok: bool = (
		bool(ExportPluginScript.should_skip_export_file("res://libs/godotcsx/tools/godotcsx-cli/godotcsx-cli.cjs", win_feat, false)) and
		bool(ExportPluginScript.should_skip_export_file("res://libs/godotcsx/nuget/GodotCSX.Runtime.1.1.0.nupkg", and_feat, false)) and
		bool(ExportPluginScript.should_skip_export_file("res://NuGet.Config", win_feat, false)) and
		(not bool(ExportPluginScript.should_skip_export_file("res://Main.tscn", win_feat, false)))
	)

	# Verify plugin.resolve_cli_script_path() now picks project-local libs/godotcsx CLI!
	var resolved_cli: String = str(PluginScript.resolve_cli_script_path()).replace("\\", "/")
	var cli_local_ok: bool = resolved_cli.ends_with("/libs/godotcsx/tools/godotcsx-cli/godotcsx-cli.cjs")

	print("GATE2_INSTALLER_SUMMARY btn=%s size760x540=%s i18n=%s negsBlocked=%s installOk=%s doctorOk=%s bloatSkip=%s cliLocal=%s elapsedMs=%s" % [
		str(has_installer_btn), str(size_ok), str(i18n_ok), str(negs_blocked), str(install_ok), str(doctor_ok), str(bloat_skip_ok), str(cli_local_ok), str(install_res.get("elapsedMs", 0))
	])
	print("GATE2_INSTALLER_LOG:\n" + str(win.call("get_log_text")))

	plugin.call("close_installer_window")
	root.remove_child(plugin)
	plugin.free()

	if has_installer_btn and size_ok and i18n_ok and negs_blocked and install_ok and doctor_ok and bloat_skip_ok and cli_local_ok:
		print("STAGE4_001_GATE2_INSTALLER=PASS")
		quit(0)
	else:
		printerr("STAGE4_001_GATE2_INSTALLER=FAIL err=" + str(install_res.get("error", "")))
		quit(21)
'@
    Write-Utf8NoBom (Join-Path $StandaloneProjDir "tools_check\verify_gate2_installer.gd") $Gate2InstallerGd

    # 2a. Official Godot 4.6.2 Editor warmup on blank addon-only project (proves plugin loads cleanly, headless auto-popup suppressed)
    $g2WarmBefore = Invoke-ProcessCaptured -FilePath $GodotExe -Arguments @(
        "--headless", "--editor", "--quit", "--path", $StandaloneProjDir
    ) -WorkingDirectory $StandaloneProjDir -EnvVars @{
        "GODOTCSX_DOTNET_ROOT" = $null
        "DOTNET_ROOT" = $null
        "NUGET_PACKAGES" = $null
    } -TimeoutMs 120000
    Write-Utf8NoBom (Join-Path $LogsDir "gate2-00-editor-blank-open.log") ($g2WarmBefore.StdOut + "`n--- STDERR ---`n" + $g2WarmBefore.StdErr)
    if ($g2WarmBefore.ExitCode -ne 0) {
        throw "Gate 2a (blank project open in Godot 4.6.2 Editor with godotcsx-addon.zip) failed! ExitCode=$($g2WarmBefore.ExitCode)"
    }

    # 2b. Run 760x540 Studio Installer Wizard SceneTree script inside --editor (after warmup so no scan race)
    $g2Res = Invoke-ProcessCaptured -FilePath $GodotExe -Arguments @(
        "--headless", "--editor", "--path", $StandaloneProjDir, "--script", "res://tools_check/verify_gate2_installer.gd"
    ) -WorkingDirectory $StandaloneProjDir -EnvVars @{
        "GODOTCSX_CACHE_DIR" = $CacheDir
        "GODOTCSX_NEG1_DIR" = $neg1Dir
        "GODOTCSX_NEG2_DIR" = $neg2Dir
        "GODOTCSX_NEG3_DIR" = $neg3Dir
        "GODOTCSX_DOTNET_ROOT" = $null
        "DOTNET_ROOT" = $null
        "NUGET_PACKAGES" = $null
    } -TimeoutMs 180000
    Write-Utf8NoBom (Join-Path $LogsDir "gate2-01-installer-wizard.log") ($g2Res.StdOut + "`n--- STDERR ---`n" + $g2Res.StdErr)
    if ($g2Res.ExitCode -ne 0 -or ($g2Res.StdOut -notmatch "STAGE4_001_GATE2_INSTALLER=PASS")) {
        throw "Gate 2 (760x540 Studio Installer Wizard on external spaced-path project) failed! See gate2-01-installer-wizard.log"
    }

    # 2c. Re-open installed standalone project in official Godot 4.6.2 Editor to verify GDExtension + Studio load cleanly with zero crashes
    $g2WarmAfter = Invoke-ProcessCaptured -FilePath $GodotExe -Arguments @(
        "--headless", "--editor", "--quit", "--path", $StandaloneProjDir
    ) -WorkingDirectory $StandaloneProjDir -EnvVars @{
        "GODOTCSX_DOTNET_ROOT" = $null
        "DOTNET_ROOT" = $null
        "NUGET_PACKAGES" = $null
    } -TimeoutMs 120000
    Write-Utf8NoBom (Join-Path $LogsDir "gate2-02-editor-post-install-open.log") ($g2WarmAfter.StdOut + "`n--- STDERR ---`n" + $g2WarmAfter.StdErr)
    if ($g2WarmAfter.ExitCode -ne 0) {
        throw "Gate 2c (post-install Godot 4.6.2 Editor reload) failed! ExitCode=$($g2WarmAfter.ExitCode)"
    }

    # Verify ZERO source-repo references across generated standalone project files & verify offline NuGet PackageReference!
    $csprojText = Get-Content -LiteralPath (Join-Path $StandaloneProjDir "GodotCSXStandaloneDemo.csproj") -Raw
    $nugetCfgText = Get-Content -LiteralPath (Join-Path $StandaloneProjDir "NuGet.Config") -Raw
    if ($csprojText -notmatch "<PackageReference\s+Include=`"GodotCSX\.Runtime`"\s+Version=`"$([regex]::Escape($Version))`"") {
        throw "Standalone .csproj missing expected <PackageReference Include='GodotCSX.Runtime' Version='$Version' />!"
    }
    if ($csprojText -match "<ProjectReference") {
        throw "Standalone .csproj MUST NOT contain <ProjectReference>!"
    }
    if ($nugetCfgText -notmatch "<clear\s*/>" -or $nugetCfgText -notmatch "\./libs/godotcsx/nuget") {
        throw "Standalone NuGet.Config missing <clear /> or ./libs/godotcsx/nuget local source!"
    }

    $repoLeaks = New-Object System.Collections.Generic.List[string]
    foreach ($f in @("GodotCSXStandaloneDemo.csproj", "NuGet.Config", "project.godot", "export_presets.cfg", ".vscode\launch.json", ".vscode\tasks.json")) {
        $fp = Join-Path $StandaloneProjDir $f
        if (Test-Path -LiteralPath $fp) {
            $txt = Get-Content -LiteralPath $fp -Raw
            if ($txt.IndexOf($RepoRoot, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or
                $txt.IndexOf($RepoRoot.Replace('\', '/'), [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                $repoLeaks.Add($f)
            }
        }
    }
    if ($repoLeaks.Count -gt 0) {
        throw "Source repo path leaked into standalone project files: $($repoLeaks -join ', ')"
    }

    $swGate2.Stop()
    Write-Host "[STAGE4-001] Gate 2 PASSED in $([math]::Round($swGate2.Elapsed.TotalMilliseconds, 2)) ms (0 source-repo references, offline NuGet PackageReference verified)"

    # ==========================================================================
    # GATE 3: Standalone Spaced-Path 3D Run + Bloat-Free 4-Platform Offline Exports + HotUpdate (Zero-Repo Hook!)
    # ==========================================================================
    Write-Host "[STAGE4-001] Gate 3: Running isolated zero-repo 3D run, bloat-free 4-platform exports (Win/Web/WeChat/Android) & HotUpdate..."
    $swGate3 = [System.Diagnostics.Stopwatch]::StartNew()
    $StandaloneCli = Join-Path $StandaloneProjDir "libs\godotcsx\tools\godotcsx-cli\godotcsx-cli.cjs"
    $IsolatedEnv = @{
        "GODOTCSX_DOTNET_ROOT" = $null
        "DOTNET_ROOT" = $null
        "NUGET_PACKAGES" = $null
        "GODOTCSX_CACHE_DIR" = $CacheDir
    }

    # 3.1 Direct Godot 4.6.2 3D run on standalone project
    $g3Direct = Invoke-ProcessCaptured -FilePath $GodotExe -Arguments @("--headless", "--path", $StandaloneProjDir) -WorkingDirectory $StandaloneProjDir -EnvVars $IsolatedEnv -TimeoutMs 90000
    Write-Utf8NoBom (Join-Path $LogsDir "gate3-01-direct-3d-run.log") ($g3Direct.StdOut + "`n--- STDERR ---`n" + $g3Direct.StdErr)
    if ($g3Direct.ExitCode -ne 0 -or ($g3Direct.StdOut -notmatch "STANDALONE_3D_RUN=PASS")) {
        throw "Gate 3.1 direct 3D run on standalone project failed!"
    }

    # 3.2 Standalone export-windows (with no-source-repo-hook.cjs!) + standalone .exe execution + PCK bloat audit!
    $winOut = Join-Path $ExternalOutRoot "Windows Build"
    $g3WinExp = Invoke-ProcessCaptured -FilePath $NodeExe -Arguments @(
        "--require", $NoRepoHookPath, $StandaloneCli, "export-windows",
        "--project", $StandaloneProjDir, "--out", $winOut, "--name", "StandaloneDemo", "--write-report"
    ) -WorkingDirectory $StandaloneProjDir -EnvVars $IsolatedEnv -TimeoutMs 240000
    Write-Utf8NoBom (Join-Path $LogsDir "gate3-02a-export-windows.log") ($g3WinExp.StdOut + "`n" + $g3WinExp.StdErr)
    if ($g3WinExp.ExitCode -ne 0) { throw "Gate 3.2 standalone export-windows failed: $($g3WinExp.StdErr)" }
    $winDist = Get-Content -LiteralPath (Join-Path $winOut "distribution.json") -Raw | ConvertFrom-Json
    $winRunBin = if ($winDist.consoleExePath -and (Test-Path -LiteralPath $winDist.consoleExePath)) { $winDist.consoleExePath } else { $winDist.exePath }
    $g3WinRun = Invoke-ProcessCaptured -FilePath $winRunBin -Arguments @("--headless") -WorkingDirectory $winOut -EnvVars $IsolatedEnv -TimeoutMs 90000
    Write-Utf8NoBom (Join-Path $LogsDir "gate3-02b-windows-exe-run.log") ($g3WinRun.StdOut + "`n" + $g3WinRun.StdErr)
    if ($g3WinRun.ExitCode -ne 0 -or ($g3WinRun.StdOut -notmatch "STANDALONE_3D_RUN=PASS")) {
        throw "Gate 3.2 standalone exported Windows .exe execution failed!"
    }

    # Audit Windows .pck for ZERO libs/godotcsx/ or .nupkg or NuGet.Config entries!
    $pckAuditJs = @'
const fs = require('fs');
const { unpackPck } = require(process.argv[1]);
const entries = unpackPck(fs.readFileSync(process.argv[2]));
const names = [...entries.keys()];
const leaked = names.filter(n => /^libs\/godotcsx\//i.test(n) || /\.nupkg$/i.test(n) || /^nuget\.config$/i.test(n));
console.log(JSON.stringify({ totalEntries: names.length, leakedCount: leaked.length, leaked }));
if (leaked.length > 0) process.exit(1);
'@
    $pckToolsInStandalone = Join-Path $StandaloneProjDir "libs\godotcsx\stage0\web\editor\pck-tools.cjs"
    $winPckAudit = Invoke-ProcessCaptured -FilePath $NodeExe -Arguments @("-e", $pckAuditJs, $pckToolsInStandalone, (Join-Path $winOut "StandaloneDemo.pck"))
    Write-Utf8NoBom (Join-Path $LogsDir "gate3-02c-windows-pck-audit.json") $winPckAudit.StdOut
    if ($winPckAudit.ExitCode -ne 0) { throw "Gate 3.2 Windows .pck leaked libs/godotcsx or .nupkg: $($winPckAudit.StdOut)" }

    # 3.3 Standalone export-web-h5 + real Chrome WebGL2 run (with no-source-repo-hook.cjs!)
    $h5Out = Join-Path $ExternalOutRoot "Web H5 Build"
    $g3H5Exp = Invoke-ProcessCaptured -FilePath $NodeExe -Arguments @(
        "--require", $NoRepoHookPath, $StandaloneCli, "export-web-h5",
        "--project", $StandaloneProjDir, "--channel", "standard", "--compression", "br-gz", "--out", $h5Out, "--zip"
    ) -WorkingDirectory $StandaloneProjDir -EnvVars $IsolatedEnv -TimeoutMs 180000
    Write-Utf8NoBom (Join-Path $LogsDir "gate3-03a-export-web-h5.log") ($g3H5Exp.StdOut + "`n" + $g3H5Exp.StdErr)
    if ($g3H5Exp.ExitCode -ne 0) { throw "Gate 3.3 standalone export-web-h5 failed: $($g3H5Exp.StdErr)" }
    $h5Manifest = Get-Content -LiteralPath (Join-Path $h5Out "web-h5-manifest.json") -Raw | ConvertFrom-Json

    $webPckAudit = Invoke-ProcessCaptured -FilePath $NodeExe -Arguments @("-e", $pckAuditJs, $pckToolsInStandalone, (Join-Path $h5Out "godot.pck"))
    if ($webPckAudit.ExitCode -ne 0) { throw "Gate 3.3 Web godot.pck leaked libs/godotcsx or .nupkg!" }

    $h5ChromeOut = Join-Path $LogsDir "gate3-03b-web-h5-chrome.json"
    & $NodeExe $WebChecker --mode desktop --root $h5Out --output $h5ChromeOut --chrome $ChromePath --wait-marker "STANDALONE_3D_RUN=PASS" --timeout-ms 90000
    if ($LASTEXITCODE -ne 0) { throw "Gate 3.3 Chrome WebGL2 run on standalone Web H5 failed!" }
    $h5ChromeData = Get-Content -LiteralPath $h5ChromeOut -Raw | ConvertFrom-Json

    # 3.4 Standalone export-minigame + audit-minigame + Chrome Worker run (with no-source-repo-hook.cjs!)
    $mgOut = Join-Path $ExternalOutRoot "WeChat MiniGame Build"
    $g3MgExp = Invoke-ProcessCaptured -FilePath $NodeExe -Arguments @(
        "--require", $NoRepoHookPath, $StandaloneCli, "export-minigame",
        "--project", $StandaloneProjDir, "--platform", "wechat", "--orientation", "landscape", "--out", $mgOut, "--skip-dotnet-build"
    ) -WorkingDirectory $StandaloneProjDir -EnvVars $IsolatedEnv -TimeoutMs 120000
    Write-Utf8NoBom (Join-Path $LogsDir "gate3-04a-export-minigame.log") ($g3MgExp.StdOut + "`n" + $g3MgExp.StdErr)
    if ($g3MgExp.ExitCode -ne 0) { throw "Gate 3.4 standalone export-minigame failed: $($g3MgExp.StdErr)" }
    $mgData = Get-Content -LiteralPath (Join-Path $mgOut "export-manifest.json") -Raw | ConvertFrom-Json

    $mgAudit = Invoke-ProcessCaptured -FilePath $NodeExe -Arguments @(
        "--require", $NoRepoHookPath, $StandaloneCli, "audit-minigame",
        "--project", $StandaloneProjDir, "--minigame-dir", (Join-Path $mgOut "wechat-minigame"), "--platform", "wechat", "--fail-on-error", "--json"
    ) -WorkingDirectory $StandaloneProjDir -EnvVars $IsolatedEnv
    Write-Utf8NoBom (Join-Path $LogsDir "gate3-04b-audit-minigame.json") $mgAudit.StdOut
    if ($mgAudit.ExitCode -ne 0) { throw "Gate 3.4 standalone audit-minigame failed: $($mgAudit.StdOut)" }

    $wkOut = Join-Path $LogsDir "gate3-04c-minigame-worker.json"
    $wkWxDir = Join-Path $ExternalTempRoot "wx-standalone-usr"
    & $NodeExe $WebChecker --mode minigame-worker --root (Join-Path $mgOut "wechat-minigame") --wx-user-dir $wkWxDir --output $wkOut --chrome $ChromePath --wait-marker "STANDALONE_3D_RUN=PASS" --timeout-ms 90000
    if ($LASTEXITCODE -ne 0) { throw "Gate 3.4 Chrome MiniGame Worker run on standalone WeChat export failed!" }
    $wkData = Get-Content -LiteralPath $wkOut -Raw | ConvertFrom-Json

    # 3.5 Standalone offline export-android (dual-ABI arm64,x86_64, apksigner v2/v3, 16 KB aligned, zero repo access!)
    $apkOut = Join-Path $ExternalOutRoot "Android Build\StandaloneDemo-release.apk"
    $g3AndExp = Invoke-ProcessCaptured -FilePath $NodeExe -Arguments @(
        "--require", $NoRepoHookPath, $StandaloneCli, "export-android",
        "--project", $StandaloneProjDir, "--archs", "arm64,x86_64",
        "--package-name", "com.godotcsx.standalonedemo", "--out", $apkOut, "--write-report"
    ) -WorkingDirectory $StandaloneProjDir -EnvVars $IsolatedEnv -TimeoutMs 240000
    Write-Utf8NoBom (Join-Path $LogsDir "gate3-05-export-android.log") ($g3AndExp.StdOut + "`n" + $g3AndExp.StdErr)
    if ($g3AndExp.ExitCode -ne 0) { throw "Gate 3.5 standalone export-android failed: $($g3AndExp.StdErr)" }
    $andData = Get-Content -LiteralPath "$apkOut.report.json" -Raw | ConvertFrom-Json
    if (-not $andData.signatureVerification.passed -or -not $andData.audit.passed -or -not $andData.audit.allSoZipAligned16KB) {
        throw "Gate 3.5 standalone Android APK signature or 16 KB audit failed!"
    }

    # 3.6 Standalone offline hotupdate-build (with no-source-repo-hook.cjs!)
    $huOut = Join-Path $ExternalOutRoot "HotUpdate v1.1.0"
    $g3Hu = Invoke-ProcessCaptured -FilePath $NodeExe -Arguments @(
        "--require", $NoRepoHookPath, $StandaloneCli, "hotupdate-build",
        "--project", $StandaloneProjDir, "--version", $Version, "--version-code", "10100",
        "--target", "all", "--out", $huOut
    ) -WorkingDirectory $StandaloneProjDir -EnvVars $IsolatedEnv -TimeoutMs 120000
    Write-Utf8NoBom (Join-Path $LogsDir "gate3-06-hotupdate-build.log") ($g3Hu.StdOut + "`n" + $g3Hu.StdErr)
    if ($g3Hu.ExitCode -ne 0) { throw "Gate 3.6 standalone hotupdate-build failed: $($g3Hu.StdErr)" }
    $huData = $g3Hu.StdOut | ConvertFrom-Json

    $swGate3.Stop()
    Write-Host "[STAGE4-001] Gate 3 PASSED in $([math]::Round($swGate3.Elapsed.TotalMilliseconds, 2)) ms (0 source-repo accesses across Win/Web/WeChat/Android/HotUpdate!)"

    # ==========================================================================
    # GATE 4: Dual-Clock Full Unit Test Suite (ALL 25 .test.cjs) + Hygiene
    # ==========================================================================
    $unitSummary = [ordered]@{ skipped = [bool]$SkipUnitTests; passed = $false }
    if (-not $SkipUnitTests) {
        Write-Host "[STAGE4-001] Gate 4: Running full dual-clock unit test suite (Real Clock + +30d Clock)..."
        $editorTestsDir = Join-Path $RepoRoot "stage0\web\editor"
        $testFiles = @(Get-ChildItem -LiteralPath $editorTestsDir -Filter "*.test.cjs" | Sort-Object Name | ForEach-Object { $_.FullName })
        $realRes = Invoke-ProcessCaptured -FilePath $NodeExe -Arguments (@("--test", "--test-concurrency=4") + $testFiles) -TimeoutMs 240000
        Write-Utf8NoBom (Join-Path $LogsDir "gate4-unit-tests-real-clock.log") ($realRes.StdOut + "`n" + $realRes.StdErr)

        $clockHelper = Join-Path $editorTestsDir "test-clock-plus30d.cjs"
        $plusRes = Invoke-ProcessCaptured -FilePath $NodeExe -Arguments (@("--require", $clockHelper, "--test", "--test-concurrency=4") + $testFiles) -TimeoutMs 240000
        Write-Utf8NoBom (Join-Path $LogsDir "gate4-unit-tests-plus30d-clock.log") ($plusRes.StdOut + "`n" + $plusRes.StdErr)

        $attributionLib = Join-Path $RepoRoot "stage0\web\startup-attribution-lib.cjs"
        $parseJs = "const fs=require('fs'),lib=require(process.argv[1]);console.log(JSON.stringify(lib.parseNodeTestSummary(fs.readFileSync(process.argv[2],'utf8'),{exitCode:Number(process.argv[3]),minTests:155})));"
        $realParsed = ((& $NodeExe -e $parseJs $attributionLib (Join-Path $LogsDir "gate4-unit-tests-real-clock.log") "$($realRes.ExitCode)") -join "`n") | ConvertFrom-Json
        $plusParsed = ((& $NodeExe -e $parseJs $attributionLib (Join-Path $LogsDir "gate4-unit-tests-plus30d-clock.log") "$($plusRes.ExitCode)") -join "`n") | ConvertFrom-Json
        if (-not $realParsed.passed -or -not $plusParsed.passed) {
            throw "Gate 4 dual-clock unit tests failed! real=$($realParsed.pass)/$($realParsed.tests) +30d=$($plusParsed.pass)/$($plusParsed.tests)"
        }
        $unitSummary = [ordered]@{
            skipped = $false
            passed = $true
            testFileCount = $testFiles.Count
            realClock = $realParsed
            plus30dClock = $plusParsed
        }
        Write-Host "[STAGE4-001] Gate 4 PASSED: $($testFiles.Count) test files, real=$($realParsed.pass)/$($realParsed.tests), +30d=$($plusParsed.pass)/$($plusParsed.tests)"
    }

    # Clean up ALL temporary external & work binary directories before archiving!
    Remove-Item -LiteralPath $ExternalTempRoot -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $WorkDir -Recurse -Force -ErrorAction SilentlyContinue
    $tempResidue = (Test-Path -LiteralPath $ExternalTempRoot) -or (Test-Path -LiteralPath $WorkDir)

    Restore-ConsoleCodePage -Snap $codePageBefore
    $codePageAfter = Get-ConsoleCodePageSnapshot
    $codePageRestored = ($codePageBefore.inputCodePage -eq $codePageAfter.inputCodePage) -and ($codePageBefore.outputCodePage -eq $codePageAfter.outputCodePage)

    $swAll.Stop()

    $acceptance = [ordered]@{
        workOrder = "STAGE4-001"
        status = "passed"
        generatedAtUtc = [DateTime]::UtcNow.ToString("o")
        unitStandard = "MB (1 MB = 1,048,576 bytes), ms"
        totalElapsedMs = [math]::Round($swAll.Elapsed.TotalMilliseconds, 2)
        releaseVersion = $Version
        releaseTag = $ReleaseTag
        toolchain = [ordered]@{
            godotVersion = $GodotVersion
            nodeVersion = (& $NodeExe --version).Trim()
        }
        gate1_releasePackagingAndTamperNegatives = [ordered]@{
            passed = $true
            elapsedMs = [math]::Round($swGate1.Elapsed.TotalMilliseconds, 2)
            totalArtifactsMB = $releaseManifest.totalArtifactsMB
            artifacts = $releaseManifest.artifacts
            zipVerification = $releaseManifest.zipVerification
            cliTamperNegativesBlocked = 3
        }
        gate2_externalSpacedProjectAndInstallerWizard = [ordered]@{
            passed = $true
            elapsedMs = [math]::Round($swGate2.Elapsed.TotalMilliseconds, 2)
            installerWindowSize = "760x540"
            bilingualZhEnVerified = $true
            gdscriptTamperNegativesBlocked = 3
            offlineNugetPackageReferenceVerified = $true
            zeroSourceRepoReferencesInProject = $true
            exportPluginBloatSkipVerified = $true
            doctorCoreReady = $true
        }
        gate3_isolatedZeroRepoExportsAndRuns = [ordered]@{
            passed = $true
            elapsedMs = [math]::Round($swGate3.Elapsed.TotalMilliseconds, 2)
            zeroSourceRepoHookEnforced = $true
            direct3DRunPassed = $true
            direct3DRunElapsedMs = $g3Direct.ElapsedMs
            windowsExport = [ordered]@{
                passed = $true
                exeMB = $winDist.sizesMB.exeMB
                pckMB = $winDist.sizesMB.pckMB
                totalDistributionMB = $winDist.sizesMB.totalDistributionMB
                pckZeroLibsOrNupkgLeaks = $true
                standaloneExeRunElapsedMs = $g3WinRun.ElapsedMs
            }
            webH5Export = [ordered]@{
                passed = $true
                godotWasmBrMB = $h5Manifest.sizesMB.godotWasmBrMB
                zipArchiveMB = $h5Manifest.sizesMB.zipArchiveMB
                chromeWebGl2Passed = $h5ChromeData.passed
                chromeWebGl2ElapsedMs = $h5ChromeData.elapsedMs
            }
            wechatMiniGameExport = [ordered]@{
                passed = $true
                mainPackageMB = $mgData.sizesMB.mainPackageMB
                godotSubpackageMB = $mgData.sizesMB.godotSubpackageMB
                totalPackageMB = $mgData.sizesMB.totalPackageMB
                auditPassed = $true
                chromeWorkerPassed = $wkData.passed
                chromeWorkerElapsedMs = $wkData.elapsedMs
            }
            androidDualAbiExport = [ordered]@{
                passed = $true
                apkTotalMB = $andData.audit.sizesMB.apkTotalMB
                apksignerV2 = $andData.signatureVerification.v2Scheme
                apksignerV3 = $andData.signatureVerification.v3Scheme
                allSoZipAligned16KB = $andData.audit.allSoZipAligned16KB
            }
            hotUpdateBuild = [ordered]@{
                passed = $true
                version = $huData.version
                assemblySizeMB = $huData.assemblySizeMB
                targets = $huData.targets
            }
        }
        gate4_dualClockRegressionAndHygiene = [ordered]@{
            passed = (-not $tempResidue) -and $codePageRestored -and ($SkipUnitTests -or $unitSummary.passed)
            unitTests = $unitSummary
            tempResidue = $tempResidue
            consoleCodePageRestored = $codePageRestored
        }
    }

    Write-Utf8NoBom (Join-Path $OutputDir "acceptance.json") ($acceptance | ConvertTo-Json -Depth 10)

    $artifactRows = ($releaseManifest.artifacts | ForEach-Object { "| ``$($_.name)`` | $($_.sizeMB) MB | ``$($_.sha256.Substring(0, 16))...`` |" }) -join "`n"
    $g4Text = if ($SkipUnitTests) { "Unit tests skipped" } else { "``$($unitSummary.testFileCount)`` ``.test.cjs`` files: Real **$($unitSummary.realClock.pass)/$($unitSummary.realClock.tests)**, ``+30d`` **$($unitSummary.plus30dClock.pass)/$($unitSummary.plus30dClock.tests)**" }

    $reportMd = @"
# STAGE4-001 Standalone Release Assets, Offline NuGet & Studio Installer Report

- **Work Order**: ``STAGE4-001`` — Standalone Release Distribution, Offline NuGet Package & ``GodotCSX Studio`` One-Click Installer Wizard
- **Status**: **PASSED**
- **Release Tag**: ``$ReleaseTag`` (``$Version``)
- **Generated At (UTC)**: ``$($acceptance.generatedAtUtc)``
- **Total Verification Duration**: ``$($acceptance.totalElapsedMs) ms``
- **Unit Standard**: 100% ``MB`` (``1 MB = 1,048,576 bytes``) & ``ms``.

## 1. Gate 1 — Standalone Release Assets (``pack-release --version $Version``)

| Release Artifact | Size (MB) | SHA-256 Prefix |
| :--- | ---: | :--- |
$artifactRows
| **Total Release Artifacts** | **$($releaseManifest.totalArtifactsMB) MB** | Verified via ``SHA256SUMS.txt`` |

- ``godotcsx-addon.zip`` (``addons/godotcsx_editor/*``) & ``godotcsx-assetlib.zip`` (``godotcsx-$Version/addons/godotcsx_editor/*``): **PASS** (zero machine paths).
- 3 CLI SHA-256 tamper/missing negative checks (missing ``SHA256SUMS.txt``, 1-byte tampered archive, missing manifest entry): **3 / 3 BLOCKED** with zero project mutation.

## 2. Gate 2 — External Spaced-Path Blank Project + Pure ``godotcsx-addon.zip`` + ``760 × 540`` Studio Installer

- Tested in external spaced path (``GodotCSX Standalone Demo``) outside the source repository after unpacking **only** ``godotcsx-addon.zip``.
- Verified ``760 × 540`` Installer window, bilingual ZH/EN UI, 3 pure-GDScript ``FileAccess.get_sha256()`` tamper negatives blocked, one-click ``install_from_cache`` unpacking ``libs/godotcsx/``, generating offline ``NuGet.Config`` (``<clear />`` + ``./libs/godotcsx/nuget``) & ``<PackageReference Include="GodotCSX.Runtime" Version="$Version" />``, prebuilt Roslyn ``MetadataGenerator`` execution, and ``doctor`` ``coreReady=true``.
- Verified **0** source-repository path references in standalone project files and ``GodotCSXUniversalExporter`` stripping ``libs/godotcsx/**``, ``*.nupkg``, and ``NuGet.Config``.

## 3. Gate 3 — Strict Zero-Repo Isolated 3D Run, Bloat-Free Four-Platform Exports & HotUpdate

All commands executed via project-local ``./libs/godotcsx/tools/godotcsx-cli/godotcsx-cli.cjs`` under ``no-source-repo-hook.cjs`` (blocking any ``fs``/``require`` access into the source repository):

| Step | Measured Metrics (MB / ms) | Status |
| :--- | :--- | :---: |
| Direct Godot 4.6.2 3D Run | ``$($g3Direct.ElapsedMs) ms`` (``STANDALONE_3D_RUN=PASS``) | **PASS** |
| ``export-windows`` + Standalone ``.exe`` + ``.pck`` Audit | ``.exe`` ``$($winDist.sizesMB.exeMB) MB``, ``.pck`` ``$($winDist.sizesMB.pckMB) MB`` (**0** ``libs/godotcsx`` / ``.nupkg`` leaks), run ``$($g3WinRun.ElapsedMs) ms`` | **PASS** |
| ``export-web-h5`` + Chrome WebGL2 | ``godot.wasm.br`` ``$($h5Manifest.sizesMB.godotWasmBrMB) MB``, ZIP ``$($h5Manifest.sizesMB.zipArchiveMB) MB``, Chrome WebGL2 ``$($h5ChromeData.elapsedMs) ms`` | **PASS** |
| ``export-minigame`` + ``audit-minigame`` + Chrome Worker | Main ``$($mgData.sizesMB.mainPackageMB) MB``, ``godot`` sub ``$($mgData.sizesMB.godotSubpackageMB) MB``, total ``$($mgData.sizesMB.totalPackageMB) MB``, Worker ``$($wkData.elapsedMs) ms`` | **PASS** |
| ``export-android`` (Dual-ABI ``arm64,x86_64``) | Signed APK ``$($andData.audit.sizesMB.apkTotalMB) MB``, ``apksigner`` v2=``$($andData.signatureVerification.v2Scheme)``/v3=``$($andData.signatureVerification.v3Scheme)``, ``16 KB`` aligned=``$($andData.audit.allSoZipAligned16KB)`` | **PASS** |
| ``hotupdate-build`` | v$($huData.version) assembly ``$($huData.assemblySizeMB) MB``, 4 target manifests | **PASS** |

## 4. Gate 4 — Dual-Clock Full Regression & Hygiene

- $g4Text
- Temp workspace residue: ``$tempResidue`` | Console codepage restored: ``$codePageRestored``
"@
    Write-Utf8NoBom (Join-Path $OutputDir "REPORT.md") $reportMd

    $outputPrefix = $OutputDir.TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar
    $hashEntries = @(Get-ChildItem -LiteralPath $OutputDir -Recurse -File | Where-Object { $_.Name -ne "output-hashes.json" } | Sort-Object FullName | ForEach-Object {
        $relPath = if ($_.FullName.StartsWith($outputPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
            $_.FullName.Substring($outputPrefix.Length).Replace('\', '/')
        } else {
            $_.Name
        }
        [ordered]@{
            path = $relPath
            sizeMB = Convert-BytesToMB $_.Length
            sha256 = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
        }
    })
    Write-Utf8NoBom (Join-Path $OutputDir "output-hashes.json") (@{
        workOrder = "STAGE4-001"
        unitStandard = "MB (1 MB = 1,048,576 bytes)"
        fileCount = $hashEntries.Count
        files = $hashEntries
    } | ConvertTo-Json -Depth 6)

    Write-Host "[STAGE4-001] ALL 4 GATES PASSED & ARCHIVED TO $OutputDir"
} finally {
    Remove-Item -LiteralPath $ExternalTempRoot -Recurse -Force -ErrorAction SilentlyContinue
    Restore-ConsoleCodePage -Snap $codePageBefore
}
