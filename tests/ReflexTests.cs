using System;using System.Collections.Generic;using System.Drawing;using System.Reflection;
// The reflex runner with synthetic frames, a fake clock and recorded keys.
static class ReflexTests {
 static Assembly host;
 static object Call(string type,string name,params object[] args){var m=host.GetType("Axon."+type,true).GetMethod(name,BindingFlags.Static|BindingFlags.NonPublic);try{return m.Invoke(null,args);}catch(TargetInvocationException e){throw e.InnerException;}}
 static ushort Vk(string k){var map=new Dictionary<string,ushort>{{"w",0x57},{"a",0x41},{"d",0x44},{"space",0x20},{"esc",0x1B},{"ctrl",0x11}};return map[k];}
 static Bitmap Frame(bool brightLeft){var b=new Bitmap(200,100);using(var g=Graphics.FromImage(b)){g.Clear(Color.Black);g.FillRectangle(Brushes.White,brightLeft?0:120,0,80,100);}return b;}
 static Dictionary<string,object> R(string metric,string op,double v,string action,string key,int ms){return new Dictionary<string,object>{{"region",new object[]{0.0,0.0,1.0,1.0}},{"metric",metric},{"op",op},{"value",v},{"action",action},{"key",key},{"ms",ms}};}
 static int Main(string[] args){try{
  host=Assembly.LoadFrom(args[0]);
  Func<string,ushort> vk=Vk;
  var ruleType=host.GetType("Axon.ReflexRule",true);
  Func<Dictionary<string,object>,object> rule=d=>Call("ReflexPolicy","Rule",d,vk);
  foreach(var bad in new[]{R("mean","=",0.5,"tap","d",80),R("speed",">",0.5,"tap","d",80),R("mean",">",1.5,"tap","d",80),R("mean",">",0.5,"press","d",80),R("mean",">",0.5,"tap","esc",80),R("mean",">",0.5,"tap","d",5),R("mean",">",0.5,"tap","w+d",80)}){
   bool refused=false;try{rule(bad);}catch(Exception e){refused=e.GetType().Name=="AxonError";}if(!refused)throw new Exception("accepted a bad rule "+bad["metric"]+bad["op"]+bad["action"]+bad["key"]);}
  // Lane keeping: bright on the left means drifting; tap d for 80 ms.
  var times=new List<long>();long clock=0;string fence=null;bool front=true;var log=new List<string>();int frameNo=0;Func<int,bool> leftAt=i=>i>=3&&i<6;
  Func<Bitmap> cap=()=>Frame(leftAt(frameNo++));
  Func<object> make=()=>Activator.CreateInstance(host.GetType("Axon.ReflexRunner",true),BindingFlags.Instance|BindingFlags.NonPublic,null,new object[]{cap,(Action<ushort>)(k=>{log.Add("down "+k.ToString("x2"));times.Add(clock);}),(Action<ushort>)(k=>{log.Add("up "+k.ToString("x2"));times.Add(clock);}),(Func<string>)(()=>fence),(Func<bool>)(()=>front),(Func<long>)(()=>clock),(Action<int>)(ms=>clock+=ms)},null);
  var listType=typeof(List<>).MakeGenericType(ruleType);
  Func<object[],object> rules=items=>{var l=Activator.CreateInstance(listType);foreach(var it in items)listType.GetMethod("Add").Invoke(l,new[]{it});return l;};
  var runM=host.GetType("Axon.ReflexRunner",true).GetMethod("Run",BindingFlags.Instance|BindingFlags.NonPublic);
  Func<object,object,HashSet<ushort>,long,int,Dictionary<string,object>> run=(r,rs,b,ms,hz)=>{try{return (Dictionary<string,object>)runM.Invoke(r,new object[]{rs,b,ms,hz});}catch(TargetInvocationException e){throw e.InnerException;}};
  var res=run(make(),rules(new[]{rule(R("mean_x","<",0.45,"tap","d",80))}),new HashSet<ushort>{0x57},1000,10);
  string all=string.Join(";",log);
  if(log[0]!="down 57")throw new Exception("base key not first: "+all);
  if(!all.Contains("down 44")||!all.Contains("up 44"))throw new Exception("no d tap: "+all);
  if(log[log.Count-1]!="up 57")throw new Exception("base key not lifted last: "+all);
  int downs=0,ups=0;foreach(var l in log){if(l.StartsWith("down"))downs++;else ups++;}if(downs!=ups)throw new Exception("unbalanced keys: "+all);
  if((string)res["ended"]!="deadline")throw new Exception("ended "+res["ended"]);
  int dn=log.IndexOf("down 44"),upi=log.IndexOf("up 44");if(times[upi]-times[dn]!=80)throw new Exception("tap lasted "+(times[upi]-times[dn])+" ms, not 80");
  // Stop, focus loss and failing captures each end the run with keys lifted.
  foreach(var c in new[]{"stop","focus","capture"}){
   clock=0;log.Clear();frameNo=0;fence=null;front=true;
   cap=c=="capture"?(Func<Bitmap>)(()=>null):(()=>Frame(leftAt(frameNo++)));
   var r=make();int tick=0;Func<string> f=()=>(c=="stop"&&++tick>3)?"control_stopped":null;
   host.GetType("Axon.ReflexRunner",true).GetField("fence",BindingFlags.Instance|BindingFlags.NonPublic).SetValue(r,f);
   if(c=="focus")front=false;
   var o=run(r,rules(new[]{rule(R("mean",">",0.1,"hold","a",80))}),new HashSet<ushort>{0x57},5000,10);
   string want=c=="stop"?"stopped":c=="focus"?"focus_lost":"capture_failed";
   if((string)o["ended"]!=want)throw new Exception(c+": ended "+o["ended"]);
   int d=0,u=0;foreach(var l in log){if(l.StartsWith("down"))d++;else u++;}if(d!=u)throw new Exception(c+": keys left down "+string.Join(";",log));
  }
  Console.WriteLine("PASS reflex rules, lane keeping, and every ending lifts its keys");return 0;
 }catch(Exception e){Console.Error.WriteLine(e);return 1;}}
}
