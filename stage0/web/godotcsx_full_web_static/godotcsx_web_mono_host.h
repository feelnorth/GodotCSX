#pragma once

#include "godotcsx_bridge_abi.h"

#include "core/string/ustring.h"
#include "core/templates/vector.h"

#include <cstdint>

class GodotCSXWebMonoHost {
public:
    static GodotCSXWebMonoHost &instance();

    bool ensure_initialized();
    bool is_initialized() const noexcept { return initialized_; }
    const GodotCSXManagedExports *exports() const noexcept { return initialized_ ? &managed_exports_ : nullptr; }
    void shutdown();

private:
    GodotCSXWebMonoHost() = default;

    struct AssemblyBlob {
        String name;
        Vector<uint8_t> bytes;
    };

    bool load_template_bcl_assemblies();
    bool load_initial_user_assembly();
    void export_cmdline_env_vars();

    bool initialized_ = false;
    bool init_attempted_ = false;
    Vector<AssemblyBlob> assemblies_;
    GodotCSXManagedExports managed_exports_{};
};
