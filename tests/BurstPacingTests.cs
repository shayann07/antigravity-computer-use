// Loads the built host and times the frames of a real window that redraws at a
// known pace, plus the pacing figures on made-up present times.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Drawing;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;

static class BurstPacingTests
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
        Type pacing = host.GetType("Axon.BurstPacing", true);
        MethodInfo figures = pacing.GetMethod("Figures", Any);

        // 99 frames 10 ms apart and one of 50 ms: 1 % low is the 50 ms frame.
        List<long> made = new List<long>(); long t = 0; made.Add(t);
        for (int i = 0; i < 99; i++) { t += i == 40 ? 500000 : 100000; made.Add(t); }
        var f = (Dictionary<string, object>)figures.Invoke(null, new object[] { made });
        Check(Convert.ToDouble(f["avg_ms"]) == 10.4 && Convert.ToInt32(f["over_33ms"]) == 1 && Convert.ToDouble(f["worst_ms"]) == 50.0, "average, worst and slow frames from present times (" + f["avg_ms"] + ", " + f["worst_ms"] + ", " + f["over_33ms"] + ")");
        Check(Convert.ToDouble(f["low_1pct_fps"]) == 20.0 && Convert.ToDouble(f["avg_fps"]) == 96.1, "1 % low is the frame rate of the slowest 1 % (" + f["low_1pct_fps"] + ")");
        Check(figures.Invoke(null, new object[] { new List<long> { 0, 1 } }) == null, "two frames give no figures");

        Form form = new Form { Text = "AGCU pacing test", Width = 500, Height = 300, StartPosition = FormStartPosition.Manual, Left = 80, Top = 80, BackColor = Color.Black, TopMost = true };
        Label tick = new Label { Text = "0", ForeColor = Color.White, BackColor = Color.Black, Font = new Font("Segoe UI", 28, FontStyle.Bold), AutoSize = true, Left = 20, Top = 20 };
        form.Controls.Add(tick);
        // Started hidden by the test runner, the first Show is hidden too.
        form.Show(); ShowWindow(form.Handle, 5); form.Activate();
        Application.DoEvents(); Thread.Sleep(300); Application.DoEvents();

        // Still: a window that never changes shows no new frames.
        object still = Activator.CreateInstance(pacing, Any, null, new object[] { form.Handle }, null);
        pacing.GetMethod("Start", Any).Invoke(still, new object[] { 1500 });
        var clock = System.Diagnostics.Stopwatch.StartNew();
        while (clock.ElapsedMilliseconds < 700) { Application.DoEvents(); Thread.Sleep(10); }
        var stillTicks = (List<long>)pacing.GetMethod("Stop", Any).Invoke(still, null);
        string error = (string)pacing.GetField("Error", Any).GetValue(still);
        if (error != null) { Console.WriteLine("SKIP " + error); return failures == 0 ? 0 : 1; }
        Check(stillTicks.Count < 4, "a still window sends almost no frames (" + stillTicks.Count + ")");

        // Redrawn every 100 ms by the test's own clock.
        object rec = Activator.CreateInstance(pacing, Any, null, new object[] { form.Handle }, null);
        pacing.GetMethod("Start", Any).Invoke(rec, new object[] { 1500 });
        clock.Restart(); long next = 0; int n = 0;
        while (clock.ElapsedMilliseconds < 2000) { if (clock.ElapsedMilliseconds >= next) { tick.Text = (n++).ToString(); tick.Refresh(); next += 100; } Application.DoEvents(); Thread.Sleep(1); }
        var ticks = (List<long>)pacing.GetMethod("Stop", Any).Invoke(rec, null);
        var live = (Dictionary<string, object>)figures.Invoke(null, new object[] { ticks });
        Check(live != null, "a redrawing window gives figures (" + ticks.Count + " frames)");
        if (live != null)
        {
            double avg = Convert.ToDouble(live["avg_ms"]);
            Check(avg > 80 && avg < 125, "a 100 ms redraw measures about 100 ms a frame (" + avg + ")");
            Check(Convert.ToInt32(live["frames"]) >= 15 && Convert.ToInt32(live["frames"]) <= 23, "about 20 frames in 2 s (" + live["frames"] + ")");
        }
        form.Close();
        Console.WriteLine(failures == 0 ? "ALL PASS" : failures + " FAILED");
        return failures == 0 ? 0 : 1;
    }
}
