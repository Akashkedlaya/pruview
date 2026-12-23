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

function presignGet(key, filename, disposition = 'inline') {
  const c = cfg()
  return sign(new GetObjectCommand({
    Bucket: c.bucket, Key: key,
    ResponseContentDisposition: `${disposition}; filename="${encodeURIComponent(filename)}"`,
  }), c.previewTtlSeconds)
}

// Independently verifies an uploaded render: size, and SHA-256 — from S3's
// stored checksum when the store returns one, otherwise by reading the
// object back and hashing it. Never treats an ETag as an MD5.
async function verifyObjectSha256(key, expectedSize, expectedSha256Hex) {
  const crypto = require('crypto')
  const c = cfg()
  const head = await s3().send(new HeadObjectCommand({ Bucket: c.bucket, Key: key, ChecksumMode: 'ENABLED' }))
  if (head.ContentLength !== expectedSize) return { ok: false, reason: `size ${head.ContentLength} != ${expectedSize}` }
  const expectedB64 = Buffer.from(expectedSha256Hex, 'hex').toString('base64')
  if (head.ChecksumSHA256) {
    return head.ChecksumSHA256 === expectedB64 ? { ok: true, method: 's3-checksum' } : { ok: false, reason: 'stored SHA-256 mismatch' }
  }
  const obj = await s3().send(new GetObjectCommand({ Bucket: c.bucket, Key: key }))
  const hash = crypto.createHash('sha256')
  for await (const chunk of obj.Body) hash.update(chunk)
  const hex = hash.digest('hex')
  return hex === expectedSha256Hex ? { ok: true, method: 'read-back' } : { ok: false, reason: 'read-back SHA-256 mismatch' }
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

// Deletes a superseded EDITED preview only. The key pattern is enforced here
// so this can never touch originals, references or baseline previews, even
// if the IAM policy were broader than intended.
const EDITED_KEY = /^\d+\/\d+\/edited-previews\/\d+\/v\d+\.jpg$/
async function deleteEditedPreview(key) {
  if (!EDITED_KEY.test(key)) throw new Error('Refusing to delete a non edited-preview key.')
  const { DeleteObjectCommand } = require('@aws-sdk/client-s3')
  await s3().send(new DeleteObjectCommand({ Bucket: cfg().bucket, Key: key }))
}

// Deletes an Auto Edit suggestion preview only (never originals/baselines/recipe renders).
const AUTO_KEY = /^\d+\/\d+\/edited-previews\/\d+\/auto-[0-9a-f-]{36}\.jpg$/
async function deleteAutoPreview(key) {
  if (!AUTO_KEY.test(key)) throw new Error('Refusing to delete a non auto-preview key.')
  const { DeleteObjectCommand } = require('@aws-sdk/client-s3')
  await s3().send(new DeleteObjectCommand({ Bucket: cfg().bucket, Key: key }))
}

// ── Phase 8.1: historical collections ──────────────────────────────────
// {adminId}/historical/{collectionId}/originals/p{photoId}.{ext}
// {adminId}/historical/{collectionId}/archives/{uuid}.zip
const HISTORICAL_KEY = /^\d+\/historical\/\d+\/(originals\/p\d+\.[a-z0-9]{2,5}|archives\/[0-9a-f-]{36}\.zip)$/

// Uploads a local file (an extracted photo) with a known length.
async function putFile(key, filePath, size, contentType) {
  if (!HISTORICAL_KEY.test(key)) throw new Error('Refusing to write outside historical/ keys.')
  const fs = require('fs')
  await s3().send(new PutObjectCommand({
    Bucket: cfg().bucket, Key: key, Body: fs.createReadStream(filePath), ContentLength: size, ContentType: contentType,
  }))
}

async function headSize(key) {
  try {
    const head = await s3().send(new HeadObjectCommand({ Bucket: cfg().bucket, Key: key }))
    return head.ContentLength
  } catch (err) {
    if (err?.name === 'NotFound' || err?.$metadata?.httpStatusCode === 404) return null
    throw err
  }
}

async function uploadPart(key, uploadId, partNumber, body) {
  const out = await s3().send(new UploadPartCommand({ Bucket: cfg().bucket, Key: key, UploadId: uploadId, PartNumber: partNumber, Body: body, ContentLength: body.length }))
  return { partNumber, etag: out.ETag }
}

// Deletes historical-collection objects only (key pattern enforced here, so
// this can never touch project originals, references or Gallery files).
// Missing keys are fine. Returns the number of keys requested.
async function deleteHistoricalKeys(keys) {
  const { DeleteObjectsCommand } = require('@aws-sdk/client-s3')
  for (const k of keys) if (!HISTORICAL_KEY.test(k)) throw new Error(`Refusing to delete a non-historical key: ${k}`)
  for (let i = 0; i < keys.length; i += 1000) {
    const batch = keys.slice(i, i + 1000)
    const out = await s3().send(new DeleteObjectsCommand({ Bucket: cfg().bucket, Delete: { Objects: batch.map(Key => ({ Key })), Quiet: true } }))
    const errs = (out.Errors || []).filter(e => e.Code !== 'NoSuchKey')
    if (errs.length) {
      const e = new Error(`Storage refused to delete ${errs.length} object(s): ${errs[0].Code}`)
      e.code = errs[0].Code
      throw e
    }
  }
  return keys.length
}

module.exports = {
  s3, bucket: () => cfg().bucket, HISTORICAL_KEY, putFile, headSize, uploadPart, deleteHistoricalKeys,
  deleteAutoPreview,
  verifyObjectSha256,
  deleteEditedPreview,
  isConfigured, presignPut, presignGet, createMultipart, presignPart, listParts,
  completeMultipart, abortMultipart, inspectObject,
}
