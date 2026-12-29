using System;
using System.Threading.Tasks;
using Godot;

namespace GodotCSX.Stage0;

internal sealed class MyCSharpNode : ScriptInstance
{
    private static int _nextInstanceId;
    [Export] public float TravelRate = 100f;
    [Export] public string Tag = "player";
    private int _instanceId;
    private bool _initialized;
    private bool _ready;
    private bool _reportedProcess;
    private bool _reportedNotification;
    private bool _processPending;
    private int _collectibleSignalCount;
    private int _scriptFreesBeforeSubscene;
    private bool _waitingForSubsceneFree;
    private bool _reportedSubsceneFree;
    private bool _startedStage15Suite;
    private int _frameCount;
    private int _asyncResumeCount;
    private long _asyncStartFrame;
    private long _asyncResumeFrame;
    private string _asyncResumeContext = string.Empty;
    private Vector2 _asyncBeforePos;
    private Vector2 _asyncPreWritePos;
    private Vector2 _asyncAfterPos;
    private readonly int[] _activeTouchIds = new int[16];
    private readonly double[] _activeTouchLastX = new double[16];
    private readonly double[] _activeTouchLastY = new double[16];
    private int _activeTouchCount;
    private int _primaryTouchId = -1;
    private int _touchStartCount;
    private int _touchMoveCount;
    private int _touchEndCount;
    private int _touchCancelCount;
    private int _postResumeTouchStartCount;
    private int _focusOutCount;
    private int _focusInCount;
    private int _postResumeFrames;
    private int _audioTriggerSeq;
    private int _pendingAudioAction;
    private int _pendingAudioSource;
    private int _soakGeneration;
    private Callable? _soakPingCallable;
    private bool _soakPingConnected;
    private bool _soakPingReceived;
    private long _lastSoakGateId;
    private long _lastSoakSuspendFrame;
    private int _soakGateJoinCount;
    private int _soakGateCleanupCount;

    public MyCSharpNode(nint owner) : base(owner) { }

    protected override void OnDisposing()
    {
        if (_soakPingCallable != null)
        {
            if (_soakPingConnected)
            {
                _soakPingConnected = false;
                Stage0Exports.DecrementSoakSignalConnections();
            }
            _soakPingCallable.Dispose();
            _soakPingCallable = null;
        }
    }

    public override void _Init()
    {
        if (_initialized || TravelRate != 100f || Tag != "player")
            throw new InvalidOperationException("Script initialization order or field defaults are invalid.");
        _instanceId = ++_nextInstanceId;
        _soakGeneration = Stage0Exports.CurrentSoakGeneration;
        _initialized = true;
        if (!Stage0Exports.SceneSoakEnabled)
            Console.WriteLine("GODOTCSX_CHECK_SCRIPT_INIT=PASS");
    }

    public override void _Ready()
    {
        if (!_initialized || _ready || !IsInsideTree() || GetName() != "CSharpScriptPlayer" ||
            GetChildCount() != 2 || TravelRate != 333.25f || Tag != "plugin-中文-🎮")
            throw new InvalidOperationException($"Script lifecycle state is invalid. initialized={_initialized}, ready={_ready}, insideTree={IsInsideTree()}, name={GetName()}, childCount={GetChildCount()}, speed={TravelRate}, tag={Tag}");

        // Dynamically load and instantiate the collectible prefab subscene, wire a C# Callable
        // for cross-script signal delivery, and dispose native handles explicitly (no using/try-finally
        // so this business class remains 100% 0-IL stripped under aot-strip).
        AddUserSignal("collectible_picked");
        Callable callback = Callable.Create(OnCollectiblePicked);
        if (ConnectSignal("collectible_picked", callback) != Error.OK || !IsSignalConnected("collectible_picked", callback))
            throw new InvalidOperationException("Failed to connect collectible_picked C# signal callback.");

        PackedScene? itemScene = PackedScene.Load("res://scenes/collectible_item.tscn");
        if (itemScene == null)
            throw new InvalidOperationException("Failed to load res://scenes/collectible_item.tscn.");
        Node itemNode = itemScene.Instantiate();
        itemScene.Dispose();

        _scriptFreesBeforeSubscene = Stage0Exports.TotalScriptFreeCount;
        AddChild(itemNode);
        if (_collectibleSignalCount != 1 || GetChildCount() != 3)
            throw new InvalidOperationException($"Expected collectible subscene signal and child attach. signals={_collectibleSignalCount}, childCount={GetChildCount()}");

        DisconnectSignal("collectible_picked", callback);
        if (IsSignalConnected("collectible_picked", callback))
            throw new InvalidOperationException("Failed to disconnect collectible_picked C# signal callback.");
        callback.Dispose();

        if (Stage0Exports.SceneSoakEnabled)
        {
            AddUserSignal("soak_gen_ping");
            Callable pingCb = Callable.Create(OnSoakGenPing);
            if (ConnectSignal("soak_gen_ping", pingCb) != Error.OK || !IsSignalConnected("soak_gen_ping", pingCb))
                throw new InvalidOperationException("Failed to connect soak_gen_ping on MyCSharpNode.");
            _soakPingCallable = pingCb;
            _soakPingConnected = true;
            Stage0Exports.IncrementSoakSignalConnections();
        }

        Stage0Exports.ActivePlayerScript = this;
        _waitingForSubsceneFree = true;
        _ready = true;
        if (!Stage0Exports.SceneSoakEnabled)
            Console.WriteLine("GODOTCSX_CHECK_CSHARP_NODE_INSTANTIATE=PASS");
    }

    private void OnSoakGenPing()
    {
        Stage0Exports.RecordSoakSignalHit(_soakGeneration, IsDisposed, _soakPingReceived);
        _soakPingReceived = true;
    }

    internal int SoakGeneration => _soakGeneration;
    internal bool SubsceneFreeCompleted => _reportedSubsceneFree;
    internal int TouchStartCount => _touchStartCount;
    internal long LastSoakGateId => _lastSoakGateId;
    internal long LastSoakSuspendFrame => _lastSoakSuspendFrame;
    internal int SoakGateJoinCount => _soakGateJoinCount;
    internal int SoakGateCleanupCount => _soakGateCleanupCount;
    internal bool HasExpectedSoakExports() => MathF.Abs(TravelRate - 333.25f) <= 0.001f && Tag == "plugin-中文-🎮";

    internal System.Threading.Tasks.Task<int> JoinSharedSoakGate(MainLoopGate gate, System.Threading.CancellationToken cancellationToken)
    {
        _lastSoakGateId = gate.GateId;
        _lastSoakSuspendFrame = MainLoopScheduler.CurrentFrame;
        _soakGateJoinCount++;
        return gate.WaitAsync(cancellationToken);
    }

    internal void MarkSharedSoakGateCleanup()
    {
        _soakGateCleanupCount++;
    }

    internal void TriggerSoakPing()
    {
        if (EmitSignal("soak_gen_ping") != Error.OK)
            throw new InvalidOperationException("Failed to emit soak_gen_ping on MyCSharpNode.");
    }

    internal void DisconnectSoakSignalBeforeUnload()
    {
        if (_soakPingCallable != null)
        {
            if (_soakPingConnected && !IsDisposed)
            {
                DisconnectSignal("soak_gen_ping", _soakPingCallable);
                _soakPingConnected = false;
                Stage0Exports.DecrementSoakSignalConnections();
            }
            _soakPingCallable.Dispose();
            _soakPingCallable = null;
        }
    }

    private void OnCollectiblePicked()
    {
        _collectibleSignalCount++;
        if (CollectibleNode.LastPickedBonus != 150 || CollectibleNode.LastPickedItem != "gem-💎")
            throw new InvalidOperationException($"Unexpected collectible signal payload: bonus={CollectibleNode.LastPickedBonus}, item={CollectibleNode.LastPickedItem}");
        if (!Stage0Exports.SceneSoakEnabled)
            Console.WriteLine($"GODOTCSX_CHECK_SUBSCENE_SIGNAL=PASS bonus={CollectibleNode.LastPickedBonus} item={CollectibleNode.LastPickedItem}");
    }

    internal void OnTouchInput(int phase, int index, int cancelReason, double x, double y, double relX, double relY)
    {
        if (!_ready) return;
        string phaseName;
        string cancelReasonName = cancelReason == 2 ? "wx.onHide" : (cancelReason == 1 ? "platform" : "none");
        double touchDeltaX = 0.0;
        double touchDeltaY = 0.0;
        if (phase == 0)
        {
            phaseName = "start";
            int existing = -1;
            for (int i = 0; i < _activeTouchCount; i++)
            {
                if (_activeTouchIds[i] == index) { existing = i; break; }
            }
            if (existing < 0 && _activeTouchCount < _activeTouchIds.Length)
            {
                _activeTouchIds[_activeTouchCount] = index;
                _activeTouchLastX[_activeTouchCount] = x;
                _activeTouchLastY[_activeTouchCount] = y;
                _activeTouchCount++;
            }
            else if (existing >= 0)
            {
                _activeTouchLastX[existing] = x;
                _activeTouchLastY[existing] = y;
            }
            if (_primaryTouchId < 0) _primaryTouchId = index;
            _touchStartCount++;
            if (_focusInCount > 0) _postResumeTouchStartCount++;
            if (index == _primaryTouchId)
            {
                SetPosition(new Vector2 { X = (float)x, Y = (float)y });
                QueueAudioCommandForTouch(x, y);
            }
        }
        else if (phase == 2)
        {
            phaseName = "move";
            _touchMoveCount++;
            int slot = -1;
            for (int i = 0; i < _activeTouchCount; i++)
            {
                if (_activeTouchIds[i] == index) { slot = i; break; }
            }
            if (slot >= 0)
            {
                touchDeltaX = x - _activeTouchLastX[slot];
                touchDeltaY = y - _activeTouchLastY[slot];
                _activeTouchLastX[slot] = x;
                _activeTouchLastY[slot] = y;
            }
            if (_activeTouchCount == 0 || index == _primaryTouchId)
            {
                SetPosition(new Vector2 { X = (float)x, Y = (float)y });
            }
        }
        else
        {
            bool isCancel = phase == 3;
            phaseName = isCancel ? "cancel" : "end";
            int found = -1;
            for (int i = 0; i < _activeTouchCount; i++)
            {
                if (_activeTouchIds[i] == index) { found = i; break; }
            }
            if (found >= 0)
            {
                touchDeltaX = x - _activeTouchLastX[found];
                touchDeltaY = y - _activeTouchLastY[found];
                for (int i = found; i < _activeTouchCount - 1; i++)
                {
                    _activeTouchIds[i] = _activeTouchIds[i + 1];
                    _activeTouchLastX[i] = _activeTouchLastX[i + 1];
                    _activeTouchLastY[i] = _activeTouchLastY[i + 1];
                }
                _activeTouchCount--;
            }
            if (_primaryTouchId == index)
            {
                _primaryTouchId = _activeTouchCount > 0 ? _activeTouchIds[0] : -1;
            }
            if (isCancel) _touchCancelCount++;
            else _touchEndCount++;
        }

        Vector2 actual = GetPosition();
        Console.WriteLine(
            $"GODOTCSX_CSHARP_TOUCH script=MyCSharpNode instance={_instanceId} frame={_frameCount} phase={phaseName} cancel_reason={cancelReasonName} index={index} pos={x:F1},{y:F1} engine_rel={relX:F1},{relY:F1} touch_delta={touchDeltaX:F1},{touchDeltaY:F1} node_pos={actual.X:F1},{actual.Y:F1} active={_activeTouchCount} primary={_primaryTouchId} starts={_touchStartCount} moves={_touchMoveCount} ends={_touchEndCount} cancels={_touchCancelCount} post_resume_starts={_postResumeTouchStartCount}");
    }

    private void QueueAudioCommandForTouch(double x, double y)
    {
        // Compact top bar (y: 0..28, x: 0..240) and large mobile bar (y: 420..560, x: 0..880)
        // never overlap STAGE1-010 touch paths; any other primary touch starts/restarts Play.
        if (y >= 0.0 && y < 28.0 && x >= 0.0 && x < 240.0)
        {
            _pendingAudioSource = 2;
            _pendingAudioAction = x < 60.0 ? 1 : (x < 120.0 ? 2 : (x < 180.0 ? 4 : 5));
            return;
        }
        if (y >= 420.0 && y < 560.0 && x >= 0.0 && x < 880.0)
        {
            _pendingAudioSource = 2;
            _pendingAudioAction = x < 220.0 ? 1 : (x < 440.0 ? 2 : (x < 660.0 ? 4 : 5));
            return;
        }
        _pendingAudioSource = 1;
        _pendingAudioAction = 1;
    }

    internal void DispatchPendingAudioCommand()
    {
        int action = _pendingAudioAction;
        int source = _pendingAudioSource;
        _pendingAudioAction = 0;
        _pendingAudioSource = 0;
        if (!_ready || action <= 0) return;
        _audioTriggerSeq++;
        string actionName = action == 1 ? "play" : (action == 2 ? "pause" : (action == 4 ? "stop" : (action == 5 ? "destroy" : "unknown")));
        string triggerName = source == 2 ? "hud_zone" : "touch_start";
        int result = Stage0Exports.InvokeHostAudio(action, source, _audioTriggerSeq);
        Console.WriteLine(
            $"GODOTCSX_CSHARP_AUDIO script=MyCSharpNode instance={_instanceId} frame={_frameCount} action={actionName} trigger={triggerName} seq={_audioTriggerSeq} result={result}");
    }

    public override void _Process(double delta)
    {
        if (!_reportedNotification || _processPending || delta < 0)
            throw new InvalidOperationException("Expected one _Process per frame after READY notification.");
        _processPending = true;
        _frameCount++;
        Vector2 position = GetPosition();
        position.X += TravelRate * (float)delta;
        if (_frameCount > 5 && position.X > 560f)
        {
            position.X -= 560f;
        }
        SetPosition(position);

        if (_waitingForSubsceneFree && !_reportedSubsceneFree &&
            GetChildCount() == 2 && Stage0Exports.TotalScriptFreeCount > _scriptFreesBeforeSubscene)
        {
            _reportedSubsceneFree = true;
            if (!Stage0Exports.SceneSoakEnabled)
                Console.WriteLine("GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS");
        }

        if (_reportedSubsceneFree && !_startedStage15Suite && !Stage0Exports.FaultInjectionEnabled && !Stage0Exports.SceneSoakEnabled)
        {
            _startedStage15Suite = true;
            Stage0Exports.StartNormalStage15Suite(this);
        }

        if (_focusInCount > 0)
        {
            _postResumeFrames++;
            if (_postResumeFrames == 1 || _postResumeFrames == 3)
            {
                Console.WriteLine(
                    $"GODOTCSX_CSHARP_POST_RESUME_FRAME script=MyCSharpNode instance={_instanceId} cycle={_focusInCount} frame={_frameCount} post_resume_frames={_postResumeFrames} active_touches={_activeTouchCount} starts={_touchStartCount} node_pos={position.X:F1},{position.Y:F1}");
            }
        }
    }

    internal int NodeFrameCount => _frameCount;
    internal int AsyncResumeCount => _asyncResumeCount;
    internal long AsyncStartFrame => _asyncStartFrame;
    internal long AsyncResumeFrame => _asyncResumeFrame;
    internal string AsyncResumeContext => _asyncResumeContext;
    internal Vector2 AsyncBeforePos => _asyncBeforePos;
    internal Vector2 AsyncPreWritePos => _asyncPreWritePos;
    internal Vector2 AsyncAfterPos => _asyncAfterPos;

    internal Vector2 ReadPosition() => GetPosition();
    internal void WritePosition(Vector2 pos) => SetPosition(pos);

    internal Node SpawnManagedCollectible(string nodeName)
    {
        PackedScene? itemScene = PackedScene.Load("res://scenes/collectible_item.tscn");
        if (itemScene == null)
            throw new InvalidOperationException("Failed to load res://scenes/collectible_item.tscn for STAGE1-015 probe.");
        Node itemNode = itemScene.Instantiate();
        itemScene.Dispose();
        itemNode.SetName(nodeName);
        AddChild(itemNode);
        return itemNode;
    }

    internal void ThrowSyncScriptException(string marker)
    {
        throw new InvalidOperationException(marker);
    }

    internal async Task<Vector2> RunCrossFramePositionShiftAsync(float deltaY, int waitFrames)
    {
        NodeLifetimeToken token = CaptureLifetime();
        _asyncStartFrame = MainLoopScheduler.CurrentFrame;
        _asyncBeforePos = GetPosition();
        long resumedAt = await WaitFramesAsync(waitFrames, DestroyCancellationToken);
        _asyncResumeCount++;
        _asyncResumeFrame = resumedAt;
        _asyncResumeContext = MainLoopScheduler.CurrentDispatchContext;
        if (!Stage0Exports.IsLifetimeLive(token) || !IsAliveFor(token))
            throw new ObjectDisposedException(nameof(MyCSharpNode));
        Vector2 current = GetPosition();
        _asyncPreWritePos = current;
        Vector2 updated = new() { X = current.X, Y = current.Y + deltaY };
        SetPosition(updated);
        Vector2 verified = GetPosition();
        _asyncAfterPos = verified;
        return verified;
    }

    public override void _Notification(int what)
    {
        const int NotificationReady = 13, NotificationProcess = 17;
        const int NotificationWmWindowFocusIn = 1004, NotificationWmWindowFocusOut = 1005;
        if (what == NotificationReady)
        {
            if (!_ready || _reportedNotification)
                throw new InvalidOperationException("Expected one READY notification after _Ready.");
            _reportedNotification = true;
            if (!Stage0Exports.SceneSoakEnabled)
                Console.WriteLine("GODOTCSX_CHECK_SCRIPT_NOTIFICATION=PASS");
        }
        else if (what == NotificationProcess)
        {
            if (!_processPending) throw new InvalidOperationException("PROCESS notification without _Process.");
            _processPending = false;
            if (_reportedProcess) return;
            _reportedProcess = true;
            if (!Stage0Exports.SceneSoakEnabled)
                Console.WriteLine("GODOTCSX_CHECK_SCRIPT_PROCESS=PASS");
        }
        else if (what == NotificationWmWindowFocusOut && _ready)
        {
            _focusOutCount++;
            Console.WriteLine(
                $"GODOTCSX_CSHARP_LIFECYCLE script=MyCSharpNode instance={_instanceId} phase=focus_out cycle={_focusOutCount} frame={_frameCount} active_touches={_activeTouchCount} starts={_touchStartCount}");
        }
        else if (what == NotificationWmWindowFocusIn && _ready)
        {
            _focusInCount++;
            _postResumeFrames = 0;
            Console.WriteLine(
                $"GODOTCSX_CSHARP_LIFECYCLE script=MyCSharpNode instance={_instanceId} phase=focus_in cycle={_focusInCount} frame={_frameCount} active_touches={_activeTouchCount} starts={_touchStartCount}");
        }
    }
}
