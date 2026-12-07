import { execFile } from 'node:child_process';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isSyncHour, syncTimeZone } from './run-scheduled-sync.mjs';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '');
const name = 'github-to-gitlab-sync';
const schedule = '0 3,4 * * *';
const cache = join(root, '.sync-cache');
const oxfile = join(cache, 'oxmgr.toml');
const launcher = join(root, 'scripts', 'run-scheduled-sync.mjs');
const envFile = '--env-file=' + join(root, '.env');
const upstream = join(root, 'src', 'upstream-sync.mjs');
const jobPath = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
const command = [process.execPath, envFile, launcher]
  .map(value => "'" + value.replaceAll("'", "'\\''") + "'").join(' ');

const definition = `[[apps]]
name = ${JSON.stringify(name)}
command = ${JSON.stringify(command)}
cwd = ${JSON.stringify(root)}
schedule = ${JSON.stringify(schedule)}
restart_policy = "never"

[apps.env]
PATH = ${JSON.stringify(jobPath)}
`;

const launchctl = '/bin/launchctl';
const previousLabel = 'com.super.github-to-gitlab-sync';
const previousJob = `gui/${process.getuid()}/${previousLabel}`;
const previousPlist = join(homedir(), 'Library', 'LaunchAgents', previousLabel + '.plist');

async function legacyState() {
  let service = '';
  try {
    service = (await exec(launchctl, ['print', previousJob])).stdout;
  } catch (error) {
    if (!/Could not find service/i.test(error.stderr ?? '')) throw error;
  }
  let args;
  try {
    args = JSON.parse((await exec('/usr/bin/plutil', ['-extract', 'ProgramArguments', 'json', '-o', '-', previousPlist])).stdout);
  } catch (error) {
    if (!/does not exist|No such file/i.test((error.stderr ?? '') + (error.stdout ?? ''))) throw error;
  }
  if (args && !args.includes(upstream)) throw new Error('The old LaunchAgent points to a different project');
  if (service && !service.split('\n').some(line => line.trim() === 'path = ' + previousPlist)) {
    throw new Error('The loaded LaunchAgent points to a different plist');
  }
  return { loaded: Boolean(service), hasPlist: Boolean(args) };
}

async function retireLegacy(previous) {
  if (!previous.loaded && !previous.hasPlist) return;
  if (previous.loaded) await exec(launchctl, ['bootout', previousJob]);
  await exec(launchctl, ['disable', previousJob]);
  if (previous.hasPlist) await unlink(previousPlist);
  const after = await legacyState();
  if (after.loaded || after.hasPlist) throw new Error('The previous LaunchAgent is still installed');
}

function nextRunFrom(row) {
  if (!Number.isFinite(row.next_run_at)) throw new Error('Oxmgr did not report a next run time');
  let tick = new Date(row.next_run_at * 1000);
  for (let candidate = 0; candidate < 3; candidate++) {
    if (isSyncHour(tick)) return tick;
    const untilNextTick = tick.getUTCHours() === 3 ? 1 : 23;
    tick = new Date(+tick + untilNextTick * 3600000);
  }
  throw new Error('Oxmgr next run does not match the configured sync time');
}

async function registeredJob() {
  const processes = JSON.parse((await exec('oxmgr', ['list', '--json'])).stdout);
  return processes.find(process => process.name === name);
}

function matchesSchedule(job) {
  // Oxmgr's process listing omits the stored job environment.
  return job?.desired_state === 'running' && ['scheduled', 'running'].includes(job.status) &&
    job.schedule === schedule && job.cwd === root && job.command === process.execPath &&
    job.restart_policy === 'never' &&
    JSON.stringify(job.args) === JSON.stringify([envFile, launcher]);
}

async function install() {
  if (process.platform !== 'darwin') throw new Error('This migration script is configured for macOS');
  await exec(process.execPath, [envFile, upstream, '--check-auth'], { cwd: root, timeout: 90000 });
  const legacy = await legacyState();
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const temporary = join(cache, 'oxmgr.' + process.pid + '.toml');
  try {
    await writeFile(temporary, definition, { mode: 0o600 });
    await exec('oxmgr', ['validate', '--only', name, temporary]);
    await rename(temporary, oxfile);
    let job = await registeredJob();
    if (!matchesSchedule(job)) {
      if (job?.status === 'running') throw new Error('The existing Oxmgr sync is running');
      await exec('oxmgr', ['apply', '--only', name, oxfile]);
      job = await registeredJob();
    }
    if (!matchesSchedule(job)) throw new Error('Oxmgr did not register the expected scheduled job');
    const nextRun = nextRunFrom(job);
    await retireLegacy(legacy);
    console.log(JSON.stringify({
      name, oxfile, time: '20:00', timezone: syncTimeZone, nextRun: nextRun.toISOString(),
      stdout: job.stdout_log, stderr: job.stderr_log, previousLaunchAgentRetired: legacy.loaded || legacy.hasPlist,
    }));
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

install().catch(error => {
  console.error(error.stderr?.trim() || error.message);
  process.exitCode = 1;
});
