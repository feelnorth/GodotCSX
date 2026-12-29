#pragma once

#include "godotcsx_bridge_abi.h"

#include <cstdint>

const GodotCSXBridgeApi *godotcsx_web_get_bridge_api();

void godotcsx_web_register_script_instance_handle(uint64_t p_object_instance_id, intptr_t p_gc_handle);
void godotcsx_web_unregister_script_instance_handle(uint64_t p_object_instance_id);
void godotcsx_web_clear_script_instance_handles();

void godotcsx_web_set_active_managed_exports(const GodotCSXManagedExports *p_exports);
const GodotCSXManagedExports *godotcsx_web_get_active_managed_exports();
