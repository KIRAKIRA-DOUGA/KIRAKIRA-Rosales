"""为一个已获准播放的分 P 签发普通 CDN 的 DASH 分片地址。"""
import hashlib
import hmac
import os
import re
import time
from urllib.parse import urlsplit

from dash import signed_manifest


def read_manifest(scope):
    from qcloud_cos import CosConfig, CosS3Client

    config = CosConfig(
        Region=os.environ["VIDEO_COS_REGION"],
        SecretId=os.environ["TENCENTCLOUD_SECRETID"],
        SecretKey=os.environ["TENCENTCLOUD_SECRETKEY"],
        Token=os.environ["TENCENTCLOUD_SESSIONTOKEN"],
    )
    response = CosS3Client(config).get_object(Bucket=os.environ["VIDEO_COS_BUCKET"], Key=f"dash/{scope}/manifest.mpd")
    with response["Body"].get_raw_stream() as stream:
        return stream.read()


def main_handler(event, context):
    headers = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        "Access-Control-Allow-Headers": "Range",
        "Cache-Control": "private, no-store",
        "Content-Type": "application/dash+xml; charset=utf-8",
    }

    def response(status, body=""):
        return {"statusCode": status, "headers": headers, "body": body}

    method = event.get("httpMethod")
    if method == "OPTIONS":
        return response(204)
    if method not in ("GET", "HEAD"):
        return response(405)
    match = re.fullmatch(r"/p/([0-9]{10})\.([0-9a-f]{64})/([0-9a-f]{32}/[0-9a-f]{32})/manifest\.mpd", event.get("path", ""))
    if not match:
        return response(403)
    expires, signature, scope = match.groups()
    secret = os.environ["VIDEO_PLAYBACK_SECRET"].encode()
    if len(secret) < 32:
        raise ValueError("清单密钥长度不足")
    expected = hmac.digest(secret, f"{expires}/{scope}".encode(), "sha256").hex()
    if int(expires) <= time.time() or not hmac.compare_digest(expected, signature):
        return response(403)

    cdn = urlsplit(os.environ["VIDEO_MEDIA_ORIGIN"])
    origin = "https://" + cdn.netloc
    key = os.environ["VIDEO_CDN_KEY"]
    if (cdn.scheme != "https" or not cdn.hostname or cdn.username is not None or cdn.password is not None
            or cdn.path not in ("", "/") or cdn.query or cdn.fragment or not re.fullmatch("[A-Za-z0-9]{6,40}", key)):
        raise ValueError("普通 CDN 域名或 Type D 密钥配置错误")
    # Type D 使用签发时刻，控制台加 3600 秒。重新请求同一清单无法延长分片授权。
    issued = int(expires) - 3600

    def sign(name):
        path = f"/dash/{scope}/{name}"
        digest = hashlib.md5(f"{key}{path}{issued}".encode()).hexdigest()
        return f"{origin}{path}?sign={digest}&t={issued}"

    if method == "HEAD":
        return response(200)
    return response(200, signed_manifest(read_manifest(scope), sign))
