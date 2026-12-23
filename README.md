# Reels Scheduler

Painel para agendar Reels e Stories em massa, em várias contas do Instagram, usando a **API oficial da Meta** (Instagram Content Publishing).
A API da Meta não agenda sozinha, então o app guarda a fila (SQLite) e um worker publica na hora marcada.

Telas: Visão geral · Contas do Instagram · Engajamento · Biblioteca de vídeos · Agendamentos · Configurações.

Fluxo por post: `POST /{ig-user-id}/media` (REELS ou STORIES) → espera `status_code=FINISHED` → `POST /{ig-user-id}/media_publish`.

## Rodar

Requer **Node.js 22.13 ou mais novo** (o banco SQLite já vem dentro do Node; não precisa compilar nada).

```bash
npm install
cp .env.example .env     # preencha (veja abaixo)
npm start
```

Abra `http://localhost:3000`. O **primeiro cadastro** vira o administrador; depois disso o cadastro fecha (a menos que `ALLOW_SIGNUP=true`).

## Configuração da Meta (uma vez)

1. **Conta**: o Instagram precisa ser **Profissional** (Comercial ou Criador) e estar vinculado a uma **Página do Facebook**.
2. **App**: em https://developers.facebook.com/apps crie um app *Business* e adicione o produto **Facebook Login** (e Instagram). Em *Facebook Login → Settings* cadastre em **Valid OAuth Redirect URIs**:
   `PUBLIC_BASE_URL/auth/meta/callback`.
   Copie *App ID* e *App Secret* para `META_APP_ID` e `META_APP_SECRET`.
3. **Permissões** pedidas no login: `instagram_basic`, `instagram_content_publish`, `pages_show_list`, `pages_read_engagement` (ajustáveis em `META_SCOPES`). Com o app em modo *Desenvolvimento*, só contas com papel no app conseguem conectar; para contas de terceiros é preciso *App Review*.
   **Se o seu app usa "Login do Facebook para Empresas"** (a URL de autorização traz `is_business_login=true`): em *Login do Facebook para Empresas → Configurações → Criar configuração*, escolha token de acesso do **usuário**, os ativos **Páginas** e **contas do Instagram**, e as permissões `instagram_basic`, `instagram_content_publish`, `pages_show_list`, `pages_read_engagement`. Copie o **ID da configuração** para `META_CONFIG_ID` no `.env`.
4. **Conectar contas**: em *Contas do Instagram → Adicionar conta → Continuar para a Meta*. O app troca o token por um de longa duração (~60 dias) e lista as contas profissionais ligadas às suas Páginas. Alternativa: *token manual* (ID numérico da conta + token).
5. **PUBLIC_BASE_URL**: a Meta baixa o vídeo de `PUBLIC_BASE_URL/media/<arquivo>` e o login volta para `PUBLIC_BASE_URL/auth/meta/callback`. Em produção, use HTTPS. Para testar no PC: `cloudflared tunnel --url http://localhost:3000` e use a URL `https://...` no `.env` e no app Meta.

## Importar várias contas de uma vez

Em *Contas do Instagram → Adicionar conta → Importar várias contas de uma vez*:

- **Um token só**: importa todas as contas profissionais ligadas às Páginas que esse token enxerga. O melhor é um token de **usuário do sistema** (Gerenciador de Negócios → Configurações → Usuários do sistema → atribuir as Páginas → gerar token com `instagram_basic`, `instagram_content_publish`, `pages_show_list`, `pages_read_engagement`). Ele não expira.
- **Lista**: uma conta por linha, `ID_DA_CONTA,TOKEN`. O painel valida cada linha na Meta e mostra quais falharam e por quê.

Só funciona para contas que você administra (Página vinculada e permissão no app). Foto, bio, Story com link e destaques não têm API oficial e continuam manuais.

## Como o agendamento funciona

- **Agendar post**: um vídeo, uma ou mais contas, data/hora. **Publicar agora** coloca na fila imediatamente.
- **Distribuir em massa**: escolha vários vídeos e contas, período (Hoje, Amanhã, Próximos 7 dias), posts por dia por conta, horário inicial e intervalo. Os vídeos são divididos em rodízio entre as contas, o app mostra o plano e você confirma.
- Token expirado/revogado marca a conta como “Reconectar” e os posts dela falham com aviso; reconecte e use **Reenviar**.
- Outras falhas voltam para a fila e tentam de novo até `MAX_ATTEMPTS`; depois ficam **Falhou** com a mensagem da Meta.

## Regras da API para lembrar

- Limite de **50 publicações por 24h (limite da API de publicação)** por conta (o app consulta `content_publishing_limit` e adia sozinho quando atinge).
- Vídeo MP4/MOV, H.264 ou HEVC, áudio AAC, proporção 9:16; confira na documentação os limites de duração e tamanho vigentes.
- Insights (Engajamento): cada métrica é consultada separadamente; as indisponíveis para o tipo de mídia aparecem como “—”.

## Segurança

- Senhas com scrypt; sessão em cookie HttpOnly; tokens da Meta criptografados (AES-256-GCM) com `ENCRYPTION_KEY`. Se trocar a chave, reconecte as contas.
- Os vídeos em `/media` são públicos (a Meta precisa baixar), com nome aleatório (UUID). Não envie nada que não possa ficar acessível por link.

## Estrutura

```
server.js   API, login, upload, OAuth, arquivos públicos em /media
auth.js     cadastro, login, sessões
worker.js   publica itens vencidos (retry, reuso de container, limite diário, conta inválida)
meta.js     chamadas Graph API
db.js       SQLite (data/app.db)
public/     interface (index.html, app.js, style.css)
```

## Novidades (v1.2)

- **Fila com horários fixos**: Agendamentos → "Fila com horários fixos". Cadastre os horários de cada conta (botão "Copiar p/ todas") e escolha os vídeos; cada um entra no próximo horário livre da conta. Distribuição: dividir os vídeos entre as contas ou cada vídeo em todas.
- **Ações em lote** na lista de agendamentos: marque as linhas e cancele, reenvie, desloque o horário (minutos), defina legenda ou exclua.
- **Checagem do vídeo**: ao enviar, o navegador mede duração e resolução. A Biblioteca avisa se fugir dos requisitos de Reels (3–90 s, 9:16, mínimo 540×960, MP4/MOV).
- **Capa por vídeo**: na Biblioteca, pause o vídeo no quadro desejado e clique "Usar quadro atual" (thumb_offset), ou envie uma imagem JPG/PNG (cover_url).
- **Legenda por vídeo** (Biblioteca) usada automaticamente ao agendar, e **banco de legendas** (sorteio sem repetir) com rodapé opcional.
- Limite da API de publicação: 50 posts/24h por conta (o app consulta o limite real e adia sozinho).

## Agendamento rápido por conta (v1.3)

- Agendamentos → aba **Agendamento rápido**: cada conta tem sua grade de vídeos; clique (botão esquerdo) na ordem desejada. Marque "Permitir repetir Reel" para preencher todos os horários do período repetindo a lista, e defina "A cada N h" por conta.
- **Pastas**: botão direito (ou segurar e arrastar) seleciona vídeos; depois "Adicionar à pasta" (mantém nas outras), "Mover" ou "Remover da pasta". Excluir uma pasta não apaga os vídeos.
- **Distribuir os mesmos Reels em várias contas**: escolha a ordem uma vez e aplique às contas marcadas.
- Miniaturas são geradas no navegador na primeira visita (em segundo plano) e guardadas.
- **Preparar contas**: checklist por @ (sem senha) e importação por ID + token.
