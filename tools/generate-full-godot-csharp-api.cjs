#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_API_PATH = path.join(REPO_ROOT, 'stage0', 'web', 'project', 'extension_api.json');
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'sdk', 'GodotCSX.Runtime', 'FullEngine', 'Generated');

const CSHARP_KEYWORDS = new Set([
  'abstract', 'as', 'base', 'bool', 'break', 'byte', 'case', 'catch', 'char', 'checked',
  'class', 'const', 'continue', 'decimal', 'default', 'delegate', 'do', 'double', 'else',
  'enum', 'event', 'explicit', 'extern', 'false', 'finally', 'fixed', 'float', 'for',
  'foreach', 'goto', 'if', 'implicit', 'in', 'int', 'interface', 'internal', 'is', 'lock',
  'long', 'namespace', 'new', 'null', 'object', 'operator', 'out', 'override', 'params',
  'private', 'protected', 'public', 'readonly', 'ref', 'return', 'sbyte', 'sealed',
  'short', 'sizeof', 'stackalloc', 'static', 'string', 'struct', 'switch', 'this', 'throw',
  'true', 'try', 'typeof', 'uint', 'ulong', 'unchecked', 'unsafe', 'ushort', 'using',
  'virtual', 'void', 'volatile', 'while'
]);

const RESERVED_OBJECT_MEMBERS = new Set([
  'GetType', 'ToString', 'Equals', 'GetHashCode', 'ReferenceEquals', 'MemberwiseClone', 'Finalize'
]);

const PACKED_ARRAY_KINDS = {
  PackedByteArray: 'VariantType.PackedByteArray',
  PackedInt32Array: 'VariantType.PackedInt32Array',
  PackedInt64Array: 'VariantType.PackedInt64Array',
  PackedFloat32Array: 'VariantType.PackedFloat32Array',
  PackedFloat64Array: 'VariantType.PackedFloat64Array',
  PackedStringArray: 'VariantType.PackedStringArray',
  PackedVector2Array: 'VariantType.PackedVector2Array',
  PackedVector3Array: 'VariantType.PackedVector3Array',
  PackedColorArray: 'VariantType.PackedColorArray',
  PackedVector4Array: 'VariantType.PackedVector4Array'
};

const VALUE_STRUCT_TYPES = new Set([
  'Vector2', 'Vector2i', 'Rect2', 'Rect2i', 'Vector3', 'Vector3i',
  'Transform2D', 'Vector4', 'Vector4i', 'Plane', 'Quaternion',
  'AABB', 'Basis', 'Transform3D', 'Projection', 'Color', 'RID'
]);

function parseArgs(argv) {
  const opts = {
    apiPath: DEFAULT_API_PATH,
    outDir: DEFAULT_OUT_DIR,
    manifestPath: null
  };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--api' && argv[i + 1]) opts.apiPath = path.resolve(argv[++i]);
    else if (arg === '--out-dir' && argv[i + 1]) opts.outDir = path.resolve(argv[++i]);
    else if (arg === '--manifest' && argv[i + 1]) opts.manifestPath = path.resolve(argv[++i]);
  }
  return opts;
}

function toPascalCase(snake) {
  if (!snake) return '';
  let leadingUnderscores = '';
  let idx = 0;
  while (idx < snake.length && snake[idx] === '_') {
    leadingUnderscores += '_';
    idx++;
  }
  const rest = snake.slice(idx);
  const parts = rest.split('_').filter(Boolean);
  if (parts.length === 0) return snake;
  const converted = parts.map((p) => {
    if (/^[0-9]/.test(p)) return p;
    return p[0].toUpperCase() + p.slice(1);
  }).join('');
  return leadingUnderscores + converted;
}

function toCamelCase(snake) {
  const p = toPascalCase(snake);
  if (!p) return 'arg';
  const clean = p.replace(/^_+/, '');
  if (!clean) return 'arg';
  let result = clean[0].toLowerCase() + clean.slice(1);
  if (CSHARP_KEYWORDS.has(result)) result = '@' + result;
  if (/^[0-9]/.test(result)) result = '_' + result;
  return result;
}

function csClassName(godotName) {
  if (godotName === 'Object') return 'GodotObject';
  return godotName;
}

function csValueType(godotType) {
  switch (godotType) {
    case 'Vector2i': return 'Vector2I';
    case 'Vector3i': return 'Vector3I';
    case 'Vector4i': return 'Vector4I';
    case 'Rect2i': return 'Rect2I';
    default: return godotType;
  }
}

function computeCommonEnumPrefix(enumName, values) {
  if (!values || values.length === 0) return '';
  if (enumName === 'Error') return 'ERR_';
  const snake = enumName
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toUpperCase();
  const candidates = [snake + '_'];
  if (snake.endsWith('_FLAGS')) candidates.push(snake.slice(0, -6) + '_');
  if (snake.endsWith('_FLAG')) candidates.push(snake.slice(0, -5) + '_');
  if (snake.endsWith('_MODE')) candidates.push(snake.slice(0, -5) + '_');
  if (snake.endsWith('_TYPE')) candidates.push(snake.slice(0, -5) + '_');
  for (const cand of candidates) {
    let matches = 0;
    for (const v of values) {
      if (v.name.startsWith(cand) && v.name.length > cand.length) matches++;
    }
    if (matches > 0 && matches >= Math.ceil(values.length * 0.5)) {
      return cand;
    }
  }
  return '';
}

function sanitizeEnumMemberName(rawName, enumPrefix) {
  let name = rawName;
  if (enumPrefix && name.startsWith(enumPrefix) && name.length > enumPrefix.length) {
    const stripped = name.slice(enumPrefix.length);
    if (/^[A-Za-z]/.test(stripped)) {
      name = stripped;
    }
  }
  let pascal = name.split('_').filter(Boolean).map((p) => p[0].toUpperCase() + p.slice(1).toLowerCase()).join('');
  if (!pascal) pascal = 'Value';
  if (/^[0-9]/.test(pascal)) pascal = '_' + pascal;
  if (CSHARP_KEYWORDS.has(pascal)) pascal = '@' + pascal;
  return pascal;
}

function generateApi(opts) {
  const raw = fs.readFileSync(opts.apiPath, 'utf8');
  const api = JSON.parse(raw);

  const coreClasses = api.classes.filter((c) => c.api_type === 'core');
  const classMap = new Map();
  for (const c of coreClasses) classMap.set(c.name, c);

  const singletonByType = new Map();
  for (const s of (api.singletons || [])) {
    if (classMap.has(s.type)) {
      singletonByType.set(s.type, s.name);
    }
  }

  // Compute RefCounted inheritance set.
  const refCountedSet = new Set();
  function isRefCountedClass(name) {
    if (refCountedSet.has(name)) return true;
    let cur = name;
    while (cur) {
      if (cur === 'RefCounted') {
        refCountedSet.add(name);
        return true;
      }
      const cls = classMap.get(cur);
      cur = cls ? cls.inherits : null;
    }
    return false;
  }
  for (const c of coreClasses) isRefCountedClass(c.name);

  // Build global & class enum registries.
  const enumTypeMap = new Map(); // godot enum key -> C# type name
  const enumUnderlyingMap = new Map(); // godot enum key -> 'int' | 'long'

  const globalEnums = (api.global_enums || []).filter((e) => !e.name.includes('.'));
  for (const ge of globalEnums) {
    const needsLong = ge.is_bitfield || ge.values.some((v) => v.value > 2147483647 || v.value < -2147483648);
    enumTypeMap.set(ge.name, ge.name);
    enumUnderlyingMap.set(ge.name, needsLong ? 'long' : 'int');
  }

  // Pre-compute class enum names (avoiding collision with class name, properties, and methods).
  const classEnumDecls = new Map(); // className -> Array<{ origName, csName, underlying, isBitfield, values }>
  for (const cls of coreClasses) {
    const cName = csClassName(cls.name);
    const takenNames = new Set([cName, 'Singleton', 'NativePtr', 'InstanceId']);
    for (const m of (cls.methods || [])) {
      if (!m.is_virtual) takenNames.add(toPascalCase(m.name));
    }
    for (const p of (cls.properties || [])) {
      takenNames.add(toPascalCase(p.name));
    }
    const decls = [];
    for (const en of (cls.enums || [])) {
      let csEnumName = en.name;
      if (takenNames.has(csEnumName)) {
        csEnumName = en.name + 'Enum';
      }
      takenNames.add(csEnumName);
      const needsLong = en.is_bitfield || en.values.some((v) => v.value > 2147483647 || v.value < -2147483648);
      const key = `${cls.name}.${en.name}`;
      enumTypeMap.set(key, `${cName}.${csEnumName}`);
      enumUnderlyingMap.set(key, needsLong ? 'long' : 'int');
      decls.push({
        origName: en.name,
        csName: csEnumName,
        underlying: needsLong ? 'long' : 'int',
        isBitfield: Boolean(en.is_bitfield),
        values: en.values || []
      });
    }
    classEnumDecls.set(cls.name, decls);
  }

  function resolveType(rawType, meta) {
    if (!rawType || rawType === 'void') return { kind: 'void', csType: 'void' };
    if (rawType.includes('*')) return null;

    if (rawType === 'bool') return { kind: 'bool', csType: 'bool' };
    if (rawType === 'int') {
      if (meta === 'uint32') return { kind: 'int', csType: 'uint' };
      if (meta === 'uint64') return { kind: 'int', csType: 'ulong' };
      if (meta === 'int32') return { kind: 'int', csType: 'int' };
      return { kind: 'int', csType: 'long' };
    }
    if (rawType === 'float') {
      if (meta === 'float') return { kind: 'float', csType: 'float' };
      return { kind: 'float', csType: 'double' };
    }
    if (rawType === 'String') return { kind: 'string', csType: 'string' };
    if (rawType === 'StringName') return { kind: 'string_name', csType: 'StringName' };
    if (rawType === 'NodePath') return { kind: 'node_path', csType: 'NodePath' };
    if (rawType === 'Variant') return { kind: 'variant', csType: 'Variant' };
    if (rawType === 'Callable') return { kind: 'callable', csType: 'Callable' };
    if (rawType === 'Signal') return { kind: 'signal', csType: 'Signal' };
    if (rawType === 'Array' || rawType.startsWith('typedarray::')) {
      return { kind: 'array', csType: 'GodotArray' };
    }
    if (rawType === 'Dictionary' || rawType.startsWith('typeddictionary::')) {
      return { kind: 'dictionary', csType: 'GodotDictionary' };
    }
    if (PACKED_ARRAY_KINDS[rawType]) {
      return { kind: 'packed', csType: 'PackedArrayHandle', variantKind: PACKED_ARRAY_KINDS[rawType] };
    }
    if (VALUE_STRUCT_TYPES.has(rawType)) {
      return { kind: 'struct', csType: csValueType(rawType) };
    }
    if (rawType.startsWith('enum::') || rawType.startsWith('bitfield::')) {
      const key = rawType.replace(/^(enum|bitfield)::/, '');
      if (key === 'Variant.Type') return { kind: 'enum', csType: 'VariantType', underlying: 'int' };
      if (enumTypeMap.has(key)) {
        return { kind: 'enum', csType: enumTypeMap.get(key), underlying: enumUnderlyingMap.get(key) };
      }
      return { kind: 'int', csType: 'long' };
    }
    if (classMap.has(rawType)) {
      return {
        kind: 'object',
        csType: csClassName(rawType),
        godotClass: rawType,
        isRefCounted: refCountedSet.has(rawType)
      };
    }
    return null;
  }

  function formatDefaultValue(typeInfo, rawDefault) {
    if (rawDefault === undefined || rawDefault === null) return null;
    const s = String(rawDefault).trim();
    if (typeInfo.kind === 'bool') {
      if (s === 'true' || s === 'false') return s;
      return null;
    }
    if (typeInfo.kind === 'int') {
      if (/^-?[0-9]+$/.test(s)) {
        if (typeInfo.csType === 'uint') {
          const n = Number(s);
          return n >= 0 && n <= 4294967295 ? `${s}u` : null;
        }
        if (typeInfo.csType === 'ulong') {
          return /^[0-9]+$/.test(s) ? `${s}ul` : null;
        }
        if (typeInfo.csType === 'int') {
          const n = Number(s);
          return n >= -2147483648 && n <= 2147483647 ? s : null;
        }
        return `${s}L`;
      }
      return null;
    }
    if (typeInfo.kind === 'float') {
      if (/^-?[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?$/.test(s)) {
        return typeInfo.csType === 'float' ? `${s}f` : `${s}d`;
      }
      return null;
    }
    if (typeInfo.kind === 'enum') {
      if (/^-?[0-9]+$/.test(s)) {
        return `(${typeInfo.csType})(${s})`;
      }
      return null;
    }
    if (typeInfo.kind === 'string') {
      if (s.startsWith('"') && s.endsWith('"') && !s.includes('\n')) {
        return s;
      }
      return null;
    }
    if (typeInfo.kind === 'object' || typeInfo.kind === 'array' || typeInfo.kind === 'dictionary' || typeInfo.kind === 'packed') {
      if (s === 'null' || s === '[]' || s === '{}') return 'null';
      return null;
    }
    if (typeInfo.kind === 'variant') {
      if (s === 'null') return 'default';
      return null;
    }
    return null;
  }

  function emitEnum(lines, indent, csName, origName, underlying, isBitfield, values) {
    if (isBitfield) lines.push(`${indent}[Flags]`);
    lines.push(`${indent}public enum ${csName} : ${underlying}`);
    lines.push(`${indent}{`);
    const prefix = computeCommonEnumPrefix(origName, values);
    const used = new Set();
    for (const v of values) {
      let memberName = sanitizeEnumMemberName(v.name, prefix);
      if (used.has(memberName)) {
        let suffix = 2;
        while (used.has(`${memberName}_${suffix}`)) suffix++;
        memberName = `${memberName}_${suffix}`;
      }
      used.add(memberName);
      const valStr = underlying === 'long' ? `${v.value}L` : `${v.value}`;
      lines.push(`${indent}    ${memberName} = ${valStr},`);
    }
    lines.push(`${indent}}`);
  }

  // Ensure output directory exists and clean old generated files.
  fs.mkdirSync(opts.outDir, { recursive: true });
  for (const f of fs.readdirSync(opts.outDir)) {
    if (f.endsWith('.g.cs')) fs.unlinkSync(path.join(opts.outDir, f));
  }

  // 1. Emit Global Enums.
  const globalEnumLines = [
    '// <auto-generated/>',
    '#nullable enable',
    'using System;',
    '',
    'namespace Godot;',
    ''
  ];
  for (const ge of globalEnums) {
    const underlying = enumUnderlyingMap.get(ge.name);
    emitEnum(globalEnumLines, '', ge.name, ge.name, underlying, Boolean(ge.is_bitfield), ge.values || []);
    globalEnumLines.push('');
  }
  fs.writeFileSync(path.join(opts.outDir, 'GodotGlobalEnums.g.cs'), globalEnumLines.join('\n'), 'utf8');

  // 2. Emit all 944 core classes sharded into 8 files for fast compilation.
  const SHARD_COUNT = 8;
  const shardBuilders = Array.from({ length: SHARD_COUNT }, () => [
    '// <auto-generated/>',
    '#nullable enable',
    'using System;',
    'using System.Runtime.CompilerServices;',
    '',
    'namespace Godot;',
    ''
  ]);

  let totalEmittedClasses = 0;
  let totalEmittedMethods = 0;
  let totalEmittedProperties = 0;
  const emittedClassNames = [];

  for (let classIdx = 0; classIdx < coreClasses.length; classIdx++) {
    const cls = coreClasses[classIdx];
    const cName = csClassName(cls.name);
    const parentName = cls.inherits ? csClassName(cls.inherits) : null;
    const isRootObject = cls.name === 'Object';
    const isRefCounted = refCountedSet.has(cls.name);
    const singletonName = singletonByType.get(cls.name) || null;
    const shard = shardBuilders[classIdx % SHARD_COUNT];

    totalEmittedClasses++;
    emittedClassNames.push(cName);

    const baseClause = isRootObject ? '' : ` : ${parentName}`;
    shard.push(`public partial class ${cName}${baseClause}`);
    shard.push('{');

    // Constructors.
    if (isRootObject) {
      shard.push('    public GodotObject() : this("Object") { }');
    } else {
      shard.push(`    public ${cName}() : base("${cls.name}") { }`);
      shard.push(`    protected ${cName}(string nativeClassName) : base(nativeClassName) { }`);
      shard.push(`    internal ${cName}(nint nativePtr, bool takeExistingRef) : base(nativePtr, takeExistingRef) { }`);
    }

    // Singleton accessor.
    if (singletonName) {
      shard.push(`    private static ${cName}? _singleton;`);
      shard.push(`    public static ${cName} Singleton`);
      shard.push('    {');
      shard.push('        get');
      shard.push('        {');
      shard.push(`            if (_singleton != null && _singleton.IsNativeValid) return _singleton;`);
      shard.push(`            nint ptr = GodotBridge.GetSingletonPtr("${singletonName}");`);
      shard.push(`            _singleton = ptr != 0 ? new ${cName}(ptr, false) : new ${cName}(0, false);`);
      shard.push('            return _singleton;');
      shard.push('        }');
      shard.push('    }');
    }

    // Class enums.
    const enums = classEnumDecls.get(cls.name) || [];
    const enumCsNames = new Set(enums.map((e) => e.csName));
    for (const en of enums) {
      emitEnum(shard, '    ', en.csName, en.origName, en.underlying, en.isBitfield, en.values);
    }

    // Methods.
    const methodReturnMap = new Map(); // snake_name -> { csMethodName, retTypeInfo, argCount, isStatic }
    const emittedMethodSignatures = new Set();
    const emittedMethodNames = new Set();

    for (const m of (cls.methods || [])) {
      if (m.is_virtual) continue;

      const retInfo = m.return_value
        ? resolveType(m.return_value.type, m.return_value.meta)
        : { kind: 'void', csType: 'void' };
      if (!retInfo) continue;

      const rawArgs = m.arguments || [];
      const argInfos = [];
      let supported = true;
      for (const a of rawArgs) {
        const ti = resolveType(a.type, a.meta);
        if (!ti) {
          supported = false;
          break;
        }
        argInfos.push({
          rawName: a.name,
          csName: toCamelCase(a.name),
          typeInfo: ti,
          defaultVal: formatDefaultValue(ti, a.default_value)
        });
      }
      if (!supported) continue;

      let csMethodName = toPascalCase(m.name);
      if (csMethodName === cName || enumCsNames.has(csMethodName)) {
        csMethodName += 'Method';
      }
      if (RESERVED_OBJECT_MEMBERS.has(csMethodName) && rawArgs.length === 0) {
        csMethodName = 'Godot' + csMethodName;
      }

      // Ensure trailing optional parameters only appear contiguously from the end.
      const defaultFlags = argInfos.map((a) => a.defaultVal !== null);
      for (let i = argInfos.length - 1; i >= 0; i--) {
        if (!defaultFlags[i]) {
          for (let j = 0; j < i; j++) defaultFlags[j] = false;
          break;
        }
      }
      if (m.is_vararg) {
        for (let j = 0; j < defaultFlags.length; j++) defaultFlags[j] = false;
      }

      const sigKey = `${csMethodName}(${argInfos.map((a) => a.typeInfo.csType).join(',')})${m.is_vararg ? '+vararg' : ''}`;
      if (emittedMethodSignatures.has(sigKey)) continue;
      emittedMethodSignatures.add(sigKey);
      emittedMethodNames.add(csMethodName);

      // Unique param names within method.
      const usedParams = new Set();
      for (const a of argInfos) {
        if (usedParams.has(a.csName)) {
          let k = 2;
          while (usedParams.has(`${a.csName}${k}`)) k++;
          a.csName = `${a.csName}${k}`;
        }
        usedParams.add(a.csName);
      }

      const nullableRet = (retInfo.kind === 'object' || retInfo.kind === 'array' || retInfo.kind === 'dictionary' || retInfo.kind === 'packed')
        ? `${retInfo.csType}?`
        : retInfo.csType;
      const paramDecls = argInfos.map((a, idx) => {
        const nullableParam = (a.typeInfo.kind === 'object' || a.typeInfo.kind === 'array' || a.typeInfo.kind === 'dictionary' || a.typeInfo.kind === 'packed')
          ? `${a.typeInfo.csType}?`
          : a.typeInfo.csType;
        return defaultFlags[idx]
          ? `${nullableParam} ${a.csName} = ${a.defaultVal}`
          : `${nullableParam} ${a.csName}`;
      });
      if (m.is_vararg) {
        paramDecls.push('params Variant[] varargs');
      }

      const staticKw = m.is_static ? 'static ' : '';
      const mbFieldName = `_mb_${m.name}_${m.hash}`;

      shard.push(`    private static nint ${mbFieldName};`);
      shard.push(`    public ${staticKw}unsafe ${nullableRet} ${csMethodName}(${paramDecls.join(', ')})`);
      shard.push('    {');
      shard.push(`        nint mb = ${mbFieldName};`);
      shard.push(`        if (mb == 0) { mb = GodotBridge.GetMethodBind("${cls.name}", "${m.name}", ${m.hash}L); ${mbFieldName} = mb; }`);

      const targetExpr = m.is_static ? '0' : 'NativePtr';

      if (m.is_vararg) {
        shard.push(`        int fixedCount = ${argInfos.length};`);
        shard.push('        int varCount = varargs != null ? varargs.Length : 0;');
        shard.push('        int totalCount = fixedCount + varCount;');
        shard.push(`        NativeVariant* nvArgs = stackalloc NativeVariant[totalCount > 0 ? totalCount : 1];`);
        shard.push('        int initialized = 0;');
        shard.push('        try');
        shard.push('        {');
        for (let i = 0; i < argInfos.length; i++) {
          const a = argInfos[i];
          shard.push(`            nvArgs[${i}] = Variant.ToNative(Variant.FromObject(${a.csName})); initialized = ${i + 1};`);
        }
        shard.push('            for (int vi = 0; vi < varCount; vi++)');
        shard.push('            {');
        shard.push('                nvArgs[fixedCount + vi] = Variant.ToNative(varargs![vi]);');
        shard.push('                initialized = fixedCount + vi + 1;');
        shard.push('            }');
        shard.push(`            NativeVariant nvRet = GodotBridge.VarArgCall(mb, ${targetExpr}, nvArgs, totalCount);`);
        shard.push('            try');
        shard.push('            {');
        if (retInfo.kind === 'void') {
          shard.push('                return;');
        } else if (retInfo.kind === 'variant') {
          shard.push('                return Variant.FromNative(&nvRet);');
        } else if (retInfo.kind === 'enum') {
          shard.push(`                return (${retInfo.csType})Variant.FromNative(&nvRet).AsInt64();`);
        } else if (retInfo.kind === 'int') {
          shard.push(`                return (${retInfo.csType})Variant.FromNative(&nvRet).AsInt64();`);
        } else if (retInfo.kind === 'float') {
          shard.push(`                return (${retInfo.csType})Variant.FromNative(&nvRet).AsDouble();`);
        } else if (retInfo.kind === 'bool') {
          shard.push('                return Variant.FromNative(&nvRet).AsBool();');
        } else if (retInfo.kind === 'string') {
          shard.push('                return Variant.FromNative(&nvRet).AsString();');
        } else if (retInfo.kind === 'object') {
          shard.push(`                return Variant.FromNative(&nvRet).As<${retInfo.csType}>();`);
        } else {
          shard.push(`                return default;`);
        }
        shard.push('            }');
        shard.push('            finally { GodotBridge.Api.VariantDestroy(&nvRet); }');
        shard.push('        }');
        shard.push('        finally');
        shard.push('        {');
        shard.push('            for (int di = 0; di < initialized; di++) GodotBridge.Api.VariantDestroy(&nvArgs[di]);');
        shard.push('        }');
        shard.push('    }');
      } else {
        // High-speed ptrcall path!
        const cleanupLines = [];
        const ptrAssignLines = [];
        const preLines = [];

        for (let i = 0; i < argInfos.length; i++) {
          const a = argInfos[i];
          const ti = a.typeInfo;
          const v = `_a${i}`;
          if (ti.kind === 'bool') {
            preLines.push(`        byte ${v} = ${a.csName} ? (byte)1 : (byte)0;`);
            ptrAssignLines.push(`            _args[${i}] = &${v};`);
          } else if (ti.kind === 'int' || ti.kind === 'enum') {
            preLines.push(`        long ${v} = (long)${a.csName};`);
            ptrAssignLines.push(`            _args[${i}] = &${v};`);
          } else if (ti.kind === 'float') {
            preLines.push(`        double ${v} = (double)${a.csName};`);
            ptrAssignLines.push(`            _args[${i}] = &${v};`);
          } else if (ti.kind === 'struct') {
            preLines.push(`        ${ti.csType} ${v} = ${a.csName};`);
            ptrAssignLines.push(`            _args[${i}] = &${v};`);
          } else if (ti.kind === 'object') {
            preLines.push(`        nint ${v} = ${a.csName}?.NativePtr ?? 0;`);
            ptrAssignLines.push(`            _args[${i}] = ${v} != 0 ? &${v} : null;`);
          } else if (ti.kind === 'string') {
            preLines.push(`        NativeString ${v} = default;`);
            preLines.push(`        GodotBridge.StringFromManaged(&${v}, ${a.csName});`);
            ptrAssignLines.push(`            _args[${i}] = &${v};`);
            cleanupLines.push(`            GodotBridge.StringDestroy(&${v});`);
          } else if (ti.kind === 'string_name') {
            preLines.push(`        NativeStringName ${v} = default;`);
            preLines.push(`        GodotBridge.StringNameFromManaged(&${v}, ${a.csName}.Value);`);
            ptrAssignLines.push(`            _args[${i}] = &${v};`);
            cleanupLines.push(`            GodotBridge.StringNameDestroy(&${v});`);
          } else if (ti.kind === 'node_path') {
            preLines.push(`        NativeNodePath ${v} = default;`);
            preLines.push(`        GodotBridge.NodePathFromManaged(&${v}, ${a.csName}.Value);`);
            ptrAssignLines.push(`            _args[${i}] = &${v};`);
            cleanupLines.push(`            GodotBridge.NodePathDestroy(&${v});`);
          } else if (ti.kind === 'variant') {
            preLines.push(`        NativeVariant ${v} = Variant.ToNative(${a.csName});`);
            ptrAssignLines.push(`            _args[${i}] = &${v};`);
            cleanupLines.push(`            GodotBridge.Api.VariantDestroy(&${v});`);
          } else if (ti.kind === 'callable') {
            preLines.push(`        NativeCallable ${v} = default;`);
            preLines.push(`        if (${a.csName}.ManagedDelegate != null) { long _cbId${i} = GodotCSX.Runtime.ManagedCallableRegistry.Register(${a.csName}.ManagedDelegate); GodotBridge.Api.CallableNewManaged(&${v}, _cbId${i}); }`);
            preLines.push(`        else { GodotBridge.Api.BuiltinConstructDefault((int)VariantType.Callable, &${v}); }`);
            ptrAssignLines.push(`            _args[${i}] = &${v};`);
            cleanupLines.push(`            GodotBridge.Api.CallableDestroy(&${v});`);
          } else if (ti.kind === 'signal') {
            preLines.push(`        NativeSignal ${v} = default;`);
            preLines.push(`        GodotBridge.Api.BuiltinConstructDefault((int)VariantType.Signal, &${v});`);
            ptrAssignLines.push(`            _args[${i}] = &${v};`);
            cleanupLines.push(`            GodotBridge.Api.SignalDestroy(&${v});`);
          } else if (ti.kind === 'array') {
            preLines.push(`        NativeArray ${v} = default;`);
            preLines.push(`        bool ${v}_temp = ${a.csName} == null;`);
            preLines.push(`        if (${v}_temp) GodotBridge.Api.BuiltinConstructDefault((int)VariantType.Array, &${v}); else ${v} = ${a.csName}!.Native;`);
            ptrAssignLines.push(`            _args[${i}] = &${v};`);
            cleanupLines.push(`            if (${v}_temp) GodotBridge.Api.BuiltinDestroy((int)VariantType.Array, &${v});`);
          } else if (ti.kind === 'dictionary') {
            preLines.push(`        NativeDictionary ${v} = default;`);
            preLines.push(`        bool ${v}_temp = ${a.csName} == null;`);
            preLines.push(`        if (${v}_temp) GodotBridge.Api.BuiltinConstructDefault((int)VariantType.Dictionary, &${v}); else ${v} = ${a.csName}!.Native;`);
            ptrAssignLines.push(`            _args[${i}] = &${v};`);
            cleanupLines.push(`            if (${v}_temp) GodotBridge.Api.BuiltinDestroy((int)VariantType.Dictionary, &${v});`);
          } else if (ti.kind === 'packed') {
            preLines.push(`        NativePackedArray ${v} = default;`);
            preLines.push(`        bool ${v}_temp = ${a.csName} == null;`);
            preLines.push(`        if (${v}_temp) GodotBridge.Api.BuiltinConstructDefault((int)${ti.variantKind}, &${v}); else ${v} = ${a.csName}!.Native;`);
            ptrAssignLines.push(`            _args[${i}] = &${v};`);
            cleanupLines.push(`            if (${v}_temp) GodotBridge.Api.BuiltinDestroy((int)${ti.variantKind}, &${v});`);
          }
        }

        for (const l of preLines) shard.push(l);
        if (cleanupLines.length > 0) {
          shard.push('        try');
          shard.push('        {');
        }
        const ind = cleanupLines.length > 0 ? '            ' : '        ';
        if (argInfos.length > 0) {
          shard.push(`${ind}void** _args = stackalloc void*[${argInfos.length}];`);
          for (const l of ptrAssignLines) shard.push(cleanupLines.length > 0 ? l : l.slice(4));
        } else {
          shard.push(`${ind}void** _args = null;`);
        }

        // Return value handling.
        if (retInfo.kind === 'void') {
          shard.push(`${ind}GodotBridge.PtrCall(mb, ${targetExpr}, _args, null);`);
        } else if (retInfo.kind === 'bool') {
          shard.push(`${ind}byte _ret = 0;`);
          shard.push(`${ind}GodotBridge.PtrCall(mb, ${targetExpr}, _args, &_ret);`);
          shard.push(`${ind}return _ret != 0;`);
        } else if (retInfo.kind === 'int') {
          shard.push(`${ind}long _ret = 0;`);
          shard.push(`${ind}GodotBridge.PtrCall(mb, ${targetExpr}, _args, &_ret);`);
          shard.push(`${ind}return (${retInfo.csType})_ret;`);
        } else if (retInfo.kind === 'enum') {
          shard.push(`${ind}long _ret = 0;`);
          shard.push(`${ind}GodotBridge.PtrCall(mb, ${targetExpr}, _args, &_ret);`);
          shard.push(`${ind}return (${retInfo.csType})_ret;`);
        } else if (retInfo.kind === 'float') {
          shard.push(`${ind}double _ret = 0;`);
          shard.push(`${ind}GodotBridge.PtrCall(mb, ${targetExpr}, _args, &_ret);`);
          shard.push(`${ind}return (${retInfo.csType})_ret;`);
        } else if (retInfo.kind === 'struct') {
          shard.push(`${ind}${retInfo.csType} _ret = default;`);
          shard.push(`${ind}GodotBridge.PtrCall(mb, ${targetExpr}, _args, &_ret);`);
          shard.push(`${ind}return _ret;`);
        } else if (retInfo.kind === 'object') {
          shard.push(`${ind}nint _ret = 0;`);
          shard.push(`${ind}GodotBridge.PtrCall(mb, ${targetExpr}, _args, &_ret);`);
          shard.push(`${ind}return GodotObject.Wrap<${retInfo.csType}>(_ret, ${retInfo.isRefCounted ? 'true' : 'false'});`);
        } else if (retInfo.kind === 'string') {
          shard.push(`${ind}NativeString _ret = default;`);
          shard.push(`${ind}GodotBridge.StringFromManaged(&_ret, string.Empty);`);
          shard.push(`${ind}try { GodotBridge.PtrCall(mb, ${targetExpr}, _args, &_ret); return GodotBridge.StringToManaged(&_ret); }`);
          shard.push(`${ind}finally { GodotBridge.StringDestroy(&_ret); }`);
        } else if (retInfo.kind === 'string_name') {
          shard.push(`${ind}NativeStringName _ret = default;`);
          shard.push(`${ind}GodotBridge.StringNameFromManaged(&_ret, string.Empty);`);
          shard.push(`${ind}try { GodotBridge.PtrCall(mb, ${targetExpr}, _args, &_ret); return new StringName(GodotBridge.StringNameToManaged(&_ret)); }`);
          shard.push(`${ind}finally { GodotBridge.StringNameDestroy(&_ret); }`);
        } else if (retInfo.kind === 'node_path') {
          shard.push(`${ind}NativeNodePath _ret = default;`);
          shard.push(`${ind}GodotBridge.NodePathFromManaged(&_ret, string.Empty);`);
          shard.push(`${ind}try { GodotBridge.PtrCall(mb, ${targetExpr}, _args, &_ret); return new NodePath(GodotBridge.NodePathToManaged(&_ret)); }`);
          shard.push(`${ind}finally { GodotBridge.NodePathDestroy(&_ret); }`);
        } else if (retInfo.kind === 'variant') {
          shard.push(`${ind}NativeVariant _ret = default;`);
          shard.push(`${ind}GodotBridge.Api.VariantNewNil(&_ret);`);
          shard.push(`${ind}try { GodotBridge.PtrCall(mb, ${targetExpr}, _args, &_ret); return Variant.FromNative(&_ret); }`);
          shard.push(`${ind}finally { GodotBridge.Api.VariantDestroy(&_ret); }`);
        } else if (retInfo.kind === 'callable') {
          shard.push(`${ind}NativeCallable _ret = default;`);
          shard.push(`${ind}GodotBridge.Api.BuiltinConstructDefault((int)VariantType.Callable, &_ret);`);
          shard.push(`${ind}try { GodotBridge.PtrCall(mb, ${targetExpr}, _args, &_ret); return default; }`);
          shard.push(`${ind}finally { GodotBridge.Api.CallableDestroy(&_ret); }`);
        } else if (retInfo.kind === 'signal') {
          shard.push(`${ind}NativeSignal _ret = default;`);
          shard.push(`${ind}GodotBridge.Api.BuiltinConstructDefault((int)VariantType.Signal, &_ret);`);
          shard.push(`${ind}try { GodotBridge.PtrCall(mb, ${targetExpr}, _args, &_ret); return default; }`);
          shard.push(`${ind}finally { GodotBridge.Api.SignalDestroy(&_ret); }`);
        } else if (retInfo.kind === 'array') {
          shard.push(`${ind}NativeArray _ret = default;`);
          shard.push(`${ind}GodotBridge.Api.BuiltinConstructDefault((int)VariantType.Array, &_ret);`);
          shard.push(`${ind}GodotBridge.PtrCall(mb, ${targetExpr}, _args, &_ret);`);
          shard.push(`${ind}return new GodotArray(_ret);`);
        } else if (retInfo.kind === 'dictionary') {
          shard.push(`${ind}NativeDictionary _ret = default;`);
          shard.push(`${ind}GodotBridge.Api.BuiltinConstructDefault((int)VariantType.Dictionary, &_ret);`);
          shard.push(`${ind}GodotBridge.PtrCall(mb, ${targetExpr}, _args, &_ret);`);
          shard.push(`${ind}return new GodotDictionary(_ret);`);
        } else if (retInfo.kind === 'packed') {
          shard.push(`${ind}NativePackedArray _ret = default;`);
          shard.push(`${ind}GodotBridge.Api.BuiltinConstructDefault((int)${retInfo.variantKind}, &_ret);`);
          shard.push(`${ind}GodotBridge.PtrCall(mb, ${targetExpr}, _args, &_ret);`);
          shard.push(`${ind}return new PackedArrayHandle(${retInfo.variantKind}, _ret);`);
        }

        if (cleanupLines.length > 0) {
          shard.push('        }');
          shard.push('        finally');
          shard.push('        {');
          for (const cl of cleanupLines) shard.push(cl);
          shard.push('        }');
        }
        shard.push('    }');
      }

      methodReturnMap.set(m.name, {
        csMethodName,
        retInfo,
        argCount: argInfos.length,
        arg0Type: argInfos.length === 1 ? argInfos[0].typeInfo : null,
        isStatic: Boolean(m.is_static),
        isVararg: Boolean(m.is_vararg)
      });
      totalEmittedMethods++;
    }

    // Properties backed by getter/setter methods on the same class.
    const emittedPropNames = new Set();
    for (const p of (cls.properties || [])) {
      if (p.index !== undefined) continue;
      if (!p.getter) continue;
      const getterMeta = methodReturnMap.get(p.getter);
      if (!getterMeta || getterMeta.isStatic || getterMeta.isVararg || getterMeta.argCount !== 0) continue;
      if (getterMeta.retInfo.kind === 'void') continue;

      let propName = toPascalCase(p.name.replace(/\//g, '_'));
      if (!propName || propName === cName || enumCsNames.has(propName) || emittedMethodNames.has(propName) || emittedPropNames.has(propName)) {
        continue;
      }
      if (RESERVED_OBJECT_MEMBERS.has(propName) || propName === 'NativePtr' || propName === 'InstanceId' || propName === 'Singleton') {
        continue;
      }

      const setterMeta = p.setter ? methodReturnMap.get(p.setter) : null;
      const validSetter = setterMeta && !setterMeta.isStatic && !setterMeta.isVararg &&
        setterMeta.argCount === 1 && setterMeta.arg0Type &&
        setterMeta.arg0Type.csType === getterMeta.retInfo.csType;

      const nullableProp = (getterMeta.retInfo.kind === 'object' || getterMeta.retInfo.kind === 'array' ||
        getterMeta.retInfo.kind === 'dictionary' || getterMeta.retInfo.kind === 'packed')
        ? `${getterMeta.retInfo.csType}?`
        : getterMeta.retInfo.csType;

      emittedPropNames.add(propName);
      if (validSetter) {
        shard.push(`    public ${nullableProp} ${propName} { get => ${getterMeta.csMethodName}(); set => ${setterMeta.csMethodName}(value); }`);
      } else {
        shard.push(`    public ${nullableProp} ${propName} => ${getterMeta.csMethodName}();`);
      }
      totalEmittedProperties++;
    }

    shard.push('}');
    shard.push('');
  }

  for (let i = 0; i < SHARD_COUNT; i++) {
    fs.writeFileSync(path.join(opts.outDir, `GodotClasses_${i}.g.cs`), shardBuilders[i].join('\n'), 'utf8');
  }

  // 3. Emit GodotClassFactory for dynamic runtime class wrapping (collision.GetCollider() as Target3D / StaticBody3D / etc.).
  const factoryLines = [
    '// <auto-generated/>',
    '#nullable enable',
    'using System;',
    'using System.Collections.Generic;',
    '',
    'namespace Godot;',
    '',
    'internal static class GodotClassFactory',
    '{',
    '    private static readonly Dictionary<string, Func<nint, bool, GodotObject>> Factories = new(StringComparer.Ordinal)',
    '    {'
  ];
  for (const cls of coreClasses) {
    const cName = csClassName(cls.name);
    factoryLines.push(`        ["${cls.name}"] = static (ptr, takeRef) => new ${cName}(ptr, takeRef),`);
  }
  factoryLines.push('    };');
  factoryLines.push('');
  factoryLines.push('    public static GodotObject CreateWrapper(string className, nint nativePtr, bool takeExistingRef)');
  factoryLines.push('    {');
  factoryLines.push('        if (!string.IsNullOrEmpty(className) && Factories.TryGetValue(className, out var factory))');
  factoryLines.push('        {');
  factoryLines.push('            return factory(nativePtr, takeExistingRef);');
  factoryLines.push('        }');
  factoryLines.push('        return new GodotObject(nativePtr, takeExistingRef);');
  factoryLines.push('    }');
  factoryLines.push('');
  factoryLines.push(`    public const int GeneratedClassCount = ${totalEmittedClasses};`);
  factoryLines.push(`    public const int GeneratedMethodCount = ${totalEmittedMethods};`);
  factoryLines.push(`    public const int GeneratedPropertyCount = ${totalEmittedProperties};`);
  factoryLines.push('}');
  factoryLines.push('');
  fs.writeFileSync(path.join(opts.outDir, 'GodotClassFactory.g.cs'), factoryLines.join('\n'), 'utf8');

  const summary = {
    godotVersion: api.header && api.header.version_full_name ? api.header.version_full_name : '4.6.2',
    generatedClasses: totalEmittedClasses,
    generatedGlobalEnums: globalEnums.length,
    generatedMethods: totalEmittedMethods,
    generatedProperties: totalEmittedProperties,
    shardCount: SHARD_COUNT,
    outDir: opts.outDir
  };

  if (opts.manifestPath) {
    fs.mkdirSync(path.dirname(opts.manifestPath), { recursive: true });
    fs.writeFileSync(opts.manifestPath, JSON.stringify(summary, null, 2), 'utf8');
  }

  return summary;
}

if (require.main === module) {
  const opts = parseArgs(process.argv);
  const summary = generateApi(opts);
  console.log(JSON.stringify(summary, null, 2));
}

module.exports = { generateApi };
