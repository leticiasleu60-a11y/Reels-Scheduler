import express from 'express';
import { db } from './db.js';
import { cfg } from './config.js';
import { encrypt, decrypt, randomToken } from './util.js';

export const googleRouter = express.Router();
export const googleApiRouter = express.Router();
const states = new Map();

function readCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function currentUser(req) {
  const token = readCookies(req).rs_session;
  if (!token) return null;
  // The session token is hashed exactly as in auth.js.
  const { createHash } = awaitlessCrypto;
  const hash = createHash('sha256').update(token).digest('hex');
  return db.prepare(`SELECT u.id, u.email FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=? AND s.expires_at>?`).get(hash, new Date().toISOString()) || null;
}
import crypto from 'node:crypto';
const awaitlessCrypto = crypto;

googleRouter.get('/start', (req, res) => {
  const user = currentUser(req);
  if (!user) return res.redirect('/');
  if (!cfg.googleClientId || !cfg.googleClientSecret || !cfg.googleRedirectUri) {
    return res.redirect('/#/configuracoes?erro=' + encodeURIComponent('Configure GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET e GOOGLE_REDIRECT_URI na Railway.'));
  }
  for (const [key, value] of states) if (value.exp < Date.now()) states.delete(key);
  const state = randomToken();
  states.set(state, { userId: user.id, exp: Date.now() + 10 * 60_000 });
  const params = new URLSearchParams({
    client_id: cfg.googleClientId,
    redirect_uri: cfg.googleRedirectUri,
    response_type: 'code',
    scope: 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/userinfo.email',
    access_type: 'offline',
    prompt: 'consent',
    state,
  });
  res.redirect('https://accounts.google.com/o/oauth2/v2/auth?' + params.toString());
});

googleRouter.get('/callback', async (req, res) => {
  const user = currentUser(req);
  const state = String(req.query.state || '');
  const saved = states.get(state);
  states.delete(state);
  const back = (key, value) => res.redirect('/#/configuracoes?' + key + '=' + encodeURIComponent(value));
  if (!user || !saved || saved.exp < Date.now() || saved.userId !== user.id) {
    return back('erro', 'Autorização Google inválida ou expirada. Tente conectar novamente.');
  }
  if (req.query.error) return back('erro', String(req.query.error_description || req.query.error));
  try {
    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: String(req.query.code || ''),
        client_id: cfg.googleClientId,
        client_secret: cfg.googleClientSecret,
        redirect_uri: cfg.googleRedirectUri,
        grant_type: 'authorization_code',
      }),
    });
    const tokens = await tokenResponse.json();
    if (!tokenResponse.ok) throw new Error(tokens.error_description || tokens.error || 'Falha ao trocar o código OAuth.');
    const previous = db.prepare('SELECT refresh_token_enc FROM google_connections WHERE user_id=?').get(user.id);
    const refreshToken = tokens.refresh_token || (previous ? decrypt(previous.refresh_token_enc) : '');
    if (!refreshToken) throw new Error('O Google não retornou refresh token. Revogue o acesso antigo e tente conectar novamente.');
    const infoResponse = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: 'Bearer ' + tokens.access_token },
    });
    const info = infoResponse.ok ? await infoResponse.json() : {};
    db.prepare(`INSERT INTO google_connections (user_id, refresh_token_enc, email, connected_at)
      VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET
      refresh_token_enc=excluded.refresh_token_enc, email=excluded.email, connected_at=excluded.connected_at`)
      .run(user.id, encrypt(refreshToken), String(info.email || ''), new Date().toISOString());
    back('google', 'conectado');
  } catch (err) {
    console.error('[google oauth]', err);
    back('erro', err.message);
  }
});

googleApiRouter.get('/status', (req, res) => {
  const row = db.prepare('SELECT email, connected_at FROM google_connections WHERE user_id=?').get(req.user.id);
  res.json({ connected: !!row, email: row?.email || '', connectedAt: row?.connected_at || null });
});

googleApiRouter.delete('/connection', (req, res) => {
  db.prepare('DELETE FROM google_connections WHERE user_id=?').run(req.user.id);
  res.json({ ok: true });
});
