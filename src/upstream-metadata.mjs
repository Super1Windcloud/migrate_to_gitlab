import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { HttpError } from './upstream-api.mjs';

const encode = encodeURIComponent;
const templateTopic = 'github-template';
const maxIssueAttachmentBytes = 100 * 1024 * 1024;
const attachmentPattern = /https:\/\/(?:github\.com\/user-attachments\/(?:assets|files)\/|user-images\.githubusercontent\.com\/)[^\s"')>]+/gi;
const checksum = bytes => createHash('sha256').update(bytes).digest('hex');
const nonempty = value => String(value ?? '').trim();
const sorted = values => [...new Set(values)].sort();
const sameSet = (left,right) => JSON.stringify(sorted(left)) === JSON.stringify(sorted(right));
const marker = url => `<!-- github-sync:${url} -->`;

function homepageLink(repo) {
  if (!repo.homepage) return '';
  const url = new URL(repo.homepage);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('GitHub homepage must be an HTTP(S) URL without credentials');
  }
  return url.href;
}

export function projectPatch(repo, project) {
  const homepage = homepageLink(repo);
  let description = nonempty(repo.description) ? repo.description : project.description ?? '';
  if (homepage && !description.includes(homepage) && !description.includes(repo.homepage)) {
    description = [description.trimEnd(), `[项目主页](<${homepage}>)`].filter(Boolean).join('\n\n');
  }
  const existingTopics = project.topics ?? [];
  const topics = sorted([...existingTopics, ...(repo.topics ?? []), ...(repo.is_template ? [templateTopic] : [])]);
  if ([...description].length > 2000 || topics.length > 50) throw new Error('Project metadata exceeds the GitLab field limit');
  const patch = {};
  if (description !== (project.description ?? '')) patch.description = description;
  if (!sameSet(topics, existingTopics)) patch.topics = topics;
  if (repo.default_branch && repo.default_branch !== project.default_branch) patch.default_branch = repo.default_branch;
  return patch;
}

async function permittedDownload(url, { maxBytes, expectedSize, token } = {}) {
  let address = new URL(url);
  for (let hop = 0; hop < 5; hop++) {
    const host = address.hostname;
    const trusted = host === 'github.com' || host === 'api.github.com' || host.endsWith('.githubusercontent.com');
    if (!trusted || address.protocol !== 'https:' || address.username || address.password || address.port) {
      throw new Error('Asset download redirected outside GitHub');
    }
    const response = await fetch(address, {
      headers: {
        ...(host === 'api.github.com' && token ? { Authorization: `Bearer ${token}` } : {}),
        Accept: 'application/octet-stream',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(120000),
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const destination = response.headers.get('location');
      await response.body?.cancel();
      if (!destination) throw new Error('GitHub asset download returned an empty redirect');
      address = new URL(destination,address);
      continue;
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new HttpError('GitHub','GET',address.pathname,response.status);
    }
    if (Number(response.headers.get('content-length')) > maxBytes) {
      await response.body.cancel();
      throw new Error('Download exceeds the asset size limit');
    }
    if (response.headers.get('content-type')?.includes('text/html')) {
      await response.body.cancel();
      throw new Error('GitHub returned an HTML page instead of the asset');
    }
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error('Download exceeds the asset size limit');
      }
      chunks.push(value);
    }
    if (expectedSize !== undefined && size !== expectedSize) throw new Error('Asset size differs from GitHub metadata');
    return { bytes: Buffer.concat(chunks,size), type: response.headers.get('content-type') ?? 'application/octet-stream' };
  }
  throw new Error('Too many redirects downloading a GitHub asset');
}

export async function syncReleases(context) {
  const { github, gitlab, source, destination, repo, githubToken, maxReleaseBytes, blockedTags, log } = context;
  const [upstream, local] = await Promise.all([
    github.list(source + '/releases'),
    gitlab.list(destination + '/releases'),
  ]);
  const byTag = new Map(local.map(release => [release.tag_name,release]));
  const stats = { releasesUpdated:0, releaseAssetsAdded:0, largeReleaseAssetsSkipped:0, failures: [] };
  for (const release of upstream) {
    if (release.draft) continue;
    const tag = release.tag_name;
    const route = `${destination}/releases/${encode(tag)}`;
    const oversized = release.assets.filter(asset => asset.size > maxReleaseBytes);
    for (const asset of oversized) {
      stats.largeReleaseAssetsSkipped++;
      log({ action:'skip large release asset', repo:repo.name, tag, asset:asset.name, bytes:asset.size });
    }
    if (blockedTags.has(tag)) {
      stats.failures.push(`Release ${tag}: GitHub tag has not been verified in GitLab`);
      continue;
    }
    let target = byTag.get(tag);
    const description = [release.prerelease ? 'GitHub 预发布。' : '', release.body].filter(Boolean).join('\n\n');
    const fields = { name:release.name || tag, description, released_at:release.published_at || release.created_at };
    try {
      if (!target) {
        target = await gitlab.json(destination + '/releases', { method:'POST', json:{ ...fields, tag_name:tag } });
        stats.releasesUpdated++;
      } else if (target.name !== fields.name || (target.description ?? '') !== fields.description ||
                 Date.parse(target.released_at) !== Date.parse(fields.released_at)) {
        target = await gitlab.json(route, { method:'PUT', json:fields });
        stats.releasesUpdated++;
      }
    } catch (error) {
      stats.failures.push(`Release ${tag}: ${error.message}`);
      continue;
    }
    const names = new Set((target.assets?.links ?? []).map(link => link.name));
    for (const asset of release.assets.filter(item => item.size <= maxReleaseBytes && !names.has(item.name))) {
      try {
        await syncReleaseAsset({ ...context, release, asset, route });
        stats.releaseAssetsAdded++;
      } catch (error) {
        stats.failures.push(`Release ${tag} asset ${asset.name}: ${error.message}`);
      }
    }
  }
  return stats;
}

async function syncReleaseAsset({ gitlab, destination, source, githubToken, maxReleaseBytes, release, asset, route }) {
  if (!asset.name || /[/\\]/.test(asset.name)) throw new Error('Invalid Release asset filename');
  const name = 'github-release-assets';
  const tag = release.tag_name;
  const version = /^[\w.-]+$/.test(tag) ? tag : 'tag-' + checksum(tag).slice(0,16);
  const packagePath = `${destination}/packages/generic/${name}/${encode(version)}/${encode(asset.name)}`;
  const search = new URLSearchParams({ package_name:name, package_type:'generic', package_version:version });
  async function files() {
    const packages = await gitlab.list(destination + '/packages?' + search);
    const matches = packages.filter(pkg => pkg.name === name && pkg.version === version);
    const pages = await Promise.all(matches.map(pkg => gitlab.list(`${destination}/packages/${pkg.id}/package_files`)));
    return pages.flat().filter(file => file.file_name === asset.name);
  }
  let existing = await files();
  const knownDigest = asset.digest?.startsWith('sha256:') ? asset.digest.slice(7) : undefined;
  const downloaded = existing.length === 1 && knownDigest ? null : await permittedDownload(
    'https://api.github.com' + source + '/releases/assets/' + asset.id,
    { maxBytes:maxReleaseBytes, expectedSize:asset.size, token:githubToken },
  );
  const sha = downloaded ? checksum(downloaded.bytes) : knownDigest;
  if (knownDigest && sha !== knownDigest) throw new Error('Downloaded SHA-256 differs from GitHub metadata');
  if (!existing.length) {
    try {
      const r = await gitlab.request(packagePath, {
        method:'PUT', body:downloaded.bytes, contentType:'application/octet-stream', timeout:180000,
      });
      await r.body?.cancel();
    } catch (error) {
      existing = await files();
      if (!existing.length) throw error;
    }
    for (let attempt=0; !existing.length && attempt<3; attempt++) {
      existing = await files();
      if (!existing.length) await delay(800 * (attempt+1));
    }
  }
  if (existing.length !== 1 || existing[0].file_sha256 !== sha || Number(existing[0].size) !== asset.size) {
    throw new Error('GitLab registry checksum or file size verification failed');
  }
  await gitlab.json(route + '/assets/links', {
    method:'POST',
    json:{ name:asset.name, url:'https://gitlab.com/api/v4'+packagePath, direct_asset_path:'/github-assets/'+asset.name, link_type:'package' },
  });
}

function bodyHash(text) {
  return checksum(String(text??''));
}

function sourceBody(item,text = item.body,original = item.body) {
  const date = item.created_at || item.submitted_at || '';
  const author = item.user?.login ?? 'unknown';
  return [marker(item.html_url),`<!-- github-sync-body:${bodyHash(original)} -->`,
    `迁自 GitHub · [@${author}](${item.html_url}) · ${date}`,
    String(text ?? '').replace(/^([ \t]{0,3})\/(?=[a-zA-Z])/gm,'$1\\/')].join('\n\n');
}

function hasNewContent(record, text) {
  const past = record?.match(/<!-- github-sync-body:([a-f0-9]{64}) -->/)?.[1];
  return Boolean(past && past !== bodyHash(text));
}

function absentWhenIssuesDisabled(promise) {
  return promise.catch(error=>{
    if (error instanceof HttpError && error.status===410) return [];
    throw error;
  });
}

function identifies(body, url) {
  return !!body && (body.includes(marker(url)) ||
    (body.startsWith('迁自 GitHub · ') && body.split('\n')[0].includes(`](${url})`)));
}

async function copyIssueAttachments(context, body) {
  const { gitlab, destination, githubToken, log, repo } = context;
  let output = body ?? '';
  for (const url of new Set(output.match(attachmentPattern) ?? [])) {
    try {
      const { bytes,type } = await permittedDownload(url, { maxBytes:maxIssueAttachmentBytes, token:githubToken });
      const sourceName = new URL(url).pathname.split('/').at(-1);
      const extension = type.split(';')[0].split('/')[1]?.replace(/[^a-zA-Z0-9.+-]/g,'') || 'bin';
      const file = new FormData();
      file.append('file',new Blob([bytes],{ type }),`${encode(sourceName)}.${extension}`);
      const response = await gitlab.request(destination + '/uploads', { method:'POST', body:file, timeout:180000 });
      const upload = await response.json();
      if (!upload.full_path?.startsWith('/') || upload.full_path.startsWith('//')) throw new Error('GitLab upload returned an invalid URL');
      output = output.replaceAll(url,'https://gitlab.com'+upload.full_path);
    } catch (error) {
      log({ action:'kept GitHub issue attachment URL',repo:repo.name,error:error.message });
    }
  }
  return output;
}

async function syncTaxonomy({ github, gitlab, source, destination }) {
  const [labels, milestones, localLabels, localMilestones] = await Promise.all([
    absentWhenIssuesDisabled(github.list(source + '/labels')),
    absentWhenIssuesDisabled(github.list(source + '/milestones?state=all')),
    gitlab.list(destination + '/labels'),
    gitlab.list(destination + '/milestones'),
  ]);
  const labelIds = new Map(localLabels.map(label=>[label.name,label]));
  const milestoneIds = new Map(localMilestones.map(item=>[item.title,item]));
  for (const label of labels) {
    const fields = { name:label.name,color:'#'+label.color,description:label.description??'' };
    const found = labelIds.get(label.name);
    if (!found) await gitlab.json(destination+'/labels',{method:'POST',json:fields});
    else if (found.color.toLowerCase()!==fields.color.toLowerCase() || (found.description??'')!==fields.description) {
      await gitlab.json(destination+'/labels/'+found.id,{method:'PUT',json:fields});
    }
  }
  for (const item of milestones) {
    const fields = { title:item.title,description:item.description??'',due_date:item.due_on?.slice(0,10)??null };
    let match = milestoneIds.get(item.title);
    if (!match) match = await gitlab.json(destination+'/milestones',{method:'POST',json:fields});
    const closed = item.state==='closed';
    const updates = {};
    if ((match.description??'')!==fields.description) updates.description=fields.description;
    if ((match.due_date??null)!==fields.due_date) updates.due_date=fields.due_date;
    if ((match.state==='closed')!==closed) updates.state_event=closed?'close':'activate';
    if (Object.keys(updates).length) match=await gitlab.json(destination+'/milestones/'+match.id,{method:'PUT',json:updates});
    milestoneIds.set(item.title,match);
  }
  return milestoneIds;
}

async function discussionData({ github, source }, item) {
  if (!item.pull_request) return { title:item.title, body:item.body, notes:[] };
  const path = `${source}/pulls/${item.number}`;
  const [pull,comments,reviews] = await Promise.all([
    github.json(path),github.list(path+'/comments'),github.list(path+'/reviews'),
  ]);
  const state = pull.merged ? '已合并' : pull.state==='closed' ? '已关闭' : '开放';
  const body = [
    `GitHub PR #${item.number}（${state}）`,
    `源分支 \`${pull.head?.label ?? pull.head?.ref ?? ''}\`，目标分支 \`${pull.base?.ref ?? ''}\`。`,
    item.body,
  ].filter(Boolean).join('\n\n');
  return { title:`GitHub PR #${item.number} · ${item.title}`,body,
    notes:[...comments,...reviews.filter(review=>review.body)].filter(note=>note.html_url) };
}

function findDiscussion(local,item,payload) {
  const direct=local.filter(issue=>identifies(issue.description,item.html_url));
  if (direct.length===1) return direct[0];
  if (direct.length>1) throw new Error('GitLab contains duplicate GitHub source records');
  const sameTitle=local.filter(issue=>issue.title===payload.title);
  const sameBody=sameTitle.filter(issue=>nonempty(issue.description)===nonempty(payload.body));
  if (sameBody.length===1) return sameBody[0];
  const legacy=sameTitle.find(issue=>issue.iid===item.number);
  if (legacy && !item.pull_request && !legacy.description?.startsWith('<!-- github-sync:')) return legacy;
  if (sameTitle.length) throw new Error('A GitLab issue with this title has no matching GitHub source');
}

async function syncNote(context, route, note, existing) {
  const known=existing.find(record=>identifies(record.body,note.html_url));
  if(known && !hasNewContent(known.body,note.body))return null;
  const body=sourceBody(note,await copyIssueAttachments(context,note.body));
  if(known){
    await context.gitlab.json(route+'/'+known.id,{method:'PUT',json:{body}});
    known.body=body;
    return 'updated';
  }
  const created_at=note.created_at || note.submitted_at;
  try {
    await context.gitlab.json(route,{method:'POST',json:{body,...(created_at?{created_at}:{})}});
  } catch (error) {
    const reread=await context.gitlab.list(route);
    if (reread.some(record=>identifies(record.body,note.html_url))) return 'added';
    if (!(error instanceof HttpError) || ![400,403,500].includes(error.status) || !created_at) throw error;
    await context.gitlab.json(route,{method:'POST',json:{body}});
  }
  existing.push({body});
  return 'added';
}

export async function syncDiscussions(context) {
  const { github,gitlab,source,destination,repo } = context;
  const sourceRecords = repo.has_issues
    ? absentWhenIssuesDisabled(github.list(source+'/issues?state=all'))
    : github.list(source+'/pulls?state=all').then(pulls=>pulls.map(pull=>({...pull,pull_request:{}})));
  const [upstream, comments, local, milestones]=await Promise.all([
    sourceRecords,
    absentWhenIssuesDisabled(github.list(source+'/issues/comments?sort=created&direction=asc')),
    gitlab.list(destination+'/issues?scope=all'),
    syncTaxonomy(context),
  ]);
  const stats={ issuesAdded:0,pullRequestRecordsAdded:0,commentsAdded:0,commentsUpdated:0,failures:[] };
  for (const item of upstream) {
    try {
      const payload=await discussionData(context,item);
      const labels=item.labels.map(label=>label.name);
      const milestone=milestones.get(item.milestone?.title);
      let target=findDiscussion(local,item,payload);
      if (!target) {
        const content=await copyIssueAttachments(context,payload.body);
        target=await gitlab.json(destination+'/issues',{
          method:'POST',json:{ title:payload.title,description:sourceBody(item,content,payload.body),
            created_at:item.created_at,labels:labels.join(','),...(milestone?{milestone_id:milestone.id}:{}) },
        });
        local.push(target);
        if (item.pull_request) stats.pullRequestRecordsAdded++;
        else stats.issuesAdded++;
      }
      const route=`${destination}/issues/${target.iid}`;
      const update={};
      if(identifies(target.description,item.html_url)){
        if(target.title!==payload.title)update.title=payload.title;
        if(hasNewContent(target.description,payload.body)){
          const content=await copyIssueAttachments(context,payload.body);
          update.description=sourceBody(item,content,payload.body);
        }
      }
      if ((target.state==='closed')!==(item.state==='closed')) update.state_event=item.state==='closed'?'close':'reopen';
      const additions=labels.filter(label=>!target.labels?.includes(label));
      if(additions.length)update.add_labels=additions.join(',');
      if(milestone&&!target.milestone)update.milestone_id=milestone.id;
      if(Object.keys(update).length)await gitlab.json(route,{method:'PUT',json:update});
      const records=[...comments.filter(note=>note.issue_url.endsWith('/'+item.number)),...payload.notes];
      const notesPath=route+'/notes';
      if(records.length){
        const existing=await gitlab.list(notesPath);
        for(const note of records){
          const status=await syncNote(context,notesPath,note,existing);
          if(status==='added')stats.commentsAdded++;
          if(status==='updated')stats.commentsUpdated++;
        }
      }
    } catch(error) {
      stats.failures.push(`Discussion #${item.number}: ${error.message}`);
    }
  }
  return stats;
}
