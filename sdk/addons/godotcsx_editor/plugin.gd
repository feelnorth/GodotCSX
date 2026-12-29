@tool
extends EditorPlugin

const I18n := preload("res://addons/godotcsx_editor/godotcsx_i18n.gd")
const StudioPanelScript := preload("res://addons/godotcsx_editor/godotcsx_studio_panel.gd")
const ExportCenterScript := preload("res://addons/godotcsx_editor/godotcsx_export_center.gd")
const ExportPluginScript := preload("res://addons/godotcsx_editor/godotcsx_export_plugin.gd")

var _studio_panel: VBoxContainer
var _export_center_window: Window
var _export_plugin: EditorExportPlugin
var _tool_menu_items: Array[String] = []
var _registered_in_editor: bool = false


func _has_editor_node() -> bool:
	if not Engine.is_editor_hint() or not is_inside_tree():
		return false
	var tree: SceneTree = get_tree()
	if tree == null or tree.root == null:
		return false
	for child in tree.root.get_children():
		if child.get_class() == "EditorNode":
			return true
	return false


func _enter_tree() -> void:
	_studio_panel = StudioPanelScript.new()
	_studio_panel.call("set_cli_runner", Callable(self, "run_godotcsx_cli"))
	_studio_panel.call("set_open_export_center_callback", Callable(self, "open_export_center_window"))

	_registered_in_editor = _has_editor_node()
	if _registered_in_editor:
		add_control_to_bottom_panel(_studio_panel, "GodotCSX Studio")
	else:
		add_child(_studio_panel)

	if Engine.is_editor_hint():
		_export_plugin = ExportPluginScript.new()
		if _export_plugin != null:
			_export_plugin.call("set_cli_runner", Callable(self, "run_godotcsx_cli"))
			if _registered_in_editor:
				add_export_plugin(_export_plugin)

		_tool_menu_items.clear()
		if _registered_in_editor:
			var export_center_label: String = I18n.t(
				"GodotCSX: 打开构建与全平台发布中心...",
				"GodotCSX: Open Build & Multi-Platform Export Center..."
			)
			var build_label: String = I18n.t("GodotCSX: 增量编译 C#", "GodotCSX: Build C#")
			var doctor_label: String = I18n.t("GodotCSX: 环境体检 (Doctor)", "GodotCSX: Environment Doctor")

			add_tool_menu_item(export_center_label, Callable(self, "open_export_center_window"))
			add_tool_menu_item(build_label, Callable(self, "_menu_build_csharp"))
			add_tool_menu_item(doctor_label, Callable(self, "_menu_doctor"))
			_tool_menu_items.append(export_center_label)
			_tool_menu_items.append(build_label)
			_tool_menu_items.append(doctor_label)


func _exit_tree() -> void:
	var was_in_ed: bool = _registered_in_editor
	_registered_in_editor = false
	if Engine.is_editor_hint():
		if _export_plugin != null:
			if was_in_ed:
				remove_export_plugin(_export_plugin)
			_export_plugin = null
		if was_in_ed:
			for label in _tool_menu_items:
				remove_tool_menu_item(label)
		_tool_menu_items.clear()

	if _studio_panel != null:
		if _studio_panel.has_method("stop_watch_process"):
			_studio_panel.call("stop_watch_process")
		if was_in_ed:
			remove_control_from_bottom_panel(_studio_panel)
		elif _studio_panel.get_parent() != null:
			_studio_panel.get_parent().remove_child(_studio_panel)
		_studio_panel.queue_free()
		_studio_panel = null

	if _export_center_window != null and is_instance_valid(_export_center_window):
		if _export_center_window.get_parent() != null:
			_export_center_window.get_parent().remove_child(_export_center_window)
		_export_center_window.queue_free()
	_export_center_window = null


# Godot 4.6 F5 Pre-Run Hook: automatically builds C# before launching a scene.
# Returns true on success; on C# compile failure, surfaces file/line errors in GodotCSX Studio and returns false!
func _build() -> bool:
	var res: Dictionary = run_godotcsx_cli(["build", "--configuration", "Debug"])
	if _studio_panel != null:
		_studio_panel.call("show_build_result", res)
	if bool(res.get("ok", false)):
		return true
	if _studio_panel != null and _has_editor_node():
		make_bottom_panel_item_visible(_studio_panel)
	push_error("GodotCSX C# build failed; F5 launch aborted. See GodotCSX Studio panel for file & line diagnostics.")
	return false


func get_studio_panel() -> VBoxContainer:
	return _studio_panel


func get_export_plugin_instance() -> EditorExportPlugin:
	return _export_plugin


func open_export_center_window() -> Window:
	if _export_center_window == null or not is_instance_valid(_export_center_window):
		_export_center_window = ExportCenterScript.new()
		_export_center_window.call("set_cli_runner", Callable(self, "run_godotcsx_cli"))
		var host_node: Node = null
		if _has_editor_node() and EditorInterface != null and EditorInterface.get_base_control() != null:
			host_node = EditorInterface.get_base_control()
		elif is_inside_tree() and get_tree() != null:
			host_node = get_tree().root
		if host_node != null:
			host_node.add_child(_export_center_window)
	else:
		_export_center_window.call("reload_profiles")

	_export_center_window.size = Vector2i(1060, 700)
	if DisplayServer.get_name() != "headless":
		_export_center_window.popup_centered(Vector2i(1060, 700))
	else:
		_export_center_window.visible = true
	return _export_center_window


func close_export_center_window() -> void:
	if _export_center_window != null and is_instance_valid(_export_center_window):
		_export_center_window.call("save_profiles")
		if _export_center_window.get_parent() != null:
			_export_center_window.get_parent().remove_child(_export_center_window)
		_export_center_window.queue_free()
	_export_center_window = null


static func resolve_cli_script_path() -> String:
	var project_dir: String = ProjectSettings.globalize_path("res://").strip_edges().trim_suffix("/").trim_suffix("\\")
	var hint_res: String = "res://addons/godotcsx_editor/godotcsx_cli_hint.json"
	if FileAccess.file_exists(hint_res):
		var hf := FileAccess.open(hint_res, FileAccess.READ)
		if hf != null:
			var parsed: Variant = JSON.parse_string(hf.get_as_text())
			hf.close()
			if parsed is Dictionary:
				var hinted: String = str((parsed as Dictionary).get("cliPath", "")).strip_edges()
				if not hinted.is_empty() and FileAccess.file_exists(hinted):
					return hinted

	var candidates: PackedStringArray = [
		project_dir.path_join("tools/godotcsx-cli/godotcsx-cli.cjs"),
		project_dir.get_base_dir().path_join("tools/godotcsx-cli/godotcsx-cli.cjs"),
		project_dir.path_join("../tools/godotcsx-cli/godotcsx-cli.cjs").simplify_path(),
		project_dir.path_join("../../tools/godotcsx-cli/godotcsx-cli.cjs").simplify_path(),
	]
	for cand in candidates:
		if FileAccess.file_exists(cand):
			return cand
	return ""


func run_godotcsx_cli(args: Array) -> Dictionary:
	var cli_path: String = resolve_cli_script_path()
	if cli_path.is_empty():
		return {"ok": false, "exitCode": -1, "error": "godotcsx_cli_not_found", "output": "Unable to locate godotcsx-cli.cjs"}

	var project_dir: String = ProjectSettings.globalize_path("res://").strip_edges().trim_suffix("/").trim_suffix("\\")
	if args.size() == 1 and str(args[0]) == "__resolve_watch_cmd":
		return {
			"ok": true,
			"program": "node",
			"args": PackedStringArray([cli_path, "build", "--project", project_dir, "--configuration", "Debug", "--watch"]),
		}

	var full_args: PackedStringArray = PackedStringArray([cli_path])
	var has_project_flag: bool = false
	for a in args:
		var s: String = str(a)
		if s == "--project":
			has_project_flag = true
		full_args.append(s)
	if not has_project_flag:
		full_args.append("--project")
		full_args.append(project_dir)

	var output_arr: Array = []
	var exit_code: int = OS.execute("node", full_args, output_arr, true)
	var out_text: String = "\n".join(output_arr).strip_edges()
	var parsed_json: Variant = _try_parse_json_from_output(out_text)

	return {
		"ok": exit_code == 0,
		"exitCode": exit_code,
		"output": out_text,
		"json": parsed_json if parsed_json != null else {},
	}


static func _try_parse_json_from_output(text: String) -> Variant:
	var parser := JSON.new()
	if parser.parse(text) == OK:
		return parser.data
	var first_brace: int = text.find("{")
	var last_brace: int = text.rfind("}")
	if first_brace >= 0 and last_brace > first_brace:
		var slice: String = text.substr(first_brace, last_brace - first_brace + 1)
		if parser.parse(slice) == OK:
			return parser.data
	return null


func _menu_build_csharp() -> void:
	_build()


func _menu_doctor() -> void:
	if _studio_panel != null and _studio_panel.has_method("_on_doctor_pressed"):
		_studio_panel.call("_on_doctor_pressed")
		if _has_editor_node():
			make_bottom_panel_item_visible(_studio_panel)
