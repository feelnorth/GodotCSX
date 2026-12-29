#nullable enable
using System;
using Godot;

namespace SquashTheCreeps3D;

/// <summary>
/// Pure Godot StyleBoxFlat (zero external texture) multi-touch virtual joystick + JUMP button
/// for mobile, Android, Web H5, and WeChat MiniGame touchscreens (plus mouse click/drag desktop testing).
/// </summary>
public partial class TouchControls : Control
{
    [ExportRange(24.0, 120.0, 2.0)]
    public float MaxJoystickRadius { get; set; } = 54.0f;

    [GodotNode("JoystickBase")]
    private Panel? _joyBase = null;

    [GodotNode("JoystickBase/JoystickKnob")]
    private Panel? _joyKnob = null;

    [GodotNode("JumpButton")]
    private Panel? _jumpBtn = null;

    private int _stickTouchId = -1;
    private int _jumpTouchId = -1;
    private bool _mouseDraggingStick;
    private bool _jumpPressedLatch;
    private Vector2 _moveVector = Vector2.Zero;
    private Vector2 _knobRestPos = new(48f, 48f);

    public Vector2 MoveVector => _moveVector;
    public bool JumpHeld => _jumpTouchId >= 0;
    public int TouchEventsProcessed { get; private set; }

    public override void _Ready()
    {
        ApplyStyleBox(_joyBase, new Color(0.10f, 0.16f, 0.26f, 0.52f), new Color(0.32f, 0.78f, 0.98f, 0.80f), 80, 3);
        ApplyStyleBox(_joyKnob, new Color(0.24f, 0.82f, 0.98f, 0.88f), new Color(0.92f, 0.98f, 1.0f, 0.95f), 32, 2);
        ApplyStyleBox(_jumpBtn, new Color(0.96f, 0.52f, 0.16f, 0.84f), new Color(1.0f, 0.88f, 0.52f, 0.95f), 72, 3);

        if (_joyKnob != null)
        {
            _knobRestPos = _joyKnob.Position;
        }
    }

    public bool ConsumeJumpPressed()
    {
        bool val = _jumpPressedLatch;
        _jumpPressedLatch = false;
        return val;
    }

    public override void _Input(InputEvent @event)
    {
        if (@event is InputEventScreenTouch st)
        {
            TouchEventsProcessed++;
            HandlePointerPressOrRelease(st.Index, st.Position, st.IsPressed());
        }
        else if (@event is InputEventScreenDrag sd)
        {
            TouchEventsProcessed++;
            HandlePointerMove(sd.Index, sd.Position);
        }
        else if (@event is InputEventMouseButton mb && mb.ButtonIndex == MouseButton.Left)
        {
            HandlePointerPressOrRelease(-100, mb.Position, mb.IsPressed());
            _mouseDraggingStick = mb.IsPressed() && _stickTouchId == -100;
        }
        else if (@event is InputEventMouseMotion mm && _mouseDraggingStick)
        {
            HandlePointerMove(-100, mm.Position);
        }
    }

    /// <summary>
    /// Exercises the exact Godot InputEventScreenTouch + InputEventScreenDrag multi-touch pipeline
    /// to verify joystick displacement and simultaneous JUMP press on automated hosts.
    /// </summary>
    public bool RunSelfTouchProbe()
    {
        Vector2 stickCenter = GetJoystickCenterGlobal();
        Vector2 jumpCenter = GetJumpCenterGlobal();

        using var stickDown = new InputEventScreenTouch();
        stickDown.Index = 0;
        stickDown.Position = stickCenter;
        stickDown.SetPressed(true);
        _Input(stickDown);

        using var stickDrag = new InputEventScreenDrag();
        stickDrag.Index = 0;
        stickDrag.Position = stickCenter + new Vector2(MaxJoystickRadius * 0.85f, -MaxJoystickRadius * 0.4f);
        _Input(stickDrag);

        using var jumpDown = new InputEventScreenTouch();
        jumpDown.Index = 1;
        jumpDown.Position = jumpCenter;
        jumpDown.SetPressed(true);
        _Input(jumpDown);

        bool moveOk = _moveVector.X > 0.5f && _moveVector.Y < -0.2f;
        bool jumpOk = ConsumeJumpPressed() && JumpHeld;

        using var stickUp = new InputEventScreenTouch();
        stickUp.Index = 0;
        stickUp.Position = stickCenter;
        stickUp.SetPressed(false);
        _Input(stickUp);

        using var jumpUp = new InputEventScreenTouch();
        jumpUp.Index = 1;
        jumpUp.Position = jumpCenter;
        jumpUp.SetPressed(false);
        _Input(jumpUp);

        bool releasedOk = _moveVector.LengthSquared() < 0.001f && !JumpHeld;
        return moveOk && jumpOk && releasedOk && TouchEventsProcessed >= 5;
    }

    private void HandlePointerPressOrRelease(int pointerId, Vector2 pos, bool pressed)
    {
        if (pressed)
        {
            if (_jumpBtn != null && _jumpTouchId < 0 && IsInsideControl(_jumpBtn, pos, 18f))
            {
                _jumpTouchId = pointerId;
                _jumpPressedLatch = true;
                return;
            }
            if (_joyBase != null && _stickTouchId < 0 && IsInsideControl(_joyBase, pos, 28f))
            {
                _stickTouchId = pointerId;
                UpdateStickFromPosition(pos);
            }
        }
        else
        {
            if (pointerId == _stickTouchId)
            {
                _stickTouchId = -1;
                _moveVector = Vector2.Zero;
                if (_joyKnob != null) _joyKnob.SetPosition(_knobRestPos);
            }
            if (pointerId == _jumpTouchId)
            {
                _jumpTouchId = -1;
            }
        }
    }

    private void HandlePointerMove(int pointerId, Vector2 pos)
    {
        if (pointerId == _stickTouchId)
        {
            UpdateStickFromPosition(pos);
        }
    }

    private void UpdateStickFromPosition(Vector2 pointerPos)
    {
        Vector2 center = GetJoystickCenterGlobal();
        Vector2 offset = pointerPos - center;
        float radius = MathF.Max(16f, MaxJoystickRadius);
        float len = offset.Length();
        if (len > radius)
        {
            offset = (offset / len) * radius;
        }
        _moveVector = offset / radius;
        if (_joyKnob != null)
        {
            _joyKnob.SetPosition(_knobRestPos + offset);
        }
    }

    private Vector2 GetJoystickCenterGlobal()
    {
        if (_joyBase != null)
        {
            Rect2 r = _joyBase.GetGlobalRect();
            if (r.Size.X > 1f && r.Size.Y > 1f)
            {
                return r.Position + r.Size * 0.5f;
            }
        }
        return new Vector2(124f, 596f);
    }

    private Vector2 GetJumpCenterGlobal()
    {
        if (_jumpBtn != null)
        {
            Rect2 r = _jumpBtn.GetGlobalRect();
            if (r.Size.X > 1f && r.Size.Y > 1f)
            {
                return r.Position + r.Size * 0.5f;
            }
        }
        return new Vector2(1164f, 604f);
    }

    private static bool IsInsideControl(Control ctrl, Vector2 pos, float padding)
    {
        Rect2 r = ctrl.GetGlobalRect();
        if (r.Size.X <= 1f || r.Size.Y <= 1f) return false;
        return pos.X >= r.Position.X - padding &&
               pos.Y >= r.Position.Y - padding &&
               pos.X <= r.Position.X + r.Size.X + padding &&
               pos.Y <= r.Position.Y + r.Size.Y + padding;
    }

    private static void ApplyStyleBox(Panel? panel, Color bg, Color border, int radius, int borderWidth)
    {
        if (panel == null) return;
        var sb = new StyleBoxFlat();
        sb.BgColor = bg;
        sb.BorderColor = border;
        sb.SetCornerRadiusAll(radius);
        sb.SetBorderWidthAll(borderWidth);
        panel.AddThemeStyleboxOverride("panel", sb);
    }
}
