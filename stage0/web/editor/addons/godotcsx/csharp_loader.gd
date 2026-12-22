@tool
class_name GodotCSXCSharpLoader
extends ResourceFormatLoader

static var enabled := false



func _get_recognized_extensions() -> PackedStringArray:
    return PackedStringArray(["cs"]) if enabled else PackedStringArray()

func _handles_type(type: StringName) -> bool:
    return enabled and type in [&"", &"Script", &"GDScript", &"Resource"]

func _get_resource_type(path: String) -> String:
    return "Script" if enabled and path.get_extension().to_lower() == "cs" else ""

func _load(path: String, _original_path: String, _use_sub_threads: bool, _cache_mode: int) -> Variant:
    if not FileAccess.file_exists(path):
        push_error("GodotCSX: C# source is missing: " + path)
        return ERR_FILE_NOT_FOUND
    var metadata_path := ProjectSettings.globalize_path("res://script-exports.json")
    if not FileAccess.file_exists(metadata_path):
        push_error("GodotCSX: Missing generated export metadata: " + path)
        return ERR_FILE_NOT_FOUND
    var metadata = JSON.parse_string(FileAccess.get_file_as_string(metadata_path))
    if not metadata is Dictionary or metadata.get("sourceSha256") != FileAccess.get_sha256(path):
        push_error("GodotCSX: Missing or stale export metadata: " + path)
        return ERR_INVALID_DATA
    var generated := "@tool\nextends Node2D\n"
    for field in metadata.fields:
        var gd_type: String = {"float": "float", "string": "String"}[field.kind]
        generated += "@export var %s: %s = %s\n" % [field.name, gd_type, var_to_str(field.value)]
    var proxy := GDScript.new()
    proxy.source_code = generated
    var error := proxy.reload()
    if error != OK:
        push_error("GodotCSX: Generated Inspector proxy failed to compile for " + path)
        return error
    return proxy

