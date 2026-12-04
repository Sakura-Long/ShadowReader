/**
 * ASR 对齐「逐边界审计」回归测试（真实音频 + 真实 server.py + 真实 ASR）。
 *
 * 目的：`If` 被切给上一句属于「句首词归属」系统性缺陷，不能只验证一句。
 * 本测试对全部 12 个边界逐一审计：
 *   对每个 i>=1，识别 [sentences[i].start, +1.3s]，
 *   断言该窗口「从本句句首词序列开始」（asrStartsHead），
 *   并断言 [sentences[i-1].end-1.0s, end] 不含本句句首词（说明没被上一句吃掉）。
 *
 * 运行：node tools/test-asr-align-boundary-audit.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.dirname(__dirname);
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 8921, CDP_PORT = 9351;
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
  const profile = path.join(ROOT, 'tools', '_cdp-profile-audit');
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`, '--autoplay-policy=no-user-gesture-required', 'about:blank'], { stdio: 'ignore' });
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
      for(let i=0;i<80 && !waveBuf;i++){ await new Promise(r=>setTimeout(r,200)); }
      if(!waveBuf) return {ok:false, stage:'no-wave'};
      await asrAlign();
      const rows=[];
      for(let i=1;i<sentences.length;i++){
        const hw = asrHeadWords(sentences[i].text,4);
        const tail = asrTailWords(sentences[i-1].text,2);
        const pad = 1.3;
        const head = await asrRecognize(sentences[i].start, Math.min(waveBuf.duration, sentences[i].start+pad));
        const prevTail = await asrRecognize(Math.max(0, sentences[i-1].end-1.0), sentences[i-1].end);
        rows.push({
          i, start:+sentences[i].start.toFixed(2), end:+sentences[i].end.toFixed(2),
          hw, tail, head, prevTail,
          headOk: asrStartsHead(head, hw, tail),
          leaked: asrNormWords(prevTail).some(x=>asrWordEq(x,hw[0]))
        });
      }
      return {ok:true, rows};
    })()`;
    const d = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, timeout: 900000 });
    const r = d.result && d.result.result && d.result.result.value;
    if (!r || !r.ok) { console.log('执行失败：' + JSON.stringify(r || d.result)); check(false, '逐边界审计执行'); return; }

    console.log('边界 | 起点-终点 | 起音窗口 ASR | 上句尾 ASR');
    for (const row of r.rows) {
      const okMark = (row.headOk && !row.leaked) ? 'OK  ' : 'BAD ';
      console.log(`  ${okMark}#${String(row.i).padStart(2)} ${row.start.toFixed(2)}-${row.end.toFixed(2)} | ` +
                  `${JSON.stringify(row.head)} | ${JSON.stringify(row.prevTail)}`);
    }
    const bad = r.rows.filter(x => !x.headOk || x.leaked);
    check(bad.length === 0, '全部 12 个边界：起音窗口从本句句首开始，且无句首词泄漏到上一句',
          '问题边界: ' + bad.map(x => '#' + x.i).join(','));
  } finally {
    if (cdp) cdp.close();
    chrome.kill('SIGKILL'); srv.kill('SIGKILL'); await sleep(300);
  }
  console.log('\n结果: ' + pass + ' PASS, ' + fail + ' FAIL');
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
