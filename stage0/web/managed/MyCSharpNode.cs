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
        _ready = true;
        Console.WriteLine("GODOTCSX_CHECK_CSHARP_NODE_INSTANTIATE=PASS");
    }

    public override void _Process(double delta)
    {
        if (!_reportedNotification || _processPending || delta < 0)
            throw new InvalidOperationException("Expected one _Process per frame after READY notification.");
        _processPending = true;
        Vector2 position = GetPosition();
        position.X += TravelRate * (float)delta;
        SetPosition(position);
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
