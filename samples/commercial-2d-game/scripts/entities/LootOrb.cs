#nullable enable
using System;
using Godot;
using StarfallVanguard.State;

namespace StarfallVanguard.Entities;

public sealed class LootOrb : Node2DScript
{
    [Export] public int BaseGoldValue = 25;
    [Export] public Color OrbColor = new(1.0f, 0.84f, 0.18f, 1.0f);
    [Export] public float BobAmplitude = 4.0f;

    private Sprite2D? _orbSprite;
    private Vector2 _basePosition;
    private float _phase;
    private bool _collected;

    public bool IsCollected => _collected || IsDisposed;
    public Vector2 WorldPosition => _basePosition;

    public LootOrb(nint owner) : base(owner)
    {
    }

    public override void _Ready()
    {
        _basePosition = GetPosition();
        AddUserSignal("orb_collected");

        _orbSprite = GetSprite2D("OrbSprite");
        if (_orbSprite != null)
        {
            ImageTexture? tex = GameSessionState.CreateSolidTexture(14, 14, OrbColor);
            if (tex != null) _orbSprite.SetTexture(tex);
            _orbSprite.SetModulate(OrbColor);
        }

        BattleEntityRegistry.RegisterLoot(this);
    }

    public void InitializeDropPosition(Vector2 pos)
    {
        _basePosition = pos;
        SetPosition(pos);
    }

    public void StepBobZeroAlloc(float dt)
    {
        if (_collected || IsDisposed) return;
        _phase += dt * 6.0f;
        float yOff = MathF.Sin(_phase) * BobAmplitude;
        SetPosition(new Vector2(_basePosition.X, _basePosition.Y + yOff));
    }

    public int Collect()
    {
        if (_collected || IsDisposed) return 0;
        _collected = true;
        BattleEntityRegistry.UnregisterLoot(this);
        EmitSignal("orb_collected");
        QueueFree();
        return BaseGoldValue > 0 ? BaseGoldValue : 25;
    }

    protected override void OnDisposing()
    {
        BattleEntityRegistry.UnregisterLoot(this);
    }
}
