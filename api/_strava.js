// Shared Strava helpers (not a route).
// The refresh token with write access lives in a private Vercel Blob, written by
// /api/strava-auth after Antoine authorises the app. Until then, the read-only
// token of the env vars is used. Nothing here is ever returned to a browser.
import { get, put } from '@vercel/blob';

const TOKEN_PATH = 'strava/refresh-token.json';

export async function readStored() {
  try {
    const r = await get(TOKEN_PATH, { access: 'private', useCache: false });
    if (!r || !r.stream) return null;
    const o = JSON.parse(await new Response(r.stream).text());
    return o && o.refresh_token ? o : null;
  } catch (e) {
    return null;
  }
}

export async function writeStored(o) {
  await put(TOKEN_PATH, JSON.stringify(o), {
    access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json', cacheControlMaxAge: 60,
  });
}

export async function tokenRequest(params) {
  const { STRAVA_CLIENT_ID, STRAVA_CLIENT_SECRET } = process.env;
  const r = await fetch('https://www.strava.com/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: STRAVA_CLIENT_ID, client_secret: STRAVA_CLIENT_SECRET, ...params }),
  });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, j };
}

async function refresh(refreshToken) {
  const { ok, j } = await tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken });
  return ok && j.access_token ? j : null;
}

// → { accessToken, scope, stored } or null when no token works.
export async function accessToken() {
  const stored = await readStored();
  if (stored) {
    const j = await refresh(stored.refresh_token);
    if (j) {
      if (j.refresh_token && j.refresh_token !== stored.refresh_token) {
        await writeStored({ ...stored, refresh_token: j.refresh_token, at: new Date().toISOString() });
      }
      return { accessToken: j.access_token, scope: stored.scope || '', stored: true };
    }
  }
  const env = process.env.STRAVA_REFRESH_TOKEN;
  if (!env) return null;
  const j = await refresh(env);
  return j ? { accessToken: j.access_token, scope: 'read', stored: false } : null;
}

export async function athleteId(token) {
  const r = await fetch('https://www.strava.com/api/v3/athlete', { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) return null;
  const j = await r.json().catch(() => null);
  return j && j.id ? j.id : null;
}
