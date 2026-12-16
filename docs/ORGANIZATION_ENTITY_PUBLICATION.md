# Organization entity configuration publication

Commerce persists the current organization configuration and its revision. Core owns semantic validation and consumes publication through authenticated organization details. The operator tool runs locally from the Commerce release and takes one JSON command on standard input.

## Migration and roles

Install or adopt the [Commerce release migrations](COMMERCE_MIGRATIONS.md).
The release journal provisions the publication table, owner routines and runtime
permissions. Verify the runtime cutover and coordinate the Commerce and Core
release compatibility check before enabling publication.

## Owner actions

Owner actions use the Commerce runtime pool as `dcart_app`, with SELECT on the publication table and EXECUTE on the two owner routines. The restricted `dcart_publication_owner` role owns the table and routines. The runtime role has no membership in that role and no direct publication DML or TRUNCATE privileges. Keep PUBLIC execution revoked and platform operator credentials separate.

The actions derive the organization and operator from the active Clerk session and check Commerce owner membership. The write transaction rechecks that mapping and membership under lock, holds the target catalogue and staff rows stable, compares the authoritative snapshot and revision, then commits the exact validated document. The operator CLI retains its separate privileges and lock behavior. A conflict requires the owner to reload the current requirements.

Commerce trusts its runtime SQL principal to invoke publication routines. A caller with arbitrary SQL access as that principal can invoke the routines without the application's Clerk session verification or Core semantic validation. The routines enforce the current organization mapping and Commerce owner membership, revision and document envelope, and direct publication-table writes remain denied. Owner requests and ordinary Commerce requests share the pool, so saturation can delay both.

## Release validator

The Booking Requirements editors, draft validation and publication use `DIALOGCART_SERVING_VALIDATOR_MANIFEST`. Set it to the absolute path of a release-controlled JSON manifest with `release_root`, `python` and `serving_artifacts`. Use the immutable serving Core release and its deployed Linux Python interpreter and dependencies. Compute each serving release's artifact fingerprint in its `src` directory with its interpreter using `-B -m core.config.validate_entity_publication --fingerprint`. Collect those fingerprints from the serving release inventory. Pause admission and drain in-flight publication writes before changing serving releases or their validator manifest. The commit path verifies the manifest again after acquiring its locks. A changed or mixed fingerprint closes publication until the release validator and all serving Core releases converge. Keep publication paused when the deployment inventory cannot establish validator compatibility.

After draining publication writes and collecting every serving fingerprint, generate or refresh the manifest from the validator release's `src` directory. Run as the account that supplies the manifest to Commerce, or arrange read access for Commerce when provisioning the deployment.

```sh
../.venv/bin/python -B -m core.config.validate_entity_publication \
  --release-manifest "$DIALOGCART_SERVING_VALIDATOR_MANIFEST" "$core_fingerprint"
```

Pass one fingerprint per serving Core release. The generator requires every supplied fingerprint to match the validator release and replaces the file atomically on success. Use a deployment-controlled directory. Resume publication after verifying the Commerce runtime can read the file and invoke its validator. `npm run start` uses the explicitly configured release manifest.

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

Use the [migration and runtime cutover procedure](COMMERCE_MIGRATIONS.md#runtime-cutover-and-permission-checks)
for local `dcart`. An adopted database gets the publication routines and grants
from the release journal.

## Local validator manifest

Run `npm ci` from Commerce and install the sibling DialogCart Python requirements into `../dialogcart/.venv`. Start Commerce with `npm run dev`. Development startup generates a private validator manifest from the sibling checkout and pins it for the lifetime of Next.js. Restart Commerce after edits that change the Core artifact to regenerate it automatically. If running Core for local chat, use the same checkout and interpreter with `.venv/bin/python run.py core` and restart Core after those edits. The editors and publication can run without Core and NLU HTTP services.

For an explicit validator release, export `DIALOGCART_SERVING_VALIDATOR_MANIFEST` in the launch shell before starting Commerce. For a deployed environment, use the release-controlled manifest with fingerprints from the serving inventory.

Open **Settings → Booking Requirements** for business-wide requirements or **Settings → Services → Edit → Booking requirements** for a saved service. The actions use the active organization and verify Commerce owner membership.
