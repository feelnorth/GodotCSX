#include "godotcsx_coreclr_host.h"
#include "godotcsx_bridge_impl.h"
#include "godotcsx_script_instance.h"
#include "godotcsx_script_metadata.h"

#include <godot_cpp/classes/dir_access.hpp>
#include <godot_cpp/classes/engine.hpp>
#include <godot_cpp/classes/file_access.hpp>
#include <godot_cpp/classes/json.hpp>
#include <godot_cpp/classes/os.hpp>
#include <godot_cpp/classes/project_settings.hpp>
#include <godot_cpp/variant/packed_byte_array.hpp>
#include <godot_cpp/variant/utility_functions.hpp>

#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <string>
#include <vector>

#ifdef _WIN32
#include <windows.h>
#else
#include <dlfcn.h>
#include <unistd.h>
#endif

#if defined(__APPLE__)
#if defined(__has_include)
#if __has_include(<TargetConditionals.h>)
#include <TargetConditionals.h>
#endif
#endif
#if !defined(TARGET_OS_IPHONE) || !TARGET_OS_IPHONE
#include <mach-o/dyld.h>
#endif
#endif

#if (defined(__APPLE__) && defined(TARGET_OS_IPHONE) && TARGET_OS_IPHONE) || defined(GODOTCSX_FORCE_IOS_SYNTAX_CHECK)
#define GODOTCSX_IS_IOS 1
#else
#define GODOTCSX_IS_IOS 0
#endif

#if defined(__OHOS__)
#define GODOTCSX_IS_OHOS 1
#else
#define GODOTCSX_IS_OHOS 0
#endif

#if defined(__ANDROID__) || GODOTCSX_IS_IOS || GODOTCSX_IS_OHOS
#define GODOTCSX_USE_MONO_VM 1
#else
#define GODOTCSX_USE_MONO_VM 0
#endif

#if defined(_WIN32) || ((defined(__linux__) || defined(__APPLE__)) && !GODOTCSX_USE_MONO_VM)
#define GODOTCSX_USE_DESKTOP_CORECLR 1
#else
#define GODOTCSX_USE_DESKTOP_CORECLR 0
#endif

#if GODOTCSX_USE_MONO_VM
#ifdef __ANDROID__
#include <android/log.h>
#endif
#include <mono/jit/jit.h>
#include <mono/jit/mono-private-unstable.h>
#include <mono/metadata/assembly.h>
#include <mono/metadata/class.h>
#include <mono/metadata/image.h>
#include <mono/metadata/object.h>
#include <mono/utils/mono-publib.h>
#endif

namespace godot {

namespace {

namespace fs = std::filesystem;

void log_info(const String &msg) {
    UtilityFunctions::print(msg);
#ifdef __ANDROID__
    CharString u8 = msg.utf8();
    __android_log_print(ANDROID_LOG_INFO, "GodotCSX", "%s", u8.get_data());
#elif GODOTCSX_IS_OHOS
    CharString u8 = msg.utf8();
    std::fprintf(stdout, "[GodotCSX][OHOS] %s\n", u8.get_data());
#endif
}

void log_error(const String &msg) {
    UtilityFunctions::printerr(msg);
#ifdef __ANDROID__
    CharString u8 = msg.utf8();
    __android_log_print(ANDROID_LOG_ERROR, "GodotCSX", "%s", u8.get_data());
#elif GODOTCSX_IS_OHOS
    CharString u8 = msg.utf8();
    std::fprintf(stderr, "[GodotCSX][OHOS][ERR] %s\n", u8.get_data());
#endif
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
    if (len > 0 && data != nullptr) {
        ofs.write(reinterpret_cast<const char *>(data), static_cast<std::streamsize>(len));
    }
    return ofs.good();
}

#if GODOTCSX_USE_DESKTOP_CORECLR
#ifdef _WIN32
using char_t = wchar_t;
#define GODOTCSX_CALLTYPE __cdecl
#define GODOTCSX_STR(x) L##x
#else
using char_t = char;
#define GODOTCSX_CALLTYPE
#define GODOTCSX_STR(x) x
#endif
#define UNMANAGEDCALLERSONLY_METHOD ((const char_t *)-1)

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
#endif // GODOTCSX_USE_DESKTOP_CORECLR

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

    std::wstring env_csx = get_env_wstr(L"GODOTCSX_DOTNET_ROOT");
    if (!env_csx.empty()) candidates.push_back(fs::path(env_csx));
    std::wstring env_dotnet = get_env_wstr(L"DOTNET_ROOT");
    if (!env_dotnet.empty()) candidates.push_back(fs::path(env_dotnet));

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
        search_dirs.push_back(exe_dir / L"godotcsx_managed");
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

#else // POSIX / Android

fs::path utf8_string_to_path(const String &s) {
    if (s.is_empty()) return {};
    CharString u8 = s.utf8();
    return fs::path(std::string(u8.get_data(), static_cast<size_t>(u8.length())));
}

String path_to_utf8_string(const fs::path &p) {
    std::string u8 = p.string();
    if (u8.empty()) return String();
    return String::utf8(u8.data(), static_cast<int64_t>(u8.size()));
}

bool write_disk_file_atomic(const fs::path &p, const uint8_t *data, size_t len) {
    std::error_code ec;
    fs::create_directories(p.parent_path(), ec);
    fs::path tmp = p;
    tmp += ".tmp";
    if (!write_disk_file_bytes(tmp, data, len)) return false;
    if (std::rename(tmp.c_str(), p.c_str()) != 0) {
        fs::remove(p, ec);
        fs::rename(tmp, p, ec);
        return !ec;
    }
    return true;
}

fs::path resolve_hotupdate_root() {
    const char *env_dir = std::getenv("GODOTCSX_HOTUPDATE_DIR");
    if (env_dir != nullptr && env_dir[0] != '\0') {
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

#if GODOTCSX_USE_DESKTOP_CORECLR
fs::path get_current_module_dir() {
    Dl_info info{};
    if (dladdr(reinterpret_cast<void *>(&get_current_module_dir), &info) != 0 && info.dli_fname != nullptr) {
        return fs::path(info.dli_fname).parent_path();
    }
    return {};
}

fs::path get_exe_dir() {
#if defined(__APPLE__)
    uint32_t sz = 0;
    _NSGetExecutablePath(nullptr, &sz);
    if (sz > 0) {
        std::string buf(sz, '\0');
        if (_NSGetExecutablePath(buf.data(), &sz) == 0) {
            return fs::path(buf.c_str()).parent_path();
        }
    }
#elif defined(__linux__)
    char buf[4096]{};
    ssize_t len = readlink("/proc/self/exe", buf, sizeof(buf) - 1);
    if (len > 0) {
        buf[len] = '\0';
        return fs::path(buf).parent_path();
    }
#endif
    return {};
}

fs::path find_hostfxr_in_dotnet_root(const fs::path &dotnet_root) {
    if (dotnet_root.empty()) return {};
    fs::path fxr_dir = dotnet_root / "host" / "fxr";
    std::error_code ec;
    if (!fs::exists(fxr_dir, ec) || !fs::is_directory(fxr_dir, ec)) return {};

#if defined(__APPLE__)
    const char *lib_name = "libhostfxr.dylib";
#else
    const char *lib_name = "libhostfxr.so";
#endif

    std::vector<fs::path> versions;
    for (const auto &entry : fs::directory_iterator(fxr_dir, ec)) {
        if (entry.is_directory(ec)) {
            fs::path cand = entry.path() / lib_name;
            if (fs::exists(cand, ec)) {
                versions.push_back(cand);
            }
        }
    }
    if (versions.empty()) return {};
    std::sort(versions.begin(), versions.end());
    for (auto it = versions.rbegin(); it != versions.rend(); ++it) {
        std::string ver = it->parent_path().filename().string();
        if (ver.rfind("10.", 0) == 0) {
            return *it;
        }
    }
    return versions.back();
}

bool locate_dotnet_root_and_hostfxr(const fs::path &project_root, fs::path &out_dotnet_root, fs::path &out_hostfxr) {
    std::vector<fs::path> candidates;
    const fs::path exe_dir = get_exe_dir();
    const fs::path mod_dir = get_current_module_dir();

    if (!exe_dir.empty()) {
        candidates.push_back(exe_dir / "dotnet_runtime");
        candidates.push_back(exe_dir / "dotnet-runtime");
        candidates.push_back(exe_dir / "runtime" / "dotnet-runtime");
        candidates.push_back(exe_dir.parent_path() / "Resources" / "dotnet_runtime");
    }
    if (!mod_dir.empty()) {
        candidates.push_back(mod_dir / "dotnet_runtime");
        candidates.push_back(mod_dir / "dotnet-runtime");
        candidates.push_back(mod_dir.parent_path() / "dotnet_runtime");
    }
    if (!project_root.empty()) {
        candidates.push_back(project_root / "dotnet_runtime");
        candidates.push_back(project_root / "dotnet-runtime");
        candidates.push_back(project_root / ".godotcsx" / "dotnet-runtime");
    }

    const char *env_csx = std::getenv("GODOTCSX_DOTNET_ROOT");
    if (env_csx != nullptr && env_csx[0] != '\0') candidates.push_back(fs::path(env_csx));
    const char *env_dotnet = std::getenv("DOTNET_ROOT");
    if (env_dotnet != nullptr && env_dotnet[0] != '\0') candidates.push_back(fs::path(env_dotnet));

    candidates.push_back(fs::path("/usr/share/dotnet"));
    candidates.push_back(fs::path("/usr/local/share/dotnet"));
    const char *home = std::getenv("HOME");
    if (home != nullptr && home[0] != '\0') {
        candidates.push_back(fs::path(home) / ".dotnet");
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

bool locate_or_stage_runtime_dll(const fs::path &project_root, fs::path &out_dll, fs::path &out_cfg) {
    std::error_code ec;
    const fs::path exe_dir = get_exe_dir();
    const fs::path mod_dir = get_current_module_dir();

    std::vector<fs::path> search_dirs;
    if (!project_root.empty()) {
        search_dirs.push_back(project_root / ".godotcsx" / "bin");
        search_dirs.push_back(project_root / "godotcsx_managed");
        search_dirs.push_back(project_root / "addons" / "godotcsx_runtime" / "bin");
    }
    if (!exe_dir.empty()) {
        search_dirs.push_back(exe_dir / "godotcsx_managed");
        search_dirs.push_back(exe_dir.parent_path() / "Resources" / "godotcsx_managed");
        search_dirs.push_back(exe_dir / "runtime");
        search_dirs.push_back(exe_dir / ".godotcsx" / "bin");
        search_dirs.push_back(exe_dir);
    }
    if (!mod_dir.empty()) {
        search_dirs.push_back(mod_dir);
    }

    for (const auto &dir : search_dirs) {
        fs::path dll = dir / "GodotCSX.Runtime.dll";
        fs::path cfg = dir / "GodotCSX.Runtime.runtimeconfig.json";
        if (fs::exists(dll, ec) && fs::exists(cfg, ec)) {
            out_dll = dll;
            out_cfg = cfg;
            return true;
        }
    }

    const char *res_dll = "res://.godotcsx/bin/GodotCSX.Runtime.dll";
    const char *res_cfg = "res://.godotcsx/bin/GodotCSX.Runtime.runtimeconfig.json";
    if (FileAccess::file_exists(res_dll) && FileAccess::file_exists(res_cfg)) {
        PackedByteArray dll_bytes = FileAccess::get_file_as_bytes(res_dll);
        PackedByteArray cfg_bytes = FileAccess::get_file_as_bytes(res_cfg);
        if (dll_bytes.size() > 0 && cfg_bytes.size() > 0) {
            fs::path stage_dir = fs::temp_directory_path(ec) / ("godotcsx_rt_" + std::to_string(static_cast<long>(getpid())));
            fs::path dll = stage_dir / "GodotCSX.Runtime.dll";
            fs::path cfg = stage_dir / "GodotCSX.Runtime.runtimeconfig.json";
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
#endif // GODOTCSX_USE_DESKTOP_CORECLR

#endif // _WIN32

#if GODOTCSX_USE_MONO_VM
uint16_t read_u16_le(const uint8_t *p) {
    return static_cast<uint16_t>(p[0]) | (static_cast<uint16_t>(p[1]) << 8);
}

uint32_t read_u32_le(const uint8_t *p) {
    return static_cast<uint32_t>(p[0]) |
           (static_cast<uint32_t>(p[1]) << 8) |
           (static_cast<uint32_t>(p[2]) << 16) |
           (static_cast<uint32_t>(p[3]) << 24);
}

fs::path get_android_native_lib_dir() {
    Dl_info info{};
    if (dladdr(reinterpret_cast<void *>(&get_android_native_lib_dir), &info) != 0 && info.dli_fname != nullptr) {
        return fs::path(info.dli_fname).parent_path();
    }
    return {};
}

void log_mono_exception(const char *prefix, MonoObject *exc) {
    if (exc == nullptr) return;
    MonoObject *str_exc = nullptr;
    MonoString *s = mono_object_to_string(exc, &str_exc);
    if (s != nullptr) {
        char *utf8 = mono_string_to_utf8(s);
        if (utf8 != nullptr) {
            log_error(String(prefix) + String::utf8(utf8));
            mono_free(utf8);
            return;
        }
    }
    log_error(String(prefix) + String("<unknown MonoException>"));
}

bool stage_android_bcl_and_runtime(fs::path &out_bcl_dir, std::vector<fs::path> &out_tpa_files, fs::path &out_runtime_dll) {
    if (ProjectSettings::get_singleton() == nullptr) {
        log_error("[GodotCSX][Android] ProjectSettings singleton unavailable.");
        return false;
    }
    String user_bcl = ProjectSettings::get_singleton()->globalize_path("user://godotcsx_android_bcl");
    if (user_bcl.is_empty()) {
        log_error("[GodotCSX][Android] Unable to resolve user://godotcsx_android_bcl.");
        return false;
    }

    out_bcl_dir = utf8_string_to_path(user_bcl);
    std::error_code ec;
    fs::create_directories(out_bcl_dir, ec);
    out_tpa_files.clear();

    // Option A: Compressed GCSX BCL bundle (Android / iOS / HarmonyOS NEXT non-dot or .godotcsx dir)
    const char *bundle_candidates[] = {
        "res://godotcsx_android/bcl-bundle.gz",
        "res://godotcsx_ios_managed/bcl-bundle.gz",
        "res://godotcsx/bcl-bundle.gz",
        "res://.godotcsx/android-bcl/bcl-bundle.gz",
        "res://.godotcsx/runtime/bcl-bundle.gz",
    };

    const char *runtime_dll_candidates[] = {
        "res://godotcsx_android/GodotCSX.Runtime.dll",
        "res://godotcsx_ios_managed/GodotCSX.Runtime.dll",
        "res://godotcsx/GodotCSX.Runtime.dll",
        "res://.godotcsx/bin/GodotCSX.Runtime.dll",
    };

    for (const char *bundle_res : bundle_candidates) {
        if (!FileAccess::file_exists(bundle_res)) continue;
        PackedByteArray compressed = FileAccess::get_file_as_bytes(bundle_res);
        if (compressed.size() <= 0) continue;

        PackedByteArray raw = compressed.decompress_dynamic(-1, FileAccess::COMPRESSION_GZIP);
        if (raw.size() < 8) {
            log_error(String("[GodotCSX][Android] Failed to gunzip BCL bundle: ") + bundle_res);
            return false;
        }
        const uint8_t *ptr = raw.ptr();
        const int64_t total = raw.size();
        if (ptr[0] != 'G' || ptr[1] != 'C' || ptr[2] != 'S' || ptr[3] != 'X') {
            log_error("[GodotCSX][Android] Invalid GCSX magic in BCL bundle.");
            return false;
        }

        const uint32_t file_count = read_u32_le(ptr + 4);
        int64_t offset = 8;
        for (uint32_t i = 0; i < file_count; ++i) {
            if (offset + 2 > total) return false;
            const uint16_t name_len = read_u16_le(ptr + offset);
            offset += 2;
            if (offset + name_len + 4 > total) return false;
            std::string fname(reinterpret_cast<const char *>(ptr + offset), name_len);
            offset += name_len;
            const uint32_t data_len = read_u32_le(ptr + offset);
            offset += 4;
            if (offset + static_cast<int64_t>(data_len) > total) return false;

            fs::path dst = out_bcl_dir / fname;
            if (!write_disk_file_bytes(dst, ptr + offset, data_len)) {
                log_error(String("[GodotCSX][Android] Failed writing BCL assembly: ") + String::utf8(fname.c_str()));
                return false;
            }
            out_tpa_files.push_back(dst);
            if (fname == "GodotCSX.Runtime.dll") {
                out_runtime_dll = dst;
            }
            offset += static_cast<int64_t>(data_len);
        }

        // Also ensure GodotCSX.Runtime.dll is present if shipped outside the bundle
        if (out_runtime_dll.empty()) {
            for (const char *rt_res : runtime_dll_candidates) {
                if (!FileAccess::file_exists(rt_res)) continue;
                PackedByteArray rt_bytes = FileAccess::get_file_as_bytes(rt_res);
                if (rt_bytes.size() > 0) {
                    out_runtime_dll = out_bcl_dir / "GodotCSX.Runtime.dll";
                    if (!write_disk_file_bytes(out_runtime_dll, rt_bytes.ptr(), static_cast<size_t>(rt_bytes.size()))) {
                        return false;
                    }
                    out_tpa_files.push_back(out_runtime_dll);
                    break;
                }
            }
        }

        log_info(String("GODOTCSX_ANDROID_BCL_BUNDLE=PASS count=") + String::num_int64(static_cast<int64_t>(out_tpa_files.size())));
        return !out_tpa_files.empty() && !out_runtime_dll.empty();
    }

    // Option B: Loose BCL assemblies under res://.godotcsx/android-bcl/ + res://.godotcsx/bin/GodotCSX.Runtime.dll
    const char *loose_dir = "res://.godotcsx/android-bcl";
    Ref<DirAccess> dir = DirAccess::open(loose_dir);
    if (dir.is_valid()) {
        PackedStringArray files = dir->get_files();
        files.sort();
        for (int i = 0; i < files.size(); ++i) {
            String f = files[i];
            if (!f.ends_with(".dll")) continue;
            PackedByteArray bytes = FileAccess::get_file_as_bytes(String(loose_dir).path_join(f));
            if (bytes.size() <= 0) continue;
            CharString u8 = f.utf8();
            fs::path dst = out_bcl_dir / std::string(u8.get_data(), static_cast<size_t>(u8.length()));
            if (!write_disk_file_bytes(dst, bytes.ptr(), static_cast<size_t>(bytes.size()))) {
                return false;
            }
            out_tpa_files.push_back(dst);
            if (f == "GodotCSX.Runtime.dll") {
                out_runtime_dll = dst;
            }
        }
    }

    if (out_runtime_dll.empty()) {
        for (const char *rt_res : runtime_dll_candidates) {
            if (!FileAccess::file_exists(rt_res)) continue;
            PackedByteArray rt_bytes = FileAccess::get_file_as_bytes(rt_res);
            if (rt_bytes.size() > 0) {
                out_runtime_dll = out_bcl_dir / "GodotCSX.Runtime.dll";
                if (!write_disk_file_bytes(out_runtime_dll, rt_bytes.ptr(), static_cast<size_t>(rt_bytes.size()))) {
                    return false;
                }
                out_tpa_files.push_back(out_runtime_dll);
                break;
            }
        }
    }

    log_info(String("GODOTCSX_ANDROID_BCL_LOOSE=PASS count=") + String::num_int64(static_cast<int64_t>(out_tpa_files.size())));
    return !out_tpa_files.empty() && !out_runtime_dll.empty();
}
#endif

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
    return write_disk_file_atomic(
        root / "state.json",
        reinterpret_cast<const uint8_t *>(u8.get_data()),
        static_cast<size_t>(u8.length()));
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

    fs::path root = resolve_hotupdate_root();
    if (root.empty()) return;
    fs::path state_path = root / "state.json";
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
                    log_info(String("GODOTCSX_HOTUPDATE_PCK_MOUNT=PASS slot=") + active_slot + String(" file=") + pck_file);
                } else {
                    log_error(String("GODOTCSX_HOTUPDATE_PCK_MOUNT=FAIL slot=") + active_slot + String(" file=") + pck_file);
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

    log_info(
        String("GODOTCSX_HOTUPDATE_BOOT slot=") + (active_hotupdate_slot_.is_empty() ? String("base") : active_hotupdate_slot_) +
        String(" version=") + active_hotupdate_version_ +
        String(" failures=") + String::num_int64(failures) +
        String(" max_failures=") + String::num_int64(max_failures) +
        String(" rolled_back=") + (rolled_back ? String("1") : String("0")) +
        (rolled_back ? (String(" from_version=") + rolled_from_ver + String(" from_slot=") + rolled_from_slot) : String("")));
}

bool GodotCSXCoreClrHost::rollback_hotupdate_after_load_failure() {
    fs::path root = resolve_hotupdate_root();
    if (root.empty()) return false;
    fs::path state_path = root / "state.json";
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
}

bool GodotCSXCoreClrHost::ensure_initialized() {
    if (initialized_) return true;
    if (init_attempted_) return false;

    // Hard guarantee: NEVER load CoreCLR/Mono inside the Godot Editor process!
    if (Engine::get_singleton() != nullptr && Engine::get_singleton()->is_editor_hint()) {
        return false;
    }

    prepare_hotupdate_before_scene_load();
    init_attempted_ = true;

#if GODOTCSX_USE_DESKTOP_CORECLR
    fs::path project_root;
    if (ProjectSettings::get_singleton() != nullptr) {
        String root_str = ProjectSettings::get_singleton()->globalize_path("res://");
        if (!root_str.is_empty()) {
            project_root = utf8_string_to_path(root_str);
        }
    }

    fs::path dotnet_root;
    fs::path hostfxr_path;
    if (!locate_dotnet_root_and_hostfxr(project_root, dotnet_root, hostfxr_path)) {
        log_error("[GodotCSX] Failed to locate .NET 10 hostfxr library. Set GODOTCSX_DOTNET_ROOT or bundle dotnet_runtime/.");
        return false;
    }

    fs::path runtime_dll;
    fs::path runtime_cfg;
    if (!locate_or_stage_runtime_dll(project_root, runtime_dll, runtime_cfg)) {
        log_error("[GodotCSX] Failed to locate GodotCSX.Runtime.dll + GodotCSX.Runtime.runtimeconfig.json.");
        return false;
    }

#ifdef _WIN32
    HMODULE fxr_mod = LoadLibraryW(hostfxr_path.c_str());
    if (fxr_mod == nullptr) {
        log_error("[GodotCSX] LoadLibraryW(hostfxr.dll) failed.");
        return false;
    }
    hostfxr_module_ = fxr_mod;

    auto init_for_cfg = reinterpret_cast<hostfxr_initialize_for_runtime_config_fn>(
        GetProcAddress(fxr_mod, "hostfxr_initialize_for_runtime_config"));
    auto get_delegate = reinterpret_cast<hostfxr_get_runtime_delegate_fn>(
        GetProcAddress(fxr_mod, "hostfxr_get_runtime_delegate"));
    auto close_fn = reinterpret_cast<hostfxr_close_fn>(
        GetProcAddress(fxr_mod, "hostfxr_close"));
#else
    void *fxr_mod = dlopen(hostfxr_path.c_str(), RTLD_LAZY | RTLD_LOCAL);
    if (fxr_mod == nullptr) {
        const char *dl_err = dlerror();
        log_error(String("[GodotCSX] dlopen(libhostfxr) failed: ") + String::utf8(dl_err ? dl_err : "unknown"));
        return false;
    }
    hostfxr_module_ = fxr_mod;

    auto init_for_cfg = reinterpret_cast<hostfxr_initialize_for_runtime_config_fn>(
        dlsym(fxr_mod, "hostfxr_initialize_for_runtime_config"));
    auto get_delegate = reinterpret_cast<hostfxr_get_runtime_delegate_fn>(
        dlsym(fxr_mod, "hostfxr_get_runtime_delegate"));
    auto close_fn = reinterpret_cast<hostfxr_close_fn>(
        dlsym(fxr_mod, "hostfxr_close"));
#endif

    if (init_for_cfg == nullptr || get_delegate == nullptr || close_fn == nullptr) {
        log_error("[GodotCSX] Missing hostfxr entry points.");
        return false;
    }

    hostfxr_initialize_parameters params{};
    params.size = sizeof(hostfxr_initialize_parameters);
    params.host_path = runtime_dll.c_str();
    params.dotnet_root = dotnet_root.c_str();

    hostfxr_handle cxt = nullptr;
    int32_t rc = init_for_cfg(runtime_cfg.c_str(), &params, &cxt);
    if (rc < 0 || cxt == nullptr) {
        log_error(String("[GodotCSX] hostfxr_initialize_for_runtime_config failed rc=") + String::num_int64(rc));
        return false;
    }
    hostfxr_context_ = cxt;

    void *load_asm_raw = nullptr;
    rc = get_delegate(cxt, hdt_load_assembly_and_get_function_pointer, &load_asm_raw);
    if (rc != 0 || load_asm_raw == nullptr) {
        log_error(String("[GodotCSX] hostfxr_get_runtime_delegate failed rc=") + String::num_int64(rc));
        return false;
    }

    auto load_asm_fn = reinterpret_cast<load_assembly_and_get_function_pointer_fn>(load_asm_raw);
    void *init_entry_raw = nullptr;
    rc = load_asm_fn(
        runtime_dll.c_str(),
        GODOTCSX_STR("GodotCSX.Runtime.NativeHostEntry, GodotCSX.Runtime"),
        GODOTCSX_STR("Initialize"),
        UNMANAGEDCALLERSONLY_METHOD,
        nullptr,
        &init_entry_raw);

    if (rc != 0 || init_entry_raw == nullptr) {
        log_error(String("[GodotCSX] Failed to resolve NativeHostEntry.Initialize rc=") + String::num_int64(rc));
        return false;
    }

    auto managed_init = reinterpret_cast<GodotCSXManagedInitFn>(init_entry_raw);
    managed_exports_ = {};
    rc = managed_init(godotcsx_get_bridge_api(), &managed_exports_);
    if (rc != 0 || managed_exports_.load_user_assembly_bytes == nullptr) {
        log_error(String("[GodotCSX] NativeHostEntry.Initialize returned error rc=") + String::num_int64(rc));
        return false;
    }

    godotcsx_set_active_managed_exports(&managed_exports_);
    initialized_ = true;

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
        log_error("[GodotCSX] Warning: CoreCLR booted, but initial user assembly could not be loaded.");
    }
    return true;

#elif defined(__ANDROID__) || GODOTCSX_IS_IOS || GODOTCSX_IS_OHOS
    setenv("DOTNET_SYSTEM_GLOBALIZATION_INVARIANT", "1", 1);

    fs::path bcl_dir;
    std::vector<fs::path> tpa_files;
    fs::path runtime_dll;
    if (!stage_android_bcl_and_runtime(bcl_dir, tpa_files, runtime_dll)) {
        log_error("GODOTCSX_MONO_VM_BOOT=FAIL_STAGE_BCL");
        return false;
    }

    std::string tpa_list;
    for (size_t i = 0; i < tpa_files.size(); ++i) {
        if (i > 0) tpa_list.push_back(':');
        tpa_list += tpa_files[i].string();
    }
    std::string bcl_dir_str = bcl_dir.string();
    fs::path native_lib_dir = get_android_native_lib_dir();
    std::string native_lib_dir_str = native_lib_dir.empty() ? bcl_dir_str : native_lib_dir.string();

    const char *prop_keys[] = {
        "TRUSTED_PLATFORM_ASSEMBLIES",
        "APP_PATHS",
        "APP_CONTEXT_BASE_DIRECTORY",
        "NATIVE_DLL_SEARCH_DIRECTORIES",
        "System.Globalization.Invariant",
    };
    const char *prop_values[] = {
        tpa_list.c_str(),
        bcl_dir_str.c_str(),
        bcl_dir_str.c_str(),
        native_lib_dir_str.c_str(),
        "true",
    };

#if GODOTCSX_IS_IOS || GODOTCSX_IS_OHOS
    // Strictly enforce interpreter-only mode (no runtime JIT RWX pages) for App Store & HarmonyOS NEXT compliance,
    // while preserving unrestricted dynamic C# .dll HotUpdate!
    mono_jit_set_aot_mode(MONO_AOT_MODE_INTERP_ONLY);
#endif

    int vm_rc = monovm_initialize(5, prop_keys, prop_values);
    if (vm_rc != 0) {
        log_error(String("GODOTCSX_MONO_VM_BOOT=FAIL_MONOVM_INIT rc=") + String::num_int64(vm_rc));
        return false;
    }

    mono_set_assemblies_path(bcl_dir_str.c_str());
    MonoDomain *domain = mono_jit_init_version("GodotCSX", "v4.0.30319");
    if (domain == nullptr) {
        log_error("GODOTCSX_MONO_VM_BOOT=FAIL_JIT_INIT");
        return false;
    }
    mono_domain_ = domain;

    MonoImageOpenStatus open_status = MONO_IMAGE_OK;
    std::string rt_dll_str = runtime_dll.string();
    MonoAssembly *rt_asm = mono_assembly_open_full(rt_dll_str.c_str(), &open_status, 0);
    if (rt_asm == nullptr || open_status != MONO_IMAGE_OK) {
        log_error(String("GODOTCSX_MONO_VM_BOOT=FAIL_OPEN_RUNTIME status=") + String::num_int64(static_cast<int64_t>(open_status)));
        return false;
    }

    MonoImage *rt_img = mono_assembly_get_image(rt_asm);
    MonoClass *entry_cls = rt_img ? mono_class_from_name(rt_img, "GodotCSX.Runtime", "NativeHostEntry") : nullptr;
    MonoMethod *init_fn = entry_cls ? mono_class_get_method_from_name(entry_cls, "InitializeFromMono", 2) : nullptr;
    if (init_fn == nullptr) {
        log_error("GODOTCSX_MONO_VM_BOOT=FAIL_MISSING_INITIALIZE_FROM_MONO");
        return false;
    }

    managed_exports_ = {};
    intptr_t arg0 = reinterpret_cast<intptr_t>(godotcsx_get_bridge_api());
    intptr_t arg1 = reinterpret_cast<intptr_t>(&managed_exports_);
    void *invoke_args[] = { &arg0, &arg1 };
    MonoObject *exc = nullptr;
    MonoObject *ret = mono_runtime_invoke(init_fn, nullptr, invoke_args, &exc);
    if (exc != nullptr) {
        log_mono_exception("GODOTCSX_MONO_VM_BOOT=FAIL_INIT_EXCEPTION ", exc);
        return false;
    }

    int32_t rc = ret != nullptr ? *static_cast<int32_t *>(mono_object_unbox(ret)) : -1;
    if (rc != 0 || managed_exports_.load_user_assembly_bytes == nullptr) {
        log_error(String("GODOTCSX_MONO_VM_BOOT=FAIL_INIT_RC rc=") + String::num_int64(rc));
        return false;
    }

    godotcsx_set_active_managed_exports(&managed_exports_);
    initialized_ = true;
#if GODOTCSX_IS_OHOS
    log_info("GODOTCSX_OHOS_MONO_INTERP_BOOT=PASS aot_mode=MONO_AOT_MODE_INTERP_ONLY");
#elif GODOTCSX_IS_IOS
    log_info("GODOTCSX_IOS_MONO_INTERP_BOOT=PASS aot_mode=MONO_AOT_MODE_INTERP_ONLY");
#else
    log_info("GODOTCSX_ANDROID_MONO_BOOT=PASS");
#endif

    if (!load_initial_user_assembly()) {
        log_error("[GodotCSX][MonoVM] Warning: MonoVM booted, but initial user assembly could not be loaded.");
    }
    return true;

#else
    log_error("[GodotCSX] Unsupported native host platform.");
    return false;
#endif
}

bool GodotCSXCoreClrHost::load_initial_user_assembly() {
    if (!initialized_ || managed_exports_.load_user_assembly_bytes == nullptr) return false;
    String asm_res = GodotCSXMetadataStore::instance().get_assembly_res_path();
    String pdb_res = GodotCSXMetadataStore::instance().get_pdb_res_path();
    if (asm_res.is_empty() && active_hotupdate_dll_path_.is_empty()) {
        log_error("[GodotCSX] scripts-metadata.json missing assemblyResPath.");
        return false;
    }

    auto resolve_file = [](const String &res_path) -> String {
        if (res_path.is_empty()) return String();
        if (FileAccess::file_exists(res_path)) return res_path;
        String fname = res_path.get_file();
        String android_res = String("res://godotcsx_android/").path_join(fname);
        if (FileAccess::file_exists(android_res)) return android_res;
        if (OS::get_singleton() != nullptr) {
            String exe_dir = OS::get_singleton()->get_executable_path().get_base_dir();
            if (!exe_dir.is_empty()) {
                String p0 = exe_dir.path_join("godotcsx_managed").path_join(fname);
                if (FileAccess::file_exists(p0)) return p0;
                String p0mac = exe_dir.get_base_dir().path_join("Resources/godotcsx_managed").path_join(fname);
                if (FileAccess::file_exists(p0mac)) return p0mac;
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
        if (is_disk_abs && !dll_path.is_empty()) {
            std::vector<uint8_t> raw;
            if (read_disk_file_bytes(utf8_string_to_path(dll_path), raw)) {
                dll_bytes.resize(static_cast<int64_t>(raw.size()));
                std::memcpy(dll_bytes.ptrw(), raw.data(), raw.size());
            }
        }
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
            log_info(String("GODOTCSX_HOTUPDATE_ASSEMBLY_LOADED=PASS slot=") + active_hotupdate_slot_ + String(" version=") + active_hotupdate_version_);
            return true;
        }
        log_error(String("[GodotCSX][HotUpdate] Failed to load active slot assembly; rolling back: ") + active_hotupdate_dll_path_);
        rollback_hotupdate_after_load_failure();
        if (!active_hotupdate_dll_path_.is_empty() && try_load_path(active_hotupdate_dll_path_, String(), true)) {
            log_info(String("GODOTCSX_HOTUPDATE_ASSEMBLY_LOADED=ROLLBACK_PASS slot=") + active_hotupdate_slot_ + String(" version=") + active_hotupdate_version_);
            return true;
        }
    }

    String resolved_dll = resolve_file(asm_res);
    String resolved_pdb = resolve_file(pdb_res);
    if (!try_load_path(resolved_dll, resolved_pdb, false)) {
        log_error(String("[GodotCSX] Failed to load user assembly from ") + asm_res);
        return false;
    }
    return true;
}

bool GodotCSXCoreClrHost::check_and_apply_hmr() {
    if (!initialized_ || managed_exports_.hmr_reload_assembly_bytes == nullptr) return false;
    if (Engine::get_singleton() != nullptr && Engine::get_singleton()->is_editor_hint()) return false;

    const char *hmr_res = "res://.godotcsx/hmr-trigger.json";
    if (!FileAccess::file_exists(hmr_res)) return false;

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

    if (ProjectSettings::get_singleton() != nullptr) {
        String abs_dll = ProjectSettings::get_singleton()->globalize_path(asm_path);
        std::vector<uint8_t> raw;
        if (read_disk_file_bytes(utf8_string_to_path(abs_dll), raw)) {
            dll_bytes.resize(static_cast<int64_t>(raw.size()));
            std::memcpy(dll_bytes.ptrw(), raw.data(), raw.size());
        }
        if (!pdb_path.is_empty()) {
            String abs_pdb = ProjectSettings::get_singleton()->globalize_path(pdb_path);
            std::vector<uint8_t> rawp;
            if (read_disk_file_bytes(utf8_string_to_path(abs_pdb), rawp)) {
                pdb_bytes.resize(static_cast<int64_t>(rawp.size()));
                std::memcpy(pdb_bytes.ptrw(), rawp.data(), rawp.size());
            }
        }
    }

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
        log_error(String("[GodotCSX][HMR] Reload failed for generation=") + String::num_int64(gen));
        return false;
    }

    GodotCSXMetadataStore::instance().refresh_if_needed(true);
    int32_t refreshed = GodotCSXScriptInstance::refresh_all_handles_after_hmr();
    hmr_generation_ = gen;
    last_hmr_mtime_ = mtime;

    log_info(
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
#if GODOTCSX_USE_DESKTOP_CORECLR
    if (hostfxr_module_ != nullptr && hostfxr_context_ != nullptr) {
#ifdef _WIN32
        auto close_fn = reinterpret_cast<hostfxr_close_fn>(
            GetProcAddress(static_cast<HMODULE>(hostfxr_module_), "hostfxr_close"));
#else
        auto close_fn = reinterpret_cast<hostfxr_close_fn>(
            dlsym(hostfxr_module_, "hostfxr_close"));
#endif
        if (close_fn != nullptr) {
            close_fn(hostfxr_context_);
        }
        hostfxr_context_ = nullptr;
    }
#elif GODOTCSX_USE_MONO_VM
    if (mono_domain_ != nullptr) {
        mono_jit_cleanup(static_cast<MonoDomain *>(mono_domain_));
        mono_domain_ = nullptr;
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
