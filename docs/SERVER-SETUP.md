# 平面图识别服务端部署说明（开发者一次性配置）

## 结论先行

- **普通终端用户无需配置任何内容**：小程序里没有服务地址、模型或密钥输入项，打开即可上传平面图识别，或直接使用「载入示例户型 / 手动录入」。
- **API Key 只保存在服务端**，不写入小程序代码、不写入 `utils/app-config.js`、不下发到客户端。

## 1. 部署服务端（单端口 HTTP）

`server/recognize-server.py` 仅依赖 Python 3 标准库，监听 `0.0.0.0:$PORT`（默认 `8765`）：

```bash
# 推荐：通过环境变量注入密钥（不要在命令行历史或代码里硬编码）
export DEEPSEEK_API_KEY=<你的服务端密钥>
PORT=8765 python3 server/recognize-server.py

# 本地开发也可不设置环境变量，脚本会回退读取
# ~/.dsh/.credentials.yaml 中以 DEEPSEEK_API_KEY: 开头的行（仅服务端本机可见）
```

接口：

- `GET /health` → `{"ok":true,"model":"deepseek-flash"}`
- `POST /v1/chat/completions` → 转发到 DeepSeek，强制 `model=deepseek-flash`

生产环境请部署在支持 HTTPS 的服务器/反代后，对外只暴露这一个端口；公网使用时建议由平台侧统一控制访问频率与额度。

## 2. 填写平台服务地址

服务端部署完成后，由开发者修改 `utils/app-config.js`：

```js
const APP_CONFIG = {
  recognizeEndpoint: 'https://你的域名/v1/chat/completions',
  recognizeModel: 'deepseek-flash',
};
```

- 未部署前保持 `recognizeEndpoint: ''` 即可。
- 这里**只能填服务地址，绝不能填 API Key**。
- 本地调试可临时指向 `http://127.0.0.1:8765/v1/chat/completions`，但微信小程序真机/线上要求 HTTPS。

## 3. 配置微信小程序合法域名

在微信公众平台 → 开发管理 → 开发设置 → 服务器域名中，把服务端域名（如 `https://你的域名`）加入 **request 合法域名**。小程序以 base64 随请求体上传图片，只需配置 request 合法域名。

## 4. 降级与兜底

- `recognizeEndpoint` 为空或服务端不可用（网络失败、超时、未配置服务端密钥等）时，页面会提示：
  「**识别服务暂不可用，可使用「载入示例户型」或手动录入继续**」。
- 用户无需配置任何服务或输入密钥，可直接载入示例户型或手动录入，继续完成房间修正、几何校验、版本保存与「载入到主场景」。

## 4.1 当前线上识别服务（已部署）

- 服务地址已写入 `utils/app-config.js` 的 `recognizeEndpoint`：
  `https://furniture-size-helper-79862.app.workbuddy.host/v1/chat/completions?sharecode=DWX3YEMRUJ`
- 域名：`furniture-size-helper-79862.app.workbuddy.host`，需加入微信小程序后台「开发管理 → 开发设置 → 服务器域名 → request 合法域名」。
- 密钥仅存在于服务端运行环境，小程序端与仓库均无密钥。
- 服务域名带 `sharecode` 访问凭证，直接去掉该参数会返回 403。

## 5. 自检

```bash
python -m py_compile server/recognize-server.py
python server/recognize-server.py --self-test   # 只输出健康检查与 keyPresent，不打印密钥
node --test tests/*.test.js
```
