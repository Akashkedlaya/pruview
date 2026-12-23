#!/usr/bin/env bash
# One-time AWS setup for the AI Photo Editor's private storage.
#
# Creates (idempotently):
#   • a dedicated private S3 bucket — NOT the public Gallery bucket
#     (pruview-photos has a public-read bucket policy, so RAW originals
#     must never go there)
#   • Block Public Access (all four settings), bucket-owner-enforced
#     ownership (ACLs disabled), default SSE-S3 encryption, a TLS-only
#     bucket policy
#   • CORS limited to the Pruview origins (PUT/GET, exposes ETag for
#     multipart uploads)
#   • a lifecycle rule that aborts multipart uploads abandoned for 7 days
#     (e.g. a browser tab closed mid-upload)
#   • an IAM user with a least-privilege policy for this bucket only:
#     put/get objects and manage multipart uploads; delete ONLY superseded
#     edited previews (*/*/edited-previews/*, Phase 4 retention) and
#     historical-import objects (*/historical/*, Phase 8.1: deleting a
#     collection, removing an imported archive). No list, no delete of
#     project originals/references/previews, no other bucket.
#
# It does not touch the Gallery bucket or any existing object.
#
# Usage:  BUCKET=pruview-ai-editor-<suffix> ./infra/ai-editor-s3-setup.sh
# The new access key is written to ./ai-editor-credentials.env (chmod 600),
# never printed. Copy its two lines into backend/.env on the server, then
# delete the file.
set -euo pipefail

REGION="${REGION:-ap-south-1}"
BUCKET="${BUCKET:?Set BUCKET, e.g. BUCKET=pruview-ai-editor-818321365246}"
IAM_USER="${IAM_USER:-pruview-ai-editor}"
ORIGINS='["https://pruview.in","https://www.pruview.in"]'

echo "Region: $REGION   Bucket: $BUCKET   IAM user: $IAM_USER"

if aws s3api head-bucket --bucket "$BUCKET" 2>/dev/null; then
  echo "• Bucket exists"
else
  aws s3api create-bucket --bucket "$BUCKET" --region "$REGION" \
    --create-bucket-configuration LocationConstraint="$REGION" \
    --object-ownership BucketOwnerEnforced >/dev/null
  echo "• Bucket created"
fi

aws s3api put-public-access-block --bucket "$BUCKET" --public-access-block-configuration \
  BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
echo "• Block Public Access: all on"

aws s3api put-bucket-ownership-controls --bucket "$BUCKET" \
  --ownership-controls 'Rules=[{ObjectOwnership=BucketOwnerEnforced}]'

aws s3api put-bucket-encryption --bucket "$BUCKET" --server-side-encryption-configuration \
  '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"},"BucketKeyEnabled":true}]}'
echo "• Default encryption: SSE-S3 (AES-256)"

aws s3api put-bucket-policy --bucket "$BUCKET" --policy "$(cat <<EOF
{"Version":"2012-10-17","Statement":[{
  "Sid":"DenyInsecureTransport","Effect":"Deny","Principal":"*","Action":"s3:*",
  "Resource":["arn:aws:s3:::$BUCKET","arn:aws:s3:::$BUCKET/*"],
  "Condition":{"Bool":{"aws:SecureTransport":"false"}}}]}
EOF
)"
echo "• Bucket policy: TLS only"

aws s3api put-bucket-cors --bucket "$BUCKET" --cors-configuration "$(cat <<EOF
{"CORSRules":[{"AllowedOrigins":$ORIGINS,"AllowedMethods":["PUT","GET"],
  "AllowedHeaders":["*"],"ExposeHeaders":["ETag"],"MaxAgeSeconds":3000}]}
EOF
)"
echo "• CORS: $ORIGINS"

aws s3api put-bucket-lifecycle-configuration --bucket "$BUCKET" --lifecycle-configuration \
  '{"Rules":[{"ID":"abort-abandoned-multipart","Status":"Enabled","Filter":{},"AbortIncompleteMultipartUpload":{"DaysAfterInitiation":7}}]}'
echo "• Lifecycle: abort incomplete multipart uploads after 7 days"

# ── least-privilege IAM user ───────────────────────────────────────
if ! aws iam get-user --user-name "$IAM_USER" >/dev/null 2>&1; then
  aws iam create-user --user-name "$IAM_USER" >/dev/null
  echo "• IAM user created"
fi
aws iam put-user-policy --user-name "$IAM_USER" --policy-name ai-editor-bucket-access --policy-document "$(cat <<EOF
{"Version":"2012-10-17","Statement":[{
  "Sid":"EditorObjectAccess","Effect":"Allow",
  "Action":["s3:PutObject","s3:GetObject","s3:AbortMultipartUpload","s3:ListMultipartUploadParts"],
  "Resource":"arn:aws:s3:::$BUCKET/*"},
 {"Sid":"DeleteSupersededEditedPreviewsOnly","Effect":"Allow","Action":["s3:DeleteObject"],
  "Resource":"arn:aws:s3:::$BUCKET/*/*/edited-previews/*"},
 {"Sid":"DeleteHistoricalImportObjects","Effect":"Allow","Action":["s3:DeleteObject"],
  "Resource":"arn:aws:s3:::$BUCKET/*/historical/*"}]}
EOF
)"
echo "• IAM policy: PutObject, GetObject, AbortMultipartUpload, ListMultipartUploadParts on $BUCKET/* only; DeleteObject on edited-previews and historical/ keys"

if [ "$(aws iam list-access-keys --user-name "$IAM_USER" --query 'length(AccessKeyMetadata)')" = "0" ]; then
  umask 077
  aws iam create-access-key --user-name "$IAM_USER" \
    --query 'AccessKey.[AccessKeyId,SecretAccessKey]' --output text \
    | awk '{print "EDITOR_AWS_ACCESS_KEY_ID="$1"\nEDITOR_AWS_SECRET_ACCESS_KEY="$2}' > ai-editor-credentials.env
  echo "• Access key written to ./ai-editor-credentials.env (not printed)"
else
  echo "• Access key already exists for $IAM_USER (not creating another)"
fi

echo "Done. Add to backend/.env:  EDITOR_S3_BUCKET=$BUCKET  EDITOR_S3_REGION=$REGION  + the two lines in ai-editor-credentials.env"
