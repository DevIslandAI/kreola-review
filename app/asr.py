"""Try the models: a recording goes through each chosen speech-to-text model and comes back as text.

- Kreola models run here, on the processor, with sherpa-onnx (int8 files made by kreola-data/train/export_onnx.py
  and stored in the private model repo devislandai/kreola-asr-training under onnx/<name>/). They are downloaded once
  into DATA_DIR/models and loaded the first time they are used (~10 s, ~1.1 GB of memory each).
- myt goes through its API, like the voice notes.
Long recordings are cut into pieces of at most 30 s at the quietest moment (the models were trained on clips of up to
30 s), transcribed piece by piece and joined. Every try is kept in DATA_DIR/tries (audio + results) for comparing later.
"""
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
MAX_SECONDS = 300  # one try: at most 5 minutes of audio
MYT_MINUTES_PER_DAY = float(env("TRY_MYT_MINUTES_PER_DAY", "60"))  # myt is paid: cap the audio sent to it from this page
PIECE = 30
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


def pieces(a):
    """Cut at the quietest 0.2 s between 20 and 30 s, again and again, so no piece is longer than 30 s."""
    out, start, win = [], 0, SR // 5
    while len(a) - start > PIECE * SR:
        lo, hi = start + 20 * SR, start + PIECE * SR
        seg = a[lo:hi]
        n = len(seg) // win
        energy = (seg[: n * win].reshape(n, win) ** 2).mean(axis=1)
        cut = lo + int(np.argmin(energy)) * win + win // 2
        out.append(a[start:cut])
        start = cut
    out.append(a[start:])
    return [p for p in out if len(p) > SR // 10]


def run_local(name, a):
    rec = recognizer(name)
    texts = []
    for p in pieces(a):
        s = rec.create_stream()
        s.accept_waveform(SR, p)
        rec.decode_stream(s)
        texts.append(s.result.text.strip())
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


def run(tid, model):
    """One model on one saved try; the result is added to the try and returned."""
    item = _read(tid)
    if item is None or model not in MODELS:
        return None
    src = TRIES / f"{tid}.webm"
    if model == "myt" and _myt_minutes_today() + item["duration"] / 60 > MYT_MINUTES_PER_DAY:
        return {"model": model, "label": MODELS[model]["label"], "text": "", "seconds": 0,
                "error": f"Today's myt limit ({MYT_MINUTES_PER_DAY:.0f} min of audio) is used up; the other models still work"}
    t = time.time()
    try:
        text = voice.transcribe(src) if model == "myt" else run_local(model, decode(src))
        err = None if (text or model != "myt") else "myt gave no text (is its key set?)"
    except Exception as e:  # one model failing must not hide the others
        text, err = "", str(e)[:300] if isinstance(e, RuntimeError) else f"{type(e).__name__}: {str(e)[:200]}"
    res = {"model": model, "label": MODELS[model]["label"], "text": text, "seconds": round(time.time() - t, 1), "error": err}
    with _write_lock:
        item = _read(tid)
        item["results"] = [r for r in item["results"] if r["model"] != model] + [res]
        _write(item)
    return res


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
    items = [json.loads(p.read_text(encoding="utf-8")) for p in sorted(TRIES.glob("*.json"), reverse=True)[:limit]]
    return items


def audio_path(tid):
    p = TRIES / f"{tid}.webm"
    if "/" in tid or "\\" in tid or ".." in tid or not p.exists():
        return None
    return voice.playable(p)
