#!/usr/bin/env bash
# Phase 8.1 — updates ONLY the AI editor IAM user's inline policy so the
# backend can delete historical-import objects (*/historical/*): deleting a
# collection and removing an imported ZIP archive. Nothing else changes —
# no bucket settings, no keys. Run once, after approval:
#
#   BUCKET=pruview-ai-editor-<suffix> ./infra/ai-editor-historical-iam.sh
#
# Keep this policy identical to the one in ai-editor-s3-setup.sh.
set -euo pipefail
BUCKET="${BUCKET:?Set BUCKET, e.g. BUCKET=pruview-ai-editor-818321365246}"
IAM_USER="${IAM_USER:-pruview-ai-editor}"

aws iam put-user-policy --user-name "$IAM_USER" --policy-name ai-editor-bucket-access --policy-document "$(cat <<JSON
{"Version":"2012-10-17","Statement":[{
  "Sid":"EditorObjectAccess","Effect":"Allow",
  "Action":["s3:PutObject","s3:GetObject","s3:AbortMultipartUpload","s3:ListMultipartUploadParts"],
  "Resource":"arn:aws:s3:::$BUCKET/*"},
 {"Sid":"DeleteSupersededEditedPreviewsOnly","Effect":"Allow","Action":["s3:DeleteObject"],
  "Resource":"arn:aws:s3:::$BUCKET/*/*/edited-previews/*"},
 {"Sid":"DeleteHistoricalImportObjects","Effect":"Allow","Action":["s3:DeleteObject"],
  "Resource":"arn:aws:s3:::$BUCKET/*/historical/*"}]}
JSON
)"
echo "• IAM policy for $IAM_USER updated: DeleteObject now also allowed on $BUCKET/*/historical/*"
aws iam get-user-policy --user-name "$IAM_USER" --policy-name ai-editor-bucket-access --query 'PolicyDocument.Statement[].Sid' --output text
