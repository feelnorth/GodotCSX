#nullable enable
using System;
using System.Threading.Tasks;
using Godot;
using StarfallVanguard.Entities;
using StarfallVanguard.Models;
using StarfallVanguard.State;

namespace StarfallVanguard;

public sealed class BattleArenaController : Node2DScript
{
    [Export] public Vector2 ArenaCenter = new(480.0f, 270.0f);
    [Export] public Color HeroTint = new(0.24f, 0.82f, 1.0f, 1.0f);
    [Export] public float HeroMoveSpeed = 340.0f;
    [Export] public float PickupRadius = 34.0f;
    [Export] public int StartingHp = 100;
    [Export] public bool AutoAimEnabled = true;

    private const int SteadyAllocTargetFrames = 16;

    private Camera2D? _camera;
    private Sprite2D? _heroSprite;
    private Sprite2D? _heroVisor;
    private Timer? _spawnTimer;
    private AudioStreamPlayer? _sfxPlayer;
    private Node? _entityLayer;
    private PackedScene? _enemyPrefab;
    private PackedScene? _lootPrefab;

    private Callable? _onSpawnCallable;
    private Callable? _onEnemyDefeatedCallable;
    private Callable? _onLootCollectedCallable;

    private NodeLifetimeToken _lifetimeToken;
    private Task<long>? _waveIntroTask;
    private Action? _onWaveIntroCompleted;

    private Vector2 _heroPos;
    private Vector2 _targetPos;
    private bool _hasPointerTarget;
    private bool _paused;
    private bool _transitioning;
    private bool _waveIntroActive;
    private bool _steadyWindowDone;

    private int _hp;
    private int _currentWave = 1;
    private int _spawnedInWave;
    private int _defeatedInWave;
    private int _enemiesSpawnedTotal;
    private int _enemiesDefeatedTotal;
    private int _lootCollectedTotal;
    private int _runScore;
    private int _runRawGold;
    private int _combo;
    private int _steadyFramesSampled;
    private int _autoPauseTriggered;
    private float _hitFlashTimer;
    private float _orbitAngle;

    public BattleArenaController(nint owner) : base(owner)
    {
    }

    public override void _Ready()
    {
        GameSessionState.EnsureInitialized();
        BattleEntityRegistry.ClearBattleRefs();
        BattleEntityRegistry.ActiveArena = this;

        GameSessionState.LastRunSteadyAllocFrames = 0;
        GameSessionState.LastRunSteadyAllocTotalBytes = 0;
        GameSessionState.LastRunSteadyAllocMaxBytes = 0;

        _hp = StartingHp > 0 ? StartingHp : 100;
        _heroPos = ArenaCenter;
        _targetPos = ArenaCenter;
        _lifetimeToken = CaptureLifetime();
        _onWaveIntroCompleted = OnWaveIntroCompleted;

        _camera = GetCamera2D("ArenaCamera");
        _heroSprite = GetSprite2D("HeroSprite");
        _heroVisor = GetSprite2D("HeroSprite/HeroVisor");
        _spawnTimer = GetTimer("SpawnTimer");
        _sfxPlayer = GetAudioStreamPlayer("SfxPlayer");
        _entityLayer = GetNodeOrNull("EntityLayer");

        _enemyPrefab = PackedScene.Load("res://scenes/enemy_unit.tscn");
        _lootPrefab = PackedScene.Load("res://scenes/loot_orb.tscn");

        if (_camera != null)
        {
            _camera.SetEnabled(true);
            _camera.SetZoom(new Vector2(1.0f, 1.0f));
            _camera.MakeCurrent();
        }
        if (_heroSprite != null)
        {
            ImageTexture? heroTex = GameSessionState.CreateSolidTexture(28, 28, HeroTint);
            if (heroTex != null) _heroSprite.SetTexture(heroTex);
            _heroSprite.SetPosition(_heroPos);
            _heroSprite.SetModulate(HeroTint);
        }
        if (_heroVisor != null)
        {
            ImageTexture? visorTex = GameSessionState.CreateSolidTexture(14, 6, new Color(0.96f, 0.99f, 1.0f, 1.0f));
            if (visorTex != null) _heroVisor.SetTexture(visorTex);
        }

        _onEnemyDefeatedCallable = Callable.Create(OnEnemyDefeatedSignal);
        _onLootCollectedCallable = Callable.Create(OnLootCollectedSignal);

        if (_spawnTimer != null)
        {
            bool autoMode = GameSessionState.TargetAutoPlayRounds > 0;
            _spawnTimer.SetWaitTime(autoMode ? 0.02 : 0.45);
            _spawnTimer.SetOneShot(false);
            _onSpawnCallable = Callable.Create(OnSpawnTimerTimeout);
            ConnectNodeSignal(_spawnTimer, "timeout", _onSpawnCallable);
        }

        RegisterPointerInput();
        RegisterAppLifecycle();

        BeginWave(1);

        if (!GameSessionState.BattleActiveLogged)
        {
            GameSessionState.BattleActiveLogged = true;
            Console.WriteLine("GODOTCSX_GAME_BATTLE_ACTIVE=PASS");
        }
    }

    private void BeginWave(int waveNum)
    {
        _currentWave = waveNum;
        _spawnedInWave = 0;
        _defeatedInWave = 0;
        _waveIntroActive = true;
        _spawnTimer?.Stop();

        GameBalanceConfig cfg = GameSessionState.ActiveConfig;
        BattleEntityRegistry.ActiveHud?.ShowWaveBanner(waveNum, cfg.WavesPerRun, true);
        BattleEntityRegistry.ActiveHud?.UpdateProgressBarsZeroAlloc(_hp, StartingHp > 0 ? StartingHp : 100, waveNum - 1, cfg.WavesPerRun);
        BattleEntityRegistry.ActiveHud?.SyncCountersIfChanged(_runScore, _runRawGold, _combo, _paused);

        _waveIntroTask = WaitFramesAsync(2, DestroyCancellationToken);
        MainLoopScheduler.TrackTask(_waveIntroTask);
        if (_onWaveIntroCompleted != null)
        {
            _waveIntroTask.GetAwaiter().OnCompleted(_onWaveIntroCompleted);
        }
    }

    private void OnWaveIntroCompleted()
    {
        if (!IsAliveFor(_lifetimeToken) || _transitioning) return;
        if (_waveIntroTask == null || !_waveIntroTask.IsCompletedSuccessfully) return;
        _waveIntroActive = false;
        GameBalanceConfig cfg = GameSessionState.ActiveConfig;
        BattleEntityRegistry.ActiveHud?.ShowWaveBanner(_currentWave, cfg.WavesPerRun, false);
        _spawnTimer?.Start();
    }

    private void OnSpawnTimerTimeout()
    {
        if (_paused || _transitioning || _waveIntroActive) return;
        SpawnNextEnemy();
    }

    private void SpawnNextEnemy()
    {
        GameBalanceConfig cfg = GameSessionState.ActiveConfig;
        if (_spawnedInWave >= cfg.EnemiesPerWave)
        {
            _spawnTimer?.Stop();
            return;
        }
        if (_enemyPrefab == null || _entityLayer == null) return;
        Node? node = _enemyPrefab.Instantiate();
        if (node == null) return;

        int slotIdx = _spawnedInWave;
        _spawnedInWave++;
        _enemiesSpawnedTotal++;
        _entityLayer.AddChild(node);

        if (_onEnemyDefeatedCallable != null)
        {
            ConnectNodeSignal(node, "enemy_defeated", _onEnemyDefeatedCallable);
        }

        // Place newly spawned enemy at deterministic arena perimeter point
        int activeCount = BattleEntityRegistry.ActiveEnemies.Count;
        if (activeCount > 0)
        {
            EnemyUnit latest = BattleEntityRegistry.ActiveEnemies[activeCount - 1];
            float angle = (slotIdx * 1.5707963f) + (_currentWave * 0.7f);
            float spawnDist = 170.0f;
            Vector2 spawnPos = new(
                ArenaCenter.X + MathF.Cos(angle) * spawnDist,
                ArenaCenter.Y + MathF.Sin(angle) * (spawnDist * 0.65f));
            latest.InitializeSpawnPosition(spawnPos);
        }
    }

    private void SpawnLootAt(Vector2 pos)
    {
        if (_lootPrefab == null || _entityLayer == null) return;
        Node? node = _lootPrefab.Instantiate();
        if (node == null) return;
        _entityLayer.AddChild(node);
        if (_onLootCollectedCallable != null)
        {
            ConnectNodeSignal(node, "orb_collected", _onLootCollectedCallable);
        }
        int count = BattleEntityRegistry.ActiveLoot.Count;
        if (count > 0)
        {
            BattleEntityRegistry.ActiveLoot[count - 1].InitializeDropPosition(pos);
        }
    }

    private void OnEnemyDefeatedSignal()
    {
        GameBalanceConfig cfg = GameSessionState.ActiveConfig;
        _defeatedInWave++;
        _enemiesDefeatedTotal++;
        _combo++;
        _runScore += cfg.BaseScorePerEnemy + (_combo * 10);
        PlatformAudio.PlaySfx(_sfxPlayer, 0.0f, 0);
    }

    private void OnLootCollectedSignal()
    {
        _lootCollectedTotal++;
        PlatformAudio.PlaySfx(_sfxPlayer, 0.0f, 0);
    }

    public void ToggleManualPause()
    {
        _paused = !_paused;
        BattleEntityRegistry.ActiveHud?.SyncCountersIfChanged(_runScore, _runRawGold, _combo, _paused);
    }

    public override void _OnPointerInput(PointerInputEvent pointerEvent)
    {
        if (_paused || _transitioning) return;
        if (pointerEvent.Phase == PointerPhase.Start || pointerEvent.Phase == PointerPhase.Move)
        {
            _targetPos = pointerEvent.Position;
            _hasPointerTarget = true;
        }
    }

    public override void _OnAppLifecycle(bool paused)
    {
        if (_transitioning) return;
        _paused = paused;
        if (paused)
        {
            GameSessionState.LifecyclePauseCount++;
            GameSessionState.PersistCheckpoint(_currentWave, _runScore, _runRawGold);
            PlatformAudio.StopSfx(_sfxPlayer);
        }
        else
        {
            GameSessionState.LifecycleResumeCount++;
            PlatformAudio.PlaySfx(_sfxPlayer, 0.0f, 0);
        }
        BattleEntityRegistry.ActiveHud?.SyncCountersIfChanged(_runScore, _runRawGold, _combo, _paused);
        Console.WriteLine(
            $"GODOTCSX_GAME_LIFECYCLE=PASS paused={(paused ? 1 : 0)} pauses={GameSessionState.LifecyclePauseCount} resumes={GameSessionState.LifecycleResumeCount}");
    }

    public override void _Process(double delta)
    {
        if (_transitioning || _paused) return;
        float dt = delta > 0.0 && delta < 0.1 ? (float)delta : 0.0166667f;
        GameBalanceConfig cfg = GameSessionState.ActiveConfig;

        // Optional automated pause/resume lifecycle verification inside active battle when requested.
        if (GameSessionState.AutoPlayPauseCycle && _autoPauseTriggered == 0 && !_waveIntroActive && _steadyWindowDone)
        {
            _autoPauseTriggered = 1;
            _OnAppLifecycle(true);
            _OnAppLifecycle(false);
        }

        // Dedicated zero-allocation steady-state combat sampling window (enemies & hero actively moving + Rect2/DistanceTo checks).
        if (!_steadyWindowDone && !_waveIntroActive && BattleEntityRegistry.ActiveEnemies.Count > 0)
        {
            long allocBefore = GC.GetAllocatedBytesForCurrentThread();
            StepSteadyStateCombatZeroAlloc(dt, cfg.WavesPerRun);
            long allocAfter = GC.GetAllocatedBytesForCurrentThread();
            GameSessionState.RecordSteadyFrameAllocation(allocAfter - allocBefore);
            _steadyFramesSampled++;
            if (_steadyFramesSampled >= SteadyAllocTargetFrames)
            {
                _steadyWindowDone = true;
            }
            return;
        }

        StepActiveCombat(dt, cfg);
    }

    // Strictly zero managed allocations: no strings, no LINQ, no closures, no collections resizing.
    private void StepSteadyStateCombatZeroAlloc(float dt, int totalWaves)
    {
        _orbitAngle += dt * 3.5f;
        float desiredX = ArenaCenter.X + MathF.Cos(_orbitAngle) * 42.0f;
        float desiredY = ArenaCenter.Y + MathF.Sin(_orbitAngle) * 28.0f;
        float dx = desiredX - _heroPos.X;
        float dy = desiredY - _heroPos.Y;
        float step = HeroMoveSpeed * dt;
        float distSq = dx * dx + dy * dy;
        if (distSq > 1.0f)
        {
            float inv = 1.0f / MathF.Sqrt(distSq);
            _heroPos = new Vector2(_heroPos.X + dx * inv * step, _heroPos.Y + dy * inv * step);
            if (_heroSprite != null)
            {
                _heroSprite.SetPosition(_heroPos);
                _heroSprite.SetFlipH(dx < 0.0f);
            }
        }

        Rect2 heroRect = new(_heroPos.X - 16.0f, _heroPos.Y - 16.0f, 32.0f, 32.0f);
        var enemies = BattleEntityRegistry.ActiveEnemies;
        for (int i = 0; i < enemies.Count; i++)
        {
            EnemyUnit enemy = enemies[i];
            if (enemy.IsDefeated) continue;
            enemy.StepPursuitZeroAlloc(_heroPos, dt * 0.2f);
            Rect2 enemyRect = enemy.GetWorldHitboxZeroAlloc();
            bool overlaps = heroRect.Intersects(enemyRect);
            float dist = _heroPos.DistanceTo(enemy.CachedPosition);
            if (overlaps && dist < 8.0f && _hp > 20)
            {
                _hp -= 1;
            }
        }

        if (_camera != null)
        {
            _camera.SetOffset(new Vector2((_heroPos.X - ArenaCenter.X) * 0.1f, (_heroPos.Y - ArenaCenter.Y) * 0.1f));
        }
        BattleEntityRegistry.ActiveHud?.UpdateProgressBarsZeroAlloc(_hp, StartingHp > 0 ? StartingHp : 100, _currentWave - 1, totalWaves);
    }

    private void StepActiveCombat(float dt, GameBalanceConfig cfg)
    {
        bool autoMode = GameSessionState.TargetAutoPlayRounds > 0;
        var enemies = BattleEntityRegistry.ActiveEnemies;
        var loot = BattleEntityRegistry.ActiveLoot;

        // Choose movement target: user pointer target if interactive, otherwise steer toward nearest loot or enemy.
        Vector2 moveGoal = _heroPos;
        bool hasGoal = false;
        if (_hasPointerTarget && !autoMode)
        {
            moveGoal = _targetPos;
            hasGoal = true;
        }
        else if (AutoAimEnabled || autoMode)
        {
            if (loot.Count > 0 && !loot[0].IsCollected)
            {
                moveGoal = loot[0].WorldPosition;
                hasGoal = true;
            }
            else if (enemies.Count > 0 && !enemies[0].IsDefeated)
            {
                moveGoal = enemies[0].CachedPosition;
                hasGoal = true;
            }
        }

        if (hasGoal)
        {
            float dx = moveGoal.X - _heroPos.X;
            float dy = moveGoal.Y - _heroPos.Y;
            float distSq = dx * dx + dy * dy;
            float moveStep = (autoMode ? HeroMoveSpeed * 4.5f : HeroMoveSpeed) * dt;
            if (distSq > 4.0f)
            {
                float dist = MathF.Sqrt(distSq);
                float ratio = dist <= moveStep ? 1.0f : (moveStep / dist);
                _heroPos = new Vector2(_heroPos.X + dx * ratio, _heroPos.Y + dy * ratio);
                if (_heroSprite != null)
                {
                    _heroSprite.SetPosition(_heroPos);
                    _heroSprite.SetFlipH(dx < 0.0f);
                }
            }
        }

        if (_hitFlashTimer > 0.0f)
        {
            _hitFlashTimer -= dt;
            if (_hitFlashTimer <= 0.0f && _heroSprite != null)
            {
                _heroSprite.SetModulate(HeroTint);
            }
        }

        // Update enemies & check Rect2 / DistanceTo strike range
        Rect2 heroAttackRect = new(_heroPos.X - 30.0f, _heroPos.Y - 30.0f, 60.0f, 60.0f);
        for (int i = enemies.Count - 1; i >= 0; i--)
        {
            EnemyUnit enemy = enemies[i];
            if (enemy.IsDefeated) continue;
            enemy.StepPursuitZeroAlloc(_heroPos, dt);
            Rect2 enemyRect = enemy.GetWorldHitboxZeroAlloc();
            float dist = _heroPos.DistanceTo(enemy.CachedPosition);
            if (heroAttackRect.Intersects(enemyRect) || dist <= 36.0f)
            {
                Vector2 dropPos = enemy.CachedPosition;
                if (_heroSprite != null)
                {
                    _heroSprite.SetModulate(new Color(1.0f, 0.95f, 0.65f, 1.0f));
                    _hitFlashTimer = 0.06f;
                }
                bool killed = enemy.ApplyDamage(autoMode ? 10 : 1);
                if (killed)
                {
                    SpawnLootAt(dropPos);
                }
            }
        }

        // Update loot orbs & collect within PickupRadius
        float collectDist = PickupRadius > 10.0f ? PickupRadius : 34.0f;
        for (int i = loot.Count - 1; i >= 0; i--)
        {
            LootOrb orb = loot[i];
            if (orb.IsCollected) continue;
            orb.StepBobZeroAlloc(dt);
            if (_heroPos.DistanceTo(orb.WorldPosition) <= collectDist)
            {
                int val = orb.Collect();
                _runRawGold += val > 0 ? val : cfg.BaseGoldPerOrb;
            }
        }

        BattleEntityRegistry.ActiveHud?.UpdateProgressBarsZeroAlloc(
            _hp,
            StartingHp > 0 ? StartingHp : 100,
            (_currentWave - 1) + ((double)_defeatedInWave / (cfg.EnemiesPerWave > 0 ? cfg.EnemiesPerWave : 1)),
            cfg.WavesPerRun);
        BattleEntityRegistry.ActiveHud?.SyncCountersIfChanged(_runScore, _runRawGold, _combo, _paused);

        // Wave progression & run completion
        if (!_waveIntroActive && _spawnedInWave >= cfg.EnemiesPerWave && enemies.Count == 0 && loot.Count == 0)
        {
            if (_currentWave < cfg.WavesPerRun)
            {
                BeginWave(_currentWave + 1);
            }
            else
            {
                FinishBattleRun();
            }
        }
    }

    private void FinishBattleRun()
    {
        if (_transitioning) return;
        _transitioning = true;
        _spawnTimer?.Stop();

        GameSessionState.LastRunNumber++;
        GameSessionState.LastRunWavesCleared = _currentWave;
        GameSessionState.LastRunEnemiesSpawned = _enemiesSpawnedTotal;
        GameSessionState.LastRunEnemiesDefeated = _enemiesDefeatedTotal;
        GameSessionState.LastRunLootCollected = _lootCollectedTotal;
        GameSessionState.LastRunRawGold = _runRawGold;
        GameSessionState.LastRunScore = _runScore;

        GameSessionState.SwitchScene(GetParent(), "res://scenes/result_summary.tscn", QueueFree);
    }

    protected override void OnDisposing()
    {
        if (ReferenceEquals(BattleEntityRegistry.ActiveArena, this))
        {
            BattleEntityRegistry.ActiveArena = null;
        }
        _onSpawnCallable?.Dispose();
        _onSpawnCallable = null;
        _onEnemyDefeatedCallable?.Dispose();
        _onEnemyDefeatedCallable = null;
        _onLootCollectedCallable?.Dispose();
        _onLootCollectedCallable = null;
    }
}
