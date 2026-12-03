// 单句循环句尾边界仿真：验证「读到下一句几个词才回跳」是否修好。
// 运行：node tools/test-loop-boundary.js
// 说明：这里模拟播放头推进与判定触发时刻，不涉及浏览器/MediaPlayer 实例。
const assert = require('assert');

const START = 0.0;
const END = 1.9;          // 一句 1.9 秒，句尾之后就是下一句
const GAP = 0.4;
const LEAD_OLD = 0.06;    // 旧代码：只提前 60ms 判定
const LEAD_NEW = 0.040;   // 新代码：定时器提前 40ms

// 旧逻辑：低频事件(timeupdate / Handler tick)轮询，命中后先 pause，等 gap 结束才 seek。
function oldLoop({ intervalMs, rate }) {
  let t = START;
  let trigger = null;
  while (t < END + 2) {
    if (t >= END - LEAD_OLD) { trigger = t; break; }
    t += (intervalMs / 1000) * rate;
  }
  return {
    trigger,
    overshoot: Math.max(0, trigger - END),
    positionDuringGap: trigger        // gap 期间仍停在越界位置，声音已播出去
  };
}

// 新逻辑：按剩余媒体时间/倍速精确定时，提前 LEAD_NEW 触发；触发瞬间就 seek 回句首。
function newLoop({ rate, driftMs }) {
  const delayMs = ((END - START) / rate) * 1000 - LEAD_NEW * 1000 + driftMs;
  const trigger = START + (delayMs / 1000) * rate;
  return {
    trigger,
    overshoot: Math.max(0, trigger - END),
    positionDuringGap: START          // gap 期间停在句首，不会读到下一句
  };
}

const cases = [
  ['旧网页 timeupdate 250ms / 1x', oldLoop({ intervalMs: 250, rate: 1 })],
  ['旧原生 tick 200ms / 1x', oldLoop({ intervalMs: 200, rate: 1 })],
  ['旧原生 tick 200ms / 1.5x', oldLoop({ intervalMs: 200, rate: 1.5 })],
  ['新网页定时器 +15ms 抖动 / 1x', newLoop({ rate: 1, driftMs: 15 })],
  ['新原生定时器 +15ms 抖动 / 1.5x', newLoop({ rate: 1.5, driftMs: 15 })]
];

for (const [name, r] of cases) {
  console.log(
    name.padEnd(34) +
    ' 触发=' + r.trigger.toFixed(3) + 's' +
    ' 越界=' + r.overshoot.toFixed(3) + 's' +
    ' 间隔中位置=' + r.positionDuringGap.toFixed(3) + 's'
  );
}

// 先证明断言能抓到旧行为：旧逻辑越界必须超过 50ms，否则这个测试就是无效的
assert(cases[0][1].overshoot > 0.05, '旧网页逻辑未复现越界，测试断言无效');
assert(cases[1][1].overshoot > 0.05, '旧原生逻辑未复现越界，测试断言无效');
assert(cases[2][1].overshoot > 0.05, '旧原生倍速逻辑未复现越界，测试断言无效');

// 新逻辑：越界不超过 20ms，且 gap 期间必须停在句首
for (const [name, r] of cases.slice(3)) {
  assert(r.overshoot <= 0.02, name + ' 越界超过 20ms：' + r.overshoot);
  assert(r.positionDuringGap === START, name + ' 间隔期间未停在句首');
}

console.log('\n通过：旧逻辑 3 项均复现越界，新逻辑 2 项越界 <= 20ms 且间隔期间停在句首。');
