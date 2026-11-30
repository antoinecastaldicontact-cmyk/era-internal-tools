// /api/release?action=…  — release form backend (one function, routed by `action`).
//
//   GET  mint&r=rec…        Airtable automation: creates the artist link when Pipeline = « Lien à envoyer ».
//                           Writes the link into Airtable only, never returns it.
//   GET  config&t=…         Prefill + current draft for the artist link.
//   POST save&t=…           { data, progress } — draft, any time.
//   POST search&t=…         { kind: 'artist'|'person', q } — artists: public profile; people: names only.
//   POST upload-start&t=…   { files: [{ name, size, type, kind, label }] } — Drive sessions + upload tokens.
//   POST chunk              raw bytes (<= 4 MB), headers X-Upload-Token / X-Chunk-Start / X-Total-Size.
//   POST artwork&t=…        { contentType, filename, base64 } — artwork preview in Airtable (reduced JPEG).
//   POST submit&t=…         { data } — final release: validate, write Airtable, archive, notify.
//   GET  correction&r=rec…  Airtable automation: mails ERA's Correction Note + the form link to the
//                           rightholders when Pipeline = « Correction demandée ».
//   GET  contract&r=rec…    Airtable automation: contract draft when Pipeline = « QC validé » and
//                           Draft Contrat Link is empty. Writes the link into Airtable, never returns terms.
//
// Env: AIRTABLE_TOKEN, RELEASE_SIGNING_SECRET, RELEASE_APPS_SCRIPT_URL, RELEASE_APPS_SCRIPT_SECRET,
//      RELEASE_NOTIFY_EMAILS (optional), RELEASE_PUBLIC_BASE (optional).

import { T, F, FN, PIPELINE, LOCKED, RELEASE_TYPE, PUBLISHER_CHOICE, q, find, findAll, get, create, update, uploadAttachment, recordUrl, ISRC_PREFIX, ROYALTIES } from './_release/airtable.js';
import { driveConfigured, rootFolderId, ensureFolder, folderInfo, startResumable, putChunk, isDriveSessionUrl, uploadSmall, sendMail, shareFolder, createContract } from './_release/google.js';
import { contractTags, CONTRACT_TEMPLATE_ID, CONTRACTS_FALLBACK_FOLDER } from './_release/contract.js';
import { renderMail } from './_release/mail.js';
import { signLink, readLink, signUpload, readUpload } from './_release/token.js';
import { validate, clampData, FILE_KINDS, MASTERING, MAX_FILE_BYTES, MAX_FILES, personName, isInstrumental } from '../release-form/rules.js';

const MAX_CHUNK = 4 * 1024 * 1024;
const REC = /^rec[A-Za-z0-9]{14}$/;
const clean = (v, max = 300) => String(v ?? '').trim().slice(0, max);
const isEmail = (v) => /^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(String(v || '').trim());
const nowIso = () => new Date().toISOString();
const parisDate = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(new Date());
const parisStamp = () => new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', dateStyle: 'short', timeStyle: 'short' }).format(new Date());

class HttpError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}

async function readJson(req, limit = 4_200_000) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, 'Request too large.');
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { throw new HttpError(400, 'Unreadable request.'); }
}

function baseUrl(req) {
  if (process.env.RELEASE_PUBLIC_BASE) return process.env.RELEASE_PUBLIC_BASE.replace(/\/$/, '');
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const proto = req.headers['x-forwarded-proto'] || 'https';
  return `${proto}://${host}`;
}

// The link must be valid AND still be the one stored on the record (regenerating revokes the old one).
async function loadTrack(t) {
  let p;
  try { p = readLink(t); } catch { throw new HttpError(403, 'This link is not valid. Ask ERA for a new one.'); }
  let track;
  try { track = await get(T.tracks, p.r); } catch { throw new HttpError(404, 'Release not found. Ask ERA for a new link.'); }
  const link = String(track.fields?.[F.track.formLink] || '');
  if (!link.includes(String(t))) throw new HttpError(403, 'This link has been replaced. Ask ERA for the new one.');
  return track;
}

const isLocked = (track) => LOCKED.includes(track.fields?.[F.track.pipeline]);

function titleFromProduct(product, artistNames) {
  const s = String(product || '').trim();
  const i = s.indexOf(' - ');
  if (i < 0) return s;
  const head = s.slice(0, i).toLowerCase();
  if (!artistNames.length || artistNames.some(n => head.includes(String(n).toLowerCase()))) return s.slice(i + 3).trim();
  return s;
}

function personSummary(rec) {
  const f = rec.fields || {};
  const missing = [];
  if (!isEmail(f[F.person.email])) missing.push('email');
  if (!clean(f[F.person.address], 2000)) missing.push('address');
  if (!f[F.person.nationality]) missing.push('nationality');
  return { id: rec.id, name: clean(f[F.person.name], 150), missing };
}

// Rich text from Airtable comes back as markdown with a trailing newline.
// Rich text comes back as Markdown: « laivmusic\_ » must read « laivmusic_ », or every save would log a false change.
const plain = (v) => String(v ?? '').replace(/\r/g, '').replace(/\\([\\`*_{}[\]()#+\-.!>~|<])/g, '$1').trim();
const thumb = (att) => (att || []).find(a => /^image\//.test(a.type || ''))?.thumbnails?.large?.url || null;

// Public artist profile: safe to show to anyone holding a release link, editable in the form.
const ARTIST_PROFILE = [
  ['spotify', 'spotifyId', 'Spotify', 300], ['apple', 'apple', 'Apple Music', 300], ['instagram', 'instagram', 'Instagram', 300],
  ['tiktok', 'tiktok', 'TikTok', 300], ['youtube', 'youtube', 'YouTube', 300], ['soundcloud', 'soundcloud', 'SoundCloud', 300],
  ['bio', 'bio', 'Bio', 3000],
];
const URL_FIELDS = new Set(['apple', 'youtube', 'soundcloud']);
function artistProfile(rec) {
  const f = rec.fields || {};
  const out = { id: rec.id, name: clean(f[F.artist.name], 150) };
  for (const [k, key, , max] of ARTIST_PROFILE) out[k] = clean(plain(f[F.artist[key]]), max);
  out.photo = thumb(f[F.artist.photos]) || thumb(f[F.artist.presskit]);
  return out;
}
// Airtable url fields: keep only something that reads as a link.
function profileValue(k, v, max) {
  const t = clean(v, max);
  if (!t || !URL_FIELDS.has(k)) return t;
  if (/^https?:\/\//i.test(t)) return t;
  if (/^[\w-]+(\.[\w-]+)+\//.test(t)) return 'https://' + t;
  return '';
}

// Full details, only for the people ERA already links to the release's main artists
// (set by ERA on the Airtable record, never by the form): the artist sees and edits their own team.
function personDetails(rec) {
  const f = rec.fields || {};
  const pub = f[F.person.anyPublishers];
  const proName = clean(f[F.person.proName], 100);
  const ipi = clean(f[F.person.ipi], 40);
  return {
    ...personSummary(rec), owned: true,
    legalName: clean(f[F.person.name], 150), alias: clean(plain(f[F.person.alias]), 150),
    email: clean(f[F.person.email], 200), phone: clean(f[F.person.phone], 40),
    address: clean(plain(f[F.person.address]), 600), nationality: clean(f[F.person.nationality], 20),
    pro: proName || ipi ? 'yes' : '', proName, ipi,
    publisher: pub === PUBLISHER_CHOICE.yes ? 'yes' : pub === PUBLISHER_CHOICE.no ? 'no' : '',
    publisherInfo: clean(plain(f[F.person.publishersInfo]), 1000),
  };
}
async function ownedPeople(track) {
  const mainIds = (track.fields?.[F.track.mainArtist] || []).slice(0, 4);
  const mains = (await Promise.all(mainIds.map(id => get(T.artists, id).catch(() => null)))).filter(Boolean);
  const ids = [...new Set(mains.flatMap(a => a.fields?.[F.artist.rightholders] || []))].slice(0, 12);
  return { mains, ids: new Set(ids), people: (await Promise.all(ids.map(id => get(T.people, id).catch(() => null)))).filter(Boolean) };
}
const PERSON_LABELS = {
  [F.person.name]: 'Nom légal', [F.person.email]: 'Email', [F.person.address]: 'Adresse', [F.person.nationality]: 'Nationalité',
  [F.person.alias]: 'Alias', [F.person.phone]: 'WhatsApp', [F.person.proName]: 'Société de gestion', [F.person.ipi]: 'IPI',
  [F.person.anyPublishers]: 'Éditeur', [F.person.publishersInfo]: 'Infos éditeur',
};

// ---------- ISRC ----------

// FX-R83 (ERA's SCPP prefix) + year of assignment (YY, Paris) + 5-digit designation. The designation
// is the track's AutoNumber (unique, never reused), unless that code is already taken: every code
// already used for this year counts, in the catalog (ISRC field) and in the distributor statements
// (Royalties › Projects), so codes generated by hand or by the old ISRC (auto) formula are never
// reused. A taken code moves to the next free designation above everything used. A track that
// already has an ISRC (ERA's or an external one typed by hand) is never touched.
async function usedDesignations(prefix) {
  const re = new RegExp(prefix + '(\\d{5})', 'g');
  const used = new Set();
  const add = (v) => { for (const m of String(v || '').toUpperCase().replace(/-/g, '').matchAll(re)) used.add(Number(m[1])); };
  for (const r of await findAll(T.tracks, `FIND(${q(prefix)}, ${FN.isrc})`, { fields: [F.track.isrc] })) add(r.fields?.[F.track.isrc]);
  let statements = true;
  try {
    const rows = await findAll(ROYALTIES.projects, `FIND(${q(prefix)}, ${ROYALTIES.isrcsName})`, { fields: [ROYALTIES.isrcs], base: ROYALTIES.base });
    for (const r of rows) add(r.fields?.[ROYALTIES.isrcs]);
  } catch { statements = false; }
  return { used, statements };
}

async function assignIsrc(track) {
  const f = track.fields || {};
  if (f[F.track.isrc]) return { isrc: f[F.track.isrc], assigned: false };
  const n = Number(f[F.track.autoNumber]);
  if (!Number.isInteger(n) || n < 1 || n > 99999) return { isrc: null, assigned: false, note: 'AutoNumber illisible : ISRC non attribué' };
  const yy = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', year: '2-digit' }).format(new Date());
  const prefix = ISRC_PREFIX + yy;
  const { used, statements } = await usedDesignations(prefix);
  let d = n;
  if (used.has(d)) { d = Math.max(n, ...used) + 1; while (used.has(d)) d++; }
  if (d > 99999) return { isrc: null, assigned: false, note: `plus de désignation libre pour ${prefix} : ISRC non attribué` };
  const isrc = prefix + String(d).padStart(5, '0');
  await update(T.tracks, track.id, { [F.track.isrc]: isrc });
  f[F.track.isrc] = isrc;
  const notes = [];
  if (d !== n) notes.push(`${prefix}${String(n).padStart(5, '0')} déjà utilisé : désignation libre suivante`);
  if (!statements) notes.push('relevés Royalties non consultés, contrôle fait sur le catalogue seul');
  return { isrc, assigned: true, note: notes.join(' ; ') };
}

// Each extra version delivered in the form (Extended, Radio Edit…) becomes its own track record with
// its own ISRC: same credits, splits, artwork and Drive folder as the main track. Found again by name
// on a resubmission, so a correction never creates a second record.
const VERSION_SHARED = ['genre', 'language', 'explicit', 'bpm', 'key', 'releaseType', 'lyrics', 'mastering', 'mixEngineer', 'extraMeta',
  'composersText', 'lyricistsText', 'producersText', 'mainArtist', 'secondaryArtist', 'rightholders', 'splitMaster', 'splitEdition'];
async function syncVersions(track, data, fields) {
  const files = (data.files || []).filter(f => f.kind === 'version' && f.status === 'done');
  const base = clean(track.fields?.[F.track.name], 150);
  const lines = [];
  for (const vf of files) {
    const label = clean(vf.label || String(vf.name || '').replace(/\.wav$/i, ''), 80) || 'Version';
    const name = `${base} (${label})`;
    const shared = {};
    for (const k of VERSION_SHARED) if (F.track[k] in fields) shared[F.track[k]] = fields[F.track[k]];
    shared[F.track.releaseDate] = track.fields?.[F.track.releaseDate] || null;
    shared[F.track.driveFolder] = track.fields?.[F.track.driveFolder] || null;
    const art = (track.fields?.[F.track.artwork] || []).filter(a => a.url).map(a => ({ url: a.url, filename: a.filename }));
    const existing = await find(T.tracks, `${FN.trackName} = ${q(name)}`, { maxRecords: 1, fields: [F.track.name] });
    let id, verb;
    if (existing.length) {
      id = existing[0].id; verb = 'mise à jour';
      await update(T.tracks, id, { ...shared, [F.track.version]: label });
    } else {
      verb = 'créée';
      id = (await create(T.tracks, {
        ...shared, [F.track.name]: name, [F.track.version]: label, ...(art.length ? { [F.track.artwork]: art } : {}),
        [F.track.pipeline]: PIPELINE.submitted,
        [F.track.qcFlags]: `• Version créée par le formulaire de « ${base} » (fichier : ${clean(vf.name, 150)}). Mêmes crédits, splits, artwork et dossier Drive que le titre principal.`,
      })).id;
    }
    const isrc = await assignIsrc(await get(T.tracks, id));
    lines.push(`Version ${verb} : « ${name} » · ISRC ${isrc.isrc || 'non attribué'}${isrc.note ? ` (${isrc.note})` : ''} · ${recordUrl(T.tracks, id)}`);
  }
  return lines;
}

// Next steps sent to the rightholders with the recap. Edit here when the process changes.
const NEXT_STEPS = [
  'ERA checks every element: audio, artwork, metadata, credits and splits. If something needs changing, you receive an email with ERA\'s note and the form reopens at the same link.',
  'ERA prepares the contract and sends it to the rightholders for signature.',
  'Once signed, ERA delivers the release to the streaming platforms for the release date and plans the launch with the artist.',
];

// ---------- actions ----------

async function mint(req, res) {
  const r = String(req.query.r || '');
  const page = (msg) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(`<!doctype html><meta charset="utf-8"><title>ERA</title><body style="font:15px system-ui;background:#050507;color:#e8e8f0;padding:40px">${msg}</body>`);
  };
  if (!REC.test(r)) return page('Nothing to do.');
  let track;
  try { track = await get(T.tracks, r); } catch { return page('Nothing to do.'); }
  if (track.fields?.[F.track.pipeline] !== PIPELINE.toSend) return page('Nothing to do: Pipeline is not « Lien à envoyer ».');
  let isrc;
  try { isrc = await assignIsrc(track); } catch (e) { isrc = { note: `ISRC non attribué (${e.message})` }; }
  const url = `${baseUrl(req)}/release-form/?t=${signLink(r)}`;
  await update(T.tracks, r, { [F.track.formLink]: url, [F.track.pipeline]: PIPELINE.sent });
  const isrcLine = isrc.isrc ? ` ISRC: ${isrc.isrc}${isrc.assigned ? ' (assigned now)' : ''}${isrc.note ? ` (${isrc.note})` : ''}.` : isrc.note ? ` ${isrc.note}.` : '';
  const html = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return page('Link created. It is in the « Form Link » field in Airtable.' + html(isrcLine));
}

async function config(req, res) {
  const track = await loadTrack(req.query.t);
  const f = track.fields || {};
  const { mains, people } = await ownedPeople(track);
  const mainArtists = mains.map(artistProfile);
  const photosOnFile = mains.some(a => (a.fields?.[F.artist.photos] || []).length > 0 || (a.fields?.[F.artist.presskit] || []).length > 0);
  let data = null;
  try { data = f[F.track.formData] ? JSON.parse(f[F.track.formData]) : null; } catch { data = null; }
  if (data) delete data._notified;
  const type = String(f[F.track.releaseType] || '').trim();
  return res.status(200).json({
    productName: clean(f[F.track.name], 200),
    title: titleFromProduct(f[F.track.name], mainArtists.map(a => a.name)),
    releaseDate: f[F.track.releaseDate] || null,
    isrc: clean(f[F.track.isrc], 20) || null,
    releaseType: type === 'EP' ? 'EP' : 'Single',
    artworkUrl: thumb(f[F.track.artwork]),
    mainArtists,
    knownPeople: people.map(personDetails),
    photosOnFile,
    status: f[F.track.pipeline] || '',
    locked: isLocked(track),
    correctionNote: f[F.track.pipeline] === PIPELINE.correction ? clean(f[F.track.correctionNote], 3000) : '',
    submittedAt: f[F.track.formSubmittedAt] || null,
    driveFolder: isLocked(track) ? (f[F.track.driveFolder] || null) : null,
    data,
  });
}

async function save(req, res) {
  const track = await loadTrack(req.query.t);
  if (isLocked(track)) throw new HttpError(409, 'This release has been submitted. ERA will reopen it if something needs changing.');
  const b = await readJson(req);
  const data = clampData(b.data);
  delete data._notified;   // server-owned: who already got the « in progress » note
  const progress = Math.max(0, Math.min(100, Number(b.progress) || 0));
  // « Save draft » pressed by the artist (not the autosave): each rightholder gets a short note,
  // once per release (a second click never mails the same person again).
  let notified = notifiedEmails(track);
  let mailed = 0;
  if (b.manual === true) {
    try { const r = await draftMails(track, data, notified); mailed = r.sent; notified = r.notified; }
    catch (e) { console.error('[release save] draft mails', e.message); }
  }
  const fields = {
    [F.track.formData]: JSON.stringify({ ...data, _notified: notified }),
    [F.track.formProgress]: progress / 100,
    [F.track.formLastSaved]: nowIso(),
  };
  const st = track.fields?.[F.track.pipeline];
  if (!st || st === PIPELINE.toSend || st === PIPELINE.sent) fields[F.track.pipeline] = PIPELINE.draft;
  await update(T.tracks, track.id, fields);
  return res.status(200).json({ ok: true, savedAt: fields[F.track.formLastSaved], mailed });
}

// Emails already sent the « release form in progress » note, kept inside Form Data (JSON).
function notifiedEmails(track) {
  try { const d = JSON.parse(track.fields?.[F.track.formData] || '{}'); return Array.isArray(d._notified) ? d._notified.filter(isEmail) : []; }
  catch { return []; }
}

// Rightholders of the master split with an email: typed in the form, else the one ERA has on file.
async function rightholderContacts(data) {
  const people = data.people || {};
  const out = new Map();
  for (const row of data.rightholders || []) {
    const p = people[row.key];
    if (!p) continue;
    let email = clean(p.email, 200).toLowerCase();
    let name = personName(p);
    if (p.id && (!isEmail(email) || !name)) {
      try {
        const r = await get(T.people, p.id);
        if (!isEmail(email)) email = clean(r.fields?.[F.person.email], 200).toLowerCase();
        name = name || clean(r.fields?.[F.person.name], 150);
      } catch { /* record gone */ }
    }
    if (isEmail(email) && !out.has(email)) out.set(email, { email, name, share: Number(row.share) || 0 });
  }
  return [...out.values()];
}

// « 2026-12-20 » → « 20 December 2026 » (en-GB, as on every artist-facing page).
const longDate = (iso) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : '';
};
const releaseTitle = (track, data) => clean(data.release?.title, 150) || clean(track.fields?.[F.track.name], 150);

async function draftMails(track, data, already = []) {
  const title = releaseTitle(track, data);
  const artists = (data.release?.mainArtists || []).map(a => clean(a.name, 100)).filter(Boolean).join(', ');
  const notified = [...already];
  let sent = 0;
  for (const c of (await rightholderContacts(data)).slice(0, 10)) {
    if (notified.includes(c.email)) continue;
    const mail = renderMail({
      eyebrow: 'Release form · in progress',
      title, subtitle: artists,
      greeting: `Hi${c.name ? ' ' + c.name.split(' ')[0] : ''},`,
      paragraphs: [
        `The release form for « ${title} » is being completed with ERA Music, and you are named in it as a rightholder${c.share ? `: ${c.share}% of the artist side of the master` : ''}.`,
        'Nothing to do for now. When the form is submitted, everyone named in it receives the full recap and the next steps in one email thread.',
      ],
      closing: ['If something looks wrong, reply to this email.'],
    });
    const r = await sendMail({ to: [c.email], subject: `${title} · release form in progress`, text: mail.text, html: mail.html });
    if (r.ok) { sent++; notified.push(c.email); }
  }
  return { sent, notified };
}

async function search(req, res) {
  await loadTrack(req.query.t);
  const b = await readJson(req);
  const term = clean(b.q, 80).toLowerCase();
  if (term.length < 3) return res.status(200).json({ results: [] });
  if (b.kind === 'artist') {
    const rows = await find(T.artists, `SEARCH(${q(term)}, LOWER(${FN.artistName}))`, { maxRecords: 6 });
    return res.status(200).json({ results: rows.map(artistProfile).filter(r => r.name) });
  }
  if (b.kind === 'person') {
    // Names only (or one exact email match). No email, address or ID is ever returned.
    const formula = isEmail(term)
      ? `LOWER(${FN.personEmail}) = ${q(term)}`
      : `SEARCH(${q(term)}, LOWER(${FN.personName}))`;
    const rows = await find(T.people, formula, { maxRecords: 6, fields: [F.person.name, F.person.email, F.person.address, F.person.nationality] });
    return res.status(200).json({ results: rows.map(personSummary).filter(r => r.name) });
  }
  throw new HttpError(400, 'Unknown search.');
}

// The folder ID is read from the Drive Folder link: no separate ID field.
const folderIdFromUrl = (u) => (String(u || '').match(/folders\/([A-Za-z0-9_-]{10,})/) || String(u || '').match(/^([A-Za-z0-9_-]{25,})$/) || [])[1] || null;

async function trackFolder(track) {
  const f = track.fields || {};
  const id = folderIdFromUrl(f[F.track.driveFolder]);
  if (id) {
    try {
      const info = await folderInfo(id);
      if (!info.trashed) return { id: info.id, url: info.webViewLink || f[F.track.driveFolder] };
    } catch { /* folder gone: create a new one */ }
  }
  // RELEASES / « 2026 - ERA Music » / « Artist - Title » — same layout as the folders made by hand.
  // Year = year of the planned release date, else the current year (Paris). An existing folder with
  // the same name is reused, so files land next to what is already there.
  const rd = String(f[F.track.releaseDate] || '');
  const year = /^\d{4}-/.test(rd) ? rd.slice(0, 4) : parisDate().slice(0, 4);
  const yearFolder = await ensureFolder(`${year} - ERA Music`, await rootFolderId());
  const name = (clean(f[F.track.name], 150) || track.id).replace(/[\\/]/g, '-');
  const folder = await ensureFolder(name, yearFolder.id);
  await update(T.tracks, track.id, { [F.track.driveFolder]: folder.webViewLink });
  return { id: folder.id, url: folder.webViewLink };
}

async function uploadStart(req, res) {
  const track = await loadTrack(req.query.t);
  if (isLocked(track)) throw new HttpError(409, 'This release has been submitted.');
  if (!driveConfigured()) throw new HttpError(503, 'File storage is not configured yet. Save your draft and try again later.');
  const b = await readJson(req);
  const files = Array.isArray(b.files) ? b.files.slice(0, 10) : [];
  if (!files.length) throw new HttpError(400, 'No file.');
  for (const x of files) {
    if (!FILE_KINDS[x.kind]) throw new HttpError(400, 'Unknown file type.');
    const size = Number(x.size);
    if (!Number.isInteger(size) || size <= 0 || size > MAX_FILE_BYTES) throw new HttpError(400, `${clean(x.name, 80)}: file too large (5 GB max). Share it as a link instead.`);
  }
  const folder = await trackFolder(track);
  const uploads = [];
  for (const x of files) {
    const prefix = FILE_KINDS[x.kind].prefix;
    const label = clean(x.label, 60);
    const name = `${prefix} - ${label ? label + ' - ' : ''}${clean(x.name, 180)}`.replace(/[\\/]/g, '-');
    const u = await startResumable({ name, mimeType: clean(x.type, 100) || 'application/octet-stream', size: Number(x.size), parentId: folder.id });
    uploads.push({ token: signUpload({ u, s: Number(x.size), r: track.id }) });
  }
  return res.status(200).json({ uploads });
}

async function chunk(req, res) {
  let p;
  try { p = readUpload(req.headers['x-upload-token']); } catch (e) { throw new HttpError(403, e.message); }
  if (!isDriveSessionUrl(p.u)) throw new HttpError(403, 'Upload session refused.');
  const start = Number(req.headers['x-chunk-start']);
  const total = Number(req.headers['x-total-size']);
  if (!Number.isInteger(start) || start < 0 || total !== p.s) throw new HttpError(400, 'Invalid chunk headers.');
  // Raw stream: never touch req.body here.
  const parts = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_CHUNK) throw new HttpError(413, 'Chunk too large.');
    parts.push(c);
  }
  const buf = Buffer.concat(parts);
  if (!buf.length || start + buf.length > total) throw new HttpError(400, 'Empty or out-of-range chunk.');
  try {
    const out = await putChunk(p.u, buf, `bytes ${start}-${start + buf.length - 1}/${total}`);
    if (out.done) return res.status(200).json({ done: true, fileId: out.file?.id || null, name: out.file?.name || null });
    return res.status(200).json({ done: false, next: out.next });
  } catch (e) {
    console.error('[release chunk]', e.message);
    throw new HttpError(502, 'Upload interrupted, retrying…');
  }
}

// Artwork preview in Airtable (the full-size file stays on Drive). Sent by the page right after the
// artwork upload, as a JPEG reduced in the browser (<= 4 MB). Replaces the previous preview.
async function artwork(req, res) {
  const track = await loadTrack(req.query.t);
  if (isLocked(track)) throw new HttpError(409, 'This release has been submitted.');
  const b = await readJson(req);
  if (!['image/jpeg', 'image/png'].includes(b.contentType) || typeof b.base64 !== 'string' || b.base64.length > 5_500_000) {
    throw new HttpError(400, 'Artwork preview refused.');
  }
  await update(T.tracks, track.id, { [F.track.artwork]: [] });
  await uploadAttachment(track.id, F.track.artwork, { contentType: b.contentType, filename: clean(b.filename, 150) || 'artwork.jpg', base64: b.base64 });
  return res.status(200).json({ ok: true });
}

// ---------- submit ----------

async function resolveArtist(a, log) {
  const name = clean(a?.name, 150);
  let rec = null;
  if (a?.id && REC.test(a.id)) rec = await get(T.artists, a.id).catch(() => null);
  if (!rec && name) {
    const same = await find(T.artists, `LOWER(${FN.artistName}) = ${q(name.toLowerCase())}`, { maxRecords: 2 });
    if (same.length === 1) rec = same[0];
  }
  if (rec) {
    // Existing artist: the profile fields the artist changed overwrite the base; an emptied field is left as it was.
    const cur = rec.fields || {};
    const fill = {};
    const changes = [];
    for (const [k, key, label, max] of ARTIST_PROFILE) {
      const v = profileValue(k, a[k], max);
      const was = plain(cur[F.artist[key]]);
      if (v && v !== was) { fill[F.artist[key]] = v; changes.push(`${label} « ${was || '—'} » → « ${v} »`); }
    }
    if (changes.length) {
      fill[F.artist.ficheStatus] = 'À valider';
      await update(T.artists, rec.id, fill);
      log.artistsChanged.push(`${clean(cur[F.artist.name], 150)} : ${changes.join(' ; ')}`);
    }
    return rec.id;
  }
  if (!name) return null;
  const fields = { [F.artist.name]: name, [F.artist.ficheStatus]: 'À valider' };
  for (const [k, key, , max] of ARTIST_PROFILE) { const v = profileValue(k, a[k], max); if (v) fields[F.artist[key]] = v; }
  const created = await create(T.artists, fields);
  log.artistsCreated.push(name);
  return created.id;
}

function personFields(p) {
  // One postal address field (older drafts kept street / postcode / city / country apart).
  const address = clean(p.address, 600) || [clean(p.street, 200), [clean(p.postcode, 20), clean(p.city, 100)].filter(Boolean).join(' '), clean(p.country, 80)].filter(Boolean).join(', ');
  return {
    [F.person.name]: clean(personName(p), 150),
    [F.person.email]: isEmail(p.email) ? clean(p.email, 200).toLowerCase() : '',
    [F.person.address]: address,
    [F.person.nationality]: clean(p.nationality, 20),
    [F.person.alias]: clean(p.alias, 150),
    [F.person.phone]: clean(p.phone, 40),
    [F.person.proName]: p.pro === 'yes' ? clean(p.proName, 100) : '',
    [F.person.ipi]: p.pro === 'yes' ? clean(p.ipi, 40) : '',
    [F.person.anyPublishers]: p.publisher === 'yes' ? PUBLISHER_CHOICE.yes : (p.publisher === 'no' ? PUBLISHER_CHOICE.no : ''),
    [F.person.publishersInfo]: p.publisher === 'yes' ? clean(p.publisherInfo, 1000) : '',
  };
}

// Existing record: fill empty fields only, never overwrite.
async function updatePerson(id, p, log, owned) {
  const rec = await get(T.people, id);
  const cur = rec.fields || {};
  const wanted = personFields(p);
  const fill = {};
  const changes = [];
  for (const [k, v] of Object.entries(wanted)) {
    if (!v) continue;                                   // an emptied field is left as it was
    if (k === F.person.name && !owned) continue;        // a legal name is only edited by the artist's own team
    const was = plain(cur[k]);
    if (String(v).toLowerCase() === was.toLowerCase()) continue;
    fill[k] = v;
    changes.push(`${PERSON_LABELS[k] || k} « ${was || '—'} » → « ${v} »`);
  }
  const name = clean(fill[F.person.name] || cur[F.person.name], 150) || personName(p);
  if (changes.length) {
    fill[F.person.ficheStatus] = 'À valider';
    await update(T.people, id, fill);
    log.changed.push(`${clean(cur[F.person.name], 150)} : ${changes.join(' ; ')}`);
  }
  return { id, name, email: clean(fill[F.person.email] || cur[F.person.email], 200) };
}

async function resolvePerson(p, track, log, ownedIds) {
  if (p.id && REC.test(p.id)) {
    try { return await updatePerson(p.id, p, log, ownedIds.has(p.id)); } catch { /* not found: create below */ }
  }
  if (isEmail(p.email)) {
    const byEmail = await find(T.people, `LOWER(${FN.personEmail}) = ${q(clean(p.email, 200).toLowerCase())}`, { maxRecords: 2, fields: [F.person.name] });
    if (byEmail.length === 1) {
      log.matched.push(`${personName(p)} → ${clean(byEmail[0].fields?.[F.person.name], 150)}`);
      return updatePerson(byEmail[0].id, p, log, false);
    }
  }
  const name = personName(p);
  const homonyms = await find(T.people, `LOWER(${FN.personName}) = ${q(name.toLowerCase())}`, { maxRecords: 2, fields: [F.person.name] });
  if (homonyms.length) log.homonyms.push(name);
  const fields = Object.fromEntries(Object.entries(personFields(p)).filter(([, v]) => v));
  fields[F.person.ficheStatus] = 'À valider';
  fields[F.person.notes] = `Créé par le formulaire de release « ${clean(track.fields?.[F.track.name], 150)} » le ${parisStamp()}.`;
  const rec = await create(T.people, fields);
  log.created.push(name);
  return { id: rec.id, name, email: fields[F.person.email] || '' };
}

function qcFlags(data, track, v, log) {
  const flags = [];
  const files = data.files || [];
  const master = files.find(f => f.kind === 'master' && f.status === 'done');
  const c = master?.checks || {};
  if (c.format && c.format !== 'wav') flags.push(`Master : format ${c.format} (WAV attendu)`);
  if (c.bitDepth && c.bitDepth < 24) flags.push(`Master : ${c.bitDepth} bits (24 bits attendu)`);
  if (c.sampleRate && ![44100, 48000, 88200, 96000].includes(c.sampleRate)) flags.push(`Master : ${c.sampleRate} Hz`);
  if (c.channels && c.channels !== 2) flags.push(`Master : ${c.channels} canal(aux)`);
  if (c.duration && (c.duration < 60 || c.duration > 900)) flags.push(`Master : durée ${Math.round(c.duration)} s`);
  if (Number.isFinite(c.peakDb) && c.peakDb > -0.1) flags.push(`Master : crête à ${c.peakDb.toFixed(2)} dBFS (saturation possible)`);
  const art = files.find(f => f.kind === 'artwork' && f.status === 'done')?.checks || {};
  if (art.width && (art.width !== art.height)) flags.push(`Artwork non carré : ${art.width}×${art.height}`);
  else if (art.width && art.width < 3000) flags.push(`Artwork ${art.width}×${art.height} (3000×3000 attendu)`);
  const rd = track.fields?.[F.track.releaseDate];
  if (rd) {
    const days = Math.round((new Date(rd + 'T12:00:00Z') - Date.now()) / 86400000);
    if (days < 21) flags.push(`Sortie dans ${days} jours : J-21 dépassé`);
  }
  if (data.release?.type === 'EP') flags.push(`Fait partie de l'EP « ${clean(data.release.epTitle, 150)} »`);
  for (const w of v.warnings) flags.push(`Formulaire : ${w.label}`);
  const parsed = titleFromProduct(track.fields?.[F.track.name], []);
  if (clean(data.release?.title, 200) && clean(data.release.title, 200).toLowerCase() !== clean(parsed, 200).toLowerCase()) {
    flags.push(`Titre saisi par l'artiste : « ${clean(data.release.title, 200)} » (fiche : « ${clean(track.fields?.[F.track.name], 200)} ») — Product Name non modifié`);
  }
  if (log.artistsCreated.length) flags.push(`Nouveaux artistes à valider : ${log.artistsCreated.join(', ')}`);
  for (const x of log.artistsChanged) flags.push(`Profil artiste modifié — ${x}`);
  if (log.created.length) flags.push(`Nouvelles fiches ayants droits à valider : ${log.created.join(', ')}`);
  for (const x of log.changed) flags.push(`Fiche ayant droit modifiée — ${x}`);
  if (log.matched.length) flags.push(`Rattachés par email à une fiche existante : ${log.matched.join(' ; ')}`);
  if (log.homonyms.length) flags.push(`Homonyme déjà en base, vérifier le doublon : ${log.homonyms.join(', ')}`);
  return flags;
}

function pitchText(pt) {
  return [
    ['Story', pt.story], ['Mood', pt.mood], ['Sounds like', pt.references],
    ['Support so far', pt.supports], ['Key markets', pt.markets],
  ].filter(([, v]) => clean(v, 5000)).map(([k, v]) => `**${k}**\n${clean(v, 5000)}`).join('\n\n');
}

async function submit(req, res) {
  const track = await loadTrack(req.query.t);
  if (isLocked(track)) throw new HttpError(409, 'This release has already been submitted.');
  const b = await readJson(req);
  const data = clampData(b.data);

  const owned = await ownedPeople(track);
  const photosOnFile = owned.mains.some(a => (a.fields?.[F.artist.photos] || []).length > 0 || (a.fields?.[F.artist.presskit] || []).length > 0);
  const v = validate(data, { photosOnFile });
  if (v.missing.length) throw new HttpError(422, 'Some required information is missing.', { missing: v.missing });

  const log = { artistsCreated: [], artistsChanged: [], created: [], changed: [], matched: [], homonyms: [] };
  const r = data.release;
  const mainArtistIds = [];
  for (const a of r.mainArtists || []) { const id = await resolveArtist(a, log); if (id) mainArtistIds.push(id); }
  const featIds = [];
  for (const a of r.featuredArtists || []) { const id = await resolveArtist(a, log); if (id) featIds.push(id); }

  const people = data.people || {};
  const c = data.credits || {};
  const pubRows = data.publishing?.applicable === 'yes' ? (data.publishing.rows || []) : [];
  // Only master rightholders become Ayants Droits records (contract, payments). Credits and the
  // publishing split are written as names: an author credited without a share gets no record.
  const keys = [...new Set((data.rightholders || []).map(x => x.key))].filter(k => people[k]);
  const resolved = {};
  for (const k of keys) resolved[k] = await resolvePerson(people[k], track, log, owned.ids);   // sequential: dedup by email between rows

  const ids = (list) => [...new Set((list || []).map(k => resolved[k]?.id).filter(Boolean))];
  const names = (list) => (list || []).map(k => resolved[k]?.name || personName(people[k])).filter(Boolean);
  const splitLines = (rows) => rows.map(x => `${resolved[x.key]?.name || personName(people[x.key])} - ${Number(x.share)}%`).join('\n');

  const masteringOk = MASTERING.includes(c.mastering);
  const extra = [
    c.mastering === 'Other' ? `Mastering: ${clean(c.masteringOther, 150)}` : '',
    clean(c.other, 2000),
    r.type === 'EP' ? `EP: ${clean(r.epTitle, 150)}` : '',
  ].filter(Boolean).join('\n');

  const flags = qcFlags(data, track, v, log);
  // Safety net for links minted before ISRCs were assigned at mint.
  try {
    const isrc = await assignIsrc(track);
    if (isrc.assigned) flags.push(`ISRC attribué à l'envoi : ${isrc.isrc}${isrc.note ? ` (${isrc.note})` : ''}`);
    else if (isrc.note) flags.push(isrc.note);
  } catch (e) { flags.push(`ISRC non attribué (${e.message})`); }
  const stamp = nowIso();
  const fields = {
    [F.track.version]: clean(r.version, 80),
    [F.track.genre]: clean(r.genre, 60),
    [F.track.language]: clean(r.language, 60),
    [F.track.explicit]: r.explicit === 'yes',
    [F.track.bpm]: Number.isFinite(Number(r.bpm)) && clean(r.bpm) ? Math.round(Number(r.bpm)) : null,
    [F.track.key]: clean(r.key, 30),
    [F.track.previewStart]: clean(r.previewStart, 10),
    [F.track.releaseType]: RELEASE_TYPE[r.type === 'EP' ? 'EP' : 'Single'],
    [F.track.lyrics]: isInstrumental(data) ? '' : clean(data.lyrics, 20000),
    [F.track.artistPitch]: pitchText(data.pitch || {}),
    [F.track.mastering]: masteringOk ? c.mastering : null,
    [F.track.mixEngineer]: clean(c.mix, 150),
    [F.track.extraMeta]: extra,
    [F.track.composersText]: names(c.composers).join('; '),
    [F.track.lyricistsText]: isInstrumental(data) ? '' : names(c.lyricists).join('; '),
    [F.track.producersText]: names(c.producers).join('; '),
    [F.track.mainArtist]: mainArtistIds,
    [F.track.secondaryArtist]: featIds,
    [F.track.rightholders]: ids((data.rightholders || []).map(x => x.key)),
    [F.track.splitMaster]: splitLines(data.rightholders || []),
    [F.track.splitEdition]: data.publishing?.applicable === 'yes' ? splitLines(pubRows) : 'Publishing Not Applicable',
    [F.track.formData]: JSON.stringify({ ...data, _notified: notifiedEmails(track) }),
    [F.track.formProgress]: 1,
    [F.track.formLastSaved]: stamp,
    [F.track.formSubmittedAt]: stamp,
    [F.track.pipeline]: PIPELINE.submitted,
    [F.track.qcFlags]: flags.length ? flags.map(x => '• ' + x).join('\n') : 'Aucune alerte automatique.',
  };
  await update(T.tracks, track.id, fields);

  const warnings = [];

  // Extra versions: one record and one ISRC each.
  try {
    const vlines = await syncVersions(track, data, fields);
    if (vlines.length) {
      flags.push(...vlines);
      fields[F.track.qcFlags] = flags.map(x => '• ' + x).join('\n');
      await update(T.tracks, track.id, { [F.track.qcFlags]: fields[F.track.qcFlags] });
    }
  } catch (e) { warnings.push('versions: ' + e.message); }

  // Raw archive next to the files.
  let folderUrl = track.fields?.[F.track.driveFolder] || null;
  let folderId = null;
  try {
    if (driveConfigured()) {
      const folder = await trackFolder(track);
      folderUrl = folder.url;
      folderId = folder.id;
      await uploadSmall({ name: `FORM - ${clean(track.fields?.[F.track.name], 150)} - ${parisDate()} ${new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit' }).format(new Date()).replace(':', 'h')}.json`, mimeType: 'application/json', content: JSON.stringify(data, null, 2), parentId: folder.id });
    }
  } catch (e) { warnings.push('archive Drive: ' + e.message); }

  // The artist: rightholders of this release ERA links to a main artist; else every rightholder.
  const mainPeople = new Set();
  for (const id of mainArtistIds) {
    const a = owned.mains.find(m => m.id === id) || await get(T.artists, id).catch(() => null);
    for (const pid of a?.fields?.[F.artist.rightholders] || []) mainPeople.add(pid);
  }
  const holders = (data.rightholders || []).map(x => resolved[x.key]).filter(Boolean);
  const pick = holders.filter(h => mainPeople.has(h.id));
  const recipients = [...new Set((pick.length ? pick : holders).map(h => clean(h.email, 200).toLowerCase()).filter(isEmail))].slice(0, 5);

  // Edit access to the release folder: the artist keeps adding content there after submitting.
  const shared = [];
  if (folderId && recipients.length) {
    for (const email of recipients) {
      try { await shareFolder(folderId, email); shared.push(email); } catch (e) { warnings.push(`partage Drive ${email}: ${e.message}`); }
    }
  }

  const productName = clean(track.fields?.[F.track.name], 150);
  const title = clean(r.title, 150) || productName;

  // One email thread with every rightholder: what ERA received, then the next steps. Sent from ERA's
  // address, so replies land with ERA and everyone stays in the loop.
  const loopTo = [...new Set([...holders.map(h => clean(h.email, 200).toLowerCase()), ...recipients].filter(isEmail))].slice(0, 10);
  if (loopTo.length) {
    const mk = (list) => (list || []).length ? list.join(', ') : '—';
    const fileList = (data.files || []).filter(f => f.status === 'done');
    const count = (k) => fileList.filter(f => f.kind === k).length;
    const isrcNow = track.fields?.[F.track.isrc];
    const recap = renderMail({
      eyebrow: 'Release form · received',
      title,
      subtitle: mk((r.mainArtists || []).map(a => clean(a.name, 100))),
      greeting: 'Hi all,',
      paragraphs: [`ERA Music received the release form for « ${title} ». Here is what was sent.`],
      sections: [
        { label: 'Release', items: [
          `Title: ${title}${clean(r.version, 80) ? ` (${clean(r.version, 80)})` : ''}`,
          `Artists: ${mk((r.mainArtists || []).map(a => clean(a.name, 100)))}${(r.featuredArtists || []).length ? ` · featuring ${mk(r.featuredArtists.map(a => clean(a.name, 100)))}` : ''}`,
          `Release date: ${longDate(track.fields?.[F.track.releaseDate]) || '—'}${r.type === 'EP' ? ` · EP « ${clean(r.epTitle, 150)} »` : ''}`,
          isrcNow ? `ISRC: ${isrcNow}` : null,
          `Genre: ${clean(r.genre, 60) || '—'} · Language: ${clean(r.language, 60) || '—'}${r.explicit === 'yes' ? ' · Explicit' : ''}`,
        ] },
        { label: 'Files', items: [
          `Master WAV: ${count('master') ? 'received' : 'missing'}${count('version') ? ` · other versions: ${fileList.filter(f => f.kind === 'version').map(f => clean(f.label || f.name, 80)).join(', ')}` : ''}`,
          `Artwork: ${count('artwork') ? 'received' : 'missing'} · photos and videos: ${count('photo') + count('promo')}`,
          folderUrl && shared.length ? `Release folder: edit access for ${shared.join(', ')}` : null,
        ] },
        { label: 'Credits', items: [
          `Composers: ${mk(names(c.composers))}`,
          isInstrumental(data) ? null : `Lyricists: ${mk(names(c.lyricists))}`,
          `Producers: ${mk(names(c.producers))}`,
          clean(c.mix, 150) ? `Mix: ${clean(c.mix, 150)}` : null,
        ] },
        { label: 'Rightholders · master (artist side, 100%)', items: (data.rightholders || []).map(x => `${resolved[x.key]?.name || personName(people[x.key])}: ${Number(x.share)}%`) },
        { label: 'Publishing', items: pubRows.length ? pubRows.map(x => `${resolved[x.key]?.name || personName(people[x.key])}: ${Number(x.share)}%`) : ['Not applicable'] },
        { label: 'Next steps', items: NEXT_STEPS, ordered: true },
      ],
      action: folderUrl && shared.length ? { label: 'Open the release folder', url: folderUrl } : null,
      closing: ['Reply to this email for anything about this release: everyone named above is in the thread.'],
    });
    const sent = await sendMail({ to: loopTo, subject: `${title} · release form received`, text: recap.text, html: recap.html });
    if (!sent.ok) warnings.push('mail récap ayants droits: ' + sent.error);
  } else {
    warnings.push('aucun email ayant droit : pas de mail récap ni de partage Drive');
  }

  const to = (process.env.RELEASE_NOTIFY_EMAILS || 'acastaldi@eramusic.io').split(/[\s,;]+/).filter(isEmail);
  const internal = renderMail({
    eyebrow: 'Formulaire de release · envoyé',
    title: productName,
    paragraphs: ['Le formulaire vient d\'être envoyé. Contrôles automatiques et alertes ci-dessous, détail dans QC Flags.'],
    sections: [
      { label: 'Envoi', items: [
        `Fil récap ayants droits : ${[...new Set([...holders.map(h => clean(h.email, 200).toLowerCase()), ...recipients].filter(isEmail))].slice(0, 10).join(', ') || '—'}`,
        `Accès Drive en écriture : ${shared.join(', ') || '—'}`,
        folderUrl ? `Drive : ${folderUrl}` : null,
      ] },
      { label: 'Contrôles automatiques', items: flags.length ? flags : ['Aucune alerte.'] },
      { label: 'Alertes', items: warnings.map(w => '⚠ ' + w) },
    ],
    action: { label: 'Ouvrir dans Airtable', url: recordUrl(T.tracks, track.id) },
    closing: ['Prochaine étape : QC dans Airtable (Pipeline → QC validé ou Correction demandée).'],
  });
  const mail = await sendMail({ to, subject: `Release form · ${productName}`, text: internal.text, html: internal.html, replyTo: recipients[0] });
  if (!mail.ok) {
    console.error('[release submit] mail', mail.error);
    warnings.push('mail: ' + mail.error);
  }
  if (warnings.length) {
    await update(T.tracks, track.id, { [F.track.qcFlags]: `${fields[F.track.qcFlags]}\n${warnings.map(w => '⚠ ' + w).join('\n')}` }).catch(() => {});
  }
  return res.status(200).json({ ok: true, emailed: recipients, folder: shared.length ? folderUrl : null });
}

// Contract draft (replaces the contract branch of Make II.3). Called by the Airtable automation
// « Contrat draft (QC validé) ». Idempotent: does nothing unless Pipeline = « QC validé » and
// Draft Contrat Link is empty (to regenerate: empty the link, then set « QC validé » again).
// The answer never contains deal terms: only « done » or what is missing.
async function contract(req, res) {
  const r = String(req.query.r || '');
  const page = (msg) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(`<!doctype html><meta charset="utf-8"><title>ERA</title><body style="font:15px system-ui;background:#050507;color:#e8e8f0;padding:40px">${msg}</body>`);
  };
  const html = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  if (!REC.test(r)) return page('Nothing to do.');
  let track;
  try { track = await get(T.tracks, r); } catch { return page('Nothing to do.'); }
  const f = track.fields || {};
  if (f[F.track.pipeline] !== PIPELINE.qcOk) return page('Nothing to do: Pipeline is not « QC validé ».');
  if (f[F.track.draftContract]) return page('Nothing to do: Draft Contrat Link is already filled (empty it to regenerate).');

  const people = [];
  for (const id of f[F.track.rightholders] || []) { try { people.push(await get(T.people, id)); } catch { /* deleted record */ } }
  const artists = [];
  for (const id of f[F.track.mainArtist] || []) { try { artists.push(await get(T.artists, id)); } catch { /* deleted record */ } }
  const { tags, missing, warnings } = contractTags(track, people, artists);
  const stamp = parisStamp();
  const flag = async (line) => {
    const prev = String(f[F.track.qcFlags] || '').trim();
    await update(T.tracks, r, { [F.track.qcFlags]: (prev ? prev + '\n' : '') + line }).catch(() => {});
  };
  if (missing.length) {
    await flag(`⚠ Contrat non généré (${stamp}) : à remplir → ${missing.join(', ')}. Puis repasser Pipeline à « QC validé ».`);
    return page('Contract not generated: missing ' + html(missing.join(', ')) + '. Details in QC Flags.');
  }
  let folderId = folderIdFromUrl(f[F.track.driveFolder]);
  const notes = [...warnings];
  if (folderId) {
    try { const info = await folderInfo(folderId); if (info.trashed) folderId = null; } catch { folderId = null; }
  }
  if (!folderId) { folderId = CONTRACTS_FALLBACK_FOLDER; notes.push('pas de dossier Drive de release : draft rangé dans le dossier Contrats'); }
  const name = `${clean(f[F.track.name], 150) || r} - Licensing Deal (DRAFT)`;
  let doc;
  try {
    doc = await createContract({ templateId: CONTRACT_TEMPLATE_ID, folderId, name, tags });
  } catch (e) {
    await flag(`⚠ Contrat non généré (${stamp}) : ${clean(e.message, 300)}`);
    return page('Contract not generated: ' + html(clean(e.message, 300)));
  }
  await update(T.tracks, r, { [F.track.draftContract]: doc.url });
  await flag(`• Contrat draft généré (${stamp})${notes.length ? ' · à vérifier : ' + notes.join(' ; ') : ''}`);
  return page('Contract draft created. The link is in « Draft Contrat Link » in Airtable.');
}

// Correction requested at QC (called by the Airtable automation « Correction demandée »): the
// rightholders get ERA's note and the form link, which reopens with the note on top. Sent only when
// Pipeline = « Correction demandée » and Correction Note is filled. Never returns the link.
async function correction(req, res) {
  const r = String(req.query.r || '');
  const page = (msg) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(`<!doctype html><meta charset="utf-8"><title>ERA</title><body style="font:15px system-ui;background:#050507;color:#e8e8f0;padding:40px">${msg}</body>`);
  };
  if (!REC.test(r)) return page('Nothing to do.');
  let track;
  try { track = await get(T.tracks, r); } catch { return page('Nothing to do.'); }
  const f = track.fields || {};
  if (f[F.track.pipeline] !== PIPELINE.correction) return page('Nothing to do: Pipeline is not « Correction demandée ».');
  const note = String(f[F.track.correctionNote] || '').trim();
  const link = String(f[F.track.formLink] || '');
  if (!note) return page('Nothing sent: Correction Note is empty.');
  if (!link) return page('Nothing sent: Form Link is empty.');
  let data = {};
  try { data = JSON.parse(f[F.track.formData] || '{}'); } catch { /* no draft */ }
  const to = (await rightholderContacts(data)).map(c => c.email).slice(0, 10);
  const stamp = parisStamp();
  const flag = (line) => update(T.tracks, r, { [F.track.qcFlags]: `${String(f[F.track.qcFlags] || '').trim()}\n${line}`.trim() }).catch(() => {});
  if (!to.length) { await flag(`⚠ Correction (${stamp}) : aucun email d'ayant droit dans le formulaire, mail non envoyé. Envoie le lien à la main.`); return page('Nothing sent: no rightholder email.'); }
  const title = releaseTitle(track, data);
  const mail = renderMail({
    eyebrow: 'Release form · changes requested',
    title,
    greeting: 'Hi,',
    paragraphs: [`ERA has reviewed the release form for « ${title} » and needs a few changes before preparing the contract:`],
    note,
    action: { label: 'Open the form', url: link },
    closing: [
      'The form opens again at the same link, with this note on top. Change what is listed above and press Submit again: everything else you entered is kept.',
      'Reply to this email for any question: everyone named in the release is in the thread.',
    ],
  });
  const sent = await sendMail({ to, subject: `${title} · changes requested`, text: mail.text, html: mail.html });
  await flag(sent.ok ? `• Correction envoyée aux ayants droits (${stamp}) : ${to.join(', ')}` : `⚠ Correction (${stamp}) : mail non envoyé (${clean(sent.error, 200)}). Envoie le lien à la main.`);
  return page(sent.ok ? `Correction sent to ${to.length} rightholder(s).` : 'Mail not sent: see QC Flags.');
}

// ---------- router ----------

// Status only, no data: is Airtable reachable, can the server write to Drive (Apps Script token,
// Drive API, root folder)? Safe to call from anywhere.
async function health(req, res) {
  const out = { airtable: 'error', drive: driveConfigured() ? 'error' : 'not_configured' };
  try { await find(T.tracks, 'TRUE()', { maxRecords: 1, fields: [F.track.name] }); out.airtable = 'ok'; } catch { /* stays error */ }
  if (driveConfigured()) {
    try {
      const info = await folderInfo(await rootFolderId());
      out.drive = info.trashed ? 'root_in_trash' : 'ok';
      out.root = info.name;
    } catch (e) {
      out.driveError = String(e.message || e).replace(/https?:\/\/\S+/g, '[url]').slice(0, 160);
    }
  }
  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json(out);
}

const ROUTES = {
  health: ['GET', health],
  mint: ['GET', mint],
  config: ['GET', config],
  save: ['POST', save],
  search: ['POST', search],
  'upload-start': ['POST', uploadStart],
  artwork: ['POST', artwork],
  chunk: ['POST', chunk],
  submit: ['POST', submit],
  contract: ['GET', contract],
  correction: ['GET', correction],
};

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  const route = ROUTES[String(req.query?.action || '')];
  if (!route) return res.status(404).json({ error: 'Unknown action.' });
  if (req.method !== route[0]) return res.status(405).json({ error: `${route[0]} only.` });
  try {
    return await route[1](req, res);
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error('[release]', req.query.action, e.message);
    return res.status(status).json({ error: status >= 500 && !e.status ? 'Server error. Your draft is safe: try again in a minute.' : e.message, ...(e.extra || {}) });
  }
}
