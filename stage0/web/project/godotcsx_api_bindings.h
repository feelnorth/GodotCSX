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
    GODOTCSX_METHOD_COUNT = 22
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
};

static_assert(sizeof(GODOTCSX_API_METHODS) / sizeof(GODOTCSX_API_METHODS[0]) == GODOTCSX_METHOD_COUNT,
        "GodotCSX API method IDs must match the method table.");
