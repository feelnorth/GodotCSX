using System;
using Godot;

namespace GodotCSX.Stage0;

internal sealed class GameStateNode : NodeScript
{
    [Export] public int MaxLives = 3;
    [Export] public bool HardMode = true;
    [Export] public float TimeScale = 1.0f;

    private bool _initialized;
    private bool _ready;
    private bool _reportedNotification;
    private bool _reportedProcess;
    private bool _processPending;
    private double _elapsed;

    public GameStateNode(nint owner) : base(owner) { }

    public override void _Init()
    {
        if (_initialized || MaxLives != 3 || !HardMode || TimeScale != 1.0f)
            throw new InvalidOperationException($"GameStateNode init state invalid. maxLives={MaxLives}, hardMode={HardMode}, timeScale={TimeScale}");
        _initialized = true;
        Console.WriteLine("GODOTCSX_CHECK_GAMESTATE_INIT=PASS");
    }

    public override void _Ready()
    {
        Node? parent = GetParent();
        if (!_initialized || _ready || !IsInsideTree() || GetName() != "GameState" || GetChildCount() != 0 ||
            parent == null || parent.GetName() != "CSharpScriptPlayer" ||
            MaxLives != -7 || HardMode || TimeScale != 1.75f)
            throw new InvalidOperationException($"GameStateNode ready state invalid. initialized={_initialized}, ready={_ready}, insideTree={IsInsideTree()}, name={GetName()}, childCount={GetChildCount()}, parent={parent?.GetName()}, maxLives={MaxLives}, hardMode={HardMode}, timeScale={TimeScale}");
        _ready = true;
        Console.WriteLine("GODOTCSX_CHECK_GAMESTATE_READY=PASS");
    }

    public override void _Process(double delta)
    {
        if (!_reportedNotification || _processPending || delta < 0)
            throw new InvalidOperationException("GameStateNode expected one _Process per frame after READY notification.");
        _processPending = true;
        _elapsed += delta * TimeScale;
    }

    public override void _Notification(int what)
    {
        const int NotificationReady = 13, NotificationProcess = 17;
        if (what == NotificationReady)
        {
            if (!_ready || _reportedNotification)
                throw new InvalidOperationException("GameStateNode expected one READY notification after _Ready.");
            _reportedNotification = true;
            Console.WriteLine("GODOTCSX_CHECK_GAMESTATE_NOTIFICATION=PASS");
        }
        else if (what == NotificationProcess)
        {
            if (!_processPending) throw new InvalidOperationException("GameStateNode PROCESS notification without _Process.");
            _processPending = false;
            if (_reportedProcess) return;
            _reportedProcess = true;
            Console.WriteLine($"GODOTCSX_CHECK_GAMESTATE_PROCESS=PASS elapsed={_elapsed}");
        }
    }
}
