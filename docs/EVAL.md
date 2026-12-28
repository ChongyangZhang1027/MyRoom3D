# 评测口径与回归门槛（Phase 0 ~ Phase 5）

> 所有几何长度单位为米（m），界面与报告显示为厘米（cm）；误差 = 预测值 − 真值，统计 mean / median / p95 / max。
> 回归规则：任一 Phase 的 Must 指标未达门槛，禁止进入下一阶段或发布体验版。

## 0. 通用指标定义

| 指标 | 定义 | 计算口径 |
|---|---|---|
| 尺寸误差 (cm) | 预测尺寸相对金标尺寸的绝对误差 | `abs(pred_cm - gt_cm)`，按房间/墙段/家具分别统计 mean / max |
| 分区 IoU | 预测房间多边形与真值房间多边形的交并比 | 按房间 id 匹配后计算，`area(intersection) / area(union)` |
| 尺寸链闭合误差 (m) | 尺寸链分段之和与外框边长之差 | `abs(sum(segments) - bounds.width/depth)`，取 x/y 两轴最大值 |
| 面积自洽误差 (m²) | 净房间总面积与外框包围盒面积之差 | `abs(sum(roomArea) - bounds.width * bounds.depth)`；非矩形轮廓凹口/井道允许 ≤20% 未分区面积（记 warning） |
| 重叠数 | 房间矩形两两重叠（共边不算）的对数 | 重叠宽、高均 >0.5cm 记 1 对 |
| 墙段退化数 | 长度为 0 或端点非有限数的墙段数 | 必须为 0；非水平/垂直墙段记 warning |
| 家具检测 AP | 类别 + 2D/3D 位置匹配的平均精度 | COCO 口径 AP@0.5，或按房间内中心点/类别匹配 |
| 穿墙率 | 最终摆放方案中穿过分区/墙体的家具数占比 | `穿墙家具数 / 家具总数` |
| 重叠率 | 最终摆放方案中彼此 OBB 重叠的家具数占比 | `重叠家具数 / 家具总数` |
| 重投影误差 (px) | 已标注 3D 角点投影回照片与 2D 标注点的像素距离 | mean / p95 / max，按图像长边归一化到 1280px |
| 渲染 PSNR (dB) | 重建/融合渲染图与真值图的峰值信噪比 | 越高质量越好，固定评估视角与分辨率 |
| 渲染 LPIPS | 渲染图与真值图的感知距离（AlexNet/VGG 固定权重） | 越低越好 |
| 端到端耗时 | 从用户上传完成到可交互结果的时间 | 记录 CPU/VLM/GPU 分段耗时与总耗时，p50/p95 |

## 1. 基准 Golden Case（9.8×13.4m 户型 Demo）

数据来源：`utils/floorplan.js` 的 `getDemoFloorplan()`；由 `utils/scene-spec.js` 的 `fromFloorplan` / `toFloorplan` 与 `utils/floorplan-parser.js` 的 `validateGeometry` 固化回归。

| 项目 | 期望值 |
|---|---|
| 外框 bounds | 9.80 × 13.40 × 2.90 m |
| 分区数 | 12 个（activity/living/bedroom-south/bedroom-vestibule/stairs/shaft/dining/utility/bath-south/bath-north/kitchen/bedroom-north） |
| 底部尺寸链 | 2.30 + 0.65 + 2.65 + 3.30 + 0.90 = 9.80 m（绝对坐标 2.30→2.95→5.60→8.90→9.80） |
| 纵向尺寸链 | 5.60 + 2.20 + 2.25 + 3.35 = 13.40 m（绝对坐标 0→5.60→7.80→10.05→13.40） |
| 尺寸链闭合误差 | 0.00 m |
| 分区重叠数 | 0 |
| 越界 | 0 个房间越界 |
| 墙段数 | 43 段（由 `buildWallSegments` 去重，区分内外墙），退化墙 0 |
| 净房间面积 | 110.165 m²（外框 131.32 m²；凹口/井道/退台未分区 21.155 m²，占 16.11%，在 ≤20% 容差内） |
| 双向转换 | `toFloorplan(fromFloorplan(fp))` 的 bounds / rooms / walls / demoItems 与原始 fp 逐字段精确相等 |
| 默认家具 | 15 件 demoItems 全部通过 `checkFloorplanPlacement`，无穿墙、无重叠 |
| 校验结果 | `validateGeometry` 在挂载两条尺寸链后 `valid=true, errors=[]`；与 `validateSceneSpec` 均 100% 通过 |

自动化验证：`node --test tests/*.test.js` 必须全部通过（基线 21 项旧测试 + 新增 scene-spec / floorplan-parser 测试）。

## 2. Phase 0 · 基础契约与评测基线

| 指标 | 门槛（Must） | 验证方式 |
|---|---|---|
| 旧测试回归 | 21/21 通过 | `node --test tests/*.test.js` |
| SceneSpec 契约 | `validateSceneSpec` 对 golden 通过，非法输入拒绝；version=1.0 / units=meter / 坐标系固定 | 单元测试 |
| SceneSpec 双向转换 | bounds / rooms / walls 零误差往返 | golden 单元测试 |
| mergeSource 安全性 | 未 `force` 或置信度不更高时几何 100% 不被覆盖；provenance 每次记录 | 单元测试 |
| 公开样本清单 | 3–5 个样本，总量 <200MB（当前清单 <5MB），来源/许可证齐全 | `scripts/fetch-samples.py --list`、`tests/dataset/README.md` |
| 下载脚本 | `--list` 不联网；`--download` 支持 `--max-mb`、断点续传、来源归因 | 脚本检查 |

## 3. Phase 1 · 平面图识别与生成准确性（无 GPU）

| 指标 | 门槛（Must） | 门槛（Target） | 验证方式 |
|---|---|---|---|
| Golden case（9.8×13.4） | `validateGeometry` 100% 通过，闭合误差 0 | — | 单元测试 |
| 结构化输出契约 | 100% 解析结果可序列化为 SceneSpec 并喂给 `checkFloorplanPlacement`；所有尺寸保留 2 位小数 | 输出 JSON 字段可追溯 | `normalizeRawFloorplan` 测试 |
| 房间尺寸误差 | mean ≤ 2 cm，max ≤ 5 cm | mean ≤ 1 cm | 标注平面图评测集 |
| 外框尺寸误差 | mean ≤ 2 cm，max ≤ 5 cm | max ≤ 2 cm | 标注平面图评测集 |
| 分区 IoU | mean ≥ 0.90，单房间 ≥ 0.80 | mean ≥ 0.95 | 与人工标注多边形 |
| 尺寸链闭合误差 | ≤ 1 cm；不闭合触发二次识别/人工确认 | 0 cm | `validateGeometry` |
| 分区重叠 / 越界 | 0 个重叠、0 个越界 | — | `validateGeometry` |
| 墙段退化 | 0 段 | 墙段连通率 100% | `validateGeometry` |
| 双模型交叉校验 | 高风险字段（bounds/房间尺寸/尺寸链）一致率 ≥ 95% | ≥ 98% | `crossCheckResults` 汇总 |
| 分歧降级 | 所有分歧字段写入 diffs 且置信度严格降级 | 低置信度字段 UI 可见 | 单元测试 + 人工评测 |
| 歧义提示 | 缺尺寸链/模糊尺寸/疑似镜像 100% 标记，不静默猜测 | — | 固定歧义样本集 |
| 端到端耗时 | 单张平面图 VLM×2 + 校验 p95 ≤ 30s | p95 ≤ 15s | 计时埋点 |

## 4. Phase 2 · 平面图 + 单张照片贴图与家具融合（无 GPU / 轻量 VLM）

| 指标 | 门槛（Must） | 门槛（Target） |
|---|---|---|
| 语义识别家具 AP | AP@0.5 ≥ 0.60 | ≥ 0.75 |
| 识别尺寸估计误差 | mean ≤ 10 cm（仅作候选，可被用户修正） | ≤ 5 cm |
| 单视图重投影误差 | mean ≤ 4 px，max ≤ 8 px（1280px 长边） | mean ≤ 2 px |
| 贴图有效覆盖率 | 已观测墙/地表面 ≥ 60%，遮挡区域标记 confidence=0 | ≥ 80% |
| 家具匹配/新增 | 不修改已校验 OBB；新增家具穿墙率 0、重叠率 0 | — |
| 渲染质量 | 贴图视图 PSNR ≥ 22 dB，LPIPS ≤ 0.30 | PSNR ≥ 25 dB，LPIPS ≤ 0.22 |
| 端侧性能 | 2D 交互 ≥ 30 fps，首屏 < 2s | 60 fps，首屏 < 1s |
| 降级可用性 | VLM/配准失败时保留干净几何或人工选房间流程，无白屏 | 一键关闭贴图/视觉家具 |
| 端到端耗时 | 单图识别+贴图+融合 p95 ≤ 20s | p95 ≤ 10s |

## 5. Phase 3 · 房间视频 / 多传感器重建与平面图融合（GPU）

| 指标 | 门槛（Must） | 门槛（Target） |
|---|---|---|
| 抽帧质量 | 30s 视频产出 20–40 帧可用关键帧 | 自动剔除模糊/抖动帧率 ≥ 90% |
| 与平面图 Sim(3) 对齐误差 | ≤ 10 cm（墙面/角点 RMSE） | ≤ 5 cm |
| 视觉重建渲染质量 | PSNR ≥ 24 dB，LPIPS ≤ 0.25 | PSNR ≥ 27 dB，LPIPS ≤ 0.18 |
| 几何保护 | 融合不得修改平面图分区边界；穿墙率 0、重叠率 0 | — |
| 云端耗时 | 单间 4090 上 3–20 min | Faster-GS 档 ≤ 6 min |
| 端侧加载 | 首屏 < 3s，支持 3D/2D 切换 | 首屏 < 1.5s |
| 降级 | 无平面图（用户填尺寸）/视频失败回退平面图流程均可用 | 自动提示降级原因 |

## 6. Phase 4 · 家具拍照/视频重建与放入房间

| 指标 | 门槛（Must） | 门槛（Target） |
|---|---|---|
| 单件重建耗时 | 20–60s / 件（4090） | ≤ 25s / 件 |
| 家具尺寸误差 | ≤ 3 cm 或用户可手动微调 | ≤ 1.5 cm |
| 网格质量 | 无破面/法线翻转导致的明显渲染错误；可正常加载 GLB | PSNR ≥ 24 dB，LPIPS ≤ 0.25（相对真值渲染） |
| 摆放合法性 | 穿墙率 0、重叠率 0、不跨分区；底部贴地误差 ≤ 1 cm | — |
| 光照/色温适配 | 主光方向偏差 ≤ 20°，色温误差 ≤ 500K；无明显漂浮/贴片感（人工 5 分制 ≥ 4） | 主光方向 ≤ 10°，色温 ≤ 250K |
| 许可合规 | 接入模型 100% 完成商用许可复核并记入 `docs/LICENSES.md` | — |

## 7. Phase 5 · 产品化、隐私与成本

| 指标 | 门槛（Must） |
|---|---|
| 稳定性 | 任务成功率 ≥ 99%，无白屏/卡死；崩溃率 < 0.5% |
| 断点续传 | 上传/下载中断后可恢复，重复运行不重复下载已完成文件 |
| 隐私 | 上传前明确授权；支持一键删除用户素材；默认不用于训练；人脸/车牌端侧模糊 |
| 配额与计费 | 积分/额度消耗可查、可追溯，单任务成本可观测（GPU 秒、VLM token、流量、存储） |
| 端到端耗时 | 平面图路径 p95 ≤ 15s；单图增强 p95 ≤ 30s；视频重建按档位承诺时间内完成 |
| 回归评测 | 每次模型/参数变更跑固定评测集，Must 指标零回退 |

## 8. 运行方式

```bash
# 全量单元测试（Node 内置测试运行器，无 npm 依赖）
node --test tests/*.test.js

# 查看公开样本清单（不联网、不下载大文件）
python scripts/fetch-samples.py --list
```

评测报告建议记录：commit hash、模型/参数版本、测试集版本、各项指标 mean/p95/max、失败样本 ID 与人工确认记录。
