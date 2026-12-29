param(
    [string]$GodotBin = "",
    [string]$OutputDir = "",
    [switch]$SkipNativeBuild
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$DotnetExe = Join-Path $RepoRoot ".tools\dotnet-10\dotnet.exe"
if (-not (Test-Path $DotnetExe)) {
    if ($env:GODOTCSX_DOTNET_ROOT -and (Test-Path (Join-Path $env:GODOTCSX_DOTNET_ROOT "dotnet.exe"))) {
        $DotnetExe = Join-Path $env:GODOTCSX_DOTNET_ROOT "dotnet.exe"
    } else {
        $DotnetExe = "dotnet"
    }
}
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
    $cmd = Get-Command "godot4" -ErrorAction SilentlyContinue
    if ($cmd) { $candidates += $cmd.Source }
    $cmd2 = Get-Command "godot" -ErrorAction SilentlyContinue
    if ($cmd2) { $candidates += $cmd2.Source }

    foreach ($c in $candidates) {
        if ($c -and (Test-Path $c)) {
            return (Resolve-Path $c).Path
        }
    }
    throw "Unable to locate Godot 4.6.2 console executable. Set GODOT_EDITOR or pass -GodotBin."
}

function Convert-BytesToMB {
    param([long]$Bytes)
    return [math]::Round($Bytes / 1048576.0, 4)
}

function Get-DirSizeBytes {
    param([string]$Path)
    if (-not (Test-Path $Path)) { return 0L }
    $sum = (Get-ChildItem -Path $Path -Recurse -File -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum
    if ($null -eq $sum) { return 0L }
    return [long]$sum
}

function Write-Utf8NoBom {
    param([string]$Path, [string]$Text)
    $dir = Split-Path $Path -Parent
    if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $enc = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Text, $enc)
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
        if ($null -eq $EnvVars[$k]) {
            $psi.EnvironmentVariables.Remove($k)
        } else {
            $psi.EnvironmentVariables[$k] = [string]$EnvVars[$k]
        }
    }
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    [void]$proc.Start()
    $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
    $stderrTask = $proc.StandardError.ReadToEndAsync()
    $exited = $proc.WaitForExit($TimeoutMs)
    if (-not $exited) {
        try { $proc.Kill($true) } catch {}
        throw "Process timed out after ${TimeoutMs} ms: $FilePath $($psi.Arguments)"
    }
    $sw.Stop()
    return [pscustomobject]@{
        ExitCode = $proc.ExitCode
        StdOut = $stdoutTask.GetAwaiter().GetResult()
        StdErr = $stderrTask.GetAwaiter().GetResult()
        ElapsedMs = [math]::Round($sw.Elapsed.TotalMilliseconds, 2)
        Pid = $proc.Id
    }
}

$GodotExe = Resolve-GodotConsoleBin -Explicit $GodotBin
$GodotVersion = (& $GodotExe --version).Trim()
Write-Host "[STAGE3-001] Godot: $GodotExe ($GodotVersion)"

if (-not $OutputDir) {
    $OutputDir = Join-Path $RepoRoot ".generated-checks\work-orders\stage3\stage3-001\implementation-01"
}
$OutputDir = [System.IO.Path]::GetFullPath($OutputDir)
New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null

$WorkDir = Join-Path $OutputDir "arena3d-project"
if (Test-Path $WorkDir) { Remove-Item -Path $WorkDir -Recurse -Force }
New-Item -ItemType Directory -Path $WorkDir -Force | Out-Null

$EvidenceLogsDir = Join-Path $OutputDir "logs"
New-Item -ItemType Directory -Path $EvidenceLogsDir -Force | Out-Null

# Step 1: Generate Full Godot 4.6.2 C# API & Build GodotCSX.FullRuntime + MetadataGenerator
Write-Host "[STAGE3-001] Step 1: Generating Full Godot 4.6.2 C# API and compiling SDK + MetadataGenerator..."
$apiManifestPath = Join-Path $OutputDir "api-generation-summary.json"
$swApi = [System.Diagnostics.Stopwatch]::StartNew()
& node (Join-Path $RepoRoot "tools\generate-full-godot-csharp-api.cjs") --manifest $apiManifestPath
if ($LASTEXITCODE -ne 0) { throw "generate-full-godot-csharp-api.cjs failed." }
$swApi.Stop()
$apiSummary = Get-Content $apiManifestPath -Raw | ConvertFrom-Json

& $DotnetExe build (Join-Path $RepoRoot "sdk\GodotCSX.Runtime\FullEngine\GodotCSX.FullRuntime.csproj") -c Release -v minimal
if ($LASTEXITCODE -ne 0) { throw "GodotCSX.FullRuntime build failed." }

& $DotnetExe build (Join-Path $RepoRoot "tools\metadata-generator\GodotCSX.MetadataGenerator.csproj") -c Release -v minimal
if ($LASTEXITCODE -ne 0) { throw "MetadataGenerator build failed." }

$RuntimeDllSrc = Join-Path $RepoRoot "sdk\GodotCSX.Runtime\FullEngine\bin\Release\net10.0\GodotCSX.Runtime.dll"
$RuntimeCfgSrc = Join-Path $RepoRoot "sdk\GodotCSX.Runtime\FullEngine\bin\Release\net10.0\GodotCSX.Runtime.runtimeconfig.json"
$MetaGenDll = Join-Path $RepoRoot "tools\metadata-generator\bin\Release\net10.0\GodotCSX.MetadataGenerator.dll"

# Step 2: Ensure native Windows x64 GDExtension DLLs exist
$NativeBinDir = Join-Path $RepoRoot "native\godotcsx_runtime\bin"
$NativeRelDll = Join-Path $NativeBinDir "godotcsx_runtime.windows.template_release.x86_64.dll"
$NativeDbgDll = Join-Path $NativeBinDir "godotcsx_runtime.windows.template_debug.x86_64.dll"
if (-not $SkipNativeBuild -and ((-not (Test-Path $NativeRelDll)) -or (-not (Test-Path $NativeDbgDll)))) {
    Write-Host "[STAGE3-001] Step 2: Building native GDExtension (template_release & template_debug)..."
    & node (Join-Path $RepoRoot "tools\build-native-runtime.cjs") --target template_release --target template_debug
    if ($LASTEXITCODE -ne 0) { throw "build-native-runtime.cjs failed." }
}
if (-not (Test-Path $NativeRelDll)) { throw "Missing native release DLL: $NativeRelDll" }
if (-not (Test-Path $NativeDbgDll)) { throw "Missing native debug DLL: $NativeDbgDll" }

# Step 3: Scaffold standalone 3D + Unrestricted C# verification project (ZERO MonoWasmHost nodes!)
Write-Host "[STAGE3-001] Step 3: Scaffolding Arena3D unrestricted C# verification project..."
$AddonDir = Join-Path $WorkDir "addons\godotcsx_runtime"
$AddonBinDir = Join-Path $AddonDir "bin"
New-Item -ItemType Directory -Path $AddonBinDir -Force | Out-Null
Copy-Item (Join-Path $RepoRoot "native\godotcsx_runtime\godotcsx_runtime.gdextension.template") (Join-Path $AddonDir "godotcsx_runtime.gdextension") -Force
Copy-Item $NativeRelDll $AddonBinDir -Force
Copy-Item $NativeDbgDll $AddonBinDir -Force

$ProjectGodot = @"
config_version=5

[application]

config/name="Arena3DGame"
run/main_scene="res://scenes/arena_3d.tscn"
config/features=PackedStringArray("4.6", "Forward Plus")

[rendering]

renderer/rendering_method="gl_compatibility"
"@
Write-Utf8NoBom (Join-Path $WorkDir "project.godot") $ProjectGodot

$FullRuntimeProj = Join-Path $RepoRoot "sdk\GodotCSX.Runtime\FullEngine\GodotCSX.FullRuntime.csproj"
$GameCsproj = @"
<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <AssemblyName>Arena3DGame</AssemblyName>
    <Nullable>enable</Nullable>
    <ImplicitUsings>disable</ImplicitUsings>
    <LangVersion>13.0</LangVersion>
    <DebugType>portable</DebugType>
  </PropertyGroup>
  <ItemGroup>
    <ProjectReference Include="$FullRuntimeProj" />
  </ItemGroup>
</Project>
"@
Write-Utf8NoBom (Join-Path $WorkDir "Arena3DGame.csproj") $GameCsproj

$Target3DCs = @'
#nullable enable
using Godot;

namespace Arena3D;

public partial class Target3D : StaticBody3D
{
    [Export] public string TargetId { get; set; } = "target_alpha";
    [PersistState] public int HitCount { get; set; }

    public int RegisterHit()
    {
        HitCount++;
        return HitCount;
    }
}
'@
Write-Utf8NoBom (Join-Path $WorkDir "scripts\Target3D.cs") $Target3DCs

$Hero3DCsV1 = @'
#nullable enable
using System;
using Godot;

namespace Arena3D;

public enum ArenaMode
{
    Normal = 0,
    Turbo = 1,
    Precision = 2
}

public partial class Hero3D : CharacterBody3D
{
    [ExportRange(1.0, 50.0, 0.5)]
    public float MoveSpeed { get; set; } = 8.0f;

    [Export]
    public Vector3 SpawnOffset { get; set; } = new Vector3(0f, 1.5f, 0f);

    [Export]
    public Color TintColor { get; set; } = new Color(0.2f, 0.8f, 1.0f, 1.0f);

    [Export]
    public ArenaMode Mode { get; set; } = ArenaMode.Normal;

    [Export]
    public PackedScene? CrateScene { get; set; }

    [PersistState]
    public int Score { get; set; } = 0;

    [PersistState]
    public int PhysicsTicks { get; set; } = 0;

    [PersistState]
    public bool HitTargetConfirmed { get; set; } = false;

    [Signal]
    public delegate void TargetHitEventHandler(string targetName, int score);

    [GodotNode("MeshInstance3D")]
    private MeshInstance3D? _mesh = null;

    public Target3D? LastHitTarget { get; private set; }
    public float SpeedMultiplier => 1.0f;
    public string GetVersionTag() => "v1";

    public override void _Ready()
    {
        if (_mesh != null)
        {
            var mat = new StandardMaterial3D();
            mat.AlbedoColor = TintColor;
            _mesh.SetSurfaceOverrideMaterial(0, mat);
        }
    }

    public override void _PhysicsProcess(double delta)
    {
        PhysicsTicks++;
        Velocity = new Vector3(MoveSpeed * SpeedMultiplier, -9.8f, 0f);
        MoveAndSlide();

        int colCount = GetSlideCollisionCount();
        for (int i = 0; i < colCount; i++)
        {
            KinematicCollision3D? col = GetSlideCollision(i);
            if (col == null) continue;
            GodotObject? collider = col.GetCollider();
            if (collider is Target3D target)
            {
                LastHitTarget = target;
                HitTargetConfirmed = true;
                if (Score < 150)
                {
                    target.RegisterHit();
                    Score += 50;
                    EmitSignal("target_hit", target.TargetId, Score);
                }
            }
        }
    }
}
'@
Write-Utf8NoBom (Join-Path $WorkDir "scripts\Hero3D.cs") $Hero3DCsV1

$ArenaControllerCs = @'
#nullable enable
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Threading.Tasks;
using Godot;

namespace Arena3D;

public sealed record TelemetryRecord(string Game, int Score, float Speed, string Version, bool MainThreadOk);

internal sealed class ScopedProbe : IDisposable
{
    public bool Disposed { get; private set; }
    public void Dispose() => Disposed = true;
}

public partial class ArenaController : Node3D
{
    [GodotNode("Hero3D")] private Hero3D? _hero = null;
    [GodotNode("Target3D")] private Target3D? _target = null;
    [GodotNode("PulseTimer")] private Timer? _timer = null;
    [GodotNode("HudLayer/HudPanel/StatusLabel")] private Label? _statusLabel = null;
    [GodotNode("HudLayer/HudPanel/HealthBar")] private ProgressBar? _healthBar = null;

    [PersistState] public bool HmrReadyWritten { get; set; }
    [PersistState] public float SavedPosX { get; set; }
    [PersistState] public float SavedPosY { get; set; }
    [PersistState] public float SavedPosZ { get; set; }
    [PersistState] public int SavedScore { get; set; }
    [PersistState] public int SavedPid { get; set; }

    private int _signalHits;
    private string _lastSignalTarget = string.Empty;
    private int _lastSignalScore;
    private bool _v2Verified;

    public override void _Ready()
    {
        _ = RunVerificationAsync();
    }

    public override void _Process(double delta)
    {
        if (System.Environment.GetEnvironmentVariable("GODOTCSX_HMR_TEST") != "1") return;
        if (!HmrReadyWritten || _v2Verified) return;

        Hero3D? currentHero = GetNodeOrNull<Hero3D>("Hero3D");
        if (currentHero == null) return;
        if (currentHero.GetVersionTag() == "v2")
        {
            _v2Verified = true;
            Vector3 curPos = currentHero.Position;
            bool samePid = System.Environment.ProcessId == SavedPid;
            bool scoreKept = currentHero.Score == SavedScore && currentHero.Score >= 150;
            bool posKept = MathF.Abs(curPos.X - SavedPosX) < 1.5f && MathF.Abs(curPos.Y - SavedPosY) < 0.5f;
            bool speedDoubled = MathF.Abs(currentHero.SpeedMultiplier - 2.0f) < 0.001f;
            GD.Print($"HMR_CHECK pid={System.Environment.ProcessId} savedPid={SavedPid} samePid={samePid} score={currentHero.Score} savedScore={SavedScore} pos=({curPos.X:0.###},{curPos.Y:0.###},{curPos.Z:0.###}) savedPos=({SavedPosX:0.###},{SavedPosY:0.###},{SavedPosZ:0.###}) version={currentHero.GetVersionTag()} speedMult={currentHero.SpeedMultiplier}");
            if (samePid && scoreKept && posKept && speedDoubled)
            {
                GD.Print("STAGE3_001_HMR=PASS");
                GetTree()?.Quit(0);
            }
            else
            {
                GD.PrintErr("STAGE3_001_HMR=FAIL");
                GetTree()?.Quit(2);
            }
        }
    }

    private async Task RunVerificationAsync()
    {
        try
        {
            if (_hero == null || _target == null || _timer == null || _statusLabel == null || _healthBar == null)
            {
                GD.PrintErr("STAGE3_001_ERROR=MISSING_GODOT_NODES");
                GetTree()?.Quit(10);
                return;
            }

            // 1. Object identity round-trip via GetNode<T>
            Hero3D heroByLookup = GetNode<Hero3D>("Hero3D");
            bool identityOk = ReferenceEquals(heroByLookup, _hero);

            // 2. Connect custom [Signal] on Hero3D
            Error connectErr = _hero.Connect("target_hit", args =>
            {
                _signalHits++;
                if (args.Length >= 2)
                {
                    _lastSignalTarget = args[0].AsString();
                    _lastSignalScore = args[1].AsInt32();
                }
            });
            GD.Print($"SIGNAL_CONNECT_CHECK hasSignal={_hero.HasSignal("target_hit")} connectErr={connectErr}");

            // 3. Unrestricted C# try / catch / finally
            bool caught = false;
            bool finallyRan = false;
            try
            {
                throw new InvalidOperationException("unrestricted-eh-probe");
            }
            catch (InvalidOperationException ex) when (ex.Message == "unrestricted-eh-probe")
            {
                caught = true;
            }
            finally
            {
                finallyRan = true;
            }
            bool ehOk = caught && finallyRan;

            // 4. Unrestricted C# using / IDisposable
            ScopedProbe probeRef;
            using (var scope = new ScopedProbe())
            {
                probeRef = scope;
            }
            bool usingOk = probeRef.Disposed;

            // 5. System.Linq
            int[] rawScores = { 10, 40, 25, 75, 5 };
            var filtered = rawScores.Where(x => x >= 25).OrderByDescending(x => x).ToList();
            int linqSum = filtered.Sum();
            bool linqOk = filtered.Count == 3 && filtered[0] == 75 && linqSum == 140;

            // 6. Exported properties from .tscn override check
            bool exportsOk =
                MathF.Abs(_hero.MoveSpeed - 12.5f) < 0.01f &&
                MathF.Abs(_hero.SpawnOffset.X - 1.5f) < 0.01f &&
                MathF.Abs(_hero.SpawnOffset.Y - 2.5f) < 0.01f &&
                MathF.Abs(_hero.SpawnOffset.Z - (-3.0f)) < 0.01f &&
                MathF.Abs(_hero.TintColor.R - 0.25f) < 0.01f &&
                _hero.Mode == ArenaMode.Turbo &&
                _hero.CrateScene != null;

            // 7. Dynamic 3D PackedScene instantiation + BoxMesh/StandardMaterial3D + QueueFree
            bool crateOk = false;
            if (_hero.CrateScene != null)
            {
                RigidBody3D crate = _hero.CrateScene.Instantiate<RigidBody3D>();
                crate.Position = _hero.SpawnOffset;
                AddChild(crate);
                bool validBeforeFree = GodotObject.IsInstanceValid(crate);
                crate.QueueFree();
                crateOk = validBeforeFree;
            }

            // 8. await ToSignal(Timer, "timeout") + await Task.Delay(50) on Godot main thread
            _timer.WaitTime = 0.08;
            _timer.OneShot = true;
            _timer.Start();
            await ToSignal(_timer, "timeout");
            bool afterSignalMainThread = GodotSynchronizationContext.IsOnMainThread;

            await Task.Delay(60);
            bool afterDelayMainThread = GodotSynchronizationContext.IsOnMainThread;

            // Wait a few more physics frames for Hero3D to collide with Target3D and accumulate Score=150
            int waits = 0;
            while (_hero.Score < 150 && waits < 40)
            {
                await Task.Delay(25);
                waits++;
            }

            bool collisionIdentityOk = _hero.HitTargetConfirmed && ReferenceEquals(_hero.LastHitTarget, _target);
            bool signalOk = _signalHits >= 1 && _lastSignalTarget == "target_alpha" && _lastSignalScore >= 50;

            // 9. System.Text.Json serialization round-trip
            var rec = new TelemetryRecord("Arena3DGame", _hero.Score, _hero.MoveSpeed, _hero.GetVersionTag(), afterSignalMainThread && afterDelayMainThread);
            string json = JsonSerializer.Serialize(rec);
            TelemetryRecord? roundTrip = JsonSerializer.Deserialize<TelemetryRecord>(json);
            bool jsonOk = roundTrip != null && roundTrip.Score == _hero.Score && roundTrip.Version == "v1" && roundTrip.MainThreadOk;

            // 10. HUD Label & ProgressBar update
            _statusLabel.Text = $"SCORE:{_hero.Score}:{_hero.GetVersionTag()}";
            _healthBar.Value = 82.5;
            bool hudOk = _statusLabel.Text == $"SCORE:{_hero.Score}:v1" && Math.Abs(_healthBar.Value - 82.5) < 0.01;

            GD.Print($"GATE_SUMMARY identity={identityOk} eh={ehOk} using={usingOk} linq={linqOk} exports={exportsOk} crate={crateOk} toSignalMain={afterSignalMainThread} delayMain={afterDelayMainThread} collisionIdentity={collisionIdentityOk} signal={signalOk} json={jsonOk} hud={hudOk} score={_hero.Score} heroPos={_hero.Position}");

            bool allOk = identityOk && ehOk && usingOk && linqOk && exportsOk && crateOk &&
                         afterSignalMainThread && afterDelayMainThread && collisionIdentityOk &&
                         signalOk && jsonOk && hudOk;

            if (!allOk)
            {
                GD.PrintErr("STAGE3_001_ALL_GATES=FAIL");
                GetTree()?.Quit(1);
                return;
            }

            if (System.Environment.GetEnvironmentVariable("GODOTCSX_HMR_TEST") == "1")
            {
                Vector3 p = _hero.Position;
                SavedPosX = p.X;
                SavedPosY = p.Y;
                SavedPosZ = p.Z;
                SavedScore = _hero.Score;
                SavedPid = System.Environment.ProcessId;
                HmrReadyWritten = true;

                string readyPath = Path.Combine(GodotBridge.GetProjectRoot(), ".godotcsx", "hmr-ready.json");
                Directory.CreateDirectory(Path.GetDirectoryName(readyPath)!);
                File.WriteAllText(readyPath, JsonSerializer.Serialize(new
                {
                    pid = SavedPid,
                    score = SavedScore,
                    version = _hero.GetVersionTag(),
                    position = new[] { p.X, p.Y, p.Z }
                }));
                GD.Print($"STAGE3_001_HMR_READY pid={SavedPid} score={SavedScore} pos={p}");
                return;
            }

            GD.Print("STAGE3_001_ALL_GATES=PASS");
            GetTree()?.Quit(0);
        }
        catch (Exception ex)
        {
            GD.PrintErr($"STAGE3_001_EXCEPTION={ex}");
            GetTree()?.Quit(99);
        }
    }
}
'@
Write-Utf8NoBom (Join-Path $WorkDir "scripts\ArenaController.cs") $ArenaControllerCs

$CrateTscn = @"
[gd_scene format=3]

[sub_resource type="BoxShape3D" id="BoxShape3D_crate"]
size = Vector3(0.6, 0.6, 0.6)

[sub_resource type="BoxMesh" id="BoxMesh_crate"]
size = Vector3(0.6, 0.6, 0.6)

[node name="CrateRoot" type="RigidBody3D"]

[node name="CollisionShape3D" type="CollisionShape3D" parent="."]
shape = SubResource("BoxShape3D_crate")

[node name="MeshInstance3D" type="MeshInstance3D" parent="."]
mesh = SubResource("BoxMesh_crate")
"@
Write-Utf8NoBom (Join-Path $WorkDir "scenes\crate_3d.tscn") $CrateTscn

$ArenaTscn = @"
[gd_scene load_steps=9 format=3]

[ext_resource type="Script" path="res://scripts/ArenaController.cs" id="1_ctrl"]
[ext_resource type="Script" path="res://scripts/Hero3D.cs" id="2_hero"]
[ext_resource type="Script" path="res://scripts/Target3D.cs" id="3_target"]
[ext_resource type="PackedScene" path="res://scenes/crate_3d.tscn" id="4_crate"]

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
MoveSpeed = 12.5
SpawnOffset = Vector3(1.5, 2.5, -3)
TintColor = Color(0.25, 0.75, 1, 1)
Mode = 1
CrateScene = ExtResource("4_crate")

[node name="CollisionShape3D" type="CollisionShape3D" parent="Hero3D"]
shape = SubResource("BoxShape3D_unit")

[node name="MeshInstance3D" type="MeshInstance3D" parent="Hero3D"]
mesh = SubResource("BoxMesh_unit")

[node name="Target3D" type="StaticBody3D" parent="."]
transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 1.8, 0.5, 0)
script = ExtResource("3_target")
TargetId = "target_alpha"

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

[node name="HealthBar" type="ProgressBar" parent="HudLayer/HudPanel"]
value = 100.0
"@
Write-Utf8NoBom (Join-Path $WorkDir "scenes\arena_3d.tscn") $ArenaTscn

# Build Arena3DGame.csproj (v1) + generate metadata + stage binaries in .godotcsx/bin/
function Build-ArenaGame {
    param([string]$Tag, [switch]$SkipHostRuntimeCopy)
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    & $DotnetExe build (Join-Path $WorkDir "Arena3DGame.csproj") -c Debug -v minimal | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Arena3DGame build ($Tag) failed." }
    & $DotnetExe $MetaGenDll --project $WorkDir --assembly-name Arena3DGame | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "MetadataGenerator ($Tag) failed." }

    $binOut = Join-Path $WorkDir ".godotcsx\bin"
    New-Item -ItemType Directory -Path $binOut -Force | Out-Null
    $gameBin = Join-Path $WorkDir "bin\Debug\net10.0"
    Copy-Item (Join-Path $gameBin "Arena3DGame.dll") (Join-Path $binOut "Arena3DGame.dll") -Force
    if (Test-Path (Join-Path $gameBin "Arena3DGame.pdb")) {
        Copy-Item (Join-Path $gameBin "Arena3DGame.pdb") (Join-Path $binOut "Arena3DGame.pdb") -Force
    }
    if (-not $SkipHostRuntimeCopy) {
        Copy-Item $RuntimeDllSrc (Join-Path $binOut "GodotCSX.Runtime.dll") -Force
        Copy-Item $RuntimeCfgSrc (Join-Path $binOut "GodotCSX.Runtime.runtimeconfig.json") -Force
    }
    $sw.Stop()
    return [math]::Round($sw.Elapsed.TotalMilliseconds, 2)
}

$buildV1Ms = Build-ArenaGame -Tag "v1"
Write-Host "[STAGE3-001] Built Arena3DGame v1 in ${buildV1Ms} ms"

# First let Godot import resources in headless editor mode once (generates .godot/ cache cleanly)
Write-Host "[STAGE3-001] Gate 1: Running Standard Godot 4.6.2 Editor Mode verification (zero CoreCLR, zero DLL lock, Inspector + .tscn round-trip)..."
$EditorVerifyGd = @'
extends SceneTree

func _init():
    var is_ed := Engine.is_editor_hint()
    var lang_ok := false
    var coreclr_loaded := true
    var meta_scripts := 0
    for i in range(Engine.get_script_language_count()):
        var lang := Engine.get_script_language(i)
        if lang != null and lang.get_class() == "GodotCSXScriptLanguage":
            lang_ok = true
            coreclr_loaded = lang.call("is_coreclr_loaded")
            meta_scripts = lang.call("get_metadata_script_count")
            break

    # Load arena_3d.tscn and inspect Hero3D script properties + signals
    var packed := ResourceLoader.load("res://scenes/arena_3d.tscn") as PackedScene
    if packed == null:
        printerr("EDITOR_VERIFY_FAIL: could not load arena_3d.tscn")
        quit(11)
        return

    var root := packed.instantiate()
    var hero := root.get_node("Hero3D")
    var scr := hero.get_script() as Script
    if scr == null:
        printerr("EDITOR_VERIFY_FAIL: Hero3D has no script")
        quit(12)
        return

    var prop_names := {}
    for p in scr.get_script_property_list():
        prop_names[p["name"]] = p
    var sig_names := []
    for s in scr.get_script_signal_list():
        sig_names.append(s["name"])

    var has_expected_props: bool = (
        prop_names.has("MoveSpeed") and prop_names["MoveSpeed"]["hint"] == PROPERTY_HINT_RANGE and
        prop_names.has("SpawnOffset") and prop_names["SpawnOffset"]["type"] == TYPE_VECTOR3 and
        prop_names.has("TintColor") and prop_names["TintColor"]["type"] == TYPE_COLOR and
        prop_names.has("Mode") and prop_names["Mode"]["hint"] == PROPERTY_HINT_ENUM and
        prop_names.has("CrateScene") and prop_names["CrateScene"]["hint"] == PROPERTY_HINT_RESOURCE_TYPE
    )
    var has_signal: bool = sig_names.has("target_hit")

    # Verify zero DLL lock while editor has scene + script loaded: open Arena3DGame.dll for read-write!
    var dll_abs := ProjectSettings.globalize_path("res://.godotcsx/bin/Arena3DGame.dll")
    var rw := FileAccess.open(dll_abs, FileAccess.READ_WRITE)
    var dll_unlocked := rw != null
    if rw != null:
        rw.close()

    # Mutate exported properties on Hero3D and save round-trip .tscn
    hero.set("MoveSpeed", 27.5)
    hero.set("SpawnOffset", Vector3(4.25, 5.5, -6.75))
    hero.set("TintColor", Color(0.9, 0.3, 0.1, 1.0))
    hero.set("Mode", 2)

    var new_packed := PackedScene.new()
    var pack_err := new_packed.pack(root)
    var save_err := ResourceSaver.save(new_packed, "res://scenes/arena_3d_roundtrip.tscn")
    root.free()

    var reloaded := ResourceLoader.load("res://scenes/arena_3d_roundtrip.tscn", "", ResourceLoader.CACHE_MODE_IGNORE) as PackedScene
    var rt_root := reloaded.instantiate()
    var rt_hero := rt_root.get_node("Hero3D")
    var rt_speed = rt_hero.get("MoveSpeed")
    var rt_off = rt_hero.get("SpawnOffset")
    var rt_col = rt_hero.get("TintColor")
    var rt_mode = rt_hero.get("Mode")
    var rt_crate = rt_hero.get("CrateScene")
    rt_root.free()

    var roundtrip_ok: bool = (
        pack_err == OK and save_err == OK and
        abs(float(rt_speed) - 27.5) < 0.01 and
        rt_off is Vector3 and rt_off.distance_to(Vector3(4.25, 5.5, -6.75)) < 0.01 and
        rt_col is Color and abs(rt_col.r - 0.9) < 0.01 and abs(rt_col.g - 0.3) < 0.01 and
        int(rt_mode) == 2 and
        rt_crate is PackedScene
    )

    print("EDITOR_GATE_RESULT is_editor=%s lang_ok=%s coreclr_loaded=%s meta_scripts=%d has_props=%s has_signal=%s dll_unlocked=%s roundtrip=%s" % [
        str(is_ed), str(lang_ok), str(coreclr_loaded), meta_scripts, str(has_expected_props), str(has_signal), str(dll_unlocked), str(roundtrip_ok)
    ])

    if is_ed and lang_ok and (not coreclr_loaded) and meta_scripts >= 3 and has_expected_props and has_signal and dll_unlocked and roundtrip_ok:
        print("STAGE3_001_GATE1_EDITOR=PASS")
        quit(0)
    else:
        printerr("STAGE3_001_GATE1_EDITOR=FAIL")
        quit(13)
'@
Write-Utf8NoBom (Join-Path $WorkDir "tools_check\editor_verify.gd") $EditorVerifyGd

# Warm up editor import once so extension_list.cfg is generated before running script
$warmRes = Invoke-ProcessCaptured -FilePath $GodotExe -Arguments @("--headless", "--editor", "--quit", "--path", $WorkDir) -TimeoutMs 60000
Write-Utf8NoBom (Join-Path $EvidenceLogsDir "gate1-editor-warmup.log") ($warmRes.StdOut + "`n--- STDERR ---`n" + $warmRes.StdErr)

$gate1Res = Invoke-ProcessCaptured -FilePath $GodotExe -Arguments @("--headless", "--editor", "--path", $WorkDir, "--script", "res://tools_check/editor_verify.gd") -TimeoutMs 60000
Write-Utf8NoBom (Join-Path $EvidenceLogsDir "gate1-editor-verify.log") ($gate1Res.StdOut + "`n--- STDERR ---`n" + $gate1Res.StdErr)
if ($gate1Res.ExitCode -ne 0 -or ($gate1Res.StdOut -notmatch "STAGE3_001_GATE1_EDITOR=PASS")) {
    Write-Host $gate1Res.StdOut
    Write-Host $gate1Res.StdErr
    throw "Gate 1 (Editor mode) failed! ExitCode=$($gate1Res.ExitCode)"
}
Write-Host "[STAGE3-001] Gate 1 PASSED in $($gate1Res.ElapsedMs) ms"

# Gate 2: Direct Game Mode Run (F5 equivalent, NO MonoWasmHost node)
Write-Host "[STAGE3-001] Gate 2: Running Standard Godot 4.6.2 Game Mode direct launch (3D physics + unrestricted C#)..."
$gate2Res = Invoke-ProcessCaptured -FilePath $GodotExe -Arguments @("--headless", "--path", $WorkDir) -EnvVars @{ "GODOTCSX_DOTNET_ROOT" = $DotnetRoot } -TimeoutMs 60000
Write-Utf8NoBom (Join-Path $EvidenceLogsDir "gate2-game-direct.log") ($gate2Res.StdOut + "`n--- STDERR ---`n" + $gate2Res.StdErr)
if ($gate2Res.ExitCode -ne 0 -or ($gate2Res.StdOut -notmatch "STAGE3_001_ALL_GATES=PASS")) {
    Write-Host $gate2Res.StdOut
    Write-Host $gate2Res.StdErr
    throw "Gate 2 (Direct Game mode) failed! ExitCode=$($gate2Res.ExitCode)"
}
Write-Host "[STAGE3-001] Gate 2 PASSED in $($gate2Res.ElapsedMs) ms"

# Gate 3: Live State-Preserving HMR inside the SAME running Godot process
Write-Host "[STAGE3-001] Gate 3: Running Live State-Preserving HMR inside a single Godot process..."
$hmrReadyFile = Join-Path $WorkDir ".godotcsx\hmr-ready.json"
$hmrTriggerFile = Join-Path $WorkDir ".godotcsx\hmr-trigger.json"
if (Test-Path $hmrReadyFile) { Remove-Item $hmrReadyFile -Force }
if (Test-Path $hmrTriggerFile) { Remove-Item $hmrTriggerFile -Force }

$psiHmr = New-Object System.Diagnostics.ProcessStartInfo
$psiHmr.FileName = $GodotExe
$psiHmr.WorkingDirectory = $RepoRoot
$psiHmr.UseShellExecute = $false
$psiHmr.RedirectStandardOutput = $true
$psiHmr.RedirectStandardError = $true
$psiHmr.CreateNoWindow = $true
$psiHmr.Arguments = "--headless --path `"$WorkDir`""
$psiHmr.EnvironmentVariables["GODOTCSX_DOTNET_ROOT"] = $DotnetRoot
$psiHmr.EnvironmentVariables["GODOTCSX_HMR_TEST"] = "1"

$swHmr = [System.Diagnostics.Stopwatch]::StartNew()
$hmrProc = New-Object System.Diagnostics.Process
$hmrProc.StartInfo = $psiHmr
[void]$hmrProc.Start()
$hmrOutTask = $hmrProc.StandardOutput.ReadToEndAsync()
$hmrErrTask = $hmrProc.StandardError.ReadToEndAsync()

$waitDeadline = [DateTime]::UtcNow.AddSeconds(30)
while (-not (Test-Path $hmrReadyFile)) {
    if ($hmrProc.HasExited) {
        $o = $hmrOutTask.GetAwaiter().GetResult()
        $e = $hmrErrTask.GetAwaiter().GetResult()
        Write-Utf8NoBom (Join-Path $EvidenceLogsDir "gate3-hmr-live.log") ($o + "`n--- STDERR ---`n" + $e)
        throw "Gate 3 HMR process exited prematurely before writing hmr-ready.json! ExitCode=$($hmrProc.ExitCode)"
    }
    if ([DateTime]::UtcNow -gt $waitDeadline) {
        try { $hmrProc.Kill($true) } catch {}
        throw "Gate 3 timed out waiting for hmr-ready.json."
    }
    Start-Sleep -Milliseconds 100
}
Start-Sleep -Milliseconds 100
$hmrReadyData = Get-Content $hmrReadyFile -Raw | ConvertFrom-Json
Write-Host "[STAGE3-001] Gate 3: v1 ready on PID=$($hmrReadyData.pid) Score=$($hmrReadyData.score), mutating Hero3D.cs -> v2 and hot-reloading..."

# Mutate Hero3D.cs to v2 (SpeedMultiplier = 2.0f, GetVersionTag() => "v2")
$Hero3DCsV2 = $Hero3DCsV1.Replace('public float SpeedMultiplier => 1.0f;', 'public float SpeedMultiplier => 2.0f;').Replace('public string GetVersionTag() => "v1";', 'public string GetVersionTag() => "v2";')
Write-Utf8NoBom (Join-Path $WorkDir "scripts\Hero3D.cs") $Hero3DCsV2

$swHmrRebuild = [System.Diagnostics.Stopwatch]::StartNew()
try {
    $buildV2Ms = Build-ArenaGame -Tag "v2" -SkipHostRuntimeCopy
    Write-Utf8NoBom $hmrTriggerFile (@{
        generation = 1
        assemblyResPath = "res://.godotcsx/bin/Arena3DGame.dll"
        pdbResPath = "res://.godotcsx/bin/Arena3DGame.pdb"
        timestampUtc = [DateTime]::UtcNow.ToString("o")
    } | ConvertTo-Json)

    $exitedHmr = $hmrProc.WaitForExit(30000)
    if (-not $exitedHmr) {
        try { $hmrProc.Kill($true) } catch {}
        throw "Gate 3 timed out waiting for v2 HMR completion."
    }
} finally {
    if (-not $hmrProc.HasExited) {
        try { $hmrProc.Kill($true) } catch {}
    }
}
$swHmrRebuild.Stop()
$swHmr.Stop()
$hmrOut = $hmrOutTask.GetAwaiter().GetResult()
$hmrErr = $hmrErrTask.GetAwaiter().GetResult()
Write-Utf8NoBom (Join-Path $EvidenceLogsDir "gate3-hmr-live.log") ($hmrOut + "`n--- STDERR ---`n" + $hmrErr)
if ($hmrProc.ExitCode -ne 0 -or ($hmrOut -notmatch "STAGE3_001_HMR=PASS")) {
    Write-Host $hmrOut
    Write-Host $hmrErr
    throw "Gate 3 (Live HMR) failed! ExitCode=$($hmrProc.ExitCode)"
}
Write-Host "[STAGE3-001] Gate 3 PASSED (PID=$($hmrProc.Id), v2 rebuild+swap=$([math]::Round($swHmrRebuild.Elapsed.TotalMilliseconds, 2)) ms)"

# Restore Hero3D.cs back to v1 cleanly before Gate 4 standalone export
Write-Utf8NoBom (Join-Path $WorkDir "scripts\Hero3D.cs") $Hero3DCsV1
if (Test-Path $hmrReadyFile) { Remove-Item $hmrReadyFile -Force }
if (Test-Path $hmrTriggerFile) { Remove-Item $hmrTriggerFile -Force }
if (Test-Path (Join-Path $WorkDir "scenes\arena_3d_roundtrip.tscn")) { Remove-Item (Join-Path $WorkDir "scenes\arena_3d_roundtrip.tscn") -Force }
$null = Build-ArenaGame -Tag "v1-export"

# Gate 4: Official Windows 4.6.2 Export Template Standalone .exe Export & Execution
Write-Host "[STAGE3-001] Gate 4: Exporting standalone Windows x64 .exe via official Godot 4.6.2 template..."
$ExportDir = Join-Path $OutputDir "windows-export"
if (Test-Path $ExportDir) { Remove-Item $ExportDir -Recurse -Force }
New-Item -ItemType Directory -Path $ExportDir -Force | Out-Null

$TemplateConsole = Join-Path $env:APPDATA "Godot\export_templates\4.6.2.stable\windows_release_x86_64_console.exe"
$TemplateGui = Join-Path $env:APPDATA "Godot\export_templates\4.6.2.stable\windows_release_x86_64.exe"
if (-not (Test-Path $TemplateConsole)) { throw "Official Windows export template missing: $TemplateConsole" }

$ExportPresets = @"
[preset.0]

name="Windows Desktop"
platform="Windows Desktop"
runnable=true
dedicated_server=false
custom_features=""
export_filter="all_resources"
include_filter=".godotcsx/scripts-metadata.json,.godotcsx/bin/*.dll,.godotcsx/bin/*.pdb,.godotcsx/bin/*.runtimeconfig.json,scripts/*.cs"
exclude_filter="tools_check/*,bin/*,obj/*,*.csproj"
export_path=""
patches=PackedStringArray()
encryption_include_filters=""
encryption_exclude_filters=""
seed=0
encrypt_pck=false
encrypt_directory=false
script_export_mode=2

[preset.0.options]

custom_template/debug=""
custom_template/release=""
debug/export_console_wrapper=2
binary_format/embed_pck=false
texture_format/s3tc_bptc=true
texture_format/etc2_astc=false
binary_format/architecture="x86_64"
codesign/enable=false
"@
Write-Utf8NoBom (Join-Path $WorkDir "export_presets.cfg") $ExportPresets

$ExportExePath = Join-Path $ExportDir "Arena3DGame.exe"
$ExportPckPath = Join-Path $ExportDir "Arena3DGame.pck"
$exportRes = Invoke-ProcessCaptured -FilePath $GodotExe -Arguments @("--headless", "--path", $WorkDir, "--export-release", "Windows Desktop", $ExportExePath) -TimeoutMs 120000
Write-Utf8NoBom (Join-Path $EvidenceLogsDir "gate4-export-build.log") ($exportRes.StdOut + "`n--- STDERR ---`n" + $exportRes.StdErr)
if ($exportRes.ExitCode -ne 0 -or -not (Test-Path $ExportExePath)) {
    Write-Host $exportRes.StdOut
    Write-Host $exportRes.StdErr
    throw "Gate 4 Godot export failed! ExitCode=$($exportRes.ExitCode)"
}

# Stage single latest .NET 10 runtime patch (host/fxr/<latest> + shared/Microsoft.NETCore.App/<latest>) next to exported .exe
$StagedDotnetDir = Join-Path $ExportDir "dotnet-runtime"
$FxrLatest = Get-ChildItem (Join-Path $DotnetRoot "host\fxr") -Directory | Sort-Object { [version]$_.Name } | Select-Object -Last 1
$SharedLatest = Get-ChildItem (Join-Path $DotnetRoot "shared\Microsoft.NETCore.App") -Directory | Sort-Object { [version]$_.Name } | Select-Object -Last 1
Copy-Item -Path $FxrLatest.FullName -Destination (Join-Path $StagedDotnetDir "host\fxr\$($FxrLatest.Name)") -Recurse -Force
Copy-Item -Path $SharedLatest.FullName -Destination (Join-Path $StagedDotnetDir "shared\Microsoft.NETCore.App\$($SharedLatest.Name)") -Recurse -Force

# Also stage GodotCSX.Runtime.dll + runtimeconfig.json + scripts-metadata.json + Arena3DGame.dll in export\runtime\
$StagedRuntimeDir = Join-Path $ExportDir "runtime"
New-Item -ItemType Directory -Path $StagedRuntimeDir -Force | Out-Null
Copy-Item $RuntimeDllSrc $StagedRuntimeDir -Force
Copy-Item $RuntimeCfgSrc $StagedRuntimeDir -Force
Copy-Item (Join-Path $WorkDir ".godotcsx\scripts-metadata.json") $StagedRuntimeDir -Force
Copy-Item (Join-Path $WorkDir ".godotcsx\bin\Arena3DGame.dll") $StagedRuntimeDir -Force
if (Test-Path (Join-Path $WorkDir ".godotcsx\bin\Arena3DGame.pdb")) {
    Copy-Item (Join-Path $WorkDir ".godotcsx\bin\Arena3DGame.pdb") $StagedRuntimeDir -Force
}

# Ensure the console wrapper or exe is runnable headless; run with GODOTCSX_DOTNET_ROOT cleared to prove self-contained discovery!
$ConsoleExportExe = Join-Path $ExportDir "Arena3DGame.console.exe"
$RunExportBin = if (Test-Path $ConsoleExportExe) { $ConsoleExportExe } else { $ExportExePath }
$gate4Run = Invoke-ProcessCaptured -FilePath $RunExportBin -Arguments @("--headless") -WorkingDirectory $ExportDir -EnvVars @{
    "GODOTCSX_DOTNET_ROOT" = $null
    "DOTNET_ROOT" = $null
    "GODOTCSX_HMR_TEST" = $null
} -TimeoutMs 60000
Write-Utf8NoBom (Join-Path $EvidenceLogsDir "gate4-export-run.log") ($gate4Run.StdOut + "`n--- STDERR ---`n" + $gate4Run.StdErr)
if ($gate4Run.ExitCode -ne 0 -or ($gate4Run.StdOut -notmatch "STAGE3_001_ALL_GATES=PASS")) {
    Write-Host $gate4Run.StdOut
    Write-Host $gate4Run.StdErr
    throw "Gate 4 (Standalone Windows .exe run) failed! ExitCode=$($gate4Run.ExitCode)"
}
Write-Host "[STAGE3-001] Gate 4 PASSED in $($gate4Run.ElapsedMs) ms"

# Collect exact MB size benchmarks (1 MB = 1,048,576 bytes)
$exeSizeMB = Convert-BytesToMB (Get-Item $ExportExePath).Length
$consoleExeSizeMB = if (Test-Path $ConsoleExportExe) { Convert-BytesToMB (Get-Item $ConsoleExportExe).Length } else { 0 }
$pckSizeMB = if (Test-Path $ExportPckPath) { Convert-BytesToMB (Get-Item $ExportPckPath).Length } else { 0 }
$nativeRelSizeMB = Convert-BytesToMB (Get-Item $NativeRelDll).Length
$nativeDbgSizeMB = Convert-BytesToMB (Get-Item $NativeDbgDll).Length
$runtimeDllSizeMB = Convert-BytesToMB (Get-Item $RuntimeDllSrc).Length
$gameDllSizeMB = Convert-BytesToMB (Get-Item (Join-Path $WorkDir ".godotcsx\bin\Arena3DGame.dll")).Length
$bundledDotnetSizeMB = Convert-BytesToMB (Get-DirSizeBytes $StagedDotnetDir)
$totalExportDirSizeMB = Convert-BytesToMB (Get-DirSizeBytes $ExportDir)

$summary = [ordered]@{
    workOrder = "STAGE3-001"
    timestampUtc = [DateTime]::UtcNow.ToString("o")
    godotVersion = $GodotVersion
    apiCoverage = [ordered]@{
        generatedClasses = $apiSummary.generatedClasses
        generatedGlobalEnums = $apiSummary.generatedGlobalEnums
        generatedMethods = $apiSummary.generatedMethods
        generatedProperties = $apiSummary.generatedProperties
        generationElapsedMs = [math]::Round($swApi.Elapsed.TotalMilliseconds, 2)
    }
    gates = [ordered]@{
        gate1EditorLockFreeRoundTrip = [ordered]@{
            passed = $true
            elapsedMs = $gate1Res.ElapsedMs
            coreClrLoaded = $false
            dllUnlocked = $true
        }
        gate2DirectGameRun = [ordered]@{
            passed = $true
            elapsedMs = $gate2Res.ElapsedMs
        }
        gate3LiveStatePreservingHmr = [ordered]@{
            passed = $true
            godotEnginePid = $hmrReadyData.pid
            launcherPid = $hmrProc.Id
            preservedScore = $hmrReadyData.score
            rebuildAndSwapMs = [math]::Round($swHmrRebuild.Elapsed.TotalMilliseconds, 2)
            totalElapsedMs = [math]::Round($swHmr.Elapsed.TotalMilliseconds, 2)
        }
        gate4StandaloneWindowsExe = [ordered]@{
            passed = $true
            exportElapsedMs = $exportRes.ElapsedMs
            runElapsedMs = $gate4Run.ElapsedMs
        }
    }
    sizeMetricsMB = [ordered]@{
        unit = "MB (1 MB = 1,048,576 bytes)"
        officialGodotExeMB = $exeSizeMB
        officialGodotConsoleWrapperMB = $consoleExeSizeMB
        exportedPckMB = $pckSizeMB
        nativeGdExtensionReleaseMB = $nativeRelSizeMB
        nativeGdExtensionDebugMB = $nativeDbgSizeMB
        godotcsxRuntimeDllMB = $runtimeDllSizeMB
        arena3dGameDllMB = $gameDllSizeMB
        bundledDotnet10RuntimeMB = $bundledDotnetSizeMB
        totalStandaloneWindowsReleaseMB = $totalExportDirSizeMB
    }
}

Write-Utf8NoBom (Join-Path $OutputDir "verification-summary.json") ($summary | ConvertTo-Json -Depth 6)
Write-Host "[STAGE3-001] ALL 4 REAL-DEVICE GATES PASSED!"
Write-Host ($summary | ConvertTo-Json -Depth 6)
