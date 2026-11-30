-- Estabelecimento do CMD-COLETA: o esperado por conta, e o usado por ficha.
--
-- No portal, o contato assistencial nao pertence ao login — pertence ao
-- ESTABELECIMENTO selecionado na barra lateral e ao profissional. O robo nunca
-- tocou nesse seletor: cadastrava no que estivesse aberto por padrao. E como
-- nada era gravado, nao havia como saber onde cada ficha tinha entrado.
--
-- Resultado: 673 cirurgias de um cliente foram lancadas no estabelecimento de
-- outro, e so se descobriu quando alguem olhou o portal.
--
-- cmd_estabelecimento NULL = conta ainda sem o valor esperado; o robo apenas
-- registra onde entrou, sem travar. Preenchido, ele seleciona e RECUSA
-- cadastrar se o portal nao estiver nesse estabelecimento.
ALTER TABLE clinic_accounts ADD COLUMN IF NOT EXISTS cmd_estabelecimento text;
ALTER TABLE patient_records ADD COLUMN IF NOT EXISTS estabelecimento_cmd text;

COMMENT ON COLUMN clinic_accounts.cmd_estabelecimento IS
  'Estabelecimento que esta conta DEVE usar no CMD-COLETA (texto exato da opcao). NULL = nao travar, apenas registrar.';
COMMENT ON COLUMN patient_records.estabelecimento_cmd IS
  'Estabelecimento ativo no portal no momento do cadastro desta ficha.';
