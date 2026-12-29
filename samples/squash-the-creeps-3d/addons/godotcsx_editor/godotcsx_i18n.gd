@tool
extends RefCounted

static var _locale_override: String = ""


static func set_locale_override(locale_code: String) -> void:
	_locale_override = locale_code.strip_edges().to_lower()


static func is_zh() -> bool:
	var loc: String = _locale_override
	if loc.is_empty():
		loc = TranslationServer.get_locale().to_lower()
	return loc.begins_with("zh")


static func t(zh_text: String, en_text: String) -> String:
	return zh_text if is_zh() else en_text
