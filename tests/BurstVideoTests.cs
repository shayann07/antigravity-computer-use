// Loads the built host and films a real window for about two seconds through
// the burst video recorder, then checks the MP4 on disk.
using System;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;

static class BurstVideoTests
{
    static int failures;
    static void Check(bool ok, string what) { if (!ok) { failures++; Console.WriteLine("FAIL " + what); } else Console.WriteLine("ok   " + what); }
    const BindingFlags Any = BindingFlags.Static | BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;
    [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);

    [STAThread]
    static int Main(string[] args)
    {
        SetProcessDPIAware();
        Assembly host = Assembly.LoadFrom(args[0]);
        string file = Path.Combine(args[1], "burst.mp4");
        if (File.Exists(file)) File.Delete(file);
        Type video = host.GetType("Axon.BurstVideo", true);
        MethodInfo fit = video.GetMethod("FitSize", Any);
        Size s = (Size)fit.Invoke(null, new object[] { 1921, 1081, 960 });
        Check(s.Width == 960 && s.Height % 2 == 0 && s.Height >= 538 && s.Height <= 542, "a large window is scaled to an even size within the width (" + s + ")");
        s = (Size)fit.Invoke(null, new object[] { 641, 401, 960 });
        Check(s.Width == 640 && s.Height == 400, "a small window keeps its size, rounded to even (" + s + ")");

        Form form = new Form { Text = "AGCU video test", Width = 640, Height = 400, StartPosition = FormStartPosition.Manual, Left = 80, Top = 80, BackColor = Color.Black, TopMost = true };
        Label tick = new Label { Text = "0", ForeColor = Color.White, BackColor = Color.Black, Font = new Font("Segoe UI", 28, FontStyle.Bold), AutoSize = true, Left = 20, Top = 20 };
        form.Controls.Add(tick);
        form.Show(); ShowWindow(form.Handle, 5); form.Activate();
        Application.DoEvents(); Thread.Sleep(300); Application.DoEvents();

        var clock = System.Diagnostics.Stopwatch.StartNew();
        object rec = Activator.CreateInstance(video, Any, null, new object[] { form.Handle, file, 15, 960, clock }, null);
        video.GetMethod("Start", Any).Invoke(rec, new object[] { 1500 });
        var until = clock.ElapsedMilliseconds + 2000;
        int n = 0;
        while (clock.ElapsedMilliseconds < until) { tick.Text = (n++).ToString(); Application.DoEvents(); Thread.Sleep(30); }
        bool ok = (bool)video.GetMethod("Stop", Any).Invoke(rec, null);
        string error = (string)video.GetField("Error", Any).GetValue(rec);
        if (error != null && error.Contains("Media Foundation")) { Console.WriteLine("SKIP " + error); return failures == 0 ? 0 : 1; }
        Check(ok && error == null, "the recorder finished without an error (" + error + ")");
        int frames = (int)video.GetField("Frames", Any).GetValue(rec);
        Check(frames >= 15 && frames <= 40, "about 15 frames a second were written (" + frames + ")");
        Check(File.Exists(file), "the MP4 exists");
        bool fromWindow = (bool)video.GetProperty("FromWindow", Any).GetValue(rec, null);
        Console.WriteLine("info capture " + (fromWindow ? "window" : "screen"));
        if (fromWindow)
        {
            // Read from the GPU, the recorder keeps up with 30 a second.
            string fast = Path.Combine(Path.GetDirectoryName(file), "burst-video-30.mp4");
            var clock30 = System.Diagnostics.Stopwatch.StartNew();
            object rec30 = Activator.CreateInstance(video, Any, null, new object[] { form.Handle, fast, 30, 960, clock30 }, null);
            video.GetMethod("Start", Any).Invoke(rec30, new object[] { 1500 });
            var until30 = clock30.ElapsedMilliseconds + 2000;
            while (clock30.ElapsedMilliseconds < until30) { tick.Text = (n++).ToString(); Application.DoEvents(); Thread.Sleep(30); }
            bool ok30 = (bool)video.GetMethod("Stop", Any).Invoke(rec30, null);
            int frames30 = (int)video.GetField("Frames", Any).GetValue(rec30);
            Check(ok30 && frames30 >= 45, "a window read from the GPU is filmed at close to 30 a second (" + frames30 + " frames in 2 s)");
            try { File.Delete(fast); } catch { }
        }
        if (File.Exists(file))
        {
            byte[] head = new byte[12];
            using (var fs = File.OpenRead(file)) { fs.Read(head, 0, 12); Check(fs.Length > 2000, "the MP4 has content (" + fs.Length + " bytes)"); }
            Check(System.Text.Encoding.ASCII.GetString(head, 4, 4) == "ftyp", "the file starts as an MP4");
        }
        int w = (int)video.GetField("Width", Any).GetValue(rec), h = (int)video.GetField("Height", Any).GetValue(rec);
        Check(w > 500 && w <= 960 && w % 2 == 0 && h % 2 == 0, "the video is the window's size, even on both sides (" + w + "x" + h + ")");

        // A window that goes away mid-recording ends with no partial file.
        string gone = Path.Combine(args[1], "gone.mp4");
        if (File.Exists(gone)) File.Delete(gone);
        object rec2 = Activator.CreateInstance(video, Any, null, new object[] { IntPtr.Zero, gone, 15, 960, clock }, null);
        video.GetMethod("Start", Any).Invoke(rec2, new object[] { 1500 });
        bool ok2 = (bool)video.GetMethod("Stop", Any).Invoke(rec2, null);
        Check(!ok2 && video.GetField("Error", Any).GetValue(rec2) != null && !File.Exists(gone), "no window means an error and no file");
        form.Close();
        Console.WriteLine(failures == 0 ? "ALL PASS" : failures + " FAILED");
        return failures == 0 ? 0 : 1;
    }
}
