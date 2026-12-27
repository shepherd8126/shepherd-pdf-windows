using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

namespace ShepherdPDF
{
    // In-process rendering engine: serves the viewer UI + a read-only file API + persisted
    // session state over a loopback TcpListener (127.0.0.1 only). Replaces the old Node server,
    // so the app has no external runtime dependency. A loopback TCP socket needs no admin rights
    // or URL reservation, unlike HttpListener/http.sys.
    class LocalServer
    {
        readonly string appDir, publicDir, libDir, configPath, statePath, runningPath, openedPath, initialFile;
        readonly List<string> roots = new List<string>();
        readonly HashSet<string> extraAllowed = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        readonly HashSet<string> opened = new HashSet<string>(StringComparer.OrdinalIgnoreCase);   // single files, see KeepOpened
        readonly object rootsLock = new object();
        TcpListener listener;
        int port;

        public event Action<string> OpenFile; // absolute .pdf path requested by another instance
        public event Action Focus;
        public int Port { get { return port; } }

        static readonly HashSet<string> MdExt = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { ".pdf" };
        static readonly HashSet<string> SkipDirs = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "node_modules", ".git", ".svn", ".hg", "vendor", "__pycache__", ".venv", "venv", "dist", "build", ".next", ".cache", "bower_components", ".idea", ".vs" };
        static readonly Dictionary<string, string> ImgExt = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase) { { ".png", "image/png" }, { ".jpg", "image/jpeg" }, { ".jpeg", "image/jpeg" }, { ".gif", "image/gif" }, { ".svg", "image/svg+xml" }, { ".webp", "image/webp" }, { ".bmp", "image/bmp" }, { ".ico", "image/x-icon" }, { ".avif", "image/avif" } };
        static readonly Dictionary<string, string> StaticTypes = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase) { { ".html", "text/html; charset=utf-8" }, { ".js", "text/javascript; charset=utf-8" }, { ".css", "text/css; charset=utf-8" }, { ".json", "application/json; charset=utf-8" }, { ".svg", "image/svg+xml" }, { ".woff2", "font/woff2" }, { ".ico", "image/x-icon" }, { ".png", "image/png" }, { ".webmanifest", "application/manifest+json" } };
        static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

        public LocalServer(string initialFile)
        {
            appDir = Program.AppDir.TrimEnd('\\');
            publicDir = Path.Combine(appDir, "public");
            libDir = Path.Combine(appDir, "lib");
            // config/session/running live in the stable per-user data dir (survives updates); assets stay by the exe
            string dataDir = Program.DataDir;
            configPath = Path.Combine(dataDir, "config.json");
            statePath = Path.Combine(dataDir, "session.json");
            runningPath = Path.Combine(dataDir, "running.json");
            openedPath = Path.Combine(dataDir, "opened.json");
            this.initialFile = initialFile;
            LoadConfig(); LoadOpened();
            if (!string.IsNullOrEmpty(initialFile)) { try { extraAllowed.Add(Path.GetDirectoryName(Path.GetFullPath(initialFile))); } catch { } KeepOpened(initialFile); }
        }

        public int Start()
        {
            foreach (int p in new[] { 7733, 7734, 7735, 7736, 7737 }) { if (TryListen(p)) { port = p; break; } }
            if (listener == null) { listener = new TcpListener(IPAddress.Loopback, 0); listener.Start(); port = ((IPEndPoint)listener.LocalEndpoint).Port; }
            WriteRunning();
            Thread t = new Thread(AcceptLoop); t.IsBackground = true; t.Start();
            return port;
        }

        bool TryListen(int p)
        {
            try { TcpListener l = new TcpListener(IPAddress.Loopback, p); l.Start(); listener = l; return true; }
            catch { return false; }
        }

        public void Stop()
        {
            try { if (listener != null) listener.Stop(); } catch { }
            try { if (File.Exists(runningPath)) { string r = File.ReadAllText(runningPath); Match m = Regex.Match(r, "\"port\"\\s*:\\s*(\\d+)"); if (m.Success && int.Parse(m.Groups[1].Value) == port) File.Delete(runningPath); } } catch { }
        }

        void WriteRunning()
        {
            try { File.WriteAllText(runningPath, "{\"port\":" + port + ",\"pid\":" + System.Diagnostics.Process.GetCurrentProcess().Id + ",\"started\":" + (long)(DateTime.UtcNow - Epoch).TotalMilliseconds + "}"); } catch { }
        }

        void AcceptLoop()
        {
            while (true)
            {
                TcpClient c;
                try { c = listener.AcceptTcpClient(); }
                catch { break; }
                ThreadPool.QueueUserWorkItem(delegate { Handle(c); });
            }
        }

        void Handle(TcpClient client)
        {
            try
            {
                using (client)
                {
                    client.ReceiveTimeout = 20000; client.SendTimeout = 20000;
                    NetworkStream ns = client.GetStream();
                    MemoryStream buf = new MemoryStream();
                    byte[] tmp = new byte[8192];
                    int headerEnd = -1;
                    while (headerEnd < 0)
                    {
                        int n = ns.Read(tmp, 0, tmp.Length);
                        if (n <= 0) return;
                        buf.Write(tmp, 0, n);
                        headerEnd = FindHeaderEnd(buf.GetBuffer(), (int)buf.Length);
                        if (buf.Length > 32L * 1024 * 1024) return;
                    }
                    byte[] all = buf.GetBuffer(); int total = (int)buf.Length;
                    string header = Encoding.ASCII.GetString(all, 0, headerEnd);
                    string[] lines = header.Split(new[] { "\r\n" }, StringSplitOptions.None);
                    string[] rl = lines[0].Split(' ');
                    if (rl.Length < 2) { WriteStatus(ns, 400, "Bad request"); return; }
                    string method = rl[0].ToUpperInvariant();
                    string rawTarget = rl[1];
                    long contentLength = 0; string rangeHeader = null;
                    string host = null, origin = null, site = null;
                    for (int i = 1; i < lines.Length; i++)
                    {
                        int c = lines[i].IndexOf(':'); if (c <= 0) continue;
                        string hn = lines[i].Substring(0, c).Trim(), hv = lines[i].Substring(c + 1).Trim();
                        if (hn.Equals("Content-Length", StringComparison.OrdinalIgnoreCase)) { if (!long.TryParse(hv, out contentLength) || contentLength < 0) { WriteStatus(ns, 400, "Bad request"); return; } }
                        else if (hn.Equals("Range", StringComparison.OrdinalIgnoreCase)) rangeHeader = hv;
                        else if (hn.Equals("Host", StringComparison.OrdinalIgnoreCase)) host = hv;
                        else if (hn.Equals("Origin", StringComparison.OrdinalIgnoreCase)) origin = hv;
                        else if (hn.Equals("Sec-Fetch-Site", StringComparison.OrdinalIgnoreCase)) site = hv;
                    }
                    if (!OwnRequest(host, origin, site, port)) { WriteStatus(ns, 403, "Forbidden"); return; }

                    int bodyStart = headerEnd + 4;
                    byte[] body = new byte[0];
                    // A body too long to take, or one that stopped arriving, is refused. Both used to be stored: the first as
                    // nothing, the second as the part that came with zeros after it.
                    if (contentLength > 64 * 1024 * 1024) { WriteStatus(ns, 413, "Too large"); return; }
                    if (contentLength > 0)
                    {
                        body = new byte[contentLength];
                        int have = (int)Math.Min(total - bodyStart, contentLength);
                        if (have > 0) Array.Copy(all, bodyStart, body, 0, have);
                        int off = have;
                        while (off < contentLength) { int n = ns.Read(body, off, (int)contentLength - off); if (n <= 0) return; off += n; }
                    }
                    Route(ns, method, rawTarget, body, rangeHeader, origin != null || site != null);
                }
            }
            catch { }
        }

        static int FindHeaderEnd(byte[] b, int len)
        {
            for (int i = 0; i + 3 < len; i++) if (b[i] == 13 && b[i + 1] == 10 && b[i + 2] == 13 && b[i + 3] == 10) return i;
            return -1;
        }

        /* ---- who is asking ----
         * The loopback interface is not private. Every page open in the user's ordinary browser can send a request to
         * 127.0.0.1, and this engine used to answer all of them: a web page could add or drop a folder, open a file or
         * write over the saved session, because a plain POST needs nobody's permission to be SENT, only to be read. And a
         * site whose name is pointed at 127.0.0.1 after it loads (DNS rebinding) could read the documents too, since the
         * browser then takes this engine for the site itself.
         *
         * A browser says who is asking in three headers that a page cannot forge:
         *   Host            the name the page used. Anything but this machine's own is a rebound name, and none is nobody.
         *   Origin          the asking page, on every POST. Anything but this engine's own page is somebody else.
         *   Sec-Fetch-Site  the same for a plain GET (a picture, a script). "same-site" is refused with the rest: another
         *                   program's page on another port of 127.0.0.1 is the same SITE as this one.
         * A Host and nothing else is not a browser: it is the app started a second time, handing over a file. A program that
         * can run here can already read the disk, so there is nothing to defend in that direction. */
        internal static bool OwnRequest(string host, string origin, string site, int port)
        {
            string a = "127.0.0.1:" + port, b = "localhost:" + port;
            if (host == null || !(host.Equals(a, StringComparison.OrdinalIgnoreCase) || host.Equals(b, StringComparison.OrdinalIgnoreCase))) return false;
            if (origin != null && !origin.Equals("http://" + a, StringComparison.OrdinalIgnoreCase) && !origin.Equals("http://" + b, StringComparison.OrdinalIgnoreCase)) return false;
            // Not even the start page is for another site's link: the site could open it, steer the window away, and the page's
            // own save on leaving would put an empty session over the kept one. A bookmark or a typed address says "none".
            return site == null || site.Equals("same-origin", StringComparison.OrdinalIgnoreCase) || site.Equals("none", StringComparison.OrdinalIgnoreCase);
        }

        void Route(NetworkStream ns, string method, string rawTarget, byte[] body, string rangeHeader, bool fromAPage)
        {
            string pathPart = rawTarget; string query = "";
            int q = rawTarget.IndexOf('?');
            if (q >= 0) { pathPart = rawTarget.Substring(0, q); query = rawTarget.Substring(q + 1); }
            string pathname; try { pathname = Uri.UnescapeDataString(pathPart); } catch { pathname = pathPart; }
            aFile = pathname.StartsWith("/api/", StringComparison.OrdinalIgnoreCase);
            string qpath = GetQuery(query, "path");
            string qq = GetQuery(query, "q");

            // What changes something is asked for with a POST. A document shown in the app can name an address of this engine as
            // its picture, and the browser sends that from the app's own page: a picture is a GET, so a GET changes nothing.
            if (method != "POST" && (pathname == "/api/focus" || pathname == "/api/open" || pathname == "/api/addroot" || pathname == "/api/removeroot")) { WriteStatus(ns, 405, "Method not allowed"); return; }

            if (pathname == "/api/ping") { WriteStatus(ns, 204, "No Content"); return; }
            if (pathname == "/api/bye") { WriteStatus(ns, 204, "No Content"); return; }
            if (pathname == "/api/focus") { if (Focus != null) Focus(); WriteStatus(ns, 204, "No Content"); return; }
            if (pathname == "/api/events") { WriteJson(ns, "{\"ok\":true}"); return; } // legacy no-op (open/focus now delivered host-side)

            if (pathname == "/api/open")
            {
                if (string.IsNullOrEmpty(qpath) || !Openable(qpath) || !File.Exists(qpath)) { WriteStatus(ns, 400, "bad"); return; }
                string full = Path.GetFullPath(qpath);
                lock (rootsLock) { try { extraAllowed.Add(Path.GetDirectoryName(full)); } catch { } }
                if (!fromAPage) KeepOpened(full);
                if (OpenFile != null) OpenFile(full);
                WriteJson(ns, "{\"ok\":true}"); return;
            }
            if (pathname == "/api/addroot")
            {
                try
                {
                    string rp = Path.GetFullPath(qpath ?? "");
                    if (string.IsNullOrEmpty(qpath) || !Directory.Exists(rp)) { WriteStatus(ns, 400, "bad"); return; }
                    lock (rootsLock) { if (!roots.Any(r => string.Equals(r, rp, StringComparison.OrdinalIgnoreCase))) { roots.Add(rp); SaveConfig(); } }
                    WriteJson(ns, "{\"ok\":true,\"root\":" + JsonStr(rp) + "}"); return;
                }
                catch { WriteStatus(ns, 400, "bad"); return; }
            }
            if (pathname == "/api/removeroot")
            {
                try
                {
                    string rp = Path.GetFullPath(qpath ?? "");
                    lock (rootsLock) { roots.RemoveAll(r => string.Equals(r, rp, StringComparison.OrdinalIgnoreCase)); SaveConfig(); }
                    WriteJson(ns, "{\"ok\":true}"); return;
                }
                catch { WriteStatus(ns, 400, "bad"); return; }
            }

            if (pathname == "/api/state" && method == "GET")
            {
                string s = "{}"; try { if (File.Exists(statePath)) s = File.ReadAllText(statePath); } catch { }
                WriteJson(ns, s); return;
            }
            if (pathname == "/api/state" && (method == "PUT" || method == "POST"))
            {
                string b = Encoding.UTF8.GetString(body).Trim();
                if (b.Length > 0 && (b[0] == '{' || b[0] == '[')) { try { File.WriteAllText(statePath, b); WriteStatus(ns, 204, "No Content"); } catch { WriteStatus(ns, 500, "err"); } }
                else WriteStatus(ns, 400, "bad json");
                return;
            }

            if (pathname == "/api/config")
            {
                string ini = string.IsNullOrEmpty(initialFile) ? "null" : JsonStr(Path.GetFullPath(initialFile));
                WriteJson(ns, "{\"roots\":[" + RootsJson() + "],\"initialFile\":" + ini + "}"); return;
            }
            if (pathname == "/api/tree")
            {
                StringBuilder sb = new StringBuilder("{\"roots\":[");
                string[] snap; lock (rootsLock) snap = roots.ToArray();
                for (int i = 0; i < snap.Length; i++) { if (i > 0) sb.Append(','); bool has; sb.Append(TreeNode(snap[i], 0, out has)); }
                sb.Append("]}"); WriteJson(ns, sb.ToString()); return;
            }
            if (pathname == "/api/search")
            {
                string qt = (qq ?? "").Trim();
                WriteJson(ns, "{\"results\":" + (qt.Length < 2 ? "[]" : SearchJson(qt)) + "}"); return;
            }
            if (pathname == "/api/stat")
            {
                if (string.IsNullOrEmpty(qpath) || !IsAllowed(qpath) || !MdExt.Contains(Path.GetExtension(qpath))) { WriteStatus(ns, 403, "Forbidden"); return; }
                try
                {
                    string full = Path.GetFullPath(qpath);
                    FileInfo fi = new FileInfo(full);
                    if (!fi.Exists) { WriteStatus(ns, 404, "Not found"); return; }
                    long mtime = (long)(fi.LastWriteTimeUtc - Epoch).TotalMilliseconds;
                    WriteJson(ns, "{\"path\":" + JsonStr(full) + ",\"name\":" + JsonStr(fi.Name) + ",\"size\":" + fi.Length + ",\"mtime\":" + mtime + "}");
                }
                catch { WriteStatus(ns, 404, "Not found"); }
                return;
            }
            // The PDF bytes. Range-capable so pdf.js can stream a huge book instead of
            // downloading all of it before showing page 1.
            if (pathname == "/api/pdf")
            {
                if (string.IsNullOrEmpty(qpath) || !IsAllowed(qpath) || !MdExt.Contains(Path.GetExtension(qpath))) { WriteStatus(ns, 403, "Forbidden"); return; }
                ServeRanged(ns, qpath, "application/pdf", rangeHeader); return;
            }
            if (pathname == "/api/raw")
            {
                if (string.IsNullOrEmpty(qpath) || !IsAllowed(qpath)) { WriteStatus(ns, 403, "Forbidden"); return; }
                string ct; if (!ImgExt.TryGetValue(Path.GetExtension(qpath), out ct)) ct = "application/octet-stream";
                ServeFile(ns, qpath, ct); return;
            }

            // ---- static assets ----
            string asset = RootAsset(pathname);
            if (asset != null) { ServeFile(ns, Path.Combine(appDir, asset), TypeOf(asset)); return; }
            if (pathname == "/" || pathname == "/index.html") { ServeFile(ns, Path.Combine(publicDir, "index.html"), StaticTypes[".html"]); return; }
            if (pathname.StartsWith("/lib/"))
            {
                string target = Path.Combine(libDir, pathname.Substring(5).Replace('/', '\\'));
                if (!IsInside(target, libDir)) { WriteStatus(ns, 403, "Forbidden"); return; }
                ServeFile(ns, target, TypeOf(target)); return;
            }
            if (pathname.StartsWith("/public/") || pathname == "/app.js" || pathname == "/app.css")
            {
                string rel = pathname.StartsWith("/public/") ? pathname.Substring(8) : pathname.Substring(1);
                string target = Path.Combine(publicDir, rel.Replace('/', '\\'));
                if (!IsInside(target, publicDir)) { WriteStatus(ns, 403, "Forbidden"); return; }
                ServeFile(ns, target, TypeOf(target)); return;
            }

            WriteStatus(ns, 404, "Not found");
        }

        static string RootAsset(string pathname)
        {
            switch (pathname)
            {
                case "/favicon.ico": return "app.ico";
                case "/icon.png": return "icon-256.png";
                case "/icon-192.png": return "icon-192.png";
                case "/icon-512.png": return "icon-512.png";
                case "/icon.svg": return "icon.svg";
                case "/manifest.webmanifest": return "manifest.webmanifest";
            }
            return null;
        }

        static string TypeOf(string p) { string t; return StaticTypes.TryGetValue(Path.GetExtension(p), out t) ? t : "application/octet-stream"; }

        bool Openable(string name) { return MdExt.Contains(Path.GetExtension(name)); }

        static bool IsInside(string child, string parent)
        {
            try
            {
                string c = Path.GetFullPath(child).TrimEnd('\\');
                string p = Path.GetFullPath(parent).TrimEnd('\\');
                if (string.Equals(c, p, StringComparison.OrdinalIgnoreCase)) return true;
                return c.StartsWith(p + "\\", StringComparison.OrdinalIgnoreCase);
            }
            catch { return false; }
        }

        bool IsAllowed(string p)
        {
            string full; try { full = Path.GetFullPath(p); } catch { return false; }
            lock (rootsLock)
            {
                return roots.Any(r => IsInside(p, r)) || extraAllowed.Any(r => IsInside(p, r)) || opened.Contains(full);
            }
        }

        /* ---- the files the person opened ----
         * A file opened by a double-click, with "Open with" or from the app's own file window may lie outside the reader's folders.
         * While the app runs, all of its folder may be read, for the pictures beside it. None of that was written down, so after a
         * restart the file came back as a tab that said 403. The file itself is written down now, and after a restart it may be read
         * again: that one file, not its folder and nothing that lies beside it.
         *
         * Only what the person did puts a file on this list. The page can ask for a file to be opened as well, but a browser names
         * the page that asks, and the app started a second time is no browser: a request that names a page opens the file and
         * writes nothing down. What the page keeps (session.json) is no leave either. It only makes the list shorter: a file that is
         * in no tab, star, history or saved session any more is off the list at the next start. */
        void KeepOpened(string path)
        {
            try
            {
                string full = Path.GetFullPath(path);
                if (!Openable(full) || !File.Exists(full)) return;
                lock (rootsLock)
                {
                    if (opened.Add(full)) SaveOpened();
                }
            }
            catch { }
        }

        void SaveOpened()
        {
            File.WriteAllText(openedPath, "{\"files\":[" + string.Join(",", opened.Select(JsonStr)) + "]}");
        }

        void LoadOpened()
        {
            try
            {
                if (!File.Exists(openedPath)) return;
                HashSet<string> known = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                if (File.Exists(statePath)) known.UnionWith(Strings(File.ReadAllText(statePath)));
                string[] kept = Strings(File.ReadAllText(openedPath)).Skip(1).ToArray();   // the first is the word "files"
                opened.UnionWith(kept.Where(known.Contains));
                if (opened.Count < kept.Length) SaveOpened();
            }
            catch { }
        }

        static IEnumerable<string> Strings(string json)
        {
            return Regex.Matches(json, "\"((?:[^\"\\\\]|\\\\.)*)\"").Cast<Match>().Select(m => JsonUnescape(m.Groups[1].Value));
        }

        // Allow a single picked file to be read (whitelists its containing directory) without adding a sidebar root.
        public void AllowFileDir(string path)
        {
            KeepOpened(path);
            try { string d = Path.GetDirectoryName(Path.GetFullPath(path)); if (!string.IsNullOrEmpty(d)) lock (rootsLock) extraAllowed.Add(d); } catch { }
        }

        string RootsJson()
        {
            string[] snap; lock (rootsLock) snap = roots.ToArray();
            return string.Join(",", snap.Select(JsonStr));
        }

        string TreeNode(string dir, int depth, out bool hasChildren)
        {
            List<string> kids = new List<string>();
            if (depth <= 12)
            {
                List<string> subdirs = new List<string>(), files = new List<string>();
                try
                {
                    foreach (string entry in Directory.EnumerateFileSystemEntries(dir))
                    {
                        string name = Path.GetFileName(entry);
                        if (name.StartsWith(".") && name != ".claude") continue;
                        bool isDir; try { isDir = (File.GetAttributes(entry) & FileAttributes.Directory) != 0; } catch { continue; }
                        if (isDir) { if (SkipDirs.Contains(name)) continue; subdirs.Add(entry); }
                        else if (Openable(name)) files.Add(entry);
                    }
                }
                catch { }
                subdirs.Sort(delegate (string a, string b) { return string.Compare(Path.GetFileName(a), Path.GetFileName(b), StringComparison.OrdinalIgnoreCase); });
                files.Sort(delegate (string a, string b) { return string.Compare(Path.GetFileName(a), Path.GetFileName(b), StringComparison.OrdinalIgnoreCase); });
                foreach (string d in subdirs) { bool ch; string cj = TreeNode(d, depth + 1, out ch); if (ch) kids.Add(cj); }
                foreach (string f in files) kids.Add("{\"name\":" + JsonStr(Path.GetFileName(f)) + ",\"path\":" + JsonStr(f) + ",\"type\":\"file\"}");
            }
            hasChildren = kids.Count > 0;
            string label = Path.GetFileName(dir.TrimEnd('\\')); if (string.IsNullOrEmpty(label)) label = dir;
            return "{\"name\":" + JsonStr(label) + ",\"path\":" + JsonStr(dir) + ",\"type\":\"dir\",\"children\":[" + string.Join(",", kids) + "]}";
        }

        void CollectFiles(string dir, int depth, List<string> outp)
        {
            if (depth > 12 || outp.Count > 5000) return;
            IEnumerable<string> entries; try { entries = Directory.EnumerateFileSystemEntries(dir); } catch { return; }
            foreach (string e in entries)
            {
                string name = Path.GetFileName(e);
                if (name.StartsWith(".") && name != ".claude") continue;
                bool isDir; try { isDir = (File.GetAttributes(e) & FileAttributes.Directory) != 0; } catch { continue; }
                if (isDir) { if (SkipDirs.Contains(name)) continue; CollectFiles(e, depth + 1, outp); }
                else if (Openable(name)) outp.Add(e);
            }
        }

        // Filename search. PDF page text lives in the compressed content streams, so grepping the
        // bytes here would find nothing useful - full-text search happens in the viewer, which has
        // the parsed document (see findInPage in app.js).
        string SearchJson(string qraw)
        {
            string needle = qraw.ToLowerInvariant();
            List<string> files = new List<string>();
            string[] snap; lock (rootsLock) snap = roots.ToArray();
            foreach (string r in snap) CollectFiles(r, 0, files);
            StringBuilder sb = new StringBuilder("["); bool first = true; int count = 0;
            foreach (string f in files)
            {
                if (count >= 60) break;
                string baseName = Path.GetFileName(f);
                if (baseName.ToLowerInvariant().IndexOf(needle, StringComparison.Ordinal) < 0) continue;
                string folder = "";
                try { folder = Path.GetFileName(Path.GetDirectoryName(f)) ?? ""; } catch { }
                long size = 0; try { size = new FileInfo(f).Length; } catch { }
                if (!first) sb.Append(',');
                sb.Append("{\"path\":").Append(JsonStr(f)).Append(",\"name\":").Append(JsonStr(baseName))
                  .Append(",\"snippet\":").Append(JsonStr(folder)).Append(",\"line\":0,\"count\":0,\"size\":").Append(size).Append('}');
                first = false; count++;
            }
            sb.Append(']'); return sb.ToString();
        }

        void LoadConfig()
        {
            List<string> found = new List<string>();
            string raw = null; try { raw = File.ReadAllText(configPath); } catch { }
            if (raw != null)
            {
                Match m = Regex.Match(raw, "\"roots\"\\s*:\\s*\\[(.*?)\\]", RegexOptions.Singleline);
                if (m.Success)
                    foreach (Match sm in Regex.Matches(m.Groups[1].Value, "\"((?:[^\"\\\\]|\\\\.)*)\""))
                        found.Add(JsonUnescape(sm.Groups[1].Value));
            }
            // No hardcoded fallback root: a fresh install starts with no folders and shows the
            // welcome screen ("Open folder"). Never ship a developer-specific path here.
            foreach (string r in found)
            {
                try { string rp = Path.GetFullPath(r); if (Directory.Exists(rp) && !roots.Any(x => string.Equals(x, rp, StringComparison.OrdinalIgnoreCase))) roots.Add(rp); } catch { }
            }
        }

        void SaveConfig()
        {
            try
            {
                StringBuilder sb = new StringBuilder("{\n  \"roots\": [");
                for (int i = 0; i < roots.Count; i++) { if (i > 0) sb.Append(','); sb.Append("\n    ").Append(JsonStr(roots[i])); }
                sb.Append(roots.Count > 0 ? "\n  ]" : "]").Append("\n}\n");
                File.WriteAllText(configPath, sb.ToString());
            }
            catch { }
        }

        void ServeFile(NetworkStream ns, string filePath, string contentType)
        {
            byte[] data;
            try { data = File.ReadAllBytes(filePath); }
            catch { WriteStatus(ns, 404, "Not found"); return; }
            WriteResponse(ns, 200, "OK", contentType, data);
        }

        // Streams a file, honouring a single "bytes=from-to" range so the viewer can fetch a
        // 100 MB document a chunk at a time instead of buffering the whole thing.
        void ServeRanged(NetworkStream ns, string filePath, string contentType, string rangeHeader)
        {
            FileStream fs = null;
            try
            {
                fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
                long len = fs.Length, start = 0, end = len - 1;
                bool partial = false;

                if (!string.IsNullOrEmpty(rangeHeader) && rangeHeader.StartsWith("bytes=", StringComparison.OrdinalIgnoreCase))
                {
                    string spec = rangeHeader.Substring(6).Split(',')[0].Trim();
                    int dash = spec.IndexOf('-');
                    if (dash >= 0)
                    {
                        string a = spec.Substring(0, dash).Trim(), b = spec.Substring(dash + 1).Trim();
                        if (a.Length == 0)
                        {
                            long tail; if (long.TryParse(b, out tail) && tail > 0) { start = Math.Max(0, len - tail); partial = true; }
                        }
                        else
                        {
                            long s; if (long.TryParse(a, out s)) { start = s; partial = true; }
                            long e2; if (b.Length > 0 && long.TryParse(b, out e2)) end = Math.Min(e2, len - 1);
                        }
                    }
                    if (partial && (start < 0 || start >= len || end < start))
                    {
                        StringBuilder bad = new StringBuilder();
                        bad.Append("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */").Append(len).Append("\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                        byte[] bb = Encoding.ASCII.GetBytes(bad.ToString()); ns.Write(bb, 0, bb.Length); ns.Flush(); return;
                    }
                }

                long count = end - start + 1;
                StringBuilder h = new StringBuilder();
                h.Append(partial ? "HTTP/1.1 206 Partial Content\r\n" : "HTTP/1.1 200 OK\r\n");
                h.Append("Content-Type: ").Append(contentType).Append("\r\n");
                h.Append("Accept-Ranges: bytes\r\n");
                if (partial) h.Append("Content-Range: bytes ").Append(start).Append('-').Append(end).Append('/').Append(len).Append("\r\n");
                h.Append("Content-Length: ").Append(count).Append("\r\n");
                h.Append(Walls()).Append("Cache-Control: no-cache\r\nConnection: close\r\n\r\n");
                byte[] head = Encoding.ASCII.GetBytes(h.ToString());
                ns.Write(head, 0, head.Length);

                fs.Seek(start, SeekOrigin.Begin);
                byte[] buf = new byte[81920];
                long left = count;
                while (left > 0)
                {
                    int want = (int)Math.Min(buf.Length, left);
                    int got = fs.Read(buf, 0, want);
                    if (got <= 0) break;
                    ns.Write(buf, 0, got);
                    left -= got;
                }
                ns.Flush();
            }
            catch { try { WriteStatus(ns, 404, "Not found"); } catch { } }
            finally { if (fs != null) fs.Dispose(); }
        }

        void WriteJson(NetworkStream ns, string json) { WriteResponse(ns, 200, "OK", "application/json; charset=utf-8", Encoding.UTF8.GetBytes(json)); }
        void WriteStatus(NetworkStream ns, int code, string text) { WriteResponse(ns, code, text, "text/plain; charset=utf-8", Encoding.UTF8.GetBytes(text)); }

        // What a page or a file from here may do in the browser, said with every answer. The page runs the app's own files and no
        // script that is written into it, so what a document carries stays words and pictures. A file a document names (/api/raw)
        // is not the app: opened by its address, it runs nothing and has nothing of the app's.
        const string PagePolicy = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; "
            + "connect-src 'self' data: blob:; worker-src 'self' blob:; manifest-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
        const string FilePolicy = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'";
        [ThreadStatic] static bool aFile;   // this connection asks for something under /api/, which is never a page of the app
        static string Walls() { return "X-Frame-Options: DENY\r\nX-Content-Type-Options: nosniff\r\nContent-Security-Policy: " + (aFile ? FilePolicy : PagePolicy) + "\r\n"; }

        void WriteResponse(NetworkStream ns, int code, string reason, string contentType, byte[] body)
        {
            try
            {
                StringBuilder h = new StringBuilder();
                h.Append("HTTP/1.1 ").Append(code).Append(' ').Append(reason).Append("\r\n");
                h.Append("Content-Type: ").Append(contentType).Append("\r\n");
                h.Append("Content-Length: ").Append(body.Length).Append("\r\n");
                h.Append("Cache-Control: no-cache\r\n");
                h.Append(Walls());   // nobody puts the app's page inside their own, and what is in it runs nothing
                h.Append("Connection: close\r\n\r\n");
                byte[] head = Encoding.ASCII.GetBytes(h.ToString());
                ns.Write(head, 0, head.Length);
                if (body.Length > 0) ns.Write(body, 0, body.Length);
                ns.Flush();
            }
            catch { }
        }

        static string GetQuery(string query, string key)
        {
            if (string.IsNullOrEmpty(query)) return null;
            foreach (string pair in query.Split('&'))
            {
                int eq = pair.IndexOf('=');
                string k = eq >= 0 ? pair.Substring(0, eq) : pair;
                if (k == key) { string v = eq >= 0 ? pair.Substring(eq + 1) : ""; try { return Uri.UnescapeDataString(v.Replace('+', ' ')); } catch { return v; } }
            }
            return null;
        }

        static string JsonStr(string s)
        {
            if (s == null) return "\"\"";
            StringBuilder sb = new StringBuilder(s.Length + 2); sb.Append('"');
            foreach (char c in s)
            {
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default: if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4")); else sb.Append(c); break;
                }
            }
            sb.Append('"'); return sb.ToString();
        }

        static string JsonUnescape(string s)
        {
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < s.Length; i++)
            {
                char c = s[i];
                if (c == '\\' && i + 1 < s.Length)
                {
                    char n = s[++i];
                    switch (n)
                    {
                        case '"': sb.Append('"'); break;
                        case '\\': sb.Append('\\'); break;
                        case '/': sb.Append('/'); break;
                        case 'n': sb.Append('\n'); break;
                        case 'r': sb.Append('\r'); break;
                        case 't': sb.Append('\t'); break;
                        case 'b': sb.Append('\b'); break;
                        case 'f': sb.Append('\f'); break;
                        case 'u': if (i + 4 < s.Length) { try { sb.Append((char)Convert.ToInt32(s.Substring(i + 1, 4), 16)); } catch { } i += 4; } break;
                        default: sb.Append(n); break;
                    }
                }
                else sb.Append(c);
            }
            return sb.ToString();
        }
    }
}
