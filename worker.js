import { cfg } from './config.js';
import { db, updatePost } from './db.js';
import { decrypt } from './util.js';
import * as meta from './meta.js';

const dueStmt = db.prepare(`
  SELECT p.*, v.file AS file, a.ig_user_id AS ig_user_id, a.token_enc AS token_enc, a.status AS account_status
  FROM posts p
  LEFT JOIN videos v ON v.id = p.video_id
  JOIN accounts a ON a.id = p.account_id
  WHERE p.status = 'scheduled' AND p.scheduled_at <= ?
  ORDER BY p.scheduled_at ASC, p.id ASC
  LIMIT 1
`);
const invalidateAccount = db.prepare(`UPDATE accounts SET status = 'invalid' WHERE id = ?`);

let busy = false;
// Intervalo global entre publicações para evitar rajadas de chamadas à Meta.
let nextPublishAt = 0;
const PUBLISH_GAP_MS = 2 * 60_000;
const RATE_LIMIT_COOLDOWN_MS = 60 * 60_000;
const plusMinutes = (min) => new Date(Date.now() + min * 60_000).toISOString();

function fatal(message) {
  const e = new Error(message);
  e.fatal = true;
  return e;
}

// A Meta baixa o vídeo pelo endereço público. Logo depois de ligar o túnel esse endereço
// ainda não existe na internet: nesse caso espera, sem gastar tentativas do Reel.
let tunnelState = { at: 0, ok: false };
async function tunnelReachable() {
  if (/localhost|127\.0\.0\.1/.test(cfg.publicBaseUrl)) return true;
  if (Date.now() - tunnelState.at < (tunnelState.ok ? 120_000 : 20_000)) return tunnelState.ok;
  let ok = false;
  try {
    const r = await fetch(`${cfg.publicBaseUrl}/healthz`, { signal: AbortSignal.timeout(6000) });
    ok = r.ok && (await r.text()).trim() === 'ok';
  } catch { ok = false; }
  if (ok !== tunnelState.ok || !tunnelState.at) {
    console.log(ok ? '[worker] endereço público acessível, publicando.' : '[worker] endereço público ainda não acessível; aguardando (sem gastar tentativas).');
  }
  tunnelState = { at: Date.now(), ok };
  return ok;
}

async function publishOne(post) {
  if (!(await tunnelReachable())) {
    updatePost(post.id, { scheduled_at: plusMinutes(1), error: 'Aguardando o endereço público (túnel) ficar acessível...' });
    return;
  }
  const attempts = post.attempts + 1;
  updatePost(post.id, { status: 'processing', attempts, error: null });

  try {
    if (!post.file) throw fatal('Vídeo removido da biblioteca.');
    if (post.account_status !== 'active') {
      throw fatal('Conta desconectada. Reconecte em "Contas do Instagram" e use Reenviar.');
    }

    const acc = { igUserId: post.ig_user_id, token: decrypt(post.token_enc) };

    const q = await meta.quota(acc);
    if (q && q.usage >= q.total) {
      updatePost(post.id, {
        status: 'scheduled',
        attempts: post.attempts,
        scheduled_at: plusMinutes(60),
        error: `Limite diário da API atingido (${q.usage}/${q.total}); reagendado +1h`,
      });
      return;
    }

    let containerId = post.container_id;

    // Reaproveita o container de uma tentativa anterior (evita publicação duplicada).
    if (containerId) {
      const s = await meta.containerStatus(acc, containerId).catch(() => null);
      if (s?.status_code === 'PUBLISHED') {
        updatePost(post.id, { status: 'published', error: null });
        return;
      }
      if (!s || s.status_code === 'ERROR' || s.status_code === 'EXPIRED') containerId = null;
    }

    if (!containerId) {
      containerId = await meta.createContainer(acc, {
        kind: post.kind,
        videoUrl: `${cfg.publicBaseUrl}/media/${encodeURIComponent(post.file)}`,
        caption: post.caption,
        shareToFeed: !!post.share_to_feed,
        coverUrl: post.cover_file ? `${cfg.publicBaseUrl}/media/${encodeURIComponent(post.cover_file)}` : null,
        thumbOffset: post.cover_offset_ms == null ? NaN : Number(post.cover_offset_ms),
      });
      updatePost(post.id, { container_id: containerId });
    }

    await meta.waitReady(acc, containerId);
    const mediaId = await meta.publish(acc, containerId);
    const link = await meta.permalink(acc, mediaId);

    updatePost(post.id, { status: 'published', media_id: mediaId, permalink: link, error: null });
    console.log(`[worker] #${post.id} publicado (${mediaId})`);
  } catch (err) {
    const tokenDead = err.code === 190;
    const rateLimited = Number(err.code) === 4;
    if (tokenDead) invalidateAccount.run(post.account_id);

    // Code 4 indica limite de solicitações da Meta: não insistir em sequência.
    if (rateLimited) nextPublishAt = Date.now() + RATE_LIMIT_COOLDOWN_MS;
    const final = !rateLimited && (err.fatal || tokenDead || attempts >= cfg.maxAttempts);
    updatePost(post.id, {
      status: final ? 'error' : 'scheduled',
      attempts: rateLimited ? post.attempts : attempts,
      scheduled_at: final ? post.scheduled_at : plusMinutes(rateLimited ? 60 : cfg.retryDelayMin),
      error: tokenDead ? `Token da conta expirou ou foi revogado. Reconecte a conta. (${err.message})`
        : rateLimited ? `Limite de solicitações da Meta (code 4); fila pausada por 1 hora. (${err.message})`
        : err.message,
    });
    console.error(`[worker] #${post.id} falhou (${rateLimited ? 'pausa de 1h' : `${attempts}/${cfg.maxAttempts}`}): ${err.message}`);
  }
}

export async function runNow() {
  if (busy) return;
  busy = true;
  try {
    for (;;) {
      // No máximo um Reel por vez, com 2 minutos entre o fim de uma tentativa e a próxima.
      if (Date.now() < nextPublishAt) break;
      const due = dueStmt.get(new Date().toISOString());
      if (!due) break;
      await publishOne(due);
      // Se a Meta sinalizar code 4, publishOne já define uma pausa maior de 1 hora.
      if (Date.now() >= nextPublishAt) nextPublishAt = Date.now() + PUBLISH_GAP_MS;
    }
  } finally {
    busy = false;
  }
}

export function startWorker() {
  setInterval(runNow, cfg.tickMs);
  runNow();
}
