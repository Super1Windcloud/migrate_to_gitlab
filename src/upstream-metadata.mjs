const templateTopic = 'github-template';
const nonempty = value => String(value ?? '').trim();
const sorted = values => [...new Set(values)].sort();
const sameSet = (left,right) => JSON.stringify(sorted(left)) === JSON.stringify(sorted(right));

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

export async function syncReleases(context) {
  const { github, gitlab, source, destination, blockedTags } = context;
  const stats = { releasesUpdated:0, failures: [] };
  const upstream = await github.list(source + '/releases');
  const published = upstream.filter(release => !release.draft);
  if (!published.length) return stats;

  const local = await gitlab.list(destination + '/releases');
  const byTag = new Map(local.map(release => [release.tag_name,release]));
  for (const release of published) {
    const tag = release.tag_name;
    const route = `${destination}/releases/${encodeURIComponent(tag)}`;
    if (blockedTags.has(tag)) {
      stats.failures.push(`Release ${tag}: GitHub tag has not been verified in GitLab`);
      continue;
    }
    const target = byTag.get(tag);
    const description = [release.prerelease ? 'GitHub 预发布。' : '', release.body].filter(Boolean).join('\n\n');
    const fields = { name:release.name || tag, description, released_at:release.published_at || release.created_at };
    try {
      if (!target) {
        await gitlab.json(destination + '/releases', { method:'POST', json:{ ...fields, tag_name:tag } });
        stats.releasesUpdated++;
      } else if (target.name !== fields.name || (target.description ?? '') !== fields.description ||
                 Date.parse(target.released_at) !== Date.parse(fields.released_at)) {
        await gitlab.json(route, { method:'PUT', json:fields });
        stats.releasesUpdated++;
      }
    } catch (error) {
      stats.failures.push(`Release ${tag}: ${error.message}`);
    }
  }
  return stats;
}
