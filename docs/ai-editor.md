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

---

# Phase 4 — Non-destructive editing engine

**Status:** implemented and tested locally. It is **not active in production.**
It needs `EDITOR_PROCESSING_ENABLED=true` and `EDITOR_EDITING_ENABLED=true`,
and both default to off.

A deterministic engine (no AI) executes a versioned **recipe** against the
**original** photo. Future AI phases will generate recipes; this engine renders them.

## Pipeline (processor/app/editing/pipeline.py)

| # | Stage | Space | Method |
|---|---|---|---|
| 1 | Decode | linear float32, unclipped | LibRaw demosaic, 16-bit, no gamma or auto-bright. White balance is applied by LibRaw as camera-space multipliers: as shot, or from Kelvin/tint via the camera's XYZ→camera matrix. JPEG/PNG use a Bradford adaptation instead |
| 2 | Resize to 2048 px | sRGB-encoded, unclipped | Same Pillow Lanczos thumbnail as the Phase 3 baseline (one channel at a time) |
| 3 | Baseline + exposure | linear | dcraw auto-bright (99th percentile becomes white), reproduced in float, then × 2^EV |
| 4 | Noise reduction | OKLab | Guided filter on L (luminance); guided chroma smoothing using L as guide (colour) |
| 5 | Highlights/shadows | linear gain, perceptual mask | ±1.5 EV regional gain from an edge-preserving (guided) L* base |
| 6 | Whites/blacks/contrast | CIE L* | Smoothstep-weighted end shifts; monotone S-curve pivoting at L*=50 |
| 7 | Display | linear | Clip to [0,1] at the baseline white point |
| 8 | Dehaze | sRGB-encoded | Dark channel prior (He et al. 2009) with guided-filter refinement |
| 9 | Clarity, texture | OKLab L | Guided-base local contrast (3% radius) and fine band (0.1%), both soft-limited |
| 10 | Vibrance, saturation | OKLCh | Chroma scaling. Vibrance favours low chroma and protects skin hues |
| 11 | sRGB encode | | IEC 61966-2-1 |
| 12 | Tone curves | sRGB-encoded | Fritsch–Carlson monotone cubic LUT: master, then R, G, B |
| 13 | Sharpening | sRGB luma | Edge-masked unsharp mask (~1 px at 2048), soft-limited |
| 14 | Quantise | 8-bit | Round to nearest. Encoded as JPEG q85 with sRGB ICC and no EXIF |

- **Neutral settings are skipped:** each neutral adjustment is bypassed exactly,
  so a neutral recipe reproduces the Phase 3 baseline.
- **Measured on 10 cameras:** mean difference ≤ 0.37 levels, 99th percentile ≤ 2,
  before JPEG encoding.
- **Determinism:** renders are byte-identical for the same input, recipe and
  engine version on the same platform.

## Recipe (version 1, engine `pruview-edit-1.0.0`)

```json
{
  "recipeVersion": 1,
  "engineVersion": "pruview-edit-1.0.0",
  "whiteBalance": {"mode": "as_shot" | "custom", "temperature": 2000-12000 | null, "tint": -100..100},
  "light":    {"exposure": -5..5, "contrast": -100..100, "highlights": -100..100, "shadows": -100..100, "whites": -100..100, "blacks": -100..100},
  "color":    {"vibrance": -100..100, "saturation": -100..100},
  "presence": {"texture": -100..100, "clarity": -100..100, "dehaze": -100..100},
  "detail":   {"sharpness": 0..100, "luminanceNoiseReduction": 0..100, "colorNoiseReduction": 0..100},
  "toneCurve": {"master"|"red"|"green"|"blue": [[x, y], …]}
}
```

- **Defaults:** every value defaults to neutral (0, as-shot white balance,
  identity curves `[[0,0],[1,1]]`).
- **Rejected:** unknown fields, NaN/Infinity and out-of-range values.
- **Curves:** 2–16 points, x strictly increasing, starting at 0 and ending at 1.
- **White balance:** `as_shot` takes no temperature or tint, and `custom`
  requires a temperature.
- **Where validation happens:** in Node (`backend/src/lib/editor/recipe.js`)
  and again, authoritatively, in Python (`processor/app/editing/recipe.py`, Pydantic).

## Database (additive): `prisma/sql/20261130_add_ai_editor_recipes.sql`

- **`PhotoRecipe`:** one per photo, pointing at `currentVersion`.
- **`PhotoRecipeVersion`:** immutable history. Each version stores its params,
  schema and engine version, and its own render state: `NOT_RENDERED`, `QUEUED`,
  `PROCESSING`, `READY`, `FAILED`, `SUPERSEDED` or `EXPIRED`. It also stores the
  edited preview key, size, duration and metrics.
- **`ProcessingJob.recipeVersionId`:** added, unique per `(kind, recipeVersionId)`.
  Job kind `PHOTO_EDIT_RENDER`.
- **Ownership:** through `EditingProject.adminId`, as before.

## API (`/api/editor/projects/:id/photos/:photoId/recipe…`, studio-scoped)

| Method & path | Purpose |
|---|---|
| `GET …/recipe` | Current recipe, or neutral if none, plus neutral params and engine version |
| `PUT …/recipe[?render=true]` | `{params, baseVersion}` creates the next version. 400 for an invalid recipe; 409 if `baseVersion` isn't current (concurrent edit) |
| `POST …/recipe/reset` | `{baseVersion}` creates a new version with neutral params (history kept) |
| `GET …/recipe/history` | All versions, newest first |
| `POST …/recipe/render` | Render the current version (idempotent per version) |
| `GET …/recipe/render[?version=N]` | Render status |
| `POST …/recipe/render/retry` | Retry a failed render |
| `GET …/recipe/edited-preview-url[?version=N]` | Signed 5-minute URL for a READY render |

**Stale renders:**
- A queued render whose version is no longer current is skipped and marked
  `SUPERSEDED`.
- Every version renders to its own key, so an older render can never replace
  a newer one.
- Job results are fenced, as in Phase 3.

## S3

- **Edited previews:** written to `{studio}/{project}/edited-previews/{photoId}/v{version}.jpg`.
  Originals and baseline previews are never written.
- **Retention:** the newest `EDITOR_EDIT_PREVIEW_RETENTION` (default 5) rendered
  versions per photo are kept, and the current version always is.
  - Older edited previews are deleted. A guard (`deleteEditedPreview`) only
    accepts `edited-previews` keys.
  - This needs the editor IAM user's new `s3:DeleteObject` permission on
    `*/*/edited-previews/*`. Without it, retention logs a warning and skips.

## Environment (backend)

| Name | Default |
|---|---|
| `EDITOR_EDITING_ENABLED` | `false` |
| `EDITOR_EDITING_DEV_TOOLS` | `false`; shows a preset and recipe-JSON tester in the photo panel |
| `EDITOR_EDIT_PREVIEW_RETENTION` | 5 |

The processor needs no new variables.

## AWS changes required (not yet applied)

- **Processor user:** re-run `infra/ai-processor-iam-setup.sh` to add PutObject
  on `*/*/edited-previews/*`.
- **Editor user:** re-run `infra/ai-editor-s3-setup.sh` to add DeleteObject on
  `*/*/edited-previews/*`. It is idempotent and doesn't change the bucket.
- Both policies were verified with IAM Access Analyzer (no findings) and
  `simulate-custom-policy`.

## Deploy and rollback

**Deploy:**
1. Apply the two IAM updates.
2. Run the migration: `docker exec pruview-backend node prisma/apply-ai-editor-migration.js`
3. Rebuild the processor:
   `docker compose -f docker-compose.yml -f docker-compose.processing.yml up -d --build processor`
4. Set `EDITOR_EDITING_ENABLED=true` and recreate the backend.

**Rollback:** set `EDITOR_EDITING_ENABLED=false` and recreate the backend.
Recipes and versions remain; tables and columns are additive.

## Limitations

- **Calibration:** not a Lightroom match. Colour and tone are calibrated to this
  engine.
- **DNG white balance:** about ±6% (dual-illuminant DNG matrices; LibRaw exposes
  one). Other tested cameras are within ±4% of camera daylight.
- **Highlight recovery:** only data the sensor recorded is recovered. Channels
  clipped at the sensor stay clipped (LibRaw highlight mode "clip").
- **Output size:** previews only (2048 px). Full resolution is Phase 5, where
  spatial radii scale with image size.
- **Gamut:** vibrance and saturation clip to sRGB. No soft gamut mapping.
- **Dehaze:** dark-channel dehaze can deepen saturated colours.
- **Test material:** no genuine wedding RAWs were available. The sample scenes
  are public test RAWs.

---

# Phase 5 — Full-resolution rendering

**Status:** implemented and tested locally. It is **not active in production.**
It needs `EDITOR_PROCESSING_ENABLED`, `EDITOR_EDITING_ENABLED` and
`EDITOR_FULL_RENDER_ENABLED` all set to `true`, and all default to off.

## Pipeline (`processor/app/editing/fullres.py`, `output.py`)

1. **Checks (backend):** ownership, the original is uploaded and verified, a
   saved recipe version exists.
2. **Render row:** a `PhotoRender` is created with an immutable recipe snapshot
   and a unique output key. It is persisted as a `PHOTO_FULL_RENDER` job.
3. **Processor:** downloads the original and computes its SHA-256 (recorded as
   `sourceSha256`), then reads metadata through the allow-list.
4. **Decode:** full AHD demosaic to 16-bit linear sRGB primaries. White balance
   and colour are exactly as in Phase 4. Unclipped, no auto-bright; the baseline
   gain is reproduced in float.
5. **2048 px pass:** computes whole-image statistics (dehaze airlight) and
   low-frequency maps (highlight/shadow EV gain, clarity base, dehaze
   transmission). These are the same computations the Phase 4 edited preview runs.
6. **Tiled full-resolution pass:**
   - Tiles of 1024 px plus a halo that covers only the remaining full-resolution
     operations (noise reduction, texture, sharpening; about 90 px at 24 MP).
   - Low-frequency maps are resampled bilinearly in float.
   - Radii use the whole frame's long edge, so effects scale the same as in the preview.
7. **Encode:** JPEG quality 95 by default (70–100 configurable), 4:4:4 chroma,
   optimised Huffman, baseline (non-progressive) encoding, sRGB IEC61966-2.1 ICC
   profile, allow-listed EXIF.
8. **Validate before upload:** non-empty, decodes fully, JPEG, exact dimensions,
   sRGB ICC present, orientation 1, no GPS.
9. **Upload:** to `{studio}/{project}/edited/{photoId}/v{version}/{renderId}.jpg`
   with `ChecksumSHA256`. S3 verifies it on receipt (BadDigest on mismatch).
10. **Backend:** status `OUTPUT_VALIDATING`, then the size and stored SHA-256 are
    re-checked (`HeadObject ChecksumMode=ENABLED`, or a read-back hash if the
    store returns none). ETags are never treated as MD5.
11. **Result:** status `RENDERED` with dimensions, size, SHA-256 and metrics.
    Temp files are always removed.

**Statuses** (separate from upload, preview and edited-preview statuses):

| Status | Meaning |
|---|---|
| `QUEUED` | Waiting for the full-render lane |
| `RENDERING` | Processor running; upload happens inside this step |
| `OUTPUT_VALIDATING` | Backend verifying the uploaded object |
| `RENDERED` | Done and verified |
| `RENDER_FAILED` | Failed; can be retried |
| `SUPERSEDED` | Was queued, but the recipe changed before it started |

`OUTPUT_UPLOADING` is not observable separately: the upload happens inside the
processor call.

## Colour management

- **Camera to working space:** LibRaw's camera matrix converts camera RGB to
  linear sRGB/Rec.709 primaries (D65).
- **Processing:** float32, unclipped, until the display step.
- **Output encoding:** the sRGB transfer function (IEC 61966-2.1). The embedded
  ICC profile is LittleCMS's sRGB, so the profile describes the data rather than
  merely labelling it.
- **Not supported:** Adobe RGB and 16-bit TIFF. The current pipeline quantises
  to 8-bit sRGB, so they are not claimed.

## EXIF

**Copied from the original (allow-list):**
- camera make and model, lens
- ISO, aperture, shutter speed, focal length
- DateTimeOriginal and offset
- Copyright, Artist

**Written by Pruview:** Orientation = 1 (pixels are upright), the rendered
dimensions, ColorSpace = sRGB, and Software = `Pruview pruview-edit-x.y.z`.

**Never written:** GPS, serial numbers, maker notes.

If metadata is missing or invalid, the render continues with minimal EXIF.

## Database (`prisma/sql/20261205_add_ai_editor_full_renders.sql`, additive)

**`PhotoRender`** stores:
- **Identity and ownership:** render ID (UUID), photo, project (ownership via
  project), the recipe version it was rendered from, version number, engine version.
- **Inputs:** the recipe snapshot, source key and SHA-256.
- **Output settings:** format, JPEG quality, colour profile.
- **Result:** status, attempts, output key, width and height, size, SHA-256,
  duration, metrics, error, timestamps.

**Constraints and links:**
- Unique on (recipe version, format, quality, profile). This makes render
  requests idempotent.
- `ProcessingJob.renderId` is added, unique per (kind, renderId).
- Previous outputs are never deleted automatically. A retention policy for
  outputs is undefined and deliberately deferred.

## API (`/api/editor/projects/:id/…`, studio-scoped)

| Method & path | Purpose |
|---|---|
| `POST photos/:photoId/renders` | `{jpegQuality?}` renders the current recipe version. 202 when created, 200 if it already exists. 409 without a recipe or when the feature is off |
| `POST renders` | `{photoIds (≤ EDITOR_FULL_RENDER_MAX_BATCH, 20), jpegQuality?}` returns a result per photo |
| `GET photos/:photoId/renders` | All output versions. `current` = RENDERED from the current recipe version |
| `GET renders/:renderId` | Status, output metadata and metrics |
| `POST renders/:renderId/retry` | Retry a failed render, with a fresh attempt budget |
| `GET renders/:renderId/url[?download=true]` | Signed 5-minute URL (inline or attachment) |
| `GET renders-summary` | Counts, average duration, measured renders/min, ETA |

The ETA is null until at least 2 renders have finished. It covers rendering
only and is not an AI-editing delivery estimate.

## Recipe consistency

- **Snapshots:** each render uses the recipe snapshot taken when it was requested.
- **Queued and stale:** a queued render whose version is no longer current is
  skipped (`SUPERSEDED`).
- **In progress during a change:** a render that is already running when the
  recipe changes still finishes, under its own unique key, but is not `current`.
  An older render can never replace or become the active output for a newer recipe.

## Resource management

**Backend:**
- Full renders run in their own lane: `EDITOR_FULL_RENDER_CONCURRENCY`
  (default 1), separate from preview and edit jobs.
- The lease is `EDITOR_FULL_RENDER_TIMEOUT_SECONDS` + 90 s, and abandoned jobs
  are reclaimed.

**Processor:**
- It has its own full-render slot (`PROCESSOR_FULL_CONCURRENCY`, default 1), so
  full renders never occupy a preview slot.
- **Timeout:** `PROCESSOR_FULL_TIMEOUT_SECONDS` (900 s); the child process is
  killed and temp files are removed.
- **Pixel limit:** `PROCESSOR_FULL_MAX_PIXELS` (62 MP).
- **Memory admission:** the job is admitted only if the container's free memory
  (cgroup) covers `PROCESSOR_FULL_BASE_MB` (200 MB) + pixels × `PROCESSOR_FULL_BYTES_PER_PIXEL` (16 B), a model fitted to measured peaks of 489–592 MB at 20–30 MP; otherwise
  it returns 503 and is retried later.
- **Tile size:** `PROCESSOR_TILE_SIZE` (1024).
- **Per-photo memory:** memory is bounded by one frame plus one tile, not the
  collection.

## AWS

- Re-run `infra/ai-processor-iam-setup.sh`. It adds `s3:PutObject` on
  `*/*/edited/*`; the processor still can't read, overwrite or delete originals.
- Verified with Access Analyzer (no findings) and the policy simulator.
- No other AWS changes are needed.

## Measured performance

Measured on an Apple-silicon Docker host, with the container limited to 1 CPU
and 900 MB, one fresh process per photo, JPEG quality 95.

| Photo (condition) | Output | Total | Decode | 2048 pass | Edit (tiled) | Encode | Peak RSS |
|---|---|---|---|---|---|---|---|
| Leica M DNG (daylight) | 5984×4000, 10.9 MB | 21.3 s | 3.0 | 3.6 | 13.4 | 0.9 | 592 MB |
| Canon 5D III CR2 (indoor) | 5796×3870, 5.7 MB | 12.2 s | 2.3 | 2.3 | 6.8 | 0.6 | 561 MB |
| Nikon D750 NEF (low light) | 6032×4032, 4.3 MB | 20.0 s | 2.7 | 3.1 | 13.3 | 0.6 | 497 MB |
| Sony A7 III ARW (high contrast) | 6024×4024, 12.6 MB | 13.5 s | 2.3 | 2.5 | 7.6 | 0.8 | 489 MB |
| Canon EOS R CR3 (detail) | 6742×4498, 7.3 MB | 17.7 s | 3.1 | 2.7 | 10.7 | 0.8 | 573 MB |
| Canon 6D CR2 (typical) | 5496×3670, 3.4 MB | 22.3 s | 2.1 | 3.3 | 16.1 | 0.5 | 591 MB |
| Fujifilm X-T3 RAF (typical) | 6246×4170, 5.2 MB | 45.3 s | **19.2** (X-Trans) | 3.5 | 21.7 | 0.7 | 582 MB |
| Panasonic G9 RW2, 81 MP | refused: IMAGE_TOO_LARGE (limit 62 MP) | | | | | | |

- **CPU and timing:** about 95% of one CPU throughout. Validation takes
  0.12–0.25 s; S3 upload of 4–13 MB takes about 0.06 s locally (real S3 will be
  slower).
- **Before the two-scale design:** the 24 MP Nikon took 72 s at 720 MB.
- **Through the full API (integration test, 16 MP ORF):** 10.7 s, 604 MB peak,
  verified via S3's stored SHA-256.

**What this means for infrastructure:**
- **Time per wedding:** about 12–22 s per 20–30 MP photo per core, so a
  2,000-photo wedding is roughly 7–12 core-hours on this hardware. An EC2
  t3-class vCPU is typically slower.
- **Memory:** peak is about 0.5–0.6 GB per concurrent full render, plus the
  processor's ~90 MB idle.
- **The current t3.micro (1 GB total) cannot run this alongside Gallery and
  CRM.** A larger instance or a separate worker is required; it is a paid
  change and needs approval.

## Known limitations

- **Output formats:** 16-bit TIFF and Adobe RGB output are not implemented
  (8-bit sRGB pipeline).
- **Size limit:** RAWs over 62 MP are refused at the default limit. Raising it
  needs more memory.
- **Fujifilm:** X-Trans RAF decode is slow (~19 s; LibRaw's X-Trans demosaic).
- **Preview vs full resolution:** differences average 0.45–3.9 levels. The
  highest are on fine foliage and snow, from full AHD demosaic detail compared
  with the preview's half-size decode. Tone and colour are consistent.
- **Upload status:** `OUTPUT_UPLOADING` isn't separately observable; uploading
  happens inside the processor call.
- **Sony A7 V:** the A7 V "compressed RAW" mode remains unsupported by LibRaw,
  as found in Phase 4.
- **Retention:** no retention policy for full renders (none deleted).

## Deploy and rollback (after approval)

**Deploy:**
1. Apply the IAM update (`infra/ai-processor-iam-setup.sh`).
2. Run the migration: `docker exec pruview-backend node prisma/apply-ai-editor-migration.js`
3. Rebuild the processor:
   `docker compose -f docker-compose.yml -f docker-compose.processing.yml up -d --build processor`
4. Set `EDITOR_FULL_RENDER_ENABLED=true` and recreate the backend.

**Rollback:** set `EDITOR_FULL_RENDER_ENABLED=false` and recreate the backend.
Renders remain; the table is additive.
