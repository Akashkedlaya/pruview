import * as faceapi from 'face-api.js'

let modelsLoaded = false

export async function loadModels() {
  if (modelsLoaded) return
  const MODEL_URL = '/models'
  await Promise.all([
    faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL),
    faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL),
    faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL),
  ])
  modelsLoaded = true
}

// Gallery photos are large (often 3000-6000 px) and full of small faces.
// TinyFaceDetector shrinks the photo to `inputSize` first, so one pass at the
// default 416 px only finds the biggest face. Several passes are merged:
// 416 catches very large close-ups, 800/1024 catch small faces in group shots.
// Measured on a real 18-photo gallery: the single default pass found 11 faces
// (11 photos); these merged passes found 46 faces (all 18 photos), and one
// guest was found in 8 photos instead of 2.
const INDEX_PASSES = [
  { inputSize: 416, scoreThreshold: 0.5 },
  { inputSize: 800, scoreThreshold: 0.3 },
  { inputSize: 1024, scoreThreshold: 0.3 },
]

type Box = { x: number; y: number; width: number; height: number }

function iou(a: Box, b: Box): number {
  const x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y)
  const x2 = Math.min(a.x + a.width, b.x + b.width), y2 = Math.min(a.y + a.height, b.y + b.height)
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1)
  const union = a.width * a.height + b.width * b.height - inter
  return union > 0 ? inter / union : 0
}

export async function detectFacesInImage(imageUrl: string): Promise<number[][]> {
  await loadModels()

  // Fetch the bytes ourselves with the HTTP cache bypassed. The folder grid
  // shows the same URL in a plain <img> (no CORS), and the browser would
  // otherwise reuse that cached copy - which has no Access-Control-Allow-Origin
  // header - and block it here.
  const res = await fetch(imageUrl, { mode: 'cors', cache: 'no-store' })
  if (!res.ok) throw new Error(`Could not load image (${res.status})`)
  const objectUrl = URL.createObjectURL(await res.blob())

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('Could not decode image'))
      el.src = objectUrl
    })
    const found: { box: Box; score: number; descriptor: Float32Array }[] = []
    for (const opts of INDEX_PASSES) {
      const detections = await faceapi
        .detectAllFaces(img, new faceapi.TinyFaceDetectorOptions(opts))
        .withFaceLandmarks()
        .withFaceDescriptors()
      for (const d of detections) {
        found.push({ box: d.detection.box, score: d.detection.score, descriptor: d.descriptor })
      }
    }
    // The same face is usually found by more than one pass: keep the
    // highest-scoring box and drop any other box that overlaps it.
    found.sort((a, b) => b.score - a.score)
    const kept: typeof found = []
    for (const f of found) {
      if (!kept.some(k => iou(k.box, f.box) > 0.4)) kept.push(f)
    }
    return kept.map(f => Array.from(f.descriptor))
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}

export async function detectFaceFromVideo(
  video: HTMLVideoElement
): Promise<number[] | null> {
  await loadModels()

  const detection = await faceapi
    .detectSingleFace(video, new faceapi.TinyFaceDetectorOptions())
    .withFaceLandmarks()
    .withFaceDescriptor()

  if (!detection) return null
  return Array.from(detection.descriptor)
}