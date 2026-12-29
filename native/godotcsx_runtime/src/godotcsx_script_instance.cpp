#include "godotcsx_script_instance.h"
#include "godotcsx_bridge_impl.h"
#include "godotcsx_coreclr_host.h"
#include "godotcsx_script_language.h"

#include <godot_cpp/classes/global_constants.hpp>
#include <godot_cpp/godot.hpp>
#include <godot_cpp/variant/string.hpp>
#include <godot_cpp/variant/string_name.hpp>
#include <godot_cpp/variant/utility_functions.hpp>
#include <godot_cpp/variant/variant.hpp>

#include <algorithm>
#include <mutex>
#include <vector>

namespace godot {

namespace {

std::mutex g_active_instances_mutex;
std::vector<GodotCSXScriptInstance *> g_active_instances;

struct AllocatedPropertyList {
    std::vector<GDExtensionPropertyInfo> infos;
    std::vector<StringName> names;
    std::vector<StringName> class_names;
    std::vector<String> hint_strings;
};

std::mutex g_prop_lists_mutex;
std::vector<AllocatedPropertyList *> g_prop_lists;

GDExtensionBool si_set_func(GDExtensionScriptInstanceDataPtr p_instance, GDExtensionConstStringNamePtr p_name, GDExtensionConstVariantPtr p_value) {
    auto *inst = static_cast<GodotCSXScriptInstance *>(p_instance);
    const GodotCSXManagedExports *exports = godotcsx_get_active_managed_exports();
    if (inst == nullptr || inst->managed_handle == 0 || exports == nullptr || exports->set_property == nullptr) {
        return 0;
    }
    const StringName *sn = reinterpret_cast<const StringName *>(p_name);
    CharString utf8 = String(*sn).utf8();
    return exports->set_property(inst->managed_handle, utf8.get_data(), p_value);
}

GDExtensionBool si_get_func(GDExtensionScriptInstanceDataPtr p_instance, GDExtensionConstStringNamePtr p_name, GDExtensionVariantPtr r_ret) {
    auto *inst = static_cast<GodotCSXScriptInstance *>(p_instance);
    const GodotCSXManagedExports *exports = godotcsx_get_active_managed_exports();
    if (inst == nullptr || inst->managed_handle == 0 || exports == nullptr || exports->get_property == nullptr) {
        return 0;
    }
    const StringName *sn = reinterpret_cast<const StringName *>(p_name);
    CharString utf8 = String(*sn).utf8();
    return exports->get_property(inst->managed_handle, utf8.get_data(), r_ret);
}

const GDExtensionPropertyInfo *si_get_property_list_func(GDExtensionScriptInstanceDataPtr p_instance, uint32_t *r_count) {
    auto *inst = static_cast<GodotCSXScriptInstance *>(p_instance);
    if (r_count != nullptr) *r_count = 0;
    if (inst == nullptr || !inst->script.is_valid()) return nullptr;

    GodotCSXScriptMeta meta = inst->script->get_current_metadata();
    if (meta.exports.empty()) return nullptr;

    auto *alloc = new AllocatedPropertyList();
    const size_t n = meta.exports.size();
    alloc->infos.resize(n);
    alloc->names.resize(n);
    alloc->class_names.resize(n);
    alloc->hint_strings.resize(n);

    for (size_t i = 0; i < n; ++i) {
        const auto &ex = meta.exports[i];
        alloc->names[i] = ex.name;
        alloc->class_names[i] = ex.variant_type == Variant::OBJECT ? StringName(ex.hint_string) : StringName();
        alloc->hint_strings[i] = ex.hint_string;

        GDExtensionPropertyInfo &pi = alloc->infos[i];
        pi.type = static_cast<GDExtensionVariantType>(ex.variant_type);
        pi.name = alloc->names[i]._native_ptr();
        pi.class_name = alloc->class_names[i]._native_ptr();
        pi.hint = static_cast<uint32_t>(ex.hint);
        pi.hint_string = alloc->hint_strings[i]._native_ptr();
        pi.usage = static_cast<uint32_t>(PROPERTY_USAGE_DEFAULT | PROPERTY_USAGE_SCRIPT_VARIABLE);
    }

    {
        std::lock_guard<std::mutex> lock(g_prop_lists_mutex);
        g_prop_lists.push_back(alloc);
    }
    if (r_count != nullptr) *r_count = static_cast<uint32_t>(n);
    return alloc->infos.data();
}

void si_free_property_list_func(GDExtensionScriptInstanceDataPtr, const GDExtensionPropertyInfo *p_list, uint32_t) {
    if (p_list == nullptr) return;
    std::lock_guard<std::mutex> lock(g_prop_lists_mutex);
    for (auto it = g_prop_lists.begin(); it != g_prop_lists.end(); ++it) {
        if ((*it)->infos.data() == p_list) {
            delete *it;
            g_prop_lists.erase(it);
            return;
        }
    }
}

GDExtensionBool si_property_can_revert_func(GDExtensionScriptInstanceDataPtr p_instance, GDExtensionConstStringNamePtr p_name) {
    auto *inst = static_cast<GodotCSXScriptInstance *>(p_instance);
    if (inst == nullptr || !inst->script.is_valid()) return 0;
    const StringName *sn = reinterpret_cast<const StringName *>(p_name);
    return inst->script->_has_property_default_value(*sn) ? 1 : 0;
}

GDExtensionBool si_property_get_revert_func(GDExtensionScriptInstanceDataPtr p_instance, GDExtensionConstStringNamePtr p_name, GDExtensionVariantPtr r_ret) {
    auto *inst = static_cast<GodotCSXScriptInstance *>(p_instance);
    if (inst == nullptr || !inst->script.is_valid() || r_ret == nullptr) return 0;
    const StringName *sn = reinterpret_cast<const StringName *>(p_name);
    if (!inst->script->_has_property_default_value(*sn)) return 0;
    Variant def = inst->script->_get_property_default_value(*sn);
    *reinterpret_cast<Variant *>(r_ret) = def;
    return 1;
}

GDExtensionObjectPtr si_get_owner_func(GDExtensionScriptInstanceDataPtr p_instance) {
    auto *inst = static_cast<GodotCSXScriptInstance *>(p_instance);
    return inst != nullptr ? inst->owner_raw_ptr : nullptr;
}

GDExtensionVariantType si_get_property_type_func(GDExtensionScriptInstanceDataPtr p_instance, GDExtensionConstStringNamePtr p_name, GDExtensionBool *r_is_valid) {
    if (r_is_valid != nullptr) *r_is_valid = 0;
    auto *inst = static_cast<GodotCSXScriptInstance *>(p_instance);
    if (inst == nullptr || !inst->script.is_valid()) return GDEXTENSION_VARIANT_TYPE_NIL;
    const StringName *sn = reinterpret_cast<const StringName *>(p_name);
    GodotCSXScriptMeta meta = inst->script->get_current_metadata();
    for (const auto &ex : meta.exports) {
        if (ex.name == *sn) {
            if (r_is_valid != nullptr) *r_is_valid = 1;
            return static_cast<GDExtensionVariantType>(ex.variant_type);
        }
    }
    return GDEXTENSION_VARIANT_TYPE_NIL;
}

GDExtensionBool si_has_method_func(GDExtensionScriptInstanceDataPtr p_instance, GDExtensionConstStringNamePtr p_name) {
    auto *inst = static_cast<GodotCSXScriptInstance *>(p_instance);
    const GodotCSXManagedExports *exports = godotcsx_get_active_managed_exports();
    if (inst == nullptr || inst->managed_handle == 0 || exports == nullptr || exports->has_method == nullptr) {
        return 0;
    }
    const StringName *sn = reinterpret_cast<const StringName *>(p_name);
    CharString utf8 = String(*sn).utf8();
    return exports->has_method(inst->managed_handle, utf8.get_data());
}

void si_call_func(GDExtensionScriptInstanceDataPtr p_self, GDExtensionConstStringNamePtr p_method, const GDExtensionConstVariantPtr *p_args, GDExtensionInt p_argument_count, GDExtensionVariantPtr r_return, GDExtensionCallError *r_error) {
    auto *inst = static_cast<GodotCSXScriptInstance *>(p_self);
    const GodotCSXManagedExports *exports = godotcsx_get_active_managed_exports();
    if (inst == nullptr || inst->managed_handle == 0 || exports == nullptr || exports->call_method == nullptr) {
        if (r_error != nullptr) r_error->error = GDEXTENSION_CALL_ERROR_INVALID_METHOD;
        return;
    }

    const StringName *sn = reinterpret_cast<const StringName *>(p_method);
    CharString utf8 = String(*sn).utf8();
    uint8_t ok = exports->call_method(
        inst->managed_handle,
        utf8.get_data(),
        reinterpret_cast<const void *const *>(p_args),
        static_cast<int32_t>(p_argument_count),
        r_return);

    if (r_error != nullptr) {
        r_error->error = ok != 0 ? GDEXTENSION_CALL_OK : GDEXTENSION_CALL_ERROR_INVALID_METHOD;
        r_error->argument = 0;
        r_error->expected = 0;
    }
}

void si_notification_func(GDExtensionScriptInstanceDataPtr p_instance, int32_t p_what, GDExtensionBool p_reversed) {
    auto *inst = static_cast<GodotCSXScriptInstance *>(p_instance);
    const GodotCSXManagedExports *exports = godotcsx_get_active_managed_exports();
    if (inst == nullptr || inst->managed_handle == 0 || exports == nullptr || exports->notification == nullptr) {
        return;
    }
    exports->notification(inst->managed_handle, p_what, p_reversed ? 1 : 0);
}

void si_to_string_func(GDExtensionScriptInstanceDataPtr p_instance, GDExtensionBool *r_is_valid, GDExtensionStringPtr r_out) {
    auto *inst = static_cast<GodotCSXScriptInstance *>(p_instance);
    if (r_is_valid != nullptr) *r_is_valid = 1;
    if (r_out != nullptr) {
        String label = inst != nullptr && inst->script.is_valid()
            ? String("<GodotCSX:") + inst->script->get_source_path() + String(">")
            : String("<GodotCSXInstance>");
        *reinterpret_cast<String *>(r_out) = label;
    }
}

void si_refcount_incremented_func(GDExtensionScriptInstanceDataPtr) {}
GDExtensionBool si_refcount_decremented_func(GDExtensionScriptInstanceDataPtr) { return 1; }

GDExtensionObjectPtr si_get_script_func(GDExtensionScriptInstanceDataPtr p_instance) {
    auto *inst = static_cast<GodotCSXScriptInstance *>(p_instance);
    return (inst != nullptr && inst->script.is_valid()) ? inst->script->_owner : nullptr;
}

GDExtensionBool si_is_placeholder_func(GDExtensionScriptInstanceDataPtr) { return 0; }

GDExtensionScriptLanguagePtr si_get_language_func(GDExtensionScriptInstanceDataPtr) {
    GodotCSXScriptLanguage *lang = GodotCSXScriptLanguage::get_singleton();
    return lang != nullptr ? lang->_owner : nullptr;
}

void si_free_func(GDExtensionScriptInstanceDataPtr p_instance) {
    auto *inst = static_cast<GodotCSXScriptInstance *>(p_instance);
    delete inst;
}

GDExtensionScriptInstanceInfo3 make_script_instance_info() {
    GDExtensionScriptInstanceInfo3 info{};
    info.set_func = si_set_func;
    info.get_func = si_get_func;
    info.get_property_list_func = si_get_property_list_func;
    info.free_property_list_func = si_free_property_list_func;
    info.property_can_revert_func = si_property_can_revert_func;
    info.property_get_revert_func = si_property_get_revert_func;
    info.get_owner_func = si_get_owner_func;
    info.get_property_type_func = si_get_property_type_func;
    info.has_method_func = si_has_method_func;
    info.call_func = si_call_func;
    info.notification_func = si_notification_func;
    info.to_string_func = si_to_string_func;
    info.refcount_incremented_func = si_refcount_incremented_func;
    info.refcount_decremented_func = si_refcount_decremented_func;
    info.get_script_func = si_get_script_func;
    info.is_placeholder_func = si_is_placeholder_func;
    info.get_language_func = si_get_language_func;
    info.free_func = si_free_func;
    return info;
}

} // namespace

GodotCSXScriptInstance::GodotCSXScriptInstance(Object *p_owner, Ref<GodotCSXScript> p_script, intptr_t p_managed_handle, uint64_t p_owner_instance_id)
    : owner(p_owner),
      owner_raw_ptr(p_owner != nullptr ? p_owner->_owner : nullptr),
      owner_instance_id(p_owner_instance_id),
      script(std::move(p_script)),
      managed_handle(p_managed_handle) {
    godotcsx_register_script_instance_handle(owner_instance_id, managed_handle);
    std::lock_guard<std::mutex> lock(g_active_instances_mutex);
    g_active_instances.push_back(this);
}

GodotCSXScriptInstance::~GodotCSXScriptInstance() {
    {
        std::lock_guard<std::mutex> lock(g_active_instances_mutex);
        auto it = std::find(g_active_instances.begin(), g_active_instances.end(), this);
        if (it != g_active_instances.end()) {
            g_active_instances.erase(it);
        }
    }
    godotcsx_unregister_script_instance_handle(owner_instance_id);
    if (managed_handle != 0) {
        const GodotCSXManagedExports *exports = godotcsx_get_active_managed_exports();
        if (exports != nullptr && exports->free_script_instance != nullptr) {
            exports->free_script_instance(managed_handle);
        }
        managed_handle = 0;
    }
}

void *GodotCSXScriptInstance::create(Object *owner, GodotCSXScript *script) {
    if (owner == nullptr || script == nullptr) return nullptr;

    GodotCSXCoreClrHost &host = GodotCSXCoreClrHost::instance();
    if (!host.ensure_initialized()) {
        UtilityFunctions::printerr("[GodotCSX] Cannot instantiate script: CoreCLR host failed to initialize.");
        return nullptr;
    }

    const GodotCSXManagedExports *exports = host.exports();
    if (exports == nullptr || exports->create_script_instance == nullptr) {
        return nullptr;
    }

    GodotCSXScriptMeta meta = script->get_current_metadata();
    CharString res_utf8 = script->get_source_path().utf8();
    CharString type_utf8 = meta.full_type_name.utf8();

    intptr_t handle = exports->create_script_instance(res_utf8.get_data(), type_utf8.get_data(), owner->_owner);
    if (handle == 0) {
        UtilityFunctions::printerr(String("[GodotCSX] Managed CreateScriptInstance returned 0 for ") + script->get_source_path());
        return nullptr;
    }

    uint64_t obj_id = static_cast<uint64_t>(gdextension_interface::object_get_instance_id(owner->_owner));
    Ref<GodotCSXScript> script_ref(script);
    auto *inst = new GodotCSXScriptInstance(owner, std::move(script_ref), handle, obj_id);

    static const GDExtensionScriptInstanceInfo3 s_info = make_script_instance_info();
    return gdextension_interface::script_instance_create3(&s_info, inst);
}

int32_t GodotCSXScriptInstance::refresh_all_handles_after_hmr() {
    const GodotCSXManagedExports *exports = godotcsx_get_active_managed_exports();
    if (exports == nullptr || exports->get_instance_handle_for_owner == nullptr) return 0;

    std::lock_guard<std::mutex> lock(g_active_instances_mutex);
    int32_t refreshed = 0;
    for (GodotCSXScriptInstance *inst : g_active_instances) {
        if (inst == nullptr || inst->owner_raw_ptr == nullptr) continue;
        intptr_t updated = exports->get_instance_handle_for_owner(inst->owner_raw_ptr);
        if (updated != 0) {
            inst->managed_handle = updated;
            godotcsx_update_script_instance_handle(inst->owner_instance_id, updated);
            ++refreshed;
        }
    }
    return refreshed;
}

int32_t GodotCSXScriptInstance::get_active_count() {
    std::lock_guard<std::mutex> lock(g_active_instances_mutex);
    return static_cast<int32_t>(g_active_instances.size());
}

} // namespace godot
