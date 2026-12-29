#nullable enable
using System;
using System.Globalization;
using System.Runtime.InteropServices;

namespace Godot;

[StructLayout(LayoutKind.Sequential)]
public struct Vector2 : IEquatable<Vector2>
{
    public float X;
    public float Y;

    public Vector2(float x, float y) { X = x; Y = y; }

    public static Vector2 Zero => new(0f, 0f);
    public static Vector2 One => new(1f, 1f);
    public static Vector2 Up => new(0f, -1f);
    public static Vector2 Down => new(0f, 1f);
    public static Vector2 Left => new(-1f, 0f);
    public static Vector2 Right => new(1f, 0f);

    public float Length() => MathF.Sqrt(X * X + Y * Y);
    public float LengthSquared() => X * X + Y * Y;
    public Vector2 Normalized() { float l = Length(); return l > 1e-6f ? new(X / l, Y / l) : Zero; }
    public float Dot(Vector2 b) => X * b.X + Y * b.Y;
    public float DistanceTo(Vector2 b) => (this - b).Length();
    public Vector2 Lerp(Vector2 to, float weight) => new(X + (to.X - X) * weight, Y + (to.Y - Y) * weight);

    public static Vector2 operator +(Vector2 a, Vector2 b) => new(a.X + b.X, a.Y + b.Y);
    public static Vector2 operator -(Vector2 a, Vector2 b) => new(a.X - b.X, a.Y - b.Y);
    public static Vector2 operator -(Vector2 a) => new(-a.X, -a.Y);
    public static Vector2 operator *(Vector2 a, float s) => new(a.X * s, a.Y * s);
    public static Vector2 operator *(float s, Vector2 a) => new(a.X * s, a.Y * s);
    public static Vector2 operator *(Vector2 a, Vector2 b) => new(a.X * b.X, a.Y * b.Y);
    public static Vector2 operator /(Vector2 a, float s) => new(a.X / s, a.Y / s);
    public static bool operator ==(Vector2 a, Vector2 b) => a.Equals(b);
    public static bool operator !=(Vector2 a, Vector2 b) => !a.Equals(b);
    public bool Equals(Vector2 other) => X.Equals(other.X) && Y.Equals(other.Y);
    public override bool Equals(object? obj) => obj is Vector2 v && Equals(v);
    public override int GetHashCode() => HashCode.Combine(X, Y);
    public override string ToString() => string.Create(CultureInfo.InvariantCulture, $"({X:0.###}, {Y:0.###})");
}

[StructLayout(LayoutKind.Sequential)]
public struct Vector2I : IEquatable<Vector2I>
{
    public int X;
    public int Y;

    public Vector2I(int x, int y) { X = x; Y = y; }
    public static Vector2I Zero => new(0, 0);
    public static Vector2I One => new(1, 1);

    public static Vector2I operator +(Vector2I a, Vector2I b) => new(a.X + b.X, a.Y + b.Y);
    public static Vector2I operator -(Vector2I a, Vector2I b) => new(a.X - b.X, a.Y - b.Y);
    public static Vector2I operator -(Vector2I a) => new(-a.X, -a.Y);
    public static Vector2I operator *(Vector2I a, int s) => new(a.X * s, a.Y * s);
    public static bool operator ==(Vector2I a, Vector2I b) => a.Equals(b);
    public static bool operator !=(Vector2I a, Vector2I b) => !a.Equals(b);
    public bool Equals(Vector2I other) => X == other.X && Y == other.Y;
    public override bool Equals(object? obj) => obj is Vector2I v && Equals(v);
    public override int GetHashCode() => HashCode.Combine(X, Y);
    public override string ToString() => $"({X}, {Y})";
}

[StructLayout(LayoutKind.Sequential)]
public struct Rect2 : IEquatable<Rect2>
{
    public Vector2 Position;
    public Vector2 Size;

    public Rect2(Vector2 position, Vector2 size) { Position = position; Size = size; }
    public Rect2(float x, float y, float width, float height) { Position = new(x, y); Size = new(width, height); }
    public Vector2 End => Position + Size;
    public bool HasPoint(Vector2 p) => p.X >= Position.X && p.Y >= Position.Y && p.X < Position.X + Size.X && p.Y < Position.Y + Size.Y;
    public bool Equals(Rect2 other) => Position.Equals(other.Position) && Size.Equals(other.Size);
    public override bool Equals(object? obj) => obj is Rect2 r && Equals(r);
    public override int GetHashCode() => HashCode.Combine(Position, Size);
    public static bool operator ==(Rect2 a, Rect2 b) => a.Equals(b);
    public static bool operator !=(Rect2 a, Rect2 b) => !a.Equals(b);
    public override string ToString() => $"[P: {Position}, S: {Size}]";
}

[StructLayout(LayoutKind.Sequential)]
public struct Rect2I : IEquatable<Rect2I>
{
    public Vector2I Position;
    public Vector2I Size;

    public Rect2I(Vector2I position, Vector2I size) { Position = position; Size = size; }
    public Rect2I(int x, int y, int width, int height) { Position = new(x, y); Size = new(width, height); }
    public bool Equals(Rect2I other) => Position.Equals(other.Position) && Size.Equals(other.Size);
    public override bool Equals(object? obj) => obj is Rect2I r && Equals(r);
    public override int GetHashCode() => HashCode.Combine(Position, Size);
    public static bool operator ==(Rect2I a, Rect2I b) => a.Equals(b);
    public static bool operator !=(Rect2I a, Rect2I b) => !a.Equals(b);
    public override string ToString() => $"[P: {Position}, S: {Size}]";
}

[StructLayout(LayoutKind.Sequential)]
public struct Vector3 : IEquatable<Vector3>
{
    public float X;
    public float Y;
    public float Z;

    public Vector3(float x, float y, float z) { X = x; Y = y; Z = z; }

    public static Vector3 Zero => new(0f, 0f, 0f);
    public static Vector3 One => new(1f, 1f, 1f);
    public static Vector3 Up => new(0f, 1f, 0f);
    public static Vector3 Down => new(0f, -1f, 0f);
    public static Vector3 Left => new(-1f, 0f, 0f);
    public static Vector3 Right => new(1f, 0f, 0f);
    public static Vector3 Forward => new(0f, 0f, -1f);
    public static Vector3 Back => new(0f, 0f, 1f);

    public float Length() => MathF.Sqrt(X * X + Y * Y + Z * Z);
    public float LengthSquared() => X * X + Y * Y + Z * Z;
    public Vector3 Normalized() { float l = Length(); return l > 1e-6f ? new(X / l, Y / l, Z / l) : Zero; }
    public float Dot(Vector3 b) => X * b.X + Y * b.Y + Z * b.Z;
    public Vector3 Cross(Vector3 b) => new(Y * b.Z - Z * b.Y, Z * b.X - X * b.Z, X * b.Y - Y * b.X);
    public float DistanceTo(Vector3 b) => (this - b).Length();
    public Vector3 Lerp(Vector3 to, float weight) => new(X + (to.X - X) * weight, Y + (to.Y - Y) * weight, Z + (to.Z - Z) * weight);

    public static Vector3 operator +(Vector3 a, Vector3 b) => new(a.X + b.X, a.Y + b.Y, a.Z + b.Z);
    public static Vector3 operator -(Vector3 a, Vector3 b) => new(a.X - b.X, a.Y - b.Y, a.Z - b.Z);
    public static Vector3 operator -(Vector3 a) => new(-a.X, -a.Y, -a.Z);
    public static Vector3 operator *(Vector3 a, float s) => new(a.X * s, a.Y * s, a.Z * s);
    public static Vector3 operator *(float s, Vector3 a) => new(a.X * s, a.Y * s, a.Z * s);
    public static Vector3 operator *(Vector3 a, Vector3 b) => new(a.X * b.X, a.Y * b.Y, a.Z * b.Z);
    public static Vector3 operator /(Vector3 a, float s) => new(a.X / s, a.Y / s, a.Z / s);
    public static bool operator ==(Vector3 a, Vector3 b) => a.Equals(b);
    public static bool operator !=(Vector3 a, Vector3 b) => !a.Equals(b);
    public bool Equals(Vector3 other) => X.Equals(other.X) && Y.Equals(other.Y) && Z.Equals(other.Z);
    public override bool Equals(object? obj) => obj is Vector3 v && Equals(v);
    public override int GetHashCode() => HashCode.Combine(X, Y, Z);
    public override string ToString() => string.Create(CultureInfo.InvariantCulture, $"({X:0.###}, {Y:0.###}, {Z:0.###})");
}

[StructLayout(LayoutKind.Sequential)]
public struct Vector3I : IEquatable<Vector3I>
{
    public int X;
    public int Y;
    public int Z;

    public Vector3I(int x, int y, int z) { X = x; Y = y; Z = z; }
    public static Vector3I Zero => new(0, 0, 0);
    public static Vector3I One => new(1, 1, 1);

    public static Vector3I operator +(Vector3I a, Vector3I b) => new(a.X + b.X, a.Y + b.Y, a.Z + b.Z);
    public static Vector3I operator -(Vector3I a, Vector3I b) => new(a.X - b.X, a.Y - b.Y, a.Z - b.Z);
    public static bool operator ==(Vector3I a, Vector3I b) => a.Equals(b);
    public static bool operator !=(Vector3I a, Vector3I b) => !a.Equals(b);
    public bool Equals(Vector3I other) => X == other.X && Y == other.Y && Z == other.Z;
    public override bool Equals(object? obj) => obj is Vector3I v && Equals(v);
    public override int GetHashCode() => HashCode.Combine(X, Y, Z);
    public override string ToString() => $"({X}, {Y}, {Z})";
}

[StructLayout(LayoutKind.Sequential)]
public struct Transform2D : IEquatable<Transform2D>
{
    public Vector2 X;
    public Vector2 Y;
    public Vector2 Origin;

    public Transform2D(Vector2 xAxis, Vector2 yAxis, Vector2 origin) { X = xAxis; Y = yAxis; Origin = origin; }
    public static Transform2D Identity => new(new(1f, 0f), new(0f, 1f), Vector2.Zero);

    public bool Equals(Transform2D other) => X.Equals(other.X) && Y.Equals(other.Y) && Origin.Equals(other.Origin);
    public override bool Equals(object? obj) => obj is Transform2D t && Equals(t);
    public override int GetHashCode() => HashCode.Combine(X, Y, Origin);
    public static bool operator ==(Transform2D a, Transform2D b) => a.Equals(b);
    public static bool operator !=(Transform2D a, Transform2D b) => !a.Equals(b);
}

[StructLayout(LayoutKind.Sequential)]
public struct Vector4 : IEquatable<Vector4>
{
    public float X;
    public float Y;
    public float Z;
    public float W;

    public Vector4(float x, float y, float z, float w) { X = x; Y = y; Z = z; W = w; }
    public static Vector4 Zero => new(0f, 0f, 0f, 0f);
    public static Vector4 One => new(1f, 1f, 1f, 1f);

    public bool Equals(Vector4 other) => X.Equals(other.X) && Y.Equals(other.Y) && Z.Equals(other.Z) && W.Equals(other.W);
    public override bool Equals(object? obj) => obj is Vector4 v && Equals(v);
    public override int GetHashCode() => HashCode.Combine(X, Y, Z, W);
    public static bool operator ==(Vector4 a, Vector4 b) => a.Equals(b);
    public static bool operator !=(Vector4 a, Vector4 b) => !a.Equals(b);
}

[StructLayout(LayoutKind.Sequential)]
public struct Vector4I : IEquatable<Vector4I>
{
    public int X;
    public int Y;
    public int Z;
    public int W;

    public Vector4I(int x, int y, int z, int w) { X = x; Y = y; Z = z; W = w; }
    public bool Equals(Vector4I other) => X == other.X && Y == other.Y && Z == other.Z && W == other.W;
    public override bool Equals(object? obj) => obj is Vector4I v && Equals(v);
    public override int GetHashCode() => HashCode.Combine(X, Y, Z, W);
    public static bool operator ==(Vector4I a, Vector4I b) => a.Equals(b);
    public static bool operator !=(Vector4I a, Vector4I b) => !a.Equals(b);
}

[StructLayout(LayoutKind.Sequential)]
public struct Plane : IEquatable<Plane>
{
    public Vector3 Normal;
    public float D;

    public Plane(Vector3 normal, float d) { Normal = normal; D = d; }
    public Plane(float a, float b, float c, float d) { Normal = new(a, b, c); D = d; }
    public bool Equals(Plane other) => Normal.Equals(other.Normal) && D.Equals(other.D);
    public override bool Equals(object? obj) => obj is Plane p && Equals(p);
    public override int GetHashCode() => HashCode.Combine(Normal, D);
    public static bool operator ==(Plane a, Plane b) => a.Equals(b);
    public static bool operator !=(Plane a, Plane b) => !a.Equals(b);
}

[StructLayout(LayoutKind.Sequential)]
public struct Quaternion : IEquatable<Quaternion>
{
    public float X;
    public float Y;
    public float Z;
    public float W;

    public Quaternion(float x, float y, float z, float w) { X = x; Y = y; Z = z; W = w; }
    public static Quaternion Identity => new(0f, 0f, 0f, 1f);
    public bool Equals(Quaternion other) => X.Equals(other.X) && Y.Equals(other.Y) && Z.Equals(other.Z) && W.Equals(other.W);
    public override bool Equals(object? obj) => obj is Quaternion q && Equals(q);
    public override int GetHashCode() => HashCode.Combine(X, Y, Z, W);
    public static bool operator ==(Quaternion a, Quaternion b) => a.Equals(b);
    public static bool operator !=(Quaternion a, Quaternion b) => !a.Equals(b);
}

[StructLayout(LayoutKind.Sequential)]
public struct AABB : IEquatable<AABB>
{
    public Vector3 Position;
    public Vector3 Size;

    public AABB(Vector3 position, Vector3 size) { Position = position; Size = size; }
    public Vector3 End => Position + Size;
    public bool Equals(AABB other) => Position.Equals(other.Position) && Size.Equals(other.Size);
    public override bool Equals(object? obj) => obj is AABB a && Equals(a);
    public override int GetHashCode() => HashCode.Combine(Position, Size);
    public static bool operator ==(AABB a, AABB b) => a.Equals(b);
    public static bool operator !=(AABB a, AABB b) => !a.Equals(b);
}

/// <summary>
/// Godot 4.6 row-major 3x3 Basis (Vector3 rows[3]), matching godot::Basis binary memory layout exactly.
/// </summary>
[StructLayout(LayoutKind.Sequential)]
public struct Basis : IEquatable<Basis>
{
    public Vector3 Row0;
    public Vector3 Row1;
    public Vector3 Row2;

    public Basis(Vector3 xAxis, Vector3 yAxis, Vector3 zAxis)
    {
        Row0 = new Vector3(xAxis.X, yAxis.X, zAxis.X);
        Row1 = new Vector3(xAxis.Y, yAxis.Y, zAxis.Y);
        Row2 = new Vector3(xAxis.Z, yAxis.Z, zAxis.Z);
    }

    public static Basis Identity => new(new(1f, 0f, 0f), new(0f, 1f, 0f), new(0f, 0f, 1f));

    public Vector3 X
    {
        readonly get => new(Row0.X, Row1.X, Row2.X);
        set { Row0.X = value.X; Row1.X = value.Y; Row2.X = value.Z; }
    }

    public Vector3 Y
    {
        readonly get => new(Row0.Y, Row1.Y, Row2.Y);
        set { Row0.Y = value.X; Row1.Y = value.Y; Row2.Y = value.Z; }
    }

    public Vector3 Z
    {
        readonly get => new(Row0.Z, Row1.Z, Row2.Z);
        set { Row0.Z = value.X; Row1.Z = value.Y; Row2.Z = value.Z; }
    }

    public static Basis FromScale(Vector3 scale) => new(new(scale.X, 0f, 0f), new(0f, scale.Y, 0f), new(0f, 0f, scale.Z));

    public static Vector3 operator *(Basis b, Vector3 v) => new(b.Row0.Dot(v), b.Row1.Dot(v), b.Row2.Dot(v));

    public bool Equals(Basis other) => Row0.Equals(other.Row0) && Row1.Equals(other.Row1) && Row2.Equals(other.Row2);
    public override bool Equals(object? obj) => obj is Basis b && Equals(b);
    public override int GetHashCode() => HashCode.Combine(Row0, Row1, Row2);
    public static bool operator ==(Basis a, Basis b) => a.Equals(b);
    public static bool operator !=(Basis a, Basis b) => !a.Equals(b);
}

[StructLayout(LayoutKind.Sequential)]
public struct Transform3D : IEquatable<Transform3D>
{
    public Basis Basis;
    public Vector3 Origin;

    public Transform3D(Basis basis, Vector3 origin) { Basis = basis; Origin = origin; }
    public static Transform3D Identity => new(Basis.Identity, Vector3.Zero);

    public static Vector3 operator *(Transform3D t, Vector3 v) => (t.Basis * v) + t.Origin;

    public bool Equals(Transform3D other) => Basis.Equals(other.Basis) && Origin.Equals(other.Origin);
    public override bool Equals(object? obj) => obj is Transform3D t && Equals(t);
    public override int GetHashCode() => HashCode.Combine(Basis, Origin);
    public static bool operator ==(Transform3D a, Transform3D b) => a.Equals(b);
    public static bool operator !=(Transform3D a, Transform3D b) => !a.Equals(b);
}

[StructLayout(LayoutKind.Sequential)]
public struct Projection : IEquatable<Projection>
{
    public Vector4 X;
    public Vector4 Y;
    public Vector4 Z;
    public Vector4 W;

    public static Projection Identity => new()
    {
        X = new(1, 0, 0, 0),
        Y = new(0, 1, 0, 0),
        Z = new(0, 0, 1, 0),
        W = new(0, 0, 0, 1)
    };

    public bool Equals(Projection other) => X.Equals(other.X) && Y.Equals(other.Y) && Z.Equals(other.Z) && W.Equals(other.W);
    public override bool Equals(object? obj) => obj is Projection p && Equals(p);
    public override int GetHashCode() => HashCode.Combine(X, Y, Z, W);
    public static bool operator ==(Projection a, Projection b) => a.Equals(b);
    public static bool operator !=(Projection a, Projection b) => !a.Equals(b);
}

[StructLayout(LayoutKind.Sequential)]
public struct Color : IEquatable<Color>
{
    public float R;
    public float G;
    public float B;
    public float A;

    public Color(float r, float g, float b, float a = 1f) { R = r; G = g; B = b; A = a; }

    public static Color White => new(1f, 1f, 1f, 1f);
    public static Color Black => new(0f, 0f, 0f, 1f);
    public static Color Red => new(1f, 0f, 0f, 1f);
    public static Color Green => new(0f, 1f, 0f, 1f);
    public static Color Blue => new(0f, 0f, 1f, 1f);
    public static Color Transparent => new(0f, 0f, 0f, 0f);

    public bool Equals(Color other) => R.Equals(other.R) && G.Equals(other.G) && B.Equals(other.B) && A.Equals(other.A);
    public override bool Equals(object? obj) => obj is Color c && Equals(c);
    public override int GetHashCode() => HashCode.Combine(R, G, B, A);
    public static bool operator ==(Color a, Color b) => a.Equals(b);
    public static bool operator !=(Color a, Color b) => !a.Equals(b);
    public override string ToString() => string.Create(CultureInfo.InvariantCulture, $"({R:0.###}, {G:0.###}, {B:0.###}, {A:0.###})");
}

[StructLayout(LayoutKind.Sequential)]
public struct RID : IEquatable<RID>
{
    public ulong Id;

    public RID(ulong id) { Id = id; }
    public bool IsValid => Id != 0;
    public bool Equals(RID other) => Id == other.Id;
    public override bool Equals(object? obj) => obj is RID r && Equals(r);
    public override int GetHashCode() => Id.GetHashCode();
    public static bool operator ==(RID a, RID b) => a.Id == b.Id;
    public static bool operator !=(RID a, RID b) => a.Id != b.Id;
}
