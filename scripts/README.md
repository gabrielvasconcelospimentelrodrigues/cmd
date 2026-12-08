# scripts

- `publicar-workers.sh` — publica o motor no servidor: copia os fontes de
  `workers/src` e compila lá. **Não reinicia se houver lista cadastrando** —
  reiniciar em cima de uma execução faz o BullMQ marcar o job como *stalled* e,
  na segunda vez, falhar a lista inteira (já aconteceu, com uma lista de 627
  fichas). Nesse caso o código fica compilado e entra em vigor no próximo
  reinício; use `--reiniciar` quando as listas acabarem, ou `--forcar` se for
  urgente. Quem decide é `workers/src/scripts/listas-ativas.ts`, que lê os
  locks `lock:upload:*` no Redis.
- `set-vercel-env.sh` — variáveis de ambiente do painel na Vercel.

## Migrações do banco

Cada migração de `backend/sql/` tem um runner em `backend/src/scripts/`:

    cd backend && npx ts-node src/scripts/run-migration-028.ts

A 028 liga o RLS em `faturas` e `tenant_members` — as duas tabelas que
respondiam **com conteúdo** para a chave pública do painel. O backend usa a
chave de serviço e não é afetado.
