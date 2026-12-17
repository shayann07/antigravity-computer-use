// Video for game bursts (#203): the approved window filmed to an H.264 MP4
// while a burst runs, with Windows' own Media Foundation encoder (no extra
// install). Frames come from Windows Graphics Capture, which reads only that
// window's own pixels; without it, from the same screen capture as burst frames,
// so a covered window is never filmed through other apps. Each frame keeps the moment it
// was taken, so a slow capture shows as a held frame, never as sped-up time.
// Windows editions without the H.264 encoder (N editions without the Media
// Feature Pack) report the video as unavailable.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

namespace Axon
{
    internal sealed class BurstVideo
    {
        internal const int MaxFps = 30, MaxWidth = 1280;
        const int MaxSeconds = 70, Bitrate = 4000000;
        readonly IntPtr window;
        readonly string path;
        readonly int fps, maxWidth;
        readonly System.Diagnostics.Stopwatch clock;
        readonly ManualResetEvent ready = new ManualResetEvent(false);
        volatile bool stopping;
        Thread thread;
        WindowFrames gpu;
        internal string Error;
        internal int Frames, Width, Height;
        internal long FirstMs = -1, LastMs = -1;
        internal bool FromWindow { get { return gpu != null; } }

        internal BurstVideo(IntPtr window, string path, int fps, int maxWidth, System.Diagnostics.Stopwatch clock)
        {
            this.window = window; this.path = path; this.clock = clock;
            this.fps = Math.Max(1, Math.Min(MaxFps, fps));
            this.maxWidth = Math.Max(160, Math.Min(MaxWidth, maxWidth));
        }

        // Starts filming and waits up to waitMs for the first frame, so the
        // burst's opening moment is on the video. Failures are kept in Error.
        internal void Start(int waitMs)
        {
            thread = new Thread(Run);
            thread.IsBackground = true;
            thread.SetApartmentState(ApartmentState.MTA);
            thread.Start();
            ready.WaitOne(waitMs);
        }

        // Stops filming and closes the file. Returns false when no playable
        // file was written; the partial file is then removed.
        internal bool Stop()
        {
            stopping = true;
            if (thread != null && !thread.Join(10000) && Error == null) Error = "the video did not finish in time";
            bool ok = Error == null && Frames > 0 && File.Exists(path);
            if (!ok) { try { if (File.Exists(path)) File.Delete(path); } catch { } }
            return ok;
        }

        // Even sizes, as the encoder needs, no wider than the cap.
        internal static Size FitSize(int w, int h, int maxWidth)
        {
            if (w <= 0 || h <= 0) return Size.Empty;
            double scale = Math.Min(1.0, (double)maxWidth / w);
            int ow = Math.Max(2, (int)Math.Round(w * scale) & ~1), oh = Math.Max(2, (int)Math.Round(h * scale) & ~1);
            return new Size(ow, oh);
        }

        void Run()
        {
            IMFSinkWriter writer = null;
            bool started = false;
            try
            {
                MFStartup(0x20070, 0); started = true;
                // Windows Graphics Capture reads the window from the GPU, far
                // cheaper than copying the screen; the screen copy remains when
                // it is unavailable.
                gpu = WindowFrames.Open(window, 1000);
                Bitmap first = gpu != null ? null : FrameSheet.CaptureFull(window);
                if (gpu == null && first == null) { Error = "the window could not be captured"; return; }
                Size size = gpu != null ? FitSize(gpu.Width, gpu.Height, maxWidth) : FitSize(first.Width, first.Height, maxWidth);
                Width = size.Width; Height = size.Height;
                int stream;
                // Opening the encoder can take a second or two when other
                // capture starts at the same time; the sizing picture is stale
                // by then, so filming starts with a fresh one.
                if (first != null) first.Dispose();
                writer = Open(path, Width, Height, fps, out stream);
                using (Bitmap canvas = new Bitmap(Width, Height, PixelFormat.Format32bppRgb))
                {
                    long due = clock.ElapsedMilliseconds;
                    while (true)
                    {
                        long at = clock.ElapsedMilliseconds;
                        if (Draw(canvas))
                        {
                            if (FirstMs < 0) FirstMs = at;
                            Write(writer, stream, canvas, (at - FirstMs) * 10000L, 10000000L / fps);
                            LastMs = at; Frames++;
                            if (Frames == 1) ready.Set();
                        }
                        if (stopping || at - FirstMs >= MaxSeconds * 1000L) break;
                        due += 1000 / fps;
                        long now = clock.ElapsedMilliseconds;
                        if (due < now) due = now;
                        while (!stopping && clock.ElapsedMilliseconds < due) Thread.Sleep(2);
                        if (stopping) break;
                    }
                }
                writer.DoFinalize();
            }
            catch (Exception e) { Error = Unavailable(e); }
            finally
            {
                if (writer != null) Marshal.ReleaseComObject(writer);
                if (gpu != null) gpu.Dispose();
                if (started) { try { MFShutdown(); } catch { } }
                ready.Set();
            }
        }

        // The window's current picture scaled into the canvas, from the GPU
        // capture when open, else from the screen. False when none was taken.
        bool Draw(Bitmap canvas)
        {
            using (Graphics g = Graphics.FromImage(canvas))
            {
                g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.Bilinear;
                Rectangle dest = new Rectangle(0, 0, Width, Height);
                if (gpu != null) return gpu.DrawLatest(g, dest);
                using (Bitmap frame = FrameSheet.CaptureFull(window))
                {
                    if (frame == null) return false;
                    g.DrawImage(frame, dest);
                    return true;
                }
            }
        }

        static string Unavailable(Exception e)
        {
            COMException com = e as COMException;
            // MF_E_TOPO_CODEC_NOT_FOUND / MF_E_INVALIDMEDIATYPE: no H.264 encoder.
            if (com != null && (com.ErrorCode == unchecked((int)0xC00D5212) || com.ErrorCode == unchecked((int)0xC00D36B4)))
                return "this Windows has no H.264 encoder (an N edition needs the Media Feature Pack)";
            if (e is DllNotFoundException) return "Media Foundation is not installed on this Windows";
            return "the video could not be written: " + e.Message;
        }

        static IMFSinkWriter Open(string file, int w, int h, int fps, out int stream)
        {
            IMFSinkWriter writer;
            MFCreateSinkWriterFromURL(file, IntPtr.Zero, null, out writer);
            IMFMediaType output, input;
            MFCreateMediaType(out output);
            try
            {
                Describe(output, H264, w, h, fps);
                output.SetUINT32(ref BITRATE, Bitrate);
                writer.AddStream(output, out stream);
            }
            finally { Marshal.ReleaseComObject(output); }
            MFCreateMediaType(out input);
            try
            {
                Describe(input, RGB32, w, h, fps);
                // A positive stride means top-down rows, as GDI+ holds them.
                input.SetUINT32(ref STRIDE, w * 4);
                writer.SetInputMediaType(stream, input, null);
            }
            finally { Marshal.ReleaseComObject(input); }
            writer.BeginWriting();
            return writer;
        }

        static void Describe(IMFMediaType t, Guid subtype, int w, int h, int fps)
        {
            Guid video = VIDEO;
            t.SetGUID(ref MAJOR, ref video);
            t.SetGUID(ref SUB, ref subtype);
            t.SetUINT32(ref INTERLACE, 2);
            t.SetUINT64(ref SIZE, ((long)w << 32) | (uint)h);
            t.SetUINT64(ref RATE, ((long)fps << 32) | 1);
            t.SetUINT64(ref PAR, (1L << 32) | 1);
        }

        static void Write(IMFSinkWriter writer, int stream, Bitmap canvas, long time, long duration)
        {
            int w = canvas.Width, h = canvas.Height, length = w * h * 4;
            IMFMediaBuffer buffer = null; IMFSample sample = null;
            BitmapData d = canvas.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
            try
            {
                MFCreateMemoryBuffer(length, out buffer);
                IntPtr p; int max, cur;
                buffer.Lock(out p, out max, out cur);
                try
                {
                    byte[] row = new byte[w * 4];
                    for (int y = 0; y < h; y++)
                    {
                        Marshal.Copy(new IntPtr(d.Scan0.ToInt64() + (long)y * d.Stride), row, 0, row.Length);
                        Marshal.Copy(row, 0, new IntPtr(p.ToInt64() + (long)y * w * 4), row.Length);
                    }
                }
                finally { buffer.Unlock(); }
                buffer.SetCurrentLength(length);
                MFCreateSample(out sample);
                sample.AddBuffer(buffer);
                sample.SetSampleTime(time);
                sample.SetSampleDuration(duration);
                writer.WriteSample(stream, sample);
            }
            finally
            {
                canvas.UnlockBits(d);
                if (sample != null) Marshal.ReleaseComObject(sample);
                if (buffer != null) Marshal.ReleaseComObject(buffer);
            }
        }

        static Guid MAJOR = new Guid("48eba18e-f8c9-4687-bf11-0a74c9f96a8f"), SUB = new Guid("f7e34c9a-42e8-4714-b74b-cb29d72c35e5");
        static readonly Guid VIDEO = new Guid("73646976-0000-0010-8000-00AA00389B71"), H264 = new Guid("34363248-0000-0010-8000-00AA00389B71"), RGB32 = new Guid("00000016-0000-0010-8000-00AA00389B71");
        static Guid BITRATE = new Guid("20332624-fb0d-4d9e-bd0d-cbf6786c102e"), INTERLACE = new Guid("e2724bb8-e676-4806-b4b2-a8d6efb44ccd"), SIZE = new Guid("1652c33d-d6b2-4012-b834-72030849a37d");
        static Guid RATE = new Guid("c459a2e8-3d2c-4e44-b132-fee5156c7bb0"), PAR = new Guid("c6376a1e-8d0a-4027-be45-6d9a0ad39bb6"), STRIDE = new Guid("644b4e48-1e02-4516-b0eb-c01ca9d49ac6");

        [DllImport("mfplat.dll", PreserveSig = false)] static extern void MFStartup(int version, int flags);
        [DllImport("mfplat.dll", PreserveSig = false)] static extern void MFShutdown();
        [DllImport("mfplat.dll", PreserveSig = false)] static extern void MFCreateMediaType(out IMFMediaType t);
        [DllImport("mfplat.dll", PreserveSig = false)] static extern void MFCreateSample(out IMFSample s);
        [DllImport("mfplat.dll", PreserveSig = false)] static extern void MFCreateMemoryBuffer(int length, out IMFMediaBuffer b);
        [DllImport("mfreadwrite.dll", PreserveSig = false)] static extern void MFCreateSinkWriterFromURL([MarshalAs(UnmanagedType.LPWStr)] string url, IntPtr byteStream, IMFAttributes attributes, out IMFSinkWriter writer);

        // Only the slots used are named; the rest keep the vtable order.
        [ComImport, Guid("2cd2d921-c447-44a7-a13c-4adabfc247e3"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IMFAttributes
        {
            void P0(); void P1(); void P2(); void P3(); void P4(); void P5(); void P6(); void P7(); void P8(); void P9();
            void P10(); void P11(); void P12(); void P13(); void P14(); void P15(); void P16(); void P17();
            void SetUINT32(ref Guid key, int value); void SetUINT64(ref Guid key, long value); void P20(); void SetGUID(ref Guid key, ref Guid value);
            void P22(); void P23(); void P24(); void P25(); void P26(); void P27(); void P28(); void P29();
        }

        [ComImport, Guid("44ae0fa8-ea31-4109-8d2e-4cae4997c555"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IMFMediaType
        {
            void P0(); void P1(); void P2(); void P3(); void P4(); void P5(); void P6(); void P7(); void P8(); void P9();
            void P10(); void P11(); void P12(); void P13(); void P14(); void P15(); void P16(); void P17();
            void SetUINT32(ref Guid key, int value); void SetUINT64(ref Guid key, long value); void P20(); void SetGUID(ref Guid key, ref Guid value);
            void P22(); void P23(); void P24(); void P25(); void P26(); void P27(); void P28(); void P29();
        }

        [ComImport, Guid("c40a00f2-b93a-4d80-ae8c-5a1c634f58e4"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IMFSample
        {
            void P0(); void P1(); void P2(); void P3(); void P4(); void P5(); void P6(); void P7(); void P8(); void P9();
            void P10(); void P11(); void P12(); void P13(); void P14(); void P15(); void P16(); void P17(); void P18(); void P19();
            void P20(); void P21(); void P22(); void P23(); void P24(); void P25(); void P26(); void P27(); void P28(); void P29();
            void GetSampleFlags(out int flags); void SetSampleFlags(int flags); void GetSampleTime(out long time); void SetSampleTime(long time);
            void GetSampleDuration(out long duration); void SetSampleDuration(long duration); void GetBufferCount(out int count);
            void GetBufferByIndex(int index, out IMFMediaBuffer buffer); void ConvertToContiguousBuffer(out IMFMediaBuffer buffer); void AddBuffer(IMFMediaBuffer buffer);
        }

        [ComImport, Guid("045FA593-8799-42b8-BC8D-8968C6453507"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IMFMediaBuffer
        {
            void Lock(out IntPtr p, out int max, out int current); void Unlock(); void GetCurrentLength(out int length); void SetCurrentLength(int length); void GetMaxLength(out int length);
        }

        [ComImport, Guid("3137f1cd-fe5e-4805-a5d8-fb477448cb3d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IMFSinkWriter
        {
            void AddStream(IMFMediaType type, out int index); void SetInputMediaType(int index, IMFMediaType type, IMFAttributes encoding); void BeginWriting();
            void WriteSample(int index, IMFSample sample); void SendStreamTick(int index, long time); void PlaceMarker(int index, IntPtr context);
            void NotifyEndOfSegment(int index); void Flush(int index); void DoFinalize();
        }
    }
}
