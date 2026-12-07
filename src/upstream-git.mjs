import { execFile } from 'node:child_process';
import { access, mkdir, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const exec = promisify(execFile);
const heads = 'refs/heads/';
const tags = 'refs/tags/';

export function projectPath(name) {
  return name.replace(/^[-_.]+|[-_.]+$/g, '').replace(/\.git$/, '').replace(/\.atom$/, '');
}

function configFor(endpoint, user, token) {
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.https://${endpoint}/.extraHeader`,
    GIT_CONFIG_VALUE_0: 'Authorization: Basic ' + Buffer.from(`${user}:${token}`).toString('base64'),
  };
}

export function gitSync({ owner, namespace, githubToken, gitlabToken, cache, gitCommand = 'git', redact }) {
  const github = configFor('github.com', 'x-access-token', githubToken);
  const gitlab = configFor('gitlab.com', 'oauth2', gitlabToken);

  async function git(args, { directory, auth, timeout = 60000, allowedExitCode } = {}) {
    const env = { ...process.env, ...auth, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/false' };
    delete env.GITHUB_TOKEN;
    delete env.GITLAB_TOKEN;
    try {
      const fullArgs = [...(directory ? ['--git-dir', directory] : []), '-c', 'credential.helper=', ...args];
      const { stdout } = await exec(gitCommand, fullArgs, { env, timeout, maxBuffer: 4 * 1024 * 1024 });
      return stdout;
    } catch (error) {
      if (allowedExitCode !== undefined && error.code === allowedExitCode) return null;
      throw new Error(redact((error.stderr || error.message).trim()).slice(0, 350));
    }
  }

  function cloneUrl(host, account, path) {
    return `https://${host}/${encodeURIComponent(account)}/${encodeURIComponent(path)}.git`;
  }

  async function refs(url, auth) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const output = await git(['ls-remote', '--refs', '--heads', '--tags', url], { auth, timeout: 20000 });
        return new Map(output.trim().split('\n').filter(Boolean).map(line => line.split('\t').reverse()));
      } catch (error) {
        if (attempt === 2) throw error;
        await delay(1000 * (attempt + 1));
      }
    }
  }

  async function localRepository(target) {
    const directory = join(cache, 'repositories', target + '.git');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      await access(join(directory, 'HEAD'), constants.R_OK);
    } catch {
      await git(['init', '--bare', directory]);
    }
    return directory;
  }

  async function receive(directory, source) {
    await git(
      ['fetch', '--prune', '--no-tags', '--no-recurse-submodules', source,
        '+refs/heads/*:refs/upstream/heads/*', '+refs/tags/*:refs/upstream/tags/*'],
      { directory, auth: github, timeout: 600000 },
    );
    const stored = await git(
      ['for-each-ref', '--format=%(objectname)%09%(refname)', 'refs/upstream/heads', 'refs/upstream/tags'],
      { directory },
    );
    return new Map(stored.trim().split('\n').filter(Boolean).map(line => {
      const [sha, ref] = line.split('\t');
      return [ref.replace('refs/upstream/', 'refs/'), sha];
    }));
  }

  async function synchronize(repo, target, dryRun, projectExists) {
    const sourceUrl = cloneUrl('github.com', owner, repo.name);
    const targetUrl = cloneUrl('gitlab.com', namespace, target);
    let upstream = await refs(sourceUrl, github);
    const current = projectExists ? await refs(targetUrl, gitlab) : new Map();
    const changes = () => [...upstream].filter(([ref, sha]) => current.get(ref) !== sha);
    if (dryRun || !changes().length) {
      return { refs: upstream.size, changes: changes().length, conflicts: [], pending: [] };
    }
    if (!projectExists) throw new Error('Destination project is required before pushing');
    const directory = await localRepository(target);
    upstream = await receive(directory, sourceUrl);
    const conflicts = [];
    const push = [];
    for (const [ref, sha] of changes()) {
      const previous = current.get(ref);
      if (previous) {
        const knownCommit = ref.startsWith(heads) &&
          (await git(['cat-file', '-t', previous], { directory, allowedExitCode: 128 })) !== null;
        const ancestor = knownCommit &&
          (await git(['merge-base', '--is-ancestor', previous, sha], { directory, allowedExitCode: 1 })) !== null;
        if (ref.startsWith(tags) || !ancestor) {
          conflicts.push(ref);
          continue;
        }
      }
      push.push(ref.replace('refs/', 'refs/upstream/') + ':' + ref);
    }
    let transferError;
    if (push.length) {
      try {
        const lfs = await git(['log', '--all', '-Gfilter=lfs', '--format=%H', '-1',
          '--', '.gitattributes', ':(glob)**/.gitattributes'], { directory, timeout: 60000 });
        if (lfs.trim()) {
          await git(['config','remote.sync-upstream.url',sourceUrl],{ directory });
          await git(['config','remote.sync-destination.url',targetUrl],{ directory });
          const selected = push.map(refspec=>refspec.split(':',1)[0]);
          await git(['lfs','fetch','--all','sync-upstream',...selected],{ directory,auth:github,timeout:1500000 });
          await git(['lfs','push','--all','sync-destination',...selected],{ directory,auth:gitlab,timeout:1500000 });
        }
        await git(['-c', 'http.version=HTTP/1.1', '-c', 'http.postBuffer=268435456',
          'push', '-o', 'ci.skip', targetUrl, ...push], { directory, auth: gitlab, timeout: 1500000 });
      } catch (error) {
        transferError = error.message;
      }
    }
    const actual = await refs(targetUrl, gitlab);
    const pending = [...upstream].filter(([ref, sha]) => actual.get(ref) !== sha).map(([ref]) => ref);
    return { refs: upstream.size, changes: changes().length, conflicts, pending, transferError };
  }

  return { synchronize };
}

export async function acquireLock(cache) {
  const lockDirectory = join(cache, 'run.lock');
  const pidFile = join(lockDirectory, 'pid');
  await mkdir(cache, { recursive: true, mode: 0o700 });
  try {
    await mkdir(lockDirectory, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const recovery = lockDirectory + '.recovering';
    try { await mkdir(recovery,{mode:0o700}); }
    catch (recoveryError) {
      if(recoveryError.code==='EEXIST')throw new Error(`Another run is checking ${lockDirectory}`);
      throw recoveryError;
    }
    try {
      const previous = Number(await readFile(pidFile,'utf8').catch(()=>null));
      if(!Number.isSafeInteger(previous)||previous<=0)throw new Error(`Another run is starting at ${lockDirectory}`);
      let running=true;
      try { process.kill(previous,0); }
      catch (probeError) { if(probeError.code==='ESRCH')running=false; else if(probeError.code!=='EPERM')throw probeError; }
      if(running)throw new Error(`Another run owns ${lockDirectory}`);
      await unlink(pidFile);
      await rmdir(lockDirectory);
      await mkdir(lockDirectory,{mode:0o700});
    } finally {
      await rmdir(recovery);
    }
  }
  let released;
  const release = () => released ??= (async()=>{
    await unlink(pidFile).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(lockDirectory);
  })();
  try {
    await writeFile(pidFile, String(process.pid), { mode: 0o600 });
  } catch (error) {
    await release();
    throw error;
  }
  return release;
}
