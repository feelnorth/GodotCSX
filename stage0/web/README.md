# GodotCSX Stage 0 Web build

This directory contains the reproducible managed WebAssembly input used by Stage 0.

## STAGE1-004 Inspector/export verification

Use PowerShell 7, the standard Godot 4.6.2 editor, and the .NET 10 SDK. The verification script creates an isolated project and compiles exports from its `managed/MyCSharpNode.cs` source:

```powershell
pwsh -NoProfile -File stage0/web/editor/verify-inspector.ps1 -GodotEditor D:/Godot_v4.6.2/Godot_v4.6.2-stable_win64_console.exe -OutputRoot .generated-checks/work-orders/stage1/stage1-004/inspector/implementation-30/baseline-editor
```

The renamed case changes the isolated field name and literal default without touching the shared source:

```powershell
pwsh -NoProfile -File stage0/web/editor/verify-inspector.ps1 -GodotEditor D:/Godot_v4.6.2/Godot_v4.6.2-stable_win64_console.exe -OutputRoot .generated-checks/work-orders/stage1/stage1-004/inspector/implementation-30/cruise-editor -RateField CruiseRate -RateDefault 417.5
```

Pass the emitted `GODOTCSX_PROJECT_ROOT` and `managed/MyCSharpNode.cs` path to `build-stage0.ps1` using `-ProjectRoot` and `-BusinessSource`. Keep each managed run's output root separate; the four acceptance builds are baseline/renamed × interpreter/AOT. The editor check launches twice to save and reopen the same scene.

The build entry point is `build-stage0.ps1`. It publishes the managed project, copies the generated CoreLib and Mono glue files into the selected output directory, and verifies that `icall-table.h` matches that exact CoreLib.

Run the complete serial acceptance matrix (renamed AOT, baseline AOT, renamed interpreter, baseline interpreter) with:

```powershell
pwsh -NoProfile -File stage0/web/editor/run-stage1-004.ps1 -GodotEditor D:/Godot_v4.6.2/Godot_v4.6.2-stable_win64_console.exe
```

The matrix uses the Stage 0 toolchain under `.tools`, Node.js and Chrome on Windows. By default it writes to `.generated-checks/work-orders/stage1/stage1-004/inspector/matrix`. You can set `-EvidenceRoot` to an absolute path or a path relative to the repository. Run only one build at a time because SCons shares its output tree.

Each case saves its own SCons `template.zip`. The runner compares the two decompressed entries against the deployed JS and WASM before the next build. See `template-zip.json` for the hashes and `verified.json` for the PCK, browser and scan checks. Use `-Resume` with the same evidence root to retry a failed case. A failed Chrome check runs again even if it wrote JSON. Completed cases are checked again against their saved inputs and archives.

To refresh plugin metadata, set `$project` to the directory containing your `project.godot`. This example uses the .NET 10 SDK installed for Stage 0. Only copy the JSON into the project so that the editor does not scan the generated C# and C++ files.

```powershell
$project = (Resolve-Path $env:GODOTCSX_PROJECT_ROOT).Path
$out = Join-Path $PWD ".generated-checks/manual-exports"
& ./.tools/dotnet-10/dotnet.exe run --project stage0/web/editor/addons/godotcsx/export-generator/ExportGenerator.csproj -- "$project/managed/MyCSharpNode.cs" $out
if ($LASTEXITCODE -ne 0) { throw "Export generation failed" }
Copy-Item -LiteralPath "$out/script-exports.json" -Destination "$project/script-exports.json" -Force
```

Set `GODOTCSX_PROJECT_ROOT` to the output path printed by the editor check or to your own project root before running this example. Regenerate after every C# source edit. See [the editor instructions](editor/README.md) for plugin installation and limitations.
