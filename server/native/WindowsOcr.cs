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
