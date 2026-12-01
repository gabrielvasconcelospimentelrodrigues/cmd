# scripts

- `publicar-workers.sh` — publica o motor no servidor: copia os fontes de
  `workers/src`, compila lá e reinicia o `cmd-workers`. As listas em andamento
  retomam sozinhas.
- `set-vercel-env.sh` — variáveis de ambiente do painel na Vercel.

## Migrações do banco

Cada migração de `backend/sql/` tem um runner em `backend/src/scripts/`:

    cd backend && npx ts-node src/scripts/run-migration-028.ts

A 028 liga o RLS em `faturas` e `tenant_members` — as duas tabelas que
respondiam **com conteúdo** para a chave pública do painel. O backend usa a
chave de serviço e não é afetado.
