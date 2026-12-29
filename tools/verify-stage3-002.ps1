[CmdletBinding()]
param(
    [string]$TemplateDir = "",
    [string]$OutputDir = "",
    [string]$GodotBin = "",
    [string]$ChromeExe = "",
    [string]$DevToolsCli = "",
    [string]$AppIdConfig = "",
    [int]$Jobs = 10,
    [switch]$SkipTemplateBuild,
    [switch]$SkipDevTools,
    [switch]$SkipUnitTests
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$NodeExe = (Get-Command node).Source
$DotnetExe = Join-Path $RepoRoot ".tools\dotnet-10\dotnet.exe"
if (-not (Test-Path -LiteralPath $DotnetExe)) { $DotnetExe = "dotnet" }
$DotnetRoot = Split-Path $DotnetExe -Parent

function Resolve-GodotConsoleBin {
    param([string]$Explicit)
    $candidates = @()
    if ($Explicit) { $candidates += $Explicit }
    if ($env:GODOT_EDITOR) { $candidates += $env:GODOT_EDITOR }
    if ($env:GODOT_BIN) { $candidates += $env:GODOT_BIN }
    foreach ($drv in [System.IO.DriveInfo]::GetDrives()) {
        if ($drv.DriveType -eq [System.IO.DriveType]::Fixed -and $drv.IsReady) {
            $root = $drv.RootDirectory.FullName
            $candidates += (Join-Path $root "Godot_v4.6.2\Godot_v4.6.2-stable_win64_console.exe")
            $candidates += (Join-Path $root "Godot\Godot_v4.6.2-stable_win64_console.exe")
        }
    }
    foreach ($c in $candidates) {
        if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) { return (Resolve-Path -LiteralPath $c).Path }
    }
    throw "Unable to locate Godot 4.6.2 console binary. Pass -GodotBin or set GODOT_EDITOR."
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

function Resolve-DevToolsCliBin {
    param([string]$Explicit)
    $candidates = @($Explicit, $env:GODOTCSX_WECHAT_DEVTOOLS_CLI)
    foreach ($drv in [System.IO.DriveInfo]::GetDrives()) {
        if ($drv.DriveType -eq [System.IO.DriveType]::Fixed -and $drv.IsReady) {
            $r = $drv.RootDirectory.FullName
            $candidates += (Join-Path $r "Program Files (x86)\Tencent\微信web开发者工具\cli.bat")
            $candidates += (Join-Path $r "Program Files\Tencent\微信web开发者工具\cli.bat")
            $candidates += (Join-Path $r "soft\微信开发工具\微信web开发者工具\cli.bat")
        }
    }
    foreach ($c in $candidates) {
        if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) { return (Resolve-Path -LiteralPath $c).Path }
    }
    return ""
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

function Get-FreeLoopbackPort {
    $l = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    $l.Start()
    $p = ([System.Net.IPEndPoint]$l.LocalEndpoint).Port
    $l.Stop()
    return $p
}

function Invoke-ProcessCaptured {
    param(
        [string]$FilePath,
        [string[]]$Arguments,
        [string]$WorkingDirectory = $RepoRoot,
        [hashtable]$EnvVars = @{},
        [int]$TimeoutMs = 90000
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
        try { $proc.Kill() } catch {}
        throw "Process timed out after ${TimeoutMs} ms: $FilePath $($psi.Arguments)"
    }
    $sw.Stop()
    return [pscustomobject]@{
        ExitCode = $proc.ExitCode
        StdOut = $stdoutTask.GetAwaiter().GetResult()
        StdErr = $stderrTask.GetAwaiter().GetResult()
        ElapsedMs = [math]::Round($sw.Elapsed.TotalMilliseconds, 2)
    }
}

$GodotExe = Resolve-GodotConsoleBin -Explicit $GodotBin
$ChromePath = Resolve-ChromeBin -Explicit $ChromeExe
$DevToolsPath = Resolve-DevToolsCliBin -Explicit $DevToolsCli

if (-not $TemplateDir) { $TemplateDir = Join-Path $RepoRoot ".tools\web-full-template" }
$TemplateDir = [System.IO.Path]::GetFullPath($TemplateDir)
if (-not $OutputDir) { $OutputDir = Join-Path $RepoRoot ".generated-checks\work-orders\stage3\stage3-002\implementation-01" }
$OutputDir = [System.IO.Path]::GetFullPath($OutputDir)
New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null

$LogsDir = Join-Path $OutputDir "logs"
$WorkDir = Join-Path $OutputDir "work"
New-Item -ItemType Directory -Force -Path $LogsDir, $WorkDir | Out-Null

$swAll = [System.Diagnostics.Stopwatch]::StartNew()

# Ensure template exists (or build it)
$TemplateManifestPath = Join-Path $TemplateDir "template-manifest.json"
if (-not $SkipTemplateBuild -or -not (Test-Path -LiteralPath $TemplateManifestPath)) {
    Write-Host "[STAGE3-002] Building Full-Engine Web/WeChat static template..."
    & pwsh -NoProfile -File (Join-Path $RepoRoot "tools\build-web-full-template.ps1") -OutputDir $TemplateDir -Jobs $Jobs
    if ($LASTEXITCODE -ne 0) { throw "build-web-full-template.ps1 failed" }
}
$tplManifest = Get-Content -LiteralPath $TemplateManifestPath -Raw | ConvertFrom-Json
if ($tplManifest.compliance.strictStatus -ne "passed" -or $tplManifest.compliance.strictFullStatus -ne "passed") {
    throw "Template WeChat WASM strict compliance did not pass!"
}

# Copy strict reports to archive logs
Copy-Item -LiteralPath (Join-Path $TemplateDir "strict.json") -Destination (Join-Path $LogsDir "strict.json") -Force
Copy-Item -LiteralPath (Join-Path $TemplateDir "strict-full.json") -Destination (Join-Path $LogsDir "strict-full.json") -Force
Copy-Item -LiteralPath $TemplateManifestPath -Destination (Join-Path $LogsDir "template-manifest.json") -Force

# Ensure FullRuntime, MetadataGenerator, and native Windows GDExtension are ready
& $DotnetExe build (Join-Path $RepoRoot "sdk\GodotCSX.Runtime\FullEngine\GodotCSX.FullRuntime.csproj") -c Release -v minimal | Out-Host
if ($LASTEXITCODE -ne 0) { throw "GodotCSX.FullRuntime build failed" }
& $DotnetExe build (Join-Path $RepoRoot "tools\metadata-generator\GodotCSX.MetadataGenerator.csproj") -c Release -v minimal | Out-Host
if ($LASTEXITCODE -ne 0) { throw "MetadataGenerator build failed" }

$NativeBinDir = Join-Path $RepoRoot "native\godotcsx_runtime\bin"
$NativeRelDll = Join-Path $NativeBinDir "godotcsx_runtime.windows.template_release.x86_64.dll"
$NativeDbgDll = Join-Path $NativeBinDir "godotcsx_runtime.windows.template_debug.x86_64.dll"
if (-not (Test-Path -LiteralPath $NativeRelDll) -or -not (Test-Path -LiteralPath $NativeDbgDll)) {
    & $NodeExe (Join-Path $RepoRoot "tools\build-native-runtime.cjs") --target template_release --target template_debug
    if ($LASTEXITCODE -ne 0) { throw "build-native-runtime.cjs failed" }
}
$RuntimeDllSrc = Join-Path $RepoRoot "sdk\GodotCSX.Runtime\FullEngine\bin\Release\net10.0\GodotCSX.Runtime.dll"
$RuntimeCfgSrc = Join-Path $RepoRoot "sdk\GodotCSX.Runtime\FullEngine\bin\Release\net10.0\GodotCSX.Runtime.runtimeconfig.json"
$FullRuntimeProj = Join-Path $RepoRoot "sdk\GodotCSX.Runtime\FullEngine\GodotCSX.FullRuntime.csproj"

# ==============================================================================
# Scaffold Project 1: Arena3DFull (ZERO MonoWasmHost nodes! Identical on PC/Web/WeChat!)
# ==============================================================================
Write-Host "[STAGE3-002] Scaffolding zero-MonoWasmHost 3D Physics + Unrestricted C# + HotUpdate project (Arena3DFull)..."
$ArenaProj = Join-Path $WorkDir "arena3d-full"
if (Test-Path -LiteralPath $ArenaProj) { Remove-Item -LiteralPath $ArenaProj -Recurse -Force }
New-Item -ItemType Directory -Force -Path $ArenaProj, (Join-Path $ArenaProj "scripts"), (Join-Path $ArenaProj "scenes"), (Join-Path $ArenaProj "data"), (Join-Path $ArenaProj "addons\godotcsx_runtime\bin") | Out-Null

Copy-Item (Join-Path $RepoRoot "native\godotcsx_runtime\godotcsx_runtime.gdextension.template") (Join-Path $ArenaProj "addons\godotcsx_runtime\godotcsx_runtime.gdextension") -Force
Copy-Item $NativeRelDll (Join-Path $ArenaProj "addons\godotcsx_runtime\bin") -Force
Copy-Item $NativeDbgDll (Join-Path $ArenaProj "addons\godotcsx_runtime\bin") -Force

Write-Utf8NoBom (Join-Path $ArenaProj "project.godot") @"
config_version=5

[application]

config/name="Arena3DFull"
run/main_scene="res://scenes/arena_3d_full.tscn"
config/features=PackedStringArray("4.6", "GL Compatibility")

[rendering]

renderer/rendering_method="gl_compatibility"
"@

Write-Utf8NoBom (Join-Path $ArenaProj "Arena3DFull.csproj") @"
<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <AssemblyName>Arena3DFull</AssemblyName>
    <Nullable>enable</Nullable>
    <ImplicitUsings>disable</ImplicitUsings>
    <LangVersion>13.0</LangVersion>
  </PropertyGroup>
  <ItemGroup>
    <ProjectReference Include="$FullRuntimeProj" />
  </ItemGroup>
</Project>
"@

Write-Utf8NoBom (Join-Path $ArenaProj "data\gameplay-config.json") '{"dataVersion":"1.0.0","bonusFactor":1}'

Write-Utf8NoBom (Join-Path $ArenaProj "scenes\arena_3d_full.tscn") @"
[gd_scene load_steps=7 format=3]

[ext_resource type="Script" path="res://scripts/Arena3DFullController.cs" id="1_ctrl"]
[ext_resource type="Script" path="res://scripts/Hero3DFull.cs" id="2_hero"]
[ext_resource type="Script" path="res://scripts/Target3DFull.cs" id="3_target"]

[sub_resource type="BoxShape3D" id="BoxShape3D_floor"]
size = Vector3(20, 1, 20)

[sub_resource type="BoxMesh" id="BoxMesh_floor"]
size = Vector3(20, 1, 20)

[sub_resource type="BoxShape3D" id="BoxShape3D_unit"]
size = Vector3(1, 1, 1)

[sub_resource type="BoxMesh" id="BoxMesh_unit"]
size = Vector3(1, 1, 1)

[node name="ArenaRoot" type="Node3D"]
script = ExtResource("1_ctrl")

[node name="Floor" type="StaticBody3D" parent="."]
transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, -0.5, 0)

[node name="CollisionShape3D" type="CollisionShape3D" parent="Floor"]
shape = SubResource("BoxShape3D_floor")

[node name="MeshInstance3D" type="MeshInstance3D" parent="Floor"]
mesh = SubResource("BoxMesh_floor")

[node name="Hero3D" type="CharacterBody3D" parent="."]
transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0.5, 0)
script = ExtResource("2_hero")
MoveSpeed = 12.0

[node name="CollisionShape3D" type="CollisionShape3D" parent="Hero3D"]
shape = SubResource("BoxShape3D_unit")

[node name="MeshInstance3D" type="MeshInstance3D" parent="Hero3D"]
mesh = SubResource("BoxMesh_unit")

[node name="Target3D" type="StaticBody3D" parent="."]
transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 1.8, 0.5, 0)
script = ExtResource("3_target")
TargetId = "target_full_3d"

[node name="CollisionShape3D" type="CollisionShape3D" parent="Target3D"]
shape = SubResource("BoxShape3D_unit")

[node name="MeshInstance3D" type="MeshInstance3D" parent="Target3D"]
mesh = SubResource("BoxMesh_unit")

[node name="MainCamera" type="Camera3D" parent="."]
transform = Transform3D(1, 0, 0, 0, 0.866, 0.5, 0, -0.5, 0.866, 0, 5, 8)

[node name="Sun" type="DirectionalLight3D" parent="."]

[node name="PulseTimer" type="Timer" parent="."]
wait_time = 0.08
one_shot = true

[node name="HudLayer" type="CanvasLayer" parent="."]

[node name="HudPanel" type="Control" parent="HudLayer"]

[node name="StatusLabel" type="Label" parent="HudLayer/HudPanel"]
text = "BOOT"
"@

$TargetCs = @'
#nullable enable
using Godot;

namespace Arena3DFull;

public partial class Target3DFull : StaticBody3D
{
    [Export] public string TargetId { get; set; } = "target_full_3d";
    public int HitCount { get; private set; }
    public int RegisterHit() => ++HitCount;
}
'@
Write-Utf8NoBom (Join-Path $ArenaProj "scripts\Target3DFull.cs") $TargetCs

$HeroCs = @'
#nullable enable
using Godot;

namespace Arena3DFull;

public partial class Hero3DFull : CharacterBody3D
{
    [Export] public float MoveSpeed { get; set; } = 12.0f;
    [GodotNode("MeshInstance3D")] private MeshInstance3D? _mesh = null;

    public int Score { get; private set; }
    public bool HitTargetConfirmed { get; private set; }
    public Target3DFull? LastHitTarget { get; private set; }

    public override void _Ready()
    {
        if (_mesh != null)
        {
            var mat = new StandardMaterial3D();
            mat.AlbedoColor = new Color(0.2f, 0.8f, 1.0f, 1.0f);
            _mesh.SetSurfaceOverrideMaterial(0, mat);
        }
    }

    public override void _PhysicsProcess(double delta)
    {
        Velocity = new Vector3(MoveSpeed, -9.8f, 0f);
        MoveAndSlide();
        int count = GetSlideCollisionCount();
        for (int i = 0; i < count; i++)
        {
            KinematicCollision3D? col = GetSlideCollision(i);
            if (col == null) continue;
            if (col.GetCollider() is Target3DFull target)
            {
                LastHitTarget = target;
                HitTargetConfirmed = true;
                if (Score < 100)
                {
                    target.RegisterHit();
                    Score += 50;
                }
            }
        }
    }
}
'@
Write-Utf8NoBom (Join-Path $ArenaProj "scripts\Hero3DFull.cs") $HeroCs

$ControllerV100 = @'
#nullable enable
using System;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using Godot;

namespace Arena3DFull;

public sealed record GameplayConfig(string dataVersion, int bonusFactor);
public sealed record TelemetryV1(string Version, int Score, string DataVersion, bool MainThreadOk);

internal sealed class ScopedCheck : IDisposable
{
    public bool Disposed { get; private set; }
    public void Dispose() => Disposed = true;
}

public partial class Arena3DFullController : Node3D
{
    [GodotNode("Hero3D")] private Hero3DFull? _hero = null;
    [GodotNode("Target3D")] private Target3DFull? _target = null;
    [GodotNode("MainCamera")] private Camera3D? _camera = null;
    [GodotNode("Sun")] private DirectionalLight3D? _sun = null;
    [GodotNode("PulseTimer")] private Timer? _timer = null;
    [GodotNode("HudLayer/HudPanel/StatusLabel")] private Label? _label = null;

    public override void _Ready()
    {
        _ = RunAsync();
    }

    private async Task RunAsync()
    {
        try
        {
            if (_hero == null || _target == null || _camera == null || _sun == null || _timer == null || _label == null)
            {
                GD.PrintErr("STAGE3_002_3D_CSHARP_CHECKS=FAIL reason=missing_nodes");
                Finish(10);
                return;
            }

            // 1. try / catch / finally
            bool caught = false;
            bool finallyRan = false;
            try { throw new InvalidOperationException("s302-eh-probe"); }
            catch (InvalidOperationException ex) when (ex.Message == "s302-eh-probe") { caught = true; }
            finally { finallyRan = true; }
            bool ehOk = caught && finallyRan;

            // 2. using / IDisposable
            ScopedCheck probe;
            using (var s = new ScopedCheck()) { probe = s; }
            bool usingOk = probe.Disposed;

            // 3. LINQ
            int[] nums = { 5, 30, 15, 50 };
            int linqSum = nums.Where(x => x >= 15).OrderByDescending(x => x).Sum();
            bool linqOk = linqSum == 95;

            // 4. await ToSignal(Timer, "timeout") + Task.Delay
            _timer.WaitTime = 0.06;
            _timer.OneShot = true;
            _timer.Start();
            await ToSignal(_timer, "timeout");
            bool signalMainOk = GodotSynchronizationContext.IsOnMainThread;

            await Task.Delay(50);
            bool delayMainOk = GodotSynchronizationContext.IsOnMainThread;

            // 5. Wait for 3D physics collision
            int waits = 0;
            while (_hero.Score < 100 && waits < 60)
            {
                await Task.Delay(25);
                waits++;
            }
            bool physics3dOk = _hero.HitTargetConfirmed && ReferenceEquals(_hero.LastHitTarget, _target);

            // 6. Read res://data/gameplay-config.json & System.Text.Json round-trip
            byte[]? cfgBytes = GodotBridge.ReadResFileBytes("res://data/gameplay-config.json");
            GameplayConfig? cfg = cfgBytes != null ? JsonSerializer.Deserialize<GameplayConfig>(Encoding.UTF8.GetString(cfgBytes)) : null;
            string dataVersion = cfg?.dataVersion ?? "missing";
            var rec = new TelemetryV1("1.0.0", _hero.Score, dataVersion, signalMainOk && delayMainOk);
            TelemetryV1? rt = JsonSerializer.Deserialize<TelemetryV1>(JsonSerializer.Serialize(rec));
            bool jsonOk = rt != null && rt.Version == "1.0.0" && rt.Score == _hero.Score && rt.MainThreadOk;

            _label.Text = $"V1.0.0 SCORE={_hero.Score}";
            bool allOk = ehOk && usingOk && linqOk && signalMainOk && delayMainOk && physics3dOk && jsonOk && dataVersion == "1.0.0";

            GD.Print($"STAGE3_002_3D_CSHARP_CHECKS={(allOk ? "PASS" : "FAIL")} version=1.0.0 dataVersion={dataVersion} score={_hero.Score} eh={ehOk} using={usingOk} linq={linqOk} physics3d={physics3dOk} signalMain={signalMainOk} delayMain={delayMainOk} json={jsonOk} heroPos={_hero.Position}");
            if (!allOk)
            {
                Finish(11);
                return;
            }

            HotUpdate.MarkBootHealthy();

            string? huUrl = System.Environment.GetEnvironmentVariable("GODOTCSX_HOTUPDATE_URL");
            if (!string.IsNullOrWhiteSpace(huUrl))
            {
                var res = await HotUpdate.CheckAndUpdateAsync(new HotUpdateOptions
                {
                    ManifestUrl = huUrl,
                    MaxBootFailures = 3,
                    HttpHostNode = this
                });
                GD.Print($"STAGE3_002_HOTUPDATE_INSTALL={(res.Success && res.Updated ? "PASS" : "FAIL")} version={res.Version} slot={res.TargetSlot} pck={res.PatchPckInstalled} err={res.Error}");
                if (!res.Success || !res.Updated)
                {
                    Finish(12);
                    return;
                }
            }

            GD.Print("STAGE3_002_RUN=PASS version=1.0.0");
            Finish(0);
        }
        catch (Exception ex)
        {
            GD.PrintErr($"STAGE3_002_RUN=FAIL ex={ex}");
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
Write-Utf8NoBom (Join-Path $ArenaProj "scripts\Arena3DFullController.cs") $ControllerV100

# ==============================================================================
# Scaffold Project 2: CubeOrbit3D (Independent 3D project to prove zero WASM rebuild!)
# ==============================================================================
$CubeProj = Join-Path $WorkDir "cube-orbit-3d"
if (Test-Path -LiteralPath $CubeProj) { Remove-Item -LiteralPath $CubeProj -Recurse -Force }
New-Item -ItemType Directory -Force -Path $CubeProj, (Join-Path $CubeProj "scripts"), (Join-Path $CubeProj "scenes") | Out-Null

Write-Utf8NoBom (Join-Path $CubeProj "project.godot") @"
config_version=5
[application]
config/name="CubeOrbit3D"
run/main_scene="res://scenes/orbit.tscn"
[rendering]
renderer/rendering_method="gl_compatibility"
"@
Write-Utf8NoBom (Join-Path $CubeProj "CubeOrbit3D.csproj") @"
<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <AssemblyName>CubeOrbit3D</AssemblyName>
    <Nullable>enable</Nullable>
    <ImplicitUsings>disable</ImplicitUsings>
    <LangVersion>13.0</LangVersion>
  </PropertyGroup>
  <ItemGroup>
    <ProjectReference Include="$FullRuntimeProj" />
  </ItemGroup>
</Project>
"@
Write-Utf8NoBom (Join-Path $CubeProj "scripts\OrbitNode.cs") @'
#nullable enable
using Godot;
namespace CubeOrbit3D;
public partial class OrbitNode : Node3D
{
    public override void _Ready()
    {
        GD.Print("STAGE3_002_SECOND_PROJECT=PASS name=CubeOrbit3D");
    }
}
'@
Write-Utf8NoBom (Join-Path $CubeProj "scenes\orbit.tscn") @"
[gd_scene load_steps=2 format=3]
[ext_resource type="Script" path="res://scripts/OrbitNode.cs" id="1"]
[node name="OrbitRoot" type="Node3D"]
script = ExtResource("1")
"@

# ==============================================================================
# GATE 1: Export Arena3DFull (local + remote-url) & CubeOrbit3D using SAME template
# ==============================================================================
Write-Host "[STAGE3-002] Gate 1: Exporting Arena3DFull (local & remote-url) and CubeOrbit3D without rebuilding WASM..."
$ArenaExportDir = Join-Path $WorkDir "export-arena3d-local"
$ArenaRemoteExportDir = Join-Path $WorkDir "export-arena3d-remote"
$CubeExportDir = Join-Path $WorkDir "export-cubeorbit3d"

$expScript = Join-Path $RepoRoot "tools\export-web-and-wechat-full.cjs"
& $NodeExe $expScript --project $ArenaProj --template-dir $TemplateDir --output-dir $ArenaExportDir --max-main-mb 4.0 --max-godot-subpackage-mb 20.0 --max-total-mb 30.0 | Tee-Object -FilePath (Join-Path $LogsDir "gate1-export-arena-local.log")
if ($LASTEXITCODE -ne 0) { throw "Arena3DFull local export failed" }

& $NodeExe $expScript --project $ArenaProj --template-dir $TemplateDir --output-dir $ArenaRemoteExportDir --remote-url "https://cdn.example.invalid/arena3d/" --skip-dotnet-build --max-main-mb 4.0 --max-godot-subpackage-mb 20.0 --max-total-mb 30.0 | Tee-Object -FilePath (Join-Path $LogsDir "gate1-export-arena-remote.log")
if ($LASTEXITCODE -ne 0) { throw "Arena3DFull remote export failed" }

& $NodeExe $expScript --project $CubeProj --template-dir $TemplateDir --output-dir $CubeExportDir --max-main-mb 4.0 --max-godot-subpackage-mb 20.0 --max-total-mb 30.0 | Tee-Object -FilePath (Join-Path $LogsDir "gate1-export-cube.log")
if ($LASTEXITCODE -ne 0) { throw "CubeOrbit3D export failed" }

$expArenaLocal = Get-Content -LiteralPath (Join-Path $ArenaExportDir "export-manifest.json") -Raw | ConvertFrom-Json
$expArenaRemote = Get-Content -LiteralPath (Join-Path $ArenaRemoteExportDir "export-manifest.json") -Raw | ConvertFrom-Json
$expCube = Get-Content -LiteralPath (Join-Path $CubeExportDir "export-manifest.json") -Raw | ConvertFrom-Json

$wasmIdenticalAcrossProjects = (
    ($expArenaLocal.hashes.godotWasmSha256 -eq $tplManifest.hashes.godotWasmSha256) -and
    ($expArenaRemote.hashes.godotWasmSha256 -eq $tplManifest.hashes.godotWasmSha256) -and
    ($expCube.hashes.godotWasmSha256 -eq $tplManifest.hashes.godotWasmSha256) -and
    ($expArenaLocal.hashes.godotWasmBrSha256 -eq $expCube.hashes.godotWasmBrSha256) -and
    ($expArenaLocal.hashes.godotPckSha256 -ne $expCube.hashes.godotPckSha256)
)
if (-not $wasmIdenticalAcrossProjects) {
    throw "Project independence verification failed: WASM hashes diverged or PCKs were identical!"
}
Write-Host "[STAGE3-002] Gate 1 PASSED: main=$($expArenaLocal.sizesMB.mainPackageMB) MB, godotSub=$($expArenaLocal.sizesMB.godotSubpackageMB) MB, total=$($expArenaLocal.sizesMB.totalPackageMB) MB (remote total=$($expArenaRemote.sizesMB.totalPackageMB) MB), WASM 100% identical across distinct 3D projects."

# Also stage Arena3DFull v1.0.0 binaries into ArenaProj/.godotcsx/bin for PC Godot 4.6.2 run!
$ArenaBinDir = Join-Path $ArenaProj ".godotcsx\bin"
New-Item -ItemType Directory -Force -Path $ArenaBinDir | Out-Null
Copy-Item (Join-Path $ArenaProj "bin\Release\net10.0\Arena3DFull.dll") (Join-Path $ArenaBinDir "Arena3DFull.dll") -Force
Copy-Item $RuntimeDllSrc (Join-Path $ArenaBinDir "GodotCSX.Runtime.dll") -Force
Copy-Item $RuntimeCfgSrc (Join-Path $ArenaBinDir "GodotCSX.Runtime.runtimeconfig.json") -Force
# Warm up Godot PC extension_list.cfg once
$null = Invoke-ProcessCaptured -FilePath $GodotExe -Arguments @("--headless", "--editor", "--quit", "--path", $ArenaProj) -TimeoutMs 60000

# ==============================================================================
# GATE 2: Zero-MonoWasmHost 3D Physics + Unrestricted C# Across ALL 4 Targets
# ==============================================================================
Write-Host "[STAGE3-002] Gate 2a: Running Arena3DFull v1.0.0 on Windows PC (Official Godot 4.6.2 + GDExtension)..."
$pcGate2HuDir = Join-Path $WorkDir "pc-gate2-hotupdate"
New-Item -ItemType Directory -Force -Path $pcGate2HuDir | Out-Null
$pcGate2 = Invoke-ProcessCaptured -FilePath $GodotExe -Arguments @("--headless", "--path", $ArenaProj) -EnvVars @{
    "GODOTCSX_DOTNET_ROOT" = $DotnetRoot
    "GODOTCSX_HOTUPDATE_DIR" = $pcGate2HuDir
} -TimeoutMs 60000
Write-Utf8NoBom (Join-Path $LogsDir "gate2-pc.log") ($pcGate2.StdOut + "`n--- STDERR ---`n" + $pcGate2.StdErr)
if ($pcGate2.ExitCode -ne 0 -or ($pcGate2.StdOut -notmatch "STAGE3_002_3D_CSHARP_CHECKS=PASS") -or ($pcGate2.StdOut -notmatch "STAGE3_002_RUN=PASS version=1.0.0")) {
    throw "Gate 2a (Windows PC) failed! See gate2-pc.log"
}
Write-Host "[STAGE3-002] Gate 2a (Windows PC) PASSED in $($pcGate2.ElapsedMs) ms"

$webChecker = Join-Path $RepoRoot "tools\run-stage3-web-check.mjs"

Write-Host "[STAGE3-002] Gate 2b: Running Arena3DFull v1.0.0 on Desktop Web Chrome Headless (WebGL2)..."
$gate2WebOut = Join-Path $LogsDir "gate2-desktop-web.json"
& $NodeExe $webChecker --mode desktop --root (Join-Path $ArenaExportDir "web") --output $gate2WebOut --chrome $ChromePath --wait-marker "STAGE3_002_RUN=PASS version=1.0.0" --timeout-ms 90000
if ($LASTEXITCODE -ne 0) { throw "Gate 2b (Desktop Web Chrome) failed! See $gate2WebOut" }
$gate2Web = Get-Content -LiteralPath $gate2WebOut -Raw | ConvertFrom-Json
if (-not ($gate2Web.lines -join "`n" -match "STAGE3_002_3D_CSHARP_CHECKS=PASS")) { throw "Gate 2b missing 3D C# checks pass marker" }
Write-Host "[STAGE3-002] Gate 2b (Desktop Web Chrome) PASSED in $($gate2Web.elapsedMs) ms"

Write-Host "[STAGE3-002] Gate 2c: Running Arena3DFull v1.0.0 on Chrome MiniGame Worker Host..."
$gate2WorkerOut = Join-Path $LogsDir "gate2-minigame-worker.json"
$gate2WxDir = Join-Path $WorkDir "wx-gate2-usr"
& $NodeExe $webChecker --mode minigame-worker --root (Join-Path $ArenaExportDir "wechat-minigame") --wx-user-dir $gate2WxDir --output $gate2WorkerOut --chrome $ChromePath --wait-marker "STAGE3_002_RUN=PASS version=1.0.0" --timeout-ms 90000
if ($LASTEXITCODE -ne 0) { throw "Gate 2c (Chrome MiniGame Worker) failed! See $gate2WorkerOut" }
$gate2Worker = Get-Content -LiteralPath $gate2WorkerOut -Raw | ConvertFrom-Json
if (-not ($gate2Worker.lines -join "`n" -match "STAGE3_002_3D_CSHARP_CHECKS=PASS")) { throw "Gate 2c missing 3D C# checks pass marker" }
Write-Host "[STAGE3-002] Gate 2c (Chrome MiniGame Worker) PASSED in $($gate2Worker.elapsedMs) ms"

# Also verify CubeOrbit3D second project actually runs on Desktop Web Chrome (proves dynamic Assembly.Load of a different project on identical WASM!)
$gate1CubeRunOut = Join-Path $LogsDir "gate1-cube-web-run.json"
& $NodeExe $webChecker --mode desktop --root (Join-Path $CubeExportDir "web") --output $gate1CubeRunOut --chrome $ChromePath --wait-marker "STAGE3_002_SECOND_PROJECT=PASS" --timeout-ms 90000
if ($LASTEXITCODE -ne 0) { throw "Second project CubeOrbit3D Web execution failed!" }
Write-Host "[STAGE3-002] Second project CubeOrbit3D ran on identical godot.wasm with ZERO WASM rebuild!"

# Gate 2d: Real Local WeChat DevTools IDE
$gate2DevTools = [ordered]@{ status = "skipped"; passed = $false }
if (-not $SkipDevTools -and $DevToolsPath -and ($AppIdConfig -or $env:GODOTCSX_WECHAT_APP_ID)) {
    Write-Host "[STAGE3-002] Gate 2d: Running Arena3DFull v1.0.0 inside Real Local WeChat DevTools IDE..."
    $dtOutDir = Join-Path $LogsDir "gate2-devtools"
    $dtArgs = @(
        (Join-Path $RepoRoot "tools\run-stage3-devtools-check.cjs"),
        "--package-dir", (Join-Path $ArenaExportDir "wechat-minigame"),
        "--output-dir", $dtOutDir,
        "--cli-path", $DevToolsPath,
        "--wait-marker", "STAGE3_002_RUN=PASS version=1.0.0",
        "--timeout-ms", "90000"
    )
    if ($AppIdConfig) { $dtArgs += @("--appid-config", $AppIdConfig) }
    & $NodeExe @dtArgs
    $dtExit = $LASTEXITCODE
    $gate2DevTools = Get-Content -LiteralPath (Join-Path $dtOutDir "devtools-result.json") -Raw | ConvertFrom-Json
    if ($dtExit -ne 0 -or -not $gate2DevTools.passed) {
        throw "Gate 2d (Real WeChat DevTools IDE) failed! See $dtOutDir\devtools-result.json"
    }
    Write-Host "[STAGE3-002] Gate 2d (Real WeChat DevTools IDE) PASSED in $($gate2DevTools.elapsedMs) ms"
} else {
    Write-Host "[STAGE3-002] Gate 2d (WeChat DevTools): skipped or no AppID config supplied (pass -AppIdConfig or GODOTCSX_WECHAT_APP_ID)."
}

# ==============================================================================
# GATE 3: Cross-Platform C# .dll + .pck HotUpdate & Crash Auto-Rollback
# (WITHOUT rebuilding .exe or godot.wasm.br!)
# ==============================================================================
Write-Host "[STAGE3-002] Gate 3: Building HotUpdate packages v1.1.0 (new class + patch.pck), v1.2.0-tampered, and v1.2.0-crash..."
$HuServeRoot = Join-Path $WorkDir "hotupdate-repo"
New-Item -ItemType Directory -Force -Path $HuServeRoot | Out-Null
$HuBuildScript = Join-Path $RepoRoot "tools\hotupdate-build.cjs"

# Build v1.1.0 in a separate copy so base ArenaProj v1.0.0 remains untouched!
$ArenaV110Proj = Join-Path $WorkDir "arena3d-v110-src"
if (Test-Path -LiteralPath $ArenaV110Proj) { Remove-Item -LiteralPath $ArenaV110Proj -Recurse -Force }
Copy-Item -LiteralPath $ArenaProj -Destination $ArenaV110Proj -Recurse -Force

# Add a brand-new C# class HotBonusCalculator (did NOT exist in v1.0.0!)
Write-Utf8NoBom (Join-Path $ArenaV110Proj "scripts\HotBonusCalculator.cs") @'
#nullable enable
using System.Linq;
using System.Threading.Tasks;

namespace Arena3DFull;

public sealed class HotBonusCalculator
{
    public string CalculatorTag => "HotBonusV110";

    public async Task<int> ComputeBonusAsync(int baseScore, int factor)
    {
        await Task.Delay(25);
        int[] weights = { 10, 20, 30, 40 };
        int linqBoost = weights.Where(w => w >= 20).Select(w => w * factor).Sum();
        return baseScore + linqBoost;
    }
}
'@

Write-Utf8NoBom (Join-Path $ArenaV110Proj "scripts\Arena3DFullController.cs") @'
#nullable enable
using System;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using Godot;

namespace Arena3DFull;

public sealed record GameplayConfig(string dataVersion, int bonusFactor);

public partial class Arena3DFullController : Node3D
{
    [GodotNode("Hero3D")] private Hero3DFull? _hero = null;
    [GodotNode("Target3D")] private Target3DFull? _target = null;
    [GodotNode("PulseTimer")] private Timer? _timer = null;

    public override void _Ready()
    {
        _ = RunV110Async();
    }

    private async Task RunV110Async()
    {
        try
        {
            if (_hero == null || _target == null || _timer == null)
            {
                GD.PrintErr("STAGE3_002_RUN=FAIL reason=v110_missing_nodes");
                Finish(20);
                return;
            }

            _timer.WaitTime = 0.05;
            _timer.OneShot = true;
            _timer.Start();
            await ToSignal(_timer, "timeout");

            int waits = 0;
            while (_hero.Score < 100 && waits < 60)
            {
                await Task.Delay(25);
                waits++;
            }

            byte[]? cfgBytes = GodotBridge.ReadResFileBytes("res://data/gameplay-config.json");
            GameplayConfig? cfg = cfgBytes != null ? JsonSerializer.Deserialize<GameplayConfig>(Encoding.UTF8.GetString(cfgBytes)) : null;
            string dataVer = cfg?.dataVersion ?? "missing";
            int factor = cfg?.bonusFactor ?? 0;

            var calc = new HotBonusCalculator();
            int bonus = await calc.ComputeBonusAsync(_hero.Score, factor);
            bool v110Ok = calc.CalculatorTag == "HotBonusV110" && dataVer == "1.1.0" && factor == 3 && bonus == _hero.Score + (20 + 30 + 40) * 3;
            GD.Print($"STAGE3_002_V110_LOGIC={(v110Ok ? "PASS" : "FAIL")} tag={calc.CalculatorTag} dataVersion={dataVer} factor={factor} bonus={bonus}");
            if (!v110Ok)
            {
                Finish(21);
                return;
            }

            HotUpdateState stBeforeMark = HotUpdate.GetState();
            HotUpdate.MarkBootHealthy();

            string? mode = System.Environment.GetEnvironmentVariable("GODOTCSX_HOTUPDATE_MODE");
            if (mode == "verify-rollback")
            {
                bool rbOk = stBeforeMark.ActiveVersion == "1.1.0" &&
                            stBeforeMark.RolledBackFromVersion == "1.2.0-crash" &&
                            stBeforeMark.RollbackCount >= 1;
                GD.Print($"STAGE3_002_ROLLBACK_VERIFIED={(rbOk ? "PASS" : "FAIL")} activeVersion={stBeforeMark.ActiveVersion} rolledBackFrom={stBeforeMark.RolledBackFromVersion} rollbackCount={stBeforeMark.RollbackCount}");
                if (!rbOk)
                {
                    Finish(24);
                    return;
                }
            }

            string? tamperUrl = System.Environment.GetEnvironmentVariable("GODOTCSX_HOTUPDATE_TAMPER_URL");
            if (!string.IsNullOrWhiteSpace(tamperUrl))
            {
                var tamperRes = await HotUpdate.CheckAndUpdateAsync(new HotUpdateOptions
                {
                    ManifestUrl = tamperUrl,
                    MaxBootFailures = 3,
                    HttpHostNode = this
                });
                HotUpdateState afterTamper = HotUpdate.GetState();
                bool tamperRejected = !tamperRes.Success && afterTamper.ActiveVersion == "1.1.0";
                GD.Print($"STAGE3_002_TAMPER_REJECT={(tamperRejected ? "PASS" : "FAIL")} err={tamperRes.Error} activeVersion={afterTamper.ActiveVersion}");
                if (!tamperRejected)
                {
                    Finish(22);
                    return;
                }
            }

            string? crashUrl = System.Environment.GetEnvironmentVariable("GODOTCSX_HOTUPDATE_CRASH_URL");
            if (!string.IsNullOrWhiteSpace(crashUrl))
            {
                var crashRes = await HotUpdate.CheckAndUpdateAsync(new HotUpdateOptions
                {
                    ManifestUrl = crashUrl,
                    MaxBootFailures = 3,
                    HttpHostNode = this
                });
                bool staged = crashRes.Success && crashRes.Updated && crashRes.TargetSlot == "slot-b";
                GD.Print($"STAGE3_002_CRASH_PKG_STAGED={(staged ? "PASS" : "FAIL")} version={crashRes.Version} targetSlot={crashRes.TargetSlot} err={crashRes.Error}");
                if (!staged)
                {
                    Finish(23);
                    return;
                }
            }

            GD.Print($"STAGE3_002_RUN=PASS version=1.1.0 bonus={bonus} dataVersion={dataVer}");
            Finish(0);
        }
        catch (Exception ex)
        {
            GD.PrintErr($"STAGE3_002_RUN=FAIL ex={ex}");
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

$PatchAssetsV110 = Join-Path $WorkDir "patch-assets-v110"
New-Item -ItemType Directory -Force -Path (Join-Path $PatchAssetsV110 "data") | Out-Null
Write-Utf8NoBom (Join-Path $PatchAssetsV110 "data\gameplay-config.json") '{"dataVersion":"1.1.0","bonusFactor":3}'

& $NodeExe $HuBuildScript --project $ArenaV110Proj --assembly-name Arena3DFull --version "1.1.0" --version-code 110 --patch-assets-dir $PatchAssetsV110 --include-metadata --output-dir (Join-Path $HuServeRoot "v1.1.0") | Tee-Object -FilePath (Join-Path $LogsDir "gate3-build-v110.log")
if ($LASTEXITCODE -ne 0) { throw "Failed to build v1.1.0 hotupdate package" }

# Tampered SHA-256 package (negative test)
& $NodeExe $HuBuildScript --assembly-file (Join-Path $HuServeRoot "v1.1.0\Arena3DFull.dll") --assembly-name Arena3DFull --version "1.2.0-tampered" --version-code 120 --tamper-sha256 --output-dir (Join-Path $HuServeRoot "v1.2.0-tampered") | Tee-Object -FilePath (Join-Path $LogsDir "gate3-build-tampered.log")
if ($LASTEXITCODE -ne 0) { throw "Failed to build tampered hotupdate package" }

# Crashing bad package v1.2.0-crash (deliberately crashes before MarkBootHealthy!)
$ArenaCrashProj = Join-Path $WorkDir "arena3d-crash-src"
if (Test-Path -LiteralPath $ArenaCrashProj) { Remove-Item -LiteralPath $ArenaCrashProj -Recurse -Force }
Copy-Item -LiteralPath $ArenaProj -Destination $ArenaCrashProj -Recurse -Force
Write-Utf8NoBom (Join-Path $ArenaCrashProj "scripts\Arena3DFullController.cs") @'
#nullable enable
using System;
using Godot;

namespace Arena3DFull;

public partial class Arena3DFullController : Node3D
{
    public override void _Ready()
    {
        var st = HotUpdate.GetState();
        GD.Print($"STAGE3_002_INTENTIONAL_CRASH=TRIGGERED version=1.2.0-crash slot={st.ActiveSlot} failures={st.ConsecutiveBootFailures}");
        if (!OperatingSystem.IsBrowser())
        {
            GetTree()?.Quit(77);
            return;
        }
        throw new InvalidOperationException("Intentional v1.2.0-crash startup failure before MarkBootHealthy");
    }
}
'@
& $NodeExe $HuBuildScript --project $ArenaCrashProj --assembly-name Arena3DFull --version "1.2.0-crash" --version-code 120 --include-metadata --output-dir (Join-Path $HuServeRoot "v1.2.0-crash") | Tee-Object -FilePath (Join-Path $LogsDir "gate3-build-crash.log")
if ($LASTEXITCODE -ne 0) { throw "Failed to build v1.2.0-crash hotupdate package" }

# --- Gate 3a: Windows PC Full HotUpdate + Tamper Reject + 3-Crash Auto-Rollback ---
Write-Host "[STAGE3-002] Gate 3a: Running PC HotUpdate closed-loop (v1.0.0 -> v1.1.0 -> tamper reject -> 3x crash -> auto-rollback to v1.1.0)..."
$pcHuDir = Join-Path $WorkDir "pc-gate3-hotupdate"
if (Test-Path -LiteralPath $pcHuDir) { Remove-Item -LiteralPath $pcHuDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $pcHuDir | Out-Null

$v110ManPath = (Join-Path $HuServeRoot "v1.1.0\hotupdate.manifest.json")
$tamperManPath = (Join-Path $HuServeRoot "v1.2.0-tampered\hotupdate.manifest.json")
$crashManPath = (Join-Path $HuServeRoot "v1.2.0-crash\hotupdate.manifest.json")

# Step 3a.1: Boot v1.0.0 & install v1.1.0
$pcS1 = Invoke-ProcessCaptured -FilePath $GodotExe -Arguments @("--headless", "--path", $ArenaProj) -EnvVars @{
    "GODOTCSX_DOTNET_ROOT" = $DotnetRoot
    "GODOTCSX_HOTUPDATE_DIR" = $pcHuDir
    "GODOTCSX_HOTUPDATE_URL" = $v110ManPath
} -TimeoutMs 60000
Write-Utf8NoBom (Join-Path $LogsDir "gate3-pc-step1-install-v110.log") ($pcS1.StdOut + "`n" + $pcS1.StdErr)
if ($pcS1.ExitCode -ne 0 -or ($pcS1.StdOut -notmatch "STAGE3_002_HOTUPDATE_INSTALL=PASS")) { throw "Gate 3a Step 1 failed" }

# Step 3a.2: Restart -> v1.1.0 runs + MarkBootHealthy + tamper rejected + stage v1.2.0-crash
$pcS2 = Invoke-ProcessCaptured -FilePath $GodotExe -Arguments @("--headless", "--path", $ArenaProj) -EnvVars @{
    "GODOTCSX_DOTNET_ROOT" = $DotnetRoot
    "GODOTCSX_HOTUPDATE_DIR" = $pcHuDir
    "GODOTCSX_HOTUPDATE_TAMPER_URL" = $tamperManPath
    "GODOTCSX_HOTUPDATE_CRASH_URL" = $crashManPath
} -TimeoutMs 60000
Write-Utf8NoBom (Join-Path $LogsDir "gate3-pc-step2-v110-tamper-stagecrash.log") ($pcS2.StdOut + "`n" + $pcS2.StdErr)
if ($pcS2.ExitCode -ne 0 -or ($pcS2.StdOut -notmatch "STAGE3_002_V110_LOGIC=PASS") -or ($pcS2.StdOut -notmatch "STAGE3_002_TAMPER_REJECT=PASS") -or ($pcS2.StdOut -notmatch "STAGE3_002_CRASH_PKG_STAGED=PASS")) {
    throw "Gate 3a Step 2 failed! See gate3-pc-step2-v110-tamper-stagecrash.log"
}

# Step 3a.3..5: 3 consecutive crash boots on slot-b (v1.2.0-crash)
for ($c = 1; $c -le 3; $c++) {
    $pcCrash = Invoke-ProcessCaptured -FilePath $GodotExe -Arguments @("--headless", "--path", $ArenaProj) -EnvVars @{
        "GODOTCSX_DOTNET_ROOT" = $DotnetRoot
        "GODOTCSX_HOTUPDATE_DIR" = $pcHuDir
    } -TimeoutMs 60000
    Write-Utf8NoBom (Join-Path $LogsDir "gate3-pc-step3-crash-$c.log") ($pcCrash.StdOut + "`n" + $pcCrash.StdErr)
    if ($pcCrash.ExitCode -ne 77 -or ($pcCrash.StdOut -notmatch "STAGE3_002_INTENTIONAL_CRASH=TRIGGERED")) {
        throw "Gate 3a crash attempt $c did not trigger expected crash! Exit=$($pcCrash.ExitCode)"
    }
}

# Step 3a.6: 4th boot -> AUTO-ROLLBACK BEFORE loading bad DLL back to healthy v1.1.0!
$pcRb = Invoke-ProcessCaptured -FilePath $GodotExe -Arguments @("--headless", "--path", $ArenaProj) -EnvVars @{
    "GODOTCSX_DOTNET_ROOT" = $DotnetRoot
    "GODOTCSX_HOTUPDATE_DIR" = $pcHuDir
    "GODOTCSX_HOTUPDATE_MODE" = "verify-rollback"
} -TimeoutMs 60000
Write-Utf8NoBom (Join-Path $LogsDir "gate3-pc-step4-rollback.log") ($pcRb.StdOut + "`n" + $pcRb.StdErr)
if ($pcRb.ExitCode -ne 0 -or ($pcRb.StdOut -notmatch "rolled_back=1") -or ($pcRb.StdOut -notmatch "STAGE3_002_ROLLBACK_VERIFIED=PASS") -or ($pcRb.StdOut -notmatch "STAGE3_002_RUN=PASS version=1.1.0")) {
    throw "Gate 3a Step 4 (PC auto-rollback) failed! See gate3-pc-step4-rollback.log"
}
Write-Host "[STAGE3-002] Gate 3a (Windows PC HotUpdate + Auto-Rollback) PASSED!"

# --- Gate 3b: Desktop Web Chrome Full HotUpdate + Tamper Reject + 3-Crash Auto-Rollback ---
Write-Host "[STAGE3-002] Gate 3b: Running Desktop Web Chrome HotUpdate closed-loop (fixed origin + persistent Chrome profile)..."
$webProfileDir = Join-Path $WorkDir "chrome-profile-gate3-web"
if (Test-Path -LiteralPath $webProfileDir) { Remove-Item -LiteralPath $webProfileDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $webProfileDir | Out-Null
$fixedWebPort = Get-FreeLoopbackPort
$webRoot = Join-Path $ArenaExportDir "web"

& $NodeExe $webChecker --mode desktop --root $webRoot --port $fixedWebPort --user-data-dir $webProfileDir --keep-profile --hotupdate-dir $HuServeRoot --chrome $ChromePath `
    --query "hotupdate-ns=s302_web" --query "hotupdate-url=__ORIGIN__/__hotupdate/v1.1.0/hotupdate.manifest.json" `
    --wait-marker "STAGE3_002_RUN=PASS version=1.0.0" --output (Join-Path $LogsDir "gate3-web-step1-install-v110.json") --timeout-ms 90000
if ($LASTEXITCODE -ne 0) { throw "Gate 3b Step 1 (Desktop Web install v1.1.0) failed" }

& $NodeExe $webChecker --mode desktop --root $webRoot --port $fixedWebPort --user-data-dir $webProfileDir --keep-profile --hotupdate-dir $HuServeRoot --chrome $ChromePath `
    --query "hotupdate-ns=s302_web" `
    --query "hotupdate-tamper-url=__ORIGIN__/__hotupdate/v1.2.0-tampered/hotupdate.manifest.json" `
    --query "hotupdate-crash-url=__ORIGIN__/__hotupdate/v1.2.0-crash/hotupdate.manifest.json" `
    --wait-marker "STAGE3_002_RUN=PASS version=1.1.0" --output (Join-Path $LogsDir "gate3-web-step2-v110-tamper-stagecrash.json") --timeout-ms 90000
if ($LASTEXITCODE -ne 0) { throw "Gate 3b Step 2 (Desktop Web v1.1.0 + tamper + stage crash) failed" }
$webS2 = Get-Content -LiteralPath (Join-Path $LogsDir "gate3-web-step2-v110-tamper-stagecrash.json") -Raw | ConvertFrom-Json
$webS2Text = ($webS2.lines -join "`n")
if (($webS2Text -notmatch "STAGE3_002_V110_LOGIC=PASS") -or ($webS2Text -notmatch "STAGE3_002_TAMPER_REJECT=PASS") -or ($webS2Text -notmatch "STAGE3_002_CRASH_PKG_STAGED=PASS")) {
    throw "Gate 3b Step 2 missing expected markers!"
}

for ($c = 1; $c -le 3; $c++) {
    & $NodeExe $webChecker --mode desktop --root $webRoot --port $fixedWebPort --user-data-dir $webProfileDir --keep-profile --hotupdate-dir $HuServeRoot --chrome $ChromePath `
        --query "hotupdate-ns=s302_web" --crash-marker "STAGE3_002_INTENTIONAL_CRASH=TRIGGERED" `
        --output (Join-Path $LogsDir "gate3-web-step3-crash-$c.json") --timeout-ms 90000
    if ($LASTEXITCODE -ne 0) { throw "Gate 3b crash attempt $c failed" }
}

& $NodeExe $webChecker --mode desktop --root $webRoot --port $fixedWebPort --user-data-dir $webProfileDir --keep-profile --hotupdate-dir $HuServeRoot --chrome $ChromePath `
    --query "hotupdate-ns=s302_web" --query "hotupdate-mode=verify-rollback" `
    --wait-marker "STAGE3_002_RUN=PASS version=1.1.0" --output (Join-Path $LogsDir "gate3-web-step4-rollback.json") --timeout-ms 90000
if ($LASTEXITCODE -ne 0) { throw "Gate 3b Step 4 (Desktop Web auto-rollback) failed" }
$webRb = Get-Content -LiteralPath (Join-Path $LogsDir "gate3-web-step4-rollback.json") -Raw | ConvertFrom-Json
$webRbText = ($webRb.lines -join "`n")
if (($webRbText -notmatch "rolled_back=1") -or ($webRbText -notmatch "STAGE3_002_ROLLBACK_VERIFIED=PASS")) {
    throw "Gate 3b Step 4 missing rollback markers!"
}
Remove-Item -LiteralPath $webProfileDir -Recurse -Force -ErrorAction SilentlyContinue
Write-Host "[STAGE3-002] Gate 3b (Desktop Web Chrome HotUpdate + Auto-Rollback) PASSED!"

# --- Gate 3c: Chrome MiniGame Worker Full HotUpdate + Tamper Reject + 3-Crash Auto-Rollback ---
Write-Host "[STAGE3-002] Gate 3c: Running Chrome MiniGame Worker HotUpdate closed-loop (wxfile://usr persistent FS)..."
$wxHuDir = Join-Path $WorkDir "wx-gate3-usr"
if (Test-Path -LiteralPath $wxHuDir) { Remove-Item -LiteralPath $wxHuDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $wxHuDir | Out-Null
$mgRoot = Join-Path $ArenaExportDir "wechat-minigame"

& $NodeExe $webChecker --mode minigame-worker --root $mgRoot --wx-user-dir $wxHuDir --hotupdate-dir $HuServeRoot --chrome $ChromePath `
    --arg "--hotupdate-url=__ORIGIN__/__hotupdate/v1.1.0/hotupdate.manifest.json" `
    --wait-marker "STAGE3_002_RUN=PASS version=1.0.0" --output (Join-Path $LogsDir "gate3-worker-step1-install-v110.json") --timeout-ms 90000
if ($LASTEXITCODE -ne 0) { throw "Gate 3c Step 1 (Worker install v1.1.0) failed" }

& $NodeExe $webChecker --mode minigame-worker --root $mgRoot --wx-user-dir $wxHuDir --hotupdate-dir $HuServeRoot --chrome $ChromePath `
    --arg "--hotupdate-tamper-url=__ORIGIN__/__hotupdate/v1.2.0-tampered/hotupdate.manifest.json" `
    --arg "--hotupdate-crash-url=__ORIGIN__/__hotupdate/v1.2.0-crash/hotupdate.manifest.json" `
    --wait-marker "STAGE3_002_RUN=PASS version=1.1.0" --output (Join-Path $LogsDir "gate3-worker-step2-v110-tamper-stagecrash.json") --timeout-ms 90000
if ($LASTEXITCODE -ne 0) { throw "Gate 3c Step 2 (Worker v1.1.0 + tamper + stage crash) failed" }
$wkS2 = Get-Content -LiteralPath (Join-Path $LogsDir "gate3-worker-step2-v110-tamper-stagecrash.json") -Raw | ConvertFrom-Json
$wkS2Text = ($wkS2.lines -join "`n")
if (($wkS2Text -notmatch "STAGE3_002_V110_LOGIC=PASS") -or ($wkS2Text -notmatch "STAGE3_002_TAMPER_REJECT=PASS") -or ($wkS2Text -notmatch "STAGE3_002_CRASH_PKG_STAGED=PASS")) {
    throw "Gate 3c Step 2 missing expected markers!"
}

for ($c = 1; $c -le 3; $c++) {
    & $NodeExe $webChecker --mode minigame-worker --root $mgRoot --wx-user-dir $wxHuDir --hotupdate-dir $HuServeRoot --chrome $ChromePath `
        --crash-marker "STAGE3_002_INTENTIONAL_CRASH=TRIGGERED" `
        --output (Join-Path $LogsDir "gate3-worker-step3-crash-$c.json") --timeout-ms 90000
    if ($LASTEXITCODE -ne 0) { throw "Gate 3c crash attempt $c failed" }
}

& $NodeExe $webChecker --mode minigame-worker --root $mgRoot --wx-user-dir $wxHuDir --hotupdate-dir $HuServeRoot --chrome $ChromePath `
    --arg "--hotupdate-mode=verify-rollback" `
    --wait-marker "STAGE3_002_RUN=PASS version=1.1.0" --output (Join-Path $LogsDir "gate3-worker-step4-rollback.json") --timeout-ms 90000
if ($LASTEXITCODE -ne 0) { throw "Gate 3c Step 4 (Worker auto-rollback) failed" }
$wkRb = Get-Content -LiteralPath (Join-Path $LogsDir "gate3-worker-step4-rollback.json") -Raw | ConvertFrom-Json
$wkRbText = ($wkRb.lines -join "`n")
if (($wkRbText -notmatch "rolled_back=1") -or ($wkRbText -notmatch "STAGE3_002_ROLLBACK_VERIFIED=PASS")) {
    throw "Gate 3c Step 4 missing rollback markers!"
}
Write-Host "[STAGE3-002] Gate 3c (Chrome MiniGame Worker HotUpdate + Auto-Rollback) PASSED!"

# ==============================================================================
# GATE 4: Dual-Clock Full Unit Test Suite (ALL 21 .test.cjs + Host/Scanner Regressions)
# ==============================================================================
$unitSummary = [ordered]@{ skipped = [bool]$SkipUnitTests; passed = $false }
if (-not $SkipUnitTests) {
    Write-Host "[STAGE3-002] Gate 4: Running host/scanner regressions and full dual-clock unit tests (real + +30d)..."
    $hostReg = Invoke-ProcessCaptured -FilePath $NodeExe -Arguments @((Join-Path $RepoRoot "stage0\tests\minigame-host-regression.cjs")) -TimeoutMs 60000
    $scanReg = Invoke-ProcessCaptured -FilePath $NodeExe -Arguments @((Join-Path $RepoRoot "stage0\tests\wechat-wasm-scanner-regression.cjs")) -TimeoutMs 60000
    Write-Utf8NoBom (Join-Path $LogsDir "gate4-host-scanner-regression.log") ($hostReg.StdOut + "`n" + $hostReg.StdErr + "`n--- SCANNER ---`n" + $scanReg.StdOut + "`n" + $scanReg.StdErr)
    if ($hostReg.ExitCode -ne 0 -or $scanReg.ExitCode -ne 0) { throw "Host or WASM scanner regression failed!" }

    $editorTestsDir = Join-Path $RepoRoot "stage0\web\editor"
    $testFiles = @(Get-ChildItem -LiteralPath $editorTestsDir -Filter "*.test.cjs" | Sort-Object Name | ForEach-Object { $_.FullName })
    $realRes = Invoke-ProcessCaptured -FilePath $NodeExe -Arguments (@("--test", "--test-concurrency=4") + $testFiles) -TimeoutMs 180000
    Write-Utf8NoBom (Join-Path $LogsDir "gate4-unit-tests-real-clock.log") ($realRes.StdOut + "`n" + $realRes.StdErr)

    $clockHelper = Join-Path $editorTestsDir "test-clock-plus30d.cjs"
    $plusRes = Invoke-ProcessCaptured -FilePath $NodeExe -Arguments (@("--require", $clockHelper, "--test", "--test-concurrency=4") + $testFiles) -TimeoutMs 180000
    Write-Utf8NoBom (Join-Path $LogsDir "gate4-unit-tests-plus30d-clock.log") ($plusRes.StdOut + "`n" + $plusRes.StdErr)

    $attributionLib = Join-Path $RepoRoot "stage0\web\startup-attribution-lib.cjs"
    $realParsed = ((& $NodeExe -e 'const fs=require("fs"),lib=require(process.argv[1]);console.log(JSON.stringify(lib.parseNodeTestSummary(fs.readFileSync(process.argv[2],"utf8"),{exitCode:Number(process.argv[3]),minTests:130})));' $attributionLib (Join-Path $LogsDir "gate4-unit-tests-real-clock.log") "$($realRes.ExitCode)") -join "`n") | ConvertFrom-Json
    $plusParsed = ((& $NodeExe -e 'const fs=require("fs"),lib=require(process.argv[1]);console.log(JSON.stringify(lib.parseNodeTestSummary(fs.readFileSync(process.argv[2],"utf8"),{exitCode:Number(process.argv[3]),minTests:130})));' $attributionLib (Join-Path $LogsDir "gate4-unit-tests-plus30d-clock.log") "$($plusRes.ExitCode)") -join "`n") | ConvertFrom-Json
    if (-not $realParsed.passed -or -not $plusParsed.passed) {
        throw "Dual-clock unit tests failed! real=$($realParsed.pass)/$($realParsed.tests) +30d=$($plusParsed.pass)/$($plusParsed.tests)"
    }
    $unitSummary = [ordered]@{
        skipped = $false
        passed = $true
        testFileCount = $testFiles.Count
        realClock = $realParsed
        plus30dClock = $plusParsed
        minigameHostRegressionPassed = $true
        wasmScannerRegressionPassed = $true
    }
    Write-Host "[STAGE3-002] Gate 4 PASSED: $($testFiles.Count) test files, real=$($realParsed.pass)/$($realParsed.tests), +30d=$($plusParsed.pass)/$($plusParsed.tests)"
}

$swAll.Stop()

# Clean up heavy work scratch directory after logs are archived? Keep logs/, remove work/ binaries from archive!
Remove-Item -LiteralPath $WorkDir -Recurse -Force -ErrorAction SilentlyContinue

# ==============================================================================
# Archive acceptance.json, REPORT.md, and output-hashes.json (100% MB & ms!)
# ==============================================================================
$acceptance = [ordered]@{
    workOrder = "STAGE3-002"
    status = "passed"
    generatedAtUtc = [DateTime]::UtcNow.ToString("o")
    unitStandard = "MB (1 MB = 1,048,576 bytes), ms"
    totalElapsedMs = [math]::Round($swAll.Elapsed.TotalMilliseconds, 2)
    template = [ordered]@{
        profile = $tplManifest.profile
        godotCommit = $tplManifest.godotCommit
        allowedEnginePatchCount = $tplManifest.allowedEnginePatchCount
        allowedEnginePatches = $tplManifest.allowedEnginePatches
        exceptionMode = $tplManifest.exceptionMode
        jiterpreterEnabled = $tplManifest.jiterpreterEnabled
        strictStatus = $tplManifest.compliance.strictStatus
        strictFullStatus = $tplManifest.compliance.strictFullStatus
        sizesMB = $tplManifest.sizesMB
        hashes = $tplManifest.hashes
    }
    gate1_templateAndQuotas = [ordered]@{
        passed = $true
        wasmIdenticalAcrossDistinctProjects = $wasmIdenticalAcrossProjects
        arenaLocalExportMs = $expArenaLocal.timingsMs.totalExportMs
        cubeOrbitExportMs = $expCube.timingsMs.totalExportMs
        localSubpackageSizesMB = $expArenaLocal.sizesMB
        localSubpackageBudgets = $expArenaLocal.budgets
        remoteCdnSizesMB = $expArenaRemote.sizesMB
        remoteCdnBudgets = $expArenaRemote.budgets
    }
    gate2_crossPlatformZeroMonoWasmHost = [ordered]@{
        passed = $true
        windowsPc = [ordered]@{ passed = $true; elapsedMs = $pcGate2.ElapsedMs }
        desktopWebChrome = [ordered]@{ passed = $gate2Web.passed; elapsedMs = $gate2Web.elapsedMs; fatalEventCount = $gate2Web.fatalEventCount }
        wechatMiniGameWorker = [ordered]@{ passed = $gate2Worker.passed; elapsedMs = $gate2Worker.elapsedMs; fatalEventCount = $gate2Worker.fatalEventCount }
        wechatDevToolsIde = [ordered]@{
            status = $gate2DevTools.status
            passed = [bool]$gate2DevTools.passed
            elapsedMs = if ($gate2DevTools.PSObject.Properties['elapsedMs']) { $gate2DevTools.elapsedMs } else { $null }
            libVersion = if ($gate2DevTools.PSObject.Properties['libVersion']) { $gate2DevTools.libVersion } else { $null }
            fatalEventCount = if ($gate2DevTools.PSObject.Properties['fatalEventCount']) { $gate2DevTools.fatalEventCount } else { $null }
        }
    }
    gate3_crossPlatformHotUpdateAndRollback = [ordered]@{
        passed = $true
        wasmOrExeRebuilt = $false
        windowsPc = [ordered]@{ passed = $true; v110Applied = $true; tamperRejected = $true; crashAttempts = 3; autoRolledBackToV110 = $true }
        desktopWebChrome = [ordered]@{ passed = $true; v110Applied = $true; tamperRejected = $true; crashAttempts = 3; autoRolledBackToV110 = $true }
        wechatMiniGameWorker = [ordered]@{ passed = $true; v110Applied = $true; tamperRejected = $true; crashAttempts = 3; autoRolledBackToV110 = $true }
    }
    gate4_dualClockUnitTests = $unitSummary
}

$accPath = Join-Path $OutputDir "acceptance.json"
Write-Utf8NoBom $accPath ($acceptance | ConvertTo-Json -Depth 10)

$dtStatusText = if ($gate2DevTools.passed) { "PASSED ($($gate2DevTools.elapsedMs) ms, 0 fatal events)" } else { "$($gate2DevTools.status)" }
$reportMd = @"
# STAGE3-002 Implementation & Verification Report

- **Work Order**: ``STAGE3-002`` — Full-Engine (2D+3D+Physics) Project-Independent Web/WeChat Static Template & Cross-Platform Dual-Slot C# HotUpdate
- **Status**: **PASSED**
- **Generated At (UTC)**: ``$($acceptance.generatedAtUtc)``
- **Total Verification Duration**: ``$($acceptance.totalElapsedMs) ms``
- **Unit Standard**: All sizes in ``MB`` (``1 MB = 1,048,576 bytes``), all timings in ``ms``.

## 1. Full-Engine Web / WeChat Static Template & Package Quotas (Gate 1)

- **Profile**: ``full-engine-v3`` (Full 2D + 3D + GodotPhysics2D/3D + Navigation2D/3D + GUI + Animation + Audio)
- **Godot 4.6.2 Commit**: ``$($tplManifest.godotCommit)`` (strictly ``$($tplManifest.allowedEnginePatchCount)`` allowed Web patches: ``$($tplManifest.allowedEnginePatches -join ', ')``)
- **Mono Runtime**: ``.NET 10`` (``$($tplManifest.runtimeFrameworkVersion)``, Emscripten ``$($tplManifest.emscriptenVersion)``, ``eh-js``, jiterpreter disabled, dynamic ``Assembly.Load(byte[])``)
- **WeChat WASM Static Compliance**: ``--strict`` = **$($tplManifest.compliance.strictStatus)**, ``strict-full`` = **$($tplManifest.compliance.strictFullStatus)**
- **Project Independence**: Exported two distinct 3D projects (``Arena3DFull`` in ``$($expArenaLocal.timingsMs.totalExportMs) ms`` and ``CubeOrbit3D`` in ``$($expCube.timingsMs.totalExportMs) ms``) with **0 WASM rebuild** — ``godot.wasm`` SHA-256 ``$($tplManifest.hashes.godotWasmSha256)`` and ``godot.wasm.br`` SHA-256 ``$($tplManifest.hashes.godotWasmBrSha256)`` are **100% byte-for-byte identical**.

| Artifact / Package Metric | Local Subpackage Mode (MB) | Remote CDN Mode (MB) | WeChat Quota (MB) | Status |
| --- | ---: | ---: | ---: | --- |
| ``godot.wasm`` (uncompressed) | $($expArenaLocal.sizesMB.godotWasmMB) MB | $($expArenaRemote.sizesMB.godotWasmMB) MB | — | Recorded |
| ``godot.wasm.br`` (Brotli q11) | $($expArenaLocal.sizesMB.godotWasmBrMB) MB | $($expArenaRemote.sizesMB.godotWasmBrMB) MB | <= 20.0000 MB | PASS |
| ``bcl-bundle.gz`` ($($tplManifest.sizesMB.bclAssemblyCount) BCL + ``GodotCSX.Runtime.dll``) | $($tplManifest.sizesMB.bclBundleGzipMB) MB | $($tplManifest.sizesMB.bclBundleGzipMB) MB | — | Recorded |
| ``godot.pck`` (scenes + metadata + ``<Game>.dll`` + BCL) | $($expArenaLocal.sizesMB.godotPckMB) MB | $($expArenaRemote.sizesMB.godotPckMB) MB (CDN) | — | Recorded |
| WeChat Main Package | $($expArenaLocal.sizesMB.mainPackageMB) MB | $($expArenaRemote.sizesMB.mainPackageMB) MB | <= 4.0000 MB | PASS |
| WeChat ``godot`` Subpackage | $($expArenaLocal.sizesMB.godotSubpackageMB) MB | $($expArenaRemote.sizesMB.godotSubpackageMB) MB | <= 20.0000 MB | PASS |
| WeChat ``assets`` Subpackage | $($expArenaLocal.sizesMB.assetsSubpackageMB) MB | $($expArenaRemote.sizesMB.assetsSubpackageMB) MB | — | PASS |
| WeChat Total Package | $($expArenaLocal.sizesMB.totalPackageMB) MB | $($expArenaRemote.sizesMB.totalPackageMB) MB | <= 30.0000 MB | PASS |

## 2. Zero-``MonoWasmHost`` 3D Physics + Unrestricted C# Cross-Platform Matrix (Gate 2)

Same unmodified ``.tscn`` scene (``CharacterBody3D.MoveAndSlide``, ``MeshInstance3D``, ``Camera3D``, ``DirectionalLight3D``, ``try/catch/finally``, ``using``, ``await ToSignal``, ``Task.Delay``, ``LINQ``, ``System.Text.Json``) executed across all targets:

| Platform Target | Elapsed (ms) | Fatal Events | Status |
| --- | ---: | ---: | --- |
| Windows PC (Official Godot 4.6.2 + ``godotcsx_runtime`` GDExtension) | $($pcGate2.ElapsedMs) ms | 0 | **PASS** |
| Desktop Web Chrome Headless (WebGL2) | $($gate2Web.elapsedMs) ms | $($gate2Web.fatalEventCount) | **PASS** |
| Chrome MiniGame Worker Host (Simulated WeChat ``WXWebAssembly``) | $($gate2Worker.elapsedMs) ms | $($gate2Worker.fatalEventCount) | **PASS** |
| Local WeChat DevTools Real IDE | $dtStatusText | $(if ($gate2DevTools.PSObject.Properties['fatalEventCount'] -and $null -ne $gate2DevTools.fatalEventCount) { $gate2DevTools.fatalEventCount } else { 'N/A' }) | $(if ($gate2DevTools.passed) { '**PASS**' } else { $gate2DevTools.status }) |

## 3. Cross-Platform True C# ``.dll`` + ``.pck`` HotUpdate & Crash Auto-Rollback (Gate 3)

Verified on **Windows PC**, **Desktop Web Chrome**, and **Chrome MiniGame Worker** with **zero ``.exe`` or ``godot.wasm.br`` rebuild**:

1. ``v1.0.0`` base runs -> fetches & installs ``v1.1.0`` (new C# class ``HotBonusCalculator`` + ``async/LINQ`` + ``patch.pck`` updating ``res://data/gameplay-config.json`` to ``bonusFactor=3``) into ``slot-a``.
2. Restart -> ``v1.1.0`` new C# class & ``patch.pck`` data execute cleanly and call ``HotUpdate.MarkBootHealthy()``.
3. Tampered SHA-256 ``v1.2.0-tampered`` -> rejected; ``activeVersion`` remains ``1.1.0``.
4. Valid ``v1.2.0-crash`` staged into ``slot-b`` -> 3 consecutive startup crashes before ``MarkBootHealthy()`` -> 4th boot **atomically rolls back before loading bad DLL** back to healthy ``slot-a`` (``v1.1.0``) with ``rolled_back=1`` and ``STAGE3_002_ROLLBACK_VERIFIED=PASS``.

## 4. Dual-Clock Unit & Regression Suite (Gate 4)

- Host & WASM scanner regressions: **PASSED**
- All ``$($unitSummary.testFileCount)`` ``.test.cjs`` files:
  - Real clock: **$($unitSummary.realClock.pass) / $($unitSummary.realClock.tests)** passed
  - ``+30d`` clock: **$($unitSummary.plus30dClock.pass) / $($unitSummary.plus30dClock.tests)** passed
"@
Write-Utf8NoBom (Join-Path $OutputDir "REPORT.md") $reportMd

# Generate output-hashes.json covering all archived evidence files
$hashEntries = @(Get-ChildItem -LiteralPath $OutputDir -Recurse -File | Where-Object { $_.Name -ne "output-hashes.json" } | Sort-Object FullName | ForEach-Object {
    [ordered]@{
        path = ([System.IO.Path]::GetRelativePath($OutputDir, $_.FullName)).Replace('\', '/')
        sizeMB = Convert-BytesToMB $_.Length
        sha256 = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    }
})
Write-Utf8NoBom (Join-Path $OutputDir "output-hashes.json") (@{
    workOrder = "STAGE3-002"
    unitStandard = "MB (1 MB = 1,048,576 bytes)"
    fileCount = $hashEntries.Count
    files = $hashEntries
} | ConvertTo-Json -Depth 6)

Write-Host "[STAGE3-002] ALL GATES PASSED! Archived evidence to $OutputDir"
