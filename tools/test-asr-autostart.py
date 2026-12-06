# -*- coding: utf-8 -*-
"""
ASR 服务自动拉起回归测试（真实 server.py + 真实 asr_server.py）。

用户诉求：点「ASR 精确对齐」时如果识别服务没开，不该不响应，而要自动拉起。

测试步骤：
  1. 前置断言：8001 端口当前没有 ASR 服务（必须先在外部停掉）。
  2. 启动 server.py（独立端口），向 /api/asr 发一段真实语音。
  3. 断言：请求成功返回文字（说明 server.py 自动把 asr_server.py 拉起来了）。
  4. 再次请求，断言复用已启动的服务（autoStarted=False，不重复拉起）。
  5. 收尾：杀掉本次拉起的 ASR 进程与 server.py。

运行：python tools/test-asr-autostart.py
"""
import os, sys, json, time, socket, subprocess, base64, urllib.request, urllib.error

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = 8921
BASE = 'http://127.0.0.1:%d' % PORT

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

def listening_pids(port):
    """返回监听该端口的 PID 列表。

    不用 Get-NetTCPConnection 取 PID：那条命令在本机会静默失败，
    导致自动拉起的 asr_server.py 变成没有回收线程的孤儿进程（一直占显存）。
    """
    pids = []
    try:
        out = subprocess.check_output(['netstat', '-ano'], text=True,
                                      stderr=subprocess.DEVNULL,
                                      encoding='mbcs' if os.name == 'nt' else 'utf-8',
                                      errors='ignore')
    except Exception:
        return pids
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 5 and parts[0].upper().startswith('TCP') \
           and parts[1].endswith(':%d' % port) and parts[3].upper() == 'LISTENING':
            if parts[4].isdigit():
                pids.append(int(parts[4]))
    return sorted(set(pids))

def wait_port(port, want=True, timeout=20):
    end = time.time() + timeout
    while time.time() < end:
        if port_open(port) == want: return True
        time.sleep(0.3)
    return False

def post_asr(wav_bytes, timeout=120):
    body = json.dumps({'wavBase64': base64.b64encode(wav_bytes).decode('ascii')}).encode('utf-8')
    req = urllib.request.Request(BASE + '/api/asr', data=body, method='POST',
                                headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode('utf-8'))

def main():
    # 前置：8001 必须没在跑（否则测不出自动拉起）
    if port_open(8001):
        print('前置失败：8001 上已有 ASR 服务，请先停掉再测'); sys.exit(2)
    check(True, '前置：8001 上无 ASR 服务（待自动拉起）')

    # 取真实语音样本（第一句真实录音，或任意 wav）
    sample = os.path.join(ROOT, 'tools', 'restart-roundtrip.wav')
    if not os.path.isfile(sample):
        sample = os.path.join(ROOT, 'tools', '_tmp_probe', 'rec1_all.wav')
    if not os.path.isfile(sample):
        print('缺少语音样本'); sys.exit(2)
    wav = open(sample, 'rb').read()
    print('  样本：%s (%d bytes)' % (os.path.basename(sample), len(wav)))

    env = dict(os.environ)
    env['PYTHONIOENCODING'] = 'utf-8'
    srv = subprocess.Popen([sys.executable, 'server.py', str(PORT), '--no-browser'],
                           cwd=ROOT, env=env,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        if not wait_port(PORT, True, 15):
            check(False, 'server.py 启动'); return
        check(True, 'server.py 已启动')

        # 第一次请求：应触发自动拉起并成功识别
        t0 = time.time()
        try:
            r1 = post_asr(wav, timeout=150)
        except Exception as e:
            check(False, '首次 /api/asr 自动拉起并识别', repr(e)); return
        dt = time.time() - t0
        check(bool(r1.get('ok')), '首次请求返回 ok', json.dumps(r1, ensure_ascii=False))
        check(bool((r1.get('text') or '').strip()), '首次请求识别出文字', repr(r1.get('text')))
        check(r1.get('autoStarted') is True, '首次请求标记 autoStarted=True（确实自动拉起）',
              'autoStarted=%r' % r1.get('autoStarted'))
        print('  首次耗时 %.1fs，识别：%r' % (dt, r1.get('text')))
        check(port_open(8001), '8001 已被自动拉起，端口可连接')

        # 第二次请求：服务已在，应复用、不重复拉起
        r2 = post_asr(wav, timeout=120)
        check(bool(r2.get('ok')), '第二次请求返回 ok')
        check(r2.get('autoStarted') is False, '第二次请求 autoStarted=False（复用已启动服务）',
              'autoStarted=%r' % r2.get('autoStarted'))
    finally:
        srv.terminate()
        try: srv.wait(timeout=5)
        except Exception: srv.kill()
        # 清理本次拉起的 ASR（8001）
        # 注意：不能用 Get-NetTCPConnection 取 PID——那条命令在本机静默失败，
        # 结果 asr_server.py 变成了没有回收线程的孤儿进程，一直占着约 1.5 GB 显存。
        # 改成直接解析 netstat，并在最后断言端口确实已释放，防止再次悄悄泄漏。
        for _pid in listening_pids(8001):
            subprocess.run(['taskkill', '/F', '/PID', str(_pid)],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(25):
            if not port_open(8001):
                break
            time.sleep(0.2)
        check(not port_open(8001), '收尾：8001 已释放（不遗留 ASR 进程）',
              '仍在监听：%r' % listening_pids(8001))

    print('\n结果: %d PASS, %d FAIL' % (passed, failed))
    sys.exit(1 if failed else 0)

main()
