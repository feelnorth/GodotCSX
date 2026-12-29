#pragma once

#include "godotcsx_script_metadata.h"

#include <gdextension_interface.h>
#include <godot_cpp/classes/script_extension.hpp>
#include <godot_cpp/classes/script_language.hpp>
#include <godot_cpp/variant/dictionary.hpp>
#include <godot_cpp/variant/string.hpp>
#include <godot_cpp/variant/string_name.hpp>
#include <godot_cpp/variant/typed_array.hpp>
#include <godot_cpp/variant/variant.hpp>

#include <mutex>
#include <vector>

namespace godot {

class GodotCSXScript : public ScriptExtension {
    GDCLASS(GodotCSXScript, ScriptExtension)

public:
    ~GodotCSXScript() override;

    bool _editor_can_reload_from_file() override;
    bool _can_instantiate() const override;
    Ref<Script> _get_base_script() const override;
    StringName _get_global_name() const override;
    bool _inherits_script(const Ref<Script> &script) const override;
    StringName _get_instance_base_type() const override;
    void *_instance_create(Object *for_object) const override;
    void *_placeholder_instance_create(Object *for_object) const override;
    bool _instance_has(Object *object) const override;
    bool _has_source_code() const override;
    String _get_source_code() const override;
    void _set_source_code(const String &code) override;
    Error _reload(bool keep_state) override;
    StringName _get_doc_class_name() const override;
    TypedArray<Dictionary> _get_documentation() const override;
    ScriptLanguage *_get_language() const override;
    bool _has_method(const StringName &method) const override;
    bool _has_static_method(const StringName &method) const override;
    Variant _get_script_method_argument_count(const StringName &method) const override;
    Dictionary _get_method_info(const StringName &method) const override;
    bool _is_tool() const override;
    bool _is_valid() const override;
    bool _is_abstract() const override;
    bool _has_script_signal(const StringName &signal) const override;
    TypedArray<Dictionary> _get_script_signal_list() const override;
    bool _has_property_default_value(const StringName &property) const override;
    Variant _get_property_default_value(const StringName &property) const override;
    void _update_exports() override;
    TypedArray<Dictionary> _get_script_method_list() const override;
    TypedArray<Dictionary> _get_script_property_list() const override;
    int32_t _get_member_line(const StringName &member) const override;
    Dictionary _get_constants() const override;
    TypedArray<StringName> _get_members() const override;
    bool _is_placeholder_fallback_enabled() const override;
    Variant _get_rpc_config() const override;

    void set_source_path(const String &path);
    String get_source_path() const;
    GodotCSXScriptMeta get_current_metadata() const;

    void refresh_metadata() const;
    void build_property_list_and_defaults(Array &out_props, Dictionary &out_defaults) const;

protected:
    static void _bind_methods();

private:
    String source_path_;
    String source_code_;
    mutable GodotCSXScriptMeta cached_meta_;
    mutable bool meta_loaded_ = false;
    mutable std::mutex placeholder_mutex_;
    mutable std::vector<GDExtensionScriptInstancePtr> placeholders_;
};

} // namespace godot
