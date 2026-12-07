import { execFile } from 'node:child_process';
import { mkdir, rename, writeFile, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec=promisify(execFile);
const root=fileURLToPath(new URL('../',import.meta.url));
const label='com.super.github-to-gitlab-sync';
const domain=`gui/${process.getuid()}`;
const job=domain+'/'+label;
const launchAgents=join(homedir(),'Library','LaunchAgents');
const cache=join(root,'.sync-cache');
const plist=join(launchAgents,label+'.plist');
const temporary=plist+'.new';
const out=join(cache,'upstream-sync.log');
const err=join(cache,'upstream-sync.err.log');
const args=[process.execPath,'--env-file='+join(root,'.env'),join(root,'src','upstream-sync.mjs')];

const xml=value=>String(value).replace(/[&<>"']/g,char=>({
  '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;',
})[char]);
const element=value=>'<string>'+xml(value)+'</string>';
const wrapper=`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>${element(label)}
    <key>ProgramArguments</key>
    <array>
      ${args.map(element).join('\n      ')}
    </array>
    <key>WorkingDirectory</key>${element(root)}
    <key>EnvironmentVariables</key>
    <dict>
      <key>PATH</key>${element('/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin')}
    </dict>
    <key>StartCalendarInterval</key>
    <dict>
      <key>Hour</key><integer>20</integer>
      <key>Minute</key><integer>0</integer>
    </dict>
    <key>StandardOutPath</key>${element(out)}
    <key>StandardErrorPath</key>${element(err)}
  </dict>
</plist>
`;

async function install() {
  if(process.platform!=='darwin')throw new Error('This schedule installer requires macOS');
  await exec(process.execPath,[...args.slice(1),'--check-auth'],{cwd:root,timeout:90000});
  await mkdir(cache,{recursive:true,mode:0o700});
  await mkdir(launchAgents,{recursive:true});
  await writeFile(temporary,wrapper,{mode:0o600});
  try {
    await exec('/usr/bin/plutil',['-lint',temporary]);
    const old=await exec('/bin/launchctl',['print',job]).catch(()=>null);
    if(old){
      if(/\bpid\s*=\s*\d+/.test(old.stdout))throw new Error('The previous scheduled sync is running');
      await exec('/bin/launchctl',['bootout',job]);
    }
    await rename(temporary,plist);
    await exec('/bin/launchctl',['bootstrap',domain,plist]);
    await exec('/bin/launchctl',['enable',job]);
    await exec('/bin/launchctl',['print',job]);
    console.log(JSON.stringify({label,plist,time:'20:00',timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,log:out,errorLog:err}));
  } finally {
    await unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error;});
  }
}

install().catch(error=>{
  const output=error.stderr?.trim()||error.message;
  console.error(output);
  process.exitCode=1;
});
