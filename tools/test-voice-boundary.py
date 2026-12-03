"""回归测试：句子边界必须贴合人声，不能把下一句开头包含进循环区间。

先证明旧算法有问题：旧边界取静音段中心 5.05s，距 Today 起音仅 0.15s，
150ms 的调度延迟就会读到下一句。再验证新算法在同等延迟下安全。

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

    # 2. 新逻辑必须安全
    new_pack = json.load(open(os.path.join(DIR, 'pack.json'), encoding='utf-8'))
    s2 = new_pack['sentences'][1]
    s3 = new_pack['sentences'][2]
    check(abs(s2['end'] - sil_start) < 0.01,
          '新方案第二句 end 贴合静音起点 %.3f' % sil_start)
    check(abs(s3['start'] - next_voice) < 0.01,
          '新方案第三句 start 贴合人声恢复点 %.3f' % next_voice)
    for d in (0.10, 0.15, 0.20):
        check(s2['end'] + d < next_voice,
              '延迟 %dms 时不会读到 Today' % (d * 1000))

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
