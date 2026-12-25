import 'dotenv/config';

function required(key, minLen = 1) {
  const value = process.env[key];
  if (!value || value.length < minLen) throw new Error(`Falta ${key} no arquivo .env (veja .env.example)`);
  return value;
}

export const cfg = {
  port: Number(process.env.PORT || 3000),
  publicBaseUrl: required('PUBLIC_BASE_URL').replace(/\/+$/, ''),
  encryptionKey: required('ENCRYPTION_KEY', 16),
  allowSignup: process.env.ALLOW_SIGNUP === 'true',
  sessionDays: 14,

  googleClientId: process.env.GOOGLE_CLIENT_ID || '',
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
  googleRedirectUri: process.env.GOOGLE_REDIRECT_URI || '',

  metaAppId: process.env.META_APP_ID || '',
  metaAppSecret: process.env.META_APP_SECRET || '',
  // Login do Facebook para Empresas: ID da Configuração (em vez de lista de permissões).
  metaConfigId: process.env.META_CONFIG_ID || '',
  // ID do negócio (Gerenciador de Negócios) que é dono das contas; ajuda quando o token é de usuário do sistema.
  metaBusinessId: process.env.META_BUSINESS_ID || '',
  oauthScopes:
    process.env.META_SCOPES ||
    'instagram_basic,instagram_content_publish,pages_show_list,pages_read_engagement',
  graphVersion: process.env.GRAPH_VERSION || 'v23.0',
  graphBase: (process.env.GRAPH_BASE || 'https://graph.facebook.com').replace(/\/+$/, ''),

  maxUploadMb: Number(process.env.MAX_UPLOAD_MB || 300),
  maxAttempts: Number(process.env.MAX_ATTEMPTS || 3),
  retryDelayMin: Number(process.env.RETRY_DELAY_MIN || 10),
  tickMs: Number(process.env.TICK_MS || 20000),
  containerTimeoutMs: 15 * 60 * 1000,
  containerPollMs: Number(process.env.CONTAINER_POLL_MS || 5000),
  // Orçamento próprio de chamadas à Graph API por hora (a Meta limita o app inteiro; ao estourar, devolve code 4).
  metaCallsPerHour: Number(process.env.META_CALLS_PER_HOUR || 150),
  quotaCacheMin: Number(process.env.QUOTA_CACHE_MIN || 30),
  // Quantas contas publicam ao mesmo tempo (cada conta publica uma por vez).
  // Menos chamadas por Reel: espera antes da 1ª consulta do processamento e não busca o link do post.
  firstPollMs: Number(process.env.FIRST_POLL_MS || 20000),
  fetchPermalink: process.env.FETCH_PERMALINK === 'true',
  publishConcurrency: Number(process.env.PUBLISH_CONCURRENCY || 3),
};
