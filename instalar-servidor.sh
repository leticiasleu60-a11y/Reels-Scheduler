#!/usr/bin/env bash
# Instala o Reels Scheduler num servidor Ubuntu/Debian novo. Rode como root dentro desta pasta.
set -e
if [ "$(id -u)" -ne 0 ]; then echo "Rode como root: sudo bash instalar-servidor.sh"; exit 1; fi

if ! command -v docker >/dev/null 2>&1; then
  echo ">> Instalando o Docker..."
  curl -fsSL https://get.docker.com | sh
fi

if [ -f .env ]; then
  echo ">> Já existe um .env nesta pasta; vou usá-lo. (Apague-o para reconfigurar.)"
else
  read -r -p "Endereço do site, sem https:// (ex.: painel.seudominio.com.br): " DOMAIN
  read -r -p "ENCRYPTION_KEY do seu painel atual (cole para manter suas contas; Enter gera uma nova): " ENC
  if [ -z "$ENC" ]; then ENC=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'); echo ">> Chave nova gerada (contas antigas precisarão ser importadas de novo)."; fi
  read -r -p "META_APP_ID: " APPID
  read -r -s -p "META_APP_SECRET (não aparece ao digitar): " APPSECRET; echo
  umask 077
  cat > .env <<ENVEOF
DOMAIN=$DOMAIN
PUBLIC_BASE_URL=https://$DOMAIN
ENCRYPTION_KEY=$ENC
META_APP_ID=$APPID
META_APP_SECRET=$APPSECRET
ALLOW_SIGNUP=false
ENVEOF
fi

if command -v ufw >/dev/null 2>&1; then
  ufw allow OpenSSH >/dev/null 2>&1 || true
  ufw allow 80/tcp >/dev/null 2>&1 || true
  ufw allow 443/tcp >/dev/null 2>&1 || true
  ufw --force enable >/dev/null 2>&1 || true
fi

mkdir -p data uploads
docker compose up -d --build
echo
echo ">> Pronto. Abra: https://$(grep ^DOMAIN= .env | cut -d= -f2)"
echo ">> Se o HTTPS demorar, espere 1-2 minutos (o certificado é emitido sozinho)."
echo ">> Ver registros: docker compose logs -f app"
