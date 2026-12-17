# Commerce PostgreSQL release migrations

The active journal lives under `migrations/release`. Use `npm run db:generate` for generation and the release runner below for execution.
The default Drizzle config supplies Studio connection settings only.
The SQL, snapshots and incomplete journal under `migrations/legacy` are archived
for regression fixtures and provenance. Never replay these files or use them for adoption.
The separate `migrations/standalone` scripts are outside the release journal.
The local owner bootstrap still includes its publication actions script.

Release entry 0000 is the recovered PostgreSQL 16 schema. Entry 0001 applies the
standalone deltas required by Commerce at e1e3cef and removes the legacy
staff-required check. Entry 0002 reconciles runtime permissions across installation
and adoption paths. Entry 0003 admits schema versions 1 and 2. Publish with
compatible readers in place. To replace or remove a v2 document, supply
`expected_schema_version` of 2 along with the current revision. Restore v1
through validated publication before reverting to readers that only support v1.
Entry 0004 adds document scope. Existing rows remain unclassified. Upgrade all
FAQ readers before classifying sources. File-only uploads stage pending review.
Use authenticated knowledge upload with explicit tenant or active service scope.
Before reverting readers, disable scoped writes and withdraw classified service
guides from retrieval. Older readers do not enforce service boundaries.
The staff exclusion constraint still protects overlapping
active appointments.

Use PostgreSQL and pg_dump major version 16 with a UTF-8 database. The supported extension versions
are btree_gist 1.7 and vector 0.6.0. Use an approved schema owner or migration
administrator with the privileges to install those extensions, transfer
publication ownership and grant runtime access. The cluster administrator
provisions the ordinary Commerce login `dcart_app` and the dedicated
`dcart_publication_owner` NOLOGIN role before installation. If the roles do
not already exist, use the following cluster-level setup once.

```sql
CREATE ROLE dcart_app LOGIN;
CREATE ROLE dcart_publication_owner NOLOGIN;
```

Connect using the deployment's approved PostgreSQL authentication and TLS.
Use a password file or the approved secret injection. Set the target explicitly.

```bash
export PGHOST='<approved hostname or Unix socket directory>'
export PGPORT='<port>'
export PGDATABASE='<approved Commerce database>'
export PGUSER='<migration administrator>'
```

## Fresh installation

With an empty database prepared by the administrator, run from the Commerce
checkout with dependencies installed.

```bash
npm run db:migrate
```

The command verifies the empty public schema, applies the release journal in a
transaction under a database advisory lock and records the SHA-256 and timestamp
of every applied entry in `commerce_migrations.__drizzle_migrations`.

## Existing database adoption

Take a recoverable backup and rehearse on a populated clone. Reserve an exclusive
migration window with all other schema writers stopped. The tool serializes
its own migration commands and compares the target through an exported snapshot.
The operator's migration window also fences DDL from other tools.

```bash
node scripts/commerce-migrate.mjs fingerprint
npm run db:adopt
npm run db:migrate
```

Adoption recognizes exact fingerprints for the recovered predecessor, the
release before typed publications, the typed release and the current release.
It records one, two, four or five proven entries respectively. The same
transaction applies pending migrations and verifies effective permissions and
publication ownership before commit.
Adoption preserves earlier ledgers, including `drizzle.__drizzle_migrations`.
An unknown schema shape or an unexpected Commerce ledger is rejected. For divergence,
compare a read-only export, document and separately review the minimum forward
reconciliation, and rehearse it on an isolated clone before retrying adoption.
Any legacy FAQ or Quick Answers chunk rows stop the predecessor bridge. Retain
and reconcile those records through the approved content migration before
retirement. The migration does not backfill billing activation or recalculate
booking or financial records.

## Adopt the verified operational dcart database

Use the operational handoff during an exclusive maintenance window with all
application and schema writers stopped. Use a migration administrator able to
manage objects owned by both `testuser` and `dcart_publication_owner`. Provision
and authenticate the separate `dcart_app` login before starting. Switch Commerce
to that login before resuming writes. The old `testuser` login owns database
objects and is unsuitable for application use.

Take a full database backup and confirm that it can be restored with the
required cluster roles and extensions. Then run:

```bash
node scripts/commerce-migrate.mjs adopt-operational
npm run db:migrate
```

This command accepts the reviewed operational schema or its PostgreSQL 16
logical restore and requires the exact reviewed first two release entries. It retains the
existing baseline row and the legacy Drizzle history. It removes the obsolete
staff-required check and the unused organization configuration column, refusing
adoption if any value in that column is non-NULL. It reconciles the release ledger constraints, records the already reconciled
bridge and applies the remaining release migrations in the same
transaction. The staff overlap constraint remains in effect.

The historical operational fingerprint
`f5eec68a84a445e90f26bd763176291a73cfb782688ad70e704f6ce7b96e0225`
is an input only for a reviewed ledger through 0001 or 0002. For canonical
PostgreSQL 16 installations compare the current result with `release` in
[`schema-fingerprints.json`](../migrations/release/schema-fingerprints.json).
A logical restore can express equivalent casts differently. Stop for separate
review on an unknown fingerprint. Use the ordinary `db:migrate` command for
subsequent releases.

## Runtime cutover and permission checks

Apply pending migrations as the migration administrator. Give that login
authority to administer both the Commerce objects and the publication objects.
Keep those credentials separate from Commerce's runtime configuration.

Set `DB_USER=dcart_app` and the corresponding `DB_PASSWORD`, `DB_HOST`, `DB_PORT`,
`DB_NAME` and `DB_SSL` through the private Commerce configuration or supervisor.
Check both sources for overrides. Restart the Commerce process so that it creates
a new pool. Using the same runtime credentials and connection target, check:

```sql
SELECT session_user, current_user, current_database();
SELECT has_table_privilege(current_user, 'public.organization_entity_publications', 'SELECT'),
       has_table_privilege(current_user, 'public.organization_entity_publications', 'UPDATE');
```

Require both users to be `dcart_app`, the database to match the target, and the
publication checks to return true and false, respectively. Check an authenticated
organization details request for a known tenant and confirm the serving process's
database sessions connect as `dcart_app` before resuming writes. A matching
migration ledger alone does not verify which credentials a running process uses.

Entry 0002 grants only the SQL operations used by Commerce. Reporting, staff
leave and publication records have read access. Audit logs are append-only for
Commerce. Serial keys used for inserts have sequence USAGE. The runtime has no
direct publication writes, schema creation or migration ledger writes. Owner
publication continues through the two existing routines owned by
`dcart_publication_owner`. A repeated migration checks effective privileges,
including inherited grants, without reapplying recorded entries.

## Forward migrations

Generate with `npm run db:generate -- --name <name>`. Review the resulting SQL,
snapshot and strictly increasing journal entry independently. The snapshot
tracks the TypeScript model. Preserve PostgreSQL-specific objects and constraints
that live only in SQL. Leave released files and timestamps immutable. Place
transaction-compatible SQL in the journal and rehearse installation and upgrade
on isolated PostgreSQL. Run `npm run db:migrate` from the approved exact release.
The command verifies every applied hash and timestamp and applies only the
remaining entries. Repeat the same invocation to verify a no-op.

## Read-only readiness and reconciliation

Use the approved PostgreSQL 16 operator environment above and run `npm run db:verify` on the intended target. It checks the full journal, public fingerprint, roles and privileges in a read-only transaction. A historical fingerprint, incomplete ledger or unknown drift fails verification. Never grant the application migration access to make verification pass.

For the local database last verified through 0002, confirm the live ledger hashes and timestamps against the release journal and compare the fingerprint with the documented starting shapes. Stop on unexplained drift. Before writes obtain explicit owner approval, back up the database, confirm restore and rehearse the forward upgrade on a private clone. Drain writers and run the normal `npm run db:migrate` from the approved revision for a verified existing prefix, then `npm run db:verify`. Never edit ledger rows or replay archived SQL. Preserve legacy unclassified documents until scope is explicitly assigned.

Development (`npm run dev:next`), the E2E probe and the deployed Commerce health check use the restricted runtime connection. They check knowledge and publication capabilities without applying migrations. Verify a fresh runtime pool and successful `/api/health` before returning traffic. A 503 also covers connection failures. Use `bash scripts/test-schema.sh` with PostgreSQL 16 and pgvector for isolated upgrade and drift tests.
