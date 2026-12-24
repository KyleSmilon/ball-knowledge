'use strict';
/* Dynasty HQ — a Sleeper dynasty league dashboard.
   Plain browser JS, no build step. All data comes from Sleeper's public API
   (https://docs.sleeper.com) and is fetched by your browser when the page opens. */

const API = 'https://api.sleeper.app/v1';
const DEFAULT_LEAGUE = '1312095943151091712'; // opens this league unless another one is picked
const PLAYER_TTL = 24 * 60 * 60 * 1000; // Sleeper asks that /players/nfl be fetched at most once a day
const LIVE_REFRESH_MS = 60 * 1000;

// ---------- tiny helpers ----------
const $ = (sel, el = document) => el.querySelector(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const range = (a, b) => { const out = []; for (let i = a; i <= b; i++) out.push(i); return out; };
const sum = arr => arr.reduce((a, b) => a + b, 0);
const avg = arr => arr.length ? sum(arr) / arr.length : 0;
const fmt = (n, d = 2) => (n ?? 0).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
const pct = n => (n * 100).toFixed(1) + '%';

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* storage unavailable */ } },
};

async function get(path) {
  const r = await fetch(API + path);
  if (!r.ok) throw new Error(`Sleeper returned ${r.status} for ${path}`);
  return r.json();
}

// IndexedDB key/value store, used to cache the large player database
function openDb() {
  return new Promise((res, rej) => {
    const q = indexedDB.open('dynasty-hq', 1);
    q.onupgradeneeded = () => q.result.createObjectStore('kv');
    q.onsuccess = () => res(q.result);
    q.onerror = () => rej(q.error);
  });
}
async function idbGet(k) {
  try {
    const db = await openDb();
    return await new Promise((res, rej) => { const t = db.transaction('kv').objectStore('kv').get(k); t.onsuccess = () => res(t.result); t.onerror = () => rej(t.error); });
  } catch { return null; }
}
async function idbSet(k, v) {
  try {
    const db = await openDb();
    await new Promise((res, rej) => { const t = db.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = res; t.onerror = () => rej(t.error); });
  } catch { /* cache is optional */ }
}

const avatarUrl = id => id ? (String(id).startsWith('http') ? id : `https://sleepercdn.com/avatars/thumbs/${id}`) : '';
const playerImg = pid => /^\d+$/.test(pid)
  ? `https://sleepercdn.com/content/nfl/players/thumb/${pid}.jpg`
  : `https://sleepercdn.com/images/team_logos/nfl/${String(pid).toLowerCase()}.png`;

function timeAgo(ms) {
  if (!ms) return '';
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return Math.floor(s / 60) + 'm ago';
  if (s < 86400) return Math.floor(s / 3600) + 'h ago';
  if (s < 86400 * 7) return Math.floor(s / 86400) + 'd ago';
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

// ---------- state ----------
const S = {
  nfl: null, league: null, users: [], rosters: [], teams: [], byRid: {},
  players: {}, matchups: {}, txns: [], traded: [], bracket: [],
  week: 0, rsEnd: 14, inSeason: false, doneWeeks: [], playedWeeks: [],
  tab: 'overview', txFilter: 'all', nameMode: store.get('nameMode') || 'team', history: null, historyLoading: false,
};

const TABS = [
  ['overview', 'Overview'],
  ['divisions', 'Divisions'],
  ['awards', 'Awards'],
  ['power', 'Power'],
  ['teams', 'Teams'],
  ['trades', 'Trades'],
  ['moves', 'Moves'],
  ['taxi', 'Taxi'],
  ['picks', 'Picks'],
  ['class', 'Draft class'],
  ['rivals', 'Rivals'],
  ['history', 'History'],
];

const TAB_ICON = { overview: '🏠', divisions: '🌌', awards: '🏅', power: '⚡', teams: '👥', trades: '🤝', moves: '🔁', taxi: '🚕', picks: '🎟️', class: '🎓', rivals: '⚔️', history: '📜' };
const BNAV = ['overview', 'teams', 'trades', 'rivals'];
const tabLabel = k => (TABS.find(t => t[0] === k) || [k, k])[1];

// ---------- loading ----------
function setLoading(msg) {
  $('#app').innerHTML = `<div class="loading"><div class="spinner"></div><p>${esc(msg)}</p></div>`;
}

async function loadPlayers() {
  const cached = await idbGet('players');
  if (cached && cached.v === 2 && Date.now() - cached.ts < PLAYER_TTL) return cached.data;
  setLoading('Downloading the NFL player list (about once a day)…');
  try {
    const raw = await get('/players/nfl');
    const data = {};
    for (const [id, p] of Object.entries(raw)) {
      data[id] = {
        n: p.full_name || [p.first_name, p.last_name].filter(Boolean).join(' ') || id,
        pos: p.position || (p.fantasy_positions || [])[0] || '',
        t: p.team || 'FA',
        a: p.age ?? null,
        x: p.years_exp ?? null,
        inj: p.injury_status || '',
        d: p.depth_chart_order ?? null,
      };
    }
    await idbSet('players', { v: 2, ts: Date.now(), data });
    return data;
  } catch (e) {
    if (cached) return cached.data; // stale beats nothing
    throw e;
  }
}

function computeWeek(league, nfl) {
  if (['pre_draft', 'drafting'].includes(league.status)) return 0;
  if (league.season === nfl.season) {
    if (nfl.season_type === 'regular') return Math.max(1, nfl.week || 1);
    if (nfl.season_type === 'pre') return 0;
  }
  return 18; // postseason or a past season: everything is in
}

async function loadAll(id) {
  setLoading('Loading league…');
  const nfl = await get('/state/nfl');
  const [league, users, rosters, traded, bracket] = await Promise.all([
    get(`/league/${id}`),
    get(`/league/${id}/users`),
    get(`/league/${id}/rosters`),
    get(`/league/${id}/traded_picks`).catch(() => []),
    get(`/league/${id}/winners_bracket`).catch(() => []),
  ]);
  if (!league) throw new Error(`No Sleeper league found with ID ${id}.`);
  const players = await loadPlayers();

  setLoading('Loading matchups and transactions…');
  const week = computeWeek(league, nfl);
  const weeks = range(1, week);
  // the rest of the regular-season schedule, for playoff odds (Sleeper lists future matchups with 0 points)
  const futureWeeks = range(week + 1, (league.settings?.playoff_week_start || 15) - 1);
  const [mArr, tArr, fArr] = await Promise.all([
    Promise.all(weeks.map(w => get(`/league/${id}/matchups/${w}`).catch(() => []))),
    Promise.all(range(0, Math.max(week, 1)).map(w => get(`/league/${id}/transactions/${w}`).catch(() => []))),
    Promise.all(futureWeeks.map(w => get(`/league/${id}/matchups/${w}`).catch(() => []))),
  ]);
  const future = {};
  futureWeeks.forEach((w, i) => { if ((fArr[i] || []).length) future[w] = fArr[i]; });

  const matchups = {};
  weeks.forEach((w, i) => { matchups[w] = mArr[i] || []; });

  const seen = new Map();
  for (const t of tArr.flat()) if (t && t.status === 'complete' && !seen.has(t.transaction_id)) seen.set(t.transaction_id, t);
  const txns = [...seen.values()].sort((a, b) => (b.status_updated || b.created) - (a.status_updated || a.created));

  const owners = /^https?:$/.test(location.protocol)
    ? await fetch('data/owners.json', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).catch(() => null)
    : null;
  const sharedTaxi = /^https?:$/.test(location.protocol)
    ? await fetch('data/taxi_history.json', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).catch(() => null)
    : null;

  Object.assign(S, {
    sharedTaxi, owners,
    nfl, league, users: users || [], rosters: rosters || [], traded: traded || [], bracket: bracket || [],
    players, matchups, future, txns, week,
    rsEnd: (league.settings?.playoff_week_start || 15) - 1,
    inSeason: league.season === nfl.season && nfl.season_type === 'regular' && week > 0,
    history: null, tradeData: null, tradeLoading: false, archive: null, archiveLoading: false,
    draftClass: null, draftClassLoading: false,
    prevPPG: null, proj: null, oddsInputsLoaded: false, oddsInputsLoading: false, ppgCache: {},
  });
  buildTeams();
  computeStats();
}

// Real names come from data/owners.json (Sleeper only knows usernames).
// The header toggle switches every team label between team name and owner.
function realName(displayName) {
  const m = S.owners?.names || {};
  const k = Object.keys(m).find(x => x.toLowerCase() === String(displayName || '').toLowerCase());
  return (k && String(m[k]).trim()) || '';
}
function labelsFor(u, rid) {
  const display = u.display_name || '';
  const team = u.metadata?.team_name || display || `Team ${rid}`;
  const real = realName(display);
  const person = real || display || team;
  const ownerMode = S.nameMode === 'owner';
  return {
    name: ownerMode ? person : team,
    owner: ownerMode ? team : (real ? `${real} · ${display}` : display || 'Open team'),
    teamName: team, person,
  };
}

function buildTeams() {
  const byUser = Object.fromEntries(S.users.map(u => [u.user_id, u]));
  S.teams = S.rosters.map(r => {
    const u = byUser[r.owner_id] || {};
    const s = r.settings || {};
    const players = r.players || [];
    const taxi = r.taxi || [];
    const reserve = r.reserve || [];
    const starters = (r.starters || []).filter(p => p && p !== '0');
    const bench = players.filter(p => !starters.includes(p) && !taxi.includes(p) && !reserve.includes(p));
    return {
      rid: r.roster_id,
      div: s.division || 0,
      ownerId: r.owner_id,
      ...labelsFor(u, r.roster_id),
      avatar: avatarUrl(u.metadata?.avatar || u.avatar),
      w: s.wins || 0, l: s.losses || 0, t: s.ties || 0,
      pf: (s.fpts || 0) + (s.fpts_decimal || 0) / 100,
      pa: (s.fpts_against || 0) + (s.fpts_against_decimal || 0) / 100,
      ppts: (s.ppts || 0) + (s.ppts_decimal || 0) / 100,
      faabUsed: s.waiver_budget_used || 0,
      moves: s.total_moves || 0,
      streak: r.metadata?.streak || '',
      players, starters, bench, taxi, reserve,
    };
  });
  S.byRid = Object.fromEntries(S.teams.map(t => [t.rid, t]));
}

const weekHasPoints = w => (S.matchups[w] || []).some(m => (m.points || 0) > 0);

function computeStats() {
  S.playedWeeks = Object.keys(S.matchups).map(Number).filter(weekHasPoints).sort((a, b) => a - b);
  const lastDone = S.inSeason ? S.week - 1 : S.rsEnd;
  S.doneWeeks = S.playedWeeks.filter(w => w <= Math.min(S.rsEnd, lastDone));

  for (const t of S.teams) { t.ap = { w: 0, l: 0, t: 0 }; t.h2h = { w: 0, l: 0, t: 0 }; t.scores = []; t.high = 0; t.low = Infinity; t.divWinner = false; }
  for (const w of S.doneWeeks) {
    const groups = {};
    for (const m of S.matchups[w] || []) if (m.matchup_id != null) (groups[m.matchup_id] ||= []).push(m);
    for (const g of Object.values(groups)) {
      if (g.length !== 2) continue;
      const [a, b] = g, ta = S.byRid[a.roster_id], tb = S.byRid[b.roster_id];
      if (!ta || !tb) continue;
      const pa = a.points || 0, pb = b.points || 0;
      if (pa > pb) { ta.h2h.w++; tb.h2h.l++; } else if (pb > pa) { tb.h2h.w++; ta.h2h.l++; } else { ta.h2h.t++; tb.h2h.t++; }
    }
  }
  for (const w of S.doneWeeks) {
    const pts = (S.matchups[w] || []).map(m => [m.roster_id, m.points || 0]);
    for (const [rid, p] of pts) {
      const t = S.byRid[rid]; if (!t) continue;
      t.scores.push(p); t.high = Math.max(t.high, p); t.low = Math.min(t.low, p);
      for (const [r2, p2] of pts) {
        if (r2 === rid) continue;
        if (p > p2) t.ap.w++; else if (p < p2) t.ap.l++; else t.ap.t++;
      }
    }
  }
  const maxPf = Math.max(1, ...S.teams.map(t => t.pf));
  for (const t of S.teams) {
    const games = t.w + t.l + t.t;
    const apGames = t.ap.w + t.ap.l + t.ap.t;
    t.games = games;
    t.winPct = games ? (t.w + t.t / 2) / games : 0;
    t.apPct = apGames ? (t.ap.w + t.ap.t / 2) / apGames : 0;
    const h2hGames = t.h2h.w + t.h2h.l + t.h2h.t;
    t.med = { w: Math.max(0, t.w - t.h2h.w), l: Math.max(0, t.l - t.h2h.l), t: Math.max(0, t.t - t.h2h.t) };
    t.luck = h2hGames ? t.h2h.w + t.h2h.t / 2 - t.apPct * h2hGames : 0;
    t.recent = avg(t.scores.slice(-3));
    t.eff = t.ppts ? t.pf / t.ppts : 0;
    if (t.low === Infinity) t.low = 0;
  }
  const maxRecent = Math.max(1, ...S.teams.map(t => t.recent));
  for (const t of S.teams) {
    t.power = 100 * (0.35 * t.apPct + 0.25 * t.winPct + 0.25 * (t.pf / maxPf) + 0.15 * (t.recent / maxRecent));
  }
  // Median games: Sleeper folds a win/loss vs the weekly median into the record
  S.hasMedian = S.league.settings?.league_average_match === 1 || S.teams.some(t => t.med.w + t.med.l + t.med.t > 0);
  const byRec = (a, b) => b.winPct - a.winPct || b.pf - a.pf;
  S.divisions = [...new Set(S.teams.map(t => t.div).filter(Boolean))].sort((a, b) => a - b);
  if (S.divisions.length < 2) S.divisions = [];
  let order;
  if (S.divisions.length) {
    const winners = S.divisions.map(d => {
      const div = S.teams.filter(t => t.div === d).sort(byRec);
      div.forEach((t, i) => { t.divRank = i + 1; t.gb = ((div[0].w - t.w) + (t.l - div[0].l)) / 2; });
      return div[0];
    });
    winners.forEach(t => { t.divWinner = true; });
    order = [...winners.sort(byRec), ...S.teams.filter(t => !t.divWinner).sort(byRec)];
  } else order = [...S.teams].sort(byRec);
  order.forEach((t, i) => { t.seed = i + 1; });
  const pt = S.league.settings?.playoff_teams || 6;
  S.playoffTeams = pt;
  S.byes = Math.max(0, 2 ** Math.ceil(Math.log2(pt)) - pt);
  computeUsage();
  S.awards = null;
  S.outlook = null;
  S.odds = null; S.oddsTrend = null; S.ppgCache = {}; S.perfect = null; S.lgNeeds = null; S.injStars = null;
  saveTaxiHistory();
  // Max PF without taxi/IR players, which Sleeper's own number includes
  for (const t of S.teams) {
    let mx = 0, any = false;
    for (const w of S.doneWeeks.filter(x => x <= S.rsEnd)) { const m = (S.matchups[w] || []).find(x => x.roster_id === t.rid); if (m) { mx += maxLineupPts(m, w); any = true; } }
    if (any && mx > 0) { t.pptsSleeper = t.ppts; t.ppts = Math.max(mx, t.pf); t.eff = t.ppts ? t.pf / t.ppts : 0; }
  }
  [...S.teams].sort((a, b) => b.power - a.power).forEach((t, i) => { t.powerRank = i + 1; });
}

// ---------- shared bits of markup ----------
const P = pid => S.players[pid] || { n: pid, pos: /^\d+$/.test(pid) ? '' : 'DEF', t: /^\d+$/.test(pid) ? '' : pid, a: null, x: null, inj: '' };

function teamAvatar(t, size = '') {
  if (!t) return `<span class="av ${size}"></span>`;
  const initials = esc((t.name || '?').replace(/[^A-Za-z0-9 ]/g, '').split(' ').filter(Boolean).map(w => w[0]).slice(0, 2).join('').toUpperCase() || '?');
  return t.avatar
    ? `<img class="av ${size}" src="${esc(t.avatar)}" alt="" loading="lazy" onerror="this.outerHTML='<span class=&quot;av ${size}&quot;>${initials}</span>'">`
    : `<span class="av ${size}">${initials}</span>`;
}

function teamTag(rid, opts = {}) {
  const t = S.byRid[rid];
  if (!t) return `<span class="muted">Team ${esc(rid)}</span>`;
  return `<button class="teamtag" data-team="${t.rid}">${teamAvatar(t, 'sm')}<span>${esc(t.name)}</span>${opts.record ? `<span class="rec">${t.w}-${t.l}${t.t ? '-' + t.t : ''}</span>` : ''}</button>`;
}

function posBadge(pos) { return `<span class="pos pos-${esc(pos || 'NA')}">${esc(pos || '—')}</span>`; }

function playerRow(pid, extra = '') {
  const p = P(pid);
  return `<div class="prow" data-player="${esc(pid)}" role="button" tabindex="0">
    <img class="pimg" src="${playerImg(pid)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">
    ${posBadge(p.pos)}
    <div class="pname"><div class="pn"><span>${esc(p.n)}</span>${p.inj ? `<span class="inj">${esc(p.inj)}</span>` : ''}</div>
      <span class="pmeta">${esc(p.t || '')}${p.a ? ` · ${p.a}y` : ''}${p.x != null ? ` · ${p.x === 0 ? 'Rookie' : 'Yr ' + (p.x + 1)}` : ''}</span></div>
    ${extra}
  </div>`;
}

function leagueFlavor() {
  const L = S.league; const ss = L.scoring_settings || {}; const rp = L.roster_positions || [];
  const type = { 0: 'Redraft', 1: 'Keeper', 2: 'Dynasty' }[L.settings?.type] || 'League';
  const rec = ss.rec === 1 ? 'PPR' : ss.rec === 0.5 ? 'Half PPR' : ss.rec ? `${ss.rec} PPR` : 'Standard';
  const tags = [type, `${L.total_rosters} teams`, rec];
  if (rp.includes('SUPER_FLEX')) tags.push('Superflex');
  if ((ss.bonus_rec_te || 0) > 0) tags.push(`TE+${ss.bonus_rec_te}`);
  if (L.settings?.taxi_slots) tags.push(`${L.settings.taxi_slots} taxi`);
  return tags;
}

function statusLine() {
  const L = S.league;
  if (S.week === 0) return L.status === 'drafting' ? 'Draft in progress' : 'Pre-season';
  if (S.inSeason) return S.week > S.rsEnd ? `Playoffs · Week ${S.week}` : `Week ${S.week}`;
  return L.status === 'complete' ? 'Season complete' : 'Postseason';
}

// ---------- page shell ----------
function render() {
  const L = S.league;
  $('#app').innerHTML = `
    <header class="top">
      <div class="brand">
        ${L.avatar ? `<img class="lav" src="${esc(avatarUrl(L.avatar))}" alt="">` : '<span class="lav lav-blank">🏈</span>'}
        <div>
          <h1>${esc(L.name)}</h1>
          <div class="sub"><span class="live ${S.inSeason ? 'on' : ''}">${esc(statusLine())}</span> · ${esc(L.season)} season · ${leagueFlavor().map(esc).join(' · ')}</div>
        </div>
      </div>
      <div class="actions">
        <div class="seg name-toggle" title="Show teams by team name or by owner"><button data-nm="team" class="${S.nameMode !== 'owner' ? 'on' : ''}">Teams</button><button data-nm="owner" class="${S.nameMode === 'owner' ? 'on' : ''}">Owners</button></div>
        <button class="ghost" id="refresh" title="Reload from Sleeper">↻ Refresh</button>
        <button class="ghost" id="switch" title="Pick a different league">Switch league</button>
      </div>
    </header>
    <nav class="tabs">${TABS.map(([k, label]) => `<button data-tab="${k}" class="${S.tab === k ? 'on' : ''}">${label}</button>`).join('')}</nav>
    <div class="ptitle"><span>${TAB_ICON[S.tab] || ''}</span>${esc(tabLabel(S.tab))}</div>
    <main id="view">${renderTab()}</main>
    <nav class="bnav">${BNAV.map(k => `<button data-tab="${k}" class="${S.tab === k ? 'on' : ''}"><span class="bi">${TAB_ICON[k]}</span><span>${k === 'overview' ? 'Home' : esc(tabLabel(k))}</span></button>`).join('')}
      <button id="more" class="${BNAV.includes(S.tab) ? '' : 'on'}"><span class="bi">${BNAV.includes(S.tab) ? '☰' : TAB_ICON[S.tab]}</span><span>${BNAV.includes(S.tab) ? 'More' : esc(tabLabel(S.tab))}</span></button>
    </nav>
    <footer>Data from Sleeper's public API · ${S.week ? `through week ${S.week}` : 'pre-season'} · updated ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</footer>`;
  afterRender();
}

function jumpChips() {
  const view = $('#view'); if (!view) return;
  view.querySelector('.jump')?.remove();
  // each card's own heading, plus section headings like the Awards groups
  const cards = [];
  for (const h of view.querySelectorAll('.card h2, h3.sect')) {
    const box = h.matches('h3.sect') ? h : h.closest('.card');
    if (!box || box.parentElement.closest('.card') || cards.some(c => c.box === box)) continue;
    cards.push({ box, label: h.textContent.replace(/^record book · /i, '').trim() });
  }
  if (cards.length < 4) return;
  cards.forEach((c, i) => { c.box.id ||= `sec-${S.tab}-${i}`; c.box.classList.add('jtarget'); c.id = c.box.id; });
  const lab = c => c.label;
  const nav = document.createElement('nav');
  nav.className = 'jump';
  nav.innerHTML = cards.map(c => `<button data-jump="${c.id}">${esc(lab(c))}</button>`).join('');
  view.prepend(nav);
  spyChips();
}
// light up the chip for the section on screen
function spyChips() {
  const nav = document.querySelector('.jump'); if (!nav) return;
  const btns = [...nav.querySelectorAll('button')];
  let cur = btns[0];
  for (const b of btns) { const t = document.getElementById(b.dataset.jump); if (t && t.getBoundingClientRect().top < 120) cur = b; }
  if (cur && !cur.classList.contains('on')) {
    btns.forEach(b => b.classList.toggle('on', b === cur));
    nav.scrollTo({ left: cur.offsetLeft - 12, behavior: 'smooth' });
  }
}
let spyRaf = 0;
window.addEventListener('scroll', () => { if (!spyRaf) spyRaf = requestAnimationFrame(() => { spyRaf = 0; spyChips(); }); }, { passive: true });

function afterRender() {
  bindOh();
  try { document.querySelector('.tabs .on')?.scrollIntoView({ inline: 'center', block: 'nearest' }); } catch { /* older browsers */ }
  jumpChips();
  if (!S.scrollTo) return;
  const el = document.getElementById(S.scrollTo);
  if (!el) return; // trade data may still be loading; try again on the next render
  S.scrollTo = null;
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  el.classList.add('flash');
}

function renderTab() {
  try {
    switch (S.tab) {
      case 'divisions': return viewDivisions();
      case 'awards': return viewAwards();
      case 'taxi': return viewTaxi();
      case 'power': return viewPower();
      case 'teams': return viewTeams();
      case 'trades': return viewTrades();
      case 'moves': return viewMoves();
      case 'picks': return viewPicks();
      case 'class': return viewDraftClass();
      case 'rivals': return viewRivals();
      case 'history': return viewHistory();
      default: return viewOverview();
    }
  } catch (e) {
    console.error(e);
    return `<div class="card empty">Something went wrong drawing this tab: ${esc(e.message)}</div>`;
  }
}

// ---------- Overview ----------
// Overview changes with the calendar: matchups and the playoff race in the regular season,
// the bracket during the playoffs, and the champion once it's over.
function seasonPhase() {
  const final = (S.bracket || []).find(m => m.p === 1);
  if (final?.w) return 'done';
  if (S.week > S.rsEnd && (S.bracket || []).length) return 'playoffs';
  if (S.week === 0) return 'pre';
  return 'regular';
}

function viewOverview() {
  const phase = seasonPhase();
  const head = phase === 'done' ? championBanner() + bracketCard() : phase === 'playoffs' ? bracketCard() + oddsCard() : '';
  return `
    ${head}
    ${phase !== 'regular' ? oddsHistoryCard() : ''}
    <section class="grid-main">
      <div class="col">
        ${matchupsCard()}
        ${phase === 'regular' && S.doneWeeks.length ? oddsCard() : ''}
        ${standingsCard()}
      </div>
      <div class="col side">
        ${topPerformersCard()}
        ${tradeWatchCard()}
        ${recentMovesCard()}
      </div>
    </section>
    ${phase === 'regular' ? oddsHistoryCard() : ''}
    ${heatmapCard()}`;
}

function championBanner() {
  const f = S.bracket.find(m => m.p === 1);
  const t = S.byRid[f.w], ru = S.byRid[f.l];
  if (!t) return '';
  return `<div class="champ-banner">
    <div class="cb-trophy">🏆</div>
    <div><div class="muted xs">${esc(S.league.season)} champion</div><h2>${esc(t.name)}</h2>
    <div class="muted">${esc(t.owner)} · ${rec(t)} · beat ${esc(ru?.name || '')} in the final</div></div>
    ${teamAvatar(t, 'xl')}
  </div>`;
}

function bracketCard() {
  const B = S.bracket || [];
  if (!B.length) return '';
  const type = S.league.settings?.playoff_round_type || 0;
  const maxR = Math.max(...B.map(m => m.r));
  const weeksFor = r => type === 2 ? [S.rsEnd + 2 * r - 1, S.rsEnd + 2 * r] : type === 1 && r === maxR ? [S.rsEnd + r, S.rsEnd + r + 1] : [S.rsEnd + r];
  const scoreOf = (rid, r) => { let sc = 0, any = false; for (const w of weeksFor(r)) { const m = (S.matchups[w] || []).find(x => x.roster_id === rid); if (m) { sc += m.points || 0; any = any || (m.points || 0) > 0; } } return any ? sc : null; };
  const stateOf = m => m.w ? 'final' : weeksFor(m.r).includes(S.week) ? 'live' : weeksFor(m.r)[0] > S.week ? 'upcoming' : 'final';
  const seedOf = rid => S.byRid[rid]?.seed;
  const byId = id => B.find(x => x.m === id);
  // Sleeper leaves some next-round slots empty until games finish; infer which game feeds them from the seeding
  const r1 = B.filter(m => m.r === 1 && !m.p);
  const minSeed = m => Math.min(...[m.t1, m.t2].filter(Boolean).map(r => seedOf(r) || 99));
  const open = B.filter(m => m.r === 2 && !m.p && (m.t1 || m.t2) && !(m.t1 && m.t2) && !m.t1_from && !m.t2_from);
  const feed = {};
  const r1s = [...r1].sort((a, b) => minSeed(b) - minSeed(a));
  [...open].sort((a, b) => minSeed(a) - minSeed(b)).forEach((m, i) => { if (r1s[i]) feed[m.m] = r1s[i].m; });
  const short = id => {
    const x = byId(id); if (!x) return 'TBD';
    if (x.t1 && x.t2) return `#${seedOf(x.t1)} vs #${seedOf(x.t2)}`;
    const known = x.t1 || x.t2;
    const game = x.r === maxR - 1 ? 'semifinal' : 'game';
    return known ? `${S.byRid[known]?.name || 'Team ' + known}'s ${game}` : `game ${x.m}`;
  };
  const slot = (m, side) => {
    const other = side === 1 ? 2 : 1;
    let rid = m['t' + side], label = '';
    const from = m[`t${side}_from`];
    if (!rid && from) { const src = byId(from.w || from.l); rid = from.w ? src?.w : src?.l; label = `${from.w ? 'Winner' : 'Loser'} of ${short(from.w || from.l)}`; }
    else if (!rid && feed[m.m] && m['t' + other]) { rid = byId(feed[m.m])?.w; label = `Winner of ${short(feed[m.m])}`; }
    else if (!rid) label = m.p === 5 ? 'Loser of a round 1 game' : 'TBD';
    return { rid, label };
  };
  const st = m => stateOf(m);
  const team = (m, side) => {
    const { rid, label } = slot(m, side);
    if (!rid) return `<div class="bt tbd"><span class="bseed"></span><span class="muted">${esc(label)}</span></div>`;
    const t = S.byRid[rid], sc = st(m) === 'upcoming' ? null : scoreOf(rid, m.r);
    const won = m.w === rid, lost = m.l === rid;
    return `<button class="bt ${won ? 'won' : ''} ${lost ? 'lost' : ''}" data-team="${rid}">
      <span class="bseed">${t.seed}</span>${teamAvatar(t, 'sm')}<span class="bname">${esc(t.name)}</span>
      <span class="bscore">${sc == null ? '' : fmt(sc, 1)}</span></button>`;
  };
  const roundName = r => r === maxR ? 'Championship' : r === maxR - 1 ? 'Semifinals' : r === 1 && S.byes ? 'Wild card' : `Round ${r}`;
  const pLabel = p => p === 1 ? '🏆 Final' : p === 3 ? '🥉 3rd place' : p ? `${ordinalPlace(p)} place` : '';
  const ordinalPlace = p => p + (['th', 'st', 'nd', 'rd'][(p % 100 - 20) % 10] || ['th', 'st', 'nd', 'rd'][p % 100] || 'th');
  const match = m => {
    const s0 = st(m);
    const live = s0 === 'live' && (scoreOf(m.t1, m.r) || scoreOf(m.t2, m.r));
    return `<div class="bm ${m.p && m.p !== 1 ? 'place' : ''} ${m.p === 1 ? 'final' : ''}">
      <div class="bm-h"><span>${pLabel(m.p) || `Game ${m.m}`}</span><span class="bstate ${s0}">${s0 === 'live' ? (live ? '● Live' : 'This week') : s0 === 'final' ? 'Final' : `Week ${weeksFor(m.r).join('–')}`}</span></div>
      ${team(m, 1)}${team(m, 2)}
    </div>`;
  };
  const byes = S.teams.filter(t => t.seed <= S.byes).sort((a, b) => a.seed - b.seed);
  const cols = range(1, maxR).map(r => {
    const ms = B.filter(m => m.r === r).sort((a, b) => (a.p ? 1 : 0) - (b.p ? 1 : 0) || (a.p || 0) - (b.p || 0) || a.m - b.m);
    const main = ms.filter(m => !m.p || m.p === 1), place = ms.filter(m => m.p && m.p !== 1);
    return `<div class="bcol">
      <div class="bcol-h">${roundName(r)}<span class="muted xs">Week ${weeksFor(r).join('–')}</span></div>
      <div class="bcol-body">
      ${r === 1 ? byes.map(t => `<div class="bm bye"><div class="bm-h"><span>Bye</span></div><button class="bt" data-team="${t.rid}"><span class="bseed">${t.seed}</span>${teamAvatar(t, 'sm')}<span class="bname">${esc(t.name)}</span></button></div>`).join('') : ''}
      ${main.map(match).join('')}
      ${place.length ? `<div class="bplace">${place.map(match).join('')}</div>` : ''}
      </div>
    </div>`;
  }).join('');
  const phase = seasonPhase();
  return `<div class="card bracket-card">
    <div class="card-h"><h2>${phase === 'done' ? 'Final bracket' : 'Playoff bracket'}</h2><span class="muted xs">${S.playoffTeams} teams${S.byes ? ` · top ${S.byes} seeds get byes` : ''} · tap a team to see its roster</span></div>
    <div class="bracket">${cols}</div>
  </div>`;
}

function playoffRaceCard() {
  const P = S.playoffTeams, rows = [...S.teams].sort((a, b) => a.seed - b.seed);
  const cut = rows[P - 1], left = S.rsEnd - Math.max(0, ...S.doneWeeks);
  const gb = t => ((cut.w - t.w) + (t.l - cut.l)) / 2;
  return `<div class="card">
    <div class="card-h"><h2>Playoff race</h2><span class="muted xs">${left > 0 ? `${left} week${left === 1 ? '' : 's'} left in the regular season` : 'Final week of the regular season'}</span></div>
    <div class="race">${rows.slice(0, Math.min(rows.length, P + 3)).map(t => `<div class="race-row ${t.seed === P ? 'cut' : ''} ${t.seed > P ? 'out' : ''}">
      <span class="seed ${t.seed <= P ? 'in' : ''}">${t.seed}</span>${teamTag(t.rid)}${t.divWinner ? '<span class="badge crown">👑</span>' : ''}
      <span class="b">${rec(t)}</span><span class="muted xs">${t.seed <= P ? (t.seed <= S.byes ? 'Bye spot' : 'In') : `${gb(t) % 1 ? gb(t).toFixed(1) : gb(t)} GB`}</span>
    </div>`).join('')}</div>
  </div>`;
}

// ---------- playoff odds: simulate the rest of the season thousands of times ----------
// Each team's weekly score is drawn from a bell curve around its season average, pulled toward the
// league average early in the year (so two hot weeks don't make anyone a lock). Records, the
// median game, division winners, seeding and the bracket all follow the league's own settings.
function mulberry(seed) {
  return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
function gauss(r) { let u = 0; while (!u) u = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r()); }
function weekPairs(list) {
  const g = {};
  for (const m of list || []) if (m.matchup_id != null) (g[m.matchup_id] ||= []).push(m.roster_id);
  return Object.values(g).filter(x => x.length === 2);
}
function seedOrder(n) { let o = [1]; while (o.length < n) { const m = o.length * 2 + 1; o = o.flatMap(s => [s, m - s]); } return o; }

// ---------- team strength: recent form + roster + Sleeper projections ----------
const LINEUP_ELIG = { QB: ['QB'], RB: ['RB'], WR: ['WR'], TE: ['TE'], K: ['K'], DEF: ['DEF'], FLEX: ['RB', 'WR', 'TE'], WRRB_FLEX: ['RB', 'WR'], REC_FLEX: ['WR', 'TE'], SUPER_FLEX: ['QB', 'RB', 'WR', 'TE'] };
// points from the best lineup a roster could set, given a value per player
function bestLineup(pids, val) {
  const slots = (S.league.roster_positions || []).filter(x => LINEUP_ELIG[x]).sort((a, b) => LINEUP_ELIG[a].length - LINEUP_ELIG[b].length);
  const pool = [...new Set(pids)].map(p => ({ p, pos: P(p).pos, v: val(p) || 0 })).sort((a, b) => b.v - a.v);
  const used = new Set(); let tot = 0;
  for (const x of slots) { const c = pool.find(q => !used.has(q.p) && LINEUP_ELIG[x].includes(q.pos)); if (c) { used.add(c.p); tot += c.v; } }
  return tot;
}
// each player's points per game through week w (weeks he scored; byes and DNPs left out), leaning on last season early on
function ppgThrough(w) {
  S.ppgCache ||= {};
  if (S.ppgCache[w]) return S.ppgCache[w];
  const tot = {}, n = {};
  for (const wk of S.doneWeeks.filter(x => x <= w)) for (const m of S.matchups[wk] || []) for (const [pid, pts] of Object.entries(m.players_points || {})) {
    if (!pts) continue; tot[pid] = (tot[pid] || 0) + pts; n[pid] = (n[pid] || 0) + 1;
  }
  const prev = S.prevPPG || {}, out = {};
  for (const pid of new Set([...Object.keys(tot), ...Object.keys(prev)])) {
    const k = n[pid] || 0, pv = prev[pid];
    out[pid] = pv != null ? ((tot[pid] || 0) + pv * 3) / (k + 3) : k ? tot[pid] / k : 0;
  }
  return (S.ppgCache[w] = out);
}
// who a team could start as of week w: the roster that week, or today's for the latest week
function rosterAt(rid, w) {
  const latest = w >= Math.max(0, ...S.doneWeeks);
  if (latest || !w) {
    if (latest) { const t = S.byRid[rid]; return t ? t.players.filter(p => !t.taxi.includes(p) && !t.reserve.includes(p)) : []; }
    return (S.matchups[1] || []).find(m => m.roster_id === rid)?.players || [];
  }
  return (S.matchups[w] || []).find(m => m.roster_id === rid)?.players || [];
}
function projPoints(stats, pos) {
  const sc = S.league.scoring_settings || {};
  let pts = 0;
  for (const [k, v] of Object.entries(sc)) if (v && typeof stats[k] === 'number') pts += stats[k] * v;
  if (pos === 'TE' && sc.bonus_rec_te && stats.bonus_rec_te == null) pts += (stats.rec || 0) * sc.bonus_rec_te;
  return pts;
}
// last season's points per game, and Sleeper projections for the weeks still to play
async function loadOddsInputs() {
  if (S.oddsInputsLoading) return;
  S.oddsInputsLoading = true;
  const jobs = [];
  const prevId = S.league.previous_league_id;
  if (prevId && prevId !== '0' && !S.prevPPG) jobs.push((async () => {
    const ms = await Promise.all(range(1, 17).map(w => getM(`/league/${prevId}/matchups/${w}`).catch(() => [])));
    const tot = {}, n = {}, teamPts = [];
    for (const list of ms) for (const m of list || []) {
      if ((m.points || 0) > 0) teamPts.push(m.points);
      for (const [pid, pts] of Object.entries(m.players_points || {})) if (pts) { tot[pid] = (tot[pid] || 0) + pts; n[pid] = (n[pid] || 0) + 1; }
    }
    S.prevPPG = Object.fromEntries(Object.keys(tot).map(p => [p, tot[p] / n[p]]));
  })());
  const P0 = S.playoffTeams, rounds = Math.ceil(Math.log2(P0 || 6));
  const last = S.rsEnd + rounds + ((S.league.settings?.playoff_round_type || 0) ? rounds : 0);
  const weeks = range(Math.max(1, S.week), last).filter(w => !S.doneWeeks.includes(w) && !(S.proj || {})[w]);
  if (weeks.length && S.inSeason !== undefined) jobs.push((async () => {
    const pos = ['QB', 'RB', 'WR', 'TE', 'K', 'DEF'].map(x => `position[]=${x}`).join('&');
    const got = await Promise.all(weeks.map(w => fetch(`https://api.sleeper.com/projections/nfl/${S.league.season}/${w}?season_type=regular&${pos}`).then(r => r.ok ? r.json() : []).catch(() => [])));
    S.proj ||= {};
    weeks.forEach((w, i) => { const m = {}; for (const x of got[i] || []) if (x?.player_id && x.stats) m[x.player_id] = projPoints(x.stats, P(x.player_id).pos); if (Object.keys(m).length) S.proj[w] = m; });
  })());
  await Promise.all(jobs).catch(e => console.warn('odds inputs', e));
  S.oddsInputsLoaded = true;
  S.ppgCache = {}; S.odds = null; S.oddsTrend = null;
  if (['overview', 'power'].includes(S.tab) && !document.querySelector('.pmodal,.sheet') && $('#drawer')?.hidden !== false) { const y = scrollY; render(); scrollTo(0, y); }
}

function simulateOdds(asOf, sims, useBracket = true) {
  const st = S.league.settings || {};
  const rids = S.teams.map(t => t.rid), div = Object.fromEntries(S.teams.map(t => [t.rid, t.div || 0]));
  const P = S.playoffTeams, N = 2 ** Math.ceil(Math.log2(P)), byes = N - P;
  const reseed = st.playoff_seed_type === 1;
  const type = st.playoff_round_type || 0, rounds = Math.log2(N);
  const wpr = r => type === 2 ? 2 : type === 1 && r === rounds ? 2 : 1;
  const median = S.hasMedian;

  // records and scores through `asOf`
  const base = {}; rids.forEach(r => { base[r] = { w: 0, l: 0, t: 0, pf: 0, sc: [] }; });
  for (const w of S.doneWeeks.filter(x => x <= asOf)) {
    const list = S.matchups[w] || [], pts = Object.fromEntries(list.map(m => [m.roster_id, m.points || 0]));
    for (const [a, b] of weekPairs(list)) {
      if (!base[a] || !base[b]) continue;
      if (pts[a] > pts[b]) { base[a].w++; base[b].l++; } else if (pts[a] < pts[b]) { base[b].w++; base[a].l++; } else { base[a].t++; base[b].t++; }
    }
    if (median) medianGame(base, pts);
    for (const [r, p] of Object.entries(pts)) if (base[r]) { base[r].pf += p; base[r].sc.push(p); }
  }
  const all = rids.flatMap(r => base[r].sc);
  const lgMu = all.length ? avg(all) : 115;
  // week-to-week swing: needs at least two scores per team to mean anything
  const resid = rids.filter(r => base[r].sc.length >= 2).flatMap(r => { const m = avg(base[r].sc); return base[r].sc.map(x => x - m); });
  const lgSd = resid.length >= 24 ? Math.max(18, Math.sqrt(avg(resid.map(x => x * x)) * resid.length / Math.max(1, resid.length - rids.length))) : Math.max(25, lgMu * 0.2);
  // 1) recent form: every week counts, the latest ones most (a week loses ~15% of its weight each week back)
  const decay = 0.85;
  const form = {};
  for (const r of rids) {
    const sc = base[r].sc, k = sc.length;
    let sw = 0, sw2 = 0, sx = 0;
    sc.forEach((x, i) => { const wt = decay ** (k - 1 - i); sw += wt; sw2 += wt * wt; sx += wt * x; });
    form[r] = { mean: sw ? sx / sw : lgMu, n: sw ? (sw * sw) / sw2 : 0 };
  }
  // 2) roster strength: the best lineup from who's on the team, scaled to how the league actually scores
  const ppg = ppgThrough(asOf);
  const raw = Object.fromEntries(rids.map(r => [r, bestLineup(rosterAt(r, asOf), p => ppg[p])]));
  const rawAvg = avg(Object.values(raw).filter(Boolean));
  const roster = r => raw[r] && rawAvg ? raw[r] * (lgMu / rawAvg) : lgMu;
  // blend: the roster is worth K games of evidence; form takes over as the season goes
  const K = 4, model = {};
  for (const r of rids) {
    const sc = base[r].sc, n = sc.length, m = n ? avg(sc) : lgMu;
    const v = n > 1 ? avg(sc.map(x => (x - m) ** 2)) : lgSd ** 2;
    const prior = 0.75 * roster(r) + 0.25 * lgMu, f = form[r];
    model[r] = { mu: (f.n * f.mean + K * prior) / (f.n + K), sd: Math.max(18, Math.sqrt((n * v + K * lgSd ** 2) / (n + K))), unc: lgSd / Math.sqrt(f.n + K), roster: roster(r), form: f.mean };
  }
  // 3) Sleeper projections for the weeks still to play (live odds only; past weeks never peek ahead)
  const adj = {};
  const latestWeek = asOf >= Math.max(0, ...S.doneWeeks);
  if (useBracket && latestWeek && S.proj) for (const [wk, pm] of Object.entries(S.proj)) {
    const w = Number(wk); if (w <= asOf) continue;
    const proj = Object.fromEntries(rids.map(r => [r, bestLineup(rosterAt(r, asOf), p => pm[p])]));
    const pAvg = avg(Object.values(proj).filter(Boolean)), mAvg = avg(rids.map(r => model[r].mu));
    if (!pAvg) continue;
    adj[w] = Object.fromEntries(rids.map(r => [r, proj[r] ? 0.5 * (proj[r] * (mAvg / pAvg) - model[r].mu) : 0]));
  }
  const schedWeeks = range(asOf + 1, S.rsEnd);
  const schedule = schedWeeks.map(w => weekPairs((S.matchups[w] || []).length ? S.matchups[w] : S.future?.[w]));

  // once the regular season is over, play from the real bracket
  const inPlayoffs = useBracket && asOf >= S.rsEnd && (S.bracket || []).length;
  const known = {};
  let alive0 = null, current = null;
  if (inPlayoffs) {
    const main = S.bracket.filter(b => !b.p || b.p === 1);
    for (const b of main) if (b.w && b.t1 && b.t2) known[[b.t1, b.t2].sort().join('|')] = b.w;
    const out = new Set(main.filter(b => b.l).map(b => b.l));
    // Sleeper's bracket is the truth for who's in; fall back to our seeding only if it lists no one
    const inB = new Set(main.flatMap(b => [b.t1, b.t2]).filter(Boolean));
    if (inB.size < 2) S.teams.filter(t => t.seed <= P).forEach(t => inB.add(t.rid));
    alive0 = [...inB].filter(r => !out.has(r));
    current = main.filter(b => b.t1 && b.t2 && !b.w && alive0.includes(b.t1) && alive0.includes(b.t2)).map(b => [b.t1, b.t2]);
  }

  const R = mulberry(9001 + asOf * 31 + S.rsEnd);
  // each simulated season gets its own guess at every team's true strength
  let simMu = {};
  const draw = (r, w) => simMu[r] + (adj[w]?.[r] || 0) + model[r].sd * gauss(R);
  const play = (a, b, r) => {
    const k = known[[a, b].sort().join('|')];
    if (k) return k;
    let sa = 0, sb = 0;
    const w0 = S.rsEnd + 1 + (type === 2 ? (r - 1) * 2 : r - 1);
    for (let i = 0; i < wpr(r); i++) { sa += draw(a, w0 + i); sb += draw(b, w0 + i); }
    return sa >= sb ? a : b;
  };
  const C = {}; rids.forEach(r => { C[r] = { po: 0, bye: 0, div: 0, title: 0, final: 0, seed: 0 }; });
  const byRec = (x, y) => { const px = (x.w + x.t / 2) / Math.max(1, x.w + x.l + x.t), py = (y.w + y.t / 2) / Math.max(1, y.w + y.l + y.t); return py - px || y.pf - x.pf; };
  const divs = [...new Set(Object.values(div).filter(Boolean))];

  for (let s = 0; s < sims; s++) {
    for (const r of rids) simMu[r] = model[r].mu + model[r].unc * gauss(R);
    let seedOf = {};
    if (inPlayoffs) S.teams.forEach(t => { seedOf[t.rid] = t.seed; });
    else {
      const rec = {}; rids.forEach(r => { const b = base[r]; rec[r] = { rid: r, w: b.w, l: b.l, t: b.t, pf: b.pf }; });
      schedule.forEach((pairs, si) => {
        const pts = {}, wk = schedWeeks[si];
        for (const [a, b] of pairs) {
          if (!rec[a] || !rec[b]) continue;
          const pa = draw(a, wk), pb = draw(b, wk); pts[a] = pa; pts[b] = pb;
          rec[a].pf += pa; rec[b].pf += pb;
          if (pa > pb) { rec[a].w++; rec[b].l++; } else { rec[b].w++; rec[a].l++; }
        }
        if (median) medianGame(rec, pts);
      });
      const teams = Object.values(rec);
      let order;
      if (divs.length >= 2) {
        const winners = divs.map(d => teams.filter(x => div[x.rid] === d).sort(byRec)[0]).filter(Boolean);
        winners.forEach(x => { C[x.rid].div++; });
        const wset = new Set(winners.map(x => x.rid));
        order = [...winners.sort(byRec), ...teams.filter(x => !wset.has(x.rid)).sort(byRec)];
      } else order = teams.sort(byRec);
      order.forEach((x, i) => { seedOf[x.rid] = i + 1; C[x.rid].seed += i + 1; if (i < P) C[x.rid].po++; if (i < byes) C[x.rid].bye++; });
    }
    // the bracket
    let alive, r = 1, first = null;
    if (inPlayoffs) { alive = [...alive0]; first = current; r = rounds - Math.log2(Math.max(1, alive.length)) + 1; }
    else alive = rids.filter(x => seedOf[x] <= P);
    while (alive.length > 1) {
      let pairs = [], adv = [];
      const srt = [...alive].sort((x, y) => seedOf[x] - seedOf[y]);
      const size = 2 ** Math.ceil(Math.log2(srt.length));
      if (first && first.length) {
        pairs = first; first = null;
        const busy = new Set(pairs.flat()); adv = alive.filter(x => !busy.has(x));
      } else if (size !== srt.length || reseed) {
        // top seeds take the byes; the rest play best vs worst
        const nb = size - srt.length; adv = srt.slice(0, nb);
        const rest = srt.slice(nb);
        if (reseed || !nb) for (let i = 0; i < rest.length / 2; i++) pairs.push([rest[i], rest[rest.length - 1 - i]]);
        else {
          const order = seedOrder(size).map(k => k <= srt.length ? srt[k - 1] : null);
          for (let i = 0; i < order.length; i += 2) if (order[i] && order[i + 1]) pairs.push([order[i], order[i + 1]]);
        }
      } else {
        // fixed bracket: teams keep their spot in a standard 1 v 8, 4 v 5, 2 v 7, 3 v 6 layout
        const order = seedOrder(N), pos = x => order.indexOf(seedOf[x]);
        const byPos = [...alive].sort((x, y) => pos(x) - pos(y));
        for (let i = 0; i < byPos.length; i += 2) pairs.push([byPos[i], byPos[i + 1]]);
      }
      if (alive.length === 2) alive.forEach(x => { C[x].final++; });
      for (const [a, b] of pairs) adv.push(play(a, b, r));
      alive = adv; r++;
    }
    if (alive[0]) C[alive[0]].title++;
  }
  const out = {};
  for (const r of rids) {
    const c = C[r];
    out[r] = { po: inPlayoffs ? (alive0.includes(r) ? 1 : 0) : c.po / sims, bye: c.bye / sims, div: c.div / sims, title: c.title / sims, final: c.final / sims, seed: c.seed / sims, mu: model[r].mu, roster: model[r].roster, form: model[r].form };
  }
  return out;
}
function medianGame(rec, pts) {
  const v = Object.entries(pts).sort((a, b) => b[1] - a[1]);
  const half = Math.floor(v.length / 2);
  v.forEach(([r], i) => { if (!rec[r]) return; if (i < half) rec[r].w++; else rec[r].l++; });
}
function getOdds() {
  if (!S.oddsInputsLoaded) loadOddsInputs();
  if (S.odds) return S.odds;
  const asOf = Math.max(0, ...S.doneWeeks);
  return (S.odds = simulateOdds(asOf, 6000));
}
// odds as they stood after each week of the regular season
function getOddsTrend() {
  if (!S.oddsInputsLoaded) loadOddsInputs();
  if (S.oddsTrend) return S.oddsTrend;
  const last = Math.min(S.rsEnd, Math.max(0, ...S.doneWeeks));
  const weeks = range(0, last);
  return (S.oddsTrend = { weeks, by: weeks.map(w => simulateOdds(w, 1500, false)) });
}
// simulations can't prove a clinch, so the extremes read >99% and <1%
const oddsPct = x => x >= 0.995 ? '>99%' : x <= 0.005 ? '<1%' : `${Math.round(x * 100)}%`;
const oddsBar = (x, cls = '') => `<span class="obar ${cls}"><i style="width:${Math.round(x * 100)}%"></i></span>`;

function oddsCard() {
  const o = getOdds(), phase = seasonPhase();
  if (phase === 'playoffs') {
    const alive = S.teams.filter(t => o[t.rid].title > 0 || o[t.rid].final > 0).sort((a, b) => o[b.rid].title - o[a.rid].title);
    if (!alive.length) return '';
    return `<div class="card">
      <div class="card-h"><h2>Championship odds</h2><span class="muted xs">6,000 simulated playoffs</span></div>
      <div class="odds">${alive.map(t => `<div class="orow p2">
        <span class="seed in">${t.seed}</span>${teamTag(t.rid)}
        <span class="ocell"><b>${oddsPct(o[t.rid].title)}</b>${oddsBar(o[t.rid].title, 'gold')}<span class="muted xs">title</span></span>
        <span class="ocell"><b>${oddsPct(o[t.rid].final)}</b>${oddsBar(o[t.rid].final)}<span class="muted xs">final</span></span>
      </div>`).join('')}</div>
      <p class="muted xs note">Each team's strength blends three things: recent form (the last few weeks count most), the best lineup its current roster can field, and Sleeper's projections for the lineup it has this week. Games already final count as played.</p>
    </div>`;
  }
  if (phase !== 'regular' || !S.doneWeeks.length) return '';
  const P = S.playoffTeams, rows = [...S.teams].sort((a, b) => o[b.rid].po - o[a.rid].po || a.seed - b.seed);
  const left = S.rsEnd - Math.max(0, ...S.doneWeeks);
  return `<div class="card">
    <div class="card-h"><h2>Playoff odds</h2><span class="muted xs">${left} week${left === 1 ? '' : 's'} left · 6,000 simulated seasons</span></div>
    <div class="odds">
      <div class="orow ohead"><span></span><span class="muted xs">Team</span><span class="muted xs">Playoffs</span><span class="muted xs">${S.byes ? 'Bye' : S.divisions.length ? 'Division' : 'Avg seed'}</span><span class="muted xs">Title</span></div>
      ${rows.map(t => { const x = o[t.rid]; return `<div class="orow ${x.po >= 0.995 ? 'lock' : x.po <= 0.005 ? 'gone' : ''}">
        <span class="seed ${t.seed <= P ? 'in' : ''}">${t.seed}</span>
        <span class="otm">${teamTag(t.rid)}<span class="muted xs">${rec(t)} · avg seed ${x.seed.toFixed(1)}</span></span>
        <span class="ocell"><b>${oddsPct(x.po)}</b>${oddsBar(x.po)}</span>
        <span class="ocell"><b>${oddsPct(S.byes ? x.bye : S.divisions.length ? x.div : 0)}</b>${oddsBar(S.byes ? x.bye : x.div, 'blue')}</span>
        <span class="ocell"><b>${oddsPct(x.title)}</b>${oddsBar(x.title, 'gold')}</span>
      </div>`; }).join('')}
    </div>
    <p class="muted xs note">Each sim plays out the remaining schedule, including the median game, then seeds division winners first, like Sleeper does. Team strength blends recent form (the last few weeks count most), the best lineup the current roster can field, and Sleeper's projections for each remaining week, so trades, byes and injuries show up right away.</p>
  </div>`;
}

// how every team's odds moved, week by week
function oddsTrendCard() {
  if (!S.doneWeeks.length || seasonPhase() === 'pre') return '';
  const T = getOddsTrend();
  if (T.weeks.length < 3) return '';
  const rows = S.teams.map(t => {
    const v = T.by.map(o => o[t.rid].po);
    let swing = { d: 0 };
    for (let i = 1; i < v.length; i++) { const d = v[i] - v[i - 1]; if (Math.abs(d) > Math.abs(swing.d)) swing = { d, w: T.weeks[i] }; }
    return { t, v, swing, end: v[v.length - 1], peak: Math.max(...v), low: Math.min(...v) };
  }).sort((a, b) => b.end - a.end || a.t.seed - b.t.seed);
  const W = 150, H = 34;
  const spark = v => {
    const x = i => (i / (v.length - 1)) * W, y = p => H - 2 - p * (H - 4);
    const d = v.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p).toFixed(1)}`).join('');
    const end = v[v.length - 1];
    return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true"><line x1="0" x2="${W}" y1="${y(0.5)}" y2="${y(0.5)}" class="mid"/><path d="${d}" class="${end >= 0.5 ? 'up' : 'down'}"/><circle cx="${x(v.length - 1)}" cy="${y(end)}" r="2.6" class="${end >= 0.5 ? 'up' : 'down'}"/></svg>`;
  };
  const climb = [...rows].sort((a, b) => (b.end - b.low) - (a.end - a.low))[0];
  const fall = [...rows].sort((a, b) => (b.peak - b.end) - (a.peak - a.end))[0];
  const swingWk = [...rows].sort((a, b) => Math.abs(b.swing.d) - Math.abs(a.swing.d))[0];
  const lastW = T.weeks[T.weeks.length - 1];
  return `<div class="card">
    <div class="card-h"><h2>Playoff odds over the season</h2><span class="muted xs">Week 0 to week ${lastW} · each point is the odds after that week's games</span></div>
    <section class="callouts tight">
      ${climb && climb.end - climb.low > 0.15 ? callout('🧗 Biggest climb', climb.t, `${oddsPct(climb.low)} at the low → ${oddsPct(climb.end)}`) : ''}
      ${fall && fall.peak - fall.end > 0.15 ? callout('🪂 Biggest collapse', fall.t, `${oddsPct(fall.peak)} at the peak → ${oddsPct(fall.end)}`) : ''}
      ${swingWk && Math.abs(swingWk.swing.d) > 0.1 ? callout('🎢 Wildest week', swingWk.t, `${swingWk.swing.d > 0 ? '+' : ''}${Math.round(swingWk.swing.d * 100)} points in week ${swingWk.swing.w}`) : ''}
    </section>
    <div class="otrend">${rows.map(r => `<div class="otr">${teamTag(r.t.rid)}${spark(r.v)}<b class="${r.end >= 0.5 ? 'up' : 'down'}">${oddsPct(r.end)}</b></div>`).join('')}</div>
  </div>`;
}

// ---------- playoff odds history chart (Overview) ----------
const OH_COLORS = ['#338ced', '#e76624', '#00a888']; // validated on the dark card surface, all pairs
// more than three teams: colors repeat with a different line style, so each pick stays unique
const OH_DASH = ['', '7 5', '2 4', '10 4 2 4'];
const ohStyle = c => ({ color: OH_COLORS[c % 3], dash: OH_DASH[Math.floor(c / 3) % OH_DASH.length] });
const ohSwatch = c => { const st = ohStyle(c); return `<svg class="ohsw" viewBox="0 0 22 10" aria-hidden="true"><line x1="1" x2="21" y1="5" y2="5" stroke="${st.color}" stroke-width="2.5" stroke-linecap="round" ${st.dash ? `stroke-dasharray="${st.dash}"` : ''}/></svg>`; };
function ohDefaultSel(rows) {
  const climb = [...rows].sort((a, b) => (b.end - b.low) - (a.end - a.low))[0];
  const fall = [...rows].sort((a, b) => (b.peak - b.end) - (a.peak - a.end))[0];
  const wild = [...rows].sort((a, b) => b.maxSwing - a.maxSwing)[0];
  const out = [];
  for (const r of [climb, fall, wild, ...rows]) if (r && !out.includes(r.t.rid)) out.push(r.t.rid);
  return out.slice(0, 3);
}
function oddsHistoryCard() {
  if (!S.doneWeeks.length || seasonPhase() === 'pre') return '';
  const T = getOddsTrend();
  if (T.weeks.length < 3) return '';
  const rows = S.teams.map(t => {
    const v = T.by.map(o => o[t.rid].po);
    let maxSwing = 0; for (let i = 1; i < v.length; i++) maxSwing = Math.max(maxSwing, Math.abs(v[i] - v[i - 1]));
    return { t, v, end: v[v.length - 1], peak: Math.max(...v), low: Math.min(...v), maxSwing };
  });
  if (!S.ohSel || !S.ohSel.every(s => S.byRid[s.rid]) || S.ohSel.some(s => s.c == null)) S.ohSel = ohDefaultSel(rows).map((rid, i) => ({ rid, c: i }));
  const sel = S.ohSel, slotOf = rid => sel.find(s => s.rid === rid)?.c, colorOf = rid => { const c = slotOf(rid); return c == null ? null : ohStyle(c).color; };
  const vw = Math.max(320, Math.min(1180, ($('#view')?.clientWidth || innerWidth) - 40));
  const phone = vw < 560;
  const W = vw, H = phone ? 240 : 300, padL = 42, padR = sel.length > 6 ? 18 : phone ? 104 : 140, padT = 12, padB = 26;
  const iw = W - padL - padR, ih = H - padT - padB, n = T.weeks.length;
  const x = i => padL + (i / (n - 1)) * iw, y = p => padT + (1 - p) * ih;
  const path = v => v.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p).toFixed(1)}`).join('');
  const grid = [0, 0.25, 0.5, 0.75, 1].map(p => `<line x1="${padL}" x2="${padL + iw}" y1="${y(p)}" y2="${y(p)}" class="${p === 0.5 ? 'g50' : 'g'}"/><text x="${padL - 6}" y="${y(p) + 4}" class="ax" text-anchor="end">${p * 100}%</text>`).join('');
  const step = phone ? 3 : 1;
  const xl = T.weeks.map((w, i) => (i % step && i !== n - 1) || (i !== n - 1 && n - 1 - i < step && i % step === 0 && phone) ? '' : `<text x="${x(i)}" y="${H - 8}" class="ax" text-anchor="middle">${w === 0 ? 'Start' : 'W' + w}</text>`).join('');
  const gray = rows.filter(r => !colorOf(r.t.rid)).map(r => `<path d="${path(r.v)}" class="ohl dim"/>`).join('');
  // highlighted lines with direct end labels, nudged apart so they don't collide
  const hl = sel.map(s => rows.find(r => r.t.rid === s.rid)).filter(Boolean);
  const labY = hl.map(r => ({ r, y: y(r.end) })).sort((a, b) => a.y - b.y);
  for (let i = 1; i < labY.length; i++) if (labY[i].y - labY[i - 1].y < 15) labY[i].y = labY[i - 1].y + 15;
  // keep the stack inside the plot: if it runs off the bottom, push it back up
  const maxY = padT + ih - 2;
  for (let i = labY.length - 1; i >= 0; i--) { const cap = i === labY.length - 1 ? maxY : labY[i + 1].y - 15; if (labY[i].y > cap) labY[i].y = cap; }
  const lines = hl.map(r => `<path d="${path(r.v)}" class="ohl" style="stroke:${colorOf(r.t.rid)}" ${ohStyle(slotOf(r.t.rid)).dash ? `stroke-dasharray="${ohStyle(slotOf(r.t.rid)).dash}"` : ''}/><circle cx="${x(n - 1)}" cy="${y(r.end)}" r="4" class="ohdot" style="fill:${colorOf(r.t.rid)}"/>`).join('');
  const labels = labY.length > 6 ? '' : labY.map(({ r, y: ly }) => `<text x="${x(n - 1) + 9}" y="${ly + 4}" class="ohlab">${esc(r.t.name.length > (phone ? 8 : 15) ? r.t.name.slice(0, phone ? 7 : 14) + '…' : r.t.name)} <tspan class="ohv">${oddsPct(r.end)}</tspan></text>`).join('');
  const chips = [...rows].sort((a, b) => b.end - a.end || a.t.seed - b.t.seed).map(r => {
    const c = colorOf(r.t.rid);
    return `<button class="ohchip ${c ? 'on' : ''}" data-oh="${r.t.rid}" aria-pressed="${c ? 'true' : 'false'}">${c ? ohSwatch(slotOf(r.t.rid)) : '<i class="off"></i>'}${esc(r.t.name)}</button>`;
  }).join('');
  S.ohRows = rows; S.ohGeom = { padL, iw, n, weeks: T.weeks };
  const lastW = T.weeks[n - 1];
  return `<div class="card" id="oddsHistory">
    <div class="card-h"><h2>Playoff odds, week by week</h2><span class="muted xs">Re-simulated after each week using only what was known then: form so far and that week's rosters · tap teams below to add or remove them</span></div>
    <div class="ohchart" style="height:${H}px">
      <svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Playoff odds for every team from the start of the season to week ${lastW}">
        ${grid}${xl}${gray}${lines}${labels}
        <line class="ohx" x1="0" x2="0" y1="${padT}" y2="${padT + ih}" style="display:none"/>
      </svg>
      <div class="ohtip" hidden></div>
    </div>
    <div class="ohchips">${chips}<span class="ohbtns"><button class="link" data-ohall="1">All</button><button class="link" data-ohall="0">Clear</button></span></div>
    <details class="ohtable"><summary class="muted xs">Show as a table</summary>
      <div class="table-wrap"><table class="tbl compact"><thead><tr><th class="l">Team</th>${T.weeks.map(w => `<th>${w === 0 ? 'Start' : 'W' + w}</th>`).join('')}</tr></thead>
      <tbody>${[...rows].sort((a, b) => b.end - a.end).map(r => `<tr><td class="l">${teamTag(r.t.rid)}</td>${r.v.map(p => `<td>${oddsPct(p)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
    </details>
  </div>`;
}
function ohHover(e) {
  const box = e.currentTarget, svg = box.querySelector('svg'), tip = box.querySelector('.ohtip'), g = S.ohGeom;
  if (!svg || !g || !S.ohRows) return;
  const rect = svg.getBoundingClientRect(), px = e.clientX - rect.left;
  const i = Math.max(0, Math.min(g.n - 1, Math.round((px - g.padL) / g.iw * (g.n - 1))));
  const xx = g.padL + (i / (g.n - 1)) * g.iw;
  const ln = svg.querySelector('.ohx'); ln.setAttribute('x1', xx); ln.setAttribute('x2', xx); ln.style.display = '';
  const w = g.weeks[i];
  const list = [...S.ohRows].sort((a, b) => b.v[i] - a.v[i]);
  const slot = rid => S.ohSel.find(x => x.rid === rid)?.c;
  tip.innerHTML = `<div class="ohtip-h">${w === 0 ? 'Before week 1' : `After week ${w}`}</div>${list.map(r => `<div class="ohtip-r ${slot(r.t.rid) != null ? 'hl' : ''}">${slot(r.t.rid) != null ? ohSwatch(slot(r.t.rid)) : '<i></i>'}<span>${esc(r.t.name)}</span><b>${oddsPct(r.v[i])}</b></div>`).join('')}`;
  tip.hidden = false;
  const left = xx + 14 + 200 > rect.width ? xx - 214 : xx + 14;
  tip.style.left = Math.max(0, left) + 'px';
}
function ohLeave(e) { const b = e.currentTarget; b.querySelector('.ohtip').hidden = true; const l = b.querySelector('.ohx'); if (l) l.style.display = 'none'; }
function ohToggle(rid) {
  const sel = S.ohSel || [];
  const i = sel.findIndex(s => s.rid === rid);
  if (i >= 0) sel.splice(i, 1);
  else {
    const used = sel.map(s => s.c); let c = 0; while (used.includes(c)) c++;
    sel.push({ rid, c });
  }
  S.ohSel = sel;
  const card = $('#oddsHistory'); if (card) { card.outerHTML = oddsHistoryCard(); bindOh(); }
}
function ohAll(on) {
  S.ohSel = on ? [...(S.ohRows || [])].sort((a, b) => b.end - a.end).map((r, i) => ({ rid: r.t.rid, c: i })) : [];
  const card = $('#oddsHistory'); if (card) { card.outerHTML = oddsHistoryCard(); bindOh(); }
}
function bindOh() {
  const box = document.querySelector('#oddsHistory .ohchart'); if (!box || box.dataset.bound) return;
  box.dataset.bound = '1';
  box.addEventListener('pointermove', ohHover);
  box.addEventListener('pointerdown', ohHover);
  box.addEventListener('pointerleave', ohLeave);
}
let ohResize = 0;
window.addEventListener('resize', () => { clearTimeout(ohResize); ohResize = setTimeout(() => { const c = $('#oddsHistory'); if (c) { c.outerHTML = oddsHistoryCard(); bindOh(); } }, 200); });

function matchupsCard() {
  if (!S.week) return `<div class="card"><h2>Matchups</h2><p class="empty">The season hasn't started yet. Matchups show up here from week 1.</p></div>`;
  const rows = S.matchups[S.week] || [];
  const groups = {};
  for (const m of rows) if (m.matchup_id != null) (groups[m.matchup_id] ||= []).push(m);
  const grouped = Object.values(groups).filter(g => g.length === 2);
  let pairs = grouped;
  if (S.week > S.rsEnd) {
    const po = playoffPairs(rows);
    if (po.length) {
      const used = new Set(po.flatMap(([a, b]) => [a.roster_id, b.roster_id]));
      pairs = [...po, ...grouped.filter(([a, b]) => !used.has(a.roster_id) && !used.has(b.roster_id)).map(([a, b]) => [a, b, 'Consolation'])];
    }
  }
  if (!pairs.length) return `<div class="card"><h2>Week ${S.week} matchups</h2><p class="empty">No matchups this week.</p></div>`;
  const started = rows.some(m => (m.points || 0) > 0);
  const live = S.inSeason && !S.doneWeeks.includes(S.week);
  const inBracket = seasonPhase() !== 'regular' && seasonPhase() !== 'pre';
  if (inBracket) pairs = pairs.filter(p => p[2] === 'Consolation' || !p[2]);
  if (inBracket && !pairs.length) return '';
  return `<div class="card">
    <div class="card-h"><h2>${inBracket ? `Week ${S.week}: consolation games` : `Week ${S.week} matchups`}</h2>${live ? (started ? '<span class="pill live on">Live · updates every minute</span>' : '<span class="pill">Not started yet · scores go live at kickoff</span>') : ''}</div>
    <div class="matchups">${pairs.map(([a, b, label]) => matchupTile(a, b, label)).join('')}</div>
  </div>`;
}

function topStarter(m) {
  const pts = m.starters_points || [];
  let best = -1, bi = -1;
  (m.starters || []).forEach((pid, i) => { if (pid !== '0' && (pts[i] ?? 0) > best) { best = pts[i] ?? 0; bi = i; } });
  return bi >= 0 && best > 0 ? `${esc(P(m.starters[bi]).n)} ${fmt(best, 1)}` : '';
}

// Sleeper doesn't always set matchup_id in playoff weeks, so pair teams from the winners bracket
function playoffPairs(rows) {
  if (!S.bracket.length) return [];
  const type = S.league.settings?.playoff_round_type || 0; // 0: 1 week/round, 1: 2-week final, 2: 2 weeks/round
  const off = S.week - S.rsEnd;
  const maxR = Math.max(...S.bracket.map(m => m.r));
  const r = Math.min(type === 2 ? Math.ceil(off / 2) : off, maxR);
  const byRid = Object.fromEntries(rows.map(m => [m.roster_id, m]));
  const name = p => p === 1 ? '🏆 Championship' : p === 3 ? '🥉 3rd place' : p ? `${p}th place` : (r === maxR ? '' : `Round ${r}`);
  return S.bracket.filter(m => m.r === r && byRid[m.t1] && byRid[m.t2]).sort((a, b) => (a.p || 99) - (b.p || 99))
    .map(m => [byRid[m.t1], byRid[m.t2], name(m.p)]);
}

function matchupTile(a, b, label = '') {
  const pa = a.points || 0, pb = b.points || 0;
  const side = (m, mine, theirs) => {
    const t = S.byRid[m.roster_id];
    const lead = mine > theirs ? 'lead' : '';
    return `<div class="side ${lead}">
      <button class="mt-team" data-team="${m.roster_id}">${teamAvatar(t)}<div><div class="nm">${esc(t?.name)}</div><div class="muted xs">${t ? `${t.w}-${t.l}${t.t ? '-' + t.t : ''}` : ''}${topStarter(m) ? ` · ⭐ ${topStarter(m)}` : ''}</div></div></button>
      <div class="score">${fmt(mine)}</div>
    </div>`;
  };
  const total = pa + pb || 1;
  return `<div class="mtile">${label ? `<div class="mlabel">${esc(label)}</div>` : ''}
    ${side(a, pa, pb)}
    <div class="bar"><span style="width:${(pa / total) * 100}%"></span></div>
    ${side(b, pb, pa)}
  </div>`;
}

const divName = d => S.league.metadata?.[`division_${d}`] || `Division ${d}`;

// ---------- galaxy art for divisions ----------
// Drawn procedurally so it works anywhere; the league's own division image is laid over it when it loads.
const galaxyCache = {};
function galaxySvg(name) {
  const key = /andromeda/i.test(name) ? 'andromeda' : /triangul/i.test(name) ? 'triangulum' : /milky/i.test(name) ? 'milky' : 'generic';
  if (galaxyCache[key]) return galaxyCache[key];
  let seed = { milky: 7, andromeda: 31, triangulum: 13, generic: 3 }[key];
  const rnd = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
  const gauss = () => (rnd() + rnd() + rnd() - 1.5) / 1.5;
  const cfg = {
    milky: { arms: 2, turns: 0.9, n: 520, spread: 0.13, bar: 0.32, core: '#ffe6a8', arm: '#cfe0ff', knot: '#ffb3d1', knots: 0.06, tilt: null },
    andromeda: { arms: 2, turns: 1.25, n: 600, spread: 0.10, bar: 0, core: '#fff1c9', arm: '#d9e4ff', knot: '#ffc2dc', knots: 0.04, tilt: 'rotate(-32 50 50) translate(50 50) scale(1 0.36) translate(-50 -50)' },
    triangulum: { arms: 3, turns: 0.75, n: 480, spread: 0.22, bar: 0, core: '#fff4d6', arm: '#bcd4ff', knot: '#ff8fc0', knots: 0.16, tilt: 'rotate(18 50 50) translate(50 50) scale(1 0.8) translate(-50 -50)' },
    generic: { arms: 2, turns: 1, n: 440, spread: 0.14, bar: 0, core: '#fff0c0', arm: '#cfe0ff', knot: '#ffb3d1', knots: 0.06, tilt: null },
  }[key];
  const R = key === 'andromeda' ? 46 : 40, dots = [], glow = [];
  const dot = (x, y, r, c, o) => {
    dots.push(`<circle cx="${(50 + x).toFixed(1)}" cy="${(50 + y).toFixed(1)}" r="${r.toFixed(2)}" fill="${c}" opacity="${o.toFixed(2)}"/>`);
    glow.push(`<circle cx="${(50 + x).toFixed(1)}" cy="${(50 + y).toFixed(1)}" r="${(r * 2.6 + 0.8).toFixed(2)}" fill="${c}" opacity="${(o * 0.35).toFixed(2)}"/>`);
  };
  if (cfg.bar) for (let i = 0; i < 50; i++) { const t = gauss() * cfg.bar * R; dot(t * Math.cos(0.5) + gauss() * 2, t * Math.sin(0.5) + gauss() * 2, 0.6 + rnd() * 0.6, cfg.core, 0.5 + rnd() * 0.4); }
  for (let k = 0; k < cfg.arms; k++) {
    for (let i = 0; i < cfg.n / cfg.arms; i++) {
      const t = Math.pow(rnd(), 0.8);
      const r = (cfg.bar ? cfg.bar * 0.9 : 0.08) * R + t * R * (1 - (cfg.bar ? cfg.bar * 0.9 : 0.08));
      const th = 0.5 + k * 2 * Math.PI / cfg.arms + t * cfg.turns * 2 * Math.PI;
      const sc = cfg.spread * r * gauss();
      const x = r * Math.cos(th) + sc * Math.cos(th + 1.57), y = r * Math.sin(th) + sc * Math.sin(th + 1.57);
      const isKnot = rnd() < cfg.knots;
      dot(x, y, isKnot ? 1.1 + rnd() * 0.8 : 0.35 + rnd() * 0.75, isKnot ? cfg.knot : (t < 0.25 ? cfg.core : cfg.arm), (isKnot ? 0.85 : 0.35 + rnd() * 0.6) * (1 - t * 0.45));
    }
  }
  for (let i = 0; i < 70; i++) { const r = Math.abs(gauss()) * R; const th = rnd() * 6.283; dot(r * Math.cos(th), r * Math.sin(th), 0.3 + rnd() * 0.4, cfg.arm, 0.25 + rnd() * 0.3); }
  const field = Array.from({ length: 26 }, () => `<circle cx="${(rnd() * 100).toFixed(1)}" cy="${(rnd() * 100).toFixed(1)}" r="${(0.25 + rnd() * 0.45).toFixed(2)}" fill="#fff" opacity="${(0.3 + rnd() * 0.6).toFixed(2)}"/>`).join('');
  const id = 'g' + key;
  const extra = key === 'andromeda'
    ? '<ellipse cx="62" cy="38" rx="2" ry="1.7" fill="#fff1c9" opacity=".75"/><ellipse cx="28" cy="74" rx="3.4" ry="1.8" transform="rotate(-40 28 74)" fill="#ffe6b8" opacity=".4"/>'
    : '';
  const lanes = key === 'andromeda' ? `<g transform="${cfg.tilt}"><ellipse cx="50" cy="50" rx="27" ry="24" fill="none" stroke="#0b1020" stroke-width="2.4" opacity=".55"/><ellipse cx="50" cy="50" rx="36" ry="33" fill="none" stroke="#0b1020" stroke-width="1.6" opacity=".45"/></g>` : '';
  const svg = `<svg viewBox="0 0 100 100" aria-hidden="true">
    <defs><radialGradient id="${id}c"><stop offset="0" stop-color="#fffaf0"/><stop offset=".25" stop-color="${cfg.core}" stop-opacity=".9"/><stop offset="1" stop-color="${cfg.core}" stop-opacity="0"/></radialGradient>
    <radialGradient id="${id}h"><stop offset="0" stop-color="#6d7fd6" stop-opacity=".35"/><stop offset="1" stop-color="#6d7fd6" stop-opacity="0"/></radialGradient>
    <filter id="${id}f" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="2.2"/></filter>
    <radialGradient id="${id}b" cx=".5" cy=".45"><stop offset="0" stop-color="#1b1f4a"/><stop offset="1" stop-color="#05060f"/></radialGradient></defs>
    <rect width="100" height="100" fill="url(#${id}b)"/>${field}
    <g ${cfg.tilt ? `transform="${cfg.tilt}"` : ''}><circle cx="50" cy="50" r="46" fill="url(#${id}h)"/><g filter="url(#${id}f)">${glow.join('')}</g>${dots.join('')}
    <circle cx="50" cy="50" r="${key === 'triangulum' ? 9 : 14}" fill="url(#${id}c)"/></g>${lanes}${extra}
  </svg>`;
  return (galaxyCache[key] = svg);
}

function divArt(d, size = '') {
  const img = S.league.metadata?.[`division_${d}_avatar`];
  return `<span class="gal ${size}">${galaxySvg(divName(d))}${img ? `<img src="${esc(img)}" alt="" onerror="this.remove()">` : ''}</span>`;
}
const rec = r => `${r.w}-${r.l}${r.t ? '-' + r.t : ''}`;

// ---------- what if: every team starts its best possible lineup ----------
// Players a team could actually have started that week: Sleeper's weekly roster also lists taxi squad and IR players
// (and its own Max PF counts them), but neither can be started without a roster move.
function startable(rid, w, m) {
  const h = S.taxiHist?.[w];
  const t = S.byRid[rid];
  const started = new Set((m.starters || []).filter(p => p && p !== '0'));
  let taxi = h ? (h[rid] || h[String(rid)] || []) : null;
  // weeks with no saved taxi data: today's taxi players who were on the roster and not started that week
  if (!taxi) taxi = (t?.taxi || []).filter(p => (m.players || []).includes(p) && !started.has(p));
  const ir = S.sharedTaxi?.league_id === S.league.league_id ? (S.sharedTaxi.weeks?.[`${S.league.season}-${w}`]?.[rid]?.ir || []) : [];
  const out = new Set([...taxi, ...ir].filter(p => !started.has(p)));
  return (m.players || []).filter(p => !out.has(p));
}
function maxLineupPts(m, w) { return Math.max(m.points || 0, bestLineup(startable(m.roster_id, w, m), p => m.players_points?.[p])); }

// Each team's best lineup each week (from that week's roster and scores, the same way Sleeper counts max points),
// replayed against its real opponent's actual score and against that week's median. Opponents don't change.
function computePerfect() {
  if (S.perfect) return S.perfect;
  const out = {};
  S.teams.forEach(t => { out[t.rid] = { w: 0, l: 0, t: 0, mw: 0, ml: 0, aw: 0, al: 0, at: 0, amw: 0, aml: 0, opt: 0, pts: 0, flips: [], ew: 0, el: 0, et: 0, emw: 0, eml: 0 }; });
  for (const w of S.doneWeeks.filter(x => x <= S.rsEnd)) {
    const list = S.matchups[w] || [];
    const pts = Object.fromEntries(list.map(m => [m.roster_id, m.points || 0]));
    const opt = Object.fromEntries(list.map(m => [m.roster_id, maxLineupPts(m, w)]));
    const oppOf = {};
    for (const [a, b] of weekPairs(list)) { oppOf[a] = b; oppOf[b] = a; }
    const sorted = Object.values(pts).sort((x, y) => y - x), half = Math.floor(sorted.length / 2);
    // everyone at their best: both sides of every game, and the median, use best lineups
    for (const [a, b] of weekPairs(list)) {
      const A = out[a], B = out[b]; if (!A || !B) continue;
      if (opt[a] > opt[b]) { A.ew++; B.el++; } else if (opt[a] < opt[b]) { B.ew++; A.el++; } else { A.et++; B.et++; }
    }
    if (S.hasMedian) {
      const ov = Object.entries(opt).sort((x, y) => y[1] - x[1]);
      const cut = ov[half - 1]?.[1], below = ov[half]?.[1];
      ov.forEach(([r, v], i) => { const x = out[r]; if (!x || (cut === below && v === cut)) return; if (i < half) x.emw++; else x.eml++; });
    }
    for (const m of list) {
      const r = m.roster_id, x = out[r]; if (!x) continue;
      const mine = pts[r], best = Math.max(opt[r], mine), o = oppOf[r];
      x.opt += best; x.pts += mine;
      let flip = null;
      if (o != null) {
        const op = pts[o];
        if (mine > op) x.aw++; else if (mine < op) x.al++; else x.at++;
        if (best > op) x.w++; else if (best < op) x.l++; else x.t++;
        if (mine <= op && best > op) flip = { kind: 'h2h', opp: o, op };
      }
      if (S.hasMedian) {
        // where would the better score rank against everyone else's real score?
        const others = list.filter(q => q.roster_id !== r).map(q => pts[q.roster_id]).sort((a, b) => b - a);
        const actualWin = sorted.indexOf(mine) < half;
        const betterRank = others.filter(v => v > best).length;
        const perfectWin = betterRank < half;
        if (actualWin) x.amw++; else x.aml++;
        if (perfectWin) x.mw++; else x.ml++;
        if (!actualWin && perfectWin) flip = flip ? { ...flip, median: true } : { kind: 'median', median: true };
      }
      if (flip) {
        // the bench player who would have helped most
        const st = new Set((m.starters || []).filter(p => p && p !== '0'));
        const bench = (m.players || []).filter(p => !st.has(p)).map(p => ({ p, v: m.players_points?.[p] || 0 })).sort((a, b) => b.v - a.v)[0];
        x.flips.push({ week: w, mine, best, ...flip, bench });
      }
    }
  }
  for (const x of Object.values(out)) { x.tot = { w: x.w + x.mw, l: x.l + x.ml, t: x.t }; x.act = { w: x.aw + x.amw, l: x.al + x.aml, t: x.at }; x.gain = x.tot.w - x.act.w; x.all = { w: x.ew + x.emw, l: x.el + x.eml, t: x.et }; }
  // seed the all-best league with the real rules: division winners first, then record, then points
  const byRec = (a, b) => wp(out[b.rid].all) - wp(out[a.rid].all) || out[b.rid].opt - out[a.rid].opt;
  let order;
  if (S.divisions.length) {
    const winners = S.divisions.map(d => S.teams.filter(t => t.div === d).sort(byRec)[0]).filter(Boolean);
    winners.forEach(t => { out[t.rid].allDiv = true; });
    order = [...winners.sort(byRec), ...S.teams.filter(t => !out[t.rid].allDiv).sort(byRec)];
  } else order = [...S.teams].sort(byRec);
  order.forEach((t, i) => { out[t.rid].allSeed = i + 1; });
  return (S.perfect = out);
}

function openRegret(rid) {
  const t = S.byRid[rid], x = computePerfect()[rid]; if (!t || !x) return;
  const m = document.createElement('div');
  m.className = 'pmodal';
  m.innerHTML = `<div class="drawer-bg" data-pclose></div>
    <div class="pcard">
      <button class="x" data-pclose aria-label="Close">✕</button>
      <div class="dh">${teamAvatar(t, 'lg')}<div><h2>${esc(t.name)}</h2><div class="muted">Actual record ${rec(x.act)}</div></div></div>
      <div class="tc-stats wide">
        <div><b>${rec(x.tot)}</b><span>Record with their best lineup vs real opponents</span></div><div><b>+${x.gain}</b><span>Wins left on the bench</span></div>
        <div><b>${fmt(x.opt - x.pts, 1)}</b><span>Points left on the bench</span></div>
        <div><b>${t.eff ? pct(t.eff) : '—'}</b><span>Lineup IQ</span></div>
      </div>
      ${x.flips.length ? `<h3>Games the bench would have flipped</h3>
      <div class="table-wrap"><table class="tbl compact">
        <thead><tr><th class="l">Week</th><th>Scored</th><th>Best lineup</th><th class="l">Would have beaten</th><th class="l">Best player on the bench</th></tr></thead>
        <tbody>${x.flips.map(f => `<tr><td class="l"><button class="link" data-matchup="${f.week}|${rid}">Week ${f.week}</button></td><td>${fmt(f.mine, 1)}</td><td class="b">${fmt(f.best, 1)}</td>
          <td class="l">${[f.opp != null ? `${esc(S.byRid[f.opp]?.name || '')} (${fmt(f.op, 1)})` : '', f.median ? 'the median' : ''].filter(Boolean).join(' + ')}</td>
          <td class="l">${f.bench ? `<button class="link pl" data-player="${esc(f.bench.p)}">${posBadge(P(f.bench.p).pos)} ${esc(P(f.bench.p).n)}</button> <span class="muted xs">${fmt(f.bench.v, 1)}</span>` : '—'}</td></tr>`).join('')}</tbody>
      </table></div>` : '<p class="muted">Their lineup choices never cost them a game. Nothing to regret.</p>'}
      <p class="muted xs note">Best lineup: the highest-scoring legal lineup from players who could actually start that week. Taxi squad and IR players are left out (Sleeper's own max points counts them). Opponents keep the scores they really put up.</p>
    </div>`;
  document.body.appendChild(m);
  document.body.classList.add('noscroll');
}

function standingsCard() {
  const rows = [...S.teams].sort((a, b) => a.seed - b.seed);
  const P = S.playoffTeams;
  const rules = [S.divisions.length ? `Division winners take seeds 1–${S.divisions.length}` : '', `top ${P} make the playoffs`, S.byes ? `top ${S.byes} get byes` : ''].filter(Boolean).join(' · ');
  const badge = t => [
    t.divWinner ? `<span class="badge crown" title="Won ${esc(divName(t.div))}">👑 Div</span>` : '',
    t.seed <= S.byes ? '<span class="badge bye">Bye</span>' : '',
  ].join('');
  const toggle = `<div class="seg sm"><button data-stand="actual" class="${S.standMode !== 'best' ? 'on' : ''}">Actual</button><button data-stand="best" class="${S.standMode === 'best' ? 'on' : ''}">Best lineups</button></div>`;
  if (S.standMode === 'best' && S.doneWeeks.some(w => w <= S.rsEnd)) {
    const X = computePerfect();
    const rows = [...S.teams].sort((a, b) => X[a.rid].allSeed - X[b.rid].allSeed);
    const moved = S.teams.filter(t => (t.seed <= P) !== (X[t.rid].allSeed <= P));
    const ins = moved.filter(t => X[t.rid].allSeed <= P), outs = moved.filter(t => X[t.rid].allSeed > P);
    const arrow = t => { const d = t.seed - X[t.rid].allSeed; return d > 0 ? `<span class="up">▲${d}</span>` : d < 0 ? `<span class="down">▼${-d}</span>` : '<span class="muted">–</span>'; };
    return `<div class="card" id="standings">
      <div class="card-h"><h2>Standings</h2>${toggle}</div>
      <p class="muted xs" style="margin:-4px 0 10px">What if every team had started its best legal lineup every week, so both sides of every game (and the median) were maxed out? ${ins.length ? `In: <b>${ins.map(t => esc(t.name)).join(', ')}</b>. Out: <b>${outs.map(t => esc(t.name)).join(', ')}</b>.` : 'The same teams would make the playoffs.'}</p>
      <div class="table-wrap"><table class="tbl">
        <thead><tr><th>Seed</th><th class="l">Team</th><th>Record</th><th>Actual</th><th title="Real seed minus what-if seed">vs real seed</th><th title="Points with the best lineup every week">Best PF</th><th title="Best-lineup points minus points actually scored. Tap to see the games the bench would have won">Bench pts</th><th title="Points scored ÷ best possible">Lineup IQ</th></tr></thead>
        <tbody>${rows.map(t => { const x = X[t.rid]; return `<tr class="${x.allSeed === P ? 'cutline' : ''}">
          <td><span class="seed ${x.allSeed <= P ? 'in' : ''}">${x.allSeed}</span></td>
          <td class="l"><div class="tline">${teamTag(t.rid)}${x.allDiv ? '<span class="badge crown">👑 Div</span>' : ''}${x.allSeed <= S.byes ? '<span class="badge bye">Bye</span>' : ''}</div></td>
          <td class="b">${rec(x.all)}</td>
          <td class="muted">${rec(x.act)} · #${t.seed}</td>
          <td>${arrow(t)}</td>
          <td>${fmt(x.opt, 1)}</td>
          <td>${x.opt - x.pts > 0.05 ? `<button class="link regret" data-regret="${t.rid}">${fmt(x.opt - x.pts, 1)}</button>` : '<span class="muted">0</span>'}</td>
          <td>${x.opt ? pct(x.pts / x.opt) : '—'}</td>
        </tr>`; }).join('')}</tbody>
      </table></div>
      <p class="muted xs note">Same rules as the real standings: division winners take the top seeds, then record, then points. Taxi squad and IR players can't start. Tap a team's bench points to see the real games their bench would have won. Regular season only.</p>
    </div>`;
  }
  return `<div class="card" id="standings">
    <div class="card-h"><h2>Standings</h2><span class="muted xs">${rules.charAt(0).toUpperCase() + rules.slice(1)}</span>${S.doneWeeks.length ? toggle : ''}</div>
    <div class="table-wrap"><table class="tbl">
      <thead><tr><th>Seed</th><th class="l">Team</th><th>Record</th>${S.hasMedian ? '<th title="Head-to-head games">H2H</th><th title="Win or loss vs the weekly median score">vs Median</th>' : ''}<th>PF</th><th>PA</th><th title="Max points if you'd started your best lineup every week (taxi and IR players left out, since they can't start)">Max PF</th><th title="Points scored ÷ max possible points">Lineup IQ</th><th>Streak</th></tr></thead>
      <tbody>${rows.map(t => `<tr class="${t.seed === P ? 'cutline' : ''}">
        <td><span class="seed ${t.seed <= P ? 'in' : ''}">${t.seed}</span></td>
        <td class="l"><div class="tline">${teamTag(t.rid)}${badge(t)}</div><div class="muted xs owner">${esc(t.owner)}${S.divisions.length ? ` · ${divArt(t.div, 'xs')} ${esc(divName(t.div))}` : ''}</div></td>
        <td class="b">${rec(t)}</td>
        ${S.hasMedian ? `<td>${rec(t.h2h)}</td><td>${rec(t.med)}</td>` : ''}
        <td>${fmt(t.pf)}</td><td>${fmt(t.pa)}</td><td>${t.ppts ? fmt(t.ppts) : '—'}</td>
        <td>${t.eff ? pct(t.eff) : '—'}</td>
        <td>${t.streak ? `<span class="streak ${t.streak.endsWith('W') ? 'w' : 'l'}">${esc(t.streak)}</span>` : '—'}</td>
      </tr>`).join('')}</tbody>
    </table></div>
  </div>`;
}

function viewDivisions() {
  if (!S.divisions.length) return `<div class="card empty">This league doesn't use divisions.</div>`;
  const P = S.playoffTeams;
  const seedTag = t => t.seed <= P
    ? `<span class="badge ${t.seed <= S.byes ? 'bye' : 'in'}">Seed ${t.seed}${t.seed <= S.byes ? ' · Bye' : ''}</span>`
    : '<span class="badge out">Out</span>';
  const leaders = S.divisions.map(d => S.teams.find(t => t.div === d && t.divWinner)).filter(Boolean).sort((a, b) => a.seed - b.seed);
  return `
    <section class="callouts">${leaders.map(t => `<div class="callout">
      <div class="dhead">${divArt(t.div, 'sm')}<div class="muted xs">👑 ${esc(divName(t.div))} champion</div></div>${teamTag(t.rid)}
      <div class="big">${rec(t)} · Seed ${t.seed}</div></div>`).join('')}</section>
    <div class="divs">${S.divisions.map(d => {
      const rows = S.teams.filter(t => t.div === d).sort((a, b) => a.divRank - b.divRank);
      const divPf = sum(rows.map(t => t.pf));
      return `<div class="card div">
        <div class="card-h"><div class="dhead">${divArt(d, 'lg')}<h2>${esc(divName(d))}</h2></div><span class="muted xs">${fmt(divPf, 0)} total PF</span></div>
        <div class="table-wrap"><table class="tbl compact">
          <thead><tr><th>#</th><th class="l">Team</th><th>Record</th>${S.hasMedian ? '<th>H2H</th><th>vs Med</th>' : ''}<th>PF</th><th>PA</th><th>GB</th><th class="l">Playoffs</th></tr></thead>
          <tbody>${rows.map(t => `<tr class="${t.divWinner ? 'leader' : ''}">
            <td><span class="seed ${t.divWinner ? 'in' : ''}">${t.divRank}</span></td>
            <td class="l">${teamTag(t.rid)}${t.divWinner ? ' <span class="badge crown">👑</span>' : ''}</td>
            <td class="b">${rec(t)}</td>
            ${S.hasMedian ? `<td>${rec(t.h2h)}</td><td>${rec(t.med)}</td>` : ''}
            <td>${fmt(t.pf, 1)}</td><td>${fmt(t.pa, 1)}</td>
            <td>${t.gb ? (t.gb % 1 ? t.gb.toFixed(1) : t.gb) : '—'}</td>
            <td class="l">${seedTag(t)}</td>
          </tr>`).join('')}</tbody>
        </table></div>
      </div>`;
    }).join('')}</div>
    <p class="muted xs note">GB = games behind the division leader. Division winners take seeds 1–${S.divisions.length}; the rest are seeded by record, then points for.</p>`;
}

function topPerformersCard() {
  const w = S.playedWeeks.includes(S.week) ? S.week : S.playedWeeks[S.playedWeeks.length - 1];
  if (!w) return `<div class="card"><h2>Top performers</h2><p class="empty">No points scored yet.</p></div>`;
  const list = [];
  for (const m of S.matchups[w] || []) {
    (m.starters || []).forEach((pid, i) => { if (pid && pid !== '0') list.push({ pid, pts: (m.starters_points || [])[i] || 0, rid: m.roster_id }); });
  }
  list.sort((a, b) => b.pts - a.pts);
  return `<div class="card">
    <h2>Week ${w} top performers</h2>
    <div class="plist">${list.slice(0, 8).map((x, i) => playerRow(x.pid, `<span class="pts"><b>${fmt(x.pts, 1)}</b><span class="muted xs">${esc(S.byRid[x.rid]?.name || '')}</span></span>`).replace(/<div class="prow"([^>]*)>/, `<div class="prow"$1><span class="rank">${i + 1}</span>`)).join('')}</div>
  </div>`;
}

function recentMovesCard() {
  const list = S.txns.slice(0, 6);
  return `<div class="card">
    <div class="card-h"><h2>Latest moves</h2><button class="link" data-tab="moves">See all →</button></div>
    ${list.length ? `<div class="mini-tx">${list.map(txMini).join('')}</div>` : '<p class="empty">No transactions yet.</p>'}
  </div>`;
}

function txMini(t) {
  const icon = { trade: '🔁', waiver: '🧲', free_agent: '➕', commissioner: '🛠️' }[t.type] || '•';
  let text;
  if (t.type === 'trade') text = `Trade: ${t.roster_ids.map(r => `<b>${esc(S.byRid[r]?.name || 'Team ' + r)}</b>`).join(' ⇄ ')}`;
  else {
    const rid = t.roster_ids?.[0];
    const adds = Object.keys(t.adds || {}).map(p => esc(P(p).n));
    const drops = Object.keys(t.drops || {}).map(p => esc(P(p).n));
    text = `<b>${esc(S.byRid[rid]?.name || 'Team ' + rid)}</b> ${adds.length ? `added ${adds.join(', ')}` : ''}${adds.length && drops.length ? ', ' : ''}${drops.length ? `dropped ${drops.join(', ')}` : ''}${t.settings?.waiver_bid ? ` <span class="faab">$${t.settings.waiver_bid}</span>` : ''}`;
  }
  return `<div class="mtx"><span class="ic">${icon}</span><div>${text}<div class="muted xs">${timeAgo(t.status_updated || t.created)}</div></div></div>`;
}

function heatmapCard() {
  const weeks = S.playedWeeks;
  if (!weeks.length) return '';
  const all = [];
  for (const w of weeks) for (const m of S.matchups[w]) all.push(m.points || 0);
  const sorted = [...all].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] || 0;
  const max = sorted[sorted.length - 1] || 1, min = sorted[0] || 0;
  const cell = p => {
    const up = p >= median;
    const k = up ? (p - median) / ((max - median) || 1) : (median - p) / ((median - min) || 1);
    const bg = up ? `rgba(46, 230, 166, ${0.08 + k * 0.75})` : `rgba(255, 92, 122, ${0.08 + k * 0.6})`;
    return `<td style="background:${bg}" title="${fmt(p)}">${fmt(p, 0)}</td>`;
  };
  const rows = [...S.teams].sort((a, b) => a.seed - b.seed);
  return `<div class="card">
    <div class="card-h"><h2>Weekly scoring heatmap</h2><span class="muted xs">Green above the league median (${fmt(median, 1)}), red below</span></div>
    <div class="table-wrap"><table class="heat">
      <thead><tr><th class="l">Team</th>${weeks.map(w => `<th>${w > S.rsEnd ? 'P' : 'W'}${w}</th>`).join('')}<th>Avg</th></tr></thead>
      <tbody>${rows.map(t => {
        const pts = weeks.map(w => (S.matchups[w].find(m => m.roster_id === t.rid) || {}).points);
        const valid = pts.filter(p => p != null);
        return `<tr><td class="l">${teamTag(t.rid)}</td>${pts.map(p => p == null ? '<td class="na">—</td>' : cell(p)).join('')}<td class="b">${fmt(avg(valid), 1)}</td></tr>`;
      }).join('')}</tbody>
    </table></div>
  </div>`;
}

// ---------- Power rankings ----------
function viewPower() {
  if (!S.doneWeeks.length) return `<div class="card empty">Power rankings start once week 1 is in the books.</div>`;
  const rows = [...S.teams].sort((a, b) => a.powerRank - b.powerRank);
  const maxPower = Math.max(...rows.map(t => t.power));
  const luckiest = [...S.teams].sort((a, b) => b.luck - a.luck);
  const highs = [...S.teams].sort((a, b) => b.high - a.high);
  return `
    <section class="callouts">
      ${callout('🍀 Luckiest', luckiest[0], `+${fmt(luckiest[0].luck, 1)} wins vs. all-play`)}
      ${callout('🌧️ Unluckiest', luckiest[luckiest.length - 1], `${fmt(luckiest[luckiest.length - 1].luck, 1)} wins vs. all-play`)}
      ${callout('💥 Season-high week', highs[0], `${fmt(highs[0].high)} points`)}
      ${callout('🧠 Best lineup IQ', [...S.teams].sort((a, b) => b.eff - a.eff)[0], `${pct([...S.teams].sort((a, b) => b.eff - a.eff)[0].eff)} of max points`)}
    </section>
    <div class="card">
      <div class="card-h"><h2>Power rankings</h2><span class="muted xs">35% all-play record · 25% actual record · 25% points for · 15% last 3 weeks</span></div>
      <div class="power">${rows.map(t => {
        const moved = t.seed - t.powerRank;
        return `<div class="prank">
          <div class="pr-n">${t.powerRank}</div>
          <div class="pr-team">${teamTag(t.rid)}<div class="muted xs">Seed #${t.seed} ${moved > 0 ? `<span class="up">▲${moved}</span>` : moved < 0 ? `<span class="down">▼${-moved}</span>` : ''}</div></div>
          <div class="pr-bar"><span style="width:${(t.power / maxPower) * 100}%"></span><b>${fmt(t.power, 1)}</b></div>
          <div class="pr-stats">
            <div><span class="muted xs">Record</span><b>${t.w}-${t.l}${t.t ? '-' + t.t : ''}</b></div>
            <div><span class="muted xs">All-play</span><b>${t.ap.w}-${t.ap.l}</b></div>
            <div><span class="muted xs">Luck</span><b class="${t.luck >= 0.5 ? 'up' : t.luck <= -0.5 ? 'down' : ''}">${t.luck >= 0 ? '+' : ''}${fmt(t.luck, 1)}</b></div>
            <div><span class="muted xs">Last 3 avg</span><b>${fmt(t.recent, 1)}</b></div>
          </div>
        </div>`;
      }).join('')}</div>
      <p class="muted xs note">All-play record: how you'd stand if you played every team every week. Luck is your head-to-head wins minus the wins your all-play rate predicts${S.hasMedian ? ' (median games aren\'t counted, since they can\'t be lucky)' : ''}.</p>
    </div>
    ${oddsTrendCard()}`;
}

function callout(title, t, line) {
  if (!t) return '';
  return `<div class="callout"><div class="muted xs">${title}</div>${teamTag(t.rid)}<div class="big">${line}</div></div>`;
}

// ---------- Teams ----------
function rosterAge(t, ids) {
  const ages = ids.map(p => P(p).a).filter(a => typeof a === 'number');
  return ages.length ? avg(ages) : null;
}

function viewTeams() {
  const rows = [...S.teams].sort((a, b) => a.seed - b.seed);
  return `${valueRankCard()}<div class="team-grid">${rows.map(t => {
    const age = rosterAge(t, t.players);
    const counts = ['QB', 'RB', 'WR', 'TE'].map(pos => [pos, t.players.filter(p => P(p).pos === pos).length]);
    return `<button class="tcard" data-team="${t.rid}">
      <div class="tc-h">${teamAvatar(t, 'lg')}<div><div class="nm">${esc(t.name)}</div><div class="muted xs">${esc(t.owner)}</div></div><span class="seed in">#${t.seed}</span></div>
      <div class="tc-stats">
        <div><b>${t.w}-${t.l}${t.t ? '-' + t.t : ''}</b><span>Record</span></div>
        <div><b>${fmt(t.pf, 0)}</b><span>PF</span></div>
        <div><b>${age ? age.toFixed(1) : '—'}</b><span>Avg age</span></div>
        <div><b>${t.taxi.length}</b><span>Taxi</span></div>
      </div>
      <div class="tc-pos">${counts.map(([pos, n]) => `<span class="pos pos-${pos}">${pos} ${n}</span>`).join('')}</div>
      ${DPV ? `<div class="tc-olk">${outlookTag(t.rid)}<span class="muted xs">Value ${kfmt(computeOutlook()[t.rid].total)} · #${computeOutlook()[t.rid].rank}</span></div>` : ''}
    </button>`;
  }).join('')}</div>
    <p class="muted xs foot hint">👆 Tap any team to open its roster. From there, <b>Career profile →</b> shows that manager's all-time record, titles, rivalries, best games and trades. You can also tap a manager's name on the Rivals and History tabs.</p>`;
}

function openTeam(rid) {
  const t = S.byRid[rid]; if (!t) return;
  const picks = computePicks()[rid] || [];
  const section = (title, ids, note = '') => ids.length ? `<h3>${title} <span class="muted xs">${ids.length}${note}</span></h3><div class="plist">${ids.map(p => playerRow(p, startPill(t.rid, p))).join('')}</div>` : '';
  const sortPos = ids => [...ids].sort((a, b) => ['QB', 'RB', 'WR', 'TE', 'K', 'DEF'].indexOf(P(a).pos) - ['QB', 'RB', 'WR', 'TE', 'K', 'DEF'].indexOf(P(b).pos));
  const age = rosterAge(t, t.players), sAge = rosterAge(t, t.starters);
  const d = $('#drawer');
  d.innerHTML = `<div class="drawer-bg" data-close></div>
    <aside class="drawer-panel">
      <button class="x" data-close aria-label="Close">✕</button>
      <div class="dh">${teamAvatar(t, 'xl')}<div><h2>${esc(t.name)}</h2><div class="muted">${esc(t.owner)} · #${t.seed} in standings · #${t.powerRank} power · <button class="link" data-mgr="${esc(t.ownerId)}">Career profile →</button></div>${DPV ? `<div class="tline" style="margin-top:6px">${outlookTag(t.rid)}<span class="muted xs">Dynasty value ${kfmt(computeOutlook()[t.rid].total)} (#${computeOutlook()[t.rid].rank}) · players ${kfmt(computeOutlook()[t.rid].pv)} · picks ${kfmt(computeOutlook()[t.rid].kv)}</span></div>` : ''}</div></div>
      <div class="tc-stats wide">
        <div><b>${t.w}-${t.l}${t.t ? '-' + t.t : ''}</b><span>Record</span></div>
        <div><b>${fmt(t.pf, 1)}</b><span>Points for</span></div>
        <div><b>${fmt(t.pa, 1)}</b><span>Points against</span></div>
        <div><b>${age ? age.toFixed(1) : '—'}</b><span>Roster age</span></div>
        <div><b>${sAge ? sAge.toFixed(1) : '—'}</b><span>Starter age</span></div>
        <div><b>${t.moves}</b><span>Moves</span></div>
      </div>
      ${teamWrapped(t)}
      ${section('Starters', t.starters)}
      ${section('Bench', sortPos(t.bench))}
      ${section('Taxi squad', sortPos(t.taxi), S.league.settings?.taxi_slots ? ` of ${S.league.settings.taxi_slots}` : '')}
      ${section('Injured reserve', sortPos(t.reserve))}
      <h3>Draft picks <span class="muted xs">${picks.length}</span></h3>
      <div class="picks-row">${picks.map(pickBadge).join('') || '<span class="muted">None</span>'}</div>
    </aside>`;
  d.hidden = false;
  document.body.classList.add('noscroll');
}

// ---------- player card ----------
const STAT_COLS = {
  QB: [['Opp', s => s._opp], ['C/A', s => `${s.pass_cmp || 0}/${s.pass_att || 0}`], ['Pass yd', 'pass_yd'], ['Pass TD', 'pass_td'], ['INT', 'pass_int'], ['Rush yd', 'rush_yd'], ['Rush TD', 'rush_td']],
  RB: [['Opp', s => s._opp], ['Car', 'rush_att'], ['Rush yd', 'rush_yd'], ['Rush TD', 'rush_td'], ['Tgt', 'rec_tgt'], ['Rec', 'rec'], ['Rec yd', 'rec_yd'], ['Rec TD', 'rec_td']],
  WR: [['Opp', s => s._opp], ['Tgt', 'rec_tgt'], ['Rec', 'rec'], ['Rec yd', 'rec_yd'], ['Rec TD', 'rec_td'], ['Rush yd', 'rush_yd'], ['Snaps', 'off_snp']],
  K: [['Opp', s => s._opp], ['FG', s => `${s.fgm || 0}/${s.fga || 0}`], ['XP', s => `${s.xpm || 0}/${s.xpa || 0}`]],
};
STAT_COLS.TE = STAT_COLS.WR;

async function fetchPlayerStats(pid, season) {
  try {
    const r = await fetch(`https://api.sleeper.com/stats/nfl/player/${encodeURIComponent(pid)}?season_type=regular&season=${encodeURIComponent(season)}&grouping=week`);
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

// Fantasy points with this league's scoring settings
function leaguePoints(stats) {
  const sc = S.league.scoring_settings || {};
  let pts = 0;
  for (const [k, v] of Object.entries(sc)) if (typeof stats[k] === 'number') pts += stats[k] * v;
  return pts;
}

function weeklyFantasy(pid) {
  const out = {};
  for (const w of S.playedWeeks) {
    for (const m of S.matchups[w] || []) {
      const si = (m.starters || []).indexOf(pid);
      const onRoster = si >= 0 || (m.players || []).includes(pid);
      if (!onRoster) continue;
      const pts = m.players_points?.[pid] ?? (si >= 0 ? m.starters_points?.[si] : null);
      out[w] = { pts, started: si >= 0, rid: m.roster_id, known: si >= 0 || Array.isArray(m.players) };
    }
  }
  return out;
}

async function openPlayer(pid) {
  const p = P(pid);
  const owner = S.teams.find(t => t.players.includes(pid));
  const slot = !owner ? 'Free agent' : owner.starters.includes(pid) ? 'Starter' : owner.taxi.includes(pid) ? 'Taxi squad' : owner.reserve.includes(pid) ? 'Injured reserve' : 'Bench';
  const wf = weeklyFantasy(pid);
  const fpts = Object.values(wf).filter(x => x.pts != null);
  const startedPts = fpts.filter(x => x.started);
  const sat = Object.values(wf).filter(x => !x.started && x.known);
  const fullWeeks = S.playedWeeks.some(w => (S.matchups[w] || []).some(m => Array.isArray(m.players)));
  // the current week's spot is always known from the live roster
  if (owner && S.week && !wf[S.week]) wf[S.week] = { pts: null, started: owner.starters.includes(pid), rid: owner.rid, known: true, current: true };
  const m = document.createElement('div');
  m.className = 'pmodal';
  m.innerHTML = `<div class="drawer-bg" data-pclose></div>
    <div class="pcard">
      <button class="x" data-pclose aria-label="Close">✕</button>
      <div class="pc-h">
        <img class="pc-img" src="${playerImg(pid)}" alt="" onerror="this.remove()">
        <div>
          <div class="pc-tags">${posBadge(p.pos)}<span class="muted">${esc(p.t || 'FA')}</span>${p.inj ? `<span class="inj">${esc(p.inj)}</span>` : ''}</div>
          <h2>${esc(p.n)}</h2>
          <div class="muted xs">${p.a ? `Age ${p.a}` : ''}${p.x != null ? ` · ${p.x === 0 ? 'Rookie' : `${p.x} yr${p.x > 1 ? 's' : ''} in NFL`}` : ''}</div>
        </div>
      </div>
      <div class="pc-own">${owner ? `${teamTag(owner.rid)}<span class="badge ${slot === 'Starter' ? 'in' : slot === 'Taxi squad' ? 'bye' : 'out'}">${slot}</span>` : `<span class="badge out">${slot}</span>`}</div>
      <div class="tc-stats wide">
        <div><b>${fmt(sum(fpts.map(x => x.pts)), 1)}</b><span>Fantasy pts (rostered)</span></div>
        <div><b>${fpts.length ? fmt(avg(fpts.map(x => x.pts)), 1) : '—'}</b><span>Avg / week</span></div>
        <div><b>${startedPts.length}</b><span>Weeks started</span></div>
        ${fullWeeks ? `<div><b>${sat.length}</b><span>Weeks on bench or taxi</span></div>` : ''}
        <div><b>${fpts.length ? fmt(Math.max(...fpts.map(x => x.pts)), 1) : '—'}</b><span>Best week</span></div>
      </div>
      <h3>Game log <span class="muted xs">${esc(S.league.season)} regular season</span></h3>
      <div id="pc-log"><div class="loading inline"><div class="spinner"></div><p>Loading stats…</p></div></div>
    </div>`;
  document.body.appendChild(m);
  document.body.classList.add('noscroll');

  const stats = await fetchPlayerStats(pid, S.league.season);
  if (!m.isConnected) return;
  const cols = STAT_COLS[p.pos];
  const weeks = range(1, Math.max(S.rsEnd, S.week, ...S.playedWeeks, 1));
  const rows = weeks.map(w => {
    const e = stats?.[w];
    const st = e?.stats ? { ...e.stats, _opp: `${e.is_away_team ? '@' : 'vs'} ${e.opponent || ''}` } : null;
    return { w, st, f: wf[w] };
  }).filter(r => r.st || r.f);
  const log = document.getElementById('pc-log');
  if (!rows.length) { log.innerHTML = '<p class="empty">No games yet this season.</p>'; return; }
  const cell = (c, st) => { if (!st) return '—'; const v = typeof c[1] === 'function' ? c[1](st) : st[c[1]]; return v == null || v === '' ? 0 : (typeof v === 'number' ? (Number.isInteger(v) ? v : v.toFixed(1)) : esc(v)); };
  const showCols = stats && cols ? cols : [];
  const tot = k => sum(rows.map(r => (r.st && typeof r.st[k] === 'number') ? r.st[k] : 0));
  log.innerHTML = `${!stats ? '<p class="muted xs">NFL stat lines aren\'t available here, so this shows fantasy points from your league\'s matchups.</p>' : ''}
    ${!fullWeeks ? '<p class="muted xs">This copy only has the weeks a player was started; bench and taxi weeks show in the live version.</p>' : ''}
    <div class="table-wrap"><table class="tbl compact glog">
      <thead><tr><th class="l">Wk</th>${showCols.map(c => `<th>${c[0]}</th>`).join('')}<th title="Points with this league's scoring">Fpts</th><th class="l">Roster spot</th></tr></thead>
      <tbody>${rows.map(r => {
        const f = r.f?.pts ?? (r.st ? leaguePoints(r.st) : null);
        return `<tr><td class="l b">${r.w}</td>${showCols.map(c => `<td>${cell(c, r.st)}</td>`).join('')}
          <td class="b">${f == null ? '—' : fmt(f, 1)}</td>
          <td class="l">${slotCell(r, owner, slot, pid)}</td></tr>`;
      }).join('')}</tbody>
      ${stats && cols ? `<tfoot><tr><td class="l b">Tot</td>${showCols.map(c => `<td>${typeof c[1] === 'string' ? (Number.isInteger(tot(c[1])) ? tot(c[1]) : tot(c[1]).toFixed(1)) : ''}</td>`).join('')}<td class="b">${fmt(sum(rows.map(r => r.f?.pts ?? (r.st ? leaguePoints(r.st) : 0))), 1)}</td><td></td></tr></tfoot>` : ''}
    </table></div>`;
}

// Sleeper's weekly data lists the whole roster (starters, bench, taxi, IR) without saying which,
// so past non-started weeks can only be "bench or taxi"; the current week uses the live roster.
function slotCell(r, owner, slot, pid) {
  if (!r.f) return '<span class="slot none">Not rostered</span>';
  const other = r.f.rid !== owner?.rid ? ` · ${esc(S.byRid[r.f.rid]?.name || '')}` : '';
  if (r.f.started) return `<span class="slot start">Started</span>${other ? `<span class="muted xs">${other}</span>` : ''}`;
  if (r.w === S.week && r.f.rid === owner?.rid) {
    const cls = slot === 'Taxi squad' ? 'taxi' : slot === 'Injured reserve' ? 'ir' : 'bench';
    return `<span class="slot ${cls}">${slot === 'Taxi squad' ? 'Taxi' : slot === 'Injured reserve' ? 'IR' : 'Bench'}</span>`;
  }
  const saved = S.taxiHist?.[r.w];
  if (saved) {
    const onTaxi = (saved[r.f.rid] || saved[String(r.f.rid)] || []).includes(pid);
    const guess = S.taxiInferred?.[r.w];
    if (guess && !onTaxi) return `<span class="slot bench">Bench / taxi</span>${other ? `<span class="muted xs">${other}</span>` : ''}`;
    return `<span class="slot ${onTaxi ? 'taxi' : 'bench'}" ${guess ? 'title="Worked out from the taxi deadline: he is on taxi now and could not have been added after it"' : ''}>${onTaxi ? 'Taxi' : 'Bench'}${guess ? '*' : ''}</span>${other ? `<span class="muted xs">${other}</span>` : ''}`;
  }
  return `<span class="slot bench">Bench / taxi</span>${other ? `<span class="muted xs">${other}</span>` : ''}`;
}

function closePlayer(all = false) {
  const open = [...document.querySelectorAll('.pmodal')];
  (all ? open : open.slice(-1)).forEach(x => x.remove());
  if (document.querySelector('.pmodal')) return;
  if ($('#drawer').hidden) document.body.classList.remove('noscroll');
}

// ---------- start % ----------
// Weeks started ÷ weeks on that team's roster, regular season only.
function computeUsage() {
  S.usage = {};
  S.hasRosterWeeks = S.doneWeeks.some(w => (S.matchups[w] || []).some(m => Array.isArray(m.players)));
  for (const w of S.doneWeeks) {
    for (const m of S.matchups[w] || []) {
      const u = (S.usage[m.roster_id] ||= {});
      const get = pid => (u[pid] ||= { started: 0, rostered: 0, startPts: 0, best: 0, bestWeek: 0 });
      const starters = (m.starters || []).filter(p => p && p !== '0');
      (m.players || starters).forEach(pid => { get(pid).rostered++; });
      (m.starters || []).forEach((pid, i) => {
        if (!pid || pid === '0') return;
        const x = get(pid), pts = m.starters_points?.[i] || 0;
        x.started++; x.startPts += pts;
        if (pts > x.best) { x.best = pts; x.bestWeek = w; }
      });
    }
  }
}
function usageOf(rid, pid) {
  const x = S.usage?.[rid]?.[pid];
  if (!x) return null;
  const of = S.hasRosterWeeks ? x.rostered : S.doneWeeks.length;
  return { ...x, of, pct: of ? x.started / of : 0 };
}
// A start % only means something over a real stretch of games: at least 60% of the weeks played (and 4+).
const minStartWeeks = () => Math.max(4, Math.ceil(S.doneWeeks.length * 0.6));

function startPill(rid, pid) {
  const u = usageOf(rid, pid);
  if (!u || !u.of) return '<span class="spct none" title="No regular-season weeks on this team">—</span>';
  const p = Math.round(u.pct * 100);
  return `<span class="spct ${p >= 80 ? 'hi' : p >= 40 ? 'mid' : 'lo'}" title="Started ${u.started} of ${u.of} ${S.hasRosterWeeks ? 'weeks on this roster' : 'games'}">${p}%</span>`;
}

function teamWrapped(t) {
  const u = Object.entries(S.usage?.[t.rid] || {}).map(([pid, x]) => ({ pid, ...usageOf(t.rid, pid) }));
  if (!u.length) return '';
  const pool = u.filter(x => x.started && x.of >= minStartWeeks());
  const loyal = [...(pool.length ? pool : u.filter(x => x.started))].sort((a, b) => b.pct - a.pct || b.started - a.started)[0];
  const top = [...u].sort((a, b) => b.startPts - a.startPts)[0];
  const boom = [...u].sort((a, b) => b.best - a.best)[0];
  const wk = S.doneWeeks.map(w => ({ w, p: (S.matchups[w].find(m => m.roster_id === t.rid) || {}).points })).filter(x => x.p != null);
  const hi = [...wk].sort((a, b) => b.p - a.p)[0], lo = [...wk].sort((a, b) => a.p - b.p)[0];
  const won = getAwards().filter(a => a.rid === t.rid);
  const line = (k, v) => `<div class="wr-line"><span class="muted xs">${k}</span><span>${v}</span></div>`;
  return `<div class="wrapped">
    <h3>Season wrapped</h3>
    ${loyal ? line('Ride or die', `You started <b>${esc(P(loyal.pid).n)}</b> in ${Math.round(loyal.pct * 100)}% of your matchups`) : ''}
    ${top ? line('Carried by', `<b>${esc(P(top.pid).n)}</b>, ${fmt(top.startPts, 1)} pts in your lineup`) : ''}
    ${boom && boom.best ? line('Biggest game', `<b>${esc(P(boom.pid).n)}</b> dropped ${fmt(boom.best, 1)} in week ${boom.bestWeek}`) : ''}
    ${hi ? line('Best week', `${fmt(hi.p, 1)} in week ${hi.w}`) : ''}
    ${lo ? line('Worst week', `${fmt(lo.p, 1)} in week ${lo.w}`) : ''}
    ${won.length ? `<div class="wr-awards">${won.map(a => `<span class="wr-award">${a.icon} ${esc(a.title)}</span>`).join('')}</div>` : ''}
  </div>`;
}

// ---------- awards ----------
function weeklyGames() {
  const games = [];
  for (const w of S.doneWeeks) {
    const groups = {};
    for (const m of S.matchups[w] || []) if (m.matchup_id != null) (groups[m.matchup_id] ||= []).push(m);
    for (const g of Object.values(groups)) {
      if (g.length !== 2) continue;
      const [a, b] = g[0].points >= g[1].points ? g : [g[1], g[0]];
      games.push({ w, win: a, lose: b, margin: (a.points || 0) - (b.points || 0) });
    }
  }
  return games;
}
function topStarterOf(m) {
  let best = null;
  (m.starters || []).forEach((pid, i) => { const pts = m.starters_points?.[i] ?? 0; if (pid && pid !== '0' && (!best || pts > best.pts)) best = { pid, pts }; });
  return best;
}
function getAwards() {
  if (S.awards) return S.awards;
  const A = [], name = rid => esc(S.byRid[rid]?.name || 'Team ' + rid);
  const T = rid => S.byRid[rid];
  const allGames = weeklyGames().filter(g => g.win.points > 0 || g.lose.points > 0);
  const lastW = S.doneWeeks.length ? Math.max(...S.doneWeeks) : 0;
  const add = (icon, title, rid, stat, detail, kind = 'team', link = null, extra = {}) => { if (rid != null && S.byRid[rid]) A.push({ icon, title, rid, stat, detail, kind, link, ...extra }); };
  const mu = (w, rid) => ({ type: 'matchup', w, rid });

  // Pick one line from a bank. Seeded by league, season, week and the key (award + winner),
  // so it holds steady between refreshes and changes when the winner or the week changes.
  const seedBase = `${S.league.league_id}|${S.league.season}|${lastW}|`;
  const say = (key, opts) => {
    const list = opts.filter(Boolean);
    if (!list.length) return '';
    let h = 2166136261;
    for (const c of seedBase + key) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
    return list[(h >>> 0) % list.length];
  };

  // ---- context helpers: every fact below comes from the team's actual season ----
  const ordn = n => { const s = ['th', 'st', 'nd', 'rd'], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); };
  const regDone = lastW >= S.rsEnd;
  const nTeams = S.teams.length;
  const fate = rid => {
    const t = T(rid), P = S.playoffTeams;
    if (regDone) return t.seed <= P ? `made the playoffs as the ${ordn(t.seed)} seed` : t.seed === nTeams ? `finished last at ${rec(t)}` : `missed the playoffs at ${rec(t)}`;
    return t.seed <= P ? `sit ${ordn(t.seed)} at ${rec(t)}, in playoff position` : `sit ${ordn(t.seed)} at ${rec(t)}, outside the playoff spots`;
  };
  const made = rid => T(rid).seed <= S.playoffTeams;
  const last = rid => T(rid).seed === nTeams;
  const top = rid => T(rid).seed <= 2;
  const teamAvg = rid => avg(T(rid).scores);
  const leagueAvg = avg(S.teams.flatMap(t => t.scores));
  const pfRank = rid => [...S.teams].sort((a, b) => b.pf - a.pf).findIndex(t => t.rid === rid) + 1;
  const bottom = rid => T(rid).seed > nTeams - 2;
  const gameOf = (w, rid) => allGames.find(g => g.w === w && (g.win.roster_id === rid || g.lose.roster_id === rid));
  const resultLine = (w, rid) => {
    const g = gameOf(w, rid); if (!g) return '';
    const won = g.win.roster_id === rid, opp = won ? g.lose.roster_id : g.win.roster_id;
    return won ? `They beat ${name(opp)} by ${fmt(g.margin, 1)} that week.` : `They still lost to ${name(opp)} by ${fmt(g.margin, 1)}.`;
  };
  const beatCount = (w, rid, pts) => (S.matchups[w] || []).filter(m => m.roster_id !== rid && (m.points || 0) < pts).length;
  const before = (pick, list) => pick(list.filter(g => g.w < lastW));
  const takeover = (cur, prev, ridOf, valOf) => cur && prev && cur.w === lastW && ridOf(prev) !== ridOf(cur) ? { fresh: lastW, from: `${name(ridOf(prev))} (${valOf(prev)})` } : cur?.w === lastW ? { fresh: lastW } : {};
  // the season-outcome sentence, said a few different ways
  const fateLine = (key, rid, good, bad, worst) => made(rid) ? say(key + 'g', good) : last(rid) && worst ? say(key + 'w', worst) : say(key + 'b', bad);

  if (allGames.length) {
    const games = allGames;
    // 💔 Bad Beat
    const pickBB = l => [...l].sort((a, b) => b.lose.points - a.lose.points)[0];
    const bb = pickBB(games), L = bb.lose.roster_id, BWn = name(bb.win.roster_id);
    const bbBeat = beatCount(bb.w, L, bb.lose.points), bbOf = (S.matchups[bb.w] || []).length - 1;
    add('💔', 'Bad Beat', L, `Lost with ${fmt(bb.lose.points, 1)}`,
      `${say('bb1' + L, [
        `${fmt(bb.lose.points, 1)} points would have beaten ${bbBeat} of the other ${bbOf} teams in week ${bb.w}. They drew the one that put up ${fmt(bb.win.points, 1)}.`,
        `The highest losing score of the year: ${fmt(bb.lose.points, 1)}, good enough to beat ${bbBeat} of ${bbOf} teams that week. Unfortunately, they were playing ${BWn}.`,
        `Week ${bb.w}: dropped ${fmt(bb.lose.points, 1)}, lost by ${fmt(bb.win.points - bb.lose.points, 1)} to ${BWn}. Fantasy football is a cruel, cruel game.`,
      ])} ${fateLine('bb2' + L, L,
        [`It didn't sink them: they ${fate(L)}.`, `They recovered just fine and ${fate(L)}.`, `Scar tissue only: they ${fate(L)}.`],
        [`It hurt more in a season where they ${fate(L)}.`, `A preview of a season in which they ${fate(L)}.`, `They ${fate(L)}, and this one is still on the group-chat highlight reel.`],
        [`Then again, they ${fate(L)}, so the hits kept coming.`])}`,
      'team', mu(bb.w, L), takeover(bb, before(pickBB, games), g => g.lose.roster_id, g => fmt(g.lose.points, 1)));

    // 🦹 Highway Robbery
    const pickHR = l => [...l].sort((a, b) => a.win.points - b.win.points)[0];
    const hr = pickHR(games), W = hr.win.roster_id, HLn = name(hr.lose.roster_id);
    const hrLose = (S.matchups[hr.w] || []).filter(m => m.roster_id !== W && (m.points || 0) > hr.win.points).length;
    const onlyWin = T(W).h2h.w === 1;
    add('🦹', 'Highway Robbery', W, `Won with ${fmt(hr.win.points, 1)}`,
      `${say('hr1' + W, [
        `The lowest winning score of the year, ${fmt(leagueAvg - hr.win.points, 1)} under the league average. It loses to ${hrLose} of the other teams in week ${hr.w}, but they drew ${HLn} at ${fmt(hr.lose.points, 1)}.`,
        `${fmt(hr.win.points, 1)} points. A win. Both of those things are true. ${HLn} put up ${fmt(hr.lose.points, 1)} in week ${hr.w} to make it happen.`,
        `Week ${hr.w}: scored ${fmt(hr.win.points, 1)}, which beats almost nobody, and beat ${HLn}, who managed ${fmt(hr.lose.points, 1)}. Someone call the commissioner.`,
        `They'd have lost to ${hrLose} of the other teams that week. They didn't play any of them.`,
      ])} ${onlyWin
        ? say('hr2' + W, [`It was their only head-to-head win of the season. Frame it.`, `Their one and only head-to-head win all year. You take them how they come.`, `It remains their only head-to-head win of the season, so honestly: good for them.`])
        : fateLine('hr3' + W, W, [`They ${fate(W)}, and every win counts the same.`, `They ${fate(W)}. Nobody asks how.`], [`They ${fate(W)}.`, `It was one of the few bright spots for a team that ${fate(W)}.`])}`,
      'team', mu(hr.w, W), takeover(hr, before(pickHR, games), g => g.win.roster_id, g => fmt(g.win.points, 1)));

    // 💣 Biggest Blowout
    const pickBO = l => [...l].sort((a, b) => b.margin - a.margin)[0];
    const bo = pickBO(games), BW = bo.win.roster_id, BL = bo.lose.roster_id;
    add('💣', 'Biggest Blowout', BW, `Won by ${fmt(bo.margin, 1)}`,
      `${say('bo1' + BW, [
        `${fmt(bo.win.points, 1)}–${fmt(bo.lose.points, 1)} over ${name(BL)} in week ${bo.w}. Somebody check on ${name(BL)}.`,
        `Week ${bo.w}: beat ${name(BL)} by ${fmt(bo.margin, 1)}. That's not a win, that's a restraining order.`,
        `A ${fmt(bo.margin, 1)}-point beatdown of ${name(BL)} in week ${bo.w}. The mercy rule does not exist in this league, apparently.`,
        `${fmt(bo.win.points, 1)} to ${fmt(bo.lose.points, 1)}. ${name(BL)} was eliminated by halftime of the early games.`,
      ])}${bo.lose.points === T(BL).low ? ` It was ${name(BL)}'s worst week of the season, too.` : ''}${bo.win.points === T(BW).high ? ` And ${name(BW)}'s best.` : ''} ${name(BW)} ${fate(BW)}.`,
      'team', mu(bo.w, BW), takeover(bo, before(pickBO, games), g => g.win.roster_id, g => '+' + fmt(g.margin, 1)));

    // 😮‍💨 Photo Finish (a different game than Highway Robbery)
    const pickPF = l => [...l].filter(g => g.margin > 0 && g !== hr).sort((a, b) => a.margin - b.margin)[0];
    const pf = pickPF(games);
    if (pf) {
      const PW = pf.win.roster_id, PL = pf.lose.roster_id, yds = Math.max(1, Math.round(pf.margin * 10));
      add('😮‍💨', 'Photo Finish', PW, `Won by ${fmt(pf.margin, 2)}`,
        `${say('pf1' + PW, [
          `Beat ${name(PL)} ${fmt(pf.win.points, 1)}–${fmt(pf.lose.points, 1)} in week ${pf.w}. That's about ${yds} receiving yard${yds === 1 ? '' : 's'}. One more checkdown and it flips.`,
          `Week ${pf.w}: won by ${fmt(pf.margin, 2)} over ${name(PL)}, roughly ${yds} yards of difference. Monday night was not good for anyone's heart rate.`,
          `${fmt(pf.margin, 2)} points over ${name(PL)} in week ${pf.w}. Somewhere, a kicker's extra point is getting the credit.`,
        ])}${T(PW).h2h.w === 1 ? ' It was their only head-to-head win all year.' : ''} ${made(PL)
          ? say('pf2' + PL, [`No lasting damage for ${name(PL)}, who ${fate(PL)}.`, `${name(PL)} got over it and ${fate(PL)}.`])
          : say('pf3' + PL, [`${name(PL)} ${fate(PL)} and is probably still thinking about it.`, `${name(PL)} ${fate(PL)}. They remember. They always remember.`, `${name(PL)} ${fate(PL)}, and that bench decision still haunts them.`])}`,
        'team', mu(pf.w, PW), takeover(pf, before(pickPF, games), g => g.win.roster_id, g => '+' + fmt(g.margin, 2)));
    }

    // only win led by a TE / K / DEF
    const byPos = {};
    for (const g of games) { const ts = topStarterOf(g.win); if (!ts) continue; (byPos[P(ts.pid).pos] ||= []).push({ g, ts }); }
    for (const [pos, list] of Object.entries(byPos)) {
      if (new Set(list.map(x => x.g.win.roster_id)).size !== 1 || !['TE', 'K', 'DEF'].includes(pos)) continue;
      const x = list[0], who = pos === 'DEF' ? 'Defense' : pos === 'K' ? 'Kicker' : 'Tight End', R = x.g.win.roster_id;
      add(pos === 'K' ? '🦵' : pos === 'DEF' ? '🛡️' : '🎯', `Only Win Led by a ${who}`, R, `${esc(P(x.ts.pid).n)} ${fmt(x.ts.pts, 1)}`,
        `The only team all year to win a week where their top scorer was a ${pos}${list.length > 1 ? `, and they did it ${list.length} times` : ` (week ${x.g.w}, over ${name(x.g.lose.roster_id)})`}. ${say('pos' + R, [
          pos === 'K' ? 'Never let anyone tell you kickers don\u2019t matter.' : pos === 'DEF' ? 'Defense wins championships. Or at least one week.' : 'The tight end renaissance is real and it lives on this roster.',
          'Their other starters would like to thank him for the ride.',
          'Fantasy football: where anything can happen, and occasionally does.',
        ])}`, 'team', mu(x.g.w, R));
    }

    // 🫠 Won With a Zero
    const duds = games.map(g => { let d = null; (g.win.starters || []).forEach((pid, i) => { const p = g.win.starters_points?.[i] ?? 0; if (pid && pid !== '0' && (!d || p < d.p)) d = { pid, p }; }); return { g, d }; }).filter(x => x.d && x.d.p <= 0);
    if (duds.length && new Set(duds.map(x => x.g.win.roster_id)).size === 1) {
      const x = duds[0], R = x.g.win.roster_id;
      add('🫠', 'Won With a Zero', R, `${esc(P(x.d.pid).n)}: ${fmt(x.d.p, 1)}`,
        `The only team to win a week while starting someone who scored ${x.d.p < 0 ? 'negative' : 'zero'} points. They beat ${name(x.g.lose.roster_id)} by ${fmt(x.g.margin, 1)} anyway. ${say('zero' + R, ['Playing 9-on-10 and winning. Respect.', 'The rest of the lineup carried an empty roster spot.', `${esc(P(x.d.pid).n)} was technically present.`])}`,
        'team', mu(x.g.w, R));
    }
  }

  // scoring extremes
  const tw = S.teams.filter(t => t.scores.length);
  if (tw.length) {
    const weekOf = (rid, pts) => S.doneWeeks.find(w => (S.matchups[w] || []).some(m => m.roster_id === rid && m.points === pts));
    // 🚀 Moon Landing
    const hi = [...tw].sort((a, b) => b.high - a.high), lo = [...tw].sort((a, b) => a.low - b.low);
    const H = hi[0].rid, hw = weekOf(H, hi[0].high);
    const thr = hi[1] ? Math.floor(hi[1].high / 10 + 1) * 10 : 0;
    add('🚀', 'Moon Landing', H, `${fmt(hi[0].high, 1)} in week ${hw}`,
      `${thr && hi[0].high >= thr ? `The only team to break ${thr} in a week. ` : 'The highest score of the season. '}${say('ml' + H, [
        `That's ${fmt(hi[0].high - teamAvg(H), 1)} above their own weekly average. Everything hit at once.`,
        `${fmt(hi[0].high - teamAvg(H), 1)} points over their usual. Whatever they ate that Sunday, eat it again.`,
        `Their typical week is ${fmt(teamAvg(H), 1)}. This was not a typical week.`,
      ])} ${resultLine(hw, H)}${bottom(H) ? ' ' + say('mlb' + H, [`A rare peak in a season where they ${fate(H)}.`, `Proof it was in there somewhere, for a team that ${fate(H)}.`]) : ''}`,
      'team', mu(hw, H), hw === lastW ? { fresh: lastW } : {});
    // 🪦 Participation Trophy
    const LR = lo[0].rid, lw = weekOf(LR, lo[0].low);
    add('🪦', 'Participation Trophy', LR, `${fmt(lo[0].low, 1)} in week ${lw}`,
      bottom(LR)
        ? say('pt1' + LR, [
          `The lowest score of the season, and not exactly a one-off: they average ${fmt(teamAvg(LR), 1)} a week, ${ordn(pfRank(LR))} in points, and ${fate(LR)}.`,
          `${fmt(lo[0].low, 1)} in week ${lw}. For most teams that's rock bottom. For a team that averages ${fmt(teamAvg(LR), 1)} and ${fate(LR)}, it was a Tuesday.`,
          `The season low. Not a fluke, more of a mission statement: ${ordn(pfRank(LR))} in points, and they ${fate(LR)}.`,
          `${fmt(lo[0].low, 1)} points. The good news: it can't get worse. The bad news: they average ${fmt(teamAvg(LR), 1)} and ${fate(LR)}.`,
        ])
        : say('pt2' + LR, [
          `The lowest score of the season, from a team that usually shows up: they average ${fmt(teamAvg(LR), 1)} and ${fate(LR)}. ${resultLine(lw, LR)}`,
          `Week ${lw} was a ${fmt(lo[0].low, 1)}-point hiccup for a team that averages ${fmt(teamAvg(LR), 1)}. Let's never speak of it again. ${resultLine(lw, LR)}`,
          `Everyone has an off week. Theirs was just historically off. They ${fate(LR)}, so it worked out.`,
        ]),
      'team', mu(lw, LR), lw === lastW ? { fresh: lastW } : {});
    // 🧱 Mr. Consistent
    const floor = [...tw].sort((a, b) => b.low - a.low);
    if (floor[1] && floor[0].low > floor[1].low) {
      const F = floor[0].rid;
      add('🧱', 'Mr. Consistent', F, `Never below ${fmt(floor[0].low, 1)}`,
        `The best floor in the league. Next best: ${name(floor[1].rid)}, who bottomed out at ${fmt(floor[1].low, 1)}. ${fateLine('mc' + F, F,
          [`Steady paid off: they ${fate(F)}.`, `Boring? Maybe. Effective: they ${fate(F)}.`, `No drama, no duds, and they ${fate(F)}.`],
          [`Steady wasn't enough: they ${fate(F)}.`, `Reliably fine, which is how you ${fate(F).replace(/^missed/, 'miss')}.`, `Consistent, just consistently not quite enough: they ${fate(F)}.`])}`);
    }
    // 👑 Weekly Crown Collector
    const tops = {};
    for (const w of S.doneWeeks) { const ms = S.matchups[w] || []; if (!ms.length) continue; const t = ms.reduce((a, b) => (b.points || 0) > (a.points || 0) ? b : a); (tops[t.roster_id] ||= []).push(w); }
    const topS = Object.entries(tops).sort((a, b) => b[1].length - a[1].length);
    if (topS[0] && (!topS[1] || topS[0][1].length > topS[1][1].length)) {
      const C = Number(topS[0][0]), ws = topS[0][1];
      add('👑', 'Weekly Crown Collector', C, `${ws.length} weekly high scores`,
        `Led the whole league in weeks ${ws.join(', ')}. ${fateLine('cr' + C, C, [`They ${fate(C)}.`, `Unsurprisingly, they ${fate(C)}.`], [`Somehow they still ${fate(C)}.`, `And yet they ${fate(C)}. Explain that one.`])}`);
    }
  }

  const eff = S.teams.filter(t => t.ppts);
  if (eff.length) {
    // 😴 Snooze Button
    const bench = t => t.ppts - t.pf;
    const sz = [...eff].sort((a, b) => bench(b) - bench(a))[0], Z = sz.rid;
    const perWk = fmt(bench(sz) / Math.max(1, sz.scores.length), 1);
    add('😴', 'Snooze Button', Z, `${fmt(bench(sz), 1)} pts left on the bench`,
      `${say('sz1' + Z, [
        `That's ${perWk} points a week, ${pct(1 - sz.eff)} of what their roster could have scored.`,
        `${perWk} points a week, just sitting there. The bench was ready. The bench was ignored.`,
        `They left ${pct(1 - sz.eff)} of their possible points on the bench. That's a whole extra starter, every week.`,
        `${perWk} bench points a week. At some point the bench should get a vote.`,
      ])} ${fateLine('sz2' + Z, Z,
        [`They ${fate(Z)} anyway, but it didn't have to be this hard.`, `They ${fate(Z)} in spite of themselves.`],
        [`For a team that ${fate(Z)}, that's a lot of what-ifs.`, `They ${fate(Z)}. The answer was on the bench the whole time.`])}`);
    // 🧠 Lineup Genius
    const gn = [...eff].sort((a, b) => b.eff - a.eff)[0], G = gn.rid;
    add('🧠', 'Lineup Genius', G, `${pct(gn.eff)} of max points`,
      fateLine('lg' + G, G,
        [`Nobody set better lineups, and it showed: they ${fate(G)}.`, `Start/sit decisions so good they should be illegal. They ${fate(G)}.`, `They started the right guys almost every week and ${fate(G)}. Coaching matters.`],
        [`Nobody set better lineups. The roster was another story: they ${fate(G)}.`, `Perfect decisions with an imperfect roster: they ${fate(G)}.`, `They made the most of what they had. What they had wasn't much: they ${fate(G)}.`]));
  }
  // 🧲 Median Magnet
  if (S.hasMedian) {
    const mg = [...S.teams].sort((a, b) => b.med.l - a.med.l)[0], M = mg.rid;
    const g = mg.med.w + mg.med.l + mg.med.t;
    add('🧲', 'Median Magnet', M, `Below the median ${mg.med.l} of ${g} weeks`,
      mg.med.w === 0
        ? say('mm0' + M, [`Not one week above the league median. Average was the final boss, and it went undefeated. They ${fate(M)}.`, `Zero weeks above average. Not one. That takes commitment. They ${fate(M)}.`, `The median is undefeated against them this year. They ${fate(M)}.`])
        : say('mm1' + M, [`Lost to the league median more than anyone, beating it only ${mg.med.w} time${mg.med.w === 1 ? '' : 's'}. They ${fate(M)}.`, `Average was too high a bar ${mg.med.l} times. They ${fate(M)}.`, `${mg.med.l} losses to a number that isn't even a team. They ${fate(M)}.`]));
  }
  // 🥊 Punching Bag
  const bag = [...S.teams].sort((a, b) => b.pa - a.pa)[0], B = bag.rid;
  const paAvg = avg(S.teams.map(t => t.pa)), bagG = bag.h2h.w + bag.h2h.l + bag.h2h.t, bagExp = Math.round(bag.apPct * bagG);
  add('🥊', 'Punching Bag', B, `${fmt(bag.pa, 1)} points against`,
    `${say('pb' + B, [
      `Opponents scored ${fmt((bag.pa - paAvg) / Math.max(1, bag.scores.length), 1)} more per week against them than average.`,
      `Every opponent saved their best week for them, apparently: ${fmt((bag.pa - paAvg) / Math.max(1, bag.scores.length), 1)} points a week over the league norm.`,
      `Nobody faced a tougher slate. Opponents treated their matchup like a playoff game.`,
    ])} Their scoring alone says about ${bagExp}-${bagG - bagExp} head-to-head; they're ${rec(bag.h2h)}.`);
  // 🍀 Horseshoe / 🌧️ Black Cat
  const lucky = [...S.teams].sort((a, b) => b.luck - a.luck);
  const exp = t => Math.round(t.apPct * (t.h2h.w + t.h2h.l + t.h2h.t));
  if (lucky[0]?.luck > 0.5) {
    const t = lucky[0];
    add('🍀', 'Horseshoe Award', t.rid, `+${fmt(t.luck, 1)} lucky wins`,
      `Their scoring says about ${exp(t)} head-to-head wins; they have ${t.h2h.w}. ${fateLine('hs' + t.rid, t.rid,
        [`The schedule helped them ${fate(t.rid).replace('made', 'make')}.`, `They ${fate(t.rid)}. Don't ask questions, just enjoy it.`, `Lucky? Sure. Also, they ${fate(t.rid)}. Scoreboard.`],
        [`Even the luck couldn't save it: they ${fate(t.rid)}.`, `All that luck and they still ${fate(t.rid)}. Imagine without it.`])}`);
  }
  const unl = lucky[lucky.length - 1];
  if (unl?.luck < -0.5) {
    const more = exp(unl) - unl.h2h.w;
    add('🌧️', 'Black Cat Award', unl.rid, `${fmt(unl.luck, 1)} wins vs. expected`,
      `Scored like a team with about ${exp(unl)} head-to-head wins, but has ${unl.h2h.w}. ${fateLine('bc' + unl.rid, unl.rid,
        [`They ${fate(unl.rid)} regardless. Imagine with normal luck.`, `They ${fate(unl.rid)} anyway, out of spite.`],
        [`Average luck would have been worth about ${more} more win${more === 1 ? '' : 's'}; instead they ${fate(unl.rid)}.`, `Somebody check under their ladder. They ${fate(unl.rid)}.`, `Every bad bounce found them. About ${more} win${more === 1 ? '' : 's'} worth, and they ${fate(unl.rid)}.`])}`);
  }
  // 📉 Free Fall
  let fall = null, second = 0;
  for (const t of S.teams) {
    let cur = 0, start = 0;
    for (const w of S.doneWeeks) {
      const g = gameOf(w, t.rid); if (!g) continue;
      if (g.lose.roster_id === t.rid && g.margin > 0) { if (!cur) start = w; cur++; if (!fall || cur > fall.n) { if (fall && fall.rid !== t.rid) second = Math.max(second, fall.n); fall = { rid: t.rid, n: cur, from: start, to: w }; } else if (fall.rid !== t.rid) second = Math.max(second, cur); }
      else cur = 0;
    }
  }
  if (fall && fall.n >= 3 && fall.n > second) {
    const live = fall.to === lastW, F = fall.rid;
    add('📉', 'Free Fall', F, `${fall.n} straight losses`,
      `Lost every head-to-head game from week ${fall.from} to week ${fall.to}${live ? ', and the streak is still alive' : ''}. The next-longest skid in the league was ${second}. ${say('ff' + F, [
        live ? 'Thoughts and prayers.' : 'It did eventually end. Eventually.',
        'At some point it stops being a slump and becomes a lifestyle.',
        `That's ${fall.n} Mondays in a row of checking the score and sighing.`,
      ])}`, 'team', null, live ? { fresh: lastW } : {});
  }

  // ---- player awards ----
  const all = [];
  for (const t of S.teams) for (const pid of Object.keys(S.usage?.[t.rid] || {})) { const u = usageOf(t.rid, pid); if (u) all.push({ rid: t.rid, pid, ...u }); }
  const teamPts = {}; all.forEach(x => { teamPts[x.rid] = (teamPts[x.rid] || 0) + x.startPts; });
  const startedWeeks = (rid, pid) => S.doneWeeks.filter(w => ((S.matchups[w] || []).find(m => m.roster_id === rid)?.starters || []).includes(pid));
  // 🐐 The GOAT
  const tot = {};
  for (const x of all) { const e = (tot[x.pid] ||= { pid: x.pid, total: 0, byTeam: {} }); e.total += x.startPts; e.byTeam[x.rid] = (e.byTeam[x.rid] || 0) + x.startPts; }
  const ranked = Object.values(tot).sort((a, b) => b.total - a.total);
  if (ranked[0]?.total > 0) {
    const g = ranked[0], [gr, gp] = Object.entries(g.byTeam).sort((a, b) => b[1] - a[1])[0], R = Number(gr), pn = esc(P(g.pid).n);
    const share = teamPts[R] ? gp / teamPts[R] : 0;
    add('🐐', 'The GOAT', R, `${pn}: ${fmt(gp, 1)} pts`,
      `The league's top scorer in a starting lineup${ranked[1] ? `, ${fmt(g.total - ranked[1].total, 1)} ahead of ${esc(P(ranked[1].pid).n)}` : ''}, good for ${Math.round(share * 100)}% of ${name(R)}'s starting points. ${fateLine('goat' + R, R,
        [`He carried them, and they ${fate(R)}.`, `Having him is basically cheating, and they ${fate(R)}.`, `${pn} plus a supporting cast: they ${fate(R)}.`],
        [`He did his part. The rest of the roster didn't: they ${fate(R)}.`, `The best player in the league, on a team that ${fate(R)}. ${pn} deserves better.`, `Peak "one guy can't do it alone" energy: they ${fate(R)}.`, `${pn} is the MVP. His teammates are the reason he's lonely: they ${fate(R)}.`],
        [`The league's best player on the league's worst team. ${pn} would like a trade.`])}`,
      'player', { type: 'player', pid: g.pid });
  }
  // 🏋️ Carry Job
  const carry = all.filter(x => teamPts[x.rid] > 0 && x.started >= Math.max(4, S.doneWeeks.length * 0.5)).map(x => ({ ...x, share: x.startPts / teamPts[x.rid] })).sort((a, b) => b.share - a.share)[0];
  if (carry) {
    const C = carry.rid, pn = esc(P(carry.pid).n), restPer = (teamPts[C] - carry.startPts) / Math.max(1, T(C).scores.length);
    add('🏋️', 'Carry Job', C, `${pn}: ${Math.round(carry.share * 100)}% of the points`,
      `${fmt(carry.startPts, 1)} of their ${fmt(teamPts[C], 1)} starting points. The rest of the lineup put up ${fmt(restPer, 1)} a week combined. ${fateLine('cj' + C, C,
        [`It worked: they ${fate(C)}.`, `Ride the horse that got you there: they ${fate(C)}.`],
        [`It wasn't enough: they ${fate(C)}.`, `${pn} is tired. They ${fate(C)}.`, `Somebody get ${pn} some help. They ${fate(C)}.`])}`,
      'player', { type: 'player', pid: carry.pid });
  }
  // 🙈 Blind Faith
  const lb = all.filter(x => x.started >= Math.max(4, S.doneWeeks.length * 0.5)).sort((a, b) => a.startPts / a.started - b.startPts / b.started)[0];
  if (lb) {
    const ws = startedWeeks(lb.rid, lb.pid); let w = 0, l = 0;
    ws.forEach(x => { const g = gameOf(x, lb.rid); if (!g || !g.margin) return; if (g.win.roster_id === lb.rid) w++; else l++; });
    const pn = esc(P(lb.pid).n);
    add('🙈', 'Blind Faith', lb.rid, `${pn}: ${fmt(lb.startPts / lb.started, 1)} a start`,
      `The lowest average of any regular starter, and they started him ${lb.started} times anyway. They went ${w}-${l} head-to-head in those weeks. ${say('bf' + lb.rid, [
        'Loyalty is a virtue. Probably.',
        `"This is the week ${pn} breaks out." (It was not the week.)`,
        'Some call it stubborn. They call it conviction.',
        'Week after week, the hope never died. The points did.',
      ])}`, 'player', { type: 'player', pid: lb.pid });
  }
  // 🎆 One-Hit Wonder
  const ohw = all.filter(x => x.best >= 25 && x.started >= 3).map(x => ({ ...x, share: x.best / x.startPts })).sort((a, b) => b.share - a.share)[0];
  if (ohw) {
    const pn = esc(P(ohw.pid).n);
    add('🎆', 'One-Hit Wonder', ohw.rid, `${pn}: ${fmt(ohw.best, 1)} in week ${ohw.bestWeek}`,
      `In his other ${ohw.started - 1} starts he averaged ${fmt((ohw.startPts - ohw.best) / (ohw.started - 1), 1)}. ${resultLine(ohw.bestWeek, ohw.rid)} ${say('ohw' + ohw.rid, [
        'One week of glory, and they kept starting him chasing it.',
        'Lightning in a bottle. The bottle has been empty since.',
        `Week ${ohw.bestWeek} ${pn} and every-other-week ${pn} are two different people.`,
      ])}`, 'player', mu(ohw.bestWeek, ohw.rid), ohw.bestWeek === lastW ? { fresh: lastW } : {});
  }
  // 🥶 Dud of the Year
  let dud = null;
  for (const w of S.doneWeeks) for (const m of S.matchups[w] || []) (m.starters || []).forEach((pid, i) => { const p = m.starters_points?.[i]; if (pid && pid !== '0' && p != null && (!dud || p < dud.p)) dud = { pid, p, w, rid: m.roster_id }; });
  if (dud) {
    const g = gameOf(dud.w, dud.rid), lostBy = g && g.lose.roster_id === dud.rid ? g.margin : null, pn = esc(P(dud.pid).n);
    add('🥶', 'Dud of the Year', dud.rid, `${pn}: ${fmt(dud.p, 1)}`,
      `The worst start of the season, in week ${dud.w}. ${lostBy == null
        ? say('dw' + dud.rid, ['They won anyway, so no harm done. Mostly.', 'The team bailed him out. He owes them dinner.', 'They still won, which is the only reason this is funny.'])
        : lostBy < 10 ? say('dc' + dud.rid, [`They lost by ${fmt(lostBy, 1)}, so a benchwarmer with a pulse would have flipped it.`, `They lost by ${fmt(lostBy, 1)}. An empty roster spot would have done better.`])
          : lostBy >= 40 ? say('db' + dud.rid, [`They lost by ${fmt(lostBy, 1)}, so he was far from the only problem.`, `They lost by ${fmt(lostBy, 1)}. He was the worst part of a bad day, which is saying something.`])
            : `They lost by ${fmt(lostBy, 1)}. ${pn} has some explaining to do.`}`,
      'player', mu(dud.w, dud.rid), dud.w === lastW ? { fresh: lastW } : {});
  }
  // 🦸 Waiver Wire Hero
  let hero = null;
  for (const t of S.txns) {
    if (!['waiver', 'free_agent'].includes(t.type)) continue;
    for (const [pid, rid] of Object.entries(t.adds || {})) {
      let pts = 0, n = 0;
      for (const w of S.doneWeeks) if (w >= (t.leg || 0)) { const m = (S.matchups[w] || []).find(x => x.roster_id === rid); const i = (m?.starters || []).indexOf(pid); if (i >= 0) { pts += m.starters_points?.[i] || 0; n++; } }
      if (!hero || pts > hero.pts) hero = { pid, rid, pts, n, bid: t.settings?.waiver_bid, w: t.leg, type: t.type };
    }
  }
  if (hero && hero.pts > 0) {
    const pn = esc(P(hero.pid).n);
    add('🦸', 'Waiver Wire Hero', hero.rid, `${pn}: ${fmt(hero.pts, 1)} pts`,
      `Picked up in week ${hero.w} ${hero.bid ? `for $${hero.bid}` : hero.type === 'free_agent' ? 'for free' : 'off waivers'}, then gave them ${fmt(hero.pts / Math.max(1, hero.n), 1)} a start over ${hero.n} starts. ${say('wh' + hero.rid, [
        'No other pickup came close.',
        'The other 11 managers saw him on the wire too. Just saying.',
        hero.bid ? `$${hero.bid} well spent.` : 'Best free thing in the league.',
        'Somewhere, the manager who dropped him is pretending it didn\u2019t happen.',
      ])}`, 'player', { type: 'player', pid: hero.pid });
  }
  // 🕵️ The Heist
  let heist = null;
  for (const t of S.txns.filter(x => x.type === 'trade')) {
    const side = rid => { let pts = 0; for (const [pid, r] of Object.entries(t.adds || {})) if (r === rid) for (const w of S.doneWeeks) if (w >= (t.leg || 0)) { const m = (S.matchups[w] || []).find(x => x.roster_id === rid); const i = (m?.starters || []).indexOf(pid); if (i >= 0) pts += m.starters_points?.[i] || 0; } return pts; };
    const sides = (t.roster_ids || []).map(rid => ({ rid, pts: side(rid) })).sort((a, b) => b.pts - a.pts);
    if (sides.length >= 2) { const gap = sides[0].pts - sides[1].pts; if (!heist || gap > heist.gap) heist = { ...sides[0], other: sides[1].rid, otherPts: sides[1].pts, gap, w: t.leg, id: t.transaction_id }; }
  }
  if (heist && heist.gap > 20) {
    const H = heist.rid, O = heist.other;
    add('🕵️', 'The Heist', H, `+${fmt(heist.gap, 1)} pts from one trade`,
      `Since their week-${heist.w} deal, ${name(H)} has gotten ${fmt(heist.pts, 1)} starting points out of it, while ${name(O)} got ${fmt(heist.otherPts, 1)}. ${say('hs' + H, [
        `${name(O)} accepted. Nobody forced them.`,
        `Somewhere, ${name(O)} is re-reading the trade notification.`,
        'Robbery in broad daylight, with a trade notification as the getaway car.',
        `${name(O)} would like a word with the trade veto button.`,
      ])} ${name(H)} ${fate(H)}.`,
      'player', { type: 'trade', id: heist.id });
  }
  // 🐑 Fleece of the Year
  const vt = DPV ? gradeTrades().filter(t => t.vWinner).sort((a, b) => b.gapPct - a.gapPct)[0] : null;
  if (vt && vt.gapPct >= 0.3) {
    const w = vt.sides.find(x => x.rid === vt.vWinner), lo = vt.sides.filter(x => x !== w), lon = lo.map(x => name(x.rid)).join(' and ');
    add('🐑', 'Fleece of the Year', w.rid, `${Math.round(w.share * 100)}% of the value`,
      `Their ${esc(vt.season)} week-${vt.week} deal with ${lon} is the most one-sided trade by today's dynasty values: ${kfmt(w.dv)} received against ${kfmt(sum(lo.map(x => x.dv)))}.${w.fit ? ` ${w.fit.text}.` : ''} ${say('fl' + w.rid, [
        `${lon} got sheared.`,
        'Baa.',
        `${lon} might want a second opinion before the next one.`,
      ])}`, 'player', { type: 'trade', id: vt.id });
  }
  // 🔮 Crystal Ball: best taxi squad by dynasty value
  if (DPV && S.league.settings?.taxi_slots) {
    const tp = taxiPower();
    if (tp[0]?.total > 0 && (!tp[1] || tp[0].total > tp[1].total)) {
      const r = tp[0], best = r.ps[0];
      add('🔮', 'Crystal Ball', r.t.rid, `${kfmt(r.total)} in taxi value`,
        `The most valuable taxi squad in the league${tp[1] ? `, ${kfmt(r.total - tp[1].total)} ahead of ${name(tp[1].t.rid)}` : ''}, led by ${esc(P(best.p).n)} (${kfmt(best.v)}). ${say('cb' + r.t.rid, [
          'The future is bright. Sunglasses recommended.',
          'Somebody did their rookie homework.',
          made(r.t.rid) ? `And they ${fate(r.t.rid)} this year. Greedy.` : `This year they ${fate(r.t.rid)}. Next year is a different story.`,
          'Patience: the rarest skill in dynasty football.',
        ])}`, 'team', { type: 'tab', tab: 'taxi' });
    }
  }
  // 🚕 Taxi Hoarder
  if (S.league.settings?.taxi_slots) {
    const th = [...S.teams].sort((a, b) => b.taxi.length - a.taxi.length);
    if (th[0].taxi.length > (th[1]?.taxi.length ?? -1)) {
      const t = th[0], ages = t.taxi.map(p => P(p).a).filter(Boolean), o = DPV ? computeOutlook()[t.rid] : null;
      add('🚕', 'Taxi Hoarder', t.rid, `${t.taxi.length} of ${S.league.settings.taxi_slots} taxi spots`,
        `The fullest taxi squad in the league${ages.length ? `, average age ${avg(ages).toFixed(1)}` : ''}. ${o?.label === 'Rebuilding'
          ? say('tx1' + t.rid, ['For a rebuilding team, that is the plan.', 'The future is bright. The present is the taxi squad.'])
          : o?.label === 'Contender' ? say('tx2' + t.rid, ['A contender stocking the future at the same time. Ambitious.', 'Win now and later. Greedy, in a good way.'])
            : say('tx3' + t.rid, ['Investing in the future, allegedly.', 'Uber would like a word about their fleet size.', 'Every seat filled. Meter is running.'])}`,
        'team', { type: 'tab', tab: 'taxi' });
    }
  }
  // spread awards around: at most 3 team awards and 3 player awards per team
  const per = {};
  return (S.awards = A.filter(a => { const k = a.rid + a.kind; per[k] = (per[k] || 0) + 1; return per[k] <= 3; }));
}

function awardLink(l) {
  if (!l) return '';
  if (l.type === 'matchup' && l.w) return `<button class="aw-link" data-matchup="${l.w}|${l.rid}">View matchup →</button>`;
  if (l.type === 'trade' && l.id) return `<button class="aw-link" data-trade="${esc(l.id)}">View trade →</button>`;
  if (l.type === 'player') return `<button class="aw-link" data-player="${esc(l.pid)}">View player →</button>`;
  if (l.type === 'tab') return `<button class="aw-link" data-tab="${esc(l.tab)}">See taxi squads →</button>`;
  return '';
}

// box score for one team's game in a week
function openMatchup(w, rid, season) {
  const past = season && season !== String(S.league.season) ? S.archive?.seasons[season] : null;
  if (season && season !== String(S.league.season) && !past) return;
  const list = (past ? past.matchups : S.matchups)[w] || [];
  const rsEnd = past ? past.start - 1 : S.rsEnd;
  const tagOf = r => {
    if (!past) return teamTag(r);
    const uid = past.owner[r], u = past.users[uid] || {};
    const t = { ...labelsFor(u, r), avatar: avatarUrl(u.metadata?.avatar || u.avatar) };
    return `<button class="teamtag" data-mgr="${esc(uid)}">${teamAvatar(t, 'sm')}<span>${esc(t.name)}</span></button>`;
  };
  const me = list.find(m => m.roster_id === rid);
  if (!me) return;
  const opp = me.matchup_id != null ? list.find(m => m.matchup_id === me.matchup_id && m.roster_id !== rid) : null;
  const sides = [me, opp].filter(Boolean).sort((a, b) => (b.points || 0) - (a.points || 0));
  const col = m => {
    const t = S.byRid[m.roster_id];
    const won = sides.length === 2 && m === sides[0] && sides[0].points !== sides[1].points;
    const starters = (m.starters || []).map((pid, i) => ({ pid, pts: m.starters_points?.[i] ?? 0 })).filter(x => x.pid && x.pid !== '0');
    const bench = (m.players || []).filter(p => !(m.starters || []).includes(p)).map(pid => ({ pid, pts: m.players_points?.[pid] })).filter(x => x.pts != null).sort((a, b) => b.pts - a.pts);
    const row = x => playerRow(x.pid, `<span class="pts"><b>${fmt(x.pts, 1)}</b></span>`);
    return `<div class="bx ${won ? 'won' : ''}">
      <div class="bx-h">${tagOf(m.roster_id)}<div class="bx-score">${fmt(m.points || 0)}</div></div>
      ${won ? '<span class="verdict w">Won</span>' : sides.length === 2 ? '<span class="verdict l">Lost</span>' : ''}
      <h3>Starters</h3><div class="plist">${starters.map(row).join('')}</div>
      ${bench.length ? `<h3>Bench</h3><div class="plist dim">${bench.map(row).join('')}</div>` : ''}
    </div>`;
  };
  const m = document.createElement('div');
  m.className = 'pmodal';
  m.innerHTML = `<div class="drawer-bg" data-pclose></div>
    <div class="pcard wide">
      <button class="x" data-pclose aria-label="Close">✕</button>
      <h2>${past ? esc(season) + ' · ' : ''}Week ${w} ${w > rsEnd ? 'playoffs' : 'matchup'}</h2>
      ${sides.length === 2 ? `<p class="muted">Decided by ${fmt(Math.abs((sides[0].points || 0) - (sides[1].points || 0)), 2)} points</p>` : ''}
      <div class="bxs">${sides.map(col).join('')}</div>
    </div>`;
  document.body.appendChild(m);
  document.body.classList.add('noscroll');
}

// One team's trades, one row each: what they got, what they gave, and the return on both scales.
function openTradeLedger(rid) {
  const t = S.byRid[rid]; if (!t) return;
  const trades = gradeTrades().filter(x => x.sides.some(s => s.rid === rid)).sort((a, b) => a.when - b.when);
  const assets = s => [
    ...s.players.map(x => esc(P(x.pid).n)),
    ...s.picks.map(p => {
      const lbl = `${esc(p.season)} ${ORD[p.round] || p.round + 'th'}`;
      if (!p.became?.pid) return lbl;
      return p.became.by === s.rid ? `${lbl} (${esc(P(p.became.pid).n)})` : `${lbl} (flipped before the draft; became ${esc(P(p.became.pid).n)} for ${esc(S.byRid[p.became.by]?.name || 'another team')})`;
    }),
    ...(s.faab ? [`$${s.faab} FAAB`] : []),
  ].join(', ') || '—';
  let totGot = 0, totGave = 0, totDv = 0, wins = 0, losses = 0;
  const rows = trades.map(x => {
    const me = x.sides.find(s => s.rid === rid), others = x.sides.filter(s => s !== me);
    const gave = sum(others.map(o => o.value)) / Math.max(1, others.length);
    const net = me.value - gave;
    totGot += me.value; totGave += gave; totDv += me.dvEdge || 0;
    if (net > 0.05) wins++; else if (net < -0.05) losses++;
    const even = Math.abs(net) < 0.05, dv = me.dvEdge || 0;
    return `<tr>
      <td class="l nowrap" data-l="When"><b>${esc(x.season)}</b> wk ${x.week}</td>
      <td class="l" data-l="With">${others.map(o => teamTag(o.rid)).join(' ')}</td>
      <td class="l wrap" data-l="Deal"><span class="muted xs">Got</span> ${assets(me)}<br><span class="muted xs">Gave</span> ${others.map(assets).join(' · ')}</td>
      <td data-l="Got pts">${fmt(me.value, 1)}</td><td data-l="Gave pts">${fmt(gave, 1)}</td>
      <td data-l="Net" class="b ${even ? 'muted' : net > 0 ? 'up' : 'down'}">${even ? '0.0' : (net > 0 ? '+' : '') + fmt(net, 1)}</td>
      ${DPV ? `<td data-l="Value" class="${Math.abs(dv) < 1 ? 'muted' : dv > 0 ? 'up' : 'down'}">${Math.abs(dv) < 1 ? '0' : (dv > 0 ? '+' : '−') + kfmt(Math.abs(dv))}</td>` : ''}
      <td data-l=""><button class="aw-link sm" data-trade="${esc(x.id)}">View</button></td>
    </tr>`;
  }).join('');
  const net = totGot - totGave;
  const m = document.createElement('div');
  m.className = 'pmodal';
  m.innerHTML = `<div class="drawer-bg" data-pclose></div>
    <div class="pcard wide xl">
      <button class="x" data-pclose aria-label="Close">✕</button>
      <div class="dh">${teamAvatar(t, 'lg')}<div><h2>${esc(t.name)} trades</h2><div class="muted">${trades.length} trade${trades.length === 1 ? '' : 's'} · ${wins} won · ${losses} lost · ${trades.length - wins - losses} even, on points</div></div></div>
      <div class="tc-stats wide">
        <div><b>${fmt(totGot, 1)}</b><span>Pts from what they got</span></div>
        <div><b>${fmt(totGave, 1)}</b><span>Pts from what they gave</span></div>
        <div><b class="${net >= 0 ? 'up' : 'down'}">${net >= 0 ? '+' : ''}${fmt(net, 1)}</b><span>Net points</span></div>
        ${DPV ? `<div><b class="${totDv >= 0 ? 'up' : 'down'}">${totDv >= 0 ? '+' : '−'}${kfmt(Math.abs(totDv))}</b><span>Net dynasty value</span></div>` : ''}
      </div>
      <div class="table-wrap"><table class="tbl compact tl">
        <thead><tr><th class="l">When</th><th class="l">With</th><th class="l">Deal</th><th title="Starting-lineup points the players they got have scored for them since">Got pts</th><th title="Starting-lineup points the players they gave up have scored for the other side since">Gave pts</th><th>Net</th>${DPV ? '<th title="Dynasty value received minus value sent, at today\'s values">Value</th>' : ''}<th></th></tr></thead>
        <tbody>${rows || '<tr><td colspan="9" class="l muted">No trades yet.</td></tr>'}</tbody>
      </table></div>
      <p class="muted xs note">Points are what each side's players scored in a starting lineup after the trade (rookies from traded picks included). Value compares today's dynasty value of what they got and gave.</p>
    </div>`;
  document.body.appendChild(m);
  document.body.classList.add('noscroll');
}

function goToTrade(id) {
  S.tab = 'trades'; closeDrawer(); closePlayer(true);
  S.scrollTo = `trade-${id}`;
  render();
}

function viewAwards() {
  if (!S.doneWeeks.length) return `<div class="card empty">Awards show up once a few weeks are in the books.</div>`;
  const A = getAwards();
  const card = a => `<div class="award ${a.kind}">
      <div class="aw-icon">${a.icon}</div>
      <div class="aw-body"><div class="aw-title">${esc(a.title)}</div>${teamTag(a.rid)}<div class="aw-stat">${a.stat}</div>${a.fresh ? `<div class="aw-new">🆕 New in week ${a.fresh}${a.from ? `, took it from ${a.from}` : ''}</div>` : ''}<p class="muted">${a.detail}</p>${awardLink(a.link)}</div>
    </div>`;
  const counts = {}; A.forEach(a => { counts[a.rid] = (counts[a.rid] || 0) + 1; });
  const most = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return `
    <div class="card award-hero">
      <h2>${esc(S.league.season)} season awards</h2>
      <p class="muted">Through week ${Math.max(0, ...S.doneWeeks)} of the regular season. Every award is recalculated from the matchups, lineups and transactions each time the dashboard loads, so they change hands as the season goes${most ? `. Most decorated right now: ${teamTag(Number(most[0]))} with ${most[1]}` : ''}.${A.some(a => a.fresh) ? ` ${A.filter(a => a.fresh).length} changed hands or were set in the latest week.` : ''}</p>
    </div>
    <h3 class="sect">Team awards</h3>
    <div class="awards">${A.filter(a => a.kind === 'team').map(card).join('')}</div>
    <h3 class="sect">Player awards</h3>
    <div class="awards">${A.filter(a => a.kind === 'player').map(card).join('')}</div>
    ${startLeaders()}`;
}

function startLeaders() {
  const rows = [];
  const min = minStartWeeks();
  for (const t of S.teams) for (const pid of Object.keys(S.usage?.[t.rid] || {})) { const u = usageOf(t.rid, pid); if (u && u.started && u.of >= min) rows.push({ t, pid, ...u }); }
  rows.sort((a, b) => b.pct - a.pct || b.started - a.started || b.startPts - a.startPts);
  return `<div class="card">
    <div class="card-h"><h2>Start % leaders</h2><span class="muted xs">How often each team started each player, ${S.hasRosterWeeks ? 'out of the weeks he was on their roster' : 'out of their regular-season games'}. Only players on the roster at least ${min} weeks qualify.</span></div>
    <div class="table-wrap"><table class="tbl compact">
      <thead><tr><th class="l">Player</th><th class="l">Team</th><th>Start %</th><th>Started</th><th>Pts as starter</th><th>Avg</th></tr></thead>
      <tbody>${rows.slice(0, 25).map(r => `<tr>
        <td class="l"><button class="plink" data-player="${esc(r.pid)}">${posBadge(P(r.pid).pos)} ${esc(P(r.pid).n)}</button></td>
        <td class="l">${teamTag(r.t.rid)}</td>
        <td>${startPill(r.t.rid, r.pid)}</td><td>${r.started}/${r.of}</td><td>${fmt(r.startPts, 1)}</td><td>${fmt(r.startPts / r.started, 1)}</td>
      </tr>`).join('')}</tbody>
    </table></div>
  </div>`;
}

// ---------- taxi squads ----------
function saveTaxiHistory() {
  if (!S.week || !S.league) return;
  const key = `taxiHist:${S.league.league_id}`;
  let h = {};
  try { h = JSON.parse(store.get(key) || '{}') || {}; } catch { h = {}; }
  // shared history (saved daily on the server) first, then this visit's live rosters for the current week
  const shared = S.sharedTaxi?.league_id === S.league.league_id ? S.sharedTaxi.weeks || {} : {};
  for (const [k, v] of Object.entries(shared)) {
    const [yr, wk] = k.split('-');
    if (yr === String(S.league.season)) h[Number(wk)] = Object.fromEntries(Object.entries(v).map(([rid, x]) => [rid, x.taxi || []]));
  }
  h[S.week] = Object.fromEntries(S.teams.map(t => [t.rid, t.taxi]));
  store.set(key, JSON.stringify(h));
  // Fill in unsaved weeks after the taxi deadline: no one can be added to a taxi squad after it,
  // so a player on taxi now was on taxi every week since, for the weeks he was on that roster.
  const dl = Number(S.league.settings?.taxi_deadline) || 0;
  S.taxiInferred = {};
  const full = { ...h };
  if (dl) {
    for (const w of S.doneWeeks) {
      if (w <= dl || full[w]) continue;
      const ms = S.matchups[w] || [];
      if (!ms.some(m => Array.isArray(m.players))) continue;
      full[w] = Object.fromEntries(S.teams.map(t => {
        const m = ms.find(x => x.roster_id === t.rid);
        return [t.rid, t.taxi.filter(p => (m?.players || []).includes(p) && !(m?.starters || []).includes(p))];
      }));
      S.taxiInferred[w] = true;
    }
  }
  S.taxiHist = full;
  S.taxiSaved = Object.keys(h).map(Number);
}

// Players seen on a taxi squad in one saved week and on the active roster in a later one.
function taxiCallups() {
  const h = S.taxiHist || {};
  const weeks = Object.keys(h).map(Number).sort((a, b) => a - b);
  if (weeks.length < 2) return '';
  const rows = [];
  for (const t of S.teams) {
    const ids = new Set(weeks.flatMap(w => h[w]?.[t.rid] || h[w]?.[String(t.rid)] || []));
    for (const pid of ids) {
      const onTaxi = weeks.filter(w => (h[w]?.[t.rid] || h[w]?.[String(t.rid)] || []).includes(pid));
      const first = onTaxi[0];
      const rostered = w => w === S.week ? t.players.includes(pid) : ((S.matchups[w] || []).find(m => m.roster_id === t.rid)?.players || t.players).includes(pid);
      const up = weeks.filter(w => w > first && !onTaxi.includes(w) && rostered(w));
      if (!up.length) continue;
      rows.push({ t, pid, taxiWeeks: onTaxi, upWeeks: up, now: t.taxi.includes(pid) ? 'Back on taxi' : t.players.includes(pid) ? 'Active' : 'Gone' });
    }
  }
  rows.sort((a, b) => b.upWeeks[0] - a.upWeeks[0]);
  return `<div class="card">
    <div class="card-h"><h2>Taxi call-ups</h2><span class="muted xs">From taxi squads for weeks ${weeks[0]}–${weeks[weeks.length - 1]}</span></div>
    ${rows.length ? `<div class="table-wrap"><table class="tbl compact">
      <thead><tr><th class="l">Player</th><th class="l">Team</th><th>Weeks on taxi</th><th>Called up</th><th>Weeks active since</th><th class="l">Now</th></tr></thead>
      <tbody>${rows.map(r => `<tr><td class="l"><button class="plink" data-player="${esc(r.pid)}">${posBadge(P(r.pid).pos)} ${esc(P(r.pid).n)}</button></td><td class="l">${teamTag(r.t.rid)}</td>
        <td>${r.taxiWeeks.length}</td><td>Week ${r.upWeeks[0]}</td><td>${r.upWeeks.length}</td><td class="l"><span class="slot ${r.now === 'Active' ? 'start' : r.now === 'Back on taxi' ? 'taxi' : 'none'}">${r.now}</span></td></tr>`).join('')}</tbody>
    </table></div>` : '<p class="empty">No one has been called up from a taxi squad in the saved weeks yet.</p>'}
  </div>`;
}

// Taxi squads ranked by today's dynasty value (DynastyProcess), with each team's wider young core.
function taxiPower() {
  const years = S.league.settings?.taxi_years || 2;
  return S.teams.map(t => {
    const ps = t.taxi.map(p => ({ p, v: playerValue(p) })).sort((a, b) => b.v - a.v);
    const total = sum(ps.map(x => x.v));
    const young = t.players.filter(p => !t.taxi.includes(p) && !t.reserve.includes(p) && P(p).x != null && P(p).x < years && !['K', 'DEF'].includes(P(p).pos)).map(p => ({ p, v: playerValue(p) })).sort((a, b) => b.v - a.v);
    return { t, ps, total, young, youngV: sum(young.map(x => x.v)) };
  }).sort((a, b) => b.total - a.total || b.youngV - a.youngV);
}

function taxiPowerCard() {
  if (!DPV) return '';
  const core = S.tprMode === 'core';
  const score = r => core ? r.total + r.youngV : r.total;
  const rows = taxiPower().sort((a, b) => score(b) - score(a));
  const maxCore = Math.max(1, ...rows.map(r => r.total + r.youngV));
  // tiers by rank, in quarters of the league
  const q = Math.max(1, Math.round(rows.length / 4));
  const tier = i => i < q ? ['🔥 Loaded', 'hot'] : i < 2 * q ? ['📈 Promising', 'good'] : i < 3 * q ? ['🎟️ Lottery tickets', 'meh'] : ['🪫 Running on fumes', 'cold'];
  const chip = x => `<button class="tchip" data-player="${esc(x.p)}">${posBadge(P(x.p).pos)}<span>${esc(P(x.p).n)}</span><span class="tval">${kfmt(x.v)}</span></button>`;
  return `<div class="card">
    <div class="card-h"><h2>Taxi power rankings</h2><div class="seg"><button data-tpr="taxi" class="${core ? '' : 'on'}">Taxi squad</button><button data-tpr="core" class="${core ? 'on' : ''}">Whole young core</button></div></div>
    <p class="muted xs" style="margin-top:-4px">${core ? 'Taxi squad plus taxi-eligible players already on the active roster: everyone in their first ' + (S.league.settings?.taxi_years || 2) + ' NFL seasons.' : 'Only the players sitting on each taxi squad right now.'} Ranked by today's dynasty value. ${valuesNote()}</p>
    <div class="tpr">${rows.map((r, i) => { const [label, cls] = tier(i); const list = core ? [...r.ps, ...r.young].sort((a, b) => b.v - a.v) : r.ps; return `<div class="tpr-row">
      <div class="pr-n">${i + 1}</div>
      <div class="tpr-team">${teamTag(r.t.rid)}<span class="tier ${cls}">${label}</span>
        <div class="muted xs">${r.ps.length} on taxi (${kfmt(r.total)})${r.young.length ? ` · ${r.young.length} taxi-eligible on the active roster (${kfmt(r.youngV)})` : ''}${list[0] ? ` · best: ${esc(P(list[0].p).n)}` : ''}</div></div>
      <div class="tpr-bar" title="Taxi ${kfmt(r.total)} · young core ${kfmt(r.total + r.youngV)}"><span class="core" style="width:${(r.total + r.youngV) / maxCore * 100}%"></span><span class="taxi" style="width:${r.total / maxCore * 100}%"></span><b>${kfmt(score(r))}</b></div>
      <div class="tpr-chips">${list.slice(0, 3).map(chip).join('') || '<span class="muted">Empty</span>'}</div>
    </div>`; }).join('')}</div>
    <p class="muted xs note"><span class="key tx"></span> taxi squad value <span class="key core"></span> plus taxi-eligible players kept on the active roster (the whole young core).</p>
  </div>`;
}

function viewTaxi() {
  const slots = S.league.settings?.taxi_slots || 0;
  const years = S.league.settings?.taxi_years || 0;
  if (!slots) return `<div class="card empty">This league doesn't use taxi squads.</div>`;
  const rows = S.teams.map(t => {
    const usedUp = t.taxi.filter(p => (usageOf(t.rid, p)?.started || 0) > 0);
    const youngActive = t.players.filter(p => !t.taxi.includes(p) && !t.reserve.includes(p) && P(p).x != null && P(p).x < years && !['K', 'DEF'].includes(P(p).pos));
    const ages = t.taxi.map(p => P(p).a).filter(Boolean);
    return { t, usedUp, youngActive, age: ages.length ? avg(ages) : null };
  }).sort((a, b) => b.t.taxi.length - a.t.taxi.length || a.t.seed - b.t.seed);
  const total = sum(rows.map(r => r.t.taxi.length));
  const histWeeks = Object.keys(S.taxiHist || {}).length;
  const started = rows.flatMap(r => r.usedUp.map(p => ({ r, p, u: usageOf(r.t.rid, p) }))).sort((a, b) => b.u.startPts - a.u.startPts);
  const hoard = rows[0], empty = [...rows].sort((a, b) => a.t.taxi.length - b.t.taxi.length)[0];
  return `
    <section class="callouts">
      <div class="callout"><div class="muted xs">Taxi spots in use</div><div class="big">${total} of ${slots * S.teams.length}</div><div class="muted xs">${pct(total / (slots * S.teams.length))} of the league's taxi room</div></div>
      ${callout('🚕 Fullest taxi', hoard.t, `${hoard.t.taxi.length} of ${slots}`)}
      ${callout('🅿️ Emptiest taxi', empty.t, `${empty.t.taxi.length} of ${slots}`)}
      <div class="callout"><div class="muted xs">Taxi players who've started</div><div class="big">${started.length}</div><div class="muted xs">Brought up at some point this season</div></div>
    </section>
    ${taxiPowerCard()}
    <div class="card">
      <div class="card-h"><h2>Taxi squads by team</h2><span class="muted xs">Taxi is open to players in their first ${years} NFL season${years === 1 ? '' : 's'}</span></div>
      <div class="taxi-list">${rows.map(r => `<div class="taxi-row">
        <div class="tx-team">${teamTag(r.t.rid)}
          <div class="capbar"><span style="width:${(r.t.taxi.length / slots) * 100}%"></span><b>${r.t.taxi.length}/${slots}</b></div>
          <div class="muted xs">${r.age ? `Avg age ${r.age.toFixed(1)}` : 'Empty'}${r.youngActive.length ? ` · ${r.youngActive.length} taxi-eligible player${r.youngActive.length > 1 ? 's' : ''} on the active roster` : ''}</div>
        </div>
        <div class="tx-players">${r.t.taxi.map(p => {
          const u = usageOf(r.t.rid, p);
          return `<button class="tchip" data-player="${esc(p)}">${posBadge(P(p).pos)}<span>${esc(P(p).n)}</span>${u?.started ? `<span class="used" title="Started ${u.started} time${u.started > 1 ? 's' : ''} this season">Used ${u.started}×</span>` : ''}</button>`;
        }).join('') || '<span class="muted">No one on taxi</span>'}</div>
      </div>`).join('')}</div>
    </div>
    ${taxiCallups()}
    <div class="card">
      <div class="card-h"><h2>Taxi players who got the call</h2><span class="muted xs">On a taxi squad now, and started at least once this season</span></div>
      ${started.length ? `<div class="table-wrap"><table class="tbl compact">
        <thead><tr><th class="l">Player</th><th class="l">Team</th><th>Starts</th><th>Pts as starter</th><th>Best game</th></tr></thead>
        <tbody>${started.map(x => `<tr><td class="l"><button class="plink" data-player="${esc(x.p)}">${posBadge(P(x.p).pos)} ${esc(P(x.p).n)}</button></td><td class="l">${teamTag(x.r.t.rid)}</td><td>${x.u.started}</td><td>${fmt(x.u.startPts, 1)}</td><td>${fmt(x.u.best, 1)} (wk ${x.u.bestWeek})</td></tr>`).join('')}</tbody>
      </table></div>` : '<p class="empty">No current taxi player has started a game this season.</p>'}
      <p class="muted xs note">Sleeper doesn't keep past taxi squads, so this only catches players who are back on taxi now. ${(() => { const sv = (S.taxiSaved || []).sort((a, b) => a - b), inf = Object.keys(S.taxiInferred || {}).map(Number).sort((a, b) => a - b), dl = S.league.settings?.taxi_deadline;
  return `${sv.length ? `Taxi squads are saved daily, starting week ${sv[0]}.` : ''}${inf.length ? ` Weeks ${inf[0]}–${inf[inf.length - 1]} are worked out from the week-${dl} taxi deadline: nobody can be added to a taxi squad after it, so current taxi players were on taxi every one of those weeks they were on the roster (marked * on player cards). Weeks before the deadline, and players called up before the saving started, can't be recovered.` : ''}`; })()}</p>
    </div>`;
}

// ---------- dynasty values + team outlook ----------
// Trade values come from DynastyProcess (values.js, refreshed by update_values.py).
const DPV = window.DP_VALUES || null;
const vIdx = () => ((S.league.roster_positions || []).includes('SUPER_FLEX') || (S.league.roster_positions || []).filter(p => p === 'QB').length > 1) ? 0 : 1;
const playerValue = pid => DPV?.p?.[pid]?.[vIdx()] || 0;
const ORD = ['', '1st', '2nd', '3rd', '4th', '5th'];
// next year's picks are split early/mid/late by how good the original team looks now
function pickTier(origRid) {
  const t = S.byRid[origRid], n = S.teams.length;
  const r = (S.doneWeeks.length ? t?.powerRank : null) ?? valueRank(origRid) ?? n / 2;
  return r > n * 2 / 3 ? 'Early' : r <= n / 3 ? 'Late' : 'Mid';
}
function pickValue(season, round, origRid) {
  if (!DPV) return 0;
  const o = ORD[round] || `${round}th`, k = DPV.k, i = vIdx();
  for (const key of [`${season} ${pickTier(origRid)} ${o}`, `${season} ${o}`]) if (k[key]) return k[key][i];
  const yrs = [...new Set(Object.keys(k).map(x => Number(x.slice(0, 4))))].filter(y => y <= Number(season)).sort((a, b) => a - b);
  const y = yrs[yrs.length - 1];
  return (y && k[`${y} ${o}`]?.[i]) || 0;
}
const kfmt = v => v >= 1000 ? (v / 1000).toFixed(1) + 'k' : String(Math.round(v));
let valueRanks = null;
function valueRank(rid) {
  if (!valueRanks) { valueRanks = {}; [...S.teams].sort((a, b) => sum(b.players.map(playerValue)) - sum(a.players.map(playerValue))).forEach((t, i) => { valueRanks[t.rid] = i + 1; }); }
  return valueRanks[rid];
}
function computeOutlook() {
  if (S.outlook) return S.outlook;
  valueRanks = null;
  const n = S.teams.length, pk = computePicks(), out = {};
  for (const t of S.teams) {
    const pv = sum(t.players.map(playerValue));
    const kv = sum((pk[t.rid] || []).map(p => pickValue(p.season, p.round, p.orig)));
    const young = sum(t.players.filter(p => (P(p).a ?? 30) <= 24).map(playerValue));
    const total = pv + kv, fut = total ? (kv + young) / total : 0;
    const rank = S.doneWeeks.length ? t.powerRank : valueRank(t.rid);
    const pp = n > 1 ? 1 - (rank - 1) / (n - 1) : 0.5;
    let label = pp >= 0.6 ? 'Contender' : pp <= 0.35 ? 'Rebuilding' : 'Middle';
    // a middle team leaning on picks and youth is rebuilding only if it's also losing;
    // a winning team that happens to hold picks is still trying to win now
    const games = t.w + t.l + t.t, losing = games ? (t.w + t.t / 2) / games < 0.5 : true;
    if (label === 'Middle' && fut >= 0.5 && losing) label = 'Rebuilding';
    out[t.rid] = { label, pv, kv, total, fut };
  }
  [...S.teams].sort((a, b) => out[b.rid].total - out[a.rid].total).forEach((t, i) => { out[t.rid].rank = i + 1; });
  return (S.outlook = out);
}
function outlookTag(rid) {
  const o = computeOutlook()[rid];
  if (!o) return '';
  const icon = { Contender: '🏆', Middle: '⚖️', Rebuilding: '🔨' }[o.label];
  return `<span class="olk ${o.label.toLowerCase()}" title="${esc({ Contender: 'Top 40% of the power rankings', Middle: 'Middle of the power rankings', Rebuilding: 'Bottom third of the power rankings, or a losing record with most value in picks and young players' }[o.label])}. ${Math.round(o.fut * 100)}% of their value is in picks and players 24 or younger.">${icon} ${o.label}</span>`;
}
function valuesNote() {
  return DPV ? `Trade values: DynastyProcess (${S.league.roster_positions?.includes('SUPER_FLEX') ? 'superflex' : '1QB'}), updated ${esc(DPV.date)}.` : 'Trade values unavailable: values.js is missing.';
}

function valueRankCard() {
  if (!DPV) return '';
  const o = computeOutlook();
  const rows = [...S.teams].sort((a, b) => o[a.rid].rank - o[b.rid].rank);
  const max = Math.max(1, ...rows.map(t => o[t.rid].total));
  return `<div class="card">
    <div class="card-h"><h2>Dynasty value</h2><span class="muted xs">Roster plus draft picks. ${valuesNote()}</span></div>
    <div class="ledger">${rows.map(t => { const x = o[t.rid]; return `<div class="vrow">
      <div>${teamTag(t.rid)}<div class="muted xs">${outlookTag(t.rid)} · ${Math.round(x.fut * 100)}% future</div></div>
      <div class="vbar"><span class="pl" style="width:${x.pv / max * 100}%"></span><span class="pk" style="width:${x.kv / max * 100}%"></span></div>
      <b>${kfmt(x.total)}</b></div>`; }).join('')}</div>
    <p class="muted xs note"><span class="key pl"></span> players <span class="key pk"></span> draft picks. Outlook: <b>Contender</b> is the top 40% of the power rankings and <b>Rebuilding</b> the bottom third. A middle team counts as rebuilding only with a losing record and most of its value in picks and players 24 or younger.</p>
  </div>`;
}

// ---------- trade tracker ----------
// Grades every trade by what each side got back: points the received players scored in the
// receiving team's starting lineup after the trade, plus the rookies that received picks became.
async function loadTradeData() {
  S.tradeLoading = true;
  const seasons = [{ league: S.league, matchups: S.matchups, txns: S.txns }];
  let id = S.league.previous_league_id, n = 0;
  while (id && id !== '0' && n < 3) {
    const l = await getM(`/league/${id}`).catch(() => null);
    if (!l) break;
    const weeks = range(1, 18);
    const [ms, ts] = await Promise.all([
      Promise.all(weeks.map(w => getM(`/league/${id}/matchups/${w}`).catch(() => []))),
      Promise.all(range(0, 18).map(w => getM(`/league/${id}/transactions/${w}`).catch(() => []))),
    ]);
    const matchups = {}; weeks.forEach((w, i) => { if ((ms[i] || []).length) matchups[w] = ms[i]; });
    const txns = (ts.flat() || []).filter(t => t && t.status === 'complete');
    seasons.push({ league: l, matchups, txns });
    id = l.previous_league_id; n++;
  }
  // completed rookie drafts, to turn traded picks into players
  const drafts = [];
  for (const sz of seasons) {
    const ds = await get(`/league/${sz.league.league_id}/drafts`).catch(() => []) || [];
    for (const d of ds) {
      if (d.status !== 'complete') continue;
      // the league's draft list leaves out slot_to_roster_id; the draft itself has it
      const [full, picks] = await Promise.all([get(`/draft/${d.draft_id}`).catch(() => null), get(`/draft/${d.draft_id}/picks`).catch(() => [])]);
      drafts.push({ season: String(d.season), slots: full?.slot_to_roster_id || d.slot_to_roster_id || {}, picks: picks || [] });
    }
  }
  S.tradeData = { seasons: seasons.sort((a, b) => Number(a.league.season) - Number(b.league.season)), drafts };
  S.tradeLoading = false;
  S.awards = null;
  if (['trades', 'overview', 'awards'].includes(S.tab)) render();
}

// points a player scored for a roster from (season, week) onward
function productionFor(rid, pid, season, week) {
  const out = { started: 0, startPts: 0, rostered: 0 };
  for (const sz of S.tradeData?.seasons || [{ league: S.league, matchups: S.matchups }]) {
    const ys = Number(sz.league.season);
    if (ys < Number(season)) continue;
    for (const [w, list] of Object.entries(sz.matchups || {})) {
      if (ys === Number(season) && Number(w) < week) continue;
      const m = (list || []).find(x => x.roster_id === rid);
      if (!m) continue;
      const i = (m.starters || []).indexOf(pid);
      if (i >= 0) { out.started++; out.startPts += m.starters_points?.[i] || 0; }
      if ((m.players || []).includes(pid) || i >= 0) out.rostered++;
    }
  }
  return out;
}

function resolvePick(pk) {
  const d = (S.tradeData?.drafts || []).find(x => x.season === String(pk.season));
  if (!d) return null;
  const slot = Object.entries(d.slots).find(([, r]) => r === pk.roster_id)?.[0];
  const p = d.picks.find(x => x.round === pk.round && String(x.draft_slot) === String(slot));
  return p ? { pid: p.player_id, pickNo: p.pick_no, by: p.roster_id } : null;
}

function whereNow(pid, rid) {
  if (S.byRid[rid]?.players.includes(pid)) return { cls: 'here', text: 'Still here' };
  const t = S.teams.find(x => x.players.includes(pid));
  return t ? { cls: 'gone', text: `Now on ${esc(t.name)}` } : { cls: 'gone', text: 'Released' };
}

function gradeTrades() {
  const all = [];
  const seasons = S.tradeData?.seasons || [{ league: S.league, txns: S.txns }];
  for (const sz of seasons) {
    for (const t of sz.txns || []) {
      if (t.type !== 'trade') continue;
      const season = sz.league.season, week = t.leg || 1;
      const sides = (t.roster_ids || []).map(rid => {
        const players = Object.entries(t.adds || {}).filter(([, r]) => r === rid).map(([pid]) => ({ pid, ...productionFor(rid, pid, season, week), now: whereNow(pid, rid) }));
        const picks = (t.draft_picks || []).filter(p => p.owner_id === rid).map(p => {
          const r = resolvePick(p);
          const prod = r?.pid ? productionFor(rid, r.pid, p.season, 1) : null;
          return { ...p, became: r, prod, now: r?.pid ? whereNow(r.pid, rid) : null };
        });
        const faab = (t.waiver_budget || []).filter(b => b.receiver === rid).reduce((a, b) => a + b.amount, 0);
        const value = sum(players.map(x => x.startPts)) + sum(picks.map(x => x.prod?.startPts || 0));
        const pending = picks.filter(x => !x.became).length;
        players.forEach(x => { x.dv = playerValue(x.pid); x.young = (P(x.pid).a ?? 30) <= 24; });
        picks.forEach(p => { p.dv = p.became?.pid ? playerValue(p.became.pid) : pickValue(p.season, p.round, p.roster_id); });
        const dv = sum(players.map(x => x.dv)) + sum(picks.map(p => p.dv));
        const future = sum(players.filter(x => x.young).map(x => x.dv)) + sum(picks.map(p => p.dv));
        return { rid, players, picks, faab, value, pending, dv, future, now: dv - future };
      });
      const totalDv = sum(sides.map(x => x.dv));
      sides.forEach(x => {
        const others = sides.filter(y => y !== x), k = Math.max(1, others.length);
        x.share = totalDv ? x.dv / totalDv : 0;
        x.dvEdge = x.dv - sum(others.map(y => y.dv)) / k;
        const futNet = x.future - sum(others.map(y => y.future)) / k, nowNet = x.now - sum(others.map(y => y.now)) / k;
        const label = computeOutlook()[x.rid]?.label;
        x.fit = !DPV || !totalDv ? null
          : label === 'Rebuilding' ? (futNet > 0 ? { ok: true, text: 'Fits the rebuild' } : nowNet > 0 ? { ok: false, text: 'Win-now buy while rebuilding' } : null)
          : label === 'Contender' ? (nowNet > 0 ? { ok: true, text: 'Win-now move' } : futNet > 0 ? { ok: false, text: 'Selling while contending' } : null)
          : (nowNet > 0 ? { ok: null, text: 'Pushing for now' } : futNet > 0 ? { ok: null, text: 'Building for later' } : null);
      });
      const topV = [...sides].sort((a, b) => b.dv - a.dv);
      const gap = topV[1] ? topV[0].dv - topV[1].dv : topV[0]?.dv || 0;
      const gapPct = totalDv ? gap / totalDv : 0;
      // a grade needs both a real share of the deal and a real amount of value (a top player is ~9k)
      const vGrade = !DPV || !totalDv ? null
        : gapPct < 0.08 || gap < 300 ? { text: 'Even', cls: 'even' }
        : gapPct < 0.2 || gap < 1000 ? { text: 'Slight edge', cls: 'slight' }
        : gapPct < 0.4 || gap < 2500 ? { text: 'Clear win', cls: 'clear' }
        : { text: 'Fleeced', cls: 'fleece' };
      if (vGrade && vGrade.cls !== 'even') topV[0].vWin = true;
      const best = Math.max(...sides.map(x => x.value));
      sides.forEach(x => { x.edge = x.value - Math.max(...sides.filter(y => y !== x).map(y => y.value), 0); x.leading = x.value === best && sides.filter(y => y.value === best).length === 1; });
      all.push({ id: t.transaction_id, season, week, when: t.status_updated || t.created, sides, gap: Math.max(...sides.map(x => x.edge)), vGrade, gapPct, vWinner: vGrade && vGrade.cls !== 'even' ? topV[0].rid : null });
    }
  }
  return all.sort((a, b) => b.when - a.when);
}

function tradeLedger(trades) {
  const L = {};
  for (const t of trades) for (const s of t.sides) {
    const x = (L[s.rid] ||= { trades: 0, got: 0, gave: 0, wins: 0, dvNet: 0, vWins: 0 });
    x.dvNet += s.dvEdge || 0; if (s.vWin) x.vWins++;
    x.trades++; x.got += s.value; x.gave += sum(t.sides.filter(o => o !== s).map(o => o.value)) / Math.max(1, t.sides.length - 1);
    if (s.leading && t.gap > 0) x.wins++;
  }
  return Object.entries(L).map(([rid, x]) => ({ rid: Number(rid), ...x, net: x.got - x.gave })).sort((a, b) => b.net - a.net);
}

function tradeWatchCard() {
  if (!S.tradeData && !S.tradeLoading) loadTradeData();
  const trades = gradeTrades().filter(t => t.gap > 0).sort((a, b) => b.gap - a.gap).slice(0, 3);
  if (!trades.length) return '';
  return `<div class="card">
    <div class="card-h"><h2>Trade watch</h2><button class="link" data-tab="trades">All trades →</button></div>
    <div class="mini-tx">${trades.map(t => { const w = t.sides.find(s => s.leading) || t.sides[0]; const o = t.sides.filter(s => s !== w); return `<div class="mtx"><span class="ic">⚖️</span><div><b>${esc(S.byRid[w.rid]?.name || '')}</b> leads ${o.map(s => `<b>${esc(S.byRid[s.rid]?.name || '')}</b>`).join(', ')} by ${fmt(t.gap, 1)} pts<div class="muted xs">${esc(t.season)} week ${t.week} trade</div></div></div>`; }).join('')}</div>
  </div>`;
}

function viewTrades() {
  if (!S.tradeData && !S.tradeLoading) loadTradeData();
  const trades = gradeTrades();
  if (!trades.length) return `<div class="card empty">${S.tradeLoading ? 'Loading trades…' : 'No trades yet.'}</div>`;
  const ledger = tradeLedger(trades);
  const maxAbs = Math.max(1, ...ledger.map(x => Math.abs(x.net)));
  const biggest = [...trades].sort((a, b) => b.gap - a.gap)[0];
  const bw = biggest.sides.find(s => s.leading) || biggest.sides[0];
  const seasonsCovered = [...new Set(trades.map(t => t.season))].sort().join(', ');
  const asset = (s, x) => `<div class="asset">${playerRow(x.pid, `<span class="ret"><b>${fmt(x.startPts, 1)}</b><span class="muted xs">${x.started} start${x.started === 1 ? '' : 's'}${DPV ? ` · ${kfmt(x.dv)} val` : ''}</span><span class="now ${x.now.cls}">${x.now.text}</span></span>`)}</div>`;
  const pickRow = (s, p) => {
    const via = p.roster_id !== s.rid ? ` <span class="muted xs">(${esc(S.byRid[p.roster_id]?.name || 'Team ' + p.roster_id)}'s)</span>` : '';
    if (!p.became) return `<div class="asset pick-asset"><span class="pick r${Math.min(p.round, 4)}"><b>${esc(p.season)} R${p.round}</b></span>${via}<span class="now pend">Pending: not drafted yet</span>${DPV ? `<span class="muted xs">${kfmt(p.dv)} val</span>` : ''}</div>`;
    if (p.became.by !== s.rid) return `<div class="asset pick-asset"><span class="pick r${Math.min(p.round, 4)}"><b>${esc(p.season)} R${p.round}</b></span><span class="muted xs">traded again before the draft; ${esc(S.byRid[p.became.by]?.name || 'another team')} took ${esc(P(p.became.pid).n)}</span></div>`;
    return `<div class="asset pick-asset"><span class="pick r${Math.min(p.round, 4)}"><b>${esc(p.season)} R${p.round}</b></span><span class="muted xs">became</span>${playerRow(p.became.pid, `<span class="ret"><b>${fmt(p.prod?.startPts || 0, 1)}</b><span class="muted xs">${p.prod?.started || 0} starts</span>${p.now ? `<span class="now ${p.now.cls}">${p.now.text}</span>` : ''}</span>`)}</div>`;
  };
  return `
    <section class="callouts">
      <div class="callout"><div class="muted xs">Trades tracked</div><div class="big">${trades.length}</div><div class="muted xs">Seasons: ${esc(seasonsCovered)}</div></div>
      ${callout('📈 Best trader', S.byRid[ledger[0].rid], `${ledger[0].net >= 0 ? '+' : ''}${fmt(ledger[0].net, 1)} net pts`)}
      ${callout('📉 Worst trader', S.byRid[ledger[ledger.length - 1].rid], `${fmt(ledger[ledger.length - 1].net, 1)} net pts`)}
      ${DPV ? (() => { const vk = [...ledger].sort((a, b) => b.dvNet - a.dvNet)[0]; return callout('💎 Biggest value gain', S.byRid[vk.rid], `+${kfmt(vk.dvNet)} dynasty value`); })() : ''}
      ${biggest.gap > 0 ? callout('🕵️ Most lopsided', S.byRid[bw.rid], `+${fmt(biggest.gap, 1)} pts (${esc(biggest.season)} wk ${biggest.week})`) : ''}
    </section>
    <div class="card">
      <div class="card-h"><h2>Trade ledger</h2><span class="muted xs">Points gained minus points given up, across every trade</span></div>
      <div class="ledger">${ledger.map(x => `<div class="lrow click" data-ledger="${x.rid}" title="See every trade ${esc(S.byRid[x.rid]?.name || '')} made">
        <div>${teamTag(x.rid)}<div class="muted xs">${x.trades} trade${x.trades === 1 ? '' : 's'} · winning ${x.wins} on points${DPV ? ` · <span class="${x.dvNet >= 0 ? 'up' : 'down'}">${x.dvNet >= 0 ? '+' : '−'}${kfmt(Math.abs(x.dvNet))} value</span>` : ''}</div></div>
        <div class="lbar"><span class="${x.net >= 0 ? 'pos' : 'neg'}" style="width:${Math.abs(x.net) / maxAbs * 50}%"></span></div>
        <b class="${x.net >= 0 ? 'up' : 'down'}">${x.net >= 0 ? '+' : ''}${fmt(x.net, 1)} <span class="lmore">›</span></b>
      </div>`).join('')}</div>
      <p class="muted xs note">Tap a team to see each of its trades and how it's paid off.</p>
    </div>
    <div class="txlist">${trades.map(t => `<div class="tx trade" id="trade-${esc(t.id)}">
      <div class="tx-h"><span class="tag trade">Trade</span><span class="muted xs">${esc(t.season)} · week ${t.week} · ${timeAgo(t.when)}</span>${t.gap > 0 ? '' : '<span class="pill">Even on points so far</span>'}${t.vGrade ? `<span class="vgrade ${t.vGrade.cls}">Value: ${t.vGrade.text}${t.vWinner ? ` for ${esc(S.byRid[t.vWinner]?.name || '')}` : ''}</span>` : ''}</div>
      <div class="tsides">${t.sides.map(s => `<div class="tside ${s.leading && t.gap > 0 ? 'win' : ''}">
        <div class="tside-h"><span class="tline">${teamTag(s.rid)}${DPV ? outlookTag(s.rid) : ''}</span>${s.leading && t.gap > 0 ? `<span class="verdict w">Winning +${fmt(s.edge, 1)}</span>` : t.gap > 0 ? `<span class="verdict l">${fmt(s.edge, 1)}</span>` : ''}</div>
        <div class="muted xs">Return so far: <b>${fmt(s.value, 1)}</b> pts in their lineup${s.pending ? ` · ${s.pending} pick${s.pending > 1 ? 's' : ''} pending` : ''}${s.faab ? ` · $${s.faab} FAAB` : ''}</div>
        ${DPV ? `<div class="muted xs">Value today: <b>${kfmt(s.dv)}</b> (${Math.round(s.share * 100)}% of the deal)${s.fit ? ` <span class="fit ${s.fit.ok === true ? 'ok' : s.fit.ok === false ? 'bad' : ''}">${s.fit.ok === true ? '✓' : s.fit.ok === false ? '⚠' : '•'} ${s.fit.text}</span>` : ''}</div>` : ''}
        ${s.players.map(x => asset(s, x)).join('')}${s.picks.map(p => pickRow(s, p)).join('')}
        ${!s.players.length && !s.picks.length ? '<div class="muted">Nothing but FAAB</div>' : ''}
      </div>`).join('')}</div>
    </div>`).join('')}</div>
    <p class="muted xs note">Two grades per trade. Points: what the received players scored in the new team's starting lineup since the trade (rookies from received picks included). Value: what everything received is worth today in dynasty trade value, so it's hindsight, not the value on trade day. Next year's picks are rated early, mid or late by how the original team looks now. The fit tag compares the deal with each team's current outlook. ${valuesNote()}${S.tradeLoading ? ' Still loading past seasons…' : ''}</p>`;
}

function closeDrawer() { $('#drawer').hidden = true; document.body.classList.remove('noscroll'); }

// ---------- Moves ----------
function viewMoves() {
  const filters = [['all', 'All'], ['trade', 'Trades'], ['waiver', 'Waivers'], ['free_agent', 'Free agents']];
  const list = S.txns.filter(t => S.txFilter === 'all' || t.type === S.txFilter);
  const trades = S.txns.filter(t => t.type === 'trade');
  const tradeCount = {};
  trades.forEach(t => t.roster_ids.forEach(r => { tradeCount[r] = (tradeCount[r] || 0) + 1; }));
  const topTrader = Object.entries(tradeCount).sort((a, b) => b[1] - a[1])[0];
  const faab = S.txns.filter(t => t.settings?.waiver_bid).sort((a, b) => b.settings.waiver_bid - a.settings.waiver_bid)[0];
  const adds = {}; S.txns.filter(t => t.type !== 'trade').forEach(t => { const r = t.roster_ids?.[0]; if (r != null) adds[r] = (adds[r] || 0) + Object.keys(t.adds || {}).length; });
  const grinder = Object.entries(adds).sort((a, b) => b[1] - a[1])[0];
  const shown = S.movesAll ? list : list.slice(0, 60);
  const byWeek = {};
  shown.forEach(t => { (byWeek[t.leg || 0] ||= []).push(t); });
  const chip = (pid, kind) => `<button class="mchip ${kind}" data-player="${esc(pid)}"><span>${kind === 'add' ? '+' : '−'}</span>${esc(P(pid).n)}<small>${esc(P(pid).pos || '')}</small></button>`;
  const row = t => {
    const label = { trade: 'Trade', waiver: 'Waiver', free_agent: 'FA', commissioner: 'Commish' }[t.type] || t.type;
    const when = `<span class="muted xs mtime">${timeAgo(t.status_updated || t.created)}</span>`;
    if (t.type === 'trade') {
      return `<div class="mrow"><span class="tag trade">${label}</span><div class="mbody">${t.roster_ids.map(r => teamTag(r)).join('<span class="muted">⇄</span>')}
        <span class="muted xs">${Object.keys(t.adds || {}).length} player${Object.keys(t.adds || {}).length === 1 ? '' : 's'}${(t.draft_picks || []).length ? `, ${t.draft_picks.length} pick${t.draft_picks.length === 1 ? '' : 's'}` : ''}</span>
        <button class="aw-link sm" data-trade="${esc(t.transaction_id)}">View trade →</button></div>${when}</div>`;
    }
    const rid = t.roster_ids?.[0];
    return `<div class="mrow"><span class="tag ${esc(t.type)}">${label}</span><div class="mbody">${teamTag(rid)}
      ${Object.keys(t.adds || {}).map(p => chip(p, 'add')).join('')}${Object.keys(t.drops || {}).map(p => chip(p, 'drop')).join('')}
      ${t.settings?.waiver_bid ? `<span class="faab">$${t.settings.waiver_bid}</span>` : ''}</div>${when}</div>`;
  };
  return `
    <section class="callouts">
      <div class="callout"><div class="muted xs">Moves this season</div><div class="big">${S.txns.length}</div><div class="muted xs">${trades.length} trades · ${S.txns.filter(t => t.type === 'waiver').length} waiver claims · ${S.txns.filter(t => t.type === 'free_agent').length} free-agent moves</div></div>
      ${topTrader ? callout('📞 Most active trader', S.byRid[topTrader[0]], `${topTrader[1]} trade${topTrader[1] > 1 ? 's' : ''}`) : ''}
      ${grinder ? callout('🛒 Waiver-wire grinder', S.byRid[grinder[0]], `${grinder[1]} pickups`) : ''}
      ${faab ? `<div class="callout"><div class="muted xs">💸 Biggest FAAB bid</div>${teamTag(faab.roster_ids[0])}<div class="big">$${faab.settings.waiver_bid} · ${esc(P(Object.keys(faab.adds || {})[0]).n)}</div></div>` : ''}
    </section>
    <div class="card">
      <div class="card-h"><h2>Transactions</h2><div class="seg">${filters.map(([k, l]) => `<button data-txf="${k}" class="${S.txFilter === k ? 'on' : ''}">${l}</button>`).join('')}</div></div>
      ${list.length ? Object.keys(byWeek).map(Number).sort((a, b) => b - a).map(w => `<div class="mweek"><h3>${w ? `Week ${w}` : 'Offseason'}</h3>${byWeek[w].map(row).join('')}</div>`).join('') : '<p class="empty">Nothing here yet.</p>'}
      ${list.length > shown.length ? `<button class="ghost more" id="moreMoves">Show all ${list.length} moves</button>` : ''}
    </div>`;
}

function pickBadge(pk, short = false) {
  const via = pk.orig !== pk.owner ? `<span class="via">via ${esc(S.byRid[pk.orig]?.name || 'Team ' + pk.orig)}</span>` : '';
  return `<span class="pick r${Math.min(pk.round, 4)}"><b>${short ? '' : esc(pk.season) + ' '}R${pk.round}</b>${via}</span>`;
}

function txCard(t) {
  const when = timeAgo(t.status_updated || t.created);
  if (t.type === 'trade') {
    const cols = t.roster_ids.map(rid => {
      const gets = Object.entries(t.adds || {}).filter(([, r]) => r === rid).map(([p]) => p);
      const picks = (t.draft_picks || []).filter(p => p.owner_id === rid).map(p => ({ season: p.season, round: p.round, orig: p.roster_id, owner: rid }));
      const faab = (t.waiver_budget || []).filter(b => b.receiver === rid).reduce((a, b) => a + b.amount, 0);
      return `<div class="tside"><div class="tside-h">${teamTag(rid)}<span class="muted xs">receives</span></div>
        ${gets.length ? `<div class="plist">${gets.map(p => playerRow(p)).join('')}</div>` : ''}
        ${picks.length ? `<div class="picks-row">${picks.map(pickBadge).join('')}</div>` : ''}
        ${faab ? `<div class="faab">$${faab} FAAB</div>` : ''}
        ${!gets.length && !picks.length && !faab ? '<div class="muted">Nothing</div>' : ''}
      </div>`;
    }).join('');
    return `<div class="tx trade"><div class="tx-h"><span class="tag trade">Trade</span><span class="muted xs">${when} · week ${t.leg || '—'}</span></div><div class="tsides">${cols}</div></div>`;
  }
  const rid = t.roster_ids?.[0];
  const adds = Object.keys(t.adds || {}), drops = Object.keys(t.drops || {});
  const label = { waiver: 'Waiver', free_agent: 'Free agent', commissioner: 'Commish' }[t.type] || t.type;
  return `<div class="tx"><div class="tx-h"><span class="tag ${esc(t.type)}">${esc(label)}</span>${teamTag(rid)}<span class="muted xs">${when} · week ${t.leg || '—'}</span>${t.settings?.waiver_bid ? `<span class="faab">$${t.settings.waiver_bid}</span>` : ''}</div>
    <div class="adddrop">
      ${adds.map(p => playerRow(p, '<span class="add">+ Added</span>')).join('')}
      ${drops.map(p => playerRow(p, '<span class="drop">− Dropped</span>')).join('')}
    </div></div>`;
}

// ---------- Draft capital ----------
function computePicks() {
  const L = S.league;
  const rounds = L.settings?.draft_rounds || 4;
  const base = Number(L.season) + (['pre_draft', 'drafting'].includes(L.status) ? 0 : 1);
  const seasons = new Set([base, base + 1, base + 2].map(String));
  S.traded.forEach(p => { if (Number(p.season) >= base) seasons.add(String(p.season)); });
  const owner = {};
  for (const s of seasons) for (let r = 1; r <= rounds; r++) for (const t of S.teams) owner[`${s}|${r}|${t.rid}`] = t.rid;
  for (const p of S.traded) { const k = `${p.season}|${p.round}|${p.roster_id}`; if (k in owner) owner[k] = p.owner_id; }
  const byOwner = {};
  for (const [k, o] of Object.entries(owner)) {
    const [season, round, orig] = k.split('|');
    (byOwner[o] ||= []).push({ season, round: Number(round), orig: Number(orig), owner: o });
  }
  for (const list of Object.values(byOwner)) list.sort((a, b) => a.season.localeCompare(b.season) || a.round - b.round);
  byOwner._seasons = [...seasons].sort();
  byOwner._rounds = rounds;
  return byOwner;
}

// ---------- incoming NFL draft class (offense) ----------
// data/draft_class.json is saved daily from ESPN's draft board by scripts/update_draft_class.py
async function loadDraftClass() {
  if (S.draftClass || S.draftClassLoading) return;
  S.draftClassLoading = true;
  S.draftClass = /^https?:$/.test(location.protocol)
    ? await fetch('data/draft_class.json', { cache: 'no-store' }).then(r => r.ok ? r.json() : false).catch(() => false)
    : false;
  S.draftClassLoading = false;
  if (S.tab === 'class') render();
}
function prospectLine(p) {
  const s = p.stats || {}, n = x => Math.round(x || 0).toLocaleString();
  const pass = s.passing, rush = s.rushing, recv = s.receiving;
  const bits = [];
  if (p.pos === 'QB') {
    if (pass) bits.push(`${n(pass.passingYards)} pass yds`, `${n(pass.passingTouchdowns)} TD`, `${n(pass.interceptions)} INT`);
    if (rush && rush.rushingYards > 99) bits.push(`${n(rush.rushingYards)} rush yds`);
  } else if (p.pos === 'RB') {
    if (rush) bits.push(`${n(rush.rushingYards)} rush yds`, `${n(rush.rushingTouchdowns)} TD`);
    if (recv && recv.receptions) bits.push(`${n(recv.receptions)} rec`);
  } else {
    if (recv) bits.push(`${n(recv.receptions)} rec`, `${n(recv.receivingYards)} yds`, `${n(recv.receivingTouchdowns)} TD`);
  }
  return bits.length ? `<span class="muted xs">${esc(p.stat_season || '')}: ${bits.join(' · ')}</span>` : '';
}
const HIT_DEF = { QB: 'a top-12 QB season', RB: 'a top-24 RB season', WR: 'a top-24 WR season', TE: 'a top-12 TE season' };
function hitPill(p) {
  if (!p.hit) return '';
  const v = p.hit.p, cls = v >= 0.6 ? 'hi' : v >= 0.35 ? 'md' : 'lo';
  return `<button class="hit ${cls}" data-hit="${esc(p.id)}" title="Chance of ${HIT_DEF[p.pos]} in his first three NFL years. Tap for the breakdown.">${Math.round(v * 100)}%<span>hit</span></button>`;
}
function openHit(id) {
  const p = (S.draftClass?.players || []).find(x => String(x.id) === String(id)); if (!p?.hit) return;
  const h = p.hit, logit = x => Math.log(x / (1 - x)), inv = x => 1 / (1 + Math.exp(-x));
  let run = logit(h.base);
  const rows = h.steps.map(st => { const before = inv(run); run += st.shift; const after = inv(run);
    return `<tr><td class="l">${esc(st.label)}</td><td class="${after >= before ? 'up' : 'down'}">${after >= before ? '+' : '−'}${Math.abs(Math.round((after - before) * 100))}</td></tr>`; }).join('');
  const m = document.createElement('div');
  m.className = 'pmodal';
  m.innerHTML = `<div class="drawer-bg" data-pclose></div>
    <div class="pcard">
      <button class="x" data-pclose aria-label="Close">✕</button>
      <div class="dh">${p.logo ? `<img class="pros-logo" src="${esc(p.logo)}" alt="" style="width:48px;height:48px" onerror="this.remove()">` : ''}<div><h2>${esc(p.name)}</h2><div class="muted">${posBadge(p.pos)} ${esc(p.college || '')} · #${p.overall} on ESPN's board</div></div></div>
      <div class="hit-big ${h.p >= 0.6 ? 'hi' : h.p >= 0.35 ? 'md' : 'lo'}"><b>${Math.round(h.p * 100)}%</b><span>chance of ${HIT_DEF[p.pos]} in his first three NFL years</span></div>
      <div class="table-wrap"><table class="tbl compact">
        <tbody>
          <tr><td class="l">Starting point: ${esc(p.pos)}s taken around pick ${h.pick}${p.proj ? ` (projected to ${esc(p.proj.team)})` : ''}</td><td class="b">${Math.round(h.base * 100)}%</td></tr>
          ${rows}
          <tr class="leader"><td class="l"><b>Hit chance</b></td><td class="b">${Math.round(h.p * 100)}%</td></tr>
        </tbody>
      </table></div>
      <p class="muted xs note">An estimate, not a promise. It starts from how often players at his position drafted around his projected pick have hit, then adjusts for the college signals research ties to NFL success: early breakouts and share of the offense for receivers and tight ends, scrimmage yards and receiving work for running backs, rushing, accuracy and yards per attempt for quarterbacks, and leaving school early for everyone. Points are shown in the order they're applied, so later ones move the number a little less or more depending on where it stands.</p>
    </div>`;
  document.body.appendChild(m);
  document.body.classList.add('noscroll');
}
function prospectRow(p, extra = '') {
  return `<div class="pros">
    <span class="pros-rk" title="ESPN overall rank (all positions)">${p.overall ?? '–'}</span>
    ${p.logo ? `<img class="pros-logo" src="${esc(p.logo)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">` : '<span class="pros-logo"></span>'}
    <div class="pros-main">
      <div class="pros-name">${posBadge(p.pos)} <b>${esc(p.name)}</b> <span class="pros-pr">${esc(p.pos)}${p.pos_rank ?? ''}</span></div>
      <div class="muted xs">${esc(p.college || '')}${p.height ? ` · ${esc(p.height)}` : ''}${p.weight ? `, ${p.weight} lbs` : ''}</div>
      ${prospectLine(p)}
    </div>
    ${hitPill(p)}
    ${p.proj ? `<div class="pros-nfl" title="${esc(p.proj.team_name || '')}: pick ${p.proj.overall_pick} in today's projected order${p.proj.need != null ? ` · ${p.pos} need ${Math.round(p.proj.need * 100)}/100` : ''}">${p.proj.logo ? `<img src="${esc(p.proj.logo)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">` : ''}<div><b>${esc(p.proj.team)}${p.proj.need >= 0.6 ? ' <span class="need-tag">need</span>' : ''}</b><span class="muted xs">Rd ${p.proj.round} · #${p.proj.pick}</span></div></div>` : '<div class="pros-nfl muted xs">Rd 4+</div>'}
    ${extra}
    ${p.link ? `<a class="link pros-link" href="${esc(p.link)}" target="_blank" rel="noopener">ESPN ↗</a>` : ''}
  </div>`;
}
// ---------- league team needs (for the rookie mock) ----------
// How weak each team's starters are at QB/RB/WR/TE next to everyone else's, using dynasty values
// (which already credit young players and recent picks), plus how old those starters are.
const LG_OLD = { QB: 34, RB: 27, WR: 30, TE: 31 };
function leagueSlots() {
  const c = { QB: 0, RB: 0, WR: 0, TE: 0 };
  for (const x of S.league.roster_positions || []) {
    if (c[x] != null) c[x]++;
    else if (x === 'SUPER_FLEX') c.QB++;
    else if (x === 'FLEX') { c.RB += 0.5; c.WR += 0.5; }
    else if (x === 'WRRB_FLEX') { c.RB += 0.5; c.WR += 0.5; }
    else if (x === 'REC_FLEX') { c.WR += 0.5; c.TE += 0.5; }
  }
  return Object.fromEntries(Object.entries(c).map(([k, v]) => [k, Math.max(1, Math.round(v))]));
}
// Does this player start for his NFL team? (an injured starter still counts: he's coming back)
const NFL_START_DEPTH = { QB: 1, RB: 1, WR: 3, TE: 1 };
const HURT = /IR|Out|PUP|Sus/i;
// injured players who will be back next year with their job: NFL team + position -> best value among them
function injuredStars() {
  if (S.injStars) return S.injStars;
  const out = {};
  for (const [id, p] of Object.entries(S.players || {})) {
    if (!NFL_START_DEPTH[p.pos] || !p.t || p.t === 'FA' || !HURT.test(p.inj || '')) continue;
    const v = playerValue(id); if (v < 2500) continue;
    const k = `${p.t}|${p.pos}`; out[k] = Math.max(out[k] || 0, v);
  }
  return (S.injStars = out);
}
// a healthy player starting only because a better one is hurt goes back to the bench next year
function fillIn(pid) {
  const p = P(pid);
  if (!['QB', 'RB', 'TE'].includes(p.pos) || HURT.test(p.inj || '')) return false;
  return (injuredStars()[`${p.t}|${p.pos}`] || 0) > playerValue(pid);
}
function nflStarter(pid) {
  const p = P(pid), lim = NFL_START_DEPTH[p.pos];
  if (!lim || !p.t || p.t === 'FA') return 0;
  if (fillIn(pid)) return 0;
  if (p.d != null && p.d <= lim) return 1;
  if (p.pos === 'RB' && p.d === 2) return 0.5;                     // the other half of a committee
  if (/IR|Out|PUP/i.test(p.inj || '') && playerValue(pid) >= 2500) return 1; // hurt, but it's his job
  if (p.d == null && playerValue(pid) >= 3500) return 1;           // no depth chart yet (offseason)
  return 0;
}
function leagueNeeds() {
  if (S.lgNeeds) return S.lgNeeds;
  const slots = leagueSlots(), out = {};
  const room = t => { const r = {}; for (const p of t.players) { const pos = P(p).pos; if (slots[pos]) (r[pos] ||= []).push({ pid: p, v: playerValue(p), a: P(p).a ?? 26, s: nflStarter(p) }); } for (const k in r) r[k].sort((a, b) => b.v - a.v); return r; };
  S.lgRooms = Object.fromEntries(S.teams.map(t => [t.rid, room(t)]));
  const rooms = Object.fromEntries(S.teams.map(t => [t.rid, room(t)]));
  for (const [pos, n] of Object.entries(slots)) {
    // how good their best n are next to everyone else's best n
    const top = t => avg(Array.from({ length: n }, (_, i) => rooms[t.rid][pos]?.[i]?.v || 0));
    const league = S.teams.map(top).sort((a, b) => a - b);
    for (const t of S.teams) {
      const list = rooms[t.rid][pos] || [];
      // 1) enough real NFL starters to fill every lineup spot (plus one to cover byes/injuries)?
      const starters = sum(list.map(x => x.s));
      const short = Math.max(0, Math.min(1, (n + 1 - starters) / (n + 1)));
      // 2) how good they are, and 3) how old the ones they lean on are
      const below = league.filter(v => v < top(t)).length / Math.max(1, league.length - 1);
      const lean = list.filter(x => x.s).slice(0, n);
      const age = lean.length ? avg(lean.map(x => Math.min(1, Math.max(0, (x.a - LG_OLD[pos] + 1) / 4)))) : 1;
      // a hole is a missing starter; an aging room is half a hole
      const hole = Math.max(short, 0.6 * age);
      (out[t.rid] ||= {})[pos] = { need: 0.6 * hole + 0.25 * (1 - below) + 0.15 * age, hole, starters, want: n + 1, age };
    }
  }
  return (S.lgNeeds = out);
}
const LG_REACH = { QB: 8, RB: 4, WR: 5, TE: 3 };

function needsTable() {
  const N = leagueNeeds(), R = S.lgRooms || {}, pos = ['QB', 'RB', 'WR', 'TE'];
  const tip = (rid, k) => (R[rid]?.[k] || []).filter(x => x.s || fillIn(x.pid)).map(x => `${P(x.pid).n}${!x.s ? ' (fill-in, doesn\'t count)' : HURT.test(P(x.pid).inj || '') ? ' (hurt, still counts)' : x.s === 0.5 ? ' (half)' : ''}`).join(', ') || 'none';
  const cell = (rid, k) => { const x = N[rid]?.[k]; if (!x) return '<td>–</td>'; const st = Math.round(x.starters * 10) / 10;
    const cls = x.hole > 0.3 ? 'need-hi' : x.hole > 0.05 ? 'need-md' : 'need-ok';
    return `<td class="${cls}" title="${esc(tip(rid, k))}">${st}/${x.want}${x.age > 0.5 ? ' <span title="aging">⏳</span>' : ''}</td>`; };
  return `<div class="table-wrap"><table class="tbl compact needs-tbl">
    <thead><tr><th class="l">Team</th>${pos.map(k => `<th>${k}</th>`).join('')}</tr></thead>
    <tbody>${S.teams.map(t => `<tr><td class="l">${teamTag(t.rid)}</td>${pos.map(k => cell(t.rid, k)).join('')}</tr>`).join('')}</tbody>
  </table></div>
  <p class="muted xs">Players who start for their NFL team, out of what the lineup needs plus one backup. Injured starters count (they'll be back); players only starting because someone better is hurt don't. ⏳ means the starters there are getting old. Hover a cell to see who counts.</p>`;
}

// projected rookie draft order: non-playoff teams worst-first, then playoff teams by how far they got (champion last)
function rookieOrder() {
  const P = S.playoffTeams, main = (S.bracket || []).filter(b => !b.p || b.p === 1);
  const out = {};
  for (const b of main) if (b.l) out[b.l] = b.r;
  const champ = main.find(b => b.p === 1 && b.w)?.w;
  const elim = t => t.rid === champ ? 100 : out[t.rid] ?? (t.seed <= P ? 50 : 0);
  const worse = (a, b) => wp(a) - wp(b) || a.pf - b.pf;
  const nonPO = S.teams.filter(t => t.seed > P).sort(worse);
  const po = S.teams.filter(t => t.seed <= P).sort((a, b) => elim(a) - elim(b) || worse(a, b));
  return [...nonPO, ...po];
}
function viewDraftClass() {
  if (S.draftClass === undefined || S.draftClass === null) { loadDraftClass(); return `<div class="loading inline"><div class="spinner"></div><p>Loading the draft class…</p></div>`; }
  const D = S.draftClass;
  if (!D || !D.players?.length) return `<div class="card empty">The draft class list isn't available yet. It's refreshed daily from ESPN's draft board once the board for next spring is out.</div>`;
  const pos = S.dcPos || 'ALL';
  const list = D.players.filter(p => pos === 'ALL' || p.pos === pos);
  if (S.dcSort === 'hit') list.sort((a, b) => (b.hit?.p || 0) - (a.hit?.p || 0));
  const counts = Object.fromEntries(['QB', 'RB', 'WR', 'TE'].map(k => [k, D.players.filter(p => p.pos === k).length]));
  const top = k => D.players.find(p => p.pos === k);
  const topCard = k => { const p = top(k); return p ? `<div class="callout"><div class="co-h"><span>${posBadge(k)}</span><span class="muted xs">Top ${k}</span></div><b>${esc(p.name)}</b><div class="muted xs">${esc(p.college)} · #${p.overall} overall</div></div>` : ''; };

  // mock rookie draft: projected order, best offensive prospect available by ESPN rank
  const pk = computePicks(), year = String(D.year);
  const rounds = Math.min(2, pk._rounds || 2), order = rookieOrder();
  const ownerOf = (rd, orig) => { for (const t of S.teams) if ((pk[t.rid] || []).some(x => x.season === year && x.round === rd && x.orig === orig)) return t; return S.byRid[orig]; };
  const pool = [...D.players].sort((a, b) => (a.overall ?? 999) - (b.overall ?? 999));
  // best available, nudged toward what the team picking actually needs (and away from what it's set at)
  const needs = JSON.parse(JSON.stringify(leagueNeeds()));
  const mock = [];
  for (let rd = 1; rd <= rounds; rd++) order.forEach((t, i) => {
    if (!pool.length) return;
    const owner = ownerOf(rd, t.rid), nd = needs[owner.rid] || {};
    const top = pool[0].overall ?? 999;
    const window = pool.filter(p => (p.overall ?? 999) <= top + 14);
    // a hole moves a position up the board; a position the team can already fill (plus a backup) moves well down
    const score = p => {
      const x = nd[p.pos], R = LG_REACH[p.pos] || 0;
      if (!x) return p.overall ?? 999;
      return (p.overall ?? 999) - (x.hole > 0.05 ? R * (0.4 + x.hole) : -R * 0.9);
    };
    // the No. 1 player on ESPN's whole board is a can't-miss talent: he goes first, needs or not
    const p = pool[0].overall === 1 ? pool[0] : window.reduce((a, b) => (score(b) < score(a) ? b : a));
    pool.splice(pool.indexOf(p), 1);
    const need = nd[p.pos]?.need;
    // a drafted player fills about one missing starter
    if (nd[p.pos]) { nd[p.pos].hole = Math.max(0, nd[p.pos].hole - 0.35); nd[p.pos].need *= 0.4; }
    mock.push({ rd, slot: i + 1, orig: t, owner, p, need });
  });
  const hasPicks = pk._seasons?.includes(year);

  return `
    <section class="callouts dc-top">${['QB', 'RB', 'WR', 'TE'].map(topCard).join('')}</section>
    <div class="card">
      <div class="card-h"><h2>${esc(D.year)} draft class · offense</h2><span class="muted xs">${D.players.length} offensive players on ESPN's top ${D.board_size || ''} · ranked by ESPN's board</span></div>
      <div class="dc-bar"><div class="seg dc-seg">${['ALL', 'QB', 'RB', 'WR', 'TE'].map(k => `<button data-dcpos="${k}" class="${pos === k ? 'on' : ''}">${k === 'ALL' ? 'All' : k}${k === 'ALL' ? '' : ` <span class="muted">${counts[k]}</span>`}</button>`).join('')}</div>
      ${D.players.some(p => p.hit) ? `<div class="seg dc-seg"><button data-dcsort="rank" class="${S.dcSort !== 'hit' ? 'on' : ''}">ESPN rank</button><button data-dcsort="hit" class="${S.dcSort === 'hit' ? 'on' : ''}">Hit %</button></div>` : ''}</div>
      <div class="pros-list">${list.map(p => prospectRow(p)).join('')}</div>
      <p class="muted xs note">Rank is ESPN's overall big-board rank across every position, not a fantasy ranking. Stats are each player's last college season. <b>Projected team:</b> a 3-round mock in today's NFL draft order (live standings: teams out of playoff position first, worst record first). Each team takes the best player on ESPN's board but will reach for a QB, RB, WR or TE it badly needs. Needs come from each NFL team's starters: how good they are (dynasty values) and how old. <span class="need-tag">need</span> marks a pick that fills one of those holes. Defensive needs and traded NFL picks aren't modeled. <a class="link" href="https://www.profootballnetwork.com/nfl-draft-hq/mock-draft-index?year=${esc(D.year)}" target="_blank" rel="noopener">Compare with the expert consensus ↗</a> Updated ${esc((D.updated || '').slice(0, 10))}.</p>
    </div>
    ${hasPicks ? `<div class="card">
      <div class="card-h"><h2>Way-too-early rookie mock</h2><span class="muted xs">${rounds} round${rounds === 1 ? '' : 's'} · best prospect left on ESPN's board, adjusted for each team's roster</span></div>
      <div class="mock">${mock.map(m => `<div class="mock-row">
        <span class="mock-pk">${m.rd}.${String(m.slot).padStart(2, '0')}</span>
        <span class="mock-tm">${teamTag(m.owner.rid)}${m.owner.rid !== m.orig.rid ? `<span class="muted xs">via ${esc(m.orig.name)}</span>` : ''}</span>
        <span class="mock-p" title="${m.need != null ? `${esc(m.owner.name)}'s ${m.p.pos} need: ${Math.round(m.need * 100)}/100` : ''}">${posBadge(m.p.pos)} <b>${esc(m.p.name)}</b> <span class="muted xs">${esc(m.p.college_abbr || m.p.college)}</span>${m.need >= 0.6 ? ' <span class="need-tag">need</span>' : ''}</span>
      </div>`).join('')}</div>
      <p class="muted xs note">Each team takes the best prospect left on ESPN's board, but moves a position up its list when its starters there are weak or old next to the rest of the league (mostly whether it has enough players who start in the NFL to fill its lineup${S.league.roster_positions?.includes('SUPER_FLEX') ? ', counting superflex as a second QB spot' : ''}, then dynasty value and age), and down when it's set there. <span class="need-tag">need</span> marks a pick that fills a hole. The No. 1 player on ESPN's whole board always goes first. Projected order: non-playoff teams worst record first, then playoff teams by how far they went, champion last. Traded picks go to whoever owns them now.</p>
    </div>
    <div class="card" id="rosterNeeds">
      <div class="card-h"><h2>Roster needs</h2><span class="muted xs">What drives the mock: real NFL starters at each spot vs what the lineup needs</span></div>
      ${needsTable()}
    </div>` : ''}`;
}

function viewPicks() {
  const pk = computePicks();
  const seasons = pk._seasons, rounds = pk._rounds;
  const R = range(1, rounds);
  const valOf = list => DPV ? sum(list.map(p => pickValue(p.season, p.round, p.orig))) : sum(list.map(p => rounds + 1 - p.round));
  const rows = S.teams.map(t => ({ t, list: pk[t.rid] || [] })).map(r => ({ ...r, v: valOf(r.list), firsts: r.list.filter(p => p.round === 1).length })).sort((a, b) => b.v - a.v);
  const maxV = Math.max(1, ...rows.map(r => r.v));
  const ord = r => ORD[r] || `${r}th`;
  const cell = (r, s, rd) => {
    const mine = r.list.filter(p => p.season === s && p.round === rd);
    const n = mine.length, own = mine.some(p => p.orig === r.t.rid);
    const from = mine.filter(p => p.orig !== r.t.rid).map(p => S.byRid[p.orig]?.name || 'Team ' + p.orig);
    const tip = n ? `${n} pick${n > 1 ? 's' : ''}${own ? ' (incl. their own)' : ''}${from.length ? ` · from ${from.join(', ')}` : ''}` : 'Traded away';
    return `<td class="pc ${n === 0 ? 'none' : n > 1 ? 'extra' : own ? '' : 'acq'}" title="${esc(tip)}">${n || '·'}</td>`;
  };
  const traded = S.teams.flatMap(t => (pk[t.rid] || []).filter(p => p.orig !== t.rid)).sort((a, b) => a.season.localeCompare(b.season) || a.round - b.round);
  return `
    <section class="callouts">
      ${callout('💰 Richest war chest', rows[0].t, `${rows[0].firsts} first${rows[0].firsts === 1 ? '' : 's'} · ${DPV ? kfmt(rows[0].v) + ' value' : rows[0].v + ' pts'}`)}
      ${(() => { const f = [...rows].sort((a, b) => b.firsts - a.firsts)[0]; return callout('🥇 Most 1st-rounders', f.t, `${f.firsts} firsts across ${seasons.length} drafts`); })()}
      ${callout('🫙 Emptiest cupboard', rows[rows.length - 1].t, `${rows[rows.length - 1].list.length} picks · ${rows[rows.length - 1].firsts} first${rows[rows.length - 1].firsts === 1 ? '' : 's'}`)}
    </section>
    <div class="card">
      <div class="card-h"><h2>Picks owned</h2><span class="muted xs">How many picks each team holds in every round. Hover a number to see where they came from.</span></div>
      <div class="table-wrap pk-table"><table class="tbl picks2">
        <thead>
          <tr><th class="l" rowspan="2">Team</th>${seasons.map(s => `<th class="season" colspan="${rounds}">${s}</th>`).join('')}<th rowspan="2">${DPV ? 'Value' : 'Score'}</th></tr>
          <tr>${seasons.map(() => R.map(r => `<th class="rd">${ord(r)}</th>`).join('')).join('')}</tr>
        </thead>
        <tbody>${rows.map(r => `<tr><td class="l">${teamTag(r.t.rid)}</td>${seasons.map(s => R.map(rd => cell(r, s, rd)).join('')).join('')}
          <td><div class="capbar"><span style="width:${r.v / maxV * 100}%"></span><b>${DPV ? kfmt(r.v) : r.v}</b></div></td></tr>`).join('')}</tbody>
      </table></div>
      <div class="pk-cards">${rows.map(r => `<div class="pk-card">
        <div class="pk-card-h">${teamTag(r.t.rid)}<b>${DPV ? kfmt(r.v) : r.v}</b></div>
        ${seasons.map(s => `<div class="pk-line"><span class="muted">${s}</span>${R.map(rd => { const n = r.list.filter(p => p.season === s && p.round === rd).length; return `<span class="pkn ${n === 0 ? 'none' : n > 1 ? 'extra' : ''}">${ord(rd)}${n !== 1 ? ` ×${n}` : ''}</span>`; }).join('')}</div>`).join('')}
      </div>`).join('')}</div>
      <p class="muted xs note"><span class="pc-key extra">2</span> extra picks <span class="pc-key acq">1</span> one pick, not their own <span class="pc-key none">·</span> traded away. ${DPV ? `Value uses DynastyProcess pick values; ${seasons[0]} picks are rated early, mid or late by how the original team looks now.` : `Score: a 1st is worth ${rounds}, down to 1 for the last round.`}</p>
    </div>
    <div class="card">
      <div class="card-h"><h2>Traded picks</h2><span class="muted xs">${traded.length} picks have changed hands</span></div>
      <div class="table-wrap"><table class="tbl compact">
        <thead><tr><th class="l">Pick</th><th class="l">Originally</th><th class="l">Now owned by</th>${DPV ? '<th>Value</th>' : ''}</tr></thead>
        <tbody>${traded.map(p => `<tr><td class="l"><span class="pick r${Math.min(p.round, 4)}"><b>${esc(p.season)} ${ord(p.round)}</b></span></td><td class="l">${teamTag(p.orig)}</td><td class="l">${teamTag(p.owner)}</td>${DPV ? `<td>${kfmt(pickValue(p.season, p.round, p.orig))}</td>` : ''}</tr>`).join('')}</tbody>
      </table></div>
    </div>`;
}

function bracketResult(bracket) {
  const byP = p => (bracket || []).find(m => m.p === p && m.w);
  const f = byP(1), third = byP(3);
  return { champ: f?.w, runner: f?.l, third: third?.w };
}

async function loadHistory() {
  S.historyLoading = true;
  const seasons = [];
  if (S.league.status === 'complete') seasons.push({ league: S.league, users: S.users, rosters: S.rosters, bracket: S.bracket });
  let id = S.league.previous_league_id, n = 0;
  while (id && id !== '0' && n < 15) {
    try {
      const [l, u, r, b] = await Promise.all([getM(`/league/${id}`), getM(`/league/${id}/users`), getM(`/league/${id}/rosters`), getM(`/league/${id}/winners_bracket`).catch(() => [])]);
      if (!l) break;
      seasons.push({ league: l, users: u || [], rosters: r || [], bracket: b || [] });
      id = l.previous_league_id; n++;
    } catch { break; }
  }
  S.history = seasons;
  S.historyLoading = false;
  if (S.tab === 'history') render();
}

function viewHistory() {
  if (!S.history) {
    if (!S.historyLoading) loadHistory();
    return `<div class="loading inline"><div class="spinner"></div><p>Digging through past seasons…</p></div>`;
  }
  if (!S.history.length) return `<div class="card empty">No finished seasons yet. Once a season wraps up, champions show up here.</div>${recordBook()}`;
  const trophies = {};
  const cards = S.history.map(h => {
    const users = Object.fromEntries(h.users.map(u => [u.user_id, u]));
    const team = rid => {
      const r = h.rosters.find(x => x.roster_id === rid); if (!r) return null;
      const u = users[r.owner_id] || {};
      const s = r.settings || {};
      return { rid, ownerId: r.owner_id, ...labelsFor(u, rid), avatar: avatarUrl(u.metadata?.avatar || u.avatar), w: s.wins || 0, l: s.losses || 0, pf: (s.fpts || 0) + (s.fpts_decimal || 0) / 100 };
    };
    const res = bracketResult(h.bracket);
    const champ = team(res.champ), runner = team(res.runner), third = team(res.third);
    const all = h.rosters.map(r => team(r.roster_id)).filter(Boolean);
    const best = [...all].sort((a, b) => b.w - a.w || b.pf - a.pf)[0];
    const pfKing = [...all].sort((a, b) => b.pf - a.pf)[0];
    if (champ?.ownerId) (trophies[champ.ownerId] ||= { n: 0, t: champ, years: [] }).n++, trophies[champ.ownerId].years.push(h.league.season);
    const line = (label, t, extra = '') => t ? `<div class="hl"><span class="muted xs">${label}</span><span class="hteam">${teamAvatar(t, 'sm')}${esc(t.name)}</span><span class="muted xs">${extra}</span></div>` : '';
    return `<div class="hcard">
      <div class="hyear">${esc(h.league.season)}</div>
      ${champ ? `<div class="champ" data-mgr="${esc(champ.ownerId)}" role="button" tabindex="0">${teamAvatar(champ, 'lg')}<div><div class="muted xs">🏆 Champion</div><div class="nm">${esc(champ.name)}</div><div class="muted xs">${esc(champ.owner)} · ${champ.w}-${champ.l}</div></div></div>` : '<div class="muted">No champion recorded</div>'}
      ${line('🥈 Runner-up', runner)}
      ${line('🥉 Third', third)}
      ${line('📋 Best record', best, best ? `${best.w}-${best.l}` : '')}
      ${line('🔥 Most points', pfKing, pfKing ? fmt(pfKing.pf, 1) : '')}
    </div>`;
  }).join('');
  const shelf = Object.values(trophies).sort((a, b) => b.n - a.n);
  return `
    ${shelf.length ? `<div class="card"><h2>Trophy case</h2><div class="shelf">${shelf.map(x => `<div class="trophy" data-mgr="${esc(x.t.ownerId)}" role="button" tabindex="0">${teamAvatar(x.t, 'lg')}<div><div class="nm">${esc(x.t.person || x.t.name)}</div><div class="cups">${'🏆'.repeat(x.n)}</div><div class="muted xs">${x.years.join(', ')}</div></div></div>`).join('')}</div></div>` : ''}
    <div class="history">${cards}</div>
    ${recordBook()}`;
}

// ---------- league archive: every season's games, keyed by manager ----------
// Past seasons never change, so their requests are shared between loaders.
const MEMO = {};
const getM = p => (MEMO[p] ||= get(p).catch(e => { delete MEMO[p]; throw e; }));

async function loadArchive() {
  S.archiveLoading = true;
  const seasons = [{ league: S.league, users: S.users, rosters: S.rosters, matchups: S.matchups, bracket: S.bracket || [], current: true }];
  try {
    let id = S.league.previous_league_id, n = 0;
    while (id && id !== '0' && n < 15) {
      const [l, u, r, b] = await Promise.all([getM(`/league/${id}`), getM(`/league/${id}/users`), getM(`/league/${id}/rosters`), getM(`/league/${id}/winners_bracket`).catch(() => [])]);
      if (!l) break;
      const weeks = range(1, 18);
      const ms = await Promise.all(weeks.map(w => getM(`/league/${id}/matchups/${w}`).catch(() => [])));
      const matchups = {}; weeks.forEach((w, i) => { if ((ms[i] || []).length) matchups[w] = ms[i]; });
      seasons.push({ league: l, users: u || [], rosters: r || [], matchups, bracket: b || [] });
      id = l.previous_league_id; n++;
    }
  } catch (e) { console.error('archive', e); }
  S.archive = buildArchive(seasons.reverse());
  S.archiveLoading = false;
  if (['rivals', 'history'].includes(S.tab)) render();
}
function needArchive() {
  if (!S.archive && !S.archiveLoading) loadArchive();
  return !S.archive;
}

// playoff games in the winners bracket, keyed by week and the two roster ids
function bracketGames(sz) {
  const st = sz.league.settings || {};
  const start = st.playoff_week_start || 15;
  const step = st.playoff_round_type === 2 ? 2 : 1;
  const out = {};
  for (const b of sz.bracket || []) {
    if (!b.t1 || !b.t2 || (b.p && b.p > 3)) continue;
    const week = start + (b.r - 1) * step;
    out[`${week}|${Math.min(b.t1, b.t2)}|${Math.max(b.t1, b.t2)}`] = b.p === 1 ? 'Final' : b.p === 3 ? '3rd place' : 'Playoffs';
  }
  return out;
}

function buildArchive(seasons) {
  const A = { seasons: {}, mgr: {}, games: [], rows: [], h2h: {}, playerGames: [], benchGames: [], order: [] };
  for (const sz of seasons) {
    const season = String(sz.league.season);
    const st = sz.league.settings || {};
    const start = st.playoff_week_start || 15;
    const users = Object.fromEntries((sz.users || []).map(u => [u.user_id, u]));
    const owner = {};
    for (const r of sz.rosters || []) {
      if (!r.owner_id) continue;
      owner[r.roster_id] = r.owner_id;
      // oldest to newest, so the newest labels stick
      A.mgr[r.owner_id] = { uid: r.owner_id, u: users[r.owner_id] || {}, lastRid: r.roster_id, lastSeason: season };
    }
    A.seasons[season] = { ...sz, owner, users, start };
    A.order.push(season);
    const lastDone = sz.current && S.inSeason ? S.week - 1 : 99;
    const pGames = bracketGames(sz);
    const row = {};
    const R = uid => (row[uid] ||= { season, uid, rid: Object.keys(owner).map(Number).find(k => owner[k] === uid), w: 0, l: 0, t: 0, mw: 0, ml: 0, pf: 0, pa: 0, g: 0, current: !!sz.current });
    Object.values(owner).forEach(R);
    for (const [wk, list] of Object.entries(sz.matchups || {})) {
      const w = Number(wk);
      if (w > lastDone || !(list || []).some(m => (m.points || 0) > 0)) continue;
      const rs = w < start;
      const groups = {};
      for (const m of list) if (m.matchup_id != null) (groups[m.matchup_id] ||= []).push(m);
      const played = [];
      for (const g of Object.values(groups)) {
        if (g.length !== 2) continue;
        const [a, b] = g;
        const key = `${w}|${Math.min(a.roster_id, b.roster_id)}|${Math.max(a.roster_id, b.roster_id)}`;
        const tag = rs ? '' : pGames[key];
        if (!rs && !tag) continue; // consolation games don't count
        const ua = owner[a.roster_id], ub = owner[b.roster_id];
        if (!ua || !ub) continue;
        const game = { season, week: w, tag, a: { uid: ua, rid: a.roster_id, pts: a.points || 0 }, b: { uid: ub, rid: b.roster_id, pts: b.points || 0 } };
        A.games.push(game); played.push(a, b);
        for (const [me, op] of [[game.a, game.b], [game.b, game.a]]) {
          const x = R(me.uid);
          if (rs) {
            x.g++; x.pf += me.pts; x.pa += op.pts;
            if (me.pts > op.pts) x.w++; else if (me.pts < op.pts) x.l++; else x.t++;
          }
          const h = ((A.h2h[me.uid] ||= {})[op.uid] ||= { w: 0, l: 0, t: 0, pf: 0, pa: 0, games: [] });
          if (me.pts > op.pts) h.w++; else if (me.pts < op.pts) h.l++; else h.t++;
          h.pf += me.pts; h.pa += op.pts;
          h.games.push({ season, week: w, tag, rid: me.rid, me: me.pts, op: op.pts });
        }
      }
      // league median game (regular season only)
      if (rs && st.league_average_match) {
        const pts = (list || []).map(m => m.points || 0).sort((x, y) => y - x);
        const half = Math.floor(pts.length / 2), cut = pts[half - 1], below = pts[half];
        for (const m of list) {
          const uid = owner[m.roster_id]; if (!uid) continue;
          const p = m.points || 0;
          if (cut === below && p === cut) continue;
          if (p >= cut) R(uid).mw++; else R(uid).ml++;
        }
      }
      for (const m of played) {
        const uid = owner[m.roster_id];
        (m.starters || []).forEach((pid, i) => {
          if (pid && pid !== '0') A.playerGames.push({ pid, pts: m.starters_points?.[i] || 0, uid, rid: m.roster_id, season, week: w });
        });
        for (const pid of m.players || []) {
          if ((m.starters || []).includes(pid)) continue;
          const p = m.players_points?.[pid];
          if (p != null && p > 0) A.benchGames.push({ pid, pts: p, uid, rid: m.roster_id, season, week: w, started: m.points || 0 });
        }
      }
    }
    // finish: bracket result, else playoff appearance, else regular-season rank
    const res = bracketResult(sz.bracket);
    const inBracket = new Set();
    for (const b of sz.bracket || []) if (!b.p || b.p <= 3) [b.t1, b.t2].forEach(t => t && inBracket.add(t));
    const sorted = Object.values(row).sort((a, b) => (b.w + b.mw) - (a.w + a.mw) || b.pf - a.pf);
    sorted.forEach((x, i) => {
      x.rank = i + 1;
      x.playoffs = inBracket.has(x.rid) || [res.champ, res.runner, res.third].includes(x.rid);
      const done = !sz.current || sz.league.status === 'complete';
      x.finish = res.champ && x.rid === res.champ ? 'champ' : res.runner && x.rid === res.runner ? 'runner' : res.third && x.rid === res.third ? 'third' : x.playoffs ? (done ? 'playoffs' : 'alive') : (done || S.week >= start ? 'missed' : 'tbd');
      if (sz.current && x.playoffs && !res.champ) {
        // still alive if not knocked out of a decided bracket game
        const out = (sz.bracket || []).some(b => b.l === x.rid && (!b.p || b.p === 1));
        x.finish = out ? 'playoffs' : 'alive';
      }
      A.rows.push(x);
    });
  }
  A.playerGames.sort((a, b) => b.pts - a.pts); A.playerGames = A.playerGames.slice(0, 40);
  A.benchGames.sort((a, b) => b.pts - a.pts); A.benchGames = A.benchGames.slice(0, 40);
  A.chrono = [...A.games].sort((a, b) => Number(a.season) - Number(b.season) || a.week - b.week);
  return A;
}

// a manager's labels, live with the Teams/Owners toggle
function M(uid) {
  const cur = S.teams.find(t => t.ownerId === uid);
  if (cur) return { uid, rid: cur.rid, name: cur.name, person: cur.person, teamName: cur.teamName, owner: cur.owner, avatar: cur.avatar, active: true };
  const m = S.archive?.mgr[uid];
  const u = m?.u || {};
  return { uid, rid: null, ...labelsFor(u, m?.lastRid || 0), avatar: avatarUrl(u.metadata?.avatar || u.avatar), active: false, lastSeason: m?.lastSeason };
}
function mgrTag(uid, cls = '') {
  const m = M(uid);
  return `<button class="teamtag ${cls}" data-mgr="${esc(uid)}">${teamAvatar(m, 'sm')}<span>${esc(m.name)}</span>${m.active ? '' : '<span class="tag dim">former</span>'}</button>`;
}
const wp = x => (x.w + x.t / 2) / Math.max(1, x.w + x.l + x.t);
const mLink = (season, week, rid, label) => `<button class="link" data-matchup="${week}|${rid}|${season}">${label}</button>`;
const when = (season, week, tag) => `${esc(season)} W${week}${tag ? ` · ${esc(tag)}` : ''}`;

function careers() {
  const A = S.archive, out = {};
  for (const r of A.rows) {
    const c = (out[r.uid] ||= { uid: r.uid, seasons: [], w: 0, l: 0, t: 0, mw: 0, ml: 0, pf: 0, pa: 0, g: 0, titles: 0, finals: 0, playoffs: 0, pw: 0, pl: 0 });
    c.seasons.push(r);
    for (const k of ['w', 'l', 't', 'mw', 'ml', 'pf', 'pa', 'g']) c[k] += r[k];
    if (r.finish === 'champ') c.titles++;
    if (r.finish === 'champ' || r.finish === 'runner') c.finals++;
    if (r.playoffs) c.playoffs++;
  }
  for (const g of A.games) if (g.tag) for (const [me, op] of [[g.a, g.b], [g.b, g.a]]) {
    const c = out[me.uid]; if (!c) continue;
    if (me.pts > op.pts) c.pw++; else if (me.pts < op.pts) c.pl++;
  }
  for (const c of Object.values(out)) { c.ppg = c.pf / Math.max(1, c.g); c.pct = wp(c); c.tot = { w: c.w + c.mw, l: c.l + c.ml, t: c.t }; }
  return out;
}

// longest and current win/loss runs per manager, regular season and playoffs together
function streaks() {
  const out = {};
  for (const g of S.archive.chrono) for (const [me, op] of [[g.a, g.b], [g.b, g.a]]) {
    const s = (out[me.uid] ||= { cur: null, bestW: null, bestL: null });
    const r = me.pts > op.pts ? 'W' : me.pts < op.pts ? 'L' : 'T';
    if (r === 'T') { s.cur = null; continue; }
    if (s.cur && s.cur.r === r) { s.cur.n++; s.cur.to = g; } else s.cur = { r, n: 1, from: g, to: g };
    const key = r === 'W' ? 'bestW' : 'bestL';
    if (!s[key] || s.cur.n > s[key].n) s[key] = { ...s.cur };
  }
  return out;
}
const span = s => s.from.season === s.to.season ? `${s.from.season} W${s.from.week}–W${s.to.week}` : `${s.from.season} W${s.from.week} – ${s.to.season} W${s.to.week}`;

// ---------- Rivals tab ----------
function seriesLine(a, b) {
  const h = S.archive.h2h[a]?.[b];
  if (!h) return 'First meeting';
  if (h.w === h.l) return `Series tied ${rec(h)}`;
  const lead = h.w > h.l ? a : b, x = h.w > h.l ? h : S.archive.h2h[b][a];
  return `${esc(M(lead).name)} leads ${rec(x)}`;
}

function viewRivals() {
  if (needArchive()) return `<div class="loading inline"><div class="spinner"></div><p>Pulling every game this league has played…</p></div>`;
  const A = S.archive, C = careers();
  const active = S.teams.map(t => t.ownerId).filter(Boolean).sort((a, b) => (C[b]?.pct || 0) - (C[a]?.pct || 0) || (C[b]?.pf || 0) - (C[a]?.pf || 0));
  // every pair once
  const pairs = [];
  for (const a of Object.keys(A.h2h)) for (const b of Object.keys(A.h2h[a])) if (a < b) {
    const h = A.h2h[a][b], n = h.w + h.l + h.t;
    pairs.push({ a, b, h, n, pg: h.games.filter(g => g.tag).length, avgTot: (h.pf + h.pa) / n, margin: Math.abs(h.pf - h.pa) / n });
  }
  const bothActive = p => active.includes(p.a) && active.includes(p.b);
  const fierce = pairs.filter(bothActive).sort((x, y) => y.n - x.n || Math.abs(x.h.w - x.h.l) - Math.abs(y.h.w - y.h.l) || x.margin - y.margin)[0];
  const lopsided = pairs.filter(p => bothActive(p) && p.n >= 3).sort((x, y) => Math.abs(y.h.w - y.h.l) / y.n - Math.abs(x.h.w - x.h.l) / x.n || y.n - x.n)[0];
  const shootout = pairs.filter(p => bothActive(p) && p.n >= 2).sort((x, y) => y.avgTot - x.avgTot)[0];
  const coinflip = pairs.filter(p => bothActive(p) && p.n >= 2).sort((x, y) => x.margin - y.margin)[0];
  const pcard = (icon, title, p, line) => p ? `<button class="callout rv" data-rival="${esc(p.a)}|${esc(p.b)}">
      <div class="co-h"><span>${icon}</span><span class="muted xs">${title}</span></div>
      <div class="rv-pair">${teamAvatar(M(p.a), 'sm')}<b>${esc(M(p.a).name)}</b><span class="muted">vs</span>${teamAvatar(M(p.b), 'sm')}<b>${esc(M(p.b).name)}</b></div>
      <div class="muted xs">${line}</div></button>` : '';
  const lead = p => p.h.w >= p.h.l ? [p.a, p.h] : [p.b, A.h2h[p.b][p.a]];

  // this week's games, with their history
  const cur = A.seasons[String(S.league.season)];
  const wk = S.matchups[S.week] || [];
  const bg = cur ? bracketGames(cur) : {};
  const groups = {};
  for (const m of wk) if (m.matchup_id != null) (groups[m.matchup_id] ||= []).push(m);
  const thisWeek = Object.values(groups).filter(g => g.length === 2).map(([a, b]) => ({ a, b, tag: S.week >= (cur?.start || 99) ? bg[`${S.week}|${Math.min(a.roster_id, b.roster_id)}|${Math.max(a.roster_id, b.roster_id)}`] : '' }))
    .filter(g => S.week < (cur?.start || 99) || g.tag);
  const twCard = S.inSeason && thisWeek.length ? `<div class="card">
    <div class="card-h"><h2>This week's history</h2><span class="muted xs">Week ${S.week}${thisWeek[0].tag ? ' · playoffs' : ''}</span></div>
    <div class="tw">${thisWeek.map(g => {
      const ua = S.byRid[g.a.roster_id]?.ownerId, ub = S.byRid[g.b.roster_id]?.ownerId;
      const h = A.h2h[ua]?.[ub];
      const last = h?.games[h.games.length - 1];
      return `<button class="tw-row" data-rival="${esc(ua)}|${esc(ub)}">
        <span class="tw-t">${teamAvatar(M(ua), 'sm')}<b>${esc(M(ua).name)}</b></span>
        <span class="tw-mid"><b>${h ? rec(h) : '0-0'}</b><span class="muted xs">${g.tag ? esc(g.tag) : 'all-time'}</span></span>
        <span class="tw-t r"><b>${esc(M(ub).name)}</b>${teamAvatar(M(ub), 'sm')}</span>
        <span class="tw-note muted xs">${h ? `${seriesLine(ua, ub)} · last met ${esc(last.season)} W${last.week}: ${last.me === last.op ? 'tied' : `${esc(M(last.me > last.op ? ua : ub).name)} won`} ${fmt(Math.max(last.me, last.op), 1)}–${fmt(Math.min(last.me, last.op), 1)}` : 'Never played each other. Clean slate.'}</span>
      </button>`;
    }).join('')}</div></div>` : '';

  // the grid
  const cell = (a, b) => {
    if (a === b) return '<td class="self"></td>';
    const h = A.h2h[a]?.[b];
    if (!h) return '<td class="na">–</td>';
    const n = h.w + h.l + h.t, p = wp(h);
    const k = Math.min(1, Math.abs(p - 0.5) * 2) * Math.min(1, n / 4);
    const bg = p > 0.5 ? `rgba(46,230,166,${0.1 + k * 0.6})` : p < 0.5 ? `rgba(255,92,122,${0.1 + k * 0.55})` : 'rgba(139,150,184,.15)';
    return `<td style="background:${bg}"><button class="cellbtn" data-rival="${esc(a)}|${esc(b)}" title="${esc(M(a).name)} vs ${esc(M(b).name)}">${rec(h)}</button></td>`;
  };
  const grid = `<div class="card">
    <div class="card-h"><h2>Head-to-head grid</h2><span class="muted xs">Row manager's record against each column · regular season + playoffs · tap a cell for every game</span></div>
    <div class="table-wrap"><table class="heat rgrid">
      <thead><tr><th class="l"></th>${active.map(u => `<th><button class="hav" data-mgr="${esc(u)}" title="${esc(M(u).name)}">${teamAvatar(M(u), 'sm')}</button></th>`).join('')}<th>All</th></tr></thead>
      <tbody>${active.map(a => `<tr><td class="l">${mgrTag(a)}</td>${active.map(b => cell(a, b)).join('')}<td class="b">${C[a] ? rec({ w: C[a].w + C[a].pw, l: C[a].l + C[a].pl, t: C[a].t }) : '–'}</td></tr>`).join('')}</tbody>
    </table></div>
  </div>`;

  // nemesis and favorite victim per manager
  const nv = a => {
    const opps = Object.entries(A.h2h[a] || {}).map(([b, h]) => ({ b, h, n: h.w + h.l + h.t, p: wp(h) })).filter(x => x.n >= 2);
    if (!opps.length) return null;
    const nem = [...opps].sort((x, y) => x.p - y.p || y.h.l - x.h.l)[0];
    const vic = [...opps].sort((x, y) => y.p - x.p || y.h.w - x.h.w)[0];
    return { nem: nem.p < 0.5 ? nem : null, vic: vic.p > 0.5 ? vic : null };
  };
  const nvCard = `<div class="card">
    <div class="card-h"><h2>Nemesis & favorite victim</h2><span class="muted xs">😈 worst record against · 🍽️ best record against · two or more meetings</span></div>
    <div class="nvl">${active.map(a => {
      const x = nv(a);
      const chip = (o, icon) => o ? `<button class="nv-chip" data-rival="${esc(a)}|${esc(o.b)}">${icon} ${teamAvatar(M(o.b), 'sm')}<span>${esc(M(o.b).name)}</span><b>${rec(o.h)}</b></button>` : `<span class="muted xs nv-none">${icon} nobody yet</span>`;
      return `<div class="nv-row"><div class="nv-who">${mgrTag(a)}</div><div class="nv-chips">${chip(x?.nem, '😈')}${chip(x?.vic, '🍽️')}</div></div>`;
    }).join('')}</div>
  </div>`;

  const playoffPairs = pairs.filter(p => p.pg).sort((x, y) => y.pg - x.pg || y.n - x.n);
  return `
    ${twCard}
    <section class="callouts">
      ${fierce ? pcard('🔥', 'Most played', fierce, `${fierce.n} meetings · ${seriesLine(fierce.a, fierce.b)}`) : ''}
      ${lopsided ? (() => { const [u, h] = lead(lopsided); return pcard('🔨', 'Most one-sided', lopsided, `${esc(M(u).name)} is ${rec(h)} in this one`); })() : ''}
      ${coinflip ? pcard('🪙', 'Coin flip', coinflip, `Average margin ${fmt(coinflip.margin, 1)} pts over ${coinflip.n} games`) : ''}
      ${shootout ? pcard('🎆', 'Shootout series', shootout, `${fmt(shootout.avgTot, 1)} combined points per game`) : ''}
    </section>
    ${grid}
    ${nvCard}
    ${playoffPairs.length ? `<div class="card"><div class="card-h"><h2>Playoff grudges</h2><span class="muted xs">Pairs that have met with a season on the line</span></div>
      <div class="mini-tx">${playoffPairs.slice(0, 8).map(p => {
        const g = p.h.games.filter(x => x.tag);
        return `<button class="mtx rvrow" data-rival="${esc(p.a)}|${esc(p.b)}"><span class="ic">⚔️</span><div><b>${esc(M(p.a).name)}</b> vs <b>${esc(M(p.b).name)}</b><div class="muted xs">${g.map(x => `${esc(x.season)} ${esc(x.tag)}: ${x.me > x.op ? esc(M(p.a).name) : esc(M(p.b).name)} ${fmt(Math.max(x.me, x.op), 1)}–${fmt(Math.min(x.me, x.op), 1)}`).join(' · ')}</div></div></button>`;
      }).join('')}</div></div>` : ''}
    <p class="muted xs foot">Counts regular-season and winners-bracket games since ${esc(A.order[0])}. Consolation games and the league-median game aren't head-to-head, so they're left out. Managers are tracked by Sleeper account, so a team that changed hands starts fresh with its new owner.</p>`;
}

function openRivalry(a, b) {
  const h = S.archive?.h2h[a]?.[b];
  const ma = M(a), mb = M(b);
  const games = h ? [...h.games].sort((x, y) => Number(y.season) - Number(x.season) || y.week - x.week) : [];
  const n = games.length;
  const big = (sign) => games.filter(g => sign * (g.me - g.op) > 0).sort((x, y) => sign * ((y.me - y.op) - (x.me - x.op)))[0];
  const bigA = big(1), bigB = big(-1);
  let run = null;
  for (const g of [...games].reverse()) { const r = g.me > g.op ? 'a' : g.me < g.op ? 'b' : 't'; run = run && run.r === r ? { r, n: run.n + 1 } : { r, n: 1 }; }
  const m = document.createElement('div');
  m.className = 'pmodal';
  m.innerHTML = `<div class="drawer-bg" data-pclose></div>
    <div class="pcard wide">
      <button class="x" data-pclose aria-label="Close">✕</button>
      <div class="rv-head">
        <button class="rv-side" data-mgr="${esc(a)}">${teamAvatar(ma, 'lg')}<b>${esc(ma.name)}</b><span class="muted xs">${esc(ma.owner)}</span></button>
        <div class="rv-score"><div class="big">${h ? `${h.w}<span class="muted">–</span>${h.l}${h.t ? `<span class="muted">–</span>${h.t}` : ''}` : '0–0'}</div><div class="muted xs">${n} game${n === 1 ? '' : 's'}</div></div>
        <button class="rv-side" data-mgr="${esc(b)}">${teamAvatar(mb, 'lg')}<b>${esc(mb.name)}</b><span class="muted xs">${esc(mb.owner)}</span></button>
      </div>
      ${h ? `<div class="tc-stats wide">
        <div><b>${fmt(h.pf, 1)}</b><span>${esc(ma.name)} points</span></div>
        <div><b>${fmt(h.pa, 1)}</b><span>${esc(mb.name)} points</span></div>
        <div><b>${fmt((h.pf - h.pa) / n, 1)}</b><span>Avg margin (${esc(ma.name)})</span></div>
        <div><b>${run && run.r !== 't' ? `${run.n} ${run.n === 1 ? 'win' : 'wins'}` : '—'}</b><span>Current run${run && run.r !== 't' ? ` · ${esc((run.r === 'a' ? ma : mb).name)}` : ''}</span></div>
      </div>
      <div class="rv-big">
        ${bigA ? `<div>💥 ${esc(ma.name)}'s biggest win: <b>${fmt(bigA.me - bigA.op, 1)}</b> pts, ${mLink(bigA.season, bigA.week, bigA.rid, when(bigA.season, bigA.week, bigA.tag))}</div>` : ''}
        ${bigB ? `<div>💥 ${esc(mb.name)}'s biggest win: <b>${fmt(bigB.op - bigB.me, 1)}</b> pts, ${mLink(bigB.season, bigB.week, bigB.rid, when(bigB.season, bigB.week, bigB.tag))}</div>` : ''}
      </div>
      <h3>Every meeting</h3>
      <div class="table-wrap"><table class="tbl compact">
        <thead><tr><th class="l">When</th><th>${esc(ma.name)}</th><th>${esc(mb.name)}</th><th class="l">Winner</th><th></th></tr></thead>
        <tbody>${games.map(g => `<tr class="${g.tag ? 'leader' : ''}"><td class="l">${when(g.season, g.week, g.tag)}</td><td class="${g.me > g.op ? 'b' : 'muted'}">${fmt(g.me, 1)}</td><td class="${g.op > g.me ? 'b' : 'muted'}">${fmt(g.op, 1)}</td><td class="l">${g.me === g.op ? 'Tie' : esc((g.me > g.op ? ma : mb).name)}</td><td>${mLink(g.season, g.week, g.rid, 'Box score')}</td></tr>`).join('')}</tbody>
      </table></div>` : `<p class="muted">These two have never played each other.</p>`}
    </div>`;
  document.body.appendChild(m);
  document.body.classList.add('noscroll');
}

// ---------- record book (History tab) ----------
function recordBook() {
  if (needArchive()) return `<div class="card"><h2>Record book</h2><div class="loading inline"><div class="spinner"></div><p>Pulling every game this league has played…</p></div></div>`;
  const A = S.archive, C = careers(), ST = streaks();
  const team = A.games.flatMap(g => [{ ...g.a, op: g.b, g }, { ...g.b, op: g.a, g }]).filter(x => x.pts > 0);
  const li = (rows, fn) => `<ol class="rb-list">${rows.map((x, i) => `<li><span class="rb-n">${i + 1}</span>${fn(x)}</li>`).join('')}</ol>`;
  const gameRow = (x, val) => `<div class="rb-main">${mgrTag(x.uid)}<span class="rb-val">${val}</span></div><div class="muted xs">vs ${esc(M(x.op.uid).name)} · ${mLink(x.g.season, x.g.week, x.rid, when(x.g.season, x.g.week, x.g.tag))}</div>`;
  const box = (icon, title, body) => body ? `<div class="rb-box"><h3>${icon} ${title}</h3>${body}</div>` : '';

  const hi = [...team].sort((a, b) => b.pts - a.pts).slice(0, 5);
  const lo = [...team].sort((a, b) => a.pts - b.pts).slice(0, 5);
  const blow = [...team].filter(x => x.pts > x.op.pts).sort((a, b) => (b.pts - b.op.pts) - (a.pts - a.op.pts)).slice(0, 5);
  const close = [...team].filter(x => x.pts > x.op.pts).sort((a, b) => (a.pts - a.op.pts) - (b.pts - b.op.pts)).slice(0, 5);
  const badLoss = [...team].filter(x => x.pts < x.op.pts).sort((a, b) => b.pts - a.pts).slice(0, 5);
  const ugly = [...team].filter(x => x.pts > x.op.pts && x.op.pts > 0).sort((a, b) => a.pts - b.pts).slice(0, 5);

  const done = A.rows.filter(r => r.g >= 4);
  const sMost = [...done].sort((a, b) => b.pf / b.g - a.pf / a.g).slice(0, 5);
  const sLeast = [...done].sort((a, b) => a.pf / a.g - b.pf / b.g).slice(0, 5);
  const sBest = [...done].sort((a, b) => wp(b) - wp(a) || b.pf - a.pf).slice(0, 5);
  const sWorst = [...done].sort((a, b) => wp(a) - wp(b) || a.pf - b.pf).slice(0, 5);
  const sUnlucky = [...done].sort((a, b) => b.pa / b.g - a.pa / a.g).slice(0, 5);
  const seasonRow = (r, val) => `<div class="rb-main">${mgrTag(r.uid)}<span class="rb-val">${val}</span></div><div class="muted xs">${esc(r.season)}${r.current ? ' (in progress)' : ''} · ${rec(r)} · ${fmt(r.pf, 1)} PF</div>`;
  const playerRowRB = x => `<div class="rb-main"><button class="link pl" data-player="${esc(x.pid)}">${posBadge(P(x.pid).pos)} ${esc(P(x.pid).n)}</button><span class="rb-val">${fmt(x.pts, 1)}</span></div><div class="muted xs">for ${esc(M(x.uid).name)} · ${mLink(x.season, x.week, x.rid, when(x.season, x.week, ''))}</div>`;

  const st = Object.entries(ST).map(([uid, s]) => ({ uid, ...s }));
  const longW = st.filter(s => s.bestW).sort((a, b) => b.bestW.n - a.bestW.n).slice(0, 5);
  const longL = st.filter(s => s.bestL).sort((a, b) => b.bestL.n - a.bestL.n).slice(0, 5);
  const hot = st.filter(s => s.cur && s.cur.n >= 3 && M(s.uid).active).sort((a, b) => b.cur.n - a.cur.n);

  const all = Object.values(C).sort((a, b) => b.titles - a.titles || b.pct - a.pct || b.pf - a.pf);
  const fin = r => ({ champ: '🏆', runner: '🥈', third: '🥉', playoffs: '🎟️', alive: '🟢', missed: '·', tbd: '…' })[r.finish] || '';
  const standings = `<div class="card">
    <div class="card-h"><h2>All-time standings</h2><span class="muted xs">Since ${esc(A.order[0])} · tap a manager for their career</span></div>
    <div class="table-wrap"><table class="tbl compact">
      <thead><tr><th class="l">#</th><th class="l">Manager</th><th>Yrs</th><th>H2H</th><th>Win %</th><th title="Head-to-head plus the league-median game">With median</th><th>PF/G</th><th>Playoffs</th><th>Playoff W-L</th><th class="l">Seasons</th></tr></thead>
      <tbody>${all.map((c, i) => `<tr class="${c.titles ? 'leader' : ''}"><td class="l muted">${i + 1}</td><td class="l">${mgrTag(c.uid)}</td><td>${c.seasons.length}</td><td class="b">${rec(c)}</td><td>${pct(c.pct)}</td><td>${rec(c.tot)}</td><td>${fmt(c.ppg, 1)}</td><td>${c.playoffs}/${c.seasons.length}</td><td>${c.pw}-${c.pl}</td><td class="l fins">${c.seasons.map(r => `<span title="${esc(r.season)}: ${esc({ champ: 'Champion', runner: 'Runner-up', third: 'Third', playoffs: 'Playoffs', alive: 'Still alive', missed: 'Missed playoffs', tbd: 'In progress' }[r.finish])}">${fin(r)}</span>`).join('')}</td></tr>`).join('')}</tbody>
    </table></div>
    <p class="muted xs">🏆 champion · 🥈 runner-up · 🥉 third · 🎟️ made playoffs · 🟢 still alive · · missed</p>
  </div>`;

  return `
    ${standings}
    <div class="card"><div class="card-h"><h2>Record book · single games</h2><span class="muted xs">Regular season + playoffs</span></div>
      <div class="rb-grid">
        ${box('💥', 'Highest scores', li(hi, x => gameRow(x, fmt(x.pts, 1))))}
        ${box('🧊', 'Lowest scores', li(lo, x => gameRow(x, fmt(x.pts, 1))))}
        ${box('🔨', 'Biggest blowouts', li(blow, x => gameRow(x, `+${fmt(x.pts - x.op.pts, 1)}`)))}
        ${box('😮‍💨', 'Closest wins', li(close, x => gameRow(x, `+${fmt(x.pts - x.op.pts, 2)}`)))}
        ${box('💔', 'Best score in a loss', li(badLoss, x => gameRow(x, fmt(x.pts, 1))))}
        ${box('🍀', 'Worst score in a win', li(ugly, x => gameRow(x, fmt(x.pts, 1))))}
      </div></div>
    <div class="card"><div class="card-h"><h2>Record book · seasons</h2><span class="muted xs">Regular season, per game so short seasons compare fairly</span></div>
      <div class="rb-grid">
        ${box('🚀', 'Most points per game', li(sMost, r => seasonRow(r, fmt(r.pf / r.g, 1))))}
        ${box('🐢', 'Fewest points per game', li(sLeast, r => seasonRow(r, fmt(r.pf / r.g, 1))))}
        ${box('👑', 'Best records', li(sBest, r => seasonRow(r, pct(wp(r)))))}
        ${box('🪦', 'Worst records', li(sWorst, r => seasonRow(r, pct(wp(r)))))}
        ${box('🌧️', 'Toughest schedule faced <span class="muted xs">PA/G</span>', li(sUnlucky, r => seasonRow(r, fmt(r.pa / r.g, 1))))}
      </div></div>
    <div class="card"><div class="card-h"><h2>Record book · players & streaks</h2></div>
      <div class="rb-grid">
        ${box('⭐', 'Best player games (started)', li(A.playerGames.slice(0, 8), playerRowRB))}
        ${box('🪑', 'Biggest bench games', li(A.benchGames.slice(0, 5), playerRowRB))}
        ${box('📈', 'Longest win streaks', li(longW, s => `<div class="rb-main">${mgrTag(s.uid)}<span class="rb-val">${s.bestW.n}</span></div><div class="muted xs">${span(s.bestW)}</div>`))}
        ${box('📉', 'Longest losing streaks', li(longL, s => `<div class="rb-main">${mgrTag(s.uid)}<span class="rb-val">${s.bestL.n}</span></div><div class="muted xs">${span(s.bestL)}</div>`))}
        ${hot.length ? box('🔥', 'Active streaks (3+)', li(hot, s => `<div class="rb-main">${mgrTag(s.uid)}<span class="rb-val ${s.cur.r === 'W' ? 'up' : 'down'}">${s.cur.r}${s.cur.n}</span></div><div class="muted xs">since ${esc(s.cur.from.season)} W${s.cur.from.week}</div>`)) : ''}
      </div></div>`;
}

// ---------- manager profile ----------
function openManager(uid) {
  if (!S.archive) {
    if (!S.archiveLoading) loadArchive().then(() => openManager(uid));
    else { const t = setInterval(() => { if (S.archive) { clearInterval(t); openManager(uid); } }, 300); }
    return;
  }
  document.querySelectorAll('.pmodal.mgr').forEach(x => x.remove());
  const A = S.archive, m = M(uid), c = careers()[uid], s = streaks()[uid] || {};
  if (!c) return;
  const team = A.games.flatMap(g => [g.a.uid === uid ? { ...g.a, op: g.b, g } : null, g.b.uid === uid ? { ...g.b, op: g.a, g } : null]).filter(Boolean).filter(x => x.pts > 0);
  const best = [...team].sort((a, b) => b.pts - a.pts)[0], worst = [...team].sort((a, b) => a.pts - b.pts)[0];
  const opps = Object.entries(A.h2h[uid] || {}).map(([b, h]) => ({ b, h, n: h.w + h.l + h.t, p: wp(h) })).sort((x, y) => y.p - x.p || y.n - x.n);
  const multi = opps.filter(o => o.n >= 2);
  const nem = [...multi].sort((x, y) => x.p - y.p || y.h.l - x.h.l)[0], vic = multi[0];
  // franchise players: most starter points for this manager
  const fp = {};
  for (const sz of Object.values(A.seasons)) {
    const lastDone = sz.current && S.inSeason ? S.week - 1 : 99;
    for (const [wk, list] of Object.entries(sz.matchups || {})) {
      if (Number(wk) > lastDone) continue;
      for (const mm of list || []) {
        if (sz.owner[mm.roster_id] !== uid) continue;
        (mm.starters || []).forEach((pid, i) => { if (pid && pid !== '0') { const x = (fp[pid] ||= { pid, pts: 0, g: 0 }); x.pts += mm.starters_points?.[i] || 0; x.g++; } });
      }
    }
  }
  const franchise = Object.values(fp).sort((a, b) => b.pts - a.pts).slice(0, 5);
  // trades, when the trade tracker has loaded
  let tradeLine = '';
  if (m.rid && S.tradeData) {
    const tl = tradeLedger(gradeTrades()).find(x => x.rid === m.rid);
    if (tl) {
      const partners = {};
      for (const t of gradeTrades()) if (t.sides.some(x => x.rid === m.rid)) for (const x of t.sides) if (x.rid !== m.rid) partners[x.rid] = (partners[x.rid] || 0) + 1;
      const top = Object.entries(partners).sort((a, b) => b[1] - a[1])[0];
      tradeLine = `<div class="mp-trade"><span>🤝 <b>${tl.trades}</b> trades · ${tl.wins} won on points · net ${tl.net >= 0 ? '+' : ''}${fmt(tl.net, 1)} pts</span>${top ? `<span class="muted xs">Favorite trade partner: ${esc(S.byRid[top[0]]?.name || '')} (${top[1]})</span>` : ''}<button class="link" data-ledger="${m.rid}">Trade ledger →</button></div>`;
    }
  } else if (m.rid && !S.tradeLoading) loadTradeData();
  const finish = r => ({ champ: '🏆 Champion', runner: '🥈 Runner-up', third: '🥉 Third', playoffs: '🎟️ Playoffs', alive: '🟢 Still alive', missed: 'Missed playoffs', tbd: 'In progress' })[r.finish];
  const seasonsDesc = [...c.seasons].sort((a, b) => Number(b.season) - Number(a.season));
  const nameIn = r => { const sz = A.seasons[r.season]; const u = sz.users[uid] || {}; return u.metadata?.team_name || u.display_name || ''; };
  const el = document.createElement('div');
  el.className = 'pmodal mgr';
  el.innerHTML = `<div class="drawer-bg" data-pclose></div>
    <div class="pcard wide">
      <button class="x" data-pclose aria-label="Close">✕</button>
      <div class="dh">${teamAvatar(m, 'xl')}<div>
        <h2>${esc(m.person)}</h2>
        <div class="muted">${esc(m.teamName)}${m.active ? '' : ` · former manager, last seen ${esc(m.lastSeason)}`}</div>
        <div class="cups">${'🏆'.repeat(c.titles)}${c.titles ? '' : ''}</div>
        ${m.active ? `<button class="link" data-team="${m.rid}">Current roster →</button>` : ''}
      </div></div>
      <div class="tc-stats wide">
        <div><b>${rec(c)}</b><span>Career H2H</span></div>
        <div><b>${pct(c.pct)}</b><span>Win %</span></div>
        <div><b>${c.titles}</b><span>Titles</span></div>
        <div><b>${c.playoffs}/${c.seasons.length}</b><span>Playoff trips</span></div>
        <div><b>${c.pw}-${c.pl}</b><span>Playoff record</span></div>
        <div><b>${fmt(c.ppg, 1)}</b><span>Points / game</span></div>
      </div>
      ${tradeLine}
      <h3>Season by season</h3>
      <div class="table-wrap"><table class="tbl compact">
        <thead><tr><th class="l">Season</th><th class="l">Team</th><th>H2H</th><th>With median</th><th>PF/G</th><th>RS rank</th><th class="l">Finish</th></tr></thead>
        <tbody>${seasonsDesc.map(r => `<tr class="${r.finish === 'champ' ? 'leader' : ''}"><td class="l">${esc(r.season)}</td><td class="l">${esc(nameIn(r))}</td><td class="b">${rec(r)}</td><td>${r.w + r.mw}-${r.l + r.ml}</td><td>${r.g ? fmt(r.pf / r.g, 1) : '—'}</td><td>#${r.rank}</td><td class="l">${finish(r)}</td></tr>`).join('')}</tbody>
      </table></div>
      <div class="mp-grid">
        <div class="rb-box"><h3>📌 Highs & lows</h3>
          ${best ? `<div class="mp-l">💥 Best game <b>${fmt(best.pts, 1)}</b> vs ${esc(M(best.op.uid).name)} · ${mLink(best.g.season, best.g.week, best.rid, when(best.g.season, best.g.week, best.g.tag))}</div>` : ''}
          ${worst ? `<div class="mp-l">🧊 Worst game <b>${fmt(worst.pts, 1)}</b> vs ${esc(M(worst.op.uid).name)} · ${mLink(worst.g.season, worst.g.week, worst.rid, when(worst.g.season, worst.g.week, worst.g.tag))}</div>` : ''}
          ${s.bestW ? `<div class="mp-l">📈 Longest win streak <b>${s.bestW.n}</b> · <span class="muted xs">${span(s.bestW)}</span></div>` : ''}
          ${s.bestL ? `<div class="mp-l">📉 Longest skid <b>${s.bestL.n}</b> · <span class="muted xs">${span(s.bestL)}</span></div>` : ''}
          ${s.cur ? `<div class="mp-l">${s.cur.r === 'W' ? '🔥' : '🥶'} Current streak <b>${s.cur.r}${s.cur.n}</b></div>` : ''}
        </div>
        <div class="rb-box"><h3>⭐ Franchise players</h3><div class="muted xs" style="margin-bottom:6px">Most points scored in this manager's starting lineup</div>
          ${franchise.map(x => `<div class="mp-l"><button class="link pl" data-player="${esc(x.pid)}">${posBadge(P(x.pid).pos)} ${esc(P(x.pid).n)}</button> <b>${fmt(x.pts, 1)}</b> <span class="muted xs">in ${x.g} starts</span></div>`).join('') || '<span class="muted">No starts yet.</span>'}
        </div>
      </div>
      <h3>Head-to-head</h3>
      <div class="mp-nv">
        ${nem && nem.p < 0.5 ? `<button class="nv-chip" data-rival="${esc(uid)}|${esc(nem.b)}">😈 Nemesis ${teamAvatar(M(nem.b), 'sm')}<span>${esc(M(nem.b).name)}</span><b>${rec(nem.h)}</b></button>` : ''}
        ${vic && vic.p > 0.5 ? `<button class="nv-chip" data-rival="${esc(uid)}|${esc(vic.b)}">🍽️ Favorite victim ${teamAvatar(M(vic.b), 'sm')}<span>${esc(M(vic.b).name)}</span><b>${rec(vic.h)}</b></button>` : ''}
      </div>
      <div class="mp-h2h">${opps.map(o => `<button class="mp-opp" data-rival="${esc(uid)}|${esc(o.b)}">${teamAvatar(M(o.b), 'sm')}<span class="nm">${esc(M(o.b).name)}</span><b class="${o.p > 0.5 ? 'up' : o.p < 0.5 ? 'down' : ''}">${rec(o.h)}</b></button>`).join('')}</div>
    </div>`;
  document.body.appendChild(el);
  document.body.classList.add('noscroll');
}

// phone: every tab, plus the header controls, in one sheet
function openMore() {
  document.querySelector('.sheet')?.remove();
  const el = document.createElement('div');
  el.className = 'sheet';
  el.innerHTML = `<div class="drawer-bg" data-sheet=""></div>
    <div class="sheet-panel">
      <div class="sheet-grip"></div>
      <div class="sheet-grid">${TABS.map(([k, label]) => `<button data-sheet="${k}" class="${S.tab === k ? 'on' : ''}"><span class="bi">${TAB_ICON[k]}</span><span>${k === 'overview' ? 'Home' : esc(label)}</span></button>`).join('')}</div>
      <div class="sheet-row"><span class="muted xs">Show teams by</span><div class="seg name-toggle"><button data-nm="team" class="${S.nameMode !== 'owner' ? 'on' : ''}">Team name</button><button data-nm="owner" class="${S.nameMode === 'owner' ? 'on' : ''}">Owner</button></div></div>
      <div class="sheet-row"><button class="ghost" id="refresh">↻ Refresh data</button><button class="ghost" id="switch">Switch league</button></div>
    </div>`;
  document.body.appendChild(el);
  document.body.classList.add('noscroll');
}

// ---------- setup (pick a league) ----------
function renderSetup(msg = '') {
  $('#app').innerHTML = `<div class="setup">
    <div class="setup-card">
      <div class="logo">🏈</div>
      <h1>Dynasty HQ</h1>
      <p class="muted">Enter your Sleeper username to find your league, or paste a league ID.</p>
      ${msg ? `<div class="err">${esc(msg)}</div>` : ''}
      <form id="userForm" class="row">
        <input id="username" placeholder="Sleeper username" autocomplete="off" value="${esc(store.get('username') || '')}">
        <button class="primary">Find leagues</button>
      </form>
      <div id="leagueList"></div>
      <div class="or"><span>or</span></div>
      <form id="idForm" class="row">
        <input id="leagueId" placeholder="League ID (from the league's URL)" autocomplete="off" inputmode="numeric">
        <button class="ghost">Open</button>
      </form>
    </div>
  </div>`;
}

async function findLeagues(username) {
  const box = $('#leagueList');
  box.innerHTML = '<div class="muted">Looking…</div>';
  try {
    const [user, nfl] = await Promise.all([get(`/user/${encodeURIComponent(username)}`), get('/state/nfl')]);
    if (!user) { box.innerHTML = '<div class="err">No Sleeper user with that name.</div>'; return; }
    store.set('username', username);
    const seasons = [nfl.season, String(Number(nfl.season) - 1)];
    if (nfl.league_season && !seasons.includes(nfl.league_season)) seasons.unshift(nfl.league_season);
    const lists = await Promise.all(seasons.map(s => get(`/user/${user.user_id}/leagues/nfl/${s}`).catch(() => [])));
    const seen = new Set();
    const leagues = lists.flat().filter(l => l && !seen.has(l.league_id) && seen.add(l.league_id));
    if (!leagues.length) { box.innerHTML = '<div class="err">No leagues found for that user in recent seasons.</div>'; return; }
    box.innerHTML = `<div class="llist">${leagues.map(l => `<button class="lpick" data-league="${esc(l.league_id)}">
      ${l.avatar ? `<img class="av" src="${esc(avatarUrl(l.avatar))}" alt="">` : '<span class="av">🏈</span>'}
      <div><div class="nm">${esc(l.name)}</div><div class="muted xs">${esc(l.season)} · ${l.total_rosters} teams · ${{ 0: 'Redraft', 1: 'Keeper', 2: 'Dynasty' }[l.settings?.type] || ''}</div></div>
    </button>`).join('')}</div>`;
  } catch (e) {
    box.innerHTML = `<div class="err">Couldn't reach Sleeper: ${esc(e.message)}</div>`;
  }
}

// ---------- live refresh ----------
let liveTimer = null;
function startLive() {
  clearInterval(liveTimer);
  if (!S.inSeason) return;
  liveTimer = setInterval(async () => {
    if (document.hidden || S.tab !== 'overview' || !$('#drawer').hidden) return;
    try {
      S.matchups[S.week] = await get(`/league/${S.league.league_id}/matchups/${S.week}`);
      computeStats();
      const y = window.scrollY;
      render();
      window.scrollTo(0, y);
    } catch { /* try again next tick */ }
  }, LIVE_REFRESH_MS);
}

async function openLeague(id) {
  try {
    await loadAll(id);
    store.set('leagueId', id);
    const url = new URL(location.href); url.searchParams.set('league', id); history.replaceState(null, '', url);
    render();
    startLive();
  } catch (e) {
    console.error(e);
    store.del('leagueId');
    renderSetup(`Couldn't load that league: ${e.message}`);
  }
}

// ---------- events ----------
document.addEventListener('click', e => {
  const el = e.target.closest('[data-dcsort],[data-hit],[data-dcpos],[data-stand],[data-regret],[data-ohall],[data-oh],#more,[data-jump],[data-sheet],[data-mgr],[data-rival],[data-nm],[data-ledger],[data-tpr],#moreMoves,[data-pclose],[data-matchup],[data-trade],[data-player],[data-tab],[data-team],[data-txf],[data-league],[data-close],#refresh,#switch');
  if (!el) return;
  if (el.dataset.dcsort) { S.dcSort = el.dataset.dcsort; render(); return; }
  if (el.dataset.hit) return openHit(el.dataset.hit);
  if (el.dataset.dcpos) { S.dcPos = el.dataset.dcpos; render(); return; }
  if (el.dataset.stand) { S.standMode = el.dataset.stand; const c = $('#standings'); if (c) c.outerHTML = standingsCard(); return; }
  if (el.dataset.regret) return openRegret(Number(el.dataset.regret));
  if (el.dataset.ohall) return ohAll(el.dataset.ohall === '1');
  if (el.dataset.oh) return ohToggle(Number(el.dataset.oh));
  if (el.id === 'more') return openMore();
  if (el.dataset.jump) { const t = document.getElementById(el.dataset.jump); if (t) window.scrollTo({ top: t.getBoundingClientRect().top + window.scrollY - 58, behavior: 'smooth' }); return; }
  if (el.dataset.sheet != null) { document.querySelector('.sheet')?.remove(); document.body.classList.remove('noscroll'); if (el.dataset.sheet) { el.dataset.tab = el.dataset.sheet; } else return; }
  if (el.matches('[data-pclose]')) { el.closest('.pmodal')?.remove(); if (!document.querySelector('.pmodal') && $('#drawer').hidden) document.body.classList.remove('noscroll'); return; }
  if (el.dataset.mgr) { e.preventDefault(); return openManager(el.dataset.mgr); }
  if (el.dataset.rival) { const [a, b] = el.dataset.rival.split('|'); return openRivalry(a, b); }
  if (el.dataset.matchup) { const [w, r, y] = el.dataset.matchup.split('|'); return openMatchup(Number(w), Number(r), y); }
  if (el.dataset.trade) return goToTrade(el.dataset.trade);
  if (el.dataset.ledger) return openTradeLedger(Number(el.dataset.ledger));
  if (el.dataset.player) return openPlayer(el.dataset.player);
  if (el.matches('[data-close]')) return closeDrawer();
  if (el.id === 'refresh') return openLeague(S.league.league_id);
  if (el.closest('.sheet') && (el.dataset.nm || el.id === 'refresh' || el.id === 'switch')) { document.querySelector('.sheet')?.remove(); document.body.classList.remove('noscroll'); }
  if (el.dataset.nm) {
    S.nameMode = el.dataset.nm; store.set('nameMode', S.nameMode);
    buildTeams(); computeStats(); S.history = S.history; render(); return;
  }
  if (el.dataset.tpr) { S.tprMode = el.dataset.tpr; $('#view').innerHTML = renderTab(); jumpChips(); return; }
  if (el.id === 'moreMoves') { S.movesAll = true; $('#view').innerHTML = renderTab(); jumpChips(); return; }
  if (el.id === 'switch') { clearInterval(liveTimer); store.del('leagueId'); history.replaceState(null, '', location.pathname); return renderSetup(); }
  if (el.dataset.league) return openLeague(el.dataset.league);
  if (el.dataset.team) { e.preventDefault(); document.querySelectorAll('.pmodal.mgr').forEach(x => x.remove()); return openTeam(Number(el.dataset.team)); }
  if (el.dataset.txf) { S.txFilter = el.dataset.txf; $('#view').innerHTML = renderTab(); jumpChips(); return; }
  if (el.dataset.tab) {
    if (el.closest('.bnav') && S.tab === el.dataset.tab) { window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
    S.tab = el.dataset.tab; closePlayer(true); closeDrawer(); render(); window.scrollTo(0, 0);
  }
});
document.addEventListener('submit', e => {
  e.preventDefault();
  if (e.target.id === 'userForm') { const u = $('#username').value.trim(); if (u) findLeagues(u); }
  if (e.target.id === 'idForm') { const id = $('#leagueId').value.trim(); if (id) openLeague(id); }
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') { if (document.querySelector('.sheet')) { document.querySelector('.sheet').remove(); document.body.classList.remove('noscroll'); } else if (document.querySelector('.pmodal')) closePlayer(); else closeDrawer(); }
  if (e.key === 'Enter' && e.target.dataset?.player) openPlayer(e.target.dataset.player);
});

// ---------- boot ----------
(function boot() {
  const id = new URLSearchParams(location.search).get('league') || store.get('leagueId') || DEFAULT_LEAGUE;
  if (id) openLeague(id); else renderSetup();
})();
