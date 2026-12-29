#include "GodotCSXScript.h"
#include "script_exports.generated.h"

#include "core/extension/gdextension.h"
#include "core/object/class_db.h"
#include "core/object/script_instance.h"
#include "core/os/memory.h"

#include <climits>
#include <cmath>
#include <cstddef>

GodotCSXScript::ManagedCreate GodotCSXScript::managed_create = nullptr;
GodotCSXScript::ManagedSet GodotCSXScript::managed_set = nullptr;
GodotCSXScript::ManagedGet GodotCSXScript::managed_get = nullptr;
GodotCSXScript::ManagedCall GodotCSXScript::managed_call = nullptr;
GodotCSXScript::ManagedNotification GodotCSXScript::managed_notification = nullptr;
GodotCSXScript::ManagedFree GodotCSXScript::managed_free = nullptr;
int GodotCSXScript::create_call_count = 0;
int GodotCSXScript::set_call_count = 0;
int GodotCSXScript::get_call_count = 0;
int GodotCSXScript::call_call_count = 0;
int GodotCSXScript::call_error_count = 0;
int GodotCSXScript::set_error_count = 0;
int GodotCSXScript::notification_call_count = 0;
int GodotCSXScript::free_call_count = 0;

void GodotCSXScript::configure(ManagedCreate p_create, ManagedSet p_set, ManagedGet p_get,
        ManagedCall p_call, ManagedNotification p_notification, ManagedFree p_free) {
    managed_create = p_create;
    managed_set = p_set;
    managed_get = p_get;
    managed_call = p_call;
    managed_notification = p_notification;
    managed_free = p_free;
    create_call_count = 0;
    set_call_count = 0;
    get_call_count = 0;
    call_call_count = 0;
    call_error_count = 0;
    set_error_count = 0;
    notification_call_count = 0;
    free_call_count = 0;
}

void GodotCSXScript::_bind_methods() {
    ClassDB::bind_method(D_METHOD("set_script_path", "path"), &GodotCSXScript::set_script_path);
    ClassDB::bind_method(D_METHOD("get_script_path"), &GodotCSXScript::get_script_path);
    ADD_PROPERTY(PropertyInfo(Variant::STRING, "script_path"), "set_script_path", "get_script_path");
}

void GodotCSXScript::set_script_path(const String &p_path) {
    script_path = p_path;
    CharString utf8 = p_path.utf8();
    descriptor = find_script_descriptor_by_path(utf8.get_data());
}

bool GodotCSXScript::can_instantiate() const {
    return descriptor != nullptr && managed_create && managed_set && managed_get &&
            managed_call && managed_notification && managed_free;
}

StringName GodotCSXScript::get_global_name() const {
    return descriptor ? StringName(descriptor->class_name) : StringName();
}

StringName GodotCSXScript::get_instance_base_type() const {
    return descriptor ? StringName(descriptor->base_type) : StringName();
}

bool GodotCSXScript::has_method(const StringName &p_method) const {
    return p_method == StringName("_init") || p_method == StringName("_ready") ||
            p_method == StringName("_process") || p_method == StringName("_notification");
}

MethodInfo GodotCSXScript::get_method_info(const StringName &p_method) const {
    if (!has_method(p_method)) return MethodInfo();
    if (p_method == StringName("_process")) {
        return MethodInfo(p_method, PropertyInfo(Variant::FLOAT, "delta"));
    }
    if (p_method == StringName("_notification")) {
        return MethodInfo(p_method, PropertyInfo(Variant::INT, "what"));
    }
    return MethodInfo(p_method);
}

void GodotCSXScript::get_script_method_list(List<MethodInfo> *p_methods) const {
    for (const char *method : { "_init", "_ready", "_process", "_notification" }) {
        p_methods->push_back(get_method_info(method));
    }
}

void GodotCSXScript::get_script_property_list(List<PropertyInfo> *p_properties) const {
    if (!descriptor) return;
    for (int i = 0; i < descriptor->field_count; i++) {
        const auto &field = script_exports[descriptor->field_offset + i];
        p_properties->push_back(PropertyInfo(field.type, field.name, PROPERTY_HINT_NONE, "",
                PROPERTY_USAGE_DEFAULT | PROPERTY_USAGE_SCRIPT_VARIABLE));
    }
}

bool GodotCSXScript::get_property_default_value(const StringName &p_property, Variant &r_value) const {
    if (!descriptor) return false;
    for (int i = 0; i < descriptor->field_count; i++) {
        const auto &field = script_exports[descriptor->field_offset + i];
        if (p_property == StringName(field.name)) {
            r_value = field.value;
            return true;
        }
    }
    return false;
}

namespace {

struct PropertyList {
    GDExtensionPropertyInfo properties[script_export_count] = {};
    StringName names[script_export_count];
    StringName class_name;
    String hint;
    uint32_t count = 0;

    explicit PropertyList(const ScriptDescriptor *p_descriptor) {
        if (!p_descriptor) return;
        count = static_cast<uint32_t>(p_descriptor->field_count);
        for (int index = 0; index < p_descriptor->field_count; index++) {
            const auto &field = script_exports[p_descriptor->field_offset + index];
            names[index] = field.name;
            properties[index] = {
                static_cast<GDExtensionVariantType>(field.type),
                &names[index],
                &class_name,
                PROPERTY_HINT_NONE,
                &hint,
                PROPERTY_USAGE_DEFAULT | PROPERTY_USAGE_SCRIPT_VARIABLE
            };
        }
    }
};

struct MethodList {
    GDExtensionMethodInfo methods[4] = {};
    StringName names[4] = { "_init", "_ready", "_process", "_notification" };
    StringName argument_names[2] = { "delta", "what" };
    StringName empty_name;
    String hint;
    GDExtensionPropertyInfo arguments[2] = {};

    MethodList() {
        arguments[0] = { GDEXTENSION_VARIANT_TYPE_FLOAT, &argument_names[0], &empty_name, PROPERTY_HINT_NONE, &hint, PROPERTY_USAGE_DEFAULT };
        arguments[1] = { GDEXTENSION_VARIANT_TYPE_INT, &argument_names[1], &empty_name, PROPERTY_HINT_NONE, &hint, PROPERTY_USAGE_DEFAULT };
        for (int i = 0; i < 4; i++) {
            methods[i].name = &names[i];
            methods[i].return_value = { GDEXTENSION_VARIANT_TYPE_NIL, &empty_name, &empty_name, PROPERTY_HINT_NONE, &hint, PROPERTY_USAGE_DEFAULT };
            methods[i].flags = GDEXTENSION_METHOD_FLAG_NORMAL;
            methods[i].id = i;
        }
        methods[2].argument_count = 1;
        methods[2].arguments = &arguments[0];
        methods[3].argument_count = 1;
        methods[3].arguments = &arguments[1];
    }
};

GodotCSXScript::InstanceData *script_data(void *p_data) {
    return static_cast<GodotCSXScript::InstanceData *>(p_data);
}

GDExtensionBool script_set(void *p_data, GDExtensionConstStringNamePtr p_name, GDExtensionConstVariantPtr p_value) {
    auto *data = script_data(p_data);
    const ScriptDescriptor *desc = data->descriptor;
    if (!desc) return false;
    const StringName &name = *static_cast<const StringName *>(p_name);
    const Variant &value = *static_cast<const Variant *>(p_value);
    for (int local_index = 0; local_index < desc->field_count; local_index++) {
        const auto &field = script_exports[desc->field_offset + local_index];
        if (name != StringName(field.name)) continue;

        if (field.type == Variant::BOOL) {
            if (value.get_type() != Variant::BOOL) return false;
            uint8_t ok = GodotCSXScript::managed_set(data->managed, local_index, GODOTCSX_VALUE_BOOL,
                    bool(value) ? 1 : 0, 0.0, nullptr, nullptr, 0);
            if (ok) GodotCSXScript::set_call_count++;
            else GodotCSXScript::set_error_count++;
            return ok;
        }
        if (field.type == Variant::INT) {
            if (value.get_type() != Variant::INT) return false;
            const int64_t raw = value;
            if (raw < INT32_MIN || raw > INT32_MAX) return false;
            uint8_t ok = GodotCSXScript::managed_set(data->managed, local_index, GODOTCSX_VALUE_INT,
                    raw, 0.0, nullptr, nullptr, 0);
            if (ok) GodotCSXScript::set_call_count++;
            else GodotCSXScript::set_error_count++;
            return ok;
        }
        if (field.type == Variant::FLOAT) {
            if (value.get_type() != Variant::FLOAT && value.get_type() != Variant::INT) return false;
            const double raw = double(value);
            if (!std::isfinite(raw)) return false;
            uint8_t ok = GodotCSXScript::managed_set(data->managed, local_index, GODOTCSX_VALUE_FLOAT,
                    0, raw, nullptr, nullptr, 0);
            if (ok) GodotCSXScript::set_call_count++;
            else GodotCSXScript::set_error_count++;
            return ok;
        }
        if (field.type == Variant::STRING) {
            if (value.get_type() != Variant::STRING) return false;
            CharString text = String(value).utf8();
            uint8_t ok = GodotCSXScript::managed_set(data->managed, local_index, GODOTCSX_VALUE_STRING,
                    0, 0.0, nullptr, text.get_data(), text.length());
            if (ok) GodotCSXScript::set_call_count++;
            else GodotCSXScript::set_error_count++;
            return ok;
        }
        if (field.type == Variant::VECTOR2) {
            if (value.get_type() != Variant::VECTOR2) return false;
            const Vector2 v = value;
            if (!std::isfinite(v.x) || !std::isfinite(v.y)) return false;
            const float vec4[4] = { v.x, v.y, 0.0f, 0.0f };
            uint8_t ok = GodotCSXScript::managed_set(data->managed, local_index, GODOTCSX_VALUE_VECTOR2,
                    0, 0.0, vec4, nullptr, 0);
            if (ok) GodotCSXScript::set_call_count++;
            else GodotCSXScript::set_error_count++;
            return ok;
        }
        if (field.type == Variant::COLOR) {
            if (value.get_type() != Variant::COLOR) return false;
            const Color c = value;
            if (!std::isfinite(c.r) || !std::isfinite(c.g) || !std::isfinite(c.b) || !std::isfinite(c.a)) return false;
            const float vec4[4] = { c.r, c.g, c.b, c.a };
            uint8_t ok = GodotCSXScript::managed_set(data->managed, local_index, GODOTCSX_VALUE_COLOR,
                    0, 0.0, vec4, nullptr, 0);
            if (ok) GodotCSXScript::set_call_count++;
            else GodotCSXScript::set_error_count++;
            return ok;
        }
        return false;
    }
    return false;
}

GDExtensionBool script_get(void *p_data, GDExtensionConstStringNamePtr p_name, GDExtensionVariantPtr r_value) {
    auto *data = script_data(p_data);
    const ScriptDescriptor *desc = data->descriptor;
    if (!desc) return false;
    const StringName &name = *static_cast<const StringName *>(p_name);
    for (int local_index = 0; local_index < desc->field_count; local_index++) {
        const auto &field = script_exports[desc->field_offset + local_index];
        if (name != StringName(field.name)) continue;

        int32_t value_kind = 0;
        int64_t int_value = 0;
        double float_value = 0.0;
        float vec4[4] = { 0.0f, 0.0f, 0.0f, 0.0f };
        int32_t length = GodotCSXScript::managed_get(data->managed, local_index,
                &value_kind, &int_value, &float_value, vec4, nullptr, 0);
        if (length < 0) return false;

        if (field.type == Variant::BOOL) {
            if (value_kind != GODOTCSX_VALUE_BOOL) return false;
            *static_cast<Variant *>(r_value) = (int_value != 0);
            GodotCSXScript::get_call_count++;
            return true;
        }
        if (field.type == Variant::INT) {
            if (value_kind != GODOTCSX_VALUE_INT) return false;
            *static_cast<Variant *>(r_value) = int_value;
            GodotCSXScript::get_call_count++;
            return true;
        }
        if (field.type == Variant::FLOAT) {
            if (value_kind != GODOTCSX_VALUE_FLOAT) return false;
            *static_cast<Variant *>(r_value) = float_value;
            GodotCSXScript::get_call_count++;
            return true;
        }
        if (field.type == Variant::VECTOR2) {
            if (value_kind != GODOTCSX_VALUE_VECTOR2) return false;
            *static_cast<Variant *>(r_value) = Vector2(vec4[0], vec4[1]);
            GodotCSXScript::get_call_count++;
            return true;
        }
        if (field.type == Variant::COLOR) {
            if (value_kind != GODOTCSX_VALUE_COLOR) return false;
            *static_cast<Variant *>(r_value) = Color(vec4[0], vec4[1], vec4[2], vec4[3]);
            GodotCSXScript::get_call_count++;
            return true;
        }
        if (field.type == Variant::STRING) {
            if (value_kind != GODOTCSX_VALUE_STRING) return false;
            PackedByteArray bytes;
            bytes.resize(length + 1);
            int32_t second_kind = 0;
            int32_t written = GodotCSXScript::managed_get(data->managed, local_index,
                    &second_kind, &int_value, &float_value, vec4, reinterpret_cast<char *>(bytes.ptrw()), length);
            if (written != length || second_kind != GODOTCSX_VALUE_STRING) return false;
            bytes.set(length, 0);
            *static_cast<Variant *>(r_value) = String::utf8(reinterpret_cast<const char *>(bytes.ptr()), length);
            GodotCSXScript::get_call_count++;
            return true;
        }
        return false;
    }
    return false;
}

const GDExtensionPropertyInfo *script_get_property_list(void *p_data, uint32_t *r_count) {
    auto *list = memnew(PropertyList(script_data(p_data)->descriptor));
    *r_count = list->count;
    return list->properties;
}

void script_free_property_list(void *, const GDExtensionPropertyInfo *p_list, uint32_t) {
    memdelete(reinterpret_cast<PropertyList *>(const_cast<GDExtensionPropertyInfo *>(p_list)));
}

GDExtensionVariantType script_get_property_type(void *p_data, GDExtensionConstStringNamePtr p_name, GDExtensionBool *r_valid) {
    const ScriptDescriptor *desc = script_data(p_data)->descriptor;
    if (!desc) {
        *r_valid = false;
        return GDEXTENSION_VARIANT_TYPE_NIL;
    }
    const StringName &name = *static_cast<const StringName *>(p_name);
    for (int i = 0; i < desc->field_count; i++) {
        const auto &field = script_exports[desc->field_offset + i];
        if (name != StringName(field.name)) continue;
        *r_valid = true;
        return static_cast<GDExtensionVariantType>(field.type);
    }
    *r_valid = false;
    return GDEXTENSION_VARIANT_TYPE_NIL;
}

GDExtensionBool script_can_revert(void *p_data, GDExtensionConstStringNamePtr p_name) {
    Variant value;
    return script_data(p_data)->script->get_property_default_value(*static_cast<const StringName *>(p_name), value);
}

GDExtensionBool script_get_revert(void *p_data, GDExtensionConstStringNamePtr p_name, GDExtensionVariantPtr r_value) {
    return script_data(p_data)->script->get_property_default_value(*static_cast<const StringName *>(p_name), *static_cast<Variant *>(r_value));
}

GDExtensionObjectPtr script_get_owner(void *p_data) { return script_data(p_data)->owner; }

const GDExtensionMethodInfo *script_get_method_list(void *, uint32_t *r_count) {
    auto *list = memnew(MethodList);
    *r_count = 4;
    return list->methods;
}

void script_free_method_list(void *, const GDExtensionMethodInfo *p_list, uint32_t) {
    memdelete(reinterpret_cast<MethodList *>(const_cast<GDExtensionMethodInfo *>(p_list)));
}

GDExtensionInt script_argument_count(void *p_data, GDExtensionConstStringNamePtr p_name, GDExtensionBool *r_valid) {
    const StringName &name = *static_cast<const StringName *>(p_name);
    *r_valid = script_data(p_data)->script->has_method(name);
    return name == StringName("_process") || name == StringName("_notification") ? 1 : 0;
}

GDExtensionBool script_has_method(void *p_data, GDExtensionConstStringNamePtr p_name) {
    return script_data(p_data)->script->has_method(*static_cast<const StringName *>(p_name));
}

void script_call(void *p_data, GDExtensionConstStringNamePtr p_method, const GDExtensionConstVariantPtr *p_args, GDExtensionInt p_count,
        GDExtensionVariantPtr r_value, GDExtensionCallError *r_error) {
    auto *data = script_data(p_data);
    const StringName &method = *static_cast<const StringName *>(p_method);
    *static_cast<Variant *>(r_value) = Variant();
    *r_error = { GDEXTENSION_CALL_ERROR_INVALID_METHOD, 0, 0 };
    if (!data->script->has_method(method)) return;
    const bool has_argument = method == StringName("_process") || method == StringName("_notification");
    const int expected_count = has_argument ? 1 : 0;
    if (p_count != expected_count) {
        r_error->error = p_count < expected_count ? GDEXTENSION_CALL_ERROR_TOO_FEW_ARGUMENTS : GDEXTENSION_CALL_ERROR_TOO_MANY_ARGUMENTS;
        r_error->expected = expected_count;
        return;
    }
    double argument = 0;
    if (has_argument) {
        const Variant &value = *static_cast<const Variant *>(p_args[0]);
        const Variant::Type expected_type = method == StringName("_process") ? Variant::FLOAT : Variant::INT;
        if (value.get_type() != expected_type && !(expected_type == Variant::FLOAT && value.get_type() == Variant::INT)) {
            r_error->error = GDEXTENSION_CALL_ERROR_INVALID_ARGUMENT;
            r_error->expected = expected_type;
            return;
        }
        argument = (double)value;
    }
    int32_t id = 0;
    if (method == StringName("_ready")) id = 1;
    else if (method == StringName("_process")) id = 2;
    else if (method == StringName("_notification")) id = 3;
    if (GodotCSXScript::managed_call(data->managed, id, argument)) {
        GodotCSXScript::call_call_count++;
        r_error->error = GDEXTENSION_CALL_OK;
    } else {
        GodotCSXScript::call_error_count++;
    }
}

void script_notification(void *p_data, int32_t p_what, GDExtensionBool p_reversed) {
    // Node already invokes _ready and _process via call_func before forwarding
    // the corresponding notification to the ScriptInstance.
    GodotCSXScript::notification_call_count++;
    GodotCSXScript::managed_notification(script_data(p_data)->managed, p_what, p_reversed);
}

void script_to_string(void *p_data, GDExtensionBool *r_valid, GDExtensionStringPtr r_value) {
    const ScriptDescriptor *desc = script_data(p_data)->descriptor;
    *r_valid = desc != nullptr;
    *static_cast<String *>(r_value) = desc ? String(desc->class_name) : String("GodotCSXScript");
}

GDExtensionBool script_unref(void *) { return true; }
GDExtensionObjectPtr script_get_script(void *p_data) { return script_data(p_data)->script.ptr(); }
GDExtensionScriptLanguagePtr script_get_language(void *) { return nullptr; }

void script_free(void *p_data) {
    auto *data = script_data(p_data);
    GodotCSXScript::managed_free(data->managed);
    GodotCSXScript::free_call_count++;
    memdelete(data);
}

const GDExtensionScriptInstanceInfo3 *script_info() {
    static const GDExtensionScriptInstanceInfo3 info = [] {
        GDExtensionScriptInstanceInfo3 result = {};
        result.set_func = script_set;
        result.get_func = script_get;
        result.get_property_list_func = script_get_property_list;
        result.free_property_list_func = script_free_property_list;
        result.property_can_revert_func = script_can_revert;
        result.property_get_revert_func = script_get_revert;
        result.get_owner_func = script_get_owner;
        result.get_property_type_func = script_get_property_type;
        result.get_method_list_func = script_get_method_list;
        result.free_method_list_func = script_free_method_list;
        result.has_method_func = script_has_method;
        result.get_method_argument_count_func = script_argument_count;
        result.call_func = script_call;
        result.notification_func = script_notification;
        result.to_string_func = script_to_string;
        result.refcount_decremented_func = script_unref;
        result.get_script_func = script_get_script;
        result.get_language_func = script_get_language;
        result.free_func = script_free;
        return result;
    }();
    return &info;
}

} // namespace

ScriptInstance *GodotCSXScript::instance_create(Object *p_owner) {
    if (!can_instantiate() || !descriptor || !p_owner || !p_owner->is_class(descriptor->base_type)) {
        return nullptr;
    }
    auto *data = memnew(InstanceData);
    data->owner = p_owner;
    data->script = Ref<GodotCSXScript>(this);
    data->descriptor = descriptor;
    data->managed = managed_create(descriptor->script_id, p_owner);
    if (!data->managed) {
        memdelete(data);
        return nullptr;
    }
    create_call_count++;
    auto create = reinterpret_cast<GDExtensionInterfaceScriptInstanceCreate3>(
            GDExtension::get_interface_function("script_instance_create3"));
    if (!create) {
        script_free(data);
        return nullptr;
    }
    auto *instance = static_cast<ScriptInstance *>(create(script_info(), data));
    if (!instance) {
        script_free(data);
        return nullptr;
    }
    Callable::CallError error;
    instance->callp("_init", nullptr, 0, error);
    if (error.error != Callable::CallError::CALL_OK) {
        memdelete(instance);
        return nullptr;
    }
    return instance;
}

bool GodotCSXScript::instance_has(const Object *p_owner) const {
    return p_owner && p_owner->get_script_instance() && p_owner->get_script_instance()->get_script().ptr() == this;
}
