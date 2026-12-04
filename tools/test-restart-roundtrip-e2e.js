/**
 * 端到端复现用户新报告的场景：
 *   「录音后直接听正常；关闭服务重启后再听，又从 engineer 开始（少前面几秒）」
 *
 * 根因：v1.16 裁剪只在内存 recStore，onstop 未落盘；重启后从磁盘读回未裁剪旧录音。
 *
 * 本测试在真实 Chrome + 真实 server.py 里走完整闭环：
 *   1. 用真实第二句录音（含 1.75s 头静音）走页面 decode→trim→encodeWav
 *   2. 把裁剪后的 WAV 存入 recStore
 *   3. 调用页面真实的 autoSaveRecordings() 落盘
 *   4. 「模拟重启」：清掉内存 recStore，重新 loadPack() 从磁盘读回
 *   5. 断言读回的录音是 WAV 且头部 0.5s 内有声（第一个字）
 *
 * 运行：node tools/test-restart-roundtrip-e2e.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.dirname(__dirname);
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 8913, CDP_PORT = 9343;
const PACK_ID = 'e2e_restart_roundtrip';
const PACK_DIR = path.join(ROOT, '方案库', PACK_ID);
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
  // 用方案库真实第二句录音（含头部静音）
  const packPath = path.join(ROOT, '方案库', 'pmx3fizaja16h', 'pack.json');
  const meta = JSON.parse(fs.readFileSync(packPath, 'utf-8'));
  // v1.18 载入时会静默回写裁剪结果，pack.json 的 rec_1 可能已是 WAV；
  // 优先取历史备份里的原始未裁剪 WebM，保证"应裁掉 1.75s"前置成立。
  const b64 = (() => {
    for (const p of [path.join(ROOT, '方案库', 'pmx3fizaja16h', 'pack.json.asr.bak2'), packPath]) {
      try {
        const b = (JSON.parse(fs.readFileSync(p, 'utf-8')).recordings || {})['1'];
        if (b && Buffer.from(b, 'base64').slice(0, 4).toString('ascii') !== 'RIFF') return b;
      } catch (e) {}
    }
    return meta.recordings['1'];
  })();
  if (!b64) { console.log('缺少真实第二句录音'); process.exit(2); }
  // 找音频文件供保存用
  const audioName = meta.audioName || meta.audioFile;
  const audioPath = path.join(ROOT, '方案库', 'pmx3fizaja16h', audioName);

  // 清理旧测试方案
  try { fs.rmSync(PACK_DIR, { recursive: true, force: true }); } catch (e) {}

  const srv = spawn('python', ['server.py', String(PORT), '--no-browser'], { cwd: ROOT, stdio: 'ignore' });
  const profile = path.join(ROOT, 'tools', '_cdp-profile-restart');
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  let cdp;
  try {
    const pages = await waitCdp();
    cdp = await cdpConnect(pages[0].webSocketDebuggerUrl);
    await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/index.html` });
    await sleep(2000);

    // 从磁盘读音频 base64，供落盘时 pack.audioBlob 使用
    const audioB64 = fs.existsSync(audioPath) ? fs.readFileSync(audioPath).toString('base64') : '';

    // 步骤 1-3：裁剪 → 存 recStore → autoSaveRecordings 落盘
    const saveExpr = `(async()=>{
      const srcB64 = ${JSON.stringify(b64)};
      const audioB64 = ${JSON.stringify(audioB64)};
      const bin = atob(srcB64); const u8 = new Uint8Array(bin.length);
      for(let i=0;i<bin.length;i++) u8[i]=bin.charCodeAt(i);
      const blob = new Blob([u8], {type:'audio/webm'});
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctx();
      const dec = await ctx.decodeAudioData(await blob.arrayBuffer());
      const r = trimLeadingSilence(dec);
      try{ctx.close()}catch(_){}
      if(r.empty || !r.buffer) return {ok:false, stage:'empty'};
      const wav = encodeWav(r.buffer);
      // 装载测试方案所需的全局状态
      activePackId = ${JSON.stringify(PACK_ID)};
      const abin = atob(audioB64); const au8 = new Uint8Array(abin.length);
      for(let i=0;i<abin.length;i++) au8[i]=abin.charCodeAt(i);
      audioFile = new File([au8], ${JSON.stringify(audioName || 'audio.mp3')}, {type:'audio/mpeg'});
      diskPacks = [{id:${JSON.stringify(PACK_ID)}, name:'E2E重启闭环', createdAt:Date.now()}];
      sentences = [{text:'test', start:0, end:5}];
      recStore[0] = {blob:wav, url:URL.createObjectURL(wav)};
      const saved = await autoSaveRecordings();
      return {ok:true, saved, trim:r.trimStartSec, wavSize:wav.size, wavType:wav.type};
    })()`;
    const d1 = await cdp.send('Runtime.evaluate', { expression: saveExpr, awaitPromise: true, returnByValue: true });
    const r1 = d1.result && d1.result.result && d1.result.result.value;
    if (!r1 || !r1.ok) { console.log('落盘阶段失败：' + JSON.stringify(r1 || d1.result)); check(false, '裁剪并落盘成功'); return; }
    console.log(`落盘：trimStart=${r1.trim.toFixed(3)}s, WAV ${r1.wavSize} bytes, saved=${r1.saved}`);
    check(r1.saved === true, 'autoSaveRecordings 成功写入磁盘');
    check(Math.abs(r1.trim - 1.75) < 0.35, '裁剪掉约 1.75s 头部静音', '实际 ' + r1.trim.toFixed(3));

    // 磁盘断言：pack.json 的录音必须是 RIFF(WAV)，不是 EBML(webm)
    const diskPackPath = path.join(PACK_DIR, 'pack.json');
    check(fs.existsSync(diskPackPath), '磁盘上生成了 pack.json');
    if (fs.existsSync(diskPackPath)) {
      const diskPack = JSON.parse(fs.readFileSync(diskPackPath, 'utf-8'));
      const recB64 = (diskPack.recordings || {})['0'];
      check(!!recB64, 'pack.json 含第 0 句录音');
      if (recB64) {
        const raw = Buffer.from(recB64, 'base64');
        const magic = raw.slice(0, 4).toString('ascii');
        console.log('磁盘录音魔数：' + magic + ' (hex ' + raw.slice(0, 4).toString('hex') + ')');
        check(magic === 'RIFF', '落盘录音是裁剪后的 WAV（RIFF），而非未裁剪 webm',
              '实际魔数 ' + magic);
      }
    }

    // 步骤 4：模拟重启 —— 清空内存 recStore，重新 loadPack 从磁盘读回
    const reloadExpr = `(async()=>{
      for(const k of Object.keys(recStore)) delete recStore[k];
      el('projSel').innerHTML = '<option value="${PACK_ID}">E2E重启闭环</option>';
      el('projSel').value = ${JSON.stringify(PACK_ID)};
      await loadPack();
      const item = recStore[0];
      if(!item) return {ok:false, stage:'no-rec'};
      const ab = await item.blob.arrayBuffer();
      const bytes = new Uint8Array(ab);
      let s=''; for(let i=0;i<bytes.length;i++) s+=String.fromCharCode(bytes[i]);
      return {ok:true, size:bytes.length, type:item.blob.type,
              magic:String.fromCharCode(bytes[0],bytes[1],bytes[2],bytes[3]), b64:btoa(s)};
    })()`;
    const d2 = await cdp.send('Runtime.evaluate', { expression: reloadExpr, awaitPromise: true, returnByValue: true });
    const r2 = d2.result && d2.result.result && d2.result.result.value;
    if (!r2 || !r2.ok) { console.log('重载阶段失败：' + JSON.stringify(r2 || d2.result)); check(false, '重启后从磁盘读回录音'); return; }
    console.log(`重载读回：${r2.size} bytes, type=${r2.type}, 魔数=${r2.magic}`);
    check(r2.magic === 'RIFF', '重启后读回的是裁剪后的 WAV（不再是未裁剪旧录音）', '魔数 ' + r2.magic);

    // 步骤 5：读回音频头部 0.5s 内有声
    const out = path.join(__dirname, 'restart-roundtrip.wav');
    fs.writeFileSync(out, Buffer.from(r2.b64, 'base64'));
    const an = await (async () => {
      return await new Promise((resolve, reject) => {
        const p = spawn('python', ['-c', `
import wave, struct, math
p=r'${out.replace(/\\/g, '\\\\')}'
w=wave.open(p,'rb'); sr=w.getframerate(); n=w.getnframes()
sm=struct.unpack('<%dh'%n, w.readframes(w.getnframes()))
def rms(a): return math.sqrt(sum(x*x for x in a)/len(a)) if a else 0
win=int(sr*0.1)
seg=[rms(sm[k:k+win]) for k in range(0,min(len(sm),sr*2),win)]
print('RMS='+','.join('%.0f'%x for x in seg))
`]);
        let s = ''; p.stdout.on('data', d => s += d); p.on('close', () => resolve(s)); p.on('error', reject);
      });
    })();
    console.log('读回能量分析：\n' + an.trim());
    const vals = ((an.match(/RMS=([\d,]+)/) || [])[1] || '').split(',').map(Number);
    check(vals.length > 0 && Math.max(...vals.slice(0, 5)) > 300,
      '重启后回放前 0.5s 内有声（从第一个字开始，不再从 engineer 开始）',
      'RMS前5窗 ' + vals.slice(0, 5).join(','));
  } finally {
    if (cdp) cdp.close();
    chrome.kill('SIGKILL'); srv.kill('SIGKILL'); await sleep(300);
  }
  console.log('\n结果: ' + pass + ' PASS, ' + fail + ' FAIL');
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
