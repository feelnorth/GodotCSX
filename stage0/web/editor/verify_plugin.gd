@tool
extends EditorPlugin

const MAIN_SCENE := "res://editor_scene.tscn"
const SUB_SCENE := "res://scenes/collectible_item.tscn"
const SHOWCASE_SCENE := "res://scenes/commercial_showcase.tscn"
var metadata: Dictionary

func _enter_tree() -> void:
    scene_changed.connect(_scene_changed)

func _scene_changed(root: Node) -> void:
    if root and root.scene_file_path in [MAIN_SCENE, SUB_SCENE, SHOWCASE_SCENE]:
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

func _typed_value(kind: String, raw_value: Variant) -> Variant:
    match kind:
        "int":
            return int(raw_value)
        "bool":
            return bool(raw_value)
        "float":
            return float(raw_value)
        "string":
            return String(raw_value)
        "vector2":
            return Vector2(float(raw_value["x"]), float(raw_value["y"]))
        "color":
            return Color(float(raw_value["r"]), float(raw_value["g"]), float(raw_value["b"]), float(raw_value["a"]))
        _:
            return null

func _expected_control(kind: String) -> String:
    match kind:
        "int":
            return "EditorPropertyInteger"
        "bool":
            return "EditorPropertyCheck"
        "float":
            return "EditorPropertyFloat"
        "string":
            return "EditorPropertyText"
        "vector2":
            return "EditorPropertyVector2"
        "color":
            return "EditorPropertyColor"
        _:
            return ""

func _values_match(kind: String, a: Variant, b: Variant) -> bool:
    if typeof(a) != typeof(b):
        return false
    if kind == "vector2":
        return a.is_equal_approx(b)
    if kind == "color":
        return a.is_equal_approx(b)
    return a == b

func _target_override(res_path: String, field: Dictionary) -> Variant:
    var fname := String(field.name)
    var kind := String(field.kind)
    if res_path == "res://managed/MyCSharpNode.cs":
        if kind == "float":
            return 333.25
        if fname == "Tag":
            return "plugin-中文-🎮"
    elif res_path == "res://managed/HudPanelNode.cs":
        if fname == "ScoreLimit":
            return 2048
        if fname == "ShowBanner":
            return true
        if fname == "Title":
            return "HUD-计分板-🏆"
    elif res_path == "res://managed/GameStateNode.cs":
        if fname == "MaxLives":
            return -7
        if fname == "HardMode":
            return false
        if fname == "TimeScale":
            return 1.75
    elif res_path == "res://managed/CollectibleNode.cs":
        if fname == "BonusPoints":
            return 150
        if fname == "ItemCode":
            return "gem-💎"
    elif res_path == "res://managed/CommercialUiShowcaseNode.cs":
        if fname == "TargetLevel":
            return 7
        if fname == "AutoPlaySfx":
            return true
        if fname == "UiZoom":
            return 1.5
        if fname == "BannerTitle":
            return "商业UI-测试-🚀"
        if fname == "SpawnOffset":
            return Vector2(48.25, -16.5)
        if fname == "BadgeColor":
            return Color(0.9, 0.35, 0.15, 0.85)
    return null

func _targets_for_scene(root: Node) -> Array:
    if root.scene_file_path == SUB_SCENE:
        return [
            { "node": root, "name": "CollectibleItem", "base": "Node2D", "source": "res://managed/CollectibleNode.cs" },
        ]
    if root.scene_file_path == SHOWCASE_SCENE:
        return [
            { "node": root, "name": "CommercialShowcase", "base": "Control", "source": "res://managed/CommercialUiShowcaseNode.cs" },
        ]
    return [
        { "node": root, "name": "CSharpScriptPlayer", "base": "Node2D", "source": "res://managed/MyCSharpNode.cs" },
        { "node": root.get_node_or_null(NodePath("HudPanel")), "name": "HudPanel", "base": "Control", "source": "res://managed/HudPanelNode.cs" },
        { "node": root.get_node_or_null(NodePath("GameState")), "name": "GameState", "base": "Node", "source": "res://managed/GameStateNode.cs" },
    ]

func _verify(root: Node) -> void:
    var scene_path := root.scene_file_path
    metadata = JSON.parse_string(FileAccess.get_file_as_string("res://script-exports.json"))
    if not metadata is Dictionary or int(metadata.get("schema", 0)) != 2 or not metadata.get("scripts") is Array:
        return _fail("Missing or invalid schema=2 C# export metadata")
    var scripts_by_path := {}
    for entry in metadata.scripts:
        scripts_by_path[String(entry.resPath)] = entry

    var targets := _targets_for_scene(root)
    var save := "save" in OS.get_cmdline_user_args()
    var inspector := EditorInterface.get_inspector()
    var total_fields := 0

    for target in targets:
        var node: Node = target.node
        var source: String = target.source
        if node == null:
            return _fail("Missing scene node " + target.name)
        if not scripts_by_path.has(source):
            return _fail("Missing script metadata for " + source)
        var entry: Dictionary = scripts_by_path[source]
        if String(entry.baseType) != target.base:
            return _fail("Unexpected baseType for %s: %s" % [source, entry.baseType])

        EditorInterface.edit_node(node)
        for frame in range(40):
            await get_tree().process_frame
            if inspector.get_edited_object() == node and _field(&"script") != null:
                break
        var slot := _field(&"script")
        if inspector.get_edited_object() != node or not slot:
            return _fail("No script property on " + target.name)

        if save:
            if node.get_script() != null:
                return _fail("Expected a bare node before attaching script: " + target.name)
            var script := ResourceLoader.load(source, "Script") as Script
            if not script:
                return _fail("Cannot load " + source)
            slot.emit_changed(&"script", script)

        var editors := {}
        for frame in range(40):
            await get_tree().process_frame
            var ready := true
            for field in entry.fields:
                editors[field.name] = _field(StringName(field.name))
                ready = ready and editors[field.name] != null
            if ready:
                break

        var actual: Script = node.get_script()
        if not actual or actual.resource_path != source:
            return _fail("Wrong script resource on %s: %s" % [target.name, str(actual)])

        var values := {}
        for field in entry.fields:
            var fname := String(field.name)
            var kind := String(field.kind)
            if not editors.get(fname):
                return _fail("Missing Inspector field %s.%s" % [target.name, fname])
            var expected_ctrl := _expected_control(kind)
            if editors[fname].get_class() != expected_ctrl:
                return _fail("Wrong Inspector control for %s.%s: got %s expected %s" % [target.name, fname, editors[fname].get_class(), expected_ctrl])
            var current_val = node.get(fname)
            print("GODOTCSX_INSPECTOR_CONTROL=", target.name, ".", fname, " ", expected_ctrl, " value=", current_val)
            var default_val = _typed_value(kind, field.value)
            if save and not _values_match(kind, current_val, default_val):
                return _fail("Default mismatch for %s.%s: got %s expected %s" % [target.name, fname, str(current_val), str(default_val)])
            var desired = _target_override(source, field)
            if desired == null:
                return _fail("No target override configured for %s.%s" % [target.name, fname])
            values[fname] = desired
            total_fields += 1

        if save:
            for field in entry.fields:
                var fname := String(field.name)
                editors[fname].emit_changed(StringName(fname), values[fname])
            await get_tree().process_frame

        for field in entry.fields:
            var fname := String(field.name)
            var kind := String(field.kind)
            var after_val = node.get(fname)
            if not _values_match(kind, after_val, values[fname]):
                return _fail("Wrong property value for %s.%s: got %s (%d) expected %s (%d)" % [target.name, fname, str(after_val), typeof(after_val), str(values[fname]), typeof(values[fname])])

        print("GODOTCSX_INSPECTOR_SCRIPT=", target.name, " ", actual.resource_path, " type=", actual.get_class(), " base=", entry.baseType)
        print("GODOTCSX_INSPECTOR_FIELDS=", target.name, " ", editors.keys())

    if save:
        await get_tree().process_frame
        EditorInterface.save_scene_as(scene_path, false)
        var saved_text := FileAccess.get_file_as_string(scene_path)
        for target in targets:
            if not saved_text.contains(target.source):
                return _fail("Saved scene %s is missing script reference: %s" % [scene_path, target.source])

    print("GODOTCSX_INSPECTOR_", "SAVE" if save else "REOPEN", "=PASS scene=", scene_path, " scripts=", targets.size(), " fields=", total_fields)
    get_tree().quit(0)
