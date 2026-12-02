"""Word times for the site from the forced alignment of the reviewer's final text (run 2, 2 Dec 2026).

  python tools/build_site_times.py            -> DATA_DIR/word_times.json
  python tools/build_site_times.py --upload   -> also to the HF dataset (the hosted site fetches it at every start)

Inputs (kreola-data, outside git):
  staging/kreola-speech/04_synchronized/_golden/golden_times.json   words + refined times, recording timeline
                                                                     (scripts/golden_align_report.py)
  00_review/platform/data/site_offsets.json                         shift of the site's audio, clip by clip
                                                                     (scripts/site_offsets.py)
The site's audio of some social / ad excerpts is 0.06-0.14 s late on the original recording, so each time gets its
clip's shift added. The server (app/main.py timed_tokens) gives each box the span of the words typed in it, as long
as the clip's final words are still the ones aligned.
"""
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from tag_languages import DATA  # noqa: E402

KD = HERE.parent.parent / "kreola-data"
GOLD = KD / "staging" / "kreola-speech" / "04_synchronized" / "_golden" / "golden_times.json"
OFFS = DATA / "site_offsets.json"
OUT = DATA / "word_times.json"
HF_PATH = "05_review/platform/word_times.json"


def main():
    gold = json.loads(GOLD.read_text(encoding="utf-8"))
    offs = json.loads(OFFS.read_text(encoding="utf-8"))
    out, moved = {}, 0
    for cid, g in gold.items():
        lag = (offs.get(cid.removesuffix("_r2")) or {}).get("lag") or 0.0
        moved += abs(lag) > 0.02
        out[cid] = {"words": g["words"], "times": [[round(s + lag, 3), round(e + lag, 3)] for s, e in g["times"]]}
    OUT.write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
    print(f"{len(out)} clips ({moved} moved onto the site's audio) -> {OUT}")
    if "--upload" in sys.argv:
        from huggingface_hub import HfApi
        HfApi().upload_file(path_or_fileobj=str(OUT), path_in_repo=HF_PATH, repo_id="devislandai/kreola-speech", repo_type="dataset",
                            commit_message=f"site word times ({len(out)} clips)")
        print(f"uploaded to {HF_PATH}")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
