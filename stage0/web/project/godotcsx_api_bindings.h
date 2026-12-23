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
    GODOTCSX_METHOD_COUNT = 38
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
};

static_assert(sizeof(GODOTCSX_API_METHODS) / sizeof(GODOTCSX_API_METHODS[0]) == GODOTCSX_METHOD_COUNT,
        "GodotCSX API method IDs must match the method table.");
