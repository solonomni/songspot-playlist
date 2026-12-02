/* ===================================================================
   Songspot · Playlist Mode — game logic
   =================================================================== */
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

// Songspot-style ladder: 5 levels, one song each. Every level uses the same
// clip progression; a miss/skip reveals more of the same song, a correct
// guess passes the level and the next level brings a new song.
const LEVELS = ['Easy', 'Medium', 'Hard', 'Expert', 'Impossible'];
const STAGES = [0.1, 0.5, 2, 8, 15];
const POINTS = [1000, 700, 450, 250, 100];

const state = {
  playlist: null,
  queue: [],         // shuffled songs not yet played this run
  pool: [],          // all tracks available for guessing (suggestions)
  track: null,       // song for the current attempt at this level
  level: 0,          // index into LEVELS
  stage: 0,
  attempts: [],
  score: 0,
  retries: 0,        // levels failed (ran out of clips) and retried
  results: [],
  phase: 'idle',     // idle | loading | guessing | reveal
  selected: null,
  highlighted: 0,
  matches: [],
};

/* ---------------- utils ---------------- */
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const coreTitle = (s) => norm(String(s || '').replace(/\(.*?\)|\[.*?\]/g, '').replace(/\s+-\s+.*$/, ''));
const firstArtist = (s) => norm(String(s || '').split(/,|&| feat\.? | x /i)[0]);
const displayTitle = (s) => {
  const t = String(s || '')
    .replace(/\s*[([][^)\]]*\b(feat|ft|with|from|remaster|version|edit|mix|live|bonus|deluxe)\b[^)\]]*[)\]]/gi, '')
    .replace(/\s+-\s+.*\b(remaster|version|edit|mix|live|mono|stereo|single)\b.*$/i, '')
    .trim();
  return t || String(s || '');
};
const fmtSec = (s) => (s < 1 ? s.toFixed(1) : String(+s.toFixed(1))) + 's';
const fmtNum = (n) => n.toLocaleString('en-US');
const shuffle = (arr) => { const a = [...arr]; for (let i = a.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; [a[i], a[j]] = [a[j], a[i]]; } return a; };
const diff = () => ({ stages: STAGES, points: POINTS });
const current = () => state.track;

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

function show(screen) {
  $$('.screen').forEach((s) => s.toggleAttribute('data-active', s.id === `screen-${screen}`));
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

/* ===================================================================
   Audio engine — Web Audio for sample-accurate 0.1s clips
   =================================================================== */
const audio = {
  ctx: null,
  master: null,
  source: null,
  raf: 0,
  cache: new Map(),
  pending: new Map(),
  volume: Number(localStorage.getItem('ssp:vol') ?? 0.8),

  ensure() {
    if (!this.ctx) {
      this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.volume;
      this.master.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') this.ctx.resume();
  },

  setVolume(v) {
    this.volume = v;
    localStorage.setItem('ssp:vol', v);
    if (this.master) this.master.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02);
  },

  /** Fetch + decode a preview. Returns { buf, offset } where offset skips leading silence. */
  load(track) {
    if (this.cache.has(track.id)) return Promise.resolve(this.cache.get(track.id));
    if (this.pending.has(track.id)) return this.pending.get(track.id);
    const p = (async () => {
      this.ensure();
      const r = await fetch(track.preview);
      if (!r.ok) throw new Error(`Audio ${r.status}`);
      const buf = await this.ctx.decodeAudioData(await r.arrayBuffer());
      const entry = { buf, offset: findAudibleStart(buf) };
      this.cache.set(track.id, entry);
      if (this.cache.size > 40) this.cache.delete(this.cache.keys().next().value);
      return entry;
    })().finally(() => this.pending.delete(track.id));
    this.pending.set(track.id, p);
    return p;
  },

  play(entry, seconds, { onProgress, onEnd } = {}) {
    this.stop();
    this.ensure();
    const { ctx } = this;
    const dur = Math.max(0.02, Math.min(seconds, entry.buf.duration - entry.offset));
    const src = ctx.createBufferSource();
    const env = ctx.createGain();
    src.buffer = entry.buf;
    src.connect(env).connect(this.master);

    // Micro-fades kill clicks without eating into a 0.1s clip.
    const t0 = ctx.currentTime + 0.03;
    const fi = Math.min(0.004, dur / 5), fo = Math.min(0.012, dur / 5);
    env.gain.setValueAtTime(0, t0);
    env.gain.linearRampToValueAtTime(1, t0 + fi);
    env.gain.setValueAtTime(1, t0 + dur - fo);
    env.gain.linearRampToValueAtTime(0, t0 + dur);
    src.start(t0, entry.offset, dur);
    this.source = src;

    const tick = () => {
      const t = Math.min(Math.max(ctx.currentTime - t0, 0), dur);
      onProgress?.(t, dur);
      if (t < dur && this.source === src) this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
    src.onended = () => {
      if (this.source !== src) return;
      this.source = null;
      cancelAnimationFrame(this.raf);
      onProgress?.(dur, dur);
      onEnd?.();
    };
  },

  stop() {
    cancelAnimationFrame(this.raf);
    const s = this.source;
    this.source = null;
    if (s) { s.onended = null; try { s.stop(); } catch {} }
  },
};

function findAudibleStart(buf) {
  const data = buf.getChannelData(0);
  const limit = Math.min(data.length, buf.sampleRate * 5);
  for (let i = 0; i < limit; i++) {
    if (Math.abs(data[i]) > 0.02) return Math.max(0, i / buf.sampleRate - 0.005);
  }
  return 0;
}

/* ===================================================================
   Home / setup
   =================================================================== */
const playlistEndpoint = () => {
  const base = (window.SONGSPOT_API || '').trim().replace(/\/+$/, '');
  return base ? `${base}/?url=` : 'api/playlist?url=';
};

/** Fallback preview from Apple's catalogue when Spotify has none for a track. */
async function itunesPreview(t) {
  const term = encodeURIComponent(`${coreTitle(t.title)} ${t.artist.split(',')[0]}`);
  const r = await fetch(`https://itunes.apple.com/search?term=${term}&entity=song&limit=8`);
  if (!r.ok) return;
  const { results = [] } = await r.json();
  const want = coreTitle(t.title);
  const hit =
    results.find((x) => x.previewUrl && coreTitle(x.trackName) === want) ||
    results.find((x) => x.previewUrl && coreTitle(x.trackName).startsWith(want));
  if (hit) {
    t.preview = hit.previewUrl;
    t.art = t.art || hit.artworkUrl100?.replace('100x100bb', '600x600bb') || null;
    t.source = 'itunes';
  }
}

async function fillMissingPreviews(tracks) {
  const queue = tracks.filter((t) => !t.preview).slice(0, 60); // stay well under Apple's rate limit
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (queue.length) await itunesPreview(queue.shift()).catch(() => {});
  }));
}

async function loadPlaylist(url) {
  const btn = $('#load-btn');
  const err = $('#form-error');
  err.textContent = '';
  if (!url.trim()) { err.textContent = 'Paste a Spotify playlist link first.'; return; }
  btn.classList.add('is-loading');
  try {
    let r;
    try {
      r = await fetch(playlistEndpoint() + encodeURIComponent(url.trim()));
    } catch {
      throw new Error('Could not reach the playlist service. Check SONGSPOT_API in config.js.');
    }
    const data = await r.json().catch(() => ({ error: 'Playlist service returned an unexpected response.' }));
    if (!r.ok) throw new Error(data.error || 'Could not load playlist.');
    await fillMissingPreviews(data.tracks);
    if (!data.tracks.some((t) => t.preview)) throw new Error('None of these tracks have previews available.');
    state.playlist = data;
    renderSetup();
    const u = new URL(location.href);
    u.searchParams.set('list', data.url);
    history.replaceState(null, '', u);
  } catch (e) {
    err.textContent = e.message;
    $('#setup').hidden = true;
  } finally {
    btn.classList.remove('is-loading');
  }
}

function renderSetup() {
  const p = state.playlist;
  const playable = p.tracks.filter((t) => t.preview).length;
  $('#pl-cover').src = p.cover || '';
  $('#pl-type').textContent = p.type === 'album' ? 'Album' : 'Playlist';
  $('#pl-name').textContent = p.name;
  const missing = p.tracks.length - playable;
  $('#pl-info').textContent = `${p.owner ? p.owner + ' · ' : ''}${playable} playable song${playable === 1 ? '' : 's'}${missing ? ` · ${missing} without preview` : ''}`;
  $('#setup').hidden = false;
  updateHints();
  $('#start-btn').focus({ preventScroll: true });
  $('#setup').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

const bestKey = () => `ssp:best:${state.playlist?.id}:levels`;
function updateHints() {
  const best = state.playlist ? Number(localStorage.getItem(bestKey()) || 0) : 0;
  $('#best-hint').textContent = best ? `Your best here: ${fmtNum(best)}` : '';
}

/** The Easy → Impossible ladder. `passed` = levels cleared, `at` = current level (-1 for none). */
function renderLevelPath(el, passed, at) {
  el.innerHTML = LEVELS.map((name, i) => {
    const cls = i < passed ? 'passed' : i === at ? 'current' : '';
    return `<li class="lvl ${cls}"><span class="lvl-num">${i < passed ? '✓' : i + 1}</span><span class="lvl-name">${name}</span></li>`;
  }).join('');
}

/* ===================================================================
   Game flow
   =================================================================== */
function startGame() {
  audio.ensure();
  const p = state.playlist;
  state.queue = shuffle(dedupe(p.tracks.filter((t) => t.preview)));
  state.pool = dedupe(p.tracks);
  Object.assign(state, { level: 0, score: 0, retries: 0, results: [], track: null });
  $('#hud-score').textContent = '0';
  show('game');
  nextSong();
}

/** Pull a new song for the current level (first try or a retry). */
function nextSong() {
  if (!state.queue.length) {
    toast('Out of songs in this playlist');
    return endGame();
  }
  state.track = state.queue.shift();
  startRound();
}

function dedupe(tracks) {
  const seen = new Set();
  return tracks.filter((t) => {
    const k = coreTitle(t.title) + '|' + firstArtist(t.artist);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

async function startRound() {
  const track = current();
  Object.assign(state, { stage: 0, attempts: [], selected: null, phase: 'loading' });
  $('#reveal').hidden = true;
  $('#hud-round').textContent = LEVELS[state.level];
  $('#hud-retries').textContent = state.retries;
  renderLevelPath($('#level-path'), state.level, state.level);
  $('#guess-input').value = '';
  $('#guess-input').disabled = false;
  closeSuggestions();
  renderStage();
  setRing(0);
  resolveArt(track); // warm cover art for the reveal

  const btn = $('#play-btn');
  btn.classList.add('is-loading');
  try {
    await audio.load(track);
  } catch {
    btn.classList.remove('is-loading');
    toast(`Couldn’t load “${displayTitle(track.title)}” — trying another song`);
    return nextSong();
  }
  if (current() !== track) return; // user moved on
  btn.classList.remove('is-loading');
  state.phase = 'guessing';
  const next = state.queue[0];
  if (next) audio.load(next).catch(() => {});
  playClip();
  if (matchMedia('(hover: hover)').matches) $('#guess-input').focus({ preventScroll: true });
}

function renderStage() {
  const d = diff();
  const s = state.stage;

  // Timeline segments
  const tl = $('#timeline');
  // Key on the actual stage values: Easy and Normal both have 5 stages,
  // so a count-only check would leave stale labels when switching.
  const stagesKey = d.stages.join(',');
  if (tl.dataset.stages !== stagesKey) {
    tl.dataset.stages = stagesKey;
    tl.innerHTML = d.stages.map((sec) => `<div class="seg"><div class="seg-bar"><div class="seg-fill"></div></div><span class="seg-label">${fmtSec(sec)}</span></div>`).join('');
  }
  [...tl.children].forEach((el, i) => {
    el.classList.toggle('unlocked', i <= s);
    el.classList.toggle('current', i === s);
    el.querySelector('.seg-fill').style.transform = 'scaleX(0)';
  });

  // Play label + skip amount
  const dur = d.stages[Math.min(s, d.stages.length - 1)];
  $('#play-dur').textContent = fmtSec(dur);
  const nextDur = d.stages[s + 1];
  $('#skip-amt').textContent = nextDur ? `+${fmtSec(+(nextDur - dur).toFixed(1))}` : '· give up';

  // Attempt slots
  $('#attempts').innerHTML = d.stages.map((sec, i) => {
    const a = state.attempts[i];
    if (!a) return `<li class="attempt"></li>`;
    if (a.type === 'skip') return `<li class="attempt filled skipped"><span class="attempt-icon">»</span><span class="attempt-text">Skipped</span><span class="attempt-time">${fmtSec(sec)}</span></li>`;
    const cls = a.type === 'right' ? 'right' : 'wrong';
    const icon = a.type === 'right' ? '✓' : '✕';
    return `<li class="attempt filled ${cls}"><span class="attempt-icon">${icon}</span><span class="attempt-text">${esc(displayTitle(a.track.title))}<small>${esc(a.track.artist)}</small></span><span class="attempt-time">${fmtSec(sec)}</span></li>`;
  }).join('');

  updateSubmit();
}

function playClip() {
  if (state.phase !== 'guessing') return;
  const entry = audio.cache.get(current().id);
  if (!entry) return;
  const d = diff();
  const dur = d.stages[state.stage];
  const segs = [...$('#timeline').children];
  const fills = segs.map((s) => s.querySelector('.seg-fill'));
  const btn = $('#play-btn');
  btn.classList.add('is-playing');
  audio.play(entry, dur, {
    onProgress: (t) => {
      setRing(t / dur);
      d.stages.forEach((end, i) => {
        if (i > state.stage) return;
        const start = i === 0 ? 0 : d.stages[i - 1];
        const f = Math.min(Math.max((t - start) / (end - start), 0), 1);
        fills[i].style.transform = `scaleX(${f})`;
      });
    },
    onEnd: () => {
      btn.classList.remove('is-playing');
      setTimeout(() => { if (!audio.source) setRing(0); }, 350);
    },
  });
}

function setRing(f) {
  $('#ring-fill').style.strokeDashoffset = String(351.86 * (1 - f));
}

function isCorrect(guess, answer) {
  if (guess.id === answer.id) return true;
  return coreTitle(guess.title) === coreTitle(answer.title) && firstArtist(guess.artist) === firstArtist(answer.artist);
}

function submitGuess(track) {
  if (state.phase !== 'guessing' || !track) return;
  if (isCorrect(track, current())) {
    state.attempts.push({ type: 'right', track });
    renderStage();
    return finishRound(true);
  }
  state.attempts.push({ type: 'wrong', track });
  const stage = $('#stage');
  stage.classList.remove('shake'); void stage.offsetWidth; stage.classList.add('shake');
  advance();
}

function skip() {
  if (state.phase !== 'guessing') return;
  state.attempts.push({ type: 'skip' });
  advance();
}

function advance() {
  state.selected = null;
  $('#guess-input').value = '';
  closeSuggestions();
  state.stage++;
  if (state.stage >= diff().stages.length) {
    renderStage();
    return finishRound(false);
  }
  renderStage();
  playClip();
}

async function finishRound(correct) {
  state.phase = 'reveal';
  audio.stop();
  $('#play-btn').classList.remove('is-playing');
  closeSuggestions();
  $('#guess-input').disabled = true;

  const track = current();
  const d = diff();
  const lvl = state.level;
  const points = correct ? d.points[state.stage] : 0;
  state.score += points;
  state.results.push({ track, correct, level: lvl, stage: state.stage, seconds: correct ? d.stages[state.stage] : null, points });

  const scoreEl = $('#hud-score');
  animateNumber(scoreEl, state.score - points, state.score);
  if (points) { scoreEl.classList.remove('bump'); void scoreEl.offsetWidth; scoreEl.classList.add('bump'); }
  renderLevelPath($('#level-path'), correct ? lvl + 1 : lvl, correct ? -1 : lvl);

  // Level passed / failed card
  const last = lvl + 1 >= LEVELS.length;
  const banner = $('#reveal-banner');
  banner.className = 'reveal-banner ' + (correct ? 'good' : 'bad');
  banner.innerHTML = correct
    ? `<span>Level ${lvl + 1} · ${LEVELS[lvl]}</span><strong>${last ? 'All levels cleared!' : 'Level passed!'}</strong>`
    : `<span>Level ${lvl + 1} · ${LEVELS[lvl]}</span><strong>Level failed</strong>`;
  const verdict = $('#reveal-verdict');
  verdict.className = 'reveal-verdict ' + (correct ? 'good' : 'bad');
  verdict.textContent = correct ? `Got it in ${fmtSec(d.stages[state.stage])}` : 'Out of clips — it was';
  $('#reveal-title').textContent = displayTitle(track.title);
  $('#reveal-artist').textContent = track.artist;
  const pts = $('#reveal-points');
  pts.textContent = correct ? `+${fmtNum(points)}` : '+0';
  pts.classList.toggle('zero', !correct);
  $('#reveal-open').href = `https://open.spotify.com/track/${track.id}`;
  $('#next-btn').innerHTML = !correct
    ? 'Retry level <kbd>↵</kbd>'
    : last ? 'See results <kbd>↵</kbd>' : `Next level: ${LEVELS[lvl + 1]} <kbd>↵</kbd>`;
  const art = $('#reveal-art');
  art.removeAttribute('src');
  const reveal = $('#reveal');
  reveal.hidden = false;
  $('#next-btn').focus({ preventScroll: true });
  resolveArt(track).then((url) => { if (url && current() === track) art.src = url; });

  // Let the full preview ring out.
  const entry = audio.cache.get(track.id);
  if (entry) {
    reveal.classList.add('is-playing');
    audio.play(entry, 30, { onEnd: () => reveal.classList.remove('is-playing') });
  }
}

const artPromises = new Map();
function resolveArt(track) {
  if (track.art) return Promise.resolve(track.art);
  if (!artPromises.has(track.id)) {
    artPromises.set(track.id, fetch(`https://open.spotify.com/oembed?url=https://open.spotify.com/track/${track.id}`).then((r) => r.json()).then((j) => {
      track.art = j.thumbnail_url || state.playlist.cover;
      const img = new Image(); img.src = track.art; // preload
      return track.art;
    }).catch(() => state.playlist.cover));
  }
  return artPromises.get(track.id);
}

/** Continue from the level card: next level on a pass, same level (new song) on a fail. */
function nextRound() {
  if (state.phase !== 'reveal') return;
  audio.stop();
  $('#reveal').classList.remove('is-playing');
  if (state.results.at(-1).correct) {
    state.level++;
    if (state.level >= LEVELS.length) return endGame();
  } else {
    state.retries++;
  }
  nextSong();
}

function animateNumber(el, from, to) {
  const t0 = performance.now(), dur = 600;
  const step = (now) => {
    const k = Math.min((now - t0) / dur, 1);
    const e = 1 - Math.pow(1 - k, 3);
    el.textContent = fmtNum(Math.round(from + (to - from) * e));
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/* ===================================================================
   Summary
   =================================================================== */
function endGame() {
  state.phase = 'idle';
  audio.stop();
  const d = diff();
  const max = LEVELS.length * d.points[0];
  const correct = state.results.filter((r) => r.correct);
  const cleared = correct.length;
  const n = state.retries;

  $('#sum-playlist').textContent = `${state.playlist.name} · ${cleared}/${LEVELS.length} levels`;
  animateNumber($('#sum-score'), 0, state.score);
  $('#sum-max').textContent = `/ ${fmtNum(max)}`;
  $('#sum-correct').textContent = `${cleared}/${LEVELS.length}`;
  $('#sum-streak').textContent = n;
  $('#sum-avg').textContent = correct.length ? fmtSec(correct.reduce((a, r) => a + r.seconds, 0) / correct.length) : '—';

  const prevBest = Number(localStorage.getItem(bestKey()) || 0);
  let badge =
    cleared === LEVELS.length && n === 0 ? 'Flawless — every level on the first song.' :
    cleared === LEVELS.length ? `All ${LEVELS.length} levels cleared with ${n} retr${n === 1 ? 'y' : 'ies'}.` :
    `Reached ${LEVELS[Math.min(state.level, LEVELS.length - 1)]} before the playlist ran out of songs.`;
  if (state.score > prevBest && state.score > 0) {
    localStorage.setItem(bestKey(), state.score);
    badge = prevBest ? `New best — up from ${fmtNum(prevBest)}!` : `${badge} New personal best.`;
  }
  $('#sum-badge').textContent = badge;

  $('#sum-list').innerHTML = state.results.map((r, i) => `
    <li style="animation-delay:${Math.min(i, 20) * 40}ms">
      <img src="${esc(r.track.art || state.playlist.cover || '')}" alt="" loading="lazy" />
      <div class="t"><b>${esc(displayTitle(r.track.title))}</b><span>${LEVELS[r.level]} · ${esc(r.track.artist)}</span></div>
      <div class="p ${r.correct ? 'good' : 'bad'}">${r.correct ? '+' + fmtNum(r.points) : 'failed'}<small>${r.correct ? fmtSec(r.seconds) : '—'}</small></div>
    </li>`).join('');
  show('summary');
}

/* ===================================================================
   Search / suggestions
   =================================================================== */
function search(q) {
  const nq = norm(q);
  if (!nq) return [];
  const tokens = nq.split(' ');
  const scored = [];
  for (const t of state.pool) {
    const title = norm(t.title), artist = norm(t.artist);
    const hay = title + ' ' + artist;
    if (!tokens.every((tok) => hay.includes(tok))) continue;
    const rank = title.startsWith(nq) ? 0 : title.includes(nq) ? 1 : artist.startsWith(nq) ? 2 : 3;
    scored.push({ t, rank });
  }
  return scored.sort((a, b) => a.rank - b.rank || a.t.title.localeCompare(b.t.title)).slice(0, 8).map((x) => x.t);
}

function highlight(text, q) {
  const i = text.toLowerCase().indexOf(q.toLowerCase().trim());
  if (!q.trim() || i < 0) return esc(text);
  const n = q.trim().length;
  return esc(text.slice(0, i)) + '<mark>' + esc(text.slice(i, i + n)) + '</mark>' + esc(text.slice(i + n));
}

function renderSuggestions() {
  const input = $('#guess-input');
  const list = $('#suggestions');
  const q = input.value;
  state.matches = search(q);
  state.highlighted = 0;
  if (!q.trim()) return closeSuggestions();
  list.innerHTML = state.matches.length
    ? state.matches.map((t, i) => `<li role="option" id="opt-${i}" data-i="${i}" aria-selected="${i === 0}"><span class="s-title">${highlight(displayTitle(t.title), q)}</span><span class="s-artist">${highlight(t.artist, q)}</span></li>`).join('')
    : `<li class="s-empty">No songs in this playlist match “${esc(q)}”</li>`;
  list.classList.add('open');
  input.setAttribute('aria-expanded', 'true');
}

function moveHighlight(delta) {
  if (!state.matches.length) return;
  state.highlighted = (state.highlighted + delta + state.matches.length) % state.matches.length;
  $$('#suggestions li[role=option]').forEach((li, i) => li.setAttribute('aria-selected', String(i === state.highlighted)));
  $(`#opt-${state.highlighted}`)?.scrollIntoView({ block: 'nearest' });
}

function choose(track) {
  state.selected = track;
  const input = $('#guess-input');
  input.value = `${displayTitle(track.title)} — ${track.artist}`;
  closeSuggestions();
  updateSubmit();
}

function closeSuggestions() {
  $('#suggestions').classList.remove('open');
  $('#guess-input').setAttribute('aria-expanded', 'false');
}

function updateSubmit() {
  $('#submit-btn').disabled = !(state.selected && state.phase !== 'reveal');
}

/* ===================================================================
   Wiring
   =================================================================== */
function init() {
  // Volume
  const vol = $('#volume');
  vol.value = audio.volume;
  vol.style.setProperty('--p', `${audio.volume * 100}%`);
  vol.addEventListener('input', () => {
    audio.setVolume(Number(vol.value));
    vol.style.setProperty('--p', `${vol.value * 100}%`);
  });

  // Home
  $('#link-form').addEventListener('submit', (e) => { e.preventDefault(); loadPlaylist($('#playlist-url').value); });
  $$('[data-example]').forEach((b) => b.addEventListener('click', () => {
    $('#playlist-url').value = b.dataset.example;
    loadPlaylist(b.dataset.example);
  }));
  $('#playlist-url').addEventListener('paste', () => setTimeout(() => {
    const v = $('#playlist-url').value;
    if (/spotify/.test(v)) loadPlaylist(v);
  }));
  renderLevelPath($('#setup-levels'), 0, -1);
  $('#start-btn').addEventListener('click', startGame);

  // Game
  $('#play-btn').addEventListener('click', () => {
    if (state.phase === 'guessing') playClip();
  });
  $('#skip-btn').addEventListener('click', skip);
  $('#submit-btn').addEventListener('click', () => submitGuess(state.selected));
  $('#next-btn').addEventListener('click', nextRound);

  const input = $('#guess-input');
  input.addEventListener('input', () => {
    if (input.value.startsWith(' ') && input.value.trim() === '') { input.value = ''; playClip(); return; }
    state.selected = null;
    updateSubmit();
    renderSuggestions();
  });
  input.addEventListener('keydown', (e) => {
    const open = $('#suggestions').classList.contains('open');
    if (e.key === 'ArrowDown') { e.preventDefault(); open ? moveHighlight(1) : renderSuggestions(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); moveHighlight(-1); }
    else if (e.key === 'Escape') closeSuggestions();
    else if (e.key === 'Enter') {
      e.preventDefault();
      if (open && state.matches[state.highlighted]) choose(state.matches[state.highlighted]);
      else if (state.selected) submitGuess(state.selected);
    }
  });
  input.addEventListener('blur', () => setTimeout(closeSuggestions, 120));
  $('#suggestions').addEventListener('mousedown', (e) => {
    const li = e.target.closest('li[data-i]');
    if (!li) return;
    e.preventDefault();
    choose(state.matches[Number(li.dataset.i)]);
    input.focus();
  });

  // Global shortcuts
  document.addEventListener('keydown', (e) => {
    const inField = e.target.matches('input[type=text]');
    if (e.code === 'Space' && !inField && !e.target.matches('button, a') && state.phase === 'guessing') {
      e.preventDefault(); playClip();
    }
    if (e.key === 'Enter' && state.phase === 'reveal' && !inField && !e.target.matches('button, a')) {
      e.preventDefault(); nextRound();
    }
  });

  // Summary
  $('#again-btn').addEventListener('click', startGame);
  $('#new-playlist-btn').addEventListener('click', () => {
    show('home');
    $('#playlist-url').select();
  });
  $('#brand-link').addEventListener('click', (e) => {
    if (state.phase === 'idle' || !state.playlist) return;
    e.preventDefault();
    audio.stop();
    state.phase = 'idle';
    show('home');
  });

  updateHints();

  // Deep link: ?list=<spotify url>
  const pre = new URL(location.href).searchParams.get('list');
  if (pre) { $('#playlist-url').value = pre; loadPlaylist(pre); }
}

init();
