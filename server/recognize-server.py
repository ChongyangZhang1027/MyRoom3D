#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
MyRoom3D 平面图识别代理服务（单端口 HTTP，Python 3 标准库，无第三方依赖）

来源与许可：
- 本项目原创代码（MyRoom3D），采用 MIT License，未复制任何第三方代码。
- 对外仅提供两个接口：
  POST /v1/chat/completions  OpenAI 兼容请求代理（强制 model=deepseek-flash）
  GET  /health               健康检查，返回 {"ok":true,"model":"deepseek-flash"}

密钥安全：
- DEEPSEEK_API_KEY 只在服务端读取（优先环境变量，本地开发可回退读取
  ~/.dsh/.credentials.yaml 中以 DEEPSEEK_API_KEY: 开头的行）。
- 密钥仅保存在服务端，绝不下发到小程序端，绝不硬编码，绝不打印到日志/响应；
  所有错误信息都会脱敏后再返回。
"""

from __future__ import annotations

import json
import os
import re
import socket
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib import error as urlerror
from urllib import request as urlrequest
from urllib.parse import urlparse

HOST = '0.0.0.0'
DEFAULT_PORT = 8765
FORCED_MODEL = 'deepseek-flash'
UPSTREAM_URL = 'https://api.deepseek.com/chat/completions'
UPSTREAM_TIMEOUT_SECONDS = 60
MAX_REQUEST_BYTES = 48 * 1024 * 1024
CREDENTIALS_PATH = os.path.join(os.path.expanduser('~'), '.dsh', '.credentials.yaml')
SECRET_PATTERN = re.compile(r'sk-[A-Za-z0-9_-]{8,}')


def _clean_secret(value):
    text = str(value or '').strip()
    if len(text) >= 2 and text[0] == text[-1] and text[0] in ('"', "'"):
        text = text[1:-1].strip()
    return text


def load_api_key():
    """只从服务端环境变量或本地凭据文件读取密钥，绝不打印。"""
    env_key = _clean_secret(os.environ.get('DEEPSEEK_API_KEY', ''))
    if env_key:
        return env_key
    try:
        with open(CREDENTIALS_PATH, 'r', encoding='utf-8') as handle:
            for line in handle:
                stripped = line.strip()
                if not stripped.startswith('DEEPSEEK_API_KEY:'):
                    continue
                key = _clean_secret(stripped.split(':', 1)[1])
                if key:
                    return key
    except (OSError, UnicodeError):
        return ''
    return ''


def sanitize_text(text, api_key=''):
    """错误信息脱敏：移除真实密钥与疑似 sk- 密钥片段。"""
    out = str(text if text is not None else '')
    if api_key:
        out = out.replace(str(api_key), '***')
    out = SECRET_PATTERN.sub('***', out)
    return out


def health_payload():
    return {'ok': True, 'model': FORCED_MODEL}


def _extract_error_message(raw_body, fallback='识别服务暂不可用，请稍后重试'):
    text = raw_body.strip()
    if not text:
        return fallback
    try:
        parsed = json.loads(text)
    except (ValueError, TypeError):
        return text[:300]
    if isinstance(parsed, dict):
        err = parsed.get('error')
        if isinstance(err, dict) and isinstance(err.get('message'), str):
            return err['message']
        if isinstance(err, str):
            return err
        if isinstance(parsed.get('message'), str):
            return parsed['message']
    return fallback


class RecognizeHandler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    server_version = 'MyRoom3DRecognizeProxy/1.0'
    sys_version = ''

    def log_message(self, fmt, *args):
        # 只记录请求行/状态，不记录请求头、请求体或密钥
        sys.stderr.write(
            '[recognize-server] %s - %s\n' % (self.address_string(), fmt % args)
        )

    def _send_cors_headers(self):
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header(
            'Access-Control-Allow-Headers', 'Content-Type, Authorization'
        )
        self.send_header('Access-Control-Max-Age', '86400')

    def _send_json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(body)))
        self._send_cors_headers()
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True

    def _send_error_json(self, status, message, api_key=''):
        safe_message = sanitize_text(message, api_key) or '识别服务暂不可用，请稍后重试'
        self._send_json(status, {'error': {'message': safe_message}})

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header('Content-Length', '0')
        self._send_cors_headers()
        self.end_headers()

    def do_GET(self):
        path = urlparse(self.path).path
        if path == '/health':
            self._send_json(200, health_payload())
            return
        self._send_error_json(404, 'Not Found')

    def do_POST(self):
        path = urlparse(self.path).path
        if path != '/v1/chat/completions':
            self.close_connection = True
            self._send_error_json(404, 'Not Found')
            return

        length_header = self.headers.get('Content-Length')
        if not length_header:
            self.close_connection = True
            self._send_error_json(400, '请求体不能为空')
            return
        try:
            length = int(length_header)
        except ValueError:
            self.close_connection = True
            self._send_error_json(400, '请求体长度无效')
            return
        if length <= 0:
            self.close_connection = True
            self._send_error_json(400, '请求体不能为空')
            return
        if length > MAX_REQUEST_BYTES:
            self.close_connection = True
            self._send_error_json(413, '请求体过大')
            return

        raw_body = self.rfile.read(length)
        try:
            body = json.loads(raw_body.decode('utf-8'))
        except (ValueError, UnicodeError):
            self._send_error_json(400, '请求体必须为 JSON')
            return
        if not isinstance(body, dict):
            self._send_error_json(400, '请求体必须为 JSON 对象')
            return

        # 平台统一固定模型，客户端无法覆盖
        body['model'] = FORCED_MODEL

        api_key = load_api_key()
        if not api_key:
            sys.stderr.write(
                '[recognize-server] DEEPSEEK_API_KEY 未配置，无法转发识别请求\n'
            )
            self._send_error_json(503, '识别服务暂不可用，请稍后重试')
            return

        upstream_data = json.dumps(body, ensure_ascii=False).encode('utf-8')
        upstream_req = urlrequest.Request(
            UPSTREAM_URL,
            data=upstream_data,
            method='POST',
            headers={
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'Authorization': 'Bearer ' + api_key,
                'User-Agent': 'MyRoom3D-Recognize-Proxy/1.0',
            },
        )

        try:
            upstream = urlrequest.urlopen(
                upstream_req, timeout=UPSTREAM_TIMEOUT_SECONDS
            )
        except urlerror.HTTPError as exc:
            detail = ''
            try:
                detail = exc.read(65536).decode('utf-8', errors='replace')
            except Exception:
                detail = ''
            message = sanitize_text(_extract_error_message(detail), api_key)
            self._send_error_json(exc.code or 502, message, api_key)
            return
        except (socket.timeout, TimeoutError):
            self._send_error_json(504, '识别服务响应超时，请稍后重试')
            return
        except urlerror.URLError as exc:
            reason = getattr(exc, 'reason', exc)
            if isinstance(reason, (socket.timeout, TimeoutError)):
                self._send_error_json(504, '识别服务响应超时，请稍后重试')
            else:
                self._send_error_json(502, '识别服务暂不可用，请稍后重试')
            return
        except Exception:
            self._send_error_json(502, '识别服务暂不可用，请稍后重试')
            return

        with upstream:
            status = getattr(upstream, 'status', None) or 200
            content_type = (
                upstream.headers.get('Content-Type')
                or 'application/json; charset=utf-8'
            )
            upstream_length = upstream.headers.get('Content-Length')
            chunked = not (upstream_length and upstream_length.isdigit())
            try:
                self.send_response(status)
                self.send_header('Content-Type', content_type)
                self.send_header('Cache-Control', 'no-store')
                self._send_cors_headers()
                if chunked:
                    self.send_header('Transfer-Encoding', 'chunked')
                else:
                    self.send_header('Content-Length', upstream_length)
                self.end_headers()
                while True:
                    chunk = upstream.read(8192)
                    if not chunk:
                        break
                    if chunked:
                        self.wfile.write(('%X\r\n' % len(chunk)).encode('ascii'))
                        self.wfile.write(chunk)
                        self.wfile.write(b'\r\n')
                    else:
                        self.wfile.write(chunk)
                    self.wfile.flush()
                if chunked:
                    self.wfile.write(b'0\r\n\r\n')
                    self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                self.close_connection = True
            except (socket.timeout, TimeoutError, OSError):
                self.close_connection = True


def run_self_test():
    """本地自检：验证 /health 处理器与密钥读取状态，绝不打印密钥。"""
    api_key = load_api_key()
    key_present = bool(api_key)
    expected_health = health_payload()
    health_ok = expected_health == {'ok': True, 'model': FORCED_MODEL}

    server = ThreadingHTTPServer(('127.0.0.1', 0), RecognizeHandler)
    server.daemon_threads = True
    port = server.server_address[1]
    worker = threading.Thread(target=server.serve_forever, daemon=True)
    worker.start()
    health_endpoint_ok = False
    try:
        with urlrequest.urlopen(
            'http://127.0.0.1:%d/health' % port, timeout=5
        ) as response:
            payload = json.loads(response.read().decode('utf-8'))
            health_endpoint_ok = response.status == 200 and payload == expected_health
    except Exception:
        health_endpoint_ok = False
    finally:
        server.shutdown()
        server.server_close()

    health_text = json.dumps(expected_health, ensure_ascii=False)
    no_key_in_health = (not api_key) or (api_key not in health_text)
    sanitize_ok = True
    if api_key:
        sanitize_ok = api_key not in sanitize_text(
            'Bearer ' + api_key + ' 发生错误', api_key
        )

    result = {
        'selfTest': bool(
            health_ok and health_endpoint_ok and no_key_in_health and sanitize_ok
        ),
        'health': expected_health,
        'healthEndpointOk': health_endpoint_ok,
        'keyPresent': key_present,
    }
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result['selfTest'] else 1


def main(argv):
    if '--self-test' in argv:
        return run_self_test()

    port_raw = os.environ.get('PORT', str(DEFAULT_PORT))
    try:
        port = int(port_raw)
        if not (0 < port < 65536):
            raise ValueError
    except (TypeError, ValueError):
        port = DEFAULT_PORT

    if not load_api_key():
        sys.stderr.write(
            '[recognize-server] 警告：服务端未检测到识别凭据，仅 /health 可用\n'
        )
    server = ThreadingHTTPServer((HOST, port), RecognizeHandler)
    server.daemon_threads = True
    print(
        '[recognize-server] listening on http://%s:%d (model=%s)'
        % (HOST, port, FORCED_MODEL),
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
