'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { once } = require('node:events');
const http = require('node:http');
const path = require('node:path');
const { promisify } = require('node:util');

// Compile the real host against synthetic WMI rows. Windows still owns the TCP
// table and the loopback HTTP exchange, including the PID in the status reply.
const script = String.raw`
$ErrorActionPreference = 'Stop'
$source = [IO.File]::ReadAllText($env:PMAI_FIXTURE_SOURCE)
$rows = @'
class ManagementBaseObject : Dictionary<string, object>, IDisposable {
    public void Dispose() {}
}
class ManagementObject : ManagementBaseObject {
    public ManagementBaseObject InvokeMethod(string method, object input, object options) {
        if (method != "GetOwnerSid") throw new InvalidOperationException();
        string owner = (string)this["Owner"];
        return new ManagementBaseObject { {"ReturnValue", owner == null ? 2 : 0}, {"Sid", owner} };
    }
}
class ManagementObjectCollection : List<ManagementObject>, IDisposable {
    public void Dispose() {}
}
class ManagementObjectSearcher : IDisposable {
    public static int ListenerPid, ListenerReads;
    public static string Scenario;
    public static string Sid = WindowsIdentity.GetCurrent().User.Value;
    public const string Node = @"C:\Synthetic Node\node.exe", Root = @"C:\Synthetic Market";
    private string filter;
    public EnumerationOptions Options = new EnumerationOptions();
    public ManagementObjectSearcher(string query) {
        filter = query.Substring(query.IndexOf(" WHERE ", StringComparison.Ordinal) + 7);
    }
    public void Dispose() {}
    public ManagementObjectCollection Get() {
        var table = new System.Data.DataTable();
        table.Columns.Add("ProcessId", typeof(int));
        foreach (string key in new[] {"Name","ExecutablePath","CommandLine","CreationDate","Owner"}) table.Columns.Add(key);
        string command = "\"" + Node + "\" \"" + Root + "\\companion\\server.cjs\" --repo-root \"" + Root + "\"";
        const string created = "20261122010000.000001+000";
        if (Scenario == "opaque-peer" || Scenario == "cold-opaque" || Scenario == "duplicate")
            table.Rows.Add(ListenerPid+8, "node.exe", null, null, created, null);
        if (Scenario == "unrelated-peer")
            table.Rows.Add(ListenerPid+4, "node.exe", null, command + " --extra", created, null);
        if (Scenario == "incomplete-match")
            table.Rows.Add(ListenerPid+4, "node.exe", null, command, created, Sid);
        if (Scenario == "duplicate" || Scenario == "unresolved-match" || (Scenario == "late-peer" && ListenerReads > 1))
            table.Rows.Add(ListenerPid+4, "node.exe", Node, command, created, Scenario == "unresolved-match" ? null : Sid);
        if (Scenario != "cold-opaque") table.Rows.Add(ListenerPid, "node.exe", Node, command, created, Sid);
        var result = new ManagementObjectCollection();
        foreach (System.Data.DataRow data in table.Select(filter)) {
            var row = new ManagementObject();
            foreach (System.Data.DataColumn field in table.Columns)
                row[field.ColumnName] = data.IsNull(field) ? null : data[field];
            if ((int)row["ProcessId"] == ListenerPid) {
                ListenerReads++;
                if (Scenario == "transient" && ListenerReads == 1) throw new ManagementException();
                if (Scenario == "persistent" || (Scenario == "transient-post" && ListenerReads == 2)) throw new COMException();
                if (Scenario == "missing" || (Scenario == "gone" && ListenerReads > 1)) continue;
                if (Scenario == "reused" && ListenerReads > 1) row["CreationDate"] = "20261122010000.000002+000";
                if (Scenario == "no-creation") row["CreationDate"] = null;
                if (Scenario == "unknown-creation") row["CreationDate"] = "20261122010000.******+000";
                if (Scenario == "opaque-listener") row["CommandLine"] = null;
                if (Scenario == "wrong-image") row["ExecutablePath"] = @"C:\Other\node.exe";
                if (Scenario == "wrong-args") row["CommandLine"] = command + " --extra";
                if (Scenario == "foreign-owner") row["Owner"] = "other";
                if (Scenario == "no-owner" || (Scenario == "lost-owner" && ListenerReads > 1)) row["Owner"] = null;
            }
            result.Add(row);
        }
        return result;
    }
}
public static class ListenerFixture {
    public static string Run(int pid, int port, string scenario) {
        ManagementObjectSearcher.ListenerPid = pid;
        ManagementObjectSearcher.ListenerReads = 0;
        ManagementObjectSearcher.Scenario = scenario;
        var type = typeof(CompanionHost);
        const System.Reflection.BindingFlags hidden = System.Reflection.BindingFlags.NonPublic;
        var config = type.GetNestedType("Configuration", hidden);
        object value = Activator.CreateInstance(config, true);
        var settings = new Dictionary<string,object> {
            {"Node", ManagementObjectSearcher.Node}, {"Root", ManagementObjectSearcher.Root},
            {"OwnerSid",ManagementObjectSearcher.Sid}, {"Port",port}, {"SourceHash",new string('a',64)},
            {"Directory", Path.Combine(Path.GetTempPath(),Guid.NewGuid().ToString("N"))}
        };
        foreach (var entry in settings) config.GetField(entry.Key, hidden | System.Reflection.BindingFlags.Instance).SetValue(value,entry.Value);
        var args = new object[] { value, DateTime.UtcNow.AddSeconds(5), false };
        try {
            var ensure = type.GetMethod("Ensure",hidden | System.Reflection.BindingFlags.Static);
            var proof = (Dictionary<string,object>)ensure.Invoke(null,args);
            return (bool)args[2] ? "UNEXPECTED_START" : (string)proof["instanceId"];
        } catch (System.Reflection.TargetInvocationException error) {
            var failure = error.InnerException as HostFailure;
            return failure == null ? error.InnerException.GetType().Name : failure.Code;
        }
    }
}
'@
Add-Type -TypeDefinition ($source + [Environment]::NewLine + $rows) -ReferencedAssemblies System.Management,System.Web.Extensions,System.Data,System.Xml,System.Core
foreach ($item in ($env:PMAI_FIXTURE_ROWS | ConvertFrom-Json)) {
    [ListenerFixture]::Run([int]$env:PMAI_FIXTURE_PID,$item.port,$item.name)
}
`;

test('compiled listener verification isolates opaque Node peers and requires stable Windows and HTTP identity', async t => {
  const blocked = 'PORT_OWNER_UNVERIFIED';
  const instanceId = crypto.randomUUID();
  const cases = [
    ['opaque-peer', instanceId, 1],
    ['unrelated-peer', instanceId, 1],
    ['duplicate', 'MULTIPLE_COMPANIONS', 0],
    ['late-peer', 'MULTIPLE_COMPANIONS', 1],
    ['incomplete-match', blocked, 0],
    ['unresolved-match', blocked, 0],
    ['opaque-listener', blocked, 0],
    ['missing', blocked, 0],
    ['wrong-image', blocked, 0],
    ['wrong-args', blocked, 0],
    ['foreign-owner', blocked, 0],
    ['no-owner', blocked, 0],
    ['no-creation', blocked, 0],
    ['unknown-creation', blocked, 0],
    ['gone', blocked, 1],
    ['port-closed', blocked, 1],
    ['reused', blocked, 1],
    ['lost-owner', blocked, 1],
    ['wrong-source', 'COMPANION_IDENTITY_UNVERIFIED', 1],
    ['wrong-pid', 'COMPANION_IDENTITY_UNVERIFIED', 1],
    ['transient', instanceId, 1],
    ['transient-post', instanceId, 1],
    ['persistent', blocked, 0],
    ['cold-opaque', blocked, 0],
  ];
  const probes = [];
  for (const [name] of cases) {
    const probe = {name, requests:0};
    const server = http.createServer((req, res) => {
      assert.equal(req.method, 'GET');
      assert.equal(req.url, '/bootstrap/status');
      probe.requests++;
      if (name === 'port-closed') server.close();
      res.end(JSON.stringify({
        version:1, instanceId, pid:process.pid + Number(name === 'wrong-pid'),
        sourceHash:(name === 'wrong-source' ? 'b' : 'a').repeat(64), buildVersion:'0.0.6', ready:true,
        provider:{running:true, requestInFlight:false, analysisResumePending:false, forecastRefreshPending:false},
      }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    probe.port = server.address().port;
    assert.notEqual(probe.port, 8765);
    t.after(() => server.listening && new Promise(resolve => server.close(resolve)));
    if (name === 'cold-opaque') await new Promise(resolve => server.close(resolve));
    probes.push(probe);
  }
  const shell = path.join(process.env.WINDIR, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const {stdout} = await promisify(execFile)(shell, ['-NoProfile','-NonInteractive','-Command',script], {
    windowsHide:true, timeout:30000,
    env:{...process.env, PMAI_FIXTURE_PID:String(process.pid), PMAI_FIXTURE_ROWS:JSON.stringify(probes),
      PMAI_FIXTURE_SOURCE:path.resolve(__dirname, '../native/CompanionHost.cs')},
  });
  const outcomes = stdout.trim().split(/\r?\n/);
  assert.deepEqual(probes.map(({name, requests}, i) => [name, outcomes[i], requests]), cases);
});
