/**
 * 回归测试：录音回放从头开始 + A/B 对比与原音频严格互斥。
 *
 * 做法：从 index.html 中直接提取真实函数源码，在 mock DOM 环境里执行，
 * 因此断言落在真实代码行为上，而不是"文件里有没有某个字符串"。
 *
 * 运行：node tools/test-ab-recording.js
 *
 * 验收流程：
 *   1) 修复前运行 → 断言变红（证明测试能抓到这两个 bug）
 *   2) 修复后运行 → 全部变绿
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

/** 按大括号配平提取函数声明源码 */
function extractFunction(src, signature) {
  const start = src.indexOf(signature);
  if (start < 0) throw new Error('找不到函数：' + signature);
  const open = src.indexOf('{', start);
  let depth = 0, i = open;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) { i++; break; } }
  }
  if (depth !== 0) throw new Error('函数括号不配平：' + signature);
  return src.slice(start, i);
}

/** 提取 addEventListener 的箭头函数体 */
function extractArrow(src, marker) {
  const p = src.indexOf(marker);
  if (p < 0) throw new Error('找不到处理器：' + marker);
  const start = p + marker.length;
  const open = src.indexOf('{', src.indexOf('=>', start));
  let depth = 0, i = open;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) { i++; break; } }
  }
  return src.slice(start, i);
}

/** 模拟浏览器 MediaElement：对相同 src 重复赋值不会重置 currentTime（真实浏览器行为） */
class MockMedia {
  constructor() {
    this._src = ''; this.currentTime = 0; this.paused = true;
    this.playbackRate = 1; this.playCount = 0;
  }
  get src() { return this._src; }
  set src(v) { if (v !== this._src) { this._src = v; this.currentTime = 0; } }
  pause() { this.paused = true; }
  play() { this.playCount++; this.paused = false; return Promise.resolve(); }
}

let passed = 0, failed = 0;
function check(ok, label, detail) {
  if (ok) { passed++; console.log('  PASS  ' + label); }
  else { failed++; console.log('  FAIL  ' + label + (detail ? '  → ' + detail : '')); }
}

function runAbHandler(overrides) {
  const handlerSrc = extractArrow(HTML, "el('abBtn').addEventListener('click', ");
  const stopABSrc = extractFunction(HTML, 'function stopAB()');
  const calls = [];
  const timers = [];
  const recAudio = new MockMedia();
  const audio = new MockMedia();
  const realAudioPause = audio.pause.bind(audio);
  audio.pause = () => { realAudioPause(); calls.push('audio.pause'); };
  const ctx = Object.assign({
    recIndexForTarget: () => 1,
    recStore: { 1: { url: 'blob:rec1', blob: {} } },
    toast: (m) => calls.push('toast:' + m),
    clearTimeout: () => calls.push('clearTimeout'),
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    el: (id) => {
      if (id === 'recAudio') return recAudio;
      if (id === 'loop') return { checked: false };
      if (id === 'rate') return { value: '1' };
      return {};
    },
    sentences: [{ start: 0, end: 0.88 }, { start: 0.88, end: 4.30 }],
    playSentence: (i) => calls.push('playSentence:' + i),
    playRecording: (i) => calls.push('playRecording:' + i),
    cancelBoundary: () => calls.push('cancelBoundary'),
    setLoopMode: (v) => calls.push('setLoopMode:' + v),
    loopMode: 'off',
    audio, recAbTimer: null, loopPending: false, abActive: false,
  }, overrides || {});
  const sandbox = vm.createContext(ctx);
  // 注入真实 stopAB 源码，断言落在真实实现上
  vm.runInContext(stopABSrc + '\nthis.__stopAB = stopAB;', sandbox);
  ctx.stopAB = sandbox.__stopAB;
  vm.runInContext('(' + handlerSrc + ')()', sandbox, { timeout: 1000 });
  return { calls, timers, ctx, audio, recAudio };
}

function main() {
  console.log('=== A. 旧逻辑数据仿真（证明问题客观存在）===');
  const len = 4.30 - 0.88;
  const oldMs = Math.max(300, len * 1000 + 250);
  const newMs = Math.max(300, len * 1000 / 1.5 - 40);
  const realPlayMs = len * 1000 / 1.5;
  console.log('  句长 ' + len.toFixed(2) + 's，1.5x 实际播放 ' + realPlayMs.toFixed(0) + 'ms');
  console.log('  旧切换定时器 ' + oldMs + 'ms → 晚 ' + (oldMs - realPlayMs).toFixed(0) + 'ms（读到下一句）');
  console.log('  新切换定时器 ' + newMs.toFixed(0) + 'ms → 与句尾差 ' + (newMs - realPlayMs).toFixed(0) + 'ms');
  assert(oldMs - realPlayMs > 1000, '旧切换延迟误差未超过 1s，测试断言无效');

  console.log('\n=== B. 真实源码行为断言（修复前应为红）===');

  // B1：回放每次新建 blob URL，保证 play() 从 0 开始（跨端稳健兜底，不依赖 seek）。
  // 注：早期以为这是「少前面几秒」的修复，真实录音+ASR 证明根因在录制端
  // （麦克风预热期静音，见 trimLeadingSilence）；此处保留仅为稳健性约束。
  const playSrc = extractFunction(HTML, 'function playRecording(idx)');
  check(/URL\.createObjectURL\(item\.blob\)/.test(playSrc),
        '回放必须为每次播放新建 blob URL（跨端稳健地从 0 开始）');
  check(!/currentTime\s*=\s*0/.test(playSrc),
        '回放不得依赖 currentTime=0（不依赖平台相关的 seek 行为）');
  const onstopBody = extractFunction(HTML, 'async function toggleRecord()');
  check(!/r\.src\s*=\s*recStore\[recTarget\]\.url/.test(onstopBody),
        '录音结束时不得预置 recAudio.src（避免 WebView 竞态）');

  // B2：A/B 开始时必须清掉循环定时器，避免 loopResumeTimer 重新播放原音频
  const r1 = runAbHandler();
  check(r1.calls.includes('cancelBoundary'), 'A/B 开始必须取消句尾/循环定时器',
        '实际调用：' + JSON.stringify(r1.calls));
  check(r1.calls.includes('setLoopMode:off'), 'A/B 期间必须临时关闭循环（单句/整篇都要关）',
        '实际调用：' + JSON.stringify(r1.calls));

  // B3：切换时机必须按倍速折算，不能固定 +250ms
  const r2 = runAbHandler({
    el: (id) => id === 'recAudio' ? new MockMedia()
             : id === 'loop' ? { checked: false }
             : id === 'rate' ? { value: '1.5' } : {},
  });
  const switchMs = r2.timers.length ? r2.timers[0].ms : -1;
  check(switchMs > 0 && Math.abs(switchMs - newMs) < 60,
        'A/B 切换延迟必须按倍速折算（1.5x≈' + newMs.toFixed(0) + 'ms）',
        '实际 ' + switchMs + 'ms');

  // B4：切换回调里必须先彻底停掉原音频，再播放录音
  const r3 = runAbHandler();
  if (r3.timers.length) r3.timers[0].fn();
  const i = r3.calls.lastIndexOf('audio.pause');
  const j = r3.calls.lastIndexOf('playRecording:1');
  check(i >= 0 && j > i, '切换时必须先暂停原音频，再回放录音',
        '调用序列：' + JSON.stringify(r3.calls));
  check(r3.audio.paused === true, '切换后原音频必须处于暂停态');

  // B5：手动播放必须中断 A/B，防止录音插播
  const playSentenceSrc = extractFunction(HTML, 'function playSentence(i)');
  check(/recAbTimer/.test(playSentenceSrc) && /clearTimeout\(recAbTimer\)/.test(playSentenceSrc),
        '手动切句必须清掉 A/B 切换定时器');
  const playPauseSrc = extractFunction(HTML, 'function playPause()');
  check(/clearTimeout\(recAbTimer\)/.test(playPauseSrc),
        '手动播放/暂停必须清掉 A/B 切换定时器');

  // B6：录音开始前必须停掉原音频与循环，避免录进扬声器声音
  const toggleRecSrc = extractFunction(HTML, 'async function toggleRecord()');
  check(/stopAB\(\)/.test(toggleRecSrc) && /audio\.pause\(\)/.test(toggleRecSrc),
        '录音开始前必须停止 A/B 与原音频播放');

  console.log('\n通过 ' + passed + ' 项，失败 ' + failed + ' 项');
  if (failed) {
    console.log('（以上是修复前的预期红项；修复 index.html 后重跑应全绿）');
  }
  process.exit(failed ? 1 : 0);
}

main();
