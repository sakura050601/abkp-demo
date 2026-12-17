# Worker D：DevOps、发布方案与迁移审查

## 目标与当前阶段

承担后续正式发布准备：GitHub code release、Docker/ECR/ECS 方案、部署前后检查、回滚和 Orca Automations 调度设计。本次首个任务只做只读调查与方案文档，不执行发布或 AWS 操作。任务书可在独立 Worktree 使用；由 Supervisor 在 Orca Dispatch 中传入当前主 Worktree 的只读 artifact 路径。

开发共同代码基准为 `86de73274894768398ee03ca41e0174280da7277`。D 的准备 Worktree 可包含 Supervisor 的文档管理提交，但不得从 `origin/main` 创建。

## 已知保留文件

下列文件当前在主 Worktree 中以修改或未跟踪状态保留，均不可覆盖、删除、移动、`git add` 或遗漏。D 只可从 Supervisor 给出的主 Worktree 路径读取；不能在主 Worktree 编辑。逐项记录文件状态、用途、与当前基准差异、依赖、敏感风险和建议迁移方式：

- `.dockerignore`、`Dockerfile`
- `deploy/Dockerfile.ecs`、`deploy/Dockerfile.ecs.dockerignore`、`deploy/runtime.env.example`
- `deploy/sync-and-deploy-ledgers.sh`、`scripts/ledger-sync-deploy.mjs`、`tests/ledger-sync-deploy.test.js`
- `.github/workflows/ledger-daily.yml`、`deploy/local/ledger-daily.plist.example`
- `docs/ledger-sync.zh-CN.md`、`docs/ledger-fixed-source.zh-CN.md`、`docs/local-preview.zh-CN.md`

Supervisor 已只读确认当前 Docker ignore 规则允许 `resources/ledgers/index.json` 和 snapshot 进入构建上下文，两个 Dockerfile 又将 `resources/ledgers` 复制进镜像；GitHub workflow 含定时触发，launchd plist 含日历触发。D 必须用实际源码复核这些事实，不得查看台账内容或凭据值。

## 接口与架构约束

- Orca Automations 是唯一计划调度入口；GitHub Actions 定时任务和 launchd 不得启用或提交。已有文件先本地保留，迁移前逐项评估，不直接删除。
- 代码发布和台账更新分离。数据变化不得触发重建/部署应用；同步版本目录不得打包进 app image。
- 第一阶段数据存储是持久化本机目录；ECS 临时容器层不能提供跨重启持久性。私有 S3 是后续方案，只设计适配边界，不实施。
- 项目映射、IAM、AWS 网络、生产服务配置均未获批准；未知 mapping 必须拒绝发布/访问。
- 任何 deployment CLI、workflow 和模板只可在 mock/dry-run 上审查；不得调用真实 GitHub API、AWS、生产数据库或外部模型。

## 修改范围

**本阶段可修改（只在 D 自己的 Worktree）：**

- 新增 `docs/deployment/release-plan.md`
- 新增 `docs/deployment/artifact-migration-review.md`
- 必要时在 `docs/deployment/` 增加纯文档检查矩阵

**只读：**全部现有业务源码、`Dockerfile`/`.dockerignore`、`deploy/**`、`.github/workflows/**`、`scripts/ledger-sync-deploy.mjs`、`package.json`/`package-lock.json`、现存测试及所有其他 Worktree。

若计划需要改动既有部署文件，列出逐文件的 proposed diff 和迁移顺序，由 Supervisor 另派实现任务；本任务不修改它们。提交只允许包含上述 D-owned 新文档，并先检查 staged 文件清单。

## 禁止操作

- 不读取 `.env`、凭据文件、真实台账正文，不输出 token、密码、个人信息、AWS 账号/资源标识。
- 当前不执行 `docker build`：构建上下文目前可能把真实同步台账打入 image。只有提出并验证隔离的虚构构建上下文后，Supervisor 才能另行安排本地构建。
- 不执行 `aws`/`gh` 写操作、ECR login/push、ECS task/service 更新、GitHub push/Actions dispatch、部署或回滚。
- 不创建/启用 schedule，不修改 IAM/基础设施/生产数据库。
- 不修改其它 Worktree，不覆盖已有本地部署成果，不执行破坏性 Git 操作，不创建子 Agent。

## 工作项

1. 逐文件审阅“已知保留文件”；通过静态查看和 mock tests 核实行为。验证 `scripts/ledger-sync-deploy.mjs` 是否把 sync 与 release 耦合、是否有 dry-run/no-push 护栏及现有 ECS 服务保护。
2. 设计迁移次序：先隔离 ledger data/context，再定义 code-only build artifact，再评审手动发布入口；Orca 自动同步必须独立于 app deploy。列明哪些文件应保留、改成手动工具、迁移到 Orca，或等待批准。
3. 拟定 GitHub code release / ECR / ECS 流程：最小权限、不可变 tag/digest、现有 task definition 差异保护、健康检查、发布失败/回滚判定；只写方案，不执行云操作。
4. 明确持久化数据方案：初期目录如何通过受控本机运行持久化；ECS 部署期间如何阻止容器重启造成历史数据丢失；私有 S3 将来如何实现 storage adapter。未知处列负责人决策，不猜测。
5. 核对 `runtime.env.example` 仅作变量名/占位符检查；所有实际值均不读取、不复制。
6. 若 dry-run 测试可在本地纯 mock 下安全运行，可执行相关测试；不要运行 sync CLI 或测试中任何真实网络路径。记录实际命令与结果。

## 验收条件

- 两份 D-owned 文档形成可执行的 code/data 解耦发布方案及逐文件迁移表。
- 找出构建上下文对 `resources/ledgers` 的包含风险，并提出在 mock fixture 下验证 image 不带 ledger data 的后续门槛。
- 确认 schedule 不会在此次迁移中进入 GitHub Actions/launchd；Orca 是唯一调度入口，且本阶段不创建 automation。
- 区分已由源码确认的事实、推断和需负责人批准事项；不包含 AWS 账号/资源 ID、凭据、真实数据。
- 不对主 Worktree 的任一保留文件造成变更；本地 commit 如有，只包含 D-owned 文档。
- 未经明确批准，不进行任何外部写入、实际 Docker 发布或 AWS 操作。

## 完成报告格式

Worktree 路径/分支/base SHA；D-owned 修改文件；保留部署文件逐项状态；发现与风险（尤其 image/data 耦合及调度冲突）；建议迁移顺序；mock/dry-run 测试命令与结果；需要 Supervisor/负责人决定的项目；本地 commit SHA（若创建）。不输出敏感值。
