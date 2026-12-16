# GodotCSX

GodotCSX is an experimental C# runtime integration for the standard Godot editor and engine. The intended architecture uses a GDExtension runtime host and official .NET runtime components, with a single-threaded WebAssembly path for browser and mini-game hosts.

The repository is at Stage 0 (Web and mini-game feasibility). No runtime implementation is considered approved until the Stage 0 report is reviewed.

See `csharp-runtime/01-csharp-gdextension-runtime-plan.md` for the architecture plan and constraints. The plan is maintained separately in the internal workspace during Stage 0; the Stage 0 evidence report will be committed here.
