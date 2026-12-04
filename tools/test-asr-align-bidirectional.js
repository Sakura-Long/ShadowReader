/**
 * ASR 双向对齐回归测试（真实音频 + 真实 server.py + 真实 ASR）。
 *
 * 用户反馈：第十二句 "If my pronunciation sounds weird, ..." 起点 50.80 混入了
 * 上一句尾音 "books and real hobbies"；点「ASR 精确对齐」无效。
 * 根因：旧 asrAlign 只处理「起音早于 RMS 边界」（前移），对「起点太早、混入上一句」
 * （需要后移）完全无能为力。
 *
 * 本测试在真实页面里：
 *   A. 用旧算法（仅前移）跑边界 11，断言它「修不动」——复现用户遇到的无效现象；
 *   B. 用新 asrFindOnset 跑同一边界，断言定位到约 53.3s（books 之后、If 之前）；
 *   C. 断言新定位窗口的 ASR 文本以 "pronunciation" 或 "if" 开头，不含 "books"。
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

    // 载入真实方案（含真实音频与句子），等待波形就绪
    const setupExpr = `(async()=>{
      el('projSel').innerHTML = '<option value="${PACK_ID}">第一期</option>';
      el('projSel').value = ${JSON.stringify(PACK_ID)};
      await loadPack();
      // 等 waveBuf 就绪（解码音频是异步的）
      for(let i=0;i<60 && !waveBuf;i++){ await new Promise(r=>setTimeout(r,200)); }
      return {ok:!!waveBuf, dur: waveBuf?waveBuf.duration:0,
              s11: sentences[11] ? {start:sentences[11].start,end:sentences[11].end,text:sentences[11].text} : null};
    })()`;
    const d0 = await cdp.send('Runtime.evaluate', { expression: setupExpr, awaitPromise: true, returnByValue: true });
    const r0 = d0.result && d0.result.result && d0.result.result.value;
    if (!r0 || !r0.ok) { console.log('载入失败：' + JSON.stringify(r0 || d0.result)); check(false, '载入真实方案'); return; }
    console.log(`载入完成：时长 ${r0.dur.toFixed(2)}s，索引11 起点 ${r0.s11 && r0.s11.start}`);

    // A. 旧算法（仅前移）：在 [50.8-1.8, 50.8+0.3] 找锚词，命中即前移
    const oldExpr = `(async()=>{
      const rmsStart = 50.80;               // 用户实测的旧起点
      const anchor = asrFirstAnchor('If my pronunciation sounds weird, please roast me in the comments.');
      const WIN=0.4, STEP=0.08, SHIFT_MIN=0.15, BACK=1.8, FWD=0.3;
      const lo = Math.max(0, rmsStart-BACK), hi = Math.min(waveBuf.duration-WIN, rmsStart+FWD);
      let found=null;
      for(let t=lo;t<=hi;t+=STEP){
        const txt = await asrRecognize(t, t+WIN);
        if(asrNormWords(txt).indexOf(anchor)>=0){ found=t; break; }
      }
      const shift = rmsStart - (found===null?rmsStart:found);
      let newStart = rmsStart;
      if(found!==null && shift>=SHIFT_MIN && shift<=BACK) newStart = found+0.02;
      return {anchor, found, shift, newStart, moved: Math.abs(newStart-rmsStart)>0.01};
    })()`;
    const d1 = await cdp.send('Runtime.evaluate', { expression: oldExpr, awaitPromise: true, returnByValue: true });
    const r1 = d1.result && d1.result.result && d1.result.result.value;
    console.log('旧算法结果：' + JSON.stringify(r1));
    check(r1 && r1.moved === false, '旧算法（仅前移）无法修正起点混入上一句（复现用户无效现象）',
          'newStart=' + (r1 && r1.newStart));

    // B. 新算法：双向定位
    const newExpr = `(async()=>{
      const anchor = asrFirstAnchor('If my pronunciation sounds weird, please roast me in the comments.');
      const lo = 50.0, hi = Math.min(waveBuf.duration-0.75, 56.0);
      const found = await asrFindOnset(anchor, lo, hi, 0.14, 0.05, 0.75);
      let headTxt = '';
      if(found!==null) headTxt = await asrRecognize(found, Math.min(waveBuf.duration, found+1.2));
      return {anchor, found, headTxt};
    })()`;
    const d2 = await cdp.send('Runtime.evaluate', { expression: newExpr, awaitPromise: true, returnByValue: true });
    const r2 = d2.result && d2.result.result && d2.result.result.value;
    console.log('新算法结果：' + JSON.stringify(r2));
    check(r2 && r2.found !== null, '新算法找到第十二句真实起音');
    check(r2 && r2.found !== null && Math.abs(r2.found - 53.3) < 0.6,
          '定位到约 53.3s（books and real hobbies 之后）', 'found=' + (r2 && r2.found));
    const norm = (r2 && r2.headTxt || '').toLowerCase();
    check(!norm.includes('books'), '起音窗口不再包含 "books"（无上一句尾音）', 'head=' + norm);
    check(/\b(if|my|pronunciation)\b/.test(norm), '起音窗口以本句开头词进入', 'head=' + norm);
  } finally {
    if (cdp) cdp.close();
    chrome.kill('SIGKILL'); srv.kill('SIGKILL'); await sleep(300);
  }
  console.log('\n结果: ' + pass + ' PASS, ' + fail + ' FAIL');
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
