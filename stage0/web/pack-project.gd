extends SceneTree

func _extract_attr(header: String, attr_name: String) -> String:
    var re := RegEx.new()
    re.compile(attr_name + '="([^"]*)"')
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
            return typeof(value) == TYPE_FLOAT or typeof(value) == TYPE_INT
        "string":
            return typeof(value) == TYPE_STRING
        _:
            return false

func pack_editor_scene(packer: PCKPacker, project: String, managed: String, output: String) -> Error:
    var source := project.path_join("editor_scene.tscn")
    if not FileAccess.file_exists(source):
        push_error("Missing editor scene: " + source)
        return ERR_FILE_NOT_FOUND
    var text := FileAccess.get_file_as_string(source).replace("\r\n", "\n")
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
        var compiled := managed.path_join(rel_path.get_file())
        if not FileAccess.file_exists(csharp) or not FileAccess.file_exists(compiled):
            push_error("Missing C# source or compiled copy for " + res_path)
            return ERR_INVALID_DATA
        if FileAccess.get_sha256(csharp) != expected_sha or FileAccess.get_sha256(compiled) != expected_sha:
            push_error("Mismatched C# source SHA-256 for " + res_path)
            return ERR_INVALID_DATA
        scripts_by_path[res_path] = entry
        for field in entry.get("fields", []):
            all_exported_fields[String(field.name)] = true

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

    # Pass 1: parse all [ext_resource] headers and group [node] blocks.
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
                        push_error("Unregistered C# script in scene: " + rpath)
                        return ERR_INVALID_DATA
                    if rid.is_empty() or cs_ext_by_id.has(rid) or cs_ext_by_path.has(rpath):
                        push_error("Duplicate or invalid C# ext_resource: " + trimmed)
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

    if cs_ext_by_id.is_empty():
        push_error("No C# script ext_resource found in " + source)
        return ERR_INVALID_DATA

    # Pass 2: validate every node's script base type compatibility and property overrides.
    var line_replacements := {}
    for node_info in nodes:
        var ext_id: String = node_info["script_ext_id"]
        var node_name: String = node_info["name"]
        var node_type: String = node_info["type"]
        if ext_id.is_empty():
            # Unscripted node must not carry C# exported fields.
            var builtins := _builtin_properties(node_type)
            for assign in node_info["assignments"]:
                var pname: String = assign["name"]
                if all_exported_fields.has(pname) or not builtins.has(pname):
                    push_error("Unexpected property '%s' on unscripted node '%s' (%s)" % [pname, node_name, node_type])
                    return ERR_INVALID_DATA
            continue

        used_ext_ids[ext_id] = int(used_ext_ids[ext_id]) + 1
        var binding: Dictionary = cs_ext_by_id[ext_id]
        var entry: Dictionary = binding["entry"]
        var base_type := String(entry.baseType)
        if not _is_node_type_compatible(node_type, base_type):
            push_error("Node '%s' type '%s' is incompatible with script '%s' baseType '%s'" % [node_name, node_type, entry.resPath, base_type])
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
                    push_error("Wrong C# scene export type on node '%s' property '%s' (expected %s, got %s)" % [node_name, pname, declared[pname], pexpr])
                    return ERR_INVALID_DATA
            elif all_exported_fields.has(pname):
                push_error("Node '%s' overrides property '%s' belonging to another script (not %s)" % [node_name, pname, entry.resPath])
                return ERR_INVALID_DATA
            elif not builtins.has(pname):
                push_error("Unknown property '%s' on node '%s' (%s)" % [pname, node_name, node_type])
                return ERR_INVALID_DATA

        line_replacements[int(node_info["script_line_index"])] = 'script = SubResource("%s")' % binding["sub_id"]

    for rid in used_ext_ids.keys():
        if int(used_ext_ids[rid]) < 1:
            push_error("Unused C# script ext_resource id=" + rid + " in " + source)
            return ERR_INVALID_DATA

    # Pass 3: reconstruct converted .tscn replacing C# ext_resources with GodotCSXScript sub_resources.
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
        push_error("Scene has no [node] sections in " + source)
        return ERR_INVALID_DATA

    var converted := "\n".join(out_lines)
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
