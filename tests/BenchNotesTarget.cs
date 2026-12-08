// Bench Notes: the fixed app the timing harness drives. A fresh process per
// take, no saved state. Usage: BenchNotesTarget.exe <output folder>
// Prints {"hwnd":N,"pid":N} once the window is shown. Save writes the Notes
// text as UTF-8 (no BOM) to <output folder>\<file name>; only a plain .txt name
// is accepted, so the app cannot write anywhere else.
using System;
using System.Drawing;
using System.IO;
using System.Text;
using System.Windows.Forms;

static class BenchNotesTarget
{
    [STAThread]
    static int Main(string[] args)
    {
        if (args.Length != 1 || !Directory.Exists(args[0])) { Console.Error.WriteLine("Usage: BenchNotesTarget.exe <existing output folder>"); return 2; }
        string folder = Path.GetFullPath(args[0]);
        Application.EnableVisualStyles();
        var form = new Form { Text = "Bench Notes", ClientSize = new Size(520, 400), StartPosition = FormStartPosition.CenterScreen };
        var notesLabel = new Label { Text = "Notes", Location = new Point(12, 12), AutoSize = true };
        var notes = new TextBox { Multiline = true, ScrollBars = ScrollBars.Vertical, Location = new Point(12, 34), Size = new Size(496, 230), AccessibleName = "Notes", AcceptsReturn = true };
        var nameLabel = new Label { Text = "File name", Location = new Point(12, 280), AutoSize = true };
        var name = new TextBox { Location = new Point(12, 302), Size = new Size(300, 24), AccessibleName = "File name" };
        var save = new Button { Text = "Save", Location = new Point(324, 300), Size = new Size(90, 28), AccessibleName = "Save" };
        var status = new Label { Text = "Not saved", Location = new Point(12, 345), AutoSize = true, AccessibleName = "Status" };
        save.Click += (s, e) =>
        {
            string file = name.Text.Trim();
            if (file.Length == 0 || file.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 || !file.EndsWith(".txt", StringComparison.OrdinalIgnoreCase))
            { status.Text = "Enter a plain file name ending in .txt"; return; }
            try { File.WriteAllText(Path.Combine(folder, file), notes.Text, new UTF8Encoding(false)); status.Text = "Saved " + file; }
            catch (Exception ex) { status.Text = "Could not save: " + ex.Message; }
        };
        form.Controls.AddRange(new Control[] { notesLabel, notes, nameLabel, name, save, status });
        form.Shown += (s, e) => { Console.WriteLine("{\"hwnd\":" + form.Handle.ToInt64() + ",\"pid\":" + System.Diagnostics.Process.GetCurrentProcess().Id + "}"); Console.Out.Flush(); };
        Application.Run(form);
        return 0;
    }
}
