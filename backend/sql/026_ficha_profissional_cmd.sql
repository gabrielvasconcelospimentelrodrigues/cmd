-- Qual profissional o robô realmente selecionou no portal, por ficha.
--
-- Um cliente novo mandou a planilha com o médico escrito só como "Lucas". O
-- robô pesquisou no portal e ficou com a PRIMEIRA opção que continha esse
-- texto — LUCAS RIBEIRO NOVELLINO — sem conferir se havia outros. 59 cirurgias
-- foram lançadas assim, e só descobrimos porque o cliente estranhou: a escolha
-- existia apenas no log técnico do robô, que rotaciona e some.
--
-- Guardar aqui torna o lançamento auditável: dá para responder "sob qual CNS
-- esta ficha entrou?" meses depois, que é pergunta de faturamento.
ALTER TABLE patient_records ADD COLUMN IF NOT EXISTS profissional_cmd text;

COMMENT ON COLUMN patient_records.profissional_cmd IS
  'Opção de profissional escolhida no CMD-COLETA ("CNS - NOME"), como o portal a exibiu no momento do cadastro.';
