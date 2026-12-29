#pragma once

#include "core/extension/gdextension_interface.gen.h"
#include "core/object/script_language.h"

struct ScriptDescriptor;

class GodotCSXScript : public Script {
    GDCLASS(GodotCSXScript, Script);

public:
    using ManagedCreate = void *(*)(int32_t, void *);
    using ManagedSet = uint8_t (*)(void *, int32_t, int32_t, int64_t, double, const float *, const char *, int32_t);
    using ManagedGet = int32_t (*)(void *, int32_t, int32_t *, int64_t *, double *, float *, char *, int32_t);
    using ManagedCall = uint8_t (*)(void *, int32_t, double);
    using ManagedNotification = void (*)(void *, int32_t, uint8_t);
    using ManagedFree = void (*)(void *);

    struct InstanceData {
        Object *owner = nullptr;
        Ref<GodotCSXScript> script;
        const ScriptDescriptor *descriptor = nullptr;
        void *managed = nullptr;
    };

    static ManagedCreate managed_create;
    static ManagedSet managed_set;
    static ManagedGet managed_get;
    static ManagedCall managed_call;
    static ManagedNotification managed_notification;
    static ManagedFree managed_free;
    static int create_call_count;
    static int set_call_count;
    static int get_call_count;
    static int call_call_count;
    static int call_error_count;
    static int set_error_count;
    static int notification_call_count;
    static int free_call_count;

protected:
    static void _bind_methods();
    String source_code;
    String script_path;
    const ScriptDescriptor *descriptor = nullptr;

public:
    static void configure(ManagedCreate p_create, ManagedSet p_set, ManagedGet p_get,
            ManagedCall p_call, ManagedNotification p_notification, ManagedFree p_free);

    void set_script_path(const String &p_path);
    String get_script_path() const { return script_path; }
    const ScriptDescriptor *get_descriptor() const { return descriptor; }

    bool can_instantiate() const override;
    Ref<Script> get_base_script() const override { return Ref<Script>(); }
    StringName get_global_name() const override;
    bool inherits_script(const Ref<Script> &p_script) const override { return p_script.ptr() == this; }
    StringName get_instance_base_type() const override;
    ScriptInstance *instance_create(Object *p_owner) override;
    bool instance_has(const Object *p_owner) const override;
    bool has_source_code() const override { return !source_code.is_empty(); }
    String get_source_code() const override { return source_code; }
    void set_source_code(const String &p_code) override { source_code = p_code; }
    Error reload(bool = false) override { return OK; }
#ifdef TOOLS_ENABLED
    StringName get_doc_class_name() const override { return get_global_name(); }
    Vector<DocData::ClassDoc> get_documentation() const override { return {}; }
    String get_class_icon_path() const override { return String(); }
#endif
    bool has_method(const StringName &p_method) const override;
    MethodInfo get_method_info(const StringName &p_method) const override;
    bool is_tool() const override { return false; }
    bool is_valid() const override { return can_instantiate(); }
    bool is_abstract() const override { return false; }
    ScriptLanguage *get_language() const override { return nullptr; }
    bool has_script_signal(const StringName &) const override { return false; }
    void get_script_signal_list(List<MethodInfo> *) const override {}
    bool get_property_default_value(const StringName &p_property, Variant &r_value) const override;
    void get_script_method_list(List<MethodInfo> *p_methods) const override;
    void get_script_property_list(List<PropertyInfo> *p_properties) const override;
    const Variant get_rpc_config() const override { return Dictionary(); }
};
