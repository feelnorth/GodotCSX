@tool
extends Window

const I18n := preload("res://addons/godotcsx_editor/godotcsx_i18n.gd")

const PROFILES_RES_PATH: String = "res://.godotcsx/export-profiles.json"
const DEFAULT_WINDOW_SIZE: Vector2i = Vector2i(1060, 700)

const PLATFORM_IDS: PackedStringArray = [
	"windows",
	"linux",
	"android",
	"apple",
	"harmonyos",
	"web_h5",
	"wechat",
	"hotupdate",
]

const MINIGAME_13_PLATFORMS: PackedStringArray = [
	"wechat",
	"douyin",
	"kuaishou",
	"bilibili",
	"qq",
	"alipay",
	"taobao",
	"meituan",
	"oppo",
	"vivo",
	"xiaomi",
	"huawei",
	"honor",
]

var _cli_runner: Callable = Callable()
var _profiles: Dictionary = {}
var _active_platform: String = "windows"
var _search_edit: LineEdit
var _platform_tree: Tree
var _tree_items: Dictionary = {}
var _platform_title_label: Label
var _form_container: VBoxContainer
var _form_controls: Dictionary = {}
var _log_view: TextEdit
var _audit_btn: Button
var _devtools_btn: Button
var _open_out_btn: Button
var _save_btn: Button
var _export_btn: Button


func _init() -> void:
	name = "GodotCSXExportCenterWindow"
	title = I18n.t("GodotCSX 构建与全平台发布中心", "GodotCSX Build & Multi-Platform Export Center")
	size = DEFAULT_WINDOW_SIZE
	min_size = Vector2i(820, 520)
	unresizable = false
	wrap_controls = false
	close_requested.connect(_on_close_requested)
	_profiles = _default_profiles()
	_build_ui()
	reload_profiles()


func set_cli_runner(cb: Callable) -> void:
	_cli_runner = cb


func _default_profiles() -> Dictionary:
	return {
		"schemaVersion": 1,
		"unitStandard": "MB (1 MB = 1,048,576 bytes), ms",
		"windows": {
			"outDir": "build/windows",
			"exeName": "Game",
			"configuration": "Release",
			"writeReport": true,
		},
		"linux": {
			"outDir": "build/linux",
			"exeName": "Game",
			"arch": "x86_64",
			"bundleDotnet": true,
			"tarGz": true,
			"writeReport": true,
		},
		"android": {
			"outApk": "build/android/Game-release.apk",
			"archs": "arm64",
			"packageName": "com.godotcsx.game",
			"reversePort": "18080",
			"writeReport": true,
		},
		"apple": {
			"target": "macos",
			"outDir": "build/apple",
			"appName": "Game",
			"bundleId": "com.godotcsx.game",
		},
		"harmonyos": {
			"outDir": "build/harmonyos-next",
			"bundleName": "com.godotcsx.game",
			"orientation": "landscape",
		},
		"web_h5": {
			"outDir": "build/web-h5",
			"channel": "standard",
			"compression": "br-gz",
			"maxDpr": "2",
			"scaleMode": "responsive",
			"zip": true,
		},
		"wechat": {
			"targetPlatform": "wechat",
			"outDir": "build/wechat-minigame",
			"orientation": "landscape",
			"appId": "touristappid",
			"packageName": "com.godotcsx.quickgame.demo",
			"remoteUrl": "",
		},
		"hotupdate": {
			"outDir": "build/hotupdate",
			"version": "1.1.0",
			"versionCode": "10100",
			"target": "all",
			"patchAssets": "",
		},
	}


func _platform_display_name(platform_id: String) -> String:
	match platform_id:
		"windows":
			return I18n.t("PC 桌面端 [Windows x64]", "Desktop [Windows x64]")
		"linux":
			return I18n.t("Linux / Steam Deck [x86_64 / arm64]", "Linux / Steam Deck [x86_64 / arm64]")
		"android":
			return I18n.t("原生移动端 [Android APK + ADB]", "Mobile [Android APK + ADB]")
		"apple":
			return I18n.t("Apple 生态 [macOS .app / iOS 合规热更]", "Apple [macOS .app / iOS Interp HotUpdate]")
		"harmonyos":
			return I18n.t("鸿蒙原生 [HarmonyOS NEXT Stage]", "HarmonyOS NEXT [Stage / Jitless Mono]")
		"web_h5":
			return I18n.t("WebGL2 / 出海 H5 [5 渠道]", "WebGL2 / Overseas H5 [5 Channels]")
		"wechat":
			return I18n.t("国内小游戏 / 快游戏 [13 平台 · 微信 / 抖音 / .rpk]", "Domestic MiniGames / QuickGames [13 Platforms]")
		"hotupdate":
			return I18n.t("C# 热更新 [HotUpdate]", "C# HotUpdate [Dual-Slot]")
		_:
			return platform_id


func _build_ui() -> void:
	var root := VBoxContainer.new()
	root.name = "RootContainer"
	root.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
	add_child(root)

	# Top Quick Action Bar
	var quick_bar := HBoxContainer.new()
	quick_bar.name = "QuickActionBar"
	root.add_child(quick_bar)

	_audit_btn = Button.new()
	_audit_btn.name = "AuditMiniGameButton"
	_audit_btn.text = I18n.t("包体与贴图体检", "Package & Texture Audit")
	_audit_btn.pressed.connect(_on_audit_pressed)
	quick_bar.add_child(_audit_btn)

	_devtools_btn = Button.new()
	_devtools_btn.name = "OpenDevToolsButton"
	_devtools_btn.text = I18n.t("微信开发者工具预览", "WeChat DevTools Preview")
	_devtools_btn.pressed.connect(_on_devtools_pressed)
	quick_bar.add_child(_devtools_btn)

	_open_out_btn = Button.new()
	_open_out_btn.name = "OpenOutputDirButton"
	_open_out_btn.text = I18n.t("打开输出目录", "Open Output Dir")
	_open_out_btn.pressed.connect(_on_open_output_pressed)
	quick_bar.add_child(_open_out_btn)

	var spacer := Control.new()
	spacer.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	quick_bar.add_child(spacer)

	_save_btn = Button.new()
	_save_btn.name = "SaveProfileButton"
	_save_btn.text = I18n.t("保存配置", "Save Profiles")
	_save_btn.pressed.connect(save_profiles)
	quick_bar.add_child(_save_btn)

	# Main Split: Left Navigation Tree + Right Form & Log
	var split := HSplitContainer.new()
	split.name = "MainSplit"
	split.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	split.size_flags_vertical = Control.SIZE_EXPAND_FILL
	split.split_offset = 280
	root.add_child(split)

	var left_pane := VBoxContainer.new()
	left_pane.name = "LeftNavPane"
	left_pane.custom_minimum_size = Vector2(260, 0)
	split.add_child(left_pane)

	_search_edit = LineEdit.new()
	_search_edit.name = "PlatformSearchInput"
	_search_edit.placeholder_text = I18n.t("搜索目标平台...", "Search platforms...")
	_search_edit.text_changed.connect(_on_search_changed)
	left_pane.add_child(_search_edit)

	_platform_tree = Tree.new()
	_platform_tree.name = "PlatformTree"
	_platform_tree.hide_root = true
	_platform_tree.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	_platform_tree.size_flags_vertical = Control.SIZE_EXPAND_FILL
	_platform_tree.item_selected.connect(_on_tree_item_selected)
	left_pane.add_child(_platform_tree)

	var right_pane := VBoxContainer.new()
	right_pane.name = "RightConfigPane"
	right_pane.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	right_pane.size_flags_vertical = Control.SIZE_EXPAND_FILL
	split.add_child(right_pane)

	_platform_title_label = Label.new()
	_platform_title_label.name = "PlatformTitleLabel"
	right_pane.add_child(_platform_title_label)

	var form_scroll := ScrollContainer.new()
	form_scroll.name = "FormScroll"
	form_scroll.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	form_scroll.size_flags_vertical = Control.SIZE_EXPAND_FILL
	form_scroll.custom_minimum_size = Vector2(0, 280)
	right_pane.add_child(form_scroll)

	_form_container = VBoxContainer.new()
	_form_container.name = "FormContainer"
	_form_container.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	form_scroll.add_child(_form_container)

	_export_btn = Button.new()
	_export_btn.name = "ExecuteExportButton"
	_export_btn.text = I18n.t("执行构建与发布", "Build & Export")
	_export_btn.pressed.connect(_on_export_pressed)
	right_pane.add_child(_export_btn)

	_log_view = TextEdit.new()
	_log_view.name = "ExportLogView"
	_log_view.editable = false
	_log_view.custom_minimum_size = Vector2(0, 180)
	_log_view.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	right_pane.add_child(_log_view)

	_rebuild_platform_tree("")


func _rebuild_platform_tree(filter_text: String) -> void:
	if _platform_tree == null:
		return
	_platform_tree.clear()
	_tree_items.clear()
	var root_item := _platform_tree.create_item()
	var q: String = filter_text.strip_edges().to_lower()

	var categories := [
		{
			"label": I18n.t("桌面端", "Desktop"),
			"ids": ["windows", "linux"],
		},
		{
			"label": I18n.t("原生移动端与鸿蒙", "Native Mobile & HarmonyOS"),
			"ids": ["android", "apple", "harmonyos"],
		},
		{
			"label": I18n.t("Web 与小游戏", "Web & MiniGames"),
			"ids": ["web_h5", "wechat"],
		},
		{
			"label": I18n.t("线上热更新", "Live HotUpdate"),
			"ids": ["hotupdate"],
		},
	]

	for cat in categories:
		var matched: Array[String] = []
		for pid in cat["ids"]:
			var disp: String = _platform_display_name(String(pid))
			if q.is_empty() or disp.to_lower().find(q) >= 0 or String(pid).find(q) >= 0:
				matched.append(String(pid))
		if matched.is_empty():
			continue
		var cat_item := _platform_tree.create_item(root_item)
		cat_item.set_text(0, String(cat["label"]))
		cat_item.set_selectable(0, false)
		for pid in matched:
			var item := _platform_tree.create_item(cat_item)
			item.set_text(0, _platform_display_name(pid))
			item.set_metadata(0, pid)
			_tree_items[pid] = item
			if pid == _active_platform:
				item.select(0)


func get_visible_platform_ids() -> PackedStringArray:
	var out: PackedStringArray = PackedStringArray()
	for k in _tree_items.keys():
		out.append(String(k))
	return out


func set_search_filter(query: String) -> void:
	if _search_edit != null:
		_search_edit.text = query
	_rebuild_platform_tree(query)


func select_platform(platform_id: String) -> bool:
	if not PLATFORM_IDS.has(platform_id):
		return false
	_capture_form_into_profiles()
	_active_platform = platform_id
	if _tree_items.has(platform_id):
		var item: TreeItem = _tree_items[platform_id]
		if item != null:
			item.select(0)
	_render_active_form()
	return true


func get_active_platform() -> String:
	return _active_platform


func set_profile_field(platform_id: String, field_name: String, value: Variant) -> void:
	if not _profiles.has(platform_id) or not (_profiles[platform_id] is Dictionary):
		_profiles[platform_id] = {}
	(_profiles[platform_id] as Dictionary)[field_name] = value
	if platform_id == _active_platform:
		_render_active_form()


func get_profile_field(platform_id: String, field_name: String) -> Variant:
	if _active_platform == platform_id:
		_capture_form_into_profiles()
	if _profiles.has(platform_id) and _profiles[platform_id] is Dictionary:
		return (_profiles[platform_id] as Dictionary).get(field_name, null)
	return null


func _add_text_field(key: String, label_text: String, current_val: String) -> void:
	var row := HBoxContainer.new()
	var lbl := Label.new()
	lbl.text = label_text
	lbl.custom_minimum_size = Vector2(210, 0)
	row.add_child(lbl)

	var edit := LineEdit.new()
	edit.name = "Field_" + key
	edit.text = current_val
	edit.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	edit.text_changed.connect(func(_t: String) -> void: _capture_form_into_profiles())
	row.add_child(edit)
	_form_container.add_child(row)
	_form_controls[key] = edit


func _add_option_field(key: String, label_text: String, options: PackedStringArray, current_val: String) -> void:
	var row := HBoxContainer.new()
	var lbl := Label.new()
	lbl.text = label_text
	lbl.custom_minimum_size = Vector2(210, 0)
	row.add_child(lbl)

	var opt := OptionButton.new()
	opt.name = "Field_" + key
	opt.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	var sel_idx: int = 0
	for i in range(options.size()):
		opt.add_item(options[i])
		if options[i] == current_val:
			sel_idx = i
	opt.select(sel_idx)
	opt.item_selected.connect(func(_i: int) -> void: _capture_form_into_profiles())
	row.add_child(opt)
	_form_container.add_child(row)
	_form_controls[key] = opt


func _add_bool_field(key: String, label_text: String, current_val: bool) -> void:
	var cb := CheckBox.new()
	cb.name = "Field_" + key
	cb.text = label_text
	cb.button_pressed = current_val
	cb.toggled.connect(func(_b: bool) -> void: _capture_form_into_profiles())
	_form_container.add_child(cb)
	_form_controls[key] = cb


static func get_minigame_quota_hint(target_platform: String) -> String:
	var pid: String = target_platform.strip_edges().to_lower()
	var is_30mb: bool = pid in ["wechat", "douyin", "kuaishou", "bilibili", "qq"]
	var is_rpk: bool = pid in ["oppo", "vivo", "xiaomi", "huawei", "honor"]
	var total_mb: String = "30.0000 MB" if is_30mb else "20.0000 MB"
	var sub_mb: String = "20.0000 MB" if is_30mb else "16.0000 MB"
	var kind: String = "QuickGame .rpk" if is_rpk else "MiniGame"
	return "Platform=%s (%s) | Main <= 4.0000 MB | Subpackage <= %s | Total <= %s" % [pid, kind, sub_mb, total_mb]


func get_supported_minigame_platforms() -> PackedStringArray:
	return MINIGAME_13_PLATFORMS


func _render_active_form() -> void:
	if _form_container == null:
		return
	for child in _form_container.get_children():
		_form_container.remove_child(child)
		child.queue_free()
	_form_controls.clear()

	_platform_title_label.text = _platform_display_name(_active_platform)
	var p: Dictionary = _profiles.get(_active_platform, {}) as Dictionary

	match _active_platform:
		"windows":
			_add_text_field("outDir", I18n.t("输出目录 (--out)", "Output Directory (--out)"), str(p.get("outDir", "build/windows")))
			_add_text_field("exeName", I18n.t("可执行文件名 (--name)", "Executable Name (--name)"), str(p.get("exeName", "Game")))
			_add_option_field("configuration", I18n.t("编译配置", "Configuration"), PackedStringArray(["Release", "Debug"]), str(p.get("configuration", "Release")))
			_add_bool_field("writeReport", I18n.t("写入 MB 分布报告 (distribution.json)", "Write MB report (distribution.json)"), bool(p.get("writeReport", true)))
		"linux":
			_add_text_field("outDir", I18n.t("输出目录 (--out)", "Output Directory (--out)"), str(p.get("outDir", "build/linux")))
			_add_text_field("exeName", I18n.t("可执行文件名 (--name)", "Executable Name (--name)"), str(p.get("exeName", "Game")))
			_add_option_field("arch", I18n.t("目标架构 (--arch)", "Architecture (--arch)"), PackedStringArray(["x86_64", "arm64"]), str(p.get("arch", "x86_64")))
			_add_bool_field("bundleDotnet", I18n.t("内置自包含 .NET 10 Linux 运行时 (--bundle-dotnet)", "Bundle self-contained Linux .NET 10 (--bundle-dotnet)"), bool(p.get("bundleDotnet", true)))
			_add_bool_field("tarGz", I18n.t("打包发行归档 .tar.gz (--tar-gz)", "Create release .tar.gz (--tar-gz)"), bool(p.get("tarGz", true)))
			_add_bool_field("writeReport", I18n.t("写入 MB 报告 (distribution.json)", "Write MB report (distribution.json)"), bool(p.get("writeReport", true)))
		"android":
			_add_text_field("outApk", I18n.t("输出 APK 路径 (--out)", "Output APK Path (--out)"), str(p.get("outApk", "build/android/Game-release.apk")))
			_add_option_field("archs", I18n.t("目标架构 (--archs)", "Architectures (--archs)"), PackedStringArray(["arm64", "arm64,x86_64"]), str(p.get("archs", "arm64")))
			_add_text_field("packageName", I18n.t("包名 (--package-name)", "Package Name (--package-name)"), str(p.get("packageName", "com.godotcsx.game")))
			_add_text_field("reversePort", I18n.t("ADB 反向代理端口 (--reverse-port)", "ADB Reverse Port (--reverse-port)"), str(p.get("reversePort", "18080")))
			_add_bool_field("writeReport", I18n.t("写入 MB 体检报告", "Write MB report"), bool(p.get("writeReport", true)))
			var adb_btn := Button.new()
			adb_btn.name = "AndroidAdbRunButton"
			adb_btn.text = I18n.t("通过 ADB 安装并真机运行 (android-run)", "Install & Run via ADB (android-run)")
			adb_btn.pressed.connect(_on_android_run_pressed)
			_form_container.add_child(adb_btn)
		"apple":
			_add_option_field("target", I18n.t("Apple 目标平台", "Apple Target"), PackedStringArray(["macos", "ios"]), str(p.get("target", "macos")))
			_add_text_field("outDir", I18n.t("输出目录 (--out)", "Output Directory (--out)"), str(p.get("outDir", "build/apple")))
			_add_text_field("appName", I18n.t("应用名称 (--name)", "App Name (--name)"), str(p.get("appName", "Game")))
			_add_text_field("bundleId", I18n.t("Bundle ID (--bundle-id)", "Bundle ID (--bundle-id)"), str(p.get("bundleId", "com.godotcsx.game")))
		"harmonyos":
			_add_text_field("outDir", I18n.t("输出目录 (--out)", "Output Directory (--out)"), str(p.get("outDir", "build/harmonyos-next")))
			_add_text_field("bundleName", I18n.t("三段式包名 (--bundle-name)", "3-Segment Bundle Name (--bundle-name)"), str(p.get("bundleName", "com.godotcsx.game")))
			_add_option_field("orientation", I18n.t("屏幕方向 (--orientation)", "Orientation (--orientation)"), PackedStringArray(["landscape", "portrait"]), str(p.get("orientation", "landscape")))
		"web_h5":
			_add_text_field("outDir", I18n.t("输出目录 (--out)", "Output Directory (--out)"), str(p.get("outDir", "build/web-h5")))
			_add_option_field("channel", I18n.t("分发渠道 (--channel)", "Channel (--channel)"), PackedStringArray(["standard", "itch", "poki", "discord", "telegram"]), str(p.get("channel", "standard")))
			_add_option_field("compression", I18n.t("压缩模式 (--compression)", "Compression (--compression)"), PackedStringArray(["br-gz", "gz", "br", "none"]), str(p.get("compression", "br-gz")))
			_add_text_field("maxDpr", I18n.t("最大 DPR (--max-dpr)", "Max DPR (--max-dpr)"), str(p.get("maxDpr", "2")))
			_add_option_field("scaleMode", I18n.t("画布适配 (--scale-mode)", "Scale Mode (--scale-mode)"), PackedStringArray(["responsive", "fit-landscape", "fit-portrait"]), str(p.get("scaleMode", "responsive")))
			_add_bool_field("zip", I18n.t("打包渠道分发 ZIP (--zip)", "Create Channel ZIP (--zip)"), bool(p.get("zip", true)))
		"wechat":
			var cur_mg: String = str(p.get("targetPlatform", "wechat"))
			_add_option_field("targetPlatform", I18n.t("目标小游戏/快游戏平台 (13 平台)", "Target MiniGame/QuickGame (13 Platforms)"), MINIGAME_13_PLATFORMS, cur_mg)
			var quota_lbl := Label.new()
			quota_lbl.name = "MiniGameQuotaHintLabel"
			quota_lbl.text = get_minigame_quota_hint(cur_mg)
			_form_container.add_child(quota_lbl)
			if _form_controls.has("targetPlatform") and _form_controls["targetPlatform"] is OptionButton:
				var mg_opt: OptionButton = _form_controls["targetPlatform"] as OptionButton
				mg_opt.item_selected.connect(func(idx: int) -> void:
					quota_lbl.text = get_minigame_quota_hint(mg_opt.get_item_text(idx))
				)
			_add_text_field("outDir", I18n.t("输出目录 (--out)", "Output Directory (--out)"), str(p.get("outDir", "build/wechat-minigame")))
			_add_option_field("orientation", I18n.t("屏幕方向 (--orientation)", "Orientation (--orientation)"), PackedStringArray(["landscape", "portrait"]), str(p.get("orientation", "landscape")))
			_add_text_field("appId", I18n.t("AppID (--app-id，占位不入库)", "AppID (--app-id, placeholder only)"), str(p.get("appId", "touristappid")))
			_add_text_field("packageName", I18n.t("快游戏包名 (.rpk --package-name)", "QuickGame Package (.rpk --package-name)"), str(p.get("packageName", "com.godotcsx.quickgame.demo")))
			_add_text_field("remoteUrl", I18n.t("远程 CDN URL（留空=本地分包）", "Remote CDN URL (empty = local subpackage)"), str(p.get("remoteUrl", "")))
		"hotupdate":
			_add_text_field("outDir", I18n.t("输出目录 (--out)", "Output Directory (--out)"), str(p.get("outDir", "build/hotupdate")))
			_add_text_field("version", I18n.t("热更版本号 (--version)", "Version (--version)"), str(p.get("version", "1.1.0")))
			_add_text_field("versionCode", I18n.t("数字版本码 (--version-code)", "Version Code (--version-code)"), str(p.get("versionCode", "10100")))
			_add_option_field("target", I18n.t("目标端 (--target)", "Target (--target)"), PackedStringArray(["all", "windows", "android", "web", "minigame"]), str(p.get("target", "all")))
			_add_text_field("patchAssets", I18n.t("资源补丁目录（可选 --patch-assets）", "Patch Assets Dir (optional)"), str(p.get("patchAssets", "")))


func _capture_form_into_profiles() -> void:
	if _form_controls.is_empty():
		return
	if not _profiles.has(_active_platform) or not (_profiles[_active_platform] is Dictionary):
		_profiles[_active_platform] = {}
	var p: Dictionary = _profiles[_active_platform] as Dictionary
	for key in _form_controls.keys():
		var ctrl: Control = _form_controls[key]
		if ctrl is LineEdit:
			p[key] = (ctrl as LineEdit).text
		elif ctrl is OptionButton:
			var opt: OptionButton = ctrl as OptionButton
			if opt.selected >= 0:
				p[key] = opt.get_item_text(opt.selected)
		elif ctrl is CheckBox:
			p[key] = (ctrl as CheckBox).button_pressed


func save_profiles() -> bool:
	_capture_form_into_profiles()
	var abs_path: String = ProjectSettings.globalize_path(PROFILES_RES_PATH)
	var parent_dir: String = abs_path.get_base_dir()
	DirAccess.make_dir_recursive_absolute(parent_dir)
	var f := FileAccess.open(abs_path, FileAccess.WRITE)
	if f == null:
		return false
	f.store_string(JSON.stringify(_profiles, "  ") + "\n")
	f.close()
	_append_log(I18n.t("[配置已保存] %s" % PROFILES_RES_PATH, "[PROFILES SAVED] %s" % PROFILES_RES_PATH))
	return true


func reload_profiles() -> bool:
	var defaults := _default_profiles()
	var abs_path: String = ProjectSettings.globalize_path(PROFILES_RES_PATH)
	if FileAccess.file_exists(abs_path):
		var f := FileAccess.open(abs_path, FileAccess.READ)
		if f != null:
			var parsed: Variant = JSON.parse_string(f.get_as_text())
			f.close()
			if parsed is Dictionary:
				var pd: Dictionary = parsed as Dictionary
				for pid in PLATFORM_IDS:
					if pd.has(pid) and pd[pid] is Dictionary:
						var merged: Dictionary = (defaults[pid] as Dictionary).duplicate()
						merged.merge(pd[pid] as Dictionary, true)
						defaults[pid] = merged
				_profiles = defaults
				_render_active_form()
				return true
	_profiles = defaults
	_render_active_form()
	return false


func _append_log(msg: String) -> void:
	if _log_view == null:
		return
	_log_view.text = msg if _log_view.text.is_empty() else (_log_view.text + "\n" + msg)
	_log_view.scroll_vertical = _log_view.get_line_count()


func _on_search_changed(new_text: String) -> void:
	_rebuild_platform_tree(new_text)


func _on_tree_item_selected() -> void:
	var sel := _platform_tree.get_selected()
	if sel == null:
		return
	var meta: Variant = sel.get_metadata(0)
	if meta is String and PLATFORM_IDS.has(String(meta)):
		select_platform(String(meta))


func _on_close_requested() -> void:
	save_profiles()
	hide()


func _resolve_selected_minigame_platform() -> String:
	_capture_form_into_profiles()
	var mg_p: Dictionary = _profiles.get("wechat", {}) as Dictionary
	var plat: String = str(mg_p.get("targetPlatform", "wechat")).strip_edges().to_lower()
	return plat if MINIGAME_13_PLATFORMS.has(plat) else "wechat"


func _on_audit_pressed() -> void:
	if not _cli_runner.is_valid():
		return
	var plat: String = _resolve_selected_minigame_platform()
	var res: Dictionary = _cli_runner.call(["audit-minigame", "--platform", plat, "--json"])
	_append_log("[AUDIT %s] %s" % [plat, str(res.get("output", res.get("error", "")))])


func _on_devtools_pressed() -> void:
	if not _cli_runner.is_valid():
		return
	var plat: String = _resolve_selected_minigame_platform()
	var dt_plat: String = "douyin" if plat == "douyin" else "wechat"
	var res: Dictionary = _cli_runner.call(["open-devtools", "--platform", dt_plat])
	_append_log("[DEVTOOLS %s] %s" % [dt_plat, str(res.get("output", res.get("error", "")))])


func _on_open_output_pressed() -> void:
	_capture_form_into_profiles()
	var p: Dictionary = _profiles.get(_active_platform, {}) as Dictionary
	var rel: String = str(p.get("outDir", p.get("outApk", "build")))
	if rel.ends_with(".apk"):
		rel = rel.get_base_dir()
	var full: String = ProjectSettings.globalize_path("res://").path_join(rel)
	if DisplayServer.get_name() != "headless" and DirAccess.dir_exists_absolute(full):
		OS.shell_open(full)
	_append_log("[OUTPUT DIR] " + full)


func _on_android_run_pressed() -> void:
	save_profiles()
	if not _cli_runner.is_valid():
		return
	var p: Dictionary = _profiles.get("android", {}) as Dictionary
	var args: Array = [
		"android-run",
		"--apk", str(p.get("outApk", "build/android/Game-release.apk")),
		"--package-name", str(p.get("packageName", "com.godotcsx.game")),
		"--if-online",
		"--json",
	]
	var rport: String = str(p.get("reversePort", "")).strip_edges()
	if not rport.is_empty():
		args.append("--reverse-port")
		args.append(rport)
	var res: Dictionary = _cli_runner.call(args)
	_append_log("[ANDROID-RUN ok=%s]\n%s" % [str(res.get("ok", false)), str(res.get("output", res.get("error", "")))])


func _on_export_pressed() -> void:
	save_profiles()
	if not _cli_runner.is_valid():
		return
	var p: Dictionary = _profiles.get(_active_platform, {}) as Dictionary
	var args: Array = []
	match _active_platform:
		"windows":
			args = ["export-windows", "--out", str(p.get("outDir", "build/windows")), "--name", str(p.get("exeName", "Game")), "--configuration", str(p.get("configuration", "Release"))]
			if bool(p.get("writeReport", true)):
				args.append("--write-report")
		"linux":
			args = ["export-linux", "--out", str(p.get("outDir", "build/linux")), "--name", str(p.get("exeName", "Game")), "--arch", str(p.get("arch", "x86_64"))]
			if bool(p.get("bundleDotnet", true)):
				args.append("--bundle-dotnet")
			if bool(p.get("tarGz", true)):
				args.append("--tar-gz")
			if bool(p.get("writeReport", true)):
				args.append("--write-report")
		"apple":
			var apple_tgt: String = str(p.get("target", "macos")).strip_edges().to_lower()
			var apple_cmd: String = "prepare-ios" if apple_tgt == "ios" else "export-macos"
			args = [apple_cmd, "--out", str(p.get("outDir", "build/apple")), "--name", str(p.get("appName", "Game")), "--bundle-id", str(p.get("bundleId", "com.godotcsx.game"))]
		"harmonyos":
			args = ["prepare-harmonyos-next", "--out", str(p.get("outDir", "build/harmonyos-next")), "--bundle-name", str(p.get("bundleName", "com.godotcsx.game")), "--orientation", str(p.get("orientation", "landscape"))]
		"android":
			args = ["export-android", "--out", str(p.get("outApk", "build/android/Game-release.apk")), "--archs", str(p.get("archs", "arm64")), "--package-name", str(p.get("packageName", "com.godotcsx.game"))]
			if bool(p.get("writeReport", true)):
				args.append("--write-report")
		"web_h5":
			args = [
				"export-web-h5",
				"--out", str(p.get("outDir", "build/web-h5")),
				"--channel", str(p.get("channel", "standard")),
				"--compression", str(p.get("compression", "br-gz")),
				"--max-dpr", str(p.get("maxDpr", "2")),
				"--scale-mode", str(p.get("scaleMode", "responsive")),
			]
			if bool(p.get("zip", true)):
				args.append("--zip")
		"wechat":
			var mg_plat: String = _resolve_selected_minigame_platform()
			args = [
				"export-minigame",
				"--platform", mg_plat,
				"--out", str(p.get("outDir", "build/" + mg_plat + "-minigame")),
				"--orientation", str(p.get("orientation", "landscape")),
				"--app-id", str(p.get("appId", "touristappid")),
			]
			var pkg_name: String = str(p.get("packageName", "")).strip_edges()
			if not pkg_name.is_empty():
				args.append("--package-name")
				args.append(pkg_name)
			var rurl: String = str(p.get("remoteUrl", "")).strip_edges()
			if not rurl.is_empty():
				args.append("--remote-url")
				args.append(rurl)
		"hotupdate":
			args = [
				"hotupdate-build",
				"--out", str(p.get("outDir", "build/hotupdate")),
				"--version", str(p.get("version", "1.1.0")),
				"--version-code", str(p.get("versionCode", "10100")),
				"--target", str(p.get("target", "all")),
			]
			var pa: String = str(p.get("patchAssets", "")).strip_edges()
			if not pa.is_empty():
				args.append("--patch-assets")
				args.append(pa)

	var res: Dictionary = _cli_runner.call(args)
	_append_log("[EXPORT %s ok=%s]\n%s" % [_active_platform, str(res.get("ok", false)), str(res.get("output", res.get("error", "")))])
