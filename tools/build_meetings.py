"""Add a real meeting recording to the review site, as a "Real meeting" category in the Conversation family.

  python tools/build_meetings.py <audio file> <meeting id> "<title>"
  e.g. python tools/build_meetings.py "New Recording 15.m4a" meeting_001 "Real meeting 1 (iPhone, 5 Dec 2026)"

1. The pauses are found from the room noise (the quietest 10 % of the recording + 6 dB), and the speech is grouped into
   clips of at most 30 s, cut at pauses; long silences are left out of the clips (they stay in the audio).
2. Each clip gets two drafts the reviewer can switch between, then fix: myt (online, paid; better French) and
   Kreola v1 (our model, on this computer; never loops). The one shown first is myt, unless myt repeats itself.
   myt words get their times from Kreola's letter timings (matching words), so tapping a word plays it.
3. The language of every word comes from the same rules as the rest of the review set (tools/tag_languages.py).
4. The recording is split into parts of about 5 minutes (one page each). split = "exam": a real meeting is the
   meeting test of the next training (kreola-data/TRAINING_PLAN_v2.md), so it never goes into training.
Writes DATA_DIR/meetings.json (merged with any meeting already there) and DATA_DIR/audio/<meeting>__NN.mp3.
Upload both to the dataset (05_review/platform/) so the live site fetches them at its next start.
"""
import json
import re
import subprocess
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE / "tools"))
from app import asr  # noqa: E402
from app.config import DATA_DIR  # noqa: E402

SR, FRAME = 16000, 320  # 20 ms frames
MAX_CLIP, PART_S = 30.0, 300.0
CLEAN = re.compile(r"[^\w' -]+")


def speech_regions(a):
    n = len(a) // FRAME
    db = 10 * np.log10((a[:n * FRAME].reshape(n, FRAME) ** 2).mean(1) + 1e-10)
    on = db > np.percentile(db, 10) + 6
    runs, i = [], 0
    while i < n:  # runs of speech frames
        if on[i]:
            j = i
            while j < n and on[j]:
                j += 1
            runs.append([i, j])
            i = j
        else:
            i += 1
    merged = []
    for s, e in runs:  # gaps under 0.4 s are inside speech
        if merged and (s - merged[-1][1]) * FRAME / SR < 0.4:
            merged[-1][1] = e
        else:
            merged.append([s, e])
    out = [(max(0, s * FRAME / SR - 0.15), min(len(a) / SR, e * FRAME / SR + 0.15)) for s, e in merged
           if (e - s) * FRAME / SR >= 0.3]
    return out


def clips_of(a, regions):
    """Clips cover the WHOLE recording (faint words in the pauses are kept): each cut is in the middle of a pause,
    as late as possible within 30 s; a stretch of speech longer than 30 s is cut at its quietest moment."""
    end = len(a) / SR
    cuts = [(regions[i][1] + regions[i + 1][0]) / 2 for i in range(len(regions) - 1)]
    clips, start = [], 0.0
    while end - start > 0.5:
        if end - start <= MAX_CLIP:
            clips.append([start, end])
            break
        ok = [c for c in cuts if start + 5 <= c <= start + MAX_CLIP]
        if ok:
            cut = ok[-1]
        else:  # no pause in reach: the quietest 0.2 s between 20 and 30 s
            cut = start + len(asr.pieces(a[int(start * SR):int((start + MAX_CLIP + 1) * SR)])[0]) / SR
        clips.append([start, cut])
        start = cut
    return clips


def kreola_words(rec, x):
    s = rec.create_stream()
    s.accept_waveform(SR, x)
    rec.decode_stream(s)
    words, cur = [], None
    for ch, t in zip(s.result.tokens, s.result.timestamps):
        if ch.strip() == "":
            cur = None
            continue
        if cur is None:
            cur = {"t": "", "s": round(t, 2), "e": round(t + 0.06, 2)}
            words.append(cur)
        cur["t"] += ch
        cur["e"] = round(t + 0.06, 2)
    return words


def timed(words, anchors, dur):
    """myt words get times: a word matching a Kreola word (in order) takes its times, the others share the gaps."""
    sys.path.insert(0, str(HERE.parent / "kreola-data" / "train"))
    import spelling as S
    n, m = len(words), len(anchors)
    d = np.zeros((n + 1, m + 1), dtype=np.int32)
    d[:, 0], d[0, :] = np.arange(n + 1), np.arange(m + 1)
    for i in range(1, n + 1):
        for j in range(1, m + 1):
            d[i, j] = min(d[i - 1, j - 1] + (0 if S.same(words[i - 1], anchors[j - 1]["t"]) else 1), d[i - 1, j] + 1, d[i, j - 1] + 1)
    pos, i, j = [None] * n, n, m
    while i and j:
        if d[i, j] == d[i - 1, j - 1] + (0 if S.same(words[i - 1], anchors[j - 1]["t"]) else 1):
            if S.same(words[i - 1], anchors[j - 1]["t"]):
                pos[i - 1] = (anchors[j - 1]["s"], anchors[j - 1]["e"])
            i, j = i - 1, j - 1
        elif d[i, j] == d[i - 1, j] + 1:
            i -= 1
        else:
            j -= 1
    lo = anchors[0]["s"] if anchors else 0.1
    hi = anchors[-1]["e"] if anchors else dur - 0.1
    out, k = [], 0
    while k < n:
        if pos[k]:
            out.append({"t": words[k], "s": pos[k][0], "e": pos[k][1]})
            k += 1
            continue
        g = k
        while g < n and not pos[g]:
            g += 1
        a = out[-1]["e"] if out else lo
        b = pos[g][0] if g < n else hi
        b = max(b, a + 0.1 * (g - k))
        size = sum(len(w) for w in words[k:g]) or 1
        t = a
        for w in words[k:g]:
            step = (b - a) * len(w) / size
            out.append({"t": w, "s": round(t, 2), "e": round(t + step, 2)})
            t += step
        k = g
    return out


def loops(ws):
    return any(ws[i:i + n] * 4 == ws[i:i + 4 * n] for n in range(1, 5) for i in range(len(ws) - 4 * n + 1))


def main():
    src, mid, title = sys.argv[1], sys.argv[2], sys.argv[3]
    import tag_languages as T
    stats, names = T.word_stats(), T.names()
    a = asr.decode(src)
    cl = clips_of(a, speech_regions(a))
    print(f"{len(a) / SR / 60:.1f} min of audio -> {len(cl)} clips, {sum(e - s for s, e in cl) / 60:.1f} min of speech")
    rec = asr.recognizer("kreola_v1")
    parts, cur = [], []
    for c in cl:  # parts of about 5 minutes of recording
        if cur and c[1] - cur[0][0] > PART_S:
            parts.append(cur)
            cur = []
        cur.append(c)
    parts.append(cur)
    excerpts, k = [], 0
    for pi, part in enumerate(parts):
        eid = f"{mid}__{pi:02d}"
        p0, p1 = max(0.0, part[0][0] - 0.3), part[-1][1] + 0.3
        (DATA_DIR / "audio").mkdir(parents=True, exist_ok=True)
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", f"{p0:.3f}", "-to", f"{p1:.3f}", "-i", src, "-ac", "1",
                        "-b:a", "64k", str(DATA_DIR / "audio" / f"{eid}.mp3")], check=True)
        clips = []
        for s, e in part:
            k += 1
            x = a[int(s * SR):int(e * SR)]
            kw = kreola_words(rec, x)
            try:
                mt = asr.run_myt(x)
            except RuntimeError as err:
                print("myt failed:", err)
                mt = ""
            mw = [w for w in CLEAN.sub(" ", mt.lower()).split() if w.strip("'-")]
            drafts = {}
            for name, toks in (("myt", timed(mw, kw, e - s) if mw else []), ("kreola", kw)):
                if toks:
                    drafts[name] = {"tokens": toks, "tags": T.rule_tags([t["t"] for t in toks], "mfe_Latn", stats, names)}
            if not drafts:
                continue
            default = "myt" if "myt" in drafts and not loops(mw) else "kreola"
            clips.append({"clip_id": f"{mid}_{k:04d}", "offset": round(s - p0, 3), "dur": round(e - s, 3),
                          "language": "mfe_Latn", "flags": [], "default": default, "drafts": drafts,
                          "tokens": drafts[default]["tokens"]})
            print(f"  {eid} clip {k}: {e - s:4.1f} s, myt {len(mw)} words, kreola {len(kw)} words, first: {default}")
        excerpts.append({"id": eid, "source_id": mid, "family": "conversation", "category": "real_meeting",
                         "platform": "phone", "language": "mfe_Latn", "languages": ["mfe_Latn", "fra_Latn", "eng_Latn"],
                         "duration": round(sum(c["dur"] for c in clips), 2), "difficulty": "hard", "split": "exam",
                         "n": pi + 1, "title": f"{title} · part {pi + 1} of {len(parts)}", "publisher": "Island AI",
                         "clips": clips})
    out = DATA_DIR / "meetings.json"
    old = json.loads(out.read_text(encoding="utf-8"))["excerpts"] if out.exists() else []
    old = [e for e in old if e["source_id"] != mid]
    out.write_text(json.dumps({"excerpts": old + excerpts}, ensure_ascii=False), encoding="utf-8")
    print(f"wrote {out} ({len(excerpts)} parts)")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
