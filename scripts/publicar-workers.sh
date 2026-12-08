#!/usr/bin/env bash
# Publica o motor (workers) no servidor de producao.
#
# Copia os fontes e compila la. O REINICIO so acontece se nenhuma lista estiver
# cadastrando no momento.
#
# POR QUE: reiniciar no meio de uma execucao faz o BullMQ marcar o job como
# "stalled" e, na segunda vez, FALHAR a lista inteira — a automacao do cliente
# morre sem explicacao. Ja aconteceu. Entao, por padrao, nao reiniciamos em cima
# de quem esta rodando: o codigo novo fica compilado e entra em vigor no proximo
# reinicio (o vigia tambem passou a recuperar listas falhadas por isso).
#
#   bash scripts/publicar-workers.sh              # seguro: nao derruba ninguem
#   bash scripts/publicar-workers.sh --forcar     # reinicia mesmo com lista ativa
#   bash scripts/publicar-workers.sh --reiniciar  # so reinicia (sem copiar nada)
set -euo pipefail

SERVIDOR="${SERVIDOR:-root@174.138.62.216}"
CHAVE="${CHAVE:-$HOME/.ssh/id_ed25519}"
DESTINO=/var/www/cmd-saas/workers
FORCAR=0
SO_REINICIAR=0
for arg in "$@"; do
  case "$arg" in
    --forcar) FORCAR=1 ;;
    --reiniciar) SO_REINICIAR=1 ;;
    *) echo "argumento desconhecido: $arg" >&2; exit 2 ;;
  esac
done

cd "$(dirname "$0")/.."
remoto() { ssh -i "$CHAVE" -o ConnectTimeout=25 "$SERVIDOR" "$@"; }

if [ "$SO_REINICIAR" = 0 ]; then
  echo "== conferindo os tipos antes de subir =="
  (cd workers && npx tsc --noEmit)

  echo "== copiando os fontes =="
  tar --force-local -cf - -C workers src | remoto "tar -xf - -C $DESTINO"

  echo "== compilando no servidor =="
  remoto "cd $DESTINO && npm run build"
fi

echo "== tem lista cadastrando agora? =="
if remoto "cd $DESTINO && node dist/scripts/listas-ativas.js"; then
  LIVRE=1
else
  LIVRE=0
fi

if [ "$LIVRE" = 1 ] || [ "$FORCAR" = 1 ]; then
  [ "$FORCAR" = 1 ] && [ "$LIVRE" = 0 ] && \
    echo "!! FORCADO: reiniciando em cima de lista ativa. O vigia deve recupera-la em ~2 min."
  echo "== reiniciando =="
  remoto "pm2 restart cmd-workers && sleep 4 && pm2 list --no-color | grep cmd-workers"
  echo "== pronto: codigo novo rodando =="
else
  echo
  echo "== NAO reiniciei: tem automacao rodando =="
  echo "   O codigo novo ja esta compilado no servidor e entra em vigor no"
  echo "   proximo reinicio. Rode 'bash scripts/publicar-workers.sh --reiniciar'"
  echo "   quando as listas acabarem, ou '--forcar' se for urgente."
fi
