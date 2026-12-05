'use client'

import { useCallback, useEffect, useState } from 'react'
import { editorApi } from '../lib/api'
import { formatDuration, type RenderSummary } from '../lib/editor'

// Project-level full-resolution render progress from real backend data.
// The estimate covers RENDERING only and appears once throughput is measured;
// it is not the AI-editing delivery estimate.
export default function RenderSummaryLine({ projectId }: { projectId: number }) {
  const [s, setS] = useState<RenderSummary | null>(null)
  const load = useCallback(() => editorApi<RenderSummary>('GET', `/projects/${projectId}/renders-summary`).then(setS).catch(() => {}), [projectId])
  useEffect(() => { load(); const t = setInterval(load, 4000); return () => clearInterval(t) }, [load])
  if (!s || s.submitted === 0) return null
  const active = s.queued + s.rendering > 0
  return (
    <section className="bg-[var(--pv-card)] border border-[var(--pv-border)] rounded-2xl px-5 py-3 text-xs text-[var(--pv-text-secondary)] flex flex-wrap gap-x-4 gap-y-1">
      <span className="font-semibold text-[var(--pv-text)]">Full-resolution renders</span>
      <span>{s.submitted} submitted</span><span>{s.queued} queued</span><span>{s.rendering} rendering</span>
      <span className="text-green-700">{s.rendered} rendered</span>{s.failed > 0 && <span className="text-red-600">{s.failed} failed</span>}
      {s.averageDurationMs !== null && <span>avg {(s.averageDurationMs / 1000).toFixed(1)} s / photo</span>}
      {active && <span>Rendering time remaining: {s.etaSeconds !== null ? formatDuration(s.etaSeconds) : 'measuring…'}</span>}
    </section>
  )
}
