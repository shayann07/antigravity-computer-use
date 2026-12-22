// Loads the built host and checks the picture of a covered window that Windows
// stretches for display scaling (an app that is not DPI aware). It must match
// the picture of the same window uncovered: the same size and the same places.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

static class ScaledCaptureTests
{
    static int failures;
    static void Check(bool ok, string what) { if (!ok) { failures++; Console.WriteLine("FAIL " + what); } else Console.WriteLine("ok   " + what); }
    const BindingFlags Any = BindingFlags.Static | BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr c);
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    struct RECT { public int Left, Top, Right, Bottom; }

    // Centre of the blue marker as fractions of the picture, or null.
    static double[] Marker(Bitmap b)
    {
        double sx = 0, sy = 0; int n = 0;
        for (int y = 0; y < b.Height; y += 2) for (int x = 0; x < b.Width; x += 2)
        {
            Color c = b.GetPixel(x, y);
            if (c.B > 180 && c.R < 80 && c.G < 80) { sx += x; sy += y; n++; }
        }
        return n < 50 ? null : new double[] { sx / n / b.Width, sy / n / b.Height, n * 4.0 / (b.Width * (double)b.Height) };
    }
    static string Text(double[] m) { return m == null ? "none" : m[0].ToString("0.000") + "," + m[1].ToString("0.000") + " area " + m[2].ToString("0.0000"); }
    static bool Same(double[] a, double[] b) { return a != null && b != null && Math.Abs(a[0] - b[0]) < 0.01 && Math.Abs(a[1] - b[1]) < 0.01 && Math.Abs(a[2] - b[2]) < 0.003; }

    // The target runs as its own program, as a real app does: Windows prints a
    // stretched window of another process at its unstretched size.
    static int Target(int awareness)
    {
        SetProcessDpiAwarenessContext(new IntPtr(awareness));
        Form f = new Form { Text = "AGCU Scaled Target", StartPosition = FormStartPosition.Manual, Location = new Point(60, 60), Size = new Size(500, 360), BackColor = Color.White, TopMost = true, ShowInTaskbar = false };
        f.Controls.Add(new Panel { BackColor = Color.Blue, Bounds = new Rectangle(380, 230, 70, 60) });
        f.Shown += delegate { Console.WriteLine(f.Handle.ToInt64()); Console.Out.Flush(); };
        Application.Run(f);
        return 0;
    }
    static Bitmap Snapshot(Assembly host, IntPtr h)
    {
        MethodInfo op = host.GetType("Axon.Program", true).GetMethod("OpScreenshot", Any);
        var r = (Dictionary<string, object>)op.Invoke(null, new object[] { new Dictionary<string, object> { { "hwnd", h.ToInt64() }, { "max_width", 4000 }, { "quality", 95 } } });
        return new Bitmap(new MemoryStream(Convert.FromBase64String((string)r["data"])));
    }

    [STAThread]
    static int Main(string[] args)
    {
        if (args[0] == "--target") return Target(Int32.Parse(args[1]));
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        Assembly host = Assembly.LoadFrom(args[0]);
        MethodInfo capture = host.GetType("Axon.FrameSheet", true).GetMethod("CaptureFull", Any);
        MethodInfo scale = host.GetType("Axon.Native", true).GetMethod("PrintScale", Any);
        Check(scale != null, "the host knows how far Windows stretches a window");
        if (scale != null)
        {
            Check((double)scale.Invoke(null, new object[] { 96u, 120u }) == 0.8 && (double)scale.Invoke(null, new object[] { 96u, 192u }) == 0.5, "a stretched window prints smaller than it shows");
            Check((double)scale.Invoke(null, new object[] { 144u, 144u }) == 1.0 && (double)scale.Invoke(null, new object[] { 0u, 144u }) == 1.0 && (double)scale.Invoke(null, new object[] { 96u, 0u }) == 1.0, "matching or unknown scaling prints at full size");
        }
        foreach (int awareness in new int[] { -1, -2, -4 })
        {
            Process target = Process.Start(new ProcessStartInfo(Assembly.GetExecutingAssembly().Location, "--target " + awareness) { UseShellExecute = false, RedirectStandardOutput = true });
            try
            {
            IntPtr h = new IntPtr(Int64.Parse(target.StandardOutput.ReadLine())); Thread.Sleep(500);
            RECT r; GetWindowRect(h, out r);
            string name = "awareness " + awareness + " (window dpi " + GetDpiForWindow(h) + ")";
            double[] open, openShot, covered, coveredShot;
            using (Bitmap b = (Bitmap)capture.Invoke(null, new object[] { h })) open = Marker(b);
            using (Bitmap b = Snapshot(host, h)) openShot = Marker(b);
            using (Form cover = new Form { FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.Manual, Bounds = Rectangle.FromLTRB(r.Left + 30, r.Top + 30, r.Right + 40, r.Bottom + 40), BackColor = Color.Red, TopMost = true, ShowInTaskbar = false })
            {
                cover.Show(); cover.BringToFront(); Application.DoEvents(); Thread.Sleep(400); Application.DoEvents();
                using (Bitmap b = (Bitmap)capture.Invoke(null, new object[] { h })) covered = b == null ? null : Marker(b);
                using (Bitmap b = Snapshot(host, h)) coveredShot = Marker(b);
            }
            Check(Same(open, covered), name + ": burst frame keeps its places when covered: " + Text(open) + " / " + Text(covered));
            Check(Same(openShot, coveredShot), name + ": snapshot keeps its places when covered: " + Text(openShot) + " / " + Text(coveredShot));
            }
            finally { try { target.Kill(); } catch { } }
        }
        return failures == 0 ? 0 : 1;
    }
}
