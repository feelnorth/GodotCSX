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

    public CollectibleNode(nint owner) : base(owner) { }

    public override void _Init()
    {
        if (Stage0Exports.ScriptBenchmarkEnabled)
        {
            _initialized = true;
            return;
        }
        if (_initialized || BonusPoints != 25 || ItemCode != "coin")
            throw new InvalidOperationException($"CollectibleNode init state invalid. bonusPoints={BonusPoints}, itemCode={ItemCode}");
        _initialized = true;
        Console.WriteLine("GODOTCSX_CHECK_COLLECTIBLE_INIT=PASS");
    }

    public override void _Ready()
    {
        if (Stage0Exports.ScriptBenchmarkEnabled)
        {
            _ready = true;
            return;
        }
        Node? parent = GetParent();
        if (!_initialized || _ready || !IsInsideTree() || GetName() != "CollectibleItem" ||
            parent == null || parent.GetName() != "CSharpScriptPlayer" ||
            BonusPoints != 150 || ItemCode != "gem-💎")
            throw new InvalidOperationException($"CollectibleNode ready state invalid. initialized={_initialized}, ready={_ready}, insideTree={IsInsideTree()}, name={GetName()}, parent={parent?.GetName()}, bonusPoints={BonusPoints}, itemCode={ItemCode}");

        LastPickedBonus = BonusPoints;
        LastPickedItem = ItemCode;
        Error emitErr = parent.SignalEmit("collectible_picked");
        if (emitErr != Error.OK)
            throw new InvalidOperationException($"CollectibleNode failed to emit parent signal: {emitErr}");

        _ready = true;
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
        const int NotificationReady = 13, NotificationProcess = 17;
        if (what == NotificationReady)
        {
            if (!_ready || _reportedNotification)
                throw new InvalidOperationException("CollectibleNode expected one READY notification after _Ready.");
            _reportedNotification = true;
            Console.WriteLine("GODOTCSX_CHECK_COLLECTIBLE_NOTIFICATION=PASS");
        }
        else if (what == NotificationProcess)
        {
            if (!_processPending) throw new InvalidOperationException("CollectibleNode PROCESS notification without _Process.");
            _processPending = false;
            if (!_reportedProcess)
            {
                _reportedProcess = true;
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
