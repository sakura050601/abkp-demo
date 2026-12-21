# 发布产物与数据隔离审查

审查 commit：`9855f8e98f41ec8b0f7e29f420f738bcdcf4e599`。对照本 Worktree 源码静态检查；不代表远端或 AWS 现状。

| 项目 | 当前源码事实 | 发布要求/待办 |
|---|---|---|
| `deploy/Dockerfile.ecs` | Node 24 构建与 runtime 多阶段；最终镜像复制 `dist`、`server`、`shared`、package files；非 root `node` 用户；定义 `/api/health` Docker 检查。 | 继续禁止复制 snapshots、manifest、`.data`、凭据；变更后以虚构 sentinel 验证镜像文件清单。 |
| `deploy/Dockerfile.ecs.dockerignore` | 默认 `**`，只 allowlist 应用代码与少量必要文件；ledger 目录只放行 `resources/ledgers/README.md`，未放行 JSON。 | 保留默认拒绝；先检查 context 再构建，禁止宽泛放行 `resources/` 内容。 |
| 根 `Dockerfile` | 旧 Node 22 代码均在注释中。 | 不把它误认为当前 ECS build target；明确指定 ECS Dockerfile。 |
| `deploy/build-and-push.sh` | 存在 Docker build、本地容器 smoke、AWS 身份/ECR 校验和 push 分支；成功后查 digest。 | 本次不运行。发布身份应分权，使用 immutable tag 和 digest；审阅脚本所有副作用后由获批人员执行。 |
| `deploy/runtime.env.example` | 配置模板不含值，标出 Supabase 与邮件 secrets。 | 不把密钥放入 Git、镜像或 `VITE_*`。ECS secret injection 需 execution role 对指定 secret 的最小读取权限；应用调用 Bedrock/S3 等才用 task role。 |
| 台账与 `.data` | Docker ignore 当前不允许 ledger JSON；Dockerfile 无 ledger `COPY`。业务规范要求真实台账/运行数据位于批准的持久目录。 | 不把本机 ledger 快照塞进构建上下文、镜像或 ECS 临时文件层；不改写原始版本。ECS 持久读取适配/存储审批尚缺。 |
| Supabase | 运行模板保留当前 Supabase 配置入口；部署文档要求继续用现有项目。 | 由批准的网络访问现有 Supabase；不复制数据库进容器、不运行 schema/seed/迁移或连生产库作为此任务验证。 |
| 日志/回滚 | 源码只定义容器 health probe；未发现可据以确认的当前 task/service 部署策略。 | CloudWatch 设置日志保留和访问权限；不得记录 ledger 正文、prompt、secret。发布前记录旧 task definition 与 digest；失败时 circuit breaker/人工回滚，数据独立处理。 |

## 风险解释

当前静态检查没有证据证明真实 ledger 会进入 ECS context/image。风险在于未来改动 ignore allowlist、Docker `COPY` 或构建 context 根目录；必须将 sentinel absence 设为发布门槛。镜像不携带数据也意味着容器重启不能依赖本地层保存 snapshots。Health endpoint 返回成功只代表其自身检查范围，不代表 Supabase 可用或业务授权正确。

## 不可变制品流程

- Build 输入：人工批准的 commit、受审锁文件、固定平台；记录 source commit 与构建摘要。
- Tag：commit/发行标识组合且仓库开启 tag immutability；已存在同 tag 但 digest 不同则停止。
- Deploy：task definition 引用 `repo@sha256:digest`。发布前/后对任务定义关键字段做 diff，不意外更改 role、网络、secret、volume、端口或日志。
- Rollback：复用已记录旧 task definition/digest，确认服务稳定与健康；不删除历史镜像或 ledger 版本，也不把应用回滚解释为数据回滚。

## 官方依据

- [ECS task execution role](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task_execution_IAM_role.html) 用于 agent 拉取镜像、写日志和读取 task definition 引用的 secrets。
- [ECS task role](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task-iam-roles.html) 授权容器中的应用代码访问 AWS 服务，应最小化到实际调用。
- [ECS deployment circuit breaker](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/deployment-circuit-breaker.html) 可按启动/健康失败判定并自动回到最近完成的部署；实际启用情况未查证。
- [ECS Secrets Manager 注入](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/secrets-envvar-secrets-manager.html) 仍需保护 task definition、容器环境和日志访问。

## 补充：当前分支证据、Spot 与恢复范围

当前发布准备分支 `sakura050601/release-prep-v2` 在 `3cad08111c5063e6299cf2f8d33b6492c171a5fc`；与 `9855f8e98f41ec8b0f7e29f420f738bcdcf4e599` 相比只有 D 文档提交。主 worktree 仍在 `39799de098d1bf830d14c4bdbc97c1270d8966de`，有应用/Docker 修改与多个未跟踪文件，不能把它们当成候选 commit。主 worktree 未提交 Dockerfile 添加了 `COPY resources/ledgers`，但 ECS-specific ignore 只放行 `resources/ledgers/README.md`；这是源码规则推断，尚无 build context 或 image inspection 结果。release worktree 的 `package-lock.json` dirty 会触发发布脚本在 Docker 之前拒绝。

`.gitignore` 与已跟踪文件清单表明当前真实 ledger 文件未被 Git 跟踪；空白 `runtime.env.example` 不是 secret。未跟踪文件存在于主 worktree，所以不能宣称其全树无数据或凭据。当前 ECS task definition 和镜像 digest/revision 无本地证据，历史 README 不能作为 live AWS 状态。

正式应用使用 Supabase `project_states` 等持久化业务状态；sessions 在进程内存。ledger local provider依赖显式文件目录，当前没有 ECS ledger durable mount/store 证据。Fargate Spot 可用作可中断任务容量，但需接受约两分钟中断告警及 Spot 无容量时不回退 on-demand 的行为；实际服务 strategy 未核验。只在 durable data、SIGTERM、重试幂等与人工恢复均经批准验收后考虑。

发布阻塞和 owner gates 已列在 [release plan](release-plan.md) 的“当前候选基线与阻塞核对”章节；核心项是批准唯一代码 commit、审查主 worktree dirty/untracked 文件、处理锁文件、隔离 ledger/secret context、批准 ledger 持久化、读核实际 task revision/digest/capacity/network/secret/log settings，再进行单独授权的 push/deploy。旧 revision/digest 只有读取得到并记录后才能写回滚步骤；源码 health check 本身不证明 Supabase、身份授权或审批历史完整。
