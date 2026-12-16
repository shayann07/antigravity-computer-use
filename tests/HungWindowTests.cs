using System;
using System.Diagnostics;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;

// Native.WindowHung on real windows of this process: a live window, a window
// whose thread is stuck, and a window Windows flags as hung whose thread then
// answers within the confirmation wait (#202: an idle game that still renders).
// Sends no input.
class HungWindowTests {
    static MethodInfo hung;
    static bool Hung(IntPtr h) { return (bool)hung.Invoke(null, new object[] { h }); }
    [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool IsHungAppWindow(IntPtr h);

    // A window on its own thread. The thread pumps, except during block().
    class Target {
        public IntPtr Handle; public Form Form; Thread thread; readonly ManualResetEventSlim made = new ManualResetEventSlim(false);
        public Target() {
            thread = new Thread(delegate() {
                Form = new Form(); Form.ShowInTaskbar = false; Form.StartPosition = FormStartPosition.Manual; Form.Location = new System.Drawing.Point(-2000, -2000);
                Form.Show(); Handle = Form.Handle; made.Set(); Application.Run(Form);
            });
            thread.SetApartmentState(ApartmentState.STA); thread.IsBackground = true; thread.Start();
            if (!made.Wait(5000)) throw new Exception("test window was not created");
        }
        // Blocks the window's thread for ms, from inside its own message loop.
        public void Block(int ms) { Form.BeginInvoke((MethodInvoker)delegate { Thread.Sleep(ms); }); }
        public void Close() { try { Form.BeginInvoke((MethodInvoker)delegate { Form.Close(); }); } catch { } }
    }

    static int Main(string[] args) {
        try {
            var host = Assembly.LoadFrom(args[0]);
            hung = host.GetType("Axon.Native", true).GetMethod("WindowHung", BindingFlags.Static | BindingFlags.NonPublic);
            if (hung == null) throw new Exception("WindowHung not found");

            var live = new Target();
            if (Hung(live.Handle)) throw new Exception("a live window counted as hung");
            live.Close();

            // Stuck for good: Windows flags it after about 5 s, and the
            // confirmation wait does not change the answer.
            var stuck = new Target(); stuck.Block(12000);
            var flagged = Stopwatch.StartNew();
            while (!IsHungAppWindow(stuck.Handle) && flagged.ElapsedMilliseconds < 9000) Thread.Sleep(100);
            if (!IsHungAppWindow(stuck.Handle)) throw new Exception("Windows never flagged the stuck window; cannot test");
            var took = Stopwatch.StartNew();
            if (!Hung(stuck.Handle)) throw new Exception("a stuck window counted as live");
            if (took.ElapsedMilliseconds > 2000) throw new Exception("the hung check took " + took.ElapsedMilliseconds + " ms");

            // Flagged, then answers within the confirmation wait: not hung.
            var waking = new Target(); waking.Block(7000);
            var since = Stopwatch.StartNew();
            while (!IsHungAppWindow(waking.Handle) && since.ElapsedMilliseconds < 6900) Thread.Sleep(50);
            if (!IsHungAppWindow(waking.Handle)) throw new Exception("Windows never flagged the blocked window; cannot test");
            // Ask shortly before the thread wakes, so the answer comes inside the wait.
            while (since.ElapsedMilliseconds < 6800) Thread.Sleep(10);
            if (!IsHungAppWindow(waking.Handle)) throw new Exception("the hung flag cleared before the check");
            if (Hung(waking.Handle)) throw new Exception("a flagged window that answered within the wait counted as hung");
            waking.Close();
            Console.WriteLine("hung window checks passed; no input APIs used");
            return 0;
        } catch (Exception e) {
            Console.WriteLine("FAIL: " + (e is TargetInvocationException && e.InnerException != null ? e.InnerException : e));
            return 1;
        }
    }
}
