#include "godotcsx_script_metadata.h"

#include <godot_cpp/classes/file_access.hpp>
#include <godot_cpp/classes/json.hpp>
#include <godot_cpp/classes/os.hpp>
#include <godot_cpp/variant/color.hpp>
#include <godot_cpp/variant/node_path.hpp>
#include <godot_cpp/variant/rect2.hpp>
#include <godot_cpp/variant/vector2.hpp>
#include <godot_cpp/variant/vector2i.hpp>
#include <godot_cpp/variant/vector3.hpp>
#include <godot_cpp/variant/vector3i.hpp>
#include <godot_cpp/variant/vector4.hpp>

namespace godot {

static const char *METADATA_RES_PATH = "res://.godotcsx/scripts-metadata.json";

static std::string normalize_res_key(const String &path) {
    String clean = path.replace("\\", "/").strip_edges().to_lower();
    return std::string(clean.utf8().get_data());
}

GodotCSXMetadataStore &GodotCSXMetadataStore::instance() {
    static GodotCSXMetadataStore store;
    return store;
}

Variant GodotCSXMetadataStore::parse_default_variant(int32_t variant_type, const Variant &json_val) {
    if (json_val.get_type() == Variant::NIL) {
        switch (variant_type) {
            case Variant::BOOL: return Variant(false);
            case Variant::INT: return Variant(int64_t(0));
            case Variant::FLOAT: return Variant(0.0);
            case Variant::STRING: return Variant(String());
            case Variant::STRING_NAME: return Variant(StringName());
            case Variant::NODE_PATH: return Variant(NodePath());
            case Variant::VECTOR2: return Variant(Vector2(0, 0));
            case Variant::VECTOR2I: return Variant(Vector2i(0, 0));
            case Variant::RECT2: return Variant(Rect2());
            case Variant::VECTOR3: return Variant(Vector3(0, 0, 0));
            case Variant::VECTOR3I: return Variant(Vector3i(0, 0, 0));
            case Variant::VECTOR4: return Variant(Vector4(0, 0, 0, 0));
            case Variant::COLOR: return Variant(Color(1, 1, 1, 1));
            default: return Variant();
        }
    }

    switch (variant_type) {
        case Variant::BOOL:
            return Variant(bool(json_val));
        case Variant::INT:
            return Variant(int64_t(json_val));
        case Variant::FLOAT:
            return Variant(double(json_val));
        case Variant::STRING:
            return Variant(String(json_val));
        case Variant::STRING_NAME:
            return Variant(StringName(String(json_val)));
        case Variant::NODE_PATH:
            return Variant(NodePath(String(json_val)));
        case Variant::VECTOR2:
            if (json_val.get_type() == Variant::ARRAY) {
                Array a = json_val;
                if (a.size() >= 2) return Variant(Vector2(double(a[0]), double(a[1])));
            }
            return Variant(Vector2(0, 0));
        case Variant::VECTOR2I:
            if (json_val.get_type() == Variant::ARRAY) {
                Array a = json_val;
                if (a.size() >= 2) return Variant(Vector2i(int64_t(a[0]), int64_t(a[1])));
            }
            return Variant(Vector2i(0, 0));
        case Variant::RECT2:
            if (json_val.get_type() == Variant::ARRAY) {
                Array a = json_val;
                if (a.size() >= 4) return Variant(Rect2(double(a[0]), double(a[1]), double(a[2]), double(a[3])));
            }
            return Variant(Rect2());
        case Variant::VECTOR3:
            if (json_val.get_type() == Variant::ARRAY) {
                Array a = json_val;
                if (a.size() >= 3) return Variant(Vector3(double(a[0]), double(a[1]), double(a[2])));
            }
            return Variant(Vector3(0, 0, 0));
        case Variant::VECTOR3I:
            if (json_val.get_type() == Variant::ARRAY) {
                Array a = json_val;
                if (a.size() >= 3) return Variant(Vector3i(int64_t(a[0]), int64_t(a[1]), int64_t(a[2])));
            }
            return Variant(Vector3i(0, 0, 0));
        case Variant::VECTOR4:
            if (json_val.get_type() == Variant::ARRAY) {
                Array a = json_val;
                if (a.size() >= 4) return Variant(Vector4(double(a[0]), double(a[1]), double(a[2]), double(a[3])));
            }
            return Variant(Vector4(0, 0, 0, 0));
        case Variant::COLOR:
            if (json_val.get_type() == Variant::ARRAY) {
                Array a = json_val;
                if (a.size() >= 4) return Variant(Color(double(a[0]), double(a[1]), double(a[2]), double(a[3])));
                if (a.size() >= 3) return Variant(Color(double(a[0]), double(a[1]), double(a[2]), 1.0));
            }
            return Variant(Color(1, 1, 1, 1));
        case Variant::OBJECT:
            return Variant();
        default:
            return json_val;
    }
}

static String resolve_metadata_path() {
    if (FileAccess::file_exists(METADATA_RES_PATH)) {
        return String(METADATA_RES_PATH);
    }
    if (FileAccess::file_exists("res://godotcsx_android/scripts-metadata.json")) {
        return String("res://godotcsx_android/scripts-metadata.json");
    }
    if (OS::get_singleton() != nullptr) {
        String exe_dir = OS::get_singleton()->get_executable_path().get_base_dir();
        if (!exe_dir.is_empty()) {
            String p1 = exe_dir.path_join("runtime/scripts-metadata.json");
            if (FileAccess::file_exists(p1)) return p1;
            String p2 = exe_dir.path_join(".godotcsx/scripts-metadata.json");
            if (FileAccess::file_exists(p2)) return p2;
        }
    }
    return String();
}

void GodotCSXMetadataStore::refresh_if_needed(bool force) {
    std::lock_guard<std::mutex> lock(mutex_);
    String meta_path = resolve_metadata_path();
    if (meta_path.is_empty()) {
        return;
    }

    uint64_t mtime = FileAccess::get_modified_time(meta_path);
    if (!force && loaded_once_ && mtime == last_mtime_ && mtime != 0) {
        return;
    }

    String json_text = FileAccess::get_file_as_string(meta_path);
    if (json_text.is_empty()) {
        return;
    }

    Variant parsed = JSON::parse_string(json_text);
    if (parsed.get_type() != Variant::DICTIONARY) {
        return;
    }

    Dictionary root = parsed;
    assembly_name_ = String(root.get("assemblyName", ""));
    assembly_res_path_ = String(root.get("assemblyResPath", ""));
    pdb_res_path_ = String(root.get("pdbResPath", ""));

    by_res_path_.clear();
    Array scripts = root.get("scripts", Array());
    for (int i = 0; i < scripts.size(); i++) {
        if (scripts[i].get_type() != Variant::DICTIONARY) continue;
        Dictionary s = scripts[i];
        GodotCSXScriptMeta meta;
        meta.res_path = String(s.get("resPath", ""));
        meta.full_type_name = String(s.get("fullTypeName", ""));
        meta.class_name = String(s.get("className", ""));
        meta.base_type = String(s.get("baseType", "Node"));
        meta.is_tool = bool(s.get("isTool", false));
        meta.valid = !meta.res_path.is_empty();

        Array hooks = s.get("lifecycleHooks", Array());
        for (int h = 0; h < hooks.size(); h++) {
            meta.lifecycle_hooks.push_back(StringName(String(hooks[h])));
        }

        Array methods = s.get("methods", Array());
        for (int m = 0; m < methods.size(); m++) {
            meta.methods.push_back(StringName(String(methods[m])));
        }

        Array exports = s.get("exports", Array());
        for (int e = 0; e < exports.size(); e++) {
            if (exports[e].get_type() != Variant::DICTIONARY) continue;
            Dictionary ed = exports[e];
            GodotCSXExportMeta em;
            em.name = StringName(String(ed.get("name", "")));
            em.clr_type = String(ed.get("clrType", ""));
            em.variant_type = int32_t(int64_t(ed.get("variantType", 0)));
            em.hint = int32_t(int64_t(ed.get("hint", 0)));
            em.hint_string = String(ed.get("hintString", ""));
            em.default_value = parse_default_variant(em.variant_type, ed.get("defaultValue", Variant()));
            meta.exports.push_back(std::move(em));
        }

        Array signals = s.get("signals", Array());
        for (int g = 0; g < signals.size(); g++) {
            if (signals[g].get_type() != Variant::DICTIONARY) continue;
            Dictionary sd = signals[g];
            GodotCSXSignalMeta sm;
            sm.name = StringName(String(sd.get("name", "")));
            Array sargs = sd.get("arguments", Array());
            for (int a = 0; a < sargs.size(); a++) {
                if (sargs[a].get_type() != Variant::DICTIONARY) continue;
                Dictionary ad = sargs[a];
                GodotCSXSignalArgMeta sam;
                sam.name = String(ad.get("name", ""));
                sam.variant_type = int32_t(int64_t(ad.get("variantType", 0)));
                sm.arguments.push_back(std::move(sam));
            }
            meta.signals.push_back(std::move(sm));
        }

        if (meta.valid) {
            by_res_path_[normalize_res_key(meta.res_path)] = std::move(meta);
        }
    }

    last_mtime_ = mtime;
    loaded_once_ = true;
}

bool GodotCSXMetadataStore::get_script_meta(const String &res_path, GodotCSXScriptMeta &out_meta) {
    refresh_if_needed(false);
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = by_res_path_.find(normalize_res_key(res_path));
    if (it == by_res_path_.end()) {
        return false;
    }
    out_meta = it->second;
    return true;
}

String GodotCSXMetadataStore::get_assembly_res_path() {
    refresh_if_needed(false);
    std::lock_guard<std::mutex> lock(mutex_);
    return assembly_res_path_;
}

String GodotCSXMetadataStore::get_pdb_res_path() {
    refresh_if_needed(false);
    std::lock_guard<std::mutex> lock(mutex_);
    return pdb_res_path_;
}

String GodotCSXMetadataStore::get_assembly_name() {
    refresh_if_needed(false);
    std::lock_guard<std::mutex> lock(mutex_);
    return assembly_name_;
}

int32_t GodotCSXMetadataStore::get_script_count() {
    refresh_if_needed(false);
    std::lock_guard<std::mutex> lock(mutex_);
    return static_cast<int32_t>(by_res_path_.size());
}

void GodotCSXMetadataStore::clear() {
    std::lock_guard<std::mutex> lock(mutex_);
    by_res_path_.clear();
    loaded_once_ = false;
    last_mtime_ = 0;
}

} // namespace godot
