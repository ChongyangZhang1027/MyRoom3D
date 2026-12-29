#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
MyRoom3D 平面图 VLM 识别 CLI（Phase 1 / P1-1）
-------------------------------------------------------------
来源与许可证说明：
  - 本脚本为 MyRoom3D 项目原创代码，仅使用 Python 3 标准库
    （urllib / json / base64 / argparse / os / sys / shutil / subprocess 等），
    不包含任何第三方代码、模型权重或 npm/pip 依赖。
  - 通过用户自备的 OpenAI 兼容多模态（VLM）HTTP 接口识别平面图；接口消息格式
    参考公开的 Chat Completions 多模态约定，不绑定任何厂商或固定端点。
  - 凭证只从环境变量 FLOORPLAN_VLM_ENDPOINT 与 FLOORPLAN_VLM_API_KEY 读取，
    不硬编码、不打印、不写入输出文件。

用法：
  python scripts/recognize-floorplan.py --image path/to/plan.png --out result.json
  python scripts/recognize-floorplan.py --image path/to/plan.png --secondary --out dual.json
  python scripts/recognize-floorplan.py --self-test

  --self-test  不联网：使用内置 9.8×13.4m golden 原始 JSON 夹具，
               通过 `node -e` 调用 utils/floorplan-parser 的
               normalizeRawFloorplan + validateGeometry 验证契约与几何闭合。
"""
import argparse
import base64
import json
import os
import re
import shutil
import socket
import subprocess
import sys
from urllib import error as urlerror
from urllib import request as urlrequest

DEFAULT_TIMEOUT = 60.0
PRIMARY_HINT = (
    "主识别：请仔细沿着图纸粗黑外墙走一遍，先看清房子的真实轮廓（可能是 L 形、凹形、缺角），"
    "再输出房间分区、室外缺角 cutouts、最大外接框 bounds 与尺寸链 JSON。"
    "外框 bounds 按图纸总尺寸填写；外接矩形内、外墙以外的空白缺角必须列在 cutouts 中，"
    "严禁给缺角编造房间或把房间拉伸去填满缺角；室内连续铺满，不留室内空隙。"
)
SECONDARY_HINT = (
    "独立复核：请当成第一次看到这张图，独立重新读取房间边界、室外缺角与尺寸链，"
    "不要参考任何既有结果，只输出 JSON。"
)
SYSTEM_PROMPT = (
    "你是平面图结构化识别助手。只输出一个 JSON 对象，不要输出解释文字、Markdown 或代码块。"
    "坐标原点在平面图左下角，x 向右、y 向上，单位米，所有数值保留 2 位小数。"
    "轮廓规则：bounds 是图纸标注的总宽/总深（最大外接矩形）；粗黑外墙围出的室内写入 rooms，"
    "外接矩形内、外墙以外的空白缺角写入 cutouts（每项 {\"x\":数字,\"y\":数字,\"width\":数字,\"depth\":数字}，无缺角则 []）。"
    "严禁把 cutouts 写成房间，严禁为覆盖 bounds 而拉伸房间或编造房间。"
    "室内房间应连续贴合、允许重叠表达不规则边界；分区数量宜少而完整，名称简短平实，不确定用途 name 填 \"\"。"
    'JSON 契约：{"confidence":0~1,"bounds":{"width":数字,"depth":数字,"height":数字},'
    '"cutouts":[{"x":数字,"y":数字,"width":数字,"depth":数字}],'
    '"rooms":[{"id":"字符串","name":"中文房间名或空字符串","x":数字,"y":数字,"width":数字,"depth":数字}],'
    '"dimensionChain":{"x":[分段米数],"y":[分段米数]}}。'
    "看不清的尺寸请降低 confidence，不要臆造。"
)

OUTLINE_SYSTEM_PROMPT = (
    "你是平面图外轮廓识别助手。只输出一个 JSON 对象，不输出解释文字、Markdown 或代码块。"
    "沿图纸最外侧的粗黑实线外墙走一圈，输出这个闭合多边形的所有转角顶点，"
    "从左下角附近开始按逆时针排列，首尾不重复；坐标原点在轮廓左下角，x 向右、y 向上，单位米，保留 2 位小数。"
    "房子轮廓通常是 L 形/凹形/带缺角的正交多边形，不是简单矩形；图纸标注的总宽/总深只是最大外接矩形 bounds。"
    "外接矩形以内、粗黑外墙以外的空白角、凹口、退台必须让多边形真实拐进去，绝不能补成完整矩形；"
    "门洞、窗洞、室内隔墙、家具、尺寸标注线都不是外轮廓顶点；顶点数宜 4~12 个。"
    "沿外墙逐段读尺寸链：外墙常有 2~3 级台阶，每一级水平/垂直外墙转角都要单独列为顶点，"
    "不要跳过中间台阶或把多级台阶合并成一条直线；顶点坐标应尽量等于尺寸链分段累加值。"
    'JSON 契约：{"confidence":0~1,"outline":[{"x":数字,"y":数字}],'
    '"bounds":{"width":数字,"depth":数字,"height":数字},"dimensionChain":{"x":[分段米数],"y":[分段米数]}}。'
    "禁止输出 rooms、cutouts 或解释。"
)
OUTLINE_HINT = (
    "第一步（只做外轮廓）：请仔细沿粗黑外墙走一圈，先忽略室内隔墙、房间名称、家具和尺寸线，"
    "只输出外墙围成的闭合多边形顶点 outline、最大外接框 bounds 与尺寸链。"
    "注意右上角、左上角等外墙缺失的凹角以及每一级台阶的起止位置，必须在多边形上逐个真实拐进去，"
    "不能补成矩形，也不能把多级台阶合并成一级。"
)
ROOMS_SYSTEM_PROMPT = (
    "你是平面图室内分区识别助手。只输出一个 JSON 对象，不输出解释文字、Markdown 或代码块。"
    "外轮廓多边形已由前一步确定，是唯一真值；不许修改它，也不许在轮廓外生成任何房间。"
    "坐标原点在轮廓左下角，x 向右、y 向上，单位米，保留 2 位小数。"
    "每个 room 是轴对齐矩形，必须完全落在已定外轮廓内；轮廓内真实室内应被房间矩形连续覆盖、不留空隙，"
    "允许相邻房间略微重叠贴合不规则边界；小门廊/玄关/过道默认并入主房间，分区宜 6~10 个；"
    "不确定用途的室内空间也必须输出矩形且 name 填 \"\"；name 只用简短平实中文，严禁营销化形容词。"
    'JSON 契约：{"confidence":0~1,"rooms":[{"id":"","name":"","x":0,"y":0,"width":0,"depth":0}]}。'
    "禁止输出 outline、bounds、cutouts 或解释。"
)


def build_rooms_hint(outline):
    pts = outline if isinstance(outline, list) else []
    parts = ["(%.2f,%.2f)" % (float(p.get("x", 0)), float(p.get("y", 0)))
             for p in pts if isinstance(p, dict)]
    return (
        "第二步（只在已定外轮廓内做房间分割）：已确定的真实外墙轮廓：%d 个顶点（逆时针闭合，单位米）：%s → 闭合。"
        "轮廓外的空白区域全是室外，绝不属于房子。请只输出该轮廓内部的 rooms，所有房间矩形必须完全位于轮廓内。"
        % (len(parts), " → ".join(parts))
    )


# 内置 golden 9.8×13.4m 原始识别结果夹具（与 utils/floorplan.js DEMO_FLOORPLAN 一致）
GOLDEN_FLOORPLAN = {
    "confidence": 0.95,
    "bounds": {"width": 9.8, "depth": 13.4, "height": 2.9},
    "rooms": [
        {"id": "activity", "name": "活动室", "x": 0, "y": 0, "width": 2.9, "depth": 5.6, "color": "#f6e7d7"},
        {"id": "living", "name": "起居室", "x": 2.9, "y": 0, "width": 3.7, "depth": 5.6, "color": "#e6f0fa"},
        {"id": "bedroom-south", "name": "卧室(下)", "x": 6.6, "y": 0, "width": 3.2, "depth": 4.5, "color": "#f1e8f7"},
        {"id": "bedroom-vestibule", "name": "卧室入口前室", "x": 6.6, "y": 4.5, "width": 2.4, "depth": 1.1, "color": "#eef2f7"},
        {"id": "stairs", "name": "楼梯", "x": 9.0, "y": 4.5, "width": 0.8, "depth": 1.1, "color": "#eceff3"},
        {"id": "shaft", "name": "井道/电梯井", "x": 0, "y": 5.6, "width": 2.3, "depth": 2.2, "color": "#edf1f5"},
        {"id": "dining", "name": "餐厅", "x": 2.3, "y": 5.6, "width": 4.13, "depth": 4.45, "color": "#f8eedb"},
        {"id": "utility", "name": "家政", "x": 6.43, "y": 5.6, "width": 1.02, "depth": 2.2, "color": "#edf2e4"},
        {"id": "bath-south", "name": "卫生间(下)", "x": 7.45, "y": 5.6, "width": 2.35, "depth": 2.2, "color": "#e3f4f1"},
        {"id": "bath-north", "name": "卫生间(上)", "x": 6.9, "y": 7.8, "width": 2.0, "depth": 2.25, "color": "#e3f4f1"},
        {"id": "kitchen", "name": "厨房", "x": 2.95, "y": 10.05, "width": 2.65, "depth": 3.35, "color": "#fbe9e7"},
        {"id": "bedroom-north", "name": "卧室(上)", "x": 5.6, "y": 10.05, "width": 3.3, "depth": 3.35, "color": "#f1e8f7"},
    ],
    "dimensionChain": {
        "x": [2.3, 0.65, 2.65, 3.3, 0.9],
        "y": [5.6, 2.2, 2.25, 3.35],
    },
}


def sanitize_text(text, endpoint="", api_key=""):
    value = str(text if text is not None else "")
    if endpoint:
        value = value.replace(str(endpoint), "<endpoint>")
    if api_key:
        value = value.replace(str(api_key), "<redacted>")
    if len(value) > 300:
        value = value[:300] + "..."
    return value


def mime_from_path(path):
    lower = str(path or "").lower()
    if lower.endswith(".png"):
        return "image/png"
    if lower.endswith(".webp"):
        return "image/webp"
    if lower.endswith(".gif"):
        return "image/gif"
    if lower.endswith(".bmp"):
        return "image/bmp"
    return "image/jpeg"


def content_to_text(content):
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for part in content:
            if isinstance(part, str):
                parts.append(part)
            elif isinstance(part, dict):
                if isinstance(part.get("text"), str):
                    parts.append(part["text"])
                elif isinstance(part.get("content"), str):
                    parts.append(part["content"])
        return "".join(parts)
    if isinstance(content, dict):
        if isinstance(content.get("text"), str):
            return content["text"]
        try:
            return json.dumps(content, ensure_ascii=False)
        except (TypeError, ValueError):
            return ""
    return str(content)


def extract_content(response):
    if isinstance(response, str):
        return response
    if not isinstance(response, dict):
        return ""
    choices = response.get("choices")
    if isinstance(choices, list) and choices:
        first = choices[0]
        if isinstance(first, dict):
            message = first.get("message")
            if isinstance(message, dict) and "content" in message:
                return content_to_text(message.get("content"))
            if "text" in first:
                return str(first.get("text"))
    message = response.get("message")
    if isinstance(message, dict) and "content" in message:
        return content_to_text(message.get("content"))
    if "content" in response:
        return content_to_text(response.get("content"))
    if "output_text" in response:
        return content_to_text(response.get("output_text"))
    if isinstance(response.get("output"), list):
        parts = []
        for item in response.get("output") or []:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict):
                if isinstance(item.get("text"), str):
                    parts.append(item["text"])
                elif isinstance(item.get("content"), list):
                    for part in item["content"]:
                        if isinstance(part, str):
                            parts.append(part)
                        elif isinstance(part, dict) and isinstance(part.get("text"), str):
                            parts.append(part["text"])
        if parts:
            return "".join(parts)
    if "result" in response:
        return content_to_text(response.get("result"))
    if "response" in response:
        return content_to_text(response.get("response"))
    return ""


def strip_code_fences(text):
    value = str(text if text is not None else "").strip().lstrip("\ufeff")
    fence = re.search(r"```(?:json|JSON)?\s*(.*?)```", value, re.S)
    if fence and fence.group(1).strip():
        value = fence.group(1).strip()
    value = re.sub(r"^```(?:json|JSON)?\s*", "", value)
    value = re.sub(r"\s*```$", "", value)
    return value.strip()


def extract_json(text):
    if isinstance(text, dict):
        return text
    value = strip_code_fences(text)
    if not value:
        raise ValueError("模型未返回识别内容")
    try:
        parsed = json.loads(value)
        if isinstance(parsed, dict):
            return parsed
    except ValueError:
        pass
    start = value.find("{")
    end = value.rfind("}")
    if start >= 0 and end > start:
        candidate = value[start : end + 1]
        try:
            parsed = json.loads(candidate)
            if isinstance(parsed, dict):
                return parsed
        except ValueError:
            pass
    raise ValueError("无法解析模型返回的 JSON")


def build_payload(data_url, hint, temperature, model, system=None, contract=None):
    user_text = (
        hint
        + "\n请按以下 JSON 结构返回："
        + (contract or (
            '{"confidence":0~1,"bounds":{"width":米,"depth":米,"height":米},'
            '"cutouts":[{"x":0,"y":0,"width":0,"depth":0}],'
            '"rooms":[{"id":"","name":"","x":0,"y":0,"width":0,"depth":0}],'
            '"dimensionChain":{"x":[],"y":[]}}。'
        ))
        + "坐标原点在左下角，x 向右、y 向上，单位米，禁止输出解释文字。"
    )
    return {
        "model": model or "default",
        "temperature": temperature,
        "messages": [
            {"role": "system", "content": system or SYSTEM_PROMPT},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": user_text},
                    {"type": "image_url", "image_url": {"url": data_url}},
                ],
            },
        ],
    }


def read_env_config():
    endpoint = (os.environ.get("FLOORPLAN_VLM_ENDPOINT") or "").strip()
    api_key = (os.environ.get("FLOORPLAN_VLM_API_KEY") or "").strip()
    if not endpoint:
        raise RuntimeError(
            "缺少环境变量 FLOORPLAN_VLM_ENDPOINT；请先配置自备的 OpenAI 兼容 VLM 服务端点"
        )
    if not api_key:
        raise RuntimeError(
            "缺少环境变量 FLOORPLAN_VLM_API_KEY；请先配置自备服务凭证"
        )
    return endpoint, api_key


def call_vlm(endpoint, api_key, payload, timeout):
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = "Bearer " + api_key
    req = urlrequest.Request(endpoint, data=body, headers=headers, method="POST")
    try:
        with urlrequest.urlopen(req, timeout=timeout) as resp:
            raw_text = resp.read().decode("utf-8", errors="replace")
    except urlerror.HTTPError as exc:
        detail = ""
        try:
            detail = exc.read().decode("utf-8", errors="replace")
            parsed = json.loads(detail)
            if isinstance(parsed, dict):
                err = parsed.get("error")
                if isinstance(err, str):
                    detail = err
                elif isinstance(err, dict) and isinstance(err.get("message"), str):
                    detail = err["message"]
                elif isinstance(parsed.get("message"), str):
                    detail = parsed["message"]
        except Exception:
            pass
        detail = sanitize_text(detail, endpoint, api_key)
        raise RuntimeError(
            "识别服务返回 HTTP %s%s" % (exc.code, ("：" + detail) if detail else "")
        )
    except (urlerror.URLError, socket.timeout, TimeoutError, OSError):
        raise RuntimeError("网络请求失败或超时（超时上限 %.0fs）" % timeout)
    try:
        response = json.loads(raw_text)
    except ValueError:
        raise RuntimeError("识别服务返回内容不是有效 JSON")
    if isinstance(response, dict) and (
        isinstance(response.get("rooms"), list)
        or "room" in response
        or isinstance(response.get("outline"), list)
    ) and "choices" not in response and "content" not in response:
        return response
    content = extract_content(response)
    try:
        return extract_json(content)
    except ValueError as exc:
        raise RuntimeError(sanitize_text(str(exc), endpoint, api_key))


def run_recognition(args):
    endpoint, api_key = read_env_config()
    image_path = args.image
    if not image_path:
        raise RuntimeError("缺少 --image PATH 参数")
    if not os.path.isfile(image_path):
        raise RuntimeError("找不到平面图图片文件：%s" % image_path)
    with open(image_path, "rb") as handle:
        image_bytes = handle.read()
    if not image_bytes:
        raise RuntimeError("平面图图片文件为空")
    image_b64 = base64.b64encode(image_bytes).decode("ascii")
    data_url = "data:%s;base64,%s" % (mime_from_path(image_path), image_b64)
    timeout = args.timeout if args.timeout and args.timeout > 0 else DEFAULT_TIMEOUT
    staged = not args.single
    if staged:
        outline_res = call_vlm(
            endpoint,
            api_key,
            build_payload(
                data_url,
                OUTLINE_HINT,
                0.1,
                args.model,
                system=OUTLINE_SYSTEM_PROMPT,
                contract='{"confidence":0~1,"outline":[{"x":0,"y":0}],'
                         '"bounds":{"width":米,"depth":米,"height":米},'
                         '"dimensionChain":{"x":[],"y":[]}}。',
            ),
            timeout,
        )
        outline = outline_res.get("outline") if isinstance(outline_res, dict) else None
        if not isinstance(outline, list) or len(outline) < 3:
            raise RuntimeError("外轮廓识别无效：未返回至少 3 个多边形顶点")
        rooms_res = call_vlm(
            endpoint,
            api_key,
            build_payload(
                data_url,
                build_rooms_hint(outline),
                0.1,
                args.model,
                system=ROOMS_SYSTEM_PROMPT,
                contract='{"confidence":0~1,"rooms":[{"id":"","name":"","x":0,"y":0,"width":0,"depth":0}]}。',
            ),
            timeout,
        )
        rooms = rooms_res.get("rooms") if isinstance(rooms_res, dict) else None
        if not isinstance(rooms, list) or not rooms:
            raise RuntimeError("内部分割失败：未返回房间分区")
        primary = {
            "confidence": min(
                float(outline_res.get("confidence", 0.8)),
                float(rooms_res.get("confidence", 0.8)),
            ),
            "outline": outline,
            "bounds": outline_res.get("bounds", {}),
            "rooms": rooms,
        }
        if outline_res.get("dimensionChain"):
            primary["dimensionChain"] = outline_res["dimensionChain"]
        result = {"ok": True, "staged": True, "stage1": outline_res,
                  "stage2": rooms_res, "primary": primary}
    else:
        primary = call_vlm(
            endpoint,
            api_key,
            build_payload(data_url, PRIMARY_HINT, 0.1, args.model),
            timeout,
        )
        result = {"ok": True, "staged": False, "primary": primary}
    if args.secondary:
        secondary = call_vlm(
            endpoint,
            api_key,
            build_payload(data_url, SECONDARY_HINT, 0.7, args.model),
            timeout,
        )
        result["secondary"] = secondary
    if args.out:
        out_path = os.path.abspath(args.out)
        parent = os.path.dirname(out_path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(out_path, "w", encoding="utf-8") as handle:
            json.dump(result, handle, ensure_ascii=False, indent=2)
        print("已写入识别结果：%s" % out_path)
    else:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


def run_self_test():
    repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    parser_path = os.path.join(repo_root, "utils", "floorplan-parser.js").replace(
        "\\", "/"
    )
    node = shutil.which("node") or "node"
    js_code = (
        "const parser = require(" + json.dumps(parser_path) + ");\n"
        "const raw = " + json.dumps(GOLDEN_FLOORPLAN, ensure_ascii=False) + ";\n"
        "const spec = parser.normalizeRawFloorplan(raw);\n"
        "const geo = parser.validateGeometry(spec);\n"
        "const out = {\n"
        "  version: spec.version,\n"
        "  units: spec.units,\n"
        "  bounds: spec.bounds,\n"
        "  roomCount: spec.rooms.length,\n"
        "  wallCount: spec.walls.length,\n"
        "  valid: geo.valid,\n"
        "  errors: geo.errors,\n"
        "  warnings: geo.warnings,\n"
        "  chainError: geo.metrics.chainError,\n"
        "  overlapCount: geo.metrics.overlapCount,\n"
        "  areaError: geo.metrics.areaError\n"
        "};\n"
        "if (!geo.valid || geo.errors.length > 0 || spec.rooms.length !== 12 || "
        "spec.walls.length !== 43 || Math.abs(geo.metrics.chainError) > 1e-6 || "
        "geo.metrics.overlapCount !== 0 || spec.bounds.width !== 9.8 || "
        "spec.bounds.depth !== 13.4) {\n"
        "  console.error(JSON.stringify(out));\n"
        "  process.exit(1);\n"
        "}\n"
        "console.log(JSON.stringify(out));\n"
    )
    try:
        proc = subprocess.run(
            [node, "-e", js_code],
            cwd=repo_root,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
        )
    except FileNotFoundError:
        print("自检失败：未找到 Node.js，可执行 `node --test tests/*.test.js` 的环境必须可运行。")
        return 1
    except subprocess.TimeoutExpired:
        print("自检失败：Node 校验超时（30s）。")
        return 1
    stdout = (proc.stdout or "").strip()
    stderr = (proc.stderr or "").strip()
    if proc.returncode != 0:
        print("自检失败：geometric golden 校验未通过。")
        if stderr:
            print(stderr.splitlines()[-1])
        elif stdout:
            print(stdout.splitlines()[-1])
        return 1
    try:
        out = json.loads(stdout.splitlines()[-1])
    except (ValueError, IndexError):
        print("自检失败：Node 校验输出无法解析。")
        print(stdout[:300])
        return 1
    bounds = out.get("bounds") or {}
    print(
        "自检通过：golden %.2f×%.2fm，%d 个房间，%d 段墙，尺寸链闭合误差 %.2fm，"
        "重叠 %d 处，validateGeometry valid=%s"
        % (
            float(bounds.get("width", 0)),
            float(bounds.get("depth", 0)),
            int(out.get("roomCount", 0)),
            int(out.get("wallCount", 0)),
            float(out.get("chainError", 0)),
            int(out.get("overlapCount", 0)),
            "true" if out.get("valid") else "false",
        )
    )
    return 0


def build_parser():
    parser = argparse.ArgumentParser(
        description="MyRoom3D Phase 1 平面图 VLM 识别 CLI（Python 3 标准库，无第三方依赖）"
    )
    parser.add_argument("--image", help="平面图图片路径（PNG/JPG/WebP 等）")
    parser.add_argument("--out", help="识别结果输出 JSON 路径（缺省打印到 stdout）")
    parser.add_argument(
        "--single",
        action="store_true",
        help="退回旧单阶段识别（默认两阶段：先定外轮廓多边形，再在轮廓内分割房间）",
    )
    parser.add_argument(
        "--secondary",
        action="store_true",
        help="双模型复核：同一端点用不同 temperature/hint 再识别一次",
    )
    parser.add_argument(
        "--self-test",
        action="store_true",
        help="不联网自检：用内置 9.8×13.4m golden 夹具调用 Node 校验解析与几何",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=DEFAULT_TIMEOUT,
        help="单次 HTTP 请求超时秒数，默认 60",
    )
    parser.add_argument(
        "--model",
        default="default",
        help="请求体中的模型名称（由自备服务定义，默认 default）",
    )
    return parser


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.self_test:
        return run_self_test()
    if not args.image:
        parser.error("需要 --image PATH（或使用 --self-test 进行离线自检）")
    if args.timeout is not None and args.timeout <= 0:
        parser.error("--timeout 必须大于 0")
    try:
        return run_recognition(args)
    except KeyboardInterrupt:
        print("已中断。", file=sys.stderr)
        return 130
    except RuntimeError as exc:
        print("错误：%s" % exc, file=sys.stderr)
        return 1
    except Exception as exc:  # pragma: no cover - 兜底不泄露凭证
        endpoint = os.environ.get("FLOORPLAN_VLM_ENDPOINT", "")
        api_key = os.environ.get("FLOORPLAN_VLM_API_KEY", "")
        print("错误：%s" % sanitize_text(exc, endpoint, api_key), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
