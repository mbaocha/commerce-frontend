# Organization entity configuration publication

Commerce persists the current organization configuration and its revision. Core owns semantic validation and consumes publication through authenticated organization details. The operator tool runs locally from the Commerce release and takes one JSON command on standard input.

## Migration and roles

Use a fresh Commerce baseline or an existing database that has completed baseline adoption. Apply [the standalone publication migration](../migrations/standalone/organization_entity_publications.sql) once per fresh target. Then apply the [classification-based publication migration](../migrations/standalone/organization_entity_publication_without_assignment.sql) once per target, including targets that already have the publication table. Once every Commerce process on that database serves the new contract or has stopped, apply the [legacy-column removal](../migrations/standalone/drop_organization_booking_domain.sql). The drop requires the validated document constraint from the preceding migration.

```sh
psql -X --set=ON_ERROR_STOP=1 --single-transaction \
  --file=migrations/standalone/organization_entity_publications.sql
```

Record the baseline hash, adoption ledger and standalone migration in the release record. A previously applied `0046_organization_entity_configuration.sql` may leave a column on `organizations` and a historical ledger entry. Preserve both. Audit existing assigned and published organizations before switching releases. Verify each maps to the service domain using the Core release mapping. Keep an incompatible target on the prior release until an authorized operator verifies and records the appropriate classification. Preserve documents, revisions, and service override identities. Coordinate the Core and Commerce cutover and pause publication until the two serving releases have converged. Mixed versions can reject template-free service tenants. After cutover, publication rows retain their revisions and document data independently of the retired assignment.

Grant the Commerce application role SELECT on `public.organization_entity_publications`. Grant INSERT, UPDATE and SELECT on that relation only to the trusted platform operator and migration roles. The operator also needs SELECT on the authoritative organization, catalogue and staff relations, and sufficient privileges to obtain SHARE locks on `catalog_items`, `staff` and `staff_services`. Keep operator credentials separate from the web application. The migration assumes the existing Commerce schema resides in `public`. Future Drizzle snapshot generation must account for the standalone table when reconciling changes.

## Owner actions

Apply the [owner publication routines](../migrations/standalone/organization_entity_publication_owner_actions.sql) after the existing publication migrations. Owner actions use the existing Commerce runtime role and connection pool. Grant that role SELECT on the publication table and EXECUTE on the two routines, with its existing read access to authoritative inputs. Keep publication table and routine ownership under a restricted non-login role. The runtime role must have no membership in that role and no direct publication DML or TRUNCATE privileges. Keep PUBLIC execution revoked and platform operator credentials separate.

The actions derive the organization and operator from the active Clerk session and check Commerce owner membership. The write transaction rechecks that mapping and membership under lock, holds the target catalogue and staff rows stable, compares the authoritative snapshot and revision, then commits the exact validated document. The operator CLI retains its separate privileges and lock behavior. A conflict requires the owner to reload the current requirements.

Commerce trusts its runtime SQL principal to invoke publication routines. A caller with arbitrary SQL access as that principal can invoke the routines without the application's Clerk session verification or Core semantic validation. The routines enforce the current organization mapping and Commerce owner membership, revision and document envelope, and direct publication-table writes remain denied. Owner requests and ordinary Commerce requests share the pool, so saturation can delay both.

## Release validator

The Booking Requirements editors, draft validation and publication use `DIALOGCART_SERVING_VALIDATOR_MANIFEST`. Set it to the absolute path of a release-controlled JSON manifest with `release_root`, `python` and `serving_artifacts`. Use the immutable serving Core release and its deployed Linux Python interpreter and dependencies. Compute each serving release's artifact fingerprint in its `src` directory with its interpreter using `-B -m core.config.validate_entity_publication --fingerprint`. Collect those fingerprints from the serving release inventory. Pause admission and drain in-flight publication writes before changing serving releases or their validator manifest. The commit path verifies the manifest again after acquiring its locks. A changed or mixed fingerprint closes publication until the release validator and all serving Core releases converge. Keep publication paused when the deployment inventory cannot establish validator compatibility.

## Operator commands

Set the explicit operator connection variables `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER` and the applicable credential settings. Run:

```sh
./node_modules/.bin/tsx scripts/organization-entity-configuration.ts < command.json
```

All commands include numeric `organization_id` and `action`. The `inspect` action reads the current category, publication and revision. Every write includes the exact `expected_revision` from inspection. A pristine organization has a null token.

- `publish` accepts `document` with `schema_version`, `entities` and `service_overrides`. Successful publication returns a new revision and the IDs of dormant overrides.
- `remove` clears the current document and returns a new token. Use ordinary publication with the new token and currently valid content to restore a configuration.

After success, verify the current document through the authenticated organization details route. A stale token or changed authoritative input requires fresh inspection before preparing another write. Catalogue commit locks have a two-second acquisition timeout. No commit locks are held during validator execution.

GET `/api/internal/organizations/{id}/services?include_retired=true` adds `retired_service_ids` to the active service response. The IDs come from inactive service rows belonging to the requested organization. An override can apply again when its original ID becomes active. A replacement service uses its own ID.

## Local owner publication setup

The existing local `dcart` database needs the publication table and validated classification-based document constraint from the migrations above. Stop Commerce before changing the privileges. From the Commerce directory, run the one-time bootstrap as the local PostgreSQL administrator. Set `web_role` to the existing Commerce `DB_USER` that owns the publication table.

```bash
cd ~/projects/dialogcart/commerce-frontend
sudo -u postgres psql -X -d dcart --set=web_role=testuser \
  --file=./scripts/local-owner-publication.sql
```

The bootstrap installs the accepted owner routines, transfers publication table and routine ownership to a non-login role, and grants the existing runtime role SELECT on the publication table and EXECUTE on the routines. Start Commerce with its existing database settings. For a database already provisioned with the previous split, have the administrator apply the runtime grants and ownership checks above, and retire the superseded login after switching Commerce to the shared pool.

## Local validator manifest

Run `npm run dev` from Commerce with `../dialogcart/.venv/bin/python` installed. Development startup generates a private validator manifest from the sibling checkout and pins that manifest for the lifetime of Next.js. Restart Commerce after edits that change the Core artifact. If running Core for local chat, use the same checkout and interpreter with `.venv/bin/python run.py core` and restart Core after those edits. The editors and publication can run without Core and NLU HTTP services.

For an explicit validator release, export `DIALOGCART_SERVING_VALIDATOR_MANIFEST` in the launch shell before starting Commerce. For a deployed environment, use the release-controlled manifest with fingerprints from the serving inventory.

Open **Settings → Booking Requirements** for business-wide requirements or **Settings → Services → Edit → Booking requirements** for a saved service. The actions use the active organization and verify Commerce owner membership.
