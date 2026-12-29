#nullable enable
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;

namespace Godot;

public sealed class GodotSynchronizationContext : SynchronizationContext
{
    public static GodotSynchronizationContext Instance { get; } = new();
    public static int MainThreadId { get; private set; } = System.Environment.CurrentManagedThreadId;
    public static long CurrentFrame { get; private set; }
    public static double LastDelta { get; private set; }

    private readonly ConcurrentQueue<(SendOrPostCallback Callback, object? State)> _queue = new();
    private readonly List<Action> _frameValidators = new();
    private readonly object _validatorLock = new();

    public static bool IsOnMainThread => System.Environment.CurrentManagedThreadId == MainThreadId;

    internal static void CaptureMainThread()
    {
        MainThreadId = System.Environment.CurrentManagedThreadId;
        SetSynchronizationContext(Instance);
    }

    public override void Post(SendOrPostCallback d, object? state)
    {
        if (d == null) return;
        _queue.Enqueue((d, state));
    }

    public override void Send(SendOrPostCallback d, object? state)
    {
        if (d == null) return;
        if (IsOnMainThread)
        {
            d(state);
            return;
        }
        using ManualResetEventSlim done = new(false);
        Exception? captured = null;
        _queue.Enqueue((s =>
        {
            try { d(s); }
            catch (Exception ex) { captured = ex; }
            finally { done.Set(); }
        }, state));
        done.Wait();
        if (captured != null) throw captured;
    }

    internal void RegisterFrameValidator(Action validator)
    {
        lock (_validatorLock)
        {
            _frameValidators.Add(validator);
        }
    }

    internal void UnregisterFrameValidator(Action validator)
    {
        lock (_validatorLock)
        {
            _frameValidators.Remove(validator);
        }
    }

    public void Pump(double delta, long frameIndex)
    {
        LastDelta = delta;
        CurrentFrame = frameIndex;
        SetSynchronizationContext(this);

        Action[]? validators = null;
        lock (_validatorLock)
        {
            if (_frameValidators.Count > 0)
            {
                validators = _frameValidators.ToArray();
            }
        }
        if (validators != null)
        {
            for (int i = 0; i < validators.Length; i++)
            {
                try { validators[i](); }
                catch (Exception ex) { GD.PrintErr($"[GodotCSX] Frame validator exception: {ex}"); }
            }
        }

        int processed = 0;
        const int maxPerFrame = 4096;
        while (processed < maxPerFrame && _queue.TryDequeue(out var item))
        {
            processed++;
            try
            {
                item.Callback(item.State);
            }
            catch (Exception ex)
            {
                GD.PrintErr($"[GodotCSX] Unhandled async continuation exception: {ex}");
            }
        }
    }

    public void Clear()
    {
        while (_queue.TryDequeue(out _)) { }
        lock (_validatorLock)
        {
            _frameValidators.Clear();
        }
    }
}
