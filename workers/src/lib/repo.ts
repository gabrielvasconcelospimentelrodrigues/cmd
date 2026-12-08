import { supabaseAdmin } from './supabase';
import type { JanelaConfig } from '../scheduling';

/** Dados da conta CMD necessários ao registro (credenciais + janela). */
export interface ContaInfo extends JanelaConfig {
  id: number;
  tenant_id: number;
  empresa_id: number | null;
  is_enabled: boolean;
  cmd_username: string;
  cmd_password_encrypted: string;
  mfa_secret_encrypted: string;
  cid_padrao: string; // CID-10 padrão (fallback quando a ficha não tem CID)
  // Controles clínicos: CID por idade (calculado pela data de nascimento na automação).
  cid_oci_0_8: string; // OCI de 0 a 8 anos
  cid_9_mais: string; // acima de 9 anos
  delay_inicio_minutos: number;
  // Perfil a selecionar DENTRO do CMD-COLETA apos o login (null = nao mexer).
  cmd_perfil: string | null;
  // Estabelecimento que esta conta deve usar no CMD (null = so registrar).
  cmd_estabelecimento: string | null;
}

export interface UploadComConta {
  id: number;
  status: string;
  clinic_account_id: number;
  file_path: string;
  mapeamento_campos: Record<string, string>;
  // Para retomar de onde parou (preserva contadores e o início do registro):
  patients_registered: number;
  patients_errored: number;
  registro_iniciado_em: string | null;
  retry_rounds: number;
  // Terminal escolhido para rodar esta lista (1..N) — N = terminais contratados.
  empresa_id: number | null;
  terminal_slot: number | null;
  clinic_accounts: ContaInfo | null;
}

/**
 * Quantos terminais a empresa contratou = quantas listas ela pode rodar ao
 * MESMO tempo (1 ficha por terminal). Sem empresa, cai no total do assinante.
 *
 * Math.max(1, …) igual ao seletor do painel: contas internas (demo/teste) têm
 * 0 contratados e mesmo assim precisam rodar — 0 aqui as travaria para sempre.
 */
export async function terminaisContratados(empresaId: number | null, tenantId: number): Promise<number> {
  if (empresaId) {
    const { data } = await (supabaseAdmin as any)
      .from('empresas').select('terminais_contratados').eq('id', empresaId).maybeSingle();
    if (data) return Math.max(1, Number(data.terminais_contratados ?? 0));
  }
  const { data: t } = await (supabaseAdmin as any)
    .from('tenants').select('max_terminais').eq('id', tenantId).maybeSingle();
  return Math.max(1, Number(t?.max_terminais ?? 0));
}

/** Grava uma linha de log visível no painel (equivalente ao _log do Django). */
export async function logEntry(uploadId: number, level: string, message: string): Promise<void> {
  await supabaseAdmin.from('log_entries').insert({ upload_id: uploadId, level, message });
}

/** Atualiza status (e opcionalmente o passo atual) de um upload. */
export async function setUploadStatus(
  uploadId: number,
  status: string,
  patch: Record<string, unknown> = {},
): Promise<void> {
  await supabaseAdmin.from('uploads').update({ status, ...patch }).eq('id', uploadId);
}

/** Baixa o arquivo do upload do Supabase Storage como Buffer. */
export async function baixarArquivo(filePath: string): Promise<Buffer> {
  const { data, error } = await supabaseAdmin.storage.from('uploads').download(filePath);
  if (error || !data) throw new Error(`Falha ao baixar '${filePath}': ${error?.message ?? 'vazio'}`);
  return Buffer.from(await data.arrayBuffer());
}

/** Insere os patient_records extraídos. Retorna quantos foram criados. */
export async function inserirPacientes(
  uploadId: number,
  clinicAccountId: number,
  pacientes: Array<{
    nome: string;
    cns: string;
    data_nascimento: string | null;
    data_atendimento: string | null;
    cid10_codigo: string;
    medico_nome: string;
    modalidade?: 'oci' | 'catarata';
    extraction_method: Record<string, string>;
    campos_incertos: string[];
    status: 'ok' | 'needs_review';
  }>,
): Promise<number> {
  if (!pacientes.length) return 0;
  const rows = pacientes.map((p) => ({
    upload_id: uploadId,
    clinic_account_id: clinicAccountId,
    nome: p.nome,
    cns: p.cns,
    data_nascimento: p.data_nascimento,
    data_atendimento: p.data_atendimento,
    cid10_codigo: p.cid10_codigo,
    medico_nome: p.medico_nome,
    modalidade: p.modalidade ?? 'oci',
    extraction_method: p.extraction_method,
    campos_incertos: p.campos_incertos,
    // 'ok' -> pronto para registrar; 'needs_review' -> revisão manual antes.
    status: p.status === 'ok' ? 'pending_registration' : 'needs_review',
  }));
  const { error } = await supabaseAdmin.from('patient_records').insert(rows);
  if (error) throw new Error(`Falha ao inserir patient_records: ${error.message}`);
  return rows.length;
}

/** Pacientes pendentes de registro de um upload. */
export interface PendentePaciente {
  id: number;
  nome: string;
  cns: string;
  data_nascimento: string | null;
  data_atendimento: string | null;
  cid10_codigo: string;
  medico_nome: string;
  modalidade: 'oci' | 'catarata' | null;
  automation_overrides: Record<string, string> | null;
}

/**
 * Lê TODAS as linhas de uma consulta, em blocos de 1.000.
 *
 * O cliente Supabase devolve no MÁXIMO 1.000 linhas por requisição, em
 * silêncio — não há erro, a resposta vem cortada. Sem isto, a checagem de
 * duplicados comparava uma fatia da lista contra uma fatia da base: num envio
 * de 2.435 fichas contra 7.810 já cadastradas, enxergou 1.000 de cada lado e
 * marcou 3 duplicatas em vez de 814. O mesmo teto truncava a fila de pendentes.
 *
 * A consulta PRECISA ter ordenação estável (order por id), senão a paginação
 * pode repetir ou pular linhas entre os blocos.
 */
async function lerTudo<T>(
  bloco: (de: number, ate: number) => PromiseLike<{ data: T[] | null }>,
): Promise<T[]> {
  const TAM = 1000;
  const tudo: T[] = [];
  for (let de = 0; ; de += TAM) {
    const { data } = await bloco(de, de + TAM - 1);
    const lote = data ?? [];
    tudo.push(...lote);
    if (lote.length < TAM) break;
  }
  return tudo;
}

export async function listarPendentes(uploadId: number): Promise<PendentePaciente[]> {
  const linhas = await lerTudo<unknown>((de, ate) => supabaseAdmin
    .from('patient_records')
    .select('id, nome, cns, data_nascimento, data_atendimento, cid10_codigo, medico_nome, modalidade, automation_overrides, forcar_cadastro')
    .eq('upload_id', uploadId)
    .eq('status', 'pending_registration')
    .order('id', { ascending: true })
    .range(de, ate));
  return linhas as unknown as PendentePaciente[];
}

/** Deduplicação: já existe cadastro do MESMO CNS + data de atendimento + MESMA
 * modalidade nesta conta CMD? Evita cadastrar o mesmo paciente 2x no gov.
 * A modalidade entra na chave por causa da CATARATA: o paciente opera os dois
 * olhos em DIAS SEPARADOS (faturados à parte), então mesmo CNS em DATAS
 * diferentes NÃO é duplicidade — só é duplicado se for a MESMA data (mesmo
 * olho/dia). E catarata nunca colide com OCI (modalidade diferente). */
export async function jaCadastrado(clinicAccountId: number, cns: string, dataAtendimento: string | null, excludePatientId: number, modalidade: string = 'oci'): Promise<boolean> {
  if (!cns || !dataAtendimento) return false;
  const ehCatarata = modalidade === 'catarata';
  const { count } = await supabaseAdmin
    .from('patient_records')
    .select('id', { head: true, count: 'exact' })
    .eq('clinic_account_id', clinicAccountId)
    .eq('cns', cns)
    .eq('data_atendimento', dataAtendimento)
    .eq('modalidade', ehCatarata ? 'catarata' : 'oci')
    .in('status', ['registered', 'verified_ok', 'verified_divergent'])
    .neq('id', excludePatientId);
  // Catarata aceita 2 na mesma data (dois olhos); só o 3º é duplicata. Como
  // este count exclui o próprio paciente, o limite comparado é 2 (catarata) / 1.
  return (count ?? 0) >= (ehCatarata ? 2 : 1);
}

/** Verifica os duplicados da lista ANTES de cadastrar: um pendente é duplicado
 * se o mesmo CNS + data já está cadastrado (em outra ficha do assinante) OU se
 * repete dentro da própria lista. Os duplicados vão para PENDÊNCIAS
 * (needs_review) para tratamento manual. Retorna quantos foram marcados. */
export async function marcarDuplicados(uploadId: number, tenantId: number): Promise<number> {
  // Chave de dedup = CNS + data + MODALIDADE. Para CATARATA, os dois olhos são
  // operados em DATAS diferentes (faturados à parte) → datas diferentes NÃO são
  // duplicidade; só a MESMA data conta. A modalidade na chave também impede
  // catarata colidir com OCI.
  const mod = (m: string | null | undefined) => (m === 'catarata' ? 'catarata' : 'oci');
  const pendentes = await lerTudo<{ id: number; cns: string | null; data_atendimento: string | null; modalidade: string | null; forcar_cadastro?: boolean }>(
    (de, ate) => supabaseAdmin
      .from('patient_records')
      .select('id, cns, data_atendimento, modalidade, forcar_cadastro')
      .eq('upload_id', uploadId)
      .eq('status', 'pending_registration')
      .order('id', { ascending: true })
      .range(de, ate) as any,
  );
  if (pendentes.length === 0) return 0;

  // Limite de cadastros por CNS+data+modalidade. CATARATA = 2: os dois olhos
  // podem, sim, ser operados na MESMA data (cada olho é um procedimento) — só a
  // 3ª ficha na mesma data é duplicata de verdade. Demais = 1.
  const limite = (m: string | null | undefined) => (mod(m) === 'catarata' ? 2 : 1);

  const { data: cas } = await supabaseAdmin.from('clinic_accounts').select('id').eq('tenant_id', tenantId);
  const caIds = (cas ?? []).map((c) => c.id);
  // Contagem de JÁ cadastrados por chave (não mais um Set: agora importa QUANTOS).
  const contagem = new Map<string, number>();
  if (caIds.length > 0) {
    const reg = await lerTudo<{ cns: string | null; data_atendimento: string | null; modalidade: string | null }>(
      (de, ate) => supabaseAdmin
        .from('patient_records')
        .select('cns, data_atendimento, modalidade')
        .in('clinic_account_id', caIds)
        .in('status', ['registered', 'verified_ok', 'verified_divergent', 'done_manually'])
        .order('id', { ascending: true })
        .range(de, ate) as any,
    );
    for (const r of reg) {
      if (r.cns && r.data_atendimento) {
        const k = `${r.cns}|${r.data_atendimento}|${mod(r.modalidade)}`;
        contagem.set(k, (contagem.get(k) ?? 0) + 1);
      }
    }
  }

  // Um pendente é duplicata quando a chave já atingiu o limite (contando o que
  // está cadastrado + o que já apareceu antes nesta mesma lista).
  const dupOci: number[] = [];
  const dupCatarata: number[] = [];
  for (const p of pendentes) {
    if (!p.cns || !p.data_atendimento) continue;
    if ((p as { forcar_cadastro?: boolean }).forcar_cadastro) continue; // operador forçou
    const chave = `${p.cns}|${p.data_atendimento}|${mod(p.modalidade)}`;
    const atual = contagem.get(chave) ?? 0;
    if (atual >= limite(p.modalidade)) {
      (mod(p.modalidade) === 'catarata' ? dupCatarata : dupOci).push(p.id);
    } else {
      contagem.set(chave, atual + 1);
    }
  }
  if (dupOci.length > 0) {
    await supabaseAdmin.from('patient_records')
      .update({ status: 'needs_review', error_message: 'Cadastro duplicado — mesmo CNS já cadastrado nesta data de atendimento.' })
      .in('id', dupOci);
  }
  if (dupCatarata.length > 0) {
    await supabaseAdmin.from('patient_records')
      .update({ status: 'needs_review', error_message: 'Cadastro duplicado — catarata já tem 2 cadastros (os dois olhos) nesta data. A 3ª ficha não será cadastrada.' })
      .in('id', dupCatarata);
  }
  return dupOci.length + dupCatarata.length;
}

/**
 * Validação UPFRONT dos dados obrigatórios (antes de cadastrar): manda para
 * Pendências (needs_review) quem não tem o mínimo para o formulário do CMD
 * funcionar — CPF/CNS e médico. Sem isso, o cadastro quebra no meio do
 * formulário e dispara o relogin ("sair com segurança").
 * (Data de nascimento NÃO é obrigatória: o CMD a preenche via CADSUS pelo CNS.)
 * Retorna quantos foram barrados. */
export async function marcarFaltandoDados(uploadId: number): Promise<number> {
  const { data: pend } = await supabaseAdmin
    .from('patient_records')
    .select('id, cns, medico_nome')
    .eq('upload_id', uploadId)
    .eq('status', 'pending_registration');
  const pendentes = (pend ?? []) as { id: number; cns: string | null; medico_nome: string | null }[];

  // Obrigatórios (definição do usuário): CPF/CNS e médico. Data de nascimento
  // NÃO (vem do CADSUS pelo CNS); data de atendimento também não trava aqui.
  const porMotivo: Record<string, number[]> = {};
  for (const p of pendentes) {
    const faltas: string[] = [];
    if (!p.cns || !String(p.cns).trim()) faltas.push('CNS/CPF');
    if (!p.medico_nome || !String(p.medico_nome).trim()) faltas.push('médico');
    if (faltas.length) {
      const msg = `Falta dado obrigatório: ${faltas.join(', ')}.`;
      (porMotivo[msg] ??= []).push(p.id);
    }
  }
  let total = 0;
  for (const [msg, ids] of Object.entries(porMotivo)) {
    await supabaseAdmin
      .from('patient_records')
      .update({ status: 'needs_review', error_message: msg })
      .in('id', ids);
    total += ids.length;
  }
  return total;
}

/** Atualiza o status de um paciente (e marca registered_at quando cadastrado). */
/**
 * `extra` grava, no MESMO update (sem request a mais — o egress do Supabase é
 * caro), o que só o CADSUS sabe: a data de nascimento e a idade na data do
 * atendimento. É o que alimenta o analítico por faixa etária (0-8 x 9+).
 */
export async function marcarPaciente(
  id: number,
  status: string,
  errorMessage = '',
  extra?: { data_nascimento?: string | null; idade_no_atendimento?: number | null; profissional_cmd?: string | null; estabelecimento_cmd?: string | null },
): Promise<void> {
  const patch: Record<string, unknown> = {
    status,
    error_message: errorMessage,
    registered_at: status === 'registered' ? new Date().toISOString() : null,
  };
  // Só sobrescreve o que veio preenchido — nunca apaga um dado já existente.
  if (extra?.data_nascimento) patch.data_nascimento = extra.data_nascimento;
  if (extra?.idade_no_atendimento !== null && extra?.idade_no_atendimento !== undefined) {
    patch.idade_no_atendimento = extra.idade_no_atendimento;
  }
  // Sob qual profissional a ficha entrou no portal — pergunta de faturamento,
  // e ate aqui a resposta so existia no log tecnico, que rotaciona e some.
  if (extra?.profissional_cmd) patch.profissional_cmd = extra.profissional_cmd;
  // Onde a ficha entrou: e o estabelecimento que define a quem ela pertence.
  if (extra?.estabelecimento_cmd) patch.estabelecimento_cmd = extra.estabelecimento_cmd;
  await (supabaseAdmin as any).from('patient_records').update(patch).eq('id', id);
}

/** Id (em cache) do tipo de automação do cadastro CMD — para as métricas. */
let _tipoCadastroId: number | null = null;
async function tipoCadastroId(): Promise<number | null> {
  if (_tipoCadastroId) return _tipoCadastroId;
  const { data } = await supabaseAdmin.from('tipos_automacao').select('id').eq('chave', 'cadastro_cmd').maybeSingle();
  _tipoCadastroId = data?.id ?? null;
  return _tipoCadastroId;
}

/** Registra 1 execução de automação (métrica para o módulo de Economia). */
export async function registrarExecucao(opts: {
  tenantId: number; empresaId: number | null; clinicAccountId: number; uploadId: number; patientId: number;
}): Promise<void> {
  const tipoId = await tipoCadastroId();
  if (!tipoId) return;
  await supabaseAdmin.from('execucoes_automacao').insert({
    tenant_id: opts.tenantId,
    empresa_id: opts.empresaId,
    clinic_account_id: opts.clinicAccountId,
    tipo_automacao_id: tipoId,
    upload_id: opts.uploadId,
    patient_record_id: opts.patientId,
    sucesso: true,
  });
}

/** Conta os pacientes JÁ cadastrados/errados de um upload a partir dos próprios
 * registros (fonte da verdade) — usado para RETOMAR contando de onde parou,
 * mesmo que o contador da linha do upload tenha sido zerado por um run anterior. */
export async function contarStatus(uploadId: number): Promise<{ registered: number; errored: number }> {
  const okStatus = ['registered', 'verified_ok', 'verified_divergent', 'done_manually'];
  const [{ count: r }, { count: e }] = await Promise.all([
    supabaseAdmin.from('patient_records').select('id', { head: true, count: 'exact' }).eq('upload_id', uploadId).in('status', okStatus),
    supabaseAdmin.from('patient_records').select('id', { head: true, count: 'exact' }).eq('upload_id', uploadId).eq('status', 'error'),
  ]);
  return { registered: r ?? 0, errored: e ?? 0 };
}

/** Atualiza os contadores do upload. */
export async function atualizarContadores(uploadId: number, registered: number, errored: number): Promise<void> {
  await supabaseAdmin.from('uploads').update({ patients_registered: registered, patients_errored: errored }).eq('id', uploadId);
}

/** Acrescenta o tempo ATIVO (segundos) desta sessão ao acumulado do upload e
 * encerra o marcador de sessão. Mede só o tempo trabalhando — exclui o tempo
 * pausado/parado (senão o relatório contaria a ociosidade como trabalho). */
export async function acrescentarTempoAtivo(uploadId: number, segundos: number): Promise<void> {
  const { data } = await supabaseAdmin.from('uploads').select('tempo_ativo_segundos').eq('id', uploadId).maybeSingle();
  const atual = (data?.tempo_ativo_segundos as number | undefined) ?? 0;
  await supabaseAdmin.from('uploads').update({ tempo_ativo_segundos: atual + Math.max(0, Math.round(segundos)), sessao_iniciada_em: null }).eq('id', uploadId);
}

/** Volta os pacientes com ERRO para 'pending_registration' (nova rodada de
 * retry ao concluir a lista) — para tentar bater 100%. Retorna quantos. */
export async function reenfileirarErros(uploadId: number): Promise<number> {
  const { data } = await supabaseAdmin
    .from('patient_records')
    .update({ status: 'pending_registration', error_message: '' })
    .eq('upload_id', uploadId)
    .eq('status', 'error')
    .select('id');
  return data?.length ?? 0;
}

/** Status atual do upload (para detectar pausa/parada/exclusão pelo usuário).
 * Um upload excluído (deleted_at) ou inexistente conta como 'parado' — o
 * worker deve abortar imediatamente e não cadastrar mais nada. */
export async function statusDoUpload(uploadId: number): Promise<string> {
  const { data } = await supabaseAdmin.from('uploads').select('status, deleted_at').eq('id', uploadId).maybeSingle();
  if (!data) return 'parado'; // sumiu = abortar
  if (data.deleted_at) return 'parado'; // excluído = abortar
  return data.status ?? '';
}

/** Carrega o upload + a conta CMD (credenciais cifradas + janela de execução). */
export async function getUploadComConta(uploadId: number): Promise<UploadComConta> {
  const { data, error } = await supabaseAdmin
    .from('uploads')
    .select(
      'id, status, clinic_account_id, empresa_id, terminal_slot, file_path, mapeamento_campos, patients_registered, patients_errored, registro_iniciado_em, retry_rounds, ' +
        'clinic_accounts:clinic_account_id (id, tenant_id, empresa_id, is_enabled, cmd_username, cmd_password_encrypted, mfa_secret_encrypted, cid_padrao, cid_oci_0_8, cid_9_mais, cmd_perfil, cmd_estabelecimento, dias_execucao, horario_inicio_execucao, horario_fim_execucao, pausa_inicio, pausa_fim, delay_inicio_minutos)',
    )
    .eq('id', uploadId)
    .single();
  if (error) throw new Error(`Upload #${uploadId} não encontrado: ${error.message}`);
  return data as unknown as UploadComConta;
}

/**
 * Unidades (ESTABELECIMENTO do CMD) em que esta conta já cadastrou ficha.
 *
 * Serve para travar a conta sozinha, sem depender de ninguém configurar nada:
 * uma conta que sempre lançou na mesma unidade não tem motivo para mudar, e se
 * mudar é porque o portal abriu em outra — exatamente o que levou 673 cirurgias
 * de um cliente para o estabelecimento de outro.
 *
 * Mais de um valor = a conta já lançou em lugares diferentes. Aí não há o que
 * adivinhar: o robô para e alguém confere.
 */
export async function estabelecimentosUsados(clinicAccountId: number): Promise<string[]> {
  const { data, error } = await supabaseAdmin
    .from('patient_records')
    .select('estabelecimento_cmd')
    .eq('clinic_account_id', clinicAccountId)
    .not('estabelecimento_cmd', 'is', null)
    .in('status', ['registered', 'verified_ok', 'verified_divergent']);
  if (error) return [];
  const vistos = new Map<string, string>();
  for (const r of (data ?? []) as { estabelecimento_cmd: string | null }[]) {
    const bruto = (r.estabelecimento_cmd ?? '').replace(/\s+/g, ' ').trim();
    if (!bruto) continue;
    const chave = bruto
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toUpperCase();
    if (!vistos.has(chave)) vistos.set(chave, bruto);
  }
  return [...vistos.values()].sort();
}

/**
 * Duplicidade ENTRE EMPRESAS: o mesmo paciente, na mesma data e modalidade, já
 * cadastrado por OUTRO assinante.
 *
 * `marcarDuplicados` só olha dentro do próprio assinante, e por isso dez
 * pacientes foram cadastrados duas vezes — uma pela Carreta 2 e uma pelo
 * Instituto. No CMD o contato é único por paciente+data: o segundo envio é
 * recusado ou vira conflito de faturamento entre dois clientes.
 *
 * Aqui nada é descartado: a ficha vai para PENDÊNCIAS com o aviso de que outra
 * empresa já cadastrou, e quem decide é gente — se for mesmo para enviar,
 * `forcar_cadastro` passa por cima. Retorna quantas foram barradas.
 */
export async function marcarDuplicadosDeOutraEmpresa(uploadId: number, tenantId: number): Promise<number> {
  const mod = (m: string | null | undefined) => (m === 'catarata' ? 'catarata' : 'oci');
  const pendentes = await lerTudo<{ id: number; cns: string | null; data_atendimento: string | null; modalidade: string | null; forcar_cadastro?: boolean }>(
    (de, ate) => supabaseAdmin
      .from('patient_records')
      .select('id, cns, data_atendimento, modalidade, forcar_cadastro')
      .eq('upload_id', uploadId)
      .eq('status', 'pending_registration')
      .order('id', { ascending: true })
      .range(de, ate) as any,
  );
  const alvos = pendentes.filter((p) => p.cns && p.data_atendimento && !p.forcar_cadastro);
  if (alvos.length === 0) return 0;

  // Contas de TODOS os outros assinantes. Sem elas não há com o que comparar.
  const { data: outras } = await supabaseAdmin
    .from('clinic_accounts')
    .select('id, tenant_id')
    .neq('tenant_id', tenantId);
  const idsOutras = (outras ?? []).map((c) => c.id);
  if (idsOutras.length === 0) return 0;

  // Busca só os CNS desta lista, em blocos — a tabela inteira de outro cliente
  // não interessa e seria leitura grande à toa.
  const cnsUnicos = [...new Set(alvos.map((p) => p.cns as string))];
  const jaDeOutra = new Set<string>();
  const BLOCO = 150;
  for (let i = 0; i < cnsUnicos.length; i += BLOCO) {
    const fatia = cnsUnicos.slice(i, i + BLOCO);
    const achados = await lerTudo<{ cns: string | null; data_atendimento: string | null; modalidade: string | null }>(
      (de, ate) => supabaseAdmin
        .from('patient_records')
        .select('cns, data_atendimento, modalidade')
        .in('clinic_account_id', idsOutras)
        .in('cns', fatia)
        .in('status', ['registered', 'verified_ok', 'verified_divergent', 'done_manually'])
        .order('id', { ascending: true })
        .range(de, ate) as any,
    );
    for (const r of achados) {
      if (r.cns && r.data_atendimento) jaDeOutra.add(`${r.cns}|${r.data_atendimento}|${mod(r.modalidade)}`);
    }
  }
  if (jaDeOutra.size === 0) return 0;

  const barrar = alvos
    .filter((p) => jaDeOutra.has(`${p.cns}|${p.data_atendimento}|${mod(p.modalidade)}`))
    .map((p) => p.id);
  if (barrar.length === 0) return 0;

  for (let i = 0; i < barrar.length; i += 500) {
    await supabaseAdmin
      .from('patient_records')
      .update({
        status: 'needs_review',
        error_message:
          'Este paciente, nesta data, já foi cadastrado por OUTRA empresa do sistema. ' +
          'Não foi enviado para evitar cadastro em duplicidade no CMD. Confira de quem é o ' +
          'atendimento; se for mesmo para enviar, marque "forçar cadastro".',
      })
      .in('id', barrar.slice(i, i + 500));
  }
  return barrar.length;
}

/**
 * Quantas fichas ainda esperam cadastro neste envio.
 *
 * A lista de pendentes e lida UMA vez no comeco da passada. Se alguem reenviar
 * uma ficha das Pendencias enquanto a lista roda, ela vira `pending_registration`
 * depois disso — a passada em curso nao a enxerga, e no fim o envio era marcado
 * como concluido mesmo com ficha pendente. A ficha ficava presa para sempre, e
 * para quem clicou parecia que o botao nao fez nada.
 */
export async function pendentesRestantes(uploadId: number): Promise<number> {
  const { count } = await supabaseAdmin
    .from('patient_records')
    .select('id', { head: true, count: 'exact' })
    .eq('upload_id', uploadId)
    .eq('status', 'pending_registration');
  return count ?? 0;
}
