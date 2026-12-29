#pragma once

#include <godot_cpp/classes/resource_format_loader.hpp>
#include <godot_cpp/classes/resource_format_saver.hpp>

namespace godot {

class GodotCSXResourceFormatLoader : public ResourceFormatLoader {
    GDCLASS(GodotCSXResourceFormatLoader, ResourceFormatLoader)

public:
    PackedStringArray _get_recognized_extensions() const override;
    bool _handles_type(const StringName &type) const override;
    String _get_resource_type(const String &path) const override;
    Variant _load(const String &path, const String &original_path, bool use_sub_threads, int32_t cache_mode) const override;

protected:
    static void _bind_methods();
};

class GodotCSXResourceFormatSaver : public ResourceFormatSaver {
    GDCLASS(GodotCSXResourceFormatSaver, ResourceFormatSaver)

public:
    Error _save(const Ref<Resource> &resource, const String &path, uint32_t flags) override;
    PackedStringArray _get_recognized_extensions(const Ref<Resource> &resource) const override;
    bool _recognize(const Ref<Resource> &resource) const override;

protected:
    static void _bind_methods();
};

} // namespace godot
