# FAQ retrieval booking domains

`POST /api/internal/faq/retrieve` retains the existing internal API authorization path.

Request:

```json
{ "organization_id": 1, "query": "What services do you offer?", "booking_domains": ["service"] }
```

`organization_id` is a positive integer; `query` is a nonempty string.
`booking_domains` is optional. When supplied it must be a nonempty array containing
only `service` and/or `reservation`. Duplicate values are harmless. Invalid bodies
return 422; malformed JSON returns 400; unknown organizations return 404.
Domains are never inferred from query text, category, or catalog contents.

Success response retains the `{success:true,data:{chunks,structured_context,no_hit},message:null}`
envelope. Chunks retain `id`, `source_type`, `source_id`, `content`, and `score`.
The similarity threshold remains 0.55 and top-k remains 5.

The structured context retains business_name, business_phone, business_about,
country, hours, cancellation_policy, and rescheduling_policy in every scope.
Catalog entries retain their `name`, `type`, and `config` projection:

| Scope | services | reservations | extras |
| --- | --- | --- | --- |
| service | Active services | Empty | Empty |
| reservation | Empty | Active rooms | Active reservation extras |
| service + reservation | Active services | Active rooms | Active reservation extras |
| Omitted (legacy) | Active services | Active rooms | Field omitted, as before |

All reservation extras in the organization are considered applicable: the current
catalog groups extras by reservation type and canonical key `extra`, without a
room-specific applicability relation in this projection.

Domain filtering uses chunk source types (`service` for service, `room` for
reservation) in SQL before similarity ordering and LIMIT. Catalog chunks must
reference an active item belonging to the requested organization. This also
suppresses stale inactive or cross-organization catalog references for legacy
requests. Shared `qa` and `document` chunks remain eligible in every scope.

## Backward compatibility and limitations

Omitting booking_domains temporarily preserves mixed-domain retrieval and the
existing structured-context shape. Unscoped retrieval is unsuitable for
conversations restricted to one booking domain; callers must send explicit domains.

Documents and QA have no domain metadata. Their contents can mention either domain
and may occupy top-k slots even in scoped requests. Strict separation of those
contents requires future ingestion metadata and/or splitting shared documents;
this endpoint does not infer domain tags from their text.
