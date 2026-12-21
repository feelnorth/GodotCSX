extends SceneTree

func _init():
    var args = OS.get_cmdline_user_args()
    if args.size() != 4:
        push_error("Expected project directory, managed directory, output PCK and hot-reload DLL")
        quit(1)
        return
    var packer = PCKPacker.new()
    if packer.pck_start(args[2]) != OK:
        quit(2)
        return
    for file in ["project.godot", "main.tscn", "main.gd", "scenes/probe.tscn"]:
        var source_path = args[0].path_join(file)
        if not FileAccess.file_exists(source_path):
            continue
        if packer.add_file("res://" + file, source_path) != OK:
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
    if packer.add_file("res://hot-reload/patch.dll", args[3]) != OK:
        quit(5)
        return
    quit(0 if packer.flush() == OK else 6)

