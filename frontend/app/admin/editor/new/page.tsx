'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import ProgressCard from '../components/ProgressCard'
import ReferenceCard, { type ReferenceSlot } from '../components/ReferenceCard'
import PhotoImport, { type ImportFile } from '../components/PhotoImport'
import PhaseNotice from '../components/PhaseNotice'
import { editorApi, ApiError } from '../lib/api'
import { getProjectUploads } from '../lib/uploadManager'
import { usableAsReference, type Collection } from '../lib/historical'
import {
  LIGHTING_LABELS, MAX_PROJECT_NAME, REQUIRED_CATEGORIES, formatBytes, hasErrors, isPreviewable, validateProject,
  type EditorConfig, type LightingCategory, type ProjectDetail,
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
  const [refNotice, setRefNotice] = useState('')
  const [creating, setCreating] = useState(false)
  const [serverError, setServerError] = useState('')
  const [config, setConfig] = useState<EditorConfig | null>(null)
  // Phase 8.1: a historical collection can replace the three required reference photos.
  const [collections, setCollections] = useState<Collection[]>([])
  const [collectionId, setCollectionId] = useState<number | null>(null)

  useEffect(() => {
    editorApi<EditorConfig>('GET', '/config').then(c => {
      setConfig(c)
      if (c.historicalImportEnabled) {
        editorApi<Collection[]>('GET', '/historical/collections').then(cs => setCollections(cs.filter(usableAsReference))).catch(() => {})
      }
    }).catch(() => {})
  }, [])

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
    usesHistoricalCollection: collectionId !== null,
  }), [name, slots, photos.length, collectionId])

  // Errors only show after the first submit attempt, then update live.
  const show = submitted ? errors : {}
  const dirty = !!name.trim() || photos.length > 0 || slots.some(s => s.file || s.context.trim())

  function updateSlot(id: string, patch: Partial<ReferenceSlot>) {
    setServerError('')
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

  async function submit() {
    setSubmitted(true)
    setServerError('')
    if (hasErrors(errors)) {
      if (errors.name) nameRef.current?.focus()
      errorsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      return
    }
    // Only slots holding an image are sent; empty optional slots are dropped.
    const filled = slots.filter(s => s.file)
    setCreating(true)
    try {
      const project = await editorApi<ProjectDetail>('POST', '/projects', {
        name: name.trim(),
        references: filled.map(s => ({ category: s.category, context: s.context, filename: s.file!.name, sizeBytes: s.file!.size })),
        photos: photos.map(p => ({ filename: p.file.name, sizeBytes: p.file.size, clientFileKey: p.id })),
        ...(collectionId !== null ? { historicalCollectionId: collectionId } : {}),
      })
      // Hand the files to the upload engine, then show live progress on the
      // project page. References go first so the style set completes early.
      const byKey = new Map(photos.map(p => [p.id, p.file]))
      const uploads = getProjectUploads(project.id)
      if (config) uploads.concurrency = config.uploadConcurrency
      uploads.enqueue([
        ...project.references.map(r => ({ kind: 'reference' as const, id: r.id, file: filled[r.sortOrder].file! })),
        ...project.photos.flatMap(p => byKey.has(p.clientFileKey) ? [{ kind: 'photo' as const, id: p.id, file: byKey.get(p.clientFileKey)! }] : []),
      ])
      router.push(`/admin/editor/projects/${project.id}`)
    } catch (err) {
      const e = err as ApiError
      const missing = (e.body?.missingCategories as LightingCategory[] | undefined)
      setServerError(missing?.length ? `${e.message} Missing: ${missing.map(c => LIGHTING_LABELS[c]).join(', ')}.` : e.message)
      setCreating(false)
      errorsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  }

  function cancel() {
    if (dirty && !confirm('Discard this project? Your selections will be lost.')) return
    router.push('/admin/editor')
  }

  const totalBytes = photos.reduce((s, p) => s + p.file.size, 0)
  const notConfigured = config !== null && !config.configured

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
        timeRemaining={photos.length === 0 ? 'Awaiting photo import' : `${formatBytes(totalBytes)} to upload — measured once uploading starts`}
        delivery="Unavailable until the editing engine is ready"
      />

      {/* B — Project name */}
      <Section title="1. Project name">
        <label htmlFor="project-name" className="sr-only">Project name (required)</label>
        <input
          id="project-name"
          ref={nameRef}
          value={name}
          onChange={e => { setName(e.target.value); setServerError('') }}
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
        {collections.length > 0 && (
          <div className="mb-5 flex flex-col gap-2">
            <label className="flex gap-3 text-sm cursor-pointer">
              <input type="radio" name="style-source" checked={collectionId === null} onChange={() => setCollectionId(null)} className="mt-1" />
              <span className="text-[var(--pv-text)]">Upload reference photos</span>
            </label>
            <label className="flex gap-3 text-sm cursor-pointer">
              <input type="radio" name="style-source" checked={collectionId !== null} onChange={() => setCollectionId(collections[0].id)} className="mt-1" />
              <span className="text-[var(--pv-text)]">Use a historical collection</span>
            </label>
            {collectionId !== null && (
              <div className="ml-7">
                <label htmlFor="hist-col" className="sr-only">Historical collection</label>
                <select id="hist-col" value={collectionId} onChange={e => setCollectionId(Number(e.target.value))}
                  className="px-3 py-2 border border-[var(--pv-border)] rounded-xl text-sm text-[var(--pv-text)] bg-[var(--pv-card)]">
                  {collections.map(c => <option key={c.id} value={c.id}>{c.name} — {c.progress.imported.toLocaleString('en-IN')} photos</option>)}
                </select>
                <p className="text-xs text-[var(--pv-muted)] mt-2">
                  The three reference photos are not required when you use a collection. You can still add references below for specific situations.
                </p>
              </div>
            )}
          </div>
        )}
        <p className="text-sm text-[var(--pv-muted)] mb-4">
          {collectionId !== null
            ? 'Optional: add edited photographs for specific situations.'
            : <>Upload at least three professionally edited photographs that show your editing style: one each for
          dark or low light, daylight, and indoor or outdoor scenes. Add more for specific situations, such as
          separate indoor and outdoor references.</>}
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {slots.map(slot => (
            <ReferenceCard
              key={slot.id}
              slot={collectionId !== null ? { ...slot, required: false } : slot}
              missing={collectionId === null && !!show.missingCategories?.includes(slot.category) && slot.required && !slot.file}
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
          maxBytes={config?.maxPhotoBytes}
          onAdd={added => { setPhotos(prev => [...prev, ...added]); setServerError('') }}
          onRemove={id => setPhotos(prev => prev.filter(p => p.id !== id))}
          onClear={() => setPhotos([])}
        />
        {show.photos && <p className="text-sm text-red-600 mt-2">{show.photos}</p>}
        <p className="text-xs text-[var(--pv-muted)] mt-3">
          Photos upload directly to private, encrypted storage. Your originals are stored exactly as they are and never modified.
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
        {serverError && (
          <div role="alert" className="px-4 py-3 rounded-xl border border-red-200 bg-red-50 text-sm text-red-700">{serverError}</div>
        )}
        {notConfigured && (
          <PhaseNotice>
            <strong className="text-[var(--pv-text)]">Uploads aren&apos;t switched on yet.</strong> The private storage for
            the AI editor hasn&apos;t been configured on the server.
          </PhaseNotice>
        )}
      </div>

      {/* E — Actions */}
      <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-3">
        <span className="text-xs text-[var(--pv-muted)] sm:mr-auto">
          This uploads your photos. AI editing will start automatically once the editing engine is available.
        </span>
        <button type="button" onClick={cancel}
          className="px-5 py-2.5 border border-[var(--pv-border)] text-[var(--pv-text-secondary)] text-sm font-semibold rounded-xl hover:bg-[var(--pv-accent-tint-hover)] transition-all">
          Cancel
        </button>
        <button type="button" onClick={submit} disabled={creating || notConfigured}
          className="px-5 py-2.5 bg-[var(--pv-accent)] text-[var(--pv-accent-on)] text-sm font-semibold rounded-xl hover:bg-[var(--pv-accent-hover)] disabled:opacity-50 disabled:cursor-not-allowed transition-all">
          {creating ? 'Creating project…' : 'Create Project & Start Editing'}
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
