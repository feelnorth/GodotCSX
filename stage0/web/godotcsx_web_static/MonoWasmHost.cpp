#include "MonoWasmHost.h"
#include "GodotCSXScript.h"
#include "script_exports.generated.h"

#include "core/extension/gdextension.h"
#include "core/input/input_event.h"
#include "core/io/dir_access.h"
#include "core/io/file_access.h"
#include "core/io/json.h"
#include "core/io/resource_loader.h"
#include "core/object/class_db.h"
#include "core/os/os.h"
#include "core/config/project_settings.h"
#include "scene/main/scene_tree.h"
#include "servers/audio/audio_server.h"
#include "servers/rendering/rendering_server.h"
#include "emscripten/heap.h"
#include "core/string/string_name.h"
#include "core/string/ustring.h"
#include "godotcsx_api_bindings.h"
#include "scene/gui/color_rect.h"
#include "scene/gui/control.h"
#include "scene/resources/packed_scene.h"

#include <mono/metadata/assembly.h>
#include <mono/metadata/class.h>
#include <mono/metadata/image.h>
#include <mono/metadata/object.h>

#include <algorithm>
#include <climits>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <type_traits>
#include <cstring>
#include <vector>

extern "C" {
void mono_wasm_setenv(const char *name, const char *value);
int mono_jiterp_parse_option(const char *option);
int mono_wasm_add_assembly(const char *name, const unsigned char *data, unsigned int size);
void mono_wasm_load_runtime(int debug_level, int property_count, const char **keys, const char **values);
void mono_wasm_set_main_args(int argc, char **argv);
MonoAssembly *mono_wasm_assembly_load(const char *name);
void mono_background_exec(void);
void mono_wasm_execute_timer(void);
int32_t godotcsx_platform_save_write(const char *key, int32_t key_len, const char *val, int32_t val_len);
int32_t godotcsx_platform_save_read(const char *key, int32_t key_len, char *out_buf, int32_t out_cap);
int32_t godotcsx_platform_save_exists(const char *key, int32_t key_len);
int32_t godotcsx_platform_save_delete(const char *key, int32_t key_len);
#ifdef GODOTCSX_MINIGAME_HOST
void godotcsx_minigame_pump(void);
int32_t godotcsx_minigame_consume_touch_cancel(int32_t touch_id);
int32_t godotcsx_minigame_audio_command(int32_t action, int32_t source_code, int32_t trigger_seq);
#endif
}

static bool godotcsx_is_valid_slot_key(const char *p_key, int32_t p_len) {
    if (!p_key || p_len <= 0 || p_len > 64) return false;
    for (int32_t i = 0; i < p_len; i++) {
        const unsigned char c = static_cast<unsigned char>(p_key[i]);
        const bool ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-';
        if (!ok) return false;
    }
    return true;
}

static bool godotcsx_is_safe_res_path(const char *p_path, int32_t p_len, String &r_out) {
    if (!p_path || p_len <= 6 || p_len > 512) return false;
    for (int32_t i = 0; i < p_len; i++) {
        const unsigned char c = static_cast<unsigned char>(p_path[i]);
        if (c == 0 || c < 0x20 || c == '\\') return false;
    }
    String s = String::utf8(p_path, p_len);
    if (!s.begins_with("res://") || s.contains("..")) return false;
    r_out = s;
    return true;
}

static int32_t godotcsx_native_save_write_text(const char *p_key, int32_t p_key_len, const char *p_val, int32_t p_val_len) {
    if (!godotcsx_is_valid_slot_key(p_key, p_key_len)) return -2;
    if (p_val_len < 0 || (p_val_len > 0 && !p_val)) return -3;
    return godotcsx_platform_save_write(p_key, p_key_len, p_val, p_val_len);
}

static int32_t godotcsx_native_save_read_text(const char *p_key, int32_t p_key_len, char *p_out, int32_t p_cap) {
    if (!godotcsx_is_valid_slot_key(p_key, p_key_len)) return -2;
    return godotcsx_platform_save_read(p_key, p_key_len, p_out, p_cap);
}

static int32_t godotcsx_native_save_exists(const char *p_key, int32_t p_key_len) {
    if (!godotcsx_is_valid_slot_key(p_key, p_key_len)) return -2;
    return godotcsx_platform_save_exists(p_key, p_key_len);
}

static int32_t godotcsx_native_save_delete(const char *p_key, int32_t p_key_len) {
    if (!godotcsx_is_valid_slot_key(p_key, p_key_len)) return -2;
    return godotcsx_platform_save_delete(p_key, p_key_len);
}

static int32_t godotcsx_native_res_file_exists(const char *p_path, int32_t p_len) {
    String res_path;
    if (!godotcsx_is_safe_res_path(p_path, p_len, res_path)) return -2;
    return FileAccess::exists(res_path) ? 1 : 0;
}

static int32_t godotcsx_native_res_read_text(const char *p_path, int32_t p_len, char *p_out, int32_t p_cap) {
    String res_path;
    if (!godotcsx_is_safe_res_path(p_path, p_len, res_path)) return -2;
    Ref<FileAccess> f = FileAccess::open(res_path, FileAccess::READ);
    if (f.is_null()) return -1;
    const CharString utf8 = f->get_as_text().utf8();
    const int32_t len = utf8.length();
    if (p_out && p_cap >= len && len > 0) {
        memcpy(p_out, utf8.get_data(), len);
    }
    return len;
}

static int32_t godotcsx_native_is_minigame_host() {
#ifdef GODOTCSX_MINIGAME_HOST
    return 1;
#else
    return 0;
#endif
}

static int32_t godotcsx_native_host_audio_command(int32_t p_action, int32_t p_source_code, int32_t p_trigger_seq) {
#ifdef GODOTCSX_MINIGAME_HOST
    return godotcsx_minigame_audio_command(p_action, p_source_code, p_trigger_seq);
#else
    (void)p_action;
    (void)p_source_code;
    (void)p_trigger_seq;
    return -1;
#endif
}

struct Stage15HostVerifyState {
    bool normal_verified = false;
    double normal_observed_y = 0.0;
    double normal_expected_y = 0.0;
    bool handle_reuse_verified = false;
    double reuse_observed_x = 0.0;
    double reuse_observed_y = 0.0;
    double reuse_expected_x = 0.0;
    double reuse_expected_y = 0.0;
};

static Stage15HostVerifyState g_stage15_host_verify = {};

static int32_t godotcsx_native_stage15_verify(int32_t p_event_code, void *p_target_owner, float p_expected_x, float p_expected_y) {
    if (p_event_code == 1) {
        Node2D *node = p_target_owner ? Object::cast_to<Node2D>(static_cast<Object *>(p_target_owner)) : nullptr;
        if (!node) return 0;
        const Vector2 pos = node->get_position();
        const bool ok = std::fabs(double(pos.y) - double(p_expected_y)) < 0.01;
        g_stage15_host_verify.normal_verified = ok;
        g_stage15_host_verify.normal_observed_y = pos.y;
        g_stage15_host_verify.normal_expected_y = p_expected_y;
        return ok ? 1 : 0;
    }
    if (p_event_code == 2) {
        Node2D *node = p_target_owner ? Object::cast_to<Node2D>(static_cast<Object *>(p_target_owner)) : nullptr;
        if (!node) return 0;
        const Vector2 pos = node->get_position();
        const bool ok = std::fabs(double(pos.x) - double(p_expected_x)) < 0.01 &&
                std::fabs(double(pos.y) - double(p_expected_y)) < 0.01;
        g_stage15_host_verify.handle_reuse_verified = ok;
        g_stage15_host_verify.reuse_observed_x = pos.x;
        g_stage15_host_verify.reuse_observed_y = pos.y;
        g_stage15_host_verify.reuse_expected_x = p_expected_x;
        g_stage15_host_verify.reuse_expected_y = p_expected_y;
        return ok ? 1 : 0;
    }
    if (p_event_code == 3) {
        Dictionary out;
        out["normal_verified"] = g_stage15_host_verify.normal_verified;
        out["normal_observed_y"] = g_stage15_host_verify.normal_observed_y;
        out["normal_expected_y"] = g_stage15_host_verify.normal_expected_y;
        out["handle_reuse_verified"] = g_stage15_host_verify.handle_reuse_verified;
        out["reuse_observed_x"] = g_stage15_host_verify.reuse_observed_x;
        out["reuse_observed_y"] = g_stage15_host_verify.reuse_observed_y;
        out["reuse_expected_x"] = g_stage15_host_verify.reuse_expected_x;
        out["reuse_expected_y"] = g_stage15_host_verify.reuse_expected_y;
        out["native_script_creates"] = GodotCSXScript::create_call_count;
        out["native_script_frees"] = GodotCSXScript::free_call_count;
        out["native_live_scripts"] = GodotCSXScript::create_call_count - GodotCSXScript::free_call_count;
        print_line(String("GODOTCSX_HOST_ASYNC_VERIFY=") + JSON::stringify(out));
        return (g_stage15_host_verify.normal_verified && g_stage15_host_verify.handle_reuse_verified) ? 1 : 0;
    }
    return 0;
}

uint64_t MonoWasmHost::peak_heap_bytes = 0;

static int godotcsx_aot_registered_count = 0;
static bool godotcsx_aot_managed_registered = false;
static const char *godotcsx_aot_registered_names[64] = {};

extern "C" void godotcsx_aot_module_registered(const char *p_name) {
    if (!p_name || !*p_name) {
        return;
    }
    if (godotcsx_aot_registered_count < 64) {
        godotcsx_aot_registered_names[godotcsx_aot_registered_count] = p_name;
    }
    godotcsx_aot_registered_count++;
    if (strcmp(p_name, "mono_aot_module_GodotCSX_Stage0_Managed_info") == 0) {
        godotcsx_aot_managed_registered = true;
    }
}

static bool script_property_matches(Object *p_owner, const ScriptExport &p_field, const Variant &p_expected) {
    bool valid = false;
    const Variant actual = p_owner->get(p_field.name, &valid);
    if (!valid || actual.get_type() != p_field.type) return false;
    if (p_field.type == Variant::FLOAT) {
        // PackedScene keeps doubles (or integer literals), C# stores a Single.
        if (p_expected.get_type() != Variant::FLOAT && p_expected.get_type() != Variant::INT) return false;
        return double(actual) == double(float(p_expected));
    }
    if (p_field.type == Variant::INT) {
        if (p_expected.get_type() != Variant::INT) return false;
        return int64_t(actual) == int64_t(p_expected);
    }
    if (p_field.type == Variant::BOOL) {
        if (p_expected.get_type() != Variant::BOOL) return false;
        return bool(actual) == bool(p_expected);
    }
    if (p_field.type == Variant::STRING) {
        if (p_expected.get_type() != Variant::STRING) return false;
        return String(actual) == String(p_expected);
    }
    if (p_field.type == Variant::VECTOR2) {
        if (p_expected.get_type() != Variant::VECTOR2) return false;
        const Vector2 a = actual;
        const Vector2 b = p_expected;
        return std::fabs(double(a.x) - double(b.x)) < 1e-5 && std::fabs(double(a.y) - double(b.y)) < 1e-5;
    }
    if (p_field.type == Variant::COLOR) {
        if (p_expected.get_type() != Variant::COLOR) return false;
        const Color a = actual;
        const Color b = p_expected;
        return std::fabs(double(a.r) - double(b.r)) < 1e-5 &&
                std::fabs(double(a.g) - double(b.g)) < 1e-5 &&
                std::fabs(double(a.b) - double(b.b)) < 1e-5 &&
                std::fabs(double(a.a) - double(b.a)) < 1e-5;
    }
    return actual == p_expected;
}

static int32_t godotcsx_string_name_to_utf8(GDExtensionConstStringNamePtr p_name, char *p_buffer, int32_t p_capacity) {
    const StringName &name = *static_cast<const StringName *>(p_name);
    const CharString utf8 = static_cast<String>(name).utf8();
    const int32_t length = utf8.length();
    if (p_buffer && p_capacity >= length && length > 0) {
        memcpy(p_buffer, utf8.get_data(), length);
    }
    return length;
}

static int32_t godotcsx_string_to_utf8(GDExtensionConstStringPtr p_str, char *p_buffer, int32_t p_capacity) {
    const String &str = *static_cast<const String *>(p_str);
    const CharString utf8 = str.utf8();
    const int32_t length = utf8.length();
    if (p_buffer && p_capacity >= length && length > 0) {
        memcpy(p_buffer, utf8.get_data(), length);
    }
    return length;
}

static void godotcsx_node_path_new_with_utf8(GDExtensionUninitializedTypePtr p_dest, const char *p_utf8, int32_t p_len) {
    const String text = (p_utf8 && p_len > 0) ? String::utf8(p_utf8, p_len) : String();
    memnew_placement(p_dest, NodePath(text));
}

static uint8_t godotcsx_is_instance_of_class(GDExtensionConstObjectPtr p_obj, const char *p_class_utf8, int32_t p_len) {
    const Object *obj = static_cast<const Object *>(p_obj);
    if (!obj || !p_class_utf8 || p_len <= 0) {
        return 0;
    }
    return obj->is_class(String::utf8(p_class_utf8, p_len)) ? 1 : 0;
}

namespace {

GDExtensionBool stage0_callable_valid(void *p_userdata) {
    return p_userdata != nullptr;
}

void stage0_callable_free(void *) {}

void stage0_callable_call(void *p_userdata, const GDExtensionConstVariantPtr *, GDExtensionInt, GDExtensionVariantPtr p_return, GDExtensionCallError *p_error) {
    auto *host = static_cast<MonoWasmHost *>(p_userdata);
    if (!host) return;
    host->on_timer_timeout();
    reinterpret_cast<GDExtensionInterfaceVariantNewNil>(
            GDExtension::get_interface_function("variant_new_nil"))(p_return);
    if (p_error) {
        p_error->error = GDEXTENSION_CALL_OK;
        p_error->argument = 0;
        p_error->expected = 0;
    }
}

uint32_t stage0_callable_hash(void *p_userdata) {
    return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(p_userdata));
}

}

void GodotCSXBenchSentinel::_notification(int p_what) {
    if (p_what != NOTIFICATION_PROCESS || !host) return;
    if (is_end) {
        host->on_script_benchmark_frame_end(get_process_delta_time());
    } else {
        host->on_script_benchmark_frame_begin();
    }
}

static Dictionary summarize_benchmark_series(const Vector<double> &p_values) {
    Dictionary result;
    if (p_values.is_empty()) {
        return result;
    }
    std::vector<double> sorted;
    sorted.reserve(p_values.size());
    double sum = 0.0;
    for (int i = 0; i < p_values.size(); i++) {
        sorted.push_back(p_values[i]);
        sum += p_values[i];
    }
    std::sort(sorted.begin(), sorted.end());
    auto percentile = [&](double p) -> double {
        const size_t n = sorted.size();
        if (n == 1) return sorted[0];
        const double rank = (p / 100.0) * double(n - 1);
        const size_t lo = static_cast<size_t>(std::floor(rank));
        const size_t hi = static_cast<size_t>(std::ceil(rank));
        const double frac = rank - double(lo);
        return sorted[lo] * (1.0 - frac) + sorted[hi] * frac;
    };
    result["min"] = sorted.front();
    result["p50"] = percentile(50.0);
    result["p95"] = percentile(95.0);
    result["p99"] = percentile(99.0);
    result["max"] = sorted.back();
    result["mean"] = sum / double(sorted.size());
    return result;
}

void MonoWasmHost::register_script_class_cache() {
    ProjectSettings::get_singleton()->store_global_class_list(Array());
}

void MonoWasmHost::_bind_methods() {
    ClassDB::bind_method(D_METHOD("boot"), &MonoWasmHost::boot);
    ClassDB::bind_method(D_METHOD("pump"), &MonoWasmHost::pump);
    ClassDB::bind_method(D_METHOD("is_booted"), &MonoWasmHost::is_booted);
    ClassDB::bind_method(D_METHOD("is_main_invoked"), &MonoWasmHost::is_main_invoked);
}

void MonoWasmHost::_notification(int p_what) {
    if (p_what == NOTIFICATION_PROCESS) {
        pump();
    } else if (p_what == NOTIFICATION_WM_WINDOW_FOCUS_OUT || p_what == NOTIFICATION_APPLICATION_PAUSED) {
        if (p_what == NOTIFICATION_WM_WINDOW_FOCUS_OUT) {
            print_line(String("GODOTCSX_GODOT_WINDOW_EVENT=focus_out what=") + itos(p_what));
        }
        if (booted && managed_on_app_lifecycle) {
            managed_on_app_lifecycle(1);
        }
    } else if (p_what == NOTIFICATION_WM_WINDOW_FOCUS_IN || p_what == NOTIFICATION_APPLICATION_RESUMED) {
        if (p_what == NOTIFICATION_WM_WINDOW_FOCUS_IN) {
            print_line(String("GODOTCSX_GODOT_WINDOW_EVENT=focus_in what=") + itos(p_what));
        }
        if (booted && managed_on_app_lifecycle) {
            managed_on_app_lifecycle(0);
        }
    }
}

void MonoWasmHost::input(const Ref<InputEvent> &p_event) {
    if (!booted || (!managed_on_touch && !managed_on_pointer) || p_event.is_null() || script_benchmark_enabled || benchmark_enabled) {
        return;
    }
    const InputEventScreenTouch *touch = Object::cast_to<InputEventScreenTouch>(p_event.ptr());
    if (touch) {
        const Vector2 pos = touch->get_position();
        const int32_t raw_phase = touch->is_pressed() ? 0 : (touch->is_canceled() ? 3 : 1);
        const char *raw_phase_name = raw_phase == 0 ? "start" : (raw_phase == 3 ? "cancel" : "end");
        int32_t cancel_reason = 0;
        int32_t effective_phase = raw_phase;
#ifdef GODOTCSX_MINIGAME_HOST
        if (!touch->is_pressed()) {
            cancel_reason = godotcsx_minigame_consume_touch_cancel(touch->get_index());
            if (cancel_reason > 0) {
                effective_phase = 3;
            }
        }
#endif
        if (touch->is_canceled() && cancel_reason == 0) {
            cancel_reason = 1;
        }
        if (!commercial_mode_enabled) {
            const char *effective_phase_name = effective_phase == 0 ? "start" : (effective_phase == 3 ? "cancel" : "end");
            const char *cancel_reason_name = cancel_reason == 2 ? "wx.onHide" : (cancel_reason == 1 ? "platform" : "none");
            print_line(String("GODOTCSX_GODOT_INPUT type=screen_touch phase=") + effective_phase_name +
                    " raw_phase=" + raw_phase_name +
                    " index=" + itos(touch->get_index()) +
                    " pressed=" + (touch->is_pressed() ? "1" : "0") +
                    " canceled=" + (touch->is_canceled() ? "1" : "0") +
                    " host_canceled=" + (cancel_reason > 0 ? "1" : "0") +
                    " cancel_reason=" + cancel_reason_name +
                    " pos=" + rtos(pos.x) + "," + rtos(pos.y));
        }
        if (managed_on_touch) {
            managed_on_touch(effective_phase, touch->get_index(), cancel_reason, pos.x, pos.y, 0.0, 0.0);
        }
        if (managed_on_pointer) {
            managed_on_pointer(effective_phase, touch->get_index(), pos.x, pos.y);
        }
        return;
    }
    const InputEventScreenDrag *drag = Object::cast_to<InputEventScreenDrag>(p_event.ptr());
    if (drag) {
        const Vector2 pos = drag->get_position();
        const Vector2 rel = drag->get_relative();
        if (!commercial_mode_enabled) {
            print_line(String("GODOTCSX_GODOT_INPUT type=screen_drag phase=move index=") + itos(drag->get_index()) +
                    " pos=" + rtos(pos.x) + "," + rtos(pos.y) +
                    " rel=" + rtos(rel.x) + "," + rtos(rel.y));
        }
        if (managed_on_touch) {
            managed_on_touch(2, drag->get_index(), 0, pos.x, pos.y, rel.x, rel.y);
        }
        if (managed_on_pointer) {
            managed_on_pointer(2, drag->get_index(), pos.x, pos.y);
        }
        return;
    }
    if (!managed_on_pointer || p_event->get_device() == InputEvent::DEVICE_ID_EMULATION) {
        return;
    }
    const InputEventMouseButton *mouse_btn = Object::cast_to<InputEventMouseButton>(p_event.ptr());
    if (mouse_btn && mouse_btn->get_button_index() == MouseButton::LEFT) {
        const Vector2 pos = mouse_btn->get_position();
        managed_on_pointer(mouse_btn->is_pressed() ? 0 : 1, 0, pos.x, pos.y);
        return;
    }
    const InputEventMouseMotion *mouse_motion = Object::cast_to<InputEventMouseMotion>(p_event.ptr());
    if (mouse_motion && mouse_motion->get_button_mask().has_flag(MouseButtonMask::LEFT)) {
        const Vector2 pos = mouse_motion->get_position();
        managed_on_pointer(2, 0, pos.x, pos.y);
    }
}

bool MonoWasmHost::boot() {
    if (booted) return main_invoked;

    auto classdb_get_method_bind = reinterpret_cast<GDExtensionInterfaceClassdbGetMethodBind>(
            GDExtension::get_interface_function("classdb_get_method_bind"));
    native_api.object_method_bind_ptrcall = reinterpret_cast<GDExtensionInterfaceObjectMethodBindPtrcall>(
            GDExtension::get_interface_function("object_method_bind_ptrcall"));
    native_api.object_method_bind_call = reinterpret_cast<GDExtensionInterfaceObjectMethodBindCall>(
            GDExtension::get_interface_function("object_method_bind_call"));
    native_api.string_name_new_with_utf8_chars_and_len = reinterpret_cast<GDExtensionInterfaceStringNameNewWithUtf8CharsAndLen>(
            GDExtension::get_interface_function("string_name_new_with_utf8_chars_and_len"));
    auto get_variant_destructor = reinterpret_cast<GDExtensionInterfaceVariantGetPtrDestructor>(
            GDExtension::get_interface_function("variant_get_ptr_destructor"));
    auto get_variant_ptr_constructor = reinterpret_cast<GDExtensionInterfaceVariantGetPtrConstructor>(
            GDExtension::get_interface_function("variant_get_ptr_constructor"));
    auto get_variant_constructor = reinterpret_cast<GDExtensionInterfaceGetVariantFromTypeConstructor>(
            GDExtension::get_interface_function("get_variant_from_type_constructor"));
    auto get_variant_converter = reinterpret_cast<GDExtensionInterfaceGetVariantToTypeConstructor>(
            GDExtension::get_interface_function("get_variant_to_type_constructor"));
    native_api.string_name_destroy = get_variant_destructor ? get_variant_destructor(GDEXTENSION_VARIANT_TYPE_STRING_NAME) : nullptr;
    native_api.variant_from_string_name = get_variant_constructor ? get_variant_constructor(GDEXTENSION_VARIANT_TYPE_STRING_NAME) : nullptr;
    native_api.variant_to_int = get_variant_converter ? get_variant_converter(GDEXTENSION_VARIANT_TYPE_INT) : nullptr;
    native_api.variant_new_nil = reinterpret_cast<GDExtensionInterfaceVariantNewNil>(
            GDExtension::get_interface_function("variant_new_nil"));
    native_api.variant_destroy = reinterpret_cast<GDExtensionInterfaceVariantDestroy>(
            GDExtension::get_interface_function("variant_destroy"));
    native_api.string_name_to_utf8 = &godotcsx_string_name_to_utf8;
    native_api.string_new_with_utf8_chars_and_len = reinterpret_cast<GDExtensionInterfaceStringNewWithUtf8CharsAndLen>(
            GDExtension::get_interface_function("string_new_with_utf8_chars_and_len"));
    native_api.string_destroy = get_variant_destructor ? get_variant_destructor(GDEXTENSION_VARIANT_TYPE_STRING) : nullptr;
    native_api.array_new = get_variant_ptr_constructor ? get_variant_ptr_constructor(GDEXTENSION_VARIANT_TYPE_ARRAY, 0) : nullptr;
    native_api.array_destroy = get_variant_destructor ? get_variant_destructor(GDEXTENSION_VARIANT_TYPE_ARRAY) : nullptr;
    native_api.callable_destroy = get_variant_destructor ? get_variant_destructor(GDEXTENSION_VARIANT_TYPE_CALLABLE) : nullptr;
    native_api.callable_custom_create2 = reinterpret_cast<GDExtensionInterfaceCallableCustomCreate2>(
            GDExtension::get_interface_function("callable_custom_create2"));
    auto global_get_singleton = reinterpret_cast<GDExtensionInterfaceGlobalGetSingleton>(
            GDExtension::get_interface_function("global_get_singleton"));
    StringName resource_loader_name("ResourceLoader");
    StringName class_db_name("ClassDB");
    native_api.resource_loader_instance = global_get_singleton ? global_get_singleton(&resource_loader_name) : nullptr;
    native_api.class_db_instance = global_get_singleton ? global_get_singleton(&class_db_name) : nullptr;
    native_api.callable_token = &native_api;
    native_api.string_size = sizeof(String);
    native_api.callable_size = sizeof(Callable);
    native_api.array_size = sizeof(Array);
    native_api.ref_get_object = reinterpret_cast<GDExtensionInterfaceRefGetObject>(
            GDExtension::get_interface_function("ref_get_object"));
    native_api.ref_set_object = reinterpret_cast<GDExtensionInterfaceRefSetObject>(
            GDExtension::get_interface_function("ref_set_object"));
    native_api.ref_size = sizeof(Ref<Resource>);
    native_api.callable_custom_info_size = sizeof(GDExtensionCallableCustomInfo2);
    native_api.callable_custom_call_offset = offsetof(GDExtensionCallableCustomInfo2, call_func);
    native_api.string_to_utf8 = &godotcsx_string_to_utf8;
    native_api.node_path_new_with_utf8 = &godotcsx_node_path_new_with_utf8;
    native_api.node_path_destroy = get_variant_destructor ? get_variant_destructor(GDEXTENSION_VARIANT_TYPE_NODE_PATH) : nullptr;
    native_api.node_path_size = sizeof(NodePath);
    native_api.is_instance_of_class = &godotcsx_is_instance_of_class;
    native_api.save_write_text = &godotcsx_native_save_write_text;
    native_api.save_read_text = &godotcsx_native_save_read_text;
    native_api.save_exists = &godotcsx_native_save_exists;
    native_api.save_delete = &godotcsx_native_save_delete;
    native_api.res_read_text = &godotcsx_native_res_read_text;
    native_api.res_file_exists = &godotcsx_native_res_file_exists;
    native_api.host_audio_command = &godotcsx_native_host_audio_command;
    native_api.is_minigame_host = &godotcsx_native_is_minigame_host;
#ifdef ENABLE_AOT
    native_api.runtime_variant = 1;
#endif
    native_api.struct_size = sizeof(GodotCSXNativeApi);
    native_api.methods_offset = offsetof(GodotCSXNativeApi, methods);
    if (!classdb_get_method_bind || !native_api.object_method_bind_ptrcall || !native_api.object_method_bind_call ||
            !native_api.string_name_new_with_utf8_chars_and_len || !native_api.string_name_destroy ||
            !native_api.string_to_utf8 || !native_api.node_path_new_with_utf8 || !native_api.node_path_destroy ||
            !native_api.is_instance_of_class ||
            !native_api.variant_new_nil || !native_api.variant_destroy ||
            !native_api.variant_from_string_name || !native_api.variant_to_int ||
            !native_api.string_new_with_utf8_chars_and_len || !native_api.string_destroy ||
            !native_api.array_new || !native_api.array_destroy || !native_api.callable_destroy || !native_api.callable_custom_create2 ||
            !native_api.resource_loader_instance || !native_api.class_db_instance || !native_api.ref_get_object || !native_api.ref_set_object) {
        print_line("GODOTCSX_GODOT_BINDINGS=FAIL_INTERFACE");
        return false;
    }
    static_assert(std::is_standard_layout_v<GodotCSXNativeApi>);
    static_assert(offsetof(GodotCSXNativeApi, methods) == 2 * sizeof(void *));
    static_assert(sizeof(native_api.methods) / sizeof(native_api.methods[0]) == GODOTCSX_METHOD_COUNT,
            "The native and generated Godot API method counts must match.");
    static_assert(sizeof(Vector2) == 8 && offsetof(Vector2, x) == 0 && offsetof(Vector2, y) == 4,
            "Vector2 wasm32 ABI layout mismatch.");
    static_assert(sizeof(Vector2i) == 8 && offsetof(Vector2i, x) == 0 && offsetof(Vector2i, y) == 4,
            "Vector2i wasm32 ABI layout mismatch.");
    static_assert(sizeof(Rect2) == 16 && offsetof(Rect2, position) == 0 && offsetof(Rect2, size) == 8,
            "Rect2 wasm32 ABI layout mismatch.");
    static_assert(sizeof(Color) == 16 && offsetof(Color, r) == 0 && offsetof(Color, g) == 4 &&
            offsetof(Color, b) == 8 && offsetof(Color, a) == 12,
            "Color wasm32 ABI layout mismatch.");

    for (const GodotCSXApiMethodDescription &description : GODOTCSX_API_METHODS) {
        GDExtensionUninitializedStringNamePtr class_name = alloca(sizeof(StringName));
        GDExtensionUninitializedStringNamePtr method_name = alloca(sizeof(StringName));
        native_api.string_name_new_with_utf8_chars_and_len(class_name, description.class_name, (int64_t)strlen(description.class_name));
        native_api.string_name_new_with_utf8_chars_and_len(method_name, description.method_name, (int64_t)strlen(description.method_name));
        GDExtensionMethodBindPtr method_bind = classdb_get_method_bind(class_name, method_name, description.hash);
        if (!method_bind) {
            native_api.string_name_destroy(class_name);
            native_api.string_name_destroy(method_name);
            print_line(String("GODOTCSX_GODOT_BINDINGS=FAIL_METHOD_") + String(description.class_name) + "." + description.method_name);
            return false;
        }

        if (description.id >= GODOTCSX_METHOD_COUNT) {
            native_api.string_name_destroy(class_name);
            native_api.string_name_destroy(method_name);
            print_line("GODOTCSX_GODOT_BINDINGS=FAIL_METHOD_ID");
            return false;
        }
        native_api.methods[description.id] = method_bind;
        native_api.string_name_destroy(class_name);
        native_api.string_name_destroy(method_name);
    }
    print_line("GODOTCSX_GODOT_BINDINGS=PASS");
    const String audio_driver_name = AudioServer::get_singleton() ? AudioServer::get_singleton()->get_driver_name() : String("Unavailable");
    print_line(String("GODOTCSX_AUDIO_DRIVER=name=") + audio_driver_name + " playback_verified=false");

    mono_wasm_setenv("DOTNET_SYSTEM_GLOBALIZATION_INVARIANT", "1");
    const String dir = "res://managed";
    Ref<DirAccess> access = DirAccess::open(dir);
    if (access.is_null()) { print_line("GODOTCSX_MONO_BOOT=FAIL_NO_MANAGED_DIR"); return false; }
    PackedStringArray files = access->get_files();
    files.sort();
    const String corelib = "System.Private.CoreLib.dll";
    if (!files.has(corelib)) { print_line("GODOTCSX_MONO_BOOT=FAIL_NO_CORELIB"); return false; }
    files.erase(corelib);
    files.insert(0, corelib);

    for (const String &file : files) {
        if (!file.ends_with(".dll")) continue;
        Ref<FileAccess> input = FileAccess::open(dir.path_join(file), FileAccess::READ);
        if (input.is_null()) { print_line(String("GODOTCSX_MONO_BOOT=FAIL_FILE_") + file); return false; }
        AssemblyStorage item;
        item.name = file.get_basename();
        item.bytes = input->get_buffer(input->get_length());
        if (item.bytes.is_empty()) return false;
        assemblies.push_back(item);
        AssemblyStorage &stored = assemblies.write[assemblies.size() - 1];
        CharString assembly_name = file.utf8();
        mono_wasm_add_assembly(assembly_name.get_data(), stored.bytes.ptr(), (unsigned int)stored.bytes.size());
    }
    print_line(String("GODOTCSX_MONO_ASSEMBLY_COUNT=") + itos(assemblies.size()));
    if (assemblies.is_empty()) { print_line("GODOTCSX_MONO_BOOT=FAIL_NO_DLLS"); return false; }

    const List<String> &arguments = OS::get_singleton()->get_cmdline_user_args();
    commercial_mode_enabled = bool(ProjectSettings::get_singleton()->get_setting("godotcsx/commercial_mode", false)) ||
            (arguments.find("--commercial-mode") != nullptr);
    String main_assembly_str = String(ProjectSettings::get_singleton()->get_setting("godotcsx/managed_assembly", ""));
    if (main_assembly_str.is_empty()) {
        if (commercial_mode_enabled) {
            for (const String &file : files) {
                if (file.ends_with(".runtimeconfig.json")) {
                    main_assembly_str = file.trim_suffix(".runtimeconfig.json");
                    break;
                }
            }
        }
        if (main_assembly_str.is_empty()) {
            main_assembly_str = "GodotCSX.Stage0.Managed";
        }
    }

    CharString runtime_config_path = dir.path_join(main_assembly_str + ".runtimeconfig.json").utf8();
    Ref<FileAccess> runtime_config = FileAccess::open(String::utf8(runtime_config_path.get_data()), FileAccess::READ);
    if (runtime_config.is_null()) { print_line("GODOTCSX_MONO_BOOT=FAIL_NO_RUNTIMECONFIG"); return false; }
    String config_text = runtime_config->get_as_text();
    Variant parsed_config = JSON::parse_string(config_text);
    if (parsed_config.get_type() != Variant::DICTIONARY) { print_line("GODOTCSX_MONO_BOOT=FAIL_RUNTIMECONFIG_PARSE"); return false; }
    Dictionary parsed_dictionary = parsed_config;
    Dictionary runtime_options = parsed_dictionary["runtimeOptions"];
    Dictionary config_properties = runtime_options["configProperties"];
    Vector<String> keys;
    Vector<String> values;
    for (const Variant &key_variant : config_properties.keys()) {
        String key = key_variant;
        keys.push_back(key);
        values.push_back(config_properties[key_variant].stringify());
    }
    keys.push_back("APP_CONTEXT_BASE_DIRECTORY");
    values.push_back("/");
    keys.push_back("RUNTIME_IDENTIFIER");
    values.push_back("browser-wasm");
    Vector<CharString> key_storage;
    Vector<CharString> value_storage;
    Vector<const char *> key_pointers;
    Vector<const char *> value_pointers;
    for (int i = 0; i < keys.size(); i++) {
        key_storage.push_back(keys[i].utf8());
        value_storage.push_back(values[i].utf8());
    }
    for (int i = 0; i < keys.size(); i++) {
        key_pointers.push_back(key_storage[i].get_data());
        value_pointers.push_back(value_storage[i].get_data());
    }

    mono_jiterp_parse_option("--no-jiterpreter-traces-enabled");
    mono_jiterp_parse_option("--no-jiterpreter-interp-entry-enabled");
    mono_jiterp_parse_option("--no-jiterpreter-jit-call-enabled");
    mono_wasm_load_runtime(0, key_pointers.size(), key_pointers.ptrw(), value_pointers.ptrw());
    const int logged_aot_modules = godotcsx_aot_registered_count < 64 ? godotcsx_aot_registered_count : 64;
    String expected_aot_symbol = String("mono_aot_module_") + main_assembly_str.replace(".", "_").replace("-", "_") + "_info";
    for (int i = 0; i < logged_aot_modules; i++) {
        if (godotcsx_aot_registered_names[i]) {
            String mod_name(godotcsx_aot_registered_names[i]);
            if (mod_name == expected_aot_symbol) {
                godotcsx_aot_managed_registered = true;
            }
            print_line(String("GODOTCSX_AOT_MODULE_REGISTERED=") + mod_name);
        }
    }
    print_line(String("GODOTCSX_AOT_REGISTERED_COUNT=") + itos(godotcsx_aot_registered_count) +
            " managed=" + (godotcsx_aot_managed_registered ? "1" : "0"));
    print_line(String("GODOTCSX_MEMORY_BASELINE=") + itos(emscripten_get_heap_size()));

    CharString assembly_name = main_assembly_str.utf8();
    char *argv[] = { assembly_name.ptrw(), nullptr };
    mono_wasm_set_main_args(1, argv);
    MonoAssembly *assembly = mono_wasm_assembly_load(assembly_name.get_data());
    if (!assembly) { print_line("GODOTCSX_MONO_BOOT=FAIL_ASSEMBLY"); return false; }
    MonoImage *assembly_image = mono_assembly_get_image(assembly);
    MonoClass *exports = nullptr;
    if (commercial_mode_enabled) {
        exports = mono_class_from_name(assembly_image, "GodotCSX.Runtime", "RuntimeExports");
    }
    if (!exports) {
        exports = mono_class_from_name(assembly_image, "", "Stage0Exports");
    }
    MonoMethod *get_entry_points = exports ? mono_class_get_method_from_name(exports, "GetEntryPoints", 1) : nullptr;
    if (!get_entry_points) {
        print_line("GODOTCSX_MONO_BOOT=FAIL_ENTRY_FACTORY");
        return false;
    }
    void *entry_points[24] = {};
    entry_points[13] = reinterpret_cast<void *>(&godotcsx_native_host_audio_command);
    entry_points[18] = reinterpret_cast<void *>(&godotcsx_native_stage15_verify);
    void *table_pointer = entry_points;
    void *entry_arguments[] = { &table_pointer };
    MonoObject *entry_exception = nullptr;
    mono_runtime_invoke(get_entry_points, nullptr, entry_arguments, &entry_exception);
    if (entry_exception) {
        print_line("GODOTCSX_MONO_BOOT=FAIL_ENTRY_FACTORY_EXCEPTION");
        return false;
    }
    if (commercial_mode_enabled) {
        const int required_slots[] = { 0, 6, 7, 8, 9, 10, 11, 14, 15, 22, 23 };
        for (int slot : required_slots) {
            if (!entry_points[slot]) {
                print_line("GODOTCSX_MONO_BOOT=FAIL_UNMANAGED_ENTRY");
                return false;
            }
        }
    } else {
        for (int i = 0; i < 24; i++) {
            if (i == 13 || i == 18) continue;
            if (!entry_points[i]) {
                print_line("GODOTCSX_MONO_BOOT=FAIL_UNMANAGED_ENTRY");
                return false;
            }
        }
    }
    managed_initialize = reinterpret_cast<InitializeCallback>(entry_points[0]);
    managed_create_player = reinterpret_cast<CreatePlayerCallback>(entry_points[1]);
    managed_process_player = reinterpret_cast<ProcessPlayerCallback>(entry_points[2]);
    managed_timer_timeout = reinterpret_cast<TimerTimeoutCallback>(entry_points[3]);
    managed_eh_benchmark = reinterpret_cast<TimerTimeoutCallback>(entry_points[5]);
    managed_on_touch = reinterpret_cast<ScreenTouchCallback>(entry_points[12]);
    managed_pump_main_loop = reinterpret_cast<PumpMainLoopCallback>(entry_points[14]);
    managed_get_allocated_bytes = reinterpret_cast<GetAllocatedBytesCallback>(entry_points[15]);
    managed_run_allocation_calibration = reinterpret_cast<TimerTimeoutCallback>(entry_points[16]);
    managed_fault_control = reinterpret_cast<FaultControlCallback>(entry_points[17]);
    managed_soak_control = reinterpret_cast<SoakControlCallback>(entry_points[19]);
    managed_soak_snapshot = reinterpret_cast<SoakSnapshotCallback>(entry_points[20]);
    managed_soak_async_snapshot = reinterpret_cast<SoakSnapshotCallback>(entry_points[21]);
    managed_on_pointer = reinterpret_cast<PointerInputCallback>(entry_points[22]);
    managed_on_app_lifecycle = reinterpret_cast<AppLifecycleCallback>(entry_points[23]);
    g_stage15_host_verify = {};
    GodotCSXScript::configure(
            reinterpret_cast<GodotCSXScript::ManagedCreate>(entry_points[6]),
            reinterpret_cast<GodotCSXScript::ManagedSet>(entry_points[7]),
            reinterpret_cast<GodotCSXScript::ManagedGet>(entry_points[8]),
            reinterpret_cast<GodotCSXScript::ManagedCall>(entry_points[11]),
            reinterpret_cast<GodotCSXScript::ManagedNotification>(entry_points[9]),
            reinterpret_cast<GodotCSXScript::ManagedFree>(entry_points[10]));
#ifndef GODOTCSX_AOT_STRIP
    auto managed_hot_reload = reinterpret_cast<void (*)(void *, int32_t)>(entry_points[4]);
#endif

    // Stage 1-012 Layer 3: mount JS-verified signed data hot-patch PCK AFTER Mono assemblies
    // are loaded from base pack (defense-in-depth against code replacement) and BEFORE scenes/data load.
    bool data_patch_mounted = false;
    String data_patch_pack;
    for (const String &arg : arguments) {
        if (arg.begins_with("--data-patch-pack=")) {
            data_patch_pack = arg.substr(strlen("--data-patch-pack="));
            break;
        }
    }
    if (!data_patch_pack.is_empty()) {
        const bool safe_vfs_path = data_patch_pack.begins_with("/godotcsx-stage0/") &&
                data_patch_pack.ends_with(".pck") &&
                !data_patch_pack.contains("..") &&
                !data_patch_pack.contains("\\");
        if (safe_vfs_path) {
            Variant mount_result = ProjectSettings::get_singleton()->call("load_resource_pack", data_patch_pack, true, 0);
            data_patch_mounted = mount_result.get_type() == Variant::BOOL && bool(mount_result);
            if (data_patch_mounted) {
                print_line(String("GODOTCSX_DATA_PATCH_MOUNT=PASS path=") + data_patch_pack);
            } else {
                print_line(String("GODOTCSX_DATA_PATCH_MOUNT=FALLBACK_LOAD_FAILED path=") + data_patch_pack);
            }
        } else {
            print_line(String("GODOTCSX_DATA_PATCH_MOUNT=FALLBACK_UNSAFE_PATH path=") + data_patch_pack);
        }
    }
    mono_wasm_setenv("GODOTCSX_DATA_PATCH_MOUNTED", data_patch_mounted ? "1" : "0");

    if (commercial_mode_enabled) {
        String entry_scene = String(ProjectSettings::get_singleton()->get_setting("godotcsx/entry_scene", ""));
        String auto_play_rounds;
        String auto_play_pause_cycle;
        String auto_play_reset_save;
        for (const String &arg : arguments) {
            if (arg.begins_with("--entry-scene=")) {
                entry_scene = arg.substr(strlen("--entry-scene="));
            } else if (arg.begins_with("--auto-play-rounds=")) {
                auto_play_rounds = arg.substr(strlen("--auto-play-rounds="));
            } else if (arg.begins_with("--auto-play-pause-cycle=")) {
                auto_play_pause_cycle = arg.substr(strlen("--auto-play-pause-cycle="));
            } else if (arg.begins_with("--auto-play-reset-save=")) {
                auto_play_reset_save = arg.substr(strlen("--auto-play-reset-save="));
            }
        }
        if (!auto_play_rounds.is_empty()) {
            CharString apr = auto_play_rounds.utf8();
            mono_wasm_setenv("GODOTCSX_AUTO_PLAY_ROUNDS", apr.get_data());
        }
        if (!auto_play_pause_cycle.is_empty()) {
            CharString appc = auto_play_pause_cycle.utf8();
            mono_wasm_setenv("GODOTCSX_AUTO_PLAY_PAUSE_CYCLE", appc.get_data());
        }
        if (!auto_play_reset_save.is_empty()) {
            CharString aprs = auto_play_reset_save.utf8();
            mono_wasm_setenv("GODOTCSX_AUTO_PLAY_RESET_SAVE", aprs.get_data());
        }
        if (entry_scene.is_empty() || !entry_scene.begins_with("res://") || entry_scene.contains("..")) {
            print_line(String("GODOTCSX_COMMERCIAL_MODE=FAIL_ENTRY_SCENE_SETTING scene=") + entry_scene);
            return false;
        }
        peak_heap_bytes = emscripten_get_heap_size();
        managed_initialize(&native_api);
        Ref<PackedScene> packed_entry = ResourceLoader::load(entry_scene, "PackedScene");
        if (packed_entry.is_null()) {
            print_line(String("GODOTCSX_COMMERCIAL_MODE=FAIL_LOAD_SCENE scene=") + entry_scene);
            return false;
        }
        Node *entry_root = packed_entry->instantiate();
        if (!entry_root) {
            print_line(String("GODOTCSX_COMMERCIAL_MODE=FAIL_INSTANTIATE scene=") + entry_scene);
            return false;
        }
        add_child(entry_root);
        set_process_input(true);
        booted = true;
        main_invoked = true;
        set_process(true);
        print_line(String("GODOTCSX_COMMERCIAL_MODE=PASS entry_scene=") + entry_scene + " assembly=" + main_assembly_str);
        print_line("GODOTCSX_MONO_UNMANAGED_ENTRY=PASS");
        print_line("GODOTCSX_GODOT_HOST_BOOT=PASS");
        RenderingServer::get_singleton()->connect("frame_post_draw", callable_mp(this, &MonoWasmHost::on_first_frame), CONNECT_ONE_SHOT);
        return true;
    }
    String cfg_version = "1";
    String cfg_banner = "base-v1";
    String cfg_multiplier = "1";
    Ref<FileAccess> stage_cfg_file = FileAccess::open("res://data/stage1-config.json", FileAccess::READ);
    if (stage_cfg_file.is_valid()) {
        Variant parsed_stage_cfg = JSON::parse_string(stage_cfg_file->get_as_text());
        if (parsed_stage_cfg.get_type() == Variant::DICTIONARY) {
            Dictionary stage_cfg_dict = parsed_stage_cfg;
            if (stage_cfg_dict.has("configVersion")) cfg_version = stage_cfg_dict["configVersion"].stringify();
            if (stage_cfg_dict.has("bannerLabel")) cfg_banner = String(stage_cfg_dict["bannerLabel"]);
            if (stage_cfg_dict.has("bonusMultiplier")) cfg_multiplier = stage_cfg_dict["bonusMultiplier"].stringify();
        }
    }
    CharString cfg_ver_utf8 = cfg_version.utf8();
    CharString cfg_banner_utf8 = cfg_banner.utf8();
    CharString cfg_mult_utf8 = cfg_multiplier.utf8();
    mono_wasm_setenv("GODOTCSX_CONFIG_VERSION", cfg_ver_utf8.get_data());
    mono_wasm_setenv("GODOTCSX_CONFIG_BANNER_LABEL", cfg_banner_utf8.get_data());
    mono_wasm_setenv("GODOTCSX_CONFIG_BONUS_MULTIPLIER", cfg_mult_utf8.get_data());

    benchmark_enabled = arguments.find("--stage0-benchmark") != nullptr;
    const bool first_frame_only = arguments.find("--stage0-first-frame-only") != nullptr;
    const bool benchmark_exceptions = arguments.find("--stage0-eh-benchmark") != nullptr;
    script_benchmark_enabled = arguments.find("--stage1-script-benchmark") != nullptr;
    fault_injection_enabled = arguments.find("--stage1-fault-injection") != nullptr;
    scene_soak_enabled = arguments.find("--stage1-scene-soak") != nullptr;
    soak_target_rounds = 300;
    soak_min_seconds = 600;
    soak_warmup_rounds = 2;
    soak_post_gc_enabled = true;
    soak_post_touch_enabled = false;
    for (const String &arg : arguments) {
        if (arg.begins_with("--soak-rounds=")) soak_target_rounds = MAX(1, arg.substr(strlen("--soak-rounds=")).to_int());
        else if (arg.begins_with("--soak-min-seconds=")) soak_min_seconds = MAX(0, arg.substr(strlen("--soak-min-seconds=")).to_int());
        else if (arg.begins_with("--soak-warmup-rounds=")) soak_warmup_rounds = MAX(1, arg.substr(strlen("--soak-warmup-rounds=")).to_int());
        else if (arg.begins_with("--soak-post-gc=")) soak_post_gc_enabled = arg.substr(strlen("--soak-post-gc=")).to_int() != 0;
        else if (arg.begins_with("--soak-post-touch=")) soak_post_touch_enabled = arg.substr(strlen("--soak-post-touch=")).to_int() != 0;
    }
    if (benchmark_exceptions && !managed_eh_benchmark) {
        print_line("GODOTCSX_EH_BENCHMARK=FAIL_NO_ENTRY");
        return false;
    }
    benchmark_enabled = benchmark_enabled && !first_frame_only && !script_benchmark_enabled && !fault_injection_enabled && !scene_soak_enabled;
    script_benchmark_enabled = script_benchmark_enabled && !fault_injection_enabled && !scene_soak_enabled;
    fault_injection_enabled = fault_injection_enabled && !scene_soak_enabled;
    mono_wasm_setenv("GODOTCSX_STAGE0_BENCHMARK", benchmark_enabled ? "1" : "0");
    mono_wasm_setenv("GODOTCSX_STAGE1_SCRIPT_BENCHMARK", script_benchmark_enabled ? "1" : "0");
    mono_wasm_setenv("GODOTCSX_STAGE1_FAULT_INJECTION", fault_injection_enabled ? "1" : "0");
    mono_wasm_setenv("GODOTCSX_STAGE1_SCENE_SOAK", scene_soak_enabled ? "1" : "0");
    peak_heap_bytes = emscripten_get_heap_size();
    print_line(String("GODOTCSX_MEMORY_BENCHMARK=") + itos(emscripten_get_heap_size()));
    managed_initialize(&native_api);
    if (!script_benchmark_enabled && !fault_injection_enabled && !scene_soak_enabled) {
#ifndef GODOTCSX_AOT_STRIP
        PackedByteArray patch_bytes = FileAccess::get_file_as_bytes("res://hot-reload/patch.dll");
        if (patch_bytes.is_empty()) {
            print_line("GODOTCSX_HOT_RELOAD=FAIL_NO_ASSEMBLY");
            return false;
        }
        managed_hot_reload(patch_bytes.ptrw(), patch_bytes.size());
#else
        print_line("GODOTCSX_HOT_RELOAD=DISABLED_AOT_STRIP");
#endif
    }
    exception_benchmark_enabled = benchmark_exceptions;
    const int player_count = benchmark_enabled ? 1000 : ((first_frame_only || script_benchmark_enabled || fault_injection_enabled || scene_soak_enabled) ? 0 : 1);
    for (int index = 0; index < player_count; index++) {
        Node2D *player = memnew(Node2D);
        player->set_name(String("Player") + itos(index));
        add_child(player);
        players.push_back(player);
        managed_create_player(player);
    }

    if (script_benchmark_enabled) {
        set_process_priority(-2);
        Ref<PackedScene> item_scene = ResourceLoader::load("res://scenes/collectible_item.tscn", "PackedScene");
        if (item_scene.is_null()) {
            print_line("GODOTCSX_SCRIPT_BENCHMARK=FAIL_LOAD_SCENE");
            return false;
        }
        script_benchmark_start_sentinel = memnew(GodotCSXBenchSentinel);
        script_benchmark_start_sentinel->set_name("ScriptBenchmarkStartSentinel");
        script_benchmark_start_sentinel->configure(this, false);
        script_benchmark_start_sentinel->set_process_priority(-1);
        script_benchmark_start_sentinel->set_process(true);
        add_child(script_benchmark_start_sentinel);

        script_benchmark_container = memnew(Node);
        script_benchmark_container->set_name("ScriptBenchmarkContainer");
        add_child(script_benchmark_container);

        const int creates_before = GodotCSXScript::create_call_count;
        for (int i = 0; i < 1000; i++) {
            Node *item = item_scene->instantiate();
            if (!item || !item->is_class("Node2D") || !item->get_script_instance()) {
                if (item) memdelete(item);
                print_line("GODOTCSX_SCRIPT_BENCHMARK=FAIL_INSTANTIATE");
                return false;
            }
            item->set_name(String("BenchItem") + itos(i));
            script_benchmark_container->add_child(item);
        }
        if (GodotCSXScript::create_call_count - creates_before != 1000) {
            print_line("GODOTCSX_SCRIPT_BENCHMARK=FAIL_CREATE_COUNT");
            return false;
        }

        script_benchmark_end_sentinel = memnew(GodotCSXBenchSentinel);
        script_benchmark_end_sentinel->set_name("ScriptBenchmarkEndSentinel");
        script_benchmark_end_sentinel->configure(this, true);
        script_benchmark_end_sentinel->set_process_priority(1);
        script_benchmark_end_sentinel->set_process(true);
        add_child(script_benchmark_end_sentinel);

        script_benchmark_frame = 0;
        script_benchmark_calls_start = GodotCSXScript::call_call_count;
        script_benchmark_notifs_start = GodotCSXScript::notification_call_count;
        script_benchmark_tree_ms.clear();
        script_benchmark_delta_ms.clear();
        script_benchmark_alloc_bytes.clear();
        script_benchmark_raw_alloc_bytes.clear();
        script_benchmark_raw_tree_usec.clear();
        script_benchmark_raw_delta_ms.clear();
        script_benchmark_raw_heap_bytes.clear();
        script_benchmark_raw_frame_calls.clear();
        script_benchmark_raw_frame_notifs.clear();
        script_benchmark_tree_ms.resize(0);
        script_benchmark_delta_ms.resize(0);
        peak_heap_bytes = MAX(peak_heap_bytes, emscripten_get_heap_size());
    }

    if (fault_injection_enabled) {
        Ref<PackedScene> item_scene = ResourceLoader::load("res://scenes/collectible_item.tscn", "PackedScene");
        if (item_scene.is_null()) {
            print_line("GODOTCSX_FAULT_INJECTION=FAIL_LOAD_SCENE");
            return false;
        }
        fault_injection_container = memnew(Node);
        fault_injection_container->set_name("FaultInjectionContainer");
        add_child(fault_injection_container);

        fault_creates_before = GodotCSXScript::create_call_count;
        fault_frees_before = GodotCSXScript::free_call_count;
        fault_call_errors_before = GodotCSXScript::call_error_count;
        fault_set_errors_before = GodotCSXScript::set_error_count;
        fault_injection_frame = 0;
        fault_set_rejected = false;
        fault_callable_triggered = false;
        fault_queue_free_requested = false;
        fault_healthy_x_at_fault = 0.0f;
        fault_healthy_post_frames = 0;

        managed_fault_control(2); // FaultProbeNode
        Node *bad_node = item_scene->instantiate();
        fault_probe_node = Object::cast_to<Node2D>(bad_node);
        if (!fault_probe_node || !fault_probe_node->get_script_instance()) {
            if (bad_node) memdelete(bad_node);
            print_line("GODOTCSX_FAULT_INJECTION=FAIL_CREATE_BAD");
            return false;
        }
        fault_probe_node->set_name("FaultProbeNode");
        fault_injection_container->add_child(fault_probe_node);

        // Immediately trigger CallableCall boundary fault while LastCreatedProbeCollectible is FaultProbeNode.
        fault_callable_triggered = (managed_fault_control(11) == 1);

        // Arm SetScriptProperty boundary fault and invoke real Godot Object::set across boundary.
        managed_fault_control(10);
        bool set_ok = true;
        fault_probe_node->set("BonusPoints", Variant(int64_t(777)), &set_ok);
        fault_set_rejected = !set_ok;

        managed_fault_control(3); // HealthySurvivorNode
        Node *good_node = item_scene->instantiate();
        fault_healthy_node = Object::cast_to<Node2D>(good_node);
        managed_fault_control(0);
        if (!fault_healthy_node || !fault_healthy_node->get_script_instance()) {
            if (good_node) memdelete(good_node);
            print_line("GODOTCSX_FAULT_INJECTION=FAIL_CREATE_HEALTHY");
            return false;
        }
        fault_healthy_node->set_name("HealthySurvivorNode");
        fault_healthy_node->set_position(Vector2(10.0f, 20.0f));
        fault_injection_container->add_child(fault_healthy_node);
    }

    if (scene_soak_enabled) {
        const uint64_t boot_nonce = OS::get_singleton()->get_ticks_usec() ^ (reinterpret_cast<uintptr_t>(this) * 2654435761ULL);
        soak_host_boot_id = String("host-") + String::num_uint64(boot_nonce, 16);
        soak_scene_slot = memnew(Node);
        soak_scene_slot->set_name("Stage16SoakSceneSlot");
        add_child(soak_scene_slot);
        soak_phase = SOAK_LOAD_INITIAL_A;
        soak_in_warmup = true;
        soak_warmup_done = 0;
        soak_formal_round = 0;
        soak_generation = 0;
        soak_active_scene = nullptr;
        soak_active_obj_id = ObjectID();
        soak_post_touch_prompted = false;
        soak_post_touch_verified = false;
        soak_total_normal_frames = 0;
        soak_total_switch_frames = 0;
        soak_total_reclaim_frames = 0;
        soak_slowest_normal_ms = 0.0;
        soak_slowest_normal_round = 0;
        soak_slowest_switch_ms = 0.0;
        soak_slowest_switch_round = 0;
        soak_slowest_reclaim_ms = 0.0;
        soak_slowest_reclaim_round = 0;
        soak_slowest_switch_op_ms = 0.0;
        soak_slowest_switch_op_round = 0;
        soak_slowest_reclaim_op_ms = 0.0;
        soak_slowest_reclaim_op_round = 0;
        soak_tail_normal_frames = 0;
        soak_tail_normal_max_ms = 0.0;
        soak_tail_switch_frames = 0;
        soak_tail_switch_max_ms = 0.0;
        soak_tail_switch_op_max_ms = 0.0;
        soak_tail_reclaim_frames = 0;
        soak_tail_reclaim_max_ms = 0.0;
        soak_tail_reclaim_op_max_ms = 0.0;
        if (soak_post_touch_enabled) {
            set_process_input(true);
        }
        Dictionary cfg;
        cfg["host_boot_id"] = soak_host_boot_id;
        cfg["target_rounds"] = soak_target_rounds;
        cfg["min_seconds"] = soak_min_seconds;
        cfg["warmup_rounds"] = soak_warmup_rounds;
        cfg["post_gc_enabled"] = soak_post_gc_enabled;
        cfg["post_touch_enabled"] = soak_post_touch_enabled;
        cfg["scene_a_path"] = "res://editor_scene.tscn";
        cfg["scene_b_path"] = "res://scenes/soak_arena.tscn";
        print_line(String("GODOTCSX_SOAK_CONFIG=") + JSON::stringify(cfg));
    }

    if (!benchmark_enabled && !first_frame_only && !benchmark_exceptions && !script_benchmark_enabled && !fault_injection_enabled && !scene_soak_enabled) {
        Ref<PackedScene> scene = ResourceLoader::load("res://editor_scene.tscn", "PackedScene");
        Node *scripted_player = scene.is_valid() ? scene->instantiate() : nullptr;
        if (!scripted_player || !scripted_player->is_class("Node2D")) {
            if (scripted_player) memdelete(scripted_player);
            print_line("GODOTCSX_CHECK_SCRIPT_SCENE=FAIL_RESTORE");
            return false;
        }
        Node *hud_panel = scripted_player->get_node_or_null(NodePath("HudPanel"));
        Node *game_state = scripted_player->get_node_or_null(NodePath("GameState"));
        if (!hud_panel || !hud_panel->is_class("Control") ||
                !game_state || game_state->is_class("Node2D") || game_state->is_class("Control")) {
            memdelete(scripted_player);
            print_line("GODOTCSX_CHECK_SCRIPT_SCENE=FAIL_TREE");
            return false;
        }

        struct ScriptNodeCheck {
            Node *node = nullptr;
            const char *expected_name = nullptr;
            const char *expected_base = nullptr;
            Ref<GodotCSXScript> script;
            ScriptInstance *instance = nullptr;
            const ScriptDescriptor *desc = nullptr;
            Vector<Variant> restored;
        };

        ScriptNodeCheck checks[3] = {
            { scripted_player, "CSharpScriptPlayer", "Node2D" },
            { hud_panel, "HudPanel", "Control" },
            { game_state, "GameState", "Node" },
        };

        const Ref<SceneState> state = scene->get_state();
        if (state->get_node_count() != 3 || script_descriptor_count < 4 || script_descriptor_count > 16) {
            memdelete(scripted_player);
            print_line("GODOTCSX_CHECK_SCRIPT_SCENE=FAIL_COUNT");
            return false;
        }

        bool seen_script_ids[16] = {};
        for (int c = 0; c < 3; c++) {
            auto &entry = checks[c];
            entry.script = entry.node->get_script();
            entry.instance = entry.node->get_script_instance();
            entry.desc = entry.script.is_valid() ? entry.script->get_descriptor() : nullptr;
            if (!entry.instance || entry.script.is_null() || !entry.desc ||
                    entry.desc->script_id < 0 || entry.desc->script_id >= script_descriptor_count || seen_script_ids[entry.desc->script_id] ||
                    String(entry.desc->base_type) != String(entry.expected_base) ||
                    entry.script->get_global_name() != StringName(entry.desc->class_name) ||
                    entry.script->get_instance_base_type() != StringName(entry.desc->base_type) ||
                    entry.instance->get_owner() != entry.node ||
                    !entry.script->instance_has(entry.node) ||
                    entry.instance->get_script().ptr() != entry.script.ptr()) {
                memdelete(scripted_player);
                print_line(String("GODOTCSX_CHECK_SCRIPT_INSTANCE=FAIL_ATTACH node=") + entry.expected_name);
                return false;
            }
            seen_script_ids[entry.desc->script_id] = true;

            int state_node_idx = -1;
            for (int n = 0; n < state->get_node_count(); n++) {
                if (state->get_node_name(n) == StringName(entry.expected_name)) {
                    state_node_idx = n;
                    break;
                }
            }
            if (state_node_idx < 0) {
                memdelete(scripted_player);
                print_line(String("GODOTCSX_CHECK_SCRIPT_SCENE=FAIL_STATE_NODE node=") + entry.expected_name);
                return false;
            }
            entry.restored.resize(entry.desc->field_count);
            for (int f = 0; f < entry.desc->field_count; f++) {
                const auto &field = script_exports[entry.desc->field_offset + f];
                Variant expected_val = field.value;
                for (int prop = 0; prop < state->get_node_property_count(state_node_idx); prop++) {
                    if (state->get_node_property_name(state_node_idx, prop) == StringName(field.name)) {
                        expected_val = state->get_node_property_value(state_node_idx, prop);
                        break;
                    }
                }
                entry.restored.write[f] = expected_val;
                if (!script_property_matches(entry.node, field, expected_val)) {
                    print_line(String("GODOTCSX_CHECK_SCRIPT_SCENE=FAIL_RESTORE node=") + entry.expected_name + " field=" + field.name);
                    memdelete(scripted_player);
                    return false;
                }
            }
        }
        print_line("GODOTCSX_CHECK_SCRIPT_SCENE=PASS");
        print_line("GODOTCSX_CHECK_SCRIPT_INSTANCE=PASS");
        print_line("GODOTCSX_CHECK_CSHARP_NODE_SCRIPT=PASS");

        // Verify property metadata and strict cross-script isolation of property names.
        bool metadata_valid = true;
        for (int c = 0; c < 3; c++) {
            auto &entry = checks[c];
            List<PropertyInfo> properties;
            entry.instance->get_property_list(&properties);
            List<MethodInfo> methods;
            entry.instance->get_method_list(&methods);
            metadata_valid = metadata_valid &&
                    properties.size() == entry.desc->field_count &&
                    methods.size() == 4 &&
                    entry.instance->get_method_argument_count("_process") == 1 &&
                    entry.instance->has_method("_ready");
            for (int f = 0; f < entry.desc->field_count; f++) {
                const auto &field = script_exports[entry.desc->field_offset + f];
                bool field_valid = false;
                metadata_valid = metadata_valid &&
                        entry.instance->get_property_type(field.name, &field_valid) == static_cast<Variant::Type>(field.type) &&
                        field_valid;
            }
            bool unknown_valid = true;
            entry.instance->get_property_type("Unknown", &unknown_valid);
            metadata_valid = metadata_valid && !unknown_valid;
            // Ensure another script's field name is not exposed on this script.
            const auto &other = checks[(c + 1) % 3];
            bool foreign_valid = true;
            entry.instance->get_property_type(script_exports[other.desc->field_offset].name, &foreign_valid);
            metadata_valid = metadata_valid && !foreign_valid;
        }
        print_line(metadata_valid ? "GODOTCSX_CHECK_SCRIPT_PROPERTIES=PASS" : "GODOTCSX_CHECK_SCRIPT_PROPERTIES=FAIL_METADATA");
        if (!metadata_valid) { memdelete(scripted_player); return false; }

        // Verify strict wrong-type rejection and default value revert across all 4 types.
        bool revert_valid = true;
        for (int c = 0; c < 3; c++) {
            auto &entry = checks[c];
            for (int f = 0; f < entry.desc->field_count; f++) {
                const auto &field = script_exports[entry.desc->field_offset + f];
                if (field.type == Variant::BOOL) {
                    revert_valid = revert_valid &&
                            !entry.instance->set(field.name, Variant(1)) &&
                            !entry.instance->set(field.name, Variant(0)) &&
                            !entry.instance->set(field.name, Variant(1.0)) &&
                            !entry.instance->set(field.name, Variant(String("true")));
                } else if (field.type == Variant::INT) {
                    revert_valid = revert_valid &&
                            !entry.instance->set(field.name, Variant(true)) &&
                            !entry.instance->set(field.name, Variant(false)) &&
                            !entry.instance->set(field.name, Variant(1.5)) &&
                            !entry.instance->set(field.name, Variant(String("1"))) &&
                            !entry.instance->set(field.name, Variant(int64_t(2147483648LL))) &&
                            !entry.instance->set(field.name, Variant(int64_t(-2147483649LL)));
                } else if (field.type == Variant::FLOAT) {
                    revert_valid = revert_valid &&
                            !entry.instance->set(field.name, Variant(true)) &&
                            !entry.instance->set(field.name, Variant(String("wrong-type")));
                } else if (field.type == Variant::STRING) {
                    revert_valid = revert_valid &&
                            !entry.instance->set(field.name, Variant(1)) &&
                            !entry.instance->set(field.name, Variant(true)) &&
                            !entry.instance->set(field.name, Variant(1.5));
                } else if (field.type == Variant::VECTOR2) {
                    revert_valid = revert_valid &&
                            !entry.instance->set(field.name, Variant(1)) &&
                            !entry.instance->set(field.name, Variant(true)) &&
                            !entry.instance->set(field.name, Variant(1.5)) &&
                            !entry.instance->set(field.name, Variant(String("1,2"))) &&
                            !entry.instance->set(field.name, Variant(Color(1, 1, 1, 1))) &&
                            !entry.instance->set(field.name, Variant(Vector2(NAN, 0.0f)));
                } else if (field.type == Variant::COLOR) {
                    revert_valid = revert_valid &&
                            !entry.instance->set(field.name, Variant(1)) &&
                            !entry.instance->set(field.name, Variant(true)) &&
                            !entry.instance->set(field.name, Variant(1.5)) &&
                            !entry.instance->set(field.name, Variant(String("#ffffff"))) &&
                            !entry.instance->set(field.name, Variant(Vector2(1.0f, 2.0f))) &&
                            !entry.instance->set(field.name, Variant(Color(NAN, 0.0f, 0.0f, 1.0f)));
                }
                Variant reverted;
                revert_valid = revert_valid &&
                        entry.instance->property_can_revert(field.name) &&
                        entry.instance->property_get_revert(field.name, reverted) &&
                        reverted.get_type() == field.type &&
                        reverted == field.value &&
                        script_property_matches(entry.node, field, entry.restored[f]);
            }
        }
        print_line(revert_valid ? "GODOTCSX_CHECK_SCRIPT_REVERT=PASS" : "GODOTCSX_CHECK_SCRIPT_REVERT=FAIL_VALUE");
        if (!revert_valid) { memdelete(scripted_player); return false; }

        bool call_valid = true;
        for (int c = 0; c < 3; c++) {
            Callable::CallError error;
            checks[c].instance->callp("missing_method", nullptr, 0, error);
            call_valid = call_valid && error.error == Callable::CallError::CALL_ERROR_INVALID_METHOD;
            checks[c].instance->callp("_process", nullptr, 0, error);
            call_valid = call_valid && error.error == Callable::CallError::CALL_ERROR_TOO_FEW_ARGUMENTS;
        }
        print_line(call_valid ? "GODOTCSX_CHECK_SCRIPT_CALL=PASS" : "GODOTCSX_CHECK_SCRIPT_CALL=FAIL_ERROR");
        if (!call_valid) { memdelete(scripted_player); return false; }

        // Cross-base mismatch attachment must be rejected before allocating any managed instance.
        const int creates_before_mismatch = GodotCSXScript::create_call_count;
        bool mismatch_rejected = true;
        {
            Node2D *wrong_for_hud = memnew(Node2D);
            wrong_for_hud->set_script(checks[1].script);
            mismatch_rejected = mismatch_rejected && !wrong_for_hud->get_script_instance() && !checks[1].script->instance_has(wrong_for_hud);
            memdelete(wrong_for_hud);

            Node *plain_for_hud = memnew(Node);
            plain_for_hud->set_script(checks[1].script);
            mismatch_rejected = mismatch_rejected && !plain_for_hud->get_script_instance() && !checks[1].script->instance_has(plain_for_hud);
            memdelete(plain_for_hud);

            Node *plain_for_player = memnew(Node);
            plain_for_player->set_script(checks[0].script);
            mismatch_rejected = mismatch_rejected && !plain_for_player->get_script_instance() && !checks[0].script->instance_has(plain_for_player);
            memdelete(plain_for_player);

            Control *control_for_player = memnew(Control);
            control_for_player->set_script(checks[0].script);
            mismatch_rejected = mismatch_rejected && !control_for_player->get_script_instance() && !checks[0].script->instance_has(control_for_player);
            memdelete(control_for_player);
        }
        mismatch_rejected = mismatch_rejected && (GodotCSXScript::create_call_count == creates_before_mismatch);
        print_line(mismatch_rejected ? "GODOTCSX_CHECK_BASE_TYPE_MISMATCH=PASS" : "GODOTCSX_CHECK_BASE_TYPE_MISMATCH=FAIL");
        if (!mismatch_rejected) { memdelete(scripted_player); return false; }

        // Per-script second instance defaults, INT32_MIN/INT32_MAX bit-exact round-trip, isolation, and release.
        bool defaults_valid = true;
        bool int_boundary_valid = true;
        int int_boundary_count = 0;
        bool independent = true;
        for (int c = 0; c < 3; c++) {
            auto &entry = checks[c];
            Node *second_owner = nullptr;
            if (String(entry.expected_base) == "Node2D") second_owner = memnew(Node2D);
            else if (String(entry.expected_base) == "Control") second_owner = memnew(Control);
            else second_owner = memnew(Node);

            second_owner->set_script(entry.script);
            defaults_valid = defaults_valid && entry.script->instance_has(second_owner);
            for (int f = 0; f < entry.desc->field_count; f++) {
                const auto &field = script_exports[entry.desc->field_offset + f];
                defaults_valid = defaults_valid && script_property_matches(second_owner, field, field.value);
            }

            Vector<Variant> altered;
            altered.resize(entry.desc->field_count);
            for (int f = 0; f < entry.desc->field_count; f++) {
                const auto &field = script_exports[entry.desc->field_offset + f];
                bool set_ok = false;
                if (field.type == Variant::INT) {
                    const Variant min_val = Variant(int64_t(INT32_MIN));
                    const Variant max_val = Variant(int64_t(INT32_MAX));
                    bool min_ok = false;
                    second_owner->set(field.name, min_val, &min_ok);
                    int_boundary_valid = int_boundary_valid && min_ok &&
                            script_property_matches(second_owner, field, min_val) &&
                            script_property_matches(entry.node, field, entry.restored[f]);
                    bool max_ok = false;
                    second_owner->set(field.name, max_val, &max_ok);
                    int_boundary_valid = int_boundary_valid && max_ok &&
                            script_property_matches(second_owner, field, max_val) &&
                            script_property_matches(entry.node, field, entry.restored[f]);
                    int_boundary_count++;

                    altered.write[f] = Variant(int64_t(9001 + c * 10 + f));
                    second_owner->set(field.name, altered[f], &set_ok);
                } else if (field.type == Variant::BOOL) {
                    altered.write[f] = Variant(!bool(field.value));
                    second_owner->set(field.name, altered[f], &set_ok);
                } else if (field.type == Variant::FLOAT) {
                    const double probe = 721.5 + c * 10 + f;
                    altered.write[f] = double(field.value) == probe ? -probe : probe;
                    second_owner->set(field.name, altered[f], &set_ok);
                } else if (field.type == Variant::VECTOR2) {
                    const Vector2 orig = field.value;
                    altered.write[f] = Vector2(orig.x + 13.5f + float(c), orig.y - 7.25f - float(f));
                    second_owner->set(field.name, altered[f], &set_ok);
                } else if (field.type == Variant::COLOR) {
                    altered.write[f] = Color(0.125f, 0.375f, 0.625f, 0.875f);
                    second_owner->set(field.name, altered[f], &set_ok);
                } else {
                    altered.write[f] = String(field.value) + "-second-owner-" + itos(c) + "-" + itos(f);
                    second_owner->set(field.name, altered[f], &set_ok);
                }
                independent = independent && set_ok &&
                        script_property_matches(second_owner, field, altered[f]) &&
                        script_property_matches(entry.node, field, entry.restored[f]);
            }
            for (int f = 0; f < entry.desc->field_count; f++) {
                const auto &field = script_exports[entry.desc->field_offset + f];
                independent = independent && script_property_matches(second_owner, field, altered[f]);
            }
            second_owner->set_script(Variant());
            independent = independent && !second_owner->get_script_instance();
            memdelete(second_owner);
            for (int f = 0; f < entry.desc->field_count; f++) {
                const auto &field = script_exports[entry.desc->field_offset + f];
                independent = independent && script_property_matches(entry.node, field, entry.restored[f]);
            }
        }
        int_boundary_valid = int_boundary_valid && int_boundary_count >= 2;
        print_line(defaults_valid ? "GODOTCSX_CHECK_SCRIPT_GET=PASS" : "GODOTCSX_CHECK_SCRIPT_GET=FAIL_DEFAULT");
        print_line(int_boundary_valid ? "GODOTCSX_CHECK_INT_BOUNDARY=PASS" : "GODOTCSX_CHECK_INT_BOUNDARY=FAIL");
        print_line((defaults_valid && independent) ? "GODOTCSX_CHECK_SCRIPT_SET=PASS" : "GODOTCSX_CHECK_SCRIPT_SET=FAIL_WRITE_OR_ISOLATION");
        print_line((defaults_valid && int_boundary_valid && independent) ? "GODOTCSX_CHECK_MULTI_SCRIPT_ISOLATION=PASS" : "GODOTCSX_CHECK_MULTI_SCRIPT_ISOLATION=FAIL");

        if (!defaults_valid || !int_boundary_valid || !independent ||
                GodotCSXScript::create_call_count < 6 || GodotCSXScript::set_call_count < 12 ||
                GodotCSXScript::get_call_count < 24 || GodotCSXScript::call_call_count < 6 ||
                GodotCSXScript::free_call_count < 3) {
            memdelete(scripted_player);
            print_line("GODOTCSX_CHECK_SCRIPT_LIFETIME=FAIL_STATE");
            return false;
        }
        print_line("GODOTCSX_CHECK_SCRIPT_LIFETIME=PASS");
        print_line(String("GODOTCSX_NATIVE_ENTRY_VERIFIED=PASS create=") +
                itos(GodotCSXScript::create_call_count) +
                " set=" + itos(GodotCSXScript::set_call_count) +
                " get=" + itos(GodotCSXScript::get_call_count) +
                " call=" + itos(GodotCSXScript::call_call_count) +
                " free=" + itos(GodotCSXScript::free_call_count));
        add_child(scripted_player);
        // Attach a minimal visible ColorRect inside HudPanel (after _Ready checks) so touch
        // movement (CSharpScriptPlayer.SetPosition) and HUD sizing (HudPanel.SetSize) produce
        // immediately observable visual feedback on screen without altering parent child counts.
        Control *hud_control = Object::cast_to<Control>(hud_panel);
        if (hud_control) {
            ColorRect *hud_bg = memnew(ColorRect);
            hud_bg->set_name("HudVisualSurface");
            hud_bg->set_color(Color(0.14f, 0.72f, 0.96f, 0.95f));
            hud_bg->set_anchors_and_offsets_preset(Control::PRESET_FULL_RECT);
            hud_bg->set_mouse_filter(Control::MOUSE_FILTER_IGNORE);
            hud_control->add_child(hud_bg);
        }
        // Attach observable non-blocking audio control zone bars directly on MonoWasmHost (never altering
        // CSharpScriptPlayer/HudPanel child counts) matching MyCSharpNode.ResolveAudioActionForTouch:
        // Green=PLAY, Yellow=PAUSE, Red=STOP, Purple=DESTROY.
        auto attach_audio_bar = [this](const char *bar_name, float y_pos, float btn_w, float btn_h) {
            Control *bar = memnew(Control);
            bar->set_name(bar_name);
            bar->set_position(Vector2(0.0f, y_pos));
            bar->set_size(Vector2(btn_w * 4.0f, btn_h));
            bar->set_mouse_filter(Control::MOUSE_FILTER_IGNORE);
            const Color colors[4] = {
                Color(0.18f, 0.78f, 0.34f, 0.85f),
                Color(0.95f, 0.76f, 0.16f, 0.85f),
                Color(0.92f, 0.28f, 0.24f, 0.85f),
                Color(0.62f, 0.34f, 0.90f, 0.85f),
            };
            const char *names[4] = { "AudioPlayZone", "AudioPauseZone", "AudioStopZone", "AudioDestroyZone" };
            for (int i = 0; i < 4; i++) {
                ColorRect *btn = memnew(ColorRect);
                btn->set_name(names[i]);
                btn->set_color(colors[i]);
                btn->set_position(Vector2(btn_w * float(i), 0.0f));
                btn->set_size(Vector2(btn_w - 2.0f, btn_h));
                btn->set_mouse_filter(Control::MOUSE_FILTER_IGNORE);
                bar->add_child(btn);
            }
            add_child(bar);
        };
        attach_audio_bar("AudioControlBarCompact", 0.0f, 60.0f, 28.0f);
        attach_audio_bar("AudioControlBarMobile", 420.0f, 220.0f, 140.0f);

        // STAGE2-001: Instantiate commercial 2D UI + gameplay showcase subscene (if present) and verify
        // Vector2/Color [Export] round-trip, wrong-type rejection, revert, and live UI/gameplay execution.
        if (ResourceLoader::exists("res://scenes/commercial_showcase.tscn")) {
            Ref<PackedScene> showcase_scene = ResourceLoader::load("res://scenes/commercial_showcase.tscn", "PackedScene");
            Node *showcase_node = showcase_scene.is_valid() ? showcase_scene->instantiate() : nullptr;
            if (!showcase_node || !showcase_node->is_class("Control") || !showcase_node->get_script_instance()) {
                if (showcase_node) memdelete(showcase_node);
                print_line("GODOTCSX_STAGE2_001_EXPORT=FAIL_INSTANTIATE");
                return false;
            }
            Ref<GodotCSXScript> sc_script = showcase_node->get_script();
            ScriptInstance *sc_inst = showcase_node->get_script_instance();
            const ScriptDescriptor *sc_desc = sc_script.is_valid() ? sc_script->get_descriptor() : nullptr;
            bool sc_ok = sc_desc != nullptr;
            int vec2_checked = 0;
            int color_checked = 0;
            if (sc_ok) {
                const Ref<SceneState> sc_state = showcase_scene->get_state();
                for (int f = 0; f < sc_desc->field_count; f++) {
                    const auto &field = script_exports[sc_desc->field_offset + f];
                    Variant expected_val = field.value;
                    for (int prop = 0; prop < sc_state->get_node_property_count(0); prop++) {
                        if (sc_state->get_node_property_name(0, prop) == StringName(field.name)) {
                            expected_val = sc_state->get_node_property_value(0, prop);
                            break;
                        }
                    }
                    sc_ok = sc_ok && script_property_matches(showcase_node, field, expected_val);
                    Variant reverted;
                    sc_ok = sc_ok && sc_inst->property_can_revert(field.name) &&
                            sc_inst->property_get_revert(field.name, reverted) &&
                            reverted.get_type() == field.type && reverted == field.value;
                    if (field.type == Variant::VECTOR2) {
                        vec2_checked++;
                        sc_ok = sc_ok &&
                                !sc_inst->set(field.name, Variant(1)) &&
                                !sc_inst->set(field.name, Variant(true)) &&
                                !sc_inst->set(field.name, Variant(String("1,2"))) &&
                                !sc_inst->set(field.name, Variant(Color(1, 1, 1, 1))) &&
                                !sc_inst->set(field.name, Variant(Vector2(NAN, 1.0f))) &&
                                !sc_inst->set(field.name, Variant(Vector2(INFINITY, 1.0f))) &&
                                script_property_matches(showcase_node, field, expected_val);
                    } else if (field.type == Variant::COLOR) {
                        color_checked++;
                        sc_ok = sc_ok &&
                                !sc_inst->set(field.name, Variant(1)) &&
                                !sc_inst->set(field.name, Variant(true)) &&
                                !sc_inst->set(field.name, Variant(String("#ffffff"))) &&
                                !sc_inst->set(field.name, Variant(Vector2(1.0f, 2.0f))) &&
                                !sc_inst->set(field.name, Variant(Color(NAN, 0.5f, 0.5f, 1.0f))) &&
                                !sc_inst->set(field.name, Variant(Color(0.5f, INFINITY, 0.5f, 1.0f))) &&
                                script_property_matches(showcase_node, field, expected_val);
                    }
                }
            }
            sc_ok = sc_ok && vec2_checked >= 1 && color_checked >= 1;
            print_line(sc_ok ? String("GODOTCSX_STAGE2_001_EXPORT=PASS vec2=") + itos(vec2_checked) + " color=" + itos(color_checked)
                             : String("GODOTCSX_STAGE2_001_EXPORT=FAIL"));
            if (!sc_ok) {
                memdelete(showcase_node);
                return false;
            }
            add_child(showcase_node);
        }
        set_process_input(true);
    }
    booted = true;
    main_invoked = true;
    set_process(true);

    if (!script_benchmark_enabled && !fault_injection_enabled && !scene_soak_enabled) {
        timer = memnew(Timer);
        timer->set_name("Stage0Timer");
        timer->set_one_shot(true);
        add_child(timer);
        GDExtensionCallableCustomInfo2 callable_info = {};
        callable_info.callable_userdata = this;
        callable_info.token = this;
        callable_info.object_id = get_instance_id();
        callable_info.call_func = stage0_callable_call;
        callable_info.is_valid_func = stage0_callable_valid;
        callable_info.free_func = stage0_callable_free;
        callable_info.hash_func = stage0_callable_hash;
        Callable timeout_callable;
        reinterpret_cast<GDExtensionInterfaceCallableCustomCreate2>(GDExtension::get_interface_function("callable_custom_create2"))(&timeout_callable, &callable_info);
        timer->connect("timeout", timeout_callable);
        timer->start(0.1);
    }

    print_line("GODOTCSX_MONO_UNMANAGED_ENTRY=PASS");
    print_line("GODOTCSX_GODOT_HOST_BOOT=PASS");
    RenderingServer::get_singleton()->connect("frame_post_draw", callable_mp(this, &MonoWasmHost::on_first_frame), CONNECT_ONE_SHOT);
    return true;
}

void MonoWasmHost::pump() {
    const uint64_t current_heap_bytes = emscripten_get_heap_size();
    peak_heap_bytes = MAX(peak_heap_bytes, current_heap_bytes);
    if (!booted) return;
    main_loop_frame++;
    if (!allocation_calibration_triggered && !commercial_mode_enabled && !fault_injection_enabled && main_loop_frame == 1 && managed_run_allocation_calibration) {
        allocation_calibration_triggered = true;
        managed_run_allocation_calibration();
    }
    if (managed_pump_main_loop) {
        managed_pump_main_loop(main_loop_frame);
    }
    if (scene_soak_enabled) {
        step_scene_soak(get_process_delta_time() * 1000.0);
        if (!scene_soak_enabled) return;
    }
    if (fault_injection_enabled) {
        fault_injection_frame++;
        if (fault_injection_frame == 2 && fault_healthy_node) {
            fault_healthy_x_at_fault = fault_healthy_node->get_position().x;
        } else if (fault_injection_frame >= 3 && fault_injection_frame <= 7 && fault_healthy_node) {
            fault_healthy_post_frames++;
        } else if (fault_injection_frame == 8 && !fault_queue_free_requested) {
            fault_queue_free_requested = true;
            const float healthy_final_x = fault_healthy_node ? fault_healthy_node->get_position().x : 0.0f;
            if (fault_probe_node) {
                fault_probe_node->queue_free();
                fault_probe_node = nullptr;
            }
            if (fault_healthy_node) {
                fault_healthy_node->queue_free();
                fault_healthy_node = nullptr;
            }
            // Store final healthy X before deletion in fault_healthy_x_at_fault delta check below.
            fault_healthy_x_at_fault = healthy_final_x - fault_healthy_x_at_fault;
        } else if (fault_queue_free_requested) {
            const int created = GodotCSXScript::create_call_count - fault_creates_before;
            const int freed = GodotCSXScript::free_call_count - fault_frees_before;
            const int active_instances = managed_fault_control ? managed_fault_control(12) : -1;
            const int active_gch = managed_fault_control ? managed_fault_control(13) : -1;
            const int boundary_faults = managed_fault_control ? managed_fault_control(14) : -1;
            const int unobserved = managed_fault_control ? managed_fault_control(15) : -1;
            const int static_probe_ref_active = managed_fault_control ? managed_fault_control(16) : -1;
            if ((freed >= created && active_instances == 0 && active_gch == 0) || fault_injection_frame >= 25) {
                const int native_call_errors = GodotCSXScript::call_error_count - fault_call_errors_before;
                const int native_set_errors = GodotCSXScript::set_error_count - fault_set_errors_before;
                Dictionary res;
                res["expected_fault_count"] = 4;
                res["observed_boundary_faults"] = boundary_faults;
                res["native_call_error_count"] = native_call_errors;
                res["native_set_error_count"] = native_set_errors;
                res["set_property_returned_false"] = fault_set_rejected;
                res["callable_fault_triggered"] = fault_callable_triggered;
                res["healthy_post_fault_frames"] = fault_healthy_post_frames;
                res["healthy_delta_x"] = double(fault_healthy_x_at_fault);
                res["created_instances"] = created;
                res["freed_instances"] = freed;
                res["active_instances_after"] = active_instances;
                res["active_gchandles_after"] = active_gch;
                res["static_probe_ref_cleared"] = (static_probe_ref_active == 0);
                res["unobserved_task_exceptions"] = unobserved;
                print_line(String("GODOTCSX_FAULT_INJECTION_RESULT=") + JSON::stringify(res));
                const bool ok = boundary_faults == 4 && native_call_errors == 1 && native_set_errors == 1 &&
                        fault_set_rejected && fault_callable_triggered &&
                        fault_healthy_post_frames >= 5 && fault_healthy_x_at_fault >= 40.0f &&
                        created == 2 && freed == 2 && active_instances == 0 && active_gch == 0 &&
                        static_probe_ref_active == 0 && unobserved == 0;
                print_line(ok ? "GODOTCSX_CHECK_FAULT_INJECTION=PASS" : "GODOTCSX_CHECK_FAULT_INJECTION=FAIL");
                fault_injection_enabled = false;
                set_process(false);
                return;
            }
        }
    }
    memory_sample_frame++;
    if (memory_sample_frame % 30 == 0) {
        print_line(String("GODOTCSX_MEMORY_SAMPLE=") + itos(current_heap_bytes));
    }
#ifdef GODOTCSX_MINIGAME_HOST
    godotcsx_minigame_pump();
#else
    mono_background_exec();
    mono_wasm_execute_timer();
#endif
    if (exception_benchmark_enabled) {
        exception_benchmark_enabled = false;
        managed_eh_benchmark();
    }
    const uint64_t started = OS::get_singleton()->get_ticks_usec();
    const double delta = get_process_delta_time();
    for (Node2D *player : players) {
        managed_process_player(player, delta);
    }
    if (benchmark_enabled) {
        benchmark_frame++;
        if (benchmark_frame > 60 && benchmark_frame <= 240) {
            Dictionary sample;
            sample["frame"] = benchmark_frame - 60;
            sample["process_usec"] = (double)(OS::get_singleton()->get_ticks_usec() - started);
            sample["frame_delta_ms"] = delta * 1000.0;
            sample["wasm_heap_bytes"] = (double)current_heap_bytes;
            benchmark_samples.push_back(sample);
        }
        if (benchmark_frame == 240) {
            Dictionary result;
            result["node_count"] = players.size();
            result["warmup_frames"] = 60;
            result["measurement_frames"] = 180;
            result["peak_wasm_heap_bytes"] = (double)peak_heap_bytes;
            result["samples"] = benchmark_samples;
            print_line(String("GODOTCSX_BENCHMARK=") + JSON::stringify(result));
            benchmark_enabled = false;
            set_process(false);
        }
    }
}

void MonoWasmHost::on_script_benchmark_frame_begin() {
    if (!script_benchmark_enabled) return;
    script_benchmark_frame_calls_before = GodotCSXScript::call_call_count;
    script_benchmark_frame_notifs_before = GodotCSXScript::notification_call_count;
    script_benchmark_frame_alloc_before = managed_get_allocated_bytes ? managed_get_allocated_bytes() : -1;
    script_benchmark_frame_start_usec = OS::get_singleton()->get_ticks_usec();
}

void MonoWasmHost::on_script_benchmark_frame_end(double p_delta) {
    if (!script_benchmark_enabled) return;
    const uint64_t elapsed_usec = OS::get_singleton()->get_ticks_usec() - script_benchmark_frame_start_usec;
    const int64_t alloc_after = managed_get_allocated_bytes ? managed_get_allocated_bytes() : -1;
    const int64_t frame_alloc_bytes = (alloc_after >= 0 && script_benchmark_frame_alloc_before >= 0)
            ? (alloc_after - script_benchmark_frame_alloc_before)
            : -1;
    const int frame_calls = GodotCSXScript::call_call_count - script_benchmark_frame_calls_before;
    const int frame_notifs = GodotCSXScript::notification_call_count - script_benchmark_frame_notifs_before;
    if (frame_calls != 1000 || frame_notifs < 1000) {
        script_benchmark_enabled = false;
        if (script_benchmark_start_sentinel) script_benchmark_start_sentinel->set_process(false);
        if (script_benchmark_end_sentinel) script_benchmark_end_sentinel->set_process(false);
        print_line(String("GODOTCSX_SCRIPT_BENCHMARK=FAIL_FRAME_DISPATCH calls=") + itos(frame_calls) + " notifs=" + itos(frame_notifs));
        return;
    }

    const uint64_t current_heap_bytes = emscripten_get_heap_size();
    peak_heap_bytes = MAX(peak_heap_bytes, current_heap_bytes);
    script_benchmark_frame++;

    // Keep sampled frame loop completely free of Dictionary/JSON formatting overhead: store raw scalars only.
    if (script_benchmark_frame > 60 && script_benchmark_frame <= 240) {
        const double tree_ms = double(elapsed_usec) / 1000.0;
        const double delta_ms = p_delta * 1000.0;
        script_benchmark_tree_ms.push_back(tree_ms);
        script_benchmark_delta_ms.push_back(delta_ms);
        script_benchmark_alloc_bytes.push_back(double(frame_alloc_bytes));
        script_benchmark_raw_alloc_bytes.push_back(frame_alloc_bytes);
        script_benchmark_raw_tree_usec.push_back(double(elapsed_usec));
        script_benchmark_raw_delta_ms.push_back(delta_ms);
        script_benchmark_raw_heap_bytes.push_back(double(current_heap_bytes));
        script_benchmark_raw_frame_calls.push_back(frame_calls);
        script_benchmark_raw_frame_notifs.push_back(frame_notifs);
    }

    if (script_benchmark_frame == 240) {
        script_benchmark_enabled = false;
        if (script_benchmark_start_sentinel) script_benchmark_start_sentinel->set_process(false);
        if (script_benchmark_end_sentinel) script_benchmark_end_sentinel->set_process(false);

        const int total_calls = GodotCSXScript::call_call_count - script_benchmark_calls_start;
        const int total_notifs = GodotCSXScript::notification_call_count - script_benchmark_notifs_start;
        const int frees_before = GodotCSXScript::free_call_count;
        if (script_benchmark_container) {
            remove_child(script_benchmark_container);
            memdelete(script_benchmark_container);
            script_benchmark_container = nullptr;
        }
        const int total_frees = GodotCSXScript::free_call_count - frees_before;
        const int active_instances_after = managed_fault_control ? managed_fault_control(12) : -1;
        const int active_gchandles_after = managed_fault_control ? managed_fault_control(13) : -1;
        if (total_calls < 240000 || total_notifs < 240000 || total_frees != 1000 ||
                active_instances_after != 0 || active_gchandles_after != 0) {
            print_line(String("GODOTCSX_SCRIPT_BENCHMARK=FAIL_TOTALS calls=") + itos(total_calls) +
                    " notifs=" + itos(total_notifs) + " frees=" + itos(total_frees) +
                    " active=" + itos(active_instances_after) + " gch=" + itos(active_gchandles_after));
            return;
        }

        // Build per-frame Dictionary samples and summaries strictly AFTER all 180 sampled frames complete.
        script_benchmark_samples.clear();
        int64_t total_alloc_bytes = 0;
        int non_zero_alloc_frames = 0;
        int negative_alloc_frames = 0;
        Vector<double> alloc_mb_series;
        for (int i = 0; i < script_benchmark_raw_alloc_bytes.size(); i++) {
            const int64_t ab = script_benchmark_raw_alloc_bytes[i];
            const double amb = double(ab) / 1048576.0;
            if (ab < 0) negative_alloc_frames++;
            else total_alloc_bytes += ab;
            if (ab > 0) non_zero_alloc_frames++;
            alloc_mb_series.push_back(amb);

            Dictionary sample;
            sample["frame"] = i + 1;
            sample["script_tree_usec"] = script_benchmark_raw_tree_usec[i];
            sample["script_tree_ms"] = script_benchmark_tree_ms[i];
            sample["frame_delta_ms"] = script_benchmark_raw_delta_ms[i];
            sample["wasm_heap_bytes"] = script_benchmark_raw_heap_bytes[i];
            sample["frame_script_calls"] = script_benchmark_raw_frame_calls[i];
            sample["frame_script_notifications"] = script_benchmark_raw_frame_notifs[i];
            sample["managed_allocated_bytes"] = (double)ab;
            sample["managed_allocated_mb"] = amb;
            script_benchmark_samples.push_back(sample);
        }

        Dictionary alloc_bytes_summary = summarize_benchmark_series(script_benchmark_alloc_bytes);
        alloc_bytes_summary["total"] = (double)total_alloc_bytes;
        alloc_bytes_summary["non_zero_frames"] = non_zero_alloc_frames;
        alloc_bytes_summary["negative_frames"] = negative_alloc_frames;

        Dictionary alloc_mb_summary = summarize_benchmark_series(alloc_mb_series);
        alloc_mb_summary["total"] = double(total_alloc_bytes) / 1048576.0;
        alloc_mb_summary["non_zero_frames"] = non_zero_alloc_frames;
        alloc_mb_summary["negative_frames"] = negative_alloc_frames;

        Dictionary summary;
        summary["script_tree_ms"] = summarize_benchmark_series(script_benchmark_tree_ms);
        summary["frame_delta_ms"] = summarize_benchmark_series(script_benchmark_delta_ms);
        summary["managed_allocated_bytes"] = alloc_bytes_summary;
        summary["managed_allocated_mb"] = alloc_mb_summary;

        Dictionary result;
        result["node_count"] = 1000;
        result["warmup_frames"] = 60;
        result["measurement_frames"] = 180;
        result["total_script_calls"] = total_calls;
        result["total_script_notifications"] = total_notifs;
        result["total_script_frees"] = total_frees;
        result["active_script_instances_after"] = active_instances_after;
        result["active_gchandles_after"] = active_gchandles_after;
        result["peak_wasm_heap_bytes"] = (double)peak_heap_bytes;
        result["peak_wasm_heap_mb"] = double(peak_heap_bytes) / 1048576.0;
        result["summary"] = summary;
        result["samples"] = script_benchmark_samples;
        print_line(String("GODOTCSX_SCRIPT_BENCHMARK=") + JSON::stringify(result));
        print_line("GODOTCSX_CHECK_SCRIPT_BENCHMARK=PASS");
        set_process(false);
    }
}

void MonoWasmHost::on_first_frame() {
    print_line("GODOTCSX_FIRST_FRAME=PASS");
}

void MonoWasmHost::on_timer_timeout() {
    if (managed_timer_timeout) managed_timer_timeout();
}

Dictionary MonoWasmHost::build_soak_snapshot_dict() {
    int64_t snap[24] = {};
    if (managed_soak_snapshot) {
        managed_soak_snapshot(snap, 24);
    }
    const uint64_t wasm_heap = emscripten_get_heap_size();
    peak_heap_bytes = MAX(peak_heap_bytes, wasm_heap);
    uintptr_t *sbrk_ptr = emscripten_get_sbrk_ptr();
    const uint64_t wasm_sbrk = sbrk_ptr ? static_cast<uint64_t>(*sbrk_ptr) : 0ULL;
    const int obj_count = ObjectDB::get_object_count();
    const int res_cache_count = ResourceCache::get_cached_resource_count();
    const int node_count = get_tree() ? get_tree()->get_node_count() : 0;
    const int native_creates = GodotCSXScript::create_call_count;
    const int native_frees = GodotCSXScript::free_call_count;

    Dictionary d;
    d["wasm_heap_bytes"] = (double)wasm_heap;
    d["wasm_heap_mb"] = double(wasm_heap) / 1048576.0;
    d["wasm_sbrk_bytes"] = (double)wasm_sbrk;
    d["wasm_sbrk_mb"] = double(wasm_sbrk) / 1048576.0;
    d["managed_allocated_bytes"] = (double)snap[0];
    d["managed_allocated_mb"] = double(snap[0]) / 1048576.0;
    d["managed_heap_bytes"] = (double)snap[1];
    d["managed_heap_mb"] = double(snap[1]) / 1048576.0;
    d["gc_gen0"] = (int64_t)snap[2];
    d["gc_gen1"] = (int64_t)snap[3];
    d["gc_gen2"] = (int64_t)snap[4];
    d["godot_object_count"] = obj_count;
    d["godot_resource_cache_count"] = res_cache_count;
    d["godot_node_count"] = node_count;
    d["native_script_creates"] = native_creates;
    d["native_script_frees"] = native_frees;
    d["native_live_scripts"] = native_creates - native_frees;
    d["active_script_instances"] = (int64_t)snap[5];
    d["active_gchandles"] = (int64_t)snap[6];
    d["pending_gates"] = (int64_t)snap[7];
    d["pending_gate_waiters"] = (int64_t)snap[8];
    d["pending_frame_waiters"] = (int64_t)snap[9];
    d["active_cts_registrations"] = (int64_t)snap[10];
    d["pending_tracked_tasks"] = (int64_t)snap[11];
    d["pending_callbacks"] = (int64_t)snap[12];
    d["pending_cancellations"] = (int64_t)snap[13];
    d["active_signal_connections"] = (int64_t)snap[14];
    d["unobserved_task_exceptions"] = (int64_t)snap[15];
    d["stale_signal_hits"] = (int64_t)snap[16];
    d["duplicate_signal_hits"] = (int64_t)snap[17];
    d["stale_token_accepts"] = (int64_t)snap[18];
    d["off_pump_resumes"] = (int64_t)snap[19];
    d["during_free_resumes"] = (int64_t)snap[20];
    d["current_gen_signal_hits"] = (int64_t)snap[21];
    return d;
}

Dictionary MonoWasmHost::build_soak_async_dict() {
    int64_t raw[36] = {};
    if (managed_soak_async_snapshot) {
        managed_soak_async_snapshot(raw, 36);
    }
    static const char *scenario_names[4] = {
        "normal_complete",
        "active_cancel",
        "queue_free_while_waiting",
        "release_stale_after_new_ready"
    };
    auto script_name = [](int64_t code) -> const char * {
        if (code == 1) return "MyCSharpNode";
        if (code == 2) return "HudPanelNode";
        return "UnknownScript";
    };
    auto outcome_name = [](int64_t code) -> const char * {
        if (code == 1) return "completed";
        if (code == 2) return "canceled";
        if (code == 3) return "stale_rejected";
        if (code == 4) return "faulted";
        return "pending";
    };
    Array participants;
    const int count = (raw[5] >= 0 && raw[5] <= 2) ? (int)raw[5] : 0;
    for (int i = 0; i < count; i++) {
        const int base = 6 + i * 15;
        Dictionary p;
        p["script"] = script_name(raw[base + 0]);
        p["instance_id"] = raw[base + 1];
        p["generation"] = raw[base + 2];
        p["scene_generation"] = raw[base + 3];
        p["gate_id"] = raw[base + 4];
        p["suspended"] = (raw[base + 5] != 0);
        p["suspend_frame"] = raw[base + 6];
        p["resume_frame"] = raw[base + 7];
        p["resume_thread_id"] = raw[base + 8];
        p["resumed_on_main_loop"] = (raw[base + 9] != 0);
        p["resumed_during_free"] = (raw[base + 10] != 0);
        p["outcome"] = outcome_name(raw[base + 11]);
        p["cleanup_count"] = raw[base + 12];
        p["value"] = raw[base + 13];
        p["stale_token_rejected"] = (raw[base + 14] != 0);
        participants.push_back(p);
    }
    Dictionary aw;
    aw["gate_id"] = raw[0];
    aw["suspended_waiter_count"] = raw[1];
    aw["distinct_gate_count"] = raw[2];
    aw["driver_thread_id"] = raw[3];
    aw["scenario"] = (raw[4] >= 0 && raw[4] < 4) ? scenario_names[raw[4]] : "unknown";
    aw["participants"] = participants;
    return aw;
}

void MonoWasmHost::fail_scene_soak(const String &p_reason) {
    print_line(String("GODOTCSX_CHECK_SCENE_SOAK=FAIL reason=") + p_reason +
            " round=" + itos(soak_formal_round) +
            " phase=" + itos((int)soak_phase) +
            " frame=" + itos(main_loop_frame));
    scene_soak_enabled = false;
    soak_phase = SOAK_DONE;
    set_process(false);
}

void MonoWasmHost::step_scene_soak(double p_delta_ms) {
    if (!scene_soak_enabled || !soak_scene_slot || !managed_soak_control || !managed_soak_snapshot) return;
    const uint64_t now_usec = OS::get_singleton()->get_ticks_usec();
    const double elapsed_sec = soak_formal_start_usec > 0
            ? double(now_usec - soak_formal_start_usec) / 1000000.0
            : 0.0;

    // Emit periodic heartbeat every 5s across ALL formal phases so external collector verifies live frame progression.
    if (!soak_in_warmup && soak_formal_start_usec > 0 && now_usec - soak_last_heartbeat_usec >= 5000000ULL) {
        soak_last_heartbeat_usec = now_usec;
        Dictionary hb;
        hb["host_boot_id"] = soak_host_boot_id;
        hb["elapsed_sec"] = elapsed_sec;
        hb["main_loop_frame"] = main_loop_frame;
        hb["completed_rounds"] = soak_formal_round;
        hb["wasm_heap_bytes"] = (double)emscripten_get_heap_size();
        print_line(String("GODOTCSX_SOAK_HEARTBEAT=") + JSON::stringify(hb));
    }

    auto is_tail_frame = [&]() -> bool {
        return !soak_in_warmup && (soak_formal_round >= soak_target_rounds) &&
                (soak_phase == SOAK_PACING_WAIT || soak_phase == SOAK_POST_TOUCH_WAIT ||
                 soak_phase == SOAK_FINAL_UNLOAD || soak_phase == SOAK_FINAL_RECLAIM);
    };

    auto record_frame_class = [&](int p_kind, double p_op_ms = -1.0) {
        // 0 = normal, 1 = switch, 2 = reclaim.
        // Round attribution rule:
        // - During SOAK_PACING_WAIT before round N+1 starts (soak_formal_round < soak_target_rounds),
        //   frames belong to upcoming round (soak_formal_round + 1) so per-round stats & slowest_normal_round agree 100%.
        // - Once all target rounds have emitted (soak_formal_round >= soak_target_rounds), frames belong to "tail" (round = 0)
        //   and are emitted in GODOTCSX_SOAK_FINAL.tail_frames so sums and slowest frames reconcile 100% exactly!
        if (soak_in_warmup) return;
        const bool tail = is_tail_frame();
        const int attr_round = tail ? 0 : ((soak_phase == SOAK_PACING_WAIT) ? (soak_formal_round + 1) : soak_formal_round);
        if (p_kind == 0) {
            soak_total_normal_frames++;
            if (tail) {
                soak_tail_normal_frames++;
                if (p_delta_ms > soak_tail_normal_max_ms) soak_tail_normal_max_ms = p_delta_ms;
            } else {
                soak_round_normal_ms.push_back(p_delta_ms);
            }
            if (p_delta_ms > soak_slowest_normal_ms) {
                soak_slowest_normal_ms = p_delta_ms;
                soak_slowest_normal_round = attr_round;
            }
        } else if (p_kind == 1) {
            soak_total_switch_frames++;
            if (tail) {
                soak_tail_switch_frames++;
                if (p_delta_ms > soak_tail_switch_max_ms) soak_tail_switch_max_ms = p_delta_ms;
                if (p_op_ms >= 0.0 && p_op_ms > soak_tail_switch_op_max_ms) soak_tail_switch_op_max_ms = p_op_ms;
            } else {
                soak_round_switch_frames++;
                if (p_delta_ms > soak_round_switch_max_ms) soak_round_switch_max_ms = p_delta_ms;
                if (p_op_ms >= 0.0) {
                    soak_round_switch_op_total_ms += p_op_ms;
                    if (p_op_ms > soak_round_switch_op_max_ms) soak_round_switch_op_max_ms = p_op_ms;
                }
            }
            if (p_delta_ms > soak_slowest_switch_ms) {
                soak_slowest_switch_ms = p_delta_ms;
                soak_slowest_switch_round = attr_round;
            }
            if (p_op_ms >= 0.0 && p_op_ms > soak_slowest_switch_op_ms) {
                soak_slowest_switch_op_ms = p_op_ms;
                soak_slowest_switch_op_round = attr_round;
            }
        } else if (p_kind == 2) {
            soak_total_reclaim_frames++;
            if (tail) {
                soak_tail_reclaim_frames++;
                if (p_delta_ms > soak_tail_reclaim_max_ms) soak_tail_reclaim_max_ms = p_delta_ms;
                if (p_op_ms >= 0.0 && p_op_ms > soak_tail_reclaim_op_max_ms) soak_tail_reclaim_op_max_ms = p_op_ms;
            } else {
                soak_round_reclaim_frames++;
                if (p_delta_ms > soak_round_reclaim_max_ms) soak_round_reclaim_max_ms = p_delta_ms;
                if (p_op_ms >= 0.0) {
                    soak_round_reclaim_op_total_ms += p_op_ms;
                    if (p_op_ms > soak_round_reclaim_op_max_ms) soak_round_reclaim_op_max_ms = p_op_ms;
                }
            }
            if (p_delta_ms > soak_slowest_reclaim_ms) {
                soak_slowest_reclaim_ms = p_delta_ms;
                soak_slowest_reclaim_round = attr_round;
            }
            if (p_op_ms >= 0.0 && p_op_ms > soak_slowest_reclaim_op_ms) {
                soak_slowest_reclaim_op_ms = p_op_ms;
                soak_slowest_reclaim_op_round = attr_round;
            }
        }
    };

    auto mount_scene = [&](const char *p_res_path, int &r_gen, uint64_t &r_obj_raw, int64_t &r_created_frame) -> bool {
        soak_generation++;
        managed_soak_control(1, soak_generation, 0);
        Ref<PackedScene> packed = ResourceLoader::load(p_res_path, "PackedScene");
        if (packed.is_null()) {
            fail_scene_soak(String("load_failed_") + p_res_path);
            return false;
        }
        Node *inst = packed->instantiate();
        if (!inst) {
            fail_scene_soak(String("instantiate_failed_") + p_res_path);
            return false;
        }
        soak_scene_slot->add_child(inst);
        soak_active_scene = inst;
        soak_active_obj_id = inst->get_instance_id();
        r_gen = soak_generation;
        r_obj_raw = static_cast<uint64_t>(soak_active_obj_id);
        r_created_frame = main_loop_frame;
        return true;
    };

    switch (soak_phase) {
        case SOAK_LOAD_INITIAL_A: {
            if (!mount_scene("res://editor_scene.tscn", soak_a_gen, soak_a_obj_raw, soak_a_created_frame)) return;
            soak_phase_frames = 0;
            soak_phase = SOAK_WAIT_INITIAL_A;
            return;
        }
        case SOAK_WAIT_INITIAL_A: {
            soak_phase_frames++;
            if (soak_phase_frames > 60) {
                fail_scene_soak("initial_a_settle_timeout");
                return;
            }
            const int live_scripts = GodotCSXScript::create_call_count - GodotCSXScript::free_call_count;
            if (managed_soak_control(9, 0, 0) == 1 && soak_phase_frames >= 2 && live_scripts == 3) {
                if (managed_soak_control(5, 1, 0) != 1) {
                    fail_scene_soak("initial_a_verify_failed");
                    return;
                }
                if (soak_warmup_done < soak_warmup_rounds) {
                    soak_phase = SOAK_A_ASYNC_START;
                } else {
                    soak_in_warmup = false;
                    soak_formal_start_usec = now_usec;
                    soak_last_heartbeat_usec = now_usec;
                    Dictionary baseline = build_soak_snapshot_dict();
                    baseline["host_boot_id"] = soak_host_boot_id;
                    baseline["main_loop_frame"] = main_loop_frame;
                    baseline["warmup_rounds_completed"] = soak_warmup_done;
                    baseline["scene_a_generation"] = soak_a_gen;
                    baseline["scene_a_object_id"] = (double)soak_a_obj_raw;
                    soak_prev_alloc_bytes = static_cast<int64_t>(double(baseline["managed_allocated_bytes"]));
                    print_line(String("GODOTCSX_SOAK_BASELINE=") + JSON::stringify(baseline));
                    soak_phase = SOAK_PACING_WAIT;
                }
            }
            return;
        }
        case SOAK_PACING_WAIT: {
            record_frame_class(0);
            if (soak_formal_round >= soak_target_rounds && elapsed_sec >= double(soak_min_seconds)) {
                if (soak_post_touch_enabled && !soak_post_touch_verified) {
                    soak_post_touch_prompted = true;
                    soak_post_touch_start_usec = now_usec;
                    print_line(String("GODOTCSX_SOAK_READY_FOR_POST_TOUCH=PASS host_boot_id=") + soak_host_boot_id +
                            " generation=" + itos(soak_a_gen) + " round=" + itos(soak_formal_round));
                    soak_phase = SOAK_POST_TOUCH_WAIT;
                    return;
                }
                soak_phase = SOAK_FINAL_UNLOAD;
                return;
            }
            const double slot_sec = soak_min_seconds > 0
                    ? (double(soak_formal_round) * double(soak_min_seconds) / double(MAX(1, soak_target_rounds)))
                    : 0.0;
            if (soak_formal_round < soak_target_rounds && (soak_min_seconds <= 0 || elapsed_sec >= slot_sec)) {
                soak_formal_round++;
                soak_round_switch_frames = 0;
                soak_round_switch_max_ms = 0.0;
                soak_round_switch_op_max_ms = 0.0;
                soak_round_switch_op_total_ms = 0.0;
                soak_round_reclaim_frames = 0;
                soak_round_reclaim_max_ms = 0.0;
                soak_round_reclaim_op_max_ms = 0.0;
                soak_round_reclaim_op_total_ms = 0.0;
                soak_phase = SOAK_A_ASYNC_START;
            }
            return;
        }
        case SOAK_A_ASYNC_START: {
            record_frame_class(0);
            const int round_id = soak_in_warmup ? (soak_warmup_done + 1) : soak_formal_round;
            soak_current_scenario = (round_id - 1) % 4;
            if (managed_soak_control(2, soak_current_scenario, round_id) != 1) {
                fail_scene_soak("start_async_scenario_failed");
                return;
            }
            soak_phase_frames = 0;
            soak_phase = SOAK_A_ASYNC_WAIT;
            return;
        }
        case SOAK_A_ASYNC_WAIT: {
            record_frame_class(0);
            soak_phase_frames++;
            const int st = managed_soak_control(4, 0, 0);
            if (st == -1) {
                fail_scene_soak("async_scenario_error");
                return;
            }
            if (soak_current_scenario == 0 || soak_current_scenario == 1) {
                if (st == 1) {
                    soak_phase = SOAK_UNLOAD_A;
                    return;
                }
                if (soak_phase_frames > 60) {
                    fail_scene_soak("async_scenario_timeout");
                    return;
                }
            } else {
                // Scenarios 2 (queue_free_while_waiting) & 3 (release_stale_after_new_ready) must remain suspended across frames!
                if (st == 1) {
                    fail_scene_soak("async_scenario_completed_before_switch");
                    return;
                }
                if (soak_phase_frames >= 2) {
                    soak_phase = SOAK_UNLOAD_A;
                    return;
                }
            }
            return;
        }
        case SOAK_UNLOAD_A: {
            const uint64_t op_t0 = OS::get_singleton()->get_ticks_usec();
            // On scenario 2, leave signal connected so OnDisposing() path is exercised too; otherwise disconnect explicitly.
            managed_soak_control(6, soak_current_scenario == 2 ? 0 : 1, 0);
            soak_prev_a_obj_id = soak_active_obj_id;
            soak_a_queue_free_frame = main_loop_frame;
            if (soak_active_scene) {
                soak_active_scene->queue_free();
                soak_active_scene = nullptr;
            }
            soak_active_obj_id = ObjectID();
            soak_reclaim_frames = 0;
            const double op_ms = double(OS::get_singleton()->get_ticks_usec() - op_t0) / 1000.0;
            record_frame_class(1, op_ms);
            soak_phase = SOAK_RECLAIM_A;
            return;
        }
        case SOAK_RECLAIM_A: {
            const uint64_t op_t0 = OS::get_singleton()->get_ticks_usec();
            soak_reclaim_frames++;
            int64_t snap[24] = {};
            managed_soak_snapshot(snap, 24);
            const bool obj_gone = ObjectDB::get_instance(soak_prev_a_obj_id) == nullptr;
            const bool scripts_gone = (GodotCSXScript::create_call_count == GodotCSXScript::free_call_count) &&
                    snap[5] == 0 && snap[6] == 0 && snap[14] == 0;
            const bool scenario2_ok = (soak_current_scenario != 2) || (managed_soak_control(4, 0, 0) == 1);
            const double op_ms = double(OS::get_singleton()->get_ticks_usec() - op_t0) / 1000.0;
            record_frame_class(2, op_ms);
            if (obj_gone && scripts_gone && scenario2_ok) {
                soak_round_reclaim_a = soak_reclaim_frames;
                soak_a_freed_frame = main_loop_frame;
                soak_phase = SOAK_LOAD_B;
                return;
            }
            if (soak_reclaim_frames > 60) {
                fail_scene_soak(String("reclaim_a_timeout obj_gone=") + (obj_gone ? "1" : "0") +
                        " live=" + itos(GodotCSXScript::create_call_count - GodotCSXScript::free_call_count) +
                        " active=" + itos(snap[5]) + " gch=" + itos(snap[6]) + " sigs=" + itos(snap[14]));
                return;
            }
            return;
        }
        case SOAK_LOAD_B: {
            const uint64_t op_t0 = OS::get_singleton()->get_ticks_usec();
            if (!mount_scene("res://scenes/soak_arena.tscn", soak_b_gen, soak_b_obj_raw, soak_b_created_frame)) return;
            if (soak_current_scenario == 3) {
                const int round_id = soak_in_warmup ? (soak_warmup_done + 1) : soak_formal_round;
                managed_soak_control(3, round_id, 0);
            }
            const double op_ms = double(OS::get_singleton()->get_ticks_usec() - op_t0) / 1000.0;
            record_frame_class(1, op_ms);
            soak_phase_frames = 0;
            soak_phase = SOAK_RUN_B;
            return;
        }
        case SOAK_RUN_B: {
            record_frame_class(0);
            soak_phase_frames++;
            if (soak_phase_frames > 60) {
                fail_scene_soak("run_b_timeout");
                return;
            }
            const bool scenario3_ok = (soak_current_scenario != 3) || (managed_soak_control(4, 0, 0) == 1);
            if (soak_current_scenario == 3 && managed_soak_control(4, 0, 0) == -1) {
                fail_scene_soak("scenario3_stale_release_failed");
                return;
            }
            if (soak_phase_frames >= 2 && scenario3_ok) {
                if (managed_soak_control(5, 2, 0) != 1) {
                    fail_scene_soak("verify_b_failed");
                    return;
                }
                soak_phase = SOAK_UNLOAD_B;
            }
            return;
        }
        case SOAK_UNLOAD_B: {
            const uint64_t op_t0 = OS::get_singleton()->get_ticks_usec();
            managed_soak_control(6, 1, 0);
            soak_prev_b_obj_id = soak_active_obj_id;
            soak_b_queue_free_frame = main_loop_frame;
            if (soak_active_scene) {
                soak_active_scene->queue_free();
                soak_active_scene = nullptr;
            }
            soak_active_obj_id = ObjectID();
            soak_reclaim_frames = 0;
            const double op_ms = double(OS::get_singleton()->get_ticks_usec() - op_t0) / 1000.0;
            record_frame_class(1, op_ms);
            soak_phase = SOAK_RECLAIM_B;
            return;
        }
        case SOAK_RECLAIM_B: {
            const uint64_t op_t0 = OS::get_singleton()->get_ticks_usec();
            soak_reclaim_frames++;
            int64_t snap[24] = {};
            managed_soak_snapshot(snap, 24);
            const bool obj_gone = ObjectDB::get_instance(soak_prev_b_obj_id) == nullptr;
            const bool all_clear = (GodotCSXScript::create_call_count == GodotCSXScript::free_call_count) &&
                    snap[5] == 0 && snap[6] == 0 && snap[7] == 0 && snap[8] == 0 &&
                    snap[9] == 0 && snap[10] == 0 && snap[11] == 0 && snap[12] == 0 &&
                    snap[13] == 0 && snap[14] == 0 && snap[15] == 0;
            const double op_ms = double(OS::get_singleton()->get_ticks_usec() - op_t0) / 1000.0;
            record_frame_class(2, op_ms);
            if (obj_gone && all_clear) {
                soak_round_reclaim_b = soak_reclaim_frames;
                soak_b_freed_frame = main_loop_frame;
                soak_phase = SOAK_LOAD_NEW_A;
                return;
            }
            if (soak_reclaim_frames > 60) {
                fail_scene_soak(String("reclaim_b_timeout obj_gone=") + (obj_gone ? "1" : "0") +
                        " live=" + itos(GodotCSXScript::create_call_count - GodotCSXScript::free_call_count) +
                        " gates=" + itos(snap[7]) + " waiters=" + itos(snap[8]) + " tasks=" + itos(snap[11]));
                return;
            }
            return;
        }
        case SOAK_LOAD_NEW_A: {
            const uint64_t op_t0 = OS::get_singleton()->get_ticks_usec();
            if (!mount_scene("res://editor_scene.tscn", soak_new_a_gen, soak_new_a_obj_raw, soak_new_a_created_frame)) return;
            const double op_ms = double(OS::get_singleton()->get_ticks_usec() - op_t0) / 1000.0;
            record_frame_class(1, op_ms);
            soak_phase_frames = 0;
            soak_phase = SOAK_SETTLE_NEW_A;
            return;
        }
        case SOAK_SETTLE_NEW_A: {
            record_frame_class(0);
            soak_phase_frames++;
            if (soak_phase_frames > 60) {
                fail_scene_soak("settle_new_a_timeout");
                return;
            }
            const int live_scripts = GodotCSXScript::create_call_count - GodotCSXScript::free_call_count;
            if (managed_soak_control(9, 0, 0) == 1 && soak_phase_frames >= 2 && live_scripts == 3) {
                if (managed_soak_control(5, 1, 0) != 1) {
                    fail_scene_soak("verify_new_a_failed");
                    return;
                }
                Dictionary snap = build_soak_snapshot_dict();
                const bool clean = int64_t(snap["native_live_scripts"]) == 3 &&
                        int64_t(snap["active_script_instances"]) == 3 &&
                        int64_t(snap["active_gchandles"]) == 3 &&
                        int64_t(snap["pending_gates"]) == 0 &&
                        int64_t(snap["pending_gate_waiters"]) == 0 &&
                        int64_t(snap["pending_frame_waiters"]) == 0 &&
                        int64_t(snap["active_cts_registrations"]) == 0 &&
                        int64_t(snap["pending_tracked_tasks"]) == 0 &&
                        int64_t(snap["pending_callbacks"]) == 0 &&
                        int64_t(snap["pending_cancellations"]) == 0 &&
                        int64_t(snap["active_signal_connections"]) == 1 &&
                        int64_t(snap["unobserved_task_exceptions"]) == 0 &&
                        int64_t(snap["stale_signal_hits"]) == 0 &&
                        int64_t(snap["duplicate_signal_hits"]) == 0 &&
                        int64_t(snap["stale_token_accepts"]) == 0 &&
                        int64_t(snap["off_pump_resumes"]) == 0 &&
                        int64_t(snap["during_free_resumes"]) == 0 &&
                        ObjectDB::get_instance(soak_prev_a_obj_id) == nullptr &&
                        ObjectDB::get_instance(soak_prev_b_obj_id) == nullptr;
                if (!clean) {
                    fail_scene_soak(String("round_reconcile_failed snap=") + JSON::stringify(snap));
                    return;
                }

                const int prev_a_gen = soak_a_gen;
                const uint64_t prev_a_obj_raw = soak_a_obj_raw;
                const int64_t prev_a_created = soak_a_created_frame;
                soak_a_gen = soak_new_a_gen;
                soak_a_obj_raw = soak_new_a_obj_raw;
                soak_a_created_frame = soak_new_a_created_frame;

                if (soak_in_warmup) {
                    soak_warmup_done++;
                    if (soak_warmup_done < soak_warmup_rounds) {
                        soak_phase = SOAK_A_ASYNC_START;
                    } else {
                        soak_in_warmup = false;
                        soak_formal_start_usec = now_usec;
                        soak_last_heartbeat_usec = now_usec;
                        soak_round_normal_ms.clear();
                        Dictionary baseline = snap;
                        baseline["host_boot_id"] = soak_host_boot_id;
                        baseline["main_loop_frame"] = main_loop_frame;
                        baseline["warmup_rounds_completed"] = soak_warmup_done;
                        baseline["scene_a_generation"] = soak_a_gen;
                        baseline["scene_a_object_id"] = (double)soak_a_obj_raw;
                        soak_prev_alloc_bytes = static_cast<int64_t>(double(baseline["managed_allocated_bytes"]));
                        print_line(String("GODOTCSX_SOAK_BASELINE=") + JSON::stringify(baseline));
                        soak_phase = SOAK_PACING_WAIT;
                    }
                    return;
                }

                const int64_t cur_alloc_bytes = static_cast<int64_t>(double(snap["managed_allocated_bytes"]));
                const int64_t alloc_delta_bytes = cur_alloc_bytes - soak_prev_alloc_bytes;
                soak_prev_alloc_bytes = cur_alloc_bytes;

                static const char *scenario_names[4] = {
                    "normal_complete",
                    "active_cancel",
                    "queue_free_while_waiting",
                    "release_stale_after_new_ready"
                };

                Dictionary normal_summary = summarize_benchmark_series(soak_round_normal_ms);
                const int normal_count = soak_round_normal_ms.size();
                soak_round_normal_ms.clear();

                Dictionary rec;
                rec["host_boot_id"] = soak_host_boot_id;
                rec["round"] = soak_formal_round;
                rec["scenario"] = scenario_names[soak_current_scenario];
                rec["elapsed_sec"] = elapsed_sec;
                rec["main_loop_frame"] = main_loop_frame;
                rec["scene_a_prev"] = Dictionary();
                {
                    Dictionary sa;
                    sa["resource_path"] = "res://editor_scene.tscn";
                    sa["generation"] = prev_a_gen;
                    sa["object_id"] = (double)prev_a_obj_raw;
                    sa["created_frame"] = prev_a_created;
                    sa["queue_free_frame"] = soak_a_queue_free_frame;
                    sa["freed_frame"] = soak_a_freed_frame;
                    sa["reclaim_frames"] = soak_round_reclaim_a;
                    sa["alive_after_reclaim"] = (ObjectDB::get_instance(soak_prev_a_obj_id) != nullptr);
                    rec["scene_a_prev"] = sa;
                }
                {
                    Dictionary sb;
                    sb["resource_path"] = "res://scenes/soak_arena.tscn";
                    sb["generation"] = soak_b_gen;
                    sb["object_id"] = (double)soak_b_obj_raw;
                    sb["created_frame"] = soak_b_created_frame;
                    sb["queue_free_frame"] = soak_b_queue_free_frame;
                    sb["freed_frame"] = soak_b_freed_frame;
                    sb["reclaim_frames"] = soak_round_reclaim_b;
                    sb["alive_after_reclaim"] = (ObjectDB::get_instance(soak_prev_b_obj_id) != nullptr);
                    rec["scene_b"] = sb;
                }
                {
                    Dictionary sna;
                    sna["resource_path"] = "res://editor_scene.tscn";
                    sna["generation"] = soak_a_gen;
                    sna["object_id"] = (double)soak_a_obj_raw;
                    sna["created_frame"] = soak_a_created_frame;
                    rec["scene_a_new"] = sna;
                }
                rec["alloc_delta_bytes"] = (double)alloc_delta_bytes;
                rec["alloc_delta_mb"] = double(alloc_delta_bytes) / 1048576.0;
                rec["normal_frame_count"] = normal_count;
                rec["normal_frame_ms"] = normal_summary;
                rec["switch_frame_count"] = soak_round_switch_frames;
                rec["switch_frame_max_ms"] = soak_round_switch_max_ms;
                rec["switch_op_max_ms"] = soak_round_switch_op_max_ms;
                rec["switch_op_total_ms"] = soak_round_switch_op_total_ms;
                rec["reclaim_frame_count"] = soak_round_reclaim_frames;
                rec["reclaim_frame_max_ms"] = soak_round_reclaim_max_ms;
                rec["reclaim_op_max_ms"] = soak_round_reclaim_op_max_ms;
                rec["reclaim_op_total_ms"] = soak_round_reclaim_op_total_ms;
                rec["async_waiters"] = build_soak_async_dict();
                rec["metrics"] = snap;
                print_line(String("GODOTCSX_SOAK_ROUND=") + JSON::stringify(rec));

                soak_phase = SOAK_PACING_WAIT;
            }
            return;
        }
        case SOAK_POST_TOUCH_WAIT: {
            record_frame_class(0);
            if (managed_soak_control(8, 0, 0) >= 1) {
                soak_post_touch_verified = true;
                print_line(String("GODOTCSX_SOAK_POST_TOUCH=PASS host_boot_id=") + soak_host_boot_id +
                        " generation=" + itos(soak_a_gen) + " round=" + itos(soak_formal_round));
                soak_phase = SOAK_FINAL_UNLOAD;
                return;
            }
            if (now_usec - soak_post_touch_start_usec > 20000000ULL) {
                fail_scene_soak("post_touch_timeout");
                return;
            }
            return;
        }
        case SOAK_FINAL_UNLOAD: {
            const uint64_t op_t0 = OS::get_singleton()->get_ticks_usec();
            managed_soak_control(6, 1, 0);
            soak_final_a_obj_id = soak_active_obj_id;
            if (soak_active_scene) {
                soak_active_scene->queue_free();
                soak_active_scene = nullptr;
            }
            soak_active_obj_id = ObjectID();
            soak_reclaim_frames = 0;
            const double op_ms = double(OS::get_singleton()->get_ticks_usec() - op_t0) / 1000.0;
            record_frame_class(1, op_ms);
            soak_phase = SOAK_FINAL_RECLAIM;
            return;
        }
        case SOAK_FINAL_RECLAIM: {
            const uint64_t op_t0 = OS::get_singleton()->get_ticks_usec();
            soak_reclaim_frames++;
            Dictionary snap = build_soak_snapshot_dict();
            const bool obj_gone = ObjectDB::get_instance(soak_final_a_obj_id) == nullptr;
            const bool host_only = obj_gone &&
                    int64_t(snap["native_live_scripts"]) == 0 &&
                    int64_t(snap["active_script_instances"]) == 0 &&
                    int64_t(snap["active_gchandles"]) == 0 &&
                    int64_t(snap["pending_gates"]) == 0 &&
                    int64_t(snap["pending_gate_waiters"]) == 0 &&
                    int64_t(snap["pending_frame_waiters"]) == 0 &&
                    int64_t(snap["active_cts_registrations"]) == 0 &&
                    int64_t(snap["pending_tracked_tasks"]) == 0 &&
                    int64_t(snap["pending_callbacks"]) == 0 &&
                    int64_t(snap["pending_cancellations"]) == 0 &&
                    int64_t(snap["active_signal_connections"]) == 0 &&
                    int64_t(snap["unobserved_task_exceptions"]) == 0 &&
                    int64_t(snap["stale_signal_hits"]) == 0 &&
                    int64_t(snap["duplicate_signal_hits"]) == 0 &&
                    int64_t(snap["stale_token_accepts"]) == 0 &&
                    int64_t(snap["off_pump_resumes"]) == 0 &&
                    int64_t(snap["during_free_resumes"]) == 0;
            const double op_ms = double(OS::get_singleton()->get_ticks_usec() - op_t0) / 1000.0;
            record_frame_class(2, op_ms);
            if (host_only) {
                Dictionary tail_frames;
                tail_frames["phase"] = "tail";
                tail_frames["normal_frame_count"] = soak_tail_normal_frames;
                tail_frames["normal_frame_max_ms"] = soak_tail_normal_max_ms;
                tail_frames["switch_frame_count"] = soak_tail_switch_frames;
                tail_frames["switch_frame_max_ms"] = soak_tail_switch_max_ms;
                tail_frames["switch_op_max_ms"] = soak_tail_switch_op_max_ms;
                tail_frames["reclaim_frame_count"] = soak_tail_reclaim_frames;
                tail_frames["reclaim_frame_max_ms"] = soak_tail_reclaim_max_ms;
                tail_frames["reclaim_op_max_ms"] = soak_tail_reclaim_op_max_ms;

                snap["host_boot_id"] = soak_host_boot_id;
                snap["main_loop_frame"] = main_loop_frame;
                snap["final_reclaim_frames"] = soak_reclaim_frames;
                snap["final_scene_alive"] = false;
                snap["tail_frames"] = tail_frames;
                print_line(String("GODOTCSX_SOAK_FINAL=") + JSON::stringify(snap));

                // Official soak timing stops HERE (before any optional post-timing WeakReference GC diagnostic!).
                Dictionary summary;
                summary["host_boot_id"] = soak_host_boot_id;
                summary["completed_rounds"] = soak_formal_round;
                summary["target_rounds"] = soak_target_rounds;
                summary["min_seconds"] = soak_min_seconds;
                summary["elapsed_sec"] = elapsed_sec;
                summary["main_loop_frame"] = main_loop_frame;
                summary["total_normal_frames"] = soak_total_normal_frames;
                summary["total_switch_frames"] = soak_total_switch_frames;
                summary["total_reclaim_frames"] = soak_total_reclaim_frames;
                summary["slowest_normal_ms"] = soak_slowest_normal_ms;
                summary["slowest_normal_round"] = soak_slowest_normal_round;
                summary["slowest_normal_phase"] = soak_slowest_normal_round == 0 ? "tail" : "round";
                summary["slowest_switch_ms"] = soak_slowest_switch_ms;
                summary["slowest_switch_round"] = soak_slowest_switch_round;
                summary["slowest_switch_phase"] = soak_slowest_switch_round == 0 ? "tail" : "round";
                summary["slowest_reclaim_ms"] = soak_slowest_reclaim_ms;
                summary["slowest_reclaim_round"] = soak_slowest_reclaim_round;
                summary["slowest_reclaim_phase"] = soak_slowest_reclaim_round == 0 ? "tail" : "round";
                summary["slowest_switch_op_ms"] = soak_slowest_switch_op_ms;
                summary["slowest_switch_op_round"] = soak_slowest_switch_op_round;
                summary["slowest_switch_op_phase"] = soak_slowest_switch_op_round == 0 ? "tail" : "round";
                summary["slowest_reclaim_op_ms"] = soak_slowest_reclaim_op_ms;
                summary["slowest_reclaim_op_round"] = soak_slowest_reclaim_op_round;
                summary["slowest_reclaim_op_phase"] = soak_slowest_reclaim_op_round == 0 ? "tail" : "round";
                summary["peak_wasm_heap_bytes"] = (double)peak_heap_bytes;
                summary["peak_wasm_heap_mb"] = double(peak_heap_bytes) / 1048576.0;
                summary["post_touch_enabled"] = soak_post_touch_enabled;
                summary["post_touch_verified"] = soak_post_touch_verified;
                print_line(String("GODOTCSX_SCENE_SOAK_SUMMARY=") + JSON::stringify(summary));

                if (soak_post_gc_enabled) {
                    const double heap_before_bytes = double(snap["managed_heap_bytes"]);
                    const int alive_weak = managed_soak_control(7, 0, 0);
                    int64_t post_snap[24] = {};
                    managed_soak_snapshot(post_snap, 24);
                    Dictionary post_gc;
                    post_gc["host_boot_id"] = soak_host_boot_id;
                    post_gc["note"] = "Executed strictly AFTER official soak timing ended; zero forced GC ran during soak rounds.";
                    post_gc["weak_refs_tracked"] = (int64_t)post_snap[23];
                    post_gc["weak_refs_alive_after_gc"] = alive_weak;
                    post_gc["managed_heap_before_gc_bytes"] = heap_before_bytes;
                    post_gc["managed_heap_before_gc_mb"] = heap_before_bytes / 1048576.0;
                    post_gc["managed_heap_after_gc_bytes"] = (double)post_snap[1];
                    post_gc["managed_heap_after_gc_mb"] = double(post_snap[1]) / 1048576.0;
                    post_gc["godot_object_count"] = ObjectDB::get_object_count();
                    post_gc["godot_resource_cache_count"] = ResourceCache::get_cached_resource_count();
                    print_line(String("GODOTCSX_SOAK_POST_GC=") + JSON::stringify(post_gc));
                }

                print_line("GODOTCSX_CHECK_SCENE_SOAK=PASS");
                scene_soak_enabled = false;
                soak_phase = SOAK_DONE;
                set_process(false);
                return;
            }
            if (soak_reclaim_frames > 60) {
                fail_scene_soak(String("final_reclaim_timeout snap=") + JSON::stringify(snap));
                return;
            }
            return;
        }
        default:
            return;
    }
}
