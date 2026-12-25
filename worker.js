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
  LIMIT 300
`);
const invalidateAccount = db.prepare(`UPDATE accounts SET status = 'invalid' WHERE id = ?`);

let busy = false;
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

// Cache da cota diária por conta (evita 1 chamada extra por Reel)
const quotaCache = new Map();
async function quotaCached(acc, key) {
  const c = quotaCache.get(key);
  if (c && Date.now() - c.at < (Number(cfg.quotaCacheMin) || 30) * 60_000) return c.q;
  const q = await meta.quota(acc);
  quotaCache.set(key, { at: Date.now(), q: q ? { ...q } : null });
  return q;
}

// Pausa global quando a Meta responde que o app passou do limite de chamadas
let pausedUntil = 0;
const RATE_CODES = new Set([4, 17, 32, 613]);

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

    const q = await quotaCached(acc, post.account_id);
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
    let reusedContainer = false;

    // Reaproveita o container de uma tentativa anterior (evita publicação duplicada).
    if (containerId) {
      const s = await meta.containerStatus(acc, containerId).catch(() => null);
      if (s?.status_code === 'PUBLISHED') {
        updatePost(post.id, { status: 'published', error: null });
        return;
      }
      if (!s || s.status_code === 'ERROR' || s.status_code === 'EXPIRED') containerId = null;
      else reusedContainer = true;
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

    await meta.waitReady(acc, containerId, { initialWaitMs: reusedContainer ? 0 : Number(cfg.firstPollMs ?? 20000) });
    const mediaId = await meta.publish(acc, containerId);
    const link = cfg.fetchPermalink ? await meta.permalink(acc, mediaId) : null;

    updatePost(post.id, { status: 'published', media_id: mediaId, permalink: link, error: null });
    const qc = quotaCache.get(post.account_id);
    if (qc?.q) qc.q.usage += 1;
    console.log(`[worker] #${post.id} publicado (${mediaId})`);
  } catch (err) {
    if (RATE_CODES.has(err.code)) {
      // Limite da Meta para o app: não é culpa do Reel. Espera, sem gastar tentativa.
      pausedUntil = Date.now() + 15 * 60_000;
      updatePost(post.id, {
        status: 'scheduled',
        attempts: post.attempts,
        scheduled_at: plusMinutes(15),
        error: `Limite de chamadas da Meta atingido; aguardando 15 min (${err.message})`,
      });
      console.error(`[worker] #${post.id} limite da Meta (code ${err.code}); pausa de 15 min, sem gastar tentativa.`);
      return;
    }
    const tokenDead = err.code === 190;
    if (tokenDead) invalidateAccount.run(post.account_id);

    const final = err.fatal || tokenDead || attempts >= cfg.maxAttempts;
    updatePost(post.id, {
      status: final ? 'error' : 'scheduled',
      scheduled_at: final ? post.scheduled_at : plusMinutes(cfg.retryDelayMin),
      error: tokenDead ? `Token da conta expirou ou foi revogado. Reconecte a conta. (${err.message})` : err.message,
    });
    console.error(`[worker] #${post.id} falhou (${attempts}/${cfg.maxAttempts}): ${err.message}`);
  }
}

let lastBudgetLog = 0;
const running = new Set();
const inflightAcc = new Set();
const inflightPost = new Set();

export async function runNow() {
  if (busy) return;
  busy = true;
  try {
    for (;;) {
      if (Date.now() < pausedUntil) break;
      if (running.size >= (Number(cfg.publishConcurrency) || 3)) { await Promise.race(running); continue; }

      // próximo Reel vencido cuja conta não está publicando agora (uma por vez em cada conta)
      const due = dueStmt
        .all(new Date().toISOString())
        .find((p) => !inflightAcc.has(p.account_id) && !inflightPost.has(p.id));
      if (!due) {
        if (running.size) { await Promise.race(running); continue; }
        break;
      }
      if (!meta.hasBudget(5)) {
        if (Date.now() - lastBudgetLog > 300_000) {
          lastBudgetLog = Date.now();
          console.log(`[worker] aguardando orçamento de chamadas da Meta (${meta.callsInLastHour()}/${meta.callBudget()} na última hora); os Reels saem conforme o orçamento libera.`);
        }
        if (running.size) { await Promise.race(running); continue; }
        break;
      }
      inflightAcc.add(due.account_id);
      inflightPost.add(due.id);
      const task = publishOne(due)
        .catch((e) => console.error(`[worker] erro inesperado no #${due.id}: ${e.message}`))
        .finally(() => {
          inflightAcc.delete(due.account_id);
          inflightPost.delete(due.id);
          running.delete(task);
        });
      running.add(task);
    }
    await Promise.allSettled([...running]);
  } finally {
    busy = false;
  }
}

export function startWorker() {
  setInterval(runNow, cfg.tickMs);
  runNow();
}
