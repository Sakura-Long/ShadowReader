# -*- coding: utf-8 -*-
"""
逐句跟读 · 本地落盘服务
- 静态托管 index.html
- /api/packs  列出方案
- /api/pack?id=  取单个方案（含文稿/时间轴/设置）
- /api/audio?id=  取音频（支持 Range，便于拖动播放）
- /api/save  保存方案（JSON：id/name/audioName/audioType/audioBase64/text/sentences/settings）
- /api/delete?id=  删除方案
- /api/settings   读写外观设置（主题/背景图/透明度）
方案真实存放在本文件同级的「方案库」文件夹，每个方案一个子目录。
"""
import os, sys, json, re, base64, shutil, mimetypes, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

BASE = os.path.dirname(os.path.abspath(__file__))
PACK_ROOT = os.path.join(BASE, '方案库')
SETTING_DIR = os.path.join(BASE, '设置')
SETTINGS_FILE = os.path.join(SETTING_DIR, 'ui-settings.json')
os.makedirs(PACK_ROOT, exist_ok=True)
os.makedirs(SETTING_DIR, exist_ok=True)
META = 'pack.json'
DEFAULT_SETTINGS = {
    'mode': 'dark', 'bgOpacity': 18, 'bgImage': None,
    'bgAutoColor': False, 'accent': None,
}

def safe_id(s):
    s = re.sub(r'[^A-Za-z0-9_-]', '_', str(s or ''))[:80]
    return s or 'unnamed'

def pack_dir(pid):
    return os.path.join(PACK_ROOT, safe_id(pid))

def write_json(path, obj):
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)

def read_json(path):
    with open(path, 'r', encoding='utf-8') as f:
        return json.load(f)

def load_settings():
    try:
        return dict(DEFAULT_SETTINGS, **read_json(SETTINGS_FILE))
    except Exception:
        return dict(DEFAULT_SETTINGS)

def list_packs():
    out = []
    try:
        names = os.listdir(PACK_ROOT)
    except OSError:
        return out
    for name in names:
        d = os.path.join(PACK_ROOT, name)
        if not os.path.isdir(d):
            continue
        try:
            m = read_json(os.path.join(d, META))
        except Exception:
            continue
        audio = m.get('audioFile', '')
        ap = os.path.join(d, audio) if audio else ''
        out.append({
            'id': m.get('id', name), 'name': m.get('name', name),
            'audioName': m.get('audioName', ''),
            'audioSize': os.path.getsize(ap) if ap and os.path.exists(ap) else 0,
            'sentences': m.get('sentences', []),
            'createdAt': m.get('createdAt', 0), 'updatedAt': m.get('updatedAt', 0),
        })
    out.sort(key=lambda x: x.get('updatedAt', 0), reverse=True)
    return out

def find_pack(pid):
    d = pack_dir(pid)
    mp = os.path.join(d, META)
    if not os.path.exists(mp):
        return None, None
    return d, read_json(mp)

# ---------- 本机 ASR 服务：探活 + 自动拉起 ----------
# 用户诉求：点了「ASR 精确对齐」若识别服务没开，不该直接不响应，应自动把它拉起来。
# 配置项（环境变量，缺省用本机已知路径）：
#   SHADOW_ASR_URL        ASR 服务地址（默认 http://127.0.0.1:8001/asr?rate=16000）
#   SHADOW_ASR_HOME       asr_server.py 所在目录（默认 E:/AI_Agent/06_XiaoZhiVoice）
#   SHADOW_ASR_PY         ASR 专用 python.exe（默认 E:/AI-Voice/.../python.exe）
#   SHADOW_ASR_AUTOSTART  设为 0 可关闭自动拉起（默认开启）
ASR_URL = os.environ.get('SHADOW_ASR_URL', 'http://127.0.0.1:8001/asr?rate=16000')
ASR_HEALTH_URL = ASR_URL.split('/asr')[0] + '/health'
ASR_HOME = os.environ.get('SHADOW_ASR_HOME', r'E:/AI_Agent/06_XiaoZhiVoice')
ASR_PY = os.environ.get('SHADOW_ASR_PY',
                        r'E:/AI-Voice/tonhub-CosyVoiceApp3/cosyvoice3/python.exe')
ASR_AUTOSTART = os.environ.get('SHADOW_ASR_AUTOSTART', '1') != '0'
try:
    ASR_IDLE = int(os.environ.get('SHADOW_ASR_IDLE', '120') or 0)
except ValueError:
    ASR_IDLE = 120        # 空闲多少秒后回收自拉起的 ASR；0 表示永不回收
_asr_proc = None          # 本进程拉起的 ASR 子进程（避免重复启动）
_asr_lock = None          # 延迟创建，避免 import 阶段依赖 threading
_asr_last_used = 0.0      # 最近一次成功识别的时间戳（空闲回收计时基准）
_asr_inflight = 0         # 正在处理的识别请求数（>0 时禁止回收）
_asr_reaper = None        # 空闲回收线程（只启动一次）

def _asr_alive(timeout=1.5):
    """探活：健康检查返回 ok 即为就绪。"""
    import urllib.request, urllib.error
    try:
        with urllib.request.urlopen(ASR_HEALTH_URL, timeout=timeout) as r:
            return b'ok' in r.read().lower()
    except Exception:
        return False

def _asr_touch():
    """每次成功识别都刷新空闲计时，保证对齐任务进行中不会被回收。"""
    global _asr_last_used
    _asr_last_used = time.time()

def _asr_begin():
    """识别请求开始：标记进行中并刷新计时（长音频识别可能持续很久）。"""
    global _asr_inflight
    _asr_inflight += 1
    _asr_touch()

def _asr_end():
    """识别请求结束：解除进行中标记，空闲计时从此刻重新起算。"""
    global _asr_inflight
    _asr_inflight = max(0, _asr_inflight - 1)
    _asr_touch()

def _asr_reap_loop():
    """空闲回收：只终止「本进程自己拉起」的 ASR，绝不碰用户自己开的服务。

    SenseVoice 常驻约 1.5GB 内存 + 1.5GB 显存，长期挂着对同时跑 TTS 的机器不友好，
    因此空闲超过 ASR_IDLE 秒就把自拉起的子进程收掉；下次点对齐会再次自动拉起。
    """
    global _asr_proc
    interval = 5.0 if ASR_IDLE < 60 else (10.0 if ASR_IDLE < 300 else 20.0)
    while True:
        time.sleep(interval)
        if ASR_IDLE <= 0:
            continue
        p = _asr_proc
        if p is None:
            continue
        if _asr_inflight > 0:      # 有识别请求在跑，绝不能杀
            continue
        if time.time() - _asr_last_used < ASR_IDLE:
            continue
        # 二次复查：避免刚判定完就有新请求进来
        if _asr_inflight > 0 or time.time() - _asr_last_used < ASR_IDLE:
            continue
        try:
            if p.poll() is None:
                p.terminate()
                try:
                    p.wait(timeout=8)
                except Exception:
                    p.kill()
        except Exception:
            pass
        _asr_proc = None

def _start_asr_reaper():
    """按需启动回收线程（守护线程，不阻塞服务退出）。"""
    global _asr_reaper
    if ASR_IDLE <= 0 or _asr_reaper is not None:
        return
    import threading
    t = threading.Thread(target=_asr_reap_loop, name='asr-idle-reaper', daemon=True)
    t.start()
    _asr_reaper = t

def _asr_spawn():
    """启动本机 ASR 服务（脱离本进程生命周期，但记录句柄便于复用）。"""
    global _asr_proc
    import subprocess
    script = os.path.join(ASR_HOME, 'asr_server.py')
    if not os.path.isfile(script):
        raise RuntimeError('未找到 ASR 启动脚本：%s（可用 SHADOW_ASR_HOME 指定）' % script)
    if not os.path.isfile(ASR_PY):
        raise RuntimeError('未找到 ASR 专用 Python：%s（可用 SHADOW_ASR_PY 指定）' % ASR_PY)
    env = dict(os.environ)
    env['PYTHONIOENCODING'] = 'utf-8'
    # CREATE_NO_WINDOW：后台静默启动，不弹黑框；输出丢弃，避免管道写满阻塞
    flags = 0x08000000 if os.name == 'nt' else 0
    _asr_proc = subprocess.Popen(
        [ASR_PY, script], cwd=ASR_HOME, env=env,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        creationflags=flags)
    _asr_touch()
    _start_asr_reaper()

def ensure_asr_ready(max_wait=90):
    """确保 ASR 服务可用：已就绪直接返回；否则拉起并轮询等待。
    返回 (ok, message)。"""
    global _asr_lock
    if _asr_alive():
        return True, 'ready'
    if not ASR_AUTOSTART:
        return False, '本机 ASR 服务未运行，且已禁用自动拉起（SHADOW_ASR_AUTOSTART=0）'
    if _asr_lock is None:
        import threading
        _asr_lock = threading.Lock()
    with _asr_lock:
        # 双检：并发请求只拉起一次
        if _asr_alive():
            return True, 'ready'
        try:
            _asr_spawn()
        except Exception as e:
            return False, '自动启动 ASR 服务失败：%s' % e
        # 轮询就绪（首次加载模型约 10s，留足余量）
        deadline = time.time() + max_wait
        while time.time() < deadline:
            if _asr_alive(timeout=1.0):
                _asr_touch()
                return True, 'started'
            _asr_touch()   # 启动中同样算"忙"，避免空闲回收在加载模型时误杀
            time.sleep(0.5)
        return False, 'ASR 服务已启动但 %d 秒内未就绪，请查看 asr_server.log' % max_wait

class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *args):
        pass

    def _send(self, code, body, ctype='application/octet-stream', extra=None, cache=False):
        if isinstance(body, str):
            body = body.encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        if not cache:
            self.send_header('Cache-Control', 'no-store')
        if extra:
            for k, v in extra.items():
                self.send_header(k, v)
        self.end_headers()
        if self.command != 'HEAD':
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj, ensure_ascii=False), 'application/json; charset=utf-8')

    def _body(self):
        n = int(self.headers.get('Content-Length') or 0)
        return self.rfile.read(n) if n else b''

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        u = urlparse(self.path)
        path, q = u.path, parse_qs(u.query)
        if path == '/api/settings':
            return self._json(load_settings())
        if path == '/api/packs':
            return self._json({'packs': list_packs()})
        if path == '/api/pack':
            pid = (q.get('id') or [''])[0]
            d, m = find_pack(pid)
            if not m:
                return self._json({'error': '方案不存在'}, 404)
            return self._json(m)
        if path == '/api/audio':
            pid = (q.get('id') or [''])[0]
            d, m = find_pack(pid)
            if not m:
                return self._json({'error': '方案不存在'}, 404)
            ap = os.path.join(d, m.get('audioFile', ''))
            if not os.path.exists(ap):
                return self._json({'error': '音频文件缺失'}, 404)
            ctype = m.get('audioType') or mimetypes.guess_type(ap)[0] or 'audio/mpeg'
            size = os.path.getsize(ap)
            rng = self.headers.get('Range')
            if rng:
                mm = re.match(r'bytes=(\d+)-(\d*)', rng)
                if mm:
                    start = int(mm.group(1))
                    end = int(mm.group(2)) if mm.group(2) else size - 1
                    end = min(end, size - 1)
                    if start > end:
                        self._send(416, b'', extra={'Content-Range': 'bytes */%d' % size})
                        return
                    length = end - start + 1
                    with open(ap, 'rb') as f:
                        f.seek(start)
                        data = f.read(length)
                    self._send(206, data, ctype,
                               {'Accept-Ranges': 'bytes',
                                'Content-Range': 'bytes %d-%d/%d' % (start, end, size)},
                               cache=True)
                    return
            with open(ap, 'rb') as f:
                data = f.read()
            self._send(200, data, ctype, {'Accept-Ranges': 'bytes'}, cache=True)
            return
        # 静态文件
        rel = path.lstrip('/') or 'index.html'
        rel = rel.replace('\\', '/')
        if '..' in rel.split('/'):
            return self._send(403, 'Forbidden', 'text/plain; charset=utf-8')
        fp = os.path.join(BASE, rel.replace('/', os.sep))
        if not os.path.isfile(fp):
            return self._send(404, 'Not Found', 'text/plain; charset=utf-8')
        ctype = mimetypes.guess_type(fp)[0] or 'application/octet-stream'
        if ctype.startswith('text/') or ctype in ('application/javascript',):
            ctype += '; charset=utf-8'
        with open(fp, 'rb') as f:
            data = f.read()
        self._send(200, data, ctype, cache=('index.html' not in rel))

    def do_POST(self):
        u = urlparse(self.path)
        if u.path == '/api/settings':
            try:
                obj = json.loads(self._body().decode('utf-8'))
                if not isinstance(obj, dict):
                    raise ValueError('设置必须是 JSON 对象')
                clean = {k: obj.get(k, v) for k, v in DEFAULT_SETTINGS.items()}
                clean['mode'] = clean['mode'] if clean['mode'] in ('dark','light','system') else 'dark'
                clean['bgOpacity'] = max(2, min(100, int(clean['bgOpacity'] or 18)))
                clean['bgAutoColor'] = bool(clean['bgAutoColor'])
                write_json(SETTINGS_FILE, clean)
            except Exception as e:
                return self._json({'error': '保存设置失败: %s' % e}, 400)
            return self._json({'ok': True})
        if u.path == '/api/asr':
            # 代理到本机 SenseVoice 服务；音频已由前端重采样为 16k 单声道 WAV。
            # 模型与 Python 环境留在 E:\AI-Voice，不进本仓库。
            # 关键：服务没开时不再直接 503，而是自动拉起、等就绪后再重试一次。
            try:
                import urllib.request, urllib.error
                obj = json.loads(self._body().decode('utf-8'))
                raw = base64.b64decode(obj.get('wavBase64') or '')
                if not raw:
                    return self._json({'error': '空音频'}, 400)

                def _post_asr():
                    req = urllib.request.Request(
                        ASR_URL, data=raw,
                        method='POST', headers={'Content-Type': 'application/octet-stream'})
                    with urllib.request.urlopen(req, timeout=180) as resp:
                        return json.loads(resp.read().decode('utf-8'))

                auto_started = False
                _asr_begin()
                try:
                    try:
                        result = _post_asr()
                    except (urllib.error.URLError, TimeoutError, OSError):
                        # 第一次连不上：自动拉起并等待，再重试一次
                        ok, msg = ensure_asr_ready()
                        if not ok:
                            return self._json({'error': msg}, 503)
                        auto_started = True
                        try:
                            result = _post_asr()
                        except (urllib.error.URLError, TimeoutError, OSError) as e:
                            return self._json({
                                'error': 'ASR 服务已拉起但连接失败（%s），请查看 asr_server.log' % e}, 503)
                finally:
                    _asr_end()   # 解除"进行中"标记并重置空闲计时
                return self._json({'ok': True, 'text': str(result.get('text') or ''),
                                   'autoStarted': auto_started})
            except Exception as e:
                return self._json({'error': '识别失败: %s' % e}, 500)
        if u.path != '/api/save':
            return self._json({'error': 'Not Found'}, 404)
        try:
            obj = json.loads(self._body().decode('utf-8'))
        except Exception as e:
            return self._json({'error': '请求格式错误: %s' % e}, 400)
        pid = safe_id(obj.get('id') or ('p' + str(int(__import__('time').time() * 1000))))
        d = pack_dir(pid)
        os.makedirs(d, exist_ok=True)
        # 音频：base64 或纯文本（无音频时留空）
        audio_b64 = obj.get('audioBase64') or ''
        audio_name = re.sub(r'[\\/:*?"<>|]', '_', str(obj.get('audioName') or 'audio'))
        if audio_b64:
            try:
                with open(os.path.join(d, audio_name), 'wb') as f:
                    f.write(base64.b64decode(audio_b64))
            except Exception as e:
                return self._json({'error': '写入音频失败: %s' % e}, 500)
        # 逐句录音：{"句索引": base64}，与音频分开存放，随 pack.json 一起保存
        recs = obj.get('recordings') or {}
        if not isinstance(recs, dict):
            recs = {}
        clean_recs = {}
        for k, v in recs.items():
            key = str(k)
            if not key.isdigit() or not isinstance(v, str) or not v:
                continue
            try:
                raw = base64.b64decode(v, validate=True)
            except Exception:
                continue
            if len(raw) > 30 * 1024 * 1024:   # 单句录音上限 30MB，防误写
                continue
            with open(os.path.join(d, 'rec_' + key + '.webm'), 'wb') as f:
                f.write(raw)
            clean_recs[key] = v
        # 清理已不再引用的旧录音文件（例如用户重新切句后句数变少）
        for fn in os.listdir(d):
            if fn.startswith('rec_') and fn.endswith('.webm'):
                if fn[4:-5] not in clean_recs:
                    try:
                        os.remove(os.path.join(d, fn))
                    except OSError:
                        pass
        meta = {
            'id': pid, 'name': str(obj.get('name') or '未命名'),
            'audioName': audio_name,
            'audioType': str(obj.get('audioType') or 'audio/mpeg'),
            'audioFile': audio_name if audio_b64 else '',
            'text': str(obj.get('text') or ''),
            'sentences': obj.get('sentences') or [],
            'settings': obj.get('settings') or {},
            'createdAt': obj.get('createdAt') or int(__import__('time').time() * 1000),
            'updatedAt': obj.get('updatedAt') or int(__import__('time').time() * 1000),
            'recordings': clean_recs,
        }
        try:
            write_json(os.path.join(d, META), meta)
        except Exception as e:
            return self._json({'error': '写入方案失败: %s' % e}, 500)
        self._json({'ok': True, 'id': pid, 'path': os.path.relpath(d, BASE)})

    def do_DELETE(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        if u.path != '/api/delete':
            return self._json({'error': 'Not Found'}, 404)
        pid = (q.get('id') or [''])[0]
        d = pack_dir(pid)
        if not os.path.isdir(d) or not os.path.exists(os.path.join(d, META)):
            return self._json({'error': '方案不存在'}, 404)
        try:
            shutil.rmtree(d)
        except Exception as e:
            return self._json({'error': '删除失败: %s' % e}, 500)
        self._json({'ok': True})

def pick_port(start):
    """从 start 起找第一个空闲端口，避免旧服务占用导致启动失败"""
    import socket
    for p in range(start, start + 20):
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            s.bind(('127.0.0.1', p))
            s.close()
            return p
        except OSError:
            s.close()
    raise SystemExit('端口 %d~%d 都被占用，请关闭旧的黑色服务窗口后重试' % (start, start + 19))

if __name__ == '__main__':
    requested = int(sys.argv[1]) if len(sys.argv) > 1 else 8899
    port = pick_port(requested)
    print('方案库目录:', PACK_ROOT, flush=True)
    print('打开 http://127.0.0.1:%d/index.html' % port, flush=True)
    if port != requested:
        print('（%d 端口被旧服务占用，已自动改用 %d）' % (requested, port), flush=True)
    print('关闭此窗口即停止服务', flush=True)
    # 自动打开浏览器到实际端口（--no-browser 用于测试）
    if '--no-browser' not in sys.argv:
        import threading, webbrowser
        threading.Timer(0.6, webbrowser.open,
                        args=('http://127.0.0.1:%d/index.html' % port,)).start()
    ThreadingHTTPServer(('127.0.0.1', port), Handler).serve_forever()
