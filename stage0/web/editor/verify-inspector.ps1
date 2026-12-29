[CmdletBinding()]
param(
    [string]$GodotEditor = $env:GODOT_EDITOR,
    [string]$OutputRoot,
    [string]$BusinessSource,
    [string]$RateField = "TravelRate",
    [double]$RateDefault = 100.0
)
$ErrorActionPreference = "Stop"
if (-not $GodotEditor) { throw "Pass -GodotEditor with standard Godot 4.6.2." }
$web = Split-Path $PSScriptRoot
if (-not $OutputRoot) { $OutputRoot = Join-Path $web "../../.generated-checks/work-orders/stage1/stage1-007/inspector" }
$run = Join-Path ([IO.Path]::GetFullPath($OutputRoot)) ("editor-" + [guid]::NewGuid().ToString("N"))
$project = (New-Item -ItemType Directory -Path "$run/editor" -Force).FullName
New-Item -ItemType Directory -Path "$project/addons/verification","$project/managed","$project/scenes","$project/data" -Force | Out-Null
foreach ($file in @("main.gd", "main.tscn", "global_script_class_cache.cfg")) {
    Copy-Item -LiteralPath "$web/project/$file" -Destination "$project/$file"
}
Copy-Item -LiteralPath "$web/project/scenes/probe.tscn" -Destination "$project/scenes/probe.tscn"
if (Test-Path -LiteralPath "$web/project/scenes/soak_arena.tscn" -PathType Leaf) {
    Copy-Item -LiteralPath "$web/project/scenes/soak_arena.tscn" -Destination "$project/scenes/soak_arena.tscn" -Force
}
if (Test-Path -LiteralPath "$web/project/data/stage1-config.json" -PathType Leaf) {
    Copy-Item -LiteralPath "$web/project/data/stage1-config.json" -Destination "$project/data/stage1-config.json" -Force
}
$addon = "$project/addons/godotcsx"
New-Item -ItemType Directory -Path $addon -Force | Out-Null
Copy-Item -Path "$PSScriptRoot/addons/godotcsx/*.gd","$PSScriptRoot/addons/godotcsx/plugin.cfg" -Destination $addon
Copy-Item -LiteralPath "$PSScriptRoot/verify_plugin.gd" -Destination "$project/addons/verification/probe.gd"

if (-not $BusinessSource) { $BusinessSource = "$web/managed/MyCSharpNode.cs" }
$businessSourcePath = (Resolve-Path -LiteralPath $BusinessSource).Path
$sourceText = [IO.File]::ReadAllText($businessSourcePath)
if ($RateField -ne "TravelRate") { $sourceText = $sourceText.Replace("TravelRate", $RateField) }
if ($RateDefault -ne 100.0) { $sourceText = $sourceText.Replace("100f", ($RateDefault.ToString([Globalization.CultureInfo]::InvariantCulture) + "f")) }
$isolatedSource = "$project/managed/MyCSharpNode.cs"
[IO.File]::WriteAllText($isolatedSource, $sourceText, (New-Object Text.UTF8Encoding($false)))

foreach ($extraScript in @("HudPanelNode.cs", "GameStateNode.cs", "CollectibleNode.cs", "CommercialUiShowcaseNode.cs")) {
    Copy-Item -LiteralPath (Join-Path $web "managed/$extraScript") -Destination (Join-Path $project "managed/$extraScript") -Force
}

$generator = Join-Path $PSScriptRoot "addons/godotcsx/export-generator/ExportGenerator.csproj"
$metadataOutput = Join-Path $run "generated"
$dotnet = if ($env:DOTNET_ROOT) { Join-Path $env:DOTNET_ROOT "dotnet.exe" } else { (Get-Command dotnet).Source }
& $dotnet run --project $generator "-p:BaseIntermediateOutputPath=$run/generator-obj/" -- --root $project --output $metadataOutput "$project/managed" *> "$run/generator.log"
if ($LASTEXITCODE -ne 0) { throw "Roslyn generation failed. See $run/generator.log" }
Copy-Item -LiteralPath "$metadataOutput/script-exports.json" -Destination "$project/script-exports.json"
$plugin = "[plugin]`nname=`"Inspector check`"`ndescription=`"GodotCSX Inspector verification`"`nauthor=`"GodotCSX`"`nversion=`"1`"`nscript=`"probe.gd`"`n"
[IO.File]::WriteAllText("$project/addons/verification/plugin.cfg",$plugin,[Text.Encoding]::ASCII)
Copy-Item -LiteralPath "$web/project/project.godot" -Destination "$project/project.godot" -Force
$projectSettings = [IO.File]::ReadAllText("$project/project.godot")
$projectSettings = $projectSettings -replace 'run/main_scene="[^"]+"','run/main_scene="res://main.tscn"'
$projectSettings += "`n[editor_plugins]`nenabled=PackedStringArray(`"res://addons/godotcsx/plugin.cfg`", `"res://addons/verification/plugin.cfg`")`n"
[IO.File]::WriteAllText("$project/project.godot",$projectSettings,(New-Object Text.UTF8Encoding($false)))

$initialSubScene = @"
[gd_scene format=3]

[node name="CollectibleItem" type="Node2D"]
"@
[IO.File]::WriteAllText("$project/scenes/collectible_item.tscn", $initialSubScene.Replace("`r`n", "`n") + "`n", [Text.Encoding]::ASCII)

$initialShowcaseScene = @"
[gd_scene format=3]

[node name="CommercialShowcase" type="Control"]

[node name="TitleLabel" type="Label" parent="."]

[node name="ActionButton" type="Button" parent="."]

[node name="AudioToggle" type="CheckBox" parent="."]

[node name="IconButton" type="TextureButton" parent="."]

[node name="IconPreview" type="TextureRect" parent="."]

[node name="HealthBar" type="ProgressBar" parent="."]

[node name="VolumeSlider" type="HSlider" parent="."]

[node name="TintPanel" type="ColorRect" parent="."]

[node name="CardPanel" type="Panel" parent="."]

[node name="OverlayLayer" type="CanvasLayer" parent="."]

[node name="HeroSprite" type="Sprite2D" parent="OverlayLayer"]

[node name="HeroAnim" type="AnimatedSprite2D" parent="OverlayLayer"]

[node name="MainCamera" type="Camera2D" parent="OverlayLayer"]

[node name="ShowcaseTimer" type="Timer" parent="."]

[node name="SfxPlayer" type="AudioStreamPlayer" parent="."]
"@
[IO.File]::WriteAllText("$project/scenes/commercial_showcase.tscn", $initialShowcaseScene.Replace("`r`n", "`n") + "`n", [Text.Encoding]::ASCII)

$initialScene = @"
[gd_scene format=3]

[node name="CSharpScriptPlayer" type="Node2D"]

[node name="HudPanel" type="Control" parent="."]

[node name="GameState" type="Node" parent="."]
"@
[IO.File]::WriteAllText("$project/editor_scene.tscn", $initialScene.Replace("`r`n", "`n") + "`n", [Text.Encoding]::ASCII)

$env:UseSharedCompilation = "false"
$env:MSBUILDDISABLENODEREUSE = "1"
$env:DOTNET_CLI_USE_MSBUILD_SERVER = "0"

$sceneRuns = @(
    @{ scene = "res://scenes/collectible_item.tscn"; prefix = "subscene-" },
    @{ scene = "res://scenes/commercial_showcase.tscn"; prefix = "showcase-" },
    @{ scene = "res://editor_scene.tscn"; prefix = "" }
)
foreach ($sceneRun in $sceneRuns) {
    foreach ($mode in @("save", "reopen")) {
        $log = Join-Path $run "$($sceneRun.prefix)$mode.log"
        & $GodotEditor --headless --editor --path $project --quit-after 240 $sceneRun.scene -- $mode *> $log
        if ($LASTEXITCODE -ne 0 -or (Select-String -LiteralPath $log -Pattern "ERROR:|=FAIL" -Quiet) -or -not (Select-String -LiteralPath $log -SimpleMatch "GODOTCSX_INSPECTOR_$($mode.ToUpperInvariant())=PASS scene=$($sceneRun.scene)" -Quiet)) {
            throw "Inspector $mode failed for $($sceneRun.scene) with exit $LASTEXITCODE. See $log"
        }
        Get-Content $log -Encoding UTF8 | Where-Object { $_ -like "GODOTCSX_INSPECTOR_*" }
    }
}

$hash = (Get-FileHash "$project/editor_scene.tscn" -Algorithm SHA256).Hash
$subHash = (Get-FileHash "$project/scenes/collectible_item.tscn" -Algorithm SHA256).Hash
$showcaseHash = (Get-FileHash "$project/scenes/commercial_showcase.tscn" -Algorithm SHA256).Hash
Write-Output "GODOTCSX_EDITOR_SCENE_INPUT_SHA256=$hash"
Write-Output "GODOTCSX_SUBSCENE_INPUT_SHA256=$subHash"
Write-Output "GODOTCSX_SHOWCASE_SCENE_INPUT_SHA256=$showcaseHash"
Write-Output "GODOTCSX_PROJECT_ROOT=$project"
Write-Output "GODOTCSX_BUSINESS_SOURCE=$isolatedSource"
Write-Output "GODOTCSX_BUSINESS_SOURCE_SHA256=$((Get-FileHash $isolatedSource -Algorithm SHA256).Hash)"
Write-Output "GODOTCSX_EXPORT_METADATA=$project/script-exports.json"
