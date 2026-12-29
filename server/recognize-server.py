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
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib import error as urlerror
from urllib import request as urlrequest
from urllib.parse import urlparse

HOST = '0.0.0.0'
DEFAULT_PORT = 8765
FORCED_MODEL = 'deepseek-flash'
UPSTREAM_URL = 'https://api.deepseek.com/chat/completions'
UPSTREAM_TIMEOUT_SECONDS = 60
ASYNC_UPSTREAM_TIMEOUT_SECONDS = 240
TASK_TTL_SECONDS = 600
MAX_TASKS = 64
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


TASKS = {}
TASKS_LOCK = threading.Lock()


def _purge_tasks_locked(now):
    """清理过期任务，避免内存无界增长。"""
    expired = [
        tid for tid, task in TASKS.items()
        if now - task['created_at'] > TASK_TTL_SECONDS
    ]
    for tid in expired:
        TASKS.pop(tid, None)


def _call_upstream(body, api_key, timeout):
    """调用 DeepSeek 上游，返回 (status_code, parsed_json_or_none, error_message)。"""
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
        upstream = urlrequest.urlopen(upstream_req, timeout=timeout)
    except urlerror.HTTPError as exc:
        detail = ''
        try:
            detail = exc.read(65536).decode('utf-8', errors='replace')
        except Exception:
            detail = ''
        return exc.code or 502, None, sanitize_text(
            _extract_error_message(detail), api_key
        )
    except (socket.timeout, TimeoutError):
        return 504, None, '识别服务响应超时，请稍后重试'
    except urlerror.URLError as exc:
        reason = getattr(exc, 'reason', exc)
        if isinstance(reason, (socket.timeout, TimeoutError)):
            return 504, None, '识别服务响应超时，请稍后重试'
        return 502, None, '识别服务暂不可用，请稍后重试'
    except Exception:
        return 502, None, '识别服务暂不可用，请稍后重试'

    with upstream:
        raw = upstream.read()
        status = getattr(upstream, 'status', None) or 200
        try:
            return status, json.loads(raw.decode('utf-8')), None
        except (ValueError, UnicodeError):
            return 502, None, '识别服务返回格式异常'


def _run_async_task(task_id, body, api_key):
    with TASKS_LOCK:
        task = TASKS.get(task_id)
        if not task:
            return
        cancel_event = task['cancel']
    status, result, error = _call_upstream(
        body, api_key, ASYNC_UPSTREAM_TIMEOUT_SECONDS
    )
    with TASKS_LOCK:
        current = TASKS.get(task_id)
        if not current:
            return
        if cancel_event.is_set() or current['status'] == 'cancelled':
            current['status'] = 'cancelled'
            current['error'] = '已取消识别'
            current['result'] = None
        elif error or status < 200 or status >= 300:
            current['status'] = 'failed'
            current['error'] = sanitize_text(error or '识别服务暂不可用', api_key)
            current['result'] = None
        else:
            current['status'] = 'done'
            current['result'] = result
            current['error'] = None
        current['finished_at'] = time.time()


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
        if path.startswith('/v1/tasks/'):
            task_id = path.split('/', 3)[-1].strip()
            with TASKS_LOCK:
                _purge_tasks_locked(time.time())
                task = TASKS.get(task_id)
                if not task:
                    self._send_error_json(404, '任务不存在或已过期')
                    return
                payload = {
                    'task_id': task_id,
                    'status': task['status'],
                    'elapsed_s': round(time.time() - task['created_at'], 1),
                }
                if task['status'] == 'done':
                    payload['result'] = task['result']
                elif task['status'] == 'failed':
                    payload['error'] = task['error']
                elif task['status'] == 'cancelled':
                    payload['error'] = task['error'] or '已取消识别'
            self._send_json(200, payload)
            return
        self._send_error_json(404, 'Not Found')

    def do_DELETE(self):
        path = urlparse(self.path).path
        if path.startswith('/v1/tasks/'):
            task_id = path.split('/', 3)[-1].strip()
            with TASKS_LOCK:
                task = TASKS.get(task_id)
                if not task:
                    self._send_error_json(404, '任务不存在或已过期')
                    return
                task['cancel'].set()
                if task['status'] == 'pending':
                    task['status'] = 'cancelled'
                    task['error'] = '已取消识别'
            self._send_json(200, {'task_id': task_id, 'status': 'cancelled'})
            return
        self._send_error_json(404, 'Not Found')

    def do_POST(self):
        path = urlparse(self.path).path
        is_sync = path == '/v1/chat/completions'
        is_async = path == '/v1/tasks'
        if not (is_sync or is_async):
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

        if is_async:
            task_id = uuid.uuid4().hex
            with TASKS_LOCK:
                _purge_tasks_locked(time.time())
                if len(TASKS) >= MAX_TASKS:
                    self._send_error_json(503, '识别任务繁忙，请稍后重试')
                    return
                TASKS[task_id] = {
                    'status': 'pending',
                    'created_at': time.time(),
                    'finished_at': None,
                    'result': None,
                    'error': None,
                    'cancel': threading.Event(),
                }
            worker = threading.Thread(
                target=_run_async_task, args=(task_id, body, api_key), daemon=True
            )
            worker.start()
            self._send_json(202, {'task_id': task_id, 'status': 'pending'})
            return

        status, result, error = _call_upstream(
            body, api_key, UPSTREAM_TIMEOUT_SECONDS
        )
        if error or result is None:
            self._send_error_json(status, error or '识别服务暂不可用', api_key)
            return
        self._send_json(status, result)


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

    health_text = json.dumps(expected_health, ensure_ascii=False)
    no_key_in_health = (not api_key) or (api_key not in health_text)
    sanitize_ok = True
    if api_key:
        sanitize_ok = api_key not in sanitize_text(
            'Bearer ' + api_key + ' 发生错误', api_key
        )

    async_ok = False
    fake_id = ''
    try:
        fake_id = 'selftest-' + uuid.uuid4().hex[:8]
        with TASKS_LOCK:
            TASKS[fake_id] = {
                'status': 'pending',
                'created_at': time.time(),
                'finished_at': None,
                'result': None,
                'error': None,
                'cancel': threading.Event(),
            }
        with urlrequest.urlopen(
            'http://127.0.0.1:%d/v1/tasks/%s' % (port, fake_id), timeout=5
        ) as response:
            payload = json.loads(response.read().decode('utf-8'))
            pending_ok = response.status == 200 and payload['status'] == 'pending'
        cancel_req = urlrequest.Request(
            'http://127.0.0.1:%d/v1/tasks/%s' % (port, fake_id), method='DELETE'
        )
        with urlrequest.urlopen(cancel_req, timeout=5) as response:
            cancelled_ok = response.status == 200
        with urlrequest.urlopen(
            'http://127.0.0.1:%d/v1/tasks/%s' % (port, fake_id), timeout=5
        ) as response:
            payload = json.loads(response.read().decode('utf-8'))
            status_ok = payload['status'] == 'cancelled'
        async_ok = pending_ok and cancelled_ok and status_ok
    except Exception as exc:
        sys.stderr.write(
            '[recognize-server] async self-test failed: %s %s\n'
            % (type(exc).__name__, getattr(exc, 'reason', ''))
        )
        async_ok = False
    finally:
        server.shutdown()
        server.server_close()
        with TASKS_LOCK:
            TASKS.pop(fake_id, None)

    result = {
        'selfTest': bool(
            health_ok and health_endpoint_ok and no_key_in_health
            and sanitize_ok and async_ok
        ),
        'health': expected_health,
        'healthEndpointOk': health_endpoint_ok,
        'asyncTaskOk': async_ok,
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
