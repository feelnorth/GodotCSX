extends SceneTree

func _extract_attr(header: String, attr_name: String) -> String:
    var re := RegEx.new()
    re.compile('(?:^|\\s)' + attr_name + '="([^"]*)"')
    var m := re.search(header)
    return m.get_string(1) if m else ""

func _is_node_type_compatible(node_type: String, base_type: String) -> bool:
    if node_type.is_empty() or base_type.is_empty():
        return false
    if not ClassDB.class_exists(node_type) or not ClassDB.class_exists(base_type):
        return false
    return node_type == base_type or ClassDB.is_parent_class(node_type, base_type)

func _builtin_properties(node_type: String) -> Dictionary:
    var result := {}
    if ClassDB.class_exists(node_type):
        for prop in ClassDB.class_get_property_list(node_type):
            if prop is Dictionary and prop.has("name"):
                result[String(prop["name"])] = true
    return result

func _validate_export_value(kind: String, raw_expr: String) -> bool:
    var value = str_to_var(raw_expr)
    match kind:
        "bool":
            return typeof(value) == TYPE_BOOL
        "int":
            return typeof(value) == TYPE_INT and value >= -2147483648 and value <= 2147483647
        "float":
            return (typeof(value) == TYPE_FLOAT or typeof(value) == TYPE_INT) and is_finite(float(value))
        "string":
            return typeof(value) == TYPE_STRING
        "vector2":
            return typeof(value) == TYPE_VECTOR2 and is_finite(value.x) and is_finite(value.y)
        "color":
            return typeof(value) == TYPE_COLOR and is_finite(value.r) and is_finite(value.g) and is_finite(value.b) and is_finite(value.a)
        _:
            return false

func _discover_scenes(project: String) -> PackedStringArray:
    var found := PackedStringArray()
    var root_dir := DirAccess.open(project)
    if root_dir:
        for file in root_dir.get_files():
            if file.ends_with(".tscn"):
                found.append(file)
    var scenes_dir := project.path_join("scenes")
    if DirAccess.dir_exists_absolute(scenes_dir):
        var stack := ["scenes"]
        while not stack.is_empty():
            var rel_dir: String = stack.pop_back()
            var d := DirAccess.open(project.path_join(rel_dir))
            if not d:
                continue
            for file in d.get_files():
                if file.ends_with(".tscn"):
                    found.append(rel_dir.path_join(file))
            for sub in d.get_directories():
                if not sub.begins_with("."):
                    stack.append(rel_dir.path_join(sub))
    found.sort()
    return found

func _pack_single_scene(
    packer: PCKPacker,
    project: String,
    rel_path: String,
    output: String,
    scripts_by_path: Dictionary,
    all_exported_fields: Dictionary,
    scene_records: Array
) -> Error:
    var source := project.path_join(rel_path)
    if not FileAccess.file_exists(source):
        push_error("Missing scene file: " + source)
        return ERR_FILE_NOT_FOUND
    var text := FileAccess.get_file_as_string(source).replace("\r\n", "\n")
    var input_sha := FileAccess.get_sha256(source)
    var lines := text.split("\n")

    var cs_ext_by_id := {}
    var cs_ext_by_path := {}
    var cs_ext_line_indices := {}
    var used_ext_ids := {}
    var sub_resource_blocks := PackedStringArray()

    var ext_re := RegEx.new()
    ext_re.compile(r'^\[ext_resource\s+(.+)\]$')
    var node_re := RegEx.new()
    node_re.compile(r'^\[node\s+(.+)\]$')
    var section_re := RegEx.new()
    section_re.compile(r'^\[([a-z_]+)(?:\s+.*)?\]$')
    var assign_re := RegEx.new()
    assign_re.compile(r'^([A-Za-z_][A-Za-z0-9_/]*)\s*=\s*(.*)$')
    var ext_ref_re := RegEx.new()
    ext_ref_re.compile(r'^ExtResource\("([^"]+)"\)$')

    var nodes := []
    var current_node: Variant = null
    for idx in range(lines.size()):
        var line := lines[idx]
        var trimmed := line.strip_edges()
        if trimmed.is_empty():
            continue
        var sec_m := section_re.search(trimmed)
        if sec_m:
            current_node = null
            var sec_kind := sec_m.get_string(1)
            if sec_kind == "ext_resource":
                var em := ext_re.search(trimmed)
                var attrs := em.get_string(1) if em else ""
                var rtype := _extract_attr(attrs, "type")
                var rpath := _extract_attr(attrs, "path")
                var rid := _extract_attr(attrs, "id")
                if rtype == "Script" and rpath.ends_with(".cs"):
                    if not scripts_by_path.has(rpath):
                        push_error("Unregistered C# script in scene %s: %s" % [rel_path, rpath])
                        return ERR_INVALID_DATA
                    if rid.is_empty() or cs_ext_by_id.has(rid) or cs_ext_by_path.has(rpath):
                        push_error("Duplicate or invalid C# ext_resource in %s: %s" % [rel_path, trimmed])
                        return ERR_INVALID_DATA
                    var entry: Dictionary = scripts_by_path[rpath]
                    var sub_id := "GodotCSXScript_%d" % int(entry.scriptId)
                    cs_ext_by_id[rid] = { "entry": entry, "sub_id": sub_id, "line_index": idx }
                    cs_ext_by_path[rpath] = rid
                    cs_ext_line_indices[idx] = true
                    used_ext_ids[rid] = 0
                    sub_resource_blocks.append('[sub_resource type="GodotCSXScript" id="%s"]\nscript_path = %s\n' % [sub_id, var_to_str(rpath)])
            elif sec_kind == "node":
                var nm := node_re.search(trimmed)
                var nattrs := nm.get_string(1) if nm else ""
                current_node = {
                    "name": _extract_attr(nattrs, "name"),
                    "type": _extract_attr(nattrs, "type"),
                    "parent": _extract_attr(nattrs, "parent"),
                    "script_ext_id": "",
                    "script_line_index": -1,
                    "assignments": [],
                }
                nodes.append(current_node)
            continue

        if current_node != null:
            var am := assign_re.search(trimmed)
            if am:
                var prop_name := am.get_string(1)
                var prop_expr := am.get_string(2).strip_edges()
                if prop_name == "script":
                    var rm := ext_ref_re.search(prop_expr)
                    if rm and cs_ext_by_id.has(rm.get_string(1)):
                        current_node["script_ext_id"] = rm.get_string(1)
                        current_node["script_line_index"] = idx
                else:
                    current_node["assignments"].append({ "name": prop_name, "expr": prop_expr })

    # Pure engine scene (no C# ext_resource): validate no C# exported properties leaked onto its nodes, pack as-is.
    if cs_ext_by_id.is_empty():
        for node_info in nodes:
            var node_name: String = node_info["name"]
            var node_type: String = node_info["type"]
            for assign in node_info["assignments"]:
                var pname: String = assign["name"]
                if all_exported_fields.has(pname):
                    push_error("Unexpected C# export property '%s' on unscripted scene '%s' node '%s' (%s)" % [pname, rel_path, node_name, node_type])
                    return ERR_INVALID_DATA
        scene_records.append({
            "path": rel_path,
            "converted": false,
            "inputSha256": input_sha,
            "outputSha256": input_sha,
            "scripts": [],
        })
        return packer.add_file("res://" + rel_path, source)

    # C#-scripted scene: validate node base type compatibility & property overrides.
    var line_replacements := {}
    var converted_scripts := PackedStringArray()
    for node_info in nodes:
        var ext_id: String = node_info["script_ext_id"]
        var node_name: String = node_info["name"]
        var node_type: String = node_info["type"]
        if ext_id.is_empty():
            var builtins := _builtin_properties(node_type)
            for assign in node_info["assignments"]:
                var pname: String = assign["name"]
                if all_exported_fields.has(pname) or not builtins.has(pname):
                    push_error("Unexpected property '%s' on unscripted node '%s' (%s) in %s" % [pname, node_name, node_type, rel_path])
                    return ERR_INVALID_DATA
            continue

        used_ext_ids[ext_id] = int(used_ext_ids[ext_id]) + 1
        var binding: Dictionary = cs_ext_by_id[ext_id]
        var entry: Dictionary = binding["entry"]
        var base_type := String(entry.baseType)
        if not _is_node_type_compatible(node_type, base_type):
            push_error("Scene '%s' node '%s' type '%s' is incompatible with script '%s' baseType '%s'" % [rel_path, node_name, node_type, entry.resPath, base_type])
            return ERR_INVALID_DATA

        var declared := {}
        for field in entry.fields:
            declared[String(field.name)] = String(field.kind)
        var builtins := _builtin_properties(node_type)

        for assign in node_info["assignments"]:
            var pname: String = assign["name"]
            var pexpr: String = assign["expr"]
            if declared.has(pname):
                if not _validate_export_value(declared[pname], pexpr):
                    push_error("Wrong C# scene export type in '%s' on node '%s' property '%s' (expected %s, got %s)" % [rel_path, node_name, pname, declared[pname], pexpr])
                    return ERR_INVALID_DATA
            elif all_exported_fields.has(pname):
                push_error("Scene '%s' node '%s' overrides property '%s' belonging to another script (not %s)" % [rel_path, node_name, pname, entry.resPath])
                return ERR_INVALID_DATA
            elif not builtins.has(pname):
                push_error("Unknown property '%s' on node '%s' (%s) in %s" % [pname, node_name, node_type, rel_path])
                return ERR_INVALID_DATA

        line_replacements[int(node_info["script_line_index"])] = 'script = SubResource("%s")' % binding["sub_id"]
        if not converted_scripts.has(String(entry.resPath)):
            converted_scripts.append(String(entry.resPath))

    for rid in used_ext_ids.keys():
        if int(used_ext_ids[rid]) < 1:
            push_error("Unused C# script ext_resource id=" + rid + " in " + rel_path)
            return ERR_INVALID_DATA

    var out_lines := PackedStringArray()
    var inserted_subs := false
    for idx in range(lines.size()):
        if cs_ext_line_indices.has(idx):
            continue
        var line := lines[idx]
        var trimmed := line.strip_edges()
        if not inserted_subs and (trimmed.begins_with("[node ") or trimmed.begins_with("[sub_resource ")):
            for block in sub_resource_blocks:
                out_lines.append(block)
            inserted_subs = true
        if line_replacements.has(idx):
            out_lines.append(line_replacements[idx])
        else:
            out_lines.append(line)
    if not inserted_subs:
        push_error("Scene has no [node] sections in " + rel_path)
        return ERR_INVALID_DATA

    var converted := "\n".join(out_lines)
    var safe_suffix := rel_path.replace("/", "__")
    var target := output + "." + safe_suffix
    var file := FileAccess.open(target, FileAccess.WRITE)
    if file == null:
        return FileAccess.get_open_error()
    file.store_string(converted)
    file.close()
    var output_sha := FileAccess.get_sha256(target)

    print("GODOTCSX_SCENE_CONVERTED=%s input_sha256=%s output_sha256=%s" % [rel_path, input_sha, output_sha])
    if rel_path == "editor_scene.tscn":
        print("GODOTCSX_EDITOR_SCENE_INPUT_SHA256=" + input_sha)
        print("GODOTCSX_EDITOR_SCENE_OUTPUT_SHA256=" + output_sha)

    converted_scripts.sort()
    var script_list := []
    for s in converted_scripts:
        script_list.append(s)
    scene_records.append({
        "path": rel_path,
        "converted": true,
        "artifact": target,
        "inputSha256": input_sha,
        "outputSha256": output_sha,
        "scripts": script_list,
    })
    return packer.add_file("res://" + rel_path, target)

func pack_all_scenes(packer: PCKPacker, project: String, managed: String, output: String, commercial_mode: bool, entry_scene: String) -> Error:
    var metadata_path := managed.path_join("script-exports.json")
    if not FileAccess.file_exists(metadata_path):
        push_error("Missing compiled C# export metadata: " + metadata_path)
        return ERR_FILE_NOT_FOUND
    var metadata = JSON.parse_string(FileAccess.get_file_as_string(metadata_path))
    if not metadata is Dictionary or int(metadata.get("schema", 0)) != 2 or not metadata.get("scripts") is Array or metadata.scripts.is_empty():
        push_error("Invalid schema=2 compiled C# export metadata: " + metadata_path)
        return ERR_INVALID_DATA

    var web_dir := ProjectSettings.globalize_path(get_script().resource_path).get_base_dir()
    var scripts_by_path := {}
    var all_exported_fields := {}
    for entry in metadata.scripts:
        if not entry is Dictionary:
            push_error("Malformed script entry in script-exports.json")
            return ERR_INVALID_DATA
        var res_path := String(entry.get("resPath", ""))
        var rel_path := res_path.trim_prefix("res://")
        var expected_sha := String(entry.get("sourceSha256", ""))
        if res_path.is_empty() or not res_path.begins_with("res://") or expected_sha.is_empty():
            push_error("Incomplete script metadata entry: " + str(entry))
            return ERR_INVALID_DATA
        var csharp := project.path_join(rel_path)
        if project.simplify_path() == web_dir.path_join("project").simplify_path() and not FileAccess.file_exists(csharp):
            csharp = web_dir.path_join(rel_path)
        var compiled := managed.path_join(rel_path)
        if not FileAccess.file_exists(compiled):
            compiled = managed.path_join(rel_path.get_file())
        if not FileAccess.file_exists(csharp) or not FileAccess.file_exists(compiled):
            push_error("Missing C# source or compiled copy for " + res_path)
            return ERR_INVALID_DATA
        if FileAccess.get_sha256(csharp) != expected_sha or FileAccess.get_sha256(compiled) != expected_sha:
            push_error("Mismatched C# source SHA-256 for " + res_path)
            return ERR_INVALID_DATA
        scripts_by_path[res_path] = entry
        for field in entry.get("fields", []):
            all_exported_fields[String(field.name)] = true

    var discovered := _discover_scenes(project)
    if commercial_mode:
        var entry_rel := entry_scene.trim_prefix("res://")
        if not discovered.has("main.tscn") or entry_rel.is_empty() or not discovered.has(entry_rel):
            push_error("Commercial project must contain main.tscn and configured entry_scene: " + entry_scene)
            return ERR_FILE_NOT_FOUND
    else:
        if not discovered.has("main.tscn") or not discovered.has("editor_scene.tscn"):
            push_error("Project must contain main.tscn and editor_scene.tscn")
            return ERR_FILE_NOT_FOUND

    var scene_records := []
    var converted_count := 0
    for rel_path in discovered:
        var err := _pack_single_scene(packer, project, rel_path, output, scripts_by_path, all_exported_fields, scene_records)
        if err != OK:
            return err
        if scene_records[scene_records.size() - 1]["converted"]:
            converted_count += 1

    if converted_count < 1:
        push_error("No C#-scripted scenes were converted in " + project)
        return ERR_INVALID_DATA

    var manifest_file := FileAccess.open(output + ".packed-scenes.json", FileAccess.WRITE)
    if manifest_file == null:
        return FileAccess.get_open_error()
    manifest_file.store_string(JSON.stringify({ "scenes": scene_records }, "  "))
    manifest_file.close()
    return OK

func _pack_dir_recursive(packer: PCKPacker, project: String, rel_root: String, allowed_exts: PackedStringArray) -> Error:
    var abs_root := project.path_join(rel_root)
    if not DirAccess.dir_exists_absolute(abs_root):
        return OK
    var stack := [rel_root]
    while not stack.is_empty():
        var rel_dir: String = stack.pop_back()
        var d := DirAccess.open(project.path_join(rel_dir))
        if not d:
            continue
        var files := d.get_files()
        files.sort()
        for f in files:
            var lower := f.to_lower()
            var ok := false
            for ext in allowed_exts:
                if lower.ends_with(ext):
                    ok = true
                    break
            if ok:
                var rel_file := rel_dir.path_join(f)
                var err := packer.add_file("res://" + rel_file, project.path_join(rel_file))
                if err != OK:
                    return err
        var dirs := d.get_directories()
        dirs.sort()
        for sub in dirs:
            if not sub.begins_with("."):
                stack.append(rel_dir.path_join(sub))
    return OK

func _init():
    var args = OS.get_cmdline_user_args()
    if args.size() < 3 or args.size() > 4:
        push_error("Expected project directory, run-local managed directory, output PCK and optional hot-reload DLL")
        quit(1)
        return
    # The host boots Mono and then instantiates the converted editor scenes.
    # A direct editor scene entry would run before the managed callbacks exist.
    var config := ConfigFile.new()
    if config.load(args[0].path_join("project.godot")) != OK or config.get_value("application", "run/main_scene", "") != "res://main.tscn":
        push_error("Web requires res://main.tscn as its MonoWasmHost entry point")
        quit(3)
        return
    var commercial_mode := bool(config.get_value("godotcsx", "commercial_mode", false))
    var entry_scene := String(config.get_value("godotcsx", "entry_scene", ""))
    var packer = PCKPacker.new()
    if packer.pck_start(args[2]) != OK:
        quit(2)
        return
    for file in ["project.godot", "main.gd"]:
        var source_path = args[0].path_join(file)
        if not FileAccess.file_exists(source_path):
            push_error("Missing Web project file: " + source_path)
            quit(3)
            return
        if packer.add_file("res://" + file, source_path) != OK:
            quit(3)
            return
    if pack_all_scenes(packer, args[0], args[1], args[2], commercial_mode, entry_scene) != OK:
        quit(3)
        return
    if _pack_dir_recursive(packer, args[0], "data", PackedStringArray([".json", ".cfg", ".txt"])) != OK:
        quit(3)
        return
    if commercial_mode:
        if _pack_dir_recursive(packer, args[0], "assets", PackedStringArray([".json", ".cfg", ".txt", ".wav", ".ogg", ".png"])) != OK:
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
