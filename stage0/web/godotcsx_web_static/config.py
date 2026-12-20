import os


def can_build(env, platform):
    return platform == "web" and not env["dlink_enabled"]


def configure(env):
    if os.environ.get("GODOTCSX_EXCEPTION_MODE", "js") != "wasm":
        return

    for variable in ("CCFLAGS", "CXXFLAGS", "LINKFLAGS"):
        flags = [
            flag
            for flag in env[variable]
            if "SUPPORT_LONGJMP" not in str(flag) and flag != "-fno-exceptions"
        ]
        env.Replace(**{variable: flags})

    exception_flags = ["-sSUPPORT_LONGJMP=wasm", "-fwasm-exceptions"]
    env.Append(CCFLAGS=exception_flags)
    env.Append(CXXFLAGS=exception_flags)
    env.Append(LINKFLAGS=exception_flags)
