'use strict';

const fs = require('node:fs');

// Existing method IDs are ABI slots and must remain stable when extending the subset.
const requestedMethods = [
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
        if (method.is_static || method.is_virtual) {
          throw new Error(`Unsupported binding kind for ${className}.${methodName}`);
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

module.exports = { readOption, loadApiSubset };
