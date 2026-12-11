// /api/streams-cockpit — data of the streams cockpit.
//   GET ?health=1     → no figures: token reaches the base? snapshot present? counts only
//   GET ?refresh=1    → no figures: brings the snapshot up to date (daily Vercel cron,
//                       public but throttled: nothing happens if it is < 10 min old)
//   GET               → every daily series (header x-admin-key = ROYALTIES_ADMIN_KEY)
//   GET ?full=1       → same, after a full rebuild from Airtable (about a minute)
// Never cached at the CDN: the data response depends on a header, not on the URL.

import { waitUntil } from '@vercel/functions';
import { freshSnapshot, needsFull, buildFull, writeSnapshot, readSnapshot, ping, summary, tokenOf } from './_streams.js';
import { safeEqual } from './_royalties.js';

const errCode = (e) => (e && (e.status === 403 || e.status === 404) ? 'no_access_to_base' : e && e.status === 401 ? 'invalid_token' : 'airtable_error');

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  const token = tokenOf(process.env);
  const { ROYALTIES_ADMIN_KEY, BLOB_READ_WRITE_TOKEN } = process.env;

  if (req.query.health) {
    let airtable = 'missing_token';
    if (token) {
      try {
        const s = await ping(token);
        airtable = s === 200 ? 'ok' : s === 403 || s === 404 ? 'no_access_to_base' : s === 401 ? 'invalid_token' : `http_${s}`;
      } catch (e) { airtable = 'unreachable'; }
    }
    let snapshot = null;
    if (BLOB_READ_WRITE_TOKEN) {
      try { snapshot = summary(await readSnapshot()); } catch (e) { snapshot = { error: 'blob_read_failed' }; }
    }
    return res.status(200).json({ airtable, blob: !!BLOB_READ_WRITE_TOKEN, adminKey: !!ROYALTIES_ADMIN_KEY, snapshot });
  }

  if (!token) return res.status(503).json({ error: 'missing_airtable_token' });
  if (!BLOB_READ_WRITE_TOKEN) return res.status(503).json({ error: 'missing_blob_token' });

  if (req.query.refresh) {
    try {
      const { snap, did, error } = await freshSnapshot(token, { minAgeMs: 10 * 60 * 1000 });
      if (needsFull(snap) && did !== 'full') {
        const full = await buildFull(token);
        await writeSnapshot(full);
        return res.status(200).json({ did: 'full', ...summary(full) });
      }
      return res.status(200).json({ did, error, ...summary(snap) });
    } catch (e) {
      return res.status(502).json({ error: errCode(e), detail: String(e.message) });
    }
  }

  if (!ROYALTIES_ADMIN_KEY) return res.status(503).json({ error: 'missing_admin_key' });
  const key = req.headers['x-admin-key'] || '';
  if (!key || !safeEqual(key, ROYALTIES_ADMIN_KEY)) return res.status(401).json({ error: 'unauthorized' });

  try {
    const { snap, did, error } = await freshSnapshot(token, { forceFull: !!req.query.full });
    // Weekly full rebuild in the background: the page gets the current snapshot now.
    if (did !== 'full' && needsFull(snap)) {
      waitUntil(buildFull(token).then(writeSnapshot).catch(() => {}));
    }
    return res.status(200).json({ ...snap, did, refreshError: error || null, servedAt: new Date().toISOString() });
  } catch (e) {
    return res.status(502).json({ error: errCode(e), detail: String(e.message) });
  }
}
