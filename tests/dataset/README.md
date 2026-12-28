# 公开评测样本清单（Phase 0 / P0-2）

本目录记录 MyRoom3D 用于回归评测的**少量公开小样本**清单与许可证。样本本身不随仓库提交，需显式运行 `scripts/fetch-samples.py --download` 下载到 `tests/dataset/samples/`；下载后的原始样本请勿提交到仓库。

原则：
- 仅使用 Python 3 标准库（`urllib`），无 pip 依赖、无账号/密钥要求。
- 当前清单 5 个样本，全部预期总量 **< 5 MB**（远低于 ROADMAP 的 200MB 上限），不下载完整数据集。
- 仅用于本地评测/研究，不进入小程序运行时依赖。
- 非商用数据集（OmniRooms、3D-FRONT/3D-FUTURE）不得用于商业上线；商用前须重新审查许可证。
- 下载脚本支持 `--list`（不联网）、`--download`、`--max-mb` 上限、`.part` 断点续传（HTTP Range）、重复运行跳过已完整文件，并在输出目录生成 `ATTRIBUTION.md`。

## 样本列表

| id | 来源 | 许可证 | 大小 | 用途 / 为什么有用 |
|---|---|---|---|---|
| `omnirooms-panorama` | [Hugging Face: Insta360-Research/OmniRooms](https://huggingface.co/datasets/Insta360-Research/OmniRooms) — `AIUE_V02_001/Original/Panoramagram1.jpg` | CC BY-NC 4.0（仅非商业研究） | ~0.64 MB | 合成室内全景 JPG；用于 Phase 2 室内语义/材质训练与 Phase 3 全景重建管线冒烟。单张即可验证，无需拉取 541GB 全量数据。 |
| `omnirooms-depth` | [Hugging Face: Insta360-Research/OmniRooms](https://huggingface.co/datasets/Insta360-Research/OmniRooms) — `AIUE_V02_001/Depth/Depth1000.h5` | CC BY-NC 4.0（仅非商业研究） | ~2.10 MB | 与上一张全景配套的深度 HDF5；用于 Phase 3 深度先验、点云/3DGS 对齐与 Sim(3) 误差评测。 |
| `wildrgbd-chair-index` | [Hugging Face: dwzdwz321/wildrgbd](https://huggingface.co/datasets/dwzdwz321/wildrgbd)（原始项目 [wildrgbd](https://github.com/goyallon/wildrgbd)，`chair/selected_seqs_test.json`） | MIT（仓库代码/打包；原始采集数据遵循项目说明） | ~5 KB | 真实多视图家具（椅子）序列索引；用于 Phase 4 多视图家具重建与尺寸归一化评测挑选样本，避免直接下载 15.4GB 镜像。 |
| `3dfront-furniture-index` | [Hugging Face: huanngzh/3D-Front](https://huggingface.co/datasets/huanngzh/3D-Front) — `midi_test_furniture_ids.json`（3D-FRONT / 3D-FUTURE 衍生打包） | CC BY-NC 4.0（打包）；原始 3D-FRONT/3D-FUTURE 非商用条款 | 小 JSON（几 KB 级） | 家具 ID/类别映射索引；用于 Phase 1 类别映射、Phase 4 家具目录与评测集筛选；只取索引不拉取完整 172GB 数据集。 |
| `wikimedia-floorplan-svg` | [Wikimedia Commons: Schmidt-Lademann house floor plan.svg](https://commons.wikimedia.org/wiki/File:Schmidt-Lademann_house_floor_plan.svg) | CC BY-SA 4.0（需署名并同协议共享） | ~0.46 MB | 公开住宅平面图 SVG（含底层/首层），转 PNG 后作为 Phase 1 VLM 平面图解析和分区/墙线识别样例；真实手绘风格、非合成。 |

## 使用方式

```bash
# 1) 查看清单与许可证（不联网、不下载）
python scripts/fetch-samples.py --list

# 2) 只打印归因信息
python scripts/fetch-samples.py --attribution

# 3) 下载全部样本，限制本次最多 20MB，支持断点续传
python scripts/fetch-samples.py --download --max-mb 20

# 4) 只下载单个样本（如全景图）
python scripts/fetch-samples.py --download --id omnirooms-panorama --max-mb 5
```

输出目录默认为 `tests/dataset/samples/`，可用 `--out <dir>` 修改。下载完成会生成 `ATTRIBUTION.md`，列出每个样本的来源链接、许可证与署名要求。

## 许可证注意事项

- **OmniRooms**：`cc-by-nc-4.0`，商用需额外许可；仓库仅用于非商业评测。
- **3D-FRONT / 3D-FUTURE**：原始数据集为非商用条款，HF 打包为 `cc-by-nc-4.0`；不得用于商业产品训练/分发。
- **WildRGB-D**：仓库打包为 MIT；原始数据来自第三方 RGB-D 视频采集，发布衍生结果前需复核原始项目说明。
- **Wikimedia 平面图**：CC BY-SA 4.0，引用需署名 `Frank-Peter Schmidt-Lademann (Schmila)` 并以相同协议共享衍生图。
- 本清单不包含任何 API Key / Token / 私有数据；脚本不发送凭据，不访问需要登录的资源。
