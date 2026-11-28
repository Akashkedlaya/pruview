'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import ProgressCard from '../components/ProgressCard'
import ReferenceCard, { type ReferenceSlot } from '../components/ReferenceCard'
import PhotoImport, { type ImportFile } from '../components/PhotoImport'
import PhaseNotice, { ComingSoonBadge } from '../components/PhaseNotice'
import {
  MAX_PROJECT_NAME, REQUIRED_CATEGORIES, hasErrors, isPreviewable, validateProject, type LightingCategory,
} from '../lib/editor'

let slotCounter = 0
const newSlot = (category: LightingCategory, required: boolean): ReferenceSlot =>
  ({ id: `slot-${++slotCounter}`, category, required, file: null, previewUrl: null, context: '' })

export default function NewEditorProject() {
  const router = useRouter()
  const [name, setName] = useState('')
  const [slots, setSlots] = useState<ReferenceSlot[]>(() => REQUIRED_CATEGORIES.map(c => newSlot(c, true)))
  const [photos, setPhotos] = useState<ImportFile[]>([])
  const [submitted, setSubmitted] = useState(false)
  const [readyNotice, setReadyNotice] = useState(false)
  const [refNotice, setRefNotice] = useState('')

  const errorsRef = useRef<HTMLDivElement>(null)
  const nameRef = useRef<HTMLInputElement>(null)

  // Revoke thumbnail object URLs when the page unmounts.
  const slotsRef = useRef(slots)
  slotsRef.current = slots
  useEffect(() => () => slotsRef.current.forEach(s => s.previewUrl && URL.revokeObjectURL(s.previewUrl)), [])

  const errors = useMemo(() => validateProject({
    name,
    references: slots.map(s => ({ category: s.category, required: s.required, hasImage: !!s.file })),
    photoCount: photos.length,
  }), [name, slots, photos.length])

  // Errors only show after the first submit attempt, then update live.
  const show = submitted ? errors : {}
  const dirty = !!name.trim() || photos.length > 0 || slots.some(s => s.file || s.context.trim())

  function updateSlot(id: string, patch: Partial<ReferenceSlot>) {
    setReadyNotice(false)
    setSlots(prev => prev.map(s => {
      if (s.id !== id) return s
      if ('file' in patch && s.previewUrl) URL.revokeObjectURL(s.previewUrl)
      return { ...s, ...patch }
    }))
  }

  function setSlotFile(id: string, file: File | null) {
    setRefNotice('')
    updateSlot(id, { file, previewUrl: file && isPreviewable(file.name) ? URL.createObjectURL(file) : null })
  }

  function removeSlot(id: string) {
    setSlots(prev => {
      const slot = prev.find(s => s.id === id)
      if (slot?.previewUrl) URL.revokeObjectURL(slot.previewUrl)
      return prev.filter(s => s.id !== id)
    })
  }

  function submit() {
    setSubmitted(true)
    if (hasErrors(errors)) {
      setReadyNotice(false)
      if (errors.name) nameRef.current?.focus()
      errorsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      return
    }
    // Phase 1 stops here: the form is complete, but creating a project and
    // uploading/editing photos needs the Phase 2 backend.
    setReadyNotice(true)
  }

  function cancel() {
    if (dirty && !confirm('Discard this project? Your selections will be lost.')) return
    router.push('/admin/editor')
  }

  const delivery = photos.length === 0 ? 'Awaiting photo import' : 'Calculated once processing starts'

  return (
    <div className="flex flex-col gap-5">
      <div>
        <Link href="/admin/editor" className="text-sm text-[var(--pv-muted)] hover:text-[var(--pv-text)] transition-colors">
          ← Back to projects
        </Link>
        <h1 className="text-3xl font-semibold text-[var(--pv-text)] mt-2">New Editing Project</h1>
      </div>

      {/* A — Progress & estimated delivery */}
      <ProgressCard
        percent={null}
        steps={{}}
        timeRemaining={photos.length === 0 ? 'Awaiting photo import' : 'Calculated once processing starts'}
        delivery={delivery}
      />

      {/* B — Project name */}
      <Section title="1. Project name">
        <label htmlFor="project-name" className="sr-only">Project name (required)</label>
        <input
          id="project-name"
          ref={nameRef}
          value={name}
          onChange={e => { setName(e.target.value); setReadyNotice(false) }}
          maxLength={MAX_PROJECT_NAME + 20}
          placeholder="e.g. Priya & Arjun — Wedding"
          aria-invalid={!!show.name}
          aria-describedby={show.name ? 'project-name-error' : undefined}
          className={`w-full px-4 py-3 border rounded-xl text-sm text-[var(--pv-text)] focus:outline-none focus:border-[var(--pv-accent)] ${show.name ? 'border-red-600' : 'border-[var(--pv-border)]'}`}
        />
        {show.name && <p id="project-name-error" className="text-sm text-red-600 mt-2">{show.name}</p>}
      </Section>

      {/* C — Reference images */}
      <Section title="2. Add reference images">
        <p className="text-sm text-[var(--pv-muted)] mb-4">
          Upload at least three professionally edited photographs that show your editing style: one each for
          dark or low light, daylight, and indoor or outdoor scenes. Add more for specific situations, such as
          separate indoor and outdoor references.
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {slots.map(slot => (
            <ReferenceCard
              key={slot.id}
              slot={slot}
              missing={!!show.missingCategories?.includes(slot.category) && slot.required && !slot.file}
              onFile={file => setSlotFile(slot.id, file)}
              onRemoveImage={() => setSlotFile(slot.id, null)}
              onRemoveSlot={slot.required ? undefined : () => removeSlot(slot.id)}
              onCategory={category => updateSlot(slot.id, { category })}
              onContext={context => updateSlot(slot.id, { context })}
              onRejected={filename => setRefNotice(`${filename} isn't a supported reference format. Use JPEG, PNG, WebP or TIFF.`)}
            />
          ))}
        </div>
        {refNotice && <p className="text-sm text-amber-700 mt-3" role="status">{refNotice}</p>}
        {show.references && <p className="text-sm text-red-600 mt-3">{show.references}</p>}
        <button type="button" onClick={() => setSlots(prev => [...prev, newSlot('INDOOR', false)])}
          className="mt-4 text-sm font-semibold text-[var(--pv-accent)] hover:underline">
          + Add another reference image
        </button>
      </Section>

      {/* D — Import photographs */}
      <Section title="3. Import photographs">
        <PhotoImport
          files={photos}
          error={show.photos}
          onAdd={added => { setPhotos(prev => [...prev, ...added]); setReadyNotice(false) }}
          onRemove={id => setPhotos(prev => prev.filter(p => p.id !== id))}
          onClear={() => setPhotos([])}
        />
        {show.photos && <p className="text-sm text-red-600 mt-2">{show.photos}</p>}
        <p className="text-xs text-[var(--pv-muted)] mt-3">
          Photos stay on your computer for now. In Phase 2 they upload securely, and your originals are never modified.
        </p>
      </Section>

      {/* Validation summary */}
      <div ref={errorsRef} aria-live="polite">
        {submitted && hasErrors(errors) && (
          <div className="px-4 py-3 rounded-xl border border-red-200 bg-red-50 text-sm text-red-700">
            <p className="font-semibold">Before you can start editing:</p>
            <ul className="list-disc ml-5 mt-1">
              {errors.name && <li>{errors.name}</li>}
              {errors.references && <li>{errors.references}</li>}
              {errors.photos && <li>{errors.photos}</li>}
            </ul>
          </div>
        )}
        {readyNotice && (
          <PhaseNotice>
            <strong className="text-[var(--pv-text)]">Everything&apos;s in place.</strong> Creating the project and
            starting AI editing needs the processing backend, which arrives in Phase 2. Nothing has been uploaded or saved.
          </PhaseNotice>
        )}
      </div>

      {/* E — Actions */}
      <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-3">
        <span className="text-xs text-[var(--pv-muted)] sm:mr-auto flex items-center gap-2">
          <ComingSoonBadge /> Editing starts once the processing backend is available.
        </span>
        <button type="button" onClick={cancel}
          className="px-5 py-2.5 border border-[var(--pv-border)] text-[var(--pv-text-secondary)] text-sm font-semibold rounded-xl hover:bg-[var(--pv-accent-tint-hover)] transition-all">
          Cancel
        </button>
        <button type="button" onClick={submit}
          className="px-5 py-2.5 bg-[var(--pv-accent)] text-[var(--pv-accent-on)] text-sm font-semibold rounded-xl hover:bg-[var(--pv-accent-hover)] transition-all">
          Create Project &amp; Start Editing
        </button>
      </div>
    </div>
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
