#nullable enable
using System;
using System.Collections.Concurrent;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Text;

namespace Godot;

/// <summary>
/// Godot Variant.Type constants matching GDExtensionVariantType in Godot 4.6.2.
/// </summary>
public enum VariantType : int
{
    Nil = 0,
    Bool = 1,
    Int = 2,
    Float = 3,
    String = 4,
    Vector2 = 5,
    Vector2I = 6,
    Rect2 = 7,
    Rect2I = 8,
    Vector3 = 9,
    Vector3I = 10,
    Transform2D = 11,
    Vector4 = 12,
    Vector4I = 13,
    Plane = 14,
    Quaternion = 15,
    Aabb = 16,
    Basis = 17,
    Transform3D = 18,
    Projection = 19,
    Color = 20,
    StringName = 21,
    NodePath = 22,
    Rid = 23,
    Object = 24,
    Callable = 25,
    Signal = 26,
    Dictionary = 27,
    Array = 28,
    PackedByteArray = 29,
    PackedInt32Array = 30,
    PackedInt64Array = 31,
    PackedFloat32Array = 32,
    PackedFloat64Array = 33,
    PackedStringArray = 34,
    PackedVector2Array = 35,
    PackedVector3Array = 36,
    PackedColorArray = 37,
    PackedVector4Array = 38,
    Max = 39
}

[StructLayout(LayoutKind.Sequential)]
public struct NativeString
{
    public nint Opaque;
}

[StructLayout(LayoutKind.Sequential)]
public struct NativeStringName
{
    public nint Opaque;
}

[StructLayout(LayoutKind.Sequential)]
public struct NativeNodePath
{
    public nint Opaque;
}

[StructLayout(LayoutKind.Sequential)]
public struct NativeArray
{
    public nint Opaque;
}

[StructLayout(LayoutKind.Sequential)]
public struct NativeDictionary
{
    public nint Opaque;
}

[StructLayout(LayoutKind.Sequential)]
public struct NativeCallable
{
    public ulong A;
    public ulong B;
}

[StructLayout(LayoutKind.Sequential)]
public struct NativeSignal
{
    public ulong A;
    public ulong B;
}

[StructLayout(LayoutKind.Sequential)]
public struct NativePackedArray
{
    public nint P0;
    public nint P1;
}

[StructLayout(LayoutKind.Sequential)]
public struct NativeVariant
{
    public ulong A;
    public ulong B;
    public ulong C;
}

/// <summary>
/// Fixed-signature C-ABI bridge supplied by native godotcsx_runtime (PC CoreCLR, Android Mono, Web/WeChat Mono WASM).
/// </summary>
[StructLayout(LayoutKind.Sequential)]
public unsafe struct GodotCSXBridgeApi
{
    public const uint ExpectedAbiVersion = 1;

    public uint AbiVersion;
    public uint StructSize;

    // 1. ClassDB & Object lifecycle (10)
    public delegate* unmanaged[Cdecl]<byte*, nint> ClassdbConstructObject;
    public delegate* unmanaged[Cdecl]<byte*, byte*, long, nint> ClassdbGetMethodBind;
    public delegate* unmanaged[Cdecl]<byte*, nint> GetSingleton;
    public delegate* unmanaged[Cdecl]<nint, byte> ObjectIsInstanceValid;
    public delegate* unmanaged[Cdecl]<nint, byte*, int, int> ObjectGetClassName;
    public delegate* unmanaged[Cdecl]<byte*, byte*, byte> ClassdbIsParentClass;
    public delegate* unmanaged[Cdecl]<nint, void> ObjectDestroy;
    public delegate* unmanaged[Cdecl]<nint, ulong> ObjectGetInstanceId;
    public delegate* unmanaged[Cdecl]<ulong, nint> ObjectGetInstanceFromId;
    public delegate* unmanaged[Cdecl]<nint, nint> ObjectGetScriptInstanceHandle;

    // 2. RefCounted management (2)
    public delegate* unmanaged[Cdecl]<nint, byte> RefCountedReference;
    public delegate* unmanaged[Cdecl]<nint, byte> RefCountedUnreference;

    // 3. Generic method invocation (2)
    public delegate* unmanaged[Cdecl]<nint, nint, void**, void*, void> ObjectMethodBindPtrCall;
    public delegate* unmanaged[Cdecl]<nint, nint, void**, long, void*, int*, int> ObjectMethodBindCall;

    // 4. String / StringName / NodePath helpers (9)
    public delegate* unmanaged[Cdecl]<void*, byte*, int, void> StringNewUtf8;
    public delegate* unmanaged[Cdecl]<void*, byte*, int, int> StringToUtf8;
    public delegate* unmanaged[Cdecl]<void*, void> StringDestroy;

    public delegate* unmanaged[Cdecl]<void*, byte*, int, void> StringNameNewUtf8;
    public delegate* unmanaged[Cdecl]<void*, byte*, int, int> StringNameToUtf8;
    public delegate* unmanaged[Cdecl]<void*, void> StringNameDestroy;

    public delegate* unmanaged[Cdecl]<void*, byte*, int, void> NodePathNewUtf8;
    public delegate* unmanaged[Cdecl]<void*, byte*, int, int> NodePathToUtf8;
    public delegate* unmanaged[Cdecl]<void*, void> NodePathDestroy;

    // 5. Variant helpers (6)
    public delegate* unmanaged[Cdecl]<void*, void> VariantNewNil;
    public delegate* unmanaged[Cdecl]<void*, void*, void> VariantNewCopy;
    public delegate* unmanaged[Cdecl]<void*, void> VariantDestroy;
    public delegate* unmanaged[Cdecl]<void*, int> VariantGetType;
    public delegate* unmanaged[Cdecl]<int, void*, void*, void> VariantFromTypePtr;
    public delegate* unmanaged[Cdecl]<int, void*, void*, byte> VariantToTypePtr;

    // 6. Callable / Signal / Container helpers (5)
    public delegate* unmanaged[Cdecl]<void*, long, void> CallableNewManaged;
    public delegate* unmanaged[Cdecl]<void*, void> CallableDestroy;
    public delegate* unmanaged[Cdecl]<void*, void> SignalDestroy;
    public delegate* unmanaged[Cdecl]<int, void*, void> BuiltinConstructDefault;
    public delegate* unmanaged[Cdecl]<int, void*, void> BuiltinDestroy;

    // 7. Logging & Runtime services (3)
    public delegate* unmanaged[Cdecl]<byte*, int, byte, void> PrintUtf8;
    public delegate* unmanaged[Cdecl]<byte*, int, int> GetProjectRootUtf8;
    public delegate* unmanaged[Cdecl]<byte*, byte*, int, int> ReadResFileBytes;
}

/// <summary>
/// Reverse table populated by GodotCSX.Runtime and invoked by native godotcsx_runtime.
/// </summary>
[StructLayout(LayoutKind.Sequential)]
public unsafe struct GodotCSXManagedExports
{
    public uint AbiVersion;
    public uint StructSize;

    public delegate* unmanaged[Cdecl]<byte*, int, byte*, int, byte> LoadUserAssemblyBytes;
    public delegate* unmanaged[Cdecl]<byte*, int, byte*, int, byte> HmrReloadAssemblyBytes;

    public delegate* unmanaged[Cdecl]<byte*, byte*, nint, nint> CreateScriptInstance;
    public delegate* unmanaged[Cdecl]<nint, void> FreeScriptInstance;
    public delegate* unmanaged[Cdecl]<nint, byte*, byte> HasMethod;
    public delegate* unmanaged[Cdecl]<nint, byte*, void**, int, void*, byte> CallMethod;
    public delegate* unmanaged[Cdecl]<nint, int, byte, void> Notification;
    public delegate* unmanaged[Cdecl]<nint, byte*, void*, byte> SetProperty;
    public delegate* unmanaged[Cdecl]<nint, byte*, void*, byte> GetProperty;

    public delegate* unmanaged[Cdecl]<double, long, void> FramePump;
    public delegate* unmanaged[Cdecl]<long, void**, int, void*, void> InvokeManagedCallable;
    public delegate* unmanaged[Cdecl]<long, void> ReleaseManagedCallable;
    public delegate* unmanaged[Cdecl]<nint, nint> GetInstanceHandleForOwner;
    public delegate* unmanaged[Cdecl]<void> Shutdown;
}

/// <summary>
/// High-performance static gateway over GodotCSXBridgeApi used by all generated 900+ Godot classes.
/// </summary>
public static unsafe class GodotBridge
{
    private static GodotCSXBridgeApi _api;
    private static bool _initialized;

    private static readonly ConcurrentDictionary<string, nint> MethodBindCache = new(StringComparer.Ordinal);
    private static readonly ConcurrentDictionary<string, nint> SingletonCache = new(StringComparer.Ordinal);

    public static bool IsInitialized => _initialized;
    public static ref readonly GodotCSXBridgeApi Api => ref _api;

    public static void Initialize(nint bridgeApiPtr)
    {
        if (bridgeApiPtr == 0)
        {
            throw new ArgumentNullException(nameof(bridgeApiPtr));
        }

        GodotCSXBridgeApi* incoming = (GodotCSXBridgeApi*)bridgeApiPtr;
        if (incoming->AbiVersion != GodotCSXBridgeApi.ExpectedAbiVersion)
        {
            throw new InvalidOperationException(
                $"GodotCSXBridgeApi ABI version mismatch: expected {GodotCSXBridgeApi.ExpectedAbiVersion}, got {incoming->AbiVersion}.");
        }

        if (incoming->StructSize != (uint)sizeof(GodotCSXBridgeApi))
        {
            throw new InvalidOperationException(
                $"GodotCSXBridgeApi struct size mismatch: expected {sizeof(GodotCSXBridgeApi)}, got {incoming->StructSize}.");
        }

        _api = *incoming;
        MethodBindCache.Clear();
        SingletonCache.Clear();
        _initialized = true;
    }

    public static void ResetForShutdown()
    {
        MethodBindCache.Clear();
        SingletonCache.Clear();
        _initialized = false;
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    private static void EnsureInitialized()
    {
        if (!_initialized)
        {
            throw new InvalidOperationException("GodotBridge is not initialized. Native godotcsx_runtime must call Initialize first.");
        }
    }

    public static nint ConstructObject(string className)
    {
        EnsureInitialized();
        byte[] utf8 = EncodeNullTerminatedUtf8(className);
        fixed (byte* ptr = utf8)
        {
            return _api.ClassdbConstructObject(ptr);
        }
    }

    public static nint GetMethodBind(string className, string methodName, long hash)
    {
        EnsureInitialized();
        string key = string.Concat(className, "::", methodName, "#", hash.ToString());
        if (MethodBindCache.TryGetValue(key, out nint cached) && cached != 0)
        {
            return cached;
        }

        byte[] clsUtf8 = EncodeNullTerminatedUtf8(className);
        byte[] mthUtf8 = EncodeNullTerminatedUtf8(methodName);
        nint mb;
        fixed (byte* cPtr = clsUtf8)
        fixed (byte* mPtr = mthUtf8)
        {
            mb = _api.ClassdbGetMethodBind(cPtr, mPtr, hash);
        }

        if (mb != 0)
        {
            MethodBindCache[key] = mb;
        }
        return mb;
    }

    public static nint GetSingletonPtr(string name)
    {
        EnsureInitialized();
        if (SingletonCache.TryGetValue(name, out nint cached) && cached != 0)
        {
            return cached;
        }

        byte[] utf8 = EncodeNullTerminatedUtf8(name);
        nint ptr;
        fixed (byte* p = utf8)
        {
            ptr = _api.GetSingleton(p);
        }

        if (ptr != 0)
        {
            SingletonCache[name] = ptr;
        }
        return ptr;
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public static bool IsInstanceValid(nint objPtr)
    {
        return _initialized && objPtr != 0 && _api.ObjectIsInstanceValid(objPtr) != 0;
    }

    public static string GetObjectClassName(nint objPtr)
    {
        EnsureInitialized();
        if (objPtr == 0) return string.Empty;
        byte* stackBuf = stackalloc byte[128];
        int len = _api.ObjectGetClassName(objPtr, stackBuf, 128);
        if (len <= 0) return string.Empty;
        if (len <= 128)
        {
            return Encoding.UTF8.GetString(stackBuf, len);
        }
        byte[] heapBuf = new byte[len];
        fixed (byte* p = heapBuf)
        {
            int actual = _api.ObjectGetClassName(objPtr, p, len);
            return actual > 0 ? Encoding.UTF8.GetString(p, actual) : string.Empty;
        }
    }

    public static bool IsParentClass(string className, string parentName)
    {
        EnsureInitialized();
        byte[] cUtf8 = EncodeNullTerminatedUtf8(className);
        byte[] pUtf8 = EncodeNullTerminatedUtf8(parentName);
        fixed (byte* cp = cUtf8)
        fixed (byte* pp = pUtf8)
        {
            return _api.ClassdbIsParentClass(cp, pp) != 0;
        }
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public static void DestroyObject(nint objPtr)
    {
        if (_initialized && objPtr != 0)
        {
            _api.ObjectDestroy(objPtr);
        }
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public static ulong GetInstanceId(nint objPtr)
    {
        return (_initialized && objPtr != 0) ? _api.ObjectGetInstanceId(objPtr) : 0;
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public static nint GetInstanceFromId(ulong instanceId)
    {
        return (_initialized && instanceId != 0) ? _api.ObjectGetInstanceFromId(instanceId) : 0;
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public static nint GetScriptInstanceHandle(nint objPtr)
    {
        return (_initialized && objPtr != 0) ? _api.ObjectGetScriptInstanceHandle(objPtr) : 0;
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public static bool Reference(nint objPtr) => _initialized && objPtr != 0 && _api.RefCountedReference(objPtr) != 0;

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public static bool Unreference(nint objPtr) => _initialized && objPtr != 0 && _api.RefCountedUnreference(objPtr) != 0;

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public static void PtrCall(nint methodBind, nint objPtr, void** args, void* ret)
    {
        EnsureInitialized();
        if (methodBind == 0)
        {
            throw new MissingMethodException("Godot method bind pointer was null.");
        }
        _api.ObjectMethodBindPtrCall(methodBind, objPtr, args, ret);
    }

    public static NativeVariant VarArgCall(nint methodBind, nint objPtr, NativeVariant* args, int argCount)
    {
        EnsureInitialized();
        if (methodBind == 0)
        {
            throw new MissingMethodException("Godot vararg method bind pointer was null.");
        }

        void** argPtrs = stackalloc void*[argCount > 0 ? argCount : 1];
        for (int i = 0; i < argCount; i++)
        {
            argPtrs[i] = &args[i];
        }

        NativeVariant ret = default;
        _api.VariantNewNil(&ret);
        int callErr = 0;
        _api.ObjectMethodBindCall(methodBind, objPtr, argCount > 0 ? argPtrs : null, argCount, &ret, &callErr);
        return ret;
    }

    public static void StringFromManaged(NativeString* dst, string? value)
    {
        EnsureInitialized();
        if (string.IsNullOrEmpty(value))
        {
            byte empty = 0;
            _api.StringNewUtf8(dst, &empty, 0);
            return;
        }
        int maxBytes = Encoding.UTF8.GetByteCount(value);
        if (maxBytes <= 256)
        {
            byte* buf = stackalloc byte[maxBytes];
            int len = Encoding.UTF8.GetBytes(value, new Span<byte>(buf, maxBytes));
            _api.StringNewUtf8(dst, buf, len);
        }
        else
        {
            byte[] buf = Encoding.UTF8.GetBytes(value);
            fixed (byte* p = buf)
            {
                _api.StringNewUtf8(dst, p, buf.Length);
            }
        }
    }

    public static string StringToManaged(NativeString* src)
    {
        EnsureInitialized();
        byte* stackBuf = stackalloc byte[256];
        int len = _api.StringToUtf8(src, stackBuf, 256);
        if (len <= 0) return string.Empty;
        if (len <= 256)
        {
            return Encoding.UTF8.GetString(stackBuf, len);
        }
        byte[] heapBuf = new byte[len];
        fixed (byte* p = heapBuf)
        {
            int actual = _api.StringToUtf8(src, p, len);
            return actual > 0 ? Encoding.UTF8.GetString(p, actual) : string.Empty;
        }
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public static void StringDestroy(NativeString* dst) => _api.StringDestroy(dst);

    public static void StringNameFromManaged(NativeStringName* dst, string? value)
    {
        EnsureInitialized();
        if (string.IsNullOrEmpty(value))
        {
            byte empty = 0;
            _api.StringNameNewUtf8(dst, &empty, 0);
            return;
        }
        int maxBytes = Encoding.UTF8.GetByteCount(value);
        if (maxBytes <= 256)
        {
            byte* buf = stackalloc byte[maxBytes];
            int len = Encoding.UTF8.GetBytes(value, new Span<byte>(buf, maxBytes));
            _api.StringNameNewUtf8(dst, buf, len);
        }
        else
        {
            byte[] buf = Encoding.UTF8.GetBytes(value);
            fixed (byte* p = buf)
            {
                _api.StringNameNewUtf8(dst, p, buf.Length);
            }
        }
    }

    public static string StringNameToManaged(NativeStringName* src)
    {
        EnsureInitialized();
        byte* stackBuf = stackalloc byte[256];
        int len = _api.StringNameToUtf8(src, stackBuf, 256);
        if (len <= 0) return string.Empty;
        if (len <= 256)
        {
            return Encoding.UTF8.GetString(stackBuf, len);
        }
        byte[] heapBuf = new byte[len];
        fixed (byte* p = heapBuf)
        {
            int actual = _api.StringNameToUtf8(src, p, len);
            return actual > 0 ? Encoding.UTF8.GetString(p, actual) : string.Empty;
        }
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public static void StringNameDestroy(NativeStringName* dst) => _api.StringNameDestroy(dst);

    public static void NodePathFromManaged(NativeNodePath* dst, string? value)
    {
        EnsureInitialized();
        if (string.IsNullOrEmpty(value))
        {
            byte empty = 0;
            _api.NodePathNewUtf8(dst, &empty, 0);
            return;
        }
        int maxBytes = Encoding.UTF8.GetByteCount(value);
        if (maxBytes <= 256)
        {
            byte* buf = stackalloc byte[maxBytes];
            int len = Encoding.UTF8.GetBytes(value, new Span<byte>(buf, maxBytes));
            _api.NodePathNewUtf8(dst, buf, len);
        }
        else
        {
            byte[] buf = Encoding.UTF8.GetBytes(value);
            fixed (byte* p = buf)
            {
                _api.NodePathNewUtf8(dst, p, buf.Length);
            }
        }
    }

    public static string NodePathToManaged(NativeNodePath* src)
    {
        EnsureInitialized();
        byte* stackBuf = stackalloc byte[256];
        int len = _api.NodePathToUtf8(src, stackBuf, 256);
        if (len <= 0) return string.Empty;
        if (len <= 256)
        {
            return Encoding.UTF8.GetString(stackBuf, len);
        }
        byte[] heapBuf = new byte[len];
        fixed (byte* p = heapBuf)
        {
            int actual = _api.NodePathToUtf8(src, p, len);
            return actual > 0 ? Encoding.UTF8.GetString(p, actual) : string.Empty;
        }
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public static void NodePathDestroy(NativeNodePath* dst) => _api.NodePathDestroy(dst);

    public static void Print(string text, bool isError = false)
    {
        if (!_initialized)
        {
            if (isError) Console.Error.WriteLine(text);
            else Console.WriteLine(text);
            return;
        }

        byte[] utf8 = Encoding.UTF8.GetBytes(text);
        fixed (byte* p = utf8)
        {
            _api.PrintUtf8(p, utf8.Length, isError ? (byte)1 : (byte)0);
        }
    }

    public static string GetProjectRoot()
    {
        EnsureInitialized();
        byte* stackBuf = stackalloc byte[512];
        int len = _api.GetProjectRootUtf8(stackBuf, 512);
        if (len <= 0) return string.Empty;
        if (len <= 512) return Encoding.UTF8.GetString(stackBuf, len);
        byte[] heap = new byte[len];
        fixed (byte* p = heap)
        {
            int actual = _api.GetProjectRootUtf8(p, len);
            return actual > 0 ? Encoding.UTF8.GetString(p, actual) : string.Empty;
        }
    }

    public static byte[]? ReadResFileBytes(string resPath)
    {
        EnsureInitialized();
        byte[] pathUtf8 = EncodeNullTerminatedUtf8(resPath);
        fixed (byte* pp = pathUtf8)
        {
            int len = _api.ReadResFileBytes(pp, null, 0);
            if (len < 0) return null;
            if (len == 0) return Array.Empty<byte>();
            byte[] buf = new byte[len];
            fixed (byte* bp = buf)
            {
                int actual = _api.ReadResFileBytes(pp, bp, len);
                if (actual < 0) return null;
                if (actual != len) Array.Resize(ref buf, actual);
                return buf;
            }
        }
    }

    public static byte[] EncodeNullTerminatedUtf8(string value)
    {
        int count = Encoding.UTF8.GetByteCount(value);
        byte[] buf = new byte[count + 1];
        Encoding.UTF8.GetBytes(value, 0, value.Length, buf, 0);
        buf[count] = 0;
        return buf;
    }

    public static string DecodeNullTerminatedUtf8(byte* ptr)
    {
        if (ptr == null) return string.Empty;
        int len = 0;
        while (ptr[len] != 0) len++;
        return len == 0 ? string.Empty : Encoding.UTF8.GetString(ptr, len);
    }
}
