'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useParams, useRouter } from 'next/navigation'
import { editorApi, ApiError } from '../../lib/api'
import { formatBytes } from '../../lib/editor'
import { uploadArchive, type ArchiveUploadProgress } from '../../lib/archiveUpload'
import {
  COLLECTION_STATUS_LABELS, COLLECTION_STATUS_STYLES, PHOTO_STATUS_LABELS, SOURCE_STATUS_LABELS,
  isActive, isZipName, settledPercent, speedLine, formatDuration,
  type Collection, type HistoricalConfig, type ImportReport, type ImportSource,
} from '../../lib/historical'

export default function CollectionPage() {
  const { collectionId } = useParams<{ collectionId: string }>()
  const router = useRouter()
  const [config, setConfig] = useState<HistoricalConfig | null>(null)
  const [col, setCol] = useState<Collection | null>(null)
  const [report, setReport] = useState<ImportReport | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [upload, setUpload] = useState<{ name: string; progress: ArchiveUploadProgress | null } | null>(null)
  const [link, setLink] = useState('')
  const abortRef = useRef<AbortController | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const resumeFor = useRef<number | null>(null)

  const load = useCallback(async () => {
    try {
      const c = await editorApi<Collection>('GET', `/historical/collections/${collectionId}`)
      setCol(c)
      if (!isActive(c) && c.progress.discovered > 0) setReport(await editorApi<ImportReport>('GET', `/historical/collections/${collectionId}/report`))
    } catch (e) {
      if ((e as ApiError).status === 404) { router.replace('/admin/editor/historical'); return }
      setError((e as Error).message)
    }
  }, [collectionId, router])

  useEffect(() => { editorApi<HistoricalConfig>('GET', '/historical/config').then(setConfig).catch(() => {}); load() }, [load])
  // Refresh while the server is working (it keeps going if this page is closed).
  useEffect(() => {
    if (!col || !isActive(col)) return
    const t = setInterval(load, 3000)
    return () => clearInterval(t)
  }, [col, load])
  useEffect(() => () => abortRef.current?.abort(), [])

  async function act(label: string, fn: () => Promise<unknown>) {
    setBusy(label); setError('')
    try { await fn(); await load() } catch (e) { setError((e as Error).message) } finally { setBusy('') }
  }

  async function startUpload(file: File) {
    if (!isZipName(file.name)) { setError('Choose a .zip file. If your computer unzipped the download, compress the folder again and upload the ZIP.'); return }
    if (config && file.size > config.limits.maxArchiveBytes) { setError(`This file is larger than the ${formatBytes(config.limits.maxArchiveBytes)} limit.`); return }
    setError('')
    const ctrl = new AbortController(); abortRef.current = ctrl
    const sourceId = resumeFor.current ?? undefined
    resumeFor.current = null
    setUpload({ name: file.name, progress: null })
    try {
      await uploadArchive({ collectionId: Number(collectionId), file, sourceId, signal: ctrl.signal, onProgress: p => setUpload({ name: file.name, progress: p }) })
      setUpload(null)
    } catch (e) {
      setUpload(null)
      if ((e as Error).name !== 'AbortError') setError(`${(e as Error).message} You can resume this upload — choose the same file again.`)
    }
    await load()
  }

  function pickFile(resumeSourceId?: number) {
    resumeFor.current = resumeSourceId ?? null
    fileRef.current?.click()
  }

  if (!col) return <p className="text-[var(--pv-muted)] py-16 text-center">{error || 'Loading…'}</p>

  const p = col.progress
  const pct = settledPercent(p)
  const speed = isActive(col) ? speedLine(p, formatBytes) : null   // a finished import has no current speed
  const deleting = col.status === 'DELETING'
  const writable = !deleting && col.status !== 'DELETE_FAILED'
  const cancelled = !!col.cancelledAt
  const provider = config?.providers.find(x => x.id === col.provider)
  const resumable = (col.sources || []).filter(s => s.kind === 'ARCHIVE_UPLOAD' && s.status === 'UPLOADING')

  return (
    <div className="flex flex-col gap-5">
      <input ref={fileRef} type="file" accept=".zip,application/zip" className="hidden"
        onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) startUpload(f) }} />
      <div>
        <Link href="/admin/editor/historical" className="text-sm text-[var(--pv-muted)] hover:text-[var(--pv-text)] transition-colors">← Back to collections</Link>
        <div className="flex flex-wrap items-center gap-3 mt-2">
          <h1 className="text-3xl font-semibold text-[var(--pv-text)]">{col.name}</h1>
          <span className={`px-2.5 py-0.5 rounded-full text-xs font-semibold ${COLLECTION_STATUS_STYLES[col.status]}`}>{COLLECTION_STATUS_LABELS[col.status]}</span>
        </div>
        <p className="text-sm text-[var(--pv-muted)] mt-1">
          {col.provider === 'LIGHTFOLIO' ? 'Lightfolio' : 'ZIP archive'}{col.sourceUrl ? ` · ${col.sourceUrl}` : ''} · consent given {new Date(col.consentAt).toLocaleDateString('en-IN')}
        </p>
      </div>

      {error && <div role="alert" className="px-4 py-3 rounded-xl border border-red-200 bg-red-50 text-sm text-red-700">{error}</div>}
      {col.error && <div role="alert" className="px-4 py-3 rounded-xl border border-red-200 bg-red-50 text-sm text-red-700">{col.error}</div>}

      {/* Progress — every number is counted by the server; speed/time only once measured. */}
      <Section title="Import progress">
        {p.discovered === 0 ? (
          <p className="text-sm text-[var(--pv-muted)]">
            {col.status === 'IMPORTING' ? 'Reading the archive… photo counts appear once every file has been listed.' : 'No photos yet. Add a ZIP archive below.'}
          </p>
        ) : (
          <>
            {pct !== null && (
              <div className="mb-4">
                <div className="h-2 rounded-full bg-[var(--pv-border)] overflow-hidden" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                  <div className="h-full bg-[var(--pv-accent)] transition-all" style={{ width: `${pct}%` }} />
                </div>
                <p className="text-xs text-[var(--pv-muted)] mt-1">{(p.discovered - p.pending).toLocaleString('en-IN')} of {p.discovered.toLocaleString('en-IN')} files processed</p>
              </div>
            )}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <Stat label="Files found" value={p.discovered} />
              <Stat label="Imported" value={p.imported} tone="ok" />
              <Stat label="Waiting" value={p.pending} />
              <Stat label="Failed" value={p.failed} tone={p.failed ? 'bad' : undefined} />
              <Stat label="Duplicates" value={p.duplicates} />
              <Stat label="Not supported" value={p.unsupported} hint="videos, RAW, other files" />
              <Stat label="Excluded" value={p.excluded} />
              <Stat label="Low resolution" value={p.lowResolution} hint={config ? `long edge under ${config.limits.minLongEdge}px` : undefined} />
            </div>
            <p className="text-sm text-[var(--pv-text-secondary)] mt-4">
              {formatBytes(p.importedBytes)} of photos stored{speed ? ` · ${speed}` : col.status === 'IMPORTING' ? ' · speed is shown once enough photos have been measured' : ''}
            </p>
          </>
        )}
        <div className="flex flex-wrap gap-2 mt-4">
          {writable && !cancelled && ['IMPORTING', 'AWAITING_UPLOAD'].includes(col.status) && (
            <Btn onClick={() => { abortRef.current?.abort(); act('cancel', () => editorApi('POST', `/historical/collections/${col.id}/cancel`)) }} busy={busy === 'cancel'}>Cancel import</Btn>
          )}
          {writable && cancelled && <Btn primary onClick={() => act('resume', () => editorApi('POST', `/historical/collections/${col.id}/resume`))} busy={busy === 'resume'}>Resume import</Btn>}
          {writable && !cancelled && p.failed > 0 && !isActive(col) && (
            <Btn onClick={() => act('retry', () => editorApi('POST', `/historical/collections/${col.id}/retry-failed`))} busy={busy === 'retry'}>Retry failed photos</Btn>
          )}
          {!deleting && (
            <Btn danger onClick={() => {
              if (!confirm(`Delete "${col.name}"? Every imported photo and uploaded archive is removed from Pruview's storage. This cannot be undone.`)) return
              abortRef.current?.abort()
              act('delete', () => editorApi('DELETE', `/historical/collections/${col.id}`))
            }} busy={busy === 'delete'}>Delete collection</Btn>
          )}
        </div>
        <p className="text-xs text-[var(--pv-muted)] mt-3">The import runs on Pruview&apos;s servers — you can close this page and come back later.</p>
      </Section>

      {/* Add photos */}
      {writable && !cancelled && (
        <Section title="Add photos">
          {provider && provider.guidance.length > 0 && (
            <ol className="list-decimal ml-5 text-sm text-[var(--pv-text-secondary)] space-y-1 mb-4">
              {provider.guidance.map((g, i) => <li key={i}>{g}</li>)}
            </ol>
          )}
          {upload ? (
            <div className="px-4 py-3 rounded-xl border border-[var(--pv-border)]">
              <p className="text-sm font-semibold text-[var(--pv-text)]">Uploading {upload.name}</p>
              {upload.progress && (
                <>
                  <div className="h-2 rounded-full bg-[var(--pv-border)] overflow-hidden mt-2">
                    <div className="h-full bg-[var(--pv-accent)]" style={{ width: `${Math.floor(upload.progress.sentBytes / upload.progress.totalBytes * 100)}%` }} />
                  </div>
                  <p className="text-xs text-[var(--pv-muted)] mt-1">
                    {formatBytes(upload.progress.sentBytes)} of {formatBytes(upload.progress.totalBytes)}
                    {upload.progress.bytesPerSecond ? ` · ${formatBytes(upload.progress.bytesPerSecond)}/s · about ${formatDuration((upload.progress.totalBytes - upload.progress.sentBytes) / upload.progress.bytesPerSecond)} left` : ''}
                  </p>
                </>
              )}
              <p className="text-xs text-[var(--pv-muted)] mt-2">Keep this page open until the upload finishes. If it is interrupted, choose the same file again to continue where it stopped.</p>
              <Btn onClick={() => abortRef.current?.abort()}>Pause upload</Btn>
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {resumable.map(s => (
                <div key={s.id} className="px-4 py-3 rounded-xl border border-amber-200 bg-amber-50 text-sm text-amber-800 flex flex-wrap items-center gap-3">
                  <span className="flex-1">Unfinished upload: <strong>{s.label}</strong> ({formatBytes(s.archiveSizeBytes || 0)}).</span>
                  <Btn onClick={() => pickFile(s.id)}>Resume — choose the same file</Btn>
                  <Btn onClick={() => act('abort', () => editorApi('POST', `/historical/collections/${col.id}/archives/${s.id}/abort`))}>Discard</Btn>
                </div>
              ))}
              <div className="flex flex-wrap items-center gap-3">
                <Btn primary onClick={() => pickFile()}>Upload ZIP archive</Btn>
                {config && <span className="text-xs text-[var(--pv-muted)]">Up to {formatBytes(config.limits.maxArchiveBytes)} · JPEG, PNG, WebP and TIFF photos are imported; videos and other files are listed but not imported.</span>}
              </div>
              {config?.linkImportAvailable && (
                <div className="mt-2">
                  <label htmlFor="dl-link" className="text-sm font-semibold text-[var(--pv-text)]">Or paste a direct download link to the ZIP</label>
                  <div className="flex flex-col sm:flex-row gap-3 mt-2">
                    <input id="dl-link" value={link} onChange={e => setLink(e.target.value)} placeholder="https://…" inputMode="url"
                      className="flex-1 px-4 py-3 border border-[var(--pv-border)] rounded-xl text-sm text-[var(--pv-text)] focus:outline-none focus:border-[var(--pv-accent)]" />
                    <Btn onClick={() => act('link', async () => { await editorApi('POST', `/historical/collections/${col.id}/links`, { url: link.trim() }); setLink('') })} busy={busy === 'link'}>Import from link</Btn>
                  </div>
                  <p className="text-xs text-[var(--pv-muted)] mt-1">Works only if the link downloads the ZIP file directly. If it opens a page with a Start Download button, download the ZIP in your browser and upload it instead.</p>
                </div>
              )}
            </div>
          )}
        </Section>
      )}

      {/* Sources */}
      {(col.sources?.length ?? 0) > 0 && (
        <Section title="Archives and links">
          <div className="divide-y divide-[var(--pv-border)]">
            {col.sources!.map(s => <SourceRow key={s.id} s={s} />)}
          </div>
        </Section>
      )}

      {/* Folders */}
      {(col.folders?.length ?? 0) > 0 && (
        <Section title="Folders">
          <p className="text-sm text-[var(--pv-muted)] mb-3">Folder names are kept from the archive. Exclude a folder to skip photos that have not been imported yet.</p>
          <div className="divide-y divide-[var(--pv-border)]">
            {col.folders!.map(f => (
              <div key={f.folder} className="flex flex-wrap items-center gap-3 py-2 text-sm">
                <span className="flex-1 text-[var(--pv-text)]">{f.folder || '(top level)'}</span>
                <span className="text-[var(--pv-muted)]">{f.imported} of {f.total} imported{f.excluded ? ` · ${f.excluded} excluded` : ''}</span>
                {writable && (f.excluded > 0
                  ? <Btn onClick={() => act('folder', () => editorApi('POST', `/historical/collections/${col.id}/folders`, { folder: f.folder, include: true }))}>Include</Btn>
                  : f.total > f.imported && isActive(col) && <Btn onClick={() => act('folder', () => editorApi('POST', `/historical/collections/${col.id}/folders`, { folder: f.folder, include: false }))}>Exclude</Btn>)}
              </div>
            ))}
          </div>
        </Section>
      )}

      {/* Completion report */}
      {report && report.items.length > 0 && (
        <Section title={`Not imported (${report.items.length.toLocaleString('en-IN')})`}>
          <p className="text-sm text-[var(--pv-muted)] mb-3">Every file that was not imported is listed with the reason.</p>
          <div className="max-h-96 overflow-auto border border-[var(--pv-border)] rounded-xl">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-[var(--pv-card)]">
                <tr className="text-left text-xs text-[var(--pv-muted)] uppercase tracking-wider">
                  <th className="px-3 py-2">File</th><th className="px-3 py-2">Result</th><th className="px-3 py-2">Reason</th>
                </tr>
              </thead>
              <tbody>
                {report.items.map(i => (
                  <tr key={i.id} className="border-t border-[var(--pv-border)] align-top">
                    <td className="px-3 py-2 text-[var(--pv-text)] break-all">{i.path}</td>
                    <td className="px-3 py-2 whitespace-nowrap text-[var(--pv-text-secondary)]">{PHOTO_STATUS_LABELS[i.status]}</td>
                    <td className="px-3 py-2 text-[var(--pv-text-secondary)]">{i.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      )}
    </div>
  )
}

function SourceRow({ s }: { s: ImportSource }) {
  return (
    <div className="py-3 text-sm">
      <div className="flex flex-wrap items-center gap-3">
        <span className="flex-1 font-semibold text-[var(--pv-text)] break-all">{s.kind === 'DOWNLOAD_LINK' ? `Link: ${s.label}` : s.label}</span>
        <span className="text-[var(--pv-text-secondary)]">{SOURCE_STATUS_LABELS[s.status]}</span>
      </div>
      <p className="text-xs text-[var(--pv-muted)] mt-1">
        {s.archiveSizeBytes ? formatBytes(s.archiveSizeBytes) : s.status === 'DOWNLOADING' ? `${formatBytes(s.transferredBytes)} downloaded` : 'Size unknown'}
        {s.entriesTotal !== null ? ` · ${s.entriesTotal.toLocaleString('en-IN')} files in archive` : ''}
        {s.systemFilesIgnored ? ` · ${s.systemFilesIgnored} system ${s.systemFilesIgnored === 1 ? 'file' : 'files'} ignored (e.g. __MACOSX, .DS_Store)` : ''}
        {s.archiveRetained && ['COMPLETED', 'COMPLETED_WITH_ERRORS'].includes(s.status) ? ' · archive kept so failed photos can be retried' : ''}
      </p>
      {s.error && <p className="text-xs text-red-700 mt-1">{s.error}</p>}
    </div>
  )
}

function Stat({ label, value, tone, hint }: { label: string; value: number; tone?: 'ok' | 'bad'; hint?: string }) {
  return (
    <div className="px-3 py-2 rounded-xl border border-[var(--pv-border)]">
      <p className={`text-xl font-semibold ${tone === 'ok' ? 'text-green-700' : tone === 'bad' ? 'text-red-700' : 'text-[var(--pv-text)]'}`}>{value.toLocaleString('en-IN')}</p>
      <p className="text-xs text-[var(--pv-muted)]">{label}{hint ? ` (${hint})` : ''}</p>
    </div>
  )
}

function Btn({ children, onClick, primary, danger, busy }: { children: React.ReactNode; onClick: () => void; primary?: boolean; danger?: boolean; busy?: boolean }) {
  const cls = primary
    ? 'bg-[var(--pv-accent)] text-[var(--pv-accent-on)] hover:bg-[var(--pv-accent-hover)]'
    : danger ? 'border border-red-300 text-red-700 hover:bg-red-50'
    : 'border border-[var(--pv-border)] text-[var(--pv-text-secondary)] hover:bg-[var(--pv-accent-tint-hover)]'
  return (
    <button type="button" onClick={onClick} disabled={busy} className={`px-4 py-2 text-sm font-semibold rounded-xl disabled:opacity-50 transition-all ${cls}`}>
      {busy ? 'Working…' : children}
    </button>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="bg-[var(--pv-card)] border border-[var(--pv-border)] rounded-2xl p-5 sm:p-6">
      <h2 className="text-base font-semibold text-[var(--pv-text)] mb-3">{title}</h2>
      {children}
    </section>
  )
}
