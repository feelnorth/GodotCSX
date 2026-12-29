#nullable enable
using System.Text.Json.Serialization;

namespace StarfallVanguard.Models;

public sealed class PlayerSaveProfile
{
    public int SchemaVersion { get; set; } = 1;
    public int BestScore { get; set; }
    public int TotalGold { get; set; }
    public int TotalWavesCleared { get; set; }
    public int TotalRunsCompleted { get; set; }
    public int LastConfigVersion { get; set; } = 1;
    public float VolumePercent { get; set; } = 80.0f;
    public bool VfxEnabled { get; set; } = true;
    public string PlayerCallsign { get; set; } = "星陨指挥官-AOT";
}

public sealed class GameBalanceConfig
{
    public int ConfigVersion { get; set; } = 1;
    public string BannerLabel { get; set; } = "星陨先锋-S1-常规演练";
    public double GoldMultiplier { get; set; } = 1.0;
    public int WavesPerRun { get; set; } = 2;
    public int EnemiesPerWave { get; set; } = 2;
    public int BaseScorePerEnemy { get; set; } = 100;
    public int BaseGoldPerOrb { get; set; } = 25;
}

public sealed class BattleCheckpointState
{
    public int ActiveWave { get; set; }
    public int RunScore { get; set; }
    public int RunGold { get; set; }
    public int LifecyclePauses { get; set; }
}

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase)]
[JsonSerializable(typeof(PlayerSaveProfile))]
[JsonSerializable(typeof(GameBalanceConfig))]
[JsonSerializable(typeof(BattleCheckpointState))]
public partial class GameJsonContext : JsonSerializerContext
{
}
