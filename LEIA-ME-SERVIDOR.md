# Reels Scheduler no servidor (24 horas, sem depender do seu PC)

## O que você precisa
1. **Um servidor (VPS) Ubuntu 22.04 ou 24.04**, com pelo menos 2 GB de RAM e disco para os seus vídeos
   (veja o tamanho da sua pasta `uploads` no PC e some uma folga). Qualquer provedor serve (Hetzner, Contabo, DigitalOcean, Hostinger...).
   Anote o **IP** do servidor.
2. **Um endereço (domínio)** apontando para o IP. A Meta exige HTTPS para baixar os vídeos.
   - Recomendado: um domínio seu (ex.: registro.br). No painel de DNS crie um registro **A**: nome `painel`, valor = IP do servidor.
   - Para testar sem comprar domínio: use `IP-COM-TRACOS.sslip.io` (ex.: IP 203.0.113.10 vira `203-0-113-10.sslip.io`). Funciona, mas um domínio próprio é mais confiável.

## Passo a passo (no Windows)
1. **Pare o painel no seu PC** (Ctrl+C), para o banco não estar em uso.
2. Abra o terminal (`cmd`) e envie o pacote (troque IP e o caminho do zip):
```
scp C:\Users\carlos\Downloads\reels-scheduler-servidor.zip root@IP:/root/
```
   (na primeira vez ele pergunta "yes/no": digite `yes`, depois a senha do servidor).
3. Entre no servidor e extraia:
```
ssh root@IP
apt-get update && apt-get install -y unzip
unzip reels-scheduler-servidor.zip
cd reels-scheduler
```
4. **Leve seus dados** (contas, agendamentos e vídeos). Abra **outro** `cmd` no Windows e rode:
```
scp -r C:\Users\carlos\Downloads\v2\reels-scheduler\data root@IP:/root/reels-scheduler/
scp -r C:\Users\carlos\Downloads\v2\reels-scheduler\uploads root@IP:/root/reels-scheduler/
```
   Pule este passo se quiser começar do zero.
5. No servidor, rode o instalador:
```
bash instalar-servidor.sh
```
   Ele pergunta: o endereço (sem https://), a `ENCRYPTION_KEY` e o `META_APP_ID`/`META_APP_SECRET`.
   - **ENCRYPTION_KEY**: se você levou os dados no passo 4, cole **a mesma** do `.env` do seu PC (abra o arquivo no Bloco de Notas). Se for diferente, os tokens salvos não abrem e as contas precisam ser importadas de novo.
   - Use a chave secreta **nova** do app da Meta.
6. Espere 1 ou 2 minutos e abra `https://seu-endereco`. Faça login com o mesmo e-mail e senha de sempre.

Pronto: pode fechar o PC. O painel fica ligado e reinicia sozinho se o servidor reiniciar.

## Dia a dia
- Ver registros: `cd /root/reels-scheduler && docker compose logs -f app`
- Reiniciar: `docker compose restart`
- Atualizar o painel (novo patch): envie os arquivos novos por `scp` para a pasta e rode `docker compose up -d --build`
- Backup: copie as pastas `data` e `uploads` do servidor de vez em quando (`scp -r root@IP:/root/reels-scheduler/data .`)

## Segurança
- O painel fica aberto na internet: use uma senha forte. Novos cadastros ficam fechados (`ALLOW_SIGNUP=false`).
- Se puder, troque o acesso do servidor para chave SSH e desative a senha de root.
- Os tokens ficam criptografados com a sua `ENCRYPTION_KEY`; guarde uma cópia dela em lugar seguro.
