@tool
extends EditorExportPlugin

const UNIVERSAL_SKIP_PREFIXES: PackedStringArray = [
	"res://addons/godotcsx_editor/",
	"res://libs/godotcsx/",
	"res://bin/",
	"res://obj/",
	"res://build/",
	"res://dist/",
	"res://export_templates/",
	"res://tools_check/",
	"res://.vscode/",
	"res://.git/",
	"res://.godot/",
	"res://node_modules/",
]

const UNIVERSAL_SKIP_EXTENSIONS: PackedStringArray = [
	".pdb",
	".nupkg",
	".rpk",
	".key",
	".keystore",
	".jks",
	".idsig",
	".pem",
	".p12",
	".csproj",
	".sln",
	".exp",
	".lib",
	".user",
	".suo",
]

const UNIVERSAL_SKIP_EXACT: PackedStringArray = [
	"res://.godotcsx/export-profiles.json",
	"res://.godotcsx/runtime-ownership.json",
	"res://.godotcsx/hmr-trigger.json",
	"res://.godotcsx/hmr-ready.json",
	"res://godotcsx.minigame.json",
	"res://export_presets.cfg",
	"res://nuget.config",
]

var _cli_runner: Callable = Callable()
var _export_features: PackedStringArray = PackedStringArray()
var _export_is_debug: bool = false
var _skipped_count: int = 0
var _last_platform: String = ""


func set_cli_runner(cb: Callable) -> void:
	_cli_runner = cb


func _get_name() -> String:
	return "GodotCSXUniversalExporter"


func get_skipped_file_count() -> int:
	return _skipped_count


func get_last_platform() -> String:
	return _last_platform


static func detect_target_platform(features: PackedStringArray) -> String:
	if features.has("windows"):
		return "windows"
	if features.has("android"):
		return "android"
	if features.has("web"):
		return "web"
	if features.has("macos"):
		return "macos"
	if features.has("linux") or features.has("linuxbsd"):
		return "linux"
	if features.has("ios"):
		return "ios"
	return ""


static func should_skip_export_file(path: String, features: PackedStringArray, is_debug: bool) -> bool:
	var norm: String = path.replace("\\", "/")
	var lower: String = norm.to_lower()

	for prefix in UNIVERSAL_SKIP_PREFIXES:
		if lower.begins_with(prefix):
			return true

	for exact in UNIVERSAL_SKIP_EXACT:
		if lower == exact:
			return true

	if lower.begins_with("res://.godotcsx/build-out/") or lower.begins_with("res://.godotcsx/generated/"):
		return true

	for ext in UNIVERSAL_SKIP_EXTENSIONS:
		if lower.ends_with(ext):
			if ext == ".pdb" and is_debug and lower.begins_with("res://.godotcsx/bin/"):
				continue
			return true

	var target: String = detect_target_platform(features)

	# Web builds use the full-engine static template externally; never pack desktop/android native binaries or .godotcsx bin artifacts.
	if target == "web":
		if lower.begins_with("res://addons/godotcsx_runtime/bin/") or lower.begins_with("res://godotcsx_android/"):
			return true
		if lower.begins_with("res://.godotcsx/"):
			return true
		return false

	# Windows builds strip Android native libs, Web WASM, and opposite debug/release DLL.
	if target == "windows":
		if lower.begins_with("res://godotcsx_android/"):
			return true
		if lower.begins_with("res://addons/godotcsx_runtime/bin/"):
			if lower.begins_with("res://addons/godotcsx_runtime/bin/android/") or lower.ends_with(".so") or lower.ends_with(".wasm") or lower.ends_with(".wasm.br"):
				return true
			if not is_debug and lower.find("template_debug") >= 0:
				return true
		if lower.begins_with("res://.godotcsx/"):
			return true
		return false

	# Android builds strip Windows DLLs, Web WASM, .godotcsx/, and opposite debug/release .so.
	if target == "android":
		if lower.begins_with("res://.godotcsx/"):
			return true
		if lower.begins_with("res://addons/godotcsx_runtime/bin/"):
			if lower.ends_with(".dll") or lower.ends_with(".wasm") or lower.ends_with(".wasm.br"):
				return true
			if not is_debug and lower.find("template_debug") >= 0:
				return true
		return false

	# Other native targets also strip .godotcsx/ and non-matching runtime binaries.
	if lower.begins_with("res://.godotcsx/"):
		return true

	return false


func _export_begin(features: PackedStringArray, is_debug: bool, _path: String, _flags: int) -> void:
	_export_features = features
	_export_is_debug = is_debug
	_skipped_count = 0
	_last_platform = detect_target_platform(features)

	# Sync latest C# build automatically before native export if CLI runner is wired.
	if _cli_runner.is_valid():
		var cfg: String = "Debug" if is_debug else "Release"
		_cli_runner.call(["build", "--configuration", cfg])


func _export_file(path: String, _type: String, features: PackedStringArray) -> void:
	var active_features: PackedStringArray = features if not features.is_empty() else _export_features
	if should_skip_export_file(path, active_features, _export_is_debug):
		_skipped_count += 1
		skip()
