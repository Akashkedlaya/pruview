'use client'

import { use, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import ProgressCard from '../../components/ProgressCard'
import PhaseNotice, { ComingSoonBadge } from '../../components/PhaseNotice'
import PreviewsSection from '../../components/PreviewsSection'
import RenderSummaryLine from '../../components/RenderSummaryLine'
import { editorApi, ApiError } from '../../lib/api'
import { useProjectUploads } from '../../lib/useProjectUploads'
import type { TaskSnapshot } from '../../lib/uploadManager'
import {
  CONTEXT_PLACEHOLDERS, IMPORT_EXTENSIONS, LIGHTING_LABELS, OPTIONAL_CATEGORIES, PROJECT_STATUS_LABELS, PROJECT_STATUS_STYLES,
  REFERENCE_EXTENSIONS, estimateSecondsRemaining, fileKey, formatBytes, formatDuration, formatSpeed, isAcceptedImport,
  isAcceptedReference, isPreviewable,
  type EditorConfig, type LightingCategory, type ProjectDetail, type ServerPhoto, type ServerReference,
} from '../../lib/editor'

const PAGE = 100

export default function EditorProjectPage({ params }: { params: Promise<{ projectId: string }> }) {
  const projectId = Number(use(params).projectId)
  const { manager, snapshot } = useProjectUploads(projectId)
  const [project, setProject] = useState<ProjectDetail | null>(null)
  const [loadError, setLoadError] = useState('')
  const [notice, setNotice] = useState('')
  const [visible, setVisible] = useState(PAGE)
  const [config, setConfig] = useState<EditorConfig | null>(null)

  const load = useCallback(async () => {
    try {
      setProject(await editorApi<ProjectDetail>('GET', `/projects/${projectId}`))
    } catch (err) {
      setLoadError((err as ApiError).status === 404 ? 'Project not found.' : (err as Error).message)
    }
  }, [projectId])

  useEffect(() => { load() }, [load])
  useEffect(() => {
    editorApi<EditorConfig>('GET', '/config').then(c => { setConfig(c); manager.concurrency = c.uploadConcurrency }).catch(() => {})
  }, [manager])

  // Re-read server state whenever a file finishes (verified) or fails, at
  // most every 1.5s, so counts/status always reflect what S3 verified.
  const finished = useMemo(() => [...snapshot.tasks.values()].filter(t => t.state === 'done' || t.state === 'failed').length, [snapshot])
  const lastLoad = useRef(0)
  useEffect(() => {
    if (finished === 0) return
    const wait = Math.max(0, 1500 - (Date.now() - lastLoad.current))
    const t = setTimeout(() => { lastLoad.current = Date.now(); load() }, wait)
    return () => clearTimeout(t)
  }, [finished, load])

  // Uploads only run while this tab is open — warn before leaving it.
  const busy = [...snapshot.tasks.values()].some(t => ['queued', 'uploading', 'verifying'].includes(t.state))
  useEffect(() => {
    if (!busy) return
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [busy])

  if (loadError) {
    return (
      <div className="flex flex-col gap-4">
        <Link href="/admin/editor" className="text-sm text-[var(--pv-muted)] hover:text-[var(--pv-text)]">← Back to projects</Link>
        <div role="alert" className="px-4 py-3 rounded-xl border border-red-200 bg-red-50 text-sm text-red-700">{loadError}</div>
      </div>
    )
  }
  if (!project) return <p className="text-[var(--pv-muted)] py-16 text-center">Loading…</p>

  const photoTask = (p: ServerPhoto) => snapshot.tasks.get(`photo:${p.id}`)
  const refTask = (r: ServerReference) => snapshot.tasks.get(`reference:${r.id}`)

  // ── numbers: server-verified state + live bytes for files in flight ──
  let uploadedBytes = 0, inFlightRemaining = 0, failed = 0, uploaded = 0, needsFile = 0
  for (const p of project.photos) {
    const t = photoTask(p)
    if (p.status === 'UPLOADED' || t?.state === 'done') { uploadedBytes += p.sizeBytes; uploaded++; continue }
    if (t && ['queued', 'uploading', 'verifying'].includes(t.state)) {
      uploadedBytes += t.loaded
      inFlightRemaining += p.sizeBytes - t.loaded
    } else if (t?.state === 'failed' || (!t && p.status === 'FAILED')) {
      failed++
    }
    if (!t || t.state === 'cancelled') needsFile++
  }
  const total = project.photos.length
  const totalBytes = project.summary.totalBytes
  const percent = totalBytes ? (uploadedBytes / totalBytes) * 100 : 0
  const eta = estimateSecondsRemaining(inFlightRemaining, snapshot.bytesPerSecond)
  const allDone = project.status === 'UPLOADED'

  const timeRemaining = allDone ? 'Upload complete'
    : snapshot.active > 0 ? formatDuration(eta)
    : needsFile > 0 ? 'Paused — select the remaining files to continue'
    : '—'

  const failedTasks = [...snapshot.tasks.values()].filter(t => t.state === 'failed').length

  // ── resume / add photos ─────────────────────────────────────────────
  async function selectPhotos(list: FileList | null) {
    if (!list?.length || !project) return
    const byKey = new Map(project.photos.map(p => [p.clientFileKey, p]))
    const toQueue: { kind: 'photo'; id: number; file: File }[] = []
    const fresh: File[] = []
    let already = 0, skipped = 0
    for (const file of Array.from(list)) {
      if (!isAcceptedImport(file.name) || file.size === 0 || (config && file.size > config.maxPhotoBytes)) { skipped++; continue }
      const match = byKey.get(fileKey(file))
      if (match) {
        if (match.status === 'UPLOADED') already++
        else toQueue.push({ kind: 'photo', id: match.id, file })
      } else fresh.push(file)
    }
    try {
      if (fresh.length) {
        const res = await editorApi<{ photos: ServerPhoto[] }>('POST', `/projects/${project.id}/photos`, {
          photos: fresh.map(f => ({ filename: f.name, sizeBytes: f.size, clientFileKey: fileKey(f) })),
        })
        const files = new Map(fresh.map(f => [fileKey(f), f]))
        for (const p of res.photos) if (p.status !== 'UPLOADED' && files.has(p.clientFileKey)) toQueue.push({ kind: 'photo', id: p.id, file: files.get(p.clientFileKey)! })
        await load()
      }
      manager.enqueue(toQueue)
      const parts = [`${toQueue.length} photo${toQueue.length === 1 ? '' : 's'} queued`]
      if (fresh.length) parts.push(`${fresh.length} new`)
      if (already) parts.push(`${already} already uploaded (skipped)`)
      if (skipped) parts.push(`${skipped} unsupported or too large`)
      setNotice(parts.join(' · '))
    } catch (err) {
      setNotice((err as Error).message)
    }
  }

  async function removePhoto(p: ServerPhoto) {
    if (!confirm(`Remove ${p.originalFilename} from this project?`)) return
    manager.forget('photo', p.id)
    try { await editorApi('DELETE', `/projects/${project!.id}/photos/${p.id}`) } catch (err) { setNotice((err as Error).message) }
    load()
  }

  const stats = [
    { label: 'Selected', value: total.toLocaleString('en-IN') },
    { label: 'Uploaded', value: uploaded.toLocaleString('en-IN') },
    { label: 'Failed', value: failed.toLocaleString('en-IN') },
    { label: 'Remaining', value: (total - uploaded).toLocaleString('en-IN') },
  ]

  return (
    <div className="flex flex-col gap-5">
      <div>
        <Link href="/admin/editor" className="text-sm text-[var(--pv-muted)] hover:text-[var(--pv-text)] transition-colors">← Back to projects</Link>
        <div className="flex flex-wrap items-center justify-between gap-3 mt-2">
          <h1 className="text-3xl font-semibold text-[var(--pv-text)] break-words">{project.name}</h1>
          <span className={`px-3 py-1 rounded-full text-xs font-semibold ${PROJECT_STATUS_STYLES[project.status]}`}>{PROJECT_STATUS_LABELS[project.status]}</span>
        </div>
      </div>

      {busy && (
        <PhaseNotice>
          <strong className="text-[var(--pv-text)]">Keep this tab open while photos upload.</strong> You can use other parts of Pruview in
          this tab. If you close or reload it, uploading pauses; everything already uploaded is kept, and you can select the
          remaining files again to continue.
        </PhaseNotice>
      )}

      <ProgressCard
        title="Upload progress"
        percent={percent}
        steps={{ upload: allDone ? 'done' : snapshot.active > 0 ? 'active' : 'pending' }}
        timeRemaining={timeRemaining}
        delivery="Unavailable until the editing engine is ready"
      />

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {stats.map(s => (
          <div key={s.label} className="bg-[var(--pv-card)] border border-[var(--pv-border)] rounded-2xl p-4">
            <p className="text-2xl font-bold text-[var(--pv-text)]">{s.value}</p>
            <p className="text-xs text-[var(--pv-muted)] mt-1">{s.label}</p>
          </div>
        ))}
      </div>
      <p className="text-sm text-[var(--pv-text-secondary)] -mt-2" aria-live="polite">
        {formatBytes(uploadedBytes)} of {formatBytes(totalBytes)} uploaded
        {snapshot.active > 0 && <> · {formatSpeed(snapshot.bytesPerSecond)} · {snapshot.active} file{snapshot.active === 1 ? '' : 's'} uploading</>}
      </p>

      <ReferencesSection project={project} refTask={refTask} manager={manager} config={config} reload={load} />

      {/* Photos */}
      <section className="bg-[var(--pv-card)] border border-[var(--pv-border)] rounded-2xl p-5 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <h2 className="text-base font-semibold text-[var(--pv-text)]">Photographs</h2>
          <div className="flex flex-wrap items-center gap-2">
            {failedTasks > 0 && (
              <button type="button" onClick={() => manager.retryAllFailed()} className="px-3 py-1.5 text-xs font-semibold border border-[var(--pv-border)] rounded-lg text-[var(--pv-accent)] hover:border-[var(--pv-accent)]">
                Retry {failedTasks} failed
              </button>
            )}
            {busy && (
              <button type="button" onClick={() => manager.cancelAll()} className="px-3 py-1.5 text-xs font-semibold border border-[var(--pv-border)] rounded-lg text-red-600 hover:border-red-600">
                Cancel all
              </button>
            )}
            <label className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-[var(--pv-accent)] text-[var(--pv-accent-on)] hover:bg-[var(--pv-accent-hover)] cursor-pointer">
              {needsFile > 0 ? 'Select files to resume' : 'Add photographs'}
              <input type="file" multiple accept={IMPORT_EXTENSIONS.map(e => `.${e}`).join(',')} className="sr-only"
                onChange={e => { selectPhotos(e.target.files); e.target.value = '' }} />
            </label>
          </div>
        </div>

        {needsFile > 0 && !busy && (
          <p className="text-sm text-amber-700 mb-3">
            {needsFile.toLocaleString('en-IN')} photograph{needsFile === 1 ? ' is' : 's are'} waiting for {needsFile === 1 ? 'its file' : 'their files'}. Select them
            again (you can select the whole folder) — uploaded photos are recognised and skipped.
          </p>
        )}
        {notice && <p className="text-xs text-[var(--pv-text-secondary)] mb-3" role="status">{notice}</p>}

        <ul className="border border-[var(--pv-border)] rounded-xl divide-y divide-[var(--pv-border)] max-h-[480px] overflow-y-auto">
          {project.photos.slice(0, visible).map(p => (
            <PhotoRow key={p.id} photo={p} task={photoTask(p)}
              onRetry={() => manager.retry(`photo:${p.id}`)} onCancel={() => manager.cancel(`photo:${p.id}`)} onRemove={() => removePhoto(p)} />
          ))}
          {project.photos.length > visible && (
            <li className="px-3 py-2 text-center">
              <button type="button" onClick={() => setVisible(v => v + PAGE * 5)} className="text-xs font-semibold text-[var(--pv-accent)] hover:underline">
                Show more ({(project.photos.length - visible).toLocaleString('en-IN')} remaining)
              </button>
            </li>
          )}
        </ul>
      </section>

      {config?.workspaceEnabled && project.summary.uploadedCount > 0 && (
        <section className="mb-6 rounded-xl border border-[var(--pv-border)] bg-[var(--pv-card)] p-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-sm font-semibold text-[var(--pv-text)]">Editing workspace</p>
            <p className="text-xs text-[var(--pv-muted)]">Adjust photos with live engine previews, compare before/after, review, approve and export full-resolution JPEGs.</p>
          </div>
          <Link href={`/admin/editor/projects/${project.id}/edit`} className="px-4 py-2 text-sm font-semibold rounded-lg bg-[var(--pv-accent)] text-[var(--pv-accent-on)]">Open workspace</Link>
        </section>
      )}
      {project.summary.uploadedCount > 0 && (
        <PreviewsSection projectId={project.id} photos={project.photos} processingEnabled={!!config?.processingEnabled}
          editing={{ enabled: !!config?.editingEnabled, devTools: !!config?.editingDevTools, fullRender: !!config?.fullRenderEnabled }} />
      )}
      {config?.fullRenderEnabled && project.summary.uploadedCount > 0 && (
        <RenderSummaryLine projectId={project.id} />
      )}

      {/* Review, approval and full-resolution export live in the editing
          workspace; this placeholder only shows while it is switched off. */}
      {!config?.workspaceEnabled && (
      <section className="bg-[var(--pv-card)] border border-[var(--pv-border)] rounded-2xl p-5 sm:p-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-[var(--pv-text)]">Review &amp; export</h2>
          <p className="text-xs text-[var(--pv-muted)] mt-1">Not switched on yet on this server. Once the editing workspace is on, review, approval and export happen there.</p>
        </div>
        <div className="flex items-center gap-2">
          <ComingSoonBadge />
          <button type="button" disabled className="px-4 py-2 border border-[var(--pv-border)] text-[var(--pv-text-secondary)] text-sm font-semibold rounded-xl disabled:opacity-50 disabled:cursor-not-allowed">Review edits</button>
          <button type="button" disabled className="px-4 py-2 bg-[var(--pv-accent)] text-[var(--pv-accent-on)] text-sm font-semibold rounded-xl disabled:opacity-50 disabled:cursor-not-allowed">Export</button>
        </div>
      </section>
      )}
    </div>
  )
}

// ── photo row ─────────────────────────────────────────────────────────

function PhotoRow({ photo, task, onRetry, onCancel, onRemove }: {
  photo: ServerPhoto; task?: TaskSnapshot; onRetry: () => void; onCancel: () => void; onRemove: () => void
}) {
  const done = photo.status === 'UPLOADED' || task?.state === 'done'
  const pct = done ? 100 : task ? Math.round((task.loaded / Math.max(1, photo.sizeBytes)) * 100) : 0
  let label: string, tone = 'text-[var(--pv-muted)]'
  if (done) { label = 'Uploaded'; tone = 'text-green-700' }
  else if (task?.state === 'uploading') label = `${pct}%${task.attempt > 1 ? ` · retry ${task.attempt - 1}` : ''}`
  else if (task?.state === 'verifying') label = 'Verifying…'
  else if (task?.state === 'queued') label = 'Waiting'
  else if (task?.state === 'failed' || (!task && photo.status === 'FAILED')) { label = 'Failed'; tone = 'text-red-600' }
  else if (task?.state === 'cancelled') label = 'Cancelled'
  else label = 'Needs file'
  const error = task?.state === 'failed' ? task.error : !task && photo.status === 'FAILED' ? photo.error : null
  const active = task && ['queued', 'uploading', 'verifying'].includes(task.state)

  return (
    <li className="flex items-center gap-3 px-3 py-2">
      <span className="w-12 flex-shrink-0 text-[10px] font-bold uppercase text-center rounded px-1 py-0.5 bg-[var(--pv-accent-tint)] text-[var(--pv-accent)]">{photo.extension}</span>
      <div className="flex-1 min-w-0">
        <div className="flex justify-between gap-2">
          <p className="text-sm text-[var(--pv-text)] truncate" title={photo.originalFilename}>{photo.originalFilename}</p>
          <span className="text-xs text-[var(--pv-muted)] flex-shrink-0">{formatBytes(photo.sizeBytes)}</span>
        </div>
        <div className="flex items-center gap-2 mt-1">
          <div className="flex-1 h-1 rounded-full bg-[var(--pv-accent-tint)] overflow-hidden"
            role="progressbar" aria-label={`Upload progress for ${photo.originalFilename}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
            <div className={`h-full ${done ? 'bg-green-600' : 'bg-[var(--pv-accent)]'}`} style={{ width: `${pct}%` }} />
          </div>
          <span className={`text-[11px] w-24 text-right flex-shrink-0 ${tone}`}>{label}</span>
        </div>
        {error && <p className="text-[11px] text-red-600 mt-0.5 truncate" title={error}>{error}</p>}
      </div>
      <div className="flex items-center gap-1 flex-shrink-0">
        {task && (task.state === 'failed' || task.state === 'cancelled') && (
          <button type="button" onClick={onRetry} className="px-2 py-1 text-[11px] font-semibold text-[var(--pv-accent)] hover:underline">Retry</button>
        )}
        {active && (
          <button type="button" onClick={onCancel} className="px-2 py-1 text-[11px] font-semibold text-[var(--pv-muted)] hover:text-red-600">Cancel</button>
        )}
        {!active && (
          <button type="button" onClick={onRemove} aria-label={`Remove ${photo.originalFilename}`}
            className="w-7 h-7 flex items-center justify-center rounded-lg text-[var(--pv-muted)] hover:text-red-600 hover:bg-red-50 transition-colors">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          </button>
        )}
      </div>
    </li>
  )
}

// ── references ────────────────────────────────────────────────────────

function ReferencesSection({ project, refTask, manager, config, reload }: {
  project: ProjectDetail
  refTask: (r: ServerReference) => TaskSnapshot | undefined
  manager: ReturnType<typeof useProjectUploads>['manager']
  config: EditorConfig | null
  reload: () => Promise<void>
}) {
  const [error, setError] = useState('')
  const [addCategory, setAddCategory] = useState<LightingCategory>('INDOOR')
  const accept = REFERENCE_EXTENSIONS.map(e => `.${e}`).join(',')
  const missing = project.summary.missingReferenceCategories

  function checkFile(file: File) {
    if (!isAcceptedReference(file.name)) { setError(`${file.name}: use JPEG, PNG, WebP or TIFF.`); return false }
    if (config && file.size > config.maxReferenceBytes) { setError(`${file.name} is over the ${formatBytes(config.maxReferenceBytes)} limit.`); return false }
    return true
  }

  async function replace(ref: ServerReference, file: File) {
    if (!checkFile(file)) return
    setError('')
    try {
      await editorApi('POST', `/projects/${project.id}/references/${ref.id}/upload-url`, { filename: file.name, sizeBytes: file.size })
      manager.forget('reference', ref.id)
      manager.enqueue([{ kind: 'reference', id: ref.id, file }])
      await reload()
    } catch (err) { setError((err as Error).message) }
  }

  async function add(file: File) {
    if (!checkFile(file)) return
    setError('')
    try {
      const res = await editorApi<{ reference: ServerReference }>('POST', `/projects/${project.id}/references`, {
        category: addCategory, context: '', filename: file.name, sizeBytes: file.size,
      })
      manager.enqueue([{ kind: 'reference', id: res.reference.id, file }])
      await reload()
    } catch (err) { setError((err as Error).message) }
  }

  async function remove(ref: ServerReference) {
    if (!confirm(`Remove the ${LIGHTING_LABELS[ref.category]} reference?`)) return
    manager.forget('reference', ref.id)
    try { await editorApi('DELETE', `/projects/${project.id}/references/${ref.id}`); await reload() } catch (err) { setError((err as Error).message) }
  }

  async function saveContext(ref: ServerReference, context: string) {
    if (context.trim() === ref.context) return
    try { await editorApi('PATCH', `/projects/${project.id}/references/${ref.id}`, { context }); await reload() } catch (err) { setError((err as Error).message) }
  }

  const requiredOnce = new Set<string>()
  return (
    <section className="bg-[var(--pv-card)] border border-[var(--pv-border)] rounded-2xl p-5 sm:p-6">
      <h2 className="text-base font-semibold text-[var(--pv-text)] mb-1">Reference images</h2>
      {project.historicalCollection
        ? <p className="text-sm text-[var(--pv-muted)] mb-4">
            Style source: historical collection{' '}
            <Link href={`/admin/editor/historical/${project.historicalCollection.id}`} className="font-semibold text-[var(--pv-accent)] hover:underline">{project.historicalCollection.name}</Link>.
            Reference photos are optional.
          </p>
        : missing.length > 0
        ? <p className="text-sm text-amber-700 mb-4">Still needed: {missing.map(c => LIGHTING_LABELS[c]).join(', ')}.</p>
        : <p className="text-sm text-[var(--pv-muted)] mb-4">All required reference categories are uploaded.</p>}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {project.references.map(ref => {
          // The first reference of each required category can't be removed.
          const isRequired = ['LOW_LIGHT', 'DAYLIGHT', 'INDOOR_OUTDOOR'].includes(ref.category) && !requiredOnce.has(ref.category)
          if (isRequired) requiredOnce.add(ref.category)
          return (
            <ReferenceTile key={`${ref.id}:${ref.originalFilename}:${ref.status}`} projectId={project.id} reference={ref} task={refTask(ref)} accept={accept}
              removable={!isRequired} onReplace={f => replace(ref, f)} onRemove={() => remove(ref)}
              onRetry={() => manager.retry(`reference:${ref.id}`)} onSaveContext={c => saveContext(ref, c)} />
          )
        })}
      </div>
      {error && <p className="text-sm text-red-600 mt-3" role="alert">{error}</p>}
      {(!config || project.references.length < config.maxReferences) && (
        <div className="flex flex-wrap items-center gap-2 mt-4">
          <label className="text-sm text-[var(--pv-text-secondary)]">
            <span className="sr-only">Category for new reference</span>
            <select value={addCategory} onChange={e => setAddCategory(e.target.value as LightingCategory)}
              className="text-sm border border-[var(--pv-border)] rounded-lg px-2 py-1.5 focus:outline-none focus:border-[var(--pv-accent)]">
              {OPTIONAL_CATEGORIES.map(c => <option key={c} value={c}>{LIGHTING_LABELS[c]}</option>)}
            </select>
          </label>
          <label className="text-sm font-semibold text-[var(--pv-accent)] hover:underline cursor-pointer">
            + Add another reference image
            <input type="file" accept={accept} className="sr-only" onChange={e => { const f = e.target.files?.[0]; if (f) add(f); e.target.value = '' }} />
          </label>
        </div>
      )}
    </section>
  )
}

function ReferenceTile({ projectId, reference: ref, task, accept, removable, onReplace, onRemove, onRetry, onSaveContext }: {
  projectId: number; reference: ServerReference; task?: TaskSnapshot; accept: string; removable: boolean
  onReplace: (f: File) => void; onRemove: () => void; onRetry: () => void; onSaveContext: (c: string) => void
}) {
  const [preview, setPreview] = useState<string | null>(null)
  const [context, setContext] = useState(ref.context)
  const uploaded = ref.status === 'UPLOADED' || task?.state === 'done'
  const canPreview = isPreviewable(ref.originalFilename)

  useEffect(() => {
    if (ref.status !== 'UPLOADED' || !canPreview) return
    let live = true
    editorApi<{ url: string }>('GET', `/projects/${projectId}/references/${ref.id}/preview-url`)
      .then(r => { if (live) setPreview(r.url) }).catch(() => {})
    return () => { live = false }
  }, [projectId, ref.id, ref.status, canPreview])

  let status: string, tone = 'text-[var(--pv-muted)]'
  if (uploaded) { status = 'Uploaded'; tone = 'text-green-700' }
  else if (task?.state === 'uploading') status = `Uploading ${Math.round((task.loaded / Math.max(1, task.size)) * 100)}%`
  else if (task?.state === 'verifying') status = 'Verifying…'
  else if (task?.state === 'queued') status = 'Waiting'
  else if (task?.state === 'failed' || ref.status === 'FAILED') { status = 'Failed'; tone = 'text-red-600' }
  else status = 'Needs file'
  const error = task?.state === 'failed' ? task.error : ref.status === 'FAILED' ? ref.error : null

  return (
    <div className="flex flex-col rounded-xl border border-[var(--pv-border)] p-3">
      <div className="flex items-center justify-between gap-2 mb-2">
        <p className="text-sm font-semibold text-[var(--pv-text)]">{LIGHTING_LABELS[ref.category]}{!removable && <span className="text-red-600"> *</span>}</p>
        <span className={`text-xs font-semibold ${tone}`}>{status}</span>
      </div>
      <div className="aspect-[4/5] rounded-lg overflow-hidden bg-[var(--pv-bg)] border border-[var(--pv-border)] flex items-center justify-center">
        {preview
          // eslint-disable-next-line @next/next/no-img-element -- short-lived signed URL
          ? <img src={preview} alt={`${LIGHTING_LABELS[ref.category]} reference`} className="w-full h-full object-cover" />
          : <span className="text-xs text-[var(--pv-muted)] px-3 text-center">{uploaded && !canPreview ? 'No preview for this format' : ref.originalFilename}</span>}
      </div>
      <p className="text-xs text-[var(--pv-muted)] mt-1.5 truncate" title={ref.originalFilename}>{ref.originalFilename} · {formatBytes(ref.sizeBytes)}</p>
      {error && <p className="text-[11px] text-red-600 mt-1">{error}</p>}
      <div className="flex gap-2 mt-2">
        <label className="flex-1 py-1.5 text-xs font-semibold text-center border border-[var(--pv-border)] rounded-lg text-[var(--pv-text-secondary)] hover:border-[var(--pv-accent)] hover:text-[var(--pv-accent)] cursor-pointer">
          {uploaded ? 'Replace' : 'Select file'}
          <input type="file" accept={accept} className="sr-only" onChange={e => { const f = e.target.files?.[0]; if (f) onReplace(f); e.target.value = '' }} />
        </label>
        {task?.state === 'failed' && (
          <button type="button" onClick={onRetry} className="flex-1 py-1.5 text-xs font-semibold border border-[var(--pv-border)] rounded-lg text-[var(--pv-accent)]">Retry</button>
        )}
        {removable && (
          <button type="button" onClick={onRemove} className="flex-1 py-1.5 text-xs font-semibold border border-[var(--pv-border)] rounded-lg text-red-600 hover:border-red-600">Remove</button>
        )}
      </div>
      <label className="block mt-3">
        <span className="text-xs font-semibold text-[var(--pv-text-secondary)]">Editing instructions</span>
        <textarea value={context} onChange={e => setContext(e.target.value)} onBlur={() => onSaveContext(context)} rows={2} maxLength={500}
          placeholder={CONTEXT_PLACEHOLDERS[ref.category]}
          className="mt-1 w-full px-3 py-2 border border-[var(--pv-border)] rounded-lg text-sm text-[var(--pv-text)] resize-none focus:outline-none focus:border-[var(--pv-accent)]" />
      </label>
    </div>
  )
}
