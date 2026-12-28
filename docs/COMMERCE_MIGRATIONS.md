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
Entry 0027 admits schema version 4, which adds the `channel_restricted` field
flag. To replace or remove a v4 document, supply `expected_schema_version` of 4
along with the current revision. Before rolling Core back to a release that does
not read v4, first republish each v4 document without the flag, as a version that
release reads, and only then roll Core back.
Entry 0032 admits schema version 5, which adds the `question_batch` field
property. To replace or remove a v5 document, supply `expected_schema_version` of 5
along with the current revision. Before rolling Core back to a release that does
not read v5, first republish each v5 document without the property, as a version that
release reads, and only then roll Core back.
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

### 0005 service images

Apply before enabling image authoring. Existing services start without an image.
The image UUID identifies the immutable object. Removal and retirement advance the service image revision even when no image remains. The
partial unique index allows one current image per tenant and service. Commerce
retains size and lifecycle metadata for reconciliation. Count pending and
retired objects separately from published bytes. A deleted row records an
acknowledged object delete, without asserting removal of older bucket versions.

For rollback disable image writes and delivery first. Reconcile pending uploads
and retired objects against private storage before retiring access. Keep the
table and journal intact. The previous service reader ignores these rows.

### 0006 option images

Deploy scoped readers before enabling option image writes. Existing images
remain service images. Option rows use the published service, field, canonical
value and publication revision. Changing an unrelated requirement preserves
eligible associations. Withdrawing a choice retires its images.

Before reverting to a 0005 reader, stop option writes and issuance, retire all
current option rows under the catalogue lock and reconcile storage. A 0005
reader cannot distinguish an option image from the service image.

### 0007 knowledge media

Apply before deploying the new readers. Upgrade all document readers and
deletion paths before accepting media writes. A null service ID identifies
a knowledge image. Its document supplies the scope and stores the image UUID.
Old readers cannot enforce the media revision or distinguish these documents.

Before rolling readers back, stop media writes and delivery, withdraw media
documents and chunks through the revision-aware deletion path and reconcile
private image cleanup. Preserve the release ledger and legacy documents.

### 0008 speech settings

Apply before installing the owner settings panel and internal policy reader.
No row means incoming speech is off. Owner consent alone cannot qualify a
language or activate a provider. For rollback disable platform input first,
then revert readers and writers together. Preserve settings and ledger.

### 0009 optional speech output

Apply before the updated settings panel. Existing consent remains unchanged.
Output and default audio are off. To roll back, disable platform synthesis,
turn off output preferences, then revert readers and writers together.
Retain the columns and ledger.

### 0019 customer chat associations

Visitor grants gain the owning customer binding and a keyed provider session
digest. Grants upgraded before this entry have no provable owner and are
revoked; those customers start a new chat. Stop writers, apply the entry, then
deploy the matching Commerce release: older code cannot upgrade a grant under
these constraints. Adoption treats the previous release as 19 entries
(`beforeCustomerAssociation`) and this one as 20. To roll back, revert the code
and keep the columns and ledger.

### 0028 conversation bindings

`chat_conversation_bindings` records which customer binding a conversation
belongs to; a null binding means the conversation is closed. A grant acts on a
conversation only when there is no record or the record names the grant's
binding. After the migration commits, `migrate` backfills the records from
existing grants and closes released or conflicting conversations. It runs on
every `migrate` and is safe to repeat. Instances that predate this entry do not
write or honour records, so run `migrate` again once every instance does, and
again after redeploying forward from a rollback. A tree without this entry
refuses the newer ledger. Adoption treats the previous release as 28 entries
(`beforeConversationBindings`) and this one as 29. To roll back, revert the code
and keep the table and ledger.

### 0029 channel links

`chat_channel_links` holds single-use WhatsApp/web account links; only the
secret's digest is stored. `chat_visitor_grants` gains `link_id` and
`session_ciphertext`: a bound WhatsApp thread grant holds its binding with both
and no session digest, a web grant holds its binding with a session digest and
neither, and a released grant holds none of them. Anything that clears a grant's
binding must clear all three proof columns. No backfill. A tree without this
entry refuses the newer ledger. Adoption treats the previous release as 29
entries (`beforeChannelLinks`) and this one as 30. To roll back, revert the code
and keep the table, columns and ledger; before linking is ever enabled, no grant
holds the new form.

### 0030 WhatsApp documents

`whatsapp_events.content_type` also accepts `file`, a received WhatsApp
document or image; its content holds the media id, digest, type and caption, not
the filename. The migration is applied whether or not `WHATSAPP_DOCUMENTS` is
on, and `file` events are written only when it is `1`. A tree without this entry
refuses the newer ledger. Adoption treats the previous release as 30 entries
(`beforeWhatsappDocuments`) and this one as 31. To roll back, turn the flag off,
let queued and claimed `file` events drain before older code is deployed, and
keep the constraint and ledger.

Initial-release limits. Free-form WhatsApp document questions are not included.
The check of WhatsApp replies for restricted details belongs to Core and runs on
every WhatsApp reply, whatever `WHATSAPP_DOCUMENTS` says, because a file
uploaded on the web stays in a linked conversation; the flag decides only whether
WhatsApp takes files. A Core without this check, including one restored by a
rollback, can put evidence from web-uploaded files into a linked WhatsApp reply
while its own flag is off. The owner should know this before activation.

### 0031 web messages and the dispatch value

`chat_web_messages` holds one row per organization, conversation and actor: the
last web message that may not have reached Core. It holds no text.
`whatsapp_events.dispatch_others` holds the value recorded when a WhatsApp
message was first sent to Core. No backfill. A tree without this entry refuses
the newer ledger. Adoption treats the previous release as 31 entries
(`beforeWebMessages`) and this one as 32.

Rows older than 30 days are deleted by the WhatsApp worker's maintenance pass,
or by `npm run whatsapp:worker -- --cleanup`. Where no worker runs, schedule
that command.

With this release a "yes" books only when Commerce and the page can say nothing
was lost since Core's last reply. Deploy Core first: it must already accept the
optional `continuous` member, because it rejects members it does not know, and
it must not be rolled back below that release while Commerce sends it. Then, in
this order:

1. Apply the migration.
2. Deploy the server files to every web instance.
3. Only then switch the WhatsApp worker (`npm run whatsapp:worker`). Old and new
   workers must never run together: an old one records no value and sends no
   `continuous`. Stop every worker, let their leases end or force them, then
   start the new version. Incoming messages wait in the queue meanwhile.
4. Deploy the page last, when every web instance runs the new server files,
   because the old send routes reject its new fields. Keep this switchover
   short: an instance still serving the old page cannot see the new browser key
   and offers a new chat.

The first "yes" after the change may be answered by repeating the terms once, as
is the first "yes" for a WhatsApp message first sent by an old worker. A tab
opened before the page release says that chat access changed and clears its
unsent text once a newer tab has been used; reloading it returns to the chat.

To roll back, revert the code and keep the table, column and ledger, in this
order: the page first; then stop every WhatsApp worker before rolling back the
web servers, and start the older worker afterwards; then Core. While no worker
runs, on a rollback and again before moving forward, clear the recorded value on
every event, whatever its outcome:

```sql
UPDATE whatsapp_events SET dispatch_others = NULL WHERE dispatch_others IS NOT NULL;
```

Rolling the page back makes open chats appear to start again, because the old
page cannot read the new browser key. Once Core refuses a visitor message that
lacks `continuous` (a later Core release), Commerce must not be rolled back
below this page release.
