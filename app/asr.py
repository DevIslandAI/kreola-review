"""Try the models: a recording goes through each chosen speech-to-text model and comes back as text.

- Kreola models run here, on the processor, with sherpa-onnx (int8 files made by kreola-data/train/export_onnx.py
  and stored in the private model repo devislandai/kreola-asr-training under onnx/<name>/). They are downloaded once
  into DATA_DIR/models and loaded the first time they are used (~10 s, ~1.1 GB of memory each).
- myt goes through its API, like the voice notes.
Long recordings are cut into pieces of at most 30 s at the quietest moment (the models were trained on clips of up to
30 s), transcribed piece by piece and joined; myt gets pieces of up to 2 min. Every try is kept in DATA_DIR/tries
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

import numpy as np

from . import voice
from .config import DATA_DIR, env

SR = 16000
REPO = env("ASR_REPO", "devislandai/kreola-asr-training")
MODELS = {  # shown in this order; "repo_dir" = the folder of the int8 files in REPO
    "kreola_v1": {"label": "Kreola v1", "note": "our model, trained on 72 h (4 Dec 2026)", "repo_dir": "onnx/kreola_v1"},
    "myt": {"label": "myt", "note": "the paid service (online)"},
    "base_300m_v2": {"label": "Omnilingual 300M, untrained", "note": "the starting point, before our training",
                     "repo_dir": "onnx/base_300m_v2"},
}
DEFAULT = ["kreola_v1", "myt"]
MAX_SECONDS = int(float(env("TRY_MAX_MINUTES", "60")) * 60)  # one try: at most an hour of audio
MYT_MINUTES_PER_DAY = float(env("TRY_MYT_MINUTES_PER_DAY", "60"))  # myt is paid: cap the audio sent to it from this page
PIECE = 30
MYT_PIECE = 120  # myt is sent pieces of up to 2 min (cut at a quiet moment), so no single request is huge or slow
TRIES = DATA_DIR / "tries"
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
    out, start, win = [], 0, SR // 5
    while len(a) - start > longest * SR:
        lo, hi = start + shortest * SR, start + longest * SR
        seg = a[lo:hi]
        n = len(seg) // win
        energy = (seg[: n * win].reshape(n, win) ** 2).mean(axis=1)
        cut = lo + int(np.argmin(energy)) * win + win // 2
        out.append(a[start:cut])
        start = cut
    out.append(a[start:])
    return [p for p in out if len(p) > SR // 10]


def run_local(name, a, progress=lambda done, total: None):
    rec = recognizer(name)
    texts, ps = [], pieces(a)
    for i, p in enumerate(ps):
        s = rec.create_stream()
        s.accept_waveform(SR, p)
        rec.decode_stream(s)
        texts.append(s.result.text.strip())
        progress(i + 1, len(ps))
    return " ".join(t for t in texts if t)


def run_myt(a, progress=lambda done, total: None):
    """myt on pieces of up to 2 min; any error stops it (a transcript with holes would look complete)."""
    if not (voice.MYT_KEY and voice.MYT_BASE):
        raise RuntimeError("No myt key on this server")
    import httpx
    texts, ps = [], pieces(a, MYT_PIECE, MYT_PIECE * 3 // 4)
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


def start(tid, models):
    """Start the chosen models on a saved try, in the background; returns the try with its running jobs."""
    item = _read(tid)
    if item is None:
        return None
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
            progress = lambda done, total: job.update(state="running", done=done, total=total)
            text = run_myt(a, progress) if model == "myt" else run_local(model, a, progress)
            err = None
    except Exception as e:  # one model failing must not hide the others
        text, err = "", str(e)[:300] if isinstance(e, RuntimeError) else f"{type(e).__name__}: {str(e)[:200]}"
    try:
        _save(tid, {"model": model, "label": MODELS[model]["label"], "text": text, "seconds": round(time.time() - t, 1),
                    "error": err})
    finally:
        _jobs.pop((tid, model), None)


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
