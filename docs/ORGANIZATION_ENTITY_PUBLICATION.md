# Organization entity configuration publication

Commerce persists the current organization configuration and the explicit service-domain assignment. Core owns semantic validation and consumes publication through authenticated organization details. The operator tool runs locally from the Commerce release and takes one JSON command on standard input.

## Migration and roles

Use a fresh Commerce baseline or an existing database that has completed baseline adoption. Apply [the standalone publication migration](../migrations/standalone/organization_entity_publications.sql) once per target before enabling the new application code.

```sh
psql -X --set=ON_ERROR_STOP=1 --single-transaction \
  --file=migrations/standalone/organization_entity_publications.sql
```

Record the baseline hash, adoption ledger and standalone migration in the release record. A previously applied `0046_organization_entity_configuration.sql` may leave a column on `organizations` and a historical ledger entry. Preserve both. Publication starts with an empty authority table and requires explicit assignment and validation of any content intended for publication.

Grant the Commerce application role SELECT on `public.organization_entity_publications`. Grant INSERT, UPDATE and SELECT on that relation only to the trusted platform operator and migration roles. The operator also needs SELECT on the authoritative organization, catalogue and staff relations, UPDATE on `public.organizations` for controlled category changes, and sufficient privileges to obtain SHARE locks on `catalog_items`, `staff` and `staff_services`. Keep operator credentials separate from the web application. The migration assumes the existing Commerce schema resides in `public`. Future Drizzle snapshot generation must account for the standalone table when reconciling changes.

## Release validator

For publishing and setting an explicit assignment, set `DIALOGCART_SERVING_VALIDATOR_MANIFEST` to the absolute path of a release-controlled JSON manifest with `release_root`, `python` and `serving_artifacts`. Use the immutable serving Core release and its deployed Linux Python interpreter and dependencies. Compute each serving release's artifact fingerprint in its `src` directory with its interpreter using `-B -m core.config.validate_entity_publication --fingerprint`. Collect those fingerprints from the serving release inventory. A changed or mixed fingerprint closes publication until the release validator and all serving Core releases converge. Keep publication paused when the deployment inventory cannot establish validator compatibility.

## Operator commands

Set the explicit operator connection variables `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER` and the applicable credential settings. Run:

```sh
./node_modules/.bin/tsx scripts/organization-entity-configuration.ts < command.json
```

All commands include numeric `organization_id` and `action`. The `inspect` action reads the current domain, category, publication and revision. Every write includes the exact `expected_revision` from inspection. A pristine organization has a null token.

- `set_assignment` accepts `booking_domain` of `service` or null and a `business_category_id` matching the intended template or null. A published document requires removal before clearing the assignment.
- `publish` accepts `document` with `schema_version`, `entities` and `service_overrides`. Successful publication returns a new revision and the IDs of dormant overrides.
- `remove` clears the current document and returns a new token. Use ordinary publication with the new token and currently valid content to restore a configuration.

After success, verify the current document through the authenticated organization details route. A stale token or changed authoritative input requires fresh inspection before preparing another write. Catalogue commit locks have a two-second acquisition timeout. No commit locks are held during validator execution.

GET `/api/internal/organizations/{id}/services?include_retired=true` adds `retired_service_ids` to the active service response. The IDs come from inactive service rows belonging to the requested organization. An override can apply again when its original ID becomes active. A replacement service uses its own ID.

## Activate an existing organization

Send one `activate` command to assign the service domain and optionally publish a
document in the same validated transaction. The command keeps the stored business
category. For an organization with no publication revision, omit
`expected_revision`. Otherwise, supply the revision from `inspect`.
Omitting `document` preserves any existing publication.

```sh
jq -n --argjson id "$ORG_ID" '{action:"activate", organization_id:$id}' |
  ./node_modules/.bin/tsx scripts/organization-entity-configuration.ts
```

To include a document, supply `--slurpfile document configuration.json` to
`jq` and use
`{action:"activate", organization_id:$id, document:$document[0]}`.
Verify the assignment and document through authenticated organization details.

For one local Core checkout, generate the manifest from the same source and
interpreter used by the local Core process:

```sh
export DIALOGCART_SERVING_VALIDATOR_MANIFEST="$(mktemp)"
(cd ../dialogcart/src &&
  ../.venv/bin/python -B -m core.config.validate_entity_publication --local-manifest
) > "$DIALOGCART_SERVING_VALIDATOR_MANIFEST"
```

For a deployed environment, use the release-controlled manifest with fingerprints
from the serving inventory.
