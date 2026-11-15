'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {execFileSync} = require('node:child_process');

function createCredentialStore({platform = process.platform, directory = process.env.LOCALAPPDATA} = {}) {
  if (platform !== 'win32' || !directory || !path.isAbsolute(directory)) return {supported:false};
  const folder = path.join(directory, 'PredictionMarketAI');
  const target = path.join(folder, 'jev-key.dpapi');
  function transform(input, operation) {
    const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $inputText=[Console]::In.ReadToEnd(); " +
      (operation === 'protect'
        ? "$bytes=[Text.Encoding]::UTF8.GetBytes($inputText); $result=[Security.Cryptography.ProtectedData]::Protect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($result))"
        : "$bytes=[Convert]::FromBase64String($inputText); $result=[Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Text.Encoding]::UTF8.GetString($result))");
    return execFileSync('powershell.exe', ['-NoProfile','-NonInteractive','-Command',script],
      {input, encoding:'utf8', windowsHide:true, timeout:10000, maxBuffer:16384, stdio:['pipe','pipe','pipe']});
  }
  return {
    supported:true,
    load() {
      let cipher;
      try { cipher = fs.readFileSync(target, 'utf8'); }
      catch (error) { if (error.code === 'ENOENT') return null; throw Error('credential load failed'); }
      if (cipher.length > 16384) throw Error('credential load failed');
      try { return transform(cipher, 'unprotect'); } catch { throw Error('credential load failed'); }
    },
    save(key) {
      let temporary;
      try {
        const cipher = transform(key, 'protect');
        fs.mkdirSync(folder, {recursive:true});
        temporary = path.join(folder, `jev-${crypto.randomBytes(16).toString('hex')}.tmp`);
        fs.writeFileSync(temporary, cipher, {flag:'wx'});
        fs.renameSync(temporary, target);
      } catch { throw Error('credential save failed'); }
      finally { if (temporary) try { fs.unlinkSync(temporary); } catch {} }
    },
    forget() {
      try { fs.unlinkSync(target); } catch (error) { if (error.code !== 'ENOENT') throw Error('credential removal failed'); }
    },
  };
}
module.exports = {createCredentialStore};
