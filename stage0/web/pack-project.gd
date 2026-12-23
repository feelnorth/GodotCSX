extends SceneTree

# This probe supports one C# script on the scene root. Godot generates a new
# resource ID when saving, so resolve the script by path before editing the slot.
func pack_editor_scene(packer: PCKPacker, project: String, managed: String, output: String) -> Error:
    var source := project.path_join("editor_scene.tscn")
    if not FileAccess.file_exists(source):
        push_error("Missing editor scene: " + source)
        return ERR_FILE_NOT_FOUND
    var text := FileAccess.get_file_as_string(source)
    var metadata_path := managed.path_join("script-exports.json")
    if not FileAccess.file_exists(metadata_path):
        push_error("Missing compiled C# export metadata: " + metadata_path)
        return ERR_FILE_NOT_FOUND
    var metadata = JSON.parse_string(FileAccess.get_file_as_string(metadata_path))
    var csharp := project.path_join("managed/MyCSharpNode.cs")
    var web_dir := ProjectSettings.globalize_path(get_script().resource_path).get_base_dir()
    if project.simplify_path() == web_dir.path_join("project").simplify_path() and not FileAccess.file_exists(csharp):
        csharp = web_dir.path_join("managed/MyCSharpNode.cs")
    var compiled := managed.path_join("MyCSharpNode.cs")
    if not metadata is Dictionary or not FileAccess.file_exists(csharp) or not FileAccess.file_exists(compiled) \
            or metadata.get("sourceSha256") != FileAccess.get_sha256(csharp) or metadata.get("sourceSha256") != FileAccess.get_sha256(compiled):
        push_error("Missing or mismatched compiled C# export metadata: " + csharp)
        return ERR_INVALID_DATA
    var declared := {}
    for field in metadata.fields:
        declared[field.name] = field.kind
    var assignment := RegEx.new()
    assignment.compile(r"(?m)^([A-Za-z_][A-Za-z0-9_]*) = (.*)$")
    for matched in assignment.search_all(text):
        var name: String = matched.get_string(1)
        if name == "script":
            continue
        if not declared.has(name):
            push_error("Unknown C# scene export: " + name)
            return ERR_INVALID_DATA
        var value = str_to_var(matched.get_string(2))
        if (declared[name] == "float" and not (value is float or value is int)) or (declared[name] == "string" and not value is String):
            push_error("Wrong C# scene export type: " + name)
            return ERR_INVALID_DATA
    var declaration := RegEx.new()
    declaration.compile(r'(?m)^\[ext_resource type="Script" (?:uid="[^"]+" )?path="res://managed/MyCSharpNode\.cs" id="([^"]+)"\]\r?$')
    var matches := declaration.search_all(text)
    if matches.size() != 1:
        push_error("Expected exactly one MyCSharpNode.cs script resource in " + source)
        return ERR_INVALID_DATA
    var id := matches[0].get_string(1)
    var reference := 'ExtResource("%s")' % id
    var slot := 'script = ' + reference
    if text.count(reference) != 1 or not text.replace("\r\n", "\n").split("\n").has(slot):
        push_error("Expected one script slot for %s in %s" % [id, source])
        return ERR_INVALID_DATA
    var converted := text.replace(matches[0].get_string(), '[sub_resource type="GodotCSXScript" id="Script_player"]')
    converted = converted.replace(slot, 'script = SubResource("Script_player")')
    var target := output + ".editor_scene.tscn"
    var file := FileAccess.open(target, FileAccess.WRITE)
    if file == null:
        return FileAccess.get_open_error()
    file.store_string(converted)
    file.close()
    print("GODOTCSX_EDITOR_SCENE_INPUT_SHA256=" + FileAccess.get_sha256(source))
    print("GODOTCSX_EDITOR_SCENE_OUTPUT_SHA256=" + FileAccess.get_sha256(target))
    return packer.add_file("res://editor_scene.tscn", target)

func _init():
    var args = OS.get_cmdline_user_args()
    if args.size() < 3 or args.size() > 4:
        push_error("Expected project directory, run-local managed directory, output PCK and optional hot-reload DLL")
        quit(1)
        return
    # The host boots Mono and then instantiates the converted editor scene.
    # A direct editor scene entry would run before the managed callbacks exist.
    var config := ConfigFile.new()
    if config.load(args[0].path_join("project.godot")) != OK or config.get_value("application", "run/main_scene", "") != "res://main.tscn":
        push_error("Web requires res://main.tscn as its MonoWasmHost entry point")
        quit(3)
        return
    var packer = PCKPacker.new()
    if packer.pck_start(args[2]) != OK:
        quit(2)
        return
    for file in ["project.godot", "main.tscn", "main.gd", "scenes/probe.tscn"]:
        var source_path = args[0].path_join(file)
        if not FileAccess.file_exists(source_path):
            push_error("Missing Web project file: " + source_path)
            quit(3)
            return
        if packer.add_file("res://" + file, source_path) != OK:
            quit(3)
            return
    if pack_editor_scene(packer, args[0], args[1], args[2]) != OK:
        quit(3)
        return
    var class_cache = args[0].path_join("global_script_class_cache.cfg")
    if not FileAccess.file_exists(class_cache):
        push_error("The empty global script class cache fixture is missing")
        quit(3)
        return
    if packer.add_file("res://.godot/global_script_class_cache.cfg", class_cache) != OK:
        quit(3)
        return
    for file in DirAccess.get_files_at(args[1]):
        if file.ends_with(".dll") or file.ends_with(".runtimeconfig.json"):
            if packer.add_file("res://managed/" + file, args[1].path_join(file)) != OK:
                quit(4)
                return
    if args.size() == 4:
        if not FileAccess.file_exists(args[3]) or packer.add_file("res://hot-reload/patch.dll", args[3]) != OK:
            quit(5)
            return
    quit(0 if packer.flush() == OK else 6)
