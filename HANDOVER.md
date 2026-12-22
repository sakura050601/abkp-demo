# ABKP-Operations 交接

## 运维职责

固定入口 `operations/abkp-operations.mjs` 提供 `run`、`check`、`dry-run`、`status`、`retry`、`rollback <task-definition-arn>`。脚本只使用显式批准的应用commit；每日同步不能选择开发分支、未提交代码或实验性源码。应用、台账、镜像digest与ECS revision分别记录。

## Automation 与结果

本机Orca是唯一调度器，每日08:00 Asia/Tokyo。Automation由固定脚本执行，不依赖监督对话，也不会启动Worker。手动隔离dry-run、完整发布路径和重复运行路径均已验证。receipt及Orca run history提供开始/完成时间、结果与脱敏失败信息；`status`可查看最新receipt，历史receipt只写入被Git忽略的 `.data/operations/`。日常脚本从批准应用commit的Git archive运行，不依赖其他Worktree的未提交内容。

## 本地配置

运行前需在 `.data/operations/config.json` 提供该环境的AWS account/region、现有ECR/ECS目标、AWS profile、production health URL、ledger data目录和mapping文件位置。该文件应设置为仅当前用户可读写，禁止提交。它不应包含凭证；AWS认证继续由现有profile/credential provider管理。配置缺失或mapping不匹配时，脚本拒绝运行。

## 数据与安全

上游固定文件只读获取；`resources/ledgers/v2`保存不可变历史。真实快照和运行记录不进Git。Docker镜像在推送前校验manifest、完整文件hash和条目数。API认证不被运维流程绕过；本机服务、AWS、Docker、Git只读凭证过期或中断需人工恢复。

## 工作树

本地工作树清单保留在 `WORKTREE_INVENTORY.md`。它包含开发环境内部branch/commit状态，适合本地管理，不作为公开运维接口。不得自动删除、重置、归档或覆盖其他Worker成果。
