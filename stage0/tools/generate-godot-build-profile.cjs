'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { loadApiSubset } = require('./godot-api-subset.cjs');
const { unpackPck } = require('../web/editor/pck-tools.cjs');

function provenancePath(input) {
  if (!input) return null;
  const relative = path.relative(path.resolve(__dirname, '../..'), path.resolve(input));
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) {
    return '<external>/' + path.basename(input);
  }
  return relative.split(path.sep).join('/') || '.';
}

// Explicit, audited runtime foundation classes required by Godot 4.6.2 WebGL2 2D boot,
// input/touch, UI/Theme/Font rendering, audio driver query, data hot-patch, and C# host.
// Every single entry carries a concrete category, reason, and code reference.
const RUNTIME_REQUIRED_CLASSES = [
  // Core engine & reflection/boot foundation
  { name: 'Object', category: 'runtime-boot', reason: 'Root Godot class', ref: 'core/object/object.h' },
  { name: 'RefCounted', category: 'runtime-boot', reason: 'Reference-counted object base', ref: 'core/object/ref_counted.h' },
  { name: 'WeakRef', category: 'runtime-boot', reason: 'Core weak reference helper', ref: 'core/register_core_types.cpp' },
  { name: 'Resource', category: 'runtime-boot', reason: 'Base resource type for scenes/themes/fonts', ref: 'core/io/resource.h' },
  { name: 'ResourceFormatLoader', category: 'runtime-boot', reason: 'Scene/resource text & binary loaders', ref: 'core/io/resource_loader.h' },
  { name: 'ResourceFormatSaver', category: 'runtime-boot', reason: 'Core resource format saver registration', ref: 'core/io/resource_saver.h' },
  { name: 'ResourceLoader', category: 'runtime-boot', reason: 'Loads res://editor_scene.tscn, subscenes & patches', ref: 'MonoWasmHost.cpp' },
  { name: 'ResourceSaver', category: 'runtime-boot', reason: 'Core singleton registered at boot', ref: 'core/register_core_types.cpp' },
  { name: 'ResourceUID', category: 'runtime-boot', reason: 'Resolves uid:// headers in Godot 4.6.2 .tscn files', ref: 'core/io/resource_uid.h' },
  { name: 'MissingResource', category: 'runtime-boot', reason: 'Fail-loud placeholder for missing resource types', ref: 'core/io/missing_resource.h' },
  { name: 'PackedDataContainer', category: 'runtime-boot', reason: 'Core packed data container', ref: 'core/register_core_types.cpp' },
  { name: 'PackedDataContainerRef', category: 'runtime-boot', reason: 'Core packed data container ref', ref: 'core/register_core_types.cpp' },
  { name: 'ProjectSettings', category: 'runtime-data-patch', reason: 'project.godot settings + load_resource_pack() for data hot-patch', ref: 'MonoWasmHost.cpp' },
  { name: 'OS', category: 'runtime-boot', reason: 'Command-line user args, ticks_usec, platform runtime', ref: 'MonoWasmHost.cpp' },
  { name: 'Engine', category: 'runtime-boot', reason: 'Engine singleton & main loop coordination', ref: 'core/config/engine.h' },
  { name: 'Time', category: 'runtime-boot', reason: 'Core Time singleton', ref: 'core/os/time.h' },
  { name: 'Performance', category: 'runtime-boot', reason: 'Core Performance singleton', ref: 'main/performance.h' },
  { name: 'ClassDB', category: 'runtime-boot', reason: 'MethodBind lookup & class instantiation', ref: 'MonoWasmHost.cpp' },
  { name: 'MainLoop', category: 'runtime-boot', reason: 'Base class of SceneTree', ref: 'core/os/main_loop.h' },
  { name: 'SceneTree', category: 'runtime-boot', reason: 'Primary runtime scene tree loop', ref: 'main/main.cpp' },
  { name: 'SceneTreeTimer', category: 'runtime-boot', reason: 'SceneTree timer utility', ref: 'scene/main/scene_tree.cpp' },
  { name: 'Node', category: 'runtime-boot', reason: 'Scene graph node base', ref: 'scene/main/node.h' },
  { name: 'MissingNode', category: 'runtime-boot', reason: 'Fail-loud missing node fallback', ref: 'scene/main/missing_node.h' },
  { name: 'InstancePlaceholder', category: 'runtime-boot', reason: 'Scene placeholder support', ref: 'scene/main/instance_placeholder.h' },
  { name: 'Viewport', category: 'runtime-boot', reason: 'Root viewport rendering & input dispatch', ref: 'scene/main/viewport.h' },
  { name: 'SubViewport', category: 'runtime-boot', reason: 'Viewport subclass for 2D sub-rendering', ref: 'scene/main/viewport.h' },
  { name: 'Window', category: 'runtime-boot', reason: 'Root window node owned by SceneTree', ref: 'scene/main/window.h' },
  { name: 'CanvasLayer', category: 'runtime-boot', reason: '2D UI / HUD layering', ref: 'scene/main/canvas_layer.h' },
  { name: 'CanvasItem', category: 'runtime-boot', reason: 'Base class for Node2D and Control', ref: 'scene/main/canvas_item.h' },
  { name: 'Node2D', category: 'runtime-boot', reason: '2D transform node base', ref: 'scene/2d/node_2d.h' },
  { name: 'World2D', category: 'runtime-boot', reason: '2D canvas world owned by Viewport', ref: 'scene/resources/world_2d.h' },
  { name: 'PackedScene', category: 'runtime-boot', reason: 'Scene & subscene prefab instantiation', ref: 'MonoWasmHost.cpp' },
  { name: 'SceneState', category: 'runtime-boot', reason: 'Inspects serialized scene node properties in boot checks', ref: 'MonoWasmHost.cpp' },
  { name: 'Timer', category: 'runtime-boot', reason: 'BootTimer & Stage0Timer signal verification', ref: 'main.tscn; MonoWasmHost.cpp' },
  { name: 'JSON', category: 'runtime-data-patch', reason: 'Parses runtimeconfig.json, stage1-config.json & benchmark output', ref: 'MonoWasmHost.cpp' },
  { name: 'FileAccess', category: 'runtime-data-patch', reason: 'Reads res://managed/*.dll, runtimeconfig.json & stage1-config.json', ref: 'MonoWasmHost.cpp' },
  { name: 'DirAccess', category: 'runtime-boot', reason: 'Enumerates res://managed assemblies', ref: 'MonoWasmHost.cpp' },
  { name: 'ConfigFile', category: 'runtime-boot', reason: 'Core config file & project cache parsing', ref: 'core/io/config_file.h' },
  { name: 'Image', category: 'runtime-boot', reason: '2D texture & fallback DPITexture image backing', ref: 'scene/resources/dpi_texture.cpp' },
  { name: 'ImageFormatLoader', category: 'runtime-boot', reason: 'PNG image format loader base', ref: 'core/io/image_loader.h' },
  { name: 'ImageFormatLoaderExtension', category: 'runtime-boot', reason: 'Core image format loader extension registration', ref: 'core/register_core_types.cpp' },
  { name: 'BitMap', category: 'runtime-ui-theme', reason: 'Used by DPITexture/Control hit masks', ref: 'scene/resources/dpi_texture.cpp' },
  { name: 'Marshalls', category: 'runtime-boot', reason: 'Core base64/variant marshaling singleton', ref: 'core/register_core_types.cpp' },
  { name: 'TranslationServer', category: 'runtime-boot', reason: 'Core translation singleton initialized at boot', ref: 'core/string/translation_server.h' },
  { name: 'Translation', category: 'runtime-boot', reason: 'Translation resource base', ref: 'core/register_core_types.cpp' },
  { name: 'TranslationDomain', category: 'runtime-boot', reason: 'Translation domain used by TranslationServer', ref: 'core/register_core_types.cpp' },
  { name: 'Logger', category: 'runtime-boot', reason: 'Core logging pipeline', ref: 'platform/web/os_web.cpp' },
  { name: 'WorkerThreadPool', category: 'runtime-boot', reason: 'Core singleton initialized at boot', ref: 'main/main.cpp' },
  { name: 'Thread', category: 'runtime-boot', reason: 'Core thread wrapper', ref: 'core/register_core_types.cpp' },
  { name: 'Mutex', category: 'runtime-boot', reason: 'Core mutex wrapper', ref: 'core/register_core_types.cpp' },
  { name: 'Semaphore', category: 'runtime-boot', reason: 'Core semaphore wrapper', ref: 'core/register_core_types.cpp' },
  { name: 'RandomNumberGenerator', category: 'runtime-boot', reason: 'Core RNG utility', ref: 'core/register_core_types.cpp' },
  { name: 'Expression', category: 'runtime-boot', reason: 'Core expression evaluator', ref: 'core/register_core_types.cpp' },
  { name: 'Crypto', category: 'runtime-boot', reason: 'Core crypto class registration', ref: 'core/register_core_types.cpp' },
  { name: 'CryptoKey', category: 'runtime-boot', reason: 'Core crypto key class', ref: 'core/register_core_types.cpp' },
  { name: 'X509Certificate', category: 'runtime-boot', reason: 'Core X509 cert class', ref: 'core/register_core_types.cpp' },
  { name: 'TLSOptions', category: 'runtime-boot', reason: 'Referenced by HTTPClientWeb signature', ref: 'platform/web/http_client_web.cpp' },
  { name: 'HashingContext', category: 'runtime-boot', reason: 'Core hashing context', ref: 'core/register_core_types.cpp' },
  { name: 'HMACContext', category: 'runtime-boot', reason: 'Core HMAC context', ref: 'core/register_core_types.cpp' },
  { name: 'StreamPeer', category: 'runtime-boot', reason: 'Referenced by HTTPClientWeb & core I/O', ref: 'platform/web/http_client_web.cpp' },
  { name: 'StreamPeerBuffer', category: 'runtime-boot', reason: 'Core buffer stream peer', ref: 'core/register_core_types.cpp' },
  { name: 'StreamPeerGZIP', category: 'runtime-boot', reason: 'Core gzip stream peer', ref: 'core/register_core_types.cpp' },
  { name: 'StreamPeerSocket', category: 'runtime-boot', reason: 'Core socket base', ref: 'core/register_core_types.cpp' },
  { name: 'StreamPeerTCP', category: 'runtime-boot', reason: 'Core TCP stream peer', ref: 'core/register_core_types.cpp' },
  { name: 'StreamPeerTLS', category: 'runtime-boot', reason: 'Core TLS stream peer', ref: 'core/register_core_types.cpp' },
  { name: 'StreamPeerExtension', category: 'runtime-boot', reason: 'Core stream peer extension', ref: 'core/register_core_types.cpp' },
  { name: 'SocketServer', category: 'runtime-boot', reason: 'Core socket server base', ref: 'core/register_core_types.cpp' },
  { name: 'TCPServer', category: 'runtime-boot', reason: 'Core TCP server', ref: 'core/register_core_types.cpp' },
  { name: 'PacketPeer', category: 'runtime-boot', reason: 'Core packet peer base', ref: 'core/register_core_types.cpp' },
  { name: 'PacketPeerStream', category: 'runtime-boot', reason: 'Core packet peer stream', ref: 'core/register_core_types.cpp' },
  { name: 'PacketPeerUDP', category: 'runtime-boot', reason: 'Core UDP packet peer', ref: 'core/register_core_types.cpp' },
  { name: 'PacketPeerExtension', category: 'runtime-boot', reason: 'Core packet peer extension', ref: 'core/register_core_types.cpp' },
  { name: 'UDPServer', category: 'runtime-boot', reason: 'Core UDP server', ref: 'core/register_core_types.cpp' },
  { name: 'HTTPClient', category: 'runtime-boot', reason: 'Web platform HTTPClientWeb base class', ref: 'platform/web/http_client_web.cpp' },
  { name: 'IP', category: 'runtime-boot', reason: 'Core IP singleton', ref: 'core/register_core_types.cpp' },
  { name: 'GDExtension', category: 'runtime-scripting', reason: 'GDExtension interface table used by MonoWasmHost & GodotCSXScript', ref: 'MonoWasmHost.cpp; GodotCSXScript.cpp' },
  { name: 'GDExtensionManager', category: 'runtime-scripting', reason: 'Core GDExtension manager singleton', ref: 'core/register_core_types.cpp' },
  { name: 'GodotInstance', category: 'runtime-boot', reason: 'Core GodotInstance class', ref: 'core/register_core_types.cpp' },
  { name: 'EngineDebugger', category: 'runtime-boot', reason: 'Core debugger singleton', ref: 'core/register_core_types.cpp' },
  { name: 'EngineProfiler', category: 'runtime-boot', reason: 'Core profiler base', ref: 'core/register_core_types.cpp' },
  { name: 'EncodedObjectAsID', category: 'runtime-boot', reason: 'Core object ID helper', ref: 'core/register_core_types.cpp' },
  { name: 'JavaScriptBridge', category: 'runtime-boot', reason: 'Web platform JS bridge singleton', ref: 'platform/web/javascript_bridge_singleton.cpp' },
  { name: 'JavaScriptObject', category: 'runtime-boot', reason: 'Web platform JS object wrapper', ref: 'platform/web/javascript_bridge_singleton.cpp' },
  { name: 'MultiplayerAPI', category: 'runtime-boot', reason: 'SceneTree ctor calls MultiplayerAPI::create_default_interface()', ref: 'scene/main/scene_tree.cpp:2074' },
  { name: 'MultiplayerAPIExtension', category: 'runtime-boot', reason: 'Default MultiplayerAPI fallback instantiated by SceneTree ctor', ref: 'scene/main/multiplayer_api.cpp:49' },
  { name: 'MultiplayerPeer', category: 'runtime-boot', reason: 'Referenced by MultiplayerAPI method signatures', ref: 'scene/main/multiplayer_api.h' },
  { name: 'MultiplayerPeerExtension', category: 'runtime-boot', reason: 'MultiplayerPeer extension base', ref: 'scene/main/multiplayer_peer.h' },
  { name: 'Geometry2D', category: 'runtime-boot', reason: 'Core 2D geometry singleton', ref: 'core/register_core_types.cpp' },
  { name: 'Geometry3D', category: 'runtime-boot', reason: 'Registered in namespace CoreBind::Geometry3D (incompatible with global disabled_classes forward-decl)', ref: 'core/register_core_types.cpp:309' },
  { name: 'RenderData', category: 'runtime-rendering', reason: 'Referenced by GLES3 compatibility RasterizerSceneGLES3', ref: 'drivers/gles3/rasterizer_scene_gles3.h' },
  { name: 'RenderSceneBuffers', category: 'runtime-rendering', reason: 'Base class of RenderSceneBuffersGLES3 in GLES3 compatibility driver', ref: 'drivers/gles3/storage/render_scene_buffers_gles3.h' },
  { name: 'RenderSceneBuffersConfiguration', category: 'runtime-rendering', reason: 'Used by RenderSceneBuffersGLES3::configure()', ref: 'drivers/gles3/storage/render_scene_buffers_gles3.h' },
  { name: 'RenderSceneData', category: 'runtime-rendering', reason: 'Scene data struct base referenced by RendererSceneCull', ref: 'servers/rendering/renderer_scene_cull.h' },
  { name: 'ShaderIncludeDB', category: 'runtime-rendering', reason: 'Used by GLSL shader preprocessor during WebGL2 startup', ref: 'servers/rendering/shader_preprocessor.cpp' },

  // Scripting & GodotCSXScript
  { name: 'Script', category: 'runtime-scripting', reason: 'Base class of GodotCSXScript', ref: 'GodotCSXScript.h' },
  { name: 'ScriptExtension', category: 'runtime-scripting', reason: 'GDExtension script extension base', ref: 'core/register_core_types.cpp' },
  { name: 'ScriptLanguage', category: 'runtime-scripting', reason: 'Script language base', ref: 'core/register_core_types.cpp' },
  { name: 'ScriptLanguageExtension', category: 'runtime-scripting', reason: 'Script language extension base', ref: 'core/register_core_types.cpp' },
  { name: 'ScriptBacktrace', category: 'runtime-scripting', reason: 'Script backtrace type', ref: 'core/register_core_types.cpp' },

  // Input & Touch pipeline
  { name: 'Input', category: 'runtime-input', reason: 'Input singleton for touch/focus dispatch', ref: 'platform/web/display_server_web.cpp' },
  { name: 'InputMap', category: 'runtime-input', reason: 'Input action map singleton initialized at boot', ref: 'main/main.cpp' },
  { name: 'InputEvent', category: 'runtime-input', reason: 'Base input event class', ref: 'MonoWasmHost.cpp' },
  { name: 'InputEventFromWindow', category: 'runtime-input', reason: 'Ancestor of touch/mouse/key events', ref: 'core/input/input_event.h' },
  { name: 'InputEventWithModifiers', category: 'runtime-input', reason: 'Used by DisplayServerWeb::dom2godot_mod', ref: 'platform/web/display_server_web.cpp:148' },
  { name: 'InputEventKey', category: 'runtime-input', reason: 'Instantiated by DisplayServerWeb keyboard handler', ref: 'platform/web/display_server_web.cpp:802' },
  { name: 'InputEventShortcut', category: 'runtime-input', reason: 'Core input shortcut event', ref: 'core/register_core_types.cpp' },
  { name: 'Shortcut', category: 'runtime-input', reason: 'Core shortcut resource', ref: 'core/register_core_types.cpp' },
  { name: 'InputEventMouse', category: 'runtime-input', reason: 'Base mouse input event', ref: 'platform/web/display_server_web.cpp' },
  { name: 'InputEventMouseButton', category: 'runtime-input', reason: 'Instantiated by DisplayServerWeb mouse/pointer handler', ref: 'platform/web/display_server_web.cpp:237' },
  { name: 'InputEventMouseMotion', category: 'runtime-input', reason: 'Instantiated by DisplayServerWeb pointer motion handler', ref: 'platform/web/display_server_web.cpp:329' },
  { name: 'InputEventScreenTouch', category: 'runtime-input', reason: 'Real touch start/end/cancel events forwarded to C#', ref: 'platform/web/display_server_web.cpp:756; MonoWasmHost.cpp' },
  { name: 'InputEventScreenDrag', category: 'runtime-input', reason: 'Real touch move/drag events forwarded to C#', ref: 'platform/web/display_server_web.cpp:743; MonoWasmHost.cpp' },
  { name: 'InputEventAction', category: 'runtime-input', reason: 'Core input action event', ref: 'core/register_core_types.cpp' },
  { name: 'InputEventGesture', category: 'runtime-input', reason: 'Core gesture event base', ref: 'core/register_core_types.cpp' },
  { name: 'InputEventMagnifyGesture', category: 'runtime-input', reason: 'Core magnify gesture event', ref: 'core/register_core_types.cpp' },
  { name: 'InputEventPanGesture', category: 'runtime-input', reason: 'Core pan gesture event', ref: 'core/register_core_types.cpp' },
  { name: 'InputEventJoypadButton', category: 'runtime-input', reason: 'Core joypad button event', ref: 'core/register_core_types.cpp' },
  { name: 'InputEventJoypadMotion', category: 'runtime-input', reason: 'Core joypad motion event', ref: 'core/register_core_types.cpp' },
  { name: 'InputEventMIDI', category: 'runtime-input', reason: 'Web platform webmidi_driver event type', ref: 'platform/web/webmidi_driver.cpp' },

  // 2D Rendering, Shaders, Textures & Basic 2D Game Nodes
  { name: 'DisplayServer', category: 'runtime-rendering', reason: 'DisplayServerWeb base singleton', ref: 'platform/web/display_server_web.h' },
  { name: 'RenderingServer', category: 'runtime-rendering', reason: 'frame_post_draw signal & WebGL2 2D rendering', ref: 'MonoWasmHost.cpp' },
  { name: 'Texture', category: 'runtime-rendering', reason: 'Base texture class', ref: 'scene/resources/texture.h' },
  { name: 'Texture2D', category: 'runtime-rendering', reason: '2D texture base used by UI/sprites/default_theme', ref: 'scene/theme/default_theme.cpp' },
  { name: 'ImageTexture', category: 'runtime-rendering', reason: 'Runtime image-backed 2D texture', ref: 'scene/resources/image_texture.h' },
  { name: 'CanvasTexture', category: 'runtime-rendering', reason: '2D canvas texture', ref: 'scene/resources/canvas_texture.h' },
  { name: 'CompressedTexture2D', category: 'runtime-rendering', reason: 'Imported 2D compressed textures', ref: 'scene/resources/compressed_texture.h' },
  { name: 'PortableCompressedTexture2D', category: 'runtime-rendering', reason: 'Portable 2D compressed textures', ref: 'scene/resources/portable_compressed_texture.h' },
  { name: 'AtlasTexture', category: 'runtime-rendering', reason: '2D sprite atlas regions', ref: 'scene/resources/atlas_texture.h' },
  { name: 'ViewportTexture', category: 'runtime-rendering', reason: 'Viewport render target texture', ref: 'scene/main/viewport.h' },
  { name: 'PlaceholderTexture2D', category: 'runtime-rendering', reason: 'Placeholder 2D texture', ref: 'scene/resources/placeholder_textures.h' },
  { name: 'DPITexture', category: 'runtime-ui-theme', reason: 'Instantiated by fill_default_theme() during startup', ref: 'scene/theme/default_theme.cpp:83' },
  { name: 'Material', category: 'runtime-rendering', reason: 'Base material for CanvasItem', ref: 'scene/resources/material.h' },
  { name: 'CanvasItemMaterial', category: 'runtime-rendering', reason: '2D blend/light CanvasItem material', ref: 'scene/resources/material.h' },
  { name: 'Shader', category: 'runtime-rendering', reason: '2D custom GLSL shaders', ref: 'scene/resources/shader.h' },
  { name: 'ShaderMaterial', category: 'runtime-rendering', reason: '2D ShaderMaterial', ref: 'scene/resources/material.h' },
  { name: 'ShaderInclude', category: 'runtime-rendering', reason: 'Shader #include support', ref: 'scene/resources/shader_include.h' },
  { name: 'Sprite2D', category: 'runtime-2d-core', reason: 'Core 2D game sprite node', ref: 'scene/2d/sprite_2d.h' },
  { name: 'AnimatedSprite2D', category: 'runtime-2d-core', reason: 'Core 2D animated sprite node', ref: 'scene/2d/animated_sprite_2d.h' },
  { name: 'SpriteFrames', category: 'runtime-2d-core', reason: 'Animation frames for AnimatedSprite2D', ref: 'scene/resources/sprite_frames.h' },
  { name: 'Marker2D', category: 'runtime-2d-core', reason: 'Lightweight 2D marker node', ref: 'scene/2d/marker_2d.h' },
  { name: 'Camera2D', category: 'runtime-2d-core', reason: 'Core 2D camera node', ref: 'scene/2d/camera_2d.h' },
  { name: 'CanvasModulate', category: 'runtime-2d-core', reason: '2D scene tint node', ref: 'scene/2d/canvas_modulate.h' },
  { name: 'CanvasGroup', category: 'runtime-2d-core', reason: '2D compositing group', ref: 'scene/2d/canvas_group.h' },
  { name: 'TouchScreenButton', category: 'runtime-2d-core', reason: '2D touch button node for mini-games', ref: 'scene/2d/touch_screen_button.h' },

  // UI, Theme & Text Rendering (keeping freetype + text_server_fb + core basic UI widgets)
  { name: 'Control', category: 'runtime-ui-theme', reason: 'ControlScript / HudPanelNode base & audio control bars', ref: 'MonoWasmHost.cpp; HudPanelNode.cs' },
  { name: 'ColorRect', category: 'runtime-ui-theme', reason: 'HudVisualSurface & AudioControlBar visuals instantiated by MonoWasmHost', ref: 'MonoWasmHost.cpp:741-776' },
  { name: 'Theme', category: 'runtime-ui-theme', reason: 'Default theme initialized at boot', ref: 'scene/theme/default_theme.cpp' },
  { name: 'ThemeDB', category: 'runtime-ui-theme', reason: 'ThemeDB singleton initialized at boot', ref: 'scene/theme/theme_db.h' },
  { name: 'StyleBox', category: 'runtime-ui-theme', reason: 'Base UI StyleBox for default theme', ref: 'scene/theme/default_theme.cpp' },
  { name: 'StyleBoxEmpty', category: 'runtime-ui-theme', reason: 'Instantiated by make_empty_stylebox() in default_theme', ref: 'scene/theme/default_theme.cpp:87' },
  { name: 'StyleBoxFlat', category: 'runtime-ui-theme', reason: 'Instantiated by make_flat_stylebox() in default_theme', ref: 'scene/theme/default_theme.cpp:58' },
  { name: 'StyleBoxTexture', category: 'runtime-ui-theme', reason: 'Core 2D UI 9-slice/texture stylebox', ref: 'scene/resources/style_box_texture.h' },
  { name: 'StyleBoxLine', category: 'runtime-ui-theme', reason: 'Basic separator stylebox', ref: 'scene/resources/style_box_line.h' },
  { name: 'Font', category: 'runtime-text-font', reason: 'Base font resource required by default_theme & text rendering', ref: 'scene/theme/default_theme.cpp' },
  { name: 'FontFile', category: 'runtime-text-font', reason: 'Default embedded font & FreeType font loading', ref: 'scene/theme/default_theme.cpp' },
  { name: 'FontVariation', category: 'runtime-text-font', reason: 'Bold/italic default theme font variants', ref: 'scene/theme/default_theme.cpp' },
  { name: 'SystemFont', category: 'runtime-text-font', reason: 'System font fallback resource', ref: 'scene/resources/font.h' },
  { name: 'TextServer', category: 'runtime-text-font', reason: 'TextServer base class for TextServerFallback', ref: 'servers/text_server.h' },
  { name: 'TextServerManager', category: 'runtime-text-font', reason: 'TextServer singleton manager initialized at boot', ref: 'servers/text_server.h' },
  { name: 'TextServerDummy', category: 'runtime-text-font', reason: 'Fallback dummy text server', ref: 'servers/register_server_types.cpp' },
  { name: 'TextServerFallback', category: 'runtime-text-font', reason: 'Active lightweight text server (module_text_server_fb; not present in default editor extension_api.json)', ref: 'modules/text_server_fb/config.py', moduleSpecific: true },
  { name: 'Label', category: 'runtime-text-font', reason: 'Core UI text display control', ref: 'scene/gui/label.h' },
  { name: 'LabelSettings', category: 'runtime-text-font', reason: 'Label text styling resource', ref: 'scene/resources/label_settings.h' },
  { name: 'TextLine', category: 'runtime-text-font', reason: 'Single-line text shaping helper', ref: 'scene/resources/text_line.h' },
  { name: 'TextParagraph', category: 'runtime-text-font', reason: 'Multi-line text shaping helper used by Label', ref: 'scene/resources/text_paragraph.h' },
  { name: 'BaseButton', category: 'runtime-ui-theme', reason: 'Base UI button control', ref: 'scene/gui/base_button.h' },
  { name: 'Button', category: 'runtime-ui-theme', reason: 'Standard UI button control', ref: 'scene/gui/button.h' },
  { name: 'ButtonGroup', category: 'runtime-ui-theme', reason: 'Button radio group resource', ref: 'scene/gui/base_button.h' },
  { name: 'TextureButton', category: 'runtime-ui-theme', reason: 'Image UI button control for 2D games', ref: 'scene/gui/texture_button.h' },
  { name: 'TextureRect', category: 'runtime-ui-theme', reason: 'UI image display control', ref: 'scene/gui/texture_rect.h' },
  { name: 'NinePatchRect', category: 'runtime-ui-theme', reason: 'UI 9-slice panel control', ref: 'scene/gui/nine_patch_rect.h' },
  { name: 'Panel', category: 'runtime-ui-theme', reason: 'Basic UI background panel', ref: 'scene/gui/panel.h' },
  { name: 'Container', category: 'runtime-ui-theme', reason: 'UI layout container base', ref: 'scene/gui/container.h' },
  { name: 'BoxContainer', category: 'runtime-ui-theme', reason: 'UI box layout base', ref: 'scene/gui/box_container.h' },
  { name: 'HBoxContainer', category: 'runtime-ui-theme', reason: 'Horizontal UI layout container', ref: 'scene/gui/box_container.h' },
  { name: 'VBoxContainer', category: 'runtime-ui-theme', reason: 'Vertical UI layout container', ref: 'scene/gui/box_container.h' },
  { name: 'MarginContainer', category: 'runtime-ui-theme', reason: 'Margin UI layout container', ref: 'scene/gui/margin_container.h' },
  { name: 'CenterContainer', category: 'runtime-ui-theme', reason: 'Centered UI layout container', ref: 'scene/gui/center_container.h' },
  { name: 'PanelContainer', category: 'runtime-ui-theme', reason: 'Panel UI layout container', ref: 'scene/gui/panel_container.h' },
  { name: 'GridContainer', category: 'runtime-ui-theme', reason: 'Grid UI layout container', ref: 'scene/gui/grid_container.h' },
  { name: 'ScrollContainer', category: 'runtime-ui-theme', reason: 'Scrollable UI layout container', ref: 'scene/gui/scroll_container.h' },
  { name: 'Range', category: 'runtime-ui-theme', reason: 'Base class of ProgressBar/ScrollBar/Slider', ref: 'scene/gui/range.h' },
  { name: 'ScrollBar', category: 'runtime-ui-theme', reason: 'Owned internally by ScrollContainer', ref: 'scene/gui/scroll_container.h' },
  { name: 'HScrollBar', category: 'runtime-ui-theme', reason: 'Horizontal scrollbar for ScrollContainer', ref: 'scene/gui/scroll_container.h' },
  { name: 'VScrollBar', category: 'runtime-ui-theme', reason: 'Vertical scrollbar for ScrollContainer', ref: 'scene/gui/scroll_container.h' },
  { name: 'ProgressBar', category: 'runtime-ui-theme', reason: 'Basic HUD progress bar', ref: 'scene/gui/progress_bar.h' },
  { name: 'TextureProgressBar', category: 'runtime-ui-theme', reason: 'Textured HUD progress bar', ref: 'scene/gui/texture_progress_bar.h' },
  { name: 'CheckBox', category: 'runtime-ui-theme', reason: 'Basic toggle control', ref: 'scene/gui/check_box.h' },
  { name: 'CheckButton', category: 'runtime-ui-theme', reason: 'Basic switch control', ref: 'scene/gui/check_button.h' },
  { name: 'Slider', category: 'runtime-ui-theme', reason: 'Basic slider base control', ref: 'scene/gui/slider.h' },
  { name: 'HSlider', category: 'runtime-ui-theme', reason: 'Horizontal slider control (e.g., volume)', ref: 'scene/gui/slider.h' },
  { name: 'VSlider', category: 'runtime-ui-theme', reason: 'Vertical slider control', ref: 'scene/gui/slider.h' },
  { name: 'Popup', category: 'runtime-ui-theme', reason: 'Basic popup window base', ref: 'scene/gui/popup.h' },
  { name: 'PopupPanel', category: 'runtime-ui-theme', reason: 'Basic modal popup panel', ref: 'scene/gui/popup.h' },

  // Audio minimal core (AudioServer::get_driver_name + AudioDriverWeb + AudioStreamWAV)
  { name: 'AudioServer', category: 'runtime-audio-bridge', reason: 'Queried at boot for GODOTCSX_AUDIO_DRIVER', ref: 'MonoWasmHost.cpp:354' },
  { name: 'AudioBusLayout', category: 'runtime-audio-bridge', reason: 'Default AudioServer bus layout resource', ref: 'servers/audio_server.cpp' },
  { name: 'AudioStream', category: 'runtime-audio-bridge', reason: 'Referenced by AudioDriverWeb::register_sample', ref: 'platform/web/audio_driver_web.cpp:210' },
  { name: 'AudioStreamPlayback', category: 'runtime-audio-bridge', reason: 'Referenced by AudioDriverWeb::register_sample', ref: 'platform/web/audio_driver_web.cpp:243' },
  { name: 'AudioStreamPlaybackResampled', category: 'runtime-audio-bridge', reason: 'Base playback class for WAV streams', ref: 'servers/audio/audio_stream.h' },
  { name: 'AudioStreamPlayer', category: 'runtime-audio-bridge', reason: 'Minimal non-positional audio player node', ref: 'scene/audio/audio_stream_player.h' },
  { name: 'AudioStreamWAV', category: 'runtime-audio-bridge', reason: 'Built-in WAV audio stream resource', ref: 'scene/resources/audio_stream_wav.h' },
  { name: 'AudioSample', category: 'runtime-audio-bridge', reason: 'Referenced by AudioDriverWeb sample registration', ref: 'platform/web/audio_driver_web.cpp:215' },
  { name: 'AudioSamplePlayback', category: 'runtime-audio-bridge', reason: 'Referenced by AudioDriverWeb playback control', ref: 'platform/web/audio_driver_web.cpp:63' },
];

function extractSceneClassReferences(sceneText) {
  const types = new Set();
  const re = /\[(?:node|sub_resource|ext_resource)\b[^\]]*\btype\s*=\s*"([^"]+)"/g;
  let m;
  while ((m = re.exec(sceneText))) {
    types.add(m[1]);
  }
  return [...types].sort();
}

function scanProjectOrPckScenes({ projectRoot = null, pckPath = null }) {
  const sceneFiles = [];
  if (pckPath) {
    const entries = unpackPck(pckPath);
    for (const [entryPath, bytes] of entries.entries()) {
      if (entryPath.endsWith('.tscn')) {
        sceneFiles.push({ source: `pck:${entryPath}`, text: bytes.toString('utf8') });
      }
    }
  }
  if (projectRoot) {
    function walk(dir, rel = '') {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || entry.name === 'addons') continue;
        const full = path.join(dir, entry.name);
        const r = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(full, r);
        else if (entry.name.endsWith('.tscn')) {
          sceneFiles.push({ source: `project:${r}`, text: fs.readFileSync(full, 'utf8') });
        }
      }
    }
    walk(projectRoot);
  }
  sceneFiles.sort((a, b) => a.source.localeCompare(b.source));
  return sceneFiles;
}

function classifyDisabledFamily(name, byName) {
  const chain = [];
  let cur = byName.get(name);
  const seen = new Set();
  while (cur && !seen.has(cur.name)) {
    seen.add(cur.name);
    chain.push(cur.name);
    cur = cur.inherits ? byName.get(cur.inherits) : null;
  }
  if (name.startsWith('VisualShader') || chain.includes('VisualShaderNode')) return 'visual_shader';
  if (name === 'RenderingDevice' || name.startsWith('RD') || name.endsWith('RD') || name.includes('CacheRD')) return 'rendering_device_rd';
  if (chain.includes('Node3D') || chain.includes('Shape3D') || name.includes('3D') || name.includes('XR') || name.includes('OpenXR') || name.includes('GLTF') || name.includes('FBX') || name.includes('CSG') || name.includes('VoxelGI') || name.includes('Lightmap') || name.includes('Occluder3D') || name === 'World3D' || name === 'Environment' || name === 'Sky' || name.startsWith('CameraAttributes') || name.startsWith('Compositor') || name.includes('Material3D') || name.includes('SkyMaterial') || name === 'FogMaterial' || name.includes('Mesh') || name.includes('Skin') || name.includes('SkeletonProfile') || name === 'BoneMap' || name === 'SurfaceTool' || name === 'NavigationMesh') return '3d_xr_mesh_environment';
  if (name.includes('Physics') || chain.includes('CollisionObject2D') || chain.includes('Shape2D') || chain.includes('Joint2D') || name.includes('Collision') || name.includes('RayCast2D') || name.includes('ShapeCast2D') || name === 'PhysicalBone2D') return 'physics_2d';
  if (name.includes('Navigation') || name.startsWith('AStar') || name === 'PolygonPathFinder') return 'navigation';
  if (name.startsWith('Tile') || name === 'TileMap' || name === 'TileMapLayer') return 'tilemap';
  if (name.startsWith('Animation') || name === 'Tween' || chain.includes('Tweener')) return 'animation';
  if (chain.includes('Control') || ['TreeItem', 'SyntaxHighlighter', 'CodeHighlighter', 'RichTextEffect', 'CharFXTransform', 'FoldableGroup', 'AcceptDialog', 'ConfirmationDialog', 'FileDialog', 'PopupMenu', 'VideoStream', 'VideoStreamPlayback'].includes(name)) return 'advanced_or_unused_gui';
  if (name.startsWith('AudioEffect') || name.startsWith('AudioStream') || name === 'AudioListener2D') return 'unused_audio_effects_and_streams';
  if (chain.includes('Node2D') || name.includes('2D') || name === 'ParticleProcessMaterial' || name === 'ParallaxBackground') return 'unused_2d_specialty';
  if (name.startsWith('Editor') || name.startsWith('ScriptEditor') || name.startsWith('FileSystemDock')) return 'editor_only';
  if (name === 'TextServerExtension' || name === 'TextServerAdvanced') return 'unused_text_server';
  return 'other_unused';
}

function generateGodotBuildProfile({
  apiPath,
  projectRoot = null,
  pckPath = null,
  profileName = 'slim-2d-v2',
}) {
  const { api, methods } = loadApiSubset(apiPath);
  const byName = new Map(api.classes.map(c => [c.name, c]));

  const keptProvenance = new Map();
  const customClasses = new Map();

  function addKeep(className, entry) {
    if (!className || typeof className !== 'string') return;
    // Strip array/enum qualifiers like 'typedarray::Node' or 'enum::Error'
    let resolved = className.trim();
    if (resolved.startsWith('typedarray::')) resolved = resolved.slice('typedarray::'.length);
    if (resolved.startsWith('enum::') || resolved.startsWith('bitfield::')) return;
    if (!byName.has(resolved)) {
      if (!customClasses.has(resolved)) customClasses.set(resolved, []);
      customClasses.get(resolved).push(entry);
      return;
    }
    if (!keptProvenance.has(resolved)) keptProvenance.set(resolved, []);
    const list = keptProvenance.get(resolved);
    const key = `${entry.source}|${entry.detail}`;
    if (!list.some(item => `${item.source}|${item.detail}` === key)) {
      list.push(entry);
    }
  }

  // 1. Keep classes from stage0/tools/godot-api-subset.cjs (both target, declaring class, and method signatures).
  for (const method of methods) {
    addKeep(method.className, {
      source: 'api-subset',
      detail: `${method.className}.${method.methodName} (slot ${method.id})`,
    });
    if (method.declaringClass && method.declaringClass !== method.className) {
      addKeep(method.declaringClass, {
        source: 'api-subset-declaring',
        detail: `Declares ${method.className}.${method.methodName}`,
      });
    }
    if (byName.has(method.return_value?.type?.replace(/^typedarray::/, ''))) {
      addKeep(method.return_value.type, {
        source: 'api-subset-signature',
        detail: `Return type of ${method.className}.${method.methodName}`,
      });
    }
    for (const arg of (method.arguments || [])) {
      if (byName.has(arg.type?.replace(/^typedarray::/, ''))) {
        addKeep(arg.type, {
          source: 'api-subset-signature',
          detail: `Arg '${arg.name}' of ${method.className}.${method.methodName}`,
        });
      }
    }
  }

  // 2. Keep classes discovered in acceptance project scenes and/or PCK scenes.
  const scannedScenes = scanProjectOrPckScenes({ projectRoot, pckPath });
  for (const scene of scannedScenes) {
    for (const typeName of extractSceneClassReferences(scene.text)) {
      addKeep(typeName, {
        source: 'scene-resource',
        detail: scene.source,
      });
    }
  }

  // 3. Keep audited runtime boot/input/UI/text/audio/data-patch/scripting classes.
  for (const req of RUNTIME_REQUIRED_CLASSES) {
    if (!byName.has(req.name)) {
      if (req.moduleSpecific) {
        addKeep(req.name, { source: req.category, detail: `${req.reason} (${req.ref})` });
        continue;
      }
      throw new Error(`RUNTIME_REQUIRED_CLASSES contains unknown Godot class: ${req.name}`);
    }
    addKeep(req.name, {
      source: req.category,
      detail: `${req.reason} (${req.ref})`,
    });
  }

  // 4. Ancestor closure: every ancestor of a kept class MUST also be kept because
  //    Godot's is_class_enabled<T> inherits from is_class_enabled<T::super_type>.
  const initialKept = [...keptProvenance.keys()];
  for (const name of initialKept) {
    let cur = byName.get(name);
    const seen = new Set([name]);
    while (cur && cur.inherits) {
      const parent = cur.inherits;
      if (seen.has(parent)) break;
      seen.add(parent);
      addKeep(parent, {
        source: 'ancestor-closure',
        detail: `Ancestor of ${name}`,
      });
      cur = byName.get(parent);
    }
  }

  // 5. Compute disabled_classes: every class in extension_api.json NOT in keptProvenance.
  //    Double-check invariants before returning!
  const keptNames = new Set(keptProvenance.keys());
  const disabledClasses = [];
  const disabledByFamily = {};

  for (const cls of api.classes) {
    if (keptNames.has(cls.name)) continue;
    // Skip classes that are purely editor-only? Wait: Godot's SConstruct disabled_classes accepts any
    // valid C++ class name; however editor-only classes are NOT forward-declared cleanly if they live
    // in namespaces or only exist when TOOLS_ENABLED. Wait: core/core_builders.py writes:
    //   class <Name>; template <> struct is_class_enabled<<Name>> : std::false_type {};
    // That ONLY compiles for global-namespace C++ classes (no '::', and in valid C++ identifier syntax).
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(cls.name)) continue;
    // Editor-only classes (api_type === 'editor') are never compiled in template_release anyway,
    // so skip them to keep the .gdbuild clean and avoid cluttering disabled_classes.gen.h!
    if (cls.api_type === 'editor') continue;
    disabledClasses.push(cls.name);
    const family = classifyDisabledFamily(cls.name, byName);
    if (!disabledByFamily[family]) disabledByFamily[family] = [];
    disabledByFamily[family].push(cls.name);
  }
  disabledClasses.sort();
  for (const fam of Object.keys(disabledByFamily)) {
    disabledByFamily[fam].sort();
  }

  // Invariant checks:
  // (a) No disabled class may be in keptNames.
  for (const d of disabledClasses) {
    if (keptNames.has(d)) {
      throw new Error(`Invariant violation: class '${d}' appears in both kept and disabled sets`);
    }
  }
  // (b) No ancestor of any kept class may be in disabledClasses.
  const disabledSet = new Set(disabledClasses);
  for (const k of keptNames) {
    let cur = byName.get(k);
    while (cur && cur.inherits) {
      if (disabledSet.has(cur.inherits)) {
        throw new Error(`Invariant violation: ancestor '${cur.inherits}' of kept class '${k}' is disabled`);
      }
      cur = byName.get(cur.inherits);
    }
  }
  // (c) Every class in godot-api-subset.cjs MUST be kept.
  for (const m of methods) {
    if (!keptNames.has(m.className) || disabledSet.has(m.className)) {
      throw new Error(`Invariant violation: API subset class '${m.className}' was not kept`);
    }
  }

  const gdbuild = {
    type: 'build_profile',
    disabled_build_options: {},
    disabled_classes: disabledClasses,
  };

  const keptSummary = [...keptProvenance.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, sources]) => ({
      className: name,
      inherits: byName.get(name)?.inherits || null,
      apiType: byName.get(name)?.api_type || 'core',
      sources,
    }));

  const provenance = {
    schema: 1,
    profileName,
    generatedAt: new Date().toISOString(),
    inputs: {
      apiPath: provenancePath(apiPath),
      apiSha256: crypto.createHash('sha256').update(fs.readFileSync(apiPath)).digest('hex'),
      projectRoot: provenancePath(projectRoot),
      pckPath: provenancePath(pckPath),
      scannedSceneSources: scannedScenes.map(s => s.source),
      apiSubsetMethodCount: methods.length,
    },
    counts: {
      totalApiClasses: api.classes.length,
      editorOnlySkipped: api.classes.filter(c => c.api_type === 'editor').length,
      keptClassCount: keptSummary.length,
      disabledClassCount: disabledClasses.length,
      customNonApiClasses: customClasses.size,
    },
    disabledFamilyCounts: Object.fromEntries(
      Object.entries(disabledByFamily)
        .sort((a, b) => b[1].length - a[1].length)
        .map(([k, v]) => [k, v.length])
    ),
    customClasses: Object.fromEntries([...customClasses.entries()].sort((a, b) => a[0].localeCompare(b[0]))),
    keptClasses: keptSummary,
    disabledByFamily,
  };

  return { gdbuild, provenance };
}

function verifyBuildProfileAgainstInputs({
  profilePath,
  apiPath,
  projectRoot = null,
  pckPath = null,
}) {
  const rawProfile = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
  if (!rawProfile || rawProfile.type !== 'build_profile' || !Array.isArray(rawProfile.disabled_classes)) {
    throw new Error(`Invalid Godot build_profile JSON: ${profilePath}`);
  }
  const disabledSet = new Set(rawProfile.disabled_classes);
  const { api, methods } = loadApiSubset(apiPath);
  const byName = new Map(api.classes.map(c => [c.name, c]));
  const conflicts = [];

  const checkClassAndAncestors = (className, usage) => {
    if (!className) return;
    // Project and optional-module classes need not be in the editor API dump.
    if (!byName.has(className)) {
      if (disabledSet.has(className)) conflicts.push({ disabledClass: className, requiredBy: usage });
      return;
    }
    let cur = byName.get(className);
    const seen = new Set();
    while (cur && !seen.has(cur.name)) {
      seen.add(cur.name);
      if (disabledSet.has(cur.name)) {
        conflicts.push({
          disabledClass: cur.name,
          requiredBy: className === cur.name ? usage : `${usage} (via ancestor of ${className})`,
        });
      }
      cur = cur.inherits ? byName.get(cur.inherits) : null;
    }
  };

  for (const m of methods) {
    checkClassAndAncestors(m.className, `api-subset:${m.className}.${m.methodName}`);
    if (m.declaringClass && m.declaringClass !== m.className) {
      checkClassAndAncestors(m.declaringClass, `api-subset-declaring:${m.className}.${m.methodName}`);
    }
    for (const value of [m.return_value, ...(m.arguments || [])]) {
      const type = value?.type?.replace(/^typedarray::/, '');
      if (byName.has(type)) checkClassAndAncestors(type, 'signature of ' + m.className + '.' + m.methodName);
    }
  }

  const scenes = scanProjectOrPckScenes({ projectRoot, pckPath });
  for (const scene of scenes) {
    for (const typeName of extractSceneClassReferences(scene.text)) {
      checkClassAndAncestors(typeName, `scene:${scene.source}`);
    }
  }

  for (const req of RUNTIME_REQUIRED_CLASSES) {
    checkClassAndAncestors(req.name, `runtime:${req.category}:${req.ref}`);
  }

  if (conflicts.length > 0) {
    const summary = conflicts
      .slice(0, 12)
      .map(c => `${c.disabledClass} (needed by ${c.requiredBy})`)
      .join('; ');
    throw new Error(`Build profile '${profilePath}' disables ${conflicts.length} required class(es): ${summary}`);
  }
  return {
    verified: true,
    profilePath: path.resolve(profilePath),
    disabledClassCount: disabledSet.size,
    checkedApiMethodCount: methods.length,
    checkedSceneCount: scenes.length,
  };
}

function parseArgs(argv) {
  const opts = {
    apiPath: path.resolve(__dirname, '../web/project/extension_api.json'),
    projectRoot: path.resolve(__dirname, '../web/project'),
    pckPath: null,
    outputPath: null,
    provenancePath: null,
    verifyProfilePath: null,
    profileName: 'slim-2d-v2',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--api') opts.apiPath = argv[++i];
    else if (arg === '--project-root') opts.projectRoot = argv[++i];
    else if (arg === '--no-project-root') opts.projectRoot = null;
    else if (arg === '--pck') opts.pckPath = argv[++i];
    else if (arg === '--output') opts.outputPath = argv[++i];
    else if (arg === '--provenance') opts.provenancePath = argv[++i];
    else if (arg === '--verify-profile') opts.verifyProfilePath = argv[++i];
    else if (arg === '--profile-name') opts.profileName = argv[++i];
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.verifyProfilePath) {
    const res = verifyBuildProfileAgainstInputs({
      profilePath: opts.verifyProfilePath,
      apiPath: opts.apiPath,
      projectRoot: opts.projectRoot,
      pckPath: opts.pckPath,
    });
    console.log(JSON.stringify(res, null, 2));
    process.exit(0);
  }
  const { gdbuild, provenance } = generateGodotBuildProfile(opts);
  if (opts.outputPath) {
    fs.mkdirSync(path.dirname(path.resolve(opts.outputPath)), { recursive: true });
    fs.writeFileSync(opts.outputPath, `${JSON.stringify(gdbuild, null, 2)}\n`, 'utf8');
  }
  if (opts.provenancePath) {
    fs.mkdirSync(path.dirname(path.resolve(opts.provenancePath)), { recursive: true });
    fs.writeFileSync(opts.provenancePath, `${JSON.stringify(provenance, null, 2)}\n`, 'utf8');
  }
  console.log(JSON.stringify({
    profileName: provenance.profileName,
    counts: provenance.counts,
    disabledFamilyCounts: provenance.disabledFamilyCounts,
    customClasses: Object.keys(provenance.customClasses),
  }, null, 2));
}

module.exports = {
  generateGodotBuildProfile,
  verifyBuildProfileAgainstInputs,
  extractSceneClassReferences,
  RUNTIME_REQUIRED_CLASSES,
};
