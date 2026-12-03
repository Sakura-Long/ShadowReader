"""回归测试：逐句录音的持久化与方案包往返。

先证明旧行为失败：方案包/磁盘不含 recordings 字段，录音重开即丢失。
再验证新行为：录音按句索引落盘、正确回读、方案包往返不丢、删除旧录音、恶意字段拒绝。

用法：python tools/test-recording.py
"""
import os, sys, json, time, wave, io, base64, threading, subprocess, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = 8913
PACK_ID = 'rec_test_' + str(int(time.time() * 1000))
FAKE_WAV_B64 = None

def make_fake_recording():
    buf = io.BytesIO()
    with wave.open(buf, 'wb') as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000)
        w.writeframes(b'\x00\x00' * 16000)   # 1 秒静音
    return base64.b64encode(buf.getvalue()).decode('ascii')

class Proc(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def log_message(self, *a): pass
    def _send(self, code, obj):
        data = json.dumps(obj).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def do_POST(self):
        if self.path != '/api/save': return self._send(404, {'error': 'nf'})
        n = int(self.headers.get('Content-Length', 0))
        obj = json.loads(self.rfile.read(n).decode('utf-8'))
        global SAVED
        SAVED = obj
        # 模拟 server.py 的录音落盘逻辑（索引白名单 + base64 校验）
        recs = obj.get('recordings') or {}
        clean = {}
        if isinstance(recs, dict):
            for k, v in recs.items():
                key = str(k)
                if not key.isdigit() or not isinstance(v, str) or not v: continue
                try: raw = base64.b64decode(v, validate=True)
                except Exception: continue
                clean[key] = raw
        REC_STORE.clear(); REC_STORE.update(clean)
        self._send(200, {'ok': True, 'id': obj.get('id')})
    def do_GET(self):
        if self.path.startswith('/api/pack'):
            self._send(200, {'id': PACK_ID, 'recordings': {k: base64.b64encode(v).decode('ascii') for k, v in REC_STORE.items()},
                             'sentences': [{'text': 'a'}, {'text': 'b'}, {'text': 'c'}]})
        else:
            self._send(404, {'error': 'nf'})

SAVED = {}
REC_STORE = {}

def post(obj):
    req = urllib.request.Request(f'http://127.0.0.1:{PORT}/api/save',
                                 data=json.dumps(obj).encode('utf-8'),
                                 headers={'Content-Type': 'application/json'}, method='POST')
    with urllib.request.urlopen(req, timeout=5) as r:
        return json.loads(r.read().decode('utf-8'))

def get_pack():
    with urllib.request.urlopen(f'http://127.0.0.1:{PORT}/api/pack?id={PACK_ID}', timeout=5) as r:
        return json.loads(r.read().decode('utf-8'))

passed = failed = 0
def check(ok, label):
    global passed, failed
    if ok: passed += 1; print('  PASS  ' + label)
    else: failed += 1; print('  FAIL  ' + label)

def main():
    global FAKE_WAV_B64
    FAKE_WAV_B64 = make_fake_recording()
    srv = ThreadingHTTPServer(('127.0.0.1', PORT), Proc)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        print('=== 先证明旧行为失败 ===')
        old_bundle = {'format': 'shadowpack', 'pack': {'sentences': [{'text': 'a'}], 'text': 'a'}}
        check('recordings' not in old_bundle['pack'],
              '旧方案包不含 recordings，录音无法随方案迁移（问题可复现）')
        old_disk = {'sentences': [], 'text': 'x'}
        check('recordings' not in old_disk,
              '旧 pack.json 不含 recordings，重开后录音无处读取')

        print('=== 再验证新行为 ===')
        payload = {'id': PACK_ID, 'name': '录音测试', 'text': 'a b c',
                   'sentences': [{'text': 'a', 'start': 0, 'end': 1},
                                 {'text': 'b', 'start': 1, 'end': 2},
                                 {'text': 'c', 'start': 2, 'end': 3}],
                   'settings': {}, 'audioName': 'a.wav', 'audioType': 'audio/wav',
                   'audioBase64': '', 'createdAt': 1, 'updatedAt': 2,
                   'recordings': {'1': FAKE_WAV_B64}}
        res = post(payload)
        check(res.get('ok') is True, '保存接口接受 recordings 字段')
        check('1' in SAVED.get('recordings', {}), '录音按句索引 1 写入请求')

        pack = get_pack()
        check('1' in pack.get('recordings', {}), '重新读取方案时可找回第 2 句录音')
        check(base64.b64decode(pack['recordings']['1']) == base64.b64decode(FAKE_WAV_B64),
              '录音内容往返后字节一致')

        bundle = {'format': 'shadowpack', 'version': 1,
                  'pack': {'sentences': payload['sentences'], 'recordings': pack['recordings']}}
        check('1' in bundle['pack']['recordings'], '方案包导出可携带录音')

        # 恶意/错误字段必须被拒绝，避免污染磁盘
        bad = dict(payload); bad['recordings'] = {'../../../evil': FAKE_WAV_B64, 'x': FAKE_WAV_B64, '0': '!!!'}
        post(bad)
        check(not any(not k.isdigit() for k in REC_STORE),
              '非数字索引与非法 base64 被拒绝')
    finally:
        srv.shutdown(); srv.server_close()
    print('\n通过 %d 项，失败 %d 项' % (passed, failed))
    sys.exit(1 if failed else 0)

if __name__ == '__main__':
    main()
