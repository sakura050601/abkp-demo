# ABKP-Operations 系统架构

## 边界

ABKP-Operations 负责台账同步、不可变版本校验、稳定应用打包、ECR/ECS 发布、就绪检查、重试/回滚与本地执行记录。业务 UI、AI 推理、Teams/CAD 和数据库 schema 不由该单元修改。

## 数据流

```mermaid
flowchart LR
  O[Orca Automation 08:00 JST] --> S[operations/abkp-operations.mjs]
  S --> G[上游 main 固定 JSON]
  S --> V[resources/ledgers/v2 持久版本库]
  V --> H{内容版本指纹变化?}
  H -- 否且已发布 --> R[记录 no-op]
  H -- 是或尚未发布 --> A[固定已批准应用 commit 4511358]
  A --> D[Docker Buildx + 完整快照校验]
  D --> E[现有私有 ECR]
  E --> C[现有 ECS Service]
  C --> Q[DB ready + ECS 稳定检查]
  Q -- 失败 --> B[恢复之前 task definition]
  Q -- 成功 --> L[脱敏运行记录]
```

每日流程使用固定脚本；只有失败诊断才需要 AI。应用源码 SHA 固定为 `4511358f7897b33f1d4aed634a9b50162b18b954`，数据更新不自动改变应用源码。镜像 tag 由台账历史指纹和应用 SHA 组成；ECS 使用 digest pin。

台账在原始项目的 `resources/ledgers/v2`，版本保留不覆盖。版本包仅进入现有私有 ECR 镜像，不进入 Git。应用服务使用现有 task role、Secret、网络、Supabase 和 FARGATE_SPOT 设置。

## 运行前提

- Mac 用户会话和 Orca runtime 正常；每日 08:00 JST 时主机已唤醒。
- Node.js 22+、Git、Docker/Buildx、AWS CLI现有profile可用。
- 上游固定仓库固定读取 main 的指定文件；本机 Git 通过已配置的 credential helper 只读 fetch，脚本不读取、传递或记录 credential 值。
- 现有 V2 mapping 与 ECS `LEDGER_V2_PROJECT_MAP` 一致；运行时拒绝映射不一致。
- AWS 权限只需要读取现有 ECR/ECS、推送既有 ECR、注册 task revision、更新既有 service 和等待稳定；不创建资源、不改 IAM。

## 状态

Orca唯一计划已配置为每日08:00 Asia/Tokyo并启用。手动Automation dry-run和完整发布/重复执行路径均已验证。发布脚本校验镜像中完整版本manifest、每份快照hash与条目数，并检查应用就绪状态。V2目录API受认证保护；自动化不绕过身份验证。运行详情保存在本地忽略的运维记录中，不写入公开文档。
