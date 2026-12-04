# -*- coding: utf-8 -*-
"""
ASR 服务「空闲回收」回归测试（真实 server.py + 真实 asr_server.py 进程）。

用户诉求：点「ASR 精确对齐」会后台拉起识别服务，但对齐完不该一直占着内存/显存。
        （实测常驻约 1.5GB 内存 + 1.5GB 显存）

本测试验证三件事：
  A. 自拉起的 ASR 在空闲 SHADOW_ASR_IDLE 秒后被回收，端口释放、进程消失。
  B. 对齐任务进行中（持续有识别请求）不会被误杀 —— 每次识别都会刷新空闲计时。
  C. 用户自己提前开好的 ASR 服务（非本进程拉起）在同样空闲后仍在，绝不被误杀。

用法：
  python tools/test-asr-idle-reap.py [server脚本路径] [空闲秒数]
  默认   python tools/test-asr-idle-reap.py server.py 8
  对照旧版（应失败）：先把 HEAD 版本导出成临时文件再跑，见 commit 说明。
"""
import os, sys, json, time, socket, subprocess, base64, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRV_SCRIPT = sys.argv[1] if len(sys.argv) > 1 else 'server.py'
IDLE = int(sys.argv[2]) if len(sys.argv) > 2 else 8
PORT = 8922
BASE = 'http://127.0.0.1:%d' % PORT
ASR_HOME = r'E:/AI_Agent/06_XiaoZhiVoice'
ASR_PY = r'E:/AI-Voice/tonhub-CosyVoiceApp3/cosyvoice3/python.exe'

passed = failed = 0
def check(cond, name, detail=''):
    global passed, failed
    if cond:
        passed += 1; print('  PASS  ' + name)
    else:
        failed += 1; print('  FAIL  ' + name + (' | ' + detail if detail else ''))

def port_open(port, timeout=0.4):
    s = socket.socket(); s.settimeout(timeout)
    try:
        s.connect(('127.0.0.1', port)); return True
    except Exception:
        return False
    finally:
        s.close()

def wait_port(port, want=True, timeout=20):
    end = time.time() + timeout
    while time.time() < end:
        if port_open(port) == want: return True
        time.sleep(0.3)
    return False

def listener_pid(port):
    """取监听指定端口的 PID（Windows）。"""
    try:
        out = subprocess.check_output(
            ['powershell', '-NoProfile', '-Command',
             "(Get-NetTCPConnection -LocalPort %d -State Listen -ErrorAction SilentlyContinue).OwningProcess" % port],
            text=True, timeout=15)
        for line in out.split():
            if line.strip().isdigit():
                return int(line.strip())
    except Exception:
        pass
    return None

def pid_alive(pid):
    if not pid: return False
    try:
        out = subprocess.check_output(
            ['powershell', '-NoProfile', '-Command',
             "if (Get-Process -Id %d -ErrorAction SilentlyContinue) { 'yes' } else { 'no' }" % pid],
            text=True, timeout=15)
        return 'yes' in out
    except Exception:
        return False

def kill_pid(pid):
    if not pid: return
    subprocess.run(['taskkill', '/F', '/PID', str(pid)],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

def post_asr(wav, timeout=150):
    body = json.dumps({'wavBase64': base64.b64encode(wav).decode('ascii')}).encode('utf-8')
    req = urllib.request.Request(BASE + '/api/asr', data=body, method='POST',
                                 headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode('utf-8'))

def start_server(script, idle):
    env = dict(os.environ)
    env['PYTHONIOENCODING'] = 'utf-8'
    env['SHADOW_ASR_IDLE'] = str(idle)
    p = subprocess.Popen([sys.executable, script, str(PORT), '--no-browser'],
                         cwd=ROOT, env=env,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return p

def stop_proc(p):
    if not p: return
    p.terminate()
    try: p.wait(timeout=5)
    except Exception: p.kill()

def load_sample():
    for rel in ('tools/restart-roundtrip.wav', 'tools/_tmp_probe/rec1_all.wav'):
        p = os.path.join(ROOT, *rel.split('/'))
        if os.path.isfile(p):
            return open(p, 'rb').read(), os.path.basename(p)
    return None, None

def scenario_a(wav):
    """自拉起的服务：任务中不误杀、空闲后必回收。"""
    print('\n== 场景 A：自动拉起 → 任务中连续识别 → 空闲回收 ==')
    srv = start_server(SRV_SCRIPT, IDLE)
    asr_pid = None
    try:
        if not wait_port(PORT, True, 20):
            check(False, 'server.py 启动'); return
        r1 = post_asr(wav)
        check(bool(r1.get('ok')), '首次请求成功（自动拉起 ASR）', json.dumps(r1, ensure_ascii=False))
        check(r1.get('autoStarted') is True, '首次请求 autoStarted=True',
              'autoStarted=%r' % r1.get('autoStarted'))
        asr_pid = listener_pid(8001)
        check(bool(asr_pid), '拿下 ASR 进程 PID', 'pid=%r' % asr_pid)

        # 关键：模拟「对齐任务进行中」——两次请求间隔 4s（< 空闲阈值 8s）
        time.sleep(4)
        r2 = post_asr(wav)
        check(bool(r2.get('ok')), '任务中第 2 次识别成功')
        check(port_open(8001), '间隔 4s（<空闲阈值）时服务仍在 —— 未被误杀')
        time.sleep(4)
        r3 = post_asr(wav)
        check(bool(r3.get('ok')), '任务中第 3 次识别成功')
        check(port_open(8001), '连续识别期间服务始终在 —— 空闲计时被正确刷新')

        # 停止请求，等待空闲回收
        t0 = time.time()
        closed = wait_port(8001, False, timeout=IDLE + 45)
        dt = time.time() - t0
        check(closed, '空闲 %ds 后 8001 端口已释放' % IDLE, '实际等待 %.1fs 仍未释放' % dt)
        check(not pid_alive(asr_pid), '自拉起的 ASR 进程已退出（内存/显存释放）',
              'pid=%r 仍存活' % asr_pid)
        check(srv.poll() is None, '回收子进程不影响 server.py 自身')
    finally:
        stop_proc(srv)
        if asr_pid: kill_pid(asr_pid)
        kill_pid(listener_pid(8001))

def scenario_c(wav):
    """用户自己先开好的服务：空闲后必须仍然在（绝不误杀外部进程）。"""
    print('\n== 场景 C：外部已开的 ASR 不被回收 ==')
    if port_open(8001):
        print('  跳过：8001 已被占用，无法构造外部先启动场景')
        return
    env = dict(os.environ); env['PYTHONIOENCODING'] = 'utf-8'
    ext = subprocess.Popen([ASR_PY, 'asr_server.py'], cwd=ASR_HOME, env=env,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    srv = None
    try:
        if not wait_port(8001, True, 120):
            check(False, '外部 ASR 服务启动'); return
        ext_pid = listener_pid(8001)
        check(bool(ext_pid), '外部 ASR 已就绪', 'pid=%r' % ext_pid)

        srv = start_server(SRV_SCRIPT, IDLE)
        if not wait_port(PORT, True, 20):
            check(False, 'server.py 启动'); return
        r = post_asr(wav)
        check(r.get('autoStarted') is False, '对外部服务只复用不重复拉起',
              'autoStarted=%r' % r.get('autoStarted'))

        print('  等待 %ds 空闲（超过回收阈值）…' % (IDLE + 8))
        time.sleep(IDLE + 8)
        check(port_open(8001), '空闲超阈值后外部 ASR 仍在 —— 未被误杀')
        check(pid_alive(ext_pid), '外部 ASR 进程未被终止', 'pid=%r' % ext_pid)
    finally:
        stop_proc(srv)
        stop_proc(ext)
        kill_pid(listener_pid(8001))

def main():
    print('被测服务脚本：%s    空闲阈值：%ds' % (SRV_SCRIPT, IDLE))
    if port_open(8001):
        print('前置失败：8001 上已有 ASR 服务，请先停掉再测'); sys.exit(2)
    wav, name = load_sample()
    if not wav:
        print('缺少语音样本'); sys.exit(2)
    print('样本：%s (%d bytes)' % (name, len(wav)))

    scenario_a(wav)
    scenario_c(wav)

    print('\n结果: %d PASS, %d FAIL' % (passed, failed))
    sys.exit(1 if failed else 0)

main()
