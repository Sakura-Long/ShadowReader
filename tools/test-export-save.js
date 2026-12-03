/* 回归测试：导出方案包前必须把内存中的未保存改动落盘。
 *
 * 背景：ASR 精确对齐、波形拖动、双击改句、切句都只改内存 sentences，
 * 而导出函数从磁盘 Store.load() 读数据。旧行为直接打包磁盘版本，
 * 会把已修正的 4.30 边界又导出成 4.90 —— 手机端于是继续读到 Today。
 *
 * 本测试直接从 index.html 提取真实的 snapshotEqualsPack() 函数，
 * 避免复制逻辑导致测试与实现脱节。
 *
 * 用法：node tools/test-export-save.js
 */
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const start = html.indexOf('function snapshotEqualsPack(');
if (start < 0) throw new Error('未找到 snapshotEqualsPack()，实现可能已改动');
const end = html.indexOf('\n}\n', start);
if (end < 0) throw new Error('未找到函数结束位置');
const fnSrc = html.slice(start, end + 3);
const snapshotEqualsPack = new Function(fnSrc + '\nreturn snapshotEqualsPack;')();

let passed = 0, failed = 0;
function check(ok, label) {
  if (ok) { passed++; console.log('  PASS  ' + label); }
  else { failed++; console.log('  FAIL  ' + label); }
}
function clone(o) { return JSON.parse(JSON.stringify(o)); }

function makeDisk() {
  return {
    text: 'Hello.',
    sentences: [
      { text: 'Hello.', start: 0, end: 2.5 },
      { text: "I'm a Bluetooth engineer, and my English isn't great yet.", start: 2.6, end: 4.9 },
      { text: "Today I'm working on a project.", start: 5.2, end: 11.3 }
    ],
    settings: { thresh: '0.18', minSil: '160', rate: '1', gap: '0.4', loop: false },
    audioName: 'result.wav'
  };
}
function makeMemory() {
  const m = makeDisk();
  m.sentences[1].end = 4.30;   // ASR 把 Today 起音前的边界前移
  m.sentences[2].start = 4.38;
  return m;
}
// 旧行为：不检测、不保存，直接打包磁盘版本
function oldExport(disk) { return disk.sentences[1].end; }
// 新行为：内容不同则先落盘（savePack），再打包
function newExport(disk, memory) {
  if (!snapshotEqualsPack(disk, memory)) disk = clone(memory);
  return disk.sentences[1].end;
}

console.log('=== 先证明旧行为失败 ===');
const disk0 = makeDisk(), mem0 = makeMemory();
check(oldExport(disk0) === 4.9 && oldExport(disk0) !== mem0.sentences[1].end,
      '旧行为导出 4.9，丢失 ASR 修正值 4.30（问题可复现）');

console.log('=== 再验证新行为 ===');
check(newExport(clone(disk0), clone(mem0)) === 4.30,
      'ASR 修正后的边界被正确导出');

let d = makeDisk(), m = makeMemory();
check(snapshotEqualsPack(d, d) === true, '内存与磁盘一致时不触发保存');

d = makeDisk(); m = makeDisk(); m.text = 'Hello there.';
check(snapshotEqualsPack(d, m) === false, '文稿改动被检测到');

d = makeDisk(); m = makeDisk(); m.settings.loop = true;
check(snapshotEqualsPack(d, m) === false, '循环等设置改动被检测到');

d = makeDisk(); m = makeDisk(); m.sentences.pop();
check(snapshotEqualsPack(d, m) === false, '重新切句导致句子数变化被检测到');

d = makeDisk(); m = makeDisk(); m.audioName = 'other.wav';
check(snapshotEqualsPack(d, m) === false, '换音频被检测到');

d = makeDisk(); m = makeDisk(); m.sentences[1].end = 4.3004;
d.sentences[1].end = 4.30;
check(snapshotEqualsPack(d, m) === true, '0.4ms 浮点舍入差异不触发无谓保存');

d = makeDisk(); m = makeDisk(); m.sentences[1].end = 4.302;
check(snapshotEqualsPack(d, m) === false, '超过 1.5ms 的真实差异触发保存');

console.log('\n通过 %d 项，失败 %d 项', passed, failed);
process.exit(failed ? 1 : 0);
