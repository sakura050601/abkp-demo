# ABKP-Operations 故障恢复

## 1. 读取记录

先运行 `node operations/abkp-operations.mjs status`，再确认 ECS 当前稳定 revision 和 image digest。不要清除本地数据或删除 Worktree。

## 2. 本地同步中断

V2 目录采用不可变 snapshot 和 manifest CAS。运行中锁存在时不要删除；确认旧进程已结束后再由管理员处理 stale lock。源 API、JSON、schema、mapping 或 hash 校验失败时旧 manifest 保持活动。

## 3. Docker/ECR 故障

Docker 不可用会令计划预检 skip。检查现有 Docker/Colima daemon；不得自动删除、重建或覆盖 profile。恢复 Docker 后执行 `retry`，已存在且指纹匹配的 ledger image tag会复用，避免重复推送。2026-12-22 `docker info`/Buildx可用性通过。

## 4. ECS/DB ready 故障

脚本保存部署前 task definition，更新后以有界轮询等待Canary主部署完成，并检查 `/api/health/ready`。失败时请求回滚至先前revision。若回滚也失败，暂停后续发布，使用AWS控制台核实当前revision并人工指回最后健康ARN；禁止修改Supabase schema或绕过认证。Canary和CLI waiter的错误处理已在首次运行后修正；操作结果以本地receipt为准。

## 5. AWS 凭据

只使用本机已经批准的AWS profile。过期时由授权用户使用既有登录流程刷新；不得读取或打印credential file、创建新profile、修改IAM或将凭据写入配置文件/Automation prompt。

## 6. Mac 未运行

主机睡眠、关机或 Orca 停止时任务不运行。唤醒后如果 Orca 仍在 missed-run grace 内可补跑；否则下一个每日任务拉最新 main 并追平。应用依赖持久 V2 目录，不依赖 ECS 临时层；AWS 服务不依赖个人 Mac 的 Ollama。

## 当前生产基准

应用SHA、ECS revision与ECR digest以本地最新成功receipt和AWS当前状态为准。运行记录保存在Git忽略目录 `.data/operations/`，不得加入Git或公开文档。
