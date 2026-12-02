"""Build the Second review set: the clips the reviewer flagged as wrongly transcribed, with new drafts to check.

  python tools/build_second_review.py            -> writes DATA_DIR/second_review.json
  python tools/build_second_review.py --upload   -> also puts it on the HF dataset (the hosted site fetches it at start)

Inputs (all outside git, the review data stays private):
  kreola-data/00_review/triage/triage_<date>.json   the reviewer's comments sorted into groups (approved 2 Dec 2026)
  kreola-data/00_review/triage/redo_drafts.jsonl    new myt drafts, language forced to ht (Haitian Creole, the closest
                                                     Whisper language to Kreol), fr and en; one line per clip and language
Each clip gets the three drafts as word lists. Word times come from the Omnilingual alignment (ALIGN below, made by
kreola-data/scripts/runpod_second.py); a draft it could not align gets estimated times (spread by word length).
Word languages come from the rule tagger in tag_languages.py.
"""
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from tag_languages import DATA, HERE, names, rule_tags, word_stats  # noqa: E402

TRIAGE_DIR = HERE.parent / "kreola-data" / "00_review" / "triage"
TRIAGE = sorted(TRIAGE_DIR.glob("triage_*.json"))[-1]
DRAFTS = TRIAGE_DIR / "redo_drafts.jsonl"
OUT = DATA / "second_review.json"
HF_PATH = "05_review/platform/second_review.json"
# real word times (HF 04_synchronized/_second/second.json, downloaded here); without it the times are estimated
ALIGN = HERE.parent / "kreola-data" / "staging" / "kreola-speech" / "04_synchronized" / "_second" / "second.json"
WLANG = {"ht": "mfe_Latn", "fr": "fra_Latn", "en": "eng_Latn"}
# the draft shown first, from the reviewer's comment: "audio in French" -> fr, "audio in English" -> en, else Kreol
FIRST_FR = {"radio_151_0018", "radio_129_0002", "radio_160_0006", "social_468_0001", "social_316_0013", "social_481_0002",
            "podcast_019_0126"}
FIRST_EN = {"ad_180_0002"}


def timed(words, dur):
    """Spread the words over the clip by their length (an estimate, replaced by the alignment pass)."""
    lo, hi = min(.15, dur * .05), max(dur - .15, dur * .95)
    weights = [len(w) + 2 for w in words]
    step, t, out = (hi - lo) / max(1, sum(weights)), lo, []
    for w, k in zip(words, weights):
        out.append({"t": w, "s": round(t, 2), "e": round(t + k * step * .9, 2)})
        t += k * step
    return out


def aligned(words, dur, res):
    """Real word times from the Omnilingual alignment (kreola-data/scripts/runpod_second.py), else the estimate.
    The aligner skips words with no letter or digit ("-", "..."); those sit between their neighbours."""
    al = (res or {}).get("omni") or {}
    real = [w for w in words if re.search(r"\w", w)]
    if al.get("status") != "ok" or [a["w"] for a in al["words"]] != real:
        return timed(words, dur), False
    it, out = iter(al["words"]), []
    for w in words:
        if re.search(r"\w", w):
            a = next(it)
            out.append({"t": w, "s": round(a["start"], 2), "e": round(max(a["end"], a["start"] + .05), 2)})
        else:
            s = out[-1]["e"] if out else 0.0
            out.append({"t": w, "s": s, "e": s})
    for k, o in enumerate(out):  # a skipped word at the start takes the next word's start
        if o["s"] == o["e"] and k + 1 < len(out):
            o["e"] = out[k + 1]["s"] if out[k + 1]["s"] > o["s"] else o["s"]
    return out, True


def main():
    align = json.loads(ALIGN.read_text(encoding="utf-8")) if ALIGN.exists() else {}
    n_real = n_est = 0
    rs = json.loads((DATA / "review_set.json").read_text(encoding="utf-8"))
    clips = {c["clip_id"]: (e, i, c) for e in rs["excerpts"] for i, c in enumerate(e["clips"])}
    tri = json.loads(TRIAGE.read_text(encoding="utf-8"))["groups"]
    drafts = {}
    for line in DRAFTS.open(encoding="utf-8"):
        d = json.loads(line)
        drafts.setdefault(d["clip_id"], {})[d["language"]] = d["text"]
    stats, nameset = word_stats(), names()
    out = []
    for x in tri["retranscribe"]:
        cid = x["clip_id"]
        e, i, c = clips[cid]
        ds = {}
        for lang, text in drafts.get(cid, {}).items():
            words = text.split()
            if words:
                toks, real = aligned(words, c["dur"], align.get(f"{cid}_r2:{lang}"))
                n_real, n_est = n_real + real, n_est + (not real)
                ds[lang] = {"tokens": toks, "tags": rule_tags(words, WLANG[lang], stats, nameset)}
        if not ds:
            print(f"no draft for {cid}, left out")
            continue
        first = "fr" if cid in FIRST_FR else "en" if cid in FIRST_EN else "ht"
        out.append({"clip_id": f"{cid}_r2", "orig": cid, "src": e["id"], "index": i, "title": e["title"], "category": e["category"],
                    "offset": c["offset"], "dur": c["dur"], "language": WLANG[first], "note": x["note"],
                    "default": first if first in ds else next(iter(ds)), "drafts": ds})
    listen = [{"clip_id": x["clip_id"], "src": clips[x["clip_id"]][0]["id"], "index": clips[x["clip_id"]][1],
               "title": clips[x["clip_id"]][0]["title"]} for x in tri.get("listen", [])]
    res = {"triage": TRIAGE.name, "groups": {g: [x["clip_id"] for x in xs] for g, xs in tri.items()}, "clips": out, "listen": listen}
    OUT.write_text(json.dumps(res, ensure_ascii=False), encoding="utf-8")
    print(f"{len(out)} clips to check, {len(listen)} to listen to; word times: {n_real} drafts aligned, {n_est} estimated. Written {OUT}")
    if "--upload" in sys.argv:
        from huggingface_hub import HfApi
        HfApi().upload_file(path_or_fileobj=str(OUT), path_in_repo=HF_PATH, repo_id="devislandai/kreola-speech", repo_type="dataset",
                            commit_message=f"Second review set ({len(out)} clips, from {TRIAGE.name})")
        print(f"uploaded to {HF_PATH}")


if __name__ == "__main__":
    main()
