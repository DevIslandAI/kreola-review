"""Try the models: a recording goes through each chosen speech-to-text model and comes back as text.

- Kreola models run here, on the processor, with sherpa-onnx (int8 files made by kreola-data/train/export_onnx.py
  and stored in the private model repo devislandai/kreola-asr-training under onnx/<name>/). They are downloaded once
  into DATA_DIR/models and loaded the first time they are used (~10 s, ~1.1 GB of memory each).
- myt goes through its API, like the voice notes.
Only the speech is transcribed: a speech detector (Silero VAD, MIT licence, run by sherpa-onnx; app/vad/) finds the
parts where someone speaks, and the pauses and noise in between are skipped (44 % of a real meeting, where models
otherwise write invented words: TRAINING_PLAN_v2, 6 Dec 2026). The speech parts are joined into pieces of at most 30 s
(the models were trained on clips of up to 30 s), transcribed piece by piece and joined; myt gets pieces of up to 2 min.
TRY_VAD=0 turns the detector off (the whole recording, cut at its quietest moments, as when it cannot run).
Speakers are off (8 Dec 2026: not accurate enough yet, and only the quality of the text is judged here); TRY_SPEAKERS=1
turns them back on.
Who speaks when (speaker diarization, sherpa-onnx; models in REPO under diarize/: pyannote segmentation 3.0, MIT, and
WeSpeaker ResNet34 VoxCeleb voiceprints, Apache 2.0): found once per try, then every word of our models (which have
word times) gets the speaker talking at that moment, and the text is shown as turns "Speaker 1: ...". myt gives no
word times, so its text stays plain. Every try is kept in DATA_DIR/tries
(audio + results) for comparing later.
A try runs in the background (a meeting of 20+ minutes takes minutes, longer than a phone keeps a page open): start()
returns at once, and the page asks status() every few seconds. Our models take turns on the processor, one at a time.
"""
import contextlib
import json
import subprocess
import threading
import time
import uuid

from pathlib import Path

import numpy as np

from . import voice
from .config import DATA_DIR, env

SR = 16000
REPO = env("ASR_REPO", "devislandai/kreola-asr-training")
MODELS = {  # shown in this order; "repo_dir" = the folder of the int8 files in REPO
    "kreola_v2": {"label": "Kreola v2", "note": "our model, trained with meeting noise (7 Dec 2026)", "repo_dir": "onnx/kreola_v2"},
    "kreola_v1": {"label": "Kreola v1", "note": "our first model (4 Dec 2026), to compare", "repo_dir": "onnx/kreola_v1"},
    "myt": {"label": "myt", "note": "the paid service (online)"},
    "base_300m_v2": {"label": "Omnilingual 300M, untrained", "note": "the starting point, before our training",
                     "repo_dir": "onnx/base_300m_v2"},
}
DEFAULT = ["kreola_v2", "myt"]
MAX_SECONDS = int(float(env("TRY_MAX_MINUTES", "60")) * 60)  # one try: at most an hour of audio
MYT_MINUTES_PER_DAY = float(env("TRY_MYT_MINUTES_PER_DAY", "60"))  # myt is paid: cap the audio sent to it from this page
PIECE = 30
MYT_PIECE = 120  # myt is sent pieces of up to 2 min (cut at a quiet moment), so no single request is huge or slow
TRIES = DATA_DIR / "tries"
VAD_FILE = Path(__file__).resolve().parent / "vad" / "silero_vad.onnx"
USE_VAD = env("TRY_VAD", "1") == "1"  # the speech detector (on; TRY_VAD=0 = the whole recording)
SPEAKERS = env("TRY_SPEAKERS", "0") == "1"  # who is speaking: off for now (8 Dec 2026)
# Settings measured on the meeting test (Recording 15, Kreola v1, 6 Dec 2026), same audio each time:
#   no detector              65.6 % WER strict, 54.4 % tolerant, 53 words invented in the 9 silent clips, 362 s
#   0.4 / 0.2 s / no bridge  67.1 %, 56.8 %,  7 words, 218 s
#   0.3 / 0.4 s / 1 s        66.0 %, 56.1 %, 18 words, 251 s   <- chosen: speech almost unchanged, 31 % faster
VAD_THRESHOLD = 0.3  # Silero's default is 0.5; lower keeps faint meeting speech
VAD_PAD = 0.4   # s of sound kept before and after each speech part (the first and last sounds of a word are quiet)
VAD_BRIDGE = 1.0  # pauses shorter than this (s) are kept as they are, so only longer silences are cut out
VAD_JOIN = 0.3  # s of silence put between two speech parts joined into one piece
_loaded, _lock = {}, threading.Lock()


_remote = {"at": 0, "files": set()}


def _on_hub(name):
    """Are the model's files in REPO? (asked at most every 10 minutes)"""
    if time.time() - _remote["at"] > 600:
        try:
            from huggingface_hub import HfApi
            _remote["files"] = set(HfApi().list_repo_files(REPO, token=env("HF_TOKEN") or None))
        except Exception:
            _remote["files"] = set()
        _remote["at"] = time.time()
    return f"{MODELS[name]['repo_dir']}/model.int8.onnx" in _remote["files"]


def available():
    """ready: can be used now; first: has to be downloaded and loaded first (about a minute)."""
    out = []
    for k, m in MODELS.items():
        local = k == "myt" or _has_files(k)
        ready = bool(voice.MYT_KEY and voice.MYT_BASE) if k == "myt" else local or _on_hub(k)
        out.append({"id": k, "label": m["label"], "note": m["note"], "default": k in DEFAULT, "ready": ready,
                    "first": ready and k != "myt" and k not in _loaded})
    return out


def _has_files(name):
    d = DATA_DIR / "models" / name
    return (d / "model.int8.onnx").exists() and (d / "tokens.txt").exists()


def _files(name):
    d = DATA_DIR / "models" / name
    if not _has_files(name):
        from huggingface_hub import hf_hub_download
        for f in ("model.int8.onnx", "tokens.txt"):
            try:
                hf_hub_download(REPO, f"{MODELS[name]['repo_dir']}/{f}", repo_type="model", token=env("HF_TOKEN") or None,
                                local_dir=str(DATA_DIR / "models" / "_hf"))
            except Exception as e:  # not uploaded yet, no token, or no access to the private repo
                raise RuntimeError(f"The {MODELS[name]['label']} files could not be downloaded from {REPO} "
                                   f"({type(e).__name__}); is HF_TOKEN set with read access?") from None
        d.mkdir(parents=True, exist_ok=True)
        for f in ("model.int8.onnx", "tokens.txt"):
            (DATA_DIR / "models" / "_hf" / MODELS[name]["repo_dir"] / f).replace(d / f)
    return d


def recognizer(name):
    with _lock:
        if name not in _loaded:
            import sherpa_onnx
            d = _files(name)
            _loaded[name] = sherpa_onnx.OfflineRecognizer.from_omnilingual_asr_ctc(
                model=str(d / "model.int8.onnx"), tokens=str(d / "tokens.txt"), num_threads=int(env("ASR_THREADS", "2")))
        return _loaded[name]


def decode(path):
    """Any recording (WebM, MP4, WAV, MP3...) -> 16 kHz mono float32."""
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-ac", "1", "-ar", str(SR), "-f", "f32le", "-"],
                         capture_output=True, check=True).stdout
    return np.frombuffer(raw, dtype=np.float32)


def pieces(a, longest=PIECE, shortest=20):
    """Cut at the quietest 0.2 s between 20 and 30 s, again and again, so no piece is longer than 30 s."""
    return [p for _, p in _pieces_at(a, longest, shortest)]


def _pieces_at(a, longest=PIECE, shortest=20):
    """pieces() with the sample where each piece starts"""
    out, start, win = [], 0, SR // 5
    while len(a) - start > longest * SR:
        lo, hi = start + shortest * SR, start + longest * SR
        seg = a[lo:hi]
        n = len(seg) // win
        energy = (seg[: n * win].reshape(n, win) ** 2).mean(axis=1)
        cut = lo + int(np.argmin(energy)) * win + win // 2
        out.append((start, a[start:cut]))
        start = cut
    out.append((start, a[start:]))
    return [(s, p) for s, p in out if len(p) > SR // 10]


def speech_parts(a):
    """[(start, end)] in samples of the parts where someone speaks, each widened by VAD_PAD (overlaps merged)."""
    import sherpa_onnx
    c = sherpa_onnx.VadModelConfig()
    c.silero_vad.model = str(VAD_FILE)
    c.silero_vad.threshold = VAD_THRESHOLD
    c.silero_vad.min_silence_duration = 0.5  # a pause must last 0.5 s to split the speech
    c.silero_vad.min_speech_duration = 0.25
    c.silero_vad.max_speech_duration = PIECE - 2 * VAD_PAD
    c.sample_rate = SR
    vad = sherpa_onnx.VoiceActivityDetector(c, buffer_size_in_seconds=2 * PIECE)
    w, found = c.silero_vad.window_size, []

    def drain():
        while not vad.empty():
            found.append((vad.front.start, vad.front.start + len(vad.front.samples)))
            vad.pop()
    for i in range(0, len(a), w):
        vad.accept_waveform(a[i:i + w])
        drain()
    vad.flush()
    drain()
    pad, out = int(VAD_PAD * SR), []
    for s, e in sorted(found):
        s, e = max(0, s - pad), min(len(a), e + pad)
        if out and s <= out[-1][1] + VAD_BRIDGE * SR:
            out[-1][1] = max(out[-1][1], e)
        else:
            out.append([s, e])
    return [tuple(x) for x in out]


def cut(a, longest, parts=None):
    """the pieces to transcribe: the speech parts joined into pieces of at most `longest` s, or (parts None) the whole
    recording cut at its quietest moments"""
    return [p for p, _ in cut_mapped(a, longest, parts)]


def cut_mapped(a, longest, parts=None):
    """cut(), each piece with its map [(sample in the piece, sample in the recording, length)] to place words in time"""
    if parts is None:
        return [(p, [(0, s, len(p))]) for s, p in _pieces_at(a, longest, longest * 2 // 3)]
    gap, out, cur, segs, n = np.zeros(int(VAD_JOIN * SR), np.float32), [], [], [], 0
    for s, e in parts:
        for off, seg in (_pieces_at(a[s:e], longest, longest * 2 // 3) if e - s > longest * SR else [(0, a[s:e])]):
            if cur and n + len(gap) + len(seg) > longest * SR:
                out.append((np.concatenate(cur), segs))
                cur, segs, n = [], [], 0
            if cur:
                cur.append(gap)
                n += len(gap)
            segs.append((n, s + off, len(seg)))
            cur.append(seg)
            n += len(seg)
    if cur:
        out.append((np.concatenate(cur), segs))
    return [(p, m) for p, m in out if len(p) > SR // 10]


def _to_recording(t, segs):
    """a time in a piece (s) -> the time in the recording (s)"""
    x = t * SR
    best = min(segs, key=lambda g: 0 if g[0] <= x < g[0] + g[2] else min(abs(x - g[0]), abs(x - g[0] - g[2])))
    return (best[1] + min(max(x - best[0], 0), best[2])) / SR


def run_local(name, a, progress=lambda done, total: None, parts=None, timed=False):
    """the text; with timed, (text, words) where words = [{"t", "s", "e"}] with times in the recording (s)"""
    rec = recognizer(name)
    texts, words = [], []
    ps = cut_mapped(a, PIECE, parts) if parts is not None else [(p, [(0, s, len(p))]) for s, p in _pieces_at(a)]
    for i, (p, segs) in enumerate(ps):
        s = rec.create_stream()
        s.accept_waveform(SR, p)
        rec.decode_stream(s)
        texts.append(s.result.text.strip())
        if timed:  # the model gives a time per letter: a word runs from its first letter to its last
            cur = None
            for ch, t in zip(s.result.tokens, s.result.timestamps):
                if not ch.strip():
                    cur = None
                    continue
                if cur is None:
                    cur = {"t": "", "s": round(_to_recording(t, segs), 2)}
                    words.append(cur)
                cur["t"] += ch
                cur["e"] = round(_to_recording(t + 0.06, segs), 2)
        progress(i + 1, len(ps))
    text = " ".join(t for t in texts if t)
    return (text, words) if timed else text


def _diarize_files():
    d = DATA_DIR / "models" / "diarize"
    names = ("pyannote_segmentation_3_0.int8.onnx", "wespeaker_en_voxceleb_resnet34_LM.onnx")
    if not all((d / f).exists() for f in names):
        from huggingface_hub import hf_hub_download
        d.mkdir(parents=True, exist_ok=True)
        for f in names:
            try:
                hf_hub_download(REPO, f"diarize/{f}", repo_type="model", token=env("HF_TOKEN") or None,
                                local_dir=str(DATA_DIR / "models" / "_hf"))
            except Exception as e:
                raise RuntimeError(f"The speaker models could not be downloaded from {REPO} ({type(e).__name__})") from None
            (DATA_DIR / "models" / "_hf" / "diarize" / f).replace(d / f)
    return [d / f for f in names]


SPEAKER_THRESHOLD = float(env("TRY_SPEAKER_THRESHOLD", "0.5"))  # lower = voices split into more speakers


def speaker_turns(a, n=-1):
    """who speaks when: [[start s, end s, speaker]] (speakers 0, 1, ...); n = number of speakers, -1 = find it"""
    import sherpa_onnx as so
    seg, emb = _diarize_files()
    threads = int(env("ASR_THREADS", "2"))
    c = so.OfflineSpeakerDiarizationConfig(
        segmentation=so.OfflineSpeakerSegmentationModelConfig(
            pyannote=so.OfflineSpeakerSegmentationPyannoteModelConfig(model=str(seg)), num_threads=threads),
        embedding=so.SpeakerEmbeddingExtractorConfig(model=str(emb), num_threads=threads),
        clustering=so.FastClusteringConfig(num_clusters=n, threshold=SPEAKER_THRESHOLD),
        min_duration_on=0.3, min_duration_off=0.5)
    return [[round(g.start, 2), round(g.end, 2), g.speaker] for g in so.OfflineSpeakerDiarization(c).process(a).sort_by_start_time()]


def by_speaker(words, turns):
    """the words grouped into turns [{"speaker": 1, "start", "end", "text"}]: each word goes to the speaker talking at
    its middle (or, in a moment the speaker finder left out, the nearest one); speakers numbered as they first speak;
    a long turn is split into paragraphs at pauses, each with its own time to play from; "w" holds each word's start
    (s), so the page can light up the word being heard"""
    if not words or not turns:
        return []
    out, names = [], {}
    for w in words:
        m = (w["s"] + w["e"]) / 2
        k = min(turns, key=lambda g: 0 if g[0] <= m <= g[1] else min(abs(m - g[0]), abs(m - g[1])))[2]
        k = names.setdefault(k, len(names) + 1)
        # same speaker: the same paragraph, unless there was a pause of 2 s or the paragraph is a minute long
        if out and out[-1]["speaker"] == k and w["s"] - out[-1]["end"] < 2 and out[-1]["end"] - out[-1]["start"] < 60:
            out[-1]["text"] += " " + w["t"]
            out[-1]["end"] = w["e"]
            out[-1]["w"].append(w["s"])
        else:
            out.append({"speaker": k, "start": w["s"], "end": w["e"], "text": w["t"], "w": [w["s"]]})
    return out


def run_myt(a, progress=lambda done, total: None, parts=None):
    """myt on pieces of up to 2 min; any error stops it (a transcript with holes would look complete)."""
    if not (voice.MYT_KEY and voice.MYT_BASE):
        raise RuntimeError("No myt key on this server")
    import httpx
    texts, ps = [], cut(a, MYT_PIECE, parts) if parts is not None else pieces(a, MYT_PIECE, MYT_PIECE * 3 // 4)
    TRIES.mkdir(parents=True, exist_ok=True)
    for i, p in enumerate(ps):
        tmp = TRIES / f"_myt_{uuid.uuid4().hex[:8]}.flac"  # a real file: piped FLAC has no length and myt misreads it
        try:
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "f32le", "-ar", str(SR), "-ac", "1", "-i", "-", str(tmp)],
                           input=p.tobytes(), check=True)
            flac = tmp.read_bytes()
        finally:
            tmp.unlink(missing_ok=True)
        try:
            r = httpx.post(f"{voice.MYT_BASE}/audio/transcriptions", headers={"Authorization": f"Bearer {voice.MYT_KEY}"},
                           files={"file": ("try.flac", flac, "audio/flac")},
                           data={"model": "myt/myt_asr", "response_format": "json"}, timeout=httpx.Timeout(300, connect=10))
        except httpx.HTTPError as e:
            raise RuntimeError(f"myt could not be reached ({type(e).__name__}) at piece {i + 1} of {len(ps)}") from None
        if r.status_code != 200:
            raise RuntimeError(f"myt answered {r.status_code} at piece {i + 1} of {len(ps)}")
        texts.append(r.json().get("text", "").strip())
        progress(i + 1, len(ps))
    return " ".join(t for t in texts if t)


def save(raw):
    """Keep the uploaded recording; returns the new try (id, duration) or raises ValueError if it is too long."""
    TRIES.mkdir(parents=True, exist_ok=True)
    tid = time.strftime("%Y%m%d_%H%M%S_") + uuid.uuid4().hex[:6]
    src = TRIES / f"{tid}.webm"
    src.write_bytes(raw)
    try:
        dur = len(decode(src)) / SR
    except Exception:
        src.unlink()
        raise
    if dur > MAX_SECONDS:
        src.unlink()
        raise ValueError(f"The recording is {dur / 60:.1f} min long; the limit is {MAX_SECONDS // 60} min")
    if dur < 0.3:
        src.unlink()
        raise ValueError("The recording is empty")
    voice.playable(src)
    item = {"id": tid, "created_at": time.time(), "duration": round(dur, 1), "results": []}
    _write(item)
    return item


def _write(item):
    (TRIES / f"{item['id']}.json").write_text(json.dumps(item, ensure_ascii=False), encoding="utf-8")


def _read(tid):
    if not tid.replace("_", "").isalnum():
        return None
    p = TRIES / f"{tid}.json"
    return json.loads(p.read_text(encoding="utf-8")) if p.exists() else None


_write_lock = threading.Lock()
_jobs = {}  # (try id, model) -> {"state": queued|loading|running, "done": pieces done, "total": pieces, "since": time}
_cpu = threading.Semaphore(1)  # our models take turns: two at once on the same processor would each go half as fast


def start(tid, models, speakers=-1):
    """Start the chosen models on a saved try, in the background; returns the try with its running jobs.
    speakers: 0 = do not look for speakers, -1 = find how many, n = there are n speakers."""
    item = _read(tid)
    if item is None:
        return None
    if not SPEAKERS:
        speakers = 0
    if item.get("speakers_wanted") != speakers:
        _set(tid, speakers_wanted=speakers, speaker_turns=None)
    models = [m for m in MODELS if m in models and (tid, m) not in _jobs]  # known ones, not already running
    running = sum((_read(t) or {"duration": 0})["duration"] for t, m in list(_jobs) if m == "myt") / 60
    if "myt" in models and _myt_minutes_today() + running + item["duration"] / 60 > MYT_MINUTES_PER_DAY:
        models.remove("myt")
        _save(tid, {"model": "myt", "label": MODELS["myt"]["label"], "text": "", "seconds": 0,
                    "error": f"Today's myt limit ({MYT_MINUTES_PER_DAY:.0f} min of audio) would be passed; "
                             f"the other models still work"})
    for m in models:
        _jobs[(tid, m)] = {"state": "queued", "done": 0, "total": 0, "since": time.time()}
    local = [m for m in models if m != "myt"]
    if "myt" in models:
        threading.Thread(target=_job, args=(tid, "myt"), daemon=True).start()
    if local:
        threading.Thread(target=lambda: [_job(tid, m) for m in local], daemon=True).start()
    return status(tid)


def _job(tid, model):
    job = _jobs[(tid, model)]
    t = time.time()
    try:
        with _cpu if model != "myt" else contextlib.nullcontext():
            t = time.time()
            job.update(state="loading" if model != "myt" and model not in _loaded else "running", since=t)
            a = decode(TRIES / f"{tid}.webm")
            parts, speech = None, None  # None = the whole recording
            if USE_VAD:
                try:
                    parts = speech_parts(a)
                    speech = round(sum(e - s for s, e in parts) / max(len(a), 1), 3)
                except Exception as e:  # no detector: the whole recording
                    print(f"speech detector not used ({e!r:.120})", flush=True)
                    parts, speech = None, None
            progress = lambda done, total: job.update(state="running", done=done, total=total)
            extra = {}
            if parts == []:  # nothing but silence and noise
                text = ""
            elif model == "myt":
                text = run_myt(a, progress, parts)
            else:
                turns = _turns(tid, a, job)
                job.update(state="running")
                text, words = run_local(model, a, progress, parts, timed=True)
                if isinstance(turns, list):
                    extra["turns"] = by_speaker(words, turns)
                elif turns:
                    extra["speaker_error"] = turns
            err = None
    except Exception as e:  # one model failing must not hide the others
        text, err, speech, extra = "", str(e)[:300] if isinstance(e, RuntimeError) else f"{type(e).__name__}: {str(e)[:200]}", None, {}
    try:
        _save(tid, {"model": model, "label": MODELS[model]["label"], "text": text, "seconds": round(time.time() - t, 1),
                    "error": err, "speech_share": speech, **extra})
    finally:
        _jobs.pop((tid, model), None)


def _turns(tid, a, job):
    """the speaker turns of a try, found once (by the first of our models to run) and kept in the try;
    None = not wanted, a string = why they could not be found"""
    item = _read(tid)
    n = item.get("speakers_wanted", -1)
    if n == 0:
        return None
    if item.get("speaker_turns") is None:
        job.update(state="speakers", done=0, total=0)
        try:
            turns = speaker_turns(a, n)
        except Exception as e:
            print(f"speakers not found ({e!r:.150})", flush=True)
            return f"Speakers could not be found ({str(e)[:150]})"
        _set(tid, speaker_turns=turns)
        return turns
    return item["speaker_turns"]


def _set(tid, **kv):
    with _write_lock:
        item = _read(tid)
        item.update(kv)
        _write(item)


def _save(tid, res):
    with _write_lock:
        item = _read(tid)
        item["results"] = [r for r in item["results"] if r["model"] != res["model"]] + [res]
        _write(item)


def _with_jobs(item):
    now = time.time()
    item["jobs"] = {m: {**j, "elapsed": round(now - j["since"])} for (t, m), j in list(_jobs.items()) if t == item["id"]}
    return item


def status(tid):
    item = _read(tid)
    return _with_jobs(item) if item else None


def _myt_minutes_today():
    today = time.strftime("%Y%m%d_")
    total = 0.0
    for p in TRIES.glob(f"{today}*.json"):
        it = json.loads(p.read_text(encoding="utf-8"))
        if any(r["model"] == "myt" and not r.get("error") for r in it["results"]):
            total += it["duration"] / 60
    return total


def history(limit=30):
    if not TRIES.exists():
        return []
    return [_with_jobs(json.loads(p.read_text(encoding="utf-8"))) for p in sorted(TRIES.glob("*.json"), reverse=True)[:limit]]


def audio_path(tid):
    p = TRIES / f"{tid}.webm"
    if "/" in tid or "\\" in tid or ".." in tid or not p.exists():
        return None
    return voice.playable(p)
