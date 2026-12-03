"""按当前自动对齐算法重算某个方案的时间轴（桌面端离线工具）。

用法：python tools/realign_pack.py [方案目录名]
默认处理「第一期」方案 pmx3fizaja16h。原 pack.json 会备份为 pack.json.bak。
"""
import sys, os, wave, array, math, json, shutil

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PACK_DIR = os.path.join(ROOT, '方案库', sys.argv[1] if len(sys.argv) > 1 else 'pmx3fizaja16h')


def load_pcm(path):
    w = wave.open(path, 'rb')
    if w.getnchannels() != 1 or w.getsampwidth() != 2:
        raise ValueError('仅支持 16bit 单声道 wav；其他格式请用网页「自动对齐」重跑')
    sr = w.getframerate()
    raw = array.array('h')
    raw.frombytes(w.readframes(w.getnframes()))
    return sr, raw


def smooth(a, r):
    out = []
    for i in range(len(a)):
        lo, hi = max(0, i - r), min(len(a), i + r + 1)
        out.append(sum(a[lo:hi]) / (hi - lo))
    return out


def quantile(a, p):
    b = sorted(a)
    return b[min(len(b) - 1, int(p * (len(b) - 1)))]


def realign(pack, wav_path):
    sr, raw = load_pcm(wav_path)
    duration = len(raw) / sr
    frame = int(sr * 0.02)

    rms = []
    for i in range(0, len(raw), frame):
        j = min(i + frame, len(raw))
        rms.append(math.sqrt(sum(v * v for v in raw[i:j]) / (j - i)))
    sm = smooth(rms, 2)

    noise = quantile(sm, 0.10)
    peak = quantile(sm, 0.90)
    thr = noise + (peak - noise) * float(pack['settings']['thresh'])
    min_sil = float(pack['settings']['minSil']) / 1000

    segs, st = [], -1
    for i, v in enumerate(sm):
        if v < thr:
            if st < 0:
                st = i
        else:
            if st >= 0:
                dur = (i - st) * frame / sr
                if dur >= min_sil:
                    segs.append({'start': st * frame / sr, 'end': i * frame / sr,
                                 'center': (st + i) / 2 * frame / sr})
                st = -1
    if st >= 0:
        dur = (len(sm) - st) * frame / sr
        if dur >= min_sil:
            segs.append({'start': st * frame / sr, 'end': len(sm) * frame / sr,
                         'center': (st + len(sm)) / 2 * frame / sr})

    margin = 0.2
    pauses = [g for g in segs if g['start'] > margin and g['end'] < duration - margin]
    pauses.sort(key=lambda g: g['center'])
    centers = [g['center'] for g in pauses]

    sents = pack['sentences']
    N, M = len(sents), len(centers)
    weights = [max(1, sum(c.isalnum() for c in s['text'])) for s in sents]
    total = sum(weights)
    exp = [duration * w / total for w in weights]
    cums = [0]
    for e in exp:
        cums.append(cums[-1] + e)

    picks = []
    if M >= N - 1 and N >= 2:
        INF = 1e18
        dp = [[INF] * M for _ in range(N)]
        pv = [[-1] * M for _ in range(N)]
        for j in range(M):
            dp[1][j] = abs(centers[j] - cums[1]) / max(0.1, exp[0])
        for s in range(2, N):
            for j in range(s - 1, M - (N - s)):
                best, bk = INF, -1
                for k in range(s - 2, j):
                    if dp[s - 1][k] >= INF:
                        continue
                    cost = dp[s - 1][k] + abs((centers[j] - centers[k]) - exp[s - 1]) / max(0.1, exp[s - 1])
                    if cost < best:
                        best, bk = cost, k
                dp[s][j], pv[s][j] = best, bk
        best, bj = INF, -1
        for j in range(N - 2, M):
            if dp[N - 1][j] >= INF:
                continue
            cost = dp[N - 1][j] + abs((duration - centers[j]) - exp[N - 1]) / max(0.1, exp[N - 1])
            if cost < best:
                best, bj = cost, j
        if bj >= 0:
            j = bj
            for s in range(N - 1, 1, -1):
                picks.append(j)
                j = pv[s][j]
                if j < 0:
                    break
            if j >= 0:
                picks.append(j)
            picks.sort()

    chosen = []
    for k in picks:
        if chosen and centers[k] - centers[chosen[-1]] <= 0.12:
            chosen[-1] = k
        else:
            chosen.append(k)

    if len(chosen) == N - 1:
        starts, ends = [0.0], []
        for i in range(N - 1):
            p = pauses[chosen[i]]
            ends.append(p['start'])     # 前句止于静音起点
            starts.append(p['end'])     # 后句始于人声恢复点
        ends.append(duration)
    else:
        starts, ends = [0.0], []
        for i in range(1, N):
            starts.append(cums[i]); ends.append(cums[i])
        ends.append(duration)
        print('警告：停顿不足，退化为比例切分')

    return starts, ends, pauses


def main():
    pack_path = os.path.join(PACK_DIR, 'pack.json')
    pack = json.load(open(pack_path, encoding='utf-8'))
    wav_path = os.path.join(PACK_DIR, pack['audioFile'])
    starts, ends, pauses = realign(pack, wav_path)

    shutil.copy2(pack_path, pack_path + '.bak')
    old = [(s['start'], s['end']) for s in pack['sentences']]
    for s, a, b in zip(pack['sentences'], starts, ends):
        s['start'], s['end'] = round(a, 3), round(b, 3)
    pack['updatedAt'] = __import__('time').time() * 1000
    with open(pack_path, 'w', encoding='utf-8') as f:
        json.dump(pack, f, ensure_ascii=False, indent=2)

    print('方案：%s  句子数：%d  备份：pack.json.bak' % (pack['name'], len(starts)))
    for i in range(min(6, len(starts))):
        print('  #%-2d %s' % (i + 1, pack['sentences'][i]['text'][:52]))
        print('      旧 %.3f-%.3f  →  新 %.3f-%.3f' %
              (old[i][0], old[i][1], starts[i], ends[i]))
    today_at = 5.20  # 该段静音的结束点，即 Today 起音
    gap = today_at - ends[1]
    print('第二句结束 %.3f，Today 起音约 %.3f，安全余量 %.3fs' % (ends[1], today_at, gap))


if __name__ == '__main__':
    main()
