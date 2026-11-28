// Browser-side upload engine for the AI Photo Editor.
//
// Files go straight from the browser to S3 using short-lived presigned URLs
// issued by the backend; this server never sees the bytes. Per project it:
//   • runs N files at once (concurrency comes from the backend config)
//   • uses multipart for large files and resumes them from the parts S3
//     already has
//   • retries with exponential backoff, requesting fresh URLs each attempt,
//     so expired URLs recover automatically
//   • supports cancel / retry per file and cancel-all
//   • measures real throughput for the time-remaining estimate
//
// It lives at module level, so uploads keep going while the user moves
// around the app in the same tab. They stop if the tab is closed or
// reloaded; the server keeps every confirmed file, and re-selecting the
// remaining files resumes them.
import { editorApi, ApiError } from './api'
import { ThroughputMeter, backoffDelay, MAX_UPLOAD_ATTEMPTS } from './editor'

export type TaskKind = 'reference' | 'photo'
export type TaskState = 'queued' | 'uploading' | 'verifying' | 'done' | 'failed' | 'cancelled'

export type TaskSnapshot = {
  key: string
  kind: TaskKind
  id: number
  filename: string
  size: number
  loaded: number
  state: TaskState
  error?: string
  attempt: number
}

export type ProjectUploadSnapshot = {
  tasks: Map<string, TaskSnapshot>
  active: number
  bytesPerSecond: number | null
  version: number
}

type Task = TaskSnapshot & { projectId: number; file: File; controller: AbortController | null }

type UploadStart =
  | { status: 'UPLOADED' }
  | { mode: 'single'; url: string }
  | { mode: 'multipart'; partSize: number; partCount: number; uploadedParts: { partNumber: number; etag: string; size: number }[] }

// Errors that retrying won't fix (validation, verification, not found).
class PermanentError extends Error {}

const taskKey = (kind: TaskKind, id: number) => `${kind}:${id}`

function isPermanent(err: unknown) {
  if (err instanceof PermanentError) return true
  if (err instanceof ApiError) return [400, 403, 404, 413, 422].includes(err.status)
  return false
}

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')) }, { once: true })
  })
}

// PUT with upload progress (fetch can't report upload progress).
function xhrPut(url: string, body: Blob, signal: AbortSignal, onProgress: (loaded: number) => void): Promise<{ status: number; etag: string | null }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', url)
    xhr.upload.onprogress = e => onProgress(e.loaded)
    xhr.onload = () => resolve({ status: xhr.status, etag: xhr.getResponseHeader('ETag') })
    xhr.onerror = () => reject(new Error('Network error while uploading.'))
    xhr.ontimeout = () => reject(new Error('Upload timed out.'))
    const abort = () => xhr.abort()
    signal.addEventListener('abort', abort, { once: true })
    xhr.onabort = () => reject(new DOMException('Aborted', 'AbortError'))
    xhr.send(body)
  })
}

function s3Failure(status: number): Error {
  // 403 from S3 almost always means the signed URL expired — retryable, and
  // the next attempt asks the API for a fresh URL.
  if (status === 403) return new Error('Upload link expired — requesting a new one.')
  if (status >= 500 || status === 0) return new Error(`Storage temporarily unavailable (${status}).`)
  return new PermanentError(`Storage rejected the upload (${status}).`)
}

class ProjectUploads {
  private tasks = new Map<string, Task>()
  private listeners = new Set<() => void>()
  private meter = new ThroughputMeter(10_000)
  private sentBytes = 0          // cumulative bytes sent, for the meter
  private snapshot: ProjectUploadSnapshot
  private emitScheduled = false
  private version = 0
  concurrency = 4

  constructor(private readonly projectId: number) {
    this.snapshot = this.build()
  }

  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn) } }
  getSnapshot = () => this.snapshot

  private build(): ProjectUploadSnapshot {
    const tasks = new Map<string, TaskSnapshot>()
    let active = 0
    for (const [k, t] of this.tasks) {
      const { file: _f, controller: _c, projectId: _p, ...snap } = t
      tasks.set(k, snap)
      if (t.state === 'uploading' || t.state === 'verifying') active++
    }
    if (active === 0) this.meter.reset()
    return { tasks, active, bytesPerSecond: active ? this.meter.rate() : null, version: ++this.version }
  }

  // Progress events fire constantly; coalesce UI updates to ~5/s.
  private emit(immediate = false) {
    if (immediate) { this.snapshot = this.build(); this.listeners.forEach(l => l()); return }
    if (this.emitScheduled) return
    this.emitScheduled = true
    setTimeout(() => { this.emitScheduled = false; this.snapshot = this.build(); this.listeners.forEach(l => l()) }, 200)
  }

  private progress(task: Task, loaded: number) {
    const delta = loaded - task.loaded
    if (delta > 0) { this.sentBytes += delta; this.meter.add(performance.now(), this.sentBytes) }
    task.loaded = Math.max(0, Math.min(loaded, task.size))
    this.emit()
  }

  enqueue(items: { kind: TaskKind; id: number; file: File }[]) {
    for (const { kind, id, file } of items) {
      const key = taskKey(kind, id)
      const existing = this.tasks.get(key)
      if (existing && ['queued', 'uploading', 'verifying', 'done'].includes(existing.state)) continue
      this.tasks.set(key, {
        key, kind, id, file, filename: file.name, size: file.size, loaded: 0,
        state: 'queued', attempt: 0, projectId: this.projectId, controller: null,
      })
    }
    this.emit(true)
    this.pump()
  }

  hasFile(kind: TaskKind, id: number) { return this.tasks.has(taskKey(kind, id)) }

  retry(key: string) {
    const t = this.tasks.get(key)
    if (!t || !['failed', 'cancelled'].includes(t.state)) return
    Object.assign(t, { state: 'queued', error: undefined, attempt: 0, loaded: 0 })
    this.emit(true)
    this.pump()
  }

  retryAllFailed() {
    for (const t of this.tasks.values()) if (t.state === 'failed') Object.assign(t, { state: 'queued', error: undefined, attempt: 0, loaded: 0 })
    this.emit(true)
    this.pump()
  }

  cancel(key: string) {
    const t = this.tasks.get(key)
    if (!t) return
    if (t.state === 'queued') { t.state = 'cancelled'; this.emit(true); return }
    if (t.state === 'uploading' || t.state === 'verifying') {
      t.controller?.abort()   // run() sees the abort and tells the server
    }
  }

  cancelAll() {
    for (const t of this.tasks.values()) this.cancel(t.key)
  }

  forget(kind: TaskKind, id: number) {
    const key = taskKey(kind, id)
    this.tasks.get(key)?.controller?.abort()
    this.tasks.delete(key)
    this.emit(true)
  }

  private pump() {
    let running = [...this.tasks.values()].filter(t => t.state === 'uploading' || t.state === 'verifying').length
    for (const t of this.tasks.values()) {
      if (running >= this.concurrency) break
      if (t.state !== 'queued') continue
      running++
      void this.run(t)
    }
  }

  private async run(task: Task) {
    task.controller = new AbortController()
    const signal = task.controller.signal
    task.state = 'uploading'
    this.emit(true)

    for (let attempt = 0; attempt < MAX_UPLOAD_ATTEMPTS; attempt++) {
      task.attempt = attempt + 1
      try {
        if (task.kind === 'reference') await this.uploadReference(task, signal)
        else await this.uploadPhoto(task, signal)
        task.state = 'done'
        task.loaded = task.size
        task.error = undefined
        break
      } catch (err) {
        if (signal.aborted) {
          task.state = 'cancelled'
          task.loaded = 0
          if (task.kind === 'photo') {
            editorApi('POST', `/projects/${task.projectId}/photos/${task.id}/abort`).catch(() => {})
          }
          break
        }
        task.error = (err as Error).message
        if (isPermanent(err) || attempt === MAX_UPLOAD_ATTEMPTS - 1) {
          task.state = 'failed'
          if (task.kind === 'photo' && !(err instanceof ApiError && err.status === 422)) {
            // 422 = server already marked it FAILED during verification.
            editorApi('POST', `/projects/${task.projectId}/photos/${task.id}/fail`, { error: task.error }).catch(() => {})
          }
          break
        }
        this.emit(true)
        try { await sleep(backoffDelay(attempt), signal) } catch { task.state = 'cancelled'; break }
      }
    }
    task.controller = null
    this.emit(true)
    this.pump()
  }

  private async uploadReference(task: Task, signal: AbortSignal) {
    const base = `/projects/${task.projectId}/references/${task.id}`
    const { url } = await editorApi<{ url: string }>('POST', `${base}/upload-url`, undefined, signal)
    task.loaded = 0
    const res = await xhrPut(url, task.file, signal, loaded => this.progress(task, loaded))
    if (res.status < 200 || res.status >= 300) throw s3Failure(res.status)
    task.state = 'verifying'
    this.emit(true)
    await this.confirm(`${base}/confirm`, signal)
  }

  private async uploadPhoto(task: Task, signal: AbortSignal) {
    const base = `/projects/${task.projectId}/photos/${task.id}`
    task.state = 'uploading'
    const start = await editorApi<UploadStart>('POST', `${base}/upload`, undefined, signal)
    if ('status' in start) return   // already uploaded and verified earlier

    if (start.mode === 'single') {
      this.progress(task, 0)
      task.loaded = 0
      const res = await xhrPut(start.url, task.file, signal, loaded => this.progress(task, loaded))
      if (res.status < 200 || res.status >= 300) throw s3Failure(res.status)
      task.state = 'verifying'
      this.emit(true)
      await this.confirm(`${base}/confirm`, signal)
      return
    }

    // Multipart: skip parts S3 already has (resume after an interruption).
    const { partSize, partCount } = start
    const done = new Map(start.uploadedParts.map(p => [p.partNumber, p.etag]))
    const doneBytes = () => [...done.keys()].reduce((s, n) => s + Math.min(partSize, task.size - (n - 1) * partSize), 0)
    task.loaded = 0
    this.progress(task, doneBytes())

    const remaining = Array.from({ length: partCount }, (_, i) => i + 1).filter(n => !done.has(n))
    for (let i = 0; i < remaining.length; i += 20) {
      const batch = remaining.slice(i, i + 20)
      // URLs are fetched per batch so they're always fresh.
      const { parts } = await editorApi<{ parts: { partNumber: number; url: string }[] }>('POST', `${base}/parts`, { partNumbers: batch }, signal)
      for (const { partNumber, url } of parts) {
        const blob = task.file.slice((partNumber - 1) * partSize, partNumber * partSize)
        const before = doneBytes()
        const res = await xhrPut(url, blob, signal, loaded => this.progress(task, before + loaded))
        if (res.status < 200 || res.status >= 300) throw s3Failure(res.status)
        if (!res.etag) throw new PermanentError('Storage did not return an ETag. Check the bucket CORS configuration exposes ETag.')
        done.set(partNumber, res.etag)
        this.progress(task, doneBytes())
      }
    }
    task.state = 'verifying'
    this.emit(true)
    const parts = [...done.entries()].map(([partNumber, etag]) => ({ partNumber, etag }))
    await this.confirm(`${base}/complete`, signal, { parts })
  }

  // Confirm/complete are idempotent server-side, so retrying is safe. A 409
  // ("not in storage yet" / "parts missing") is retryable.
  private async confirm(path: string, signal: AbortSignal, body?: unknown) {
    try {
      await editorApi('POST', path, body, signal)
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) throw new Error(err.message)
      throw err
    }
  }
}

const registry = new Map<number, ProjectUploads>()

export function getProjectUploads(projectId: number): ProjectUploads {
  let p = registry.get(projectId)
  if (!p) { p = new ProjectUploads(projectId); registry.set(projectId, p) }
  return p
}

export type { ProjectUploads }
