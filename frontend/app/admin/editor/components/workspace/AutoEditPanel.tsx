'use client'

// Phase 7 — Auto Edit section of the workspace's Adjust panel.
// A run produces a suggestion; nothing changes until "Apply". While a
// suggestion is being previewed ("trial"), the sliders show its values and
// the viewer shows the real engine preview, but autosave is paused and the
// sliders are read-only.
import { useState } from 'react'
import { STATUS_LABELS, characteristics, isActive, isReady, type AutoEdit, type AutoEditConfig } from '../../lib/autoedit'

type Props = {
  config: AutoEditConfig
  run: AutoEdit | null
  mode: string
  onMode: (m: string) => void
  strength: number
  onStrength: (s: number) => void
  trial: boolean
  busy: boolean
  canStart: boolean
  needsConfirm: boolean
  canResetAi: boolean
  error: string
  onStart: (force: boolean) => void
  onCancel: () => void
  onPreview: () => void
  onEndPreview: () => void
  onApply: (confirmReplace: boolean) => void
  onReject: () => void
  onResetAi: () => void
}

const btn = 'px-2 py-1 rounded border border-[var(--pv-border)] disabled:opacity-30'
const primary = 'px-2 py-1.5 font-semibold rounded bg-[var(--pv-accent)] text-[var(--pv-accent-on)] disabled:opacity-40'

export default function AutoEditPanel(p: Props) {
  const { config, run } = p
  const [confirm, setConfirm] = useState(false)
  const [showDetails, setShowDetails] = useState(false)
  const ready = !!run && isReady(run.status)
  const active = !!run && isActive(run.status)
  const pending = ready && run!.outcome === 'PENDING'
  const chars = run ? characteristics(run) : []

  return (
    <div className="space-y-2 text-[11px]" data-testid="auto-edit">
      <div className="flex items-center gap-2">
        <label className="text-[var(--pv-muted)]" htmlFor="pv-auto-mode">Mode</label>
        <select id="pv-auto-mode" value={p.mode} onChange={e => p.onMode(e.target.value)} disabled={active || p.trial}
          className="flex-1 bg-[var(--pv-bg)] border border-[var(--pv-border)] rounded px-1 py-0.5">
          {config.modes.map(m => <option key={m.key} value={m.key}>{m.label}</option>)}
        </select>
      </div>
      <p className="text-[10px] text-[var(--pv-muted)]">{config.modes.find(m => m.key === p.mode)?.description}</p>

      {!active && !p.trial && (
        <button type="button" className={`w-full ${primary}`} disabled={!p.canStart || p.busy} onClick={() => p.onStart(!!run && run.mode === p.mode && isReady(run.status))}>
          {run && run.mode === p.mode && isReady(run.status) ? 'Run Auto Edit again' : 'Auto Edit'}
        </button>
      )}
      <p className="text-[10px] text-[var(--pv-muted)]">
        {config.ai.mode === 'ai_assisted'
          ? `AI-assisted (${config.ai.provider}${config.ai.provider === 'mock' ? ' — development stand-in, no external service' : ''}) with deterministic measurements and limits.`
          : 'Deterministic: measurements of this photo only — no external AI service is used.'}
        {' '}Suggestions are never applied or approved automatically.
      </p>

      {run && (
        <div className="rounded border border-[var(--pv-border)] p-2 space-y-1.5" aria-live="polite">
          <p className="flex items-center gap-2">
            <span className={`font-semibold ${run.status === 'FAILED' ? 'text-red-300' : run.status === 'NEEDS_REVIEW' ? 'text-amber-300' : ready ? 'text-emerald-300' : ''}`}>
              {STATUS_LABELS[run.status]}
            </span>
            {active && <span className="inline-block w-3 h-3 rounded-full border-2 border-[var(--pv-accent)] border-t-transparent animate-spin" aria-hidden />}
            <span className="ml-auto text-[var(--pv-muted)]">{run.modeLabel}{run.editingMode === 'ai_assisted' ? ' · AI-assisted' : ''}</span>
          </p>
          {active && <button type="button" className={btn} disabled={p.busy} onClick={p.onCancel}>Cancel</button>}
          {run.status === 'FAILED' && (
            <>
              <p className="text-red-300">{run.error}</p>
              <button type="button" className={btn} disabled={p.busy || !p.canStart} onClick={() => p.onStart(true)}>Retry</button>
            </>
          )}
          {run.outcome === 'APPLIED' && <p className="text-emerald-300">Applied at {run.appliedStrength}% as v{run.appliedVersion}.</p>}
          {run.outcome === 'REJECTED' && <p className="text-[var(--pv-muted)]">Rejected.</p>}
          {ready && run.stale && run.outcome === 'PENDING' && (
            <p className="text-amber-300">This photo changed after the suggestion was made (it started from v{run.startingVersion}; now v{run.currentVersion}).</p>
          )}

          {ready && (
            <>
              {chars.length > 0 && (
                <div>
                  <p className="text-[var(--pv-muted)]">Detected</p>
                  <div className="flex flex-wrap gap-1 mt-0.5">{chars.map(c => <span key={c} className="px-1.5 py-0.5 rounded bg-[var(--pv-accent-tint)]">{c}</span>)}</div>
                  {run.assessment && <p className="text-[10px] text-[var(--pv-muted)] mt-0.5">AI confidence {Math.round(run.assessment.confidence * 100)}% — descriptions can be wrong.</p>}
                </div>
              )}
              <div>
                <p className="text-[var(--pv-muted)]">Suggested adjustments (100%)</p>
                {run.summary.length === 0 ? <p>No changes needed.</p> : (
                  <ul className="grid grid-cols-2 gap-x-2">{run.summary.map(s => <li key={s.key} className={`flex justify-between gap-2 ${s.key === 'whiteBalance' ? 'col-span-2' : ''}`}><span>{s.label}</span><span className="tabular-nums">{s.value}</span></li>)}</ul>
                )}
              </div>
              {(run.warnings.length > 0 || run.reviewReasons.length > 0) && (
                <ul className="space-y-0.5 text-amber-200">
                  {[...run.reviewReasons, ...run.warnings].map((w, i) => <li key={i}>⚠ {w}</li>)}
                </ul>
              )}
              {run.quality && (
                <p className={run.quality.ok ? 'text-[var(--pv-muted)]' : 'text-amber-300'}>
                  Quality checks: {run.quality.checks.filter(c => c.ok).length}/{run.quality.checks.length} passed
                  {run.quality.passes.length > 1 ? ' after one automatic correction' : ''}.
                </p>
              )}
              <button type="button" className="text-[var(--pv-accent)] underline" onClick={() => setShowDetails(s => !s)}>{showDetails ? 'Hide' : 'Show'} reasons and checks</button>
              {showDetails && (
                <div className="space-y-1 text-[10px] text-[var(--pv-text-secondary)]">
                  <ul className="space-y-0.5">{run.decisions.map((d, i) => <li key={i}><span className="font-semibold">{d.parameter}</span> ({d.source}): {d.reason}</li>)}</ul>
                  {run.assessment?.explanations.map((e, i) => <p key={`x${i}`}>AI · {e.adjustment}: {e.reason}</p>)}
                  {run.quality && <ul>{run.quality.checks.map(c => <li key={c.id} className={c.ok ? '' : 'text-amber-300'}>{c.ok ? '✓' : '✗'} {c.message}</li>)}</ul>}
                  <p className="text-[var(--pv-muted)]">{run.durationMs ? `${(run.durationMs / 1000).toFixed(1)} s` : ''}{run.costUsd != null ? ` · AI cost $${run.costUsd.toFixed(4)}` : ''}</p>
                </div>
              )}

              {pending && (
                <div className="space-y-1.5 pt-1 border-t border-[var(--pv-border)]">
                  <label className="flex items-center gap-2">
                    <span className="w-14 text-[var(--pv-muted)]">Strength</span>
                    <input type="range" min={0} max={100} step={5} value={p.strength} aria-label="Auto Edit strength"
                      onChange={e => p.onStrength(Number(e.target.value))} disabled={!p.trial} className="flex-1" />
                    <span className="w-9 text-right tabular-nums">{p.strength}%</span>
                  </label>
                  {!p.trial ? (
                    <button type="button" className={`w-full ${btn}`} disabled={p.busy} onClick={p.onPreview}>Preview suggestion</button>
                  ) : (
                    <>
                      <p className="text-[10px] text-[var(--pv-muted)]">Previewing — not saved. Sliders are read-only until you apply or close the preview.</p>
                      {p.needsConfirm && (
                        <label className="flex items-start gap-1.5 text-amber-200">
                          <input type="checkbox" checked={confirm} onChange={e => setConfirm(e.target.checked)} className="mt-0.5" />
                          Replace my current adjustments with this suggestion (they stay in the history).
                        </label>
                      )}
                      <div className="flex gap-1">
                        <button type="button" className={`flex-1 ${primary}`} disabled={p.busy || (p.needsConfirm && !confirm)} onClick={() => p.onApply(confirm)}>Apply {p.strength}%</button>
                        <button type="button" className={btn} disabled={p.busy} onClick={p.onEndPreview}>Close preview</button>
                      </div>
                    </>
                  )}
                  <button type="button" className={`w-full ${btn}`} disabled={p.busy} onClick={p.onReject}>Reject suggestion</button>
                </div>
              )}
            </>
          )}
        </div>
      )}
      {p.canResetAi && !p.trial && (
        <button type="button" className={`w-full ${btn}`} disabled={p.busy} onClick={p.onResetAi}>Reset AI adjustments</button>
      )}
      {p.error && <p role="alert" className="text-red-300">{p.error}</p>}
    </div>
  )
}
