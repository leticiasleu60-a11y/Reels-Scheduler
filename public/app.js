'use strict';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (iso) => new Date(iso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
const num = (n) => Number(n || 0).toLocaleString('pt-BR');
const STATUS = { scheduled: 'Pendente', processing: 'Publicando', published: 'Publicado', error: 'Falhou', cancelled: 'Cancelado' };

const app = $('#app');
let me = null;
let kind = 'REELS';
let filter = 'all';
let timer = null;

/* ---------- utilidades ---------- */
async function api(method, url, body) {
  const opts = { method, headers: {} };
  if (body instanceof FormData) opts.body = body;
  else if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  const json = await res.json().catch(() => ({}));
  if (res.status === 401 && me) {
    me = null;
    renderAuth('login');
    throw new Error('Sessão expirada. Entre novamente.');
  }
  if (!res.ok) throw new Error(json.error || `Erro ${res.status}`);
  return json;
}

function toast(msg, bad = false) {
  let t = $('#toast');
  if (!t) {
    t = document.createElement('div');
    t.id = 'toast';
    document.body.appendChild(t);
  }
  t.className = bad ? 'bad' : '';
  t.textContent = msg;
  clearTimeout(t._t);
  t._t = setTimeout(() => t.remove(), 5000);
}

function openModal(html) {
  const root = $('#modal-root');
  root.innerHTML = `<div class="overlay"><div class="modal card">${html}</div></div>`;
  $('.overlay', root).addEventListener('mousedown', (e) => {
    if (e.target.classList.contains('overlay')) closeModal();
  });
  return $('.modal', root);
}
const closeModal = () => { $('#modal-root').innerHTML = ''; };

async function guard(fn) {
  try { return await fn(); } catch (e) { toast(e.message, true); }
}

/* ---------- login / cadastro ---------- */
async function renderAuth(mode = 'login') {
  const conf = await fetch('/api/auth/config').then((r) => r.json()).catch(() => ({ allowSignup: false }));
  const login = mode === 'login';
  app.innerHTML = `
    <div class="auth">
      <form id="authForm" class="card auth-card">
        <div class="brand">REELS SCHEDULER</div>
        <h1>${login ? 'Entre na sua conta' : 'Criar cadastro'}</h1>
        <label>E-mail<input name="email" type="email" required autocomplete="username"></label>
        <label>Senha<input name="password" type="password" required minlength="${login ? 1 : 8}" autocomplete="${login ? 'current-password' : 'new-password'}"></label>
        <button class="btn">${login ? 'Entrar' : 'Cadastrar'}</button>
        <div id="authErr" class="err"></div>
        ${login
          ? (conf.allowSignup ? '<a href="#" id="swap">Criar cadastro</a>' : '')
          : '<a href="#" id="swap">Já tenho conta</a>'}
      </form>
    </div>`;
  const swap = $('#swap');
  if (swap) swap.onclick = (e) => { e.preventDefault(); renderAuth(login ? 'register' : 'login'); };
  $('#authForm').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api('POST', login ? '/api/auth/login' : '/api/auth/register', {
        email: fd.get('email'),
        password: fd.get('password'),
      });
      await boot();
    } catch (err) {
      $('#authErr').textContent = err.message;
    }
  };
}

/* ---------- estrutura: menu lateral + topo ---------- */
const NAV_MAIN = [
  ['visao-geral', '▦', 'Visão geral'],
  ['contas', '◎', 'Contas do Instagram'],
  ['engajamento', '↗', 'Engajamento'],
  ['biblioteca', '▣', 'Biblioteca de vídeos'],
  ['agendamentos', '◷', 'Agendamentos'],
];
const NAV_SYS = [['configuracoes', '⚙', 'Configurações']];
const TITLES = Object.fromEntries([...NAV_MAIN, ...NAV_SYS].map(([k, , t]) => [k, t]));

function renderShell() {
  const item = ([k, ic, t]) => `<a class="nav" href="#/${k}" data-r="${k}"><span class="ic">${ic}</span>${t}</a>`;
  app.innerHTML = `
    <div class="shell">
      <aside id="side">
        <div class="brand">REELS SCHEDULER</div>
        <div class="grp">MENU PRINCIPAL</div>${NAV_MAIN.map(item).join('')}
        <div class="grp">SISTEMA</div>${NAV_SYS.map(item).join('')}
      </aside>
      <div class="main">
        <header class="top">
          <button class="icon" id="burger" aria-label="Menu">☰</button>
          <span class="muted">Painel / <b id="crumb" style="color:var(--text)"></b></span>
          <span class="grow"></span>
          <span class="muted">${esc(me.email)}</span>
          <button class="btn ghost sm" id="logout">Sair</button>
        </header>
        <main id="content"></main>
      </div>
    </div>`;
  $('#burger').onclick = () => $('#side').classList.toggle('open');
  $('#logout').onclick = async () => { await api('POST', '/api/auth/logout'); me = null; renderAuth('login'); };
}

const PAGES = {
  'visao-geral': pgOverview,
  contas: pgAccounts,
  engajamento: pgEngagement,
  biblioteca: pgLibrary,
  agendamentos: pgAgendamentos,
  configuracoes: pgSettings,
};

async function route() {
  if (!me) return;
  clearInterval(timer);
  const [path, qs] = (location.hash.replace(/^#\//, '') || 'visao-geral').split('?');
  const key = PAGES[path] ? path : 'visao-geral';
  $$('.nav').forEach((a) => a.classList.toggle('active', a.dataset.r === key));
  $('#crumb').textContent = TITLES[key];
  $('#side').classList.remove('open');
  const content = $('#content');
  content.innerHTML = '<p class="muted">Carregando...</p>';
  try {
    const ctl = await PAGES[key](content, new URLSearchParams(qs || ''));
    if (ctl?.refresh) timer = setInterval(() => ctl.refresh().catch(() => {}), 15000);
  } catch (e) {
    content.innerHTML = `<p class="err">${esc(e.message)}</p>`;
  }
}

/* ---------- Visão geral ---------- */
async function pgOverview(el) {
  const [o, sys] = await Promise.all([api('GET', '/api/overview'), api('GET', '/api/system')]);
  const stat = (l, n) => `<div class="card stat"><div class="n">${num(n)}</div><div class="l">${l}</div></div>`;
  const feat = (title, sub, ok) =>
    `<li><div>${title}<small>${sub}</small></div><span class="badge ${ok ? 'b-ok' : 'b-warn'}">${ok ? 'Ativo' : 'Em configuração'}</span></li>`;

  el.innerHTML = `
    <div class="page">
      <div class="stats">
        ${stat('Contas cadastradas', o.counts.accounts)}
        ${stat('Vídeos na biblioteca', o.counts.videos)}
        ${stat('Agendamentos', o.counts.scheduled)}
        ${stat('Publicados', o.counts.published)}
      </div>
      <div class="grid2">
        <section class="card">
          <h2>Próximos agendamentos</h2>
          ${o.upcoming.length
            ? `<div class="table-wrap"><table><thead><tr><th><input type="checkbox" id="selAll"></th><th>Vídeo</th><th>Conta</th><th>Horário</th></tr></thead><tbody>
                ${o.upcoming.map((p) => `<tr><td>${esc(p.video_name)}<div class="muted">${p.kind === 'STORIES' ? 'Story' : 'Reel'}</div></td><td>@${esc(p.username)}</td><td>${fmt(p.scheduled_at)}</td></tr>`).join('')}
              </tbody></table></div>`
            : '<p class="muted">Nada agendado ainda. Vá em Agendamentos.</p>'}
        </section>
        <section class="card">
          <h2>Recursos do sistema</h2>
          <ul class="feat">
            ${feat('Publicação automática', 'Worker que publica na hora marcada', sys.worker)}
            ${feat('Contas conectadas', `${sys.accountsActive} ativa(s) de ${sys.accountsTotal}`, sys.accountsActive > 0)}
            ${feat('Login com a Meta (OAuth)', sys.metaOAuth ? 'META_APP_ID configurado' : 'Defina META_APP_ID e META_APP_SECRET', sys.metaOAuth)}
            ${feat('URL pública dos vídeos', esc(sys.publicUrl) + (sys.publicUrlHttps ? '' : ' (precisa ser https)'), sys.publicUrlHttps)}
          </ul>
        </section>
      </div>
    </div>`;
}

/* ---------- Contas do Instagram ---------- */
async function pgAccounts(el, qs) {
  const flash = qs.get('ok')
    ? `<p class="badge b-ok">${esc(qs.get('ok'))} conta(s) conectada(s).</p>`
    : qs.get('erro') ? `<p class="err">${esc(qs.get('erro'))}</p>` : '';
  const list = await api('GET', '/api/accounts');

  el.innerHTML = `
    <div class="page">
      <div class="toolbar"><h2>Contas do Instagram</h2><span class="grow"></span><button class="btn" id="add">＋ Adicionar conta</button></div>
      ${flash}
      ${list.length ? `<div class="cards">${list.map((a) => `
        <div class="card stack">
          <div class="acct">
            ${a.picture_url ? `<img class="avatar" src="${esc(a.picture_url)}" alt="" referrerpolicy="no-referrer">` : '<div class="avatar">◎</div>'}
            <div>${a.username ? `<a class="ig-handle" href="https://www.instagram.com/${encodeURIComponent(a.username)}/" target="_blank" rel="noopener noreferrer" title="Abrir perfil no Instagram"><b>@${esc(a.username)}</b></a>` : `<b>@${esc(a.ig_user_id)}</b>`}<div class="muted">${esc(a.name)}</div></div>
          </div>
          <div><span class="badge ${a.status === 'active' ? 'b-ok' : 'b-bad'}">${a.status === 'active' ? 'Conectada' : 'Reconectar'}</span></div>
          <div class="muted">${a.token_expires_at ? 'Token até ' + fmt(a.token_expires_at) : 'Token manual (sem data de validade informada)'}</div>
          <button class="btn danger sm" data-del="${a.id}">Remover</button>
        </div>`).join('')}</div>`
        : '<div class="card"><p class="muted">Nenhuma conta conectada. Clique em “Adicionar conta”.</p></div>'}
    </div>`;

  $('#add').onclick = openAddAccount;
  $$('[data-del]', el).forEach((b) => {
    b.onclick = () => guard(async () => {
      if (!confirm('Remover esta conta? Os agendamentos dela também serão apagados.')) return;
      await api('DELETE', `/api/accounts/${b.dataset.del}`);
      route();
    });
  });
}

async function openAddAccount() {
  const sys = await api('GET', '/api/system');
  const m = openModal(`
    <div id="step1">
      <h2>Adicionar conta</h2>
      <h3>Confira o Instagram</h3>
      <ul class="check">
        <li>A conta precisa ser <b>Profissional</b> (Comercial ou Criador).</li>
        <li>Ela precisa estar vinculada a uma <b>Página do Facebook</b>.</li>
        <li>Você será levado à Meta para autorizar a publicação de Reels.</li>
      </ul>
      ${sys.metaOAuth ? '' : '<p class="err">Login com a Meta não configurado (META_APP_ID / META_APP_SECRET no .env). Use o token manual abaixo.</p>'}
      <div class="row">
        <button class="btn ghost" id="mBack">Voltar</button>
        <a class="btn ${sys.metaOAuth ? '' : 'disabled'}" href="/auth/meta/start">Continuar para a Meta</a>
      </div>
      <p class="muted"><a href="#" id="showManual">Adicionar com token manual</a></p>
      <p class="muted"><a href="#" id="showBulk">Importar várias contas de uma vez</a></p>
    </div>
    <form id="manual" class="stack" hidden>
      <h3>Token manual</h3>
      <label>ID da conta do Instagram (numérico)<input name="igUserId" inputmode="numeric" required></label>
      <label>Token de acesso (com instagram_content_publish)<input name="token" type="password" required autocomplete="off"></label>
      <div class="row"><button type="button" class="btn ghost" id="mBack2">Voltar</button><button class="btn">Validar e salvar</button></div>
    </form>
    <form id="bulk" class="stack" hidden>
      <h3>Importar em lote</h3>
      <p class="muted">Só para contas que você administra. Melhor opção: token de <b>usuário do sistema</b> do Gerenciador de Negócios, que não expira e enxerga todas as Páginas atribuídas a ele.</p>
      <label>Um token só (importa todas as contas das Páginas dele)<input name="token" type="password" autocomplete="off"></label>
      <div><button type="button" class="btn sm" id="bulkToken">Importar todas</button></div>
      <label>Ou uma lista de IDs, um por linha (use ID,TOKEN se o token for diferente do campo acima)<textarea name="text" rows="6" autocomplete="off" spellcheck="false"></textarea></label>
      <div class="row"><button type="button" class="btn ghost" id="mBack3">Voltar</button><button class="btn">Importar lista</button></div>
      <div id="bulkOut" class="muted"></div>
    </form>`);
  $('#mBack', m).onclick = closeModal;
  $('#showManual', m).onclick = (e) => { e.preventDefault(); $('#step1', m).hidden = true; $('#manual', m).hidden = false; };
  $('#mBack2', m).onclick = () => { $('#manual', m).hidden = true; $('#step1', m).hidden = false; };
  $('#showBulk', m).onclick = (e) => { e.preventDefault(); $('#step1', m).hidden = true; $('#bulk', m).hidden = false; };
  $('#mBack3', m).onclick = () => { $('#bulk', m).hidden = true; $('#step1', m).hidden = false; };
  $('#bulkToken', m).onclick = (e) => {
    const token = $('#bulk', m).elements.token.value.trim();
    if (!token) return toast('Cole o token.', true);
    e.target.disabled = true;
    guard(async () => {
      const r = await api('POST', '/api/accounts/token', { token });
      $('#bulkOut', m).innerHTML =
        `<b>${r.imported}</b> conta(s) importada(s): ${esc(r.usernames.map((u) => '@' + u).join(', '))}` +
        (r.notes?.length ? `<div class="muted">Detalhes: ${esc(r.notes.join(' | '))}</div>` : '');
      toast(`${r.imported} conta(s) importada(s).`);
    }).finally(() => { e.target.disabled = false; });
  };
  $('#bulk', m).onsubmit = (e) => {
    e.preventDefault();
    const text = e.target.elements.text.value;
    if (!text.trim()) return toast('Cole a lista.', true);
    guard(async () => {
      const r = await api('POST', '/api/accounts/bulk', { text, defaultToken: e.target.elements.token.value.trim() });
      $('#bulkOut', m).innerHTML =
        `<b>${r.imported}</b> importada(s), <b>${r.failed}</b> com erro.` +
        r.results.filter((x) => !x.ok).map((x) => `<div class="err">Linha ${x.line}: ${esc(x.error)}</div>`).join('');
      e.target.elements.text.value = '';
      toast(`${r.imported} conta(s) importada(s).`, r.failed > 0 && r.imported === 0);
    });
  };
  $('#manual', m).onsubmit = (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    guard(async () => {
      const r = await api('POST', '/api/accounts/manual', { igUserId: fd.get('igUserId'), token: fd.get('token') });
      closeModal();
      toast(`@${r.username} conectada.`);
      route();
    });
  };
}

/* ---------- Biblioteca de vídeos ---------- */
// Requisitos da API de Reels: 3-90 s, 9:16, mínimo 540x960 (recomendado 1080x1920), MP4/MOV.
function videoWarnings(v, maxMb = 300) {
  const w = [];
  if (v.duration_s == null || v.width == null) return w;
  if (v.duration_s < 3) w.push('Curto demais (mín. 3 s)');
  if (v.duration_s > 90) w.push('Longo demais (máx. 90 s)');
  const ratio = v.width / v.height;
  if (Math.abs(ratio - 9 / 16) > 0.03) w.push(`Proporção ${v.width}×${v.height} (ideal 9:16)`);
  else if (v.width < 540 || v.height < 960) w.push(`Resolução baixa ${v.width}×${v.height} (mín. 540×960)`);
  if (v.size / 1048576 > maxMb) w.push(`Arquivo acima de ${maxMb} MB`);
  return w;
}

function probeVideo(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const el = document.createElement('video');
    const done = (r) => { URL.revokeObjectURL(url); resolve(r); };
    el.preload = 'metadata';
    el.muted = true;
    el.onloadedmetadata = () => done({ durationS: el.duration, width: el.videoWidth, height: el.videoHeight });
    el.onerror = () => done(null);
    setTimeout(() => done(null), 15000);
    el.src = url;
  });
}

async function pgLibrary(el) {
  const sys = await api('GET', '/api/system');

  async function draw() {
    const vids = await api('GET', '/api/videos');
    $('#grid', el).innerHTML = vids.length
      ? vids.map((v) => {
          const warns = videoWarnings(v, sys.maxUploadMb);
          return `
        <div class="card vid" data-vid="${v.id}">
          <video src="/media/${encodeURIComponent(v.file)}#t=0.5" preload="metadata" controls muted playsinline></video>
          <div class="name">${esc(v.original_name)}</div>
          <div class="muted">${(v.size / 1048576).toFixed(1)} MB${v.duration_s != null ? ` · ${Math.round(v.duration_s)} s · ${v.width}×${v.height}` : ''} · ${fmt(v.created_at)}${v.pending ? ` · ${v.pending} agendamento(s)` : ''}</div>
          ${warns.length ? `<div class="err">⚠ ${warns.map(esc).join(' · ')}</div>` : v.duration_s != null ? '<div class="ok">✓ Dentro dos requisitos</div>' : ''}
          <label class="stack">Legenda padrão<textarea data-cap="${v.id}" maxlength="2200" rows="2" placeholder="Usada ao agendar este vídeo">${esc(v.caption)}</textarea></label>
          <div class="muted">Capa: ${v.cover_file ? `<img class="cover" src="/media/${encodeURIComponent(v.cover_file)}" alt="capa">` : v.cover_offset_ms != null ? `quadro em ${(v.cover_offset_ms / 1000).toFixed(1)} s` : 'automática (início)'}</div>
          <div class="actions">
            <button class="btn ghost sm" data-frame="${v.id}">Usar quadro atual</button>
            <button class="btn ghost sm" data-img="${v.id}">Enviar imagem</button>
            ${v.cover_file || v.cover_offset_ms != null ? `<button class="btn ghost sm" data-nocover="${v.id}">Limpar capa</button>` : ''}
            <button class="btn danger sm" data-del="${v.id}">Apagar</button>
          </div>
        </div>`;
        }).join('')
      : '<p class="muted">Biblioteca vazia.</p>';

    $$('[data-del]', el).forEach((b) => {
      b.onclick = () => guard(async () => {
        if (!confirm('Apagar este vídeo?')) return;
        await api('DELETE', `/api/videos/${b.dataset.del}`);
        draw();
      });
    });
    $$('[data-cap]', el).forEach((t) => {
      t.onchange = () => guard(async () => { await api('PATCH', `/api/videos/${t.dataset.cap}`, { caption: t.value }); toast('Legenda salva.'); });
    });
    $$('[data-frame]', el).forEach((b) => {
      b.onclick = () => guard(async () => {
        const vid = $('video', b.closest('.vid'));
        const ms = Math.round(vid.currentTime * 1000);
        await api('PATCH', `/api/videos/${b.dataset.frame}`, { coverOffsetMs: ms, clearCover: true });
        toast(`Capa definida no quadro de ${(ms / 1000).toFixed(1)} s.`);
        draw();
      });
    });
    $$('[data-img]', el).forEach((b) => {
      b.onclick = () => {
        const inp = document.createElement('input');
        inp.type = 'file';
        inp.accept = 'image/jpeg,image/png';
        inp.onchange = () => guard(async () => {
          if (!inp.files[0]) return;
          const fd = new FormData();
          fd.append('cover', inp.files[0]);
          await api('POST', `/api/videos/${b.dataset.img}/cover`, fd);
          toast('Capa enviada.');
          draw();
        });
        inp.click();
      };
    });
    $$('[data-nocover]', el).forEach((b) => {
      b.onclick = () => guard(async () => {
        await api('PATCH', `/api/videos/${b.dataset.nocover}`, { clearCover: true, coverOffsetMs: null });
        draw();
      });
    });
  }

  async function send(files) {
    const ok = [...files].filter((f) => /\.(mp4|mov)$/i.test(f.name));
    if (!ok.length) return toast('Use arquivos MP4 ou MOV.', true);
    const fd = new FormData();
    ok.forEach((f) => fd.append('videos', f));
    $('#up', el).textContent = `Enviando ${ok.length} arquivo(s)...`;
    await guard(async () => {
      const r = await api('POST', '/api/videos', fd);
      $('#up', el).textContent = 'Checando vídeos...';
      // medir no navegador (duração e resolução) e guardar
      for (let i = 0; i < ok.length; i++) {
        const m = await probeVideo(ok[i]);
        if (m && r.ids?.[i]) await api('PATCH', `/api/videos/${r.ids[i]}`, m);
      }
      toast(`${ok.length} vídeo(s) adicionados.`);
    });
    $('#up', el).textContent = 'Escolha vários arquivos ou arraste e solte aqui';
    draw();
  }

  el.innerHTML = `
    <div class="page">
      <div class="toolbar"><h2>Biblioteca de vídeos</h2><span class="grow"></span><button class="btn" id="pick">＋ Adicionar vídeo</button></div>
      <div class="drop" id="drop"><span id="up">Escolha vários arquivos ou arraste e solte aqui</span><div class="muted">MP4 ou MOV, vertical 9:16, 3 a 90 s, até ${sys.maxUploadMb} MB cada</div></div>
      <input type="file" id="file" accept="video/mp4,video/quicktime" multiple hidden>
      <div class="cards" id="grid"></div>
    </div>`;
  $('#pick').onclick = $('#drop').onclick = () => $('#file').click();
  $('#file').onchange = (e) => { send(e.target.files); e.target.value = ''; };
  const drop = $('#drop');
  ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (e) => send(e.dataTransfer.files));
  await draw();
}

/* ---------- Preparar contas ---------- */
async function pgPrepare(el) {
  const STEPS = [
    ['step_pro', 'Virar conta profissional',
     'No app do Instagram (logado na conta): Perfil → ☰ → Configurações e atividade → Tipo de conta e ferramentas → Mudar para conta profissional (Criador ou Empresa).'],
    ['step_page', 'Vincular à Página do Facebook',
     'Instagram: Editar perfil → Página (ou Configurações → Central de Contas → Perfis). Escolha ou crie a Página. Se for em uma conta do Facebook diferente, entre nela primeiro.'],
    ['step_check', 'Conferir no Business Suite',
     'Abra business.facebook.com → Configurações → Contas do Instagram. A conta deve aparecer ali; o ID numérico fica nessa tela.'],
  ];
  let rows = [];
  const open = new Set();

  async function load() { rows = await api('GET', '/api/prep'); draw(); }

  function draw() {
    const done = rows.filter((r) => r.imported).length;
    $('#prepList', el).innerHTML = rows.length
      ? rows.map((r) => {
          const n = STEPS.filter(([k]) => r[k]).length;
          return `
        <div class="card prep" data-id="${r.id}">
          <div class="toolbar">
            <strong>@${esc(r.username)}</strong>
            <span class="badge ${r.imported ? 'b-published' : 'b-scheduled'}">${r.imported ? 'Importada' : `${n}/3 etapas`}</span>
            <span class="grow"></span>
            <a href="https://www.instagram.com/${esc(r.username)}/" target="_blank" rel="noopener" class="btn ghost sm">Abrir perfil</a>
            <button class="btn ghost sm" data-tog="${r.id}">${open.has(r.id) ? 'Fechar' : 'Etapas'}</button>
            <button class="btn danger sm" data-del="${r.id}">✕</button>
          </div>
          ${open.has(r.id) ? `
          <div class="stack">
            ${STEPS.map(([k, t, h]) => `<label class="step"><input type="checkbox" data-step="${k}" ${r[k] ? 'checked' : ''}> <b>${t}</b><div class="muted">${h}</div></label>`).join('')}
            ${r.imported ? '' : `
            <div class="row">
              <label>ID numérico da conta<input data-ig placeholder="ex.: 17841428573281399" inputmode="numeric"></label>
              <button class="btn" data-imp="${r.id}">Importar</button>
            </div>`}
          </div>` : ''}
        </div>`;
        }).join('')
      : '<p class="muted">Nenhuma conta na lista. Cole os @ acima.</p>';
    $('#prepCount', el).textContent = rows.length ? `${done} de ${rows.length} importadas` : '';
  }

  el.innerHTML = `
    <div class="page">
      <div class="toolbar"><h2>Preparar contas</h2><span class="grow"></span><span class="muted" id="prepCount"></span></div>
      <section class="card stack">
        <p class="muted">Lista de tarefas para deixar cada conta pronta. O painel <b>nunca pede senha</b> e não entra em nenhuma conta: você faz as etapas no seu Instagram/Facebook e marca aqui. No fim, informe o ID e a conta é importada.</p>
        <label>@ das contas (um por linha, ou separados por vírgula)<textarea id="prepText" rows="4" placeholder="@conta1&#10;@conta2"></textarea></label>
        <button class="btn" id="prepAdd">Adicionar à lista</button>
        <label>Token da Meta (usado nas importações desta página; não fica salvo aqui)<input id="prepToken" type="password" autocomplete="off" placeholder="cole o token do Graph API Explorer"></label>
      </section>
      <div id="prepList" class="stack"></div>
    </div>`;

  $('#prepAdd', el).onclick = () => guard(async () => {
    const r = await api('POST', '/api/prep', { text: $('#prepText', el).value });
    $('#prepText', el).value = '';
    toast(`${r.added} conta(s) adicionada(s).`);
    load();
  });

  $('#prepList', el).addEventListener('click', (e) => {
    const t = e.target.closest('button[data-tog],button[data-del],button[data-imp]');
    if (!t) return;
    if (t.dataset.tog) { const id = Number(t.dataset.tog); open.has(id) ? open.delete(id) : open.add(id); draw(); return; }
    if (t.dataset.del) {
      if (!confirm('Remover da lista?')) return;
      guard(async () => { await api('DELETE', `/api/prep/${t.dataset.del}`); load(); });
      return;
    }
    const card = t.closest('.prep');
    const token = $('#prepToken', el).value.trim();
    const igUserId = $('[data-ig]', card).value.trim();
    if (!token) return toast('Cole o token da Meta no topo da página.', true);
    guard(async () => {
      const r = await api('POST', `/api/prep/${t.dataset.imp}/import`, { igUserId, token });
      toast(`@${r.username} importada.`);
      load();
    });
  });

  $('#prepList', el).addEventListener('change', (e) => {
    const k = e.target.dataset.step;
    if (!k) return;
    const id = Number(e.target.closest('.prep').dataset.id);
    guard(async () => { await api('PATCH', `/api/prep/${id}`, { [k]: e.target.checked }); const r = rows.find((x) => x.id === id); r[k] = e.target.checked ? 1 : 0; draw(); });
  });

  await load();
}

/* ---------- Agendamentos: abas rápido / único ---------- */
let schedMode = 'quick';
async function pgAgendamentos(el) {
  el.innerHTML = `<div class="page"><div class="toolbar"><div class="seg" id="modeSeg">
      <button data-m="quick">⚡ Agendamento rápido</button><button data-m="single">◷ Agendamento único</button></div></div>
      <div id="schedBody"></div></div>`;
  let ctl = null;
  async function show() {
    $$('#modeSeg button', el).forEach((b) => b.classList.toggle('on', b.dataset.m === schedMode));
    const body = $('#schedBody', el);
    body.innerHTML = '<p class="muted">Carregando...</p>';
    quickAbort = true;
    ctl = schedMode === 'quick' ? await pgQuick(body) : await pgSchedules(body);
  }
  $('#modeSeg', el).onclick = (e) => { if (e.target.dataset.m && e.target.dataset.m !== schedMode) { schedMode = e.target.dataset.m; guard(show); } };
  await show();
  return { refresh: async () => { if (ctl?.refresh) await ctl.refresh(); } };
}

/* ---------- Agendamento rápido por conta ---------- */
let quickAbort = false;

function makeThumb(video) {
  return new Promise((resolve) => {
    const el = document.createElement('video');
    const fail = () => resolve(null);
    el.muted = true;
    el.preload = 'auto';
    el.playsInline = true;
    el.onerror = fail;
    el.onloadedmetadata = () => { el.currentTime = Math.min(0.5, (el.duration || 1) / 2); };
    el.onseeked = () => {
      try {
        const w = 180;
        const h = Math.round((w * el.videoHeight) / el.videoWidth) || 320;
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        c.getContext('2d').drawImage(el, 0, 0, w, h);
        c.toBlob((b) => { el.removeAttribute('src'); el.load(); resolve(b); }, 'image/jpeg', 0.7);
      } catch { resolve(null); }
    };
    setTimeout(fail, 20000);
    el.src = `/media/${encodeURIComponent(video.file)}`;
  });
}

async function pgQuick(el) {
  quickAbort = false;
  const [accountsAll, videos, folders0, postsAll] = await Promise.all([api('GET', '/api/accounts'), api('GET', '/api/videos'), api('GET', '/api/folders'), api('GET', '/api/posts')]);
  // horários já ocupados por conta (pendentes), em minutos desde 1970
  const takenByAcc = new Map();
  const loadTaken = (rows) => {
    takenByAcc.clear();
    rows.filter((p) => ['scheduled', 'processing'].includes(p.status)).forEach((p) => {
      if (!takenByAcc.has(p.account_id)) takenByAcc.set(p.account_id, new Set());
      takenByAcc.get(p.account_id).add(Math.floor(new Date(p.scheduled_at).getTime() / 60000));
    });
  };
  loadTaken(postsAll);
  let folders = folders0;
  const accounts = accountsAll.filter((a) => a.status === 'active');
  if (!accounts.length || !videos.length) {
    el.innerHTML = '<div class="card"><p class="muted">Conecte contas em “Contas do Instagram” e envie vídeos na “Biblioteca de vídeos” para usar o agendamento rápido.</p></div>';
    return;
  }

  const sel = new Map();           // accountId | 'shared' -> [videoId,...] na ordem escolhida
  const useAcc = new Set(accounts.map((a) => a.id));
  const fsel = new Set();          // seleção para pastas (botão direito)
  let cur = 'all';                 // all | none | id da pasta
  const vById = new Map(videos.map((v) => [v.id, v]));
  const folderIds = (v) => (v.folder_ids ? String(v.folder_ids).split(',').map(Number) : []);
  const visible = () => videos.filter((v) => cur === 'all' || (cur === 'none' ? !folderIds(v).length : folderIds(v).includes(cur)));
  const getSel = (k) => sel.get(k) || [];
  const manual = new Map();        // `${conta}:${video}` -> {d:'YYYY-MM-DD', t:'HH:MM'} editado à mão

  const today = new Date();
  const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const tomorrow = new Date(today.getTime() + 86400000);

  el.innerHTML = `
    <section class="card quick">
      <div class="toolbar"><h2>⚡ Agendamento rápido por conta</h2><span class="grow"></span>
        <div class="seg" id="qKind"><button data-k="REELS">Reels</button><button data-k="STORIES">Stories</button></div></div>
      <p class="muted">Escolha os vídeos separadamente em cada conta. A ordem em que você clicar é a ordem de publicação. Defina o intervalo e agende o dia ou a semana de uma só vez.</p>
      <button class="btn ghost" id="shareBtn">⇄ Distribuir os mesmos Reels em várias contas</button>
      <div id="sharePanel" class="card" hidden>
        <p class="muted">Escolha os vídeos (na ordem) e aplique às contas marcadas abaixo.</p>
        <div class="gridbox" id="sharedGrid"></div>
        <div class="row" style="margin-top:8px">
          <button class="btn sm" id="shareReplace">Aplicar às contas marcadas (substituir)</button>
          <button class="btn ghost sm" id="shareAppend">Acrescentar às contas marcadas</button>
          <button class="btn ghost sm" id="shareClear">Limpar escolha</button>
        </div>
      </div>

      <div class="card" id="folderBar">
        <div class="chips" id="chips"></div>
        <div class="row foldertools">
          <strong id="fCount" class="muted"></strong><span class="grow"></span>
          <button class="btn ghost sm" id="fAll">Selecionar todos</button>
          <button class="btn ghost sm" id="fClear">Limpar</button>
          <select id="fTarget"></select>
          <button class="btn sm" id="fAdd">Adicionar à pasta (manter nas outras)</button>
          <button class="btn ghost sm" id="fMove">Mover (substituir pasta)</button>
          <button class="btn ghost sm" id="fRemove" hidden>Remover da pasta</button>
        </div>
        <p class="muted small">Clique com o botão direito em um Reel para selecioná-lo para pastas. Segure e arraste o botão direito sobre outros Reels para selecionar vários. “Mover” troca a pasta; “Adicionar” mantém o mesmo Reel em várias pastas. “Remover da pasta” tira o Reel da pasta sem apagá-lo da biblioteca. O botão esquerdo é exclusivo do agendamento.</p>
      </div>

      <div class="row4">
        <label>Período<select id="qPeriod"><option value="1">Hoje</option><option value="t">Amanhã</option><option value="7">Próximos 7 dias</option><option value="14">Próximos 14 dias</option><option value="30">Próximos 30 dias</option></select></label>
        <label>Data inicial<input type="date" id="qDate" value="${ymd(today)}"></label>
        <label>Primeiro horário<input type="time" id="qFirst" value="07:00"></label>
        <label>Último horário do dia<input type="time" id="qLast" value="23:00"></label>
      </div>
      <div class="row capOptQ">
        <label>Legenda<select id="qCap"><option value="video">Legenda do vídeo</option><option value="bank">Sortear do banco</option><option value="none">Sem legenda</option></select></label>
        <label>Rodapé fixo (opcional)<input id="qFooter" maxlength="1000"></label>
      </div>
      <button class="btn big" id="qGo">⚡ AGENDAR TUDO</button>
      <p class="muted">Os vídeos são agendados na ordem selecionada. Se um horário já passou hoje, o sistema usa o próximo horário futuro dentro do período. Os Reels seguem de hora em hora (ou o “A cada N h” da conta) entre o primeiro e o último horário do dia; quando o dia acaba, continuam no dia seguinte a partir do primeiro horário. Para só ter horários à noite, use por ex. primeiro 19:00 e último 23:00. Nenhum vídeo é repetido, a menos que você marque “Permitir repetir Reel” (aí vale o período escolhido).</p>

      <div class="row">
        <input id="qSearch" placeholder="⌕ Buscar conta pelo @..." class="grow">
        <span class="muted">${accounts.length} contas conectadas</span>
        <button class="btn ghost sm" id="accAll">Selecionar todas as contas</button>
        <button class="btn ghost sm" id="accNone">Desmarcar contas</button>
      </div>
      <div id="accList" class="stack"></div>
    </section>`;

  /* ----- miniaturas ----- */
  const thumbSrc = (v) => (v.thumb_file ? `/media/${encodeURIComponent(v.thumb_file)}` : '');
  function thumbHTML(v) {
    const src = thumbSrc(v);
    return `<div class="th${fsel.has(v.id) ? ' fsel' : ''}" data-v="${v.id}" title="${esc(v.original_name)}">
      ${src ? `<img loading="lazy" src="${src}" alt="">` : '<div class="ph">▶</div>'}
      <span class="ord"></span><span class="nm">${esc(v.original_name)}</span></div>`;
  }
  function paintGrid(grid, key) {
    const order = getSel(key);
    $$('.th', grid).forEach((t) => {
      const i = order.indexOf(Number(t.dataset.v));
      t.classList.toggle('on', i >= 0);
      $('.ord', t).textContent = i >= 0 ? i + 1 : '';
    });
  }
  function fillGrid(grid, key) {
    grid.innerHTML = visible().map(thumbHTML).join('') || '<span class="muted">Nenhum vídeo nesta pasta.</span>';
    grid.dataset.built = '1';
    paintGrid(grid, key);
  }
  function updateCounts() {
    $$('.acc', el).forEach((c) => {
      const n = getSel(Number(c.dataset.acc)).length;
      $('.cnt', c).textContent = `${n} Reel(s) escolhido(s)`;
    });
    $('#fCount', el).textContent = `${fsel.size} Reel(s) selecionado(s)`;
  }

  /* ----- pastas ----- */
  function drawFolders() {
    const none = videos.filter((v) => !folderIds(v).length).length;
    const chip = (k, label, n, extra = '') => `<span class="fchip${cur === k ? ' on' : ''}" data-f="${k}">📁 ${esc(label)} <i>${n}</i></span>${extra}`;
    $('#chips', el).innerHTML =
      chip('all', 'Todos', videos.length) + chip('none', 'Sem pasta', none) +
      folders.map((f) => chip(f.id, f.name, f.count, `<button class="fdel" data-fd="${f.id}" title="Excluir pasta (os vídeos ficam)">×</button>`)).join('') +
      '<button class="btn ghost sm" id="newFolder">＋ Criar pasta</button>';
    $('#fTarget', el).innerHTML = '<option value="0">Sem pasta</option>' + folders.map((f) => `<option value="${f.id}">${esc(f.name)}</option>`).join('');
    $('#fRemove', el).hidden = typeof cur !== 'number';
    updateCounts();
  }
  async function reloadVideos() {
    const [v, f] = await Promise.all([api('GET', '/api/videos'), api('GET', '/api/folders')]);
    v.forEach((x) => { const o = vById.get(x.id); if (o) { o.folder_ids = x.folder_ids; } });
    folders = f;
    drawFolders();
    rebuildGrids();
  }
  function rebuildGrids() {
    $$('.gridbox', el).forEach((g) => { if (g.dataset.built) fillGrid(g, g.dataset.key === 'shared' ? 'shared' : Number(g.dataset.key)); });
  }
  $('#chips', el).addEventListener('click', (e) => {
    const d = e.target.closest('[data-fd]');
    if (d) {
      if (!confirm('Excluir esta pasta? Os vídeos continuam na biblioteca.')) return;
      guard(async () => { await api('DELETE', `/api/folders/${d.dataset.fd}`); if (cur === Number(d.dataset.fd)) cur = 'all'; await reloadVideos(); });
      return;
    }
    if (e.target.id === 'newFolder') {
      const name = prompt('Nome da nova pasta:');
      if (name) guard(async () => { await api('POST', '/api/folders', { name }); await reloadVideos(); });
      return;
    }
    const c = e.target.closest('[data-f]');
    if (c) { cur = c.dataset.f === 'all' || c.dataset.f === 'none' ? c.dataset.f : Number(c.dataset.f); drawFolders(); rebuildGrids(); }
  });
  const folderAct = (mode) => {
    if (!fsel.size) return toast('Clique com o botão direito nos Reels para selecioná-los.', true);
    const folderId = mode === 'remove' ? cur : Number($('#fTarget', el).value);
    guard(async () => {
      const r = await api('POST', '/api/folders/items', { mode, folderId, videoIds: [...fsel] });
      toast(`${r.done} Reel(s) atualizado(s).`);
      fsel.clear();
      await reloadVideos();
    });
  };
  $('#fAdd', el).onclick = () => folderAct('add');
  $('#fMove', el).onclick = () => folderAct('move');
  $('#fRemove', el).onclick = () => folderAct('remove');
  $('#fAll', el).onclick = () => { visible().forEach((v) => fsel.add(v.id)); $$('.th', el).forEach((t) => t.classList.toggle('fsel', fsel.has(Number(t.dataset.v)))); updateCounts(); };
  $('#fClear', el).onclick = () => { fsel.clear(); $$('.th.fsel', el).forEach((t) => t.classList.remove('fsel')); updateCounts(); };

  /* ----- contas ----- */
  $('#accList', el).innerHTML = accounts.map((a) => `
    <div class="card acc" data-acc="${a.id}" data-name="${esc((a.username || '').toLowerCase())}">
      <div class="accL">
        <label class="chk"><input type="checkbox" class="use" checked> Usar esta conta</label>
        <a class="uname" href="https://www.instagram.com/${esc(a.username)}/" target="_blank" rel="noopener">@${esc(a.username || a.ig_user_id)}</a>
        <div class="muted small cnt">0 Reel(s) escolhido(s)</div>
        <label class="chk"><input type="checkbox" class="same-time-rep" checked> Repetir cada Reel no mesmo horário</label>
        <label class="chk">Quantidade de publicações <input type="number" class="rep-count" min="1" max="10" step="1" value="1"></label>
        <label class="chk"><input type="checkbox" class="rep"> Permitir repetir Reel ao longo do período</label>
        <label class="chk"><input type="checkbox" class="repeat-all-together"> Repetir a quantidade de publicações em cada horário</label>
        <label class="chk">A cada <input type="number" class="ev" min="0.1" step="0.5" value="1"> h</label>
        <button class="btn ghost sm clr">Limpar escolha</button>
      </div>
      <div class="gridbox" data-key="${a.id}"></div>
      <div class="times" hidden></div>
    </div>`).join('');

  const io = new IntersectionObserver((entries) => {
    entries.forEach((en) => {
      if (!en.isIntersecting) return;
      const g = $('.gridbox', en.target);
      if (!g.dataset.built) fillGrid(g, Number(g.dataset.key));
    });
  }, { rootMargin: '600px' });
  $$('.acc', el).forEach((c) => io.observe(c));
  fillGrid($('#sharedGrid', el), 'shared');
  $('#sharedGrid', el).dataset.key = 'shared';

  /* ----- horário de cada Reel (calculado, editável) ----- */
  const pad2 = (n) => String(n).padStart(2, '0');
  const dOf = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const tOf = (d) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const daysOf = () => { const v = $('#qPeriod', el).value; return v === 't' ? 1 : Number(v); };

  function autoSlots(card, n, skip) {
    const out = [];
    const accId = Number(card.dataset.acc);
    const step = Math.max(5, Math.round((Number($('.ev', card).value) > 0 ? Number($('.ev', card).value) : 1) * 60));
    const [y, mo, d] = ($('#qDate', el).value || ymd(today)).split('-').map(Number);
    const [fh, fm] = ($('#qFirst', el).value || '07:00').split(':').map(Number);
    const [lh, lm] = ($('#qLast', el).value || '19:00').split(':').map(Number);
    const taken = takenByAcc.get(accId) || new Set();
    const min = Date.now() + 60000;
    // sem limite de período: quando o dia acaba, segue para o dia seguinte a partir do primeiro horário
    for (let day = 0; day < 366 && out.length < n; day++) {
      for (let m = fh * 60 + fm; m <= lh * 60 + lm && out.length < n; m += step) {
        const t = new Date(y, mo - 1, d + day, Math.floor(m / 60), m % 60);
        const k = Math.floor(t.getTime() / 60000);
        if (t.getTime() < min || taken.has(k) || skip.has(k)) continue;
        out.push(t);
      }
    }
    return out;
  }

  // devolve [{id, date, time}] na ordem escolhida (date/time vazios = sem horário no período)
  function planFor(card) {
    const accId = Number(card.dataset.acc);
    const ids = getSel(accId);
    const skip = new Set();
    ids.forEach((id) => {
      const m = manual.get(`${accId}:${id}`);
      if (m?.d && m?.t) skip.add(Math.floor(new Date(`${m.d}T${m.t}`).getTime() / 60000));
    });
    const need = ids.filter((id) => !manual.get(`${accId}:${id}`)).length;
    const slots = autoSlots(card, need, skip);
    let si = 0;
    return ids.map((id) => {
      const m = manual.get(`${accId}:${id}`);
      if (m?.d && m?.t) return { id, date: m.d, time: m.t, manual: true };
      const t = slots[si++];
      return t ? { id, date: dOf(t), time: tOf(t) } : { id, date: '', time: '' };
    });
  }

  function refreshTimes(card) {
    const box = $('.times', card);
    const accId = Number(card.dataset.acc);
    const ids = getSel(accId);
    if (!ids.length) { box.hidden = true; box.innerHTML = ''; return; }
    box.hidden = false;
    if ($('.rep', card).checked || $('.repeat-all-together', card).checked) {
      const together = $('.repeat-all-together', card).checked;
      const groupedCycle = $('.rep', card).checked && $('.same-time-rep', card).checked;
      const description = together
        ? 'Todos os Reels selecionados serão publicados juntos em cada horário.'
        : groupedCycle
          ? `Um Reel por horário, seguindo a ordem da seleção. Cada Reel será publicado ${Math.max(1, Math.min(10, Number($('.rep-count', card).value) || 1))} vezes, com intervalo de 2 minutos entre as publicações; no próximo horário passa para o Reel seguinte e depois recomeça a lista.`
          : 'Um Reel por horário; a lista selecionada será repetida na ordem durante o período.';
      box.innerHTML = '<strong>Horários automáticos</strong><p class="muted small">' + description + '</p>';
      return;
    }
    const plan = planFor(card);
    box.innerHTML = `<strong>Horário de cada Reel</strong>` + plan.map((p, i) => `
      <div class="trow" data-v="${p.id}">
        <span class="tn">${i + 1}. ${esc(vById.get(p.id)?.original_name || '')}</span>
        <label>Data<input type="date" class="td" value="${p.date}"></label>
        <label>Hora<input type="time" class="tt" value="${p.time}"></label>
        ${p.manual ? '<button class="btn ghost sm tauto" title="Voltar ao horário automático">auto</button>' : ''}
        ${!p.date ? '<span class="err small">sem horário livre no período — defina à mão</span>' : ''}
      </div>`).join('');
  }
  const refreshAllTimes = () => $$('.acc', el).forEach((c) => { if (getSel(Number(c.dataset.acc)).length) refreshTimes(c); });

  $('#accList', el).addEventListener('change', (e) => {
    const card = e.target.closest('.acc');
    if (!card) return;
    const accId = Number(card.dataset.acc);
    if (e.target.classList.contains('td') || e.target.classList.contains('tt')) {
      const row = e.target.closest('.trow');
      const d = $('.td', row).value;
      const t = $('.tt', row).value;
      const key = `${accId}:${row.dataset.v}`;
      if (!d && !t) manual.delete(key); else manual.set(key, { d, t });
      refreshTimes(card);
    } else if (e.target.classList.contains('ev')) {
      // Alterar o intervalo recalcula todos os horários automáticos desta conta.
      // Remove horários manuais antigos para que a nova frequência seja aplicada
      // também às publicações que já apareciam na prévia.
      getSel(accId).forEach((id) => manual.delete(`${accId}:${id}`));
      refreshTimes(card);
    } else if (e.target.classList.contains('rep') || e.target.classList.contains('repeat-all-together') || e.target.classList.contains('same-time-rep') || e.target.classList.contains('rep-count')) refreshTimes(card);
  });
  $('#accList', el).addEventListener('click', (e) => {
    if (!e.target.classList.contains('tauto')) return;
    const card = e.target.closest('.acc');
    manual.delete(`${card.dataset.acc}:${e.target.closest('.trow').dataset.v}`);
    refreshTimes(card);
  });
  ['qPeriod', 'qDate', 'qFirst', 'qLast'].forEach((id) => $('#' + id, el).addEventListener('change', refreshAllTimes));

  /* botão esquerdo: clique ou arraste para selecionar vários Reels; direito: pastas */
  let scheduleDrag = null;
  let suppressScheduleClick = false;
  const setScheduleSelection = (grid, key, id, on) => {
    const list = [...getSel(key)];
    const i = list.indexOf(id);
    if (on && i < 0) list.push(id);
    if (!on && i >= 0) list.splice(i, 1);
    sel.set(key, list);
    paintGrid(grid, key);
    updateCounts();
  };
  el.addEventListener('mousedown', (e) => {
    const t = e.target.closest('.th');
    if (e.button !== 0 || !t || e.target.closest('button,a,input')) return;
    const grid = t.closest('.gridbox');
    const key = grid.dataset.key === 'shared' ? 'shared' : Number(grid.dataset.key);
    const id = Number(t.dataset.v);
    const on = !getSel(key).includes(id);
    scheduleDrag = { key, on, moved: false, card: grid.closest('.acc') };
    suppressScheduleClick = true;
    e.preventDefault();
    setScheduleSelection(grid, key, id, on);
  });
  el.addEventListener('mouseover', (e) => {
    if (!scheduleDrag) return;
    const t = e.target.closest('.th');
    if (!t) return;
    const grid = t.closest('.gridbox');
    const key = grid.dataset.key === 'shared' ? 'shared' : Number(grid.dataset.key);
    if (key !== scheduleDrag.key) return;
    const id = Number(t.dataset.v);
    if (getSel(key).includes(id) === scheduleDrag.on) return;
    scheduleDrag.moved = true;
    setScheduleSelection(grid, key, id, scheduleDrag.on);
  });
  el.addEventListener('click', (e) => {
    const t = e.target.closest('.th');
    if (!t) return;
    if (suppressScheduleClick) {
      suppressScheduleClick = false;
      return;
    }
    // Mantém a seleção por teclado/acessibilidade, sem mouse.
    const grid = t.closest('.gridbox');
    const key = grid.dataset.key === 'shared' ? 'shared' : Number(grid.dataset.key);
    const id = Number(t.dataset.v);
    setScheduleSelection(grid, key, id, !getSel(key).includes(id));
    if (key !== 'shared') refreshTimes(grid.closest('.acc'));
  });
  let dragVal = null;
  const setF = (t, on) => {
    const id = Number(t.dataset.v);
    if (on) fsel.add(id); else fsel.delete(id);
    $$(`.th[data-v="${id}"]`, el).forEach((x) => x.classList.toggle('fsel', on));
  };
  el.addEventListener('contextmenu', (e) => { if (e.target.closest('.th')) e.preventDefault(); });
  el.addEventListener('mousedown', (e) => {
    const t = e.target.closest('.th');
    if (e.button !== 2 || !t) return;
    e.preventDefault();
    dragVal = !fsel.has(Number(t.dataset.v));
    setF(t, dragVal);
    updateCounts();
  });
  el.addEventListener('mouseover', (e) => {
    if (dragVal === null) return;
    const t = e.target.closest('.th');
    if (t) { setF(t, dragVal); updateCounts(); }
  });
  window.addEventListener('mouseup', () => {
    dragVal = null;
    if (scheduleDrag?.card) refreshTimes(scheduleDrag.card);
    scheduleDrag = null;
    // Libera a supressão do clique depois que o evento click do navegador for disparado.
    setTimeout(() => { suppressScheduleClick = false; }, 0);
  });

  $('#accList', el).addEventListener('click', (e) => {
    if (!e.target.classList.contains('clr')) return;
    const c = e.target.closest('.acc');
    sel.set(Number(c.dataset.acc), []);
    const g = $('.gridbox', c);
    if (g.dataset.built) paintGrid(g, Number(c.dataset.acc));
    updateCounts();
    refreshTimes(c);
  });
  $('#qSearch', el).oninput = (e) => {
    const q = e.target.value.trim().replace(/^@/, '').toLowerCase();
    $$('.acc', el).forEach((c) => { c.hidden = !!q && !c.dataset.name.includes(q); });
  };
  $('#accAll', el).onclick = () => $$('.acc:not([hidden]) .use', el).forEach((i) => { i.checked = true; });
  $('#accNone', el).onclick = () => $$('.use', el).forEach((i) => { i.checked = false; });

  /* distribuir os mesmos vídeos */
  $('#shareBtn', el).onclick = () => { $('#sharePanel', el).hidden = !$('#sharePanel', el).hidden; };
  const marked = () => $$('.acc', el).filter((c) => !c.hidden && $('.use', c).checked);
  function applyShared(append) {
    const list = getSel('shared');
    if (!list.length) return toast('Escolha ao menos um vídeo no painel.', true);
    const cs = marked();
    if (!cs.length) return toast('Marque ao menos uma conta.', true);
    cs.forEach((c) => {
      const k = Number(c.dataset.acc);
      sel.set(k, append ? [...getSel(k), ...list.filter((id) => !getSel(k).includes(id))] : [...list]);
      const g = $('.gridbox', c);
      if (g.dataset.built) paintGrid(g, k);
      refreshTimes(c);
    });
    updateCounts();
    toast(`Vídeos aplicados a ${cs.length} conta(s).`);
  }
  $('#shareReplace', el).onclick = () => applyShared(false);
  $('#shareAppend', el).onclick = () => applyShared(true);
  $('#shareClear', el).onclick = () => { sel.set('shared', []); paintGrid($('#sharedGrid', el), 'shared'); };

  /* ----- período / tipo ----- */
  $('#qPeriod', el).onchange = (e) => { $('#qDate', el).value = ymd(e.target.value === 't' ? tomorrow : today); };
  function applyKindQ() {
    $$('#qKind button', el).forEach((b) => b.classList.toggle('on', b.dataset.k === kind));
    $('.capOptQ', el).hidden = kind === 'STORIES';
  }
  $('#qKind', el).onclick = (e) => { if (e.target.dataset.k) { kind = e.target.dataset.k; applyKindQ(); } };
  applyKindQ();
  try { $('#qFooter', el).value = localStorage.getItem('rs_footer') || ''; } catch {}

  /* ----- agendar tudo ----- */
  $('#qGo', el).onclick = () => {
    const entries = [];
    let past = 0;
    for (const c of marked()) {
      const accId = Number(c.dataset.acc);
      const videoIds = getSel(accId);
      if (!videoIds.length) continue;
      const repeatAllTogether = $('.repeat-all-together', c).checked;
      const repeat = $('.rep', c).checked;
      const sameTimeRepeat = $('.same-time-rep', c).checked;
      if (repeatAllTogether && repeat) return toast(`@${c.dataset.name}: escolha apenas um tipo de repetição.`, true);
      const repeatCount = Math.max(1, Math.min(10, Number($('.rep-count', c).value) || 1));
      const entry = { accountId: accId, videoIds, repeat, repeatAllTogether, everyH: Number($('.ev', c).value) || 1, sameTimeRepeat, repeatCount };
      if (!repeat && !repeatAllTogether) {
        const plan = planFor(c);
        const missing = plan.findIndex((p) => !p.date || !p.time);
        if (missing >= 0) return toast(`@${c.dataset.name}: o Reel ${missing + 1} está sem horário. Defina data e hora.`, true);
        entry.times = plan.map((p) => new Date(`${p.date}T${p.time}`).toISOString());
        past += entry.times.filter((t) => new Date(t).getTime() < Date.now()).length;
      }
      entries.push(entry);
    }
    if (!entries.length) return toast('Marque contas e escolha vídeos em cada uma.', true);
    if (past && !confirm(`${past} Reel(s) estão com horário no passado e serão publicados assim que o painel processar. Continuar?`)) return;
    const period = $('#qPeriod', el).value;
    const days = period === 't' ? 1 : Number(period);
    const [fh, fm] = ($('#qFirst', el).value || '07:00').split(':').map(Number);
    const [lh, lm] = ($('#qLast', el).value || '21:00').split(':').map(Number);
    const total = entries.reduce((n, x) => {
      const step = Math.max(5, Math.round((Number(x.everyH) > 0 ? Number(x.everyH) : 1) * 60));
      const slots = Math.max(0, Math.floor((lh * 60 + lm - (fh * 60 + fm)) / step) + 1) * days;
      if (x.repeatAllTogether) return n + x.videoIds.length * slots * x.repeatCount;
      if (x.repeat && x.sameTimeRepeat) return n + slots * x.repeatCount;
      return n + x.videoIds.length * (x.sameTimeRepeat ? x.repeatCount : 1);
    }, 0);
    if (!confirm(`Agendar ${total} publicação(ões) em ${entries.length} conta(s)?`)) return;
    const footer = $('#qFooter', el).value;
    try { localStorage.setItem('rs_footer', footer); } catch {}
    const btn = $('#qGo', el);
    btn.disabled = true;
    guard(async () => {
      let created = 0;
      let leftover = 0;
      for (let i = 0; i < entries.length; i += 20) {
        btn.textContent = `Agendando... ${Math.min(i + 20, entries.length)}/${entries.length}`;
        const r = await api('POST', '/api/quick', {
          accounts: entries.slice(i, i + 20), kind, days, startDate: $('#qDate', el).value,
          first: $('#qFirst', el).value, last: $('#qLast', el).value, captionMode: $('#qCap', el).value, footer,
          tz: new Date().getTimezoneOffset(),
        });
        created += r.created;
        leftover += r.notScheduled;
      }
      sel.clear(); manual.clear();
      $$('.gridbox', el).forEach((g) => { if (g.dataset.built) paintGrid(g, g.dataset.key === 'shared' ? 'shared' : Number(g.dataset.key)); });
      $$('.acc', el).forEach((c) => refreshTimes(c));
      updateCounts();
      loadTaken(await api('GET', '/api/posts'));
      toast(`${created} post(s) agendado(s).${leftover ? ` ${leftover} vídeo(s) não couberam no período (aumente o período ou diminua o intervalo).` : ''} Veja a lista em “Agendamento único”.`);
    }).finally(() => { btn.disabled = false; btn.textContent = '⚡ AGENDAR TUDO'; });
  };

  drawFolders();

  /* ----- gera miniaturas que faltam, em segundo plano ----- */
  (async () => {
    const todo = videos.filter((v) => !v.thumb_file);
    for (const v of todo) {
      if (quickAbort) return;
      const blob = await makeThumb(v);
      if (!blob || quickAbort) continue;
      const fd = new FormData();
      fd.append('thumb', blob, 't.jpg');
      try {
        await api('POST', `/api/videos/${v.id}/thumb`, fd);
        const fresh = (await api('GET', '/api/videos')).find((x) => x.id === v.id);
        if (fresh?.thumb_file) {
          v.thumb_file = fresh.thumb_file;
          $$(`.th[data-v="${v.id}"] .ph`, el).forEach((ph) => { ph.outerHTML = `<img loading="lazy" src="${thumbSrc(v)}" alt="">`; });
        }
      } catch { /* tenta de novo na próxima visita */ }
    }
  })();
}

/* ---------- Agendamentos ---------- */
function buildPlan({ videos, accounts, period, perDay, startTime, intervalMin, tpl }) {
  const days = period === '7' ? 7 : 1;
  const base = new Date();
  base.setHours(0, 0, 0, 0);
  if (period === 'tomorrow') base.setDate(base.getDate() + 1);
  const [hh, mm] = startTime.split(':').map(Number);

  const slots = [];
  for (let d = 0; d < days; d++) {
    for (let k = 0; k < perDay; k++) {
      const t = new Date(base);
      t.setDate(base.getDate() + d);
      t.setHours(hh, mm + k * intervalMin, 0, 0);
      if (t.getTime() > Date.now() + 60_000) slots.push(t);
    }
  }

  // Vídeos distribuídos em rodízio entre as contas; cada conta ocupa seus horários em ordem.
  const perAccount = accounts.map(() => []);
  videos.forEach((v, i) => perAccount[i % accounts.length].push(v));
  const plan = [];
  const overflow = [];
  perAccount.forEach((vs, ai) =>
    vs.forEach((v, k) => (slots[k] ? plan.push({ video: v, account: accounts[ai], time: slots[k] }) : overflow.push(v)))
  );
  plan.sort((a, b) => a.time - b.time);
  plan.forEach((p, i) => { p.caption = tpl.replaceAll('{n}', i + 1); });
  return { plan, overflow, slots: slots.length };
}

async function pgSchedules(el) {
  const [accounts, videos] = await Promise.all([api('GET', '/api/accounts'), api('GET', '/api/videos')]);
  const active = accounts.filter((a) => a.status === 'active');

  const acctChecks = (name) => active.map((a) => `<label><input type="checkbox" name="${name}" value="${a.id}">@${esc(a.username || a.ig_user_id)}</label>`).join('') || '<span class="muted">Nenhuma conta ativa.</span>';
  const noData = !active.length || !videos.length;
  const sel = new Set();

  el.innerHTML = `
    <div class="page">
      ${noData ? '<div class="card"><p class="muted">Para agendar, conecte uma conta em “Contas do Instagram” e envie vídeos na “Biblioteca de vídeos”.</p></div>' : ''}
      <div class="toolbar"><div class="seg" id="kindSeg"><button data-k="REELS">Reels</button><button data-k="STORIES">Stories</button></div></div>

      <div class="grid2">
        <section class="card">
          <h2>Agendar post</h2>
          <form id="postForm" class="stack">
            <label>Vídeo<select name="video" required><option value="">Selecione...</option>${videos.map((v) => `<option value="${v.id}">${esc(v.original_name)}</option>`).join('')}</select></label>
            <div><div class="muted">Contas</div><div class="pick">${acctChecks('acc')}</div></div>
            <div class="cap">
              <label>Legenda<textarea name="caption" maxlength="2200" id="caption"></textarea></label>
              <div class="counter"><span id="cnt">0</span>/2200</div>
            </div>
            <label class="feedOpt">Mostrar também no feed<select name="feed"><option value="true">Sim</option><option value="false">Não (só aba Reels)</option></select></label>
            <label>Data e hora<input type="datetime-local" name="when"></label>
            <div class="row">
              <button class="btn ghost" name="act" value="now">▶ Publicar agora</button>
              <button class="btn" name="act" value="schedule">▣ Agendar Post</button>
            </div>
          </form>
        </section>

        <section class="card">
          <h2>Distribuir em massa</h2>
          <form id="distForm" class="stack">
            <div>
              <div class="muted">Vídeos <label style="display:inline-flex;gap:6px"><input type="checkbox" id="allV"> todos</label></div>
              <div class="pick">${videos.map((v) => `<label><input type="checkbox" name="vid" value="${v.id}">${esc(v.original_name)}</label>`).join('') || '<span class="muted">Biblioteca vazia.</span>'}</div>
            </div>
            <div><div class="muted">Contas</div><div class="pick">${acctChecks('dacc')}</div></div>
            <div class="row">
              <label>Período<select name="period"><option value="today">Hoje</option><option value="tomorrow">Amanhã</option><option value="7">Próximos 7 dias</option></select></label>
              <label>Posts por dia (por conta)<input type="number" name="perDay" min="1" max="50" value="3"></label>
            </div>
            <div class="row">
              <label>Horário inicial<input type="time" name="start" value="09:00" required></label>
              <label>Intervalo (min)<input type="number" name="interval" min="1" value="180"></label>
            </div>
            <label class="capOpt">Legenda padrão ({n} = número do post)<input name="tpl" placeholder="Dica #{n} #reels" maxlength="2000"></label>
            <button class="btn">⚡ DISTRIBUIR E AGENDAR</button>
          </form>
          <div id="plan" style="margin-top:14px"></div>
        </section>
      </div>

      <section class="card">
        <h2>Fila com horários fixos</h2>
        <p class="muted">Cadastre os horários de cada conta uma vez. Depois é só escolher os vídeos: cada um entra no próximo horário livre.</p>
        <div id="slotsBox" class="stack"></div>
        <form id="queueForm" class="stack" style="margin-top:14px">
          <div>
            <div class="muted">Vídeos <label style="display:inline-flex;gap:6px"><input type="checkbox" id="allQ"> todos</label></div>
            <div class="pick">${videos.map((v) => `<label><input type="checkbox" name="qvid" value="${v.id}">${esc(v.original_name)}</label>`).join('') || '<span class="muted">Biblioteca vazia.</span>'}</div>
          </div>
          <div><div class="muted">Contas</div><div class="pick">${acctChecks('qacc')}</div></div>
          <div class="row">
            <label>Distribuição<select name="mode"><option value="split">Dividir os vídeos entre as contas</option><option value="each">Cada vídeo em todas as contas</option></select></label>
            <label class="capOpt">Legenda<select name="capmode"><option value="video">Legenda do vídeo</option><option value="bank">Sortear do banco</option><option value="none">Sem legenda</option></select></label>
          </div>
          <label class="capOpt">Rodapé fixo (opcional, ex.: hashtags)<input name="footer" maxlength="1000"></label>
          <details class="capOpt"><summary>Banco de legendas (uma por linha)</summary>
            <textarea id="bank" rows="5" placeholder="Uma legenda por linha"></textarea>
            <button type="button" class="btn ghost sm" id="saveBank">Salvar banco</button>
          </details>
          <button class="btn">⏱ ENCAIXAR NA FILA</button>
        </form>
      </section>

      <section class="card">
        <div class="toolbar">
          <h2>Agendamentos</h2><span class="grow"></span>
          <button class="btn ghost sm" id="deleteByAccount">Apagar por perfil @</button>
          <button class="btn danger sm" id="deleteAllScheduled">Apagar todos os pendentes</button>
          <div class="seg" id="filterSeg">
            <button data-f="all">Todos</button><button data-f="pending">Pendentes</button>
            <button data-f="published">Publicados</button><button data-f="failed">Falhos</button>
          </div>
        </div>
        <div id="batchBar" class="row" hidden>
          <strong id="selCount"></strong>
          <button class="btn ghost sm" data-b="cancel">Cancelar</button>
          <button class="btn ghost sm" data-b="retry">Reenviar</button>
          <button class="btn ghost sm" data-b="shift">Deslocar horário…</button>
          <button class="btn ghost sm capOpt" data-b="caption">Definir legenda…</button>
          <button class="btn danger sm" data-b="delete">Excluir</button>
        </div>
        <div id="list" class="table-wrap"></div>
      </section>
    </div>`;

  const checked = (name) => $$(`input[name="${name}"]:checked`, el).map((i) => Number(i.value));

  function applyKind() {
    $$('#kindSeg button', el).forEach((b) => b.classList.toggle('on', b.dataset.k === kind));
    const stories = kind === 'STORIES';
    $$('.cap, .feedOpt, .capOpt', el).forEach((x) => { x.hidden = stories; });
    loadList();
  }
  function applyFilter() {
    $$('#filterSeg button', el).forEach((b) => b.classList.toggle('on', b.dataset.f === filter));
  }

  async function loadList() {
    const all = await api('GET', '/api/posts');
    let rows = all.filter((p) => p.kind === kind);
    if (filter === 'pending') rows = rows.filter((p) => ['scheduled', 'processing'].includes(p.status));
    if (filter === 'published') rows = rows.filter((p) => p.status === 'published');
    if (filter === 'failed') rows = rows.filter((p) => p.status === 'error');
    rows.sort((a, b) => (filter === 'pending' || filter === 'all' ? a.scheduled_at.localeCompare(b.scheduled_at) : b.scheduled_at.localeCompare(a.scheduled_at)));

    $('#list', el).innerHTML = rows.length
      ? `<table><thead><tr><th><input type="checkbox" id="selAll"></th><th>Vídeo</th><th>Conta</th><th>Legenda</th><th>Horário</th><th>Status</th><th></th></tr></thead><tbody>
        ${rows.map((p) => {
          const editable = ['scheduled', 'error', 'cancelled'].includes(p.status);
          return `<tr>
            <td><input type="checkbox" class="sel" value="${p.id}" ${sel.has(p.id) ? 'checked' : ''}></td>
            <td>${esc(p.video_name)}</td>
            <td>@${esc(p.username)}</td>
            <td>${esc((p.caption || '').slice(0, 120)) || '<span class="muted">—</span>'}</td>
            <td>${fmt(p.scheduled_at)}</td>
            <td><span class="badge b-${p.status}">${STATUS[p.status]}</span>
              ${p.permalink ? `<div><a href="${esc(p.permalink)}" target="_blank" rel="noopener">abrir</a></div>` : ''}
              ${p.error ? `<div class="err">${esc(p.error)}</div>` : ''}</td>
            <td><div class="actions">
              ${p.status === 'scheduled' ? `<button class="btn ghost sm" data-a="cancel" data-id="${p.id}">Cancelar</button>` : ''}
              ${['error', 'cancelled'].includes(p.status) ? `<button class="btn ghost sm" data-a="retry" data-id="${p.id}">Reenviar</button>` : ''}
              ${editable && p.kind === 'REELS' ? `<button class="btn ghost sm" data-a="edit" data-id="${p.id}" data-cap="${esc(p.caption)}">Legenda</button>` : ''}
              ${p.status !== 'processing' ? `<button class="btn danger sm" data-a="del" data-id="${p.id}">Excluir</button>` : ''}
            </div></td></tr>`;
        }).join('')}
      </tbody></table>`
      : '<p class="muted">Nenhum agendamento neste filtro.</p>';
    syncBar();
  }

  function syncBar() {
    const ids = new Set($$('.sel', el).map((c) => Number(c.value)));
    for (const id of [...sel]) if (!ids.has(id)) sel.delete(id);
    $('#batchBar', el).hidden = !sel.size;
    $('#selCount', el).textContent = `${sel.size} selecionado(s)`;
    const all = $('#selAll', el);
    if (all) all.checked = ids.size > 0 && sel.size === ids.size;
  }

  $('#deleteAllScheduled', el).onclick = () => guard(async () => {
    const ok = confirm('Apagar TODOS os agendamentos pendentes de Reels e Stories? Publicações já realizadas e itens que estão sendo publicados não serão apagados. Esta ação não remove vídeos nem contas.');
    if (!ok) return;
    const r = await api('DELETE', '/api/posts/scheduled');
    sel.clear();
    toast(`${r.deleted} agendamento(s) pendente(s) apagado(s).`);
    await loadList();
  });

  // Exclusão seletiva: lista somente posts ainda pendentes de uma conta escolhida.
  $('#deleteByAccount', el).onclick = () => guard(async () => {
    const m = openModal(`
      <h2>Apagar agendamentos por perfil</h2>
      <p class="muted">Escolha uma conta para ver somente os posts pendentes dela.</p>
      <label>Perfil do Instagram
        <select id="deleteAccount">
          <option value="">Selecione um perfil...</option>
          ${accounts.map((a) => `<option value="${a.id}">@${esc(a.username || a.ig_user_id)}</option>`).join('')}
        </select>
      </label>
      <div id="accountPosts" class="stack" style="margin-top:12px">
        <p class="muted">Selecione um perfil.</p>
      </div>
      <div class="row" style="margin-top:14px">
        <button type="button" class="btn ghost" id="closeDeleteAccount">Fechar</button>
        <button type="button" class="btn danger" id="confirmDeleteAccount" disabled>Apagar selecionados</button>
      </div>`);
    const select = $('#deleteAccount', m);
    const list = $('#accountPosts', m);
    const del = $('#confirmDeleteAccount', m);
    $('#closeDeleteAccount', m).onclick = closeModal;
    let pendingRows = [];
    function paintAccountPosts() {
      const accountId = Number(select.value);
      const chosen = pendingRows.filter((p) => p.account_id === accountId);
      list.innerHTML = chosen.length
        ? `<div class="row"><label><input type="checkbox" id="accountSelectAll"> Selecionar todos (${chosen.length})</label></div>
           <div class="pick">${chosen.map((p) => `
             <label><input type="checkbox" class="accountPostSel" value="${p.id}">
               <span><b>${esc(p.video_name)}</b><small>@${esc(p.username || '')} · ${fmt(p.scheduled_at)} · ${p.kind === 'STORIES' ? 'Story' : 'Reel'}</small></span>
             </label>`).join('')}</div>`
        : '<p class="muted">Esse perfil não tem publicações pendentes.</p>';
      del.disabled = !chosen.length;
      const all = $('#accountSelectAll', list);
      if (all) all.onchange = () => {
        $$('.accountPostSel', list).forEach((box) => { box.checked = all.checked; });
        syncDeleteButton();
      };
      $$('.accountPostSel', list).forEach((box) => { box.onchange = syncDeleteButton; });
      syncDeleteButton();
    }
    function syncDeleteButton() {
      const n = $$('.accountPostSel:checked', list).length;
      del.disabled = n === 0;
      del.textContent = n ? `Apagar selecionados (${n})` : 'Apagar selecionados';
    }
    select.onchange = () => paintAccountPosts();
    pendingRows = (await api('GET', '/api/posts')).filter((p) => p.status === 'scheduled');
    if (select.value) paintAccountPosts();
    del.onclick = () => guard(async () => {
      const ids = $$('.accountPostSel:checked', list).map((box) => Number(box.value));
      if (!ids.length) return;
      const profile = select.selectedOptions[0]?.textContent || 'este perfil';
      if (!confirm(`Apagar ${ids.length} agendamento(s) pendente(s) de ${profile}? Essa ação não apaga vídeos nem publicações já realizadas.`)) return;
      const result = await api('POST', '/api/posts/batch', { ids, action: 'delete' });
      toast(`${result.done} agendamento(s) apagado(s).${result.skipped ? ` ${result.skipped} ignorado(s).` : ''}`);
      pendingRows = pendingRows.filter((p) => !ids.includes(p.id));
      paintAccountPosts();
      await loadList();
    });
  });

  $('#list', el).addEventListener('change', (e) => {
    if (e.target.id === 'selAll') {
      $$('.sel', el).forEach((c) => { c.checked = e.target.checked; e.target.checked ? sel.add(Number(c.value)) : sel.delete(Number(c.value)); });
    } else if (e.target.classList.contains('sel')) {
      e.target.checked ? sel.add(Number(e.target.value)) : sel.delete(Number(e.target.value));
    }
    syncBar();
  });

  $('#batchBar', el).addEventListener('click', (e) => {
    const b = e.target.closest('button[data-b]');
    if (!b) return;
    const action = b.dataset.b;
    let value;
    if (action === 'delete' && !confirm(`Excluir ${sel.size} item(ns)?`)) return;
    if (action === 'shift') {
      value = prompt('Deslocar quantos minutos? (ex.: 30 adianta o horário, -15 antecipa)', '30');
      if (value === null) return;
    }
    if (action === 'caption') {
      value = prompt('Nova legenda para os itens selecionados:', '');
      if (value === null) return;
    }
    guard(async () => {
      const r = await api('POST', '/api/posts/batch', { ids: [...sel], action, value });
      toast(`${r.done} item(ns) atualizado(s)${r.skipped ? `, ${r.skipped} ignorado(s) (status não permite)` : ''}.`);
      sel.clear();
      loadList();
    });
  });

  $('#list', el).addEventListener('click', (e) => {
    const b = e.target.closest('button[data-a]');
    if (!b) return;
    const id = b.dataset.id;
    guard(async () => {
      if (b.dataset.a === 'cancel') await api('POST', `/api/posts/${id}/cancel`);
      if (b.dataset.a === 'retry') await api('POST', `/api/posts/${id}/retry`);
      if (b.dataset.a === 'del') { if (!confirm('Excluir este agendamento?')) return; await api('DELETE', `/api/posts/${id}`); }
      if (b.dataset.a === 'edit') {
        const next = prompt('Nova legenda:', b.dataset.cap);
        if (next === null) return;
        await api('PATCH', `/api/posts/${id}`, { caption: next });
      }
      loadList();
    });
  });

  $('#kindSeg', el).onclick = (e) => { if (e.target.dataset.k) { kind = e.target.dataset.k; applyKind(); } };
  $('#filterSeg', el).onclick = (e) => { if (e.target.dataset.f) { filter = e.target.dataset.f; applyFilter(); loadList(); } };
  $('#postForm [name="video"]', el).onchange = (e) => {
    const v = videos.find((x) => x.id === Number(e.target.value));
    if (v && !$('#caption', el).value && v.caption) { $('#caption', el).value = v.caption; $('#cnt', el).textContent = v.caption.length; }
    const w = v ? videoWarnings(v) : [];
    if (w.length) toast(`⚠ ${w.join(' · ')}`, true);
  };
  $('#caption', el).oninput = (e) => { $('#cnt', el).textContent = e.target.value.length; };
  $('#allV', el).onchange = (e) => $$('input[name="vid"]', el).forEach((i) => { i.checked = e.target.checked; });

  // Agendar post / Publicar agora
  $('#postForm', el).onsubmit = (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const act = e.submitter?.value || 'schedule';
    const accIds = checked('acc');
    if (!fd.get('video')) return toast('Escolha um vídeo.', true);
    if (!accIds.length) return toast('Escolha ao menos uma conta.', true);
    if (act === 'schedule' && !fd.get('when')) return toast('Defina data e hora.', true);
    const when = fd.get('when') ? new Date(fd.get('when')).toISOString() : null;
    const items = accIds.map((accountId) => ({
      videoId: Number(fd.get('video')), accountId, kind,
      caption: fd.get('caption'), shareToFeed: fd.get('feed') !== 'false', scheduledAt: when,
    }));
    guard(async () => {
      const r = await api('POST', act === 'now' ? '/api/posts/publish-now' : '/api/posts/bulk', { items });
      toast(act === 'now' ? `${r.created} publicação(ões) enviada(s) para a fila.` : `${r.created} post(s) agendado(s).`);
      e.target.reset();
      $('#cnt', el).textContent = '0';
      loadList();
    });
  };

  // Distribuir e agendar: gera o plano, mostra e confirma.
  $('#distForm', el).onsubmit = (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const vSel = checked('vid').map((id) => videos.find((v) => v.id === id));
    const aSel = checked('dacc').map((id) => active.find((a) => a.id === id));
    if (!vSel.length || !aSel.length) return toast('Escolha vídeos e contas.', true);

    const { plan, overflow, slots } = buildPlan({
      videos: vSel, accounts: aSel, period: fd.get('period'),
      perDay: Math.max(1, Number(fd.get('perDay')) || 1), startTime: fd.get('start'),
      intervalMin: Math.max(1, Number(fd.get('interval')) || 1), tpl: String(fd.get('tpl') || ''),
    });
    const box = $('#plan', el);
    if (!plan.length) { box.innerHTML = '<p class="err">Nenhum horário futuro disponível nesse período. Ajuste o horário inicial ou o período.</p>'; return; }

    box.innerHTML = `
      <div class="table-wrap"><table><thead><tr><th><input type="checkbox" id="selAll"></th><th>Vídeo</th><th>Conta</th><th>Horário</th></tr></thead><tbody>
        ${plan.map((p) => `<tr><td>${esc(p.video.original_name)}</td><td>@${esc(p.account.username)}</td><td>${fmt(p.time)}</td></tr>`).join('')}
      </tbody></table></div>
      ${overflow.length ? `<p class="err">${overflow.length} vídeo(s) não couberam (${slots} horários por conta). Aumente o período ou os posts por dia.</p>` : ''}
      <div class="row" style="margin-top:10px"><button class="btn" id="confirmPlan">Confirmar ${plan.length} agendamento(s)</button><button class="btn ghost" id="cancelPlan">Descartar</button></div>`;
    $('#cancelPlan', el).onclick = () => { box.innerHTML = ''; };
    $('#confirmPlan', el).onclick = () => guard(async () => {
      const shareToFeed = true;
      const r = await api('POST', '/api/posts/bulk', {
        items: plan.map((p) => ({
          videoId: p.video.id, accountId: p.account.id, kind, caption: p.caption,
          shareToFeed, scheduledAt: p.time.toISOString(),
        })),
      });
      box.innerHTML = '';
      toast(`${r.created} post(s) agendado(s).`);
      loadList();
    });
  };

  // ----- horários fixos -----
  async function drawSlots() {
    const slots = await api('GET', '/api/slots');
    $('#slotsBox', el).innerHTML = active.length
      ? active.map((a) => `
        <div class="slotrow" data-acc="${a.id}">
          <strong>@${esc(a.username || a.ig_user_id)}</strong>
          ${(slots[a.id] || []).map((h) => `<span class="chip">${h}<button type="button" data-rm="${h}" aria-label="remover">×</button></span>`).join('') || '<span class="muted">sem horários</span>'}
          <input type="time" data-new>
          <button type="button" class="btn ghost sm" data-add>＋</button>
          <button type="button" class="btn ghost sm" data-copy title="Copiar estes horários para todas as outras contas">Copiar p/ todas</button>
        </div>`).join('')
      : '';
    $$('.slotrow', el).forEach((row) => {
      const id = Number(row.dataset.acc);
      const cur = slots[id] || [];
      const save = (list) => guard(async () => { await api('PUT', `/api/accounts/${id}/slots`, { slots: list }); drawSlots(); });
      $('[data-add]', row).onclick = () => { const v = $('[data-new]', row).value; if (v) save([...cur, v]); };
      $$('[data-rm]', row).forEach((b) => { b.onclick = () => save(cur.filter((h) => h !== b.dataset.rm)); });
      $('[data-copy]', row).onclick = () => guard(async () => {
        const r = await api('POST', '/api/slots/copy', { fromId: id, toIds: active.map((a) => a.id) });
        toast(`Horários copiados para ${r.copied} conta(s).`);
        drawSlots();
      });
    });
  }
  drawSlots();

  api('GET', '/api/captions').then((r) => { $('#bank', el).value = r.text; });
  $('#saveBank', el).onclick = () => guard(async () => {
    const r = await api('PUT', '/api/captions', { text: $('#bank', el).value });
    toast(`${r.count} legenda(s) no banco.`);
  });
  try { $('#queueForm [name="footer"]', el).value = localStorage.getItem('rs_footer') || ''; } catch {}
  $('#allQ', el).onchange = (e) => $$('input[name="qvid"]', el).forEach((i) => { i.checked = e.target.checked; });

  $('#queueForm', el).onsubmit = (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const videoIds = checked('qvid');
    const accountIds = checked('qacc');
    if (!videoIds.length || !accountIds.length) return toast('Escolha vídeos e contas.', true);
    const bad = videoIds.map((id) => videos.find((v) => v.id === id)).filter((v) => v && videoWarnings(v).length);
    if (bad.length && !confirm(`${bad.length} vídeo(s) com alerta de requisitos (ex.: ${bad[0].original_name}: ${videoWarnings(bad[0])[0]}). Agendar mesmo assim?`)) return;
    const footer = String(fd.get('footer') || '');
    try { localStorage.setItem('rs_footer', footer); } catch {}
    guard(async () => {
      const r = await api('POST', '/api/queue', {
        videoIds, accountIds, kind, mode: fd.get('mode'), captionMode: fd.get('capmode') || 'none', footer, tz: new Date().getTimezoneOffset(),
      });
      toast(`${r.created} post(s) na fila. Primeiro: ${fmt(r.first)}.`);
      loadList();
    });
  };

  applyFilter();
  applyKind();
  return { refresh: loadList };
}

/* ---------- Engajamento ---------- */
async function pgEngagement(el) {
  function draw(d) {
    const t = d.totals;
    const stat = (l, n) => `<div class="card stat"><div class="n">${num(n)}</div><div class="l">${l}</div></div>`;
    el.innerHTML = `
      <div class="page">
        <div class="toolbar"><h2>Engajamento</h2><span class="grow"></span><button class="btn" id="refresh">↻ Atualizar métricas</button></div>
        <div class="stats">
          ${stat('Posts publicados', t.posts)}${stat('Curtidas', t.likes)}${stat('Comentários', t.comments)}${stat('Visualizações', t.views)}
        </div>
        <div class="stats">
          ${stat('Alcance', t.reach)}${stat('Compartilhamentos', t.shares)}${stat('Salvos', t.saved)}
        </div>
        <section class="card table-wrap">
          ${d.items.length ? `<table><thead><tr><th>Post</th><th>Conta</th><th>Curtidas</th><th>Coment.</th><th>Views</th><th>Alcance</th><th>Atualizado</th></tr></thead><tbody>
            ${d.items.map((i) => `<tr>
              <td>${esc(i.video_name)} ${i.permalink ? `<a href="${esc(i.permalink)}" target="_blank" rel="noopener">abrir</a>` : ''}<div class="muted">${i.kind === 'STORIES' ? 'Story' : 'Reel'} · ${fmt(i.scheduled_at)}</div></td>
              <td>@${esc(i.username)}</td>
              <td>${i.metrics.likes ?? '—'}</td><td>${i.metrics.comments ?? '—'}</td><td>${i.metrics.views ?? '—'}</td><td>${i.metrics.reach ?? '—'}</td>
              <td class="muted">${i.metrics_at ? fmt(i.metrics_at) : 'nunca'}</td></tr>`).join('')}
          </tbody></table>` : '<p class="muted">Nenhum post publicado ainda.</p>'}
        </section>
        <p class="muted">Métricas vêm da API de Insights da Meta; algumas não existem para Stories ou contas pequenas e aparecem como “—”.</p>
      </div>`;
    $('#refresh').onclick = async (e) => {
      e.target.disabled = true;
      e.target.textContent = 'Atualizando...';
      await guard(async () => draw(await api('POST', '/api/engagement/refresh')));
      const b = $('#refresh');
      if (b) { b.disabled = false; b.textContent = '↻ Atualizar métricas'; }
    };
  }
  draw(await api('GET', '/api/engagement'));
}

/* ---------- Configurações ---------- */
async function pgSettings(el) {
  const sys = await api('GET', '/api/system');
  el.innerHTML = `
    <div class="page">
      <h2>Configurações</h2>
      <section class="card stack">
        <h3>Conta do painel</h3>
        <div>${esc(me.email)}</div>
        <div><button class="btn ghost" id="out">Sair</button></div>
      </section>
      <section class="card stack">
        <h3>Conexão com a Meta</h3>
        <div class="muted">Login com a Meta: ${sys.metaOAuth ? 'configurado' : 'não configurado (META_APP_ID / META_APP_SECRET)'}</div>
        <div class="muted">URL pública dos vídeos: ${esc(sys.publicUrl)} ${sys.publicUrlHttps ? '' : '— a Meta exige https'}</div>
        <div class="muted">Limite por vídeo: ${sys.maxUploadMb} MB · Limite da API: 50 publicações/24h por conta</div>
      </section>
      <section class="card stack">
        <h3>Dados locais</h3>
        <div class="muted">Apaga contas conectadas, vídeos (arquivos incluídos) e agendamentos deste usuário. Não apaga nada no Instagram.</div>
        <div><button class="btn danger" id="wipe">Apagar dados locais</button></div>
      </section>
    </div>`;
  $('#out').onclick = () => $('#logout').click();
  $('#wipe').onclick = () => guard(async () => {
    if (!confirm('Apagar TODOS os dados locais (contas, vídeos e agendamentos)?')) return;
    await api('POST', '/api/settings/wipe');
    toast('Dados locais apagados.');
  });
}

/* ---------- inicialização ---------- */
async function boot() {
  try {
    me = await api('GET', '/api/auth/me');
  } catch {
    me = null;
  }
  if (!me) return renderAuth('login');
  renderShell();
  if (!location.hash) location.hash = '#/visao-geral';
  route();
}

window.addEventListener('hashchange', route);
boot();
