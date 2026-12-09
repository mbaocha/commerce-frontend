# Template-free service onboarding

Create the organization through ordinary onboarding and select a supported service classification without a vertical template. Configure the catalogue and availability in Commerce. Core resolves the service domain from that classification and supplies platform entity defaults. Use the [publication procedure](../ORGANIZATION_ENTITY_PUBLICATION.md) only when the organization needs custom entity configuration. The controlled command below remains available for synthetic catalogue setup and lifecycle verification.

The onboarding command uses the explicit Commerce database connection variables and the same platform operator authority as configuration publication. Grant the operator SELECT on tenant, publication, catalogue, staff, availability, FAQ and booking records. Grant the normal INSERT privileges and sequence access for authoring catalogue, staff, staff links, availability settings, FAQs and indexed chunks. Allow it to lock the organization row and update catalogue rows, and to replace staff links. The application role retains read-only access to publication authority. Run the command from the Commerce checkout with the operator credentials.

```sh
./node_modules/.bin/tsx scripts/template-free-service-onboarding.ts < onboarding.json
```

Start with [an appliance repair manifest](appliance-repair.example.json). Replace the example organization ID with the newly created tenant's ID and adapt the service names, work hours, prices, booking window and questions. Enter time in the tenant's local 24-hour clock. Day numbers range from Sunday (0) through Saturday (6). List only open days and include one eligible staff member per service. Prices use the tenant currency, and initialization sets reservations to zero upfront payment. The command requires no previously authored catalogue, staff, availability or FAQs for that tenant.

The command indexes each FAQ using the Commerce embedding transport before writing the rows. A successful response includes the canonical service and staff IDs and the indexed FAQ count. Verify indexed readiness through an authenticated `POST /api/internal/faq/retrieve`. Use the existing service and staff reads and the service availability endpoint to verify the authored eligibility and booking window.

Publish the entity configuration separately through the existing operator command. The example [appliance configuration](appliance-configuration.example.json) requires a model number for appointment creation. Use only verified IDs from the tenant's service read when adding service-specific overrides. Verify the raw document and stored business classification through authenticated organization details.

The operator can replace an unreferenced active service with a new canonical ID. Pass `action` set to `replace_service`, the `organization_id`, the active `service_id` and a `replacement` object matching the service fields in the example. The command returns the retired and replacement IDs. Staff links and configuration overrides stay attached to the original ID. The existing services interface reports the retired ID when requested. To assign the replacement to staff, pass `action` set to `set_eligibility`, the `organization_id`, the target `staff_id` and the full desired list of active `service_ids` for that member.

Repeat initialization with a different, pristine organization using the same manifest shape and validated entity configuration. The existing authoring workflow continues to require its configured families for templated businesses.
