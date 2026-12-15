'use client'

import { useEffect, useRef, useState } from 'react'
import { FIT, clampPan, fitRect, zoomAt, type Size, type View } from '../../lib/workspace'

export type CompareMode = 'after' | 'before' | 'side' | 'split'
export const COMPARE_LABELS: Record<CompareMode, string> = { after: 'After', before: 'Before', side: 'Side by side', split: 'Split' }

type Layer = { url: string | null; label: string; onError?: () => void }

// Both images are laid out in ONE rectangle computed from the photo's
// geometry (fitRect), with one shared zoom/pan transform — so before and
// after stay aligned at every zoom level, in every mode.
export default function Viewer({ geometry, before, after, mode, holdBefore, view, onView, badge }: {
  geometry: Size; before: Layer; after: Layer; mode: CompareMode; holdBefore: boolean
  view: View; onView: (v: View) => void; badge?: React.ReactNode
}) {
  const box = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState<Size>({ width: 0, height: 0 })
  const [split, setSplit] = useState(0.5)
  const drag = useRef<{ x: number; y: number; v: View } | null>(null)
  const splitting = useRef(false)

  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => setSize({ width: el.clientWidth, height: el.clientHeight }))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const effective: CompareMode = holdBefore ? 'before' : mode
  const paneSize = effective === 'side' ? { width: Math.max(0, size.width / 2 - 4), height: size.height } : size
  const rect = fitRect(paneSize, geometry)

  // Wheel zoom is attached natively so it can preventDefault (React wheel listeners are passive).
  const viewRef = useRef(view); viewRef.current = view
  const rectRef = useRef(rect); rectRef.current = rect
  const sideRef = useRef(effective === 'side'); sideRef.current = effective === 'side'
  useEffect(() => {
    const el = box.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const b = el.getBoundingClientRect()
      const paneW = sideRef.current ? b.width / 2 : b.width
      const localX = (e.clientX - b.left) % paneW
      const at = { x: localX - paneW / 2, y: e.clientY - b.top - b.height / 2 }
      const factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0025))
      onView(clampPan(zoomAt(viewRef.current, factor, at), rectRef.current))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [onView])

  function onPointerDown(e: React.PointerEvent) {
    if ((e.target as HTMLElement).dataset.splitHandle) { splitting.current = true; (e.target as HTMLElement).setPointerCapture(e.pointerId); return }
    if (view.zoom <= 1) return
    drag.current = { x: e.clientX, y: e.clientY, v: view }
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  }
  function onPointerMove(e: React.PointerEvent) {
    if (splitting.current && box.current) {
      const b = box.current.getBoundingClientRect()
      setSplit(Math.min(1, Math.max(0, (e.clientX - b.left - rect.left) / Math.max(1, rect.width))))
      return
    }
    const d = drag.current
    if (!d) return
    onView(clampPan({ zoom: d.v.zoom, x: d.v.x + e.clientX - d.x, y: d.v.y + e.clientY - d.y }, rect))
  }
  function onPointerUp() { drag.current = null; splitting.current = false }

  const transform = `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`
  const imgStyle = { position: 'absolute' as const, inset: 0, width: '100%', height: '100%', objectFit: 'fill' as const, userSelect: 'none' as const }

  function pane(layers: { layer: Layer; clip?: string }[], key: string, caption?: string) {
    return (
      <div key={key} className="relative h-full overflow-hidden" style={{ width: paneSize.width }}>
        <div style={{ position: 'absolute', left: rect.left, top: rect.top, width: rect.width, height: rect.height, transform, transformOrigin: 'center', willChange: 'transform' }}>
          {layers.map(({ layer, clip }, i) => layer.url
            // eslint-disable-next-line @next/next/no-img-element -- short-lived signed / blob URLs
            ? <img key={i} src={layer.url} alt={layer.label} draggable={false} onError={layer.onError} style={{ ...imgStyle, clipPath: clip }} />
            : <div key={i} className="absolute inset-0 flex items-center justify-center text-xs text-[var(--pv-muted)] bg-[var(--pv-card)]" style={{ clipPath: clip }}>{layer.label}: not available</div>)}
        </div>
        {caption && <span className="absolute top-2 left-2 text-[11px] px-2 py-0.5 rounded bg-black/60 text-white pointer-events-none">{caption}</span>}
      </div>
    )
  }

  let content: React.ReactNode
  if (effective === 'side') {
    content = <div className="flex h-full gap-2">{pane([{ layer: before }], 'b', before.label)}{pane([{ layer: after }], 'a', after.label)}</div>
  } else if (effective === 'split') {
    const pct = (split * 100).toFixed(2)
    content = (
      <div className="relative h-full">
        {pane([{ layer: before }, { layer: after, clip: `inset(0 0 0 ${pct}%)` }], 's')}
        <span className="absolute top-2 left-2 text-[11px] px-2 py-0.5 rounded bg-black/60 text-white pointer-events-none">{before.label}</span>
        <span className="absolute top-2 right-2 text-[11px] px-2 py-0.5 rounded bg-black/60 text-white pointer-events-none">{after.label}</span>
        {view.zoom === 1 && (
          <div data-split-handle="1" role="slider" aria-label="Split position" aria-valuenow={Math.round(split * 100)} aria-valuemin={0} aria-valuemax={100} tabIndex={0}
            onKeyDown={e => { if (e.key === 'ArrowLeft') setSplit(s => Math.max(0, s - 0.02)); if (e.key === 'ArrowRight') setSplit(s => Math.min(1, s + 0.02)) }}
            className="absolute top-0 bottom-0 w-3 -ml-1.5 cursor-ew-resize flex justify-center"
            style={{ left: rect.left + rect.width * split }}>
            <span data-split-handle="1" className="w-0.5 h-full bg-white/90 shadow" />
          </div>
        )}
      </div>
    )
  } else {
    const layer = effective === 'before' ? before : after
    content = pane([{ layer }], 'o', holdBefore ? `${before.label} (holding Space)` : layer.label)
  }

  return (
    <div ref={box} className="relative w-full h-full select-none" style={{ cursor: view.zoom > 1 ? (drag.current ? 'grabbing' : 'grab') : 'default', touchAction: 'none' }}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
      onDoubleClick={() => onView(FIT)}>
      {content}
      {badge && <div className="absolute bottom-2 left-2 pointer-events-none">{badge}</div>}
    </div>
  )
}
