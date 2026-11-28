// Clearly labels functionality that needs the Phase 2 processing backend,
// so nothing in Phase 1 looks like it is doing work it isn't.
export default function PhaseNotice({ children }: { children: React.ReactNode }) {
  return (
    <div role="note" className="flex items-start gap-2.5 px-4 py-3 rounded-xl border border-[var(--pv-border)] bg-[var(--pv-accent-tint-hover)] text-sm text-[var(--pv-text-secondary)]">
      <svg className="mt-0.5 flex-shrink-0 text-[var(--pv-accent)]" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>
      </svg>
      <div>{children}</div>
    </div>
  )
}

export function ComingSoonBadge() {
  return (
    <span className="inline-block px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase tracking-wide bg-[var(--pv-accent-tint)] text-[var(--pv-accent)]">
      Coming soon
    </span>
  )
}
