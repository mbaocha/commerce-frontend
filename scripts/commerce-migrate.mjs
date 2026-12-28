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
    const sql = read(`${entry.tag}.sql`);
    if (!sql.trim()) {
      throw new Error(`Release SQL must be nonempty: ${entry.tag}`);
    }
    tags.add(entry.tag);
    migrations.push({ ...entry, sql, hash: sha256(sql) });
  }
  return migrations;
}

function connectionSettings() {
  const { PGHOST: host, PGPORT: port, PGDATABASE: database, PGUSER: user } = process.env;
  if (!host || !/^\d+$/.test(port ?? '') || !/^[a-z_][\w-]*$/i.test(database ?? '')
    || !/^[a-z_][\w-]*$/i.test(user ?? '')) {
    throw new Error('Set PGHOST, PGPORT, PGDATABASE and PGUSER explicitly');
  }
  return { host, port: Number(port), database, user };
}

async function schemaFingerprint(client, settings, schema = 'public') {
  const { rows: [{ snapshot }] } = await client.query('SELECT pg_export_snapshot() AS snapshot');
  const dump = execFileSync('pg_dump', [
    '--host',
    settings.host,
    '--port',
    String(settings.port),
    '--username',
    settings.user,
    '--dbname',
    settings.database,
    '--schema-only',
    `--schema=${schema}`,
    '--no-owner',
    '--no-privileges',
    '--no-password',
    '--snapshot',
    snapshot,
    '--lock-wait-timeout=5s',
  ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const normalized = dump.split('\n').filter(line =>
    !/^-- Dumped (?:from database|by pg_dump) version/.test(line)
    && !/^\\(?:un)?restrict\s/.test(line)).join('\n');
  if (schema !== 'public') {
    return sha256(normalized);
  }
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
      AND NOT has_database_privilege($1, current_database(), 'CREATE')
      AND NOT EXISTS (
        SELECT 1 FROM pg_auth_members WHERE member IN (SELECT oid FROM pg_roles WHERE rolname IN ($1, $2))
      ) AS valid`, [role, publicationOwner]);
  if (!check.valid) {
    throw new Error('Commerce roles do not meet the release privilege contract');
  }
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
      AND NOT has_schema_privilege($1, n.oid, 'CREATE')
      AND NOT has_schema_privilege($1, n.oid, 'USAGE WITH GRANT OPTION')
      AND NOT has_schema_privilege($2, n.oid, 'CREATE')
      AND (SELECT count(*) = 3 FROM pg_proc p
           WHERE p.oid IN (
             'public.lock_owner_entity_publication(integer,text,text,boolean)'::regprocedure,
             'public.lock_service_image_member(integer,text)'::regprocedure,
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
  if (!check?.valid) {
    throw new Error('Publication ownership or effective grants differ from the release contract');
  }
}

async function verifyRuntimePermissions(client) {
  const { rows } = await client.query(`
    WITH expected(name, privileges) AS (VALUES
      ('audit_logs', 'a'), ('availability_settings', 'arw'), ('billing_subscriptions', 'arw'),
      ('bookings', 'arw'), ('cancellations', 'arwd'), ('catalog_items', 'arwd'),
      ('chat_attachments', 'arw'), ('chat_channel_links', 'arwd'), ('chat_conversation_bindings', 'arw'), ('chat_attachment_storage', 'r'), ('chat_installations', 'arw'), ('chat_categories', 'arw'), ('chat_operator_access', 'arw'), ('chat_usage', 'arw'), ('chat_web_messages', 'arwd'), ('chat_visitor_grants', 'arw'),
      ('customers', 'arw'), ('customer_accounts', 'ard'), ('customer_identity_bindings', 'arwd'), ('dashboard_refund_records', 'r'), ('holidays', 'ard'),
      ('idempotency_records', 'arwd'), ('knowledge_chunks', 'ard'), ('knowledge_documents', 'arwd'),
      ('organization_entity_publications', 'r'), ('organization_members', 'ar'),
      ('organizations', 'arw'), ('payment_options_settings', 'arw'), ('payments', 'arw'),
      ('organization_speech_settings', 'arw'), ('service_images', 'arw'), ('service_refund_operations', 'arw'), ('staff', 'arwd'), ('staff_leave', 'r'),
      ('staff_services', 'ard'), ('subscription_cancellations', 'arw'),
      ('webhook_events', 'ar'), ('whatsapp_deliveries', 'arwd'), ('whatsapp_endpoints', 'r'), ('whatsapp_events', 'arwd'),
      ('whatsapp_integrations', 'arw'), ('whatsapp_threads', 'arw')
    ), public_objects AS (
      SELECT oid, relname, relkind FROM pg_class
      WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    ), table_privileges(code, privilege) AS (VALUES
      ('a', 'INSERT'), ('r', 'SELECT'), ('w', 'UPDATE'), ('d', 'DELETE'),
      ('D', 'TRUNCATE'), ('x', 'REFERENCES'), ('t', 'TRIGGER')
    )
    SELECT coalesce(c.relname, e.name) AS object, p.privilege
    FROM (SELECT * FROM public_objects WHERE relkind <> 'S') c
    FULL JOIN expected e ON e.name = c.relname
    CROSS JOIN table_privileges p
    WHERE c.oid IS NULL
       OR has_table_privilege($1, c.oid, p.privilege) <> (strpos(coalesce(e.privileges, ''), p.code) > 0)
       OR has_table_privilege($1, c.oid, p.privilege || ' WITH GRANT OPTION')
       OR (p.code IN ('a', 'r', 'w', 'x') AND EXISTS (
         SELECT FROM pg_attribute a
         WHERE a.attrelid = c.oid AND a.attacl IS NOT NULL
           AND (has_column_privilege($1, c.oid, a.attnum, p.privilege)
              AND strpos(coalesce(e.privileges, ''), p.code) = 0
             OR has_column_privilege($1, c.oid, a.attnum, p.privilege || ' WITH GRANT OPTION'))
       ))
    UNION ALL
    SELECT c.relname, p.privilege
    FROM public_objects c
    CROSS JOIN (VALUES ('USAGE'), ('SELECT'), ('UPDATE')) p(privilege)
    WHERE c.relkind = 'S'
      AND (has_sequence_privilege($1, c.oid, p.privilege) <> (
         p.privilege = 'USAGE' AND EXISTS (
           SELECT FROM pg_depend d JOIN expected e
             ON e.name || '_id_seq' = c.relname OR (e.name = 'whatsapp_events' AND c.relname = 'whatsapp_events_seq_seq')
           WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid
             AND d.deptype IN ('a', 'i') AND strpos(e.privileges, 'a') > 0
         )
       ) OR has_sequence_privilege($1, c.oid, p.privilege || ' WITH GRANT OPTION'))
    ORDER BY 1, 2`, [role]);
  if (rows.length) {
    throw new Error(`Commerce runtime grants differ from the release contract: ${
      rows.map(({ object, privilege }) => `${object} ${privilege}`).join(', ')}`);
  }
}

async function ledgerRows(client, migrations) {
  const { rows: [{ present }] } = await client.query('SELECT to_regclass($1) IS NOT NULL AS present', [ledger]);
  if (!present) {
    const { rows: [{ reserved }] } = await client.query(
      'SELECT to_regnamespace(\'commerce_migrations\') IS NOT NULL AS reserved',
    );
    if (reserved) {
      throw new Error('Unrecognized Commerce ledger schema');
    }
    return null;
  }
  const { rows: [permissions] } = await client.query(`
    SELECT NOT has_schema_privilege($1, 'commerce_migrations', 'CREATE')
       AND NOT has_table_privilege($1, $2, 'INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER')
       AND NOT has_any_column_privilege($1, $2, 'INSERT, UPDATE') AS valid`, [role, ledger]);
  if (!permissions.valid) {
    throw new Error('Runtime role can modify the Commerce migration ledger');
  }
  const { rows } = await client.query(`SELECT hash, created_at FROM ${ledger} ORDER BY created_at, id`);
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

// Repeatable: run `migrate` again once every instance writes the record, and after any rollback and redeploy.
// It takes no grant locks. A closed row is never reopened and one binding never replaces another.
async function backfillConversationBindings(client, db) {
  const { rows: [{ conflicts }] } = await client.query(`
    WITH source AS (
      SELECT organization_id, conversation_id, count(DISTINCT customer_binding_id) AS bindings,
          bool_or(customer_binding_id IS NULL) AS released, min(customer_binding_id::text)::uuid AS binding_id
        FROM public.chat_visitor_grants WHERE customer_upgraded_at IS NOT NULL
        GROUP BY organization_id, conversation_id
    ), written AS (
      INSERT INTO public.chat_conversation_bindings AS stored (organization_id, conversation_id, binding_id)
        SELECT organization_id, conversation_id, CASE WHEN released OR bindings > 1 THEN NULL ELSE binding_id END
          FROM source ORDER BY organization_id, conversation_id
        ON CONFLICT (organization_id, conversation_id) DO UPDATE SET binding_id=NULL
          WHERE stored.binding_id IS NOT NULL AND excluded.binding_id IS DISTINCT FROM stored.binding_id
        RETURNING 1
    )
    SELECT count(*)::integer AS conflicts FROM source WHERE bindings > 1`);
  if (conflicts > 0) {
    console.log(`${db}: ${conflicts} conversation(s) with conflicting bindings are closed`);
  }
}

async function record(client, entry) {
  await client.query(`INSERT INTO ${ledger} (hash, created_at) VALUES ($1, $2)`, [entry.hash, entry.when]);
}

// The operational database applied most of 0001 separately. Its logical
// restore deparses varchar-array casts differently on PostgreSQL 16.
const operationalSource = '6e3b6e56397680c0eab9214d5f7a90f3db0327ca0a91450bae6acb7f67088f99';
const restoredSource = '63200f1b02d578542122d216c9ecac64cc655797b51cc64269245e652f4c07dc';
const operationalRelease = 'f5eec68a84a445e90f26bd763176291a73cfb782688ad70e704f6ce7b96e0225';

// 0002 changes privileges only. Reapply those grants when adopting an untracked schema.
function matchesRelease(fingerprint, applied) {
  const { beforeTypedPublications, beforeKnowledgeScope, beforeServiceImages, beforeOptionImages, beforeKnowledgeMedia, beforeSpeechSettings, beforeSpeechOutput, beforeChatAdmission, beforeChatOperators, beforeChatCategories, beforeChatAlerts, beforeChatBinding, beforeActivation, beforeCustomerIdentity, beforeCustomerUpgrade, beforeAssistanceCapabilities, beforeCustomerAssociation, beforeChatAttachments, beforeAttachmentStates, beforeAttachmentAssociation, beforeWhatsappEndpoints, beforeWhatsappTransport, beforeWhatsappThreadGrants, beforeWhatsappVoice, beforeChannelRestriction, beforeConversationBindings, beforeChannelLinks, beforeWhatsappDocuments, beforeWebMessages, beforeQuestionBatch, release } = JSON.parse(read('schema-fingerprints.json'));
  return (applied === 2 || applied === 3)
    ? fingerprint === beforeTypedPublications
    : applied === 4 ? fingerprint === beforeKnowledgeScope : applied === 5 ? fingerprint === beforeServiceImages : applied === 6 ? fingerprint === beforeOptionImages : applied === 7 ? fingerprint === beforeKnowledgeMedia : applied === 8 ? fingerprint === beforeSpeechSettings : applied === 9 ? fingerprint === beforeSpeechOutput : applied === 10 ? fingerprint === beforeChatAdmission : applied === 11 ? fingerprint === beforeChatOperators : applied === 12 ? fingerprint === beforeChatCategories : applied === 13 ? fingerprint === beforeChatAlerts : applied === 14 ? fingerprint === beforeChatBinding : applied === 15 ? fingerprint === beforeActivation : applied === 16 ? fingerprint === beforeCustomerIdentity : applied === 17 ? fingerprint === beforeCustomerUpgrade : applied === 18 ? fingerprint === beforeAssistanceCapabilities : applied === 19 ? fingerprint === beforeCustomerAssociation : applied === 20 ? fingerprint === beforeChatAttachments : applied === 21 ? fingerprint === beforeAttachmentStates : applied === 22 ? fingerprint === beforeAttachmentAssociation : applied === 23 ? fingerprint === beforeWhatsappEndpoints : applied === 24 ? fingerprint === beforeWhatsappTransport : applied === 25 ? fingerprint === beforeWhatsappThreadGrants : applied === 26 ? fingerprint === beforeWhatsappVoice : applied === 27 ? fingerprint === beforeChannelRestriction : applied === 28 ? fingerprint === beforeConversationBindings : applied === 29 ? fingerprint === beforeChannelLinks : applied === 30 ? fingerprint === beforeWhatsappDocuments : applied === 31 ? fingerprint === beforeWebMessages : applied === 32 ? fingerprint === beforeQuestionBatch : applied === 33 && fingerprint === release;
}

async function adoptOperational(client, settings, migrations, rows) {
  const [baseline, bridge] = migrations;
  if (baseline.when !== 1796065315569
    || baseline.hash !== 'ad3a16f2aa201f9ec9f30919489c56d90fad454a79823c9e2a7d9dcac71afecb'
    || bridge.when !== 1796889600000
    || bridge.hash !== '4af849a31cfbdb60321c2b1cf6ca18fab5cd6aeb87ffdb093f574e700ced6b79') {
    throw new Error('Operational adoption requires the exact reviewed release journal');
  }
  const fingerprint = await schemaFingerprint(client, settings);
  if (matchesRelease(fingerprint, rows?.length)
    || ((rows?.length === 2 || rows?.length === 3) && fingerprint === operationalRelease)) {
    return rows.length;
  }
  if (rows?.length !== 1 || ![operationalSource, restoredSource].includes(fingerprint)
    || await schemaFingerprint(client, settings, 'commerce_migrations') !== 'a607160326b920a49c05d2184f075c446f0695d340a0d5edf3950f201bb6557d') {
    throw new Error('Operational schema or baseline ledger differs from the reviewed starting point');
  }

  await client.query(`
    DO $adoption$
    BEGIN
      IF EXISTS (SELECT FROM public.organizations WHERE entity_configuration IS NOT NULL) THEN
        RAISE EXCEPTION 'Preserve legacy organization configuration before adoption';
      END IF;
    END
    $adoption$;
    ALTER TABLE public.organizations DROP COLUMN entity_configuration;
    ALTER TABLE public.bookings DROP CONSTRAINT bookings_check3;
    ALTER TABLE ${ledger}
      ALTER COLUMN created_at SET NOT NULL,
      ADD UNIQUE (created_at);
    REVOKE ALL ON SCHEMA commerce_migrations FROM PUBLIC;
    REVOKE CREATE ON SCHEMA public FROM PUBLIC;
    GRANT USAGE ON SCHEMA public TO dcart_app, dcart_publication_owner;
    REVOKE ALL ON public.organization_entity_publications FROM PUBLIC, dcart_app, testuser;
    GRANT SELECT ON public.organization_entity_publications TO dcart_app;
    REVOKE ALL ON FUNCTION public.lock_owner_entity_publication(integer, text, text, boolean),
      public.commit_owner_entity_publication(integer, text, text, uuid, uuid, jsonb) FROM testuser;
    GRANT EXECUTE ON FUNCTION public.lock_owner_entity_publication(integer, text, text, boolean),
      public.commit_owner_entity_publication(integer, text, text, uuid, uuid, jsonb) TO dcart_app;
  `);
  if (fingerprint === restoredSource) {
    await client.query(`
      ALTER TABLE public.knowledge_chunks DROP CONSTRAINT knowledge_chunks_source_type_check;
      ALTER TABLE public.knowledge_chunks ADD CONSTRAINT knowledge_chunks_source_type_check
        CHECK (source_type IN ('document', 'service', 'room'));
    `);
  }
  await record(client, bridge);
  return 2;
}

async function main() {
  const mode = process.argv[2];
  if (!['migrate', 'adopt', 'adopt-operational', 'fingerprint'].includes(mode) || process.argv.length !== 3) {
    throw new Error('Usage: node scripts/commerce-migrate.mjs migrate|adopt|adopt-operational|fingerprint');
  }
  const migrations = loadRelease();
  const settings = connectionSettings();
  const client = new pg.Client(settings);
  await client.connect();
  try {
    if (mode !== 'fingerprint') {
      await client.query('SET lock_timeout = \'5s\'');
      await client.query('SELECT pg_advisory_lock(hashtext(\'commerce_release_migration\'), 1)');
    }
    await client.query(mode === 'fingerprint' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN ISOLATION LEVEL REPEATABLE READ');
    await client.query('SET LOCAL search_path = pg_catalog, public; SET LOCAL lock_timeout = \'5s\'');
    if (mode === 'adopt-operational') {
      // Fence writes before the repeatable-read snapshot, while allowing pg_dump to read.
      await client.query(`LOCK TABLE public.organizations, ${ledger} IN SHARE ROW EXCLUSIVE MODE`);
    }
    const { rows: [target] } = await client.query('SELECT current_database() AS db, current_setting(\'server_version_num\')::int AS version');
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
    if (mode === 'adopt-operational') {
      applied = await adoptOperational(client, settings, migrations, rows);
    } else if (!rows) {
      const fingerprints = JSON.parse(read('schema-fingerprints.json'));
      const fingerprint = await schemaFingerprint(client, settings);
      if (mode === 'migrate') {
        if (fingerprint !== fingerprints.empty) {
          throw new Error('Nonempty Commerce schema requires explicit adoption');
        }
      } else if (fingerprint === fingerprints.release) {
        applied = 33;
      } else if (fingerprint === fingerprints.beforeQuestionBatch) {
        applied = 32;
      } else if (fingerprint === fingerprints.beforeWebMessages) {
        applied = 31;
      } else if (fingerprint === fingerprints.beforeWhatsappDocuments) {
        applied = 30;
      } else if (fingerprint === fingerprints.beforeChannelLinks) {
        applied = 29;
      } else if (fingerprint === fingerprints.beforeConversationBindings) {
        applied = 28;
      } else if (fingerprint === fingerprints.beforeChannelRestriction) {
        applied = 27;
      } else if (fingerprint === fingerprints.beforeWhatsappVoice) {
        applied = 26;
      } else if (fingerprint === fingerprints.beforeWhatsappThreadGrants) {
        applied = 25;
      } else if (fingerprint === fingerprints.beforeWhatsappTransport) {
        applied = 24;
      } else if (fingerprint === fingerprints.beforeWhatsappEndpoints) {
        applied = 23;
      } else if (fingerprint === fingerprints.beforeAttachmentAssociation) {
        applied = 22;
      } else if (fingerprint === fingerprints.beforeAttachmentStates) {
        applied = 21;
      } else if (fingerprint === fingerprints.beforeChatAttachments) {
        applied = 20;
      } else if (fingerprint === fingerprints.beforeCustomerAssociation) {
        applied = 19;
      } else if (fingerprint === fingerprints.beforeAssistanceCapabilities) {
        applied = 18;
      } else if (fingerprint === fingerprints.beforeCustomerUpgrade) {
        applied = 17;
      } else if (fingerprint === fingerprints.beforeCustomerIdentity) {
        applied = 16;
      } else if (fingerprint === fingerprints.beforeActivation) {
        applied = 15;
      } else if (fingerprint === fingerprints.beforeChatBinding) {
        applied = 14;
      } else if (fingerprint === fingerprints.beforeChatAlerts) {
        applied = 13;
      } else if (fingerprint === fingerprints.beforeChatCategories) {
        applied = 12;
      } else if (fingerprint === fingerprints.beforeChatOperators) {
        applied = 11;
      } else if (fingerprint === fingerprints.beforeChatAdmission) {
        applied = 10;
      } else if (fingerprint === fingerprints.beforeSpeechOutput) {
        applied = 9;
      } else if (fingerprint === fingerprints.beforeSpeechSettings) {
        applied = 8;
      } else if (fingerprint === fingerprints.beforeKnowledgeMedia) {
        applied = 7;
      } else if (fingerprint === fingerprints.beforeOptionImages) {
        applied = 6;
      } else if (fingerprint === fingerprints.beforeServiceImages) {
        applied = 5;
      } else if (fingerprint === fingerprints.beforeKnowledgeScope) {
        applied = 4;
      } else if (fingerprint === fingerprints.beforeTypedPublications) {
        applied = 2;
      } else if (fingerprint === fingerprints.predecessor) {
        applied = 1;
      } else {
        throw new Error('Schema drift or unsupported adoption starting point');
      }
      await createLedger(client);
      for (const entry of migrations.slice(0, applied)) {
        await record(client, entry);
      }
    } else if (mode === 'adopt') {
      if (!matchesRelease(await schemaFingerprint(client, settings), applied)) {
        throw new Error('Existing Commerce ledger or schema requires separate review; use migrate for reviewed forward entries');
      }
    }
    for (const entry of migrations.slice(applied)) {
      // PostgreSQL rejects transaction control in dynamic PL/pgSQL SQL,
      // including commands hidden after another statement or inside a DO block.
      await client.query('SELECT set_config(\'commerce_migrations.release_sql\', $1, true)', [entry.sql]);
      await client.query(`DO $commerce_release$
        BEGIN
          EXECUTE current_setting('commerce_migrations.release_sql');
        END
      $commerce_release$;`);
      await record(client, entry);
    }
    await verifyPublicationPermissions(client);
    await verifyRuntimePermissions(client);
    await ledgerRows(client, migrations);
    await client.query('COMMIT');
    // A separate transaction observes only committed generations after upgrade or interrupted observation.
    await client.query(`
      UPDATE public.chat_operator_access SET alert_observed_at=clock_timestamp()
        WHERE alert_activated_at IS NOT NULL AND alert_observed_at IS NULL`);
    // Multi-row grant writers lock in primary-key order, so they cannot deadlock with erasure or installation disable.
    await client.query('BEGIN');
    await client.query(`
      SELECT 1 FROM public.chat_visitor_grants
        WHERE alert_activated_at IS NOT NULL AND alert_observed_at IS NULL
        ORDER BY organization_id, conversation_id, actor_id FOR UPDATE`);
    await client.query(`
      UPDATE public.chat_visitor_grants SET alert_observed_at=clock_timestamp()
        WHERE alert_activated_at IS NOT NULL AND alert_observed_at IS NULL`);
    await client.query('COMMIT');
    await backfillConversationBindings(client, target.db);
    console.log(`${target.db}: Commerce release ledger matches ${migrations.length} migration(s)`);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
