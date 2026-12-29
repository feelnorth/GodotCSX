#nullable enable
using System;
using System.Text.Json;
using Godot;
using StarfallVanguard.Models;

namespace StarfallVanguard.State;

public static class GameSessionState
{
    public const string ProfileSlotKey = "starfall_vanguard_profile";
    public const string CheckpointSlotKey = "starfall_vanguard_checkpoint";
    public const string BalanceConfigPath = "res://data/game-balance.json";

    public static bool Initialized;
    public static int TargetAutoPlayRounds;
    public static bool AutoPlayPauseCycle;
    public static int CompletedRoundsInSession;
    public static bool ReleaseCompleteLogged;
    public static bool LoadedExistingProfileOnBoot;

    public static GameBalanceConfig ActiveConfig = new();
    public static PlayerSaveProfile ActiveProfile = new();

    // Per-run battle summary transferred from BattleArena -> ResultSummary
    public static int LastRunNumber;
    public static int LastRunWavesCleared;
    public static int LastRunEnemiesSpawned;
    public static int LastRunEnemiesDefeated;
    public static int LastRunLootCollected;
    public static int LastRunRawGold;
    public static int LastRunScore;
    public static int LastRunSteadyAllocFrames;
    public static long LastRunSteadyAllocTotalBytes;
    public static long LastRunSteadyAllocMaxBytes;

    // Session-wide steady-state & lifecycle telemetry
    public static int TotalSteadyAllocFrames;
    public static long TotalSteadyAllocBytes;
    public static long MaxSteadyAllocBytesPerFrame;
    public static int LifecyclePauseCount;
    public static int LifecycleResumeCount;
    public static bool BattleActiveLogged;

    public static void EnsureInitialized()
    {
        if (Initialized) return;
        Initialized = true;

        string? roundsEnv = Environment.GetEnvironmentVariable("GODOTCSX_AUTO_PLAY_ROUNDS");
        if (!string.IsNullOrEmpty(roundsEnv) && int.TryParse(roundsEnv, out int parsedRounds) && parsedRounds > 0)
        {
            TargetAutoPlayRounds = parsedRounds;
        }
        string? pauseEnv = Environment.GetEnvironmentVariable("GODOTCSX_AUTO_PLAY_PAUSE_CYCLE");
        AutoPlayPauseCycle = pauseEnv == "1" || string.Equals(pauseEnv, "true", StringComparison.OrdinalIgnoreCase);

        string? resetEnv = Environment.GetEnvironmentVariable("GODOTCSX_AUTO_PLAY_RESET_SAVE");
        if (resetEnv == "1" || string.Equals(resetEnv, "true", StringComparison.OrdinalIgnoreCase))
        {
            SaveStorage.Delete(ProfileSlotKey);
            SaveStorage.Delete(CheckpointSlotKey);
        }

        ReloadBalanceConfig();
        LoadProfile();
    }

    public static void ReloadBalanceConfig()
    {
        GameBalanceConfig cfg = new();
        if (GameConfig.ResFileExists(BalanceConfigPath))
        {
            string? raw = GameConfig.ReadResText(BalanceConfigPath);
            if (!string.IsNullOrEmpty(raw))
            {
                string trimmed = raw.Trim();
                if (trimmed.Length >= 2 && trimmed[0] == '{' && trimmed[trimmed.Length - 1] == '}')
                {
                    GameBalanceConfig? parsed = JsonSerializer.Deserialize(trimmed, GameJsonContext.Default.GameBalanceConfig);
                    if (parsed != null)
                    {
                        cfg = parsed;
                    }
                }
            }
        }
        if (cfg.WavesPerRun < 1) cfg.WavesPerRun = 1;
        if (cfg.EnemiesPerWave < 1) cfg.EnemiesPerWave = 1;
        if (cfg.GoldMultiplier <= 0.0) cfg.GoldMultiplier = 1.0;
        if (cfg.BaseScorePerEnemy <= 0) cfg.BaseScorePerEnemy = 100;
        if (cfg.BaseGoldPerOrb <= 0) cfg.BaseGoldPerOrb = 25;
        ActiveConfig = cfg;
    }

    public static void LoadProfile()
    {
        if (SaveStorage.Exists(ProfileSlotKey) && SaveStorage.TryReadText(ProfileSlotKey, out string raw))
        {
            string trimmed = raw.Trim();
            if (trimmed.Length >= 2 && trimmed[0] == '{' && trimmed[trimmed.Length - 1] == '}')
            {
                PlayerSaveProfile? parsed = JsonSerializer.Deserialize(trimmed, GameJsonContext.Default.PlayerSaveProfile);
                if (parsed != null)
                {
                    ActiveProfile = parsed;
                    LoadedExistingProfileOnBoot = true;
                    return;
                }
            }
        }
        ActiveProfile = new PlayerSaveProfile();
        LoadedExistingProfileOnBoot = false;
    }

    public static bool PersistProfile()
    {
        string json = JsonSerializer.Serialize(ActiveProfile, GameJsonContext.Default.PlayerSaveProfile);
        return SaveStorage.WriteText(ProfileSlotKey, json);
    }

    public static bool PersistCheckpoint(int wave, int score, int gold)
    {
        BattleCheckpointState cp = new()
        {
            ActiveWave = wave,
            RunScore = score,
            RunGold = gold,
            LifecyclePauses = LifecyclePauseCount,
        };
        string json = JsonSerializer.Serialize(cp, GameJsonContext.Default.BattleCheckpointState);
        return SaveStorage.WriteText(CheckpointSlotKey, json);
    }

    public static void ResetProfile()
    {
        ActiveProfile = new PlayerSaveProfile();
        SaveStorage.Delete(ProfileSlotKey);
        SaveStorage.Delete(CheckpointSlotKey);
        PersistProfile();
    }

    public static void RecordSteadyFrameAllocation(long allocBytes)
    {
        if (allocBytes < 0) allocBytes = 0;
        LastRunSteadyAllocFrames++;
        LastRunSteadyAllocTotalBytes += allocBytes;
        if (allocBytes > LastRunSteadyAllocMaxBytes) LastRunSteadyAllocMaxBytes = allocBytes;

        TotalSteadyAllocFrames++;
        TotalSteadyAllocBytes += allocBytes;
        if (allocBytes > MaxSteadyAllocBytesPerFrame) MaxSteadyAllocBytesPerFrame = allocBytes;
    }

    public static ImageTexture? CreateSolidTexture(int width, int height, Color color)
    {
        Image? img = Image.CreateEmpty(width, height, false, ImageFormat.FORMAT_RGBA8);
        if (img == null) return null;
        img.Fill(color);
        return ImageTexture.CreateFromImage(img);
    }

    public static bool SwitchScene(Node? hostParent, string sceneResPath, Action queueFreeCurrent)
    {
        if (hostParent == null) return false;
        PackedScene? packed = PackedScene.Load(sceneResPath);
        if (packed == null) return false;
        Node? nextRoot = packed.Instantiate();
        if (nextRoot == null) return false;
        hostParent.AddChild(nextRoot);
        queueFreeCurrent();
        return true;
    }
}
