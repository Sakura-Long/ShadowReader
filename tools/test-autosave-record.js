/**
 * 回归测试：录音完成后必须把裁剪结果自动落盘，否则重启服务后读回旧录音。
 *
 * 背景（用户实测 bug）：
 *   - v1.16 裁剪只发生在内存 recStore，onstop 没有保存动作。
 *   - 用户录音后直接点「我的」/A-B 听的是内存裁剪版 → 正常。
 *   - 重启服务 → loadPack → restoreRecordings 从磁盘 pack.json 读回未裁剪的旧 webm
 *     → 又变成「从 engineer 开始」。
 *
 * 断言策略：从 index.html 提取真实函数源码执行/检查，不做纯文本猜谜。
 *   修复前：onstop 无落盘调用 → 红；修复后 → 绿。
 *
 * 运行：node tools/test-autosave-record.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf-8');

let pass = 0, fail = 0;
function check(c, n, d) {
  if (c) { pass++; console.log('  PASS  ' + n); }
  else { fail++; console.log('  FAIL  ' + n + (d ? '\n        ' + d : '')); }
}

// 提取从 signature 开始、到配对大括号结束的函数体源码
function extractBlock(src, signature) {
  const start = src.indexOf(signature);
  if (start < 0) return null;
  let i = src.indexOf('{', start);
  if (i < 0) return null;
  let depth = 0, end = -1;
  for (; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  return end < 0 ? null : src.slice(start, end);
}

console.log('=== A. 旧逻辑复现（证明断言有效）===');
// 模拟旧 onstop：只写内存 recStore，无落盘
const oldOnstop = `rec.onstop = async ()=>{
  recStore[recTarget] = {blob:finalBlob};
  renderSentences(true);
};`;
const oldHasSave = /savePack|postPack|Store\.save|autoSaveRecordings|persistRecord/.test(oldOnstop);
check(!oldHasSave, '旧 onstop 不含任何落盘调用（断言基线成立）');

console.log('\n=== B. 真实源码断言（修复前应为红）===');
const onstop = extractBlock(HTML, 'rec.onstop = async () =>') || extractBlock(HTML, 'rec.onstop = async ()=>');
check(!!onstop, '能从 index.html 提取真实 onstop 函数体');
if (onstop) {
  // 核心断言：录音完成后必须触发落盘（自动保存当前方案的录音）
  const hasPersist = /\b(autoSaveRecordings|persistRecordings|savePack|postPack|Store\.save)\s*\(/.test(onstop);
  check(hasPersist, '录音 onstop 完成后必须调用落盘函数（否则重启后丢失裁剪结果）',
        '当前 onstop 只写内存 recStore，未落盘');
  // 落盘调用应位于录音成功存入 recStore 之后
  const storeAt = onstop.indexOf('recStore[target] = {blob:finalBlob');
  const persistAt = onstop.search(/\b(autoSaveRecordings|persistRecordings|savePack|postPack|Store\.save)\s*\(/);
  check(storeAt >= 0 && persistAt > storeAt,
        '落盘调用必须发生在录音存入 recStore 之后（保存的是裁剪后的 blob）',
        `store@${storeAt}, persist@${persistAt}`);
}

console.log('\n=== C. 自动保存函数行为断言 ===');
const autoFn = extractBlock(HTML, 'async function autoSaveRecordings()');
check(!!autoFn, '存在 autoSaveRecordings 自动保存函数');
if (autoFn) {
  check(/\bpostPack\s*\(|\bStore\.save\s*\(/.test(autoFn),
        '自动保存函数必须调用 postPack/Store.save 写入磁盘');
  check(/if\s*\(\s*!activePackId/.test(autoFn),
        '未关联方案时自动保存应安全跳过（不能弹 prompt 或误建方案）');
}

console.log(`\n结果: ${pass} PASS, ${fail} FAIL`);
process.exitCode = fail ? 1 : 0;
