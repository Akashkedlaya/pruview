'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { editorApi, ApiError } from '../../lib/api'
import { FULL_RENDER_LABELS, formatBytes, type EditorConfig, type FullRender, type PhotoMetadata, type RecipeParams, type ServerPhoto, type ServerReference } from '../../lib/editor'
import {
  FILTERS, FIT, PreviewScheduler, SAVE_LABELS, UndoStack, changeLabel, combineLabels, fitRect, isTypingTarget, neighbour, paramsEqual,
  zoomAt, zoomForActualPixels,
  type CopyGroup, type FilmPhoto, type PreviewResult, type RecipeSchema, type ReviewStatus, type SaveState, type Size, type View, type WorkspaceFilter,
} from '../../lib/workspace'
import AdjustPanel from './AdjustPanel'
import AutoEditPanel from './AutoEditPanel'
import { applyStrength, isActive, type AutoEdit, type AutoEditConfig } from '../../lib/autoedit'
import Filmstrip from './Filmstrip'
import Histogram from './Histogram'
import { CopyDialog, HistoryPanel, MetadataPanel, ReferencePanel, ReviewBadge, ReviewPanel, Section, ShortcutHelp, type HistoryVersion, type ReviewState } from './Panels'
import Viewer, { COMPARE_LABELS, type CompareMode } from './Viewer'

type WsPhoto = ServerPhoto & { metadata: PhotoMetadata | null; kind: 'raw' | 'raster'; previewWidth: number | null; previewHeight: number | null }
type WsState = {
  project: { id: number; name: string }
  photo: WsPhoto
  recipe: { currentVersion: number; current: HistoryVersion | null; params: RecipeParams; neutral: RecipeParams; engineVersion: string }
  history: HistoryVersion[]
  renders: (FullRender & { sha256?: string | null })[]
  review: ReviewState
  sourceInfo: Record<string, unknown> | null
  urls: { baseline: string | null; edited: string | null; expiresIn: number }
}
type ListResponse = { project: { id: number; name: string }; filter: WorkspaceFilter; offset: number; limit: number; index: number | null; total: number; counts: Record<WorkspaceFilter, number>; photos: FilmPhoto[] }
type Clipboard = { sourcePhotoId: number; sourceVersion: number; filename: string; groups: CopyGroup[] }
type Preview = { url: string; width: number; height: number; mode: 'draft' | 'final'; approximate: boolean; histogram: PreviewResult['histogram']; source: Record<string, unknown>; ms: number }
type Conflict = { currentVersion: number; labels: string[]; source: SaveSource }
type SaveSource = 'workspace' | 'undo' | 'redo'

const PAGE = 200
const SAVE_DELAY_MS = 700
const COMPARE_ORDER: CompareMode[] = ['after', 'before', 'side', 'split']

function blobUrl(b64: string, mime: string): string {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return URL.createObjectURL(new Blob([bytes], { type: mime }))
}

export default function Workspace({ projectId, initialPhotoId }: { projectId: number; initialPhotoId: number | null }) {
  const api = `/projects/${projectId}`
  const root = useRef<HTMLDivElement>(null)

  // ── static data ──────────────────────────────────────────────────────
  const [config, setConfig] = useState<EditorConfig | null>(null)
  const [schema, setSchema] = useState<RecipeSchema | null>(null)
  const [neutral, setNeutral] = useState<RecipeParams | null>(null)
  const [references, setReferences] = useState<ServerReference[]>([])
  const [fatal, setFatal] = useState('')

  // ── filmstrip ────────────────────────────────────────────────────────
  const [filter, setFilter] = useState<WorkspaceFilter>('all')
  const [photos, setPhotos] = useState<FilmPhoto[]>([])
  const [total, setTotal] = useState(0)
  const [counts, setCounts] = useState<Record<string, number>>({})
  const [projectName, setProjectName] = useState('')
  const loadingMore = useRef(false)

  // ── current photo ────────────────────────────────────────────────────
  const [selected, setSelected] = useState<number | null>(initialPhotoId)
  const selectedRef = useRef<number | null>(initialPhotoId)
  const [ws, setWs] = useState<WsState | null>(null)
  const [photoError, setPhotoError] = useState('')
  const [params, setParams] = useState<RecipeParams | null>(null)
  const paramsRef = useRef<RecipeParams | null>(null)
  const committedRef = useRef<RecipeParams | null>(null)
  const baseVersionRef = useRef(0)
  const [baseVersion, setBaseVersion] = useState(0)

  // ── preview ──────────────────────────────────────────────────────────
  const [preview, setPreview] = useState<Preview | null>(null)
  const [rendering, setRendering] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const [fullRes, setFullRes] = useState<{ url: string; width: number; height: number } | null>(null)

  // ── save ─────────────────────────────────────────────────────────────
  const [saveState, setSaveStateRaw] = useState<SaveState>('saved')
  const saveStateRef = useRef<SaveState>('saved')
  const setSaveState = (s: SaveState) => { saveStateRef.current = s; setSaveStateRaw(s) }
  const [saveError, setSaveError] = useState('')
  const [conflict, setConflict] = useState<Conflict | null>(null)
  const conflictRef = useRef<Conflict | null>(null)
  const dirty = useRef(false)
  const pendingLabels = useRef<string[]>([])
  const pendingSource = useRef<SaveSource>('workspace')
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const saving = useRef<Promise<boolean> | null>(null)

  // ── view ─────────────────────────────────────────────────────────────
  const [mode, setMode] = useState<CompareMode>('after')
  const [view, setView] = useState<View>(FIT)
  const [holdBefore, setHoldBefore] = useState(false)
  const [viewerSize, setViewerSize] = useState<Size>({ width: 0, height: 0 })
  const viewerBox = useRef<HTMLDivElement>(null)
  const [panel, setPanel] = useState<'edit' | 'review' | 'info'>('edit')
  const [showRefs, setShowRefs] = useState(false)
  const [showHelp, setShowHelp] = useState(false)
  const [copyOpen, setCopyOpen] = useState(false)
  const [clipboard, setClipboard] = useState<Clipboard | null>(null)
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)

  // ── Auto Edit (Phase 7) ──────────────────────────────────────────────
  const [autoCfg, setAutoCfg] = useState<AutoEditConfig | null>(null)
  const [autoRun, setAutoRun] = useState<AutoEdit | null>(null)
  const [autoMode, setAutoMode] = useState('natural')
  const [strength, setStrength] = useState(100)
  const [trial, setTrialRaw] = useState(false)      // previewing a suggestion: not saved, sliders read-only
  const trialRef = useRef(false)
  const setTrial = (v: boolean) => { trialRef.current = v; setTrialRaw(v) }
  const [autoError, setAutoError] = useState('')
  const trialTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const undoStacks = useRef(new Map<number, UndoStack>())
  const [, setUndoTick] = useState(0)
  const stack = (pid: number) => { let s = undoStacks.current.get(pid); if (!s) { s = new UndoStack(); undoStacks.current.set(pid, s) } return s }

  const flash = useCallback((msg: string) => { setNotice(msg); setTimeout(() => setNotice(n => (n === msg ? '' : n)), 6000) }, [])

  // ── preview scheduler ────────────────────────────────────────────────
  const previewUrl = useRef<string | null>(null)
  const scheduler = useMemo(() => new PreviewScheduler<PreviewResult & { pid: number; ms: number }>({
    draftDelayMs: 120,
    render: async (p, m, signal) => {
      const pid = selectedRef.current!
      const t = performance.now()
      const r = await editorApi<PreviewResult>('POST', `${api}/photos/${pid}/interactive-preview`, { params: p, mode: m }, signal)
      return { ...r, pid, ms: Math.round(performance.now() - t) }
    },
    onResult: r => {
      if (r.pid !== selectedRef.current) return
      const url = blobUrl(r.image, r.mime)
      if (previewUrl.current) URL.revokeObjectURL(previewUrl.current)
      previewUrl.current = url
      setPreview({ url, width: r.width, height: r.height, mode: r.mode, approximate: r.approximate, histogram: r.histogram, source: r.source, ms: r.ms })
      setPreviewError('')
    },
    onError: err => {
      const e = err as ApiError
      if (e?.name === 'AbortError' || e?.body?.superseded) return
      setPreviewError(e.status === 503 ? 'The preview renderer is busy. Retry in a moment.'
        : e.status === 0 ? 'Network error — the preview could not be updated.'
        : e.body?.code === 'SOURCE_NOT_FOUND' ? 'The original file is missing from storage, so this photo cannot be edited.'
        : e.message || 'Preview failed.')
    },
    onBusy: setRendering,
  }), [api])
  useEffect(() => () => { scheduler.cancel(); if (previewUrl.current) URL.revokeObjectURL(previewUrl.current) }, [scheduler])

  // ── loading ──────────────────────────────────────────────────────────
  useEffect(() => {
    Promise.all([
      editorApi<EditorConfig>('GET', '/config'),
      editorApi<{ schema: RecipeSchema; neutral: RecipeParams }>('GET', '/recipe-schema'),
      editorApi<{ references: ServerReference[] }>('GET', api),
    ]).then(([c, s, p]) => {
      setConfig(c); setSchema(s.schema); setNeutral(s.neutral); setReferences(p.references)
      if (!c.workspaceEnabled) setFatal('The editing workspace is not switched on yet.')
      if (c.autoEditEnabled) editorApi<AutoEditConfig>('GET', '/auto-edit/config').then(a => { setAutoCfg(a); setAutoMode(a.defaultMode) }).catch(() => setAutoCfg(null))
    }).catch(err => setFatal((err as ApiError).status === 404 ? 'Project not found.' : (err as Error).message))
    try {
      const c = localStorage.getItem(`pv-ws-clip-${projectId}`); if (c) setClipboard(JSON.parse(c))
      const m = localStorage.getItem('pv-ws-compare') as CompareMode | null; if (m && COMPARE_ORDER.includes(m)) setMode(m)
    } catch { /* storage unavailable */ }
  }, [api, projectId])
  useEffect(() => { try { localStorage.setItem('pv-ws-compare', mode) } catch { /* ignore */ } }, [mode])

  const loadList = useCallback(async (f: WorkspaceFilter, around: number | null) => {
    const first = await editorApi<ListResponse>('GET', `${api}/workspace?filter=${f}&limit=${PAGE}${around ? `&around=${around}` : ''}`)
    let list = first.photos
    if (first.offset > 0) {     // deep link into a later page: load the pages before it too
      const before = await Promise.all(Array.from({ length: first.offset / PAGE }, (_, i) =>
        editorApi<ListResponse>('GET', `${api}/workspace?filter=${f}&limit=${PAGE}&offset=${i * PAGE}`)))
      list = [...before.flatMap(b => b.photos), ...list]
    }
    setPhotos(list); setTotal(first.total); setCounts(first.counts); setProjectName(first.project.name)
    return list
  }, [api])

  const loadMore = useCallback(async () => {
    if (loadingMore.current) return
    loadingMore.current = true
    try {
      const r = await editorApi<ListResponse>('GET', `${api}/workspace?filter=${filter}&limit=${PAGE}&offset=${photos.length}`)
      setPhotos(p => p.length === r.offset ? [...p, ...r.photos] : p)
    } catch { /* retried on next scroll */ } finally { loadingMore.current = false }
  }, [api, filter, photos.length])

  useEffect(() => {
    if (!config?.workspaceEnabled) return
    loadList(filter, selectedRef.current).then(list => {
      if (selectedRef.current === null && list[0]) choose(list[0].id)
    }).catch(err => setFatal((err as Error).message))
  }, [config, filter, loadList]) // eslint-disable-line react-hooks/exhaustive-deps

  const refreshMeta = useCallback(async (pid: number) => {
    try {
      const w = await editorApi<WsState>('GET', `${api}/photos/${pid}/workspace`)
      if (pid !== selectedRef.current) return
      setWs(w)
      if (!dirty.current && !saving.current) { baseVersionRef.current = w.recipe.currentVersion; setBaseVersion(w.recipe.currentVersion) }
    } catch { /* keep the current state */ }
  }, [api])

  const loadPhoto = useCallback(async (pid: number) => {
    scheduler.cancel()
    setPreview(null); setFullRes(null); setView(FIT); setPreviewError(''); setPhotoError(''); setWs(null)
    setTrial(false); setAutoRun(null); setAutoError(''); setStrength(100)
    if (previewUrl.current) { URL.revokeObjectURL(previewUrl.current); previewUrl.current = null }
    try {
      const t = performance.now()
      const w = await editorApi<WsState>('GET', `${api}/photos/${pid}/workspace`)
      if (pid !== selectedRef.current) return
      setWs(w)
      paramsRef.current = w.recipe.params; committedRef.current = w.recipe.params; setParams(w.recipe.params)
      baseVersionRef.current = w.recipe.currentVersion; setBaseVersion(w.recipe.currentVersion)
      conflictRef.current = null; setConflict(null); setSaveState('saved'); setSaveError('')
      dirty.current = false; pendingLabels.current = []
      ;(window as unknown as { __pvWsTimings?: unknown[] }).__pvWsTimings?.push({ photoId: pid, stateMs: Math.round(performance.now() - t) })
      if (w.photo.processingStatus !== 'PROCESSING_FAILED') scheduler.final(w.recipe.params)     // authoritative preview + histogram
      editorApi<{ autoEdits: AutoEdit[] }>('GET', `${api}/photos/${pid}/auto-edits`)
        .then(r => { if (pid === selectedRef.current) { setAutoRun(r.autoEdits[0] ?? null); if (r.autoEdits[0]) setAutoMode(r.autoEdits[0].mode) } })
        .catch(() => { /* Auto Edit off or unavailable: the section stays empty */ })
    } catch (err) {
      setPhotoError((err as ApiError).status === 404 ? 'Photo not found.' : (err as Error).message)
    }
  }, [api, scheduler])

  useEffect(() => { if (selected !== null && config?.workspaceEnabled) loadPhoto(selected) }, [selected, config, loadPhoto])

  // ── saving ───────────────────────────────────────────────────────────
  const flushSave = useCallback(async (): Promise<boolean> => {
    if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null }
    if (saving.current) await saving.current
    if (!dirty.current) return true
    if (conflictRef.current) return false
    const pid = selectedRef.current!
    const body = { params: committedRef.current, baseVersion: baseVersionRef.current, label: combineLabels(pendingLabels.current), source: pendingSource.current }
    const labels = pendingLabels.current, source = pendingSource.current
    dirty.current = false; pendingLabels.current = []; pendingSource.current = 'workspace'
    setSaveState('saving')
    const run = (async () => {
      try {
        const r = await editorApi<{ current: HistoryVersion }>('PUT', `${api}/photos/${pid}/recipe?render=true`, body)
        baseVersionRef.current = r.current.version; setBaseVersion(r.current.version)
        setSaveState(dirty.current ? 'unsaved' : 'saved'); setSaveError('')
        refreshMeta(pid)
        return true
      } catch (err) {
        const e = err as ApiError
        if (e.status === 409 && typeof e.body?.currentVersion === 'number') {
          const c = { currentVersion: e.body.currentVersion as number, labels, source }
          conflictRef.current = c; setConflict(c); setSaveState('conflict')
        } else {
          dirty.current = true; pendingLabels.current = [...labels, ...pendingLabels.current]
          setSaveState('error'); setSaveError(e.status === 0 ? 'Network error — your changes are kept here. Retry when you are back online.' : e.message)
        }
        return false
      }
    })()
    saving.current = run
    const ok = await run
    saving.current = null
    if (ok && dirty.current) return flushSave()
    return ok
  }, [api, refreshMeta])

  const queueSave = useCallback((label: string, source: SaveSource = 'workspace') => {
    dirty.current = true
    pendingLabels.current.push(label)
    if (source !== 'workspace') pendingSource.current = source
    if (saveStateRef.current !== 'conflict') setSaveState('unsaved')
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => { saveTimer.current = null; if (!saving.current) flushSave() }, SAVE_DELAY_MS)
  }, [flushSave])

  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (dirty.current || saving.current) { e.preventDefault(); e.returnValue = '' } }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [])

  // ── editing actions ──────────────────────────────────────────────────
  const editable = !!ws && !!schema && ws.photo.processingStatus !== 'PROCESSING_FAILED' && saveState !== 'conflict'

  const onChange = useCallback((p: RecipeParams) => {
    paramsRef.current = p; setParams(p); setFullRes(null)
    scheduler.draft(p)
  }, [scheduler])

  const apply = useCallback((next: RecipeParams, label: string, source: SaveSource) => {
    committedRef.current = next; paramsRef.current = next; setParams(next); setFullRes(null)
    scheduler.final(next)
    queueSave(label, source)
    setUndoTick(t => t + 1)
  }, [queueSave, scheduler])

  const onCommit = useCallback((p?: RecipeParams, label?: string) => {
    if (!schema || selectedRef.current === null || trialRef.current) return
    const next = p ?? paramsRef.current!
    const before = committedRef.current!
    if (paramsEqual(before, next)) { if (!p) scheduler.final(next); return }
    const lbl = label ?? changeLabel(before, next, schema)
    stack(selectedRef.current).push({ before, after: next, label: lbl })
    apply(next, lbl, 'workspace')
  }, [schema, apply, scheduler])

  const undo = useCallback(() => {
    const pid = selectedRef.current
    if (pid === null || !editable || trialRef.current) return
    const e = stack(pid).undo()
    if (e) apply(e.before, `Undo: ${e.label}`, 'undo')
  }, [apply, editable])
  const redo = useCallback(() => {
    const pid = selectedRef.current
    if (pid === null || !editable || trialRef.current) return
    const e = stack(pid).redo()
    if (e) apply(e.after, `Redo: ${e.label}`, 'redo')
  }, [apply, editable])

  // Server-side actions (restore, paste) save a version themselves.
  const adopt = useCallback((v: HistoryVersion, label: string) => {
    const pid = selectedRef.current!
    stack(pid).push({ before: committedRef.current!, after: v.params, label })
    committedRef.current = v.params; paramsRef.current = v.params; setParams(v.params); setFullRes(null)
    baseVersionRef.current = v.version; setBaseVersion(v.version)
    scheduler.final(v.params)
    setSaveState('saved')
    setUndoTick(t => t + 1)
    refreshMeta(pid)
  }, [refreshMeta, scheduler])

  async function guarded(fn: () => Promise<void>) {
    setBusy(true)
    try {
      if (!(await flushSave())) { flash('Save your current change first (see the save status above).'); return }
      await fn()
    } catch (err) {
      const e = err as ApiError
      flash(e.status === 409 && typeof e.body?.currentVersion === 'number' ? 'This photo was changed in another session — reload it to continue.' : e.message)
    } finally { setBusy(false) }
  }

  const restore = (version: number) => guarded(async () => {
    const r = await editorApi<{ current: HistoryVersion }>('POST', `${api}/photos/${selectedRef.current}/recipe/restore?render=true`, { version, baseVersion: baseVersionRef.current })
    adopt(r.current, `Restored v${version}`)
    flash(`Restored v${version} as v${r.current.version}. Later versions are kept in the history.`)
  })

  const copy = (groups: CopyGroup[]) => guarded(async () => {
    setCopyOpen(false)
    if (!ws || baseVersionRef.current === 0) { flash('Make an adjustment first — there is nothing saved to copy.'); return }
    const c: Clipboard = { sourcePhotoId: ws.photo.id, sourceVersion: baseVersionRef.current, filename: ws.photo.originalFilename, groups }
    setClipboard(c)
    try { localStorage.setItem(`pv-ws-clip-${projectId}`, JSON.stringify(c)) } catch { /* ignore */ }
    flash(`Copied ${groups.length} adjustment group${groups.length === 1 ? '' : 's'} from ${c.filename} (v${c.sourceVersion}).`)
  })

  const paste = () => guarded(async () => {
    if (!clipboard || !ws) return
    if (clipboard.sourcePhotoId === ws.photo.id) { flash('These adjustments were copied from this photo.'); return }
    const r = await editorApi<{ current: HistoryVersion; applied: string[]; skipped: { group: string; reason: string }[]; notes: string[] }>(
      'POST', `${api}/photos/${ws.photo.id}/recipe/paste?render=true`,
      { sourcePhotoId: clipboard.sourcePhotoId, sourceVersion: clipboard.sourceVersion, groups: clipboard.groups, baseVersion: baseVersionRef.current })
    adopt(r.current, r.current.label || 'Pasted adjustments')
    flash([`Pasted onto v${r.current.version}.`, ...r.skipped.map(s => s.reason), ...r.notes].join(' '))
  })

  const review = (status: ReviewStatus, note: string | null) => guarded(async () => {
    const r = await editorApi<{ review: ReviewState; currentVersion: number }>('POST', `${api}/photos/${selectedRef.current}/review`, { status, version: baseVersionRef.current, note })
    setWs(w => w && { ...w, review: r.review })
    if (r.currentVersion !== baseVersionRef.current) { baseVersionRef.current = r.currentVersion; setBaseVersion(r.currentVersion) }
    refreshMeta(selectedRef.current!)
  })

  const renderFull = () => guarded(async () => {
    await editorApi('POST', `${api}/photos/${selectedRef.current}/renders`, {})
    refreshMeta(selectedRef.current!)
  })
  const retryRender = (id: string) => guarded(async () => { await editorApi('POST', `${api}/renders/${id}/retry`); refreshMeta(selectedRef.current!) })
  const inspectFull = (r: FullRender) => guarded(async () => {
    const u = await editorApi<{ url: string }>('GET', `${api}/renders/${r.id}/url`)
    setFullRes({ url: u.url, width: r.width!, height: r.height! }); setMode('after'); setView(FIT)
  })

  // ── Auto Edit actions ────────────────────────────────────────────────
  const autoApi = (id: string) => `${api}/auto-edits/${id}`
  const autoFail = (err: unknown) => setAutoError((err as ApiError).status === 0 ? 'Network error — try again.' : (err as Error).message)
  const trialParams = (run: AutoEdit, s: number) => applyStrength(run.recipe!, neutral!, s / 100, run.asShot)
  const showTrial = (p: RecipeParams, final: boolean) => {
    paramsRef.current = p; setParams(p); setFullRes(null)
    if (trialTimer.current) clearTimeout(trialTimer.current)
    if (final) scheduler.final(p)
    else { scheduler.draft(p); trialTimer.current = setTimeout(() => scheduler.final(p), 450) }
  }
  const endTrial = () => {
    if (trialTimer.current) clearTimeout(trialTimer.current)
    setTrial(false)
    const c = committedRef.current
    if (c) { paramsRef.current = c; setParams(c); scheduler.final(c) }
  }
  const startAuto = (force: boolean) => guarded(async () => {
    setAutoError('')
    try {
      const r = await editorApi<{ autoEdit: AutoEdit }>('POST', `${api}/photos/${selectedRef.current}/auto-edits`, { mode: autoMode, force })
      setAutoRun(r.autoEdit); setStrength(100)
    } catch (err) { autoFail(err) }
  })
  const cancelAuto = () => autoRun && guarded(async () => {
    try { setAutoRun((await editorApi<{ autoEdit: AutoEdit }>('POST', `${autoApi(autoRun.id)}/cancel`)).autoEdit) } catch (err) { autoFail(err) }
  })
  const previewAuto = () => { if (autoRun?.recipe && neutral) { setTrial(true); showTrial(trialParams(autoRun, strength), true) } }
  const changeStrength = (s: number) => { setStrength(s); if (trialRef.current && autoRun?.recipe && neutral) showTrial(trialParams(autoRun, s), false) }
  const applyAuto = (confirmReplace: boolean) => autoRun && guarded(async () => {
    setAutoError('')
    try {
      const r = await editorApi<{ current: HistoryVersion; autoEdit: AutoEdit }>('POST', `${autoApi(autoRun.id)}/apply?render=true`,
        { strength, baseVersion: baseVersionRef.current, confirmReplace })
      setTrial(false)
      adopt(r.current, r.current.label || 'Auto Edit')
      setAutoRun(r.autoEdit)
      flash(`${r.current.label} saved as v${r.current.version}. Review and approve it as usual — Auto Edit never approves photos.`)
    } catch (err) {
      const e = err as ApiError
      if (e.body?.code === 'CONFIRM_REPLACE') setAutoError('This photo already has adjustments — tick “Replace my current adjustments” to continue.')
      else autoFail(err)
    }
  })
  const rejectAuto = () => autoRun && guarded(async () => {
    try {
      const r = await editorApi<{ autoEdit: AutoEdit }>('POST', `${autoApi(autoRun.id)}/reject`)
      if (trialRef.current) endTrial()
      setAutoRun(r.autoEdit)
    } catch (err) { autoFail(err) }
  })
  const resetAi = () => {
    if (!autoRun) return
    if (autoRun.startingVersion > 0) restore(autoRun.startingVersion)
    else if (neutral) onCommit(neutral, 'Reset AI adjustments')
  }
  const autoActive = !!autoRun && isActive(autoRun.status)
  useEffect(() => {
    if (!autoActive || !autoRun) return
    const id = autoRun.id, pid = autoRun.photoId
    const t = setInterval(() => {
      editorApi<{ autoEdit: AutoEdit }>('GET', `${api}/auto-edits/${id}`)
        .then(r => { if (selectedRef.current === pid) setAutoRun(r.autoEdit) })
        .catch(() => { /* keep polling */ })
    }, 2000)
    return () => clearInterval(t)
  }, [autoActive, autoRun?.id, autoRun?.photoId, api]) // eslint-disable-line react-hooks/exhaustive-deps

  // Poll while server-side work (edited-preview render, full render) is running.
  const active = !!ws && (['QUEUED', 'PROCESSING'].includes(ws.recipe.current?.renderStatus ?? '') || ws.renders.some(r => ['QUEUED', 'RENDERING', 'OUTPUT_VALIDATING'].includes(r.status)))
  useEffect(() => {
    if (!active || selected === null) return
    const t = setInterval(() => refreshMeta(selected), 3000)
    return () => clearInterval(t)
  }, [active, selected, refreshMeta])

  // Keep the filmstrip entry of the current photo in step with its state.
  useEffect(() => {
    if (!ws || !neutral) return
    const cur = ws.renders.find(r => r.recipeVersion === ws.recipe.currentVersion)
    setPhotos(list => list.map(p => p.id !== ws.photo.id ? p : {
      ...p, currentVersion: ws.recipe.currentVersion, edited: !paramsEqual(ws.recipe.params, neutral), reviewStatus: ws.review.status,
      editRenderStatus: ws.recipe.current?.renderStatus ?? null, fullRenderStatus: cur?.status ?? null,
    }))
  }, [ws, neutral])

  // ── navigation ───────────────────────────────────────────────────────
  function choose(id: number) {
    selectedRef.current = id; setSelected(id)
    const url = new URL(window.location.href); url.searchParams.set('photo', String(id)); window.history.replaceState(null, '', url)
  }
  const select = useCallback(async (id: number) => {
    if (id === selectedRef.current) return
    if (!(await flushSave())) { flash('Your last change has not been saved yet — retry the save or reload before switching photos.'); return }
    choose(id)
  }, [flushSave, flash])
  const step = useCallback((d: -1 | 1) => {
    const next = neighbour(photos.map(p => p.id), selectedRef.current ?? -1, d)
    if (next !== null) select(next)
  }, [photos, select])

  // ── conflict resolution ──────────────────────────────────────────────
  function loadLatest() {
    conflictRef.current = null; setConflict(null); dirty.current = false; pendingLabels.current = []
    stack(selectedRef.current!).clear()
    loadPhoto(selectedRef.current!)
  }
  function keepMine() {
    const c = conflictRef.current
    if (!c) return
    conflictRef.current = null; setConflict(null)
    baseVersionRef.current = c.currentVersion
    dirty.current = true; pendingLabels.current = [...c.labels, ...pendingLabels.current]; pendingSource.current = c.source
    flushSave()
  }

  // ── zoom ─────────────────────────────────────────────────────────────
  useEffect(() => {
    const el = viewerBox.current
    if (!el) return
    const ro = new ResizeObserver(() => setViewerSize({ width: el.clientWidth, height: el.clientHeight }))
    ro.observe(el)
    return () => ro.disconnect()
  }, [ws])
  const geometry: Size = { width: ws?.photo.previewWidth || preview?.width || 3, height: ws?.photo.previewHeight || preview?.height || 2 }
  const paneSize = mode === 'side' ? { width: viewerSize.width / 2 - 4, height: viewerSize.height } : viewerSize
  const rect = fitRect(paneSize, geometry)
  const pixelWidth = fullRes?.width ?? (preview?.mode === 'final' ? preview.width : ws?.photo.previewWidth) ?? geometry.width
  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1
  const actual = zoomForActualPixels(rect, pixelWidth, dpr)
  const pct = rect.width ? Math.round(view.zoom * rect.width * dpr / pixelWidth * 100) : 100
  const toggleActual = useCallback(() => setView(v => (v.zoom > 1.01 ? FIT : { zoom: Math.max(1, actual), x: 0, y: 0 })), [actual])
  const zoomBy = (f: number) => setView(v => zoomAt(v, f, { x: 0, y: 0 }))

  function fullscreen() {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {})
    else root.current?.requestFullscreen().catch(() => {})
  }

  // ── keyboard ─────────────────────────────────────────────────────────
  const keys = useRef({ step, undo, redo, toggleActual, paste, fullscreen, copyOpen: () => setCopyOpen(true) })
  keys.current = { step, undo, redo, toggleActual, paste, fullscreen, copyOpen: () => setCopyOpen(true) }
  const modalOpen = showHelp || copyOpen
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (modalOpen) return
      const t = e.target as HTMLElement & { type?: string }
      const typing = isTypingTarget(t)
      const textual = typing && !(t.tagName === 'INPUT' && ['range', 'checkbox', 'radio'].includes(t.type ?? ''))
      const mod = e.metaKey || e.ctrlKey
      if (mod && !textual && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) keys.current.redo(); else keys.current.undo(); return }
      if (mod && !textual && e.key.toLowerCase() === 'y') { e.preventDefault(); keys.current.redo(); return }
      if (mod && e.shiftKey && !textual && e.key.toLowerCase() === 'c') { e.preventDefault(); keys.current.copyOpen(); return }
      if (mod && e.shiftKey && !textual && e.key.toLowerCase() === 'v') { e.preventDefault(); keys.current.paste(); return }
      if (typing || mod || e.altKey) return
      if (e.key === 'ArrowLeft') { e.preventDefault(); keys.current.step(-1) }
      else if (e.key === 'ArrowRight') { e.preventDefault(); keys.current.step(1) }
      else if (e.key === ' ') { e.preventDefault(); if (!e.repeat) setHoldBefore(true) }
      else if (e.key === 'b' || e.key === 'B') setMode(m => COMPARE_ORDER[(COMPARE_ORDER.indexOf(m) + 1) % COMPARE_ORDER.length])
      else if (e.key === 'z' || e.key === 'Z') keys.current.toggleActual()
      else if (e.key === 'f' || e.key === 'F') keys.current.fullscreen()
      else if (e.key === '?') setShowHelp(true)
    }
    const up = (e: KeyboardEvent) => { if (e.key === ' ') setHoldBefore(false) }
    const blur = () => setHoldBefore(false)
    window.addEventListener('keydown', down); window.addEventListener('keyup', up); window.addEventListener('blur', blur)
    return () => { window.removeEventListener('keydown', down); window.removeEventListener('keyup', up); window.removeEventListener('blur', blur) }
  }, [modalOpen])

  // ── render ───────────────────────────────────────────────────────────
  if (fatal) {
    return (
      <div className="p-8 text-sm text-[var(--pv-text)]">
        <p className="mb-3">{fatal}</p>
        <Link href={`/admin/editor/projects/${projectId}`} className="text-[var(--pv-accent)]">← Back to project</Link>
      </div>
    )
  }

  const index = photos.findIndex(p => p.id === selected)
  const u = selected !== null ? undoStacks.current.get(selected) : undefined
  const changed = !!params && !!neutral && !paramsEqual(params, neutral)
  const asShotT = (preview?.source?.asShot ?? ws?.sourceInfo?.asShot) as { temperature: number; tint: number } | undefined
  const currentRender = ws?.renders.find(r => r.recipeVersion === ws.recipe.currentVersion && r.status !== 'SUPERSEDED') ?? null

  const afterLabel = fullRes ? `After · full resolution ${fullRes.width}×${fullRes.height}`
    : preview ? (preview.mode === 'draft' ? `After · draft ${Math.max(preview.width, preview.height)} px${preview.approximate ? ' · approximate white balance' : ''}` : `After · engine preview ${Math.max(preview.width, preview.height)} px`)
    : 'After · rendering…'
  const afterUrl = fullRes?.url ?? preview?.url ?? (ws && paramsEqual(params, ws.recipe.params) && ws.recipe.current?.renderStatus === 'READY' ? ws.urls.edited : null)
  const refreshUrls = () => selected !== null && refreshMeta(selected)

  return (
    <div ref={root} className="pv-admin pv-workspace fixed inset-x-0 top-16 bottom-0 z-30 flex flex-col bg-[var(--pv-bg)] text-[var(--pv-text)]" data-theme="dark">
      {/* toolbar */}
      <header className="flex items-center gap-2 px-3 h-12 border-b border-[var(--pv-border)] bg-[var(--pv-card)] text-xs shrink-0 overflow-x-auto">
        <Link href={`/admin/editor/projects/${projectId}`} className="text-[var(--pv-accent)] whitespace-nowrap">← Project</Link>
        <span className="text-[var(--pv-muted)] truncate max-w-[14rem]" title={projectName}>{projectName}</span>
        <span className="text-[var(--pv-border)]">/</span>
        <span className="font-semibold truncate max-w-[16rem]" title={ws?.photo.originalFilename}>{ws?.photo.originalFilename ?? '…'}</span>
        <span className="text-[var(--pv-muted)] tabular-nums whitespace-nowrap">{index >= 0 ? `${index + 1} / ${total}` : `– / ${total}`}</span>
        <div className="flex items-center gap-1 ml-1">
          <button type="button" aria-label="Previous photo" onClick={() => step(-1)} disabled={index <= 0} className="px-1.5 py-0.5 rounded border border-[var(--pv-border)] disabled:opacity-30">‹</button>
          <button type="button" aria-label="Next photo" onClick={() => step(1)} disabled={index < 0 || index >= photos.length - 1} className="px-1.5 py-0.5 rounded border border-[var(--pv-border)] disabled:opacity-30">›</button>
        </div>
        <span role="status" aria-live="polite" className={`ml-2 whitespace-nowrap ${saveState === 'error' || saveState === 'conflict' ? 'text-red-400' : saveState === 'saved' ? 'text-emerald-400' : 'text-[var(--pv-muted)]'}`}>
          {SAVE_LABELS[saveState]}{saveState === 'saved' && baseVersion ? ` · v${baseVersion}` : ''}
        </span>
        {saveState === 'error' && <button type="button" onClick={() => flushSave()} className="text-[var(--pv-accent)] underline">Retry</button>}
        <div className="flex items-center gap-1 ml-auto">
          <button type="button" onClick={undo} disabled={!editable || !u?.canUndo} title={u?.peekUndo() ? `Undo: ${u.peekUndo()!.label} (⌘Z)` : 'Undo (⌘Z)'} className="px-2 py-1 rounded border border-[var(--pv-border)] disabled:opacity-30">↶ Undo</button>
          <button type="button" onClick={redo} disabled={!editable || !u?.canRedo} title={u?.peekRedo() ? `Redo: ${u.peekRedo()!.label} (⇧⌘Z)` : 'Redo (⇧⌘Z)'} className="px-2 py-1 rounded border border-[var(--pv-border)] disabled:opacity-30">↷ Redo</button>
          <button type="button" onClick={() => neutral && onCommit(neutral, 'Reset all adjustments')} disabled={!editable || !changed || trial} className="px-2 py-1 rounded border border-[var(--pv-border)] disabled:opacity-30">Reset all</button>
          <button type="button" onClick={() => setCopyOpen(true)} disabled={!editable || baseVersion === 0} title="Copy adjustments (⇧⌘C)" className="px-2 py-1 rounded border border-[var(--pv-border)] disabled:opacity-30">Copy</button>
          <button type="button" onClick={paste} disabled={!editable || !clipboard || busy} title={clipboard ? `Paste from ${clipboard.filename} (⇧⌘V)` : 'Nothing copied'} className="px-2 py-1 rounded border border-[var(--pv-border)] disabled:opacity-30">Paste</button>
          {ws && <ReviewBadge status={ws.review.status} />}
          <button type="button" onClick={() => setShowRefs(s => !s)} aria-pressed={showRefs} className="px-2 py-1 rounded border border-[var(--pv-border)]">References</button>
          <button type="button" onClick={() => setShowHelp(true)} aria-label="Keyboard shortcuts" className="px-2 py-1 rounded border border-[var(--pv-border)]">?</button>
        </div>
      </header>

      {conflict && (
        <div role="alert" className="px-3 py-2 text-xs bg-amber-500/15 border-b border-amber-500/40 text-amber-200 flex flex-wrap items-center gap-3">
          This photo was saved from another browser session (now v{conflict.currentVersion}). Your change ({combineLabels(conflict.labels)}) is not saved yet.
          <button type="button" onClick={loadLatest} className="underline">Load the latest version</button>
          <button type="button" onClick={keepMine} className="underline">Keep mine (save as a new version on top)</button>
        </div>
      )}
      {saveError && saveState === 'error' && <div role="alert" className="px-3 py-1.5 text-xs bg-red-500/15 text-red-300 border-b border-red-500/30">{saveError}</div>}
      {notice && <div role="status" className="px-3 py-1.5 text-xs bg-[var(--pv-accent-tint)] text-[var(--pv-text)] border-b border-[var(--pv-border)]">{notice}</div>}

      <div className="flex flex-1 min-h-0">
        {showRefs && (
          <aside className="w-64 shrink-0 overflow-y-auto border-r border-[var(--pv-border)] p-3 bg-[var(--pv-card)]">
            <p className="text-xs font-semibold mb-2">Reference images</p>
            <ReferencePanel projectId={projectId} references={references} />
          </aside>
        )}

        {/* centre */}
        <main className="flex-1 min-w-0 flex flex-col">
          <div className="flex items-center gap-1 px-3 h-9 text-[11px] border-b border-[var(--pv-border)] shrink-0 overflow-x-auto">
            {COMPARE_ORDER.map(m => (
              <button key={m} type="button" onClick={() => setMode(m)} aria-pressed={mode === m} disabled={!!fullRes && m !== 'after'}
                className={`px-2 py-0.5 rounded ${mode === m ? 'bg-[var(--pv-accent-tint)] text-[var(--pv-text)]' : 'text-[var(--pv-muted)] hover:text-[var(--pv-text)]'} disabled:opacity-30`}>{COMPARE_LABELS[m]}</button>
            ))}
            <span className="mx-2 text-[var(--pv-border)]">|</span>
            <button type="button" onClick={() => setView(FIT)} className="px-1.5 text-[var(--pv-muted)] hover:text-[var(--pv-text)]">Fit</button>
            <button type="button" aria-label="Zoom out" onClick={() => zoomBy(1 / 1.5)} className="px-1.5 text-[var(--pv-muted)] hover:text-[var(--pv-text)]">−</button>
            <button type="button" aria-label="Zoom in" onClick={() => zoomBy(1.5)} className="px-1.5 text-[var(--pv-muted)] hover:text-[var(--pv-text)]">+</button>
            <button type="button" onClick={toggleActual} className="px-1.5 text-[var(--pv-muted)] hover:text-[var(--pv-text)]">100%</button>
            <span className="tabular-nums text-[var(--pv-muted)] whitespace-nowrap" title="Relative to the pixels actually loaded">
              {pct}% of {fullRes ? `full-resolution output (${fullRes.width} px)` : `${pixelWidth} px preview`}
            </span>
            {currentRender?.status === 'RENDERED' && !fullRes && (
              <button type="button" onClick={() => inspectFull(currentRender)} className="ml-2 px-1.5 text-[var(--pv-accent)]">Inspect full resolution</button>
            )}
            {fullRes && <button type="button" onClick={() => { setFullRes(null); setView(FIT) }} className="ml-2 px-1.5 text-[var(--pv-accent)]">Back to preview</button>}
            <button type="button" onClick={fullscreen} className="ml-auto px-1.5 text-[var(--pv-muted)] hover:text-[var(--pv-text)]">Full screen</button>
          </div>
          <div ref={viewerBox} className="flex-1 min-h-0 relative bg-[#101011]">
            {photoError ? <p className="p-6 text-sm text-red-300">{photoError}</p>
              : ws?.photo.processingStatus === 'PROCESSING_FAILED' ? (
                <div className="p-6 text-sm">
                  <p className="text-red-300 font-semibold mb-1">This photo could not be processed.</p>
                  <p className="text-[var(--pv-text-secondary)]">{ws.photo.processingError}</p>
                  <p className="mt-2 text-xs text-[var(--pv-muted)]">Retry it from the project page; editing is available once a preview exists.</p>
                </div>
              ) : ws ? (
                <Viewer geometry={geometry} mode={fullRes ? 'after' : mode} holdBefore={holdBefore && !fullRes} view={view} onView={setView}
                  before={{ url: ws.urls.baseline, label: 'Before · baseline', onError: refreshUrls }}
                  after={{ url: afterUrl, label: afterLabel, onError: fullRes ? () => setFullRes(null) : refreshUrls }}
                  badge={(rendering || previewError) && (
                    <span className={`text-[11px] px-2 py-1 rounded ${previewError ? 'bg-red-900/80 text-red-100' : 'bg-black/60 text-white'}`}>
                      {previewError || 'Rendering with the editing engine…'}
                      {previewError && <button type="button" className="ml-2 underline pointer-events-auto" onClick={() => paramsRef.current && scheduler.final(paramsRef.current)}>Retry</button>}
                    </span>
                  )} />
              ) : <p className="p-6 text-xs text-[var(--pv-muted)]">{selected === null && total === 0 && photos.length === 0 ? 'No uploaded photos match this filter.' : 'Loading photo…'}</p>}
          </div>
          {/* filmstrip */}
          <div className="h-[104px] shrink-0 border-t border-[var(--pv-border)] flex flex-col">
            <div className="flex items-center gap-1 px-2 h-6 text-[10px] overflow-x-auto">
              {FILTERS.map(f => (
                <button key={f.key} type="button" onClick={() => setFilter(f.key)} aria-pressed={filter === f.key}
                  className={`px-1.5 rounded whitespace-nowrap ${filter === f.key ? 'bg-[var(--pv-accent-tint)] text-[var(--pv-text)]' : 'text-[var(--pv-muted)] hover:text-[var(--pv-text)]'}`}>
                  {f.label} <span className="tabular-nums opacity-70">{counts[f.key] ?? 0}</span>
                </button>
              ))}
            </div>
            <div className="flex-1 min-h-0">
              <Filmstrip projectId={projectId} photos={photos} total={total} selectedId={selected} onSelect={select} onNeedMore={loadMore} />
            </div>
          </div>
        </main>

        {/* right panel */}
        <aside className="w-80 shrink-0 border-l border-[var(--pv-border)] bg-[var(--pv-card)] flex flex-col min-h-0 max-lg:w-72">
          <div className="p-3 border-b border-[var(--pv-border)]">
            <Histogram data={preview?.histogram ?? null} stale={rendering}
              caption={preview ? `${preview.mode === 'draft' ? 'Draft' : 'Engine'} preview, ${Math.max(preview.width, preview.height)} px` : ''}
              sensorClippedPct={(preview?.source?.sensorClippedPct as number | undefined) ?? null} />
          </div>
          <div className="flex text-[11px] border-b border-[var(--pv-border)]" role="tablist">
            {(['edit', 'review', 'info'] as const).map(p => (
              <button key={p} type="button" role="tab" aria-selected={panel === p} onClick={() => setPanel(p)}
                className={`flex-1 py-1.5 ${panel === p ? 'text-[var(--pv-text)] border-b-2 border-[var(--pv-accent)]' : 'text-[var(--pv-muted)]'}`}>
                {p === 'edit' ? 'Adjust' : p === 'review' ? 'Review & output' : 'History & info'}
              </button>
            ))}
          </div>
          <div className="flex-1 overflow-y-auto px-3 pb-6">
            {panel === 'edit' && autoCfg?.enabled && ws && neutral && (
              <Section title="Auto Edit">
                <AutoEditPanel config={autoCfg} run={autoRun} mode={autoMode} onMode={setAutoMode} strength={strength} onStrength={changeStrength}
                  trial={trial} busy={busy} canStart={editable && saveState === 'saved' && ws.photo.processingStatus === 'PREVIEW_READY'}
                  needsConfirm={!!committedRef.current && !paramsEqual(committedRef.current, neutral)
                    && !(ws.recipe.current?.source === 'auto' && autoRun?.appliedVersion === baseVersion)}
                  canResetAi={!!autoRun && autoRun.outcome === 'APPLIED' && autoRun.appliedVersion === baseVersion && ws.recipe.current?.source === 'auto' && editable}
                  error={autoError} onStart={startAuto} onCancel={cancelAuto} onPreview={previewAuto} onEndPreview={endTrial}
                  onApply={applyAuto} onReject={rejectAuto} onResetAi={resetAi} />
              </Section>
            )}
            {panel === 'edit' && schema && neutral && params && (
              <AdjustPanel schema={schema} params={params} neutral={neutral} disabled={!editable || trial}
                asShot={asShotT?.temperature ? { temperature: asShotT.temperature, tint: asShotT.tint } : null}
                onChange={onChange} onCommit={onCommit} />
            )}
            {panel === 'review' && ws && (
              <>
                <Section title="Review">
                  <ReviewPanel review={ws.review} version={baseVersion} busy={busy}
                    canReview={editable && (saveState === 'saved')} onReview={review} />
                </Section>
                <Section title="Full-resolution output">
                  {!config?.fullRenderEnabled ? <p className="text-[11px] text-[var(--pv-muted)]">Full-resolution rendering is not switched on.</p> : (
                    <div className="space-y-2 text-[11px]">
                      {currentRender ? (
                        <div className="rounded border border-[var(--pv-border)] p-2">
                          <p><span className="font-semibold">v{currentRender.recipeVersion}</span> · {FULL_RENDER_LABELS[currentRender.status]}</p>
                          {currentRender.status === 'RENDERED' && (
                            <p className="text-[var(--pv-text-secondary)]">{currentRender.format} q{currentRender.jpegQuality} · {currentRender.width}×{currentRender.height} · {formatBytes(currentRender.sizeBytes ?? 0)} · {((currentRender.durationMs ?? 0) / 1000).toFixed(1)} s · {currentRender.colourProfile}</p>
                          )}
                          {currentRender.status === 'RENDER_FAILED' && (
                            <p className="text-red-300">{currentRender.error} <button type="button" disabled={busy} onClick={() => retryRender(currentRender.id)} className="underline">Retry</button></p>
                          )}
                        </div>
                      ) : (
                        <button type="button" disabled={!editable || busy || saveState !== 'saved'} onClick={renderFull}
                          className="w-full px-2 py-1.5 font-semibold rounded bg-[var(--pv-accent)] text-[var(--pv-accent-on)] disabled:opacity-40">
                          Render v{baseVersion || 1} at full resolution
                        </button>
                      )}
                      <p className="text-[10px] text-[var(--pv-muted)]">Rendered only on request, never while adjusting. An existing valid output of the same version is reused. Delivery and publishing are later phases.</p>
                      {ws.renders.filter(r => r !== currentRender).length > 0 && (
                        <details><summary className="text-[10px] text-[var(--pv-muted)] cursor-pointer">Earlier outputs</summary>
                          <ul className="mt-1 space-y-0.5">{ws.renders.filter(r => r !== currentRender).map(r => (
                            <li key={r.id} className="text-[10px] text-[var(--pv-text-secondary)]">v{r.recipeVersion} · {FULL_RENDER_LABELS[r.status]}{r.width ? ` · ${r.width}×${r.height}` : ''}</li>
                          ))}</ul>
                        </details>
                      )}
                    </div>
                  )}
                </Section>
              </>
            )}
            {panel === 'info' && ws && (
              <>
                <Section title="Editing history">
                  <HistoryPanel versions={ws.history} current={baseVersion} disabled={!editable || busy} onRestore={restore} />
                  <p className="mt-1 text-[10px] text-[var(--pv-muted)]">Restoring creates a new version; nothing is deleted. Undo/redo also save new versions.</p>
                </Section>
                <Section title="Photograph">
                  <MetadataPanel filename={ws.photo.originalFilename} metadata={ws.photo.metadata} width={ws.photo.previewWidth} height={ws.photo.previewHeight}
                    sourceInfo={(preview?.source as Record<string, unknown>) ?? ws.sourceInfo} />
                </Section>
                {preview && (
                  <p className="mt-2 text-[10px] text-[var(--pv-muted)]">Last preview: {preview.mode}, {preview.ms} ms round trip · engine {ws.recipe.engineVersion}</p>
                )}
              </>
            )}
          </div>
        </aside>
      </div>

      {showHelp && <ShortcutHelp onClose={() => setShowHelp(false)} />}
      {copyOpen && schema && <CopyDialog schema={schema} initial={clipboard?.groups ?? schema.copyGroups.map(g => g.key)} onCopy={copy} onClose={() => setCopyOpen(false)} />}
    </div>
  )
}
