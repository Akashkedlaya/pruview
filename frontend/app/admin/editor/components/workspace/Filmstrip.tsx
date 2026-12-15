'use client'

import { useEffect, useRef, useState } from 'react'
import { editorApi } from '../../lib/api'
import { REVIEW_LABELS, visibleRange, type FilmPhoto } from '../../lib/workspace'

const ITEM = 104   // px per thumbnail slot

type UrlEntry = { url: string; expires: number }

// Virtualised: only the visible thumbnails (+ overscan) are in the DOM, and
// signed URLs are requested in batches for exactly those, then cached until
// shortly before they expire. Further pages of the list load on scroll.
export default function Filmstrip({ projectId, photos, total, selectedId, onSelect, onNeedMore }: {
  projectId: number; photos: FilmPhoto[]; total: number; selectedId: number | null
  onSelect: (id: number) => void; onNeedMore: () => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const [scroll, setScroll] = useState(0)
  const [width, setWidth] = useState(0)
  const urls = useRef(new Map<number, UrlEntry>())
  const [, bump] = useState(0)
  const pending = useRef(new Set<number>())

  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => setWidth(el.clientWidth))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Keep the selected photo in view.
  useEffect(() => {
    const el = box.current
    const i = photos.findIndex(p => p.id === selectedId)
    if (!el || i < 0) return
    const left = i * ITEM
    if (left < el.scrollLeft || left + ITEM > el.scrollLeft + el.clientWidth) el.scrollTo({ left: left - el.clientWidth / 2 + ITEM / 2, behavior: 'smooth' })
  }, [selectedId, photos])

  const { start, end } = visibleRange(scroll, width, ITEM, photos.length, 6)
  const visible = photos.slice(start, end)

  useEffect(() => {
    if (end >= photos.length - 10 && photos.length < total) onNeedMore()
    const now = Date.now()
    const need = visible.filter(p => p.processingStatus === 'PREVIEW_READY' && !pending.current.has(p.id)
      && !((urls.current.get(p.id)?.expires ?? 0) > now)).map(p => p.id).slice(0, 100)
    if (need.length === 0) return
    need.forEach(id => pending.current.add(id))
    editorApi<{ urls: { photoId: number; url: string }[]; expiresIn: number }>('POST', `/projects/${projectId}/previews/urls`, { photoIds: need })
      .then(r => {
        const exp = Date.now() + (r.expiresIn - 60) * 1000
        r.urls.forEach(u => urls.current.set(u.photoId, { url: u.url, expires: exp }))
        bump(n => n + 1)
      })
      .catch(() => {})
      .finally(() => need.forEach(id => pending.current.delete(id)))
  }, [start, end, photos, total, projectId, onNeedMore]) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div ref={box} className="h-full overflow-x-auto overflow-y-hidden" onScroll={e => setScroll((e.target as HTMLDivElement).scrollLeft)}>
      <div className="relative h-full" style={{ width: photos.length * ITEM }}>
        {visible.map((p, k) => {
          const i = start + k
          const u = urls.current.get(p.id)
          const sel = p.id === selectedId
          return (
            <button key={p.id} type="button" onClick={() => onSelect(p.id)} title={`${p.originalFilename} — ${REVIEW_LABELS[p.reviewStatus]}`}
              aria-label={`${p.originalFilename}, ${p.edited ? 'edited' : 'unedited'}, ${REVIEW_LABELS[p.reviewStatus]}`} aria-current={sel}
              className={`absolute top-1 bottom-1 rounded overflow-hidden border-2 ${sel ? 'border-[var(--pv-accent)]' : 'border-transparent hover:border-[var(--pv-border)]'}`}
              style={{ left: i * ITEM + 2, width: ITEM - 4 }}>
              {u
                // eslint-disable-next-line @next/next/no-img-element -- short-lived signed URL
                ? <img src={u.url} alt="" loading="lazy" decoding="async" className="w-full h-full object-cover"
                    onError={() => { urls.current.delete(p.id); bump(n => n + 1) }} />
                : <span className="flex w-full h-full items-center justify-center bg-[var(--pv-card)] text-[9px] text-[var(--pv-muted)] px-1 text-center">
                    {p.processingStatus === 'PROCESSING_FAILED' ? 'Processing failed' : p.processingStatus === 'PREVIEW_READY' ? '' : 'No preview yet'}
                  </span>}
              <span className="absolute left-0 right-0 bottom-0 flex items-center gap-1 px-1 py-0.5 bg-black/65 text-[9px] text-white">
                <span className="truncate flex-1 text-left">{p.originalFilename}</span>
                {p.edited && <span title="Edited" className="w-1.5 h-1.5 rounded-full bg-sky-400" />}
                {p.reviewStatus === 'APPROVED' && <span title="Approved" className="text-emerald-400">✓</span>}
                {p.reviewStatus === 'NEEDS_CHANGES' && <span title="Needs changes" className="text-amber-400">!</span>}
                {p.fullRenderStatus === 'RENDERED' && <span title="Full-resolution output rendered" className="text-[8px] px-0.5 rounded bg-white/20">FR</span>}
                {p.processingStatus === 'PROCESSING_FAILED' && <span title="Processing failed" className="text-red-400">✕</span>}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}
