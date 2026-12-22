# ABKP-Operations 运维手册

从仓库根目录运行：

```bash
node operations/abkp-operations.mjs check
node operations/abkp-operations.mjs dry-run
node operations/abkp-operations.mjs status
node operations/abkp-operations.mjs run
node operations/abkp-operations.mjs retry
node operations/abkp-operations.mjs rollback <完整的旧task-definition-ARN>
```

`check` 只读；`dry-run` 执行稳定版本中的虚构 V2 同步测试，包含变化、无变化、容量和隔离场景，不联系 GitHub/AWS、不改正式目录；`run` 和 `retry` 使用同一 idempotent 流程。执行记录写入被 Git 忽略的 `.data/operations/`，只记录 SHA、版本数、digest、revision、耗时和脱敏错误类别，不记录台账正文或凭据。

首次部署前，将 `operations/runtime-config.example.json` 复制为 `.data/operations/config.json`，填写本机批准的环境值及现有持久 ledger/mapping路径，并限制文件权限为当前用户可读写。该配置只用于定位环境，不存AWS凭证；脚本会拒绝缺项或不匹配的mapping。不要将本机config复制到Git、镜像或公开工单。

运行顺序：检查批准应用 worktree；通过本机 Git credential helper 只读获取固定上游 main；用明确 mapping 校验并更新 V2 不可变快照；以内容版本指纹判重；如尚无对应镜像，使用固定应用 commit 加本地完整 V2 版本库构建；离线校验 manifest、每份快照 hash 和条目数；推送现有私有 ECR；基于当前稳定 task definition 仅替换镜像；有界轮询 ECS Canary 主部署的完成状态和任务数；检查 `/api/health/ready`。失败后请求回滚到之前 task definition；下次 `retry` 从已有 manifest/ECR tag 继续。ECS 可能在 Canary 完成后短暂保留已完成的旧 task set，脚本会接受所有部署均完成的状态，不要求部署列表瞬时只有一项。

不要清理快照、锁或 `.data/operations` 来绕过错误。遇到活动锁先确认没有运行中的同步进程。不要执行 `seed:demo`、数据库迁移、台账覆盖或跨项目授权变更。

### 主机和凭据

Orca 计划任务运行在本机。Mac睡眠/关机或Orca未运行时不能保证执行；24小时missed-run grace内恢复可能补跑一次，超过窗口时下次计划从上游main幂等追平。Docker不可用、AWS profile无效/过期、网络失败时前置检查跳过；恢复现有Docker或刷新现有AWS profile后下次执行重试。保持Mac已登录、唤醒且Orca、网络和Docker可用。AWS不依赖Mac上的Ollama。

### 失败处理

- GitHub/JSON/hash/mapping 错误：不发布，不改旧历史指针。
- Docker/ECR 失败：已校验快照保留，下次复用数据继续；相同 tag 的 ECR 镜像复用。
- ECS/ready 失败：恢复先前 revision；确认旧服务健康后保留失败 receipt。
- DB ready 失败：不绕过认证、不写业务数据，发布判失败并回滚。

ECS ready 检查不等于已登录的浏览器业务验收。V2 目录API需要认证；自动化不读取或复用用户凭证。镜像发布前离线检查所有快照 hash 与解析条数，线上公开只读探测 `/api/v2/ledger-versions` 返回 401（访问控制生效），因此用户登录后的版本选择仍由授权人员验收。
