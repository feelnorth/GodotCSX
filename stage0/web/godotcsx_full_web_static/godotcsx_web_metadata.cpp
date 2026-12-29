#include "godotcsx_web_metadata.h"

#include "core/io/file_access.h"
#include "core/io/json.h"
#include "core/math/color.h"
#include "core/math/rect2.h"
#include "core/math/vector2.h"
#include "core/math/vector2i.h"
#include "core/math/vector3.h"
#include "core/math/vector3i.h"
#include "core/math/vector4.h"
#include "core/string/node_path.h"

namespace {

const char *WEB_METADATA_RES_PATH = "res://.godotcsx/scripts-metadata.json";

std::string normalize_res_key(const String &p_path) {
    String clean = p_path.replace("\\", "/").strip_edges().to_lower();
    return std::string(clean.utf8().get_data());
}

} // namespace

GodotCSXWebMetadata &GodotCSXWebMetadata::instance() {
    static GodotCSXWebMetadata store;
    return store;
}

Variant GodotCSXWebMetadata::parse_default_variant(int32_t p_variant_type, const Variant &p_json_val) {
    if (p_json_val.get_type() == Variant::NIL) {
        switch (p_variant_type) {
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

    switch (p_variant_type) {
        case Variant::BOOL: return Variant(bool(p_json_val));
        case Variant::INT: return Variant(int64_t(p_json_val));
        case Variant::FLOAT: return Variant(double(p_json_val));
        case Variant::STRING: return Variant(String(p_json_val));
        case Variant::STRING_NAME: return Variant(StringName(String(p_json_val)));
        case Variant::NODE_PATH: return Variant(NodePath(String(p_json_val)));
        case Variant::VECTOR2:
            if (p_json_val.get_type() == Variant::ARRAY) {
                Array a = p_json_val;
                if (a.size() >= 2) return Variant(Vector2(double(a[0]), double(a[1])));
            }
            return Variant(Vector2(0, 0));
        case Variant::VECTOR2I:
            if (p_json_val.get_type() == Variant::ARRAY) {
                Array a = p_json_val;
                if (a.size() >= 2) return Variant(Vector2i(int64_t(a[0]), int64_t(a[1])));
            }
            return Variant(Vector2i(0, 0));
        case Variant::RECT2:
            if (p_json_val.get_type() == Variant::ARRAY) {
                Array a = p_json_val;
                if (a.size() >= 4) return Variant(Rect2(double(a[0]), double(a[1]), double(a[2]), double(a[3])));
            }
            return Variant(Rect2());
        case Variant::VECTOR3:
            if (p_json_val.get_type() == Variant::ARRAY) {
                Array a = p_json_val;
                if (a.size() >= 3) return Variant(Vector3(double(a[0]), double(a[1]), double(a[2])));
            }
            return Variant(Vector3(0, 0, 0));
        case Variant::VECTOR3I:
            if (p_json_val.get_type() == Variant::ARRAY) {
                Array a = p_json_val;
                if (a.size() >= 3) return Variant(Vector3i(int64_t(a[0]), int64_t(a[1]), int64_t(a[2])));
            }
            return Variant(Vector3i(0, 0, 0));
        case Variant::VECTOR4:
            if (p_json_val.get_type() == Variant::ARRAY) {
                Array a = p_json_val;
                if (a.size() >= 4) return Variant(Vector4(double(a[0]), double(a[1]), double(a[2]), double(a[3])));
            }
            return Variant(Vector4(0, 0, 0, 0));
        case Variant::COLOR:
            if (p_json_val.get_type() == Variant::ARRAY) {
                Array a = p_json_val;
                if (a.size() >= 4) return Variant(Color(double(a[0]), double(a[1]), double(a[2]), double(a[3])));
                if (a.size() >= 3) return Variant(Color(double(a[0]), double(a[1]), double(a[2]), 1.0));
            }
            return Variant(Color(1, 1, 1, 1));
        case Variant::OBJECT:
            return Variant();
        default:
            return p_json_val;
    }
}

void GodotCSXWebMetadata::refresh_if_needed(bool p_force) {
    if (!FileAccess::exists(WEB_METADATA_RES_PATH)) {
        return;
    }
    uint64_t mtime = FileAccess::get_modified_time(WEB_METADATA_RES_PATH);
    if (!p_force && loaded_once_ && mtime == last_mtime_ && mtime != 0) {
        return;
    }

    String json_text = FileAccess::get_file_as_string(WEB_METADATA_RES_PATH);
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
        GodotCSXWebScriptMeta meta;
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
            GodotCSXWebExportMeta em;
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
            GodotCSXWebSignalMeta sm;
            sm.name = StringName(String(sd.get("name", "")));
            Array sargs = sd.get("arguments", Array());
            for (int a = 0; a < sargs.size(); a++) {
                if (sargs[a].get_type() != Variant::DICTIONARY) continue;
                Dictionary ad = sargs[a];
                GodotCSXWebSignalArgMeta sam;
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

bool GodotCSXWebMetadata::has_script(const String &p_res_path) {
    refresh_if_needed(false);
    return by_res_path_.find(normalize_res_key(p_res_path)) != by_res_path_.end();
}

bool GodotCSXWebMetadata::get_script_meta(const String &p_res_path, GodotCSXWebScriptMeta &r_out_meta) {
    refresh_if_needed(false);
    auto it = by_res_path_.find(normalize_res_key(p_res_path));
    if (it == by_res_path_.end()) return false;
    r_out_meta = it->second;
    return true;
}

String GodotCSXWebMetadata::get_assembly_res_path() {
    refresh_if_needed(false);
    return assembly_res_path_;
}

String GodotCSXWebMetadata::get_pdb_res_path() {
    refresh_if_needed(false);
    return pdb_res_path_;
}

String GodotCSXWebMetadata::get_assembly_name() {
    refresh_if_needed(false);
    return assembly_name_;
}

int32_t GodotCSXWebMetadata::get_script_count() {
    refresh_if_needed(false);
    return static_cast<int32_t>(by_res_path_.size());
}

void GodotCSXWebMetadata::clear() {
    by_res_path_.clear();
    loaded_once_ = false;
    last_mtime_ = 0;
}
