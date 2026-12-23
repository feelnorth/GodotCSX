#include "register_types.h"
#include "MonoWasmHost.h"
#include "GodotCSXScript.h"
#include "core/object/class_db.h"

void initialize_godotcsx_web_static_module(ModuleInitializationLevel p_level) {
    if (p_level == MODULE_INITIALIZATION_LEVEL_SCENE) {
        MonoWasmHost::register_script_class_cache();
        ClassDB::register_class<GodotCSXScript>();
        ClassDB::register_class<MonoWasmHost>();
        GDREGISTER_INTERNAL_CLASS(GodotCSXBenchSentinel);
    }
}
void uninitialize_godotcsx_web_static_module(ModuleInitializationLevel) {}
