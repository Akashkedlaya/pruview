'use client'

import { useCallback, useEffect, useState } from 'react'
import { editorApi, ApiError } from '../lib/api'
import { describeRecipe, type RecipeParams, type RecipeState, type RecipeVersion } from '../lib/editor'
import FullRenderPanel from './FullRenderPanel'

// Phase 4 demonstration panel: baseline vs edited preview, current recipe,
// render status. The full manual editing UI (sliders, history) is Phase 6.
// Dev tools (presets + raw recipe JSON) only appear when the server enables
// EDITOR_EDITING_DEV_TOOLS — for staging/testing the engine.

const PRESETS: Record<string, Partial<RecipeParams>> = {
  'Brighter': { light: { exposure: 0.7, contrast: 0, highlights: -30, shadows: 20, whites: 0, blacks: 0 } },
  'Lift shadows': { light: { exposure: 0, contrast: 0, highlights: -50, shadows: 60, whites: 0, blacks: 0 } },
  'Warm': { whiteBalance: { mode: 'custom', temperature: 4300, tint: 5 } },
  'Punchy': { light: { exposure: 0, contrast: 25, highlights: -20, shadows: 15, whites: 10, blacks: -10 }, color: { vibrance: 30, saturation: 0 }, presence: { texture: 10, clarity: 20, dehaze: 0 } },
  'Clean low light': { light: { exposure: 0.5, contrast: 10, highlights: -40, shadows: 35, whites: 0, blacks: -5 }, detail: { sharpness: 20, luminanceNoiseReduction: 45, colorNoiseReduction: 60 } },
}

export default function EditPanel({ projectId, photoId, baselineUrl, devTools, fullRender = false }: {
  projectId: number; photoId: number; baselineUrl?: string; devTools: boolean; fullRender?: boolean
}) {
  const base = `/projects/${projectId}/photos/${photoId}/recipe`
  const [state, setState] = useState<RecipeState | null>(null)
  const [editedUrl, setEditedUrl] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [json, setJson] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      const s = await editorApi<RecipeState>('GET', base)
      setState(s)
      setJson(j => j || JSON.stringify(s.params, null, 2))
      if (s.current?.renderStatus === 'READY') {
        const u = await editorApi<{ url: string }>('GET', `${base}/edited-preview-url`)
        setEditedUrl(u.url)
      } else {
        setEditedUrl(null)
      }
    } catch (err) { setError((err as Error).message) }
  }, [base])

  useEffect(() => { load() }, [load])

  const status = state?.current?.renderStatus
  useEffect(() => {
    if (status !== 'QUEUED' && status !== 'PROCESSING') return
    const t = setInterval(load, 1500)
    return () => clearInterval(t)
  }, [status, load])

  async function act(fn: () => Promise<unknown>) {
    setBusy(true); setError('')
    try { await fn(); await load() }
    catch (err) {
      const e = err as ApiError
      const details = Array.isArray(e.body?.errors) ? ` ${(e.body.errors as string[]).join('; ')}` : ''
      setError(e.message + details)
    } finally { setBusy(false) }
  }

  const save = (params: unknown) => act(async () => {
    await editorApi('PUT', `${base}?render=true`, { params, baseVersion: state?.currentVersion ?? 0 })
  })

  function applyPreset(name: string) {
    if (!state) return
    const merged = { ...state.neutral, ...PRESETS[name] }
    setJson(JSON.stringify(merged, null, 2))
    save(merged)
  }

  if (!state) return <p className="text-xs text-[var(--pv-muted)]">{error || 'Loading recipe…'}</p>

  const cur: RecipeVersion | null = state.current
  const changes = describeRecipe(state.params, state.neutral)

  return (
    <div className="border-t border-[var(--pv-border)] pt-4 mt-4">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div>
          <p className="text-sm font-semibold text-[var(--pv-text)]">Editing <span className="text-[10px] font-normal text-[var(--pv-muted)]">engine {state.engineVersion}</span></p>
          <p className="text-[11px] text-[var(--pv-muted)]">Recipe-driven edits rendered from the original RAW. Not AI-generated.</p>
        </div>
        <div className="flex gap-2">
          {cur && (cur.renderStatus === 'NOT_RENDERED' || cur.renderStatus === 'SUPERSEDED' || cur.renderStatus === 'EXPIRED') && (
            <button type="button" disabled={busy} onClick={() => act(() => editorApi('POST', `${base}/render`))} className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-[var(--pv-accent)] text-[var(--pv-accent-on)] disabled:opacity-50">Render edited preview</button>
          )}
          {cur?.renderStatus === 'FAILED' && (
            <button type="button" disabled={busy} onClick={() => act(() => editorApi('POST', `${base}/render/retry`))} className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-[var(--pv-border)] text-[var(--pv-accent)]">Retry render</button>
          )}
          {changes.length > 0 && (
            <button type="button" disabled={busy} onClick={() => act(async () => {
              await editorApi('POST', `${base}/reset`, { baseVersion: state.currentVersion })
              setJson('')
            })} className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-[var(--pv-border)] text-[var(--pv-text-secondary)]">Reset to baseline</button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2 mb-3">
        <figure>
          <div className="aspect-[3/2] rounded-lg bg-[var(--pv-bg)] border border-[var(--pv-border)] flex items-center justify-center overflow-hidden">
            {/* eslint-disable-next-line @next/next/no-img-element -- short-lived signed URL */}
            {baselineUrl ? <img src={baselineUrl} alt="Baseline preview" className="w-full h-full object-contain" /> : <span className="text-[11px] text-[var(--pv-muted)]">No baseline preview</span>}
          </div>
          <figcaption className="text-[11px] text-[var(--pv-muted)] mt-1">Baseline preview</figcaption>
        </figure>
        <figure>
          <div className="aspect-[3/2] rounded-lg bg-[var(--pv-bg)] border border-[var(--pv-border)] flex items-center justify-center overflow-hidden">
            {editedUrl
              // eslint-disable-next-line @next/next/no-img-element -- short-lived signed URL
              ? <img src={editedUrl} alt="Edited preview" className="w-full h-full object-contain" />
              : <span className="text-[11px] text-[var(--pv-muted)] px-2 text-center">
                  {!cur ? 'No edits yet' : status === 'QUEUED' ? 'Queued…' : status === 'PROCESSING' ? 'Rendering…' : status === 'FAILED' ? 'Render failed' : 'Not rendered'}
                </span>}
          </div>
          <figcaption className="text-[11px] text-[var(--pv-muted)] mt-1">
            Edited preview{cur ? ` · recipe v${cur.version}` : ''}{cur?.renderDurationMs ? ` · ${(cur.renderDurationMs / 1000).toFixed(1)} s` : ''}
          </figcaption>
        </figure>
      </div>

      {cur?.renderStatus === 'FAILED' && <p className="text-xs text-red-600 mb-2">{cur.renderError}</p>}
      {error && <p className="text-xs text-red-600 mb-2" role="alert">{error}</p>}

      <p className="text-xs text-[var(--pv-text-secondary)]">
        <span className="text-[var(--pv-muted)]">Current recipe{cur ? ` (v${cur.version})` : ''}:</span>{' '}
        {changes.length ? changes.join(' · ') : 'Baseline (no adjustments)'}
      </p>

      {fullRender && <FullRenderPanel key={state.currentVersion} projectId={projectId} photoId={photoId} hasRecipe={!!cur} />}

      {devTools && (
        <details className="mt-3">
          <summary className="text-xs font-semibold text-[var(--pv-accent)] cursor-pointer">Developer: test recipes</summary>
          <div className="flex flex-wrap gap-1.5 my-2">
            {Object.keys(PRESETS).map(name => (
              <button key={name} type="button" disabled={busy} onClick={() => applyPreset(name)} className="px-2 py-1 text-[11px] rounded-full border border-[var(--pv-border)] text-[var(--pv-text-secondary)] hover:border-[var(--pv-accent)] disabled:opacity-50">{name}</button>
            ))}
          </div>
          <textarea value={json} onChange={e => setJson(e.target.value)} rows={10} spellCheck={false} aria-label="Recipe JSON"
            className="w-full font-mono text-[11px] p-2 rounded-lg border border-[var(--pv-border)] text-[var(--pv-text)]" />
          <button type="button" disabled={busy} onClick={() => {
            try { save(JSON.parse(json)) } catch { setError('Recipe is not valid JSON.') }
          }} className="mt-2 px-3 py-1.5 text-xs font-semibold rounded-lg bg-[var(--pv-accent)] text-[var(--pv-accent-on)] disabled:opacity-50">Save &amp; render</button>
        </details>
      )}
    </div>
  )
}
