#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readOption, loadApiSubset } = require('./godot-api-subset.cjs');

const apiPath = path.resolve(readOption('--api'));
const outputPath = path.resolve(readOption('--output'));
const { api, methods } = loadApiSubset(apiPath);

function pascalCase(name) {
  return name.split('_').map(part => part[0].toUpperCase() + part.slice(1).toLowerCase()).join('');
}

function parameterName(name) {
  const converted = name.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
  return ['default', 'internal'].includes(converted) ? `@${converted}` : converted;
}

function typeInfo(type, meta) {
  switch (type) {
    case 'void': return { managed: 'void', native: 'void' };
    case 'bool': return { managed: 'bool', native: 'bool' };
    case 'int': {
      const integerType = { int32: 'int', uint32: 'uint', uint64: 'ulong' }[meta] ?? 'long';
      return { managed: integerType, native: integerType };
    }
    case 'float': return { managed: meta === 'float' ? 'float' : 'double', native: meta === 'float' ? 'float' : 'double' };
    case 'Vector2': return { managed: 'Vector2', native: 'Vector2' };
    case 'Node': return { managed: 'Node', native: 'ulong' };
    case 'StringName':
    case 'Variant':
    case 'Callable': return { managed: `${type}Handle`, native: 'nint' };
    case 'enum::Node.InternalMode': return { managed: 'NodeInternalMode', native: 'NodeInternalMode' };
    case 'enum::Error': return { managed: 'Error', native: 'Error' };
    default: throw new Error(`Unsupported Stage 1 API type ${type}`);
  }
}

function enumSource(typeName, values) {
  if (!values?.length) throw new Error(`Godot API is missing enum ${typeName}`);
  return [
    `    public enum ${typeName}`,
    '    {',
    ...values.map(value => `        ${value.name} = ${value.value},`),
    '    }',
  ].join('\n');
}

function nativeParameter(argument) {
  const info = typeInfo(argument.type, argument.meta);
  const marshal = argument.type === 'bool' ? '[MarshalAs(UnmanagedType.I1)] ' : '';
  return `${marshal}${info.native} ${parameterName(argument.name)}`;
}

function managedParameter(argument) {
  const info = typeInfo(argument.type, argument.meta);
  let defaultValue = '';
  if (Object.hasOwn(argument, 'default_value')) {
    const value = argument.default_value;
    if (value === 'null' && argument.type === 'Variant') defaultValue = ' = default';
    else if (argument.type.startsWith('enum::') && /^-?\d+$/.test(value)) defaultValue = ` = (${info.managed})${value}`;
    else if (argument.type === 'bool' && ['true', 'false'].includes(value)) defaultValue = ` = ${value}`;
    else if (argument.type === 'int' && /^-?\d+$/.test(value)) defaultValue = ` = ${value}`;
    else throw new Error(`Unsupported default value for ${argument.name}: ${value}`);
  }
  return `${info.managed} ${parameterName(argument.name)}${defaultValue}`;
}

function nativeArgument(argument) {
  const name = parameterName(argument.name);
  if (argument.type === 'Node') return `${name}.Handle.InstanceId`;
  if (['StringName', 'Variant', 'Callable'].includes(argument.type)) return `${name}.NativePointer`;
  return name;
}

const nativeMethods = methods.map(method => {
  const name = method.className + pascalCase(method.methodName);
  const returnType = typeInfo(method.return_value?.type ?? 'void', method.return_value?.meta).native;
  const parameters = ['ulong instanceId', ...(method.arguments ?? []).map(nativeParameter)];
  if (method.is_vararg) parameters.push('nint* arguments', 'int argumentCount');
  return [
    `        // ${method.declaringClass}.${method.methodName}, hash ${method.hash}, ${method.callKind}.`,
    '        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]',
    ...(returnType === 'bool' ? ['        [return: MarshalAs(UnmanagedType.I1)]'] : []),
    `        public delegate ${returnType} ${name}Delegate(${parameters.join(', ')});`,
    `        public static ${name}Delegate ${name} = null!;`,
  ].join('\n');
}).join('\n\n');

function wrapperMethod(method) {
  const returnValue = method.return_value ?? { type: 'void' };
  const info = typeInfo(returnValue.type, returnValue.meta);
  const managedReturn = returnValue.type === 'Node' ? 'Node?' : info.managed;
  const parameters = (method.arguments ?? []).map(managedParameter);
  const argumentsList = ['Handle.InstanceId', ...(method.arguments ?? []).map(nativeArgument)];
  const delegateName = method.className + pascalCase(method.methodName);
  if (method.is_vararg) {
    parameters.push('ReadOnlySpan<VariantHandle> arguments = default');
    argumentsList.push('(nint*)argumentPointers', 'arguments.Length');
    return [
      `        public unsafe ${managedReturn} ${pascalCase(method.methodName)}(${parameters.join(', ')})`,
      '        {',
      '            fixed (VariantHandle* argumentPointers = arguments)',
      '            {',
      `                return GodotNative.${delegateName}(${argumentsList.join(', ')});`,
      '            }',
      '        }',
    ].join('\n');
  }
  let call = `GodotNative.${delegateName}(${argumentsList.join(', ')})`;
  if (returnValue.type === 'Node') {
    return [
      `        public ${managedReturn} ${pascalCase(method.methodName)}(${parameters.join(', ')})`,
      '        {',
      `            ulong instanceId = ${call};`,
      '            return instanceId == 0 ? null : new Node(new NodeHandle(instanceId));',
      '        }',
    ].join('\n');
  }
  if (['StringName', 'Variant', 'Callable'].includes(returnValue.type)) call = `new ${info.managed}(${call})`;
  return `        public ${managedReturn} ${pascalCase(method.methodName)}(${parameters.join(', ')}) => ${call};`;
}

const wrappers = [['Object', 'GodotObject', null], ['Node', 'Node', 'GodotObject'], ['Node2D', 'Node2D', 'Node']].map(([className, name, baseName]) => [
  `    public class ${name}${baseName ? ` : ${baseName}` : ''}`,
  '    {',
  ...(!baseName ? ['        protected readonly NodeHandle Handle;', ''] : []),
  `        public ${name}(NodeHandle handle)${baseName ? ' : base(handle)' : ''}`,
  '        {',
  ...(!baseName ? ['            Handle = handle;'] : []),
  '        }',
  '',
  methods.filter(method => method.className === className).map(wrapperMethod).join('\n\n'),
  '    }',
].join('\n')).join('\n\n');

const opaqueHandles = ['StringName', 'Variant', 'Callable'].map(type => [
  '    [StructLayout(LayoutKind.Sequential)]',
  `    public readonly struct ${type}Handle`,
  '    {',
  '        public readonly nint NativePointer;',
  `        public ${type}Handle(nint nativePointer) => NativePointer = nativePointer;`,
  '    }',
].join('\n')).join('\n\n');

const internalMode = api.classes.find(type => type.name === 'Node')?.enums?.find(value => value.name === 'InternalMode');
const error = api.global_enums?.find(value => value.name === 'Error');
const source = [
  '// Generated from extension_api.json. Do not edit.',
  '// Stage 1 subset only，不是完整 GodotSharp 替代。',
  '// Method selection and IDs are shared with generate-godot-api-table.cjs.',
  '// Delegate slots are populated by the binding initialization in STAGE1-002.',
  '// StringName, Variant and Callable storage is supplied and managed by native shims.',
  '// emit_signal uses object_method_bind_call with Variant argument pointers.',
  '#nullable enable',
  'using System;',
  'using System.Runtime.InteropServices;',
  '',
  'namespace Godot',
  '{',
  '    public enum GodotApiMethod',
  '    {',
  ...methods.map(method => `        ${method.className}${pascalCase(method.methodName)} = ${method.id},`),
  `        Count = ${methods.length}`,
  '    }',
  '',
  enumSource('NodeInternalMode', internalMode?.values),
  '',
  enumSource('Error', error?.values),
  '',
  '    [StructLayout(LayoutKind.Sequential)]',
  '    public readonly struct NodeHandle',
  '    {',
  '        public readonly ulong InstanceId;',
  '        public NodeHandle(ulong id) => InstanceId = id;',
  '        public bool IsValid => InstanceId != 0;',
  '    }',
  '',
  '    [StructLayout(LayoutKind.Sequential)]',
  '    public struct Vector2',
  '    {',
  '        public float X;',
  '        public float Y;',
  '    }',
  '',
  opaqueHandles,
  '',
  '    public static unsafe class GodotNative',
  '    {',
  nativeMethods,
  '    }',
  '',
  wrappers,
  '}',
  '',
].join('\n');

fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, source);
console.log(JSON.stringify({ apiPath, outputPath, methodCount: methods.length, methods }, null, 2));
