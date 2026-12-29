#include "godotcsx_script_language.h"
#include "godotcsx_coreclr_host.h"
#include "godotcsx_script.h"
#include "godotcsx_script_instance.h"
#include "godotcsx_script_metadata.h"

#include <godot_cpp/classes/engine.hpp>
#include <godot_cpp/classes/time.hpp>
#include <godot_cpp/core/class_db.hpp>

namespace godot {

GodotCSXScriptLanguage *GodotCSXScriptLanguage::singleton_ = nullptr;

GodotCSXScriptLanguage *GodotCSXScriptLanguage::create_singleton() {
    if (singleton_ == nullptr) {
        singleton_ = memnew(GodotCSXScriptLanguage);
    }
    return singleton_;
}

void GodotCSXScriptLanguage::destroy_singleton() {
    if (singleton_ != nullptr) {
        memdelete(singleton_);
        singleton_ = nullptr;
    }
}

void GodotCSXScriptLanguage::_bind_methods() {
    ClassDB::bind_method(D_METHOD("is_coreclr_loaded"), &GodotCSXScriptLanguage::is_coreclr_loaded);
    ClassDB::bind_method(D_METHOD("get_hmr_generation"), &GodotCSXScriptLanguage::get_hmr_generation);
    ClassDB::bind_method(D_METHOD("get_active_instance_count"), &GodotCSXScriptLanguage::get_active_instance_count);
    ClassDB::bind_method(D_METHOD("get_metadata_script_count"), &GodotCSXScriptLanguage::get_metadata_script_count);
}

void GodotCSXScriptLanguage::_init() {
    if (Engine::get_singleton() == nullptr || !Engine::get_singleton()->is_editor_hint()) {
        GodotCSXCoreClrHost::instance().prepare_hotupdate_before_scene_load();
    }
    GodotCSXMetadataStore::instance().refresh_if_needed(true);
    if (Time::get_singleton() != nullptr) {
        last_frame_ticks_usec_ = Time::get_singleton()->get_ticks_usec();
    }
}

String GodotCSXScriptLanguage::_get_name() const { return "CSharpCSX"; }
String GodotCSXScriptLanguage::_get_type() const { return "GodotCSXScript"; }
String GodotCSXScriptLanguage::_get_extension() const { return "cs"; }

void GodotCSXScriptLanguage::_finish() {
    GodotCSXCoreClrHost::instance().shutdown();
    GodotCSXMetadataStore::instance().clear();
}

PackedStringArray GodotCSXScriptLanguage::_get_recognized_extensions() const {
    PackedStringArray exts;
    exts.push_back("cs");
    return exts;
}

bool GodotCSXScriptLanguage::_is_control_flow_keyword(const String &keyword) const {
    return keyword == "if" || keyword == "else" || keyword == "for" || keyword == "foreach" ||
           keyword == "while" || keyword == "switch" || keyword == "return" || keyword == "try" ||
           keyword == "catch" || keyword == "finally" || keyword == "await" || keyword == "using";
}

PackedStringArray GodotCSXScriptLanguage::_get_comment_delimiters() const {
    PackedStringArray arr;
    arr.push_back("//");
    arr.push_back("/* */");
    return arr;
}

PackedStringArray GodotCSXScriptLanguage::_get_string_delimiters() const {
    PackedStringArray arr;
    arr.push_back("\" \"");
    arr.push_back("' '");
    return arr;
}

Ref<Script> GodotCSXScriptLanguage::_make_template(const String &, const String &class_name, const String &base_class_name) const {
    Ref<GodotCSXScript> script;
    script.instantiate();
    String base = base_class_name.is_empty() ? String("Node") : base_class_name;
    String cls = class_name.is_empty() ? String("NewScript") : class_name;
    String src = String("using Godot;\n\npublic partial class ") + cls + String(" : ") + base +
                 String("\n{\n    public override void _Ready()\n    {\n    }\n}\n");
    script->_set_source_code(src);
    return script;
}

TypedArray<Dictionary> GodotCSXScriptLanguage::_get_built_in_templates(const StringName &) const {
    return TypedArray<Dictionary>();
}

bool GodotCSXScriptLanguage::_is_using_templates() { return true; }

Object *GodotCSXScriptLanguage::_create_script() const {
    return memnew(GodotCSXScript);
}

Dictionary GodotCSXScriptLanguage::_validate(const String &, const String &, bool, bool, bool, bool) const {
    Dictionary d;
    d["valid"] = true;
    d["errors"] = Array();
    d["warnings"] = Array();
    d["functions"] = Array();
    return d;
}

String GodotCSXScriptLanguage::_validate_path(const String &) const { return ""; }
bool GodotCSXScriptLanguage::_supports_builtin_mode() const { return false; }
bool GodotCSXScriptLanguage::_can_inherit_from_file() const { return true; }
int32_t GodotCSXScriptLanguage::_find_function(const String &, const String &) const { return -1; }
String GodotCSXScriptLanguage::_make_function(const String &, const String &, const PackedStringArray &) const { return ""; }
bool GodotCSXScriptLanguage::_can_make_function() const { return false; }
Error GodotCSXScriptLanguage::_open_in_external_editor(const Ref<Script> &, int32_t, int32_t) { return ERR_UNAVAILABLE; }
bool GodotCSXScriptLanguage::_overrides_external_editor() { return false; }
Dictionary GodotCSXScriptLanguage::_complete_code(const String &, const String &, Object *) const { return Dictionary(); }
Dictionary GodotCSXScriptLanguage::_lookup_code(const String &, const String &, const String &, Object *) const { return Dictionary(); }
String GodotCSXScriptLanguage::_auto_indent_code(const String &code, int32_t, int32_t) const { return code; }
void GodotCSXScriptLanguage::_add_global_constant(const StringName &, const Variant &) {}
void GodotCSXScriptLanguage::_add_named_global_constant(const StringName &, const Variant &) {}
void GodotCSXScriptLanguage::_remove_named_global_constant(const StringName &) {}
String GodotCSXScriptLanguage::_debug_get_error() const { return ""; }
int32_t GodotCSXScriptLanguage::_debug_get_stack_level_count() const { return 0; }
int32_t GodotCSXScriptLanguage::_debug_get_stack_level_line(int32_t) const { return 0; }
String GodotCSXScriptLanguage::_debug_get_stack_level_function(int32_t) const { return ""; }
String GodotCSXScriptLanguage::_debug_get_stack_level_source(int32_t) const { return ""; }
Dictionary GodotCSXScriptLanguage::_debug_get_stack_level_locals(int32_t, int32_t, int32_t) { return Dictionary(); }
Dictionary GodotCSXScriptLanguage::_debug_get_stack_level_members(int32_t, int32_t, int32_t) { return Dictionary(); }
void *GodotCSXScriptLanguage::_debug_get_stack_level_instance(int32_t) { return nullptr; }
Dictionary GodotCSXScriptLanguage::_debug_get_globals(int32_t, int32_t) { return Dictionary(); }
String GodotCSXScriptLanguage::_debug_parse_stack_level_expression(int32_t, const String &, int32_t, int32_t) { return ""; }
TypedArray<Dictionary> GodotCSXScriptLanguage::_debug_get_current_stack_info() { return TypedArray<Dictionary>(); }

void GodotCSXScriptLanguage::_reload_all_scripts() {
    GodotCSXMetadataStore::instance().refresh_if_needed(true);
}

void GodotCSXScriptLanguage::_reload_scripts(const Array &, bool) {
    GodotCSXMetadataStore::instance().refresh_if_needed(true);
}

void GodotCSXScriptLanguage::_reload_tool_script(const Ref<Script> &, bool) {
    GodotCSXMetadataStore::instance().refresh_if_needed(true);
}

TypedArray<Dictionary> GodotCSXScriptLanguage::_get_public_functions() const { return TypedArray<Dictionary>(); }
Dictionary GodotCSXScriptLanguage::_get_public_constants() const { return Dictionary(); }
TypedArray<Dictionary> GodotCSXScriptLanguage::_get_public_annotations() const { return TypedArray<Dictionary>(); }
bool GodotCSXScriptLanguage::_supports_documentation() const { return false; }

PackedStringArray GodotCSXScriptLanguage::_get_reserved_words() const {
    PackedStringArray arr;
    arr.push_back("class");
    arr.push_back("partial");
    arr.push_back("public");
    arr.push_back("private");
    arr.push_back("override");
    arr.push_back("async");
    arr.push_back("await");
    arr.push_back("using");
    arr.push_back("namespace");
    return arr;
}

void GodotCSXScriptLanguage::_thread_enter() {}
void GodotCSXScriptLanguage::_thread_exit() {}
void GodotCSXScriptLanguage::_profiling_start() {}
void GodotCSXScriptLanguage::_profiling_stop() {}
void GodotCSXScriptLanguage::_profiling_set_save_native_calls(bool) {}
int32_t GodotCSXScriptLanguage::_profiling_get_accumulated_data(ScriptLanguageExtensionProfilingInfo *, int32_t) { return 0; }
int32_t GodotCSXScriptLanguage::_profiling_get_frame_data(ScriptLanguageExtensionProfilingInfo *, int32_t) { return 0; }

void GodotCSXScriptLanguage::_frame() {
    if (Engine::get_singleton() != nullptr && Engine::get_singleton()->is_editor_hint()) {
        // Editor process: NEVER initialize CoreCLR or touch game DLLs.
        return;
    }

    GodotCSXCoreClrHost &host = GodotCSXCoreClrHost::instance();
    if (!host.is_initialized()) {
        return;
    }

    ++frame_index_;
    double delta = 1.0 / 60.0;
    if (Time::get_singleton() != nullptr) {
        uint64_t now = Time::get_singleton()->get_ticks_usec();
        if (last_frame_ticks_usec_ > 0 && now >= last_frame_ticks_usec_) {
            delta = static_cast<double>(now - last_frame_ticks_usec_) / 1000000.0;
        }
        last_frame_ticks_usec_ = now;
    }

    // 1. Check live HMR trigger file.
    host.check_and_apply_hmr();

    // 2. Pump GodotSynchronizationContext async continuations on the Godot main thread.
    const GodotCSXManagedExports *exports = host.exports();
    if (exports != nullptr && exports->frame_pump != nullptr) {
        exports->frame_pump(delta, frame_index_);
    }
}

bool GodotCSXScriptLanguage::_handles_global_class_type(const String &type) const {
    return type == "GodotCSXScript";
}

Dictionary GodotCSXScriptLanguage::_get_global_class_name(const String &path) const {
    Dictionary d;
    GodotCSXScriptMeta meta;
    if (GodotCSXMetadataStore::instance().get_script_meta(path, meta)) {
        d["name"] = meta.class_name;
        d["base_type"] = meta.base_type;
        d["icon_path"] = "";
    }
    return d;
}

bool GodotCSXScriptLanguage::is_coreclr_loaded() const {
    return GodotCSXCoreClrHost::instance().is_initialized();
}

int64_t GodotCSXScriptLanguage::get_hmr_generation() const {
    return GodotCSXCoreClrHost::instance().get_hmr_generation();
}

int32_t GodotCSXScriptLanguage::get_active_instance_count() const {
    return GodotCSXScriptInstance::get_active_count();
}

int32_t GodotCSXScriptLanguage::get_metadata_script_count() const {
    return GodotCSXMetadataStore::instance().get_script_count();
}

} // namespace godot
