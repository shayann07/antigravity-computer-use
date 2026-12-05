// Screen text for windows whose accessibility tree is blind (games, canvas
// apps), read by the OCR engine built into Windows. It uses only the system's
// own WinRT metadata, so it adds no dependency. The build defines WINRT_OCR
// when that metadata is present; without it, OCR reports itself unavailable.
using System;
using System.Collections.Generic;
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

#if WINRT_OCR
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
