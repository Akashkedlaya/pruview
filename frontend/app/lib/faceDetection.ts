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
    const detections = await faceapi
      .detectAllFaces(img, new faceapi.TinyFaceDetectorOptions())
      .withFaceLandmarks()
      .withFaceDescriptors()
    return detections.map(d => Array.from(d.descriptor))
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