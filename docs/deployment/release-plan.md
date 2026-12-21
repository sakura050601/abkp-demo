# 发布准备与调度方案（审查稿）

状态：静态源码审查完成；未获准 push、AWS 写入或启用计划。审查基准 `9855f8e98f41ec8b0f7e29f420f738bcdcf4e599`，专用 Worktree 分支 `sakura050601/release-prep-v2`。检查时 `package-lock.json` 已有未提交修改，本任务未触碰它。

## 证据边界

### 源码确认

- `deploy/Dockerfile.ecs` 采用 Node 24 多阶段构建，runtime 为 `node` 用户，提供本地 `/api/health` Docker 健康检查；复制 `dist`、`server`、`shared`、package 文件，不复制 `resources/ledgers`。
- `deploy/Dockerfile.ecs.dockerignore` 默认排除构建上下文，仅重新放行应用代码、锁文件及 `resources/ledgers/README.md`；不会放行 ledger index/snapshots。根目录 `Dockerfile` 当前是注释掉的旧模板。
- `deploy/build-and-push.sh` 生成源码 commit 相关的唯一 tag，并在成功 push 后查询 digest；脚本含真实 Docker/AWS/ECR 操作路径，不能作为 mock 验证直接运行。仓库没有已核实的 ECS task definition/service 配置。
- `deploy/runtime.env.example` 将 Supabase URL、邮件发件人列为空配置，提示敏感值用 ECS Secrets；应用运行需要现有 Supabase 服务。ECS 容器本地 `.data` 目录不能作为持久快照库。
- 清单与业务需求要求数据更新和应用发布分离；Orca Automations 是唯一计划入口，尚未启用。

### 推断和未验证

- 若将来改动 Docker ignore 或 Dockerfile，ledger 被重新纳入 context 或复制进镜像会造成数据外泄/代码数据耦合风险；当前静态规则未见此行为。未执行真实 context 枚举或镜像扫描。
- AWS 账号、ECR、ECS、VPC、负载均衡、Supabase 网络、Secrets、日志保留、镜像不可变设置及现行服务状态均未查询，不从历史文档推断资源存在或可用。
- 现有容器健康端点仅说明应用 HTTP 进程可响应；它不证明认证、数据库、项目隔离、台账数据或审批链路可用。

## 推荐发布门槛

1. 先确定获批 commit 与明确文件清单；审查 `git status`，避免纳入真实 ledger、凭据、`.env`、内部截图和本机数据。同步台账不触发代码发布。
2. 在只含虚构 fixture 的隔离目录检查 Docker context 清单；哨兵 fixture、manifest、snapshots、`.data`、`.env`、密钥均不得进入 context/image。当前 Docker allowlist 是正向保护，后续修改须维持该边界。
3. 构建与发布身份分离；为源码 commit 生成唯一不可变 tag，部署时固定 `repository@sha256:digest`。禁止覆盖同名 tag。记录 commit、digest、平台和构建结果，不记录真实数据正文。
4. 发布前由获批只读检查核对目标 service 稳定状态、现有 task definition、角色、网络、环境变量/secret 引用、挂载、端口、日志、健康检查和资源；保存当前 task definition revision/digest。字段 diff 只允许已批准变更，服务或任务状态变化时停止并重做预检。
5. 启用 ECS deployment circuit breaker 与 rollback 后，先部署单个受控服务并观察容器/负载均衡健康、应用健康及认证/数据库/项目授权人工验收。回滚到已记录的旧 task definition/digest；镜像回滚不回滚数据库或 ledger 数据。
6. Orca Automations 后续只调度 data-only 同步入口；单独授权、确认 owner、时区、单实例锁、有限重试、告警及恢复流程。当前不创建或启用 Automation；不加 GitHub Actions/launchd schedule。

## 数据持久化边界

业务规范将原始 ledger 快照置于经批准的本机持久目录，原始版本不可变，工作副本和审批历史隔离。不要把该目录写入镜像或 ECS 临时层。代码目前未提供经批准的 ECS ledger 持久读取路径；需独立批准存储方案（例如未来私有 S3/EFS 评估）、IAM、备份/恢复和适配实现后，ECS 才能消费此数据。Supabase 继续保存应用状态；Docker 卷不是 Supabase，也不能替代其数据库。

## 发布核对

- [ ] commit、分支、源码文件清单已人工审阅；无意外修改或真实数据。
- [ ] mock-only 测试使用虚构数据；无 GitHub/AWS/Docker publish/生产 DB/外部模型调用。
- [ ] 隔离 context/image 哨兵检查通过；tag 唯一，digest 固定。
- [ ] task/service 目标、VPC、TLS 入口、最小 IAM、Secrets、CloudWatch 日志和告警经负责人批准。
- [ ] 健康检查、人工业务验收、失败停止与旧 digest 回滚步骤就绪。
- [ ] 代码发布与 ledger 同步分开；唯一计划入口仍为 Orca Automations，未批准前保持关闭。

## 本次验证

只进行文件与 Git 静态检查，以及 AWS 官方文档/价格页面只读研究；未执行测试脚本、Docker、GitHub、AWS、Supabase、推送或部署。AWS 当前资源状态与完整成本报价仍待资源所有者在后续批准阶段确认。

## 本轮候选基线与阻塞核对

### Git / publish candidate（本地证据）

- 当前 release Worktree 为 `sakura050601/release-prep-v2`，HEAD `3cad08111c5063e6299cf2f8d33b6492c171a5fc`；相对集成基准 `9855f8e98f41ec8b0f7e29f420f738bcdcf4e599` 只有两个 D 文档 commit（`5a9ff92`、`3cad081`）。因此它是文档候选，不是含后续主 Worktree 本地改动的应用候选。
- 主 Worktree（`feat/knowledge-platform-integration`）HEAD 为 `39799de098d1bf830d14c4bdbc97c1270d8966de`，且 `git status` 显示已修改 Dockerfile、ECS Dockerfile、运行环境模板和其他产品文件，并有未跟踪同步脚本、测试、schedule 模板、workflow、patch/报告等。它们没有可审阅的提交 SHA；未迁移、未暂存、未覆盖。其工作副本在 Dockerfile 中新增 `COPY resources/ledgers`，是未提交改动。
- 现阶段没有经负责人批准的唯一应用 publish commit。若仅评审当前 release HEAD，`deploy/build-and-push.sh` 会因为其显式检查到未提交 `package-lock.json` 而在 Docker 之前退出；此锁文件修改必须由其所有者处理并进入明确候选或保持阻塞，Worker D 未改动它。

### 数据、Secrets 和 Docker context

- 当前已提交 `.gitignore` 忽略 `resources/ledgers/index.json`、ledger 其他内容及 `.data`；`git ls-files resources/ledgers` 只列 README。当前已提交 ECS 专用 ignore 是默认拒绝后仅 allowlist README；对应 ECS Dockerfile没有 ledger `COPY`。所以当前 committed context 规则不包含 ledger JSON，且已提交 ECS image 规则没有复制 ledger。
- 主 Worktree 的未提交 Dockerfile 变更新增 ledger `COPY`，但其 ECS 专用 ignore 仍只重新放行 README；若仍用 `-f deploy/Dockerfile.ecs` 和根 context，静态规则显示 JSON 不在 context。不能把这一点当作已运行的 context/image 扫描证明。若 context 改为 root Dockerfile/其他 ignore 组合，规则会不同，发布前须对隔离虚构 sentinel 逐项验证。
- Git worktree 没有跟踪真实 ledger 文件或 `.env`；当前发布模板是空值。主 Worktree 仍有大量未跟踪文件，故不能笼统声明“整个主 Worktree 无秘密/真实数据”。未读取或输出凭据，也未扫描忽略文件内容。只允许在已审阅候选与隔离 mock context 上作无敏感数据验证。

### 运行数据、Spot 与恢复

- 已提交 ECS Dockerfile 默认 `DEMO_MODE=false`；`server/index.js` 在正式模式要求 Supabase 配置，正式 `project_states`/成员/认证路径落在 Supabase。ECS 容器进程内 sessions 是内存状态，task 替换会让其过期/丢失；应用业务数据按 Supabase 版本控制，不应落在容器层。
- ledger v2/local preview provider 读取配置的本机文件目录；规范要求 immutable snapshots 与 manifest 放在持久目录。现有 ECS task definition、卷挂载、ledger 存储适配均未取得，因此不能证明 ECS 能读取持久 ledger。若把 snapshots 仅放镜像或容器层，更新不独立、容器替换也不保证保存；ledger 工作副本/审批沿既有工作空间规则，不能靠回滚旧镜像恢复数据。新旧 ledger 与审批记录需单独核对/恢复。
- ECS/Fargate Spot 技术上可运行可中断容忍的服务任务；官方文档说明中断预警约 2 分钟，Spot 无容量时不会自动转成按需 Fargate，单任务服务可能在替代容量到来前中断。当前无 service capacity-provider strategy 证据。若以后使用 Spot，只能在负责人批准且应用对 SIGTERM/无状态重试、Supabase durable writes 和 ledger 不写临时层的设计验收后考虑；不能将中断后重发未知结果的 AI/同步请求视为无成本。

### Prior deployment evidence and exact release blockers

- 当前仓库和已检查 Worktree 没有可确认的既有 ECR image digest、已部署 task definition revision 或 service 状态。过往 `deploy/README.zh-CN.md` 的历史描述不构成当前 AWS 证据；本次没有 AWS API/控制台访问，不能断言服务、仓库、tag immutability、Spot、回滚开关或网络配置现状。
- 阻塞：选定并提交完整应用候选；处理 lockfile dirty；单独审查主 Worktree 未提交/未跟踪改动，尤其任何 Docker ledger COPY、schedule/workflow、sync-and-deploy 与 patch；确认批准的 build context/image 纯代码边界；确认实际 task definition/service、旧 revision/digest、capacity provider、VPC、secrets、Supabase 出站和 CloudWatch 设置；批准 ledger persistent store/备份恢复；核验 tag immutability 与任务回滚机制。
- 发布后的健康门槛分层：Docker `HEALTHCHECK` 调 `/api/health` 只验证端点响应。另需 service/ALB target healthy、部署稳定、`/api/config` 显示生产模式、未授权 state 请求拒绝、批准的测试用户认证、Supabase 状态读写/版本 CAS、项目授权、工作副本及审批历史持久化人工验收。失败即停止流量扩大，记录旧 task definition 和 image digest，恢复已批准旧 revision 并确认服务稳定；不要覆盖/回滚 ledger 原始版本或 Supabase 历史。

### 负责人明确批准门

1. **代码候选/发布范围：**确认唯一 commit、目标仓库/分支、准确文件清单、锁文件归属与构建平台；审查上面主 Worktree未提交和未跟踪内容，决定逐文件纳入或排除。
2. **数据安全：**批准是否由 ECS 读取 ledger、持久存储、目录权限、KMS/IAM、备份/恢复负责人；真实正文不得随镜像或发送模型。
3. **云目标与容量：**获批操作者只读核对 AWS 账号/区域、目标 service/task definition、现有 revision/digest、VPC/入口、execution/task role、Spot/on-demand strategy、ECR tag immutability 与日志/secret 引用；此后仍需当次批准 push/deploy 写入。
4. **运行和恢复：**批准 TLS/域名、Supabase 连接、Secrets、日志字段/保留/告警、健康门槛、人工验收账号、rollback owner 与旧 revision 恢复步骤。
5. **计划：**另行批准唯一 Orca Automation 的 owner、时区、单例锁/重试/告警与数据目录；在那之前不得启用 schedule 或其他定时入口。

以上是静态证据与待批准项；未执行 build、mock、网络、AWS/GitHub、ECR/ECS、数据库或发布动作。
