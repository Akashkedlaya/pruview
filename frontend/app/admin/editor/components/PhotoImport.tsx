'use client'

import { useState } from 'react'
import {
  IMPORT_EXTENSIONS, RAW_EXTENSIONS, fileKey, formatBytes, isAcceptedImport, isRaw, type UploadStatus,
} from '../lib/editor'

// One photograph selected before the project exists. Uploading starts
// after "Create Project & Start Editing"; live progress is then shown on
// the project page (see lib/uploadManager.ts).
export type ImportFile = {
  id: string        // fileKey(): name:size:lastModified
  file: File
  status: UploadStatus
  progress: number  // 0–100
}

const ACCEPT = IMPORT_EXTENSIONS.map(e => `.${e}`).join(',')
const PAGE = 100  // rows rendered at once; keeps the DOM light for 1,000+ files

type Props = {
  files: ImportFile[]
  error?: string
  maxBytes?: number
  onAdd: (files: ImportFile[]) => void
  onRemove: (id: string) => void
  onClear: () => void
}

export default function PhotoImport({ files, error, maxBytes, onAdd, onRemove, onClear }: Props) {
  const [dragging, setDragging] = useState(false)
  const [notice, setNotice] = useState('')
  const [visible, setVisible] = useState(PAGE)

  const totalBytes = files.reduce((sum, f) => sum + f.file.size, 0)
  const rawCount = files.filter(f => isRaw(f.file.name)).length

  function add(list: FileList | null) {
    if (!list || list.length === 0) return
    const existing = new Set(files.map(f => f.id))
    const accepted: ImportFile[] = []
    let rejected = 0, duplicates = 0, tooLarge = 0
    for (const file of Array.from(list)) {
      if (!isAcceptedImport(file.name)) { rejected++; continue }
      if (maxBytes && file.size > maxBytes) { tooLarge++; continue }
      if (file.size === 0) { rejected++; continue }
      const id = fileKey(file)
      if (existing.has(id)) { duplicates++; continue }
      existing.add(id)
      accepted.push({ id, file, status: 'queued', progress: 0 })
    }
    if (accepted.length) onAdd(accepted)
    const parts = []
    if (rejected) parts.push(`${rejected} file${rejected > 1 ? 's' : ''} skipped (not RAW, JPEG or PNG)`)
    if (tooLarge) parts.push(`${tooLarge} file${tooLarge > 1 ? 's' : ''} over the ${formatBytes(maxBytes!)} limit`)
    if (duplicates) parts.push(`${duplicates} duplicate${duplicates > 1 ? 's' : ''} ignored`)
    setNotice(parts.join(' · '))
  }

  return (
    <div>
      <label
        htmlFor="photo-import"
        onDragEnter={e => { e.preventDefault(); setDragging(true) }}
        onDragOver={e => e.preventDefault()}
        onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false) }}
        onDrop={e => { e.preventDefault(); setDragging(false); add(e.dataTransfer.files) }}
        className={`flex flex-col items-center justify-center text-center gap-2 px-6 py-10 rounded-xl border-2 border-dashed cursor-pointer transition-colors ${
          dragging ? 'border-[var(--pv-accent)] bg-[var(--pv-accent-tint-hover)]'
          : error ? 'border-red-600' : 'border-[var(--pv-border)] hover:border-[var(--pv-accent)]'
        }`}
      >
        <svg className="text-[var(--pv-accent)]" width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polyline points="16 16 12 12 8 16"/><line x1="12" y1="12" x2="12" y2="21"/>
          <path d="M20.39 18.39A5 5 0 0 0 18 9h-1.26A8 8 0 1 0 3 16.3"/>
        </svg>
        <span className="font-semibold text-[var(--pv-text)]">Drag and drop your photographs here</span>
        <span className="text-sm text-[var(--pv-muted)]">RAW ({RAW_EXTENSIONS.map(e => e.toUpperCase()).join(', ')}), JPEG or PNG</span>
        <span className="mt-1 px-4 py-2 bg-[var(--pv-accent)] text-[var(--pv-accent-on)] text-sm font-semibold rounded-xl">Browse files</span>
      </label>
      <input id="photo-import" type="file" multiple accept={ACCEPT} className="sr-only"
        onChange={e => { add(e.target.files); e.target.value = '' }} />

      {notice && <p className="text-xs text-amber-700 mt-2" role="status">{notice}</p>}

      {/* Summary */}
      <div className="flex flex-wrap items-center justify-between gap-2 mt-4" aria-live="polite">
        <p className="text-sm text-[var(--pv-text-secondary)]">
          <strong className="text-[var(--pv-text)]">{files.length.toLocaleString('en-IN')}</strong> photograph{files.length === 1 ? '' : 's'} selected
          {files.length > 0 && <> · {formatBytes(totalBytes)} · {rawCount.toLocaleString('en-IN')} RAW, {(files.length - rawCount).toLocaleString('en-IN')} JPEG/PNG</>}
        </p>
        {files.length > 0 && (
          <button type="button" onClick={() => { onClear(); setNotice(''); setVisible(PAGE) }} className="text-xs text-red-600 hover:underline">
            Remove all
          </button>
        )}
      </div>

      {/* File list with per-file upload progress */}
      {files.length > 0 && (
        <ul className="mt-3 border border-[var(--pv-border)] rounded-xl divide-y divide-[var(--pv-border)] max-h-80 overflow-y-auto">
          {files.slice(0, visible).map(f => (
            <li key={f.id} className="flex items-center gap-3 px-3 py-2">
              <span className="w-12 flex-shrink-0 text-[10px] font-bold uppercase text-center rounded px-1 py-0.5 bg-[var(--pv-accent-tint)] text-[var(--pv-accent)]">
                {f.file.name.split('.').pop()}
              </span>
              <div className="flex-1 min-w-0">
                <div className="flex justify-between gap-2">
                  <p className="text-sm text-[var(--pv-text)] truncate" title={f.file.name}>{f.file.name}</p>
                  <span className="text-xs text-[var(--pv-muted)] flex-shrink-0">{formatBytes(f.file.size)}</span>
                </div>
                <div className="flex items-center gap-2 mt-1">
                  <div className="flex-1 h-1 rounded-full bg-[var(--pv-accent-tint)] overflow-hidden"
                    role="progressbar" aria-label={`Upload progress for ${f.file.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={f.progress}>
                    <div className="h-full bg-[var(--pv-accent)]" style={{ width: `${f.progress}%` }} />
                  </div>
                  <span className="text-[11px] text-[var(--pv-muted)] w-24 text-right flex-shrink-0">
                    {f.status === 'queued' ? 'Ready' : f.status === 'uploading' ? `${f.progress}%` : f.status === 'uploaded' ? 'Uploaded' : 'Failed'}
                  </span>
                </div>
              </div>
              <button type="button" onClick={() => onRemove(f.id)} aria-label={`Remove ${f.file.name}`}
                className="w-7 h-7 flex-shrink-0 flex items-center justify-center rounded-lg text-[var(--pv-muted)] hover:text-red-600 hover:bg-red-50 transition-colors">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
              </button>
            </li>
          ))}
          {files.length > visible && (
            <li className="px-3 py-2 text-center">
              <button type="button" onClick={() => setVisible(v => v + PAGE * 5)} className="text-xs font-semibold text-[var(--pv-accent)] hover:underline">
                Show {Math.min(PAGE * 5, files.length - visible).toLocaleString('en-IN')} more of {(files.length - visible).toLocaleString('en-IN')} remaining
              </button>
            </li>
          )}
        </ul>
      )}
    </div>
  )
}
