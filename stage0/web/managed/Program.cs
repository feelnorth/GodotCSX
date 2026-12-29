using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Diagnostics.CodeAnalysis;
using System.Globalization;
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

    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    internal delegate int HostStage15VerifyDelegate(int eventCode, nint targetOwner, float expectedX, float expectedY);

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

    internal static class Stage15Harness
    {
        private static volatile object? _calibrationSink;
        private static long _nullProbeSink;
        private static bool _suiteStarted;

        private static string F(double v) => v.ToString("0.###", CultureInfo.InvariantCulture);
        private static string F6(double v) => v.ToString("0.######", CultureInfo.InvariantCulture);
        private static string B(bool v) => v ? "true" : "false";
        private static string Esc(string? s) =>
            (s ?? string.Empty).Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "\\r").Replace("\n", "\\n");

        internal static void EmitAllocationCalibration(long startupAllocBytes)
        {
            long threadId = Environment.CurrentManagedThreadId;

            // Positive control 1: observable 65536-byte managed array allocation.
            long pos1ThreadBefore = GC.GetAllocatedBytesForCurrentThread();
            long pos1TotalBefore = GC.GetTotalAllocatedBytes(precise: true);
            byte[] buf64k = new byte[65536];
            buf64k[0] = 0x5A;
            buf64k[65535] = 0xA5;
            _calibrationSink = buf64k;
            int len1 = buf64k.Length;
            long pos1ThreadAfter = GC.GetAllocatedBytesForCurrentThread();
            long pos1TotalAfter = GC.GetTotalAllocatedBytes(precise: true);
            long pos1ThreadDelta = pos1ThreadAfter - pos1ThreadBefore;
            long pos1TotalDelta = pos1TotalAfter - pos1TotalBefore;

            // Positive control 2: 4096-byte array + 16 reference objects.
            long pos2ThreadBefore = GC.GetAllocatedBytesForCurrentThread();
            long pos2TotalBefore = GC.GetTotalAllocatedBytes(precise: true);
            byte[] buf4k = new byte[4096];
            object[] objs = new object[16];
            for (int i = 0; i < objs.Length; i++) objs[i] = new object();
            buf4k[0] = (byte)objs.Length;
            _calibrationSink = objs;
            _calibrationSink = buf4k;
            int len2 = buf4k.Length + objs.Length;
            long pos2ThreadAfter = GC.GetAllocatedBytesForCurrentThread();
            long pos2TotalAfter = GC.GetTotalAllocatedBytes(precise: true);
            long pos2ThreadDelta = pos2ThreadAfter - pos2ThreadBefore;
            long pos2TotalDelta = pos2TotalAfter - pos2TotalBefore;
            _calibrationSink = null;

            // Null probe control: pure arithmetic + API call must allocate 0 bytes.
            long nullThreadBefore = GC.GetAllocatedBytesForCurrentThread();
            long nullTotalBefore = GC.GetTotalAllocatedBytes(precise: true);
            long acc = len1 + len2;
            for (int i = 0; i < 1000; i++)
            {
                acc += (i * 31L) ^ 7L;
            }
            Volatile.Write(ref _nullProbeSink, acc);
            long nullThreadAfter = GC.GetAllocatedBytesForCurrentThread();
            long nullTotalAfter = GC.GetTotalAllocatedBytes(precise: true);
            long nullThreadDelta = nullThreadAfter - nullThreadBefore;
            long nullTotalDelta = nullTotalAfter - nullTotalBefore;

            bool threadApiValid = pos1ThreadDelta >= 65536 && pos2ThreadDelta >= 4096 && nullThreadDelta == 0 && pos1ThreadDelta > pos2ThreadDelta;
            bool totalApiValid = pos1TotalDelta >= 65536 && pos2TotalDelta >= 4096 && nullTotalDelta == 0 && pos1TotalDelta > pos2TotalDelta;
            // Use ONE consistent, verified counter across calibration and every measurement path (no silent fallback mismatch).
            string selectedApi = threadApiValid ? "GC.GetAllocatedBytesForCurrentThread" : "UNSUPPORTED";

            Console.WriteLine(
                "GODOTCSX_ALLOCATION_CALIBRATION={" +
                $"\"api\":\"{selectedApi}\"," +
                $"\"managedThreadId\":{threadId}," +
                "\"singleThreadedWasm\":true," +
                $"\"threadApiSupported\":{B(threadApiValid)}," +
                $"\"totalApiSupported\":{B(totalApiValid)}," +
                $"\"calibrated\":{B(threadApiValid)}," +
                $"\"startupAllocatedBytes\":{startupAllocBytes}," +
                $"\"startupAllocatedMB\":{F6(startupAllocBytes / 1048576.0)}," +
                $"\"positiveControl64kExpectedMinBytes\":65536," +
                $"\"positiveControl64kThreadBytes\":{pos1ThreadDelta}," +
                $"\"positiveControl64kThreadMB\":{F6(pos1ThreadDelta / 1048576.0)}," +
                $"\"positiveControl64kTotalBytes\":{pos1TotalDelta}," +
                $"\"positiveControl4kExpectedMinBytes\":4096," +
                $"\"positiveControl4kThreadBytes\":{pos2ThreadDelta}," +
                $"\"positiveControl4kThreadMB\":{F6(pos2ThreadDelta / 1048576.0)}," +
                $"\"positiveControl4kTotalBytes\":{pos2TotalDelta}," +
                $"\"nullProbeThreadBytes\":{nullThreadDelta}," +
                $"\"nullProbeTotalBytes\":{nullTotalDelta}," +
                "\"scope\":\"Single-threaded browser-wasm managed GC heap allocations on CurrentManagedThreadId via GC.GetAllocatedBytesForCurrentThread() between benchmark sentinels, excluding log formatting and JSON serialization; excludes native C++/Emscripten allocations.\"" +
                "}");
        }

        internal static void StartNormalSuite(MyCSharpNode player)
        {
            if (_suiteStarted) return;
            _suiteStarted = true;
            Godot.MainLoopScheduler.EnsureUnobservedExceptionHook();
            Godot.MainLoopScheduler.TrackTask(RunNormalSuiteAsync(player), err =>
            {
                Console.Error.WriteLine($"GODOTCSX_STAGE1_015_SUITE=FAIL {err}");
            });
        }

        private static CollectibleNode SpawnProbeNode(MyCSharpNode parent, string nodeName)
        {
            Stage0Exports.NextCollectibleProbeRole = 1;
            Stage0Exports.LastCreatedProbeCollectible = null;
            try
            {
                parent.SpawnManagedCollectible(nodeName);
                CollectibleNode? spawned = Stage0Exports.LastCreatedProbeCollectible;
                if (spawned == null)
                    throw new InvalidOperationException($"Failed to capture spawned CollectibleNode for {nodeName}.");
                return spawned;
            }
            finally
            {
                Stage0Exports.NextCollectibleProbeRole = 0;
                Stage0Exports.LastCreatedProbeCollectible = null;
            }
        }

        private static async Task<long> WaitUntilDisposedAsync(CollectibleNode node, int maxFrames = 30)
        {
            for (int i = 0; i < maxFrames; i++)
            {
                if (node.IsDisposed) return Godot.MainLoopScheduler.CurrentFrame;
                await Godot.MainLoopScheduler.WaitFramesAsync(1);
            }
            throw new InvalidOperationException($"Timed out waiting for FreeScriptInstance on {node.LifetimeInstanceId}.");
        }

        [MethodImpl(MethodImplOptions.NoInlining)]
        private static void ThrowDestroyCallbackException()
        {
            throw new InvalidOperationException("stage15-r3-destroy-cb-throw");
        }

        private static async Task RunNormalSuiteAsync(MyCSharpNode player)
        {
            // Snapshot baseline counts before running Stage 1-015 async/lifetime/exception scenarios.
            int baseActiveInstances = Stage0Exports.ActiveScriptInstanceCount;
            int baseActiveGcHandles = Stage0Exports.ActiveGcHandleCount;
            int basePendingWaiters = Godot.MainLoopScheduler.PendingFrameWaiters;
            int basePendingGates = Godot.MainLoopScheduler.PendingGateWaiters;
            int baseCtsRegs = Godot.MainLoopScheduler.ActiveCtsRegistrations;
            int baseUnobserved = Godot.MainLoopScheduler.UnobservedTaskExceptionCount;
            Godot.MainLoopScheduler.ResetPeakCounters();

            // ------------------------------------------------------------------
            // Scenario A: Normal cross-frame async Task on real mounted MyCSharpNode
            // ------------------------------------------------------------------
            long asyncAllocBefore = GC.GetAllocatedBytesForCurrentThread();
            int playerFrameBefore = player.NodeFrameCount;
            const float expectedDeltaY = 37.5f;
            Task<Godot.Vector2> normalTask = player.RunCrossFramePositionShiftAsync(expectedDeltaY, waitFrames: 2);
            bool normalCompletedSync = normalTask.IsCompleted;
            if (normalCompletedSync)
                throw new InvalidOperationException("Cross-frame async task completed synchronously.");
            Godot.Vector2 mutatedPos = await normalTask;
            int playerFrameAfter = player.NodeFrameCount;
            int framesAdvancedDuringWait = playerFrameAfter - playerFrameBefore;
            float expectedY = player.AsyncPreWritePos.Y + expectedDeltaY;

            // Independent verification 1: sibling/child C# node (HudPanelNode) reads parent's Godot Node2D position.
            float peerObservedY = float.NaN;
            bool peerVerified = Stage0Exports.ActiveHudScript != null &&
                Stage0Exports.ActiveHudScript.VerifyParentPositionY(expectedY, out peerObservedY);
            // Independent verification 2: C++ MonoWasmHost directly reads CSharpScriptPlayer's native Node2D::get_position().
            bool hostVerifiedNormal = Stage0Exports.NotifyHostStage15Verify(1, player.NativeOwnerAddress, mutatedPos.X, expectedY) == 1;
            if (!peerVerified || !hostVerifiedNormal || player.AsyncResumeCount != 1 ||
                player.AsyncResumeFrame <= player.AsyncStartFrame || framesAdvancedDuringWait < 1 ||
                player.AsyncResumeContext != "godot_main_loop_pump")
            {
                throw new InvalidOperationException(
                    $"Normal cross-frame async verification failed: peer={peerVerified} (y={peerObservedY}), host={hostVerifiedNormal}, resumes={player.AsyncResumeCount}, frames={player.AsyncStartFrame}->{player.AsyncResumeFrame}, nodeFrames={framesAdvancedDuringWait}, ctx={player.AsyncResumeContext}");
            }
            Console.WriteLine(
                $"GODOTCSX_NODE_ASYNC_PEER_VERIFY=PASS verifier=HudPanelNode target=CSharpScriptPlayer expected_y={F(expectedY)} observed_y={F(peerObservedY)}");

            // ------------------------------------------------------------------
            // Scenario B: Active cancellation while genuinely suspended
            // ------------------------------------------------------------------
            CollectibleNode cancelNode = SpawnProbeNode(player, "Stage15CancelProbe");
            cancelNode.WritePosition(new Godot.Vector2 { X = 11f, Y = 22f });
            using CancellationTokenSource activeCts = new();
            int cancelCaught = 0;
            int cancelFaultCaught = 0;
            int cancelFinally = 0;
            int cancelMutatedAfter = 0;
            long cancelStartFrame = Godot.MainLoopScheduler.CurrentFrame;
            long cancelEndFrame = -1;
            string cancelResumeContext = string.Empty;
            int cancelPendingWaitersObserved = 0;
            int cancelCtsRegsObserved = 0;

            async Task RunCancelableAsync()
            {
                try
                {
                    await Godot.MainLoopScheduler.WaitFramesAsync(20, activeCts.Token);
                    cancelMutatedAfter++;
                    cancelNode.WritePosition(new Godot.Vector2 { X = 999f, Y = 999f });
                }
                catch (OperationCanceledException)
                {
                    cancelCaught++;
                    cancelEndFrame = Godot.MainLoopScheduler.CurrentFrame;
                    cancelResumeContext = Godot.MainLoopScheduler.CurrentDispatchContext;
                }
                catch (Exception)
                {
                    cancelFaultCaught++;
                }
                finally
                {
                    cancelFinally++;
                }
            }

            Task cancelTask = RunCancelableAsync();
            bool cancelCompletedSync = cancelTask.IsCompleted;
            cancelPendingWaitersObserved = Godot.MainLoopScheduler.PendingFrameWaiters;
            cancelCtsRegsObserved = Godot.MainLoopScheduler.ActiveCtsRegistrations;
            await Godot.MainLoopScheduler.WaitFramesAsync(1);
            bool cancelStillSuspendedAfter1Frame = !cancelTask.IsCompleted;
            activeCts.Cancel();
            await cancelTask;
            Godot.Vector2 cancelPosAfter = cancelNode.ReadPosition();
            cancelNode.RequestQueueFree();
            await WaitUntilDisposedAsync(cancelNode);

            if (cancelCompletedSync || !cancelStillSuspendedAfter1Frame || cancelCaught != 1 ||
                cancelFaultCaught != 0 || cancelFinally != 1 || cancelMutatedAfter != 0 ||
                MathF.Abs(cancelPosAfter.X - 11f) > 0.01f || MathF.Abs(cancelPosAfter.Y - 22f) > 0.01f ||
                cancelResumeContext != "godot_main_loop_pump")
            {
                throw new InvalidOperationException("Active cancellation scenario failed verification.");
            }

            // ------------------------------------------------------------------
            // Scenario C: QueueFree + actual FreeScriptInstance while suspended
            // ------------------------------------------------------------------
            CollectibleNode destroyNode = SpawnProbeNode(player, "Stage15DestroyProbe");
            destroyNode.WritePosition(new Godot.Vector2 { X = 40f, Y = 80f });
            Godot.NodeLifetimeToken destroyToken = destroyNode.CaptureLifetime();
            int freesBeforeDestroy = Stage0Exports.TotalScriptFreeCount;
            Godot.MainLoopGate destroyGate = Godot.MainLoopScheduler.CreateGate();
            int destroyCaughtCancel = 0;
            int destroyCaughtFault = 0;
            int destroyFinally = 0;
            int destroyMutatedAfterFree = 0;
            long destroyStartFrame = Godot.MainLoopScheduler.CurrentFrame;
            long destroyResumeFrame = -1;
            string destroyResumeContext = string.Empty;

            async Task RunDestroyWatchedAsync()
            {
                try
                {
                    await destroyGate.WaitAsync(destroyNode.DestroyCancellationToken);
                    if (destroyNode.IsAliveFor(destroyToken) && Stage0Exports.IsLifetimeLive(destroyToken))
                    {
                        destroyNode.WritePosition(new Godot.Vector2 { X = 888f, Y = 888f });
                        destroyMutatedAfterFree++;
                    }
                }
                catch (OperationCanceledException)
                {
                    destroyCaughtCancel++;
                    destroyResumeFrame = Godot.MainLoopScheduler.CurrentFrame;
                    destroyResumeContext = Godot.MainLoopScheduler.CurrentDispatchContext;
                }
                catch (Exception)
                {
                    destroyCaughtFault++;
                }
                finally
                {
                    destroyFinally++;
                }
            }

            Task destroyTask = RunDestroyWatchedAsync();
            bool destroyCompletedSync = destroyTask.IsCompleted;
            await Godot.MainLoopScheduler.WaitFramesAsync(1);
            bool destroySuspendedBeforeFree = !destroyTask.IsCompleted;
            long destroyQueueFreeFrame = Godot.MainLoopScheduler.CurrentFrame;
            destroyNode.RequestQueueFree();
            long destroyFreedFrame = await WaitUntilDisposedAsync(destroyNode);
            await destroyTask;
            int freesAfterDestroy = Stage0Exports.TotalScriptFreeCount;

            bool disposedNativeAccessRejected = false;
            try
            {
                _ = destroyNode.ReadPosition();
            }
            catch (ObjectDisposedException)
            {
                disposedNativeAccessRejected = true;
            }

            if (destroyCompletedSync || !destroySuspendedBeforeFree || !destroyNode.IsDisposed ||
                destroyNode.NativeOwnerAddress != 0 || freesAfterDestroy <= freesBeforeDestroy ||
                destroyCaughtCancel != 1 || destroyCaughtFault != 0 || destroyFinally != 1 ||
                destroyMutatedAfterFree != 0 || !disposedNativeAccessRejected ||
                destroyResumeContext != "godot_main_loop_pump")
            {
                throw new InvalidOperationException("QueueFree-while-suspended scenario failed verification.");
            }

            // ------------------------------------------------------------------
            // Scenario D: Free old instance -> create new instance -> release stale waiter (Handle-Reuse Defense)
            // ------------------------------------------------------------------
            CollectibleNode oldNode = SpawnProbeNode(player, "Stage15ReuseOld");
            oldNode.WritePosition(new Godot.Vector2 { X = 50f, Y = 60f });
            long reuseOldStartFrame = Godot.MainLoopScheduler.CurrentFrame;
            Godot.NodeLifetimeToken staleToken = oldNode.CaptureLifetime();
            Godot.MainLoopGate staleGate = Godot.MainLoopScheduler.CreateGate();
            int staleResumeCount = 0;
            int staleWriteBlocked = 0;
            int collisionTokenRejected = 0;
            int staleMutatedNew = 0;
            int staleFinally = 0;
            long staleResumeFrame = -1;
            string staleResumeContext = string.Empty;
            Godot.NodeLifetimeToken forgedCollisionToken = default;

            async Task RunStaleContinuationAsync()
            {
                try
                {
                    await staleGate.WaitAsync(CancellationToken.None);
                    staleResumeCount++;
                    staleResumeFrame = Godot.MainLoopScheduler.CurrentFrame;
                    staleResumeContext = Godot.MainLoopScheduler.CurrentDispatchContext;
                    // Guard 1: original stale lifetime token must be rejected.
                    if (!Stage0Exports.TryGetLiveInstance(staleToken, out _) && !oldNode.IsAliveFor(staleToken))
                    {
                        staleWriteBlocked++;
                    }
                    else
                    {
                        staleMutatedNew++;
                    }
                    // Guard 2: explicit handle-reuse collision token (newNode's EXACT live GcHandle & NativeOwner paired with old InstanceId/Generation) must ALSO be rejected!
                    if (!forgedCollisionToken.IsEmpty && !Stage0Exports.TryGetLiveInstance(forgedCollisionToken, out _))
                    {
                        collisionTokenRejected++;
                    }
                    else
                    {
                        staleMutatedNew++;
                    }
                }
                finally
                {
                    staleFinally++;
                }
            }

            Task staleTask = RunStaleContinuationAsync();
            bool staleCompletedSync = staleTask.IsCompleted;
            await Godot.MainLoopScheduler.WaitFramesAsync(1);
            bool staleSuspendedBeforeFree = !staleTask.IsCompleted;

            // Deterministically free oldNode BEFORE spawning newNode.
            oldNode.RequestQueueFree();
            long reuseOldFreedFrame = await WaitUntilDisposedAsync(oldNode);

            // Spawn fresh newNode AFTER oldNode has been truly freed by Godot.
            CollectibleNode newNode = SpawnProbeNode(player, "Stage15ReuseNew");
            long reuseNewCreatedFrame = Godot.MainLoopScheduler.CurrentFrame;
            const float newInitX = 123f;
            const float newInitY = 456f;
            newNode.WritePosition(new Godot.Vector2 { X = newInitX, Y = newInitY });
            Godot.NodeLifetimeToken freshToken = newNode.CaptureLifetime();
            bool allocatorReusedNativePtr = freshToken.NativeOwner == staleToken.NativeOwner;
            bool allocatorReusedGcHandle = freshToken.GcHandle == staleToken.GcHandle;
            forgedCollisionToken = new Godot.NodeLifetimeToken(
                freshToken.GcHandle,
                freshToken.NativeOwner,
                staleToken.InstanceId,
                staleToken.Generation);

            // Release stale waiter strictly on next main-loop frame AFTER newNode is live.
            long reuseStaleReleaseFrame = Godot.MainLoopScheduler.CurrentFrame;
            staleGate.ReleaseNextFrame(1);
            await staleTask;

            // Verify newNode's real Godot Node2D position is untouched in BOTH C# and C++ host!
            Godot.Vector2 newPosAfterStale = newNode.ReadPosition();
            bool hostVerifiedHandleReuse = Stage0Exports.NotifyHostStage15Verify(2, newNode.NativeOwnerAddress, newInitX, newInitY) == 1;
            bool freshTokenStillLive = Stage0Exports.TryGetLiveInstance(freshToken, out Godot.NodeScript? resolvedFresh) && ReferenceEquals(resolvedFresh, newNode);

            newNode.RequestQueueFree();
            await WaitUntilDisposedAsync(newNode);

            // ------------------------------------------------------------------
            // Scenario R1-A: Same-frame earlier continuation cancels later due waiter
            // ------------------------------------------------------------------
            using CancellationTokenSource sfCts = new();
            int sfFirstDone = 0;
            bool sfPendingAtCancel = false;
            int sfSecondSuccess = 0;
            int sfSecondCanceled = 0;
            int sfSecondFinally = 0;
            string sfSecondContext = string.Empty;
            Task<long> sfFirstWait = Godot.MainLoopScheduler.WaitFramesAsync(1);
            Task<long> sfSecondWait = Godot.MainLoopScheduler.WaitFramesAsync(1, sfCts.Token);
            async Task RunSameFrameFirstAsync()
            {
                await sfFirstWait;
                sfFirstDone++;
                sfPendingAtCancel = !sfSecondWait.IsCompleted;
                sfCts.Cancel();
            }
            async Task RunSameFrameSecondAsync()
            {
                try
                {
                    await sfSecondWait;
                    sfSecondSuccess++;
                }
                catch (OperationCanceledException)
                {
                    sfSecondCanceled++;
                    sfSecondContext = Godot.MainLoopScheduler.CurrentDispatchContext;
                }
                finally
                {
                    sfSecondFinally++;
                }
            }
            Task sfTask1 = RunSameFrameFirstAsync();
            Task sfTask2 = RunSameFrameSecondAsync();
            await sfTask1;
            await sfTask2;

            // ------------------------------------------------------------------
            // Scenario R1-B: Cancel due waiter on target frame under >128-callback queue congestion
            // (without raising the 128 normal callback cap per tick)
            // ------------------------------------------------------------------
            using CancellationTokenSource congCts = new();
            int congNormalRan = 0;
            int congSuccess = 0;
            int congCanceled = 0;
            int congFinally = 0;
            string congContext = string.Empty;
            int congRemainingAfterCancel = -1;
            long congTargetFrame = Godot.MainLoopScheduler.CurrentFrame + 1;
            long congCancelFrame = -1;
            Task<long> congWait = Godot.MainLoopScheduler.WaitFramesAsync(1, congCts.Token);
            async Task RunCongestedCancelAsync()
            {
                try
                {
                    await congWait;
                    congSuccess++;
                }
                catch (OperationCanceledException)
                {
                    congCanceled++;
                    congCancelFrame = Godot.MainLoopScheduler.CurrentFrame;
                    congContext = Godot.MainLoopScheduler.CurrentDispatchContext;
                    congRemainingAfterCancel = Godot.MainLoopScheduler.PendingMainLoopCallbacks;
                }
                finally
                {
                    congFinally++;
                }
            }
            Task congTask = RunCongestedCancelAsync();
            // On the exact frame congWait is due (congTargetFrame), enqueue 135 normal callbacks first and then cancel.
            Godot.MainLoopScheduler.ScheduleNextFrameCallback(() =>
            {
                for (int i = 0; i < 135; i++)
                {
                    Godot.MainLoopScheduler.PostToMainLoop(() => congNormalRan++);
                }
                congCts.Cancel();
            });
            await congTask;
            await Godot.MainLoopScheduler.WaitFramesAsync(1);
            int congPendingAfterDrain = Godot.MainLoopScheduler.PendingMainLoopCallbacks;

            // ------------------------------------------------------------------
            // Scenario R1-C: Real QueueFree + FreeScriptInstance under >128-callback congestion before next Pump
            // ------------------------------------------------------------------
            CollectibleNode freeCongNode = SpawnProbeNode(player, "Stage15FreeCongestion");
            freeCongNode.WritePosition(new Godot.Vector2 { X = 77f, Y = 88f });
            int freeCongCallbacksRan = 0;
            int freeCongSuccess = 0;
            int freeCongCanceled = 0;
            int freeCongFinally = 0;
            int freeCongPendingAtCancel = -1;
            string freeCongContext = string.Empty;
            Task<long> freeCongWait = Godot.MainLoopScheduler.WaitFramesAsync(1, freeCongNode.DestroyCancellationToken);
            async Task RunFreeCongestedAsync()
            {
                try
                {
                    await freeCongWait;
                    freeCongSuccess++;
                    freeCongNode.WritePosition(new Godot.Vector2 { X = 999f, Y = 999f });
                }
                catch (OperationCanceledException)
                {
                    freeCongCanceled++;
                    freeCongContext = Godot.MainLoopScheduler.CurrentDispatchContext;
                    freeCongPendingAtCancel = Godot.MainLoopScheduler.PendingMainLoopCallbacks;
                }
                finally
                {
                    freeCongFinally++;
                }
            }
            Task freeCongTask = RunFreeCongestedAsync();
            // Queue 400 callbacks on current frame so after Pump's 256-item follow-up cap exits, >=144 callbacks (>128)
            // remain queued when Godot's delete queue calls FreeScriptInstance before the next Pump!
            for (int i = 0; i < 400; i++)
            {
                Godot.MainLoopScheduler.PostToMainLoop(() => freeCongCallbacksRan++);
            }
            freeCongNode.RequestQueueFree();
            await WaitUntilDisposedAsync(freeCongNode);
            await freeCongTask;
            for (int drain = 0; drain < 3 && Godot.MainLoopScheduler.PendingMainLoopCallbacks > 0; drain++)
            {
                await Godot.MainLoopScheduler.WaitFramesAsync(1);
            }
            bool freeCongStaticCleared = !ReferenceEquals(Stage0Exports.LastCreatedProbeCollectible, freeCongNode);
            bool freeCongAccessRejected = false;
            try { _ = freeCongNode.ReadPosition(); } catch (ObjectDisposedException) { freeCongAccessRejected = true; }

            // ------------------------------------------------------------------
            // Scenario R1-D: Late cancellation after normal completion is a clean no-op
            // ------------------------------------------------------------------
            using CancellationTokenSource lateCts = new();
            Task<long> lateTask = Godot.MainLoopScheduler.WaitFramesAsync(1, lateCts.Token);
            long lateCompletedFrame = await lateTask;
            lateCts.Cancel();
            bool lateCancelStayedCompleted = lateTask.IsCompletedSuccessfully && lateCompletedFrame > 0;

            // ------------------------------------------------------------------
            // Scenario R2: Throwing user OnDisposing() cannot bypass handle invalidation, token cancel, or GCHandle.Free()
            // ------------------------------------------------------------------
            CollectibleNode throwDisposeNode = SpawnProbeNode(player, "Stage15ThrowDispose");
            throwDisposeNode.ThrowOnDispose = true;
            CancellationToken throwDisposeToken = throwDisposeNode.DestroyCancellationToken;
            int throwDisposeFreesBefore = Stage0Exports.TotalScriptFreeCount;
            int throwDisposeHookCaught = 0;
            bool throwDisposeHandlesInvalidInHook = false;
            bool throwDisposeTokenCanceledInHook = false;
            string throwDisposeMarker = string.Empty;
            Stage0Exports.DisposeBoundaryObserver = (inst, err) =>
            {
                throwDisposeHookCaught++;
                throwDisposeMarker = err.Message;
                throwDisposeTokenCanceledInHook = throwDisposeToken.IsCancellationRequested;
                try { _ = ((CollectibleNode)inst).ReadPosition(); }
                catch (ObjectDisposedException) { throwDisposeHandlesInvalidInHook = true; }
            };
            try
            {
                throwDisposeNode.RequestQueueFree();
                await WaitUntilDisposedAsync(throwDisposeNode);
            }
            finally
            {
                Stage0Exports.DisposeBoundaryObserver = null;
            }
            int throwDisposeFreesAfter = Stage0Exports.TotalScriptFreeCount;
            bool throwDisposeStaticCleared = Stage0Exports.LastCreatedProbeCollectible == null;
            bool throwDisposePostAccessRejected = false;
            try { _ = throwDisposeNode.ReadPosition(); } catch (ObjectDisposedException) { throwDisposePostAccessRejected = true; }

            // ------------------------------------------------------------------
            // Scenario R3: Shared MainLoopGate pre-canceled join during real FreeScriptInstance,
            //              destroy callback + OnDisposing exception reporting, and TrackTask fault/observer hardening
            // ------------------------------------------------------------------
            CollectibleNode r3Node = SpawnProbeNode(player, "Stage15R3SharedGate");
            r3Node.ThrowOnDispose = true;
            Godot.MainLoopGate r3SharedGate = Godot.MainLoopScheduler.CreateGate();
            bool r3FinallyDuringFree = false;
            string r3ListenerContext = string.Empty;
            int r3ListenerSuccess = 0;
            int r3ListenerCancel = 0;
            int r3ListenerFinally = 0;
            bool r3SiblingCallbackRan = false;

            async Task RunR3SharedGateListenerAsync()
            {
                try
                {
                    await r3SharedGate.WaitAsync();
                    r3ListenerSuccess++;
                }
                catch (OperationCanceledException)
                {
                    r3ListenerCancel++;
                }
                finally
                {
                    r3ListenerFinally++;
                    r3FinallyDuringFree = Stage0Exports.IsFreeingScriptInstance;
                    r3ListenerContext = Godot.MainLoopScheduler.CurrentDispatchContext;
                }
            }

            Task r3ListenerTask = RunR3SharedGateListenerAsync();
            r3Node.DestroyCancellationToken.Register(() =>
            {
                _ = r3SharedGate.WaitAsync(r3Node.DestroyCancellationToken);
            });
            r3Node.DestroyCancellationToken.Register(() =>
            {
                r3SiblingCallbackRan = true;
            });
            r3Node.DestroyCancellationToken.Register(ThrowDestroyCallbackException);

            int r3FreesBefore = Stage0Exports.TotalScriptFreeCount;
            int r3ObserverTotal = 0;
            int r3DestroyCbCaught = 0;
            int r3OnDisposingCaught = 0;
            bool r3DestroyCbSourceOk = false;
            bool r3OnDisposingSourceOk = false;
            string r3DestroyCbSourceVal = string.Empty;
            string r3OnDisposingSourceVal = string.Empty;
            string r3DestroyCbStack = string.Empty;
            Stage0Exports.DisposeBoundaryObserver = (_, err) =>
            {
                r3ObserverTotal++;
                if (err is InvalidOperationException && err.Message == "stage15-r3-destroy-cb-throw")
                {
                    r3DestroyCbCaught++;
                    r3DestroyCbSourceVal = err.Source ?? string.Empty;
                    r3DestroyCbStack = err.StackTrace ?? string.Empty;
                    r3DestroyCbSourceOk = !string.IsNullOrEmpty(r3DestroyCbSourceVal) && !string.IsNullOrEmpty(r3DestroyCbStack);
                }
                else if (err is InvalidOperationException && err.Message == "stage15-r2-dispose-throw")
                {
                    r3OnDisposingCaught++;
                    r3OnDisposingSourceVal = err.Source ?? string.Empty;
                    r3OnDisposingSourceOk = r3OnDisposingSourceVal == "GodotCSX.Stage0.Managed" && !string.IsNullOrEmpty(err.StackTrace);
                }
            };
            try
            {
                r3Node.RequestQueueFree();
                await WaitUntilDisposedAsync(r3Node);
            }
            finally
            {
                Stage0Exports.DisposeBoundaryObserver = null;
            }
            await r3ListenerTask;
            int r3FreesAfter = Stage0Exports.TotalScriptFreeCount;
            bool r3StaticCleared = Stage0Exports.LastCreatedProbeCollectible == null;
            bool r3PostAccessRejected = false;
            try { _ = r3Node.ReadPosition(); } catch (ObjectDisposedException) { r3PostAccessRejected = true; }

            // R3-B: Independent solo pre-canceled gate, normal gate release + late cancel no-op, cancel vs release race
            Godot.MainLoopGate r3SoloGate = Godot.MainLoopScheduler.CreateGate();
            Task<int> r3SoloTask = r3SoloGate.WaitAsync(new CancellationToken(true));
            bool r3SoloCompletedImmediatelyCanceled = r3SoloTask.IsCanceled;

            using CancellationTokenSource r3NormalCts = new();
            Godot.MainLoopGate r3NormalGate = Godot.MainLoopScheduler.CreateGate();
            Task<int> r3NormalTask = r3NormalGate.WaitAsync(r3NormalCts.Token);
            r3NormalGate.ReleaseNextFrame(42);
            int r3NormalValue = await r3NormalTask;
            r3NormalCts.Cancel();
            bool r3NormalStayedCompleted = r3NormalTask.IsCompletedSuccessfully && r3NormalValue == 42;

            using CancellationTokenSource r3RaceCts = new();
            Godot.MainLoopGate r3RaceGate = Godot.MainLoopScheduler.CreateGate();
            int r3RaceSuccess = 0;
            int r3RaceCancel = 0;
            int r3RaceFinally = 0;
            string r3RaceContext = string.Empty;
            Task<int> r3RaceWait = r3RaceGate.WaitAsync(r3RaceCts.Token);
            async Task RunR3GateRaceAsync()
            {
                try
                {
                    await r3RaceWait;
                    r3RaceSuccess++;
                }
                catch (OperationCanceledException)
                {
                    r3RaceCancel++;
                    r3RaceContext = Godot.MainLoopScheduler.CurrentDispatchContext;
                }
                finally
                {
                    r3RaceFinally++;
                }
            }
            Task r3RaceTask = RunR3GateRaceAsync();
            r3RaceGate.ReleaseNextFrame(99);
            r3RaceCts.Cancel();
            await r3RaceTask;

            // R3-C: TrackTask terminal-state classification (Faulted OCE vs Canceled) + broken observer immediate capture
            int r3CanceledReports = 0;
            int r3OrdinaryFaultReports = 0;
            int r3FaultedOceReports = 0;
            string r3FaultedOceMarker = string.Empty;
            Godot.MainLoopScheduler.TrackTask(Task.FromCanceled(new CancellationToken(true)), _ => r3CanceledReports++);
            Godot.MainLoopScheduler.TrackTask(Task.FromException(new InvalidOperationException("stage15-r3-ordinary-fault")), _ => r3OrdinaryFaultReports++);
            Task r3FaultedOceTask = Task.FromException(new OperationCanceledException("stage15-r3-faulted-oce"));
            string r3FaultedOceStatus = r3FaultedOceTask.Status.ToString();
            Godot.MainLoopScheduler.TrackTask(r3FaultedOceTask, err =>
            {
                r3FaultedOceReports++;
                r3FaultedOceMarker = err.Message;
            });

            int r3BrokenObserverCaptured = 0;
            string r3BrokenObserverMarker = string.Empty;
            string r3BrokenOriginalMarker = string.Empty;
            Godot.MainLoopScheduler.TrackedTaskObserverErrorHook = (obsErr, origErr) =>
            {
                r3BrokenObserverCaptured++;
                r3BrokenObserverMarker = obsErr.Message;
                r3BrokenOriginalMarker = origErr.Message;
            };
            try
            {
                Godot.MainLoopScheduler.TrackTask(
                    Task.FromException(new InvalidOperationException("stage15-r3-original-fault")),
                    _ => throw new InvalidOperationException("stage15-r3-broken-observer"));
            }
            finally
            {
                Godot.MainLoopScheduler.TrackedTaskObserverErrorHook = null;
            }

            // ------------------------------------------------------------------
            // Scenario R4: Multi-waiter shared MainLoopGate safe-point dispatch
            // (at least 2 genuinely suspended async methods calling WaitAsync independently across
            //  normal release, active cancel, pre-canceled join, and real FreeScriptInstance disposal)
            // ------------------------------------------------------------------
            int r4DriverThread = Stage0Exports.MainLoopDriverThreadId;

            // R4-A: Multi-waiter normal release (2 suspended listeners, independent WaitAsync calls)
            using CancellationTokenSource r4RelCts = new();
            Godot.MainLoopGate r4RelGate = Godot.MainLoopScheduler.CreateGate();
            int r4RelSucc = 0, r4RelCanc = 0, r4RelFin = 0, r4RelOff = 0, r4RelSum = 0;
            async Task RunR4RelListenerAsync()
            {
                try
                {
                    int v = await r4RelGate.WaitAsync(r4RelCts.Token);
                    r4RelSucc++;
                    r4RelSum += v;
                }
                catch (OperationCanceledException)
                {
                    r4RelCanc++;
                }
                finally
                {
                    r4RelFin++;
                    if (!Stage0Exports.IsInNativePumpCall || !Godot.MainLoopScheduler.IsInMainLoopPump ||
                        Stage0Exports.IsFreeingScriptInstance || Environment.CurrentManagedThreadId != r4DriverThread)
                    {
                        r4RelOff++;
                    }
                }
            }
            Task r4RelT0 = RunR4RelListenerAsync();
            Task r4RelT1 = RunR4RelListenerAsync();
            bool r4RelBothSuspended = !r4RelT0.IsCompleted && !r4RelT1.IsCompleted && r4RelFin == 0;
            r4RelGate.ReleaseNextFrame(123);
            await r4RelT0;
            await r4RelT1;
            r4RelCts.Cancel(); // late cancel after release must stay no-op

            // R4-B: Multi-waiter active cancel (2 suspended listeners, independent WaitAsync calls)
            using CancellationTokenSource r4CancCts = new();
            Godot.MainLoopGate r4CancGate = Godot.MainLoopScheduler.CreateGate();
            int r4CancSucc = 0, r4CancCanc = 0, r4CancFin = 0, r4CancOff = 0;
            async Task RunR4CancListenerAsync()
            {
                try
                {
                    await r4CancGate.WaitAsync(r4CancCts.Token);
                    r4CancSucc++;
                }
                catch (OperationCanceledException)
                {
                    r4CancCanc++;
                }
                finally
                {
                    r4CancFin++;
                    if (!Stage0Exports.IsInNativePumpCall || !Godot.MainLoopScheduler.IsInMainLoopPump ||
                        Stage0Exports.IsFreeingScriptInstance || Environment.CurrentManagedThreadId != r4DriverThread)
                    {
                        r4CancOff++;
                    }
                }
            }
            Task r4CancT0 = RunR4CancListenerAsync();
            Task r4CancT1 = RunR4CancListenerAsync();
            await Godot.MainLoopScheduler.WaitFramesAsync(1);
            bool r4CancBothSuspended = !r4CancT0.IsCompleted && !r4CancT1.IsCompleted && r4CancFin == 0;
            r4CancCts.Cancel();
            bool r4CancNoInlineResume = r4CancFin == 0;
            await r4CancT0;
            await r4CancT1;

            // R4-C: Multi-waiter pre-canceled join (2 suspended listeners + 3rd caller joins with pre-canceled token)
            Godot.MainLoopGate r4JoinGate = Godot.MainLoopScheduler.CreateGate();
            int r4JoinSucc = 0, r4JoinCanc = 0, r4JoinFin = 0, r4JoinOff = 0;
            async Task RunR4JoinListenerAsync()
            {
                try
                {
                    await r4JoinGate.WaitAsync();
                    r4JoinSucc++;
                }
                catch (OperationCanceledException)
                {
                    r4JoinCanc++;
                }
                finally
                {
                    r4JoinFin++;
                    if (!Stage0Exports.IsInNativePumpCall || !Godot.MainLoopScheduler.IsInMainLoopPump ||
                        Stage0Exports.IsFreeingScriptInstance || Environment.CurrentManagedThreadId != r4DriverThread)
                    {
                        r4JoinOff++;
                    }
                }
            }
            Task r4JoinT0 = RunR4JoinListenerAsync();
            Task r4JoinT1 = RunR4JoinListenerAsync();
            await Godot.MainLoopScheduler.WaitFramesAsync(1);
            bool r4JoinBothSuspended = !r4JoinT0.IsCompleted && !r4JoinT1.IsCompleted && r4JoinFin == 0;
            Task<int> r4JoinLate = r4JoinGate.WaitAsync(new CancellationToken(true));
            bool r4JoinNoInlineResume = !r4JoinLate.IsCompleted && r4JoinFin == 0;
            await r4JoinT0;
            await r4JoinT1;
            try { await r4JoinLate; } catch (OperationCanceledException) { }
            bool r4JoinLateCanceled = r4JoinLate.IsCanceled;

            // R4-D: Multi-waiter real node disposal (2 suspended listeners on shared gate, FreeScriptInstance cancels both in Pump)
            CollectibleNode r4Node = SpawnProbeNode(player, "Stage15R4MultiWaiterFree");
            Godot.MainLoopGate r4FreeGate = Godot.MainLoopScheduler.CreateGate();
            int r4FreeSucc = 0, r4FreeCanc = 0, r4FreeFin = 0, r4FreeOff = 0, r4FreeDuringFree = 0;
            async Task RunR4FreeListenerAsync(CancellationToken ct)
            {
                try
                {
                    await r4FreeGate.WaitAsync(ct);
                    r4FreeSucc++;
                }
                catch (OperationCanceledException)
                {
                    r4FreeCanc++;
                }
                finally
                {
                    r4FreeFin++;
                    if (Stage0Exports.IsFreeingScriptInstance) r4FreeDuringFree++;
                    if (!Stage0Exports.IsInNativePumpCall || !Godot.MainLoopScheduler.IsInMainLoopPump ||
                        Stage0Exports.IsFreeingScriptInstance || Environment.CurrentManagedThreadId != r4DriverThread)
                    {
                        r4FreeOff++;
                    }
                }
            }
            Task r4FreeT0 = RunR4FreeListenerAsync(r4Node.DestroyCancellationToken);
            Task r4FreeT1 = RunR4FreeListenerAsync(CancellationToken.None);
            r4Node.DestroyCancellationToken.Register(() =>
            {
                _ = r4FreeGate.WaitAsync(r4Node.DestroyCancellationToken);
            });
            await Godot.MainLoopScheduler.WaitFramesAsync(1);
            bool r4FreeBothSuspended = !r4FreeT0.IsCompleted && !r4FreeT1.IsCompleted && r4FreeFin == 0;
            int r4FreesBefore = Stage0Exports.TotalScriptFreeCount;
            r4FreeGate.ReleaseNextFrame(77);
            r4Node.RequestQueueFree();
            await WaitUntilDisposedAsync(r4Node);
            await r4FreeT0;
            await r4FreeT1;
            int r4FreesAfter = Stage0Exports.TotalScriptFreeCount;
            bool r4FreeStaticCleared = Stage0Exports.LastCreatedProbeCollectible == null;
            bool r4FreePostAccessRejected = false;
            try { _ = r4Node.ReadPosition(); } catch (ObjectDisposedException) { r4FreePostAccessRejected = true; }

            long asyncAllocAfter = GC.GetAllocatedBytesForCurrentThread();
            long asyncAllocDelta = asyncAllocAfter - asyncAllocBefore;

            if (staleCompletedSync || !staleSuspendedBeforeFree || staleResumeCount != 1 ||
                staleWriteBlocked != 1 || collisionTokenRejected != 1 || staleMutatedNew != 0 ||
                staleFinally != 1 || !hostVerifiedHandleReuse || !freshTokenStillLive ||
                MathF.Abs(newPosAfterStale.X - newInitX) > 0.01f || MathF.Abs(newPosAfterStale.Y - newInitY) > 0.01f ||
                staleResumeContext != "godot_main_loop_pump" ||
                sfFirstDone != 1 || !sfPendingAtCancel || sfSecondSuccess != 0 || sfSecondCanceled != 1 || sfSecondFinally != 1 || sfSecondContext != "godot_main_loop_pump" ||
                congSuccess != 0 || congCanceled != 1 || congFinally != 1 || congContext != "godot_main_loop_pump" || congCancelFrame != congTargetFrame || congRemainingAfterCancel < 128 || congNormalRan != 135 || congPendingAfterDrain != 0 ||
                freeCongSuccess != 0 || freeCongCanceled != 1 || freeCongFinally != 1 || freeCongContext != "godot_main_loop_pump" || freeCongPendingAtCancel < 128 || freeCongCallbacksRan != 400 || !freeCongNode.IsDisposed || !freeCongStaticCleared || !freeCongAccessRejected ||
                !lateCancelStayedCompleted ||
                throwDisposeHookCaught != 1 || throwDisposeMarker != "stage15-r2-dispose-throw" || !throwDisposeHandlesInvalidInHook || !throwDisposeTokenCanceledInHook || throwDisposeFreesAfter != throwDisposeFreesBefore + 1 || !throwDisposeStaticCleared || !throwDisposePostAccessRejected)
            {
                throw new InvalidOperationException("Handle-reuse / R1 cancellation / R2 disposal integrity scenario failed verification.");
            }
            if (r3FinallyDuringFree || r3ListenerContext != "godot_main_loop_pump" || r3ListenerSuccess != 0 || r3ListenerCancel != 1 || r3ListenerFinally != 1 ||
                !r3SiblingCallbackRan || r3ObserverTotal != 2 || r3DestroyCbCaught != 1 || r3OnDisposingCaught != 1 || !r3DestroyCbSourceOk || !r3OnDisposingSourceOk ||
                !r3Node.IsDisposed || r3Node.NativeOwnerAddress != 0 || !r3PostAccessRejected || r3FreesAfter != r3FreesBefore + 1 || !r3StaticCleared ||
                !r3SoloCompletedImmediatelyCanceled || !r3NormalStayedCompleted ||
                r3RaceSuccess != 0 || r3RaceCancel != 1 || r3RaceFinally != 1 || r3RaceContext != "godot_main_loop_pump" ||
                r3CanceledReports != 0 || r3OrdinaryFaultReports != 1 || r3FaultedOceStatus != "Faulted" || r3FaultedOceReports != 1 || r3FaultedOceMarker != "stage15-r3-faulted-oce" ||
                r3BrokenObserverCaptured != 1 || r3BrokenObserverMarker != "stage15-r3-broken-observer" || r3BrokenOriginalMarker != "stage15-r3-original-fault")
            {
                throw new InvalidOperationException(
                    $"R3 verification failed: duringFree={r3FinallyDuringFree} ctx={r3ListenerContext} succ={r3ListenerSuccess} canc={r3ListenerCancel} fin={r3ListenerFinally} " +
                    $"sib={r3SiblingCallbackRan} obsTot={r3ObserverTotal} cbCaught={r3DestroyCbCaught} cbSrcOk={r3DestroyCbSourceOk}({r3DestroyCbSourceVal}) " +
                    $"dispCaught={r3OnDisposingCaught} dispSrcOk={r3OnDisposingSourceOk}({r3OnDisposingSourceVal}) " +
                    $"disp={r3Node.IsDisposed} owner={r3Node.NativeOwnerAddress} postRej={r3PostAccessRejected} frees={r3FreesBefore}->{r3FreesAfter} staticClr={r3StaticCleared} " +
                    $"solo={r3SoloCompletedImmediatelyCanceled} norm={r3NormalStayedCompleted} " +
                    $"race=({r3RaceSuccess},{r3RaceCancel},{r3RaceFinally},{r3RaceContext}) " +
                    $"track=({r3CanceledReports},{r3OrdinaryFaultReports},{r3FaultedOceStatus},{r3FaultedOceReports},{r3FaultedOceMarker}) " +
                    $"broken=({r3BrokenObserverCaptured},{r3BrokenObserverMarker},{r3BrokenOriginalMarker})");
            }
            if (!r4RelBothSuspended || r4RelSucc != 2 || r4RelCanc != 0 || r4RelFin != 2 || r4RelOff != 0 || r4RelSum != 246 ||
                !r4CancBothSuspended || !r4CancNoInlineResume || r4CancSucc != 0 || r4CancCanc != 2 || r4CancFin != 2 || r4CancOff != 0 ||
                !r4JoinBothSuspended || !r4JoinNoInlineResume || !r4JoinLateCanceled || r4JoinSucc != 0 || r4JoinCanc != 2 || r4JoinFin != 2 || r4JoinOff != 0 ||
                !r4FreeBothSuspended || r4FreeSucc != 0 || r4FreeCanc != 2 || r4FreeFin != 2 || r4FreeOff != 0 || r4FreeDuringFree != 0 ||
                !r4Node.IsDisposed || r4Node.NativeOwnerAddress != 0 || r4FreesAfter != r4FreesBefore + 1 || !r4FreeStaticCleared || !r4FreePostAccessRejected)
            {
                throw new InvalidOperationException(
                    $"R4 multi-waiter MainLoopGate verification failed: rel=({r4RelBothSuspended},{r4RelSucc},{r4RelCanc},{r4RelFin},{r4RelOff},{r4RelSum}) " +
                    $"canc=({r4CancBothSuspended},{r4CancNoInlineResume},{r4CancSucc},{r4CancCanc},{r4CancFin},{r4CancOff}) " +
                    $"join=({r4JoinBothSuspended},{r4JoinNoInlineResume},{r4JoinLateCanceled},{r4JoinSucc},{r4JoinCanc},{r4JoinFin},{r4JoinOff}) " +
                    $"free=({r4FreeBothSuspended},{r4FreeSucc},{r4FreeCanc},{r4FreeFin},{r4FreeOff},{r4FreeDuringFree},{r4FreesBefore}->{r4FreesAfter},{r4FreeStaticCleared},{r4FreePostAccessRejected})");
            }

            // ------------------------------------------------------------------
            // Scenario E: Real Script Call-Chain Exception Semantics (sync throw, suspended async throw, cancel vs fault)
            // ------------------------------------------------------------------
            long exAllocBefore = GC.GetAllocatedBytesForCurrentThread();

            // E1: Synchronous throw/catch/finally through real MyCSharpNode method
            int syncCatch = 0;
            int syncFinally = 0;
            string syncExType = string.Empty;
            string syncMarker = string.Empty;
            string syncSource = string.Empty;
            bool syncHasStack = false;
            try
            {
                player.ThrowSyncScriptException("stage15-sync-marker");
            }
            catch (InvalidOperationException ex)
            {
                syncCatch++;
                syncExType = ex.GetType().FullName ?? ex.GetType().Name;
                syncMarker = ex.Message;
                syncSource = ex.Source ?? string.Empty;
                syncHasStack = !string.IsNullOrEmpty(ex.StackTrace);
            }
            finally
            {
                syncFinally++;
            }

            // E2: Truly suspended async throw observed by caller (inner + outer finally)
            int asyncInnerFinally = 0;
            int asyncFaultCatch = 0;
            int asyncCancelCatchOnFault = 0;
            int asyncOuterFinally = 0;
            long asyncFaultStartFrame = Godot.MainLoopScheduler.CurrentFrame;
            long asyncFaultThrowFrame = -1;
            string asyncExType = string.Empty;
            string asyncMarker = string.Empty;
            string asyncSource = string.Empty;
            bool asyncHasStack = false;

            async Task ThrowAfterSuspendAsync()
            {
                try
                {
                    await Godot.MainLoopScheduler.WaitFramesAsync(1);
                    asyncFaultThrowFrame = Godot.MainLoopScheduler.CurrentFrame;
                    player.ThrowSyncScriptException("stage15-async-marker");
                }
                finally
                {
                    asyncInnerFinally++;
                }
            }

            Task faultingTask = ThrowAfterSuspendAsync();
            bool faultingCompletedSync = faultingTask.IsCompleted;
            try
            {
                await faultingTask;
            }
            catch (OperationCanceledException)
            {
                asyncCancelCatchOnFault++;
            }
            catch (InvalidOperationException ex)
            {
                asyncFaultCatch++;
                asyncExType = ex.GetType().FullName ?? ex.GetType().Name;
                asyncMarker = ex.Message;
                asyncSource = ex.Source ?? string.Empty;
                asyncHasStack = !string.IsNullOrEmpty(ex.StackTrace);
            }
            finally
            {
                asyncOuterFinally++;
            }

            // E3: Distinction between cancellation and failure
            int distCancelCatch = 0;
            int distFaultCatch = 0;
            int distFinally = 0;
            using (CancellationTokenSource distCts = new())
            {
                Task distTask = Godot.MainLoopScheduler.WaitFramesAsync(5, distCts.Token);
                distCts.Cancel();
                try
                {
                    await distTask;
                }
                catch (OperationCanceledException)
                {
                    distCancelCatch++;
                }
                catch (Exception)
                {
                    distFaultCatch++;
                }
                finally
                {
                    distFinally++;
                }
            }

            bool useSystemResourceKeys = AppContext.TryGetSwitch("System.Resources.UseSystemResourceKeys", out bool rk) && rk;
            long exAllocAfter = GC.GetAllocatedBytesForCurrentThread();
            long exAllocDelta = exAllocAfter - exAllocBefore;

            if (syncCatch != 1 || syncFinally != 1 || syncMarker != "stage15-sync-marker" || !syncHasStack ||
                faultingCompletedSync || asyncFaultThrowFrame <= asyncFaultStartFrame ||
                asyncInnerFinally != 1 || asyncFaultCatch != 1 || asyncCancelCatchOnFault != 0 ||
                asyncOuterFinally != 1 || asyncMarker != "stage15-async-marker" || !asyncHasStack ||
                distCancelCatch != 1 || distFaultCatch != 0 || distFinally != 1)
            {
                throw new InvalidOperationException("Exception semantics scenario failed verification.");
            }

            // Wait one clean tick so any pending callback drains before baseline check.
            await Godot.MainLoopScheduler.WaitFramesAsync(1);

            int afterActiveInstances = Stage0Exports.ActiveScriptInstanceCount;
            int afterActiveGcHandles = Stage0Exports.ActiveGcHandleCount;
            int afterPendingWaiters = Godot.MainLoopScheduler.PendingFrameWaiters;
            int afterPendingGates = Godot.MainLoopScheduler.PendingGateWaiters;
            int afterCtsRegs = Godot.MainLoopScheduler.ActiveCtsRegistrations;
            // This suite itself is the 1 currently executing tracked task; pending tasks excluding self must be 0.
            int afterPendingTasksOtherThanSelf = Godot.MainLoopScheduler.PendingTrackedTasks - 1;
            int afterUnobserved = Godot.MainLoopScheduler.UnobservedTaskExceptionCount;
            int afterPendingCallbacks = Godot.MainLoopScheduler.PendingMainLoopCallbacks;
            int afterPendingCancellations = Godot.MainLoopScheduler.PendingCancellations;
            bool afterStaticProbeCleared = Stage0Exports.LastCreatedProbeCollectible == null;

            if (afterActiveInstances != baseActiveInstances || afterActiveGcHandles != baseActiveGcHandles ||
                afterPendingWaiters != basePendingWaiters || afterPendingGates != basePendingGates ||
                afterCtsRegs != baseCtsRegs || afterPendingTasksOtherThanSelf != 0 || afterUnobserved != baseUnobserved ||
                afterPendingCallbacks != 0 || afterPendingCancellations != 0 || !afterStaticProbeCleared)
            {
                throw new InvalidOperationException(
                    $"Resource baseline mismatch after Stage1-015 suite: instances={afterActiveInstances}/{baseActiveInstances}, gch={afterActiveGcHandles}/{baseActiveGcHandles}, waiters={afterPendingWaiters}, gates={afterPendingGates}, ctsRegs={afterCtsRegs}, tasks={afterPendingTasksOtherThanSelf}, unobserved={afterUnobserved}, cbs={afterPendingCallbacks}, cancels={afterPendingCancellations}, staticCleared={afterStaticProbeCleared}");
            }

            // Tell C++ host to emit independent GODOTCSX_HOST_ASYNC_VERIFY JSON with native create/free & position checks.
            Stage0Exports.NotifyHostStage15Verify(3, player.NativeOwnerAddress, mutatedPos.X, expectedY);

            Console.WriteLine(
                "GODOTCSX_ASYNC_LIFETIME_RESULT={" +
                $"\"normal\":{{" +
                    $"\"instanceId\":{player.LifetimeInstanceId},\"generation\":{player.LifetimeGeneration}," +
                    $"\"startFrame\":{player.AsyncStartFrame},\"resumeFrame\":{player.AsyncResumeFrame}," +
                    $"\"framesAdvanced\":{framesAdvancedDuringWait},\"completedSynchronously\":{B(normalCompletedSync)}," +
                    $"\"resumeCount\":{player.AsyncResumeCount},\"resumeContext\":\"{player.AsyncResumeContext}\"," +
                    $"\"beforeY\":{F(player.AsyncBeforePos.Y)},\"expectedY\":{F(expectedY)},\"afterY\":{F(mutatedPos.Y)}," +
                    $"\"peerVerified\":{B(peerVerified)},\"peerObservedY\":{F(peerObservedY)},\"hostVerified\":{B(hostVerifiedNormal)}" +
                "}," +
                $"\"cancel\":{{" +
                    $"\"instanceId\":{cancelNode.LifetimeInstanceId},\"startFrame\":{cancelStartFrame},\"endFrame\":{cancelEndFrame}," +
                    $"\"completedSynchronously\":{B(cancelCompletedSync)},\"suspendedAfterOneFrame\":{B(cancelStillSuspendedAfter1Frame)}," +
                    $"\"pendingWaitersObserved\":{cancelPendingWaitersObserved},\"ctsRegistrationsObserved\":{cancelCtsRegsObserved}," +
                    $"\"caughtCancel\":{cancelCaught},\"caughtFault\":{cancelFaultCaught},\"finallyCount\":{cancelFinally}," +
                    $"\"mutatedAfterCancel\":{cancelMutatedAfter},\"resumeContext\":\"{cancelResumeContext}\"" +
                "}," +
                $"\"destroyFree\":{{" +
                    $"\"instanceId\":{destroyToken.InstanceId},\"generation\":{destroyToken.Generation}," +
                    $"\"startFrame\":{destroyStartFrame},\"queueFreeFrame\":{destroyQueueFreeFrame},\"freedFrame\":{destroyFreedFrame},\"resumeFrame\":{destroyResumeFrame}," +
                    $"\"completedSynchronously\":{B(destroyCompletedSync)},\"suspendedBeforeFree\":{B(destroySuspendedBeforeFree)}," +
                    $"\"freesBefore\":{freesBeforeDestroy},\"freesAfter\":{freesAfterDestroy}," +
                    $"\"isDisposed\":{B(destroyNode.IsDisposed)},\"nativeOwnerZeroed\":{B(destroyNode.NativeOwnerAddress == 0)}," +
                    $"\"disposedAccessRejected\":{B(disposedNativeAccessRejected)},\"caughtCancel\":{destroyCaughtCancel}," +
                    $"\"caughtFault\":{destroyCaughtFault},\"finallyCount\":{destroyFinally}," +
                    $"\"mutatedAfterFree\":{destroyMutatedAfterFree},\"resumeContext\":\"{destroyResumeContext}\"" +
                "}," +
                $"\"handleReuse\":{{" +
                    $"\"oldInstanceId\":{staleToken.InstanceId},\"oldGeneration\":{staleToken.Generation}," +
                    $"\"newInstanceId\":{freshToken.InstanceId},\"newGeneration\":{freshToken.Generation}," +
                    $"\"oldStartFrame\":{reuseOldStartFrame},\"oldFreedFrame\":{reuseOldFreedFrame},\"newCreatedFrame\":{reuseNewCreatedFrame},\"staleReleaseFrame\":{reuseStaleReleaseFrame}," +
                    $"\"allocatorReusedNativePtr\":{B(allocatorReusedNativePtr)},\"allocatorReusedGcHandle\":{B(allocatorReusedGcHandle)}," +
                    $"\"completedSynchronously\":{B(staleCompletedSync)},\"suspendedBeforeFree\":{B(staleSuspendedBeforeFree)}," +
                    $"\"staleResumeCount\":{staleResumeCount},\"staleResumeFrame\":{staleResumeFrame}," +
                    $"\"staleResumeContext\":\"{staleResumeContext}\",\"staleWriteBlocked\":{staleWriteBlocked}," +
                    $"\"collisionTokenRejected\":{collisionTokenRejected},\"mutatedNewInstance\":{staleMutatedNew}," +
                    $"\"finallyCount\":{staleFinally},\"newNodeFinalX\":{F(newPosAfterStale.X)},\"newNodeFinalY\":{F(newPosAfterStale.Y)}," +
                    $"\"hostVerified\":{B(hostVerifiedHandleReuse)}" +
                "}," +
                $"\"r1CancellationHardening\":{{" +
                    $"\"sameFrameFirstCompleted\":{sfFirstDone},\"sameFramePendingAtCancel\":{B(sfPendingAtCancel)}," +
                    $"\"sameFrameSecondSuccess\":{sfSecondSuccess},\"sameFrameSecondCanceled\":{sfSecondCanceled},\"sameFrameSecondFinally\":{sfSecondFinally},\"sameFrameSecondContext\":\"{sfSecondContext}\"," +
                    $"\"congestedCancelSuccess\":{congSuccess},\"congestedCancelCaught\":{congCanceled},\"congestedCancelFinally\":{congFinally},\"congestedCancelContext\":\"{congContext}\"," +
                    $"\"congestedTargetFrame\":{congTargetFrame},\"congestedCancelFrame\":{congCancelFrame},\"congestedCallbacksQueuedBeforeCancel\":135,\"congestedCallbacksPendingAtCancel\":{congRemainingAfterCancel},\"congestedCallbacksDrainedTotal\":{congNormalRan}," +
                    $"\"congestedFreeSuccess\":{freeCongSuccess},\"congestedFreeCaught\":{freeCongCanceled},\"congestedFreeFinally\":{freeCongFinally},\"congestedFreeContext\":\"{freeCongContext}\"," +
                    $"\"congestedFreeCallbacksPendingAtCancel\":{freeCongPendingAtCancel},\"congestedFreeCallbacksDrainedTotal\":{freeCongCallbacksRan},\"congestedFreeDisposed\":{B(freeCongNode.IsDisposed)},\"congestedFreeStaticCleared\":{B(freeCongStaticCleared)},\"congestedFreeAccessRejected\":{B(freeCongAccessRejected)}," +
                    $"\"lateCancelStayedCompleted\":{B(lateCancelStayedCompleted)}" +
                "}," +
                $"\"r2DisposalIntegrity\":{{" +
                    $"\"throwingHookCaught\":{throwDisposeHookCaught},\"throwingHookMarker\":\"{Esc(throwDisposeMarker)}\"," +
                    $"\"handlesAlreadyInvalidInHook\":{B(throwDisposeHandlesInvalidInHook)},\"tokenAlreadyCanceledInHook\":{B(throwDisposeTokenCanceledInHook)}," +
                    $"\"freesBefore\":{throwDisposeFreesBefore},\"freesAfter\":{throwDisposeFreesAfter}," +
                    $"\"staticProbeRefCleared\":{B(throwDisposeStaticCleared)},\"postDisposeAccessRejected\":{B(throwDisposePostAccessRejected)}" +
                "}," +
                $"\"r3ReworkHardening\":{{" +
                    $"\"sharedGateFinallyDuringFree\":{B(r3FinallyDuringFree)},\"sharedGateListenerContext\":\"{r3ListenerContext}\"," +
                    $"\"sharedGateListenerSuccess\":{r3ListenerSuccess},\"sharedGateListenerCancel\":{r3ListenerCancel},\"sharedGateListenerFinally\":{r3ListenerFinally}," +
                    $"\"siblingDestroyCallbackRan\":{B(r3SiblingCallbackRan)},\"observerTotalCaught\":{r3ObserverTotal}," +
                    $"\"destroyCallbackCaught\":{r3DestroyCbCaught},\"destroyCallbackSourceOk\":{B(r3DestroyCbSourceOk)},\"destroyCallbackSource\":\"{Esc(r3DestroyCbSourceVal)}\"," +
                    $"\"onDisposingCaught\":{r3OnDisposingCaught},\"onDisposingSourceOk\":{B(r3OnDisposingSourceOk)},\"onDisposingSource\":\"{Esc(r3OnDisposingSourceVal)}\"," +
                    $"\"freesBefore\":{r3FreesBefore},\"freesAfter\":{r3FreesAfter}," +
                    $"\"staticProbeRefCleared\":{B(r3StaticCleared)},\"postDisposeAccessRejected\":{B(r3PostAccessRejected)}," +
                    $"\"soloPreCanceledGateImmediate\":{B(r3SoloCompletedImmediatelyCanceled)},\"normalGateReleaseStayedCompleted\":{B(r3NormalStayedCompleted)}," +
                    $"\"gateRaceSuccess\":{r3RaceSuccess},\"gateRaceCancel\":{r3RaceCancel},\"gateRaceFinally\":{r3RaceFinally},\"gateRaceContext\":\"{r3RaceContext}\"," +
                    $"\"trackedCanceledReports\":{r3CanceledReports},\"trackedOrdinaryFaultReports\":{r3OrdinaryFaultReports}," +
                    $"\"trackedFaultedOceStatus\":\"{r3FaultedOceStatus}\",\"trackedFaultedOceReports\":{r3FaultedOceReports},\"trackedFaultedOceMarker\":\"{Esc(r3FaultedOceMarker)}\"," +
                    $"\"brokenObserverCaptured\":{r3BrokenObserverCaptured},\"brokenObserverMarker\":\"{Esc(r3BrokenObserverMarker)}\",\"brokenOriginalMarker\":\"{Esc(r3BrokenOriginalMarker)}\"" +
                "}," +
                $"\"r4MultiWaiterGate\":{{" +
                    $"\"driverThreadId\":{r4DriverThread}," +
                    $"\"release\":{{\"waiters\":2,\"bothSuspended\":{B(r4RelBothSuspended)},\"success\":{r4RelSucc},\"cancel\":{r4RelCanc},\"finally\":{r4RelFin},\"offPump\":{r4RelOff},\"valueSum\":{r4RelSum}}}," +
                    $"\"cancel\":{{\"waiters\":2,\"bothSuspended\":{B(r4CancBothSuspended)},\"noInlineBeforePump\":{B(r4CancNoInlineResume)},\"success\":{r4CancSucc},\"cancel\":{r4CancCanc},\"finally\":{r4CancFin},\"offPump\":{r4CancOff}}}," +
                    $"\"preCanceledJoin\":{{\"waiters\":2,\"bothSuspended\":{B(r4JoinBothSuspended)},\"noInlineBeforePump\":{B(r4JoinNoInlineResume)},\"lateTaskCanceled\":{B(r4JoinLateCanceled)},\"success\":{r4JoinSucc},\"cancel\":{r4JoinCanc},\"finally\":{r4JoinFin},\"offPump\":{r4JoinOff}}}," +
                    $"\"nodeDispose\":{{\"waiters\":2,\"bothSuspended\":{B(r4FreeBothSuspended)},\"success\":{r4FreeSucc},\"cancel\":{r4FreeCanc},\"finally\":{r4FreeFin},\"offPump\":{r4FreeOff},\"finallyDuringFree\":{r4FreeDuringFree},\"freesBefore\":{r4FreesBefore},\"freesAfter\":{r4FreesAfter},\"staticProbeRefCleared\":{B(r4FreeStaticCleared)},\"postDisposeAccessRejected\":{B(r4FreePostAccessRejected)}}}" +
                "}," +
                $"\"baseline\":{{" +
                    $"\"activeInstancesBefore\":{baseActiveInstances},\"activeInstancesAfter\":{afterActiveInstances}," +
                    $"\"activeGcHandlesBefore\":{baseActiveGcHandles},\"activeGcHandlesAfter\":{afterActiveGcHandles}," +
                    $"\"pendingWaitersBefore\":{basePendingWaiters},\"pendingWaitersAfter\":{afterPendingWaiters},\"peakFrameWaiters\":{Godot.MainLoopScheduler.PeakFrameWaiters}," +
                    $"\"pendingGatesBefore\":{basePendingGates},\"pendingGatesAfter\":{afterPendingGates},\"peakGateWaiters\":{Godot.MainLoopScheduler.PeakGateWaiters}," +
                    $"\"ctsRegistrationsBefore\":{baseCtsRegs},\"ctsRegistrationsAfter\":{afterCtsRegs},\"peakCtsRegistrations\":{Godot.MainLoopScheduler.PeakCtsRegistrations}," +
                    $"\"pendingMainLoopCallbacksAfter\":{afterPendingCallbacks},\"pendingCancellationsAfter\":{afterPendingCancellations}," +
                    $"\"staticProbeRefCleared\":{B(afterStaticProbeCleared)}," +
                    $"\"pendingTasksAfterExcludingSelf\":{afterPendingTasksOtherThanSelf},\"peakPendingTasks\":{Godot.MainLoopScheduler.PeakPendingTasks}," +
                    $"\"unobservedTaskExceptions\":{afterUnobserved}" +
                "}," +
                $"\"allocation\":{{" +
                    $"\"asyncPathBytes\":{asyncAllocDelta},\"asyncPathMB\":{F6(asyncAllocDelta / 1048576.0)}" +
                "}}");

            Console.WriteLine(
                "GODOTCSX_EXCEPTION_SEMANTICS_RESULT={" +
                $"\"sync\":{{" +
                    $"\"exceptionType\":\"{Esc(syncExType)}\",\"marker\":\"{Esc(syncMarker)}\",\"source\":\"{Esc(syncSource)}\"," +
                    $"\"hasStackTrace\":{B(syncHasStack)},\"catchCount\":{syncCatch},\"finallyCount\":{syncFinally}" +
                "}," +
                $"\"asyncSuspended\":{{" +
                    $"\"startFrame\":{asyncFaultStartFrame},\"throwFrame\":{asyncFaultThrowFrame}," +
                    $"\"completedSynchronously\":{B(faultingCompletedSync)}," +
                    $"\"exceptionType\":\"{Esc(asyncExType)}\",\"marker\":\"{Esc(asyncMarker)}\",\"source\":\"{Esc(asyncSource)}\"," +
                    $"\"hasStackTrace\":{B(asyncHasStack)},\"innerFinallyCount\":{asyncInnerFinally}," +
                    $"\"caughtFaultCount\":{asyncFaultCatch},\"caughtCancelCount\":{asyncCancelCatchOnFault},\"outerFinallyCount\":{asyncOuterFinally}" +
                "}," +
                $"\"cancelVsFault\":{{" +
                    $"\"caughtCancelCount\":{distCancelCatch},\"caughtFaultCount\":{distFaultCatch},\"finallyCount\":{distFinally}" +
                "}," +
                $"\"runtimePolicy\":{{" +
                    $"\"stackTraceSupported\":{B(syncHasStack && asyncHasStack)}," +
                    $"\"useSystemResourceKeys\":{B(useSystemResourceKeys)}" +
                "}," +
                $"\"allocation\":{{" +
                    $"\"exceptionPathBytes\":{exAllocDelta},\"exceptionPathMB\":{F6(exAllocDelta / 1048576.0)}" +
                "}}");

            Console.WriteLine("GODOTCSX_CHECK_ASYNC_CROSS_FRAME=PASS");
            Console.WriteLine("GODOTCSX_CHECK_ASYNC_CANCEL=PASS");
            Console.WriteLine("GODOTCSX_CHECK_ASYNC_DESTROY_FREE=PASS");
            Console.WriteLine("GODOTCSX_CHECK_ASYNC_HANDLE_REUSE=PASS");
            Console.WriteLine("GODOTCSX_CHECK_EXCEPTION_SEMANTICS=PASS");
            Console.WriteLine("GODOTCSX_STAGE1_015_SUITE=PASS");
        }

        internal static bool TriggerCallableBoundaryFault(CollectibleNode faultNode)
        {
            const string sig = "stage15_fault_signal";
            faultNode.AddSignalForFaultTest(sig);
            using Godot.Callable badCb = Godot.Callable.Create(() =>
            {
                throw new InvalidOperationException("stage15-boundary-callable-fault");
            });
            Godot.Error connErr = faultNode.ConnectSignalForFaultTest(sig, badCb);
            if (connErr != Godot.Error.OK)
                throw new InvalidOperationException($"Failed to connect fault signal: {connErr}");
            try
            {
                // Godot invokes CallableCall ([UnmanagedCallersOnly]); CallableCall catches the exception,
                // logs GODOTCSX_BOUNDARY_FAULT kind=callable, sets error->Error = 2, and emit_signal returns non-OK.
                Godot.Error emitErr = faultNode.EmitSignalForFaultTest(sig);
                return emitErr != Godot.Error.OK;
            }
            finally
            {
                faultNode.DisconnectSignalForFaultTest(sig, badCb);
            }
        }
    }

    // STAGE1-016: Bounded O(1)-memory managed soak harness driving two DISTINCT mounted business scripts
    // (MyCSharpNode + HudPanelNode) independently calling WaitAsync on one shared MainLoopGate,
    // generation-scoped signals, stale lifetime token rejection, and post-timing WeakReference GC verification.
    internal static class Stage16SoakHarness
    {
        private struct ParticipantTelemetry
        {
            public long ScriptCode;          // 1 = MyCSharpNode, 2 = HudPanelNode
            public long InstanceId;
            public long Generation;
            public long SceneGeneration;
            public long GateId;
            public long Suspended;           // 1 = genuinely suspended before settle
            public long SuspendFrame;
            public long ResumeFrame;
            public long ResumeThreadId;
            public long ResumedOnMainLoop;   // 1 = strictly inside native Pump + MainLoopScheduler.Pump on driver thread
            public long ResumedDuringFree;   // 1 = resumed inside FreeScriptInstance stack (must be 0)
            public long OutcomeCode;         // 1 = completed, 2 = canceled, 3 = stale_rejected, 4 = faulted
            public long CleanupCount;
            public long Value;
            public long StaleTokenRejected;
        }

        private static int _scenarioState; // 0 = running, 1 = completed_ok, -1 = failed
        private static Godot.MainLoopGate? _pendingStaleGate;
        private static Godot.NodeLifetimeToken _lastUnloadedToken;
        private static Godot.NodeLifetimeToken _lastUnloadedHudToken;
        private static readonly WeakReference?[] _unloadedWeakRefs = new WeakReference?[8];
        private static int _weakRefCursor;
        private static int _weakRefTrackedCount;

        private static long _lastGateId;
        private static long _lastSuspendedWaiterCount;
        private static long _lastDistinctGateCount;
        private static long _lastDriverThreadId;
        private static long _lastScenarioId;
        private static ParticipantTelemetry _p0;
        private static ParticipantTelemetry _p1;

        internal static int PostGcAliveWeakRefs { get; private set; } = -1;
        internal static int PostGcTotalWeakRefs { get; private set; }

        internal static void RecordUnloadedRoot(Godot.NodeScript? root, Godot.NodeScript? secondary = null)
        {
            if (root != null)
            {
                _lastUnloadedToken = root.CaptureLifetime();
                _unloadedWeakRefs[_weakRefCursor % _unloadedWeakRefs.Length] = new WeakReference(root);
                _weakRefCursor++;
                if (_weakRefTrackedCount < _unloadedWeakRefs.Length) _weakRefTrackedCount++;
            }
            if (secondary != null)
            {
                _lastUnloadedHudToken = secondary.CaptureLifetime();
                _unloadedWeakRefs[_weakRefCursor % _unloadedWeakRefs.Length] = new WeakReference(secondary);
                _weakRefCursor++;
                if (_weakRefTrackedCount < _unloadedWeakRefs.Length) _weakRefTrackedCount++;
            }
        }

        internal static int QueryScenarioState() => _scenarioState;

        internal static unsafe void FillAsyncSnapshot(long* buf, int count)
        {
            if (buf == null || count < 36) return;
            buf[0] = _lastGateId;
            buf[1] = _lastSuspendedWaiterCount;
            buf[2] = _lastDistinctGateCount;
            buf[3] = _lastDriverThreadId;
            buf[4] = _lastScenarioId;
            buf[5] = 2;
            WriteParticipant(buf + 6, in _p0);
            WriteParticipant(buf + 21, in _p1);
        }

        private static unsafe void WriteParticipant(long* dst, in ParticipantTelemetry p)
        {
            dst[0] = p.ScriptCode;
            dst[1] = p.InstanceId;
            dst[2] = p.Generation;
            dst[3] = p.SceneGeneration;
            dst[4] = p.GateId;
            dst[5] = p.Suspended;
            dst[6] = p.SuspendFrame;
            dst[7] = p.ResumeFrame;
            dst[8] = p.ResumeThreadId;
            dst[9] = p.ResumedOnMainLoop;
            dst[10] = p.ResumedDuringFree;
            dst[11] = p.OutcomeCode;
            dst[12] = p.CleanupCount;
            dst[13] = p.Value;
            dst[14] = p.StaleTokenRejected;
        }

        internal static int StartScenario(int scenarioId, int roundNumber)
        {
            _scenarioState = 0;
            MyCSharpNode? player = Stage0Exports.ActivePlayerScript;
            HudPanelNode? hud = Stage0Exports.ActiveHudScript;
            if (player == null || hud == null || player.IsDisposed || hud.IsDisposed ||
                ReferenceEquals(player, hud) || player.LifetimeInstanceId == hud.LifetimeInstanceId)
            {
                _scenarioState = -1;
                Console.Error.WriteLine($"GODOTCSX_SOAK_SCENARIO=FAIL round={roundNumber} scenario={scenarioId} reason=missing_two_distinct_scripts");
                return -1;
            }
            Godot.MainLoopScheduler.TrackTask(RunScenarioAsync(scenarioId, roundNumber, player, hud), err =>
            {
                _scenarioState = -1;
                Console.Error.WriteLine($"GODOTCSX_SOAK_SCENARIO=FAIL round={roundNumber} scenario={scenarioId} error={err}");
            });
            return 1;
        }

        internal static int ReleasePendingStaleGate(int roundNumber)
        {
            Godot.MainLoopGate? gate = _pendingStaleGate;
            _pendingStaleGate = null;
            if (gate == null) return 0;
            gate.ReleaseNextFrame(roundNumber);
            return 1;
        }

        private static ParticipantTelemetry InitParticipant(long scriptCode, Godot.NodeScript script, int sceneGen, long gateId, long suspendFrame, bool suspended)
        {
            return new ParticipantTelemetry
            {
                ScriptCode = scriptCode,
                InstanceId = (long)script.LifetimeInstanceId,
                Generation = script.LifetimeGeneration,
                SceneGeneration = sceneGen,
                GateId = gateId,
                Suspended = suspended ? 1 : 0,
                SuspendFrame = suspendFrame,
                ResumeFrame = 0,
                ResumeThreadId = 0,
                ResumedOnMainLoop = 0,
                ResumedDuringFree = 0,
                OutcomeCode = 0,
                CleanupCount = 0,
                Value = 0,
                StaleTokenRejected = 0,
            };
        }

        private static void RecordResumeTelemetry(ref ParticipantTelemetry p, int driverThread, int outcomeCode, int value, bool staleRejected)
        {
            bool duringFree = Stage0Exports.IsFreeingScriptInstance;
            int tid = Environment.CurrentManagedThreadId;
            bool onMainLoop = Stage0Exports.IsInNativePumpCall && Godot.MainLoopScheduler.IsInMainLoopPump && !duringFree && tid == driverThread;
            p.ResumeFrame = Godot.MainLoopScheduler.CurrentFrame;
            p.ResumeThreadId = tid;
            p.ResumedOnMainLoop = onMainLoop ? 1 : 0;
            p.ResumedDuringFree = duringFree ? 1 : 0;
            p.OutcomeCode = outcomeCode;
            p.Value = value;
            p.StaleTokenRejected = staleRejected ? 1 : 0;
            p.CleanupCount++;
            if (duringFree) Stage0Exports.SoakDuringFreeResumes++;
            if (!onMainLoop) Stage0Exports.SoakOffPumpResumes++;
        }

        private static async Task ObservePlayerWaitAsync(
            MyCSharpNode player,
            Task<int> waitTask,
            Godot.NodeLifetimeToken token,
            int driverThread,
            bool expectStaleRejection)
        {
            int outcomeCode = 0;
            int val = 0;
            bool staleRejected = false;
            try
            {
                val = await waitTask;
                if (expectStaleRejection)
                {
                    if (Stage0Exports.TryGetLiveInstance(token, out _) || player.IsAliveFor(token))
                    {
                        Stage0Exports.SoakStaleTokenAccepts++;
                        outcomeCode = 4;
                    }
                    else
                    {
                        staleRejected = true;
                        outcomeCode = 3;
                    }
                }
                else
                {
                    outcomeCode = 1;
                }
            }
            catch (OperationCanceledException)
            {
                outcomeCode = 2;
            }
            finally
            {
                player.MarkSharedSoakGateCleanup();
                RecordResumeTelemetry(ref _p0, driverThread, outcomeCode, val, staleRejected);
            }
        }

        private static async Task ObserveHudWaitAsync(
            HudPanelNode hud,
            Task<int> waitTask,
            Godot.NodeLifetimeToken token,
            int driverThread,
            bool expectStaleRejection)
        {
            int outcomeCode = 0;
            int val = 0;
            bool staleRejected = false;
            try
            {
                val = await waitTask;
                if (expectStaleRejection)
                {
                    if (Stage0Exports.TryGetLiveInstance(token, out _) || hud.IsAliveFor(token))
                    {
                        Stage0Exports.SoakStaleTokenAccepts++;
                        outcomeCode = 4;
                    }
                    else
                    {
                        staleRejected = true;
                        outcomeCode = 3;
                    }
                }
                else
                {
                    outcomeCode = 1;
                }
            }
            catch (OperationCanceledException)
            {
                outcomeCode = 2;
            }
            finally
            {
                hud.MarkSharedSoakGateCleanup();
                RecordResumeTelemetry(ref _p1, driverThread, outcomeCode, val, staleRejected);
            }
        }

        private static async Task RunScenarioAsync(int scenarioId, int roundNumber, MyCSharpNode player, HudPanelNode hud)
        {
            int driverThread = Stage0Exports.MainLoopDriverThreadId;
            Godot.NodeLifetimeToken playerToken = player.CaptureLifetime();
            Godot.NodeLifetimeToken hudToken = hud.CaptureLifetime();
            Godot.MainLoopGate gate = Godot.MainLoopScheduler.CreateGate();
            _lastGateId = gate.GateId;
            _lastDriverThreadId = driverThread;
            _lastScenarioId = scenarioId;

            if (scenarioId == 0)
            {
                // 0: normal_complete — MyCSharpNode and HudPanelNode each call WaitAsync on the SAME gate.
                using CancellationTokenSource cts = new();
                Task<int> raw0 = player.JoinSharedSoakGate(gate, cts.Token);
                Task<int> raw1 = hud.JoinSharedSoakGate(gate, cts.Token);
                bool susp0 = !raw0.IsCompleted;
                bool susp1 = !raw1.IsCompleted;
                _lastSuspendedWaiterCount = Godot.MainLoopScheduler.PendingGateWaiterCount;
                _lastDistinctGateCount = Godot.MainLoopScheduler.PendingGateCount;
                _p0 = InitParticipant(1, player, player.SoakGeneration, player.LastSoakGateId, player.LastSoakSuspendFrame, susp0);
                _p1 = InitParticipant(2, hud, hud.SoakGeneration, hud.LastSoakGateId, hud.LastSoakSuspendFrame, susp1);
                if (!susp0 || !susp1 || _lastSuspendedWaiterCount < 2 || _lastDistinctGateCount != 1)
                    throw new InvalidOperationException($"Soak normal_complete did not suspend both scripts: s0={susp0} s1={susp1} waiters={_lastSuspendedWaiterCount} gates={_lastDistinctGateCount}");
                Task obs0 = ObservePlayerWaitAsync(player, raw0, playerToken, driverThread, expectStaleRejection: false);
                Task obs1 = ObserveHudWaitAsync(hud, raw1, hudToken, driverThread, expectStaleRejection: false);
                gate.ReleaseNextFrame(roundNumber);
                await obs0;
                await obs1;
                cts.Cancel(); // late cancel after normal release must remain a no-op
                if (_p0.OutcomeCode != 1 || _p1.OutcomeCode != 1 || _p0.CleanupCount != 1 || _p1.CleanupCount != 1 ||
                    _p0.Value != roundNumber || _p1.Value != roundNumber)
                    throw new InvalidOperationException($"Soak normal_complete mismatch: o0={_p0.OutcomeCode} o1={_p1.OutcomeCode} c0={_p0.CleanupCount} c1={_p1.CleanupCount}");
                _scenarioState = 1;
                return;
            }

            if (scenarioId == 1)
            {
                // 1: active_cancel — MyCSharpNode and HudPanelNode each suspend across a frame on the SAME gate, then cancel.
                using CancellationTokenSource cts = new();
                Task<int> raw0 = player.JoinSharedSoakGate(gate, cts.Token);
                Task<int> raw1 = hud.JoinSharedSoakGate(gate, cts.Token);
                bool susp0 = !raw0.IsCompleted;
                bool susp1 = !raw1.IsCompleted;
                _lastSuspendedWaiterCount = Godot.MainLoopScheduler.PendingGateWaiterCount;
                _lastDistinctGateCount = Godot.MainLoopScheduler.PendingGateCount;
                _p0 = InitParticipant(1, player, player.SoakGeneration, player.LastSoakGateId, player.LastSoakSuspendFrame, susp0);
                _p1 = InitParticipant(2, hud, hud.SoakGeneration, hud.LastSoakGateId, hud.LastSoakSuspendFrame, susp1);
                Task obs0 = ObservePlayerWaitAsync(player, raw0, playerToken, driverThread, expectStaleRejection: false);
                Task obs1 = ObserveHudWaitAsync(hud, raw1, hudToken, driverThread, expectStaleRejection: false);
                await Godot.MainLoopScheduler.WaitFramesAsync(1);
                if (!susp0 || !susp1 || raw0.IsCompleted || raw1.IsCompleted || _p0.CleanupCount != 0 || _p1.CleanupCount != 0)
                    throw new InvalidOperationException("Soak active_cancel did not stay suspended across frame.");
                cts.Cancel();
                if (_p0.CleanupCount != 0 || _p1.CleanupCount != 0)
                    throw new InvalidOperationException("Soak active_cancel resumed inline before Pump.");
                await obs0;
                await obs1;
                if (_p0.OutcomeCode != 2 || _p1.OutcomeCode != 2 || _p0.CleanupCount != 1 || _p1.CleanupCount != 1)
                    throw new InvalidOperationException($"Soak active_cancel mismatch: o0={_p0.OutcomeCode} o1={_p1.OutcomeCode}");
                _scenarioState = 1;
                return;
            }

            if (scenarioId == 2)
            {
                // 2: queue_free_while_waiting — MyCSharpNode (DestroyCancellationToken) & HudPanelNode (DestroyCancellationToken)
                //    suspend on the SAME gate, plus pre-canceled join during FreeScriptInstance; queue_free cancels both strictly on Pump!
                Task<int> raw0 = player.JoinSharedSoakGate(gate, player.DestroyCancellationToken);
                Task<int> raw1 = hud.JoinSharedSoakGate(gate, hud.DestroyCancellationToken);
                bool susp0 = !raw0.IsCompleted;
                bool susp1 = !raw1.IsCompleted;
                _lastSuspendedWaiterCount = Godot.MainLoopScheduler.PendingGateWaiterCount;
                _lastDistinctGateCount = Godot.MainLoopScheduler.PendingGateCount;
                _p0 = InitParticipant(1, player, player.SoakGeneration, player.LastSoakGateId, player.LastSoakSuspendFrame, susp0);
                _p1 = InitParticipant(2, hud, hud.SoakGeneration, hud.LastSoakGateId, hud.LastSoakSuspendFrame, susp1);
                player.DestroyCancellationToken.Register(() =>
                {
                    _ = gate.WaitAsync(player.DestroyCancellationToken);
                });
                if (!susp0 || !susp1 || _lastSuspendedWaiterCount < 2 || _lastDistinctGateCount != 1)
                    throw new InvalidOperationException("Soak queue_free_while_waiting did not suspend both scripts.");
                Task obs0 = ObservePlayerWaitAsync(player, raw0, playerToken, driverThread, expectStaleRejection: false);
                Task obs1 = ObserveHudWaitAsync(hud, raw1, hudToken, driverThread, expectStaleRejection: false);
                await obs0;
                await obs1;
                if (_p0.OutcomeCode != 2 || _p1.OutcomeCode != 2 || _p0.CleanupCount != 1 || _p1.CleanupCount != 1 ||
                    !player.IsDisposed || !hud.IsDisposed)
                    throw new InvalidOperationException($"Soak queue_free_while_waiting mismatch: o0={_p0.OutcomeCode} o1={_p1.OutcomeCode} d0={player.IsDisposed} d1={hud.IsDisposed}");
                _scenarioState = 1;
                return;
            }

            if (scenarioId == 3)
            {
                // 3: release_stale_after_new_ready — MyCSharpNode and HudPanelNode suspend on the SAME gate while Scene A is live,
                //    Scene A unloads (disposing both), Scene B mounts & finishes _Ready, THEN gate releases; both stale tokens MUST reject!
                _pendingStaleGate = gate;
                Task<int> raw0 = player.JoinSharedSoakGate(gate, CancellationToken.None);
                Task<int> raw1 = hud.JoinSharedSoakGate(gate, CancellationToken.None);
                bool susp0 = !raw0.IsCompleted;
                bool susp1 = !raw1.IsCompleted;
                _lastSuspendedWaiterCount = Godot.MainLoopScheduler.PendingGateWaiterCount;
                _lastDistinctGateCount = Godot.MainLoopScheduler.PendingGateCount;
                _p0 = InitParticipant(1, player, player.SoakGeneration, player.LastSoakGateId, player.LastSoakSuspendFrame, susp0);
                _p1 = InitParticipant(2, hud, hud.SoakGeneration, hud.LastSoakGateId, hud.LastSoakSuspendFrame, susp1);
                if (!susp0 || !susp1 || _lastSuspendedWaiterCount < 2 || _lastDistinctGateCount != 1)
                    throw new InvalidOperationException("Soak release_stale_after_new_ready did not suspend both scripts.");
                Task obs0 = ObservePlayerWaitAsync(player, raw0, playerToken, driverThread, expectStaleRejection: true);
                Task obs1 = ObserveHudWaitAsync(hud, raw1, hudToken, driverThread, expectStaleRejection: true);
                await obs0;
                await obs1;
                if (_p0.OutcomeCode != 3 || _p1.OutcomeCode != 3 || _p0.StaleTokenRejected != 1 || _p1.StaleTokenRejected != 1 ||
                    _p0.CleanupCount != 1 || _p1.CleanupCount != 1 || !player.IsDisposed || !hud.IsDisposed)
                    throw new InvalidOperationException($"Soak release_stale_after_new_ready mismatch: o0={_p0.OutcomeCode} o1={_p1.OutcomeCode}");
                _scenarioState = 1;
                return;
            }

            throw new InvalidOperationException($"Unknown soak scenario id: {scenarioId}");
        }

        internal static int VerifyCurrentScene(int expectedKind)
        {
            // Verify previous unloaded generation tokens (both primary and secondary scripts) are rejected without touching freed pointers.
            if (!_lastUnloadedToken.IsEmpty && Stage0Exports.TryGetLiveInstance(_lastUnloadedToken, out _))
            {
                Stage0Exports.SoakStaleTokenAccepts++;
                return 0;
            }
            if (!_lastUnloadedHudToken.IsEmpty && Stage0Exports.TryGetLiveInstance(_lastUnloadedHudToken, out _))
            {
                Stage0Exports.SoakStaleTokenAccepts++;
                return 0;
            }

            if (expectedKind == 1)
            {
                MyCSharpNode? p = Stage0Exports.ActivePlayerScript;
                if (p == null || p.IsDisposed || Stage0Exports.ActiveHudScript == null || Stage0Exports.ActiveGameStateScript == null)
                    return 0;
                if (p.SoakGeneration != Stage0Exports.CurrentSoakGeneration || !p.SubsceneFreeCompleted || p.NodeFrameCount < 1)
                    return 0;
                if (!p.HasExpectedSoakExports())
                    return 0;
                p.TriggerSoakPing();
                return (Stage0Exports.SoakCurrentGenSignalHits == 1 && Stage0Exports.SoakStaleSignalHits == 0 && Stage0Exports.SoakDuplicateSignalHits == 0) ? 1 : 0;
            }
            if (expectedKind == 2)
            {
                CollectibleNode? b = Stage0Exports.ActiveSoakSceneBRoot;
                if (b == null || b.IsDisposed || Stage0Exports.ActiveHudScript == null)
                    return 0;
                if (b.SoakGeneration != Stage0Exports.CurrentSoakGeneration || b.SoakFrameCount < 1)
                    return 0;
                if (b.BonusPoints != 320 || b.ItemCode != "arena-b-🔷")
                    return 0;
                b.TriggerSoakPing();
                return (Stage0Exports.SoakCurrentGenSignalHits == 1 && Stage0Exports.SoakStaleSignalHits == 0 && Stage0Exports.SoakDuplicateSignalHits == 0) ? 1 : 0;
            }
            return 0;
        }

        internal static int PrepareUnload(int disconnectSignal)
        {
            if (Stage0Exports.ActivePlayerScript != null)
            {
                RecordUnloadedRoot(Stage0Exports.ActivePlayerScript, Stage0Exports.ActiveHudScript);
                if (disconnectSignal != 0) Stage0Exports.ActivePlayerScript.DisconnectSoakSignalBeforeUnload();
                return 1;
            }
            if (Stage0Exports.ActiveSoakSceneBRoot != null)
            {
                RecordUnloadedRoot(Stage0Exports.ActiveSoakSceneBRoot, Stage0Exports.ActiveHudScript);
                if (disconnectSignal != 0) Stage0Exports.ActiveSoakSceneBRoot.DisconnectSoakSignalBeforeUnload();
                return 1;
            }
            return 0;
        }

        // Invoked strictly AFTER official soak timing and summary complete (never during soak rounds!).
        internal static int RunPostSoakGcCheck()
        {
            GC.Collect();
            GC.WaitForPendingFinalizers();
            GC.Collect();
            int alive = 0;
            for (int i = 0; i < _weakRefTrackedCount; i++)
            {
                WeakReference? wr = _unloadedWeakRefs[i];
                if (wr != null && wr.IsAlive) alive++;
            }
            PostGcAliveWeakRefs = alive;
            PostGcTotalWeakRefs = _weakRefTrackedCount;
            return alive;
        }
    }
}

public static class Stage0Exports
{
    private static readonly Dictionary<nint, GodotCSX.Stage0.Player> Players = new();
    private static GodotCSX.Stage0.Player? _timerPlayer;
    private static ulong _benchmarkChecksum;
    private static long _interpreterChecksum;
    private static ulong _nextLifetimeInstanceId;
    private static uint _nextLifetimeGeneration;
    private static int _activeGcHandleCount;
    private static int _totalScriptFreeCount;
    private static long _initStartAllocBytes;
    private static bool _calibrationEmitted;
    private static bool _armSetPropertyFault;
    private static int _boundaryFaultCount;

    public static bool BenchmarkEnabled { get; private set; }
    public static bool ScriptBenchmarkEnabled { get; private set; }
    public static bool FaultInjectionEnabled { get; private set; }
    public static bool SceneSoakEnabled { get; private set; }
    public static int ActiveScriptInstanceCount => ScriptInstances.Count;
    public static int ActiveGcHandleCount => _activeGcHandleCount;
    public static int TotalScriptFreeCount => _totalScriptFreeCount;
    internal static bool IsFreeingScriptInstance { get; private set; }
    internal static bool IsInNativePumpCall { get; private set; }
    internal static int MainLoopDriverThreadId { get; private set; }
    internal static int NextCollectibleProbeRole { get; set; }
    internal static GodotCSX.Stage0.CollectibleNode? LastCreatedProbeCollectible { get; set; }
    internal static Action<Godot.NodeScript, Exception>? DisposeBoundaryObserver { get; set; }
    internal static GodotCSX.Stage0.MyCSharpNode? ActivePlayerScript { get; set; }
    internal static GodotCSX.Stage0.HudPanelNode? ActiveHudScript { get; set; }
    internal static GodotCSX.Stage0.GameStateNode? ActiveGameStateScript { get; set; }
    internal static GodotCSX.Stage0.CollectibleNode? ActiveSoakSceneBRoot { get; set; }
    internal static int CurrentSoakGeneration { get; set; }
    internal static int ActiveSoakSignalConnections { get; private set; }
    internal static int SoakCurrentGenSignalHits { get; set; }
    internal static int SoakStaleSignalHits { get; set; }
    internal static int SoakDuplicateSignalHits { get; set; }
    internal static int SoakStaleTokenAccepts { get; set; }
    internal static int SoakOffPumpResumes { get; set; }
    internal static int SoakDuringFreeResumes { get; set; }

    internal static void IncrementSoakSignalConnections() => ActiveSoakSignalConnections++;
    internal static void DecrementSoakSignalConnections() => ActiveSoakSignalConnections--;
    internal static void RecordSoakSignalHit(int nodeGeneration, bool nodeDisposed, bool alreadyReceived)
    {
        if (nodeDisposed || nodeGeneration != CurrentSoakGeneration)
        {
            SoakStaleSignalHits++;
            return;
        }
        if (alreadyReceived)
        {
            SoakDuplicateSignalHits++;
            return;
        }
        SoakCurrentGenSignalHits++;
    }

    private readonly struct ManagedScriptEntry
    {
        public readonly int ScriptId;
        public readonly Godot.NodeScript Instance;
        public readonly ulong InstanceId;
        public readonly uint Generation;
        public readonly nint NativeOwner;

        public ManagedScriptEntry(int scriptId, Godot.NodeScript instance, ulong instanceId, uint generation, nint nativeOwner)
        {
            ScriptId = scriptId;
            Instance = instance;
            InstanceId = instanceId;
            Generation = generation;
            NativeOwner = nativeOwner;
        }
    }

    private static readonly Dictionary<nint, ManagedScriptEntry> ScriptInstances = new();
    private static GodotCSX.Stage0.HostAudioCommandDelegate? _hostAudioCommand;
    private static GodotCSX.Stage0.HostStage15VerifyDelegate? _hostStage15Verify;

    public static unsafe void GetEntryPoints(nint tablePointer)
    {
        nint* entries = (nint*)tablePointer;
        if (entries[13] != 0)
        {
            _hostAudioCommand = Marshal.GetDelegateForFunctionPointer<GodotCSX.Stage0.HostAudioCommandDelegate>(entries[13]);
        }
        if (entries[18] != 0)
        {
            _hostStage15Verify = Marshal.GetDelegateForFunctionPointer<GodotCSX.Stage0.HostStage15VerifyDelegate>(entries[18]);
        }
        entries[0] = (nint)(delegate* unmanaged[Cdecl]<nint, void>)&Initialize;
        entries[1] = (nint)(delegate* unmanaged[Cdecl]<nint, void>)&CreatePlayer;
        entries[2] = (nint)(delegate* unmanaged[Cdecl]<nint, double, void>)&ProcessPlayer;
        entries[3] = (nint)(delegate* unmanaged[Cdecl]<void>)&OnTimerTimeout;
        entries[4] = (nint)(delegate* unmanaged[Cdecl]<nint, int, void>)&RunHotReload;
        entries[5] = (nint)(delegate* unmanaged[Cdecl]<void>)&RunEhBenchmark;
        entries[6] = (nint)(delegate* unmanaged[Cdecl]<int, nint, nint>)&CreateScriptInstance;
        entries[7] = (nint)(delegate* unmanaged[Cdecl]<nint, int, int, long, double, float*, byte*, int, byte>)&SetScriptProperty;
        entries[8] = (nint)(delegate* unmanaged[Cdecl]<nint, int, int*, long*, double*, float*, byte*, int, int>)&GetScriptProperty;
        entries[9] = (nint)(delegate* unmanaged[Cdecl]<nint, int, byte, void>)&NotifyScriptInstance;
        entries[10] = (nint)(delegate* unmanaged[Cdecl]<nint, void>)&FreeScriptInstance;
        entries[11] = (nint)(delegate* unmanaged[Cdecl]<nint, int, double, byte>)&CallScriptInstance;
        entries[12] = (nint)(delegate* unmanaged[Cdecl]<int, int, int, double, double, double, double, void>)&OnScreenTouch;
        entries[14] = (nint)(delegate* unmanaged[Cdecl]<long, void>)&PumpMainLoop;
        entries[15] = (nint)(delegate* unmanaged[Cdecl]<long>)&GetManagedAllocatedBytes;
        entries[16] = (nint)(delegate* unmanaged[Cdecl]<void>)&RunAllocationCalibration;
        entries[17] = (nint)(delegate* unmanaged[Cdecl]<int, int>)&ControlStage15FaultProbe;
        entries[19] = (nint)(delegate* unmanaged[Cdecl]<int, int, int, int>)&ControlStage16Soak;
        entries[20] = (nint)(delegate* unmanaged[Cdecl]<long*, int, void>)&GetStage16SoakSnapshot;
        entries[21] = (nint)(delegate* unmanaged[Cdecl]<long*, int, void>)&GetStage16SoakAsyncSnapshot;
        entries[22] = (nint)(delegate* unmanaged[Cdecl]<int, int, double, double, void>)&OnPointerInput;
        entries[23] = (nint)(delegate* unmanaged[Cdecl]<int, void>)&OnAppLifecycle;
    }

    internal static int InvokeHostAudio(int action, int sourceCode, int triggerSeq)
    {
        GodotCSX.Stage0.HostAudioCommandDelegate? command = _hostAudioCommand;
        if (command == null) return -1;
        return command(action, sourceCode, triggerSeq);
    }

    internal static int NotifyHostStage15Verify(int eventCode, nint targetOwner, float expectedX, float expectedY)
    {
        GodotCSX.Stage0.HostStage15VerifyDelegate? verify = _hostStage15Verify;
        if (verify == null) return 0;
        return verify(eventCode, targetOwner, expectedX, expectedY);
    }

    internal static bool IsLifetimeLive(Godot.NodeLifetimeToken token)
    {
        return TryGetLiveInstance(token, out _);
    }

    internal static bool TryGetLiveInstance(Godot.NodeLifetimeToken token, out Godot.NodeScript? script)
    {
        script = null;
        if (token.IsEmpty) return false;
        if (!ScriptInstances.TryGetValue(token.GcHandle, out var entry)) return false;
        if (entry.InstanceId != token.InstanceId || entry.Generation != token.Generation ||
            entry.NativeOwner != token.NativeOwner || entry.Instance.IsDisposed)
        {
            return false;
        }
        script = entry.Instance;
        return true;
    }

    internal static void StartNormalStage15Suite(GodotCSX.Stage0.MyCSharpNode player)
    {
        GodotCSX.Stage0.Stage15Harness.StartNormalSuite(player);
    }

    private static void ReportExpectedBoundaryFault(string kind, Exception error, string expectedMarker, string nativeReturn)
    {
        bool markerMatched = error is InvalidOperationException && error.Message == expectedMarker;
        if (!markerMatched)
        {
            Console.Error.WriteLine($"GODOTCSX_UNEXPECTED_FAULT=FAIL kind={kind} expected={expectedMarker} actual={error}");
            return;
        }
        _boundaryFaultCount++;
        bool hasStack = !string.IsNullOrEmpty(error.StackTrace);
        Console.WriteLine(
            $"GODOTCSX_BOUNDARY_FAULT seq={_boundaryFaultCount} kind={kind} ex_type={error.GetType().FullName} marker={error.Message} has_stack={(hasStack ? 1 : 0)} native_return={nativeReturn}");
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static void Initialize(nint apiPointer)
    {
        try
        {
            _initStartAllocBytes = GC.GetAllocatedBytesForCurrentThread();
            BenchmarkEnabled = Environment.GetEnvironmentVariable("GODOTCSX_STAGE0_BENCHMARK") == "1";
            ScriptBenchmarkEnabled = Environment.GetEnvironmentVariable("GODOTCSX_STAGE1_SCRIPT_BENCHMARK") == "1";
            FaultInjectionEnabled = Environment.GetEnvironmentVariable("GODOTCSX_STAGE1_FAULT_INJECTION") == "1";
            SceneSoakEnabled = Environment.GetEnvironmentVariable("GODOTCSX_STAGE1_SCENE_SOAK") == "1";
            Godot.MainLoopScheduler.EnsureUnobservedExceptionHook();
            if (FaultInjectionEnabled)
            {
                Godot.GodotNative.BoundaryFaultReporter = (kind, ex) =>
                    ReportExpectedBoundaryFault(kind, ex, "stage15-boundary-callable-fault", "2");
            }
            else
            {
                Godot.GodotNative.BoundaryFaultReporter = null;
            }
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

            if (!ScriptBenchmarkEnabled && !FaultInjectionEnabled && !SceneSoakEnabled)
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
    public static void PumpMainLoop(long frameIndex)
    {
        MainLoopDriverThreadId = Environment.CurrentManagedThreadId;
        bool prevInPump = IsInNativePumpCall;
        IsInNativePumpCall = true;
        try
        {
            Godot.MainLoopScheduler.Pump(frameIndex);
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"GODOTCSX_MAIN_LOOP_PUMP=FAIL {error}");
        }
        finally
        {
            IsInNativePumpCall = prevInPump;
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static long GetManagedAllocatedBytes()
    {
        return GC.GetAllocatedBytesForCurrentThread();
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static void RunAllocationCalibration()
    {
        try
        {
            if (_calibrationEmitted) return;
            _calibrationEmitted = true;
            long startupBytes = GC.GetAllocatedBytesForCurrentThread() - _initStartAllocBytes;
            GodotCSX.Stage0.Stage15Harness.EmitAllocationCalibration(startupBytes);
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"GODOTCSX_ALLOCATION_CALIBRATION=FAIL {error}");
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static int ControlStage15FaultProbe(int command)
    {
        try
        {
            // command 0..3: set NextCollectibleProbeRole
            // command 10: arm SetScriptProperty boundary fault
            // command 11: trigger CallableCall boundary fault on LastCreatedProbeCollectible
            // command 12: query ActiveScriptInstanceCount
            // command 13: query ActiveGcHandleCount
            // command 14: query boundary fault count
            // command 15: query UnobservedTaskExceptionCount
            if (command >= 0 && command <= 3)
            {
                NextCollectibleProbeRole = command;
                return command;
            }
            if (command == 10)
            {
                _armSetPropertyFault = true;
                return 1;
            }
            if (command == 11)
            {
                if (LastCreatedProbeCollectible == null) return -1;
                GodotCSX.Stage0.CollectibleNode target = LastCreatedProbeCollectible;
                LastCreatedProbeCollectible = null;
                return GodotCSX.Stage0.Stage15Harness.TriggerCallableBoundaryFault(target) ? 1 : 0;
            }
            if (command == 12) return ActiveScriptInstanceCount;
            if (command == 13) return ActiveGcHandleCount;
            if (command == 14) return _boundaryFaultCount;
            if (command == 15) return Godot.MainLoopScheduler.UnobservedTaskExceptionCount;
            if (command == 16) return LastCreatedProbeCollectible == null ? 0 : 1;
            return -2;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"GODOTCSX_FAULT_CONTROL=FAIL {error}");
            return -99;
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static int ControlStage16Soak(int command, int arg1, int arg2)
    {
        try
        {
            if (command == 1)
            {
                CurrentSoakGeneration = arg1;
                SoakCurrentGenSignalHits = 0;
                return CurrentSoakGeneration;
            }
            if (command == 2) return GodotCSX.Stage0.Stage16SoakHarness.StartScenario(arg1, arg2);
            if (command == 3) return GodotCSX.Stage0.Stage16SoakHarness.ReleasePendingStaleGate(arg1);
            if (command == 4) return GodotCSX.Stage0.Stage16SoakHarness.QueryScenarioState();
            if (command == 5) return GodotCSX.Stage0.Stage16SoakHarness.VerifyCurrentScene(arg1);
            if (command == 6) return GodotCSX.Stage0.Stage16SoakHarness.PrepareUnload(arg1);
            if (command == 7) return GodotCSX.Stage0.Stage16SoakHarness.RunPostSoakGcCheck();
            if (command == 8) return ActivePlayerScript != null ? ActivePlayerScript.TouchStartCount : -1;
            if (command == 9) return (ActivePlayerScript != null && ActivePlayerScript.SubsceneFreeCompleted) ? 1 : 0;
            return -2;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"GODOTCSX_SOAK_CONTROL=FAIL cmd={command} {error}");
            return -99;
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static unsafe void GetStage16SoakSnapshot(long* outBuffer, int count)
    {
        if (outBuffer == null || count < 24) return;
        outBuffer[0] = GC.GetAllocatedBytesForCurrentThread();
        outBuffer[1] = GC.GetTotalMemory(false);
        outBuffer[2] = GC.CollectionCount(0);
        outBuffer[3] = GC.CollectionCount(1);
        outBuffer[4] = GC.CollectionCount(2);
        outBuffer[5] = ActiveScriptInstanceCount;
        outBuffer[6] = ActiveGcHandleCount;
        outBuffer[7] = Godot.MainLoopScheduler.PendingGateCount;
        outBuffer[8] = Godot.MainLoopScheduler.PendingGateWaiterCount;
        outBuffer[9] = Godot.MainLoopScheduler.PendingFrameWaiters;
        outBuffer[10] = Godot.MainLoopScheduler.ActiveCtsRegistrations;
        outBuffer[11] = Godot.MainLoopScheduler.PendingTrackedTasks;
        outBuffer[12] = Godot.MainLoopScheduler.PendingMainLoopCallbacks;
        outBuffer[13] = Godot.MainLoopScheduler.PendingCancellations;
        outBuffer[14] = ActiveSoakSignalConnections;
        outBuffer[15] = Godot.MainLoopScheduler.UnobservedTaskExceptionCount;
        outBuffer[16] = SoakStaleSignalHits;
        outBuffer[17] = SoakDuplicateSignalHits;
        outBuffer[18] = SoakStaleTokenAccepts;
        outBuffer[19] = SoakOffPumpResumes;
        outBuffer[20] = SoakDuringFreeResumes;
        outBuffer[21] = SoakCurrentGenSignalHits;
        outBuffer[22] = GodotCSX.Stage0.Stage16SoakHarness.PostGcAliveWeakRefs;
        outBuffer[23] = GodotCSX.Stage0.Stage16SoakHarness.PostGcTotalWeakRefs;
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static unsafe void GetStage16SoakAsyncSnapshot(long* outBuffer, int count)
    {
        GodotCSX.Stage0.Stage16SoakHarness.FillAsyncSnapshot(outBuffer, count);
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
            ulong id = ++_nextLifetimeInstanceId;
            uint gen = ++_nextLifetimeGeneration;
            instance.BindLifetime(handle, id, gen);
            ScriptInstances.Add(handle, new ManagedScriptEntry(scriptId, instance, id, gen, owner));
            _activeGcHandleCount++;
            return handle;
        }
        catch (Exception error) { Console.Error.WriteLine($"GODOTCSX_SCRIPT_CREATE=FAIL {error}"); return 0; }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static unsafe byte SetScriptProperty(nint data, int property, int valueKind, long intValue, double floatValue, float* vec4, byte* text, int length)
    {
        try
        {
            if (!ScriptInstances.TryGetValue(data, out var entry)) return 0;
            if (FaultInjectionEnabled && _armSetPropertyFault)
            {
                _armSetPropertyFault = false;
                throw new InvalidOperationException("stage15-boundary-set-fault");
            }
            return GodotCSX.Stage0.ScriptExports.Set(entry.ScriptId, entry.Instance, property, valueKind, intValue, floatValue, vec4, text, length);
        }
        catch (Exception error)
        {
            if (FaultInjectionEnabled)
            {
                ReportExpectedBoundaryFault("script_set", error, "stage15-boundary-set-fault", "0");
            }
            else
            {
                Console.Error.WriteLine($"GODOTCSX_SCRIPT_SET=FAIL {error}");
            }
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
        catch (Exception error)
        {
            if (FaultInjectionEnabled)
            {
                ReportExpectedBoundaryFault("script_call", error, "stage15-boundary-process-fault", "0");
            }
            else
            {
                Console.Error.WriteLine($"GODOTCSX_SCRIPT_CALL=FAIL {error}");
            }
            return 0;
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static void NotifyScriptInstance(nint data, int notification, byte reversed)
    {
        try { if (ScriptInstances.TryGetValue(data, out var entry)) entry.Instance._Notification(notification); }
        catch (Exception error)
        {
            if (FaultInjectionEnabled)
            {
                ReportExpectedBoundaryFault("script_notification", error, "stage15-boundary-notify-fault", "void_caught");
            }
            else
            {
                Console.Error.WriteLine($"GODOTCSX_SCRIPT_NOTIFICATION=FAIL {error}");
            }
        }
    }

    private static void ReportSingleDisposeException(Godot.NodeScript instance, string phase, Exception error)
    {
        Action<Godot.NodeScript, Exception>? observer = DisposeBoundaryObserver;
        if (observer != null)
        {
            try
            {
                observer(instance, error);
                return;
            }
            catch (Exception observerError)
            {
                Console.Error.WriteLine(
                    $"GODOTCSX_SCRIPT_DISPOSE_OBSERVER=FAIL phase={phase} observer_type={observerError.GetType().FullName} observer_message={observerError.Message} original_type={error.GetType().FullName} original_message={error.Message}\nObserverError: {observerError}\nOriginalError: {error}");
                return;
            }
        }
        Console.Error.WriteLine(
            $"GODOTCSX_SCRIPT_DISPOSE=FAIL phase={phase} type={error.GetType().FullName} source={error.Source ?? string.Empty} message={error.Message}\n{error}");
    }

    private static void ReportDisposeBoundaryException(Godot.NodeScript instance, string phase, Exception error)
    {
        if (error is AggregateException agg)
        {
            AggregateException flat = agg.Flatten();
            for (int i = 0; i < flat.InnerExceptions.Count; i++)
            {
                ReportSingleDisposeException(instance, phase, flat.InnerExceptions[i]);
            }
            return;
        }
        ReportSingleDisposeException(instance, phase, error);
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]
    public static void FreeScriptInstance(nint data)
    {
        bool removedEntry = false;
        bool isStage15Probe = false;
        bool prevFreeing = IsFreeingScriptInstance;
        IsFreeingScriptInstance = true;
        try
        {
            if (data == 0 || !ScriptInstances.Remove(data, out var removed))
                throw new InvalidOperationException("Missing or already released script instance.");
            removedEntry = true;
            Godot.NodeScript instance = removed.Instance;
            isStage15Probe = instance is GodotCSX.Stage0.CollectibleNode col && col.ProbeRole != 0;
            if (ReferenceEquals(instance, ActivePlayerScript)) ActivePlayerScript = null;
            if (ReferenceEquals(instance, ActiveHudScript)) ActiveHudScript = null;
            if (ReferenceEquals(instance, ActiveGameStateScript)) ActiveGameStateScript = null;
            if (ReferenceEquals(instance, ActiveSoakSceneBRoot)) ActiveSoakSceneBRoot = null;
            if (ReferenceEquals(instance, LastCreatedProbeCollectible)) LastCreatedProbeCollectible = null;

            // Step 1: Non-overridable internal disposal (all native wrapper handles zeroed, DestroyCancellationToken canceled).
            // Exceptions from DestroyCancellationToken.Register callbacks are preserved and reported via the release boundary
            // while still allowing all sibling callbacks, OnDisposing(), and GCHandle.Free() to complete.
            Exception? destroyCancelError = instance.MarkDisposed();
            if (destroyCancelError != null)
            {
                ReportDisposeBoundaryException(instance, "destroy_cancel", destroyCancelError);
            }

            // Step 2: Optional user cleanup hook runs strictly AFTER internal disposal inside an isolated catch
            // so user exceptions never bypass GCHandle.Free() or cross the [UnmanagedCallersOnly] boundary.
            try
            {
                instance.InvokeUserDisposingHook();
            }
            catch (Exception userError)
            {
                ReportDisposeBoundaryException(instance, "on_disposing", userError);
            }
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"GODOTCSX_CHECK_SCRIPT_FREE=FAIL {error}");
        }
        finally
        {
            IsFreeingScriptInstance = prevFreeing;
            if (removedEntry)
            {
                try
                {
                    ((GCHandle)data).Free();
                    _activeGcHandleCount--;
                    _totalScriptFreeCount++;
                    if (!ScriptBenchmarkEnabled && !FaultInjectionEnabled && !SceneSoakEnabled && !isStage15Probe)
                        Console.WriteLine("GODOTCSX_CHECK_SCRIPT_FREE=PASS");
                }
                catch (Exception freeError)
                {
                    Console.Error.WriteLine($"GODOTCSX_CHECK_SCRIPT_FREE=FAIL {freeError}");
                }
            }
        }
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
