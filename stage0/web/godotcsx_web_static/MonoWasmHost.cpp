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
#ifdef GODOTCSX_MINIGAME_HOST
void godotcsx_minigame_pump(void);
int32_t godotcsx_minigame_consume_touch_cancel(int32_t touch_id);
int32_t godotcsx_minigame_audio_command(int32_t action, int32_t source_code, int32_t trigger_seq);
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
    } else if (p_what == NOTIFICATION_WM_WINDOW_FOCUS_OUT) {
        print_line(String("GODOTCSX_GODOT_WINDOW_EVENT=focus_out what=") + itos(p_what));
    } else if (p_what == NOTIFICATION_WM_WINDOW_FOCUS_IN) {
        print_line(String("GODOTCSX_GODOT_WINDOW_EVENT=focus_in what=") + itos(p_what));
    }
}

void MonoWasmHost::input(const Ref<InputEvent> &p_event) {
    if (!booted || !managed_on_touch || p_event.is_null() || script_benchmark_enabled || benchmark_enabled) {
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
        managed_on_touch(effective_phase, touch->get_index(), cancel_reason, pos.x, pos.y, 0.0, 0.0);
        return;
    }
    const InputEventScreenDrag *drag = Object::cast_to<InputEventScreenDrag>(p_event.ptr());
    if (drag) {
        const Vector2 pos = drag->get_position();
        const Vector2 rel = drag->get_relative();
        print_line(String("GODOTCSX_GODOT_INPUT type=screen_drag phase=move index=") + itos(drag->get_index()) +
                " pos=" + rtos(pos.x) + "," + rtos(pos.y) +
                " rel=" + rtos(rel.x) + "," + rtos(rel.y));
        managed_on_touch(2, drag->get_index(), 0, pos.x, pos.y, rel.x, rel.y);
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
#ifdef ENABLE_AOT
    native_api.runtime_variant = 1;
#endif
    native_api.struct_size = sizeof(GodotCSXNativeApi);
    native_api.methods_offset = offsetof(GodotCSXNativeApi, methods);
    if (!classdb_get_method_bind || !native_api.object_method_bind_ptrcall || !native_api.object_method_bind_call ||
            !native_api.string_name_new_with_utf8_chars_and_len || !native_api.string_name_destroy ||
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

    CharString runtime_config_path = dir.path_join("GodotCSX.Stage0.Managed.runtimeconfig.json").utf8();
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
    for (int i = 0; i < logged_aot_modules; i++) {
        if (godotcsx_aot_registered_names[i]) {
            print_line(String("GODOTCSX_AOT_MODULE_REGISTERED=") + String(godotcsx_aot_registered_names[i]));
        }
    }
    print_line(String("GODOTCSX_AOT_REGISTERED_COUNT=") + itos(godotcsx_aot_registered_count) +
            " managed=" + (godotcsx_aot_managed_registered ? "1" : "0"));
    print_line(String("GODOTCSX_MEMORY_BASELINE=") + itos(emscripten_get_heap_size()));

    CharString assembly_name("GodotCSX.Stage0.Managed");
    char *argv[] = { assembly_name.ptrw(), nullptr };
    mono_wasm_set_main_args(1, argv);
    MonoAssembly *assembly = mono_wasm_assembly_load(assembly_name.get_data());
    if (!assembly) { print_line("GODOTCSX_MONO_BOOT=FAIL_ASSEMBLY"); return false; }
    MonoClass *exports = mono_class_from_name(mono_assembly_get_image(assembly), "", "Stage0Exports");
    MonoMethod *get_entry_points = exports ? mono_class_get_method_from_name(exports, "GetEntryPoints", 1) : nullptr;
    if (!get_entry_points) {
        print_line("GODOTCSX_MONO_BOOT=FAIL_ENTRY_FACTORY");
        return false;
    }
    void *entry_points[19] = {};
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
    for (int i = 0; i < 18; i++) {
        if (i == 13) continue;
        if (!entry_points[i]) {
            print_line("GODOTCSX_MONO_BOOT=FAIL_UNMANAGED_ENTRY");
            return false;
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

    const List<String> &arguments = OS::get_singleton()->get_cmdline_user_args();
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
    if (benchmark_exceptions && !managed_eh_benchmark) {
        print_line("GODOTCSX_EH_BENCHMARK=FAIL_NO_ENTRY");
        return false;
    }
    benchmark_enabled = benchmark_enabled && !first_frame_only && !script_benchmark_enabled && !fault_injection_enabled;
    script_benchmark_enabled = script_benchmark_enabled && !fault_injection_enabled;
    mono_wasm_setenv("GODOTCSX_STAGE0_BENCHMARK", benchmark_enabled ? "1" : "0");
    mono_wasm_setenv("GODOTCSX_STAGE1_SCRIPT_BENCHMARK", script_benchmark_enabled ? "1" : "0");
    mono_wasm_setenv("GODOTCSX_STAGE1_FAULT_INJECTION", fault_injection_enabled ? "1" : "0");
    peak_heap_bytes = emscripten_get_heap_size();
    print_line(String("GODOTCSX_MEMORY_BENCHMARK=") + itos(emscripten_get_heap_size()));
    managed_initialize(&native_api);
    if (!script_benchmark_enabled && !fault_injection_enabled) {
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
    const int player_count = benchmark_enabled ? 1000 : ((first_frame_only || script_benchmark_enabled || fault_injection_enabled) ? 0 : 1);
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

    if (!benchmark_enabled && !first_frame_only && !benchmark_exceptions && !script_benchmark_enabled && !fault_injection_enabled) {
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
        if (state->get_node_count() != 3 || script_descriptor_count != 4) {
            memdelete(scripted_player);
            print_line("GODOTCSX_CHECK_SCRIPT_SCENE=FAIL_COUNT");
            return false;
        }

        bool seen_script_ids[4] = { false, false, false, false };
        for (int c = 0; c < 3; c++) {
            auto &entry = checks[c];
            entry.script = entry.node->get_script();
            entry.instance = entry.node->get_script_instance();
            entry.desc = entry.script.is_valid() ? entry.script->get_descriptor() : nullptr;
            if (!entry.instance || entry.script.is_null() || !entry.desc ||
                    entry.desc->script_id < 0 || entry.desc->script_id >= 4 || seen_script_ids[entry.desc->script_id] ||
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
        set_process_input(true);
    }
    booted = true;
    main_invoked = true;
    set_process(true);

    if (!script_benchmark_enabled && !fault_injection_enabled) {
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
    if (!allocation_calibration_triggered && !fault_injection_enabled && main_loop_frame == 1 && managed_run_allocation_calibration) {
        allocation_calibration_triggered = true;
        managed_run_allocation_calibration();
    }
    if (managed_pump_main_loop) {
        managed_pump_main_loop(main_loop_frame);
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
