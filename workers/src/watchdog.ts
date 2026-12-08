import { supabaseAdmin } from './lib/supabase';
import { connection } from './lib/redis';
import { registrationQueue, verificationQueue } from './queues';
import { logEntry } from './lib/repo';
import { getMotorConfig } from './lib/motor-config';
import { matarNavegadoresOrfaos } from './lib/reaper';

let ultimoRun = 0;

/**
 * Recupera uploads travados em 'registering' (ex.: restart do container no
 * meio de uma execução) reenfileirando-os. Porta de
 * cmdsaas/celery.py:_recuperar_uploads_travados + watchdog_uploads_travados.
 *
 * Rodamos de forma dinâmica conforme configurado no banco.
 */
export async function recuperarUploadsTravados(forcar = false): Promise<void> {
  try {
    // FAXINEIRO CONTÍNUO (a cada 30s): mata navegadores que perderam o dono
    // (reparentados ao init). Auto-cura o vazamento de Chromium sem ninguém
    // precisar entrar na VPS — nunca toca num navegador ativo (esse tem o
    // worker como pai). Best-effort, não deixa exceção derrubar o watchdog.
    await matarNavegadoresOrfaos().catch(() => {});

    // ANTI-ÓRFÃ (roda SEMPRE, a cada 30s — fora do gate de 5 min): listas presas
    // em 'extracted' "na fila" precisam de um job de espera. O re-enqueue usa
    // jobId FIXO (wait-conta-N): se já existe um job, o BullMQ ignora (não
    // empilha); se o job foi perdido (órfã), re-adiciona e recupera.
    //
    // Casa pelo TEXTO de propósito — não por status. 'extracted' também é o
    // estado de quem está esperando o delay de início configurado, e essas têm
    // um job agendado: re-enfileirar aqui furaria o delay. O texto delas é
    // "Aguardando cadastro (N prontos)…", que não bate com nenhum destes.
    // ("aguardando a conta" é o texto ANTIGO, de quando havia fila por conta —
    // mantido para recuperar listas gravadas antes desta versão.)
    const { data: aguardando } = await supabaseAdmin
      .from('uploads')
      .select('id')
      .eq('status', 'extracted')
      .is('deleted_at', null)
      .or('current_step.ilike.%Na fila%,current_step.ilike.%aguardando a conta%');
    for (const up of (aguardando ?? [])) {
      await registrationQueue.add('registrar', { uploadId: up.id }, { delay: 3_000, jobId: `wait-conta-${up.id}`, removeOnComplete: true, removeOnFail: true }).catch(() => {});
    }

    const config = await getMotorConfig().catch(() => ({ watchdog_interval_minutos: 5 }));
    const agora = Date.now();
    if (!forcar && (agora - ultimoRun < config.watchdog_interval_minutos * 60_000)) {
      return;
    }
    ultimoRun = agora;

    const { data: travados, error } = await supabaseAdmin
      .from('uploads')
      .select('id, status, clinic_account_id')
      // 'registration_failed' tambem: a fila derruba o job por "stalled" sempre
      // que o processo morre com ele ativo (todo restart/deploy). A lista ficava
      // nesse estado para SEMPRE, porque nada reenfileira um envio falhado — e
      // para o cliente parecia que o sistema simplesmente nao subia mais nada.
      .in('status', ['registering', 'registration_failed'])
      .is('deleted_at', null);

    if (error) {
      console.error('[watchdog] erro ao buscar travados:', error.message);
      return;
    }
    if (!travados?.length) return;

    let recuperados = 0;
    for (const up of travados) {
      // Se o lock DESTA lista está ativo, um worker está REALMENTE processando
      // ela agora (registro longo é normal: centenas de pacientes × ~30s).
      // Só recupera quando o lock NÃO existe = ninguém processando (worker morreu).
      // O lock é crash-resiliente (TTL 90s renovado), então expira logo se cair.
      const lockAtivo = await connection.exists(`lock:upload:${up.id}`);
      if (lockAtivo) continue;
      recuperados++;

      // Sessão morreu sem rodar o finally (crash/restart) → limpa o marcador de
      // sessão para o tempo do relatório não inflar com a ociosidade. O tempo
      // ativo já acumulado fica preservado; a nova sessão recomeça a contar.
      await supabaseAdmin.from('uploads').update({ sessao_iniciada_em: null }).eq('id', up.id);

      const { count: pendentes } = await supabaseAdmin
        .from('patient_records')
        .select('id', { head: true, count: 'exact' })
        .eq('upload_id', up.id)
        .eq('status', 'pending_registration');

      if ((pendentes ?? 0) === 0) {
        await verificationQueue.add('verificar', { uploadId: up.id }, { delay: 5_000 });
        await logEntry(up.id, 'WARN', '[RECUPERAÇÃO] Travado em registering sem pendentes — reenfileirado p/ verificação.');
      } else {
        // Volta para 'registering' antes de reenfileirar: senao o painel segue
        // mostrando a lista como falhada enquanto ela ja esta cadastrando.
        if (up.status === 'registration_failed') {
          await supabaseAdmin.from('uploads').update({ status: 'registering' }).eq('id', up.id);
        }
        await registrationQueue.add('registrar', { uploadId: up.id }, { delay: 5_000 });
        await logEntry(up.id, 'WARN', `[RECUPERAÇÃO] Travado em ${up.status} (${pendentes} pendentes) — reenfileirado p/ registro.`);
      }
    }
    // Conta o que foi REALMENTE reenfileirado. Antes imprimia travados.length,
    // o total da BUSCA: com uma lista rodando normalmente (lock ativo, pulada)
    // o log dizia "1 upload recuperado" a cada passada, e parecia que o motor
    // estava reenfileirando em laco. Perseguir esse fantasma custou tempo.
    if (recuperados) console.warn(`[watchdog] ${recuperados} upload(s) travado(s) recuperado(s).`);
  } catch (err) {
    console.error('[watchdog] erro fatal:', err);
  }
}

let timer: NodeJS.Timeout | null = null;

export function startWatchdog(): void {
  // PASSADAS DE BOOT (forcadas, furando o intervalo dinamico).
  //
  // Aos 10s nao basta: quando o processo morre com um job ativo (todo
  // restart/deploy), o lock:upload:{id} da execucao morta ainda esta vivo
  // (TTL 90s) e o laco abaixo PULA a lista — e dai o vigia voltava a esperar
  // watchdog_interval_minutos para tentar de novo. A lista ficava parada esse
  // tempo todo sem ninguem perceber. As passadas de 100s e 180s caem DEPOIS do
  // lock expirar, entao todo reinicio se recupera sozinho em ~2 minutos.
  for (const atraso of [10_000, 100_000, 180_000]) {
    setTimeout(() => void recuperarUploadsTravados(true), atraso);
  }
  // Roda uma checagem rápida a cada 30 segundos para verificar se passou o intervalo dinâmico
  timer = setInterval(() => void recuperarUploadsTravados(), 30_000);
}

export function stopWatchdog(): void {
  if (timer) clearInterval(timer);
}
