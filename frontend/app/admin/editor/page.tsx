'use client'

import Link from 'next/link'
import PhaseNotice from './components/PhaseNotice'
import { PROJECT_STATUS_LABELS, type EditorProject, type ProjectStatus } from './lib/editor'

// Phase 1 has no projects API, so the list is always empty. Phase 2
// replaces this with a fetch of GET /api/editor/projects returning
// EditorProject[] — the rendering below already handles real rows.
const projects: EditorProject[] = []

const STATUS_STYLES: Record<ProjectStatus, string> = {
  DRAFT:     'bg-gray-100 text-gray-600',
  UPLOADING: 'bg-blue-100 text-blue-700',
  ANALYSING: 'bg-indigo-100 text-indigo-700',
  EDITING:   'bg-amber-100 text-amber-700',
  READY:     'bg-green-100 text-green-700',
  FAILED:    'bg-red-100 text-red-700',
}

function formatDate(iso: string) {
  return new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })
}

function formatDateTime(iso: string) {
  return new Date(iso).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })
}

export default function EditorHome() {
  return (
    <div>
      <div className="flex items-start justify-between gap-4 mb-8">
        <div>
          <h1 className="text-3xl font-semibold text-[var(--pv-text)]">AI Photo Editor</h1>
          <p className="text-[var(--pv-muted)] text-sm mt-1">Create and manage your photo editing projects.</p>
        </div>
        <Link
          href="/admin/editor/new"
          className="flex-shrink-0 px-5 py-2.5 bg-[var(--pv-accent)] text-[var(--pv-accent-on)] text-sm font-semibold rounded-xl hover:bg-[var(--pv-accent-hover)] transition-all"
        >
          + New Project
        </Link>
      </div>

      {projects.length === 0 ? (
        <div className="bg-[var(--pv-card)] border border-[var(--pv-border)] rounded-2xl px-6 py-16 text-center">
          <div className="w-14 h-14 bg-[var(--pv-accent-tint-hover)] rounded-2xl flex items-center justify-center mx-auto mb-4 text-[var(--pv-accent)]">
            <PhotosIcon />
          </div>
          <p className="font-semibold text-[var(--pv-text)]">No projects yet</p>
          <p className="text-sm text-[var(--pv-muted)] mt-1">Create your first photo editing project.</p>
          <Link
            href="/admin/editor/new"
            className="inline-block mt-5 px-5 py-2.5 bg-[var(--pv-accent)] text-[var(--pv-accent-on)] text-sm font-semibold rounded-xl hover:bg-[var(--pv-accent-hover)] transition-all"
          >
            + New Project
          </Link>
        </div>
      ) : (
        <div className="bg-[var(--pv-card)] border border-[var(--pv-border)] rounded-2xl overflow-hidden">
          <div className="hidden sm:grid grid-cols-[2fr_1fr_1fr_1fr_1.2fr] gap-4 px-6 py-3 border-b border-[var(--pv-border)] text-xs font-semibold text-[var(--pv-muted)] uppercase tracking-wider">
            <span>Project</span><span>Created</span><span>Photos</span><span>Status</span><span>Est. delivery</span>
          </div>
          {projects.map(p => (
            <Link
              key={p.id}
              href={`/admin/editor/projects/${p.id}`}
              className="grid grid-cols-2 sm:grid-cols-[2fr_1fr_1fr_1fr_1.2fr] gap-x-4 gap-y-1 px-6 py-4 border-b border-[var(--pv-border)] last:border-0 hover:bg-[var(--pv-accent-tint-hover)] transition-colors items-center"
            >
              <span className="font-semibold text-[var(--pv-text)] truncate col-span-2 sm:col-span-1">{p.name}</span>
              <span className="text-sm text-[var(--pv-text-secondary)]">{formatDate(p.createdAt)}</span>
              <span className="text-sm text-[var(--pv-text-secondary)]">{p.photoCount.toLocaleString('en-IN')} photos</span>
              <span><span className={`px-2.5 py-0.5 rounded-full text-xs font-semibold ${STATUS_STYLES[p.status]}`}>{PROJECT_STATUS_LABELS[p.status]}</span></span>
              <span className="text-sm text-[var(--pv-text-secondary)]">{p.estimatedDelivery ? formatDateTime(p.estimatedDelivery) : '—'}</span>
            </Link>
          ))}
        </div>
      )}

      <div className="mt-6">
        <PhaseNotice>
          <strong className="text-[var(--pv-text)]">Preview (Phase 1).</strong> You can set up a project and check it
          is complete, but projects aren&apos;t saved and photos aren&apos;t uploaded or edited yet. That arrives with
          the processing backend in Phase 2.
        </PhaseNotice>
      </div>
    </div>
  )
}

function PhotosIcon() {
  return (
    <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="7" y="3" width="14" height="14" rx="2"/><path d="M3 7v12a2 2 0 0 0 2 2h12"/>
      <circle cx="12" cy="8" r="1.5"/><path d="m21 13-3.5-3.5L11 16"/>
    </svg>
  )
}
