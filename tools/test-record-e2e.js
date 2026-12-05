/**
 * 真实浏览器端到端录音测试：验证「录到的音频头部是否完整」。
 *
 * 原理：Chrome 用 --use-file-for-fake-audio-capture 把 tools/fake-mic.wav 当作麦克风输入。
 * 该 WAV 每秒一个固定频率：220/440/660/880/1100/1320 Hz。
 * 页面真实录音代码录 6 秒后，把 blob 导出为文件；再用 Goertzel 分析每一秒的主频。
 * 若第 1 秒是 220Hz → 头部完整；若从 440Hz 起 → 前面丢了 1 秒，问题在录制阶段。
 *
 * 运行：node tools/test-record-e2e.js
 * 前置：Chrome 路径见 CHROME；依赖 Node 内置 WebSocket（Node 22+）。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.dirname(__dirname);
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 8905, CDP_PORT = 9335;
const OUT = path.join(__dirname, 'e2e-recorded.webm');
const MIC_WAV = path.join(__dirname, 'fake-mic.wav');
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 生成假麦克风 WAV：每秒一个固定频率，便于用频谱判断录音头部是否完整。
 *  可随时重新生成，故不入库。 */
function ensureFakeMicWav() {
  if (fs.existsSync(MIC_WAV)) return;
  const sr = 16000, freqs = [220, 440, 660, 880, 1100, 1320];
  const data = Buffer.alloc(sr * 2 * freqs.length);
  freqs.forEach((f, sec) => {
    for (let i = 0; i < sr; i++) {
      const v = Math.round(12000 * Math.sin(2 * Math.PI * f * i / sr));
      data.writeInt16LE(v, (sec * sr + i) * 2);
    }
  });
  const hdr = Buffer.alloc(44);
  hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + data.length, 4); hdr.write('WAVE', 8);
  hdr.write('fmt ', 12); hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20);
  hdr.writeUInt16LE(1, 22); hdr.writeUInt32LE(sr, 24); hdr.writeUInt32LE(sr * 2, 28);
  hdr.writeUInt16LE(2, 32); hdr.writeUInt16LE(16, 34);
  hdr.write('data', 36); hdr.writeUInt32LE(data.length, 40);
  fs.writeFileSync(MIC_WAV, Buffer.concat([hdr, data]));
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

/** 这个用例会点「更新当前方案」，把假麦克风录音真正写进方案目录。
 *  跑完必须把该目录原样还原，否则真实方案的录音会被测试数据覆盖。 */
function snapshotPack(id) {
  const dir = path.join(ROOT, '方案库', id);
  if (!id || !fs.existsSync(dir)) return null;
  const files = {};
  for (const fn of fs.readdirSync(dir)) files[fn] = fs.readFileSync(path.join(dir, fn));
  return { dir, files };
}
function restorePack(snap) {
  if (!snap) return false;
  for (const fn of fs.readdirSync(snap.dir)) {
    if (!(fn in snap.files)) fs.unlinkSync(path.join(snap.dir, fn));
  }
  for (const [fn, buf] of Object.entries(snap.files)) fs.writeFileSync(path.join(snap.dir, fn), buf);
  return true;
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
      close() { ws.close(); }
    });
    ws.onerror = reject;
  });
}

async function main() {
  ensureFakeMicWav();
  const srv = spawn('python', ['server.py', String(PORT), '--no-browser'],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stdout.on('data', d => process.stdout.write('[srv] ' + d));
  srv.stderr.on('data', d => process.stdout.write('[srv-err] ' + d));
  const profile = path.join(ROOT, 'tools', '_cdp-profile-record');
  const chrome = spawn(CHROME, [
    '--headless=new', `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${profile}`,
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
    `--use-file-for-fake-audio-capture=${path.join(__dirname, 'fake-mic.wav')}`,
    '--autoplay-policy=no-user-gesture-required', 'about:blank'
  ], { stdio: 'ignore' });

  let cdp, packBackup = null;
  try {
    const pages = await waitCdp();
    cdp = await cdpConnect(pages[0].webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/index.html` });
    await sleep(2500);
    const probe = await cdp.send('Runtime.evaluate',
      { expression: `({url:location.href, title:document.title, recBtn:!!document.getElementById('recBtn'), recAudio:!!document.getElementById('recAudio'), sentences:document.querySelectorAll('.sentence').length, body:document.body.innerText.slice(0,150)})`,
        returnByValue: true });
    console.log('页面探测：' + JSON.stringify(probe.result && probe.result.result && probe.result.result.value));

    // 先载入「第一期」方案，让句子列表和音频就绪（真实 UI 路径）
    const loadExpr = `(async()=>{
      const sel = document.getElementById('projSel');
      for(const o of sel.options){ if(o.text.indexOf('第一期')>=0){ sel.value=o.value; break; } }
      document.getElementById('projLoadBtn').click();
      await new Promise(r=>setTimeout(r,1800));
      return {sentences:document.querySelectorAll('.sentence').length,
              selected:sel.value, AudioReady:!!document.getElementById('audio').src};
    })()`;
    const l = await cdp.send('Runtime.evaluate',
      { expression: loadExpr, awaitPromise: true, returnByValue: true, userGesture: true });
    const lv = l.result && l.result.result && l.result.result.value;
    console.log('载入方案：' + JSON.stringify(lv));
    packBackup = snapshotPack(lv && lv.selected);
    console.log('方案快照：' + (packBackup
      ? lv.selected + '（' + Object.keys(packBackup.files).length + ' 个文件已备份，跑完自动还原）'
      : '未生成（跳过后面的写盘断言）'));

    // 完全走真实 DOM 交互：点句子 → 点录音 → 6 秒后停止。
    const recExpr = `(async()=>{
      const first = document.querySelector('.sentence');
      if(first) first.click();
      const btn = document.getElementById('recBtn');
      btn.click();
      await new Promise(r=>setTimeout(r,1200));
      const started = btn.classList.contains('recording');
      await new Promise(r=>setTimeout(r,5000));
      if(btn.classList.contains('recording')) btn.click();
      await new Promise(r=>setTimeout(r,500));
      const r = document.getElementById('recAudio');
      return {ok:true, started, src:r.src, currentTime:r.currentTime};
    })()`;
    const r0 = await cdp.send('Runtime.evaluate',
      { expression: recExpr, awaitPromise: true, returnByValue: true, userGesture: true });
    const st = r0.result && r0.result.result && r0.result.result.value;
    console.log('交互状态：' + JSON.stringify(st));

    // 新方案：录音结束不再预置 recAudio.src，回放时新建 URL。
    // 先点「我的」触发 playRecording()，再从 recAudio.src 抓取 blob。
    const triggerExpr = `(async()=>{
      document.getElementById('myBtn').click();
      await new Promise(r=>setTimeout(r,200));
      const r = document.getElementById('recAudio');
      return {src:r.src.slice(0,60), start:r.currentTime, paused:r.paused};
    })()`;
    const tg = await cdp.send('Runtime.evaluate',
      { expression: triggerExpr, awaitPromise: true, returnByValue: true, userGesture: true });
    console.log('新建URL回放：' + JSON.stringify(tg.result && tg.result.result && tg.result.result.value));

    const dumpExpr = `(async()=>{
      const r = document.getElementById('recAudio');
      if(!r.src) return {ok:false, reason:'no src'};
      const resp = await fetch(r.src);
      const buf = await resp.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin=''; for(let i=0;i<bytes.length;i++) bin+=String.fromCharCode(bytes[i]);
      return {ok:true, size:bytes.length, b64:btoa(bin)};
    })()`;
    const r = await cdp.send('Runtime.evaluate',
      { expression: dumpExpr, awaitPromise: true, returnByValue: true, userGesture: true });
    const result = r.result && r.result.result && r.result.result.value;
    if (!result || !result.ok) {
      console.log('录音失败：' + JSON.stringify(result || r.result));
      if (r.result && r.result.exceptionDetails) {
        console.log('异常：' + JSON.stringify(r.result.exceptionDetails));
      }
      process.exitCode = 1; return;
    }
    fs.writeFileSync(OUT, Buffer.from(result.b64, 'base64'));
    console.log(`录音成功：${result.size} 字节，导出到 ${OUT}`);

    // 回放测试：模拟真实用户「点我的 → 听完 → 再点我的」，采样 currentTime 起始值。
    const playbackExpr = `(async()=>{
      const r = document.getElementById('recAudio');
      const myBtn = document.getElementById('myBtn');
      function sample(tag){
        return new Promise(res=>{
          const t0=r.currentTime;
          setTimeout(()=>res({tag, start:t0, after150ms:r.currentTime,
                              paused:r.paused, readyState:r.readyState}),150);
        });
      }
      const out=[];
      myBtn.click(); out.push(await sample('第一次点我的'));
      await new Promise(x=>setTimeout(x,2500));  // 让它播一会儿
      out.push({tag:'播放2.5秒后', current:r.currentTime, paused:r.paused});
      myBtn.click(); out.push(await sample('第二次点我的'));
      await new Promise(x=>setTimeout(x,600));
      out.push({tag:'再播0.6秒后', current:r.currentTime, paused:r.paused});
      return {ok:true, out};
    })()`;
    const pb = await cdp.send('Runtime.evaluate',
      { expression: playbackExpr, awaitPromise: true, returnByValue: true, userGesture: true });
    const pbv = pb.result && pb.result.result && pb.result.result.value;
    console.log('回放采样：' + JSON.stringify(pbv));

    // 关键场景：更新当前方案 → 重新载入 → 回放。这才是用户说的「再播放」。
    const roundtripExpr = `(async()=>{
      const sel = document.getElementById('projSel');
      const savedId = sel.value;
      // 更新当前方案（无 prompt），把录音写进 pack.json
      document.getElementById('projUpdateBtn').click();
      await new Promise(r=>setTimeout(r,1800));
      // 载入别的方案再载回来，强制从磁盘重建 recStore
      for(const o of sel.options){ if(o.value!==savedId && o.text.indexOf('Rambling')>=0){ sel.value=o.value; break; } }
      document.getElementById('projLoadBtn').click();
      await new Promise(r=>setTimeout(r,1500));
      sel.value = savedId;
      document.getElementById('projLoadBtn').click();
      await new Promise(r=>setTimeout(r,1800));
      const r = document.getElementById('recAudio');
      const first = document.querySelector('.sentence');
      if(first) first.click();
      document.getElementById('myBtn').click();
      await new Promise(x=>setTimeout(x,150));
      return {ok:true, savedId, src:r.src.slice(0,60),
              start:r.currentTime, paused:r.paused, duration:r.duration,
              recMarkers:document.querySelectorAll('.has-rec').length};
    })()`;
    const rt = await cdp.send('Runtime.evaluate',
      { expression: roundtripExpr, awaitPromise: true, returnByValue: true, userGesture: true });
    const rtv = rt.result && rt.result.result && rt.result.result.value;
    console.log('保存重载回放：' + JSON.stringify(rtv));
  } finally {
    if (cdp) cdp.close();
    chrome.kill('SIGKILL'); srv.kill('SIGKILL');
    await sleep(300);
    if (restorePack(packBackup)) console.log('已还原方案目录（假麦克风录音不会留在真实方案里）');
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
