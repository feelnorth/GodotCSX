#include "godotcsx_web_hotupdate.h"

#include "core/config/project_settings.h"
#include "core/io/dir_access.h"
#include "core/io/file_access.h"
#include "core/io/json.h"
#include "core/string/print_string.h"

extern "C" {
int32_t godotcsx_full_hotupdate_sync_in(const char *p_root, int32_t p_root_len);
int32_t godotcsx_full_hotupdate_sync_out(const char *p_root, int32_t p_root_len);
}

namespace {

Dictionary web_get_slot_dict(const Dictionary &p_state, const String &p_slot_name) {
    Variant v;
    if (p_slot_name == "slot-a") v = p_state.get("slotA", Variant());
    else if (p_slot_name == "slot-b") v = p_state.get("slotB", Variant());
    if (v.get_type() == Variant::DICTIONARY) {
        return v;
    }
    return Dictionary();
}

bool web_save_state(const String &p_root, const Dictionary &p_state, String &r_saved_json) {
    DirAccess::make_dir_recursive_absolute(p_root);
    String json_text = JSON::stringify(p_state, "  ");
    String state_path = p_root.path_join("state.json");
    Ref<FileAccess> f = FileAccess::open(state_path, FileAccess::WRITE);
    if (f.is_null()) return false;
    f->store_string(json_text);
    f->flush();
    r_saved_json = json_text;
    return true;
}

void web_perform_rollback(const String &p_root, Dictionary &r_state, String &r_saved_json) {
    String failed_slot = String(r_state.get("activeSlot", ""));
    String failed_version = String(r_state.get("activeVersion", ""));
    String target_slot = String(r_state.get("lastHealthySlot", ""));
    String target_version = String(r_state.get("lastHealthyVersion", "1.0.0"));
    int64_t target_code = int64_t(r_state.get("lastHealthyVersionCode", int64_t(100)));

    if (target_slot == failed_slot) {
        target_slot = "";
        target_version = "1.0.0";
        target_code = 100;
    }
    if (!target_slot.is_empty()) {
        Dictionary sdict = web_get_slot_dict(r_state, target_slot);
        String asm_file = String(sdict.get("assemblyFile", "")).get_file();
        if (asm_file.is_empty() || !FileAccess::exists(p_root.path_join(target_slot).path_join(asm_file))) {
            target_slot = "";
            target_version = "1.0.0";
            target_code = 100;
        }
    }

    r_state["activeSlot"] = target_slot;
    r_state["activeVersion"] = target_version.is_empty() ? String("1.0.0") : target_version;
    r_state["activeVersionCode"] = target_code > 0 ? target_code : int64_t(100);
    r_state["consecutiveBootFailures"] = int64_t(0);
    r_state["healthy"] = true;
    r_state["rolledBackFromSlot"] = failed_slot;
    r_state["rolledBackFromVersion"] = failed_version;
    r_state["rollbackCount"] = int64_t(r_state.get("rollbackCount", int64_t(0))) + 1;
    web_save_state(p_root, r_state, r_saved_json);
}

} // namespace

GodotCSXWebHotUpdate &GodotCSXWebHotUpdate::instance() {
    static GodotCSXWebHotUpdate inst;
    return inst;
}

String GodotCSXWebHotUpdate::resolve_root_vfs_path() const {
    ProjectSettings *ps = ProjectSettings::get_singleton();
    if (!ps) return String("/userfs/godotcsx_hotupdate");
    String glob = ps->globalize_path("user://godotcsx_hotupdate");
    return glob.is_empty() ? String("/userfs/godotcsx_hotupdate") : glob;
}

void GodotCSXWebHotUpdate::sync_in_from_platform() {
    if (root_vfs_path_.is_empty()) root_vfs_path_ = resolve_root_vfs_path();
    DirAccess::make_dir_recursive_absolute(root_vfs_path_);
    CharString u8 = root_vfs_path_.utf8();
    godotcsx_full_hotupdate_sync_in(u8.get_data(), u8.length());
}

void GodotCSXWebHotUpdate::sync_out_to_platform() {
    if (root_vfs_path_.is_empty()) root_vfs_path_ = resolve_root_vfs_path();
    CharString u8 = root_vfs_path_.utf8();
    godotcsx_full_hotupdate_sync_out(u8.get_data(), u8.length());
}

void GodotCSXWebHotUpdate::prepare_before_scene_load() {
    if (prepared_) return;
    prepared_ = true;

    root_vfs_path_ = resolve_root_vfs_path();
    sync_in_from_platform();

    String state_path = root_vfs_path_.path_join("state.json");
    if (!FileAccess::exists(state_path)) {
        print_line("GODOTCSX_HOTUPDATE_BOOT slot=base version=1.0.0 failures=0 max_failures=3 rolled_back=0");
        return;
    }

    String json_text = FileAccess::get_file_as_string(state_path);
    last_flushed_state_json_ = json_text;
    Variant parsed = JSON::parse_string(json_text);
    if (parsed.get_type() != Variant::DICTIONARY) {
        print_line("GODOTCSX_HOTUPDATE_BOOT slot=base version=1.0.0 failures=0 max_failures=3 rolled_back=0");
        return;
    }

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
            web_perform_rollback(root_vfs_path_, state, last_flushed_state_json_);
            sync_out_to_platform();
            rolled_back = true;
            active_slot = String(state.get("activeSlot", ""));
            failures = 0;
        } else {
            failures += 1;
            state["consecutiveBootFailures"] = failures;
            web_save_state(root_vfs_path_, state, last_flushed_state_json_);
            sync_out_to_platform();
        }
    }

    active_slot_ = active_slot;
    active_version_ = String(state.get("activeVersion", "1.0.0"));
    active_dll_path_ = String();
    active_pck_path_ = String();

    if (active_slot_ == "slot-a" || active_slot_ == "slot-b") {
        Dictionary slot_info = web_get_slot_dict(state, active_slot_);
        String asm_file = String(slot_info.get("assemblyFile", "")).get_file();
        String pck_file = String(slot_info.get("patchPckFile", "")).get_file();

        String slot_dir = root_vfs_path_.path_join(active_slot_);
        if (!pck_file.is_empty()) {
            String pck_path = slot_dir.path_join(pck_file);
            if (FileAccess::exists(pck_path) && ProjectSettings::get_singleton()) {
                Variant mount_res = ProjectSettings::get_singleton()->call("load_resource_pack", pck_path, true, 0);
                if (mount_res.get_type() == Variant::BOOL && bool(mount_res)) {
                    active_pck_path_ = pck_path;
                    print_line(String("GODOTCSX_HOTUPDATE_PCK_MOUNT=PASS slot=") + active_slot_ + String(" file=") + pck_file);
                } else {
                    print_error(String("GODOTCSX_HOTUPDATE_PCK_MOUNT=FAIL slot=") + active_slot_ + String(" file=") + pck_file);
                }
            }
        }
        if (!asm_file.is_empty()) {
            String dll_path = slot_dir.path_join(asm_file);
            if (FileAccess::exists(dll_path)) {
                active_dll_path_ = dll_path;
            }
        }
    }

    print_line(
        String("GODOTCSX_HOTUPDATE_BOOT slot=") + (active_slot_.is_empty() ? String("base") : active_slot_) +
        String(" version=") + active_version_ +
        String(" failures=") + itos(failures) +
        String(" max_failures=") + itos(max_failures) +
        String(" rolled_back=") + (rolled_back ? String("1") : String("0")) +
        (rolled_back ? (String(" from_version=") + rolled_from_ver + String(" from_slot=") + rolled_from_slot) : String("")));
}

void GodotCSXWebHotUpdate::flush_if_changed(bool p_force) {
    if (root_vfs_path_.is_empty()) root_vfs_path_ = resolve_root_vfs_path();
    String state_path = root_vfs_path_.path_join("state.json");
    if (!FileAccess::exists(state_path)) {
        if (p_force && !last_flushed_state_json_.is_empty()) {
            last_flushed_state_json_ = String();
            sync_out_to_platform();
        }
        return;
    }
    String current = FileAccess::get_file_as_string(state_path);
    if (p_force || current != last_flushed_state_json_) {
        last_flushed_state_json_ = current;
        sync_out_to_platform();
    }
}

bool GodotCSXWebHotUpdate::rollback_after_load_failure() {
    if (root_vfs_path_.is_empty()) root_vfs_path_ = resolve_root_vfs_path();
    String state_path = root_vfs_path_.path_join("state.json");
    if (!FileAccess::exists(state_path)) return false;
    Variant parsed = JSON::parse_string(FileAccess::get_file_as_string(state_path));
    if (parsed.get_type() != Variant::DICTIONARY) return false;
    Dictionary state = parsed;
    web_perform_rollback(root_vfs_path_, state, last_flushed_state_json_);
    sync_out_to_platform();

    active_slot_ = String(state.get("activeSlot", ""));
    active_version_ = String(state.get("activeVersion", "1.0.0"));
    active_dll_path_ = String();
    active_pck_path_ = String();
    if (active_slot_ == "slot-a" || active_slot_ == "slot-b") {
        Dictionary slot_info = web_get_slot_dict(state, active_slot_);
        String asm_file = String(slot_info.get("assemblyFile", "")).get_file();
        String dll_path = root_vfs_path_.path_join(active_slot_).path_join(asm_file);
        if (!asm_file.is_empty() && FileAccess::exists(dll_path)) {
            active_dll_path_ = dll_path;
        }
    }
    return true;
}
