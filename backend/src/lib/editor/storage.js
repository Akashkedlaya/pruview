// S3 access for the AI Photo Editor. Uses its own bucket (EDITOR_S3_BUCKET)
// and optionally its own least-privilege credentials, completely separate
// from the public Gallery bucket in src/lib/s3.js.
//
// Uploads never pass through this server: it only signs short-lived URLs,
// and the browser sends file bytes straight to S3. Phase 2 never deletes
// objects.
const {
  S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand,
  CreateMultipartUploadCommand, UploadPartCommand, ListPartsCommand,
  CompleteMultipartUploadCommand, AbortMultipartUploadCommand,
} = require('@aws-sdk/client-s3')
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner')
const { load } = require('./config')
const { detectFormat, SIGNATURE_BYTES } = require('./fileSignature')

let client = null
let clientConfigKey = ''

function cfg() { return load() }

function s3() {
  const c = cfg()
  const key = `${c.region}|${c.endpoint}|${c.forcePathStyle}`
  if (client && key === clientConfigKey) return client
  const accessKeyId     = process.env.EDITOR_AWS_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID
  const secretAccessKey = process.env.EDITOR_AWS_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY
  client = new S3Client({
    region: c.region,
    endpoint: c.endpoint,
    forcePathStyle: c.forcePathStyle,
    // Fall back to the default provider chain (instance role etc.) when no
    // static keys are configured.
    credentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : undefined,
    // SDK >= 3.729 otherwise bakes a CRC32 of an *empty* body into every
    // presigned PUT/UploadPart URL, and S3 rejects the browser's real bytes
    // with "Value for x-amz-checksum-crc32 header is invalid". Integrity is
    // checked after upload instead (size + content signature, multipart ETags).
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  })
  clientConfigKey = key
  return client
}

function isConfigured() { return !!cfg().bucket }

function sign(command, expiresIn = cfg().presignTtlSeconds) {
  return getSignedUrl(s3(), command, { expiresIn })
}

function presignPut(key) {
  return sign(new PutObjectCommand({ Bucket: cfg().bucket, Key: key }))
}

function presignGet(key, filename) {
  const c = cfg()
  return sign(new GetObjectCommand({
    Bucket: c.bucket, Key: key,
    ResponseContentDisposition: `inline; filename="${encodeURIComponent(filename)}"`,
  }), c.previewTtlSeconds)
}

async function createMultipart(key) {
  const out = await s3().send(new CreateMultipartUploadCommand({ Bucket: cfg().bucket, Key: key }))
  return out.UploadId
}

function presignPart(key, uploadId, partNumber) {
  return sign(new UploadPartCommand({ Bucket: cfg().bucket, Key: key, UploadId: uploadId, PartNumber: partNumber }))
}

// Returns null if the multipart upload no longer exists (completed/aborted/expired).
async function listParts(key, uploadId) {
  const parts = []
  let marker
  try {
    do {
      const out = await s3().send(new ListPartsCommand({
        Bucket: cfg().bucket, Key: key, UploadId: uploadId, PartNumberMarker: marker,
      }))
      for (const p of out.Parts || []) parts.push({ partNumber: p.PartNumber, etag: p.ETag, size: p.Size })
      marker = out.IsTruncated ? out.NextPartNumberMarker : undefined
    } while (marker)
  } catch (err) {
    if (err?.name === 'NoSuchUpload' || err?.$metadata?.httpStatusCode === 404) return null
    throw err
  }
  return parts
}

async function completeMultipart(key, uploadId, parts) {
  await s3().send(new CompleteMultipartUploadCommand({
    Bucket: cfg().bucket, Key: key, UploadId: uploadId,
    MultipartUpload: { Parts: parts.map(p => ({ PartNumber: p.partNumber, ETag: p.etag })) },
  }))
}

async function abortMultipart(key, uploadId) {
  try {
    await s3().send(new AbortMultipartUploadCommand({ Bucket: cfg().bucket, Key: key, UploadId: uploadId }))
  } catch (err) {
    if (err?.name !== 'NoSuchUpload' && err?.$metadata?.httpStatusCode !== 404) throw err
  }
}

// Reads back what actually landed in S3: its size and leading bytes.
// Returns { exists: false } when the object isn't there (yet).
async function inspectObject(key) {
  const c = cfg()
  let size
  try {
    const head = await s3().send(new HeadObjectCommand({ Bucket: c.bucket, Key: key }))
    size = head.ContentLength
  } catch (err) {
    if (err?.name === 'NotFound' || err?.$metadata?.httpStatusCode === 404) return { exists: false }
    throw err
  }
  const obj = await s3().send(new GetObjectCommand({ Bucket: c.bucket, Key: key, Range: `bytes=0-${SIGNATURE_BYTES - 1}` }))
  const head = Buffer.from(await obj.Body.transformToByteArray())
  return { exists: true, size, format: detectFormat(head) }
}

module.exports = {
  isConfigured, presignPut, presignGet, createMultipart, presignPart, listParts,
  completeMultipart, abortMultipart, inspectObject,
}
