'use client'

import { useCallback, useEffect, useState } from 'react'
import { editorApi, ApiError } from '../lib/api'
import { FULL_RENDER_LABELS, formatBytes, type FullRender } from '../lib/editor'

// Phase 5 demonstration: render the current recipe at full resolution and
// inspect the outputs. Delivery, publishing and export are later phases.
export default function FullRenderPanel({ projectId, photoId, hasRecipe }: { projectId: number; photoId: number; hasRecipe: boolean }) {
  const [renders, setRenders] = useState<FullRender[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const base = `/projects/${projectId}`

  const load = useCallback(async () => {
    try { setRenders((await editorApi<{ renders: FullRender[] }>('GET', `${base}/photos/${photoId}/renders`)).renders) }
    catch (err) { setError((err as Error).message) }
  }, [base, photoId])
  useEffect(() => { load() }, [load])

  const active = renders.some(r => ['QUEUED', 'RENDERING', 'OUTPUT_VALIDATING'].includes(r.status))
  useEffect(() => {
    if (!active) return
    const t = setInterval(load, 2000)
    return () => clearInterval(t)
  }, [active, load])

  async function act(fn: () => Promise<unknown>) {
    setBusy(true); setError('')
    try { await fn(); await load() } catch (err) { setError((err as ApiError).message) } finally { setBusy(false) }
  }

  async function open(r: FullRender, download: boolean) {
    try {
      const { url } = await editorApi<{ url: string }>('GET', `${base}/renders/${r.id}/url${download ? '?download=true' : ''}`)
      window.open(url, '_blank', 'noopener')
    } catch (err) { setError((err as Error).message) }
  }

  return (
    <div className="border-t border-[var(--pv-border)] pt-3 mt-3">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <div>
          <p className="text-sm font-semibold text-[var(--pv-text)]">Full resolution</p>
          <p className="text-[11px] text-[var(--pv-muted)]">Renders the current recipe from the original RAW · JPEG q95 · sRGB. Not approved or delivered.</p>
        </div>
        <button type="button" disabled={busy || !hasRecipe} title={hasRecipe ? '' : 'Save an editing recipe first'}
          onClick={() => act(() => editorApi('POST', `${base}/photos/${photoId}/renders`, {}))}
          className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-[var(--pv-accent)] text-[var(--pv-accent-on)] disabled:opacity-50 disabled:cursor-not-allowed">
          Render full resolution
        </button>
      </div>
      {error && <p className="text-xs text-red-600 mb-2" role="alert">{error}</p>}
      {renders.length === 0
        ? <p className="text-xs text-[var(--pv-muted)]">No full-resolution renders yet.</p>
        : (
          <ul className="divide-y divide-[var(--pv-border)] border border-[var(--pv-border)] rounded-lg">
            {renders.map(r => (
              <li key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-xs">
                <span className="font-semibold text-[var(--pv-text)]">Recipe v{r.recipeVersion}</span>
                {r.current && <span className="px-1.5 py-0.5 rounded-full bg-green-100 text-green-700 text-[10px] font-semibold">Current</span>}
                <span className={r.status === 'RENDER_FAILED' ? 'text-red-600' : r.status === 'RENDERED' ? 'text-green-700' : 'text-[var(--pv-muted)]'}>
                  {FULL_RENDER_LABELS[r.status]}{r.attempts > 1 && r.status !== 'RENDERED' ? ` (attempt ${r.attempts})` : ''}
                </span>
                {r.width && <span className="text-[var(--pv-text-secondary)]">{r.width} × {r.height}</span>}
                {r.sizeBytes && <span className="text-[var(--pv-text-secondary)]">{formatBytes(r.sizeBytes)}</span>}
                <span className="text-[var(--pv-muted)]">{r.format} q{r.jpegQuality}</span>
                {r.durationMs && <span className="text-[var(--pv-muted)]">{(r.durationMs / 1000).toFixed(1)} s</span>}
                <span className="ml-auto flex gap-2">
                  {r.status === 'RENDERED' && <>
                    <button type="button" onClick={() => open(r, false)} className="font-semibold text-[var(--pv-accent)] hover:underline">Open</button>
                    <button type="button" onClick={() => open(r, true)} className="font-semibold text-[var(--pv-accent)] hover:underline">Download</button>
                  </>}
                  {r.status === 'RENDER_FAILED' && (
                    <button type="button" disabled={busy} onClick={() => act(() => editorApi('POST', `${base}/renders/${r.id}/retry`))} className="font-semibold text-[var(--pv-accent)] hover:underline">Retry</button>
                  )}
                </span>
                {r.error && r.status === 'RENDER_FAILED' && <span className="w-full text-red-600">{r.error}</span>}
              </li>
            ))}
          </ul>
        )}
    </div>
  )
}
