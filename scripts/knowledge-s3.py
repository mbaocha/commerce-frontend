"""Private, path-style S3 operations for the Commerce storage adapter."""
import json
import os
import sys

import boto3
from botocore.config import Config

env = os.environ
action, key, *extra = sys.argv[1:]
s3 = boto3.client(
    "s3",
    endpoint_url=env["KNOWLEDGE_S3_ENDPOINT"],
    region_name=env["KNOWLEDGE_S3_REGION"],
    aws_access_key_id=env["KNOWLEDGE_S3_ACCESS_KEY_ID"],
    aws_secret_access_key=env["KNOWLEDGE_S3_SECRET_ACCESS_KEY"],
    aws_session_token=env.get("KNOWLEDGE_S3_SESSION_TOKEN") or None,
    config=Config(signature_version="s3v4", s3={"addressing_style": "path"},
                  request_checksum_calculation="when_required",
                  connect_timeout=5, read_timeout=20, retries={"total_max_attempts": 2}),
)
target = dict(Bucket=env["KNOWLEDGE_S3_BUCKET"], Key=key)
attachment = key.startswith("attachments/")
if action == "put":
    metadata = {"ContentType": "image/png", "CacheControl": "private, no-store"} if key.startswith("media/") else {}
    if attachment:
        metadata = {"ContentType": extra[0], "CacheControl": "private, no-store"}
    s3.put_object(**target, Body=sys.stdin.buffer.read(), **metadata)
elif action == "sign" and key.startswith("media/"):
    sys.stdout.write(s3.generate_presigned_url("get_object", Params=target, ExpiresIn=300))
elif action == "get":
    sys.stdout.buffer.write(s3.get_object(**target)["Body"].read(10 * 1024 * 1024 + 1))
elif action == "delete" and not attachment:
    s3.delete_object(**target)
elif action == "list" and attachment:
    # One page of every version and delete marker under a prefix, as [key, version, modified ms].
    page = dict(Bucket=env["KNOWLEDGE_S3_BUCKET"], Prefix=key)
    if extra:
        page.update(KeyMarker=extra[0], VersionIdMarker=extra[1])
    found = s3.list_object_versions(**page)
    rows = found.get("Versions", []) + found.get("DeleteMarkers", [])
    sys.stdout.write(json.dumps({
        "versions": [[row["Key"], row["VersionId"], int(row["LastModified"].timestamp() * 1000)] for row in rows],
        "next": [found["NextKeyMarker"], found.get("NextVersionIdMarker") or ""] if found.get("IsTruncated") else None,
    }))
elif action == "remove" and attachment:
    for version in json.load(sys.stdin):
        s3.delete_object(**target, VersionId=version)
else:
    raise ValueError("Unsupported operation")
