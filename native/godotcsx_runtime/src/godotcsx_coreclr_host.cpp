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

fs::path utf8_string_to_path(const String &s) {
    if (s.is_empty()) return {};
    CharString u8 = s.utf8();
    int wlen = MultiByteToWideChar(CP_UTF8, 0, u8.get_data(), u8.length(), nullptr, 0);
    if (wlen <= 0) return {};
    std::wstring ws(static_cast<size_t>(wlen), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, u8.get_data(), u8.length(), ws.data(), wlen);
    return fs::path(ws);
}

String path_to_utf8_string(const fs::path &p) {
    std::wstring ws = p.wstring();
    if (ws.empty()) return String();
    int u8len = WideCharToMultiByte(CP_UTF8, 0, ws.data(), static_cast<int>(ws.size()), nullptr, 0, nullptr, nullptr);
    if (u8len <= 0) return String();
    std::string u8(static_cast<size_t>(u8len), '\0');
    WideCharToMultiByte(CP_UTF8, 0, ws.data(), static_cast<int>(ws.size()), u8.data(), u8len, nullptr, nullptr);
    return String::utf8(u8.data(), static_cast<int64_t>(u8.size()));
}

bool write_disk_file_atomic(const fs::path &p, const uint8_t *data, size_t len) {
    std::error_code ec;
    fs::create_directories(p.parent_path(), ec);
    fs::path tmp = p;
    tmp += L".tmp";
    if (!write_disk_file_bytes(tmp, data, len)) return false;
    if (!MoveFileExW(tmp.c_str(), p.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        fs::remove(p, ec);
        fs::rename(tmp, p, ec);
        return !ec;
    }
    return true;
}

fs::path resolve_hotupdate_root() {
    std::wstring env_dir = get_env_wstr(L"GODOTCSX_HOTUPDATE_DIR");
    if (!env_dir.empty()) {
        return fs::path(env_dir);
    }
    if (ProjectSettings::get_singleton() != nullptr) {
        String glob = ProjectSettings::get_singleton()->globalize_path("user://godotcsx_hotupdate");
        if (!glob.is_empty()) {
            return utf8_string_to_path(glob);
        }
    }
    return {};
}

Dictionary get_slot_dict(const Dictionary &state, const String &slot_name) {
    Variant v;
    if (slot_name == "slot-a") v = state.get("slotA", Variant());
    else if (slot_name == "slot-b") v = state.get("slotB", Variant());
    if (v.get_type() == Variant::DICTIONARY) {
        return v;
    }
    return Dictionary();
}

bool save_hotupdate_state_atomic(const fs::path &root, const Dictionary &state) {
    String serialized = JSON::stringify(state, "  ");
    CharString u8 = serialized.utf8();
    return write_disk_file_atomic(root / L"state.json", reinterpret_cast<const uint8_t *>(u8.get_data()), static_cast<size_t>(u8.length()));
}

void perform_rollback_on_state(const fs::path &root, Dictionary &state) {
    String failed_slot = String(state.get("activeSlot", ""));
    String failed_version = String(state.get("activeVersion", ""));
    String target_slot = String(state.get("lastHealthySlot", ""));
    String target_version = String(state.get("lastHealthyVersion", "1.0.0"));
    int64_t target_code = int64_t(state.get("lastHealthyVersionCode", int64_t(100)));

    if (target_slot == failed_slot) {
        target_slot = "";
        target_version = "1.0.0";
        target_code = 100;
    }
    if (!target_slot.is_empty()) {
        Dictionary sdict = get_slot_dict(state, target_slot);
        String asm_file = String(sdict.get("assemblyFile", "")).get_file();
        std::error_code ec;
        if (asm_file.is_empty() || !fs::exists(root / utf8_string_to_path(target_slot) / utf8_string_to_path(asm_file), ec)) {
            target_slot = "";
            target_version = "1.0.0";
            target_code = 100;
        }
    }

    state["activeSlot"] = target_slot;
    state["activeVersion"] = target_version.is_empty() ? String("1.0.0") : target_version;
    state["activeVersionCode"] = target_code > 0 ? target_code : int64_t(100);
    state["consecutiveBootFailures"] = int64_t(0);
    state["healthy"] = true;
    state["rolledBackFromSlot"] = failed_slot;
    state["rolledBackFromVersion"] = failed_version;
    state["rollbackCount"] = int64_t(state.get("rollbackCount", int64_t(0))) + 1;
    save_hotupdate_state_atomic(root, state);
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

void GodotCSXCoreClrHost::prepare_hotupdate_before_scene_load() {
    if (hotupdate_prepared_) return;
    if (Engine::get_singleton() != nullptr && Engine::get_singleton()->is_editor_hint()) {
        return;
    }
    hotupdate_prepared_ = true;

#ifdef _WIN32
    fs::path root = resolve_hotupdate_root();
    if (root.empty()) return;
    fs::path state_path = root / L"state.json";
    std::error_code ec;
    if (!fs::exists(state_path, ec)) return;

    std::vector<uint8_t> raw;
    if (!read_disk_file_bytes(state_path, raw) || raw.empty()) return;
    String json_text = String::utf8(reinterpret_cast<const char *>(raw.data()), static_cast<int64_t>(raw.size()));
    Variant parsed = JSON::parse_string(json_text);
    if (parsed.get_type() != Variant::DICTIONARY) return;
    Dictionary state = parsed;

    String active_slot = String(state.get("activeSlot", ""));
    int64_t failures = int64_t(state.get("consecutiveBootFailures", int64_t(0)));
    int64_t max_failures = int64_t(state.get("maxBootFailures", int64_t(3)));
    if (max_failures < 1) max_failures = 3;

    bool rolled_back = false;
    String rolled_from_ver;
    String rolled_from_slot;

    if (active_slot == "slot-a" || active_slot == "slot-b") {
        if (failures >= max_failures) {
            rolled_from_slot = active_slot;
            rolled_from_ver = String(state.get("activeVersion", ""));
            perform_rollback_on_state(root, state);
            rolled_back = true;
            active_slot = String(state.get("activeSlot", ""));
            failures = 0;
        } else {
            failures += 1;
            state["consecutiveBootFailures"] = failures;
            save_hotupdate_state_atomic(root, state);
        }
    }

    active_hotupdate_slot_ = active_slot;
    active_hotupdate_version_ = String(state.get("activeVersion", "1.0.0"));
    active_hotupdate_dll_path_ = String();
    active_hotupdate_pck_path_ = String();

    if (active_slot == "slot-a" || active_slot == "slot-b") {
        Dictionary slot_info = get_slot_dict(state, active_slot);
        String asm_file = String(slot_info.get("assemblyFile", "")).get_file();
        String pck_file = String(slot_info.get("patchPckFile", "")).get_file();

        fs::path slot_dir = root / utf8_string_to_path(active_slot);
        if (!pck_file.is_empty()) {
            fs::path pck_path = slot_dir / utf8_string_to_path(pck_file);
            if (fs::exists(pck_path, ec) && ProjectSettings::get_singleton() != nullptr) {
                String pck_utf8 = path_to_utf8_string(pck_path);
                if (ProjectSettings::get_singleton()->load_resource_pack(pck_utf8, true)) {
                    active_hotupdate_pck_path_ = pck_utf8;
                    UtilityFunctions::print(String("GODOTCSX_HOTUPDATE_PCK_MOUNT=PASS slot=") + active_slot + String(" file=") + pck_file);
                } else {
                    UtilityFunctions::printerr(String("GODOTCSX_HOTUPDATE_PCK_MOUNT=FAIL slot=") + active_slot + String(" file=") + pck_file);
                }
            }
        }
        if (!asm_file.is_empty()) {
            fs::path dll_path = slot_dir / utf8_string_to_path(asm_file);
            if (fs::exists(dll_path, ec)) {
                active_hotupdate_dll_path_ = path_to_utf8_string(dll_path);
            }
        }
    }

    UtilityFunctions::print(
        String("GODOTCSX_HOTUPDATE_BOOT slot=") + (active_hotupdate_slot_.is_empty() ? String("base") : active_hotupdate_slot_) +
        String(" version=") + active_hotupdate_version_ +
        String(" failures=") + String::num_int64(failures) +
        String(" max_failures=") + String::num_int64(max_failures) +
        String(" rolled_back=") + (rolled_back ? String("1") : String("0")) +
        (rolled_back ? (String(" from_version=") + rolled_from_ver + String(" from_slot=") + rolled_from_slot) : String("")));
#endif
}

bool GodotCSXCoreClrHost::rollback_hotupdate_after_load_failure() {
#ifdef _WIN32
    fs::path root = resolve_hotupdate_root();
    if (root.empty()) return false;
    fs::path state_path = root / L"state.json";
    std::vector<uint8_t> raw;
    if (!read_disk_file_bytes(state_path, raw) || raw.empty()) return false;
    Variant parsed = JSON::parse_string(String::utf8(reinterpret_cast<const char *>(raw.data()), static_cast<int64_t>(raw.size())));
    if (parsed.get_type() != Variant::DICTIONARY) return false;
    Dictionary state = parsed;
    perform_rollback_on_state(root, state);

    active_hotupdate_slot_ = String(state.get("activeSlot", ""));
    active_hotupdate_version_ = String(state.get("activeVersion", "1.0.0"));
    active_hotupdate_dll_path_ = String();
    active_hotupdate_pck_path_ = String();
    if (active_hotupdate_slot_ == "slot-a" || active_hotupdate_slot_ == "slot-b") {
        Dictionary slot_info = get_slot_dict(state, active_hotupdate_slot_);
        String asm_file = String(slot_info.get("assemblyFile", "")).get_file();
        fs::path dll_path = root / utf8_string_to_path(active_hotupdate_slot_) / utf8_string_to_path(asm_file);
        std::error_code ec;
        if (!asm_file.is_empty() && fs::exists(dll_path, ec)) {
            active_hotupdate_dll_path_ = path_to_utf8_string(dll_path);
        }
    }
    return true;
#else
    return false;
#endif
}

bool GodotCSXCoreClrHost::ensure_initialized() {
    if (initialized_) return true;
    if (init_attempted_) return false;

    // Hard guarantee: NEVER load CoreCLR inside the Godot Editor process!
    if (Engine::get_singleton() != nullptr && Engine::get_singleton()->is_editor_hint()) {
        return false;
    }

    prepare_hotupdate_before_scene_load();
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
    if (asm_res.is_empty() && active_hotupdate_dll_path_.is_empty()) {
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

    auto try_load_path = [&](const String &dll_path, const String &pdb_path, bool is_disk_abs) -> bool {
        PackedByteArray dll_bytes;
        PackedByteArray pdb_bytes;
#ifdef _WIN32
        if (is_disk_abs && !dll_path.is_empty()) {
            std::vector<uint8_t> raw;
            if (read_disk_file_bytes(utf8_string_to_path(dll_path), raw)) {
                dll_bytes.resize(static_cast<int64_t>(raw.size()));
                std::memcpy(dll_bytes.ptrw(), raw.data(), raw.size());
            }
        }
#endif
        if (dll_bytes.size() == 0 && !dll_path.is_empty()) {
            dll_bytes = FileAccess::get_file_as_bytes(dll_path);
        }
        if (dll_bytes.size() == 0) {
            return false;
        }
        if (!pdb_path.is_empty()) {
            pdb_bytes = FileAccess::get_file_as_bytes(pdb_path);
        }
        uint8_t ok = managed_exports_.load_user_assembly_bytes(
            dll_bytes.ptr(),
            static_cast<int32_t>(dll_bytes.size()),
            pdb_bytes.size() > 0 ? pdb_bytes.ptr() : nullptr,
            static_cast<int32_t>(pdb_bytes.size()));
        return ok != 0;
    };

    if (!active_hotupdate_dll_path_.is_empty()) {
        if (try_load_path(active_hotupdate_dll_path_, String(), true)) {
            UtilityFunctions::print(String("GODOTCSX_HOTUPDATE_ASSEMBLY_LOADED=PASS slot=") + active_hotupdate_slot_ + String(" version=") + active_hotupdate_version_);
            return true;
        }
        UtilityFunctions::printerr(String("[GodotCSX][HotUpdate] Failed to load active slot assembly; rolling back: ") + active_hotupdate_dll_path_);
        rollback_hotupdate_after_load_failure();
        if (!active_hotupdate_dll_path_.is_empty() && try_load_path(active_hotupdate_dll_path_, String(), true)) {
            UtilityFunctions::print(String("GODOTCSX_HOTUPDATE_ASSEMBLY_LOADED=ROLLBACK_PASS slot=") + active_hotupdate_slot_ + String(" version=") + active_hotupdate_version_);
            return true;
        }
    }

    String resolved_dll = resolve_file(asm_res);
    String resolved_pdb = resolve_file(pdb_res);
    if (!try_load_path(resolved_dll, resolved_pdb, false)) {
        UtilityFunctions::printerr(String("[GodotCSX] Failed to load user assembly from ") + asm_res);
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
    hotupdate_prepared_ = false;
    active_hotupdate_slot_ = String();
    active_hotupdate_version_ = String();
    active_hotupdate_dll_path_ = String();
    active_hotupdate_pck_path_ = String();
}

} // namespace godot
