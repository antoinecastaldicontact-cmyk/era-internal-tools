// Shared data layer for the streams cockpit (not routed: underscore prefix).
// Reads the base « ERA - Reporting » server-side (tables Tracks + Songs) and keeps a
// snapshot of every daily series in a private Vercel Blob, so the page opens instantly.
//
//   Full build   : every Songs row, 16 date slices read in parallel under the Airtable
//                  limit (5 req/s per base) — about a minute, only when there is no
//                  snapshot yet or once a week (deleted rows are only seen by a full build).
//   Incremental  : rows modified since the last build (LAST_MODIFIED_TIME) + the Tracks
//                  table — one to three requests, done whenever the snapshot is > 15 min old.
//
// Field IDs, not names, so a renamed column never breaks the reading. Formulas need names:
// {Date} is the only one used (date slices). A rename shows up as airtable_422 in health.
//
// Env vars (Vercel): AIRTABLE_TOKEN (or STREAMS_AIRTABLE_TOKEN) with data.records:read on
// appN4SidhnDG2xGPc · BLOB_READ_WRITE_TOKEN (store era-streams-cockpit, private).

import { get, put } from '@vercel/blob';

export const BASE = 'appN4SidhnDG2xGPc';
const T = { tracks: 'tbl5OU6dN3E2KFQGy', songs: 'tblK07sPVNxzWEQOu' };
const F = {
  t: { name: 'fld7rgUUPVCkByruN', spotify: 'fldEjsqg4Fa7PrBW4', s4a: 'fldpzF8eOJJqKjxss' },
  s: {
    date: 'fldwWc46FN56GQmOX', daily: 'fldxG1pnJLcb2I3l7', total: 'fld83uU9JQ98QPjZT',
    play: 'fldJCyJsHZrOXRZV0', source: 'fld0Ti84H1usB7BlX', track: 'fldBUIftWJZzY1JV3',
  },
};
const SONG_FIELDS = Object.values(F.s);
const BLOB_PATH = 'streams/snapshot.json';
const VERSION = 1;
const FIRST_YEAR = 2023; // oldest rows: « Airtable avant 2024 », June 2023

export const INCREMENTAL_AFTER_MS = 15 * 60 * 1000;
export const FULL_AFTER_MS = 7 * 24 * 3600 * 1000;

export const tokenOf = (env) => env.STREAMS_AIRTABLE_TOKEN || env.AIRTABLE_TOKEN || '';

// ---------- Airtable, rate-limited ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Global spacing between request starts: 220 ms ≈ 4.5 req/s, under the 5 req/s per base.
let nextSlot = 0;
async function slot() {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + 220;
  if (at > now) await sleep(at - now);
}

async function page(token, table, params) {
  const url = new URL(`https://api.airtable.com/v0/${BASE}/${table}`);
  url.searchParams.set('pageSize', '100');
  url.searchParams.set('returnFieldsByFieldId', 'true');
  for (const [k, v] of params) url.searchParams.append(k, v);
  for (let attempt = 0; attempt < 4; attempt++) {
    await slot();
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    // 429 = 30 s penalty on the base: wait it out rather than hammering.
    if (r.status === 429) { await sleep(30500); continue; }
    if (r.status >= 500) { await sleep(1000 * (attempt + 1)); continue; }
    if (!r.ok) {
      const err = new Error(`airtable_${r.status}`);
      err.status = r.status;
      throw err;
    }
    return r.json();
  }
  const err = new Error('airtable_retries');
  err.status = 503;
  throw err;
}

async function listAll(token, table, fields, formula) {
  const out = [];
  let offset;
  do {
    const params = fields.map((f) => ['fields[]', f]);
    if (formula) params.push(['filterByFormula', formula]);
    if (offset) params.push(['offset', offset]);
    const d = await page(token, table, params);
    out.push(...d.records);
    offset = d.offset;
  } while (offset);
  return out;
}

// Runs async jobs with at most n in flight.
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  }));
  return out;
}

export async function ping(token) {
  const url = new URL(`https://api.airtable.com/v0/${BASE}/${T.tracks}`);
  url.searchParams.set('maxRecords', '1');
  url.searchParams.append('fields[]', F.t.name);
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  return r.status;
}

// ---------- dates ----------

const DAY = 86400000;
const dayNum = (iso) => Math.round(Date.parse(iso + 'T00:00:00Z') / DAY);
const isoOf = (n) => new Date(n * DAY).toISOString().slice(0, 10);
const todayParis = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(new Date());

// Display name « Artiste - Titre ». Legacy rows of the old Matrice are « Titre-Artiste »
// (one dash, no spaces): swapped. Anything else is kept as written.
export function labelOf(name) {
  const s = String(name || '').trim();
  if (s.includes(' - ')) return s;
  const parts = s.split('-');
  if (parts.length === 2 && parts[0].trim() && parts[1].trim()) return `${parts[1].trim()} - ${parts[0].trim()}`;
  return s;
}

// ---------- snapshot ----------
// tracks: [{ id, name, label, spotifyId, s4aArtistId, d0, daily: [n|null], total: {date, value} }]
// d0 = day number of daily[0]. A null is a day with a row but no daily (never a zero).

function blankTrack(rec) {
  const f = rec.fields || {};
  return {
    id: rec.id,
    name: f[F.t.name] || '',
    label: labelOf(f[F.t.name]),
    spotifyId: f[F.t.spotify] || '',
    s4aArtistId: f[F.t.s4a] || '',
    d0: null,
    daily: [],
    total: null,
  };
}

// Writes one Songs row into its track series. Returns false when the row cannot be placed.
function placeRow(byId, rec) {
  const f = rec.fields || {};
  const trackId = Array.isArray(f[F.s.track]) ? f[F.s.track][0] : null;
  const iso = f[F.s.date];
  const t = trackId && byId.get(trackId);
  if (!t || !iso) return false;
  const d = dayNum(iso);
  // A public counter at 0 is Spotify hiding it (under 1,000 plays): neither the counter nor a
  // daily computed from it is a measure. Such a row counts as a day without value.
  const masked = f[F.s.play] === 0 && f[F.s.source] === 'Make quotidien';
  const daily = !masked && typeof f[F.s.daily] === 'number' ? f[F.s.daily] : null;
  if (t.d0 == null) { t.d0 = d; t.daily = [daily]; }
  else if (d < t.d0) { t.daily = [daily, ...new Array(t.d0 - d - 1).fill(undefined), ...t.daily]; t.d0 = d; }
  else {
    const i = d - t.d0;
    while (t.daily.length < i) t.daily.push(undefined);
    t.daily[i] = daily;
  }
  // Cumulative counter: the public Spotify counter (Make) first, else total_streams (S4A cumul).
  const cum = f[F.s.play] > 0 ? f[F.s.play] : f[F.s.total] > 0 ? f[F.s.total] : null;
  if (cum != null && (!t.total || iso >= t.total.date)) t.total = { date: iso, value: cum };
  return true;
}

// undefined = no row that day (JSON writes null for both: the page reads nulls as missing).
function finish(snap) {
  for (const t of snap.tracks) {
    // Trim missing days at both ends.
    while (t.daily.length && t.daily[t.daily.length - 1] == null) t.daily.pop();
    let k = 0;
    while (k < t.daily.length && t.daily[k] == null) k++;
    if (k) { t.daily = t.daily.slice(k); t.d0 += k; }
    if (!t.daily.length) t.d0 = null;
    t.daily = t.daily.map((v) => (v == null ? null : v));
  }
  snap.tracks.sort((a, b) => a.label.localeCompare(b.label, 'fr'));
  return snap;
}

function slices() {
  const y1 = +todayParis().slice(0, 4);
  const out = [];
  for (let y = FIRST_YEAR; y <= y1; y++) {
    for (let q = 0; q < 4; q++) out.push(`AND(YEAR({Date})=${y},MONTH({Date})>=${q * 3 + 1},MONTH({Date})<=${q * 3 + 3})`);
  }
  return out;
}

export async function buildFull(token) {
  const started = Date.now();
  const trackRecs = await listAll(token, T.tracks, Object.values(F.t));
  const parts = await pool(slices(), 4, (formula) => listAll(token, T.songs, SONG_FIELDS, formula));
  const byId = new Map(trackRecs.map((r) => [r.id, blankTrack(r)]));
  let rows = 0, orphans = 0;
  for (const recs of parts) for (const rec of recs) { rows++; if (!placeRow(byId, rec)) orphans++; }
  const now = new Date().toISOString();
  return finish({
    v: VERSION, builtAt: now, fullAt: now, mode: 'full', buildMs: Date.now() - started,
    rows, orphans, tracks: [...byId.values()],
  });
}

export async function buildIncremental(token, snap) {
  const started = Date.now();
  // 15 min of overlap: a row written during the previous build is read again (idempotent).
  const since = new Date(Date.parse(snap.builtAt) - INCREMENTAL_AFTER_MS).toISOString();
  const [trackRecs, recs] = await Promise.all([
    listAll(token, T.tracks, Object.values(F.t)),
    listAll(token, T.songs, SONG_FIELDS, `IS_AFTER(LAST_MODIFIED_TIME(), '${since}')`),
  ]);
  const old = new Map(snap.tracks.map((t) => [t.id, t]));
  const byId = new Map();
  for (const r of trackRecs) {
    const fresh = blankTrack(r);
    const prev = old.get(r.id);
    // Keep the series, refresh the identity (a renamed title keeps its history: keyed by record ID).
    byId.set(r.id, prev ? { ...prev, name: fresh.name, label: fresh.label, spotifyId: fresh.spotifyId, s4aArtistId: fresh.s4aArtistId } : fresh);
  }
  let orphans = 0;
  for (const rec of recs) if (!placeRow(byId, rec)) orphans++;
  return finish({
    ...snap, builtAt: new Date().toISOString(), mode: 'incremental', buildMs: Date.now() - started,
    changed: recs.length, orphansLast: orphans, tracks: [...byId.values()],
  });
}

// ---------- blob ----------

export async function readSnapshot() {
  const r = await get(BLOB_PATH, { access: 'private', useCache: false });
  if (!r || !r.stream) return null;
  try {
    const snap = JSON.parse(await new Response(r.stream).text());
    return snap && snap.v === VERSION ? snap : null;
  } catch (e) {
    return null;
  }
}

export async function writeSnapshot(snap) {
  await put(BLOB_PATH, JSON.stringify(snap), {
    access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json', cacheControlMaxAge: 60,
  });
}

// Snapshot as fresh as the rules allow. Returns { snap, did, error }.
//   did: 'none' | 'full' | 'incremental' | 'stale' (refresh failed, older snapshot served)
export async function freshSnapshot(token, { forceFull = false, minAgeMs = INCREMENTAL_AFTER_MS } = {}) {
  let snap = forceFull ? null : await readSnapshot();
  if (!snap) {
    snap = await buildFull(token);
    await writeSnapshot(snap);
    return { snap, did: 'full' };
  }
  const age = Date.now() - Date.parse(snap.builtAt);
  if (age < minAgeMs) return { snap, did: 'none' };
  try {
    const next = await buildIncremental(token, snap);
    await writeSnapshot(next);
    return { snap: next, did: 'incremental' };
  } catch (e) {
    return { snap, did: 'stale', error: String(e.message || e) };
  }
}

export const needsFull = (snap) => !snap || Date.now() - Date.parse(snap.fullAt) > FULL_AFTER_MS;

// Counts only (health, cron): no stream figure leaves without the admin key.
export function summary(snap) {
  if (!snap) return null;
  let last = null, first = null, days = 0;
  for (const t of snap.tracks) {
    if (t.d0 == null) continue;
    const a = isoOf(t.d0), b = isoOf(t.d0 + t.daily.length - 1);
    if (!first || a < first) first = a;
    if (!last || b > last) last = b;
    days += t.daily.length;
  }
  return {
    builtAt: snap.builtAt, fullAt: snap.fullAt, mode: snap.mode, buildMs: snap.buildMs,
    tracks: snap.tracks.length, tracksWithData: snap.tracks.filter((t) => t.d0 != null).length,
    rows: snap.rows, orphans: snap.orphans, trackDays: days, firstDay: first, lastDay: last,
    missingDaily: snap.tracks.reduce((s, t) => s + t.daily.filter((v) => v == null).length, 0),
  };
}
