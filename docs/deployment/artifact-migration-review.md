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
