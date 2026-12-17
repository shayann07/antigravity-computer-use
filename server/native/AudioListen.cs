// Hearing for game bursts (#203): the approved app's own audio, captured with
// WASAPI process loopback while a burst runs, and reduced to figures an agent
// can read (loudness, peak and dominant pitch per window), a spectrogram
// picture and a short WAV. Only the target process tree is captured; other
// apps, the system and the microphone are never heard. Needs Windows 10 2004
// (build 19041) or later; elsewhere the burst reports audio as unavailable.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

namespace Axon
{
    // Pure reductions of a mono signal, kept apart from capture so tests can
    // drive them with synthetic tones.
    internal static class AudioFigures
    {
        internal const double FloorDb = -90;

        internal static double Db(double linear) { return linear <= 0 ? FloorDb : Math.Max(FloorDb, Math.Round(20 * Math.Log10(linear), 1)); }

        // One row per window: at_ms (from the start of capture), rms_db and
        // peak_db (dBFS), and hz, the dominant pitch, when the window is
        // loud enough to have one.
        internal static List<Dictionary<string, object>> Windows(float[] mono, int rate, int windowMs, long offsetMs)
        {
            List<Dictionary<string, object>> rows = new List<Dictionary<string, object>>();
            int size = Math.Max(1, rate * windowMs / 1000);
            for (int start = 0; start < mono.Length; start += size)
            {
                int n = Math.Min(size, mono.Length - start);
                if (n < size / 4 && rows.Count > 0) break;
                double sum = 0, peak = 0;
                for (int i = 0; i < n; i++) { double v = mono[start + i]; sum += v * v; if (Math.Abs(v) > peak) peak = Math.Abs(v); }
                Dictionary<string, object> row = new Dictionary<string, object>();
                row["at_ms"] = offsetMs + (long)start * 1000 / rate;
                double rms = Math.Sqrt(sum / n);
                row["rms_db"] = Db(rms);
                row["peak_db"] = Db(peak);
                if (Db(rms) > -60) { double hz = Pitch(mono, start, n, rate); if (hz > 0) row["hz"] = hz; }
                rows.Add(row);
            }
            return rows;
        }

        // The strongest frequency in a window, from a Hann-windowed FFT of up
        // to 8192 samples, refined between bins. 0 when nothing stands out.
        internal static double Pitch(float[] x, int start, int n, int rate)
        {
            int size = 1; while (size * 2 <= Math.Min(n, 8192)) size *= 2;
            if (size < 256) return 0;
            double[] re = new double[size], im = new double[size];
            int from = start + (n - size) / 2;
            for (int i = 0; i < size; i++) re[i] = x[from + i] * (0.5 - 0.5 * Math.Cos(2 * Math.PI * i / (size - 1)));
            Fft(re, im);
            int best = 0; double bestMag = 0;
            int lo = Math.Max(1, (int)(20.0 * size / rate)), hi = size / 2 - 1;
            double[] mag = new double[size / 2];
            for (int k = 1; k < size / 2; k++) mag[k] = Math.Sqrt(re[k] * re[k] + im[k] * im[k]);
            for (int k = lo; k < hi; k++) if (mag[k] > bestMag) { bestMag = mag[k]; best = k; }
            if (best == 0) return 0;
            double a = mag[best - 1], b = mag[best], c = mag[best + 1];
            double shift = (a - 2 * b + c) == 0 ? 0 : 0.5 * (a - c) / (a - 2 * b + c);
            return Math.Round((best + shift) * rate / size, 1);
        }

        // In-place radix-2 FFT.
        internal static void Fft(double[] re, double[] im)
        {
            int n = re.Length;
            for (int i = 1, j = 0; i < n; i++)
            {
                int bit = n >> 1;
                for (; (j & bit) != 0; bit >>= 1) j ^= bit;
                j ^= bit;
                if (i < j) { double t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
            }
            for (int len = 2; len <= n; len <<= 1)
            {
                double ang = -2 * Math.PI / len, wr = Math.Cos(ang), wi = Math.Sin(ang);
                for (int i = 0; i < n; i += len)
                {
                    double cr = 1, ci = 0;
                    for (int k = 0; k < len / 2; k++)
                    {
                        int p = i + k, q = i + k + len / 2;
                        double tr = re[q] * cr - im[q] * ci, ti = re[q] * ci + im[q] * cr;
                        re[q] = re[p] - tr; im[q] = im[p] - ti; re[p] += tr; im[p] += ti;
                        double ncr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = ncr;
                    }
                }
            }
        }

        // Time across, 0 to 8 kHz up, loudness as brightness (-90 to 0 dBFS).
        internal static Bitmap Spectrogram(float[] mono, int rate)
        {
            const int size = 1024, height = 256;
            int hop = Math.Max(size / 4, (mono.Length - size) / 800 + 1);
            int columns = Math.Max(1, (mono.Length - size) / hop + 1);
            Bitmap b = new Bitmap(columns, height, PixelFormat.Format24bppRgb);
            double[] re = new double[size], im = new double[size];
            int topBin = Math.Min(size / 2 - 1, 8000 * size / rate);
            for (int c = 0; c < columns; c++)
            {
                int from = c * hop;
                for (int i = 0; i < size; i++) { re[i] = from + i < mono.Length ? mono[from + i] * (0.5 - 0.5 * Math.Cos(2 * Math.PI * i / (size - 1))) : 0; im[i] = 0; }
                Fft(re, im);
                for (int y = 0; y < height; y++)
                {
                    int k = 1 + (height - 1 - y) * (topBin - 1) / (height - 1);
                    double mag = Math.Sqrt(re[k] * re[k] + im[k] * im[k]) / (size / 4.0);
                    double db = Db(mag);
                    int v = (int)Math.Max(0, Math.Min(255, (db - FloorDb) * 255 / -FloorDb));
                    b.SetPixel(c, y, Color.FromArgb(v, Math.Min(255, v * 3 / 4 + 20), Math.Max(0, 255 - v * 2)));
                }
            }
            return b;
        }

        // 16-bit mono WAV at half the capture rate: small, and enough to listen to.
        internal static byte[] Wav(float[] mono, int rate)
        {
            int outRate = rate / 2, n = mono.Length / 2;
            using (MemoryStream ms = new MemoryStream())
            using (BinaryWriter w = new BinaryWriter(ms))
            {
                w.Write(new[] { 'R', 'I', 'F', 'F' }); w.Write(36 + n * 2); w.Write(new[] { 'W', 'A', 'V', 'E', 'f', 'm', 't', ' ' });
                w.Write(16); w.Write((short)1); w.Write((short)1); w.Write(outRate); w.Write(outRate * 2); w.Write((short)2); w.Write((short)16);
                w.Write(new[] { 'd', 'a', 't', 'a' }); w.Write(n * 2);
                for (int i = 0; i < n; i++) { double v = (mono[2 * i] + mono[2 * i + 1]) / 2; w.Write((short)Math.Max(-32768, Math.Min(32767, Math.Round(v * 32767)))); }
                w.Flush();
                return ms.ToArray();
            }
        }
    }

    // Captures one process tree's audio on a background thread.
    internal sealed class AudioListener
    {
        internal const int Rate = 48000;
        const int MaxSeconds = 70;
        readonly uint pid;
        readonly System.Diagnostics.Stopwatch clock;
        readonly List<float> samples = new List<float>();
        readonly ManualResetEvent ready = new ManualResetEvent(false);
        volatile bool stopping;
        Thread thread;
        internal string Error;
        internal long StartedMs = -1;

        internal AudioListener(uint pid, System.Diagnostics.Stopwatch clock) { this.pid = pid; this.clock = clock; }

        // Starts capture and waits up to waitMs for it to be running, so the
        // burst's first sounds are heard. Capture failures are kept in Error.
        internal void Start(int waitMs)
        {
            thread = new Thread(Run);
            thread.IsBackground = true;
            thread.SetApartmentState(ApartmentState.MTA);
            thread.Start();
            ready.WaitOne(waitMs);
        }

        internal float[] Stop()
        {
            stopping = true;
            if (thread != null) thread.Join(2000);
            lock (samples) return samples.ToArray();
        }

        void Run()
        {
            IAudioClient client = null;
            try
            {
                client = Activate(pid);
                IntPtr format = Marshal.AllocHGlobal(18);
                try
                {
                    // 32-bit float stereo at 48 kHz; loopback converts to it.
                    Marshal.WriteInt16(format, 0, 3); Marshal.WriteInt16(format, 2, 2); Marshal.WriteInt32(format, 4, Rate);
                    Marshal.WriteInt32(format, 8, Rate * 8); Marshal.WriteInt16(format, 12, 8); Marshal.WriteInt16(format, 14, 32); Marshal.WriteInt16(format, 16, 0);
                    int hr = client.Initialize(0, LoopbackFlag | AutoConvertFlag, 2000000, 0, format, IntPtr.Zero);
                    if (hr != 0) throw new InvalidOperationException("audio initialise failed (0x" + hr.ToString("x8") + ")");
                }
                finally { Marshal.FreeHGlobal(format); }
                Guid captureId = typeof(IAudioCaptureClient).GUID;
                object captureObject;
                int shr = client.GetService(ref captureId, out captureObject);
                if (shr != 0) throw new InvalidOperationException("audio capture service failed (0x" + shr.ToString("x8") + ")");
                IAudioCaptureClient capture = (IAudioCaptureClient)captureObject;
                client.Start();
                StartedMs = clock.ElapsedMilliseconds;
                ready.Set();
                int limit = Rate * MaxSeconds;
                while (!stopping)
                {
                    uint packet;
                    capture.GetNextPacketSize(out packet);
                    while (packet > 0)
                    {
                        IntPtr data; uint frames, flags; ulong position, qpc;
                        capture.GetBuffer(out data, out frames, out flags, out position, out qpc);
                        float[] buffer = new float[frames * 2];
                        if ((flags & 2) == 0) Marshal.Copy(data, buffer, 0, buffer.Length); // 2 = silent
                        capture.ReleaseBuffer(frames);
                        lock (samples)
                            for (int i = 0; i + 1 < buffer.Length && samples.Count < limit; i += 2) samples.Add((buffer[i] + buffer[i + 1]) / 2);
                        capture.GetNextPacketSize(out packet);
                    }
                    Thread.Sleep(5);
                }
                client.Stop();
            }
            catch (Exception e) { Error = e.Message; }
            finally
            {
                ready.Set();
                if (client != null) { try { Marshal.ReleaseComObject(client); } catch { } }
            }
        }

        const int LoopbackFlag = 0x00020000, AutoConvertFlag = unchecked((int)0x80000000);

        static IAudioClient Activate(uint pid)
        {
            // AUDIOCLIENT_ACTIVATION_PARAMS: process loopback, target, include tree.
            IntPtr parameters = Marshal.AllocHGlobal(12), variant = Marshal.AllocHGlobal(24);
            try
            {
                Marshal.WriteInt32(parameters, 0, 1); Marshal.WriteInt32(parameters, 4, (int)pid); Marshal.WriteInt32(parameters, 8, 0);
                for (int i = 0; i < 24; i++) Marshal.WriteByte(variant, i, 0);
                Marshal.WriteInt16(variant, 0, 65); // VT_BLOB
                Marshal.WriteInt32(variant, 8, 12);
                Marshal.WriteIntPtr(variant, IntPtr.Size == 8 ? 16 : 12, parameters);
                Guid clientId = typeof(IAudioClient).GUID;
                Completion done = new Completion();
                IActivateAudioInterfaceAsyncOperation operation;
                ActivateAudioInterfaceAsync("VAD\\Process_Loopback", ref clientId, variant, done, out operation);
                if (!done.Finished.WaitOne(3000)) throw new TimeoutException("audio activation timed out");
                if (done.Result != 0 || done.Client == null) throw new InvalidOperationException("audio activation failed (0x" + done.Result.ToString("x8") + ")");
                return (IAudioClient)done.Client;
            }
            catch (EntryPointNotFoundException) { throw new InvalidOperationException("process audio capture needs Windows 10 version 2004 or later"); }
            finally { Marshal.FreeHGlobal(parameters); Marshal.FreeHGlobal(variant); }
        }

        [DllImport("Mmdevapi.dll", ExactSpelling = true, PreserveSig = false)]
        static extern void ActivateAudioInterfaceAsync([MarshalAs(UnmanagedType.LPWStr)] string path, ref Guid iid, IntPtr parameters, IActivateAudioInterfaceCompletionHandler handler, out IActivateAudioInterfaceAsyncOperation operation);

        [ClassInterface(ClassInterfaceType.None)]
        sealed class Completion : IActivateAudioInterfaceCompletionHandler, IAgileObject
        {
            internal readonly ManualResetEvent Finished = new ManualResetEvent(false);
            internal object Client; internal int Result = -1;
            public void ActivateCompleted(IActivateAudioInterfaceAsyncOperation operation)
            {
                try { operation.GetActivateResult(out Result, out Client); }
                catch (Exception e) { Result = Marshal.GetHRForException(e); }
                finally { Finished.Set(); }
            }
        }

        [ComImport, Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        internal interface IActivateAudioInterfaceCompletionHandler { void ActivateCompleted(IActivateAudioInterfaceAsyncOperation operation); }
        [ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        internal interface IActivateAudioInterfaceAsyncOperation { void GetActivateResult(out int result, [MarshalAs(UnmanagedType.IUnknown)] out object client); }
        [ComImport, Guid("94ea2b94-e9cc-49e0-c0ff-ee64ca8f5b90"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        internal interface IAgileObject { }
        [ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        internal interface IAudioClient
        {
            [PreserveSig] int Initialize(int shareMode, int flags, long duration, long period, IntPtr format, IntPtr session);
            [PreserveSig] int GetBufferSize(out uint frames);
            [PreserveSig] int GetStreamLatency(out long latency);
            [PreserveSig] int GetCurrentPadding(out uint padding);
            [PreserveSig] int IsFormatSupported(int shareMode, IntPtr format, out IntPtr closest);
            [PreserveSig] int GetMixFormat(out IntPtr format);
            [PreserveSig] int GetDevicePeriod(out long period, out long minimum);
            [PreserveSig] int Start();
            [PreserveSig] int Stop();
            [PreserveSig] int Reset();
            [PreserveSig] int SetEventHandle(IntPtr handle);
            [PreserveSig] int GetService(ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object service);
        }
        [ComImport, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        internal interface IAudioCaptureClient
        {
            void GetBuffer(out IntPtr data, out uint frames, out uint flags, out ulong position, out ulong qpc);
            void ReleaseBuffer(uint frames);
            void GetNextPacketSize(out uint frames);
        }
    }
}
