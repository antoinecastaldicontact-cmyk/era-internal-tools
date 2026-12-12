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
// Archive     : Songs rows moved out of Airtable (the base is capped at ~50,000 records) into a
//                private Blob file. The cockpit keeps showing them: every full build lays the
//                archive under the live rows. See ARCHIVE_RULES.
//
// Env vars (Vercel): AIRTABLE_TOKEN (or STREAMS_AIRTABLE_TOKEN) with data.records:read on
// appN4SidhnDG2xGPc (data.records:write for the archive) · BLOB_READ_WRITE_TOKEN (store
// era-streams-cockpit, private). No stream figure is ever written to the repo.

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
const ARCHIVE_PATH = 'streams/archive.json';
// 2: a missing daily no longer erases a known one (archive under live rows). Bumping it forces
// one full rebuild.
const VERSION = 2;
const ARCHIVE_VERSION = 1;

// Rows to move from Airtable to the archive. A rule runs at each daily refresh until no Airtable
// row matches it any more, then it is marked done in the archive file. A row is deleted from
// Airtable only after the archive written to the Blob has been read back with it.
// The formula looks for the title name inside the link text (Airtable wraps a name holding a comma
// in quotes, so an equality test misses it); the record IDs below are checked again on every row,
// so a homonym or a renamed title is skipped, never mismatched.
// A row carrying the public counter (playcount_public) stays: Make computes the next daily from it.
export const ARCHIVE_RULES = [
  {
    // « -b » : the first pass (12/12) missed Summer 80 (name with a comma) and closed the rule.
    id: '2026-12-12-petits-titres-avant-2024-b',
    why: 'Base au plafond Airtable : historique S4A (importé le 11/12/2026) des 7 plus petits titres sortis avant 2024',
    source: 'S4A export',
    tracks: {
      recFEU8NDBzqtj6Mg: 'Menso, Soown - Summer 80',
      recy4ftpu4wea4xEF: 'Jon Norris - Midas Touch',
      reclH1ndprQP2DBuM: 'Jon Norris - One Touch',
      receB9bDW63Bv6jmG: "Jamy Nox - Don't Give Up",
      recsEOy90yzUPAyaY: 'Jamy Nox - Bizcochito',
      recjwwYIqzy1exaTl: 'The Good Son - My Heart',
      rec7icBnRwmFMOjP0: 'Menso - All The Time',
    },
  },
  {
    // 12/12/2026, décision d'Antoine : Airtable ne garde que les 90 derniers jours. Lecteurs vérifiés
    // le 12/12 : relevé Make (J-2, J-3), revue du lundi (17 jours, gates jusqu'à J+24), tri ads
    // (14 jours) ; aucune automatisation ni interface dans la base. Règle permanente : chaque jour,
    // les lignes qui passent les 90 jours partent dans l'archive.
    id: 'plus-de-90-jours',
    why: 'Airtable garde les 90 derniers jours ; l\'historique complet vit dans l\'archive',
    olderThanDays: 90,
  },
];
// Rows read per pass for an age rule: what the time budget can delete (10 per request, 4.5/s).
const ARCHIVE_PASS_MAX = 6000;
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

// max: stop after that many records (the archive reads only what one pass can delete).
async function listAll(token, table, fields, formula, max = Infinity) {
  const out = [];
  let offset;
  do {
    const params = fields.map((f) => ['fields[]', f]);
    if (formula) params.push(['filterByFormula', formula]);
    if (offset) params.push(['offset', offset]);
    const d = await page(token, table, params);
    out.push(...d.records);
    offset = d.offset;
  } while (offset && out.length < max);
  return out;
}

// Deletes up to 10 Songs records (Airtable limit per request). Returns how many were deleted.
async function deleteSongs(token, ids) {
  const url = new URL(`https://api.airtable.com/v0/${BASE}/${T.songs}`);
  for (const id of ids) url.searchParams.append('records[]', id);
  for (let attempt = 0; attempt < 4; attempt++) {
    await slot();
    const r = await fetch(url, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
    if (r.status === 429) { await sleep(30500); continue; }
    if (r.status >= 500) { await sleep(1000 * (attempt + 1)); continue; }
    if (!r.ok) {
      const err = new Error(`airtable_delete_${r.status}`);
      err.status = r.status;
      throw err;
    }
    const d = await r.json();
    return (d.records || []).filter((x) => x.deleted).length;
  }
  const err = new Error('airtable_retries');
  err.status = 503;
  throw err;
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
    // A row without daily never erases a daily already known for that day (e.g. a Make row
    // created over an archived S4A day): empty means « not read », not « zero ».
    if (daily != null || typeof t.daily[i] !== 'number') t.daily[i] = daily;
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

// archive: the archive file (or null). Archived rows go in first, live rows on top: on the same
// day the live Airtable row wins.
export async function buildFull(token, archive = null) {
  const started = Date.now();
  const trackRecs = await listAll(token, T.tracks, Object.values(F.t));
  const parts = await pool(slices(), 4, (formula) => listAll(token, T.songs, SONG_FIELDS, formula));
  const byId = new Map(trackRecs.map((r) => [r.id, blankTrack(r)]));
  const live = new Set();
  for (const recs of parts) for (const rec of recs) live.add(rec.id);
  let archived = 0;
  for (const row of (archive && archive.rows) || []) {
    if (live.has(row[0])) continue;
    if (placeRow(byId, fromCompact(row))) archived++;
  }
  let rows = 0, orphans = 0;
  for (const recs of parts) for (const rec of recs) { rows++; if (!placeRow(byId, rec)) orphans++; }
  const now = new Date().toISOString();
  return finish({
    v: VERSION, builtAt: now, fullAt: now, mode: 'full', buildMs: Date.now() - started,
    rows, archived, orphans, tracks: [...byId.values()],
  });
}

// Full build with the archive read from the Blob.
export async function buildFullArchived(token) {
  return buildFull(token, await readArchive());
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

// ---------- archive ----------
// File: { v, updatedAt, done: { ruleId: iso }, rows: [[id, trackId, date, daily, total, play, source]] }
// Same fields as a Songs row, by position, nulls kept as nulls.

const compact = (rec) => {
  const f = rec.fields || {};
  const n = (v) => (typeof v === 'number' ? v : null);
  return [rec.id, Array.isArray(f[F.s.track]) ? f[F.s.track][0] : null, f[F.s.date] || null,
    n(f[F.s.daily]), n(f[F.s.total]), n(f[F.s.play]), f[F.s.source] || null];
};

function fromCompact([id, trackId, date, daily, total, play, source]) {
  const fields = { [F.s.track]: trackId ? [trackId] : undefined, [F.s.date]: date || undefined };
  if (daily != null) fields[F.s.daily] = daily;
  if (total != null) fields[F.s.total] = total;
  if (play != null) fields[F.s.play] = play;
  if (source) fields[F.s.source] = source;
  return { id, fields };
}

const emptyArchive = () => ({ v: ARCHIVE_VERSION, updatedAt: null, done: {}, rows: [] });

export async function readArchive() {
  const r = await get(ARCHIVE_PATH, { access: 'private', useCache: false });
  if (!r || !r.stream) return emptyArchive();
  const a = JSON.parse(await new Response(r.stream).text());
  if (!a || a.v !== ARCHIVE_VERSION || !Array.isArray(a.rows)) throw new Error('archive_unreadable');
  return { done: {}, ...a };
}

async function writeArchive(a) {
  await put(ARCHIVE_PATH, JSON.stringify(a), {
    access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json', cacheControlMaxAge: 60,
  });
}

// One archive pass at a time: two passes writing the archive file at once could drop each other's
// rows after deleting them from Airtable. Best-effort lock in the Blob (write a token, read it back);
// a lock older than 6 min is stale (a pass lasts at most 300 s).
const LOCK_PATH = 'streams/archive.lock';
export async function acquireArchiveLock() {
  try {
    const r = await get(LOCK_PATH, { access: 'private', useCache: false });
    if (r && r.stream) {
      const l = JSON.parse(await new Response(r.stream).text());
      if (l && Date.now() - Date.parse(l.at) < 6 * 60 * 1000) return null;
    }
  } catch (e) { /* unreadable lock = no lock */ }
  const token = Math.random().toString(36).slice(2) + Date.now().toString(36);
  await put(LOCK_PATH, JSON.stringify({ token, at: new Date().toISOString() }), {
    access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json', cacheControlMaxAge: 60,
  });
  const r = await get(LOCK_PATH, { access: 'private', useCache: false });
  const l = r && r.stream ? JSON.parse(await new Response(r.stream).text()) : null;
  return l && l.token === token ? token : null;
}
export async function releaseArchiveLock() {
  await put(LOCK_PATH, JSON.stringify({ token: null, at: '1970-01-01T00:00:00.000Z' }), {
    access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json', cacheControlMaxAge: 60,
  });
}

const formulaString = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

// One pass of the pending rules: read the matching Airtable rows, add them to the archive, read
// the archive back, then delete from Airtable only the rows found in it, 10 per request, until
// the deadline. The next pass picks up what is left. Counts only, never a stream figure.
export async function archiveStep(token, { deadline = Date.now() + 120000, io = { read: readArchive, write: writeArchive } } = {}) {
  const archive = await io.read();
  const done = { ...(archive.done || {}) };
  const pending = ARCHIVE_RULES.filter((r) => !done[r.id]);
  if (!pending.length) return null;

  const found = [];
  const seen = new Set();
  let cutoff = null;
  for (const rule of pending) {
    let recs;
    if (rule.olderThanDays) {
      // Permanent rule, never marked done. The cutoff is a plain date, checked again on every row.
      cutoff = isoOf(dayNum(todayParis()) - rule.olderThanDays);
      recs = (await listAll(token, T.songs, SONG_FIELDS, `IS_BEFORE({Date},'${cutoff}')`, ARCHIVE_PASS_MAX))
        .filter((rec) => { const d = (rec.fields || {})[F.s.date]; return d && d < cutoff; });
    } else {
      const byName = Object.values(rule.tracks).map((n) => `FIND(${formulaString(n)},ARRAYJOIN({Track}))>0`);
      const formula = `AND({source}=${formulaString(rule.source)},OR(${byName.join(',')}))`;
      recs = (await listAll(token, T.songs, SONG_FIELDS, formula)).filter((rec) => {
        const f = rec.fields || {};
        const t = Array.isArray(f[F.s.track]) ? f[F.s.track][0] : null;
        const counter = typeof f[F.s.play] === 'number' && f[F.s.play] > 0;
        return t && rule.tracks[t] && f[F.s.source] === rule.source && !counter;
      });
      if (!recs.length) done[rule.id] = new Date().toISOString();
    }
    for (const rec of recs) if (!seen.has(rec.id)) { seen.add(rec.id); found.push(rec); }
  }

  const rows = new Map(archive.rows.map((r) => [r[0], r]));
  for (const rec of found) rows.set(rec.id, compact(rec));
  await io.write({ v: ARCHIVE_VERSION, updatedAt: new Date().toISOString(), done, rows: [...rows.values()] });
  const saved = new Set((await io.read()).rows.map((r) => r[0]));
  const toDelete = found.map((r) => r.id).filter((id) => saved.has(id));

  let deleted = 0, error = null;
  try {
    for (let i = 0; i < toDelete.length && Date.now() < deadline; i += 10) {
      deleted += await deleteSongs(token, toDelete.slice(i, i + 10));
    }
  } catch (e) {
    error = String(e.message || e);
  }
  return {
    rules: pending.map((r) => r.id), done: Object.keys(done), cutoff, archivedRows: saved.size,
    foundInAirtable: found.length, notSaved: found.length - toDelete.length, deleted,
    remaining: toDelete.length - deleted, error,
  };
}

// Snapshot as fresh as the rules allow. Returns { snap, did, error }.
//   did: 'none' | 'full' | 'incremental' | 'stale' (refresh failed, older snapshot served)
export async function freshSnapshot(token, { forceFull = false, minAgeMs = INCREMENTAL_AFTER_MS } = {}) {
  let snap = forceFull ? null : await readSnapshot();
  if (!snap) {
    snap = await buildFullArchived(token);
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
    rows: snap.rows, archived: snap.archived || 0, orphans: snap.orphans, trackDays: days, firstDay: first, lastDay: last,
    missingDaily: snap.tracks.reduce((s, t) => s + t.daily.filter((v) => v == null).length, 0),
  };
}
