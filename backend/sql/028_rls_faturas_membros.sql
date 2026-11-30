-- Fecha a leitura de `faturas` e `tenant_members` pela chave publica.
--
-- A chave anon do Supabase viaja dentro do painel: qualquer pessoa que abra o
-- site a tem. Todas as tabelas de dado do cliente estao com RLS ligada e sem
-- politica — o que nega tudo para essa chave e deixa o backend (service role)
-- trabalhar normalmente. Estas duas ficaram de fora e respondiam 200 COM
-- CONTEUDO para quem usasse a chave publica: o financeiro de todos os
-- assinantes e o vinculo usuario -> cliente.
--
-- Conferido em 30/11/2026 com a propria chave anon:
--   faturas        -> 200, 7 registros legiveis
--   tenant_members -> 200, 1 registro legivel
--   uploads/patient_records/tenants -> 200 vazio (ja protegidas)
--
-- Ligar RLS sem politica mantem o backend intacto (service role ignora RLS) e
-- devolve vazio para a chave publica, igual as demais tabelas.
ALTER TABLE faturas ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_members ENABLE ROW LEVEL SECURITY;
