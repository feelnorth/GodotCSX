#include "godotcsx_web_mono_host.h"
#include "godotcsx_web_bridge.h"
#include "godotcsx_web_hotupdate.h"
#include "godotcsx_web_metadata.h"

#include "core/io/compression.h"
#include "core/io/dir_access.h"
#include "core/io/file_access.h"
#include "core/io/json.h"
#include "core/os/os.h"
#include "core/string/print_string.h"

#include "emscripten/heap.h"

#include <mono/metadata/assembly.h>
#include <mono/metadata/class.h>
#include <mono/metadata/image.h>
#include <mono/metadata/object.h>
#include <mono/utils/mono-publib.h>

#include <cstring>

extern "C" {
void mono_wasm_setenv(const char *name, const char *value);
int mono_jiterp_parse_option(const char *option);
int mono_wasm_add_assembly(const char *name, const unsigned char *data, unsigned int size);
void mono_wasm_load_runtime(int debug_level, int property_count, const char **keys, const char **values);
void mono_wasm_set_main_args(int argc, char **argv);
MonoAssembly *mono_wasm_assembly_load(const char *name);
}

namespace {

uint16_t read_u16_le(const uint8_t *p) {
    return static_cast<uint16_t>(p[0]) | (static_cast<uint16_t>(p[1]) << 8);
}

uint32_t read_u32_le(const uint8_t *p) {
    return static_cast<uint32_t>(p[0]) |
           (static_cast<uint32_t>(p[1]) << 8) |
           (static_cast<uint32_t>(p[2]) << 16) |
           (static_cast<uint32_t>(p[3]) << 24);
}

void log_mono_exception(const char *p_prefix, MonoObject *p_exc) {
    if (!p_exc) return;
    MonoObject *str_exc = nullptr;
    MonoString *s = mono_object_to_string(p_exc, &str_exc);
    if (s) {
        char *utf8 = mono_string_to_utf8(s);
        if (utf8) {
            print_error(String(p_prefix) + String::utf8(utf8));
            mono_free(utf8);
            return;
        }
    }
    print_error(String(p_prefix) + String("<unknown MonoException>"));
}

} // namespace

GodotCSXWebMonoHost &GodotCSXWebMonoHost::instance() {
    static GodotCSXWebMonoHost host;
    return host;
}

void GodotCSXWebMonoHost::export_cmdline_env_vars() {
    if (!OS::get_singleton()) return;
    const List<String> &args = OS::get_singleton()->get_cmdline_user_args();
    for (const String &arg : args) {
        if (arg.begins_with("--hotupdate-url=")) {
            CharString v = arg.substr(strlen("--hotupdate-url=")).utf8();
            mono_wasm_setenv("GODOTCSX_HOTUPDATE_URL", v.get_data());
        } else if (arg.begins_with("--hotupdate-mode=")) {
            CharString v = arg.substr(strlen("--hotupdate-mode=")).utf8();
            mono_wasm_setenv("GODOTCSX_HOTUPDATE_MODE", v.get_data());
        } else if (arg.begins_with("--hotupdate-tamper-url=")) {
            CharString v = arg.substr(strlen("--hotupdate-tamper-url=")).utf8();
            mono_wasm_setenv("GODOTCSX_HOTUPDATE_TAMPER_URL", v.get_data());
        } else if (arg.begins_with("--hotupdate-crash-url=")) {
            CharString v = arg.substr(strlen("--hotupdate-crash-url=")).utf8();
            mono_wasm_setenv("GODOTCSX_HOTUPDATE_CRASH_URL", v.get_data());
        } else if (arg.begins_with("--hotupdate-expect-version=")) {
            CharString v = arg.substr(strlen("--hotupdate-expect-version=")).utf8();
            mono_wasm_setenv("GODOTCSX_HOTUPDATE_EXPECT_VERSION", v.get_data());
        } else if (arg.begins_with("--env:")) {
            String kv = arg.substr(strlen("--env:"));
            int eq = kv.find("=");
            if (eq > 0) {
                CharString k = kv.substr(0, eq).utf8();
                CharString v = kv.substr(eq + 1).utf8();
                mono_wasm_setenv(k.get_data(), v.get_data());
            }
        }
    }
}

bool GodotCSXWebMonoHost::load_template_bcl_assemblies() {
    assemblies_.clear();
    const String bundle_path = "res://.godotcsx/runtime/bcl-bundle.gz";
    if (FileAccess::exists(bundle_path)) {
        Vector<uint8_t> compressed = FileAccess::get_file_as_bytes(bundle_path);
        if (compressed.is_empty()) {
            print_error("GODOTCSX_MONO_BOOT=FAIL_EMPTY_BCL_BUNDLE");
            return false;
        }
        Vector<uint8_t> raw;
        int err = Compression::decompress_dynamic(&raw, -1, compressed.ptr(), compressed.size(), Compression::MODE_GZIP);
        if (err != OK || raw.size() < 8) {
            print_error(String("GODOTCSX_MONO_BOOT=FAIL_BCL_DECOMPRESS err=") + itos(err));
            return false;
        }
        const uint8_t *ptr = raw.ptr();
        const int64_t total = raw.size();
        if (ptr[0] != 'G' || ptr[1] != 'C' || ptr[2] != 'S' || ptr[3] != 'X') {
            print_error("GODOTCSX_MONO_BOOT=FAIL_BCL_BAD_MAGIC");
            return false;
        }
        uint32_t file_count = read_u32_le(ptr + 4);
        int64_t offset = 8;

        Vector<AssemblyBlob> parsed;
        int corelib_idx = -1;
        for (uint32_t i = 0; i < file_count; i++) {
            if (offset + 2 > total) {
                print_error("GODOTCSX_MONO_BOOT=FAIL_BCL_TRUNCATED_NAME_LEN");
                return false;
            }
            uint16_t name_len = read_u16_le(ptr + offset);
            offset += 2;
            if (offset + name_len + 4 > total) {
                print_error("GODOTCSX_MONO_BOOT=FAIL_BCL_TRUNCATED_HEADER");
                return false;
            }
            String fname = String::utf8(reinterpret_cast<const char *>(ptr + offset), name_len);
            offset += name_len;
            uint32_t data_len = read_u32_le(ptr + offset);
            offset += 4;
            if (offset + data_len > total) {
                print_error("GODOTCSX_MONO_BOOT=FAIL_BCL_TRUNCATED_DATA");
                return false;
            }
            AssemblyBlob blob;
            blob.name = fname;
            blob.bytes.resize(static_cast<int64_t>(data_len));
            if (data_len > 0) {
                std::memcpy(blob.bytes.ptrw(), ptr + offset, data_len);
            }
            offset += data_len;
            if (fname == "System.Private.CoreLib.dll") {
                corelib_idx = parsed.size();
            }
            parsed.push_back(blob);
        }

        if (corelib_idx < 0) {
            print_error("GODOTCSX_MONO_BOOT=FAIL_NO_CORELIB_IN_BUNDLE");
            return false;
        }

        // Register CoreLib first, then remaining assemblies.
        assemblies_.push_back(parsed[corelib_idx]);
        for (int i = 0; i < parsed.size(); i++) {
            if (i == corelib_idx) continue;
            assemblies_.push_back(parsed[i]);
        }
        for (int i = 0; i < assemblies_.size(); i++) {
            CharString utf8 = assemblies_[i].name.utf8();
            mono_wasm_add_assembly(utf8.get_data(), assemblies_[i].bytes.ptr(), static_cast<unsigned int>(assemblies_[i].bytes.size()));
        }
        print_line(String("GODOTCSX_MONO_BCL_BUNDLE=PASS count=") + itos(assemblies_.size()));
        return true;
    }

    // Fallback: load loose assemblies from res://.godotcsx/runtime/
    const String dir = "res://.godotcsx/runtime";
    Ref<DirAccess> access = DirAccess::open(dir);
    if (access.is_null()) {
        print_error("GODOTCSX_MONO_BOOT=FAIL_NO_RUNTIME_DIR");
        return false;
    }
    PackedStringArray files = access->get_files();
    files.sort();
    const String corelib = "System.Private.CoreLib.dll";
    if (!files.has(corelib)) {
        print_error("GODOTCSX_MONO_BOOT=FAIL_NO_CORELIB");
        return false;
    }
    files.erase(corelib);
    files.insert(0, corelib);
    for (const String &file : files) {
        if (!file.ends_with(".dll")) continue;
        Vector<uint8_t> bytes = FileAccess::get_file_as_bytes(dir.path_join(file));
        if (bytes.is_empty()) continue;
        AssemblyBlob blob;
        blob.name = file;
        blob.bytes = bytes;
        assemblies_.push_back(blob);
        AssemblyBlob &stored = assemblies_.write[assemblies_.size() - 1];
        CharString utf8 = file.utf8();
        mono_wasm_add_assembly(utf8.get_data(), stored.bytes.ptr(), static_cast<unsigned int>(stored.bytes.size()));
    }
    print_line(String("GODOTCSX_MONO_BCL_LOOSE=PASS count=") + itos(assemblies_.size()));
    return !assemblies_.is_empty();
}

bool GodotCSXWebMonoHost::ensure_initialized() {
    if (initialized_) return true;
    if (init_attempted_) return false;
    init_attempted_ = true;

    GodotCSXWebHotUpdate::instance().prepare_before_scene_load();
    GodotCSXWebMetadata::instance().refresh_if_needed(true);

    mono_wasm_setenv("DOTNET_SYSTEM_GLOBALIZATION_INVARIANT", "1");
    export_cmdline_env_vars();

    if (!load_template_bcl_assemblies()) {
        return false;
    }

    Vector<String> keys;
    Vector<String> values;
    const String cfg_candidates[] = {
        "res://.godotcsx/runtime/GodotCSX.WebTemplateHost.runtimeconfig.json",
        "res://.godotcsx/runtime/GodotCSX.Runtime.runtimeconfig.json"
    };
    for (const String &cfg_path : cfg_candidates) {
        if (!FileAccess::exists(cfg_path)) continue;
        Variant parsed = JSON::parse_string(FileAccess::get_file_as_string(cfg_path));
        if (parsed.get_type() == Variant::DICTIONARY) {
            Dictionary d = parsed;
            if (d.has("runtimeOptions") && d["runtimeOptions"].get_type() == Variant::DICTIONARY) {
                Dictionary ro = d["runtimeOptions"];
                if (ro.has("configProperties") && ro["configProperties"].get_type() == Variant::DICTIONARY) {
                    Dictionary cp = ro["configProperties"];
                    for (const Variant &k : cp.keys()) {
                        keys.push_back(String(k));
                        values.push_back(cp[k].stringify());
                    }
                }
            }
        }
        break;
    }
    keys.push_back("APP_CONTEXT_BASE_DIRECTORY");
    values.push_back("/");
    keys.push_back("RUNTIME_IDENTIFIER");
    values.push_back("browser-wasm");

    Vector<CharString> key_storage;
    Vector<CharString> value_storage;
    Vector<const char *> key_ptrs;
    Vector<const char *> value_ptrs;
    for (int i = 0; i < keys.size(); i++) {
        key_storage.push_back(keys[i].utf8());
        value_storage.push_back(values[i].utf8());
    }
    for (int i = 0; i < keys.size(); i++) {
        key_ptrs.push_back(key_storage[i].get_data());
        value_ptrs.push_back(value_storage[i].get_data());
    }

    // Disable jiterpreter so Mono stays 100% WeChat WXWebAssembly compatible.
    mono_jiterp_parse_option("--no-jiterpreter-traces-enabled");
    mono_jiterp_parse_option("--no-jiterpreter-interp-entry-enabled");
    mono_jiterp_parse_option("--no-jiterpreter-jit-call-enabled");

    mono_wasm_load_runtime(0, key_ptrs.size(), key_ptrs.ptrw(), value_ptrs.ptrw());

    const char *main_name = "GodotCSX.Runtime";
    char *argv[] = { const_cast<char *>(main_name), nullptr };
    mono_wasm_set_main_args(1, argv);

    MonoAssembly *rt_asm = mono_wasm_assembly_load(main_name);
    if (!rt_asm) {
        print_error("GODOTCSX_MONO_BOOT=FAIL_LOAD_RUNTIME_ASSEMBLY");
        return false;
    }
    MonoImage *rt_img = mono_assembly_get_image(rt_asm);
    MonoClass *entry_cls = mono_class_from_name(rt_img, "GodotCSX.Runtime", "NativeHostEntry");
    MonoMethod *init_fn = entry_cls ? mono_class_get_method_from_name(entry_cls, "InitializeFromMono", 2) : nullptr;
    if (!init_fn) {
        print_error("GODOTCSX_MONO_BOOT=FAIL_MISSING_INITIALIZE_FROM_MONO");
        return false;
    }

    managed_exports_ = {};
    intptr_t arg0 = reinterpret_cast<intptr_t>(godotcsx_web_get_bridge_api());
    intptr_t arg1 = reinterpret_cast<intptr_t>(&managed_exports_);
    void *invoke_args[] = { &arg0, &arg1 };
    MonoObject *exc = nullptr;
    MonoObject *ret = mono_runtime_invoke(init_fn, nullptr, invoke_args, &exc);
    if (exc) {
        log_mono_exception("GODOTCSX_MONO_BOOT=FAIL_INIT_EXCEPTION ", exc);
        return false;
    }
    int32_t rc = ret ? *static_cast<int32_t *>(mono_object_unbox(ret)) : -1;
    if (rc != 0 || !managed_exports_.load_user_assembly_bytes) {
        print_error(String("GODOTCSX_MONO_BOOT=FAIL_INIT_RC rc=") + itos(rc));
        return false;
    }

    godotcsx_web_set_active_managed_exports(&managed_exports_);
    initialized_ = true;

    print_line(String("GODOTCSX_FULL_WEB_MONO_BOOT=PASS heap_bytes=") + itos(static_cast<int64_t>(emscripten_get_heap_size())));

    if (!load_initial_user_assembly()) {
        print_error("GODOTCSX_MONO_BOOT=FAIL_USER_ASSEMBLY_LOAD");
        return false;
    }
    return true;
}

bool GodotCSXWebMonoHost::load_initial_user_assembly() {
    if (!initialized_ || !managed_exports_.load_user_assembly_bytes) return false;

    auto try_load_file = [&](const String &p_path) -> bool {
        if (p_path.is_empty() || !FileAccess::exists(p_path)) return false;
        Vector<uint8_t> bytes = FileAccess::get_file_as_bytes(p_path);
        if (bytes.is_empty()) return false;
        uint8_t ok = managed_exports_.load_user_assembly_bytes(
            bytes.ptr(),
            static_cast<int32_t>(bytes.size()),
            nullptr,
            0);
        return ok != 0;
    };

    GodotCSXWebHotUpdate &hu = GodotCSXWebHotUpdate::instance();
    String hot_dll = hu.get_active_dll_path();
    if (!hot_dll.is_empty()) {
        if (try_load_file(hot_dll)) {
            print_line(String("GODOTCSX_HOTUPDATE_ASSEMBLY_LOADED=PASS slot=") + hu.get_active_slot() + String(" version=") + hu.get_active_version());
            return true;
        }
        print_error(String("GODOTCSX_HOTUPDATE_ASSEMBLY_LOADED=FAIL_ROLLBACK path=") + hot_dll);
        hu.rollback_after_load_failure();
        hot_dll = hu.get_active_dll_path();
        if (!hot_dll.is_empty() && try_load_file(hot_dll)) {
            print_line(String("GODOTCSX_HOTUPDATE_ASSEMBLY_LOADED=ROLLBACK_PASS slot=") + hu.get_active_slot() + String(" version=") + hu.get_active_version());
            return true;
        }
    }

    String asm_res = GodotCSXWebMetadata::instance().get_assembly_res_path();
    if (asm_res.is_empty()) {
        print_error("[GodotCSX] scripts-metadata.json missing assemblyResPath.");
        return false;
    }
    if (!try_load_file(asm_res)) {
        print_error(String("[GodotCSX] Failed to dynamically load user assembly via Assembly.Load(byte[]) from ") + asm_res);
        return false;
    }
    print_line(String("GODOTCSX_DYNAMIC_USER_ASSEMBLY=PASS path=") + asm_res);
    return true;
}

void GodotCSXWebMonoHost::shutdown() {
    if (initialized_) {
        if (managed_exports_.shutdown) {
            managed_exports_.shutdown();
        }
        godotcsx_web_set_active_managed_exports(nullptr);
        godotcsx_web_clear_script_instance_handles();
        managed_exports_ = {};
        initialized_ = false;
    }
    init_attempted_ = false;
}
