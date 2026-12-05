/**
 * 真实浏览器端到端验证：循环模式（单句 / 整篇）与「间隔期点停止」。
 *
 * 与 tools/test-loop-modes.js 的区别：那边是函数级沙箱断言，这里跑真实 <audio>、
 * 真实 DOM 点击、真实定时器，验证「实际听感相关的行为」：
 *   1) 手机端循环按钮必须在 关 → 单句 → 整篇 之间循环，桌面两个复选框互斥
 *   2) 整篇循环：播到末句句尾必须自动回到第 1 句并继续播（不暂停）
 *   3) 单句循环的「间隔」窗口内点停止必须真的停下（旧版会反而续播）
 *
 * 运行：node tools/test-loop-e2e.js
 * 前置：Chrome 路径见 CHROME；不写入方案库（只读手册，不点保存）。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.dirname(__dirname);
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 8906, CDP_PORT = 9336;
const sleep = ms => new Promise(r => setTimeout(r, ms));

let passed = 0, failed = 0;
function check(ok, label, detail) {
  if (ok) { passed++; console.log('  PASS  ' + label); }
  else { failed++; console.log('  FAIL  ' + label + (detail ? '  → ' + detail : '')); }
}

function httpJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, r => {
      let b = ''; r.on('data', c => b += c); r.on('end', () => {
        try { resolve(JSON.parse(b)); } catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}
async function waitCdp() {
  for (let i = 0; i < 40; i++) {
    try { return await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`); }
    catch (e) { await sleep(250); }
  }
  throw new Error('CDP 未就绪');
}
function cdpConnect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let seq = 0; const pending = new Map();
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    };
    ws.onopen = () => resolve({
      send(method, params) {
        return new Promise(res => {
          const id = ++seq; pending.set(id, res);
          ws.send(JSON.stringify({ id, method, params: params || {} }));
        });
      },
      close() { ws.close(); },
    });
    ws.onerror = reject;
  });
}

const STATE = `(()=>{
  const a = document.getElementById('audio');
  return {
    paused: a.paused, t: +a.currentTime.toFixed(3), dur: a.duration,
    playIcon: document.getElementById('playBtn').textContent,
    loopBtn: document.getElementById('loopBtn').textContent,
    loop: document.getElementById('loop').checked,
    loopAll: document.getElementById('loopAll').checked,
    loopPending: (typeof loopPending === 'boolean' ? loopPending : null),
    loopMode: (typeof loopMode === 'string' ? loopMode : null),
    active: [...document.querySelectorAll('.sentence')].findIndex(n => n.classList.contains('playing')),
    n: (typeof sentences !== 'undefined' ? sentences.length : -1),
    first: (typeof sentences !== 'undefined' && sentences[0]) ? sentences[0].start : null,
    lastEnd: (typeof sentences !== 'undefined' && sentences.length) ? sentences[sentences.length-1].end : null
  };
})()`;

async function evalJs(cdp, expression, awaitPromise) {
  const r = await cdp.send('Runtime.evaluate',
    { expression, awaitPromise: !!awaitPromise, returnByValue: true, userGesture: true });
  if (r.result && r.result.exceptionDetails) {
    throw new Error('页面异常：' + JSON.stringify(r.result.exceptionDetails.exception || r.result.exceptionDetails));
  }
  return r.result && r.result.result && r.result.result.value;
}

async function main() {
  const srv = spawn('python', ['server.py', String(PORT), '--no-browser'],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stdout.on('data', () => {});
  srv.stderr.on('data', d => process.stderr.write('[srv-err] ' + d));
  // 每次用独立 profile：避免上一次被强杀的实例留下锁文件导致 CDP 起不来
const profile = path.join(ROOT, 'tools', '_cdp-profile-loopmode-' + Date.now());
  const chrome = spawn(CHROME, [
    '--headless=new', `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${profile}`,
    '--autoplay-policy=no-user-gesture-required', '--mute-audio', '--no-first-run',
    '--no-default-browser-check', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let chromeErr = '';
  chrome.stderr.on('data', d => { chromeErr = (chromeErr + d).slice(-800); });

  let cdp;
  try {
    let pages;
    try { pages = await waitCdp(); }
    catch (e) { throw new Error(e.message + '｜chrome: ' + chromeErr.replace(/\s+/g, ' ').slice(0, 300)); }
    cdp = await cdpConnect(pages[0].webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/index.html` });
    await sleep(2500);

    const loaded = await evalJs(cdp, `(async()=>{
      const sel = document.getElementById('projSel');
      const opt = [...sel.options].find(o => o.text.indexOf('第一期') >= 0);
      if(!opt) return {ok:false, reason:'没有第一期方案'};
      sel.value = opt.value;
      document.getElementById('projLoadBtn').click();
      for(let i=0;i<40 && sentences.length===0;i++) await new Promise(r=>setTimeout(r,200));
      await new Promise(r=>setTimeout(r,600));
      return {ok:sentences.length>0, n:sentences.length, id:opt.value};
    })()`, true);
    if (!loaded || !loaded.ok) { console.log('载入失败：' + JSON.stringify(loaded)); process.exitCode = 1; return; }
    console.log('载入方案：' + loaded.n + ' 句（' + loaded.id + '）');

    console.log('\n=== A. 循环按钮三态切换与复选框互斥 ===');
    await evalJs(cdp, `(()=>{ setLoopMode('off',{silent:true}); return 1; })()`);
    await evalJs(cdp, `document.getElementById('loopBtn').click()`);
    let s = await evalJs(cdp, STATE);
    check(s.loopMode === 'sentence' && s.loop === true && s.loopAll === false,
          '第 1 次点击 → 单句循环（复选框单句勾上、整篇取消）', JSON.stringify(s));
    check(s.loopBtn === '↻ 单句', '按钮文案为「↻ 单句」', s.loopBtn);
    await evalJs(cdp, `document.getElementById('loopBtn').click()`);
    s = await evalJs(cdp, STATE);
    check(s.loopMode === 'all' && s.loop === false && s.loopAll === true,
          '第 2 次点击 → 整篇循环（复选框互斥）', JSON.stringify(s));
    check(s.loopBtn === '🔁 整篇', '按钮文案为「🔁 整篇」', s.loopBtn);
    await evalJs(cdp, `document.getElementById('loopBtn').click()`);
    s = await evalJs(cdp, STATE);
    check(s.loopMode === 'off' && s.loop === false && s.loopAll === false,
          '第 3 次点击 → 关闭', JSON.stringify(s));

    console.log('\n=== B. 整篇循环：末句播完自动回到第 1 句 ===');
    const cfg = await evalJs(cdp, `({first:sentences[0].start, lastEnd:sentences[sentences.length-1].end})`);
    await evalJs(cdp, `(()=>{ setLoopMode('all',{silent:true});
      const a=document.getElementById('audio');
      // 记录 pause/play 事件，验证回卷是「直接续播」而不是「停下再播」
      window.__loopProbe = {pauses:0, plays:0};
      a.addEventListener('pause', ()=>window.__loopProbe.pauses++);
      a.addEventListener('play',  ()=>window.__loopProbe.plays++);
      a.currentTime = sentences[sentences.length-1].end - 0.9;
      setCurrent(sentences.length-1);
      a.play(); return 1; })()`);
    let wrapped = null, sawPause = 0;
    for (let i = 0; i < 40; i++) {          // 最多等 6 秒
      await sleep(150);
      const st = await evalJs(cdp, STATE);
      const probe = await evalJs(cdp, `window.__loopProbe`);
      sawPause = probe ? probe.pauses : 0;
      if (st.t < Math.max(1.5, cfg.first + 1.5)) { wrapped = st; break; }
    }
    check(!!wrapped, '末句播完后必须回到第 1 句附近（观测到播放头回落）',
          JSON.stringify(wrapped || {}));
    if (wrapped) {
      check(wrapped.active === 0, '回到第 1 句时高亮必须同步切回第 1 句', 'active=' + wrapped.active);
      check(wrapped.paused === false, '回卷过程中不得停下', 'paused=' + wrapped.paused);
      check(sawPause === 0, '整篇回卷不得发出 pause 事件（必须是直接续播）', 'pause 次数=' + sawPause);
      const t1 = wrapped.t;
      await sleep(700);
      const s2 = await evalJs(cdp, STATE);
      check(s2.t > t1, '回卷后必须继续推进播放', t1 + ' → ' + s2.t);
    }
    await evalJs(cdp, `document.getElementById('audio').pause()`);

    console.log('\n=== C. 单句循环「间隔」窗口内点停止必须真停（旧版会续播）===');
    await evalJs(cdp, `(()=>{ document.getElementById('audio').pause();
      setLoopMode('sentence',{silent:true});
      document.getElementById('gap').value = '3';   // 把间隔放大到 3 秒，稳定复现该窗口
      playSentence(1); return 1; })()`);
    // 等到「句尾已停、还在等间隔」的那一刻
    let inGap = null;
    for (let i = 0; i < 60; i++) {
      await sleep(120);
      const st = await evalJs(cdp, STATE);
      if (st.paused && st.loopPending) { inGap = st; break; }
    }
    check(!!inGap, '必须能观测到「句尾已停 + 等待间隔」的窗口', JSON.stringify(inGap));
    if (inGap) {
      check(inGap.playIcon === '❚❚', '该窗口内按钮仍显示「暂停」图标（用户会去点它）', inGap.playIcon);
      await evalJs(cdp, `document.getElementById('playBtn').click()`);
      await sleep(400);
      const after = await evalJs(cdp, STATE);
      check(after.paused === true, '点停止后必须保持暂停，不得自动续播', 'paused=' + after.paused + ' t=' + after.t);
      check(after.loopPending === false, '续播定时器必须被清掉');
      check(after.playIcon === '▶', '按钮图标必须变成 ▶', after.playIcon);
      await sleep(1200);   // 多等一会儿，确认没有被残留定时器拉起
      const later = await evalJs(cdp, STATE);
      check(later.paused === true, '1.2 秒后仍必须是暂停态（残留定时器会把它拉起来）', 'paused=' + later.paused);
      await evalJs(cdp, `document.getElementById('playBtn').click()`);
      await sleep(350);
      const resumed = await evalJs(cdp, STATE);
      check(resumed.paused === false, '再点一次必须能恢复播放', 'paused=' + resumed.paused);
      check(resumed.playIcon === '❚❚', '恢复后图标应为 ❚❚', resumed.playIcon);
    }

    await evalJs(cdp, `(()=>{ document.getElementById('audio').pause(); setLoopMode('off',{silent:true});
      document.getElementById('gap').value='0.4'; return 1; })()`);
  } finally {
    if (cdp) cdp.close();
    chrome.kill('SIGKILL'); srv.kill('SIGKILL');
    await sleep(300);
  }

  console.log('\n通过 ' + passed + ' 项，失败 ' + failed + ' 项');
  process.exitCode = failed ? 1 : 0;
}

main().catch(e => { console.error(e); process.exitCode = 1; });
