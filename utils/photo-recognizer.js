'use strict';

/**
 * 机位实景照片物品识别
 * -------------------------------------------------------------
 * 复用 recognizeFloorplanAsync 的异步任务轮询、进度、取消与容错链路，
 * 仅替换 system prompt 与响应解析，不增加新的服务端接口或密钥。
 */
const { recognizeFloorplanAsync } = require('./floorplan-recognizer');
const {
  normalizeAnchor,
  normalizePalette,
  matchModelId,
} = require('./photo-anchors');

const PHOTO_SYSTEM_PROMPT =
  '你是室内照片家具识别助手。只输出一个 JSON 对象，不输出解释文字或 Markdown。' +
  '输入图片是在室内某固定机位拍摄的实景照片。' +
  '请识别照片中清晰可见的大型家具，类别只从以下列表选：' +
  'sofa(沙发)、coffee-table(茶几)、tv-stand(电视柜)、dining-table(餐桌)、' +
  'chair(椅子/餐椅)、bed(床)、wardrobe(衣柜)、desk(书桌)、bookshelf(书架)。' +
  '对每件家具输出 label（简短中文名）、modelId（上述英文 id）、' +
  'bbox [x1,y1,x2,y2]（归一化 0~1，x 向右 y 向下，紧贴家具实际轮廓，' +
  '底边必须落在家具与地面接触处，而不是画面底部）、confidence（0~1）。' +
  '同时输出 palette：{"floor":"#rrggbb","wall":"#rrggbb","accent":"#rrggbb"}，' +
  '分别代表照片里地面、墙面和主要家具的浅色主色调。' +
  'JSON 契约：{"items":[{"label":"","modelId":"","bbox":[0,0,0,0],"confidence":0}],' +
  '"palette":{"floor":"#e8dfd2","wall":"#f2ece2","accent":"#8a6a4f"}}。' +
  '最多输出 8 件，宁缺毋滥，看不清或不在列表中的物品不要输出。';

const PHOTO_HINT = '请识别这张室内实景照片中的已有家具及其位置框，并给出地面/墙面/主色配色。';

function clamp01(v) {
  const n = Number(v);
  if (!isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function parsePhotoRecognition(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const sourceItems = Array.isArray(src.items) ? src.items : [];
  const items = [];
  for (let i = 0; i < sourceItems.length && items.length < 8; i++) {
    const it = sourceItems[i];
    if (!it || typeof it !== 'object') continue;
    const box = Array.isArray(it.bbox) ? it.bbox.map(Number) : [];
    if (box.length < 4 || box.some(function (v) { return !isFinite(v); })) continue;
    const bbox = [
      clamp01(Math.min(box[0], box[2])),
      clamp01(Math.min(box[1], box[3])),
      clamp01(Math.max(box[0], box[2])),
      clamp01(Math.max(box[1], box[3])),
    ];
    if (bbox[2] - bbox[0] < 0.03 || bbox[3] - bbox[1] < 0.03) continue;
    const modelId = matchModelId(it.label, it.modelId);
    if (!modelId) continue;
    const confidence = isFinite(Number(it.confidence)) ? clamp01(it.confidence) : 0.6;
    items.push({
      label: typeof it.label === 'string' && it.label.trim()
        ? it.label.trim().slice(0, 12)
        : '',
      modelId: modelId,
      bbox: bbox,
      confidence: Math.round(confidence * 100) / 100,
    });
  }
  return {
    items: items,
    palette: normalizePalette(src.palette),
    ok: items.length > 0,
  };
}

function recognizePhotoItems(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const anchor = normalizeAnchor(opts.anchor);
  return recognizeFloorplanAsync({
    imagePath: opts.imagePath || anchor.imagePath,
    endpoint: opts.endpoint,
    model: opts.model,
    apiKey: opts.apiKey,
    systemPrompt: opts.systemPrompt || PHOTO_SYSTEM_PROMPT,
    hint: opts.hint || PHOTO_HINT,
    temperature: isFinite(Number(opts.temperature)) ? Number(opts.temperature) : 0.1,
    totalTimeoutMs: opts.totalTimeoutMs || 240000,
    abortSignal: opts.abortSignal,
    onRequestTask: opts.onRequestTask,
    onProgress: opts.onProgress,
    requestFn: opts.requestFn,
  }).then(function (res) {
    if (!res || !res.ok || !res.raw) {
      return {
        ok: false,
        error: (res && res.error) || '照片物品识别失败',
        mode: res && res.mode,
      };
    }
    const parsed = parsePhotoRecognition(res.raw);
    return {
      ok: true,
      items: parsed.items,
      palette: parsed.palette,
      mode: res.mode,
      elapsedSeconds: res.elapsedSeconds,
    };
  });
}

module.exports = {
  PHOTO_SYSTEM_PROMPT,
  PHOTO_HINT,
  parsePhotoRecognition,
  recognizePhotoItems,
};
