#!/usr/bin/env bash
# Publica o motor (workers) no servidor de producao.
#
# Copia os fontes, compila la e reinicia o processo. As listas em andamento
# voltam sozinhas: o BullMQ reenfileira o que estava no meio.
#
#   bash scripts/publicar-workers.sh
set -euo pipefail

SERVIDOR="${SERVIDOR:-root@174.138.62.216}"
CHAVE="${CHAVE:-$HOME/.ssh/id_ed25519}"
DESTINO=/var/www/cmd-saas/workers

cd "$(dirname "$0")/.."

echo "== conferindo os tipos antes de subir =="
(cd workers && npx tsc --noEmit)

echo "== copiando os fontes =="
tar --force-local -czf - -C workers src | \
  ssh -i "$CHAVE" -o ConnectTimeout=25 "$SERVIDOR" "tar -xzf - -C $DESTINO"

echo "== compilando e reiniciando =="
ssh -i "$CHAVE" -o ConnectTimeout=25 "$SERVIDOR" \
  "cd $DESTINO && npm run build && pm2 restart cmd-workers && sleep 4 && pm2 list --no-color | grep cmd-workers"

echo "== pronto =="
