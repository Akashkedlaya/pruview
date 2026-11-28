// Thin client for /api/editor. Uses the same token storage as the rest
// of the admin app.

export class ApiError extends Error {
  status: number
  body: Record<string, unknown>
  constructor(status: number, message: string, body: Record<string, unknown> = {}) {
    super(message)
    this.status = status
    this.body = body
  }
}

const API = process.env.NEXT_PUBLIC_API_URL ?? ''

export async function editorApi<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const token = typeof window !== 'undefined' ? localStorage.getItem('pruview_token') : null
  let res: Response
  try {
    res = await fetch(`${API}/api/editor${path}`, {
      method,
      signal,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') throw err
    throw new ApiError(0, 'Network error — check your connection.')
  }
  if (res.status === 401 && typeof window !== 'undefined') {
    window.location.href = '/admin/login'
  }
  const text = await res.text()
  let data: Record<string, unknown> = {}
  try { data = text ? JSON.parse(text) : {} } catch { /* non-JSON error page */ }
  if (!res.ok) throw new ApiError(res.status, (data.message as string) || `Request failed (${res.status}).`, data)
  return data as T
}
