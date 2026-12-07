import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { apiClient, runPool } from './upstream-api.mjs';
import { acquireLock, gitSync, projectPath } from './upstream-git.mjs';
import { projectPatch, syncDiscussions, syncReleases } from './upstream-metadata.mjs';

const defaultOwner = 'Super1Windcloud';
const MiB = 1024 * 1024;

function configuration() {
  const githubToken=process.env.GITHUB_TOKEN;
  const gitlabToken=process.env.GITLAB_TOKEN;
  if(!githubToken||!gitlabToken)throw new Error('GITHUB_TOKEN and GITLAB_TOKEN must be configured');
  const owner=process.env.GITHUB_OWNER || defaultOwner;
  const namespace=process.env.GITLAB_NAMESPACE || owner;
  if (![owner,namespace].every(name=>/^[\w.-]+$/.test(name))) throw new Error('Invalid GitHub owner or GitLab personal namespace');
  const maxMiB=Number(process.env.RELEASE_ASSET_MAX_MIB ?? '10');
  if(!Number.isFinite(maxMiB)||maxMiB<0||maxMiB>100)throw new Error('RELEASE_ASSET_MAX_MIB must be between 0 and 100');
  const defaults = [owner, namespace].every(name=>name.toLowerCase()===defaultOwner.toLowerCase())
    ? {hypersend:'hypersend-github'} : {};
  const overrides=JSON.parse(process.env.GITLAB_REPO_PATH_MAP || '{}');
  if(!overrides||Array.isArray(overrides)||typeof overrides!=='object'||
      Object.values(overrides).some(path=>typeof path!=='string'||!/^[\w.-]+$/.test(path)||projectPath(path)!==path)) {
    throw new Error('GITLAB_REPO_PATH_MAP must be a JSON object with valid project paths');
  }
  return {
    githubToken,gitlabToken,owner,namespace,maxReleaseBytes:Math.floor(maxMiB*MiB),
    paths:new Map(Object.entries({...defaults,...overrides}).map(([name,path])=>[name.toLowerCase(),path])),
    cache:resolve(process.env.SYNC_CACHE_DIR || '.sync-cache'),
  };
}

function argumentsFrom(input) {
  const repos=new Set();
  let dryRun=false,checkAuth=false;
  for(let index=0;index<input.length;index++){
    const value=input[index];
    if(value==='--dry-run') dryRun=true;
    else if(value==='--check-auth') checkAuth=true;
    else if(value==='--repo' && input[index+1] && !input[index+1].startsWith('--')) repos.add(input[++index].toLowerCase());
    else throw new Error('Usage: sync:upstream [--dry-run] [--check-auth] [--repo REPOSITORY]');
  }
  return {repos,dryRun,checkAuth};
}

function removeSecrets(config) {
  const pieces=[
    config.githubToken,config.gitlabToken,
    Buffer.from('x-access-token:'+config.githubToken).toString('base64'),
    Buffer.from('oauth2:'+config.gitlabToken).toString('base64'),
  ];
  return message=>pieces.reduce((safe,secret)=>safe.replaceAll(secret,'[credential]'),String(message));
}

function logger(redact) {
  return fields=>console.log(redact(JSON.stringify({at:new Date().toISOString(),...fields})));
}

function sameAccount(actual,expected) {
  return actual?.toLowerCase()===expected.toLowerCase();
}

async function validateCredentials(github,gitlab,config) {
  const [source,destination,token]=await Promise.all([
    github.json('/user'),gitlab.json('/user'),gitlab.json('/personal_access_tokens/self'),
  ]);
  if(!sameAccount(source.login,config.owner))throw new Error('GITHUB_TOKEN does not belong to the configured GitHub owner');
  if(!sameAccount(destination.username,config.namespace))throw new Error('GITLAB_TOKEN does not belong to the target personal namespace');
  if(!token?.active||!token.scopes?.includes('api'))throw new Error('GitLab token must be active and have the api scope');
}

function checkProject(repo, project, expected) {
  if (!sameAccount(project.path_with_namespace,expected)) throw new Error('GitLab project path does not match the migration mapping');
  if (repo.private && project.visibility!=='private') throw new Error('Private GitHub source requires a private GitLab destination');
}

async function existingProject(gitlab, fullPath) {
  const response=await gitlab.request('/projects/'+encodeURIComponent(fullPath),{allow:[404]});
  if(response.status===404){await response.body?.cancel();return null;}
  return response.json();
}

async function createProject(gitlab,repo,path,config) {
  const name=repo.name.toLowerCase()===path.toLowerCase()?repo.name:path;
  const sourceUrl=`https://github.com/${config.owner}/${repo.name}.git`;
  const fields={
    name,path,visibility:repo.private?'private':'public',description:repo.description??'',
    initialize_with_readme:false,...(!repo.private?{import_url:sourceUrl}:{}),
  };
  let project;
  try { project=await gitlab.json('/projects',{method:'POST',json:fields}); }
  catch(error) {
    project=await existingProject(gitlab,config.namespace+'/'+path);
    if(!project)throw error;
  }
  checkProject(repo,project,config.namespace+'/'+path);
  return project;
}

async function waitForImport(gitlab,project) {
  if(!['scheduled','started'].includes(project.import_status))return;
  for(let attempt=0;attempt<80;attempt++){
    const data=await gitlab.json('/projects/'+project.id+'/import');
    if(data.import_status==='finished')return;
    if(['failed','canceled'].includes(data.import_status))throw new Error('GitLab URL import '+data.import_status);
    await delay(7500);
  }
  throw new Error('GitLab URL import did not finish in 10 minutes');
}

async function synchronizeRepository(repo,path,known,services,config,options,log) {
  const {github,gitlab,git}=services;
  const expected=config.namespace+'/'+path;
  const source='/repos/'+encodeURIComponent(config.owner)+'/'+encodeURIComponent(repo.name);
  let project=known;
  if(project)checkProject(repo,project,expected);
  if(options.dryRun){
    const [code,releases]=await Promise.all([git.synchronize(repo,path,true,Boolean(project)),github.list(source+'/releases')]);
    return {repo:repo.name,project:expected,wouldCreate:!project,code,
      projectFields:project?Object.keys(projectPatch(repo,project)):[],releases:releases.filter(r=>!r.draft).length,
      largeReleaseAssets:releases.flatMap(r=>r.assets).filter(asset=>asset.size>config.maxReleaseBytes).length,failures:[]};
  }

  if(!project)project=await createProject(gitlab,repo,path,config);
  else project=await gitlab.json('/projects/'+project.id);
  checkProject(repo,project,expected);
  await waitForImport(gitlab,project);
  if(project.archived && !repo.archived)throw new Error('GitLab project is archived while GitHub is active');
  const destination='/projects/'+project.id;
  const code=await git.synchronize(repo,path,Boolean(project.archived),true);
  const result={repo:repo.name,project:expected,code,projectFields:[],failures:[]};
  if(code.pending.length)result.failures.push(`Git references pending: ${code.pending.join(', ')}`);
  if(code.transferError)result.failures.push(code.transferError);
  if(project.archived){
    if(code.changes)result.failures.push('Unexpected Git ref changes on the archived GitLab project');
    return result;
  }
  const patch=projectPatch(repo,project);
  if(patch.default_branch && (code.pending.includes('refs/heads/'+patch.default_branch)||code.refs===0))delete patch.default_branch;
  try {
    if(Object.keys(patch).length){
      await gitlab.json(destination,{method:'PUT',json:patch});
      const updated=await gitlab.json(destination);
      const remaining=projectPatch(repo,updated);
      if(Object.keys(patch).some(field=>field in remaining))throw new Error('GitLab project metadata did not persist');
      result.projectFields=Object.keys(patch);
    }
  } catch(error) {
    result.failures.push('Project metadata: '+error.message);
  }
  const context={github,gitlab,source,destination,repo,githubToken:config.githubToken,maxReleaseBytes:config.maxReleaseBytes,
    blockedTags:new Set(code.pending.filter(ref=>ref.startsWith('refs/tags/')).map(ref=>ref.slice(10))),log};
  for(const [key,operation] of [['releases',syncReleases],['discussions',syncDiscussions]]){
    try {
      result[key]=await operation(context);
      result.failures.push(...result[key].failures);
    } catch(error) {
      result.failures.push(key+': '+error.message);
    }
  }
  if(repo.archived&&!result.failures.length)await gitlab.json(destination+'/archive',{method:'POST'});
  return result;
}

async function main() {
  const options=argumentsFrom(process.argv.slice(2));
  const config=configuration();
  const redact=removeSecrets(config);
  const log=logger(redact);
  const github=apiClient('GitHub','https://api.github.com',{Authorization:`Bearer ${config.githubToken}`});
  const gitlab=apiClient('GitLab','https://gitlab.com/api/v4',{'PRIVATE-TOKEN':config.gitlabToken});
  await validateCredentials(github,gitlab,config);
  if(options.checkAuth){log({action:'credentials verified',source:config.owner,destination:config.namespace});return;}
  const releaseLock=options.dryRun?()=>{}:await acquireLock(config.cache);
  for(const signal of ['SIGINT','SIGTERM'])process.once(signal,async()=>{
    try { await releaseLock(); } finally { process.exit(signal==='SIGINT'?130:143); }
  });
  try {
    const [allGithub,allGitlab]=await Promise.all([
      github.list('/user/repos?affiliation=owner&visibility=all'),
      gitlab.list('/projects?owned=true'),
    ]);
    const owned=allGithub.filter(repo=>sameAccount(repo.owner?.login,config.owner));
    const repos=options.repos.size?owned.filter(repo=>options.repos.has(repo.name.toLowerCase())):owned;
    if(!repos.length || (options.repos.size && repos.length!==options.repos.size))throw new Error('No match for one or more requested GitHub repositories');
    const mapped=repos.map(repo=>({repo,path:config.paths.get(repo.name.toLowerCase())||projectPath(repo.name)}));
    if(mapped.some(item=>!item.path)||new Set(mapped.map(item=>item.path.toLowerCase())).size!==mapped.length)throw new Error('GitLab path mapping contains an empty path or duplicate');
    const destinations=new Map(allGitlab
      .filter(project=>sameAccount(project.namespace?.full_path,config.namespace))
      .map(project=>[project.path.toLowerCase(),project]));
    const git=gitSync({...config,redact});
    log({action:options.dryRun?'plan upstream sync':'start upstream sync',repositories:repos.length,maxReleaseAssetBytes:config.maxReleaseBytes});
    const results=await runPool(mapped,3,async({repo,path})=>{
      let result;
      try {
        result=await synchronizeRepository(repo,path,destinations.get(path.toLowerCase()),{github,gitlab,git},config,options,log);
      } catch(error) {
        result={repo:repo.name,failures:[redact(error.message)]};
      }
      log(result);
      return result;
    });
    const failed=results.filter(repo=>repo.failures.length);
    const largeReleaseAssets=results.reduce((count,result)=>count+
      (options.dryRun?result.largeReleaseAssets??0:result.releases?.largeReleaseAssetsSkipped??0),0);
    log({action:options.dryRun?'finish upstream plan':'finish upstream sync',repositories:repos.length,
      failed:failed.map(repo=>repo.repo),...(options.dryRun?{largeReleaseAssets}:{largeReleaseAssetsSkipped:largeReleaseAssets})});
    if(failed.length)process.exitCode=1;
  } finally {
    await releaseLock();
  }
}

main().catch(error=>{
  const secrets=[process.env.GITHUB_TOKEN,process.env.GITLAB_TOKEN].filter(Boolean);
  const safe=secrets.reduce((message,secret)=>message.replaceAll(secret,'[credential]'),error.message);
  console.error(JSON.stringify({error:safe}));
  process.exitCode=1;
});
