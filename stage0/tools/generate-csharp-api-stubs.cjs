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
    case 'bool': return { managed: 'bool', native: 'byte' };
    case 'int': {
      const managed = { int32: 'int', uint32: 'uint', uint64: 'ulong' }[meta] ?? 'long';
      return { managed, native: meta === 'uint64' ? 'ulong' : 'long' };
    }
    case 'float': return { managed: meta === 'float' ? 'float' : 'double', native: 'double' };
    case 'Vector2': return { managed: 'Vector2', native: 'Vector2' };
    case 'Node': return { managed: 'Node?', native: 'nint' };
    case 'StringName': return { managed: 'string', native: 'nint' };
    case 'Variant': return { managed: 'VariantHandle', native: 'nint' };
    case 'Callable': return { managed: 'CallableHandle', native: 'nint' };
    case 'enum::Node.InternalMode': return { managed: 'NodeInternalMode', native: 'long' };
    case 'enum::Error': return { managed: 'Error', native: 'long' };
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

function managedParameter(argument) {
  const info = typeInfo(argument.type, argument.meta);
  const managed = argument.type === 'Variant' ? 'VariantHandle?' : info.managed;
  let defaultValue = '';
  if (Object.hasOwn(argument, 'default_value')) {
    const value = argument.default_value;
    if (value === 'null' && argument.type === 'Variant') defaultValue = ' = null';
    else if (argument.type.startsWith('enum::') && /^-?\d+$/.test(value)) defaultValue = ` = (${managed})${value}`;
    else if (argument.type === 'bool' && ['true', 'false'].includes(value)) defaultValue = ` = ${value}`;
    else if (argument.type === 'int' && /^-?\d+$/.test(value)) defaultValue = ` = ${value}`;
    else throw new Error(`Unsupported default value for ${argument.name}: ${value}`);
  }
  return `${managed} ${parameterName(argument.name)}${defaultValue}`;
}

function parameters(method, includeInstance = true) {
  const result = (method.arguments ?? []).map(managedParameter);
  if (method.is_vararg) result.push('ReadOnlySpan<VariantHandle> arguments = default');
  if (includeInstance) result.unshift('nint instance');
  return result.join(', ');
}

function methodName(method) {
  return method.className + pascalCase(method.methodName);
}

function argumentStorage(method) {
  const lines = [];
  for (const [index, argument] of (method.arguments ?? []).entries()) {
    const name = parameterName(argument.name);
    const local = `argument${index}`;
    if (argument.type === 'StringName') {
      lines.push(`            using GodotNative.StringNameScope ${local} = new(${name});`);
      lines.push(`            nativeArguments[${index}] = ${local}.Pointer;`);
    } else if (argument.type === 'Variant') {
      lines.push(`            using GodotNative.VariantScope ${local} = new(${name});`);
      lines.push(`            nativeArguments[${index}] = ${local}.Pointer;`);
    } else if (argument.type === 'Callable') {
      lines.push(`            if (${name}.NativePointer == 0) throw new ArgumentException("Callable storage is null.", nameof(${name}));`);
      lines.push(`            nativeArguments[${index}] = ${name}.NativePointer;`);
    } else {
      let value = name;
      if (argument.type === 'bool') value = `${name} ? (byte)1 : (byte)0`;
      if (argument.type === 'Node') value = `${name} == null ? 0 : ${name}.Handle.Instance`;
      if (argument.type.startsWith('enum::')) value = `(long)${name}`;
      lines.push(`            ${typeInfo(argument.type, argument.meta).native} ${local} = ${value};`);
      lines.push(`            nativeArguments[${index}] = (nint)(&${local});`);
    }
  }
  return lines;
}

function methodAdapter(method) {
  const name = methodName(method);
  const result = typeInfo(method.return_value?.type ?? 'void', method.return_value?.meta);
  const signature = `        private static ${result.managed} Invoke${name}(${parameters(method)})`;
  if (method.is_vararg) {
    if (method.methodName !== 'emit_signal') throw new Error(`Unsupported vararg method ${name}`);
    return `${signature}
        {
            return InvokeEmitSignal(GodotApiMethod.${name}, instance, signal, arguments);
        }`;
  }
  const returnType = method.return_value?.type ?? 'void';
  const lines = [signature, '        {'];
  lines.push(`            nint* nativeArguments = stackalloc nint[${Math.max(1, (method.arguments ?? []).length)}];`);
  lines.push(...argumentStorage(method));
  if (returnType === 'StringName') {
    lines.push('            using StringNameScope result = new(string.Empty);');
    lines.push(`            InvokePtrcall(GodotApiMethod.${name}, instance, nativeArguments, result.Pointer);`);
    lines.push('            return ReadStringName(result.Pointer);');
  } else if (returnType === 'Variant') {
    lines.push('            nint storage = CreateNilVariant();');
    lines.push('            try');
    lines.push('            {');
    lines.push(`                InvokePtrcall(GodotApiMethod.${name}, instance, nativeArguments, storage);`);
    lines.push('                return VariantHandle.FromOwned(storage);');
    lines.push('            }');
    lines.push('            catch');
    lines.push('            {');
    lines.push('                DestroyVariant(storage);');
    lines.push('                throw;');
    lines.push('            }');
  } else if (returnType === 'void') {
    lines.push(`            InvokePtrcall(GodotApiMethod.${name}, instance, nativeArguments, 0);`);
  } else {
    lines.push(`            ${result.native} result = default;`);
    lines.push(`            InvokePtrcall(GodotApiMethod.${name}, instance, nativeArguments, (nint)(&result));`);
    if (returnType === 'Node') lines.push('            return result == 0 ? null : new Node(new NodeHandle(result));');
    else if (returnType === 'bool') lines.push('            return result != 0;');
    else if (result.managed !== result.native) lines.push(`            return (${result.managed})result;`);
    else lines.push('            return result;');
  }
  lines.push('        }');
  return lines.join('\n');
}

function wrapperSource(className, name, baseName) {
  const wrapperMethods = methods.filter(method => method.className === className).map(method => {
    const argumentsList = ['Handle.Instance', ...(method.arguments ?? []).map(argument => parameterName(argument.name))];
    if (method.is_vararg) argumentsList.push('arguments');
    const result = typeInfo(method.return_value?.type ?? 'void', method.return_value?.meta);
    return `        public ${result.managed} ${pascalCase(method.methodName)}(${parameters(method, false)}) => GodotNative.${methodName(method)}(${argumentsList.join(', ')});`;
  });
  return [
    `    public class ${name}${baseName ? ` : ${baseName}` : ''}`,
    '    {',
    ...(!baseName ? ['        internal readonly NodeHandle Handle;', ''] : []),
    `        public ${name}(NodeHandle handle)${baseName ? ' : base(handle)' : ''}`,
    '        {',
    ...(!baseName ? ['            Handle = handle;'] : []),
    '        }',
    '',
    wrapperMethods.join('\n\n'),
    '    }',
  ].join('\n');
}

const internalMode = api.classes.find(type => type.name === 'Node')?.enums?.find(value => value.name === 'InternalMode');
const error = api.global_enums?.find(value => value.name === 'Error');
const delegateDeclarations = methods.map(method => [
  `        public delegate ${typeInfo(method.return_value?.type ?? 'void', method.return_value?.meta).managed} ${methodName(method)}Delegate(${parameters(method)});`,
  `        public static ${methodName(method)}Delegate ${methodName(method)} = null!;`,
].join('\n')).join('\n\n');
const delegateInitializers = methods.map(method => `            ${methodName(method)} = Invoke${methodName(method)};`).join('\n');

const source = `// Generated from extension_api.json. Do not edit.
// IDs and method selection are shared with generate-godot-api-table.cjs.
// MethodBind values are data pointers dispatched through the GDExtension interfaces.
#nullable enable
using System;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Text;

namespace Godot
{
    public enum GodotApiMethod
    {
${methods.map(method => `        ${methodName(method)} = ${method.id},`).join('\n')}
        Count = ${methods.length}
    }

${enumSource('NodeInternalMode', internalMode?.values)}

${enumSource('Error', error?.values)}

    [StructLayout(LayoutKind.Sequential)]
    public readonly struct NodeHandle
    {
        public readonly nint Instance;
        public NodeHandle(nint instance) => Instance = instance;
        public bool IsValid => Instance != 0;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct Vector2
    {
        public float X;
        public float Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal unsafe struct GodotCSXNativeApi
    {
        public nint PtrcallFn;
        public nint CallFn;
        public fixed uint Methods[${methods.length}];
        public nint StringNameNewWithUtf8CharsAndLenFn;
        public nint StringNameDestroyFn;
        public nint StringNameToUtf8Fn;
        public nint VariantNewNilFn;
        public nint VariantDestroyFn;
        public nint VariantFromStringNameFn;
        public nint VariantToIntFn;
        public uint StructSize;
        public uint MethodsOffset;
        public uint MethodCount;
        public uint StringNameSize;
        public uint VariantSize;
    }

    public sealed unsafe class VariantHandle : IDisposable
    {
        private nint _storage;
        private readonly bool _owned;
        public nint NativePointer => _storage != 0 ? _storage : throw new ObjectDisposedException(nameof(VariantHandle));
        public VariantHandle(nint nativePointer) => _storage = nativePointer;
        private VariantHandle(nint nativePointer, bool owned)
        {
            _storage = nativePointer;
            _owned = owned;
        }
        public static VariantHandle CreateNil() => new(GodotNative.CreateNilVariant(), true);
        internal static VariantHandle FromOwned(nint storage) => new(storage, true);
        public void Dispose()
        {
            if (_storage == 0) return;
            if (_owned) GodotNative.DestroyVariant(_storage);
            _storage = 0;
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    public readonly struct CallableHandle
    {
        public readonly nint NativePointer;
        public CallableHandle(nint nativePointer) => NativePointer = nativePointer;
    }

    public static unsafe class GodotNative
    {
        [StructLayout(LayoutKind.Sequential)]
        private struct CallError
        {
            public int Error;
            public int Argument;
            public int Expected;
        }

        // The official WASM SDK discovers interpreter trampolines from these delegate signatures.
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate void PtrcallDelegate(nint methodBind, nint instance, nint* arguments, void* result);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate void CallDelegate(nint methodBind, nint instance, nint* arguments, long argumentCount, nint result, CallError* error);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate void StringNameNewDelegate(nint storage, byte* bytes, long byteCount);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate void DestructorDelegate(nint storage);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate int StringNameToUtf8Delegate(nint storage, byte* buffer, int capacity);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate void VariantConstructorDelegate(nint destination, nint source);

        private static readonly nint[] _methodBinds = new nint[${methods.length}];
        private static PtrcallDelegate _ptrcall = null!;
        private static CallDelegate _call = null!;
        private static StringNameNewDelegate _stringNameNew = null!;
        private static DestructorDelegate _stringNameDestroy = null!;
        private static StringNameToUtf8Delegate _stringNameToUtf8 = null!;
        private static DestructorDelegate _variantNewNil = null!;
        private static DestructorDelegate _variantDestroy = null!;
        private static VariantConstructorDelegate _variantFromStringName = null!;
        private static VariantConstructorDelegate _variantToInt = null!;
        private static uint _stringNameSize;
        private static uint _variantSize;

${delegateDeclarations}

        public static void Initialize(nint apiPointer)
        {
            if (apiPointer == 0) throw new ArgumentNullException(nameof(apiPointer));
            if (IntPtr.Size != sizeof(uint)) throw new PlatformNotSupportedException("GodotCSXNativeApi requires 32-bit WebAssembly pointers.");
            GodotCSXNativeApi api = *(GodotCSXNativeApi*)apiPointer;
            nint methodsOffset = Marshal.OffsetOf<GodotCSXNativeApi>(nameof(GodotCSXNativeApi.Methods));
            if (api.StructSize != sizeof(GodotCSXNativeApi) || api.MethodsOffset != (nuint)methodsOffset || api.MethodCount != (uint)GodotApiMethod.Count)
                throw new InvalidOperationException($"Godot API layout mismatch. Native size={api.StructSize}, methods offset={api.MethodsOffset}, count={api.MethodCount}. Managed size={sizeof(GodotCSXNativeApi)}, offset={methodsOffset}, count={(int)GodotApiMethod.Count}.");
            if (api.PtrcallFn == 0 || api.CallFn == 0 ||
                api.StringNameNewWithUtf8CharsAndLenFn == 0 || api.StringNameDestroyFn == 0 || api.StringNameToUtf8Fn == 0 ||
                api.VariantNewNilFn == 0 || api.VariantDestroyFn == 0 || api.VariantFromStringNameFn == 0 || api.VariantToIntFn == 0 ||
                api.StringNameSize == 0 || api.VariantSize == 0)
                throw new InvalidOperationException("The native Godot API table is incomplete.");
            _ptrcall = Marshal.GetDelegateForFunctionPointer<PtrcallDelegate>(api.PtrcallFn);
            _call = Marshal.GetDelegateForFunctionPointer<CallDelegate>(api.CallFn);
            _stringNameNew = Marshal.GetDelegateForFunctionPointer<StringNameNewDelegate>(api.StringNameNewWithUtf8CharsAndLenFn);
            _stringNameDestroy = Marshal.GetDelegateForFunctionPointer<DestructorDelegate>(api.StringNameDestroyFn);
            _stringNameToUtf8 = Marshal.GetDelegateForFunctionPointer<StringNameToUtf8Delegate>(api.StringNameToUtf8Fn);
            _variantNewNil = Marshal.GetDelegateForFunctionPointer<DestructorDelegate>(api.VariantNewNilFn);
            _variantDestroy = Marshal.GetDelegateForFunctionPointer<DestructorDelegate>(api.VariantDestroyFn);
            _variantFromStringName = Marshal.GetDelegateForFunctionPointer<VariantConstructorDelegate>(api.VariantFromStringNameFn);
            _variantToInt = Marshal.GetDelegateForFunctionPointer<VariantConstructorDelegate>(api.VariantToIntFn);
            _stringNameSize = api.StringNameSize;
            _variantSize = api.VariantSize;
            uint* methods = api.Methods;
            for (int index = 0; index < (int)GodotApiMethod.Count; index++)
            {
                if (methods[index] == 0) throw new InvalidOperationException($"Godot method bind {index} is null.");
                _methodBinds[index] = (nint)(nuint)methods[index];
            }
${delegateInitializers}
            Console.WriteLine($"GODOTCSX_API_TABLE=PASS methods={api.MethodCount} size={api.StructSize} offset={api.MethodsOffset}");
        }

        private static void InvokePtrcall(GodotApiMethod method, nint instance, nint* arguments, nint result)
        {
            _ptrcall(_methodBinds[(int)method], instance, arguments, (void*)result);
        }

        internal static nint CreateNilVariant()
        {
            nint storage = (nint)NativeMemory.Alloc(_variantSize);
            if (storage == 0) throw new OutOfMemoryException();
            _variantNewNil(storage);
            return storage;
        }

        internal static void DestroyVariant(nint storage)
        {
            _variantDestroy(storage);
            NativeMemory.Free((void*)storage);
        }

        internal ref struct VariantScope
        {
            public nint Pointer { get; }
            private readonly bool _owned;
            public VariantScope(VariantHandle? value)
            {
                _owned = value == null;
                Pointer = value == null ? CreateNilVariant() : value.NativePointer;
            }
            public void Dispose()
            {
                if (_owned) DestroyVariant(Pointer);
            }
        }

        internal ref struct StringNameScope
        {
            public nint Pointer { get; }
            public StringNameScope(string value)
            {
                ArgumentNullException.ThrowIfNull(value);
                byte[] bytes = Encoding.UTF8.GetBytes(value);
                Pointer = (nint)NativeMemory.Alloc(_stringNameSize);
                if (Pointer == 0) throw new OutOfMemoryException();
                byte empty = 0;
                fixed (byte* buffer = bytes) _stringNameNew(Pointer, bytes.Length == 0 ? &empty : buffer, bytes.Length);
            }
            public void Dispose()
            {
                _stringNameDestroy(Pointer);
                NativeMemory.Free((void*)Pointer);
            }
        }

        private static string ReadStringName(nint storage)
        {
            int byteCount = _stringNameToUtf8(storage, null, 0);
            if (byteCount < 0) throw new InvalidOperationException("Godot returned an invalid StringName length.");
            byte[] bytes = new byte[byteCount];
            fixed (byte* buffer = bytes)
            {
                int written = _stringNameToUtf8(storage, buffer, byteCount);
                if (written != byteCount) throw new InvalidOperationException("Godot StringName conversion changed length.");
            }
            return Encoding.UTF8.GetString(bytes);
        }

        private static Error InvokeEmitSignal(GodotApiMethod method, nint instance, string signal, ReadOnlySpan<VariantHandle> arguments)
        {
            using StringNameScope name = new(signal);
            nint signalVariant = (nint)NativeMemory.Alloc(_variantSize);
            if (signalVariant == 0) throw new OutOfMemoryException();
            _variantFromStringName(signalVariant, name.Pointer);
            try
            {
                nint[] argumentPointers = new nint[checked(arguments.Length + 1)];
                argumentPointers[0] = signalVariant;
                for (int index = 0; index < arguments.Length; index++) argumentPointers[index + 1] = arguments[index].NativePointer;
                nint result = (nint)NativeMemory.Alloc(_variantSize);
                if (result == 0) throw new OutOfMemoryException();
                fixed (nint* nativeArguments = argumentPointers)
                {
                    CallError error = default;
                    _call(_methodBinds[(int)method], instance, nativeArguments, argumentPointers.Length, result, &error);
                    try
                    {
                        if (error.Error != 0) throw new InvalidOperationException($"Godot call error {error.Error}, argument {error.Argument}, expected {error.Expected}.");
                        long value = default;
                        _variantToInt((nint)(&value), result);
                        return (Error)value;
                    }
                    finally
                    {
                        DestroyVariant(result);
                    }
                }
            }
            finally
            {
                DestroyVariant(signalVariant);
            }
        }

${methods.map(methodAdapter).join('\n\n')}
    }

${[['Object', 'GodotObject', null], ['Node', 'Node', 'GodotObject'], ['Node2D', 'Node2D', 'Node']].map(([className, name, baseName]) => wrapperSource(className, name, baseName)).join('\n\n')}
}
`;

fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, source);
console.log(JSON.stringify({ apiPath, outputPath, methodCount: methods.length, methods }, null, 2));
