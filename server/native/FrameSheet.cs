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
    }

    internal static class FrameSheet
    {
        internal const int MaxFrames = 8;

        // The window's visible frame, scaled to maxWidth. A covered window is
        // asked to render itself; when that yields nothing, null is returned and
        // covering-window pixels are never substituted.
        internal static Bitmap Capture(IntPtr h, int maxWidth)
        {
            Native.RECT wr;
            if (h == IntPtr.Zero || !Native.GetWindowRect(h, out wr)) return null;
            Native.RECT vr = Native.VisibleFrame(h, wr);
            int w = vr.Right - vr.Left, ht = vr.Bottom - vr.Top;
            if (w <= 0 || ht <= 0) return null;
            using (Bitmap full = new Bitmap(w, ht, PixelFormat.Format24bppRgb))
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
                if (!ok) return null;
                return Scale(full, maxWidth);
            }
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
            int cols = usable.Count <= 3 ? usable.Count : usable.Count == 4 ? 2 : 3;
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

        // Mean luminance of a grid of cells over the picture, one byte each.
        internal static byte[] Luma(Bitmap b, int gw, int gh)
        {
            byte[] grid = new byte[gw * gh];
            BitmapData d = b.LockBits(new Rectangle(0, 0, b.Width, b.Height), ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
            try
            {
                byte[] row = new byte[d.Stride];
                long[] sum = new long[gw * gh]; int[] count = new int[gw * gh];
                for (int y = 0; y < b.Height; y++)
                {
                    System.Runtime.InteropServices.Marshal.Copy(new IntPtr(d.Scan0.ToInt64() + (long)y * d.Stride), row, 0, d.Stride);
                    int cy = Math.Min(gh - 1, y * gh / b.Height);
                    for (int x = 0; x < b.Width; x++)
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
        readonly System.Diagnostics.Stopwatch clock;
        readonly List<SheetFrame> frames = new List<SheetFrame>();
        volatile bool stopping;
        Thread thread;

        internal BurstRecorder(IntPtr window, int count, long totalMs, int width, System.Diagnostics.Stopwatch clock)
        {
            this.window = window; this.count = Math.Max(1, Math.Min(FrameSheet.MaxFrames, count));
            this.totalMs = totalMs; this.width = width; this.clock = clock;
        }

        internal void Start()
        {
            thread = new Thread(Run);
            thread.IsBackground = true;
            thread.Start();
        }

        void Run()
        {
            for (int i = 0; i < count && !stopping; i++)
            {
                // Evenly spaced; the last one just before the keys are released.
                long due = i == count - 1 ? Math.Max(0, totalMs - 40) : totalMs * (i + 1) / count;
                while (!stopping && clock.ElapsedMilliseconds < due) Thread.Sleep(5);
                if (stopping) break;
                long at = clock.ElapsedMilliseconds;
                Bitmap b = null;
                try { b = FrameSheet.Capture(window, width); } catch { b = null; }
                lock (frames) frames.Add(new SheetFrame { Image = b, AtMs = at, Label = "t=" + at.ToString(CultureInfo.InvariantCulture) + " ms" });
            }
        }

        internal List<SheetFrame> Stop()
        {
            stopping = true;
            if (thread != null) thread.Join(2000);
            lock (frames) return new List<SheetFrame>(frames);
        }
    }
}
