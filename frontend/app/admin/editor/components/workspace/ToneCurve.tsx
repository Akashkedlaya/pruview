'use client'

import { useRef, useState } from 'react'
import { addPoint, evalCurve, movePoint, removePoint, type CurveChannel, type Point } from '../../lib/workspace'

const COLOURS: Record<CurveChannel, string> = { master: '#e5e5e5', red: '#ff6b6b', green: '#5fd38d', blue: '#6ea8ff' }
const NAMES: Record<CurveChannel, string> = { master: 'RGB', red: 'Red', green: 'Green', blue: 'Blue' }

// Point curve editor with the engine's constraints (2–16 points, x strictly
// increasing, endpoints fixed at x = 0 and 1). Drag = live draft preview;
// release = one committed action. Click the line to add, double-click a
// point to remove.
export default function ToneCurve({ curves, channels, maxPoints, disabled, onChange, onCommit }: {
  curves: Record<CurveChannel, Point[]>; channels: CurveChannel[]; maxPoints: number; disabled?: boolean
  onChange: (ch: CurveChannel, pts: Point[]) => void
  onCommit: (ch: CurveChannel, pts: Point[]) => void
}) {
  const [ch, setCh] = useState<CurveChannel>('master')
  const svg = useRef<SVGSVGElement>(null)
  const drag = useRef<{ i: number; pts: Point[] } | null>(null)
  const S = 200
  const pts = curves[ch]

  const toUnit = (e: React.PointerEvent | React.MouseEvent) => {
    const b = svg.current!.getBoundingClientRect()
    return { x: (e.clientX - b.left) / b.width, y: 1 - (e.clientY - b.top) / b.height }
  }

  const path = Array.from({ length: 65 }, (_, i) => {
    const x = i / 64
    return `${i ? 'L' : 'M'}${(x * S).toFixed(1)} ${((1 - evalCurve(pts, x)) * S).toFixed(1)}`
  }).join(' ')

  function down(e: React.PointerEvent) {
    if (disabled) return
    const u = toUnit(e)
    let i = pts.findIndex(p => Math.hypot((p[0] - u.x) * S, (p[1] - u.y) * S) < 9)
    let next = pts
    if (i === -1) {
      const added = addPoint(pts, u.x, u.y, maxPoints)
      if (added.index === -1) return
      next = added.points; i = added.index
      onChange(ch, next)
    }
    drag.current = { i, pts: next }
    svg.current!.setPointerCapture(e.pointerId)
  }
  function move(e: React.PointerEvent) {
    const d = drag.current
    if (!d) return
    const u = toUnit(e)
    d.pts = movePoint(d.pts, d.i, u.x, u.y)
    onChange(ch, d.pts)
  }
  function up() {
    const d = drag.current
    drag.current = null
    if (d) onCommit(ch, d.pts)
  }

  return (
    <div>
      <div className="flex gap-1 mb-2" role="tablist" aria-label="Curve channel">
        {channels.map(c => (
          <button key={c} type="button" role="tab" aria-selected={c === ch} onClick={() => setCh(c)}
            className={`px-2 py-0.5 text-[11px] rounded border ${c === ch ? 'border-[var(--pv-accent)] text-[var(--pv-text)]' : 'border-[var(--pv-border)] text-[var(--pv-muted)]'}`}>
            <span className="inline-block w-2 h-2 rounded-full mr-1 align-middle" style={{ background: COLOURS[c] }} />{NAMES[c]}
          </button>
        ))}
      </div>
      <svg ref={svg} viewBox={`0 0 ${S} ${S}`} className="w-full aspect-square rounded bg-black/40 border border-[var(--pv-border)] touch-none"
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}
        onDoubleClick={e => {
          const u = toUnit(e)
          const i = pts.findIndex(p => Math.hypot((p[0] - u.x) * S, (p[1] - u.y) * S) < 9)
          if (i > 0 && i < pts.length - 1) onCommit(ch, removePoint(pts, i))
        }}
        aria-label={`${NAMES[ch]} tone curve with ${pts.length} points`}>
        {[0.25, 0.5, 0.75].map(g => (
          <g key={g} stroke="rgba(255,255,255,0.08)">
            <line x1={g * S} y1={0} x2={g * S} y2={S} /><line x1={0} y1={g * S} x2={S} y2={g * S} />
          </g>
        ))}
        <line x1={0} y1={S} x2={S} y2={0} stroke="rgba(255,255,255,0.15)" strokeDasharray="3 3" />
        <path d={path} fill="none" stroke={COLOURS[ch]} strokeWidth="1.6" />
        {pts.map((p, i) => <circle key={i} cx={p[0] * S} cy={(1 - p[1]) * S} r={4} fill="#111" stroke={COLOURS[ch]} strokeWidth="1.5" />)}
      </svg>
      <p className="mt-1 text-[10px] text-[var(--pv-muted)]">Click to add a point · drag to adjust · double-click a point to remove ({pts.length}/{maxPoints})</p>
    </div>
  )
}
