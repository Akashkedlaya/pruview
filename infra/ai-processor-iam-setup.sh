#!/usr/bin/env bash
# One-time IAM setup for the AI editor's preview processor (Phase 3).
#
# Creates (idempotently) an IAM user whose only permissions are, on the
# private AI-editor bucket:
#   • read  {studio}/{project}/originals/*  and  .../references/*
#   • write {studio}/{project}/previews/*        (Phase 3 baseline previews)
#   • write {studio}/{project}/edited-previews/* (Phase 4 edited previews)
#   • write {studio}/{project}/edited/*          (Phase 5 full-resolution renders)
# No delete, no list, and no write anywhere else — so the processor cannot
# overwrite or delete original photographs, even if compromised.
#
# Usage:  BUCKET=pruview-ai-editor-818321365246 ./infra/ai-processor-iam-setup.sh
# The access key is written to ./ai-processor-credentials.env (chmod 600),
# never printed. Copy its two lines into processor/.env on the server.
set -euo pipefail

BUCKET="${BUCKET:?Set BUCKET, e.g. BUCKET=pruview-ai-editor-818321365246}"
IAM_USER="${IAM_USER:-pruview-ai-processor}"

policy() {
  cat <<EOF
{"Version":"2012-10-17","Statement":[
  {"Sid":"ReadOriginalsAndReferences","Effect":"Allow","Action":["s3:GetObject"],
   "Resource":["arn:aws:s3:::$BUCKET/*/*/originals/*","arn:aws:s3:::$BUCKET/*/*/references/*"]},
  {"Sid":"WritePreviewsOnly","Effect":"Allow","Action":["s3:PutObject"],
   "Resource":["arn:aws:s3:::$BUCKET/*/*/previews/*","arn:aws:s3:::$BUCKET/*/*/edited-previews/*","arn:aws:s3:::$BUCKET/*/*/edited/*"]}
]}
EOF
}

if [ "${1:-}" = "--print-policy" ]; then policy; exit 0; fi

if ! aws iam get-user --user-name "$IAM_USER" >/dev/null 2>&1; then
  aws iam create-user --user-name "$IAM_USER" >/dev/null
  echo "• IAM user $IAM_USER created"
fi
aws iam put-user-policy --user-name "$IAM_USER" --policy-name ai-processor-bucket-access --policy-document "$(policy)"
echo "• Policy: GetObject on originals/ + references/, PutObject on previews/, edited-previews/ and edited/ only (no delete)"

if [ "$(aws iam list-access-keys --user-name "$IAM_USER" --query 'length(AccessKeyMetadata)')" = "0" ]; then
  umask 077
  aws iam create-access-key --user-name "$IAM_USER" \
    --query 'AccessKey.[AccessKeyId,SecretAccessKey]' --output text \
    | awk '{print "AWS_ACCESS_KEY_ID="$1"\nAWS_SECRET_ACCESS_KEY="$2}' > ai-processor-credentials.env
  echo "• Access key written to ./ai-processor-credentials.env (not printed)"
else
  echo "• Access key already exists for $IAM_USER (not creating another)"
fi
