#nullable enable
using System;

namespace Godot;

public readonly struct StringName : IEquatable<StringName>
{
    public string Value { get; }
    public StringName(string? value) => Value = value ?? string.Empty;
    public bool IsEmpty => string.IsNullOrEmpty(Value);
    public static implicit operator StringName(string? s) => new(s);
    public static implicit operator string(StringName sn) => sn.Value ?? string.Empty;
    public bool Equals(StringName other) => string.Equals(Value, other.Value, StringComparison.Ordinal);
    public override bool Equals(object? obj) => obj is StringName sn && Equals(sn);
    public override int GetHashCode() => StringComparer.Ordinal.GetHashCode(Value ?? string.Empty);
    public static bool operator ==(StringName a, StringName b) => a.Equals(b);
    public static bool operator !=(StringName a, StringName b) => !a.Equals(b);
    public override string ToString() => Value ?? string.Empty;
}

public readonly struct NodePath : IEquatable<NodePath>
{
    public string Value { get; }
    public NodePath(string? value) => Value = value ?? string.Empty;
    public bool IsEmpty => string.IsNullOrEmpty(Value);
    public static implicit operator NodePath(string? s) => new(s);
    public static implicit operator string(NodePath np) => np.Value ?? string.Empty;
    public bool Equals(NodePath other) => string.Equals(Value, other.Value, StringComparison.Ordinal);
    public override bool Equals(object? obj) => obj is NodePath np && Equals(np);
    public override int GetHashCode() => StringComparer.Ordinal.GetHashCode(Value ?? string.Empty);
    public static bool operator ==(NodePath a, NodePath b) => a.Equals(b);
    public static bool operator !=(NodePath a, NodePath b) => !a.Equals(b);
    public override string ToString() => Value ?? string.Empty;
}

/// <summary>
/// Managed Callable wrapping either a C# delegate or a Godot object + method name.
/// </summary>
public readonly struct Callable
{
    public Func<Variant[], Variant>? ManagedDelegate { get; }
    public GodotObject? Target { get; }
    public StringName Method { get; }

    public Callable(Action action)
    {
        if (action == null) throw new ArgumentNullException(nameof(action));
        ManagedDelegate = _ => { action(); return default; };
        Target = null;
        Method = default;
    }

    public Callable(Action<Variant[]> action)
    {
        if (action == null) throw new ArgumentNullException(nameof(action));
        ManagedDelegate = args => { action(args); return default; };
        Target = null;
        Method = default;
    }

    public Callable(Func<Variant[], Variant> func)
    {
        ManagedDelegate = func ?? throw new ArgumentNullException(nameof(func));
        Target = null;
        Method = default;
    }

    public Callable(GodotObject target, StringName method)
    {
        ManagedDelegate = null;
        Target = target;
        Method = method;
    }

    public static Callable From(Action action) => new(action);
    public static Callable From(Action<Variant[]> action) => new(action);
    public static Callable From(Func<Variant[], Variant> func) => new(func);
}

public readonly struct Signal
{
    public GodotObject? Owner { get; }
    public StringName Name { get; }

    public Signal(GodotObject? owner, StringName name)
    {
        Owner = owner;
        Name = name;
    }
}

/// <summary>
/// Managed wrapper for Godot Variant values.
/// </summary>
public readonly struct Variant
{
    public VariantType Type { get; }
    public object? Value { get; }

    private Variant(VariantType type, object? value)
    {
        Type = type;
        Value = value;
    }

    public static Variant Nil => default;
    public bool IsNil => Type == VariantType.Nil;

    public static implicit operator Variant(bool v) => new(VariantType.Bool, v);
    public static implicit operator Variant(int v) => new(VariantType.Int, (long)v);
    public static implicit operator Variant(long v) => new(VariantType.Int, v);
    public static implicit operator Variant(float v) => new(VariantType.Float, (double)v);
    public static implicit operator Variant(double v) => new(VariantType.Float, v);
    public static implicit operator Variant(string? v) => v == null ? Nil : new(VariantType.String, v);
    public static implicit operator Variant(StringName v) => new(VariantType.StringName, v);
    public static implicit operator Variant(NodePath v) => new(VariantType.NodePath, v);
    public static implicit operator Variant(Vector2 v) => new(VariantType.Vector2, v);
    public static implicit operator Variant(Vector2I v) => new(VariantType.Vector2I, v);
    public static implicit operator Variant(Rect2 v) => new(VariantType.Rect2, v);
    public static implicit operator Variant(Rect2I v) => new(VariantType.Rect2I, v);
    public static implicit operator Variant(Vector3 v) => new(VariantType.Vector3, v);
    public static implicit operator Variant(Vector3I v) => new(VariantType.Vector3I, v);
    public static implicit operator Variant(Transform2D v) => new(VariantType.Transform2D, v);
    public static implicit operator Variant(Vector4 v) => new(VariantType.Vector4, v);
    public static implicit operator Variant(Vector4I v) => new(VariantType.Vector4I, v);
    public static implicit operator Variant(Plane v) => new(VariantType.Plane, v);
    public static implicit operator Variant(Quaternion v) => new(VariantType.Quaternion, v);
    public static implicit operator Variant(AABB v) => new(VariantType.Aabb, v);
    public static implicit operator Variant(Basis v) => new(VariantType.Basis, v);
    public static implicit operator Variant(Transform3D v) => new(VariantType.Transform3D, v);
    public static implicit operator Variant(Projection v) => new(VariantType.Projection, v);
    public static implicit operator Variant(Color v) => new(VariantType.Color, v);
    public static implicit operator Variant(RID v) => new(VariantType.Rid, v);
    public static implicit operator Variant(GodotObject? v) => v == null ? Nil : new(VariantType.Object, v);
    public static implicit operator Variant(Callable v) => new(VariantType.Callable, v);
    public static implicit operator Variant(Signal v) => new(VariantType.Signal, v);
    public static implicit operator Variant(GodotArray? v) => v == null ? Nil : new(VariantType.Array, v);
    public static implicit operator Variant(GodotDictionary? v) => v == null ? Nil : new(VariantType.Dictionary, v);

    public bool AsBool() => Value is bool b ? b : (Value is long l && l != 0);
    public long AsInt64() => Value is long l ? l : (Value is int i ? i : (Value is double d ? (long)d : 0));
    public int AsInt32() => (int)AsInt64();
    public double AsDouble() => Value is double d ? d : (Value is float f ? f : (Value is long l ? l : 0.0));
    public float AsSingle() => (float)AsDouble();
    public string AsString() => Value switch
    {
        string s => s,
        StringName sn => sn.Value,
        NodePath np => np.Value,
        null => string.Empty,
        _ => Value.ToString() ?? string.Empty
    };
    public Vector2 AsVector2() => Value is Vector2 v ? v : default;
    public Vector2I AsVector2I() => Value is Vector2I v ? v : default;
    public Vector3 AsVector3() => Value is Vector3 v ? v : default;
    public Vector3I AsVector3I() => Value is Vector3I v ? v : default;
    public Vector4 AsVector4() => Value is Vector4 v ? v : default;
    public Vector4I AsVector4I() => Value is Vector4I v ? v : default;
    public Color AsColor() => Value is Color c ? c : default;
    public Rect2 AsRect2() => Value is Rect2 r ? r : default;
    public Rect2I AsRect2I() => Value is Rect2I r ? r : default;
    public Transform2D AsTransform2D() => Value is Transform2D t ? t : Transform2D.Identity;
    public Transform3D AsTransform3D() => Value is Transform3D t ? t : Transform3D.Identity;
    public Basis AsBasis() => Value is Basis b ? b : Basis.Identity;
    public Quaternion AsQuaternion() => Value is Quaternion q ? q : Quaternion.Identity;
    public AABB AsAabb() => Value is AABB a ? a : default;
    public Plane AsPlane() => Value is Plane p ? p : default;
    public Projection AsProjection() => Value is Projection p ? p : Projection.Identity;
    public RID AsRid() => Value is RID r ? r : default;
    public StringName AsStringName() => Value is StringName sn ? sn : new StringName(AsString());
    public NodePath AsNodePath() => Value is NodePath np ? np : new NodePath(AsString());
    public GodotObject? AsGodotObject() => Value as GodotObject;
    public T? As<T>() where T : GodotObject => Value as T;

    public static Variant FromObject(object? value)
    {
        return value switch
        {
            null => Nil,
            Variant v => v,
            bool b => b,
            sbyte sb => (long)sb,
            byte bt => (long)bt,
            short sh => (long)sh,
            ushort us => (long)us,
            int i => (long)i,
            uint ui => (long)ui,
            long l => l,
            ulong ul => unchecked((long)ul),
            float f => (double)f,
            double d => d,
            string s => s,
            StringName sn => sn,
            NodePath np => np,
            Vector2 v2 => v2,
            Vector2I v2i => v2i,
            Rect2 r2 => r2,
            Rect2I r2i => r2i,
            Vector3 v3 => v3,
            Vector3I v3i => v3i,
            Transform2D t2 => t2,
            Vector4 v4 => v4,
            Vector4I v4i => v4i,
            Plane pl => pl,
            Quaternion q => q,
            AABB ab => ab,
            Basis bs => bs,
            Transform3D t3 => t3,
            Projection pr => pr,
            Color c => c,
            RID rid => rid,
            GodotObject obj => obj,
            Callable cb => cb,
            Signal sig => sig,
            GodotArray arr => arr,
            GodotDictionary dict => dict,
            Enum e => Convert.ToInt64(e),
            _ => value.ToString()
        };
    }

    public static unsafe NativeVariant ToNative(Variant v)
    {
        NativeVariant nv = default;
        switch (v.Type)
        {
            case VariantType.Nil:
                GodotBridge.Api.VariantNewNil(&nv);
                break;
            case VariantType.Bool:
            {
                byte b = v.AsBool() ? (byte)1 : (byte)0;
                GodotBridge.Api.VariantFromTypePtr((int)VariantType.Bool, &nv, &b);
                break;
            }
            case VariantType.Int:
            {
                long l = v.AsInt64();
                GodotBridge.Api.VariantFromTypePtr((int)VariantType.Int, &nv, &l);
                break;
            }
            case VariantType.Float:
            {
                double d = v.AsDouble();
                GodotBridge.Api.VariantFromTypePtr((int)VariantType.Float, &nv, &d);
                break;
            }
            case VariantType.String:
            {
                NativeString ns = default;
                GodotBridge.StringFromManaged(&ns, v.AsString());
                try { GodotBridge.Api.VariantFromTypePtr((int)VariantType.String, &nv, &ns); }
                finally { GodotBridge.StringDestroy(&ns); }
                break;
            }
            case VariantType.StringName:
            {
                NativeStringName sn = default;
                GodotBridge.StringNameFromManaged(&sn, v.AsString());
                try { GodotBridge.Api.VariantFromTypePtr((int)VariantType.StringName, &nv, &sn); }
                finally { GodotBridge.StringNameDestroy(&sn); }
                break;
            }
            case VariantType.NodePath:
            {
                NativeNodePath np = default;
                GodotBridge.NodePathFromManaged(&np, v.AsString());
                try { GodotBridge.Api.VariantFromTypePtr((int)VariantType.NodePath, &nv, &np); }
                finally { GodotBridge.NodePathDestroy(&np); }
                break;
            }
            case VariantType.Vector2:
            {
                Vector2 val = v.AsVector2();
                GodotBridge.Api.VariantFromTypePtr((int)VariantType.Vector2, &nv, &val);
                break;
            }
            case VariantType.Vector2I:
            {
                Vector2I val = v.AsVector2I();
                GodotBridge.Api.VariantFromTypePtr((int)VariantType.Vector2I, &nv, &val);
                break;
            }
            case VariantType.Rect2:
            {
                Rect2 val = v.AsRect2();
                GodotBridge.Api.VariantFromTypePtr((int)VariantType.Rect2, &nv, &val);
                break;
            }
            case VariantType.Rect2I:
            {
                Rect2I val = v.AsRect2I();
                GodotBridge.Api.VariantFromTypePtr((int)VariantType.Rect2I, &nv, &val);
                break;
            }
            case VariantType.Vector3:
            {
                Vector3 val = v.AsVector3();
                GodotBridge.Api.VariantFromTypePtr((int)VariantType.Vector3, &nv, &val);
                break;
            }
            case VariantType.Vector3I:
            {
                Vector3I val = v.AsVector3I();
                GodotBridge.Api.VariantFromTypePtr((int)VariantType.Vector3I, &nv, &val);
                break;
            }
            case VariantType.Transform2D:
            {
                Transform2D val = v.AsTransform2D();
                GodotBridge.Api.VariantFromTypePtr((int)VariantType.Transform2D, &nv, &val);
                break;
            }
            case VariantType.Vector4:
            {
                Vector4 val = v.AsVector4();
                GodotBridge.Api.VariantFromTypePtr((int)VariantType.Vector4, &nv, &val);
                break;
            }
            case VariantType.Vector4I:
            {
                Vector4I val = v.AsVector4I();
                GodotBridge.Api.VariantFromTypePtr((int)VariantType.Vector4I, &nv, &val);
                break;
            }
            case VariantType.Plane:
            {
                Plane val = v.AsPlane();
                GodotBridge.Api.VariantFromTypePtr((int)VariantType.Plane, &nv, &val);
                break;
            }
            case VariantType.Quaternion:
            {
                Quaternion val = v.AsQuaternion();
                GodotBridge.Api.VariantFromTypePtr((int)VariantType.Quaternion, &nv, &val);
                break;
            }
            case VariantType.Aabb:
            {
                AABB val = v.AsAabb();
                GodotBridge.Api.VariantFromTypePtr((int)VariantType.Aabb, &nv, &val);
                break;
            }
            case VariantType.Basis:
            {
                Basis val = v.AsBasis();
                GodotBridge.Api.VariantFromTypePtr((int)VariantType.Basis, &nv, &val);
                break;
            }
            case VariantType.Transform3D:
            {
                Transform3D val = v.AsTransform3D();
                GodotBridge.Api.VariantFromTypePtr((int)VariantType.Transform3D, &nv, &val);
                break;
            }
            case VariantType.Projection:
            {
                Projection val = v.AsProjection();
                GodotBridge.Api.VariantFromTypePtr((int)VariantType.Projection, &nv, &val);
                break;
            }
            case VariantType.Color:
            {
                Color val = v.AsColor();
                GodotBridge.Api.VariantFromTypePtr((int)VariantType.Color, &nv, &val);
                break;
            }
            case VariantType.Rid:
            {
                RID val = v.AsRid();
                GodotBridge.Api.VariantFromTypePtr((int)VariantType.Rid, &nv, &val);
                break;
            }
            case VariantType.Object:
            {
                nint ptr = v.AsGodotObject()?.NativePtr ?? 0;
                if (ptr == 0) GodotBridge.Api.VariantNewNil(&nv);
                else GodotBridge.Api.VariantFromTypePtr((int)VariantType.Object, &nv, &ptr);
                break;
            }
            case VariantType.Callable:
            {
                if (v.Value is Callable cb && cb.ManagedDelegate != null)
                {
                    long cbId = GodotCSX.Runtime.ManagedCallableRegistry.Register(cb.ManagedDelegate);
                    NativeCallable nc = default;
                    GodotBridge.Api.CallableNewManaged(&nc, cbId);
                    try { GodotBridge.Api.VariantFromTypePtr((int)VariantType.Callable, &nv, &nc); }
                    finally { GodotBridge.Api.CallableDestroy(&nc); }
                }
                else
                {
                    GodotBridge.Api.VariantNewNil(&nv);
                }
                break;
            }
            default:
                GodotBridge.Api.VariantNewNil(&nv);
                break;
        }
        return nv;
    }

    public static unsafe Variant FromNative(NativeVariant* src)
    {
        if (src == null) return Nil;
        VariantType t = (VariantType)GodotBridge.Api.VariantGetType(src);
        switch (t)
        {
            case VariantType.Nil: return Nil;
            case VariantType.Bool:
            {
                byte b = 0;
                GodotBridge.Api.VariantToTypePtr((int)t, src, &b);
                return b != 0;
            }
            case VariantType.Int:
            {
                long l = 0;
                GodotBridge.Api.VariantToTypePtr((int)t, src, &l);
                return l;
            }
            case VariantType.Float:
            {
                double d = 0;
                GodotBridge.Api.VariantToTypePtr((int)t, src, &d);
                return d;
            }
            case VariantType.String:
            {
                NativeString ns = default;
                GodotBridge.Api.VariantToTypePtr((int)t, src, &ns);
                try { return GodotBridge.StringToManaged(&ns); }
                finally { GodotBridge.StringDestroy(&ns); }
            }
            case VariantType.StringName:
            {
                NativeStringName sn = default;
                GodotBridge.Api.VariantToTypePtr((int)t, src, &sn);
                try { return new StringName(GodotBridge.StringNameToManaged(&sn)); }
                finally { GodotBridge.StringNameDestroy(&sn); }
            }
            case VariantType.NodePath:
            {
                NativeNodePath np = default;
                GodotBridge.Api.VariantToTypePtr((int)t, src, &np);
                try { return new NodePath(GodotBridge.NodePathToManaged(&np)); }
                finally { GodotBridge.NodePathDestroy(&np); }
            }
            case VariantType.Vector2:
            {
                Vector2 v = default;
                GodotBridge.Api.VariantToTypePtr((int)t, src, &v);
                return v;
            }
            case VariantType.Vector2I:
            {
                Vector2I v = default;
                GodotBridge.Api.VariantToTypePtr((int)t, src, &v);
                return v;
            }
            case VariantType.Rect2:
            {
                Rect2 v = default;
                GodotBridge.Api.VariantToTypePtr((int)t, src, &v);
                return v;
            }
            case VariantType.Rect2I:
            {
                Rect2I v = default;
                GodotBridge.Api.VariantToTypePtr((int)t, src, &v);
                return v;
            }
            case VariantType.Vector3:
            {
                Vector3 v = default;
                GodotBridge.Api.VariantToTypePtr((int)t, src, &v);
                return v;
            }
            case VariantType.Vector3I:
            {
                Vector3I v = default;
                GodotBridge.Api.VariantToTypePtr((int)t, src, &v);
                return v;
            }
            case VariantType.Transform2D:
            {
                Transform2D v = default;
                GodotBridge.Api.VariantToTypePtr((int)t, src, &v);
                return v;
            }
            case VariantType.Vector4:
            {
                Vector4 v = default;
                GodotBridge.Api.VariantToTypePtr((int)t, src, &v);
                return v;
            }
            case VariantType.Vector4I:
            {
                Vector4I v = default;
                GodotBridge.Api.VariantToTypePtr((int)t, src, &v);
                return v;
            }
            case VariantType.Plane:
            {
                Plane v = default;
                GodotBridge.Api.VariantToTypePtr((int)t, src, &v);
                return v;
            }
            case VariantType.Quaternion:
            {
                Quaternion v = default;
                GodotBridge.Api.VariantToTypePtr((int)t, src, &v);
                return v;
            }
            case VariantType.Aabb:
            {
                AABB v = default;
                GodotBridge.Api.VariantToTypePtr((int)t, src, &v);
                return v;
            }
            case VariantType.Basis:
            {
                Basis v = default;
                GodotBridge.Api.VariantToTypePtr((int)t, src, &v);
                return v;
            }
            case VariantType.Transform3D:
            {
                Transform3D v = default;
                GodotBridge.Api.VariantToTypePtr((int)t, src, &v);
                return v;
            }
            case VariantType.Projection:
            {
                Projection v = default;
                GodotBridge.Api.VariantToTypePtr((int)t, src, &v);
                return v;
            }
            case VariantType.Color:
            {
                Color v = default;
                GodotBridge.Api.VariantToTypePtr((int)t, src, &v);
                return v;
            }
            case VariantType.Rid:
            {
                RID v = default;
                GodotBridge.Api.VariantToTypePtr((int)t, src, &v);
                return v;
            }
            case VariantType.Object:
            {
                nint ptr = 0;
                GodotBridge.Api.VariantToTypePtr((int)t, src, &ptr);
                if (ptr == 0) return Nil;
                GodotObject? wrapped = GodotObject.WrapRaw(ptr, takeExistingRef: false);
                return wrapped == null ? Nil : new Variant(VariantType.Object, wrapped);
            }
            default:
                return Nil;
        }
    }

    public override string ToString() => Value?.ToString() ?? "null";
}

/// <summary>
/// Opaque owning wrappers for Godot container builtins passed through ptrcall.
/// </summary>
public sealed unsafe class GodotArray : IDisposable
{
    internal NativeArray Native;
    private bool _disposed;

    public GodotArray()
    {
        if (GodotBridge.IsInitialized)
        {
            fixed (NativeArray* p = &Native) GodotBridge.Api.BuiltinConstructDefault((int)VariantType.Array, p);
        }
    }

    internal GodotArray(NativeArray native) => Native = native;

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        if (GodotBridge.IsInitialized)
        {
            fixed (NativeArray* p = &Native) GodotBridge.Api.BuiltinDestroy((int)VariantType.Array, p);
        }
        GC.SuppressFinalize(this);
    }

    ~GodotArray() => Dispose();
}

public sealed unsafe class GodotDictionary : IDisposable
{
    internal NativeDictionary Native;
    private bool _disposed;

    public GodotDictionary()
    {
        if (GodotBridge.IsInitialized)
        {
            fixed (NativeDictionary* p = &Native) GodotBridge.Api.BuiltinConstructDefault((int)VariantType.Dictionary, p);
        }
    }

    internal GodotDictionary(NativeDictionary native) => Native = native;

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        if (GodotBridge.IsInitialized)
        {
            fixed (NativeDictionary* p = &Native) GodotBridge.Api.BuiltinDestroy((int)VariantType.Dictionary, p);
        }
        GC.SuppressFinalize(this);
    }

    ~GodotDictionary() => Dispose();
}

public sealed unsafe class PackedArrayHandle : IDisposable
{
    internal NativePackedArray Native;
    public VariantType VariantKind { get; }
    private bool _disposed;

    public PackedArrayHandle(VariantType kind)
    {
        VariantKind = kind;
        if (GodotBridge.IsInitialized)
        {
            fixed (NativePackedArray* p = &Native) GodotBridge.Api.BuiltinConstructDefault((int)kind, p);
        }
    }

    internal PackedArrayHandle(VariantType kind, NativePackedArray native)
    {
        VariantKind = kind;
        Native = native;
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        if (GodotBridge.IsInitialized)
        {
            fixed (NativePackedArray* p = &Native) GodotBridge.Api.BuiltinDestroy((int)VariantKind, p);
        }
        GC.SuppressFinalize(this);
    }

    ~PackedArrayHandle() => Dispose();
}
