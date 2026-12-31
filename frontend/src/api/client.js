export const BASE_URL = import.meta.env.VITE_API_BASE_URL || 'http://localhost:4000/api'

// The backend requires a shared key on every /api route. This is a local-sandbox arrangement:
// a key shipped in a browser bundle is readable by anyone who loads the page, so it keeps the
// API closed to the open internet, not to the SPA's own user. A real deployment would put a
// per-user session in front of this instead.
const API_KEY = import.meta.env.VITE_API_KEY || ''

export function authHeaders(hasBody = false) {
  const headers = {}
  if (hasBody) headers['Content-Type'] = 'application/json'
  if (API_KEY) headers['X-API-Key'] = API_KEY
  return Object.keys(headers).length > 0 ? headers : undefined
}

export class ApiError extends Error {
  /**
   * @param {string} message
   * @param {number} status HTTP status, or 0 when the request never got a response
   * @param {object|null} [body] the parsed error body, for callers that need more than the
   *   message (a risk rejection carries its reasons and the rejected order)
   */
  constructor(message, status, body = null) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.body = body
  }
}

async function send(path, { method = 'GET', body } = {}) {
  try {
    return await fetch(`${BASE_URL}${path}`, {
      method,
      headers: authHeaders(Boolean(body)),
      body: body ? JSON.stringify(body) : undefined,
    })
  } catch {
    throw new ApiError(
      `Could not reach the backend at ${BASE_URL}. Is it running? (cd backend && npm run dev)`,
      0,
    )
  }
}

async function request(path, options) {
  const res = await send(path, options)
  let payload = null
  try {
    payload = await res.json()
  } catch {
    // Non-JSON response body — fall through with payload = null.
  }

  if (!res.ok) {
    throw new ApiError(payload?.error || `Request failed with status ${res.status}`, res.status, payload)
  }

  return payload
}

export const get = (path) => request(path)
export const post = (path, body) => request(path, { method: 'POST', body: body ?? {} })
export const patch = (path, body) => request(path, { method: 'PATCH', body: body ?? {} })
export const del = (path) => request(path, { method: 'DELETE' })

/** Fetch a file and hand it to the browser to save. A plain link could not send the API key. */
export async function download(path, filename) {
  const res = await send(path)
  if (!res.ok) {
    const payload = await res.json().catch(() => null)
    throw new ApiError(payload?.error || `Request failed with status ${res.status}`, res.status, payload)
  }
  const url = URL.createObjectURL(await res.blob())
  const link = Object.assign(document.createElement('a'), { href: url, download: filename })
  link.click()
  URL.revokeObjectURL(url)
}
export const put = (path, body) => request(path, { method: 'PUT', body: body ?? {} })
