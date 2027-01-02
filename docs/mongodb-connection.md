# MongoDB 连接配置

使用 `MONGODB_URI` 配置完整 MongoDB 连接字符串。支持单节点、副本集、分片集群入口和 DNS SRV；连接参数放入 URI。自定义证书仅使用 Base64 编码的 PEM 内容，启动时在内存中解码，不读取证书文件。

## 环境变量

| 变量 | 用途 |
| --- | --- |
| `MONGODB_URI` | 必填，包含数据库名称的完整连接字符串，支持 `mongodb://` 和 `mongodb+srv://` |
| `MONGODB_USERNAME` | 独立用户名，与独立密码一起覆盖 URI 凭据 |
| `MONGODB_PASSWORD` | 独立原始密码，与独立用户名一起覆盖 URI 凭据，不进行百分号编码 |
| `MONGODB_TLS_CA_BASE64` | Base64 编码的完整 CA PEM 文本，可包含 CA 链，可单独使用 |
| `MONGODB_TLS_CERT_BASE64` | Base64 编码的完整客户端证书 PEM 文本 |
| `MONGODB_TLS_KEY_BASE64` | Base64 编码的完整、未加密客户端私钥 PEM 文本，与客户端证书同时提供 |

独立凭据优先于 URI 自带的认证资料。只要设置了 `MONGODB_USERNAME` 或 `MONGODB_PASSWORD` 中的任意一项，两项独立变量就会整组覆盖 URI 凭据，不从 URI 补全缺失项，也不会在认证失败后回退到 URI 凭据。仅设置独立密码时，不会沿用 URI 中的用户名。

例如 URI 为 `mongodb://uri-user:uri-pass@db.example.com/appdb?authSource=admin`，独立变量配置为 `env-user` 和 `env-pass` 时，实际使用的是 `env-user` 和 `env-pass`。

两项独立变量均未设置时，使用 URI 中的凭据。空字符串也属于已设置；使用 URI 凭据时需删除这两项变量。认证机制及其凭据要求由 MongoDB 驱动处理。没有配置任何认证资料时，由驱动使用 URI 指定的认证机制或无认证连接。

URI 中的用户名密码需要按 MongoDB 规则进行百分号编码。使用独立用户名密码变量时直接传给驱动，支持密码中的 `@`、`:`、`/`、`?` 等字符，不需要手工编码。凭据放入 Secret，不写入 ConfigMap 或提交到仓库。

读偏好默认保持 `secondaryPreferred`；可在 URI 中通过 `readPreference` 覆盖。副本集可填写 `replicaSet`，并保持 `directConnection` 为默认的 `false`，以便驱动发现成员与新主节点。

## 集群内 SRV 无 TLS

```dotenv
MONGODB_URI="mongodb+srv://db-svc.demo-database.svc.cluster.local/appdb?replicaSet=db&authSource=admin&tls=false"
MONGODB_USERNAME="app-client"
MONGODB_PASSWORD="replace-with-secret"
```

Kubernetes Headless Service 的 TCP 端口命名为 `mongodb` 时，会生成 `_mongodb._tcp` SRV 记录。URI 中不填写端口或成员列表。此示例只适用于能解析并访问集群内部地址的客户端。

`mongodb+srv` 默认启用 TLS，无 TLS 必须显式写入 `tls=false`。显式设置 `tls=false` 或 `ssl=false` 时，跳过客户端证书与私钥的成对检查，连接不使用证书；已有证书变量无需为此删除。

## 普通副本集无 TLS

```dotenv
MONGODB_URI="mongodb://db-0.example.com:27017,db-1.example.com:27017,db-2.example.com:27017/appdb?replicaSet=db&authSource=admin&tls=false"
MONGODB_USERNAME="app-client"
MONGODB_PASSWORD="replace-with-secret"
```

列表是驱动建立连接的初始入口；驱动连接成功后发现完整副本集。扩容通常不需要更新入口列表，移除成员时仍应保留至少一个有效入口供应用重启使用。

## TLS 与自签 CA

```dotenv
MONGODB_URI="mongodb+srv://db.example.com/appdb?authSource=admin&tls=true"
MONGODB_USERNAME="app-client"
MONGODB_PASSWORD="replace-with-secret"
MONGODB_TLS_CA_BASE64="<完整 CA PEM 文本的 Base64>"
```

由系统信任的 CA 签发证书时可省略自定义 CA。自签证书通过指定 CA 建立信任，同时验证服务端证书的有效期与主机名。仅进行服务端 TLS 认证时无需客户端证书。

需要双向 TLS 时增加：

```dotenv
MONGODB_TLS_CERT_BASE64="<完整客户端证书 PEM 文本的 Base64>"
MONGODB_TLS_KEY_BASE64="<完整未加密客户端私钥 PEM 文本的 Base64>"
```

Base64 编码的输入包含 PEM 的 BEGIN/END 行及换行。未显式关闭 TLS 时，客户端证书和私钥必须成对提供；不支持私钥口令配置。通过 Secret 注入上述环境变量，更新 Secret 后滚动重启 Rosales。

Kubernetes Secret 使用 `stringData` 时，直接填写环境变量的值：证书项是 PEM 的一层 Base64，用户名密码是原始文本。若使用 `data`，所有环境变量值都需再进行一层 Base64 编码；Kubernetes 会解开外层编码，应用解开证书内容的编码。

## X.509 认证

```dotenv
MONGODB_URI="mongodb://db.example.com:27017/appdb?tls=true&authMechanism=MONGODB-X509&authSource=%24external"
MONGODB_TLS_CA_BASE64="<完整 CA PEM 文本的 Base64>"
MONGODB_TLS_CERT_BASE64="<完整客户端证书 PEM 文本的 Base64>"
MONGODB_TLS_KEY_BASE64="<完整未加密客户端私钥 PEM 文本的 Base64>"
```

数据库需预先配置相应证书身份及权限。此模式不设置密码，用户名通常可以由客户端证书推导。

## 旧配置迁移

`MONGODB_PROTOCOL`、`MONGODB_CLUSTER_HOST`、`MONGODB_NAME` 已删除。将协议、主机或 SRV 名称、数据库名称合并到 `MONGODB_URI`，并显式填写需要的 `authSource` 和连接选项。没有 URI 时启动报错，不再拼接旧变量。

三项 Base64 证书变量继续使用。TLS 启停由 URI 决定：普通连接需要 TLS 时设置 `tls=true`，SRV 默认启用 TLS。提供证书内容不会自动开启 TLS。CA 可以单独提供，无需同时提供客户端证书和私钥。

独立用户名密码变量现在使用原始值。如果旧部署曾手工对这些变量进行 URI 百分号编码，迁移时恢复为原始用户名密码；写在完整 URI 内的凭据仍需编码。

## 启动检查

以下配置会导致启动失败。

- 缺少 `MONGODB_URI`，或 URI 路径中没有数据库名称。
- URI 中包含证书或私钥文件路径、证书内容或私钥口令。参数名忽略大小写，并按 URL 规则解码。
- 未显式设置 `tls=false` 或 `ssl=false`，且客户端证书与私钥只提供其中一个。

URI 格式、TLS 参数和认证机制由 MongoDB 驱动校验；解码后的 PEM 内容由 TLS 实现处理。

启用 TLS 后，驱动校验服务端证书和主机名。使用受信任的公有证书时无需额外配置 CA。私有 CA 使用 `MONGODB_TLS_CA_BASE64`。内网关闭 TLS 时在 URI 中设置 `tls=false`。

连接成功后，`connectMongoDBCluster` 会等待观看记录的 `(UUID, videoId)` 唯一索引创建完成。每个用户对每个视频只保留一条记录，按服务器本地日期更新。集群各实例应使用相同的时区。

升级前检查数据库账号的建索引权限。首次部署 #119 到 `develop` 时，按[部署脚本](../migrations/pr-119.mjs)的说明停写、备份并清理旧集合，再启动新版后端。生产环境执行普通迁移命令，无需清空集合。连接或索引初始化失败时进程以状态码 1 退出，日志不输出连接串、证书和原始驱动异常。

参考：[MongoDB URI](https://www.mongodb.com/docs/manual/reference/connection-string-formats/)、[Node.js TLS 配置](https://www.mongodb.com/docs/drivers/node/current/security/tls/)、[Kubernetes SRV 记录](https://kubernetes.io/docs/concepts/services-networking/dns-pod-service/#srv-records)。
