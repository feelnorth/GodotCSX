#pragma once

#include "core/string/ustring.h"

#include <cstdint>

class GodotCSXWebHotUpdate {
public:
    static GodotCSXWebHotUpdate &instance();

    void prepare_before_scene_load();
    void flush_if_changed(bool p_force = false);
    bool rollback_after_load_failure();

    String get_active_slot() const { return active_slot_; }
    String get_active_version() const { return active_version_; }
    String get_active_dll_path() const { return active_dll_path_; }
    String get_active_pck_path() const { return active_pck_path_; }

private:
    GodotCSXWebHotUpdate() = default;
    String resolve_root_vfs_path() const;
    void sync_in_from_platform();
    void sync_out_to_platform();

    bool prepared_ = false;
    String root_vfs_path_;
    String active_slot_;
    String active_version_ = "1.0.0";
    String active_dll_path_;
    String active_pck_path_;
    String last_flushed_state_json_;
};
