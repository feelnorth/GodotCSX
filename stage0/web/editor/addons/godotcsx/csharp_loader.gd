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

func _typed_default_literal(kind: String, raw_value: Variant) -> String:
    match kind:
        "int":
            return var_to_str(int(raw_value))
        "bool":
            return var_to_str(bool(raw_value))
        "float":
            return var_to_str(float(raw_value))
        "string":
            return var_to_str(String(raw_value))
        "vector2":
            if raw_value is Dictionary and raw_value.has("x") and raw_value.has("y"):
                return var_to_str(Vector2(float(raw_value["x"]), float(raw_value["y"])))
            return ""
        "color":
            if raw_value is Dictionary and raw_value.has("r") and raw_value.has("g") and raw_value.has("b") and raw_value.has("a"):
                return var_to_str(Color(float(raw_value["r"]), float(raw_value["g"]), float(raw_value["b"]), float(raw_value["a"])))
            return ""
        _:
            return ""

func _load(path: String, _original_path: String, _use_sub_threads: bool, _cache_mode: int) -> Variant:
    if not FileAccess.file_exists(path):
        push_error("GodotCSX: C# source is missing: " + path)
        return ERR_FILE_NOT_FOUND
    var metadata_path := ProjectSettings.globalize_path("res://script-exports.json")
    if not FileAccess.file_exists(metadata_path):
        push_error("GodotCSX: Missing generated export metadata: " + path)
        return ERR_FILE_NOT_FOUND
    var metadata = JSON.parse_string(FileAccess.get_file_as_string(metadata_path))
    if not metadata is Dictionary or int(metadata.get("schema", 0)) != 2 or not metadata.get("scripts") is Array:
        push_error("GodotCSX: Invalid or unsupported export metadata schema: " + metadata_path)
        return ERR_INVALID_DATA
    var localized := ProjectSettings.localize_path(path)
    var entry: Variant = null
    for candidate in metadata.scripts:
        if candidate is Dictionary and String(candidate.get("resPath", "")) == localized:
            entry = candidate
            break
    if entry == null:
        push_error("GodotCSX: Script is not registered in script-exports.json: " + localized)
        return ERR_INVALID_DATA
    if String(entry.get("sourceSha256", "")) != FileAccess.get_sha256(path):
        push_error("GodotCSX: Missing or stale export metadata: " + path)
        return ERR_INVALID_DATA
    var base_type := String(entry.get("baseType", ""))
    if not base_type in ["Node", "Node2D", "Control"]:
        push_error("GodotCSX: Unsupported base type '%s' for %s" % [base_type, localized])
        return ERR_INVALID_DATA
    var generated := "@tool\nextends %s\n" % base_type
    var type_map := {"int": "int", "bool": "bool", "float": "float", "string": "String", "vector2": "Vector2", "color": "Color"}
    for field in entry.get("fields", []):
        var kind := String(field.kind)
        if not type_map.has(kind):
            push_error("GodotCSX: Unsupported export kind '%s' for %s.%s" % [kind, localized, field.name])
            return ERR_INVALID_DATA
        var literal := _typed_default_literal(kind, field.value)
        if literal.is_empty():
            push_error("GodotCSX: Invalid export default for %s.%s (%s)" % [localized, field.name, kind])
            return ERR_INVALID_DATA
        generated += "@export var %s: %s = %s\n" % [field.name, type_map[kind], literal]
    var proxy := GDScript.new()
    proxy.source_code = generated
    var error := proxy.reload()
    if error != OK:
        push_error("GodotCSX: Generated Inspector proxy failed to compile for " + path)
        return error
    return proxy
