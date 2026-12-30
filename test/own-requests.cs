using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Web.WebView2.WinForms;
using ShepherdPDF;

/* Who may ask this app's engine for anything, and where its window stands when it is maximised.
 * Run it with test/run.ps1. It never touches the user's data: Program.DataDir and Program.AppDir are pointed at a scratch
 * folder first. The window part runs on a Windows desktop of its own that is never shown.
 *
 * The routes are read out of native/Server.cs, so a route added later is held to the same rule without anyone remembering. */
static class OwnRequestsTest
{
    static int pass; static readonly List<string> failures = new List<string>();
    static string work, books, other, mine, theirs; static int port;

    static void Check(string name, object got, object want)
    {
        string g = Convert.ToString(got), w = Convert.ToString(want);
        if (g == w) pass++; else failures.Add(name + "\n        got " + g + ", want " + w);
    }

    static LocalServer NewServer(string file) { return new LocalServer(file); }

    // ---- one request, sent as bytes, so that nothing adds a header behind the test's back ----
    class Answer { public int Status; public string Head = "", Body = ""; }

    static Answer Ask(string method, string target, string[] headers, string body, bool cutShort)
    {
        Answer a = new Answer();
        try
        {
            using (TcpClient c = new TcpClient("127.0.0.1", port))
            {
                c.ReceiveTimeout = 8000; NetworkStream s = c.GetStream();
                StringBuilder q = new StringBuilder(method + " " + target + " HTTP/1.1\r\n");
                foreach (string h in headers) q.Append(h).Append("\r\n");
                if (body != null && !headers.Any(h => h.StartsWith("Content-Length"))) q.Append("Content-Length: ").Append(Encoding.UTF8.GetByteCount(body)).Append("\r\n");
                q.Append("\r\n").Append(body ?? "");
                byte[] b = Encoding.UTF8.GetBytes(q.ToString()); s.Write(b, 0, b.Length);
                if (cutShort) c.Client.Shutdown(SocketShutdown.Send);
                MemoryStream m = new MemoryStream(); byte[] t = new byte[65536]; int n;
                try { while ((n = s.Read(t, 0, t.Length)) > 0) m.Write(t, 0, n); } catch (IOException) { }
                string all = Encoding.UTF8.GetString(m.ToArray()); int e = all.IndexOf("\r\n\r\n");
                if (e > 0) { a.Head = all.Substring(0, e); a.Body = all.Substring(e + 4); a.Status = int.Parse(all.Split(' ')[1]); }
            }
        }
        catch (SocketException) { }
        return a;
    }
    static Answer Ask(string method, string target, params string[] headers) { return Ask(method, target, headers, method == "GET" ? null : "", false); }

    static string Q(string p) { return Uri.EscapeDataString(p); }
    static string[] PageGet() { return new[] { "Host: 127.0.0.1:" + port, "Sec-Fetch-Site: same-origin" }; }
    static string[] PagePost() { return new[] { "Host: 127.0.0.1:" + port, "Origin: http://127.0.0.1:" + port, "Sec-Fetch-Site: same-origin" }; }

    static void Lay(string part)
    {
        string data = Path.Combine(work, "data" + part); books = Path.Combine(work, "mine"); other = Path.Combine(work, "elsewhere");
        foreach (string d in new[] { data, books, other }) Directory.CreateDirectory(d);
        mine = Path.Combine(books, "mine.pdf"); theirs = Path.Combine(other, "elsewhere.pdf");
        foreach (string f in new[] { mine, theirs }) if (!File.Exists(f)) File.WriteAllBytes(f, Sample("Read by its own app"));
        Program.AppDir = Path.Combine(work, "app") + "\\"; Program.DataDir = data;
    }

    static byte[] Sample(string words)
    {
        if (".pdf" == ".md") return Encoding.UTF8.GetBytes("# Mine\n\n" + words + "\n");
        string text = "BT /F1 24 Tf 72 700 Td (" + words + ") Tj ET";
        string[] o = { "<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
            "<< /Length " + text.Length + " >>\nstream\n" + text + "\nendstream", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>" };
        StringBuilder b = new StringBuilder("%PDF-1.4\n"); List<int> at = new List<int>();
        for (int i = 0; i < o.Length; i++) { at.Add(b.Length); b.Append(i + 1).Append(" 0 obj\n").Append(o[i]).Append("\nendobj\n"); }
        int x = b.Length; b.Append("xref\n0 6\n0000000000 65535 f \n");
        foreach (int p in at) b.Append(p.ToString("0000000000")).Append(" 00000 n \n");
        b.Append("trailer << /Size 6 /Root 1 0 R >>\nstartxref\n").Append(x).Append("\n%%EOF\n");
        return Encoding.ASCII.GetBytes(b.ToString());
    }

    [STAThread]
    static int Main(string[] a)
    {
        if (a[0] == "/SILENT") { File.WriteAllText(Path.Combine(Path.GetTempPath(), "ran.txt"), string.Join(" ", a)); return 0; }   // in the installer's place, see StartFeed
        string mode = a[0]; work = a[1];
        if (mode == "second") return Second(a.Length > 2 ? a[2] : null);
        if (mode == "window") return Window(a[2]);
        if (mode == "serve") return Serve();
        Lay("");
        if (mode != "frame") Requests(File.ReadAllText(a[2]));
        InAWindow();
        foreach (string f in failures) Console.WriteLine("FAIL  " + f);
        Console.WriteLine(pass + " passed, " + failures.Count + " failed");
        return failures.Count == 0 ? 0 : 1;
    }

    // ---- who is asking ----

    static void Requests(string source)
    {
        List<string> opened = new List<string>(); int focused = 0;
        LocalServer server = NewServer(null);
        server.OpenFile += delegate (string p) { lock (opened) opened.Add(p); };
        server.Focus += delegate { Interlocked.Increment(ref focused); };
        port = server.Start();
        try
        {
            string own = "127.0.0.1:" + port, state = Path.Combine(Program.DataDir, "session.json");
            Check("own: the page adds a folder", Ask("POST", "/api/addroot?path=" + Q(books), PagePost()).Status, 200);
            Check("own: the page keeps its state", Ask("PUT", "/api/state", PagePost(), "{\"kept\":1}", false).Status, 204);
            string id = "none";

            SortedSet<string> routes = new SortedSet<string>();
            foreach (Match m in Regex.Matches(source, "(?:pathname == |case )\"(/[^\"]+)\"")) routes.Add(m.Groups[1].Value);
            routes.Add("/lib/x.js"); routes.Add("/public/app.js");
            Check("the routes were found in Server.cs", routes.Count >= 15, true);

            string[][] strangers =
            {
                new[] { "a web page that sends a form", "Host: " + own, "Origin: https://example.com", "Sec-Fetch-Site: cross-site" },
                new[] { "a web page's picture or script, which names no origin", "Host: " + own, "Sec-Fetch-Site: cross-site" },
                new[] { "a web page in an old browser, origin only", "Host: " + own, "Origin: https://example.com" },
                new[] { "a sandboxed page", "Host: " + own, "Origin: null", "Sec-Fetch-Site: cross-site" },
                new[] { "another program's page on another port", "Host: " + own, "Origin: http://127.0.0.1:3000", "Sec-Fetch-Site: same-site" },
                new[] { "and its picture", "Host: " + own, "Sec-Fetch-Site: same-site" },
                new[] { "an origin that only begins like ours", "Host: " + own, "Origin: http://" + own + ".example.com" },
                new[] { "a name pointed at this machine", "Host: evil.example:" + port, "Origin: http://evil.example:" + port, "Sec-Fetch-Site: same-origin" },
                new[] { "a name pointed at this machine, reading", "Host: evil.example:" + port, "Sec-Fetch-Site: same-origin" },
                new[] { "a name that only begins like ours", "Host: " + own + ".example.com", "Sec-Fetch-Site: same-origin" },
                new[] { "the right name on the wrong port", "Host: 127.0.0.1:" + (port + 1), "Sec-Fetch-Site: same-origin" },
                new[] { "nobody: no header at all" },
            };
            foreach (string[] who in strangers)
                foreach (string r in routes)
                {
                    // reveal opens Explorer on the screen, so it is asked about nothing that exists
                    string path = r == "/api/reveal" ? "Z:\\none" : r == "/api/removeroot" ? books : r == "/api/addroot" ? other : r == "/api/open" ? theirs : mine;
                    string target = r + "?path=" + Q(path) + "&q=mine&i=0&href=x&id=" + (r == "/api/reveal" ? "none" : id);
                    string[] h = who.Skip(1).ToArray();
                    Check("refused: " + who[0] + ": GET and POST " + r, Ask("GET", target, h).Status + " " + Ask("POST", target, h, "{\"taken\":1}", false).Status, "403 403");
                }
            Check("nothing was opened for a stranger", opened.Count, 0);
            Check("nor brought to the front", focused, 0);
            Check("nor written over the state", File.ReadAllText(state), "{\"kept\":1}");
            string kept = Ask("GET", "/api/config", PageGet()).Body;
            Check("nor was a folder added", kept.Contains("elsewhere"), false);
            Check("nor one taken away", kept.Contains("mine"), true);

            // Another site may not open the page either: it could steer the window away, and the page's save on leaving would
            // empty the kept session. A bookmark or a typed address may, and nobody may put the page inside their own.
            Check("another site's link does not open the page", Ask("GET", "/", "Host: " + own, "Sec-Fetch-Site: cross-site").Status, 403);
            Check("nor with a question after it", Ask("GET", "/?a=1", "Host: " + own, "Sec-Fetch-Site: same-site").Status, 403);
            foreach (string bad in new[] { "-1", "x", "99999999999999999999" })
                Check("a length of " + bad + " is refused", Ask("POST", "/api/state", "Host: " + own, "Origin: http://" + own, "Content-Length: " + bad).Status, 400);
            Answer link = Ask("GET", "/", "Host: " + own, "Sec-Fetch-Site: none");
            Check("a bookmark opens the page", link.Status, 200);
            Check("and the page cannot be framed", link.Head.Contains("X-Frame-Options: DENY"), true);
            Check("a rebound name does not get even the page", Ask("GET", "/", "Host: evil.example:" + port, "Sec-Fetch-Site: same-origin").Status, 403);
            Check("typed into a browser", Ask("GET", "/", "Host: localhost:" + port, "Sec-Fetch-Site: none").Status, 200);

            // the app's own page
            foreach (string r in new[] { "/", "/app.js", "/app.css", "/favicon.ico", "/manifest.webmanifest", "/lib/pdf.worker.min.js", "/api/ping", "/api/state", "/api/config", "/api/tree", "/api/search?q=mine", "/api/stat?path=" + Q(mine), "/api/pdf?path=" + Q(mine), "/api/raw?path=" + Q(mine) })
            {
                int st = Ask("GET", r, PageGet()).Status;
                Check("own: the page reads " + r, st == 200 || st == 204, true);
            }
            Check("own: the file comes with its words", Ask("GET", "/api/pdf?path=" + Q(mine), PageGet()).Body.Contains("Read by its own app"), true);

            // a document shown in the app can name an address of the engine as its picture: a picture is a GET, and a GET changes nothing
            opened.Clear(); focused = 0;
            foreach (string r in new[] { "/api/addroot?path=" + Q(other), "/api/removeroot?path=" + Q(books), "/api/open?path=" + Q(theirs), "/api/focus" })
                Check("a picture in a document cannot act: " + r.Split('?')[0], Ask("GET", r, PageGet()).Status, 405);
            kept = Ask("GET", "/api/config", PageGet()).Body;
            Check("and the folders are as they were", kept.Contains("mine") && !kept.Contains("elsewhere") && opened.Count == 0 && focused == 0, true);

            // a body that stops arriving, or is too long, is refused rather than stored
            Ask("PUT", "/api/state", PagePost(), "{\"kept\":1}", false);
            Ask("PUT", "/api/state", PagePost().Concat(new[] { "Content-Length: 90" }).ToArray(), "{\"kept\":2", true);
            Thread.Sleep(150);
            Check("a state cut short is not kept", File.ReadAllText(state), "{\"kept\":1}");
            Check("one too long is refused", Ask("PUT", "/api/state", PagePost().Concat(new[] { "Content-Length: 999999999" }).ToArray(), "{", false).Status, 413);

            // the app started a second time: its real Main, in a process of its own
            bool first; Mutex mutex = new Mutex(true, "ShepherdPDF_SingleInstance_v1", out first);
            opened.Clear(); focused = 0;
            Run("second \"" + work + "\" \"" + theirs + "\"");
            Check("a second start with a file opens it here", string.Join("|", opened), theirs);
            Run("second \"" + work + "\"");
            Check("and one without a file brings this one forward", focused, 1);
            GC.KeepAlive(mutex);

            Check("own: the page takes a folder off", Ask("POST", "/api/removeroot?path=" + Q(books), PagePost()).Status, 200);
            Check("own: and it is gone", Ask("GET", "/api/config", PageGet()).Body.Contains("mine\""), false);
        }
        finally { server.Stop(); }
        AfterARestart();
    }

    // A file the person opened from outside the reader's folders comes back after a restart, and nothing that lies beside it.
    // Until 27 December 2026 it came back as a tab that said 403.
    static int Reads(string f) { return Ask("GET", "/api/pdf?path=" + Q(f), PageGet()).Status; }
    static string InAFolder(string folder, string name)
    {
        string f = Path.Combine(work, folder, name + Path.GetExtension(theirs)); Directory.CreateDirectory(Path.GetDirectoryName(f));
        File.WriteAllBytes(f, Sample("Read by its own app")); return f;
    }

    static void AfterARestart()
    {
        Lay("-again");
        string beside = InAFolder("elsewhere", "beside"), below = InAFolder("elsewhere\\below", "elsewhere"), like = InAFolder("elsewhere", Path.GetFileName(theirs)),
            handed = InAFolder("handed over", "it's \u0643\u062a\u0627\u0628 \u00e9"), picked = InAFolder("picked", "picked"), asked = InAFolder("asked for", "asked"),
            list = Path.Combine(Program.DataDir, "opened.json"), picture = Path.Combine(other, "beside.png");
        File.WriteAllText(picture, "a picture");
        LocalServer s = NewServer(theirs); port = s.Start();
        try
        {
            Check("opened: handed over by a second start", Ask("POST", "/api/open?path=" + Q(handed), "Host: 127.0.0.1:" + port).Status, 200);
            s.AllowFileDir(picked);
            Check("opened: the page asks for one itself", Ask("POST", "/api/open?path=" + Q(asked), PagePost()).Status, 200);
            Check("opened: all four are read, and what lies beside", string.Join(" ", new[] { theirs, handed, picked, asked, beside }.Select(Reads)), "200 200 200 200 200");
            string all = "{\"tabs\":[" + string.Join(",", new[] { theirs, handed, picked, asked, beside, below, like }.Select(f => "{\"path\":\"" + f.Replace("\\", "\\\\") + "\"}")) + "]}";
            Check("opened: the page keeps them all, and names three more", Ask("PUT", "/api/state", PagePost(), all, false).Status, 204);
        }
        finally { s.Stop(); }

        for (int round = 1; round <= 2; round++)
        {
            string when = "after restart " + round + ": ";
            s = NewServer(null); port = s.Start();
            try
            {
                Check(when + "the file the app was started with is read", Reads(theirs), 200);
                Check(when + "and the one handed over, whatever its name", Reads(handed), 200);
                Check(when + "and the one picked in the app's own window", Reads(picked), 200);
                Check(when + "written another way it is the same file", Reads(Path.Combine(other, "below", "..", Path.GetFileName(theirs).ToUpperInvariant())), 200);
                Check(when + "one the page asked for by itself is not", Reads(asked), 403);
                Check(when + "nor one that lies beside, though the page names it", Reads(beside), 403);
                Check(when + "nor its picture", Ask("GET", "/api/raw?path=" + Q(picture), PageGet()).Status, 403);
                Check(when + "nor one of the same name in a folder below", Reads(below), 403);
                Check(when + "nor one whose name only begins like it", Reads(like), 403);
                Check(when + "nor the folder", Ask("GET", "/api/raw?path=" + Q(other), PageGet()).Status, 403);
                string known = Ask("GET", "/api/config", PageGet()).Body + Ask("GET", "/api/tree", PageGet()).Body + Ask("GET", "/api/search?q=elsewhere", PageGet()).Body;
                Check(when + "and the folder is not in the list of folders, nor searched", known.Contains("elsewhere"), false);
                if (round == 2) Ask("PUT", "/api/state", PagePost(), "{\"tabs\":[{\"path\":\"" + theirs.Replace("\\", "\\\\") + "\"}]}", false);
            }
            finally { s.Stop(); }
        }

        s = NewServer(null); port = s.Start();
        try
        {
            Check("forgotten: taken off everywhere, a file is not read again", Reads(theirs) + " " + Reads(handed) + " " + Reads(picked), "200 403 403");
            Check("forgotten: nor is its name kept", File.Exists(list) && Regex.Matches(File.ReadAllText(list), "elsewhere").Count == 2 && !File.ReadAllText(list).Contains("picked"), true);
        }
        finally { s.Stop(); }
        foreach (string no in new[] { Path.Combine(other, "gone" + Path.GetExtension(theirs)), picture, other })
        {
            s = NewServer(no); s.Stop();
            Check("not kept: " + Path.GetFileName(no), File.Exists(list) && File.ReadAllText(list).Contains(Path.GetFileName(no) + "\""), false);
        }
    }

    static void Run(string args)
    {
        using (Process p = Process.Start(new ProcessStartInfo(Assembly.GetExecutingAssembly().Location, args) { UseShellExecute = false, CreateNoWindow = true })) p.WaitForExit(20000);
    }

    static int Second(string file)
    {
        Lay("");
        try { Mutex.OpenExisting("ShepherdPDF_SingleInstance_v1").Close(); } catch { return 3; } // nobody is first: starting would open a window
        typeof(Program).GetMethod("Main", BindingFlags.Static | BindingFlags.NonPublic).Invoke(null, new object[] { file == null ? new string[0] : new[] { file } });
        return 0;
    }

    // The engine alone, for a real browser to be pointed at. Ends when its input closes.
    static int Serve()
    {
        Lay("-serve"); LocalServer s = NewServer(mine);
        s.OpenFile += delegate (string p) { Console.WriteLine("OPENED " + p); };
        s.Focus += delegate { Console.WriteLine("FOCUSED"); };
        port = s.Start(); Ask("POST", "/api/addroot?path=" + Q(books), PagePost());
        Console.WriteLine("PORT " + port); Console.Out.Flush(); Console.In.ReadToEnd(); s.Stop(); return 0;
    }

    // ---- the window, on a desktop nobody sees ----

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct SI { public int cb; public string r, desktop, title; public int x, y, xs, ys, xc, yc, fill, flags; public short show, r2; public IntPtr r3, i, o, e; }
    [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr process, thread; public int pid, tid; }
    [StructLayout(LayoutKind.Sequential)] struct R { public int L, T, Right, B; }
    [StructLayout(LayoutKind.Sequential)] struct P { public int X, Y; }
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateDesktopW(string name, IntPtr a, IntPtr b, int flags, uint access, IntPtr sa);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr h);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcessW(string app, StringBuilder line, IntPtr a, IntPtr b, bool inherit, int flags, IntPtr env, string dir, ref SI si, out PI pi);
    [DllImport("kernel32.dll")] static extern int WaitForSingleObject(IntPtr h, int ms);
    [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr h, int code);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out R r);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref P p);

    static void InAWindow()
    {
        string name = "shepherd-test-" + Process.GetCurrentProcess().Id, report = Path.Combine(work, "window.txt");
        IntPtr desk = CreateDesktopW(name, IntPtr.Zero, IntPtr.Zero, 0, 0x10000000, IntPtr.Zero);
        SI si = new SI(); si.cb = Marshal.SizeOf(typeof(SI)); si.desktop = "WinSta0\\" + name; PI pi = new PI();
        StringBuilder line = new StringBuilder("\"" + Assembly.GetExecutingAssembly().Location + "\" window \"" + work + "\" \"" + report + "\"");
        if (desk == IntPtr.Zero || !CreateProcessW(null, line, IntPtr.Zero, IntPtr.Zero, false, 0x08000000, IntPtr.Zero, null, ref si, out pi)) { failures.Add("the window: no desktop to open it on"); return; }
        if (WaitForSingleObject(pi.process, 180000) != 0) TerminateProcess(pi.process, 9);
        CloseDesktop(desk);
        string[] said = File.Exists(report) ? File.ReadAllLines(report) : new string[0];
        foreach (string s in said) { string[] f = s.Split('\t'); if (f.Length == 3) Check("window: " + f[0], f[1], f[2]); }
        Check("window: every check was made", said.Contains("END"), true);
    }

    // ---- the update: a feed and an installer of the test's own ----
    // In the installer's place stands this program itself, made longer: it writes down that it was run, and with what.

    static byte[] installer; static string sum; static int asked, fetched;   // what is served, the checksum the feed gives (null for none)
    static string Digest(byte[] b) { using (System.Security.Cryptography.SHA256 h = System.Security.Cryptography.SHA256.Create()) return BitConverter.ToString(h.ComputeHash(b)).Replace("-", "").ToLowerInvariant(); }

    static void StartFeed()
    {
        TcpListener l = new TcpListener(IPAddress.Loopback, 0); l.Start(); int p = ((IPEndPoint)l.LocalEndpoint).Port;
        typeof(MainForm).GetField("UpdateFeed", BindingFlags.Static | BindingFlags.NonPublic).SetValue(null, "http://127.0.0.1:" + p + "/latest.json");
        Thread t = new Thread(delegate ()
        {
            while (true)
                try
                {
                    using (TcpClient c = l.AcceptTcpClient())
                    {
                        NetworkStream s = c.GetStream(); byte[] b = new byte[8192]; int n = s.Read(b, 0, b.Length);
                        bool file = Encoding.ASCII.GetString(b, 0, n).StartsWith("GET /setup.exe");
                        // another system's checksum stands in front: it must not be taken for the one of Windows
                        byte[] body = file ? installer : Encoding.UTF8.GetBytes("{\"version\":\"99.0.0\",\"notes\":\"Of the test\",\"mac\":{\"url\":\"http://127.0.0.1:9/\",\"sha256\":\"" + Digest(installer)
                            + "\"},\"windows\":{\"url\":\"http://127.0.0.1:" + p + "/setup.exe\"" + (sum == null ? "" : ",\"sha256\":\"" + sum + "\"") + "}}");
                        byte[] h = Encoding.ASCII.GetBytes("HTTP/1.1 200 OK\r\nContent-Length: " + body.Length + "\r\nConnection: close\r\n\r\n");
                        s.Write(h, 0, h.Length); s.Write(body, 0, body.Length); s.Flush();
                        if (file) fetched++; else asked++;
                    }
                }
                catch (IOException) { }
        });
        t.IsBackground = true; t.Start();
    }

    static int Window(string report)
    {
        Lay("-window"); List<string> said = new List<string>();
        string temp = Path.Combine(work, "temp"), ran = Path.Combine(temp, "ran.txt"), stage = "nothing"; bool byItself = false;
        Directory.CreateDirectory(temp); Environment.SetEnvironmentVariable("TMP", temp); Environment.SetEnvironmentVariable("TEMP", temp);
        byte[] right = File.ReadAllBytes(Assembly.GetExecutingAssembly().Location).Concat(new byte[200000]).ToArray(), changed = (byte[])right.Clone();
        changed[changed.Length - 1] = 1; installer = right; StartFeed();
        Action<string, object, object> say = delegate (string n, object got, object want) { said.Add(n + "\t" + got + "\t" + want); };
        LocalServer server = NewServer(mine); port = server.Start();
        MainForm form = new MainForm("http://127.0.0.1:" + port + "/", server);
        // One before the window has a handle, one when the browser is up and its page is not.
        string early = Path.Combine(books, "early.pdf"), during = Path.Combine(books, "during.pdf"); int first = 0;
        foreach (string f in new[] { early, during }) File.WriteAllBytes(f, Sample("Read by its own app"));
        form.Shown += async delegate
        {
            try
            {
                WebView2 web = (WebView2)typeof(MainForm).GetField("web", BindingFlags.Instance | BindingFlags.NonPublic).GetValue(form);
                for (int i = 0; i < 100 && web.CoreWebView2 == null; i++) await System.Threading.Tasks.Task.Delay(200);
                int second = await System.Threading.Tasks.Task.Run(() => Ask("POST", "/api/open?path=" + Q(during), "Host: 127.0.0.1:" + port).Status);
                string got = "null";
                for (int i = 0; i < 240 && got != "true"; i++) { await System.Threading.Tasks.Task.Delay(200); got = await web.CoreWebView2.ExecuteScriptAsync("document.readyState==='complete' && !!(document.querySelector('canvas'))"); }
                if (got != "true") got += ", and the page says: " + await web.CoreWebView2.ExecuteScriptAsync("document.readyState+' '+document.visibilityState+' '+Math.round(performance.now())+'ms, came: '+performance.getEntriesByType('resource').map(r=>r.name.split('/').pop()+' '+Math.round(r.startTime)+'+'+Math.round(r.duration)).join(', ')+'; asked for: '+[...document.querySelectorAll('script[src],link[href]')].map(s=>(s.src||s.href).split('/').pop()).join(' ')");
                say("the app's own page opens the file it was started with", got, "true");
                await web.CoreWebView2.ExecuteScriptAsync("window.__t='';(async()=>{const j=u=>fetch(u).then(r=>r.status);const o=[await j('/api/state'),await j('/api/config'),(await fetch('/api/addroot?path=" + Q(books) + "',{method:'POST'})).status];const d=await pdfjsLib.getDocument('/api/pdf?path=" + Q(mine) + "').promise;const p=await d.getPage(1);o.push(d.numPages,(await p.getTextContent()).items.map(i=>i.str).join(''));window.__t=o.join(' ')})().catch(e=>{window.__t='threw '+e})");
                string t = "\"\"";
                for (int i = 0; i < 60 && t == "\"\""; i++) { await System.Threading.Tasks.Task.Delay(200); t = await web.CoreWebView2.ExecuteScriptAsync("window.__t"); }
                say("the page reads, writes and gets the file's words", t, "\"200 200 200 1 Read by its own app\"");

                string tabs = "", names = "[...document.querySelectorAll('.tab')].map(t=>['mine','early','during'].find(n=>t.textContent.includes(n))).filter(Boolean).sort().join(' ')";
                for (int i = 0; i < 50 && tabs != "\"during early mine\""; i++) { await System.Threading.Tasks.Task.Delay(200); tabs = await web.CoreWebView2.ExecuteScriptAsync(names); }
                say("two files handed over while it was still starting are open beside its own", first + " " + second + " " + tabs, "200 200 \"during early mine\"");

                form.Bounds = new Rectangle(120, 90, 1000, 700); await System.Threading.Tasks.Task.Delay(300);
                Rectangle before = form.Bounds;
                for (int k = 1; k <= 3; k++)
                {
                    ShowWindow(form.Handle, 3); await System.Threading.Tasks.Task.Delay(400);
                    if (k == 1)
                    {
                        R c; P o = new P(); GetClientRect(form.Handle, out c); ClientToScreen(form.Handle, ref o); Rectangle wa = Screen.FromControl(form).WorkingArea;
                        say("maximised, the page fills the work area and nothing hangs off the screen", new Rectangle(o.X, o.Y, c.Right, c.B), wa);
                    }
                    ShowWindow(form.Handle, 9); await System.Threading.Tasks.Task.Delay(400);
                    say("restored, round " + k + ", the window is the size and place it was", form.Bounds, before);
                }

                string banner = "(document.querySelector('#update-banner')||{innerText:''}).innerText.replace(/\\s+/g,' ')";
                Func<string, System.Threading.Tasks.Task<string>> shows = async delegate (string words)
                {
                    string now = "";
                    for (int i = 0; i < 100 && !now.Contains(words); i++) { await System.Threading.Tasks.Task.Delay(150); now = await web.CoreWebView2.ExecuteScriptAsync(banner); }
                    return now;
                };
                string press = "[...document.querySelectorAll('#update-banner button')].find(b=>/Update now/.test(b.textContent)).click()";
                MethodInfo look = typeof(MainForm).GetMethod("CheckForUpdate", BindingFlags.Instance | BindingFlags.NonPublic);
                Func<int> left = delegate { return Directory.GetFiles(temp, "Shepherd-*.exe").Length; };

                string offered = await shows("99.0.0");
                say("update: it is offered, by the app's own look at the feed", offered.Contains("99.0.0") && asked == 1, true);
                stage = "a feed without a checksum"; await web.CoreWebView2.ExecuteScriptAsync(press);
                string told = await shows("without its checksum");
                say("update: without a checksum in the feed it is refused, in plain words", told.Contains("published without its checksum") && told.Contains("Nothing was installed."), true);
                say("update: and nothing was fetched or run", fetched + " " + left() + " " + File.Exists(ran), "0 0 False");

                stage = "a changed file"; sum = Digest(right).ToUpperInvariant(); installer = changed;
                look.Invoke(form, null); await shows("is available"); await web.CoreWebView2.ExecuteScriptAsync(press);
                told = await shows("not the one");
                say("update: a changed file is refused, in plain words", told.Contains("not the one that was published") && told.Contains("nothing was installed."), true);
                say("update: it was fetched, deleted and not run", fetched + " " + left() + " " + File.Exists(ran), "1 0 False");

                stage = "a file cut short"; installer = right.Take(60000).ToArray(); await web.CoreWebView2.ExecuteScriptAsync(press);
                told = await shows("download failed");
                say("update: one cut short is refused too, and not left behind", told.Contains("try again") + " " + fetched + " " + left() + " " + File.Exists(ran), "True 2 0 False");

                stage = "the right file"; installer = right; form.FormClosed += delegate { byItself = stage == "the right file"; };
                await web.CoreWebView2.ExecuteScriptAsync(press);
                await System.Threading.Tasks.Task.Delay(20000); stage = "nothing, the app is still there";   // by then the app has made way
            }
            catch (Exception ex) { said.Add("the window part ran\t" + ex.Message.Replace('\n', ' ').Replace('\r', ' ').Replace('\t', ' ') + "\tto its end"); }
            form.Close();
        };
        first = Ask("POST", "/api/open?path=" + Q(early), "Host: 127.0.0.1:" + port).Status;
        Application.Run(form);
        for (int i = 0; i < 40 && !File.Exists(ran); i++) Thread.Sleep(250);
        say("update: the installer was run for", File.Exists(ran) ? stage : "nothing", "the right file");
        say("update: quietly, and the app made way", (File.Exists(ran) ? File.ReadAllText(ran) : "") + " " + byItself, "/SILENT /NOCANCEL True");
        said.Add("END"); File.WriteAllLines(report, said.ToArray());
        return 0;
    }
}
