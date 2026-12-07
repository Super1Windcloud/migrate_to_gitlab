# GitHub to GitLab Synchronizer

## 每晚同步 GitHub 上游

在本机 `.env` 中配置 `GITHUB_TOKEN`（仓库读取权限）和 `GITLAB_TOKEN`（目标 GitLab 账号的 `api` 权限）。默认同步 `Super1Windcloud` 个人账号下的仓库。可通过 `GITHUB_OWNER` 和 `GITLAB_NAMESPACE` 指定其他个人账号。

```bash
pnpm sync:upstream --check-auth
pnpm sync:upstream --dry-run --repo hyperscoop
pnpm sync:upstream
pnpm sync:install-schedule
```

macOS LaunchAgent 使用本机时区，每天 **20:00** 执行。已登录会话中的 Mac 若在 20:00 睡眠，会在唤醒后补跑。运行日志位于 `.sync-cache/upstream-sync.log` 和 `.sync-cache/upstream-sync.err.log`。

同步分支、标签、仓库设置、Issue、评论、标签和里程碑。GitHub PR 的状态、分支和讨论保存在带源链接的 GitLab Issue 中。Release 发布说明和小附件会同步，超过 `RELEASE_ASSET_MAX_MIB`（默认 10 MiB）的附件会跳过。GitLab 上已有的独立分支、标签和记录会保留。

冲突和写入失败会进入日志，命令退出码为非零。可以用 `--repo 仓库名` 单独重试。GitHub `hypersend` 默认同步到 GitLab `hypersend-github`，其他路径例外可通过 `GITLAB_REPO_PATH_MAP` 中的 JSON 对象配置。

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
   GITLAB_TOKEN=your_gitlab_token_here
   ```

2. 安装依赖并运行：
   ```bash
   pnpm install
   pnpm start # 使用 tsdown 构建并执行
   ```
