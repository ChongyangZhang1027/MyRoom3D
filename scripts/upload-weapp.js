/**
 * 使用 miniprogram-ci 上传微信体验版。
 * 私钥通过环境变量 WEAPP_UPLOAD_KEY 注入，仅写入 runner 临时文件并在结束时删除，
 * 绝不写入代码仓库、日志或持久化目录。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const ci = require('miniprogram-ci');

const APPID = 'wx299adbce445191df';

function resolveVersion() {
  const tag = process.env.GITHUB_REF_NAME || '';
  const m = tag.match(/^v(\d+\.\d+\.\d+)/);
  if (m) return m[1];
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
  ].join('');
  return '1.0.' + stamp;
}

async function main() {
  let key = (process.env.WEAPP_UPLOAD_KEY || '').trim();
  if (!key && process.env.WEAPP_LOCAL_KEY_PATH) {
    key = fs.readFileSync(process.env.WEAPP_LOCAL_KEY_PATH, 'utf8').trim();
  }
  if (!key) {
    console.error('缺少 WEAPP_UPLOAD_KEY 或 WEAPP_LOCAL_KEY_PATH');
    process.exit(1);
  }

  const keyPath = path.join(os.tmpdir(), 'weapp-upload-key.pem');
  fs.writeFileSync(keyPath, key + '\n', { mode: 0o600 });

  try {
    const version = resolveVersion();
    const desc = (process.env.GITHUB_EVENT_HEAD_COMMIT_MESSAGE || 'CI 自动上传体验版')
      .split('\n')[0]
      .slice(0, 90);

    const project = new ci.Project({
      appid: APPID,
      type: 'miniProgram',
      projectPath: process.cwd(),
      privateKeyPath: keyPath,
      ignores: [
        'node_modules/**/*',
        '.git/**/*',
        '.github/**/*',
        '.workbuddy/**/*',
        'tests/**/*',
        'scripts/**/*',
      ],
    });

    const result = await ci.upload({
      project,
      version,
      desc,
      robot: 1,
      setting: {
        es6: true,
        minify: true,
        postcss: true,
        urlCheck: true,
      },
    });

    console.log('体验版上传成功: version=' + version + ' appid=' + APPID);
    console.log('upload result:', JSON.stringify(result || {}));
  } finally {
    try {
      fs.unlinkSync(keyPath);
    } catch (e) {
      // ignore
    }
  }
}

main().catch(function (err) {
  console.error('体验版上传失败:', err && err.message ? err.message : err);
  process.exit(1);
});
