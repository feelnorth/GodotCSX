#nullable enable
using System;
using System.Text;

namespace Godot;

public static class SaveStorage
{
    public static bool IsValidSlotKey(string? slotKey)
    {
        if (string.IsNullOrEmpty(slotKey) || slotKey.Length > 64) return false;
        for (int i = 0; i < slotKey.Length; i++)
        {
            char c = slotKey[i];
            bool ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-';
            if (!ok) return false;
        }
        return true;
    }

    private static byte[] EncodeValidatedKey(string slotKey)
    {
        if (!IsValidSlotKey(slotKey))
        {
            throw new ArgumentException("SaveStorage slotKey must match ^[A-Za-z0-9_-]{1,64}$.", nameof(slotKey));
        }
        return Encoding.UTF8.GetBytes(slotKey);
    }

    public static bool WriteText(string slotKey, string content)
    {
        if (content == null) throw new ArgumentNullException(nameof(content));
        byte[] keyUtf8 = EncodeValidatedKey(slotKey);
        byte[] valUtf8 = Encoding.UTF8.GetBytes(content);
        return GodotNative.SaveWriteTextNative(keyUtf8, valUtf8) == 1;
    }

    public static string? ReadText(string slotKey)
    {
        byte[] keyUtf8 = EncodeValidatedKey(slotKey);
        int length = GodotNative.SaveReadTextNative(keyUtf8, null);
        if (length < 0) return null;
        if (length == 0) return string.Empty;
        byte[] buffer = new byte[length];
        int written = GodotNative.SaveReadTextNative(keyUtf8, buffer);
        if (written < 0) return null;
        int actualLen = written <= buffer.Length ? written : buffer.Length;
        return Encoding.UTF8.GetString(buffer, 0, actualLen);
    }

    public static bool TryReadText(string slotKey, out string text)
    {
        string? value = ReadText(slotKey);
        if (value == null)
        {
            text = string.Empty;
            return false;
        }
        text = value;
        return true;
    }

    public static bool Exists(string slotKey)
    {
        byte[] keyUtf8 = EncodeValidatedKey(slotKey);
        return GodotNative.SaveExistsNative(keyUtf8) == 1;
    }

    public static bool Delete(string slotKey)
    {
        byte[] keyUtf8 = EncodeValidatedKey(slotKey);
        return GodotNative.SaveDeleteNative(keyUtf8) == 1;
    }
}

public static class GameConfig
{
    public static bool IsSafeResPath(string? resPath)
    {
        if (string.IsNullOrEmpty(resPath) || resPath.Length <= 6 || resPath.Length > 512) return false;
        if (!resPath.StartsWith("res://", StringComparison.Ordinal)) return false;
        if (resPath.Contains("..", StringComparison.Ordinal)) return false;
        for (int i = 0; i < resPath.Length; i++)
        {
            char c = resPath[i];
            if (c < 0x20 || c == '\\') return false;
        }
        return true;
    }

    private static byte[] EncodeValidatedResPath(string resPath)
    {
        if (!IsSafeResPath(resPath))
        {
            throw new ArgumentException("GameConfig resPath must be a safe res:// resource path without traversal.", nameof(resPath));
        }
        return Encoding.UTF8.GetBytes(resPath);
    }

    public static bool ResFileExists(string resPath)
    {
        byte[] pathUtf8 = EncodeValidatedResPath(resPath);
        return GodotNative.ResFileExistsNative(pathUtf8) == 1;
    }

    public static string? ReadResText(string resPath)
    {
        byte[] pathUtf8 = EncodeValidatedResPath(resPath);
        int length = GodotNative.ResReadTextNative(pathUtf8, null);
        if (length < 0) return null;
        if (length == 0) return string.Empty;
        byte[] buffer = new byte[length];
        int written = GodotNative.ResReadTextNative(pathUtf8, buffer);
        if (written < 0) return null;
        int actualLen = written <= buffer.Length ? written : buffer.Length;
        int offset = 0;
        if (actualLen >= 3 && buffer[0] == 0xEF && buffer[1] == 0xBB && buffer[2] == 0xBF)
        {
            offset = 3;
            actualLen -= 3;
        }
        return Encoding.UTF8.GetString(buffer, offset, actualLen);
    }
}

public static class PlatformAudio
{
    private static int _triggerSeq;

    public static bool IsMiniGameHost => GodotNative.IsMiniGameHostNative();

    public static int PlaySfx(AudioStreamPlayer? player = null, float fromPosition = 0.0f, int triggerSeq = 0)
    {
        int seq = triggerSeq > 0 ? triggerSeq : ++_triggerSeq;
        if (IsMiniGameHost)
        {
            return GodotNative.InvokeHostAudioCommandNative(1, 2, seq);
        }
        if (player != null)
        {
            player.Play(fromPosition);
            return 1;
        }
        return 0;
    }

    public static int StopSfx(AudioStreamPlayer? player = null)
    {
        if (IsMiniGameHost)
        {
            return GodotNative.InvokeHostAudioCommandNative(3, 2, ++_triggerSeq);
        }
        if (player != null)
        {
            player.Stop();
            return 1;
        }
        return 0;
    }
}
