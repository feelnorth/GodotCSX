#pragma once

#include "core/string/string_name.h"
#include "core/string/ustring.h"
#include "core/variant/variant.h"

#include <cstdint>
#include <string>
#include <unordered_map>
#include <vector>

struct GodotCSXWebExportMeta {
    StringName name;
    String clr_type;
    int32_t variant_type = 0;
    int32_t hint = 0;
    String hint_string;
    Variant default_value;
};

struct GodotCSXWebSignalArgMeta {
    String name;
    int32_t variant_type = 0;
};

struct GodotCSXWebSignalMeta {
    StringName name;
    std::vector<GodotCSXWebSignalArgMeta> arguments;
};

struct GodotCSXWebScriptMeta {
    String res_path;
    String full_type_name;
    String class_name;
    String base_type;
    bool is_tool = false;
    bool valid = false;
    std::vector<StringName> lifecycle_hooks;
    std::vector<StringName> methods;
    std::vector<GodotCSXWebExportMeta> exports;
    std::vector<GodotCSXWebSignalMeta> signals;
};

class GodotCSXWebMetadata {
public:
    static GodotCSXWebMetadata &instance();

    void refresh_if_needed(bool p_force = false);
    bool has_script(const String &p_res_path);
    bool get_script_meta(const String &p_res_path, GodotCSXWebScriptMeta &r_out_meta);
    String get_assembly_res_path();
    String get_pdb_res_path();
    String get_assembly_name();
    int32_t get_script_count();
    void clear();

private:
    GodotCSXWebMetadata() = default;
    static Variant parse_default_variant(int32_t p_variant_type, const Variant &p_json_val);

    bool loaded_once_ = false;
    uint64_t last_mtime_ = 0;
    String assembly_name_;
    String assembly_res_path_;
    String pdb_res_path_;
    std::unordered_map<std::string, GodotCSXWebScriptMeta> by_res_path_;
};
