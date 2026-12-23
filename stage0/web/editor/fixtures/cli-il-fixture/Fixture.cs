using System;

namespace GodotCSX.CliIlFixture
{
    public static class Sample
    {
        // Tiny method header: small IL body (< 64 bytes), no locals, maxstack <= 8, no EH clauses.
        public static int TinyAdd(int a, int b) => a + b;

        // Fat method header WITHOUT EH clauses: local variables and > 64 bytes of IL, no try/catch/finally.
        public static int FatNoEh(int count)
        {
            int a = 1;
            int b = 2;
            int c = 3;
            int d = 4;
            for (int i = 0; i < count; i++)
            {
                int t = (a * 3) ^ (b + i);
                a = b + (t & 0xff);
                b = c + ((t >> 3) & 0xff);
                c = d ^ ((t << 2) + i);
                d = (d + a + b + c) ^ (i * 17);
            }
            return a + b + c + d;
        }

        // Fat method header WITH real CLI EHTable section: try/catch/finally clauses.
        public static int FatCompute(int count)
        {
            int total = 0;
            try
            {
                for (int i = 0; i < count; i++)
                {
                    int step = (i * 7) ^ (i + 3);
                    if ((step & 1) == 0)
                    {
                        total += step + 11;
                    }
                    else
                    {
                        total -= step - 5;
                    }
                }
                return total;
            }
            catch (InvalidOperationException)
            {
                return -1;
            }
            finally
            {
                total ^= 0x55;
            }
        }
    }
}
