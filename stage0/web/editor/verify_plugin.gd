@tool
extends EditorPlugin

const SOURCE := "res://managed/MyCSharpNode.cs"
const SCENE := "res://editor_scene.tscn"
var metadata: Dictionary

func _enter_tree() -> void:
    scene_changed.connect(_scene_changed)

func _scene_changed(root: Node) -> void:
    if root and root.scene_file_path == SCENE:
        scene_changed.disconnect(_scene_changed)
        _verify.call_deferred(root)

func _field(name: StringName) -> EditorProperty:
    for child in EditorInterface.get_inspector().find_children("*", "EditorProperty", true, false):
        if child.get_edited_property() == name:
            return child
    return null

func _fail(reason: String) -> void:
    push_error("GODOTCSX_INSPECTOR=FAIL " + reason)
    get_tree().quit(1)

func _verify(root: Node) -> void:
    metadata = JSON.parse_string(FileAccess.get_file_as_string("res://script-exports.json"))
    if not metadata is Dictionary or metadata.get("fields", []).is_empty():
        return _fail("Missing C# export metadata")
    var save := "save" in OS.get_cmdline_user_args()
    var inspector := EditorInterface.get_inspector()
    EditorInterface.edit_node(root)
    for frame in range(40):
        await get_tree().process_frame
        if inspector.get_edited_object() == root and _field(&"script") != null:
            break
    var slot := _field(&"script")
    if inspector.get_edited_object() != root or not slot:
        return _fail("No script property on the selected node")
    if save:
        if root.get_script() != null:
            return _fail("Expected a bare Node2D")
        var script := ResourceLoader.load(SOURCE, "Script") as Script
        if not script:
            return _fail("Cannot load " + SOURCE)
        slot.emit_changed(&"script", script)
    var editors := {}
    for frame in range(40):
        await get_tree().process_frame
        var ready := true
        for field in metadata.fields:
            editors[field.name] = _field(StringName(field.name))
            ready = ready and editors[field.name] != null
        if ready:
            break
    var actual: Script = root.get_script()
    if not actual or actual.resource_path != SOURCE:
        return _fail("Wrong script resource")
    var values := {}
    for field in metadata.fields:
        if not editors.get(field.name):
            return _fail("Missing Inspector field " + field.name)
        var expected_control := "EditorPropertyFloat" if field.kind == "float" else "EditorPropertyText"
        if editors[field.name].get_class() != expected_control:
            return _fail("Wrong Inspector control for " + field.name)
        print("GODOTCSX_INSPECTOR_CONTROL=", field.name, " ", expected_control, " value=", root.get(field.name))
        var expected: Variant = field.value
        if save and root.get(field.name) != expected:
            return _fail("Default mismatch for " + field.name)
        if field.kind == "float":
            expected = 333.25
        elif field.kind == "string":
            expected = "plugin-中文-🎮"
        values[field.name] = expected
    if save:
        for field in metadata.fields:
            editors[field.name].emit_changed(StringName(field.name), values[field.name])
        await get_tree().process_frame
        EditorInterface.save_scene_as(SCENE, false)
        if not FileAccess.get_file_as_string(SCENE).contains(SOURCE):
            return _fail("Saved scene is missing the C# script reference")
    for field in metadata.fields:
        if root.get(field.name) != values[field.name]:
            return _fail("Wrong property value for " + field.name)
    print("GODOTCSX_INSPECTOR_SCRIPT=", actual.resource_path, " type=", actual.get_class())
    print("GODOTCSX_INSPECTOR_FIELDS=", editors.keys())
    print("GODOTCSX_INSPECTOR_", "SAVE" if save else "REOPEN", "=PASS fields=", metadata.fields.size())
    get_tree().quit(0)
