// Karty AI: feed krótkich kart na telefon.
// Zasady (z wywiadu 2026-12-06): jedna myśl na kartę, bez pisania, bez serii/punktów,
// przewijasz ile chcesz, jeden wątek + co 4. karta powtórka, reakcje na każdej karcie, logi do wysłania.
'use strict';

const VERSION = 2;
const KEY = 'karty-state-v1';
const LOGKEY = 'karty-log-v1';
const MAX_EVENTS = 20000;
const REVIEW_EVERY = 4;        // co która karta to powtórka (jeśli jakaś czeka)
const RETRY_AFTER = 4;         // po ilu kartach wraca karta z błędem
const FAST_MS = 20000;         // „szybka” dobra odpowiedź – liczy się do przyspieszania
const SESSION_GAP = 10 * 60e3; // przerwa dłuższa niż to = nowa sesja
const DAY = 864e5;
const BOX_DELAY = [0, 10 * 60e3, 1 * DAY, 3 * DAY, 8 * DAY, 21 * DAY];
const QUESTION = new Set(['guess', 'case', 'vs', 'why']);
const TYPE_LABEL = { intro: 'Nowy wątek', bridge: 'Nowa myśl', guess: 'Zgadnij, zanim zobaczysz', case: 'Sytuacja z pracy', vs: 'A czy B?', why: 'Dlaczego?' };
const REACTIONS = [
  ['confused', '🤔', 'Nie rozumiem'],
  ['bored', '😴', 'Nudne'],
  ['known', '⏭', 'Znam to'],
  ['star', '⭐', 'W pracy']
];

// ───────── dane ─────────
let THREADS = [];               // [{id,group,title,short,why,skills,cards}]
let GROUPS = [];                // [{id,title}] – kolejność grup z cards/index.json
const CARDS = new Map();        // id -> card (z polem thread)
const TWINS = new Map();        // id karty bazowej -> [id bliźniaków]: ta sama zasada, inna sytuacja
const B = id => CARDS.get(id)?.twinOf || id;   // karta bazowa (harmonogram powtórek jest wspólny dla rodziny)

// ───────── stan (localStorage) ─────────
const fresh = () => ({ v: VERSION, thread: null, counter: 0, streak: 0, cards: {}, pending: [], recent: [], stars: [], sentAt: 0, lastSeenAt: 0, comebacks: 0, warmup: 0 });
let S = load(KEY, fresh());
let LOG = load(LOGKEY, []);
function load(k, def) { try { return JSON.parse(localStorage.getItem(k)) || def; } catch { return def; } }
let saveT = 0;
function save() { clearTimeout(saveT); saveT = setTimeout(saveNow, 150); }
function saveNow() {
  try {
    localStorage.setItem(KEY, JSON.stringify(S));
    if (LOG.length > MAX_EVENTS) LOG = LOG.slice(-MAX_EVENTS);
    localStorage.setItem(LOGKEY, JSON.stringify(LOG));
  } catch (e) { console.warn('save', e); }
}
function log(e, data) { LOG.push(Object.assign({ t: Date.now(), e }, data)); save(); }
const cs = id => S.cards[id] || (S.cards[id] = { box: 0, due: 0, n: 0, ok: 0, bad: 0, seen: 0 });

// ───────── pomocnicze ─────────
const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmt = s => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/\*(.+?)\*/g, '<i>$1</i>').replace(/`(.+?)`/g, '<code>$1</code>').replace(/\n/g, '<br>');
const threadOf = id => THREADS.find(t => t.id === id);
const isQ = c => QUESTION.has(c.type);
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg; el.classList.add('show'); clearTimeout(el._t); el._t = setTimeout(() => el.classList.remove('show'), 1800);
}
const today = () => { const d = new Date(); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };
// W powtórce pokazujemy tego członka rodziny (baza + bliźniaki), którego widziałeś najrzadziej:
// pierwsza powtórka to zwykle bliźniak, czyli ta sama zasada w nowej sytuacji (transfer, a nie pamięć odpowiedzi).
function variantFor(base) {
  const fam = [base, ...(TWINS.get(base) || [])];
  const last = S.recent[S.recent.length - 1];
  const pool = fam.length > 1 ? fam.filter(id => id !== last) : fam;
  return pool.reduce((best, id) => (cs(id).n <= cs(best).n ? id : best), pool[0]);
}
function shuffle(a) { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

// ───────── wybór następnej karty (czysta funkcja: nic nie zmienia) ─────────
function pick() {
  const now = Date.now();
  // 1. wymuszony pomost po błędzie / „nie rozumiem”
  if (S.forced && CARDS.has(S.forced)) return { id: S.forced, why: 'bridge' };
  // 2. karta z błędem wraca po kilku kartach
  const p = S.pending.find(x => x.at <= S.counter && CARDS.has(x.id));
  if (p) return { id: variantFor(p.id), why: 'retry', base: p.id };
  // 2b. powrót po kilku dniach przerwy: na rozgrzewkę kilka powtórek (bez wyrzutów, bez serii)
  if (S.warmup > 0) {
    const r = dueReviews(now)[0];
    if (r) return { id: variantFor(r), why: 'review', base: r };
  }
  // 3. co N-ta karta: powtórka z tych, które czekają
  if (S.counter % REVIEW_EVERY === REVIEW_EVERY - 1) {
    const r = dueReviews(now)[0];
    if (r) return { id: variantFor(r), why: 'review', base: r };
  }
  // 4. kolejna nowa karta w bieżącym wątku (z pomijaniem łatwych, gdy idzie dobrze)
  const n = nextNew(S.thread);
  if (n) return n;
  // 5. wątek skończony: następny niedokończony wątek
  for (const t of THREADS) {
    const m = nextNew(t.id);
    if (m) return Object.assign(m, { switchTo: t.id });
  }
  // 6. nic nowego i nic nie czeka: raz pokazujemy „koniec nowych”, potem powtórki na zapas
  const due = dueReviews(now)[0];
  if (due) return { id: variantFor(due), why: 'review', base: due };
  if (!endShown) return { id: '__end', why: 'end' };
  const r = dueReviews(Infinity)[0];
  if (r) return { id: variantFor(r), why: 'extra', base: r };
  return { id: '__end', why: 'end' };
}
function nextNew(threadId) {
  const t = threadOf(threadId); if (!t) return null;
  const skipped = [];
  for (const c of t.cards) {
    if (c.twinOf) continue;   // bliźniaki pojawiają się tylko w powtórkach
    const st = cs(c.id);
    // pytanie pokazane, ale apka zamknięta przed odpowiedzią (box 0) wraca jako nowe
    if (st.seen && (!isQ(c) || st.answered || st.box > 0)) continue;
    if (S.recent[S.recent.length - 1] === c.id) continue;   // nie ta sama karta dwa razy z rzędu
    if (S.streak >= 3 && c.level === 1 && isQ(c)) { skipped.push(c.id); continue; }
    return { id: c.id, why: 'new', skipped };
  }
  return null;
}
function dueReviews(now) {
  const recent = new Set(S.recent.slice(-8).map(B));
  return [...CARDS.values()]
    .filter(c => isQ(c) && !c.twinOf && !recent.has(c.id))
    .map(c => [c, S.cards[c.id]])
    .filter(([c, st]) => st && st.seen && st.box > 0 && st.box < 5 && st.due <= now && !(st.bored && st.last === 1))
    .sort((a, b) => a[1].box - b[1].box || a[1].due - b[1].due)
    .map(([c]) => c.id);
}

// ───────── zatwierdzenie: karta naprawdę się pokazała ─────────
function commit(p) {
  if (p.switchTo && p.switchTo !== S.thread) { S.thread = p.switchTo; setThreadName(); }
  for (const id of p.skipped || []) {           // pominięte łatwe: trafią do powtórek jutro
    Object.assign(cs(id), { seen: Date.now(), box: 2, due: Date.now() + BOX_DELAY[2] });
    log('autoskip', { c: id });
  }
  if (p.why === 'bridge') S.forced = null;
  if (p.id === '__end') endShown = true;
  if (p.why === 'retry') S.pending = S.pending.filter(x => x.id !== B(p.id));
  if (p.why === 'review' && S.warmup > 0) S.warmup--;
  S.counter++;
  S.recent.push(p.id); if (S.recent.length > 30) S.recent.shift();
  if (p.id !== '__end') {
    const st = cs(p.id); st.n++; if (!st.seen) st.seen = Date.now();
  }
  log('show', { c: p.id, why: p.why, th: S.thread, ...(B(p.id) !== p.id ? { b: B(p.id) } : {}) });
  setThreadName();
  save();
}

// ───────── odpowiedź i reakcje ─────────
function answer(card, el, chosen, ms) {
  const ok = chosen >= 0 && card.opts[chosen].ok;
  const base = B(card.id), st = cs(base), sv = cs(card.id);
  const firstTry = !st.answered;
  st.answered = (st.answered || 0) + 1;
  if (sv !== st) sv.answered = (sv.answered || 0) + 1;
  st.last = ok ? 1 : 0; sv.last = st.last;
  if (ok) {
    st.ok++;
    if (sv !== st) sv.ok = (sv.ok || 0) + 1;
    const d = today(); sv.okDays = [...new Set([...(sv.okDays || []), d])].slice(-6);
    st.box = Math.min(5, Math.max(st.box + 1, firstTry ? 2 : 1));
    S.pending = S.pending.filter(x => x.id !== base);
    S.streak = ms < FAST_MS ? S.streak + 1 : S.streak;
  } else {
    st.bad++; st.box = 1; S.streak = 0;
    S.pending = S.pending.filter(x => x.id !== base).concat({ id: base, at: S.counter + RETRY_AFTER });
    queueBridge(card);
  }
  st.due = Date.now() + BOX_DELAY[st.box];
  // pos = miejsce klikniętej odpowiedzi na ekranie (0 = pierwsza): czy nie klikasz z przyzwyczajenia w to samo miejsce
  const pos = chosen < 0 ? -1 : (el._order || []).indexOf(chosen);
  log('answer', { c: card.id, ...(base !== card.id ? { b: base } : {}), o: chosen, pos, ok: ok ? 1 : 0, ms,
    ...(el._revealAt ? { think: el._revealAt - el._shownAt } : {}), box: st.box, rev: el.dataset.why !== 'new' ? 1 : 0 });
  save();
  refreshAhead();
  return ok;
}
function queueBridge(card) {
  const b = card.bridge || (threadOf(card.thread)?.cards.find(c => c.type === 'bridge' && c.skill === card.skill)?.id);
  if (b && !S.recent.slice(-3).includes(b)) S.forced = b;
}
function react(card, el, kind, btn) {
  const st = cs(B(card.id));
  const on = !btn.classList.contains('on');
  btn.classList.toggle('on', on); btn.setAttribute('aria-pressed', on);
  log('react', { c: card.id, r: kind, on: on ? 1 : 0 });
  if (!on) { if (kind === 'star') S.stars = S.stars.filter(x => x !== card.id); save(); return; }
  if (kind === 'star') { if (!S.stars.includes(card.id)) S.stars.push(card.id); toast('Zapisane w ⭐ Moje'); }
  if (kind === 'bored') { st.bored = 1; toast('Dzięki, ta karta pójdzie do poprawki'); }
  if (kind === 'confused') {
    st.confused = (st.confused || 0) + 1;
    if (isQ(card)) { st.box = 1; st.due = Date.now() + BOX_DELAY[1]; S.pending = S.pending.filter(x => x.id !== B(card.id)).concat({ id: B(card.id), at: S.counter + RETRY_AFTER }); }
    queueBridge(card); S.streak = 0;
    toast('Wróci za chwilę, a ja ją przepiszę');
  }
  if (kind === 'known') {
    st.box = Math.max(st.box, 4); st.due = Date.now() + BOX_DELAY[st.box]; st.seen = st.seen || Date.now();
    // łatwiejsze karty o tym samym (jeszcze nie widziane) też odpuszczamy
    const t = threadOf(card.thread);
    for (const c of t.cards) if (c.skill === card.skill && c.level < (card.level || 1) && !cs(c.id).seen && c.id !== card.id) {
      Object.assign(cs(c.id), { seen: Date.now(), box: 3, due: Date.now() + BOX_DELAY[3] }); log('autoskip', { c: c.id, by: 'known' });
    }
    S.pending = S.pending.filter(x => x.id !== B(card.id));
    toast('OK, rzadziej to zobaczysz');
  }
  save(); refreshAhead();
}

// ───────── render ─────────
const feed = $('#feed');
let endShown = false;          // karta „koniec nowych” już była w tej sesji
let current = null;           // aktualnie widoczny element karty
let shownAt = 0;

function renderCard(p) {
  const el = document.createElement('section');
  el.className = 'card';
  el.dataset.id = p.id; el.dataset.why = p.why;
  if (p.id === '__end') {
    el.innerHTML = `<div class="inner"><div class="chips"><span class="chip">Koniec na teraz</span></div>
      <p class="txt">Nowe karty z tego etapu skończone i nic nie czeka na powtórkę.</p>
      <p class="txt muted">Wyślij logi (☰ → Logi), a Claude na ich podstawie przepisze słabe karty i doda kolejne wątki.</p>
      <p class="txt muted">Jak chcesz, przewijaj dalej: będą powtórki na zapas.</p>
      <button class="go next">Powtórki na zapas ↓</button></div>`;
    el.addEventListener('click', ev => { if (ev.target.closest('.go')) goNext(el); });
    return el;
  }
  const c = CARDS.get(p.id);
  const t = threadOf(c.thread);
  const chips = [`<span class="chip">${esc(TYPE_LABEL[c.type])}</span>`];
  if (['review', 'retry', 'extra'].includes(p.why)) chips.push(`<span class="chip rev">${p.why === 'retry' ? 'Jeszcze raz' : 'Powtórka'} · ${esc(t.short)}</span>`);
  let body = '';
  if (c.type === 'intro' || c.type === 'bridge') {
    body = `${c.type === 'intro' ? `<p class="q">${fmt(t.title)}</p>` : ''}<p class="txt">${fmt(c.t)}</p>
      ${c.type === 'intro' && t.goal ? `<p class="goal"><b>Cel:</b> ${fmt(t.goal)}</p>` : ''}
      ${c.fig ? `<div class="fig">${c.fig.map((n, i) => `${i ? '<span class="ar">→</span>' : ''}<span class="n">${esc(n)}</span>`).join('')}</div>` : ''}
      <button class="go">Jasne, dalej ↓</button>`;
  } else {
    const order = shuffle(c.opts.map((o, i) => i));
    el._order = order;
    // Powtórka: najpierw odpowiadasz w głowie, dopiero potem widzisz opcje (przypominanie, nie rozpoznawanie)
    const think = ['review', 'retry', 'extra'].includes(p.why);
    if (think) el.classList.add('think');
    body = `<p class="q">${fmt(c.q)}</p>
      ${think ? `<p class="think-hint">Najpierw odpowiedz sobie w głowie.</p><button class="reveal">Pokaż odpowiedzi</button>` : ''}
      <div class="opts">${order.map((i, k) => `<button class="opt" data-i="${i}"><span class="lt">${c.type === 'vs' ? 'AB'[k] : '•'}</span><span>${fmt(c.opts[i].t)}</span></button>`).join('')}</div>
      <button class="idk">Nie mam pojęcia</button>
      <div class="expl" hidden aria-live="polite"></div>`;
    if (c.type === 'vs') el.classList.add('vs');
  }
  const st = S.cards[c.id] || {};
  const reactBtns = REACTIONS.filter(([k]) => isQ(c) || k !== 'known' || c.type === 'bridge')
    .map(([k, e, l]) => { const on = k === 'star' && S.stars.includes(c.id); return `<button data-r="${k}" aria-pressed="${on}" class="${on ? 'on' : ''}"><span class="e" aria-hidden="true">${e}</span>${l}</button>`; }).join('');
  el.innerHTML = `<div class="inner"><div class="chips">${chips.join('')}</div>${body}</div><div class="react">${reactBtns}</div>`;

  el.addEventListener('click', ev => {
    const b = ev.target.closest('button'); if (!b) return;
    if (b.dataset.r) return react(c, el, b.dataset.r, b);
    if (b.classList.contains('go')) return goNext(el);
    if (b.classList.contains('reveal')) return reveal(el);
    if (el.classList.contains('answered') || el.classList.contains('think')) return;
    if (b.classList.contains('opt') || b.classList.contains('idk')) {
      const chosen = b.classList.contains('idk') ? -1 : +b.dataset.i;
      const ms = Date.now() - (el._shownAt || Date.now());
      const ok = answer(c, el, chosen, ms);
      showResult(c, el, chosen, ok);
    }
  });
  void st;
  return el;
}
function reveal(el) {
  if (!el.classList.contains('think')) return;
  el.classList.remove('think'); el._revealAt = Date.now();
  log('reveal', { c: el.dataset.id, ms: el._revealAt - (el._shownAt || el._revealAt) });
  el.querySelector('.opt')?.focus({ preventScroll: true });
}
function showResult(c, el, chosen, ok) {
  el.classList.add('answered'); el._answered = true;
  el.querySelectorAll('.opt').forEach(b => {
    const i = +b.dataset.i;
    if (c.opts[i].ok) b.classList.add('good');
    else if (i === chosen) b.classList.add('bad');
    else b.classList.add('dim');
  });
  const ex = el.querySelector('.expl');
  const wrong = chosen >= 0 && !ok ? c.opts[chosen] : null;
  ex.innerHTML = `<p class="verdict ${ok ? 'ok' : 'no'}">${ok ? 'Dobrze.' : chosen < 0 ? 'Uczciwie. Oto odpowiedź:' : 'Nie tym razem.'}</p>
    ${wrong && wrong.why ? `<p class="why"><b>Dlaczego kusiło:</b> ${fmt(wrong.why)}</p>` : ''}
    <p>${fmt(c.a)}</p>`;
  ex.hidden = false;
  // Dalej: przesunięcie albo przycisk (gest nie może być jedyną drogą)
  const h = document.createElement('button'); h.className = 'go next'; h.textContent = 'Dalej ↓  (albo przesuń w górę)';
  el.querySelector('.inner').appendChild(h);
}

// Ostatni element feedu to „podgląd” następnej karty – zatwierdzany dopiero, gdy go zobaczysz.
function appendAhead() {
  const p = pick();
  const el = renderCard(p);
  el._pick = p; el.dataset.ahead = '1';
  feed.appendChild(el); observer.observe(el);
}
function refreshAhead() {
  const last = feed.lastElementChild;
  if (!last || !last.dataset.ahead || last === current) return;
  const p = pick();
  if (p.id === last._pick.id && p.why === last._pick.why) return;
  observer.unobserve(last); last.remove(); appendAhead();
}
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
function goTo(el) { if (el) feed.scrollTo({ top: el.offsetTop, behavior: reduceMotion.matches ? 'auto' : 'smooth' }); }
function goNext(el) { goTo(el && el.nextElementSibling); }

// Klawiatura (na komputerze): ↓/spacja/j dalej, ↑/k wstecz, 1–4 wybór odpowiedzi
addEventListener('keydown', e => {
  if (!$('#sheet').hidden || e.altKey || e.ctrlKey || e.metaKey || !current) return;
  if (['ArrowDown', 'PageDown', ' ', 'j'].includes(e.key)) { e.preventDefault(); goNext(current); }
  else if (['ArrowUp', 'PageUp', 'k'].includes(e.key)) { e.preventDefault(); goTo(current.previousElementSibling); }
  else if (e.key === 'Enter' && current.classList.contains('think')) { e.preventDefault(); reveal(current); }
  else if (/^[1-4]$/.test(e.key)) current.querySelectorAll('.opt')[+e.key - 1]?.click();
});

const observer = new IntersectionObserver(entries => {
  for (const en of entries) if (en.isIntersecting && en.intersectionRatio >= 0.6) becomeCurrent(en.target);
}, { root: feed, threshold: [0.6] });

function becomeCurrent(el) {
  if (el === current) return;
  leave(current);
  current = el; shownAt = Date.now(); el._shownAt = el._shownAt || shownAt;
  if (el.dataset.ahead) {
    delete el.dataset.ahead;
    commit(el._pick);
    if (!(el._pick.id === '__end' && pick().id === '__end')) appendAhead();
  } else {
    log('back', { c: el.dataset.id });
  }
  trimOld();
}
function leave(el) {
  if (!el) return;
  const c = CARDS.get(el.dataset.id);
  const ms = Date.now() - shownAt;
  if (c && isQ(c) && !el._answered && !el._skipLogged) {
    el._skipLogged = true;
    log('skip', { c: c.id, ms });
    const st = cs(B(c.id));
    if (!st.box) { st.box = 1; st.due = Date.now() + BOX_DELAY[2]; }
    save();
  } else {
    log('leave', { c: el.dataset.id, ms });
  }
}
function trimOld() {   // trzymamy w DOM max ~25 kart za sobą
  if (feed.children.length <= 30) return;
  while (feed.children.length > 25 && feed.firstElementChild !== current) {
    const f = feed.firstElementChild;
    observer.unobserve(f); f.remove();
  }
  // Ustawiamy wprost na bieżącą kartę (przeglądarki różnie same korygują przewinięcie po usunięciu elementów).
  feed.scrollTop = current.offsetTop;
}

// ───────── sesje: start, schowanie apki ─────────
function sessionStart(reason) {
  const gap = S.lastSeenAt ? Date.now() - S.lastSeenAt : 0;
  if (gap > 2 * DAY) {   // Ágora: liczymy powroty, nie serie; po przerwie łagodny start od powtórek
    S.comebacks = (S.comebacks || 0) + 1; S.warmup = 3;
    log('comeback', { days: Math.round(gap / DAY) });
    setTimeout(() => toast('Dobrze, że wracasz. Na rozgrzewkę kilka powtórek.'), 600);
  }
  log('sess', { why: reason, w: innerWidth, h: innerHeight, standalone: matchMedia('(display-mode: standalone)').matches ? 1 : 0 });
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    log('hide', { c: current?.dataset.id, ms: Date.now() - shownAt });
    S.lastSeenAt = Date.now(); saveNow();
  } else {
    if (Date.now() - (S.lastSeenAt || 0) > SESSION_GAP) { sessionStart('return'); refreshAhead(); }
    shownAt = Date.now();
  }
});
addEventListener('pagehide', () => { S.lastSeenAt = Date.now(); saveNow(); });

// ───────── menu ─────────
const baseQs = t => t.cards.filter(c => isQ(c) && !c.twinOf);
function setThreadName() {
  const t = threadOf(S.thread); if (!t) return;
  const q = baseQs(t), seen = q.filter(c => S.cards[c.id]?.seen).length;
  $('#threadName').textContent = `${t.short} · ${seen}/${q.length}`;
}
// Opanowanie to nie zero-jedynka: ✓ dopiero po dobrych odpowiedziach na co najmniej 2 różnych kartach
// (bliźniak się liczy) w co najmniej 2 różnych dniach, i ostatnia odpowiedź w tej umiejętności nie była błędna.
function skillStatus(t, sk) {
  const qs = t.cards.filter(c => c.skill === sk.id && isQ(c));
  const withOk = qs.filter(c => S.cards[c.id]?.okDays?.length);
  const days = new Set(withOk.flatMap(c => S.cards[c.id].okDays));
  const lastWrong = qs.some(c => !c.twinOf && S.cards[c.id]?.last === 0);
  if (qs.length && withOk.length >= Math.min(2, qs.length) && days.size >= 2 && !lastWrong) return 'done';
  if (qs.some(c => S.cards[c.id]?.seen)) return 'part';
  return 'no';
}
const TABS = {
  umiem() {
    return `<p class="muted">✓ pojawia się, gdy dobrze odpowiesz na co najmniej 2 różnych kartach z danej umiejętności, w 2 różnych dniach.</p>
      ${S.comebacks ? `<p class="muted">Powroty po przerwie: <b>${S.comebacks}</b>. Liczą się powroty, nie serie dni.</p>` : ''}` +
      THREADS.filter(t => baseQs(t).some(c => S.cards[c.id]?.seen)).map(t => `<h3>${esc(t.title)}</h3>` +
        t.skills.map(sk => { const s = skillStatus(t, sk); return `<div class="skill ${s}"><span class="st">${s === 'done' ? '✓' : s === 'part' ? '◐' : '○'}</span><span>${esc(sk.text)}</span></div>`; }).join('')).join('') +
      (() => { const rest = THREADS.filter(t => !baseQs(t).some(c => S.cards[c.id]?.seen));
        return rest.length ? `<h3>Jeszcze przed Tobą</h3>` + rest.map(t => `<div class="skill no"><span class="st">○</span><span>${esc(t.title)} · ${t.skills.length} umiejętności</span></div>`).join('') : ''; })();
  },
  watki() {
    const btn = t => {
      const q = baseQs(t), seen = q.filter(c => S.cards[c.id]?.seen).length;
      return `<button class="th-btn ${t.id === S.thread ? 'cur' : ''}" data-th="${t.id}">${esc(t.title)}<small>${seen}/${q.length} kart · ${esc(t.why)}</small></button>`;
    };
    return `<p class="muted">Domyślnie idziesz po kolei, grupa po grupie. Możesz przeskoczyć do dowolnego wątku. Powtórki z innych i tak wpadają.</p>` +
      GROUPS.map(g => { const ts = THREADS.filter(t => t.group === g.id); return ts.length ? `${g.title ? `<h3>${esc(g.title)}</h3>` : ''}${ts.map(btn).join('')}` : ''; }).join('');
  },
  gwiazdki() {
    if (!S.stars.length) return `<p class="muted">Nic tu jeszcze nie ma. Tapnij ⭐ „W pracy” na karcie, która Ci się przyda.</p>`;
    return S.stars.map(id => CARDS.get(id)).filter(Boolean).map(c => `<div class="star-item"><div class="sq">${fmt(c.q || c.t)}</div>${c.a ? `<div class="sa">${fmt(c.a)}</div>` : ''}</div>`).join('');
  },
  logi() {
    const answers = LOG.filter(e => e.e === 'answer').length;
    return `<p>Zebrane zdarzenia: <b>${LOG.length}</b> (odpowiedzi: ${answers}).</p>
      <p class="muted">Ostatnio wysłane: ${S.sentAt ? new Date(S.sentAt).toLocaleString('pl-PL') : 'jeszcze nigdy'}.</p>
      <button class="big-btn" id="sendLogs">Wyślij logi → Dysk Google</button>
      <p class="muted">Otworzy się menu udostępniania: wybierz „Dysk”. Potem napisz Claude'owi „przejrzyj logi z nauki”.
      Logi zawierają tylko to, co klikałeś w kartach (bez danych osobowych).</p>
      ${/github\.io$/.test(location.hostname) ? '' : '<p><a href="../index.html">Stara apka (działa tylko z laptopa)</a></p>'}
      <button class="link-btn" id="resetAll">Wyzeruj postęp (logi zostają)</button>`;
  }
};
let tab = 'umiem';
function openSheet(t) {
  tab = t || tab; const opening = $('#sheet').hidden; $('#sheet').hidden = false;
  if (opening) $('#sheetClose').focus({ preventScroll: true });
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  $('#sheetBody').innerHTML = TABS[tab]();
  log('menu', { tab });
}
$('#menuBtn').onclick = () => openSheet();
function closeSheet() { $('#sheet').hidden = true; $('#menuBtn').focus({ preventScroll: true }); }
$('#sheetClose').onclick = closeSheet;
$('#sheet').addEventListener('click', e => { if (e.target.id === 'sheet') closeSheet(); });
addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#sheet').hidden) closeSheet(); });
$('#tabs').addEventListener('click', e => { const b = e.target.closest('button'); if (b) openSheet(b.dataset.tab); });
$('#sheetBody').addEventListener('click', e => {
  const th = e.target.closest('[data-th]');
  if (th) {
    S.thread = th.dataset.th; S.forced = null; save(); setThreadName(); log('thread', { th: S.thread });
    $('#sheet').hidden = true; refreshAhead(); goNext(current); return;
  }
  if (e.target.id === 'sendLogs') return sendLogs();
  if (e.target.id === 'resetAll' && confirm('Wyzerować postęp w kartach? Logi zostaną.')) {
    log('reset', {}); S = fresh(); S.thread = THREADS[0].id; saveNow(); location.reload();
  }
});

// ───────── eksport logów ─────────
function buildExport() {
  const summary = {};
  for (const [id, st] of Object.entries(S.cards)) summary[id] = { box: st.box, n: st.n, ok: st.ok, bad: st.bad, confused: st.confused || 0, bored: st.bored || 0, okDays: st.okDays || [] };
  return {
    app: 'karty-ai', version: VERSION, exportedAt: new Date().toISOString(),
    ua: navigator.userAgent, screen: [screen.width, screen.height], thread: S.thread,
    stars: S.stars, comebacks: S.comebacks || 0, cards: summary, events: LOG
  };
}
async function sendLogs() {
  const d = new Date(), pad = n => String(n).padStart(2, '0');
  const name = `nauka-logi-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.txt`;
  // .txt, bo Chrome na Androidzie nie udostępnia plików .json przez menu udostępniania
  const file = new File([JSON.stringify(buildExport())], name, { type: 'text/plain' });
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: name });
    } else {
      const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = name; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      toast('Plik zapisany w Pobranych');
    }
    S.sentAt = Date.now(); log('export', { n: LOG.length }); saveNow();
    openSheet('logi');
  } catch (e) {
    if (e.name !== 'AbortError') toast('Nie udało się: ' + e.message);
  }
}

// ───────── start ─────────
async function init() {
  try {
    const idx = await fetch('cards/index.json').then(r => r.json());
    THREADS = await Promise.all(idx.threads.map(id => fetch(`cards/${id}.json`).then(r => r.json())));
    GROUPS = idx.groups || [{ id: undefined, title: '' }];
  } catch (e) {
    feed.innerHTML = `<section class="card"><div class="inner"><p class="txt">Nie udało się wczytać kart. Sprawdź internet i odśwież.</p></div></section>`;
    return;
  }
  for (const t of THREADS) for (const c of t.cards) { c.thread = t.id; CARDS.set(c.id, c); }
  for (const c of CARDS.values()) if (c.twinOf) TWINS.set(c.twinOf, [...(TWINS.get(c.twinOf) || []), c.id]);
  if (!threadOf(S.thread)) S.thread = THREADS[0].id;
  S.pending = S.pending.filter(x => CARDS.has(x.id)).map(x => ({ id: B(x.id), at: x.at }));
  // apka zamknięta w trakcie pytania: wracamy dokładnie do niego
  const last = S.recent[S.recent.length - 1], lst = S.cards[last];
  if (last && CARDS.has(last) && isQ(CARDS.get(last)) && lst && !lst.answered && !lst.box) S.recent.pop();
  S.counter = Math.max(S.counter, 0);
  setThreadName();
  sessionStart('open');
  // Po powrocie zaczynamy od świeżej karty (stare odpowiedzi nie wiszą na ekranie).
  appendAhead();
}
// Do testów i debugowania z konsoli.
window.__karty = { get S() { return S; }, get LOG() { return LOG; }, CARDS, TWINS, pick, renderCard, showResult, reveal, skillStatus, get THREADS() { return THREADS; },
  wipe() { S = fresh(); LOG = []; saveNow(); location.reload(); } };
init();
