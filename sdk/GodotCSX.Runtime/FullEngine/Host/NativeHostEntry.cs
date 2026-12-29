#nullable enable
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Runtime.Loader;
using Godot;

namespace GodotCSX.Runtime;

public static class ManagedCallableRegistry
{
    private static long _nextId;
    private static readonly ConcurrentDictionary<long, Func<Variant[], Variant>> Callbacks = new();

    public static long Register(Func<Variant[], Variant> callback)
    {
        long id = System.Threading.Interlocked.Increment(ref _nextId);
        Callbacks[id] = callback;
        return id;
    }

    public static Variant Invoke(long id, Variant[] args)
    {
        if (Callbacks.TryGetValue(id, out var fn))
        {
            return fn(args);
        }
        return Variant.Nil;
    }

    public static void Release(long id)
    {
        Callbacks.TryRemove(id, out _);
    }

    public static void Clear() => Callbacks.Clear();
}

internal sealed class CollectibleGameLoadContext : AssemblyLoadContext
{
    private readonly string? _probeDir;

    public CollectibleGameLoadContext(string name, string? probeDir = null)
        : base(name, isCollectible: true)
    {
        _probeDir = probeDir;
    }

    protected override Assembly? Load(AssemblyName assemblyName)
    {
        if (string.Equals(assemblyName.Name, "GodotCSX.Runtime", StringComparison.OrdinalIgnoreCase))
        {
            return typeof(GodotBridge).Assembly;
        }
        if (!string.IsNullOrEmpty(_probeDir) && !string.IsNullOrEmpty(assemblyName.Name))
        {
            string candidate = Path.Combine(_probeDir, assemblyName.Name + ".dll");
            if (File.Exists(candidate))
            {
                byte[] bytes = File.ReadAllBytes(candidate);
                using MemoryStream ms = new(bytes);
                return LoadFromStream(ms);
            }
        }
        return null;
    }
}

public static unsafe class NativeHostEntry
{
    private sealed class LiveScriptRecord
    {
        public nint OwnerPtr;
        public string ResPath = string.Empty;
        public string TypeName = string.Empty;
        public nint GcHandle;
        public GodotObject Instance = null!;
    }

    private static CollectibleGameLoadContext? _gameAlc;
    private static Assembly? _gameAssembly;
    private static int _hmrGeneration;
    private static readonly Dictionary<string, Type> TypeByFullName = new(StringComparer.Ordinal);
    private static readonly Dictionary<string, Type> TypeBySimpleName = new(StringComparer.OrdinalIgnoreCase);
    private static readonly Dictionary<nint, LiveScriptRecord> LiveByHandle = new();
    private static readonly Dictionary<nint, LiveScriptRecord> LiveByOwner = new();
    private static readonly object StateLock = new();

    private static readonly Dictionary<string, string> LifecycleMap = new(StringComparer.Ordinal)
    {
        ["_enter_tree"] = "_EnterTree",
        ["_ready"] = "_Ready",
        ["_process"] = "_Process",
        ["_physics_process"] = "_PhysicsProcess",
        ["_input"] = "_Input",
        ["_unhandled_input"] = "_UnhandledInput",
        ["_exit_tree"] = "_ExitTree",
        ["_notification"] = "_Notification"
    };

    /// <summary>
    /// Plain static entry point invocable via mono_runtime_invoke on Web/WeChat/Android Mono runtimes.
    /// Populates the exact same Cdecl GodotCSXManagedExports function-pointer table as CoreCLR hostfxr.
    /// </summary>
    public static int InitializeFromMono(nint bridgeApiPtr, nint managedExportsOutPtr)
    {
        return InitializeCore(bridgeApiPtr, managedExportsOutPtr);
    }

    /// <summary>
    /// CoreCLR hostfxr entry point (UnmanagedCallersOnly, Cdecl).
    /// </summary>
    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static int Initialize(nint bridgeApiPtr, nint managedExportsOutPtr)
    {
        return InitializeCore(bridgeApiPtr, managedExportsOutPtr);
    }

    private static int InitializeCore(nint bridgeApiPtr, nint managedExportsOutPtr)
    {
        try
        {
            GodotSynchronizationContext.CaptureMainThread();
            GodotBridge.Initialize(bridgeApiPtr);

            if (managedExportsOutPtr == 0) return -1;

            GodotCSXManagedExports* exports = (GodotCSXManagedExports*)managedExportsOutPtr;
            exports->AbiVersion = GodotCSXBridgeApi.ExpectedAbiVersion;
            exports->StructSize = (uint)sizeof(GodotCSXManagedExports);

            exports->LoadUserAssemblyBytes = &LoadUserAssemblyBytes;
            exports->HmrReloadAssemblyBytes = &HmrReloadAssemblyBytes;
            exports->CreateScriptInstance = &CreateScriptInstance;
            exports->FreeScriptInstance = &FreeScriptInstance;
            exports->HasMethod = &HasMethod;
            exports->CallMethod = &CallMethod;
            exports->Notification = &Notification;
            exports->SetProperty = &SetProperty;
            exports->GetProperty = &GetProperty;
            exports->FramePump = &FramePump;
            exports->InvokeManagedCallable = &InvokeManagedCallable;
            exports->ReleaseManagedCallable = &ReleaseManagedCallable;
            exports->GetInstanceHandleForOwner = &GetInstanceHandleForOwner;
            exports->Shutdown = &Shutdown;

            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[GodotCSX] NativeHostEntry.Initialize failed: {ex}");
            return -2;
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static byte LoadUserAssemblyBytes(byte* dllBytes, int dllLen, byte* pdbBytes, int pdbLen)
    {
        try
        {
            if (dllBytes == null || dllLen <= 0) return 0;
            byte[] dllCopy = new byte[dllLen];
            Marshal.Copy((nint)dllBytes, dllCopy, 0, dllLen);
            byte[]? pdbCopy = null;
            if (pdbBytes != null && pdbLen > 0)
            {
                pdbCopy = new byte[pdbLen];
                Marshal.Copy((nint)pdbBytes, pdbCopy, 0, pdbLen);
            }

            lock (StateLock)
            {
                Assembly asm;
                if (OperatingSystem.IsBrowser())
                {
                    // On Mono browser-wasm (Web/WeChat), dynamically load business assembly bytes via Assembly.Load(byte[])
                    // without statically linking business code into WASM.
                    asm = pdbCopy != null
                        ? Assembly.Load(dllCopy, pdbCopy)
                        : Assembly.Load(dllCopy);
                    _gameAlc = null;
                    _hmrGeneration++;
                }
                else
                {
                    string? projectRoot = GodotBridge.IsInitialized ? GodotBridge.GetProjectRoot() : null;
                    string? probeDir = !string.IsNullOrEmpty(projectRoot)
                        ? Path.Combine(projectRoot, ".godotcsx", "bin")
                        : null;

                    var alc = new CollectibleGameLoadContext($"GodotCSX_Game_Gen{++_hmrGeneration}", probeDir);
                    using (MemoryStream dllStream = new(dllCopy))
                    {
                        if (pdbCopy != null)
                        {
                            using MemoryStream pdbStream = new(pdbCopy);
                            asm = alc.LoadFromStream(dllStream, pdbStream);
                        }
                        else
                        {
                            asm = alc.LoadFromStream(dllStream);
                        }
                    }

                    _gameAlc = alc;
                }

                _gameAssembly = asm;
                RebuildTypeIndex(asm);
            }

            return 1;
        }
        catch (Exception ex)
        {
            GD.PrintErr($"[GodotCSX] LoadUserAssemblyBytes failed: {ex}");
            return 0;
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static byte HmrReloadAssemblyBytes(byte* dllBytes, int dllLen, byte* pdbBytes, int pdbLen)
    {
        try
        {
            if (dllBytes == null || dllLen <= 0) return 0;
            byte[] dllCopy = new byte[dllLen];
            Marshal.Copy((nint)dllBytes, dllCopy, 0, dllLen);
            byte[]? pdbCopy = null;
            if (pdbBytes != null && pdbLen > 0)
            {
                pdbCopy = new byte[pdbLen];
                Marshal.Copy((nint)pdbBytes, pdbCopy, 0, pdbLen);
            }

            CollectibleGameLoadContext? oldAlc;
            List<(LiveScriptRecord Record, Dictionary<string, object?> State)> snapshots = new();

            lock (StateLock)
            {
                oldAlc = _gameAlc;

                // 1. Snapshot all live script instances ([Export] and [PersistState] fields & properties).
                foreach (var rec in LiveByOwner.Values.ToList())
                {
                    if (!GodotBridge.IsInstanceValid(rec.OwnerPtr)) continue;
                    snapshots.Add((rec, CaptureStateSnapshot(rec.Instance)));
                }

                // 2. Load new assembly in a fresh collectible AssemblyLoadContext (or Assembly.Load(byte[]) on browser-wasm).
                Assembly newAsm;
                if (OperatingSystem.IsBrowser())
                {
                    newAsm = pdbCopy != null
                        ? Assembly.Load(dllCopy, pdbCopy)
                        : Assembly.Load(dllCopy);
                    _gameAlc = null;
                    _hmrGeneration++;
                }
                else
                {
                    string? projectRoot = GodotBridge.IsInitialized ? GodotBridge.GetProjectRoot() : null;
                    string? probeDir = !string.IsNullOrEmpty(projectRoot)
                        ? Path.Combine(projectRoot, ".godotcsx", "bin")
                        : null;

                    var newAlc = new CollectibleGameLoadContext($"GodotCSX_Game_Gen{++_hmrGeneration}", probeDir);
                    using (MemoryStream dllStream = new(dllCopy))
                    {
                        if (pdbCopy != null)
                        {
                            using MemoryStream pdbStream = new(pdbCopy);
                            newAsm = newAlc.LoadFromStream(dllStream, pdbStream);
                        }
                        else
                        {
                            newAsm = newAlc.LoadFromStream(dllStream);
                        }
                    }

                    _gameAlc = newAlc;
                }

                _gameAssembly = newAsm;
                RebuildTypeIndex(newAsm);

                // 3. Hot-swap every live script instance and restore captured state.
                foreach (var (rec, state) in snapshots)
                {
                    Type? newType = ResolveScriptType(rec.ResPath, rec.TypeName);
                    if (newType == null)
                    {
                        GD.PrintErr($"[GodotCSX][HMR] Could not resolve type '{rec.TypeName}' ({rec.ResPath}) in reloaded assembly.");
                        continue;
                    }

                    GodotObject.PendingNativeOwner = rec.OwnerPtr;
                    GodotObject.PendingTakeExistingRef = false;
                    object? created;
                    try
                    {
                        created = Activator.CreateInstance(newType);
                    }
                    finally
                    {
                        GodotObject.PendingNativeOwner = 0;
                        GodotObject.PendingTakeExistingRef = false;
                    }

                    if (created is not GodotObject newInstance) continue;

                    RestoreStateSnapshot(newInstance, state);
                    if (newInstance is Node node)
                    {
                        node.AutoBindGodotNodes();
                    }

                    nint oldHandle = rec.GcHandle;
                    GodotObject oldInstance = rec.Instance;

                    nint newHandle = (nint)GCHandle.Alloc(newInstance);
                    LiveByHandle.Remove(oldHandle);
                    rec.GcHandle = newHandle;
                    rec.Instance = newInstance;
                    LiveByHandle[newHandle] = rec;

                    oldInstance.MarkDestroyedByEngine();
                    if (oldHandle != 0)
                    {
                        GCHandle.FromIntPtr(oldHandle).Free();
                    }

                    // Invoke optional OnAfterHotReload() lifecycle callback on the new instance.
                    MethodInfo? hook = newType.GetMethod("OnAfterHotReload", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic, null, Type.EmptyTypes, null);
                    hook?.Invoke(newInstance, null);
                }
            }

            if (oldAlc != null)
            {
                try { oldAlc.Unload(); }
                catch { }
            }

            return 1;
        }
        catch (Exception ex)
        {
            GD.PrintErr($"[GodotCSX][HMR] HmrReloadAssemblyBytes failed: {ex}");
            return 0;
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static nint CreateScriptInstance(byte* resPathUtf8, byte* typeNameUtf8, nint ownerObjPtr)
    {
        try
        {
            GodotSynchronizationContext.CaptureMainThread();
            string resPath = GodotBridge.DecodeNullTerminatedUtf8(resPathUtf8);
            string typeName = GodotBridge.DecodeNullTerminatedUtf8(typeNameUtf8);

            Type? type;
            lock (StateLock)
            {
                type = ResolveScriptType(resPath, typeName);
            }

            if (type == null)
            {
                GD.PrintErr($"[GodotCSX] Script type not found: resPath='{resPath}' typeName='{typeName}'.");
                return 0;
            }

            GodotObject.PendingNativeOwner = ownerObjPtr;
            GodotObject.PendingTakeExistingRef = false;
            object? created;
            try
            {
                created = Activator.CreateInstance(type);
            }
            finally
            {
                GodotObject.PendingNativeOwner = 0;
                GodotObject.PendingTakeExistingRef = false;
            }

            if (created is not GodotObject instance)
            {
                GD.PrintErr($"[GodotCSX] Type '{type.FullName}' does not inherit GodotObject.");
                return 0;
            }

            nint handle = (nint)GCHandle.Alloc(instance);
            var record = new LiveScriptRecord
            {
                OwnerPtr = ownerObjPtr,
                ResPath = resPath,
                TypeName = type.FullName ?? typeName,
                GcHandle = handle,
                Instance = instance
            };

            lock (StateLock)
            {
                LiveByHandle[handle] = record;
                if (ownerObjPtr != 0)
                {
                    LiveByOwner[ownerObjPtr] = record;
                }
            }

            return handle;
        }
        catch (Exception ex)
        {
            GD.PrintErr($"[GodotCSX] CreateScriptInstance failed: {ex}");
            return 0;
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static void FreeScriptInstance(nint gcHandle)
    {
        if (gcHandle == 0) return;
        try
        {
            LiveScriptRecord? rec = null;
            lock (StateLock)
            {
                if (LiveByHandle.Remove(gcHandle, out rec))
                {
                    if (rec.OwnerPtr != 0 && LiveByOwner.TryGetValue(rec.OwnerPtr, out var cur) && cur.GcHandle == gcHandle)
                    {
                        LiveByOwner.Remove(rec.OwnerPtr);
                    }
                }
            }

            rec?.Instance.MarkDestroyedByEngine();
            GCHandle.FromIntPtr(gcHandle).Free();
        }
        catch (Exception ex)
        {
            GD.PrintErr($"[GodotCSX] FreeScriptInstance failed: {ex}");
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static byte HasMethod(nint gcHandle, byte* methodNameUtf8)
    {
        if (gcHandle == 0) return 0;
        try
        {
            if (GCHandle.FromIntPtr(gcHandle).Target is not GodotObject target) return 0;
            string name = GodotBridge.DecodeNullTerminatedUtf8(methodNameUtf8);
            MethodInfo? mi = ResolveMethod(target.GetType(), name, -1);
            if (mi == null) return 0;

            // Only claim lifecycle override if the script (or a user base class) actually overrides it.
            if (LifecycleMap.ContainsKey(name))
            {
                if (mi.DeclaringType == typeof(Node) || mi.DeclaringType == typeof(GodotObject))
                {
                    // Still allow _ready if class has [GodotNode] attributes so AutoBindGodotNodes runs.
                    if (name == "_ready" && HasGodotNodeBindings(target.GetType())) return 1;
                    return 0;
                }
            }

            return 1;
        }
        catch
        {
            return 0;
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static byte CallMethod(nint gcHandle, byte* methodNameUtf8, void** variantArgs, int argCount, void* retVariant)
    {
        if (gcHandle == 0) return 0;
        try
        {
            GodotSynchronizationContext.CaptureMainThread();
            if (GCHandle.FromIntPtr(gcHandle).Target is not GodotObject target) return 0;
            string name = GodotBridge.DecodeNullTerminatedUtf8(methodNameUtf8);

            if (name == "_ready" && target is Node readyNode)
            {
                readyNode.AutoBindGodotNodes();
            }

            MethodInfo? mi = ResolveMethod(target.GetType(), name, argCount);
            if (mi == null) return 0;

            ParameterInfo[] parameters = mi.GetParameters();
            object?[] invokeArgs = new object?[parameters.Length];
            for (int i = 0; i < parameters.Length; i++)
            {
                if (i < argCount && variantArgs != null && variantArgs[i] != null)
                {
                    Variant v = Variant.FromNative((NativeVariant*)variantArgs[i]);
                    invokeArgs[i] = ConvertVariantToClr(v, parameters[i].ParameterType);
                }
                else if (parameters[i].HasDefaultValue)
                {
                    invokeArgs[i] = parameters[i].DefaultValue;
                }
                else
                {
                    invokeArgs[i] = parameters[i].ParameterType.IsValueType
                        ? Activator.CreateInstance(parameters[i].ParameterType)
                        : null;
                }
            }

            object? result = mi.Invoke(target, invokeArgs);
            if (retVariant != null && mi.ReturnType != typeof(void))
            {
                Variant vRet = Variant.FromObject(result);
                NativeVariant nv = Variant.ToNative(vRet);
                GodotBridge.Api.VariantDestroy(retVariant);
                *(NativeVariant*)retVariant = nv;
            }
            return 1;
        }
        catch (TargetInvocationException tie)
        {
            GD.PrintErr($"[GodotCSX] Exception in script method: {tie.InnerException ?? tie}");
            return 0;
        }
        catch (Exception ex)
        {
            GD.PrintErr($"[GodotCSX] CallMethod failed: {ex}");
            return 0;
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static void Notification(nint gcHandle, int what, byte reversed)
    {
        if (gcHandle == 0) return;
        try
        {
            GodotSynchronizationContext.CaptureMainThread();
            if (GCHandle.FromIntPtr(gcHandle).Target is GodotObject target)
            {
                target._Notification(what);
            }
        }
        catch (Exception ex)
        {
            GD.PrintErr($"[GodotCSX] Notification({what}) failed: {ex}");
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static byte SetProperty(nint gcHandle, byte* propNameUtf8, void* variantVal)
    {
        if (gcHandle == 0 || variantVal == null) return 0;
        try
        {
            if (GCHandle.FromIntPtr(gcHandle).Target is not GodotObject target) return 0;
            string name = GodotBridge.DecodeNullTerminatedUtf8(propNameUtf8);
            Variant v = Variant.FromNative((NativeVariant*)variantVal);

            Type type = target.GetType();
            const BindingFlags flags = BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;

            PropertyInfo? prop = type.GetProperty(name, flags);
            if (prop != null && prop.CanWrite)
            {
                prop.SetValue(target, ConvertVariantToClr(v, prop.PropertyType));
                return 1;
            }

            FieldInfo? field = type.GetField(name, flags);
            if (field != null)
            {
                field.SetValue(target, ConvertVariantToClr(v, field.FieldType));
                return 1;
            }

            return 0;
        }
        catch (Exception ex)
        {
            GD.PrintErr($"[GodotCSX] SetProperty failed: {ex}");
            return 0;
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static byte GetProperty(nint gcHandle, byte* propNameUtf8, void* outVariantVal)
    {
        if (gcHandle == 0 || outVariantVal == null) return 0;
        try
        {
            if (GCHandle.FromIntPtr(gcHandle).Target is not GodotObject target) return 0;
            string name = GodotBridge.DecodeNullTerminatedUtf8(propNameUtf8);

            Type type = target.GetType();
            const BindingFlags flags = BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;

            object? val;
            PropertyInfo? prop = type.GetProperty(name, flags);
            if (prop != null && prop.CanRead)
            {
                val = prop.GetValue(target);
            }
            else
            {
                FieldInfo? field = type.GetField(name, flags);
                if (field == null) return 0;
                val = field.GetValue(target);
            }

            Variant v = Variant.FromObject(val);
            NativeVariant nv = Variant.ToNative(v);
            GodotBridge.Api.VariantDestroy(outVariantVal);
            *(NativeVariant*)outVariantVal = nv;
            return 1;
        }
        catch (Exception ex)
        {
            GD.PrintErr($"[GodotCSX] GetProperty failed: {ex}");
            return 0;
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static void FramePump(double deltaSec, long frameIndex)
    {
        try
        {
            GodotSynchronizationContext.Instance.Pump(deltaSec, frameIndex);
        }
        catch (Exception ex)
        {
            GD.PrintErr($"[GodotCSX] FramePump failed: {ex}");
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static void InvokeManagedCallable(long callbackId, void** variantArgs, int argCount, void* retVariant)
    {
        try
        {
            GodotSynchronizationContext.CaptureMainThread();
            Variant[] args = argCount > 0 ? new Variant[argCount] : Array.Empty<Variant>();
            for (int i = 0; i < argCount; i++)
            {
                if (variantArgs != null && variantArgs[i] != null)
                {
                    args[i] = Variant.FromNative((NativeVariant*)variantArgs[i]);
                }
            }

            Variant res = ManagedCallableRegistry.Invoke(callbackId, args);
            if (retVariant != null && !res.IsNil)
            {
                NativeVariant nv = Variant.ToNative(res);
                GodotBridge.Api.VariantDestroy(retVariant);
                *(NativeVariant*)retVariant = nv;
            }
        }
        catch (Exception ex)
        {
            GD.PrintErr($"[GodotCSX] InvokeManagedCallable({callbackId}) failed: {ex}");
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static void ReleaseManagedCallable(long callbackId)
    {
        ManagedCallableRegistry.Release(callbackId);
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static nint GetInstanceHandleForOwner(nint ownerObjPtr)
    {
        lock (StateLock)
        {
            return LiveByOwner.TryGetValue(ownerObjPtr, out var rec) ? rec.GcHandle : 0;
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static void Shutdown()
    {
        try
        {
            lock (StateLock)
            {
                foreach (var rec in LiveByHandle.Values)
                {
                    rec.Instance.MarkDestroyedByEngine();
                    if (rec.GcHandle != 0)
                    {
                        try { GCHandle.FromIntPtr(rec.GcHandle).Free(); } catch { }
                    }
                }
                LiveByHandle.Clear();
                LiveByOwner.Clear();
                TypeByFullName.Clear();
                TypeBySimpleName.Clear();
                _gameAssembly = null;
                _gameAlc?.Unload();
                _gameAlc = null;
            }
            ManagedCallableRegistry.Clear();
            GodotSynchronizationContext.Instance.Clear();
            GC.Collect();
            GC.WaitForPendingFinalizers();
            GC.Collect();
            GodotBridge.ResetForShutdown();
        }
        catch { }
    }

    private static void RebuildTypeIndex(Assembly asm)
    {
        TypeByFullName.Clear();
        TypeBySimpleName.Clear();
        foreach (Type t in asm.GetTypes())
        {
            if (t.IsAbstract || !typeof(GodotObject).IsAssignableFrom(t)) continue;
            if (!string.IsNullOrEmpty(t.FullName))
            {
                TypeByFullName[t.FullName] = t;
            }
            TypeBySimpleName[t.Name] = t;
        }
    }

    private static Type? ResolveScriptType(string resPath, string typeName)
    {
        if (!string.IsNullOrEmpty(typeName))
        {
            if (TypeByFullName.TryGetValue(typeName, out var exact)) return exact;
            if (TypeBySimpleName.TryGetValue(typeName, out var simple)) return simple;
        }
        if (!string.IsNullOrEmpty(resPath))
        {
            string fileStem = Path.GetFileNameWithoutExtension(resPath);
            if (TypeBySimpleName.TryGetValue(fileStem, out var byFile)) return byFile;
        }
        return null;
    }

    private static MethodInfo? ResolveMethod(Type type, string name, int argCount)
    {
        string clrName = LifecycleMap.TryGetValue(name, out var mapped) ? mapped : name;
        const BindingFlags flags = BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;

        MethodInfo? candidate = null;
        foreach (MethodInfo mi in type.GetMethods(flags))
        {
            if (!string.Equals(mi.Name, clrName, StringComparison.Ordinal) &&
                !string.Equals(mi.Name, name, StringComparison.Ordinal))
            {
                continue;
            }
            if (argCount < 0) return mi;
            var ps = mi.GetParameters();
            if (ps.Length == argCount) return mi;
            if (ps.Length >= argCount && ps.Skip(argCount).All(p => p.HasDefaultValue))
            {
                candidate = mi;
            }
        }
        return candidate;
    }

    private static bool HasGodotNodeBindings(Type type)
    {
        const BindingFlags flags = BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;
        return type.GetFields(flags).Any(f => f.GetCustomAttribute<GodotNodeAttribute>() != null)
            || type.GetProperties(flags).Any(p => p.GetCustomAttribute<GodotNodeAttribute>() != null);
    }

    private static Dictionary<string, object?> CaptureStateSnapshot(GodotObject instance)
    {
        Dictionary<string, object?> state = new(StringComparer.Ordinal);
        Type type = instance.GetType();
        const BindingFlags flags = BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;

        foreach (FieldInfo f in type.GetFields(flags))
        {
            if (f.GetCustomAttribute<ExportAttribute>() == null &&
                f.GetCustomAttribute<ExportRangeAttribute>() == null &&
                f.GetCustomAttribute<PersistStateAttribute>() == null)
            {
                continue;
            }
            state[f.Name] = NormalizeForSnapshot(f.GetValue(instance));
        }

        foreach (PropertyInfo p in type.GetProperties(flags))
        {
            if (!p.CanRead || !p.CanWrite) continue;
            if (p.GetCustomAttribute<ExportAttribute>() == null &&
                p.GetCustomAttribute<ExportRangeAttribute>() == null &&
                p.GetCustomAttribute<PersistStateAttribute>() == null)
            {
                continue;
            }
            state[p.Name] = NormalizeForSnapshot(p.GetValue(instance));
        }

        return state;
    }

    private readonly struct GodotObjectPtrSnapshot
    {
        public readonly nint NativePtr;
        public GodotObjectPtrSnapshot(nint ptr) => NativePtr = ptr;
    }

    private static object? NormalizeForSnapshot(object? value)
    {
        if (value == null) return null;
        if (value is GodotObject go) return new GodotObjectPtrSnapshot(go.NativePtr);
        if (value.GetType().IsEnum) return Convert.ToInt64(value);
        return value;
    }

    private static void RestoreStateSnapshot(GodotObject instance, Dictionary<string, object?> state)
    {
        Type type = instance.GetType();
        const BindingFlags flags = BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;

        foreach (var (name, raw) in state)
        {
            PropertyInfo? prop = type.GetProperty(name, flags);
            if (prop != null && prop.CanWrite)
            {
                object? converted = ConvertSnapshotToTarget(raw, prop.PropertyType);
                if (converted != null || !prop.PropertyType.IsValueType)
                {
                    prop.SetValue(instance, converted);
                }
                continue;
            }

            FieldInfo? field = type.GetField(name, flags);
            if (field != null)
            {
                object? converted = ConvertSnapshotToTarget(raw, field.FieldType);
                if (converted != null || !field.FieldType.IsValueType)
                {
                    field.SetValue(instance, converted);
                }
            }
        }
    }

    private static object? ConvertSnapshotToTarget(object? raw, Type targetType)
    {
        if (raw == null) return null;
        if (raw is GodotObjectPtrSnapshot snap)
        {
            if (snap.NativePtr == 0 || !GodotBridge.IsInstanceValid(snap.NativePtr)) return null;
            GodotObject? obj = GodotObject.WrapRaw(snap.NativePtr, takeExistingRef: false);
            return targetType.IsInstanceOfType(obj) ? obj : null;
        }
        if (targetType.IsInstanceOfType(raw)) return raw;
        if (targetType.IsEnum) return Enum.ToObject(targetType, Convert.ToInt64(raw));
        try { return Convert.ChangeType(raw, targetType); }
        catch { return null; }
    }

    private static object? ConvertVariantToClr(Variant v, Type targetType)
    {
        if (targetType == typeof(Variant)) return v;
        if (v.IsNil)
        {
            return targetType.IsValueType ? Activator.CreateInstance(targetType) : null;
        }

        Type underlying = Nullable.GetUnderlyingType(targetType) ?? targetType;
        if (underlying == typeof(bool)) return v.AsBool();
        if (underlying == typeof(int)) return v.AsInt32();
        if (underlying == typeof(long)) return v.AsInt64();
        if (underlying == typeof(uint)) return unchecked((uint)v.AsInt64());
        if (underlying == typeof(ulong)) return unchecked((ulong)v.AsInt64());
        if (underlying == typeof(short)) return (short)v.AsInt64();
        if (underlying == typeof(byte)) return (byte)v.AsInt64();
        if (underlying == typeof(float)) return v.AsSingle();
        if (underlying == typeof(double)) return v.AsDouble();
        if (underlying == typeof(string)) return v.AsString();
        if (underlying == typeof(StringName)) return v.AsStringName();
        if (underlying == typeof(NodePath)) return v.AsNodePath();
        if (underlying == typeof(Vector2)) return v.AsVector2();
        if (underlying == typeof(Vector2I)) return v.AsVector2I();
        if (underlying == typeof(Rect2)) return v.AsRect2();
        if (underlying == typeof(Rect2I)) return v.AsRect2I();
        if (underlying == typeof(Vector3)) return v.AsVector3();
        if (underlying == typeof(Vector3I)) return v.AsVector3I();
        if (underlying == typeof(Transform2D)) return v.AsTransform2D();
        if (underlying == typeof(Vector4)) return v.AsVector4();
        if (underlying == typeof(Vector4I)) return v.AsVector4I();
        if (underlying == typeof(Plane)) return v.AsPlane();
        if (underlying == typeof(Quaternion)) return v.AsQuaternion();
        if (underlying == typeof(AABB)) return v.AsAabb();
        if (underlying == typeof(Basis)) return v.AsBasis();
        if (underlying == typeof(Transform3D)) return v.AsTransform3D();
        if (underlying == typeof(Projection)) return v.AsProjection();
        if (underlying == typeof(Color)) return v.AsColor();
        if (underlying == typeof(RID)) return v.AsRid();
        if (underlying.IsEnum) return Enum.ToObject(underlying, v.AsInt64());
        if (typeof(GodotObject).IsAssignableFrom(underlying))
        {
            GodotObject? obj = v.AsGodotObject();
            return underlying.IsInstanceOfType(obj) ? obj : null;
        }
        return v.Value;
    }
}
