# Kreola Review

The web app where 10 hours of Kreola clips are listened to and corrected by hand. Those hours become the
golden dataset, and they teach Claude how to correct the other ~90 hours the same way.

Works on a laptop and on a phone. Screens:

- **Overview**: progress out of 10 h, the share of each recording type, and the recordings grouped by **category** (tiles
  grouped by family, each with its progress). A category page lists its recordings with clips done, and *Start / Continue*
  and *Next recording* stay in that category.
- **Review**: the clip plays and its words light up as they are spoken.
  - Every word is coloured by its language: **Kreol green, French blue, English red, name or acronym purple**.
    To fix one, tap **Change languages** under the text, pick a colour, then tap the wrong words, or press on a word and drag to another to change the whole run at once (*Done* to stop).
  - A Kreol word written the French way (*tout*, *avec*) has an orange wavy line; its card suggests the Kreol
    spelling (*tou*, *avek*) with one tap. The other way round for French words written the Kreol way.
  - **Not usable?** (top of each clip): Translated, Glitch / unrelated text, Can't hear or Music. The clip is kept
    but left out of training.
  - Click a word to hear only that word.
  - Double-click a word to open its card:
    1. **Correct word**: type the right word(s), or remove a word that was never said. Its language (KM, FR, EN, NE)
       can be changed here too.
    2. **Translate / Find a word**: say which language you write in (Kreol, French or English).
       - *Translate* gives the word in the language you choose, on the right, with a ⇄ swap button.
       - *Find* searches within your own language: input that is misspelled, written as it sounds, or a meaning.
       - Dictionary translations appear instantly and cost nothing.
       - **Translate** asks Claude.
       - Every word, including yours, gets a definition tagged with its language, or *Don't know*.
       - Tap a translation to put it in the correct-word box.
    3. **Comment**: quick reasons, a typed comment, or a voice note (transcribed automatically).
  - Each clip also has a comment, a *before and after* view, and *Clip is correct* / *Save & next clip*.

Every change is saved on the server as you go.

**Second review** (a box on the Overview)
- The clips whose text was wrong (mostly: MyT translated Kreol or French speech into English) get a new transcript.
  It is made by myt with the language forced: Kreol (sent as Haitian Creole, the closest language it knows), French,
  or English.
- Each clip shows your first comment and the three versions. Pick the closest version, then fix it like any clip.
  Switching versions clears that clip's fixes, after asking.
- Word times come from a forced alignment of each version with the audio (Omnilingual CTC on a RunPod GPU,
  `kreola-data/scripts/runpod_second.py`), so tapping a word plays that word.
- The first version of these clips, and the clips to remove, stay in the database. The export marks them
  `train: false` with `triage`, and the new clip (`<clip>_r2`) has `replaces`.
- The box also lists a few clips to listen to again: they are marked Correct but their text is almost all English.

**Getting around**
- **On a laptop:** ← and → change clips, Space plays or pauses (both ignored while typing).
- **On a phone:**
  - the Overview / Review tabs sit at the bottom of the screen;
  - swipe a clip left or right to change clips;
  - the review header (Skip, Save) stays at the top.
- **Category pages** have a strip of every category for one-tap switching, plus ‹ › for the previous or next category.
- **Voice notes** are stored as recorded and served as MP3, so they play on every browser, iPhones included.

## What is where

| Path | What |
|---|---|
| `app/main.py` | the web server (FastAPI): pages, saving, audio, search, voice notes, export |
| `app/lookup.py` | word search: dictionary + Claude (Opus 5.5, spelling rules in the prompt, spending stop) |
| `app/voice.py` | voice notes: stored, then transcribed with myt ASR |
| `app/asr.py` | the **Try** tab: a recording goes to each chosen model (Kreola v2, Kreola v1, myt, the untrained 300M) and comes back as text |
| `app/store.py` | the SQLite database: clips, voice notes, Claude searches, rules, spending |
| `app/static/` | the interface (plain HTML/CSS/JS, no build step) |
| `app/data/dictionary.json` | 447 Kreol entries (vocabulary sheet, Lortograf 2011) + 40,000 French + 40,000 English words |
| `app/data/rules.md` | the project spelling rules v1.0 (given to Claude with every search) |
| `tools/build_review_set.py` | chooses the 10 h and cuts their audio (run once, on the PC with the dataset) |
| `tools/build_dictionary.py` | rebuilds the dictionary from the vocabulary sheet |
| `tools/tag_languages.py` | tags the language of every word -> `app/data/word_tags.json` (`--rules-only`: free; without it, Claude re-checks the mixed clips, about $6) |
| `tools/build_lexicon.py` | the French / Kreol spelling pairs for the spelling check -> `app/data/lexicon.json` |
| `tools/build_second_review.py` | the Second review set from the triage and the new drafts -> `DATA_DIR/second_review.json` (`--upload`: to HF, the site fetches it at every start) |

**Review data never goes to git.** It lives in `DATA_DIR`: `review_set.json`, `audio/` (~210 MB), and `reviews.db` +
`voice/` (your work). On the laptop that is `../kreola-data/00_review/platform/data`; on the server, the `/data` volume.

## Run on the laptop

```bash
python -m venv .venv
.venv/Scripts/python -m pip install -r requirements.txt
.venv/Scripts/python -m uvicorn app.main:app --port 8770
```

Then open http://localhost:8770. Keys are read from the Windows user environment variables `ANTHROPIC_API_KEY`,
`MYT_API_KEY` and `MYT_BASE_URL`. No password is asked locally unless `REVIEW_PASSWORD` is set.

## Host on EasyPanel

1. **Create the app** in EasyPanel → *App* → source *GitHub* (this repository) → build *Dockerfile*.
2. **Environment:** add the variables listed in `.env.example`. `REVIEW_PASSWORD` is optional: without it anyone with
   the address can use the app (and its Claude credit, capped by `CLAUDE_MAX_USD`). With it, each browser signs in once
   and stays signed in for 30 days; it then needs a long random `SESSION_SECRET` too.
3. **Storage:** add a volume mounted at `/data`. Nothing to copy by hand: on its first start the app downloads the
   review set and its audio (~210 MB, about 2 minutes) from the private dataset `devislandai/kreola-speech`
   (`05_review/platform/`), using `HF_TOKEN`. Later starts reuse what is on the volume.
4. **Domain:** set the domain with HTTPS on, pointing to port `8000`.
5. **Backups are automatic.** See below.

## Backups and restoring

**When it runs:** every night at 03:00 Mauritius time, and 5 minutes after each start or redeploy. It is skipped when
nothing has changed.

**Where it goes:** the private dataset `devislandai/kreola-speech`, under `05_review/platform/backups/`.
- `<YYYY-MM-DD_HHMM>/reviews.db` is a full snapshot of the database. Old copies are kept, so you can go back to any
  earlier night.
- `<YYYY-MM-DD_HHMM>/reviews.jsonl` holds the same reviews as readable lines.
- `voice/` holds every voice note, each uploaded once.

**Token:** it needs `HF_TOKEN` (or `HF_BACKUP_TOKEN`) with **write** access to the dataset. With a read-only token the
app still works, but its log shows `backup FAILED`.

**To check it:** look in the server log for `backup done …`. `POST /api/backup` runs one right away, at most once every
10 minutes.

**To restore:**
1. In EasyPanel, stop the app.
2. In the `/data` volume, replace `reviews.db` with the chosen backup's `reviews.db`, and copy back the files from
   `backups/voice/` into `voice/`.
3. Start the app again.

## The Try tab (test the models)

Record yourself or upload a recording (any audio or video file: iPhone Voice Memos `.m4a`, `.mp3`, `.wav`...; up to
60 minutes, `TRY_MAX_MINUTES`, and 250 MB), tick the models, and each model's text appears as soon as it is ready, with
the time it took. The models run in the background on the server and the page shows how far each one is (part 12 of
45), so a whole meeting works: closing the page or locking the phone does not stop it, and the try is still there
when you come back. Every try is kept in `DATA_DIR/tries` (audio + texts) and listed under "Earlier tries".

- **Kreola v2**, **Kreola v1** and **Omnilingual 300M, untrained** run on the server's processor with sherpa-onnx, from the int8 files
  in the private model repo `devislandai/kreola-asr-training` (`onnx/<name>/`, made by `kreola-data/train/export_onnx.py`).
  They are downloaded on first use (needs `HF_TOKEN` with read access) and loaded once: the first try takes about a
  minute, later ones a few seconds. Each loaded model uses about 1.1 GB of memory; `ASR_THREADS` (default 2) sets the
  processor threads.
- **myt** goes through its API (`MYT_API_KEY`, `MYT_BASE_URL`). It is paid, so the page sends it at most
  `TRY_MYT_MINUTES_PER_DAY` minutes of audio a day (default 60); after that the other models still work.
- Only the speech is transcribed: a speech detector (Silero VAD, MIT licence, the file `app/vad/silero_vad.onnx`, run
  by sherpa-onnx) finds where someone speaks, and pauses and noise are skipped, so no model writes invented words
  there. Each result shows how much was skipped. The speech parts are joined into pieces of at most 30 s (what the
  models were trained on); myt gets pieces of up to 2 minutes. If the detector cannot run, the whole recording is
  cut at its quietest moments instead.
- **Who is speaking** (choice under the models: find the speakers, a known number, or off): speaker diarization by
  sherpa-onnx with two small models downloaded once from the model repo (`diarize/`: pyannote segmentation 3.0, MIT;
  WeSpeaker ResNet34 voiceprints, Apache 2.0). It runs once per try (about 3 minutes for a 22-minute meeting on the
  laptop), then each word of our models goes to the speaker talking at that moment and the text is shown as
  "Speaker 1 · 0:42 …" paragraphs; tapping one (or any word) plays the recording from there, and while it plays the
  paragraph and the word being heard light up, so a wrong speaker switch is easy to spot. myt gives no word times, so its text
  stays plain. `TRY_SPEAKER_THRESHOLD` (default 0.5) sets how easily voices are split: on Recording 15, 0.5 found 2
  speakers, 0.3 found 5, 0.2 found 10. Our models take turns on the processor (one at a
  time), so a second try waits while another is running. Rough speed with 2 threads: a 20-minute meeting takes a few
  minutes per model. A server restart stops a running try; the page then says so and it can be sent again.

## Costs

A Claude search with Claude Opus 5.5 costs about $0.02 for the first search, and less for searches made within the next 5
minutes, because the spelling rules are then read from Claude's cache. The app stops searching at `CLAUDE_MAX_USD` (default $9),
and the translator shows what has been spent after each search. `CLAUDE_MODEL=claude-sonnet-5-5` halves the cost.

## Credits

French and English word lists: [wordfreq](https://github.com/rspeer/wordfreq) (CC BY-SA 4.0). Kreol spellings: Lortograf
Kreol Morisien (2011) and the Kreola vocabulary sheet.
