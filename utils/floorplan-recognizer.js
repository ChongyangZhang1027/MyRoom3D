'use strict';

/**
 * 平面图 VLM 识别接线（Phase 1 / P1-1 真实接线，小程序安全）
 * -------------------------------------------------------------
 * - 纯 CommonJS，不依赖任何 Node 内置模块（小程序编译器会扫描 utils/*.js）。
 * - 不内置任何 endpoint / API Key；凭证只由调用方传入，并只放进请求头。
 * - 支持小程序 wx.request，也支持测试注入 requestFn（wx.request 选项形状，
 *   可回调 success/fail，也可返回 Promise / 直接返回响应对象）。
 * - 任何失败都不抛错，统一返回 { ok:false, error, fallback:'manual' }。
 */
const { crossCheckResults } = require('./floorplan-parser');
const { detectMirror } = require('./floorplan-ambiguity');
const outlineLib = require('./floorplan-outline');

const DEFAULT_TIMEOUT_MS = 90000;
const DEFAULT_SECONDARY_TIMEOUT_MS = 30000;
const DEFAULT_MODEL = 'deepseek-flash';
const PRIMARY_HINT =
  '主识别：请仔细沿着图纸粗黑外墙走一遍，先看清房子的真实轮廓（可能是 L 形、凹形、缺角），' +
  '再输出房间分区、室外缺角 cutouts、最大外接框 bounds 与尺寸链 JSON。' +
  '外框 bounds.width / bounds.depth 必须按图纸标注的总尺寸（最大外接矩形，而不是房间宽深之和）填写。' +
  '缺角规则（最重要）：外接矩形以内、粗黑外墙以外的空白角/凹口（例如右上角缺一大块、左上角缺一条）' +
  '不是室内空间，必须逐个用 cutouts 矩形列出；严禁给缺角编造房间，严禁把房间拉伸或扩张去填满缺角。' +
  '室内连续规则：只在粗黑外墙围出的真实室内输出 rooms；室内连续联通，房间矩形尽量贴合、必要时允许相邻房间重叠，' +
  '不要在室内留空隙；但绝不能为了“铺满外框”而覆盖 cutouts。' +
  '严禁把连续空间切碎成很多小矩形：小门廊、玄关、过道、入口凹口应并入相邻主房间（如客厅/起居室），' +
  '除非图纸明确画成独立封闭房间。房间总数要克制，优先输出 6~10 个较大的完整分区。' +
  '遇到不认识或不确定用途的室内空间（如电梯井、设备间、管井），仍必须输出矩形覆盖该区域并将其 name 设为空字符串 ""，' +
  '不要遗漏该空间，也不要编造房间名称。' +
  '房间命名规则：name 只能使用简短平实的中文房间名（如 客厅、餐厅、厨房、卧室、主卧、次卧、卫生间、书房、阳台、玄关、门廊、电梯井、楼梯、储藏间 等），' +
  '严禁输出营销化/装饰性形容词（如“仪式餐厅”“宽奢客厅”“静谧次卧”“U型中厨”）；不确定用途时 name 直接填 ""。';
const SECONDARY_HINT =
  '独立复核：请当成第一次看到这张图，独立重新读取房间边界、室外缺角与尺寸链，不要参考任何既有结果，只输出 JSON。';
const SYSTEM_PROMPT =
  '你是平面图结构化识别助手。只输出一个 JSON 对象，不要输出解释文字、Markdown 或代码块。' +
  '坐标原点在平面图左下角，x 向右、y 向上，单位米，所有数值保留 2 位小数。' +
  '轮廓规则（最重要）：图纸标注的总宽/总深（如 9.80、13.40）是最大外接矩形 bounds，' +
  '房子真实轮廓可能是 L 形/凹形，外接矩形里会有缺失的角或凹口。' +
  '必须区分两类区域：1) 粗黑外墙围出的室内 → rooms；2) 外接矩形内、外墙以外的空白缺角 → cutouts。' +
  'cutouts 是数组，每项是 {"x":数字,"y":数字,"width":数字,"depth":数字}，按同坐标系给出；' +
  '没有缺角时输出 []。严禁把 cutouts 里的区域写成房间，严禁为了覆盖 bounds 而拉伸房间或编造房间。' +
  '室内铺满规则：真实室内是连续联通的，所有 rooms 合起来应尽量覆盖室内、不留室内空隙；' +
  '房间可以是近似矩形，允许彼此重叠以贴合不规则边界，重叠优先于室内留空。' +
  '防碎规则：不要把一个连续空间拆成许多小矩形；入口小门廊、玄关、过道、凹口默认并入相邻主房间，' +
  '只有图纸明确为独立封闭房间时才单独输出；分区数量宜少而完整（约 6~10 个）。' +
  '未知空间规则：对无法辨认用途或名称的室内空间（如电梯井、设备间、管井等），' +
  '仍必须输出一个矩形覆盖该处并将其 name 设为空字符串 ""，绝不能省略该空间，也绝不能编造房间名称。' +
  '命名规则：name 只使用简短平实的中文房间名（如 客厅、餐厅、厨房、卧室、主卧、次卧、卫生间、书房、阳台、玄关、门廊、电梯井、楼梯、储藏间 等），' +
  '绝不输出营销化/装饰性形容词（如“仪式餐厅”“宽奢客厅”“静谧次卧”“U型中厨”）；不确定时 name 输出 ""。' +
  'JSON 契约：{"confidence":0~1,"bounds":{"width":数字,"depth":数字,"height":数字},' +
  '"cutouts":[{"x":数字,"y":数字,"width":数字,"depth":数字}],' +
  '"rooms":[{"id":"字符串","name":"中文房间名或空字符串","x":数字,"y":数字,"width":数字,"depth":数字}],' +
  '"dimensionChain":{"x":[分段米数],"y":[分段米数]}}。' +
  '看不清的尺寸请降低 confidence，不要臆造。';

/* ==================== 两阶段：先定外轮廓，再内部分割 ==================== */
const OUTLINE_SYSTEM_PROMPT =
  '你是平面图外轮廓识别助手。只输出一个 JSON 对象，不输出解释文字、Markdown 或代码块。' +
  '任务：沿图纸最外侧的粗黑实线外墙走一圈，输出这个闭合多边形的所有转角顶点。' +
  '坐标系：原点在轮廓左下角，x 向右、y 向上，单位米，所有数值保留 2 位小数；' +
  '顶点从左下角附近开始按逆时针排列，首尾不重复。' +
  '外轮廓规则（最重要）：' +
  '1) 房子轮廓通常是 L 形/凹形/带缺角的正交多边形，不是简单矩形。' +
  '图纸标注的总宽/总深（例如 9.80、13.40）只是最大外接矩形 bounds，不代表每个角落都有墙。' +
  '2) 外接矩形以内、粗黑外墙以外的空白角、凹口、退台、楼梯外侧等全部属于室外，' +
  '必须让多边形在这些位置真实拐进去，绝不能为了凑满总尺寸而把轮廓补成完整矩形。' +
  '3) 门洞、窗洞、室内隔墙、家具、尺寸标注线与文字都不是外轮廓顶点，不要在这些位置加转角。' +
  '4) 只标外墙真实转角，顶点数宜 4~12 个。' +
  '5) bounds.width / bounds.depth 取外墙最大外接宽深（最左到最右、最下到最上），应与图纸标注总尺寸一致。' +
  '6) 沿外墙逐段读尺寸链：外墙常有 2~3 级台阶，每一级水平/垂直外墙的转角都要单独列为一个顶点，' +
  '不要跳过中间台阶或把多级台阶合并成一条直线；顶点坐标应尽量等于尺寸链分段累加值。' +
  'JSON 契约：{"confidence":0~1,"outline":[{"x":数字,"y":数字}],' +
  '"bounds":{"width":数字,"depth":数字,"height":数字},"dimensionChain":{"x":[分段米数],"y":[分段米数]}}。' +
  '禁止输出 rooms、cutouts 或任何解释；看不清请降低 confidence，不要臆造。';
const OUTLINE_HINT =
  '第一步（只做外轮廓）：请仔细沿粗黑外墙走一圈，先忽略所有室内隔墙、房间名称、家具和尺寸线，' +
  '只输出外墙围成的闭合多边形顶点 outline、最大外接框 bounds 与尺寸链。' +
  '特别注意右上角、左上角等外墙缺失的凹角，以及每一级台阶的起止位置，必须在多边形上逐个真实拐进去，' +
  '不能补成矩形，也不能把多级台阶合并成一级。';
const ROOMS_SYSTEM_PROMPT =
  '你是平面图室内分区识别助手。只输出一个 JSON 对象，不输出解释文字、Markdown 或代码块。' +
  '外轮廓多边形已由前一步确定，是唯一真值；你不许修改它，也不许在轮廓外生成任何房间。' +
  '坐标系：原点在轮廓左下角，x 向右、y 向上，单位米，所有数值保留 2 位小数。' +
  '房间规则：' +
  '1) 每个 room 是轴对齐矩形 {"id":"字符串","name":"中文房间名或空字符串","x":数字,"y":数字,"width":数字,"depth":数字}，' +
  '必须完全落在已定外轮廓内，绝不越出轮廓或覆盖室外凹角。' +
  '2) 轮廓内真实室内应被房间矩形连续覆盖、不留空隙；允许相邻房间矩形略微重叠以贴合不规则边界，重叠优先于留空。' +
  '3) 不要把一个连续空间切碎成很多小矩形：小门廊、玄关、过道、入口凹口默认并入相邻主房间，' +
  '只有图纸明确画成独立封闭房间时才单独输出；分区总数宜 6~10 个。' +
  '4) 认不出用途的室内空间（电梯井、设备间、管井）也必须输出矩形覆盖，name 填 ""，不要编造名称。' +
  '5) name 只用简短平实中文房间名（客厅、餐厅、厨房、卧室、主卧、次卧、卫生间、书房、阳台、玄关、电梯井、楼梯、储藏间），' +
  '严禁营销化形容词（如"仪式餐厅""宽奢客厅""静谧次卧"）。' +
  'JSON 契约：{"confidence":0~1,"rooms":[{"id":"","name":"","x":0,"y":0,"width":0,"depth":0}]}。' +
  '禁止输出 outline、bounds、cutouts 或解释文字。';
/* 超时降级用的一次性精简提示词：仍要求先定多边形 outline，再在轮廓内分割 rooms */
const FAST_SYSTEM_PROMPT =
  '你是平面图识别助手。只输出JSON，不输出解释。坐标：左下角原点，x右y上，单位米，保留2位小数。' +
  '步骤1先沿粗黑外墙走一圈，输出闭合多边形 outline（逆时针顶点，4~12个）；图纸总宽/总深是最大外接框 bounds，' +
  '但外墙外的缺角/凹口必须真实拐进去，不能补成矩形，每一级台阶都要单独列点。' +
  '步骤2只在 outline 内输出 rooms 矩形，连续铺满不留空隙，允许相邻重叠，禁止越出 outline；' +
  '小门廊/过道并入相邻主房间，6~10个分区；认不出用途的 name 填""；name只用简短平实中文名，禁营销词。' +
  'JSON: {"confidence":0~1,"outline":[{"x":0,"y":0}],"bounds":{"width":0,"depth":0,"height":2.9},' +
  '"rooms":[{"id":"","name":"","x":0,"y":0,"width":0,"depth":0}],"dimensionChain":{"x":[],"y":[]}}';
const FAST_HINT = '请识别这张平面图，先给外墙多边形 outline，再在轮廓内分割 rooms。';
function buildRoomsHint(outlineInfo) {
  const points = outlineInfo && outlineInfo.points ? outlineInfo.points : [];
  return (
    '第二步（只在已定外轮廓内做房间分割）：\n' +
    outlineLib.describeOutline(points) +
    '\n轮廓顶点 JSON：' +
    JSON.stringify(points) +
    '\n请只输出该轮廓内部的 rooms，所有房间矩形必须完全位于轮廓内，绝不能填补轮廓外的缺角。'
  );
}

function failure(error, extra) {
  const out = { ok: false, error: error || '识别失败', fallback: 'manual' };
  if (extra && typeof extra === 'object') {
    Object.keys(extra).forEach(function (key) {
      out[key] = extra[key];
    });
  }
  return out;
}

function getWx() {
  if (typeof wx !== 'undefined' && wx) return wx;
  return null;
}

function mimeFromPath(path) {
  const text = String(path || '').toLowerCase();
  if (/\.png(\?|$)/.test(text)) return 'image/png';
  if (/\.webp(\?|$)/.test(text)) return 'image/webp';
  if (/\.gif(\?|$)/.test(text)) return 'image/gif';
  if (/\.bmp(\?|$)/.test(text)) return 'image/bmp';
  return 'image/jpeg';
}

function sanitizeError(message, apiKey) {
  let text = String(message === undefined || message === null ? '识别失败' : message);
  if (apiKey) {
    text = text.split(String(apiKey)).join('***');
  }
  return text;
}

function readImageAsDataUrl(imagePath) {
  return new Promise(function (resolve, reject) {
    if (!imagePath) {
      reject(new Error('缺少平面图图片路径'));
      return;
    }
    const pathText = String(imagePath);
    if (pathText.indexOf('data:image/') === 0) {
      resolve(pathText);
      return;
    }
    const runtime = getWx();
    if (!runtime || typeof runtime.getFileSystemManager !== 'function') {
      // Node 测试或未注入文件系统时，退回把 imagePath 作为图片引用传给 requestFn
      resolve(null);
      return;
    }
    let fsm;
    try {
      fsm = runtime.getFileSystemManager();
    } catch (e) {
      reject(new Error('无法获取小程序文件系统'));
      return;
    }
    if (!fsm || typeof fsm.readFile !== 'function') {
      resolve(null);
      return;
    }
    try {
      fsm.readFile({
        filePath: pathText,
        encoding: 'base64',
        success: function (res) {
          const base64 = res && res.data !== undefined && res.data !== null
            ? String(res.data)
            : '';
          if (!base64) {
            reject(new Error('读取平面图图片失败'));
            return;
          }
          resolve('data:' + mimeFromPath(pathText) + ';base64,' + base64);
        },
        fail: function (err) {
          const detail = err && err.errMsg ? '：' + err.errMsg : '';
          reject(new Error('读取平面图图片失败' + detail));
        },
      });
    } catch (e) {
      reject(new Error('读取平面图图片失败'));
    }
  });
}

function buildRequestBody(imageUrl, opts, hint, temperature) {
  const userText =
    (hint || PRIMARY_HINT) +
    '\n请按以下 JSON 结构返回：' +
    '{"confidence":0~1,"bounds":{"width":米,"depth":米,"height":米},' +
    '"cutouts":[{"x":0,"y":0,"width":0,"depth":0}],' +
    '"rooms":[{"id":"","name":"","x":0,"y":0,"width":0,"depth":0}],' +
    '"dimensionChain":{"x":[],"y":[]}}。' +
    '坐标原点在左下角，x 向右、y 向上，单位米，禁止输出解释文字。';
  return {
    model: opts.model || DEFAULT_MODEL,
    temperature: typeof temperature === 'number' ? temperature : 0.1,
    messages: [
      { role: 'system', content: opts.systemPrompt || SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          { type: 'text', text: userText },
          { type: 'image_url', image_url: { url: imageUrl } },
        ],
      },
    ],
  };
}

function requestJson(body, opts) {
  return new Promise(function (resolve, reject) {
    let settled = false;
    let timer = null;
    const abortSignal = opts.abortSignal || null;
    const timeoutMs =
      isFiniteNumber(opts.timeoutMs) && opts.timeoutMs > 0
        ? opts.timeoutMs
        : DEFAULT_TIMEOUT_MS;
    function finish(err, res) {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (abortSignal && abortSignal.aborted) {
        reject(new Error('识别已取消'));
        return;
      }
      if (err) reject(err);
      else resolve(res);
    }
    if (abortSignal && abortSignal.aborted) {
      finish(new Error('识别已取消'));
      return;
    }
    timer = setTimeout(function () {
      finish(new Error('识别请求超时（超过 ' + Math.round(timeoutMs / 1000) + ' 秒）'));
    }, timeoutMs);

    const header = { 'Content-Type': 'application/json' };
    if (opts.apiKey) header.Authorization = 'Bearer ' + opts.apiKey;
    const requestOptions = {
      url: opts.endpoint,
      method: opts.method || 'POST',
      timeout: timeoutMs,
      header: header,
      data: opts.body !== undefined ? opts.body : JSON.stringify(body),
      success: function (res) {
        finish(null, res);
      },
      fail: function (err) {
        const detail = err && err.errMsg ? '：' + err.errMsg : '';
        finish(new Error('网络请求失败' + detail));
      },
    };
    try {
      if (typeof opts.requestFn === 'function') {
        const result = opts.requestFn(requestOptions);
        if (result && typeof result.then === 'function') {
          result.then(
            function (res) {
              finish(null, res);
            },
            function (err) {
              finish(
                err instanceof Error
                  ? err
                  : new Error(String(err && err.message ? err.message : err))
              );
            }
          );
        } else if (
          result &&
          typeof result === 'object' &&
          (result.statusCode !== undefined ||
            result.status !== undefined ||
            result.data !== undefined)
        ) {
          finish(null, result);
        }
        // 否则视为回调式 requestFn，等待 success/fail 被调用
      } else {
        const runtime = getWx();
        if (runtime && typeof runtime.request === 'function') {
          const task = runtime.request(requestOptions);
          if (typeof opts.onRequestTask === 'function') {
            opts.onRequestTask(task);
          }
        } else {
          finish(new Error('当前环境不支持网络请求'));
        }
      }
    } catch (e) {
      finish(e instanceof Error ? e : new Error(String(e)));
    }
  });
}

function isFiniteNumber(value) {
  return typeof value === 'number' && isFinite(value);
}

function normalizeResponse(response) {
  let data =
    response && response.data !== undefined ? response.data : response;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch (e) {
      // 保留原始字符串，交由内容提取与 JSON 解析处理
    }
  }
  const statusCode =
    response && response.statusCode !== undefined
      ? response.statusCode
      : response && response.status !== undefined
        ? response.status
        : undefined;
  if (
    statusCode !== undefined &&
    (statusCode < 200 || statusCode >= 300)
  ) {
    let detail = '';
    if (data && typeof data === 'object') {
      if (typeof data.error === 'string') detail = data.error;
      else if (data.error && typeof data.error.message === 'string') {
        detail = data.error.message;
      } else if (typeof data.message === 'string') {
        detail = data.message;
      }
    } else if (typeof data === 'string') {
      detail = data.slice(0, 200);
    }
    throw new Error(
      '识别服务返回错误（HTTP ' + statusCode + '）' + (detail ? '：' + detail : '')
    );
  }
  return data;
}

function contentToString(content) {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(function (part) {
        if (typeof part === 'string') return part;
        if (part && typeof part.text === 'string') return part.text;
        if (part && typeof part.content === 'string') return part.content;
        return '';
      })
      .join('');
  }
  if (typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    try {
      return JSON.stringify(content);
    } catch (e) {
      return '';
    }
  }
  return String(content);
}

function extractContent(data) {
  if (data === null || data === undefined) return '';
  if (typeof data === 'string') return data;
  if (typeof data !== 'object') return String(data);
  if (Array.isArray(data.choices) && data.choices.length > 0) {
    const choice = data.choices[0];
    if (choice && choice.message && choice.message.content !== undefined) {
      return contentToString(choice.message.content);
    }
    if (choice && choice.text !== undefined) return String(choice.text);
    if (choice && choice.delta && choice.delta.content !== undefined) {
      return contentToString(choice.delta.content);
    }
  }
  if (data.message && data.message.content !== undefined) {
    return contentToString(data.message.content);
  }
  if (data.content !== undefined) return contentToString(data.content);
  if (data.output_text !== undefined) return String(data.output_text);
  if (Array.isArray(data.output)) {
    const parts = [];
    data.output.forEach(function (item) {
      if (typeof item === 'string') {
        parts.push(item);
        return;
      }
      if (!item || typeof item !== 'object') return;
      if (typeof item.text === 'string') {
        parts.push(item.text);
        return;
      }
      if (Array.isArray(item.content)) {
        item.content.forEach(function (part) {
          if (typeof part === 'string') parts.push(part);
          else if (part && typeof part.text === 'string') parts.push(part.text);
        });
      }
    });
    if (parts.length > 0) return parts.join('');
  }
  if (data.result !== undefined) return contentToString(data.result);
  if (data.response !== undefined) return contentToString(data.response);
  return '';
}

function stripCodeFences(text) {
  let out = String(text === undefined || text === null ? '' : text).trim();
  out = out.replace(/^\uFEFF/, '');
  const fenceMatch = out.match(/```(?:json|JSON)?\s*([\s\S]*?)```/);
  if (fenceMatch && fenceMatch[1]) {
    out = fenceMatch[1].trim();
  }
  out = out.replace(/^```(?:json|JSON)?\s*/i, '');
  out = out.replace(/\s*```\s*$/, '');
  return out.trim();
}

function parseJsonContent(content) {
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    return content;
  }
  const text = stripCodeFences(content);
  if (!text) throw new Error('模型未返回识别内容');
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch (e) {
    // 继续尝试从首个 { 到末尾 } 截取
  }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const candidate = text.slice(start, end + 1);
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch (e) {
      // 落到统一错误
    }
  }
  throw new Error('无法解析模型返回的 JSON');
}

function isDirectFloorplanObject(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (data.choices !== undefined || data.content !== undefined) return false;
  return !!(Array.isArray(data.rooms) || data.room !== undefined);
}

/**
 * 单次平面图识别。
 * options: { imagePath, endpoint, apiKey, timeoutMs, model, temperature, hint,
 *            requestFn, imageUrl }
 * 成功返回 { ok:true, raw, data, content, model }；失败返回
 * { ok:false, error, fallback:'manual' }（不抛错，不记录/打印 apiKey）。
 */
function recognizeFloorplan(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const endpoint = typeof opts.endpoint === 'string' ? opts.endpoint.trim() : '';
  const apiKey = typeof opts.apiKey === 'string' ? opts.apiKey : '';
  const imagePath = opts.imagePath;
  if (!endpoint) {
    return Promise.resolve(
      failure('识别服务暂不可用，请稍后重试或使用示例户型 / 手动录入')
    );
  }
  if (!imagePath) {
    return Promise.resolve(failure('缺少平面图图片'));
  }
  const timeoutMs =
    isFiniteNumber(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const temperature = isFiniteNumber(opts.temperature) ? opts.temperature : 0.1;
  const hint = typeof opts.hint === 'string' && opts.hint ? opts.hint : PRIMARY_HINT;
  return readImageAsDataUrl(imagePath)
    .then(function (dataUrl) {
      const imageUrl =
        dataUrl ||
        (typeof opts.imageUrl === 'string' && opts.imageUrl
          ? opts.imageUrl
          : String(imagePath));
      const body = buildRequestBody(imageUrl, opts, hint, temperature);
      return requestJson(body, {
        endpoint: endpoint,
        apiKey: apiKey,
        timeoutMs: timeoutMs,
        requestFn: opts.requestFn,
        abortSignal: opts.abortSignal,
        onRequestTask: opts.onRequestTask,
      });
    })
    .then(function (response) {
      const data = normalizeResponse(response);
      let raw;
      let content = '';
      if (isDirectFloorplanObject(data)) {
        raw = data;
        content = JSON.stringify(data);
      } else {
        content = extractContent(data);
        raw = parseJsonContent(content);
      }
      return {
        ok: true,
        raw: raw,
        data: raw,
        floorplan: raw,
        result: raw,
        content: content,
        model: opts.model || DEFAULT_MODEL,
      };
    })
    .catch(function (err) {
      const message = err && err.message ? err.message : '识别失败';
      return failure(sanitizeError(message, apiKey));
    });
}

/**
 * 双模型交叉校验：同一端点、同一张图，用不同 temperature 与提示词调用两次，
 * 返回 { ok, primary, secondary, crossCheck, mirror }。
 * 默认单次识别（skipSecondary 默认 true）：大图请求耗时长，主/副识别并发会
 * 争抢带宽与算力导致双双超时，因此默认只跑主识别；显式传 skipSecondary:false
 * 时才在主识别成功后再串行执行独立复核，复核失败降级为仅返回主识别结果。
 * 主识别失败时返回 fallback:'manual'。
 */
function recognizeFloorplanDual(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const skipSecondary = opts.skipSecondary !== false;
  const primaryTemp =
    isFiniteNumber(opts.primaryTemperature)
      ? opts.primaryTemperature
      : isFiniteNumber(opts.temperature)
        ? Math.min(opts.temperature, 0.2)
        : 0.1;
  const secondaryTemp = isFiniteNumber(opts.secondaryTemperature)
    ? opts.secondaryTemperature
    : 0.7;
  function makePrimaryOptions() {
    return Object.assign({}, opts, {
      temperature: primaryTemp,
      hint: typeof opts.primaryHint === 'string' && opts.primaryHint
        ? opts.primaryHint
        : PRIMARY_HINT,
    });
  }
  function makeSecondaryOptions() {
    const baseTimeout = isFiniteNumber(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_TIMEOUT_MS;
    return Object.assign({}, opts, {
      temperature: secondaryTemp,
      hint: typeof opts.secondaryHint === 'string' && opts.secondaryHint
        ? opts.secondaryHint
        : SECONDARY_HINT,
      timeoutMs: Math.min(baseTimeout, DEFAULT_SECONDARY_TIMEOUT_MS),
    });
  }
  return recognizeFloorplan(makePrimaryOptions())
    .then(function (primaryResult) {
      if (!primaryResult || !primaryResult.ok) {
        return {
          ok: false,
          error: (primaryResult && primaryResult.error) || '主识别失败',
          fallback: 'manual',
          primary: null,
          secondary: null,
          crossCheck: null,
          mirror: null,
          primaryResult: primaryResult || null,
          secondaryResult: null,
        };
      }
      const primary = primaryResult.raw;
      if (skipSecondary) {
        return {
          ok: true,
          primary: primary,
          secondary: null,
          crossCheck: null,
          mirror: null,
          skippedSecondary: true,
          primaryResult: primaryResult,
          secondaryResult: null,
        };
      }
      return recognizeFloorplan(makeSecondaryOptions()).then(
        function (secondaryResult) {
          if (!secondaryResult || !secondaryResult.ok) {
            return {
              ok: true,
              primary: primary,
              secondary: null,
              crossCheck: null,
              mirror: null,
              degraded: true,
              secondaryError:
                (secondaryResult && secondaryResult.error) || '独立复核失败',
              primaryResult: primaryResult,
              secondaryResult: secondaryResult || null,
            };
          }
          const secondary = secondaryResult.raw;
          const crossCheck = crossCheckResults(primary, secondary);
          let mirror = { mirror: null, confidence: 0 };
          try {
            mirror = detectMirror(primary, secondary);
          } catch (e) {
            mirror = { mirror: null, confidence: 0 };
          }
          return {
            ok: true,
            primary: primary,
            secondary: secondary,
            crossCheck: crossCheck,
            mirror: mirror,
            primaryResult: primaryResult,
            secondaryResult: secondaryResult,
          };
        }
      );
    })
    .catch(function (err) {
      return {
        ok: false,
        error:
          '双模型识别失败：' +
          sanitizeError(err && err.message ? err.message : '未知错误', opts.apiKey),
        fallback: 'manual',
        primary: null,
        secondary: null,
        crossCheck: null,
        mirror: null,
      };
    });
}

function isDirectStageObject(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (data.choices !== undefined || data.content !== undefined || data.error !== undefined) {
    return false;
  }
  return !!(
    Array.isArray(data.rooms) ||
    data.room !== undefined ||
    Array.isArray(data.outline) ||
    data.outline !== undefined ||
    data.boundary !== undefined
  );
}

/** 单阶段通用请求：给定 system/user 提示词，返回解析后的 JSON 对象 */
function requestStage(imagePath, opts, systemPrompt, userText, temperature) {
  const endpoint = typeof opts.endpoint === 'string' ? opts.endpoint.trim() : '';
  const apiKey = typeof opts.apiKey === 'string' ? opts.apiKey : '';
  const targetPath = opts.imagePathOverride || imagePath;
  if (!endpoint) {
    return Promise.resolve(
      failure('识别服务暂不可用，请稍后重试或使用示例户型 / 手动录入')
    );
  }
  if (!targetPath) return Promise.resolve(failure('缺少平面图图片'));
  const timeoutMs =
    isFiniteNumber(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  return readImageAsDataUrl(targetPath)
    .then(function (dataUrl) {
      const imageUrl =
        dataUrl ||
        (typeof opts.imageUrl === 'string' && opts.imageUrl
          ? opts.imageUrl
          : String(imagePath));
      const body = {
        model: opts.model || DEFAULT_MODEL,
        temperature: isFiniteNumber(temperature) ? temperature : 0.1,
        messages: [
          { role: 'system', content: systemPrompt },
          {
            role: 'user',
            content: [
              { type: 'text', text: userText },
              { type: 'image_url', image_url: { url: imageUrl } },
            ],
          },
        ],
      };
      return requestJson(body, {
        endpoint: endpoint,
        apiKey: apiKey,
        timeoutMs: timeoutMs,
        requestFn: opts.requestFn,
        abortSignal: opts.abortSignal,
        onRequestTask: opts.onRequestTask,
      });
    })
    .then(function (response) {
      const data = normalizeResponse(response);
      let raw;
      let content = '';
      if (isDirectStageObject(data)) {
        raw = data;
        content = JSON.stringify(data);
      } else {
        content = extractContent(data);
        raw = parseJsonContent(content);
      }
      return {
        ok: true,
        raw: raw,
        content: content,
        model: opts.model || DEFAULT_MODEL,
      };
    })
    .catch(function (err) {
      return failure(
        sanitizeError(err && err.message ? err.message : '识别失败', apiKey)
      );
    });
}

/** 阶段 1：只识别粗黑外墙围成的闭合多边形，不输出房间 */
function recognizeOutline(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const userText =
    (typeof opts.outlineHint === 'string' && opts.outlineHint
      ? opts.outlineHint
      : OUTLINE_HINT) +
    '\n请按以下 JSON 结构返回：' +
    '{"confidence":0~1,"outline":[{"x":0,"y":0}],' +
    '"bounds":{"width":米,"depth":米,"height":米},"dimensionChain":{"x":[],"y":[]}}。' +
    '坐标原点在左下角，x 向右、y 向上，单位米，禁止输出解释文字。';
  return requestStage(
    opts.imagePath,
    opts,
    OUTLINE_SYSTEM_PROMPT,
    userText,
    opts.outlineTemperature
  ).then(function (res) {
    if (!res || !res.ok) {
      return Object.assign({ stage: 'outline' }, res || failure('外轮廓识别失败'));
    }
    const info = outlineLib.normalizeOutline(res.raw.outline, res.raw.bounds);
    if (!info.valid) {
      return failure('外轮廓识别无效：' + (info.errors[0] || '顶点不足'), {
        stage: 'outline',
        raw: res.raw,
        content: res.content,
      });
    }
    return {
      ok: true,
      stage: 'outline',
      raw: res.raw,
      outline: info.points,
      bounds: info.bounds,
      outlineInfo: info,
      content: res.content,
      model: res.model,
    };
  });
}

/** 阶段 2：把已定轮廓注入提示词，只在该轮廓内部做房间分割 */
function recognizeRoomsInOutline(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const info = outlineLib.normalizeOutline(opts.outline, opts.bounds);
  if (!info.valid) {
    return Promise.resolve(
      failure('缺少有效外轮廓，无法做内部房间分割', { stage: 'rooms' })
    );
  }
  const userText =
    (typeof opts.roomsHint === 'string' && opts.roomsHint
      ? opts.roomsHint
      : buildRoomsHint(info)) +
    '\n请按以下 JSON 结构返回：' +
    '{"confidence":0~1,"rooms":[{"id":"","name":"","x":0,"y":0,"width":0,"depth":0}]}。' +
    '坐标原点在左下角，x 向右、y 向上，单位米，禁止输出解释文字。';
  return requestStage(
    opts.imagePath,
    opts,
    ROOMS_SYSTEM_PROMPT,
    userText,
    opts.roomsTemperature
  ).then(function (res) {
    if (!res || !res.ok) {
      return Object.assign({ stage: 'rooms' }, res || failure('房间分割失败'));
    }
    const rooms = Array.isArray(res.raw.rooms) ? res.raw.rooms : [];
    if (rooms.length === 0) {
      return failure('房间分割结果为空', {
        stage: 'rooms',
        raw: res.raw,
        content: res.content,
      });
    }
    return {
      ok: true,
      stage: 'rooms',
      raw: res.raw,
      rooms: rooms,
      outline: info.points,
      content: res.content,
      model: res.model,
    };
  });
}

function mergeStagedRaw(stage1, rooms, extraBounds) {
  const outline = stage1.outline;
  const bounds = stage1.bounds;
  const c1 = stage1.raw && typeof stage1.raw.confidence === 'number'
    ? stage1.raw.confidence
    : 0.8;
  const c2 = extraBounds && typeof extraBounds.confidence === 'number'
    ? extraBounds.confidence
    : 0.8;
  const merged = {
    confidence: round2(Math.min(c1, c2)),
    outline: outline,
    bounds: Object.assign(
      {},
      bounds,
      extraBounds && extraBounds.bounds && extraBounds.bounds.height > 0
        ? { height: extraBounds.bounds.height }
        : {}
    ),
    cutouts: outlineLib.outlineToCutouts(outline, bounds),
    rooms: rooms,
  };
  const chain =
    (extraBounds && extraBounds.dimensionChain) ||
    (stage1.raw && stage1.raw.dimensionChain);
  if (chain) merged.dimensionChain = chain;
  return merged;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function isTimeoutLike(text) {
  return /504|超时|timeout|gateway/i.test(String(text || ''));
}

function notifyProgress(opts, stage, attempt, message) {
  if (typeof opts.onProgress === 'function') {
    try {
      opts.onProgress({
        stage: stage,
        attempt: attempt,
        message: message,
      });
    } catch (e) {
      // 进度回调异常不影响识别主流程
    }
  }
}

/** 单阶段请求：单次不超过 55s（低于托管网关 60s 硬限），超时/504 时用轻量图自动重试一次 */
function runStageWithRetry(run, opts, stageLabel, firstMessage, retryMessage) {
  const requested =
    isFiniteNumber(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const primaryTimeout = Math.min(requested, 55000);
  notifyProgress(opts, stageLabel, 1, firstMessage);
  return run({ timeoutMs: primaryTimeout }).then(function (res) {
    if (res && res.ok) return res;
    const aborted = opts.abortSignal && opts.abortSignal.aborted;
    if (aborted || !isTimeoutLike(res && res.error) || !opts.lightImagePath) {
      return res;
    }
    notifyProgress(opts, stageLabel, 2, retryMessage);
    return run({
      timeoutMs: Math.min(primaryTimeout, 50000),
      imagePathOverride: opts.lightImagePath,
    });
  });
}

/** 超时兜底：一次精简请求同时输出 outline 与 rooms，客户端仍以 outline 为第一真值裁切 */
function recognizeFloorplanFast(options) {
  const opts = options && typeof options === 'object' ? options : {};
  return recognizeFloorplan(
    Object.assign({}, opts, {
      imagePath: opts.lightImagePath || opts.imagePath,
      systemPrompt: FAST_SYSTEM_PROMPT,
      hint: FAST_HINT,
      timeoutMs: Math.min(
        isFiniteNumber(opts.timeoutMs) && opts.timeoutMs > 0
          ? opts.timeoutMs
          : DEFAULT_TIMEOUT_MS,
        50000
      ),
    })
  ).then(function (res) {
    if (!res || !res.ok || !res.raw) {
      return res || failure('精简识别失败');
    }
    const info = outlineLib.normalizeOutline(res.raw.outline, res.raw.bounds);
    if (!info.valid) {
      return failure('精简识别未给出有效外轮廓', { raw: res.raw });
    }
    return {
      ok: true,
      stage: 'outline',
      fast: true,
      raw: res.raw,
      outline: info.points,
      bounds: info.bounds,
      outlineInfo: info,
      content: res.content,
      model: res.model,
    };
  });
}

/**
 * 两阶段识别：先定外轮廓多边形，再只在轮廓内分割房间。
 * 阶段 2 失败时降级为单阶段房间识别，并仍以阶段 1 的轮廓裁掉室外房间。
 * 返回 { ok, raw, outline, bounds, stage1, stage2, degraded, ... }；
 * raw 与 normalizeRawFloorplan 契约兼容。
 */
function recognizeFloorplanStaged(options) {
  const opts = options && typeof options === 'object' ? options : {};
  return runStageWithRetry(
    function (runOpts) {
      return recognizeOutline(Object.assign({}, opts, runOpts));
    },
    opts,
    'outline',
    '步骤 1/2：正在识别外墙轮廓…',
    '步骤 1/2：识别较慢，正在换轻量图重试…'
  )
    .then(function (stage1) {
      if (!stage1 || !stage1.ok) {
        const aborted = opts.abortSignal && opts.abortSignal.aborted;
        if (aborted) {
          return {
            ok: false,
            error: '识别已取消',
            fallback: 'manual',
            stage: 'outline',
            stage1: stage1 || null,
            stage2: null,
          };
        }
        notifyProgress(opts, 'fallback', 1, '轮廓识别超时，正在单次精简识别…');
        return recognizeFloorplanFast(opts).then(function (fast) {
          if (fast && fast.ok) {
            return {
              ok: true,
              raw: fast.raw,
              outline: fast.outline,
              bounds: fast.bounds,
              degraded: true,
              stage1: fast,
              stage2: null,
              primaryResult: fast,
            };
          }
          return {
            ok: false,
            error: (stage1 && stage1.error) || '外轮廓识别失败',
            fallback: 'manual',
            stage: 'outline',
            stage1: stage1 || null,
            stage2: null,
          };
        });
      }
      return runStageWithRetry(
        function (runOpts) {
          return recognizeRoomsInOutline(
            Object.assign({}, opts, runOpts, {
              outline: stage1.outline,
              bounds: stage1.bounds,
            })
          );
        },
        opts,
        'rooms',
        '步骤 2/2：轮廓已定，正在分割房间…',
        '步骤 2/2：分割较慢，正在换轻量图重试…'
      ).then(function (stage2) {
        if (stage2 && stage2.ok) {
          return {
            ok: true,
            raw: mergeStagedRaw(stage1, stage2.rooms, stage2.raw),
            outline: stage1.outline,
            bounds: stage1.bounds,
            degraded: false,
            stage1: stage1,
            stage2: stage2,
            primaryResult: stage1,
          };
        }
        notifyProgress(opts, 'fallback', 1, '轮廓已定，正在降级识别房间…');
        return recognizeFloorplan(
          Object.assign({}, opts, { timeoutMs: 45000 })
        ).then(function (fallbackRes) {
          if (!fallbackRes || !fallbackRes.ok) {
            return {
              ok: false,
              error:
                '内部分割失败：' +
                ((stage2 && stage2.error) || '未知错误'),
              fallback: 'manual',
              stage: 'rooms',
              stage1: stage1,
              stage2: stage2 || null,
              fallbackResult: fallbackRes || null,
            };
          }
          return {
            ok: true,
            raw: mergeStagedRaw(
              stage1,
              Array.isArray(fallbackRes.raw.rooms) ? fallbackRes.raw.rooms : [],
              fallbackRes.raw
            ),
            outline: stage1.outline,
            bounds: stage1.bounds,
            degraded: true,
            stage1: stage1,
            stage2: stage2 || null,
            fallbackResult: fallbackRes,
            primaryResult: stage1,
          };
        });
      });
    })
    .catch(function (err) {
      return {
        ok: false,
        error:
          '两阶段识别失败：' +
          sanitizeError(err && err.message ? err.message : '未知错误', opts.apiKey),
        fallback: 'manual',
        stage: 'unknown',
        stage1: null,
        stage2: null,
      };
    });
}

/* ==================== 异步任务模式（绕开网关 60s 限制） ==================== */
const ASYNC_POLL_INTERVAL_MS = 3000;
const ASYNC_SHORT_TIMEOUT_MS = 25000;
const ASYNC_DEFAULT_TOTAL_MS = 240000;
const ASYNC_MAX_POLL_FAILURES = 5;
const ASYNC_SYSTEM_PROMPT =
  '你是平面图识别助手。只输出一个 JSON 对象，不输出解释文字或 Markdown。' +
  '坐标原点在平面图左下角，x 向右、y 向上，单位米，数值保留 2 位小数。' +
  '第一步（先定外墙轮廓）：沿图纸最外侧粗黑实线外墙走一圈，输出闭合正交多边形 outline（逆时针顶点，4~12 个，首尾不重复）。' +
  '图纸标注的总宽/总深是最大外接框 bounds；外墙以外的缺角、凹口、退台必须让多边形真实拐进去，' +
  '逐级台阶的每一级转角都要单独列点，绝不能补成矩形或合并台阶；门洞、窗洞、室内隔墙、家具、尺寸线都不是外轮廓顶点。' +
  '第二步（只在轮廓内分割房间）：输出 rooms 矩形，每个房间必须完全落在 outline 内，绝不覆盖室外缺角；' +
  '轮廓内室内连续铺满，不留空隙，允许相邻房间略微重叠；小门廊、玄关、过道默认并入相邻主房间，总数约 6~10 个；' +
  '认不出用途的室内空间（电梯井、设备间、管井）也必须输出矩形覆盖，name 填 ""，不要编造名称。' +
  'name 只使用简短平实中文房间名（客厅、餐厅、厨房、卧室、主卧、次卧、卫生间、书房、阳台、玄关、电梯井、楼梯、储藏间），' +
  '严禁营销化形容词（如"仪式餐厅""宽奢客厅""静谧次卧"）。' +
  'JSON 契约：{"confidence":0~1,"outline":[{"x":0,"y":0}],' +
  '"bounds":{"width":0,"depth":0,"height":2.9},' +
  '"rooms":[{"id":"","name":"","x":0,"y":0,"width":0,"depth":0}],' +
  '"dimensionChain":{"x":[],"y":[]}}。';

function asyncUrl(endpoint, suffix) {
  const raw = String(endpoint || '').trim();
  const qIdx = raw.indexOf('?');
  const query = qIdx >= 0 ? raw.slice(qIdx) : '';
  let origin = (qIdx >= 0 ? raw.slice(0, qIdx) : raw).replace(/\/+$/, '');
  const marker = '/v1/chat/completions';
  if (origin.slice(-marker.length) === marker) {
    origin = origin.slice(0, -marker.length);
  }
  return origin + suffix + query;
}

function asyncRequest(opts, url, method, bodyText, timeoutMs) {
  return requestJson(bodyText || null, {
    endpoint: url,
    method: method,
    body: bodyText === undefined ? '' : bodyText,
    timeoutMs: timeoutMs || ASYNC_SHORT_TIMEOUT_MS,
    requestFn: opts.requestFn,
    abortSignal: method === 'DELETE' ? null : opts.abortSignal,
    onRequestTask: opts.onRequestTask,
  });
}

function parseAsyncResponse(response) {
  const data = normalizeResponse(response);
  if (
    data &&
    typeof data === 'object' &&
    ('task_id' in data || 'status' in data || 'result' in data)
  ) {
    return data;
  }
  if (isDirectStageObject(data)) return data;
  const content = extractContent(data);
  return parseJsonContent(content);
}

/** 异步识别：提交任务后立即返回，每 3 秒轮询一次，彻底绕开网关 60 秒硬限 */
function recognizeFloorplanAsync(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const endpoint = typeof opts.endpoint === 'string' ? opts.endpoint.trim() : '';
  const apiKey = typeof opts.apiKey === 'string' ? opts.apiKey : '';
  const imagePath = opts.imagePath;
  if (!endpoint) {
    return Promise.resolve(failure('识别服务暂不可用，请稍后重试或使用示例户型 / 手动录入'));
  }
  if (!imagePath) return Promise.resolve(failure('缺少平面图图片'));

  const totalTimeoutMs =
    isFiniteNumber(opts.totalTimeoutMs) && opts.totalTimeoutMs > 0
      ? opts.totalTimeoutMs
      : ASYNC_DEFAULT_TOTAL_MS;
  const startedAt = Date.now();
  const taskUrl = asyncUrl(endpoint, '/v1/tasks');
  let taskId = '';

  function cancelTask() {
    if (!taskId) return;
    const cancelUrl =
      asyncUrl(endpoint, '/v1/tasks/' + encodeURIComponent(taskId));
    asyncRequest(opts, cancelUrl, 'DELETE', '', 5000).catch(function () {});
  }

  function progress(message) {
    notifyProgress(opts, 'async', 1, message);
  }

  function submitTask(bodyText, attempts) {
    function retrySubmit(message) {
      if (attempts <= 1) return null;
      progress('连接波动，正在重新提交识别任务…');
      return new Promise(function (resolve) {
        setTimeout(resolve, 1000);
      }).then(function () {
        return submitTask(bodyText, attempts - 1);
      });
    }
    return asyncRequest(
      opts,
      taskUrl,
      'POST',
      bodyText,
      ASYNC_SHORT_TIMEOUT_MS
    ).then(
      function (response) {
        if (response && response.statusCode === 404) {
          // 线上服务尚未部署异步接口时，自动降级为同步两阶段链路
          return recognizeFloorplanStaged(opts).then(function (fallback) {
            return Object.assign({}, fallback, {
              mode: 'staged-fallback',
            });
          });
        }
        const parsed = parseAsyncResponse(response);
        if (!parsed || !parsed.task_id) {
          const retry = attempts > 1 && response && response.statusCode >= 500
            ? retrySubmit('服务暂时繁忙')
            : null;
          if (retry) return retry;
          throw new Error('识别服务未返回任务编号');
        }
        taskId = String(parsed.task_id);
        return taskId;
      },
      function (err) {
        const message = err && err.message ? err.message : '';
        if (/识别已取消/.test(message)) throw err;
        const retry = retrySubmit(message);
        if (retry) return retry;
        throw err;
      }
    );
  }

  const mainPromise = readImageAsDataUrl(imagePath)
    .then(function (dataUrl) {
      const imageUrl =
        dataUrl ||
        (typeof opts.imageUrl === 'string' && opts.imageUrl
          ? opts.imageUrl
          : String(imagePath));
      const body = {
        model: opts.model || DEFAULT_MODEL,
        temperature: isFiniteNumber(opts.temperature) ? opts.temperature : 0.1,
        messages: [
          { role: 'system', content: opts.systemPrompt || ASYNC_SYSTEM_PROMPT },
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text:
                  typeof opts.hint === 'string' && opts.hint
                    ? opts.hint
                    : '请识别这张平面图：先输出外墙多边形 outline，再在轮廓内输出 rooms。',
              },
              { type: 'image_url', image_url: { url: imageUrl } },
            ],
          },
        ],
      };
      const header = { 'Content-Type': 'application/json' };
      if (apiKey) header.Authorization = 'Bearer ' + apiKey;
      progress('已提交识别任务，正在识别外墙轮廓与房间…');
      return submitTask(JSON.stringify(body), 2);
    })
    .then(function (submitted) {
      if (typeof submitted !== 'string') return submitted;
      return poll();
    });

  let pollFailures = 0;

  function poll() {
    if (opts.abortSignal && opts.abortSignal.aborted) {
      throw new Error('识别已取消');
    }
    const elapsed = Date.now() - startedAt;
    if (elapsed >= totalTimeoutMs) {
      cancelTask();
      throw new Error('识别超时（已自动停止，耗时超过 ' + Math.round(totalTimeoutMs / 1000) + ' 秒）');
    }
    const pollUrl =
      asyncUrl(endpoint, '/v1/tasks/' + encodeURIComponent(taskId));
    return asyncRequest(opts, pollUrl, 'GET', '', ASYNC_SHORT_TIMEOUT_MS).then(
      function (response) {
        pollFailures = 0;
        if (response && response.statusCode >= 500) {
          return pollTransientError('服务暂时繁忙');
        }
        const parsed = parseAsyncResponse(response);
        const state = parsed && parsed.status;
        const seconds = Math.floor((Date.now() - startedAt) / 1000);
        if (state === 'done') {
          return {
            ok: true,
            raw: parseAsyncResponse(parsed.result),
            content: parsed.result,
            mode: 'async',
            elapsedSeconds: seconds,
          };
        }
        if (state === 'failed') {
          throw new Error(parsed.error || '识别服务处理失败');
        }
        if (state === 'cancelled') {
          throw new Error('识别已取消');
        }
        progress('正在识别外墙轮廓与房间…（已用 ' + seconds + ' 秒）');
        return new Promise(function (resolve) {
          setTimeout(resolve, ASYNC_POLL_INTERVAL_MS);
        }).then(poll);
      },
      function (err) {
        const message = err && err.message ? err.message : '';
        if (/识别已取消/.test(message)) throw err;
        return pollTransientError(message);
      }
    );
  }

  function pollTransientError(message) {
    if (opts.abortSignal && opts.abortSignal.aborted) {
      throw new Error('识别已取消');
    }
    if (Date.now() - startedAt >= totalTimeoutMs) {
      cancelTask();
      throw new Error('识别超时（已自动停止，耗时超过 ' + Math.round(totalTimeoutMs / 1000) + ' 秒）');
    }
    pollFailures += 1;
    if (pollFailures >= ASYNC_MAX_POLL_FAILURES) {
      cancelTask();
      throw new Error(
        '识别连接中断（' + (message || '请求超时') + '），已自动停止，可稍后重试'
      );
    }
    const seconds = Math.floor((Date.now() - startedAt) / 1000);
    progress('连接波动，正在重连…（已用 ' + seconds + ' 秒）');
    return new Promise(function (resolve) {
      setTimeout(resolve, Math.min(2000, 800 * pollFailures));
    }).then(poll);
  }

  return mainPromise.catch(function (err) {
    if (opts.abortSignal && opts.abortSignal.aborted) {
      cancelTask();
    }
    return failure(
      sanitizeError(err && err.message ? err.message : '识别失败', apiKey)
    );
  });
}

module.exports = {
  recognizeFloorplan,
  recognizeFloorplanAsync,
  recognizeFloorplanDual,
  recognizeOutline,
  recognizeRoomsInOutline,
  recognizeFloorplanFast,
  recognizeFloorplanStaged,
  extractContent,
  parseJsonContent,
  stripCodeFences,
  buildRequestBody,
  buildRoomsHint,
  DEFAULT_TIMEOUT_MS,
  PRIMARY_HINT,
  SECONDARY_HINT,
  OUTLINE_SYSTEM_PROMPT,
  OUTLINE_HINT,
  ROOMS_SYSTEM_PROMPT,
};
