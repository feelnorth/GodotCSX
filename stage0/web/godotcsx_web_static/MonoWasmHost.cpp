#include "MonoWasmHost.h"

#include "core/extension/gdextension.h"
#include "core/io/dir_access.h"
#include "core/io/file_access.h"
#include "core/io/json.h"
#include "core/object/class_db.h"
#include "core/os/os.h"
#include "core/config/project_settings.h"
#include "servers/rendering/rendering_server.h"
#include "emscripten/heap.h"
#include "core/string/string_name.h"
#include "core/string/ustring.h"
#include "godotcsx_api_bindings.h"

#include <mono/metadata/assembly.h>
#include <mono/metadata/class.h>
#include <mono/metadata/image.h>
#include <mono/metadata/object.h>

#include <cstddef>
#include <cstdint>
#include <type_traits>
#include <cstring>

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
#endif
}

uint64_t MonoWasmHost::peak_heap_bytes = 0;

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
    void *entry_points[6] = {};
    void *table_pointer = entry_points;
    void *entry_arguments[] = { &table_pointer };
    MonoObject *entry_exception = nullptr;
    mono_runtime_invoke(get_entry_points, nullptr, entry_arguments, &entry_exception);
    if (entry_exception) {
        print_line("GODOTCSX_MONO_BOOT=FAIL_ENTRY_FACTORY_EXCEPTION");
        return false;
    }
    for (void *entry_point : entry_points) {
        if (!entry_point) {
            print_line("GODOTCSX_MONO_BOOT=FAIL_UNMANAGED_ENTRY");
            return false;
        }
    }
    managed_initialize = reinterpret_cast<InitializeCallback>(entry_points[0]);
    managed_create_player = reinterpret_cast<CreatePlayerCallback>(entry_points[1]);
    managed_process_player = reinterpret_cast<ProcessPlayerCallback>(entry_points[2]);
    managed_timer_timeout = reinterpret_cast<TimerTimeoutCallback>(entry_points[3]);
    managed_eh_benchmark = reinterpret_cast<TimerTimeoutCallback>(entry_points[5]);
    auto managed_hot_reload = reinterpret_cast<void (*)(void *, int32_t)>(entry_points[4]);

    const List<String> &arguments = OS::get_singleton()->get_cmdline_user_args();
    benchmark_enabled = arguments.find("--stage0-benchmark") != nullptr;
    const bool first_frame_only = arguments.find("--stage0-first-frame-only") != nullptr;
    const bool benchmark_exceptions = arguments.find("--stage0-eh-benchmark") != nullptr;
    if (benchmark_exceptions && !managed_eh_benchmark) {
        print_line("GODOTCSX_EH_BENCHMARK=FAIL_NO_ENTRY");
        return false;
    }
    benchmark_enabled = benchmark_enabled && !first_frame_only;
    mono_wasm_setenv("GODOTCSX_STAGE0_BENCHMARK", benchmark_enabled ? "1" : "0");
    peak_heap_bytes = emscripten_get_heap_size();
    print_line(String("GODOTCSX_MEMORY_BENCHMARK=") + itos(emscripten_get_heap_size()));
    managed_initialize(&native_api);
    PackedByteArray patch_bytes = FileAccess::get_file_as_bytes("res://hot-reload/patch.dll");
    if (patch_bytes.is_empty()) {
        print_line("GODOTCSX_HOT_RELOAD=FAIL_NO_ASSEMBLY");
        return false;
    }
    managed_hot_reload(patch_bytes.ptrw(), patch_bytes.size());
    exception_benchmark_enabled = benchmark_exceptions;
    booted = true;
    main_invoked = true;

    const int player_count = benchmark_enabled ? 1000 : (first_frame_only ? 0 : 1);
    for (int index = 0; index < player_count; index++) {
        Node2D *player = memnew(Node2D);
        player->set_name(String("Player") + itos(index));
        add_child(player);
        players.push_back(player);
        managed_create_player(player);
    }
    set_process(true);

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

    print_line("GODOTCSX_MONO_UNMANAGED_ENTRY=PASS");
    print_line("GODOTCSX_GODOT_HOST_BOOT=PASS");
    RenderingServer::get_singleton()->connect("frame_post_draw", callable_mp(this, &MonoWasmHost::on_first_frame), CONNECT_ONE_SHOT);
    return true;
}

void MonoWasmHost::pump() {
    const uint64_t current_heap_bytes = emscripten_get_heap_size();
    peak_heap_bytes = MAX(peak_heap_bytes, current_heap_bytes);
    if (!booted) return;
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

void MonoWasmHost::on_first_frame() {
    print_line("GODOTCSX_FIRST_FRAME=PASS");
}

void MonoWasmHost::on_timer_timeout() {
    if (managed_timer_timeout) managed_timer_timeout();
}
