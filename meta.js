import { cfg } from './config.js';

const BASE = `${cfg.graphBase}/${cfg.graphVersion}`;
const REDIRECT_URI = `${cfg.publicBaseUrl}/auth/meta/callback`;

// Contador de chamadas na última hora (janela deslizante) para respeitar o limite do app.
const callLog = [];
function trimLog() {
  const cut = Date.now() - 3600_000;
  while (callLog.length && callLog[0] < cut) callLog.shift();
}
export function callsInLastHour() { trimLog(); return callLog.length; }
export const callBudget = () => Number(cfg.metaCallsPerHour) || 150;
export function hasBudget(n) { return callsInLastHour() + n <= callBudget(); }

async function graph(method, pathname, params = {}, token) {
  callLog.push(Date.now());
  const url = new URL(`${BASE}/${pathname}`);
  const body = new URLSearchParams(params);
  if (token) body.set('access_token', token);

  let res;
  if (method === 'GET') {
    url.search = body.toString();
    res = await fetch(url);
  } else {
    res = await fetch(url, { method: 'POST', body });
  }

  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) {
    const e = json.error || {};
    const err = new Error(
      e.message
        ? `${e.message} (code ${e.code}${e.error_subcode ? `/${e.error_subcode}` : ''})`
        : `HTTP ${res.status}`
    );
    err.code = e.code;
    err.subcode = e.error_subcode;
    throw err;
  }
  return json;
}

/* ---------- Publicacao (Instagram Content Publishing) ---------- */
// acc = { igUserId, token }

export async function createContainer(acc, { kind, videoUrl, caption, shareToFeed, coverUrl, thumbOffset }) {
  const params =
    kind === 'STORIES'
      ? { media_type: 'STORIES', video_url: videoUrl }
      : {
          media_type: 'REELS',
          video_url: videoUrl,
          caption: caption || '',
          share_to_feed: shareToFeed ? 'true' : 'false',
        };
  // Capa do Reel: imagem (cover_url) ou quadro do vídeo em milissegundos (thumb_offset).
  if (kind !== 'STORIES') {
    if (coverUrl) params.cover_url = coverUrl;
    else if (Number.isFinite(thumbOffset)) params.thumb_offset = String(Math.round(thumbOffset));
  }
  const json = await graph('POST', `${acc.igUserId}/media`, params, acc.token);
  return json.id;
}

export const containerStatus = (acc, id) =>
  graph('GET', id, { fields: 'status_code,status' }, acc.token);

export async function waitReady(acc, containerId, { initialWaitMs = 0 } = {}) {
  const started = Date.now();
  let polls = 0;
  // Reels costumam levar 15-60 s para processar: esperar antes da 1ª consulta economiza chamadas.
  if (initialWaitMs > 0) await new Promise((r) => setTimeout(r, initialWaitMs));
  for (;;) {
    const s = await containerStatus(acc, containerId);
    if (s.status_code === 'FINISHED' || s.status_code === 'PUBLISHED') return;
    if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') {
      throw new Error(`Container ${s.status_code}: ${s.status || 'sem detalhes'}`);
    }
    if (Date.now() - started > cfg.containerTimeoutMs) {
      throw new Error('Tempo esgotado esperando o processamento do vídeo');
    }
    // espera crescente (poucas consultas por vídeo): 5s, 8s, 11s... até 20s
    polls += 1;
    await new Promise((r) => setTimeout(r, Math.min(15000, (Number(cfg.containerPollMs) || 5000) + 3000 + (polls - 1) * 2000)));
  }
}

export async function publish(acc, containerId) {
  const json = await graph('POST', `${acc.igUserId}/media_publish`, { creation_id: containerId }, acc.token);
  return json.id;
}

export async function permalink(acc, mediaId) {
  try {
    return (await graph('GET', mediaId, { fields: 'permalink' }, acc.token)).permalink || null;
  } catch {
    return null;
  }
}

/** Limite de publicação via API (padrão 100/24h). null se não for possível consultar. */
export async function quota(acc) {
  try {
    const json = await graph(
      'GET',
      `${acc.igUserId}/content_publishing_limit`,
      { fields: 'quota_usage,config' },
      acc.token
    );
    const row = json.data?.[0];
    return row ? { usage: row.quota_usage ?? 0, total: row.config?.quota_total ?? 100 } : null;
  } catch {
    return null;
  }
}

/** Métricas por mídia. Cada métrica é consultada separada: se uma não existir para o tipo, as outras seguem. */
export async function mediaMetrics(acc, mediaId) {
  const out = {};
  try {
    const b = await graph('GET', mediaId, { fields: 'like_count,comments_count' }, acc.token);
    if (b.like_count !== undefined) out.likes = b.like_count;
    if (b.comments_count !== undefined) out.comments = b.comments_count;
  } catch { /* segue */ }
  for (const metric of ['views', 'reach', 'shares', 'saved']) {
    try {
      const r = await graph('GET', `${mediaId}/insights`, { metric }, acc.token);
      const d = r.data?.[0];
      const v = d?.values?.[0]?.value ?? d?.total_value?.value;
      if (v !== undefined) out[metric] = v;
    } catch { /* métrica indisponível para esta mídia */ }
  }
  return out;
}

/* ---------- Conexão de contas (Facebook Login / OAuth) ---------- */

export function oauthUrl(state) {
  const p = new URLSearchParams({
    client_id: cfg.metaAppId,
    redirect_uri: REDIRECT_URI,
    state,
    response_type: 'code',
  });
  if (cfg.metaConfigId) {
    // Login do Facebook para Empresas: permissões e ativos vêm da Configuração.
    p.set('config_id', cfg.metaConfigId);
    p.set('override_default_response_type', 'true');
  } else {
    p.set('scope', cfg.oauthScopes);
  }
  return `https://www.facebook.com/${cfg.graphVersion}/dialog/oauth?${p}`;
}

/** Dados do token (validade e ativos autorizados). Usa o token do app: APP_ID|APP_SECRET. */
export async function debugToken(token) {
  try {
    const j = await graph('GET', 'debug_token', { input_token: token }, `${cfg.metaAppId}|${cfg.metaAppSecret}`);
    return j.data || null;
  } catch {
    return null;
  }
}

/** Negócio ao qual o usuário do sistema pertence (se a Meta informar). */
export async function businessOf(token, id) {
  try {
    const j = await graph('GET', id, { fields: 'business' }, token);
    return j.business?.id ? String(j.business.id) : null;
  } catch {
    return null;
  }
}

/** Contas do Instagram do negócio. Tenta as ligações conhecidas e registra o resultado de cada uma em diag. */
export async function businessInstagramAccounts(token, businessId, diag) {
  const out = [];
  for (const edge of ['instagram_business_accounts', 'owned_instagram_accounts', 'instagram_accounts']) {
    try {
      const j = await graph('GET', `${businessId}/${edge}`, { fields: 'id,username', limit: '100' }, token);
      diag.push(`${edge}=${(j.data || []).length}`);
      for (const x of j.data || []) {
        out.push({ igUserId: String(x.id), username: x.username || '', name: '', pictureUrl: '' });
      }
    } catch (e) {
      diag.push(`${edge}: ${e.message}`);
    }
  }
  return out;
}

/** Quem é o dono do token (ID e nome), se a Meta permitir. */
export async function whoAmI(token) {
  try {
    return await graph('GET', 'me', { fields: 'id,name' }, token);
  } catch {
    return null;
  }
}

/** IDs de contas do Instagram autorizadas, lidos de granular_scopes do debug_token. */
export function instagramIdsFromDebug(dbg) {
  const ids = new Set();
  for (const g of dbg?.granular_scopes || []) {
    if (['instagram_basic', 'instagram_content_publish'].includes(g.scope)) {
      for (const id of g.target_ids || []) ids.add(String(id));
    }
  }
  return [...ids];
}

/** Permissões realmente liberadas para o token (usado no diagnóstico). */
export async function grantedPermissions(token) {
  try {
    const j = await graph('GET', 'me/permissions', {}, token);
    return (j.data || []).filter((x) => x.status === 'granted').map((x) => x.permission);
  } catch {
    return null;
  }
}

export async function exchangeCode(code) {
  const json = await graph('GET', 'oauth/access_token', {
    client_id: cfg.metaAppId,
    client_secret: cfg.metaAppSecret,
    redirect_uri: REDIRECT_URI,
    code,
  });
  return json.access_token;
}

export async function longLivedToken(shortToken) {
  const json = await graph('GET', 'oauth/access_token', {
    grant_type: 'fb_exchange_token',
    client_id: cfg.metaAppId,
    client_secret: cfg.metaAppSecret,
    fb_exchange_token: shortToken,
  });
  return { token: json.access_token, expiresIn: json.expires_in || null };
}

/** Contas profissionais do Instagram ligadas às Páginas do usuário. */
export async function listInstagramAccounts(userToken) {
  const pages = [];
  let after = null;
  for (let i = 0; i < 20; i++) {
    const params = {
      fields: 'id,name,instagram_business_account{id,username,name,profile_picture_url}',
      limit: '100',
    };
    if (after) params.after = after;
    const json = await graph('GET', 'me/accounts', params, userToken);
    pages.push(...(json.data || []));
    after = json.paging?.next ? json.paging?.cursors?.after : null;
    if (!after) break;
  }
  return pages
    .filter((p) => p.instagram_business_account)
    .map((p) => ({
      igUserId: p.instagram_business_account.id,
      username: p.instagram_business_account.username || '',
      name: p.instagram_business_account.name || p.name || '',
      pictureUrl: p.instagram_business_account.profile_picture_url || '',
    }));
}

export async function accountInfo(igUserId, token) {
  const j = await graph('GET', igUserId, { fields: 'username,name,profile_picture_url' }, token);
  return { igUserId, username: j.username || '', name: j.name || '', pictureUrl: j.profile_picture_url || '' };
}
