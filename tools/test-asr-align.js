/* ASR 精确对齐判定逻辑回归测试（纯逻辑仿真，不依赖麦克风/浏览器）。
   验证：保守前移规则 + 交叉验证能修正真越界边界、拒绝误命中。 */
const assert = require('assert');

function normWords(s){
  return String(s||'').toLowerCase().replace(/[^a-z0-9 ]/g,' ').split(/\s+/).filter(Boolean);
}
function firstAnchor(text){
  const skip = new Set(['the','and','for','was','had','you','im','ive','its','our','out','got','not']);
  for(const w of normWords(text)) if(w.length>=3 && !skip.has(w)) return w;
  return null;
}

// 仿真：给定某边界的 ASR 证据，判定是否前移
function decide({text, rmsStart, SHIFT_MIN=0.15, SEARCH_BACK=1.8, found, candTxt, rmsTxt}){
  const anchor = firstAnchor(text);
  if(!anchor) return {changed:false, reason:'无锚词'};
  const shift = rmsStart - (found===null ? rmsStart : found);
  if(found===null || shift < SHIFT_MIN || shift > SEARCH_BACK)
    return {changed:false, reason:'起音未明显早于RMS'};
  const candHit = normWords(candTxt).indexOf(anchor)>=0;
  const rmsHit  = normWords(rmsTxt).indexOf(anchor)>=0;
  if(!candHit) return {changed:false, reason:'候选点未命中锚词'};
  if(rmsHit)   return {changed:false, reason:'RMS点已命中(边界本就正确)'};
  return {changed:true, anchor, end:+(found-0.06).toFixed(2), start:+(found+0.02).toFixed(2)};
}

let pass=0, fail=0;
function t(name, fn){
  try{ fn(); console.log('  PASS  ' + name); pass++; }
  catch(e){ console.log('  FAIL  ' + name + ' -> ' + e.message); fail++; }
}

console.log('=== ASR 对齐判定逻辑回归测试 ===');
// 场景1：真越界（today），RMS=5.20，起音=4.36，应前移
t('真越界：today 起音早于 RMS，交叉验证通过 → 前移', ()=>{
  const r = decide({
    text:"Today, I'm forcing myself to record",
    rmsStart:5.20, found:4.36,
    candTxt:"Today, I'm.", rmsTxt:"I'm forcing myself to."
  });
  assert.strictEqual(r.changed, true);
  assert.strictEqual(r.anchor, 'today');
  assert.strictEqual(r.end, 4.30);
  assert.strictEqual(r.start, 4.38);
});
// 场景2：误命中（see），候选点 ASR 无该词 → 拒绝
t('误命中：候选点未识别到锚词 → 不改动', ()=>{
  const r = decide({
    text:"See you in the next one!",
    rmsStart:55.60, found:53.88,
    candTxt:"ciation sounds weird.", rmsTxt:"Please roast me in the."
  });
  assert.strictEqual(r.changed, false);
  assert.strictEqual(r.reason, '候选点未命中锚词');
});
// 场景3：RMS 点本身就命中（边界正确）→ 不改动
t('边界本就正确：RMS点也命中锚词 → 不改动', ()=>{
  const r = decide({
    text:"Lately, I finally made myself",
    rmsStart:26.48, found:25.64,
    candTxt:"Lately, I.", rmsTxt:"Lately, I finally."
  });
  assert.strictEqual(r.changed, false);
  assert.strictEqual(r.reason, 'RMS点已命中(边界本就正确)');
});
// 场景4：起音偏移不足 0.15s → 不改动
t('偏移不足阈值 → 不改动', ()=>{
  const r = decide({
    text:"Turns out, I had plenty",
    rmsStart:36.70, found:36.62,
    candTxt:"Turns out.", rmsTxt:"Turns out."
  });
  assert.strictEqual(r.changed, false);
  assert.strictEqual(r.reason, '起音未明显早于RMS');
});
// 场景5：首词提取跳过虚词，取到有辨识度实词
t('首词提取：跳过 I/you 等虚词', ()=>{
  assert.strictEqual(firstAnchor("I'm a Bluetooth engineer"), 'bluetooth');
  assert.strictEqual(firstAnchor("To be honest, I used"), 'honest');
  assert.strictEqual(firstAnchor("I've been working for"), 'been');
});
// 场景6：单调性——前移后前句 end < 后句 start
t('前移后边界自洽：end < start', ()=>{
  const r = decide({
    text:"Today, I'm forcing", rmsStart:5.20, found:4.36,
    candTxt:"Today, I'm.", rmsTxt:"I'm forcing"
  });
  assert.ok(r.end < r.start, `${r.end} < ${r.start}`);
});

console.log(`\n通过 ${pass} / ${pass+fail}`);
process.exit(fail?1:0);
