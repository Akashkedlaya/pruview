import { PROGRESS_STEPS, type ProgressStep, type StepState } from '../lib/editor'

type Props = {
  title?: string
  // 0–100, or null when no real progress exists yet.
  percent: number | null
  steps: Partial<Record<ProgressStep, StepState>>
  timeRemaining: string
  delivery: string
}

// Overall progress + per-stage status + estimates. Every value is passed
// in by the page; this component never invents a number. Callers pass a
// plain-language placeholder ("Awaiting photo import") when there is no
// real estimate.
export default function ProgressCard({ title = 'Project progress', percent, steps, timeRemaining, delivery }: Props) {
  const pct = percent ?? 0
  return (
    <section className="bg-[var(--pv-card)] border border-[var(--pv-border)] rounded-2xl p-5 sm:p-6" aria-label={title}>
      <div className="flex items-center justify-between mb-3">
        <h2 className="text-sm font-semibold text-[var(--pv-text)]">{title}</h2>
        <span className="text-sm font-semibold text-[var(--pv-accent)]">{percent === null ? '0%' : `${Math.round(pct)}%`}</span>
      </div>

      <div className="h-2 rounded-full bg-[var(--pv-accent-tint)] overflow-hidden"
        role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
        <div className="h-full bg-[var(--pv-accent)] rounded-full transition-all" style={{ width: `${pct}%` }} />
      </div>

      <ol className="grid grid-cols-4 gap-2 mt-4">
        {PROGRESS_STEPS.map(step => {
          const state = steps[step.key] ?? 'pending'
          return (
            <li key={step.key} className="flex flex-col items-center text-center gap-1.5">
              <StepIcon state={state} />
              <span className={`text-xs ${state === 'pending' ? 'text-[var(--pv-muted)]' : 'text-[var(--pv-text)] font-medium'}`}>
                {step.label}
              </span>
              <span className="sr-only">{state === 'done' ? 'complete' : state === 'active' ? 'in progress' : 'not started'}</span>
            </li>
          )
        })}
      </ol>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mt-5 pt-5 border-t border-[var(--pv-border)]">
        <div>
          <p className="text-xs text-[var(--pv-muted)]">Estimated time remaining</p>
          <p className="text-sm font-semibold text-[var(--pv-text)] mt-1">{timeRemaining}</p>
        </div>
        <div>
          <p className="text-xs text-[var(--pv-muted)]">Estimated delivery</p>
          <p className="text-sm font-semibold text-[var(--pv-text)] mt-1">{delivery}</p>
        </div>
      </div>
    </section>
  )
}

function StepIcon({ state }: { state: StepState }) {
  if (state === 'done') {
    return (
      <span className="w-5 h-5 rounded-full bg-[var(--pv-accent)] text-[var(--pv-accent-on)] flex items-center justify-center">
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
      </span>
    )
  }
  if (state === 'active') {
    return <span className="w-5 h-5 rounded-full border-2 border-[var(--pv-accent)] border-t-transparent animate-spin" />
  }
  return <span className="w-5 h-5 rounded-full border-2 border-[var(--pv-border)] bg-[var(--pv-bg)]" />
}
