#!/bin/sh
# Prepares the S3 store at every start (docker-compose.yml, s3-init). Repeating it changes nothing.
set -eu

# A change-me left from .env.example is a password everyone knows (init-env.sh fills them).
for value in "$S3_ROOT_USER" "$S3_ROOT_PASSWORD" "$S3_API_ACCESS_KEY" "$S3_API_SECRET_KEY"; do
  if [ "$value" = change-me ]; then
    echo 's3-init: an S3 key is still change-me: run init-env.sh' >&2
    exit 1
  fi
done

mc alias set store http://s3:9000 "$S3_ROOT_USER" "$S3_ROOT_PASSWORD" >/dev/null

# The bucket, readable by anyone who has a file's address (like R2's public domain): the
# addresses carry a random id. Only reading an object: `mc anonymous set download` would also let
# anyone list the bucket, every file of everyone.
mc mb --ignore-existing store/klang-attachments
cat > /tmp/public-read.json <<'POLICY'
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "AWS": ["*"] },
      "Action": ["s3:GetObject"],
      "Resource": ["arn:aws:s3:::klang-attachments/*"]
    }
  ]
}
POLICY
mc anonymous set-json /tmp/public-read.json store/klang-attachments

# Uploads that were never confirmed (still under pending/) go away after a day. `ilm import`
# replaces the whole configuration, so the rule is never doubled.
echo '{"Rules":[{"ID":"pending","Status":"Enabled","Filter":{"Prefix":"pending/"},"Expiration":{"Days":1}}]}' |
  mc ilm import store/klang-attachments

# The evidence of the staff's restricted decisions (child safety, terrorism) and the files of a
# reported message deleted by its author: a private bucket, never readable without a key. The
# API copies there before removing anything (R2_EVIDENCE_BUCKET); without it, the panel can't take
# those decisions.
mc mb --ignore-existing store/klang-private-evidence

# The API's key: read, write and delete in these two buckets, nothing else (never the root one).
cat > /tmp/klang-api.json <<'POLICY'
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "s3:GetObject",
        "s3:PutObject",
        "s3:DeleteObject",
        "s3:AbortMultipartUpload",
        "s3:ListMultipartUploadParts"
      ],
      "Resource": ["arn:aws:s3:::klang-attachments/*", "arn:aws:s3:::klang-private-evidence/*"]
    },
    {
      "Effect": "Allow",
      "Action": ["s3:ListBucket", "s3:ListBucketMultipartUploads", "s3:GetBucketLocation"],
      "Resource": ["arn:aws:s3:::klang-attachments", "arn:aws:s3:::klang-private-evidence"]
    }
  ]
}
POLICY
mc admin policy create store klang-api /tmp/klang-api.json >/dev/null
mc admin user add store "$S3_API_ACCESS_KEY" "$S3_API_SECRET_KEY" >/dev/null
mc admin policy attach store klang-api --user "$S3_API_ACCESS_KEY" >/dev/null 2>&1 || true
echo 'S3 store ready.'
