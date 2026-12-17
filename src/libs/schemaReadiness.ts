import { connection } from '@/libs/DB';

// The runtime role must never need the operator ledger or migration credentials.
export async function schemaReady(): Promise<boolean> {
  const { rows } = await connection.query(`
    SELECT current_user = 'dcart_app' AND session_user = current_user
      AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname = current_user
        AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls))
      AND NOT has_schema_privilege('public', 'CREATE')
      AND has_table_privilege('public.knowledge_documents', 'SELECT')
      AND has_table_privilege('public.organization_entity_publications', 'SELECT')
      AND NOT has_table_privilege('public.organization_entity_publications', 'INSERT,UPDATE,DELETE')
      AND EXISTS (SELECT FROM pg_attribute
        WHERE attrelid = 'public.knowledge_documents'::regclass AND NOT attisdropped
          AND attname = 'service_ids' AND atttypid = 'integer[]'::regtype AND NOT attnotnull)
      AND EXISTS (SELECT FROM pg_attribute a JOIN pg_attrdef d
          ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE a.attrelid = 'public.knowledge_documents'::regclass AND NOT a.attisdropped
          AND a.attname = 'comparison' AND a.atttypid = 'boolean'::regtype AND a.attnotnull
          AND pg_get_expr(d.adbin, d.adrelid) = 'false')
      AND EXISTS (SELECT FROM pg_constraint
        WHERE conrelid = 'public.knowledge_documents'::regclass
          AND conname = 'knowledge_document_scope' AND contype = 'c' AND convalidated)
      AND EXISTS (SELECT FROM pg_constraint
        WHERE conrelid = 'public.organization_entity_publications'::regclass
          AND conname = 'organization_entity_publications_document_check' AND convalidated
          AND pg_get_constraintdef(oid) LIKE '%''2''::jsonb%')
      AND EXISTS (SELECT FROM pg_trigger
        WHERE tgrelid = 'public.organization_entity_publications'::regclass
          AND tgname = 'guard_typed_publication' AND tgenabled IN ('O', 'A')
          AND tgfoid = 'public.guard_typed_publication()'::regprocedure)
      AND EXISTS (SELECT FROM pg_proc
        WHERE oid = 'public.commit_owner_entity_publication(integer,text,text,uuid,uuid,jsonb)'::regprocedure
          AND has_function_privilege(oid, 'EXECUTE') AND prosecdef
          AND prosrc LIKE '%''2''::jsonb%')
      AS ready
  `);
  return rows[0]?.ready === true;
}
