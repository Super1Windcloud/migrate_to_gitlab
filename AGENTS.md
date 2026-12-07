# GitHub 到 GitLab 同步规则

- GitHub 是上游。使用拥有仓库读取权限的 `GITHUB_TOKEN` 和目标账号拥有 `api` 权限的 `GITLAB_TOKEN`，凭据只从本机 `.env` 或进程环境读取。凭据不写入仓库、日志、远程 URL 或 oxmgr 配置。
- 使用 oxmgr 的 `github-to-gitlab-sync` 任务，每天太平洋时间 20:00 同步。Oxmgr 按 UTC 触发候选时间，脚本按 `America/Los_Angeles` 时区筛选。同步提交历史、分支、标签、仓库简介、主页、Topics、默认分支、Issue、PR 记录、评论及 Release 元数据和小附件。
- 除大型 Release 附件外，其他 GitHub 仓库数据可以按 GitLab 的对应模型同步。没有原生对应项时保留原始链接，并记录采用的映射方式。
- 跳过 GitHub 公布大小超过 `RELEASE_ASSET_MAX_MIB` 的 Release 附件，默认上限为 10 MiB。下载过程中也检查大小。跳过只记日志，已有附件保留。
- GitLab 已有分支只允许快进。保留 GitLab 独有的分支、标签和讨论。出现分歧或同名标签指向不同对象时记录冲突，继续处理其他仓库。禁止定时任务强推、删除引用或自动合并 PR。
- 从本机 `.env` 读取 `GITHUB_OWNER`、`GITLAB_NAMESPACE` 和可选的 `GITLAB_REPO_PATH_MAP`，保留已确认的项目映射。私有 GitHub 仓库只可同步到私有 GitLab 项目。
- 以 GitHub 源链接识别已同步的讨论和 PR 记录，带上原作者和时间。保留 GitLab 自己创建的记录，重复执行时复用已同步对象。
- 有写入失败时保留已完成的数据，记录具体失败的仓库和步骤并返回非零退出码。变更定时任务后检查调度配置、凭据和上游同步入口。
