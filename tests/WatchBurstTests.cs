// Loads the built host and checks the watch op's refusals: a watch takes no
// input arguments and needs a window. A valid watch reaches the Stop guard.
using System;
using System.Collections.Generic;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;

static class WatchBurstTests
{
    static int failures;
    static void Check(bool ok, string what) { if (!ok) { failures++; Console.WriteLine("FAIL " + what); } else Console.WriteLine("ok   " + what); }
    const BindingFlags Any = BindingFlags.Static | BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;

    [STAThread]
    static int Main(string[] args)
    {
        Assembly host = Assembly.LoadFrom(args[0]);
        MethodInfo dispatch = host.GetType("Axon.Program", true).GetMethod("Dispatch", Any);
        Func<string, Dictionary<string, object>, string> fails = (op, a) =>
        {
            try { dispatch.Invoke(null, new object[] { op, a }); return "no error"; }
            catch (TargetInvocationException e)
            {
                FieldInfo code = e.InnerException.GetType().GetField("Code", Any);
                return (code != null ? Convert.ToString(code.GetValue(e.InnerException)) : e.InnerException.GetType().Name) + ": " + e.InnerException.Message;
            }
        };

        Form target = new Form { Text = "AGCU watch target", Width = 320, Height = 200, StartPosition = FormStartPosition.Manual, Left = 40, Top = 40, ShowInTaskbar = false };
        Form front = new Form { Text = "AGCU watch front", Width = 320, Height = 200, StartPosition = FormStartPosition.Manual, Left = 400, Top = 40, ShowInTaskbar = false };
        target.Show(); front.Show(); front.Activate();
        Application.DoEvents(); Thread.Sleep(300); Application.DoEvents();
        long hwnd = target.Handle.ToInt64();

        foreach (string k in new[] { "keys", "first", "then", "hold_after_ms" })
        {
            var a = new Dictionary<string, object> { { "hwnd", hwnd }, { "ms", 1000 }, { k, k == "hold_after_ms" ? (object)500 : "w:100" } };
            string got = fails("watch_burst", a);
            Check(got.StartsWith("bad_arguments") && got.Contains("sends no input") && got.Contains("Nothing was recorded"), "a watch refuses " + k + " (" + got + ")");
        }
        string noWindow = fails("watch_burst", new Dictionary<string, object> { { "ms", 1000 } });
        Check(noWindow.StartsWith("bad_arguments"), "a watch needs a window (" + noWindow + ")");

        // Outside the controller there is no guard file, so a valid watch ends
        // at the native Stop guard; it is never refused as bad arguments.
        string watched = fails("watch_burst", new Dictionary<string, object> { { "hwnd", hwnd }, { "ms", 1000 }, { "frames", 4 } });
        Check(watched.StartsWith("no_native_guard"), "a valid watch reaches the Stop guard (" + watched + ")");

        target.Close(); front.Close();
        Console.WriteLine(failures == 0 ? "ALL PASS" : failures + " FAILED");
        return failures == 0 ? 0 : 1;
    }
}
