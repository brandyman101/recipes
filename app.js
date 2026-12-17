/* ============================================================
   Brandel Family Recipes — app
   Vanilla JS. No frameworks, no CDNs, no build step.

   Data lives in the repo:
     data/recipes/index.json      -> ["id", ...] manifest
     data/recipes/<id>.json       -> one recipe per file
     data/meal-plan.json          -> { weeks: { "YYYY-MM-DD": {...} } }

   Editing + meal planner persist through a private write bridge
   (a Cloudflare Worker holding the GitHub token securely server-side).
   Reads are direct from the public repo; writes POST to the bridge.
   No login, no per-device setup, no token in the repo — editing is on.
   ============================================================ */
'use strict';

/* ---------------- Config ---------------- */
const REPO = { owner: 'brandyman101', repo: 'recipes', branch: 'main' };
/* Private write bridge — set to the deployed Worker URL. */
const BRIDGE = 'https://recipe-bridge.brandelavi.workers.dev';
const editingEnabled = () => true; // editing is always on; no login gate
const KNOWN_CATEGORIES = ['main', 'side', 'soup', 'salad', 'fish', 'chicken',
                          'meat', 'dessert', 'baking', 'breakfast'];

/* ---------------- State ---------------- */
let recipes = [];          // recipe metadata, in manifest order (list/search/filter)
let byId = {};             // id -> FULL recipe (on-demand cache via ensureRecipe)
let metaById = {};         // id -> lightweight metadata (loaded at boot)
// Fetch a full recipe JSON on demand; cached in byId after first load.
async function ensureRecipe(id) {
  if (byId[id]) return byId[id];
  try {
    const r = await (await fetch('data/recipes/' + id + '.json?v=' + Date.now())).json();
    if (r && r.id) { byId[id] = r; return r; }
  } catch (e) { console.warn('Could not load recipe', id, e); }
  return null;
}
// Metadata lookup with full-recipe fallback for fields only in the JSON.
function recipeMeta(id) {
  return metaById[id] || byId[id] || null;
}
let mealPlan = { weeks: {} };
let plannerOffset = 0;     // weeks away from the current week
let filters = { q: '', kosher: 'all', kfp: false, category: 'all',
                maxTime: 0, tag: 'all', leftovers: false, sort: 'asc', favorites: false, noah: false };
let editDraft = null;      // working copy while the edit form is open
let currentEditSha = null;  // GitHub blob SHA when the edit page loaded (for 409 conflict detection)
let editingSlot = null;    // {key, di, meal} while a planner slot is being edited

/* ---------------- Fun UI: local-only state (2026-11-10) ----------------
   Favorites, ratings, theme, and dark mode live in localStorage only —
   no new bridge writes or data files. */
const LS = {
  get(key, fallback) {
    try { const v = localStorage.getItem(key); return v == null ? fallback : JSON.parse(v); }
    catch (e) { return fallback; }
  },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {} }
};
const FAVORITES_KEY = 'brandel-favorites'; // array of recipe ids
const RATINGS_KEY = 'brandel-ratings';     // {recipeId: stars}
function getFavorites() { const f = LS.get(FAVORITES_KEY, []); return Array.isArray(f) ? f : []; }
function isFavorite(id) { return getFavorites().includes(id); }
function setFavorite(id, on) {
  let f = getFavorites();
  f = on ? [...new Set([...f, id])] : f.filter(x => x !== id);
  LS.set(FAVORITES_KEY, f);
  return on;
}
function getRatings() { const r = LS.get(RATINGS_KEY, {}); return (r && typeof r === 'object') ? r : {}; }
function getRating(id) { return getRatings()[id] || 0; }
function setRating(id, stars) { const r = getRatings(); r[id] = stars; LS.set(RATINGS_KEY, r); }

/* ---------- #1 Confetti cannon (playground) ---------- */
let confettiCanvas = null, confettiCtx = null, confettiParts = [], confettiRaf = null;
const CONFETTI_COLORS = ['#ff5d3a', '#0e9b8a', '#f5a800', '#e85d8a', '#2f6fed', '#2fa84f'];
function sizeConfettiCanvas() {
  if (!confettiCanvas) return;
  confettiCanvas.width = window.innerWidth;
  confettiCanvas.height = window.innerHeight;
}
function burstConfetti(x, y, count) {
  if (!confettiCanvas) {
    confettiCanvas = document.getElementById('confetti');
    if (!confettiCanvas) return;
    confettiCtx = confettiCanvas.getContext('2d');
    sizeConfettiCanvas();
  }
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const n = reduced ? Math.min(count || 40, 20) : (count || 60);
  for (let i = 0; i < n; i++) {
    const a = Math.random() * Math.PI * 2, sp = 4 + Math.random() * 9;
    confettiParts.push({
      x, y,
      vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 5,
      w: 5 + Math.random() * 6, h: 8 + Math.random() * 7,
      rot: Math.random() * Math.PI, vr: (Math.random() - 0.5) * 0.3,
      color: CONFETTI_COLORS[Math.floor(Math.random() * CONFETTI_COLORS.length)],
      life: 1, decay: 0.008 + Math.random() * 0.008,
      circle: Math.random() < 0.3
    });
  }
  if (!confettiRaf) confettiTick();
}
function confettiTick() {
  confettiCtx.clearRect(0, 0, confettiCanvas.width, confettiCanvas.height);
  confettiParts = confettiParts.filter(p => p.life > 0);
  confettiParts.forEach(p => {
    p.x += p.vx; p.y += p.vy; p.vy += 0.28; p.vx *= 0.99; p.rot += p.vr; p.life -= p.decay;
    confettiCtx.save();
    confettiCtx.translate(p.x, p.y);
    confettiCtx.rotate(p.rot);
    confettiCtx.globalAlpha = Math.max(p.life, 0);
    confettiCtx.fillStyle = p.color;
    if (p.circle) { confettiCtx.beginPath(); confettiCtx.arc(0, 0, p.w / 2, 0, Math.PI * 2); confettiCtx.fill(); }
    else confettiCtx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h * Math.abs(Math.sin(p.rot * 2)) + 1.5);
    confettiCtx.restore();
  });
  if (confettiParts.length) { confettiRaf = requestAnimationFrame(confettiTick); }
  else { confettiRaf = null; confettiCtx.clearRect(0, 0, confettiCanvas.width, confettiCanvas.height); }
}

/* ---------- #3 Ripple for primary buttons (playground) ---------- */
function addRipple(btn, e) {
  const rect = btn.getBoundingClientRect();
  const d = Math.max(rect.width, rect.height);
  const span = document.createElement('span');
  span.className = 'ripple-ink';
  span.style.width = span.style.height = d + 'px';
  const x = (e && e.clientX) ? e.clientX - rect.left - d / 2 : rect.width / 2 - d / 2;
  const y = (e && e.clientY) ? e.clientY - rect.top - d / 2 : rect.height / 2 - d / 2;
  span.style.left = x + 'px';
  span.style.top = y + 'px';
  btn.appendChild(span);
  setTimeout(() => span.remove(), 600);
}

/* ---------- #2 Favorite toggle with particle burst (playground) ---------- */
/* ---------- Noah's favorites (shared, stored in the recipe data) ----------
   Unlike ♥ Favorites (per-device localStorage), Noah's favorites are saved
   on the recipe itself + meta.json via the bridge, so the whole family sees
   them. */
async function toggleNoahsFavorite(id) {
  const meta = recipeMeta(id);
  const on = !(meta && meta.noahs_favorite);
  // Full recipe JSON (recipe pages load it into byId; fetch if not cached).
  let d = byId[id];
  if (!d || typeof d !== 'object') {
    d = JSON.parse((await ghGet('data/recipes/' + id + '.json')).text);
  }
  d = { ...d, noahs_favorite: on };
  await ghPut('data/recipes/' + id + '.json', JSON.stringify(d, null, 2),
    (on ? "Mark Noah's favorite: " : "Unmark Noah's favorite: ") + (d.title || id));
  // Update meta.json so the list/filter sees the flag.
  const updateMeta = async () => {
    const m = JSON.parse((await ghGet('data/recipes/meta.json')).text);
    const mi = m.findIndex(x => x.id === id);
    if (mi >= 0) m[mi] = { ...m[mi], noahs_favorite: on };
    else m.push({ ...(meta || {}), noahs_favorite: on });
    await ghPut('data/recipes/meta.json', JSON.stringify(m),
      "Update meta: Noah's favorite " + (d.title || id));
  };
  try { await updateMeta(); }
  catch (e) {
    console.warn('meta.json update failed, retrying once...', e);
    await new Promise(r => setTimeout(r, 800));
    await updateMeta();
  }
  // Update in-memory copies.
  byId[id] = d;
  const i = recipes.findIndex(x => x.id === id);
  if (i >= 0) recipes[i] = { ...recipes[i], noahs_favorite: on };
  if (metaById[id]) metaById[id] = { ...metaById[id], noahs_favorite: on };
  return on;
}

function toggleFavorite(id, btnEl) {
  const on = setFavorite(id, !isFavorite(id));
  if (btnEl) {
    btnEl.classList.toggle('liked', on);
    if (on && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      for (let i = 0; i < 10; i++) {
        const s = document.createElement('span');
        s.className = 'particle';
        s.style.background = CONFETTI_COLORS[Math.floor(Math.random() * CONFETTI_COLORS.length)];
        btnEl.appendChild(s);
        const ang = (i / 10) * Math.PI * 2 + Math.random() * 0.5;
        const dist = 44 + Math.random() * 30;
        s.animate([
          { transform: 'translate(-50%,-50%) scale(1)', opacity: 1 },
          { transform: 'translate(' + (Math.cos(ang) * dist - 4) + 'px,' + (Math.sin(ang) * dist - 4) + 'px) scale(0)', opacity: 0 }
        ], { duration: 550 + Math.random() * 250, easing: 'cubic-bezier(.2,.8,.3,1)' });
        setTimeout(((el) => () => el.remove())(s), 850);
      }
    }
  }
  toast(on ? 'Saved to favorites ♥' : 'Removed from favorites');
  return on;
}

/* ---------- #8 / #10 Theme + dark mode (playground) ---------- */
const ACCENT_PALETTES = [
  { name: 'terracotta', label: 'Terracotta', accent: '#b4552d' },
  { name: 'teal', label: 'Teal', accent: '#0e7d6e' },
  { name: 'forest', label: 'Forest', accent: '#2e7d4f' },
  { name: 'plum', label: 'Plum', accent: '#7d4a8a' },
  { name: 'ocean', label: 'Ocean', accent: '#2f5f8f' }
];
function applyTheme(name) {
  if (!name || name === 'terracotta') document.documentElement.removeAttribute('data-accent');
  else document.documentElement.setAttribute('data-accent', name);
  try { localStorage.setItem('brandel-theme', name || 'terracotta'); } catch (e) {}
}
function isDarkMode() { return document.documentElement.getAttribute('data-theme') === 'dark'; }
function setDarkMode(on) {
  if (on) document.documentElement.setAttribute('data-theme', 'dark');
  else document.documentElement.removeAttribute('data-theme');
  try { localStorage.setItem('brandel-dark', on ? '1' : '0'); } catch (e) {}
  const sw = document.getElementById('theme-switch');
  if (sw) {
    sw.setAttribute('aria-checked', on ? 'true' : 'false');
    sw.setAttribute('aria-label', on ? 'Light mode' : 'Dark mode');
    const knob = sw.querySelector('.theme-knob');
    if (knob) knob.textContent = on ? '🌙' : '☀';
  }
}

/* ---------------- Small helpers ---------------- */
const $ = (sel, el) => (el || document).querySelector(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const totalTime = r => (Number(r.prep_minutes) || 0) + (Number(r.cook_minutes) || 0);
const fmtTime = mins => {
  mins = Number(mins) || 0;
  if (!mins) return '—';
  const h = Math.floor(mins / 60), m = mins % 60;
  return h ? h + ' hr' + (m ? ' ' + m + ' min' : '') : m + ' min';
};

/* base64 with proper unicode handling (GitHub API needs base64 content) */
const toB64 = s => btoa(unescape(encodeURIComponent(s)));
const fromB64 = b => decodeURIComponent(escape(atob(String(b).replace(/\s+/g, ''))));

/* ---------------- Toast + modal ---------------- */
let toastTimer = null;
function toast(msg) {
  document.querySelectorAll('.toast').forEach(t => t.remove());
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = msg;
  document.body.appendChild(t);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.remove(), 3600);
}
function closeModal() {
  const m = $('#modal');
  if (m) m.remove();
}

/* ---------------- Write bridge ----------------
   Reads go straight to the public repo (no auth needed).
   Every write POSTs to the private bridge, which holds the GitHub
   token securely and commits on the site's behalf. Writes also need
   the shared secret code (see below), sent as a Bearer token. */
const GH = 'https://api.github.com';

/* ---------------- Site secret code ----------------
   Same idea as the budget app: a shared code is required to save
   anything (submit, edit, meal plan, Noah's favorites). Entered once
   per device, kept in localStorage, sent on every bridge POST. Reads
   stay public. If a save gets a 401, ask for the code once and retry. */
const SITE_CODE_KEY = 'brandel-code';
function getSiteCode() {
  try { return localStorage.getItem(SITE_CODE_KEY) || ''; } catch (e) { return ''; }
}
function setSiteCode(code) {
  try {
    if (code) localStorage.setItem(SITE_CODE_KEY, code);
    else localStorage.removeItem(SITE_CODE_KEY);
  } catch (e) {}
  paintCodeBtn();
}
function paintCodeBtn() {
  const b = document.getElementById('code-btn');
  if (!b) return;
  const has = !!getSiteCode();
  b.classList.toggle('has-code', has);
  b.setAttribute('aria-label', has ? 'Secret code saved — tap to change' : 'Enter secret code');
  b.setAttribute('title', has ? 'Secret code saved — tap to change' : 'Enter secret code');
}
// Ask for the code. Cancel keeps the current one; OK with blank clears it.
function promptSiteCode() {
  const cur = getSiteCode();
  const res = window.prompt('Secret code (needed to save anything on this site):', cur);
  if (res === null) return cur;
  const code = res.trim();
  setSiteCode(code);
  return code;
}

// POST to the bridge with the saved code; on 401, ask for the code once
// and retry. Returns the fetch Response (callers check status).
async function bridgePost(endpoint, bodyObj) {
  const attempt = (code) => fetch(BRIDGE + endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(code ? { Authorization: 'Bearer ' + code } : {}),
    },
    body: JSON.stringify(bodyObj),
  });
  let res = await attempt(getSiteCode());
  if (res.status === 401) {
    const code = promptSiteCode();
    if (!code) {
      const err = new Error('A secret code is needed to save. Tap 🔑 in the header to enter it.');
      err.code = 401;
      throw err;
    }
    res = await attempt(code);
    if (res.status === 401) {
      const err = new Error('That code didn\'t work. Tap 🔑 in the header to try again.');
      err.code = 401;
      throw err;
    }
  }
  return res;
}

async function bridgeSave(path, content, message, encoding) {
  const res = await bridgePost('/save', { path, content, message, encoding: encoding || 'utf8' });
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.text()).slice(0, 160); } catch (e) {}
    throw new Error('save failed (' + res.status + ') ' + detail);
  }
  return res.json();
}

/* Save a recipe through the worker-side history endpoint.
   The worker fetches the live file, diffs, appends history, and commits.
   Throws with code 409 if base_sha doesn't match (someone else saved first). */
async function bridgeSaveRecipe(path, recipe, actor, reasoning, baseSha, action) {
  const res = await bridgePost('/save-recipe', { path, recipe, actor, reasoning, base_sha: baseSha, action });
  const data = await res.json().catch(() => ({}));
  if (res.status === 409) {
    const err = new Error(data.detail || 'Conflict');
    err.code = 409;
    throw err;
  }
  if (!res.ok || !data.ok) {
    throw new Error('save failed (' + res.status + ') ' + (data.error || ''));
  }
  return data;
}

/* One-time editor name prompt, stored per device for history attribution. */
function getEditorName() {
  let name = null;
  try { name = localStorage.getItem('editor_name'); } catch (e) {}
  // 'Anonymous' is a fallback label, never a stored identity: a saved
  // 'Anonymous' (from a dismissed prompt) counts as unset so the prompt
  // is offered again on the next save.
  if (!name || name === 'Anonymous') {
    const entered = (window.prompt('Your name (for change history):') || '').trim();
    if (entered && entered !== 'Anonymous') {
      try { localStorage.setItem('editor_name', entered); } catch (e) {}
      return entered;
    }
    return 'Anonymous';
  }
  return name;
}

async function bridgeDelete(path, message) {
  const res = await bridgePost('/delete', { path, message });
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.text()).slice(0, 160); } catch (e) {}
    throw new Error('delete failed (' + res.status + ') ' + detail);
  }
  return res.json();
}

async function ghGet(path) {
  const res = await fetch(
    GH + '/repos/' + REPO.owner + '/' + REPO.repo + '/contents/' + path +
    '?ref=' + encodeURIComponent(REPO.branch) + '&t=' + Date.now(),
    { headers: { 'Accept': 'application/vnd.github+json' }, cache: 'no-store' }
  );
  if (res.status === 404) throw new Error('missing'); // file doesn't exist yet
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const j = await res.json();
  return { sha: j.sha, text: fromB64(j.content || '') };
}

async function ghPut(path, text, message) {
  return bridgeSave(path, text, message || ('Update ' + path + ' via recipe site'));
}
async function ghPutB64(path, b64, message) {
  return bridgeSave(path, String(b64).replace(/\s+/g, ''),
    message || ('Upload ' + path + ' via recipe site'), 'base64');
}

/* ---------------- Badges + banners ---------------- */
function badgesHTML(r) {
  const k = String(r.kosher_status || '').toLowerCase();
  let h = '<span class="badge ' + esc(k) + '">' + esc(k ? k.toUpperCase() : '?') + '</span>';
  if (r.kosher_for_passover) h += ' <span class="badge kfp">KFP</span>';
  return '<span class="badges">' + h + '</span>';
}

// Elegant fallback when a recipe has no banner_image: warm gradient + title.
// No placeholder image files needed.
function bannerHTML(r) {
  if (r.banner_image) {
    return '<img src="' + esc(r.banner_image) + '" alt="' + esc(r.title) + '" loading="lazy">';
  }
  const v = [...String(r.id || r.title)].reduce((a, c) => a + c.charCodeAt(0), 0) % 4;
  return '<div class="banner-fallback gf-' + v + '" role="img" aria-label="' +
         esc(r.title) + '"><span>' + esc(r.title) + '</span></div>';
}

/* ---------------- Boot ---------------- */
function loadError() {
  $('#app').innerHTML =
    '<div class="load-error"><h2>Couldn’t load recipes</h2>' +
    '<p>Your browser blocked the site from reading its own data files. ' +
    'This happens when the site is opened straight from disk.</p>' +
    '<p>Serve it over HTTP instead — from the site folder, run:</p>' +
    '<p><code>python3 -m http.server 8000</code></p>' +
    '<p>then open <code>http://localhost:8000</code>.</p></div>';
}

async function boot() {
  // Lazy loading: fetch only metadata + meal plan upfront (2 requests).
  // Full recipe JSONs load on demand via ensureRecipe() and are cached in byId.
  try {
    const cb = '?v=' + Date.now();
    const metaRes = await fetch('data/recipes/meta.json' + cb);
    // Missing metadata (e.g. a fresh install before seeding) means an empty
    // collection, not a fatal error.
    const meta = metaRes.ok ? await metaRes.json() : [];
    metaById = {};
    recipes = [];
    (Array.isArray(meta) ? meta : []).forEach(m => {
      metaById[m.id] = m;
      recipes.push(m);  // list view works off metadata
    });
  } catch (e) { loadError(); return; }

  byId = {};  // full recipe cache, populated on demand

  try {
    const mp = await fetchLiveMealPlan();
    mealPlan = (mp && typeof mp.weeks === 'object') ? mp : { weeks: {} };
  } catch (e) { mealPlan = { weeks: {} }; }
  // Merge any local shopping-list state (offline taps) over the server copy
  loadShopLocal();

  window.addEventListener('hashchange', route);
  route();

  // Hamburger menu (mobile): show/hide the navigation.
  const navToggle = document.getElementById('nav-toggle');
  const mainNav = document.getElementById('main-nav');
  if (navToggle && mainNav) {
    navToggle.addEventListener('click', () => {
      const open = mainNav.classList.toggle('open');
      navToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    // Tapping a nav link closes the menu.
    mainNav.addEventListener('click', e => {
      if (e.target.closest('a')) {
        mainNav.classList.remove('open');
        navToggle.setAttribute('aria-expanded', 'false');
      }
    });
  }

  // Fun UI #10: dark-mode switch in the header (state applied pre-paint
  // by the inline script in index.html; here we just sync the switch).
  setDarkMode(isDarkMode());
  const themeSwitch = document.getElementById('theme-switch');
  if (themeSwitch) {
    themeSwitch.addEventListener('click', () => {
      const on = !isDarkMode();
      setDarkMode(on);
      toast(on ? 'Dark mode on 🌙' : 'Light mode on ☀');
    });
  }

  // Secret code button in the header (tap to enter or change the code).
  paintCodeBtn();
  const codeBtn = document.getElementById('code-btn');
  if (codeBtn) {
    codeBtn.addEventListener('click', () => {
      const before = getSiteCode();
      promptSiteCode();
      const after = getSiteCode();
      if (after && after !== before) toast('Secret code saved 🔑');
      else if (!after && before) toast('Secret code cleared');
    });
  }

  // Fun UI #14: build the slide-up planner sheet once (used by recipe pages).
  ensurePlanSheet();
  window.addEventListener('resize', sizeConfettiCanvas);

  // Fun UI #3: ripple on every primary button + magnetic pull on desktop.
  document.addEventListener('click', e => {
    const btn = e.target && e.target.closest ? e.target.closest('.btn') : null;
    if (btn) addRipple(btn, e);
  });
  const finePointer = window.matchMedia('(pointer: fine)').matches;
  const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (finePointer && !prefersReduced) {
    let magBtn = null;
    document.addEventListener('mousemove', e => {
      const btn = e.target && e.target.closest ? e.target.closest('.btn') : null;
      if (btn !== magBtn) {
        if (magBtn) magBtn.style.transform = '';
        magBtn = btn;
      }
      if (!magBtn) return;
      const r = magBtn.getBoundingClientRect();
      const x = e.clientX - r.left - r.width / 2;
      const y = e.clientY - r.top - r.height / 2;
      magBtn.style.transform = 'translate(' + (x * 0.18) + 'px,' + (y * 0.28) + 'px)';
    });
    document.addEventListener('mouseleave', () => {
      if (magBtn) { magBtn.style.transform = ''; magBtn = null; }
    });
  }

  // Keep the meal plan fresh when someone else (e.g. the other cook) saves:
  // re-fetch when the tab regains focus, unless mid-edit.
  const maybeRefreshPlan = async () => {
    if (editingSlot || document.hidden) return;
    const mp = await fetchLiveMealPlan();
    if (mp && typeof mp.weeks === 'object') {
      // Merge, don't overwrite: preserve local shopping state.
      Object.keys(mp.weeks).forEach(k => {
        const serverWeek = mp.weeks[k];
        const localWeek = mealPlan.weeks[k];
        if (!localWeek || !Array.isArray(localWeek.days)) {
          mealPlan.weeks[k] = serverWeek;
        } else {
          const merged = { ...serverWeek };
          mergeWeekState(merged, localWeek);
          mealPlan.weeks[k] = merged;
        }
      });
      const h = location.hash || '#/';
      if (h === '#/planner' || h === '#/' || h === '') route();
    }
  };
  document.addEventListener('visibilitychange', () => { if (!document.hidden) maybeRefreshPlan(); });
  window.addEventListener('focus', maybeRefreshPlan);
}

/* Re-fetch the meal plan (e.g. after someone else saves). Skips while editing,
   and while a save is in flight / just finished — see the race guard above. */
async function refreshMealPlan() {
  if (editingSlot) return;
  if (mealPlanSaving || Date.now() - mealPlanSavedAt < 15000) return;
  const mp = await fetchLiveMealPlan();
  if (!mp) return;
  // Merge, don't overwrite: server wins for days (planner), union for shopping state.
  Object.keys(mp.weeks).forEach(k => {
    const serverWeek = mp.weeks[k];
    const localWeek = mealPlan.weeks[k];
    if (!localWeek || !Array.isArray(localWeek.days)) {
      mealPlan.weeks[k] = serverWeek;
    } else {
      const merged = { ...serverWeek };
      mergeWeekState(merged, localWeek);
      mealPlan.weeks[k] = merged;
    }
  });
}

/* ---------------- Router ---------------- */
function route() {
  closeModal();
  editingSlot = null;
  const h = location.hash || '#/';
  const app = $('#app');
  $('#nav-recipes').classList.toggle('active', h.startsWith('#/recipes') || h.startsWith('#/recipe/'));
  $('#nav-planner').classList.toggle('active', h.startsWith('#/planner'));
  $('#nav-shopping').classList.toggle('active', h.startsWith('#/shopping'));
  $('#nav-circular').classList.toggle('active', h.startsWith('#/circular'));
  window.scrollTo(0, 0);
  document.title = 'Brandel Family Recipes';
  if (h.startsWith('#/recipe/')) return renderRecipe(app, decodeURIComponent(h.slice(9)));
  if (h.startsWith('#/edit/')) return renderEdit(app, decodeURIComponent(h.slice(7)));
  if (h.startsWith('#/delete/')) return renderDelete(app, decodeURIComponent(h.slice(9)));
  if (h === '#/add') return renderAdd(app);
  if (h === '#/submit') return renderSubmit(app);
  if (h === '#/recipes') return renderRecipes(app);
  if (h === '#/planner') {
    // Grab the latest plan in case someone else just saved.
    refreshMealPlan().then(() => { if ((location.hash || '#/') === '#/planner') renderPlanner(app); });
    return renderPlanner(app);
  }
  if (h === '#/shopping') {
    refreshMealPlan().then(() => { if ((location.hash || '#/') === '#/shopping') renderShopping(app); });
    return renderShopping(app);
  }
  if (h === '#/circular') return renderCircular(app);
  if (h === '#/menu') return renderMenu(app);
  return renderLanding(app);
}

/* ---------------- This Week at Aron's ---------------- */
/* Weekly circular picks, written by the Wednesday Aron's circular job to
   data/recipes/circular-picks.json (bridge-allowed under data/recipes/).
   The tab reads that file fresh each visit; it never edits it. */
async function renderCircular(app) {
  document.title = "This Week at Aron's — Brandel Family Recipes";
  app.innerHTML =
    '<section class="page-head"><h1>This Week at Aron\'s</h1>' +
    '<p class="muted">Loading this week\'s circular picks…</p></section>';
  let picks = null;
  try {
    const res = await fetch('data/recipes/circular-picks.json?v=' + Date.now());
    if (res.ok) picks = await res.json();
  } catch (e) { picks = null; }
  if (!picks || typeof picks !== 'object') {
    app.innerHTML =
      '<section class="page-head"><h1>This Week at Aron\'s</h1>' +
      '<p class="muted">No circular picks yet.</p></section>' +
      '<p class="empty-state">Picks appear here each Wednesday, once Aron\'s posts its new circular.</p>';
    return;
  }
  const fromRecipes = Array.isArray(picks.from_recipes) ? picks.from_recipes : [];
  const newIdeas = Array.isArray(picks.new_ideas) ? picks.new_ideas : [];
  const fromHTML = fromRecipes.map(p => {
    const title = esc(p.title || '');
    const sale = esc(p.sale || '');
    const link = p.recipe_id
      ? '<a href="#/recipe/' + encodeURIComponent(p.recipe_id) + '">' + title + '</a>'
      : title;
    const addBtn = p.recipe_id
      ? ' <button class="link-btn" data-planadd="' + esc(p.recipe_id) + '" type="button">+ Add to planner</button>'
      : '';
    return '<li>' + link + (sale ? ' — ' + sale : '') + addBtn + '</li>';
  }).join('');
  const ideasHTML = newIdeas.map(p =>
    '<li><strong>' + esc(p.title || '') + '</strong>' + (p.sale ? ' — ' + esc(p.sale) : '') +
    ' <button class="link-btn" data-planadd-custom="' + esc(p.title || '') + '" type="button">+ Add to planner</button></li>'
  ).join('');
  app.innerHTML =
    '<section class="page-head"><h1>This Week at Aron\'s</h1>' +
    '<p class="muted">' + (picks.effective ? 'Aron\'s circular, effective ' + esc(picks.effective) : 'Aron\'s circular picks') + '</p></section>' +
    (picks.status === 'not_posted'
      ? '<p class="planner-locked">Aron\'s hasn\'t posted a new circular yet — these are last week\'s picks.</p>'
      : '') +
    (fromHTML
      ? '<section class="recipe-section"><h2>From your recipes</h2><ul class="ing-list">' + fromHTML + '</ul></section>'
      : '') +
    (ideasHTML
      ? '<section class="recipe-section"><h2>New ideas</h2><ul class="ing-list">' + ideasHTML + '</ul></section>'
      : '') +
    (picks.stock_up
      ? '<section class="recipe-section"><h2>Worth stocking up</h2><p>' + esc(picks.stock_up) + '</p></section>'
      : '') +
    (picks.deli_note
      ? '<section class="recipe-section"><h2>Easy night from the deli</h2><p>' + esc(picks.deli_note) + '</p></section>'
      : '') +
    '<p class="muted">Picks refresh each Wednesday from the newest Aron\'s circular.</p>';

  // "Add to planner" buttons: pick a day + meal, save straight to this week's plan.
  app.querySelectorAll('[data-planadd]').forEach(btn => {
    btn.addEventListener('click', () => showPlanPicker(btn, btn.dataset.planadd, null));
  });
  app.querySelectorAll('[data-planadd-custom]').forEach(btn => {
    btn.addEventListener('click', () => showPlanPicker(btn, null, btn.dataset.planaddCustom));
  });
}

/* Inline day/meal picker used by "Add to planner" buttons on the circular tab.
   rid = recipe id for collection dishes; title = dish name for custom (new-idea) dishes. */
function showPlanPicker(anchor, rid, title) {
  const old = document.getElementById('plan-picker');
  if (old) old.remove();
  const mon = sundayOf(0);
  let days = '';
  for (let i = 0; i < 7; i++) {
    const d = new Date(mon);
    d.setDate(d.getDate() + i);
    days += '<option value="' + i + '"' + (i === 5 ? ' selected' : '') + '>' +
      esc(dayName(d) + ' ' + prettyDate(d)) + '</option>';
  }
  const box = document.createElement('div');
  box.id = 'plan-picker';
  box.className = 'slot-editor';
  box.style.marginTop = '0.4rem';
  box.innerHTML =
    '<select id="pp-day" aria-label="Day">' + days + '</select> ' +
    '<select id="pp-meal" aria-label="Meal"><option value="dinner" selected>Dinner</option>' +
    '<option value="lunch">Lunch</option></select> ' +
    '<button class="btn" id="pp-save" type="button">Save</button> ' +
    '<button class="btn secondary" id="pp-cancel" type="button">Cancel</button>' +
    '<div class="form-status" id="pp-status"></div>';
  anchor.parentNode.insertBefore(box, anchor.nextSibling);
  box.querySelector('#pp-cancel').onclick = () => box.remove();
  box.querySelector('#pp-save').onclick = e => {
    const saveBtn = box.querySelector('#pp-save');
    const r = saveBtn.getBoundingClientRect(); // capture before anything moves
    const di = +box.querySelector('#pp-day').value;
    const meal = box.querySelector('#pp-meal').value;
    const st = box.querySelector('#pp-status');
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving…';
    saveDishToPlanner(rid, title, di, meal, st, () => {
      toast('Added to the planner — the shopping list picks it up too.');
      burstConfetti(r.left + r.width / 2, r.top, 45); // fun UI #1
      renderCircular(document.getElementById('app'));
    }).then(() => { saveBtn.disabled = false; saveBtn.textContent = 'Save'; });
  };
}

/* Shared planner save used by the inline picker and the bottom sheet.
   Adds one dish (recipe id, or a custom title) to this week's plan.
   Returns a promise that settles when the save finishes (success or fail),
   so callers can restore their buttons. */
function saveDishToPlanner(rid, title, di, meal, statusEl, done) {
  try {
    const key = thisWeekKey();
    const week = getWeek(key);
    const slot = normalizeSlot(week.days[di][meal]);
    if (rid && recipeMeta(rid)) slot.dishes.push({ recipe: rid });
    else if (title) slot.dishes.push({ custom: title });
    else { if (statusEl) statusEl.textContent = 'Nothing to add.'; return Promise.resolve(false); }
    week.days[di][meal] = slot;
    return persistWeek(key, statusEl, done);
  } catch (e) {
    if (statusEl) {
      statusEl.className = 'form-status error';
      statusEl.textContent = 'Save failed: ' + e.message;
    }
    return Promise.resolve(false);
  }
}

/* ---------------- Fun UI #14: slide-up "Add to planner" sheet ----------------
   Same day/meal picker as showPlanPicker, presented as a bottom sheet
   (thumb-friendly on mobile). Built once in boot(); opened from recipe pages. */
let planSheetCtx = null; // {rid, title} while the sheet is open
function ensurePlanSheet() {
  if (document.getElementById('plan-sheet')) return;
  const veil = document.createElement('div');
  veil.className = 'sheet-veil';
  veil.id = 'plan-sheet-veil';
  const sheet = document.createElement('div');
  sheet.className = 'sheet';
  sheet.id = 'plan-sheet';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  sheet.innerHTML =
    '<div class="grab"></div>' +
    '<h3>Add to planner</h3>' +
    '<p class="muted" id="plan-sheet-dish"></p>' +
    '<label class="sheet-label">Day<select id="ps-day" aria-label="Day"></select></label>' +
    '<label class="sheet-label">Meal<select id="ps-meal" aria-label="Meal">' +
      '<option value="dinner" selected>Dinner</option>' +
      '<option value="lunch">Lunch</option></select></label>' +
    '<div class="sheet-row">' +
      '<button class="btn secondary" id="ps-cancel" type="button">Cancel</button>' +
      '<button class="btn" id="ps-save" type="button">Add it</button>' +
    '</div>' +
    '<div class="form-status" id="ps-status"></div>';
  document.body.appendChild(veil);
  document.body.appendChild(sheet);
  veil.addEventListener('click', closePlanSheet);
  sheet.querySelector('#ps-cancel').addEventListener('click', closePlanSheet);
  sheet.querySelector('#ps-save').addEventListener('click', () => {
    if (!planSheetCtx) return;
    const saveBtn = sheet.querySelector('#ps-save');
    // Capture the button's position BEFORE the sheet starts closing —
    // reading it after closePlanSheet() puts the confetti off-screen.
    const r = saveBtn.getBoundingClientRect();
    const di = +sheet.querySelector('#ps-day').value;
    const meal = sheet.querySelector('#ps-meal').value;
    const st = sheet.querySelector('#ps-status');
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving…';
    saveDishToPlanner(planSheetCtx.rid, planSheetCtx.title, di, meal, st, () => {
      closePlanSheet();
      toast('Added to the planner — the shopping list picks it up too.');
      burstConfetti(r.left + r.width / 2, r.top, 45);
    }).then(() => { saveBtn.disabled = false; saveBtn.textContent = 'Add it'; });
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && planSheetCtx) closePlanSheet();
  });
}
function openPlanSheet(rid, title) {
  ensurePlanSheet();
  planSheetCtx = { rid, title };
  const mon = sundayOf(0);
  const daySel = document.getElementById('ps-day');
  daySel.innerHTML = '';
  for (let i = 0; i < 7; i++) {
    const d = new Date(mon);
    d.setDate(d.getDate() + i);
    const o = document.createElement('option');
    o.value = i;
    o.textContent = dayName(d) + ' ' + prettyDate(d);
    if (i === 5) o.selected = true; // Friday dinner (Shabbat) by default
    daySel.appendChild(o);
  }
  document.getElementById('plan-sheet-dish').textContent = title || '';
  document.getElementById('ps-status').textContent = '';
  document.getElementById('plan-sheet').classList.add('open');
  document.getElementById('plan-sheet-veil').classList.add('open');
}
function closePlanSheet() {
  planSheetCtx = null;
  const s = document.getElementById('plan-sheet');
  const v = document.getElementById('plan-sheet-veil');
  if (s) s.classList.remove('open');
  if (v) v.classList.remove('open');
}

/* ---------------- Printable weekly menu ---------------- */
function renderMenu(app) {
  document.title = "This Week's Menu — Brandel Family Recipes";
  const mon = sundayOf(0);
  const key = thisWeekKey();
  const week = getWeek(key);
  let rows = '';
  for (let i = 0; i < 7; i++) {
    const d = new Date(mon);
    d.setDate(d.getDate() + i);
    const cell = m => {
      const s = normalizeSlot(week.days[i][m]);
      if (s.skipped || !s.dishes.length) return '<span class="slot-skipped">—</span>';
      return s.dishes.map(dish => {
        let t = '—';
        if (dish.recipe && recipeMeta(dish.recipe)) t = esc(recipeMeta(dish.recipe).title);
        else if (dish.custom) t = esc(dish.custom);
        if (dish.leftovers) t += ' <span class="badge leftovers">Leftovers</span>';
        return '<div class="dish-row">' + t + '</div>';
      }).join('') + (s.note ? '<div class="slot-note">' + esc(s.note) + '</div>' : '');
    };
    rows += '<tr><td><strong>' + esc(dayName(d)) + '</strong><br>' +
      '<span class="muted">' + esc(prettyDate(d)) + '</span></td>' +
      '<td>' + cell('lunch') + '</td><td>' + cell('dinner') + '</td></tr>';
  }
  app.innerHTML =
    '<section class="page-head"><h1>This Week\'s Menu</h1>' +
    '<p class="muted">Week of ' + esc(prettyDate(mon)) + '</p></section>' +
    '<div class="no-print" style="margin-bottom:1rem"><button class="btn" id="menu-print" type="button">🖨 Print</button> ' +
    '<a class="btn secondary" href="#/planner">Edit in planner</a></div>' +
    '<table class="menu-table"><thead><tr><th>Day</th><th>Lunch</th><th>Dinner</th></tr></thead>' +
    '<tbody>' + rows + '</tbody></table>';
  const p = document.getElementById('menu-print');
  if (p) p.onclick = () => window.print();
}

/* ---------------- Home ---------------- */

/* Aggregate this week's planned recipes into a shopping list. */
const UNICODE_FRACS = { '½': 1/2, '⅓': 1/3, '⅔': 2/3, '¼': 1/4, '¾': 3/4, '⅕': 1/5, '⅖': 2/5, '⅗': 3/5, '⅘': 4/5, '⅙': 1/6, '⅚': 5/6, '⅛': 1/8, '⅜': 3/8, '⅝': 5/8, '⅞': 7/8 };
function parseQty(q) {
  if (q == null) return null;
  let s = String(q).trim();
  if (!s) return null;
  // unicode fractions -> ascii ("1½" -> "1 1/2", "¾" -> "3/4")
  s = s.replace(/[½⅓⅔¼¾⅕⅖⅗⅘⅙⅚⅛⅜⅝⅞]/g, m => {
    const v = UNICODE_FRACS[m];
    const num = Math.round(v * 8), den = 8; // normalize to eighths then reduce below
    return ' ' + num + '/' + den;
  }).trim().replace(/\s+/g, ' ');
  // mixed number "1 3/4", fraction "3/4", decimal "1.5", integer "2"
  let total = 0, found = false;
  const mixed = s.match(/^(-?\d+)\s+(\d+)\s*\/\s*(\d+)$/);
  if (mixed && +mixed[3]) return (+mixed[1]) + (+mixed[2]) / (+mixed[3]);
  const frac = s.match(/^(-?\d+)\s*\/\s*(\d+)$/);
  if (frac && +frac[2]) return (+frac[1]) / (+frac[2]);
  if (/^-?\d+(\.\d+)?$/.test(s)) return parseFloat(s);
  return null;
}
function fmtQty(n) {
  // 1.5 -> "1½", 0.75 -> "¾", 2 -> "2". Reduces to eighths.
  if (n == null) return '';
  const rounded = Math.round(n * 8) / 8;
  const whole = Math.floor(rounded);
  const frac = rounded - whole;
  const FRAC_STR = { 0.125: '⅛', 0.25: '¼', 0.375: '⅜', 0.5: '½', 0.625: '⅝', 0.75: '¾', 0.875: '⅞' };
  const fs = FRAC_STR[Math.round(frac * 1000) / 1000] || '';
  if (!whole && !fs) return '0';
  return (whole ? String(whole) : '') + fs;
}
/* Words that never take an "s" in a shopping list. */
const UNCOUNTABLES = new Set(['water', 'salt', 'pepper', 'garlic', 'mayonnaise', 'flour', 'sugar', 'oil', 'milk',
  'butter', 'cheese', 'rice', 'pasta', 'bread', 'honey', 'vinegar', 'sauce', 'ketchup', 'mustard',
  'coca-cola', 'coke', 'coffee', 'tea', 'juice', 'broth', 'stock', 'cream', 'yogurt', 'beef', 'chicken',
  'pork', 'fish', 'salmon', 'tuna', 'turkey', 'lamb', 'bacon', 'sausage', 'tofu', 'cornstarch']);
const IRREGULAR_PLURALS = {
  tomato: 'tomatoes', potato: 'potatoes', hero: 'heroes',
  half: 'halves', loaf: 'loaves', leaf: 'leaves', knife: 'knives',
  clove: 'cloves', slice: 'slices', chili: 'chilies',
  person: 'people', child: 'children', foot: 'feet', tooth: 'teeth'
};
const IRREGULAR_SINGULARS = Object.fromEntries(
  Object.entries(IRREGULAR_PLURALS).map(([sing, plur]) => [plur, sing])
);

function pluralize(word, qty) {
  if (!word) return '';
  // Split head noun phrase from any trailing parenthetical or comma prep note:
  // e.g. "beefsteak tomatoes (8 oz each)" -> head: "beefsteak tomatoes", tail: " (8 oz each)"
  // e.g. "red onion, finely chopped"      -> head: "red onion",          tail: ", finely chopped"
  const m = word.match(/^([^,(]+?)(\s*(?:,.*|\(.*))?$/);
  const head = (m && m[1] ? m[1] : word).trim();
  const tail = (m && m[2]) || '';
  if (!head) return word;

  const low = head.toLowerCase();
  if (UNCOUNTABLES.has(low)) return word;
  const words = head.split(/\s+/);
  const lastWord = words[words.length - 1];
  const lastLow = lastWord.toLowerCase();

  // Mass nouns stay invariant even with modifiers ("fresh garlic", "black pepper"),
  // except "bell pepper" which is countable.
  const isBellPepper = low === 'bell pepper' || low.endsWith(' bell pepper') ||
                       low === 'bell peppers' || low.endsWith(' bell peppers');
  if (!isBellPepper && UNCOUNTABLES.has(lastLow)) return word;

  // Singularize when 0 < qty <= 1 (e.g. "2 eggs" at 0.5x -> "1 egg", "2 beefsteak tomatoes (8 oz each)" -> "1 beefsteak tomato (8 oz each)")
  if (qty > 0 && qty <= 1) {
    let singLast = lastWord;
    if (IRREGULAR_SINGULARS[lastLow]) {
      singLast = IRREGULAR_SINGULARS[lastLow];
    } else if (/ies$/i.test(lastLow) && lastLow.length > 3) {
      singLast = lastWord.slice(0, -3) + 'y';
    } else if (/(?:ses|xes|zes|ches|shes)$/i.test(lastLow)) {
      singLast = lastWord.slice(0, -2);
    } else if (/s$/i.test(lastLow) && !/(?:ss|us|is)$/i.test(lastLow) && lastLow.length > 1) {
      singLast = lastWord.slice(0, -1);
    }
    words[words.length - 1] = singLast;
    return words.join(' ') + tail;
  }

  if (!(qty > 1)) return word;

  // Pluralize when qty > 1
  if (IRREGULAR_SINGULARS[lastLow]) return word; // already an irregular plural
  if (/s$/i.test(lastLow) && !/(?:ss|us|is)$/i.test(lastLow)) return word; // already plural

  let plurLast = lastWord;
  if (IRREGULAR_PLURALS[lastLow]) {
    plurLast = IRREGULAR_PLURALS[lastLow];
  } else if (/[^aeiou]y$/i.test(lastLow)) {
    plurLast = lastWord.slice(0, -1) + 'ies';
  } else if (/(?:s|x|z|ch|sh)$/i.test(lastLow)) {
    plurLast = lastWord + 'es';
  } else {
    plurLast = lastWord + 's';
  }
  words[words.length - 1] = plurLast;
  return words.join(' ') + tail;
}
function thisWeekKey() { return ymd(sundayOf(0)); }
/* Day-date (yyyy-mm-dd) of each slot index for a week starting at `mon`. */
function weekDayYmd(mon, i) {
  const d = new Date(mon);
  d.setDate(d.getDate() + i);
  return ymd(d);
}
function shoppingFromYmd() {
  const week = getWeek(thisWeekKey());
  return week.shoppingDay || null;
}
/* Size descriptors that don't change what you buy ("large egg" = "egg"). Stripped
   for grouping so "1 egg" + "1 large egg" merge. Never applied to display alone. */
const SIZE_WORDS = ['extra-large', 'extra large', 'jumbo', 'large', 'medium', 'small'];
function stripSize(item) {
  let s = ' ' + String(item || '').toLowerCase() + ' ';
  SIZE_WORDS.forEach(w => {
    s = s.replace(new RegExp(' ' + w.replace(/-/g, '[- ]').replace(/ /g, '\\s+') + ' ', 'g'), ' ');
  });
  return s.trim().replace(/\s+/g, ' ');
}
/* Convert tsp/tbsp/cup to a common base so "½ cup + 3 tbsp" merges to one line. */
const TSP_PER = { tsp: 1, tbsp: 3, cup: 48 };
function fromTsp(total) {
  // Prefer cups for anything >= ¼ cup (12 tsp) — "11 tbsp" becomes "¾ cup".
  if (total >= 12) return { qty: total / 48, unit: 'cup' };
  if (total >= 3) return { qty: total / 3, unit: 'tbsp' };
  return { qty: total, unit: 'tsp' };
}
/* Count-to-volume for common produce, so "1 onion" + "½ cup chopped onion"
   merge. Conservative: only these three, widely-agreed conversions. */
const COUNT_TO_TSP = {
  'onion': 24,   // 1 medium onion ≈ ½ cup chopped
  'garlic': 1,   // 1 clove ≈ 1 tsp minced
  'lemon': 9,    // 1 lemon ≈ 3 tbsp juice
};
/* Canonical grouping key: lowercase, no size words, singular-ish. */
function groupKey(item) {
  let s = stripSize(item);
  // singularize last word for grouping ("eggs"->"egg") so plurals merge
  s = s.replace(/\b(\w+)s$/, (m, w) => {
    if (w.length <= 2 || /ss$/.test(w)) return m;
    return w;
  });
  return s;
}
/* Pluralize units for display: "2 cups", but "2 tbsp" stays. */
function pluralizeUnit(unit, qty) {
  if (!(qty > 1)) return unit;
  const u = (unit || '').toLowerCase();
  if (u === 'cup') return 'cups';
  if (u === 'can') return 'cans';
  if (u === 'package') return 'packages';
  if (u === 'clove') return 'cloves';
  return unit;
}
/* Spice / dried-seasoning names recognized by the Shopping List's
   "Skip pantry essentials" toggle. The same toggle also skips the basic staples
   sugar, flour, oil, and plain water. Matching is deliberately
   phrase-based: garlic is not garlic powder, ginger is not ground
   ginger, and bell peppers are vegetables, not spices. Fresh herbs are
   also left alone. */
const SPICE_NAMES = new Set([
  'allspice', 'anise', 'anise seed', 'annatto', 'asafoetida', 'basil',
  'bay leaf', 'black pepper', 'caraway', 'caraway seed', 'cardamom',
  'cayenne', 'cayenne pepper', 'celery salt', 'celery seed', 'chile powder',
  'chili powder', 'cinnamon', 'clove', 'coriander', 'coriander seed',
  'cumin', 'cumin seed', 'curry powder', 'dill weed', 'fennel seed',
  'fenugreek', 'garam masala', 'garlic powder', 'garlic salt',
  'ginger powder', 'herbes de provence', 'italian seasoning', 'kosher salt',
  'mace', 'marjoram', 'mustard powder', 'mustard seed', 'nutmeg', 'old bay',
  'onion powder', 'onion salt', 'oregano', 'paprika', 'pepper',
  'peppercorn', 'poppy seed', 'poultry seasoning', 'red pepper flake',
  'rosemary', 'saffron', 'sage', 'salt', 'sea salt', 'seasoned salt',
  'sesame seed', 'star anise', 'sumac', 'table salt', 'taco seasoning',
  'tarragon', 'thyme', 'turmeric', 'white pepper', "za'atar", 'zaatar'
]);
function isBasicPantryStaple(s) {
  // Any "... sugar" or "... flour" or "... oil" ingredient is the staple
  // itself (brown sugar, all-purpose flour, olive oil). Plain water only:
  // coconut water, rose water, and sparkling water are bought ingredients.
  if (/(^| )(sugar|flour|oil)$/.test(s)) return true;
  if (/^(cold |warm |hot |ice |lukewarm |room temperature )?water$/.test(s)) return true;
  return false;
}
function isSpiceIngredient(item) {
  let s = String(item || '').toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .split(',')[0]
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9' -]/g, ' ')
    .replace(/\bleaves\b/g, 'leaf')
    .replace(/\bseeds\b/g, 'seed')
    .replace(/\bflakes\b/g, 'flake')
    .replace(/\bcloves\b/g, 'clove')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return false;
  if (isBasicPantryStaple(s)) return true;
  // Fresh peppers are produce, even though dried pepper seasonings are not.
  if (/\b(bell|jalapeno|poblano|serrano|anaheim|habanero) pepper\b/.test(s)) return false;
  if (s === 'salt and pepper' || s === 'pepper and salt') return true;
  if (/\b(seasoning|spice blend|five spice|pumpkin pie spice|apple pie spice)\b/.test(s)) return true;

  const had = word => new RegExp('\\b' + word + '\\b').test(s);
  let core = s
    .replace(/\b(freshly|finely|freeze-dried|powdered|ground|smoked|dried|dry|sweet|hot|whole|crushed)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  core = core.replace(/ (stick|sticks)$/, '');
  if (SPICE_NAMES.has(core)) return true;
  if (core.endsWith(' chili powder') || core.endsWith(' chile powder')) return true;
  if (core === 'ginger' && (had('ground') || had('dried') || had('powder') || had('powdered'))) return true;
  if (core === 'mustard' && (had('ground') || had('dry') || had('powder') || had('powdered') || had('seed'))) return true;
  if ((core === 'chili' || core === 'chile') && (had('dried') || had('flake'))) return true;
  // Anything explicitly fresh and not already matched above is produce/herb,
  // not a pantry spice (fresh basil, fresh thyme, fresh ginger, etc.).
  if (had('fresh')) return false;
  return false;
}
/* Normalize a meal slot to the dishes array format.
   Old: { recipe: 'id', custom: 'text', skipped: bool, note: '' }
   New: { dishes: [{ recipe, custom, leftovers, cookDate }], skipped, note } */
function normalizeSlot(slot) {
  if (!slot) return { dishes: [], skipped: false, note: '' };
  if (Array.isArray(slot.dishes)) return slot;
  const dishes = [];
  if (slot.recipe) dishes.push({ recipe: slot.recipe, leftovers: false, cookDate: null });
  else if (slot.custom) dishes.push({ custom: slot.custom, leftovers: false, cookDate: null });
  return { dishes, skipped: !!slot.skipped, note: slot.note || '' };
}
function buildShoppingList() {
  const mon = sundayOf(0);
  const week = getWeek(thisWeekKey());
  const from = shoppingFromYmd();
  const ids = [];
  week.days.forEach((d, i) => {
    ['lunch', 'dinner'].forEach(m => {
      const s = normalizeSlot(d[m]);
      if (!s || s.skipped) return;
      s.dishes.forEach(dish => {
        if (dish.leftovers) return; // already made — don't buy ingredients
        const rid = dish.recipe;
        if (!rid || !byId[rid]) return;
        // Use cook date if set (prepare in advance), else meal date
        const effectiveDate = dish.cookDate || weekDayYmd(mon, i);
        if (from && effectiveDate < from) return; // already cooked
        ids.push(rid);
      });
    });
  });
  // Group on the clean item name (intake already split item/prep), with size
  // words stripped so "1 egg" + "1 large egg" merge. Shopping list shows
  // what to BUY only — prep notes are cooking instructions, not shopping info.
  // tsp/tbsp/cup convert to a common base so "½ cup + 3 tbsp" becomes one line.
  // Optional: an item is optional only if ALL occurrences are optional.
  // If any recipe requires it, the aggregated line is required.
  const map = new Map();
  ids.forEach(id => {
    const r = byId[id];
    if (!r) return;  // not loaded yet (ensurePlannedRecipes fetches before shopping renders)
    (r.ingredients || []).forEach(sec => {
      (sec.items || []).forEach(it => {
        const raw = (it.item || '').trim();
        if (!raw) return;
        if (week.skipSpices && isSpiceIngredient(raw)) return;
        const gkey = groupKey(raw);
        if (!gkey) return;
        let unitRaw = (it.unit || '').trim();
        let qtyVal = qtyToNum(parseQty(it.qty));
        // normalize convertible units to tsp-base for grouping
        const ul = unitRaw.toLowerCase();
        let convBase = null;
        if (qtyVal !== null && TSP_PER[ul]) {
          convBase = qtyVal * TSP_PER[ul];
          unitRaw = '__tspbase__';
        } else if (qtyVal !== null && COUNT_TO_TSP[gkey] && (ul === '' || ul === 'clove' || ul === 'cloves')) {
          // count-to-volume: "1 onion" -> 24 tsp so it merges with "½ cup chopped onion"
          convBase = qtyVal * COUNT_TO_TSP[gkey];
          unitRaw = '__tspbase__';
        }
        const nkey = gkey + '|' + unitRaw.toLowerCase();
        let e = map.get(nkey);
        if (!e) {
          e = { base: gkey, unit: unitRaw, qty: 0, hasNum: false, texts: [], isConv: !!convBase, optional: !!it.optional };
          map.set(nkey, e);
        }
        // If any occurrence is required, the whole line is required.
        if (!it.optional) e.optional = false;
        if (convBase !== null) { e.qty += convBase; e.hasNum = true; }
        else {
          const n = qtyToNum(parseQty(it.qty));
          if (n !== null) { e.qty += n; e.hasNum = true; }
          else if (it.qty && String(it.qty).trim()) e.texts.push(String(it.qty).trim());
        }
      });
    });
  });
  return [...map.values()].map(e => {
    let q = '', qnum = 0, dispUnit = e.unit;
    if (e.hasNum) {
      if (e.isConv) {
        const c = fromTsp(Math.round(e.qty * 100) / 100);
        qnum = Math.round(c.qty * 100) / 100;
        q = fmtQty(qnum);
        dispUnit = c.unit;
      } else {
        qnum = Math.round(e.qty * 100) / 100;
        q = fmtQty(qnum);
      }
    }
    if (e.texts.length) q = (q ? q + ' + ' : '') + e.texts.join(' + ');
    const name = pluralize(e.base, e.hasNum ? qnum : 0);
    const du = dispUnit === '__tspbase__' ? '' : pluralizeUnit(dispUnit, e.hasNum ? qnum : 0);
    // Stable key: raw (non-pluralized) unit so the key never changes with quantity.
    const rawDu = dispUnit === '__tspbase__' ? '' : dispUnit;
    return {
      key: e.base.toLowerCase() + '|' + rawDu.toLowerCase(),
      label: [q, du, name].filter(Boolean).join(' ').trim(),
      qty: e.hasNum ? qnum : null,
      unit: du,
      optional: !!e.optional
    };
  }).sort((a, b) => a.label.localeCompare(b.label));
}
/* Manual (synced) shopping-list items live on the week object. */
function manualItems() {
  const week = getWeek(thisWeekKey());
  if (!Array.isArray(week.manualItems)) week.manualItems = [];
  return week.manualItems;
}
function saveManualItems(done) {
  persistWeek(thisWeekKey(), null, done || null, true);
}

function weekStripHTML() {
  const mon = sundayOf(0);
  const week = getWeek(thisWeekKey());
  const shopDay = week.shoppingDay || null;
  const out = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(mon);
    d.setDate(d.getDate() + i);
    const ds = week.days[i];
    const isShop = shopDay && weekDayYmd(mon, i) === shopDay;
    const parts = [];
    ['lunch', 'dinner'].forEach(m => {
      const s = ds[m];
      if (!s || s.skipped) return;
      if (s.recipe && recipeMeta(s.recipe)) parts.push(recipeMeta(s.recipe).title);
      else if (s.custom) parts.push(s.custom);
    });
    out.push(
      '<a class="week-day' + (isShop ? ' is-shop' : '') + '" href="#/planner">' +
        '<span class="wd-name">' + d.toLocaleDateString('en-US', { weekday: 'short' }) +
        (isShop ? ' 🛒' : '') + '</span>' +
        '<span class="wd-meals">' + (parts.length ? esc(parts.join(' · ')) : '<em>—</em>') + '</span>' +
      '</a>'
    );
  }
  return out.join('');
}

function tilesHTML() {
  const tile = (label, count, img, act) =>
    '<button type="button" class="cat-tile" data-tile="' + esc(act) + '">' +
      (img ? '<img src="' + esc(img) + '" alt="" loading="lazy">' : '<span class="tile-ph"></span>') +
      '<span class="tile-label">' + esc(label) + ' <em>' + count + '</em></span></button>';
  const out = [];
  // "All" tile first — clears the kosher/category filters.
  const allImg = (recipes.find(r => r.banner_image) || {}).banner_image || '';
  out.push(tile('All', recipes.length, allImg, 'all'));
  // "Noah's Favorites" tab — recipes flagged as Noah's favorite (shared, saved on the recipe).
  const noahRs = recipes.filter(r => r.noahs_favorite);
  const noahImg = (noahRs.find(r => r.banner_image) || {}).banner_image || '';
  out.push(tile("Noah's Favorites", noahRs.length, noahImg, 'noah'));
  ['meat', 'dairy', 'pareve'].forEach(k => {
    const rs = recipes.filter(r => r.kosher_status === k);
    if (!rs.length) return;
    const img = (rs.find(r => r.banner_image) || {}).banner_image || '';
    out.push(tile(k[0].toUpperCase() + k.slice(1), rs.length, img, 'kosher:' + k));
  });
  TILE_CATS.forEach(c => {
    const rs = recipes.filter(r => (r.categories || []).map(canonCat).includes(c));
    if (!rs.length) return;
    const img = (rs.find(r => r.banner_image) || {}).banner_image || '';
    out.push(tile(c, rs.length, img, 'cat:' + c));
  });
  return out.join('');
}

function shoppingFromLabel() {
  const from = shoppingFromYmd();
  if (!from) return '';
  return ' <span class="muted" style="font-weight:400;font-size:.85rem">— from ' +
    esc(new Date(from + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })) +
    ' onward</span>';
}
function shoppingListHTML() {
  const week = getWeek(thisWeekKey());
  if (!Array.isArray(week.manualItems)) week.manualItems = [];
  // Migrate old checkbox state to the new Have model (one-time)
  if (!Array.isArray(week.haveGenerated)) {
    week.haveGenerated = Array.isArray(week.checkedGenerated) ? [...week.checkedGenerated] : [];
    delete week.checkedGenerated;
  }
  week.manualItems.forEach(m => {
    if (m.checked !== undefined && m.have === undefined) { m.have = !!m.checked; delete m.checked; }
  });
  const items = buildShoppingList();
  const from = shoppingFromYmd();
  const marks = activeHaveMarks(week.haveGenerated);
  // Conflict: item marked have by 2+ distinct sessions and not acknowledged
  const conflictKeys = new Set();
  const byKey = {};
  marks.forEach(m => { (byKey[m.key] = byKey[m.key] || new Set()).add(m.session); });
  Object.keys(byKey).forEach(k => {
    if (byKey[k].size > 1 && !(week.conflictAcked && week.conflictAcked[k])) conflictKeys.add(k);
  });
  // Manual items: conflict if haveSession differs from another mark (track via haveSessions array)
  week.manualItems.forEach(m => {
    if (m.have && Array.isArray(m.haveSessions) && new Set(m.haveSessions).size > 1 &&
        !(week.conflictAcked && week.conflictAcked['m:' + m.id])) conflictKeys.add('m:' + m.id);
  });

  // Split into To Buy vs Already Have vs Optional, with quantity-aware splitting:
  // if you checked "1 cup honey" and later need 3 cups total, show
  // "1 cup honey" checked + "2 cups honey" unchecked as separate lines.
  // Optional items: undecided → Optional section; promoted → To Buy; marked → Already Have.
  const toBuy = [];
  const haveIts = [];
  const optionalIts = [];
  const promoted = promotedKeySet(week);
  items.forEach(it => {
    const mark = marks.find(m => m.key === it.key);
    if (it.optional && !mark && !promoted.has(it.key)) { optionalIts.push(it); return; }
    if (!mark) { toBuy.push(it); return; }
    const markedQty = (mark.qty !== null && mark.qty !== undefined) ? mark.qty : null;
    const curQty = (it.qty !== null && it.qty !== undefined) ? it.qty : null;
    if (markedQty !== null && curQty !== null && curQty > markedQty + 1e-9) {
      const base = it.key.split('|')[0];
      const remainder = Math.round((curQty - markedQty) * 100) / 100;
      haveIts.push({
        key: it.key, split: 'have',
        label: [fmtQty(markedQty), mark.unit || it.unit, pluralize(base, markedQty)].filter(Boolean).join(' ').trim()
      });
      toBuy.push({
        key: it.key, split: 'need',
        label: [fmtQty(remainder), it.unit, pluralize(base, remainder)].filter(Boolean).join(' ').trim()
      });
    } else {
      haveIts.push(it);
    }
  });
  const manToBuy = week.manualItems.filter(m => !m.deleted && !m.have);
  const manHave = week.manualItems.filter(m => !m.deleted && m.have);

  const conflictBadge = k =>
    conflictKeys.has(k)
      ? '<span class="shop-conflict">⚠️ Both grabbed this — check for duplicates ' +
        '<button class="link-btn" data-confack="' + esc(k) + '" type="button">dismiss</button></span>'
      : '';
  const genToBuyLis = toBuy.map(it =>
    '<div class="shop-item" data-shop="' + esc(it.key) + '"' + (it.split ? ' data-shop-split="' + it.split + '"' : '') + '>' +
      '<button class="shop-have-btn" type="button" aria-label="Mark as have">○</button>' +
      '<span>' + esc(it.label) + '</span></div>'
  ).join('');
  const genHaveLis = haveIts.map(it =>
    '<div class="shop-item have' + (conflictKeys.has(it.key) ? ' conflict' : '') + '" data-shop="' + esc(it.key) + '"' + (it.split ? ' data-shop-split="' + it.split + '"' : '') + '>' +
      '<button class="shop-have-btn" type="button" aria-label="Move back to buy">●</button>' +
      '<span>' + esc(it.label) + '</span>' + conflictBadge(it.key) + '</div>'
  ).join('');
  const manToBuyLis = manToBuy.map(m =>
    '<div class="shop-item manual" data-manual="' + esc(m.id) + '">' +
      '<button class="shop-have-btn" type="button" aria-label="Mark as have">○</button>' +
      '<span>' + esc(m.text) + '</span>' +
      '<button class="shop-del" data-mandel="' + esc(m.id) + '" type="button" aria-label="Remove">×</button></div>'
  ).join('');
  const manHaveLis = manHave.map(m =>
    '<div class="shop-item manual have' + (conflictKeys.has('m:' + m.id) ? ' conflict' : '') + '" data-manual="' + esc(m.id) + '">' +
      '<button class="shop-have-btn" type="button" aria-label="Move back to buy">●</button>' +
      '<span>' + esc(m.text) + '</span>' + conflictBadge('m:' + m.id) +
      '<button class="shop-del" data-mandel="' + esc(m.id) + '" type="button" aria-label="Remove">×</button></div>'
  ).join('');
  // Optional items: two tap targets — "+" promotes to To Buy, "✓" marks Already Have.
  const optLis = optionalIts.map(it =>
    '<div class="shop-item optional" data-shop-opt="' + esc(it.key) + '">' +
      '<span>' + esc(it.label) + ' <em class="opt-tag">optional</em></span>' +
      '<button class="shop-opt-btn" data-opt-add="' + esc(it.key) + '" type="button" aria-label="Add to buy list" title="Add to buy list">+</button>' +
      '<button class="shop-opt-btn" data-opt-have="' + esc(it.key) + '" type="button" aria-label="Already have" title="Already have">✓</button></div>'
  ).join('');

  let html =
    '<div class="no-print" style="margin:.35rem 0 .75rem">' +
      '<label style="display:flex;align-items:center;gap:.5rem;font-weight:600;cursor:pointer">' +
        '<input type="checkbox" id="shop-skip-spices"' + (week.skipSpices ? ' checked' : '') + '> Skip pantry essentials</label>' +
    '</div>';
  if (!items.length && !week.manualItems.some(m => !m.deleted)) {
    html += '<p class="muted">Nothing planned yet' + (from ? ' from the shopping day onward' : '') +
      ' — <a href="#/planner">plan your week</a> and your shopping list builds itself here.</p>';
  } else {
    if (genToBuyLis || manToBuyLis) {
      html += '<h3 class="shop-sub">To buy</h3><div class="shop-list" data-gen="1">' + genToBuyLis + manToBuyLis + '</div>';
    }
    if (optLis) {
      html += '<details class="shop-opt-section"><summary>Optional (' + optionalIts.length + ')</summary>' +
        '<div class="shop-list" data-opt="1">' + optLis + '</div></details>';
    }
    if (genHaveLis || manHaveLis) {
      html += '<details class="shop-have-section"><summary>Already have (' + (haveIts.length + manHave.length) + ')</summary>' +
        '<div class="shop-list" data-have="1">' + genHaveLis + manHaveLis + '</div></details>';
    }
  }
  html += '<div class="shop-add no-print"><input type="text" id="shop-new" placeholder="Add an item — or paste a whole list…" aria-label="Add your own item">' +
    '<button class="btn secondary" id="shop-add" type="button">Add</button></div>';
  html += '<div style="margin-top:.6rem"><button class="btn secondary" id="shop-copy" type="button">Copy list</button> ' +
    '<button class="btn secondary" id="shop-photo-btn" type="button">📷 Add from photos</button></div>';
  html += '<label class="no-print" style="display:flex;align-items:flex-start;gap:.5rem;margin-top:.65rem;font-weight:600;cursor:pointer">' +
    '<input type="checkbox" id="shop-fill-arons-cart" style="margin-top:.2rem"> ' +
    '<span>🛒 Also fill my Aron’s cart with the new items from this list</span></label>';
  html += '<div class="form-hint no-print" id="shop-photo-hint" style="margin-top:.35rem">Photos of a typed or handwritten list — pick as many as you like (up to 6). The items are read and added here within about 30 minutes. Leave the box unchecked if you only want the list updated; check it when you want the new items put in your Aron’s cart for pickup. You still review and check out yourself.</div>';
  return html;
}

/* ---------------- Home: search / filter / grid ---------------- */
// Category display names: merge near-duplicates so "Appetizer", "appetizer"
// and "Appetizers" show as a single tile ("Appetizers"), "Main", "Mains"
// and "Main Dishes" show as one tile ("Main Dishes"), "Salad"/"Salads"
// as one tile ("Salads"), and "Soup"/"Soups" as one tile ("Soups").
// Anything else is title-cased, so a lowercase "chicken" from an old
// submission merges with "Chicken".
const canonCat = c => {
  const t = String(c || '').trim();
  if (/^appetizers?$/i.test(t)) return 'Appetizers';
  if (/^mains?$|^main dish(es)?$/i.test(t)) return 'Main Dishes';
  if (/^salads?$/i.test(t)) return 'Salads';
  if (/^soups?$/i.test(t)) return 'Soups';
  return t.toLowerCase().split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
};
// The only category tiles shown under "Browse recipes" (Avi's list,
// 2026-11-12, in his order; Chicken added same day at his request).
// Recipes in other categories (Breakfast, Brunch, Fish, Meat & Poultry, …)
// still show under All and under the Meat/Dairy/Pareve tiles — they just
// get no tile of their own.
const TILE_CATS = ['Main Dishes', 'Soups', 'Salads', 'Side Dishes', 'Appetizers', 'Baked Goods', 'Chicken'];
const allTags = () => [...new Set(recipes.flatMap(r => r.tags || []))].sort();
const allCats = () => [...new Set(recipes.flatMap(r => (r.categories || []).map(canonCat)))].sort();

function renderRecipes(app) {
  const tags = allTags(), cats = TILE_CATS.filter(c =>
    recipes.some(r => (r.categories || []).map(canonCat).includes(c)));
  app.innerHTML =
    '<section class="hero">' +
      '<p class="hero-slogan">Life\'s short, eat the good stuff.</p>' +
      '<h1>What are we cooking?</h1>' +
      '<div class="search-row hero-search no-print">' +
        '<input type="search" id="q" placeholder="Search recipes, ingredients, tags…" ' +
        'value="' + esc(filters.q) + '" aria-label="Search recipes"></div>' +
      // Fun UI #7: "Tonight's mood" slider — the face reacts, and the slider
      // sets the max-time filter (quick 🥱 → fancy 🤩, no limit).
      '<div class="mood-row no-print">' +
        '<span class="mood-face" id="mood-face" aria-hidden="true">🙂</span>' +
        '<div class="mood-body">' +
          '<div class="mood-word" id="mood-word">Something easy</div>' +
          '<input type="range" class="mood-range" id="mood-range" min="0" max="100" value="35" aria-label="Tonight\'s mood">' +
        '</div>' +
      '</div>' +
    '</section>' +

    '<section class="home-section">' +
      '<div class="section-head"><h2>Browse recipes</h2></div>' +
      '<div class="cat-tiles no-print">' + tilesHTML() + '</div>' +
    '</section>' +

    '<section id="browse">' +
    '<div class="no-print" id="filter-toggle-wrap"><button class="btn secondary" id="filter-toggle" type="button">Show filters</button></div>' +
    '<div class="filters no-print" id="filters">' +
      '<div class="filter-field"><label for="f-kosher">Kosher</label><select id="f-kosher">' +
        '<option value="all">All</option>' +
        ['meat', 'dairy', 'pareve'].map(k =>
          '<option value="' + k + '"' + (filters.kosher === k ? ' selected' : '') + '>' +
          k[0].toUpperCase() + k.slice(1) + '</option>').join('') +
      '</select></div>' +
      '<div class="filter-field"><label for="f-cat">Category</label><select id="f-cat">' +
        '<option value="all">All</option>' +
        cats.map(c => '<option' + (filters.category === c ? ' selected' : '') + '>' + esc(c) + '</option>').join('') +
      '</select></div>' +
      '<div class="filter-field"><label for="f-tag">Tag</label><select id="f-tag">' +
        '<option value="all">All</option>' +
        tags.map(t => '<option' + (filters.tag === t ? ' selected' : '') + '>' + esc(t) + '</option>').join('') +
      '</select></div>' +
      '<div class="filter-field"><label for="f-time">Max time</label><select id="f-time">' +
        '<option value="0">Any</option>' +
        [15, 30, 45, 60, 90, 120].map(m =>
          '<option value="' + m + '"' + (filters.maxTime === m ? ' selected' : '') + '>≤ ' + m + ' min</option>').join('') +
      '</select></div>' +
      '<div class="filter-field"><label for="f-sort">Sort</label><select id="f-sort">' +
        '<option value="asc"' + (filters.sort === 'asc' ? ' selected' : '') + '>Time: short → long</option>' +
        '<option value="desc"' + (filters.sort === 'desc' ? ' selected' : '') + '>Time: long → short</option>' +
      '</select></div>' +
      '<label class="check-row"><input type="checkbox" id="f-kfp"' + (filters.kfp ? ' checked' : '') + '> Kosher for Passover</label>' +
      '<label class="check-row"><input type="checkbox" id="f-left"' + (filters.leftovers ? ' checked' : '') + '> Good leftovers</label>' +
    '</div>' +
    '<p class="result-count" id="result-count"></p>' +
    '<div class="no-print" style="margin:0 0 1rem"><a class="btn" href="#/add">+ Add recipe</a> ' +
    '<a class="btn secondary" href="#/submit">Submit Recipe</a> ' +
    '<button class="chip-btn' + (filters.favorites ? ' active' : '') + '" id="f-fav" type="button" aria-pressed="' + (filters.favorites ? 'true' : 'false') + '">♥ Favorites</button></div>' +
    '<div class="card-grid" id="grid"></div></section>';

  $('#q').addEventListener('input', e => { filters.q = e.target.value; drawGrid(); });

  // Fun UI #2: "♥ Favorites" chip shows only favorited recipes.
  const favChip = $('#f-fav');
  if (favChip) favChip.addEventListener('click', () => {
    filters.favorites = !filters.favorites;
    favChip.classList.toggle('active', filters.favorites);
    favChip.setAttribute('aria-pressed', filters.favorites ? 'true' : 'false');
    drawGrid();
  });

  // Fun UI #7: mood slider wiring (see MOOD_BANDS below).
  wireMoodSlider();
  syncMoodSlider();

  // Fun UI #2: favorite buttons on cards (delegated; cards re-render).
  const gridEl = $('#grid');
  gridEl.addEventListener('click', e => {
    const fb = e.target.closest ? e.target.closest('[data-fav]') : null;
    if (!fb) return;
    e.preventDefault();
    const on = toggleFavorite(fb.dataset.fav, fb);
    if (filters.favorites && !on) drawGrid(); // un-favorited while filtered
  });

  // Fun UI #4 + #12: 3D tilt + cursor spotlight on recipe cards
  // (desktop pointer only; tilt skipped for reduced motion).
  const finePointer = window.matchMedia('(pointer: fine)').matches;
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (finePointer) {
    gridEl.addEventListener('mousemove', e => {
      const card = e.target.closest ? e.target.closest('.card') : null;
      if (!card) return;
      const r = card.getBoundingClientRect();
      const px = (e.clientX - r.left) / r.width - 0.5;
      const py = (e.clientY - r.top) / r.height - 0.5;
      card.style.setProperty('--mx', ((px + 0.5) * 100) + '%');
      card.style.setProperty('--my', ((py + 0.5) * 100) + '%');
      if (!reducedMotion) {
        card.style.transform = 'translateY(-2px) rotateY(' + (px * 6) + 'deg) rotateX(' + (-py * 5) + 'deg)';
      }
    });
    gridEl.addEventListener('mouseout', e => {
      const card = e.target.closest ? e.target.closest('.card') : null;
      if (card && !card.contains(e.relatedTarget)) card.style.transform = '';
    });
  }

  $('#q').addEventListener('input', e => { filters.q = e.target.value; drawGrid(); });
  $('#f-kosher').addEventListener('change', e => { filters.kosher = e.target.value; drawGrid(); });
  $('#f-cat').addEventListener('change', e => { filters.category = e.target.value; drawGrid(); });
  $('#f-tag').addEventListener('change', e => { filters.tag = e.target.value; drawGrid(); });
  $('#f-time').addEventListener('change', e => { filters.maxTime = Number(e.target.value); syncMoodSlider(); drawGrid(); });
  $('#f-sort').addEventListener('change', e => { filters.sort = e.target.value; drawGrid(); });
  $('#f-kfp').addEventListener('change', e => { filters.kfp = e.target.checked; drawGrid(); });
  $('#f-left').addEventListener('change', e => { filters.leftovers = e.target.checked; drawGrid(); });
  const fz = $('#filters'), ft = $('#filter-toggle');
  ft.addEventListener('click', () => {
    const hidden = fz.style.display === 'none';
    fz.style.display = hidden ? '' : 'none';
    ft.textContent = hidden ? 'Hide filters' : 'Show filters';
  });
  if (window.innerWidth < 700) { fz.style.display = 'none'; }
  else { ft.style.display = 'none'; }

  // Category tiles act as quick filters.
  const tiles = document.querySelector('.cat-tiles');
  if (tiles) tiles.addEventListener('click', e => {
    const btn = e.target.closest('[data-tile]');
    if (!btn) return;
    const [kind, val] = btn.dataset.tile.split(/:(.+)/);
    if (kind === 'all') {
      filters.kosher = 'all';
      filters.category = 'all';
      filters.noah = false;
      const ks = $('#f-kosher');
      if (ks) ks.value = 'all';
      const cs = $('#f-cat');
      if (cs) cs.value = 'all';
    } else if (kind === 'noah') {
      filters.noah = true;
    } else if (kind === 'kosher') {
      filters.kosher = val;
      const sel = $('#f-kosher');
      if (sel) sel.value = val;
    } else if (kind === 'cat') {
      filters.category = val;
      // ensure the option exists in the select
      const sel = $('#f-cat');
      if (sel && ![...sel.options].some(o => o.value === val && o.text === val)) {
        const opt = document.createElement('option');
        opt.textContent = val;
        sel.appendChild(opt);
      }
      if (sel) sel.value = val;
    }
    drawGrid();
    const browse = $('#browse');
    if (browse) browse.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  drawGrid();
}

/* ---------------- Shopping list page ---------------- */
// Fetch full JSONs for all recipes in the current week's meal plan (parallel).
// Used by the shopping list, which needs ingredients. Cached in byId.
async function ensurePlannedRecipes() {
  const week = getWeek(thisWeekKey());
  const ids = new Set();
  (week.days || []).forEach(d => {
    ['lunch', 'dinner'].forEach(m => {
      const s = normalizeSlot(d[m]);
      (s.dishes || []).forEach(dish => {
        if (dish.recipe && !dish.leftovers) ids.add(dish.recipe);
      });
    });
  });
  await Promise.all([...ids].map(id => ensureRecipe(id)));
}
async function renderShopping(app) {
  document.title = 'Shopping List — Brandel Family Recipes';
  app.innerHTML =
    '<section class="page-head"><h1>Shopping List</h1>' +
    '<p class="muted">' + (shoppingFromLabel() || 'Based on your meal plan') + '</p></section>' +
    '<div id="shop-wrap"></div>' +
    '<div class="no-print" style="margin-top:1rem"><a class="link-btn" href="#/planner">← Back to planner</a></div>';

  // Fetch full JSONs for planned recipes only (parallel).
  await ensurePlannedRecipes();
  const wrap = $('#shop-wrap');
  if (wrap) wrap.innerHTML = shoppingListHTML();

  const shopWrap = $('#shop-wrap');
  const saveShop = () => { markShopDirty(); };
  const rerender = () => { $('#shop-wrap').innerHTML = shoppingListHTML(); };
  // Start 15s background sync while the shopping page is open
  startShopPoll();

  // Add manual items from raw text: one line = one item, so a whole list
  // can be pasted at once (e.g. copied from Google Keep). Bullet and
  // checkbox prefixes from other apps are stripped.
  const addManualItems = raw => {
    const lines = String(raw || '').split('\n')
      .map(s => s.replace(/^[•\-*☐☑✓\s]+/, '').trim())
      .filter(Boolean);
    if (!lines.length) return 0;
    const week = getWeek(thisWeekKey());
    if (!Array.isArray(week.manualItems)) week.manualItems = [];
    const now = Date.now();
    lines.forEach((text, i) => {
      week.manualItems.push({ id: 'm' + (now + i).toString(36), text, have: false, updatedAt: now, updatedBy: getSessionId() });
    });
    saveShop(); rerender();
    return lines.length;
  };

  shopWrap.addEventListener('click', e => {
    // Toggle have / to-buy (local-first: works offline, syncs in background)
    const haveBtn = e.target.closest('.shop-have-btn');
    if (haveBtn) {
      const week = getWeek(thisWeekKey());
      const sid = getSessionId(), now = Date.now();
      const genItem = haveBtn.closest('[data-shop]');
      const manItem = haveBtn.closest('[data-manual]');
      if (genItem) {
        week.haveGenerated = normalizeHaveMarks(week.haveGenerated);
        const k = genItem.dataset.shop;
        const split = genItem.dataset.shopSplit || null;
        const existing = week.haveGenerated.find(x => x.key === k && x.session === sid);
        // "Have" belongs to the item, not to the session that checked it:
        // sessions live in sessionStorage, so every new tab or device is a
        // new session. Unchecking must therefore work from ANY session —
        // keying it to the checking session made cross-session items
        // impossible to uncheck and added the tapper as a false second
        // checker instead (Argon QA, 2026-10-20).
        const anyHave = week.haveGenerated.some(x => x.key === k && !x.removed);
        // Promoted optional item: tapping "○" sends it back to Optional.
        const isPromoted = promotedKeySet(week).has(k);
        if (isPromoted && !anyHave && split !== 'need') {
          setPromoted(week, k, false);
          markShopDirty(); rerender(); return;
        }
        if (anyHave && split !== 'need') {
          // Uncheck: tombstone EVERY active mark for this key (any session's)
          // so no checked copy in sync can resurrect it.
          week.haveGenerated.forEach(x => { if (x.key === k && !x.removed) { x.removed = true; x.at = now; } });
        } else {
          // Check: capture the quantity on the line at check time, so later additions
          // of the same ingredient split into a separate unchecked line.
          // Tapping a split "need" line checks the full current quantity.
          const line = buildShoppingList().find(it => it.key === k);
          const mark = { key: k, session: sid, at: now };
          if (line && line.qty !== null && line.qty !== undefined) {
            mark.qty = line.qty;
            mark.unit = line.unit || '';
          }
          if (existing) {
            // Update existing mark (split "need" tap, or re-check after an
            // uncheck) instead of duplicating.
            Object.assign(existing, mark);
            delete existing.removed;
          } else {
            week.haveGenerated.push(mark);
          }
        }
        markShopDirty(); rerender(); return;
      }
      if (manItem) {
        const m = (week.manualItems || []).find(x => x.id === manItem.dataset.manual);
        if (m) {
          if (m.have) {
            // Any session can uncheck a manual item (the checking session may
            // be a closed tab or another device); newest updatedAt wins in
            // sync, so this uncheck propagates.
            m.have = false; m.haveSession = null; m.haveAt = 0; m.haveSessions = []; m.updatedAt = now; m.updatedBy = sid;
          } else {
            m.have = true; m.haveSession = sid; m.haveAt = now;
            if (!Array.isArray(m.haveSessions)) m.haveSessions = [];
            if (!m.haveSessions.includes(sid)) m.haveSessions.push(sid);
            m.updatedAt = now; m.updatedBy = sid;
          }
        }
        markShopDirty(); rerender(); return;
      }
    }
    // Optional items: "+" promotes to To Buy, "✓" marks Already Have.
    const optAdd = e.target.closest('[data-opt-add]');
    if (optAdd) {
      const week = getWeek(thisWeekKey());
      const k = optAdd.dataset.optAdd;
      setPromoted(week, k, true);
      markShopDirty(); rerender(); return;
    }
    const optHave = e.target.closest('[data-opt-have]');
    if (optHave) {
      const week = getWeek(thisWeekKey());
      const sid = getSessionId(), now = Date.now();
      const k = optHave.dataset.optHave;
      week.haveGenerated = normalizeHaveMarks(week.haveGenerated);
      // Remove from promoted if it was there.
      setPromoted(week, k, false);
      const line = buildShoppingList().find(it => it.key === k);
      const mark = { key: k, session: sid, at: now };
      if (line && line.qty !== null && line.qty !== undefined) {
        mark.qty = line.qty;
        mark.unit = line.unit || '';
      }
      const exMark = week.haveGenerated.find(x => x.key === k && x.session === sid);
      if (exMark) { Object.assign(exMark, mark); delete exMark.removed; }
      else week.haveGenerated.push(mark);
      markShopDirty(); rerender(); return;
    }
    // Dismiss conflict warning
    const conflictBtn = e.target.closest('[data-confack]');
    if (conflictBtn) {
      const week = getWeek(thisWeekKey());
      if (!week.conflictAcked) week.conflictAcked = {};
      week.conflictAcked[conflictBtn.dataset.confack] = true;
      markShopDirty(); rerender(); return;
    }
    // Delete manual item
    const del = e.target.closest('[data-mandel]');
    if (del) {
      const week = getWeek(thisWeekKey());
      const dm = (week.manualItems || []).find(x => x.id === del.dataset.mandel);
      if (dm) { dm.deleted = true; dm.updatedAt = Date.now(); dm.updatedBy = getSessionId(); }
      saveShop(); rerender(); return;
    }
    // Add from photo: pick a picture of a list; it goes to the inbox
    // and the checker itemizes it into this week's manual items.
    if (e.target.closest('#shop-photo-btn')) { pickShopListPhoto(); return; }
    // Add manual item(s) — the box accepts a whole pasted list, one
    // item per line (see addManualItems).
    if (e.target.closest('#shop-add')) {
      const input = $('#shop-new');
      if (!addManualItems(input.value)) return;
      const ni = $('#shop-new');
      if (ni) ni.focus();
    }
  });
  shopWrap.addEventListener('change', e => {
    if (e.target.id !== 'shop-skip-spices') return;
    const week = getWeek(thisWeekKey());
    week.skipSpices = !!e.target.checked;
    week.skipSpicesAt = Date.now();
    markShopDirty(); rerender();
  });
  const newInput = $('#shop-new');
  if (newInput) newInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); $('#shop-add').click(); }
  });
  // Paste a multi-line list straight into the box: add every line as
  // its own item instead of letting the input flatten it to one line.
  if (newInput) newInput.addEventListener('paste', e => {
    const pasted = (e.clipboardData || window.clipboardData) &&
      (e.clipboardData || window.clipboardData).getData('text');
    if (pasted && pasted.includes('\n')) {
      e.preventDefault();
      addManualItems(pasted);
    }
  });
  const copyBtn = $('#shop-copy');
  if (copyBtn) copyBtn.addEventListener('click', () => {
    const week = getWeek(thisWeekKey());
    const haveKeys = new Set(activeHaveMarks(week.haveGenerated).map(m => m.key));
    const toBuy = buildShoppingList().filter(it => !haveKeys.has(it.key));
    const manToBuy = (week.manualItems || []).filter(m => !m.deleted && !m.have);
    const lines = toBuy.map(it => '• ' + it.label).concat(manToBuy.map(m => '• ' + m.text));
    const text = 'Shopping list — week of ' + thisWeekKey() + '\n' + lines.join('\n');
    const done = () => toast('Shopping list copied');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, () => toast('Copy failed'));
    } else { toast('Copy not supported here'); }
  });
}

/* ---------------- Landing page ---------------- */
function renderLanding(app) {
  document.title = 'Brandel Family Recipes';
  const week = getWeek(thisWeekKey());
  const items = buildShoppingList();
  const haveKeys = new Set(activeHaveMarks(week.haveGenerated).map(m => m.key));
  const toBuyCount = items.filter(it => !haveKeys.has(it.key)).length +
    (week.manualItems || []).filter(m => !m.deleted && !m.have).length;
  const plannedCount = week.days.reduce((n, d) =>
    n + normalizeSlot(d.lunch).dishes.length + normalizeSlot(d.dinner).dishes.length, 0);

  const savedTheme = (() => { try { return localStorage.getItem('brandel-theme') || 'terracotta'; } catch (e) { return 'terracotta'; } })();
  app.innerHTML =
    '<section class="hero landing-hero">' +
      '<h1>Brandel Family Recipes</h1>' +
      '<p class="muted">Life\'s short, eat the good stuff.</p>' +
    '</section>' +
    '<section class="landing-cards">' +
      '<a class="landing-card" href="#/recipes">' +
        '<div class="landing-card-icon">🍳</div>' +
        '<h2>Recipes</h2><p>' + recipes.length + ' recipes</p></a>' +
      '<a class="landing-card" href="#/planner">' +
        '<div class="landing-card-icon">📅</div>' +
        '<h2>Meal Planner</h2><p>' + plannedCount + ' meals planned</p></a>' +
      '<a class="landing-card" href="#/shopping">' +
        '<div class="landing-card-icon">🛒</div>' +
        '<h2>Shopping List</h2><p>' + toBuyCount + ' items to buy</p></a>' +
    '</section>' +
    '<section class="home-section theme-picker no-print">' +
      '<div class="section-head"><h2>Pick a theme</h2></div>' +
      '<div class="theme-swatches" id="theme-swatches">' +
        ACCENT_PALETTES.map(p =>
          '<button class="theme-swatch' + (savedTheme === p.name ? ' active' : '') + '" data-accent-name="' + p.name +
          '" type="button" style="--sw:' + p.accent + '" aria-label="' + esc(p.label) + ' theme" title="' + esc(p.label) + '">' +
          (savedTheme === p.name ? '✓' : '') + '</button>'
        ).join('') +
      '</div>' +
    '</section>' +
    '<section class="home-section">' +
      '<div class="section-head"><h2>This week</h2>' +
      '<a class="link-btn" href="#/planner">Open planner →</a></div>' +
      '<div class="plan-carousel">' + planCarouselHTML() + '</div>' +
    '</section>';

  // Fun UI #8: theme swatches apply the accent palette immediately.
  const swatches = $('#theme-swatches');
  if (swatches) swatches.addEventListener('click', e => {
    const b = e.target.closest('[data-accent-name]');
    if (!b) return;
    const name = b.dataset.accentName;
    applyTheme(name);
    swatches.querySelectorAll('.theme-swatch').forEach(s => {
      const on = s.dataset.accentName === name;
      s.classList.toggle('active', on);
      s.textContent = on ? '✓' : '';
    });
    const p = ACCENT_PALETTES.find(x => x.name === name);
    toast('Theme: ' + (p ? p.label : name));
  });
}

function planCarouselHTML() {
  const mon = sundayOf(0);
  const week = getWeek(thisWeekKey());
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return week.days.map((d, i) => {
    const date = new Date(mon);
    date.setDate(date.getDate() + i);
    const meals = [];
    ['lunch', 'dinner'].forEach(m => {
      const s = normalizeSlot(d[m]);
      s.dishes.forEach(dish => {
        const label = m === 'lunch' ? 'Lunch' : 'Dinner';
        const meta = dish.recipe ? recipeMeta(dish.recipe) : null;
        if (meta) {
          meals.push('<div class="carousel-meal"><span class="carousel-meal-type">' + label + '</span>' +
            '<a href="#/recipe/' + encodeURIComponent(meta.id) + '">' + esc(meta.title) + '</a>' +
            (dish.leftovers ? ' <span class="badge leftovers">Leftovers</span>' : '') + '</div>');
        } else if (dish.custom) {
          meals.push('<div class="carousel-meal"><span class="carousel-meal-type">' + label + '</span>' +
            esc(dish.custom) +
            (dish.leftovers ? ' <span class="badge leftovers">Leftovers</span>' : '') + '</div>');
        }
      });
    });
    return '<div class="carousel-day"><h4>' + days[i] + '</h4>' +
      '<div class="carousel-date">' + (date.getMonth() + 1) + '/' + date.getDate() + '</div>' +
      (meals.length ? meals.join('') : '<span class="muted">—</span>') + '</div>';
  }).join('');
}

/* ---------------- Fun UI #7: Tonight's mood slider ----------------
   The face reacts as you drag; the slider sets the max-time filter.
   Bands: 🥱 quick (30 min) → 🙂 easy (60) → 😊 worth it (120) → 🤩 no limit. */
const MOOD_BANDS = [
  { max: 20,  face: '🥱', word: 'Quick — 30 min max',     time: 30 },
  { max: 50,  face: '🙂', word: 'Something easy',         time: 60 },
  { max: 80,  face: '😊', word: 'Worth the effort',       time: 120 },
  { max: 100, face: '🤩', word: 'Go fancy — no limit',    time: 0 }
];
function moodBandForValue(v) {
  return MOOD_BANDS.find(b => v <= b.max) || MOOD_BANDS[MOOD_BANDS.length - 1];
}
function sliderValueForMaxTime(t) {
  if (!t) return 95;
  if (t <= 30) return 10;
  if (t <= 60) return 35;
  if (t <= 90) return 65;
  return 75;
}
function wireMoodSlider() {
  const range = $('#mood-range');
  if (!range) return;
  range.addEventListener('input', () => {
    const v = parseInt(range.value, 10);
    const band = moodBandForValue(v);
    const face = $('#mood-face'), word = $('#mood-word');
    if (face) { face.textContent = band.face; face.style.transform = 'scale(' + (1 + Math.abs(v - 50) / 160) + ')'; }
    if (word) word.textContent = band.word;
    range.style.background = 'linear-gradient(90deg,#e85d8a,#f5a800 ' + v + '%, var(--line) ' + v + '%)';
    filters.maxTime = band.time;
    const sel = $('#f-time');
    if (sel) sel.value = String(band.time);
    drawGrid();
  });
}
function syncMoodSlider() {
  const range = $('#mood-range');
  if (!range) return;
  range.value = sliderValueForMaxTime(filters.maxTime);
  const v = parseInt(range.value, 10);
  const band = moodBandForValue(v);
  const face = $('#mood-face'), word = $('#mood-word');
  if (face) face.textContent = band.face;
  if (word) word.textContent = band.word;
  range.style.background = 'linear-gradient(90deg,#e85d8a,#f5a800 ' + v + '%, var(--line) ' + v + '%)';
}

function filteredRecipes() {
  const q = filters.q.trim().toLowerCase();
  const list = recipes.filter(r => {
    if (filters.favorites && !isFavorite(r.id)) return false;
    if (filters.noah && !r.noahs_favorite) return false;
    if (filters.kosher !== 'all' && String(r.kosher_status || '') !== filters.kosher) return false;
    if (filters.kfp && !r.kosher_for_passover) return false;
    if (filters.category !== 'all' && !(r.categories || []).map(canonCat).includes(filters.category)) return false;
    if (filters.maxTime && totalTime(r) > filters.maxTime) return false;
    if (filters.tag !== 'all' && !(r.tags || []).includes(filters.tag)) return false;
    if (filters.leftovers && !r.leftover_friendly) return false;
    if (q) {
      const hay = [
        r.title,
        (r.tags || []).join(' '),
        (r.categories || []).join(' '),
        r.search_text || '',
        // Fallback for fully-loaded recipes (pre-meta format)
        (r.ingredients || []).flatMap(s =>
          [s.section, (s.items || []).map(i => [i.qty, i.unit, i.item].filter(Boolean).join(' ')).join(' ')]
        ).join(' '),
        r.notes || ''
      ].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  list.sort((a, b) => filters.sort === 'desc'
    ? totalTime(b) - totalTime(a)
    : totalTime(a) - totalTime(b));
  return list;
}

function drawGrid() {
  const grid = $('#grid');
  if (!grid) return;
  const list = filteredRecipes();
  $('#result-count').textContent = recipes.length
    ? list.length + ' of ' + recipes.length + ' recipe' + (recipes.length === 1 ? '' : 's')
    : '';

  if (!recipes.length) {
    grid.innerHTML =
      '<div class="empty-state" style="grid-column:1/-1">' +
        '<h2>No recipes yet</h2>' +
        '<p>Recipes you add will appear here — search, filters, and sorting are ready when they do.</p>' +
      '</div>';
    return;
  }
  if (!list.length) {
    grid.innerHTML =
      '<div class="empty-state" style="grid-column:1/-1">' +
        '<p>No recipes match. Try clearing a filter.</p>' +
      '</div>';
    return;
  }
  grid.innerHTML = list.map(r => {
    const myRating = getRating(r.id);
    const ratingHTML = myRating
      ? '<div class="card-rating" aria-label="Your rating: ' + myRating + ' of 5 stars">' +
        '★'.repeat(myRating) + '☆'.repeat(5 - myRating) + ' <span>Your rating</span></div>'
      : '';
    return '<a class="card" href="#/recipe/' + encodeURIComponent(r.id) + '">' +
      // Fun UI #2: favorite heart (click handled by the grid delegation).
      '<button class="fav-btn' + (isFavorite(r.id) ? ' liked' : '') + '" data-fav="' + esc(r.id) +
        '" type="button" aria-label="Favorite ' + esc(r.title) + '">♥</button>' +
      bannerHTML(r) +
      '<div class="card-body"><h2>' + esc(r.title) + '</h2>' +
      '<div class="card-meta">' + esc(fmtTime(totalTime(r))) + ' total · Serves ' + esc(r.servings || '—') + '</div>' +
      ratingHTML +
      badgesHTML(r) + (r.noahs_favorite ? ' <span class="badge noah">⭐ Noah\'s favorite</span>' : '') + '</div></a>';
  }).join('');
}

/* ---------------- Recipe page ---------------- */
// ---- Serving scaling (Argon-built, Muse-reviewed) ----
// Pure functions for parsing, formatting, and scaling ingredient quantities.
// Used by recipe detail page scale controls. PDFs always stay at 1x.
const UNICODE_FRACTIONS = {
  '½': '1/2', '⅓': '1/3', '⅔': '2/3', '¼': '1/4', '¾': '3/4',
  '⅕': '1/5', '⅖': '2/5', '⅗': '3/5', '⅘': '4/5', '⅙': '1/6',
  '⅚': '5/6', '⅐': '1/7', '⅛': '1/8', '⅜': '3/8', '⅝': '5/8',
  '⅞': '7/8', '⅑': '1/9', '⅒': '1/10'
};
function parseFractionOrDecimal(token) {
  if (!token) return null;
  if (token.includes('/')) {
    const parts = token.split('/');
    if (parts.length !== 2) return null;
    const n = parts[0], d = parts[1];
    if (!n || !d) return null;
    if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(n)) return null;
    if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(d)) return null;
    const num = parseFloat(n), den = parseFloat(d);
    if (den === 0) return null;
    return num / den;
  }
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(token)) return null;
  const v = parseFloat(token);
  return Number.isFinite(v) ? v : null;
}
function parseSingleValue(str) {
  if (typeof str !== 'string') return null;
  let s = str.trim();
  if (!s) return null;
  for (const ch of Object.keys(UNICODE_FRACTIONS)) {
    if (s.includes(ch)) s = s.split(ch).join(' ' + UNICODE_FRACTIONS[ch] + ' ');
  }
  s = s.trim().replace(/\s+/g, ' ');
  if (!s) return null;
  if (/[a-zA-Z]/.test(s)) return null;
  if (/[^0-9./\s]/.test(s)) return null;
  const parts = s.split(' ').filter(Boolean);
  if (parts.length === 0) return null;
  if (parts.length === 1) return parseFractionOrDecimal(parts[0]);
  if (parts.length === 2) {
    if (!parts[1].includes('/')) return null;
    if (parts[0].includes('/')) return null;
    const whole = parseFractionOrDecimal(parts[0]);
    const frac = parseFractionOrDecimal(parts[1]);
    if (whole === null || frac === null) return null;
    return whole + frac;
  }
  return null;
}
function parseQty(qtyStr) {
  if (typeof qtyStr !== 'string') return null;
  const s = qtyStr.trim();
  if (!s) return null;
  if (/\s+to\s+/i.test(s)) {
    const parts = s.split(/\s+to\s+/i);
    if (parts.length !== 2) return null;
    const a = parseSingleValue(parts[0]), b = parseSingleValue(parts[1]);
    if (a === null || b === null) return null;
    return a <= b ? [a, b] : [b, a];
  }
  if (/[‐–—-]/.test(s)) {
    const parts = s.split(/[‐–—-]/);
    if (parts.length !== 2) return null;
    if (!parts[0].trim() || !parts[1].trim()) return null;
    const a = parseSingleValue(parts[0]), b = parseSingleValue(parts[1]);
    if (a === null || b === null) return null;
    return a <= b ? [a, b] : [b, a];
  }
  return parseSingleValue(s);
}
// For shopping lists: collapse a parseQty result to a single number.
// Ranges use the max so you buy enough ("1-2 tbsp" -> 2).
function qtyToNum(q) {
  if (q === null || q === undefined) return null;
  if (Array.isArray(q)) {
    const nums = q.filter(n => typeof n === 'number' && Number.isFinite(n));
    return nums.length ? Math.max(...nums) : null;
  }
  return (typeof q === 'number' && Number.isFinite(q)) ? q : null;
}
function formatQty(value, unit) {
  if (typeof value !== 'number' || Number.isNaN(value) || !Number.isFinite(value)) return '';
  if (value === 0) return '0';
  const u = typeof unit === 'string' ? unit.trim().toLowerCase() : '';
  if (value < 0) {
    const pos = formatQty(-value, unit);
    if (!pos) return '';
    return pos === 'a pinch' ? '-a pinch' : '-' + pos;
  }
  const LARGE_DECIMAL_UNITS = new Set(['kg','kilogram','kilograms','l','liter','liters','litre','litres']);
  const SMALL_DECIMAL_UNITS = new Set(['g','gram','grams','mg','milligram','milligrams','ml','milliliter','milliliters','millilitre','millilitres']);
  // Note: oz/lb use FRACTIONS (US cooking: "1 1/4 lb"), not decimals. Only metric stays decimal.
  if (LARGE_DECIMAL_UNITS.has(u)) {
    const rounded = Math.round(value * 100) / 100;
    if (rounded === 0) return 'a pinch';
    return String(rounded);
  }
  if (SMALL_DECIMAL_UNITS.has(u)) {
    if (value < 0.2) return 'a pinch';
    const rounded = value < 10 ? Math.round(value * 10) / 10 : Math.round(value);
    return String(rounded);
  }
  if (value < 0.09) return 'a pinch';
  let whole = Math.floor(value);
  let frac = value - whole;
  const all = [
    { num: 0, den: 1, val: 0 }, { num: 1, den: 16, val: 1/16 },
    { num: 1, den: 8, val: 1/8 }, { num: 1, den: 4, val: 1/4 },
    { num: 1, den: 3, val: 1/3 }, { num: 3, den: 8, val: 3/8 },
    { num: 1, den: 2, val: 1/2 }, { num: 5, den: 8, val: 5/8 },
    { num: 2, den: 3, val: 2/3 }, { num: 3, den: 4, val: 3/4 },
    { num: 7, den: 8, val: 7/8 }, { num: 1, den: 1, val: 1 }
  ];
  const candidates = value < 0.25 ? all : all.filter((c) => !(c.num === 1 && c.den === 16));
  let best = candidates[0];
  let bestDiff = Math.abs(frac - best.val);
  for (let i = 1; i < candidates.length; i++) {
    const diff = Math.abs(frac - candidates[i].val);
    if (diff < bestDiff) { best = candidates[i]; bestDiff = diff; }
  }
  if (best.val === 1) { whole += 1; return String(whole); }
  if (best.val === 0) { if (whole === 0) return 'a pinch'; return String(whole); }
  if (whole === 0) return best.num + '/' + best.den;
  return whole + ' ' + best.num + '/' + best.den;
}
function scaleQty(qtyStr, unit, scale) {
  if (typeof qtyStr !== 'string') return '';
  if (qtyStr === '') return '';
  const parsed = parseQty(qtyStr);
  if (parsed === null) return qtyStr;
  if (Array.isArray(parsed)) {
    const fmtMin = formatQty(parsed[0] * scale, unit);
    const fmtMax = formatQty(parsed[1] * scale, unit);
    if (fmtMin === fmtMax) return fmtMin;
    // If lower bound fell below pinch threshold but upper bound is a valid fraction/number,
    // collapse to the upper bound rather than emitting "a pinch-1/8".
    if (fmtMin === 'a pinch') return fmtMax;
    return fmtMin + '-' + fmtMax;
  }
  return formatQty(parsed * scale, unit);
}
// Pluralize a unit based on scaled quantity ("1 clove" → "2 cloves").
// Rule: singular if 0 < value <= 1 (covers "1", "1/2", "1/4"); plural otherwise
// (covers "0", "2", "1 1/2", ranges). Uses numeric value, not string equality.
function pluralizeScaledUnit(unit, formattedQty) {
  if (!unit) return '';
  const u = unit.trim().toLowerCase();
  const map = {
    cup: 'cups', clove: 'cloves', can: 'cans', package: 'packages',
    packet: 'packets', pkt: 'pkts', pinch: 'pinches', dash: 'dashes',
    teaspoon: 'teaspoons', tablespoon: 'tablespoons', ounce: 'ounces',
    pound: 'pounds', gram: 'grams', kilogram: 'kilograms', liter: 'liters',
    litre: 'litres', milliliter: 'milliliters', millilitre: 'millilitres',
    slice: 'slices', piece: 'pieces', bunch: 'bunches', head: 'heads',
    stalk: 'stalks', sprig: 'sprigs', leaf: 'leaves', stick: 'sticks',
    box: 'boxes', jar: 'jars', bottle: 'bottles', bag: 'bags',
    ear: 'ears', quart: 'quarts', pint: 'pints', gallon: 'gallons',
    drop: 'drops', strip: 'strips'
  };
  // Parse formattedQty to a number (handles "1/2", "1 1/2", "2-3", "1").
  const parsed = parseQty(formattedQty);
  let value = null;
  if (typeof parsed === 'number') value = parsed;
  else if (Array.isArray(parsed)) value = parsed[1]; // range: use max for plural decision
  const isSingular = value !== null && value > 0 && value <= 1;
  if (isSingular) {
    const singular = Object.keys(map).find(k => map[k] === u);
    return singular || unit;
  }
  if (map[u]) return map[u];
  if (Object.values(map).includes(u)) return unit;
  return unit; // tbsp, tsp, g, ml, oz, lb are invariant
}

/* ---------------- Cooking mode ---------------- */
// Big-touch cooking view for the kitchen: tap ingredients to check them
// off as they're used, tap a step to mark it done, and run a countdown
// timer on steps that mention a time (e.g. "bake 25 minutes" gets that
// time as a suggested preset; steps without a time get no timer).
// Checks, done steps, and timers
// live in sessionStorage, so a refresh mid-cook doesn't lose them, but
// they don't linger into the next cook. Timers keep running if you leave
// the view — they beep, vibrate, and flash the tab title when they finish.
// The screen is kept awake while cooking mode is open (wake lock, best effort).
const COOK_TIMER_KEY = 'brandel-cook-timers';
let cookTimers = null;       // { "<recipeId>:<stepIdx>": { endAt, label, done } }
let cookTickId = null;
let cookAlerted = new Set(); // timer keys already beeped for
let cookAudioCtx = null;
let cookWakeLock = null;
let cookPickerStep = null;   // step index whose timer picker is open
let cookCurrentId = null;
let cookCurrentTitle = '';
let cookWired = false;

function cookStoreGet(key, fallback) {
  try {
    const v = sessionStorage.getItem(key);
    return v === null ? fallback : JSON.parse(v);
  } catch (e) { return fallback; }
}
function cookStoreSet(key, val) {
  try { sessionStorage.setItem(key, JSON.stringify(val)); } catch (e) {}
}
function loadCookTimers() {
  if (!cookTimers) cookTimers = cookStoreGet(COOK_TIMER_KEY, {}) || {};
  return cookTimers;
}
function saveCookTimers() { cookStoreSet(COOK_TIMER_KEY, loadCookTimers()); }
function cookTimerKey(id, step) { return id + ':' + step; }
function loadCookSet(key) {
  const v = cookStoreGet(key, []);
  return new Set(Array.isArray(v) ? v : []);
}
function saveCookSet(key, set) { cookStoreSet(key, [...set]); }

// First time mentioned in a step ("bake 25-30 minutes", "rest 1 hour",
// "sizzle 30 seconds") → seconds. Ranges use the long end.
function parseStepTime(text) {
  const s = String(text || '');
  const toSecs = (n, unit) => {
    unit = (unit || '').toLowerCase();
    if (unit.startsWith('h')) return n * 3600;
    if (unit.startsWith('s')) return Math.max(1, n);
    return n * 60;
  };
  let m = s.match(/(\d+)\s*(?:to|–|-|or)\s*(\d+)\s*(hours?|hrs?|minutes?|mins?|seconds?|secs?)/i);
  if (m) return toSecs(parseInt(m[2], 10), m[3]);
  m = s.match(/(\d+)\s*(hours?|hrs?|minutes?|mins?|seconds?|secs?)/i);
  if (!m) return null;
  return toSecs(parseInt(m[1], 10), m[2]);
}
function fmtCookDur(secs) {
  if (secs < 60) return secs + ' sec';
  const m = Math.round(secs / 60);
  if (m < 60) return m + ' min';
  const h = Math.floor(m / 60), rm = m % 60;
  return rm ? h + ' hr ' + rm + ' min' : h + ' hr';
}
function fmtCountdown(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  const mm = String(m).padStart(2, '0'), ss = String(s).padStart(2, '0');
  return h > 0 ? h + ':' + mm + ':' + ss : mm + ':' + ss;
}
function cookBeep() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    cookAudioCtx = cookAudioCtx || new Ctx();
    if (cookAudioCtx.state === 'suspended') cookAudioCtx.resume();
    const t0 = cookAudioCtx.currentTime;
    [0, 0.3, 0.6].forEach(t => {
      const o = cookAudioCtx.createOscillator(), g = cookAudioCtx.createGain();
      o.type = 'sine'; o.frequency.value = 880;
      g.gain.setValueAtTime(0.0001, t0 + t);
      g.gain.exponentialRampToValueAtTime(0.25, t0 + t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + t + 0.25);
      o.connect(g); g.connect(cookAudioCtx.destination);
      o.start(t0 + t); o.stop(t0 + t + 0.28);
    });
  } catch (e) {}
  try { if (navigator.vibrate) navigator.vibrate([200, 100, 200, 100, 200]); } catch (e) {}
}

// Render one step's timer zone from current state.
function paintCookTimerZone(zone) {
  if (!zone || !cookCurrentId) return;
  const step = parseInt(zone.dataset.step, 10);
  const key = cookTimerKey(cookCurrentId, step);
  const t = loadCookTimers()[key];
  const suggest = parseInt(zone.dataset.suggest || '0', 10) || null;
  if (t && t.done) {
    zone.innerHTML = '<div class="cook-done">⏰ Time\'s up!</div>' +
      '<button class="btn secondary" type="button" data-cook-act="timer-dismiss" data-key="' + esc(key) + '">Dismiss</button>';
    return;
  }
  if (t) {
    zone.innerHTML = '<div class="cook-count"><span data-countdown="' + esc(key) + '">' +
      fmtCountdown(t.endAt - Date.now()) + '</span> left</div>' +
      '<button class="btn secondary" type="button" data-cook-act="timer-cancel" data-key="' + esc(key) + '">Cancel timer</button>';
    return;
  }
  if (cookPickerStep === step) {
    const presets = [60, 300, 600, 900, 1200, 1800, 2700, 3600];
    let chips = '';
    if (suggest && !presets.includes(suggest)) {
      chips += '<button class="timer-chip suggested" type="button" data-cook-act="timer-start" data-step="' + step + '" data-secs="' + suggest + '">★ ' + esc(fmtCookDur(suggest)) + '</button>';
    }
    chips += presets.map(s =>
      '<button class="timer-chip' + (s === suggest ? ' suggested' : '') + '" type="button" data-cook-act="timer-start" data-step="' + step + '" data-secs="' + s + '">' + esc(fmtCookDur(s)) + '</button>'
    ).join('');
    zone.innerHTML = '<div class="cook-picker">' + chips +
      '<span class="cook-custom"><input class="cook-custom-min" type="number" min="1" max="720" inputmode="numeric" placeholder="Min" aria-label="Custom minutes">' +
      '<button class="btn secondary" type="button" data-cook-act="timer-custom" data-step="' + step + '">Start</button></span>' +
      '<button class="btn secondary" type="button" data-cook-act="timer-close" data-step="' + step + '">Close</button></div>';
    return;
  }
  zone.innerHTML = '<button class="btn secondary cook-timer-btn" type="button" data-cook-act="timer-open" data-step="' + step + '">⏱ Set timer' +
    (suggest ? ' <span class="cook-suggest">· step says ' + esc(fmtCookDur(suggest)) + '</span>' : '') + '</button>';
}

// Sticky bar of running timers for the current recipe; tap one to jump to its step.
function paintCookSummary() {
  const bar = document.getElementById('cook-summary');
  if (!bar || !cookCurrentId) return;
  const timers = loadCookTimers();
  const running = Object.keys(timers).filter(k => k.startsWith(cookCurrentId + ':') && !timers[k].done);
  if (!running.length) { bar.innerHTML = ''; bar.classList.add('empty'); return; }
  bar.classList.remove('empty');
  bar.innerHTML = running.map(k => {
    const step = parseInt(k.slice(cookCurrentId.length + 1), 10);
    return '<button class="cook-sum-chip" type="button" data-cook-act="timer-jump" data-step="' + step + '">' +
      '⏱ Step ' + (step + 1) + ' · <span data-countdown="' + esc(k) + '">' + fmtCountdown(timers[k].endAt - Date.now()) + '</span></button>';
  }).join('');
}

// Single 1-second tick for all timers (started on first cooking-mode entry,
// keeps running after leaving the view so timers still fire).
function startCookTick() {
  if (cookTickId) return;
  loadCookTimers();
  cookTickId = setInterval(() => {
    const now = Date.now();
    const timers = loadCookTimers();
    let changed = false;
    Object.keys(timers).forEach(key => {
      const t = timers[key];
      if (t.done) return;
      if (t.endAt - now <= 0) {
        t.done = true; changed = true;
        if (!cookAlerted.has(key)) {
          cookAlerted.add(key);
          cookBeep();
          document.title = '⏰ Time\'s up! — Brandel Family Recipes';
        }
        if (cookCurrentId) {
          document.querySelectorAll('[data-timer-zone]').forEach(zone => {
            if (cookTimerKey(cookCurrentId, parseInt(zone.dataset.step, 10)) === key) paintCookTimerZone(zone);
          });
        }
        paintCookSummary();
      } else {
        document.querySelectorAll('[data-countdown="' + key + '"]').forEach(el => {
          el.textContent = fmtCountdown(t.endAt - now);
        });
      }
    });
    if (changed) saveCookTimers();
  }, 1000);
}

function repaintCookZone(step) {
  const zone = document.querySelector('[data-timer-zone][data-step="' + step + '"]');
  paintCookTimerZone(zone);
}
function startCookTimer(step, secs) {
  const key = cookTimerKey(cookCurrentId, step);
  const timers = loadCookTimers();
  timers[key] = { endAt: Date.now() + secs * 1000, label: 'Step ' + (step + 1), done: false };
  cookAlerted.delete(key);
  saveCookTimers();
  cookPickerStep = null;
  repaintCookZone(step);
  paintCookSummary();
  toast('Timer set for ' + fmtCookDur(secs));
}
function updateCookIngCount() {
  const el = document.getElementById('cook-ing-count');
  if (!el || !cookCurrentId) return;
  const set = loadCookSet('brandel-cook-checked:' + cookCurrentId);
  const total = parseInt(el.dataset.total || '0', 10);
  el.textContent = set.size + ' of ' + total + ' used';
}

// One delegated handler for every cooking-mode tap (zones re-render, so no
// per-element listeners). Wired once; ignores taps outside cooking mode.
function onCookAction(e) {
  const el = e.target.closest('[data-cook-act]');
  if (!el || !cookCurrentId) return;
  const id = cookCurrentId;
  const act = el.dataset.cookAct;
  if (act === 'ing') {
    const set = loadCookSet('brandel-cook-checked:' + id);
    const k = el.dataset.ing;
    if (set.has(k)) set.delete(k); else set.add(k);
    saveCookSet('brandel-cook-checked:' + id, set);
    el.classList.toggle('done', set.has(k));
    el.setAttribute('aria-checked', set.has(k) ? 'true' : 'false');
    updateCookIngCount();
    return;
  }
  if (act === 'step') {
    const set = loadCookSet('brandel-cook-steps:' + id);
    const k = String(el.dataset.step);
    if (set.has(k)) set.delete(k); else set.add(k);
    saveCookSet('brandel-cook-steps:' + id, set);
    const card = el.closest('.cook-step');
    if (card) card.classList.toggle('done', set.has(k));
    return;
  }
  if (act === 'timer-open') {
    cookPickerStep = parseInt(el.dataset.step, 10);
    repaintCookZone(el.dataset.step);
    return;
  }
  if (act === 'timer-close') {
    cookPickerStep = null;
    repaintCookZone(el.dataset.step);
    return;
  }
  if (act === 'timer-start') {
    startCookTimer(parseInt(el.dataset.step, 10), parseInt(el.dataset.secs, 10));
    return;
  }
  if (act === 'timer-custom') {
    const step = parseInt(el.dataset.step, 10);
    const zone = el.closest('[data-timer-zone]');
    const inp = zone ? zone.querySelector('.cook-custom-min') : null;
    const mins = inp ? parseInt(inp.value, 10) : NaN;
    if (!mins || mins < 1) { toast('Enter minutes first'); return; }
    startCookTimer(step, Math.min(mins, 720) * 60);
    return;
  }
  if (act === 'timer-cancel' || act === 'timer-dismiss') {
    const key = el.dataset.key;
    const timers = loadCookTimers();
    delete timers[key];
    cookAlerted.delete(key);
    saveCookTimers();
    if (act === 'timer-dismiss') document.title = '🍳 ' + cookCurrentTitle + ' — Brandel Family Recipes';
    repaintCookZone(key.slice(id.length + 1));
    paintCookSummary();
    return;
  }
  if (act === 'timer-jump') {
    const card = document.querySelector('[data-step-idx="' + el.dataset.step + '"]');
    if (card && card.scrollIntoView) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return;
  }
}
function onCookKey(e) {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const el = e.target.closest('[data-cook-act="ing"], [data-cook-act="step"]');
  if (!el || !cookCurrentId) return;
  e.preventDefault();
  onCookAction({ target: el });
}
function wireCookMode() {
  if (cookWired) return;
  cookWired = true;
  document.addEventListener('click', onCookAction);
  document.addEventListener('keydown', onCookKey);
}

// Scaled quantity/item text for cooking mode (same rules as the recipe
// page's applyScale: fractions for US units, pluralized units/nouns).
function cookQtyText(item, f) {
  const baseQty = item.qty || '', unit = item.unit || '';
  if (!baseQty) return unit;
  const scaled = scaleQty(baseQty, unit, f);
  if (!scaled) return [baseQty, unit].filter(Boolean).join(' ');
  if (!/\d/.test(scaled)) return scaled;
  const dispUnit = pluralizeScaledUnit(unit, scaled);
  return dispUnit ? scaled + ' ' + dispUnit : scaled;
}
function cookItemText(item, f) {
  const baseItem = item.item || '';
  if (!baseItem || item.unit) return baseItem;
  const parsed = parseQty(item.qty || '');
  let n = null;
  if (typeof parsed === 'number') n = parsed * f;
  else if (Array.isArray(parsed)) n = parsed[1] * f;
  if (n === null) return baseItem;
  return pluralize(baseItem, n);
}

function renderCookMode(app, r, factor) {
  wireCookMode();
  startCookTick();
  cookCurrentId = r.id;
  cookCurrentTitle = r.title;
  cookPickerStep = null;
  document.title = '🍳 ' + r.title + ' — Brandel Family Recipes';
  // Keep the screen awake while cooking (best effort; not all browsers allow it).
  try {
    if (navigator.wakeLock && navigator.wakeLock.request) {
      navigator.wakeLock.request('screen').then(l => { cookWakeLock = l; }).catch(() => {});
    }
  } catch (e) {}
  const f = factor || 1;
  const checkedIng = loadCookSet('brandel-cook-checked:' + r.id);
  const checkedSteps = loadCookSet('brandel-cook-steps:' + r.id);
  let ingTotal = 0;
  const ingHTML = (r.ingredients || []).map((s, si) =>
    (s.section ? '<h3 class="cook-ing-sec">' + esc(s.section) + '</h3>' : '') +
    '<ul class="cook-ing-list">' + (s.items || []).map((i, ii) => {
      ingTotal++;
      const k = si + ':' + ii;
      const done = checkedIng.has(k);
      return '<li class="cook-ing-row' + (done ? ' done' : '') + '" data-cook-act="ing" data-ing="' + k + '" role="checkbox" aria-checked="' + (done ? 'true' : 'false') + '" tabindex="0">' +
        '<span class="cook-box">✓</span>' +
        '<span class="cook-ing-qty">' + esc(cookQtyText(i, f)) + '</span>' +
        '<span class="cook-ing-item">' + esc(cookItemText(i, f)) + (i.prep ? ' <em class="cook-prep">' + esc(i.prep) + '</em>' : '') + '</span>' +
        (i.optional ? ' <em class="opt-tag">optional</em>' : '') + '</li>';
    }).join('') + '</ul>'
  ).join('');
  // Only steps that mention a time get a timer (Avi's request, 2026-11-12).
  const stepsHTML = (r.instructions || []).map((s, i) => {
    const suggest = parseStepTime(s);
    return '<li class="cook-step' + (checkedSteps.has(String(i)) ? ' done' : '') + '" data-step-idx="' + i + '">' +
      '<div class="cook-step-top"><span class="cook-step-num">' + (i + 1) + '</span>' +
      '<p class="cook-step-text" data-cook-act="step" data-step="' + i + '" tabindex="0">' + esc(s) + '</p></div>' +
      (suggest
        ? '<div class="cook-timer-zone" data-timer-zone="' + esc(r.id) + '" data-step="' + i + '" data-suggest="' + suggest + '"></div>'
        : '') + '</li>';
  }).join('');

  app.innerHTML =
    '<div class="cook-mode">' +
      '<div class="cook-head no-print">' +
        '<button class="btn secondary" id="cook-back" type="button">← Back to recipe</button>' +
        '<button class="btn secondary" id="cook-reset" type="button">Reset</button>' +
      '</div>' +
      '<h1 class="cook-title">' + esc(r.title) + '</h1>' +
      '<p class="cook-hint muted">Tap an ingredient when you\'ve used it. Tap a step to mark it done. Steps that mention a time have a timer — it keeps running even if you leave this view.</p>' +
      '<div class="cook-summary empty" id="cook-summary"></div>' +
      '<h2 class="cook-sec-title">Ingredients <span class="cook-count-label" id="cook-ing-count" data-total="' + ingTotal + '"></span></h2>' +
      ingHTML +
      '<h2 class="cook-sec-title">Instructions</h2>' +
      '<ol class="cook-steps">' + stepsHTML + '</ol>' +
    '</div>';
  updateCookIngCount();
  document.querySelectorAll('[data-timer-zone]').forEach(zone => paintCookTimerZone(zone));
  paintCookSummary();
  $('#cook-back').onclick = () => exitCookMode(app, r.id);
  $('#cook-reset').onclick = () => {
    if (!confirm('Clear all checks, done steps, and timers for this recipe?')) return;
    try {
      sessionStorage.removeItem('brandel-cook-checked:' + r.id);
      sessionStorage.removeItem('brandel-cook-steps:' + r.id);
    } catch (e) {}
    const timers = loadCookTimers();
    Object.keys(timers).forEach(k => {
      if (k.startsWith(r.id + ':')) { delete timers[k]; cookAlerted.delete(k); }
    });
    saveCookTimers();
    document.title = '🍳 ' + r.title + ' — Brandel Family Recipes';
    renderCookMode(app, r, f);
  };
  window.scrollTo(0, 0);
}

function exitCookMode(app, id) {
  try { if (cookWakeLock) { cookWakeLock.release(); cookWakeLock = null; } } catch (e) {}
  cookCurrentId = null;
  cookPickerStep = null;
  renderRecipe(app, id);
}

async function renderRecipe(app, id) {
  const r = await ensureRecipe(id);
  if (!r) {
    app.innerHTML = '<a class="back-link" href="#/recipes">← All recipes</a>' +
      '<div class="empty-state"><h2>Recipe not found</h2></div>';
    return;
  }
  document.title = r.title + ' — Brandel Family Recipes';

  // Scale controls: compute on render, embed originals in data attributes.
  // Never re-parse DOM text (avoids compounding drift). Resets to 1x on navigation.
  // Servings can be a number or a range string like "6-8" — parse once, scale both ends.
  function parseServings(s) {
    if (s == null || s === '') return null;
    if (typeof s === 'number' && isFinite(s)) return { low: s, high: s };
    const m = String(s).match(/^\s*(\d+(?:\.\d+)?)\s*[-\u2013]\s*(\d+(?:\.\d+)?)\s*$/);
    if (m) {
      const low = parseFloat(m[1]), high = parseFloat(m[2]);
      if (isFinite(low) && isFinite(high)) return { low: Math.min(low, high), high: Math.max(low, high) };
      return null;
    }
    const n = parseFloat(s);
    return isFinite(n) ? { low: n, high: n } : null;
  }
  function formatScaledServings(parsed, factor) {
    if (!parsed) return '';
    const low = Math.round(parsed.low * factor);
    const high = Math.round(parsed.high * factor);
    return low === high ? String(low) : low + '-' + high;
  }
  let scaleState = { factor: 1, servings: r.servings || null, parsedServings: parseServings(r.servings) };
  const scaleBarHTML = () => {
    const presets = [0.5, 1, 2, 3];
    const presetBtns = presets.map(p =>
      '<button class="scale-btn' + (scaleState.factor === p ? ' active' : '') + '" data-scale="' + p + '" type="button">' + (p === 1 ? '1x' : p + 'x') + '</button>'
    ).join('');
    let servesHTML = '';
    if (scaleState.parsedServings) {
      const curServings = formatScaledServings(scaleState.parsedServings, scaleState.factor);
      servesHTML = '<span class="scale-serves">Serves <button class="scale-step" data-step="-1" type="button" aria-label="Fewer servings">−</button> <span id="scale-servings-val">' + curServings + '</span> <button class="scale-step" data-step="1" type="button" aria-label="More servings">+</button></span>';
    }
    // Fun UI #11: progress ring showing the scaled-vs-original ratio
    // (0.5x empty → 3x full).
    const ringHTML = '<span class="scale-ring" title="Scaled vs original">' +
      '<svg width="44" height="44" viewBox="0 0 44 44" aria-hidden="true">' +
      '<circle class="ring-bg" cx="22" cy="22" r="18"></circle>' +
      '<circle class="ring-fg" id="scale-ring-fg" cx="22" cy="22" r="18"></circle></svg>' +
      '<span class="scale-ring-label" id="scale-ring-label">1x</span></span>';
    return '<div class="scale-bar no-print">' +
      '<span class="scale-label">Scale:</span> ' + presetBtns + servesHTML + ringHTML +
      '<span class="scale-current" id="scale-current">' +
        (scaleState.factor === 1 ? 'Original recipe' : 'Showing ' + scaleState.factor + 'x' + (scaleState.parsedServings ? ' · ' + formatScaledServings(scaleState.parsedServings, scaleState.factor) + ' servings' : '')) +
      '</span></div>';
  };

  const ingHTML = (r.ingredients || []).map(s =>
    (s.section ? '<h3>' + esc(s.section) + '</h3>' : '') +
    '<ul class="ing-list">' + (s.items || []).map(i =>
      '<li><span class="qty ing-qty" data-base-qty="' + esc(i.qty || '') + '" data-unit="' + esc(i.unit || '') + '">' +
      esc([i.qty, i.unit].filter(Boolean).join(' ')) + '</span> ' +
      '<span class="ing-item" data-base-item="' + esc(i.item || '') + '">' + esc(i.item) + '</span>' +
      (i.optional ? ' <em class="opt-tag">optional</em>' : '') + '</li>'
    ).join('') + '</ul>'
  ).join('');

  const pairHTML = (r.pairings && r.pairings.length)
    ? '<section class="recipe-section"><h2>Pairings</h2><ul class="pairing-list">' +
      r.pairings.map(p => {
        const t = recipeMeta(p.recipe_id);
        return '<li>' + (t
          ? '<a href="#/recipe/' + encodeURIComponent(t.id) + '">' + esc(t.title) + '</a>'
          : esc(p.recipe_id)) + ' — ' + esc(p.note || '') + '</li>';
      }).join('') + '</ul></section>'
    : '';

  const leftoverNote = r.leftover_note ||
    (r.leftover_friendly ? 'Good for leftovers.' : 'Best eaten fresh.');

  // Fun UI #6: star rating (local only).
  const myRating = getRating(id);
  const RATING_MSGS = ['Tap a star', 'Rough night. It happens.', 'Edible, not memorable.',
    'Solid weeknight dinner.', 'Really good — make it again!', 'Hall of fame. Frame this recipe.'];
  const starsHTML = [1, 2, 3, 4, 5].map(v =>
    '<button class="star' + (myRating >= v ? ' on' : '') + '" data-v="' + v + '" type="button" aria-label="' + v + ' star' + (v > 1 ? 's' : '') + '">' +
    '<svg viewBox="0 0 24 24"><path d="M12 2.5l2.9 6 6.6.9-4.8 4.6 1.2 6.5L12 17.4l-5.9 3.1 1.2-6.5L2.5 9.4l6.6-.9z"/></svg></button>'
  ).join('');

  // Fun UI #13: Ingredients / Instructions / Tips as smooth accordions,
  // open by default. The accordion button carries the section title.
  const accOpen = (title, inner) =>
    '<section class="recipe-section acc-item open">' +
      '<button class="acc-q" type="button" aria-expanded="true"><span class="acc-title">' + title + '</span><span class="chev">⌄</span></button>' +
      '<div class="acc-a">' + inner + '</div></section>';
  const tipsHTML = (r.tips && r.tips.length)
    ? accOpen('Tips', '<ul class="tips-list">' + r.tips.map(t =>
        '<li>' + (t.title ? '<strong>' + esc(t.title) + ':</strong> ' : '') + esc(t.text || '') + '</li>'
      ).join('') + '</ul>')
    : '';

  app.innerHTML =
    '<a class="back-link no-print" href="#/recipes">← All recipes</a>' +
    '<article class="recipe-print">' +
      '<div class="recipe-hero">' + bannerHTML(r) + '</div>' +
      '<h1 class="recipe-title">' + esc(r.title) + '</h1>' +
      badgesHTML(r) +
      (r.needs_kosher_review
        ? '<div class="kosher-alert"><strong>⚠️ Potential kosher issues — review needed.</strong>' +
          (r.kosher_review_notes ? '<br>' + esc(r.kosher_review_notes) : '') + '</div>'
        : '') +
      '<div class="recipe-meta">' +
        '<span>Prep <strong>' + esc(fmtTime(r.prep_minutes)) + '</strong></span>' +
        '<span>Cook <strong>' + esc(fmtTime(r.cook_minutes)) + '</strong></span>' +
        '<span>Total <strong>' + esc(fmtTime(totalTime(r))) + '</strong></span>' +
        '<span>Serves <strong id="header-servings-val">' + esc(r.servings || '—') + '</strong></span>' +
      '</div>' +
      '<section class="recipe-section rating-section no-print"><h2>Your rating</h2>' +
        '<div class="stars" id="stars" role="radiogroup" aria-label="Rate this recipe">' + starsHTML + '</div>' +
        '<div class="rating-msg" id="rating-msg">' + esc(RATING_MSGS[myRating] || RATING_MSGS[0]) + '</div></section>' +
      accOpen('Ingredients', scaleBarHTML() + ingHTML) +
      accOpen('Instructions', '<ol class="steps">' +
        (r.instructions || []).map(s => '<li>' + esc(s) + '</li>').join('') +
      '</ol>' +
      '<div class="cook-start-wrap"><button class="btn" id="cook-btn" type="button">🍳 Start cooking</button></div>') +
      tipsHTML +
      pairHTML +
      '<section class="recipe-section"><h2>Leftovers</h2>' +
        '<div class="leftover-box ' + (r.leftover_friendly ? 'yes' : 'no') + '">' +
          (r.leftover_friendly ? '✓ ' : '✗ ') + esc(leftoverNote) +
        '</div></section>' +
      ((r.notes || r.source)
        ? '<p class="source-line">' + esc([r.notes, r.source].filter(Boolean).join(' — ')) + '</p>'
        : '') +
      '<div class="actions no-print">' +
        '<button class="btn" id="plan-btn" type="button">+ Add to planner</button>' +
        '<button class="btn secondary" id="fav-page-btn" type="button">' + (isFavorite(id) ? '♥ Favorited' : '♡ Favorite') + '</button>' +
        '<button class="btn secondary" id="noah-btn" type="button">' + (r.noahs_favorite ? '★ Noah\'s favorite' : '☆ Noah\'s favorite') + '</button>' +
        '<a class="btn secondary" href="#/edit/' + encodeURIComponent(r.id) + '">Edit</a>' +
        (pdfUrl(r) ? '<a class="btn" href="' + esc(pdfUrl(r)) + '" target="_blank" rel="noopener">View PDF</a>' : '') +
        '<button class="btn secondary" id="share-btn" type="button">Share</button>' +
        '<button class="btn' + (pdfUrl(r) ? ' secondary' : '') + '" id="print-btn" type="button">Print / PDF</button>' +
      '</div>' +
      '<div class="danger-zone no-print">' +
        '<a class="btn danger-outline" href="#/delete/' + encodeURIComponent(r.id) + '">Delete recipe</a>' +
      '</div>' +
    '</article>';

  $('#share-btn').onclick = () => shareRecipe(r);
  $('#print-btn').onclick = () => window.print();

  // Cooking mode: big-touch view with checkable ingredients, done steps,
  // and per-step timers. Carries the current scale factor along.
  const cookBtn = $('#cook-btn');
  if (cookBtn) cookBtn.addEventListener('click', () => renderCookMode(app, r, scaleState.factor));

  // Fun UI #14: "Add to planner" opens the slide-up bottom sheet.
  const planBtn = $('#plan-btn');
  if (planBtn) planBtn.addEventListener('click', () => openPlanSheet(r.id, r.title));

  // Fun UI #2: favorite button on the recipe page.
  const favPageBtn = $('#fav-page-btn');
  if (favPageBtn) favPageBtn.addEventListener('click', () => {
    const on = toggleFavorite(r.id, null);
    favPageBtn.textContent = on ? '♥ Favorited' : '♡ Favorite';
  });

  // Noah's favorite button — shared flag saved on the recipe via the bridge.
  const noahBtn = $('#noah-btn');
  if (noahBtn) noahBtn.addEventListener('click', async () => {
    noahBtn.disabled = true;
    noahBtn.textContent = 'Saving…';
    try {
      const on = await toggleNoahsFavorite(r.id);
      noahBtn.textContent = on ? '★ Noah\'s favorite' : '☆ Noah\'s favorite';
      toast(on ? 'Added to Noah\'s favorites ⭐' : 'Removed from Noah\'s favorites');
      if (on) {
        const rect = noahBtn.getBoundingClientRect();
        burstConfetti(rect.left + rect.width / 2, rect.top, 40);
      }
    } catch (e) {
      noahBtn.textContent = r.noahs_favorite ? '★ Noah\'s favorite' : '☆ Noah\'s favorite';
      toast('Save failed: ' + e.message);
    } finally {
      noahBtn.disabled = false;
    }
  });

  // Fun UI #6: star rating wiring (hover preview, click to save, 5★ = confetti).
  const starBtns = [...app.querySelectorAll('.star')];
  const ratingMsgEl = $('#rating-msg');
  let liveRating = myRating;
  const paintStars = n => starBtns.forEach((s, i) => s.classList.toggle('on', i < n));
  starBtns.forEach(s => {
    const v = parseInt(s.dataset.v, 10);
    s.addEventListener('mouseenter', () => paintStars(v));
    s.addEventListener('click', () => {
      setRating(id, v);
      liveRating = v;
      paintStars(v);
      if (ratingMsgEl) ratingMsgEl.textContent = RATING_MSGS[v];
      toast(RATING_MSGS[v]);
      if (v === 5) {
        const rect = s.getBoundingClientRect();
        burstConfetti(rect.left + rect.width / 2, rect.top, 50);
      }
    });
  });
  const starsWrap = $('#stars');
  if (starsWrap) starsWrap.addEventListener('mouseleave', () => paintStars(liveRating));

  // Fun UI #13: accordion wiring (open by default; heights measured live).
  app.querySelectorAll('.acc-item').forEach(item => {
    const q = item.querySelector('.acc-q'), a = item.querySelector('.acc-a');
    if (!q || !a) return;
    if (item.classList.contains('open')) a.style.maxHeight = a.scrollHeight + 'px';
    q.addEventListener('click', () => {
      const open = item.classList.toggle('open');
      q.setAttribute('aria-expanded', open ? 'true' : 'false');
      a.style.maxHeight = open ? a.scrollHeight + 'px' : '0px';
    });
  });

  // Scale controls: recompute all quantities from data-base-qty on every change.
  // Store targetServings (not rounded factor) to avoid precision loss.
  const applyScale = () => {
    const f = scaleState.factor;
    app.querySelectorAll('.ing-qty').forEach(el => {
      const baseQty = el.dataset.baseQty || '';
      const unit = el.dataset.unit || '';
      // Empty qty: preserve unit if present (e.g. "salt" with unit "" stays empty,
      // but a unit-only entry like "pinch" keeps its unit).
      if (!baseQty) { el.textContent = unit; return; }
      const scaled = scaleQty(baseQty, unit, f);
      // If scaleQty returns empty/unparseable, fall back to original text.
      if (!scaled) { el.textContent = [baseQty, unit].filter(Boolean).join(' '); return; }
      // Non-numeric results ("a pinch", "to taste") need no unit appended.
      const isTextual = !/\d/.test(scaled);
      if (isTextual) { el.textContent = scaled; return; }
      const dispUnit = pluralizeScaledUnit(unit, scaled);
      el.textContent = dispUnit ? scaled + ' ' + dispUnit : scaled;
    });
    // Bare count nouns: pluralize item name when unit is empty and qty > 1.
    // "2 red onion" → "2 red onions". Uses existing pluralize() (handles uncountables).
    app.querySelectorAll('.ing-item').forEach(el => {
      const baseItem = el.dataset.baseItem || '';
      const qtyEl = el.parentElement ? el.parentElement.querySelector('.ing-qty') : null;
      const baseQty = qtyEl ? (qtyEl.dataset.baseQty || '') : '';
      const unit = qtyEl ? (qtyEl.dataset.unit || '') : '';
      if (!baseItem || unit) { el.textContent = baseItem; return; }
      const parsed = parseQty(baseQty);
      let scaledNum = null;
      if (typeof parsed === 'number') scaledNum = parsed * f;
      else if (Array.isArray(parsed)) scaledNum = parsed[1] * f;
      if (scaledNum === null) { el.textContent = baseItem; return; }
      el.textContent = pluralize(baseItem, scaledNum);
    });
    // Update scale bar UI (scoped to app, not global $).
    app.querySelectorAll('.scale-btn').forEach(b => {
      b.classList.toggle('active', parseFloat(b.dataset.scale) === f);
    });
    const curEl = app.querySelector('#scale-current');
    if (curEl) {
      // Display factor rounded to 2 decimals (calculation uses full precision).
      const dispFactor = Math.round(f * 100) / 100;
      curEl.textContent = f === 1 ? 'Original recipe' :
        'Showing ' + dispFactor + 'x' + (scaleState.parsedServings ? ' · ' + formatScaledServings(scaleState.parsedServings, f) + ' servings' : '');
    }
    const servVal = app.querySelector('#scale-servings-val');
    const headerServVal = app.querySelector('#header-servings-val');
    if (scaleState.parsedServings) {
      const scaledServings = formatScaledServings(scaleState.parsedServings, f);
      if (servVal) {
        if (servVal.textContent !== scaledServings) {
          servVal.textContent = scaledServings;
          // Fun UI #11: the servings number springs when it changes.
          if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches && servVal.animate) {
            servVal.animate([{ transform: 'scale(1.25)' }, { transform: 'scale(1)' }], { duration: 220, easing: 'ease-out' });
          }
        }
      }
      if (headerServVal) headerServVal.textContent = scaledServings;
    }
    // Fun UI #11: progress ring — scaled-vs-original ratio (0.5x → 3x).
    const ringFg = app.querySelector('#scale-ring-fg');
    const ringLabel = app.querySelector('#scale-ring-label');
    if (ringFg && ringLabel) {
      const CIRC = 2 * Math.PI * 18;
      const frac = Math.min(1, Math.max(0, (f - 0.5) / 2.5));
      ringFg.style.strokeDasharray = CIRC;
      ringFg.style.strokeDashoffset = CIRC * (1 - frac);
      ringLabel.textContent = (Math.round(f * 100) / 100) + 'x';
    }
    // Fun UI #13: re-measure open accordions — scaled quantities can
    // reflow the ingredient list, and the accordion height is explicit.
    app.querySelectorAll('.acc-item.open .acc-a').forEach(a => {
      a.style.maxHeight = a.scrollHeight + 'px';
    });
  };
  app.querySelectorAll('[data-scale]').forEach(btn => {
    btn.addEventListener('click', () => {
      scaleState.factor = parseFloat(btn.dataset.scale);
      applyScale();
    });
  });
  app.querySelectorAll('[data-step]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (!scaleState.parsedServings) return;
      const step = parseInt(btn.dataset.step, 10);
      if (isNaN(step)) return;
      // For ranges, step from the midpoint.
      const baseMid = (scaleState.parsedServings.low + scaleState.parsedServings.high) / 2;
      const curServings = Math.round(baseMid * scaleState.factor);
      const newServings = Math.max(1, curServings + step);
      // Compute factor from target servings — no rounding, no precision loss.
      scaleState.factor = newServings / baseMid;
      applyScale();
    });
  });
  // Normalize initial render (e.g. "1 cups" in stored data → "1 cup").
  applyScale();
}

/* PDF URL for a recipe: explicit r.pdf wins; otherwise every complete recipe
   (has ingredients) has a Recipe Press PDF at pdfs/<id>.pdf by convention.
   The ?v= busts phone/service-worker caches when PDFs are re-pressed
   (2026-12-14 logo re-press; bump this whenever all PDFs change). */
const PDF_VERSION = '20261214';
function pdfUrl(r) {
  if (r.pdf) return r.pdf + '?v=' + PDF_VERSION;
  if (r.id && r.ingredients && r.ingredients.length) return 'pdfs/' + r.id + '.pdf?v=' + PDF_VERSION;
  return null;
}

async function shareRecipe(r) {
  const url = location.href; // includes #/recipe/<id>; no login gate, so links work for everyone
  // When the recipe has a pre-generated PDF, share the file itself.
  const pu = pdfUrl(r);
  if (pu) {
    try {
      const res = await fetch(pu);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const blob = await res.blob();
      const name = String(pu).split('/').pop().split('?')[0] || 'recipe.pdf';
      const file = new File([blob], name, { type: blob.type || 'application/pdf' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: r.title, text: r.title + ' — Brandel Family Recipes' });
        return;
      }
      // No file sharing: download the PDF so it can be shared from the Files app.
      const a = document.createElement('a');
      a.href = URL.createObjectURL(file);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 5000);
      toast('PDF downloaded — share it from your files.');
      return;
    } catch (e) {
      console.warn('PDF share failed, falling back to link share.', e);
    }
  }
  // No PDF (or PDF path failed): the link share / clipboard behavior.
  const data = { title: r.title, text: r.title + ' — Brandel Family Recipes', url };
  if (navigator.share) {
    try { await navigator.share(data); } catch (e) { /* user dismissed */ }
  } else if (navigator.clipboard && navigator.clipboard.writeText) {
    try {
      await navigator.clipboard.writeText(url);
      toast('Link copied to clipboard.');
    } catch (e) { prompt('Copy this link:', url); }
  } else {
    prompt('Copy this link:', url);
  }
}

/* ---------------- Edit form ---------------- */
function blankRecipe() {
  return {
    id: '', title: '', kosher_status: 'pareve', kosher_for_passover: false,
    categories: [], prep_minutes: 0, cook_minutes: 0, servings: '',
    ingredients: [{ section: '', items: [{ qty: '', unit: '', item: '' }] }],
    instructions: [''], pairings: [], tags: [], tags_need_review: false,
    leftover_friendly: false, leftover_note: '', banner_image: '', pdf: null,
    notes: '', source: ''
  };
}

function normalizeDraft(d) {
  d.ingredients = d.ingredients || [];
  d.instructions = d.instructions || [];
  d.pairings = d.pairings || [];
  d.tags = d.tags || [];
  d.categories = d.categories || [];
  d.pdf = d.pdf || null;
  d.banner_image = d.banner_image || '';
  return d;
}

/* Shared recipe form: used by Edit and by Add. Values come from r. */
function recipeFormHTML(r, cancelHref) {
  return (
    '<form class="edit-form no-print" id="edit-form" onsubmit="return false">' +
      '<div class="field"><label for="e-title">Title</label>' +
        '<input type="text" id="e-title" value="' + esc(r.title) + '"></div>' +
      '<div class="form-row">' +
        '<div class="field"><label for="e-kosher">Kosher status</label><select id="e-kosher">' +
          ['meat', 'dairy', 'pareve'].map(k =>
            '<option value="' + k + '"' + (r.kosher_status === k ? ' selected' : '') + '>' +
            k[0].toUpperCase() + k.slice(1) + '</option>').join('') +
        '</select></div>' +
        '<div class="field"><label for="e-prep">Prep (min)</label>' +
          '<input type="number" id="e-prep" min="0" value="' + esc(r.prep_minutes || 0) + '"></div>' +
        '<div class="field"><label for="e-cook">Cook (min)</label>' +
          '<input type="number" id="e-cook" min="0" value="' + esc(r.cook_minutes || 0) + '"></div>' +
        '<div class="field"><label for="e-serv">Servings</label>' +
          '<input type="text" id="e-serv" value="' + esc(r.servings || '') + '"></div>' +
      '</div>' +
      '<div class="field"><label>Kosher flags</label><div class="checks">' +
        '<label><input type="checkbox" id="e-kfp"' + (r.kosher_for_passover ? ' checked' : '') + '> Kosher for Passover</label>' +
        '<label><input type="checkbox" id="e-left"' + (r.leftover_friendly ? ' checked' : '') + '> Good leftovers</label>' +
        '<label><input type="checkbox" id="e-kosher-review"' + (r.needs_kosher_review ? ' checked' : '') + '> Needs kosher review</label>' +
      '</div>' +
      '<div class="field" id="e-kosher-notes-wrap" style="margin-top:.5rem;' + (r.needs_kosher_review ? '' : 'display:none') + '">' +
        '<label for="e-kosher-notes">Kosher review notes</label>' +
        '<input type="text" id="e-kosher-notes" value="' + esc(r.kosher_review_notes || '') + '" placeholder="What needs checking?">' +
      '</div></div>' +
      '<div class="field"><label>Categories</label><div class="checks">' +
        KNOWN_CATEGORIES.map(c =>
          '<label><input type="checkbox" class="e-cat" value="' + c + '"' +
          ((r.categories || []).includes(c) ? ' checked' : '') + '> ' + c + '</label>').join('') +
      '</div></div>' +
      '<div class="field"><label for="e-tags">Tags (comma-separated)</label>' +
        '<input type="text" id="e-tags" value="' + esc((r.tags || []).join(', ')) + '"></div>' +
      '<div class="field"><label for="e-banner">Banner image path (blank = automatic title card)</label>' +
        '<input type="text" id="e-banner" value="' + esc(r.banner_image || '') + '" placeholder="assets/images/my-photo.jpg"></div>' +
      '<div class="field"><label for="e-photo">Photo &mdash; pick from your phone or computer</label>' +
        '<input type="file" id="e-photo" accept="image/*">' +
        '<div class="form-hint">Optional. Uploads with the recipe and becomes its banner.</div></div>' +
      '<div class="field"><label for="e-pdf">PDF file path (blank = none)</label>' +
        '<input type="text" id="e-pdf" value="' + esc(r.pdf || '') + '" placeholder="pdfs/my-recipe.pdf"></div>' +
      '<div class="field"><label for="e-leftnote">Leftovers note</label>' +
        '<input type="text" id="e-leftnote" value="' + esc(r.leftover_note || '') + '"></div>' +
      '<div class="field"><label>Ingredients</label><div id="ing-editor"></div>' +
        '<button class="link-btn" id="ing-add-sec" type="button">+ Add section</button></div>' +
      '<div class="field"><label>Instructions</label><div id="steps-editor"></div>' +
        '<button class="link-btn" id="step-add" type="button">+ Add step</button></div>' +
      '<div class="field"><label>Pairings</label><div id="pair-editor"></div>' +
        '<button class="link-btn" id="pair-add" type="button">+ Add pairing</button></div>' +
      '<div class="field"><label for="e-notes">Notes</label>' +
        '<textarea id="e-notes">' + esc(r.notes || '') + '</textarea></div>' +
      '<div class="field"><label for="e-source">Source</label>' +
        '<input type="text" id="e-source" value="' + esc(r.source || '') + '"></div>' +
      '<div class="form-status" id="edit-status"></div>' +
      '<div class="field"><label for="edit-reasoning">Why did you change this? <span style="font-weight:400;color:#8a7a68">(optional, saved to change history)</span></label>' +
        '<input type="text" id="edit-reasoning" maxlength="240" placeholder="e.g. Fixed the salt amount after making it"></div>' +
      '<div class="actions" style="margin-bottom:0">' +
        '<button class="btn" id="edit-save" type="button">Save recipe</button>' +
        '<a class="btn secondary" href="' + cancelHref + '">Cancel</a>' +
      '</div>' +
      historyHTML(r.history) +
    '</form>'
  );
}

/* Collapsible change history section for the edit page. */
function historyHTML(history) {
  const h = Array.isArray(history) ? [...history].reverse() : [];
  let inner;
  if (!h.length) {
    inner = '<p style="color:#8a7a68;font-size:.9em">No recorded changes yet.</p>';
  } else {
    inner = h.map(e => {
      const when = e.ts ? new Date(e.ts).toLocaleString() : '';
      const changes = Array.isArray(e.changes) ? e.changes.map(c => {
        if (typeof c === 'string') return '<li>' + esc(c) + '</li>';
        if (c && typeof c === 'object') {
          const from = c.from == null ? '—' : esc(String(c.from));
          const to = c.to == null ? '—' : esc(String(c.to));
          return '<li><strong>' + esc(c.field || '?') + ':</strong> ' + from + ' → ' + to + '</li>';
        }
        return '';
      }).join('') : '';
      return '<div style="margin-bottom:.75rem;padding-bottom:.75rem;border-bottom:1px solid #eee">' +
        '<div style="font-size:.85em;color:#8a7a68">' + esc(e.action || 'edit') + ' · ' + esc(e.actor || '') + ' · ' + esc(when) + '</div>' +
        (e.reasoning ? '<div style="font-style:italic;margin:.25rem 0">"' + esc(e.reasoning) + '"</div>' : '') +
        (changes ? '<ul style="margin:.25rem 0;padding-left:1.25rem;font-size:.9em">' + changes + '</ul>' : '') +
      '</div>';
    }).join('');
  }
  return '<details style="margin-top:1.5rem;border:1px solid #e0d5c1;border-radius:8px;padding:.75rem 1rem">' +
    '<summary style="cursor:pointer;font-weight:600">Change history (' + h.length + ')</summary>' +
    '<div style="margin-top:.75rem">' + inner + '</div></details>';
}

/* ---------------- Delete recipe ----------------
   Two-step: #/delete/<id> shows a confirmation page (never a bare
   confirm dialog). Confirm deletes the JSON + PDF via the bridge
   and removes the ID from the index, then returns to the list. */
async function renderDelete(app, id) {
  const r = await ensureRecipe(id);
  if (!r) {
    app.innerHTML = '<a class="back-link" href="#/">← All recipes</a>' +
      '<div class="empty-state"><h2>Recipe not found</h2><p>It may have already been deleted.</p></div>';
    return;
  }
  document.title = 'Delete ' + r.title + ' — Brandel Family Recipes';
  let busy = false;
  let err = '';
  const draw = () => {
    app.innerHTML =
      '<a class="back-link" href="#/recipe/' + encodeURIComponent(r.id) + '">← Back to recipe</a>' +
      '<div class="delete-confirm">' +
        '<h1 class="recipe-title">Delete recipe?</h1>' +
        '<p class="delete-name">"' + esc(r.title) + '"</p>' +
        '<p class="delete-warn">This will permanently remove the recipe, its photo PDF, and its entry from the recipe list. <strong>This can\'t be undone.</strong></p>' +
        (err ? '<p class="form-error">' + esc(err) + '</p>' : '') +
        '<div class="delete-actions">' +
          '<a class="btn secondary" href="#/recipe/' + encodeURIComponent(r.id) + '">Cancel</a>' +
          '<button class="btn danger" id="delete-confirm-btn" type="button"' + (busy ? ' disabled' : '') + '>' +
            (busy ? 'Deleting…' : 'Yes, delete it') + '</button>' +
        '</div>' +
      '</div>';
    $('#delete-confirm-btn').onclick = onConfirm;
  };
  const onConfirm = async () => {
    if (busy) return;
    busy = true; err = ''; draw();
    try {
      // Delete the recipe JSON and its PDF (PDF may not exist — bridge treats that as ok).
      await bridgeDelete('data/recipes/' + r.id + '.json', 'Delete recipe ' + r.id + ' via site');
      await bridgeDelete('pdfs/' + r.id + '.pdf', 'Delete PDF for ' + r.id + ' via site');
      // Remove from the index.
      const idxRes = await fetch(BRIDGE + '/read?path=' + encodeURIComponent('data/recipes/index.json'));
      if (!idxRes.ok) throw new Error('could not read recipe index');
      const idx = await idxRes.json();
      const ids = Array.isArray(idx.content) ? idx.content : JSON.parse(idx.content);
      const next = ids.filter(x => x !== r.id);
      await bridgeSave('data/recipes/index.json', JSON.stringify(next, null, 2) + '\n',
        'Remove ' + r.id + ' from recipe index via site');
      // Remove from meta.json too (drives list/search/filter).
      try {
        const metaRes = await fetch(BRIDGE + '/read?path=' + encodeURIComponent('data/recipes/meta.json'));
        if (metaRes.ok) {
          const metaJson = await metaRes.json();
          const meta = JSON.parse(metaJson.content);
          if (Array.isArray(meta)) {
            const nextMeta = meta.filter(m => m.id !== r.id);
            await bridgeSave('data/recipes/meta.json', JSON.stringify(nextMeta),
              'Remove ' + r.id + ' from meta via site');
          }
        }
      } catch (e) { console.warn('meta.json cleanup failed', e); }
      // Update local state so the list reflects the deletion immediately.
      delete byId[r.id];
      delete metaById[r.id];
      const ri = recipes.findIndex(m => m.id === r.id);
      if (ri >= 0) recipes.splice(ri, 1);
      // Log the deletion in Recent submissions.
      try {
        const entryId = 'delete-' + Date.now().toString(36);
        const entry = {
          id: entryId, type: 'delete', edit_target: r.id,
          text: null, url: null, image: null, note: 'Deleted via site: ' + r.title,
          status: 'done', created_at: new Date().toISOString(),
          recipe_id: null, fail_reason: null
        };
        await bridgeSave('data/inbox/' + entryId + '.json', JSON.stringify(entry, null, 2),
          'Delete log: ' + r.title);
        const inboxRes = await fetch(BRIDGE + '/read?path=' + encodeURIComponent('data/inbox/index.json'));
        let inboxIdx = [];
        if (inboxRes.ok) {
          const inboxJson = await inboxRes.json();
          inboxIdx = JSON.parse(inboxJson.content);
        }
        inboxIdx.push({ id: entryId, status: 'done', type: 'delete',
          edit_target: r.id, created_at: entry.created_at });
        await bridgeSave('data/inbox/index.json', JSON.stringify(inboxIdx, null, 2),
          'Delete log index: ' + entryId);
      } catch (e) { console.warn('delete log failed', e); }
      location.hash = '#/recipes';
    } catch (e) {
      busy = false;
      err = 'Delete failed: ' + (e.message || e);
      draw();
    }
  };
  draw();
}

function renderEdit(app, id) {
  const r = byId[id];
  if (!r) {
    app.innerHTML = '<a class="back-link" href="#/">← All recipes</a>' +
      '<div class="empty-state"><h2>Recipe not found</h2></div>';
    return;
  }
  editDraft = normalizeDraft(JSON.parse(JSON.stringify(r))); // working copy
  currentEditSha = null;
  // Fetch the live SHA for optimistic concurrency (409 on stale save).
  fetch(BRIDGE + '/read?path=' + encodeURIComponent('data/recipes/' + id + '.json'))
    .then(res => res.ok ? res.json() : null)
    .then(data => { if (data && data.sha) currentEditSha = data.sha; })
    .catch(() => {});
  document.title = 'Edit: ' + r.title + ' — Brandel Family Recipes';
  app.innerHTML =
    '<a class="back-link no-print" href="#/recipe/' + encodeURIComponent(id) + '">← Back to recipe</a>' +
    '<h1 class="recipe-title">Edit recipe</h1>' +
    '<div class="field ai-edit-box" style="background:#f8f6f1;border:1px solid #e0d5c1;border-radius:12px;padding:1rem;margin-bottom:1.5rem">' +
      '<label for="ai-edit-request" style="font-weight:600;display:block;margin-bottom:.5rem">🤖 Describe changes in plain words</label>' +
      '<textarea id="ai-edit-request" rows="3" style="width:100%;box-sizing:border-box" ' +
        'placeholder="e.g. Double the servings, make it dairy, and use a better photo"></textarea>' +
      '<button class="btn" id="ai-edit-submit" type="button" style="margin-top:.5rem">Submit for AI edit</button>' +
      '<div class="form-hint">Takes up to 30 minutes — the checker processes it and updates the recipe. ' +
        'Shows in Recent submissions as an edit request.</div>' +
      '<div id="ai-edit-status" class="form-status"></div>' +
    '</div>' +
    recipeFormHTML(r, '#/recipe/' + encodeURIComponent(id));
  wireRecipeForm(() => saveRecipe(id));
  wireAiEdit(id);
}

async function wireAiEdit(recipeId) {
  const btn = $('#ai-edit-submit');
  if (!btn) return;
  btn.onclick = async () => {
    const text = $('#ai-edit-request').value.trim();
    const st = $('#ai-edit-status');
    if (!text) {
      st.className = 'form-status error';
      st.textContent = 'Describe the changes first.';
      return;
    }
    st.className = 'form-status';
    st.textContent = 'Submitting…';
    btn.disabled = true;
    try {
      const entryId = 'inbox-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
      const entry = {
        id: entryId,
        type: 'edit',
        edit_target: recipeId,
        text: text,
        url: null,
        image: null,
        note: null,
        status: 'pending',
        created_at: new Date().toISOString(),
        recipe_id: null,
        fail_reason: null
      };
      // Upload via the bridge (same as submissions)
      await ghPut('data/inbox/' + entryId + '.json', JSON.stringify(entry, null, 2),
        'Edit request: ' + recipeId);
      // Update the inbox index — include the request text inline so the
      // log can show it without fetching each entry file.
      const idxRes = await fetch('data/inbox/index.json?v=' + Date.now());
      let idx = idxRes.ok ? await idxRes.json() : [];
      idx.push({ id: entryId, status: 'pending', type: 'edit', edit_target: recipeId,
        created_at: entry.created_at, text: text.slice(0, 140) });
      await ghPut('data/inbox/index.json', JSON.stringify(idx, null, 2),
        'Edit request index: ' + entryId);
      st.className = 'form-status ok';
      st.textContent = 'Submitted — check Recent submissions for progress (up to 30 min).';
      $('#ai-edit-request').value = '';
    } catch (e) {
      st.className = 'form-status error';
      st.textContent = 'Could not submit: ' + (e.message || e);
    }
    btn.disabled = false;
  };
}

function renderAdd(app) {
  editDraft = blankRecipe();
  document.title = 'Add recipe — Brandel Family Recipes';
  app.innerHTML =
    '<a class="back-link no-print" href="#/">← All recipes</a>' +
    '<h1 class="recipe-title">Add recipe</h1>' +
    recipeFormHTML(editDraft, '#/');
  wireRecipeForm(saveNewRecipe);
}

function wireRecipeForm(onSave) {
  drawIngEditor();
  drawStepsEditor();
  drawPairEditor();
  // Toggle kosher review notes visibility
  const krCb = $('#e-kosher-review'), krWrap = $('#e-kosher-notes-wrap');
  if (krCb && krWrap) krCb.addEventListener('change', () => {
    krWrap.style.display = krCb.checked ? '' : 'none';
  });
  $('#ing-add-sec').onclick = () => {
    editDraft.ingredients.push({ section: '', items: [{ qty: '', unit: '', item: '', prep: '' }] });
    drawIngEditor();
  };
  $('#step-add').onclick = () => { editDraft.instructions.push(''); drawStepsEditor(); };
  $('#pair-add').onclick = () => { editDraft.pairings.push({ recipe_id: '', note: '' }); drawPairEditor(); };
  $('#edit-save').onclick = onSave;
}

/* Read every e-* field into d; drop empties so the JSON stays clean. */
function collectRecipeForm(d) {
  d.title = $('#e-title').value.trim();
  d.kosher_status = $('#e-kosher').value;
  d.prep_minutes = Math.max(0, parseInt($('#e-prep').value, 10) || 0);
  d.cook_minutes = Math.max(0, parseInt($('#e-cook').value, 10) || 0);
  d.servings = $('#e-serv').value.trim();
  d.kosher_for_passover = $('#e-kfp').checked;
  d.leftover_friendly = $('#e-left').checked;
  d.needs_kosher_review = $('#e-kosher-review') ? $('#e-kosher-review').checked : false;
  d.kosher_review_notes = $('#e-kosher-notes') ? $('#e-kosher-notes').value.trim() : '';
  d.categories = [...document.querySelectorAll('.e-cat')].filter(c => c.checked).map(c => c.value);
  d.tags = $('#e-tags').value.split(',').map(t => t.trim()).filter(Boolean);
  d.banner_image = $('#e-banner').value.trim();
  d.pdf = $('#e-pdf').value.trim() || null;
  d.leftover_note = $('#e-leftnote').value.trim();
  d.notes = $('#e-notes').value.trim();
  d.source = $('#e-source').value.trim();
  // ingredients / instructions / pairings already live in the draft via input sync
  d.ingredients = d.ingredients
    .map(s => ({ section: (s.section || '').trim(), items: s.items.filter(i => (i.item || '').trim()) }))
    .filter(s => s.items.length);
  d.instructions = d.instructions.map(s => (s || '').trim()).filter(Boolean);
  d.pairings = d.pairings.filter(p => p.recipe_id);
}

function slugify(t) {
  return String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'recipe';
}

function readAsDataURL(blob) {
  return new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(fr.result);
    fr.onerror = () => rej(new Error('Could not read that file — it may be corrupt or an unsupported format.'));
    fr.readAsDataURL(blob);
  });
}

function loadImage(src) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = () => rej(new Error('That photo could not be opened as an image — try a JPG or PNG.'));
    img.src = src;
  });
}

/* If a photo was picked, shrink it and upload it, then point banner_image at it. */
async function maybeUploadPhoto(d) {
  const inp = $('#e-photo');
  if (!inp || !inp.files || !inp.files[0]) return;
  let img;
  try {
    img = await loadImage(await readAsDataURL(inp.files[0]));
  } catch (e) {
    throw new Error('Could not read that photo — try a JPG or PNG.');
  }
  const MAX = 1600;
  const scale = Math.min(1, MAX / Math.max(img.width, img.height));
  const w = Math.max(1, Math.round(img.width * scale));
  const h = Math.max(1, Math.round(img.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  canvas.getContext('2d').drawImage(img, 0, 0, w, h);
  const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.85));
  if (!blob) throw new Error('Could not read that photo — try a JPG or PNG.');
  const b64 = String(await readAsDataURL(blob)).split(',')[1];
  const path = 'assets/images/' + d.id + '.jpg';
  await ghPutB64(path, b64, 'Add photo for ' + d.title);
  d.banner_image = path;
  // A fresh user photo replaces any AI-generated placeholder — and flag the
  // replacement so saveRecipe can log it even though the banner_image path
  // itself doesn't change (same filename).
  d.photo_generated = false;
  d._photoReplaced = true;
}

function drawIngEditor() {
  const host = $('#ing-editor');
  if (!host) return;
  host.innerHTML = editDraft.ingredients.map((s, si) =>
    '<div class="dynamic-block">' +
      '<div class="mini-row">' +
        '<input type="text" data-secname="' + si + '" value="' + esc(s.section || '') + '" ' +
        'placeholder="Section name (e.g. Dough)" aria-label="Section name">' +
        '<button class="link-btn danger" data-secdel="' + si + '" type="button">Remove</button>' +
      '</div>' +
      '<div class="mini-row ing-header">' +
        '<span class="qty">Qty</span><span class="unit">Unit</span>' +
        '<span class="ing-name">Ingredient</span><span class="prep">Prep</span><span class="ing-opt">Opt?</span><span class="ing-x"></span>' +
      '</div>' +
      (s.items || []).map((it, ii) =>
        '<div class="mini-row">' +
          '<input class="qty" type="text" data-item="' + si + '|' + ii + '|qty" value="' + esc(it.qty || '') + '" placeholder="Qty" aria-label="Quantity">' +
          '<input class="unit" type="text" data-item="' + si + '|' + ii + '|unit" value="' + esc(it.unit || '') + '" placeholder="Unit" aria-label="Unit">' +
          '<input type="text" data-item="' + si + '|' + ii + '|item" value="' + esc(it.item || '') + '" placeholder="Ingredient" aria-label="Ingredient">' +
          '<input type="text" data-item="' + si + '|' + ii + '|prep" value="' + esc(it.prep || '') + '" placeholder="Prep (sliced, diced…)" aria-label="Prep">' +
          '<input class="ing-opt-check" type="checkbox" data-item="' + si + '|' + ii + '|optional"' + (it.optional ? ' checked' : '') + ' aria-label="Optional" title="Optional">' +
          '<button class="link-btn danger" data-itemdel="' + si + '|' + ii + '" type="button">✕</button>' +
        '</div>'
      ).join('') +
      '<button class="link-btn" data-itemadd="' + si + '" type="button">+ Add ingredient</button>' +
    '</div>'
  ).join('');
  // Sync typing straight into the draft so re-renders never lose input.
  host.querySelectorAll('[data-secname]').forEach(el =>
    el.addEventListener('input', e => { editDraft.ingredients[+e.target.dataset.secname].section = e.target.value; }));
  host.querySelectorAll('[data-item]').forEach(el =>
    el.addEventListener('input', e => {
      const [si, ii, f] = e.target.dataset.item.split('|');
      const item = editDraft.ingredients[+si].items[+ii];
      // Checkbox (optional) stores a boolean; text inputs store the string.
      item[f] = (f === 'optional') ? !!e.target.checked : e.target.value;
      // Auto-split prep on comma: "tomatoes, sliced" → item "tomatoes" + prep "sliced".
      // Only when typing in the item field and prep is empty (don't clobber manual edits).
      if (f === 'item' && !item.prep && e.target.value.includes(',')) {
        const parts = e.target.value.split(',');
        const newItem = parts[0].trim();
        const newPrep = parts.slice(1).join(',').trim();
        if (newItem && newPrep) {
          item.item = newItem;
          item.prep = newPrep;
          e.target.value = newItem;
          // Update the prep field in the DOM without full re-render
          const prepEl = host.querySelector('[data-item="' + si + '|' + ii + '|prep"]');
          if (prepEl) prepEl.value = newPrep;
        }
      }
    }));
  host.querySelectorAll('[data-secdel]').forEach(el =>
    el.addEventListener('click', e => { editDraft.ingredients.splice(+e.target.dataset.secdel, 1); drawIngEditor(); }));
  host.querySelectorAll('[data-itemdel]').forEach(el =>
    el.addEventListener('click', e => {
      const [si, ii] = e.target.dataset.itemdel.split('|').map(Number);
      editDraft.ingredients[si].items.splice(ii, 1);
      drawIngEditor();
    }));
  host.querySelectorAll('[data-itemadd]').forEach(el =>
    el.addEventListener('click', e => {
      editDraft.ingredients[+e.target.dataset.itemadd].items.push({ qty: '', unit: '', item: '', prep: '' });
      drawIngEditor();
    }));
}

function drawStepsEditor() {
  const host = $('#steps-editor');
  if (!host) return;
  const n = editDraft.instructions.length;
  host.innerHTML = editDraft.instructions.map((s, i) =>
    '<div class="dynamic-block"><div class="mini-row">' +
      '<span class="step-num">' + (i + 1) + '</span>' +
      '<input type="text" data-step="' + i + '" value="' + esc(s) + '" placeholder="Step ' + (i + 1) + '" aria-label="Step ' + (i + 1) + '">' +
      '<button class="link-btn" data-stepup="' + i + '" type="button" aria-label="Move step up"' + (i === 0 ? ' disabled' : '') + '>↑</button>' +
      '<button class="link-btn" data-stepdown="' + i + '" type="button" aria-label="Move step down"' + (i === n - 1 ? ' disabled' : '') + '>↓</button>' +
      '<button class="link-btn danger" data-stepdel="' + i + '" type="button" aria-label="Delete step">✕</button>' +
    '</div></div>'
  ).join('');
  host.querySelectorAll('[data-step]').forEach(el =>
    el.addEventListener('input', e => { editDraft.instructions[+e.target.dataset.step] = e.target.value; }));
  host.querySelectorAll('[data-stepdel]').forEach(el =>
    el.addEventListener('click', e => { editDraft.instructions.splice(+e.target.dataset.stepdel, 1); drawStepsEditor(); }));
  host.querySelectorAll('[data-stepup]').forEach(el =>
    el.addEventListener('click', e => {
      const i = +e.target.dataset.stepup;
      if (i > 0) {
        const t = editDraft.instructions[i - 1];
        editDraft.instructions[i - 1] = editDraft.instructions[i];
        editDraft.instructions[i] = t;
        drawStepsEditor();
      }
    }));
  host.querySelectorAll('[data-stepdown]').forEach(el =>
    el.addEventListener('click', e => {
      const i = +e.target.dataset.stepdown;
      if (i < editDraft.instructions.length - 1) {
        const t = editDraft.instructions[i + 1];
        editDraft.instructions[i + 1] = editDraft.instructions[i];
        editDraft.instructions[i] = t;
        drawStepsEditor();
      }
    }));
}

function drawPairEditor() {
  const host = $('#pair-editor');
  if (!host) return;
  host.innerHTML = editDraft.pairings.map((p, i) => {
    const selTitle = p.recipe_id && recipeMeta(p.recipe_id) ? recipeMeta(p.recipe_id).title : '';
    return '<div class="dynamic-block"><div class="mini-row" style="position:relative">' +
      '<input type="text" data-pairsearch="' + i + '" value="' + esc(selTitle) + '" ' +
        'placeholder="Type to search recipes…" aria-label="Paired recipe" autocomplete="off">' +
      '<input type="hidden" data-pair="' + i + '|recipe_id" value="' + esc(p.recipe_id || '') + '">' +
      '<div class="pair-results" data-pairresults="' + i + '" style="display:none;position:absolute;top:100%;left:0;right:0;' +
        'background:#fff;border:1px solid #ccc;border-radius:8px;max-height:200px;overflow-y:auto;z-index:50"></div>' +
      '<button class="link-btn danger" data-pairdel="' + i + '" type="button">✕</button>' +
    '</div><div class="mini-row">' +
      '<input type="text" data-pair="' + i + '|note" value="' + esc(p.note || '') + '" placeholder="Note (e.g. perfect with…)" aria-label="Pairing note">' +
    '</div></div>';
  }).join('');
  // Searchable pairing picker
  host.querySelectorAll('[data-pairsearch]').forEach(el => {
    const i = +el.dataset.pairsearch;
    const resultsEl = host.querySelector('[data-pairresults="' + i + '"]');
    const hiddenEl = host.querySelector('[data-pair="' + i + '|recipe_id"]');
    const showResults = (q) => {
      const query = (q || '').toLowerCase().trim();
      const matches = recipes.filter(r =>
        !query || r.title.toLowerCase().includes(query)).slice(0, 20);
      if (!matches.length) {
        resultsEl.style.display = 'none';
        return;
      }
      resultsEl.innerHTML = matches.map(r =>
        '<div data-pick="' + i + '|' + esc(r.id) + '" style="padding:.5rem;cursor:pointer;border-bottom:1px solid #eee">' +
        esc(r.title) + '</div>').join('');
      resultsEl.style.display = 'block';
      resultsEl.querySelectorAll('[data-pick]').forEach(opt =>
        opt.addEventListener('click', () => {
          const [pi, rid] = opt.dataset.pick.split('|');
          editDraft.pairings[+pi].recipe_id = rid;
          hiddenEl.value = rid;
          el.value = recipeMeta(rid) ? recipeMeta(rid).title : '';
          resultsEl.style.display = 'none';
        }));
    };
    el.addEventListener('input', () => {
      // Clear the selection when the user types something new
      if (hiddenEl.value && el.value !== ((recipeMeta(hiddenEl.value) || {}).title)) {
        hiddenEl.value = '';
        editDraft.pairings[i].recipe_id = '';
      }
      showResults(el.value);
    });
    el.addEventListener('focus', () => showResults(el.value));
    el.addEventListener('blur', () => setTimeout(() => { resultsEl.style.display = 'none'; }, 200));
  });
  host.querySelectorAll('[data-pair]').forEach(el => {
    if (el.type === 'hidden') return; // handled by the picker
    el.addEventListener('input', e => {
      const [i, f] = e.target.dataset.pair.split('|');
      editDraft.pairings[+i][f] = e.target.value;
    });
  });
  host.querySelectorAll('[data-pairdel]').forEach(el =>
    el.addEventListener('click', e => { editDraft.pairings.splice(+e.target.dataset.pairdel, 1); drawPairEditor(); }));
}

async function saveRecipe(id) {
  const st = $('#edit-status');
  const d = editDraft;
  collectRecipeForm(d);
  if (!d.title) {
    st.className = 'form-status error';
    st.textContent = 'Give the recipe a title first.';
    return;
  }
  // Flag for PDF re-press — the intake checker picks this up and runs Recipe Press.
  d.pdf_stale = true;
  st.className = 'form-status';
  st.textContent = 'Saving…';
  try {
    // Resolve the editor name FIRST, synchronously inside the tap handler:
    // window.prompt() called after an await (e.g. the photo upload) is
    // silently swallowed by mobile browsers and returns null.
    const editorName = getEditorName();
    await maybeUploadPhoto(d);
    // Save via the worker-side history endpoint (server diffs + appends history).
    const actor = 'site-editor (' + editorName + ')';
    const reasoningEl = $('#edit-reasoning');
    let reasoning = reasoningEl ? (reasoningEl.value.trim() || null) : null;
    // Photo-only edit: the banner path doesn't change, so give the save a
    // reasoning so the auto-log records it (and drop the temp flag so it
    // never lands in the recipe JSON).
    if (d._photoReplaced) {
      delete d._photoReplaced;
      if (!reasoning) reasoning = 'Replaced photo';
    }
    let saveResult;
    try {
      saveResult = await bridgeSaveRecipe('data/recipes/' + id + '.json', d, actor, reasoning, currentEditSha, 'edit');
    } catch (e) {
      if (e.code === 409) {
        st.className = 'form-status error';
        st.textContent = 'This recipe was changed by someone else since you opened it. Reload the page to see the latest, then re-apply your changes.';
        return;
      }
      throw e;
    }
    // Update our SHA and history from the worker's response.
    if (saveResult.sha) currentEditSha = saveResult.sha;
    if (saveResult.history) d.history = saveResult.history;
    // Update metadata for lazy loading (list/search/filter).
    const metaEntry = {
      id: d.id, title: d.title, banner_image: d.banner_image,
      kosher_status: d.kosher_status, kosher_for_passover: !!d.kosher_for_passover,
      categories: d.categories || [], tags: d.tags || [],
      prep_minutes: d.prep_minutes, cook_minutes: d.cook_minutes, servings: d.servings,
      leftover_friendly: !!d.leftover_friendly, tags_need_review: !!d.tags_need_review,
      noahs_favorite: !!d.noahs_favorite,
      photo_generated: !!d.photo_generated,
      search_text: ((d.ingredients || []).flatMap(s => (s.items || []).map(i => i.item || '')).join(' ') + ' ' + (d.notes || '')).trim(),
    };
    const updateMeta = async () => {
      const meta = JSON.parse((await ghGet('data/recipes/meta.json')).text);
      const mi = meta.findIndex(x => x.id === id);
      if (mi >= 0) meta[mi] = metaEntry; else meta.push(metaEntry);
      await ghPut('data/recipes/meta.json', JSON.stringify(meta), 'Update meta: ' + d.title);
    };
    try {
      await updateMeta();
    } catch (e) {
      console.warn('meta.json first attempt failed, retrying once...', e);
      try {
        await new Promise(r => setTimeout(r, 800));
        await updateMeta();
      } catch (e2) {
        console.error('meta.json update failed', e2);
        toast('Recipe saved, but card index failed to sync — please click Save again.');
      }
    }
    const i = recipes.findIndex(x => x.id === id);
    if (i >= 0) recipes[i] = metaEntry;
    metaById[id] = metaEntry;
    byId[id] = d;
    // The worker auto-logs this edit to Recent submissions (no separate
    // inbox write needed here — handleSaveRecipe logs every edit itself).
    st.className = 'form-status ok';
    st.textContent = 'Saved — the site rebuilds in about a minute.';
    toast('Saved — the site rebuilds in about a minute.');
  } catch (e) {
    st.className = 'form-status error';
    st.textContent = e.message === 'key'
      ? 'Couldn\u2019t save — editing isn\u2019t set up yet.'
      : 'Save failed: ' + e.message;
  }
}

async function saveNewRecipe() {
  const st = $('#edit-status');
  const d = editDraft;
  collectRecipeForm(d);
  if (!d.title) {
    st.className = 'form-status error';
    st.textContent = 'Give the recipe a title first.';
    return;
  }
  let id = slugify(d.title), n = 2;
  while (byId[id]) id = slugify(d.title) + '-' + (n++);
  d.id = id;
  d.tags_need_review = false;
  // Flag for PDF generation — the intake checker picks this up and runs Recipe Press.
  d.pdf_stale = true;
  st.className = 'form-status';
  st.textContent = 'Saving…';
  try {
    // Editor name first, inside the tap (see saveRecipe — prompt() after
    // an await gets swallowed by mobile browsers).
    const editorName = getEditorName();
    await maybeUploadPhoto(d);
    // Save via the worker-side history endpoint (initializes history with creation entry).
    const actor = 'site-editor (' + editorName + ')';
    const reasoningEl = $('#edit-reasoning');
    const reasoning = reasoningEl ? (reasoningEl.value.trim() || null) : null;
    delete d._photoReplaced; // temp flag from maybeUploadPhoto — never persisted
    const saveResult = await bridgeSaveRecipe('data/recipes/' + id + '.json', d, actor, reasoning, null, 'intake');
    if (saveResult.history) d.history = saveResult.history;
    const idx = JSON.parse((await ghGet('data/recipes/index.json')).text);
    idx.push(id);
    await ghPut('data/recipes/index.json', JSON.stringify(idx), 'Add to index: ' + d.title);
    // Update meta.json for lazy loading (list/search/filter use metadata only).
    const metaEntry = {
      id: d.id, title: d.title, banner_image: d.banner_image,
      kosher_status: d.kosher_status, kosher_for_passover: !!d.kosher_for_passover,
      categories: d.categories || [], tags: d.tags || [],
      prep_minutes: d.prep_minutes, cook_minutes: d.cook_minutes, servings: d.servings,
      leftover_friendly: !!d.leftover_friendly, tags_need_review: !!d.tags_need_review,
      noahs_favorite: !!d.noahs_favorite,
      photo_generated: !!d.photo_generated,
      search_text: ((d.ingredients || []).flatMap(s => (s.items || []).map(i => i.item || '')).join(' ') + ' ' + (d.notes || '')).trim(),
    };
    const updateMeta = async () => {
      const meta = JSON.parse((await ghGet('data/recipes/meta.json')).text);
      const mi = meta.findIndex(x => x.id === d.id);
      if (mi >= 0) meta[mi] = metaEntry; else meta.push(metaEntry);
      await ghPut('data/recipes/meta.json', JSON.stringify(meta), 'Add to meta: ' + d.title);
    };
    try {
      await updateMeta();
    } catch (e) {
      console.warn('meta.json first attempt failed, retrying once...', e);
      try {
        await new Promise(r => setTimeout(r, 800));
        await updateMeta();
      } catch (e2) {
        console.error('meta.json update failed', e2);
        toast('Recipe saved, but card index failed to sync — please click Save again.');
      }
    }
    recipes.push(metaEntry);
    metaById[id] = metaEntry;
    byId[id] = d;
    toast('Saved — the site rebuilds in about a minute.');
    location.hash = '#/recipe/' + encodeURIComponent(id);
  } catch (e) {
    st.className = 'form-status error';
    st.textContent = e.message === 'key'
      ? 'Couldn\u2019t save — editing isn\u2019t set up yet.'
      : 'Save failed: ' + e.message;
  }
}



/* ---------------- Meal planner ---------------- */
const blankSlot = () => ({ recipe: null, custom: null, skipped: false, note: '' });

function sundayOf(offset) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - d.getDay() + offset * 7);
  return d;
}
const ymd = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') +
                 '-' + String(d.getDate()).padStart(2, '0');
const prettyDate = d => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const dayName = d => d.toLocaleDateString('en-US', { weekday: 'long' });

function getWeek(key) {
  if (!mealPlan.weeks[key] || !Array.isArray(mealPlan.weeks[key].days)) {
    mealPlan.weeks[key] = { days: Array.from({ length: 7 }, () => ({ lunch: blankSlot(), dinner: blankSlot() })) };
  }
  // Normalize any slot missing fields (older saves).
  mealPlan.weeks[key].days.forEach(day => {
    ['lunch', 'dinner'].forEach(m => {
      day[m] = Object.assign(blankSlot(), day[m] || {});
    });
  });
  return mealPlan.weeks[key];
}

function slotHTML(key, di, meal, slot, canEdit, shabbat) {
  const label = (meal === 'lunch' ? 'Lunch' : 'Dinner') +
    (shabbat ? ' <span class="shabbat">· Shabbat</span>' : '');
  const s = normalizeSlot(slot);
  let body;
  if (editingSlot && editingSlot.key === key && editingSlot.di === di && editingSlot.meal === meal) {
    body = slotEditorHTML(s, editingSlot.dishIdx);
  } else if (s.skipped) {
    body = '<span class="slot-skipped">Skipped</span>' +
      (s.note ? ' <span class="slot-note">— ' + esc(s.note) + '</span>' : '');
  } else if (s.dishes.length) {
    body = s.dishes.map((dish, idx) => {
      let dishBody;
      const meta = dish.recipe ? recipeMeta(dish.recipe) : null;
      if (meta) {
        dishBody = '<a href="#/recipe/' + encodeURIComponent(meta.id) + '">' + esc(meta.title) + '</a>';
      } else if (dish.custom) {
        dishBody = '<span class="slot-custom">' + esc(dish.custom) + '</span>';
      } else {
        dishBody = '<span class="slot-skipped">—</span>';
      }
      if (dish.leftovers) dishBody += ' <span class="badge leftovers">Leftovers</span>';
      if (dish.cookDate) dishBody += ' <span class="slot-note">(cook ' + esc(dish.cookDate) + ')</span>';
      const editBtn = canEdit
        ? ' <button class="link-btn" data-dishedit="' + key + '|' + di + '|' + meal + '|' + idx + '" type="button">Edit</button>'
        : '';
      // Fun UI #9: drag handle + up/down arrows (touch fallback) to reorder
      // dishes within this slot. data-dish identifies the row for dragging.
      const moveBtns = canEdit && s.dishes.length > 1
        ? ' <button class="dish-move" data-moveup="' + key + '|' + di + '|' + meal + '|' + idx + '" type="button" aria-label="Move up">↑</button>' +
          '<button class="dish-move" data-movedown="' + key + '|' + di + '|' + meal + '|' + idx + '" type="button" aria-label="Move down">↓</button>'
        : '';
      const grip = canEdit && s.dishes.length > 1 ? '<span class="drag-grip" title="Drag to reorder">⠿</span>' : '';
      return '<div class="dish-row" draggable="' + (canEdit && s.dishes.length > 1 ? 'true' : 'false') +
        '" data-dish="' + key + '|' + di + '|' + meal + '|' + idx + '">' +
        grip + dishBody + moveBtns + editBtn + '</div>';
    }).join('');
    if (s.note) body += ' <span class="slot-note">— ' + esc(s.note) + '</span>';
  } else {
    body = '<span class="slot-skipped">—</span>';
  }
  const btns = canEdit
    ? '<div class="slot-actions"><button class="link-btn" data-slotadd="' + key + '|' + di + '|' + meal + '" type="button">' +
      (s.dishes.length ? '+ Add dish' : 'Add') + '</button>' +
      ((s.dishes.length || s.note) ? '<button class="link-btn danger" data-clear="' + key + '|' + di + '|' + meal +
        '" type="button">Clear</button>' : '') + '</div>'
    : '';
  return '<div class="slot"><div class="slot-label">' + label + '</div>' +
         '<div class="slot-body">' + body + btns + '</div></div>';
}

function slotEditorHTML(slot, dishIdx) {
  const s = normalizeSlot(slot);
  const dish = (dishIdx !== undefined && s.dishes[dishIdx]) ? s.dishes[dishIdx] : {};
  const currentLabel = (dish.recipe && recipeMeta(dish.recipe)) ? recipeMeta(dish.recipe).title
    : (dish.custom || '');
  const currentRid = (dish.recipe && recipeMeta(dish.recipe)) ? dish.recipe : '';
  return '<div class="slot-editor">' +
    '<div class="combo-wrap">' +
      '<input type="text" id="se-meal" placeholder="Type a recipe or your own dish…" autocomplete="off" ' +
      'value="' + esc(currentLabel) + '" data-rid="' + esc(currentRid) + '" aria-label="Dish">' +
      '<div class="combo-list" id="se-suggest" hidden></div>' +
    '</div>' +
    '<div class="slot-note">Pick a recipe from the list, or just type your own — it saves as-is.</div>' +
    '<label><input type="checkbox" id="se-leftovers"' + (dish.leftovers ? ' checked' : '') + '> Leftovers / already made (excludes from shopping list)</label><br>' +
    '<label><input type="checkbox" id="se-advance"' + (dish.cookDate ? ' checked' : '') + '> Prepare in advance</label> ' +
    '<input type="date" id="se-cookdate" value="' + esc(dish.cookDate || '') + '"' +
      (dish.cookDate ? '' : ' style="display:none"') + ' aria-label="Cook date"><br>' +
    '<label><input type="checkbox" id="se-skipped"' + (s.skipped ? ' checked' : '') + '> Skipped</label> ' +
    '<input type="text" id="se-note" placeholder="Note (optional)" value="' + esc(s.note || '') + '">' +
    '<div><button class="btn" id="se-save" type="button">Save</button> ' +
    '<button class="btn secondary" id="se-cancel" type="button">Cancel</button></div>' +
    '<div class="form-status" id="se-status"></div></div>';
}

/* Searchable combobox for the meal slot: filters recipes as you type,
   or keeps free text as a custom entry. */
function wireCombo(input) {
  const list = $('#se-suggest');
  if (!list) return;
  const draw = () => {
    const q = input.value.trim().toLowerCase();
    const matches = recipes
      .filter(r => !q || r.title.toLowerCase().includes(q))
      .slice(0, 8);
    if (!matches.length) { list.hidden = true; list.innerHTML = ''; return; }
    list.innerHTML = matches.map(r =>
      '<button type="button" class="combo-item" data-rid="' + esc(r.id) + '">' +
        esc(r.title) + '</button>'
    ).join('');
    list.hidden = false;
  };
  input.addEventListener('input', () => { input.dataset.rid = ''; draw(); });
  input.addEventListener('focus', draw);
  input.addEventListener('blur', () => setTimeout(() => { list.hidden = true; }, 150));
  list.addEventListener('pointerdown', e => {
    const b = e.target.closest('[data-rid]');
    if (!b) return;
    e.preventDefault();
    input.value = b.textContent;
    input.dataset.rid = b.dataset.rid;
    list.hidden = true;
    input.focus();
  });
}

function renderPlanner(app) {
  document.title = 'Meal Planner — Brandel Family Recipes';
  const mon = sundayOf(plannerOffset);
  const key = ymd(mon);
  const week = getWeek(key);
  const canEdit = editingEnabled();
  const label = plannerOffset === 0 ? 'This week' : 'Week of ' + prettyDate(mon);

  let days = '';
  for (let i = 0; i < 7; i++) {
    const d = new Date(mon);
    d.setDate(d.getDate() + i);
    const ds = week.days[i];
    days += '<div class="day-card"><h3>' + dayName(d) +
      ' <span style="color:var(--ink-soft);font-weight:400;font-size:.9rem">' + prettyDate(d) + '</span></h3>' +
      slotHTML(key, i, 'lunch', ds.lunch, canEdit, i === 6) +   // Saturday lunch = Shabbat
      slotHTML(key, i, 'dinner', ds.dinner, canEdit, i === 5) + // Friday dinner = Shabbat
      '</div>';
  }

  app.innerHTML =
    '<div class="planner-nav no-print">' +
      '<button class="btn secondary" id="wk-prev" type="button">‹ Prev</button>' +
      '<h2>' + esc(label) + '</h2>' +
      '<button class="btn secondary" id="wk-next" type="button">Next ›</button>' +
      '<a class="btn secondary" href="#/menu" style="text-decoration:none">🖨 Print menu</a>' +
    '</div>' +
    '<div class="shop-day-row no-print">' +
      '<label for="shop-day">🛒 Shopping day</label>' +
      '<input type="date" id="shop-day" value="' + esc(week.shoppingDay || '') + '">' +
      '<button class="link-btn" id="shop-day-clear" type="button"' +
        (week.shoppingDay ? '' : ' hidden') + '>Clear</button>' +
      '<span class="muted" style="font-size:.85rem">List covers this day onward</span>' +
    '</div>' +
    (plannerOffset !== 0
      ? '<div class="no-print" style="text-align:center;margin-bottom:1rem">' +
        '<button class="link-btn" id="wk-today" type="button">Back to this week</button></div>'
      : '') +
    '<div id="days">' + days + '</div>';

  $('#wk-prev').onclick = () => { plannerOffset--; renderPlanner(app); };
  $('#wk-next').onclick = () => { plannerOffset++; renderPlanner(app); };
  const today = $('#wk-today');
  if (today) today.onclick = () => { plannerOffset = 0; renderPlanner(app); };

  const shopDay = $('#shop-day');
  if (shopDay) shopDay.addEventListener('change', () => {
    getWeek(key).shoppingDay = shopDay.value || null;
    persistWeek(key, null, () => renderPlanner(app));
  });
  const shopClear = $('#shop-day-clear');
  if (shopClear) shopClear.addEventListener('click', () => {
    getWeek(key).shoppingDay = null;
    persistWeek(key, null, () => renderPlanner(app));
  });

  // Fun UI #9: drag-to-reorder dishes within a slot (HTML5 drag), with
  // up/down arrow buttons as the touch fallback.
  const daysEl = $('#days');
  let dragSrc = null; // {key, di, meal, idx}
  daysEl.addEventListener('dragstart', e => {
    const row = e.target.closest ? e.target.closest('[data-dish]') : null;
    if (!row || row.getAttribute('draggable') !== 'true') { e.preventDefault(); return; }
    const [k, di, meal, idx] = row.dataset.dish.split('|');
    dragSrc = { key: k, di: +di, meal, idx: +idx };
    e.dataTransfer.effectAllowed = 'move';
    try { e.dataTransfer.setData('text/plain', row.dataset.dish); } catch (err) {}
    row.classList.add('dragging');
  });
  daysEl.addEventListener('dragover', e => {
    const row = e.target.closest ? e.target.closest('[data-dish]') : null;
    if (!row || !dragSrc) return;
    const [k, di, meal] = row.dataset.dish.split('|');
    if (k !== dragSrc.key || +di !== dragSrc.di || meal !== dragSrc.meal) return; // same slot only
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const r = row.getBoundingClientRect();
    const after = (e.clientY - r.top) > r.height / 2;
    row.classList.toggle('drop-after', after);
    row.classList.toggle('drop-before', !after);
  });
  daysEl.addEventListener('dragleave', e => {
    const row = e.target.closest ? e.target.closest('[data-dish]') : null;
    if (row) row.classList.remove('drop-before', 'drop-after');
  });
  daysEl.addEventListener('drop', e => {
    const row = e.target.closest ? e.target.closest('[data-dish]') : null;
    if (!row || !dragSrc) return;
    e.preventDefault();
    const [k, di, meal, idx] = row.dataset.dish.split('|');
    if (k !== dragSrc.key || +di !== dragSrc.di || meal !== dragSrc.meal) { dragSrc = null; return; }
    const r = row.getBoundingClientRect();
    let to = (e.clientY - r.top) > r.height / 2 ? +idx + 1 : +idx;
    if (dragSrc.idx < to) to -= 1;
    if (to !== dragSrc.idx) moveDishInSlot(k, +di, meal, dragSrc.idx, to);
    dragSrc = null;
  });
  daysEl.addEventListener('dragend', () => {
    dragSrc = null;
    daysEl.querySelectorAll('.dragging, .drop-before, .drop-after')
      .forEach(el => el.classList.remove('dragging', 'drop-before', 'drop-after'));
  });

  $('#days').addEventListener('click', e => {
    const t = e.target;
    if (t.id === 'se-save') return saveSlot(key);
    if (t.id === 'se-cancel') { editingSlot = null; return renderPlanner(app); }
    // Fun UI #9: up/down arrow buttons move a dish within its slot.
    if (t.dataset.moveup || t.dataset.movedown) {
      const [k, di, meal, idx] = (t.dataset.moveup || t.dataset.movedown).split('|');
      const to = +idx + (t.dataset.moveup ? -1 : 1);
      const slot = normalizeSlot(getWeek(k).days[+di][meal]);
      if (to < 0 || to >= slot.dishes.length) return;
      moveDishInSlot(k, +di, meal, +idx, to);
      return;
    }
    if (t.dataset.slotadd) {
      const [k, di, meal] = t.dataset.slotadd.split('|');
      editingSlot = { key: k, di: +di, meal, dishIdx: -1 }; // -1 = new dish
      return renderPlanner(app);
    }
    if (t.dataset.dishedit) {
      const [k, di, meal, idx] = t.dataset.dishedit.split('|');
      editingSlot = { key: k, di: +di, meal, dishIdx: +idx };
      return renderPlanner(app);
    }
    if (t.dataset.clear) {
      const [k, di, meal] = t.dataset.clear.split('|');
      getWeek(k).days[+di][meal] = blankSlot();
      return persistWeek(k, null, () => renderPlanner(app));
    }
  });

  const mealInput = $('#se-meal');
  if (mealInput) {
    wireCombo(mealInput);
    // Prepare in advance toggle shows/hides the date picker
    const advToggle = $('#se-advance');
    const cookDate = $('#se-cookdate');
    if (advToggle && cookDate) {
      advToggle.addEventListener('change', () => {
        cookDate.style.display = advToggle.checked ? '' : 'none';
        if (!advToggle.checked) cookDate.value = '';
      });
    }
  }
}

function saveSlot(key) {
  const st = $('#se-status');
  const slot = normalizeSlot(getWeek(key).days[editingSlot.di][editingSlot.meal]);
  const mealInput = $('#se-meal');
  const rid = mealInput ? mealInput.dataset.rid : '';
  const text = mealInput ? mealInput.value.trim() : '';
  const dish = {};
  if (rid && recipeMeta(rid)) {
    dish.recipe = rid;
  } else if (text) {
    dish.custom = text;
  }
  dish.leftovers = $('#se-leftovers').checked;
  const advChecked = $('#se-advance').checked;
  dish.cookDate = advChecked ? ($('#se-cookdate').value || null) : null;

  const idx = editingSlot.dishIdx;
  if (idx === -1) {
    // New dish — only add if there's content
    if (dish.recipe || dish.custom) slot.dishes.push(dish);
  } else if (slot.dishes[idx]) {
    if (dish.recipe || dish.custom) {
      slot.dishes[idx] = dish;
    } else {
      slot.dishes.splice(idx, 1); // removed
    }
  }
  slot.skipped = $('#se-skipped').checked;
  slot.note = $('#se-note').value.trim();
  getWeek(key).days[editingSlot.di][editingSlot.meal] = slot;
  persistWeek(key, st, () => { editingSlot = null; renderPlanner($('#app')); });
}

/* Fun UI #9: move a dish within its slot, then save (same bridge path). */
function moveDishInSlot(key, di, meal, fromIdx, toIdx) {
  const week = getWeek(key);
  const slot = normalizeSlot(week.days[di][meal]);
  if (fromIdx < 0 || fromIdx >= slot.dishes.length) return;
  if (toIdx < 0 || toIdx >= slot.dishes.length) return;
  if (fromIdx === toIdx) return;
  const [dish] = slot.dishes.splice(fromIdx, 1);
  slot.dishes.splice(toIdx, 0, dish);
  week.days[di][meal] = slot;
  persistWeek(key, null, () => renderPlanner($('#app')));
}

/* Guard against the stale-refresh race (2026-11-10): a planner save updates
   the in-memory plan first, then the server. If the user opens the planner
   while the save is still in flight (or just after), refreshMealPlan can
   fetch the pre-save server copy and "server wins" wipes the just-added dish
   from view — even though the save lands a moment later. While a save is
   running, or for 15s after one finishes, the in-memory copy is
   authoritative and the refresh merge is skipped. */
let mealPlanSaving = false;
let mealPlanSavedAt = 0;

async function persistWeek(key, statusEl, done) {
  mealPlanSaving = true;
  try {
    // Don't let a stale page erase opt-in Aron's cart-fill markers.
    try {
      const live = await fetchLiveMealPlan();
      if (live && live.weeks && live.weeks[key]) mergeCartFilledIds(getWeek(key), live.weeks[key]);
    } catch (e) { /* save with local state if the live read fails */ }
    await ghPut('data/meal-plan.json', JSON.stringify(mealPlan, null, 2), 'Update meal plan: ' + key);
    toast('Saved — the site rebuilds in about a minute.');
    if (done) done();
  } catch (e) {
    const msg = e.message === 'key'
      ? 'Couldn\u2019t save — editing isn\u2019t set up yet.'
      : 'Save failed: ' + e.message;
    if (statusEl) { statusEl.className = 'form-status error'; statusEl.textContent = msg; }
    else toast(msg);
  } finally {
    mealPlanSaving = false;
    mealPlanSavedAt = Date.now();
  }
}

/* ---------------- Shopping list: offline-first with conflict detection ----------------
   Each device gets a session ID per page load. Taps save to localStorage instantly
   (works offline), then sync via the bridge in the background. The worker /read
   endpoint provides fresh server state bypassing Pages rebuild delay.
   If two sessions mark the same item as "have", it's flagged as a potential
   duplicate — the second tapper couldn't see the first mark when they tapped. */
function getSessionId() {
  let sid = sessionStorage.getItem('shop-session');
  if (!sid) {
    sid = 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    sessionStorage.setItem('shop-session', sid);
  }
  return sid;
}
const SHOP_LOCAL_KEY = 'recipe-shop-local';
// Have-marks are {key, session, at}. Supports legacy string array format.
function normalizeHaveMarks(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.map(x => typeof x === 'string' ? { key: x, session: 'legacy', at: 0 } : x);
}
// Have-marks are {key, session, at}. Supports legacy string array format.
// A mark with removed: true is a tombstone: the user unchecked it. Tombstones
// are kept and merged by timestamp so an older checked copy on the server or
// another device can never resurrect the check.
function activeHaveMarks(arr) {
  // Collapse to one entry per (key, session) by newest `at` first, so a stale
  // duplicate can never shadow a tombstone; then drop tombstones.
  return mergeHaveMarks(arr, []).filter(m => !m.removed);
}
// Merge have-marks by (key, session): the entry with the newest `at` wins,
// so unchecks (removed tombstones) survive older checked copies, while
// concurrent checks from two sessions still union (different sessions).
function mergeHaveMarks(localArr, serverArr) {
  const byId = new Map();
  [...normalizeHaveMarks(localArr), ...normalizeHaveMarks(serverArr)].forEach(m => {
    if (!m || !m.key) return;
    const id = m.key + '|' + m.session;
    const cur = byId.get(id);
    if (!cur || (m.at || 0) >= (cur.at || 0)) byId.set(id, m);
  });
  return [...byId.values()];
}
// Merge manual items by id. A tombstone (deleted: true) always wins over a
// live copy; otherwise the copy with the newest updatedAt decides the have
// state, and haveSessions union when the merged state is "have" (so the
// two-shopper conflict badge still works).
function mergeManualItems(localArr, serverArr) {
  const byId = new Map();
  [...(Array.isArray(localArr) ? localArr : []), ...(Array.isArray(serverArr) ? serverArr : [])].forEach(item => {
    if (!item || !item.id) return;
    const cur = byId.get(item.id);
    if (!cur) { byId.set(item.id, { ...item }); return; }
    if (item.deleted || cur.deleted) {
      byId.set(item.id, { ...cur, ...item, deleted: true, updatedAt: Math.max(cur.updatedAt || 0, item.updatedAt || 0) });
      return;
    }
    const newer = (item.updatedAt || item.haveAt || 0) >= (cur.updatedAt || cur.haveAt || 0) ? item : cur;
    const merged = { ...cur, ...newer };
    if (merged.have) {
      merged.haveSessions = [...new Set([...(cur.haveSessions || []), ...(item.haveSessions || [])])];
    }
    byId.set(item.id, merged);
  });
  return [...byId.values()];
}
// optionalPromoted entries are {key, promotedAt, removedAt}. Legacy entries
// are plain key strings, treated as {key, promotedAt: 0, removedAt: null}.
// An entry is ACTIVE when promotedAt is set and later than removedAt.
// Un-promoting stamps removedAt instead of dropping the entry, so the
// removal can win merges against older promoted copies; merges carry the
// latest of each timestamp forward.
function normalizePromotedList(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.map(x => typeof x === 'string' ? { key: x, promotedAt: 0, removedAt: null } : x);
}
function promotedIsActive(p) {
  return !!p && p.promotedAt !== null && p.promotedAt !== undefined &&
    (p.removedAt === null || p.removedAt === undefined || p.promotedAt > p.removedAt);
}
function promotedKeySet(week) {
  return new Set(normalizePromotedList(week && week.optionalPromoted).filter(promotedIsActive).map(p => p.key));
}
function setPromoted(week, key, on) {
  const arr = normalizePromotedList(week.optionalPromoted);
  const ex = arr.find(p => p.key === key);
  const now = Date.now();
  if (ex) {
    if (on) ex.promotedAt = now; else ex.removedAt = now;
  } else {
    arr.push(on ? { key, promotedAt: now, removedAt: null } : { key, promotedAt: null, removedAt: now });
  }
  week.optionalPromoted = arr;
}
function mergePromoted(localArr, serverArr) {
  const byKey = new Map();
  const maxTs = (a, b) => (a === null || a === undefined) ? (b ?? null) : (b === null || b === undefined) ? a : Math.max(a, b);
  [...normalizePromotedList(localArr), ...normalizePromotedList(serverArr)].forEach(p => {
    if (!p || !p.key) return;
    const cur = byKey.get(p.key);
    if (!cur) { byKey.set(p.key, { ...p }); return; }
    byKey.set(p.key, { key: p.key, promotedAt: maxTs(cur.promotedAt, p.promotedAt), removedAt: maxTs(cur.removedAt, p.removedAt) });
  });
  return [...byKey.values()];
}
// The Skip spices setting is timestamped so the most recent toggle wins
// when two devices sync; an older copy can never flip it back by accident.
function mergeSkipSpices(target, source) {
  if (!target || !source || source.skipSpices === undefined) return target;
  const targetAt = target.skipSpicesAt || 0;
  const sourceAt = source.skipSpicesAt || 0;
  if (sourceAt >= targetAt) {
    target.skipSpices = !!source.skipSpices;
    target.skipSpicesAt = sourceAt;
  }
  return target;
}
function mergeCartFilledIds(target, source) {
  const ids = new Set([
    ...(Array.isArray(target.aronsCartFilledManualItemIds) ? target.aronsCartFilledManualItemIds : []),
    ...(Array.isArray(source && source.aronsCartFilledManualItemIds) ? source.aronsCartFilledManualItemIds : [])
  ]);
  if (ids.size) target.aronsCartFilledManualItemIds = [...ids];
  return target;
}
// Merge shopping state from `source` week into `target` week (in place).
// Used everywhere we combine local + server state. Merges are timestamp-
// and tombstone-aware: concurrent "have" marks from two devices still
// union, but deletes and unchecks are never resurrected by older copies.
function mergeWeekState(target, source) {
  if (!target || !source) return target;
  target.haveGenerated = mergeHaveMarks(target.haveGenerated, source.haveGenerated);
  target.manualItems = mergeManualItems(target.manualItems, source.manualItems);
  if (source.conflictAcked) {
    target.conflictAcked = { ...(target.conflictAcked || {}), ...source.conflictAcked };
  }
  // Merge optional promotions (union) so a promotion isn't lost in sync.
  target.optionalPromoted = mergePromoted(target.optionalPromoted, source.optionalPromoted);
  // Preserve which uploaded-list items already went into the Aron's cart.
  mergeCartFilledIds(target, source);
  mergeSkipSpices(target, source);
  return target;
}
// Fetch the meal plan from the live bridge API first (no Pages rebuild lag),
// falling back to the static Pages copy when offline or bridge-unreachable.
async function fetchLiveMealPlan() {
  try {
    const r = await fetch(BRIDGE + '/read?path=' + encodeURIComponent('data/meal-plan.json'));
    if (r.ok) {
      const data = await r.json();
      if (data.ok && data.content) {
        const mp = JSON.parse(data.content);
        if (mp && typeof mp.weeks === 'object') return mp;
      }
    }
  } catch (e) { /* fall through to Pages copy */ }
  try {
    const mp = await (await fetch('data/meal-plan.json?t=' + Date.now())).json();
    if (mp && typeof mp.weeks === 'object') return mp;
  } catch (e) { /* offline */ }
  return null;
}
function saveShopLocal() {
  try {
    localStorage.setItem(SHOP_LOCAL_KEY, JSON.stringify(mealPlan));
  } catch (e) { /* storage full — non-fatal */ }
}
function loadShopLocal() {
  try {
    const raw = localStorage.getItem(SHOP_LOCAL_KEY);
    if (raw) {
      const lp = JSON.parse(raw);
      if (lp && typeof lp.weeks === 'object') {
        // Merge, don't overwrite: local offline taps union with the server copy.
        Object.keys(lp.weeks).forEach(k => {
          mergeWeekState(getWeek(k), lp.weeks[k]);
        });
        // Persist the merged state so localStorage never goes stale.
        try { localStorage.setItem(SHOP_LOCAL_KEY, JSON.stringify(mealPlan)); } catch (e) {}
      }
    }
  } catch (e) { /* ignore */ }
}
// Debounced bridge sync — pull-merge-push so the server can never wipe local marks.
// Tracks unsynced changes; the 'online' event flushes them the moment connectivity returns.
let _shopSyncTimer = null;
let _shopDirty = false;
function markShopDirty() {
  _shopDirty = true;
  saveShopLocal();
  syncShopSoon();
}
function syncShopSoon() {
  if (_shopSyncTimer) clearTimeout(_shopSyncTimer);
  _shopSyncTimer = setTimeout(syncShop, 2000);
}
async function syncShop() {
  _shopSyncTimer = null;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    _shopDirty = true;  // offline — stay dirty, retry on 'online' event
    return;
  }
  // Pull + merge FIRST so we push the union (both devices' marks), never a stale overwrite.
  await pollShopServer();
  try {
    await ghPut('data/meal-plan.json', JSON.stringify(mealPlan, null, 2), 'Shopping list sync');
    _shopDirty = false;
  } catch (e) {
    _shopDirty = true;  // push failed — retry on next poll / online event
  }
}
// Poll server state via worker /read (bypasses Pages rebuild). Merges have-marks.
async function pollShopServer() {
  try {
    const r = await fetch(BRIDGE + '/read?path=' + encodeURIComponent('data/meal-plan.json'));
    if (!r.ok) return;
    const data = await r.json();
    if (!data.ok || !data.content) return;
    const server = JSON.parse(data.content);
    if (!server || typeof server.weeks !== 'object') return;
    const key = thisWeekKey();
    const localWeek = getWeek(key);
    const serverWeek = (server.weeks || {})[key];
    if (!serverWeek) return;
    // Merge have-marks (timestamp/tombstone-aware: unchecks survive)
    localWeek.haveGenerated = mergeHaveMarks(localWeek.haveGenerated, serverWeek.haveGenerated);
    // Merge manual items (tombstones win: deletes survive)
    localWeek.manualItems = mergeManualItems(localWeek.manualItems, serverWeek.manualItems);
    // Merge optional promotions (timestamp-aware: un-promotes survive)
    localWeek.optionalPromoted = mergePromoted(localWeek.optionalPromoted, serverWeek.optionalPromoted);
    // Preserve opt-in Aron's cart fills so Thursday doesn't duplicate them.
    mergeCartFilledIds(localWeek, serverWeek);
    // Merge conflict acks
    if (serverWeek.conflictAcked) {
      localWeek.conflictAcked = { ...(localWeek.conflictAcked || {}), ...serverWeek.conflictAcked };
    }
    mergeSkipSpices(localWeek, serverWeek);
    saveShopLocal();
    // Re-render if we're on the shopping page
    if ((location.hash || '#/') === '#/shopping' && $('#shop-wrap')) {
      $('#shop-wrap').innerHTML = shoppingListHTML();
    }
  } catch (e) { /* offline or worker not yet deployed — non-fatal */ }
}
// 15s poll while the shopping page is open
function startShopPoll() {
  stopShopPoll();
  window._shopPollTimer = setInterval(() => {
    if ((location.hash || '#/') !== '#/shopping') { stopShopPoll(); return; }
    // If we have unsynced changes, do a full push; otherwise just pull.
    if (_shopDirty) syncShop();
    else pollShopServer();
  }, 15000);
}
function stopShopPoll() {
  if (window._shopPollTimer) { clearInterval(window._shopPollTimer); window._shopPollTimer = null; }
}
// Flush unsynced shopping changes the moment connectivity returns.
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('online', () => {
    if (_shopDirty && (location.hash || '#/') === '#/shopping') syncShop();
    else if ((location.hash || '#/') === '#/shopping') pollShopServer();
  });
}
/* Submit draft persistence: Android may kill the tab when the camera opens,
   so we save the photo (as resized base64) + URL + note to localStorage the
   moment anything changes. On reload, the draft is restored. */
const SUBMIT_DRAFT_KEY = 'recipe-submit-draft';
function saveSubmitDraft() {
  try {
    const draft = {
      url: ($('#s-url') || {}).value || '',
      note: ($('#s-note') || {}).value || '',
      text: ($('#s-text') || {}).value || '',
      photos: (window._submitPhotos || []).map(p => ({ b64: p.b64, name: p.name })),
      // Legacy single-photo fields, kept so older drafts still restore.
      photoB64: (window._submitPhotos || [])[0] ? window._submitPhotos[0].b64 : null,
      photoName: (window._submitPhotos || [])[0] ? window._submitPhotos[0].name : null
    };
    localStorage.setItem(SUBMIT_DRAFT_KEY, JSON.stringify(draft));
  } catch (e) { /* storage full or unavailable — non-fatal */ }
}
function loadSubmitDraft() {
  try {
    const raw = localStorage.getItem(SUBMIT_DRAFT_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (e) { return null; }
}
function clearSubmitDraft() {
  try { localStorage.removeItem(SUBMIT_DRAFT_KEY); } catch (e) {}
  window._submitPhotos = [];
  window._submitPhotoB64 = null;
  window._submitPhotoName = null;
}
function renderSubmit(app) {
  document.title = 'Submit a recipe — Brandel Family Recipes';
  app.innerHTML =
    '<a class="back-link no-print" href="#/">← All recipes</a>' +
    '<h1 class="recipe-title">Submit a recipe</h1>' +
    '<p class="no-print" style="max-width:34rem">Paste a link, attach a photo of a recipe, upload a PDF, or a combination. ' +
    'It goes into the inbox, and within about 30 minutes it shows up in the collection as a finished recipe with its PDF. ' +
    'If something can\u2019t be figured out, it\u2019ll be marked below so you know.</p>' +
    '<form class="edit-form no-print" id="submit-form" onsubmit="return false">' +
      '<div class="field"><label for="s-url">Link (optional)</label>' +
        '<input type="url" id="s-url" placeholder="https://… recipe page, video, post"></div>' +
      '<div class="field"><label>Photos (optional)</label>' +
        '<input type="file" id="s-photo" accept="image/*" multiple style="display:none">' +
        '<div style="display:flex;gap:.5rem;flex-wrap:wrap">' +
          '<button class="btn secondary" id="s-choose-btn" type="button">🖼️ Choose photos</button>' +
          '<button class="btn secondary" id="s-camera-btn" type="button">📷 Take photo</button></div>' +
        '<div class="form-hint" id="s-photo-hint">Photos of a written recipe, a dish, cookbook pages… — pick as many as you like (up to 6).</div></div>' +
      '<div class="field"><label>PDF recipe (optional)</label>' +
        '<input type="file" id="s-pdf" accept=".pdf,application/pdf" style="display:none">' +
        '<div style="display:flex;gap:.5rem;flex-wrap:wrap">' +
          '<button class="btn secondary" id="s-pdf-btn" type="button">📄 Choose PDF</button></div>' +
        '<div class="form-hint" id="s-pdf-hint">A PDF of a recipe — text and layout are both used.</div></div>' +
      '<div class="field"><label for="s-note">Note (optional)</label>' +
        '<input type="text" id="s-note" placeholder="Anything helpful — whose recipe, occasion…"></div>' +
      '<div class="field"><label for="s-text">Or paste the recipe (optional)</label>' +
        '<textarea id="s-text" rows="8" placeholder="Paste the full recipe text here — title, ingredients, instructions. Sous Chef will parse it into a proper recipe. No need to format it perfectly."></textarea>' +
        '<div class="form-hint">Just dump the text — Sous Chef handles the rest.</div></div>' +
      '<div class="form-status" id="submit-status"></div>' +
      '<div class="actions" style="margin-bottom:0">' +
        '<button class="btn" id="submit-send" type="button">Submit</button>' +
        '<a class="btn secondary" href="#/" id="submit-cancel">Cancel</a>' +
      '</div>' +
    '</form>' +
    '<h2 class="recipe-title" style="font-size:1.2rem;margin-top:2rem">Recent submissions</h2>' +
    '<div id="inbox-list"><p>Loading…</p></div>';
  $('#submit-send').onclick = sendSubmission;
  const cancelBtn = $('#submit-cancel');
  if (cancelBtn) cancelBtn.addEventListener('click', () => { clearSubmitDraft(); });
  // Single photo input; buttons toggle the capture attribute.
  // "Choose photo" (no capture) → OS shows gallery/files/camera chooser.
  // "Take photo" (capture=environment) → OS goes straight to camera.
  const chooseBtn = $('#s-choose-btn');
  const camBtn = $('#s-camera-btn');
  const photoInput = $('#s-photo');
  const photoHint = $('#s-photo-hint');
  if (photoInput) {
    if (chooseBtn) chooseBtn.onclick = () => {
      photoInput.removeAttribute('capture');
      photoInput.click();
    };
    // Take photo: in-page camera (getUserMedia) so the tab never dies.
    // The old file-input+camouflage approach let Android kill the tab.
    if (camBtn) camBtn.onclick = () => { openInPageCamera(); };
    photoInput.addEventListener('change', async () => {
      const files = [...(photoInput.files || [])];
      if (!files.length) return;
      if (photoHint) photoHint.textContent = 'Processing photo' + (files.length > 1 ? 's' : '') + '…';
      for (const file of files) await processPhotoFile(file);
      photoInput.value = ''; // allow picking the same files again later
    });
  }
  // PDF upload: simple file picker, no processing needed client-side.
  const pdfInput = $('#s-pdf');
  const pdfBtn = $('#s-pdf-btn');
  const pdfHint = $('#s-pdf-hint');
  if (pdfInput && pdfBtn) {
    pdfBtn.onclick = () => pdfInput.click();
    pdfInput.addEventListener('change', () => {
      const file = (pdfInput.files || [])[0];
      if (!file) return;
      if (pdfHint) pdfHint.textContent = 'Selected: ' + file.name + ' (' + Math.round(file.size / 1024) + ' KB)';
    });
  }
  // Save URL/note/text as the user types (survives tab death)
  const urlInput = $('#s-url'), noteInput = $('#s-note'), textInput = $('#s-text');
  let draftTimer = null;
  const queueDraftSave = () => {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(saveSubmitDraft, 500);
  };
  if (urlInput) urlInput.addEventListener('input', queueDraftSave);
  if (noteInput) noteInput.addEventListener('input', queueDraftSave);
  if (textInput) textInput.addEventListener('input', queueDraftSave);
  // Restore any saved draft (e.g. after Android killed the tab for the camera)
  restoreSubmitDraft();
  loadInboxList();
}

/* Shared photo processing: resize to 1600px JPEG, stash base64 in memory
   + localStorage draft, update the hint and preview. */
/* Multiple photos: each picked/taken photo is resized and appended to
   window._submitPhotos (cap 6 — the draft lives in localStorage). The
   legacy _submitPhotoB64/_submitPhotoName fields always mirror the first
   photo, so older code paths keep working. */
const SUBMIT_PHOTO_MAX = 6;
async function processPhotoFile(file, nameOverride) {
  const photoHint = $('#s-photo-hint');
  if (!Array.isArray(window._submitPhotos)) window._submitPhotos = [];
  if (window._submitPhotos.length >= SUBMIT_PHOTO_MAX) {
    if (photoHint) photoHint.textContent = 'That\'s the limit — ' + SUBMIT_PHOTO_MAX + ' photos per submission. Remove one to add another.';
    return;
  }
  let b64 = null;
  const name = nameOverride || file.name || 'photo.jpg';
  try {
    const dataUrl = await readAsDataURL(file);
    const img = await loadImage(dataUrl);
    const MAX = 1600;
    const scale = Math.min(1, MAX / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.85));
    if (!blob) throw new Error('decode failed');
    const resizedDataUrl = await readAsDataURL(blob);
    b64 = resizedDataUrl.split(',')[1];
  } catch (e) {
    try {
      const raw = String(await readAsDataURL(file)).split(',');
      b64 = raw[1] || null;
    } catch (e2) { b64 = null; }
  }
  if (b64) {
    window._submitPhotos.push({ b64, name });
    window._submitPhotoB64 = window._submitPhotos[0].b64;
    window._submitPhotoName = window._submitPhotos[0].name;
  }
  saveSubmitDraft();
  updatePhotoHint();
  updatePhotoPreview();
}
function updatePhotoHint() {
  const photoHint = $('#s-photo-hint');
  if (!photoHint) return;
  const n = (window._submitPhotos || []).length;
  photoHint.textContent = n
    ? n + ' photo' + (n > 1 ? 's' : '') + ' ready: ' + window._submitPhotos.map(p => p.name).join(', ')
    : 'Photos of a written recipe, a dish, cookbook pages… — pick as many as you like (up to 6).';
}

/* In-page camera: uses getUserMedia so the tab never leaves the page.
   (The file-input capture approach lets Android kill the tab.) */
let _camStream = null;
async function openInPageCamera() {
  const photoHint = $('#s-photo-hint');
  // Fallback if camera API is unavailable
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    const pi = $('#s-photo');
    if (pi) { pi.setAttribute('capture', 'environment'); pi.click(); }
    return;
  }
  // Build the modal
  const modal = document.createElement('div');
  modal.id = 'cam-modal';
  modal.style.cssText = 'position:fixed;inset:0;background:#000;z-index:9999;' +
    'display:flex;flex-direction:column;align-items:center;justify-content:center';
  modal.innerHTML =
    '<video id="cam-video" playsinline muted autoplay style="width:100%;max-height:75vh;object-fit:contain;background:#000"></video>' +
    '<div style="display:flex;gap:1rem;margin-top:1rem">' +
      '<button id="cam-capture" class="btn" type="button" style="font-size:1.2rem;padding:.8rem 2rem">Capture</button>' +
      '<button id="cam-cancel" class="btn secondary" type="button">Cancel</button>' +
    '</div>' +
    '<div id="cam-status" style="color:#fff;margin-top:.75rem;font-size:.9rem"></div>';
  document.body.appendChild(modal);
  const video = $('#cam-video');
  const status = $('#cam-status');
  try {
    _camStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment' },
      audio: false
    });
    video.srcObject = _camStream;
  } catch (e) {
    if (status) status.textContent = 'Camera unavailable — falling back to file picker.';
    setTimeout(() => {
      closeInPageCamera();
      const pi = $('#s-photo');
      if (pi) { pi.removeAttribute('capture'); pi.click(); }
    }, 1200);
    return;
  }
  $('#cam-capture').onclick = async () => {
    if (status) status.textContent = 'Processing…';
    try {
      const vw = video.videoWidth, vh = video.videoHeight;
      if (!vw || !vh) throw new Error('no video frame');
      const canvas = document.createElement('canvas');
      canvas.width = vw; canvas.height = vh;
      canvas.getContext('2d').drawImage(video, 0, 0, vw, vh);
      const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.92));
      if (!blob) throw new Error('capture failed');
      await processPhotoFile(blob, 'camera-photo.jpg');
      closeInPageCamera();
    } catch (e) {
      if (status) status.textContent = 'Capture failed — try again.';
    }
  };
  $('#cam-cancel').onclick = () => { closeInPageCamera(); };
}
function closeInPageCamera() {
  if (_camStream) {
    _camStream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
    _camStream = null;
  }
  const modal = $('#cam-modal');
  if (modal) modal.remove();
}
function restoreSubmitDraft() {
  const draft = loadSubmitDraft();
  if (!draft) return;
  const urlInput = $('#s-url'), noteInput = $('#s-note'), textInput = $('#s-text'), photoHint = $('#s-photo-hint');
  if (draft.url && urlInput) urlInput.value = draft.url;
  if (draft.note && noteInput) noteInput.value = draft.note;
  if (draft.text && textInput) textInput.value = draft.text;
  if (Array.isArray(draft.photos) && draft.photos.length) {
    window._submitPhotos = draft.photos.filter(p => p && p.b64).slice(0, SUBMIT_PHOTO_MAX);
  } else if (draft.photoB64) {
    // Legacy single-photo draft.
    window._submitPhotos = [{ b64: draft.photoB64, name: draft.photoName || 'photo.jpg' }];
  } else {
    window._submitPhotos = [];
  }
  if (window._submitPhotos.length) {
    window._submitPhotoB64 = window._submitPhotos[0].b64;
    window._submitPhotoName = window._submitPhotos[0].name;
    if (photoHint) photoHint.textContent = window._submitPhotos.length + ' photo' + (window._submitPhotos.length > 1 ? 's' : '') + ' ready (restored)';
  }
  updatePhotoPreview();
}
function updatePhotoPreview() {
  const hint = $('#s-photo-hint');
  const photos = window._submitPhotos || [];
  let wrap = $('#s-photo-preview-wrap');
  if (!photos.length) {
    if (wrap) wrap.style.display = 'none';
    return;
  }
  if (!wrap && hint) {
    wrap = document.createElement('div');
    wrap.id = 's-photo-preview-wrap';
    wrap.style.cssText = 'display:flex;gap:.5rem;flex-wrap:wrap;margin-top:.5rem';
    hint.parentElement.appendChild(wrap);
  }
  if (!wrap) return;
  wrap.style.display = 'flex';
  wrap.innerHTML = '';
  photos.forEach((p, i) => {
    const cell = document.createElement('div');
    cell.style.cssText = 'position:relative;display:inline-block';
    const img = document.createElement('img');
    img.src = 'data:image/jpeg;base64,' + p.b64;
    img.alt = p.name || ('Photo ' + (i + 1));
    img.style.cssText = 'max-width:120px;border-radius:8px;display:block';
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.textContent = '×';
    rm.setAttribute('aria-label', 'Remove ' + (p.name || ('photo ' + (i + 1))));
    rm.style.cssText = 'position:absolute;top:-8px;right:-8px;width:24px;height:24px;border-radius:50%;' +
      'background:#a03d1a;color:#fff;border:none;font-size:16px;line-height:1;cursor:pointer';
    rm.onclick = () => removeSubmitPhoto(i);
    cell.appendChild(img);
    cell.appendChild(rm);
    wrap.appendChild(cell);
  });
}
function removeSubmitPhoto(i) {
  if (!Array.isArray(window._submitPhotos)) window._submitPhotos = [];
  if (typeof i === 'number') window._submitPhotos.splice(i, 1);
  else window._submitPhotos = [];
  window._submitPhotoB64 = window._submitPhotos[0] ? window._submitPhotos[0].b64 : null;
  window._submitPhotoName = window._submitPhotos[0] ? window._submitPhotos[0].name : null;
  saveSubmitDraft();
  updatePhotoHint();
  updatePhotoPreview();
  const photoInput = $('#s-photo');
  if (photoInput) photoInput.value = '';
}
// Format an ISO timestamp for the log, in the user's local timezone.
function formatLogTimestamp(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

async function loadInboxList(showAll = !!window._inboxShowAll) {
  const host = $('#inbox-list');
  if (!host) return;
  let idx = [];
  try {
    // Cache-buster: GitHub Pages aggressively caches JSON
    const r = await fetch('data/inbox/index.json?v=' + Date.now());
    if (r.ok) idx = await r.json();
  } catch (e) { /* no inbox yet */ }
  // Refresh the list every 60s while the submit page is open, preserving
  // whether the user expanded it with "Show all".
  if (!window._inboxRefreshTimer) {
    window._inboxRefreshTimer = setInterval(() => {
      if (document.getElementById('inbox-list')) loadInboxList(!!window._inboxShowAll);
      else { clearInterval(window._inboxRefreshTimer); window._inboxRefreshTimer = null; }
    }, 60000);
  }
  window._inboxShowAll = showAll;
  if (!idx.length) {
    host.innerHTML = '<p>Nothing submitted yet.</p>';
    return;
  }
  const badge = s => s === 'done' ? '✓ added'
    : s === 'failed' ? '⚠ needs attention'
    : s === 'duplicate' ? '⧉ duplicate — skipped'
    : s === 'needs_input' ? '? needs your input'
    : s === 'working' ? '… working on it' : '… in the inbox';
  const visible = (showAll ? idx.slice() : idx.slice(-10)).reverse();
  // For edit requests, show the request text: prefer the text stored inline
  // in the index summary; for older entries without it, fetch the full
  // entries — in parallel so "Show all" never freezes the page.
  const editDetails = {};
  const needsFetch = visible.filter(s => s.type === 'edit' && !s.text);
  if (needsFetch.length) {
    const fetched = await Promise.all(needsFetch.map(async s => {
      try {
        const r = await fetch('data/inbox/' + s.id + '.json?v=' + Date.now());
        if (r.ok) return [s.id, await r.json()];
      } catch (e) { /* skip */ }
      return [s.id, {}];
    }));
    for (const [id, full] of fetched) editDetails[id] = full;
  }
  const ts = s => {
    const f = formatLogTimestamp(s.created_at);
    return f ? ' <span style="color:var(--muted);font-size:0.85em">' + esc(f) + '</span>' : '';
  };
  host.innerHTML = '<ul class="pairing-list">' + visible.map(s => {
    // Edit requests get special display
    if (s.type === 'edit') {
      const full = editDetails[s.id] || {};
      const targetTitle = s.edit_target && recipeMeta(s.edit_target) ? recipeMeta(s.edit_target).title : (s.edit_target || 'recipe');
      const reqText = s.text || full.text || '';
      const preview = reqText.length > 100 ? reqText.slice(0, 97) + '…' : reqText;
      const editBadge = s.status === 'done' ? '✓ applied' : badge(s.status);
      return '<li><strong>✏️ Edit: ' + esc(targetTitle) + '</strong> — ' + editBadge +
        (preview ? '<br><span style="color:var(--muted)">"' + esc(preview) + '"</span>' : '') +
        (s.status === 'done' && s.edit_target ?
          ' → <a href="#/recipe/' + encodeURIComponent(s.edit_target) + '">view recipe</a>' : '') +
        (s.fail_reason ? ' <span style="color:var(--danger)">' + esc(s.fail_reason) + '</span>' : '') +
        ts(s) +
        '</li>';
    }
    // Direct edits (via site edit page or bridge) and deletions get their
    // own display. Direct-edit entries may carry title/actor/note from the
    // bridge auto-log.
    if (s.type === 'direct-edit') {
      const targetTitle = s.title || (s.edit_target && recipeMeta(s.edit_target) ? recipeMeta(s.edit_target).title : (s.edit_target || 'recipe'));
      // Strip the "site-editor (...)" wrapper only when it wraps the whole
      // string (alternation precedence means a plain | would over-strip).
      const cleanActor = (s.actor || '').replace(/^site-editor \((.*)\)$/, '$1').trim();
      const actor = cleanActor && cleanActor !== 'Anonymous' ? cleanActor : null;
      const note = s.note && s.note !== 'Direct edit via site' ? s.note : '';
      return '<li><strong>✏️ Edited: ' + esc(targetTitle) + '</strong> — ✓ saved' +
        (actor ? ' · <span style="color:var(--muted)">by ' + esc(actor) + '</span>' : '') +
        (note ? '<br><span style="color:var(--muted)">' + esc(note.length > 140 ? note.slice(0, 137) + '…' : note) + '</span>' : '') +
        (s.edit_target ?
          ' → <a href="#/recipe/' + encodeURIComponent(s.edit_target) + '">view recipe</a>' : '') +
        ts(s) +
        '</li>';
    }
    if (s.type === 'delete') {
      const targetTitle = s.note ? s.note.replace(/^Deleted via site: /, '') : (s.edit_target || 'recipe');
      return '<li><strong>🗑️ Deleted: ' + esc(targetTitle) + '</strong> — ✓ removed' + ts(s) + '</li>';
    }
    if (s.type === 'shopping-list') {
      const slBadge = s.status === 'done' ? '✓ items added' : badge(s.status);
      const nPhotos = Array.isArray(s.images) ? s.images.length : 1;
      const added = Array.isArray(s.items_added) && s.items_added.length
        ? '<br><span style="color:var(--muted)">' + esc(s.items_added.join(', ')) + '</span>' : '';
      return '<li><strong>🛒 Shopping list photo' + (nPhotos > 1 ? 's (' + nPhotos + ')' : '') + '</strong> — ' + slBadge + added +
        (s.fail_reason ? ' <span style="color:var(--danger)">' + esc(s.fail_reason) + '</span>' : '') +
        ts(s) + '</li>';
    }
    // Show the recipe title once it's processed
    let titlePart = '';
    if (s.recipe_id && recipeMeta(s.recipe_id)) {
      titlePart = ' → <a href="#/recipe/' + encodeURIComponent(s.recipe_id) + '">' +
        esc(recipeMeta(s.recipe_id).title) + '</a>';
    } else if (s.recipe_id) {
      titlePart = ' → <a href="#/recipe/' + encodeURIComponent(s.recipe_id) + '">view recipe</a>';
    }
    // Show what was submitted — list each piece: link, photo filename, text, note
    const parts = [];
    if (s.url) {
      const shortUrl = s.url.length > 60 ? s.url.slice(0, 57) + '…' : s.url;
      parts.push('🔗 <a href="' + esc(s.url) + '" target="_blank" rel="noopener">' + esc(shortUrl) + '</a>');
    }
    if (s.image) {
      const fname = s.image.split('/').pop();
      parts.push('📷 ' + esc(fname));
    }
    if (s.text) {
      const preview = s.text.length > 80 ? s.text.slice(0, 77) + '…' : s.text;
      parts.push('📝 <span title="' + esc(s.text.slice(0, 500)) + '">' + esc(preview) + '</span>');
    }
    if (s.note) parts.push('💬 ' + esc(s.note));
    const what = parts.length ? parts.join(' · ') : 'empty submission';
    // For duplicates, show what it's a duplicate of
    let dupPart = '';
    if (s.status === 'duplicate' && s.duplicate_of) {
      const dupTitle = recipeMeta(s.duplicate_of) ? esc(recipeMeta(s.duplicate_of).title) : esc(s.duplicate_of);
      dupPart = ' (duplicate of ' + dupTitle + ')';
    }
    return '<li><strong>' + badge(s.status) + '</strong> — ' + what + titlePart + dupPart +
      (s.fail_reason ? ' <span style="color:var(--danger)">' + esc(s.fail_reason) + '</span>' : '') +
      ts(s) +
      '</li>';
  }).join('') + '</ul>' +
    (!showAll && idx.length > 10
      ? '<p><button class="btn secondary" id="inbox-show-all">Show all (' + idx.length + ')</button></p>'
      : '') +
    (showAll
      ? '<p><button class="btn secondary" id="inbox-show-less">Show recent only</button></p>'
      : '');
  const showAllBtn = $('#inbox-show-all');
  if (showAllBtn) showAllBtn.onclick = () => loadInboxList(true);
  const showLessBtn = $('#inbox-show-less');
  if (showLessBtn) showLessBtn.onclick = () => loadInboxList(false);
}

/* ---------------- Shopping list from photos ----------------
   The photos go to the inbox as one "shopping-list" entry; the intake
   checker reads them all (typed or handwritten) and appends each line to
   the current week's manual items on the shopping list, duplicates removed. */
const SHOP_PHOTO_MAX = 6;
function pickShopListPhoto() {
  let inp = document.getElementById('shop-photo-input');
  if (!inp) {
    inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = 'image/*';
    inp.multiple = true;
    inp.id = 'shop-photo-input';
    inp.style.display = 'none';
    document.body.appendChild(inp);
    inp.addEventListener('change', async () => {
      const files = Array.from(inp.files || []);
      inp.value = '';
      if (files.length) await sendShopListPhotos(files);
    });
  }
  inp.click();
}

async function resizeImageToB64(file) {
  try {
    const img = await loadImage(await readAsDataURL(file));
    const MAX = 1600;
    const scale = Math.min(1, MAX / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.85));
    if (!blob) throw new Error('decode failed');
    return String(await readAsDataURL(blob)).split(',')[1];
  } catch (e) {
    const raw = String(await readAsDataURL(file)).split(',');
    if (!raw[1]) throw new Error('Could not read that photo — try again.');
    return raw[1];
  }
}

async function sendShopListPhotos(files) {
  const setHint = t => { const h = $('#shop-photo-hint'); if (h) h.textContent = t; };
  const cartToggle = $('#shop-fill-arons-cart');
  const fillCart = !!(cartToggle && cartToggle.checked);
  const list = Array.from(files || []).slice(0, SHOP_PHOTO_MAX);
  if (!list.length) return;
  if ((files || []).length > SHOP_PHOTO_MAX) toast('Only the first ' + SHOP_PHOTO_MAX + ' photos were sent.');
  const plural = list.length > 1;
  setHint('Sending ' + list.length + (plural ? ' photos…' : ' photo…') +
    (fillCart ? ' Aron’s cart fill is on for this list.' : ''));
  try {
    const id = 'inbox-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e4).toString(36);
    const paths = [];
    for (let i = 0; i < list.length; i++) {
      const b64 = await resizeImageToB64(list[i]);
      const p = 'data/inbox/' + id + '-' + (i + 1) + '.jpg';
      await ghPutB64(p, b64, 'Inbox shopping-list photo ' + id + ' (' + (i + 1) + '/' + list.length + ')');
      paths.push(p);
    }
    const entry = {
      id, type: 'shopping-list', url: null, image: paths[0], images: paths, file: null, note: null, text: null,
      fill_cart: fillCart,
      status: 'pending', created_at: new Date().toISOString(),
      recipe_id: null, fail_reason: null
    };
    await ghPut('data/inbox/' + id + '.json', JSON.stringify(entry, null, 2), 'Inbox shopping list ' + id);
    let idx = [];
    try { idx = JSON.parse((await ghGet('data/inbox/index.json')).text); } catch (e) { idx = []; }
    idx.push(entry);
    await ghPut('data/inbox/index.json', JSON.stringify(idx, null, 2), 'Inbox index ' + id);
    setHint((plural ? 'Photos' : 'Photo') + ' sent — the items will be added to this list within about 30 minutes.' +
      (fillCart ? ' Then the new items will be put in your Aron’s cart; you’ll get a message when it’s ready to review.' : ''));
    if (cartToggle) cartToggle.checked = false;
    toast(fillCart ? 'List sent — Aron’s cart fill is on!' : 'List photo' + (plural ? 's' : '') + ' sent!');
  } catch (e) {
    setHint('Couldn’t send ' + (plural ? 'those photos' : 'that photo') + ': ' + (e.message || e) + ' — try again.');
  }
}

/* Resize an image file to max 1600px JPEG and return its base64 (no prefix).
   Falls back to the raw bytes if the image can't be decoded. */
async function resizeFileToB64(file) {
  try {
    const img = await loadImage(await readAsDataURL(file));
    const MAX = 1600;
    const scale = Math.min(1, MAX / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.85));
    if (!blob) throw new Error('decode failed');
    return String(await readAsDataURL(blob)).split(',')[1];
  } catch (e) {
    const raw = String(await readAsDataURL(file)).split(',');
    if (!raw[1]) throw new Error('Could not read that photo — try downloading it as a JPG first.');
    return raw[1];
  }
}

async function sendSubmission() {
  const st = $('#submit-status');
  const url = $('#s-url').value.trim();
  const note = $('#s-note').value.trim();
  const text = ($('#s-text') || {}).value.trim();
  // Photos come from the draft (saved when selected, survives tab death).
  // Falls back to the file input if the draft is empty (e.g. very old flow).
  const draftPhotos = (window._submitPhotos || []).filter(p => p && p.b64);
  const inputFiles = [...(($('#s-photo').files) || [])];
  const pdfFile = (($('#s-pdf').files || [])[0] || null);
  if (!url && !draftPhotos.length && !inputFiles.length && !text && !pdfFile) {
    st.className = 'form-status error';
    st.textContent = 'Add a link, a photo, a PDF, recipe text, or a combination.';
    return;
  }
  st.className = 'form-status';
  st.textContent = 'Submitting…';
  const id = 'inbox-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e4).toString(36);
  try {
    // Photos: one inbox file per photo (draft photos are already resized;
    // files straight from the input are resized here as a fallback).
    const imagePaths = [];
    const uploadPhoto = async (b64, n) => {
      const path = 'data/inbox/' + id + '-' + n + '.jpg';
      await ghPutB64(path, b64, 'Inbox photo ' + id + ' #' + n);
      imagePaths.push(path);
    };
    if (draftPhotos.length) {
      for (let n = 0; n < draftPhotos.length; n++) {
        await uploadPhoto(draftPhotos[n].b64, n + 1);
      }
    } else if (inputFiles.length) {
      for (let n = 0; n < inputFiles.length; n++) {
        if (!inputFiles[n].size) throw new Error('That photo didn\u2019t come through — try selecting it again.');
        await uploadPhoto(await resizeFileToB64(inputFiles[n]), n + 1);
      }
    }
    const imagePath = imagePaths[0] || null;
    // PDF upload: store as-is (no resizing), checker extracts text + renders pages.
    let pdfPath = null;
    if (pdfFile) {
      if (!pdfFile.size) throw new Error('That PDF didn\u2019t come through — try selecting it again.');
      const pdfB64 = String(await readAsDataURL(pdfFile)).split(',')[1];
      if (!pdfB64) throw new Error('Could not read that PDF — try downloading it first.');
      pdfPath = 'data/inbox/' + id + '.pdf';
      await ghPutB64(pdfPath, pdfB64, 'Inbox PDF ' + id);
    }
    const entry = {
      id, url: url || null, image: imagePath, images: imagePaths, file: pdfPath, note: note || null, text: text || null,
      status: 'pending', created_at: new Date().toISOString(),
      recipe_id: null, fail_reason: null
    };
    await ghPut('data/inbox/' + id + '.json', JSON.stringify(entry, null, 2), 'Inbox submission ' + id);
    let idx = [];
    try { idx = JSON.parse((await ghGet('data/inbox/index.json')).text); } catch (e) { idx = []; }
    idx.push(entry);
    await ghPut('data/inbox/index.json', JSON.stringify(idx, null, 2), 'Inbox index ' + id);
    // The bridge throws on HTTP errors, so reaching here means the uploads succeeded.
    // No additional verification needed — GitHub Pages cache would give false negatives.
    st.className = 'form-status ok';
    st.textContent = 'Submitted — it should appear in the collection within about 30 minutes.';
    $('#s-url').value = ''; $('#s-note').value = ''; $('#s-photo').value = '';
    const pdfIn = $('#s-pdf'); if (pdfIn) pdfIn.value = '';
    const pdfH = $('#s-pdf-hint'); if (pdfH) pdfH.textContent = 'A PDF of a recipe — text and layout are both used.';
    const st2 = $('#s-text'); if (st2) st2.value = '';
    const ph = $('#s-photo-hint'); if (ph) ph.textContent = 'Photos of a written recipe, a dish, cookbook pages… — pick as many as you like (up to 6).';
    clearSubmitDraft();
    updatePhotoPreview();
    toast('Submitted!');
    loadInboxList();
  } catch (e) {
    st.className = 'form-status error';
    st.textContent = e.message === 'key'
      ? 'Couldn\u2019t submit — editing isn\u2019t set up yet.'
      : 'Submit failed: ' + e.message;
  }
}

/* ---------------- Go ---------------- */
document.addEventListener('DOMContentLoaded', boot);
