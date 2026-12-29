'use strict';

const fs = require('node:fs');

// Existing method IDs (0..37) are ABI slots and must remain strictly stable when extending the subset.
const requestedMethods = [
  // === Stage 1 Frozen ABI Slots (0..37) ===
  ['Node', 'get_child_count'],
  ['Node2D', 'get_position'],
  ['Node2D', 'set_position'],
  ['Node', 'add_child'],
  ['Node', 'remove_child'],
  ['Node', 'get_name'],
  ['Node', 'set_name'],
  ['Node', 'queue_free'],
  ['Node', 'get_parent'],
  ['Node', 'is_inside_tree'],
  ['Node', 'emit_signal'],
  ['Node', 'connect'],
  ['Node2D', 'get_rotation'],
  ['Node2D', 'set_rotation'],
  ['Node2D', 'get_scale'],
  ['Node2D', 'set_scale'],
  ['Node2D', 'get_global_position'],
  ['Node2D', 'set_global_position'],
  ['Object', 'get_instance_id'],
  ['Object', 'set_meta'],
  ['Object', 'get_meta'],
  ['Object', 'has_meta'],
  ['Node', 'connect', 'NodeSignalConnect'],
  ['Node', 'emit_signal', 'NodeSignalEmit'],
  ['Node', 'is_connected'],
  ['Node', 'disconnect'],
  ['Object', 'get_script'],
  ['Object', 'set_script'],
  ['Object', 'get'],
  ['Object', 'set'],
  ['PackedScene', 'instantiate'],
  ['ResourceLoader', 'load'],
  ['ClassDB', 'instantiate'],
  ['Object', 'add_user_signal'],
  ['Control', 'get_size'],
  ['Control', 'set_size'],
  ['CanvasItem', 'is_visible_in_tree'],
  ['CanvasItem', 'set_visible'],

  // === Stage 2-001 Commercial 2D Gameplay, UI, Timer, Audio & Texture Extensions (38+) ===
  // Scene tree & hierarchy
  ['Node', 'get_child'],
  ['Node', 'get_node_or_null'],
  ['Node', 'has_node'],
  ['Node', 'set_process'],
  ['Node', 'is_processing'],
  ['Node', 'is_queued_for_deletion'],
  ['CanvasItem', 'is_visible'],
  ['CanvasItem', 'set_modulate'],
  ['CanvasItem', 'get_modulate'],
  ['CanvasItem', 'set_self_modulate'],
  ['CanvasItem', 'get_self_modulate'],
  ['CanvasItem', 'set_z_index'],
  ['CanvasItem', 'get_z_index'],
  ['CanvasLayer', 'set_layer'],
  ['CanvasLayer', 'get_layer'],
  ['CanvasLayer', 'set_visible'],
  ['CanvasLayer', 'is_visible'],
  ['CanvasLayer', 'set_offset'],
  ['CanvasLayer', 'get_offset'],

  // 2D visual & camera
  ['Sprite2D', 'set_texture'],
  ['Sprite2D', 'get_texture'],
  ['Sprite2D', 'set_centered'],
  ['Sprite2D', 'is_centered'],
  ['Sprite2D', 'set_offset'],
  ['Sprite2D', 'get_offset'],
  ['Sprite2D', 'set_flip_h'],
  ['Sprite2D', 'is_flipped_h'],
  ['Sprite2D', 'set_flip_v'],
  ['Sprite2D', 'is_flipped_v'],
  ['Sprite2D', 'set_region_enabled'],
  ['Sprite2D', 'is_region_enabled'],
  ['Sprite2D', 'set_region_rect'],
  ['Sprite2D', 'get_region_rect'],
  ['AnimatedSprite2D', 'play'],
  ['AnimatedSprite2D', 'stop'],
  ['AnimatedSprite2D', 'is_playing'],
  ['AnimatedSprite2D', 'set_frame'],
  ['AnimatedSprite2D', 'get_frame'],
  ['AnimatedSprite2D', 'set_speed_scale'],
  ['AnimatedSprite2D', 'get_speed_scale'],
  ['Camera2D', 'set_enabled'],
  ['Camera2D', 'is_enabled'],
  ['Camera2D', 'set_zoom'],
  ['Camera2D', 'get_zoom'],
  ['Camera2D', 'set_offset'],
  ['Camera2D', 'get_offset'],
  ['Camera2D', 'make_current'],
  ['ColorRect', 'set_color'],
  ['ColorRect', 'get_color'],

  // Commercial 2D UI controls
  ['Control', 'set_position'],
  ['Control', 'get_position'],
  ['Control', 'set_global_position'],
  ['Control', 'get_global_position'],
  ['Control', 'get_global_rect'],
  ['Control', 'set_custom_minimum_size'],
  ['Control', 'get_custom_minimum_size'],
  ['Control', 'set_scale'],
  ['Control', 'get_scale'],
  ['Label', 'set_text'],
  ['Label', 'get_text'],
  ['BaseButton', 'set_disabled'],
  ['BaseButton', 'is_disabled'],
  ['BaseButton', 'set_pressed'],
  ['BaseButton', 'is_pressed'],
  ['Button', 'set_text'],
  ['Button', 'get_text'],
  ['TextureButton', 'set_texture_normal'],
  ['TextureButton', 'get_texture_normal'],
  ['TextureRect', 'set_texture'],
  ['TextureRect', 'get_texture'],
  ['TextureRect', 'set_flip_h'],
  ['TextureRect', 'is_flipped_h'],
  ['TextureRect', 'set_flip_v'],
  ['TextureRect', 'is_flipped_v'],
  ['Range', 'set_value'],
  ['Range', 'get_value'],
  ['Range', 'set_min'],
  ['Range', 'get_min'],
  ['Range', 'set_max'],
  ['Range', 'get_max'],
  ['Range', 'set_step'],
  ['Range', 'get_step'],

  // Timer, Audio, Runtime Texture & ClassDB helpers
  ['Timer', 'set_wait_time'],
  ['Timer', 'get_wait_time'],
  ['Timer', 'set_one_shot'],
  ['Timer', 'is_one_shot'],
  ['Timer', 'start'],
  ['Timer', 'stop'],
  ['Timer', 'is_stopped'],
  ['Timer', 'get_time_left'],
  ['AudioStreamPlayer', 'set_stream'],
  ['AudioStreamPlayer', 'get_stream'],
  ['AudioStreamPlayer', 'set_volume_db'],
  ['AudioStreamPlayer', 'get_volume_db'],
  ['AudioStreamPlayer', 'set_pitch_scale'],
  ['AudioStreamPlayer', 'get_pitch_scale'],
  ['AudioStreamPlayer', 'play'],
  ['AudioStreamPlayer', 'stop'],
  ['AudioStreamPlayer', 'is_playing'],
  ['Image', 'create_empty'],
  ['Image', 'fill'],
  ['Image', 'get_width'],
  ['Image', 'get_height'],
  ['ImageTexture', 'create_from_image'],
  ['ImageTexture', 'set_image'],
  ['ImageTexture', 'update'],
  ['ClassDB', 'is_parent_class'],
];

function readOption(name) {
  const index = process.argv.indexOf(name);
  const value = process.argv[index + 1];
  if (index < 0 || !value || value.startsWith('--')) {
    throw new Error(`Missing required option ${name}`);
  }
  return value;
}

function loadApiSubset(apiPath) {
  const api = JSON.parse(fs.readFileSync(apiPath, 'utf8'));
  const classes = new Map(api.classes.map(type => [type.name, type]));
  const methods = requestedMethods.map(([className, methodName, bindingName], id) => {
    let owner = classes.get(className);
    const visited = new Set();
    while (owner && !visited.has(owner.name)) {
      visited.add(owner.name);
      const method = owner.methods?.find(candidate => candidate.name === methodName);
      if (method) {
        if (!Number.isInteger(method.hash) || method.hash < 0 || method.hash > 0xffffffff) {
          throw new Error(`Godot API has no valid hash for ${className}.${methodName}`);
        }
        if (method.is_virtual) {
          throw new Error(`Unsupported virtual binding kind for ${className}.${methodName}`);
        }
        return {
          ...method,
          id,
          className,
          declaringClass: owner.name,
          methodName,
          bindingName: bindingName ?? `${className}${methodName.split('_').map(part => part[0].toUpperCase() + part.slice(1).toLowerCase()).join('')}`,
          enumId: `GODOTCSX_METHOD_${bindingName ? bindingName.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase() : `${className.toUpperCase()}_${methodName.toUpperCase()}`}`,
          callKind: method.is_vararg ? 'object_method_bind_call' : 'object_method_bind_ptrcall',
        };
      }
      owner = classes.get(owner.inherits);
    }
    throw new Error(`Godot API is missing ${className}.${methodName} (including inherited methods)`);
  });
  return { api, methods };
}

module.exports = { readOption, loadApiSubset, requestedMethods };
