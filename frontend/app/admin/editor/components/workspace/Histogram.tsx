'use client'

import { histogramPath, type Histogram as H } from '../../lib/workspace'

// Real histogram of the rendered engine preview (computed by the Python
// engine from the 8-bit output). Output clipping is what the edit shows;
// sensor clipping is measured on the RAW photosites and is separate.
export default function Histogram({ data, sensorClippedPct, caption, stale }: {
  data: H | null; sensorClippedPct?: number | null; caption: string; stale?: boolean
}) {
  const W = 256, Hh = 72
  return (
    <div>
      <div className={`relative rounded-md bg-black/40 border border-[var(--pv-border)] ${stale ? 'opacity-60' : ''}`} style={{ height: Hh }}>
        {data ? (
          <svg viewBox={`0 0 ${W} ${Hh}`} preserveAspectRatio="none" className="w-full h-full" role="img"
            aria-label={`Histogram. Highlight clipping ${data.clipping.highlightsPct}%, shadow clipping ${data.clipping.shadowsPct}%`}>
            <g style={{ mixBlendMode: 'screen' }}>
              <path d={histogramPath(data.r, W, Hh)} fill="rgba(255,64,64,0.55)" />
              <path d={histogramPath(data.g, W, Hh)} fill="rgba(64,220,90,0.55)" />
              <path d={histogramPath(data.b, W, Hh)} fill="rgba(70,130,255,0.6)" />
            </g>
            <path d={histogramPath(data.luminance, W, Hh)} fill="none" stroke="rgba(255,255,255,0.75)" strokeWidth="0.8" />
          </svg>
        ) : <div className="h-full flex items-center justify-center text-[11px] text-[var(--pv-muted)]">Histogram appears after the first engine preview</div>}
        {data && data.clipping.shadowsPct > 0.1 && <span title="Shadow clipping in the output" className="absolute top-1 left-1 w-2 h-2 rounded-full bg-sky-400" />}
        {data && data.clipping.highlightsPct > 0.1 && <span title="Highlight clipping in the output" className="absolute top-1 right-1 w-2 h-2 rounded-full bg-red-400" />}
      </div>
      {data && (
        <p className="mt-1 text-[10px] leading-snug text-[var(--pv-muted)]">
          {caption}. Output clipping: highlights {data.clipping.highlightsPct}% · shadows {data.clipping.shadowsPct}%.
          {typeof sensorClippedPct === 'number' && <> Sensor (RAW) clipping: {sensorClippedPct}% of photosites.</>}
        </p>
      )}
    </div>
  )
}
