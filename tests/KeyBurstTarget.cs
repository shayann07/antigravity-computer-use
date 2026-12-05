using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Windows.Forms;

// A focusable window that records every key down and up with its scan code and
// a timestamp, so a timed key burst can be measured from the receiving side.
// Usage: KeyBurstTarget.exe <log file>. Close the window to end.
class KeyBurstTarget : Form {
    readonly Stopwatch clock = Stopwatch.StartNew();
    readonly StreamWriter log;
    KeyBurstTarget(string path) {
        Text = "Computer Use key burst test";
        Width = 420; Height = 200; KeyPreview = true;
        log = new StreamWriter(path, false, new UTF8Encoding(false)) { AutoFlush = true };
        Controls.Add(new Label { Text = "Key burst target: keys are logged with timing.", Dock = DockStyle.Fill });
    }
    protected override bool ProcessCmdKey(ref Message msg, Keys keyData) { return false; }
    protected override void WndProc(ref Message m) {
        const int WM_KEYDOWN = 0x100, WM_KEYUP = 0x101, WM_SYSKEYDOWN = 0x104, WM_SYSKEYUP = 0x105;
        if (m.Msg == WM_KEYDOWN || m.Msg == WM_KEYUP || m.Msg == WM_SYSKEYDOWN || m.Msg == WM_SYSKEYUP) {
            long lp = m.LParam.ToInt64();
            int scan = (int)((lp >> 16) & 0xFF);
            bool repeat = m.Msg == WM_KEYDOWN && ((lp >> 30) & 1) == 1;
            if (!repeat) {
                string kind = (m.Msg == WM_KEYDOWN || m.Msg == WM_SYSKEYDOWN) ? "down" : "up";
                log.WriteLine(clock.ElapsedMilliseconds + "," + kind + "," + ((Keys)m.WParam.ToInt32()) + "," + scan);
            }
        }
        base.WndProc(ref m);
    }
    protected override void OnFormClosed(FormClosedEventArgs e) { log.Dispose(); base.OnFormClosed(e); }
    [STAThread] static void Main(string[] args) { Application.Run(new KeyBurstTarget(args[0])); }
}
