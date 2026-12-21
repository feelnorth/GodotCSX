using System;
using System.Collections.Generic;
using System.Diagnostics;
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
    internal sealed class Player : Godot.Stage0Node2D
    {
        private static bool _reportedReady;
        private static bool _reportedProcess;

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
                _reportedReady = true;
                Console.WriteLine($"GODOTCSX_CHECK_NODE2D=PASS child_count={childCount}");
                Console.WriteLine($"GODOTCSX_CHECK_GET_NAME=PASS name={nodeName}");
                Console.WriteLine("GODOTCSX_CHECK_IS_INSIDE_TREE=PASS");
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

    public static unsafe void GetEntryPoints(nint tablePointer)
    {
        nint* entries = (nint*)tablePointer;
        entries[0] = (nint)(delegate* unmanaged[Cdecl]<nint, void>)&Initialize;
        entries[1] = (nint)(delegate* unmanaged[Cdecl]<nint, void>)&CreatePlayer;
        entries[2] = (nint)(delegate* unmanaged[Cdecl]<nint, double, void>)&ProcessPlayer;
        entries[3] = (nint)(delegate* unmanaged[Cdecl]<void>)&OnTimerTimeout;
        entries[4] = (nint)(delegate* unmanaged[Cdecl]<nint, int, void>)&RunHotReload;
        entries[5] = (nint)(delegate* unmanaged[Cdecl]<void>)&RunEhBenchmark;
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static void Initialize(nint apiPointer)
    {
        try
        {
            BenchmarkEnabled = Environment.GetEnvironmentVariable("GODOTCSX_STAGE0_BENCHMARK") == "1";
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

            _ = VerifyDelayAsync();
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
    public static void RunHotReload(nint bytes, int size)
    {
        try
        {
            GodotCSX.Stage0.HotReload.HotReloadEntry.Run(bytes, size);
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"GODOTCSX_HOT_RELOAD=FAIL {error}");
        }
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
