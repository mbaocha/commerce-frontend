import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';

const release = new URL('../migrations/release/', import.meta.url);
const read = path => readFileSync(new URL(path, release), 'utf8');
const sha256 = value => createHash('sha256').update(value).digest('hex');
const ledger = 'commerce_migrations.__drizzle_migrations';
const role = 'dcart_app';
const publicationOwner = 'dcart_publication_owner';

function loadRelease() {
  const journal = JSON.parse(read('meta/_journal.json'));
  if (journal.dialect !== 'postgresql' || journal.version !== '7' || journal.entries.length < 2) {
    throw new Error('Invalid Commerce release journal');
  }
  const migrations = [];
  const tags = new Set();
  for (const entry of journal.entries) {
    if (entry.idx !== migrations.length || !Number.isSafeInteger(entry.when)
      || entry.when <= (migrations.at(-1)?.when ?? 0) || !/^\d{4}_[a-z][a-z0-9_]*$/.test(entry.tag)
      || tags.has(entry.tag)) {
      throw new Error('Migration tags and timestamps must be unique and ordered');
    }
    const sql = read(entry.tag + '.sql');
    if (!sql.trim()) {
      throw new Error('Release SQL must be nonempty: ' + entry.tag);
    }
    tags.add(entry.tag);
    migrations.push({ ...entry, sql, hash: sha256(sql) });
  }
  return migrations;
}

function connectionSettings() {
  const { PGHOST: host, PGPORT: port, PGDATABASE: database, PGUSER: user } = process.env;
  if (!host || !/^\d+$/.test(port ?? '') || !/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(database ?? '')
    || !/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(user ?? '')) {
    throw new Error('Set PGHOST, PGPORT, PGDATABASE and PGUSER explicitly');
  }
  return { host, port: Number(port), database, user };
}

async function schemaFingerprint(client, settings) {
  const { rows: [{ snapshot }] } = await client.query('SELECT pg_export_snapshot() AS snapshot');
  const dump = execFileSync('pg_dump', [
    '--host', settings.host, '--port', String(settings.port), '--username', settings.user,
    '--dbname', settings.database, '--schema-only', '--schema=public', '--no-owner', '--no-privileges',
    '--no-password', '--snapshot', snapshot, '--lock-wait-timeout=5s',
  ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const normalized = dump.split('\n').filter(line =>
    !/^-- Dumped (from database|by pg_dump) version/.test(line)
    && !/^\\(?:un)?restrict\s/.test(line)).join('\n');
  const { rows: extensions } = await client.query(`
    SELECT extname, extversion FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
    WHERE n.nspname = 'public' ORDER BY extname`);
  return sha256(normalized + JSON.stringify(extensions));
}

async function verifyRoleSetup(client) {
  const { rows: [check] } = await client.query(`
    SELECT (SELECT count(*) = 2 FROM pg_roles
              WHERE rolname IN ($1, $2) AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
                AND rolcanlogin = (rolname = $1))
      AND NOT pg_has_role($1, $2, 'MEMBER')
      AND NOT EXISTS (
        SELECT 1 FROM pg_auth_members WHERE member = (SELECT oid FROM pg_roles WHERE rolname = $2)
      ) AS valid`, [role, publicationOwner]);
  if (!check.valid) throw new Error('Commerce roles do not meet the release privilege contract');
}

async function verifyPublicationPermissions(client) {
  const { rows: [check] } = await client.query(`
    SELECT c.relowner = (SELECT oid FROM pg_roles WHERE rolname = $2)
      AND has_table_privilege($1, c.oid, 'SELECT')
      AND NOT has_table_privilege($1, c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      AND NOT has_any_column_privilege($1, c.oid, 'INSERT,UPDATE,REFERENCES')
      AND NOT EXISTS (
        SELECT 1 FROM aclexplode(coalesce(c.relacl, acldefault('r', c.relowner)))
        WHERE grantee <> c.relowner
          AND (grantee <> (SELECT oid FROM pg_roles WHERE rolname = $1) OR privilege_type <> 'SELECT' OR is_grantable)
      )
      AND NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = c.oid AND attacl IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner)))
                       WHERE grantee = 0 AND privilege_type = 'CREATE')
      AND has_schema_privilege($1, n.oid, 'USAGE')
      AND has_schema_privilege($2, n.oid, 'USAGE')
      AND NOT EXISTS (
        SELECT 1 FROM unnest(ARRAY['organizations','organization_members','catalog_items','staff','staff_services']) AS dependency(name)
        WHERE NOT has_table_privilege($2, format('public.%I', name), 'SELECT')
           OR NOT has_column_privilege($2, format('public.%I', name), 'id', 'UPDATE')
      )
      AND NOT EXISTS (
        SELECT 1 FROM pg_class runtime_table
        WHERE runtime_table.relnamespace = n.oid AND runtime_table.relkind IN ('r', 'p')
          AND runtime_table.oid <> c.oid
          AND EXISTS (
            SELECT 1 FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS required(privilege)
            WHERE NOT has_table_privilege($1, runtime_table.oid, privilege)
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM pg_class runtime_sequence
        WHERE runtime_sequence.relnamespace = n.oid AND runtime_sequence.relkind = 'S'
          AND (NOT has_sequence_privilege($1, runtime_sequence.oid, 'USAGE')
            OR NOT has_sequence_privilege($1, runtime_sequence.oid, 'SELECT'))
      )
      AND NOT has_schema_privilege($1, n.oid, 'CREATE')
      AND NOT has_schema_privilege($2, n.oid, 'CREATE')
      AND (SELECT count(*) = 2 FROM pg_proc p
           WHERE p.oid IN (
             'public.lock_owner_entity_publication(integer,text,text,boolean)'::regprocedure,
             'public.commit_owner_entity_publication(integer,text,text,uuid,uuid,jsonb)'::regprocedure)
             AND p.proowner = c.relowner AND p.prosecdef AND p.proconfig = ARRAY['search_path=pg_catalog']
             AND has_function_privilege($1, p.oid, 'EXECUTE')
             AND NOT EXISTS (
               SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner)))
               WHERE grantee <> p.proowner
                 AND (grantee <> (SELECT oid FROM pg_roles WHERE rolname = $1) OR is_grantable)
             ))
      AS valid
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.oid = 'public.organization_entity_publications'::regclass`, [role, publicationOwner]);
  if (!check?.valid) throw new Error('Publication ownership or effective grants differ from the release contract');
}

async function ledgerRows(client, migrations) {
  const { rows: [{ present }] } = await client.query('SELECT to_regclass($1) IS NOT NULL AS present', [ledger]);
  if (!present) {
    const { rows: [{ reserved }] } = await client.query(
      "SELECT to_regnamespace('commerce_migrations') IS NOT NULL AS reserved",
    );
    if (reserved) throw new Error('Unrecognized Commerce ledger schema');
    return null;
  }
  const { rows: [permissions] } = await client.query(`
    SELECT NOT has_schema_privilege($1, 'commerce_migrations', 'CREATE')
       AND NOT has_table_privilege($1, $2, 'INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER')
       AND NOT has_any_column_privilege($1, $2, 'INSERT, UPDATE') AS valid`, [role, ledger]);
  if (!permissions.valid) throw new Error('Runtime role can modify the Commerce migration ledger');
  const { rows } = await client.query('SELECT hash, created_at FROM ' + ledger + ' ORDER BY created_at, id');
  if (rows.length === 0 || rows.length > migrations.length || rows.some((row, index) =>
    row.hash !== migrations[index].hash || row.created_at !== String(migrations[index].when))) {
    throw new Error('Commerce migration ledger is not an exact release prefix');
  }
  return rows;
}

async function createLedger(client) {
  await client.query(`
    CREATE SCHEMA commerce_migrations;
    REVOKE ALL ON SCHEMA commerce_migrations FROM PUBLIC;
    CREATE TABLE ${ledger} (
      id serial PRIMARY KEY, hash text NOT NULL, created_at bigint NOT NULL UNIQUE
    );`);
}

async function record(client, entry) {
  await client.query('INSERT INTO ' + ledger + ' (hash, created_at) VALUES ($1, $2)', [entry.hash, entry.when]);
}

async function main() {
  const mode = process.argv[2];
  if (!['migrate', 'adopt', 'fingerprint'].includes(mode) || process.argv.length !== 3) {
    throw new Error('Usage: node scripts/commerce-migrate.mjs migrate|adopt|fingerprint');
  }
  const migrations = loadRelease();
  const settings = connectionSettings();
  const client = new pg.Client(settings);
  await client.connect();
  try {
    if (mode !== 'fingerprint') {
      await client.query("SET lock_timeout = '5s'");
      await client.query("SELECT pg_advisory_lock(hashtext('commerce_release_migration'), 1)");
    }
    await client.query(mode === 'fingerprint' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN ISOLATION LEVEL REPEATABLE READ');
    await client.query("SET LOCAL search_path = pg_catalog, public; SET LOCAL lock_timeout = '5s'");
    const { rows: [target] } = await client.query("SELECT current_database() AS db, current_setting('server_version_num')::int AS version");
    if (target.db !== settings.database || Math.floor(target.version / 10000) !== 16
      || !/^pg_dump \(PostgreSQL\) 16\./.test(execFileSync('pg_dump', ['--version'], { encoding: 'utf8' }))) {
      throw new Error('The verified target and pg_dump must both use PostgreSQL 16');
    }
    if (mode === 'fingerprint') {
      console.log(await schemaFingerprint(client, settings));
      await client.query('COMMIT');
      return;
    }

    await verifyRoleSetup(client);
    const rows = await ledgerRows(client, migrations);
    let applied = rows?.length ?? 0;
    if (!rows) {
      const fingerprints = JSON.parse(read('schema-fingerprints.json'));
      const fingerprint = await schemaFingerprint(client, settings);
      if (mode === 'migrate') {
        if (fingerprint !== fingerprints.empty) throw new Error('Nonempty Commerce schema requires explicit adoption');
      } else if (fingerprint === fingerprints.release) {
        await verifyPublicationPermissions(client);
        applied = 2;
      } else if (fingerprint === fingerprints.predecessor) {
        applied = 1;
      } else {
        throw new Error('Schema drift or unsupported adoption starting point');
      }
      await createLedger(client);
      for (const entry of migrations.slice(0, applied)) await record(client, entry);
    } else if (mode === 'adopt') {
      const { release: accepted } = JSON.parse(read('schema-fingerprints.json'));
      if (applied !== 2 || await schemaFingerprint(client, settings) !== accepted) {
        throw new Error('Existing Commerce ledger or schema requires separate review; use migrate for reviewed forward entries');
      }
    }
    for (const entry of migrations.slice(applied)) {
      // PostgreSQL rejects transaction control in dynamic PL/pgSQL SQL,
      // including commands hidden after another statement or inside a DO block.
      await client.query("SELECT set_config('commerce_migrations.release_sql', $1, true)", [entry.sql]);
      await client.query(`DO $commerce_release$
        BEGIN
          EXECUTE current_setting('commerce_migrations.release_sql');
        END
      $commerce_release$;`);
      await record(client, entry);
    }
    await verifyPublicationPermissions(client);
    await client.query('COMMIT');
    console.log(target.db + ': Commerce release ledger matches ' + migrations.length + ' migration(s)');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
