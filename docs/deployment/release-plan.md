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
