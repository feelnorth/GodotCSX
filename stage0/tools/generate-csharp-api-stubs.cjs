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
  return ['abstract', 'as', 'base', 'bool', 'break', 'byte', 'case', 'catch', 'char', 'checked', 'class', 'const', 'continue', 'decimal', 'default', 'delegate', 'do', 'double', 'else', 'enum', 'event', 'explicit', 'extern', 'false', 'finally', 'fixed', 'float', 'for', 'foreach', 'goto', 'if', 'implicit', 'in', 'int', 'interface', 'internal', 'is', 'lock', 'long', 'namespace', 'new', 'null', 'object', 'operator', 'out', 'override', 'params', 'private', 'protected', 'public', 'readonly', 'ref', 'return', 'sbyte', 'sealed', 'short', 'sizeof', 'stackalloc', 'static', 'string', 'struct', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'uint', 'ulong', 'unchecked', 'unsafe', 'ushort', 'using', 'virtual', 'void', 'volatile', 'while'].includes(converted) ? `@${converted}` : converted;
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
    case 'Resource': return { managed: 'Resource?', native: 'nint' };
    case 'String': return { managed: 'string', native: 'nint' };
    case 'StringName': return { managed: 'string', native: 'nint' };
    case 'Variant': return { managed: 'VariantHandle', native: 'nint' };
    case 'Callable': return { managed: 'CallableHandle', native: 'nint' };
    case 'Array': return { managed: 'ArrayHandle?', native: 'nint' };
    case 'enum::Node.InternalMode': return { managed: 'NodeInternalMode', native: 'long' };
    case 'enum::PackedScene.GenEditState': return { managed: 'PackedSceneGenEditState', native: 'long' };
    case 'enum::ResourceLoader.CacheMode': return { managed: 'ResourceLoaderCacheMode', native: 'long' };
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
    if (value === '[]' && argument.type === 'Array') defaultValue = ' = null';
    else if (value === 'null' && argument.type === 'Variant') defaultValue = ' = null';
    else if (argument.type.startsWith('enum::') && /^-?\d+$/.test(value)) defaultValue = ` = (${managed})${value}`;
    else if (argument.type === 'String' && value.startsWith('"') && value.endsWith('"')) defaultValue = ` = ${value}`;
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
  return method.bindingName;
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
      lines.push(`            nativeArguments[${index}] = ${name}.NativePointer;`);
    } else if (argument.type === 'String') {
      lines.push(`            using GodotNative.StringScope ${local} = new(${name});`);
      lines.push(`            nativeArguments[${index}] = ${local}.Pointer;`);
    } else if (argument.type === 'Array') {
      lines.push(`            using GodotNative.ArrayScope ${local} = new(${name});`);
      lines.push(`            nativeArguments[${index}] = ${local}.Pointer;`);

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
  if (returnType === 'Resource') {
    lines.push('            nint reference = CreateResourceReference();');
    lines.push('            try');
    lines.push('            {');
    lines.push(`                InvokePtrcall(GodotApiMethod.${name}, instance, nativeArguments, reference);`);
    lines.push('                if (GetResourceObject(reference) != 0) return new Resource(reference);');
    lines.push('            }');
    lines.push('            catch');
    lines.push('            {');
    lines.push('                DestroyResourceReference(reference);');
    lines.push('                throw;');
    lines.push('            }');
    lines.push('            DestroyResourceReference(reference);');
    lines.push('            return null;');
  } else if (returnType === 'StringName') {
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
  const seen = new Set();
  const wrapperMethods = methods.filter(method => method.className === className).flatMap(method => {
    const publicName = method.bindingName === `${className}${pascalCase(method.methodName)}` ? pascalCase(method.methodName) : method.bindingName.slice(className.length);
    if (seen.has(publicName)) return [];
    seen.add(publicName);
    const argumentsList = ['Handle.Instance', ...(method.arguments ?? []).map(argument => parameterName(argument.name))];
    if (method.is_vararg) argumentsList.push('arguments');
    const result = typeInfo(method.return_value?.type ?? 'void', method.return_value?.meta);
    return [`        public ${result.managed} ${publicName}(${parameters(method, false)}) => GodotNative.${methodName(method)}(${argumentsList.join(', ')});`];
  });
  return [
    `    public class ${name}${baseName ? ` : ${baseName}` : ''}`,
    '    {',
    ...(!baseName ? ['        internal NodeHandle Handle;', '        internal void InvalidateHandle() => Handle = default;', ''] : []),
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

${enumSource('PackedSceneGenEditState', api.classes.find(type => type.name === 'PackedScene')?.enums?.find(value => value.name === 'GenEditState')?.values)}

${enumSource('ResourceLoaderCacheMode', api.classes.find(type => type.name === 'ResourceLoader')?.enums?.find(value => value.name === 'CacheMode')?.values)}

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
        public nint StringNewWithUtf8CharsAndLenFn;
        public nint StringDestroyFn;
        public nint ArrayNewFn;
        public nint ArrayDestroyFn;
        public nint CallableDestroyFn;
        public nint CallableCustomCreate2Fn;
        public nint ResourceLoaderInstance;
        public nint ClassDBInstance;
        public nint CallableToken;
        public nint RefGetObjectFn;
        public nint RefSetObjectFn;
        public uint RefSize;
        public uint StringSize;
        public uint CallableSize;
        public uint ArraySize;
        public uint RuntimeVariant;
        public uint CallableCustomInfoSize;
        public uint CallableCustomCallOffset;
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

    [AttributeUsage(AttributeTargets.Field | AttributeTargets.Property)]
    public sealed class ExportAttribute : Attribute
    {
        public Type? Type { get; set; }
        public string? Hint { get; set; }
        public string[]? HintString { get; set; }
    }

    public sealed class ArrayHandle : IDisposable
    {
        private nint _storage;
        private readonly bool _owned;
        public nint NativePointer => _storage != 0 ? _storage : throw new ObjectDisposedException(nameof(ArrayHandle));
        public ArrayHandle(nint nativePointer) => _storage = nativePointer;
        private ArrayHandle(nint nativePointer, bool owned) { _storage = nativePointer; _owned = owned; }
        internal static ArrayHandle CreateEmpty() => new(GodotNative.CreateEmptyArray(), true);
        public void Dispose() { if (_storage == 0) return; if (_owned) GodotNative.DestroyArray(_storage); _storage = 0; }
    }

    [StructLayout(LayoutKind.Sequential)]
    public readonly struct CallableHandle
    {
        public readonly nint NativePointer;
        public CallableHandle(nint nativePointer) => NativePointer = nativePointer;
    }

    public sealed class Callable : IDisposable
    {
        private nint _storage;
        internal nint NativePointer => _storage != 0 ? _storage : throw new ObjectDisposedException(nameof(Callable));
        private Callable(nint storage) => _storage = storage;
        public static Callable Create(Action callback) => new(GodotNative.CreateCallable(callback));
        public static implicit operator CallableHandle(Callable callable) => new(callable.NativePointer);
        public void Dispose() { if (_storage == 0) return; GodotNative.DestroyCallable(_storage); _storage = 0; }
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
        private delegate void NativeConstructorDelegate(nint destination, nint* arguments);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate void DestructorDelegate(nint storage);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate int StringNameToUtf8Delegate(nint storage, byte* buffer, int capacity);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate void VariantConstructorDelegate(nint destination, nint source);
        [StructLayout(LayoutKind.Sequential)]
        private struct CallableCustomInfo
        {
            public nint Userdata;
            public nint Token;
            public ulong ObjectId;
            public nint CallFunction;
            public nint IsValidFunction;
            public nint FreeFunction;
            public nint HashFunction;
            public nint EqualFunction;
            public nint LessThanFunction;
            public nint ToStringFunction;
            public nint GetArgumentCountFunction;
        }
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate nint RefGetObjectDelegate(nint reference);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate void RefSetObjectDelegate(nint reference, nint instance);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate void CallableCustomCreateDelegate(nint destination, CallableCustomInfo* info);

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
        private static StringNameNewDelegate _stringNew = null!;
        private static RefGetObjectDelegate _refGetObject = null!;
        private static RefSetObjectDelegate _refSetObject = null!;
        private static uint _refSize;
        private static uint _stringNameSize;
        private static uint _variantSize;
        private static uint _stringSize;
        private static uint _callableSize;
        private static uint _arraySize;
        private static DestructorDelegate _stringDestroy = null!;
        private static DestructorDelegate _callableDestroy = null!;
        private static DestructorDelegate _arrayDestroy = null!;
        private static NativeConstructorDelegate _arrayNew = null!;
        private static CallableCustomCreateDelegate _callableCustomCreate = null!;
        private static nint _resourceLoaderInstance;
        private static nint _classDBInstance;
        private static nint _callableToken;
        internal static Action<string, Exception>? BoundaryFaultReporter;
        public static bool IsAot { get; private set; }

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
                api.StringNewWithUtf8CharsAndLenFn == 0 || api.StringDestroyFn == 0 || api.CallableDestroyFn == 0 ||
                api.ArrayNewFn == 0 || api.ArrayDestroyFn == 0 || api.CallableCustomCreate2Fn == 0 ||
                api.ResourceLoaderInstance == 0 || api.ClassDBInstance == 0 || api.CallableToken == 0 ||
                api.RefGetObjectFn == 0 || api.RefSetObjectFn == 0 || api.RefSize < IntPtr.Size ||
                api.StringNameSize == 0 || api.VariantSize == 0 || api.StringSize == 0 || api.CallableSize == 0 || api.ArraySize == 0 ||
                api.CallableCustomInfoSize != sizeof(CallableCustomInfo) || api.CallableCustomCallOffset != (uint)Marshal.OffsetOf<CallableCustomInfo>(nameof(CallableCustomInfo.CallFunction)))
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
            _stringNew = Marshal.GetDelegateForFunctionPointer<StringNameNewDelegate>(api.StringNewWithUtf8CharsAndLenFn);
            _refGetObject = Marshal.GetDelegateForFunctionPointer<RefGetObjectDelegate>(api.RefGetObjectFn);
            _refSetObject = Marshal.GetDelegateForFunctionPointer<RefSetObjectDelegate>(api.RefSetObjectFn);
            _refSize = api.RefSize;
            _variantSize = api.VariantSize;
            _stringSize = api.StringSize;
            _callableSize = api.CallableSize;
            _arraySize = api.ArraySize;
            _stringDestroy = Marshal.GetDelegateForFunctionPointer<DestructorDelegate>(api.StringDestroyFn);
            _callableDestroy = Marshal.GetDelegateForFunctionPointer<DestructorDelegate>(api.CallableDestroyFn);
            _arrayDestroy = Marshal.GetDelegateForFunctionPointer<DestructorDelegate>(api.ArrayDestroyFn);
            _arrayNew = Marshal.GetDelegateForFunctionPointer<NativeConstructorDelegate>(api.ArrayNewFn);
            _callableCustomCreate = Marshal.GetDelegateForFunctionPointer<CallableCustomCreateDelegate>(api.CallableCustomCreate2Fn);
            _resourceLoaderInstance = api.ResourceLoaderInstance;
            _classDBInstance = api.ClassDBInstance;
            _callableToken = api.CallableToken;
            IsAot = api.RuntimeVariant == 1;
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
            if (instance == 0) throw new ObjectDisposedException(nameof(instance));
            _ptrcall(_methodBinds[(int)method], instance, arguments, (void*)result);
        }

        internal static nint CreateResourceReference()
        {
            nint storage = (nint)NativeMemory.AllocZeroed(_refSize);
            if (storage == 0) throw new OutOfMemoryException();
            return storage;
        }

        internal static nint GetResourceObject(nint reference) => _refGetObject(reference);

        internal static void DestroyResourceReference(nint reference)
        {
            _refSetObject(reference, 0);
            NativeMemory.Free((void*)reference);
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

        internal static nint CreateEmptyArray()
        {
            nint storage = (nint)NativeMemory.Alloc(_arraySize);
            if (storage == 0) throw new OutOfMemoryException();
            _arrayNew(storage, null);
            return storage;
        }

        internal static void DestroyArray(nint storage)
        {
            _arrayDestroy(storage);
            NativeMemory.Free((void*)storage);
        }

        internal static void DestroyCallable(nint storage)
        {
            _callableDestroy(storage);
            NativeMemory.Free((void*)storage);
        }

        internal static nint CreateCallable(Action callback)
        {
            ArgumentNullException.ThrowIfNull(callback);
            nint storage = (nint)NativeMemory.Alloc(_callableSize);
            if (storage == 0) throw new OutOfMemoryException();
            GCHandle callbackHandle = GCHandle.Alloc(callback);
            try
            {
                CallableCustomInfo info = default;
                info.Userdata = GCHandle.ToIntPtr(callbackHandle);
                info.Token = _callableToken;
                info.CallFunction = (nint)(delegate* unmanaged[Cdecl]<nint, nint*, long, nint, CallError*, void>)&CallableCall;
                info.IsValidFunction = (nint)(delegate* unmanaged[Cdecl]<nint, byte>)&CallableIsValid;
                info.FreeFunction = (nint)(delegate* unmanaged[Cdecl]<nint, void>)&CallableFree;
                info.HashFunction = (nint)(delegate* unmanaged[Cdecl]<nint, uint>)&CallableHash;
                info.GetArgumentCountFunction = (nint)(delegate* unmanaged[Cdecl]<nint, byte*, long>)&CallableGetArgumentCount;
                _callableCustomCreate(storage, &info);
                return storage;
            }
            catch
            {
                callbackHandle.Free();
                NativeMemory.Free((void*)storage);
                throw;
            }
        }

        [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
        private static void CallableCall(nint userdata, nint* arguments, long argumentCount, nint result, CallError* error)
        {
            if (error != null) *error = default;
            try
            {
                Action callback = (Action)(GCHandle.FromIntPtr(userdata).Target ?? throw new InvalidOperationException("Callable callback target is missing."));
                callback();
                _variantNewNil(result);
            }
            catch (Exception exception)
            {
                if (BoundaryFaultReporter != null)
                {
                    BoundaryFaultReporter("callable", exception);
                }
                else
                {
                    Console.Error.WriteLine($"GODOTCSX_CALLABLE=FAIL {exception}");
                }
                if (error != null) error->Error = 2;
                _variantNewNil(result);
            }
        }

        [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
        private static long CallableGetArgumentCount(nint userdata, byte* isValid)
        {
            if (isValid != null) *isValid = 1;
            return 0;
        }

        [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
        private static byte CallableIsValid(nint userdata) => GCHandle.FromIntPtr(userdata).IsAllocated ? (byte)1 : (byte)0;

        [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
        private static void CallableFree(nint userdata)
        {
            GCHandle callbackHandle = GCHandle.FromIntPtr(userdata);
            if (callbackHandle.IsAllocated) callbackHandle.Free();
        }

        [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
        private static uint CallableHash(nint userdata) => unchecked((uint)userdata);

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

        internal ref struct StringScope
        {
            public nint Pointer { get; }
            public StringScope(string value)
            {
                ArgumentNullException.ThrowIfNull(value);
                byte[] bytes = Encoding.UTF8.GetBytes(value);
                Pointer = (nint)NativeMemory.Alloc(_stringSize);
                if (Pointer == 0) throw new OutOfMemoryException();
                byte empty = 0;
                fixed (byte* buffer = bytes) _stringNew(Pointer, bytes.Length == 0 ? &empty : buffer, bytes.Length);
            }
            public void Dispose() { _stringDestroy(Pointer); NativeMemory.Free((void*)Pointer); }
        }

        internal ref struct ArrayScope
        {
            public nint Pointer { get; }
            private readonly bool _owned;
            public ArrayScope(ArrayHandle? value) { _owned = value == null; Pointer = value == null ? CreateEmptyArray() : value.NativePointer; }
            public void Dispose() { if (_owned) DestroyArray(Pointer); }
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

        public static nint ResourceLoaderInstance => _resourceLoaderInstance;
        public static nint ClassDBInstance => _classDBInstance;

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

${[['Object', 'GodotObject', null], ['Node', 'Node', 'GodotObject'], ['CanvasItem', 'CanvasItem', 'Node'], ['Node2D', 'Node2D', 'CanvasItem'], ['Control', 'Control', 'CanvasItem'], ['ResourceLoader', 'ResourceLoader', 'GodotObject'], ['ClassDB', 'ClassDB', 'GodotObject']].map(([className, name, baseName]) => wrapperSource(className, name, baseName)).join('\n\n')}

    public class Resource : GodotObject, IDisposable
    {
        private nint _reference;

        internal Resource(nint reference) : base(new NodeHandle(GodotNative.GetResourceObject(reference)))
        {
            _reference = reference;
        }

        protected Resource(Resource resource) : base(resource.Handle)
        {
            _reference = resource._reference;
            resource._reference = 0;
            resource.Handle = default;
        }

        public void Dispose()
        {
            if (_reference == 0) return;
            GodotNative.DestroyResourceReference(_reference);
            _reference = 0;
            Handle = default;
        }
    }

    public sealed class PackedScene : Resource
    {
        private PackedScene(Resource resource) : base(resource) { }

        public Node Instantiate(PackedSceneGenEditState editState = PackedSceneGenEditState.GEN_EDIT_STATE_DISABLED)
        {
            return GodotNative.PackedSceneInstantiate(Handle.Instance, editState)
                ?? throw new InvalidOperationException("PackedScene.instantiate returned no node.");
        }

        public static PackedScene? Load(string path)
        {
            Resource? resource = GodotNative.ResourceLoaderLoad(GodotNative.ResourceLoaderInstance, path, "PackedScene", ResourceLoaderCacheMode.CACHE_MODE_REUSE);
            return resource == null ? null : new PackedScene(resource);
        }
    }
}
`;

fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, source);
console.log(JSON.stringify({ apiPath, outputPath, methodCount: methods.length, methods }, null, 2));
