// Phase 6 integration tests: editing workspace APIs against the real Python
// engine (genuine RAW files), S3 (LocalStack) and PostgreSQL.
// Same environment variables as editor.editing.test.js.
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const RUN = ['EDITOR_TEST_DATABASE_URL', 'EDITOR_TEST_S3_ENDPOINT', 'EDITOR_TEST_S3_BUCKET', 'EDITOR_TEST_PROCESSOR_URL',
  'EDITOR_TEST_PROCESSOR_SECRET', 'EDITOR_TEST_RAW_FIXTURES'].every(k => process.env[k])

if (!RUN) {
  test('editor workspace integration tests', { skip: 'set EDITOR_TEST_* processor variables' }, () => {})
} else {
  Object.assign(process.env, {
    DATABASE_URL: process.env.EDITOR_TEST_DATABASE_URL, JWT_SECRET: 'workspace-test-secret',
    EDITOR_S3_BUCKET: process.env.EDITOR_TEST_S3_BUCKET, EDITOR_S3_ENDPOINT: process.env.EDITOR_TEST_S3_ENDPOINT,
    EDITOR_S3_FORCE_PATH_STYLE: 'true', EDITOR_S3_REGION: 'ap-south-1', EDITOR_AWS_ACCESS_KEY_ID: 'test', EDITOR_AWS_SECRET_ACCESS_KEY: 'test',
    EDITOR_MULTIPART_THRESHOLD_BYTES: String(64 * 1024 * 1024),
    EDITOR_PROCESSOR_URL: process.env.EDITOR_TEST_PROCESSOR_URL, EDITOR_PROCESSOR_SECRET: process.env.EDITOR_TEST_PROCESSOR_SECRET,
    EDITOR_PROCESSING_ENABLED: 'true', EDITOR_EDITING_ENABLED: 'true', EDITOR_FULL_RENDER_ENABLED: 'true', EDITOR_WORKSPACE_ENABLED: 'true',
  })
  const jwt = require('jsonwebtoken')
  const prisma = require('../src/lib/prisma')
  const app = require('../src/app')
  const jobs = require('../src/lib/editor/jobs')
  const recipes = require('../src/lib/editor/recipe')
  const { S3Client, GetObjectCommand, ListObjectsV2Command } = require('@aws-sdk/client-s3')
  const s3 = new S3Client({ region: 'ap-south-1', endpoint: process.env.EDITOR_S3_ENDPOINT, forcePathStyle: true,
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' }, requestChecksumCalculation: 'WHEN_REQUIRED' })
  const BUCKET = process.env.EDITOR_S3_BUCKET
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGNkYPjPwMDAxMDAwMDAAAALHwEDmIWXfgAAAABJRU5ErkJggg==', 'base64')
  const FIX = process.env.EDITOR_TEST_RAW_FIXTURES
  const FILES = {
    nef: { name: 'DSC_0001.NEF', bytes: fs.readFileSync(path.join(FIX, 'nikon_d750.NEF')) },
    cr2: { name: 'IMG_0002.CR2', bytes: fs.readFileSync(path.join(FIX, 'canon_6d.CR2')) },
    jpg: { name: 'IMG_0003.jpg', bytes: fs.readFileSync(path.join(FIX, 'jpeg_sample.jpg')) },
  }
  let server, base
  const studio = {}

  async function api(who, method, p, body) {
    const res = await fetch(`${base}/api/editor${p}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${studio[who].token}` },
      body: body === undefined ? undefined : JSON.stringify(body) })
    const t = await res.text()
    return { status: res.status, body: t ? JSON.parse(t) : null }
  }
  const getBytes = async key => Buffer.from(await (await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }))).Body.transformToByteArray())
  const sha = async key => crypto.createHash('sha256').update(await getBytes(key)).digest('hex')
  const listKeys = async prefix => ((await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix }))).Contents || []).map(o => o.Key).sort()
  const jpegSize = buf => {      // width/height from the SOF marker
    for (let i = 2; i < buf.length;) {
      const marker = buf[i + 1], len = buf.readUInt16BE(i + 2)
      if (marker >= 0xc0 && marker <= 0xc2) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) }
      i += 2 + len
    }
    return null
  }

  // A project with the given photos uploaded and baseline previews generated.
  async function project(who, kinds) {
    const p = (await api(who, 'POST', '/projects', {
      name: `Workspace test ${Date.now()}`,
      references: ['LOW_LIGHT', 'DAYLIGHT', 'INDOOR_OUTDOOR'].map((c, i) => ({ category: c, filename: `r${i}.png`, sizeBytes: PNG.length })),
      photos: kinds.map((k, i) => ({ filename: FILES[k].name.replace(/\d+/, String(i + 1).padStart(4, '0')), sizeBytes: FILES[k].bytes.length, clientFileKey: `k${Date.now()}${Math.random()}` })),
    })).body
    for (const r of p.references) {
      const u = await api(who, 'POST', `/projects/${p.id}/references/${r.id}/upload-url`)
      await fetch(u.body.url, { method: 'PUT', body: PNG }); await api(who, 'POST', `/projects/${p.id}/references/${r.id}/confirm`)
    }
    for (const [i, ph] of p.photos.entries()) {
      const s = await api(who, 'POST', `/projects/${p.id}/photos/${ph.id}/upload`)
      await fetch(s.body.url, { method: 'PUT', body: FILES[kinds[i]].bytes })
      assert.equal((await api(who, 'POST', `/projects/${p.id}/photos/${ph.id}/confirm`)).status, 200)
    }
    await api(who, 'POST', `/projects/${p.id}/previews`)
    await jobs.runUntilIdle()
    const photos = await prisma.projectPhoto.findMany({ where: { projectId: p.id }, orderBy: { id: 'asc' } })
    for (const ph of photos) assert.equal(ph.processingStatus, 'PREVIEW_READY')
    return { id: p.id, photos, ws: ph => `/projects/${p.id}/photos/${ph.id}` }
  }

  before(async () => {
    const role = await prisma.role.upsert({ where: { name: 'ADMIN' }, update: {}, create: { name: 'ADMIN' } })
    for (const who of ['A', 'B']) {
      const email = `ws-${who}-${Date.now()}@example.com`
      const admin = await prisma.admin.create({ data: { email, passwordHash: 'x' } })
      const user = await prisma.user.create({ data: { email, passwordHash: 'x', roleId: role.id, adminId: admin.id } })
      studio[who] = { adminId: admin.id, userId: user.id, token: jwt.sign({ userId: user.id }, process.env.JWT_SECRET) }
    }
    server = app.listen(0)
    base = `http://localhost:${server.address().port}`
  })
  after(async () => { server?.close(); await prisma.$disconnect() })

  let P   // shared project: NEF, CR2, JPEG
  test('setup: project with two RAW photos and a JPEG', async () => { P = await project('A', ['nef', 'cr2', 'jpg']) })

  test('feature flag: workspace endpoints refused while disabled; Phase 4 APIs unaffected', async () => {
    process.env.EDITOR_WORKSPACE_ENABLED = 'false'
    try {
      assert.equal((await api('A', 'GET', '/config')).body.workspaceEnabled, false)
      assert.equal((await api('A', 'GET', `/projects/${P.id}/workspace`)).status, 409)
      assert.equal((await api('A', 'POST', `${P.ws(P.photos[0])}/interactive-preview`, { params: {} })).status, 409)
      assert.equal((await api('A', 'GET', `${P.ws(P.photos[0])}/recipe`)).status, 200)
    } finally { process.env.EDITOR_WORKSPACE_ENABLED = 'true' }
    assert.equal((await api('A', 'GET', '/config')).body.workspaceEnabled, true)
  })

  test('recipe schema: one source of truth, consistent with validation', async () => {
    const r = await api('A', 'GET', '/recipe-schema')
    assert.equal(r.status, 200)
    const { schema, neutral } = r.body
    assert.deepEqual(schema.groups.map(g => g.key), ['light', 'color', 'presence', 'detail'])
    for (const g of schema.groups) {
      for (const c of g.controls) {
        assert.equal(c.default, neutral[g.key][c.key])
        for (const v of [c.min, c.max]) assert.ok(recipes.validateRecipe({ [g.key]: { [c.key]: v } }).ok, `${g.key}.${c.key}=${v}`)
        assert.equal(recipes.validateRecipe({ [g.key]: { [c.key]: c.max + c.step } }).ok, false)
        assert.ok(c.label && c.step > 0)
      }
    }
    assert.ok(recipes.validateRecipe({ whiteBalance: { mode: 'custom', temperature: schema.whiteBalance.temperature.max, tint: schema.whiteBalance.tint.min } }).ok)
  })

  test('workspace list: paging, filters, counts and deep-link position', async () => {
    const all = await api('A', 'GET', `/projects/${P.id}/workspace`)
    assert.equal(all.status, 200)
    assert.equal(all.body.total, 3)
    assert.deepEqual(all.body.photos.map(p => p.id), P.photos.map(p => p.id))
    assert.deepEqual(all.body.counts, { all: 3, unedited: 3, edited: 0, approved: 0, needs_changes: 0, failed: 0 })
    const page = await api('A', 'GET', `/projects/${P.id}/workspace?limit=1&around=${P.photos[2].id}`)
    assert.equal(page.body.index, 2); assert.equal(page.body.offset, 2); assert.equal(page.body.photos[0].id, P.photos[2].id)
    assert.equal((await api('A', 'GET', `/projects/${P.id}/workspace?filter=edited`)).body.photos.length, 0)
  })

  test('interactive preview: real engine, aligned with baseline, nothing stored, original intact', async () => {
    const ph = P.photos[0]
    const before = { orig: await sha(ph.s3Key), keys: await listKeys(`${studio.A.adminId}/${P.id}/`) }
    const params = { light: { exposure: 0.5, shadows: 30 }, color: { vibrance: 20 } }
    const fin = await api('A', 'POST', `${P.ws(ph)}/interactive-preview`, { params, mode: 'final' })
    assert.equal(fin.status, 200, JSON.stringify(fin.body))
    const img = Buffer.from(fin.body.image, 'base64')
    assert.deepEqual(jpegSize(img), { width: fin.body.width, height: fin.body.height })
    assert.equal(fin.body.width, ph.previewWidth); assert.equal(fin.body.height, ph.previewHeight)     // same geometry as the baseline
    assert.equal(fin.body.approximate, false)
    const h = fin.body.histogram
    for (const c of ['r', 'g', 'b', 'luminance']) { assert.equal(h[c].length, 256); assert.equal(h[c].reduce((a, b) => a + b, 0), fin.body.width * fin.body.height) }
    assert.ok(typeof h.clipping.highlightsPct === 'number' && typeof fin.body.source.sensorClippedPct === 'number')

    const draft = await api('A', 'POST', `${P.ws(ph)}/interactive-preview`, { params, mode: 'draft' })
    assert.equal(draft.status, 200)
    assert.equal(Math.max(draft.body.width, draft.body.height), 1024)
    assert.equal(draft.body.metrics.linearCache, 'hit')
    assert.ok(Math.abs(draft.body.width / draft.body.height - fin.body.width / fin.body.height) < 0.01)

    assert.equal((await api('A', 'POST', `${P.ws(ph)}/interactive-preview`, { params: { light: { exposure: 12 } } })).status, 400)
    assert.deepEqual(await listKeys(`${studio.A.adminId}/${P.id}/`), before.keys, 'no temporary preview was uploaded')
    assert.equal(await sha(ph.s3Key), before.orig)
  })

  test('stale previews: a newer request for the same photo supersedes the older one', async () => {
    const ph = P.photos[0]
    const slow = api('A', 'POST', `${P.ws(ph)}/interactive-preview`, { params: { whiteBalance: { mode: 'custom', temperature: 3300, tint: 0 } }, mode: 'final' })
    await new Promise(r => setTimeout(r, 150))
    const fresh = await api('A', 'POST', `${P.ws(ph)}/interactive-preview`, { params: { light: { contrast: 15 } }, mode: 'final' })
    const old = await slow
    assert.equal(fresh.status, 200)
    assert.equal(old.status, 409); assert.equal(old.body.superseded, true)
  })

  test('save, history labels, restore as a new version, conflicts', async () => {
    const ph = P.photos[1]
    const r = `${P.ws(ph)}/recipe`
    const v1 = await api('A', 'PUT', `${r}?render=true`, { params: { light: { exposure: 0.3 } }, baseVersion: 0, label: 'Exposure +0.30', source: 'workspace' })
    assert.equal(v1.status, 201); assert.equal(v1.body.current.label, 'Exposure +0.30'); assert.equal(v1.body.current.source, 'workspace')
    const v2 = await api('A', 'PUT', r, { params: { light: { exposure: 0.3, contrast: 25 } }, baseVersion: 1, label: 'Contrast +25', source: 'workspace' })
    const v3 = await api('A', 'PUT', r, { params: { light: { exposure: 0.3 } }, baseVersion: 2, label: 'Undo: Contrast +25', source: 'undo' })
    assert.equal(v3.body.current.version, 3); assert.equal(v3.body.current.source, 'undo')

    const stale = await api('A', 'PUT', r, { params: { light: { exposure: 2 } }, baseVersion: 1, label: 'Exposure +2' })
    assert.equal(stale.status, 409); assert.equal(stale.body.currentVersion, 3)

    const restored = await api('A', 'POST', `${r}/restore`, { version: 2, baseVersion: 3 })
    assert.equal(restored.status, 201)
    assert.equal(restored.body.current.version, 4); assert.equal(restored.body.current.restoredFrom, 2)
    assert.equal(restored.body.current.label, 'Restored v2'); assert.equal(restored.body.current.params.light.contrast, 25)
    assert.equal((await api('A', 'POST', `${r}/restore`, { version: 99, baseVersion: 4 })).status, 404)

    const ws = await api('A', 'GET', `${P.ws(ph)}/workspace`)
    assert.equal(ws.status, 200)
    assert.deepEqual(ws.body.history.map(v => v.version), [4, 3, 2, 1], 'history is append-only')
    assert.deepEqual(ws.body.history.map(v => v.label), ['Restored v2', 'Undo: Contrast +25', 'Contrast +25', 'Exposure +0.30'])
    assert.equal(ws.body.recipe.currentVersion, 4)
    assert.ok(ws.body.urls.baseline)
    assert.equal(ws.body.photo.kind, 'raw')
  })

  test('committed preview is persisted, aligned with the baseline, and equals the workspace final preview', async () => {
    const ph = P.photos[1]
    const r = `${P.ws(ph)}/recipe`
    const cur = (await api('A', 'GET', r)).body
    const saved = await api('A', 'PUT', `${r}?render=true`, { params: { ...cur.params, color: { vibrance: 30, saturation: 0 } }, baseVersion: cur.currentVersion, label: 'Vibrance +30', source: 'workspace' })
    await jobs.runUntilIdle()
    const ws = (await api('A', 'GET', `${P.ws(ph)}/workspace`)).body
    assert.equal(ws.recipe.current.renderStatus, 'READY')
    assert.ok(ws.urls.edited)
    const persisted = Buffer.from(await (await fetch(ws.urls.edited)).arrayBuffer())
    const baseline = Buffer.from(await (await fetch(ws.urls.baseline)).arrayBuffer())
    assert.deepEqual(jpegSize(persisted), jpegSize(baseline), 'before and after have identical geometry')
    const live = await api('A', 'POST', `${P.ws(ph)}/interactive-preview`, { params: saved.body.current.params, mode: 'final' })
    assert.deepEqual(jpegSize(Buffer.from(live.body.image, 'base64')), jpegSize(persisted))
    assert.ok(ws.recipe.current.renderDurationMs > 0)
  })

  test('review: approval names a version, editing invalidates it, delivery needs a validated output', async () => {
    const ph = P.photos[0]
    const r = `${P.ws(ph)}/recipe`
    // Approving an unedited photo saves the baseline as v1 first.
    const appr0 = await api('A', 'POST', `${P.ws(ph)}/review`, { status: 'APPROVED', version: 0 })
    assert.equal(appr0.status, 200, JSON.stringify(appr0.body))
    assert.equal(appr0.body.currentVersion, 1); assert.equal(appr0.body.review.status, 'APPROVED'); assert.equal(appr0.body.review.reviewedVersion, 1)
    assert.equal(appr0.body.review.deliveryReady, false, 'no full-resolution output yet')

    const v2 = await api('A', 'PUT', r, { params: { light: { exposure: 0.4 } }, baseVersion: 1, label: 'Exposure +0.40', source: 'workspace' })
    assert.equal(v2.status, 201)
    let ws = (await api('A', 'GET', `${P.ws(ph)}/workspace`)).body
    assert.equal(ws.review.status, 'NOT_REVIEWED', 'a new recipe needs fresh approval')
    assert.match(ws.review.history[0].note, /needs fresh approval/)

    assert.equal((await api('A', 'POST', `${P.ws(ph)}/review`, { status: 'APPROVED', version: 1 })).status, 409, 'stale approval refused')
    const nc = await api('A', 'POST', `${P.ws(ph)}/review`, { status: 'NEEDS_CHANGES', version: 2, note: 'Too bright on the bride\'s dress' })
    assert.equal(nc.body.review.status, 'NEEDS_CHANGES'); assert.equal(nc.body.review.note, 'Too bright on the bride\'s dress')
    assert.equal((await api('A', 'POST', `${P.ws(ph)}/review`, { status: 'MAYBE', version: 2 })).status, 400)

    const appr = await api('A', 'POST', `${P.ws(ph)}/review`, { status: 'APPROVED', version: 2 })
    assert.equal(appr.body.review.status, 'APPROVED')
    const render = await api('A', 'POST', `${P.ws(ph)}/renders`, {})
    assert.equal(render.status, 202)
    await jobs.runUntilIdle()
    ws = (await api('A', 'GET', `${P.ws(ph)}/workspace`)).body
    assert.equal(ws.review.deliveryReady, true, JSON.stringify({ review: ws.review, render: ws.renders[0] }))
    assert.equal(ws.renders[0].status, 'RENDERED'); assert.equal(ws.renders[0].current, true); assert.equal(ws.renders[0].recipeVersion, 2)
    const again = await api('A', 'POST', `${P.ws(ph)}/renders`, {})
    assert.equal(again.status, 200); assert.equal(again.body.created, false, 'matching output is reused, not re-rendered')

    const counts = (await api('A', 'GET', `/projects/${P.id}/workspace?filter=approved`)).body
    assert.deepEqual(counts.photos.map(p => p.id), [ph.id]); assert.equal(counts.photos[0].fullRenderStatus, 'RENDERED')

    await api('A', 'PUT', r, { params: { light: { exposure: 0.5 } }, baseVersion: 2, label: 'Exposure +0.50' })
    ws = (await api('A', 'GET', `${P.ws(ph)}/workspace`)).body
    assert.equal(ws.review.status, 'NOT_REVIEWED'); assert.equal(ws.review.deliveryReady, false)
    assert.equal(ws.renders[0].current, false, 'the v2 output is kept but no longer current')
    assert.deepEqual(ws.review.history.map(h => h.status).slice(0, 4), ['NOT_REVIEWED', 'APPROVED', 'NEEDS_CHANGES', 'NOT_REVIEWED'])
  })

  test('copy/paste: chosen groups only, validated against the target, undoable', async () => {
    const [nef, cr2, jpg] = P.photos
    const src = (await api('A', 'GET', `${P.ws(nef)}/recipe`)).body
    const srcParams = { ...src.params, whiteBalance: { mode: 'custom', temperature: 4300, tint: 6 }, presence: { texture: 10, clarity: 20, dehaze: 5 } }
    const saved = await api('A', 'PUT', `${P.ws(nef)}/recipe`, { params: srcParams, baseVersion: src.currentVersion, label: 'Clarity +20' })
    const tgt = (await api('A', 'GET', `${P.ws(cr2)}/recipe`)).body

    const pasted = await api('A', 'POST', `${P.ws(cr2)}/recipe/paste`, { sourcePhotoId: nef.id, sourceVersion: saved.body.current.version, groups: ['presence', 'whiteBalance'], baseVersion: tgt.currentVersion })
    assert.equal(pasted.status, 201, JSON.stringify(pasted.body))
    const p = pasted.body.current.params
    assert.deepEqual(p.presence, srcParams.presence)
    assert.deepEqual(p.whiteBalance, { mode: 'custom', temperature: 4300, tint: 6 }, 'stored as temperature/tint, never multipliers')
    assert.deepEqual(p.light, tgt.params.light, 'unselected groups untouched')
    assert.ok(pasted.body.notes.length >= 1, 'different camera → white balance note')
    assert.match(pasted.body.current.label, /^Pasted Presence, White balance from /)

    const j = (await api('A', 'GET', `${P.ws(jpg)}/recipe`)).body
    const toJpeg = await api('A', 'POST', `${P.ws(jpg)}/recipe/paste`, { sourcePhotoId: nef.id, groups: ['whiteBalance', 'presence'], baseVersion: j.currentVersion })
    assert.equal(toJpeg.status, 201)
    assert.deepEqual(toJpeg.body.applied, ['presence'])
    assert.equal(toJpeg.body.skipped[0].group, 'whiteBalance')
    assert.equal(toJpeg.body.current.params.whiteBalance.mode, 'as_shot')
    assert.equal((await api('A', 'POST', `${P.ws(jpg)}/recipe/paste`, { sourcePhotoId: nef.id, groups: ['whiteBalance'], baseVersion: toJpeg.body.current.version })).status, 409)
    assert.equal((await api('A', 'POST', `${P.ws(jpg)}/recipe/paste`, { sourcePhotoId: nef.id, groups: ['curves!'], baseVersion: 1 })).status, 400)

    // Undo of a paste = save the previous params as a new version.
    const undo = await api('A', 'PUT', `${P.ws(cr2)}/recipe`, { params: tgt.params, baseVersion: pasted.body.current.version, label: 'Undo: paste', source: 'undo' })
    assert.equal(undo.status, 201); assert.deepEqual(undo.body.current.params.presence, tgt.params.presence)
  })

  test('studio isolation: another studio cannot see or touch any of it', async () => {
    const ph = P.photos[0]
    for (const [m, p, body] of [
      ['GET', `/projects/${P.id}/workspace`], ['GET', `${P.ws(ph)}/workspace`],
      ['POST', `${P.ws(ph)}/interactive-preview`, { params: {} }],
      ['POST', `${P.ws(ph)}/review`, { status: 'APPROVED', version: 1 }],
      ['POST', `${P.ws(ph)}/recipe/restore`, { version: 1, baseVersion: 1 }],
      ['POST', `${P.ws(ph)}/recipe/paste`, { sourcePhotoId: P.photos[1].id, groups: ['light'], baseVersion: 1 }],
    ]) assert.equal((await api('B', m, p, body)).status, 404, `${m} ${p}`)
    // B's own project cannot use A's photo as a paste source.
    const Q = await project('B', ['nef'])
    const res = await api('B', 'POST', `${Q.ws(Q.photos[0])}/recipe/paste`, { sourcePhotoId: ph.id, groups: ['light'], baseVersion: 0 })
    assert.equal(res.status, 404)
  })

  test('original RAW files are byte-identical after all workspace operations', async () => {
    for (const [i, ph] of P.photos.entries()) {
      const kind = ['nef', 'cr2', 'jpg'][i]
      assert.equal(await sha(ph.s3Key), crypto.createHash('sha256').update(FILES[kind].bytes).digest('hex'))
    }
  })
}
