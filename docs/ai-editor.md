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

## RAW decoder version

The processor builds rawpy 0.28.0 against LibRaw development snapshot 202611
(commit `4d9bd21`, reports itself as 0.23.0) instead of the stock wheel,
because no LibRaw release can read Sony A7 V (ILCE-7M5) files saved in the
camera's newer compression mode (exiftool shows `Compression: Next`). Its
"Lossless Compressed RAW" files worked before too. Sigma X3F support is
switched off in this build (it does not compile; Pruview does not accept .x3f).

Checked on 2026-12-22 against the previous build (LibRaw 0.21.3), using the
same baseline settings on every camera sample: Canon 5D III, EOS R, Leica
M240, Nikon D750, Olympus E-M10, Panasonic G9 and Sony A7 III are
pixel-identical; Canon 6D differs by at most 1 level; Canon R10 is a few pixels
larger (less edge trimming); Fujifilm X-T3 renders slightly more neutral, with
differences concentrated on high-contrast edges. Four real A7 V
compressed files that failed before now decode in about 1 s each (half size).
Switch back to the stock rawpy wheel once a LibRaw release includes the A7 V.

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
- **New `ProcessingJob` model (database table `EditorProcessingJob`, because production already has an unrelated legacy `ProcessingJob` table left from the reverted server-side face recognition):** UUID id, kind, photo/reference, status,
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

# Phase 6 — Manual editing workspace, before/after and review

Feature flag: `EDITOR_WORKSPACE_ENABLED` (default **off**; also needs
`EDITOR_PROCESSING_ENABLED` and `EDITOR_EDITING_ENABLED`). Route:
`/admin/editor/projects/{id}/edit?photo={photoId}` (an "Open workspace" card
appears on the project page when the flag is on). No AI, no batch editing,
no delivery/publishing.

## Architecture

```
Browser workspace ──(debounced drafts, one in flight, latest wins)──▶ Backend
  POST …/interactive-preview {params, mode}          │ validates recipe, studio scope
                                                      │ aborts the previous request for
                                                      │ the same user+photo (latest wins)
                                                      ▼
                                    Processor POST /v1/interactive/render (HMAC)
                                      own pool (PROCESSOR_INTERACTIVE_CONCURRENCY),
                                      child process killed if the caller disconnects
                                                      │
                     ┌────────── on-disk cache (PROCESSOR_CACHE_DIR, LRU + TTL) ─────────┐
                     │ src-*  original (downloaded once)                                  │
                     │ lin-*  decoded, white-balanced, baseline-normalised float32       │
                     │        intermediate per (photo, white balance, size)              │
                     └────────────────────────────────────────────────────────────────────┘
                                                      ▼
                         pipeline.render (the Phase 4 engine) → JPEG + histogram, inline
```

* **Draft** (while a slider moves): 1024 px (`EDITOR_INTERACTIVE_DRAFT_EDGE`),
  real engine, from the cached 1024 px intermediate. If that white balance
  was never decoded, a draft re-balances another cached intermediate in
  linear space and is **labelled "approximate white balance"**.
* **Final** (when the action is committed): 2048 px, the exact intermediate
  for the recipe's white balance (decoded once on a miss) — pixel-identical
  to the persisted edited preview the edit job writes (verified in tests).
* Temporary previews are **never uploaded**. Only committed versions are
  persisted: each save queues the Phase 4 edit job (`?render=true`), which
  now renders from the same cache (usually no download, no decode).
* The before image is always the Phase 3 baseline; before/after share one
  layout rectangle and one zoom/pan transform, so they align at any zoom.
* Histogram (R, G, B, Rec. 709 luma) and output clipping come from the
  rendered 8-bit output; **sensor clipping** (photosites at the RAW white
  level) is measured during decoding and shown separately.
* Zoom "100%" is relative to the pixels actually loaded (labelled "of 2048
  px preview"). True full-resolution inspection is offered only when a
  validated Phase 5 output of the current version exists.

## Saving, undo/redo and history

* One slider drag (or key press, number entry, curve drag) = one action =
  one undo step. Actions within 0.7 s are saved together as one version
  whose label lists them ("Exposure +0.70 EV, Contrast +10").
* Saves use optimistic concurrency (`baseVersion`). A save based on a stale
  version gets 409; the workspace shows "Changed elsewhere" with **Load
  the latest version** or **Keep mine (save on top)** — never a silent overwrite.
* **Undo/redo are per photo, in the browser, and append-only on the server**:
  undoing saves the previous parameters as a NEW version (source `undo`,
  label "Undo: …"); redo likewise. Restoring from the history panel creates
  a new version (source `restore`, `restoredFrom`). Nothing is deleted.
* Unsaved/failed changes stay in the page; switching photos first flushes
  the save and is refused if it cannot be saved; leaving the page warns.

## Review and approval

* `NOT_REVIEWED | NEEDS_CHANGES | APPROVED`, each with an optional note,
  always tied to a recipe version. Approving an unedited photo first saves
  the baseline as v1.
* Saving any new version after an approval resets it to `NOT_REVIEWED` and
  records "Edited after approval of vN — needs fresh approval" in the
  append-only review history (`PhotoReview`).
* **Delivery-ready** = APPROVED **and** a validated (SHA-256 recorded)
  full-resolution output of exactly the approved version. Render status is
  tracked separately from review status. An existing output for the same
  version and settings is reused (no re-render).

## Copy / paste

Copy stores (source photo, version, groups) in the browser; paste is done
by the server against the target photo, same project only. White balance
is stored as temperature/tint (never multipliers) and converted with each
camera's own matrix; it is **not** copied between RAW and JPEG/PNG photos
(different meaning), and a note is shown when cameras differ. Pasting is
one undoable action.

## API (`/api/editor`, studio-scoped; 404 for other studios)

| Method | Path | Purpose |
|---|---|---|
| GET | `/recipe-schema` | control ranges/steps/labels generated from the validation table |
| GET | `/projects/:id/workspace?filter&offset&limit&around` | filmstrip page + counts (`all, unedited, edited, approved, needs_changes, failed`) |
| GET | `/projects/:id/photos/:pid/workspace` | photo, recipe, history, renders, review, signed baseline/edited URLs |
| POST | `/projects/:id/photos/:pid/interactive-preview` | `{params, mode}` → `{image (base64 JPEG), width, height, histogram, approximate, source, metrics}`; 409 `superseded` if a newer request replaced it |
| PUT | `/projects/:id/photos/:pid/recipe?render=true` | now also accepts `label`, `source` (`workspace`/`undo`/`redo`) |
| POST | `/projects/:id/photos/:pid/recipe/reset?render=true` | labelled "Reset all adjustments" |
| POST | `/projects/:id/photos/:pid/recipe/restore?render=true` | `{version, baseVersion}` → new version |
| POST | `/projects/:id/photos/:pid/recipe/paste?render=true` | `{sourcePhotoId, sourceVersion?, groups[], baseVersion}` → `{current, applied, skipped, notes}` |
| POST | `/projects/:id/photos/:pid/review` | `{status, version, note?}`; 409 if `version` is stale |

Existing Phase 4/5 endpoints are unchanged (verified by their test suites).
Processor: `POST /v1/interactive/render`, `GET /v1/cache` (both HMAC-signed, internal only).

## Database (`prisma/sql/20261206_add_ai_editor_workspace.sql`, additive)

* `PhotoRecipeVersion`: `label`, `source`, `restoredFrom` (nullable).
* `PhotoRecipe`: `reviewStatus` (default `NOT_REVIEWED`), `reviewedVersion`,
  `reviewNote`, `reviewedAt`, `reviewedById`; index `(projectId, reviewStatus)`.
* New table `PhotoReview` (append-only review history).
* Identical to `prisma migrate diff` output; applied by
  `node prisma/apply-ai-editor-migration.js` (idempotent).

## Environment

Backend: `EDITOR_WORKSPACE_ENABLED=false`, `EDITOR_INTERACTIVE_DRAFT_EDGE=1024`,
`EDITOR_INTERACTIVE_FINAL_EDGE=2048`, `EDITOR_INTERACTIVE_TIMEOUT_SECONDS=60`.
Processor: `PROCESSOR_CACHE_DIR` (default `<PROCESSOR_TMP_DIR>/cache`, i.e. the
`processor-work` volume), `PROCESSOR_CACHE_MAX_BYTES=1610612736` (1.5 GiB;
0 disables the cache and interactive previews), `PROCESSOR_CACHE_TTL_SECONDS=1800`,
`PROCESSOR_INTERACTIVE_CONCURRENCY=1`, `PROCESSOR_INTERACTIVE_TIMEOUT_SECONDS=60`,
`PROCESSOR_INTERACTIVE_QUEUE_SECONDS=8`, `PROCESSOR_INTERACTIVE_MEM_MB=450`.

Memory admission (all processor endpoints) now subtracts clean page cache
from cgroup usage: the disk cache's file pages are charged to the container
but reclaimable, and previously caused false "not enough memory" refusals.

No IAM change: the processor only reads `originals/` for interactive
previews and writes nothing new to S3.

## Measured performance (local, not production hardware)

Processor container: 1 CPU, 900 MB, Apple-silicon Docker host; S3 =
LocalStack (no network latency); 10 genuine RAW files from 10 camera models
(Canon 5D III/6D/EOS R/R10, Fujifilm X-T3, Leica M240, Nikon D750, Olympus
E-M10, Panasonic G9, Sony A7 III). Times are backend round trips (ms).

| Measurement | n | median | p95 |
|---|---|---|---|
| Slider draft preview (1024 px, cache warm) | 120 | **166** | **351** (first draft per photo builds the 1024 px cache) |
| Final preview after commit (2048 px, warm) | 10 | **360** | **416** |
| Final preview, photo never opened (download + decode) | 10 | 2107 | 4225 |
| White-balance draft (approximate) | 10 | 165 | 204 |
| White-balance final, new temperature (decode once)¹ | 10 | 1651 | 3124 |
| Save (PUT, new version) | 10 | 15 | 56 |
| Workspace list (filmstrip page + counts) | 5 | 5 | 8 |
| Photo workspace state | 10 | 10 | 24 |
| Engine only: draft / final | 130 / 40 | 41 / 168 | 52 / 298 |
| RAW decode on a cache miss | 10 | 1474 | 3239 |

Browser (headless Chrome, 1600×1000): workspace open → engine preview on
screen 2.9 s (first photo, cold); photo switch → engine preview 0.43–0.91 s
warm, ~5 s when the photo needs downloading and decoding.

Resources: interactive child peak RSS median 107 MB, p95 307 MB, max 509 MB
(cold decode of the 45 MP Fujifilm X-T3 frame); container CPU peaked at 100%
of its 1 CPU. Cache after 10 photos: 772 MB in 60 entries (bounded by
`PROCESSOR_CACHE_MAX_BYTES`, LRU + 30 min idle expiry). Response size: draft
~60–150 KB, final ~140–900 KB (base64 adds 33%).

S3 requests: the first preview of a photo = 1 HEAD + ranged GETs of the
original; every later draft/final = **0** S3 requests (170 renders, 10
downloads in the run); each saved version = 1 PUT (edited preview, Phase 4)
plus retention DELETEs. Filmstrip thumbnails = 1 signed GET per visible
photo (batched URL signing, URLs cached until shortly before expiry).

¹ From the first measurement run (before the draft-cache optimisation, which
does not affect decoding).

## Known limitations

* Not real-time: drafts take ~150–350 ms per update on 1 CPU, so fast
  slider drags show intermediate states a few times per second, not every frame.
* First open of a photo takes ~2–4 s (download + RAW decode); each new white
  balance on the final preview decodes once (~1–3 s).
* Filmstrip thumbnails use the 2048 px baseline previews (lazy-loaded,
  virtualised) — there are no dedicated small thumbnails yet.
* Interactive previews return base64 JSON (~33% larger than binary).
* Holding an arrow key on a slider records one undo step per key press
  (saves are still grouped).
* Undo/redo stacks live in the browser tab (history on the server is permanent).
* One interactive render at a time per processor (`PROCESSOR_INTERACTIVE_CONCURRENCY=1`);
  a second editor waits up to 8 s, then gets "renderer busy" with Retry.
* No component-render (DOM) tests: the frontend has no React test runner;
  the workspace logic is unit-tested and the UI was smoke-tested in Chrome.
* The local copy of the user's Sony project lost its originals in LocalStack,
  so it could not be measured; the workspace shows "original file is missing".

## Deploy and rollback (after approval)

**Deploy:**
1. Migration: `docker exec pruview-backend node prisma/apply-ai-editor-migration.js`
2. Rebuild the processor (cache + interactive endpoint):
   `docker compose -f docker-compose.yml -f docker-compose.processing.yml up -d --build processor`
   — make sure the `processor-work` volume has ~2 GB free for the cache, or
   lower `PROCESSOR_CACHE_MAX_BYTES`.
3. Set `EDITOR_WORKSPACE_ENABLED=true` and recreate the backend.

**Rollback:** set `EDITOR_WORKSPACE_ENABLED=false` and recreate the backend.
All data (versions, reviews) is additive and stays; the cache can be removed
with `docker exec pruview-processor rm -rf /work/cache`.

# Phase 7 — AI automatic photo editing (Auto Edit)

Feature flag: `EDITOR_AUTO_EDIT_ENABLED` (default **off**; also needs
`EDITOR_PROCESSING_ENABLED`, `EDITOR_EDITING_ENABLED` and
`EDITOR_WORKSPACE_ENABLED`). External AI is **separately** off:
`EDITOR_AI_PROVIDER=none` (default) and `EDITOR_AI_EXTERNAL_ENABLED=false`.
With the defaults, Auto Edit is **deterministic** — it measures the photo and
derives a conservative recipe; no image leaves the server.

Auto Edit produces a **suggestion** (validated Phase 4 recipe + preview +
quality report). Nothing is applied until the photographer clicks Apply;
applying saves a normal recipe version (`source: 'auto'`) through the same
optimistic-concurrency path as manual edits. Auto Edit **never approves** a
photo, never edits pixels outside the Phase 4 recipe, never uses generative
editing, and never identifies people.

## What is implemented vs planned

| Implemented (this phase) | Planned / not done |
|---|---|
| Deterministic analysis (sensor + rendered measurements, kept separate) | Reference-style matching (Phase 8) |
| Decision engine → Phase 4 recipe, two modes: **Natural** (default), **Correction only** | Additional styles/modes (Phase 8 adds them via `MODES`) |
| Provider-independent AI vision interface: `none`, `mock`, `anthropic` adapter | Any **real** provider call — not made; external AI not approved |
| Strict schema validation of AI output (untrusted) + 1 correction attempt | Other providers (OpenAI, Google, …) — interface allows adding, none written |
| Strength 0–100 % by parameter interpolation | Large batch processing (only ≤ 10 photos per request) |
| Quality checks + at most one corrective pass, else NEEDS_REVIEW | Combined Phase 1–7 browser E2E suite (deferred, as requested) |
| Persistent job lane, idempotency, retries, cancel, recovery, retention | Wedding-photo evaluation (no wedding photos were available — see below) |
| Workspace Auto Edit panel (mode, run, status, detected, summary, warnings, preview, strength, apply/reject/retry/reset) | |

## Pipeline

```
Workspace ─ POST …/photos/:pid/auto-edits {mode} ─▶ Backend: PhotoAutoEdit row (QUEUED, startingVersion)
                                                      + ProcessingJob PHOTO_AUTO_EDIT (own "auto" lane)
Job runner (lane concurrency EDITOR_AUTO_EDIT_CONCURRENCY, default 1):
 1 ANALYSING          processor /v1/auto/analyse  (cached per original+analysis version: PhotoAnalysis)
                      ├─ as-shot linear 1024 px (Phase 6 cache) → sha256 of original
                      └─ analysis.analyse → sensor{…} + rendered{…} + indicators{…}
 2 (optional) AI      only if a provider is enabled: 1024 px JPEG rebuilt from pixels (no EXIF/ICC/XMP)
                      + compact measurements → provider → strict validation → cached AiAssessment
                      limits / rate limit / failure ⇒ deterministic fallback (warning recorded)
 3 GENERATING_RECIPE  processor /v1/auto/propose: decide() → pydantic Recipe + automatic limits
                      → render baseline & candidate (exact) → quality_check
                      → ≤ 1 correct() pass → upload edited-previews/{photo}/auto-{uuid}.jpg
                      (RENDERING_PREVIEW and QUALITY_CHECK run inside this call; their times are
                       in metrics.processorPropose.renderMs / qualityMs / correctionMs)
 4 VALIDATING_RECIPE  backend re-validates independently (Phase 4 schema + mode limits, identity curves)
 5 SUGGESTION_READY | NEEDS_REVIEW | FAILED | CANCELLED      (NOT_ANALYSED = no row)
```

Mode configuration lives in **one place**: `backend/src/lib/editor/autoedit.js`
(`MODES`), and is sent to the processor with every request. The processor
tests use a dumped copy, `processor/tests/auto_modes.json`; a backend test
fails if it drifts. Regenerate with:

```
node -e "const a=require('./backend/src/lib/editor/autoedit');require('fs').writeFileSync('processor/tests/auto_modes.json',JSON.stringify({natural:a.modeConfig('natural'),correction:a.modeConfig('correction')},null,1)+'\n')"
```

## Analysis (`processor/app/editing/analysis.py`, version `pruview-analysis-1.0.0`)

* **Sensor** (RAW data, before rendering): clipped photosites %, above-white %,
  p99.5 luminance, dynamic range estimate (EV), baseline gain, camera as-shot
  white balance (K/tint).
* **Rendered** (the unedited baseline as displayed): RGB/luminance histograms,
  highlight/shadow clipping (+ per channel), lightness percentiles, centre vs
  border median, contrast (RMS, 5–95 spread), chroma and 12-sector hue
  distribution, neutral-tone colour cast (a/b, reliability), noise σ
  (Immerkær, flattest 60 %), shadow noise, sharpness, high-frequency energy,
  haze (dark channel).
* **Indicators**: low-key, high-key, backlit, silhouette candidate, hazy,
  possibly under/over-exposed, recoverable highlights, sensor clipping.
* ~0.2–0.3 s per photo on top of the 1024 px decode (measured with a profiler).

## Decision engine (`processor/app/editing/autoedit.py`, version `pruview-auto-1.0.0`)

Only Phase 4 recipe parameters are produced; tone curves stay identity.

* **White balance**: grey-world on neutral mid-tones, searched with the real
  white-balance model (mired + tint) until the measured cast reaches the
  target. Partial correction (Natural k = 0.6, Correction 0.5; tint axis at
  half strength). **Warm ambience is kept** (k ≤ 0.25) when the RAW's camera
  estimate is below 3800 K, a JPEG/PNG is still clearly warm, or the AI says so.
  Mixed lighting halves k and asks for review. Unreliable cast ⇒ as shot.
* **Exposure**: subject-weighted lightness (0.6 centre median + 0.4 global),
  damped toward a mode target with a dead-band; increases are limited by a
  binary search that protects highlights; low-key/high-key/silhouette looks
  are preserved.
* **Highlights** only where the engine has headroom; **shadows, whites,
  blacks, contrast, dehaze** from measurements, inside mode limits.
* **Colour**: vibrance only (the engine's vibrance protects skin hues);
  saturation is never increased.
* **Detail**: sharpening, luminance and colour noise reduction from measured
  noise/sharpness and ISO — never from the AI.
* **AI numbers** (when enabled) are blended (Natural 0.5, Correction 0.4), each
  bounded by a per-parameter maximum deviation; a large disagreement flags
  review. Texture/clarity from the AI are ignored unless it says no people are
  visible; a silhouette blocks positive exposure/shadows.

Mode limits (automatic edits are always narrower than the manual sliders):

| | Natural | Correction only |
|---|---|---|
| Exposure | −1.5 … +1.5 EV | ±1.0 EV |
| Contrast / Whites / Blacks | ±15 | ±8 / ±10 / ±10 |
| Highlights / Shadows | −60…0 / 0…45 | −40…0 / 0…30 |
| Vibrance / Saturation | −10…15 / −10…0 | −10…0 / −10…0 |
| Texture / Clarity / Dehaze | ±10 / ±10 / 0…20 | 0 / 0 / 0…10 |
| Sharpening / Lum. NR / Colour NR | 0…40 / 0…45 / 0…40 | 0…30 / 0…45 / 0…40 |
| White balance from as-shot | ≤ 60 mired, tint ±10 | ≤ 40 mired, tint ±8 |

## Quality validation

11 checks on 1024 px versions of baseline vs candidate: dimensions,
highlight clipping, shadow clipping, exposure shift, colour shift,
saturation, detail loss, over-sharpening, noise, recipe match, output
integrity (largest 16 px block-mean difference). On failure the engine makes
**one** corrective pass (e.g. less exposure/more highlight recovery), then
stops; anything still flagged ⇒ `NEEDS_REVIEW` with the reasons. Hard
failures (dimensions, integrity) fail the attempt (retryable). There are no
loops beyond this.

## Strength

`applyStrength(full, s, asShot)` (backend, ported to `lib/autoedit.ts`;
parity tested on 252 combinations): sliders linear from neutral; white
balance in mired from the as-shot reference (exactly as-shot at 0 %, the
suggestion at 100 %; without a reference the custom balance switches in at
≥ 50 %); tone-curve points toward the identity line. No JPEG blending. The
server recomputes the recipe on Apply; the browser value is only used for
the interactive preview.

## Safety rules (enforced in code, covered by tests)

* Applying when the photo already has adjustments (manual or another
  suggestion) needs `confirmReplace: true` → otherwise **409 CONFIRM_REPLACE**;
  the previous version stays in history.
* `baseVersion` is required → stale apply ⇒ 409 (no overwrite).
* Every suggestion records `startingVersion`; the UI warns when the photo
  changed since.
* Applying after approval resets the review to NOT_REVIEWED (Phase 6 rule).
* Rejected suggestions cannot be applied.
* One active run per photo (partial unique index); requests are idempotent.
* Originals are never written (keys are validated: originals in, only
  `edited-previews/…/auto-{uuid}.jpg` out).

## AI provider interface (`backend/src/lib/editor/aiVision.js`)

`assess({image, context}, cfg)` → `{assessment, usage, costUsd, latencyMs, attempts}`.
`buildRequest` is the **only** place the request is assembled.

* **Sent**: a 1024 px JPEG built from pixels (no EXIF, XMP, ICC — tested),
  and compact measurements (format, ISO, aperture, shutter, as-shot K,
  lightness percentiles, clipping, cast, noise, indicators — allowlist tested).
* **Never sent**: originals, full-resolution images, file names, S3 keys,
  project/photo/studio ids, customer or photographer names, camera
  make/model/serial, GPS, credentials.
* **System prompt** (`pruview-vision-1.0.0`): wedding priorities (natural skin
  across complexions, clean whites, controlled highlights, realistic
  saturation), preserve intentional looks, prefer small changes, use
  null/unknown when unsure; never identify anyone or infer personal attributes.
* **Output**: JSON schema (structured outputs) + strict server validation:
  unknown fields, wrong enums, out-of-range numbers ⇒ rejected; one correction
  attempt with the errors, then `AI_INVALID_RESPONSE` → deterministic fallback.
  The AI can only *suggest numbers*; it cannot call tools or run anything.
* **Providers**: `none` (default), `mock` (in-process, deterministic, for
  development/tests, no network), `anthropic` (official SDK
  `@anthropic-ai/sdk`; default model `claude-opus-5-5`; `effort: low`;
  structured outputs; **server-side refusal fallback enabled**:
  beta `server-side-fallback-2026-07-01`, `fallbacks: "default"` — a declined
  request is re-run on a fallback model chosen by Anthropic). The Anthropic
  adapter is used only when `EDITOR_AI_PROVIDER=anthropic`,
  `EDITOR_AI_EXTERNAL_ENABLED=true` **and** `EDITOR_AI_API_KEY` are all set.
  The key is never sent to the browser or logged.
* **Controls**: per-minute token bucket, per-project and per-studio-per-day
  request limits, monthly per-studio spend cap, timeouts, transport retries,
  every call recorded in `AiUsage` (tokens and cost from the provider's
  returned usage only — nothing estimated), assessment cache keyed by
  (photo, original sha256, analysis version, provider, model, prompt version).

### Provider comparison (for the approval decision)

| | Anthropic (adapter implemented, **not called**) | Others |
|---|---|---|
| Vision + JSON-schema output | Yes (structured outputs) | Not evaluated |
| Data retention (API) | Default: inputs/outputs deleted within 30 days; content flagged by safety systems kept up to 2 years. Zero-data-retention by separate agreement. | Not evaluated |
| Training on API data | Not used for training by default (commercial terms) — **confirm in your agreement** | Not evaluated |
| Price per MTok (in / out) | Opus 5.5 $4 / $20 · Sonnet 5.5 $2 / $10 · Haiku 5.5 $0.10 / $0.50 | — |
| Rate limits (Start tier) | 4,000 RPM, 2M input TPM, 400k output TPM per model family | — |

Prices and limits as published by Anthropic in December 2026; check before enabling.

### Cost estimates — **ESTIMATES, not measurements**

No real provider was called, so there is no measured token usage. Image
tokens follow Anthropic's published 28 px patch rule (a 1024×683 preview ≈
925 tokens); the prompt, schema and measurements are estimated at ~1,500
tokens and the response (including low-effort thinking) at ~800 tokens:
**~2,500 input + ~800 output tokens per photo** (one attempt, no cache).

| Model | per photo | 1,000 photos | 3,000 photos | 5,000 photos |
|---|---|---|---|---|
| Claude Opus 5.5 | ≈ $0.026 | ≈ $26 | ≈ $78 | ≈ $130 |
| Claude Sonnet 5.5 | ≈ $0.013 | ≈ $13 | ≈ $39 | ≈ $65 |
| Claude Haiku 5.5 | ≈ $0.00065 | ≈ $0.65 | ≈ $1.95 | ≈ $3.25 |

Correction attempts (invalid JSON) add up to one more call; cached photos
cost nothing. Measure real usage on ~20 approved photos before relying on
these numbers. Deterministic mode has no AI cost.

## Database (`prisma/sql/20261218_add_ai_editor_auto_edit.sql`, additive)

New tables `PhotoAnalysis`, `AiAssessment`, `PhotoAutoEdit`, `AiUsage`;
`ProcessingJob.autoEditId` (+ unique `(kind, autoEditId)`); partial unique
index `PhotoAutoEdit_one_active_per_photo`. Nothing existing is altered.
Applied by `node prisma/apply-ai-editor-migration.js` (idempotent).

## API (`/api/editor`, studio-scoped; other studios get 404)

| Method | Path | |
|---|---|---|
| GET | `/auto-edit/config` | modes, provider status (never keys), versions |
| GET | `/projects/:id/photos/:pid/auto-edits` | latest 10 runs |
| POST | `/projects/:id/photos/:pid/auto-edits` `{mode?, force?}` | 202 queued / 200 existing |
| POST | `/projects/:id/auto-edits` `{photoIds, mode?}` | ≤ `EDITOR_AUTO_EDIT_MAX_BATCH` (10) |
| GET | `/projects/:id/auto-edits/:aid` | run with analysis, assessment, quality |
| GET | `/projects/:id/auto-edits/:aid/preview-url` | signed URL (private bucket) |
| POST | `/projects/:id/auto-edits/:aid/cancel` | queued/running only |
| POST | `/projects/:id/auto-edits/:aid/apply?render=true` `{strength, baseVersion, confirmReplace?}` | new version, never approves |
| POST | `/projects/:id/auto-edits/:aid/reject` | |
| GET | `/projects/:id/ai-usage` | requests, tokens, cost, limits |

"Reset AI adjustments" in the UI restores the suggestion's starting version
(Phase 6 restore → new version).

## Environment (backend)

| Variable | Default | |
|---|---|---|
| `EDITOR_AUTO_EDIT_ENABLED` | `false` | feature flag |
| `EDITOR_AUTO_EDIT_CONCURRENCY` | 1 | auto lane slots (1–4) |
| `EDITOR_AUTO_EDIT_MAX_ATTEMPTS` | 2 | job attempts |
| `EDITOR_AUTO_EDIT_MAX_BATCH` | 10 | photos per batch request |
| `EDITOR_AUTO_EDIT_TIMEOUT_SECONDS` | 180 | per processor call |
| `EDITOR_AUTO_EDIT_PREVIEW_RETENTION` | 3 | suggestion previews kept per photo |
| `EDITOR_AI_PROVIDER` | `none` | `none` \| `mock` \| `anthropic` |
| `EDITOR_AI_EXTERNAL_ENABLED` | `false` | separate approval switch for external providers |
| `EDITOR_AI_MODEL` | `claude-opus-5-5` | |
| `EDITOR_AI_API_KEY` | — | server only |
| `EDITOR_AI_BASE_URL` | — | tests only (local stub) |
| `EDITOR_AI_TIMEOUT_SECONDS` / `EDITOR_AI_MAX_RETRIES` | 60 / 2 | |
| `EDITOR_AI_MAX_REQUESTS_PER_PROJECT` | 200 | |
| `EDITOR_AI_MAX_REQUESTS_PER_STUDIO_PER_DAY` | 500 | |
| `EDITOR_AI_MAX_SPEND_USD_PER_STUDIO_PER_MONTH` | 25 | |
| `EDITOR_AI_RATE_LIMIT_PER_MINUTE` | 20 | per backend process |
| `EDITOR_AI_PRICE_INPUT_PER_MTOK` / `…_OUTPUT_…` | 4 / 20 | for cost accounting (Opus 5.5) |
| `EDITOR_AI_FALLBACK_DETERMINISTIC` | `true` | AI failure ⇒ deterministic suggestion |

No new processor variables. No IAM change: suggestion previews use the
existing `edited-previews/` prefix (processor PutObject, backend DeleteObject).

## Tests

| Suite | Result | Real or simulated |
|---|---|---|
| Processor `pytest` (all phases) | **174 passed** | real engine, 10 genuine RAWs |
| Backend unit `editor.autoedit.unit.test.js` | **11 passed** | Anthropic adapter tested against a **local HTTP stub**, not the real API |
| Backend integration `editor.autoedit.test.js` | **16 passed** | real processor, LocalStack S3, PostgreSQL; AI = **mock** |
| Backend all suites | **107 passed** (80 earlier + 27 new) | |
| Frontend unit (`npm test`) | **40 passed** (incl. strength parity with backend) | |
| `tsc`, `next build` | pass | |

Integration coverage: feature flag, deterministic run, idempotency, analysis
caching, AI caching (no second call), mode differences, strength
interpolation, apply/reject/cancel, manual-edit protection (409
CONFIRM_REPLACE), approval invalidation, stale base version, AI invalid
output → one correction → deterministic fallback, AI limits, privacy of the
AI request (≤ 1024 px, no EXIF/XMP/ICC, allowlisted context fields), processor
failure → retry → FAILED, interrupted worker recovery, preview retention,
batch limits, studio isolation, originals unchanged (sha256).

## Evaluation on real photos (measured, local)

Setup: real API → job runner → processor container limited to **2 CPUs /
4 GB** (Apple M1 Pro host, Docker), LocalStack S3, PostgreSQL. 10 genuine RAW
files (Canon 5D III, 6D, EOS R, R10; Fujifilm X-T3; Leica M240; Nikon D750;
Olympus E-M10; Panasonic G9; Sony A7 III) + 1 JPEG. These are generic
sample scenes from raw.pixls.us (objects, landscapes, interiors) — **no
wedding photos were available**, so skin tones, white dresses, receptions and
mixed venue lighting are **untested**. The Sony originals from the earlier
project are still unavailable and were **not** tested.

| Run | n | wall median / max | processor CPU median / max | peak child RSS | S3 (total) |
|---|---|---|---|---|---|
| Natural, first run (download + decode) | 11 | 4.07 s / 7.80 s | 4.5 s / 8.2 s | 519 MB | 50 GET (ranged), 22 HEAD, 11 PUT |
| Natural, re-run (cached analysis + linear) | 11 | 2.07 s / 2.84 s | 2.05 s / 2.84 s | 457 MB | 11 PUT |
| Correction only (cached) | 11 | 1.93 s / 4.48 s | 1.90 s / 4.61 s | 519 MB | 11 PUT |

Outcome: 9 SUGGESTION_READY, 2 NEEDS_REVIEW (Leica M240 and Panasonic G9:
highlights clipped on the sensor) in each mode; 1 photo needed the single
corrective pass (highlight clipping); no FAILED runs. Example Natural
suggestions: Nikon D750 +0.39 EV, highlights −34, shadows +10, WB 5110 K;
Olympus E-M10 high-key detected and not darkened; Sony A7 III (ISO 400)
noise reduction 28.

Visual review of the before/after sheets (by Claude, not by a professional
retoucher): corrections are mild and mostly plausible. Observed weaknesses:

* Warm tungsten interior (Canon 5D III): even with warm-preservation the
  Natural result looks noticeably cooler/greyer than the as-shot rendering.
  The JPEG of the same scene was corrected harder (4680 K) until the
  warm rule was extended to JPEGs (now 5160 K).
* Canon EOS R: the white wall moves toward lavender (tint +28 vs as-shot
  +20): grey-world over-trusts a slightly warm white wall.
* The Panasonic G9 frame showed a corrupted magenta strip at the bottom in the
  **baseline** too. Cause: the local test copy was a cut-short download
  (111.9 MB of 131.4 MB). LibRaw decodes a truncated RW2 (and ARW) without an
  error and repeats earlier rows where data is missing. The processor now
  refuses such files with CORRUPTED_FILE ("The RAW file is incomplete…");
  see `decode.check_raw_complete`. The complete file decodes cleanly.

Passing tests does not mean professional editing quality; a photographer
should review suggestions on real wedding sets before this is enabled.

Throughput (deterministic, 1 job at a time): ~4 s per photo cold on 2 M1
cores ⇒ ~68 min per 1,000 photos. On t3-class vCPUs expect slower (not
measured). AI latency would be added per photo when enabled (not measured).

## Known limitations

* No wedding-photo evaluation; no professional review of results.
* Grey-world white balance can misread coloured walls/fabrics; warm scenes
  can still lose some intended warmth.
* RENDERING_PREVIEW and QUALITY_CHECK are not separate visible statuses (one
  processor call); their timings are recorded in metrics.
* The rate limiter is per backend process (fine for one backend container).
* Filmstrip counts (Edited/Unedited) refresh on reload, not instantly after
  Apply (Phase 6 behaviour).
* No real AI provider test: adapter verified against a local stub only.

## Deploy and rollback (after approval)

**Deploy (deterministic only):**
1. `docker exec pruview-backend node prisma/apply-ai-editor-migration.js`
2. Rebuild processor and backend (new endpoints; backend adds `@anthropic-ai/sdk`).
3. Set `EDITOR_AUTO_EDIT_ENABLED=true` (leave `EDITOR_AI_PROVIDER=none`).

**Enabling an external AI provider** additionally needs: approval of the
provider's privacy/retention terms (consider a zero-data-retention
agreement), an API key in the server environment only,
`EDITOR_AI_PROVIDER=anthropic`, `EDITOR_AI_EXTERNAL_ENABLED=true`, and spend
limits reviewed (`EDITOR_AI_MAX_SPEND_USD_PER_STUDIO_PER_MONTH`) and set in
the provider console.

**Rollback:** `EDITOR_AUTO_EDIT_ENABLED=false` (or `EDITOR_AI_PROVIDER=none`)
and recreate the backend. All rows are additive; suggestion previews live
under `edited-previews/` and expire by retention.

# Phase 8.1 — Historical photo import (Lightfolio first)

Photographers import galleries they have already delivered, so the editor
can later learn their style from them (Phase 8.2) instead of three reference
photos. Behind `EDITOR_HISTORICAL_IMPORT_ENABLED` (off by default; also needs
`EDITOR_PROCESSING_ENABLED`). Nothing in this phase sends photos to an
external AI provider, and nothing analyses them yet.

## What Lightfolio actually supports (researched 2026-12-23)

- **No public API** was found (no developer docs, no API keys, no OAuth).
  Pruview therefore cannot list a gallery's folders or photos, read its PIN
  or download settings, or download it by itself.
- The documented whole-gallery download (help.lightfolio.com) is a client
  flow: Download icon → download PIN if set → choose folders → enter email →
  emailed link → page with **Start Download** → the browser saves a ZIP.
  Resolution (Original / X-Large 3200 px / … / 600 px) is a gallery setting.
- Lightfolio's terms page returned HTTP 403 to automated requests and was
  not read. Scraping gallery pages or the download page is not done.

So the supported Lightfolio methods are:

| Method | Status |
| --- | --- |
| Gallery link check (one HTTPS GET of the public page: reachable, removed, expired, "is this Lightfolio") | Implemented. Tested against simulated pages only — **not yet against a real Lightfolio gallery** |
| Guided download in the browser, then **ZIP upload** (resumable, any size up to the limit) | Implemented and tested end to end (local S3 API, browser upload) |
| **Direct download link** pasted by the photographer (only if it serves the ZIP file itself) | Implemented; a link that opens a page is refused with guidance, not scraped. Not yet tried with a real Lightfolio email link |
| Automatic folder listing / photo counts / PIN entry / automatic download | **Not supported** (no API; not bypassed) |

Pruview never asks for or stores gallery PINs, download PINs or passwords;
the API rejects requests that include them.

## Flow

1. **New collection** (`/admin/editor/historical/new`): name, platform
   (Lightfolio or "ZIP archive (any source)"), gallery link + **Validate
   Gallery** (Lightfolio), consent checkbox (versioned text stored with the
   collection, user and time).
2. **Add photos** on the collection page: follow the Lightfolio steps, then
   **Upload ZIP archive** (browser → S3 multipart, 3 parts in parallel; after
   a closed tab, choose the same file and only missing parts are sent) or
   paste a direct download link.
3. The server imports in the background (the page can be closed). Progress
   shows files found, imported, waiting, failed, duplicates, unsupported,
   excluded, low resolution and bytes stored; speed and time left appear only
   after real throughput is measured (≥3 photos over ≥10 s).
4. **Cancel / Resume / Retry failed / Exclude or include a folder / Delete
   collection**; a completion report lists every file not imported with its
   reason.
5. **New Project**: "Use a historical collection" (any collection with
   imported photos) instead of the three required references. Uploading
   references stays available and unchanged.

## Import pipeline (`backend/src/lib/editor/import/`)

- `engine.js` — durable queue `HistoricalImportJob` (lease + heartbeat,
  `FOR UPDATE SKIP LOCKED`, same pattern as the editor jobs). One job per
  source; delete jobs run first. A crashed/restarted backend's job is taken
  over when its lease expires.
  1. *Download* (links only): `safeFetch` → streamed into S3 multipart.
  2. *Scan*: the ZIP's central directory is read **from S3 with ranged GETs**
     (no local copy of the archive). Every entry becomes a `HistoricalPhoto`
     row — importable, `UNSUPPORTED` (video, RAW, nested archive, other
     types, encrypted, unusual compression, symlink) or `FAILED` (unsafe path,
     empty, too large, bomb-like ratio). macOS/Windows system files
     (`__MACOSX`, `._*`, `.DS_Store`, `Thumbs.db`, `desktop.ini`) are counted
     as ignored. Count, collection-size and studio-size limits are checked
     before anything is extracted.
  3. *Transfer* each photo: inflate to a temp file (0600) while hashing
     SHA-256 and enforcing the per-photo byte limit (also stops entries that
     inflate past their declared size); content signature must match the
     extension; a partial unique index on `(collectionId, sha256)` makes an
     identical second copy a `DUPLICATE` (linked to the first); `PutObject`
     to `{adminId}/historical/{collectionId}/originals/p{photoId}.{ext}`.
  4. *Validate*: the processor's `reference-validate` decodes the stored
     image (integrity, dimensions); GPS fields are dropped from stored
     metadata; long edge < `EDITOR_IMPORT_MIN_LONG_EDGE` flags low resolution.
     A permanently invalid image is removed from S3 and marked `FAILED`.
  Transient errors retry with backoff (15 s → 10 min, `EDITOR_IMPORT_MAX_PHOTO_ATTEMPTS`);
  rows that reached `VALIDATING`/`IMPORTED` are never transferred again.
  The archive is deleted once a source finished with no failed or excluded
  photos (kept otherwise, so retry/include works; "discard archive" frees it).
- `zipArchive.js` — yauzl over an S3 range reader; names decoded as UTF-8
  or CP437; paths with `..`, absolute paths, drive letters, backslashes or
  control characters are rejected.
- `safeFetch.js` — HTTPS only, default port, no credentials in URLs; every
  DNS answer must be public (private, loopback, link-local/metadata,
  CGNAT, multicast, reserved, IPv4-mapped and NAT64 forms blocked); the
  connection is pinned to the checked address (DNS rebinding); redirects are
  followed manually and every hop re-checked (max 5); timeouts.
- `linkCrypto.js` — download links are stored AES-256-GCM encrypted
  (`EDITOR_IMPORT_LINK_KEY`) and erased after the download (or on failure);
  only scheme + host + path is ever displayed or logged.
- `providers/` — provider registry. A future connector implements
  `validateGallery()` and/or an item source (`scan()` / `open()`); the queue,
  checksums, duplicates, storage, validation and progress are shared.

## API (`/api/editor/historical`, studio-scoped; other studios get 404)

`GET /config` (works with the flag off) · `POST /validate` ·
`GET|POST /collections` · `GET|DELETE /collections/:id` ·
`GET /collections/:id/photos?status=&folder=&cursor=` · `GET /collections/:id/report` ·
`POST /collections/:id/cancel|resume|retry-failed|folders` ·
`POST /collections/:id/archives` · `GET /collections/:id/archives/:sid/upload` ·
`POST /collections/:id/archives/:sid/parts|complete|abort` ·
`POST /collections/:id/links` · `POST /collections/:id/sources/:sid/discard-archive`.
`POST /api/editor/projects` accepts `historicalCollectionId`.

## Database (`prisma/sql/20261223_add_historical_import.sql`, additive)

New tables `HistoricalCollection`, `HistoricalImportSource`,
`HistoricalImportJob`, `HistoricalPhoto`, `HistoricalPhotoAnalysis`
(Phase 8.2 placeholder: scene, objects, lighting, clothing/decor, palette,
tonal JSON and a pgvector `embedding`; not written in 8.1) and a nullable
`EditingProject.historicalCollectionId` (SET NULL on collection delete).
Photos record source path/folder/filename, size, compressed size, SHA-256,
dimensions, format, S3 key, status + reason, duplicate link, attempts, low
resolution and `analysisStatus` (`PENDING` once imported, for 8.2).

## Environment (backend)

| Variable | Default | |
| --- | --- | --- |
| `EDITOR_HISTORICAL_IMPORT_ENABLED` | `false` | feature flag |
| `EDITOR_IMPORT_LINK_KEY` | — | 64 hex chars (`openssl rand -hex 32`); without it link import is off |
| `EDITOR_IMPORT_MAX_ARCHIVE_BYTES` | 60 GB | per ZIP |
| `EDITOR_IMPORT_MAX_PHOTO_BYTES` | 200 MB | per photo |
| `EDITOR_IMPORT_MAX_PHOTOS_PER_COLLECTION` | 5000 | |
| `EDITOR_IMPORT_MAX_ENTRIES_PER_ARCHIVE` | 20000 | |
| `EDITOR_IMPORT_MAX_COLLECTION_BYTES` / `_STUDIO_BYTES` | 120 GB / 500 GB | |
| `EDITOR_IMPORT_MAX_COMPRESSION_RATIO` | 50 | entries > 1 MB above this are refused |
| `EDITOR_IMPORT_MAX_COLLECTIONS_PER_STUDIO` / `_SOURCES_PER_COLLECTION` | 50 / 20 | |
| `EDITOR_IMPORT_CONCURRENCY` / `_PHOTO_CONCURRENCY` | 1 / 2 | sources at once / photos per source |
| `EDITOR_IMPORT_MIN_LONG_EDGE` | 2000 | low-resolution flag |
| `EDITOR_IMPORT_PART_BYTES` | 64 MB | upload part size (grows for huge files) |
| `EDITOR_IMPORT_MAX_PHOTO_ATTEMPTS`, `_LEASE_SECONDS`, `_POLL_MS`, `_VALIDATE_TIMEOUT_SECONDS`, `_LINK_TIMEOUT_SECONDS`, `_MAX_REDIRECTS`, `_TMP_DIR` | 4, 120, 3000, 120, 60, 5, OS temp | |
| `EDITOR_IMPORT_ALLOW_PRIVATE_NETWORK` | `false` | tests only; ignored when `NODE_ENV=production` |

## Tests

- `backend/tests/historical.unit.test.js` (14): address blocking incl.
  mapped/NAT64, URL rules, redirect re-checks and limit, connection pinning,
  ZIP path safety, CP437/UTF-8 names, entry classification incl. bomb ratio
  and symlinks, inflate-past-declared-size, link encryption + tamper,
  Lightfolio host rules.
- `backend/tests/historical.api.test.js` (13, real S3 API + PostgreSQL +
  processor; gallery pages and download servers are **local stand-ins, not
  Lightfolio**): flag, consent, PIN rejection, gallery checks, unsafe URLs,
  full ZIP import (folders, filenames, duplicate, corrupt, content mismatch,
  empty, video, RAW, nested ZIP, bomb, path traversal, system files),
  resumable upload, worker crash + takeover without re-transfer, retry,
  transient processor errors, cancel/resume, folder exclude/include,
  download links (page / expired / not ZIP / token never stored in plain
  text / expiry mid-way), cross-studio isolation, project without
  references, deletion removes every object and row.
- `backend/tests/historical.scale.test.js` (opt-in `EDITOR_TEST_HISTORICAL_SCALE=1`).
- `processor/tests/test_storage_keys.py` (historical keys accepted only for
  validation jobs). Frontend: `frontend/tests/historical.test.mjs`.

## Measured performance (local laptop, LocalStack, local processor — not production)

| Run | Result |
| --- | --- |
| 1,000 small JPEGs in 10 folders (20 duplicates) | 980 imported + 20 duplicates in 270 s (≈217 photos/min); backend peak RSS 232 MB |
| Same with photo concurrency 4 | 262 s — the processor's integrity check (~85 ms/photo, one at a time) is the limit |
| 40 × 24 MP JPEG (11.2 MB each, 449 MB ZIP) | 24.3 s (≈99 photos/min, 18.5 MB/s); backend peak RSS 135 MB |
| Browser upload of a 449 MB ZIP to local S3 | 10.8 s |

Production (t3.medium, real S3 over the network, processor shared with
previews) will be slower; expect throughput to be bound by the processor.

## Known limitations

- Not yet validated against a real, authorised Lightfolio gallery or a real
  Lightfolio email download link. Do not describe link import as supported
  for Lightfolio until that is done.
- Folder selection happens in Lightfolio when downloading; in Pruview,
  folders can be excluded after the archive is read.
- ZIP only (no RAR/7z/TAR); nested archives are listed, not extracted.
- RAW files in an archive are not imported (historical collections hold
  finished JPEG/PNG/TIFF/WebP photos).
- Deleting a collection and removing archives needs the IAM update below;
  without it deletion stops with a clear "permission missing" message and
  nothing is lost.

## Deploy and rollback (after approval)

1. IAM (once): `BUCKET=<editor bucket> ./infra/ai-editor-historical-iam.sh`
   (adds `s3:DeleteObject` on `*/historical/*` for the editor user only).
2. Migration: `docker exec pruview-backend node prisma/apply-ai-editor-migration.js`
   (adds the new tables and one nullable column).
3. Rebuild the processor (historical keys) and the backend (adds `yauzl`).
4. Optional link import: `EDITOR_IMPORT_LINK_KEY=$(openssl rand -hex 32)` in
   `backend/.env` (never commit it).
5. `EDITOR_HISTORICAL_IMPORT_ENABLED=true`, recreate the backend.
6. Validate with one real, authorised Lightfolio gallery before announcing.

**Rollback:** `EDITOR_HISTORICAL_IMPORT_ENABLED=false` and recreate the
backend — the screens and endpoints disappear, imports stop (their jobs
resume if re-enabled), existing projects keep working. Tables are additive;
stored objects live only under `*/historical/*`.
