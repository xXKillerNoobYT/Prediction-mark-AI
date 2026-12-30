using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Management;
using System.Net;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

internal sealed class HostFailure : Exception {
    internal readonly string Code;
    internal HostFailure(string code) { Code = code; }
}

internal static class CompanionHost {
    private const int FrameLimit = 4096;
    private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 131072, RecursionLimit = 12 };
    private static readonly string[] SourceFiles = {
        "companion/server.cjs", "companion/btc-cycles.cjs", "companion/shadow-ledger.cjs", "companion/research-store.cjs", "companion/research-evaluation.cjs", "companion/decision-math.cjs", "companion/decision-parser.cjs",
        "companion/forecast.cjs", "companion/market-context.cjs", "companion/context-budget.cjs", "companion/provider-session.cjs", "companion/provider-state-store.cjs", "companion/running-cost.cjs", "companion/key-cost-study.cjs",
        "companion/public-settlement.cjs", "companion/public-book.cjs", "companion/public-btc.cjs", "companion/legend-public.cjs", "companion/observer-transport.cjs", "companion/safety-supervisor.cjs",
        "companion/screenshot.cjs", "companion/log-store.cjs", "companion/incident-store.cjs", "companion/repair-dispatcher.cjs", "companion/credential-store.cjs", "companion/codex-usage.cjs", "companion/jev.cjs",
        "extension/acquisition.js", "extension/auto-policy.js", "extension/auto-session.js", "extension/background.js", "extension/companion-startup.js",
        "extension/capture-background.js", "extension/capture-region.js", "extension/collector-policy.js", "extension/content.js", "extension/estimate.js", "extension/export-data.js", "extension/live-sync.js",
        "extension/market.js", "extension/order-controller.js", "extension/order-sizing.js", "extension/popup.js", "extension/proposals.js", "extension/public-quote-bridge.js", "extension/public-quote-feed.js",
        "extension/public-quote-main.js", "extension/public-records.js", "extension/research-review.js", "extension/public-settlement-proof.js", "extension/settings.js", "extension/ticket.js", "extension/workflow-session.js",
        "package.json", "package-lock.json"
    };
    private sealed class Configuration {
        internal string ExtensionId, OwnerSid, Root, Node, SourceHash, Directory;
        internal int Port;
    }
    private sealed class CompanionProcess {
        internal int Id;
        internal DateTime Created;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct TcpRow { internal uint State, LocalAddress, LocalPort, RemoteAddress, RemotePort, ProcessId; }
    [DllImport("iphlpapi.dll", SetLastError = true)]
    private static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool ordered, int family, int tableClass, uint reserved);
    [DllImport("shell32.dll", SetLastError = true)]
    private static extern IntPtr CommandLineToArgvW([MarshalAs(UnmanagedType.LPWStr)] string commandLine, out int count);
    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);

    private static HostFailure Failure(string code) { return new HostFailure(code); }
    private static string Hash(byte[] bytes) { using (SHA256 h = SHA256.Create()) return String.Concat(h.ComputeHash(bytes).Select(b => b.ToString("x2", CultureInfo.InvariantCulture))); }
    private static Dictionary<string, object> Map(object value) {
        Dictionary<string, object> result = value as Dictionary<string, object>;
        if (result == null) throw Failure("HOST_PROTOCOL_REJECTED");
        return result;
    }
    private static Dictionary<string, object> Parse(string value) {
        try { return Map(Json.DeserializeObject(value)); }
        catch (HostFailure) { throw; }
        catch { throw Failure("HOST_PROTOCOL_REJECTED"); }
    }
    private static void Keys(Dictionary<string, object> value, params string[] expected) {
        if (value.Count != expected.Length || expected.Any(k => !value.ContainsKey(k))) throw Failure("HOST_PROTOCOL_REJECTED");
    }
    private static string Text(Dictionary<string, object> value, string key) {
        object item; if (!value.TryGetValue(key, out item) || !(item is string)) throw Failure("HOST_PROTOCOL_REJECTED");
        return (string)item;
    }
    private static int Number(Dictionary<string, object> value, string key) {
        object item; if (!value.TryGetValue(key, out item) || !(item is int)) throw Failure("HOST_PROTOCOL_REJECTED");
        return (int)item;
    }
    private static bool Flag(Dictionary<string, object> value, string key) {
        object item; if (!value.TryGetValue(key, out item) || !(item is bool)) throw Failure("HOST_PROTOCOL_REJECTED");
        return (bool)item;
    }
    private static string Canonical(string value) {
        if (!Path.IsPathRooted(value) || value.StartsWith("\\\\", StringComparison.Ordinal) || value.IndexOf('"') >= 0) throw Failure("HOST_CONFIG_UNVERIFIED");
        string full = Path.GetFullPath(value).TrimEnd(Path.DirectorySeparatorChar);
        if (!String.Equals(full, value.TrimEnd(Path.DirectorySeparatorChar), StringComparison.OrdinalIgnoreCase)) throw Failure("HOST_CONFIG_UNVERIFIED");
        for (string p = full; !String.IsNullOrEmpty(p); p = Path.GetDirectoryName(p)) {
            if ((File.Exists(p) || System.IO.Directory.Exists(p)) && (File.GetAttributes(p) & FileAttributes.ReparsePoint) != 0) throw Failure("HOST_CONFIG_UNVERIFIED");
        }
        return full;
    }
    private static void Secure(string target, string sid, bool directory) {
        FileSystemSecurity acl = directory ? (FileSystemSecurity)System.IO.Directory.GetAccessControl(target) : File.GetAccessControl(target);
        if (acl.GetOwner(typeof(SecurityIdentifier)).Value != sid) throw Failure("HOST_CONFIG_UNVERIFIED");
        FileSystemRights writes = FileSystemRights.WriteData | FileSystemRights.AppendData | FileSystemRights.WriteAttributes | FileSystemRights.WriteExtendedAttributes | FileSystemRights.ChangePermissions | FileSystemRights.TakeOwnership | FileSystemRights.Delete | FileSystemRights.DeleteSubdirectoriesAndFiles;
        foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier))) {
            if (rule.AccessControlType != AccessControlType.Allow || (rule.FileSystemRights & writes) == 0) continue;
            string who = rule.IdentityReference.Value;
            if (who != sid && who != "S-1-5-18" && who != "S-1-5-32-544" && who != "S-1-3-0") throw Failure("HOST_CONFIG_UNVERIFIED");
        }
    }
    private static Configuration LoadConfiguration(string[] arguments) {
        string folder = Canonical(AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar));
        string file = Path.Combine(folder, "host-config.json");
        if (!File.Exists(file) || new FileInfo(file).Length > 65536) throw Failure("HOST_CONFIG_UNVERIFIED");
        string sid = WindowsIdentity.GetCurrent().User.Value;
        Secure(folder, sid, true); Secure(file, sid, false); Secure(Path.Combine(folder, "CompanionHost.exe"), sid, false);
        Dictionary<string, object> data = Map(Json.DeserializeObject(File.ReadAllText(file, Utf8)));
        Keys(data, "v", "extensionId", "ownerSid", "repoRoot", "nodePath", "nodeSha256", "port", "sourceHash", "sourceFiles");
        if (Number(data, "v") != 1 || !Regex.IsMatch(Text(data, "extensionId"), "^[a-p]{32}$")) throw Failure("HOST_CONFIG_UNVERIFIED");
        if (Text(data, "ownerSid") != sid) throw Failure("WINDOWS_USER_MISMATCH");
        string origin = "chrome-extension://" + Text(data, "extensionId") + "/";
        if (arguments.Length < 1 || arguments.Length > 2 || arguments[0] != origin || arguments.Length == 2 && !Regex.IsMatch(arguments[1], "^--parent-window=[0-9]+$")) throw Failure("HOST_ORIGIN_REJECTED");
        Configuration config = new Configuration { ExtensionId = Text(data, "extensionId"), OwnerSid = sid, Root = Canonical(Text(data, "repoRoot")), Node = Canonical(Text(data, "nodePath")), Port = Number(data, "port"), SourceHash = Text(data, "sourceHash"), Directory = folder };
        if (config.Port < 1024 || config.Port > 65535 || !Regex.IsMatch(config.SourceHash, "^[a-f0-9]{64}$")) throw Failure("HOST_CONFIG_UNVERIFIED");
        if (!File.Exists(config.Node) || !Regex.IsMatch(Text(data, "nodeSha256"), "^[a-f0-9]{64}$") || Hash(File.ReadAllBytes(config.Node)) != Text(data, "nodeSha256")) throw Failure("NODE_MISMATCH");
        object[] entries = data["sourceFiles"] as object[];
        if (entries == null || entries.Length != SourceFiles.Length) throw Failure("SOURCE_MISMATCH");
        SortedDictionary<string, string> expected = new SortedDictionary<string, string>(StringComparer.Ordinal);
        foreach (object item in entries) {
            Dictionary<string, object> row = Map(item); Keys(row, "path", "sha256"); string relative = Text(row, "path"), digest = Text(row, "sha256");
            if (!SourceFiles.Contains(relative, StringComparer.Ordinal) || expected.ContainsKey(relative) || !Regex.IsMatch(digest, "^[a-f0-9]{64}$")) throw Failure("SOURCE_MISMATCH");
            expected.Add(relative, digest);
        }
        StringBuilder material = new StringBuilder();
        foreach (KeyValuePair<string, string> row in expected) {
            string source = Canonical(Path.Combine(config.Root, row.Key.Replace('/', Path.DirectorySeparatorChar)));
            if (!File.Exists(source) || new FileInfo(source).Length > 4 * 1024 * 1024 || Hash(File.ReadAllBytes(source)) != row.Value) throw Failure("SOURCE_MISMATCH");
            material.Append(row.Key).Append(' ').Append(row.Value).Append('\n');
        }
        if (Hash(Utf8.GetBytes(material.ToString())) != config.SourceHash) throw Failure("SOURCE_MISMATCH");
        return config;
    }
    private static byte[] ReadFrame(Stream input) {
        byte[] prefix = new byte[4]; int total = 0;
        while (total < 4) { int n = input.Read(prefix, total, 4 - total); if (n == 0) { if (total == 0) return null; throw Failure("HOST_PROTOCOL_REJECTED"); } total += n; }
        uint length = (uint)(prefix[0] | prefix[1] << 8 | prefix[2] << 16 | prefix[3] << 24);
        if (length == 0 || length > FrameLimit) throw Failure("HOST_PROTOCOL_REJECTED");
        byte[] body = new byte[length]; total = 0;
        while (total < body.Length) { int n = input.Read(body, total, body.Length - total); if (n == 0) throw Failure("HOST_PROTOCOL_REJECTED"); total += n; }
        return body;
    }
    private static void Reply(Stream output, string request, string state, string code, Dictionary<string, object> proof) {
        Dictionary<string, object> value = new Dictionary<string, object> { {"v", 1}, {"requestId", request}, {"state", state}, {"code", code} };
        if (proof != null) { value.Add("instanceId", Text(proof, "instanceId")); value.Add("sourceHash", Text(proof, "sourceHash")); }
        byte[] body = Utf8.GetBytes(Json.Serialize(value)); if (body.Length > FrameLimit) throw Failure("HOST_PROTOCOL_REJECTED");
        byte[] prefix = BitConverter.GetBytes(body.Length); if (!BitConverter.IsLittleEndian) Array.Reverse(prefix);
        output.Write(prefix, 0, prefix.Length); output.Write(body, 0, body.Length); output.Flush();
    }
    private static string[] Arguments(string commandLine) {
        int count; IntPtr block = CommandLineToArgvW(commandLine, out count); if (block == IntPtr.Zero) throw Failure("PORT_OWNER_UNVERIFIED");
        try { string[] args = new string[count]; for (int i = 0; i < count; i++) args[i] = Marshal.PtrToStringUni(Marshal.ReadIntPtr(block, i * IntPtr.Size)); return args; }
        finally { LocalFree(block); }
    }
    private static string ReadOwner(ManagementObject process) {
        using (ManagementBaseObject result = process.InvokeMethod("GetOwnerSid", null, null)) {
            if (result == null || Convert.ToUInt32(result["ReturnValue"], CultureInfo.InvariantCulture) != 0) throw Failure("PORT_OWNER_UNVERIFIED");
            return result["Sid"] as string;
        }
    }
    private static bool MatchesArguments(string commandLine, Configuration config) {
        string[] args = Arguments(commandLine);
        return args.Length == 4 && String.Equals(args[0], config.Node, StringComparison.OrdinalIgnoreCase)
            && String.Equals(args[1], Path.Combine(config.Root, "companion", "server.cjs"), StringComparison.OrdinalIgnoreCase)
            && args[2] == "--repo-root" && String.Equals(args[3], config.Root, StringComparison.OrdinalIgnoreCase);
    }
    private static bool MatchesCandidate(string executable, string commandLine, Configuration config, Func<string> readOwner) {
        bool inspectable = !String.IsNullOrWhiteSpace(executable) && !String.IsNullOrWhiteSpace(commandLine);
        if (inspectable && (!String.Equals(executable, config.Node, StringComparison.OrdinalIgnoreCase) || !MatchesArguments(commandLine, config))) return false;

        // Only a definitively unrelated process can skip the WMI owner lookup.
        string owner = readOwner();
        if (String.IsNullOrWhiteSpace(owner)) throw Failure("PORT_OWNER_UNVERIFIED");
        if (owner != config.OwnerSid) return false;
        if (!inspectable) throw Failure("PORT_OWNER_UNVERIFIED");
        return true;
    }
    private static List<CompanionProcess> Discover(Configuration config, int excludeListener = 0) {
        string name = Path.GetFileName(config.Node).Replace("'", "''");
        string filter = "Name='" + name + "'";
        if (excludeListener != 0) filter += " AND ProcessId<>" + excludeListener.ToString(CultureInfo.InvariantCulture);
        return Candidates(config, filter, excludeListener != 0);
    }
    private static List<CompanionProcess> Candidates(Configuration config, string filter, bool peersOnly) {
        List<CompanionProcess> result = new List<CompanionProcess>();
        using (ManagementObjectSearcher search = new ManagementObjectSearcher("SELECT ProcessId,ExecutablePath,CommandLine,CreationDate FROM Win32_Process WHERE " + filter)) {
            search.Options.EnsureLocatable = true;
            using (ManagementObjectCollection rows = search.Get())
            foreach (ManagementObject row in rows) {
                using (row) {
                    string command = row["CommandLine"] as string;
                    // Only a separately proven listener can tolerate opaque non-listening peers.
                    if (peersOnly && (String.IsNullOrWhiteSpace(command) || !MatchesArguments(command, config))) continue;
                    if (MatchesCandidate(row["ExecutablePath"] as string, command, config, () => ReadOwner(row))) {
                        int pid = Convert.ToInt32(row["ProcessId"], CultureInfo.InvariantCulture);
                        string created = row["CreationDate"] as string;
                        if (pid <= 0 || created == null || !Regex.IsMatch(created, @"^\d{14}\.\d{6}[-+]\d{3}$")) throw Failure("PORT_OWNER_UNVERIFIED");
                        result.Add(new CompanionProcess { Id = pid, Created = ManagementDateTimeConverter.ToDateTime(created).ToUniversalTime() });
                    }
                }
            }
        }
        return result;
    }
    private static int Listener(Configuration config) {
        IPEndPoint[] listeners = IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners().Where(p => p.Port == config.Port).ToArray();
        if (listeners.Length == 0) return 0;
        if (listeners.Length != 1 || !listeners[0].Address.Equals(IPAddress.Loopback)) throw Failure("PORT_OWNER_UNVERIFIED");
        int size = 0; GetExtendedTcpTable(IntPtr.Zero, ref size, false, 2, 3, 0); if (size < 4) throw Failure("PORT_OWNER_UNVERIFIED");
        IntPtr table = Marshal.AllocHGlobal(size);
        try {
            uint error = GetExtendedTcpTable(table, ref size, false, 2, 3, 0);
            if (error == 122) throw new NetworkInformationException((int)error); // Table grew between reads.
            if (error != 0) throw Failure("PORT_OWNER_UNVERIFIED");
            int count = Marshal.ReadInt32(table), owner = 0, rowSize = Marshal.SizeOf(typeof(TcpRow));
            for (int i = 0; i < count; i++) {
                TcpRow row = (TcpRow)Marshal.PtrToStructure(IntPtr.Add(table, 4 + i * rowSize), typeof(TcpRow));
                int port = (int)(((row.LocalPort & 255) << 8) | ((row.LocalPort >> 8) & 255));
                if (row.State != 2 || port != config.Port) continue;
                if (owner != 0 || !new IPAddress(row.LocalAddress).Equals(IPAddress.Loopback) || row.ProcessId == 0 || row.ProcessId > Int32.MaxValue) throw Failure("PORT_OWNER_UNVERIFIED");
                owner = (int)row.ProcessId;
            }
            if (owner == 0) throw Failure("PORT_OWNER_UNVERIFIED"); return owner;
        } finally { Marshal.FreeHGlobal(table); }
    }
    private static List<CompanionProcess> Inspect(Configuration config, Stopwatch clock, double budget, DateTime expires, int expected, out int listener) {
        for (int attempt = 0; ; attempt++) {
            Remaining(clock, budget, expires);
            try {
                listener = Listener(config);
                if (expected != 0 && listener != expected) throw Failure("PORT_OWNER_UNVERIFIED");
                if (listener == 0) return Discover(config);
                expected = listener;
                List<CompanionProcess> owner = Candidates(config, "ProcessId=" + listener.ToString(CultureInfo.InvariantCulture), false);
                if (owner.Count != 1 || owner[0].Id != listener) throw Failure("PORT_OWNER_UNVERIFIED");
                if (Discover(config, listener).Count != 0) throw Failure("MULTIPLE_COMPANIONS");
                if (Listener(config) != listener) throw Failure("PORT_OWNER_UNVERIFIED");
                Remaining(clock, budget, expires);
                return owner;
            } catch (ManagementException) {
            } catch (COMException) {
            } catch (NetworkInformationException) {
            }
            if (attempt >= 2 || Remaining(clock, budget, expires) <= 50) throw Failure("PORT_OWNER_UNVERIFIED");
            Thread.Sleep(50);
        }
    }
    private static int Remaining(Stopwatch clock, double budget, DateTime expires) {
        int remaining = (int)Math.Floor(Math.Min(budget - clock.ElapsedMilliseconds, (expires - DateTime.UtcNow).TotalMilliseconds));
        if (remaining <= 0) throw Failure("HOST_REQUEST_EXPIRED"); return remaining;
    }
    private static Dictionary<string, object> Status(Configuration config, int processId, Stopwatch clock, double budget, DateTime expires) {
        HttpWebRequest request = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + config.Port.ToString(CultureInfo.InvariantCulture) + "/bootstrap/status");
        request.Method = "GET"; request.AllowAutoRedirect = false; request.Proxy = null; request.Timeout = Math.Min(500, Remaining(clock, budget, expires)); request.ReadWriteTimeout = request.Timeout;
        using (HttpWebResponse response = (HttpWebResponse)request.GetResponse()) {
            if (response.StatusCode != HttpStatusCode.OK || response.ContentLength > FrameLimit) throw Failure("COMPANION_IDENTITY_UNVERIFIED");
            using (Stream stream = response.GetResponseStream()) using (MemoryStream body = new MemoryStream()) {
                if (!stream.CanTimeout) throw Failure("COMPANION_IDENTITY_UNVERIFIED");
                byte[] buffer = new byte[1024]; int n;
                while (true) {
                    stream.ReadTimeout = Math.Min(500, Remaining(clock, budget, expires)); n = stream.Read(buffer, 0, buffer.Length); Remaining(clock, budget, expires);
                    if (n == 0) break; if (body.Length + n > FrameLimit) throw Failure("COMPANION_IDENTITY_UNVERIFIED"); body.Write(buffer, 0, n);
                }
                Dictionary<string, object> value = Map(Json.DeserializeObject(Utf8.GetString(body.ToArray())));
                Keys(value, "version", "instanceId", "pid", "sourceHash", "buildVersion", "ready", "provider"); Guid instance;
                if (Number(value, "version") != 1 || Number(value, "pid") != processId || !Guid.TryParseExact(Text(value, "instanceId"), "D", out instance)
                    || Text(value, "sourceHash") != config.SourceHash || Text(value, "buildVersion") != "0.0.6" || !Flag(value, "ready")) throw Failure("COMPANION_IDENTITY_UNVERIFIED");
                Dictionary<string, object> provider = Map(value["provider"]); Keys(provider, "running", "requestInFlight", "analysisResumePending", "forecastRefreshPending");
                foreach (string k in provider.Keys) Flag(provider, k);
                return value;
            }
        }
    }
    private static string Quote(string value) { return "\"" + value + "\""; }
    private static string IdentityTime(DateTime value) { return value.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.ffffff'Z'", CultureInfo.InvariantCulture); }
    private static Dictionary<string, object> LaunchState(Configuration config, out byte[] raw) {
        raw = null;
        string file = Path.Combine(config.Directory, "launch-state.json");
        if (!File.Exists(file)) return null;
        try {
            Canonical(file);
            Secure(file, config.OwnerSid, false); if (new FileInfo(file).Length > FrameLimit) throw Failure("LAUNCH_RECONCILIATION_REQUIRED");
            raw = File.ReadAllBytes(file); if (raw.Length > FrameLimit) throw Failure("LAUNCH_RECONCILIATION_REQUIRED");
            Dictionary<string, object> value = Parse(Utf8.GetString(raw)); Keys(value, "v", "state", "launchId", "sourceHash", "requestedAt", "pid", "createdAt", "instanceId");
            Guid launchId; DateTime requested;
            if (Number(value, "v") != 1 || !Guid.TryParseExact(Text(value, "launchId"), "D", out launchId) || Text(value, "sourceHash") != config.SourceHash
                || !DateTime.TryParse(Text(value, "requestedAt"), CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out requested) || requested > DateTime.UtcNow) throw Failure("LAUNCH_RECONCILIATION_REQUIRED");
            string state = Text(value, "state");
            if (state == "pending") { if (value["pid"] != null || value["createdAt"] != null || value["instanceId"] != null) throw Failure("LAUNCH_RECONCILIATION_REQUIRED"); }
            else if (state == "created" || state == "verified") {
                DateTime created;
                if (Number(value, "pid") <= 0 || !DateTime.TryParseExact(Text(value, "createdAt"), "yyyy-MM-dd'T'HH:mm:ss.ffffff'Z'", CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out created)) throw Failure("LAUNCH_RECONCILIATION_REQUIRED");
                Guid instance; if (value["instanceId"] != null && (!(value["instanceId"] is string) || !Guid.TryParseExact((string)value["instanceId"], "D", out instance))) throw Failure("LAUNCH_RECONCILIATION_REQUIRED");
                if (state == "verified" && value["instanceId"] == null) throw Failure("LAUNCH_RECONCILIATION_REQUIRED");
            } else throw Failure("LAUNCH_RECONCILIATION_REQUIRED");
            return value;
        } catch { throw Failure("LAUNCH_RECONCILIATION_REQUIRED"); }
    }
    private static bool ExpiredUnboundLaunch(Dictionary<string, object> launch, DateTime now) {
        DateTime requested, created;
        return Text(launch, "state") == "created" && launch["instanceId"] == null
            && DateTime.TryParse(Text(launch, "requestedAt"), CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out requested)
            && DateTime.TryParseExact(Text(launch, "createdAt"), "yyyy-MM-dd'T'HH:mm:ss.ffffff'Z'", CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out created)
            && requested <= created && created <= now
            && (now - requested).TotalMilliseconds > 20000;
    }
    private static bool OriginalPidAbsent(int pid) {
        try {
            using (ManagementObjectSearcher search = new ManagementObjectSearcher("SELECT ProcessId FROM Win32_Process WHERE ProcessId=" + pid.ToString(CultureInfo.InvariantCulture))) {
                search.Options.EnsureLocatable = true;
                using (ManagementObjectCollection rows = search.Get()) { return rows.Count == 0; }
            }
        } catch { throw Failure("LAUNCH_RECONCILIATION_REQUIRED"); }
    }
    private static void ConfirmDeadLaunch(Configuration config, Dictionary<string, object> launch, byte[] raw, Stopwatch clock, double budget, DateTime expires) {
        Remaining(clock, budget, expires);
        if (File.Exists(Path.Combine(config.Directory, "maintenance.json"))) throw Failure("MAINTENANCE_HOLD");
        if (!ExpiredUnboundLaunch(launch, DateTime.UtcNow) || !OriginalPidAbsent(Number(launch, "pid"))
            || Discover(config).Count != 0 || Listener(config) != 0) throw Failure("LAUNCH_RECONCILIATION_REQUIRED");
        byte[] current; LaunchState(config, out current);
        if (current == null || !raw.SequenceEqual(current)) throw Failure("LAUNCH_RECONCILIATION_REQUIRED");
        Remaining(clock, budget, expires);
    }
    private static void SecureTombstone(string file, string sid) {
        Canonical(file); Secure(file, sid, false);
        FileSecurity acl = File.GetAccessControl(file);
        if (!acl.AreAccessRulesProtected) throw Failure("LAUNCH_RECONCILIATION_REQUIRED");
        bool owned = false;
        foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier))) {
            string who = rule.IdentityReference.Value;
            if (rule.IsInherited || rule.AccessControlType != AccessControlType.Allow || rule.FileSystemRights != FileSystemRights.FullControl
                || (who != sid && who != "S-1-5-18" && who != "S-1-5-32-544")) throw Failure("LAUNCH_RECONCILIATION_REQUIRED");
            if (who == sid) owned = true;
        }
        if (!owned) throw Failure("LAUNCH_RECONCILIATION_REQUIRED");
    }
    private static void ArchiveDeadLaunch(Configuration config, Dictionary<string, object> launch, byte[] raw) {
        string name = "launch-retired-" + Guid.Parse(Text(launch, "launchId")).ToString("D") + ".json";
        string target = Canonical(Path.Combine(config.Directory, name));
        try {
            if (!File.Exists(target)) {
                if (System.IO.Directory.EnumerateFileSystemEntries(config.Directory, "launch-retired-*.json").Take(32).Count() >= 32) throw Failure("LAUNCH_RECONCILIATION_REQUIRED");
                FileSecurity acl = new FileSecurity(); acl.SetAccessRuleProtection(true, false); acl.SetOwner(new SecurityIdentifier(config.OwnerSid));
                foreach (string sid in new string[] { config.OwnerSid, "S-1-5-18", "S-1-5-32-544" }) acl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(sid), FileSystemRights.FullControl, AccessControlType.Allow));
                using (FileStream file = new FileStream(target, FileMode.CreateNew, FileSystemRights.Write, FileShare.None, 4096, FileOptions.WriteThrough, acl)) { file.Write(raw, 0, raw.Length); file.Flush(true); }
            }
            SecureTombstone(target, config.OwnerSid);
            if (new FileInfo(target).Length > FrameLimit || !raw.SequenceEqual(File.ReadAllBytes(target))) throw Failure("LAUNCH_RECONCILIATION_REQUIRED");
        } catch { throw Failure("LAUNCH_RECONCILIATION_REQUIRED"); }
    }
    private static void SaveLaunchState(Configuration config, Dictionary<string, object> value) {
        string target = Path.Combine(config.Directory, "launch-state.json"), temporary = Path.Combine(config.Directory, "launch-state-" + Guid.NewGuid().ToString("N") + ".tmp");
        byte[] body = Utf8.GetBytes(Json.Serialize(value)); if (body.Length > FrameLimit) throw Failure("LAUNCH_RECONCILIATION_REQUIRED");
        try {
            using (FileStream file = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.WriteThrough)) { file.Write(body, 0, body.Length); file.Flush(true); }
            FileSecurity acl = new FileSecurity(); acl.SetAccessRuleProtection(true, false); acl.SetOwner(new SecurityIdentifier(config.OwnerSid));
            foreach (string sid in new string[] { config.OwnerSid, "S-1-5-18", "S-1-5-32-544" }) acl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(sid), FileSystemRights.FullControl, AccessControlType.Allow));
            File.SetAccessControl(temporary, acl);
            Secure(temporary, config.OwnerSid, false);
            if (File.Exists(target)) File.Replace(temporary, target, null); else File.Move(temporary, target);
            Secure(target, config.OwnerSid, false);
        } catch { throw Failure("LAUNCH_RECONCILIATION_REQUIRED"); }
        finally { try { if (File.Exists(temporary)) File.Delete(temporary); } catch { } }
    }
    private static Process Start(Configuration config) {
        ProcessStartInfo info = new ProcessStartInfo(config.Node, Quote(Path.Combine(config.Root, "companion", "server.cjs")) + " --repo-root " + Quote(config.Root));
        info.WorkingDirectory = config.Root; info.UseShellExecute = false; info.CreateNoWindow = true;
        info.RedirectStandardInput = true; info.RedirectStandardOutput = true; info.RedirectStandardError = true;
        info.EnvironmentVariables["EXTENSION_ID"] = config.ExtensionId; info.EnvironmentVariables.Remove("NODE_OPTIONS"); info.EnvironmentVariables.Remove("NODE_PATH");
        Process child = new Process { StartInfo = info }; child.OutputDataReceived += delegate { }; child.ErrorDataReceived += delegate { };
        if (!child.Start()) throw Failure("STARTUP_FAILED"); child.StandardInput.Close(); child.BeginOutputReadLine(); child.BeginErrorReadLine(); return child;
    }
    private static Dictionary<string, object> Ensure(Configuration config, DateTime expires, out bool started) {
        started = false; Stopwatch clock = Stopwatch.StartNew(); double budget = Math.Min(20000, (expires - DateTime.UtcNow).TotalMilliseconds);
        if (budget <= 0) throw Failure("HOST_REQUEST_EXPIRED");
        MutexSecurity security = new MutexSecurity(); security.AddAccessRule(new MutexAccessRule(new SecurityIdentifier(config.OwnerSid), MutexRights.FullControl, AccessControlType.Allow));
        bool created; string name = "Local\\PMAI.Companion." + Hash(Utf8.GetBytes(config.OwnerSid + "\n" + config.Root.ToUpperInvariant() + "\n" + config.Port)).Substring(0, 32);
        using (Mutex mutex = new Mutex(false, name, out created, security)) {
            bool held = false;
            try {
                try { held = mutex.WaitOne((int)Math.Max(1, budget)); } catch (AbandonedMutexException) { held = true; }
                if (!held) throw Failure("STARTUP_BUSY");
                byte[] launchRaw; Dictionary<string, object> launch = LaunchState(config, out launchRaw);
                if (launch != null && Text(launch, "state") == "pending") throw Failure("LAUNCH_RECONCILIATION_REQUIRED");
                Process launchedChild = null;
                while (clock.ElapsedMilliseconds < budget && DateTime.UtcNow < expires) {
                    if (File.Exists(Path.Combine(config.Directory, "maintenance.json"))) throw Failure("MAINTENANCE_HOLD");
                    int listener;
                    List<CompanionProcess> processes = Inspect(config, clock, budget, expires, 0, out listener);
                    if (processes.Count > 1) throw Failure("MULTIPLE_COMPANIONS");
                    bool unverified = launch != null && Text(launch, "state") == "created";
                    if (unverified && processes.Count == 0 && launchedChild != null && !launchedChild.HasExited) { Thread.Sleep(100); continue; }
                    if (unverified && processes.Count == 0 && listener == 0 && !started && launchedChild == null) {
                        if (!ExpiredUnboundLaunch(launch, DateTime.UtcNow) || !OriginalPidAbsent(Number(launch, "pid"))) throw Failure("LAUNCH_RECONCILIATION_REQUIRED");
                        ConfirmDeadLaunch(config, launch, launchRaw, clock, budget, expires);
                        ArchiveDeadLaunch(config, launch, launchRaw);
                        ConfirmDeadLaunch(config, launch, launchRaw, clock, budget, expires);
                        launch = null; unverified = false;
                    }
                    if (unverified && (processes.Count != 1 || processes[0].Id != Number(launch, "pid") || IdentityTime(processes[0].Created) != Text(launch, "createdAt"))) throw Failure("LAUNCH_RECONCILIATION_REQUIRED");
                    if (listener != 0) {
                        CompanionProcess process = processes[0]; Dictionary<string, object> status;
                        try { status = Status(config, process.Id, clock, budget, expires); } catch (WebException) { Thread.Sleep(100); continue; }
                        List<CompanionProcess> recheck = Inspect(config, clock, budget, expires, process.Id, out listener);
                        if (recheck[0].Created != process.Created) throw Failure("PORT_OWNER_UNVERIFIED");
                        if (File.Exists(Path.Combine(config.Directory, "maintenance.json"))) throw Failure("MAINTENANCE_HOLD");
                        if (unverified) {
                            if (launch["instanceId"] != null && (string)launch["instanceId"] != Text(status, "instanceId")) throw Failure("LAUNCH_RECONCILIATION_REQUIRED");
                            if (launch["instanceId"] == null) { launch["instanceId"] = Text(status, "instanceId"); SaveLaunchState(config, launch); }
                            if (Map(status["provider"]).Values.Any(v => !(v is bool) || (bool)v)) throw Failure("NEW_COMPANION_NOT_STOPPED");
                            launch["state"] = "verified"; SaveLaunchState(config, launch); started = true;
                        }
                        if (clock.ElapsedMilliseconds >= budget || DateTime.UtcNow >= expires) throw Failure("HOST_REQUEST_EXPIRED");
                        return status;
                    }
                    if (processes.Count == 0) {
                        if (started) { Thread.Sleep(100); continue; }
                        if (Listener(config) != 0) continue;
                        if (File.Exists(Path.Combine(config.Directory, "maintenance.json"))) throw Failure("MAINTENANCE_HOLD");
                        if (clock.ElapsedMilliseconds >= budget || DateTime.UtcNow >= expires) throw Failure("HOST_REQUEST_EXPIRED");
                        launch = new Dictionary<string, object> { {"v", 1}, {"state", "pending"}, {"launchId", Guid.NewGuid().ToString("D")}, {"sourceHash", config.SourceHash}, {"requestedAt", DateTime.UtcNow.ToString("O")}, {"pid", null}, {"createdAt", null}, {"instanceId", null} };
                        SaveLaunchState(config, launch); Remaining(clock, budget, expires);
                        launchedChild = Start(config); started = true;
                        launch["state"] = "created"; launch["pid"] = launchedChild.Id; launch["createdAt"] = IdentityTime(launchedChild.StartTime); SaveLaunchState(config, launch);
                        Remaining(clock, budget, expires); throw Failure("STARTUP_BUSY");
                    }
                    Thread.Sleep(100);
                }
                throw Failure("STARTUP_TIMEOUT");
            } finally { if (held) mutex.ReleaseMutex(); }
        }
    }
    public static int Main(string[] arguments) {
        Stream input = Console.OpenStandardInput(), output = Console.OpenStandardOutput();
        while (true) {
            string id = null;
            try {
                byte[] frame = ReadFrame(input); if (frame == null) return 0;
                string text;
                try { text = Utf8.GetString(frame); } catch (DecoderFallbackException) { throw Failure("HOST_PROTOCOL_REJECTED"); }
                Dictionary<string, object> message = Parse(text); Keys(message, "v", "op", "requestId", "expiresAt");
                if (Regex.Matches(text, "\\\"(?:v|op|requestId|expiresAt)\\\"\\s*:").Count != 4) throw Failure("HOST_PROTOCOL_REJECTED");
                Guid requestId; if (!Guid.TryParseExact(Text(message, "requestId"), "D", out requestId)) throw Failure("HOST_PROTOCOL_REJECTED"); id = requestId.ToString("D");
                if (Number(message, "v") != 1 || Text(message, "op") != "ENSURE_STATUS") throw Failure("HOST_PROTOCOL_REJECTED");
                DateTime expires; string deadline = Text(message, "expiresAt");
                if (!Regex.IsMatch(deadline, "^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$") || !DateTime.TryParse(deadline, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out expires)) throw Failure("HOST_PROTOCOL_REJECTED");
                double ahead = (expires - DateTime.UtcNow).TotalMilliseconds; if (ahead <= 0 || ahead > 20000) throw Failure("HOST_REQUEST_EXPIRED");
                Configuration config = LoadConfiguration(arguments); bool started; Dictionary<string, object> proof = Ensure(config, expires, out started);
                Reply(output, id, started ? "ready_started" : "ready_preserved", "COMPANION_READY", proof);
            } catch (HostFailure error) { try { Reply(output, id, error.Code == "STARTUP_BUSY" ? "starting" : "blocked", error.Code, null); if (id == null) return 1; } catch { return 1; } }
            catch (Exception) { try { Reply(output, id, "blocked", "HOST_UNAVAILABLE", null); } catch { return 1; } }
        }
    }
}
