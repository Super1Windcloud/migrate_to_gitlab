# GitHub to GitLab Synchronizer

## 每晚同步 GitHub 上游

在本机 `.env` 中配置源账号、目标个人命名空间和对应令牌。GitHub 令牌需要仓库读取权限，GitLab 令牌需要 `api` 权限。

```dotenv
GITHUB_OWNER=your_github_owner
GITLAB_NAMESPACE=your_gitlab_namespace
GITHUB_TOKEN=your_read_only_github_token
GITLAB_TOKEN=your_gitlab_api_token
GITLAB_REPO_PATH_MAP='{"source-repo":"destination-project"}'
```

```bash
pnpm sync:upstream --check-auth
pnpm sync:upstream --dry-run --repo hyperscoop
pnpm sync:upstream
pnpm sync:install-schedule
```

每天 **20:00（America/Los_Angeles）** 由 oxmgr 的 `github-to-gitlab-sync` 定时任务执行，需要 oxmgr 0.7 或以上版本。Oxmgr 在 UTC 03:00 和 04:00 触发候选任务，脚本在其中对应太平洋时间 20:00 的一次执行同步。

安装命令会验证新任务，再卸载旧版 macOS LaunchAgent。使用 `oxmgr status github-to-gitlab-sync` 查看调度状态，使用 `oxmgr logs github-to-gitlab-sync` 查看日志。需要立即同步时，运行 `pnpm sync:upstream`。

同步分支、标签、仓库设置、Issue、评论、标签和里程碑。GitHub PR 的状态、分支和讨论保存在带源链接的 GitLab Issue 中。Release 发布说明和小附件会同步，超过 `RELEASE_ASSET_MAX_MIB`（默认 10 MiB）的附件会跳过。GitLab 上已有的独立分支、标签和记录会保留。

冲突和写入失败会进入日志，命令退出码为非零。可以用 `--repo 仓库名` 单独重试。`GITLAB_REPO_PATH_MAP` 为可选的 JSON 对象，用于配置目标路径例外。

## 本地导出包迁移

原有 TypeScript + [`tsdown`](https://github.com/sxzz/tsdown) 入口用于 GitHub 本地导出包迁移。

## 功能特性

- **环境变量驱动**：自动读取 `.env` 中的 `GITLAB_TOKEN` 与目标命名空间。
- **tsdown 极速打包构建**：基于 `tsdown` (Rolldown 内核) 进行秒级编译与执行。
- **全量仓库同步**：自动在 GitLab 对应命名空间创建项目并同步公开/私有属性、分支、标签。
- **版本发布与工单**：支持 Releases 发布版本说明与 Issues 的无缝迁移。
- **超限与边界处理**：自动处理特殊命名路径限制及历史大文件（如超限二进制包）过滤保护。

## 使用方法

1. 配置 `.env`：
   ```env
   GITHUB_OWNER=your_github_owner
   GITLAB_NAMESPACE=your_gitlab_namespace
   GITLAB_TOKEN=your_gitlab_token_here
   ```

2. 安装依赖并运行：
   ```bash
   pnpm install
   pnpm start # 使用 tsdown 构建并执行
   ```
