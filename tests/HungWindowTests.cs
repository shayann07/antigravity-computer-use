using System;
using System.Diagnostics;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

// Native.WindowHung on real windows of this process. Sends no input.
// - a live window is not hung;
// - a window whose thread is stuck is hung, and the check stays bounded;
// - a window Windows flags as hung whose thread answers within the
//   confirmation wait is not hung;
// - a game-style loop that only polls an empty queue with PeekMessage and
//   never retrieves a message is not hung.
class HungWindowTests {
    static MethodInfo hung;
    static bool Hung(IntPtr h) { return (bool)hung.Invoke(null, new object[] { h }); }
    [DllImport("user32.dll")] static extern bool IsHungAppWindow(IntPtr h);
    [StructLayout(LayoutKind.Sequential)] struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam, lParam; public uint time; public int x, y; }
    [DllImport("user32.dll")] static extern bool PeekMessage(out MSG msg, IntPtr h, uint min, uint max, uint remove);

    // A window on its own thread. The thread pumps, except while blocked.
    class Target {
        public IntPtr Handle; public Form Form; readonly ManualResetEventSlim made = new ManualResetEventSlim(false);
        public Target() {
            var thread = new Thread(delegate() {
                Form = new Form(); Form.ShowInTaskbar = false; Form.StartPosition = FormStartPosition.Manual; Form.Location = new System.Drawing.Point(-2000, -2000);
                Form.Show(); Handle = Form.Handle; made.Set(); Application.Run(Form);
            });
            thread.SetApartmentState(ApartmentState.STA); thread.IsBackground = true; thread.Start();
            if (!made.Wait(5000)) throw new Exception("test window was not created");
        }
        public volatile bool Released;
        // Blocks the window's thread, from inside its own message loop, until
        // released. Thread.Sleep does not pump (a managed wait on an STA thread would).
        public void Block() { Form.BeginInvoke((MethodInvoker)delegate { var t = Stopwatch.StartNew(); while (!Released && t.ElapsedMilliseconds < 30000) Thread.Sleep(10); }); }
        // Game-style loop: polls the empty queue without removing anything.
        public void Poll() {
            Form.BeginInvoke((MethodInvoker)delegate { MSG m; var t = Stopwatch.StartNew(); while (!Released && t.ElapsedMilliseconds < 30000) { PeekMessage(out m, IntPtr.Zero, 0, 0, 0); Thread.Sleep(16); } });
        }
    }

    static void WaitForFlag(IntPtr h, int ms, string what) {
        var since = Stopwatch.StartNew();
        while (!IsHungAppWindow(h) && since.ElapsedMilliseconds < ms) Thread.Sleep(50);
        if (!IsHungAppWindow(h)) throw new Exception("Windows never flagged " + what + "; cannot test");
    }

    static int Main(string[] args) {
        try {
            var host = Assembly.LoadFrom(args[0]);
            hung = host.GetType("Axon.Native", true).GetMethod("WindowHung", BindingFlags.Static | BindingFlags.NonPublic);
            if (hung == null) throw new Exception("WindowHung not found");

            var live = new Target();
            if (Hung(live.Handle)) throw new Exception("a live window counted as hung");

            var stuck = new Target(); stuck.Block();
            WaitForFlag(stuck.Handle, 9000, "the stuck window");
            var took = Stopwatch.StartNew();
            if (!Hung(stuck.Handle)) throw new Exception("a stuck window counted as live");
            if (took.ElapsedMilliseconds > 2000) throw new Exception("the hung check took " + took.ElapsedMilliseconds + " ms");
            stuck.Released = true;

            // Flagged, then released 150 ms after the check starts: inside the wait.
            var waking = new Target(); waking.Block();
            WaitForFlag(waking.Handle, 9000, "the blocked window");
            var timer = new System.Threading.Timer(delegate { waking.Released = true; }, null, 150, Timeout.Infinite);
            bool before = IsHungAppWindow(waking.Handle); var asked = Stopwatch.StartNew();
            bool wakingHung = Hung(waking.Handle);
            Console.WriteLine("waking: flagged before " + before + ", answer " + wakingHung + " after " + asked.ElapsedMilliseconds + " ms");
            if (wakingHung) throw new Exception("a flagged window that answered within the wait counted as hung");
            timer.Dispose();

            var polling = new Target(); polling.Poll();
            Thread.Sleep(6500);
            bool flagged = IsHungAppWindow(polling.Handle);
            if (Hung(polling.Handle)) throw new Exception("a window polling with PeekMessage counted as hung");
            polling.Released = true;
            Console.WriteLine("hung window checks passed (PeekMessage poll flagged by Windows: " + flagged + "); no input APIs used");
            return 0;
        } catch (Exception e) {
            Console.WriteLine("FAIL: " + (e is TargetInvocationException && e.InnerException != null ? e.InnerException : e));
            return 1;
        }
    }
}
