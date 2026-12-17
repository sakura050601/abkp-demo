# ABIST Knowledge Platform 项目状态

更新日期：2026-12-17（Asia/Tokyo）

Worker A/B 共同代码基准：`86de73274894768398ee03ca41e0174280da7277`；当前 Supervisor 分支文档 HEAD：`be477b56cd4b736102bd94075d400edd39bc4d82`
管理原则：Orca Orchestration 跟踪 Worker；Orca Automations 是唯一计划调度入口。本文件不含真实台账或凭据。

## Worker 状态

| Worker | Orca 状态 / Worktree | 分支与 HEAD | 当前改动 / 交付 | 测试与阻塞 | 下一步 |
|---|---|---|---|---|---|
| A · Ledger & Data | Orca 的 A 实现任务与 follow-up 均标记 completed/succeeded；Agent liveness 曾为 `unverifiable/reclaimable`。不得据此推断 Agent 已退出，也不停止或重启。Worktree `.../ledger-sync` | `feat/ledger-sync-v2`；当前 HEAD 仍为共同基准 | 未提交：`scripts/ledger-sync.mjs`、`shared/directives.js`、`shared/ledger-version-contract.js`、`shared/ledger-diff.js`、`tests/ledger-sync-v2.test.js`、`tests/ledger-diff-v2.test.js` | Worker 报告 35/35 聚焦测试、517/1000 A 侧解析/diff/持久化通过，build 成功；1000 条 payload 1,624,830 bytes、A 侧总耗时 171.1 ms、heap 增量采样 22,424,448 bytes。`npm test` 有 16 项因本地监听 EPERM 失败。提交因 `.git/worktrees/ledger-sync/index.lock` Operation not permitted 失败，index 未改变。数据映射未获批准，生产默认拒绝。 | 只有在允许写入该 Worktree Git 元数据的安全环境中，按明确路径提交 A 的 6 个文件；不从 Supervisor 侧覆盖或提交 Worker 文件。 |
| B · Application | Orca task `task_7b9c935cabcf` succeeded，worker_done 已收到；终端可回收。Worktree `.../knowledge-workflow` | `feat/knowledge-workflow-v2`；HEAD `bf16c37c78a24b6be2d40644598113b077ce40b7` | 已提交 v2 API、图谱/版本界面 seam 与测试，共 8 个文件；工作树干净。 | Worker 报告 `npm test` 136 项通过、build 成功；Knowledge Graph 浏览器 1 项、Ledger Versions 2 项、Agent Advice 1 项通过。517/1000 合成记录分页完整，图谱投影保留全部记录并渲染 13 个节点。仍缺 A 的实际 provider、经批准的项目映射、审批工作副本集成、图谱记录 hash 溯源及完整 517/1000 端到端 diff/SLO 测量。 | 等 A 的契约实现后由 Supervisor 复核接口与隔离行为；集成审查交由 C，暂不合并。 |
| C · Independent QA | Orca task `task_eca828c2080c` succeeded；worker_done 已收到。Worktree `.../ledger-v2-qa` | `sakura050601/ledger-v2-qa`；基于 `be477b56` | 未提交新增：`docs/qa/ledger-v2-acceptance-plan.md`、`docs/qa/ledger-v2-review-checklist.md`、`tests/integration/ledger-v2/synthetic-ledger.js`、`synthetic-ledger.test.js`。没有改产品源码。 | Worker 报告 fixture generator 自测 2/2 通过；没有运行依赖 A+B 的正式集成/性能测试。验收计划覆盖 R1-R17、容量、E2E 和故障注入。Worker 指出任务书 SHA 不一致；已在 Supervisor 分支更正 A/B 任务书，C Worktree 中仍是其启动时的文档快照。其余待决项包括 project_id 映射、1000 条 SLO、501 条超限行为、v1/v2 迁移与工作副本权限。 | 等 A+B 集成 commit 后安排正式独立验证；C 文档暂未提交，保留在其 Worktree。 |
| D · DevOps & Release | Orca 主任务 `task_c136c10093e4` succeeded；提交 follow-up `task_2570432c5ef0` 因 Git index 权限失败。Worktree `.../devops-release` | `sakura050601/devops-release`；基于 `be477b56` | `docs/deployment/release-plan.md`、`docs/deployment/artifact-migration-review.md` 已创建并保留，尚未提交；暂存区为空。 | Worker 报告格式与敏感内容检查通过，mock `node --test tests/ledger-sync-deploy.test.js` 15/15 通过。确认 Docker context/image 会包含 ledger，旧同步发布入口耦合数据构建、ECR、ECS。未调用 Docker/AWS/GitHub/生产数据。项目映射、持久化读取、IAM、健康/回滚门槛和未来 Automation 仍待决策。index 写入报 `Operation not permitted`，未产生提交 SHA。 | 在具备获准 Git 元数据写权限的本机环境中，仅暂存并提交上述两份文档。 |

**注意：**A 的任务行已完成但本地 commit 未建立；B 已完成并建立本地 commit。C/D 正在执行。所有 Worktree 均保留，未删除、合并或发布。

## Git 与保留文件状态

- Supervisor 主分支 `feat/knowledge-platform-integration` 当前 HEAD 为 `be477b56`，管理文档已独立本地提交；历史运维文件和报告仍未提交。
- A 仍在共同基准上有 6 个未提交文件；B 已在共同基准之上建立本地 commit `bf16c37`，工作树干净。C/D 从 Supervisor 文档 HEAD `be477b56` 创建，初始工作树干净。没有 push、合并或部署。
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

1. 不打断 A；A 的提交受 Worktree Git 元数据权限阻塞，需在安全、获准的本机 Orca 环境中处理。
2. A/B 独立提交后，Supervisor 做文件清单/敏感信息/接口一致性审查；本阶段不合并。
3. C 准备验收矩阵；D 编写安全迁移/发布方案。
4. A+B 集成后才安排 C 正式回归；部署候选必须先移除 image/data 耦合风险并通过人工审查。
