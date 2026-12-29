#pragma once

#include "godotcsx_bridge_abi.h"

#include <cstdint>

namespace godot {

const GodotCSXBridgeApi *godotcsx_get_bridge_api();

void godotcsx_register_script_instance_handle(uint64_t object_instance_id, intptr_t gc_handle);
void godotcsx_update_script_instance_handle(uint64_t object_instance_id, intptr_t new_gc_handle);
void godotcsx_unregister_script_instance_handle(uint64_t object_instance_id);
void godotcsx_clear_script_instance_handles();

void godotcsx_set_library_ptr(void *library_ptr);
void *godotcsx_get_library_ptr();

void godotcsx_set_active_managed_exports(const GodotCSXManagedExports *exports);
const GodotCSXManagedExports *godotcsx_get_active_managed_exports();

} // namespace godot
