import express from 'express';
import { db } from './db.js';
import { cfg } from './config.js';
import { hashPassword, verifyPassword, sha256, randomToken } from './util.js';

const COOKIE = 'rs_session';
export const authRouter = express.Router();

function readCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function userFromRequest(req) {
  const token = readCookies(req)[COOKIE];
  if (!token) return null;
  return (
    db
      .prepare(
        `SELECT u.id, u.email FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND s.expires_at > ?`
      )
      .get(sha256(token), new Date().toISOString()) || null
  );
}

export function requireAuth(req, res, next) {
  const user = userFromRequest(req);
  if (!user) return res.status(401).json({ error: 'Faça login para continuar.' });
  req.user = user;
  next();
}

export function requireAuthPage(req, res, next) {
  const user = userFromRequest(req);
  if (!user) return res.redirect('/');
  req.user = user;
  next();
}

const isHttps = (req) => req.secure || req.headers['x-forwarded-proto'] === 'https';

function startSession(req, res, userId) {
  const token = randomToken();
  const expires = new Date(Date.now() + cfg.sessionDays * 86_400_000);
  db.prepare(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)`).run(
    sha256(token),
    userId,
    expires.toISOString()
  );
  res.setHeader(
    'Set-Cookie',
    `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${cfg.sessionDays * 86400}${isHttps(req) ? '; Secure' : ''}`
  );
}

// Limite simples de tentativas de login por IP.
const attempts = new Map();
function recentAttempts(ip) {
  const now = Date.now();
  const list = (attempts.get(ip) || []).filter((t) => now - t < 10 * 60_000);
  attempts.set(ip, list);
  return list;
}

const userCount = () => db.prepare(`SELECT COUNT(*) AS n FROM users`).get().n;
const signupAllowed = () => userCount() === 0 || cfg.allowSignup;

authRouter.get('/config', (_req, res) => res.json({ allowSignup: signupAllowed() }));

authRouter.post('/register', (req, res) => {
  if (!signupAllowed()) return res.status(403).json({ error: 'Cadastro desativado.' });
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'E-mail inválido.' });
  if (password.length < 8) return res.status(400).json({ error: 'A senha precisa ter pelo menos 8 caracteres.' });
  if (db.prepare(`SELECT 1 FROM users WHERE email = ?`).get(email)) {
    return res.status(409).json({ error: 'Este e-mail já está cadastrado.' });
  }
  const info = db
    .prepare(`INSERT INTO users (email, password_hash) VALUES (?, ?)`)
    .run(email, hashPassword(password));
  startSession(req, res, info.lastInsertRowid);
  res.json({ ok: true });
});

authRouter.post('/login', (req, res) => {
  const ip = req.ip;
  if (recentAttempts(ip).length >= 10) {
    return res.status(429).json({ error: 'Muitas tentativas. Aguarde alguns minutos.' });
  }
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const row = db.prepare(`SELECT id, password_hash FROM users WHERE email = ?`).get(email);
  if (!row || !verifyPassword(password, row.password_hash)) {
    recentAttempts(ip).push(Date.now());
    return res.status(401).json({ error: 'E-mail ou senha incorretos.' });
  }
  startSession(req, res, row.id);
  res.json({ ok: true });
});

authRouter.post('/logout', (req, res) => {
  const token = readCookies(req)[COOKIE];
  if (token) db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).run(sha256(token));
  res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
  res.json({ ok: true });
});

authRouter.get('/me', requireAuth, (req, res) => res.json(req.user));
