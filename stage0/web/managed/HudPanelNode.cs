using System;
using Godot;

namespace GodotCSX.Stage0;

internal sealed class HudPanelNode : ControlScript
{
    private static int _nextInstanceId;
    [Export] public int ScoreLimit = 1000;
    [Export] public bool ShowBanner = false;
    [Export] public string Title = "hud";

    private int _instanceId;
    private bool _initialized;
    private bool _ready;
    private bool _reportedNotification;
    private bool _reportedProcess;
    private bool _processPending;
    private int _frameCount;
    private readonly int[] _activeTouchIds = new int[16];
    private int _activeTouchCount;
    private int _touchCount;
    private int _completedTapCount;
    private int _cancelCount;
    private int _focusOutCount;
    private int _focusInCount;
    private int _postResumeFrames;
    private int _soakGeneration;
    private long _lastSoakGateId;
    private long _lastSoakSuspendFrame;
    private int _soakGateJoinCount;
    private int _soakGateCleanupCount;

    public HudPanelNode(nint owner) : base(owner) { }

    internal int SoakGeneration => _soakGeneration;
    internal long LastSoakGateId => _lastSoakGateId;
    internal long LastSoakSuspendFrame => _lastSoakSuspendFrame;
    internal int SoakGateJoinCount => _soakGateJoinCount;
    internal int SoakGateCleanupCount => _soakGateCleanupCount;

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

    public override void _Init()
    {
        if (_initialized || ScoreLimit != 1000 || ShowBanner || Title != "hud")
            throw new InvalidOperationException($"HudPanelNode init state invalid. scoreLimit={ScoreLimit}, showBanner={ShowBanner}, title={Title}");
        _instanceId = ++_nextInstanceId;
        _soakGeneration = Stage0Exports.CurrentSoakGeneration;
        _initialized = true;
        if (!Stage0Exports.SceneSoakEnabled)
            Console.WriteLine("GODOTCSX_CHECK_HUD_INIT=PASS");
    }

    public override void _Ready()
    {
        Node? parent = GetParent();
        string nodeName = GetName();
        if (Stage0Exports.SceneSoakEnabled && nodeName == "ArenaHud")
        {
            if (!_initialized || _ready || !IsInsideTree() || parent == null || parent.GetName() != "SoakArenaRoot" ||
                ScoreLimit != 4096 || ShowBanner || Title != "Arena-B-HUD")
                throw new InvalidOperationException($"ArenaHud ready state invalid. scoreLimit={ScoreLimit}, showBanner={ShowBanner}, title={Title}");
            SetSize(new Vector2 { X = 280f, Y = 80f });
            Vector2 arenaSize = GetSize();
            if (arenaSize.X != 280f || arenaSize.Y != 80f)
                throw new InvalidOperationException($"ArenaHud Control API check failed: {arenaSize.X}x{arenaSize.Y}");
            Stage0Exports.ActiveHudScript = this;
            _ready = true;
            return;
        }
        bool dataPatchMounted = Environment.GetEnvironmentVariable("GODOTCSX_DATA_PATCH_MOUNTED") == "1";
        string cfgVersion = Environment.GetEnvironmentVariable("GODOTCSX_CONFIG_VERSION") ?? "1";
        string cfgBanner = Environment.GetEnvironmentVariable("GODOTCSX_CONFIG_BANNER_LABEL") ?? "base-v1";
        string cfgMultiplier = Environment.GetEnvironmentVariable("GODOTCSX_CONFIG_BONUS_MULTIPLIER") ?? "1";
        bool exportValid = dataPatchMounted
            ? (ScoreLimit > 0 && !string.IsNullOrEmpty(Title))
            : (ScoreLimit == 2048 && ShowBanner && Title == "HUD-计分板-🏆");
        if (!_initialized || _ready || !IsInsideTree() || nodeName != "HudPanel" ||
            parent == null || parent.GetName() != "CSharpScriptPlayer" || !exportValid)
            throw new InvalidOperationException($"HudPanelNode ready state invalid. initialized={_initialized}, ready={_ready}, insideTree={IsInsideTree()}, name={nodeName}, childCount={GetChildCount()}, parent={parent?.GetName()}, scoreLimit={ScoreLimit}, showBanner={ShowBanner}, title={Title}, patchMounted={dataPatchMounted}");

        SetSize(new Vector2 { X = 320f, Y = 96f });
        Vector2 size = GetSize();
        bool visibleBefore = IsVisibleInTree();
        SetVisible(false);
        bool visibleHidden = IsVisibleInTree();
        SetVisible(true);
        bool visibleRestored = IsVisibleInTree();
        if (size.X != 320f || size.Y != 96f || !visibleBefore || visibleHidden || !visibleRestored)
            throw new InvalidOperationException($"Control API check failed. size={size.X}x{size.Y}, visibleBefore={visibleBefore}, visibleHidden={visibleHidden}, visibleRestored={visibleRestored}");

        Stage0Exports.ActiveHudScript = this;
        _ready = true;
        if (!Stage0Exports.SceneSoakEnabled)
        {
            Console.WriteLine($"GODOTCSX_CHECK_CONTROL_API=PASS size={size.X}x{size.Y} visible={visibleRestored}");
            Console.WriteLine($"GODOTCSX_SCENE_DATA_STATE script=HudPanelNode patch_mounted={(dataPatchMounted ? 1 : 0)} score_limit={ScoreLimit} show_banner={ShowBanner} title={Title} config_version={cfgVersion} banner_label={cfgBanner} bonus_multiplier={cfgMultiplier}");
            Console.WriteLine("GODOTCSX_CHECK_HUD_READY=PASS");
        }
    }

    internal void OnTouchInput(int phase, int index, int cancelReason, double x, double y)
    {
        if (!_ready) return;
        string phaseName;
        string cancelReasonName = cancelReason == 2 ? "wx.onHide" : (cancelReason == 1 ? "platform" : "none");
        bool isCancel = phase == 3;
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
                _activeTouchIds[_activeTouchCount++] = index;
            }
            _touchCount++;
        }
        else if (phase == 2)
        {
            phaseName = "move";
        }
        else
        {
            phaseName = isCancel ? "cancel" : "end";
            int found = -1;
            for (int i = 0; i < _activeTouchCount; i++)
            {
                if (_activeTouchIds[i] == index) { found = i; break; }
            }
            if (found >= 0)
            {
                for (int i = found; i < _activeTouchCount - 1; i++)
                {
                    _activeTouchIds[i] = _activeTouchIds[i + 1];
                }
                _activeTouchCount--;
            }
            if (isCancel) _cancelCount++;
            else _completedTapCount++;
        }

        // Observable distinction: active press narrows width to 280; normal end commits tap height step;
        // touchcancel resets height cleanly to 96 without incrementing completed_taps.
        float targetWidth = _activeTouchCount > 0 ? 280f : 320f;
        float targetHeight = isCancel
            ? 96f
            : (_activeTouchCount > 0
                ? 96f + ((_touchCount % 4) * 12f)
                : 96f + ((_completedTapCount % 4) * 12f));
        SetSize(new Vector2 { X = targetWidth, Y = targetHeight });
        Vector2 actualSize = GetSize();
        Console.WriteLine(
            $"GODOTCSX_HUD_TOUCH_FEEDBACK script=HudPanelNode instance={_instanceId} frame={_frameCount} phase={phaseName} cancel_reason={cancelReasonName} size={actualSize.X:F0}x{actualSize.Y:F0} active={_activeTouchCount} touches={_touchCount} completed_taps={_completedTapCount} cancels={_cancelCount} pos={x:F1},{y:F1}");
    }

    public override void _Process(double delta)
    {
        if (!_reportedNotification || _processPending || delta < 0)
            throw new InvalidOperationException("HudPanelNode expected one _Process per frame after READY notification.");
        _processPending = true;
        _frameCount++;
        if (_focusInCount > 0)
        {
            _postResumeFrames++;
            if (_postResumeFrames == 1 || _postResumeFrames == 3)
            {
                Console.WriteLine(
                    $"GODOTCSX_CSHARP_POST_RESUME_FRAME script=HudPanelNode instance={_instanceId} cycle={_focusInCount} frame={_frameCount} post_resume_frames={_postResumeFrames} active_touches={_activeTouchCount} touches={_touchCount}");
            }
        }
    }

    internal bool VerifyParentPositionY(float expectedY, out float observedY)
    {
        Node? parent = GetParent();
        if (parent == null || !parent.Handle.IsValid)
        {
            observedY = float.NaN;
            return false;
        }
        Vector2 parentPos = GodotNative.Node2DGetPosition(parent.Handle.Instance);
        observedY = parentPos.Y;
        return MathF.Abs(parentPos.Y - expectedY) < 0.01f;
    }

    public override void _Notification(int what)
    {
        const int NotificationReady = 13, NotificationProcess = 17;
        const int NotificationWmWindowFocusIn = 1004, NotificationWmWindowFocusOut = 1005;
        if (what == NotificationReady)
        {
            if (!_ready || _reportedNotification)
                throw new InvalidOperationException("HudPanelNode expected one READY notification after _Ready.");
            _reportedNotification = true;
            if (!Stage0Exports.SceneSoakEnabled)
                Console.WriteLine("GODOTCSX_CHECK_HUD_NOTIFICATION=PASS");
        }
        else if (what == NotificationProcess)
        {
            if (!_processPending) throw new InvalidOperationException("HudPanelNode PROCESS notification without _Process.");
            _processPending = false;
            if (_reportedProcess) return;
            _reportedProcess = true;
            if (!Stage0Exports.SceneSoakEnabled)
                Console.WriteLine("GODOTCSX_CHECK_HUD_PROCESS=PASS");
        }
        else if (what == NotificationWmWindowFocusOut && _ready)
        {
            _focusOutCount++;
            Console.WriteLine(
                $"GODOTCSX_CSHARP_LIFECYCLE script=HudPanelNode instance={_instanceId} phase=focus_out cycle={_focusOutCount} frame={_frameCount} active_touches={_activeTouchCount} touches={_touchCount}");
        }
        else if (what == NotificationWmWindowFocusIn && _ready)
        {
            _focusInCount++;
            _postResumeFrames = 0;
            Console.WriteLine(
                $"GODOTCSX_CSHARP_LIFECYCLE script=HudPanelNode instance={_instanceId} phase=focus_in cycle={_focusInCount} frame={_frameCount} active_touches={_activeTouchCount} touches={_touchCount}");
        }
    }
}
