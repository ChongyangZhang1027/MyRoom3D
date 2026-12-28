'use strict';

/**
 * 小程序端全局配置（纯 CommonJS，不依赖 Node 内置模块，不含任何密钥）。
 *
 * recognizeEndpoint：平台服务端识别接口地址。部署 server/recognize-server.py 后，
 * 由开发者在部署时填入完整的平台服务地址（例如
 * https://你的域名/v1/chat/completions）。服务端未部署前保持为空字符串，
 * 识别会自动降级为示例户型 / 手动录入，普通用户无需做任何配置。
 *
 * 安全要求：该字段只能填写平台服务端地址，绝对禁止写入任何 API Key / 密钥；
 * API Key 仅保存在服务端环境变量中，小程序端永远不接触密钥。
 */
const APP_CONFIG = {
  // 平台统一提供的识别服务地址（仅服务地址，绝不含任何密钥）
  recognizeEndpoint: 'https://furniture-size-helper-79862.app.workbuddy.host/v1/chat/completions?sharecode=DWX3YEMRUJ',
  recognizeModel: 'deepseek-flash',
};

function getRecognizeEndpoint() {
  return typeof APP_CONFIG.recognizeEndpoint === 'string'
    ? APP_CONFIG.recognizeEndpoint.trim()
    : '';
}

module.exports = {
  APP_CONFIG,
  getRecognizeEndpoint,
};
