#pragma once

#include <cstdint>

extern "C" {

static constexpr uint32_t GODOTCSX_BRIDGE_ABI_VERSION = 1;

struct GodotCSXBridgeApi {
    uint32_t abi_version;
    uint32_t struct_size;

    // 1. ClassDB & Object lifecycle (10)
    void *(*classdb_construct_object)(const char *class_name_utf8);
    void *(*classdb_get_method_bind)(const char *class_name_utf8, const char *method_name_utf8, int64_t hash);
    void *(*get_singleton)(const char *name_utf8);
    uint8_t (*object_is_instance_valid)(void *obj_ptr);
    int32_t (*object_get_class_name)(void *obj_ptr, char *out_utf8, int32_t capacity);
    uint8_t (*classdb_is_parent_class)(const char *class_name_utf8, const char *parent_name_utf8);
    void (*object_destroy)(void *obj_ptr);
    uint64_t (*object_get_instance_id)(void *obj_ptr);
    void *(*object_get_instance_from_id)(uint64_t instance_id);
    intptr_t (*object_get_script_instance_handle)(void *obj_ptr);

    // 2. RefCounted management (2)
    uint8_t (*refcounted_reference)(void *obj_ptr);
    uint8_t (*refcounted_unreference)(void *obj_ptr);

    // 3. Generic method invocation (2)
    void (*object_method_bind_ptrcall)(void *method_bind, void *obj_ptr, const void *const *args, void *ret);
    int32_t (*object_method_bind_call)(void *method_bind, void *obj_ptr, const void *const *variant_args, int64_t arg_count, void *ret_variant, int32_t *out_error);

    // 4. String / StringName / NodePath helpers (9)
    void (*string_new_utf8)(void *dst_string, const char *utf8, int32_t len);
    int32_t (*string_to_utf8)(const void *src_string, char *out_utf8, int32_t capacity);
    void (*string_destroy)(void *dst_string);

    void (*string_name_new_utf8)(void *dst_sn, const char *utf8, int32_t len);
    int32_t (*string_name_to_utf8)(const void *src_sn, char *out_utf8, int32_t capacity);
    void (*string_name_destroy)(void *dst_sn);

    void (*node_path_new_utf8)(void *dst_np, const char *utf8, int32_t len);
    int32_t (*node_path_to_utf8)(const void *src_np, char *out_utf8, int32_t capacity);
    void (*node_path_destroy)(void *dst_np);

    // 5. Variant helpers (6)
    void (*variant_new_nil)(void *dst_variant);
    void (*variant_new_copy)(void *dst_variant, const void *src_variant);
    void (*variant_destroy)(void *dst_variant);
    int32_t (*variant_get_type)(const void *src_variant);
    void (*variant_from_type_ptr)(int32_t variant_type, void *dst_variant, const void *src_type_ptr);
    uint8_t (*variant_to_type_ptr)(int32_t variant_type, const void *src_variant, void *dst_type_ptr);

    // 6. Callable / Signal / Container helpers (5)
    void (*callable_new_managed)(void *dst_callable, int64_t managed_callback_id);
    void (*callable_destroy)(void *dst_callable);
    void (*signal_destroy)(void *dst_signal);
    void (*builtin_construct_default)(int32_t variant_type, void *dst_ptr);
    void (*builtin_destroy)(int32_t variant_type, void *dst_ptr);

    // 7. Logging & Runtime services (3)
    void (*print_utf8)(const char *utf8, int32_t len, uint8_t is_error);
    int32_t (*get_project_root_utf8)(char *out_utf8, int32_t capacity);
    int32_t (*read_res_file_bytes)(const char *res_path_utf8, uint8_t *out_buf, int32_t capacity);
};

struct GodotCSXManagedExports {
    uint32_t abi_version;
    uint32_t struct_size;

    uint8_t (*load_user_assembly_bytes)(const uint8_t *dll_bytes, int32_t dll_len, const uint8_t *pdb_bytes, int32_t pdb_len);
    uint8_t (*hmr_reload_assembly_bytes)(const uint8_t *dll_bytes, int32_t dll_len, const uint8_t *pdb_bytes, int32_t pdb_len);

    intptr_t (*create_script_instance)(const char *res_path_utf8, const char *type_name_utf8, void *owner_obj_ptr);
    void (*free_script_instance)(intptr_t gc_handle);
    uint8_t (*has_method)(intptr_t gc_handle, const char *method_name_utf8);
    uint8_t (*call_method)(intptr_t gc_handle, const char *method_name_utf8, const void *const *variant_args, int32_t arg_count, void *ret_variant);
    void (*notification)(intptr_t gc_handle, int32_t what, uint8_t reversed);
    uint8_t (*set_property)(intptr_t gc_handle, const char *prop_name_utf8, const void *variant_val);
    uint8_t (*get_property)(intptr_t gc_handle, const char *prop_name_utf8, void *out_variant_val);

    void (*frame_pump)(double delta_sec, int64_t frame_index);
    void (*invoke_managed_callable)(int64_t callback_id, const void *const *variant_args, int32_t arg_count, void *ret_variant);
    void (*release_managed_callable)(int64_t callback_id);
    intptr_t (*get_instance_handle_for_owner)(void *owner_obj_ptr);
    void (*shutdown)();
};

typedef int32_t (*GodotCSXManagedInitFn)(const GodotCSXBridgeApi *bridge_api, GodotCSXManagedExports *managed_exports_out);

} // extern "C"
