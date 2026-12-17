// /api/strava-auth/ — one-time authorisation that gives the app write access to Strava.
//   GET            → redirects to Strava's consent page (scope read, activity:read_all, activity:write)
//   GET ?code=…    → Strava's callback: exchanges the code and stores the refresh token in the
//                    private Blob, only when the account is the one the env token already belongs to.
// The token is never shown or returned.
import { accessToken, athleteId, tokenRequest, writeStored } from './_strava.js';

const SCOPE = 'read,activity:read_all,activity:write';

function page(res, status, title, body) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  return res.status(status).send(`<!DOCTYPE html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<body style="margin:0;background:#050507;color:#e8e8f0;font:16px/1.5 system-ui,sans-serif"><main style="max-width:560px;margin:0 auto;padding:48px 20px"><h1 style="font-size:22px;margin:0 0 12px">${title}</h1><p style="color:#7878a0;margin:0 0 20px">${body}</p><a href="/renfo/" style="color:#6c63ff">Retour au carnet de renfo</a></main></body></html>`);
}

export default async function handler(req, res) {
  const { STRAVA_CLIENT_ID, STRAVA_CLIENT_SECRET, BLOB_READ_WRITE_TOKEN } = process.env;
  if (!STRAVA_CLIENT_ID || !STRAVA_CLIENT_SECRET || !BLOB_READ_WRITE_TOKEN) {
    return page(res, 503, 'Configuration incomplète', 'Variables manquantes sur Vercel : STRAVA_CLIENT_ID, STRAVA_CLIENT_SECRET ou BLOB_READ_WRITE_TOKEN.');
  }
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const redirectUri = `https://${host}/api/strava-auth/`;
  const { code, error, scope } = req.query || {};

  if (error) return page(res, 400, 'Autorisation refusée', 'Strava a renvoyé un refus. Relance la page et accepte toutes les cases.');

  if (!code) {
    const u = new URL('https://www.strava.com/oauth/authorize');
    u.searchParams.set('client_id', STRAVA_CLIENT_ID);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('approval_prompt', 'force');
    u.searchParams.set('scope', SCOPE);
    res.setHeader('Cache-Control', 'no-store');
    return res.redirect(302, u.toString());
  }

  const granted = String(scope || '');
  if (!granted.includes('activity:write')) {
    return page(res, 400, 'Droit d\'écriture non accordé', 'La case « Importer vos activités sur Strava » doit rester cochée. Relance /api/strava-auth/ et accepte-la.');
  }

  const ex = await tokenRequest({ grant_type: 'authorization_code', code: String(code) });
  if (!ex.ok || !ex.j.refresh_token) return page(res, 502, 'Échange du code refusé', 'Strava n\'a pas accepté le code (il ne sert qu\'une fois). Relance /api/strava-auth/.');

  // Only the account the app already reads may be stored.
  const current = await accessToken();
  const owner = current ? await athleteId(current.accessToken) : null;
  const who = ex.j.athlete && ex.j.athlete.id;
  if (!owner || !who || owner !== who) {
    return page(res, 403, 'Compte non reconnu', 'Ce compte Strava n\'est pas celui déjà relié à l\'outil. Rien n\'a été enregistré.');
  }

  await writeStored({ refresh_token: ex.j.refresh_token, scope: granted, athlete_id: who, at: new Date().toISOString() });
  return page(res, 200, 'Strava relié en écriture', 'Le carnet de renfo peut maintenant créer tes activités sur Strava.');
}
