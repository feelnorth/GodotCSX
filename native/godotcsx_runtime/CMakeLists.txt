cmake_minimum_required(VERSION 3.22)
project(godotcsx_runtime LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

# Supported build profiles:
#   LINUX_X86_64 | LINUX_ARM64 | MACOS_UNIVERSAL | IOS_ARM64 | OHOS_ARM64 | ANDROID | WINDOWS_X86_64
set(GODOTCSX_TARGET_PROFILE "LINUX_X86_64" CACHE STRING "Target native host profile")
set(GODOT_CPP_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../../.tools/godot-cpp" CACHE PATH "Path to godot-cpp")
set(GODOT_CUSTOM_API_FILE "${CMAKE_CURRENT_SOURCE_DIR}/../../stage0/web/project/extension_api.json" CACHE FILEPATH "Godot 4.6.2 extension_api.json")
set(MONO_INCLUDE_DIR "" CACHE PATH "Path to Mono 2.0 headers (for Android / iOS / HarmonyOS NEXT)")
set(MONO_LIB_DIR "" CACHE PATH "Path to libmonosgen-2.0 library directory")

if(GODOTCSX_TARGET_PROFILE STREQUAL "MACOS_UNIVERSAL")
    set(CMAKE_OSX_ARCHITECTURES "arm64;x86_64" CACHE STRING "" FORCE)
    set(CMAKE_OSX_DEPLOYMENT_TARGET "12.0" CACHE STRING "" FORCE)
elseif(GODOTCSX_TARGET_PROFILE STREQUAL "IOS_ARM64")
    set(CMAKE_OSX_ARCHITECTURES "arm64" CACHE STRING "" FORCE)
    add_compile_definitions(TARGET_OS_IPHONE=1)
elseif(GODOTCSX_TARGET_PROFILE STREQUAL "OHOS_ARM64")
    add_compile_definitions(__OHOS__=1)
endif()

if(EXISTS "${GODOT_CPP_DIR}/CMakeLists.txt")
    set(GODOTCPP_CUSTOM_API_FILE "${GODOT_CUSTOM_API_FILE}" CACHE FILEPATH "" FORCE)
    add_subdirectory("${GODOT_CPP_DIR}" "${CMAKE_CURRENT_BINARY_DIR}/godot-cpp" EXCLUDE_FROM_ALL)
endif()

file(GLOB GODOTCSX_SOURCES CONFIGURE_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/src/*.cpp")

if(GODOTCSX_TARGET_PROFILE STREQUAL "IOS_ARM64")
    add_library(godotcsx_runtime STATIC ${GODOTCSX_SOURCES})
else()
    add_library(godotcsx_runtime SHARED ${GODOTCSX_SOURCES})
endif()

target_include_directories(godotcsx_runtime PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/src")

if(TARGET godot-cpp)
    target_link_libraries(godotcsx_runtime PRIVATE godot-cpp)
endif()

if(GODOTCSX_TARGET_PROFILE STREQUAL "LINUX_X86_64" OR GODOTCSX_TARGET_PROFILE STREQUAL "LINUX_ARM64")
    target_link_libraries(godotcsx_runtime PRIVATE dl pthread)
elseif(GODOTCSX_TARGET_PROFILE STREQUAL "MACOS_UNIVERSAL")
    target_link_libraries(godotcsx_runtime PRIVATE dl pthread)
elseif(GODOTCSX_TARGET_PROFILE STREQUAL "ANDROID")
    if(MONO_INCLUDE_DIR)
        target_include_directories(godotcsx_runtime PRIVATE "${MONO_INCLUDE_DIR}")
    endif()
    if(MONO_LIB_DIR)
        target_link_directories(godotcsx_runtime PRIVATE "${MONO_LIB_DIR}")
    endif()
    target_link_options(godotcsx_runtime PRIVATE
        -Wl,-z,max-page-size=16384
        -Wl,-z,common-page-size=16384
        -static-libstdc++
    )
    target_link_libraries(godotcsx_runtime PRIVATE monosgen-2.0 log m dl)
elseif(GODOTCSX_TARGET_PROFILE STREQUAL "OHOS_ARM64")
    if(MONO_INCLUDE_DIR)
        target_include_directories(godotcsx_runtime PRIVATE "${MONO_INCLUDE_DIR}")
    endif()
    if(MONO_LIB_DIR)
        target_link_directories(godotcsx_runtime PRIVATE "${MONO_LIB_DIR}")
    endif()
    target_link_libraries(godotcsx_runtime PRIVATE monosgen-2.0 m dl)
elseif(GODOTCSX_TARGET_PROFILE STREQUAL "IOS_ARM64")
    if(MONO_INCLUDE_DIR)
        target_include_directories(godotcsx_runtime PRIVATE "${MONO_INCLUDE_DIR}")
    endif()
endif()
