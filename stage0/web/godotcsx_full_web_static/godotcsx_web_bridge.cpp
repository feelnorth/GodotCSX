#include "godotcsx_web_bridge.h"

#include "core/config/engine.h"
#include "core/config/project_settings.h"
#include "core/extension/gdextension.h"
#include "core/io/file_access.h"
#include "core/math/basis.h"
#include "core/math/transform_3d.h"
#include "core/object/class_db.h"
#include "core/object/object.h"
#include "core/object/ref_counted.h"
#include "core/os/memory.h"
#include "core/string/node_path.h"
#include "core/string/print_string.h"
#include "core/string/string_name.h"
#include "core/string/ustring.h"
#include "core/variant/array.h"
#include "core/variant/callable.h"
#include "core/variant/dictionary.h"
#include "core/variant/variant.h"

#include <cstring>
#include <new>
#include <unordered_map>

// Verify ABI binary compatibility with GodotCSX.FullRuntime on wasm32.
static_assert(sizeof(String) == sizeof(void *), "String size mismatch with NativeString");
static_assert(sizeof(StringName) == sizeof(void *), "StringName size mismatch with NativeStringName");
static_assert(sizeof(NodePath) == sizeof(void *), "NodePath size mismatch with NativeNodePath");
static_assert(sizeof(Array) == sizeof(void *), "Array size mismatch with NativeArray");
static_assert(sizeof(Dictionary) == sizeof(void *), "Dictionary size mismatch with NativeDictionary");
static_assert(sizeof(Callable) == 16, "Callable size mismatch with NativeCallable");
static_assert(sizeof(Signal) == 16, "Signal size mismatch with NativeSignal");
static_assert(sizeof(Variant) == 24, "Variant size mismatch with NativeVariant");
static_assert(sizeof(PackedByteArray) == 2 * sizeof(void *), "PackedByteArray size mismatch with NativePackedArray");
static_assert(sizeof(Basis) == 36, "Basis size mismatch");
static_assert(sizeof(Transform3D) == 48, "Transform3D size mismatch");

namespace {

std::unordered_map<uint64_t, intptr_t> g_instance_id_to_gc_handle;
const GodotCSXManagedExports *g_managed_exports = nullptr;
int g_callable_token_anchor = 0;

GDExtensionInterfaceClassdbConstructObject2 g_fn_construct_object2 = nullptr;
GDExtensionInterfaceClassdbGetMethodBind g_fn_get_method_bind = nullptr;
GDExtensionInterfaceGlobalGetSingleton g_fn_global_get_singleton = nullptr;
GDExtensionInterfaceObjectMethodBindPtrcall g_fn_ptrcall = nullptr;
GDExtensionInterfaceObjectMethodBindCall g_fn_call = nullptr;
GDExtensionInterfaceVariantNewNil g_fn_variant_new_nil = nullptr;
GDExtensionInterfaceVariantNewCopy g_fn_variant_new_copy = nullptr;
GDExtensionInterfaceVariantDestroy g_fn_variant_destroy = nullptr;
GDExtensionInterfaceVariantGetType g_fn_variant_get_type = nullptr;
GDExtensionInterfaceGetVariantFromTypeConstructor g_fn_get_variant_from_type = nullptr;
GDExtensionInterfaceGetVariantToTypeConstructor g_fn_get_variant_to_type = nullptr;
GDExtensionInterfaceCallableCustomCreate2 g_fn_callable_custom_create2 = nullptr;
bool g_gdext_fns_loaded = false;

void ensure_gdext_fns() {
    if (g_gdext_fns_loaded) return;
    g_fn_construct_object2 = reinterpret_cast<GDExtensionInterfaceClassdbConstructObject2>(
        GDExtension::get_interface_function("classdb_construct_object2"));
    g_fn_get_method_bind = reinterpret_cast<GDExtensionInterfaceClassdbGetMethodBind>(
        GDExtension::get_interface_function("classdb_get_method_bind"));
    g_fn_global_get_singleton = reinterpret_cast<GDExtensionInterfaceGlobalGetSingleton>(
        GDExtension::get_interface_function("global_get_singleton"));
    g_fn_ptrcall = reinterpret_cast<GDExtensionInterfaceObjectMethodBindPtrcall>(
        GDExtension::get_interface_function("object_method_bind_ptrcall"));
    g_fn_call = reinterpret_cast<GDExtensionInterfaceObjectMethodBindCall>(
        GDExtension::get_interface_function("object_method_bind_call"));
    g_fn_variant_new_nil = reinterpret_cast<GDExtensionInterfaceVariantNewNil>(
        GDExtension::get_interface_function("variant_new_nil"));
    g_fn_variant_new_copy = reinterpret_cast<GDExtensionInterfaceVariantNewCopy>(
        GDExtension::get_interface_function("variant_new_copy"));
    g_fn_variant_destroy = reinterpret_cast<GDExtensionInterfaceVariantDestroy>(
        GDExtension::get_interface_function("variant_destroy"));
    g_fn_variant_get_type = reinterpret_cast<GDExtensionInterfaceVariantGetType>(
        GDExtension::get_interface_function("variant_get_type"));
    g_fn_get_variant_from_type = reinterpret_cast<GDExtensionInterfaceGetVariantFromTypeConstructor>(
        GDExtension::get_interface_function("get_variant_from_type_constructor"));
    g_fn_get_variant_to_type = reinterpret_cast<GDExtensionInterfaceGetVariantToTypeConstructor>(
        GDExtension::get_interface_function("get_variant_to_type_constructor"));
    g_fn_callable_custom_create2 = reinterpret_cast<GDExtensionInterfaceCallableCustomCreate2>(
        GDExtension::get_interface_function("callable_custom_create2"));
    g_gdext_fns_loaded = true;
}

int32_t copy_utf8_out(const CharString &p_utf8, char *p_out, int32_t p_capacity) {
    const int32_t len = static_cast<int32_t>(p_utf8.length());
    if (p_out != nullptr && p_capacity > 0 && len > 0) {
        const int32_t to_copy = len < p_capacity ? len : p_capacity;
        std::memcpy(p_out, p_utf8.get_data(), static_cast<size_t>(to_copy));
    }
    return len;
}

void *web_classdb_construct_object(const char *p_class_name_utf8) {
    if (!p_class_name_utf8) return nullptr;
    ensure_gdext_fns();
    StringName sn(p_class_name_utf8);
    if (g_fn_construct_object2) {
        return g_fn_construct_object2(&sn);
    }
    return ClassDB::instantiate(sn);
}

void *web_classdb_get_method_bind(const char *p_class_name_utf8, const char *p_method_name_utf8, int64_t p_hash) {
    if (!p_class_name_utf8 || !p_method_name_utf8) return nullptr;
    ensure_gdext_fns();
    StringName cls(p_class_name_utf8);
    StringName mth(p_method_name_utf8);
    if (g_fn_get_method_bind) {
        return const_cast<void *>(g_fn_get_method_bind(&cls, &mth, p_hash));
    }
    return ClassDB::get_method(cls, mth);
}

void *web_get_singleton(const char *p_name_utf8) {
    if (!p_name_utf8) return nullptr;
    ensure_gdext_fns();
    StringName sn(p_name_utf8);
    if (g_fn_global_get_singleton) {
        return g_fn_global_get_singleton(&sn);
    }
    return Engine::get_singleton() ? Engine::get_singleton()->get_singleton_object(sn) : nullptr;
}

uint8_t web_object_is_instance_valid(void *p_obj_ptr) {
    if (!p_obj_ptr) return 0;
    Object *obj = static_cast<Object *>(p_obj_ptr);
    ObjectID id = obj->get_instance_id();
    if (id.is_null()) return 0;
    return ObjectDB::get_instance(id) == obj ? 1 : 0;
}

int32_t web_object_get_class_name(void *p_obj_ptr, char *p_out_utf8, int32_t p_capacity) {
    if (!p_obj_ptr) return 0;
    Object *obj = static_cast<Object *>(p_obj_ptr);
    String cls = obj->get_class();
    return copy_utf8_out(cls.utf8(), p_out_utf8, p_capacity);
}

uint8_t web_classdb_is_parent_class(const char *p_class_name_utf8, const char *p_parent_name_utf8) {
    if (!p_class_name_utf8 || !p_parent_name_utf8) return 0;
    return ClassDB::is_parent_class(StringName(p_class_name_utf8), StringName(p_parent_name_utf8)) ? 1 : 0;
}

void web_object_destroy(void *p_obj_ptr) {
    if (p_obj_ptr) {
        memdelete(static_cast<Object *>(p_obj_ptr));
    }
}

uint64_t web_object_get_instance_id(void *p_obj_ptr) {
    if (!p_obj_ptr) return 0;
    return static_cast<uint64_t>(static_cast<Object *>(p_obj_ptr)->get_instance_id());
}

void *web_object_get_instance_from_id(uint64_t p_instance_id) {
    if (p_instance_id == 0) return nullptr;
    return ObjectDB::get_instance(ObjectID(p_instance_id));
}

intptr_t web_object_get_script_instance_handle(void *p_obj_ptr) {
    if (!p_obj_ptr) return 0;
    const uint64_t id = static_cast<uint64_t>(static_cast<Object *>(p_obj_ptr)->get_instance_id());
    if (id == 0) return 0;
    auto it = g_instance_id_to_gc_handle.find(id);
    return it != g_instance_id_to_gc_handle.end() ? it->second : 0;
}

uint8_t web_refcounted_reference(void *p_obj_ptr) {
    if (!p_obj_ptr) return 0;
    RefCounted *rc = Object::cast_to<RefCounted>(static_cast<Object *>(p_obj_ptr));
    if (!rc) return 0;
    if (rc->get_reference_count() == 0) {
        return rc->init_ref() ? 1 : 0;
    }
    return rc->reference() ? 1 : 0;
}

uint8_t web_refcounted_unreference(void *p_obj_ptr) {
    if (!p_obj_ptr) return 0;
    RefCounted *rc = Object::cast_to<RefCounted>(static_cast<Object *>(p_obj_ptr));
    if (!rc) return 0;
    if (rc->unreference()) {
        memdelete(rc);
        return 1;
    }
    return 0;
}

void web_object_method_bind_ptrcall(void *p_method_bind, void *p_obj_ptr, const void *const *p_args, void *p_ret) {
    ensure_gdext_fns();
    if (g_fn_ptrcall && p_method_bind) {
        g_fn_ptrcall(
            static_cast<GDExtensionMethodBindPtr>(p_method_bind),
            p_obj_ptr,
            reinterpret_cast<const GDExtensionConstTypePtr *>(p_args),
            p_ret);
    }
}

int32_t web_object_method_bind_call(void *p_method_bind, void *p_obj_ptr, const void *const *p_variant_args, int64_t p_arg_count, void *p_ret_variant, int32_t *p_out_error) {
    ensure_gdext_fns();
    GDExtensionCallError err{};
    if (g_fn_call && p_method_bind) {
        g_fn_call(
            static_cast<GDExtensionMethodBindPtr>(p_method_bind),
            p_obj_ptr,
            reinterpret_cast<const GDExtensionConstVariantPtr *>(p_variant_args),
            p_arg_count,
            p_ret_variant,
            &err);
    } else {
        err.error = GDEXTENSION_CALL_ERROR_INVALID_METHOD;
    }
    if (p_out_error) {
        *p_out_error = static_cast<int32_t>(err.error);
    }
    return static_cast<int32_t>(err.error);
}

void web_string_new_utf8(void *p_dst, const char *p_utf8, int32_t p_len) {
    String *s = memnew_placement(p_dst, String());
    if (p_utf8 && p_len > 0) {
        *s = String::utf8(p_utf8, p_len);
    }
}

int32_t web_string_to_utf8(const void *p_src, char *p_out, int32_t p_capacity) {
    const String *s = reinterpret_cast<const String *>(p_src);
    return copy_utf8_out(s->utf8(), p_out, p_capacity);
}

void web_string_destroy(void *p_dst) {
    reinterpret_cast<String *>(p_dst)->~String();
}

void web_string_name_new_utf8(void *p_dst, const char *p_utf8, int32_t p_len) {
    String tmp;
    if (p_utf8 && p_len > 0) {
        tmp = String::utf8(p_utf8, p_len);
    }
    memnew_placement(p_dst, StringName(tmp));
}

int32_t web_string_name_to_utf8(const void *p_src, char *p_out, int32_t p_capacity) {
    const StringName *sn = reinterpret_cast<const StringName *>(p_src);
    String s(*sn);
    return copy_utf8_out(s.utf8(), p_out, p_capacity);
}

void web_string_name_destroy(void *p_dst) {
    reinterpret_cast<StringName *>(p_dst)->~StringName();
}

void web_node_path_new_utf8(void *p_dst, const char *p_utf8, int32_t p_len) {
    String tmp;
    if (p_utf8 && p_len > 0) {
        tmp = String::utf8(p_utf8, p_len);
    }
    memnew_placement(p_dst, NodePath(tmp));
}

int32_t web_node_path_to_utf8(const void *p_src, char *p_out, int32_t p_capacity) {
    const NodePath *np = reinterpret_cast<const NodePath *>(p_src);
    String s(*np);
    return copy_utf8_out(s.utf8(), p_out, p_capacity);
}

void web_node_path_destroy(void *p_dst) {
    reinterpret_cast<NodePath *>(p_dst)->~NodePath();
}

void web_variant_new_nil(void *p_dst) {
    ensure_gdext_fns();
    if (g_fn_variant_new_nil) {
        g_fn_variant_new_nil(p_dst);
    } else {
        memnew_placement(p_dst, Variant());
    }
}

void web_variant_new_copy(void *p_dst, const void *p_src) {
    ensure_gdext_fns();
    if (g_fn_variant_new_copy) {
        g_fn_variant_new_copy(p_dst, p_src);
    } else {
        memnew_placement(p_dst, Variant(*reinterpret_cast<const Variant *>(p_src)));
    }
}

void web_variant_destroy(void *p_dst) {
    ensure_gdext_fns();
    if (g_fn_variant_destroy) {
        g_fn_variant_destroy(p_dst);
    } else {
        reinterpret_cast<Variant *>(p_dst)->~Variant();
    }
}

int32_t web_variant_get_type(const void *p_src) {
    ensure_gdext_fns();
    if (g_fn_variant_get_type) {
        return static_cast<int32_t>(g_fn_variant_get_type(p_src));
    }
    return static_cast<int32_t>(reinterpret_cast<const Variant *>(p_src)->get_type());
}

void web_variant_from_type_ptr(int32_t p_variant_type, void *p_dst_variant, const void *p_src_type_ptr) {
    ensure_gdext_fns();
    if (p_variant_type <= 0 || p_variant_type >= GDEXTENSION_VARIANT_TYPE_VARIANT_MAX || !p_src_type_ptr || !g_fn_get_variant_from_type) {
        web_variant_new_nil(p_dst_variant);
        return;
    }
    auto ctor = g_fn_get_variant_from_type(static_cast<GDExtensionVariantType>(p_variant_type));
    if (ctor) {
        ctor(p_dst_variant, const_cast<void *>(p_src_type_ptr));
    } else {
        web_variant_new_nil(p_dst_variant);
    }
}

uint8_t web_variant_to_type_ptr(int32_t p_variant_type, const void *p_src_variant, void *p_dst_type_ptr) {
    ensure_gdext_fns();
    if (p_variant_type <= 0 || p_variant_type >= GDEXTENSION_VARIANT_TYPE_VARIANT_MAX || !p_src_variant || !p_dst_type_ptr || !g_fn_get_variant_to_type) {
        return 0;
    }
    auto conv = g_fn_get_variant_to_type(static_cast<GDExtensionVariantType>(p_variant_type));
    if (!conv) return 0;
    conv(p_dst_type_ptr, const_cast<void *>(p_src_variant));
    return 1;
}

struct WebManagedCallableData {
    int64_t callback_id;
};

void web_callable_call(void *p_userdata, const GDExtensionConstVariantPtr *p_args, GDExtensionInt p_arg_count, GDExtensionVariantPtr r_return, GDExtensionCallError *r_error) {
    auto *data = static_cast<WebManagedCallableData *>(p_userdata);
    if (r_error) {
        r_error->error = GDEXTENSION_CALL_OK;
        r_error->argument = 0;
        r_error->expected = 0;
    }
    const GodotCSXManagedExports *exports = g_managed_exports;
    if (data && exports && exports->invoke_managed_callable) {
        exports->invoke_managed_callable(
            data->callback_id,
            reinterpret_cast<const void *const *>(p_args),
            static_cast<int32_t>(p_arg_count),
            r_return);
    }
}

GDExtensionBool web_callable_is_valid(void *p_userdata) {
    return (p_userdata != nullptr && g_managed_exports != nullptr) ? 1 : 0;
}

void web_callable_free(void *p_userdata) {
    auto *data = static_cast<WebManagedCallableData *>(p_userdata);
    if (data) {
        const GodotCSXManagedExports *exports = g_managed_exports;
        if (exports && exports->release_managed_callable) {
            exports->release_managed_callable(data->callback_id);
        }
        memdelete(data);
    }
}

uint32_t web_callable_hash(void *p_userdata) {
    auto *data = static_cast<WebManagedCallableData *>(p_userdata);
    return data ? static_cast<uint32_t>(data->callback_id ^ (data->callback_id >> 32)) : 0;
}

GDExtensionBool web_callable_equal(void *p_a, void *p_b) {
    auto *da = static_cast<WebManagedCallableData *>(p_a);
    auto *db = static_cast<WebManagedCallableData *>(p_b);
    if (!da || !db) return da == db ? 1 : 0;
    return da->callback_id == db->callback_id ? 1 : 0;
}

GDExtensionBool web_callable_less_than(void *p_a, void *p_b) {
    auto *da = static_cast<WebManagedCallableData *>(p_a);
    auto *db = static_cast<WebManagedCallableData *>(p_b);
    if (!da || !db) return da < db ? 1 : 0;
    return da->callback_id < db->callback_id ? 1 : 0;
}

void web_callable_to_string(void *p_userdata, GDExtensionBool *r_is_valid, GDExtensionStringPtr r_out) {
    auto *data = static_cast<WebManagedCallableData *>(p_userdata);
    if (r_is_valid) *r_is_valid = 1;
    if (r_out) {
        *reinterpret_cast<String *>(r_out) = String("GodotCSXCallable#") + itos(data ? data->callback_id : 0);
    }
}

void web_callable_new_managed(void *p_dst_callable, int64_t p_callback_id) {
    ensure_gdext_fns();
    if (!g_fn_callable_custom_create2) {
        memnew_placement(p_dst_callable, Callable());
        return;
    }
    auto *ud = memnew(WebManagedCallableData);
    ud->callback_id = p_callback_id;
    GDExtensionCallableCustomInfo2 info{};
    info.callable_userdata = ud;
    info.token = &g_callable_token_anchor;
    info.object_id = 0;
    info.call_func = web_callable_call;
    info.is_valid_func = web_callable_is_valid;
    info.free_func = web_callable_free;
    info.hash_func = web_callable_hash;
    info.equal_func = web_callable_equal;
    info.less_than_func = web_callable_less_than;
    info.to_string_func = web_callable_to_string;
    info.get_argument_count_func = nullptr;
    g_fn_callable_custom_create2(p_dst_callable, &info);
}

void web_callable_destroy(void *p_dst_callable) {
    reinterpret_cast<Callable *>(p_dst_callable)->~Callable();
}

void web_signal_destroy(void *p_dst_signal) {
    reinterpret_cast<Signal *>(p_dst_signal)->~Signal();
}

void web_builtin_construct_default(int32_t p_variant_type, void *p_dst) {
    switch (p_variant_type) {
        case Variant::CALLABLE: memnew_placement(p_dst, Callable()); break;
        case Variant::SIGNAL: memnew_placement(p_dst, Signal()); break;
        case Variant::ARRAY: memnew_placement(p_dst, Array()); break;
        case Variant::DICTIONARY: memnew_placement(p_dst, Dictionary()); break;
        case Variant::PACKED_BYTE_ARRAY: memnew_placement(p_dst, PackedByteArray()); break;
        case Variant::PACKED_INT32_ARRAY: memnew_placement(p_dst, PackedInt32Array()); break;
        case Variant::PACKED_INT64_ARRAY: memnew_placement(p_dst, PackedInt64Array()); break;
        case Variant::PACKED_FLOAT32_ARRAY: memnew_placement(p_dst, PackedFloat32Array()); break;
        case Variant::PACKED_FLOAT64_ARRAY: memnew_placement(p_dst, PackedFloat64Array()); break;
        case Variant::PACKED_STRING_ARRAY: memnew_placement(p_dst, PackedStringArray()); break;
        case Variant::PACKED_VECTOR2_ARRAY: memnew_placement(p_dst, PackedVector2Array()); break;
        case Variant::PACKED_VECTOR3_ARRAY: memnew_placement(p_dst, PackedVector3Array()); break;
        case Variant::PACKED_COLOR_ARRAY: memnew_placement(p_dst, PackedColorArray()); break;
        case Variant::PACKED_VECTOR4_ARRAY: memnew_placement(p_dst, PackedVector4Array()); break;
        default: break;
    }
}

void web_builtin_destroy(int32_t p_variant_type, void *p_dst) {
    switch (p_variant_type) {
        case Variant::CALLABLE: reinterpret_cast<Callable *>(p_dst)->~Callable(); break;
        case Variant::SIGNAL: reinterpret_cast<Signal *>(p_dst)->~Signal(); break;
        case Variant::ARRAY: reinterpret_cast<Array *>(p_dst)->~Array(); break;
        case Variant::DICTIONARY: reinterpret_cast<Dictionary *>(p_dst)->~Dictionary(); break;
        case Variant::PACKED_BYTE_ARRAY: reinterpret_cast<PackedByteArray *>(p_dst)->~PackedByteArray(); break;
        case Variant::PACKED_INT32_ARRAY: reinterpret_cast<PackedInt32Array *>(p_dst)->~PackedInt32Array(); break;
        case Variant::PACKED_INT64_ARRAY: reinterpret_cast<PackedInt64Array *>(p_dst)->~PackedInt64Array(); break;
        case Variant::PACKED_FLOAT32_ARRAY: reinterpret_cast<PackedFloat32Array *>(p_dst)->~PackedFloat32Array(); break;
        case Variant::PACKED_FLOAT64_ARRAY: reinterpret_cast<PackedFloat64Array *>(p_dst)->~PackedFloat64Array(); break;
        case Variant::PACKED_STRING_ARRAY: reinterpret_cast<PackedStringArray *>(p_dst)->~PackedStringArray(); break;
        case Variant::PACKED_VECTOR2_ARRAY: reinterpret_cast<PackedVector2Array *>(p_dst)->~PackedVector2Array(); break;
        case Variant::PACKED_VECTOR3_ARRAY: reinterpret_cast<PackedVector3Array *>(p_dst)->~PackedVector3Array(); break;
        case Variant::PACKED_COLOR_ARRAY: reinterpret_cast<PackedColorArray *>(p_dst)->~PackedColorArray(); break;
        case Variant::PACKED_VECTOR4_ARRAY: reinterpret_cast<PackedVector4Array *>(p_dst)->~PackedVector4Array(); break;
        default: break;
    }
}

void web_print_utf8(const char *p_utf8, int32_t p_len, uint8_t p_is_error) {
    String msg = (p_utf8 && p_len > 0) ? String::utf8(p_utf8, p_len) : String();
    if (p_is_error) {
        print_error(msg);
    } else {
        print_line(msg);
    }
}

int32_t web_get_project_root_utf8(char *p_out_utf8, int32_t p_capacity) {
    ProjectSettings *ps = ProjectSettings::get_singleton();
    if (!ps) return 0;
    String root = ps->globalize_path("res://");
    return copy_utf8_out(root.utf8(), p_out_utf8, p_capacity);
}

int32_t web_read_res_file_bytes(const char *p_res_path_utf8, uint8_t *p_out_buf, int32_t p_capacity) {
    if (!p_res_path_utf8) return -1;
    String path = String::utf8(p_res_path_utf8);
    if (!FileAccess::exists(path)) return -1;
    Vector<uint8_t> bytes = FileAccess::get_file_as_bytes(path);
    const int32_t size = static_cast<int32_t>(bytes.size());
    if (p_out_buf && p_capacity > 0 && size > 0) {
        const int32_t to_copy = size < p_capacity ? size : p_capacity;
        std::memcpy(p_out_buf, bytes.ptr(), static_cast<size_t>(to_copy));
    }
    return size;
}

const GodotCSXBridgeApi g_web_bridge_api = {
    GODOTCSX_BRIDGE_ABI_VERSION,
    static_cast<uint32_t>(sizeof(GodotCSXBridgeApi)),
    web_classdb_construct_object,
    web_classdb_get_method_bind,
    web_get_singleton,
    web_object_is_instance_valid,
    web_object_get_class_name,
    web_classdb_is_parent_class,
    web_object_destroy,
    web_object_get_instance_id,
    web_object_get_instance_from_id,
    web_object_get_script_instance_handle,
    web_refcounted_reference,
    web_refcounted_unreference,
    web_object_method_bind_ptrcall,
    web_object_method_bind_call,
    web_string_new_utf8,
    web_string_to_utf8,
    web_string_destroy,
    web_string_name_new_utf8,
    web_string_name_to_utf8,
    web_string_name_destroy,
    web_node_path_new_utf8,
    web_node_path_to_utf8,
    web_node_path_destroy,
    web_variant_new_nil,
    web_variant_new_copy,
    web_variant_destroy,
    web_variant_get_type,
    web_variant_from_type_ptr,
    web_variant_to_type_ptr,
    web_callable_new_managed,
    web_callable_destroy,
    web_signal_destroy,
    web_builtin_construct_default,
    web_builtin_destroy,
    web_print_utf8,
    web_get_project_root_utf8,
    web_read_res_file_bytes
};

} // namespace

const GodotCSXBridgeApi *godotcsx_web_get_bridge_api() {
    ensure_gdext_fns();
    return &g_web_bridge_api;
}

void godotcsx_web_register_script_instance_handle(uint64_t p_object_instance_id, intptr_t p_gc_handle) {
    if (p_object_instance_id == 0 || p_gc_handle == 0) return;
    g_instance_id_to_gc_handle[p_object_instance_id] = p_gc_handle;
}

void godotcsx_web_unregister_script_instance_handle(uint64_t p_object_instance_id) {
    if (p_object_instance_id == 0) return;
    g_instance_id_to_gc_handle.erase(p_object_instance_id);
}

void godotcsx_web_clear_script_instance_handles() {
    g_instance_id_to_gc_handle.clear();
}

void godotcsx_web_set_active_managed_exports(const GodotCSXManagedExports *p_exports) {
    g_managed_exports = p_exports;
}

const GodotCSXManagedExports *godotcsx_web_get_active_managed_exports() {
    return g_managed_exports;
}
