/**
 * 回归测试：录音完整性检测（asrCoverage）。
 *
 * 用户场景：rec_1 原始录音物理缺失前半句（只录到 "Yeah, but my English isn't great"），
 * 完整文稿是 "I'm a Bluetooth engineer, and my English isn't great yet."
 * 代码无法补回不存在的声音，但必须能识别"开头缺词"并提示重录。
 *
 * 从 index.html 提取真实的 asrNormWords / asrWordClose / asrMeaningfulList / asrCoverage
 * 源码在 VM 中执行，用真实 ASR 结果做断言。
 *
 * 运行：node tools/test-recording-completeness.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf-8');
let pass = 0, fail = 0;
function check(cond, name, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail ? ' | ' + detail : '')); }
}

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

// ASR_SKIP 是常量声明，单独提取
const skipLine = (HTML.match(/const ASR_SKIP = new Set\(\[[^\]]*\]\);/) || [])[0];
const fns = [
  extractFunction(HTML, 'function asrNormWords'),
  extractFunction(HTML, 'function asrWordClose'),
  extractFunction(HTML, 'function asrMeaningfulList'),
  extractFunction(HTML, 'function asrCoverage'),
];
if (!skipLine || fns.some(f => !f)) {
  console.log('提取源码失败：' + [skipLine, ...fns].map(x => !!x).join(','));
  process.exit(2);
}

const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(skipLine + '\n' + fns.join('\n') + '\nthis.asrCoverage = asrCoverage;', sandbox);
const asrCoverage = sandbox.asrCoverage;

console.log('=== 录音完整性检测回归测试 ===');

const fullText = "I'm a Bluetooth engineer, and my English isn't great yet.";

// C1：用户真实坏录音的 ASR 结果 —— 必须判为"没录全"，且缺的是开头实词
const bad = asrCoverage(fullText, "Yeah, but my English isn't great.");
check(bad.enough === false, '缺前半句的真实录音判为「没录全」', JSON.stringify(bad));
check(bad.missingHead.includes('bluetooth') || bad.missingHead.includes('engineer'),
      '缺失开头定位到 bluetooth/engineer', JSON.stringify(bad.missingHead));
check(bad.coverage < 0.6, '覆盖率明显偏低', 'coverage=' + bad.coverage.toFixed(2));

// C2：完整录音的 ASR 结果 —— 应判为合格
const good = asrCoverage(fullText,
  "I'm a Bluetooth engineer and my English isn't great yet.");
check(good.enough === true, '完整录音判为「完整」', JSON.stringify(good));

// C3：ASR 拼写近似（pronunciation / pronounciation）不应误判为缺词
const pron = asrCoverage(
  'If my pronunciation sounds weird, please roast me in the comments.',
  'If my pronounciation sounds weird please roast me in the comments.');
check(pron.enough === true, 'ASR 拼写近似不误判缺词', JSON.stringify(pron));

// C4：空识别（服务异常返回空）—— 应判为没录全，而不是崩溃
const empty = asrCoverage(fullText, '');
check(empty.enough === false, '空识别结果判为没录全', JSON.stringify(empty));

console.log('\n结果: ' + pass + ' PASS, ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);
