@tool
extends RefCounted

const SETTING_LANGUAGE := "godotcsx/editor/language"

static var _locale_override: String = ""


static func set_locale_override(locale_code: String) -> void:
	_locale_override = locale_code.strip_edges().to_lower()


static func get_effective_locale() -> String:
	if not _locale_override.is_empty():
		return _locale_override
	if ProjectSettings.has_setting(SETTING_LANGUAGE):
		var configured: String = str(ProjectSettings.get_setting(SETTING_LANGUAGE, "auto")).strip_edges().to_lower()
		if configured == "zh" or configured == "en":
			return configured
	return TranslationServer.get_locale().to_lower()


static func is_zh() -> bool:
	return get_effective_locale().begins_with("zh")


static func t(zh_text: String, en_text: String) -> String:
	return zh_text if is_zh() else en_text
