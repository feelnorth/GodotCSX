#include "register_types.h"
#include "godotcsx_web_script.h"

#include "core/io/resource_loader.h"
#include "core/object/class_db.h"
#include "core/object/script_language.h"

static GodotCSXFullScriptLanguage *g_script_language = nullptr;
static Ref<GodotCSXFullResourceFormatLoader> g_resource_loader;

void initialize_godotcsx_full_web_static_module(ModuleInitializationLevel p_level) {
    if (p_level == MODULE_INITIALIZATION_LEVEL_SCENE) {
        ClassDB::register_class<GodotCSXFullScript>();
        ClassDB::register_class<GodotCSXFullScriptLanguage>();
        ClassDB::register_class<GodotCSXFullResourceFormatLoader>();

        g_script_language = GodotCSXFullScriptLanguage::create_singleton();
        ScriptServer::register_language(g_script_language);

        g_resource_loader.instantiate();
        ResourceLoader::add_resource_format_loader(g_resource_loader, true);
    }
}

void uninitialize_godotcsx_full_web_static_module(ModuleInitializationLevel p_level) {
    if (p_level == MODULE_INITIALIZATION_LEVEL_SCENE) {
        if (g_resource_loader.is_valid()) {
            ResourceLoader::remove_resource_format_loader(g_resource_loader);
            g_resource_loader.unref();
        }
        if (g_script_language != nullptr) {
            ScriptServer::unregister_language(g_script_language);
            GodotCSXFullScriptLanguage::destroy_singleton();
            g_script_language = nullptr;
        }
    }
}
