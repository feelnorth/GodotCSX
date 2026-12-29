#nullable enable
using Godot;

namespace SquashTheCreeps3D;

/// <summary>
/// Real-time 2D HUD score, combo, best score, and round indicator.
/// </summary>
public partial class ScoreLabel : Label
{
    public int Score { get; private set; }
    public int Combo { get; private set; }
    public int BestScore { get; private set; }
    public int RoundNumber { get; private set; } = 1;

    public void Refresh(int score, int combo, int bestScore, int roundNumber)
    {
        Score = score;
        Combo = combo;
        BestScore = bestScore;
        RoundNumber = roundNumber;
        Text = $"Score: {Score}  |  Combo: x{Combo}  |  Best: {BestScore}  |  Round: {RoundNumber}";
    }
}
