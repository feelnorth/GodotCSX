#include "godotcsx_coreclr_host.h"
#include "godotcsx_bridge_impl.h"
#include "godotcsx_script_instance.h"
#include "godotcsx_script_metadata.h"

#include <godot_cpp/classes/engine.hpp>
#include <godot_cpp/classes/file_access.hpp>
#include <godot_cpp/classes/json.hpp>
#include <godot_cpp/classes/os.hpp>
#include <godot_cpp/classes/project_settings.hpp>
#include <godot_cpp/variant/utility_functions.hpp>

#include <algorithm>
#include <filesystem>
#include <fstream>
#include <string>
#include <vector>

#ifdef _WIN32
#include <windows.h>
#endif

namespace godot {

namespace {

#ifdef _WIN32
using char_t = wchar_t;
#define GODOTCSX_CALLTYPE __cdecl
#define UNMANAGEDCALLERSONLY_METHOD ((const char_t *)-1)
#else
using char_t = char;
#define GODOTCSX_CALLTYPE
#define UNMANAGEDCALLERSONLY_METHOD ((const char_t *)-1)
#endif

struct hostfxr_initialize_parameters {
    size_t size;
    const char_t *host_path;
    const char_t *dotnet_root;
};

enum hostfxr_delegate_type {
    hdt_com_activation = 0,
    hdt_load_in_memory_assembly = 1,
    hdt_winrt_activation = 2,
    hdt_com_register = 3,
    hdt_com_unregister = 4,
    hdt_load_assembly_and_get_function_pointer = 5,
    hdt_get_function_pointer = 6,
    hdt_load_assembly = 7,
    hdt_load_assembly_bytes = 8,
};

using hostfxr_handle = void *;
using hostfxr_initialize_for_runtime_config_fn = int32_t(GODOTCSX_CALLTYPE *)(
    const char_t *runtime_config_path,
    const hostfxr_initialize_parameters *parameters,
    hostfxr_handle *host_context_handle);
using hostfxr_get_runtime_delegate_fn = int32_t(GODOTCSX_CALLTYPE *)(
    hostfxr_handle host_context_handle,
    hostfxr_delegate_type type,
    void **delegate);
using hostfxr_close_fn = int32_t(GODOTCSX_CALLTYPE *)(hostfxr_handle host_context_handle);

using load_assembly_and_get_function_pointer_fn = int32_t(GODOTCSX_CALLTYPE *)(
    const char_t *assembly_path,
    const char_t *type_name,
    const char_t *method_name,
    const char_t *delegate_type_name,
    void *reserved,
    void **delegate);

namespace fs = std::filesystem;

#ifdef _WIN32
fs::path get_current_module_dir() {
    HMODULE hm = nullptr;
    if (GetModuleHandleExW(
            GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
            reinterpret_cast<LPCWSTR>(&get_current_module_dir),
            &hm)) {
        wchar_t buf[MAX_PATH * 4]{};
        DWORD len = GetModuleFileNameW(hm, buf, MAX_PATH * 4);
        if (len > 0) {
            return fs::path(buf).parent_path();
        }
    }
    return {};
}

fs::path get_exe_dir() {
    wchar_t buf[MAX_PATH * 4]{};
    DWORD len = GetModuleFileNameW(nullptr, buf, MAX_PATH * 4);
    if (len > 0) {
        return fs::path(buf).parent_path();
    }
    return {};
}

std::wstring get_env_wstr(const wchar_t *name) {
    DWORD needed = GetEnvironmentVariableW(name, nullptr, 0);
    if (needed == 0) return {};
    std::wstring val(needed, L'\0');
    DWORD got = GetEnvironmentVariableW(name, val.data(), needed);
    val.resize(got);
    return val;
}

fs::path find_hostfxr_in_dotnet_root(const fs::path &dotnet_root) {
    if (dotnet_root.empty()) return {};
    fs::path fxr_dir = dotnet_root / L"host" / L"fxr";
    std::error_code ec;
    if (!fs::exists(fxr_dir, ec) || !fs::is_directory(fxr_dir, ec)) return {};

    std::vector<fs::path> versions;
    for (const auto &entry : fs::directory_iterator(fxr_dir, ec)) {
        if (entry.is_directory(ec)) {
            fs::path cand = entry.path() / L"hostfxr.dll";
            if (fs::exists(cand, ec)) {
                versions.push_back(cand);
            }
        }
    }
    if (versions.empty()) return {};
    std::sort(versions.begin(), versions.end());
    // Prefer 10.x if present, otherwise highest version.
    for (auto it = versions.rbegin(); it != versions.rend(); ++it) {
        std::wstring ver = it->parent_path().filename().wstring();
        if (ver.rfind(L"10.", 0) == 0) {
            return *it;
        }
    }
    return versions.back();
}

bool locate_dotnet_root_and_hostfxr(const fs::path &project_root, fs::path &out_dotnet_root, fs::path &out_hostfxr) {
    std::vector<fs::path> candidates;
    const fs::path exe_dir = get_exe_dir();
    const fs::path mod_dir = get_current_module_dir();

    // 1. Bundled dotnet-runtime next to exported executable or extension binary.
    if (!exe_dir.empty()) {
        candidates.push_back(exe_dir / L"dotnet-runtime");
        candidates.push_back(exe_dir / L"runtime" / L"dotnet-runtime");
    }
    if (!mod_dir.empty()) {
        candidates.push_back(mod_dir / L"dotnet-runtime");
        candidates.push_back(mod_dir.parent_path() / L"dotnet-runtime");
    }
    if (!project_root.empty()) {
        candidates.push_back(project_root / L"dotnet-runtime");
        candidates.push_back(project_root / L".godotcsx" / L"dotnet-runtime");
    }

    // 2. Environment variables.
    std::wstring env_csx = get_env_wstr(L"GODOTCSX_DOTNET_ROOT");
    if (!env_csx.empty()) candidates.push_back(fs::path(env_csx));
    std::wstring env_dotnet = get_env_wstr(L"DOTNET_ROOT");
    if (!env_dotnet.empty()) candidates.push_back(fs::path(env_dotnet));

    // 3. Walk upward from project root and module dir looking for repo .tools/dotnet-10.
    auto add_upward_tools = [&](fs::path p) {
        std::error_code ec;
        for (int depth = 0; depth < 8 && !p.empty(); ++depth) {
            fs::path cand = p / L".tools" / L"dotnet-10";
            if (fs::exists(cand, ec)) {
                candidates.push_back(cand);
                break;
            }
            fs::path parent = p.parent_path();
            if (parent == p) break;
            p = parent;
        }
    };
    add_upward_tools(project_root);
    add_upward_tools(mod_dir);
    add_upward_tools(exe_dir);

    // 4. Standard system install.
    std::wstring prog_files = get_env_wstr(L"ProgramFiles");
    if (!prog_files.empty()) {
        candidates.push_back(fs::path(prog_files) / L"dotnet");
    }

    for (const auto &root : candidates) {
        fs::path fxr = find_hostfxr_in_dotnet_root(root);
        if (!fxr.empty()) {
            out_dotnet_root = root;
            out_hostfxr = fxr;
            return true;
        }
    }
    return false;
}

bool read_disk_file_bytes(const fs::path &p, std::vector<uint8_t> &out) {
    std::ifstream ifs(p, std::ios::binary | std::ios::ate);
    if (!ifs.is_open()) return false;
    std::streamsize sz = ifs.tellg();
    if (sz <= 0) return false;
    ifs.seekg(0, std::ios::beg);
    out.resize(static_cast<size_t>(sz));
    return static_cast<bool>(ifs.read(reinterpret_cast<char *>(out.data()), sz));
}

bool write_disk_file_bytes(const fs::path &p, const uint8_t *data, size_t len) {
    std::error_code ec;
    fs::create_directories(p.parent_path(), ec);
    std::ofstream ofs(p, std::ios::binary | std::ios::trunc);
    if (!ofs.is_open()) return false;
    ofs.write(reinterpret_cast<const char *>(data), static_cast<std::streamsize>(len));
    return ofs.good();
}

bool locate_or_stage_runtime_dll(const fs::path &project_root, fs::path &out_dll, fs::path &out_cfg) {
    std::error_code ec;
    const fs::path exe_dir = get_exe_dir();
    const fs::path mod_dir = get_current_module_dir();

    std::vector<fs::path> search_dirs;
    if (!project_root.empty()) {
        search_dirs.push_back(project_root / L".godotcsx" / L"bin");
        search_dirs.push_back(project_root / L"addons" / L"godotcsx_runtime" / L"bin");
    }
    if (!exe_dir.empty()) {
        search_dirs.push_back(exe_dir / L"runtime");
        search_dirs.push_back(exe_dir / L".godotcsx" / L"bin");
        search_dirs.push_back(exe_dir);
    }
    if (!mod_dir.empty()) {
        search_dirs.push_back(mod_dir);
    }

    for (const auto &dir : search_dirs) {
        fs::path dll = dir / L"GodotCSX.Runtime.dll";
        fs::path cfg = dir / L"GodotCSX.Runtime.runtimeconfig.json";
        if (fs::exists(dll, ec) && fs::exists(cfg, ec)) {
            out_dll = dll;
            out_cfg = cfg;
            return true;
        }
    }

    // Fallback: extract from res://.godotcsx/bin/ (e.g., standalone exported .pck) into temp directory.
    const char *res_dll = "res://.godotcsx/bin/GodotCSX.Runtime.dll";
    const char *res_cfg = "res://.godotcsx/bin/GodotCSX.Runtime.runtimeconfig.json";
    if (FileAccess::file_exists(res_dll) && FileAccess::file_exists(res_cfg)) {
        PackedByteArray dll_bytes = FileAccess::get_file_as_bytes(res_dll);
        PackedByteArray cfg_bytes = FileAccess::get_file_as_bytes(res_cfg);
        if (dll_bytes.size() > 0 && cfg_bytes.size() > 0) {
            fs::path stage_dir = fs::temp_directory_path(ec) / (L"godotcsx_rt_" + std::to_wstring(GetCurrentProcessId()));
            fs::path dll = stage_dir / L"GodotCSX.Runtime.dll";
            fs::path cfg = stage_dir / L"GodotCSX.Runtime.runtimeconfig.json";
            if (write_disk_file_bytes(dll, dll_bytes.ptr(), static_cast<size_t>(dll_bytes.size())) &&
                write_disk_file_bytes(cfg, cfg_bytes.ptr(), static_cast<size_t>(cfg_bytes.size()))) {
                out_dll = dll;
                out_cfg = cfg;
                return true;
            }
        }
    }
    return false;
}
#endif

} // namespace

GodotCSXCoreClrHost &GodotCSXCoreClrHost::instance() {
    static GodotCSXCoreClrHost host;
    return host;
}

bool GodotCSXCoreClrHost::ensure_initialized() {
    if (initialized_) return true;
    if (init_attempted_) return false;

    // Hard guarantee: NEVER load CoreCLR inside the Godot Editor process!
    if (Engine::get_singleton() != nullptr && Engine::get_singleton()->is_editor_hint()) {
        return false;
    }

    init_attempted_ = true;

#ifdef _WIN32
    fs::path project_root;
    if (ProjectSettings::get_singleton() != nullptr) {
        String root_str = ProjectSettings::get_singleton()->globalize_path("res://");
        if (!root_str.is_empty()) {
            CharString u8 = root_str.utf8();
            int wlen = MultiByteToWideChar(CP_UTF8, 0, u8.get_data(), u8.length(), nullptr, 0);
            if (wlen > 0) {
                std::wstring ws(static_cast<size_t>(wlen), L'\0');
                MultiByteToWideChar(CP_UTF8, 0, u8.get_data(), u8.length(), ws.data(), wlen);
                project_root = fs::path(ws);
            }
        }
    }

    fs::path dotnet_root;
    fs::path hostfxr_path;
    if (!locate_dotnet_root_and_hostfxr(project_root, dotnet_root, hostfxr_path)) {
        UtilityFunctions::printerr("[GodotCSX] Failed to locate .NET 10 hostfxr.dll. Set GODOTCSX_DOTNET_ROOT or bundle dotnet-runtime/.");
        return false;
    }

    fs::path runtime_dll;
    fs::path runtime_cfg;
    if (!locate_or_stage_runtime_dll(project_root, runtime_dll, runtime_cfg)) {
        UtilityFunctions::printerr("[GodotCSX] Failed to locate GodotCSX.Runtime.dll + GodotCSX.Runtime.runtimeconfig.json.");
        return false;
    }

    HMODULE fxr_mod = LoadLibraryW(hostfxr_path.c_str());
    if (fxr_mod == nullptr) {
        UtilityFunctions::printerr("[GodotCSX] LoadLibraryW(hostfxr.dll) failed.");
        return false;
    }
    hostfxr_module_ = fxr_mod;

    auto init_for_cfg = reinterpret_cast<hostfxr_initialize_for_runtime_config_fn>(
        GetProcAddress(fxr_mod, "hostfxr_initialize_for_runtime_config"));
    auto get_delegate = reinterpret_cast<hostfxr_get_runtime_delegate_fn>(
        GetProcAddress(fxr_mod, "hostfxr_get_runtime_delegate"));
    auto close_fn = reinterpret_cast<hostfxr_close_fn>(
        GetProcAddress(fxr_mod, "hostfxr_close"));

    if (init_for_cfg == nullptr || get_delegate == nullptr || close_fn == nullptr) {
        UtilityFunctions::printerr("[GodotCSX] Missing hostfxr entry points.");
        return false;
    }

    hostfxr_initialize_parameters params{};
    params.size = sizeof(hostfxr_initialize_parameters);
    params.host_path = runtime_dll.c_str();
    params.dotnet_root = dotnet_root.c_str();

    hostfxr_handle cxt = nullptr;
    int32_t rc = init_for_cfg(runtime_cfg.c_str(), &params, &cxt);
    if (rc < 0 || cxt == nullptr) {
        UtilityFunctions::printerr(String("[GodotCSX] hostfxr_initialize_for_runtime_config failed rc=") + String::num_int64(rc));
        return false;
    }
    hostfxr_context_ = cxt;

    void *load_asm_raw = nullptr;
    rc = get_delegate(cxt, hdt_load_assembly_and_get_function_pointer, &load_asm_raw);
    if (rc != 0 || load_asm_raw == nullptr) {
        UtilityFunctions::printerr(String("[GodotCSX] hostfxr_get_runtime_delegate failed rc=") + String::num_int64(rc));
        return false;
    }

    auto load_asm_fn = reinterpret_cast<load_assembly_and_get_function_pointer_fn>(load_asm_raw);
    void *init_entry_raw = nullptr;
    rc = load_asm_fn(
        runtime_dll.c_str(),
        L"GodotCSX.Runtime.NativeHostEntry, GodotCSX.Runtime",
        L"Initialize",
        UNMANAGEDCALLERSONLY_METHOD,
        nullptr,
        &init_entry_raw);

    if (rc != 0 || init_entry_raw == nullptr) {
        UtilityFunctions::printerr(String("[GodotCSX] Failed to resolve NativeHostEntry.Initialize rc=") + String::num_int64(rc));
        return false;
    }

    auto managed_init = reinterpret_cast<GodotCSXManagedInitFn>(init_entry_raw);
    managed_exports_ = {};
    rc = managed_init(godotcsx_get_bridge_api(), &managed_exports_);
    if (rc != 0 || managed_exports_.load_user_assembly_bytes == nullptr) {
        UtilityFunctions::printerr(String("[GodotCSX] NativeHostEntry.Initialize returned error rc=") + String::num_int64(rc));
        return false;
    }

    godotcsx_set_active_managed_exports(&managed_exports_);
    initialized_ = true;

    // Seed initial HMR trigger mtime if present so we don't spuriously reload on frame 1.
    const char *hmr_res = "res://.godotcsx/hmr-trigger.json";
    if (FileAccess::file_exists(hmr_res)) {
        last_hmr_mtime_ = FileAccess::get_modified_time(hmr_res);
        Variant parsed = JSON::parse_string(FileAccess::get_file_as_string(hmr_res));
        if (parsed.get_type() == Variant::DICTIONARY) {
            Dictionary d = parsed;
            hmr_generation_ = int64_t(d.get("generation", int64_t(0)));
        }
    }

    if (!load_initial_user_assembly()) {
        UtilityFunctions::printerr("[GodotCSX] Warning: CoreCLR booted, but initial user assembly could not be loaded.");
    }
    return true;
#else
    UtilityFunctions::printerr("[GodotCSX] CoreCLR host is currently implemented for Windows x64 in STAGE3-001.");
    return false;
#endif
}

bool GodotCSXCoreClrHost::load_initial_user_assembly() {
    if (!initialized_ || managed_exports_.load_user_assembly_bytes == nullptr) return false;
    String asm_res = GodotCSXMetadataStore::instance().get_assembly_res_path();
    String pdb_res = GodotCSXMetadataStore::instance().get_pdb_res_path();
    if (asm_res.is_empty()) {
        UtilityFunctions::printerr("[GodotCSX] scripts-metadata.json missing assemblyResPath.");
        return false;
    }

    auto resolve_file = [](const String &res_path) -> String {
        if (res_path.is_empty()) return String();
        if (FileAccess::file_exists(res_path)) return res_path;
        if (OS::get_singleton() != nullptr) {
            String exe_dir = OS::get_singleton()->get_executable_path().get_base_dir();
            if (!exe_dir.is_empty()) {
                String fname = res_path.get_file();
                String p1 = exe_dir.path_join("runtime").path_join(fname);
                if (FileAccess::file_exists(p1)) return p1;
                String p2 = exe_dir.path_join(".godotcsx/bin").path_join(fname);
                if (FileAccess::file_exists(p2)) return p2;
            }
        }
        return String();
    };

    String resolved_dll = resolve_file(asm_res);
    PackedByteArray dll_bytes = resolved_dll.is_empty() ? PackedByteArray() : FileAccess::get_file_as_bytes(resolved_dll);
    if (dll_bytes.size() == 0) {
        UtilityFunctions::printerr(String("[GodotCSX] Failed to read user assembly bytes from ") + asm_res);
        return false;
    }

    PackedByteArray pdb_bytes;
    String resolved_pdb = resolve_file(pdb_res);
    if (!resolved_pdb.is_empty()) {
        pdb_bytes = FileAccess::get_file_as_bytes(resolved_pdb);
    }

    uint8_t ok = managed_exports_.load_user_assembly_bytes(
        dll_bytes.ptr(),
        static_cast<int32_t>(dll_bytes.size()),
        pdb_bytes.size() > 0 ? pdb_bytes.ptr() : nullptr,
        static_cast<int32_t>(pdb_bytes.size()));

    if (ok == 0) {
        UtilityFunctions::printerr(String("[GodotCSX] load_user_assembly_bytes returned false for ") + asm_res);
        return false;
    }
    return true;
}

bool GodotCSXCoreClrHost::check_and_apply_hmr() {
    if (!initialized_ || managed_exports_.hmr_reload_assembly_bytes == nullptr) return false;
    if (Engine::get_singleton() != nullptr && Engine::get_singleton()->is_editor_hint()) return false;

    const char *hmr_res = "res://.godotcsx/hmr-trigger.json";
    if (!FileAccess::file_exists(hmr_res)) return false;

    // Fast path: check modified time and generation.
    uint64_t mtime = FileAccess::get_modified_time(hmr_res);
    String content = FileAccess::get_file_as_string(hmr_res);
    if (content.is_empty()) return false;

    Variant parsed = JSON::parse_string(content);
    if (parsed.get_type() != Variant::DICTIONARY) return false;
    Dictionary d = parsed;
    int64_t gen = int64_t(d.get("generation", int64_t(0)));
    if (gen <= hmr_generation_ && mtime == last_hmr_mtime_) {
        return false;
    }
    if (gen <= hmr_generation_) {
        last_hmr_mtime_ = mtime;
        return false;
    }

    String asm_path = String(d.get("assemblyResPath", GodotCSXMetadataStore::instance().get_assembly_res_path()));
    String pdb_path = String(d.get("pdbResPath", GodotCSXMetadataStore::instance().get_pdb_res_path()));

    PackedByteArray dll_bytes;
    PackedByteArray pdb_bytes;

#ifdef _WIN32
    // Read directly from globalized disk path when available so fresh external builds are seen immediately.
    if (ProjectSettings::get_singleton() != nullptr) {
        String abs_dll = ProjectSettings::get_singleton()->globalize_path(asm_path);
        CharString u8 = abs_dll.utf8();
        int wlen = MultiByteToWideChar(CP_UTF8, 0, u8.get_data(), u8.length(), nullptr, 0);
        if (wlen > 0) {
            std::wstring ws(static_cast<size_t>(wlen), L'\0');
            MultiByteToWideChar(CP_UTF8, 0, u8.get_data(), u8.length(), ws.data(), wlen);
            std::vector<uint8_t> raw;
            if (read_disk_file_bytes(fs::path(ws), raw)) {
                dll_bytes.resize(static_cast<int64_t>(raw.size()));
                std::memcpy(dll_bytes.ptrw(), raw.data(), raw.size());
            }
        }
        if (!pdb_path.is_empty()) {
            String abs_pdb = ProjectSettings::get_singleton()->globalize_path(pdb_path);
            CharString pu8 = abs_pdb.utf8();
            int pwlen = MultiByteToWideChar(CP_UTF8, 0, pu8.get_data(), pu8.length(), nullptr, 0);
            if (pwlen > 0) {
                std::wstring pws(static_cast<size_t>(pwlen), L'\0');
                MultiByteToWideChar(CP_UTF8, 0, pu8.get_data(), pu8.length(), pws.data(), pwlen);
                std::vector<uint8_t> rawp;
                if (read_disk_file_bytes(fs::path(pws), rawp)) {
                    pdb_bytes.resize(static_cast<int64_t>(rawp.size()));
                    std::memcpy(pdb_bytes.ptrw(), rawp.data(), rawp.size());
                }
            }
        }
    }
#endif

    if (dll_bytes.size() == 0) {
        dll_bytes = FileAccess::get_file_as_bytes(asm_path);
    }
    if (dll_bytes.size() == 0) {
        return false;
    }

    uint8_t ok = managed_exports_.hmr_reload_assembly_bytes(
        dll_bytes.ptr(),
        static_cast<int32_t>(dll_bytes.size()),
        pdb_bytes.size() > 0 ? pdb_bytes.ptr() : nullptr,
        static_cast<int32_t>(pdb_bytes.size()));

    if (ok == 0) {
        UtilityFunctions::printerr(String("[GodotCSX][HMR] Reload failed for generation=") + String::num_int64(gen));
        return false;
    }

    GodotCSXMetadataStore::instance().refresh_if_needed(true);
    int32_t refreshed = GodotCSXScriptInstance::refresh_all_handles_after_hmr();
    hmr_generation_ = gen;
    last_hmr_mtime_ = mtime;

    UtilityFunctions::print(
        String("[GodotCSX][HMR] Reloaded generation=") + String::num_int64(gen) +
        String(" live_instances=") + String::num_int64(refreshed));
    return true;
}

void GodotCSXCoreClrHost::shutdown() {
    if (initialized_) {
        if (managed_exports_.shutdown != nullptr) {
            managed_exports_.shutdown();
        }
        godotcsx_set_active_managed_exports(nullptr);
        godotcsx_clear_script_instance_handles();
        managed_exports_ = {};
        initialized_ = false;
    }
#ifdef _WIN32
    if (hostfxr_module_ != nullptr && hostfxr_context_ != nullptr) {
        auto close_fn = reinterpret_cast<hostfxr_close_fn>(
            GetProcAddress(static_cast<HMODULE>(hostfxr_module_), "hostfxr_close"));
        if (close_fn != nullptr) {
            close_fn(hostfxr_context_);
        }
        hostfxr_context_ = nullptr;
    }
#endif
    init_attempted_ = false;
}

} // namespace godot
