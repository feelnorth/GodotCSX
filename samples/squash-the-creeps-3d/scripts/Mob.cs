#nullable enable
using System;
using Godot;

namespace SquashTheCreeps3D;

/// <summary>
/// 3D Creep enemy (CharacterBody3D) spawned along SpawnPath and squashed when Player lands from above.
/// </summary>
public partial class Mob : CharacterBody3D
{
    [ExportRange(2.0, 30.0, 0.5)]
    public float MinSpeed { get; set; } = 7.0f;

    [ExportRange(4.0, 40.0, 0.5)]
    public float MaxSpeed { get; set; } = 12.0f;

    [Signal]
    public delegate void SquashedEventHandler(int points);

    [GodotNode("Pivot")]
    private Node3D? _pivot = null;

    [GodotNode("AnimationPlayer")]
    private AnimationPlayer? _animPlayer = null;

    private static readonly Random Rng = new(46205);
    private bool _squashed;
    private double _squashDisposeTimer;

    public bool IsSquashed => _squashed;

    public override void _Ready()
    {
        AddToGroup("mob");
    }

    public void Initialize(Vector3 startPosition, Vector3 playerPosition, float speedScale = 1.0f, float yawJitterRadians = 0.45f)
    {
        AddToGroup("mob");
        _squashed = false;
        _squashDisposeTimer = 0.0;

        Vector3 target = new(playerPosition.X, startPosition.Y, playerPosition.Z);
        if ((target - startPosition).LengthSquared() < 0.01f)
        {
            target = startPosition + Vector3.Forward;
        }

        LookAtFromPosition(startPosition, target, Vector3.Up);
        float randomYaw = (float)((Rng.NextDouble() * 2.0 - 1.0) * yawJitterRadians);
        Vector3 rot = Rotation;
        rot.Y += randomYaw;
        Rotation = rot;

        float speed = (float)(MinSpeed + Rng.NextDouble() * Math.Max(0.5f, MaxSpeed - MinSpeed)) * MathF.Max(0.2f, speedScale);
        float yaw = Rotation.Y;
        // Forward direction in Godot 3D (-Z rotated by Y yaw)
        Vector3 forward = new(-MathF.Sin(yaw), 0f, -MathF.Cos(yaw));
        Velocity = forward * speed;

        if (_animPlayer != null)
        {
            _animPlayer.SpeedScale = Math.Clamp(speed / MathF.Max(1.0f, MinSpeed), 0.75f, 2.2f);
            _animPlayer.Play("float");
        }
    }

    public override void _PhysicsProcess(double delta)
    {
        if (_squashed)
        {
            _squashDisposeTimer -= delta;
            if (_squashDisposeTimer <= 0.0)
            {
                QueueFree();
            }
            return;
        }

        Vector3 v = Velocity;
        if (!IsOnFloor())
        {
            v.Y -= 32.0f * (float)delta;
        }
        else if (v.Y < 0f)
        {
            v.Y = 0f;
        }
        Velocity = v;
        MoveAndSlide();

        Vector3 p = Position;
        if (MathF.Abs(p.X) > 25.0f || MathF.Abs(p.Z) > 25.0f || p.Y < -8.0f)
        {
            QueueFree();
        }
    }

    public void Squash(int points = 10)
    {
        if (_squashed) return;
        _squashed = true;
        Velocity = Vector3.Zero;
        CollisionLayer = 0;
        CollisionMask = 0;

        if (_pivot != null)
        {
            _pivot.Scale = new Vector3(1.45f, 0.2f, 1.45f);
        }
        if (_animPlayer != null)
        {
            _animPlayer.Stop();
        }

        EmitSignal("squashed", points);
        _squashDisposeTimer = 0.06;
    }
}
