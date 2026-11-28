'use client'

import { use } from 'react'
import Link from 'next/link'
import ProgressCard from '../../components/ProgressCard'
import PhaseNotice, { ComingSoonBadge } from '../../components/PhaseNotice'

// Processing screen. In Phase 2 this page polls GET /api/editor/projects/:id
// (or subscribes to updates) while a background worker processes photos, so
// it can be closed and reopened at any time. Phase 1 has no backend, so it
// shows the layout with honest empty values — never sample progress.
export default function EditorProjectPage({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = use(params)

  const stats = [
    { label: 'Imported', value: '—' },
    { label: 'Edited', value: '—' },
    { label: 'Remaining', value: '—' },
    { label: 'Failed', value: '—' },
  ]

  return (
    <div className="flex flex-col gap-5">
      <div>
        <Link href="/admin/editor" className="text-sm text-[var(--pv-muted)] hover:text-[var(--pv-text)] transition-colors">
          ← Back to projects
        </Link>
        <div className="flex flex-wrap items-center justify-between gap-3 mt-2">
          <h1 className="text-3xl font-semibold text-[var(--pv-text)] break-all">Project {projectId}</h1>
          <span className="px-3 py-1 rounded-full text-xs font-semibold bg-gray-100 text-gray-600">Not started</span>
        </div>
      </div>

      <PhaseNotice>
        <strong className="text-[var(--pv-text)]">Processing isn&apos;t available yet.</strong> This screen will show
        live progress for each photograph once the processing backend arrives in Phase 2. Editing will keep running
        in the background, so you&apos;ll be able to leave this page and come back.
      </PhaseNotice>

      <ProgressCard
        title="Overall progress"
        percent={null}
        steps={{}}
        timeRemaining="Not available until processing starts"
        delivery="Not available until processing starts"
      />

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {stats.map(s => (
          <div key={s.label} className="bg-[var(--pv-card)] border border-[var(--pv-border)] rounded-2xl p-4">
            <p className="text-2xl font-bold text-[var(--pv-text)]">{s.value}</p>
            <p className="text-xs text-[var(--pv-muted)] mt-1">{s.label}</p>
          </div>
        ))}
      </div>

      <section className="bg-[var(--pv-card)] border border-[var(--pv-border)] rounded-2xl p-5 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <h2 className="text-base font-semibold text-[var(--pv-text)]">Edited photographs</h2>
          <div className="flex items-center gap-2">
            <ComingSoonBadge />
            <button type="button" disabled title="Available in Phase 2"
              className="px-4 py-2 border border-[var(--pv-border)] text-[var(--pv-text-secondary)] text-sm font-semibold rounded-xl disabled:opacity-50 disabled:cursor-not-allowed">
              Review edits
            </button>
            <button type="button" disabled title="Available in Phase 2"
              className="px-4 py-2 bg-[var(--pv-accent)] text-[var(--pv-accent-on)] text-sm font-semibold rounded-xl disabled:opacity-50 disabled:cursor-not-allowed">
              Export
            </button>
          </div>
        </div>

        {/* Thumbnail grid. Each photo will show its own status:
            Queued → Uploading → Analysing → Editing → Edited / Failed. */}
        <div className="rounded-xl border-2 border-dashed border-[var(--pv-border)] px-6 py-12 text-center">
          <p className="text-sm font-semibold text-[var(--pv-text-secondary)]">No photographs processed yet</p>
          <p className="text-xs text-[var(--pv-muted)] mt-1">
            Thumbnails and a status for each photograph appear here while editing runs.
          </p>
        </div>
      </section>
    </div>
  )
}
