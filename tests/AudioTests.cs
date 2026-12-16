// Loads the built host and checks hearing: figures from synthetic tones, the
// spectrogram and WAV shapes, and (with AGCU_AUDIO_LIVE=1) a live capture of
// a quiet tone this process plays, against an unrelated silent process.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Threading;

static class AudioTests
{
    static int failures;
    static void Check(bool ok, string what) { if (!ok) { failures++; Console.WriteLine("FAIL " + what); } else Console.WriteLine("ok   " + what); }
    const BindingFlags Any = BindingFlags.Static | BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;

    static float[] Sine(double hz, double amplitude, int rate, double seconds)
    {
        float[] x = new float[(int)(rate * seconds)];
        for (int i = 0; i < x.Length; i++) x[i] = (float)(amplitude * Math.Sin(2 * Math.PI * hz * i / rate));
        return x;
    }

    static int Main(string[] args)
    {
        Assembly host = Assembly.LoadFrom(args[0]);
        Type figures = host.GetType("Axon.AudioFigures", true), listenerType = host.GetType("Axon.AudioListener", true);
        MethodInfo windows = figures.GetMethod("Windows", Any), spectrogram = figures.GetMethod("Spectrogram", Any), wav = figures.GetMethod("Wav", Any);

        IList rows = (IList)windows.Invoke(null, new object[] { Sine(440, 0.5, 48000, 1.0), 48000, 250, 100L });
        Check(rows.Count == 4, "one second gives four 250 ms windows (" + rows.Count + ")");
        foreach (IDictionary r in rows)
        {
            Check(Math.Abs(Convert.ToDouble(r["rms_db"]) + 9.0) <= 0.2, "a half-scale sine is -9 dBFS rms (" + r["rms_db"] + ")");
            Check(Math.Abs(Convert.ToDouble(r["peak_db"]) + 6.0) <= 0.2, "and -6 dBFS peak (" + r["peak_db"] + ")");
            Check(r.Contains("hz") && Math.Abs(Convert.ToDouble(r["hz"]) - 440) <= 3, "its pitch is 440 Hz (" + (r.Contains("hz") ? r["hz"] : "none") + ")");
        }
        Check(Convert.ToInt64(((IDictionary)rows[1])["at_ms"]) == 350, "windows are timed from the capture start");
        IDictionary low = (IDictionary)((IList)windows.Invoke(null, new object[] { Sine(1200, 0.05, 48000, 0.25), 48000, 250, 0L }))[0];
        Check(Math.Abs(Convert.ToDouble(low["hz"]) - 1200) <= 6, "a quiet 1200 Hz tone keeps its pitch (" + low["hz"] + ")");
        IDictionary quiet = (IDictionary)((IList)windows.Invoke(null, new object[] { new float[12000], 48000, 250, 0L }))[0];
        Check(Convert.ToDouble(quiet["rms_db"]) == -90 && !quiet.Contains("hz"), "silence is the -90 dB floor with no pitch");

        using (Bitmap b = (Bitmap)spectrogram.Invoke(null, new object[] { Sine(440, 0.5, 48000, 2.0), 48000 }))
        {
            Check(b.Height == 256 && b.Width > 50 && b.Width <= 801, "the spectrogram is 256 high and at most 800 wide (" + b.Width + "x" + b.Height + ")");
            // 440 Hz of 0..8 kHz sits about 14 rows above the bottom.
            int y440 = 255 - (int)Math.Round(440.0 / 8000 * 255);
            Check(b.GetPixel(b.Width / 2, y440).R > b.GetPixel(b.Width / 2, 40).R + 80, "the tone's band is brighter than empty frequencies");
        }
        byte[] bytes = (byte[])wav.Invoke(null, new object[] { Sine(440, 0.5, 48000, 1.0), 48000 });
        Check(bytes.Length == 44 + 24000 * 2 && bytes[0] == 'R' && bytes[8] == 'W' && BitConverter.ToInt32(bytes, 24) == 24000, "the WAV is 16-bit mono at 24 kHz with a correct header");

        if (Environment.GetEnvironmentVariable("AGCU_AUDIO_LIVE") == "1")
        {
            var clock = System.Diagnostics.Stopwatch.StartNew();
            object me = Activator.CreateInstance(listenerType, Any, null, new object[] { (uint)System.Diagnostics.Process.GetCurrentProcess().Id, clock }, null);
            object other = Activator.CreateInstance(listenerType, Any, null, new object[] { (uint)System.Diagnostics.Process.GetProcessesByName("explorer")[0].Id, clock }, null);
            listenerType.GetMethod("Start", Any).Invoke(me, new object[] { 1000 });
            listenerType.GetMethod("Start", Any).Invoke(other, new object[] { 1000 });
            // A quiet 660 Hz tone (about -30 dBFS) for 1.5 s.
            MemoryStream ms = new MemoryStream(); BinaryWriter w = new BinaryWriter(ms); int rate = 44100, n = (int)(rate * 1.5);
            w.Write(new[] { 'R', 'I', 'F', 'F' }); w.Write(36 + n * 2); w.Write(new[] { 'W', 'A', 'V', 'E', 'f', 'm', 't', ' ' }); w.Write(16); w.Write((short)1); w.Write((short)1); w.Write(rate); w.Write(rate * 2); w.Write((short)2); w.Write((short)16); w.Write(new[] { 'd', 'a', 't', 'a' }); w.Write(n * 2);
            for (int i = 0; i < n; i++) w.Write((short)(Math.Sin(2 * Math.PI * 660 * i / rate) * 1000)); ms.Position = 0;
            new System.Media.SoundPlayer(ms).PlaySync();
            Thread.Sleep(200);
            float[] heard = (float[])listenerType.GetMethod("Stop", Any).Invoke(me, null), elsewhere = (float[])listenerType.GetMethod("Stop", Any).Invoke(other, null);
            string error = (string)listenerType.GetField("Error", Any).GetValue(me);
            Check(error == null, "live capture started (" + (error ?? "ok") + ")");
            IList live = (IList)windows.Invoke(null, new object[] { heard, 48000, 250, 0L });
            int toned = 0; foreach (IDictionary r in live) if (r.Contains("hz") && Math.Abs(Convert.ToDouble(r["hz"]) - 660) <= 6) toned++;
            Check(toned >= 4, "this process's tone is heard at 660 Hz in " + toned + " windows");
            double peak = 0; foreach (float v in elsewhere) peak = Math.Max(peak, Math.Abs(v));
            Check(peak < 0.0005, "another process does not hear it (peak " + peak + ")");
        }
        else Console.WriteLine("skip live capture (set AGCU_AUDIO_LIVE=1)");
        Console.WriteLine(failures == 0 ? "ALL PASS" : failures + " FAILED");
        return failures == 0 ? 0 : 1;
    }
}
