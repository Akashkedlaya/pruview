# AI Photo Editor — Phase 2 (projects + direct-to-S3 uploads)

Photographers create an editing project, upload reference images and import
RAW/JPEG/PNG photographs **straight from the browser to a private S3 bucket**.
No AI processing happens yet. Projects end in `UPLOADED` status, ready for the
editing engine in a later phase.

## Architecture

```
Browser (Next.js)                     Backend (Express)                 Private S3 bucket
─────────────────                     ─────────────────                 ─────────────────
New Project ── POST /projects ──────▶ validate, create rows, keys
upload manager ─ POST …/upload ─────▶ presign PUT  /  create multipart
               ─ PUT bytes ──────────────────────────────────────────▶ {adminId}/{projectId}/originals/{uuid}.cr3
               ─ POST …/confirm ────▶ HEAD + read first 64 bytes ◀──── verify size + content signature
                                      mark UPLOADED, derive project status
```

- **Files never pass through the backend.** It only signs short-lived URLs
  (15 min by default) and then verifies what landed in S3.
- **Object keys:** `{adminId}/{projectId}/references/{uuid}.{ext}` and
  `…/originals/{uuid}.{ext}`. `previews/` and `edited/` are reserved for later
  phases. UUIDs mean duplicate filenames never collide. Originals are stored
  byte-for-byte and never modified.
- **Separate from Gallery.** The Gallery bucket (`pruview-photos`) is public-read,
  so the editor uses its own bucket, S3 client and (optionally) credentials:
  `backend/src/lib/editor/storage.js`. Gallery code is unchanged.
- **Uploads (browser, `frontend/app/admin/editor/lib/uploadManager.ts`):**
  - 3–5 files at a time (`EDITOR_UPLOAD_CONCURRENCY`, default 4).
  - Files ≥ 32 MB use multipart upload with 16 MB parts.
  - Failed requests are retried up to 5 times with exponential backoff and
    jitter. Each attempt gets fresh URLs, so expired links recover.
  - Multipart uploads resume from the parts S3 already has.
  - You can cancel a file, cancel all, retry a file or retry all failed.
  - Time remaining is calculated from throughput measured over a 10-second window.
- **Persistence and refresh.** Every confirmed file is recorded server-side.
  After a reload, the project page lists files still "Needs file". Re-selecting
  them (or the whole folder) resumes only those. Files are matched by
  `name:size:lastModified`, so uploaded ones are skipped.
  - Uploads run only while the tab is open. The UI says so and warns before
    the tab is closed. Nothing claims uploads continue after the browser closes.
- **Project status** (derived server-side, never set by the client):

  | Status | When |
  |---|---|
  | `UPLOADED` | Every reference and every registered photo is uploaded and verified, and the 3 required categories are covered |
  | `UPLOAD_FAILED` | Any file failed (after retries, or failed verification) |
  | `UPLOADING` | Anything uploaded or in progress |
  | `DRAFT` | Nothing started |

## Database

Three new tables: `EditingProject`, `ReferenceImage` and `ProjectPhoto`.

- **Migration:** `prisma/sql/20261128_add_ai_editor.sql`. It is purely additive:
  `CREATE TABLE`, indexes and foreign keys only.
- **Runner:** `prisma/apply-ai-editor-migration.js`. It runs in one
  transaction and does nothing if the tables already exist.
- **Ownership:** `EditingProject.adminId` points to `Admin`, the studio/tenant,
  as in all other business data. `createdById` points to the `User` who created
  the project.
- **Indexes:**
  - `EditingProject(adminId, createdAt)`
  - `ReferenceImage(projectId)`
  - `ProjectPhoto(projectId, status)`
  - unique `ProjectPhoto(projectId, clientFileKey)`, which de-duplicates files and makes resume possible
  - unique `s3Key` on both file tables

## API

All endpoints are under `/api/editor`. They need `Authorization: Bearer <token>`.

- **Ownership.** Every route loads the project scoped to the caller's studio.
  Another studio's project returns `404`, the same as a missing one. Photo and
  reference IDs are looked up within that project, so IDs can't be swapped
  across projects.

| Method & path | Purpose |
|---|---|
| `GET /config` | Limits, accepted formats, upload concurrency, `configured` flag |
| `GET /projects` | List the studio's projects with counts and bytes |
| `POST /projects` | Create a project. Body: `{ name, references:[{category, context, filename, sizeBytes}], photos:[{filename, sizeBytes, clientFileKey}] }` |
| `GET /projects/:id` | Details, per-file status, summary (used for refresh and polling) |
| `POST /projects/:id/photos` | Register more photos. Already-known `clientFileKey`s are returned, not duplicated |
| `POST /projects/:id/photos/:photoId/upload` | Start or resume an upload. Returns `{mode:'single', url}`, or `{mode:'multipart', partSize, partCount, uploadedParts}`, or `{status:'UPLOADED'}` |
| `POST /projects/:id/photos/:photoId/parts` | `{partNumbers}` returns fresh signed part URLs (max 200 per call) |
| `POST /projects/:id/photos/:photoId/complete` | `{parts:[{partNumber, etag}]}` completes the multipart upload, then verifies. Idempotent |
| `POST /projects/:id/photos/:photoId/confirm` | Verify after a single PUT. Idempotent |
| `POST /projects/:id/photos/:photoId/abort` | Cancel. Aborts the multipart upload and sets the photo back to `PENDING` |
| `POST /projects/:id/photos/:photoId/fail` | `{error}`: the browser gave up after retries |
| `DELETE /projects/:id/photos/:photoId` | Remove a photo from the project |
| `POST /projects/:id/references` | Add a reference. Returns `{reference, url}` |
| `POST /projects/:id/references/:refId/upload-url` | Fresh URL. With `{filename, sizeBytes}` it replaces the image (new key) |
| `POST /projects/:id/references/:refId/confirm` | Verify in S3. Idempotent |
| `PATCH /projects/:id/references/:refId` | `{category?, context?}` |
| `DELETE /projects/:id/references/:refId` | Remove a reference |
| `GET /projects/:id/references/:refId/preview-url` | Short-lived signed GET (5 min) for thumbnails |

**Errors:**

| Status | Meaning |
|---|---|
| `400` | Validation failed (`missingCategories` is included when relevant) |
| `401` | Not logged in |
| `404` | Not found, or not yours |
| `409` | Not in storage yet, or parts missing (retryable) |
| `413` | Size or quota limit |
| `422` | Verification failed: wrong size, or content doesn't match the extension |
| `503` | Storage not configured |

**Verification:**
1. Read the object's size (HEAD) and compare it with the declared size.
2. Read the first 64 bytes and check them against the extension. Supported
   signatures: JPEG, PNG, WebP, TIFF-based RAW (NEF/ARW/DNG), CR2, CR3, RAF,
   ORF and RW2.

This proves the file is in the right format, not that a RAW file can be decoded.

## Environment variables (backend)

| Name | Default | Notes |
|---|---|---|
| `EDITOR_S3_BUCKET` | — | **Required.** The editor returns 503 until it is set |
| `EDITOR_S3_REGION` | `AWS_REGION` | |
| `EDITOR_AWS_ACCESS_KEY_ID` / `EDITOR_AWS_SECRET_ACCESS_KEY` | falls back to `AWS_*` | Use the least-privilege user from `infra/ai-editor-s3-setup.sh` |
| `EDITOR_S3_ENDPOINT`, `EDITOR_S3_FORCE_PATH_STYLE` | — | Local testing only (LocalStack/MinIO) |
| `EDITOR_PRESIGN_TTL_SECONDS` | 900 | Upload URL lifetime (60–3600) |
| `EDITOR_PREVIEW_TTL_SECONDS` | 300 | Thumbnail URL lifetime |
| `EDITOR_MAX_FILE_BYTES` | 500 MB | Per photograph (must be < 2 GiB) |
| `EDITOR_MAX_REFERENCE_BYTES` | 50 MB | Per reference image |
| `EDITOR_MAX_PHOTOS_PER_PROJECT` | 3000 | |
| `EDITOR_MAX_REFERENCES` | 20 | |
| `EDITOR_MAX_PROJECT_BYTES` | 300 GB | |
| `EDITOR_MAX_STUDIO_BYTES` | 2000 GB | Studio-wide quota |
| `EDITOR_MULTIPART_THRESHOLD_BYTES` | 32 MB | Files at or above this size use multipart |
| `EDITOR_MULTIPART_PART_BYTES` | 16 MB | Minimum 5 MB. Increased automatically to stay under 10,000 parts |
| `EDITOR_UPLOAD_CONCURRENCY` | 4 | Files uploaded at once by the browser (1–8) |

The frontend needs no new variables. It reads limits from `GET /api/editor/config`.

## AWS setup

Run `BUCKET=<name> ./infra/ai-editor-s3-setup.sh` once. It is idempotent and
does not touch the Gallery bucket. It sets up:

- **The bucket:**
  - a private bucket with all four Block Public Access settings on and ACLs disabled
  - SSE-S3 encryption at rest
  - a TLS-only bucket policy
  - CORS for `https://pruview.in` and `https://www.pruview.in` (PUT/GET, exposing `ETag`)
  - a lifecycle rule that aborts multipart uploads abandoned for 7 days
- **Access:** an IAM user limited to `s3:PutObject`, `s3:GetObject`,
  `s3:AbortMultipartUpload` and `s3:ListMultipartUploadParts` on that bucket
  only. It has no delete or list permissions and no access to other buckets.

## Deploying (after approval)

1. Run the AWS setup script and add the four `EDITOR_*` lines to `backend/.env`
   on the server.
2. Merge to `main`. The GitHub Action rebuilds the containers.
3. On the server, run:
   `docker exec pruview-backend node prisma/apply-ai-editor-migration.js`
   This only adds new tables.

## Tests

- **Backend unit tests:** `cd backend && npm test`. Covers file signatures,
  status rules and config limits. Integration tests are skipped unless configured.
- **Backend integration tests (26):** start Postgres with pgvector and LocalStack
  S3 (`S3_SKIP_SIGNATURE_VALIDATION=0`), create the bucket, run `prisma db push`, then:
  ```
  EDITOR_TEST_DATABASE_URL=postgresql://postgres:test@localhost:55432/postgres \
  EDITOR_TEST_S3_ENDPOINT=http://localhost:54566 EDITOR_TEST_S3_BUCKET=pruview-editor-test \
  npm run test:integration
  ```
- **Frontend unit tests:** `cd frontend && npm test`. Covers validation, formats,
  backoff, throughput and time remaining.

## Known limitations

- **Uploads need the tab open.** They pause if the tab is closed or reloaded.
  Resuming means re-selecting the files, because browsers don't keep file access
  across reloads.
- **Format checks are signature-only.** Content verification proves the file
  format from the leading bytes, not that a RAW file decodes or is undamaged.
  Byte-level integrity relies on the S3 size check and multipart ETags, not on a
  full-file checksum.
- **Removed files aren't deleted from S3.** Phase 2 never deletes objects, so
  removed or replaced files remain in the bucket. A cleanup job belongs in a
  later phase.
- **Studio quota is not atomic.** It is checked when files are registered, so
  two simultaneous requests could slightly overshoot it.

---

# Phase 3 — RAW preview processing

**Status:** implemented and tested locally. It is **not active in production.**
It is behind two switches: the processor isn't started by the default deploy,
and `EDITOR_PROCESSING_ENABLED` defaults to off.

## Architecture

```
Browser ── POST /api/editor/projects/:id/previews ──▶ Node backend (auth, ownership)
                                                        │ inserts ProcessingJob rows (PostgreSQL)
                                                        ▼
                                       JobRunner (in the backend process)
                                       claims jobs: FOR UPDATE SKIP LOCKED + lease
                                                        │ HMAC-signed HTTP (internal network)
                                                        ▼
                                       processor (Python, docker-compose.processing.yml)
                                       S3 GET original → ExifTool + LibRaw → JPEG → S3 PUT previews/
                                                        │ {preview, metadata, metrics}
                                                        ▼
                         Node writes the result (fenced: same worker + attempt) → ProjectPhoto
Browser polls GET …/processing every 3 s while jobs are active; thumbnails use signed GET URLs.
```

- **Persistent jobs:**
  - Each job has a UUID. There is one row per `(kind, photo)` or
    `(kind, reference)`, and unique constraints make Generate Previews idempotent.
  - Jobs run independently of the browser. If the backend restarts, a job's
    lease expires and it is reclaimed.
  - Retryable errors back off exponentially (15 s, 60 s, 4 min) up to
    `EDITOR_PROCESSING_MAX_ATTEMPTS`. Corrupt or unsupported files fail
    immediately and can be retried manually.
- **Status fields:** upload status (`status`) and processing status
  (`processingStatus`) are separate columns. Processing statuses are `PENDING`,
  `QUEUED`, `PROCESSING`, `PREVIEW_READY` and `PROCESSING_FAILED`. References
  get a `validationStatus`: `PENDING`, `QUEUED`, `PROCESSING`, `VALID` or `INVALID`.
- **Previews:** stored at `{studio}/{project}/previews/{photoId}-{job}-{attempt}.jpg`.
  Every attempt gets a unique key, and originals are never written.
- **Time remaining:** only shown once at least 3 photos have finished over at
  least 10 s in the last 10 minutes. Until then it reads "Measuring…".
  Editing delivery stays "unavailable".

## New API endpoints (`/api/editor`, studio-scoped)

| Method & path | Purpose |
|---|---|
| `POST /projects/:id/previews` | Generate Previews: queue unprocessed uploaded photos and validate references. Returns 202. Returns 409 when the feature is off |
| `POST /projects/:id/previews/retry-failed` | Re-queue every failed photo |
| `POST /projects/:id/photos/:photoId/previews/retry` | Re-queue one failed photo (409 if it hasn't failed) |
| `GET /projects/:id/processing` | Summary (counts, %, measured photos/min, ETA or null) plus compact per-photo and per-reference status |
| `POST /projects/:id/previews/urls` | `{photoIds}` (max 100): signed 5-minute GET URLs for this project's ready previews |
| `GET /projects/:id/photos/:photoId` | Detail: camera metadata, preview size, timings, attempts |

`GET /config` now includes `processingEnabled`. Project detail includes
`processing`, and each photo includes its `processingStatus`.

## Database (additive)

Migration `prisma/sql/20261129_add_ai_editor_processing.sql`, applied by the
same runner: `node prisma/apply-ai-editor-migration.js`.

- **`ProjectPhoto`:** `processingStatus`, `processingError`,
  `processingAttempts`, `processingDurationMs`, `processedAt`, `previewKey`
  (unique), `previewWidth`, `previewHeight`, `previewSizeBytes`, `photoMetadata` (JSONB, no GPS).
- **`ReferenceImage`:** `validationStatus`, `validationError`, `imageWidth`,
  `imageHeight`, `imageMetadata`, `validatedAt`.
- **New `ProcessingJob` table:** UUID id, kind, photo/reference, status,
  attempts, maxAttempts, runAfter, leaseExpiresAt, workerId, lastError,
  lastErrorCode, metrics (JSONB), and timestamps.
  - Unique on `(kind, photoId)` and `(kind, referenceId)`.
  - Indexed on `(status, runAfter)` and `(projectId, status)`.

## Environment variables

**Backend (`backend/.env`):**

| Name | Default |
|---|---|
| `EDITOR_PROCESSING_ENABLED` | `false` |
| `EDITOR_PROCESSOR_URL` | `http://processor:8000` |
| `EDITOR_PROCESSOR_SECRET` | — |
| `EDITOR_PROCESSING_CONCURRENCY` | 1 |
| `EDITOR_PROCESSING_MAX_ATTEMPTS` | 3 |
| `EDITOR_PROCESSING_JOB_TIMEOUT_SECONDS` | 180 |
| `EDITOR_PROCESSING_POLL_MS` | 2000 |

**Processor (`processor/.env`, see `processor/.env.example`):**
- Required: `PROCESSOR_SHARED_SECRET`, `PROCESSOR_S3_BUCKET`,
  `PROCESSOR_S3_REGION`, `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (the
  processor IAM user).
- Optional: `PREVIEW_MAX_EDGE`, `PREVIEW_JPEG_QUALITY`, `PREVIEW_HALF_SIZE`,
  `PROCESSOR_CONCURRENCY`, `PROCESSOR_JOB_TIMEOUT_SECONDS`,
  `PROCESSOR_MAX_FILE_BYTES`, `PROCESSOR_MAX_PIXELS`, `PROCESSOR_MAX_TMP_BYTES`.
- Compose resource limits: `PROCESSOR_MEM_LIMIT` (900m), `PROCESSOR_CPUS` (1.0).

## AWS

- `infra/ai-processor-iam-setup.sh` creates the user `pruview-ai-processor`
  with `s3:GetObject` on `*/*/originals/*` and `*/*/references/*`, and
  `s3:PutObject` on `*/*/previews/*`. Nothing else: no delete, no list, no
  write to originals.
- Verified with IAM Access Analyzer (no findings) and `simulate-custom-policy`.
- No new buckets are needed. The Phase 2 editor user can already sign GETs for previews.

## Deploy (only after approval)

1. **IAM user:** run `BUCKET=pruview-ai-editor-818321365246 ./infra/ai-processor-iam-setup.sh`.
2. **Processor settings:** on the server, create `processor/.env` from
   `.env.example`, with a new secret from `openssl rand -hex 32` and the
   processor key.
3. **Backend settings:** add `EDITOR_PROCESSOR_SECRET` (the same value) and
   `EDITOR_PROCESSING_ENABLED=true` to `backend/.env`.
4. **Migration:** `docker exec pruview-backend node prisma/apply-ai-editor-migration.js`
   (additive).
5. **Start the processor:**
   `docker compose -f docker-compose.yml -f docker-compose.processing.yml up -d --build processor`
6. **Restart the backend:** `docker compose up -d --force-recreate backend`

**Rollback:**
- Set `EDITOR_PROCESSING_ENABLED=false`, recreate the backend, then run
  `docker compose -f docker-compose.yml -f docker-compose.processing.yml stop processor`.
- Queued jobs simply wait. The new columns and table are additive and can stay;
  Gallery and CRM are unaffected.

**Capacity warning:** production is a `t3.micro` (2 burstable vCPU, 1 GiB
RAM), shared with Next.js and Node. A RAW job peaks at 145–460 MB (measured).
Running the processor there risks memory pressure on Gallery and CRM. Use a
larger instance (≥ 2–4 GiB) or a separate worker host. Either is paid
infrastructure and needs approval.
