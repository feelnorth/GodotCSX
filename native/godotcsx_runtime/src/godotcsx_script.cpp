#include "godotcsx_script.h"
#include "godotcsx_script_instance.h"
#include "godotcsx_script_language.h"

#include <godot_cpp/classes/engine.hpp>
#include <godot_cpp/classes/global_constants.hpp>
#include <godot_cpp/core/class_db.hpp>
#include <godot_cpp/godot.hpp>

namespace godot {

GodotCSXScript::~GodotCSXScript() {
    std::lock_guard<std::mutex> lock(placeholder_mutex_);
    placeholders_.clear();
}

void GodotCSXScript::_bind_methods() {
    ClassDB::bind_method(D_METHOD("set_source_path", "path"), &GodotCSXScript::set_source_path);
    ClassDB::bind_method(D_METHOD("get_source_path"), &GodotCSXScript::get_source_path);
}

void GodotCSXScript::set_source_path(const String &path) {
    source_path_ = path;
    meta_loaded_ = false;
    refresh_metadata();
}

String GodotCSXScript::get_source_path() const {
    if (!source_path_.is_empty()) return source_path_;
    return get_path();
}

void GodotCSXScript::refresh_metadata() const {
    String path = get_source_path();
    if (path.is_empty()) return;
    GodotCSXScriptMeta fresh;
    if (GodotCSXMetadataStore::instance().get_script_meta(path, fresh)) {
        cached_meta_ = std::move(fresh);
        meta_loaded_ = true;
    } else if (!meta_loaded_) {
        cached_meta_ = GodotCSXScriptMeta();
        cached_meta_.res_path = path;
        cached_meta_.base_type = "Node";
        cached_meta_.valid = true;
        meta_loaded_ = true;
    }
}

GodotCSXScriptMeta GodotCSXScript::get_current_metadata() const {
    refresh_metadata();
    return cached_meta_;
}

void GodotCSXScript::build_property_list_and_defaults(Array &out_props, Dictionary &out_defaults) const {
    refresh_metadata();
    out_props.clear();
    out_defaults.clear();
    for (const auto &ex : cached_meta_.exports) {
        Dictionary d;
        d["name"] = String(ex.name);
        d["type"] = ex.variant_type;
        d["hint"] = ex.hint;
        d["hint_string"] = ex.hint_string;
        d["usage"] = int64_t(PROPERTY_USAGE_DEFAULT | PROPERTY_USAGE_SCRIPT_VARIABLE);
        d["class_name"] = ex.variant_type == Variant::OBJECT ? ex.hint_string : String("");
        out_props.push_back(d);
        out_defaults[ex.name] = ex.default_value;
    }
}

bool GodotCSXScript::_editor_can_reload_from_file() { return true; }

bool GodotCSXScript::_can_instantiate() const {
    // In Editor mode: NEVER instantiate real CoreCLR script instances (prevents DLL locks).
    // Returning false instructs Godot Editor to use _placeholder_instance_create automatically.
    if (Engine::get_singleton() != nullptr && Engine::get_singleton()->is_editor_hint()) {
        return false;
    }
    return true;
}

Ref<Script> GodotCSXScript::_get_base_script() const { return Ref<Script>(); }

StringName GodotCSXScript::_get_global_name() const {
    refresh_metadata();
    return StringName(cached_meta_.class_name);
}

bool GodotCSXScript::_inherits_script(const Ref<Script> &script) const {
    return script.ptr() == this;
}

StringName GodotCSXScript::_get_instance_base_type() const {
    refresh_metadata();
    return StringName(cached_meta_.base_type.is_empty() ? String("Node") : cached_meta_.base_type);
}

void *GodotCSXScript::_instance_create(Object *for_object) const {
    if (Engine::get_singleton() != nullptr && Engine::get_singleton()->is_editor_hint()) {
        return _placeholder_instance_create(for_object);
    }
    return GodotCSXScriptInstance::create(for_object, const_cast<GodotCSXScript *>(this));
}

void *GodotCSXScript::_placeholder_instance_create(Object *for_object) const {
    GodotCSXScriptLanguage *lang = GodotCSXScriptLanguage::get_singleton();
    if (lang == nullptr || for_object == nullptr) return nullptr;
    GDExtensionScriptInstancePtr placeholder = gdextension_interface::placeholder_script_instance_create(
        lang->_owner,
        const_cast<GodotCSXScript *>(this)->_owner,
        for_object->_owner);

    if (placeholder != nullptr) {
        Array props;
        Dictionary defaults;
        build_property_list_and_defaults(props, defaults);
        gdextension_interface::placeholder_script_instance_update(
            placeholder,
            props._native_ptr(),
            defaults._native_ptr());

        std::lock_guard<std::mutex> lock(placeholder_mutex_);
        placeholders_.push_back(placeholder);
    }
    return placeholder;
}

bool GodotCSXScript::_instance_has(Object *) const { return false; }
bool GodotCSXScript::_has_source_code() const { return !source_code_.is_empty(); }
String GodotCSXScript::_get_source_code() const { return source_code_; }

void GodotCSXScript::_set_source_code(const String &code) {
    source_code_ = code;
    refresh_metadata();
}

Error GodotCSXScript::_reload(bool) {
    GodotCSXMetadataStore::instance().refresh_if_needed(true);
    meta_loaded_ = false;
    refresh_metadata();
    _update_exports();
    return OK;
}

StringName GodotCSXScript::_get_doc_class_name() const { return _get_global_name(); }
TypedArray<Dictionary> GodotCSXScript::_get_documentation() const { return TypedArray<Dictionary>(); }
ScriptLanguage *GodotCSXScript::_get_language() const { return GodotCSXScriptLanguage::get_singleton(); }

bool GodotCSXScript::_has_method(const StringName &method) const {
    refresh_metadata();
    for (const auto &h : cached_meta_.lifecycle_hooks) {
        if (h == method) return true;
    }
    for (const auto &m : cached_meta_.methods) {
        if (m == method) return true;
    }
    return false;
}

bool GodotCSXScript::_has_static_method(const StringName &) const { return false; }
Variant GodotCSXScript::_get_script_method_argument_count(const StringName &) const { return Variant(); }
Dictionary GodotCSXScript::_get_method_info(const StringName &) const { return Dictionary(); }

bool GodotCSXScript::_is_tool() const {
    refresh_metadata();
    return cached_meta_.is_tool;
}

bool GodotCSXScript::_is_valid() const { return true; }
bool GodotCSXScript::_is_abstract() const { return false; }

bool GodotCSXScript::_has_script_signal(const StringName &signal) const {
    refresh_metadata();
    for (const auto &s : cached_meta_.signals) {
        if (s.name == signal) return true;
    }
    return false;
}

TypedArray<Dictionary> GodotCSXScript::_get_script_signal_list() const {
    refresh_metadata();
    TypedArray<Dictionary> list;
    for (const auto &s : cached_meta_.signals) {
        Dictionary d;
        d["name"] = String(s.name);
        Array args;
        for (const auto &a : s.arguments) {
            Dictionary ad;
            ad["name"] = a.name;
            ad["type"] = a.variant_type;
            args.push_back(ad);
        }
        d["args"] = args;
        d["default_args"] = Array();
        d["flags"] = int64_t(METHOD_FLAG_NORMAL);
        list.push_back(d);
    }
    return list;
}

bool GodotCSXScript::_has_property_default_value(const StringName &property) const {
    refresh_metadata();
    for (const auto &ex : cached_meta_.exports) {
        if (ex.name == property) return true;
    }
    return false;
}

Variant GodotCSXScript::_get_property_default_value(const StringName &property) const {
    refresh_metadata();
    for (const auto &ex : cached_meta_.exports) {
        if (ex.name == property) return ex.default_value;
    }
    return Variant();
}

void GodotCSXScript::_update_exports() {
    GodotCSXMetadataStore::instance().refresh_if_needed(false);
    refresh_metadata();
    Array props;
    Dictionary defaults;
    build_property_list_and_defaults(props, defaults);
    std::lock_guard<std::mutex> lock(placeholder_mutex_);
    for (GDExtensionScriptInstancePtr ph : placeholders_) {
        if (ph != nullptr) {
            gdextension_interface::placeholder_script_instance_update(ph, props._native_ptr(), defaults._native_ptr());
        }
    }
}

TypedArray<Dictionary> GodotCSXScript::_get_script_method_list() const {
    refresh_metadata();
    TypedArray<Dictionary> list;
    auto push_method = [&](const StringName &name) {
        Dictionary d;
        d["name"] = String(name);
        d["args"] = Array();
        d["default_args"] = Array();
        d["flags"] = int64_t(METHOD_FLAG_NORMAL);
        list.push_back(d);
    };
    for (const auto &h : cached_meta_.lifecycle_hooks) push_method(h);
    for (const auto &m : cached_meta_.methods) push_method(m);
    return list;
}

TypedArray<Dictionary> GodotCSXScript::_get_script_property_list() const {
    Array props;
    Dictionary defaults;
    build_property_list_and_defaults(props, defaults);
    TypedArray<Dictionary> result;
    for (int i = 0; i < props.size(); i++) {
        result.push_back(props[i]);
    }
    return result;
}

int32_t GodotCSXScript::_get_member_line(const StringName &) const { return -1; }
Dictionary GodotCSXScript::_get_constants() const { return Dictionary(); }

TypedArray<StringName> GodotCSXScript::_get_members() const {
    refresh_metadata();
    TypedArray<StringName> result;
    for (const auto &ex : cached_meta_.exports) {
        result.push_back(ex.name);
    }
    return result;
}

bool GodotCSXScript::_is_placeholder_fallback_enabled() const { return false; }
Variant GodotCSXScript::_get_rpc_config() const { return Dictionary(); }

} // namespace godot
