/**
 * 回归测试：单句循环「句间间隔」里点停止必须真的停 + 新增「整篇循环」。
 *
 * 做法：从 index.html 里按大括号配平提取真实函数源码，放进 vm 沙箱执行，
 * 断言落在真实行为上（定时器排定时刻、播放/暂停调用、缓冲位置、按钮态）。
 * 运行：node tools/test-loop-modes.js
 *
 * 验收流程：
 *   1) 旧实现仿真必须复现「间隔期点停止反而续播」（否则断言无效）
 *   2) 新实现必须把这次点击解释为停止，并且整篇循环只在末句句尾回卷
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// 允许指向旧版本文件，用同一套断言验证「旧代码确实会红」
const HTML_PATH = process.env.SHADOW_HTML || path.join(__dirname, '..', 'index.html');
const HTML = fs.readFileSync(HTML_PATH, 'utf8');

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

let passed = 0, failed = 0;
function check(ok, label, detail) {
  if (ok) { passed++; console.log('  PASS  ' + label); }
  else { failed++; console.log('  FAIL  ' + label + (detail ? '  → ' + detail : '')); }
}
const near = (a, b, tol) => Math.abs(a - b) <= tol;

const REAL = [
  'function cancelBoundary()',
  'function loopTailEnd()',
  'function scheduleBoundary()',
  'function wrapToHead()',
  'function finishSentence(i)',
  'function playPause()',
  'function setLoopMode(mode, opts)',
  'function loopModeLabel(m)',
  'function toggleLoop()',
].map(sig => extractFunction(HTML, sig));

const LOOP_LEAD_MS = Number((HTML.match(/const LOOP_LEAD_MS\s*=\s*(\d+)/) || [])[1]);
if (!Number.isFinite(LOOP_LEAD_MS)) throw new Error('未能从 index.html 读取 LOOP_LEAD_MS');

function makeEnv(init) {
  init = init || {};
  const calls = [];
  const timers = [];
  let seq = 0;
  const audio = {
    paused: init.paused === undefined ? false : init.paused,
    currentTime: init.currentTime === undefined ? 0 : init.currentTime,
    duration: init.duration === undefined ? 0 : init.duration,
    play() { calls.push('play'); this.paused = false; return Promise.resolve(); },
    pause() { calls.push('pause'); this.paused = true; },
  };
  const boxes = { loop: { checked: false }, loopAll: { checked: false } };
  const ui = {
    loopBtn: { textContent: '', title: '', _active: false,
               classList: { toggle(cls, on) { ui.loopBtn._active = !!on; } },
               setAttribute() {} },
    playBtn: { textContent: '' },
    seek: { value: 0 },
  };
  const el = id => {
    if (id === 'loop' || id === 'loopAll') return boxes[id];
    if (id === 'rate') return { value: String(init.rate || 1) };
    if (id === 'gap') return { value: String(init.gap === undefined ? 0.4 : init.gap) };
    if (id === 'projSel') return { value: '' };
    return ui[id] || {};
  };
  const sandbox = {
    __calls: calls,
    __timers: timers,
    setTimeout(fn, ms) { timers.push({ id: ++seq, fn, ms, canceled: false }); return seq; },
    clearTimeout(id) { const t = timers.find(x => x.id === id); if (t) t.canceled = true; },
    el,
    audioInput: audio,
    Date, Math, JSON, Promise, console,
  };
  const prelude = `
    let audio = __audio;
    let sentences = __sentences;
    let currentIndex = __index;
    let loopMode = 'off', loopPending = __pending, bgHandoff = false;
    let boundaryTimer = null, loopResumeTimer = __resumeTimer || null;
    let recAbTimer = null;
    const LOOP_MODES = ['off','sentence','all'];
    const LOOP_LEAD_MS = ${LOOP_LEAD_MS};
    function toast(m){ __calls.push('toast:' + m); }
    function prepareBackground(f){ __calls.push('prepareBackground:' + (f ? 'force' : 'auto')); }
    function setCurrent(i){ currentIndex = i; __calls.push('setCurrent:' + i); }
    function isNative(){ return false; }
  `;
  sandbox.__audio = audio;
  sandbox.__sentences = init.sentences || [];
  sandbox.__index = init.index === undefined ? -1 : init.index;
  sandbox.__pending = !!init.pending;
  sandbox.__resumeTimer = init.resumeTimer || null;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(prelude + '\n' + REAL.join('\n\n') + `
    this.__api = {
      playPause, setLoopMode, toggleLoop, scheduleBoundary, finishSentence, wrapToHead,
      state: () => ({ loopMode, loopPending, currentIndex, boundaryTimer, loopResumeTimer,
                      paused: audio.currentTime === null ? true : audio.paused,
                      currentTime: audio.currentTime }),
      set: o => { if (o.sentences) sentences = o.sentences;
                  if (o.currentIndex !== undefined) currentIndex = o.currentIndex;
                  if (o.loopMode) loopMode = o.loopMode;
                  if (o.loopPending !== undefined) loopPending = o.loopPending; }
    };`, ctx, { timeout: 2000 });
  return { api: sandbox.__api, audio, ui, boxes, calls, timers, sandbox };
}

const SENTS = [
  { text: 'A', start: 0.0, end: 1.0 },
  { text: 'B', start: 1.2, end: 2.0 },
  { text: 'C', start: 2.2, end: 3.0 },
];

function main() {
  console.log('=== A. 旧实现仿真：间隔期点停止会「继续播放」（证明测试有效）===');
  {
    const env2 = makeEnv({ paused: true, currentTime: 0, index: 0, pending: true, sentences: SENTS });
    const oldBody = `
      if (audio.paused) {
        if (loopPending) { cancelBoundary(); loopPending = false; }
        if (currentIndex >= 0 && audio.currentTime >= sentences[currentIndex].end - 0.05) {
          audio.currentTime = sentences[currentIndex].start;
        }
        audio.play().catch(() => {});
        el('playBtn').textContent = '❚❚';
      } else {
        audio.pause(); el('playBtn').textContent = '▶';
      }`;
    vm.runInContext('(function(){\n' + oldBody + '\n})()', vm.createContext({
      audio: env2.audio, el: id => (id === 'playBtn' ? env2.ui.playBtn : ({ value: 1 })[id]) || {},
      sentences: SENTS, currentIndex: 0, loopPending: true, cancelBoundary() {},
    }));
    check(env2.calls.includes('play'),
          '旧实现在间隔期点停止会调用 audio.play()（复现 bug）',
          '实际调用：' + JSON.stringify(env2.calls));
  }

  console.log('\n=== B. 新实现：间隔期点停止必须真停 ===');
  {
    const env = makeEnv({ paused: true, currentTime: 0, index: 0, pending: true, sentences: SENTS });
    env.api.playPause();
    check(!env.calls.includes('play'), '不得再拉起 audio.play()', '实际调用：' + JSON.stringify(env.calls));
    check(env.api.state().loopPending === false, 'loopPending 必须清零（否则按钮态与循环状态脱节）');
    check(env.ui.playBtn.textContent === '▶', '按钮图标必须变成 ▶');
    check(env.calls.includes('prepareBackground:auto'), '必须把「已暂停」同步给原生后台服务');
  }

  console.log('\n=== C. 正常暂停态点播放仍然要能播 ===');
  {
    const env = makeEnv({ paused: true, currentTime: 0.3, index: 0, sentences: SENTS });
    env.api.playPause();
    check(env.calls.includes('play'), '应调用 audio.play()');
    check(env.ui.playBtn.textContent === '❚❚', '按钮图标应为 ❚❚');
    check(near(env.audio.currentTime, 0.3, 1e-6), '未到句尾时不得重定位', 'currentTime=' + env.audio.currentTime);
  }
  {
    const env = makeEnv({ paused: true, currentTime: 1.0, index: 0, sentences: SENTS });
    env.api.playPause();
    check(near(env.audio.currentTime, 0.0, 1e-6), '停在句尾后点播放应回到句首', 'currentTime=' + env.audio.currentTime);
  }

  console.log('\n=== D. 模式切换与控件同步 ===');
  {
    const env = makeEnv({ sentences: SENTS });
    env.api.setLoopMode('all');
    check(env.api.state().loopMode === 'all', '模式应为 all');
    check(env.boxes.loop.checked === false, '切到整篇后「单句循环」复选框必须取消');
    check(env.boxes.loopAll.checked === true, '「整篇循环」复选框必须勾上');
    check(env.ui.loopBtn.textContent === '🔁 整篇', '移动端按钮文案应为「🔁 整篇」', env.ui.loopBtn.textContent);
    check(env.ui.loopBtn._active === true, '移动端按钮必须高亮');
    check(env.calls.includes('toast:循环模式：整篇循环'), '应提示当前模式');
    env.api.toggleLoop();
    check(env.api.state().loopMode === 'off', '整篇 → 下一个状态应为 off');
  }
  {
    const env = makeEnv({ sentences: SENTS });
    env.api.setLoopMode('sentence');
    check(env.boxes.loop.checked === true && env.boxes.loopAll.checked === false,
          '切到单句后两个复选框必须互斥');
    env.api.toggleLoop();
    check(env.api.state().loopMode === 'all', '单句 → 下一个状态应为整篇');
  }

  console.log('\n=== E. 整篇循环的回卷点是「最后一句句尾」，不是当前句句尾 ===');
  {
    const env = makeEnv({ paused: false, currentTime: 0.5, index: 0, sentences: SENTS, duration: 3.2 });
    env.api.setLoopMode('all');
    const t = env.timers.filter(x => !x.canceled).pop();
    check(!!t, '必须排定句尾定时器');
    check(t && near(t.ms, 2460, 3), '回卷定时器应 = (3.0-0.5)/1×1000-40 ≈ 2460ms', t && t.ms + 'ms');
    check(t && t.ms > 2000, '若按当前句(1.0s)排定只会有 460ms，必须按末句排定');
  }
  {
    const env = makeEnv({ paused: false, currentTime: 0.5, index: 0, sentences: SENTS,
                          duration: 3.2, rate: 1.5 });
    env.api.setLoopMode('all');
    const t = env.timers.filter(x => !x.canceled).pop();
    check(t && near(t.ms, (3.0 - 0.5) / 1.5 * 1000 - 40, 3),
          '倍速 1.5x 时必须按倍速折算回卷时刻', t && t.ms + 'ms');
  }

  console.log('\n=== F. 回卷动作：不暂停、不等间隔、直接续播 ===');
  {
    const env = makeEnv({ paused: false, currentTime: 2.99, index: 2, sentences: SENTS, duration: 3.2 });
    env.api.setLoopMode('all');
    env.timers.filter(x => !x.canceled).pop().fn();
    check(near(env.audio.currentTime, 0.0, 1e-6), '回卷后播放头必须落在第一句起点',
          'currentTime=' + env.audio.currentTime);
    check(!env.calls.includes('pause'), '整篇回卷不得暂停（否则听感被拆成一句一停）',
          '实际调用：' + JSON.stringify(env.calls));
    check(env.calls.includes('setCurrent:0'), '当前句高亮必须切回第 1 句');
    check(env.ui.playBtn.textContent === '❚❚', '按钮应保持播放态');
    const next = env.timers.filter(x => !x.canceled).pop();
    check(next && near(next.ms, 2960, 3), '回卷后必须立刻重排下一次回卷', next && next.ms + 'ms');
  }

  console.log('\n=== G. 单句循环行为不得被改动 ===');
  {
    const env = makeEnv({ paused: false, currentTime: 0.5, index: 0, sentences: SENTS, duration: 3.2 });
    env.api.setLoopMode('sentence');
    const t = env.timers.filter(x => !x.canceled).pop();
    check(t && near(t.ms, 460, 3), '单句循环仍按当前句句尾排定（(1.0-0.5)×1000-40=460ms）', t && t.ms + 'ms');
    t.fn();
    check(env.calls.includes('pause'), '单句循环句尾必须暂停');
    check(near(env.audio.currentTime, 0.0, 1e-6), '句尾回跳必须落在本句起点');
    const gap = env.timers.filter(x => !x.canceled).pop();
    check(gap && gap.ms === 400, '必须按「间隔」设置等待后续播（默认 0.4s）', gap && gap.ms + 'ms');
    gap.fn();
    check(env.calls.includes('play'), '间隔后必须自动续播');
    check(env.ui.playBtn.textContent === '❚❚', '续播后按钮应为 ❚❚');
  }
  {
    const env = makeEnv({ paused: false, currentTime: 0.2, index: 1, sentences: SENTS, duration: 3.2 });
    env.api.playPause();   // 直接暂停
    check(env.calls.includes('pause'), '播放中点暂停必须生效');
    const before = env.calls.length;
    env.api.playPause();   // 再点播放
    check(env.calls.slice(before).includes('play'), '暂停后点播放必须恢复');
  }

  console.log('\n=== H. 不循环模式不得排任何边界定时器 ===');
  {
    const env = makeEnv({ paused: false, currentTime: 0.5, index: 0, sentences: SENTS, duration: 3.2 });
    env.api.setLoopMode('off', { silent: true });
    check(env.api.state().boundaryTimer === null, '不循环时不得排定定时器');
    check(env.timers.length === 0, '不应存在任何定时器');
  }

  console.log('\n=== I. 文件播完（ended）兜底：整篇循环回到第一句 ===');
  {
    const handler = extractArrow(HTML, "audio.addEventListener('ended', ");
    const env = makeEnv({ paused: true, currentTime: 3.2, index: 2, sentences: SENTS, duration: 3.2 });
    env.api.setLoopMode('all', { silent: true });
    vm.runInContext('(' + handler + ')()', vm.createContext({
      loopMode: 'all', sentences: SENTS, audio: env.audio, el: id => env.ui[id] || {},
      wrapToHead: () => env.api.wrapToHead(),
    }));
    check(near(env.audio.currentTime, 0.0, 1e-6), 'ended 后必须回到第一句起点');
    check(env.calls.includes('play'), 'ended 后必须重新播放');
  }
  {
    const handler = extractArrow(HTML, "audio.addEventListener('ended', ");
    const env = makeEnv({ paused: true, currentTime: 3.2, index: 2, sentences: SENTS, duration: 3.2 });
    vm.runInContext('(' + handler + ')()', vm.createContext({
      loopMode: 'off', sentences: SENTS, audio: env.audio, el: id => env.ui[id] || {},
      wrapToHead: () => env.api.wrapToHead(),
    }));
    check(env.calls.length === 0, '不循环时 ended 不得回卷', JSON.stringify(env.calls));
    check(env.ui.playBtn.textContent === '▶', '不循环时 ended 只把图标复位');
  }

  console.log('\n=== J. 方案持久化：整篇循环要随方案存/取 ===');
  {
    const snap = extractFunction(HTML, 'async function currentPackSnapshot()');
    check(/loopAll\s*:\s*loopMode\s*===\s*'all'/.test(snap), '方案快照必须写入 loopAll');
    const cmp = extractFunction(HTML, 'function snapshotEqualsPack(pack, snap)');
    const mk = loopAll => ({
      text: 't', sentences: [{ text: 'a', start: 0, end: 1 }],
      settings: { thresh: '1', minSil: '1', rate: '1', gap: '0.4', loop: false, loopAll },
      audioName: 'a.mp3', recordings: {},
    });
    const run = (a, b) => vm.runInContext('(function(){' + cmp + '; return snapshotEqualsPack;})()',
      vm.createContext({}))(a, b);
    check(run(mk(false), mk(false)) === true, 'loopAll 相同时应判定为一致');
    check(run(mk(false), mk(true)) === false, 'loopAll 变化必须触发「有未保存改动」判定');
  }

  console.log('\n=== K. 界面与原生桥接的静态约束 ===');
  {
    check(/id="loopAll"/.test(HTML), '桌面端必须有「整篇循环」复选框');
    check(/id="loop"/.test(HTML), '桌面端必须保留「单句循环」复选框');
    check(/setLoop\(\{\s*loop:one,\s*loopAll:all\s*\}\)/.test(HTML), '原生桥必须同时上报 loop 与 loopAll');
    check(/loopAll:\s*loopMode==='all'/.test(HTML), '原生 prepare 必须带 loopAll');
    const svc = fs.readFileSync(path.join(__dirname, '..', 'android/app/src/main/java/com/shadowreader/app/PlaybackService.java'), 'utf8');
    check(/if \(index >= starts\.length && loopAll && starts\.length > 0\) index = 0;/.test(svc),
          '原生服务：整篇循环必须在末句后回到第 1 句');
    check(/prefLoopAll = loopAll;/.test(svc), '原生服务：loopAll 必须随运行状态持久化给 restore()');
  }

  console.log('\n通过 ' + passed + ' 项，失败 ' + failed + ' 项');
  process.exit(failed ? 1 : 0);
}

try { main(); }
catch (e) { console.log('\n✗ 测试中止：' + e.message); process.exit(2); }
