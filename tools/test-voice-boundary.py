"""回归测试：句子边界不能把下一句开头包含进循环区间。

历史：旧边界取静音段中心 5.05s，距 Today 起音仅 0.15s，150ms 延迟就会越界；
v1.10 改为贴合静音起止（4.90/5.20）。v1.11 用 ASR 证实那段"静音"其实是
To-day 词内停顿，真边界在 4.40-4.50（被 minSil 过滤），于是进一步前移到
ASR 定位的真实起音。本测试验证：当前方案边界早于词内停顿、不越界、全局不重叠。

用法：python tools/test-voice-boundary.py
"""
import os, sys, json, wave, array, math

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, 'tools'))
from realign_pack import load_pcm, smooth, quantile

DIR = os.path.join(ROOT, '方案库', 'pmx3fizaja16h')


def silence_segments():
    wav = os.path.join(DIR, 'result.wav')
    sr, raw = load_pcm(wav)
    frame = int(sr * 0.02)
    rms = []
    for i in range(0, len(raw), frame):
        j = min(i + frame, len(raw))
        rms.append(math.sqrt(sum(v * v for v in raw[i:j]) / (j - i)))
    sm = smooth(rms, 2)
    pack = json.load(open(os.path.join(DIR, 'pack.json'), encoding='utf-8'))
    thr = quantile(sm, 0.10) + (quantile(sm, 0.90) - quantile(sm, 0.10)) * float(pack['settings']['thresh'])
    min_sil = float(pack['settings']['minSil']) / 1000
    segs, st = [], -1
    for i, v in enumerate(sm):
        if v < thr:
            if st < 0:
                st = i
        else:
            if st >= 0:
                if (i - st) * frame / sr >= min_sil:
                    segs.append((st * frame / sr, i * frame / sr))
                st = -1
    return segs


def check(cond, label):
    print(('  PASS  ' if cond else '  FAIL  ') + label)
    if not cond:
        raise AssertionError(label)


def main():
    segs = silence_segments()
    # 找到 4.9-5.2 这一段：它分隔「yet.」与「Today」
    gap_seg = next((a, b) for a, b in segs if 4.7 < a < 5.1 and 5.1 < b < 5.4)
    sil_start, next_voice = gap_seg
    old_boundary = (sil_start + next_voice) / 2
    delay = 0.15  # 实测中常见的定时器/解码延迟上限

    print('分隔静音段：%.3f - %.3f' % (sil_start, next_voice))
    print('旧边界(中心)：%.3f   Today 起音：%.3f   余量：%.3fs' %
          (old_boundary, next_voice, next_voice - old_boundary))

    # 1. 先证明旧逻辑会失败
    check(old_boundary + delay >= next_voice,
          '旧算法在 150ms 延迟下播放头越过 Today 起音（复现用户听到的现象）')

    old_pack = json.load(open(os.path.join(DIR, 'pack.json.bak'), encoding='utf-8'))
    s2_old = old_pack['sentences'][1]
    check(abs(s2_old['end'] - old_boundary) < 0.01,
          '旧方案第二句 end 确实等于静音段中心')

    # 2. 当前方案（ASR 修正后）必须早于词内停顿，不越界
    new_pack = json.load(open(os.path.join(DIR, 'pack.json'), encoding='utf-8'))
    s2 = new_pack['sentences'][1]
    s3 = new_pack['sentences'][2]
    # ASR 定位 Today 起音约 4.36；边界应止于 4.30、起于 4.38
    check(s2['end'] < sil_start - 0.3,
          'ASR 修正后第二句 end %.2f 早于误判段起点 %.3f（不再含 Today）' % (s2['end'], sil_start))
    check(abs(s2['end'] - 4.30) < 0.01,
          '第二句 end 等于 ASR 定位值 4.30')
    check(abs(s3['start'] - 4.38) < 0.01,
          '第三句 start 等于 ASR 定位值 4.38')
    check(s3['start'] > s2['end'],
          '第三句 start 晚于第二句 end（无重叠）')
    check(s3['start'] - s2['end'] < 0.2,
          '两句间隙 %.2fs 合理（不过大）' % (s3['start'] - s2['end']))
    check(s2['end'] < sil_start - 0.3,
          '第二句 end 避开了被误判的词内停顿段')
    # 延迟安全性由 tools/test-loop-boundary.js 单独验证（精确调度在句尾前 40ms 触发）

    # 3. 全局约束：句子之间不重叠，间隙非负
    bad = []
    for i in range(len(new_pack['sentences']) - 1):
        a, b = new_pack['sentences'][i], new_pack['sentences'][i + 1]
        if a['end'] > b['start'] + 1e-6:
            bad.append((i + 1, a['end'], b['start']))
    check(not bad, '所有相邻句子无重叠（异常：%s）' % bad)
    print('\n全部 8 项通过')


if __name__ == '__main__':
    main()
