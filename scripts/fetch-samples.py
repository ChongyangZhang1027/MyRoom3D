#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
MyRoom3D 公开评测样本下载脚本（Phase 0 / P0-2）
-------------------------------------------------------------
仅使用 Python 3 标准库（urllib + argparse/json/os/sys），无 pip 依赖。

用法：
  python scripts/fetch-samples.py --list
  python scripts/fetch-samples.py --download --max-mb 20
  python scripts/fetch-samples.py --download --id omnirooms-panorama --max-mb 5

特性：
  --list     只打印清单与许可证，不访问网络
  --download 下载到 tests/dataset/samples/（可用 --out 指定）
  --max-mb   本次运行累计下载上限（默认 20 MB），超限跳过
  断点续传：写入 <file>.part，存在时使用 HTTP Range 续传，完成后原子重命名
  来源归因：下载结束生成 <out>/ATTRIBUTION.md
不包含任何密钥/Token；不会自动执行，需显式调用。
"""
import argparse
import os
import sys
from urllib import error, request

UA = "MyRoom3D-sample-fetcher/1.0 (educational dataset evaluation; no credentials)"
CHUNK_SIZE = 64 * 1024
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_OUT = os.path.join(REPO_ROOT, "tests", "dataset", "samples")

# 精选小型公开样本（3–5 个；不下载完整数据集，无需申请账号）
MANIFEST = [
    {
        "id": "omnirooms-panorama",
        "title": "OmniRooms AIUE_V02_001 全景图样例",
        "category": "indoor-panorama",
        "description": "OmniRooms 单张室内全景 JPG（约 0.6MB），用于 Phase 2/3 全景/室内视觉链路冒烟。",
        "useful_for": "Phase 2 室内语义/材质评估、Phase 3 全景与相机位姿管线冒烟",
        "source": "Hugging Face: Insta360-Research/OmniRooms",
        "source_url": "https://huggingface.co/datasets/Insta360-Research/OmniRooms",
        "license": "CC-BY-NC-4.0",
        "license_url": "https://creativecommons.org/licenses/by-nc/4.0/",
        "attribution": "OmniRooms, Insta360 Research (UniSHARP); 仅限非商业研究用途。",
        "notes": "合成室内场景；商用需另行获得许可。",
        "url": "https://huggingface.co/datasets/Insta360-Research/OmniRooms/resolve/main/AIUE_V02_001/Original/Panoramagram1.jpg",
        "filename": "omnirooms/panorama_AIUE_V02_001_1.jpg",
        "expected_bytes": 639688,
    },
    {
        "id": "omnirooms-depth",
        "title": "OmniRooms AIUE_V02_001 深度样例",
        "category": "indoor-depth",
        "description": "OmniRooms 单张深度 HDF5（约 2.1MB），与全景样例配套用于深度/重建校验。",
        "useful_for": "Phase 3 深度先验与点云/3DGS 管线冒烟",
        "source": "Hugging Face: Insta360-Research/OmniRooms",
        "source_url": "https://huggingface.co/datasets/Insta360-Research/OmniRooms",
        "license": "CC-BY-NC-4.0",
        "license_url": "https://creativecommons.org/licenses/by-nc/4.0/",
        "attribution": "OmniRooms, Insta360 Research (UniSHARP); 仅限非商业研究用途。",
        "notes": "HDF5 读取需要 h5py（仅在评测环境按需安装，不进入小程序依赖）。",
        "url": "https://huggingface.co/datasets/Insta360-Research/OmniRooms/resolve/main/AIUE_V02_001/Depth/Depth1000.h5",
        "filename": "omnirooms/Depth1000.h5",
        "expected_bytes": 2097541,
    },
    {
        "id": "wildrgbd-chair-index",
        "title": "WildRGB-D chair 序列索引样例",
        "category": "furniture-multiview",
        "description": "WildRGB-D 椅子类测试序列索引 JSON（约 5KB），用于挑选多视图家具重建样本。",
        "useful_for": "Phase 4 家具多视图重建/尺寸归一化评测集索引",
        "source": "Hugging Face mirror: dwzdwz321/wildrgbd（原始项目 wildrgbd）",
        "source_url": "https://huggingface.co/datasets/dwzdwz321/wildrgbd",
        "license": "MIT（仓库代码/打包；原始采集数据请遵循项目说明）",
        "license_url": "https://github.com/goyallon/wildrgbd/blob/main/LICENSE",
        "attribution": "WildRGB-D: Hongchi Xia, Yang Fu, Sifei Liu, Xiaolong Wang; MIT License (repo packaging).",
        "notes": "仅元数据索引，不包含完整 RGB-D 序列，避免大文件下载。",
        "url": "https://huggingface.co/datasets/dwzdwz321/wildrgbd/resolve/main/chair/selected_seqs_test.json",
        "filename": "wildrgbd/chair_selected_seqs_test.json",
        "expected_bytes": 4908,
    },
    {
        "id": "3dfront-furniture-index",
        "title": "3D-FRONT / 3D-FUTURE 家具 ID 索引样例",
        "category": "furniture-catalog",
        "description": "3D-Front (MIDI-3D) 测试家具 ID 列表 JSON（小文件），用于类别/家具 ID 映射与评测筛选。",
        "useful_for": "Phase 1 类别映射、Phase 4 家具目录/评测集索引",
        "source": "Hugging Face: huanngzh/3D-Front（3D-FRONT / 3D-FUTURE 衍生打包）",
        "source_url": "https://huggingface.co/datasets/huanngzh/3D-Front",
        "license": "CC-BY-NC-4.0（HF 打包）；原始 3D-FRONT/3D-FUTURE 为非商用条款",
        "license_url": "https://creativecommons.org/licenses/by-nc/4.0/",
        "attribution": "3D-FRONT / 3D-FUTURE, Alibaba; MIDI-3D packaging by huanngzh; 非商业研究用途。",
        "notes": "仅索引文件，避免拉取 172GB 级完整数据集。",
        "url": "https://huggingface.co/datasets/huanngzh/3D-Front/resolve/main/midi_test_furniture_ids.json",
        "filename": "3dfront/midi_test_furniture_ids.json",
        "expected_bytes": None,
    },
    {
        "id": "wikimedia-floorplan-svg",
        "title": "Wikimedia Commons 住宅平面图样例（Schmidt-Lademann House）",
        "category": "floorplan-vector",
        "description": "CC BY-SA 4.0 公开住宅平面图 SVG（约 464KB），含底层与首层平面，可转 PNG 作为 Phase 1 解析测试图。",
        "useful_for": "Phase 1 VLM 平面图解析、尺寸链/分区识别评测样例",
        "source": "Wikimedia Commons: File:Schmidt-Lademann house floor plan.svg",
        "source_url": "https://commons.wikimedia.org/wiki/File:Schmidt-Lademann_house_floor_plan.svg",
        "license": "CC-BY-SA-4.0",
        "license_url": "https://creativecommons.org/licenses/by-sa/4.0/",
        "attribution": "Frank-Peter Schmidt-Lademann (Schmila), Wikimedia Commons, CC BY-SA 4.0.",
        "notes": "公开平面图不含米制尺寸链，适合测分区/墙线识别，尺寸真值需人工标注。",
        "url": "https://upload.wikimedia.org/wikipedia/commons/2/26/Schmidt-Lademann_house_floor_plan.svg",
        "filename": "floorplans/schmidt_lademann_house_floor_plan.svg",
        "expected_bytes": 473955,
    },
]


def bytes_to_mb(value):
    if value is None:
        return None
    return value / (1024.0 * 1024.0)


def format_size(value):
    if value is None:
        return "?"
    return "%.2f MB" % bytes_to_mb(value)


def list_samples(items):
    print("MyRoom3D public sample manifest (%d items)" % len(items))
    print("=" * 100)
    total = 0
    all_known = True
    for item in items:
        size = item.get("expected_bytes")
        if size is None:
            all_known = False
        else:
            total += size
        print("id:          %s" % item["id"])
        print("title:       %s" % item["title"])
        print("category:    %s" % item["category"])
        print("size:        %s" % format_size(size))
        print("license:     %s" % item["license"])
        print("source:      %s" % item["source"])
        print("source_url:  %s" % item["source_url"])
        print("download:    %s" % item["url"])
        print("target:      %s" % item["filename"])
        print("description: %s" % item["description"])
        print("-" * 100)
    if all_known:
        print("Total expected size: %.2f MB (<200MB cap)" % bytes_to_mb(total))
    else:
        print("Total expected size: >= %.2f MB (some sizes unknown, still tiny index files)" % bytes_to_mb(total))
    print("License note: OmniRooms / 3D-Front are NON-COMMERCIAL research samples;")
    print("Wikimedia floorplan requires CC BY-SA attribution; WildRGB-D packaging is MIT.")


def print_attribution(items):
    for item in items:
        print("[%s] %s" % (item["id"], item["title"]))
        print("  source:      %s" % item["source"])
        print("  source_url:  %s" % item["source_url"])
        print("  license:     %s" % item["license"])
        print("  license_url: %s" % item["license_url"])
        print("  attribution: %s" % item["attribution"])


def parse_content_length(headers):
    value = headers.get("Content-Length") if headers else None
    if not value:
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def download_item(item, out_dir, timeout, budget_left, force=False):
    """返回 dict: status ('downloaded'|'resumed'|'skipped'|'capped'|'failed'), bytes_new, message."""
    final_path = os.path.join(out_dir, item["filename"].replace("/", os.sep))
    part_path = final_path + ".part"
    parent = os.path.dirname(final_path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    expected = item.get("expected_bytes")

    if os.path.exists(final_path) and not force:
        size = os.path.getsize(final_path)
        if expected is None or size == expected:
            return {
                "status": "skipped",
                "bytes_new": 0,
                "message": "已存在且完整 (%d bytes): %s" % (size, item["filename"]),
            }
        # 大小与清单不一致：当作不完整，重新下载
        print("  [warn] 现有文件大小 %d 与清单 %d 不一致，重新下载" % (size, expected))

    existing = os.path.getsize(part_path) if os.path.exists(part_path) and not force else 0
    if force and os.path.exists(part_path):
        try:
            os.remove(part_path)
        except OSError:
            pass
        existing = 0

    if expected is not None and expected > budget_left:
        return {
            "status": "capped",
            "bytes_new": 0,
            "message": "超过本次 --max-mb 预算（需 %.2f MB，剩余 %.2f MB）"
            % (bytes_to_mb(expected), bytes_to_mb(budget_left)),
        }

    headers = {"User-Agent": UA}
    if existing > 0:
        headers["Range"] = "bytes=%d-" % existing
    req = request.Request(item["url"], headers=headers)
    try:
        resp = request.urlopen(req, timeout=timeout)
    except error.HTTPError as exc:
        if exc.code == 416 and existing > 0:
            # Range 越界：服务端认为已下载完，校验大小后转正
            if expected is None or existing == expected:
                os.replace(part_path, final_path)
                return {
                    "status": "resumed",
                    "bytes_new": 0,
                    "message": "续传完成: %s" % item["filename"],
                }
        return {
            "status": "failed",
            "bytes_new": 0,
            "message": "HTTP %s: %s" % (exc.code, exc.reason),
        }
    except (error.URLError, TimeoutError, OSError) as exc:
        return {
            "status": "failed",
            "bytes_new": 0,
            "message": "网络错误: %s" % exc,
        }

    try:
        status_code = getattr(resp, "status", None) or resp.getcode()
        content_length = parse_content_length(resp.headers)
        if status_code == 206 and existing > 0:
            mode = "ab"
            total_expected = existing + content_length if content_length is not None else expected
            resumed = True
        else:
            mode = "wb"
            existing = 0
            total_expected = content_length if content_length is not None else expected
            resumed = False
        if total_expected is not None and total_expected > budget_left:
            resp.close()
            return {
                "status": "capped",
                "bytes_new": 0,
                "message": "文件大小 %.2f MB 超过本次剩余预算 %.2f MB"
                % (bytes_to_mb(total_expected), bytes_to_mb(budget_left)),
            }

        written = 0
        with open(part_path, mode) as handle:
            while True:
                chunk = resp.read(CHUNK_SIZE)
                if not chunk:
                    break
                written += len(chunk)
                if written > budget_left:
                    handle.close()
                    resp.close()
                    try:
                        os.remove(part_path)
                    except OSError:
                        pass
                    return {
                        "status": "capped",
                        "bytes_new": 0,
                        "message": "下载中超过本次 --max-mb 预算，已中止",
                    }
                handle.write(chunk)
        resp.close()
    except (error.URLError, TimeoutError, OSError) as exc:
        try:
            resp.close()
        except Exception:
            pass
        return {
            "status": "failed",
            "bytes_new": 0,
            "message": "读取失败（保留 .part 以便续传）: %s" % exc,
        }

    if not os.path.exists(part_path):
        return {"status": "failed", "bytes_new": 0, "message": "未生成临时文件"}
    os.replace(part_path, final_path)
    final_size = os.path.getsize(final_path)
    note = ""
    if expected is not None and final_size != expected:
        note = "（警告：实际 %d bytes 与清单 %d 不一致）" % (final_size, expected)
    return {
        "status": "resumed" if resumed else "downloaded",
        "bytes_new": written,
        "message": ("续传完成" if resumed else "下载完成")
        + " (%d bytes): %s%s" % (final_size, item["filename"], note),
    }


def write_attribution(out_dir, items):
    path = os.path.join(out_dir, "ATTRIBUTION.md")
    lines = [
        "# 样本来源与许可证归因",
        "",
        "> 由 `scripts/fetch-samples.py --download` 自动生成；仅用于本地评测，请勿提交下载的原始样本。",
        "",
    ]
    for item in items:
        lines.extend(
            [
                "## %s" % item["title"],
                "",
                "- id: `%s`" % item["id"],
                "- 文件: `%s`" % item["filename"],
                "- 来源: %s" % item["source"],
                "- 来源链接: %s" % item["source_url"],
                "- 原始下载链接: %s" % item["url"],
                "- 许可证: %s (%s)" % (item["license"], item["license_url"]),
                "- 归因要求: %s" % item["attribution"],
                "- 用途: %s" % item["useful_for"],
                "- 备注: %s" % item["notes"],
                "",
            ]
        )
    with open(path, "w", encoding="utf-8") as handle:
        handle.write("\n".join(lines))
    return path


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="MyRoom3D Phase 0 public sample manifest / downloader (stdlib only)"
    )
    parser.add_argument("--list", action="store_true", help="列出样本清单与许可证（不联网）")
    parser.add_argument("--download", action="store_true", help="下载所选样本（支持断点续传）")
    parser.add_argument(
        "--id",
        action="append",
        choices=[item["id"] for item in MANIFEST],
        help="只处理指定 id，可重复传入；默认全部",
    )
    parser.add_argument(
        "--max-mb",
        type=float,
        default=20.0,
        help="本次运行累计下载上限（MB），默认 20",
    )
    parser.add_argument(
        "--out",
        default=DEFAULT_OUT,
        help="输出目录，默认 tests/dataset/samples",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=15.0,
        help="单次网络请求超时秒数，默认 15",
    )
    parser.add_argument("--force", action="store_true", help="忽略已有完整文件，强制重新下载")
    parser.add_argument("--attribution", action="store_true", help="只打印来源/许可证归因")
    args = parser.parse_args(argv)

    if args.max_mb <= 0:
        parser.error("--max-mb 必须大于 0")
    if args.timeout <= 0:
        parser.error("--timeout 必须大于 0")
    if not args.list and not args.download and not args.attribution:
        parser.print_help()
        return 2

    selected = [
        item for item in MANIFEST if not args.id or item["id"] in set(args.id)
    ]
    if args.attribution:
        print_attribution(selected)
        return 0
    if args.list:
        list_samples(selected)
        return 0

    out_dir = os.path.abspath(args.out)
    os.makedirs(out_dir, exist_ok=True)
    # 安全提示：只允许写到仓库内或用户显式指定的目录，不写任何密钥
    print("下载目录: %s" % out_dir)
    print("本次上限: %.2f MB" % args.max_mb)
    budget_left = args.max_mb * 1024 * 1024
    counts = {"downloaded": 0, "resumed": 0, "skipped": 0, "capped": 0, "failed": 0}
    downloaded_items = []
    for item in selected:
        print("\n[%s] %s" % (item["id"], item["title"]))
        print("  url: %s" % item["url"])
        result = download_item(
            item,
            out_dir,
            timeout=args.timeout,
            budget_left=budget_left,
            force=args.force,
        )
        counts[result["status"]] = counts.get(result["status"], 0) + 1
        print("  [%s] %s" % (result["status"], result["message"]))
        if result["status"] in ("downloaded", "resumed"):
            budget_left -= result["bytes_new"]
            downloaded_items.append(item)
        elif result["status"] == "skipped":
            downloaded_items.append(item)
    attribution_path = write_attribution(out_dir, downloaded_items)
    print("\n归因文件: %s" % attribution_path)
    print(
        "汇总: downloaded=%d resumed=%d skipped=%d capped=%d failed=%d"
        % (
            counts["downloaded"],
            counts["resumed"],
            counts["skipped"],
            counts["capped"],
            counts["failed"],
        )
    )
    return 0 if counts["failed"] == 0 else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("\n已中断；已下载的 .part 文件保留，可重复运行继续。")
        sys.exit(130)
