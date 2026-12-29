#include "godotcsx_web_script.h"
#include "godotcsx_web_bridge.h"
#include "godotcsx_web_hotupdate.h"
#include "godotcsx_web_mono_host.h"

#include "core/io/file_access.h"
#include "core/object/class_db.h"
#include "core/os/time.h"
#include "core/string/print_string.h"

#ifdef GODOTCSX_MINIGAME_HOST
extern "C" {
void godotcsx_minigame_pump(void);
}
#endif

// ---- GodotCSXFullScript ----

void GodotCSXFullScript::_bind_methods() {
    ClassDB::bind_method(D_METHOD("set_source_path", "path"), &GodotCSXFullScript::set_source_path);
    ClassDB::bind_method(D_METHOD("get_source_path"), &GodotCSXFullScript::get_source_path);
}

void GodotCSXFullScript::set_source_path(const String &p_path) {
    source_path_ = p_path;
    meta_loaded_ = false;
    refresh_metadata();
}

String GodotCSXFullScript::get_source_path() const {
    if (!source_path_.is_empty()) return source_path_;
    return get_path();
}

void GodotCSXFullScript::refresh_metadata() const {
    String path = get_source_path();
    if (path.is_empty()) return;
    GodotCSXWebScriptMeta fresh;
    if (GodotCSXWebMetadata::instance().get_script_meta(path, fresh)) {
        cached_meta_ = std::move(fresh);
        meta_loaded_ = true;
    } else if (!meta_loaded_) {
        cached_meta_ = GodotCSXWebScriptMeta();
        cached_meta_.res_path = path;
        cached_meta_.base_type = "Node";
        cached_meta_.valid = true;
        meta_loaded_ = true;
    }
}

GodotCSXWebScriptMeta GodotCSXFullScript::get_current_metadata() const {
    refresh_metadata();
    return cached_meta_;
}

StringName GodotCSXFullScript::get_global_name() const {
    refresh_metadata();
    return StringName(cached_meta_.class_name);
}

StringName GodotCSXFullScript::get_instance_base_type() const {
    refresh_metadata();
    return StringName(cached_meta_.base_type.is_empty() ? String("Node") : cached_meta_.base_type);
}

ScriptInstance *GodotCSXFullScript::instance_create(Object *p_this) {
    if (!p_this) return nullptr;
    GodotCSXWebMonoHost &host = GodotCSXWebMonoHost::instance();
    if (!host.ensure_initialized()) {
        print_error("[GodotCSX] Cannot instantiate script: Mono WASM host failed to initialize.");
        return nullptr;
    }
    const GodotCSXManagedExports *exports = host.exports();
    if (!exports || !exports->create_script_instance) {
        return nullptr;
    }
    GodotCSXWebScriptMeta meta = get_current_metadata();
    CharString res_utf8 = get_source_path().utf8();
    CharString type_utf8 = meta.full_type_name.utf8();
    intptr_t handle = exports->create_script_instance(res_utf8.get_data(), type_utf8.get_data(), p_this);
    if (handle == 0) {
        print_error(String("[GodotCSX] Managed CreateScriptInstance returned 0 for ") + get_source_path());
        return nullptr;
    }
    uint64_t obj_id = static_cast<uint64_t>(p_this->get_instance_id());
    return memnew(GodotCSXFullScriptInstance(p_this, Ref<GodotCSXFullScript>(this), handle, obj_id));
}

bool GodotCSXFullScript::instance_has(const Object *p_this) const {
    return p_this && p_this->get_script_instance() && p_this->get_script_instance()->get_script().ptr() == this;
}

Error GodotCSXFullScript::reload(bool) {
    GodotCSXWebMetadata::instance().refresh_if_needed(true);
    meta_loaded_ = false;
    refresh_metadata();
    return OK;
}

bool GodotCSXFullScript::has_method(const StringName &p_method) const {
    refresh_metadata();
    for (const auto &h : cached_meta_.lifecycle_hooks) {
        if (h == p_method) return true;
    }
    for (const auto &m : cached_meta_.methods) {
        if (m == p_method) return true;
    }
    return false;
}

MethodInfo GodotCSXFullScript::get_method_info(const StringName &p_method) const {
    if (!has_method(p_method)) return MethodInfo();
    return MethodInfo(p_method);
}

bool GodotCSXFullScript::is_tool() const {
    refresh_metadata();
    return cached_meta_.is_tool;
}

ScriptLanguage *GodotCSXFullScript::get_language() const {
    return GodotCSXFullScriptLanguage::get_singleton();
}

bool GodotCSXFullScript::has_script_signal(const StringName &p_signal) const {
    refresh_metadata();
    for (const auto &s : cached_meta_.signals) {
        if (s.name == p_signal) return true;
    }
    return false;
}

void GodotCSXFullScript::get_script_signal_list(List<MethodInfo> *r_signals) const {
    refresh_metadata();
    for (const auto &s : cached_meta_.signals) {
        MethodInfo mi(s.name);
        for (const auto &a : s.arguments) {
            mi.arguments.push_back(PropertyInfo(static_cast<Variant::Type>(a.variant_type), a.name));
        }
        r_signals->push_back(mi);
    }
}

bool GodotCSXFullScript::get_property_default_value(const StringName &p_property, Variant &r_value) const {
    refresh_metadata();
    for (const auto &ex : cached_meta_.exports) {
        if (ex.name == p_property) {
            r_value = ex.default_value;
            return true;
        }
    }
    return false;
}

void GodotCSXFullScript::get_script_method_list(List<MethodInfo> *p_list) const {
    refresh_metadata();
    for (const auto &h : cached_meta_.lifecycle_hooks) p_list->push_back(MethodInfo(h));
    for (const auto &m : cached_meta_.methods) p_list->push_back(MethodInfo(m));
}

void GodotCSXFullScript::get_script_property_list(List<PropertyInfo> *p_list) const {
    refresh_metadata();
    for (const auto &ex : cached_meta_.exports) {
        PropertyInfo pi(
            static_cast<Variant::Type>(ex.variant_type),
            ex.name,
            static_cast<PropertyHint>(ex.hint),
            ex.hint_string,
            PROPERTY_USAGE_DEFAULT | PROPERTY_USAGE_SCRIPT_VARIABLE,
            ex.variant_type == Variant::OBJECT ? StringName(ex.hint_string) : StringName());
        p_list->push_back(pi);
    }
}

// ---- GodotCSXFullScriptInstance ----

GodotCSXFullScriptInstance::GodotCSXFullScriptInstance(Object *p_owner, const Ref<GodotCSXFullScript> &p_script, intptr_t p_handle, uint64_t p_owner_id)
    : owner_(p_owner), owner_instance_id_(p_owner_id), script_(p_script), managed_handle_(p_handle) {
    godotcsx_web_register_script_instance_handle(owner_instance_id_, managed_handle_);
}

GodotCSXFullScriptInstance::~GodotCSXFullScriptInstance() {
    godotcsx_web_unregister_script_instance_handle(owner_instance_id_);
    if (managed_handle_ != 0) {
        const GodotCSXManagedExports *exports = godotcsx_web_get_active_managed_exports();
        if (exports && exports->free_script_instance) {
            exports->free_script_instance(managed_handle_);
        }
        managed_handle_ = 0;
    }
}

bool GodotCSXFullScriptInstance::set(const StringName &p_name, const Variant &p_value) {
    const GodotCSXManagedExports *exports = godotcsx_web_get_active_managed_exports();
    if (managed_handle_ == 0 || !exports || !exports->set_property) return false;
    CharString utf8 = String(p_name).utf8();
    return exports->set_property(managed_handle_, utf8.get_data(), &p_value) != 0;
}

bool GodotCSXFullScriptInstance::get(const StringName &p_name, Variant &r_ret) const {
    const GodotCSXManagedExports *exports = godotcsx_web_get_active_managed_exports();
    if (managed_handle_ == 0 || !exports || !exports->get_property) return false;
    CharString utf8 = String(p_name).utf8();
    return exports->get_property(managed_handle_, utf8.get_data(), &r_ret) != 0;
}

void GodotCSXFullScriptInstance::get_property_list(List<PropertyInfo> *p_properties) const {
    if (script_.is_valid()) {
        script_->get_script_property_list(p_properties);
    }
}

Variant::Type GodotCSXFullScriptInstance::get_property_type(const StringName &p_name, bool *r_is_valid) const {
    if (r_is_valid) *r_is_valid = false;
    if (!script_.is_valid()) return Variant::NIL;
    GodotCSXWebScriptMeta meta = script_->get_current_metadata();
    for (const auto &ex : meta.exports) {
        if (ex.name == p_name) {
            if (r_is_valid) *r_is_valid = true;
            return static_cast<Variant::Type>(ex.variant_type);
        }
    }
    return Variant::NIL;
}

bool GodotCSXFullScriptInstance::property_can_revert(const StringName &p_name) const {
    Variant tmp;
    return script_.is_valid() && script_->get_property_default_value(p_name, tmp);
}

bool GodotCSXFullScriptInstance::property_get_revert(const StringName &p_name, Variant &r_ret) const {
    return script_.is_valid() && script_->get_property_default_value(p_name, r_ret);
}

void GodotCSXFullScriptInstance::get_method_list(List<MethodInfo> *p_list) const {
    if (script_.is_valid()) {
        script_->get_script_method_list(p_list);
    }
}

bool GodotCSXFullScriptInstance::has_method(const StringName &p_method) const {
    const GodotCSXManagedExports *exports = godotcsx_web_get_active_managed_exports();
    if (managed_handle_ == 0 || !exports || !exports->has_method) return false;
    CharString utf8 = String(p_method).utf8();
    return exports->has_method(managed_handle_, utf8.get_data()) != 0;
}

Variant GodotCSXFullScriptInstance::callp(const StringName &p_method, const Variant **p_args, int p_argcount, Callable::CallError &r_error) {
    Variant ret;
    const GodotCSXManagedExports *exports = godotcsx_web_get_active_managed_exports();
    if (managed_handle_ == 0 || !exports || !exports->call_method) {
        r_error.error = Callable::CallError::CALL_ERROR_INVALID_METHOD;
        return ret;
    }
    CharString utf8 = String(p_method).utf8();
    uint8_t ok = exports->call_method(
        managed_handle_,
        utf8.get_data(),
        reinterpret_cast<const void *const *>(p_args),
        static_cast<int32_t>(p_argcount),
        &ret);
    r_error.error = ok != 0 ? Callable::CallError::CALL_OK : Callable::CallError::CALL_ERROR_INVALID_METHOD;
    r_error.argument = 0;
    r_error.expected = 0;
    return ret;
}

void GodotCSXFullScriptInstance::notification(int p_notification, bool p_reversed) {
    const GodotCSXManagedExports *exports = godotcsx_web_get_active_managed_exports();
    if (managed_handle_ == 0 || !exports || !exports->notification) return;
    exports->notification(managed_handle_, p_notification, p_reversed ? 1 : 0);
}

String GodotCSXFullScriptInstance::to_string(bool *r_valid) {
    if (r_valid) *r_valid = true;
    return script_.is_valid()
        ? (String("<GodotCSX:") + script_->get_source_path() + String(">"))
        : String("<GodotCSXInstance>");
}

ScriptLanguage *GodotCSXFullScriptInstance::get_language() {
    return GodotCSXFullScriptLanguage::get_singleton();
}

// ---- GodotCSXFullScriptLanguage ----

GodotCSXFullScriptLanguage *GodotCSXFullScriptLanguage::singleton_ = nullptr;

GodotCSXFullScriptLanguage *GodotCSXFullScriptLanguage::create_singleton() {
    if (!singleton_) {
        singleton_ = memnew(GodotCSXFullScriptLanguage);
    }
    return singleton_;
}

void GodotCSXFullScriptLanguage::destroy_singleton() {
    if (singleton_) {
        memdelete(singleton_);
        singleton_ = nullptr;
    }
}

void GodotCSXFullScriptLanguage::init() {
    // Prepare HotUpdate (sync from localStorage / wxfile://usr, increment boot failures or auto-rollback, mount patch.pck)
    // BEFORE main scene is loaded by Godot!
    GodotCSXWebHotUpdate::instance().prepare_before_scene_load();
    GodotCSXWebMetadata::instance().refresh_if_needed(true);
    if (Time::get_singleton()) {
        last_frame_ticks_usec_ = Time::get_singleton()->get_ticks_usec();
    }
}

void GodotCSXFullScriptLanguage::finish() {
    GodotCSXWebHotUpdate::instance().flush_if_changed(true);
    GodotCSXWebMonoHost::instance().shutdown();
    GodotCSXWebMetadata::instance().clear();
}

void GodotCSXFullScriptLanguage::frame() {
    ++frame_index_;
    if (!first_frame_logged_) {
        first_frame_logged_ = true;
        print_line("GODOTCSX_FIRST_FRAME=PASS");
    }

#ifdef GODOTCSX_MINIGAME_HOST
    godotcsx_minigame_pump();
#endif

    GodotCSXWebMonoHost &host = GodotCSXWebMonoHost::instance();
    if (host.is_initialized()) {
        double delta = 1.0 / 60.0;
        if (Time::get_singleton()) {
            uint64_t now = Time::get_singleton()->get_ticks_usec();
            if (last_frame_ticks_usec_ > 0 && now >= last_frame_ticks_usec_) {
                delta = static_cast<double>(now - last_frame_ticks_usec_) / 1000000.0;
            }
            last_frame_ticks_usec_ = now;
        }
        const GodotCSXManagedExports *exports = host.exports();
        if (exports && exports->frame_pump) {
            exports->frame_pump(delta, frame_index_);
        }
    }

    // Persist any HotUpdate state/slot writes performed by C# HotUpdate APIs immediately to localStorage / wxfile://usr.
    GodotCSXWebHotUpdate::instance().flush_if_changed(false);
}

String GodotCSXFullScriptLanguage::get_global_class_name(const String &p_path, String *r_base_type, String *r_icon_path, bool *r_is_abstract, bool *r_is_tool) const {
    GodotCSXWebScriptMeta meta;
    if (!GodotCSXWebMetadata::instance().get_script_meta(p_path, meta)) {
        return String();
    }
    if (r_base_type) *r_base_type = meta.base_type;
    if (r_icon_path) *r_icon_path = String();
    if (r_is_abstract) *r_is_abstract = false;
    if (r_is_tool) *r_is_tool = meta.is_tool;
    return meta.class_name;
}

// ---- GodotCSXFullResourceFormatLoader ----

Ref<Resource> GodotCSXFullResourceFormatLoader::load(const String &p_path, const String &p_original_path, Error *r_error, bool, float *, CacheMode) {
    String effective = p_path.begins_with("res://") ? p_path : (p_original_path.is_empty() ? p_path : p_original_path);
    Ref<GodotCSXFullScript> script;
    script.instantiate();
    script->set_source_path(effective);
    if (FileAccess::exists(effective)) {
        script->set_source_code(FileAccess::get_file_as_string(effective));
    }
    if (r_error) *r_error = OK;
    return script;
}

bool GodotCSXFullResourceFormatLoader::exists(const String &p_path) const {
    if (p_path.get_extension().to_lower() != "cs") return false;
    return GodotCSXWebMetadata::instance().has_script(p_path) || FileAccess::exists(p_path);
}

void GodotCSXFullResourceFormatLoader::get_recognized_extensions(List<String> *p_extensions) const {
    p_extensions->push_back("cs");
}

bool GodotCSXFullResourceFormatLoader::handles_type(const String &p_type) const {
    return p_type == "Script" || p_type == "GodotCSXFullScript" || p_type == "GodotCSXScript";
}

String GodotCSXFullResourceFormatLoader::get_resource_type(const String &p_path) const {
    if (p_path.get_extension().to_lower() == "cs") {
        return "GodotCSXFullScript";
    }
    return String();
}
