/**
 * ASR 对齐「句首词被切走」回归测试（真实音频 + 真实 server.py + 真实 ASR）。
 *
 * 用户反馈：点「ASR 精确对齐」后，第十二句 "If my pronunciation sounds weird, ..."
 * 的句首词 "If" 被划进了上一句（索引10）。
 *
 * 根因：asrFirstAnchor 会过滤掉 <=3 字母的虚词，本句锚词被算成 "pronunciation"；
 * asrFindOnset 把边界对齐到「锚词起音」而不是「句首词起音」，
 * 于是 "If my"（约 0.22s）被留给上一句。
 *
 * 量化基准（20ms 窗 RMS，result.wav）：
 *   hobbies 结束 52.44 → 52.46-53.30 绝对静音（RMS 1-10）→ If 起音 53.32
 *
 * 断言：
 *   A. 对齐后索引11.start 不得晚于 If 起音（53.32）+ 0.04 → 红点
 *   B. 对齐后索引10.end 不得晚于 53.30
 *   C. 索引11 起音窗口 ASR 必须包含 "if"
 *   D. 索引10 尾部 1.0s 的 ASR 不得包含 "if my"
 *   E. 全局时间轴仍单调不重叠
 *
 * 运行：node tools/test-asr-align-headword.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.dirname(__dirname);
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 8919, CDP_PORT = 9349;
const PACK_ID = 'pmx3fizaja16h';
const IF_ONSET = 53.32;          // 实测 If 起音
const PREV_VOICE_END = 52.44;    // 实测 hobbies 结束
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
  const profile = path.join(ROOT, 'tools', '_cdp-profile-headword');
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`, '--autoplay-policy=no-user-gesture-required', 'about:blank'], { stdio: 'ignore' });
  let cdp;
  try {
    const pages = await waitCdp();
    cdp = await cdpConnect(pages[0].webSocketDebuggerUrl);
    await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/index.html` });
    await sleep(2500);

    const setupExpr = `(async()=>{
      el('projSel').innerHTML = '<option value="${PACK_ID}">第一期</option>';
      el('projSel').value = ${JSON.stringify(PACK_ID)};
      await loadPack();
      for(let i=0;i<80 && !waveBuf;i++){ await new Promise(r=>setTimeout(r,200)); }
      return {ok:!!waveBuf, dur: waveBuf?waveBuf.duration:0,
              before: sentences.map(s=>({s:s.start,e:s.end}))};
    })()`;
    const d0 = await cdp.send('Runtime.evaluate', { expression: setupExpr, awaitPromise: true, returnByValue: true });
    const r0 = d0.result && d0.result.result && d0.result.result.value;
    if (!r0 || !r0.ok) { console.log('载入失败：' + JSON.stringify(r0 || d0.result)); check(false, '载入真实方案'); return; }
    console.log(`载入完成：时长 ${r0.dur.toFixed(2)}s`);
    console.log('对齐前 10=' + r0.before[10].s.toFixed(2) + '-' + r0.before[10].e.toFixed(2) +
                '  11=' + r0.before[11].s.toFixed(2) + '-' + r0.before[11].e.toFixed(2));

    // 跑真实的完整 asrAlign（用户实际点的按钮逻辑）
    const runExpr = `(async()=>{
      await asrAlign();
      return {
        after: sentences.map(s=>({s:s.start,e:s.end})),
        s11Head: await asrRecognize(sentences[11].start, Math.min(waveBuf.duration, sentences[11].start+1.3)),
        s10Tail: await asrRecognize(Math.max(0, sentences[10].end-1.0), sentences[10].end)
      };
    })()`;
    const d1 = await cdp.send('Runtime.evaluate', { expression: runExpr, awaitPromise: true, returnByValue: true });
    const r1 = d1.result && d1.result.result && d1.result.result.value;
    if (!r1) { console.log('对齐执行失败：' + JSON.stringify(d1.result)); check(false, '执行 asrAlign'); return; }
    const a10 = r1.after[10], a11 = r1.after[11];
    console.log('对齐后 10=' + a10.s.toFixed(2) + '-' + a10.e.toFixed(2) +
                '  11=' + a11.s.toFixed(2) + '-' + a11.e.toFixed(2));
    console.log('索引11 起音窗口 ASR: ' + JSON.stringify(r1.s11Head));
    console.log('索引10 尾部窗口 ASR: ' + JSON.stringify(r1.s10Tail));

    // A. 句首词 If 必须留在索引11
    check(a11.s <= IF_ONSET + 0.04,
          '索引11 起点不晚于 If 起音(53.32)，句首词未被切走',
          'start=' + a11.s.toFixed(2) + ' 应 <= ' + (IF_ONSET + 0.04).toFixed(2));
    // B. 上一句不能吃进 If
    check(a10.e <= IF_ONSET + 0.02,
          '索引10 终点不晚于 If 起音，未囊括句首词',
          'end=' + a10.e.toFixed(2));
    // C. 起音窗口确实包含 if
    const head = String(r1.s11Head || '').toLowerCase();
    check(/\bif\b/.test(head), '索引11 起音窗口 ASR 含 "if"', 'head=' + head);
    // D. 上一句尾部不含 if my
    const tail = String(r1.s10Tail || '').toLowerCase();
    check(!/\bif\b/.test(tail), '索引10 尾部窗口不含 "if"（无下一句句首词）', 'tail=' + tail);
    // E. 全局单调不重叠
    let overlap = null;
    for (let i = 1; i < r1.after.length; i++) {
      if (r1.after[i].s < r1.after[i - 1].e - 0.02) { overlap = i; break; }
    }
    check(overlap === null, '对齐后时间轴单调不重叠', overlap !== null ? '重叠于索引' + overlap : '');
    // F. 边界仍落在静音区内（If 前有 0.84s 停顿）
    check(a11.s >= PREV_VOICE_END && a11.s <= IF_ONSET + 0.04,
          '索引11 起点落在上一句语音结束与 If 起音之间的静音区', 'start=' + a11.s.toFixed(2));
  } finally {
    if (cdp) cdp.close();
    chrome.kill('SIGKILL'); srv.kill('SIGKILL'); await sleep(300);
  }
  console.log('\n结果: ' + pass + ' PASS, ' + fail + ' FAIL');
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
