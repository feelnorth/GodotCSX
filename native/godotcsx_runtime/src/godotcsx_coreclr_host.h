#pragma once

#include "godotcsx_bridge_abi.h"

#include <godot_cpp/variant/string.hpp>

#include <cstdint>

namespace godot {

class GodotCSXCoreClrHost {
public:
    static GodotCSXCoreClrHost &instance();

    bool ensure_initialized();
    void prepare_hotupdate_before_scene_load();
    bool is_initialized() const noexcept { return initialized_; }
    const GodotCSXManagedExports *exports() const noexcept { return initialized_ ? &managed_exports_ : nullptr; }

    bool check_and_apply_hmr();
    int64_t get_hmr_generation() const noexcept { return hmr_generation_; }

    void shutdown();

private:
    GodotCSXCoreClrHost() = default;
    bool load_initial_user_assembly();
    bool rollback_hotupdate_after_load_failure();

    bool initialized_ = false;
    bool init_attempted_ = false;
    bool hotupdate_prepared_ = false;
    String active_hotupdate_slot_;
    String active_hotupdate_version_;
    String active_hotupdate_dll_path_;
    String active_hotupdate_pck_path_;
    void *hostfxr_module_ = nullptr;
    void *hostfxr_context_ = nullptr;
    void *mono_domain_ = nullptr;
    GodotCSXManagedExports managed_exports_{};
    int64_t hmr_generation_ = 0;
    uint64_t last_hmr_mtime_ = 0;
};

} // namespace godot
