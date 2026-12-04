/**
 * 红测试：历史遗留录音（未裁剪的 WebM，头部 1.78s 纯静音）读回后必须从第一个字有声。
 *
 * 用户报告（v1.17 PC 端）：点击第二句「我的」回放，仍从 engineer 开始。
 * 真实根因（本测试用数据锁定）：方案库 pmx3fizaja16h 里
 *   - rec_0 是 RIFF(WAV)，头部 0.08s 就有声 —— 裁剪过
 *   - rec_1 是 EBML(WebM)，头部 1.78s 全静音 —— 从未裁剪的历史遗留数据
 * v1.16/v1.17 的裁剪只发生在「录完那一刻」的 onstop；历史数据落盘后再载入，
 * restoreRecordings() 直接把 base64 变 blob，不做任何裁剪，于是又从 engineer 开始。
 *
 * 本测试模拟这条历史坏数据落盘 → loadPack → restoreRecordings 读回 →
 * 断言读回的录音头部 0.5s 内有声。
 *
 * 在 v1.17 旧代码上必须 FAIL；修复后必须 PASS。
 *
 * 运行：node tools/test-historical-rec-restore.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.dirname(__dirname);
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 8914, CDP_PORT = 9344;
const PACK_ID = 'e2e_historical_restore';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
function check(c, n, d) { if (c) { pass++; console.log('  PASS  ' + n); } else { fail++; console.log('  FAIL  ' + n + (d ? ' | ' + d : '')); } }
function httpJson(url) {
  return new Promise((resolve, reject) => http.get(url, r => {
    let b = ''; r.on('data', c => b += c); r.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
  }).on('error', reject));
}
async function waitCdp() {
  for (let i = 0; i < 40; i++) { try { return await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`); } catch (e) { await sleep(250); } }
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
  // 真实历史坏录音：rec_1，EBML(WebM)，头部 1.78s 静音。
  // 注意：v1.18 载入时会静默回写裁剪结果，pack.json 里的 rec_1 可能已被改成 WAV。
  // 因此优先从历史备份 pack.json.asr.bak2 取原始未裁剪样本，保证测试输入始终是"坏数据"。
  const packPath = path.join(ROOT, '方案库', 'pmx3fizaja16h', 'pack.json');
  const bakPath = path.join(ROOT, '方案库', 'pmx3fizaja16h', 'pack.json.asr.bak2');
  function pickUntrimmed(){
    for (const p of [bakPath, packPath]) {
      try {
        const m = JSON.parse(fs.readFileSync(p, 'utf-8'));
        const b = (m.recordings || {})['1'];
        if (b && Buffer.from(b, 'base64').slice(0, 4).toString('ascii') !== 'RIFF') return { b, p };
      } catch (e) {}
    }
    return null;
  }
  const picked = pickUntrimmed();
  if (!picked) { console.log('缺少真实历史未裁剪录音（备份与现库都已是 WAV）'); process.exit(2); }
  const badB64 = picked.b;
  const meta = JSON.parse(fs.readFileSync(packPath, 'utf-8'));
  const audioName = meta.audioName || meta.audioFile || 'audio.wav';
  const audioPath = path.join(ROOT, '方案库', 'pmx3fizaja16h', audioName);
  const audioB64 = fs.existsSync(audioPath) ? fs.readFileSync(audioPath).toString('base64') : '';

  // 确认这条历史数据确实是未裁剪的 WebM
  const magic = Buffer.from(badB64, 'base64').slice(0, 4).toString('ascii');
  check(magic !== 'RIFF', '测试样本是历史未裁剪录音（非 RIFF/WAV）', '魔数 ' + magic);

  try { fs.rmSync(path.join(ROOT, '方案库', PACK_ID), { recursive: true, force: true }); } catch (e) {}

  const srv = spawn('python', ['server.py', String(PORT), '--no-browser'], { cwd: ROOT, stdio: 'ignore' });
  const profile = path.join(ROOT, 'tools', '_cdp-profile-historical');
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  let cdp;
  try {
    const pages = await waitCdp();
    cdp = await cdpConnect(pages[0].webSocketDebuggerUrl);
    await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/index.html` });
    await sleep(2000);

    // 步骤 1：模拟「历史坏数据落盘」——原始 WebM 不裁剪，直接 autoSaveRecordings 写盘
    const seedExpr = `(async()=>{
      const srcB64 = ${JSON.stringify(badB64)};
      const audioB64 = ${JSON.stringify(audioB64)};
      const bin = atob(srcB64); const u8 = new Uint8Array(bin.length);
      for(let i=0;i<bin.length;i++) u8[i]=bin.charCodeAt(i);
      const abin = atob(audioB64); const au8 = new Uint8Array(abin.length);
      for(let i=0;i<abin.length;i++) au8[i]=abin.charCodeAt(i);
      activePackId = ${JSON.stringify(PACK_ID)};
      audioFile = new File([au8], ${JSON.stringify(audioName)}, {type:'audio/mpeg'});
      diskPacks = [{id:${JSON.stringify(PACK_ID)}, name:'历史坏数据', createdAt:Date.now()}];
      sentences = [{text:'I’m a Bluetooth engineer, and my English isn’t great yet.', start:0, end:5}];
      el('text').value = 'I’m a Bluetooth engineer, and my English isn’t great yet.';
      // 故意不裁剪：把原始 WebM 当成历史落盘数据直接存
      recStore[1] = {blob:new Blob([u8],{type:'audio/webm'}), url:URL.createObjectURL(new Blob([u8],{type:'audio/webm'}))};
      const saved = await autoSaveRecordings();
      return {ok:true, saved};
    })()`;
    const d0 = await cdp.send('Runtime.evaluate', { expression: seedExpr, awaitPromise: true, returnByValue: true });
    const r0 = d0.result && d0.result.result && d0.result.result.value;
    if (!r0 || !r0.ok) { console.log('播种失败：' + JSON.stringify(r0 || d0.result)); check(false, '历史坏数据落盘'); return; }
    check(r0.saved === true, '历史未裁剪录音已模拟落盘到磁盘');

    // 步骤 2：模拟「重启服务」——清空内存 recStore，loadPack 从磁盘读回
    const reloadExpr = `(async()=>{
      for(const k of Object.keys(recStore)) delete recStore[k];
      el('projSel').innerHTML = '<option value="${PACK_ID}">历史坏数据</option>';
      el('projSel').value = ${JSON.stringify(PACK_ID)};
      await loadPack();
      const item = recStore[1];
      if(!item) return {ok:false, stage:'no-rec'};
      const bytes = new Uint8Array(await item.blob.arrayBuffer());
      let s=''; for(let i=0;i<bytes.length;i++) s+=String.fromCharCode(bytes[i]);
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctx();
      let dec=null;
      try{ dec = await ctx.decodeAudioData(await item.blob.arrayBuffer()); }catch(e){}
      try{ctx.close()}catch(_){}
      if(!dec) return {ok:false, stage:'decode-fail', magic:String.fromCharCode(bytes[0],bytes[1],bytes[2],bytes[3])};
      const sr=dec.sampleRate, ch=dec.getChannelData(0);
      // 前 0.5s 分 5 窗 RMS
      const win=Math.floor(sr*0.1); const rms=[];
      for(let k=0;k<5;k++){ let s2=0; for(let j=k*win;j<(k+1)*win;j++){ s2+=ch[j]*ch[j]; } rms.push(Math.sqrt(s2/win)*32767); }
      return {ok:true, magic:String.fromCharCode(bytes[0],bytes[1],bytes[2],bytes[3]),
              type:item.blob.type, size:bytes.length, rms:rms};
    })()`;
    const d1 = await cdp.send('Runtime.evaluate', { expression: reloadExpr, awaitPromise: true, returnByValue: true });
    const r1 = d1.result && d1.result.result && d1.result.result.value;
    if (!r1 || !r1.ok) { console.log('读回失败：' + JSON.stringify(r1 || d1.result)); check(false, '从磁盘读回历史录音'); return; }
    console.log(`读回：魔数=${r1.magic}, type=${r1.type}, size=${r1.size}`);
    console.log('前 0.5s 分窗 RMS：' + r1.rms.map(x => x.toFixed(0)).join(', '));

    // 核心断言：读回后头部 0.5s 内必须有声（不能还是 1.78s 静音）
    check(Math.max(...r1.rms.slice(0, 5)) > 300,
      '历史录音读回后头部 0.5s 内有声（不再从 engineer 开始）',
      'RMS前5窗 ' + r1.rms.map(x => x.toFixed(0)).join(','));
  } finally {
    if (cdp) cdp.close();
    chrome.kill('SIGKILL'); srv.kill('SIGKILL'); await sleep(300);
  }
  console.log('\n结果: ' + pass + ' PASS, ' + fail + ' FAIL');
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
