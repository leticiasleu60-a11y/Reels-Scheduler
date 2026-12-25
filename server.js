import express from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cfg } from './config.js';
import { db, updatePost, UPLOAD_DIR } from './db.js';
import { authRouter, requireAuth, requireAuthPage } from './auth.js';
import { startWorker, runNow } from './worker.js';
import { encrypt, decrypt, randomToken } from './util.js';
import * as meta from './meta.js';
import { googleRouter, googleApiRouter } from './google-drive.js';

const app = express();
app.disable('x-powered-by');
// Atrás de proxy (Caddy/Nginx): TRUST_PROXY=1 faz req.ip e https refletirem o visitante real.
if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);

// Vídeos ficam públicos de propósito: a Meta precisa baixar via URL. Nomes aleatórios (uuid).
app.get('/healthz', (_req, res) => res.type('text').send('ok'));
app.use('/media', express.static(UPLOAD_DIR, { index: false, dotfiles: 'deny', maxAge: '1h' }));
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.resolve('public')));

app.use('/api/auth', authRouter);
app.use('/auth/google', googleRouter);
app.use('/api/google-drive', requireAuth, googleApiRouter);

/* ---------- Conexão OAuth com a Meta (navegação de página, fora de /api) ---------- */
const oauthStates = new Map();

app.get('/auth/meta/start', requireAuthPage, (req, res) => {
  if (!cfg.metaAppId || !cfg.metaAppSecret) {
    return res.redirect('/#/contas?erro=' + encodeURIComponent('Configure META_APP_ID e META_APP_SECRET no .env.'));
  }
  for (const [k, v] of oauthStates) if (v.exp < Date.now()) oauthStates.delete(k);
  const state = randomToken();
  oauthStates.set(state, { userId: req.user.id, exp: Date.now() + 10 * 60_000 });
  res.redirect(meta.oauthUrl(state));
});

const upsertAccount = db.prepare(`
  INSERT INTO accounts (user_id, ig_user_id, username, name, picture_url, token_enc, token_expires_at, status)
  VALUES (@user_id, @ig_user_id, @username, @name, @picture_url, @token_enc, @token_expires_at, 'active')
  ON CONFLICT (user_id, ig_user_id) DO UPDATE SET
    username = excluded.username, name = excluded.name, picture_url = excluded.picture_url,
    token_enc = excluded.token_enc, token_expires_at = excluded.token_expires_at, status = 'active'
`);

/** Troca o token por um de 60 dias, se o app estiver configurado (META_APP_ID/SECRET). Senão, mantém o original. */
async function extendToken(token) {
  if (!cfg.metaAppId || !cfg.metaAppSecret) return { token, expiresAt: null, extended: false };
  try {
    const long = await meta.longLivedToken(token);
    const dbg = await meta.debugToken(long.token);
    let expiresAt = null;
    if (dbg?.expires_at) expiresAt = new Date(dbg.expires_at * 1000).toISOString();
    else if (long.expiresIn) expiresAt = new Date(Date.now() + long.expiresIn * 1000).toISOString();
    return { token: long.token, expiresAt, extended: true };
  } catch {
    return { token, expiresAt: null, extended: false };
  }
}

function saveAccount(userId, info, token, expiresAt) {
  upsertAccount.run({
    user_id: userId,
    ig_user_id: info.igUserId,
    username: info.username,
    name: info.name,
    picture_url: info.pictureUrl,
    token_enc: encrypt(token),
    token_expires_at: expiresAt,
  });
}

app.get('/auth/meta/callback', requireAuthPage, async (req, res) => {
  const back = (k, v) => res.redirect(`/#/contas?${k}=${encodeURIComponent(v)}`);
  const state = String(req.query.state || '');
  const st = oauthStates.get(state);
  oauthStates.delete(state);
  if (!st || st.exp < Date.now() || st.userId !== req.user.id) {
    return back('erro', 'Sessão de conexão inválida. Tente de novo.');
  }
  if (req.query.error) return back('erro', String(req.query.error_description || req.query.error));

  try {
    const short = await meta.exchangeCode(String(req.query.code));
    // Token de usuário do sistema (SUAT) não troca por token longo: nesse caso fica o próprio token.
    let token = short;
    let expiresIn = null;
    try {
      const long = await meta.longLivedToken(short);
      token = long.token;
      expiresIn = long.expiresIn;
    } catch { /* segue com o token recebido */ }

    // Contas autorizadas: (1) as que o token declara em granular_scopes (config com ativo Instagram)
    // e (2) as ligadas às Páginas do usuário (Login do Facebook clássico).
    const dbg = await meta.debugToken(token);
    const byId = new Map();
    const diag = [];
    diag.push(`token=${dbg ? `${dbg.type || '?'} user_id=${dbg.user_id || '-'} profile_id=${dbg.profile_id || '-'}` : 'debug_token falhou'}`);
    diag.push(`escopos=${JSON.stringify(dbg?.granular_scopes || [])}`);

    // 1) ativos declarados no token
    for (const id of meta.instagramIdsFromDebug(dbg)) {
      const info = await meta.accountInfo(id, token).catch(() => ({ igUserId: id, username: '', name: '', pictureUrl: '' }));
      byId.set(id, info);
    }
    // 2) contas ligadas às Páginas do usuário
    try {
      for (const info of await meta.listInstagramAccounts(token)) byId.set(info.igUserId, info);
    } catch (e) { diag.push(`me/accounts: ${e.message}`); }
    // 3) o próprio token pode ser de uma conta do Instagram (ID em /me, user_id ou profile_id)
    const candidates = new Set([dbg?.profile_id, dbg?.user_id].filter(Boolean).map(String));
    const me = await meta.whoAmI(token);
    if (me?.id) candidates.add(String(me.id));
    diag.push(`me=${me ? JSON.stringify(me) : 'falhou'}`);
    for (const id of candidates) {
      if (byId.has(id)) continue;
      try {
        const info = await meta.accountInfo(id, token);
        if (info.username) byId.set(id, info);
        else diag.push(`id ${id}: sem username`);
      } catch (e) { diag.push(`id ${id}: ${e.message}`); }
    }
    // 4) contas do negócio (token de usuário do sistema: os ativos ficam no Gerenciador de Negócios)
    if (!byId.size) {
      const businessId = cfg.metaBusinessId || (me?.id ? await meta.businessOf(token, me.id) : null);
      diag.push(`negocio=${businessId || '-'}`);
      if (businessId) {
        for (const info of await meta.businessInstagramAccounts(token, businessId, diag)) byId.set(info.igUserId, info);
      }
    }
    const found = [...byId.values()];

    if (!found.length) {
      const perms = await meta.grantedPermissions(token);
      const hint = perms ? ` Permissões liberadas: ${perms.join(', ') || 'nenhuma'}.` : '';
      console.error('[oauth] nenhuma conta encontrada:', diag.join(' | '));
      return back('erro', 'Nenhuma conta do Instagram foi encontrada no token.' + hint + ' Diagnóstico: ' + diag.join(' | ').slice(0, 900));
    }

    let expiresAt = null;
    if (dbg?.expires_at) expiresAt = new Date(dbg.expires_at * 1000).toISOString();
    else if (dbg?.expires_at === undefined && expiresIn) expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
    for (const info of found) saveAccount(req.user.id, info, token, expiresAt);
    back('ok', String(found.length));
  } catch (err) {
    back('erro', err.message);
  }
});

/* ---------- API (exige login) ---------- */
app.use('/api', requireAuth);

const getAccount = db.prepare(`SELECT * FROM accounts WHERE id = ? AND user_id = ?`);
const getVideo = db.prepare(`SELECT * FROM videos WHERE id = ? AND user_id = ?`);
const getPost = db.prepare(`SELECT * FROM posts WHERE id = ? AND user_id = ?`);

function removeFile(name) {
  fs.promises.unlink(path.join(UPLOAD_DIR, path.basename(name))).catch(() => {});
}

/* Visão geral */
app.get('/api/overview', (req, res) => {
  const uid = req.user.id;
  const count = (sql) => db.prepare(sql).get(uid).n;
  res.json({
    counts: {
      accounts: count(`SELECT COUNT(*) AS n FROM accounts WHERE user_id = ?`),
      videos: count(`SELECT COUNT(*) AS n FROM videos WHERE user_id = ?`),
      scheduled: count(`SELECT COUNT(*) AS n FROM posts WHERE user_id = ? AND status IN ('scheduled','processing')`),
      published: count(`SELECT COUNT(*) AS n FROM posts WHERE user_id = ? AND status = 'published'`),
    },
    upcoming: db
      .prepare(
        `SELECT p.id, p.kind, p.video_name, p.scheduled_at, p.status, a.username
         FROM posts p JOIN accounts a ON a.id = p.account_id
         WHERE p.user_id = ? AND p.status IN ('scheduled','processing')
         ORDER BY p.scheduled_at ASC LIMIT 5`
      )
      .all(uid),
  });
});

app.get('/api/system', (req, res) => {
  const accounts = db
    .prepare(`SELECT COUNT(*) AS total, SUM(status = 'active') AS active FROM accounts WHERE user_id = ?`)
    .get(req.user.id);
  res.json({
    worker: true,
    metaOAuth: !!(cfg.metaAppId && cfg.metaAppSecret),
    publicUrl: cfg.publicBaseUrl,
    publicUrlHttps: cfg.publicBaseUrl.startsWith('https://'),
    accountsTotal: accounts.total,
    accountsActive: accounts.active || 0,
    maxUploadMb: cfg.maxUploadMb,
  });
});

/* Contas do Instagram */
app.get('/api/accounts', (req, res) => {
  res.json(
    db
      .prepare(
        `SELECT id, ig_user_id, username, name, picture_url, token_expires_at, status, created_at
         FROM accounts WHERE user_id = ? ORDER BY id ASC`
      )
      .all(req.user.id)
  );
});

app.post('/api/accounts/manual', async (req, res) => {
  const igUserId = String(req.body.igUserId || '').trim();
  const token = String(req.body.token || '').trim();
  if (!/^\d+$/.test(igUserId) || !token) {
    return res.status(400).json({ error: 'Informe o ID numérico da conta e o token.' });
  }
  try {
    const info = await meta.accountInfo(igUserId, token);
    const ext = await extendToken(token);
    saveAccount(req.user.id, info, ext.token, ext.expiresAt);
    res.json({ ok: true, username: info.username, extended: ext.extended });
  } catch (err) {
    res.status(400).json({ error: `A Meta recusou os dados: ${err.message}` });
  }
});

/* Preparar contas: checklist (nenhuma senha passa por aqui) */
const getPrep = db.prepare(`SELECT * FROM prep_accounts WHERE id = ? AND user_id = ?`);

app.get('/api/prep', (req, res) => {
  res.json(db.prepare(`SELECT * FROM prep_accounts WHERE user_id = ? ORDER BY id`).all(req.user.id));
});

app.post('/api/prep', (req, res) => {
  const names = [...new Set(String(req.body?.text ?? '').split(/[\s,;]+/).map((x) => x.replace(/^@/, '').trim().toLowerCase()).filter((x) => /^[a-z0-9._]{1,30}$/.test(x)))].slice(0, 500);
  if (!names.length) return res.status(400).json({ error: 'Cole ao menos um @ válido.' });
  const ins = db.prepare(`INSERT OR IGNORE INTO prep_accounts (user_id, username) VALUES (?, ?)`);
  let n = 0;
  db.transaction(() => names.forEach((u) => { n += Number(ins.run(req.user.id, u).changes); }))();
  res.json({ added: n });
});

app.patch('/api/prep/:id', (req, res) => {
  const row = getPrep.get(req.params.id, req.user.id);
  if (!row) return res.status(404).json({ error: 'Não encontrado.' });
  for (const k of ['step_pro', 'step_page', 'step_check']) {
    if (k in (req.body || {})) db.prepare(`UPDATE prep_accounts SET ${k} = ? WHERE id = ?`).run(req.body[k] ? 1 : 0, row.id);
  }
  res.json({ ok: true });
});

app.delete('/api/prep/:id', (req, res) => {
  db.prepare(`DELETE FROM prep_accounts WHERE id = ? AND user_id = ?`).run(req.params.id, req.user.id);
  res.json({ ok: true });
});

// Importa a conta pelo ID numérico + token da Meta (o mesmo fluxo de "Contas do Instagram")
app.post('/api/prep/:id/import', async (req, res) => {
  const row = getPrep.get(req.params.id, req.user.id);
  if (!row) return res.status(404).json({ error: 'Não encontrado.' });
  const igUserId = String(req.body?.igUserId || '').trim();
  const token = String(req.body?.token || '').trim();
  if (!/^\d+$/.test(igUserId) || !token) return res.status(400).json({ error: 'Informe o ID numérico da conta e o token.' });
  try {
    const info = await meta.accountInfo(igUserId, token);
    const ext = await extendToken(token);
    saveAccount(req.user.id, info, ext.token, ext.expiresAt);
    db.prepare(`UPDATE prep_accounts SET imported = 1, step_pro = 1, step_page = 1, step_check = 1 WHERE id = ?`).run(row.id);
    res.json({ ok: true, username: info.username });
  } catch (err) {
    res.status(400).json({ error: `A Meta recusou os dados: ${err.message}` });
  }
});

// Importação em lote 1: um token (de usuário ou de usuário do sistema) -> todas as contas das Páginas dele.
app.post('/api/accounts/token', async (req, res) => {
  const token = String(req.body.token || '').trim();
  if (!token) return res.status(400).json({ error: 'Cole o token.' });
  try {
    const byId = new Map();
    const notes = [];
    // 1) contas ligadas às Páginas que o token enxerga
    try {
      for (const i of await meta.listInstagramAccounts(token)) byId.set(i.igUserId, i);
    } catch (e) { notes.push(`Páginas: ${e.message}`); }
    // 2) contas do negócio (inclui as que não estão ligadas a nenhuma Página). Precisa de META_BUSINESS_ID.
    if (cfg.metaBusinessId) {
      for (const i of await meta.businessInstagramAccounts(token, cfg.metaBusinessId, notes)) {
        if (!byId.has(i.igUserId)) byId.set(i.igUserId, i);
      }
    } else {
      notes.push('META_BUSINESS_ID não está no .env: contas sem Página não são buscadas.');
    }
    const found = [...byId.values()];
    if (!found.length) {
      return res.status(400).json({
        error: 'Nenhuma conta do Instagram encontrada para esse token. ' + notes.join(' | ').slice(0, 600),
      });
    }
    const ext = await extendToken(token);
    for (const info of found) saveAccount(req.user.id, info, ext.token, ext.expiresAt);
    res.json({ imported: found.length, usernames: found.map((f) => f.username || f.igUserId), extended: ext.extended, notes });
  } catch (err) {
    res.status(400).json({ error: `A Meta recusou o token: ${err.message}` });
  }
});

// Importação em lote 2: lista "ID_DA_CONTA,TOKEN" (uma por linha). Valida cada uma na Meta.
app.post('/api/accounts/bulk', async (req, res) => {
  const lines = String(req.body.text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  if (!lines.length) return res.status(400).json({ error: 'Cole ao menos uma linha: ID_DA_CONTA,TOKEN' });
  if (lines.length > 200) return res.status(400).json({ error: 'Máximo de 200 linhas por vez.' });

  // Linhas só com o ID usam o token padrão (campo "Um token só"); "ID,TOKEN" usa o token da própria linha.
  const defaultToken = String(req.body.defaultToken || '').trim();
  const results = [];
  for (const [i, line] of lines.entries()) {
    const [igUserId, tokenInLine] = line.split(/[,;\t ]+/);
    const token = tokenInLine || defaultToken;
    if (!/^\d+$/.test(igUserId || '')) {
      results.push({ line: i + 1, ok: false, error: 'ID inválido (use só números).' });
      continue;
    }
    if (!token) {
      results.push({ line: i + 1, ok: false, error: 'Sem token: preencha o campo "Um token só" ou use ID,TOKEN.' });
      continue;
    }
    try {
      const info = await meta.accountInfo(igUserId, token);
      const ext = await extendToken(token);
      saveAccount(req.user.id, info, ext.token, ext.expiresAt);
      results.push({ line: i + 1, ok: true, username: info.username });
    } catch (err) {
      results.push({ line: i + 1, ok: false, error: err.message });
    }
  }
  res.json({ imported: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results });
});

app.delete('/api/accounts/:id', (req, res) => {
  const acc = getAccount.get(req.params.id, req.user.id);
  if (!acc) return res.status(404).json({ error: 'Conta não encontrada.' });
  const busyRow = db
    .prepare(`SELECT 1 FROM posts WHERE account_id = ? AND status = 'processing'`)
    .get(acc.id);
  if (busyRow) return res.status(409).json({ error: 'Há uma publicação em andamento nesta conta.' });
  db.prepare(`DELETE FROM accounts WHERE id = ?`).run(acc.id); // apaga também os posts da conta
  res.json({ ok: true });
});

/* Biblioteca de vídeos */
const ALLOWED_MIME = new Set(['video/mp4', 'video/quicktime']);
const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase() === '.mov' ? '.mov' : '.mp4';
      cb(null, `${crypto.randomUUID()}${ext}`);
    },
  }),
  limits: { fileSize: cfg.maxUploadMb * 1024 * 1024, files: 50 },
  fileFilter: (_req, file, cb) => cb(null, ALLOWED_MIME.has(file.mimetype)),
});

app.get('/api/videos', (req, res) => {
  res.json(
    db
      .prepare(
        `SELECT v.*, (SELECT COUNT(*) FROM posts p WHERE p.video_id = v.id AND p.status IN ('scheduled','processing')) AS pending,
                (SELECT group_concat(folder_id) FROM video_folders vf WHERE vf.video_id = v.id) AS folder_ids
         FROM videos v WHERE v.user_id = ? ORDER BY v.id DESC`
      )
      .all(req.user.id)
  );
});

app.post('/api/videos', upload.array('videos', 50), (req, res) => {
  const files = req.files || [];
  if (!files.length) return res.status(400).json({ error: 'Nenhum vídeo válido (apenas MP4 ou MOV).' });
  const insert = db.prepare(`INSERT INTO videos (user_id, file, original_name, size) VALUES (?, ?, ?, ?)`);
  const ids = [];
  db.transaction(() => {
    for (const f of files) {
      const r = insert.run(req.user.id, f.filename, Buffer.from(f.originalname, 'latin1').toString('utf8'), f.size);
      ids.push(Number(r.lastInsertRowid));
    }
  })();
  res.json({ created: files.length, ids });
});

// Metadados medidos no navegador + legenda padrão + capa (quadro em ms)
app.patch('/api/videos/:id', (req, res) => {
  const video = getVideo.get(req.params.id, req.user.id);
  if (!video) return res.status(404).json({ error: 'Vídeo não encontrado.' });
  const b = req.body || {};
  const sets = [];
  const vals = [];
  const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);
  if (typeof b.caption === 'string') { sets.push('caption = ?'); vals.push(b.caption.slice(0, 2200)); }
  if ('durationS' in b) { sets.push('duration_s = ?'); vals.push(num(b.durationS)); }
  if ('width' in b) { sets.push('width = ?'); vals.push(num(b.width)); }
  if ('height' in b) { sets.push('height = ?'); vals.push(num(b.height)); }
  if ('coverOffsetMs' in b) {
    const n = num(b.coverOffsetMs);
    sets.push('cover_offset_ms = ?'); vals.push(n == null ? null : Math.max(0, Math.round(n)));
  }
  if (b.clearCover) {
    if (video.cover_file) removeFile(video.cover_file);
    sets.push('cover_file = NULL');
  }
  if (sets.length) db.prepare(`UPDATE videos SET ${sets.join(', ')} WHERE id = ?`).run(...vals, video.id);
  res.json({ ok: true });
});

const uploadCover = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (_req, file, cb) => cb(null, `${crypto.randomUUID()}${file.mimetype === 'image/png' ? '.png' : '.jpg'}`),
  }),
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => cb(null, ['image/jpeg', 'image/png'].includes(file.mimetype)),
});

app.post('/api/videos/:id/cover', uploadCover.single('cover'), (req, res) => {
  const video = getVideo.get(req.params.id, req.user.id);
  if (!video || !req.file) {
    if (req.file) removeFile(req.file.filename);
    return res.status(400).json({ error: 'Envie uma imagem JPG ou PNG (até 8 MB).' });
  }
  if (video.cover_file) removeFile(video.cover_file);
  db.prepare(`UPDATE videos SET cover_file = ? WHERE id = ?`).run(req.file.filename, video.id);
  res.json({ ok: true, file: req.file.filename });
});

app.delete('/api/videos/:id', (req, res) => {
  const video = getVideo.get(req.params.id, req.user.id);
  if (!video) return res.status(404).json({ error: 'Vídeo não encontrado.' });
  const pending = db
    .prepare(`SELECT COUNT(*) AS n FROM posts WHERE video_id = ? AND status IN ('scheduled','processing')`)
    .get(video.id).n;
  if (pending) {
    return res.status(409).json({ error: 'Este vídeo tem agendamentos pendentes. Cancele ou exclua-os antes.' });
  }
  db.prepare(`DELETE FROM videos WHERE id = ?`).run(video.id);
  removeFile(video.file);
  if (video.cover_file) removeFile(video.cover_file);
  if (video.thumb_file) removeFile(video.thumb_file);
  res.json({ ok: true });
});

/* Agendamentos */
app.delete('/api/posts/scheduled', (req, res) => {
  const result = db.prepare(
    `DELETE FROM posts WHERE user_id = ? AND status = 'scheduled'`
  ).run(req.user.id);
  res.json({ deleted: Number(result.changes || 0) });
});

app.get('/api/posts', (req, res) => {
  res.json(
    db
      .prepare(
        `SELECT p.id, p.account_id, p.video_id, p.video_name, p.kind, p.caption, p.share_to_feed, p.scheduled_at,
                p.status, p.permalink, p.error, p.attempts, a.username
         FROM posts p LEFT JOIN accounts a ON a.id = p.account_id
         WHERE p.user_id = ? ORDER BY p.scheduled_at DESC, p.id DESC LIMIT 1000`
      )
      .all(req.user.id)
  );
});

function buildRows(userId, items, forceNow = false, max = 500) {
  if (!Array.isArray(items) || !items.length) throw new Error('Nada para agendar.');
  if (items.length > max) throw new Error(`Máximo de ${max} itens por vez.`);
  return items.map((it, i) => {
    const video = Number.isInteger(Number(it.videoId)) ? getVideo.get(Number(it.videoId), userId) : null;
    const account = Number.isInteger(Number(it.accountId)) ? getAccount.get(Number(it.accountId), userId) : null;
    if (!video) throw new Error(`Item ${i + 1}: vídeo inválido.`);
    if (!account) throw new Error(`Item ${i + 1}: conta inválida.`);
    const kind = it.kind === 'STORIES' ? 'STORIES' : 'REELS';
    const when = forceNow ? new Date() : new Date(it.scheduledAt);
    if (Number.isNaN(when.getTime())) throw new Error(`Item ${i + 1}: horário inválido.`);
    return {
      user_id: userId,
      account_id: account.id,
      video_id: video.id,
      video_name: video.original_name,
      kind,
      caption: kind === 'STORIES' ? '' : String(it.caption || video.caption || '').slice(0, 2200),
      share_to_feed: it.shareToFeed === false ? 0 : 1,
      scheduled_at: when.toISOString(),
      cover_offset_ms: video.cover_offset_ms ?? null,
      cover_file: video.cover_file ?? null,
    };
  });
}

const insertPost = db.prepare(`
  INSERT INTO posts (user_id, account_id, video_id, video_name, kind, caption, share_to_feed, scheduled_at, cover_offset_ms, cover_file)
  VALUES (@user_id, @account_id, @video_id, @video_name, @kind, @caption, @share_to_feed, @scheduled_at, @cover_offset_ms, @cover_file)
`);

app.post('/api/posts/bulk', (req, res) => {
  try {
    const rows = buildRows(req.user.id, req.body.items);
    db.transaction(() => rows.forEach((r) => insertPost.run(r)))();
    res.json({ created: rows.length });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/posts/publish-now', (req, res) => {
  try {
    const rows = buildRows(req.user.id, req.body.items, true);
    db.transaction(() => rows.forEach((r) => insertPost.run(r)))();
    res.json({ created: rows.length });
    runNow();
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.patch('/api/posts/:id', (req, res) => {
  const post = getPost.get(req.params.id, req.user.id);
  if (!post) return res.status(404).json({ error: 'Não encontrado.' });
  if (!['scheduled', 'error', 'cancelled'].includes(post.status)) {
    return res.status(409).json({ error: 'Só é possível editar itens ainda não publicados.' });
  }
  const fields = {};
  if (typeof req.body.caption === 'string' && post.kind === 'REELS') fields.caption = req.body.caption.slice(0, 2200);
  if (req.body.scheduledAt) {
    const t = new Date(req.body.scheduledAt);
    if (Number.isNaN(t.getTime())) return res.status(400).json({ error: 'Horário inválido.' });
    fields.scheduled_at = t.toISOString();
  }
  if (Object.keys(fields).length) updatePost(post.id, fields);
  res.json({ ok: true });
});

app.post('/api/posts/:id/cancel', (req, res) => {
  const post = getPost.get(req.params.id, req.user.id);
  if (!post) return res.status(404).json({ error: 'Não encontrado.' });
  if (post.status !== 'scheduled') return res.status(409).json({ error: 'Só itens pendentes podem ser cancelados.' });
  updatePost(post.id, { status: 'cancelled' });
  res.json({ ok: true });
});

app.post('/api/posts/:id/retry', (req, res) => {
  const post = getPost.get(req.params.id, req.user.id);
  if (!post) return res.status(404).json({ error: 'Não encontrado.' });
  if (!['error', 'cancelled'].includes(post.status)) return res.status(409).json({ error: 'Nada para reenviar.' });
  const when = new Date(Math.max(Date.now(), new Date(post.scheduled_at).getTime())).toISOString();
  updatePost(post.id, { status: 'scheduled', attempts: 0, error: null, scheduled_at: when });
  res.json({ ok: true });
  runNow();
});

app.delete('/api/posts/:id', (req, res) => {
  const post = getPost.get(req.params.id, req.user.id);
  if (!post) return res.status(404).json({ error: 'Não encontrado.' });
  if (post.status === 'processing') return res.status(409).json({ error: 'Publicando agora; aguarde.' });
  db.prepare(`DELETE FROM posts WHERE id = ?`).run(post.id);
  res.json({ ok: true });
});

/* Ações em lote */
app.post('/api/posts/batch', (req, res) => {
  const { action, value } = req.body || {};
  const ids = [...new Set((req.body?.ids || []).map(Number).filter(Number.isInteger))].slice(0, 1000);
  if (!ids.length) return res.status(400).json({ error: 'Selecione ao menos um item.' });
  let done = 0;
  let skipped = 0;
  let shiftMs = 0;
  let caption = '';
  if (action === 'shift') {
    const min = Number(value);
    if (!Number.isFinite(min) || min === 0) return res.status(400).json({ error: 'Informe os minutos (ex.: 30 ou -15).' });
    shiftMs = Math.round(min * 60000);
  } else if (action === 'caption') {
    caption = String(value ?? '').slice(0, 2200);
  } else if (!['cancel', 'retry', 'delete'].includes(action)) {
    return res.status(400).json({ error: 'Ação inválida.' });
  }
  db.transaction(() => {
    for (const id of ids) {
      const post = getPost.get(id, req.user.id);
      if (!post) { skipped++; continue; }
      if (action === 'cancel') {
        if (post.status !== 'scheduled') { skipped++; continue; }
        updatePost(id, { status: 'cancelled' });
      } else if (action === 'retry') {
        if (!['error', 'cancelled'].includes(post.status)) { skipped++; continue; }
        const when = new Date(Math.max(Date.now(), new Date(post.scheduled_at).getTime())).toISOString();
        updatePost(id, { status: 'scheduled', attempts: 0, error: null, scheduled_at: when });
      } else if (action === 'delete') {
        if (post.status === 'processing') { skipped++; continue; }
        db.prepare(`DELETE FROM posts WHERE id = ?`).run(id);
      } else if (action === 'shift') {
        if (!['scheduled', 'error', 'cancelled'].includes(post.status)) { skipped++; continue; }
        updatePost(id, { scheduled_at: new Date(new Date(post.scheduled_at).getTime() + shiftMs).toISOString() });
      } else if (action === 'caption') {
        if (!['scheduled', 'error', 'cancelled'].includes(post.status) || post.kind !== 'REELS') { skipped++; continue; }
        updatePost(id, { caption });
      }
      done++;
    }
  })();
  res.json({ done, skipped });
  if (action === 'retry') runNow();
});

/* Horários fixos por conta */
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

app.get('/api/slots', (req, res) => {
  const rows = db
    .prepare(`SELECT s.account_id, s.hhmm FROM slots s JOIN accounts a ON a.id = s.account_id WHERE a.user_id = ? ORDER BY s.hhmm`)
    .all(req.user.id);
  const out = {};
  for (const r of rows) (out[r.account_id] ||= []).push(r.hhmm);
  res.json(out);
});

app.put('/api/accounts/:id/slots', (req, res) => {
  const acc = getAccount.get(req.params.id, req.user.id);
  if (!acc) return res.status(404).json({ error: 'Conta não encontrada.' });
  const slots = [...new Set((req.body?.slots || []).map(String))].filter((x) => HHMM.test(x)).slice(0, 48);
  db.transaction(() => {
    db.prepare(`DELETE FROM slots WHERE account_id = ?`).run(acc.id);
    const ins = db.prepare(`INSERT INTO slots (account_id, hhmm) VALUES (?, ?)`);
    slots.forEach((h) => ins.run(acc.id, h));
  })();
  res.json({ slots: slots.sort() });
});

// Copia os horários de uma conta para várias outras
app.post('/api/slots/copy', (req, res) => {
  const from = getAccount.get(Number(req.body?.fromId), req.user.id);
  if (!from) return res.status(404).json({ error: 'Conta de origem não encontrada.' });
  const src = db.prepare(`SELECT hhmm FROM slots WHERE account_id = ?`).all(from.id).map((r) => r.hhmm);
  let n = 0;
  db.transaction(() => {
    for (const id of (req.body?.toIds || []).map(Number)) {
      const to = Number.isInteger(id) ? getAccount.get(id, req.user.id) : null;
      if (!to || to.id === from.id) continue;
      db.prepare(`DELETE FROM slots WHERE account_id = ?`).run(to.id);
      src.forEach((h) => db.prepare(`INSERT INTO slots (account_id, hhmm) VALUES (?, ?)`).run(to.id, h));
      n++;
    }
  })();
  res.json({ copied: n });
});

/* Banco de legendas */
app.get('/api/captions', (req, res) => {
  const rows = db.prepare(`SELECT text FROM captions WHERE user_id = ? ORDER BY id`).all(req.user.id);
  res.json({ text: rows.map((r) => r.text).join('\n') });
});

app.put('/api/captions', (req, res) => {
  const lines = String(req.body?.text ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 500);
  db.transaction(() => {
    db.prepare(`DELETE FROM captions WHERE user_id = ?`).run(req.user.id);
    const ins = db.prepare(`INSERT INTO captions (user_id, text) VALUES (?, ?)`);
    lines.forEach((l) => ins.run(req.user.id, l.slice(0, 2200)));
  })();
  res.json({ count: lines.length });
});

// Sorteia sem repetir até esgotar o banco
function captionPicker(userId) {
  const all = db.prepare(`SELECT text FROM captions WHERE user_id = ?`).all(userId).map((r) => r.text);
  let pool = [];
  return () => {
    if (!all.length) return '';
    if (!pool.length) pool = [...all];
    return pool.splice(Math.floor(Math.random() * pool.length), 1)[0];
  };
}

/* Fila: encaixa vídeos nos próximos horários livres de cada conta */
app.post('/api/queue', (req, res) => {
  try {
    const b = req.body || {};
    const videoIds = (b.videoIds || []).map(Number).filter(Number.isInteger);
    const accountIds = (b.accountIds || []).map(Number).filter(Number.isInteger);
    if (!videoIds.length || !accountIds.length) throw new Error('Escolha vídeos e contas.');
    const videos = videoIds.map((id) => getVideo.get(id, req.user.id)).filter(Boolean);
    const accounts = accountIds.map((id) => getAccount.get(id, req.user.id)).filter(Boolean);
    if (!videos.length || !accounts.length) throw new Error('Vídeos ou contas inválidos.');
    const kind = b.kind === 'STORIES' ? 'STORIES' : 'REELS';
    const tz = Number.isFinite(Number(b.tz)) ? Number(b.tz) : 0; // Date.getTimezoneOffset() do navegador
    const footer = String(b.footer ?? '').trim();
    const mode = b.mode === 'each' ? 'each' : 'split';
    const pick = captionPicker(req.user.id);

    const per = new Map(accounts.map((a) => [a.id, []]));
    if (mode === 'each') videos.forEach((v) => accounts.forEach((a) => per.get(a.id).push(v)));
    else videos.forEach((v, i) => per.get(accounts[i % accounts.length].id).push(v));

    const occupied = db.prepare(
      `SELECT scheduled_at FROM posts WHERE account_id = ? AND status IN ('scheduled','processing') AND scheduled_at >= ?`
    );
    const nowMs = Date.now() + 60000;
    const items = [];
    for (const a of accounts) {
      const list = per.get(a.id);
      if (!list.length) continue;
      const hh = db.prepare(`SELECT hhmm FROM slots WHERE account_id = ? ORDER BY hhmm`).all(a.id).map((r) => r.hhmm);
      if (!hh.length) throw new Error(`@${a.username || a.ig_user_id} não tem horários fixos. Cadastre em Agendamentos → Fila.`);
      const taken = new Set(
        occupied.all(a.id, new Date(nowMs).toISOString()).map((r) => Math.floor(new Date(r.scheduled_at).getTime() / 60000))
      );
      const localNow = new Date(Date.now() - tz * 60000);
      let queue = [...list];
      for (let day = 0; day < 120 && queue.length; day++) {
        for (const h of hh) {
          if (!queue.length) break;
          const [H, M] = h.split(':').map(Number);
          const ms = Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate() + day, H, M) + tz * 60000;
          if (ms < nowMs || taken.has(Math.floor(ms / 60000))) continue;
          taken.add(Math.floor(ms / 60000));
          const v = queue.shift();
          let caption = '';
          if (kind === 'REELS') {
            if (b.captionMode === 'bank') caption = pick();
            else if (b.captionMode === 'none') caption = '';
            else caption = v.caption || '';
            if (footer && caption !== undefined) caption = [caption, footer].filter(Boolean).join('\n\n');
          }
          items.push({ videoId: v.id, accountId: a.id, kind, caption, shareToFeed: b.shareToFeed !== false, scheduledAt: new Date(ms).toISOString() });
        }
      }
      if (queue.length) throw new Error(`Não coube tudo na fila de @${a.username || a.ig_user_id} (limite de 120 dias).`);
    }
    if (items.length > 500) throw new Error('Máximo de 500 itens por vez.');
    const rows = buildRows(req.user.id, items);
    // buildRows cai na legenda do vídeo quando vazia; respeita "sem legenda" explicitamente
    if (kind === 'REELS' && b.captionMode === 'none') rows.forEach((r) => { r.caption = ''; });
    db.transaction(() => rows.forEach((r) => insertPost.run(r)))();
    res.json({ created: rows.length, first: rows.map((r) => r.scheduled_at).sort()[0] });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/* Miniaturas (geradas no navegador) */
const uploadThumb = multer({
  storage: multer.diskStorage({ destination: UPLOAD_DIR, filename: (_r, _f, cb) => cb(null, `${crypto.randomUUID()}.jpg`) }),
  limits: { fileSize: 2 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => cb(null, file.mimetype === 'image/jpeg'),
});
app.post('/api/videos/:id/thumb', uploadThumb.single('thumb'), (req, res) => {
  const video = getVideo.get(req.params.id, req.user.id);
  if (!video || !req.file) {
    if (req.file) removeFile(req.file.filename);
    return res.status(400).json({ error: 'Miniatura inválida.' });
  }
  if (video.thumb_file) removeFile(video.thumb_file);
  db.prepare(`UPDATE videos SET thumb_file = ? WHERE id = ?`).run(req.file.filename, video.id);
  res.json({ ok: true });
});

/* Pastas de vídeos */
app.get('/api/folders', (req, res) => {
  res.json(
    db.prepare(
      `SELECT f.id, f.name, (SELECT COUNT(*) FROM video_folders vf WHERE vf.folder_id = f.id) AS count
       FROM folders f WHERE f.user_id = ? ORDER BY f.name COLLATE NOCASE`
    ).all(req.user.id)
  );
});

app.post('/api/folders', (req, res) => {
  const name = String(req.body?.name ?? '').trim().slice(0, 40);
  if (!name) return res.status(400).json({ error: 'Dê um nome à pasta.' });
  try {
    const r = db.prepare(`INSERT INTO folders (user_id, name) VALUES (?, ?)`).run(req.user.id, name);
    res.json({ id: Number(r.lastInsertRowid) });
  } catch {
    res.status(409).json({ error: 'Já existe uma pasta com esse nome.' });
  }
});

app.delete('/api/folders/:id', (req, res) => {
  db.prepare(`DELETE FROM folders WHERE id = ? AND user_id = ?`).run(req.params.id, req.user.id); // os vídeos permanecem
  res.json({ ok: true });
});

// mode: add (mantém nas outras) | move (substitui as pastas) | remove (tira desta pasta). folderId 0 + move = "Sem pasta".
app.post('/api/folders/items', (req, res) => {
  const { mode } = req.body || {};
  const folderId = Number(req.body?.folderId) || 0;
  const videoIds = (req.body?.videoIds || []).map(Number).filter(Number.isInteger).slice(0, 2000);
  if (!['add', 'move', 'remove'].includes(mode)) return res.status(400).json({ error: 'Ação inválida.' });
  if (folderId && !db.prepare(`SELECT 1 FROM folders WHERE id = ? AND user_id = ?`).get(folderId, req.user.id)) {
    return res.status(404).json({ error: 'Pasta não encontrada.' });
  }
  if (!folderId && mode !== 'move') return res.status(400).json({ error: 'Escolha uma pasta.' });
  let n = 0;
  db.transaction(() => {
    for (const vid of videoIds) {
      if (!getVideo.get(vid, req.user.id)) continue;
      if (mode === 'remove') db.prepare(`DELETE FROM video_folders WHERE folder_id = ? AND video_id = ?`).run(folderId, vid);
      else {
        if (mode === 'move') db.prepare(`DELETE FROM video_folders WHERE video_id = ?`).run(vid);
        if (folderId) db.prepare(`INSERT OR IGNORE INTO video_folders (folder_id, video_id) VALUES (?, ?)`).run(folderId, vid);
      }
      n++;
    }
  })();
  res.json({ done: n });
});

/* Agendamento rápido por conta: cada conta com sua lista ordenada de vídeos */
app.post('/api/quick', (req, res) => {
  try {
    const b = req.body || {};
    const tz = Number.isFinite(Number(b.tz)) ? Number(b.tz) : 0;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(b.startDate || ''));
    const t1 = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(b.first || ''));
    const t2 = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(b.last || ''));
    const allExplicit = (b.accounts || []).length > 0 && (b.accounts || []).every((e) => !e.repeat && Array.isArray(e.times));
    if (!allExplicit && (!m || !t1 || !t2)) throw new Error('Data ou horários inválidos.');
    const days = Math.min(60, Math.max(1, Math.floor(Number(b.days) || 1)));
    const firstMin = t1 ? Number(t1[1]) * 60 + Number(t1[2]) : 0;
    const lastMin = t2 ? Number(t2[1]) * 60 + Number(t2[2]) : 0;
    if (!allExplicit && lastMin < firstMin) throw new Error('O último horário do dia deve ser depois do primeiro.');
    const kind = b.kind === 'STORIES' ? 'STORIES' : 'REELS';
    const footer = String(b.footer ?? '').trim();
    const pick = captionPicker(req.user.id);
    const nowMs = Date.now() + 60000;
    const occupied = db.prepare(
      `SELECT scheduled_at FROM posts WHERE account_id = ? AND status IN ('scheduled','processing') AND scheduled_at >= ?`
    );
    const items = [];
    const summary = [];
    let left = 0;
    for (const entry of b.accounts || []) {
      const acc = getAccount.get(Number(entry.accountId), req.user.id);
      const vids = (entry.videoIds || []).map((id) => getVideo.get(Number(id), req.user.id)).filter(Boolean);
      if (!acc || !vids.length) continue;
      // Repetir o conjunto inteiro de Reels no mesmo horário em cada intervalo.
      if (entry.repeatAllTogether) {
        const step = Math.max(5, Math.round((Number(entry.everyH) > 0 ? Number(entry.everyH) : 1) * 60));
        const taken = new Set(occupied.all(acc.id, new Date(nowMs).toISOString()).map((r) => Math.floor(new Date(r.scheduled_at).getTime() / 60000)));
        let scheduled = 0;
        for (let d = 0; d < days; d++) {
          for (let mi = firstMin; mi <= lastMin; mi += step) {
            const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + d, Math.floor(mi / 60), mi % 60) + tz * 60000;
            if (ms < nowMs || taken.has(Math.floor(ms / 60000))) continue;
            const when = new Date(ms).toISOString();
            vids.forEach((v) => {
              let caption = '';
              if (kind === 'REELS') {
                if (b.captionMode === 'bank') caption = pick();
                else if (b.captionMode === 'none') caption = '';
                else caption = v.caption || '';
                if (footer) caption = [caption, footer].filter(Boolean).join('\n\n');
              }
              const copies = Math.max(2, Math.min(10, Math.floor(Number(entry.repeatCount) || 3)));
              for (let copy = 0; copy < copies; copy++) {
                items.push({ videoId: v.id, accountId: acc.id, kind, caption, shareToFeed: true, scheduledAt: when });
                scheduled++;
              }
            });
          }
        }
        summary.push({ account: acc.username, scheduled });
        continue;
      }
      // Revezamento: em cada intervalo, publica um Reel da lista (em ciclo),
      // repetindo-o no mesmo horário com 2 minutos entre cada publicação.
      if (entry.repeat && entry.sameTimeRepeat) {
        const step = Math.max(5, Math.round((Number(entry.everyH) > 0 ? Number(entry.everyH) : 1) * 60));
        const copies = Math.max(2, Math.min(10, Math.floor(Number(entry.repeatCount) || 3)));
        const offsetsMin = [0, 2, 5];
        const taken = new Set(occupied.all(acc.id, new Date(nowMs).toISOString()).map((r) => Math.floor(new Date(r.scheduled_at).getTime() / 60000)));
        let scheduled = 0;
        let slotIndex = 0;
        for (let d = 0; d < days; d++) {
          for (let mi = firstMin; mi <= lastMin; mi += step) {
            const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + d, Math.floor(mi / 60), mi % 60) + tz * 60000;
            if (ms < nowMs) continue;
            const minutes = Array.from({ length: copies }, (_, copy) => Math.floor((ms + (offsetsMin[copy] ?? copy * 2) * 60_000) / 60000));
            if (minutes.some((minute) => taken.has(minute))) continue;
            const v = vids[slotIndex % vids.length];
            let caption = '';
            if (kind === 'REELS') {
              if (b.captionMode === 'bank') caption = pick();
              else if (b.captionMode === 'none') caption = '';
              else caption = v.caption || '';
              if (footer) caption = [caption, footer].filter(Boolean).join('\n\n');
            }
            for (let copy = 0; copy < copies; copy++) {
              const scheduledAt = new Date(ms + (offsetsMin[copy] ?? copy * 2) * 60_000).toISOString();
              items.push({ videoId: v.id, accountId: acc.id, kind, caption, shareToFeed: true, scheduledAt });
              taken.add(minutes[copy]);
              scheduled++;
            }
            slotIndex++;
          }
        }
        summary.push({ account: acc.username, scheduled });
        continue;
      }
      // Horários definidos um a um no painel (campo "Horário de cada Reel")
      if (!entry.repeat && Array.isArray(entry.times) && entry.times.length === vids.length) {
        const copies = entry.sameTimeRepeat ? Math.max(2, Math.min(10, Math.floor(Number(entry.repeatCount) || 3))) : 1;
        vids.forEach((v, i) => {
          const when = new Date(entry.times[i]);
          if (Number.isNaN(when.getTime())) throw new Error(`Horário inválido em @${acc.username}, Reel ${i + 1}.`);
          let caption = '';
          if (kind === 'REELS') {
            if (b.captionMode === 'bank') caption = pick();
            else if (b.captionMode === 'none') caption = '';
            else caption = v.caption || '';
            if (footer) caption = [caption, footer].filter(Boolean).join('\\n\\n');
          }
          const offsetsMin = [0, 2, 5];
          for (let copy = 0; copy < copies; copy++) {
            const offsetMin = offsetsMin[copy] ?? copy * 2;
            items.push({ videoId: v.id, accountId: acc.id, kind, caption, shareToFeed: true, scheduledAt: new Date(when.getTime() + offsetMin * 60_000).toISOString() });
          }
        });
        summary.push({ account: acc.username, scheduled: vids.length * copies });
        continue;
      }
      const step = Math.max(5, Math.round((Number(entry.everyH) > 0 ? Number(entry.everyH) : 1) * 60));
      const taken = new Set(occupied.all(acc.id, new Date(nowMs).toISOString()).map((r) => Math.floor(new Date(r.scheduled_at).getTime() / 60000)));
      const slots = [];
      for (let d = 0; d < days; d++) {
        for (let mi = firstMin; mi <= lastMin; mi += step) {
          const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + d, Math.floor(mi / 60), mi % 60) + tz * 60000;
          if (ms < nowMs || taken.has(Math.floor(ms / 60000))) continue;
          slots.push(ms);
        }
      }
      const count = entry.repeat ? slots.length : Math.min(slots.length, vids.length);
      left += entry.repeat ? 0 : Math.max(0, vids.length - slots.length);
      for (let i = 0; i < count; i++) {
        const v = vids[i % vids.length];
        let caption = '';
        if (kind === 'REELS') {
          if (b.captionMode === 'bank') caption = pick();
          else if (b.captionMode === 'none') caption = '';
          else caption = v.caption || '';
          if (footer) caption = [caption, footer].filter(Boolean).join('\n\n');
        }
        items.push({ videoId: v.id, accountId: acc.id, kind, caption, shareToFeed: true, scheduledAt: new Date(slots[i]).toISOString() });
      }
      summary.push({ account: acc.username, scheduled: count });
    }
    if (!items.length) throw new Error('Nada para agendar: marque contas com vídeos escolhidos e confira se ainda há horários livres no período.');
    if (items.length > 5000) throw new Error('Máximo de 5000 posts por vez. Reduza contas ou período.');
    const rows = buildRows(req.user.id, items, false, 5000);
    if (kind === 'REELS' && b.captionMode === 'none') rows.forEach((r) => { r.caption = ''; });
    db.transaction(() => rows.forEach((r) => insertPost.run(r)))();
    res.json({ created: rows.length, notScheduled: left, accounts: summary.length });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/* Engajamento */
function engagementPayload(userId) {
  const rows = db
    .prepare(
      `SELECT p.*, a.username FROM posts p LEFT JOIN accounts a ON a.id = p.account_id
       WHERE p.user_id = ? AND p.status = 'published' ORDER BY p.scheduled_at DESC LIMIT 100`
    )
    .all(userId);
  const totals = { posts: rows.length, likes: 0, comments: 0, views: 0, reach: 0, shares: 0, saved: 0 };
  const items = rows.map((r) => {
    let m = {};
    try { m = JSON.parse(r.metrics_json || '{}'); } catch { /* vazio */ }
    for (const k of Object.keys(totals)) if (k !== 'posts') totals[k] += Number(m[k] || 0);
    return {
      id: r.id, username: r.username, video_name: r.video_name, kind: r.kind,
      permalink: r.permalink, scheduled_at: r.scheduled_at, metrics: m, metrics_at: r.metrics_at,
    };
  });
  return { totals, items };
}

app.get('/api/engagement', (req, res) => res.json(engagementPayload(req.user.id)));

const refreshing = new Set();
app.post('/api/engagement/refresh', async (req, res) => {
  const uid = req.user.id;
  if (refreshing.has(uid)) return res.status(409).json({ error: 'Atualização já em andamento.' });
  refreshing.add(uid);
  try {
    const rows = db
      .prepare(
        `SELECT p.id, p.media_id, a.ig_user_id, a.token_enc, a.status AS account_status
         FROM posts p JOIN accounts a ON a.id = p.account_id
         WHERE p.user_id = ? AND p.status = 'published' AND p.media_id IS NOT NULL
         ORDER BY p.scheduled_at DESC LIMIT 25`
      )
      .all(uid);
    for (const r of rows) {
      if (r.account_status !== 'active') continue;
      const m = await meta.mediaMetrics({ igUserId: r.ig_user_id, token: decrypt(r.token_enc) }, r.media_id);
      updatePost(r.id, { metrics_json: JSON.stringify(m), metrics_at: new Date().toISOString() });
    }
    res.json(engagementPayload(uid));
  } catch (err) {
    res.status(500).json({ error: err.message });
  } finally {
    refreshing.delete(uid);
  }
});

/* Configurações */
app.post('/api/settings/wipe', (req, res) => {
  const uid = req.user.id;
  if (db.prepare(`SELECT 1 FROM posts WHERE user_id = ? AND status = 'processing'`).get(uid)) {
    return res.status(409).json({ error: 'Há uma publicação em andamento. Tente em instantes.' });
  }
  const files = db.prepare(`SELECT file FROM videos WHERE user_id = ?`).all(uid);
  db.transaction(() => {
    db.prepare(`DELETE FROM posts WHERE user_id = ?`).run(uid);
    db.prepare(`DELETE FROM videos WHERE user_id = ?`).run(uid);
    db.prepare(`DELETE FROM accounts WHERE user_id = ?`).run(uid);
  })();
  files.forEach((f) => removeFile(f.file));
  res.json({ ok: true });
});

// Erros do multer (tamanho etc.) e demais.
app.use((err, _req, res, _next) => {
  const msg = err.code === 'LIMIT_FILE_SIZE' ? `Arquivo maior que ${cfg.maxUploadMb} MB.` : err.message;
  res.status(400).json({ error: msg });
});

app.listen(cfg.port, () => {
  console.log(`Reels Scheduler em http://localhost:${cfg.port}  (vídeos servidos em ${cfg.publicBaseUrl}/media)`);
  startWorker();
});
