"""生成并校验可按分辨率分档独立压制与合并的静态 DASH 目录。"""
import argparse
import json
import math
import re
import subprocess
import xml.etree.ElementTree as ET
from copy import deepcopy
from fractions import Fraction
from pathlib import Path

# 用户上传的是单个媒体对象；禁用播放列表、外部协议和外部轨道引用。
INPUT = ["-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,webm,avi,flv,mpegts,mpeg,ogg"]

SEG_DURATION = 6
# (短边, CRF, <=32fps 最大码率 kbps, 高帧率最大码率 kbps, preset, 最大帧率, 最大 QP)。
TIER_CONFIG = {
    "1080p": (1080, 30, 4000, 6000, 6, 60, 48),
    "720p": (720, 32, 2000, 3000, 6, 60, 48),
    "480p": (480, 34, 1000, 1000, 6, 30, 50),
}
FALLBACK_CRF = 34
FALLBACK_MAXRATE = (800, 800)
HIGH_FPS_THRESHOLD = 32
AUDIO_LOSSLESS_CODECS = {"flac", "alac", "wavpack", "truehd", "mlp", "ape", "tta"}
# 声道数 -> (最低码率 kbps, 最高码率 kbps)。
AUDIO_BITRATE_RANGE = {
    1: (32, 80),
    2: (48, 160),
}

# SCF Layer 挂载在 /opt。优先使用 Layer 中的 Linux 二进制。
FFPROBE = "/opt/bin/ffprobe" if Path("/opt/bin/ffprobe").exists() else "ffprobe"
FFMPEG = "/opt/bin/ffmpeg" if Path("/opt/bin/ffmpeg").exists() else "ffmpeg"

NS = "{urn:mpeg:dash:schema:mpd:2011}"
ET.register_namespace("", NS[1:-1])


def inspect_source(source):
    data = subprocess.check_output([
        FFPROBE, "-v", "error", *INPUT, "-show_streams", "-show_format", "-of", "json", str(source),
    ])
    info = json.loads(data)
    video = next(s for s in info["streams"] if s["codec_type"] == "video" and not s["disposition"]["attached_pic"])
    audio = next((s for s in info["streams"] if s["codec_type"] == "audio"), None)
    return video, audio, float(info["format"]["duration"])


def is_supported_audio_codec(codec: str) -> bool:
    """判断 MPD 中的音频编码是否为当前支持的格式（保留 mp4a 以兼容历史清单）。"""
    return codec.startswith("mp4a") or codec.lower() == "opus"


def parse_audio_bitrate_bps(audio: dict) -> int | None:
    """从流字段或容器标签中提取正整数音频源码率（bps）。"""
    bit_rate = audio.get("bit_rate")
    if bit_rate is not None:
        try:
            parsed = int(float(bit_rate))
            if parsed > 0:
                return parsed
        except (TypeError, ValueError):
            pass

    tags = audio.get("tags")
    if isinstance(tags, dict):
        for key, value in tags.items():
            lower_key = str(key).lower()
            if lower_key == "bps" or lower_key.startswith("bps-"):
                try:
                    parsed = int(float(value))
                    if parsed > 0:
                        return parsed
                except (TypeError, ValueError):
                    continue
    return None


def select_audio_encoding(audio: dict) -> tuple[int, int]:
    """根据源音频声道数、编码与码率动态选择 Opus 声道数和目标码率（kbps）。"""
    try:
        raw_channels = int(audio.get("channels") or 0)
    except (TypeError, ValueError):
        raw_channels = 0
    channels = 1 if raw_channels == 1 else 2
    min_kbps, max_kbps = AUDIO_BITRATE_RANGE[channels]
    codec_name = str(audio.get("codec_name") or "").lower()
    if codec_name in AUDIO_LOSSLESS_CODECS or codec_name.startswith("pcm_"):
        return channels, max_kbps

    source_bps = parse_audio_bitrate_bps(audio)
    if source_bps is None:
        return channels, max_kbps

    source_kbps = round(source_bps / 1000)
    target_kbps = min(max_kbps, max(min_kbps, source_kbps))
    return channels, target_kbps


def normalize_tier_manifest(xml_bytes: bytes, tier: str) -> bytes:
    """将单档 MPD 中的 $RepresentationID$ 展开并重写唯一的 Representation ID，便于多档合并。"""
    root = ET.fromstring(xml_bytes)
    for group in root.iter(NS + "AdaptationSet"):
        content_type = group.get("contentType", "")
        group_frame_rate = group.get("frameRate")
        group_template = group.find(NS + "SegmentTemplate")
        for rep in group.findall(NS + "Representation"):
            orig_id = rep.attrib["id"]
            codec = rep.get("codecs", group.get("codecs", ""))
            template = rep.find(NS + "SegmentTemplate")
            if template is None and group_template is not None:
                template = deepcopy(group_template)
                rep.append(template)
            if template is not None:
                for attr in ("initialization", "media"):
                    if attr in template.attrib:
                        template.attrib[attr] = template.attrib[attr].replace("$RepresentationID$", orig_id)
            if content_type == "video" or codec.startswith("av01"):
                rep.attrib["id"] = tier
                # 各清晰度帧率上限不同（如 480p 锁 30fps，高档可达 60fps），将 frameRate 下沉到 Representation 避免合并后被基础档覆盖。
                if group_frame_rate and "frameRate" not in rep.attrib:
                    rep.attrib["frameRate"] = group_frame_rate
            elif content_type == "audio" or is_supported_audio_codec(codec):
                rep.attrib["id"] = "audio"
        if content_type == "video" and group_frame_rate is not None:
            del group.attrib["frameRate"]
        if group_template is not None:
            group.remove(group_template)
    return ET.tostring(root, encoding="utf-8", xml_declaration=True)


def encode_tier(source: Path, output: Path, tier: str):
    """压制单个指定分辨率档位；若源短边不足 720p/1080p 则跳过并返回 skipped。"""
    if tier not in TIER_CONFIG:
        raise ValueError(f"不支持的分辨率档位: {tier}")

    video, audio, duration = inspect_source(source)
    short = min(video["width"], video["height"])
    target_short, base_crf, lo_rate, hi_rate, preset, max_fps, max_qp = TIER_CONFIG[tier]
    source_fps = Fraction(video["avg_frame_rate"]) if video["avg_frame_rate"] != "0/0" else Fraction(30)
    if source_fps <= 0 or duration <= 0:
        raise ValueError("无效的视频帧率或时长")
    fps = min(source_fps, max_fps)

    if tier in ("720p", "1080p") and short < target_short:
        return "skipped", None, set()

    high_fps = fps > HIGH_FPS_THRESHOLD
    if tier == "480p" and short < 480:
        height = max(2, short // 2 * 2)
        crf = FALLBACK_CRF
        maxrate = FALLBACK_MAXRATE[1 if high_fps else 0]
    else:
        height = target_short
        crf = base_crf
        maxrate = hi_rate if high_fps else lo_rate

    scale = (
        r"setsar=sar=if(gt(sar\,0)\,sar\,1):max=65535,"
        f"scale='if(gte(iw,ih),-2,{height})':'if(gte(iw,ih),{height},-2)',"
        f"fps={fps},format=yuv420p10le"
    )
    args = [
        FFMPEG, "-nostdin", "-v", "error", *INPUT, "-i", str(source.resolve()),
        "-map", f"0:{video['index']}", "-filter:v:0", scale,
        "-crf:v:0", str(crf), "-maxrate:v:0", f"{maxrate}k",
        "-force_key_frames:v:0", f"expr:gte(t,n_forced*{SEG_DURATION})",
        "-c:v", "libsvtav1", "-preset", str(preset),
        "-svtav1-params", f"rc=0:mbr-overshoot-pct=50:tune=0:enable-qm=1:qm-min=8:max-qp={max_qp}",
        "-g", str(max(1, round(float(fps) * SEG_DURATION))),
    ]

    sets = "id=0,streams=v"
    if tier == "480p" and audio:
        audio_channels, audio_kbps = select_audio_encoding(audio)
        args += [
            "-map", f"0:{audio['index']}",
            "-c:a", "libopus", "-b:a", f"{audio_kbps}k", "-vbr", "on",
            "-ac", str(audio_channels), "-ar", "48000",
        ]
        sets += " id=1,streams=a"
    else:
        args += ["-an"]

    manifest_name = f"manifest-{tier}.mpd"
    args += [
        "-f", "dash", "-adaptation_sets", sets, "-seg_duration", str(SEG_DURATION),
        "-use_template", "1", "-use_timeline", "1", "-dash_segment_type", "mp4",
        "-init_seg_name", f"init-{tier}-$RepresentationID$.m4s",
        "-media_seg_name", f"chunk-{tier}-$RepresentationID$-$Number$.m4s",
        manifest_name,
    ]

    output.mkdir(parents=True, exist_ok=True)
    subprocess.run(args, cwd=output, check=True)

    manifest_path = output / manifest_name
    normalized = normalize_tier_manifest(manifest_path.read_bytes(), tier)
    manifest_path.write_bytes(normalized)

    objects = manifest_objects(normalized)
    for name in objects:
        if (output / name).stat().st_size <= 0:
            raise ValueError(f"空分片 {name}")
    return "ready", duration, objects


def representation_segments(root):
    # 就绪前逐个检查清单实际引用的文件；拒绝外部地址或脱离签名目录的路径。
    ns = NS
    if root.tag != ns + "MPD" or root.get("type", "static") != "static" or root.findall(".//" + ns + "BaseURL"):
        raise ValueError("需要相对路径的静态 DASH 清单")
    video_count = 0
    for group in root.iter(ns + "AdaptationSet"):
        for rep in group.findall(ns + "Representation"):
            codec = rep.get("codecs", group.get("codecs", ""))
            if codec.startswith("av01"):
                video_count += 1
            elif not is_supported_audio_codec(codec):
                raise ValueError(f"不支持的编码 {codec}")
            template = rep.find(ns + "SegmentTemplate")
            if template is None:
                template = group.find(ns + "SegmentTemplate")
            if template is None or not template.get("media", "").endswith(".m4s"):
                raise ValueError("缺少 DASH M4S 分片模板")

            def filename(pattern, number, time_val):
                value = pattern.replace("$RepresentationID$", rep.attrib["id"]).replace("$Time$", str(time_val))
                value = value.replace("$Bandwidth$", rep.attrib["bandwidth"])
                value = re.sub(r"\$Number(?:%0(\d{1,2})d)?\$", lambda m: str(number).zfill(int(m[1] or 0)), value)
                if not re.fullmatch(r"[\w-]+\.(?:m4s|mp4)", value, re.ASCII):
                    raise ValueError("分片路径无效")
                return value

            number = int(template.get("startNumber", "1"))
            initialization = filename(template.attrib["initialization"], number, 0)
            segments = []
            timeline = template.find(ns + "SegmentTimeline")
            if timeline is None:
                match = re.fullmatch(r"PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?", root.get("mediaPresentationDuration", ""))
                if not match:
                    raise ValueError("缺少 DASH 时长")
                seconds = int(match[1] or 0) * 3600 + int(match[2] or 0) * 60 + float(match[3] or 0)
                step = int(template.attrib["duration"])
                runs = [(0, step, math.ceil(seconds * int(template.get("timescale", "1")) / step))]
            else:
                runs = [
                    (int(s.attrib["t"]) if "t" in s.attrib else None, int(s.attrib["d"]), int(s.get("r", "0")) + 1)
                    for s in timeline.findall(ns + "S")
                ]
            time_pos = 0
            if not runs:
                raise ValueError("缺少媒体分片")
            for start, step, count in runs:
                if count < 1 or step < 1:
                    raise ValueError("无法验证切片时间轴")
                if start is not None:
                    time_pos = start
                for _ in range(count):
                    segments.append(filename(template.attrib["media"], number, time_pos))
                    number += 1
                    time_pos += step
            yield group, rep, template, initialization, segments
    if not video_count:
        raise ValueError("清单中没有 AV1 视频轨")


def manifest_objects(data):
    objects = set()
    for _, _, _, initialization, segments in representation_segments(ET.fromstring(data)):
        objects.add(initialization)
        objects.update(segments)
    return objects


def signed_manifest(data, sign):
    root = ET.fromstring(data)
    # 组级模板由多个码率共用，待所有 Representation 展开后再移除。
    inherited = set()
    for group, rep, template, initialization, segments in representation_segments(root):
        attributes = {
            key: value for key, value in template.attrib.items()
            if key in ("timescale", "duration", "startNumber", "presentationTimeOffset")
        }
        listing = ET.SubElement(rep, NS + "SegmentList", attributes)
        ET.SubElement(listing, NS + "Initialization", sourceURL=sign(initialization))
        timeline = template.find(NS + "SegmentTimeline")
        if timeline is not None:
            listing.append(deepcopy(timeline))
        for name in segments:
            ET.SubElement(listing, NS + "SegmentURL", media=sign(name))
        if template in rep:
            rep.remove(template)
        else:
            inherited.add((group, template))
    for group, template in inherited:
        group.remove(template)
    return ET.tostring(root, encoding="unicode")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--tier", default="480p", choices=tuple(TIER_CONFIG.keys()))
    options = parser.parse_args()
    tier_status, duration, files = encode_tier(options.source, options.output, options.tier)
    print(json.dumps({"status": tier_status, "tier": options.tier, "sourceSeconds": duration, "objects": len(files)}))
