#pragma once

#include "godotcsx_web_metadata.h"

#include "core/io/resource_loader.h"
#include "core/object/script_instance.h"
#include "core/object/script_language.h"

#include <cstdint>

class GodotCSXFullScriptLanguage;

class GodotCSXFullScript : public Script {
    GDCLASS(GodotCSXFullScript, Script)

private:
    String source_path_;
    String source_code_;
    mutable bool meta_loaded_ = false;
    mutable GodotCSXWebScriptMeta cached_meta_;

    void refresh_metadata() const;

protected:
    static void _bind_methods();

public:
    void set_source_path(const String &p_path);
    String get_source_path() const;
    GodotCSXWebScriptMeta get_current_metadata() const;

    virtual bool can_instantiate() const override { return true; }
    virtual Ref<Script> get_base_script() const override { return Ref<Script>(); }
    virtual StringName get_global_name() const override;
    virtual bool inherits_script(const Ref<Script> &p_script) const override { return p_script.ptr() == this; }
    virtual StringName get_instance_base_type() const override;
    virtual ScriptInstance *instance_create(Object *p_this) override;
    virtual bool instance_has(const Object *p_this) const override;

    virtual bool has_source_code() const override { return !source_code_.is_empty(); }
    virtual String get_source_code() const override { return source_code_; }
    virtual void set_source_code(const String &p_code) override { source_code_ = p_code; }
    virtual Error reload(bool p_keep_state = false) override;

#ifdef TOOLS_ENABLED
    virtual StringName get_doc_class_name() const override { return get_global_name(); }
    virtual Vector<DocData::ClassDoc> get_documentation() const override { return Vector<DocData::ClassDoc>(); }
    virtual String get_class_icon_path() const override { return String(); }
#endif

    virtual bool has_method(const StringName &p_method) const override;
    virtual MethodInfo get_method_info(const StringName &p_method) const override;
    virtual bool is_tool() const override;
    virtual bool is_valid() const override { return true; }
    virtual bool is_abstract() const override { return false; }
    virtual ScriptLanguage *get_language() const override;

    virtual bool has_script_signal(const StringName &p_signal) const override;
    virtual void get_script_signal_list(List<MethodInfo> *r_signals) const override;
    virtual bool get_property_default_value(const StringName &p_property, Variant &r_value) const override;
    virtual void get_script_method_list(List<MethodInfo> *p_list) const override;
    virtual void get_script_property_list(List<PropertyInfo> *p_list) const override;
    virtual const Variant get_rpc_config() const override { return Dictionary(); }
};

class GodotCSXFullScriptInstance : public ScriptInstance {
private:
    Object *owner_ = nullptr;
    uint64_t owner_instance_id_ = 0;
    Ref<GodotCSXFullScript> script_;
    intptr_t managed_handle_ = 0;

public:
    GodotCSXFullScriptInstance(Object *p_owner, const Ref<GodotCSXFullScript> &p_script, intptr_t p_handle, uint64_t p_owner_id);
    virtual ~GodotCSXFullScriptInstance();

    virtual bool set(const StringName &p_name, const Variant &p_value) override;
    virtual bool get(const StringName &p_name, Variant &r_ret) const override;
    virtual void get_property_list(List<PropertyInfo> *p_properties) const override;
    virtual Variant::Type get_property_type(const StringName &p_name, bool *r_is_valid = nullptr) const override;
    virtual void validate_property(PropertyInfo &p_property) const override {}
    virtual bool property_can_revert(const StringName &p_name) const override;
    virtual bool property_get_revert(const StringName &p_name, Variant &r_ret) const override;
    virtual Object *get_owner() override { return owner_; }
    virtual void get_method_list(List<MethodInfo> *p_list) const override;
    virtual bool has_method(const StringName &p_method) const override;
    virtual Variant callp(const StringName &p_method, const Variant **p_args, int p_argcount, Callable::CallError &r_error) override;
    virtual void notification(int p_notification, bool p_reversed = false) override;
    virtual String to_string(bool *r_valid) override;
    virtual Ref<Script> get_script() const override { return script_; }
    virtual ScriptLanguage *get_language() override;
};

class GodotCSXFullScriptLanguage : public ScriptLanguage {
    GDCLASS(GodotCSXFullScriptLanguage, ScriptLanguage)

private:
    static GodotCSXFullScriptLanguage *singleton_;
    int64_t frame_index_ = 0;
    uint64_t last_frame_ticks_usec_ = 0;
    bool first_frame_logged_ = false;

protected:
    static void _bind_methods() {}

public:
    static GodotCSXFullScriptLanguage *create_singleton();
    static GodotCSXFullScriptLanguage *get_singleton() { return singleton_; }
    static void destroy_singleton();

    virtual String get_name() const override { return "CSharpCSX"; }
    virtual void init() override;
    virtual String get_type() const override { return "GodotCSXFullScript"; }
    virtual String get_extension() const override { return "cs"; }
    virtual void finish() override;

    virtual Vector<String> get_reserved_words() const override { return Vector<String>(); }
    virtual bool is_control_flow_keyword(const String &p_string) const override { return false; }
    virtual Vector<String> get_comment_delimiters() const override { return Vector<String>(); }
    virtual Vector<String> get_doc_comment_delimiters() const override { return Vector<String>(); }
    virtual Vector<String> get_string_delimiters() const override { return Vector<String>(); }
    virtual bool validate(const String &p_script, const String &p_path = "", List<String> *r_functions = nullptr, List<ScriptError> *r_errors = nullptr, List<Warning> *r_warnings = nullptr, HashSet<int> *r_safe_lines = nullptr) const override { return true; }
    virtual Script *create_script() const override { return memnew(GodotCSXFullScript); }
    virtual bool supports_builtin_mode() const override { return false; }
    virtual bool can_inherit_from_file() const override { return true; }
    virtual int find_function(const String &p_function, const String &p_code) const override { return -1; }
    virtual String make_function(const String &p_class, const String &p_name, const PackedStringArray &p_args) const override { return String(); }
    virtual void auto_indent_code(String &p_code, int p_from_line, int p_to_line) const override {}
    virtual void add_global_constant(const StringName &p_variable, const Variant &p_value) override {}

    virtual String debug_get_error() const override { return String(); }
    virtual int debug_get_stack_level_count() const override { return 0; }
    virtual int debug_get_stack_level_line(int p_level) const override { return 0; }
    virtual String debug_get_stack_level_function(int p_level) const override { return String(); }
    virtual String debug_get_stack_level_source(int p_level) const override { return String(); }
    virtual void debug_get_stack_level_locals(int p_level, List<String> *p_locals, List<Variant> *p_values, int p_max_subitems = -1, int p_max_depth = -1) override {}
    virtual void debug_get_stack_level_members(int p_level, List<String> *p_members, List<Variant> *p_values, int p_max_subitems = -1, int p_max_depth = -1) override {}
    virtual void debug_get_globals(List<String> *p_globals, List<Variant> *p_values, int p_max_subitems = -1, int p_max_depth = -1) override {}
    virtual String debug_parse_stack_level_expression(int p_level, const String &p_expression, int p_max_subitems = -1, int p_max_depth = -1) override { return String(); }

    virtual void reload_all_scripts() override { GodotCSXWebMetadata::instance().refresh_if_needed(true); }
    virtual void reload_scripts(const Array &p_scripts, bool p_soft_reload) override { GodotCSXWebMetadata::instance().refresh_if_needed(true); }
    virtual void reload_tool_script(const Ref<Script> &p_script, bool p_soft_reload) override { GodotCSXWebMetadata::instance().refresh_if_needed(true); }

    virtual void get_recognized_extensions(List<String> *p_extensions) const override { p_extensions->push_back("cs"); }
    virtual void get_public_functions(List<MethodInfo> *p_functions) const override {}
    virtual void get_public_constants(List<Pair<String, Variant>> *p_constants) const override {}
    virtual void get_public_annotations(List<MethodInfo> *p_annotations) const override {}

    virtual void profiling_start() override {}
    virtual void profiling_stop() override {}
    virtual void profiling_set_save_native_calls(bool p_enable) override {}
    virtual int profiling_get_accumulated_data(ProfilingInfo *p_info_arr, int p_info_max) override { return 0; }
    virtual int profiling_get_frame_data(ProfilingInfo *p_info_arr, int p_info_max) override { return 0; }

    virtual void frame() override;
    virtual bool handles_global_class_type(const String &p_type) const override { return p_type == "GodotCSXFullScript" || p_type == "GodotCSXScript"; }
    virtual String get_global_class_name(const String &p_path, String *r_base_type = nullptr, String *r_icon_path = nullptr, bool *r_is_abstract = nullptr, bool *r_is_tool = nullptr) const override;
};

class GodotCSXFullResourceFormatLoader : public ResourceFormatLoader {
    GDCLASS(GodotCSXFullResourceFormatLoader, ResourceFormatLoader)

protected:
    static void _bind_methods() {}

public:
    virtual Ref<Resource> load(const String &p_path, const String &p_original_path = "", Error *r_error = nullptr, bool p_use_sub_threads = false, float *r_progress = nullptr, CacheMode p_cache_mode = CACHE_MODE_REUSE) override;
    virtual bool exists(const String &p_path) const override;
    virtual void get_recognized_extensions(List<String> *p_extensions) const override;
    virtual bool handles_type(const String &p_type) const override;
    virtual String get_resource_type(const String &p_path) const override;
};
