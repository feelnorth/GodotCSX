using System;
using Godot;

namespace GodotCSX.Stage0;

internal sealed class GameStateNode : NodeScript
{
    private static int _nextInstanceId;
    [Export] public int MaxLives = 3;
    [Export] public bool HardMode = true;
    [Export] public float TimeScale = 1.0f;

    private int _instanceId;
    private bool _initialized;
    private bool _ready;
    private bool _reportedNotification;
    private bool _reportedProcess;
    private bool _processPending;
    private double _elapsed;
    private int _frameCount;
    private int _focusOutCount;
    private int _focusInCount;
    private int _postResumeFrames;

    public GameStateNode(nint owner) : base(owner) { }

    public override void _Init()
    {
        if (_initialized || MaxLives != 3 || !HardMode || TimeScale != 1.0f)
            throw new InvalidOperationException($"GameStateNode init state invalid. maxLives={MaxLives}, hardMode={HardMode}, timeScale={TimeScale}");
        _instanceId = ++_nextInstanceId;
        _initialized = true;
        if (!Stage0Exports.SceneSoakEnabled)
            Console.WriteLine("GODOTCSX_CHECK_GAMESTATE_INIT=PASS");
    }

    public override void _Ready()
    {
        Node? parent = GetParent();
        if (!_initialized || _ready || !IsInsideTree() || GetName() != "GameState" || GetChildCount() != 0 ||
            parent == null || parent.GetName() != "CSharpScriptPlayer" ||
            MaxLives != -7 || HardMode || TimeScale != 1.75f)
            throw new InvalidOperationException($"GameStateNode ready state invalid. initialized={_initialized}, ready={_ready}, insideTree={IsInsideTree()}, name={GetName()}, childCount={GetChildCount()}, parent={parent?.GetName()}, maxLives={MaxLives}, hardMode={HardMode}, timeScale={TimeScale}");
        Stage0Exports.ActiveGameStateScript = this;
        _ready = true;
        if (!Stage0Exports.SceneSoakEnabled)
            Console.WriteLine("GODOTCSX_CHECK_GAMESTATE_READY=PASS");
    }

    public override void _Process(double delta)
    {
        if (!_reportedNotification || _processPending || delta < 0)
            throw new InvalidOperationException("GameStateNode expected one _Process per frame after READY notification.");
        _processPending = true;
        _frameCount++;
        _elapsed += delta * TimeScale;
        if (_focusInCount > 0)
        {
            _postResumeFrames++;
            if (_postResumeFrames == 1 || _postResumeFrames == 3)
            {
                Console.WriteLine(
                    $"GODOTCSX_CSHARP_POST_RESUME_FRAME script=GameStateNode instance={_instanceId} cycle={_focusInCount} frame={_frameCount} post_resume_frames={_postResumeFrames} elapsed={_elapsed:F4}");
            }
        }
    }

    public override void _Notification(int what)
    {
        const int NotificationReady = 13, NotificationProcess = 17;
        const int NotificationWmWindowFocusIn = 1004, NotificationWmWindowFocusOut = 1005;
        if (what == NotificationReady)
        {
            if (!_ready || _reportedNotification)
                throw new InvalidOperationException("GameStateNode expected one READY notification after _Ready.");
            _reportedNotification = true;
            if (!Stage0Exports.SceneSoakEnabled)
                Console.WriteLine("GODOTCSX_CHECK_GAMESTATE_NOTIFICATION=PASS");
        }
        else if (what == NotificationProcess)
        {
            if (!_processPending) throw new InvalidOperationException("GameStateNode PROCESS notification without _Process.");
            _processPending = false;
            if (_reportedProcess) return;
            _reportedProcess = true;
            if (!Stage0Exports.SceneSoakEnabled)
                Console.WriteLine($"GODOTCSX_CHECK_GAMESTATE_PROCESS=PASS elapsed={_elapsed}");
        }
        else if (what == NotificationWmWindowFocusOut && _ready)
        {
            _focusOutCount++;
            Console.WriteLine(
                $"GODOTCSX_CSHARP_LIFECYCLE script=GameStateNode instance={_instanceId} phase=focus_out cycle={_focusOutCount} frame={_frameCount} elapsed={_elapsed:F4}");
        }
        else if (what == NotificationWmWindowFocusIn && _ready)
        {
            _focusInCount++;
            _postResumeFrames = 0;
            Console.WriteLine(
                $"GODOTCSX_CSHARP_LIFECYCLE script=GameStateNode instance={_instanceId} phase=focus_in cycle={_focusInCount} frame={_frameCount} elapsed={_elapsed:F4}");
        }
    }
}
