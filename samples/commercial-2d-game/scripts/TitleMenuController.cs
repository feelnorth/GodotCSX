#nullable enable
using System;
using System.Globalization;
using Godot;
using GodotCSX.Runtime;
using StarfallVanguard.Models;
using StarfallVanguard.State;

namespace StarfallVanguard;

public sealed class TitleMenuController : ControlScript
{
    [Export] public string TitleBannerText = "星陨先锋 · Starfall Vanguard";
    [Export] public Color AccentColor = new(0.22f, 0.78f, 0.96f, 1.0f);
    [Export] public Vector2 HeroPreviewOffset = new(480.0f, 220.0f);
    [Export] public float DefaultVolumePercent = 80.0f;
    [Export] public bool EnableVfxByDefault = true;
    [Export] public int TargetDifficultyTier = 1;

    private Label? _titleLabel;
    private Label? _bannerLabel;
    private Label? _statsLabel;
    private Label? _statusLabel;
    private Button? _startButton;
    private Button? _resetButton;
    private HSlider? _volumeSlider;
    private CheckBox? _vfxCheckBox;
    private ColorRect? _accentStrip;

    private Callable? _onStartCallable;
    private Callable? _onResetCallable;
    private Callable? _onVolumeCallable;
    private Callable? _onVfxCallable;

    private int _frameCount;
    private bool _transitioning;

    public TitleMenuController(nint owner) : base(owner)
    {
    }

    public override void _Ready()
    {
        GameSessionState.EnsureInitialized();
        GameSessionState.ReloadBalanceConfig();
        GameSessionState.LoadProfile();

        _titleLabel = GetLabel("Panel/TitleLabel");
        _bannerLabel = GetLabel("Panel/LiveOpsBannerLabel");
        _statsLabel = GetLabel("Panel/StatsPanel/StatsLabel");
        _statusLabel = GetLabel("Panel/StatusLabel");
        _startButton = GetButton("Panel/StartButton");
        _resetButton = GetButton("Panel/ResetSaveButton");
        _volumeSlider = GetHSlider("Panel/VolumeSlider");
        _vfxCheckBox = GetCheckBox("Panel/VfxCheckBox");
        _accentStrip = GetColorRect("AccentStrip");

        if (_accentStrip != null)
        {
            _accentStrip.SetColor(AccentColor);
        }
        if (_titleLabel != null)
        {
            _titleLabel.SetText(TitleBannerText);
        }
        if (_volumeSlider != null)
        {
            _volumeSlider.SetMin(0.0);
            _volumeSlider.SetMax(100.0);
            _volumeSlider.SetStep(5.0);
            float vol = GameSessionState.LoadedExistingProfileOnBoot
                ? GameSessionState.ActiveProfile.VolumePercent
                : DefaultVolumePercent;
            _volumeSlider.SetValue(vol);
            _onVolumeCallable = Callable.Create(OnVolumeChanged);
            ConnectNodeSignal(_volumeSlider, "value_changed", _onVolumeCallable);
        }
        if (_vfxCheckBox != null)
        {
            bool vfx = GameSessionState.LoadedExistingProfileOnBoot
                ? GameSessionState.ActiveProfile.VfxEnabled
                : EnableVfxByDefault;
            _vfxCheckBox.SetPressed(vfx);
            _onVfxCallable = Callable.Create(OnVfxToggled);
            ConnectNodeSignal(_vfxCheckBox, "toggled", _onVfxCallable);
        }
        if (_startButton != null)
        {
            _onStartCallable = Callable.Create(OnStartPressed);
            ConnectNodeSignal(_startButton, "pressed", _onStartCallable);
        }
        if (_resetButton != null)
        {
            _onResetCallable = Callable.Create(OnResetPressed);
            ConnectNodeSignal(_resetButton, "pressed", _onResetCallable);
        }

        RefreshLabels();

        GameBalanceConfig cfg = GameSessionState.ActiveConfig;
        PlayerSaveProfile prof = GameSessionState.ActiveProfile;
        string multStr = cfg.GoldMultiplier.ToString("0.###", CultureInfo.InvariantCulture);
        string offsetStr = $"{HeroPreviewOffset.X.ToString("0.##", CultureInfo.InvariantCulture)},{HeroPreviewOffset.Y.ToString("0.##", CultureInfo.InvariantCulture)}";
        Console.WriteLine(
            $"GODOTCSX_GAME_TITLE=PASS config_version={cfg.ConfigVersion} multiplier={multStr} banner={cfg.BannerLabel} " +
            $"total_gold={prof.TotalGold} best_score={prof.BestScore} total_waves={prof.TotalWavesCleared} " +
            $"runs_completed={prof.TotalRunsCompleted} loaded_prev={(GameSessionState.LoadedExistingProfileOnBoot ? 1 : 0)} " +
            $"tier={TargetDifficultyTier} preview={offsetStr}");
    }

    private void RefreshLabels()
    {
        GameBalanceConfig cfg = GameSessionState.ActiveConfig;
        PlayerSaveProfile prof = GameSessionState.ActiveProfile;
        if (_bannerLabel != null)
        {
            string multStr = cfg.GoldMultiplier.ToString("0.##", CultureInfo.InvariantCulture);
            _bannerLabel.SetText($"活动配置 v{cfg.ConfigVersion} · {cfg.BannerLabel} · 金币倍率 x{multStr}");
        }
        if (_statsLabel != null)
        {
            _statsLabel.SetText(
                $"指挥官: {prof.PlayerCallsign} | 最高分: {prof.BestScore} | 累计金币: {prof.TotalGold} | 已通关波次: {prof.TotalWavesCleared} | 完成局数: {prof.TotalRunsCompleted}");
        }
        if (_statusLabel != null)
        {
            _statusLabel.SetText(GameSessionState.TargetAutoPlayRounds > 0
                ? $"自动验收模式: {GameSessionState.CompletedRoundsInSession}/{GameSessionState.TargetAutoPlayRounds} 轮"
                : "点击「开始出击」进入 2D 战斗场景");
        }
    }

    public override void _Process(double delta)
    {
        _frameCount++;
        if (_transitioning || GameSessionState.TargetAutoPlayRounds <= 0) return;

        // Wait 2 frames so any QueueFree()'d previous scene fully reclaims GCHandles.
        if (_frameCount < 2) return;

        if (GameSessionState.CompletedRoundsInSession < GameSessionState.TargetAutoPlayRounds)
        {
            LaunchBattle();
            return;
        }

        if (!GameSessionState.ReleaseCompleteLogged)
        {
            GameSessionState.ReleaseCompleteLogged = true;
            GameBalanceConfig cfg = GameSessionState.ActiveConfig;
            PlayerSaveProfile prof = GameSessionState.ActiveProfile;
            double avgMb = GameSessionState.TotalSteadyAllocFrames > 0
                ? (GameSessionState.TotalSteadyAllocBytes / (double)GameSessionState.TotalSteadyAllocFrames) / 1048576.0
                : 0.0;
            double maxMb = GameSessionState.MaxSteadyAllocBytesPerFrame / 1048576.0;
            string multStr = cfg.GoldMultiplier.ToString("0.###", CultureInfo.InvariantCulture);
            Console.WriteLine(
                $"GODOTCSX_COMMERCIAL_RELEASE_COMPLETE=PASS rounds={GameSessionState.CompletedRoundsInSession} " +
                $"config_version={cfg.ConfigVersion} multiplier={multStr} banner={cfg.BannerLabel} " +
                $"total_gold={prof.TotalGold} best_score={prof.BestScore} total_waves={prof.TotalWavesCleared} " +
                $"runs_completed={prof.TotalRunsCompleted} " +
                $"active_scripts={RuntimeExports.ActiveScriptInstanceCount} active_gchandles={RuntimeExports.ActiveGcHandleCount} " +
                $"pending_waiters={MainLoopScheduler.PendingFrameWaiters} pending_tasks={MainLoopScheduler.PendingTrackedTasks} " +
                $"active_cts={MainLoopScheduler.ActiveCtsRegistrations} unobserved_exceptions={MainLoopScheduler.UnobservedTaskExceptionCount} " +
                $"steady_alloc_frames={GameSessionState.TotalSteadyAllocFrames} steady_alloc_max_bytes={GameSessionState.MaxSteadyAllocBytesPerFrame} " +
                $"steady_alloc_avg_mb={avgMb.ToString("0.000000", CultureInfo.InvariantCulture)} " +
                $"steady_alloc_max_mb={maxMb.ToString("0.000000", CultureInfo.InvariantCulture)} " +
                $"lifecycle_pauses={GameSessionState.LifecyclePauseCount} lifecycle_resumes={GameSessionState.LifecycleResumeCount}");
        }
    }

    private void OnStartPressed()
    {
        PlatformAudio.PlaySfx(null, 0.0f, 0);
        LaunchBattle();
    }

    private void OnResetPressed()
    {
        PlatformAudio.PlaySfx(null, 0.0f, 0);
        GameSessionState.ResetProfile();
        RefreshLabels();
    }

    private void OnVolumeChanged()
    {
        if (_volumeSlider == null) return;
        GameSessionState.ActiveProfile.VolumePercent = (float)_volumeSlider.GetValue();
        GameSessionState.PersistProfile();
    }

    private void OnVfxToggled()
    {
        if (_vfxCheckBox == null) return;
        GameSessionState.ActiveProfile.VfxEnabled = _vfxCheckBox.IsPressed();
        GameSessionState.PersistProfile();
    }

    private void LaunchBattle()
    {
        if (_transitioning) return;
        _transitioning = true;
        GameSessionState.SwitchScene(GetParent(), "res://scenes/battle_arena.tscn", QueueFree);
    }

    protected override void OnDisposing()
    {
        // Note: Child nodes are already destroyed by Godot before ~ScriptInstance runs OnDisposing().
        // Only dispose our own managed Callable handles here.
        _onStartCallable?.Dispose();
        _onStartCallable = null;
        _onResetCallable?.Dispose();
        _onResetCallable = null;
        _onVolumeCallable?.Dispose();
        _onVolumeCallable = null;
        _onVfxCallable?.Dispose();
        _onVfxCallable = null;
    }
}
