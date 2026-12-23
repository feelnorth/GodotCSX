using System;
using Godot;

namespace GodotCSX.Stage0;

internal sealed class HudPanelNode : ControlScript
{
    [Export] public int ScoreLimit = 1000;
    [Export] public bool ShowBanner = false;
    [Export] public string Title = "hud";

    private bool _initialized;
    private bool _ready;
    private bool _reportedNotification;
    private bool _reportedProcess;
    private bool _processPending;

    public HudPanelNode(nint owner) : base(owner) { }

    public override void _Init()
    {
        if (_initialized || ScoreLimit != 1000 || ShowBanner || Title != "hud")
            throw new InvalidOperationException($"HudPanelNode init state invalid. scoreLimit={ScoreLimit}, showBanner={ShowBanner}, title={Title}");
        _initialized = true;
        Console.WriteLine("GODOTCSX_CHECK_HUD_INIT=PASS");
    }

    public override void _Ready()
    {
        Node? parent = GetParent();
        if (!_initialized || _ready || !IsInsideTree() || GetName() != "HudPanel" ||
            parent == null || parent.GetName() != "CSharpScriptPlayer" ||
            ScoreLimit != 2048 || !ShowBanner || Title != "HUD-计分板-🏆")
            throw new InvalidOperationException($"HudPanelNode ready state invalid. initialized={_initialized}, ready={_ready}, insideTree={IsInsideTree()}, name={GetName()}, parent={parent?.GetName()}, scoreLimit={ScoreLimit}, showBanner={ShowBanner}, title={Title}");

        SetSize(new Vector2 { X = 320f, Y = 96f });
        Vector2 size = GetSize();
        bool visibleBefore = IsVisibleInTree();
        SetVisible(false);
        bool visibleHidden = IsVisibleInTree();
        SetVisible(true);
        bool visibleRestored = IsVisibleInTree();
        if (size.X != 320f || size.Y != 96f || !visibleBefore || visibleHidden || !visibleRestored)
            throw new InvalidOperationException($"Control API check failed. size={size.X}x{size.Y}, visibleBefore={visibleBefore}, visibleHidden={visibleHidden}, visibleRestored={visibleRestored}");

        _ready = true;
        Console.WriteLine($"GODOTCSX_CHECK_CONTROL_API=PASS size={size.X}x{size.Y} visible={visibleRestored}");
        Console.WriteLine("GODOTCSX_CHECK_HUD_READY=PASS");
    }

    public override void _Process(double delta)
    {
        if (!_reportedNotification || _processPending || delta < 0)
            throw new InvalidOperationException("HudPanelNode expected one _Process per frame after READY notification.");
        _processPending = true;
    }

    public override void _Notification(int what)
    {
        const int NotificationReady = 13, NotificationProcess = 17;
        if (what == NotificationReady)
        {
            if (!_ready || _reportedNotification)
                throw new InvalidOperationException("HudPanelNode expected one READY notification after _Ready.");
            _reportedNotification = true;
            Console.WriteLine("GODOTCSX_CHECK_HUD_NOTIFICATION=PASS");
        }
        else if (what == NotificationProcess)
        {
            if (!_processPending) throw new InvalidOperationException("HudPanelNode PROCESS notification without _Process.");
            _processPending = false;
            if (_reportedProcess) return;
            _reportedProcess = true;
            Console.WriteLine("GODOTCSX_CHECK_HUD_PROCESS=PASS");
        }
    }
}
