'use strict';

const fs = require('node:fs');

// Keep the first three IDs stable for the Stage 0 binding probes.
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
  const methods = requestedMethods.map(([className, methodName], id) => {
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
          enumId: `GODOTCSX_METHOD_${className.toUpperCase()}_${methodName.toUpperCase()}`,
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
