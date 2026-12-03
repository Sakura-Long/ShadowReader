"""回归测试：/api/asr 代理链路。

用临时假服务验证：
1. 桌面服务把 16k WAV 正确转发到 ASR 接口并回传文本；
2. 空音频被拒绝；
3. ASR 服务未启动时返回可读的启动指引。

假服务用 8902 端口，通过 SHADOW_ASR_URL 环境变量注入，避免与真实
SenseVoice 服务（8001）冲突——这样即使本机 ASR 正在跑也能测。

用法：python tools/test-asr-proxy.py
"""
import os, sys, json, time, wave, io, base64, threading, subprocess
import urllib.request, urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FAKE_ASR_PORT = 8902


class FakeASR(BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0)
        body = self.rfile.read(n)
        if self.path.startswith('/asr') and body[:4] == b'RIFF':
            out = json.dumps({'text': 'Hello world.'}).encode()
            self.send_response(200)
        else:
            out = json.dumps({'error': 'bad request'}).encode()
            self.send_response(400)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def log_message(self, *args):
        pass


def wav_b64():
    buf = io.BytesIO()
    with wave.open(buf, 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(b'\x00\x00' * 1600)
    return base64.b64encode(buf.getvalue()).decode()


def call(payload):
    req = urllib.request.Request(
        'http://127.0.0.1:8901/api/asr',
        data=json.dumps(payload).encode(),
        headers={'Content-Type': 'application/json'}, method='POST')
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())


def spawn_server():
    env = dict(os.environ)
    env['SHADOW_ASR_URL'] = 'http://127.0.0.1:%d/asr?rate=16000' % FAKE_ASR_PORT
    return subprocess.Popen(
        [sys.executable, 'server.py', '8901', '--no-browser'], cwd=ROOT,
        env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def main():
    srv = ThreadingHTTPServer(('127.0.0.1', FAKE_ASR_PORT), FakeASR)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    proc = spawn_server()
    try:
        time.sleep(0.8)
        code, res = call({'wavBase64': wav_b64()})
        assert code == 200 and res.get('text') == 'Hello world.', (code, res)
        print('  PASS  代理转发 WAV 并回传识别文本')

        code, res = call({'wavBase64': ''})
        assert code == 400 and '空音频' in res.get('error', ''), (code, res)
        print('  PASS  空音频被拒绝')
    finally:
        proc.terminate()
        proc.wait(timeout=5)

    # 服务未启动的降级提示：先关假服务，再用一个必然无监听的端口
    srv.shutdown()
    srv.server_close()
    env = dict(os.environ)
    env['SHADOW_ASR_URL'] = 'http://127.0.0.1:8903/asr?rate=16000'
    proc = subprocess.Popen(
        [sys.executable, 'server.py', '8901', '--no-browser'], cwd=ROOT,
        env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        time.sleep(0.8)
        code, res = call({'wavBase64': wav_b64()})
        assert code == 503 and '5-启动ASR服务.bat' in res.get('error', ''), (code, res)
        print('  PASS  ASR 未启动时给出明确启动指引')
    finally:
        proc.terminate()
        proc.wait(timeout=5)
    print('\n全部 3 项通过')


if __name__ == '__main__':
    main()
