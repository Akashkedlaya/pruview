// Resumable browser → S3 upload of a ZIP archive (Phase 8.1).
//
// The server starts an S3 multipart upload and signs one URL per part. S3
// keeps the parts that arrived, so after a closed tab or lost connection the
// photographer picks the same file again and only the missing parts are sent.
import { editorApi, ApiError } from './api'
import { missingParts, type ImportSource, type UploadedPart } from './historical'

export type ArchiveUploadProgress = { sentBytes: number; totalBytes: number; bytesPerSecond: number | null }

const PARALLEL = 3
const MAX_TRIES = 5

function putPart(url: string, body: Blob, signal: AbortSignal, onProgress: (loaded: number) => void): Promise<number> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', url)
    xhr.upload.onprogress = e => onProgress(e.loaded)
    xhr.onload = () => resolve(xhr.status)
    xhr.onerror = () => reject(new Error('Network error while uploading.'))
    xhr.onabort = () => reject(new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', () => xhr.abort(), { once: true })
    xhr.send(body)
  })
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

// Starts a new upload for `file`, or resumes `sourceId` (the same file must be chosen again).
export async function uploadArchive(opts: {
  collectionId: number
  file: File
  sourceId?: number
  signal: AbortSignal
  onProgress: (p: ArchiveUploadProgress) => void
}): Promise<ImportSource> {
  const { collectionId, file, signal, onProgress } = opts
  let sourceId = opts.sourceId
  let partCount: number
  let partSize: number
  let uploaded: UploadedPart[] = []

  if (sourceId) {
    const info = await editorApi<{ source: ImportSource; complete: boolean; partCount?: number; uploadedParts: UploadedPart[] }>(
      'GET', `/historical/collections/${collectionId}/archives/${sourceId}/upload`)
    if (info.complete) return info.source
    if (info.source.archiveSizeBytes !== file.size || info.source.label !== file.name) {
      throw new ApiError(400, `Choose the same file to resume (${info.source.label}, ${info.source.archiveSizeBytes?.toLocaleString('en-IN')} bytes).`)
    }
    partCount = info.partCount!
    partSize = info.source.partSizeBytes!
    uploaded = info.uploadedParts
  } else {
    const start = await editorApi<{ source: ImportSource; partCount: number }>(
      'POST', `/historical/collections/${collectionId}/archives`, { filename: file.name, sizeBytes: file.size })
    sourceId = start.source.id
    partCount = start.partCount
    partSize = start.source.partSizeBytes!
  }

  const todo = missingParts(partCount, uploaded)
  const inFlight = new Map<number, number>()
  let doneBytes = uploaded.reduce((s, p) => s + (p.size ?? 0), 0)
  const t0 = Date.now()
  const baseBytes = doneBytes
  const report = () => {
    const sent = doneBytes + [...inFlight.values()].reduce((a, b) => a + b, 0)
    const secs = (Date.now() - t0) / 1000
    onProgress({ sentBytes: Math.min(sent, file.size), totalBytes: file.size, bytesPerSecond: secs >= 3 ? (sent - baseBytes) / secs : null })
  }
  report()

  let next = 0
  const worker = async () => {
    while (next < todo.length) {
      const n = todo[next++]
      for (let attempt = 1; ; attempt++) {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
        try {
          // URLs are signed per attempt, so an expired link is simply replaced.
          const { urls } = await editorApi<{ urls: Record<string, string> }>(
            'POST', `/historical/collections/${collectionId}/archives/${sourceId}/parts`, { partNumbers: [n] }, signal)
          const body = file.slice((n - 1) * partSize, Math.min(n * partSize, file.size))
          const status = await putPart(urls[n], body, signal, loaded => { inFlight.set(n, loaded); report() })
          if (status !== 200) throw new Error(`Storage answered ${status}.`)
          inFlight.delete(n)
          doneBytes += body.size
          report()
          break
        } catch (err) {
          inFlight.delete(n)
          if ((err as Error).name === 'AbortError' || attempt >= MAX_TRIES) throw err
          if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 409) throw err
          await sleep(1000 * 2 ** attempt)
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL, todo.length || 1) }, worker))

  const done = await editorApi<{ source: ImportSource }>('POST', `/historical/collections/${collectionId}/archives/${sourceId}/complete`)
  return done.source
}
