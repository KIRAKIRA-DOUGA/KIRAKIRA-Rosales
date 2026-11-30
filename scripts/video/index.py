"""腾讯云 COS 封面与多分辨率并行 DASH 视频压制异步事件入口。"""
import json
import os
import re
import tempfile
import time
import uuid
from http.client import HTTPException
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from dash import TIER_CONFIG, encode_tier

# 回调跨境链路偶发 TLS 握手或读取超时；单次回调最坏约 20×5+2+4+8+16=130 秒。
REPORT_ATTEMPTS = 5
REPORT_TIMEOUT_SECONDS = 20
REPORT_BACKOFF_SECONDS = 2


def report(job, action):
    endpoint = os.environ["VIDEO_JOB_URL"]
    if not endpoint.startswith("https://"):
        raise ValueError("回调必须使用 HTTPS")
    data = json.dumps({**job, "action": action}).encode()
    headers = {"Authorization": "Bearer " + os.environ["VIDEO_WORKER_SECRET"], "Content-Type": "application/json"}
    for attempt in range(1, REPORT_ATTEMPTS + 1):
        try:
            with urlopen(Request(endpoint, data=data, headers=headers), timeout=REPORT_TIMEOUT_SECONDS) as result:
                return result.status
        except HTTPError as error:
            # 4xx 表示凭证或载荷有误，重试不会改变结果；5xx 多为后端重启或网关暂时不可用，后端未写入状态。
            if error.code < 500 or attempt == REPORT_ATTEMPTS:
                raise
            reason = f"HTTP {error.code}"
        except URLError as error:
            # urllib 仅把建连、TLS 握手和发送请求阶段的错误包装为 URLError，此时后端尚未收到完整请求。
            if attempt == REPORT_ATTEMPTS:
                raise
            reason = f"URLError: {error.reason}"
        except (HTTPException, OSError) as error:
            # 等待响应时超时或断开：后端可能已经处理。领取若已生效，重试只会得到 204 而跳过转码，
            # 因此领取不重试，交给上层重投。ready/skipped/failed 具备幂等/版本校验，可安全重试。
            if action == "claim" or attempt == REPORT_ATTEMPTS:
                raise
            reason = type(error).__name__
        print(json.dumps({
            "stage": "report_retry", "action": action, "assetId": job.get("assetId"),
            "tier": job.get("tier"), "attempt": attempt, "reason": reason,
        }, ensure_ascii=False))
        time.sleep(REPORT_BACKOFF_SECONDS * 2 ** (attempt - 1))


def process_job(job, cos, bucket):
    if not isinstance(job, dict) or job.get("kind") not in ("video", "cover"):
        raise ValueError("无效的素材任务")
    if not all(isinstance(job.get(field), str) and re.fullmatch(r"[0-9a-f]{32}", job[field]) for field in ("assetId", "attempt")):
        raise ValueError("无效的素材任务标识")
    if not isinstance(job.get("sourceVersion"), str) or not job["sourceVersion"] or job["sourceVersion"] == "null":
        raise ValueError("无效的素材版本")
    kind = job["kind"]
    tier = job.get("tier")
    if kind == "video" and tier not in TIER_CONFIG:
        raise ValueError("视频任务缺少有效的分辨率档位")

    asset_id = job["assetId"]
    key = f"source/{kind}/{asset_id}"
    print(json.dumps({
        "stage": "received", "assetId": asset_id, "attempt": job["attempt"],
        "kind": kind, "tier": tier,
    }, ensure_ascii=False))
    claim_status = report(job, "claim")
    print(json.dumps({
        "stage": "claim", "assetId": asset_id, "attempt": job["attempt"],
        "tier": tier, "status": claim_status,
    }, ensure_ascii=False))
    if claim_status == 204:
        return

    started = time.monotonic()
    terminal_action = "ready"
    try:
        with tempfile.TemporaryDirectory(dir=os.environ.get("VIDEO_WORK_DIR", "/tmp")) as work:
            source = Path(work) / "input"
            print(json.dumps({
                "stage": "download", "assetId": asset_id, "tier": tier, "versionId": job["sourceVersion"],
            }, ensure_ascii=False))
            cos.get_object(Bucket=bucket, Key=key, VersionId=job["sourceVersion"])["Body"].get_stream_to_file(str(source))
            if job.get("sourceSize") is not None and source.stat().st_size != int(job["sourceSize"]):
                raise ValueError("下载的 COS 版本大小与确认值不一致")

            if kind == "cover":
                from PIL import Image, ImageOps
                with Image.open(source, formats=["JPEG", "PNG", "WEBP"]) as image:
                    image.thumbnail((1920, 1920))
                    cover = Path(work) / "cover.jpg"
                    ImageOps.exif_transpose(image).convert("RGB").save(cover, quality=88)
                cos.upload_file(Bucket=bucket, Key=f"covers/{asset_id}.jpg", LocalFilePath=str(cover), ContentType="image/jpeg")
            else:
                output = Path(work) / "dash"
                tier_status, duration, names = encode_tier(source, output, tier)
                if tier_status == "skipped":
                    terminal_action = "skipped"
                    print(json.dumps({
                        "stage": "skipped", "assetId": asset_id, "attempt": job["attempt"], "tier": tier,
                    }, ensure_ascii=False))
                else:
                    job["durationMs"] = max(1, round(duration * 1000))
                    output_prefix = f"dash/{asset_id}/{job['attempt']}/"
                    manifest_name = f"manifest-{tier}.mpd"
                    # 先上传该档位全部 M4S 分片，最后写入分档子清单 manifest-<tier>.mpd。
                    for name in sorted(names) + [manifest_name]:
                        mime = "application/dash+xml" if name.endswith(".mpd") else "video/iso.segment"
                        cos.upload_file(Bucket=bucket, Key=output_prefix + name, LocalFilePath=str(output / name), ContentType=mime)
                    output_bytes = sum(f.stat().st_size for f in output.iterdir())
                    print(json.dumps({
                        "assetId": asset_id, "attempt": job["attempt"], "tier": tier,
                        "sourceSeconds": duration, "elapsedSeconds": time.monotonic() - started,
                        "outputBytes": output_bytes, "workBytes": source.stat().st_size + output_bytes,
                    }))
    except Exception:
        print(json.dumps({
            "stage": "failed", "assetId": asset_id, "attempt": job["attempt"], "tier": tier,
        }, ensure_ascii=False))
        report(job, "failed")
        raise

    final_status = report(job, terminal_action)
    print(json.dumps({
        "stage": terminal_action, "assetId": asset_id, "attempt": job["attempt"],
        "tier": tier, "status": final_status,
    }, ensure_ascii=False))


def process_record(record, cos, bucket):
    if record["event"]["eventName"] not in ("cos:ObjectCreated:Put", "cos:ObjectCreated:CompleteMultipartUpload"):
        return
    item = record["cos"]
    info = item["cosBucket"]
    if f"{info['name']}-{info['appid']}" != bucket:
        return
    obj = item["cosObject"]
    prefix = f"/{info['appid']}/{info['name']}/"
    if not obj["key"].startswith(prefix):
        return
    key = obj["key"][len(prefix):]
    match = re.fullmatch(r"source/(video|cover)/([0-9a-f]{32})", key)
    if not match:
        return
    kind, asset_id = match.groups()
    if kind == "video":
        # 视频转码统一由 Rosales /complete 按分辨率分档并发投递，忽略无 tier 的 COS 桶事件。
        print(json.dumps({"stage": "ignored_cos_video_event", "assetId": asset_id}, ensure_ascii=False))
        return
    version = obj.get("vid")
    if not version or version == "null":
        return
    process_job({
        "assetId": asset_id, "attempt": uuid.uuid4().hex, "sourceVersion": version,
        "sourceSize": obj.get("size"), "kind": kind,
    }, cos, bucket)


def main_handler(event, context):
    from qcloud_cos import CosConfig, CosS3Client

    config = CosConfig(
        Region=os.environ["VIDEO_COS_REGION"],
        SecretId=os.environ["TENCENTCLOUD_SECRETID"],
        SecretKey=os.environ["TENCENTCLOUD_SECRETKEY"],
        Token=os.environ["TENCENTCLOUD_SESSIONTOKEN"],
    )
    cos = CosS3Client(config)
    bucket = os.environ["VIDEO_COS_BUCKET"]
    print(json.dumps({
        "stage": "event",
        "eventType": event.get("EventType") if isinstance(event, dict) else None,
        "hasJob": isinstance(event, dict) and isinstance(event.get("job"), dict),
        "recordCount": len(event.get("Records", [])) if isinstance(event, dict) and isinstance(event.get("Records", []), list) else None,
    }, ensure_ascii=False))
    if isinstance(event, dict) and event.get("EventType") == "RosalesAssetJob":
        return process_job(event.get("job"), cos, bucket)
    failures = []
    for record in event.get("Records", []):
        try:
            process_record(record, cos, bucket)
        except Exception as error:
            failures.append(error)
            print(json.dumps({"eventId": record.get("event", {}).get("reqid"), "error": type(error).__name__}))
    if failures:
        raise RuntimeError(f"{len(failures)} 个素材事件处理失败") from failures[0]
