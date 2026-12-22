# ABKP-Operations 发布策略

1. 自动发布只使用已批准应用 commit `4511358f7897b33f1d4aed634a9b50162b18b954`，从该 commit 的 Git archive 构建；不读取当前开发分支源码，不发布未提交/未验收代码。
2. 台账数据作为独立版本输入构建；真实 JSON、mapping、日志和运行数据不得 Git add/push。
3. 同步比较基于内容 hash 和 ID，只有新数据版本或尚未发布的 ledger release fingerprint 才构建/更新 ECS。相同 ledger fingerprint 不重复部署。
4. 用既有 ECR，tag 含 ledger fingerprint + app commit；ECS task definition 使用 digest pin。仅基于当前稳定 task definition 复制配置并替换应用镜像，不变更网络、role、secret、容量、FARGATE_SPOT 或数据库。
5. Docker buildx 必须和 task 的 Linux CPU 架构一致；镜像在推送前离线验证每个 v2 snapshot 的 hash 和解析条数。
6. 新 revision 后有界等待 ECS Canary 主部署完成及 DB ready。失败时请求回到部署前的 task definition ARN，记录两边 revision 和脱敏错误类别；Canary短暂保留已完成的旧 task set不应触发误回滚。
7. 代码发布与台账版本不同步：应用 SHA 变更需要独立验收和人工批准后更新 `APP_COMMIT`；每日 automation 不得自动选择 main 最新源码。
8. 不推送真实快照到 GitHub；ECR 必须保持私有。不得未经批准引入新 AWS 资源或付费模型。

## 发布记录

每次实际发布的应用SHA、ledger fingerprint、ECR digest、旧/新revision、ready结果和错误类型保存在本地忽略的 `.data/operations/` receipt中。公开仓库文档不存放环境专属记录。V2版本API受认证保护，部署自动化不读取或复用用户登录凭证。
