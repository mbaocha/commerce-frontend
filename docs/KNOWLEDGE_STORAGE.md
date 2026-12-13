# Knowledge file storage

The authenticated upload route supplies the organization ID. PDF, DOCX and TXT
validation, indexing and document authorization stay in Commerce. There is no
separate customer attachment upload path in this checkout.

KNOWLEDGE_STORAGE defaults to local for development and integration. Preserve
the absolute application working directory and mount uploads persistently when
retaining local records. Existing local references remain local. Changing the
write backend does not migrate old files. Keep their mount until migration,
content verification and reference updates are complete.

For production set KNOWLEDGE_STORAGE=s3 explicitly. Include scripts/knowledge-s3.py
and scripts/requirements-storage.txt in the Commerce image and install those
requirements in a Python environment accessible to the Next.js server. Set
KNOWLEDGE_S3_PYTHON to its interpreter (default python3). Use these server-only
runtime variables with a private, path-style, Signature V4 compatible service.

- KNOWLEDGE_S3_ENDPOINT (HTTPS), KNOWLEDGE_S3_REGION, KNOWLEDGE_S3_BUCKET
- KNOWLEDGE_S3_ACCESS_KEY_ID, KNOWLEDGE_S3_SECRET_ACCESS_KEY
- KNOWLEDGE_S3_SESSION_TOKEN when using temporary credentials

Use a dedicated bucket per environment, with public access disabled, encryption
and version protection. Grant only GetObject, PutObject and DeleteObject under
knowledge/ to the Commerce identity. Use different credentials for backups.
Keys use knowledge/<organization ID>/<UUID>. Stored references are opaque and
carry no access credentials. Keep the bucket mapping stable. Missing S3 settings
fail the operation. No automatic filesystem fallback occurs.

For a local signed-request test set RUN_STORAGE_S3_TEST=1 and run
`npm test -- src/utils/storage.test.ts` with the configured interpreter.
The loopback stub uses synthetic credentials. Verify the private bucket policy,
tenant isolation and recovery of retained versions before production.
