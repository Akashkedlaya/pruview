'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { editorApi } from '../lib/api'
import EditPanel from './EditPanel'
import {
  formatBytes, formatCaptureTime, formatDuration,
  type PhotoDetail, type ProcessingState, type ServerPhoto,
} from '../lib/editor'

const PAGE = 48

// Preview generation (Phase 3). Previews are neutral renderings of the RAW
// files for viewing — they are NOT AI-edited photos. Processing runs on the
// server, so it continues if the photographer leaves or closes the page.
export default function PreviewsSection({ projectId, photos, processingEnabled, editing = { enabled: false, devTools: false } }: {
  projectId: number
  photos: ServerPhoto[]
  processingEnabled: boolean
  editing?: { enabled: boolean; devTools: boolean; fullRender?: boolean }
}) {
  const [state, setState] = useState<ProcessingState | null>(null)
  const [urls, setUrls] = useState<Record<number, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [visible, setVisible] = useState(PAGE)
  const [selected, setSelected] = useState<number | null>(null)
  const requested = useRef(new Set<number>())

  const load = useCallback(async () => {
    try { setState(await editorApi<ProcessingState>('GET', `/projects/${projectId}/processing`)) }
    catch (err) { setError((err as Error).message) }
  }, [projectId])

  useEffect(() => { load() }, [load])

  const s = state?.summary
  const active = !!s && s.queued + s.processing > 0

  // Poll while jobs are queued or running (restores status on return, too).
  useEffect(() => {
    if (!active) return
    const t = setInterval(load, 3000)
    return () => clearInterval(t)
  }, [active, load])

  const names = useMemo(() => new Map(photos.map(p => [p.id, p])), [photos])
  const items = state?.photos ?? []
  const shown = items.slice(0, visible)

  // Fetch signed thumbnail URLs for visible ready previews, in batches.
  useEffect(() => {
    const need = shown.filter(p => p.processingStatus === 'PREVIEW_READY' && !urls[p.id] && !requested.current.has(p.id)).map(p => p.id)
    if (need.length === 0) return
    need.forEach(id => requested.current.add(id))
    editorApi<{ urls: { photoId: number; url: string }[] }>('POST', `/projects/${projectId}/previews/urls`, { photoIds: need.slice(0, 100) })
      .then(r => setUrls(prev => ({ ...prev, ...Object.fromEntries(r.urls.map(u => [u.photoId, u.url])) })))
      .catch(() => need.forEach(id => requested.current.delete(id)))
  }, [shown, urls, projectId])

  async function generate() {
    setBusy(true); setError('')
    try { await editorApi('POST', `/projects/${projectId}/previews`); await load() }
    catch (err) { setError((err as Error).message) }
    finally { setBusy(false) }
  }

  async function retry(photoId?: number) {
    setError('')
    try {
      await editorApi('POST', photoId ? `/projects/${projectId}/photos/${photoId}/previews/retry` : `/projects/${projectId}/previews/retry-failed`)
      await load()
    } catch (err) { setError((err as Error).message) }
  }

  if (!state || !s) {
    return <Shell><p className="text-sm text-[var(--pv-muted)]">Loading…</p></Shell>
  }

  const tiles = [
    { label: 'Imported', value: s.uploaded },
    { label: 'Queued', value: s.queued },
    { label: 'Processing', value: s.processing },
    { label: 'Previews ready', value: s.ready },
    { label: 'Failed', value: s.failed },
  ]
  const eta = active
    ? (s.etaSeconds !== null ? formatDuration(s.etaSeconds) : 'Measuring processing speed…')
    : s.submitted > 0 ? 'Done' : '—'

  return (
    <Shell>
      <div className="flex flex-wrap items-start justify-between gap-3 mb-4">
        <div>
          <h2 className="text-base font-semibold text-[var(--pv-text)]">Previews</h2>
          <p className="text-xs text-[var(--pv-muted)] mt-1 max-w-xl">
            Previews are standard renderings of your originals so you can view them. They are <strong className="text-[var(--pv-text-secondary)]">not AI-edited</strong> —
            editing comes in a later phase. Your original files are never changed.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {s.failed > 0 && processingEnabled && (
            <button type="button" onClick={() => retry()} className="px-3 py-1.5 text-xs font-semibold border border-[var(--pv-border)] rounded-lg text-[var(--pv-accent)] hover:border-[var(--pv-accent)]">
              Retry {s.failed} failed
            </button>
          )}
          <button type="button" onClick={generate} disabled={!processingEnabled || busy || s.pending === 0}
            className="px-4 py-2 text-sm font-semibold rounded-xl bg-[var(--pv-accent)] text-[var(--pv-accent-on)] hover:bg-[var(--pv-accent-hover)] disabled:opacity-50 disabled:cursor-not-allowed">
            {busy ? 'Queuing…' : s.pending > 0 ? `Generate Previews (${s.pending.toLocaleString('en-IN')})` : 'Generate Previews'}
          </button>
        </div>
      </div>

      {!processingEnabled && (
        <p className="text-sm text-amber-700 mb-4">Preview generation isn&apos;t switched on for this account yet.</p>
      )}
      {error && <p className="text-sm text-red-600 mb-3" role="alert">{error}</p>}

      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 mb-4">
        {tiles.map(t => (
          <div key={t.label} className="rounded-xl border border-[var(--pv-border)] px-3 py-2.5">
            <p className="text-lg font-bold text-[var(--pv-text)]">{t.value.toLocaleString('en-IN')}</p>
            <p className="text-[11px] text-[var(--pv-muted)]">{t.label}</p>
          </div>
        ))}
      </div>

      {s.submitted > 0 && (
        <div className="mb-4">
          <div className="flex justify-between text-xs text-[var(--pv-text-secondary)] mb-1.5">
            <span>{(s.ready + s.failed).toLocaleString('en-IN')} of {s.submitted.toLocaleString('en-IN')} processed{s.failed ? ` · ${s.failed} failed` : ''}</span>
            <span>{s.percent}%</span>
          </div>
          <div className="h-2 rounded-full bg-[var(--pv-accent-tint)] overflow-hidden" role="progressbar" aria-label="Preview progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={s.percent}>
            <div className="h-full bg-[var(--pv-accent)] transition-all" style={{ width: `${s.percent}%` }} />
          </div>
          <p className="text-xs text-[var(--pv-muted)] mt-1.5">
            Time remaining: <span className="text-[var(--pv-text-secondary)]">{eta}</span>
            {s.photosPerMinute !== null && active && <> · {s.photosPerMinute} photos/min</>}
            {active && <> · Processing continues on the server — you can leave this page.</>}
          </p>
        </div>
      )}

      {items.length > 0 && (
        <div className="grid grid-cols-3 sm:grid-cols-4 lg:grid-cols-6 gap-2">
          {shown.map(p => {
            const photo = names.get(p.id)
            const ready = p.processingStatus === 'PREVIEW_READY'
            return (
              <button key={p.id} type="button" onClick={() => setSelected(p.id)} title={photo?.originalFilename}
                className="group relative aspect-square rounded-lg overflow-hidden border border-[var(--pv-border)] bg-[var(--pv-bg)] text-left focus:outline-none focus:ring-2 focus:ring-[var(--pv-accent)]">
                {ready && urls[p.id]
                  // eslint-disable-next-line @next/next/no-img-element -- short-lived signed URL
                  ? <img src={urls[p.id]} alt={photo?.originalFilename ?? 'Preview'} loading="lazy" className="w-full h-full object-cover" />
                  : <span className="absolute inset-0 flex items-center justify-center text-[10px] text-center px-1 text-[var(--pv-muted)]">
                      {p.processingStatus === 'PROCESSING' ? 'Processing…'
                        : p.processingStatus === 'QUEUED' ? 'Queued'
                        : p.processingStatus === 'PROCESSING_FAILED' ? <span className="text-red-600 font-semibold">Failed</span>
                        : ready ? 'Loading…' : 'Not generated'}
                    </span>}
                <span className="absolute bottom-0 inset-x-0 px-1.5 py-0.5 bg-black/60 text-[10px] text-white truncate">{photo?.originalFilename}</span>
              </button>
            )
          })}
        </div>
      )}
      {items.length > visible && (
        <div className="text-center mt-3">
          <button type="button" onClick={() => setVisible(v => v + PAGE * 2)} className="text-xs font-semibold text-[var(--pv-accent)] hover:underline">
            Show more ({(items.length - visible).toLocaleString('en-IN')} remaining)
          </button>
        </div>
      )}

      {selected !== null && (
        <PhotoPanel projectId={projectId} photoId={selected} previewUrl={urls[selected]} processingEnabled={processingEnabled} editing={editing}
          onClose={() => setSelected(null)} onRetry={async () => { await retry(selected); setSelected(null) }} />
      )}
    </Shell>
  )
}

function Shell({ children }: { children: React.ReactNode }) {
  return <section className="bg-[var(--pv-card)] border border-[var(--pv-border)] rounded-2xl p-5 sm:p-6">{children}</section>
}

function PhotoPanel({ projectId, photoId, previewUrl, processingEnabled, editing, onClose, onRetry }: {
  projectId: number; photoId: number; previewUrl?: string; processingEnabled: boolean
  editing: { enabled: boolean; devTools: boolean; fullRender?: boolean }; onClose: () => void; onRetry: () => void
}) {
  const [d, setD] = useState<PhotoDetail | null>(null)
  const [err, setErr] = useState('')
  useEffect(() => {
    editorApi<PhotoDetail>('GET', `/projects/${projectId}/photos/${photoId}`).then(setD).catch(e => setErr((e as Error).message))
  }, [projectId, photoId])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const m = d?.metadata ?? {}
  const rows: [string, string | null | undefined][] = d ? [
    ['Camera', m.camera],
    ['Lens', m.lens],
    ['ISO', m.iso ? String(m.iso) : null],
    ['Aperture', m.apertureText],
    ['Shutter speed', m.shutterText],
    ['Focal length', m.focalLengthMm ? `${m.focalLengthMm} mm` : null],
    ['Captured', formatCaptureTime(m.capturedAt)],
    ['Original size', m.width && m.height ? `${m.width} × ${m.height} px` : null],
    ['Original file', `${d.originalFilename} · ${formatBytes(d.sizeBytes)}`],
    ['Preview', d.previewWidth ? `${d.previewWidth} × ${d.previewHeight} px · ${formatBytes(d.previewSizeBytes ?? 0)}` : null],
    ['Processing time', d.processingDurationMs ? `${(d.processingDurationMs / 1000).toFixed(1)} s` : null],
  ] : []

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="Photo details" onClick={onClose}>
      <div className="bg-[var(--pv-card)] border border-[var(--pv-border)] rounded-2xl w-full max-w-3xl max-h-[90vh] overflow-auto" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-3 border-b border-[var(--pv-border)]">
          <div className="min-w-0">
            <p className="font-semibold text-[var(--pv-text)] truncate">{d?.originalFilename ?? 'Photo'}</p>
            <p className="text-[11px] text-[var(--pv-muted)]">Preview — not AI-edited</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="w-8 h-8 rounded-full border border-[var(--pv-border)] text-[var(--pv-muted)] hover:text-[var(--pv-text)]">✕</button>
        </div>
        <div className="grid md:grid-cols-[3fr_2fr] gap-4 p-5">
          <div className="rounded-lg bg-[var(--pv-bg)] border border-[var(--pv-border)] flex items-center justify-center min-h-[240px]">
            {previewUrl
              // eslint-disable-next-line @next/next/no-img-element -- short-lived signed URL
              ? <img src={previewUrl} alt="Preview" className="max-h-[60vh] w-auto object-contain" />
              : <span className="text-xs text-[var(--pv-muted)]">{d?.processingStatus === 'PROCESSING_FAILED' ? 'No preview — processing failed' : 'No preview yet'}</span>}
          </div>
          <div className="text-sm">
            {err && <p className="text-red-600">{err}</p>}
            {!d && !err && <p className="text-[var(--pv-muted)]">Loading…</p>}
            {d?.processingStatus === 'PROCESSING_FAILED' && (
              <div className="mb-3 px-3 py-2 rounded-lg border border-red-200 bg-red-50 text-red-700 text-xs">
                {d.processingError}
                {processingEnabled && <button type="button" onClick={onRetry} className="block mt-2 font-semibold underline">Retry this photo</button>}
              </div>
            )}
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5">
              {rows.map(([k, v]) => (
                <div key={k} className="contents">
                  <dt className="text-[var(--pv-muted)]">{k}</dt>
                  <dd className="text-[var(--pv-text)] break-words">{v || <span className="text-[var(--pv-muted)]">—</span>}</dd>
                </div>
              ))}
            </dl>
          </div>
        </div>
        {editing.enabled && d?.processingStatus === 'PREVIEW_READY' && (
          <div className="px-5 pb-5">
            <EditPanel projectId={projectId} photoId={photoId} baselineUrl={previewUrl} devTools={editing.devTools} fullRender={!!editing.fullRender} />
          </div>
        )}
      </div>
    </div>
  )
}
