import { Client } from 'pg';
import * as fs from 'fs';
import * as path from 'path';
import * as dotenv from 'dotenv';

dotenv.config({ path: path.join(__dirname, '../../.env') });

async function run() {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    console.error('DATABASE_URL nao esta definida no .env');
    process.exit(1);
  }

  const client = new Client({ connectionString: dbUrl });
  try {
    await client.connect();
    console.log('Conectado ao Postgres.');

    const sqlPath = path.join(__dirname, '../../sql/028_rls_faturas_membros.sql');
    const sql = fs.readFileSync(sqlPath, 'utf8');
    await client.query(sql);
    console.log('Migracao 028 aplicada.');

    const { rows } = await client.query(
      `select tablename, rowsecurity
         from pg_tables
        where schemaname = 'public'
          and tablename in ('faturas','tenant_members','uploads','patient_records','tenants')
        order by tablename`,
    );
    console.log('\nRLS por tabela:');
    for (const r of rows) {
      console.log(`  ${r.rowsecurity ? 'LIGADA ' : 'DESLIGADA'}  ${r.tablename}`);
    }

    const pol = await client.query(
      `select tablename, count(*)::int as politicas
         from pg_policies
        where schemaname = 'public'
          and tablename in ('faturas','tenant_members')
        group by tablename`,
    );
    console.log('\nPoliticas nas duas tabelas:', pol.rows.length === 0 ? 'nenhuma (nega tudo para a chave publica)' : pol.rows);
  } catch (error) {
    console.error('Erro ao aplicar a migracao:', error);
    process.exit(1);
  } finally {
    await client.end();
  }
}

void run();
