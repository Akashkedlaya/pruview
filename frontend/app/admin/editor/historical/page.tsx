'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { editorApi } from '../lib/api'
import { formatBytes } from '../lib/editor'
import PhaseNotice from '../components/PhaseNotice'
import { COLLECTION_STATUS_LABELS, COLLECTION_STATUS_STYLES, type Collection, type HistoricalConfig } from '../lib/historical'

export default function HistoricalCollections() {
  const [config, setConfig] = useState<HistoricalConfig | null>(null)
  const [cols, setCols] = useState<Collection[] | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    editorApi<HistoricalConfig>('GET', '/historical/config').then(c => {
      setConfig(c)
      if (!c.enabled) { setCols([]); return }
      editorApi<Collection[]>('GET', '/historical/collections').then(setCols).catch(err => { setError(err.message); setCols([]) })
    }).catch(err => { setError(err.message); setCols([]) })
  }, [])

  return (
    <div>
      <Link href="/admin/editor" className="text-sm text-[var(--pv-muted)] hover:text-[var(--pv-text)] transition-colors">← Back to projects</Link>
      <div className="flex items-start justify-between gap-4 mt-2 mb-8">
        <div>
          <h1 className="text-3xl font-semibold text-[var(--pv-text)]">Historical collections</h1>
          <p className="text-[var(--pv-muted)] text-sm mt-1 max-w-2xl">
            Import galleries you have already delivered, so the editor can learn your style from them instead of three reference photos.
          </p>
        </div>
        {config?.enabled && (
          <Link href="/admin/editor/historical/new"
            className="flex-shrink-0 px-5 py-2.5 bg-[var(--pv-accent)] text-[var(--pv-accent-on)] text-sm font-semibold rounded-xl hover:bg-[var(--pv-accent-hover)] transition-all">
            + New collection
          </Link>
        )}
      </div>

      {error && <div role="alert" className="mb-4 px-4 py-3 rounded-xl border border-red-200 bg-red-50 text-sm text-red-700">{error}</div>}
      {config && !config.enabled && (
        <PhaseNotice><strong className="text-[var(--pv-text)]">Historical import isn&apos;t switched on yet.</strong> It will appear here once it is enabled on the server.</PhaseNotice>
      )}

      {cols === null ? (
        <p className="text-[var(--pv-muted)] py-16 text-center">Loading…</p>
      ) : config?.enabled && cols.length === 0 ? (
        <div className="bg-[var(--pv-card)] border border-[var(--pv-border)] rounded-2xl px-6 py-16 text-center">
          <p className="font-semibold text-[var(--pv-text)]">No collections yet</p>
          <p className="text-sm text-[var(--pv-muted)] mt-1">Import a past Lightfolio gallery or any ZIP of finished photos.</p>
        </div>
      ) : cols.length > 0 && (
        <div className="bg-[var(--pv-card)] border border-[var(--pv-border)] rounded-2xl overflow-hidden">
          <div className="hidden sm:grid grid-cols-[2fr_1fr_1.4fr_1.2fr] gap-4 px-6 py-3 border-b border-[var(--pv-border)] text-xs font-semibold text-[var(--pv-muted)] uppercase tracking-wider">
            <span>Collection</span><span>Source</span><span>Photos</span><span>Status</span>
          </div>
          {cols.map(c => (
            <Link key={c.id} href={`/admin/editor/historical/${c.id}`}
              className="grid grid-cols-2 sm:grid-cols-[2fr_1fr_1.4fr_1.2fr] gap-x-4 gap-y-1 px-6 py-4 border-b border-[var(--pv-border)] last:border-0 hover:bg-[var(--pv-accent-tint-hover)] transition-colors items-center">
              <span className="font-semibold text-[var(--pv-text)] truncate col-span-2 sm:col-span-1">{c.name}</span>
              <span className="text-sm text-[var(--pv-text-secondary)]">{c.provider === 'LIGHTFOLIO' ? 'Lightfolio' : 'ZIP archive'}</span>
              <span className="text-sm text-[var(--pv-text-secondary)]">
                {c.progress.discovered ? `${c.progress.imported.toLocaleString('en-IN')} imported` : '—'}
                {c.progress.discovered > 0 && (
                  <span className="block text-xs text-[var(--pv-muted)]">
                    {formatBytes(c.progress.importedBytes)}{c.progress.failed ? ` · ${c.progress.failed} failed` : ''}{c.progress.pending ? ` · ${c.progress.pending} waiting` : ''}
                  </span>
                )}
              </span>
              <span><span className={`px-2.5 py-0.5 rounded-full text-xs font-semibold ${COLLECTION_STATUS_STYLES[c.status]}`}>{COLLECTION_STATUS_LABELS[c.status]}</span></span>
            </Link>
          ))}
        </div>
      )}
    </div>
  )
}
