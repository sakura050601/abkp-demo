# ABIST Knowledge Platform 项目状态

更新日期：2026-12-17（Asia/Tokyo）

共同代码基准：`86de73274894768398ee03ca41e0174280da7277`
管理原则：Orca Orchestration 跟踪 Worker；Orca Automations 是唯一计划调度入口。本文件不含真实台账或凭据。

## Worker 状态

| Worker | Orca 状态 / Worktree | 分支与 HEAD | 当前改动 / 交付 | 测试与阻塞 | 下一步 |
|---|---|---|---|---|---|
| A · Ledger & Data | Orca 的 A 实现任务与 follow-up 均标记 completed/succeeded；Agent liveness 曾为 `unverifiable/reclaimable`。不得据此推断 Agent 已退出，也不停止或重启。Worktree `.../ledger-sync` | `feat/ledger-sync-v2`；当前 HEAD 仍为共同基准 | 未提交：`scripts/ledger-sync.mjs`、`shared/directives.js`、`shared/ledger-version-contract.js`、`shared/ledger-diff.js`、`tests/ledger-sync-v2.test.js`、`tests/ledger-diff-v2.test.js` | Worker 报告 35/35 聚焦测试、517/1000 A 侧解析/diff/持久化通过，build 成功；1000 条 payload 1,624,830 bytes、A 侧总耗时 171.1 ms、heap 增量采样 22,424,448 bytes。`npm test` 有 16 项因本地监听 EPERM 失败。提交因 `.git/worktrees/ledger-sync/index.lock` Operation not permitted 失败，index 未改变。数据映射未获批准，生产默认拒绝。 | 只有在允许写入该 Worktree Git 元数据的安全环境中，按明确路径提交 A 的 6 个文件；不从 Supervisor 侧覆盖或提交 Worker 文件。 |
| B · Application | Orca task `task_7b9c935cabcf` 为 dispatched/live/in-progress；多次状态为 `needs-input`。Worktree `.../knowledge-workflow` | `feat/knowledge-workflow-v2`；当前 HEAD 仍为共同基准 | 未提交：`client/src/LedgerVersions.css`、`LedgerVersions.jsx`、`server/index.js`、`server/ledger-catalog.js`、`tests/ledger-versions.test.js` | B 报告聚焦版本/图谱/graph-space 测试通过，`npm test` 134 项通过、build 成功。浏览器测试在 Chromium sandbox 中 SIGABRT，后续测试仍待结果/权限提示处理。当前无法确认 Agent 正常接收新指令。尚未报告 Agent Advice 兼容验证结果。 | 不重复启动或改写 B 的代码；在 Orca prompt 可接收输入后，完成浏览器限制报告、Agent Advice 兼容性检查、文件边界检查和本地提交。 |
| C · Independent QA | 尚未创建 Worktree/任务 | 计划分支 `feat/ledger-v2-qa` | 可先制作 `docs/qa/**` 验收矩阵和测试计划；正式集成审查必须针对 A+B 组合后的明确 commit。 | Orca Copilot 可用模型目录包含 `claude-sonnet-5.5`；未启动。 | 建立独立 QA Worktree，先准备计划；待集成 commit 后再运行正式集成测试。 |
| D · DevOps & Release | 尚未创建 Worktree/任务 | 计划分支 `feat/devops-release-v2` | 首期只读审查主 Worktree 部署文件，输出迁移和发布方案；不可改动保留文件。 | 发现容器构建上下文可能将 `resources/ledgers` 打入镜像；schedule workflow 与 launchd 模板仍在主 Worktree。未运行 Docker/AWS/GitHub 写操作。 | 在独立 Worktree 启动计划阶段；先提出隔离数据与代码发布的安全迁移方式。 |

**注意：**A 的 `worker_done` 报告表示任务行完成，不代表本地 commit 已建立；B 仍处于运行/待输入状态。所有 Worktree 均按只读方式检查，未被删除或合并。

## Git 与保留文件状态

- Supervisor 主分支 `feat/knowledge-platform-integration` 当前 HEAD 为共同基准，暂存区为空；主工作树有历史运维文件和报告未提交。
- A/B Worktree 都仍位于基准 SHA，代码为各自未提交改动。没有 push、合并或部署。
- 需原样保留的部署相关本地文件：`.dockerignore`、`Dockerfile`、`deploy/Dockerfile.ecs`、`deploy/Dockerfile.ecs.dockerignore`、`deploy/runtime.env.example`、`deploy/sync-and-deploy-ledgers.sh`、`scripts/ledger-sync-deploy.mjs`、`tests/ledger-sync-deploy.test.js`、`.github/workflows/ledger-daily.yml`、`deploy/local/ledger-daily.plist.example` 及其配套文档。
- Root 和 ECS Docker ignore 规则当前显式重新纳入 ledger index/snapshots；Dockerfile 又复制 `resources/ledgers`。在证明镜像构建上下文不含真实台账前，禁止运行 Docker build 或发布。
- GitHub workflow 同时含定时/手动触发；launchd plist 含日历触发。两者仅作为未提交本地成果保留，不启用、不纳入当前开发基准。
- `.env`、真实台账、运行数据未读取。静态凭据格式扫描未发现私钥、GitHub token 或 AWS access key；这不替代人工逐文件 release review。

## 依赖与接口

- A 是版本 manifest/diff 与同步持久化的契约生产者；B 消费冻结契约实现 v2 API/界面和工作副本。B 可使用 mock，但不能等待真实映射才开始 UI/API seam。
- `sourceProjectId → internalProjectId` 实际业务映射与源字段位置未确认。虚构 fixture 可测试映射接口；生产未知映射一律拒绝。
- v1 只读保留，不强制迁移；跨 v1/v2 差分默认关闭。
- Worker C 只读产品源码/Worker worktree，负责独立 QA；Worker D 先审阅部署，不进行外部写入。
- 1000 条为第一阶段全链路目标；517 必须验证；2000 是探索性压力测试；正式 SLO 未定。

## 当前需要负责人决定

1. `project_id` 在上游的确切位置、映射表的批准人/维护方式，以及顶层 metadata 如何按项目拆分。
2. 1000 条全链路正式性能门槛、字节上限及浏览器目标环境。
3. v1→v2 历史迁移和跨 schema diff 是否需要及何时开放。
4. 项目映射确认后，谁可显式创建 v2 审批工作副本；保持现有角色/审批权限不变直至另有决策。

## 下一步顺序

1. 不打断 A/B；分别解决 Worker 的本地 Git 元数据权限和 Orca terminal 人工提示。
2. A/B 独立提交后，Supervisor 做文件清单/敏感信息/接口一致性审查；本阶段不合并。
3. C 准备验收矩阵；D 编写安全迁移/发布方案。
4. A+B 集成后才安排 C 正式回归；部署候选必须先移除 image/data 耦合风险并通过人工审查。
