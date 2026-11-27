// Main-thread coordinator for client-side HEIC decoding with worker pool + LRU Blob URL cache.

interface PendingJob {
  resolve: (url: string) => void
  reject: (err: Error) => void
}

const MAX_CACHE = 320
const WORKER_COUNT = 2

const blobCache = new Map<string, string>()
const inflight = new Map<string, Promise<string>>()
const pending = new Map<number, PendingJob>()

let workers: Worker[] | null = null
let rrIndex = 0
let nextJobId = 1

function cacheKeyOf(rawUrl: string): string {
  try {
    const u = new URL(rawUrl)
    return `${u.host.toLowerCase()}${u.pathname}`
  } catch {
    return rawUrl
  }
}

export function isLikelyHeicUrl(rawUrl: string): boolean {
  try {
    const p = new URL(rawUrl).pathname.toLowerCase()
    return p.endsWith('.heic') || p.endsWith('.heif')
  } catch {
    return /\.hei[cf](?:$|\?)/i.test(rawUrl)
  }
}

function rgbaToBlobUrl(buf: ArrayBuffer, width: number, height: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      reject(new Error('Canvas 2d unavailable'))
      return
    }
    ctx.putImageData(new ImageData(new Uint8ClampedArray(buf), width, height), 0, 0)
    canvas.toBlob(
      (blob) => {
        if (!blob) reject(new Error('toBlob failed'))
        else resolve(URL.createObjectURL(blob))
      },
      'image/jpeg',
      0.85,
    )
  })
}

function getWorker(): Worker {
  if (!workers) {
    workers = []
    for (let i = 0; i < WORKER_COUNT; i++) {
      const w = new Worker(new URL('./heic.worker.ts', import.meta.url), { type: 'module' })
      w.onmessage = async (e: MessageEvent<any>) => {
        const msg = e.data
        const job = pending.get(msg.id)
        if (!job) return
        pending.delete(msg.id)
        if (!msg.ok) {
          job.reject(new Error(msg.error || 'HEIC decode failed'))
          return
        }
        try {
          if (msg.blob instanceof Blob) {
            job.resolve(URL.createObjectURL(msg.blob))
          } else if (msg.rgba instanceof ArrayBuffer) {
            job.resolve(await rgbaToBlobUrl(msg.rgba, msg.width, msg.height))
          } else {
            job.reject(new Error('Unexpected worker output'))
          }
        } catch (err: any) {
          job.reject(err instanceof Error ? err : new Error(String(err)))
        }
      }
      w.onerror = () => {
        // Individual jobs time out or fail via fallback
      }
      workers.push(w)
    }
  }
  const w = workers[rrIndex % workers.length]
  rrIndex++
  return w
}

function putCache(key: string, blobUrl: string) {
  if (blobCache.has(key)) {
    blobCache.delete(key)
  }
  blobCache.set(key, blobUrl)
  while (blobCache.size > MAX_CACHE) {
    const oldest = blobCache.keys().next().value
    if (!oldest) break
    const oldUrl = blobCache.get(oldest)
    blobCache.delete(oldest)
    if (oldUrl) URL.revokeObjectURL(oldUrl)
  }
}

/**
 * Resolves any upstream poster/avatar URL into a browser-renderable image URL
 * entirely on the client side (direct CDN fetch + libheif WASM worker for HEIC).
 * Automatically falls back to /api/img if client decoding fails.
 */
export async function resolveCoverUrl(rawUrl?: string): Promise<string> {
  if (!rawUrl) return ''
  if (!/^https?:\/\//i.test(rawUrl)) return rawUrl

  // Non-HEIC images (JPEG/PNG/WebP) load directly from CDN with zero decoding overhead
  if (!isLikelyHeicUrl(rawUrl)) {
    return rawUrl
  }

  const key = cacheKeyOf(rawUrl)
  const hit = blobCache.get(key)
  if (hit) {
    // Refresh LRU order
    blobCache.delete(key)
    blobCache.set(key, hit)
    return hit
  }

  const existing = inflight.get(key)
  if (existing) return existing

  const promise = new Promise<string>((resolve) => {
    const id = nextJobId++
    const timer = setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id)
        resolve(`/api/img?url=${encodeURIComponent(rawUrl)}`)
      }
    }, 12_000)

    pending.set(id, {
      resolve: (blobUrl) => {
        clearTimeout(timer)
        putCache(key, blobUrl)
        resolve(blobUrl)
      },
      reject: () => {
        clearTimeout(timer)
        // Graceful fallback to server proxy if client WASM fails on an edge image
        resolve(`/api/img?url=${encodeURIComponent(rawUrl)}`)
      },
    })

    try {
      getWorker().postMessage({ id, url: rawUrl })
    } catch {
      clearTimeout(timer)
      pending.delete(id)
      resolve(`/api/img?url=${encodeURIComponent(rawUrl)}`)
    }
  }).finally(() => {
    inflight.delete(key)
  })

  inflight.set(key, promise)
  return promise
}
