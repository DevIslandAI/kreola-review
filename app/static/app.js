/* Kreola Review: screens (Overview, category, Review), word card, autosave, voice notes. No build step. */
const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]));
const fmt = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const hm = h => `${Math.floor(h)} h ${String(Math.round(h % 1 * 60)).padStart(2, '0')}`;  // non-breaking: "10 h 02" never splits
const phone = () => matchMedia('(max-width:720px)').matches;
const TOUCH = matchMedia('(pointer:coarse)').matches, TAP = TOUCH ? 'Tap' : 'Click', TAP2 = TOUCH ? 'Double-tap' : 'Double-click';
const LANG = {mfe_Latn: 'Kreol', fra_Latn: 'French', eng_Latn: 'English'};
const DIFF = {hard: 'Hard', typ: 'Typical', easy: 'Easy'};
const nice = s => { s = String(s).replace(/_/g, ' '); return s[0].toUpperCase() + s.slice(1); };
const langs = e => ['mfe_Latn', 'fra_Latn', 'eng_Latn'].filter(l => (e.languages || [e.language]).includes(l)).map(l => LANG[l]).join(' + ');
const WORD_WHY = ['Misheard', 'Spelling', 'Can’t hear', 'Wrong language', 'Timing off'];
const CLIP_WHY = ['Can’t hear', 'Timing off', 'Wrong language', 'Music behind', 'Several speakers'];
/* not usable: the clip is kept but left out of training, with one of these reasons */
const NU_WHY = [['Translated', 'The text is in another language than the audio'], ['Glitch / unrelated text', 'The text has nothing to do with what is said'],
  ['Can’t hear', 'Too noisy, too quiet or cut off'], ['Music', 'Music or singing covers the voice']];
/* word languages: K Kreol, F French, E English, N name or acronym (auto-tagged, the reviewer has the last word) */
const LG = {K: 'KM', F: 'FR', E: 'EN', N: 'NE'}, LGNAME = {K: 'Kreol', F: 'French', E: 'English', N: 'Name or acronym'};
let LEX = {km: {}, fr: {}};  // spelling pairs: km = French or wrong spelling -> Kreol, fr = Kreol -> French

async function api(path, opt = {}) {
  const r = await fetch('api/' + path, {headers: opt.body && !(opt.body instanceof FormData) ? {'Content-Type': 'application/json'} : {}, ...opt,
    body: opt.body && !(opt.body instanceof FormData) ? JSON.stringify(opt.body) : opt.body});
  if (r.status === 401 && path !== 'login') { login(); throw new Error('login'); }
  if (!r.ok) { let d = ''; try { d = (await r.json()).detail; } catch (e) {} throw new Error(d || `Error ${r.status}`); }
  return r.headers.get('content-type')?.includes('json') ? r.json() : r.text();
}
function toast(t) { $('#toastT').textContent = t; $('#toast').classList.add('on'); clearTimeout(toast.h); toast.h = setTimeout(() => $('#toast').classList.remove('on'), 1800); }

/* ───── routing ───── */
let OV = null;
async function route() {
  closeCard(); stopAudio(); tryLeave();
  const h = location.hash.replace(/^#\/?/, '').split('/');
  $$('[data-nav]').forEach(a => a.classList.toggle('on', a.dataset.nav === ({r: 'review', review: 'review', try: 'try'}[h[0]] || 'overview')));
  if (h[0] !== 'c') filter = 'all';
  document.body.classList.toggle('in-review', h[0] === 'r');
  try {
    if (h[0] === 'c' && h[1]) return category(decodeURIComponent(h[1]));
    if (h[0] === 'r' && h[1]) return review(decodeURIComponent(h[1]), +h[2] || 0);
    if (h[0] === 'try') return tryPage();
    if (h[0] === 'review') { OV = await api('overview'); const n = nextUp(OV); return n ? (location.hash = `#/r/${n.id}`) : overview(); }
    return overview();
  } catch (e) { if (e.message !== 'login') $('#main').innerHTML = `<div class="card" style="margin-top:24px">Something went wrong: ${esc(e.message)}</div>`; }
}
addEventListener('hashchange', route);
function nextUp(ov, cat) { const xs = ov.excerpts.filter(e => !cat || e.category === cat); return xs.find(e => e.status === 'half') || xs.find(e => e.status === 'todo'); }
function pill(ov) { $('#pill').innerHTML = `<b>${hm(ov.hours_done)}</b> of ${Math.round(ov.hours_total)} h reviewed`; }

/* ───── login ───── */
function login() {
  $('#top').hidden = true;
  $('#main').innerHTML = `<div class="card login screen"><h1>Kreola Review</h1><p class="sub">Enter the password to continue.</p>
    <form id="lf"><div class="field"><input type="password" id="pw" placeholder="Password" autocomplete="current-password"></div>
    <div class="err" id="lerr"></div><button class="btn primary" style="width:100%">Sign in</button></form></div>`;
  $('#pw').focus();
  $('#lf').onsubmit = async ev => { ev.preventDefault();
    try { await api('login', {method: 'POST', body: {password: $('#pw').value}}); start(); } catch (e) { $('#lerr').textContent = 'Wrong password'; } };
}

/* ───── overview ───── */
const FCOL = {conversation: '#6B7F6E', social_video: '#A7B8A7', public_speaking: '#C9BDAF', broadcast: '#8FA394', advert: '#DCCFBF'};
const fcol = f => FCOL[f] || '#C9BDAF';  // one colour per family, everywhere
let filter = 'all', shown = 40;
async function overview() {
  const ov = OV = await api('overview'); pill(ov);
  const pct = Math.round(ov.hours_done / ov.hours_total * 100), next = nextUp(ov), hour = new Date().getHours();
  // time left = your reviewing time per hour of audio so far x audio left (shown once there is enough to measure)
  const pace = ov.hours_done * 60 >= 2 && ov.work_hours > 0 ? ov.work_hours / ov.hours_done * (ov.hours_total - ov.hours_done) : 0;
  const dur = h => h * 60 < 60 ? `${Math.round(h * 60)} min` : hm(h);
  const fams = Object.entries(ov.total_hours).filter(([k]) => ov.excerpts.some(e => e.family === k)).sort((a, b) => b[1] - a[1]);
  const famTot = fams.reduce((a, [, h]) => a + h, 0);
  $('#main').innerHTML = `<section class="screen">
  <div class="card hero">
    <div class="hhead">
      <div class="ring"><svg viewBox="0 0 150 150"><circle cx="75" cy="75" r="62" fill="none" stroke="#E7E1D8" stroke-width="14"/>
        <circle cx="75" cy="75" r="62" fill="none" stroke="#6B7F6E" stroke-width="14" stroke-linecap="round" stroke-dasharray="390" stroke-dashoffset="${390 - 390 * Math.max(pct, .5) / 100}"/></svg>
        <div class="v"><b>${pct}%</b></div></div>
      <div class="hi"><h1>Good ${hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening'}, ${esc(ov.name)}</h1>
        <p class="sub"><b>${hm(ov.hours_done)}</b> of ${Math.round(ov.hours_total)} h reviewed · ${hm(ov.hours_total - ov.hours_done)} to go</p></div>
    </div>
    <div class="kpis">
      <div><b>${dur(ov.today_hours)}</b><span>Today</span></div>
      <div><b>${ov.words_fixed.toLocaleString()}</b><span>Words fixed</span></div>
      <div><b>${ov.voice_notes}</b><span>Voice notes</span></div>
      <div title="Time you spend per hour of audio, so far, times the audio left">${pace ? `<b>≈ ${Math.round(pace)} h</b><span>Left at your pace</span>` : '<b>—</b><span>Pace after a few clips</span>'}</div>
    </div>
    ${next ? `<a class="upnext" href="#/r/${encodeURIComponent(next.id)}">
      <span class="pdot"><svg width="16" height="16" viewBox="0 0 20 20"><path d="M6 3.5v13l11-6.5z" fill="currentColor"/></svg></span>
      <span class="ut"><small>${next.status === 'half' ? 'Continue' : 'Start'}</small><b>${nice(next.category)}</b><span class="uc">${next.done}/${next.clips} clips</span></span>
      <span class="go"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg></span></a>`
      : '<div class="upnext"><span class="ut"><small>All done</small><b>Every recording is reviewed 🎉</b></span></div>'}
  </div>
  ${secondBox(ov.second)}
  <div style="margin-top:20px">
    <div class="card"><h2>Your ${Math.round(ov.hours_total)} hours</h2>
      <div class="stack">${fams.map(([f, h], i) => `<i style="flex:${h};background:${fcol(f)}"><em class="tip">${nice(f)} · ${Math.round(h / famTot * 100)}% · ${hm(h)}</em></i>`).join('')}</div>
      <div class="legend">${fams.map(([f, h], i) => `<span><em style="background:${fcol(f)}"></em>${nice(f)} <b>${Math.round(h / famTot * 100)}%</b></span>`).join('')}</div></div>
  </div>
  <div class="card" style="margin-top:20px"><h2>Recordings by category</h2><div id="cats"></div></div></section>`;
  $$('.stack i').forEach(el => el.onclick = () => { const on = el.classList.contains('on'); $$('.stack i').forEach(x => x.classList.remove('on')); if (!on) el.classList.add('on'); });
  cats();
}
/* Second review: the clips you said were wrongly transcribed, with a new transcript to check (and a few to listen to) */
function secondBox(x) {
  if (!x || !x.clips) return '';
  const p = Math.round(x.done / x.clips * 100), left = x.clips - x.done;
  return `<div class="card second" style="margin-top:20px">
    <div class="shead"><span class="sbadge">2</span><div><h2>Second review</h2>
      <p class="sub">New transcripts for the ${x.clips} clips you said were wrong. Check each one like a normal clip.</p></div>
      <a class="btn ${left ? 'primary' : 'ghost'}" href="#/r/second">${left ? (x.done ? 'Continue' : 'Start') + ' →' : '✓ Done'}</a></div>
    <div class="rowbar" style="margin:14px 0 0;grid-template-columns:1fr 150px"><div class="bar"><i style="width:${p}%"></i></div><span class="n">${x.done} of ${x.clips} clips · ${p}%</span></div>
    ${x.listen.length ? `<details class="listen"><summary>Also listen to ${x.listen.length} clips</summary>
      <p class="hint">You marked them Correct, but the text is almost all English. If the audio is not English, add a comment.</p>
      <div class="lchips">${x.listen.map(l => `<a class="chip" href="#/r/${encodeURIComponent(l.src)}/${l.index}" title="${esc(l.title)}">${esc(l.clip_id)}</a>`).join('')}</div></details>` : ''}
  </div>`;
}
/* categories: tiles grouped by family, each with its clip progress; a tile opens the category page */
function catStats() {
  const c = {};
  for (const e of OV.excerpts) {
    const x = c[e.category] ??= {cat: e.category, family: e.family, recs: 0, recsDone: 0, clips: 0, clipsDone: 0, hours: 0};
    x.recs++; x.recsDone += e.status === 'done'; x.clips += e.clips; x.clipsDone += e.done; x.hours += e.duration / 3600;
  }
  return Object.values(c);
}
function famOrder() {
  const fams = {};
  catStats().forEach(x => (fams[x.family] ??= []).push(x));
  return Object.entries(fams).map(([f, xs]) => [f, xs.sort((a, b) => b.hours - a.hours)])
    .sort((a, b) => b[1].reduce((s, x) => s + x.hours, 0) - a[1].reduce((s, x) => s + x.hours, 0));
}
function cats() {
  $('#cats').innerHTML = famOrder().map(([f, xs]) => {
    const c = xs.reduce((s, x) => s + x.clips, 0), d = xs.reduce((s, x) => s + x.clipsDone, 0), h = xs.reduce((s, x) => s + x.hours, 0);
    return `<section class="fam" style="--fc:${fcol(f)}"><header><span class="fdot"></span><h3>${nice(f)}</h3>
      <span class="fm">${xs.length} categor${xs.length > 1 ? 'ies' : 'y'} · ${hm(h)}</span><span class="fp">${Math.round(d / c * 100)}%</span></header>
      <div class="tiles">${xs.map(x => { const p = Math.round(x.clipsDone / x.clips * 100);
        return `<a class="tile ${p === 100 ? 'done' : ''}" href="#/c/${encodeURIComponent(x.cat)}"><b>${nice(x.cat)}</b>
          <span class="tm">${x.recs} recording${x.recs > 1 ? 's' : ''} · ${hm(x.hours)}</span><div class="bar"><i style="width:${p}%"></i></div>
          <span class="tp">${p === 100 ? '✓ Done' : p ? `${p}% · ${x.recsDone} of ${x.recs} done` : 'Not started'}</span></a>`; }).join('')}</div></section>`; }).join('');
}
/* one category: every recording in it, with what is done and what is not */
async function category(cat) {
  OV = await api('overview'); pill(OV);
  const x = catStats().find(s => s.cat === cat);
  if (!x) return (location.hash = '#/');
  const next = nextUp(OV, cat), p = Math.round(x.clipsDone / x.clips * 100);
  const all = famOrder().flatMap(([, xs]) => xs), k = all.findIndex(y => y.cat === cat), prev = all[k - 1], nxt = all[k + 1];
  const strip = `<nav class="catstrip" aria-label="Categories">${all.map(y => `<a class="cchip ${y.cat === cat ? 'on' : ''}" style="--fc:${fcol(y.family)}" href="#/c/${encodeURIComponent(y.cat)}"><span class="fdot"></span>${nice(y.cat)}<small>${Math.round(y.clipsDone / y.clips * 100)}%</small></a>`).join('')}</nav>`;
  $('#main').innerHTML = `<section class="screen">${strip}
  <div class="rvhead"><a class="back" href="#/"><svg width="16" height="16" viewBox="0 0 16 16"><path d="M10 3 5 8l5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>Overview</a>
    <div class="cathead"><h1>${nice(cat)}</h1><span class="catnav">
      <a class="nb" ${prev ? `href="#/c/${encodeURIComponent(prev.cat)}" title="${nice(prev.cat)}"` : 'aria-disabled="true"'}>‹</a><a class="nb" ${nxt ? `href="#/c/${encodeURIComponent(nxt.cat)}" title="${nice(nxt.cat)}"` : 'aria-disabled="true"'}>›</a></span></div>
    <div class="meta" style="margin-top:6px"><span>${nice(x.family)}</span><i></i><span>${x.recs} recording${x.recs > 1 ? "s" : ""}</span><i></i><span>${hm(x.hours)}</span><i></i><span>${x.clips} clips</span></div></div>
  <div class="card catbar"><div style="flex:1"><div class="rowbar" style="margin:0;grid-template-columns:1fr 150px"><div class="bar"><i style="width:${p}%"></i></div><span class="n">${x.clipsDone} of ${x.clips} clips · ${p}%</span></div></div>
    ${next ? `<a class="btn primary" href="#/r/${encodeURIComponent(next.id)}">${next.status === 'half' ? 'Continue' : 'Start'} →</a>` : '<span class="tag">✓ All done</span>'}</div>
  <div class="card" style="margin-top:20px">
    <div style="display:flex;align-items:center;gap:16px;flex-wrap:wrap"><h2 style="margin:0">Recordings</h2>
      <div class="seg" id="filter" style="margin-left:auto">${[['all', 'All'], ['todo', 'To do'], ['half', 'Started'], ['done', 'Done']].map(([k, l]) => `<button data-f="${k}" class="${filter === k ? 'on' : ''}">${l}</button>`).join('')}</div></div>
    <div class="list" id="list"></div><div class="more" id="more"></div>
  </div></section>`;
  $$('#filter button').forEach(b => b.onclick = () => { filter = b.dataset.f; shown = 40; $$('#filter button').forEach(y => y.classList.toggle('on', y === b)); list(cat); });
  $('.cchip.on')?.scrollIntoView({inline: 'center', block: 'nearest'});
  list(cat);
}
function list(cat) {
  const all = OV.excerpts.filter(e => e.category === cat && (filter === 'all' || e.status === filter));
  const pills = e => ['mfe_Latn', 'fra_Latn', 'eng_Latn'].filter(l => (e.languages || [e.language]).includes(l)).map(l => `<span class="lp ${l.slice(0, 3)}">${LANG[l] || l}</span>`).join('');
  const segs = e => Array.from({length: e.clips}, (_, i) => `<i class="${i < e.done ? 'on' : ''}"></i>`).join('');
  $('#list').innerHTML = (all.length ? `<div class="lhead"><span></span><span>Recording</span><span>Language</span><span>Difficulty</span><span>Clips</span><span>Length</span></div>` : '')
    + all.slice(0, shown).map(e => `<a class="row" href="#/r/${encodeURIComponent(e.id)}">
    <span class="st ${e.status}">${e.status === 'done' ? '✓' : ''}</span>
    <span class="t" title="${esc(e.title)}">${esc(e.title)}</span>
    <span class="langs">${pills(e)}</span>
    <span class="dp ${e.difficulty}">${DIFF[e.difficulty]}</span>
    <span class="cl"><span class="segs">${segs(e)}</span><span class="cn">${e.done}/${e.clips}</span></span>
    <span class="d">${fmt(e.duration)}</span></a>`).join('') || '<p class="empty">Nothing here yet.</p>';
  $('#more').innerHTML = all.length > shown ? `<button class="btn ghost small">Show more (${all.length - shown})</button>` : '';
  if (all.length > shown) $('#more button').onclick = () => { shown += 60; list(cat); };
}

/* ───── review ───── */
const audio = new Audio(); audio.preload = 'auto';
let EX = null, cur = 0, stopAt = null, heardJ = null, clipT0 = Date.now(), lastTap = {};
function stopAudio() { audio.pause(); stopAt = null; heardJ = null; }
const C = () => EX.clips[cur];
const autoplay = () => { try { return localStorage.getItem('kreola.autoplay') !== '0'; } catch (e) { return true; } };  // on by default
const S = () => C().state || (C().state = {edits: {}, why: [], note: '', verdict: null});
const shown_ = (t, i) => { const e = S().edits[i] || {}; return e.show ?? t.auto ?? t.t; };
const wordVoice = i => C().voice.filter(v => v.word === i);
const flagged = i => { const e = S().edits[i] || {}; return (e.why || []).length || e.note || wordVoice(i).length; };
const touched = c => c.state && (Object.keys(c.state.edits || {}).length || (c.state.why || []).length || c.state.note);
const mine = (t, i) => { const e = S().edits[i] || {}; return e.gone || (e.show != null && e.show !== (t.auto ?? t.t)); };
const tagOf = i => (S().edits[i] || {}).lang || (C().tags || '')[i] || 'K';
/* change languages: pick a language, then each tapped word takes it (null = off, taps play words as usual) */
let brush = null;
function setLang(i, l) {
  const e = {...(S().edits[i] || {})};
  if (l === ((C().tags || '')[i] || 'K')) delete e.lang; else e.lang = l;
  if (Object.keys(e).length) S().edits[i] = e; else delete S().edits[i];
}
/* spelling check: a Kreol word written the French way (or a French word written the Kreol way) -> the right spelling */
function spellFix(word, lg) {
  word = (word || '').trim();
  if (!word || /\s/.test(word)) return null;
  const m = word.match(/^([^\p{L}\p{N}']*)(.*?)([^\p{L}\p{N}']*)$/u), core = m[2].toLowerCase().replace(/’/g, "'");
  const to = (lg === 'K' ? LEX.km : lg === 'F' ? LEX.fr : {})[core];
  return to ? m[1] + (/^\p{Lu}/u.test(m[2]) ? to[0].toUpperCase() + to.slice(1) : to) + m[3] : null;
}

async function review(id, start) {
  EX = null; cur = 0;
  if (!OV) OV = await api('overview');
  pill(OV);
  EX = await api('excerpt/' + encodeURIComponent(id));
  const first = EX.clips.findIndex(c => !c.state?.verdict);
  cur = start || (first < 0 ? 0 : first);
  $('#main').innerHTML = `<section class="screen">
  <div class="rvbar" id="rvbar">
    <a class="back" href="${EX.id === 'second' ? '#/' : '#/c/' + encodeURIComponent(EX.category)}" title="Back to ${EX.id === 'second' ? 'Overview' : nice(EX.category)}"><svg width="16" height="16" viewBox="0 0 16 16"><path d="M10 3 5 8l5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg><span>Back</span></a>
    <span class="grow"></span>
    <div class="rvnav"><button class="nb" id="prevc" aria-label="Previous clip" title="Previous clip (←)">‹</button><span id="clipno"></span><button class="nb" id="nextc" aria-label="Next clip" title="Next clip (→)">›</button></div>
    <button class="btn quiet helpbtn" id="helpbtn" title="Translate / find a word"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h8M8 3v2M6 5c0 4 2 7 6 9M10 5c0 3-2 6-6 8"/><path d="m13 21 4-9 4 9M14.5 18h5"/></svg><span class="tw">Translate</span></button>
    <button class="btn quiet autop" id="autop" role="switch" title="Play the next clip automatically after saving"><span class="aplbl">Auto-play</span><span class="sw" aria-hidden="true"><i></i></span></button>
    <button class="btn ghost approveall2" id="approveall2" hidden></button>
    <button class="btn quiet" id="skip">Skip</button>
    <button class="btn primary" id="ok">✓ <span id="okl">Clip is correct</span></button>
  </div>
  <div class="rv">
    <nav class="card rail" id="rail" aria-label="Clips"></nav>
    <div class="card" id="clipcard"></div>
    <aside class="card help" id="help"><div style="display:flex;align-items:center"><h2 style="margin:0">Translate</h2><button class="btn quiet helpbtn" id="helpx" style="margin-left:auto;padding:4px 10px">Close</button></div>
      <div class="tr" id="htr" style="margin-top:14px"></div>
      <p class="hint" style="margin-top:14px">Tap a result to copy it. To change a word in the text, double-click the word.</p></aside>
  </div>
  <div class="actbar" id="actbar">
    <button class="approveall" id="approveall" hidden></button>
    <div class="arow"><button class="ab nb2" id="aprev" aria-label="Previous clip">‹</button>
      <button class="ab save" id="aok">✓ <span id="aokl">Correct</span></button>
      <button class="ab nb2" id="anext" aria-label="Next clip">›</button></div>
    <div class="arow"><button class="ab quiet" id="askip">Skip</button>
      <button class="ab talk" id="holdmic" aria-label="Hold to record a voice note"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg><span class="lbl">Hold to talk</span></button>
      <button class="ab aplay" id="aplay"><svg id="api" width="16" height="16" viewBox="0 0 20 20"><path d="M6 3.5v13l11-6.5z" fill="currentColor"/></svg><span>Play</span></button></div>
  </div></section>`;
  translator($('#htr'), w => { navigator.clipboard?.writeText(w); toast(`Copied “${w}”`); });
  $('#helpbtn').onclick = () => $('#help').classList.add('on'); $('#helpx').onclick = () => $('#help').classList.remove('on');
  $('#ok').onclick = $('#aok').onclick = () => verdict(); $('#skip').onclick = $('#askip').onclick = () => verdict('skip');
  $('#aprev').onclick = () => $('#prevc').click(); $('#anext').onclick = () => $('#nextc').click(); $('#aplay').onclick = () => $('#play').click();
  $('#autop').classList.toggle('on', autoplay()); $('#autop').setAttribute('aria-checked', autoplay());
  $('#autop').onclick = () => { const on = !autoplay(); try { localStorage.setItem('kreola.autoplay', on ? '1' : '0'); } catch (e) {} $('#autop').classList.toggle('on', on); $('#autop').setAttribute('aria-checked', on); toast(on ? 'Auto-play on: after you save, the next clip plays by itself' : 'Auto-play off: press Play for each clip'); };
  holdToTalk($('#holdmic'));
  brush = null; seen = new Set(); $('#approveall').onclick = $('#approveall2').onclick = approveAll;
  $('#prevc').onclick = () => cur > 0 && load(cur - 1); $('#nextc').onclick = () => cur < EX.clips.length - 1 && load(cur + 1);
  load(cur);
}
function rail() {
  $('#rail').innerHTML = EX.clips.map((c, i) => { const v = c.state?.verdict; return `<button class="c ${i === cur ? 'on' : ''}" data-i="${i}">
    <span class="st ${v === 'unusable' ? 'nu' : v ? 'done' : touched(c) ? 'half' : ''}">${v === 'unusable' ? '✕' : v ? '✓' : ''}</span><span>Clip ${i + 1}<small>${fmt(c.offset)} · ${v ? {ok: 'Correct', fixed: 'Fixed', skip: 'Skipped', unusable: 'Not usable'}[v] : 'To review'}</small></span></button>`; }).join('');
  $$('#rail .c').forEach(b => b.onclick = () => load(+b.dataset.i));
  $('#rail .c.on')?.scrollIntoView({block: 'nearest', inline: 'nearest'});
}
let audioSrc = '';
const DRAFT = {ht: 'Kreol', fr: 'French', en: 'English', myt: 'myt', kreola: 'Kreola v1'};
/* Second review and real meetings: another draft replaces the words of this clip (your fixes on it are cleared, after asking) */
function useDraft(l) {
  const c = C(); if (l === c.draft || !c.drafts[l]) return;
  if (Object.keys(S().edits).length && !confirm(`Your fixes on this clip will be cleared. Use the ${DRAFT[l]} version?`)) return;
  c.draft = l; c.tokens = c.drafts[l].tokens; c.tags = c.drafts[l].tags; S().edits = {}; S().draft = l;
  save(); load(cur); toast(`${DRAFT[l]} version`);
}
function load(i) {
  closeCard(); stopAudio(); flushTime(); cur = i;
  if (i < EX.clips.length) seen.add(i);
  if (i >= EX.clips.length) return finished();
  const src = 'api/audio/' + encodeURIComponent(C().src || EX.id);
  if (src !== audioSrc) { audioSrc = src; audio.src = src; }
  const two = !!C().orig, drafts = C().drafts ? `
    <div class="drafts"><span>${two ? 'New transcript in' : 'Draft from'}</span><div class="seg">${Object.keys(DRAFT).filter(l => C().drafts[l]).map(l => `<button data-d="${l}" class="${l === C().draft ? 'on' : ''}">${DRAFT[l]}</button>`).join('')}</div>
      <span class="hint">Pick the closest one, then fix the words.</span></div>` : '';
  $('#clipcard').innerHTML = (two ? `
    <div class="extitle" title="${esc(C().title)}"><span class="et">${esc(C().title)}</span>
      <span class="meta"><span class="tag2">Second review</span><i></i><span>${nice(C().category)}</span><i></i><span>${esc(C().orig)}</span><button class="nubtn" id="nubtn"></button></span></div>
    ${C().note ? `<p class="yournote"><b>Your comment:</b> ${esc(C().note)}</p>` : ''}${drafts}` : `
    <div class="extitle" title="${esc(EX.title)}"><span class="et">${esc(EX.title)}</span>
      <span class="meta"><span>${nice(EX.category)}</span><i></i><span>${fmt(EX.duration)}</span><i></i><span><span class="dot ${EX.difficulty}"></span>${DIFF[EX.difficulty]}</span><i></i><span>${langs(EX)}</span><button class="nubtn" id="nubtn"></button></span></div>${drafts}`) + `
    <div class="player"><button class="play" id="play" aria-label="Play clip"><svg id="pi" width="20" height="20" viewBox="0 0 20 20"><path d="M6 3.5v13l11-6.5z" fill="currentColor"/></svg></button>
      <div class="track"><div class="scrub" id="scrub"><div id="ticks"></div><div class="hl" id="hl"></div></div><div class="times"><span id="tcur">0:00</span><span>${fmt(C().dur)}</span></div></div>
      <div class="speed" id="speed"><button data-r=".75">0.75×</button><button data-r="1" class="on">1×</button></div></div>
    <div class="text" id="text"></div>
    <div class="lgbar" id="lgbar"></div>
    <div class="sect"><h3>Comment on the whole clip</h3><div class="chips" id="clipchips"></div>
      <div class="field" style="margin-top:12px"><input id="clipnote" placeholder="Anything about this clip"><button class="mic" id="clipmic" title="Record a voice note"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg></button></div>
      <div id="clipvoice"></div></div>
    <div class="sect"><h3>Before and after</h3><div class="cmp"><div class="pane"><small>${two ? 'New draft' : C().drafts ? DRAFT[C().draft] + ' wrote' : 'myt wrote'}</small><p id="before"></p></div>
      <span class="arrow" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg></span>
      <div class="pane now"><small>Your version</small><p id="after"></p></div></div></div>`;
  $('#play').onclick = () => { if (audio.paused) playClip(); else stopAudio(); };
  $('#scrub').onpointerdown = e => { const r = e.currentTarget.getBoundingClientRect(); heardJ = null; audio.currentTime = C().offset + Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * C().dur; stopAt = C().offset + C().dur; };
  $$('#speed button').forEach(b => b.onclick = () => { audio.playbackRate = +b.dataset.r; $$('#speed button').forEach(x => x.classList.toggle('on', x === b)); });
  $('#clipchips').innerHTML = CLIP_WHY.map(w => `<button class="chip ${S().why.includes(w) ? 'on' : ''}">${w}</button>`).join('');
  $$('#clipchips .chip').forEach(b => b.onclick = () => { const w = S().why, k = w.indexOf(b.textContent); k < 0 ? w.push(b.textContent) : w.splice(k, 1); b.classList.toggle('on'); save(); });
  $('#clipnote').value = S().note || '';
  $('#clipnote').oninput = e => { S().note = e.target.value; clearTimeout(load.t); load.t = setTimeout(save, 700); };
  $('#nubtn').onclick = openNu;
  $$('.drafts button').forEach(b => b.onclick = () => useDraft(b.dataset.d));
  $('#clipmic').onclick = () => record($('#clipmic'), null, () => voiceList($('#clipvoice'), C().voice.filter(v => v.word == null)));
  voiceList($('#clipvoice'), C().voice.filter(v => v.word == null));
  $('#clipno').innerHTML = `<span class="cw">Clip ${cur + 1} of ${EX.clips.length}</span><span class="cs">${cur + 1}/${EX.clips.length}</span>`; $('#prevc').disabled = cur === 0; $('#nextc').disabled = cur === EX.clips.length - 1; $('#aprev').disabled = cur === 0; $('#anext').disabled = cur === EX.clips.length - 1;
  $('#ok').hidden = $('#skip').hidden = $('#actbar').hidden = false;
  history.replaceState(null, '', `#/r/${encodeURIComponent(EX.id)}/${cur}`);
  showApproveAll();
  audio.currentTime = C().offset;
  rail(); text();
}
function text() {
  const toks = C().tokens;
  let spells = 0;  // every word in the colour of its language; a wavy line = spelling to check
  $('#text').classList.toggle('painting', !!brush);
  $('#text').innerHTML = toks.map((t, i) => { const e = S().edits[i] || {}, lg = tagOf(i);
    const cls = e.gone ? 'gone' : mine(t, i) ? 'mine' : '', sp = !e.gone && spellFix(shown_(t, i), lg);
    spells += !!sp;
    return `<span class="w l-${lg} ${cls}${flagged(i) ? ' flagged' : ''}${sp ? ' spell' : ''}" data-j="${i}" title="${LGNAME[lg]}">${esc(shown_(t, i))}</span>`; }).join(' ');
  lgbar(spells);
  const nu = S().verdict === 'unusable', nr = NU_WHY.find(([r]) => S().why.includes(r));
  $('#clipcard').classList.toggle('isnu', nu);
  $('#nubtn').classList.toggle('on', nu); $('#nubtn').textContent = nu ? `Not usable${nr ? ' · ' + nr[0] : ''}` : 'Not usable?';
  $$('#text .w').forEach(el => {
    let lp = null, fired = false, x0 = 0, y0 = 0;
    el.onpointerdown = e => { fired = false; x0 = e.clientX; y0 = e.clientY; if (e.pointerType !== 'mouse' && !brush) lp = setTimeout(() => { fired = true; navigator.vibrate?.(8); openCard(+el.dataset.j); }, 450); };
    el.onpointermove = e => { if (lp && Math.hypot(e.clientX - x0, e.clientY - y0) > 10) { clearTimeout(lp); lp = null; } };
    el.onpointerup = el.onpointercancel = () => { clearTimeout(lp); lp = null; };
    el.onclick = () => { const j = +el.dataset.j, now = Date.now();  // one tap: hear it; second tap (or a long press): open its card
      if (fired) { fired = false; return; }
      if (brush) return;  // change-language mode: the press-and-drag below does the work
      if (lastTap.j === j && now - lastTap.t < 350) { lastTap = {}; openCard(j); } else { lastTap = {j, t: now}; hear(j); } };
  });
  $('#text').oncontextmenu = e => e.preventDefault();
  paintDrag();
  const ch =toks.some((t, i) => mine(t, i));  // short labels on a phone so the header fits one row
  $('#okl').textContent = phone() ? (ch ? 'Save' : 'Correct') : (ch ? 'Save & next clip' : 'Clip is correct');
  $('#aokl').textContent = ch ? 'Save' : 'Correct';
  $('#ticks').innerHTML = toks.map((t, i) => `<i class="${flagged(i) || mine(t, i) ? 'flag' : ''}" style="left:${t.s / C().dur * 100}%;height:${8 + ((t.t.length * 7) % 18)}px"></i>`).join('');
  $('#before').innerHTML = toks.map((t, i) => mine(t, i) || t.auto ? `<span class="was">${esc(t.t)}</span>` : esc(t.t)).join(' ');
  const notes = [];
  $('#after').innerHTML = toks.map((t, i) => { const e = S().edits[i] || {}; if (e.gone) return null;
    let h = mine(t, i) || t.auto ? `<span class="now2">${esc(shown_(t, i))}</span>` : esc(shown_(t, i));
    if (flagged(i)) { h = `<span class="fl">${h}</span>`; notes.push(`<b>${esc(shown_(t, i))}</b>: ${esc([...(e.why || []), ...(e.note ? [e.note] : []), ...wordVoice(i).map(v => `voice: “${v.transcript || '…'}”`)].join(' · '))}`); }
    return h; }).filter(x => x != null).join(' ') + notes.map(n => `<span class="note">${n}</span>`).join('');
}

/* change-language mode: tap one word, or press on a word and drag to another; every word in between takes the language.
   The run shows in the new colour while dragging and is saved on release. */
let drag = null;
function paintDrag() {
  const box = $('#text'), on = !!brush;
  const run = () => [Math.min(drag.a, drag.b), Math.max(drag.a, drag.b)];
  const show = () => { const [a, b] = run();
    $$('#text .w').forEach(el => { const j = +el.dataset.j, inr = j >= a && j <= b;
      el.classList.remove('l-K', 'l-F', 'l-E', 'l-N'); el.classList.add('l-' + (inr ? brush : tagOf(j))); el.classList.toggle('pv', inr); }); };
  box.onpointerdown = on ? e => { const el = e.target.closest('.w'); if (!el || e.button > 0) return;
    e.preventDefault(); drag = {a: +el.dataset.j, b: +el.dataset.j}; box.setPointerCapture(e.pointerId); show(); } : null;
  box.onpointermove = on ? e => { if (!drag) return;
    const el = document.elementFromPoint(e.clientX, e.clientY)?.closest('#text .w');
    if (el && +el.dataset.j !== drag.b) { drag.b = +el.dataset.j; show(); } } : null;
  box.onpointerup = on ? () => { if (!drag) return; const [a, b] = run(); drag = null; let n = 0;
    for (let j = a; j <= b; j++) if (tagOf(j) !== brush) { setLang(j, brush); n++; }
    if (n) { navigator.vibrate?.(6); save(); if (b > a) toast(`${b - a + 1} words: ${LGNAME[brush]}`); }
    text(); } : null;
  box.onpointercancel = on ? () => { drag = null; text(); } : null;
}

function lgbar(spells) {
  const n = {K: 0, F: 0, E: 0, N: 0}; C().tokens.forEach((t, i) => n[tagOf(i)]++);
  $('#lgbar').classList.toggle('paint', !!brush);
  $('#lgbar').innerHTML = `<span class="lgkeys">${'KFEN'.split('').map(l => `<button class="lgc l-${l} ${brush === l ? 'on' : ''}" data-l="${l}" ${brush ? '' : 'tabindex="-1"'}><i></i>${LGNAME[l] === 'Name or acronym' ? 'Name' : LGNAME[l]}${brush ? '' : ` <small>${n[l]}</small>`}</button>`).join('')}</span>
    <button class="lgfix" id="lgfix">${brush ? 'Done' : 'Change languages'}</button>
    ${brush ? `<span class="lghint">Tap a word, or press and drag across several, to make them ${LGNAME[brush] === 'Name or acronym' ? 'names' : LGNAME[brush]}</span>`
      : `<span class="lgextra"><span><u></u>Your change</span>${spells ? '<span><s></s>Spelling to check</span>' : ''}</span>`}`;
  $('#lgfix').onclick = () => { brush = brush ? null : 'F'; text(); };
  $$('#lgbar .lgc').forEach(b => b.onclick = () => { if (!brush) return; brush = b.dataset.l; text(); });
}

/* audio: a clip plays between its own start and end; a tapped word plays alone */
function playClip() { const c = C(); if (audio.currentTime < c.offset || audio.currentTime >= c.offset + c.dur - .05) audio.currentTime = c.offset; heardJ = null; stopAt = c.offset + c.dur; audio.play().catch(() => {}); }
function playFrom(j) { const c = C(), t = c.tokens[j]; audio.currentTime = c.offset + Math.max(0, t.s - .06); heardJ = null; stopAt = c.offset + c.dur; audio.play().catch(() => {}); }
function hear(j) { const t = C().tokens[j]; audio.currentTime = C().offset + Math.max(0, t.s - .06); stopAt = C().offset + t.e + .12; heardJ = j; audio.play().catch(() => {}); }
const PLAY = '<path d="M6 3.5v13l11-6.5z" fill="currentColor"/>', PAUSE = '<rect x="5" y="4" width="3.5" height="12" rx="1" fill="currentColor"/><rect x="11.5" y="4" width="3.5" height="12" rx="1" fill="currentColor"/>';
audio.onplay = () => ['#pi', '#api'].forEach(k => $(k) && ($(k).innerHTML = PAUSE)); audio.onpause = () => ['#pi', '#api'].forEach(k => $(k) && ($(k).innerHTML = PLAY));
// backup for the frame loop below, which browsers slow down in background tabs
audio.ontimeupdate = () => { if (stopAt !== null && audio.currentTime >= stopAt) { audio.pause(); stopAt = null; heardJ = null; } };
(function tick() {
  const c = EX && $('#text') ? C() : null;
  if (c) try {
    const t = audio.currentTime - c.offset, live = !audio.paused;
    if (stopAt !== null && audio.currentTime >= stopAt) { audio.pause(); stopAt = null; heardJ = null; }
    $('#hl').style.left = Math.max(0, Math.min(100, t / c.dur * 100)) + '%'; $('#tcur').textContent = fmt(Math.max(0, t));
    $$('#text .w').forEach((el, j) => { const w = c.tokens[j]; el.classList.toggle('now', !!w && live && (heardJ !== null ? j === heardJ : t >= w.s && t < w.e + .04)); });
  } catch (e) { console.error('karaoke', e); }
  requestAnimationFrame(tick);
})();

/* saving: every change is sent at once; time spent goes with it */
function flushTime() { const s = (Date.now() - clipT0) / 1000; clipT0 = Date.now(); return Math.min(s, 600); }
async function save(v) {
  const s = S(); if (v != null) s.verdict = v || null;  // v: a verdict; "" = back to To review; nothing = keep it
  try { await api('clip/' + C().clip_id, {method: 'PUT', body: {verdict: v ?? null, edits: s.edits, why: s.why, note: s.note || '', seconds: flushTime(), ...(s.draft ? {draft: s.draft} : {})}}); }
  catch (e) { if (e.message !== 'login') toast('Not saved: ' + e.message); }
}
async function verdict(v) {
  const s = S(); v = v || (C().tokens.some((t, i) => mine(t, i)) ? 'fixed' : 'ok');
  await save(v);
  const said = {ok: 'Marked correct', fixed: 'Fixes saved', skip: 'Skipped for now', unusable: 'Marked not usable'}[v] + ` · clip ${cur + 1}`;
  navigator.vibrate?.(12);
  OV = null; load(cur + 1);
  if (autoplay() && cur < EX.clips.length) { playClip(); toast(`${said} · now playing clip ${cur + 1}`); } else toast(said);
}
/* approve all: after every clip of the recording has been opened (swiped or arrowed through), one button marks the
   clips not yet judged: "Fixed" where you changed words, "Correct" elsewhere; skipped clips stay skipped. Tap twice. */
let seen = new Set(), armed = null;
const pendingClips = () => EX.clips.filter(c => !c.state?.verdict);
const editedClip = c => Object.values(c.state?.edits || {}).some(e => e.gone || e.show != null);
function showApproveAll() {
  const n = pendingClips().length, on = seen.size === EX.clips.length && n > 0 && EX.id !== 'second';
  ['#approveall', '#approveall2'].forEach(k => { $(k).hidden = !on; $(k).classList.remove('armed'); $(k).textContent = `✓ Approve all ${n} clip${n > 1 ? 's' : ''}`; });
  clearTimeout(armed); armed = null;
}
async function approveAll() {
  const todo = pendingClips();
  if (!armed) {  // first tap arms it for 3 seconds
    ['#approveall', '#approveall2'].forEach(k => { $(k).classList.add('armed'); $(k).textContent = `Tap again to approve ${todo.length}`; });
    armed = setTimeout(showApproveAll, 3000); return;
  }
  clearTimeout(armed); armed = null;
  try {
    for (const c of todo) {
      const st = c.state || (c.state = {edits: {}, why: [], note: ''}), v = editedClip(c) ? 'fixed' : 'ok';
      await api('clip/' + c.clip_id, {method: 'PUT', body: {verdict: v, edits: st.edits || {}, why: st.why || [], note: st.note || '', seconds: 0}});
      st.verdict = v;
    }
    navigator.vibrate?.(20); toast(`${todo.length} clip${todo.length > 1 ? 's' : ''} approved`);
    OV = null; load(EX.clips.length);
  } catch (e) { if (e.message !== 'login') toast('Not saved: ' + e.message); showApproveAll(); }
}
async function finished() {
  stopAudio(); $('#clipcard').innerHTML = '<div class="donebox"><p class="sub">Saving…</p></div>';
  OV = await api('overview'); pill(OV); rail();
  $('#ok').hidden = $('#skip').hidden = $('#actbar').hidden = $('#approveall2').hidden = true; $('#clipno').textContent = 'Done'; $('#nextc').disabled = true; $('#prevc').disabled = false;
  if (EX.id === 'second') return ($('#clipcard').innerHTML = `<div class="donebox"><span class="st done" style="width:44px;height:44px;margin:0 auto;font-size:1.1rem">✓</span>
    <h1>Second review: ${OV.second.done} of ${OV.second.clips} clips</h1><p class="sub">${OV.second.done === OV.second.clips ? 'Every new transcript is checked.' : 'Some clips are still to check: they show without a tick on the left.'}</p>
    <div style="display:flex;justify-content:center;margin-top:22px"><a class="btn primary" href="#/">Overview</a></div></div>`);
  const n = nextUp(OV, EX.category) || nextUp(OV);
  $('#clipcard').innerHTML = `<div class="donebox"><span class="st done" style="width:44px;height:44px;margin:0 auto;font-size:1.1rem">✓</span>
    <h1>Recording done</h1><p class="sub">${hm(OV.hours_done)} of ${Math.round(OV.hours_total)} h reviewed.</p>
    <div style="display:flex;gap:10px;justify-content:center;margin-top:22px;flex-wrap:wrap"><a class="btn ghost" href="#/c/${encodeURIComponent(EX.category)}">${nice(EX.category)}</a>${n ? `<a class="btn primary" href="#/r/${encodeURIComponent(n.id)}">Next recording${n.category !== EX.category ? ` · ${nice(n.category)}` : ''} →</a>` : ''}</div></div>`;
}

/* not usable: a popover under the button on a laptop, a bottom sheet on a phone */
function openNu() {
  closeCard();
  const nu = S().verdict === 'unusable';
  $('#nulist').innerHTML = NU_WHY.map(([r, d]) => `<button class="${nu && S().why.includes(r) ? 'on' : ''}" data-r="${esc(r)}"><b>${esc(r)}</b><small>${esc(d)}</small></button>`).join('');
  $$('#nulist button').forEach(b => b.onclick = () => {
    const w = S().why; NU_WHY.forEach(([r]) => { const k = w.indexOf(r); if (k >= 0) w.splice(k, 1); }); w.push(b.dataset.r);
    closeNu(); verdict('unusable');
  });
  $('#nuundo').hidden = !nu;
  const box = $('#nu');
  if (!phone()) { const r = $('#nubtn').getBoundingClientRect(), W = 360;
    box.style.left = Math.max(12, Math.min(innerWidth - W - 12, r.right - W)) + 'px'; box.style.top = r.bottom + 8 + scrollY + 'px'; box.style.transformOrigin = 'top right'; }
  box.classList.add('on'); $('#scrim').classList.add('on');
}
function closeNu() { $('#nu').classList.remove('on'); if (!$('#wc').classList.contains('on')) $('#scrim').classList.remove('on'); }
$('#nux').onclick = closeNu;
$('#nuundo').onclick = async () => { const w = S().why; NU_WHY.forEach(([r]) => { const k = w.indexOf(r); if (k >= 0) w.splice(k, 1); });
  closeNu(); await save(''); rail(); text(); toast('Back to To review'); };

/* ───── word card: 1 correct (with its language and spelling), 2 translate, 3 comment ───── */
let cj = null, draft = null;
function openCard(j) {
  const t = C().tokens[j], e = S().edits[j] || {};
  cj = j; draft = {why: [...(e.why || [])], gone: !!e.gone, lang: tagOf(j)};
  $$('#wclang button').forEach(b => b.classList.toggle('on', b.dataset.l === draft.lang));
  $$('#text .w').forEach(el => el.classList.toggle('sel', +el.dataset.j === j));
  $('#wcword').textContent = t.t; $('#wcwhen').textContent = `myt wrote this · at ${fmt(C().offset + t.s)}`;
  $('#wcin').value = shown_(t, j); $('#wcnote').value = e.note || ''; spellHint();
  cardTr.reset();
  trOpen(trOpen());
  $('#wcchips').innerHTML = WORD_WHY.map(w => `<button class="chip ${draft.why.includes(w) ? 'on' : ''}">${w}</button>`).join('');
  $$('#wcchips .chip').forEach(b => b.onclick = () => { const k = draft.why.indexOf(b.textContent); k < 0 ? draft.why.push(b.textContent) : draft.why.splice(k, 1); b.classList.toggle('on'); });
  $('#wcrm').textContent = draft.gone ? 'Put this word back' : 'Remove this word (not said)';
  voiceList($('#wcvoice'), wordVoice(j));
  const wc = $('#wc');
  if (!phone()) {
    const el = $(`#text .w[data-j="${j}"]`), W = 440, H = Math.min(wc.scrollHeight || 600, innerHeight * .82);
    let r = el.getBoundingClientRect();
    const hb = $('#rvbar').getBoundingClientRect().bottom;  // keep clear of the sticky header
    if (r.bottom + H + 20 > innerHeight && r.top - H - 20 < hb) { scrollBy(0, r.bottom + H + 24 - innerHeight); r = el.getBoundingClientRect(); }
    const left = Math.max(12, Math.min(innerWidth - W - 12, r.left + r.width / 2 - W / 2)), below = r.bottom + H + 20 <= innerHeight;
    wc.style.left = left + 'px'; wc.style.top = (below ? r.bottom + 10 : Math.max(hb + 8, r.top - H - 10)) + scrollY + 'px';
    wc.style.transformOrigin = `${r.left + r.width / 2 - left}px ${below ? '0' : '100%'}`;
  } else { const r = $(`#text .w[data-j="${j}"]`).getBoundingClientRect(); scrollBy({top: r.top - $('#rvbar').getBoundingClientRect().bottom - 12, behavior: 'smooth'}); }
  wc.scrollTop = 0; wc.classList.add('on'); $('#scrim').classList.add('on');
  setTimeout(() => { $('#wcin').focus(); $('#wcin').select(); }, 60);
  hear(j);
}
function spellHint() {
  const fix = spellFix($('#wcin').value, draft.lang), box = $('#wcspell');
  box.hidden = !fix || fix === $('#wcin').value.trim();
  if (!box.hidden) box.innerHTML = `<span>${LGNAME[draft.lang]} spelling: <b>${esc(fix)}</b></span><button class="btn small" type="button">Use it</button>`;
  if (!box.hidden) box.querySelector('button').onclick = () => { $('#wcin').value = fix; spellHint(); $('#wcin').focus(); };
}
$('#wcin').oninput = spellHint;
$$('#wclang button').forEach(b => b.onclick = () => { draft.lang = b.dataset.l; $$('#wclang button').forEach(x => x.classList.toggle('on', x === b)); spellHint(); });
function closeCard() { $('#wc').classList.remove('on'); $('#nu')?.classList.remove('on'); $('#scrim').classList.remove('on'); $$('#text .w.sel').forEach(el => el.classList.remove('sel')); cj = null; if (rec?.state === 'recording') rec.stop(); }
function saveCard() {
  const t = C().tokens[cj], v = $('#wcin').value.trim().replace(/\s+/g, ' '), e = {};
  if (draft.gone || !v) e.gone = true; else if (v !== (t.auto ?? t.t)) e.show = v;
  if (draft.why.length) e.why = draft.why;
  if (draft.lang !== ((C().tags || '')[cj] || 'K')) e.lang = draft.lang;
  if ($('#wcnote').value.trim()) e.note = $('#wcnote').value.trim();
  if (Object.keys(e).length) S().edits[cj] = e; else delete S().edits[cj];
  const said = e.gone ? 'Word removed' : e.show ? 'Fix saved' : (e.why || e.note) ? 'Comment saved' : e.lang ? `Language: ${LGNAME[e.lang]}` : 'No change';
  closeCard(); text(); save(); toast(said);
}
$('#wcin').onkeydown = $('#wcnote').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); saveCard(); } if (e.key === 'Escape') closeCard(); };
$('#wcsave').onclick = saveCard; $('#wccancel').onclick = $('#wcx').onclick = $('#scrim').onclick = closeCard;
$('#wchear').onclick = () => hear(cj);
$('#wcfrom').onclick = () => { const j = cj; closeCard(); playFrom(j); };
$('#wcrm').onclick = () => { draft.gone = !draft.gone; if (draft.gone) saveCard(); else $('#wcrm').textContent = 'Remove this word (not said)'; };
addEventListener('keydown', e => { if (e.key === 'Escape') { closeCard(); $('#help')?.classList.remove('on'); } });
/* moving around without reaching for buttons: laptop ← → change clip, Space plays; phone: swipe the clip left / right */
const reviewing = () => EX && $('#text') && !$('#wc').classList.contains('on');
addEventListener('keydown', e => {
  if (!reviewing() || /INPUT|TEXTAREA|SELECT/.test(e.target.tagName) || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === 'ArrowRight' && cur < EX.clips.length - 1) { e.preventDefault(); load(cur + 1); }
  else if (e.key === 'ArrowLeft' && cur > 0) { e.preventDefault(); load(cur - 1); }
  else if (e.code === 'Space') { e.preventDefault(); $('#play').click(); }
});
let sw = null;
addEventListener('touchstart', e => { sw = reviewing() && e.target.closest('#clipcard') && !e.target.closest('input,textarea,.scrub') ? {x: e.touches[0].clientX, y: e.touches[0].clientY} : null; }, {passive: true});
addEventListener('touchend', e => {
  if (!sw) return; const dx = e.changedTouches[0].clientX - sw.x, dy = e.changedTouches[0].clientY - sw.y; sw = null;
  if (Math.abs(dx) > 70 && Math.abs(dy) < 45) { if (dx < 0 && cur < EX.clips.length - 1) load(cur + 1); else if (dx > 0 && cur > 0) load(cur - 1); }
}, {passive: true});

/* translator: your word on the left (its language), the translation on the right (the language you want).
   Dictionary results appear while typing; "Translate" asks Claude. Every word gets a definition, or "Don't know". */
const LN = {mfe: 'Kreol', fr: 'French', en: 'English'};
const fold = s => (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
const defHtml = (lang, d) => !d ? '' : `<span class="lg">${LN[lang]}</span>${/^don.?t know/i.test(d) ? '<span class="dk">Don’t know</span>' : esc(d)}`;
function translator(box, use) {
  const sel = v => Object.entries(LN).map(([k, l]) => `<option value="${k}" ${k === v ? 'selected' : ''}>${l}</option>`).join('');
  box.innerHTML = `<div class="seg mode"><button data-m="tr" class="on">Translate</button><button data-m="find">Find</button></div>
    <div class="sides">
      <div class="side"><small class="cap">I write in</small><select class="from" aria-label="I write in">${sel('fr')}</select><textarea class="q" rows="2"></textarea><div class="def sdef"></div></div>
      <button class="swap" title="Swap languages" aria-label="Swap languages">⇄</button>
      <div class="side out"><small class="cap">Into</small><select class="to" aria-label="Into">${sel('mfe')}</select><div class="opts"></div></div></div>
    <div class="go"><button class="btn primary small ask">Translate</button><span class="status"></span></div>`;
  const [q, from, to, out, sdef, st, ask, swap, capTo] = ['.q', '.from', '.to', '.opts', '.sdef', '.status', '.ask', '.swap', '.out .cap'].map(c => box.querySelector(c));
  let local = {source_definition: '', options: []}, ai = null, timer, find = false;
  // Find = search inside the language you write in (misspelled, as it sounds, or a meaning); Translate = into another language
  function setMode(f) {
    find = f; box.classList.toggle('find', f);
    box.querySelectorAll('.mode button').forEach(b => b.classList.toggle('on', (b.dataset.m === 'find') === f));
    capTo.textContent = f ? 'Matches' : 'Into'; ask.textContent = f ? 'Find' : 'Translate';
    q.placeholder = f ? 'Type it as you hear it, or its meaning' : 'Type a word';
    if (f) to.value = from.value; else if (to.value === from.value) to.value = from.value === 'mfe' ? 'fr' : 'mfe';
    instant();
  }
  function render() {
    const seen = new Set(), list = [...(ai?.options || []), ...local.options].filter(x => !seen.has(fold(x.text)) && seen.add(fold(x.text)));
    out.innerHTML = list.map((x, i) => `<button class="opt" data-i="${i}"><b>${esc(x.text)}</b><p class="${/^don.?t know/i.test(x.definition) ? 'dk' : ''}">${defHtml(x.lang, x.definition)}</p><span class="src ${x.from === 'dictionary' ? 'dict' : 'ai'}">${x.from === 'dictionary' ? 'Dictionary' : 'Suggested by Claude'}</span></button>`).join('')
      || `<div class="empty-out">${q.value.trim() ? (ai ? 'Nothing found.' : `Press ${find ? 'Find' : 'Translate'}.`) : find ? 'Matching words appear here.' : 'The translation appears here.'}</div>`;
    out.querySelectorAll('.opt').forEach(b => b.onclick = () => { const x = list[+b.dataset.i]; use(x.text);
      if (ai?.id && x.from !== 'dictionary') api('ask/choose', {method: 'POST', body: {id: ai.id, text: x.text}}).catch(() => {}); });
    const d = ai?.source_definition || local.source_definition;
    sdef.innerHTML = q.value.trim() ? defHtml(from.value, d) : '';
  }
  function instant() {
    clearTimeout(timer); ai = null; st.textContent = ''; st.className = 'status';
    const v = q.value.trim(); if (!v) { local = {source_definition: '', options: []}; return render(); }
    timer = setTimeout(async () => { local = await api(`translate?q=${encodeURIComponent(v)}&src=${from.value}&lang=${to.value}`).catch(() => local); render(); }, 150);
  }
  async function translate() {
    const v = q.value.trim(); if (!v) return q.focus();
    st.className = 'status'; st.textContent = find ? 'Searching…' : 'Translating…'; ask.disabled = true;
    try {
      const ctx = EX && $('#text') ? C().tokens.map((t, i) => shown_(t, i)).join(' ') : '';
      ai = await api('ask', {method: 'POST', body: {q: v, src: from.value, lang: to.value, context: ctx, clip_id: EX ? C().clip_id : ''}});
      st.textContent = `Claude: $${ai.spent.toFixed(2)} of $${ai.budget.toFixed(0)} used`;
    } catch (e) { st.className = 'status err'; st.textContent = e.message; }
    ask.disabled = false; render();
  }
  const fix = changed => { if (find) to.value = from.value; else if (from.value === to.value) (changed === from ? to : from).value = Object.keys(LN).find(k => k !== from.value); instant(); };
  box.querySelectorAll('.mode button').forEach(b => b.onclick = () => setMode(b.dataset.m === 'find'));
  from.onchange = () => fix(from); to.onchange = () => fix(to);
  swap.onclick = () => { const first = out.querySelector('.opt b')?.textContent; [from.value, to.value] = [to.value, from.value]; if (first) q.value = first; instant(); };
  q.oninput = instant;
  q.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); translate(); } if (e.key === 'Escape') closeCard(); };
  ask.onclick = translate;
  setMode(false);
  return {reset() { q.value = ''; local = {source_definition: '', options: []}; ai = null; st.textContent = ''; render(); }};
}
function trOpen(v) {  // the Translate part of the word card is folded unless you open it (remembered)
  if (v === undefined) { try { return localStorage.getItem('kreola.tropen') === '1'; } catch (e) { return false; } }
  $('#wctr').hidden = !v; $('#wctrhead').classList.toggle('open', v); try { localStorage.setItem('kreola.tropen', v ? '1' : '0'); } catch (e) {}
}
$('#wctrhead').onclick = () => trOpen($('#wctr').hidden);
const cardTr = translator($('#wctr'), w => { $('#wcin').value = w; $('#wcin').focus(); toast(`“${w}” put in the correct word box`); });

/* voice notes: recorded in the browser, stored and transcribed on the server (myt, English/French) */
let rec = null;
/* hold to talk (phone bottom bar): press = record a note on the clip, release = save it */
let holdDown = false;
function holdToTalk(btn) {
  btn.oncontextmenu = e => e.preventDefault();
  btn.onpointerdown = e => { e.preventDefault(); holdDown = true; if (rec?.state !== 'recording' && !btn.classList.contains('busy')) record(btn, null, () => voiceList($('#clipvoice'), C().voice.filter(v => v.word == null)), true); };
  btn.onpointerup = btn.onpointercancel = btn.onpointerleave = () => { if (!holdDown) return; holdDown = false; if (rec?.state === 'recording') rec.stop(); };
}
/* the mic shows what is happening: recording (red, live timer) -> saving and transcribing (spinner) -> the finished note */
const SPIN = '<span class="spin" aria-hidden="true"></span>';
async function record(btn, word, after, hold = false) {
  if (rec?.state === 'recording') { rec.stop(); return; }
  if (btn.classList.contains('busy')) return;
  let st;
  try { st = await navigator.mediaDevices.getUserMedia({audio: true}); }
  catch (e) { toast('Microphone not available: allow it in the browser'); return; }
  const lbl = btn.querySelector('.lbl'), lblText = lbl?.textContent;
  const chunks = [], clip = C(), icon = btn.innerHTML, list = $(btn.id === 'wcmic' ? '#wcvoice' : '#clipvoice'), t0 = Date.now();
  list.insertAdjacentHTML('beforeend', '<div class="vpending rec"><span class="rdot"></span><span class="vmsg">Recording 0:00</span><span class="vhint">tap the mic to stop</span></div>');
  const pend = list.lastElementChild, msg = pend.querySelector('.vmsg');
  const timer = setInterval(() => { msg.textContent = `Recording ${fmt((Date.now() - t0) / 1000)}`; if (lbl) lbl.textContent = `Recording ${fmt((Date.now() - t0) / 1000)}`; }, 250);
  rec = new MediaRecorder(st);
  rec.ondataavailable = e => chunks.push(e.data);
  rec.onstop = async () => {
    clearInterval(timer); st.getTracks().forEach(t => t.stop());
    btn.classList.remove('rec'); btn.classList.add('busy'); if (lbl) lbl.textContent = 'Saving…'; else btn.innerHTML = SPIN;
    pend.className = 'vpending busy'; pend.innerHTML = `${SPIN}<span class="vmsg">Saving and transcribing…</span><span class="vhint">${fmt((Date.now() - t0) / 1000)}</span>`;
    const fd = new FormData(); fd.append('file', new Blob(chunks, {type: rec.mimeType || 'audio/webm'}), 'note.webm'); fd.append('clip_id', clip.clip_id);
    if (word != null) fd.append('word', word);
    try { const v = await api('voice', {method: 'POST', body: fd}); clip.voice.push(v); toast(v.transcript ? 'Voice note saved and transcribed' : 'Voice note saved'); after(); if (EX && C() === clip && !$('#wc').classList.contains('on')) text(); }
    catch (e) { pend.remove(); toast('Voice note not saved: ' + e.message); }
    btn.classList.remove('busy'); if (lbl) lbl.textContent = lblText; else btn.innerHTML = icon;
  };
  rec.start(); btn.classList.add('rec');
  if (hold && !holdDown) rec.stop();  // released before the microphone was ready
}
const vAudio = new Audio(); let vBtn = null;
const PLAYI = '<svg width="14" height="14" viewBox="0 0 20 20"><path d="M6 3.5v13l11-6.5z" fill="currentColor"/></svg>', PAUSEI = '<svg width="14" height="14" viewBox="0 0 20 20"><rect x="5" y="4" width="3.5" height="12" rx="1" fill="currentColor"/><rect x="11.5" y="4" width="3.5" height="12" rx="1" fill="currentColor"/></svg>';
vAudio.ontimeupdate = () => { const t = vBtn?.closest('.vcard')?.querySelector('.vtime'); if (t) t.textContent = fmt(vAudio.currentTime); };
vAudio.onended = vAudio.onpause = () => { if (vBtn) vBtn.innerHTML = PLAYI; };
function voiceList(el, arr) {
  el.innerHTML = arr.map(v => `<div class="vcard"><button class="vplay" data-id="${v.id}" aria-label="Play voice note">${PLAYI}</button>
    <div class="vbody"><div class="vtop"><span class="vlabel"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>Voice note</span><span class="vtime">0:00</span></div>
      ${v.transcript ? `<p class="vtext">${esc(v.transcript)}</p>` : '<p class="vtext none">No transcript (the note is kept)</p>'}</div></div>`).join('');
  el.querySelectorAll('.vplay').forEach(b => b.onclick = () => {
    if (vBtn === b && !vAudio.paused) return vAudio.pause();
    if (vBtn !== b) { if (vBtn) vBtn.innerHTML = PLAYI; vBtn = b; vAudio.src = `api/voice/${b.dataset.id}`; }
    audio.pause(); vAudio.play().then(() => b.innerHTML = PAUSEI).catch(() => {});
  });
}
$('#wcmic').onclick = () => record($('#wcmic'), cj, () => voiceList($('#wcvoice'), wordVoice(cj)));

/* ───── Try the models: record (or upload) a recording, then see what each model writes ─────
   The recording is uploaded once; the server then runs the chosen models in the background (an hour-long meeting
   takes minutes) and this page asks every 2 s how far each one is, so every card fills in as soon as its model is
   done. Leaving the page or locking the phone does not stop it: the try is still running when you come back. */
let TRY = null, tryRec = null, tryPoll = null;
const MICI = '<svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>';
const STOPI = '<svg width="28" height="28" viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="2.5" fill="currentColor"/></svg>';
function tryLeave() { clearTimeout(tryPoll); if (tryRec?.state === 'recording') { tryRec.cancelled = true; tryRec.stop(); } }
function trySel() { return JSON.parse(localStorage.getItem('trySel') || 'null') || TRY.models.filter(m => m.default).map(m => m.id); }
async function tryPage() {
  TRY = await api('try/models');
  const sel = trySel();
  $('#main').innerHTML = `<div class="screen trypage">
    <h1>Try the models</h1>
    <p class="sub" style="margin-top:6px">Speak in Kreol, French or English (mixing is fine), then compare what each model writes. Up to ${TRY.max_seconds / 60} minutes: a whole meeting works.</p>
    <div class="card trybox">
      <button class="trymic" id="trymic" aria-label="Start recording">${MICI}</button>
      <div class="trystate" id="trystate"><b>Tap to record</b><span>Tap again to stop</span></div>
      <label class="btn quiet small tryup">or upload a recording<input type="file" id="tryfile" hidden></label>
      <div class="trymodels" id="trymodels">${TRY.models.map(m => `<label class="tm ${m.ready ? '' : 'off'}" title="${esc(m.note)}">
        <input type="checkbox" value="${m.id}" ${sel.includes(m.id) && m.ready ? 'checked' : ''} ${m.ready ? '' : 'disabled'}>
        <span><b>${esc(m.label)}</b><small>${esc(m.ready ? m.note : m.id === 'myt' ? 'no myt key on this server' : 'not installed yet')}</small></span></label>`).join('')}</div>
      ${TRY.speakers ? `<label class="tspk">Who is speaking <select id="tryspk">${[[-1, 'Find the speakers'], [0, 'Off'], [2, '2 speakers'], [3, '3 speakers'], [4, '4 speakers'], [5, '5 speakers'], [6, '6 speakers']]
        .map(([v, t]) => `<option value="${v}" ${String(v) === (localStorage.getItem('trySpk') || '-1') ? 'selected' : ''}>${t}</option>`).join('')}</select>
        <small>our models only (myt gives no word times)</small></label>` : ''}
    </div>
    <div id="tryout"></div>
    <h2 style="margin-top:34px">Earlier tries</h2><div id="tryhist" class="tryhist"><p class="sub">Loading…</p></div>
  </div>`;
  $$('#trymodels input').forEach(i => i.onchange = () => localStorage.setItem('trySel', JSON.stringify($$('#trymodels input:checked').map(x => x.value))));
  if ($('#tryspk')) $('#tryspk').onchange = e => localStorage.setItem('trySpk', e.target.value);
  $('#trymic').onclick = tryRecord;
  $('#tryfile').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) trySend(f, f.name); };
  const running = (await api('try').catch(() => [])).find(x => Object.keys(x.jobs || {}).length);
  if (running && $('#tryout')) { $('#tryout').innerHTML = tryCard(running, Object.keys(running.jobs)); tryPlayer($('#tryout')); tryWatch(running.id); }
  tryHistory();
}
async function tryRecord() {
  if (tryRec?.state === 'recording') return tryRec.stop();
  if ($('#trymic').classList.contains('busy')) return;
  let st;
  try { st = await navigator.mediaDevices.getUserMedia({audio: true}); }
  catch (e) { return toast('Microphone not available: allow it in the browser'); }
  const chunks = [], t0 = Date.now(), btn = $('#trymic'), state = $('#trystate');
  tryRec = new MediaRecorder(st);
  const r = tryRec;
  r.ondataavailable = e => chunks.push(e.data);
  const tick = () => { const s = (Date.now() - t0) / 1000; state.innerHTML = `<b class="recon"><span class="rdot"></span>Recording ${fmt(s)}</b><span>Tap to stop</span>`; if (s >= TRY.max_seconds) r.stop(); };
  const timer = setInterval(tick, 250); tick();
  r.onstop = () => {
    clearInterval(timer); st.getTracks().forEach(t => t.stop()); btn.classList.remove('rec'); btn.innerHTML = MICI;
    if (r.cancelled) return;
    state.innerHTML = '<b>Tap to record</b><span>Tap again to stop</span>';
    trySend(new Blob(chunks, {type: r.mimeType || 'audio/webm'}), 'recording.webm');
  };
  r.start(); btn.classList.add('rec'); btn.innerHTML = STOPI; btn.setAttribute('aria-label', 'Stop recording');
}
function tryUpload(blob, name, onPct) {  // XHR, not fetch: fetch cannot report upload progress
  return new Promise((ok, fail) => {
    const x = new XMLHttpRequest(), fd = new FormData(); fd.append('file', blob, name);
    x.open('POST', 'api/try');
    x.upload.onprogress = e => e.lengthComputable && onPct(Math.round(100 * e.loaded / e.total));
    x.onload = () => { let d = {}; try { d = JSON.parse(x.responseText); } catch (e) {}
      if (x.status === 401) { login(); return fail(new Error('login')); }
      x.status < 300 ? ok(d) : fail(new Error(d.detail || `Error ${x.status}`)); };
    x.onerror = () => fail(new Error('The upload stopped: check the connection and try again'));
    x.send(fd);
  });
}
async function trySend(blob, name) {
  const models = $$('#trymodels input:checked').map(x => x.value);
  if (!models.length) return toast('Choose at least one model');
  const btn = $('#trymic'), out = $('#tryout');
  clearTimeout(tryPoll);
  btn.classList.add('busy');
  out.innerHTML = `<div class="vpending busy" style="margin-top:18px">${SPIN}<span class="vmsg" id="trymsg">Uploading the recording…</span></div>
    <div class="tbar up"><i id="trybar"></i></div>`;
  let item;
  try {
    item = await tryUpload(blob, name, p => {
      const m = $('#trymsg'), b = $('#trybar');
      if (m) m.textContent = p < 100 ? `Uploading the recording… ${p} %` : 'Reading the recording…';
      if (b) { b.style.width = p + '%'; b.parentNode.classList.toggle('busy', p >= 100); }  // 100 %: the server reads it
    });
    item = await api(`try/${item.id}/run`, {method: 'POST', body: {models, speakers: TRY.speakers ? +($('#tryspk')?.value ?? -1) : 0}});
  } catch (e) { out.innerHTML = ''; btn.classList.remove('busy'); return toast(e.message); }
  btn.classList.remove('busy');
  out.innerHTML = tryCard(item, models);
  tryPlayer(out);
  tryShow(item);
  tryWatch(item.id);
}
function tryBar(j) {  // how far the model is: a filling bar once the pieces are counted, a moving stripe before
  const pct = j?.total ? Math.round(100 * j.done / j.total) : 0;
  return `<div class="tbar ${j?.total ? '' : 'busy'}"><i style="width:${pct}%"></i></div>`;
}
function tryWaitText(m, j) {
  if (!j) return 'Starting…';
  if (j.state === 'queued') return 'Waiting for the other model to finish…';
  if (j.state === 'loading') return 'Getting the model ready (first time only, about a minute)…';
  if (j.state === 'speakers') return 'Finding who is speaking… (about a minute per 8 minutes of audio)';
  if (!j.total) return m === 'myt' ? 'Sending to myt…' : 'Transcribing…';
  return `${m === 'myt' ? 'myt is transcribing' : 'Transcribing'}… part ${Math.min(j.done + 1, j.total)} of ${j.total} (${Math.round(100 * j.done / j.total)} %)`;
}
function tryShow(item) {  // fill each waiting card with its progress, or its text once done; true while any model runs
  const root = $(`#tryout .tryres[data-id="${item.id}"]`); if (!root) return false;
  const done = Object.fromEntries(item.results.map(r => [r.model, r]));
  let busy = false;
  root.querySelectorAll('.tcard.wait').forEach(card => {
    const m = card.dataset.m, j = item.jobs?.[m];
    if (j) { busy = true; card.querySelector('.twait .twt').textContent = tryWaitText(m, j); card.querySelector('.tsec').textContent = fmt(j.elapsed); const bar = card.querySelector('.tbar'); bar.classList.toggle('busy', !j.total); bar.firstChild.style.width = (j.total ? Math.round(100 * j.done / j.total) : 0) + '%'; }
    else if (done[m]) card.outerHTML = tryResult(done[m]);
    else card.outerHTML = tryResult({model: m, label: tryLabel(m), text: '', error: 'Stopped before the end (the server restarted): send it again'});
  });
  return busy;
}
function tryWatch(id) {  // ask every 2 s until every model is done; stops when the page changes
  clearTimeout(tryPoll);
  tryPoll = setTimeout(async () => {
    if (!$(`#tryout .tryres[data-id="${id}"]`)) return;
    let item; try { item = await api(`try/${id}`); } catch (e) { return tryWatch(id); }  // a blip: ask again
    if (tryShow(item)) return tryWatch(id);
    api('try/models').then(x => TRY = x).catch(() => {}); tryHistory();
  }, 2000);
}
const tryLabel = m => (TRY?.models.find(x => x.id === m) || {label: m}).label;
function tryCard(item, waiting) {
  const done = Object.fromEntries(item.results.map(r => [r.model, r]));
  const order = TRY.models.map(m => m.id).filter(m => waiting.includes(m) || done[m]);
  const firstUse = m => TRY.models.find(x => x.id === m)?.first;
  return `<div class="card tryres" data-id="${item.id}">
    <div class="tryhead"><button class="vplay" aria-label="Play the recording">${PLAYI}</button>
      <div><b>Your recording</b><small>${fmt(item.duration)} · ${new Date(item.created_at * 1000).toLocaleString([], {dateStyle: 'medium', timeStyle: 'short'})}</small></div></div>
    <div class="tgrid">${order.map(m => done[m] && !waiting.includes(m) ? tryResult(done[m]) : `<div class="tcard wait" data-m="${m}">
      <div class="ttop"><b>${esc(tryLabel(m))}</b><span class="tsec">0 s</span></div>
      <p class="twait">${SPIN}<span class="twt">${item.jobs?.[m] ? tryWaitText(m, item.jobs[m]) : m === 'myt' ? 'Sending to myt…' : firstUse(m) ? 'Getting the model ready (first time only, about a minute)…' : 'Transcribing…'}</span></p>${tryBar(item.jobs?.[m])}</div>`).join('')}</div></div>`;
}
function tryResult(r) {
  const n = TRY?.speakers && r.turns?.length ? new Set(r.turns.map(t => t.speaker)).size : 0;  // speakers off: plain text, older tries too
  const body = r.error ? `<p class="terr">${esc(r.error)}</p>`
    : n ? `<div class="ttext tturns">${r.turns.map(t => `<p class="tturn" data-s="${t.start}" data-e="${t.end}"><button class="tts s${(t.speaker - 1) % 6}" data-t="${t.start}" title="Play from here">Speaker ${t.speaker} · ${fmt(t.start)}</button> ${tWords(t)}</p>`).join('')}</div>`
    : r.text ? `<p class="ttext">${esc(r.text)}</p>` : '<p class="ttext none">(no words heard)</p>';
  return `<div class="tcard ${r.error ? 'err' : ''}" data-m="${r.model}"><div class="ttop"><b>${esc(r.label)}</b>${r.seconds != null && !r.error ? `<span class="tsec">took ${r.seconds} s${r.speech_share != null ? ` · ${Math.round(100 * (1 - r.speech_share))} % silence skipped` : ''}${n ? ` · ${n} speaker${n > 1 ? 's' : ''}` : ''}</span>` : ''}</div>
    ${body}${r.speaker_error ? `<p class="sub" style="font-size:.8rem">${esc(r.speaker_error)}</p>` : ''}</div>`;
}
function tWords(t) {  // each word with its start time, so the word being heard can light up (older tries: plain text)
  const ws = t.text.split(' ');
  return t.w?.length === ws.length ? ws.map((w, i) => `<span class="tw" data-s="${t.w[i]}">${esc(w)}</span>`).join(' ') : esc(t.text);
}
const tAudio = new Audio(); let tBtn = null, tRaf = 0;
tAudio.onended = tAudio.onpause = () => { if (tBtn) tBtn.innerHTML = PLAYI; cancelAnimationFrame(tRaf); tFollow(); };
tAudio.onplay = () => { const f = () => { tFollow(); if (!tAudio.paused) tRaf = requestAnimationFrame(f); }; cancelAnimationFrame(tRaf); f(); };
tAudio.onseeked = () => tFollow();
function tLast(xs, t) {  // the last element that has started by time t
  let cur = null; for (const x of xs) { if (+x.dataset.s <= t) cur = x; else break; } return cur;
}
function tFollow() {  // follow the recording: the paragraph and the word being heard light up in each model's text
  const res = tBtn?.closest('.tryres'); const t = tAudio.currentTime + 0.05;
  document.querySelectorAll('.tturns').forEach(box => {
    const mine = box.closest('.tryres') === res && tAudio.currentTime > 0;
    const p = mine ? tLast(box.children, t) : null, w = p ? tLast(p.querySelectorAll('.tw'), t) : null;
    if (box._p !== p) {
      box._p?.classList.remove('on'); p?.classList.add('on'); box._p = p;
      if (p && !tAudio.paused) box.scrollTop = p.offsetTop - box.offsetTop - box.clientHeight / 3;  // only scrolls a box that scrolls
    }
    if (box._w !== w) { box._w?.classList.remove('on'); w?.classList.add('on'); box._w = w; }
  });
}
function tryPlayer(root) {
  root.onclick = e => {  // a speaker turn or a word: play the recording from there (one listener, so cards filled in later work too)
    const b = e.target.closest('.tts, .tw'); if (!b) return;
    const res = b.closest('.tryres'), play = res.querySelector('.vplay'), src = `api/try/${res.dataset.id}/audio`;
    if (tBtn !== play) { if (tBtn) tBtn.innerHTML = PLAYI; tBtn = play; tAudio.src = src; }
    const go = () => { tAudio.currentTime = +(b.dataset.t ?? b.dataset.s); tAudio.play().then(() => play.innerHTML = PAUSEI).catch(() => {}); };
    tAudio.readyState ? go() : tAudio.addEventListener('loadedmetadata', go, {once: true});
  };
  root.querySelectorAll('.tryres .vplay').forEach(b => b.onclick = () => {
    if (tBtn === b && !tAudio.paused) return tAudio.pause();
    if (tBtn !== b) { if (tBtn) tBtn.innerHTML = PLAYI; tBtn = b; tAudio.src = `api/try/${b.closest('.tryres').dataset.id}/audio`; }
    tAudio.play().then(() => b.innerHTML = PAUSEI).catch(() => {});
  });
}
async function tryHistory() {
  const el = $('#tryhist'); if (!el) return;
  const cur = $('#tryout .tryres')?.dataset.id;
  const xs = (await api('try')).filter(x => x.id !== cur && (x.results.length || Object.keys(x.jobs || {}).length));
  if (!$('#tryhist')) return;
  el.innerHTML = xs.length ? xs.map(x => tryCard(x, Object.keys(x.jobs || {}))).join('') : '<p class="sub">Nothing yet: your tries will be kept here.</p>';
  tryPlayer(el);
}

/* ───── start ───── */
async function start() {
  const me = await api('me');
  if (!me.ok) return login();
  $('#top').hidden = false; route();
  api('lexicon').then(x => { LEX = x; if (EX && $('#text')) text(); }).catch(() => {});
}
start();
