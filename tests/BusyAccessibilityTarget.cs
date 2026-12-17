// Owned fault-injection target for #212 (tests/native-busy-accessibility.test.mjs): the window keeps answering sent
// messages (WM_NULL, WM_GETTEXT) while its accessibility read is stuck,
// as long as the flag file next to the exe exists.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Automation.Peers;
using System.Windows.Interop;

public sealed class BusyWindow : Window {
    public static string Flag;
    protected override AutomationPeer OnCreateAutomationPeer() { return new BusyPeer(this); }
}

public sealed class BusyPeer : WindowAutomationPeer {
    [StructLayout(LayoutKind.Sequential)] struct MSG { public IntPtr h; public uint m; public IntPtr w, l; public uint t; public int x, y; }
    [DllImport("user32.dll")] static extern bool PeekMessage(out MSG m, IntPtr h, uint a, uint b, uint flags);
    public BusyPeer(Window w) : base(w) {}
    protected override List<AutomationPeer> GetChildrenCore() {
        // PM_NOREMOVE | PM_QS_SENDMESSAGE: answer sent messages only.
        MSG m;
        while (File.Exists(BusyWindow.Flag)) { PeekMessage(out m, IntPtr.Zero, 0, 0, 0x0000 | (0x0040 << 16)); System.Threading.Thread.Sleep(5); }
        return base.GetChildrenCore();
    }
}

public static class BusyTarget {
    [STAThread] public static void Main(string[] args) {
        BusyWindow.Flag = args.Length > 0 ? args[0] : Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "stuck.flag");
        var app = new Application();
        var stack = new StackPanel { Margin = new Thickness(24) };
        stack.Children.Add(new TextBlock { Text = "Busy accessibility target (#212)", FontSize = 22 });
        stack.Children.Add(new Button { Content = "Draw", Height = 48, FontSize = 18, Margin = new Thickness(0, 16, 0, 0) });
        var w = new BusyWindow { Title = "AGCU Busy Target " + Process.GetCurrentProcess().Id, Width = 420, Height = 240, Content = stack, WindowStartupLocation = WindowStartupLocation.Manual, Left = SystemParameters.WorkArea.Right - 440, Top = SystemParameters.WorkArea.Bottom - 260, ShowActivated = false };
        w.Loaded += delegate { Console.WriteLine("{\"hwnd\":" + new WindowInteropHelper(w).Handle.ToInt64() + ",\"pid\":" + Process.GetCurrentProcess().Id + "}"); Console.Out.Flush(); };
        app.Run(w);
    }
}
