// Loads the built host and checks burst reading end to end: a real window
// shows a speed readout, the burst recorder captures it and reads the region
// on every frame. Also the region refusals and a blank region.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;

static class BurstReadTests
{
    static int failures;
    static void Check(bool ok, string what) { if (!ok) { failures++; Console.WriteLine("FAIL " + what); } else Console.WriteLine("ok   " + what); }
    const BindingFlags Any = BindingFlags.Static | BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;

    [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
    [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    struct RECT { public int Left, Top, Right, Bottom; }

    [STAThread]
    static void SaveEvidence(string dir, Assembly host, Form form, IList frames, Type frameType)
    {
        try
        {
            Directory.CreateDirectory(dir);
            int n = 0;
            foreach (object f in frames)
            {
                Bitmap image = (Bitmap)frameType.GetField("Image", Any).GetValue(f);
                if (image != null) image.Save(Path.Combine(dir, "frame-" + (++n) + ".png"), ImageFormat.Png);
            }
            MethodInfo capture = host.GetType("Axon.FrameSheet", true).GetMethod("Capture", Any);
            using (Bitmap full = (Bitmap)capture.Invoke(null, new object[] { form.Handle, 1600 }))
                if (full != null) full.Save(Path.Combine(dir, "capture-1600.png"), ImageFormat.Png);
            RECT r; GetWindowRect(form.Handle, out r);
            Rectangle around = Rectangle.FromLTRB(r.Left - 40, r.Top - 40, r.Right + 40, r.Bottom + 40);
            using (Bitmap screen = new Bitmap(around.Width, around.Height))
            {
                using (Graphics g = Graphics.FromImage(screen)) g.CopyFromScreen(around.Left, around.Top, 0, 0, around.Size);
                screen.Save(Path.Combine(dir, "screen-around-window.png"), ImageFormat.Png);
            }
            Console.WriteLine("evidence saved to " + dir);
        }
        catch (Exception e) { Console.WriteLine("evidence not saved: " + e.Message); }
    }

    static int Main(string[] args)
    {
        // The host runs DPI-aware; without this, window rectangles and screen
        // pixels disagree on a scaled display and the capture misses the window.
        SetProcessDPIAware();
        Assembly host = Assembly.LoadFrom(args[0]);
        Type ocr = host.GetType("Axon.WindowsOcr", true), request = host.GetType("Axon.FrameRequest", true), recorderType = host.GetType("Axon.BurstRecorder", true), frameType = host.GetType("Axon.SheetFrame", true);
        MethodInfo readText = ocr.GetMethod("ReadText", Any), regions = request.GetMethod("ParseRegions", Any);

        using (Bitmap b = new Bitmap(220, 60))
        {
            using (Graphics g = Graphics.FromImage(b)) { g.Clear(Color.Black); g.DrawString("128 km/h", new Font("Segoe UI", 22, FontStyle.Bold), Brushes.White, 4, 8); }
            Check(Convert.ToString(readText.Invoke(null, new object[] { b, 3000 })) == "128 km/h", "a drawn readout reads as its text");
        }
        MethodInfo half = ocr.GetMethod("Half", Any), clean = ocr.GetMethod("CleanForReading", Any);
        Check((string)half.Invoke(null, new object[] { "N N" }) == "N" && (string)half.Invoke(null, new object[] { "00" }) == "0" && (string)half.Invoke(null, new object[] { "3 km 3 km" }) == "3 km", "a doubled reading is halved");
        Check(half.Invoke(null, new object[] { "4 7" }) == null && half.Invoke(null, new object[] { "" }) == null && half.Invoke(null, new object[] { "123" }) == null, "a reading that is not doubled is not trusted");
        MethodInfo tidy = ocr.GetMethod("Tidy", Any);
        Check((string)tidy.Invoke(null, new object[] { "103'" }) == "103" && (string)tidy.Invoke(null, new object[] { "`1:02.5" }) == "1:02.5", "stray quote marks around a number are dropped");
        Check((string)tidy.Invoke(null, new object[] { "It's 5" }) == "It's 5" && (string)tidy.Invoke(null, new object[] { "'km/h'" }) == "'km/h'" && (string)tidy.Invoke(null, new object[] { "" }) == "", "other text keeps its marks");
        MethodInfo third = ocr.GetMethod("Third", Any), tripled = ocr.GetMethod("Tripled", Any);
        Check((string)third.Invoke(null, new object[] { "222" }) == "2" && (string)third.Invoke(null, new object[] { "NN N" }) == "N" && (string)third.Invoke(null, new object[] { "N | N | N" }) == "N" && (string)third.Invoke(null, new object[] { "ooo" }) == "0", "a tripled reading gives one glyph, a letter o as 0");
        Check(third.Invoke(null, new object[] { "12" }) == null && third.Invoke(null, new object[] { "" }) == null && third.Invoke(null, new object[] { "121" }) == null, "a reading that is not tripled is not trusted");
        using (Bitmap glyph = new Bitmap(60, 40))
        {
            using (Graphics g = Graphics.FromImage(glyph)) { g.Clear(Color.White); g.FillRectangle(Brushes.Black, 20, 10, 10, 20); g.FillRectangle(Brushes.Black, 52, 34, 3, 3); }
            using (Bitmap t = (Bitmap)tripled.Invoke(null, new object[] { glyph, 48 }))
                Check(t.Width == 3 * 24 + 2 * 24 + 2 * 24 && t.Height == 48 + 2 * 24 && t.GetPixel(24 + 12, 48).R < 64 && t.GetPixel(24 + 2 * 48 + 12, 48).R < 64 && t.GetPixel(24 + 24 + 12, 48).R > 192, "a lone glyph is cut to its ink, ignoring a speck, and set three times");
        }
        using (Bitmap empty = new Bitmap(30, 30))
        {
            using (Graphics g = Graphics.FromImage(empty)) g.Clear(Color.White);
            Check(tripled.Invoke(null, new object[] { empty, 48 }) == null, "a picture with no ink is not tripled");
        }
        // A window's edge inside a region (a hair-thin line, or the two edges
        // of a corner) is not a glyph and must not read as "1".
        using (Bitmap edge = new Bitmap(200, 120))
        {
            using (Graphics g = Graphics.FromImage(edge)) { g.Clear(Color.White); g.DrawLine(Pens.Black, 180, 10, 180, 100); }
            Check(tripled.Invoke(null, new object[] { edge, 48 }) == null, "a thin border line is not tripled");
            using (Graphics g = Graphics.FromImage(edge)) { g.Clear(Color.White); g.DrawLine(Pens.Black, 180, 10, 180, 100); g.DrawLine(Pens.Black, 10, 100, 180, 100); }
            Check(tripled.Invoke(null, new object[] { edge, 48 }) == null, "a window corner is not tripled");
            using (Graphics g = Graphics.FromImage(edge)) { g.Clear(Color.White); g.FillRectangle(Brushes.Black, 90, 20, 10, 70); }
            Check(tripled.Invoke(null, new object[] { edge, 48 }) != null, "a condensed 1 (a seventh as wide as tall) is still tripled");
        }
        foreach (bool lightText in new[] { true, false })
            using (Bitmap hud = new Bitmap(60, 40))
            {
                using (Graphics g = Graphics.FromImage(hud)) { g.Clear(lightText ? Color.Black : Color.White); g.FillRectangle(lightText ? Brushes.White : Brushes.Black, 20, 10, 10, 20); }
                using (Bitmap c = (Bitmap)clean.Invoke(null, new object[] { hud, lightText }))
                {
                    int m = Math.Max(8, 40 / 4);
                    Check(c.Width == 90 + 2 * m && c.GetPixel(m + 37, m + 20).R < 64 && c.GetPixel(2, 2).R > 192, "a " + (lightText ? "light-on-dark" : "dark-on-light") + " readout becomes widened black text on white");
                }
            }
        using (Bitmap blank = new Bitmap(120, 40))
        {
            using (Graphics g = Graphics.FromImage(blank)) g.Clear(Color.DimGray);
            Check(Convert.ToString(readText.Invoke(null, new object[] { blank, 3000 })) == "", "a blank region reads as empty, not null");
        }
        // An empty region at a window's edge holds only the frame: a thin light
        // line, or the two lines of a corner. No read of it may return "1".
        foreach (int corner in new[] { 0, 1 })
            foreach (Color line in new[] { Color.FromArgb(96, 96, 96), Color.White })
                using (Bitmap frame = new Bitmap(320, 160))
                {
                    using (Graphics g = Graphics.FromImage(frame)) using (Pen pen = new Pen(line))
                    { g.Clear(Color.Black); g.DrawLine(pen, 319, 0, 319, 159); if (corner == 1) g.DrawLine(pen, 0, 159, 319, 159); }
                    string got = Convert.ToString(readText.Invoke(null, new object[] { frame, 3000 }));
                    Check(got == "", "a window " + (corner == 1 ? "corner" : "edge") + " (" + line.R + ") in an empty region reads empty (got '" + got + "')");
                }
        // A window's border is see-through: over text it is a row of dashes of
        // changing brightness, not one line. None of them is a digit.
        int dashMisreads = 0; string dashRead = "";
        for (int seed = 0; seed < 12; seed++)
            using (Bitmap frame = new Bitmap(313, 145))
            {
                Random random = new Random(seed);
                using (Graphics g = Graphics.FromImage(frame)) g.Clear(Color.Black);
                for (int at = 0; at < 145 + 313; )
                {
                    int length = random.Next(2, 14), light = random.Next(3) == 0 ? random.Next(97, 205) : 54;
                    for (int i = 0; i < length && at < 145 + 313; i++, at++)
                        if (at < 145) frame.SetPixel(312, at, Color.FromArgb(light, light, light)); else frame.SetPixel(at - 145, 144, Color.FromArgb(light, light, light));
                }
                string got = Convert.ToString(readText.Invoke(null, new object[] { frame, 3000 }));
                if (got != "") { dashMisreads++; dashRead = got; }
            }
        Check(dashMisreads == 0, "a window border with text showing through reads empty (" + dashMisreads + " of 12 misread, last '" + dashRead + "')");
        // A digit close to the region's edge is still read.
        using (Bitmap tight = new Bitmap(60, 40))
        {
            using (Graphics g = Graphics.FromImage(tight)) { g.Clear(Color.Black); g.DrawString("7", new Font("Segoe UI", 30, FontStyle.Bold, GraphicsUnit.Pixel), Brushes.White, 30, 0); }
            string got = Convert.ToString(readText.Invoke(null, new object[] { tight, 3000 }));
            Check(got == "7", "a digit near the region's edge is still read (got '" + got + "')");
        }

        Func<object, string> refusal = value => { try { regions.Invoke(null, new object[] { value, "read" }); return null; } catch (TargetInvocationException e) { return e.InnerException.Message; } };
        Check(regions.Invoke(null, new object[] { null, "read" }) == null, "no regions is no reading");
        Check(refusal(new ArrayList()) != null, "an empty region list is refused");
        ArrayList five = new ArrayList(); for (int i = 0; i < 5; i++) five.Add(new ArrayList { 0, 0, 0.1, 0.1 });
        Check(refusal(five) != null && refusal(five).Contains("1 to 4"), "five regions are refused");
        Check(refusal(new ArrayList { new ArrayList { 0.9, 0, 0.2, 0.1 } }) != null, "a region outside the window is refused");
        Check(refusal(new ArrayList { null }) != null, "a missing region is refused");
        var two = (IList)regions.Invoke(null, new object[] { new ArrayList { new ArrayList { 0, 0, 0.5, 0.5 }, new ArrayList { 0.5, 0.5, 0.5, 0.5 } }, "read" });
        Check(two.Count == 2, "two regions parse");

        // A real window with a speed readout in its top-left quarter.
        Form form = new Form { Text = "AGCU read test", Width = 640, Height = 400, StartPosition = FormStartPosition.Manual, Left = 80, Top = 80, BackColor = Color.Black, TopMost = true };
        Label speed = new Label { Text = "88 km/h", ForeColor = Color.White, BackColor = Color.Black, Font = new Font("Segoe UI", 28, FontStyle.Bold), AutoSize = true, Left = 20, Top = 20 };
        form.Controls.Add(speed);
        // Started hidden by the test runner, the first Show is hidden too.
        form.Show(); Application.DoEvents();
        Type native = host.GetType("Axon.Native", true);
        MethodInfo unobscured = native.GetMethod("IsUnobscured", Any);
        RECT fr; GetWindowRect(form.Handle, out fr);
        object nativeRect = Activator.CreateInstance(native.GetNestedType("RECT", Any));
        foreach (string n in new[] { "Left", "Top", "Right", "Bottom" }) nativeRect.GetType().GetField(n, Any).SetValue(nativeRect, typeof(RECT).GetField(n).GetValue(fr));
        ShowWindow(form.Handle, 0); Application.DoEvents();
        Check(!(bool)unobscured.Invoke(null, new object[] { form.Handle, nativeRect }), "a hidden window is never copied from the screen");
        ShowWindow(form.Handle, 6); Application.DoEvents(); Thread.Sleep(200);
        Check(!(bool)unobscured.Invoke(null, new object[] { form.Handle, nativeRect }), "a minimised window is never copied from the screen");
        ShowWindow(form.Handle, 9); ShowWindow(form.Handle, 5); form.Activate();
        Application.DoEvents(); Thread.Sleep(400); Application.DoEvents();

        var clock = System.Diagnostics.Stopwatch.StartNew();
        var readList = Activator.CreateInstance(typeof(List<>).MakeGenericType(typeof(double[])));
        ((IList)readList).Add(new double[] { 0, 0.12, 0.5, 0.3 });
        ((IList)readList).Add(new double[] { 0.5, 0.6, 0.5, 0.4 });
        object recorder = Activator.CreateInstance(recorderType, Any, null, new object[] { form.Handle, 3, 900L, 480, clock, null, null, null, readList }, null);
        recorderType.GetMethod("Start", Any, null, Type.EmptyTypes, null).Invoke(recorder, null);
        while (clock.ElapsedMilliseconds < 1100) { Application.DoEvents(); Thread.Sleep(10); }
        IList frames = (IList)recorderType.GetMethod("Stop", Any).Invoke(recorder, null);

        Check(frames.Count == 3, "three frames captured with reading on (" + frames.Count + ")");
        long[] due = { 300, 600, 860 };
        for (int i = 0; i < frames.Count && i < due.Length; i++)
        {
            long at = (long)frameType.GetField("AtMs", Any).GetValue(frames[i]);
            // Reading happens after the burst, so it never makes a frame late.
            Check(at >= due[i] && at < due[i] + 150, "frame " + (i + 1) + " taken on time (" + at + " ms, due " + due[i] + ")");
        }
        bool emptyMisread = false;
        foreach (object f in frames)
        {
            string[] read = (string[])frameType.GetField("Read", Any).GetValue(f);
            Check(read != null && read.Length == 2, "each frame has one value per region");
            if (read == null || read.Length != 2) continue;
            Check(read[0] == "88 km/h", "the readout region reads 88 km/h (got '" + read[0] + "')");
            Check(read[1] == "", "the empty region reads empty (got '" + read[1] + "')");
            if (read[1] != "") emptyMisread = true;
        }
        // The empty region has read as "1" now and then on CI only. Keep what
        // the reader saw so the cause can be found (CI uploads this folder).
        if (emptyMisread && args.Length > 1) SaveEvidence(args[1], host, form, frames, frameType);
        Check(!(bool)recorderType.GetProperty("ReadUnavailable", Any).GetValue(recorder, null), "OCR was available throughout");
        // Keys go down after listening and video start: frame moments count
        // from the first key, not from when the burst clock started.
        var late = System.Diagnostics.Stopwatch.StartNew();
        Thread.Sleep(800);
        long keysFrom = late.ElapsedMilliseconds;
        object offsetRecorder = Activator.CreateInstance(recorderType, Any, null, new object[] { form.Handle, 2, 600L, 320, late }, null);
        recorderType.GetMethod("Start", Any, null, new[] { typeof(long) }, null).Invoke(offsetRecorder, new object[] { keysFrom });
        // Ample: a loaded test machine captures slowly. Messages are pumped:
        // when another window covers the form, the capture asks the form to
        // draw itself (PrintWindow), and a sleeping UI thread never answers.
        var waited = System.Diagnostics.Stopwatch.StartNew();
        while (waited.ElapsedMilliseconds < 3000) { Application.DoEvents(); Thread.Sleep(10); }
        IList offsetFrames = (IList)recorderType.GetMethod("Stop", Any).Invoke(offsetRecorder, null);
        // A loaded machine can lose the last frame (see the timing check
        // above); the offset shows on whichever frames were taken.
        Check(offsetFrames.Count >= 1, "offset frames taken (" + offsetFrames.Count + ")");
        long[] dueAfterKeys = { 300, 560 };
        for (int i = 0; i < offsetFrames.Count && i < 2; i++)
        {
            long at = (long)frameType.GetField("AtMs", Any).GetValue(offsetFrames[i]);
            Check(at >= dueAfterKeys[i] && at < dueAfterKeys[i] + 200, "frame " + (i + 1) + " counts from the first key (" + at + " ms, due " + dueAfterKeys[i] + "; the clock had run 800 ms)");
        }
        form.Close();
        Console.WriteLine(failures == 0 ? "ALL PASS" : failures + " FAILED");
        return failures == 0 ? 0 : 1;
    }
}
