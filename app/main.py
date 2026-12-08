"""Kreola Review: the web app where the 10 golden hours are reviewed.

  uvicorn app.main:app --port 8765        (from the repository folder)
"""
import hmac
import json
import time
from collections import defaultdict
from datetime import datetime

import anthropic
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool
from starlette.middleware.sessions import SessionMiddleware

from . import asr, backup, bootstrap, lookup, store, voice
from .config import CLAUDE_MAX_USD, DATA_DIR, HOSTED, PASSWORD, REVIEWER, ROOT, SESSION_SECRET

bootstrap.ensure_data()  # a new server fetches the review set and audio from Hugging Face once
SET = json.loads((DATA_DIR / "review_set.json").read_text(encoding="utf-8"))
# Real meetings (tools/build_meetings.py): category "real_meeting" in the Conversation family, two drafts per clip
# (myt, Kreola v1), split "exam" (the meeting test of the next training). Fetched at every start, like second_review.
bootstrap.fetch_meetings()
_MEET = DATA_DIR / "meetings.json"
if _MEET.exists():
    SET["excerpts"] += json.loads(_MEET.read_text(encoding="utf-8"))["excerpts"]
EXCERPTS = {e["id"]: e for e in SET["excerpts"]}
CLIPS = {c["clip_id"]: (e, c) for e in SET["excerpts"] for c in e["clips"]}
# the language of every word (K Kreol, F French, E English, N name): tools/tag_languages.py; the reviewer can change it
_TAGS = ROOT / "data" / "word_tags.json"
TAGS = json.loads(_TAGS.read_text(encoding="utf-8")) if _TAGS.exists() else {}
LEXICON = json.loads((ROOT / "data" / "lexicon.json").read_text(encoding="utf-8"))  # tools/build_lexicon.py
FIRST = {"mfe_Latn": "K", "fra_Latn": "F", "eng_Latn": "E"}
TRAIN = ("ok", "fixed")  # verdicts whose text goes into training; "skip" and "unusable" stay out

# Second review (tools/build_second_review.py): the clips whose text was wrong get new drafts to check, in a set of
# their own ("second"); their first version, and the clips to remove, stay in the database but leave training
bootstrap.fetch_second()
_SEC = DATA_DIR / "second_review.json"
SECOND = json.loads(_SEC.read_text(encoding="utf-8")) if _SEC.exists() else {"groups": {}, "clips": [], "listen": []}
OUT_OF_TRAINING = {c: g for g in ("retranscribe", "remove") for c in SECOND["groups"].get(g, [])}
if SECOND["clips"]:
    EXCERPTS["second"] = {"id": "second", "n": 0, "title": "Second review", "category": "second", "family": "second",
                          "language": "mfe_Latn", "languages": ["mfe_Latn", "fra_Latn", "eng_Latn"], "difficulty": "hard",
                          "split": "teach", "duration": sum(c["dur"] for c in SECOND["clips"]), "clips": SECOND["clips"]}
    CLIPS.update({c["clip_id"]: (EXCERPTS["second"], c) for c in SECOND["clips"]})


def draft_of(c, state=None):
    """Second review clips have several drafts: the one the reviewer kept, else the first one shown."""
    d = (state or {}).get("draft")
    return d if d in c["drafts"] else c["default"]


def toks(c, state=None):
    return c["drafts"][draft_of(c, state)]["tokens"] if "drafts" in c else c["tokens"]


# Word times from the forced alignment of the reviewer's final text (run 2, tools/build_site_times.py), already moved
# onto the site's audio. They are used while the clip's final words are still the ones that were aligned: a clip
# edited since keeps its earlier times until the next alignment.
bootstrap.fetch("word_times.json")
_WT = DATA_DIR / "word_times.json"
TIMES = json.loads(_WT.read_text(encoding="utf-8")) if _WT.exists() else {}


def timed_tokens(c, state=None):
    base, t = toks(c, state), TIMES.get(c["clip_id"])
    if not t:
        return base
    edits, per = (state or {}).get("edits", {}), []
    for i, tok in enumerate(base):
        e = edits.get(str(i), {})
        per.append([] if e.get("gone") else (e.get("show") or tok.get("auto") or tok["t"]).split())
    if [w for ws in per for w in ws] != t["words"]:
        return base
    out, k = [], 0
    for tok, ws in zip(base, per):
        if ws:
            span = t["times"][k:k + len(ws)]
            tok = {**tok, "s": span[0][0], "e": span[-1][1]}
            k += len(ws)
        out.append(tok)
    return out


def auto_tags(c, state=None):
    if "drafts" in c:
        return c["drafts"][draft_of(c, state)]["tags"]
    t = TAGS.get(c["clip_id"], "")
    return t if len(t) == len(c["tokens"]) else FIRST.get(c["language"], "K") * len(c["tokens"])

app = FastAPI(title="Kreola Review", docs_url=None, redoc_url=None)


@app.middleware("http")
async def login_required(request: Request, call_next):
    p = request.url.path
    if PASSWORD and p.startswith("/api/") and p not in ("/api/login", "/api/me") and not request.session.get("ok"):
        return JSONResponse({"detail": "login"}, status_code=401)
    response = await call_next(request)
    if not p.startswith("/api/"):  # the page, script and styles: always check for a newer version (cheap 304 if unchanged)
        response.headers["Cache-Control"] = "no-cache"
    return response


app.add_middleware(SessionMiddleware, secret_key=SESSION_SECRET, max_age=60 * 60 * 24 * 30, same_site="lax", https_only=HOSTED)


class Login(BaseModel):
    password: str


@app.get("/api/me")
def me(request: Request):
    return {"ok": not PASSWORD or bool(request.session.get("ok")), "name": REVIEWER}


@app.post("/api/login")
def login(body: Login, request: Request):
    if not PASSWORD or hmac.compare_digest(body.password, PASSWORD):
        request.session["ok"] = True
        return {"ok": True}
    raise HTTPException(401, "Wrong password")


def final_words(clip, state, tags=False):
    """The clip's text as the reviewer left it: their edits, else the clean-up's fix, else myt's word.
    With tags=True, also one language letter per final word (a word typed as two gets its letter twice)."""
    edits = (state or {}).get("edits", {})
    auto = auto_tags(clip, state)
    out, langs = [], []
    for i, t in enumerate(toks(clip, state)):
        e = edits.get(str(i), {})
        if not e.get("gone"):
            w = e.get("show") or t.get("auto") or t["t"]
            out.append(w)
            langs.append((e.get("lang") or auto[i]) * len(w.split()))
    return (out, "".join(langs)) if tags else out


@app.get("/api/overview")
def overview():
    states = store.clip_states()
    hours = defaultdict(float)
    items = []
    for e in SET["excerpts"]:
        done = sum(1 for c in e["clips"] if (states.get(c["clip_id"]) or {}).get("verdict"))
        touched = any(c["clip_id"] in states for c in e["clips"])
        for c in e["clips"]:
            if (states.get(c["clip_id"]) or {}).get("verdict"):
                hours["all"] += c["dur"]
                hours[e["language"]] += c["dur"]
                hours[e["difficulty"]] += c["dur"]
        items.append({k: e[k] for k in ("id", "n", "title", "category", "family", "language", "languages", "difficulty", "duration")}
                     | {"clips": len(e["clips"]), "done": done,
                        "status": "done" if done == len(e["clips"]) else "half" if touched else "todo"})
    total = defaultdict(float)
    for e in SET["excerpts"]:
        for k in ("family", "language", "difficulty"):
            total[e[k]] += e["duration"]
    fixed = sum(len(s["edits"]) for s in states.values())
    notes = store.q("select count(*) n from voice", one=True)["n"]
    midnight = datetime.now().replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
    today = sum(CLIPS[c][1]["dur"] for c, s in states.items() if s["verdict"] and (s["updated_at"] or 0) >= midnight)
    work = sum(s["seconds"] or 0 for s in states.values())  # time actually spent reviewing (capped per clip)
    return {"name": REVIEWER, "hours_done": hours["all"] / 3600, "hours_total": sum(e["duration"] for e in SET["excerpts"]) / 3600,
            "today_hours": today / 3600, "work_hours": work / 3600,
            "done_hours": {k: v / 3600 for k, v in hours.items()}, "total_hours": {k: v / 3600 for k, v in total.items()},
            "words_fixed": fixed, "voice_notes": notes, "excerpts": items,
            "second": {"clips": len(SECOND["clips"]), "done": sum(1 for c in SECOND["clips"] if (states.get(c["clip_id"]) or {}).get("verdict")),
                       "listen": SECOND["listen"]}}


@app.get("/api/excerpt/{eid}")
def excerpt(eid: str):
    e = EXCERPTS.get(eid)
    if not e:
        raise HTTPException(404)
    states = store.clip_states(eid)
    notes = defaultdict(list)
    for v in store.q("select id, clip_id, word, transcript from voice where clip_id in (%s)" % ",".join("?" * len(e["clips"])),
                     [c["clip_id"] for c in e["clips"]]):
        notes[v["clip_id"]].append(v)
    return {**{k: v for k, v in e.items() if k != "clips"},
            "clips": [{**c, "tokens": timed_tokens(c, st), "tags": auto_tags(c, st), "state": st, "voice": notes[c["clip_id"]]}
                      | ({"draft": draft_of(c, st)} if "drafts" in c else {})
                      for c in e["clips"] for st in [states.get(c["clip_id"])]]}


@app.get("/api/lexicon")
def lexicon():
    """Spelling pairs for the spelling check: km = French or wrong spelling -> Kreol, fr = Kreol -> French."""
    return LEXICON


@app.get("/api/audio/{eid}")
def audio(eid: str):
    f = DATA_DIR / "audio" / f"{eid}.mp3"
    if eid not in EXCERPTS or not f.exists():
        raise HTTPException(404)
    return FileResponse(f, media_type="audio/mpeg")


class ClipState(BaseModel):
    verdict: str | None = None  # ok | fixed | skip | unusable (kept, but left out of training)
    edits: dict = {}            # word position -> {show, gone, why[], note, lang}
    why: list = []              # reasons for the whole clip
    note: str = ""
    seconds: float = 0
    draft: str | None = None    # Second review: the draft kept (ht, fr or en)


@app.put("/api/clip/{clip_id}")
def put_clip(clip_id: str, s: ClipState):
    if clip_id not in CLIPS:
        raise HTTPException(404)
    if s.verdict not in (None, "", "ok", "fixed", "skip", "unusable"):
        raise HTTPException(400)
    if s.draft is not None and s.draft not in CLIPS[clip_id][1].get("drafts", {}):
        raise HTTPException(400)
    store.save_clip(clip_id, CLIPS[clip_id][0]["id"], s.verdict, s.edits, s.why, s.note, max(0, min(s.seconds, 3600)), s.draft)
    return {"ok": True}


@app.get("/api/translate")
def translate(q: str, src: str = "fr", lang: str = "mfe"):
    """Instant translations from the dictionary (free); Claude is only called by POST /api/ask."""
    if src not in lookup.LANGS or lang not in lookup.LANGS:
        raise HTTPException(400)
    own = lookup.kreol_hits(q, 1) if src == "mfe" else []
    return {"source_definition": own[0]["en"] if own and lookup.fold(own[0]["w"]) == lookup.fold(q) else "",
            "options": lookup.translate_local(q, src, lang)}


class Ask(BaseModel):
    q: str
    src: str = "fr"
    lang: str
    context: str = ""
    clip_id: str = ""


@app.post("/api/ask")
def ask(a: Ask):
    if a.lang not in lookup.LANGS or a.src not in lookup.LANGS or not a.q.strip():
        raise HTTPException(400)
    try:
        lid, sdef, options = lookup.ask(a.q.strip()[:200], a.src, a.lang, a.context[:600], a.clip_id)
    except lookup.BudgetReached as e:
        raise HTTPException(402, str(e))
    except anthropic.RateLimitError:
        raise HTTPException(429, "Claude is busy, try again in a minute")
    except (anthropic.APIConnectionError, anthropic.APIStatusError) as e:
        raise HTTPException(502, f"Claude is unavailable ({getattr(e, 'status_code', 'network')})")
    return {"id": lid, "source_definition": sdef, "options": options, "spent": store.spent(), "budget": CLAUDE_MAX_USD}


class Choose(BaseModel):
    id: int
    text: str


@app.post("/api/ask/choose")
def choose(c: Choose):
    store.q("update lookups set chosen=? where id=?", (c.text, c.id))
    return {"ok": True}


@app.post("/api/voice")
async def add_voice(file: UploadFile = File(...), clip_id: str = Form(...), word: int | None = Form(None)):
    if clip_id not in CLIPS:
        raise HTTPException(404)
    raw = await file.read()
    if len(raw) > 20_000_000:
        raise HTTPException(413)
    return voice.save(raw, clip_id, word)


@app.get("/api/voice/{vid}")
def get_voice(vid: int):
    v = store.q("select file from voice where id=?", (vid,), one=True)
    if not v:
        raise HTTPException(404)
    return FileResponse(voice.playable(voice.VOICE / v["file"]), media_type="audio/mpeg")  # MP3 plays everywhere


# ---- Try the models: record (or upload) audio, then each chosen model transcribes it -------------------------------
@app.get("/api/try/models")
def try_models():
    return {"models": asr.available(), "max_seconds": asr.MAX_SECONDS, "speakers": asr.SPEAKERS}


@app.get("/api/try")
def try_history():
    return asr.history()


@app.post("/api/try")
async def try_upload(file: UploadFile = File(...)):
    raw = await file.read()
    if len(raw) > 250_000_000:
        raise HTTPException(413, "The file is too big (over 250 MB)")
    try:
        return await run_in_threadpool(asr.save, raw)  # decoding an hour of audio takes a few seconds: not on the main loop
    except ValueError as e:
        raise HTTPException(400, str(e))
    except Exception:
        raise HTTPException(400, "This file could not be read as audio")


class TryRun(BaseModel):
    models: list[str]
    speakers: int = -1  # 0 = off, -1 = find how many, 2-8 = known number of speakers


@app.post("/api/try/{tid}/run")
def try_run(tid: str, body: TryRun):  # starts the models in the background and answers at once
    item = asr.start(tid, body.models, max(-1, min(body.speakers, 8)))
    if item is None:
        raise HTTPException(404)
    return item


@app.get("/api/try/{tid}")
def try_status(tid: str):  # the page asks every few seconds while models are running
    item = asr.status(tid)
    if item is None:
        raise HTTPException(404)
    return item


@app.get("/api/try/{tid}/audio")
def try_audio(tid: str):
    p = asr.audio_path(tid)
    if not p:
        raise HTTPException(404)
    return FileResponse(p, media_type="audio/mpeg")


@app.get("/api/export", response_class=PlainTextResponse)
def export():
    """One JSON line per reviewed clip: final text and its word languages, verdict (train = goes into training),
    reasons, comments, voice-note transcripts, teach/exam. A Second review clip ("<clip>_r2") replaces its first
    version, which then has train false and triage "retranscribe"; the clips to remove have triage "remove"."""
    states, lines = store.clip_states(), []
    notes = defaultdict(list)
    for v in store.q("select clip_id, word, transcript from voice"):
        notes[v["clip_id"]].append(v)
    for cid, s in states.items():
        e, c = CLIPS[cid]
        e = EXCERPTS[c["src"]] if "src" in c else e
        words, langs = final_words(c, s, tags=True)
        extra = ({"replaces": c["orig"]} if "orig" in c else {}) | {"draft": draft_of(c, s)} if "drafts" in c else {"triage": OUT_OF_TRAINING.get(cid)}
        lines.append(json.dumps({"clip_id": cid, "excerpt_id": e["id"], "split": e["split"], "verdict": s["verdict"],
                                 "train": s["verdict"] in TRAIN and cid not in OUT_OF_TRAINING, **extra,
                                 "text": " ".join(words), "word_langs": langs, "myt_text": " ".join(t["t"] for t in toks(c, s)),
                                 "edits": s["edits"], "clip_reasons": s["why"], "clip_note": s["note"],
                                 "voice_notes": notes[cid], "seconds": s["seconds"], "updated_at": s["updated_at"]}, ensure_ascii=False))
    return "\n".join(lines) + "\n"


_last_manual = [0.0]


@app.post("/api/backup")
def backup_now():
    """Back up now (at most once every 10 minutes); the nightly one runs by itself."""
    if time.time() - _last_manual[0] < 600:
        raise HTTPException(429, "A backup ran less than 10 minutes ago")
    _last_manual[0] = time.time()
    try:
        return {"status": backup.run("manual", export)}
    except Exception as e:
        raise HTTPException(502, f"Backup failed: {e!r}"[:300])


backup.start(export)  # nightly at 03:00 Mauritius time, and a few minutes after each start
app.mount("/", StaticFiles(directory=ROOT / "static", html=True), name="static")
