# 正式发布前检查清单

本清单用于后续人工审批发布；当前没有授权 push、合并 main、AWS 写入、数据库更改或启用计划任务。代码发布和台账数据更新分别验收。

## 1. 变更与 Git

- [ ] 审阅目标 commit、分支和准确文件清单；无意外 staged/未跟踪文件。
- [ ] A/B commit 分别通过 Supervisor 文件边界和契约审查；完成合并前集成回归。
- [ ] 不包含真实台账、凭据、内部截图、临时副本、patch 或本机绝对路径。
- [ ] `package.json` 与 `package-lock.json` 一致；依赖变化有理由且审阅。
- [ ] 负责人明确批准目标仓库和发布范围；push/合并需单独确认。

## 2. 台账数据安全与版本

- [ ] 上游路径固定为 `abist-co-ltd/catia-agent-pipeline/resources/expert_directives.json`，实际 commit/blob SHA 可追溯。
- [ ] 未知/歧义 `project_id` 映射会拒绝发布和跨项目访问；映射配置来自负责人批准来源。
- [ ] manifest、snapshot、内容哈希和历史不可变性校验通过；v1 仍可只读兼容。
- [ ] 同步失败、并发、截断/重复 ID、损坏文件、磁盘错误不改变活动 manifest 或审批记录；回滚不删历史。
- [ ] 数据版本更新与代码部署解耦；更新台账不触发重新部署。
- [ ] 测试使用虚构 fixture 和 mock，不将真实台账发送给模型、GitHub API、云服务或第三方。

## 3. 容量和测试

- [ ] `npm test`、`npm run build`、Knowledge Graph、Ledger Versions、Agent Advice 浏览器测试通过；失败/跳过有说明，不因失败删除断言。
- [ ] 500、501、517、1000 通过解析→映射→差分→存储→API→图谱完整链路；2000 条探索性压测结果单列。
- [ ] 记录字节数、解析/diff/存储/API wall time、heap 峰值、分页和图谱渲染结果；正式 SLO 由负责人批准后判定。
- [ ] 检查既有 Agent Advice 只读语义、证据范围、取消行为和人工审批边界无回归。
- [ ] 沙箱拒绝的本地监听/浏览器测试标记为环境阻塞；不得以提升权限绕过。

## 4. Docker 和数据存储

- [ ] 构建上下文中不存在 `.env`、台账正文、`resources/ledgers/index.json`、snapshots、`.data` 或密钥文件。
- [ ] Dockerfile 不把版本数据复制进 application image；`.dockerignore` 默认排除数据目录。
- [ ] ECS 容器重启不会丢失其所需的持久数据；未批准持久化层前不得部署同步器/台账数据。
- [ ] 本机目录存储路径、权限、备份和恢复经过本地验证；S3 适配仅在后续 AWS 审批后实现。
- [ ] 容器非 root、健康检查、生产/演示模式和环境变量模板核对；镜像 tag 不可变且与 commit 对应。

## 5. 计划任务与发布流程

- [ ] Orca Automations 是唯一计划调度入口；GitHub Actions schedule 和 launchd 不启用、不提交。
- [ ] 代码发布流程不包含台账同步数据；同步流程不构建/发布应用。
- [ ] dry-run/预检、最小权限、镜像 digest、ECS 现有配置并发保护、发布后健康检查和回滚条件已审阅。
- [ ] 本地 mock 测试完成；真实 GitHub push、ECR/ECS 操作和 schedule 启用均获得负责人当次明确确认。

## 6. 上线后与回滚

- [ ] 指标/日志不记录台账正文、token、个人信息；告警能区分 app health 与 ledger sync 失败。
- [ ] 部署后验证服务 health、版本、认证、项目隔离、ledger data mount/store 和审批历史不变。
- [ ] 回滚步骤、旧 task definition/image digest、活动 manifest 恢复及数据一致性责任人已写明。
- [ ] 出现跨项目泄露、批准历史变更、snapshot hash 不一致或数据丢失时停止发布并启动事故处理。
