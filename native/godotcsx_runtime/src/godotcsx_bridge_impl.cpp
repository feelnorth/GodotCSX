#include "godotcsx_bridge_impl.h"

#include <gdextension_interface.h>
#include <godot_cpp/classes/class_db_singleton.hpp>
#include <godot_cpp/classes/file_access.hpp>
#include <godot_cpp/classes/project_settings.hpp>
#include <godot_cpp/godot.hpp>
#include <godot_cpp/variant/array.hpp>
#include <godot_cpp/variant/basis.hpp>
#include <godot_cpp/variant/callable.hpp>
#include <godot_cpp/variant/dictionary.hpp>
#include <godot_cpp/variant/node_path.hpp>
#include <godot_cpp/variant/packed_byte_array.hpp>
#include <godot_cpp/variant/packed_color_array.hpp>
#include <godot_cpp/variant/packed_float32_array.hpp>
#include <godot_cpp/variant/packed_float64_array.hpp>
#include <godot_cpp/variant/packed_int32_array.hpp>
#include <godot_cpp/variant/packed_int64_array.hpp>
#include <godot_cpp/variant/packed_string_array.hpp>
#include <godot_cpp/variant/packed_vector2_array.hpp>
#include <godot_cpp/variant/packed_vector3_array.hpp>
#include <godot_cpp/variant/packed_vector4_array.hpp>
#include <godot_cpp/variant/signal.hpp>
#include <godot_cpp/variant/string.hpp>
#include <godot_cpp/variant/string_name.hpp>
#include <godot_cpp/variant/transform3d.hpp>
#include <godot_cpp/variant/utility_functions.hpp>
#include <godot_cpp/variant/variant.hpp>

#include <cstdio>
#include <cstring>
#include <mutex>
#include <new>
#include <unordered_map>

namespace godot {

static_assert(sizeof(String) == sizeof(void *), "godot::String size mismatch with NativeString");
static_assert(sizeof(StringName) == sizeof(void *), "godot::StringName size mismatch with NativeStringName");
static_assert(sizeof(NodePath) == sizeof(void *), "godot::NodePath size mismatch with NativeNodePath");
static_assert(sizeof(Array) == sizeof(void *), "godot::Array size mismatch with NativeArray");
static_assert(sizeof(Dictionary) == sizeof(void *), "godot::Dictionary size mismatch with NativeDictionary");
static_assert(sizeof(Callable) == 16, "godot::Callable size mismatch with NativeCallable");
static_assert(sizeof(Signal) == 16, "godot::Signal size mismatch with NativeSignal");
static_assert(sizeof(Variant) == 24, "godot::Variant size mismatch with NativeVariant");
static_assert(sizeof(Basis) == 36, "godot::Basis size mismatch");
static_assert(sizeof(Transform3D) == 48, "godot::Transform3D size mismatch");

namespace {

std::mutex g_handle_map_mutex;
std::unordered_map<uint64_t, intptr_t> g_instance_id_to_gc_handle;
const GodotCSXManagedExports *g_managed_exports = nullptr;
void *g_library_ptr = nullptr;

GDExtensionMethodBindPtr g_mb_rc_get_count = nullptr;
GDExtensionMethodBindPtr g_mb_rc_init_ref = nullptr;
GDExtensionMethodBindPtr g_mb_rc_reference = nullptr;
GDExtensionMethodBindPtr g_mb_rc_unreference = nullptr;

void ensure_refcounted_binds() {
    if (g_mb_rc_reference != nullptr) return;
    StringName cls("RefCounted");
    StringName m_get("get_reference_count");
    StringName m_init("init_ref");
    StringName m_ref("reference");
    StringName m_unref("unreference");
    g_mb_rc_get_count = gdextension_interface::classdb_get_method_bind(cls._native_ptr(), m_get._native_ptr(), 3905245786LL);
    g_mb_rc_init_ref = gdextension_interface::classdb_get_method_bind(cls._native_ptr(), m_init._native_ptr(), 2240911060LL);
    g_mb_rc_reference = gdextension_interface::classdb_get_method_bind(cls._native_ptr(), m_ref._native_ptr(), 2240911060LL);
    g_mb_rc_unreference = gdextension_interface::classdb_get_method_bind(cls._native_ptr(), m_unref._native_ptr(), 2240911060LL);
}

int32_t copy_utf8_out(const CharString &utf8, char *out_buf, int32_t capacity) {
    const int32_t len = static_cast<int32_t>(utf8.length());
    if (out_buf != nullptr && capacity > 0 && len > 0) {
        const int32_t to_copy = len < capacity ? len : capacity;
        std::memcpy(out_buf, utf8.get_data(), static_cast<size_t>(to_copy));
    }
    return len;
}

void *bridge_classdb_construct_object(const char *class_name_utf8) {
    if (class_name_utf8 == nullptr) return nullptr;
    StringName sn(class_name_utf8);
    return gdextension_interface::classdb_construct_object2(sn._native_ptr());
}

void *bridge_classdb_get_method_bind(const char *class_name_utf8, const char *method_name_utf8, int64_t hash) {
    if (class_name_utf8 == nullptr || method_name_utf8 == nullptr) return nullptr;
    StringName cls(class_name_utf8);
    StringName mth(method_name_utf8);
    return const_cast<void *>(gdextension_interface::classdb_get_method_bind(cls._native_ptr(), mth._native_ptr(), hash));
}

void *bridge_get_singleton(const char *name_utf8) {
    if (name_utf8 == nullptr) return nullptr;
    StringName sn(name_utf8);
    return gdextension_interface::global_get_singleton(sn._native_ptr());
}

uint8_t bridge_object_is_instance_valid(void *obj_ptr) {
    if (obj_ptr == nullptr) return 0;
    const GDObjectInstanceID id = gdextension_interface::object_get_instance_id(obj_ptr);
    if (id == 0) return 0;
    return gdextension_interface::object_get_instance_from_id(id) == obj_ptr ? 1 : 0;
}

int32_t bridge_object_get_class_name(void *obj_ptr, char *out_utf8, int32_t capacity) {
    if (obj_ptr == nullptr || g_library_ptr == nullptr) return 0;
    StringName out_sn;
    if (!gdextension_interface::object_get_class_name(obj_ptr, g_library_ptr, out_sn._native_ptr())) {
        return 0;
    }
    String s(out_sn);
    return copy_utf8_out(s.utf8(), out_utf8, capacity);
}

uint8_t bridge_classdb_is_parent_class(const char *class_name_utf8, const char *parent_name_utf8) {
    if (class_name_utf8 == nullptr || parent_name_utf8 == nullptr) return 0;
    ClassDBSingleton *cdb = ClassDBSingleton::get_singleton();
    if (cdb == nullptr) return 0;
    return cdb->is_parent_class(StringName(class_name_utf8), StringName(parent_name_utf8)) ? 1 : 0;
}

void bridge_object_destroy(void *obj_ptr) {
    if (obj_ptr != nullptr) {
        gdextension_interface::object_destroy(obj_ptr);
    }
}

uint64_t bridge_object_get_instance_id(void *obj_ptr) {
    if (obj_ptr == nullptr) return 0;
    return static_cast<uint64_t>(gdextension_interface::object_get_instance_id(obj_ptr));
}

void *bridge_object_get_instance_from_id(uint64_t instance_id) {
    if (instance_id == 0) return nullptr;
    return gdextension_interface::object_get_instance_from_id(static_cast<GDObjectInstanceID>(instance_id));
}

intptr_t bridge_object_get_script_instance_handle(void *obj_ptr) {
    if (obj_ptr == nullptr) return 0;
    const uint64_t id = static_cast<uint64_t>(gdextension_interface::object_get_instance_id(obj_ptr));
    if (id == 0) return 0;
    std::lock_guard<std::mutex> lock(g_handle_map_mutex);
    auto it = g_instance_id_to_gc_handle.find(id);
    return it != g_instance_id_to_gc_handle.end() ? it->second : 0;
}

uint8_t bridge_refcounted_reference(void *obj_ptr) {
    if (obj_ptr == nullptr) return 0;
    ensure_refcounted_binds();
    int64_t count = 0;
    if (g_mb_rc_get_count != nullptr) {
        gdextension_interface::object_method_bind_ptrcall(g_mb_rc_get_count, obj_ptr, nullptr, &count);
    }
    uint8_t ok = 0;
    if (count == 0 && g_mb_rc_init_ref != nullptr) {
        gdextension_interface::object_method_bind_ptrcall(g_mb_rc_init_ref, obj_ptr, nullptr, &ok);
    } else if (g_mb_rc_reference != nullptr) {
        gdextension_interface::object_method_bind_ptrcall(g_mb_rc_reference, obj_ptr, nullptr, &ok);
    }
    return ok;
}

uint8_t bridge_refcounted_unreference(void *obj_ptr) {
    if (obj_ptr == nullptr) return 0;
    ensure_refcounted_binds();
    uint8_t destroyed = 0;
    if (g_mb_rc_unreference != nullptr) {
        gdextension_interface::object_method_bind_ptrcall(g_mb_rc_unreference, obj_ptr, nullptr, &destroyed);
        if (destroyed != 0) {
            gdextension_interface::object_destroy(obj_ptr);
        }
    }
    return destroyed;
}

void bridge_object_method_bind_ptrcall(void *method_bind, void *obj_ptr, const void *const *args, void *ret) {
    gdextension_interface::object_method_bind_ptrcall(
        static_cast<GDExtensionMethodBindPtr>(method_bind),
        obj_ptr,
        reinterpret_cast<const GDExtensionConstTypePtr *>(args),
        ret);
}

int32_t bridge_object_method_bind_call(void *method_bind, void *obj_ptr, const void *const *variant_args, int64_t arg_count, void *ret_variant, int32_t *out_error) {
    GDExtensionCallError err{};
    gdextension_interface::object_method_bind_call(
        static_cast<GDExtensionMethodBindPtr>(method_bind),
        obj_ptr,
        reinterpret_cast<const GDExtensionConstVariantPtr *>(variant_args),
        arg_count,
        ret_variant,
        &err);
    if (out_error != nullptr) {
        *out_error = static_cast<int32_t>(err.error);
    }
    return static_cast<int32_t>(err.error);
}

void bridge_string_new_utf8(void *dst_string, const char *utf8, int32_t len) {
    String *s = new (dst_string) String();
    if (utf8 != nullptr && len > 0) {
        *s = String::utf8(utf8, len);
    }
}

int32_t bridge_string_to_utf8(const void *src_string, char *out_utf8, int32_t capacity) {
    const String *s = reinterpret_cast<const String *>(src_string);
    return copy_utf8_out(s->utf8(), out_utf8, capacity);
}

void bridge_string_destroy(void *dst_string) {
    reinterpret_cast<String *>(dst_string)->~String();
}

void bridge_string_name_new_utf8(void *dst_sn, const char *utf8, int32_t len) {
    String tmp;
    if (utf8 != nullptr && len > 0) {
        tmp = String::utf8(utf8, len);
    }
    new (dst_sn) StringName(tmp);
}

int32_t bridge_string_name_to_utf8(const void *src_sn, char *out_utf8, int32_t capacity) {
    const StringName *sn = reinterpret_cast<const StringName *>(src_sn);
    String s(*sn);
    return copy_utf8_out(s.utf8(), out_utf8, capacity);
}

void bridge_string_name_destroy(void *dst_sn) {
    reinterpret_cast<StringName *>(dst_sn)->~StringName();
}

void bridge_node_path_new_utf8(void *dst_np, const char *utf8, int32_t len) {
    String tmp;
    if (utf8 != nullptr && len > 0) {
        tmp = String::utf8(utf8, len);
    }
    new (dst_np) NodePath(tmp);
}

int32_t bridge_node_path_to_utf8(const void *src_np, char *out_utf8, int32_t capacity) {
    const NodePath *np = reinterpret_cast<const NodePath *>(src_np);
    String s(*np);
    return copy_utf8_out(s.utf8(), out_utf8, capacity);
}

void bridge_node_path_destroy(void *dst_np) {
    reinterpret_cast<NodePath *>(dst_np)->~NodePath();
}

void bridge_variant_new_nil(void *dst_variant) {
    gdextension_interface::variant_new_nil(dst_variant);
}

void bridge_variant_new_copy(void *dst_variant, const void *src_variant) {
    gdextension_interface::variant_new_copy(dst_variant, src_variant);
}

void bridge_variant_destroy(void *dst_variant) {
    gdextension_interface::variant_destroy(dst_variant);
}

int32_t bridge_variant_get_type(const void *src_variant) {
    return static_cast<int32_t>(gdextension_interface::variant_get_type(src_variant));
}

void bridge_variant_from_type_ptr(int32_t variant_type, void *dst_variant, const void *src_type_ptr) {
    if (variant_type <= 0 || variant_type >= GDEXTENSION_VARIANT_TYPE_VARIANT_MAX || src_type_ptr == nullptr) {
        gdextension_interface::variant_new_nil(dst_variant);
        return;
    }
    auto ctor = gdextension_interface::get_variant_from_type_constructor(static_cast<GDExtensionVariantType>(variant_type));
    if (ctor != nullptr) {
        ctor(dst_variant, const_cast<void *>(src_type_ptr));
    } else {
        gdextension_interface::variant_new_nil(dst_variant);
    }
}

uint8_t bridge_variant_to_type_ptr(int32_t variant_type, const void *src_variant, void *dst_type_ptr) {
    if (variant_type <= 0 || variant_type >= GDEXTENSION_VARIANT_TYPE_VARIANT_MAX || src_variant == nullptr || dst_type_ptr == nullptr) {
        return 0;
    }
    auto conv = gdextension_interface::get_variant_to_type_constructor(static_cast<GDExtensionVariantType>(variant_type));
    if (conv == nullptr) return 0;
    conv(dst_type_ptr, const_cast<void *>(src_variant));
    return 1;
}

struct ManagedCallableUserData {
    int64_t callback_id;
};

void managed_callable_call(void *userdata, const GDExtensionConstVariantPtr *p_args, GDExtensionInt p_arg_count, GDExtensionVariantPtr r_return, GDExtensionCallError *r_error) {
    auto *data = static_cast<ManagedCallableUserData *>(userdata);
    if (r_error != nullptr) {
        r_error->error = GDEXTENSION_CALL_OK;
        r_error->argument = 0;
        r_error->expected = 0;
    }
    const GodotCSXManagedExports *exports = g_managed_exports;
    if (data != nullptr && exports != nullptr && exports->invoke_managed_callable != nullptr) {
        exports->invoke_managed_callable(
            data->callback_id,
            reinterpret_cast<const void *const *>(p_args),
            static_cast<int32_t>(p_arg_count),
            r_return);
    }
}

GDExtensionBool managed_callable_is_valid(void *userdata) {
    return (userdata != nullptr && g_managed_exports != nullptr) ? 1 : 0;
}

void managed_callable_free(void *userdata) {
    auto *data = static_cast<ManagedCallableUserData *>(userdata);
    if (data != nullptr) {
        const GodotCSXManagedExports *exports = g_managed_exports;
        if (exports != nullptr && exports->release_managed_callable != nullptr) {
            exports->release_managed_callable(data->callback_id);
        }
        delete data;
    }
}

uint32_t managed_callable_hash(void *userdata) {
    auto *data = static_cast<ManagedCallableUserData *>(userdata);
    return data != nullptr ? static_cast<uint32_t>(data->callback_id ^ (data->callback_id >> 32)) : 0;
}

GDExtensionBool managed_callable_equal(void *a, void *b) {
    auto *da = static_cast<ManagedCallableUserData *>(a);
    auto *db = static_cast<ManagedCallableUserData *>(b);
    if (da == nullptr || db == nullptr) return da == db ? 1 : 0;
    return da->callback_id == db->callback_id ? 1 : 0;
}

GDExtensionBool managed_callable_less_than(void *a, void *b) {
    auto *da = static_cast<ManagedCallableUserData *>(a);
    auto *db = static_cast<ManagedCallableUserData *>(b);
    if (da == nullptr || db == nullptr) return da < db ? 1 : 0;
    return da->callback_id < db->callback_id ? 1 : 0;
}

void managed_callable_to_string(void *userdata, GDExtensionBool *r_is_valid, GDExtensionStringPtr r_out) {
    auto *data = static_cast<ManagedCallableUserData *>(userdata);
    if (r_is_valid != nullptr) *r_is_valid = 1;
    if (r_out != nullptr) {
        String s = String("GodotCSXCallable#") + String::num_int64(data ? data->callback_id : 0);
        *reinterpret_cast<String *>(r_out) = s;
    }
}

void bridge_callable_new_managed(void *dst_callable, int64_t managed_callback_id) {
    auto *ud = new ManagedCallableUserData{ managed_callback_id };
    GDExtensionCallableCustomInfo2 info{};
    info.callable_userdata = ud;
    info.token = g_library_ptr;
    info.object_id = 0;
    info.call_func = managed_callable_call;
    info.is_valid_func = managed_callable_is_valid;
    info.free_func = managed_callable_free;
    info.hash_func = managed_callable_hash;
    info.equal_func = managed_callable_equal;
    info.less_than_func = managed_callable_less_than;
    info.to_string_func = managed_callable_to_string;
    info.get_argument_count_func = nullptr;
    gdextension_interface::callable_custom_create2(dst_callable, &info);
}

void bridge_callable_destroy(void *dst_callable) {
    reinterpret_cast<Callable *>(dst_callable)->~Callable();
}

void bridge_signal_destroy(void *dst_signal) {
    reinterpret_cast<Signal *>(dst_signal)->~Signal();
}

void bridge_builtin_construct_default(int32_t variant_type, void *dst_ptr) {
    switch (variant_type) {
        case Variant::CALLABLE: new (dst_ptr) Callable(); break;
        case Variant::SIGNAL: new (dst_ptr) Signal(); break;
        case Variant::ARRAY: new (dst_ptr) Array(); break;
        case Variant::DICTIONARY: new (dst_ptr) Dictionary(); break;
        case Variant::PACKED_BYTE_ARRAY: new (dst_ptr) PackedByteArray(); break;
        case Variant::PACKED_INT32_ARRAY: new (dst_ptr) PackedInt32Array(); break;
        case Variant::PACKED_INT64_ARRAY: new (dst_ptr) PackedInt64Array(); break;
        case Variant::PACKED_FLOAT32_ARRAY: new (dst_ptr) PackedFloat32Array(); break;
        case Variant::PACKED_FLOAT64_ARRAY: new (dst_ptr) PackedFloat64Array(); break;
        case Variant::PACKED_STRING_ARRAY: new (dst_ptr) PackedStringArray(); break;
        case Variant::PACKED_VECTOR2_ARRAY: new (dst_ptr) PackedVector2Array(); break;
        case Variant::PACKED_VECTOR3_ARRAY: new (dst_ptr) PackedVector3Array(); break;
        case Variant::PACKED_COLOR_ARRAY: new (dst_ptr) PackedColorArray(); break;
        case Variant::PACKED_VECTOR4_ARRAY: new (dst_ptr) PackedVector4Array(); break;
        default: break;
    }
}

void bridge_builtin_destroy(int32_t variant_type, void *dst_ptr) {
    switch (variant_type) {
        case Variant::CALLABLE: reinterpret_cast<Callable *>(dst_ptr)->~Callable(); break;
        case Variant::SIGNAL: reinterpret_cast<Signal *>(dst_ptr)->~Signal(); break;
        case Variant::ARRAY: reinterpret_cast<Array *>(dst_ptr)->~Array(); break;
        case Variant::DICTIONARY: reinterpret_cast<Dictionary *>(dst_ptr)->~Dictionary(); break;
        case Variant::PACKED_BYTE_ARRAY: reinterpret_cast<PackedByteArray *>(dst_ptr)->~PackedByteArray(); break;
        case Variant::PACKED_INT32_ARRAY: reinterpret_cast<PackedInt32Array *>(dst_ptr)->~PackedInt32Array(); break;
        case Variant::PACKED_INT64_ARRAY: reinterpret_cast<PackedInt64Array *>(dst_ptr)->~PackedInt64Array(); break;
        case Variant::PACKED_FLOAT32_ARRAY: reinterpret_cast<PackedFloat32Array *>(dst_ptr)->~PackedFloat32Array(); break;
        case Variant::PACKED_FLOAT64_ARRAY: reinterpret_cast<PackedFloat64Array *>(dst_ptr)->~PackedFloat64Array(); break;
        case Variant::PACKED_STRING_ARRAY: reinterpret_cast<PackedStringArray *>(dst_ptr)->~PackedStringArray(); break;
        case Variant::PACKED_VECTOR2_ARRAY: reinterpret_cast<PackedVector2Array *>(dst_ptr)->~PackedVector2Array(); break;
        case Variant::PACKED_VECTOR3_ARRAY: reinterpret_cast<PackedVector3Array *>(dst_ptr)->~PackedVector3Array(); break;
        case Variant::PACKED_COLOR_ARRAY: reinterpret_cast<PackedColorArray *>(dst_ptr)->~PackedColorArray(); break;
        case Variant::PACKED_VECTOR4_ARRAY: reinterpret_cast<PackedVector4Array *>(dst_ptr)->~PackedVector4Array(); break;
        default: break;
    }
}

void bridge_print_utf8(const char *utf8, int32_t len, uint8_t is_error) {
    String msg = (utf8 != nullptr && len > 0) ? String::utf8(utf8, len) : String();
    if (is_error != 0) {
        UtilityFunctions::printerr(msg);
    } else {
        UtilityFunctions::print(msg);
    }
}

int32_t bridge_get_project_root_utf8(char *out_utf8, int32_t capacity) {
    ProjectSettings *ps = ProjectSettings::get_singleton();
    if (ps == nullptr) return 0;
    String root = ps->globalize_path("res://");
    return copy_utf8_out(root.utf8(), out_utf8, capacity);
}

int32_t bridge_read_res_file_bytes(const char *res_path_utf8, uint8_t *out_buf, int32_t capacity) {
    if (res_path_utf8 == nullptr) return -1;
    String path = String::utf8(res_path_utf8);
    if (!FileAccess::file_exists(path)) return -1;
    PackedByteArray bytes = FileAccess::get_file_as_bytes(path);
    const int32_t size = static_cast<int32_t>(bytes.size());
    if (out_buf != nullptr && capacity > 0 && size > 0) {
        const int32_t to_copy = size < capacity ? size : capacity;
        std::memcpy(out_buf, bytes.ptr(), static_cast<size_t>(to_copy));
    }
    return size;
}

const GodotCSXBridgeApi g_bridge_api = {
    GODOTCSX_BRIDGE_ABI_VERSION,
    static_cast<uint32_t>(sizeof(GodotCSXBridgeApi)),
    bridge_classdb_construct_object,
    bridge_classdb_get_method_bind,
    bridge_get_singleton,
    bridge_object_is_instance_valid,
    bridge_object_get_class_name,
    bridge_classdb_is_parent_class,
    bridge_object_destroy,
    bridge_object_get_instance_id,
    bridge_object_get_instance_from_id,
    bridge_object_get_script_instance_handle,
    bridge_refcounted_reference,
    bridge_refcounted_unreference,
    bridge_object_method_bind_ptrcall,
    bridge_object_method_bind_call,
    bridge_string_new_utf8,
    bridge_string_to_utf8,
    bridge_string_destroy,
    bridge_string_name_new_utf8,
    bridge_string_name_to_utf8,
    bridge_string_name_destroy,
    bridge_node_path_new_utf8,
    bridge_node_path_to_utf8,
    bridge_node_path_destroy,
    bridge_variant_new_nil,
    bridge_variant_new_copy,
    bridge_variant_destroy,
    bridge_variant_get_type,
    bridge_variant_from_type_ptr,
    bridge_variant_to_type_ptr,
    bridge_callable_new_managed,
    bridge_callable_destroy,
    bridge_signal_destroy,
    bridge_builtin_construct_default,
    bridge_builtin_destroy,
    bridge_print_utf8,
    bridge_get_project_root_utf8,
    bridge_read_res_file_bytes
};

} // namespace

const GodotCSXBridgeApi *godotcsx_get_bridge_api() {
    return &g_bridge_api;
}

void godotcsx_register_script_instance_handle(uint64_t object_instance_id, intptr_t gc_handle) {
    if (object_instance_id == 0 || gc_handle == 0) return;
    std::lock_guard<std::mutex> lock(g_handle_map_mutex);
    g_instance_id_to_gc_handle[object_instance_id] = gc_handle;
}

void godotcsx_update_script_instance_handle(uint64_t object_instance_id, intptr_t new_gc_handle) {
    if (object_instance_id == 0) return;
    std::lock_guard<std::mutex> lock(g_handle_map_mutex);
    if (new_gc_handle == 0) {
        g_instance_id_to_gc_handle.erase(object_instance_id);
    } else {
        g_instance_id_to_gc_handle[object_instance_id] = new_gc_handle;
    }
}

void godotcsx_unregister_script_instance_handle(uint64_t object_instance_id) {
    if (object_instance_id == 0) return;
    std::lock_guard<std::mutex> lock(g_handle_map_mutex);
    g_instance_id_to_gc_handle.erase(object_instance_id);
}

void godotcsx_clear_script_instance_handles() {
    std::lock_guard<std::mutex> lock(g_handle_map_mutex);
    g_instance_id_to_gc_handle.clear();
}

void godotcsx_set_library_ptr(void *library_ptr) {
    g_library_ptr = library_ptr;
}

void *godotcsx_get_library_ptr() {
    return g_library_ptr;
}

void godotcsx_set_active_managed_exports(const GodotCSXManagedExports *exports) {
    g_managed_exports = exports;
}

const GodotCSXManagedExports *godotcsx_get_active_managed_exports() {
    return g_managed_exports;
}

} // namespace godot
