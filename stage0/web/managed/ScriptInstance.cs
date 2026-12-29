#nullable enable
using System;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;

namespace Godot;

public readonly struct NodeLifetimeToken
{
    public readonly nint GcHandle;
    public readonly nint NativeOwner;
    public readonly ulong InstanceId;
    public readonly uint Generation;

    public NodeLifetimeToken(nint gcHandle, nint nativeOwner, ulong instanceId, uint generation)
    {
        GcHandle = gcHandle;
        NativeOwner = nativeOwner;
        InstanceId = instanceId;
        Generation = generation;
    }

    public bool IsEmpty => GcHandle == 0 || NativeOwner == 0 || InstanceId == 0 || Generation == 0;
}

public sealed class MainLoopGate
{
    internal sealed class GateWaiter
    {
        public readonly TaskCompletionSource<int> Tcs = new();
        public CancellationTokenRegistration Registration;
        public bool HasRegistration;
        public int Settled; // 0 = pending, 1 = settled
    }

    private static long _nextGateId;
    private readonly List<GateWaiter> _waiters = new();
    private int _state; // 0 = pending, 1 = release-scheduled, 2 = cancel-requested, 3 = settled-result, 4 = settled-canceled
    private int _releaseValue;
    private CancellationToken _cancelToken;
    private bool _tracked;

    public long GateId { get; }

    internal MainLoopGate()
    {
        GateId = Interlocked.Increment(ref _nextGateId);
        _tracked = true;
        MainLoopScheduler.RegisterGate();
    }

    // Usage contract: each awaiting script/method MUST call WaitAsync(...) independently on the shared MainLoopGate
    // rather than sharing one returned Task<int> across multiple awaiters. Each suspended WaitAsync call receives its
    // own TaskCompletionSource<int> so every continuation executes synchronously on the main-loop thread inside Pump.
    public Task<int> WaitAsync(CancellationToken cancellationToken = default)
    {
        int curState = Volatile.Read(ref _state);
        if (cancellationToken.IsCancellationRequested)
        {
            // Already settled gate: return an independent canceled task without touching settled waiters.
            if (curState >= 3)
            {
                return Task.FromCanceled<int>(cancellationToken);
            }
            // If another waiter is already suspended on this shared gate (or cancellation is already queued for Pump),
            // NEVER complete synchronously on the caller's stack (e.g., inside FreeScriptInstance or a cancel callback):
            // enqueue a per-waiter TCS and defer settlement strictly into godot_main_loop_pump.
            if (_waiters.Count > 0 || curState == 2)
            {
                GateWaiter lateWaiter = new();
                _waiters.Add(lateWaiter);
                MainLoopScheduler.RegisterGateWaiter();
                ScheduleCancel(cancellationToken);
                return lateWaiter.Tcs.Task;
            }
            // Independent pre-canceled gate with no other waiters completes immediately without artificial delay.
            TryCompleteCanceledImmediate(cancellationToken);
            return Task.FromCanceled<int>(cancellationToken);
        }

        if (curState == 3)
        {
            return Task.FromResult(_releaseValue);
        }
        if (curState == 4)
        {
            return Task.FromCanceled<int>(_cancelToken);
        }

        GateWaiter waiter = new();
        _waiters.Add(waiter);
        MainLoopScheduler.RegisterGateWaiter();
        if (cancellationToken.CanBeCanceled)
        {
            MainLoopScheduler.RegisterGateWaiterCancellation(this, waiter, cancellationToken);
        }
        return waiter.Tcs.Task;
    }

    public void ReleaseNextFrame(int value = 1)
    {
        if (Interlocked.CompareExchange(ref _state, 1, 0) != 0) return;
        _releaseValue = value;
        MainLoopScheduler.ScheduleNextFrameCallback(CompleteReleaseOnMainLoop);
    }

    private void CompleteReleaseOnMainLoop()
    {
        // If cancellation arrived before committing the result, cancellation wins.
        if (Volatile.Read(ref _state) != 1) return;
        if (Interlocked.CompareExchange(ref _state, 3, 1) != 1) return;
        Untrack();
        DispatchWaiters(canceled: false);
    }

    internal void ScheduleCancel(CancellationToken token)
    {
        while (true)
        {
            int cur = Volatile.Read(ref _state);
            if (cur >= 2) return; // already cancel-requested or settled
            if (Interlocked.CompareExchange(ref _state, 2, cur) == cur)
            {
                _cancelToken = token;
                MainLoopScheduler.EnqueueCancellation(CompleteCancelOnMainLoop);
                return;
            }
        }
    }

    private void CompleteCancelOnMainLoop()
    {
        if (Interlocked.CompareExchange(ref _state, 4, 2) != 2) return;
        Untrack();
        DispatchWaiters(canceled: true);
    }

    private void TryCompleteCanceledImmediate(CancellationToken token)
    {
        while (true)
        {
            int cur = Volatile.Read(ref _state);
            if (cur >= 3) return;
            if (Interlocked.CompareExchange(ref _state, 4, cur) == cur)
            {
                _cancelToken = token;
                Untrack();
                return;
            }
        }
    }

    private void DispatchWaiters(bool canceled)
    {
        if (_waiters.Count == 0) return;
        // Detach snapshot before resuming any continuation so re-entrant calls cannot mutate _waiters.
        GateWaiter[] snapshot = _waiters.ToArray();
        _waiters.Clear();
        for (int i = 0; i < snapshot.Length; i++)
        {
            MainLoopScheduler.DisposeGateWaiterRegistration(snapshot[i]);
        }
        for (int i = 0; i < snapshot.Length; i++)
        {
            GateWaiter w = snapshot[i];
            if (Interlocked.CompareExchange(ref w.Settled, 1, 0) != 0) continue;
            MainLoopScheduler.UnregisterGateWaiter();
            if (canceled)
            {
                w.Tcs.TrySetCanceled(_cancelToken);
            }
            else
            {
                w.Tcs.TrySetResult(_releaseValue);
            }
        }
    }

    internal void Untrack()
    {
        if (_tracked)
        {
            _tracked = false;
            MainLoopScheduler.UnregisterGate();
        }
    }

    internal static void SetWaiterRegistration(GateWaiter waiter, CancellationTokenRegistration reg)
    {
        waiter.HasRegistration = true;
        waiter.Registration = reg;
    }

    internal static bool TakeWaiterRegistration(GateWaiter waiter, out CancellationTokenRegistration reg)
    {
        if (!waiter.HasRegistration)
        {
            reg = default;
            return false;
        }
        waiter.HasRegistration = false;
        reg = waiter.Registration;
        waiter.Registration = default;
        return true;
    }
}

public static class MainLoopScheduler
{
    private const int NormalCallbackCapPerPump = 128;
    private const int FollowUpCallbackCapPerPump = 256;

    private sealed class FrameWaiter
    {
        public readonly long TargetFrame;
        public readonly CancellationToken Token;
        public readonly TaskCompletionSource<long> Tcs = new();
        public CancellationTokenRegistration Registration;
        public bool HasRegistration;
        public int State; // 0 = pending, 1 = cancel-requested, 2 = settled

        public FrameWaiter(long targetFrame, CancellationToken token)
        {
            TargetFrame = targetFrame;
            Token = token;
        }
    }

    private sealed class DelayedCallback
    {
        public readonly long TargetFrame;
        public readonly Action Callback;

        public DelayedCallback(long targetFrame, Action callback)
        {
            TargetFrame = targetFrame;
            Callback = callback;
        }
    }

    private static readonly List<FrameWaiter> _frameWaiters = new();
    private static readonly Queue<Action> _queuedCallbacks = new();
    private static readonly Queue<Action> _pendingCancellations = new();
    private static readonly List<DelayedCallback> _delayedCallbacks = new();
    private static readonly CancellationTokenSource _alreadyCanceledCts;

    private static int _activeGateCount;
    private static int _activeGateWaiterCount;
    private static int _activeCtsRegistrations;
    private static int _pendingTrackedTasks;
    private static int _unobservedTaskExceptions;
    private static int _peakPendingTasks;
    private static int _peakFrameWaiters;
    private static int _peakGateWaiters;
    private static int _peakGateWaiterCount;
    private static int _peakCtsRegistrations;
    private static bool _unobservedHookInstalled;

    static MainLoopScheduler()
    {
        _alreadyCanceledCts = new CancellationTokenSource();
        _alreadyCanceledCts.Cancel();
        EnsureUnobservedExceptionHook();
    }

    public static CancellationToken AlreadyCanceledToken => _alreadyCanceledCts.Token;
    public static long CurrentFrame { get; private set; }
    public static bool IsInMainLoopPump { get; private set; }
    public static string CurrentDispatchContext => IsInMainLoopPump ? "godot_main_loop_pump" : "outside_main_loop";
    public static int PendingFrameWaiters => _frameWaiters.Count;
    public static int PendingGateCount => _activeGateCount;
    public static int PendingGateWaiterCount => _activeGateWaiterCount;
    public static int PendingGateWaiters => _activeGateCount;
    public static int PendingMainLoopCallbacks => _queuedCallbacks.Count + _delayedCallbacks.Count;
    public static int PendingCancellations => _pendingCancellations.Count;
    public static int ActiveCtsRegistrations => _activeCtsRegistrations;
    public static int PendingTrackedTasks => _pendingTrackedTasks;
    public static int UnobservedTaskExceptionCount => _unobservedTaskExceptions;
    public static int PeakPendingTasks => _peakPendingTasks;
    public static int PeakFrameWaiters => _peakFrameWaiters;
    public static int PeakGateWaiters => _peakGateWaiters;
    public static int PeakGateWaiterCount => _peakGateWaiterCount;
    public static int PeakCtsRegistrations => _peakCtsRegistrations;

    public static void EnsureUnobservedExceptionHook()
    {
        if (_unobservedHookInstalled) return;
        _unobservedHookInstalled = true;
        TaskScheduler.UnobservedTaskException += (_, args) =>
        {
            Interlocked.Increment(ref _unobservedTaskExceptions);
            Console.Error.WriteLine($"GODOTCSX_UNOBSERVED_TASK_EXCEPTION=FAIL {args.Exception}");
            args.SetObserved();
        };
    }

    public static void ResetPeakCounters()
    {
        _peakPendingTasks = _pendingTrackedTasks;
        _peakFrameWaiters = _frameWaiters.Count;
        _peakGateWaiters = _activeGateCount;
        _peakGateWaiterCount = _activeGateWaiterCount;
        _peakCtsRegistrations = _activeCtsRegistrations;
    }

    internal static void RegisterGate()
    {
        int count = Interlocked.Increment(ref _activeGateCount);
        if (count > _peakGateWaiters) _peakGateWaiters = count;
    }

    internal static void UnregisterGate()
    {
        Interlocked.Decrement(ref _activeGateCount);
    }

    internal static void RegisterGateWaiter()
    {
        int count = Interlocked.Increment(ref _activeGateWaiterCount);
        if (count > _peakGateWaiterCount) _peakGateWaiterCount = count;
    }

    internal static void UnregisterGateWaiter()
    {
        Interlocked.Decrement(ref _activeGateWaiterCount);
    }

    internal static void RegisterGateWaiterCancellation(MainLoopGate gate, MainLoopGate.GateWaiter waiter, CancellationToken cancellationToken)
    {
        int regCount = Interlocked.Increment(ref _activeCtsRegistrations);
        if (regCount > _peakCtsRegistrations) _peakCtsRegistrations = regCount;
        CancellationTokenRegistration reg = cancellationToken.Register(() =>
        {
            gate.ScheduleCancel(cancellationToken);
        });
        MainLoopGate.SetWaiterRegistration(waiter, reg);
    }

    internal static void DisposeGateWaiterRegistration(MainLoopGate.GateWaiter waiter)
    {
        if (MainLoopGate.TakeWaiterRegistration(waiter, out CancellationTokenRegistration reg))
        {
            try { reg.Dispose(); } catch { }
            Interlocked.Decrement(ref _activeCtsRegistrations);
        }
    }

    public static MainLoopGate CreateGate() => new();

    public static Task<long> WaitFramesAsync(int frameCount, CancellationToken cancellationToken = default)
    {
        if (frameCount < 1) frameCount = 1;
        if (cancellationToken.IsCancellationRequested)
        {
            return Task.FromCanceled<long>(cancellationToken);
        }

        FrameWaiter waiter = new(CurrentFrame + frameCount, cancellationToken);
        if (cancellationToken.CanBeCanceled)
        {
            int regCount = Interlocked.Increment(ref _activeCtsRegistrations);
            if (regCount > _peakCtsRegistrations) _peakCtsRegistrations = regCount;
            waiter.HasRegistration = true;
            waiter.Registration = cancellationToken.Register(() =>
            {
                RequestWaiterCancellation(waiter);
            });
        }
        _frameWaiters.Add(waiter);
        if (_frameWaiters.Count > _peakFrameWaiters) _peakFrameWaiters = _frameWaiters.Count;
        return waiter.Tcs.Task;
    }

    internal static void EnqueueCancellation(Action cancelAction)
    {
        if (cancelAction == null) return;
        _pendingCancellations.Enqueue(cancelAction);
    }

    private static void RequestWaiterCancellation(FrameWaiter waiter)
    {
        // Mark cancel-requested immediately so no due settlement can outrun this cancel,
        // while keeping continuation execution strictly inside godot_main_loop_pump.
        if (Interlocked.CompareExchange(ref waiter.State, 1, 0) != 0) return;
        _pendingCancellations.Enqueue(() => SettleWaiterCanceled(waiter));
    }

    public static void PostToMainLoop(Action callback)
    {
        if (callback == null) return;
        _queuedCallbacks.Enqueue(callback);
    }

    public static void ScheduleNextFrameCallback(Action callback)
    {
        if (callback == null) return;
        _delayedCallbacks.Add(new DelayedCallback(CurrentFrame + 1, callback));
    }

    internal static Action<Exception, Exception>? TrackedTaskObserverErrorHook { get; set; }

    public static void TrackTask(Task task, Action<Exception>? onFault = null)
    {
        if (task == null) return;
        int pending = Interlocked.Increment(ref _pendingTrackedTasks);
        if (pending > _peakPendingTasks) _peakPendingTasks = pending;
        _ = ObserveTrackedAsync(task, onFault);
    }

    private static void ReportTrackedFault(Exception originalFault, Action<Exception>? onFault)
    {
        if (onFault != null)
        {
            try
            {
                onFault(originalFault);
            }
            catch (Exception observerError)
            {
                Action<Exception, Exception>? hook = TrackedTaskObserverErrorHook;
                if (hook != null)
                {
                    try
                    {
                        hook(observerError, originalFault);
                        return;
                    }
                    catch (Exception hookError)
                    {
                        Console.Error.WriteLine($"GODOTCSX_TRACKED_TASK_OBSERVER_HOOK=FAIL {hookError}");
                    }
                }
                Console.Error.WriteLine(
                    $"GODOTCSX_TRACKED_TASK_OBSERVER=FAIL observer_type={observerError.GetType().FullName} observer_message={observerError.Message} original_type={originalFault.GetType().FullName} original_message={originalFault.Message}\nObserverError: {observerError}\nOriginalFault: {originalFault}");
            }
        }
        else
        {
            Console.Error.WriteLine(
                $"GODOTCSX_TRACKED_TASK=FAIL type={originalFault.GetType().FullName} source={originalFault.Source ?? string.Empty} message={originalFault.Message}\n{originalFault}");
        }
    }

    private static async Task ObserveTrackedAsync(Task task, Action<Exception>? onFault)
    {
        try
        {
            try
            {
                await task;
            }
            catch (Exception caught)
            {
                // Classify strictly by terminal Task state: Task.FromException(new OperationCanceledException(...))
                // has Status == Faulted (IsCanceled == false) and MUST be reported as a fault, not swallowed as cancel!
                if (task.IsCanceled)
                {
                    // True observed cancellation.
                }
                else if (task.IsFaulted)
                {
                    AggregateException? agg = task.Exception;
                    Exception primary = (agg != null && agg.InnerExceptions.Count == 1)
                        ? agg.InnerExceptions[0]
                        : (Exception?)agg ?? caught;
                    ReportTrackedFault(primary, onFault);
                }
                else
                {
                    ReportTrackedFault(caught, onFault);
                }
            }
        }
        catch (Exception unexpected)
        {
            Console.Error.WriteLine($"GODOTCSX_TRACKED_TASK_INTERNAL=FAIL {unexpected}");
        }
        finally
        {
            Interlocked.Decrement(ref _pendingTrackedTasks);
        }
    }

    public static Exception? CancelAndDisposeCts(CancellationTokenSource? cts)
    {
        if (cts == null) return null;
        Exception? cancelError = null;
        try
        {
            if (!cts.IsCancellationRequested)
            {
                // throwOnFirstException: false ensures all remaining callbacks and internal cancellations still run.
                cts.Cancel(throwOnFirstException: false);
            }
        }
        catch (Exception ex)
        {
            cancelError = ex;
        }
        finally
        {
            try
            {
                cts.Dispose();
            }
            catch (Exception disposeEx)
            {
                cancelError = cancelError == null ? disposeEx : new AggregateException(cancelError, disposeEx);
            }
        }
        return cancelError;
    }

    private static void DisposeWaiterRegistration(FrameWaiter waiter)
    {
        if (!waiter.HasRegistration) return;
        waiter.HasRegistration = false;
        try { waiter.Registration.Dispose(); } catch { }
        Interlocked.Decrement(ref _activeCtsRegistrations);
    }

    private static void SettleWaiterCanceled(FrameWaiter waiter)
    {
        int prev = Volatile.Read(ref waiter.State);
        if (prev == 2) return;
        if (Interlocked.CompareExchange(ref waiter.State, 2, prev) != prev) return;
        _frameWaiters.Remove(waiter);
        DisposeWaiterRegistration(waiter);
        waiter.Tcs.TrySetCanceled(waiter.Token);
    }

    private static void DrainPendingCancellations(ref int cancelGuard)
    {
        // Always prioritize cancellations ahead of normal callbacks and waiter results,
        // with a re-entrancy guard to prevent unbounded synchronous recursion.
        while (_pendingCancellations.Count > 0 && cancelGuard < 1024)
        {
            cancelGuard++;
            Action cb = _pendingCancellations.Dequeue();
            cb();
        }
    }

    public static void Pump(long frame)
    {
        CurrentFrame = frame;
        // Fast zero-allocation exit when no async work is pending (steady-state 1,000-node frames).
        if (_frameWaiters.Count == 0 && _queuedCallbacks.Count == 0 && _delayedCallbacks.Count == 0 && _pendingCancellations.Count == 0)
        {
            return;
        }

        IsInMainLoopPump = true;
        try
        {
            int cancelGuard = 0;

            // 0. Drain any cancellations requested before Pump (never starved behind normal 128-item callback cap).
            DrainPendingCancellations(ref cancelGuard);

            // 1. Move delayed callbacks due on this or earlier frames into the normal callback queue.
            if (_delayedCallbacks.Count > 0)
            {
                for (int i = _delayedCallbacks.Count - 1; i >= 0; i--)
                {
                    if (_delayedCallbacks[i].TargetFrame <= frame)
                    {
                        Action cb = _delayedCallbacks[i].Callback;
                        _delayedCallbacks.RemoveAt(i);
                        _queuedCallbacks.Enqueue(cb);
                    }
                }
            }

            // 2. Drain normal posted callbacks (keep 128-per-tick cap for re-entrancy/throttling).
            int guard = 0;
            while (_queuedCallbacks.Count > 0 && guard < NormalCallbackCapPerPump)
            {
                guard++;
                Action cb = _queuedCallbacks.Dequeue();
                cb();
                if (_pendingCancellations.Count > 0)
                {
                    DrainPendingCancellations(ref cancelGuard);
                }
            }

            // 3. Collect due frame waiters WITHOUT pre-marking them settled, and check cancellation right before
            //    committing each individual waiter so an earlier same-frame continuation can still cancel a later one.
            DrainPendingCancellations(ref cancelGuard);
            if (_frameWaiters.Count > 0)
            {
                List<FrameWaiter>? due = null;
                for (int i = 0; i < _frameWaiters.Count; i++)
                {
                    FrameWaiter w = _frameWaiters[i];
                    if (Volatile.Read(ref w.State) == 2)
                    {
                        continue;
                    }
                    if (w.TargetFrame <= frame)
                    {
                        due ??= new List<FrameWaiter>(4);
                        due.Add(w);
                    }
                }
                if (due != null)
                {
                    for (int i = 0; i < due.Count; i++)
                    {
                        DrainPendingCancellations(ref cancelGuard);
                        FrameWaiter w = due[i];
                        int curState = Volatile.Read(ref w.State);
                        if (curState == 2)
                        {
                            continue;
                        }
                        if (curState == 1 || w.Token.IsCancellationRequested)
                        {
                            SettleWaiterCanceled(w);
                            continue;
                        }
                        if (Interlocked.CompareExchange(ref w.State, 2, 0) != 0)
                        {
                            if (Volatile.Read(ref w.State) == 1)
                            {
                                SettleWaiterCanceled(w);
                            }
                            continue;
                        }
                        _frameWaiters.Remove(w);
                        DisposeWaiterRegistration(w);
                        w.Tcs.TrySetResult(frame);
                    }
                }
                // Compact any settled waiters that remained.
                for (int i = _frameWaiters.Count - 1; i >= 0; i--)
                {
                    if (Volatile.Read(ref _frameWaiters[i].State) == 2)
                    {
                        _frameWaiters.RemoveAt(i);
                    }
                }
            }

            // 4. Drain any cancellations or immediate main-loop follow-ups queued by resumed continuations.
            DrainPendingCancellations(ref cancelGuard);
            while (_queuedCallbacks.Count > 0 && guard < FollowUpCallbackCapPerPump)
            {
                guard++;
                Action cb = _queuedCallbacks.Dequeue();
                cb();
                if (_pendingCancellations.Count > 0)
                {
                    DrainPendingCancellations(ref cancelGuard);
                }
            }
            DrainPendingCancellations(ref cancelGuard);
        }
        finally
        {
            IsInMainLoopPump = false;
        }
    }
}

public enum PointerPhase
{
    Start = 0,
    End = 1,
    Move = 2,
    Cancel = 3,
}

public readonly struct PointerInputEvent
{
    public readonly PointerPhase Phase;
    public readonly int PointerId;
    public readonly Vector2 Position;

    public PointerInputEvent(PointerPhase phase, int pointerId, Vector2 position)
    {
        Phase = phase;
        PointerId = pointerId;
        Position = position;
    }
}

public static class PointerInputDispatcher
{
    private static readonly List<NodeScript?> _listeners = new();
    private static int _dispatchDepth;
    private static bool _needsCompact;

    public static int ListenerCount
    {
        get
        {
            int count = 0;
            for (int i = 0; i < _listeners.Count; i++)
            {
                if (_listeners[i] != null) count++;
            }
            return count;
        }
    }

    public static void Register(NodeScript script)
    {
        if (script == null || script.IsDisposed) return;
        for (int i = 0; i < _listeners.Count; i++)
        {
            if (ReferenceEquals(_listeners[i], script)) return;
        }
        _listeners.Add(script);
    }

    public static void Unregister(NodeScript script)
    {
        if (script == null) return;
        for (int i = _listeners.Count - 1; i >= 0; i--)
        {
            if (ReferenceEquals(_listeners[i], script))
            {
                if (_dispatchDepth > 0)
                {
                    _listeners[i] = null;
                    _needsCompact = true;
                }
                else
                {
                    _listeners.RemoveAt(i);
                }
            }
        }
    }

    private static void Compact()
    {
        int write = 0;
        for (int read = 0; read < _listeners.Count; read++)
        {
            NodeScript? item = _listeners[read];
            if (item != null)
            {
                if (write != read) _listeners[write] = item;
                write++;
            }
        }
        if (write < _listeners.Count)
        {
            _listeners.RemoveRange(write, _listeners.Count - write);
        }
        _needsCompact = false;
    }

    internal static void EndDispatchIfNeeded(int targetDepth)
    {
        if (_dispatchDepth > targetDepth)
        {
            _dispatchDepth = targetDepth;
        }
        if (_dispatchDepth == 0 && _needsCompact)
        {
            Compact();
        }
    }

    internal static int CurrentDispatchDepth => _dispatchDepth;

    // Zero-allocation steady-state & re-entrancy-safe dispatch:
    // self/sibling Unregister during callback nulls slots instead of RemoveAt-shifting indices.
    public static void Dispatch(int phase, int pointerId, double x, double y)
    {
        int count = _listeners.Count;
        if (count == 0) return;
        PointerInputEvent ev = new((PointerPhase)phase, pointerId, new Vector2((float)x, (float)y));
        _dispatchDepth++;
        for (int i = 0; i < count; i++)
        {
            NodeScript? listener = _listeners[i];
            if (listener != null && !listener.IsDisposed)
            {
                listener._OnPointerInput(ev);
            }
        }
        _dispatchDepth--;
        if (_dispatchDepth == 0 && _needsCompact)
        {
            Compact();
        }
    }
}

public static class AppLifecycleDispatcher
{
    private static readonly List<NodeScript?> _listeners = new();
    private static int _dispatchDepth;
    private static bool _needsCompact;

    public static int ListenerCount
    {
        get
        {
            int count = 0;
            for (int i = 0; i < _listeners.Count; i++)
            {
                if (_listeners[i] != null) count++;
            }
            return count;
        }
    }

    public static void Register(NodeScript script)
    {
        if (script == null || script.IsDisposed) return;
        for (int i = 0; i < _listeners.Count; i++)
        {
            if (ReferenceEquals(_listeners[i], script)) return;
        }
        _listeners.Add(script);
    }

    public static void Unregister(NodeScript script)
    {
        if (script == null) return;
        for (int i = _listeners.Count - 1; i >= 0; i--)
        {
            if (ReferenceEquals(_listeners[i], script))
            {
                if (_dispatchDepth > 0)
                {
                    _listeners[i] = null;
                    _needsCompact = true;
                }
                else
                {
                    _listeners.RemoveAt(i);
                }
            }
        }
    }

    private static void Compact()
    {
        int write = 0;
        for (int read = 0; read < _listeners.Count; read++)
        {
            NodeScript? item = _listeners[read];
            if (item != null)
            {
                if (write != read) _listeners[write] = item;
                write++;
            }
        }
        if (write < _listeners.Count)
        {
            _listeners.RemoveRange(write, _listeners.Count - write);
        }
        _needsCompact = false;
    }

    internal static void EndDispatchIfNeeded(int targetDepth)
    {
        if (_dispatchDepth > targetDepth)
        {
            _dispatchDepth = targetDepth;
        }
        if (_dispatchDepth == 0 && _needsCompact)
        {
            Compact();
        }
    }

    internal static int CurrentDispatchDepth => _dispatchDepth;

    // Zero-allocation steady-state & re-entrancy-safe app lifecycle dispatch (wx.onHide/onShow & window focus).
    public static void Dispatch(bool paused)
    {
        int count = _listeners.Count;
        if (count == 0) return;
        _dispatchDepth++;
        for (int i = 0; i < count; i++)
        {
            NodeScript? listener = _listeners[i];
            if (listener != null && !listener.IsDisposed)
            {
                listener._OnAppLifecycle(paused);
            }
        }
        _dispatchDepth--;
        if (_dispatchDepth == 0 && _needsCompact)
        {
            Compact();
        }
    }
}

public abstract class NodeScript
{
    private readonly Node _node;
    private readonly GodotObject? _typedWrapper;
    private nint _nativeOwner;
    private nint _gcHandle;
    private ulong _instanceId;
    private uint _generation;
    private bool _isDisposed;
    private CancellationTokenSource? _destroyCts;

    protected NodeScript(nint owner)
        : this(owner, null)
    {
    }

    private protected NodeScript(nint owner, GodotObject? typedWrapper)
    {
        _nativeOwner = owner;
        _node = new Node(new NodeHandle(owner));
        _typedWrapper = typedWrapper;
    }

    private protected GodotObject? TypedWrapper => _typedWrapper;

    internal void BindLifetime(nint gcHandle, ulong instanceId, uint generation)
    {
        _gcHandle = gcHandle;
        _instanceId = instanceId;
        _generation = generation;
        _isDisposed = false;
    }

    // Non-overridable internal disposal: invalidates all native wrapper handles and cancels DestroyCancellationToken.
    // Derived user scripts CANNOT override or throw inside internal handle invalidation.
    // Returns any exception thrown by DestroyCancellationToken.Register callbacks for boundary reporting.
    internal Exception? MarkDisposed()
    {
        if (_isDisposed) return null;
        _isDisposed = true;
        PointerInputDispatcher.Unregister(this);
        AppLifecycleDispatcher.Unregister(this);
        _nativeOwner = 0;
        _gcHandle = 0;
        _node.InvalidateHandle();
        _typedWrapper?.InvalidateHandle();
        CancellationTokenSource? cts = _destroyCts;
        _destroyCts = null;
        return cts != null ? MainLoopScheduler.CancelAndDisposeCts(cts) : null;
    }

    // Invoked strictly AFTER MarkDisposed() inside FreeScriptInstance's isolated boundary catch.
    internal void InvokeUserDisposingHook() => OnDisposing();

    protected virtual void OnDisposing() { }

    public ulong LifetimeInstanceId => _instanceId;
    public uint LifetimeGeneration => _generation;
    public nint NativeOwnerAddress => _nativeOwner;
    public nint ManagedGcHandle => _gcHandle;
    public bool IsDisposed => _isDisposed;

    public NodeLifetimeToken CaptureLifetime() => new(_gcHandle, _nativeOwner, _instanceId, _generation);

    public bool IsAliveFor(NodeLifetimeToken token) =>
        !_isDisposed && _nativeOwner != 0 && _gcHandle != 0 &&
        _instanceId == token.InstanceId && _generation == token.Generation &&
        _gcHandle == token.GcHandle && _nativeOwner == token.NativeOwner;

    public CancellationToken DestroyCancellationToken =>
        _isDisposed ? MainLoopScheduler.AlreadyCanceledToken : (_destroyCts ??= new CancellationTokenSource()).Token;

    protected Task<long> WaitFramesAsync(int frameCount, CancellationToken cancellationToken = default) =>
        MainLoopScheduler.WaitFramesAsync(frameCount, cancellationToken);

    protected string GetName() => _node.GetName();
    protected bool IsInsideTree() => _node.IsInsideTree();
    protected int GetChildCount() => _node.GetChildCount();
    protected Node? GetChild(int idx, bool includeInternal = false) => _node.GetChild(idx, includeInternal);
    protected Node? GetNodeOrNull(string path) => _node.GetNodeOrNull(path);
    protected bool HasNode(string path) => _node.HasNode(path);
    protected void SetProcess(bool enable) => _node.SetProcess(enable);
    protected bool IsProcessing() => _node.IsProcessing();
    protected bool IsQueuedForDeletion() => _node.IsQueuedForDeletion();
    protected Node? GetParent() => _node.GetParent();
    protected void AddChild(Node child) => _node.AddChild(child);
    protected void RemoveChild(Node child) => _node.RemoveChild(child);
    protected void QueueFree() => _node.QueueFree();
    protected void AddUserSignal(string signal) => _node.AddUserSignal(signal);
    protected Error ConnectSignal(string signal, Callable callable) => _node.SignalConnect(signal, callable);
    protected bool IsSignalConnected(string signal, Callable callable) => _node.IsConnected(signal, callable);
    protected void DisconnectSignal(string signal, Callable callable) => _node.Disconnect(signal, callable);
    protected Error EmitSignal(string signal) => _node.SignalEmit(signal);
    protected Error ConnectNodeSignal(Node target, string signal, Callable callable) => target.SignalConnect(signal, callable);
    protected bool IsNodeSignalConnected(Node target, string signal, Callable callable) => target.IsConnected(signal, callable);
    protected void DisconnectNodeSignal(Node target, string signal, Callable callable) => target.Disconnect(signal, callable);

    protected CanvasItem? GetCanvasItem(string path) => _node.GetCanvasItem(path);
    protected Node2D? GetNode2D(string path) => _node.GetNode2D(path);
    protected Control? GetControl(string path) => _node.GetControl(path);
    protected BaseButton? GetBaseButton(string path) => _node.GetBaseButton(path);
    protected Range? GetRange(string path) => _node.GetRange(path);
    protected Label? GetLabel(string path) => _node.GetLabel(path);
    protected Button? GetButton(string path) => _node.GetButton(path);
    protected TextureButton? GetTextureButton(string path) => _node.GetTextureButton(path);
    protected TextureRect? GetTextureRect(string path) => _node.GetTextureRect(path);
    protected ColorRect? GetColorRect(string path) => _node.GetColorRect(path);
    protected ProgressBar? GetProgressBar(string path) => _node.GetProgressBar(path);
    protected HSlider? GetHSlider(string path) => _node.GetHSlider(path);
    protected CheckBox? GetCheckBox(string path) => _node.GetCheckBox(path);
    protected Panel? GetPanel(string path) => _node.GetPanel(path);
    protected Sprite2D? GetSprite2D(string path) => _node.GetSprite2D(path);
    protected AnimatedSprite2D? GetAnimatedSprite2D(string path) => _node.GetAnimatedSprite2D(path);
    protected Camera2D? GetCamera2D(string path) => _node.GetCamera2D(path);
    protected Timer? GetTimer(string path) => _node.GetTimer(path);
    protected AudioStreamPlayer? GetAudioStreamPlayer(string path) => _node.GetAudioStreamPlayer(path);
    protected CanvasLayer? GetCanvasLayer(string path) => _node.GetCanvasLayer(path);

    protected void RegisterPointerInput() => PointerInputDispatcher.Register(this);
    protected void UnregisterPointerInput() => PointerInputDispatcher.Unregister(this);
    protected void RegisterAppLifecycle() => AppLifecycleDispatcher.Register(this);
    protected void UnregisterAppLifecycle() => AppLifecycleDispatcher.Unregister(this);

    public virtual void _Init() { }
    public virtual void _Ready() { }
    public virtual void _Process(double delta) { }
    public virtual void _Notification(int what) { }
    public virtual void _OnPointerInput(PointerInputEvent pointerEvent) { }
    public virtual void _OnAppLifecycle(bool paused) { }
}

public abstract class Node2DScript : NodeScript
{
    private readonly Node2D _node2D;

    protected Node2DScript(nint owner) : base(owner, new Node2D(new NodeHandle(owner)))
    {
        _node2D = (Node2D)TypedWrapper!;
    }

    protected Vector2 GetPosition() => _node2D.GetPosition();
    protected void SetPosition(Vector2 position) => _node2D.SetPosition(position);
    protected Vector2 GetGlobalPosition() => _node2D.GetGlobalPosition();
    protected void SetGlobalPosition(Vector2 position) => _node2D.SetGlobalPosition(position);
    protected float GetRotation() => _node2D.GetRotation();
    protected void SetRotation(float radians) => _node2D.SetRotation(radians);
    protected Vector2 GetScale() => _node2D.GetScale();
    protected void SetScale(Vector2 scale) => _node2D.SetScale(scale);
    protected bool IsVisible() => _node2D.IsVisible();
    protected bool IsVisibleInTree() => _node2D.IsVisibleInTree();
    protected void SetVisible(bool visible) => _node2D.SetVisible(visible);
    protected Color GetModulate() => _node2D.GetModulate();
    protected void SetModulate(Color color) => _node2D.SetModulate(color);
    protected Color GetSelfModulate() => _node2D.GetSelfModulate();
    protected void SetSelfModulate(Color color) => _node2D.SetSelfModulate(color);
    protected int GetZIndex() => _node2D.GetZIndex();
    protected void SetZIndex(int zIndex) => _node2D.SetZIndex(zIndex);
}

public abstract class ControlScript : NodeScript
{
    private readonly Control _control;

    protected ControlScript(nint owner) : base(owner, new Control(new NodeHandle(owner)))
    {
        _control = (Control)TypedWrapper!;
    }

    protected Vector2 GetSize() => _control.GetSize();
    protected void SetSize(Vector2 size, bool keepOffsets = false) => _control.SetSize(size, keepOffsets);
    protected Vector2 GetPosition() => _control.GetPosition();
    protected void SetPosition(Vector2 position, bool keepOffsets = false) => _control.SetPosition(position, keepOffsets);
    protected Vector2 GetGlobalPosition() => _control.GetGlobalPosition();
    protected void SetGlobalPosition(Vector2 position, bool keepOffsets = false) => _control.SetGlobalPosition(position, keepOffsets);
    protected Rect2 GetGlobalRect() => _control.GetGlobalRect();
    protected Vector2 GetCustomMinimumSize() => _control.GetCustomMinimumSize();
    protected void SetCustomMinimumSize(Vector2 size) => _control.SetCustomMinimumSize(size);
    protected Vector2 GetScale() => _control.GetScale();
    protected void SetScale(Vector2 scale) => _control.SetScale(scale);
    protected bool IsVisible() => _control.IsVisible();
    protected bool IsVisibleInTree() => _control.IsVisibleInTree();
    protected void SetVisible(bool visible) => _control.SetVisible(visible);
    protected Color GetModulate() => _control.GetModulate();
    protected void SetModulate(Color color) => _control.SetModulate(color);
    protected Color GetSelfModulate() => _control.GetSelfModulate();
    protected void SetSelfModulate(Color color) => _control.SetSelfModulate(color);
    protected int GetZIndex() => _control.GetZIndex();
    protected void SetZIndex(int zIndex) => _control.SetZIndex(zIndex);
}

public abstract class ScriptInstance : Node2DScript
{
    protected ScriptInstance(nint owner) : base(owner)
    {
    }
}
