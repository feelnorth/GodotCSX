#nullable enable
using System;
using System.Globalization;
using Godot;
using GodotCSX.Runtime;
using StarfallVanguard.Models;
using StarfallVanguard.State;

namespace StarfallVanguard;

public sealed class ResultSummaryController : ControlScript
{
    [Export] public string VictoryBannerText = "战区肃清 · 任务完成";
    [Export] public Color HighlightColor = new(1.0f, 0.84f, 0.25f, 1.0f);
    [Export] public int MinimumClearBonus = 10;

    private Label? _victoryLabel;
    private Label? _summaryLabel;
    private Label? _recordBadgeLabel;
    private Button? _replayButton;
    private Button? _titleButton;

    private Callable? _onReplayCallable;
    private Callable? _onTitleCallable;

    private int _roundGoldAwarded;
    private bool _isNewRecord;
    private bool _roundLogged;
    private bool _transitioning;
    private int _frameCount;

    public ResultSummaryController(nint owner) : base(owner)
    {
    }

    public override void _Ready()
    {
        GameSessionState.EnsureInitialized();
        GameBalanceConfig cfg = GameSessionState.ActiveConfig;
        PlayerSaveProfile prof = GameSessionState.ActiveProfile;

        int bonus = MinimumClearBonus >= 0 ? MinimumClearBonus : 0;
        _roundGoldAwarded = (int)Math.Round(GameSessionState.LastRunRawGold * cfg.GoldMultiplier) + bonus;
        _isNewRecord = GameSessionState.LastRunScore > prof.BestScore;

        if (_isNewRecord)
        {
            prof.BestScore = GameSessionState.LastRunScore;
        }
        prof.TotalGold += _roundGoldAwarded;
        prof.TotalWavesCleared += GameSessionState.LastRunWavesCleared;
        prof.TotalRunsCompleted += 1;
        prof.LastConfigVersion = cfg.ConfigVersion;
        GameSessionState.PersistProfile();
        GameSessionState.CompletedRoundsInSession++;

        _victoryLabel = GetLabel("Panel/VictoryLabel");
        _summaryLabel = GetLabel("Panel/SummaryLabel");
        _recordBadgeLabel = GetLabel("Panel/RecordBadgeLabel");
        _replayButton = GetButton("Panel/ReplayButton");
        _titleButton = GetButton("Panel/TitleButton");

        if (_victoryLabel != null)
        {
            _victoryLabel.SetText(VictoryBannerText);
            _victoryLabel.SetModulate(HighlightColor);
        }
        if (_summaryLabel != null)
        {
            string multStr = cfg.GoldMultiplier.ToString("0.##", CultureInfo.InvariantCulture);
            _summaryLabel.SetText(
                $"通关波次: {GameSessionState.LastRunWavesCleared} | 击败敌机: {GameSessionState.LastRunEnemiesDefeated} | 拾取战利品: {GameSessionState.LastRunLootCollected}\n" +
                $"本局得分: {GameSessionState.LastRunScore} | 本局金币(x{multStr}): +{_roundGoldAwarded} | 累计金币: {prof.TotalGold}");
        }
        if (_recordBadgeLabel != null)
        {
            _recordBadgeLabel.SetText(_isNewRecord ? "★ 刷新历史最高分纪录 ★" : $"历史最高分: {prof.BestScore}");
            _recordBadgeLabel.SetModulate(HighlightColor);
        }

        if (_replayButton != null)
        {
            _onReplayCallable = Callable.Create(OnReplayPressed);
            ConnectNodeSignal(_replayButton, "pressed", _onReplayCallable);
        }
        if (_titleButton != null)
        {
            _onTitleCallable = Callable.Create(OnTitlePressed);
            ConnectNodeSignal(_titleButton, "pressed", _onTitleCallable);
        }
    }

    public override void _Process(double delta)
    {
        _frameCount++;
        // Frame 2 guarantees Godot's deferred deletion queue has freed the previous BattleArena & all its entities.
        if (_frameCount == 2 && !_roundLogged)
        {
            _roundLogged = true;
            EmitRoundTelemetry();
        }
        if (GameSessionState.TargetAutoPlayRounds > 0 && _frameCount >= 2 && !_transitioning)
        {
            ReturnToTitle();
        }
    }

    private void EmitRoundTelemetry()
    {
        GameBalanceConfig cfg = GameSessionState.ActiveConfig;
        PlayerSaveProfile prof = GameSessionState.ActiveProfile;
        double avgMb = GameSessionState.LastRunSteadyAllocFrames > 0
            ? (GameSessionState.LastRunSteadyAllocTotalBytes / (double)GameSessionState.LastRunSteadyAllocFrames) / 1048576.0
            : 0.0;
        double maxMb = GameSessionState.LastRunSteadyAllocMaxBytes / 1048576.0;
        string multStr = cfg.GoldMultiplier.ToString("0.###", CultureInfo.InvariantCulture);

        Console.WriteLine(
            "GODOTCSX_GAME_ROUND={" +
            $"\"round\":{GameSessionState.CompletedRoundsInSession}," +
            $"\"runsCompleted\":{prof.TotalRunsCompleted}," +
            $"\"configVersion\":{cfg.ConfigVersion}," +
            $"\"goldMultiplier\":{multStr}," +
            $"\"banner\":\"{cfg.BannerLabel}\"," +
            $"\"wavesCleared\":{GameSessionState.LastRunWavesCleared}," +
            $"\"enemiesSpawned\":{GameSessionState.LastRunEnemiesSpawned}," +
            $"\"enemiesDefeated\":{GameSessionState.LastRunEnemiesDefeated}," +
            $"\"lootCollected\":{GameSessionState.LastRunLootCollected}," +
            $"\"roundScore\":{GameSessionState.LastRunScore}," +
            $"\"roundGold\":{_roundGoldAwarded}," +
            $"\"totalGold\":{prof.TotalGold}," +
            $"\"bestScore\":{prof.BestScore}," +
            $"\"totalWavesCleared\":{prof.TotalWavesCleared}," +
            $"\"activeScriptInstances\":{RuntimeExports.ActiveScriptInstanceCount}," +
            $"\"activeGcHandles\":{RuntimeExports.ActiveGcHandleCount}," +
            $"\"pendingFrameWaiters\":{MainLoopScheduler.PendingFrameWaiters}," +
            $"\"pendingTrackedTasks\":{MainLoopScheduler.PendingTrackedTasks}," +
            $"\"activeCtsRegistrations\":{MainLoopScheduler.ActiveCtsRegistrations}," +
            $"\"unobservedTaskExceptions\":{MainLoopScheduler.UnobservedTaskExceptionCount}," +
            $"\"steadyAllocFrames\":{GameSessionState.LastRunSteadyAllocFrames}," +
            $"\"steadyAllocMaxBytes\":{GameSessionState.LastRunSteadyAllocMaxBytes}," +
            $"\"steadyAllocAvgMBPerFrame\":{avgMb.ToString("0.000000", CultureInfo.InvariantCulture)}," +
            $"\"steadyAllocMaxMBPerFrame\":{maxMb.ToString("0.000000", CultureInfo.InvariantCulture)}" +
            "}");
    }

    private void OnReplayPressed()
    {
        if (_transitioning) return;
        _transitioning = true;
        PlatformAudio.PlaySfx(null, 0.0f, 0);
        GameSessionState.SwitchScene(GetParent(), "res://scenes/battle_arena.tscn", QueueFree);
    }

    private void OnTitlePressed()
    {
        PlatformAudio.PlaySfx(null, 0.0f, 0);
        ReturnToTitle();
    }

    private void ReturnToTitle()
    {
        if (_transitioning) return;
        _transitioning = true;
        GameSessionState.SwitchScene(GetParent(), "res://scenes/title_menu.tscn", QueueFree);
    }

    protected override void OnDisposing()
    {
        _onReplayCallable?.Dispose();
        _onReplayCallable = null;
        _onTitleCallable?.Dispose();
        _onTitleCallable = null;
    }
}
