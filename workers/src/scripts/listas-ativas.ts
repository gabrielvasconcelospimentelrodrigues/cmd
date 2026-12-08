import 'dotenv/config';
import { connection } from '../lib/redis';

/**
 * Diz se ALGUMA lista esta sendo cadastrada neste instante.
 *
 * Existe por causa de um estrago real: publicar reiniciando o processo no meio
 * de uma execucao faz o BullMQ marcar o job como "stalled" e, na segunda vez,
 * FALHAR a lista. O cliente ve a automacao morrer sem explicacao. Entao o
 * script de publicacao consulta isto antes de reiniciar.
 *
 * Fonte da verdade: o lock `lock:upload:{id}`, que so existe enquanto um worker
 * esta de fato processando (TTL 90s renovado a cada 30s).
 *
 * Saida: codigo 1 se ha lista ativa (imprime os ids), 0 se esta livre.
 */
async function main(): Promise<void> {
  const chaves: string[] = [];
  let cursor = '0';
  do {
    const [prox, achadas] = await connection.scan(cursor, 'MATCH', 'lock:upload:*', 'COUNT', 500);
    cursor = prox;
    chaves.push(...achadas);
  } while (cursor !== '0');

  const ids = chaves.map((k) => k.replace('lock:upload:', '')).sort();
  if (ids.length) {
    console.log(`ATIVAS=${ids.join(',')}`);
  } else {
    console.log('ATIVAS=');
  }
  await connection.quit().catch(() => {});
  process.exit(ids.length ? 1 : 0);
}

void main();
