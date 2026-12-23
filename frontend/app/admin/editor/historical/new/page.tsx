'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { editorApi, ApiError } from '../../lib/api'
import { validationSummary, type Collection, type GalleryValidation, type HistoricalConfig, type ProviderId } from '../../lib/historical'

export default function NewHistoricalCollection() {
  const router = useRouter()
  const [config, setConfig] = useState<HistoricalConfig | null>(null)
  const [name, setName] = useState('')
  const [provider, setProvider] = useState<ProviderId>('LIGHTFOLIO')
  const [galleryUrl, setGalleryUrl] = useState('')
  const [validation, setValidation] = useState<GalleryValidation | null>(null)
  const [validating, setValidating] = useState(false)
  const [consent, setConsent] = useState(false)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => { editorApi<HistoricalConfig>('GET', '/historical/config').then(setConfig).catch(e => setError(e.message)) }, [])

  const info = config?.providers.find(p => p.id === provider)
  const needsUrl = !!info?.requiresGalleryUrl
  const validated = !needsUrl || (validation?.ok && validation.url !== undefined)

  async function validate() {
    setValidating(true); setError(''); setValidation(null)
    try {
      setValidation(await editorApi<GalleryValidation>('POST', '/historical/validate', { provider, galleryUrl: galleryUrl.trim() }))
    } catch (e) { setError((e as Error).message) } finally { setValidating(false) }
  }

  async function create() {
    setError('')
    if (!name.trim()) { setError('Enter a collection name.'); return }
    if (needsUrl && !validation?.ok) { setError('Validate the gallery link first.'); return }
    if (!consent) { setError('Confirm that you have the rights to import these photographs.'); return }
    setCreating(true)
    try {
      const col = await editorApi<Collection>('POST', '/historical/collections', {
        name: name.trim(), provider, galleryUrl: needsUrl ? galleryUrl.trim() : undefined,
        consent: { accepted: true, version: config!.consent.version },
      })
      router.push(`/admin/editor/historical/${col.id}`)
    } catch (e) {
      const err = e as ApiError
      if (err.body?.validation) setValidation(err.body.validation as GalleryValidation)
      setError(err.message); setCreating(false)
    }
  }

  const summary = validation ? validationSummary(validation) : null

  return (
    <div className="flex flex-col gap-5">
      <div>
        <Link href="/admin/editor/historical" className="text-sm text-[var(--pv-muted)] hover:text-[var(--pv-text)] transition-colors">← Back to collections</Link>
        <h1 className="text-3xl font-semibold text-[var(--pv-text)] mt-2">New historical collection</h1>
      </div>

      <Section title="1. Collection name">
        <label htmlFor="col-name" className="sr-only">Collection name</label>
        <input id="col-name" value={name} onChange={e => setName(e.target.value)} maxLength={140} placeholder="e.g. 2025 weddings — signature style"
          className="w-full px-4 py-3 border border-[var(--pv-border)] rounded-xl text-sm text-[var(--pv-text)] focus:outline-none focus:border-[var(--pv-accent)]" />
      </Section>

      <Section title="2. Source platform">
        <div className="grid sm:grid-cols-2 gap-3">
          {config?.providers.map(p => (
            <label key={p.id} className={`flex gap-3 p-4 rounded-xl border cursor-pointer ${provider === p.id ? 'border-[var(--pv-accent)] bg-[var(--pv-accent-tint-hover)]' : 'border-[var(--pv-border)]'}`}>
              <input type="radio" name="provider" checked={provider === p.id} onChange={() => { setProvider(p.id); setValidation(null) }} className="mt-1" />
              <span>
                <span className="block font-semibold text-sm text-[var(--pv-text)]">{p.id === 'ARCHIVE' ? 'ZIP archive (any source)' : p.label}</span>
                <span className="block text-xs text-[var(--pv-muted)] mt-0.5">
                  {p.id === 'LIGHTFOLIO' ? 'Check the gallery link, then download the gallery from Lightfolio and upload the ZIP here.' : 'Upload a ZIP of finished photos from any platform or your computer.'}
                </span>
              </span>
            </label>
          ))}
        </div>
      </Section>

      {needsUrl && (
        <Section title="3. Lightfolio gallery link">
          <div className="flex flex-col sm:flex-row gap-3">
            <label htmlFor="gallery-url" className="sr-only">Gallery link</label>
            <input id="gallery-url" value={galleryUrl} onChange={e => { setGalleryUrl(e.target.value); setValidation(null) }}
              placeholder="https://yourstudio.lightfolio.com/gallery/…" inputMode="url"
              className="flex-1 px-4 py-3 border border-[var(--pv-border)] rounded-xl text-sm text-[var(--pv-text)] focus:outline-none focus:border-[var(--pv-accent)]" />
            <button type="button" onClick={validate} disabled={validating || !galleryUrl.trim()}
              className="px-5 py-2.5 border border-[var(--pv-accent)] text-[var(--pv-accent)] text-sm font-semibold rounded-xl hover:bg-[var(--pv-accent-tint-hover)] disabled:opacity-50 transition-all">
              {validating ? 'Checking…' : 'Validate Gallery'}
            </button>
          </div>

          {summary && validation && (
            <div role="status" className={`mt-4 px-4 py-3 rounded-xl border text-sm ${summary.tone === 'ok' ? 'border-green-200 bg-green-50 text-green-800' : summary.tone === 'warn' ? 'border-amber-200 bg-amber-50 text-amber-800' : 'border-red-200 bg-red-50 text-red-700'}`}>
              <p className="font-semibold">{summary.text}</p>
              {validation.httpStatus !== undefined && (
                <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
                  {validation.title && <><dt className="opacity-70">Page title</dt><dd>{validation.title}</dd></>}
                  <dt className="opacity-70">Host</dt><dd>{validation.host}{validation.hostedOnLightfolio ? ' (Lightfolio)' : ' (custom domain)'}</dd>
                  <dt className="opacity-70">Folders, photo count</dt><dd>Not available automatically — Lightfolio shows them when you download</dd>
                  <dt className="opacity-70">PIN / downloads / size</dt><dd>Not available automatically — set in Lightfolio</dd>
                </dl>
              )}
            </div>
          )}

          <div className="mt-4 px-4 py-3 rounded-xl border border-[var(--pv-border)] text-sm text-[var(--pv-text-secondary)]">
            <p className="font-semibold text-[var(--pv-text)]">Gallery PIN and download PIN</p>
            <p className="mt-1">
              Pruview never asks for your gallery access PIN or download PIN. If your gallery has them, enter them on Lightfolio
              when you download. Lightfolio has no public API, so Pruview cannot list folders or download photos on its own —
              you download the gallery as a ZIP and upload it on the next screen.
            </p>
          </div>
        </Section>
      )}

      <Section title={needsUrl ? '4. Your permission' : '3. Your permission'}>
        <label className="flex gap-3 text-sm text-[var(--pv-text-secondary)] cursor-pointer">
          <input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} className="mt-1" />
          <span>{config?.consent.text}</span>
        </label>
      </Section>

      {error && <div role="alert" className="px-4 py-3 rounded-xl border border-red-200 bg-red-50 text-sm text-red-700">{error}</div>}

      <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-3">
        <Link href="/admin/editor/historical" className="px-5 py-2.5 border border-[var(--pv-border)] text-[var(--pv-text-secondary)] text-sm font-semibold rounded-xl hover:bg-[var(--pv-accent-tint-hover)] text-center">Cancel</Link>
        <button type="button" onClick={create} disabled={creating || !config?.enabled || !validated || !consent || !name.trim()}
          className="px-5 py-2.5 bg-[var(--pv-accent)] text-[var(--pv-accent-on)] text-sm font-semibold rounded-xl hover:bg-[var(--pv-accent-hover)] disabled:opacity-50 disabled:cursor-not-allowed transition-all">
          {creating ? 'Creating…' : 'Create collection'}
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
