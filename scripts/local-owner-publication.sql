\set ON_ERROR_STOP on

-- Run as the local PostgreSQL administrator.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT set_config('dcart_bootstrap.web_role', :'web_role', true) AS configured_web_role \gset
DO $$
BEGIN
    IF current_database() <> 'dcart'
       OR (inet_server_addr() IS NOT NULL AND inet_server_addr() NOT IN ('127.0.0.1', '::1')) THEN
        RAISE EXCEPTION 'Owner publication bootstrap requires the local dcart database';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_roles
        WHERE rolname = current_setting('dcart_bootstrap.web_role')
          AND rolcanlogin AND NOT (rolsuper OR rolcreaterole)
          AND oid = (SELECT relowner FROM pg_catalog.pg_class
                     WHERE oid = 'public.organization_entity_publications'::regclass)
    ) THEN
        RAISE EXCEPTION 'web_role must be the ordinary login that owns the existing publication table';
    END IF;
END;
$$;

CREATE ROLE dcart_publication_owner NOLOGIN;

ALTER TABLE public.organization_entity_publications OWNER TO dcart_publication_owner;
REVOKE ALL ON TABLE public.organization_entity_publications FROM PUBLIC, :"web_role";
GRANT SELECT ON TABLE public.organization_entity_publications TO :"web_role";

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO dcart_publication_owner;
GRANT SELECT ON public.organizations, public.organization_members, public.catalog_items,
    public.staff, public.staff_services TO dcart_publication_owner;
-- PostgreSQL row locks require UPDATE on at least one column of each locked table.
GRANT UPDATE (id) ON public.organizations, public.organization_members, public.catalog_items,
    public.staff, public.staff_services TO dcart_publication_owner;

\ir ../migrations/standalone/organization_entity_publication_owner_actions.sql

ALTER FUNCTION public.lock_owner_entity_publication(integer, text, text, boolean)
    OWNER TO dcart_publication_owner;
ALTER FUNCTION public.commit_owner_entity_publication(integer, text, text, uuid, uuid, jsonb)
    OWNER TO dcart_publication_owner;
GRANT EXECUTE ON FUNCTION public.lock_owner_entity_publication(integer, text, text, boolean),
    public.commit_owner_entity_publication(integer, text, text, uuid, uuid, jsonb) TO :"web_role";

DO $$
DECLARE
    runtime_role text := current_setting('dcart_bootstrap.web_role');
    publication_table text := 'public.organization_entity_publications';
BEGIN
    IF pg_has_role(runtime_role, 'dcart_publication_owner', 'MEMBER')
       OR has_table_privilege(runtime_role, publication_table, 'INSERT,UPDATE,DELETE,TRUNCATE')
       OR has_any_column_privilege(runtime_role, publication_table, 'INSERT,UPDATE') THEN
        RAISE EXCEPTION 'Runtime role retains publication write privileges or ownership-role membership';
    END IF;
END;
$$;
COMMIT;
