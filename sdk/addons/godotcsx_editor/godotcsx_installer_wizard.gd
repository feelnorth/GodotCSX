@tool
extends Window

const I18n := preload("res://addons/godotcsx_editor/godotcsx_i18n.gd")

const WINDOW_SIZE := Vector2i(760, 540)
const BYTES_PER_MB := 1048576.0
const MANIFEST_RES_PATH := "res://addons/godotcsx_editor/installer_manifest.json"

var _release_tag_edit: LineEdit
var _cache_dir_edit: LineEdit
var _chk_windows: CheckBox
var _chk_android: CheckBox
var _chk_web: CheckBox
var _chk_starter: CheckBox
var _verify_btn: Button
var _install_btn: Button
var _status_label: Label
var _log_view: TextEdit
var _header_label: Label
var _tag_label: Label
var _cache_label: Label
var _platforms_label: Label
var _on_install_completed_cb: Callable = Callable()


func _init() -> void:
	name = "GodotCSXInstallerWizard"
	size = WINDOW_SIZE
	min_size = Vector2i(680, 480)
	unresizable = false
	close_requested.connect(_on_close_requested)
	_build_ui()
	refresh_language()


func set_on_install_completed_callback(cb: Callable) -> void:
	_on_install_completed_cb = cb


func _on_close_requested() -> void:
	visible = false


static func read_default_release_tag() -> String:
	if FileAccess.file_exists(MANIFEST_RES_PATH):
		var f := FileAccess.open(MANIFEST_RES_PATH, FileAccess.READ)
		if f != null:
			var parsed: Variant = JSON.parse_string(f.get_as_text())
			f.close()
			if parsed is Dictionary:
				var tag: String = str((parsed as Dictionary).get("releaseTag", "")).strip_edges()
				if not tag.is_empty():
					return tag
	return "v1.1.0"


static func resolve_cache_dir(release_tag: String, explicit_cache_dir: String = "") -> String:
	var clean_explicit: String = explicit_cache_dir.strip_edges()
	if not clean_explicit.is_empty():
		return clean_explicit
	var env_dir: String = OS.get_environment("GODOTCSX_CACHE_DIR").strip_edges()
	if not env_dir.is_empty():
		return env_dir
	var home: String = OS.get_environment("USERPROFILE").strip_edges()
	if home.is_empty():
		home = OS.get_environment("HOME").strip_edges()
	if home.is_empty():
		return ProjectSettings.globalize_path("user://godotcsx_cache").path_join(release_tag)
	return home.path_join(".godotcsx").path_join("cache").path_join(release_tag)


static func parse_sha256sums(sums_path: String) -> Dictionary:
	if not FileAccess.file_exists(sums_path):
		return {"ok": false, "error": "Missing SHA256SUMS.txt at: " + sums_path, "entries": {}}
	var f := FileAccess.open(sums_path, FileAccess.READ)
	if f == null:
		return {"ok": false, "error": "Failed to open SHA256SUMS.txt at: " + sums_path, "entries": {}}
	var text: String = f.get_as_text()
	f.close()

	var entries: Dictionary = {}
	for raw_line in text.split("\n"):
		var line: String = raw_line.strip_edges()
		if line.is_empty() or line.begins_with("#"):
			continue
		var sep_idx: int = line.find(" ")
		if sep_idx < 64:
			continue
		var hash_hex: String = line.substr(0, sep_idx).strip_edges().to_lower()
		var fname: String = line.substr(sep_idx).strip_edges()
		if fname.begins_with("*"):
			fname = fname.substr(1).strip_edges()
		if hash_hex.length() == 64 and not fname.is_empty():
			entries[fname] = hash_hex

	return {"ok": true, "entries": entries}


static func verify_cache_archives(cache_dir: String, archive_names: PackedStringArray) -> Dictionary:
	var sums_path: String = cache_dir.path_join("SHA256SUMS.txt")
	var parsed: Dictionary = parse_sha256sums(sums_path)
	if not bool(parsed.get("ok", false)):
		return {"ok": false, "error": str(parsed.get("error", "Missing SHA256SUMS.txt")), "verified": []}

	var entries: Dictionary = parsed.get("entries", {})
	var verified: Array = []
	for fname in archive_names:
		if not entries.has(fname):
			return {
				"ok": false,
				"error": "SHA256SUMS.txt is missing required archive entry: " + fname,
				"verified": verified,
			}
		var full_path: String = cache_dir.path_join(fname)
		if not FileAccess.file_exists(full_path):
			return {
				"ok": false,
				"error": "Cached archive not found: " + full_path,
				"verified": verified,
			}
		var actual: String = FileAccess.get_sha256(full_path).strip_edges().to_lower()
		var expected: String = str(entries[fname]).strip_edges().to_lower()
		if actual.is_empty() or actual != expected:
			return {
				"ok": false,
				"error": "SHA-256 mismatch for %s (expected %s, got %s)" % [fname, expected, actual],
				"verified": verified,
			}
		var fsize := FileAccess.open(full_path, FileAccess.READ)
		var sz_bytes: int = fsize.get_length() if fsize != null else 0
		if fsize != null:
			fsize.close()
		verified.append({
			"file": fname,
			"sha256": actual,
			"sizeMB": snappedf(float(sz_bytes) / BYTES_PER_MB, 0.0001),
		})

	return {"ok": true, "verified": verified}


func _build_ui() -> void:
	var margin := MarginContainer.new()
	margin.name = "RootMargin"
	margin.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
	margin.add_theme_constant_override("margin_left", 18)
	margin.add_theme_constant_override("margin_right", 18)
	margin.add_theme_constant_override("margin_top", 14)
	margin.add_theme_constant_override("margin_bottom", 14)
	add_child(margin)

	var vbox := VBoxContainer.new()
	vbox.name = "MainVBox"
	vbox.add_theme_constant_override("separation", 10)
	margin.add_child(vbox)

	_header_label = Label.new()
	_header_label.name = "HeaderLabel"
	_header_label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	vbox.add_child(_header_label)

	var grid := GridContainer.new()
	grid.name = "ConfigGrid"
	grid.columns = 2
	grid.add_theme_constant_override("h_separation", 12)
	grid.add_theme_constant_override("v_separation", 8)
	vbox.add_child(grid)

	_tag_label = Label.new()
	grid.add_child(_tag_label)

	var default_tag: String = read_default_release_tag()
	_release_tag_edit = LineEdit.new()
	_release_tag_edit.name = "ReleaseTagInput"
	_release_tag_edit.text = default_tag
	_release_tag_edit.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	grid.add_child(_release_tag_edit)

	_cache_label = Label.new()
	grid.add_child(_cache_label)

	_cache_dir_edit = LineEdit.new()
	_cache_dir_edit.name = "CacheDirInput"
	_cache_dir_edit.text = resolve_cache_dir(default_tag)
	_cache_dir_edit.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	grid.add_child(_cache_dir_edit)

	_platforms_label = Label.new()
	vbox.add_child(_platforms_label)

	var plat_box := VBoxContainer.new()
	plat_box.name = "PlatformsBox"
	vbox.add_child(plat_box)

	_chk_windows = CheckBox.new()
	_chk_windows.name = "WindowsPlatformCheck"
	_chk_windows.button_pressed = true
	plat_box.add_child(_chk_windows)

	_chk_android = CheckBox.new()
	_chk_android.name = "AndroidPlatformCheck"
	_chk_android.button_pressed = true
	plat_box.add_child(_chk_android)

	_chk_web = CheckBox.new()
	_chk_web.name = "WebPlatformCheck"
	_chk_web.button_pressed = true
	plat_box.add_child(_chk_web)

	_chk_starter = CheckBox.new()
	_chk_starter.name = "WithStarterCheck"
	_chk_starter.button_pressed = false
	plat_box.add_child(_chk_starter)

	var btn_bar := HBoxContainer.new()
	btn_bar.name = "ActionBar"
	btn_bar.add_theme_constant_override("separation", 10)
	vbox.add_child(btn_bar)

	_verify_btn = Button.new()
	_verify_btn.name = "VerifyCacheButton"
	_verify_btn.pressed.connect(_on_verify_pressed)
	btn_bar.add_child(_verify_btn)

	_install_btn = Button.new()
	_install_btn.name = "InstallButton"
	_install_btn.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	_install_btn.pressed.connect(_on_install_pressed)
	btn_bar.add_child(_install_btn)

	_status_label = Label.new()
	_status_label.name = "InstallerStatusLabel"
	vbox.add_child(_status_label)

	_log_view = TextEdit.new()
	_log_view.name = "InstallerLogView"
	_log_view.editable = false
	_log_view.wrap_mode = TextEdit.LINE_WRAPPING_BOUNDARY
	_log_view.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	_log_view.size_flags_vertical = Control.SIZE_EXPAND_FILL
	vbox.add_child(_log_view)


func refresh_language() -> void:
	title = I18n.t(
		"GodotCSX 一键安装与环境向导 (Installer)",
		"GodotCSX One-Click Installer & Setup Wizard"
	)
	_header_label.text = I18n.t(
		"先按 SHA256SUMS.txt 强校验离线发行缓存，再一键解压独立工具链 (libs/godotcsx)、离线 NuGet 包与所选平台运行库。",
		"Verify offline release archives against SHA256SUMS.txt first, then unpack standalone toolchain (libs/godotcsx), offline NuGet package, and selected platform runtimes."
	)
	_tag_label.text = I18n.t("发行版本标签 (Release Tag):", "Release Tag:")
	_cache_label.text = I18n.t("离线发行缓存目录 (Cache Dir):", "Offline Cache Dir:")
	_platforms_label.text = I18n.t("选择要安装的目标平台运行库：", "Select Target Platform Runtimes:")
	_chk_windows.text = I18n.t("Windows x86_64 (宿主必选 · CoreCLR GDExtension)", "Windows x86_64 (Host Required · CoreCLR GDExtension)")
	_chk_android.text = I18n.t("Android (arm64-v8a + x86_64 · 16 KB 页对齐 Mono)", "Android (arm64-v8a + x86_64 · 16 KB Aligned Mono)")
	_chk_web.text = I18n.t("Web H5 & 微信小游戏 (完整 2D+3D 引擎静态 WASM 模板)", "Web H5 & MiniGame (Full 2D+3D Static WASM Template)")
	_chk_starter.text = I18n.t("生成入门 3D 示例脚本与场景 (--with-starter)", "Generate Starter 3D Scene & Scripts (--with-starter)")
	_verify_btn.text = I18n.t("校验缓存 SHA-256 (Verify Cache)", "Verify Cache SHA-256")
	_install_btn.text = I18n.t("一键安装所选平台并初始化项目 (Install & Initialize)", "Install Selected Platforms & Initialize Project")
	_status_label.text = I18n.t("就绪（体积单位 MB · 耗时单位 ms）", "Ready (MB / ms)")


func _append_log(line: String) -> void:
	if _log_view == null:
		return
	if _log_view.text.is_empty():
		_log_view.text = line
	else:
		_log_view.text += "\n" + line
	_log_view.scroll_vertical = _log_view.get_line_count()


func get_log_text() -> String:
	return _log_view.text if _log_view != null else ""


func get_selected_platforms() -> PackedStringArray:
	var list: PackedStringArray = PackedStringArray()
	if _chk_windows != null and _chk_windows.button_pressed:
		list.append("windows")
	if _chk_android != null and _chk_android.button_pressed:
		list.append("android")
	if _chk_web != null and _chk_web.button_pressed:
		list.append("web")
	if list.is_empty():
		list.append("windows")
	return list


func _collect_required_archives(project_dir: String, cache_dir: String, platforms: PackedStringArray) -> PackedStringArray:
	var req: PackedStringArray = PackedStringArray()
	var cli_path: String = project_dir.path_join("libs/godotcsx/tools/godotcsx-cli/godotcsx-cli.cjs")
	if not FileAccess.file_exists(cli_path):
		req.append("godotcsx-toolchain.tar.gz")

	var sums_res: Dictionary = parse_sha256sums(cache_dir.path_join("SHA256SUMS.txt"))
	var sums_entries: Dictionary = sums_res.get("entries", {}) if bool(sums_res.get("ok", false)) else {}
	var wants_all: bool = platforms.has("windows") and platforms.has("android") and platforms.has("web")
	if wants_all and sums_entries.has("godotcsx-runtime-all-platforms.tar.gz") and FileAccess.file_exists(cache_dir.path_join("godotcsx-runtime-all-platforms.tar.gz")):
		req.append("godotcsx-runtime-all-platforms.tar.gz")
	else:
		if platforms.has("windows"):
			req.append("godotcsx-runtime-windows-x86_64.tar.gz")
		if platforms.has("android"):
			req.append("godotcsx-runtime-android.tar.gz")
		if platforms.has("web"):
			req.append("godotcsx-runtime-web-wasm.tar.gz")
	return req


static func _project_has_csproj(project_dir: String) -> bool:
	var da := DirAccess.open(project_dir)
	if da == null:
		return false
	da.list_dir_begin()
	var fname: String = da.get_next()
	while not fname.is_empty():
		if not da.current_is_dir() and fname.to_lower().ends_with(".csproj"):
			da.list_dir_end()
			return true
		fname = da.get_next()
	da.list_dir_end()
	return false


static func _try_parse_json(text: String) -> Variant:
	var parser := JSON.new()
	if parser.parse(text) == OK:
		return parser.data
	var first_brace: int = text.find("{")
	var last_brace: int = text.rfind("}")
	if first_brace >= 0 and last_brace > first_brace:
		if parser.parse(text.substr(first_brace, last_brace - first_brace + 1)) == OK:
			return parser.data
	return {}


func _run_node_cli(cli_path: String, args: PackedStringArray) -> Dictionary:
	var full_args: PackedStringArray = PackedStringArray([cli_path])
	for a in args:
		full_args.append(a)
	var out_arr: Array = []
	var code: int = OS.execute("node", full_args, out_arr, true)
	var out_text: String = "\n".join(out_arr).strip_edges()
	return {
		"ok": code == 0,
		"exitCode": code,
		"output": out_text,
		"json": _try_parse_json(out_text),
	}


func verify_current_cache(options: Dictionary = {}) -> Dictionary:
	var project_dir: String = str(options.get("projectDir", ProjectSettings.globalize_path("res://"))).strip_edges().trim_suffix("/").trim_suffix("\\")
	var tag: String = str(options.get("releaseTag", _release_tag_edit.text if _release_tag_edit != null else read_default_release_tag())).strip_edges()
	var cache_dir: String = resolve_cache_dir(tag, str(options.get("cacheDir", _cache_dir_edit.text if _cache_dir_edit != null else "")))
	var platforms: PackedStringArray = options.get("platforms", get_selected_platforms())
	var required: PackedStringArray = _collect_required_archives(project_dir, cache_dir, platforms)
	var res: Dictionary = verify_cache_archives(cache_dir, required)
	if bool(res.get("ok", false)):
		var msg: String = I18n.t(
			"[SHA-256 校验通过] 共校验 %d 个离线归档 (%s)" % [(res.get("verified", []) as Array).size(), cache_dir],
			"[SHA-256 OK] Verified %d cached archive(s) in %s" % [(res.get("verified", []) as Array).size(), cache_dir]
		)
		_status_label.text = msg
		_append_log(msg)
	else:
		var err_msg: String = "[SHA-256 FAIL] " + str(res.get("error", "verification failed"))
		_status_label.text = err_msg
		_append_log(err_msg)
	return res


func install_from_cache(options: Dictionary = {}) -> Dictionary:
	var t_start: int = Time.get_ticks_msec()
	var project_dir: String = str(options.get("projectDir", ProjectSettings.globalize_path("res://"))).strip_edges().trim_suffix("/").trim_suffix("\\")
	var tag: String = str(options.get("releaseTag", _release_tag_edit.text if _release_tag_edit != null else read_default_release_tag())).strip_edges()
	var explicit_cache: String = str(options.get("cacheDir", _cache_dir_edit.text if _cache_dir_edit != null else "")).strip_edges()
	var cache_dir: String = resolve_cache_dir(tag, explicit_cache)
	var platforms: PackedStringArray = options.get("platforms", get_selected_platforms())
	var with_starter: bool = bool(options.get("withStarter", _chk_starter.button_pressed if _chk_starter != null else false))
	var force_install: bool = bool(options.get("force", false))
	var run_build: bool = bool(options.get("runBuild", true))

	# Step 1: Pure GDScript SHA-256 verification BEFORE touching project files
	var required: PackedStringArray = _collect_required_archives(project_dir, cache_dir, platforms)
	var verify_res: Dictionary = verify_cache_archives(cache_dir, required)
	if not bool(verify_res.get("ok", false)):
		var err_text: String = str(verify_res.get("error", "SHA-256 verification failed"))
		_status_label.text = "[INSTALL BLOCKED] " + err_text
		_append_log("[INSTALL BLOCKED] " + err_text)
		return {
			"ok": false,
			"step": "verify_sha256",
			"error": err_text,
			"elapsedMs": Time.get_ticks_msec() - t_start,
		}

	for item in (verify_res.get("verified", []) as Array):
		if item is Dictionary:
			var d: Dictionary = item as Dictionary
			_append_log("[SHA-256 OK] %s (%.4f MB)" % [str(d.get("file", "")), float(d.get("sizeMB", 0.0))])

	# Step 2: Unpack godotcsx-toolchain.tar.gz into project root via tar (handles spaces in paths cleanly)
	var cli_path: String = project_dir.path_join("libs/godotcsx/tools/godotcsx-cli/godotcsx-cli.cjs")
	if not FileAccess.file_exists(cli_path):
		var tc_tar: String = cache_dir.path_join("godotcsx-toolchain.tar.gz")
		var tar_out: Array = []
		var tar_code: int = OS.execute("tar", PackedStringArray(["-xzf", tc_tar, "-C", project_dir]), tar_out, true)
		if tar_code != 0 or not FileAccess.file_exists(cli_path):
			var tar_err: String = "Failed to extract godotcsx-toolchain.tar.gz (exit=%d): %s" % [tar_code, "\n".join(tar_out)]
			_status_label.text = "[TAR FAIL] " + tar_err
			_append_log(tar_err)
			return {
				"ok": false,
				"step": "extract_toolchain",
				"error": tar_err,
				"elapsedMs": Time.get_ticks_msec() - t_start,
			}
		_append_log(I18n.t("[工具链已解压] libs/godotcsx/ 就绪", "[TOOLCHAIN EXTRACTED] libs/godotcsx/ ready"))

	# Step 3: Initialize standalone .csproj + NuGet.Config + .vscode + export_presets.cfg if no .csproj yet
	var init_res: Dictionary = {"ok": true, "skipped": true}
	if not _project_has_csproj(project_dir):
		var init_args: PackedStringArray = PackedStringArray([
			"init",
			"--project", project_dir,
			"--version", tag,
			"--cache-dir", cache_dir,
			"--platforms", ",".join(platforms),
			"--skip-runtime-install",
		])
		if with_starter:
			init_args.append("--with-starter")
		init_res = _run_node_cli(cli_path, init_args)
		if not bool(init_res.get("ok", false)):
			var i_err: String = "CLI init failed: " + str(init_res.get("output", ""))
			_append_log(i_err)
			return {
				"ok": false,
				"step": "cli_init",
				"error": i_err,
				"elapsedMs": Time.get_ticks_msec() - t_start,
			}
		_append_log(I18n.t("[项目已初始化] 已生成 NuGet.Config、.csproj 与防虚胖导出预设", "[INIT OK] Generated NuGet.Config, .csproj, and bloat-free presets"))

	# Step 4: Install selected platform runtimes from verified cache
	var inst_args: PackedStringArray = PackedStringArray([
		"install-runtime",
		"--project", project_dir,
		"--version", tag,
		"--cache-dir", cache_dir,
		"--platforms", ",".join(platforms),
	])
	if force_install:
		inst_args.append("--force")
	var inst_res: Dictionary = _run_node_cli(cli_path, inst_args)
	if not bool(inst_res.get("ok", false)):
		var r_err: String = "CLI install-runtime failed: " + str(inst_res.get("output", ""))
		_append_log(r_err)
		return {
			"ok": false,
			"step": "install_runtime",
			"error": r_err,
			"elapsedMs": Time.get_ticks_msec() - t_start,
		}
	var inst_json: Dictionary = inst_res.get("json", {}) if inst_res.get("json") is Dictionary else {}
	_append_log(I18n.t(
		"[运行库已安装] 数量=%d | 体积=%.4f MB | skipped=%s" % [int(inst_json.get("installedCount", 0)), float(inst_json.get("totalInstalledMB", 0.0)), str(inst_json.get("skipped", false))],
		"[RUNTIMES INSTALLED] count=%d | %.4f MB | skipped=%s" % [int(inst_json.get("installedCount", 0)), float(inst_json.get("totalInstalledMB", 0.0)), str(inst_json.get("skipped", false))]
	))

	# Step 5: Offline NuGet build + prebuilt Roslyn metadata generation
	var build_res: Dictionary = {"ok": true, "skipped": true}
	if run_build:
		build_res = _run_node_cli(cli_path, PackedStringArray(["build", "--project", project_dir, "--configuration", "Debug"]))
		if not bool(build_res.get("ok", false)):
			var b_err: String = "CLI build failed: " + str(build_res.get("output", ""))
			_append_log(b_err)
			return {
				"ok": false,
				"step": "build",
				"error": b_err,
				"elapsedMs": Time.get_ticks_msec() - t_start,
			}
		var b_json: Dictionary = build_res.get("json", {}) if build_res.get("json") is Dictionary else {}
		_append_log(I18n.t(
			"[离线编译通过] %s.dll (%.4f MB) | 耗时 %.0f ms" % [str(b_json.get("assemblyName", "Game")), float(b_json.get("assemblySizeMB", 0.0)), float(b_json.get("elapsedMs", 0.0))],
			"[OFFLINE BUILD OK] %s.dll (%.4f MB) | %.0f ms" % [str(b_json.get("assemblyName", "Game")), float(b_json.get("assemblySizeMB", 0.0)), float(b_json.get("elapsedMs", 0.0))]
		))

	# Step 6: Run doctor --json verification
	var doc_res: Dictionary = _run_node_cli(cli_path, PackedStringArray(["doctor", "--project", project_dir, "--json"]))
	var doc_json: Dictionary = doc_res.get("json", {}) if doc_res.get("json") is Dictionary else {}
	var core_ready: bool = bool(doc_json.get("coreReady", false))
	var elapsed_ms: int = Time.get_ticks_msec() - t_start
	var summary_line: String = I18n.t(
		"[安装完成] coreReady=%s | 总耗时 %d ms" % [str(core_ready), elapsed_ms],
		"[INSTALL COMPLETE] coreReady=%s | total %d ms" % [str(core_ready), elapsed_ms]
	)
	_status_label.text = summary_line
	_append_log(summary_line)

	if _on_install_completed_cb.is_valid():
		_on_install_completed_cb.call(doc_json)

	return {
		"ok": bool(doc_res.get("ok", false)) and core_ready,
		"step": "done",
		"releaseTag": tag,
		"cacheDir": cache_dir,
		"verifiedArchives": verify_res.get("verified", []),
		"init": init_res.get("json", {}),
		"installRuntime": inst_json,
		"build": build_res.get("json", {}),
		"doctor": doc_json,
		"elapsedMs": elapsed_ms,
	}


func _on_verify_pressed() -> void:
	verify_current_cache()


func _on_install_pressed() -> void:
	install_from_cache()
