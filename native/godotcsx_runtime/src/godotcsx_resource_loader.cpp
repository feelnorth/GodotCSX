#include "godotcsx_resource_loader.h"
#include "godotcsx_script.h"

#include <godot_cpp/classes/file_access.hpp>
#include <godot_cpp/core/class_db.hpp>

namespace godot {

void GodotCSXResourceFormatLoader::_bind_methods() {}

PackedStringArray GodotCSXResourceFormatLoader::_get_recognized_extensions() const {
    PackedStringArray exts;
    exts.push_back("cs");
    return exts;
}

bool GodotCSXResourceFormatLoader::_handles_type(const StringName &type) const {
    return type == StringName("Script") || type == StringName("GodotCSXScript");
}

String GodotCSXResourceFormatLoader::_get_resource_type(const String &path) const {
    if (path.get_extension().to_lower() == "cs") {
        return "GodotCSXScript";
    }
    return "";
}

Variant GodotCSXResourceFormatLoader::_load(const String &path, const String &original_path, bool, int32_t) const {
    String effective_path = path.begins_with("res://") ? path : (original_path.is_empty() ? path : original_path);
    Ref<GodotCSXScript> script;
    script.instantiate();
    script->set_source_path(effective_path);
    if (FileAccess::file_exists(effective_path)) {
        script->_set_source_code(FileAccess::get_file_as_string(effective_path));
    }
    return script;
}

void GodotCSXResourceFormatSaver::_bind_methods() {}

Error GodotCSXResourceFormatSaver::_save(const Ref<Resource> &resource, const String &path, uint32_t) {
    Ref<GodotCSXScript> script = resource;
    if (!script.is_valid()) return ERR_INVALID_PARAMETER;
    Ref<FileAccess> f = FileAccess::open(path, FileAccess::WRITE);
    if (!f.is_valid()) return ERR_CANT_OPEN;
    f->store_string(script->_get_source_code());
    f->close();
    script->set_source_path(path);
    return OK;
}

PackedStringArray GodotCSXResourceFormatSaver::_get_recognized_extensions(const Ref<Resource> &resource) const {
    PackedStringArray exts;
    Ref<GodotCSXScript> script = resource;
    if (script.is_valid()) {
        exts.push_back("cs");
    }
    return exts;
}

bool GodotCSXResourceFormatSaver::_recognize(const Ref<Resource> &resource) const {
    Ref<GodotCSXScript> script = resource;
    return script.is_valid();
}

} // namespace godot
