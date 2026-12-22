# GodotCSX Inspector smoke test

Use the standard Godot 4.6.2 editor and PowerShell 7. From the repository root, set `GODOT_EDITOR` to the console executable or pass `-GodotEditor`.

```powershell
pwsh -NoProfile -File stage0/web/editor/verify-inspector.ps1 -GodotEditor $env:GODOT_EDITOR
```

The command creates an isolated editor project under `.generated-checks`. It copies the same `managed/MyCSharpNode.cs` used by the Web build. The first editor process selects a bare Node2D and uses the Inspector's script, float and text property editors to attach the script and change its values. A second editor process opens the saved scene and checks the path and values. Neither process registers a loader from the test script.

The output includes the scene SHA-256 and `GODOTCSX_PROJECT_ROOT`. Pass that directory to `build-stage0.ps1 -ProjectRoot` for each Web variant. Its `editor_scene.tscn` is a byte-for-byte copy of the saved scene. Check that the input hash in each pack log matches the editor output. The packer keeps the converted scene next to the PCK for inspection. The Web template must be paired with the JS from the same build.

## Manual editor use

Copy `plugin.cfg`, `plugin.gd` and `csharp_loader.gd` from `addons/godotcsx` into the project's `res://addons/godotcsx` directory. Copy the Web managed source to `res://managed/MyCSharpNode.cs`. [Generate the export metadata](../README.md#stage1-004-inspectorexport-verification) using that copy of the source, and refresh it whenever the file changes. Enable **GodotCSX C# Inspector Loader** in Project Settings and load the script in a Node2D's Script property. The isolated test project also contains a verification plugin that exits after the check. Disable that plugin in its project file before opening it for manual use.

## Scope

The editor uses a generated GDScript proxy. It reads a subset of public C# fields with literal defaults and does not execute C# in the editor. The Web smoke test maps one known script to a native `GodotCSXScript` subresource. It expects `TravelRate = 333.25` and `Tag = "plugin-中文-🎮"`. General Web binding generation and arbitrary scene conversion are outside this sample.
