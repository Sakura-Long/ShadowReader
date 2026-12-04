/**
 * ASR 对齐「后移场景」回归测试（真实音频 + 真实 server.py + 真实 ASR）。
 *
 * 背景：用户旧数据里第十二句 `If my pronunciation sounds weird, ...` 起点为 50.80，
 * 混入了上一句尾音 "books and real hobbies"，点「ASR 精确对齐」无效。
 *
 * 本测试把时间轴强制还原成旧坏数据（索引11.start=50.80、索引10.end=53.04），
 * 跑真实 asrAlign()，断言：
 *   A. 起点被修正回 If 起音附近（53.30±0.12）；
 *   B. 起音窗口 ASR 不含 "books"（上一句尾音已剥离）；
 *   C. 起音窗口 ASR 含 "if"（句首词完整保留）；
 *   D. 索引10 终点不越过 If 起音，且其尾部窗口含 "hobbies"（说明 books 归回上一句）。
 *
 * 运行：node tools/test-asr-align-bidirectional.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.dirname(__dirname);
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 8917, CDP_PORT = 9347;
const PACK_ID = 'pmx3fizaja16h';
const IF_ONSET = 53.32;      // 实测 If 起音
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
function check(c, n, d) { if (c) { pass++; console.log('  PASS  ' + n); } else { fail++; console.log('  FAIL  ' + n + (d ? ' | ' + d : '')); } }
function httpJson(url) {
  return new Promise((resolve, reject) => http.get(url, r => {
    let b = ''; r.on('data', c => b += c); r.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
  }).on('error', reject));
}
async function waitCdp() {
  for (let i = 0; i < 60; i++) { try { return await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`); } catch (e) { await sleep(250); } }
  throw new Error('CDP 未就绪');
}
function cdpConnect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let seq = 0; const pending = new Map();
    ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
    ws.onopen = () => resolve({ send(method, params) { return new Promise(res => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params: params || {} })); }); }, close() { ws.close(); } });
    ws.onerror = reject;
  });
}

async function main() {
  const audioPath = path.join(ROOT, '方案库', PACK_ID, 'result.wav');
  if (!fs.existsSync(audioPath)) { console.log('缺少真实音频 result.wav'); process.exit(2); }

  const srv = spawn('python', ['server.py', String(PORT), '--no-browser'], { cwd: ROOT, stdio: 'ignore' });
  const profile = path.join(ROOT, 'tools', '_cdp-profile-asralign');
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`, '--autoplay-policy=no-user-gesture-required', 'about:blank'], { stdio: 'ignore' });
  let cdp;
  try {
    const pages = await waitCdp();
    cdp = await cdpConnect(pages[0].webSocketDebuggerUrl);
    await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/index.html` });
    await sleep(2500);

    // 载入方案，并把索引11 还原成旧坏数据（起点 50.80，混入 books and real hobbies）
    const setupExpr = `(async()=>{
      el('projSel').innerHTML = '<option value="${PACK_ID}">第一期</option>';
      el('projSel').value = ${JSON.stringify(PACK_ID)};
      await loadPack();
      for(let i=0;i<80 && !waveBuf;i++){ await new Promise(r=>setTimeout(r,200)); }
      sentences[11].start = 50.80;
      sentences[10].end   = 53.04;
      const beforeProbe = await asrRecognize(50.80, 52.20);
      return {ok:!!waveBuf, dur: waveBuf?waveBuf.duration:0, beforeProbe};
    })()`;
    const d0 = await cdp.send('Runtime.evaluate', { expression: setupExpr, awaitPromise: true, returnByValue: true });
    const r0 = d0.result && d0.result.result && d0.result.result.value;
    if (!r0 || !r0.ok) { console.log('载入失败：' + JSON.stringify(r0 || d0.result)); check(false, '载入真实方案'); return; }
    console.log('旧坏数据起点 50.80 的窗口 ASR: ' + JSON.stringify(r0.beforeProbe));
    check(/books|hobbies/i.test(String(r0.beforeProbe || '')), '已构造出「起点混入上一句尾音」的坏数据',
          'probe=' + r0.beforeProbe);

    const runExpr = `(async()=>{
      await asrAlign();
      return {
        s10: {s:sentences[10].start, e:sentences[10].end},
        s11: {s:sentences[11].start, e:sentences[11].end},
        s11Head: await asrRecognize(sentences[11].start, Math.min(waveBuf.duration, sentences[11].start+1.3)),
        s10Tail: await asrRecognize(Math.max(0, sentences[10].end-1.2), sentences[10].end)
      };
    })()`;
    const d1 = await cdp.send('Runtime.evaluate', { expression: runExpr, awaitPromise: true, returnByValue: true });
    const r1 = d1.result && d1.result.result && d1.result.result.value;
    if (!r1) { console.log('对齐执行失败：' + JSON.stringify(d1.result)); check(false, '执行 asrAlign'); return; }
    console.log('对齐后 10=' + r1.s10.s.toFixed(2) + '-' + r1.s10.e.toFixed(2) +
                '  11=' + r1.s11.s.toFixed(2) + '-' + r1.s11.e.toFixed(2));
    console.log('索引11 起音窗口 ASR: ' + JSON.stringify(r1.s11Head));
    console.log('索引10 尾部窗口 ASR: ' + JSON.stringify(r1.s10Tail));

    check(Math.abs(r1.s11.s - IF_ONSET) < 0.12,
          '起点被修正回 If 起音附近（53.32±0.12）', 'start=' + r1.s11.s.toFixed(2));
    const head = String(r1.s11Head || '').toLowerCase();
    check(!/books|hobbies/.test(head), '起音窗口不再含上一句尾音 books/hobbies', 'head=' + head);
    check(/\bif\b/.test(head), '起音窗口含句首词 "if"', 'head=' + head);
    check(r1.s10.e <= IF_ONSET + 0.02, '索引10 终点不越过 If 起音', 'end=' + r1.s10.e.toFixed(2));
    const tail = String(r1.s10Tail || '').toLowerCase();
    check(/hobbies/.test(tail), '索引10 尾部保留 "hobbies"（books 归回上一句）', 'tail=' + tail);
    check(r1.s11.s > r1.s10.e - 0.02, '两句不重叠', `${r1.s10.e.toFixed(2)} vs ${r1.s11.s.toFixed(2)}`);
  } finally {
    if (cdp) cdp.close();
    chrome.kill('SIGKILL'); srv.kill('SIGKILL'); await sleep(300);
  }
  console.log('\n结果: ' + pass + ' PASS, ' + fail + ' FAIL');
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
