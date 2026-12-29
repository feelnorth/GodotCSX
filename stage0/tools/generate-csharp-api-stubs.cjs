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

const RESOURCE_RETURN_CLASSES = new Set(['Resource', 'Texture2D', 'AudioStream', 'Image', 'ImageTexture']);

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
    case 'Vector2i': return { managed: 'Vector2I', native: 'Vector2I' };
    case 'Rect2': return { managed: 'Rect2', native: 'Rect2' };
    case 'Color': return { managed: 'Color', native: 'Color' };
    case 'Node': return { managed: 'Node?', native: 'nint' };
    case 'Resource': return { managed: 'Resource?', native: 'nint' };
    case 'Texture2D': return { managed: 'Resource?', native: 'nint' };
    case 'AudioStream': return { managed: 'Resource?', native: 'nint' };
    case 'Image': return { managed: 'Image?', native: 'nint' };
    case 'ImageTexture': return { managed: 'ImageTexture?', native: 'nint' };
    case 'String': return { managed: 'string', native: 'nint' };
    case 'StringName': return { managed: 'string', native: 'nint' };
    case 'NodePath': return { managed: 'string', native: 'nint' };
    case 'Variant': return { managed: 'VariantHandle', native: 'nint' };
    case 'Callable': return { managed: 'CallableHandle', native: 'nint' };
    case 'Array': return { managed: 'ArrayHandle?', native: 'nint' };
    case 'enum::Node.InternalMode': return { managed: 'NodeInternalMode', native: 'long' };
    case 'enum::PackedScene.GenEditState': return { managed: 'PackedSceneGenEditState', native: 'long' };
    case 'enum::ResourceLoader.CacheMode': return { managed: 'ResourceLoaderCacheMode', native: 'long' };
    case 'enum::Image.Format': return { managed: 'ImageFormat', native: 'long' };
    case 'enum::Error': return { managed: 'Error', native: 'long' };
    default: throw new Error(`Unsupported Godot API type ${type}`);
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
    else if (argument.type === 'StringName' && value.startsWith('&"') && value.endsWith('"')) defaultValue = ` = ${value.slice(1)}`;
    else if (argument.type === 'StringName' && value.startsWith('"') && value.endsWith('"')) defaultValue = ` = ${value}`;
    else if (argument.type === 'bool' && ['true', 'false'].includes(value)) defaultValue = ` = ${value}`;
    else if (argument.type === 'int' && /^-?\d+$/.test(value)) defaultValue = ` = ${value}`;
    else if (argument.type === 'float' && /^-?\d+(?:\.\d+)?$/.test(value)) {
      defaultValue = managed === 'float' ? ` = ${value}f` : ` = ${value}`;
    } else throw new Error(`Unsupported default value for ${argument.name}: ${value}`);
  }
  return `${managed} ${parameterName(argument.name)}${defaultValue}`;
}

function parameters(method, includeInstance = true) {
  const result = (method.arguments ?? []).map(managedParameter);
  if (method.is_vararg) result.push('ReadOnlySpan<VariantHandle> arguments = default');
  if (includeInstance && !method.is_static) result.unshift('nint instance');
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
    } else if (argument.type === 'NodePath') {
      lines.push(`            using GodotNative.NodePathScope ${local} = new(${name});`);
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
      if (argument.type === 'Node' || RESOURCE_RETURN_CLASSES.has(argument.type)) value = `${name} == null ? 0 : ${name}.Handle.Instance`;
      if (argument.type.startsWith('enum::')) value = `(long)${name}`;
      lines.push(`            ${typeInfo(argument.type, argument.meta).native} ${local} = ${value};`);
      lines.push(`            nativeArguments[${index}] = (nint)(&${local});`);
    }
  }
  return lines;
}

function resourceWrapperExpr(returnType) {
  if (returnType === 'Image') return 'new Image(reference)';
  if (returnType === 'ImageTexture') return 'new ImageTexture(reference)';
  return 'new Resource(reference)';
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
  const invokeCall = method.is_static
    ? (retExpr) => `InvokeStaticPtrcall(GodotApiMethod.${name}, nativeArguments, ${retExpr})`
    : (retExpr) => `InvokePtrcall(GodotApiMethod.${name}, instance, nativeArguments, ${retExpr})`;
  const lines = [signature, '        {'];
  lines.push(`            nint* nativeArguments = stackalloc nint[${Math.max(1, (method.arguments ?? []).length)}];`);
  lines.push(...argumentStorage(method));
  if (RESOURCE_RETURN_CLASSES.has(returnType)) {
    lines.push('            nint reference = CreateResourceReference();');
    lines.push('            try');
    lines.push('            {');
    lines.push(`                ${invokeCall('reference')};`);
    lines.push(`                if (GetResourceObject(reference) != 0) return ${resourceWrapperExpr(returnType)};`);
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
    lines.push(`            ${invokeCall('result.Pointer')};`);
    lines.push('            return ReadStringName(result.Pointer);');
  } else if (returnType === 'String') {
    lines.push('            using StringScope result = new(string.Empty);');
    lines.push(`            ${invokeCall('result.Pointer')};`);
    lines.push('            return ReadString(result.Pointer);');
  } else if (returnType === 'Variant') {
    lines.push('            nint storage = CreateNilVariant();');
    lines.push('            try');
    lines.push('            {');
    lines.push(`                ${invokeCall('storage')};`);
    lines.push('                return VariantHandle.FromOwned(storage);');
    lines.push('            }');
    lines.push('            catch');
    lines.push('            {');
    lines.push('                DestroyVariant(storage);');
    lines.push('                throw;');
    lines.push('            }');
  } else if (returnType === 'void') {
    lines.push(`            ${invokeCall('0')};`);
  } else {
    lines.push(`            ${result.native} result = default;`);
    lines.push(`            ${invokeCall('(nint)(&result)')};`);
    if (returnType === 'Node') lines.push('            return result == 0 ? null : new Node(new NodeHandle(result));');
    else if (returnType === 'bool') lines.push('            return result != 0;');
    else if (result.managed !== result.native) lines.push(`            return (${result.managed})result;`);
    else lines.push('            return result;');
  }
  lines.push('        }');
  return lines.join('\n');
}

function wrapperSource(className, name, baseName, extraMembers = []) {
  const seen = new Set();
  const wrapperMethods = methods.filter(method => method.className === className && !method.is_static).flatMap(method => {
    const publicName = method.bindingName === `${className}${pascalCase(method.methodName)}` ? pascalCase(method.methodName) : method.bindingName.slice(className.length);
    if (seen.has(publicName)) return [];
    seen.add(publicName);
    const argumentsList = ['Handle.Instance', ...(method.arguments ?? []).map(argument => parameterName(argument.name))];
    if (method.is_vararg) argumentsList.push('arguments');
    const result = typeInfo(method.return_value?.type ?? 'void', method.return_value?.meta);
    return [`        public ${result.managed} ${publicName}(${parameters(method, false)}) => GodotNative.${methodName(method)}(${argumentsList.join(', ')});`];
  });
  const staticMethods = methods.filter(method => method.className === className && method.is_static).flatMap(method => {
    const publicName = pascalCase(method.methodName);
    if (seen.has(publicName)) return [];
    seen.add(publicName);
    const argumentsList = (method.arguments ?? []).map(argument => parameterName(argument.name));
    const result = typeInfo(method.return_value?.type ?? 'void', method.return_value?.meta);
    return [`        public static ${result.managed} ${publicName}(${parameters(method, false)}) => GodotNative.${methodName(method)}(${argumentsList.join(', ')});`];
  });
  const allMembers = [...wrapperMethods, ...staticMethods, ...extraMembers];
  return [
    `    public class ${name}${baseName ? ` : ${baseName}` : ''}`,
    '    {',
    ...(!baseName ? ['        internal NodeHandle Handle;', '        internal void InvalidateHandle() => Handle = default;', ''] : []),
    `        public ${name}(NodeHandle handle)${baseName ? ' : base(handle)' : ''}`,
    '        {',
    ...(!baseName ? ['            Handle = handle;'] : []),
    '        }',
    ...(allMembers.length > 0 ? ['', allMembers.join('\n\n')] : []),
    '    }',
  ].join('\n');
}

const internalMode = api.classes.find(type => type.name === 'Node')?.enums?.find(value => value.name === 'InternalMode');
const imageFormat = api.classes.find(type => type.name === 'Image')?.enums?.find(value => value.name === 'Format');
const error = api.global_enums?.find(value => value.name === 'Error');
const delegateDeclarations = methods.map(method => [
  `        public delegate ${typeInfo(method.return_value?.type ?? 'void', method.return_value?.meta).managed} ${methodName(method)}Delegate(${parameters(method)});`,
  `        public static ${methodName(method)}Delegate ${methodName(method)} = null!;`,
].join('\n')).join('\n\n');
const delegateInitializers = methods.map(method => `            ${methodName(method)} = Invoke${methodName(method)};`).join('\n');

const nodeExtraMembers = [
  `        public CanvasItem? GetCanvasItem(string path) { Node? n = GetNodeOrNull(path); return n != null && GodotNative.IsInstanceOfClass(n.Handle.Instance, "CanvasItem") ? new CanvasItem(n.Handle) : null; }`,
  `        public Node2D? GetNode2D(string path) { Node? n = GetNodeOrNull(path); return n != null && GodotNative.IsInstanceOfClass(n.Handle.Instance, "Node2D") ? new Node2D(n.Handle) : null; }`,
  `        public Control? GetControl(string path) { Node? n = GetNodeOrNull(path); return n != null && GodotNative.IsInstanceOfClass(n.Handle.Instance, "Control") ? new Control(n.Handle) : null; }`,
  `        public BaseButton? GetBaseButton(string path) { Node? n = GetNodeOrNull(path); return n != null && GodotNative.IsInstanceOfClass(n.Handle.Instance, "BaseButton") ? new BaseButton(n.Handle) : null; }`,
  `        public Range? GetRange(string path) { Node? n = GetNodeOrNull(path); return n != null && GodotNative.IsInstanceOfClass(n.Handle.Instance, "Range") ? new Range(n.Handle) : null; }`,
  `        public Label? GetLabel(string path) { Node? n = GetNodeOrNull(path); return n != null && GodotNative.IsInstanceOfClass(n.Handle.Instance, "Label") ? new Label(n.Handle) : null; }`,
  `        public Button? GetButton(string path) { Node? n = GetNodeOrNull(path); return n != null && GodotNative.IsInstanceOfClass(n.Handle.Instance, "Button") ? new Button(n.Handle) : null; }`,
  `        public TextureButton? GetTextureButton(string path) { Node? n = GetNodeOrNull(path); return n != null && GodotNative.IsInstanceOfClass(n.Handle.Instance, "TextureButton") ? new TextureButton(n.Handle) : null; }`,
  `        public TextureRect? GetTextureRect(string path) { Node? n = GetNodeOrNull(path); return n != null && GodotNative.IsInstanceOfClass(n.Handle.Instance, "TextureRect") ? new TextureRect(n.Handle) : null; }`,
  `        public ColorRect? GetColorRect(string path) { Node? n = GetNodeOrNull(path); return n != null && GodotNative.IsInstanceOfClass(n.Handle.Instance, "ColorRect") ? new ColorRect(n.Handle) : null; }`,
  `        public ProgressBar? GetProgressBar(string path) { Node? n = GetNodeOrNull(path); return n != null && GodotNative.IsInstanceOfClass(n.Handle.Instance, "ProgressBar") ? new ProgressBar(n.Handle) : null; }`,
  `        public HSlider? GetHSlider(string path) { Node? n = GetNodeOrNull(path); return n != null && GodotNative.IsInstanceOfClass(n.Handle.Instance, "HSlider") ? new HSlider(n.Handle) : null; }`,
  `        public CheckBox? GetCheckBox(string path) { Node? n = GetNodeOrNull(path); return n != null && GodotNative.IsInstanceOfClass(n.Handle.Instance, "CheckBox") ? new CheckBox(n.Handle) : null; }`,
  `        public Panel? GetPanel(string path) { Node? n = GetNodeOrNull(path); return n != null && GodotNative.IsInstanceOfClass(n.Handle.Instance, "Panel") ? new Panel(n.Handle) : null; }`,
  `        public Sprite2D? GetSprite2D(string path) { Node? n = GetNodeOrNull(path); return n != null && GodotNative.IsInstanceOfClass(n.Handle.Instance, "Sprite2D") ? new Sprite2D(n.Handle) : null; }`,
  `        public AnimatedSprite2D? GetAnimatedSprite2D(string path) { Node? n = GetNodeOrNull(path); return n != null && GodotNative.IsInstanceOfClass(n.Handle.Instance, "AnimatedSprite2D") ? new AnimatedSprite2D(n.Handle) : null; }`,
  `        public Camera2D? GetCamera2D(string path) { Node? n = GetNodeOrNull(path); return n != null && GodotNative.IsInstanceOfClass(n.Handle.Instance, "Camera2D") ? new Camera2D(n.Handle) : null; }`,
  `        public Timer? GetTimer(string path) { Node? n = GetNodeOrNull(path); return n != null && GodotNative.IsInstanceOfClass(n.Handle.Instance, "Timer") ? new Timer(n.Handle) : null; }`,
  `        public AudioStreamPlayer? GetAudioStreamPlayer(string path) { Node? n = GetNodeOrNull(path); return n != null && GodotNative.IsInstanceOfClass(n.Handle.Instance, "AudioStreamPlayer") ? new AudioStreamPlayer(n.Handle) : null; }`,
  `        public CanvasLayer? GetCanvasLayer(string path) { Node? n = GetNodeOrNull(path); return n != null && GodotNative.IsInstanceOfClass(n.Handle.Instance, "CanvasLayer") ? new CanvasLayer(n.Handle) : null; }`,
];

const baseButtonExtraMembers = [
  `        public void SetButtonPressed(bool pressed) => SetPressed(pressed);`,
];

const wrapperSpecs = [
  ['Object', 'GodotObject', null, []],
  ['Node', 'Node', 'GodotObject', nodeExtraMembers],
  ['CanvasItem', 'CanvasItem', 'Node', []],
  ['CanvasLayer', 'CanvasLayer', 'Node', []],
  ['Node2D', 'Node2D', 'CanvasItem', []],
  ['Sprite2D', 'Sprite2D', 'Node2D', []],
  ['AnimatedSprite2D', 'AnimatedSprite2D', 'Node2D', []],
  ['Camera2D', 'Camera2D', 'Node2D', []],
  ['Control', 'Control', 'CanvasItem', []],
  ['ColorRect', 'ColorRect', 'Control', []],
  ['Label', 'Label', 'Control', []],
  ['BaseButton', 'BaseButton', 'Control', baseButtonExtraMembers],
  ['Button', 'Button', 'BaseButton', []],
  ['CheckBox', 'CheckBox', 'Button', []],
  ['TextureButton', 'TextureButton', 'BaseButton', []],
  ['TextureRect', 'TextureRect', 'Control', []],
  ['Range', 'Range', 'Control', []],
  ['ProgressBar', 'ProgressBar', 'Range', []],
  ['HSlider', 'HSlider', 'Range', []],
  ['Panel', 'Panel', 'Control', []],
  ['Timer', 'Timer', 'Node', []],
  ['AudioStreamPlayer', 'AudioStreamPlayer', 'Node', []],
  ['ResourceLoader', 'ResourceLoader', 'GodotObject', []],
  ['ClassDB', 'ClassDB', 'GodotObject', []],
];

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

${enumSource('ImageFormat', imageFormat?.values)}

${enumSource('Error', error?.values)}

    [StructLayout(LayoutKind.Sequential)]
    public readonly struct NodeHandle
    {
        public readonly nint Instance;
        public NodeHandle(nint instance) => Instance = instance;
        public bool IsValid => Instance != 0;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct Vector2 : IEquatable<Vector2>
    {
        public float X;
        public float Y;

        public Vector2(float x, float y)
        {
            X = x;
            Y = y;
        }

        public static Vector2 Zero => new(0f, 0f);
        public static Vector2 One => new(1f, 1f);

        public readonly float LengthSquared() => X * X + Y * Y;
        public readonly float Length() => MathF.Sqrt(X * X + Y * Y);
        public readonly Vector2 Normalized()
        {
            float len = Length();
            return len > 0f ? new Vector2(X / len, Y / len) : Zero;
        }
        public readonly float DistanceTo(Vector2 to)
        {
            float dx = to.X - X;
            float dy = to.Y - Y;
            return MathF.Sqrt(dx * dx + dy * dy);
        }
        public readonly Vector2 Lerp(Vector2 to, float weight) => new(X + (to.X - X) * weight, Y + (to.Y - Y) * weight);

        public static Vector2 operator +(Vector2 a, Vector2 b) => new(a.X + b.X, a.Y + b.Y);
        public static Vector2 operator -(Vector2 a, Vector2 b) => new(a.X - b.X, a.Y - b.Y);
        public static Vector2 operator -(Vector2 v) => new(-v.X, -v.Y);
        public static Vector2 operator *(Vector2 v, float s) => new(v.X * s, v.Y * s);
        public static Vector2 operator *(float s, Vector2 v) => new(v.X * s, v.Y * s);
        public static Vector2 operator *(Vector2 a, Vector2 b) => new(a.X * b.X, a.Y * b.Y);
        public static bool operator ==(Vector2 a, Vector2 b) => a.X == b.X && a.Y == b.Y;
        public static bool operator !=(Vector2 a, Vector2 b) => !(a == b);
        public readonly bool Equals(Vector2 other) => X == other.X && Y == other.Y;
        public readonly override bool Equals(object? obj) => obj is Vector2 other && Equals(other);
        public readonly override int GetHashCode() => HashCode.Combine(X, Y);
        public readonly override string ToString() => $"({X}, {Y})";
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct Vector2I : IEquatable<Vector2I>
    {
        public int X;
        public int Y;

        public Vector2I(int x, int y)
        {
            X = x;
            Y = y;
        }

        public static Vector2I Zero => new(0, 0);
        public static Vector2I One => new(1, 1);

        public static Vector2I operator +(Vector2I a, Vector2I b) => new(a.X + b.X, a.Y + b.Y);
        public static Vector2I operator -(Vector2I a, Vector2I b) => new(a.X - b.X, a.Y - b.Y);
        public static Vector2I operator -(Vector2I v) => new(-v.X, -v.Y);
        public static Vector2I operator *(Vector2I v, int s) => new(v.X * s, v.Y * s);
        public static Vector2I operator *(int s, Vector2I v) => new(v.X * s, v.Y * s);
        public static bool operator ==(Vector2I a, Vector2I b) => a.X == b.X && a.Y == b.Y;
        public static bool operator !=(Vector2I a, Vector2I b) => !(a == b);
        public readonly bool Equals(Vector2I other) => X == other.X && Y == other.Y;
        public readonly override bool Equals(object? obj) => obj is Vector2I other && Equals(other);
        public readonly override int GetHashCode() => HashCode.Combine(X, Y);
        public readonly override string ToString() => $"({X}, {Y})";
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct Rect2 : IEquatable<Rect2>
    {
        public Vector2 Position;
        public Vector2 Size;

        public Rect2(Vector2 position, Vector2 size)
        {
            Position = position;
            Size = size;
        }

        public Rect2(float x, float y, float width, float height)
        {
            Position = new Vector2(x, y);
            Size = new Vector2(width, height);
        }

        public readonly Vector2 End => new(Position.X + Size.X, Position.Y + Size.Y);

        public readonly bool HasPoint(Vector2 point)
        {
            if (point.X < Position.X || point.Y < Position.Y) return false;
            if (point.X >= Position.X + Size.X || point.Y >= Position.Y + Size.Y) return false;
            return true;
        }

        public readonly bool Intersects(Rect2 b, bool includeBorders = false)
        {
            if (includeBorders)
            {
                if (Position.X > b.Position.X + b.Size.X) return false;
                if (Position.X + Size.X < b.Position.X) return false;
                if (Position.Y > b.Position.Y + b.Size.Y) return false;
                if (Position.Y + Size.Y < b.Position.Y) return false;
            }
            else
            {
                if (Position.X >= b.Position.X + b.Size.X) return false;
                if (Position.X + Size.X <= b.Position.X) return false;
                if (Position.Y >= b.Position.Y + b.Size.Y) return false;
                if (Position.Y + Size.Y <= b.Position.Y) return false;
            }
            return true;
        }

        public static bool operator ==(Rect2 a, Rect2 b) => a.Position == b.Position && a.Size == b.Size;
        public static bool operator !=(Rect2 a, Rect2 b) => !(a == b);
        public readonly bool Equals(Rect2 other) => Position.Equals(other.Position) && Size.Equals(other.Size);
        public readonly override bool Equals(object? obj) => obj is Rect2 other && Equals(other);
        public readonly override int GetHashCode() => HashCode.Combine(Position, Size);
        public readonly override string ToString() => $"[P: {Position}, S: {Size}]";
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct Color : IEquatable<Color>
    {
        public float R;
        public float G;
        public float B;
        public float A;

        public Color(float r, float g, float b, float a = 1.0f)
        {
            R = r;
            G = g;
            B = b;
            A = a;
        }

        public static Color White => new(1f, 1f, 1f, 1f);
        public static Color Black => new(0f, 0f, 0f, 1f);
        public static Color Red => new(1f, 0f, 0f, 1f);
        public static Color Green => new(0f, 1f, 0f, 1f);
        public static Color Blue => new(0f, 0f, 1f, 1f);
        public static Color Transparent => new(0f, 0f, 0f, 0f);

        public static bool operator ==(Color a, Color b) => a.R == b.R && a.G == b.G && a.B == b.B && a.A == b.A;
        public static bool operator !=(Color a, Color b) => !(a == b);
        public readonly bool Equals(Color other) => R == other.R && G == other.G && B == other.B && A == other.A;
        public readonly override bool Equals(object? obj) => obj is Color other && Equals(other);
        public readonly override int GetHashCode() => HashCode.Combine(R, G, B, A);
        public readonly override string ToString() => $"({R}, {G}, {B}, {A})";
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
        public nint StringToUtf8Fn;
        public nint NodePathNewWithUtf8Fn;
        public nint NodePathDestroyFn;
        public uint NodePathSize;
        public nint IsInstanceOfClassFn;
        public nint SaveWriteTextFn;
        public nint SaveReadTextFn;
        public nint SaveExistsFn;
        public nint SaveDeleteFn;
        public nint ResReadTextFn;
        public nint ResFileExistsFn;
        public nint HostAudioCommandFn;
        public nint IsMiniGameHostFn;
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
        private delegate void NodePathNewUtf8Delegate(nint storage, byte* bytes, int byteCount);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate void NativeConstructorDelegate(nint destination, nint* arguments);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate void DestructorDelegate(nint storage);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate int StringToUtf8Delegate(nint storage, byte* buffer, int capacity);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate byte IsInstanceOfClassDelegate(nint objectPtr, byte* utf8ClassName, int length);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate int SaveWriteDelegate(byte* keyPtr, int keyLen, byte* valPtr, int valLen);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate int SaveReadDelegate(byte* keyPtr, int keyLen, byte* outPtr, int outCap);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate int KeyQueryDelegate(byte* keyPtr, int keyLen);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate int HostAudioCommandNativeDelegate(int action, int sourceCode, int triggerSeq);
        [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
        private delegate int IsMiniGameHostDelegate();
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
        private static StringToUtf8Delegate _stringNameToUtf8 = null!;
        private static StringToUtf8Delegate _stringToUtf8 = null!;
        private static NodePathNewUtf8Delegate _nodePathNew = null!;
        private static DestructorDelegate _nodePathDestroy = null!;
        private static IsInstanceOfClassDelegate _isInstanceOfClass = null!;
        private static SaveWriteDelegate? _saveWriteText;
        private static SaveReadDelegate? _saveReadText;
        private static KeyQueryDelegate? _saveExists;
        private static KeyQueryDelegate? _saveDelete;
        private static SaveReadDelegate? _resReadText;
        private static KeyQueryDelegate? _resFileExists;
        private static HostAudioCommandNativeDelegate? _hostAudioCommand;
        private static IsMiniGameHostDelegate? _isMiniGameHost;
        private static DestructorDelegate _variantNewNil = null!;
        private static DestructorDelegate _variantDestroy = null!;
        private static VariantConstructorDelegate _variantFromStringName = null!;
        private static VariantConstructorDelegate _variantToInt = null!;
        private static StringNameNewDelegate _stringNew = null!;
        private static RefGetObjectDelegate _refGetObject = null!;
        private static RefSetObjectDelegate _refSetObject = null!;
        private static uint _refSize;
        private static uint _stringNameSize;
        private static uint _nodePathSize;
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
        internal static Action<string, Exception>? BoundaryFaultReporter { get; set; }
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
                api.StringToUtf8Fn == 0 || api.NodePathNewWithUtf8Fn == 0 || api.NodePathDestroyFn == 0 || api.NodePathSize == 0 ||
                api.IsInstanceOfClassFn == 0 ||
                api.SaveWriteTextFn == 0 || api.SaveReadTextFn == 0 || api.SaveExistsFn == 0 || api.SaveDeleteFn == 0 ||
                api.ResReadTextFn == 0 || api.ResFileExistsFn == 0 || api.HostAudioCommandFn == 0 || api.IsMiniGameHostFn == 0 ||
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
            _stringNameToUtf8 = Marshal.GetDelegateForFunctionPointer<StringToUtf8Delegate>(api.StringNameToUtf8Fn);
            _stringToUtf8 = Marshal.GetDelegateForFunctionPointer<StringToUtf8Delegate>(api.StringToUtf8Fn);
            _nodePathNew = Marshal.GetDelegateForFunctionPointer<NodePathNewUtf8Delegate>(api.NodePathNewWithUtf8Fn);
            _nodePathDestroy = Marshal.GetDelegateForFunctionPointer<DestructorDelegate>(api.NodePathDestroyFn);
            _nodePathSize = api.NodePathSize;
            _isInstanceOfClass = Marshal.GetDelegateForFunctionPointer<IsInstanceOfClassDelegate>(api.IsInstanceOfClassFn);
            _saveWriteText = Marshal.GetDelegateForFunctionPointer<SaveWriteDelegate>(api.SaveWriteTextFn);
            _saveReadText = Marshal.GetDelegateForFunctionPointer<SaveReadDelegate>(api.SaveReadTextFn);
            _saveExists = Marshal.GetDelegateForFunctionPointer<KeyQueryDelegate>(api.SaveExistsFn);
            _saveDelete = Marshal.GetDelegateForFunctionPointer<KeyQueryDelegate>(api.SaveDeleteFn);
            _resReadText = Marshal.GetDelegateForFunctionPointer<SaveReadDelegate>(api.ResReadTextFn);
            _resFileExists = Marshal.GetDelegateForFunctionPointer<KeyQueryDelegate>(api.ResFileExistsFn);
            _hostAudioCommand = Marshal.GetDelegateForFunctionPointer<HostAudioCommandNativeDelegate>(api.HostAudioCommandFn);
            _isMiniGameHost = Marshal.GetDelegateForFunctionPointer<IsMiniGameHostDelegate>(api.IsMiniGameHostFn);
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

        private static void InvokeStaticPtrcall(GodotApiMethod method, nint* arguments, nint result)
        {
            _ptrcall(_methodBinds[(int)method], 0, arguments, (void*)result);
        }

        public static bool IsInstanceOfClass(nint objectPtr, string className)
        {
            if (objectPtr == 0 || string.IsNullOrEmpty(className)) return false;
            byte[] bytes = Encoding.UTF8.GetBytes(className);
            fixed (byte* buffer = bytes)
            {
                return _isInstanceOfClass(objectPtr, buffer, bytes.Length) != 0;
            }
        }

        internal static int SaveWriteTextNative(byte[] keyUtf8, byte[] valUtf8)
        {
            SaveWriteDelegate? fn = _saveWriteText;
            if (fn == null) return -3;
            fixed (byte* kp = keyUtf8)
            fixed (byte* vp = valUtf8)
            {
                return fn(kp, keyUtf8.Length, vp, valUtf8.Length);
            }
        }

        internal static int SaveReadTextNative(byte[] keyUtf8, byte[]? outBuf)
        {
            SaveReadDelegate? fn = _saveReadText;
            if (fn == null) return -3;
            fixed (byte* kp = keyUtf8)
            {
                if (outBuf == null || outBuf.Length == 0)
                {
                    return fn(kp, keyUtf8.Length, null, 0);
                }
                fixed (byte* op = outBuf)
                {
                    return fn(kp, keyUtf8.Length, op, outBuf.Length);
                }
            }
        }

        internal static int SaveExistsNative(byte[] keyUtf8)
        {
            KeyQueryDelegate? fn = _saveExists;
            if (fn == null) return 0;
            fixed (byte* kp = keyUtf8)
            {
                return fn(kp, keyUtf8.Length);
            }
        }

        internal static int SaveDeleteNative(byte[] keyUtf8)
        {
            KeyQueryDelegate? fn = _saveDelete;
            if (fn == null) return -3;
            fixed (byte* kp = keyUtf8)
            {
                return fn(kp, keyUtf8.Length);
            }
        }

        internal static int ResReadTextNative(byte[] pathUtf8, byte[]? outBuf)
        {
            SaveReadDelegate? fn = _resReadText;
            if (fn == null) return -3;
            fixed (byte* pp = pathUtf8)
            {
                if (outBuf == null || outBuf.Length == 0)
                {
                    return fn(pp, pathUtf8.Length, null, 0);
                }
                fixed (byte* op = outBuf)
                {
                    return fn(pp, pathUtf8.Length, op, outBuf.Length);
                }
            }
        }

        internal static int ResFileExistsNative(byte[] pathUtf8)
        {
            KeyQueryDelegate? fn = _resFileExists;
            if (fn == null) return 0;
            fixed (byte* pp = pathUtf8)
            {
                return fn(pp, pathUtf8.Length);
            }
        }

        internal static int InvokeHostAudioCommandNative(int action, int sourceCode, int triggerSeq)
        {
            HostAudioCommandNativeDelegate? fn = _hostAudioCommand;
            return fn != null ? fn(action, sourceCode, triggerSeq) : -1;
        }

        internal static bool IsMiniGameHostNative()
        {
            IsMiniGameHostDelegate? fn = _isMiniGameHost;
            return fn != null && fn() != 0;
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

        internal ref struct NodePathScope
        {
            public nint Pointer { get; }
            public NodePathScope(string value)
            {
                ArgumentNullException.ThrowIfNull(value);
                byte[] bytes = Encoding.UTF8.GetBytes(value);
                Pointer = (nint)NativeMemory.Alloc(_nodePathSize);
                if (Pointer == 0) throw new OutOfMemoryException();
                byte empty = 0;
                fixed (byte* buffer = bytes) _nodePathNew(Pointer, bytes.Length == 0 ? &empty : buffer, bytes.Length);
            }
            public void Dispose()
            {
                _nodePathDestroy(Pointer);
                NativeMemory.Free((void*)Pointer);
            }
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
            if (byteCount == 0) return string.Empty;
            byte[] bytes = new byte[byteCount];
            fixed (byte* buffer = bytes)
            {
                int written = _stringNameToUtf8(storage, buffer, byteCount);
                if (written != byteCount) throw new InvalidOperationException("Godot StringName conversion changed length.");
            }
            return Encoding.UTF8.GetString(bytes);
        }

        private static string ReadString(nint storage)
        {
            int byteCount = _stringToUtf8(storage, null, 0);
            if (byteCount < 0) throw new InvalidOperationException("Godot returned an invalid String length.");
            if (byteCount == 0) return string.Empty;
            byte[] bytes = new byte[byteCount];
            fixed (byte* buffer = bytes)
            {
                int written = _stringToUtf8(storage, buffer, byteCount);
                if (written != byteCount) throw new InvalidOperationException("Godot String conversion changed length.");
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

${wrapperSpecs.map(([className, name, baseName, extra]) => wrapperSource(className, name, baseName, extra)).join('\n\n')}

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

    public sealed class Image : Resource
    {
        internal Image(nint reference) : base(reference) { }
        public static Image? CreateEmpty(int width, int height, bool useMipmaps, ImageFormat format) =>
            GodotNative.ImageCreateEmpty(width, height, useMipmaps, format);
        public void Fill(Color color) => GodotNative.ImageFill(Handle.Instance, color);
        public int GetWidth() => GodotNative.ImageGetWidth(Handle.Instance);
        public int GetHeight() => GodotNative.ImageGetHeight(Handle.Instance);
    }

    public class Texture2D : Resource
    {
        internal Texture2D(nint reference) : base(reference) { }
        protected Texture2D(Resource resource) : base(resource) { }
    }

    public sealed class ImageTexture : Texture2D
    {
        internal ImageTexture(nint reference) : base(reference) { }
        public static ImageTexture? CreateFromImage(Image? image) => GodotNative.ImageTextureCreateFromImage(image);
        public void SetImage(Image? image) => GodotNative.ImageTextureSetImage(Handle.Instance, image);
        public void Update(Image? image) => GodotNative.ImageTextureUpdate(Handle.Instance, image);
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
