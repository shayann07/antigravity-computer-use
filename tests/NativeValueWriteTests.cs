using System;
using System.Collections.Generic;
using System.Reflection;

// Invoke the actual native dispatch policy without opening a window or sending input.
class NativeValueWriteTests {
    static MethodInfo method;
    static void Require(bool value, string message) { if (!value) throw new Exception(message); }
    static string Code(Exception error) {
        var inner = error is TargetInvocationException ? error.InnerException : error;
        var field = inner.GetType().GetField("Code", BindingFlags.Public | BindingFlags.Instance);
        return field == null ? null : (string)field.GetValue(inner);
    }
    static Dictionary<string, object> Run(Action write, Func<string> read, Action guard, Action delay) {
        return (Dictionary<string, object>)method.Invoke(null, new object[] {write, read, guard, delay, "new"});
    }
    static void Uncertain(Action write, Func<string> read, Action guard, Action delay) {
        try { Run(write, read, guard, delay); throw new Exception("expected uncertainty"); }
        catch (TargetInvocationException error) { Require(Code(error)=="input_outcome_unknown", "expected unknown input outcome"); }
    }
    // Read-back after a paste, with the editor replaced by a list of reads.
    static string Paste(MethodInfo wait, string before, string text, bool paste, params string[] reads) {
        int next=0; Func<string> read=()=>reads[Math.Min(next++,reads.Length-1)];
        var call=new object[]{read,before,text,paste,false};
        try { bool ok=(bool)wait.Invoke(null,call); return !ok ? "unverified" : (bool)call[4] ? "reformatted" : "exact"; }
        catch (TargetInvocationException error) { Require(Code(error)=="input_outcome_unknown","unexpected paste error"); return "unknown"; }
    }
    static void PasteReadBack(Type program) {
        var wait=program.GetMethod("WaitForTextEdit",BindingFlags.NonPublic|BindingFlags.Static);
        var wrong=new List<string>();
        // An unknown outcome takes the full wait, so the cases run side by side.
        var cases=new List<System.Threading.Thread>();
        Action<string,string,Func<string>> same=(name,expected,run)=>{
            var thread=new System.Threading.Thread(()=>{
                string actual; try { actual=run(); } catch(Exception error) { actual=error.ToString(); }
                if(expected!=actual) lock(wrong) wrong.Add(name+": expected "+expected+", got "+actual);
            });
            cases.Add(thread); thread.Start();
        };
        // Landed, with breaks or spaces rewritten by the editor.
        same("one-line field drops the final break","reformatted",()=>Paste(wait,"","hello world\n",true,"hello world"));
        same("same, between existing text","reformatted",()=>Paste(wait,"[]","hello\r\n",true,"[hello]"));
        same("blank line stored as one break","reformatted",()=>Paste(wait,"","one\n\ntwo",true,"one\ntwo"));
        same("break stored as two","reformatted",()=>Paste(wait,"","one\ntwo",true,"one\n\ntwo\n"));
        same("paragraph and line separators","reformatted",()=>Paste(wait,"","one\ntwo\nthree",true,"one\u2029two\vthree"));
        same("non-breaking spaces","reformatted",()=>Paste(wait,"","a  b",true,"a \u00A0b"));
        same("one unreadable read","exact",()=>Paste(wait,"","post",true,null,"post"));
        same("exact text","exact",()=>Paste(wait,"","one\r\ntwo",true,"one\ntwo"));
        same("no readable text before","unverified",()=>Paste(wait,null,"post",true,"post"));
        // Not landed, or not provably so.
        same("unchanged","unknown",()=>Paste(wait,"old","new\n",true,"old"));
        same("unchanged, already holding the text","unknown",()=>Paste(wait,"new","new\n",true,"new"));
        same("only a final break added","unknown",()=>Paste(wait,"new","new",true,"new\n"));
        same("only spaces rewritten","unknown",()=>Paste(wait,"a b","b\n",true,"a\u00A0b"));
        same("first line only","unknown",()=>Paste(wait,"","one\ntwo",true,"one"));
        same("last line only","unknown",()=>Paste(wait,"","one\ntwo\n",true,"two"));
        same("middle missing","unknown",()=>Paste(wait,"","one\n\ntwo\n\nthree",true,"one\nthree"));
        same("cut mid-word","unknown",()=>Paste(wait,"","hello world\n",true,"hello wor"));
        same("reordered lines","unknown",()=>Paste(wait,"","one\n\ntwo",true,"two\none"));
        same("words joined","unknown",()=>Paste(wait,"","one\ntwo",true,"onetwo"));
        same("other text changed too","unknown",()=>Paste(wait,"head tail","new\n",true,"HEAD newtail"));
        same("other text pasted","unknown",()=>Paste(wait,"","one\n",true,"clipboard"));
        same("only breaks sent","unknown",()=>Paste(wait,"a","\n\n",true,"b"));
        same("unreadable afterwards","unknown",()=>Paste(wait,"","post",true,new string[]{null}));
        // Typed text may still be arriving: its missing break stays unknown.
        same("typed final break missing","unknown",()=>Paste(wait,"","hello\n",false,"hello"));
        foreach(var thread in cases) thread.Join();
        Require(wrong.Count==0,string.Join("\n",wrong.ToArray()));
    }
    static int Main(string[] args) {
        try {
            var a=Assembly.LoadFrom(args[0]);
            method=a.GetType("Axon.Program",true).GetMethod("WriteValuePattern",BindingFlags.NonPublic|BindingFlags.Static);
            var verify=a.GetType("Axon.Program",true).GetMethod("ConfirmsTextEdit",BindingFlags.NonPublic|BindingFlags.Static);
            Func<string,string,string,bool> confirmed=(before,after,text)=>(bool)verify.Invoke(null,new object[]{before,after,text});
            Require(confirmed("", "post", "post") && confirmed("ac","abc","b"),"inserted text was not confirmed");
            Require(confirmed("aOLDc","aNEWc","NEW"),"selection replacement was not confirmed");
            Require(!confirmed("","","post") && !confirmed(null,"post","post"),"unreadable or empty editor confirmed a write");
            Require(!confirmed("post xxx","post yyy","post") && !confirmed("","po","post"),"unrelated or partial change confirmed a write");
            Require(confirmed("about:blank","github.com","githu") && confirmed("","github.com","githu"),"typed text followed by a completion was not confirmed");
            Require(!confirmed("","Draft","Draft check") && !confirmed("abc","abXYZ","XYZW"),"partial delivery with extra text confirmed a write");
            PasteReadBack(a.GetType("Axon.Program",true));
            int writes=0; string value="old";
            var exact=Run(()=>{writes++;value="new";},()=>value,()=>{},()=>{});
            Require(writes==1 && (string)exact["value"]=="new", "exact value was not confirmed");
            writes=0;value="old";
            var normal=Run(()=>{writes++;value="NEW";},()=>value,()=>{},()=>{});
            Require(writes==1 && (bool)normal["normalised_by_app"], "normalised value was not reported");
            writes=0;value="old";
            Uncertain(()=>{writes++;value="new";throw new Exception("failed after dispatch");},()=>value,()=>{},()=>{});
            Require(writes==1 && value=="new", "setter failure was repeated or effect was lost");
            writes=0;value="old";
            Uncertain(()=>{writes++;},()=>value,()=>{},()=>{});
            Require(writes==1, "unconfirmed write was repeated");
            writes=0;
            Uncertain(()=>{writes++;},()=>{throw new Exception("unreadable");},()=>{},()=>{});
            Require(writes==1, "unreadable provider write was repeated");
            Console.WriteLine("PASS native value dispatch and uncertain outcomes; no input APIs used");return 0;
        } catch(Exception error) { Console.Error.WriteLine(error);return 1; }
    }
}
