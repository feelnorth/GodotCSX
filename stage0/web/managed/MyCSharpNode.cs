using System;
using Godot;

namespace GodotCSX.Stage0;

internal sealed class MyCSharpNode : ScriptInstance
{
    [Export] public float TravelRate = 100f;
    [Export] public string Tag = "player";
    private bool _initialized;
    private bool _ready;
    private bool _reportedProcess;
    private bool _reportedNotification;
    private bool _processPending;
    private int _collectibleSignalCount;
    private bool _waitingForSubsceneFree;
    private bool _reportedSubsceneFree;

    public MyCSharpNode(nint owner) : base(owner) { }

    public override void _Init()
    {
        if (_initialized || TravelRate != 100f || Tag != "player")
            throw new InvalidOperationException("Script initialization order or field defaults are invalid.");
        _initialized = true;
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

        AddChild(itemNode);
        if (_collectibleSignalCount != 1 || GetChildCount() != 3)
            throw new InvalidOperationException($"Expected collectible subscene signal and child attach. signals={_collectibleSignalCount}, childCount={GetChildCount()}");

        DisconnectSignal("collectible_picked", callback);
        if (IsSignalConnected("collectible_picked", callback))
            throw new InvalidOperationException("Failed to disconnect collectible_picked C# signal callback.");
        callback.Dispose();

        _waitingForSubsceneFree = true;
        _ready = true;
        Console.WriteLine("GODOTCSX_CHECK_CSHARP_NODE_INSTANTIATE=PASS");
    }

    private void OnCollectiblePicked()
    {
        _collectibleSignalCount++;
        if (CollectibleNode.LastPickedBonus != 150 || CollectibleNode.LastPickedItem != "gem-💎")
            throw new InvalidOperationException($"Unexpected collectible signal payload: bonus={CollectibleNode.LastPickedBonus}, item={CollectibleNode.LastPickedItem}");
        Console.WriteLine($"GODOTCSX_CHECK_SUBSCENE_SIGNAL=PASS bonus={CollectibleNode.LastPickedBonus} item={CollectibleNode.LastPickedItem}");
    }

    public override void _Process(double delta)
    {
        if (!_reportedNotification || _processPending || delta < 0)
            throw new InvalidOperationException("Expected one _Process per frame after READY notification.");
        _processPending = true;
        Vector2 position = GetPosition();
        position.X += TravelRate * (float)delta;
        SetPosition(position);

        if (_waitingForSubsceneFree && !_reportedSubsceneFree &&
            GetChildCount() == 2 && Stage0Exports.ActiveScriptInstanceCount == 3)
        {
            _reportedSubsceneFree = true;
            Console.WriteLine("GODOTCSX_CHECK_SUBSCENE_QUEUE_FREE=PASS");
        }
    }

    public override void _Notification(int what)
    {
        const int NotificationReady = 13, NotificationProcess = 17;
        if (what == NotificationReady)
        {
            if (!_ready || _reportedNotification)
                throw new InvalidOperationException("Expected one READY notification after _Ready.");
            _reportedNotification = true;
            Console.WriteLine("GODOTCSX_CHECK_SCRIPT_NOTIFICATION=PASS");
        }
        else if (what == NotificationProcess)
        {
            if (!_processPending) throw new InvalidOperationException("PROCESS notification without _Process.");
            _processPending = false;
            if (_reportedProcess) return;
            _reportedProcess = true;
            Console.WriteLine("GODOTCSX_CHECK_SCRIPT_PROCESS=PASS");
        }
    }
}
