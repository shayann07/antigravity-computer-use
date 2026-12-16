// Small window pictures for judging motion: frames captured while a key burst
// runs, a labelled contact sheet that tiles several frames into one image, a
// crop for zooming, and a coarse luminance grid for change detection.
// Everything here is view-only. None of these pictures is ever used to map an
// input point; pixel targets always come from a full-window observation.
//
// Language level is C# 5 (the in-box csc.exe): no interpolation, no ?. and no
// expression-bodied members.

using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Threading;

namespace Axon
{
    internal sealed class SheetFrame
    {
        internal Bitmap Image;
        internal long AtMs;
        internal string Label;
        // View-only figures of the whole captured frame, before any crop:
        // mean luminance 0..1, and the share of sample points whose luminance
        // moved by more than 10 % since the previous frame (-1 for the first).
        internal double Brightness = -1, Changed = -1;
        // Text read in each requested region, in order (null entries when OCR
        // was unavailable); null when nothing was asked.
        internal string[] Read;
        // The read regions cut at capture time; read after the burst so the
        // OCR never delays a later frame.
        internal Bitmap[] ReadParts;
    }

    // What a filmed burst captures: when, which part, and an optional inset.
    // Parsed apart from the capture so the limits are unit-tested.
    internal sealed class FrameRequest
    {
        internal const int MaxFrames = 16;

        internal static long[] ParseAt(string spec, long totalMs)
        {
            if (string.IsNullOrEmpty(spec)) return null;
            string[] parts = spec.Replace(" ", "").Split(',');
            if (parts.Length < 1 || parts.Length > MaxFrames) throw Bad("at takes 1 to " + MaxFrames + " moments in milliseconds, for example \"500,2000,3500\".");
            long[] at = new long[parts.Length]; long last = -1;
            for (int i = 0; i < parts.Length; i++)
            {
                long v;
                if (!long.TryParse(parts[i], NumberStyles.None, CultureInfo.InvariantCulture, out v)) throw Bad("at takes whole milliseconds separated by commas.");
                if (v <= last) throw Bad("at moments must rise.");
                if (v > totalMs) throw Bad("at moment " + v + " ms is after the burst ends at " + totalMs + " ms.");
                at[i] = v; last = v;
            }
            return at;
        }

        // x, y, width, height as fractions of the window (0..1), or null.
        internal static double[] ParseFractions(object value, string name)
        {
            System.Collections.IList list = value as System.Collections.IList;
            if (value == null) return null;
            if (list == null || list.Count != 4) throw Bad(name + " is x,y,width,height.");
            double[] f = new double[4];
            for (int i = 0; i < 4; i++)
                if (!double.TryParse(Convert.ToString(list[i], CultureInfo.InvariantCulture), NumberStyles.Float, CultureInfo.InvariantCulture, out f[i]) || double.IsNaN(f[i])) throw Bad(name + " is x,y,width,height.");
            if (f[0] < 0 || f[1] < 0 || f[2] <= 0 || f[3] <= 0 || f[0] + f[2] > 1.0001 || f[1] + f[3] > 1.0001) throw Bad(name + " reaches outside the window.");
            return f;
        }

        // Up to four regions, each x,y,width,height as fractions of the window.
        internal static List<double[]> ParseRegions(object value, string name)
        {
            if (value == null) return null;
            System.Collections.IList list = value as System.Collections.IList;
            if (list == null || list.Count < 1 || list.Count > 4) throw Bad(name + " takes 1 to 4 regions.");
            List<double[]> regions = new List<double[]>();
            foreach (object item in list)
            {
                double[] f = ParseFractions(item, name);
                if (f == null) throw Bad(name + " is x,y,width,height.");
                regions.Add(f);
            }
            return regions;
        }

        static AxonError Bad(string message) { return new AxonError("bad_arguments", message + " No input was sent.", "Fix the frame options and send the burst again; nothing was pressed."); }
    }

    internal static class FrameSheet
    {
        internal const int MaxFrames = FrameRequest.MaxFrames;

        // The window's visible frame, scaled to maxWidth. A covered window is
        // asked to render itself; when that yields nothing, null is returned and
        // covering-window pixels are never substituted.
        internal static Bitmap Capture(IntPtr h, int maxWidth)
        {
            using (Bitmap full = CaptureFull(h))
                return full == null ? null : Scale(full, maxWidth);
        }

        // The same picture at the window's own size, for callers that scale
        // it themselves (a video frame scales once, straight into its canvas).
        internal static Bitmap CaptureFull(IntPtr h)
        {
            Native.RECT wr;
            if (h == IntPtr.Zero || !Native.GetWindowRect(h, out wr)) return null;
            Native.RECT vr = Native.VisibleFrame(h, wr);
            int w = vr.Right - vr.Left, ht = vr.Bottom - vr.Top;
            if (w <= 0 || ht <= 0) return null;
            Bitmap full = new Bitmap(w, ht, PixelFormat.Format24bppRgb);
            try
            {
                bool ok = false;
                if (Native.IsUnobscured(h, vr))
                {
                    using (Graphics g = Graphics.FromImage(full))
                        g.CopyFromScreen(vr.Left, vr.Top, 0, 0, new Size(w, ht));
                    ok = Native.IsUnobscured(h, vr);
                }
                if (!ok)
                {
                    using (Graphics g = Graphics.FromImage(full))
                    {
                        g.Clear(Color.Black);
                        IntPtr hdc = g.GetHdc();
                        Native.SetViewportOrgEx(hdc, wr.Left - vr.Left, wr.Top - vr.Top, IntPtr.Zero);
                        try { ok = Native.PrintWindow(h, hdc, 0x00000002); }
                        finally { g.ReleaseHdc(hdc); }
                    }
                }
                if (!ok) { full.Dispose(); return null; }
                return full;
            }
            catch { full.Dispose(); throw; }
        }

        internal static Bitmap Scale(Bitmap src, int maxWidth)
        {
            double scale = Math.Min(1.0, maxWidth / (double)src.Width);
            int nw = Math.Max(1, (int)(src.Width * scale)), nh = Math.Max(1, (int)(src.Height * scale));
            Bitmap small = new Bitmap(nw, nh, PixelFormat.Format24bppRgb);
            using (Graphics g = Graphics.FromImage(small))
            {
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.DrawImage(src, 0, 0, nw, nh);
            }
            return small;
        }

        // A crop in fractions of the source (x, y, width, height, each 0..1).
        internal static Rectangle CropRect(int width, int height, double fx, double fy, double fw, double fh)
        {
            if (!(fx >= 0 && fy >= 0 && fw > 0 && fh > 0 && fx + fw <= 1.0001 && fy + fh <= 1.0001))
                throw new AxonError("bad_arguments", "zoom must lie inside the image: x, y, width and height in its pixels. No picture was taken.", null);
            int x = (int)Math.Floor(fx * width), y = (int)Math.Floor(fy * height);
            int w = Math.Max(1, Math.Min(width - x, (int)Math.Ceiling(fw * width)));
            int h = Math.Max(1, Math.Min(height - y, (int)Math.Ceiling(fh * height)));
            return new Rectangle(x, y, w, h);
        }

        internal static byte[] Jpeg(Bitmap b, int quality)
        {
            ImageCodecInfo enc = null;
            foreach (ImageCodecInfo c in ImageCodecInfo.GetImageEncoders())
                if (c.MimeType == "image/jpeg") { enc = c; break; }
            using (MemoryStream ms = new MemoryStream())
            {
                if (enc != null)
                {
                    EncoderParameters ep = new EncoderParameters(1);
                    ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)Math.Max(20, Math.Min(95, quality)));
                    b.Save(ms, enc, ep);
                }
                else b.Save(ms, ImageFormat.Jpeg);
                return ms.ToArray();
            }
        }

        // Tiles frames left to right, top to bottom, each with its label in the
        // top-left corner, so one viewed image shows the whole motion.
        internal static Dictionary<string, object> Compose(List<SheetFrame> frames, int quality)
        {
            List<SheetFrame> usable = new List<SheetFrame>();
            foreach (SheetFrame f in frames) if (f != null && f.Image != null) usable.Add(f);
            if (usable.Count == 0) throw new AxonError("window_capture_unavailable", "No frame could be captured for the contact sheet.", "Bring the window forward and observe again.");
            int cw = usable[0].Image.Width, ch = usable[0].Image.Height;
            int cols = usable.Count <= 3 ? usable.Count : usable.Count == 4 ? 2 : usable.Count <= 9 ? 3 : 4;
            int rows = (usable.Count + cols - 1) / cols;
            const int gap = 4;
            int sw = cols * cw + (cols - 1) * gap, sh = rows * ch + (rows - 1) * gap;
            using (Bitmap sheet = new Bitmap(sw, sh, PixelFormat.Format24bppRgb))
            {
                using (Graphics g = Graphics.FromImage(sheet))
                using (Font font = new Font("Segoe UI", Math.Max(9f, cw / 32f), FontStyle.Bold, GraphicsUnit.Pixel))
                using (SolidBrush back = new SolidBrush(Color.FromArgb(200, 0, 0, 0)))
                {
                    g.Clear(Color.FromArgb(40, 40, 40));
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
                    for (int i = 0; i < usable.Count; i++)
                    {
                        int x = (i % cols) * (cw + gap), y = (i / cols) * (ch + gap);
                        g.DrawImage(usable[i].Image, x, y, cw, ch);
                        string label = usable[i].Label ?? ((i + 1).ToString(CultureInfo.InvariantCulture));
                        SizeF size = g.MeasureString(label, font);
                        g.FillRectangle(back, x, y, size.Width + 8, size.Height + 4);
                        g.DrawString(label, font, Brushes.White, x + 4, y + 2);
                    }
                }
                byte[] bytes = Jpeg(sheet, quality);
                Dictionary<string, object> res = new Dictionary<string, object>();
                res["data"] = Convert.ToBase64String(bytes);
                res["mime"] = "image/jpeg";
                res["width"] = sw;
                res["height"] = sh;
                res["cells"] = usable.Count;
                res["columns"] = cols;
                res["view_only"] = true;
                return res;
            }
        }

        // Mean luminance (0..1) of sample points on a coarse lattice, and the
        // share of those points that moved by more than 10 % against prev.
        internal static double[] Figures(Bitmap b, byte[] prev, out byte[] samples)
        {
            const int gw = 48, gh = 27;
            samples = Luma(b, gw, gh);
            long sum = 0; int moved = 0;
            for (int i = 0; i < samples.Length; i++)
            {
                sum += samples[i];
                if (prev != null && prev.Length == samples.Length && Math.Abs(samples[i] - prev[i]) > 25) moved++;
            }
            return new double[] { Math.Round(sum / (255.0 * samples.Length), 3), prev == null ? -1 : Math.Round(moved / (double)samples.Length, 3) };
        }

        // The cropped part of a frame, scaled to width, with an optional small
        // inset of another part (a HUD) in its bottom-right corner.
        internal static Bitmap Cut(Bitmap src, double[] crop, double[] hud, int width)
        {
            Bitmap main = src;
            bool owned = false;
            if (crop != null)
            {
                Rectangle r = CropRect(src.Width, src.Height, crop[0], crop[1], crop[2], crop[3]);
                main = src.Clone(r, PixelFormat.Format24bppRgb); owned = true;
            }
            Bitmap scaled = Scale(main, width);
            if (scaled.Width < width && main.Width < width)
            {
                // Scale never enlarges; a small crop is enlarged to the cell width.
                Bitmap up = new Bitmap(width, Math.Max(1, (int)(main.Height * (width / (double)main.Width))), PixelFormat.Format24bppRgb);
                using (Graphics g = Graphics.FromImage(up)) { g.InterpolationMode = InterpolationMode.HighQualityBicubic; g.DrawImage(main, 0, 0, up.Width, up.Height); }
                scaled.Dispose(); scaled = up;
            }
            if (owned) main.Dispose();
            if (hud != null)
            {
                Rectangle hr = CropRect(src.Width, src.Height, hud[0], hud[1], hud[2], hud[3]);
                using (Bitmap part = src.Clone(hr, PixelFormat.Format24bppRgb))
                using (Graphics g = Graphics.FromImage(scaled))
                {
                    int iw = Math.Max(16, scaled.Width / 3), ih = Math.Max(8, (int)(part.Height * (iw / (double)part.Width)));
                    if (ih > scaled.Height / 2) { ih = scaled.Height / 2; iw = Math.Max(16, (int)(part.Width * (ih / (double)part.Height))); }
                    int x = scaled.Width - iw - 4, y = scaled.Height - ih - 4;
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.FillRectangle(Brushes.White, x - 2, y - 2, iw + 4, ih + 4);
                    g.DrawImage(part, x, y, iw, ih);
                }
            }
            return scaled;
        }

        // Mean luminance of a grid of cells over the picture, one byte each.
        internal static byte[] Luma(Bitmap b, int gw, int gh)
        {
            byte[] grid = new byte[gw * gh];
            BitmapData d = b.LockBits(new Rectangle(0, 0, b.Width, b.Height), ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
            try
            {
                byte[] row = new byte[d.Stride];
                long[] sum = new long[gw * gh]; int[] count = new int[gw * gh];
                // About 4 x 4 samples per cell: a full-size capture under a game
                // took 320 ms to average every pixel and cost burst frames.
                int ys = Math.Max(1, b.Height / (gh * 4)), xs = Math.Max(1, b.Width / (gw * 4));
                for (int y = 0; y < b.Height; y += ys)
                {
                    System.Runtime.InteropServices.Marshal.Copy(new IntPtr(d.Scan0.ToInt64() + (long)y * d.Stride), row, 0, d.Stride);
                    int cy = Math.Min(gh - 1, y * gh / b.Height);
                    for (int x = 0; x < b.Width; x += xs)
                    {
                        int cx = Math.Min(gw - 1, x * gw / b.Width), o = x * 3;
                        sum[cy * gw + cx] += (row[o] * 29 + row[o + 1] * 150 + row[o + 2] * 77) >> 8;
                        count[cy * gw + cx]++;
                    }
                }
                for (int i = 0; i < grid.Length; i++) grid[i] = (byte)(count[i] == 0 ? 0 : sum[i] / count[i]);
            }
            finally { b.UnlockBits(d); }
            return grid;
        }
    }

    // Captures frames on a second thread while a key burst holds its keys, so
    // the burst's own timing loop is never delayed by a capture.
    internal sealed class BurstRecorder
    {
        readonly IntPtr window; readonly int count, width; readonly long totalMs;
        readonly long[] at; readonly double[] crop, hud;
        readonly List<double[]> read;
        volatile bool readUnavailable;
        readonly System.Diagnostics.Stopwatch clock;
        readonly List<SheetFrame> frames = new List<SheetFrame>();
        volatile bool stopping;
        Thread thread;

        internal BurstRecorder(IntPtr window, int count, long totalMs, int width, System.Diagnostics.Stopwatch clock)
            : this(window, count, totalMs, width, clock, null, null, null) { }

        // at: chosen moments (count is then their number); crop and hud:
        // fractions of the window, or null.
        internal BurstRecorder(IntPtr window, int count, long totalMs, int width, System.Diagnostics.Stopwatch clock, long[] at, double[] crop, double[] hud)
            : this(window, count, totalMs, width, clock, at, crop, hud, null) { }

        // read: regions (fractions of the window) read as text on every frame.
        internal BurstRecorder(IntPtr window, int count, long totalMs, int width, System.Diagnostics.Stopwatch clock, long[] at, double[] crop, double[] hud, List<double[]> read)
        {
            this.read = read != null && read.Count > 0 ? read : null;
            this.window = window; this.at = at;
            this.count = at != null ? at.Length : Math.Max(1, Math.Min(FrameSheet.MaxFrames, count));
            this.totalMs = totalMs; this.width = width; this.clock = clock; this.crop = crop; this.hud = hud;
        }

        // When frame i is due: a chosen moment (the burst's end itself is
        // taken just before release), or evenly spaced with the last one just
        // before the keys are released.
        internal static long Due(int i, int count, long totalMs, long[] at)
        {
            if (at != null) return Math.Min(at[i], Math.Max(0, totalMs - 40));
            return i == count - 1 ? Math.Max(0, totalMs - 40) : totalMs * (i + 1) / count;
        }

        internal void Start() { Start(0); }

        // Frame moments count from the first key, which goes down offsetMs
        // after the burst clock started (listening and video start first).
        long offset;
        internal void Start(long offsetMs)
        {
            offset = offsetMs;
            thread = new Thread(Run);
            thread.IsBackground = true;
            thread.Start();
        }

        void Run()
        {
            byte[] prev = null;
            // Crops are cut from a larger capture so they stay sharp.
            int captureWidth = crop != null || hud != null || read != null ? Math.Max(width, 1600) : width;
            for (int i = 0; i < count && !stopping; i++)
            {
                long due = Due(i, count, totalMs, at) + offset;
                while (!stopping && clock.ElapsedMilliseconds < due) Thread.Sleep(5);
                if (stopping) break;
                long taken = clock.ElapsedMilliseconds - offset;
                Bitmap b = null;
                SheetFrame frame = new SheetFrame { AtMs = taken, Label = "t=" + taken.ToString(CultureInfo.InvariantCulture) + " ms" };
                try
                {
                    b = FrameSheet.Capture(window, captureWidth);
                    if (b != null)
                    {
                        byte[] samples;
                        double[] fig = FrameSheet.Figures(b, prev, out samples);
                        frame.Brightness = fig[0]; frame.Changed = fig[1]; prev = samples;
                        if (read != null) frame.ReadParts = CutRegions(b);
                        if (crop != null || hud != null || b.Width > width) { Bitmap cut = FrameSheet.Cut(b, crop, hud, width); b.Dispose(); b = cut; }
                    }
                }
                catch { if (b != null) b.Dispose(); b = null; }
                frame.Image = b;
                lock (frames) frames.Add(frame);
            }
        }

        // OCR reported unavailable (engine missing or too slow) on some frame.
        internal bool ReadUnavailable { get { return readUnavailable; } }

        Bitmap[] CutRegions(Bitmap b)
        {
            Bitmap[] parts = new Bitmap[read.Count];
            for (int r = 0; r < read.Count; r++)
            {
                double[] f = read[r];
                Rectangle rect = FrameSheet.CropRect(b.Width, b.Height, f[0], f[1], f[2], f[3]);
                if (rect.Width >= 1 && rect.Height >= 1) parts[r] = b.Clone(rect, PixelFormat.Format32bppArgb);
            }
            return parts;
        }

        void ReadParts(List<SheetFrame> taken)
        {
            foreach (SheetFrame frame in taken)
            {
                Bitmap[] parts = frame.ReadParts;
                if (parts == null) continue;
                frame.ReadParts = null;
                string[] texts = new string[parts.Length];
                for (int r = 0; r < parts.Length; r++)
                {
                    if (parts[r] == null) continue;
                    using (Bitmap part = parts[r]) texts[r] = WindowsOcr.ReadText(part, 1000);
                    if (texts[r] == null) readUnavailable = true;
                }
                frame.Read = texts;
            }
        }

        internal List<SheetFrame> Stop()
        {
            stopping = true;
            if (thread != null) thread.Join(2000);
            List<SheetFrame> taken;
            lock (frames) taken = new List<SheetFrame>(frames);
            if (read != null) ReadParts(taken);
            return taken;
        }
    }
}
