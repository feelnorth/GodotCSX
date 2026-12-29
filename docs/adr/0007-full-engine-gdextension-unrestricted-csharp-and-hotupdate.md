# ADR-0007: Full-Engine GDExtension, Unrestricted .NET 10 / C# 13, and Cross-Platform HotUpdate Architecture

- **Status**: Accepted (Commercial v1.0 — Stage 3 Baseline)
- **Date**: 2026-12-30
- **Supersedes**: Stage 1/2 business-layer `aot-strip` (zero-IL) restriction and slim-2d-only engine profile (ADR-0006 remains valid for archival Stage 1/2 regression baselines)

## Context

In Stage 1 and Stage 2, GodotCSX proved that Godot 4.6.2 can host C# inside Web/WeChat MiniGame via Mono AOT + zero-IL stripping (`aot-strip`) and a heavily trimmed `slim-2d` Godot build. While that proved minimal package size feasibility, commercial game teams require:

1. **Zero business-language restrictions**: Full standard `.NET 10` / C# 13 (`try / catch / finally`, `using`, `async / await`, `Task`, `ToSignal`, `LINQ`, `foreach`, `System.Text.Json`, generics, delegates/events, and standard reflection). Encryption, obfuscation, and IL stripping are intentionally deferred so engineering velocity and hot-update flexibility come first.
2. **Full Godot 4.6.2 engine baseline (no engine trimming to chase synthetic package sizes)**: Retain full 2D + 3D + Physics2D/3D + Navigation + UI + Audio + Animation as the honest size (`MB`, `1 MB = 1,048,576 bytes`) and performance (`ms`) benchmark across PC, Web (H5), Android (APK), and WeChat MiniGame.
3. **True C# `.dll` code + `.pck` asset hot updates (`HotUpdate`) and development-time state-preserving HMR**:
   - Business assemblies (`<Game>.dll`) are decoupled from the native engine host and loaded from in-memory byte streams (never locking `.dll` files on disk during editing or HMR);
   - Development workflows support incremental rebuilds and live state-preserving HMR without restarting Godot;
   - Production releases support dual-slot (`slot-a` / `slot-b`) C# `.dll` + `.pck` hot updates with SHA-256 verification and automatic crash rollback.
4. **Zero-intrusion standard Godot 4.6.2 workflow**: On PC and Android, run on 100% unmodified official Godot 4.6.2 editors and official export templates via a native `GDExtension` (`godotcsx_runtime`) implementing `ScriptLanguageExtension`, `ScriptExtension`, `ResourceFormatLoader`, and `ResourceFormatSaver` for `.cs` scripts — requiring zero engine patches and zero `MonoWasmHost` bootstrap nodes in user scenes.

## Decision

### 1. Fixed-Signature Generic C-ABI Bridge (`GodotCSXBridgeApi`)

Rather than generating hundreds of native C++ wrapper functions per Godot class (which would couple native binary builds to business scripts and break cross-platform `.dll` hot updates), `native/godotcsx_runtime` exposes a compact, fixed-signature Cdecl table (~30 function pointers) to `GodotCSX.Runtime`:

- **ClassDB & Object Identity**: `classdb_construct_object`, `classdb_get_method_bind(class, method, hash)`, `get_singleton`, `object_is_instance_valid`, `object_get_class_name`, `classdb_is_parent_class`, `object_destroy`, `object_get_instance_id`, `object_get_instance_from_id`, and `object_get_script_instance_handle` (allowing `GetNode<T>()` and `collision.GetCollider() as T` to return the exact live C# script instance attached to that Godot object).
- **Generic Method Invocation**:
  - `object_method_bind_ptrcall(method_bind, object_ptr, args_ptr_array, ret_ptr)` for zero-boxing fast-path calls across all 900+ engine classes;
  - `object_method_bind_call(method_bind, object_ptr, variant_args, arg_count, ret_variant, call_error)` for vararg methods (`EmitSignal`, `Call`, etc.) and dynamic `Variant` dispatch.
- **Variant & Builtin Marshaling**: Compact native helpers for `Variant` construction/extraction, `String` / `StringName` / `NodePath` UTF-8 conversion, `Callable` signal callbacks routed back into managed delegates, `Array` / `Dictionary` / `Packed*Array` helpers, `RefCounted` reference management, and `GD.Print` / `GD.PrintErr`.

Because this ABI is fixed and engine-complete, `STAGE3-002` (Web/WeChat Mono WASM) and `STAGE3-003` (Android Mono) only replace the managed runtime loader (`hostfxr` vs `mono_*`), while the entire generated 900+ class `GodotCSX.Runtime` API and hot-updated business `<Game>.dll` assemblies run unchanged across all four platforms.

### 2. Full `extension_api.json` C# Binding Generator (`tools/generate-full-godot-csharp-api.cjs`)

- Parses official Godot 4.6.2 `extension_api.json` (`1,023` engine classes, `38` builtin types, `39` singletons, `22` global enums).
- Emits `namespace Godot` covering all core 2D, 3D, Physics2D/3D, Navigation, UI, Animation, Audio, Resource, IO, and System singleton classes (`900+` generated classes), aligned with Godot 4.6 single-precision stack structs (`Vector2`, `Vector2I`, `Vector3`, `Vector3I`, `Vector4`, `Vector4I`, `Color`, `Rect2`, `Rect2I`, `Transform2D`, `Basis`, `Quaternion`, `Transform3D`, `AABB`, `Plane`, `RID`, `StringName`, `NodePath`, `Callable`, `Signal`, `Variant`).
- User scripts inherit directly from Godot classes (e.g., `public partial class Hero3D : CharacterBody3D`), with `[Export]`, `[ExportRange]`, `[Signal]`, `[GodotNode("Path")]`, `[PersistState]`, `GetNode<T>`, `Connect`, `EmitSignal`, and main-thread `await ToSignal(...)` / `await Task.Delay(...)` powered by `GodotSynchronizationContext` pumped from `ScriptLanguageExtension::_frame()`.

### 3. Editor / Runtime Process Isolation & Lock-Free Metadata

- **Compile-time Roslyn Metadata (`tools/metadata-generator/`)**: Scans `scripts/**/*.cs` and writes `.godotcsx/scripts-metadata.json` containing script `resPath`, full type name, base class, lifecycle overrides, `[Export]` metadata (default values, `Variant.Type`, `PropertyHint`, `hintString` including `Vector2`/`Vector3`/`Color`/`Rect2`/`Transform3D`/`NodePath`/`enum`/`PackedScene`/`Resource`), and `[Signal]` definitions.
- **Editor Process (`Engine::is_editor_hint() == true`)**: `godotcsx_runtime` **never initializes CoreCLR and never opens or loads business `.dll` files**. It reads `.godotcsx/scripts-metadata.json` (auto-reloading on file changes), populates the Godot Inspector and signal panels, and uses `PlaceHolderScriptInstance` to serialize user edits into `.tscn` / `.tres` without ever locking `.dll` files.
- **Game Process (`Engine::is_editor_hint() == false`)**: `godotcsx_runtime` resolves `.NET 10` `hostfxr.dll` (bundled `dotnet-runtime/` first, then `GODOTCSX_DOTNET_ROOT`, repo `.tools/dotnet-10`, or system `C:\Program Files\dotnet`), initializes CoreCLR, boots `GodotCSX.Runtime.dll`, and loads business `<Game>.dll` (+ optional `.pdb`) from in-memory `byte[]` via a collectible `AssemblyLoadContext`.

### 4. Live State-Preserving HMR

When `.godotcsx/hmr-trigger.json` advances (incremented generation / timestamp after `dotnet build`), `GodotCSXScriptLanguage::_frame()` triggers `RuntimeHost.CheckAndApplyHmr()`:
1. Snapshots all live managed script instances (`[Export]` properties/fields and `[PersistState]` fields/properties);
2. Reads the updated `<Game>.dll` (+ optional `.pdb`) bytes into a fresh collectible `AssemblyLoadContext`;
3. Re-instantiates each live node's updated script class bound to the same native Godot `Object*`, restores all snapshotted state, re-binds `[GodotNode]` references, and unloads the previous `AssemblyLoadContext` — preserving 3D transforms, scores, and runtime state without restarting Godot.

## Consequences

- **Positive**: 100% standard `.NET 10` / C# 13 productivity; full Godot 4.6.2 2D+3D API coverage; zero-intrusion official Godot editor & export templates on PC/Android; zero DLL file locking in editor; sub-second state-preserving HMR; unified cross-platform hot-update foundation.
- **Trade-offs**: Windows/Web/Android/WeChat packages carry the full Godot 4.6.2 engine baseline and `.NET 10` runtime rather than trimmed 2D-only stripped binaries. All package and memory footprints are transparently measured and reported in `MB` (`1 MB = 1,048,576 bytes`).
- **Backward Compatibility**: Stage 0/1/2 historical scripts, `sdk/GodotCSX.Runtime/GodotCSX.Runtime.csproj`, and all 19 existing `.test.cjs` regression suites remain intact and passing.
