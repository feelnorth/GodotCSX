using System;
using Godot;

namespace GodotCSX.Stage0;

internal sealed class CollectibleNode : Node2DScript
{
    [Export] public int BonusPoints = 25;
    [Export] public string ItemCode = "coin";

    internal static int LastPickedBonus;
    internal static string LastPickedItem = string.Empty;

    private bool _initialized;
    private bool _ready;
    private bool _reportedNotification;
    private bool _reportedProcess;
    private bool _processPending;
    private bool _queuedFree;
    private int _probeRole; // 0=standard/benchmark, 1=stage15-async-probe, 2=fault-probe, 3=fault-healthy-survivor
    private int _probeProcessCount;
    private bool _faultProcessThrown;
    private bool _faultNotifyThrown;
    private int _soakGeneration;
    private bool _soakArenaRoot;
    private bool _soakArenaSubItem;
    private int _soakFrameCount;
    private Callable? _soakPingCallable;
    private bool _soakPingConnected;
    private bool _soakPingReceived;
    internal bool ThrowOnDispose;

    public CollectibleNode(nint owner) : base(owner) { }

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
        if (ThrowOnDispose)
            throw new InvalidOperationException("stage15-r2-dispose-throw");
    }

    internal int ProbeRole => _probeRole;
    internal int ProbeProcessCount => _probeProcessCount;
    internal int SoakGeneration => _soakGeneration;
    internal int SoakFrameCount => _soakFrameCount;
    internal Vector2 ReadPosition() => GetPosition();
    internal void WritePosition(Vector2 pos) => SetPosition(pos);
    internal void RequestQueueFree() => QueueFree();
    internal void AddSignalForFaultTest(string signalName) => AddUserSignal(signalName);
    internal Error ConnectSignalForFaultTest(string signalName, Callable cb) => ConnectSignal(signalName, cb);
    internal Error EmitSignalForFaultTest(string signalName) => EmitSignal(signalName);
    internal void DisconnectSignalForFaultTest(string signalName, Callable cb) => DisconnectSignal(signalName, cb);

    private void OnSoakGenPing()
    {
        Stage0Exports.RecordSoakSignalHit(_soakGeneration, IsDisposed, _soakPingReceived);
        _soakPingReceived = true;
    }

    internal void TriggerSoakPing()
    {
        if (EmitSignal("soak_gen_ping") != Error.OK)
            throw new InvalidOperationException("Failed to emit soak_gen_ping on SoakArenaRoot.");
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

    public override void _Init()
    {
        if (Stage0Exports.ScriptBenchmarkEnabled)
        {
            _initialized = true;
            return;
        }
        _probeRole = Stage0Exports.NextCollectibleProbeRole;
        if (_probeRole != 0)
        {
            _initialized = true;
            Stage0Exports.LastCreatedProbeCollectible = this;
            return;
        }
        if (_initialized || BonusPoints != 25 || ItemCode != "coin")
            throw new InvalidOperationException($"CollectibleNode init state invalid. bonusPoints={BonusPoints}, itemCode={ItemCode}");
        _soakGeneration = Stage0Exports.CurrentSoakGeneration;
        _initialized = true;
        if (!Stage0Exports.SceneSoakEnabled)
            Console.WriteLine("GODOTCSX_CHECK_COLLECTIBLE_INIT=PASS");
    }

    public override void _Ready()
    {
        if (Stage0Exports.ScriptBenchmarkEnabled || _probeRole != 0)
        {
            _ready = true;
            return;
        }
        string nodeName = GetName();
        Node? parent = GetParent();
        if (Stage0Exports.SceneSoakEnabled && nodeName == "SoakArenaRoot")
        {
            if (!_initialized || _ready || !IsInsideTree() || GetChildCount() != 2 ||
                BonusPoints != 320 || ItemCode != "arena-b-🔷")
                throw new InvalidOperationException($"SoakArenaRoot ready state invalid. bonusPoints={BonusPoints}, itemCode={ItemCode}, children={GetChildCount()}");
            AddUserSignal("soak_gen_ping");
            Callable pingCb = Callable.Create(OnSoakGenPing);
            if (ConnectSignal("soak_gen_ping", pingCb) != Error.OK || !IsSignalConnected("soak_gen_ping", pingCb))
                throw new InvalidOperationException("Failed to connect soak_gen_ping on SoakArenaRoot.");
            _soakPingCallable = pingCb;
            _soakPingConnected = true;
            Stage0Exports.IncrementSoakSignalConnections();
            _soakArenaRoot = true;
            Stage0Exports.ActiveSoakSceneBRoot = this;
            _ready = true;
            return;
        }
        if (Stage0Exports.SceneSoakEnabled && nodeName == "ArenaSubItem")
        {
            if (!_initialized || _ready || !IsInsideTree() || parent == null || parent.GetName() != "SoakArenaRoot" ||
                BonusPoints != 80 || ItemCode != "arena-sub-✨")
                throw new InvalidOperationException($"ArenaSubItem ready state invalid. bonusPoints={BonusPoints}, itemCode={ItemCode}");
            _soakArenaSubItem = true;
            _ready = true;
            return;
        }
        if (!_initialized || _ready || !IsInsideTree() || nodeName != "CollectibleItem" ||
            parent == null || parent.GetName() != "CSharpScriptPlayer" ||
            BonusPoints != 150 || ItemCode != "gem-💎")
            throw new InvalidOperationException($"CollectibleNode ready state invalid. initialized={_initialized}, ready={_ready}, insideTree={IsInsideTree()}, name={nodeName}, parent={parent?.GetName()}, bonusPoints={BonusPoints}, itemCode={ItemCode}");

        LastPickedBonus = BonusPoints;
        LastPickedItem = ItemCode;
        Error emitErr = parent.SignalEmit("collectible_picked");
        if (emitErr != Error.OK)
            throw new InvalidOperationException($"CollectibleNode failed to emit parent signal: {emitErr}");

        _ready = true;
        if (!Stage0Exports.SceneSoakEnabled)
            Console.WriteLine("GODOTCSX_CHECK_COLLECTIBLE_READY=PASS");
    }

    public override void _Process(double delta)
    {
        if (Stage0Exports.ScriptBenchmarkEnabled)
        {
            Vector2 pos = GetPosition();
            pos.X += BonusPoints * (float)delta;
            SetPosition(pos);
            return;
        }
        if (_probeRole == 1)
        {
            _probeProcessCount++;
            return;
        }
        if (_probeRole == 2)
        {
            _probeProcessCount++;
            if (!_faultProcessThrown)
            {
                _faultProcessThrown = true;
                throw new InvalidOperationException("stage15-boundary-process-fault");
            }
            return;
        }
        if (_probeRole == 3)
        {
            _probeProcessCount++;
            Vector2 pos = GetPosition();
            pos.X += 10f;
            SetPosition(pos);
            return;
        }
        if (_soakArenaRoot || _soakArenaSubItem)
        {
            _soakFrameCount++;
            Vector2 pos = GetPosition();
            pos.X += BonusPoints * (float)delta;
            SetPosition(pos);
            return;
        }
        if (!_reportedNotification || _processPending || delta < 0)
            throw new InvalidOperationException("CollectibleNode expected one _Process per frame after READY notification.");
        _processPending = true;
        Vector2 position = GetPosition();
        position.X += BonusPoints * (float)delta;
        SetPosition(position);
    }

    public override void _Notification(int what)
    {
        if (Stage0Exports.ScriptBenchmarkEnabled)
        {
            return;
        }
        if (_probeRole == 1 || _probeRole == 3 || _soakArenaRoot || _soakArenaSubItem)
        {
            return;
        }
        if (_probeRole == 2)
        {
            if (what == 17 && _faultProcessThrown && !_faultNotifyThrown)
            {
                _faultNotifyThrown = true;
                throw new InvalidOperationException("stage15-boundary-notify-fault");
            }
            return;
        }
        const int NotificationReady = 13, NotificationProcess = 17;
        if (what == NotificationReady)
        {
            if (!_ready || _reportedNotification)
                throw new InvalidOperationException("CollectibleNode expected one READY notification after _Ready.");
            _reportedNotification = true;
            if (!Stage0Exports.SceneSoakEnabled)
                Console.WriteLine("GODOTCSX_CHECK_COLLECTIBLE_NOTIFICATION=PASS");
        }
        else if (what == NotificationProcess)
        {
            if (!_processPending) throw new InvalidOperationException("CollectibleNode PROCESS notification without _Process.");
            _processPending = false;
            if (!_reportedProcess)
            {
                _reportedProcess = true;
                if (!Stage0Exports.SceneSoakEnabled)
                    Console.WriteLine("GODOTCSX_CHECK_COLLECTIBLE_PROCESS=PASS");
            }
            if (!_queuedFree)
            {
                _queuedFree = true;
                QueueFree();
            }
        }
    }
}
