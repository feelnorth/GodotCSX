// Generated from the Godot extension_api.json. Do not edit.
#pragma once

enum GodotCSXApiMethod {
    GODOTCSX_METHOD_NODE_GET_CHILD_COUNT = 0,
    GODOTCSX_METHOD_NODE2D_GET_POSITION = 1,
    GODOTCSX_METHOD_NODE2D_SET_POSITION = 2,
    GODOTCSX_METHOD_NODE_ADD_CHILD = 3,
    GODOTCSX_METHOD_NODE_REMOVE_CHILD = 4,
    GODOTCSX_METHOD_NODE_GET_NAME = 5,
    GODOTCSX_METHOD_NODE_SET_NAME = 6,
    GODOTCSX_METHOD_NODE_QUEUE_FREE = 7,
    GODOTCSX_METHOD_NODE_GET_PARENT = 8,
    GODOTCSX_METHOD_NODE_IS_INSIDE_TREE = 9,
    GODOTCSX_METHOD_NODE_EMIT_SIGNAL = 10,
    GODOTCSX_METHOD_NODE_CONNECT = 11,
    GODOTCSX_METHOD_NODE2D_GET_ROTATION = 12,
    GODOTCSX_METHOD_NODE2D_SET_ROTATION = 13,
    GODOTCSX_METHOD_NODE2D_GET_SCALE = 14,
    GODOTCSX_METHOD_NODE2D_SET_SCALE = 15,
    GODOTCSX_METHOD_NODE2D_GET_GLOBAL_POSITION = 16,
    GODOTCSX_METHOD_NODE2D_SET_GLOBAL_POSITION = 17,
    GODOTCSX_METHOD_OBJECT_GET_INSTANCE_ID = 18,
    GODOTCSX_METHOD_OBJECT_SET_META = 19,
    GODOTCSX_METHOD_OBJECT_GET_META = 20,
    GODOTCSX_METHOD_OBJECT_HAS_META = 21,
    GODOTCSX_METHOD_NODE_SIGNAL_CONNECT = 22,
    GODOTCSX_METHOD_NODE_SIGNAL_EMIT = 23,
    GODOTCSX_METHOD_NODE_IS_CONNECTED = 24,
    GODOTCSX_METHOD_NODE_DISCONNECT = 25,
    GODOTCSX_METHOD_OBJECT_GET_SCRIPT = 26,
    GODOTCSX_METHOD_OBJECT_SET_SCRIPT = 27,
    GODOTCSX_METHOD_OBJECT_GET = 28,
    GODOTCSX_METHOD_OBJECT_SET = 29,
    GODOTCSX_METHOD_PACKEDSCENE_INSTANTIATE = 30,
    GODOTCSX_METHOD_RESOURCELOADER_LOAD = 31,
    GODOTCSX_METHOD_CLASSDB_INSTANTIATE = 32,
    GODOTCSX_METHOD_OBJECT_ADD_USER_SIGNAL = 33,
    GODOTCSX_METHOD_CONTROL_GET_SIZE = 34,
    GODOTCSX_METHOD_CONTROL_SET_SIZE = 35,
    GODOTCSX_METHOD_CANVASITEM_IS_VISIBLE_IN_TREE = 36,
    GODOTCSX_METHOD_CANVASITEM_SET_VISIBLE = 37,
    GODOTCSX_METHOD_NODE_GET_CHILD = 38,
    GODOTCSX_METHOD_NODE_GET_NODE_OR_NULL = 39,
    GODOTCSX_METHOD_NODE_HAS_NODE = 40,
    GODOTCSX_METHOD_NODE_SET_PROCESS = 41,
    GODOTCSX_METHOD_NODE_IS_PROCESSING = 42,
    GODOTCSX_METHOD_NODE_IS_QUEUED_FOR_DELETION = 43,
    GODOTCSX_METHOD_CANVASITEM_IS_VISIBLE = 44,
    GODOTCSX_METHOD_CANVASITEM_SET_MODULATE = 45,
    GODOTCSX_METHOD_CANVASITEM_GET_MODULATE = 46,
    GODOTCSX_METHOD_CANVASITEM_SET_SELF_MODULATE = 47,
    GODOTCSX_METHOD_CANVASITEM_GET_SELF_MODULATE = 48,
    GODOTCSX_METHOD_CANVASITEM_SET_Z_INDEX = 49,
    GODOTCSX_METHOD_CANVASITEM_GET_Z_INDEX = 50,
    GODOTCSX_METHOD_CANVASLAYER_SET_LAYER = 51,
    GODOTCSX_METHOD_CANVASLAYER_GET_LAYER = 52,
    GODOTCSX_METHOD_CANVASLAYER_SET_VISIBLE = 53,
    GODOTCSX_METHOD_CANVASLAYER_IS_VISIBLE = 54,
    GODOTCSX_METHOD_CANVASLAYER_SET_OFFSET = 55,
    GODOTCSX_METHOD_CANVASLAYER_GET_OFFSET = 56,
    GODOTCSX_METHOD_SPRITE2D_SET_TEXTURE = 57,
    GODOTCSX_METHOD_SPRITE2D_GET_TEXTURE = 58,
    GODOTCSX_METHOD_SPRITE2D_SET_CENTERED = 59,
    GODOTCSX_METHOD_SPRITE2D_IS_CENTERED = 60,
    GODOTCSX_METHOD_SPRITE2D_SET_OFFSET = 61,
    GODOTCSX_METHOD_SPRITE2D_GET_OFFSET = 62,
    GODOTCSX_METHOD_SPRITE2D_SET_FLIP_H = 63,
    GODOTCSX_METHOD_SPRITE2D_IS_FLIPPED_H = 64,
    GODOTCSX_METHOD_SPRITE2D_SET_FLIP_V = 65,
    GODOTCSX_METHOD_SPRITE2D_IS_FLIPPED_V = 66,
    GODOTCSX_METHOD_SPRITE2D_SET_REGION_ENABLED = 67,
    GODOTCSX_METHOD_SPRITE2D_IS_REGION_ENABLED = 68,
    GODOTCSX_METHOD_SPRITE2D_SET_REGION_RECT = 69,
    GODOTCSX_METHOD_SPRITE2D_GET_REGION_RECT = 70,
    GODOTCSX_METHOD_ANIMATEDSPRITE2D_PLAY = 71,
    GODOTCSX_METHOD_ANIMATEDSPRITE2D_STOP = 72,
    GODOTCSX_METHOD_ANIMATEDSPRITE2D_IS_PLAYING = 73,
    GODOTCSX_METHOD_ANIMATEDSPRITE2D_SET_FRAME = 74,
    GODOTCSX_METHOD_ANIMATEDSPRITE2D_GET_FRAME = 75,
    GODOTCSX_METHOD_ANIMATEDSPRITE2D_SET_SPEED_SCALE = 76,
    GODOTCSX_METHOD_ANIMATEDSPRITE2D_GET_SPEED_SCALE = 77,
    GODOTCSX_METHOD_CAMERA2D_SET_ENABLED = 78,
    GODOTCSX_METHOD_CAMERA2D_IS_ENABLED = 79,
    GODOTCSX_METHOD_CAMERA2D_SET_ZOOM = 80,
    GODOTCSX_METHOD_CAMERA2D_GET_ZOOM = 81,
    GODOTCSX_METHOD_CAMERA2D_SET_OFFSET = 82,
    GODOTCSX_METHOD_CAMERA2D_GET_OFFSET = 83,
    GODOTCSX_METHOD_CAMERA2D_MAKE_CURRENT = 84,
    GODOTCSX_METHOD_COLORRECT_SET_COLOR = 85,
    GODOTCSX_METHOD_COLORRECT_GET_COLOR = 86,
    GODOTCSX_METHOD_CONTROL_SET_POSITION = 87,
    GODOTCSX_METHOD_CONTROL_GET_POSITION = 88,
    GODOTCSX_METHOD_CONTROL_SET_GLOBAL_POSITION = 89,
    GODOTCSX_METHOD_CONTROL_GET_GLOBAL_POSITION = 90,
    GODOTCSX_METHOD_CONTROL_GET_GLOBAL_RECT = 91,
    GODOTCSX_METHOD_CONTROL_SET_CUSTOM_MINIMUM_SIZE = 92,
    GODOTCSX_METHOD_CONTROL_GET_CUSTOM_MINIMUM_SIZE = 93,
    GODOTCSX_METHOD_CONTROL_SET_SCALE = 94,
    GODOTCSX_METHOD_CONTROL_GET_SCALE = 95,
    GODOTCSX_METHOD_LABEL_SET_TEXT = 96,
    GODOTCSX_METHOD_LABEL_GET_TEXT = 97,
    GODOTCSX_METHOD_BASEBUTTON_SET_DISABLED = 98,
    GODOTCSX_METHOD_BASEBUTTON_IS_DISABLED = 99,
    GODOTCSX_METHOD_BASEBUTTON_SET_PRESSED = 100,
    GODOTCSX_METHOD_BASEBUTTON_IS_PRESSED = 101,
    GODOTCSX_METHOD_BUTTON_SET_TEXT = 102,
    GODOTCSX_METHOD_BUTTON_GET_TEXT = 103,
    GODOTCSX_METHOD_TEXTUREBUTTON_SET_TEXTURE_NORMAL = 104,
    GODOTCSX_METHOD_TEXTUREBUTTON_GET_TEXTURE_NORMAL = 105,
    GODOTCSX_METHOD_TEXTURERECT_SET_TEXTURE = 106,
    GODOTCSX_METHOD_TEXTURERECT_GET_TEXTURE = 107,
    GODOTCSX_METHOD_TEXTURERECT_SET_FLIP_H = 108,
    GODOTCSX_METHOD_TEXTURERECT_IS_FLIPPED_H = 109,
    GODOTCSX_METHOD_TEXTURERECT_SET_FLIP_V = 110,
    GODOTCSX_METHOD_TEXTURERECT_IS_FLIPPED_V = 111,
    GODOTCSX_METHOD_RANGE_SET_VALUE = 112,
    GODOTCSX_METHOD_RANGE_GET_VALUE = 113,
    GODOTCSX_METHOD_RANGE_SET_MIN = 114,
    GODOTCSX_METHOD_RANGE_GET_MIN = 115,
    GODOTCSX_METHOD_RANGE_SET_MAX = 116,
    GODOTCSX_METHOD_RANGE_GET_MAX = 117,
    GODOTCSX_METHOD_RANGE_SET_STEP = 118,
    GODOTCSX_METHOD_RANGE_GET_STEP = 119,
    GODOTCSX_METHOD_TIMER_SET_WAIT_TIME = 120,
    GODOTCSX_METHOD_TIMER_GET_WAIT_TIME = 121,
    GODOTCSX_METHOD_TIMER_SET_ONE_SHOT = 122,
    GODOTCSX_METHOD_TIMER_IS_ONE_SHOT = 123,
    GODOTCSX_METHOD_TIMER_START = 124,
    GODOTCSX_METHOD_TIMER_STOP = 125,
    GODOTCSX_METHOD_TIMER_IS_STOPPED = 126,
    GODOTCSX_METHOD_TIMER_GET_TIME_LEFT = 127,
    GODOTCSX_METHOD_AUDIOSTREAMPLAYER_SET_STREAM = 128,
    GODOTCSX_METHOD_AUDIOSTREAMPLAYER_GET_STREAM = 129,
    GODOTCSX_METHOD_AUDIOSTREAMPLAYER_SET_VOLUME_DB = 130,
    GODOTCSX_METHOD_AUDIOSTREAMPLAYER_GET_VOLUME_DB = 131,
    GODOTCSX_METHOD_AUDIOSTREAMPLAYER_SET_PITCH_SCALE = 132,
    GODOTCSX_METHOD_AUDIOSTREAMPLAYER_GET_PITCH_SCALE = 133,
    GODOTCSX_METHOD_AUDIOSTREAMPLAYER_PLAY = 134,
    GODOTCSX_METHOD_AUDIOSTREAMPLAYER_STOP = 135,
    GODOTCSX_METHOD_AUDIOSTREAMPLAYER_IS_PLAYING = 136,
    GODOTCSX_METHOD_IMAGE_CREATE_EMPTY = 137,
    GODOTCSX_METHOD_IMAGE_FILL = 138,
    GODOTCSX_METHOD_IMAGE_GET_WIDTH = 139,
    GODOTCSX_METHOD_IMAGE_GET_HEIGHT = 140,
    GODOTCSX_METHOD_IMAGETEXTURE_CREATE_FROM_IMAGE = 141,
    GODOTCSX_METHOD_IMAGETEXTURE_SET_IMAGE = 142,
    GODOTCSX_METHOD_IMAGETEXTURE_UPDATE = 143,
    GODOTCSX_METHOD_CLASSDB_IS_PARENT_CLASS = 144,
    GODOTCSX_METHOD_COUNT = 145
};

// Obtain these registration functions through GDExtension::get_interface_function:
// classdb_register_extension_class
// classdb_register_extension_class_method
// classdb_register_extension_class_property
// Registration uses the GDExtension interface table directly.

struct GodotCSXApiMethodDescription {
    const char *class_name;
    const char *method_name;
    unsigned int hash;
    unsigned int id;
    bool is_vararg;
};

static constexpr GodotCSXApiMethodDescription GODOTCSX_API_METHODS[] = {
    // Node.get_child_count: object_method_bind_ptrcall
    {"Node", "get_child_count", 894402480u, 0u, false},
    // Node2D.get_position: object_method_bind_ptrcall
    {"Node2D", "get_position", 3341600327u, 1u, false},
    // Node2D.set_position: object_method_bind_ptrcall
    {"Node2D", "set_position", 743155724u, 2u, false},
    // Node.add_child: object_method_bind_ptrcall
    {"Node", "add_child", 3863233950u, 3u, false},
    // Node.remove_child: object_method_bind_ptrcall
    {"Node", "remove_child", 1078189570u, 4u, false},
    // Node.get_name: object_method_bind_ptrcall
    {"Node", "get_name", 2002593661u, 5u, false},
    // Node.set_name: object_method_bind_ptrcall
    {"Node", "set_name", 3304788590u, 6u, false},
    // Node.queue_free: object_method_bind_ptrcall
    {"Node", "queue_free", 3218959716u, 7u, false},
    // Node.get_parent: object_method_bind_ptrcall
    {"Node", "get_parent", 3160264692u, 8u, false},
    // Node.is_inside_tree: object_method_bind_ptrcall
    {"Node", "is_inside_tree", 36873697u, 9u, false},
    // Node.emit_signal: object_method_bind_call
    {"Object", "emit_signal", 4047867050u, 10u, true},
    // Node.connect: object_method_bind_ptrcall
    {"Object", "connect", 1518946055u, 11u, false},
    // Node2D.get_rotation: object_method_bind_ptrcall
    {"Node2D", "get_rotation", 1740695150u, 12u, false},
    // Node2D.set_rotation: object_method_bind_ptrcall
    {"Node2D", "set_rotation", 373806689u, 13u, false},
    // Node2D.get_scale: object_method_bind_ptrcall
    {"Node2D", "get_scale", 3341600327u, 14u, false},
    // Node2D.set_scale: object_method_bind_ptrcall
    {"Node2D", "set_scale", 743155724u, 15u, false},
    // Node2D.get_global_position: object_method_bind_ptrcall
    {"Node2D", "get_global_position", 3341600327u, 16u, false},
    // Node2D.set_global_position: object_method_bind_ptrcall
    {"Node2D", "set_global_position", 743155724u, 17u, false},
    // Object.get_instance_id: object_method_bind_ptrcall
    {"Object", "get_instance_id", 3905245786u, 18u, false},
    // Object.set_meta: object_method_bind_ptrcall
    {"Object", "set_meta", 3776071444u, 19u, false},
    // Object.get_meta: object_method_bind_ptrcall
    {"Object", "get_meta", 3990617847u, 20u, false},
    // Object.has_meta: object_method_bind_ptrcall
    {"Object", "has_meta", 2619796661u, 21u, false},
    // Node.connect: object_method_bind_ptrcall
    {"Object", "connect", 1518946055u, 22u, false},
    // Node.emit_signal: object_method_bind_call
    {"Object", "emit_signal", 4047867050u, 23u, true},
    // Node.is_connected: object_method_bind_ptrcall
    {"Object", "is_connected", 768136979u, 24u, false},
    // Node.disconnect: object_method_bind_ptrcall
    {"Object", "disconnect", 1874754934u, 25u, false},
    // Object.get_script: object_method_bind_ptrcall
    {"Object", "get_script", 1214101251u, 26u, false},
    // Object.set_script: object_method_bind_ptrcall
    {"Object", "set_script", 1114965689u, 27u, false},
    // Object.get: object_method_bind_ptrcall
    {"Object", "get", 2760726917u, 28u, false},
    // Object.set: object_method_bind_ptrcall
    {"Object", "set", 3776071444u, 29u, false},
    // PackedScene.instantiate: object_method_bind_ptrcall
    {"PackedScene", "instantiate", 2628778455u, 30u, false},
    // ResourceLoader.load: object_method_bind_ptrcall
    {"ResourceLoader", "load", 3358495409u, 31u, false},
    // ClassDB.instantiate: object_method_bind_ptrcall
    {"ClassDB", "instantiate", 2760726917u, 32u, false},
    // Object.add_user_signal: object_method_bind_ptrcall
    {"Object", "add_user_signal", 85656714u, 33u, false},
    // Control.get_size: object_method_bind_ptrcall
    {"Control", "get_size", 3341600327u, 34u, false},
    // Control.set_size: object_method_bind_ptrcall
    {"Control", "set_size", 2436320129u, 35u, false},
    // CanvasItem.is_visible_in_tree: object_method_bind_ptrcall
    {"CanvasItem", "is_visible_in_tree", 36873697u, 36u, false},
    // CanvasItem.set_visible: object_method_bind_ptrcall
    {"CanvasItem", "set_visible", 2586408642u, 37u, false},
    // Node.get_child: object_method_bind_ptrcall
    {"Node", "get_child", 541253412u, 38u, false},
    // Node.get_node_or_null: object_method_bind_ptrcall
    {"Node", "get_node_or_null", 2734337346u, 39u, false},
    // Node.has_node: object_method_bind_ptrcall
    {"Node", "has_node", 861721659u, 40u, false},
    // Node.set_process: object_method_bind_ptrcall
    {"Node", "set_process", 2586408642u, 41u, false},
    // Node.is_processing: object_method_bind_ptrcall
    {"Node", "is_processing", 36873697u, 42u, false},
    // Node.is_queued_for_deletion: object_method_bind_ptrcall
    {"Object", "is_queued_for_deletion", 36873697u, 43u, false},
    // CanvasItem.is_visible: object_method_bind_ptrcall
    {"CanvasItem", "is_visible", 36873697u, 44u, false},
    // CanvasItem.set_modulate: object_method_bind_ptrcall
    {"CanvasItem", "set_modulate", 2920490490u, 45u, false},
    // CanvasItem.get_modulate: object_method_bind_ptrcall
    {"CanvasItem", "get_modulate", 3444240500u, 46u, false},
    // CanvasItem.set_self_modulate: object_method_bind_ptrcall
    {"CanvasItem", "set_self_modulate", 2920490490u, 47u, false},
    // CanvasItem.get_self_modulate: object_method_bind_ptrcall
    {"CanvasItem", "get_self_modulate", 3444240500u, 48u, false},
    // CanvasItem.set_z_index: object_method_bind_ptrcall
    {"CanvasItem", "set_z_index", 1286410249u, 49u, false},
    // CanvasItem.get_z_index: object_method_bind_ptrcall
    {"CanvasItem", "get_z_index", 3905245786u, 50u, false},
    // CanvasLayer.set_layer: object_method_bind_ptrcall
    {"CanvasLayer", "set_layer", 1286410249u, 51u, false},
    // CanvasLayer.get_layer: object_method_bind_ptrcall
    {"CanvasLayer", "get_layer", 3905245786u, 52u, false},
    // CanvasLayer.set_visible: object_method_bind_ptrcall
    {"CanvasLayer", "set_visible", 2586408642u, 53u, false},
    // CanvasLayer.is_visible: object_method_bind_ptrcall
    {"CanvasLayer", "is_visible", 36873697u, 54u, false},
    // CanvasLayer.set_offset: object_method_bind_ptrcall
    {"CanvasLayer", "set_offset", 743155724u, 55u, false},
    // CanvasLayer.get_offset: object_method_bind_ptrcall
    {"CanvasLayer", "get_offset", 3341600327u, 56u, false},
    // Sprite2D.set_texture: object_method_bind_ptrcall
    {"Sprite2D", "set_texture", 4051416890u, 57u, false},
    // Sprite2D.get_texture: object_method_bind_ptrcall
    {"Sprite2D", "get_texture", 3635182373u, 58u, false},
    // Sprite2D.set_centered: object_method_bind_ptrcall
    {"Sprite2D", "set_centered", 2586408642u, 59u, false},
    // Sprite2D.is_centered: object_method_bind_ptrcall
    {"Sprite2D", "is_centered", 36873697u, 60u, false},
    // Sprite2D.set_offset: object_method_bind_ptrcall
    {"Sprite2D", "set_offset", 743155724u, 61u, false},
    // Sprite2D.get_offset: object_method_bind_ptrcall
    {"Sprite2D", "get_offset", 3341600327u, 62u, false},
    // Sprite2D.set_flip_h: object_method_bind_ptrcall
    {"Sprite2D", "set_flip_h", 2586408642u, 63u, false},
    // Sprite2D.is_flipped_h: object_method_bind_ptrcall
    {"Sprite2D", "is_flipped_h", 36873697u, 64u, false},
    // Sprite2D.set_flip_v: object_method_bind_ptrcall
    {"Sprite2D", "set_flip_v", 2586408642u, 65u, false},
    // Sprite2D.is_flipped_v: object_method_bind_ptrcall
    {"Sprite2D", "is_flipped_v", 36873697u, 66u, false},
    // Sprite2D.set_region_enabled: object_method_bind_ptrcall
    {"Sprite2D", "set_region_enabled", 2586408642u, 67u, false},
    // Sprite2D.is_region_enabled: object_method_bind_ptrcall
    {"Sprite2D", "is_region_enabled", 36873697u, 68u, false},
    // Sprite2D.set_region_rect: object_method_bind_ptrcall
    {"Sprite2D", "set_region_rect", 2046264180u, 69u, false},
    // Sprite2D.get_region_rect: object_method_bind_ptrcall
    {"Sprite2D", "get_region_rect", 1639390495u, 70u, false},
    // AnimatedSprite2D.play: object_method_bind_ptrcall
    {"AnimatedSprite2D", "play", 3269405555u, 71u, false},
    // AnimatedSprite2D.stop: object_method_bind_ptrcall
    {"AnimatedSprite2D", "stop", 3218959716u, 72u, false},
    // AnimatedSprite2D.is_playing: object_method_bind_ptrcall
    {"AnimatedSprite2D", "is_playing", 36873697u, 73u, false},
    // AnimatedSprite2D.set_frame: object_method_bind_ptrcall
    {"AnimatedSprite2D", "set_frame", 1286410249u, 74u, false},
    // AnimatedSprite2D.get_frame: object_method_bind_ptrcall
    {"AnimatedSprite2D", "get_frame", 3905245786u, 75u, false},
    // AnimatedSprite2D.set_speed_scale: object_method_bind_ptrcall
    {"AnimatedSprite2D", "set_speed_scale", 373806689u, 76u, false},
    // AnimatedSprite2D.get_speed_scale: object_method_bind_ptrcall
    {"AnimatedSprite2D", "get_speed_scale", 1740695150u, 77u, false},
    // Camera2D.set_enabled: object_method_bind_ptrcall
    {"Camera2D", "set_enabled", 2586408642u, 78u, false},
    // Camera2D.is_enabled: object_method_bind_ptrcall
    {"Camera2D", "is_enabled", 36873697u, 79u, false},
    // Camera2D.set_zoom: object_method_bind_ptrcall
    {"Camera2D", "set_zoom", 743155724u, 80u, false},
    // Camera2D.get_zoom: object_method_bind_ptrcall
    {"Camera2D", "get_zoom", 3341600327u, 81u, false},
    // Camera2D.set_offset: object_method_bind_ptrcall
    {"Camera2D", "set_offset", 743155724u, 82u, false},
    // Camera2D.get_offset: object_method_bind_ptrcall
    {"Camera2D", "get_offset", 3341600327u, 83u, false},
    // Camera2D.make_current: object_method_bind_ptrcall
    {"Camera2D", "make_current", 3218959716u, 84u, false},
    // ColorRect.set_color: object_method_bind_ptrcall
    {"ColorRect", "set_color", 2920490490u, 85u, false},
    // ColorRect.get_color: object_method_bind_ptrcall
    {"ColorRect", "get_color", 3444240500u, 86u, false},
    // Control.set_position: object_method_bind_ptrcall
    {"Control", "set_position", 2436320129u, 87u, false},
    // Control.get_position: object_method_bind_ptrcall
    {"Control", "get_position", 3341600327u, 88u, false},
    // Control.set_global_position: object_method_bind_ptrcall
    {"Control", "set_global_position", 2436320129u, 89u, false},
    // Control.get_global_position: object_method_bind_ptrcall
    {"Control", "get_global_position", 3341600327u, 90u, false},
    // Control.get_global_rect: object_method_bind_ptrcall
    {"Control", "get_global_rect", 1639390495u, 91u, false},
    // Control.set_custom_minimum_size: object_method_bind_ptrcall
    {"Control", "set_custom_minimum_size", 743155724u, 92u, false},
    // Control.get_custom_minimum_size: object_method_bind_ptrcall
    {"Control", "get_custom_minimum_size", 3341600327u, 93u, false},
    // Control.set_scale: object_method_bind_ptrcall
    {"Control", "set_scale", 743155724u, 94u, false},
    // Control.get_scale: object_method_bind_ptrcall
    {"Control", "get_scale", 3341600327u, 95u, false},
    // Label.set_text: object_method_bind_ptrcall
    {"Label", "set_text", 83702148u, 96u, false},
    // Label.get_text: object_method_bind_ptrcall
    {"Label", "get_text", 201670096u, 97u, false},
    // BaseButton.set_disabled: object_method_bind_ptrcall
    {"BaseButton", "set_disabled", 2586408642u, 98u, false},
    // BaseButton.is_disabled: object_method_bind_ptrcall
    {"BaseButton", "is_disabled", 36873697u, 99u, false},
    // BaseButton.set_pressed: object_method_bind_ptrcall
    {"BaseButton", "set_pressed", 2586408642u, 100u, false},
    // BaseButton.is_pressed: object_method_bind_ptrcall
    {"BaseButton", "is_pressed", 36873697u, 101u, false},
    // Button.set_text: object_method_bind_ptrcall
    {"Button", "set_text", 83702148u, 102u, false},
    // Button.get_text: object_method_bind_ptrcall
    {"Button", "get_text", 201670096u, 103u, false},
    // TextureButton.set_texture_normal: object_method_bind_ptrcall
    {"TextureButton", "set_texture_normal", 4051416890u, 104u, false},
    // TextureButton.get_texture_normal: object_method_bind_ptrcall
    {"TextureButton", "get_texture_normal", 3635182373u, 105u, false},
    // TextureRect.set_texture: object_method_bind_ptrcall
    {"TextureRect", "set_texture", 4051416890u, 106u, false},
    // TextureRect.get_texture: object_method_bind_ptrcall
    {"TextureRect", "get_texture", 3635182373u, 107u, false},
    // TextureRect.set_flip_h: object_method_bind_ptrcall
    {"TextureRect", "set_flip_h", 2586408642u, 108u, false},
    // TextureRect.is_flipped_h: object_method_bind_ptrcall
    {"TextureRect", "is_flipped_h", 36873697u, 109u, false},
    // TextureRect.set_flip_v: object_method_bind_ptrcall
    {"TextureRect", "set_flip_v", 2586408642u, 110u, false},
    // TextureRect.is_flipped_v: object_method_bind_ptrcall
    {"TextureRect", "is_flipped_v", 36873697u, 111u, false},
    // Range.set_value: object_method_bind_ptrcall
    {"Range", "set_value", 373806689u, 112u, false},
    // Range.get_value: object_method_bind_ptrcall
    {"Range", "get_value", 1740695150u, 113u, false},
    // Range.set_min: object_method_bind_ptrcall
    {"Range", "set_min", 373806689u, 114u, false},
    // Range.get_min: object_method_bind_ptrcall
    {"Range", "get_min", 1740695150u, 115u, false},
    // Range.set_max: object_method_bind_ptrcall
    {"Range", "set_max", 373806689u, 116u, false},
    // Range.get_max: object_method_bind_ptrcall
    {"Range", "get_max", 1740695150u, 117u, false},
    // Range.set_step: object_method_bind_ptrcall
    {"Range", "set_step", 373806689u, 118u, false},
    // Range.get_step: object_method_bind_ptrcall
    {"Range", "get_step", 1740695150u, 119u, false},
    // Timer.set_wait_time: object_method_bind_ptrcall
    {"Timer", "set_wait_time", 373806689u, 120u, false},
    // Timer.get_wait_time: object_method_bind_ptrcall
    {"Timer", "get_wait_time", 1740695150u, 121u, false},
    // Timer.set_one_shot: object_method_bind_ptrcall
    {"Timer", "set_one_shot", 2586408642u, 122u, false},
    // Timer.is_one_shot: object_method_bind_ptrcall
    {"Timer", "is_one_shot", 36873697u, 123u, false},
    // Timer.start: object_method_bind_ptrcall
    {"Timer", "start", 1392008558u, 124u, false},
    // Timer.stop: object_method_bind_ptrcall
    {"Timer", "stop", 3218959716u, 125u, false},
    // Timer.is_stopped: object_method_bind_ptrcall
    {"Timer", "is_stopped", 36873697u, 126u, false},
    // Timer.get_time_left: object_method_bind_ptrcall
    {"Timer", "get_time_left", 1740695150u, 127u, false},
    // AudioStreamPlayer.set_stream: object_method_bind_ptrcall
    {"AudioStreamPlayer", "set_stream", 2210767741u, 128u, false},
    // AudioStreamPlayer.get_stream: object_method_bind_ptrcall
    {"AudioStreamPlayer", "get_stream", 160907539u, 129u, false},
    // AudioStreamPlayer.set_volume_db: object_method_bind_ptrcall
    {"AudioStreamPlayer", "set_volume_db", 373806689u, 130u, false},
    // AudioStreamPlayer.get_volume_db: object_method_bind_ptrcall
    {"AudioStreamPlayer", "get_volume_db", 1740695150u, 131u, false},
    // AudioStreamPlayer.set_pitch_scale: object_method_bind_ptrcall
    {"AudioStreamPlayer", "set_pitch_scale", 373806689u, 132u, false},
    // AudioStreamPlayer.get_pitch_scale: object_method_bind_ptrcall
    {"AudioStreamPlayer", "get_pitch_scale", 1740695150u, 133u, false},
    // AudioStreamPlayer.play: object_method_bind_ptrcall
    {"AudioStreamPlayer", "play", 1958160172u, 134u, false},
    // AudioStreamPlayer.stop: object_method_bind_ptrcall
    {"AudioStreamPlayer", "stop", 3218959716u, 135u, false},
    // AudioStreamPlayer.is_playing: object_method_bind_ptrcall
    {"AudioStreamPlayer", "is_playing", 36873697u, 136u, false},
    // Image.create_empty: object_method_bind_ptrcall
    {"Image", "create_empty", 986942177u, 137u, false},
    // Image.fill: object_method_bind_ptrcall
    {"Image", "fill", 2920490490u, 138u, false},
    // Image.get_width: object_method_bind_ptrcall
    {"Image", "get_width", 3905245786u, 139u, false},
    // Image.get_height: object_method_bind_ptrcall
    {"Image", "get_height", 3905245786u, 140u, false},
    // ImageTexture.create_from_image: object_method_bind_ptrcall
    {"ImageTexture", "create_from_image", 2775144163u, 141u, false},
    // ImageTexture.set_image: object_method_bind_ptrcall
    {"ImageTexture", "set_image", 532598488u, 142u, false},
    // ImageTexture.update: object_method_bind_ptrcall
    {"ImageTexture", "update", 532598488u, 143u, false},
    // ClassDB.is_parent_class: object_method_bind_ptrcall
    {"ClassDB", "is_parent_class", 471820014u, 144u, false},
};

static_assert(sizeof(GODOTCSX_API_METHODS) / sizeof(GODOTCSX_API_METHODS[0]) == GODOTCSX_METHOD_COUNT,
        "GodotCSX API method IDs must match the method table.");
