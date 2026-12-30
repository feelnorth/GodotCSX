@tool
extends VBoxContainer

const I18n := preload("res://addons/godotcsx_editor/godotcsx_i18n.gd")

var _cli_runner: Callable = Callable()
var _open_export_center_cb: Callable = Callable()
var _open_installer_cb: Callable = Callable()
var _new_script_btn: Button
var _build_btn: Button
var _watch_btn: Button
var _doctor_btn: Button
var _installer_btn: Button
var _export_center_btn: Button
var _script_name_edit: LineEdit
var _script_base_opt: OptionButton
var _status_label: Label
var _log_view: TextEdit
var _watch_pid: int = -1
var _last_error_text: String = ""


func _init() -> void:
	name = "GodotCSXStudioPanel"
	custom_minimum_size = Vector2(540, 210)
	size_flags_horizontal = Control.SIZE_EXPAND_FILL
	size_flags_vertical = Control.SIZE_EXPAND_FILL
	_build_ui()


func set_cli_runner(cb: Callable) -> void:
	_cli_runner = cb


func set_open_export_center_callback(cb: Callable) -> void:
	_open_export_center_cb = cb


func set_open_installer_callback(cb: Callable) -> void:
	_open_installer_cb = cb


func _build_ui() -> void:
	var top_bar := HBoxContainer.new()
	top_bar.name = "Toolbar"
	add_child(top_bar)

	_script_name_edit = LineEdit.new()
	_script_name_edit.name = "NewScriptNameInput"
	_script_name_edit.placeholder_text = I18n.t("脚本类名 (如 PlayerController)", "Script Class (e.g. PlayerController)")
	_script_name_edit.custom_minimum_size = Vector2(180, 0)
	top_bar.add_child(_script_name_edit)

	_script_base_opt = OptionButton.new()
	_script_base_opt.name = "NewScriptBaseSelect"
	for b in ["Node3D", "CharacterBody3D", "Node2D", "Control", "Node", "RigidBody3D", "Area3D"]:
		_script_base_opt.add_item(b)
	top_bar.add_child(_script_base_opt)

	_new_script_btn = Button.new()
	_new_script_btn.name = "NewScriptButton"
	_new_script_btn.text = I18n.t("新建 C# 脚本", "New C# Script")
	_new_script_btn.pressed.connect(_on_new_script_pressed)
	top_bar.add_child(_new_script_btn)

	_build_btn = Button.new()
	_build_btn.name = "BuildButton"
	_build_btn.text = I18n.t("编译 C#", "Build C#")
	_build_btn.pressed.connect(_on_build_pressed)
	top_bar.add_child(_build_btn)

	_watch_btn = Button.new()
	_watch_btn.name = "WatchHmrButton"
	_watch_btn.toggle_mode = true
	_watch_btn.text = I18n.t("Watch 热重载 (HMR)", "Watch HMR")
	_watch_btn.toggled.connect(_on_watch_toggled)
	top_bar.add_child(_watch_btn)

	_doctor_btn = Button.new()
	_doctor_btn.name = "DoctorButton"
	_doctor_btn.text = I18n.t("环境体检 (Doctor)", "Doctor")
	_doctor_btn.pressed.connect(_on_doctor_pressed)
	top_bar.add_child(_doctor_btn)

	_installer_btn = Button.new()
	_installer_btn.name = "InstallerButton"
	_installer_btn.text = I18n.t("安装向导 (Installer)", "Installer")
	_installer_btn.pressed.connect(_on_open_installer_pressed)
	top_bar.add_child(_installer_btn)

	var spacer := Control.new()
	spacer.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	top_bar.add_child(spacer)

	_export_center_btn = Button.new()
	_export_center_btn.name = "OpenExportCenterButton"
	_export_center_btn.text = I18n.t("↗ 打开构建与全平台发布中心", "↗ Open Build & Export Center")
	_export_center_btn.pressed.connect(_on_open_export_center_pressed)
	top_bar.add_child(_export_center_btn)

	_status_label = Label.new()
	_status_label.name = "StatusLabel"
	_status_label.text = I18n.t("GodotCSX Studio 就绪（全量 .NET 10 C# · 体积单位 MB · 耗时单位 ms）", "GodotCSX Studio Ready (.NET 10 C# · MB / ms)")
	add_child(_status_label)

	_log_view = TextEdit.new()
	_log_view.name = "BuildLogView"
	_log_view.editable = false
	_log_view.wrap_mode = TextEdit.LINE_WRAPPING_BOUNDARY
	_log_view.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	_log_view.size_flags_vertical = Control.SIZE_EXPAND_FILL
	add_child(_log_view)


func append_log(message: String) -> void:
	if _log_view == null:
		return
	if _log_view.text.is_empty():
		_log_view.text = message
	else:
		_log_view.text += "\n" + message
	_log_view.scroll_vertical = _log_view.get_line_count()


func get_log_text() -> String:
	return _log_view.text if _log_view != null else ""


func get_last_error_text() -> String:
	return _last_error_text


func set_status(text: String) -> void:
	if _status_label != null:
		_status_label.text = text


func show_build_result(res: Dictionary) -> void:
	var ok: bool = bool(res.get("ok", false))
	var data: Variant = res.get("json", {})
	if ok and data is Dictionary:
		var d: Dictionary = data as Dictionary
		var asm_mb: float = float(d.get("assemblySizeMB", 0.0))
		var ms: float = float(d.get("elapsedMs", 0.0))
		var scripts: int = int(d.get("scriptCount", 0))
		var line: String = I18n.t(
			"[编译成功] %s.dll (%.4f MB) | 脚本数=%d | 耗时 %.0f ms" % [str(d.get("assemblyName", "Game")), asm_mb, scripts, ms],
			"[BUILD OK] %s.dll (%.4f MB) | scripts=%d | %.0f ms" % [str(d.get("assemblyName", "Game")), asm_mb, scripts, ms]
		)
		_last_error_text = ""
		set_status(line)
		append_log(line)
		return

	var err_lines: PackedStringArray = PackedStringArray()
	if data is Dictionary:
		var d_err: Dictionary = data as Dictionary
		var errs: Variant = d_err.get("errors", [])
		if errs is Array and not (errs as Array).is_empty():
			for item in (errs as Array):
				if item is Dictionary:
					var ed: Dictionary = item as Dictionary
					err_lines.append("%s(%d,%d): error %s: %s" % [
						str(ed.get("file", "")),
						int(ed.get("line", 0)),
						int(ed.get("column", 0)),
						str(ed.get("code", "")),
						str(ed.get("message", "")),
					])
	if err_lines.is_empty():
		var raw: String = str(res.get("output", res.get("error", "C# build failed")))
		err_lines.append(raw)
	_last_error_text = "\n".join(err_lines)
	var header: String = I18n.t("[编译失败] 请修复以下 C# 编译错误后再运行 (F5 已阻断):", "[BUILD FAILED] Fix C# errors before launching (F5 blocked):")
	set_status(header)
	append_log(header + "\n" + _last_error_text)


func stop_watch_process() -> void:
	if _watch_pid > 0:
		OS.kill(_watch_pid)
		_watch_pid = -1
		append_log(I18n.t("[HMR Watch] 已停止监听进程。", "[HMR Watch] Watcher stopped."))


func is_watch_running() -> bool:
	return _watch_pid > 0 and OS.is_process_running(_watch_pid)


func _on_new_script_pressed() -> void:
	if not _cli_runner.is_valid():
		return
	var cls_name: String = _script_name_edit.text.strip_edges()
	if cls_name.is_empty():
		cls_name = "NewGodotScript"
	var base_cls: String = _script_base_opt.get_item_text(_script_base_opt.selected)
	var res: Dictionary = _cli_runner.call(["new-script", "--name", cls_name, "--base", base_cls])
	if bool(res.get("ok", false)):
		append_log(I18n.t("[新建脚本] 已生成 scripts/%s.cs (: %s)" % [cls_name, base_cls], "[NEW SCRIPT] Created scripts/%s.cs (: %s)" % [cls_name, base_cls]))
	else:
		append_log("[NEW SCRIPT FAIL] " + str(res.get("output", res.get("error", ""))))


func _on_build_pressed() -> void:
	if not _cli_runner.is_valid():
		return
	var res: Dictionary = _cli_runner.call(["build", "--configuration", "Debug"])
	show_build_result(res)


func _on_doctor_pressed() -> void:
	if not _cli_runner.is_valid():
		return
	var res: Dictionary = _cli_runner.call(["doctor", "--json"])
	if bool(res.get("ok", false)) and res.get("json") is Dictionary:
		var d: Dictionary = res["json"] as Dictionary
		var ms: float = float(d.get("elapsedMs", 0.0))
		append_log(I18n.t(
			"[Doctor 体检] 状态=%s | 耗时 %.0f ms\n%s" % [str(d.get("status", "")), ms, JSON.stringify(d.get("checks", {}), "  ")],
			"[DOCTOR] status=%s | %.0f ms\n%s" % [str(d.get("status", "")), ms, JSON.stringify(d.get("checks", {}), "  ")]
		))
	else:
		append_log("[DOCTOR FAIL] " + str(res.get("output", res.get("error", ""))))


func _on_watch_toggled(enabled: bool) -> void:
	if not enabled:
		stop_watch_process()
		return
	if not _cli_runner.is_valid():
		_watch_btn.button_pressed = false
		return
	var cli_info: Dictionary = _cli_runner.call(["__resolve_watch_cmd"])
	if not bool(cli_info.get("ok", false)):
		append_log("[HMR Watch FAIL] " + str(cli_info.get("error", "cli_not_found")))
		_watch_btn.button_pressed = false
		return
	var prog: String = str(cli_info.get("program", "node"))
	var args: PackedStringArray = cli_info.get("args", PackedStringArray())
	_watch_pid = OS.create_process(prog, args)
	if _watch_pid > 0:
		append_log(I18n.t("[HMR Watch] 已启动增量监听守护进程 (PID=%d)" % _watch_pid, "[HMR Watch] Watcher started (PID=%d)" % _watch_pid))
	else:
		append_log("[HMR Watch FAIL] Could not spawn watcher process.")
		_watch_btn.button_pressed = false


func _on_open_export_center_pressed() -> void:
	if _open_export_center_cb.is_valid():
		_open_export_center_cb.call()


func _on_open_installer_pressed() -> void:
	if _open_installer_cb.is_valid():
		_open_installer_cb.call()
