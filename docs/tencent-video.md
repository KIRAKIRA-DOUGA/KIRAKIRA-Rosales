# 腾讯云视频投稿、多容器渐进转码与播放

每个分 P 使用一份 MPEG-DASH 清单。Rosales 管理素材、分档处理状态和审核结果。上传和转码产物存入私有 COS；视频按 `480p`（含音频或低分辨率兜底）、`720p`、`1080p` 三个独立异步 SCF 容器并行压制，基础档 `480p` 完成后即生成初始 `manifest.mpd` 并开放播放/审核，高清晰度档位完成后在后台渐进合并刷新 `manifest.mpd`。播放器从同步清单函数读取展开后的 MPD，并从腾讯云普通 CDN 下载带 Type D 签名的音视频分片。

## 开通与部署步骤

1. **私有 COS 桶**：创建私有 COS 存储桶（桶名须含 APPID 后缀），**启用版本控制**并禁止公有访问。为前端站点配置 CORS，允许 `GET`、`HEAD`、`POST`、`PUT`、`DELETE`、`OPTIONS` 和 SDK 请求头，暴露 `ETag`、`x-cos-version-id`、`x-cos-request-id`。配置未完成分块上传的生命周期清理规则。使用独立媒体域名，账号 Cookie 作用域应排除该域名。
2. **CAM 与环境变量**：在 Rosales 配置 `.env.template` 中的 `VIDEO_*`：
   - CAM 子账号需具备 `sts:GetFederationToken`、COS 上传与确认权限（`HeadObject`、`PutObject`、`PostObject`、`InitiateMultipartUpload`、`ListMultipartUploads`、`ListParts`、`UploadPart`、`CompleteMultipartUpload`、`AbortMultipartUpload`，范围覆盖 `source/video/*` 与 `source/cover/*`），以及异步调用转码 SCF 的 `scf:Invoke` 权限。
   - 每次下发的 STS 凭证仅允许写入单个对象，有效期 30 分钟。
   - `VIDEO_SCF_FUNCTION_NAME` 填写异步转码 SCF 函数名；`VIDEO_DEFAULT_COVER` 填写完整 HTTPS 默认封面地址（如 `https://media.example.com/covers/cover.jpg`）。
   - 保留原 Cloudflare 配置供灰度期间回退。
3. **普通媒体 CDN（`VIDEO_MEDIA_ORIGIN`）**：
   - 源站指向私有 COS 桶并开启私有回源鉴权；通过桶策略限制回源身份只读 `dash/*` 和 `covers/*`，显式拒绝读取 `source/*` 与列桶。
   - 预置默认封面 `/covers/cover.jpg`（或自定义文件名）并填入 `VIDEO_DEFAULT_COVER`。
   - 启用时间戳防盗链 **Type D**，对 `.jpg` 以外的文件鉴权，参数名为 `sign` 和 `t`，十进制时间戳，有效时长 **3600 秒**，密钥与清单函数的 `VIDEO_CDN_KEY` 一致（6–40 位字母数字），节点缓存键忽略签名参数。
   - 配置 CDN 跨域响应头，允许播放站点的 `GET`、`HEAD`、`Range`，暴露 `Content-Range`、`Accept-Ranges`、`Content-Length`。
4. **打包 SCF 函数代码**：在与 SCF 一致的 Linux x86_64 运行时下于仓库根目录打包：

```sh
mkdir -p build/video-scf
python3 -m pip install -r deploy/video/requirements.txt --target build/video-scf
cp deploy/video/index.py deploy/video/dash.py deploy/video/playback.py build/video-scf/
(cd build/video-scf && zip -qr ../video-scf.zip .)
```

5. **异步转码 SCF（`index.main_handler`）**：
   - 新建启用**异步执行**的 Python 事件函数，入口为 `index.main_handler`。
   - 通过函数层将静态编译的 Linux `ffmpeg` 与 `ffprobe`（需包含 `libsvtav1`、AAC 编码器和 DASH muxer）放入层内 `bin/` 目录（运行时挂载在 `/opt/bin`）。
   - 内存先设为 `4 GB`，超时时间按最长单档转码时长额外预留至少 `260 秒` 供回调重试使用；临时存储需覆盖单档源文件与输出分片。
   - 函数运行角色需具备读取 `source/*` 指定版本、读写 `dash/*`、写入 `covers/*` 的权限。
   - 环境变量配置 `VIDEO_COS_BUCKET`、`VIDEO_COS_REGION`、`VIDEO_JOB_URL=https://<Rosales 域名>/video/asset/job`、`VIDEO_WORKER_SECRET`。
   - **触发器注意**：视频转码由 Rosales `/video/asset/:assetId/complete` 直接通过 SCF `Invoke` 并发拉起三个分档容器，**请关闭针对 `source/video/` 的 COS 桶触发器**（`index.py` 也会主动忽略无 `tier` 的视频 COS 事件；`source/cover/` 可由 `/complete` 投递或保留封面 COS 事件触发）。
6. **同步清单签名 SCF（`playback.main_handler`）**：
   - 使用同一 ZIP 包新建**同步事件函数**，入口为 `playback.main_handler`。
   - 开启公网 HTTPS 函数 URL（免腾讯云账号鉴权，由函数验证 Rosales 签发的 HMAC 短期令牌），将函数 Origin 填入 `VIDEO_MANIFEST_ORIGIN`。
   - 运行角色仅需读取 `dash/*/manifest.mpd`。
   - 环境变量配置 `VIDEO_COS_BUCKET`、`VIDEO_COS_REGION`、`VIDEO_MEDIA_ORIGIN`、`VIDEO_PLAYBACK_SECRET`、`VIDEO_CDN_KEY`。
7. **API 网关 / EdgeOne 缓存规则**：
   - 若 Rosales API 域名接入了 EdgeOne 或其他 CDN，必须关闭动态接口的默认 `GET` 缓存（Rosales 已在 `/video/home`、`/video`、`/video/self`、`/video/pending` 等接口设置 `Cache-Control: private, no-store`）。
8. **发布与回滚**：先部署 COS / CDN / SCF 函数，再部署后端容器（启动时自动创建 `video-assets` 唯一索引），最后发布前端并用 `VIDEO_COS_UPLOAD_UIDS` 放量。回滚新上传时清空 `VIDEO_COS_UPLOAD_UIDS` 并重启后端，同时保留其余 `VIDEO_*` 配置以保障在途稿件与已发布视频正常播放。

## 接口与数据约定

- **上传凭证 `POST /video/asset/upload`**：需登录及 `/video/upload` RBAC 权限，请求体 `{ "kind": "video" | "cover" | "provider", "assetId"?: "..." }`。返回 `provider=cos` 时附带单对象 30 分钟 STS 凭证。
- **版本确认 `POST /video/asset/:assetId/complete`**：上传完成后携带 `{ "versionId": "..." }` 调用。后端通过 COS `HeadObject` 校验版本与大小后，对视频素材初始化 `tiers`（`480p` / `720p` / `1080p`）并并发异步拉起 3 个转码容器；重复调用同一版本时仅补投仍处于 `queued` / `failed` 的档位。
- **分档状态回调 `POST /video/asset/job`**：由转码 SCF 携带 `Authorization: Bearer <VIDEO_WORKER_SECRET>` 调用，支持 `claim`、`ready`、`skipped`、`failed` 四种动作。`720p`/`1080p` 在源短边不足时直接汇报 `skipped`；`480p` 基础档含 `192k AAC` 音频轨，完成后立即合成 `manifest.mpd` 并把素材整体状态推进至 `ready`，后续高清档完成时按递增 `manifestRevision` 无竞态刷新 `manifest.mpd`。
- **创作者稿件状态 `GET /video/self`**：返回当前登录创作者名下全部稿件的聚合状态 `publishStatus`（`transcoding` / `transcode_failed` / `pending_review` / `published`）、`hdPending`（是否有高清档位仍在后台压制）、分 P 进度与已就绪分辨率列表，且不暴露任何私有 UUID。
- **投稿与审核**：`POST /video/upload` 校验所有分 P 与封面归属并支持 `"default"` 映射至 `VIDEO_DEFAULT_COVER`。视频素材只能绑定到一个稿件；重复提交同一批素材时幂等返回已绑定稿件的 KVID，避免网络超时后的重试生成重复稿件。管理员过审 `POST /video/pending/approved` 在所有分 P 基础档与自定义封面就绪后累加实测 `durationMs` 并公开稿件。编辑已发布稿件时可以重命名、重排、删除与新增分 P（`POST /video/edit` 携带 `videoPart`），新增分 P 必须为 COS 素材并标记 `pendingReview`，公开接口会过滤这些待审核分 P，其余分 P 保持公开；管理员再次过审时仅需新增分 P 基础档转码完成，清除分 P 审核标记并按实测时长更新总时长，已发布稿件至少需保留一个已过审分 P。
