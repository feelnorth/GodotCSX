#nullable enable
using System;
using Godot;
using StarfallVanguard.State;

namespace StarfallVanguard.Entities;

public sealed class EnemyUnit : Node2DScript
{
    [Export] public float MoveSpeed = 95.0f;
    [Export] public int MaxHp = 2;
    [Export] public Color TintColor = new(0.95f, 0.28f, 0.32f, 1.0f);
    [Export] public Vector2 HitboxHalfSize = new(16.0f, 16.0f);

    private Sprite2D? _bodySprite;
    private Sprite2D? _coreSprite;
    private Vector2 _cachedPosition;
    private int _currentHp;
    private bool _defeated;

    public bool IsDefeated => _defeated || IsDisposed;
    public Vector2 CachedPosition => _cachedPosition;

    public EnemyUnit(nint owner) : base(owner)
    {
    }

    public override void _Ready()
    {
        _currentHp = MaxHp > 0 ? MaxHp : 2;
        _cachedPosition = GetPosition();
        AddUserSignal("enemy_defeated");

        _bodySprite = GetSprite2D("BodySprite");
        _coreSprite = GetSprite2D("BodySprite/CoreSprite");
        if (_bodySprite != null)
        {
            ImageTexture? bodyTex = GameSessionState.CreateSolidTexture(24, 24, TintColor);
            if (bodyTex != null) _bodySprite.SetTexture(bodyTex);
            _bodySprite.SetModulate(TintColor);
        }
        if (_coreSprite != null)
        {
            ImageTexture? coreTex = GameSessionState.CreateSolidTexture(10, 10, new Color(1.0f, 0.92f, 0.45f, 1.0f));
            if (coreTex != null) _coreSprite.SetTexture(coreTex);
        }

        BattleEntityRegistry.RegisterEnemy(this);
    }

    public void InitializeSpawnPosition(Vector2 pos)
    {
        _cachedPosition = pos;
        SetPosition(pos);
    }

    public void StepPursuitZeroAlloc(Vector2 targetPos, float dt)
    {
        if (_defeated || IsDisposed) return;
        float dx = targetPos.X - _cachedPosition.X;
        float dy = targetPos.Y - _cachedPosition.Y;
        float distSq = dx * dx + dy * dy;
        if (distSq > 4.0f)
        {
            float invDist = 1.0f / MathF.Sqrt(distSq);
            float step = MoveSpeed * dt;
            _cachedPosition = new Vector2(_cachedPosition.X + dx * invDist * step, _cachedPosition.Y + dy * invDist * step);
            SetPosition(_cachedPosition);
            if (_bodySprite != null)
            {
                _bodySprite.SetFlipH(dx < 0.0f);
            }
        }
    }

    public Rect2 GetWorldHitboxZeroAlloc()
    {
        return new Rect2(
            _cachedPosition.X - HitboxHalfSize.X,
            _cachedPosition.Y - HitboxHalfSize.Y,
            HitboxHalfSize.X * 2.0f,
            HitboxHalfSize.Y * 2.0f);
    }

    public bool ApplyDamage(int amount)
    {
        if (_defeated || IsDisposed) return false;
        _currentHp -= amount > 0 ? amount : 1;
        if (_bodySprite != null)
        {
            _bodySprite.SetModulate(new Color(1.0f, 1.0f, 1.0f, 1.0f));
        }
        if (_currentHp <= 0)
        {
            _defeated = true;
            BattleEntityRegistry.UnregisterEnemy(this);
            EmitSignal("enemy_defeated");
            QueueFree();
            return true;
        }
        return false;
    }

    protected override void OnDisposing()
    {
        BattleEntityRegistry.UnregisterEnemy(this);
    }
}
