#nullable enable
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using Godot;

namespace SquashTheCreeps3D;

public sealed record GameRulesConfig(
    string rulesVersion,
    int basePoints,
    int comboBonus,
    bool doubleJumpUnlocked,
    string bannerNote);

public sealed class SquashSaveData
{
    public int BestScore { get; set; }
    public int TotalSquashed { get; set; }
    public int RunsCompleted { get; set; }
    public List<int> RecentRoundScores { get; set; } = new();
    public string LastUpdatedUtc { get; set; } = string.Empty;
}

/// <summary>
/// Main 3D game coordinator for Squash the Creeps 3D (GodotCSX Commercial v1.0).
/// Showcases unrestricted .NET 10 / C# 13: async/await ToSignal, try/catch/finally, using,
/// System.Linq analytics, System.Text.Json save persistence, 60+ 3D entity stress benchmark,
/// autopilot 3D stomp verifier, live HMR, and dual-slot Godot.HotUpdate.
/// </summary>
public partial class Main : Node
{
    private const double BytesPerMB = 1048576.0;

    [Export]
    public PackedScene? MobScene { get; set; }

    [ExportRange(0, 500, 1)]
    public int StressMobBurst { get; set; } = 0;

    [ExportRange(1, 100, 1)]
    public int PointsPerSquash { get; set; } = 10;

    [GodotNode("Player")]
    private Player? _player = null;

    [GodotNode("SpawnPath/SpawnLocation")]
    private PathFollow3D? _spawnLocation = null;

    [GodotNode("MobTimer")]
    private Timer? _mobTimer = null;

    [GodotNode("UserInterface/HudRoot")]
    private Control? _hudRoot = null;

    [GodotNode("UserInterface/HudRoot/ScoreLabel")]
    private ScoreLabel? _scoreLabel = null;

    [GodotNode("UserInterface/HudRoot/HotUpdateBanner")]
    private HotUpdateBanner? _hotUpdateBanner = null;

    [GodotNode("UserInterface/HudRoot/RetryOverlay")]
    private ColorRect? _retryOverlay = null;

    [GodotNode("UserInterface/HudRoot/TouchControls")]
    private TouchControls? _touchControls = null;

    [PersistState]
    public bool HmrReadyWritten { get; set; }

    [PersistState]
    public int HmrSavedScore { get; set; }

    [PersistState]
    public int HmrSavedCombo { get; set; }

    [PersistState]
    public float HmrSavedPosX { get; set; }

    [PersistState]
    public float HmrSavedPosY { get; set; }

    [PersistState]
    public float HmrSavedPosZ { get; set; }

    [PersistState]
    public int HmrSavedPid { get; set; }

    private static readonly Random Rng = new(20261230);
    private readonly List<Mob> _activeMobs = new();
    private GameRulesConfig _rules = new("1.0.0", 10, 5, false, "Full 3D+2D Base");
    private SquashSaveData _save = new();
    private bool _loadedPreviousSave;
    private int _previousBestScore;
    private int _previousRunsCompleted;
    private int _roundNumber = 1;
    private int _roundScore;
    private int _roundSquashes;
    private int _sessionTotalSquashes;
    private bool _gameOver;
    private bool _autoPlayActive;
    private bool _hmrVerified;

    // Stress benchmark telemetry
    private bool _stressBenchActive;
    private int _stressWarmupLeft;
    private int _stressTargetFrames;
    private ulong _lastFrameTicksUsec;
    private readonly List<double> _frameDeltaSamplesMs = new();
    private readonly List<double> _frameWorkSamplesMs = new();
    private TaskCompletionSource<bool>? _stressBenchTcs;

    public override void _Ready()
    {
        LoadGameRules();
        LoadSaveData();

        if (_player != null)
        {
            _player.BindTouchControls(_touchControls);
            _player.ConfigureRules(_rules.doubleJumpUnlocked);
            _player.Connect("hit", OnPlayerHit);
        }

        if (_mobTimer != null)
        {
            _mobTimer.Connect("timeout", OnMobTimerTimeout);
        }

        _hotUpdateBanner?.RefreshStatus(_rules.rulesVersion, _rules.bannerNote);
        ApplySafeAreaInsetsToHud();
        UpdateHud();

        int autoPlayRounds = ReadIntOption("auto-play-rounds", "GODOTCSX_AUTO_PLAY_ROUNDS", 0);
        int stressMobs = ReadIntOption("stress-mobs", "GODOTCSX_STRESS_MOBS", StressMobBurst);
        bool hmrTest = System.Environment.GetEnvironmentVariable("GODOTCSX_HMR_TEST") == "1";
        bool verifyPlatformSdk = ReadIntOption("verify-platform-sdk", "GODOTCSX_VERIFY_PLATFORM_SDK", 0) == 1;

        if (autoPlayRounds > 0 || stressMobs > 0 || hmrTest || verifyPlatformSdk)
        {
            _ = RunAutomatedScenarioAsync(autoPlayRounds, stressMobs, hmrTest, verifyPlatformSdk);
        }
        else
        {
            HotUpdate.MarkBootHealthy();
            _mobTimer?.Start();
        }
    }

    private void ApplySafeAreaInsetsToHud()
    {
        if (_hudRoot == null) return;
        SafeAreaInsets insets = PlatformSdk.GetSafeAreaInsets();
        _hudRoot.SetOffset(Side.Left, insets.Left);
        _hudRoot.SetOffset(Side.Top, insets.Top);
        _hudRoot.SetOffset(Side.Right, -insets.Right);
        _hudRoot.SetOffset(Side.Bottom, -insets.Bottom);
    }

    public override void _UnhandledInput(InputEvent @event)
    {
        if (!_gameOver || _autoPlayActive) return;

        bool retryTriggered = false;
        if (@event is InputEventKey key && key.IsPressed() && (key.Keycode == Key.Space || key.Keycode == Key.Enter))
        {
            retryTriggered = true;
        }
        else if (@event is InputEventScreenTouch touch && touch.IsPressed())
        {
            retryTriggered = true;
        }
        else if (@event is InputEventMouseButton mb && mb.IsPressed() && mb.ButtonIndex == MouseButton.Left)
        {
            retryTriggered = true;
        }

        if (retryTriggered)
        {
            RestartInteractiveRound();
        }
    }

    public override void _Process(double delta)
    {
        if (_stressBenchActive)
        {
            ulong now = Time.Singleton?.GetTicksUsec() ?? 0;
            if (_lastFrameTicksUsec > 0 && now > _lastFrameTicksUsec)
            {
                double dtMs = (now - _lastFrameTicksUsec) / 1000.0;
                if (_stressWarmupLeft > 0)
                {
                    _stressWarmupLeft--;
                }
                else
                {
                    _frameDeltaSamplesMs.Add(dtMs);
                    if (_frameDeltaSamplesMs.Count >= _stressTargetFrames)
                    {
                        _stressBenchActive = false;
                        _stressBenchTcs?.TrySetResult(true);
                    }
                }
            }
            _lastFrameTicksUsec = now;
        }

        if (System.Environment.GetEnvironmentVariable("GODOTCSX_HMR_TEST") == "1" && HmrReadyWritten && !_hmrVerified)
        {
            Player? currentPlayer = GetNodeOrNull<Player>("Player");
            if (currentPlayer != null && currentPlayer.GetGameplayVersionTag() == "v1.0.1-hmr")
            {
                _hmrVerified = true;
                Vector3 curPos = currentPlayer.Position;
                bool samePid = System.Environment.ProcessId == HmrSavedPid;
                bool scoreKept = currentPlayer.CurrentScore == HmrSavedScore && currentPlayer.CurrentScore >= 20;
                bool comboKept = currentPlayer.CurrentCombo == HmrSavedCombo && currentPlayer.CurrentCombo >= 2;
                bool posKept = MathF.Abs(curPos.X - HmrSavedPosX) < 2.0f && MathF.Abs(curPos.Z - HmrSavedPosZ) < 2.0f;
                bool multDoubled = MathF.Abs(currentPlayer.ScoreMultiplier - 2.0f) < 0.001f;

                GD.Print($"SQUASH3D_HMR_CHECK pid={System.Environment.ProcessId} savedPid={HmrSavedPid} samePid={samePid} score={currentPlayer.CurrentScore} savedScore={HmrSavedScore} combo={currentPlayer.CurrentCombo} savedCombo={HmrSavedCombo} pos={curPos} version={currentPlayer.GetGameplayVersionTag()} scoreMult={currentPlayer.ScoreMultiplier}");
                if (samePid && scoreKept && comboKept && posKept && multDoubled)
                {
                    GD.Print("SQUASH3D_HMR=PASS");
                    FinishProcess(0);
                }
                else
                {
                    GD.PrintErr("SQUASH3D_HMR=FAIL");
                    FinishProcess(2);
                }
            }
        }
    }

    public override void _PhysicsProcess(double delta)
    {
        if (_stressBenchActive)
        {
            ulong t0 = Time.Singleton?.GetTicksUsec() ?? 0;
            PruneDeadMobs();
            // Keep stress entities circulating smoothly inside the arena
            for (int i = 0; i < _activeMobs.Count; i++)
            {
                Mob m = _activeMobs[i];
                if (!GodotObject.IsInstanceValid(m) || m.IsSquashed) continue;
                Vector3 p = m.Position;
                Vector3 v = m.Velocity;
                if (MathF.Abs(p.X) > 12.0f) v.X = -MathF.Sign(p.X) * MathF.Abs(v.X);
                if (MathF.Abs(p.Z) > 12.0f) v.Z = -MathF.Sign(p.Z) * MathF.Abs(v.Z);
                m.Velocity = v;
            }
            ulong t1 = Time.Singleton?.GetTicksUsec() ?? t0;
            if (_stressWarmupLeft == 0)
            {
                _frameWorkSamplesMs.Add((t1 - t0) / 1000.0);
            }
            return;
        }

        if (_autoPlayActive && _player != null && _player.IsAlive)
        {
            SteerAutoPilot();
        }
    }

    private void SteerAutoPilot()
    {
        if (_player == null) return;
        PruneDeadMobs();

        Mob? nearest = null;
        float bestDistSq = float.MaxValue;
        Vector3 pPos = _player.Position;

        for (int i = 0; i < _activeMobs.Count; i++)
        {
            Mob m = _activeMobs[i];
            if (!GodotObject.IsInstanceValid(m) || m.IsSquashed) continue;
            float dx = m.Position.X - pPos.X;
            float dz = m.Position.Z - pPos.Z;
            float d2 = dx * dx + dz * dz;
            if (d2 < bestDistSq)
            {
                bestDistSq = d2;
                nearest = m;
            }
        }

        if (nearest == null)
        {
            _player.SetAutoPilotInput(Vector3.Zero, false);
            return;
        }

        Vector3 toMob = new(nearest.Position.X - pPos.X, 0f, nearest.Position.Z - pPos.Z);
        float dist = toMob.Length();
        Vector3 moveDir = dist > 0.12f ? (toMob / dist) : Vector3.Zero;
        bool shouldJump = dist < 4.2f && _player.IsOnFloor();
        _player.SetAutoPilotInput(moveDir, shouldJump);
    }

    private async Task RunAutomatedScenarioAsync(int autoPlayRounds, int stressMobs, bool hmrTest, bool verifyPlatformSdk = false)
    {
        try
        {
            if (_player == null || _mobTimer == null || _spawnLocation == null || _scoreLabel == null || _touchControls == null || MobScene == null)
            {
                GD.PrintErr("SQUASH3D_RUN=FAIL reason=missing_scene_nodes");
                FinishProcess(10);
                return;
            }

            if (verifyPlatformSdk)
            {
                bool sdkOk = await RunPlatformSdkVerificationAsync();
                if (!sdkOk)
                {
                    FinishProcess(25);
                    return;
                }
            }

            // 1. Verify multi-touch virtual joystick + JUMP button pipeline
            bool touchOk = _touchControls.RunSelfTouchProbe();
            GD.Print($"SQUASH3D_TOUCH_CONTROLS={(touchOk ? "PASS" : "FAIL")} events={_touchControls.TouchEventsProcessed}");
            if (!touchOk)
            {
                GD.PrintErr("SQUASH3D_RUN=FAIL reason=touch_controls_failed");
                FinishProcess(11);
                return;
            }

            // 2. Verify cross-restart / cross-refresh save persistence if expected
            bool expectPrevSave = ReadIntOption("expect-prev-save", "GODOTCSX_EXPECT_PREV_SAVE", 0) == 1;
            if (expectPrevSave)
            {
                bool persistOk = _loadedPreviousSave && _previousBestScore > 0 && _previousRunsCompleted >= 1;
                GD.Print($"SQUASH3D_SAVE_PERSIST={(persistOk ? "PASS" : "FAIL")} loadedPrev={_loadedPreviousSave} prevBest={_previousBestScore} prevRuns={_previousRunsCompleted}");
                if (!persistOk)
                {
                    GD.PrintErr("SQUASH3D_RUN=FAIL reason=save_persist_missing");
                    FinishProcess(12);
                    return;
                }
            }

            // 3. Run N full 3D physics auto-play rounds (real MoveAndSlide top-stomp squashes!)
            int effectiveRounds = hmrTest ? Math.Max(1, autoPlayRounds) : autoPlayRounds;
            if (effectiveRounds > 0)
            {
                _autoPlayActive = true;
                for (int r = 1; r <= effectiveRounds; r++)
                {
                    _roundNumber = r;
                    _roundScore = 0;
                    _roundSquashes = 0;
                    ClearAllMobs();
                    _player.ResetForRound(new Vector3(0f, 0.85f, 0f));
                    if (_retryOverlay != null) _retryOverlay.Visible = false;
                    UpdateHud();

                    // Spawn two slow creeps at predictable arena offsets for fast deterministic 3D stomping
                    SpawnTargetedMob(new Vector3(3.6f, 0.5f, 0.0f), 0.35f);
                    SpawnTargetedMob(new Vector3(-3.8f, 0.5f, 1.4f), 0.35f);

                    int waitTicks = 0;
                    while (_roundSquashes < 2 && waitTicks < 450)
                    {
                        if (_activeMobs.Count == 0)
                        {
                            SpawnTargetedMob(new Vector3(3.2f, 0.5f, -1.2f), 0.35f);
                        }
                        await Task.Delay(25);
                        waitTicks++;
                    }

                    if (_roundSquashes < 2)
                    {
                        GD.PrintErr($"SQUASH3D_RUN=FAIL reason=round_squash_timeout round={r} squashes={_roundSquashes}");
                        FinishProcess(13);
                        return;
                    }

                    RecordRoundCompletion(_roundScore, _roundSquashes);

                    // Coroutine await ToSignal(Timer, "timeout") between rounds
                    _mobTimer.Stop();
                    _mobTimer.OneShot = true;
                    _mobTimer.WaitTime = 0.05;
                    _mobTimer.Start();
                    await ToSignal(_mobTimer, "timeout");
                }
                _autoPlayActive = false;
                _player.ClearAutoPilot();
                ClearAllMobs();

                // Unrestricted C# LINQ history analytics across recorded rounds
                double avgRound = _save.RecentRoundScores.Count > 0 ? _save.RecentRoundScores.Average() : 0.0;
                int maxRound = _save.RecentRoundScores.Count > 0 ? _save.RecentRoundScores.Max() : 0;
                int top3Sum = _save.RecentRoundScores.OrderByDescending(x => x).Take(3).Sum();
                GD.Print(string.Create(CultureInfo.InvariantCulture,
                    $"SQUASH3D_AUTOPLAY=PASS rounds={effectiveRounds} sessionSquashes={_sessionTotalSquashes} bestScore={_save.BestScore} runsCompleted={_save.RunsCompleted} linqAvg={avgRound:0.##} linqMax={maxRound} linqTop3={top3Sum} mainThread={GodotSynchronizationContext.IsOnMainThread}"));
            }

            // 4. Optional live HMR pause mode (Gate 1)
            if (hmrTest)
            {
                Vector3 p = _player.Position;
                HmrSavedScore = _player.CurrentScore;
                HmrSavedCombo = _player.CurrentCombo;
                HmrSavedPosX = p.X;
                HmrSavedPosY = p.Y;
                HmrSavedPosZ = p.Z;
                HmrSavedPid = System.Environment.ProcessId;
                HmrReadyWritten = true;

                string readyPath = Path.Combine(GodotBridge.GetProjectRoot(), ".godotcsx", "hmr-ready.json");
                Directory.CreateDirectory(Path.GetDirectoryName(readyPath)!);
                File.WriteAllText(readyPath, JsonSerializer.Serialize(new
                {
                    pid = HmrSavedPid,
                    score = HmrSavedScore,
                    combo = HmrSavedCombo,
                    version = _player.GetGameplayVersionTag(),
                    position = new[] { p.X, p.Y, p.Z }
                }));
                GD.Print($"SQUASH3D_HMR_READY pid={HmrSavedPid} score={HmrSavedScore} combo={HmrSavedCombo} pos={p}");
                return;
            }

            // 5. Optional 60+ 3D CharacterBody3D physics entity stress benchmark
            if (stressMobs > 0)
            {
                int benchFrames = ReadIntOption("bench-frames", "GODOTCSX_BENCH_FRAMES", 90);
                await RunStressBenchmarkAsync(stressMobs, benchFrames);
            }

            // 6. HotUpdate lifecycle + rollback verification
            HotUpdateState stateBeforeHealthy = HotUpdate.GetState();
            HotUpdate.MarkBootHealthy();
            FlushBrowserPersistentMirror();
            _hotUpdateBanner?.RefreshStatus(_rules.rulesVersion, _rules.bannerNote);

            string? huMode = System.Environment.GetEnvironmentVariable("GODOTCSX_HOTUPDATE_MODE");
            if (huMode == "verify-rollback")
            {
                bool rbOk = stateBeforeHealthy.ActiveVersion == "1.1.0" &&
                            stateBeforeHealthy.RolledBackFromVersion == "1.2.0-bad" &&
                            stateBeforeHealthy.RollbackCount >= 1;
                GD.Print($"SQUASH3D_ROLLBACK_VERIFIED={(rbOk ? "PASS" : "FAIL")} activeVersion={stateBeforeHealthy.ActiveVersion} rolledBackFrom={stateBeforeHealthy.RolledBackFromVersion} rollbackCount={stateBeforeHealthy.RollbackCount}");
                if (!rbOk)
                {
                    FinishProcess(24);
                    return;
                }
            }

            string? huUrl = System.Environment.GetEnvironmentVariable("GODOTCSX_HOTUPDATE_URL");
            if (!string.IsNullOrWhiteSpace(huUrl))
            {
                HotUpdateResult huRes = await HotUpdate.CheckAndUpdateAsync(new HotUpdateOptions
                {
                    ManifestUrl = huUrl,
                    MaxBootFailures = 3,
                    HttpHostNode = this
                });
                GD.Print($"SQUASH3D_HOTUPDATE_INSTALL={(huRes.Success && huRes.Updated ? "PASS" : "FAIL")} version={huRes.Version} slot={huRes.TargetSlot} pck={huRes.PatchPckInstalled} err={huRes.Error}");
                if (!huRes.Success || !huRes.Updated)
                {
                    FinishProcess(20);
                    return;
                }
            }

            string? tamperUrl = System.Environment.GetEnvironmentVariable("GODOTCSX_HOTUPDATE_TAMPER_URL");
            if (!string.IsNullOrWhiteSpace(tamperUrl))
            {
                string expectedCur = HotUpdate.GetState().ActiveVersion;
                HotUpdateResult tamperRes = await HotUpdate.CheckAndUpdateAsync(new HotUpdateOptions
                {
                    ManifestUrl = tamperUrl,
                    MaxBootFailures = 3,
                    HttpHostNode = this
                });
                HotUpdateState afterTamper = HotUpdate.GetState();
                bool tamperBlocked = !tamperRes.Success && afterTamper.ActiveVersion == expectedCur;
                GD.Print($"SQUASH3D_TAMPER_REJECT={(tamperBlocked ? "PASS" : "FAIL")} err={tamperRes.Error} activeVersion={afterTamper.ActiveVersion}");
                if (!tamperBlocked)
                {
                    FinishProcess(22);
                    return;
                }
            }

            string? crashUrl = System.Environment.GetEnvironmentVariable("GODOTCSX_HOTUPDATE_CRASH_URL");
            if (!string.IsNullOrWhiteSpace(crashUrl))
            {
                HotUpdateResult crashRes = await HotUpdate.CheckAndUpdateAsync(new HotUpdateOptions
                {
                    ManifestUrl = crashUrl,
                    MaxBootFailures = 3,
                    HttpHostNode = this
                });
                bool staged = crashRes.Success && crashRes.Updated && crashRes.TargetSlot == HotUpdate.SlotBName;
                GD.Print($"SQUASH3D_CRASH_PKG_STAGED={(staged ? "PASS" : "FAIL")} version={crashRes.Version} targetSlot={crashRes.TargetSlot} err={crashRes.Error}");
                if (!staged)
                {
                    FinishProcess(23);
                    return;
                }
            }

            HotUpdateState finalHu = HotUpdate.GetState();
            GD.Print($"SQUASH3D_RUN=PASS version={_rules.rulesVersion} hotUpdateVersion={finalHu.ActiveVersion} rounds={effectiveRounds} totalSquashed={_save.TotalSquashed} bestScore={_save.BestScore} loadedPrev={(_loadedPreviousSave ? 1 : 0)}");
            FinishProcess(0);
        }
        catch (Exception ex)
        {
            GD.PrintErr($"SQUASH3D_RUN=FAIL ex={ex}");
            FinishProcess(99);
        }
    }

    private async Task<bool> RunPlatformSdkVerificationAsync()
    {
        PlatformInfo info = PlatformSdk.GetPlatformInfo();
        SafeAreaInsets safe = PlatformSdk.GetSafeAreaInsets();
        PlatformLoginResult login = await PlatformSdk.LoginAsync(new PlatformLoginOptions { Force = false });

        // 1. Rewarded video watched to completion -> shield bonus granted (+50 score)
        RewardedAdResult adCompleted = await PlatformSdk.ShowRewardedVideoAdAsync("adunit-squash3d-shield-reward");
        int shieldBonus = adCompleted.Success && adCompleted.RewardGranted ? 50 : 0;

        // 2. Rewarded video closed early (aborted) -> Success == true, RewardGranted == false (NO bonus!)
        PlatformMockConfig savedMock = PlatformSdk.GetMockConfig();
        bool prevGrant = savedMock.RewardedAdGrantsReward;
        savedMock.RewardedAdGrantsReward = false;
        RewardedAdResult adAborted = await PlatformSdk.ShowRewardedVideoAdAsync("adunit-squash3d-early-abort");
        savedMock.RewardedAdGrantsReward = prevGrant;

        PlatformPaymentResult pay = await PlatformSdk.RequestPaymentAsync(new PlatformPaymentOrder
        {
            OrderId = "ord-squash3d-001",
            ProductId = "prod_shield_pack",
            AmountCents = 600,
            Currency = "CNY",
            Description = "Squash3D Shield Pack",
        });

        PlatformShareResult share = await PlatformSdk.ShareAppMessageAsync(new PlatformSharePayload
        {
            Title = "Squash the Creeps 3D",
            Query = "from=squash3d&mode=verify",
        });

        bool lbOk = await PlatformSdk.ReportLeaderboardScoreAsync("squash3d_best", Math.Max(100, _save.BestScore + shieldBonus));
        bool vibOk = PlatformSdk.VibrateShort(VibrationStyle.Light);

        bool allOk =
            !string.IsNullOrWhiteSpace(info.PlatformId) &&
            safe.Left >= 0f && safe.Top >= 0f && safe.Right >= 0f && safe.Bottom >= 0f &&
            login.Success && !string.IsNullOrWhiteSpace(login.Code) &&
            adCompleted.Success && adCompleted.RewardGranted && shieldBonus == 50 &&
            adAborted.Success && !adAborted.RewardGranted &&
            pay.Success && !string.IsNullOrWhiteSpace(pay.TransactionId) &&
            share.Success &&
            lbOk &&
            vibOk;

        GD.Print(string.Create(CultureInfo.InvariantCulture,
            $"SQUASH3D_PLATFORM_SDK={(allOk ? "PASS" : "FAIL")} platform={info.PlatformId} family={info.Family} provider={PlatformSdk.GetActiveProviderName()} isMock={info.IsMock} safeTop={safe.Top:0.##} loginOk={login.Success} adGrant={adCompleted.RewardGranted} adAbortGrant={adAborted.RewardGranted} payOk={pay.Success} shareOk={share.Success} lbOk={lbOk} vibOk={vibOk}"));
        return allOk;
    }

    private async Task RunStressBenchmarkAsync(int mobCount, int targetFrames)
    {
        ClearAllMobs();
        if (_player != null)
        {
            _player.ResetForRound(new Vector3(0f, 3.5f, 0f));
        }

        for (int i = 0; i < mobCount; i++)
        {
            float angle = (MathF.PI * 2.0f * i) / Math.Max(1, mobCount);
            float radius = 4.5f + (i % 5) * 1.6f;
            Vector3 pos = new(MathF.Cos(angle) * radius, 0.5f, MathF.Sin(angle) * radius);
            SpawnTargetedMob(pos, 1.0f);
        }

        _frameDeltaSamplesMs.Clear();
        _frameWorkSamplesMs.Clear();
        _stressWarmupLeft = 12;
        _stressTargetFrames = Math.Max(20, targetFrames);
        _lastFrameTicksUsec = Time.Singleton?.GetTicksUsec() ?? 0;
        _stressBenchTcs = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        _stressBenchActive = true;

        await _stressBenchTcs.Task;

        double[] sortedFrame = _frameDeltaSamplesMs.OrderBy(x => x).ToArray();
        double avgMs = sortedFrame.Length > 0 ? sortedFrame.Average() : 0.0;
        double p50Ms = Percentile(sortedFrame, 0.50);
        double p95Ms = Percentile(sortedFrame, 0.95);

        double[] sortedWork = _frameWorkSamplesMs.OrderBy(x => x).ToArray();
        double workAvgMs = sortedWork.Length > 0 ? sortedWork.Average() : 0.0;
        double workP50Ms = Percentile(sortedWork, 0.50);
        double workP95Ms = Percentile(sortedWork, 0.95);

        ulong staticPeakBytes = OS.Singleton?.GetStaticMemoryPeakUsage() ?? 0;
        ulong staticCurBytes = OS.Singleton?.GetStaticMemoryUsage() ?? 0;
        if (staticPeakBytes == 0 && !OperatingSystem.IsBrowser())
        {
            long ws = System.Environment.WorkingSet;
            if (ws > 0)
            {
                staticPeakBytes = (ulong)ws;
                staticCurBytes = (ulong)ws;
            }
        }
        long managedBytes = GC.GetTotalMemory(false);

        double staticPeakMB = Math.Round(staticPeakBytes / BytesPerMB, 4);
        double staticCurMB = Math.Round(staticCurBytes / BytesPerMB, 4);
        double managedMB = Math.Round(managedBytes / BytesPerMB, 4);

        GD.Print(string.Create(CultureInfo.InvariantCulture,
            $"SQUASH3D_STRESS_BENCH=PASS mobs={mobCount} frames={sortedFrame.Length} avgMs={avgMs:0.###} p50Ms={p50Ms:0.###} p95Ms={p95Ms:0.###} workAvgMs={workAvgMs:0.###} workP50Ms={workP50Ms:0.###} workP95Ms={workP95Ms:0.###} staticMemPeakMB={staticPeakMB:0.####} staticMemCurMB={staticCurMB:0.####} managedMemMB={managedMB:0.####}"));

        ClearAllMobs();
        await Task.Delay(50);
    }

    private static double Percentile(double[] sorted, double p)
    {
        if (sorted.Length == 0) return 0.0;
        int idx = (int)Math.Ceiling(p * sorted.Length) - 1;
        idx = Math.Clamp(idx, 0, sorted.Length - 1);
        return sorted[idx];
    }

    private void OnMobTimerTimeout()
    {
        if (_gameOver || _autoPlayActive || _stressBenchActive || MobScene == null || _spawnLocation == null || _player == null)
        {
            return;
        }
        _spawnLocation.ProgressRatio = (float)Rng.NextDouble();
        SpawnMobAt(_spawnLocation.Position, _player.Position, 1.0f, 0.45f);
    }

    private void SpawnTargetedMob(Vector3 startPos, float speedScale)
    {
        Vector3 target = _player != null ? _player.Position : Vector3.Zero;
        SpawnMobAt(startPos, target, speedScale, 0.15f);
    }

    private void SpawnMobAt(Vector3 startPos, Vector3 targetPos, float speedScale, float yawJitter)
    {
        if (MobScene == null) return;
        Mob mob = MobScene.Instantiate<Mob>();
        AddChild(mob);
        mob.Initialize(startPos, targetPos, speedScale, yawJitter);
        mob.Connect("squashed", args =>
        {
            int pts = args.Length > 0 ? args[0].AsInt32() : _rules.basePoints;
            OnMobSquashed(pts);
        });
        _activeMobs.Add(mob);
    }

    private void OnMobSquashed(int points)
    {
        _roundSquashes++;
        _sessionTotalSquashes++;
        PlatformSdk.VibrateShort(VibrationStyle.Light);
        int combo = _player?.CurrentCombo ?? 1;
        int earned = points + Math.Max(0, combo - 1) * _rules.comboBonus;
        _roundScore += earned;
        if (_roundScore > _save.BestScore)
        {
            _save.BestScore = _roundScore;
        }
        UpdateHud();
    }

    private void OnPlayerHit()
    {
        if (_autoPlayActive || _stressBenchActive) return;
        _gameOver = true;
        _mobTimer?.Stop();
        RecordRoundCompletion(_roundScore, _roundSquashes);
        if (_retryOverlay != null) _retryOverlay.Visible = true;
    }

    private void RestartInteractiveRound()
    {
        _gameOver = false;
        _roundNumber++;
        _roundScore = 0;
        _roundSquashes = 0;
        ClearAllMobs();
        _player?.ResetForRound(new Vector3(0f, 0.85f, 0f));
        if (_retryOverlay != null) _retryOverlay.Visible = false;
        UpdateHud();
        _mobTimer?.Start();
    }

    private void RecordRoundCompletion(int roundScore, int roundSquashes)
    {
        _save.TotalSquashed += roundSquashes;
        _save.RunsCompleted += 1;
        if (roundScore > _save.BestScore)
        {
            _save.BestScore = roundScore;
        }
        _save.RecentRoundScores.Add(roundScore);
        if (_save.RecentRoundScores.Count > 20)
        {
            _save.RecentRoundScores.RemoveAt(0);
        }
        _save.LastUpdatedUtc = DateTime.UtcNow.ToString("O");
        SaveGameData();
        UpdateHud();
    }

    private void UpdateHud()
    {
        int combo = _player?.CurrentCombo ?? 0;
        _scoreLabel?.Refresh(_roundScore, combo, _save.BestScore, _roundNumber);
    }

    private void PruneDeadMobs()
    {
        for (int i = _activeMobs.Count - 1; i >= 0; i--)
        {
            if (!GodotObject.IsInstanceValid(_activeMobs[i]))
            {
                _activeMobs.RemoveAt(i);
            }
        }
    }

    private void ClearAllMobs()
    {
        for (int i = 0; i < _activeMobs.Count; i++)
        {
            if (GodotObject.IsInstanceValid(_activeMobs[i]))
            {
                _activeMobs[i].QueueFree();
            }
        }
        _activeMobs.Clear();
    }

    private void LoadGameRules()
    {
        try
        {
            byte[]? raw = GodotBridge.ReadResFileBytes("res://data/game-rules.json");
            if (raw != null && raw.Length > 0)
            {
                GameRulesConfig? parsed = JsonSerializer.Deserialize<GameRulesConfig>(Encoding.UTF8.GetString(raw));
                if (parsed != null)
                {
                    _rules = parsed;
                    PointsPerSquash = Math.Max(1, _rules.basePoints);
                }
            }
        }
        catch (Exception ex)
        {
            GD.PrintErr($"[Squash3D] Failed to parse res://data/game-rules.json: {ex.Message}");
        }
    }

    private string ResolveSavePath()
    {
        string? envDir = System.Environment.GetEnvironmentVariable("GODOTCSX_SAVE_DIR");
        if (!string.IsNullOrWhiteSpace(envDir))
        {
            Directory.CreateDirectory(envDir);
            return Path.Combine(envDir, "squash3d_save.json");
        }
        string? globalized = ProjectSettings.Singleton?.GlobalizePath("user://squash3d_save.json");
        if (!string.IsNullOrWhiteSpace(globalized))
        {
            string? dir = Path.GetDirectoryName(globalized);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            return globalized;
        }
        return Path.Combine(Path.GetTempPath(), "squash3d_save.json");
    }

    private string ResolveBrowserMirrorSavePath()
    {
        return Path.Combine(HotUpdate.ResolveRootDirectory(), "squash3d_save.json");
    }

    private void LoadSaveData()
    {
        string savePath = ResolveSavePath();
        string mirrorPath = ResolveBrowserMirrorSavePath();

        if (ReadIntOption("save-reset", "GODOTCSX_SAVE_RESET", 0) == 1)
        {
            try { if (File.Exists(savePath)) File.Delete(savePath); } catch { }
            try { if (File.Exists(mirrorPath)) File.Delete(mirrorPath); } catch { }
            _save = new SquashSaveData();
            return;
        }

        string? source = File.Exists(savePath) ? savePath : (File.Exists(mirrorPath) ? mirrorPath : null);
        if (source == null)
        {
            _save = new SquashSaveData();
            return;
        }

        bool loadedOk = false;
        try
        {
            using FileStream fs = File.OpenRead(source);
            using StreamReader reader = new(fs, Encoding.UTF8);
            string json = reader.ReadToEnd();
            SquashSaveData? parsed = JsonSerializer.Deserialize<SquashSaveData>(json);
            if (parsed != null)
            {
                _save = parsed;
                _loadedPreviousSave = _save.RunsCompleted > 0 || _save.BestScore > 0;
                _previousBestScore = _save.BestScore;
                _previousRunsCompleted = _save.RunsCompleted;
                loadedOk = true;
            }
        }
        catch (Exception ex)
        {
            GD.PrintErr($"[Squash3D] Save recovery fallback triggered: {ex.Message}");
            _save = new SquashSaveData();
        }
        finally
        {
            if (loadedOk && source == mirrorPath && !File.Exists(savePath))
            {
                try { File.Copy(mirrorPath, savePath, overwrite: true); } catch { }
            }
        }
    }

    private void SaveGameData()
    {
        string json = JsonSerializer.Serialize(_save, new JsonSerializerOptions { WriteIndented = true });
        string savePath = ResolveSavePath();
        try
        {
            using FileStream fs = File.Create(savePath);
            using StreamWriter writer = new(fs, new UTF8Encoding(false));
            writer.Write(json);
        }
        catch (Exception ex)
        {
            GD.PrintErr($"[Squash3D] Failed to write save file: {ex.Message}");
        }

        if (OperatingSystem.IsBrowser())
        {
            try
            {
                string mirrorPath = ResolveBrowserMirrorSavePath();
                Directory.CreateDirectory(Path.GetDirectoryName(mirrorPath)!);
                File.WriteAllText(mirrorPath, json, new UTF8Encoding(false));
                FlushBrowserPersistentMirror();
            }
            catch (Exception ex)
            {
                GD.PrintErr($"[Squash3D] Browser mirror save failed: {ex.Message}");
            }
        }
    }

    private static void FlushBrowserPersistentMirror()
    {
        if (!OperatingSystem.IsBrowser()) return;
        try
        {
            string statePath = Path.Combine(HotUpdate.ResolveRootDirectory(), HotUpdate.StateFileName);
            if (!File.Exists(statePath))
            {
                HotUpdate.MarkBootHealthy();
                return;
            }
            // Toggle trailing newline on state.json (valid JSON) so Web/WeChat frame pump syncs all mirror files immediately
            string text = File.ReadAllText(statePath, Encoding.UTF8);
            string toggled = text.EndsWith("\n\n", StringComparison.Ordinal) ? text.TrimEnd('\r', '\n') + "\n" : text + "\n\n";
            File.WriteAllText(statePath, toggled, new UTF8Encoding(false));
        }
        catch { }
    }

    private static int ReadIntOption(string cliKey, string envKey, int fallback)
    {
        string? envVal = System.Environment.GetEnvironmentVariable(envKey);
        if (!string.IsNullOrWhiteSpace(envVal) && int.TryParse(envVal.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out int parsedEnv))
        {
            return parsedEnv;
        }

        string prefix = $"--{cliKey}=";
        try
        {
            foreach (string arg in System.Environment.GetCommandLineArgs())
            {
                if (arg.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) &&
                    int.TryParse(arg.Substring(prefix.Length), NumberStyles.Integer, CultureInfo.InvariantCulture, out int parsedArg))
                {
                    return parsedArg;
                }
            }
        }
        catch { }

        return fallback;
    }

    private void FinishProcess(int exitCode)
    {
        if (!OperatingSystem.IsBrowser())
        {
            GetTree()?.Quit(exitCode);
        }
    }
}
