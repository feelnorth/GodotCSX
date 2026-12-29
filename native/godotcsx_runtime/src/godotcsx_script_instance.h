#pragma once

#include "godotcsx_script.h"

#include <gdextension_interface.h>
#include <godot_cpp/classes/object.hpp>
#include <godot_cpp/classes/ref.hpp>

#include <cstdint>

namespace godot {

class GodotCSXScriptInstance {
public:
    GodotCSXScriptInstance(Object *owner, Ref<GodotCSXScript> script, intptr_t managed_handle, uint64_t owner_instance_id);
    ~GodotCSXScriptInstance();

    static void *create(Object *owner, GodotCSXScript *script);
    static int32_t refresh_all_handles_after_hmr();
    static int32_t get_active_count();

    Object *owner = nullptr;
    void *owner_raw_ptr = nullptr;
    uint64_t owner_instance_id = 0;
    Ref<GodotCSXScript> script;
    intptr_t managed_handle = 0;
};

} // namespace godot
