#nullable enable
using System;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;

namespace Godot;

public partial class GodotObject : IDisposable
{
    [ThreadStatic]
    internal static nint PendingNativeOwner;

    [ThreadStatic]
    internal static bool PendingTakeExistingRef;

    private nint _nativePtr;
    private ulong _instanceId;
    private bool _ownsRef;
    private bool _disposed;
    private CancellationTokenSource? _destroyCts;

    public nint NativePtr => _nativePtr;
    public ulong InstanceId => _instanceId;
    public bool IsNativeValid => _nativePtr != 0 && _instanceId != 0 && GodotBridge.GetInstanceFromId(_instanceId) == _nativePtr;

    public CancellationToken DestroyToken
    {
        get
        {
            _destroyCts ??= new CancellationTokenSource();
            return _destroyCts.Token;
        }
    }

    protected GodotObject(string nativeClassName)
    {
        if (PendingNativeOwner != 0)
        {
            _nativePtr = PendingNativeOwner;
            bool takeRef = PendingTakeExistingRef;
            PendingNativeOwner = 0;
            PendingTakeExistingRef = false;
            _instanceId = GodotBridge.GetInstanceId(_nativePtr);
            _ownsRef = takeRef;
            return;
        }

        if (GodotBridge.IsInitialized)
        {
            _nativePtr = GodotBridge.ConstructObject(nativeClassName);
            _instanceId = GodotBridge.GetInstanceId(_nativePtr);
            if (_nativePtr != 0 && this is RefCounted)
            {
                GodotBridge.Reference(_nativePtr);
                _ownsRef = true;
            }
        }
    }

    internal GodotObject(nint nativePtr, bool takeExistingRef)
    {
        _nativePtr = nativePtr;
        _instanceId = nativePtr != 0 ? GodotBridge.GetInstanceId(nativePtr) : 0;
        _ownsRef = takeExistingRef;
    }

    internal void AcquireRefOwnership()
    {
        _ownsRef = true;
    }

    internal void MarkDestroyedByEngine()
    {
        if (_disposed) return;
        _disposed = true;
        try
        {
            _destroyCts?.Cancel();
        }
        catch { }
        try
        {
            _destroyCts?.Dispose();
        }
        catch { }
        _destroyCts = null;
        _nativePtr = 0;
        _ownsRef = false;
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        if (_ownsRef && _nativePtr != 0 && GodotBridge.IsInitialized && GodotBridge.IsInstanceValid(_nativePtr))
        {
            GodotBridge.Unreference(_nativePtr);
        }
        _ownsRef = false;
        try { _destroyCts?.Cancel(); } catch { }
        try { _destroyCts?.Dispose(); } catch { }
        _destroyCts = null;
        GC.SuppressFinalize(this);
    }

    ~GodotObject()
    {
        if (!_disposed && _ownsRef && _nativePtr != 0 && GodotBridge.IsInitialized && GodotBridge.IsInstanceValid(_nativePtr))
        {
            GodotBridge.Unreference(_nativePtr);
        }
    }

    public static bool IsInstanceValid(GodotObject? instance)
    {
        return instance != null && instance._nativePtr != 0 && instance._instanceId != 0 && GodotBridge.GetInstanceFromId(instance._instanceId) == instance._nativePtr;
    }

    public static GodotObject? WrapRaw(nint nativePtr, bool takeExistingRef)
    {
        if (nativePtr == 0) return null;

        // First check if a live C# script instance is attached to this native Godot Object!
        nint scriptHandle = GodotBridge.GetScriptInstanceHandle(nativePtr);
        if (scriptHandle != 0)
        {
            if (takeExistingRef)
            {
                // The script instance already holds the object; drop the extra Ref<T> returned by ptrcall.
                GodotBridge.Unreference(nativePtr);
            }
            if (GCHandle.FromIntPtr(scriptHandle).Target is GodotObject managedObj)
            {
                return managedObj;
            }
        }

        string className = GodotBridge.GetObjectClassName(nativePtr);
        GodotObject wrapped = GodotClassFactory.CreateWrapper(className, nativePtr, takeExistingRef);
        if (!takeExistingRef && wrapped is RefCounted)
        {
            GodotBridge.Reference(nativePtr);
            wrapped.AcquireRefOwnership();
        }
        return wrapped;
    }

    public static T? Wrap<T>(nint nativePtr, bool takeExistingRef = false) where T : GodotObject
    {
        return WrapRaw(nativePtr, takeExistingRef) as T;
    }

    public virtual void _Notification(int what) { }

    public Error Connect(StringName signal, Action handler, uint flags = 0)
    {
        return Connect(signal, Callable.From(handler), flags);
    }

    public Error Connect(StringName signal, Action<Variant[]> handler, uint flags = 0)
    {
        return Connect(signal, Callable.From(handler), flags);
    }

    public Task<Variant[]> ToSignal(GodotObject source, StringName signal)
    {
        if (source == null) throw new ArgumentNullException(nameof(source));
        if (!IsInstanceValid(source))
        {
            return Task.FromCanceled<Variant[]>(new CancellationToken(true));
        }

        TaskCompletionSource<Variant[]> tcs = new(TaskCreationOptions.RunContinuationsAsynchronously);
        nint sourcePtr = source.NativePtr;
        CancellationTokenRegistration selfReg = default;
        CancellationTokenRegistration srcReg = default;
        Action? validator = null;

        void Cleanup()
        {
            if (validator != null)
            {
                GodotSynchronizationContext.Instance.UnregisterFrameValidator(validator);
                validator = null;
            }
            selfReg.Dispose();
            srcReg.Dispose();
        }

        validator = () =>
        {
            if (tcs.Task.IsCompleted)
            {
                Cleanup();
                return;
            }
            if (!GodotBridge.IsInstanceValid(sourcePtr) || !IsNativeValid)
            {
                Cleanup();
                tcs.TrySetCanceled();
            }
        };

        GodotSynchronizationContext.Instance.RegisterFrameValidator(validator);
        selfReg = DestroyToken.Register(() =>
        {
            Cleanup();
            tcs.TrySetCanceled();
        });
        srcReg = source.DestroyToken.Register(() =>
        {
            Cleanup();
            tcs.TrySetCanceled();
        });

        // ConnectFlags.OneShot = 4
        Error err = source.Connect(signal, args =>
        {
            Cleanup();
            Variant[] captured = args ?? Array.Empty<Variant>();
            GodotSynchronizationContext.Instance.Post(_ => tcs.TrySetResult(captured), null);
        }, flags: 4u);

        if (err != Error.Ok)
        {
            Cleanup();
            tcs.TrySetException(new InvalidOperationException($"ToSignal failed to connect '{signal}' with Error.{err}."));
        }

        return tcs.Task;
    }
}

public partial class Node
{
    public virtual void _EnterTree() { }
    public virtual void _Ready() { }
    public virtual void _Process(double delta) { }
    public virtual void _PhysicsProcess(double delta) { }
    public virtual void _Input(InputEvent @event) { }
    public virtual void _UnhandledInput(InputEvent @event) { }
    public virtual void _ExitTree() { }

    public T GetNode<T>(NodePath path) where T : class
    {
        Node? found = GetNode(path);
        if (found is T typed) return typed;
        if (found == null)
        {
            throw new InvalidOperationException($"Node not found at path '{path}'.");
        }
        throw new InvalidCastException($"Node at path '{path}' is '{found.GetType().FullName}', cannot cast to '{typeof(T).FullName}'.");
    }

    public T? GetNodeOrNull<T>(NodePath path) where T : class
    {
        if (!HasNode(path)) return null;
        return GetNode(path) as T;
    }

    internal void AutoBindGodotNodes()
    {
        Type type = GetType();
        const BindingFlags flags = BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;
        foreach (FieldInfo field in type.GetFields(flags))
        {
            GodotNodeAttribute? attr = field.GetCustomAttribute<GodotNodeAttribute>();
            if (attr == null) continue;
            if (!HasNode(attr.Path)) continue;
            Node? child = GetNode(attr.Path);
            if (child != null && field.FieldType.IsInstanceOfType(child))
            {
                field.SetValue(this, child);
            }
        }
        foreach (PropertyInfo prop in type.GetProperties(flags))
        {
            if (!prop.CanWrite) continue;
            GodotNodeAttribute? attr = prop.GetCustomAttribute<GodotNodeAttribute>();
            if (attr == null) continue;
            if (!HasNode(attr.Path)) continue;
            Node? child = GetNode(attr.Path);
            if (child != null && prop.PropertyType.IsInstanceOfType(child))
            {
                prop.SetValue(this, child);
            }
        }
    }
}

public partial class PackedScene
{
    public T Instantiate<T>(GenEditState editState = GenEditState.Disabled) where T : Node
    {
        Node? node = Instantiate(editState);
        if (node is T typed) return typed;
        throw new InvalidCastException($"Instantiated PackedScene root is '{node?.GetType().FullName ?? "null"}', expected '{typeof(T).FullName}'.");
    }
}
