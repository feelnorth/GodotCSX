#nullable enable
using System;
using Godot;

namespace SquashTheCreeps3D;

/// <summary>
/// 3D Player CharacterBody3D with WASD/Arrow/Touch movement, jump impulse, top-stomp Mob squash detection,
/// [PersistState] live HMR preservation, and optional autopilot steering hook.
/// </summary>
public partial class Player : CharacterBody3D
{
    [ExportRange(1.0, 50.0, 0.5)]
    public float Speed { get; set; } = 14.0f;

    [ExportRange(10.0, 150.0, 1.0)]
    public float FallAcceleration { get; set; } = 75.0f;

    [ExportRange(5.0, 50.0, 0.5)]
    public float JumpImpulse { get; set; } = 20.0f;

    [ExportRange(5.0, 50.0, 0.5)]
    public float BounceImpulse { get; set; } = 16.0f;

    [Export]
    public Color HeroAccentColor { get; set; } = new Color(0.16f, 0.78f, 0.94f, 1.0f);

    [PersistState]
    public int CurrentScore { get; set; }

    [PersistState]
    public int CurrentCombo { get; set; }

    [PersistState]
    public int JumpsPerformed { get; set; }

    [PersistState]
    public bool IsAlive { get; set; } = true;

    [Signal]
    public delegate void HitEventHandler();

    [GodotNode("Pivot")]
    private Node3D? _pivot = null;

    [GodotNode("AnimationPlayer")]
    private AnimationPlayer? _animPlayer = null;

    [GodotNode("MobDetector")]
    private Area3D? _mobDetector = null;

    private TouchControls? _touchControls;
    private bool _autoPilotActive;
    private Vector3 _autoPilotDir = Vector3.Zero;
    private bool _autoPilotJumpQueued;
    private int _airJumpsRemaining;
    private bool _doubleJumpEnabled;

    public float ScoreMultiplier => 1.0f;
    public string GetGameplayVersionTag() => "v1.0.0";
    public int MaxAirJumps => _doubleJumpEnabled ? 1 : 0;

    public void BindTouchControls(TouchControls? controls) => _touchControls = controls;

    public void ConfigureRules(bool doubleJumpEnabled)
    {
        _doubleJumpEnabled = doubleJumpEnabled;
    }

    public void SetAutoPilotInput(Vector3 moveDir, bool jumpNow)
    {
        _autoPilotActive = true;
        _autoPilotDir = moveDir;
        if (jumpNow)
        {
            _autoPilotJumpQueued = true;
        }
    }

    public void ClearAutoPilot()
    {
        _autoPilotActive = false;
        _autoPilotDir = Vector3.Zero;
        _autoPilotJumpQueued = false;
    }

    public void ResetForRound(Vector3 spawnPos)
    {
        Position = spawnPos;
        Velocity = Vector3.Zero;
        CurrentCombo = 0;
        IsAlive = true;
        _airJumpsRemaining = MaxAirJumps;
        Visible = true;
        if (_pivot != null)
        {
            _pivot.Rotation = Vector3.Zero;
        }
    }

    public override void _Ready()
    {
        if (_mobDetector != null)
        {
            _mobDetector.Connect("body_entered", args =>
            {
                if (!IsAlive || args.Length == 0) return;
                GodotObject? body = args[0].AsGodotObject();
                if (body is Mob mob && !mob.IsSquashed)
                {
                    // Never falsely die when stomping a Creep from above
                    if (Velocity.Y < -0.5f && Position.Y > mob.Position.Y + 0.35f)
                    {
                        return;
                    }
                    Die();
                }
            });
        }
    }

    public void OnAfterHotReload()
    {
        GD.Print($"SQUASH3D_PLAYER_HMR_HOOK version={GetGameplayVersionTag()} scoreMult={ScoreMultiplier} score={CurrentScore} combo={CurrentCombo} pos={Position}");
    }

    public override void _PhysicsProcess(double delta)
    {
        if (!IsAlive) return;

        Vector3 direction = ReadMovementDirection();
        if (direction.LengthSquared() > 1e-4f)
        {
            direction = direction.Normalized();
            if (_pivot != null)
            {
                float targetYaw = MathF.Atan2(-direction.X, -direction.Z);
                Vector3 pivotRot = _pivot.Rotation;
                pivotRot.Y = targetYaw;
                _pivot.Rotation = pivotRot;
            }
            if (_animPlayer != null)
            {
                _animPlayer.SpeedScale = 3.2f;
            }
        }
        else if (_animPlayer != null)
        {
            _animPlayer.SpeedScale = 1.0f;
        }

        Vector3 targetVelocity = Velocity;
        targetVelocity.X = direction.X * Speed;
        targetVelocity.Z = direction.Z * Speed;

        bool onFloor = IsOnFloor();
        if (onFloor)
        {
            _airJumpsRemaining = MaxAirJumps;
        }
        else
        {
            targetVelocity.Y -= FallAcceleration * (float)delta;
        }

        bool wantJump = ConsumeJumpInput();
        if (wantJump)
        {
            if (onFloor)
            {
                targetVelocity.Y = JumpImpulse;
                JumpsPerformed++;
            }
            else if (_airJumpsRemaining > 0)
            {
                targetVelocity.Y = JumpImpulse * 0.92f;
                _airJumpsRemaining--;
                JumpsPerformed++;
            }
        }

        Velocity = targetVelocity;
        MoveAndSlide();

        // Keep player inside playable arena bounds
        Vector3 clamped = Position;
        clamped.X = Math.Clamp(clamped.X, -12.5f, 12.5f);
        clamped.Z = Math.Clamp(clamped.Z, -12.5f, 12.5f);
        if (clamped.Y < 0.0f) clamped.Y = 0.85f;
        Position = clamped;

        // Genuine 3D CharacterBody3D slide collision top-stomp detection
        int collisionCount = GetSlideCollisionCount();
        for (int index = 0; index < collisionCount; index++)
        {
            KinematicCollision3D? collision = GetSlideCollision(index);
            if (collision == null) continue;
            GodotObject? collider = collision.GetCollider();
            if (collider is Mob mob && mob.IsInGroup("mob") && !mob.IsSquashed)
            {
                if (Vector3.Up.Dot(collision.GetNormal()) > 0.1f)
                {
                    CurrentCombo++;
                    int awarded = (int)MathF.Round(10 * ScoreMultiplier);
                    CurrentScore += awarded;
                    mob.Squash(awarded);
                    Vector3 bounceVel = Velocity;
                    bounceVel.Y = BounceImpulse;
                    Velocity = bounceVel;
                    break;
                }
            }
        }

        // Pitch tilt during jump/bounce arc
        if (_pivot != null)
        {
            Vector3 rot = _pivot.Rotation;
            rot.X = Math.Clamp((MathF.PI / 6.0f) * (Velocity.Y / MathF.Max(1.0f, JumpImpulse)), -0.55f, 0.55f);
            _pivot.Rotation = rot;
        }
    }

    private Vector3 ReadMovementDirection()
    {
        if (_autoPilotActive)
        {
            return _autoPilotDir;
        }

        Vector3 dir = Vector3.Zero;
        Input? input = Input.Singleton;
        if (input != null)
        {
            if (input.IsActionPressed("move_right") || input.IsKeyPressed(Key.D) || input.IsKeyPressed(Key.Right)) dir.X += 1.0f;
            if (input.IsActionPressed("move_left") || input.IsKeyPressed(Key.A) || input.IsKeyPressed(Key.Left)) dir.X -= 1.0f;
            if (input.IsActionPressed("move_back") || input.IsKeyPressed(Key.S) || input.IsKeyPressed(Key.Down)) dir.Z += 1.0f;
            if (input.IsActionPressed("move_forward") || input.IsKeyPressed(Key.W) || input.IsKeyPressed(Key.Up)) dir.Z -= 1.0f;
        }

        if (_touchControls != null)
        {
            Vector2 tv = _touchControls.MoveVector;
            if (tv.LengthSquared() > 0.01f)
            {
                dir.X += tv.X;
                dir.Z += tv.Y;
            }
        }

        return dir;
    }

    private bool ConsumeJumpInput()
    {
        if (_autoPilotActive)
        {
            bool j = _autoPilotJumpQueued;
            _autoPilotJumpQueued = false;
            return j;
        }

        bool pressed = false;
        Input? input = Input.Singleton;
        if (input != null && (input.IsActionJustPressed("jump") || input.IsKeyPressed(Key.Space)))
        {
            pressed = true;
        }
        if (_touchControls != null && _touchControls.ConsumeJumpPressed())
        {
            pressed = true;
        }
        return pressed;
    }

    public void Die()
    {
        if (!IsAlive) return;
        IsAlive = false;
        Velocity = Vector3.Zero;
        EmitSignal("hit");
    }
}
