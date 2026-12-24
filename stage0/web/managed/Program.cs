using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Diagnostics.CodeAnalysis;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;


public static class Program
{
    [System.Diagnostics.CodeAnalysis.DynamicDependency(
        System.Diagnostics.CodeAnalysis.DynamicallyAccessedMemberTypes.All,
        typeof(Stage0Exports))]
    public static void Main()
    {
    }
}

// Stage 0 uses the generated Godot API wrappers while keeping its probe class separate.
namespace Godot
{
    public class Stage0Node2D
    {
        private readonly Node2D _node;

        protected Node NativeNode => _node;

        protected Stage0Node2D(nint instance)
        {
            _node = new Node2D(new NodeHandle(instance));
        }

        public virtual void _Ready()
        {
        }

        public virtual void _Process(double delta)
        {
        }

        public int GetChildCount() => _node.GetChildCount();
        public string GetName() => _node.GetName();
        public bool IsInsideTree() => _node.IsInsideTree();
        public Vector2 Position
        {
            get => _node.GetPosition();
            set => _node.SetPosition(value);
        }
    }
}

namespace GodotCSX.Stage0
{
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    internal delegate int HostAudioCommandDelegate(int action, int sourceCode, int triggerSeq);

    internal sealed class Player : Godot.Stage0Node2D
    {
        private static bool _reportedReady;
        private static bool _reportedProcess;
        private int _signalReceiveCount;

        [Godot.Export] public float Speed = 100f;
        [Godot.Export] public string TagName = "player";
        [Godot.Export] public float Acceleration { get; set; } = 4f;

        public Player(nint instance) : base(instance)
        {
        }

        public override void _Ready()
        {
            Position = new Godot.Vector2 { X = 16, Y = 24 };
            Godot.Vector2 actual = Position;
            int childCount = GetChildCount();
            string nodeName = GetName();
            bool insideTree = IsInsideTree();
            if (actual.X != 16 || actual.Y != 24 || childCount != 0 || string.IsNullOrEmpty(nodeName) || !insideTree)
            {
                throw new InvalidOperationException("The Node2D binding check failed.");
            }

            if (!_reportedReady)
            {
                VerifySignal();
                VerifyExports();
                VerifyPackedScene();
                _reportedReady = true;
                Console.WriteLine($"GODOTCSX_CHECK_NODE2D=PASS child_count={childCount}");
                Console.WriteLine($"GODOTCSX_CHECK_GET_NAME=PASS name={nodeName}");
                Console.WriteLine("GODOTCSX_CHECK_IS_INSIDE_TREE=PASS");
            }
        }

        private void VerifySignal()
        {
            NativeNode.AddUserSignal("custom_event");
            if (NativeNode.SignalEmit("custom_event") != Godot.Error.OK)
                throw new InvalidOperationException("Emitting the user signal failed.");

            using Godot.Callable callback = Godot.Callable.Create(OnSignalReceived);
            if (NativeNode.SignalConnect("custom_event", callback) != Godot.Error.OK)
                throw new InvalidOperationException("Connecting the C# callable failed.");
            try
            {
                if (!NativeNode.IsConnected("custom_event", callback))
                    throw new InvalidOperationException("The C# callable connection was not registered.");
                if (NativeNode.SignalEmit("custom_event") != Godot.Error.OK || _signalReceiveCount != 1)
                    throw new InvalidOperationException("The user signal did not reach its C# callback exactly once.");
            }
            finally
            {
                NativeNode.Disconnect("custom_event", callback);
            }
            if (NativeNode.IsConnected("custom_event", callback) ||
                NativeNode.SignalEmit("custom_event") != Godot.Error.OK || _signalReceiveCount != 1)
                throw new InvalidOperationException("The C# callable was still connected after disconnect.");

            Console.WriteLine("GODOTCSX_CHECK_SIGNAL_EMIT=PASS callbacks=1");
            Console.WriteLine("GODOTCSX_CHECK_SIGNAL_CONNECT=PASS connected=true disconnected=true");
            Console.WriteLine($"GODOTCSX_CHECK_{(Godot.GodotNative.IsAot ? "AOT" : "INTERPRETER")}_SIGNAL=PASS");
        }

        private void OnSignalReceived() => _signalReceiveCount++;

        [DynamicDependency(DynamicallyAccessedMemberTypes.PublicFields | DynamicallyAccessedMemberTypes.PublicProperties, typeof(Player))]
        private void VerifyExports()
        {
            FieldInfo speed = typeof(Player).GetField(nameof(Speed))!;
            FieldInfo tagName = typeof(Player).GetField(nameof(TagName))!;
            PropertyInfo acceleration = typeof(Player).GetProperty(nameof(Acceleration))!;
            if (!speed.IsDefined(typeof(Godot.ExportAttribute), false) ||
                !tagName.IsDefined(typeof(Godot.ExportAttribute), false) ||
                speed.GetValue(this) is not float speedValue || speedValue != 100f ||
                tagName.GetValue(this) is not string tagValue || tagValue != "player")
                throw new InvalidOperationException("Export field metadata or initialized values were not preserved.");
            if (!acceleration.IsDefined(typeof(Godot.ExportAttribute), false) ||
                acceleration.GetValue(this) is not float accelerationValue || accelerationValue != 4f)
                throw new InvalidOperationException("Export property metadata or initialized value was not preserved.");

            Console.WriteLine("GODOTCSX_CHECK_EXPORT_FIELD=PASS speed=100 tag=player");
            Console.WriteLine("GODOTCSX_CHECK_EXPORT_PROPERTY=PASS acceleration=4");
            Console.WriteLine($"GODOTCSX_CHECK_{(Godot.GodotNative.IsAot ? "AOT" : "INTERPRETER")}_EXPORT=PASS");
        }

        private void VerifyPackedScene()
        {
            using Godot.PackedScene? scene = Godot.PackedScene.Load("res://scenes/probe.tscn");
            if (scene == null)
            {
                Console.WriteLine("GODOTCSX_CHECK_SCENE_INSTANTIATE=SKIP path=res://scenes/probe.tscn");
                return;
            }
            int previousCount = GetChildCount();
            Godot.Node child = scene.Instantiate();
            NativeNode.AddChild(child);
            try
            {
                if (GetChildCount() != previousCount + 1 || child.GetName() != "ProbeScene" ||
                    child.GetChildCount() != 1 || !child.IsInsideTree())
                    throw new InvalidOperationException("The packed scene instance did not enter the expected tree.");
                Console.WriteLine("GODOTCSX_CHECK_SCENE_INSTANTIATE=PASS child=ProbeScene child_count=1");
                if (Godot.GodotNative.IsAot) Console.WriteLine("GODOTCSX_CHECK_AOT_SCENE=PASS");
            }
            finally
            {
                NativeNode.RemoveChild(child);
                child.QueueFree();
            }
        }

        public override void _Process(double delta)
        {
            Godot.Vector2 position = Position;
            position.X += (float)(32 * delta);
            Position = position;
            if (!_reportedProcess && position.X > 16)
            {
                _reportedProcess = true;
                if (!Stage0Exports.BenchmarkEnabled)
                    Console.WriteLine("GODOTCSX_CHECK_NODE2D_PROCESS=PASS");
                else
                    Console.WriteLine("GODOTCSX_NODE_PROCESS=PASS");
            }
        }

        public void OnTimerTimeout()
        {
            Console.WriteLine("GODOTCSX_CHECK_TIMER_SIGNAL=PASS");
        }
    }
}

public static class Stage0Exports
{
    private static readonly Dictionary<nint, GodotCSX.Stage0.Player> Players = new();
    private static GodotCSX.Stage0.Player? _timerPlayer;
    private static ulong _benchmarkChecksum;
    private static long _interpreterChecksum;
    public static bool BenchmarkEnabled { get; private set; }
    public static bool ScriptBenchmarkEnabled { get; private set; }
    public static int ActiveScriptInstanceCount => ScriptInstances.Count;
    internal static GodotCSX.Stage0.MyCSharpNode? ActivePlayerScript { get; set; }
    internal static GodotCSX.Stage0.HudPanelNode? ActiveHudScript { get; set; }
    private readonly struct ManagedScriptEntry
    {
        public readonly int ScriptId;
        public readonly Godot.NodeScript Instance;

        public ManagedScriptEntry(int scriptId, Godot.NodeScript instance)
        {
            ScriptId = scriptId;
            Instance = instance;
        }
    }

    private static readonly Dictionary<nint, ManagedScriptEntry> ScriptInstances = new();
    private static GodotCSX.Stage0.HostAudioCommandDelegate? _hostAudioCommand;

    public static unsafe void GetEntryPoints(nint tablePointer)
    {
        nint* entries = (nint*)tablePointer;
        if (entries[13] != 0)
        {
            _hostAudioCommand = Marshal.GetDelegateForFunctionPointer<GodotCSX.Stage0.HostAudioCommandDelegate>(entries[13]);
        }
        entries[0] = (nint)(delegate* unmanaged[Cdecl]<nint, void>)&Initialize;
        entries[1] = (nint)(delegate* unmanaged[Cdecl]<nint, void>)&CreatePlayer;
        entries[2] = (nint)(delegate* unmanaged[Cdecl]<nint, double, void>)&ProcessPlayer;
        entries[3] = (nint)(delegate* unmanaged[Cdecl]<void>)&OnTimerTimeout;
        entries[4] = (nint)(delegate* unmanaged[Cdecl]<nint, int, void>)&RunHotReload;
        entries[5] = (nint)(delegate* unmanaged[Cdecl]<void>)&RunEhBenchmark;
        entries[6] = (nint)(delegate* unmanaged[Cdecl]<int, nint, nint>)&CreateScriptInstance;
        entries[7] = (nint)(delegate* unmanaged[Cdecl]<nint, int, int, long, double, byte*, int, byte>)&SetScriptProperty;
        entries[8] = (nint)(delegate* unmanaged[Cdecl]<nint, int, int*, long*, double*, byte*, int, int>)&GetScriptProperty;
        entries[9] = (nint)(delegate* unmanaged[Cdecl]<nint, int, byte, void>)&NotifyScriptInstance;
        entries[10] = (nint)(delegate* unmanaged[Cdecl]<nint, void>)&FreeScriptInstance;
        entries[11] = (nint)(delegate* unmanaged[Cdecl]<nint, int, double, byte>)&CallScriptInstance;
        entries[12] = (nint)(delegate* unmanaged[Cdecl]<int, int, int, double, double, double, double, void>)&OnScreenTouch;
    }

    internal static int InvokeHostAudio(int action, int sourceCode, int triggerSeq)
    {
        GodotCSX.Stage0.HostAudioCommandDelegate? command = _hostAudioCommand;
        if (command == null) return -1;
        return command(action, sourceCode, triggerSeq);
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static void Initialize(nint apiPointer)
    {
        try
        {
            BenchmarkEnabled = Environment.GetEnvironmentVariable("GODOTCSX_STAGE0_BENCHMARK") == "1";
            ScriptBenchmarkEnabled = Environment.GetEnvironmentVariable("GODOTCSX_STAGE1_SCRIPT_BENCHMARK") == "1";
            Godot.GodotNative.Initialize(apiPointer);
            Console.WriteLine("GODOTCSX_CHECK_MANAGED_CALL=PASS");
            try
            {
                throw new InvalidOperationException("stage0");
            }
            catch (InvalidOperationException error) when (error.Message == "stage0")
            {
                Console.WriteLine("GODOTCSX_CHECK_EXCEPTION=PASS");
            }

            if (!ScriptBenchmarkEnabled)
            {
                _ = VerifyDelayAsync();
            }
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"GODOTCSX_INITIALIZE=FAIL {error}");
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static void CreatePlayer(nint playerHandle)
    {
        try
        {
            GodotCSX.Stage0.Player player = new(playerHandle);
            player._Ready();
            Players.Add(playerHandle, player);
            _timerPlayer ??= player;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"GODOTCSX_NODE2D_READY=FAIL {error}");
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static void ProcessPlayer(nint playerHandle, double delta)
    {
        try
        {
            if (Players.TryGetValue(playerHandle, out GodotCSX.Stage0.Player? player))
            {
                player._Process(delta);
            }
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"GODOTCSX_NODE2D_PROCESS=FAIL {error}");
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static void OnTimerTimeout()
    {
        try
        {
            _timerPlayer?.OnTimerTimeout();
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"GODOTCSX_TIMER=FAIL {error}");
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
            ScriptInstances.Add(handle, new ManagedScriptEntry(scriptId, instance));
            return handle;
        }
        catch (Exception error) { Console.Error.WriteLine($"GODOTCSX_SCRIPT_CREATE=FAIL {error}"); return 0; }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static unsafe byte SetScriptProperty(nint data, int property, int valueKind, long intValue, double floatValue, byte* text, int length)
    {
        try
        {
            if (!ScriptInstances.TryGetValue(data, out var entry)) return 0;
            return GodotCSX.Stage0.ScriptExports.Set(entry.ScriptId, entry.Instance, property, valueKind, intValue, floatValue, text, length);
        }
        catch (Exception error) { Console.Error.WriteLine($"GODOTCSX_SCRIPT_SET=FAIL {error}"); return 0; }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static unsafe int GetScriptProperty(nint data, int property, int* valueKind, long* intValue, double* floatValue, byte* text, int capacity)
    {
        try
        {
            if (!ScriptInstances.TryGetValue(data, out var entry)) return -1;
            return GodotCSX.Stage0.ScriptExports.Get(entry.ScriptId, entry.Instance, property, valueKind, intValue, floatValue, text, capacity);
        }
        catch (Exception error) { Console.Error.WriteLine($"GODOTCSX_SCRIPT_GET=FAIL {error}"); return -1; }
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
        catch (Exception error) { Console.Error.WriteLine($"GODOTCSX_SCRIPT_CALL=FAIL {error}"); return 0; }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static void NotifyScriptInstance(nint data, int notification, byte reversed)
    {
        try { if (ScriptInstances.TryGetValue(data, out var entry)) entry.Instance._Notification(notification); }
        catch (Exception error) { Console.Error.WriteLine($"GODOTCSX_SCRIPT_NOTIFICATION=FAIL {error}"); }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static void FreeScriptInstance(nint data)
    {
        try
        {
            if (data == 0 || !ScriptInstances.Remove(data, out var removed))
                throw new InvalidOperationException("Missing or already released script instance.");
            if (ReferenceEquals(removed.Instance, ActivePlayerScript)) ActivePlayerScript = null;
            if (ReferenceEquals(removed.Instance, ActiveHudScript)) ActiveHudScript = null;
            ((GCHandle)data).Free();
            if (!ScriptBenchmarkEnabled)
                Console.WriteLine("GODOTCSX_CHECK_SCRIPT_FREE=PASS");
        }
        catch (Exception error) { Console.Error.WriteLine($"GODOTCSX_CHECK_SCRIPT_FREE=FAIL {error}"); }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static void OnScreenTouch(int phase, int index, int cancelReason, double x, double y, double relX, double relY)
    {
        try
        {
            ActivePlayerScript?.OnTouchInput(phase, index, cancelReason, x, y, relX, relY);
            ActiveHudScript?.OnTouchInput(phase, index, cancelReason, x, y);
            ActivePlayerScript?.DispatchPendingAudioCommand();
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"GODOTCSX_CSHARP_TOUCH=FAIL {error}");
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static void RunHotReload(nint bytes, int size)
    {
#if !STAGE0_AOT_STRIP
        try
        {
            GodotCSX.Stage0.HotReload.HotReloadEntry.Run(bytes, size);
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"GODOTCSX_HOT_RELOAD=FAIL {error}");
        }
#endif
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static void RunEhBenchmark()
    {
        _ = RunEhBenchmarkAsync();
    }

    private static async Task RunEhBenchmarkAsync()
    {
        await Task.Delay(25);
        try
        {
            throw new InvalidOperationException("stage0-eh");
        }
        catch (InvalidOperationException error) when (error.Message == "stage0-eh")
        {
            Console.WriteLine("GODOTCSX_EH_BENCHMARK_CATCH=PASS");
        }

        for (int round = 0; round < 6; round++)
        {
            long started = Stopwatch.GetTimestamp();
            ulong baselineChecksum = 0;
            for (int index = 0; index < 1_000_000; index++)
            {
                baselineChecksum += ExceptionBenchmarkStep(index);
                _benchmarkChecksum ^= baselineChecksum;
                _benchmarkChecksum ^= (uint)index;
            }
            long baselineTicks = Stopwatch.GetTimestamp() - started;

            ulong finallyChecksum = 0;
            started = Stopwatch.GetTimestamp();
            for (int index = 0; index < 1_000_000; index++)
            {
                try
                {
                    finallyChecksum += ExceptionBenchmarkStep(index);
                    _benchmarkChecksum ^= finallyChecksum;
                }
                finally
                {
                    _benchmarkChecksum ^= (uint)index;
                }
            }
            long finallyTicks = Stopwatch.GetTimestamp() - started;
            Console.WriteLine(
                $"GODOTCSX_EH_BENCHMARK round={round} baselineTicks={baselineTicks} finallyTicks={finallyTicks} frequency={Stopwatch.Frequency} checksum={_benchmarkChecksum}");
        }
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static ulong ExceptionBenchmarkStep(int index)
    {
        return (uint)(index + 1);
    }

    private static async Task VerifyDelayAsync()
    {
        await Task.Delay(25);
        long checksum = 0;
        for (int index = 0; index < 1_000_000; index++)
        {
            checksum += index;
        }
        Interlocked.Exchange(ref _interpreterChecksum, checksum);
        Console.WriteLine("GODOTCSX_CHECK_TASK_DELAY=PASS");
        Console.WriteLine($"GODOTCSX_CHECK_INTERPRETER_LOOP=PASS checksum={checksum}");
    }
}
