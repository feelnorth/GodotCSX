#nullable enable
using System;
using System.Collections.Generic;
using Godot;
using StarfallVanguard.Entities;

namespace StarfallVanguard.State;

public static class BattleEntityRegistry
{
    public static readonly List<EnemyUnit> ActiveEnemies = new(16);
    public static readonly List<LootOrb> ActiveLoot = new(16);
    public static BattleHudController? ActiveHud;
    public static BattleArenaController? ActiveArena;

    public static void RegisterEnemy(EnemyUnit unit)
    {
        if (!ActiveEnemies.Contains(unit))
        {
            ActiveEnemies.Add(unit);
        }
    }

    public static void UnregisterEnemy(EnemyUnit unit)
    {
        ActiveEnemies.Remove(unit);
    }

    public static void RegisterLoot(LootOrb orb)
    {
        if (!ActiveLoot.Contains(orb))
        {
            ActiveLoot.Add(orb);
        }
    }

    public static void UnregisterLoot(LootOrb orb)
    {
        ActiveLoot.Remove(orb);
    }

    public static void ClearBattleRefs()
    {
        ActiveEnemies.Clear();
        ActiveLoot.Clear();
        ActiveHud = null;
        ActiveArena = null;
    }
}
