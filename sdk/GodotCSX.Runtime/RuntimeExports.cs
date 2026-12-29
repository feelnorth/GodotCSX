#nullable enable
using System;
using System.Collections.Generic;
using System.Diagnostics.CodeAnalysis;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;

namespace GodotCSX.Runtime;

public static class RuntimeExports
{
    private readonly struct ManagedScriptEntry
    {
        public readonly int ScriptId;
        public readonly Godot.NodeScript Instance;
        public readonly ulong LifetimeInstanceId;
        public readonly uint LifetimeGeneration;
        public readonly nint NativeOwner;

        public ManagedScriptEntry(int scriptId, Godot.NodeScript instance, ulong lifetimeInstanceId, uint lifetimeGeneration, nint nativeOwner)
        {
            ScriptId = scriptId;
            Instance = instance;
            LifetimeInstanceId = lifetimeInstanceId;
            LifetimeGeneration = lifetimeGeneration;
            NativeOwner = nativeOwner;
        }
    }

    private static readonly Dictionary<nint, ManagedScriptEntry> ScriptInstances = new();
    private static ulong _nextLifetimeInstanceId;
    private static uint _nextLifetimeGeneration;
    private static int _activeGcHandleCount;

    public static int ActiveScriptInstanceCount => ScriptInstances.Count;
    public static int ActiveGcHandleCount => _activeGcHandleCount;

    [DynamicDependency(DynamicallyAccessedMemberTypes.All, typeof(RuntimeExports))]
    public static int Main() => 0;

    public static unsafe void GetEntryPoints(nint tablePointer)
    {
        nint* entries = (nint*)tablePointer;
        entries[0] = (nint)(delegate* unmanaged[Cdecl]<nint, void>)&Initialize;
        entries[6] = (nint)(delegate* unmanaged[Cdecl]<int, nint, nint>)&CreateScriptInstance;
        entries[7] = (nint)(delegate* unmanaged[Cdecl]<nint, int, int, long, double, float*, byte*, int, byte>)&SetScriptProperty;
        entries[8] = (nint)(delegate* unmanaged[Cdecl]<nint, int, int*, long*, double*, float*, byte*, int, int>)&GetScriptProperty;
        entries[9] = (nint)(delegate* unmanaged[Cdecl]<nint, int, byte, void>)&NotifyScriptInstance;
        entries[10] = (nint)(delegate* unmanaged[Cdecl]<nint, void>)&FreeScriptInstance;
        entries[11] = (nint)(delegate* unmanaged[Cdecl]<nint, int, double, byte>)&CallScriptInstance;
        entries[14] = (nint)(delegate* unmanaged[Cdecl]<long, void>)&PumpMainLoop;
        entries[15] = (nint)(delegate* unmanaged[Cdecl]<long>)&GetAllocatedBytesForCurrentThread;
        entries[22] = (nint)(delegate* unmanaged[Cdecl]<int, int, double, double, void>)&OnPointerInput;
        entries[23] = (nint)(delegate* unmanaged[Cdecl]<int, void>)&OnAppLifecycle;
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static void Initialize(nint apiPointer)
    {
        try
        {
            Godot.MainLoopScheduler.EnsureUnobservedExceptionHook();
            Godot.GodotNative.Initialize(apiPointer);
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"GODOTCSX_RUNTIME_INIT=FAIL {error}");
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static void PumpMainLoop(long frameNumber)
    {
        try
        {
            Godot.MainLoopScheduler.Pump(frameNumber);
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"GODOTCSX_MAIN_LOOP_PUMP=FAIL {error}");
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static long GetAllocatedBytesForCurrentThread()
    {
        try
        {
            return GC.GetAllocatedBytesForCurrentThread();
        }
        catch
        {
            return -1;
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static nint CreateScriptInstance(int scriptId, nint owner)
    {
        try
        {
            Godot.NodeScript? instance = GodotCSX.Stage0.ScriptExports.Create(scriptId, owner);
            if (instance == null) return 0;
            nint handle = (nint)GCHandle.Alloc(instance);
            ulong id = ++_nextLifetimeInstanceId;
            uint gen = ++_nextLifetimeGeneration;
            instance.BindLifetime(handle, id, gen);
            ScriptInstances.Add(handle, new ManagedScriptEntry(scriptId, instance, id, gen, owner));
            _activeGcHandleCount++;
            return handle;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"GODOTCSX_SCRIPT_CREATE=FAIL {error}");
            return 0;
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static unsafe byte SetScriptProperty(nint data, int property, int valueKind, long intValue, double floatValue, float* vec4, byte* text, int length)
    {
        try
        {
            if (!ScriptInstances.TryGetValue(data, out var entry)) return 0;
            return GodotCSX.Stage0.ScriptExports.Set(entry.ScriptId, entry.Instance, property, valueKind, intValue, floatValue, vec4, text, length);
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"GODOTCSX_SCRIPT_SET=FAIL {error}");
            return 0;
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static unsafe int GetScriptProperty(nint data, int property, int* valueKind, long* intValue, double* floatValue, float* vec4, byte* text, int capacity)
    {
        try
        {
            if (!ScriptInstances.TryGetValue(data, out var entry)) return -1;
            return GodotCSX.Stage0.ScriptExports.Get(entry.ScriptId, entry.Instance, property, valueKind, intValue, floatValue, vec4, text, capacity);
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"GODOTCSX_SCRIPT_GET=FAIL {error}");
            return -1;
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static byte CallScriptInstance(nint data, int method, double argument)
    {
        try
        {
            if (!ScriptInstances.TryGetValue(data, out var entry)) return 0;
            switch (method)
            {
                case 0: entry.Instance._Init(); break;
                case 1: entry.Instance._Ready(); break;
                case 2: entry.Instance._Process(argument); break;
                case 3: entry.Instance._Notification((int)argument); break;
                default: return 0;
            }
            return 1;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"GODOTCSX_SCRIPT_CALL=FAIL {error}");
            return 0;
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static void NotifyScriptInstance(nint data, int notification, byte reversed)
    {
        try
        {
            if (ScriptInstances.TryGetValue(data, out var entry)) entry.Instance._Notification(notification);
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"GODOTCSX_SCRIPT_NOTIFICATION=FAIL {error}");
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static void FreeScriptInstance(nint data)
    {
        bool removedEntry = false;
        try
        {
            if (data == 0 || !ScriptInstances.Remove(data, out var removed)) return;
            removedEntry = true;
            Exception? destroyErr = removed.Instance.MarkDisposed();
            if (destroyErr != null)
            {
                Console.Error.WriteLine($"GODOTCSX_SCRIPT_DISPOSE=FAIL phase=destroy_cancel {destroyErr}");
            }
            try
            {
                removed.Instance.InvokeUserDisposingHook();
            }
            catch (Exception hookErr)
            {
                Console.Error.WriteLine($"GODOTCSX_SCRIPT_DISPOSE=FAIL phase=on_disposing {hookErr}");
            }
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"GODOTCSX_SCRIPT_FREE=FAIL {error}");
        }
        finally
        {
            if (removedEntry && data != 0)
            {
                try
                {
                    GCHandle.FromIntPtr(data).Free();
                    _activeGcHandleCount--;
                }
                catch (Exception freeError)
                {
                    Console.Error.WriteLine($"GODOTCSX_SCRIPT_FREE=FAIL {freeError}");
                }
            }
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static void OnPointerInput(int phase, int pointerId, double x, double y)
    {
        int prevDepth = Godot.PointerInputDispatcher.CurrentDispatchDepth;
        try
        {
            Godot.PointerInputDispatcher.Dispatch(phase, pointerId, x, y);
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"GODOTCSX_CSHARP_POINTER=FAIL {error}");
        }
        finally
        {
            Godot.PointerInputDispatcher.EndDispatchIfNeeded(prevDepth);
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static void OnAppLifecycle(int paused)
    {
        int prevDepth = Godot.AppLifecycleDispatcher.CurrentDispatchDepth;
        try
        {
            Godot.AppLifecycleDispatcher.Dispatch(paused != 0);
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"GODOTCSX_CSHARP_LIFECYCLE=FAIL {error}");
        }
        finally
        {
            Godot.AppLifecycleDispatcher.EndDispatchIfNeeded(prevDepth);
        }
    }
}
