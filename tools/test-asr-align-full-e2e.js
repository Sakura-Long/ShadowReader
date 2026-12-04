/**
 * 完整版「ASR 精确对齐」端到端测试（真实页面 + 真实音频 + 真实 ASR）。
 *
 * 目的：验证用户实际点击的 asrAlign() 在真实方案上运行后：
 *   1. 不破坏已正确的时间轴（每句 start<end，句间不重叠）；
 *   2. 第十二句（索引11）起点仍落在 books 之后（≈53.3），不含上一句尾音；
 *   3. 全 13 句都能正常完成，不抛异常。
 *
 * 注意：本测试直接在页面上调用 asrAlign()，会修改内存 sentences，但不写盘。
 *
 * 运行：node tools/test-asr-align-full-e2e.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.dirname(__dirname);
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 8918, CDP_PORT = 9348;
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
  const srv = spawn('python', ['server.py', String(PORT), '--no-browser'], { cwd: ROOT, stdio: 'ignore' });
  const profile = path.join(ROOT, 'tools', '_cdp-profile-asrfull');
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  let cdp;
  try {
    const pages = await waitCdp();
    cdp = await cdpConnect(pages[0].webSocketDebuggerUrl);
    await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/index.html` });
    await sleep(2500);

    const expr = `(async()=>{
      el('projSel').innerHTML = '<option value="${PACK_ID}">第一期</option>';
      el('projSel').value = ${JSON.stringify(PACK_ID)};
      await loadPack();
      for(let i=0;i<60 && !waveBuf;i++){ await new Promise(r=>setTimeout(r,200)); }
      if(!waveBuf) return {ok:false, stage:'no-wave'};
      const before = sentences.map(s=>({start:s.start,end:s.end}));
      try{ await asrAlign(); }catch(e){ return {ok:false, stage:'align-threw', err:String(e)}; }
      const after = sentences.map(s=>({start:s.start,end:s.end,text:s.text}));
      const s11Head = await asrRecognize(after[11].start, Math.min(waveBuf.duration, after[11].start+1.3));
      const s10Tail = await asrRecognize(Math.max(0, after[10].end-1.2), after[10].end);
      return {ok:true, before, after, s11Head, s10Tail};
    })()`;
    const d = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, timeout: 600000 });
    const r = d.result && d.result.result && d.result.result.value;
    if (!r || !r.ok) { console.log('执行失败：' + JSON.stringify(r || d.result)); check(false, '真实页面运行 asrAlign'); return; }

    const A = r.after;
    check(A.length === 13, '对齐后仍是 13 句', 'len=' + A.length);
    let ordered = true, overlaps = 0;
    for (let i = 0; i < A.length; i++) {
      if (!(A[i].start < A[i].end)) ordered = false;
      if (i > 0 && A[i].start < A[i-1].end - 0.001) { overlaps++; }
    }
    check(ordered, '每句 start<end');
    check(overlaps === 0, '句间无重叠', 'overlaps=' + overlaps);
    check(Math.abs(A[11].start - 53.3) < 0.8,
          '第十二句起点仍在 books 之后（≈53.3）', 'start=' + A[11].start);
    // 句首词归属：If 必须留在第十二句，不能被上一句吃掉（v1.20 修复的缺陷）
    const head = String(r.s11Head || '').toLowerCase();
    const tail = String(r.s10Tail || '').toLowerCase();
    console.log('  索引11 起音窗口: ' + JSON.stringify(r.s11Head));
    console.log('  索引10 尾部窗口: ' + JSON.stringify(r.s10Tail));
    check(/\bif\b/.test(head), '第十二句起音窗口含句首词 "if"', 'head=' + head);
    check(!/\bif\b/.test(tail), '第十一句尾部窗口不含 "if"', 'tail=' + tail);

    // 打印变化，便于人工核对
    let changed = 0;
    for (let i = 0; i < A.length; i++) {
      if (Math.abs(A[i].start - r.before[i].start) > 0.01) {
        changed++;
        console.log(`  #${i} start ${r.before[i].start} -> ${A[i].start.toFixed(2)} | ${A[i].text.slice(0,40)}`);
      }
    }
    console.log(`  对齐后共 ${changed} 句起点发生变化`);
  } finally {
    if (cdp) cdp.close();
    chrome.kill('SIGKILL'); srv.kill('SIGKILL'); await sleep(300);
  }
  console.log('\n结果: ' + pass + ' PASS, ' + fail + ' FAIL');
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
