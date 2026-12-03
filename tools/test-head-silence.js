// 回归测试：录音头部静音裁剪。
// 直接读取 index.html 里真实的 trimLeadingSilence 源码执行，不做字符串匹配。
// 必须先证明：当前未修复的代码上没有裁剪 -> 断言变红；修复后全绿。
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf-8');

let pass = 0, fail = 0;
function check(cond, name, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail ? '\n        ' + detail : '')); }
}

// 从 index.html 提取函数源码
function extractFunction(src, signature) {
  const start = src.indexOf(signature);
  if (start < 0) return null;
  let depth = 0, i = src.indexOf('{', start), end = -1;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  return end > 0 ? src.slice(start, end) : null;
}

// 构造一个假的 AudioBuffer：samples 为 0..1 的振幅数组
function makeBuffer(samples, sampleRate) {
  return {
    length: samples.length,
    sampleRate,
    numberOfChannels: 1,
    getChannelData() { return Float32Array.from(samples); }
  };
}

console.log('=== 录音头部静音裁剪回归测试 ===');

const fnSrc = extractFunction(HTML, 'function trimLeadingSilence');
if (!fnSrc) {
  console.log('  FAIL  index.html 中找不到 trimLeadingSilence 函数（修复尚未实现）');
  process.exit(1);
}

// 在隔离环境执行真实函数。它依赖 AudioContext 编码 WAV，这里注入 mock。
function runTrim(samples, opts) {
  const o = opts || {};
  const sampleRate = o.sampleRate || 16000;
  const buffer = makeBuffer(samples, sampleRate);
  const decodeAudioData = async () => buffer;

  // 简化的 WAV 编码 mock：返回带 duration 标记的假 blob，便于断言裁剪量
  const encodeCalls = [];
  const ctx = {
    decodeAudioData,
    sampleRate,
    close() {},
    createBuffer(ch, len, sr) {
      return {
        length: len, sampleRate: sr, numberOfChannels: ch,
        getChannelData() { return new Float32Array(len); }
      };
    }
  };
  const FakeCtx = function () { return ctx; };
  const sandbox = {
    window: { AudioContext: FakeCtx, webkitAudioContext: null },
    AudioContext: FakeCtx,
    webkitAudioContext: null,
    Blob: function (parts, meta) { this.parts = parts; this.meta = meta; this.size = (parts && parts[0] && parts[0].byteLength) || 0; },
    console,
    Math,
    Uint8Array, DataView, ArrayBuffer, Float32Array,
    encodeWav: (buf) => {
      encodeCalls.push({ startSec: null, totalSec: buf.length / buf.sampleRate });
      return { __mock: true };
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(fnSrc + '\n;globalThis.__result = trimLeadingSilence;', sandbox);
  const res = sandbox.__result(buffer, o);
  return Promise.resolve({ res, encodeCalls });
}

(async () => {
  const sr = 16000;
  const silence = n => new Array(n).fill(0);
  const tone = n => Array.from({ length: n }, (_, i) => 0.5 * Math.sin(2 * Math.PI * 440 * i / sr));

  // T1：头部 1.75 秒静音 + 后面有声（复刻用户第二句真实情况）-> 必须裁掉约 1.75 秒
  {
    const s = [...silence(sr * 1.75), ...tone(sr * 3)];
    const { res, encodeCalls } = await runTrim(s, { sampleRate: sr });
    const startSec = encodeCalls.length ? encodeCalls[0].startSec : (res && res.trimStartSec);
    check(startSec !== undefined && startSec >= 1.5 && startSec <= 1.85,
      'T1 头部1.75s静音必须被裁剪（约1.5~1.85s）', '实际 trimStart=' + startSec);
  }

  // T2：全程静音 -> 必须判为空，不能存一段静音
  {
    const s = silence(sr * 2);
    const { res, encodeCalls } = await runTrim(s, { sampleRate: sr });
    const empty = res && (res.empty === true);
    check(empty || encodeCalls.length === 0,
      'T2 全程静音必须判定为空录音', 'res=' + JSON.stringify(res) + ' encodeCalls=' + encodeCalls.length);
  }

  // T3：从头就有声 -> 不应裁剪（trimStart≈0，或与原长一致）
  {
    const s = tone(sr * 3);
    const { res, encodeCalls } = await runTrim(s, { sampleRate: sr });
    const startSec = encodeCalls.length ? encodeCalls[0].startSec : (res && res.trimStartSec);
    check(startSec !== undefined && startSec <= 0.2,
      'T3 从头有声不应裁剪（trimStart<=0.2s）', '实际 trimStart=' + startSec);
  }

  // T4：短促静音 <0.5s 属于正常起音，不应误裁
  {
    const s = [...silence(sr * 0.3), ...tone(sr * 2)];
    const { res, encodeCalls } = await runTrim(s, { sampleRate: sr });
    const startSec = encodeCalls.length ? encodeCalls[0].startSec : (res && res.trimStartSec);
    check(startSec !== undefined && startSec <= 0.35,
      'T4 短静音<=0.3s不应误裁', '实际 trimStart=' + startSec);
  }

  console.log('\n结果: ' + pass + ' PASS, ' + fail + ' FAIL');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常:', e); process.exit(2); });
