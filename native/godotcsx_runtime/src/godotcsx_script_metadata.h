#pragma once

#include <godot_cpp/variant/array.hpp>
#include <godot_cpp/variant/dictionary.hpp>
#include <godot_cpp/variant/string.hpp>
#include <godot_cpp/variant/string_name.hpp>
#include <godot_cpp/variant/typed_array.hpp>
#include <godot_cpp/variant/variant.hpp>

#include <cstdint>
#include <mutex>
#include <string>
#include <unordered_map>
#include <vector>

namespace godot {

struct GodotCSXExportMeta {
    StringName name;
    String clr_type;
    int32_t variant_type = Variant::NIL;
    int32_t hint = 0;
    String hint_string;
    Variant default_value;
};

struct GodotCSXSignalArgMeta {
    String name;
    int32_t variant_type = Variant::NIL;
};

struct GodotCSXSignalMeta {
    StringName name;
    std::vector<GodotCSXSignalArgMeta> arguments;
};

struct GodotCSXScriptMeta {
    String res_path;
    String full_type_name;
    String class_name;
    String base_type = "Node";
    bool is_tool = false;
    std::vector<StringName> lifecycle_hooks;
    std::vector<GodotCSXExportMeta> exports;
    std::vector<GodotCSXSignalMeta> signals;
    std::vector<StringName> methods;
    bool valid = false;
};

class GodotCSXMetadataStore {
public:
    static GodotCSXMetadataStore &instance();

    void refresh_if_needed(bool force = false);
    bool get_script_meta(const String &res_path, GodotCSXScriptMeta &out_meta);
    String get_assembly_res_path();
    String get_pdb_res_path();
    String get_assembly_name();
    int32_t get_script_count();
    void clear();

private:
    GodotCSXMetadataStore() = default;
    static Variant parse_default_variant(int32_t variant_type, const Variant &json_val);

    std::mutex mutex_;
    uint64_t last_mtime_ = 0;
    bool loaded_once_ = false;
    String assembly_name_;
    String assembly_res_path_;
    String pdb_res_path_;
    std::unordered_map<std::string, GodotCSXScriptMeta> by_res_path_;
};

} // namespace godot
