#nullable enable
using Godot;
using StarfallVanguard.State;

namespace StarfallVanguard;

public sealed class BattleHudController : ControlScript
{
    [Export] public Color HudThemeColor = new(0.14f, 0.22f, 0.34f, 0.88f);
    [Export] public bool ShowComboCounter = true;

    private ColorRect? _topBarBg;
    private ProgressBar? _hpBar;
    private ProgressBar? _waveBar;
    private Label? _scoreLabel;
    private Label? _goldLabel;
    private Label? _comboLabel;
    private Label? _waveBannerLabel;
    private Button? _pauseButton;
    private Callable? _onPauseCallable;

    private int _lastScore = -1;
    private int _lastGold = -1;
    private int _lastCombo = -1;
    private bool _lastPaused;
    private int _lastBannerWave = -1;

    public BattleHudController(nint owner) : base(owner)
    {
    }

    public override void _Ready()
    {
        BattleEntityRegistry.ActiveHud = this;
        _topBarBg = GetColorRect("TopBarBg");
        _hpBar = GetProgressBar("TopBarBg/HpBar");
        _waveBar = GetProgressBar("TopBarBg/WaveBar");
        _scoreLabel = GetLabel("TopBarBg/ScoreLabel");
        _goldLabel = GetLabel("TopBarBg/GoldLabel");
        _comboLabel = GetLabel("TopBarBg/ComboLabel");
        _waveBannerLabel = GetLabel("WaveBannerLabel");
        _pauseButton = GetButton("TopBarBg/PauseButton");

        if (_topBarBg != null)
        {
            _topBarBg.SetColor(HudThemeColor);
        }
        if (_comboLabel != null)
        {
            _comboLabel.SetVisible(ShowComboCounter);
        }
        if (_pauseButton != null)
        {
            _onPauseCallable = Callable.Create(OnPauseClicked);
            ConnectNodeSignal(_pauseButton, "pressed", _onPauseCallable);
        }
    }

    public void UpdateProgressBarsZeroAlloc(double hpCurrent, double hpMax, double waveProgress, double waveMax)
    {
        if (_hpBar != null)
        {
            _hpBar.SetMax(hpMax > 0.0 ? hpMax : 100.0);
            _hpBar.SetValue(hpCurrent);
        }
        if (_waveBar != null)
        {
            _waveBar.SetMax(waveMax > 0.0 ? waveMax : 1.0);
            _waveBar.SetValue(waveProgress);
        }
    }

    public void SyncCountersIfChanged(int score, int gold, int combo, bool paused)
    {
        if (score != _lastScore && _scoreLabel != null)
        {
            _lastScore = score;
            _scoreLabel.SetText($"得分: {score}");
        }
        if (gold != _lastGold && _goldLabel != null)
        {
            _lastGold = gold;
            _goldLabel.SetText($"金币: {gold}");
        }
        if (ShowComboCounter && combo != _lastCombo && _comboLabel != null)
        {
            _lastCombo = combo;
            _comboLabel.SetText($"连击 x{combo}");
        }
        if (paused != _lastPaused && _pauseButton != null)
        {
            _lastPaused = paused;
            _pauseButton.SetText(paused ? "继续战斗" : "暂停");
        }
    }

    public void ShowWaveBanner(int waveNumber, int totalWaves, bool visible)
    {
        if (_waveBannerLabel == null) return;
        _waveBannerLabel.SetVisible(visible);
        if (visible && waveNumber != _lastBannerWave)
        {
            _lastBannerWave = waveNumber;
            _waveBannerLabel.SetText($"第 {waveNumber} / {totalWaves} 波来袭");
        }
    }

    private void OnPauseClicked()
    {
        PlatformAudio.PlaySfx(null, 0.0f, 0);
        BattleEntityRegistry.ActiveArena?.ToggleManualPause();
    }

    protected override void OnDisposing()
    {
        if (ReferenceEquals(BattleEntityRegistry.ActiveHud, this))
        {
            BattleEntityRegistry.ActiveHud = null;
        }
        _onPauseCallable?.Dispose();
        _onPauseCallable = null;
    }
}
