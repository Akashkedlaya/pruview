'use client'

import { useRef } from 'react'
import {
  CONTEXT_PLACEHOLDERS, CONTEXT_SUGGESTIONS, LIGHTING_LABELS, OPTIONAL_CATEGORIES, REFERENCE_EXTENSIONS,
  extensionOf, formatBytes, isAcceptedReference, type LightingCategory,
} from '../lib/editor'

export type ReferenceSlot = {
  id: string
  category: LightingCategory
  required: boolean
  file: File | null
  previewUrl: string | null  // object URL; null for formats browsers can't draw (e.g. TIFF)
  context: string
}

type Props = {
  slot: ReferenceSlot
  missing: boolean
  onFile: (file: File) => void
  onRemoveImage: () => void
  onRemoveSlot?: () => void
  onCategory: (c: LightingCategory) => void
  onContext: (text: string) => void
  onRejected: (filename: string) => void
}

const ACCEPT = REFERENCE_EXTENSIONS.map(e => `.${e}`).join(',')

export default function ReferenceCard({ slot, missing, onFile, onRemoveImage, onRemoveSlot, onCategory, onContext, onRejected }: Props) {
  const inputRef = useRef<HTMLInputElement>(null)
  const inputId = `ref-file-${slot.id}`

  function pick(files: FileList | null) {
    const file = files?.[0]
    if (!file) return
    if (!isAcceptedReference(file.name)) { onRejected(file.name); return }
    onFile(file)
  }

  function addSuggestion(text: string) {
    const current = slot.context.trim()
    if (current.toLowerCase().includes(text.toLowerCase())) return
    onContext(current ? `${current}. ${text}` : text)
  }

  return (
    <div className={`flex flex-col rounded-xl border p-3 bg-[var(--pv-card)] ${missing ? 'border-red-600' : 'border-[var(--pv-border)]'}`}>
      {/* Category */}
      <div className="flex items-center justify-between gap-2 mb-2 min-h-[28px]">
        {slot.required ? (
          <p className="text-sm font-semibold text-[var(--pv-text)]">
            {LIGHTING_LABELS[slot.category]} <span className="text-red-600" aria-label="required">*</span>
          </p>
        ) : (
          <label className="flex-1 min-w-0">
            <span className="sr-only">Lighting category</span>
            <select
              value={slot.category}
              onChange={e => onCategory(e.target.value as LightingCategory)}
              className="w-full text-sm font-semibold border border-[var(--pv-border)] rounded-lg px-2 py-1 text-[var(--pv-text)] focus:outline-none focus:border-[var(--pv-accent)]"
            >
              {OPTIONAL_CATEGORIES.map(c => <option key={c} value={c}>{LIGHTING_LABELS[c]}</option>)}
            </select>
          </label>
        )}
        {onRemoveSlot && (
          <button type="button" onClick={onRemoveSlot} className="text-xs text-[var(--pv-muted)] hover:text-red-600 transition-colors flex-shrink-0">
            Remove slot
          </button>
        )}
      </div>

      {/* Image */}
      <input id={inputId} ref={inputRef} type="file" accept={ACCEPT} className="sr-only"
        onChange={e => { pick(e.target.files); e.target.value = '' }} />

      {slot.file ? (
        <div>
          <div className="aspect-[4/5] rounded-lg overflow-hidden bg-[var(--pv-bg)] border border-[var(--pv-border)] flex items-center justify-center">
            {slot.previewUrl
              // eslint-disable-next-line @next/next/no-img-element -- local object URL, not optimisable
              ? <img src={slot.previewUrl} alt={`${LIGHTING_LABELS[slot.category]} reference`} className="w-full h-full object-cover" />
              : <span className="text-sm font-semibold text-[var(--pv-muted)] uppercase">{extensionOf(slot.file.name)} · no preview</span>}
          </div>
          <p className="text-xs text-[var(--pv-muted)] mt-1.5 truncate" title={slot.file.name}>
            {slot.file.name} · {formatBytes(slot.file.size)}
          </p>
          <div className="flex gap-2 mt-2">
            <button type="button" onClick={() => inputRef.current?.click()}
              className="flex-1 py-1.5 text-xs font-semibold border border-[var(--pv-border)] rounded-lg text-[var(--pv-text-secondary)] hover:border-[var(--pv-accent)] hover:text-[var(--pv-accent)] transition-all">
              Replace
            </button>
            <button type="button" onClick={onRemoveImage}
              className="flex-1 py-1.5 text-xs font-semibold border border-[var(--pv-border)] rounded-lg text-red-600 hover:border-red-600 transition-all">
              Remove
            </button>
          </div>
        </div>
      ) : (
        <label htmlFor={inputId}
          onDragOver={e => e.preventDefault()}
          onDrop={e => { e.preventDefault(); pick(e.dataTransfer.files) }}
          className="aspect-[4/5] rounded-lg border-2 border-dashed border-[var(--pv-border)] hover:border-[var(--pv-accent)] flex flex-col items-center justify-center gap-2 cursor-pointer transition-colors text-center px-3">
          <svg className="text-[var(--pv-accent)]" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>
          </svg>
          <span className="text-sm font-semibold text-[var(--pv-accent)]">Upload reference</span>
          <span className="text-xs text-[var(--pv-muted)]">JPEG, PNG, WebP or TIFF</span>
        </label>
      )}

      {/* Context */}
      <label className="block mt-3">
        <span className="text-xs font-semibold text-[var(--pv-text-secondary)]">Editing instructions</span>
        <textarea
          value={slot.context}
          onChange={e => onContext(e.target.value)}
          rows={3}
          maxLength={500}
          placeholder={CONTEXT_PLACEHOLDERS[slot.category]}
          className="mt-1 w-full px-3 py-2 border border-[var(--pv-border)] rounded-lg text-sm text-[var(--pv-text)] resize-none focus:outline-none focus:border-[var(--pv-accent)]"
        />
      </label>
      <div className="flex flex-wrap gap-1.5 mt-1.5">
        {CONTEXT_SUGGESTIONS.map(s => (
          <button key={s} type="button" onClick={() => addSuggestion(s)}
            className="px-2 py-0.5 rounded-full text-[11px] border border-[var(--pv-border)] text-[var(--pv-text-secondary)] hover:border-[var(--pv-accent)] hover:text-[var(--pv-accent)] transition-colors">
            + {s}
          </button>
        ))}
      </div>
    </div>
  )
}
