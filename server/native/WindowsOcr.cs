// Screen text for windows whose accessibility tree is blind (games, canvas
// apps), read by the OCR engine built into Windows. It uses only the system's
// own WinRT metadata, so it adds no dependency. The build defines WINRT_OCR
// when that metadata is present; without it, OCR reports itself unavailable.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Threading;

namespace Axon
{
    internal static class WindowsOcr
    {
        // Text lines with their centres in the pixels of the given image, at
        // most 80, like the macOS host. Null when OCR is unavailable or slow.
        internal static List<Dictionary<string, object>> Read(byte[] image, int timeoutMs)
        {
#if WINRT_OCR
            List<Dictionary<string, object>> result = null;
            // A dedicated MTA thread with a deadline: the engine must never
            // hold up an observation, whatever apartment the caller is in.
            Thread worker = new Thread(delegate ()
            {
                try { result = Recognize(image); }
                catch { result = null; }
            });
            worker.IsBackground = true;
            worker.SetApartmentState(ApartmentState.MTA);
            worker.Start();
            if (!worker.Join(timeoutMs)) return null;
            return result;
#else
            return null;
#endif
        }

        // The text of a small picture (a HUD readout cut from a burst frame),
        // its lines joined with " | ". Empty when nothing was read; null when
        // OCR is unavailable or slower than the deadline. The caller keeps the
        // bitmap. Small regions are enlarged first: the engine misses text
        // under about 20 pixels high.
        internal static string ReadText(Bitmap region, int timeoutMs)
        {
            return Tidy(ReadAny(region, timeoutMs));
        }

        // A number with stray quote marks around it ("103'", from glare or a
        // speck beside the digits) loses the marks; other text is untouched.
        internal static string Tidy(string text)
        {
            if (string.IsNullOrEmpty(text)) return text;
            string t = text.Trim('\'', '`', '"', '\u2018', '\u2019', ' ');
            if (t.Length == 0 || !HasDigit(t)) return text;
            foreach (char c in t) if (!char.IsDigit(c) && ".,:/- ".IndexOf(c) < 0) return text;
            return t;
        }

        static string ReadAny(Bitmap region, int timeoutMs)
        {
            string first = ReadOnce(region, timeoutMs);
            if (first == null) return null;
            // Words alone (a "km/h" beside a speed whose digits were missed)
            // send the read on to the fallbacks, which must then find a digit;
            // when none does, the words are kept.
            bool needDigit = first != "";
            if (needDigit && HasDigit(first)) return first;
            // Game readouts in tall, condensed display fonts often read as
            // nothing. A clean black-on-white copy, widened by half and with a
            // margin, reads them (measured on live speedometer frames).
            // Which side is text is a guess (a bright road behind white digits
            // fools it), so the likelier side goes first and the other next.
            bool? guess = TextIsBright(region);
            if (guess == null) return first;
            // The fallbacks below read harder and can turn a window's edge or
            // frame into "1". A region with no glyph-shaped ink on either side
            // (only lines, or nothing) keeps the plain read.
            if (!HasGlyph(region, guess.Value) && !HasGlyph(region, !guess.Value)) return first;
            foreach (bool bright in new[] { guess.Value, !guess.Value })
                using (Bitmap clean = CleanForReading(region, bright))
                {
                    string again = ReadOnce(clean, timeoutMs);
                    if (Fits(again, needDigit)) return again;
                    if (again == null) return first;
                    // The engine skips a lone short word (a gear, a "0"):
                    // shown twice side by side, it reads both; keep one.
                    using (Bitmap twice = new Bitmap(clean.Width * 2, clean.Height, PixelFormat.Format32bppArgb))
                    {
                        using (Graphics g = Graphics.FromImage(twice)) { g.Clear(Color.White); g.DrawImage(clean, 0, 0); g.DrawImage(clean, clean.Width, 0); }
                        string pair = ReadOnce(twice, timeoutMs);
                        string one = Half(pair);
                        if (Fits(one, needDigit)) return one;
                    }
                }
            // A lone glyph (a "0", a "1", a gear) can still read as nothing.
            // Cut to the ink, set three copies at a steady height and keep one
            // (measured on live speedometer and gear frames).
            // The engine's success at one size is uneven, so a few sizes are
            // tried (measured on 138 live frames: 131 at 48 alone).
            foreach (bool bright in new[] { guess.Value, !guess.Value })
                using (Bitmap clean = CleanForReading(region, bright))
                    foreach (int height in new[] { 48, 32, 64 })
                        using (Bitmap three = Tripled(clean, height))
                        {
                            if (three == null) break;
                            string one = Third(ReadOnce(three, timeoutMs));
                            if (Fits(one, needDigit)) return one;
                        }
            return first;
        }

        static bool HasGlyph(Bitmap region, bool bright)
        {
            using (Bitmap clean = CleanForReading(region, bright))
            using (Bitmap three = Tripled(clean, 48))
                return three != null;
        }

        static bool HasDigit(string s)
        {
            foreach (char c in s) if (char.IsDigit(c)) return true;
            return false;
        }

        static bool Fits(string s, bool needDigit)
        {
            return !string.IsNullOrEmpty(s) && (!needDigit || HasDigit(s));
        }

        // Three copies of the ink of a black-on-white picture, each scaled to
        // inkHeight, with gaps and a margin. Null when there is no ink.
        internal static Bitmap Tripled(Bitmap clean, int inkHeight)
        {
            // Specks and small labels (a "km/h" beside a speed, grit on a road)
            // would stretch the ink box and shrink the glyph: only shapes at
            // least half as tall as the tallest one count.
            int cw = clean.Width, ch = clean.Height;
            bool[] on = new bool[cw * ch];
            for (int y = 0; y < ch; y++)
                for (int x = 0; x < cw; x++)
                    on[y * cw + x] = clean.GetPixel(x, y).R < 128;
            int[] label = new int[cw * ch];
            List<Rectangle> shapes = new List<Rectangle>();
            List<int> inkCount = new List<int>();
            Stack<int> todo = new Stack<int>();
            for (int start = 0; start < on.Length; start++)
            {
                if (!on[start] || label[start] != 0) continue;
                int id = shapes.Count + 1, x0 = cw, y0 = ch, x1 = -1, y1 = -1, count = 0;
                label[start] = id; todo.Push(start);
                while (todo.Count > 0)
                {
                    int p = todo.Pop(), px = p % cw, py = p / cw; count++;
                    if (px < x0) x0 = px; if (py < y0) y0 = py; if (px > x1) x1 = px; if (py > y1) y1 = py;
                    if (px > 0 && on[p - 1] && label[p - 1] == 0) { label[p - 1] = id; todo.Push(p - 1); }
                    if (px < cw - 1 && on[p + 1] && label[p + 1] == 0) { label[p + 1] = id; todo.Push(p + 1); }
                    if (py > 0 && on[p - cw] && label[p - cw] == 0) { label[p - cw] = id; todo.Push(p - cw); }
                    if (py < ch - 1 && on[p + cw] && label[p + cw] == 0) { label[p + cw] = id; todo.Push(p + cw); }
                }
                shapes.Add(Rectangle.FromLTRB(x0, y0, x1 + 1, y1 + 1)); inkCount.Add(count);
            }
            // Window borders and frames are not glyphs: a hair-thin line, or a
            // bounding box that is almost all empty (an L of two edges), would
            // be set three times and read as "1". Glyphs, even a condensed "1",
            // are thicker than a twelfth of their height and fill more of their box.
            for (int i = 0; i < shapes.Count; i++)
            {
                Rectangle r = shapes[i];
                bool line = r.Width * 12 < r.Height || r.Height * 12 < r.Width;
                bool hollow = r.Width * r.Height >= 400 && inkCount[i] * 12 < r.Width * r.Height;
                if (line || hollow) shapes[i] = Rectangle.Empty;
            }
            if (!shapes.Exists(r => !r.IsEmpty)) return null;
            int tallest = 0;
            foreach (Rectangle r in shapes) tallest = Math.Max(tallest, r.Height);
            bool[] keep = new bool[shapes.Count + 1];
            Rectangle ink = Rectangle.Empty;
            for (int i = 0; i < shapes.Count; i++)
                if (!shapes[i].IsEmpty && shapes[i].Height * 2 >= tallest) { keep[i + 1] = true; ink = ink.IsEmpty ? shapes[i] : Rectangle.Union(ink, shapes[i]); }
            if (ink.IsEmpty) return null;
            Bitmap kept = new Bitmap(cw, ch, PixelFormat.Format32bppArgb);
            for (int y = 0; y < ch; y++)
                for (int x = 0; x < cw; x++)
                    kept.SetPixel(x, y, keep[label[y * cw + x]] ? Color.Black : Color.White);
            clean = kept;
            // A narrow glyph (a "1" in a condensed font) is widened to at
            // least 0.45 of its height, or the engine skips it.
            int w = Math.Max((int)Math.Round(inkHeight * 0.45), (int)Math.Round(ink.Width * (double)inkHeight / ink.Height)), gap = inkHeight / 2, margin = inkHeight / 2;
            Bitmap result = new Bitmap(3 * w + 2 * gap + 2 * margin, inkHeight + 2 * margin, PixelFormat.Format32bppArgb);
            using (Graphics g = Graphics.FromImage(result))
            {
                g.Clear(Color.White);
                g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
                for (int i = 0; i < 3; i++)
                    g.DrawImage(clean, new Rectangle(margin + i * (w + gap), margin, w, inkHeight), ink, GraphicsUnit.Pixel);
            }
            kept.Dispose();
            return result;
        }

        // A read of three copies of one glyph gives that glyph; anything else
        // is not trusted and gives null. A lone letter o reads as the digit 0,
        // the likelier meaning on a readout.
        internal static string Third(string triple)
        {
            if (string.IsNullOrEmpty(triple)) return null;
            string t = triple.Replace("|", "").Replace(" ", "");
            if (t.Length == 0 || t.Length % 3 != 0) return null;
            int n = t.Length / 3;
            string one = t.Substring(0, n);
            if (t.Substring(n, n) != one || t.Substring(2 * n) != one) return null;
            return one == "o" || one == "O" ? "0" : one;
        }

        // "N N" or "NN" read from a doubled picture gives "N"; anything else
        // is not trusted and gives null.
        internal static string Half(string pair)
        {
            if (string.IsNullOrEmpty(pair)) return null;
            string t = pair.Replace(" | ", " ").Trim();
            string[] words = t.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
            if (words.Length == 2 && words[0] == words[1]) return words[0];
            if (words.Length == 1 && t.Length % 2 == 0 && t.Substring(0, t.Length / 2) == t.Substring(t.Length / 2)) return t.Substring(0, t.Length / 2);
            if (words.Length >= 2 && words.Length % 2 == 0)
            {
                int n = words.Length / 2; bool same = true;
                for (int i = 0; i < n; i++) if (words[i] != words[i + n]) same = false;
                if (same) return string.Join(" ", words, 0, n);
            }
            return null;
        }

        static byte[] Luminance(Bitmap region, out int lo, out int hi)
        {
            int w = region.Width, h = region.Height;
            byte[] lum = new byte[w * h];
            using (Bitmap copy = region.Clone(new Rectangle(0, 0, w, h), PixelFormat.Format32bppArgb))
            {
                BitmapData d = copy.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
                try
                {
                    byte[] px = new byte[d.Stride * h];
                    System.Runtime.InteropServices.Marshal.Copy(d.Scan0, px, 0, px.Length);
                    for (int y = 0; y < h; y++)
                        for (int x = 0; x < w; x++)
                        {
                            int i = y * d.Stride + x * 4;
                            lum[y * w + x] = (byte)((px[i + 2] * 30 + px[i + 1] * 59 + px[i] * 11) / 100);
                        }
                }
                finally { copy.UnlockBits(d); }
            }
            lo = 255; hi = 0;
            foreach (byte l in lum) { if (l < lo) lo = l; if (l > hi) hi = l; }
            return lum;
        }

        // Text is usually the minority side of the midpoint between the
        // darkest and brightest pixel. Null when the region is flat.
        static bool? TextIsBright(Bitmap region)
        {
            int lo, hi; byte[] lum = Luminance(region, out lo, out hi);
            if (hi - lo < 40) return null;
            int mid = (lo + hi) / 2, bright = 0;
            foreach (byte l in lum) if (l > mid) bright++;
            return bright * 2 < lum.Length;
        }

        // The region as black text on white, widened by half, with a margin.
        internal static Bitmap CleanForReading(Bitmap region, bool textBright)
        {
            int w = region.Width, h = region.Height, lo, hi;
            byte[] lum = Luminance(region, out lo, out hi);
            // Text is drawn near its extreme; a busy background (road, sky)
            // spreads across the middle, so cut close to the text's end.
            int cut = textBright ? hi - (hi - lo) / 5 : lo + (hi - lo) / 5;
            int margin = Math.Max(8, h / 4), sw = (int)Math.Round(w * 1.5);
            // A window's see-through border at the region's edge shows whatever
            // is behind it, so over text it is a row of dashes, and one dash
            // read as "1". A digit survives losing two pixels.
            int edge = Math.Min(w, h) >= 24 ? 2 : 0;
            Bitmap ink = new Bitmap(w, h, PixelFormat.Format32bppArgb);
            for (int y = 0; y < h; y++)
                for (int x = 0; x < w; x++)
                    ink.SetPixel(x, y, x >= edge && y >= edge && x < w - edge && y < h - edge && (textBright ? lum[y * w + x] >= cut : lum[y * w + x] <= cut) ? Color.Black : Color.White);
            Bitmap result = new Bitmap(sw + 2 * margin, h + 2 * margin, PixelFormat.Format32bppArgb);
            using (Graphics g = Graphics.FromImage(result))
            {
                g.Clear(Color.White);
                g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
                g.DrawImage(ink, new Rectangle(margin, margin, sw, h));
            }
            ink.Dispose();
            return result;
        }

        static string ReadOnce(Bitmap region, int timeoutMs)
        {
#if WINRT_OCR
            if (region == null || region.Width < 1 || region.Height < 1) return null;
            double scale = Math.Min(4.0, Math.Max(1.0, 80.0 / region.Height));
            int w = Math.Max(1, (int)Math.Round(region.Width * scale)), h = Math.Max(1, (int)Math.Round(region.Height * scale));
            byte[] pixels; int stride;
            using (Bitmap copy = new Bitmap(w, h, PixelFormat.Format32bppArgb))
            {
                using (Graphics g = Graphics.FromImage(copy))
                {
                    g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
                    g.DrawImage(region, new Rectangle(0, 0, w, h));
                }
                BitmapData d = copy.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
                try
                {
                    stride = d.Stride; pixels = new byte[stride * h];
                    System.Runtime.InteropServices.Marshal.Copy(d.Scan0, pixels, 0, pixels.Length);
                }
                finally { copy.UnlockBits(d); }
            }
            if (stride != w * 4) return null;
            string result = null;
            Thread worker = new Thread(delegate ()
            {
                try { result = RecognizePixels(pixels, w, h); }
                catch { result = null; }
            });
            worker.IsBackground = true;
            worker.SetApartmentState(ApartmentState.MTA);
            worker.Start();
            if (!worker.Join(timeoutMs)) return null;
            return result;
#else
            return null;
#endif
        }

#if WINRT_OCR
        static readonly object engineGate = new object();
        static Windows.Media.Ocr.OcrEngine textEngine;
        static bool textEngineTried;

        // Raw BGRA pixels straight into a SoftwareBitmap: no encode and decode,
        // about 20 ms a region. The engine is made once and reused.
        static string RecognizePixels(byte[] pixels, int w, int h)
        {
            Windows.Media.Ocr.OcrEngine engine;
            lock (engineGate)
            {
                if (!textEngineTried) { textEngineTried = true; textEngine = Windows.Media.Ocr.OcrEngine.TryCreateFromUserProfileLanguages(); }
                engine = textEngine;
            }
            if (engine == null) return null;
            Windows.Storage.Streams.DataWriter writer = new Windows.Storage.Streams.DataWriter();
            writer.WriteBytes(pixels);
            Windows.Graphics.Imaging.SoftwareBitmap bitmap = Windows.Graphics.Imaging.SoftwareBitmap.CreateCopyFromBuffer(writer.DetachBuffer(), Windows.Graphics.Imaging.BitmapPixelFormat.Bgra8, w, h, Windows.Graphics.Imaging.BitmapAlphaMode.Premultiplied);
            Windows.Media.Ocr.OcrResult read = Await(engine.RecognizeAsync(bitmap));
            List<string> lines = new List<string>();
            foreach (Windows.Media.Ocr.OcrLine line in read.Lines)
            {
                string text = (line.Text ?? "").Trim();
                if (text.Length > 0) lines.Add(text);
                if (lines.Count >= 8) break;
            }
            string joined = string.Join(" | ", lines.ToArray());
            return joined.Length > 200 ? joined.Substring(0, 200) : joined;
        }

        // The async bridge in System.Runtime.WindowsRuntime needs the SDK's
        // union metadata, which Windows does not ship, so poll the operation.
        static T Await<T>(Windows.Foundation.IAsyncOperation<T> op)
        {
            while (op.Status == Windows.Foundation.AsyncStatus.Started) Thread.Sleep(2);
            if (op.Status != Windows.Foundation.AsyncStatus.Completed) throw new InvalidOperationException("OCR step " + op.Status);
            return op.GetResults();
        }

        static List<Dictionary<string, object>> Recognize(byte[] image)
        {
            Windows.Media.Ocr.OcrEngine engine = Windows.Media.Ocr.OcrEngine.TryCreateFromUserProfileLanguages();
            if (engine == null) return null;
            Windows.Storage.Streams.InMemoryRandomAccessStream stream = new Windows.Storage.Streams.InMemoryRandomAccessStream();
            Windows.Storage.Streams.DataWriter writer = new Windows.Storage.Streams.DataWriter(stream);
            writer.WriteBytes(image);
            Await(writer.StoreAsync());
            stream.Seek(0);
            Windows.Graphics.Imaging.BitmapDecoder decoder = Await(Windows.Graphics.Imaging.BitmapDecoder.CreateAsync(stream));
            Windows.Graphics.Imaging.SoftwareBitmap bitmap = Await(decoder.GetSoftwareBitmapAsync());
            Windows.Media.Ocr.OcrResult read = Await(engine.RecognizeAsync(bitmap));
            List<Dictionary<string, object>> lines = new List<Dictionary<string, object>>();
            foreach (Windows.Media.Ocr.OcrLine line in read.Lines)
            {
                if (lines.Count >= 80) break;
                string text = (line.Text ?? "").Trim();
                if (text.Length == 0) continue;
                double left = double.MaxValue, top = double.MaxValue, right = 0, bottom = 0;
                foreach (Windows.Media.Ocr.OcrWord word in line.Words)
                {
                    Windows.Foundation.Rect r = word.BoundingRect;
                    left = Math.Min(left, r.X); top = Math.Min(top, r.Y);
                    right = Math.Max(right, r.X + r.Width); bottom = Math.Max(bottom, r.Y + r.Height);
                }
                if (left == double.MaxValue) continue;
                Dictionary<string, object> item = new Dictionary<string, object>();
                item["text"] = text;
                item["x"] = (int)Math.Round((left + right) / 2);
                item["y"] = (int)Math.Round((top + bottom) / 2);
                lines.Add(item);
            }
            return lines;
        }
#endif
    }
}
