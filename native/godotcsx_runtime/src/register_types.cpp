#include "register_types.h"
#include "godotcsx_bridge_impl.h"
#include "godotcsx_coreclr_host.h"
#include "godotcsx_resource_loader.h"
#include "godotcsx_script.h"
#include "godotcsx_script_language.h"

#include <gdextension_interface.h>
#include <godot_cpp/classes/engine.hpp>
#include <godot_cpp/classes/ref.hpp>
#include <godot_cpp/classes/resource_loader.hpp>
#include <godot_cpp/classes/resource_saver.hpp>
#include <godot_cpp/core/defs.hpp>
#include <godot_cpp/godot.hpp>

namespace godot {

static Ref<GodotCSXResourceFormatLoader> g_resource_loader;
static Ref<GodotCSXResourceFormatSaver> g_resource_saver;

void initialize_godotcsx_runtime_module(ModuleInitializationLevel p_level) {
    if (p_level != MODULE_INITIALIZATION_LEVEL_SCENE) {
        return;
    }

    GDREGISTER_CLASS(GodotCSXScriptLanguage);
    GDREGISTER_CLASS(GodotCSXScript);
    GDREGISTER_CLASS(GodotCSXResourceFormatLoader);
    GDREGISTER_CLASS(GodotCSXResourceFormatSaver);

    GodotCSXScriptLanguage *lang = GodotCSXScriptLanguage::create_singleton();
    if (Engine::get_singleton() != nullptr && lang != nullptr) {
        Engine::get_singleton()->register_script_language(lang);
    }

    g_resource_loader.instantiate();
    if (ResourceLoader::get_singleton() != nullptr && g_resource_loader.is_valid()) {
        ResourceLoader::get_singleton()->add_resource_format_loader(g_resource_loader);
    }

    g_resource_saver.instantiate();
    if (ResourceSaver::get_singleton() != nullptr && g_resource_saver.is_valid()) {
        ResourceSaver::get_singleton()->add_resource_format_saver(g_resource_saver);
    }
}

void uninitialize_godotcsx_runtime_module(ModuleInitializationLevel p_level) {
    if (p_level != MODULE_INITIALIZATION_LEVEL_SCENE) {
        return;
    }

    if (ResourceSaver::get_singleton() != nullptr && g_resource_saver.is_valid()) {
        ResourceSaver::get_singleton()->remove_resource_format_saver(g_resource_saver);
    }
    g_resource_saver.unref();

    if (ResourceLoader::get_singleton() != nullptr && g_resource_loader.is_valid()) {
        ResourceLoader::get_singleton()->remove_resource_format_loader(g_resource_loader);
    }
    g_resource_loader.unref();

    GodotCSXScriptLanguage *lang = GodotCSXScriptLanguage::get_singleton();
    if (Engine::get_singleton() != nullptr && lang != nullptr) {
        Engine::get_singleton()->unregister_script_language(lang);
    }

    GodotCSXCoreClrHost::instance().shutdown();
    GodotCSXScriptLanguage::destroy_singleton();
}

} // namespace godot

extern "C" {

GDExtensionBool GDE_EXPORT godotcsx_runtime_library_init(
    GDExtensionInterfaceGetProcAddress p_get_proc_address,
    const GDExtensionClassLibraryPtr p_library,
    GDExtensionInitialization *r_initialization) {
    godot::godotcsx_set_library_ptr(p_library);
    godot::GDExtensionBinding::InitObject init_obj(p_get_proc_address, p_library, r_initialization);
    init_obj.register_initializer(godot::initialize_godotcsx_runtime_module);
    init_obj.register_terminator(godot::uninitialize_godotcsx_runtime_module);
    init_obj.set_minimum_library_initialization_level(godot::MODULE_INITIALIZATION_LEVEL_SCENE);
    return init_obj.init();
}

GDExtensionBool GDE_EXPORT godotcsx_library_init(
    GDExtensionInterfaceGetProcAddress p_get_proc_address,
    const GDExtensionClassLibraryPtr p_library,
    GDExtensionInitialization *r_initialization) {
    return godotcsx_runtime_library_init(p_get_proc_address, p_library, r_initialization);
}

} // extern "C"
