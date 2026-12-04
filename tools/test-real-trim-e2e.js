/**
 * 端到端验证：用用户真实录音（第一期第二句，含 1.75s 头部静音），
 * 在真实 Chrome 里走页面自己的 decodeAudioData -> trimLeadingSilence -> encodeWav，
 * 导出裁剪后的 WAV，用频谱/能量分析确认头部静音被去掉、声音从第一个字开始。
 *
 * 运行：node tools/test-real-trim-e2e.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.dirname(__dirname);
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 8909, CDP_PORT = 9339;
const OUT = path.join(__dirname, 'real-trimmed.wav');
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
function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args); let out = '', err = '';
    p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
    p.on('close', rc => resolve({ rc, out, err })); p.on('error', reject);
  });
}

async function main() {
  // 读方案包录音 base64；优先取历史备份里的原始未裁剪 WebM
  // （v1.18 载入回写后，pack.json 的 rec_1 可能已是裁剪后的 WAV）
  const packPath = path.join(ROOT, '方案库', 'pmx3fizaja16h', 'pack.json');
  const meta = JSON.parse(fs.readFileSync(packPath, 'utf-8'));
  const b64 = (() => {
    for (const p of [path.join(ROOT, '方案库', 'pmx3fizaja16h', 'pack.json.asr.bak2'), packPath]) {
      try {
        const b = (JSON.parse(fs.readFileSync(p, 'utf-8')).recordings || {})['1'];
        if (b && Buffer.from(b, 'base64').slice(0, 4).toString('ascii') !== 'RIFF') return b;
      } catch (e) {}
    }
    return meta.recordings['1'];
  })();
  if (!b64) { console.log('没有真实第二句录音'); process.exit(2); }

  const srv = spawn('python', ['server.py', String(PORT), '--no-browser'], { cwd: ROOT, stdio: 'ignore' });
  const profile = path.join(ROOT, 'tools', '_cdp-profile-realtrim');
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  let cdp;
  try {
    const pages = await waitCdp();
    cdp = await cdpConnect(pages[0].webSocketDebuggerUrl);
    await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/index.html` });
    await sleep(2000);

    // 在页面里用真实函数走完整链路：base64 -> blob -> decode -> trim -> encodeWav
    const expr = `(async()=>{
      const b64 = ${JSON.stringify(b64)};
      const bin = atob(b64); const u8 = new Uint8Array(bin.length);
      for(let i=0;i<bin.length;i++) u8[i]=bin.charCodeAt(i);
      const blob = new Blob([u8], {type:'audio/webm'});
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctx();
      let dec;
      try{ dec = await ctx.decodeAudioData(await blob.arrayBuffer()); }
      catch(e){ try{ctx.close()}catch(_){}; return {ok:false, stage:'decode', err:String(e)}; }
      const before = {duration:dec.duration, sampleRate:dec.sampleRate};
      let r;
      try{ r = trimLeadingSilence(dec); }
      catch(e){ try{ctx.close()}catch(_){}; return {ok:false, stage:'trim', err:String(e)}; }
      let outBlob=null, outDur=0;
      if(!r.empty && r.buffer){
        outBlob = encodeWav(r.buffer);
        outDur = r.buffer.duration;
      }
      try{ctx.close()}catch(_){}
      // 导出 wav blob 为 base64
      if(!outBlob) return {ok:false, stage:'empty', before, trim:r.trimStartSec};
      const ab = await outBlob.arrayBuffer(); const bytes=new Uint8Array(ab);
      let s=''; for(let i=0;i<bytes.length;i++) s+=String.fromCharCode(bytes[i]);
      return {ok:true, before, trim:r.trimStartSec, outDur, outType:outBlob.type,
              size:bytes.length, b64:btoa(s)};
    })()`;
    const d = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    const res = d.result && d.result.result && d.result.result.value;
    const ex = d.result && d.result.exceptionDetails;
    if (!res || !res.ok || ex) {
      console.log('裁剪失败：' + JSON.stringify(res || d.result));
      check(false, '真实录音裁剪成功', JSON.stringify(res || ex)); return;
    }
    console.log(`原始：${res.before.duration.toFixed(2)}s / ${res.before.sampleRate}Hz`);
    console.log(`裁剪：trimStart=${res.trim.toFixed(3)}s -> 输出 ${res.outDur.toFixed(2)}s / ${res.size} bytes / ${res.outType}`);
    fs.writeFileSync(OUT, Buffer.from(res.b64, 'base64'));

    check(Math.abs(res.trim - 1.75) < 0.35, '识别并裁掉约1.75s头部静音', '实际 ' + res.trim.toFixed(3) + 's');
    check(res.outDur > 3.0 && res.outDur < 4.2, '裁剪后时长约3.5s', '实际 ' + res.outDur.toFixed(2) + 's');
    check((res.outType || '').indexOf('wav') >= 0, '输出为 WAV（平台无关）');

    // 能量分析：裁剪后文件前 0.3s 内应有声（第一个字），不再是大段静音
    const an = await run('python', ['-c', `
import wave, struct, math
p=r'${OUT.replace(/\\/g, '\\\\')}'
w=wave.open(p,'rb'); sr=w.getframerate(); n=w.getnframes()
sm=struct.unpack('<%dh'%n, w.readframes(w.getnframes()))
def rms(a): return math.sqrt(sum(x*x for x in a)/len(a)) if a else 0
win=int(sr*0.1)
seg=[rms(sm[k:k+win]) for k in range(0,min(len(sm),sr*2),win)]
print('DUR=%.2f'%(n/sr))
print('RMS='+','.join('%.0f'%x for x in seg))
`]);
    console.log('能量分析：\n' + an.out.trim());
    const rmsLine = (an.out.match(/RMS=([\d,]+)/) || [])[1] || '';
    const vals = rmsLine.split(',').map(Number);
    check(vals.length > 0 && Math.max(...vals.slice(0, 5)) > 300,
      '裁剪后前0.5s内有声（声音从开头，不再静音）', 'RMS前5窗 ' + vals.slice(0, 5).join(','));
  } finally {
    if (cdp) cdp.close();
    chrome.kill('SIGKILL'); srv.kill('SIGKILL'); await sleep(300);
  }
  console.log('\n结果: ' + pass + ' PASS, ' + fail + ' FAIL');
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(2); });
