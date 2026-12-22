# ABKP-Operations Automation 规格

唯一调度入口：本机 Orca Automations。目标 `daily 08:00 Asia/Tokyo`，不启用 launchd、GitHub Actions 或第二个 scheduler。定时任务只调用固定 `operations/abkp-operations.mjs run`；不要求每天启动多个 LLM Worker。手动安全验证调用同一任务的 `dry-run`。

## 前置检查

Orca计划执行前运行 `node operations/abkp-operations.mjs precheck`。只有批准app commit对象、V2 catalog/mapping、当前ECS服务稳定、授权mapping一致、Docker Engine和GitHub只读读取可用时继续。预检不构建、不推送、不更新ECS。预检失败会在Orca执行记录中显示并等待下一计划。

## 幂等与发布

固定上游 `abist-co-ltd/catia-agent-pipeline/main:resources/expert_directives.json`。V2 synchronizer 校验源 blob、schema、project mapping，使用持久锁和 CAS；仅内容变化创建新不可变版本。部署指纹排除无内容变化的源 commit/抓取时间，只包括完整历史版本 hash、mapping revision 与固定应用 SHA。对应 digest 已在 ECS 时不构建、不更新服务；第一次见到数据指纹时才打包完整历史到现有 ECR。

每次 receipt 记录开始/完成时间、耗时、是否变化、是否尝试/完成部署、源 commit/blob SHA、latest version ID/count、总历史版本数、release data hash、应用 commit、镜像 digest、旧/新 ECS revision、ready 检查、结果和脱敏失败原因。Orca run history另保留调度/手动触发时间及任务输出。

## 离线/漏跑

Mac 睡眠、关机或 Orca 停止期间不保证触发；missed-run grace 仅能处理 Orca 恢复时仍在窗口内的漏执行。超过 grace 不补跑每个日历实例；下一次日任务取最新 main，与持久目录对账后一次性补齐。AWS profile 需要在登录会话仍有效；不可无交互恢复的过期凭据会使预检失败。Colima 当前 Broken 时预检失败，不尝试删除或重建 VM。Docker 修复后下一日重试。

## 当前落地状态

- 唯一Orca daily schedule已启用，时区Asia/Tokyo，时间08:00。
- 手动Automation隔离dry-run 12通过、0失败、0跳过；变化/无变化同步场景由虚构fixture验证，没有写生产数据。
- 完整生产run成功；上游无内容变化，因此没有新建快照。镜像打包检查覆盖所有保留版本，ECS ready检查通过；紧接的重复run返回`unchanged`，没有重复部署。
- V2 API需要认证；自动化不绕过认证，完整登录后页面验收由授权用户执行。
- Orca/AWS/Docker是本机运行依赖。Mac睡眠/关机、Orca未运行、网络/Docker不可用或AWS profile过期时任务会跳过/失败；grace内恢复可补跑一次，之后的日计划会幂等追平。
