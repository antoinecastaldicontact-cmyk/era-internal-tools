// /api/strava-log/ — creates a manual activity on Antoine's Strava (renfo session or indoor ride).
//   GET   → { configured, write } (no secret, no data)
//   POST  → header x-admin-key = ROYALTIES_ADMIN_KEY, JSON body
//           { name, sport_type, start_date_local, elapsed_time, description?, distance?, trainer? }
// Fails closed without the admin key. Needs the write token stored by /api/strava-auth/.
import { accessToken } from './_strava.js';
import { safeEqual } from './_royalties.js';

const SPORTS = ['WeightTraining', 'Ride', 'Workout'];

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const { ROYALTIES_ADMIN_KEY, STRAVA_CLIENT_ID, STRAVA_CLIENT_SECRET } = process.env;
  const configured = !!(ROYALTIES_ADMIN_KEY && STRAVA_CLIENT_ID && STRAVA_CLIENT_SECRET);

  if (req.method === 'GET') {
    const t = configured ? await accessToken() : null;
    return res.status(200).json({ configured, write: !!(t && t.scope.includes('activity:write')) });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });
  if (!ROYALTIES_ADMIN_KEY) return res.status(503).json({ error: 'missing_admin_key' });
  const key = req.headers['x-admin-key'] || '';
  if (!key || !safeEqual(key, ROYALTIES_ADMIN_KEY)) return res.status(401).json({ error: 'unauthorized' });

  let b = req.body || {};
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = {}; } }
  const name = String(b.name || '').trim().slice(0, 120);
  const sport = String(b.sport_type || '');
  const elapsed = Math.round(Number(b.elapsed_time));
  const start = String(b.start_date_local || '');
  if (!name || !SPORTS.includes(sport) || !(elapsed >= 60 && elapsed <= 6 * 3600) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(start)) {
    return res.status(400).json({ error: 'invalid_body', message: 'Nom, type, date ou durée invalide (durée entre 1 min et 6 h).' });
  }

  const t = await accessToken();
  if (!t) return res.status(502).json({ error: 'strava_token', message: 'Strava ne renvoie pas de jeton.' });
  if (!t.scope.includes('activity:write')) {
    return res.status(409).json({ error: 'no_write_scope', message: 'Strava n\'est pas encore relié en écriture : ouvre /api/strava-auth/ une fois.' });
  }

  const form = new URLSearchParams({ name, sport_type: sport, start_date_local: start.slice(0, 19) + 'Z', elapsed_time: String(elapsed) });
  const desc = String(b.description || '').trim().slice(0, 2000);
  if (desc) form.set('description', desc);
  const dist = Number(b.distance);
  if (dist > 0 && dist < 400000) form.set('distance', String(Math.round(dist)));
  if (b.trainer) form.set('trainer', '1');

  const r = await fetch('https://www.strava.com/api/v3/activities', {
    method: 'POST',
    headers: { Authorization: `Bearer ${t.accessToken}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.id) {
    return res.status(502).json({ error: 'strava_refused', status: r.status, message: (j && j.message) || 'Strava a refusé la création.' });
  }
  return res.status(200).json({ id: j.id, url: `https://www.strava.com/activities/${j.id}` });
}
