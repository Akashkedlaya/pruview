# pruview-processor

Internal Python service that renders JPEG previews from photographers' RAW
originals for the AI Photo Editor (Phase 3). No AI editing happens here.

- **Stack:** FastAPI/Uvicorn, rawpy 0.28 built against a pinned LibRaw development snapshot (reports 0.23.0; needed for Sony A7 V compressed RAW — see the Dockerfile), NumPy, Pillow, boto3,
  ExifTool.
- **Internal only:** there is no published port. The Node.js backend calls it
  at `http://processor:8000`.
- **Authentication:** every job request is HMAC-signed with
  `PROCESSOR_SHARED_SECRET`; see `app/security.py`.
- **Stateless:** it has no database access. The backend owns jobs, ownership
  and database writes.
- **Isolation:** each job runs in its own child process, forked from a warm
  forkserver. Each process has a hard timeout, frees its memory on exit, and
  its temporary directory is always removed.

## Endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/healthz` | — | Liveness |
| GET | `/readyz` | — | Checks config, ExifTool, temp dir and decoder version (503 if not ready) |
| POST | `/v1/jobs/photo-preview` | HMAC | `{jobId, sourceKey, previewKey, extension}`: renders a preview and uploads it to S3. Returns `{preview, metadata, decoder, metrics}` |
| POST | `/v1/jobs/reference-validate` | HMAC | `{jobId, sourceKey, extension}`: checks the image decodes and returns its dimensions and metadata |

Errors return `{error: {code, message, retryable}}`. Codes:

| Code | Meaning |
|---|---|
| `INVALID_REQUEST` | Malformed request or disallowed S3 key |
| `SOURCE_NOT_FOUND` | Source object missing |
| `FILE_TOO_LARGE` | File over the size limit |
| `IMAGE_TOO_LARGE` | Image over the pixel limit |
| `UNSUPPORTED_FORMAT` | Format or camera not supported |
| `CORRUPTED_FILE` | File damaged or invalid |
| `OUT_OF_MEMORY` | Job ran out of memory |
| `INSUFFICIENT_DISK` | Not enough temporary disk space |
| `TIMEOUT` | Job exceeded its time limit |
| `STORAGE_ERROR` | S3 error |
| `INTERNAL` | Unexpected error |

## Baseline rendering (deterministic)

- Camera white balance (as shot), sRGB primaries and tone curve, LibRaw
  auto-brightness, and the file's own orientation.
- Half-size demosaic by default (`PREVIEW_HALF_SIZE`): about 4× faster, and
  still above the 2048 px preview size.
- Output: longest edge 2048 px (`PREVIEW_MAX_EDGE`), JPEG quality 85
  (`PREVIEW_JPEG_QUALITY`), sRGB ICC profile embedded, never upscaled or cropped.
- No EXIF is written, so previews contain no GPS data.

## Tests

The tests use genuine RAW samples from raw.pixls.us (CC0). Download them once
to a folder outside the repo; they are about 360 MB.

```bash
# from the repo root (the test image is built on top of the production image)
docker build -t pruview-processor:dev processor
docker build -f processor/Dockerfile.test -t pruview-processor:test processor
docker run --rm -v /path/to/rawfixtures:/fixtures:ro pruview-processor:test
```

Fixture sources (`raw.pixls.us/data/…`):

| File | Source path |
|---|---|
| `canon_6d.CR2` | `Canon/EOS 6D/EOS_6D_RAW.CR2` |
| `canon_5d3.CR2` | `Canon/EOS 5D Mark III/5G4A9394.CR2` |
| `canon_eosr.CR3` | `Canon/EOS R/Canon_EOS_R_CRAW_ISO_100.CR3` |
| `canon_r10.CR3` | `Canon/Canon EOS R10/IMG_6310.CR3` |
| `nikon_d750.NEF` | `Nikon/D750/lossless_compressed_12_bit.NEF` |
| `sony_a7m3.ARW` | `Sony/ILCE-7M3/_DSC0009.ARW` |
| `fuji_xt3.RAF` | `Fujifilm/X-T3/AFXT2720.RAF` |
| `leica_m240.DNG` | `Leica/M (Typ 240)/ADG_RPUsubmit_compressed_L1006373.DNG` |
| `olympus_em10.ORF` | `Olympus/E-M10/P3180165.ORF` |
| `panasonic_g9.RW2` | `Panasonic/DC-G9/P1000475.RW2` |
