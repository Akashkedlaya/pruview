'use client'

import { useEffect, useState } from 'react'
import { editorApi } from '../../lib/api'
import { LIGHTING_LABELS, formatCaptureTime, isPreviewable, type LightingCategory, type PhotoMetadata, type RecipeVersion, type ServerReference } from '../../lib/editor'
import { REVIEW_LABELS, SHORTCUTS, type CopyGroup, type RecipeSchema, type ReviewStatus } from '../../lib/workspace'

export type HistoryVersion = RecipeVersion & { label: string | null; source: string | null; restoredFrom: number | null }
export type ReviewState = {
  status: ReviewStatus; reviewedVersion: number | null; note: string | null; reviewedAt: string | null
  deliveryReady: boolean; approvedRenderId: string | null
  history: { id: number; version: number; status: ReviewStatus; note: string | null; createdAt: string }[]
}

const time = (s: string) => new Date(s).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

export function Section({ title, children, defaultOpen = true, right }: { title: string; children: React.ReactNode; defaultOpen?: boolean; right?: React.ReactNode }) {
  return (
    <details open={defaultOpen} className="group border-b border-[var(--pv-border)] py-2">
      <summary className="flex items-center justify-between cursor-pointer list-none text-xs font-semibold text-[var(--pv-text)] select-none">
        <span><span className="inline-block mr-1 transition-transform group-open:rotate-90">›</span>{title}</span>{right}
      </summary>
      <div className="mt-2">{children}</div>
    </details>
  )
}

// ── history ────────────────────────────────────────────────────────────
export function HistoryPanel({ versions, current, disabled, onRestore }: {
  versions: HistoryVersion[]; current: number; disabled: boolean; onRestore: (v: number) => void
}) {
  if (versions.length === 0) return <p className="text-[11px] text-[var(--pv-muted)]">No saved versions yet. Every committed adjustment is saved as a version.</p>
  return (
    <ol className="max-h-56 overflow-y-auto space-y-0.5 pr-1">
      {versions.map(v => (
        <li key={v.id} className={`flex items-center gap-2 px-1.5 py-1 rounded text-[11px] ${v.version === current ? 'bg-[var(--pv-accent-tint)]' : ''}`}>
          <span className="w-7 shrink-0 tabular-nums text-[var(--pv-muted)]">v{v.version}</span>
          <span className="flex-1 min-w-0">
            <span className="block truncate text-[var(--pv-text)]" title={v.label ?? undefined}>{v.label || (v.source === 'api' ? 'Saved recipe' : 'Edit')}</span>
            <span className="block text-[10px] text-[var(--pv-muted)]">{time(v.createdAt)}{v.version === current ? ' · current' : ''}</span>
          </span>
          {v.version !== current && (
            <button type="button" disabled={disabled} onClick={() => onRestore(v.version)}
              className="text-[10px] text-[var(--pv-accent)] hover:underline disabled:opacity-40">Restore</button>
          )}
        </li>
      ))}
    </ol>
  )
}

// ── review ─────────────────────────────────────────────────────────────
const STATUS_STYLE: Record<ReviewStatus, string> = {
  NOT_REVIEWED: 'bg-white/10 text-[var(--pv-text-secondary)]', NEEDS_CHANGES: 'bg-amber-500/20 text-amber-300', APPROVED: 'bg-emerald-500/20 text-emerald-300',
}
export function ReviewBadge({ status }: { status: ReviewStatus }) {
  return <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${STATUS_STYLE[status]}`}>{REVIEW_LABELS[status]}</span>
}

export function ReviewPanel({ review, version, canReview, busy, onReview }: {
  review: ReviewState; version: number; canReview: boolean; busy: boolean
  onReview: (status: ReviewStatus, note: string | null) => Promise<void>
}) {
  const [note, setNote] = useState(review.note ?? '')
  useEffect(() => setNote(review.note ?? ''), [review.note, review.reviewedAt])
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 flex-wrap">
        <ReviewBadge status={review.status} />
        {review.status !== 'NOT_REVIEWED' && review.reviewedVersion && <span className="text-[10px] text-[var(--pv-muted)]">recipe v{review.reviewedVersion}</span>}
        <span className={`text-[10px] ${review.deliveryReady ? 'text-emerald-300' : 'text-[var(--pv-muted)]'}`}>
          {review.deliveryReady ? '● Delivery-ready (approved + validated full-resolution output)' : review.status === 'APPROVED' ? '○ Not delivery-ready: render the approved version at full resolution' : ''}
        </span>
      </div>
      <textarea value={note} onChange={e => setNote(e.target.value)} rows={2} maxLength={1000} placeholder="Review note (optional)" aria-label="Review note"
        className="w-full text-[11px] p-1.5 rounded border border-[var(--pv-border)]" />
      <div className="flex gap-1.5">
        <button type="button" disabled={!canReview || busy} onClick={() => onReview('APPROVED', note.trim() || null)}
          className="flex-1 px-2 py-1.5 text-[11px] font-semibold rounded bg-emerald-600 text-white disabled:opacity-40">Approve v{version || 1}</button>
        <button type="button" disabled={!canReview || busy} onClick={() => onReview('NEEDS_CHANGES', note.trim() || null)}
          className="flex-1 px-2 py-1.5 text-[11px] font-semibold rounded border border-amber-500/60 text-amber-300 disabled:opacity-40">Needs changes</button>
        {review.status !== 'NOT_REVIEWED' && (
          <button type="button" disabled={!canReview || busy} onClick={() => onReview('NOT_REVIEWED', null)}
            className="px-2 py-1.5 text-[11px] rounded border border-[var(--pv-border)] text-[var(--pv-muted)] disabled:opacity-40">Clear</button>
        )}
      </div>
      {!canReview && <p className="text-[10px] text-[var(--pv-muted)]">Waiting for your latest change to save before reviewing.</p>}
      {review.history.length > 0 && (
        <details>
          <summary className="text-[10px] text-[var(--pv-muted)] cursor-pointer">Review history ({review.history.length})</summary>
          <ol className="mt-1 space-y-0.5 max-h-32 overflow-y-auto">
            {review.history.map(h => (
              <li key={h.id} className="text-[10px] text-[var(--pv-text-secondary)]">
                {time(h.createdAt)} · v{h.version} · {REVIEW_LABELS[h.status]}{h.note ? ` — ${h.note}` : ''}
              </li>
            ))}
          </ol>
        </details>
      )}
    </div>
  )
}

// ── metadata ───────────────────────────────────────────────────────────
export function MetadataPanel({ filename, metadata, width, height, sourceInfo }: {
  filename: string; metadata: PhotoMetadata | null; width?: number | null; height?: number | null; sourceInfo: Record<string, unknown> | null
}) {
  const m = (metadata || {}) as Record<string, unknown>
  const asShot = (sourceInfo?.asShot as { temperature?: number; tint?: number } | undefined)
  const rows: [string, unknown][] = [
    ['File', filename], ['Camera', m.camera ?? m.cameraModel], ['Lens', m.lens], ['ISO', m.iso],
    ['Aperture', m.apertureText], ['Shutter', m.shutterText], ['Focal length', m.focalLengthMm ? `${m.focalLengthMm} mm` : null],
    ['Captured', formatCaptureTime(m.capturedAt as string | undefined)], ['Original size', m.width && m.height ? `${m.width} × ${m.height}` : null],
    ['Preview size', width && height ? `${width} × ${height}` : null],
    ['As-shot white balance', asShot?.temperature ? `≈ ${asShot.temperature} K, tint ${asShot.tint}` : null],
  ]
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-[11px]">
      {rows.filter(([, v]) => v !== null && v !== undefined && v !== '').map(([k, v]) => (
        <div key={k} className="contents"><dt className="text-[var(--pv-muted)]">{k}</dt><dd className="text-[var(--pv-text-secondary)] truncate">{String(v)}</dd></div>
      ))}
    </dl>
  )
}

// ── references (display only; no AI analysis in Phase 6) ───────────────
export function ReferencePanel({ projectId, references }: { projectId: number; references: ServerReference[] }) {
  const [urls, setUrls] = useState<Record<number, string>>({})
  const [big, setBig] = useState<number | null>(null)
  useEffect(() => {
    let live = true
    references.filter(r => r.status === 'UPLOADED' && isPreviewable(r.originalFilename)).forEach(r => {
      editorApi<{ url: string }>('GET', `/projects/${projectId}/references/${r.id}/preview-url`)
        .then(u => live && setUrls(x => ({ ...x, [r.id]: u.url }))).catch(() => {})
    })
    return () => { live = false }
  }, [projectId, references])
  if (references.length === 0) return <p className="text-[11px] text-[var(--pv-muted)]">No reference images in this project.</p>
  return (
    <div className="space-y-2">
      <p className="text-[10px] text-[var(--pv-muted)]">For manual comparison only — automatic reference analysis and style matching are not part of this phase.</p>
      {references.map(r => (
        <figure key={r.id} className="text-[11px]">
          <button type="button" onClick={() => setBig(big === r.id ? null : r.id)} className="block w-full rounded overflow-hidden border border-[var(--pv-border)] bg-[var(--pv-card)]">
            {urls[r.id]
              // eslint-disable-next-line @next/next/no-img-element -- short-lived signed URL
              ? <img src={urls[r.id]} alt={`Reference: ${r.originalFilename}`} className={`w-full ${big === r.id ? 'max-h-[60vh] object-contain' : 'h-24 object-cover'}`} />
              : <span className="block py-6 text-center text-[var(--pv-muted)]">{r.originalFilename}{isPreviewable(r.originalFilename) ? '' : ' (no browser preview for this format)'}</span>}
          </button>
          <figcaption className="mt-0.5">
            <span className="font-semibold text-[var(--pv-text)]">{LIGHTING_LABELS[r.category as LightingCategory] ?? r.category}</span>
            <span className="ml-1 text-[10px] text-[var(--pv-muted)]">· {r.validationStatus === 'VALID' ? 'validated' : (r.validationStatus ?? 'pending').toLowerCase()}</span>
            {r.context && <span className="block text-[var(--pv-text-secondary)]">“{r.context}”</span>}
          </figcaption>
        </figure>
      ))}
    </div>
  )
}

// ── dialogs ────────────────────────────────────────────────────────────
export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose() } }
    window.addEventListener('keydown', k, true)
    return () => window.removeEventListener('keydown', k, true)
  }, [onClose])
  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label={title} onClick={e => e.stopPropagation()}
        className="w-full max-w-md rounded-xl bg-[var(--pv-card)] border border-[var(--pv-border)] p-4 shadow-xl">
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-sm font-semibold text-[var(--pv-text)]">{title}</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="text-[var(--pv-muted)] hover:text-[var(--pv-text)]">✕</button>
        </div>
        {children}
      </div>
    </div>
  )
}

export function ShortcutHelp({ onClose }: { onClose: () => void }) {
  return (
    <Modal title="Keyboard shortcuts" onClose={onClose}>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs">
        {SHORTCUTS.map(s => (
          <div key={s.keys} className="contents">
            <dt><kbd className="px-1.5 py-0.5 rounded border border-[var(--pv-border)] text-[11px] text-[var(--pv-text)]">{s.keys}</kbd></dt>
            <dd className="text-[var(--pv-text-secondary)]">{s.action}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-3 text-[10px] text-[var(--pv-muted)]">Navigation shortcuts are ignored while a text or number field has focus.</p>
    </Modal>
  )
}

export function CopyDialog({ schema, initial, onCopy, onClose }: {
  schema: RecipeSchema; initial: CopyGroup[]; onCopy: (groups: CopyGroup[]) => void; onClose: () => void
}) {
  const [sel, setSel] = useState<CopyGroup[]>(initial)
  return (
    <Modal title="Copy adjustments" onClose={onClose}>
      <p className="text-[11px] text-[var(--pv-muted)] mb-2">Choose which groups to copy. White balance is copied as temperature/tint and re-computed with each camera&apos;s own colour data; it is not copied between RAW and JPEG photos.</p>
      <div className="space-y-1">
        {schema.copyGroups.map(g => (
          <label key={g.key} className="flex items-center gap-2 text-xs text-[var(--pv-text)]">
            <input type="checkbox" checked={sel.includes(g.key)} onChange={e => setSel(s => e.target.checked ? [...s, g.key] : s.filter(x => x !== g.key))} />
            {g.label}
          </label>
        ))}
      </div>
      <div className="flex justify-between mt-4">
        <div className="flex gap-2 text-[11px]">
          <button type="button" className="text-[var(--pv-accent)]" onClick={() => setSel(schema.copyGroups.map(g => g.key))}>All</button>
          <button type="button" className="text-[var(--pv-accent)]" onClick={() => setSel([])}>None</button>
        </div>
        <button type="button" disabled={sel.length === 0} onClick={() => onCopy(sel)}
          className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-[var(--pv-accent)] text-[var(--pv-accent-on)] disabled:opacity-40">Copy {sel.length} group{sel.length === 1 ? '' : 's'}</button>
      </div>
    </Modal>
  )
}
