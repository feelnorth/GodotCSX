#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readOption, loadApiSubset } = require('./godot-api-subset.cjs');

const apiPath = path.resolve(readOption('--api'));
const outputPath = path.resolve(readOption('--output'));
const { methods } = loadApiSubset(apiPath);
const source = [
  '// Generated from the Godot extension_api.json. Do not edit.',
  '#pragma once',
  '',
  'enum GodotCSXApiMethod {',
  ...methods.map(method => `    ${method.enumId} = ${method.id},`),
  `    GODOTCSX_METHOD_COUNT = ${methods.length}`,
  '};',
  '',
  '// Obtain these registration functions through GDExtension::get_interface_function:',
  '// classdb_register_extension_class',
  '// classdb_register_extension_class_method',
  '// classdb_register_extension_class_property',
  '// Registration uses the GDExtension interface table directly.',
  '',
  'struct GodotCSXApiMethodDescription {',
  '    const char *class_name;',
  '    const char *method_name;',
  '    unsigned int hash;',
  '    unsigned int method_id;',
  '    bool is_vararg;',
  '};',
  '',
  'static constexpr GodotCSXApiMethodDescription GODOTCSX_API_METHODS[] = {',
  ...methods.map(method => [
    `    // ${method.className}.${method.methodName}: ${method.callKind}`,
    `    {"${method.declaringClass}", "${method.methodName}", ${method.hash}u, ${method.id}u, ${Boolean(method.is_vararg)}},`,
  ].join('\n')),
  '};',
  '',
  'static_assert(sizeof(GODOTCSX_API_METHODS) / sizeof(GODOTCSX_API_METHODS[0]) == GODOTCSX_METHOD_COUNT,',
  '        "GodotCSX API method IDs must match the method table.");',
  '',
].join('\n');
fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, source);
console.log(JSON.stringify({ apiPath, outputPath, methods }, null, 2));
