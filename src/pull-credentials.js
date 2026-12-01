import {spawn} from 'node:child_process';
import {PullError} from './pull-policy.js';

/** CredRead runs under the interactive developer token. Secrets travel only over an anonymous pipe. */
export async function readWindowsCredentials(tenant, mode, {platform = process.platform, spawnImpl = spawn} = {}) {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(tenant) || !['published', 'drafts'].includes(mode)) throw new PullError('Invalid credential target.');
  if (platform !== 'win32') throw new PullError('Pull credentials require the developer Windows Credential Manager.');
  const target = `LDA/Graph/${tenant}/${mode}`;
  const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
try {
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class GraphPullVault {
 [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct Credential {
  public UInt32 Flags, Type; public string TargetName, Comment; public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
  public UInt32 CredentialBlobSize; public IntPtr CredentialBlob; public UInt32 Persist, AttributeCount;
  public IntPtr Attributes; public string TargetAlias, UserName;
 }
 [DllImport("Advapi32.dll", EntryPoint="CredReadW", CharSet=CharSet.Unicode, SetLastError=true)] public static extern bool Read(string target, UInt32 type, UInt32 flags, out IntPtr pointer);
 [DllImport("Advapi32.dll")] public static extern void CredFree(IntPtr pointer);
}
'@
$pointer = [IntPtr]::Zero
if (-not [GraphPullVault]::Read('${target}', 1, 0, [ref]$pointer)) { exit 2 }
try {
 $credential = [Runtime.InteropServices.Marshal]::PtrToStructure($pointer, [type][GraphPullVault+Credential])
 $password = [Runtime.InteropServices.Marshal]::PtrToStringUni($credential.CredentialBlob, $credential.CredentialBlobSize / 2)
 @{username=$credential.UserName; password=$password} | ConvertTo-Json -Compress
} finally { [GraphPullVault]::CredFree($pointer) }
} catch { exit 2 }
`;
  return new Promise((resolve, reject) => {
    const child = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']});
    let output = ''; let done = false;
    const timer = setTimeout(() => { child.kill(); finish(); }, 10000);
    const finish = value => { if (done) return; done = true; clearTimeout(timer); output = ''; value ? resolve(value) : reject(new PullError('Developer credential unavailable. Add a Generic Credential in Windows Credential Manager for ' + target + '.')); };
    child.stdout.on('data', chunk => { output += chunk; if (output.length > 16384) { child.kill(); finish(); } });
    child.on('error', () => finish());
    child.on('close', code => {
      if (code !== 0) return finish();
      try {
        const value = JSON.parse(output.replace(/^\uFEFF/, ''));
        if (!value.password || (mode === 'drafts' && !value.username)) return finish();
        finish(mode === 'published' ? {singleKey: value.password} : {appKey: value.username, secret: value.password});
      } catch { finish(); }
    });
  });
}
