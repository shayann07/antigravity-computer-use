using System; using System.Collections.Generic; using System.Diagnostics; using System.IO; using System.Reflection; using System.Threading;
// #212: a window whose message loop answers while its accessibility is stuck
// is still captured and read as an image-only snapshot, instead of being
// refused as not responding. Drives BusyAccessibilityTarget; sends no input.
class BusyAccessibilityTests {
  static MethodInfo dispatch;
  static object Call(string op, Dictionary<string,object> a) {
    try { return dispatch.Invoke(null, new object[]{op,a}); }
    catch (TargetInvocationException e) { var x=e.InnerException; var f=x.GetType().GetField("Code"); throw new Exception(op+" refused: "+(f!=null?f.GetValue(x):x.GetType().Name)+": "+x.Message); }
  }
  static object Get(Dictionary<string,object> d, string k) { object v; return d.TryGetValue(k, out v) ? v : null; }
  static void Check(bool ok, string what) { if (!ok) throw new Exception(what); }
  static int Main(string[] args) {
    Process p = null; string flag = args[1];
    try {
      dispatch = Assembly.LoadFrom(args[0]).GetType("Axon.Program",true).GetMethod("Dispatch",BindingFlags.Static|BindingFlags.NonPublic);
      File.WriteAllText(flag,"stuck");
      p = Process.Start(new ProcessStartInfo(args[2],"\""+flag+"\""){UseShellExecute=false});
      long hwnd=0; for(int i=0;i<100&&hwnd==0;i++){Thread.Sleep(100);p.Refresh();hwnd=(long)p.MainWindowHandle;}
      Check(hwnd!=0,"the target window never appeared");
      Thread.Sleep(500);
      var a = new Dictionary<string,object>{{"hwnd",hwnd},{"time_budget_ms",1500}};
      var first = (Dictionary<string,object>)Call("snapshot",a);
      // The first read either times out inside the walk (the #212 report) or
      // never gets an answer at all; both leave the window latched.
      Check(Equals(Get(first,"fetch_timeout"),true) && Equals(Get(first,"truncated"),true),"the first snapshot did not report the timed-out read");
      Check(((string)first["title"]).StartsWith("AGCU Busy Target"),"the first snapshot lost the title");
      var clock = Stopwatch.StartNew();
      var second = (Dictionary<string,object>)Call("snapshot",a);
      Check(Equals(Get(second,"accessibility_busy"),true) && Equals(Get(second,"node_count"),0),"the second snapshot was not image-only and busy");
      Check(clock.ElapsedMilliseconds < 1000,"the second snapshot asked the stuck app again ("+clock.ElapsedMilliseconds+" ms)");
      var shot = (Dictionary<string,object>)Call("screenshot",new Dictionary<string,object>{{"hwnd",hwnd},{"max_width",200}});
      Check(Convert.ToInt32(shot["width"])>0,"the busy window was not captured");
      Call("luma",new Dictionary<string,object>{{"hwnd",hwnd}});
      // #224: focus and close_window find a busy window by its handle alone.
      var lookup = dispatch.DeclaringType.GetMethod("WindowAndTitle",BindingFlags.Static|BindingFlags.NonPublic);
      Check(lookup!=null,"the host has no handle-only window lookup for focus and close_window");
      var lookupArgs = new object[]{new Dictionary<string,object>{{"hwnd",hwnd}},null};
      clock.Restart();
      try { lookup.Invoke(null,lookupArgs); } catch (TargetInvocationException e) { throw new Exception("window lookup refused: "+e.InnerException.Message); }
      Check(clock.ElapsedMilliseconds < 1000,"the window lookup asked the stuck app ("+clock.ElapsedMilliseconds+" ms)");
      Check(((string)lookupArgs[1]).StartsWith("AGCU Busy Target"),"the window lookup lost the title");
      Check(!p.HasExited && p.Responding,"the target stopped responding");
      File.Delete(flag);
      Dictionary<string,object> after = null;
      for (int i=0;i<40;i++) { Thread.Sleep(100); after=(Dictionary<string,object>)Call("snapshot",a); if (!after.ContainsKey("accessibility_busy")) break; }
      Check(!after.ContainsKey("accessibility_busy") && Convert.ToInt32(after["node_count"])>0,"the tree did not come back once the app answered");
      Console.WriteLine("busy window: image-only snapshot, capture, luma and window lookup passed; tree back with "+after["node_count"]+" nodes; no input sent");
      return 0;
    } catch (Exception e) { Console.WriteLine("FAIL: "+e.Message); return 1; }
    finally { try { File.Delete(flag); } catch {} try { if (p!=null && !p.HasExited) { p.Kill(); p.WaitForExit(5000); } } catch {} }
  }
}
