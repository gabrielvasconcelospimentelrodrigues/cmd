import { Worker } from 'bullmq';
import { bullConnection, connection } from '../lib/redis';
import { QUEUE, type UploadJob, registrationQueue, verificationQueue } from '../queues';
import { env } from '../config/env';
import {
  logEntry, setUploadStatus, getUploadComConta, listarPendentes, marcarPaciente, atualizarContadores, statusDoUpload, registrarExecucao, contarStatus, acrescentarTempoAtivo, jaCadastrado, marcarDuplicados, marcarDuplicadosDeOutraEmpresa, reenfileirarErros, pendentesRestantes, terminaisContratados, estabelecimentosUsados,
} from '../lib/repo';
import { proximaJanelaPermitida } from '../scheduling';
import { verificarAcessoAutomacao } from '../lib/acesso';
import { withLock, lockAtivo } from '../lib/lock';
import { decrypt } from '../lib/crypto';
import { WebAutomator, ProfessionalNotFoundError, LoginAbortadoError, PortalBloqueadoError, EstabelecimentoErradoError, MfaRecusadoError, SemAcessoCmdError, calcularIdade, type PatientData } from '../automation/web-automation';
import { getMotorConfig, MOTOR_CONFIG_PADRAO } from '../lib/motor-config';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Limites para DETECTAR TRAVAMENTO (a operação real nunca demora tanto). */
const LOGIN_TIMEOUT_MS = 150_000; // 2,5 min
const CADASTRO_TIMEOUT_MS = 360_000; // 6 min por paciente
const MAX_RONDAS_RETRY = 3; // rodadas extras refazendo os que deram erro (rumo a 100%)

class TimeoutError extends Error {}
/** Resolve a promise OU rejeita se passar de `ms` — detecta operação travada. */
function comTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new TimeoutError(`travou (tempo limite de ${Math.round(ms / 1000)}s) em ${label}`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/**
 * REGISTRO — equivale a intake/tasks.py:registrar_pacientes_do_upload.
 * Loga no CMD-COLETA e cadastra cada paciente pendente do upload.
 *
 * Modo de operação:
 *  - AUTOMACAO_SIMULADA=true (padrão): SIMULA o cadastro (marca cada paciente),
 *    para demonstrar o fluxo enquanto o cadastro Playwright real não está
 *    validado contra o site do gov.br.
 *  - AUTOMACAO_SIMULADA=false: usa o WebAutomator (login real + cadastro).
 *
 * Regras preservadas: conta desligada não roda; janela de execução; 1 sessão
 * por conta CMD (lock); pausa/parada pelo usuário interrompe o loop.
 */
export function startRegistrationWorker(): Worker<UploadJob> {
  const worker = new Worker<UploadJob>(
    QUEUE.REGISTRATION,
    async (job) => {
      const { uploadId } = job.data;

      // Trava de entrada: se o usuário parou/pausou/excluiu este envio, NÃO
      // processa (um job atrasado/retry não pode ressuscitar um envio parado).
      // O 'iniciar' no backend zera o status para 'extracted' antes de
      // enfileirar, então um Play legítimo passa por aqui normalmente.
      const stInicial = await statusDoUpload(uploadId);
      if (stInicial === 'parado' || stInicial === 'paused') {
        await logEntry(uploadId, 'INFO', 'Envio está parado/pausado — job ignorado.');
        // Normaliza status "zumbi" (ficou 'registering' após deleção/parada no
        // meio) para não aparecer como rodando/invisível no painel.
        await setUploadStatus(uploadId, stInicial, { current_step: '' });
        return;
      }

      const upload = await getUploadComConta(uploadId);
      const conta = upload.clinic_accounts;
      if (!conta) throw new Error(`Conta CMD do upload #${uploadId} não encontrada.`);

      if (!conta.is_enabled) {
        await setUploadStatus(uploadId, 'paused');
        await logEntry(uploadId, 'WARN', 'Automação desligada nesta conta — ligue em Configurações para iniciar.');
        return;
      }

      // GATE DE PAGAMENTO: acabou o período de teste — sem pagamento, não roda.
      // Precisa estar AQUI, e não só na rota /iniciar: a extração agenda o
      // registro sozinha após o upload, então sem isto bastaria subir uma
      // planilha para burlar o bloqueio.
      const acesso = await verificarAcessoAutomacao(conta.tenant_id);
      if (!acesso.liberado) {
        await setUploadStatus(uploadId, 'paused', { current_step: 'Pagamento pendente' });
        await logEntry(uploadId, 'WARN', acesso.mensagem);
        return;
      }

      // Janela de execução: fora dela, reagenda.
      const janela = proximaJanelaPermitida(conta);
      if (!janela.permitidoAgora) {
        const delayMs = janela.proximoHorario ? Math.max(0, janela.proximoHorario.getTime() - Date.now()) : 3_600_000;
        await setUploadStatus(uploadId, 'paused');
        await registrationQueue.add('registrar', { uploadId }, { delay: delayMs });
        await logEntry(uploadId, 'INFO', `Fora da janela. Reagendado para ${janela.proximoHorario?.toLocaleString('pt-BR') ?? '+1h'}.`);
        return;
      }

      // 1 FICHA POR TERMINAL. O cliente contrata N terminais e roda no máximo N
      // listas ao mesmo tempo — é isso que dá sentido a contratar e a escolher
      // terminal. O CMD-COLETA aceita várias sessões do mesmo login, então os N
      // rodam em paralelo mesmo compartilhando a conta (verificado em produção:
      // 2 listas cadastraram no mesmo segundo, cada lista no ritmo de quando
      // rodava sozinha).
      //
      // Existiu aqui uma trava por CONTA, posta durante o incidente dos
      // duplicados — ela serializava tudo, então o cliente pagava 3 terminais e
      // recebia 1. Naquele lote havia outras causas ativas (Finalizar que não
      // fechava o rascunho, timeout curto matando cadastro que ia concluir,
      // ACESSAR caindo no SISCAN), todas corrigidas depois: a trava levou culpa
      // que era das outras.
      //
      // Rede contra duplicidade = dedup (mesmo CNS + data + modalidade vai para
      // Pendências). O lock por LISTA impede a MESMA lista rodar 2x.
      const empresaId = upload.empresa_id ?? conta.empresa_id ?? null;
      const totalTerminais = await terminaisContratados(empresaId, conta.tenant_id);
      const chaveTerminal = empresaId ? `emp${empresaId}` : `tenant${conta.tenant_id}`;

      // Tenta o terminal ESCOLHIDO primeiro; se ele estiver ocupado, usa
      // qualquer outro livre — deixar a lista esperando com terminal vago
      // pareceria bug. O que precisa valer é o teto de N simultâneas.
      const escolhido = upload.terminal_slot;
      const ordem = [
        ...(escolhido && escolhido >= 1 && escolhido <= totalTerminais ? [escolhido] : []),
        ...Array.from({ length: totalTerminais }, (_, i) => i + 1),
      ].filter((s, i, arr) => arr.indexOf(s) === i);

      let slotUsado: number | null = null;
      let execucao: string | undefined;
      for (const slot of ordem) {
        const r = await withLock(`slot:${chaveTerminal}:${slot}`, async () => {
          // Só chega aqui se PEGOU o terminal — é o que distingue "terminal
          // ocupado" de um 'locked' vindo do lock por lista, lá dentro.
          slotUsado = slot;
          if (slot !== escolhido) await setUploadStatus(uploadId, 'registering', { terminal_slot: slot });
          return await withLock(`upload:${uploadId}`, async () => {
        const config = await getMotorConfig().catch(() => MOTOR_CONFIG_PADRAO);
        const loginTimeoutMs = config.login_timeout_segundos * 1000;
        const cadastroTimeoutMs = config.cadastro_timeout_segundos * 1000;
        const maxRondasRetry = config.max_rondas_retry;
        const automacaoSimulada = config.automacao_simulada;

        // Mede o tempo ATIVO desta sessão (exclui ociosidade entre sessões).
        const sessaoInicioMs = Date.now();
        // RETOMADA: preserva o início do registro (não reseta o tempo do
        // relatório) e CONTINUA os contadores de onde parou — não zera.
        const inicio = upload.registro_iniciado_em ?? new Date().toISOString();
        await setUploadStatus(uploadId, 'registering', { job_id: job.id ?? '', registro_iniciado_em: inicio, registro_concluido_em: null, sessao_iniciada_em: new Date().toISOString(), current_step: 'Verificando duplicidades...' });
        try {
        // ANTES de cadastrar: confere duplicados e manda-os para Pendências.
        // (Vale também quando a extração dispara o registro automaticamente.)
        const dups = await marcarDuplicados(uploadId, conta.tenant_id);
        if (dups > 0) await logEntry(uploadId, 'WARN', `${dups} duplicado(s) encontrado(s) e enviado(s) para Pendências — não serão cadastrados.`);
        // Duplicidade ENTRE empresas: o mesmo paciente/data já cadastrado por
        // outro assinante. Vai para Pendências, nao para o CMD.
        const dupsOutra = await marcarDuplicadosDeOutraEmpresa(uploadId, conta.tenant_id);
        if (dupsOutra > 0) await logEntry(uploadId, 'WARN', `⚠️ ${dupsOutra} ficha(s) já cadastrada(s) por OUTRA empresa nesta mesma data — enviada(s) para Pendências. Confira de quem é o atendimento.`);
        const pendentes = await listarPendentes(uploadId);
        if (pendentes.length === 0) {
          await setUploadStatus(uploadId, 'done', { current_step: '', registro_concluido_em: new Date().toISOString() });
          await logEntry(uploadId, 'INFO', 'Nenhum paciente pendente.');
          return 'done';
        }

        // Conta os JÁ cadastrados a partir dos registros (fonte da verdade) —
        // assim retoma de onde parou mesmo se o contador da linha foi zerado.
        const contagem = await contarStatus(uploadId);
        let registered = contagem.registered;
        let errored = contagem.errored;
        await atualizarContadores(uploadId, registered, errored); // corrige o contador na hora
        if (registered > 0 || errored > 0) {
          await logEntry(uploadId, 'INFO', `Retomando de onde parou: ${registered} cadastrado(s), ${errored} com erro. Faltam ${pendentes.length}.`);
        }

        if (automacaoSimulada) {
          await logEntry(uploadId, 'INFO', `[SIMULAÇÃO] Iniciando cadastro de ${pendentes.length} paciente(s) (demonstração — cadastro real depende do motor + conta gov.br ativa).`);
          for (const p of pendentes) {
            if (await pausouOuParou(uploadId)) { await logEntry(uploadId, 'WARN', 'Interrompido pelo usuário.'); const real = await statusDoUpload(uploadId); await setUploadStatus(uploadId, real === 'paused' ? 'paused' : 'parado', { current_step: '' }); return 'parado'; }
            await setUploadStatus(uploadId, 'registering', { current_step: `Cadastrando ${p.nome || 'paciente'}...` });
            await sleep(700 + Math.floor(Math.random() * 500));
            if (Math.random() > 0.08) {
              await marcarPaciente(p.id, 'registered');
              await registrarExecucao({ tenantId: conta.tenant_id, empresaId: conta.empresa_id, clinicAccountId: conta.id, uploadId, patientId: p.id });
              registered++;
              await logEntry(uploadId, 'INFO', `✓ ${p.nome || p.cns} cadastrado no CMD-COLETA.`);
            } else {
              await marcarPaciente(p.id, 'error', 'O site do CMD-COLETA demorou demais para responder nesta etapa.');
              errored++;
              await logEntry(uploadId, 'WARN', `⚠ ${p.nome || p.cns} falhou — vai para Pendências.`);
            }
            await atualizarContadores(uploadId, registered, errored);
          }
        } else {
          // Automação REAL (Playwright). Cadastro por paciente ainda em port.
          await logEntry(uploadId, 'INFO', `Logando no CMD-COLETA como ${conta.cmd_username}...`);
          // ECONOMIA DE EGRESS (Supabase): o robô emite dezenas de passos por
          // paciente; gravar todos = MUITAS escritas. Estrangula para no máximo
          // 1 escrita a cada ~2,5s (só quando o texto muda). O UI continua fluido.
          let ultimoStepMs = 0;
          let ultimoStepTxt = '';
          const onStepThrottled = (d: string) => {
            if (d === ultimoStepTxt) return;
            const agora = Date.now();
            if (agora - ultimoStepMs < 2500) return;
            ultimoStepMs = agora;
            ultimoStepTxt = d;
            void setUploadStatus(uploadId, 'registering', { current_step: d });
          };
          const automator = new WebAutomator({
            username: conta.cmd_username,
            password: decrypt(conta.cmd_password_encrypted),
            mfaSecret: decrypt(conta.mfa_secret_encrypted),
            uploadId,
            onStep: onStepThrottled,
            // Corta o login no meio se o usuário parou/pausou/excluiu (sem fantasma).
            abortou: () => pausouOuParou(uploadId),
            // CID por idade (controles): 0–8 anos vs 9+ (fallback H53 dentro do motor).
            cidOci0a8: conta.cid_oci_0_8,
            cid9Mais: conta.cid_9_mais,
            // Perfil interno do CMD (so as contas que precisam o tem gravado).
            perfilCmd: conta.cmd_perfil ?? undefined,
            // Estabelecimento esperado. Sem valor configurado, o historico da
            // propria conta trava a unidade (e para a lista se a conta ja
            // lancou em mais de uma).
            estabelecimentoCmd: conta.cmd_estabelecimento ?? undefined,
            estabelecimentosJaUsados: await estabelecimentosUsados(conta.id),
          });
          let precisaRetomar = false; // travou → pausa, alerta, retoma em 30s
          let abortado = false; // usuário parou/excluiu durante o login → para limpo
          let bloqueado = false; // parar e avisar (IP recusado, 2FA velho, unidade errada)
          // Motivo mostrado no painel. Sem isto, qualquer pausa aparecia como
          // "Portal do governo bloqueou o acesso" — que e so UM dos motivos e
          // manda procurar o problema no lugar errado.
          let motivoPausa = 'Portal do governo bloqueou o acesso do nosso servidor';
          try {
            await automator.start();
            try {
              await comTimeout(automator.login(), loginTimeoutMs, 'login');
            } catch (e) {
              if (e instanceof LoginAbortadoError) {
                await logEntry(uploadId, 'WARN', 'Login interrompido — envio parado/excluído pelo usuário.');
                abortado = true;
              } else if (e instanceof EstabelecimentoErradoError) {
                // Lancar no estabelecimento errado e pior que nao lancar: o
                // contato passa a pertencer a outra clinica, e desfazer e
                // manual, ficha por ficha.
                await logEntry(uploadId, 'ERROR', `⛔ ${(e as Error).message} Lista pausada.`);
                await connection.set(`ctrl:pause:${uploadId}`, '1', 'EX', 86400).catch(() => {});
                abortado = true;
                bloqueado = true;
                motivoPausa = 'Unidade errada no CMD — nenhuma ficha foi cadastrada';
              } else if (e instanceof MfaRecusadoError) {
                // Chave de 2 etapas velha: cada tentativa queima ~6 min e
                // termina igual. Para a lista e deixa o motivo no log, senao
                // o watchdog reenfileira para sempre sem ninguem perceber.
                await logEntry(uploadId, 'ERROR', `⛔ ${(e as Error).message} Lista pausada.`);
                await connection.set(`ctrl:pause:${uploadId}`, '1', 'EX', 86400).catch(() => {});
                abortado = true;
                bloqueado = true;
                motivoPausa = 'Código de 2 etapas recusado — a chave 2FA desta conta precisa ser atualizada';
              } else if (e instanceof SemAcessoCmdError) {
                // Perfil da conta nao existe/nao vale no CMD. Nenhuma ficha
                // sobe assim, e o laco de login queimaria o terminal do
                // cliente para sempre. Para e diz exatamente o que fazer.
                await logEntry(uploadId, 'ERROR', `⛔ ${(e as Error).message} Lista pausada.`);
                await connection.set(`ctrl:pause:${uploadId}`, '1', 'EX', 86400).catch(() => {});
                abortado = true;
                bloqueado = true;
                motivoPausa = 'O CMD não reconhece um perfil desta conta — é preciso cadastrar/reativar o perfil no portal';
              } else if (e instanceof PortalBloqueadoError) {
                // Sem acesso ao portal nada anda: insistir a cada 30s so acumula
                // tentativa e esconde a causa. Pausa de verdade (flag no Redis,
                // senao o watchdog reenfileira) e deixa o motivo no log.
                await logEntry(uploadId, 'ERROR', `⛔ ${(e as Error).message} Lista pausada — repetir não resolve.`);
                await connection.set(`ctrl:pause:${uploadId}`, '1', 'EX', 86400).catch(() => {});
                abortado = true;
                bloqueado = true;
              } else {
                await logEntry(uploadId, 'WARN', `⚠ Automação ${(e as Error).message} no login. Pausando e retomando em 30s de onde parou (${registered} já cadastrado(s)).`);
                precisaRetomar = true;
              }
            }

            for (const p of pendentes) {
              if (abortado || precisaRetomar) break;
              if (await pausouOuParou(uploadId)) { await logEntry(uploadId, 'WARN', 'Interrompido pelo usuário.'); const real = await statusDoUpload(uploadId); await setUploadStatus(uploadId, real === 'paused' ? 'paused' : 'parado', { current_step: '' }); return 'parado'; }
              const pd: PatientData = {
                cns: p.cns,
                nome: p.nome,
                dataNascimento: p.data_nascimento ? new Date(p.data_nascimento) : null,
                dataAtendimento: p.data_atendimento ? new Date(p.data_atendimento) : null,
                // CID da ficha; se vazio, usa o CID padrão configurado na conta.
                cid10Codigo: (p.cid10_codigo && p.cid10_codigo.trim()) ? p.cid10_codigo : (conta.cid_padrao || ''),
                medicoNome: p.medico_nome,
                overrides: p.automation_overrides ?? {},
                // Modalidade: 'catarata' (FACO) ou 'oci' (padrão).
                modalidade: p.modalidade === 'catarata' ? 'catarata' : 'oci',
              };
              // DEDUP: se este CNS+data já foi cadastrado nesta conta (outra
              // lista/retomada), NÃO cadastra de novo — manda para Pendências
              // como duplicado, para tratamento manual (envio manual).
              // Dedup considera a MODALIDADE: catarata só é duplicada se mesma
              // data (mesmo olho/dia) — olhos em dias diferentes sobem normal.
              // FORÇAR: o operador mandou cadastrar ignorando a duplicidade.
              // Pula as três checagens (nosso banco + busca no CMD).
              const forcado = (p as { forcar_cadastro?: boolean }).forcar_cadastro === true;
              if (forcado) await logEntry(uploadId, 'WARN', `${p.nome || p.cns}: cadastro FORÇADO pelo operador — ignorando a checagem de duplicidade.`);

              if (!forcado && await jaCadastrado(conta.id, p.cns, p.data_atendimento, p.id, pd.modalidade)) {
                await marcarPaciente(p.id, 'needs_review', 'Cadastro duplicado — mesmo CNS já cadastrado nesta data de atendimento (mesma modalidade).');
                await logEntry(uploadId, 'WARN', `${p.nome || p.cns}: duplicado (mesmo CNS+data+modalidade) — enviado para Pendências.`);
                await atualizarContadores(uploadId, registered, errored);
                continue;
              }
              // VERIFICAÇÃO NA FONTE (CMD): pesquisa o CNS no próprio CMD-COLETA
              // antes de cadastrar. Pega duplicidade que o nosso banco não sabe
              // (retry que salvou, lista excluída, cadastro manual). OCI: já ter
              // 1 contato basta p/ pular; Catarata: até 2 (os dois olhos).
              const limiteCmd = pd.modalidade === 'catarata' ? 2 : 1;
              const nCmdAntes = forcado ? -1 : await comTimeout(automator.contarContatosNoCmd(pd.cns), 40_000, 'busca-cmd').catch(() => -1);
              if (!forcado && nCmdAntes >= limiteCmd) {
                await marcarPaciente(p.id, 'needs_review', `Já cadastrado no CMD-COLETA (${nCmdAntes} contato[s]) — não recadastrado para evitar duplicidade.`);
                await logEntry(uploadId, 'WARN', `${p.nome || p.cns}: ${nCmdAntes} contato(s) já no CMD (limite ${limiteCmd}) — pulado (anti-duplicidade).`);
                await atualizarContadores(uploadId, registered, errored);
                continue;
              }
              let r: { ok: boolean; erro?: string };
              try {
                r = await comTimeout(cadastrarComRetry(automator, pd, uploadId, nCmdAntes), cadastroTimeoutMs, 'cadastro');
              } catch (e) {
                if (e instanceof PortalBloqueadoError) {
                  // O portal barrou no relogin, no meio do lote: mesma conduta
                  // do bloqueio no login — pausa de verdade e motivo no log.
                  await logEntry(uploadId, 'ERROR', `⛔ ${(e as Error).message} Lista pausada — repetir não resolve.`);
                  await connection.set(`ctrl:pause:${uploadId}`, '1', 'EX', 86400).catch(() => {});
                  abortado = true;
                  bloqueado = true;
                  break;
                }
                // Esse paciente TRAVOU. Recupera a sessão p/ os próximos e o
                // manda para Pendências (não congela o lote inteiro).
                // DEBUG: fotografa a tela travada ANTES de recuperar (ex.: erro
                // no Salvar/Finalizar) — o timeout do worker não passa pelo
                // capturarDebug do cadastrarComRetry.
                await automator.capturarDebug(`timeout_${p.nome || p.cns}`).catch(() => {});
                await logEntry(uploadId, 'WARN', `⚠ ${p.nome || p.cns} ${(e as Error).message}. Recuperando a sessão e seguindo.`);
                await comTimeout(automator.recuperarParaContatos(), 30_000, 'recuperar').catch(() => { precisaRetomar = true; });
                r = { ok: false, erro: `Cadastro travou: ${(e as Error).message}` };
              }
              if (r.ok) {
                // A automação preenche pd.dataNascimento com a data do CADSUS
                // (a planilha quase nunca traz). É a ÚNICA chance de guardar a
                // idade — depois daqui o dado se perde. Alimenta o analítico
                // por faixa etária (0-8 x 9+) na tela de Fichas.
                const idade = calcularIdade(pd.dataNascimento, pd.dataAtendimento);
                await marcarPaciente(p.id, 'registered', '', {
                  data_nascimento: pd.dataNascimento ? pd.dataNascimento.toISOString().slice(0, 10) : null,
                  idade_no_atendimento: idade,
                  profissional_cmd: automator.ultimoProfissional,
                  estabelecimento_cmd: automator.ultimoEstabelecimento,
                });
                await registrarExecucao({ tenantId: conta.tenant_id, empresaId: conta.empresa_id, clinicAccountId: conta.id, uploadId, patientId: p.id });
                registered++;
                await logEntry(uploadId, 'INFO', `✓ ${p.nome || p.cns} cadastrado no CMD-COLETA.`);
                // VALIDAÇÃO da busca anti-duplicidade: acabou de cadastrar → a
                // busca no CMD DEVE achar agora (>=1). Loga p/ confirmar o seletor.
                // So quando a busca esta LIGADA (DEDUP_CMD=1). Desligada ela
                // devolve -1 de imediato, e a linha aparecia em TODA ficha
                // dizendo "retornou -1 (esperado >=1)" — o cliente lia isso
                // como falha a cada cadastro bem-sucedido.
                if (process.env.DEDUP_CMD === '1') {
                  const conf = await automator.contarContatosNoCmd(pd.cns).catch(() => -1);
                  await logEntry(uploadId, 'INFO', `[VALIDA DEDUP] ${p.nome || p.cns}: busca no CMD após cadastrar retornou ${conf} (esperado >=1).`);
                }
              } else {
                await marcarPaciente(p.id, 'error', (r.erro || 'erro').slice(0, 240));
                errored++;
                await logEntry(uploadId, 'WARN', `⚠ ${p.nome || p.cns}: ${(r.erro || '').slice(0, 160)} — foi para Pendências.`);
              }
              await atualizarContadores(uploadId, registered, errored);
            }
          } catch (fatal) {
            // Erro fatal inesperado (navegador caiu, etc.) → retoma em 30s.
            await logEntry(uploadId, 'WARN', `⚠ Automação travou (${(fatal as Error).message.slice(0, 120)}). Retomando em 30s de onde parou (${registered} cadastrado(s)).`);
            precisaRetomar = true;
          } finally {
            // close() pode PENDURAR se a página crashou — com teto para não
            // segurar o worker (e não deixar o navegador preso/vazando).
            await comTimeout(automator.close(), 30_000, 'close').catch(() => {});
          }

          if (bloqueado) {
            // Mantem o motivo visivel no painel, em vez do passo vazio.
            await setUploadStatus(uploadId, 'paused', { current_step: motivoPausa });
            return 'parado';
          }

          if (abortado) {
            // Parada/exclusão no meio do login: normaliza o status e ENCERRA
            // (não reenfileira) — nada de fantasma rodando.
            const real = await statusDoUpload(uploadId);
            await setUploadStatus(uploadId, real === 'paused' ? 'paused' : 'parado', { current_step: '' });
            return 'parado';
          }

          if (precisaRetomar) {
            // FREIO CONTRA RAJADA DE LOGIN.
            //
            // Este retry nao tinha limite. Quando a falha era no LOGIN, cada
            // volta abria uma sessao NOVA no portal a cada 30s — e foi assim
            // que uma lista sozinha disparou ~12 logins em 25 min e fez o
            // firewall marcar nosso acesso como robo. O estrago nao fica na
            // lista: depois disso NENHUMA conta conseguia entrar, porque a
            // reputacao e do IP de saida, que e o mesmo para todos os clientes.
            //
            // Entao: so conta como "sem progresso" a volta que nao cadastrou
            // nem errou nenhuma ficha (ou seja, nem chegou a trabalhar). Cinco
            // dessas seguidas e a lista para e explica. Qualquer progresso
            // zera o contador; ele tambem expira sozinho em 30 min, para uma
            // retomada manual mais tarde comecar do zero.
            const chaveFalhas = `falhas:login:${uploadId}`;
            let falhas = 0;
            if (registered === 0 && errored === 0) {
              falhas = await connection.incr(chaveFalhas).catch(() => 0);
              await connection.expire(chaveFalhas, 1800).catch(() => {});
            } else {
              await connection.del(chaveFalhas).catch(() => {});
            }

            if (falhas >= 5) {
              await connection.del(chaveFalhas).catch(() => {});
              await logEntry(
                uploadId,
                'ERROR',
                '⛔ A lista tentou entrar no portal 5 vezes seguidas sem conseguir, e nenhuma ficha subiu. ' +
                  'Pausei em vez de continuar tentando: repetir login em sequência faz o firewall do portal ' +
                  'marcar nosso acesso como robô, e aí nem as outras listas conseguem entrar. ' +
                  'Espere um pouco e aperte play — nada foi perdido.',
              );
              await connection.set(`ctrl:pause:${uploadId}`, '1', 'EX', 86400).catch(() => {});
              await setUploadStatus(uploadId, 'paused', {
                current_step: 'Pausada — não foi possível entrar no portal após 5 tentativas',
              });
              return 'parado';
            }

            // PAUSA + ALERTA + 30s + CONTINUA de onde parou (contadores e tempo
            // preservados; só os pacientes pendentes serão processados).
            await setUploadStatus(uploadId, 'registering', { current_step: 'Travou — retomando em 30s de onde parou…' });
            await registrationQueue.add('registrar', { uploadId }, { delay: 30_000 });
            return 'retomando';
          }
        }

        // RETRY até 100%: ao terminar, se sobraram erros, refaz numa rodada
        // extra (novo login + só os que erraram). Limitado a maxRondasRetry
        // para não repetir eternamente erros de dado (CID/nascimento ausente).
        const cont = await contarStatus(uploadId);
        await atualizarContadores(uploadId, cont.registered, cont.errored);
        if (cont.errored > 0 && (upload.retry_rounds ?? 0) < maxRondasRetry && !(await pausouOuParou(uploadId))) {
          const reset = await reenfileirarErros(uploadId);
          if (reset > 0) {
            const ronda = (upload.retry_rounds ?? 0) + 1;
            await setUploadStatus(uploadId, 'registering', { current_step: `Refazendo ${reset} ficha(s) com erro para chegar a 100%…`, retry_rounds: ronda });
            await registrationQueue.add('registrar', { uploadId }, { delay: 3000 });
            await logEntry(uploadId, 'INFO', `Rodada extra ${ronda}/${maxRondasRetry}: refazendo ${reset} que deram erro.`);
            return 'refazendo';
          }
        }

        // Ficha reenviada das Pendencias DEPOIS que a passada comecou nao estava
        // na lista lida no inicio. Marcar 'done' com ela pendente a prendia para
        // sempre: nada mais reenfileira um envio concluido.
        const sobraram = await pendentesRestantes(uploadId);
        if (sobraram > 0 && !(await pausouOuParou(uploadId))) {
          await setUploadStatus(uploadId, 'registering', { current_step: `Cadastrando ${sobraram} ficha(s) reenviada(s)…` });
          await registrationQueue.add('registrar', { uploadId }, { delay: 3000 });
          await logEntry(uploadId, 'INFO', `${sobraram} ficha(s) reenviada(s) durante a execução — cadastrando agora.`);
          return 'refazendo';
        }

        await setUploadStatus(uploadId, 'done', { current_step: '', registro_concluido_em: new Date().toISOString() });
        await logEntry(uploadId, 'INFO', `Concluído: ${cont.registered} cadastrado(s)${cont.errored ? `, ${cont.errored} com erro (após ${upload.retry_rounds ?? 0} rodada(s) extra)` : ' — 100% ✓'}.`);
        return 'done';
        } finally {
          // Acumula o tempo ativo desta sessão (em qualquer saída: done/parado/
          // retomando/erro) e zera o marcador de sessão.
          await acrescentarTempoAtivo(uploadId, (Date.now() - sessaoInicioMs) / 1000);
        }
          });
        });
        if (slotUsado !== null) { execucao = r as string; break; } // pegou terminal
      }

      if (slotUsado === null) {
        // Todos os N terminais contratados estão ocupados — espera a vez. Vai p/
        // 'extracted' (o watchdog trata esse status) e re-agenda com jobId fixo
        // (dedupe: não empilha). Se esse re-enqueue for engolido pelo BullMQ
        // (corrida do jobId ativo) e a lista orfanar, o WATCHDOG re-adiciona a
        // cada 30s e recupera.
        // ESTA MESMA lista ja esta rodando noutro job (o usuario clicou em
        // retomar com ela em execucao, ou o watchdog reenfileirou). Quem segura
        // o terminal e ela propria: escrever "Na fila" aqui apagava o estado
        // real, a lista aparecia como OCIOSA no painel mesmo cadastrando, e
        // quem clicou achava que o botao nao fez nada. Sai quieto.
        if (await lockAtivo(`upload:${uploadId}`)) return;

        const st = await statusDoUpload(uploadId);
        if (st !== 'paused' && st !== 'parado') {
          await setUploadStatus(uploadId, 'extracted', {
            current_step: `Na fila — os ${totalTerminais} terminal(is) contratado(s) estão ocupados…`,
          });
        }
        await registrationQueue.add('registrar', { uploadId }, { delay: 30_000, jobId: `wait-conta-${uploadId}`, removeOnComplete: true, removeOnFail: true });
        return;
      }

      if (execucao === 'locked') {
        // ESTA MESMA lista já está sendo processada por outro job (duplicado) —
        // não é falta de terminal. Re-agenda para daqui a pouco.
        const st = await statusDoUpload(uploadId);
        if (st !== 'paused' && st !== 'parado') {
          await setUploadStatus(uploadId, 'extracted', { current_step: 'Na fila — retomando em instantes…' });
        }
        await registrationQueue.add('registrar', { uploadId }, { delay: 30_000, jobId: `wait-conta-${uploadId}`, removeOnComplete: true, removeOnFail: true });
        return;
      }
      if (execucao === 'done') {
        await verificationQueue.add('verificar', { uploadId }, { delay: 10_000 });
      }
    },
    { connection: bullConnection, concurrency: env.REGISTRATION_CONCURRENCY, lockDuration: 120_000 },
  );

  worker.on('failed', (job, err) => {
    const id = job?.data.uploadId;
    if (id) void setUploadStatus(id, 'registration_failed', { current_step: '' });
    console.error(`[registration] upload #${id} falhou:`, err.message);
  });

  return worker;
}

/**
 * Cadastra um paciente com a estratégia de resiliência do sistema antigo
 * (intake/tasks.py): 3 tentativas com recuperação de página crescente.
 *  1ª: tenta direto.
 *  - ProfessionalNotFoundError → erro de DADOS (médico não existe), não adianta
 *    repetir; só recupera a página e desiste.
 *  2ª: erro de UI/timing → volta para 'Contatos Assistenciais' e tenta de novo.
 *  3ª: persistiu → desloga/loga de novo (sessão degradada) e tenta a última vez.
 * Sem essa recuperação entre pacientes, um único erro deixa a página presa no
 * formulário e TODOS os próximos falham no primeiro clique (cascata).
 */
async function cadastrarComRetry(automator: WebAutomator, pd: PatientData, uploadId: number, nCmdAntes: number): Promise<{ ok: boolean; erro?: string }> {
  const quem = pd.nome || pd.cns;
  // GUARDA ANTI-DUPLICIDADE: antes de re-tentar, confere se a tentativa anterior
  // JÁ criou o contato no CMD (o Salvar/Finalizar pode ter salvo mesmo com a
  // confirmação estourando o tempo). Se apareceu contato novo, NÃO recadastra —
  // essa era a causa principal de duplicidade (retry após "falso-negativo").
  const jaSubiuNoCmd = async (): Promise<boolean> => {
    if (nCmdAntes < 0) return false; // não sabíamos o antes → não arrisca
    const n = await automator.contarContatosNoCmd(pd.cns).catch(() => -1);
    if (n >= 0 && n > nCmdAntes) {
      await logEntry(uploadId, 'INFO', `${quem}: já apareceu no CMD (${n} contato[s]) — a tentativa anterior salvou; não recadastra.`);
      return true;
    }
    return false;
  };
  // 1ª tentativa
  try {
    await automator.incluirContato(pd);
    return { ok: true };
  } catch (e) {
    // DEBUG: fotografa a tela no 1º erro para vermos qual campo travou.
    await automator.capturarDebug(quem).catch(() => {});
    if (e instanceof ProfessionalNotFoundError) {
      await automator.recuperarParaContatos();
      return { ok: false, erro: (e as Error).message };
    }
    await logEntry(uploadId, 'WARN', `${quem}: ${(e as Error).message.slice(0, 110)} — voltando à lista e tentando de novo (2ª).`);
  }
  // 2ª tentativa: recupera a página; se a 1ª já salvou, para aqui (não duplica).
  await automator.recuperarParaContatos();
  if (await jaSubiuNoCmd()) return { ok: true };
  try {
    await automator.incluirContato(pd);
    await logEntry(uploadId, 'INFO', `${quem}: ok na 2ª tentativa.`);
    return { ok: true };
  } catch (e) {
    await logEntry(uploadId, 'WARN', `${quem}: persistiu (${(e as Error).message.slice(0, 80)}) — sessão nova (relogin), 3ª tentativa.`);
  }
  // 3ª tentativa: relogin e última tentativa (conferindo o CMD antes de cada uma).
  if (await jaSubiuNoCmd()) return { ok: true };
  try {
    await automator.relogar();
    if (await jaSubiuNoCmd()) return { ok: true };
    await automator.incluirContato(pd);
    await logEntry(uploadId, 'INFO', `${quem}: ok na 3ª tentativa (sessão nova).`);
    return { ok: true };
  } catch (e) {
    // Bloqueio do portal no relogin não é erro desta ficha: sobe para a lista
    // pausar, em vez de cada ficha seguinte tentar (e relogar) de novo.
    if (e instanceof PortalBloqueadoError) throw e;
    await automator.recuperarParaContatos();
    return { ok: false, erro: (e as Error).message };
  }
}

/** Detecta se o usuário pausou/parou o envio. Checa PRIMEIRO as flags no Redis
 * (ctrl:pause / ctrl:stop) — elas NÃO são sobrescritas pelo onStep (que grava
 * status='registering' a cada passo), então a pausa/parada manual é sempre
 * respeitada. Depois cai no status do banco (parado por exclusão etc.). */
async function pausouOuParou(uploadId: number): Promise<boolean> {
  try {
    const [pause, stop] = await Promise.all([
      connection.exists(`ctrl:pause:${uploadId}`),
      connection.exists(`ctrl:stop:${uploadId}`),
    ]);
    if (pause || stop) return true;
  } catch { /* Redis fora → cai no status do banco */ }
  const st = await statusDoUpload(uploadId);
  return st === 'paused' || st === 'parado';
}
